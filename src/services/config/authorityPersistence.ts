/**
 * @file src/services/config/authorityPersistence.ts
 * 文件职责：实现配置权威实例的串行落盘队列、凭据校验写入、历史脱敏、计数增量协议及保存/恢复流程。
 * 主要内容：维护 writeQueue 串行语义、原子多键提交与回退路径、幂等翻译计数递增，以及保存后的历史调度和队列等待。
 * 模块边界：操作 ConfigAuthorityState 与注入的 storage/history/client 端口；不包含首次水合与 watch 观察编排。
 */
import {CONFIG_HISTORY_STORAGE_KEY} from './historyRuntime';
import {synchronizeLegacyTokenPatch} from '@/src/core/config/mutations';
import {CONFIG_STORAGE_KEY, type SaveConfigOptions} from './protocol';
import {normalizeConfig, type Config} from '@/src/core/config/model';
import {
    LOCAL_CREDENTIALS_STORAGE_KEY,
    SESSION_CREDENTIALS_STORAGE_KEY,
    credentialsEqual,
    extractConfigCredentials,
    parseStoredCredentials,
    sanitizeConfigHistoryCredentials,
    type ConfigCredentials,
} from '@/src/core/config/credentials';
import {toRestorableConfig} from './history';
import {serializeConfig} from './schema';
import {parseConfigCountIncrement, parseConfigCountOperationId} from './count';
import {
    applyConfig,
    assertConfigStorageWritesAllowed,
    cloneNormalizedConfig,
    createStoredConfigRecord,
    getPersistedCountOperations,
    rememberCommittedConfig,
    replaceCompletedCountOperations,
    type ConfigAuthorityState,
    type PersistedCountOperation,
} from './authorityState';

export async function verifyStoredCredentials(
    state: ConfigAuthorityState,
    credentials: ConfigCredentials,
): Promise<void> {
    const verified = parseStoredCredentials(await state.storage.getItem<unknown>(LOCAL_CREDENTIALS_STORAGE_KEY));
    if (!verified || !credentialsEqual(credentials, verified)) {
        throw new Error(`${LOCAL_CREDENTIALS_STORAGE_KEY} 凭据写入校验失败`);
    }
}

export async function writeAndVerifyCredentials(
    state: ConfigAuthorityState,
    credentials: ConfigCredentials,
): Promise<void> {
    await state.storage.setItem<ConfigCredentials>(LOCAL_CREDENTIALS_STORAGE_KEY, credentials);
    await verifyStoredCredentials(state, credentials);
}

export async function sanitizeStoredHistory(
    state: ConfigAuthorityState,
    storedHistory: unknown,
): Promise<void> {
    // initializeConfig 仅在非空读取快照确需脱敏时调用；复用该快照，避免重复 I/O。
    const sanitized = sanitizeConfigHistoryCredentials(storedHistory);
    if (sanitized === null) {
        await state.storage.removeItem(CONFIG_HISTORY_STORAGE_KEY);
        return;
    }
    await state.storage.setItem(CONFIG_HISTORY_STORAGE_KEY, sanitized);
}

async function writeConfigPayloadToStorage(
    state: ConfigAuthorityState,
    nextConfig: Config,
    storedRevision: number,
): Promise<void> {
    if (!state.trustedCredentialStorageContext) {
        // 扩展 content script 只能持久化公开配置，不能访问专用凭据记录。
        // 兜底写入前，toPublicConfig 会移除凭据。
        await state.storage.setItem(CONFIG_STORAGE_KEY, createStoredConfigRecord(state, nextConfig, storedRevision));
        state.persistedConfigRevision = Math.max(state.persistedConfigRevision, storedRevision);
        return;
    }

    const credentials = extractConfigCredentials(nextConfig);
    if (state.storage.setItems) {
        await state.storage.setItems(new Map<string, unknown>([
            [LOCAL_CREDENTIALS_STORAGE_KEY, credentials],
            [CONFIG_STORAGE_KEY, createStoredConfigRecord(state, nextConfig, storedRevision)],
        ]), [SESSION_CREDENTIALS_STORAGE_KEY]);
        await verifyStoredCredentials(state, credentials);
        state.persistedConfigRevision = Math.max(state.persistedConfigRevision, storedRevision);
        return;
    }

    await writeAndVerifyCredentials(state, credentials);
    await state.storage.setItem(CONFIG_STORAGE_KEY, createStoredConfigRecord(state, nextConfig, storedRevision));
    state.persistedConfigRevision = Math.max(state.persistedConfigRevision, storedRevision);
    // session:credentials 仅是上一版的兼容来源。持久记录和公开配置
    // 均成功后再删除，任何中断都至少保留一份可恢复凭据。
    await state.storage.removeItem(SESSION_CREDENTIALS_STORAGE_KEY);
}

export function queueStorageWrite(
    state: ConfigAuthorityState,
    nextConfig: Config,
    serialized: string,
    revision: number,
): Promise<void> {
    state.writeQueue = state.writeQueue
        .catch(() => undefined)
        .then(async () => {
            // 只写最后一次快照，避免连续输入或多个页面初始化时排队回写旧配置。
            if (revision !== state.writeRevision || state.lastPersistedSerialized !== serialized) return;
            assertConfigStorageWritesAllowed(state);
            try {
                // revision 代表已经成功提交到 local:config 的版本，不能在写入前发布。
                // 若 storage 暂时失败，下一次保存仍应从原版本继续，而不是永久冲突。
                const storedRevision = state.persistedConfigRevision + 1;
                if (!Number.isSafeInteger(storedRevision)) throw new RangeError('配置 revision 超过安全整数范围');
                await writeConfigPayloadToStorage(state, nextConfig, storedRevision);
            } catch (error) {
                if (state.lastPersistedSerialized === serialized) state.lastPersistedSerialized = '';
                throw error;
            }
        });
    return state.writeQueue;
}

export async function persistNormalizedConfig(
    state: ConfigAuthorityState,
    nextConfig: Config,
    serialized = serializeConfig(nextConfig),
): Promise<void> {
    // 去重基线在入队时设置；同值请求仍须等同一写入确认，不能先报告成功。
    if (serialized === state.lastPersistedSerialized) return state.writeQueue;

    state.lastPersistedSerialized = serialized;
    const revision = ++state.writeRevision;
    await queueStorageWrite(state, nextConfig, serialized, revision);
}

async function executeQueuedCountIncrement(
    state: ConfigAuthorityState,
    normalizedDelta: number,
    normalizedOperationId?: string | null,
): Promise<{count: number; persistedOperations: PersistedCountOperation[]}> {
    await state.configReady;
    // 请求可能早于首次 local:config 读取完成；初始化水合后必须再次检查，
    // 否则后台重启期间的同一 operationId 仍会被重复累加。
    if (normalizedOperationId) {
        const completed = state.completedCountOperations.get(normalizedOperationId);
        if (completed) {
            if (completed.delta !== normalizedDelta) throw new Error('翻译计数操作标识与增量不一致');
            return {count: completed.count, persistedOperations: getPersistedCountOperations(state)};
        }
    }
    assertConfigStorageWritesAllowed(state);
    if (!Number.isSafeInteger(state.config.count) || state.config.count < 0) {
        throw new TypeError('当前翻译计数不是非负安全整数');
    }
    const nextCount = state.config.count + normalizedDelta;
    if (!Number.isSafeInteger(nextCount)) throw new RangeError('翻译计数超过安全整数范围');
    const beforeSerialized = serializeConfig(state.config);
    const nextConfig = cloneNormalizedConfig(state.config);
    nextConfig.count = nextCount;
    const nextSerialized = serializeConfig(nextConfig);
    const nextOperation = normalizedOperationId
        ? {id: normalizedOperationId, delta: normalizedDelta, count: nextConfig.count}
        : undefined;
    const persistedOperations = getPersistedCountOperations(state, nextOperation);
    // count 与 operationId 同属一个 storage 记录；串行接入 writeQueue，
    // 避免与并发 saveConfig 竞态导致凭据写入被跳过或计数被旧快照覆盖。
    state.pendingSelfCountEcho = {revision: state.persistedConfigRevision, count: nextCount, serialized: nextSerialized};
    try {
        await state.storage.setItem(
            CONFIG_STORAGE_KEY,
            createStoredConfigRecord(state, nextConfig, state.persistedConfigRevision, persistedOperations),
        );
    } finally {
        state.pendingSelfCountEcho = null;
    }
    if (state.lastPersistedSerialized === beforeSerialized) {
        state.lastPersistedSerialized = nextSerialized;
    }
    rememberCommittedConfig(state, nextConfig);
    // 后台存储会同步回放本次写入并已应用同一快照；仅在未收到回声时应用，避免订阅者重复通知。
    if (state.config.count !== nextCount || serializeConfig(state.config) !== nextSerialized) applyConfig(state, nextConfig);
    return {count: nextConfig.count, persistedOperations};
}

export async function incrementConfigCount(
    state: ConfigAuthorityState,
    delta: number,
    operationId?: string,
): Promise<number> {
    const normalizedDelta = parseConfigCountIncrement(delta);
    if (normalizedDelta === null) throw new TypeError('无效的翻译计数增量');
    const normalizedOperationId = operationId === undefined ? undefined : parseConfigCountOperationId(operationId);
    if (operationId !== undefined && normalizedOperationId === null) throw new TypeError('无效的翻译计数操作标识');

    if (normalizedOperationId) {
        const completed = state.completedCountOperations.get(normalizedOperationId);
        if (completed) {
            if (completed.delta !== normalizedDelta) throw new Error('翻译计数操作标识与增量不一致');
            return completed.count;
        }
        const active = state.activeCountOperations.get(normalizedOperationId);
        if (active) {
            if (active.delta !== normalizedDelta) throw new Error('翻译计数操作标识与增量不一致');
            return active.promise;
        }
    }

    const operationPromise = state.writeQueue
        .catch(() => undefined)
        .then(() => executeQueuedCountIncrement(state, normalizedDelta, normalizedOperationId));
    state.writeQueue = operationPromise.then(() => undefined, () => undefined);
    if (!normalizedOperationId) return operationPromise.then((result) => result.count);

    const promise = operationPromise.then((result) => {
        replaceCompletedCountOperations(state, result.persistedOperations, result.count);
        return result.count;
    });

    state.activeCountOperations.set(normalizedOperationId, {delta: normalizedDelta, promise});
    try {
        return await promise;
    } finally {
        state.activeCountOperations.delete(normalizedOperationId);
    }
}

export async function saveConfig(
    state: ConfigAuthorityState,
    value: unknown = state.config,
    options: SaveConfigOptions = {},
): Promise<void> {
    await state.configReady;
    // 首次保存前捕获原配置基线，不能让按需历史把修改后的配置当成初始版本。
    if (options.recordHistory) await state.dependencies.history().ready;

    // 普通设置、导入与恢复都无权回滚统计；计数只能经专用增量协议修改。
    const normalized = normalizeConfig(synchronizeLegacyTokenPatch(value));
    normalized.count = state.config.count;
    const serialized = serializeConfig(normalized);
    if (serializeConfig(state.config) !== serialized) applyConfig(state, normalized);
    await persistNormalizedConfig(state, normalized, serialized);
    rememberCommittedConfig(state, normalized);
    if (state.trustedCredentialStorageContext) {
        state.lastKnownCommittedCredentials = extractConfigCredentials(normalized);
    }
    if (options.recordHistory) {
        if (options.immediateHistory) {
            await state.dependencies.history().flush();
            await state.dependencies.history().flushSnapshot(toRestorableConfig(normalized));
        } else {
            state.dependencies.history().schedule(normalized);
        }
    }
}

export async function restoreConfigSnapshot(state: ConfigAuthorityState, normalized: Config): Promise<void> {
    await persistNormalizedConfig(state, normalized);
    rememberCommittedConfig(state, normalized);
    if (state.trustedCredentialStorageContext) {
        state.lastKnownCommittedCredentials = extractConfigCredentials(normalized);
    }
    if (serializeConfig(state.config) !== serializeConfig(normalized)) applyConfig(state, normalized);
}

export async function waitForConfigPersistenceQueue(state: ConfigAuthorityState): Promise<void> {
    await state.configReady;
    let pendingRequestQueue = state.dependencies.client().queue;
    let pendingWriteQueue = state.writeQueue;
    while (true) {
        await Promise.all([pendingRequestQueue, pendingWriteQueue]);
        if (pendingRequestQueue === state.dependencies.client().queue && pendingWriteQueue === state.writeQueue) return;
        pendingRequestQueue = state.dependencies.client().queue;
        pendingWriteQueue = state.writeQueue;
    }
}
