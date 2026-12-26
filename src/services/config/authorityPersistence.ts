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
import {toPublicConfig, toRestorableConfig} from './history';
import {serializeConfig} from './schema';
import {parseConfigCountIncrement, parseConfigCountOperationId} from './count';
import {
    CONFIG_COUNT_STORAGE_KEY,
    applyConfig,
    assertConfigStorageWritesAllowed,
    buildPublicConfigProjectionFromPublic,
    createStoredConfigRecord,
    getPersistedCountOperations,
    notifyListeners,
    rememberCommittedConfig,
    replaceCompletedCountOperations,
    type ConfigAuthorityState,
} from './authorityState';

/** 同步脱敏公开配置投影到 storage.local，不参与 count++ 高频路径，失败仅告警不回滚权威写入。 */
export function syncPublicConfigProjection(
    state: ConfigAuthorityState,
    revision: number,
    publicConfig: Record<string, unknown>,
): Promise<void> {
    if (!state.storage.writePublicProjection) return Promise.resolve();
    const projection = buildPublicConfigProjectionFromPublic(publicConfig, revision);
    return Promise.resolve(state.storage.writePublicProjection(projection))
        .catch(error => console.warn('[FluentRead] 公开配置投影同步失败', error));
}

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
    const publicConfig = toPublicConfig(nextConfig) as unknown as Record<string, unknown>;
    if (!state.trustedCredentialStorageContext) {
        // 扩展 content script 只能持久化公开配置，不能访问专用凭据记录。
        // 兜底写入前，toPublicConfig 会移除凭据。
        await state.storage.setItem(CONFIG_STORAGE_KEY, createStoredConfigRecord(state, nextConfig, storedRevision, undefined, publicConfig));
        state.persistedConfigRevision = Math.max(state.persistedConfigRevision, storedRevision);
        return;
    }

    const credentials = extractConfigCredentials(nextConfig);
    const storedRecord = createStoredConfigRecord(state, nextConfig, storedRevision, undefined, publicConfig);
    if (state.storage.setItems) {
        const entries = new Map<string, unknown>([
            [LOCAL_CREDENTIALS_STORAGE_KEY, credentials],
            [CONFIG_STORAGE_KEY, storedRecord],
        ]);
        // 原子多键事务提交成功即确保持久性；仅在非原子回退与旧凭据迁移路径保留读回校验。
        await state.storage.setItems(entries, [SESSION_CREDENTIALS_STORAGE_KEY]);
        state.persistedConfigRevision = Math.max(state.persistedConfigRevision, storedRevision);
        await syncPublicConfigProjection(state, state.persistedConfigRevision, publicConfig);
        return;
    }

    await writeAndVerifyCredentials(state, credentials);
    await state.storage.setItem(CONFIG_STORAGE_KEY, storedRecord);
    state.persistedConfigRevision = Math.max(state.persistedConfigRevision, storedRevision);
    await syncPublicConfigProjection(state, state.persistedConfigRevision, publicConfig);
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
                if (nextConfig.count < state.config.count) nextConfig.count = state.config.count;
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
): Promise<number> {
    await state.configReady;
    // 请求可能早于首次 local:config 读取完成；初始化水合后必须再次检查，
    // 否则后台重启期间的同一 operationId 仍会被重复累加。
    if (normalizedOperationId) {
        const completed = state.completedCountOperations.get(normalizedOperationId);
        if (completed) {
            if (completed.delta !== normalizedDelta) throw new Error('翻译计数操作标识与增量不一致');
            return completed.count;
        }
    }
    assertConfigStorageWritesAllowed(state);
    if (!Number.isSafeInteger(state.config.count) || state.config.count < 0) {
        throw new TypeError('当前翻译计数不是非负安全整数');
    }
    const nextCount = state.config.count + normalizedDelta;
    if (!Number.isSafeInteger(nextCount)) throw new RangeError('翻译计数超过安全整数范围');
    const nextOperation = normalizedOperationId
        ? {id: normalizedOperationId, delta: normalizedDelta, count: nextCount}
        : undefined;
    const persistedOperations = getPersistedCountOperations(state, nextOperation);
    // 将翻译计数与幂等日志独立写入轻量的 local:translationCount（不含凭据），
    // 彻底避免每次计数增量重加密 118KB local:config 及触发全量配置同步。
    // 不改写 lastPersistedSerialized，确保紧随其后排队的 saveConfig 仍按原约定提交 local:config。
    await state.storage.setItem(CONFIG_COUNT_STORAGE_KEY, {
        count: nextCount,
        operations: persistedOperations,
    });
    if (normalizedOperationId) {
        replaceCompletedCountOperations(state, persistedOperations, nextCount);
    }
    state.config.count = nextCount;
    state.lastKnownCommittedConfig!.count = nextCount;
    notifyListeners(state, state.config);
    return nextCount;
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

    const promise = state.writeQueue
        .catch(() => undefined)
        .then(() => executeQueuedCountIncrement(state, normalizedDelta, normalizedOperationId));
    state.writeQueue = promise.then(() => undefined, () => undefined);
    if (!normalizedOperationId) return promise;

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
    // 恢复快照同样无权回退已累计的翻译计数。
    if (normalized.count < state.config.count) normalized.count = state.config.count;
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
