/**
 * @file src/services/config/authoritySync.ts
 * 文件职责：实现配置权威实例的存储变更接收、持久凭据观察、冷启动水合与安全迁移逻辑。
 * 主要内容：处理外部/本地回声、并发水合重试与兜底收敛、可信上下文的旧凭据/历史安全迁移及 revision 升级。
 * 模块边界：仅协调 ConfigAuthorityState 与 storage/client 端口；具体队列落盘由 authorityPersistence 承担。
 */
import {CONFIG_HISTORY_STORAGE_KEY} from './historyRuntime';
import {CONFIG_STORAGE_KEY, type StoredConfigChangeOptions} from './protocol';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {
    LOCAL_CREDENTIALS_STORAGE_KEY,
    SESSION_CREDENTIALS_STORAGE_KEY,
    credentialsEqual,
    extractConfigCredentials,
    hasCredentialData,
    hasCredentialFields,
    mergeConfigCredentials,
    parseStoredCredentials,
    sanitizeConfigCredentials,
    sanitizeConfigHistoryCredentials,
    type ConfigCredentials,
} from '@/src/core/config/credentials';
import {toPublicConfig} from './history';
import {CONFIG_REVISION_FIELD, getStoredConfigRevision, isConfigRecord, parseStoredConfig, serializeConfig} from './schema';
import {
    CONFIG_COUNT_STORAGE_KEY,
    CONFIG_HISTORY_SANITIZED_MARKER_KEY,
    applyConfig,
    createStoredConfigRecord,
    mergeCompletedCountOperations,
    parsePersistedCountOperations,
    parsePersistedCountRecord,
    rememberCommittedConfig,
    replaceCompletedCountOperations,
    type ConfigAuthorityState,
    type PersistedCountRecord,
} from './authorityState';
import {sanitizeStoredHistory, syncPublicConfigProjection, writeAndVerifyCredentials} from './authorityPersistence';

export function handleStoredConfigChange(
    state: ConfigAuthorityState,
    value: unknown,
    options: StoredConfigChangeOptions = {},
): void {
    state.storageRevision += 1;
    const parsed = parseStoredConfig(value);
    if (!parsed) return;

    const storedRevision = getStoredConfigRevision(parsed);
    if (storedRevision && storedRevision < state.persistedConfigRevision) return;
    if (!state.initialized) state.initializationStoredConfig = sanitizeConfigCredentials(parsed);
    const revisionAdvanced = storedRevision > state.persistedConfigRevision;
    const isConfirmedRequestEcho = options.confirmedRequestRevision === storedRevision
        && Boolean(options.confirmedRequestSerialized)
        && typeof options.confirmedRequestSequence === 'number';
    // 可信扩展页的整份替换明确拥有本次凭据快照。后台公开配置回读不含凭据，
    // 因此成功响应必须用该快照完成同一 revision 的本地重建，不能依赖可能迟到
    // 或丢失的 local:credentials 广播，否则立即导出/pagehide 会回灌旧 Key。
    const credentials = isConfirmedRequestEcho && options.confirmedRequestCredentials
        ? options.confirmedRequestCredentials
        : extractConfigCredentials(state.config);
    const normalized = normalizeConfig(mergeConfigCredentials(parsed, credentials));
    const serialized = serializeConfig(normalized);

    // runtime 消息的 storage 回声可能早于响应，并且后台会保留 count、凭据等
    // canonical 字段，因此不能靠整份 serialized 猜测归属。先暂存，收到响应
    // revision 后再判断它是本次提交还是更新的外部恢复。
    if (state.dependencies.client().deferStoredChange(value, revisionAdvanced, isConfirmedRequestEcho)) return;

    // 普通 watch 的更高 revision 不能只因内容等于 lastPersistedSerialized 就认作
    // 本地回声：凭据事件可能先把 last 更新成另一个页面的新状态。
    const isLocalEcho = isConfirmedRequestEcho
        || (!revisionAdvanced && serialized === state.lastPersistedSerialized);
    if (storedRevision) state.persistedConfigRevision = storedRevision;

    // 一个更高 revision 且无法归属于本页面保存请求的快照，必然来自恢复、导入
    // 或其他页面。replace 请求逐个捕获该 generation，因此即使队尾后来换成
    // patch，队列中更早的旧整份快照也会失效；patch 自身则交给字段级 CAS。
    if (!state.dependencies.client().acceptStoredChange({
        revisionAdvanced,
        localEcho: isLocalEcho,
        confirmed: isConfirmedRequestEcho,
        serialized,
        sequence: options.confirmedRequestSequence,
    })) return;
    const persistedCountOperations = parsePersistedCountOperations(value);
    if (persistedCountOperations) {
        replaceCompletedCountOperations(state, persistedCountOperations, normalized.count);
    }
    rememberCommittedConfig(state, normalized, storedRevision);
    const runtimeAlreadyMatches = serialized === serializeConfig(state.config);
    if (serialized === state.lastPersistedSerialized && runtimeAlreadyMatches) return;

    // 外部上下文已经产生了新快照，使尚未写入的旧快照失效。
    state.writeRevision += 1;
    state.lastPersistedSerialized = serialized;
    // patch 在请求发出前已经乐观更新并通知订阅者。确认回声只更新持久化
    // revision/去重基线，不能再次 apply 同值导致 UI 重绘或监听器重复执行。
    if (runtimeAlreadyMatches) return;
    applyConfig(state, normalized);
}

export function registerCredentialWatch(state: ConfigAuthorityState): void {
    if (!state.trustedCredentialStorageContext || state.credentialWatchRegistered) return;
    try {
        state.storage.watch(LOCAL_CREDENTIALS_STORAGE_KEY, (value) => {
            const nextCredentials = parseStoredCredentials(value) || extractConfigCredentials({});
            state.lastKnownCommittedCredentials = nextCredentials;
            if (state.lastKnownCommittedConfig) {
                state.lastKnownCommittedConfig = normalizeConfig(mergeConfigCredentials(
                    state.lastKnownCommittedConfig,
                    nextCredentials,
                ));
            }
            state.credentialWatchSequence += 1;
            // popup 初次回读期间也必须接收变更，但未完成公开配置水合时不能
            // 发布只含新凭据与默认公开字段的半套状态；初始化会按序号重读。
            if (!state.initialized) return;
            const normalized = normalizeConfig(mergeConfigCredentials(
                state.config,
                state.dependencies.client().overlayPendingCredentialEdits(nextCredentials),
            ));
            const serialized = serializeConfig(normalized);
            if (serialized === serializeConfig(state.config)) return;
            state.lastPersistedSerialized = serialized;
            applyConfig(state, normalized);
        });
        state.credentialWatchRegistered = true;
    } catch (error) {
        console.warn('[FluentRead] 持久凭据监听不可用', error);
    }
}

function settleConcurrentConfigInitialization(
    state: ConfigAuthorityState,
    safePublicConfig: Config | null,
    credentials?: ConfigCredentials,
    failed = false,
): void {
    const latestStored = state.initializationStoredConfig
        && getStoredConfigRevision(state.initializationStoredConfig) >= state.persistedConfigRevision
        ? state.initializationStoredConfig : null;
    const latestPublic = latestStored
        ? normalizeConfig(latestStored)
        : safePublicConfig ?? normalizeConfig(sanitizeConfigCredentials(state.config));
    const latestCredentials = state.trustedCredentialStorageContext
        ? state.lastKnownCommittedCredentials ?? credentials
        : undefined;
    const latest = latestCredentials
        ? normalizeConfig(mergeConfigCredentials(latestPublic, latestCredentials))
        : latestPublic;
    if (latestStored) {
        state.persistedConfigRevision = getStoredConfigRevision(latestStored);
        const operations = parsePersistedCountOperations(latestStored);
        if (operations) replaceCompletedCountOperations(state, operations, latest.count);
    }
    // 连续变更时结束首屏等待。后台没有稳定迁移快照，或凭据 I/O 失败时，
    // 只保留运行时状态，禁止旧读取继续清理或回写新存储；远程页的有效 watch 仍可使用。
    state.configStorageWritesBlocked = failed || state.configStorageWriteOwner
        || (state.trustedCredentialStorageContext && !latestCredentials);
    state.initialized = true;
    if (latestCredentials) state.lastKnownCommittedCredentials = latestCredentials;
    state.lastPersistedSerialized = serializeConfig(latest);
    rememberCommittedConfig(state, latest);
    applyConfig(state, latest);
    registerCredentialWatch(state);
}

async function readInitialStoredConfig(
    state: ConfigAuthorityState,
): Promise<{storedValue: unknown; storedCount: PersistedCountRecord | null; storedValueRevision: number}> {
    let storedValue: unknown = null;
    let storedCountValue: unknown = null;
    let storedValueRevision = state.storageRevision;
    const shouldReadDedicatedCount = state.trustedCredentialStorageContext && state.configStorageWriteOwner;
    // 读取过程中若收到 storage.onChanged，重新读取一次，避免旧读结果覆盖新配置。
    // 可信写所有者并发读取 local:config 与轻量的 local:translationCount，保证在任何凭据 I/O 之前恢复计数与幂等日志。
    for (let readAttempt = 0; readAttempt < 2; readAttempt += 1) {
        const revisionAtRead = state.storageRevision;
        const primaryRead = state.storage.getItem<unknown>(CONFIG_STORAGE_KEY);
        const countRead = shouldReadDedicatedCount
            ? state.storage.getItem<unknown>(CONFIG_COUNT_STORAGE_KEY).catch(() => null)
            : Promise.resolve(null);
        [storedValue, storedCountValue] = await Promise.all([primaryRead, countRead]);
        storedValueRevision = revisionAtRead;
        if (revisionAtRead === state.storageRevision) break;
    }
    // 重读本身也可能返回旧值；有效 watch 的更高 revision 不能被它回退。
    if (state.initializationStoredConfig
        && getStoredConfigRevision(state.initializationStoredConfig) >= getStoredConfigRevision(storedValue)) {
        storedValue = state.initializationStoredConfig;
    }
    return {storedValue, storedCount: parsePersistedCountRecord(storedCountValue), storedValueRevision};
}

interface TrustedMigrationPayload {
    storedValue: unknown;
    normalized: Config;
    serialized: string;
    activeCredentials: ConfigCredentials;
    localCredentials: ConfigCredentials | null;
    sessionCredentials: ConfigCredentials | null;
    legacyCredentials: ConfigCredentials | null;
    legacyCredentialPolicyPresent: boolean;
    sessionReadError: unknown;
    rawHistory: unknown;
    historyNeedsSanitizing: boolean;
}

async function migrateTrustedConfigStorage(
    state: ConfigAuthorityState,
    payload: TrustedMigrationPayload,
): Promise<void> {
    const {
        storedValue,
        normalized,
        serialized,
        activeCredentials,
        localCredentials,
        sessionCredentials,
        legacyCredentials,
        legacyCredentialPolicyPresent,
        sessionReadError,
        rawHistory,
        historyNeedsSanitizing,
    } = payload;
    const hasLegacyCredentialSource = sessionCredentials !== null || legacyCredentials !== null;
    const credentialsNeedPersistence = localCredentials === null
        ? hasCredentialData(activeCredentials) || hasLegacyCredentialSource
        : !credentialsEqual(localCredentials, activeCredentials);

    // 旧 session 读取暂时失败且还没有持久副本时，不能用空值覆盖未知凭据。
    if (sessionReadError && legacyCredentialPolicyPresent) {
        state.configStorageWritesBlocked = true;
        state.lastPersistedSerialized = serialized;
        console.warn('[FluentRead] 旧会话凭据暂不可读，保留原记录并暂停配置写入', sessionReadError);
        registerCredentialWatch(state);
        return;
    }
    // IndexedDB 已有且内容一致时直接使用，不在每次启动重复加密写回；只有
    // local 缺失或旧 session/公开配置携带了更新凭据时才建立新持久副本。
    if (credentialsNeedPersistence) {
        await writeAndVerifyCredentials(state, activeCredentials);
    }

    // 先建立并验证持久凭据，再清理旧历史与旧会话；最后才移除公开配置中的
    // 旧策略字段。这样任一步中断时，下次启动仍能从字段存在判断 session
    // 是否应该优先，避免非原子旧写入中的新 Key 被较旧 local 副本覆盖。
    if (historyNeedsSanitizing) {
        await sanitizeStoredHistory(state, rawHistory);
        await state.storage.setItem(CONFIG_HISTORY_SANITIZED_MARKER_KEY, true);
    }
    if (sessionCredentials !== null) await state.storage.removeItem(SESSION_CREDENTIALS_STORAGE_KEY);

    const publicConfig = toPublicConfig(normalized) as unknown as Record<string, unknown>;
    const nextStoredConfig = createStoredConfigRecord(state, normalized, state.persistedConfigRevision, undefined, publicConfig);
    const storedNeedsMigration = !isConfigRecord(storedValue)
        || typeof storedValue === 'string'
        || serializeConfig(storedValue) !== serializeConfig(nextStoredConfig);
    if (storedNeedsMigration) {
        const migratedRevision = state.persistedConfigRevision + 1;
        if (!Number.isSafeInteger(migratedRevision)) throw new RangeError('配置迁移 revision 超过安全整数范围');
        await state.storage.setItem(CONFIG_STORAGE_KEY, {...nextStoredConfig, [CONFIG_REVISION_FIELD]: migratedRevision});
        state.persistedConfigRevision = Math.max(state.persistedConfigRevision, migratedRevision);
    }
    rememberCommittedConfig(state, normalized);
    state.lastPersistedSerialized = serialized;
    syncPublicConfigProjection(state, state.persistedConfigRevision, publicConfig);
    registerCredentialWatch(state);
}

async function readTrustedStorageArtifacts(
    state: ConfigAuthorityState,
    parsed: Record<string, unknown> | null,
) {
    const shouldReadSession = state.configStorageWriteOwner
        || Boolean(parsed && Object.prototype.hasOwnProperty.call(parsed, 'persistCredentials'));
    let sessionReadError: unknown;
    // 并发读取凭据、历史脱敏标记与旧会话；已有 meta:historySanitizedV1 标记时完全跳过 1.85MB local:configHistory 的冷启动解密与双序列化。
    const [localCredentialsValue, historySanitizedMarker, sessionCredentialsValue] = await Promise.all([
        state.storage.getItem<unknown>(LOCAL_CREDENTIALS_STORAGE_KEY),
        state.configStorageWriteOwner
            ? state.storage.getItem<unknown>(CONFIG_HISTORY_SANITIZED_MARKER_KEY).catch(() => null)
            : Promise.resolve(null),
        shouldReadSession
            ? state.storage.getItem<unknown>(SESSION_CREDENTIALS_STORAGE_KEY).catch((error) => {
                sessionReadError = error;
                return null;
            })
            : Promise.resolve(null),
    ]);
    const localCredentials = parseStoredCredentials(localCredentialsValue);
    let rawHistory: unknown = null;
    let historyNeedsSanitizing = false;
    if (state.configStorageWriteOwner && historySanitizedMarker !== true) {
        rawHistory = await state.storage.getItem<unknown>(CONFIG_HISTORY_STORAGE_KEY);
        const sanitizedRawHistory = sanitizeConfigHistoryCredentials(rawHistory);
        historyNeedsSanitizing = rawHistory !== null
            && rawHistory !== undefined
            && serializeConfig(rawHistory) !== serializeConfig(sanitizedRawHistory);
    }
    const sessionCredentials = parseStoredCredentials(sessionCredentialsValue);
    return {localCredentials, rawHistory, historyNeedsSanitizing, sessionCredentials, sessionReadError};
}

async function hydrateTrustedContext(
    state: ConfigAuthorityState,
    storedValue: unknown,
    parsed: Record<string, unknown> | null,
    safePublicConfig: Config,
    storedValueRevision: number,
    attempt: number,
    onCredentialsRevision: (revision: number) => void,
): Promise<void> {
    const legacyCredentials = parsed && hasCredentialFields(parsed)
        ? extractConfigCredentials(parsed)
        : null;
    const storedCredentialsRevision = state.credentialWatchSequence;
    onCredentialsRevision(storedCredentialsRevision);
    const {
        localCredentials,
        rawHistory,
        historyNeedsSanitizing,
        sessionCredentials,
        sessionReadError,
    } = await readTrustedStorageArtifacts(state, parsed);

    // config 读完后还要等待 local/history/session 凭据。若这段水合窗口内其他
    // 页面提交了更高 revision，当前 parsed 与凭据不再属于同一个原子快照；
    // 整轮重读，禁止旧配置在新 watch 已应用后回滚 UI 并覆盖新设置。
    const legacyCredentialPolicyPresent = Boolean(parsed
        && Object.prototype.hasOwnProperty.call(parsed, 'persistCredentials'));
    // 上一版可能在非原子 userscript 写入中留下“session 新、local 旧”的
    // 双副本；旧策略字段仍在时让 session 胜出。完成升级并删除该字段后，
    // local:credentials 才是唯一权威，残留 session 不得回滚新凭据。
    const activeCredentials = legacyCredentialPolicyPresent && sessionCredentials
        ? sessionCredentials
        : localCredentials
        || sessionCredentials
        || legacyCredentials
        || extractConfigCredentials({});
    if (storedValueRevision !== state.storageRevision
        || storedCredentialsRevision !== state.credentialWatchSequence) {
        if (attempt === 0) return initializeConfig(state, 1);
        settleConcurrentConfigInitialization(state, safePublicConfig, activeCredentials, Boolean(sessionReadError));
        return;
    }
    const normalized = parsed
        ? normalizeConfig(mergeConfigCredentials(parsed, activeCredentials))
        : normalizeConfig(mergeConfigCredentials(new Config(), activeCredentials));
    if (normalized.count < safePublicConfig.count) normalized.count = safePublicConfig.count;
    const serialized = serializeConfig(normalized);

    state.initialized = true;
    state.lastKnownCommittedCredentials = activeCredentials;
    rememberCommittedConfig(state, normalized);
    applyConfig(state, normalized);

    // popup/options/document 可以从后台读取完整凭据，但不是 IndexedDB 写入所有者。
    // 后台已经完成旧存储迁移与检查点；远程页面只水合并监听，不能再次 setItem。
    if (!state.configStorageWriteOwner) {
        if (sessionReadError && legacyCredentialPolicyPresent) state.configStorageWritesBlocked = true;
        state.lastPersistedSerialized = serialized;
        registerCredentialWatch(state);
        return;
    }

    await migrateTrustedConfigStorage(state, {
        storedValue, normalized, serialized, activeCredentials,
        localCredentials, sessionCredentials, legacyCredentials,
        legacyCredentialPolicyPresent, sessionReadError, rawHistory, historyNeedsSanitizing,
    });
}

async function handleInitializeConfigError(
    state: ConfigAuthorityState,
    error: unknown,
    safePublicConfig: Config | null,
    storedValueRevision: number,
    storedCredentialsRevision: number,
    attempt: number,
): Promise<void> {
    // 凭据 I/O 可能在更高 revision 的 watch 到达后失败。此时旧轮次的
    // safePublicConfig 已经过期；先用最新主记录整轮重试。若同一 I/O 继续失败，
    // 下一轮 fallback 也会基于最新公开配置，不能出现旧内容搭配新 revision。
    if (storedValueRevision !== state.storageRevision
        || storedCredentialsRevision !== state.credentialWatchSequence) {
        if (attempt === 0) return initializeConfig(state, 1);
        settleConcurrentConfigInitialization(state, safePublicConfig, undefined, true);
        return;
    }
    // 在任何读取或迁移边界不确定时禁止后续覆盖 local:config；重新加载后会重新尝试水合。
    state.configStorageWritesBlocked = true;
    if (state.initialized) {
        state.lastPersistedSerialized = serializeConfig(state.config);
        console.error('[FluentRead] 配置安全迁移未完成，保留当前运行时与旧存储以便重试', error);
        return;
    }
    // local:config 已成功读取时至少保留其公开字段；凭据相关 I/O 的失败不能把计数等
    // 用户状态回滚到默认值。若连公开配置也无法读取，才使用安全默认配置。
    console.error('[FluentRead] 配置读取或安全迁移失败，保留已读取的公开配置', error);
    const fallback = safePublicConfig ?? new Config();
    state.initialized = true;
    state.lastPersistedSerialized = safePublicConfig ? serializeConfig(fallback) : '';
    rememberCommittedConfig(state, fallback);
    applyConfig(state, fallback);
    // 读取失败时不做清理或迁移，避免把暂时不可用误判为“没有凭据”。
}

export async function initializeConfig(state: ConfigAuthorityState, attempt = 0): Promise<void> {
    let safePublicConfig: Config | null = null;
    let storedValueRevision = state.storageRevision;
    let storedCredentialsRevision = state.credentialWatchSequence;
    try {
        // 在首次回读之前订阅凭据，否则在途旧响应与较早到达的变更之间
        // 存在丢失新 Key 的窗口；水合完成前只记录基线，不发布半套配置。
        registerCredentialWatch(state);
        const initialRead = await readInitialStoredConfig(state);
        const storedValue = initialRead.storedValue;
        const storedCount = initialRead.storedCount;
        storedValueRevision = initialRead.storedValueRevision;

        const parsed = parseStoredConfig(storedValue);
        state.persistedConfigRevision = getStoredConfigRevision(storedValue);
        const publicConfig = parsed
            ? normalizeConfig(sanitizeConfigCredentials(parsed))
            : new Config();
        if (storedCount && storedCount.count > publicConfig.count) {
            publicConfig.count = storedCount.count;
        }
        safePublicConfig = publicConfig;

        // 计数操作日志来自 local:config 与独立的 local:translationCount，必须在任何凭据 I/O 前恢复。
        // 即使 session 读取、迁移或检查点失败，同一 operationId 的重试仍能保持幂等。
        const persistedCountOperations = parsePersistedCountOperations(storedValue);
        if (persistedCountOperations) {
            replaceCompletedCountOperations(state, persistedCountOperations, publicConfig.count);
        }
        if (storedCount?.operations.length) {
            mergeCompletedCountOperations(state, storedCount.operations, publicConfig.count);
        }

        if (!state.trustedCredentialStorageContext) {
            if (storedValueRevision !== state.storageRevision) {
                if (attempt === 0) return initializeConfig(state, 1);
                settleConcurrentConfigInitialization(state, safePublicConfig);
                return;
            }
            // content script 的 location 属于网页 origin，且默认无权访问 storage.session。
            // 只加载公开配置，不在此上下文迁移、回写或监听凭据。
            state.initialized = true;
            state.lastPersistedSerialized = serializeConfig(publicConfig);
            rememberCommittedConfig(state, publicConfig);
            applyConfig(state, publicConfig);
            return;
        }

        await hydrateTrustedContext(
            state,
            storedValue,
            parsed,
            safePublicConfig,
            storedValueRevision,
            attempt,
            (revision) => {storedCredentialsRevision = revision;},
        );
    } catch (error) {
        return handleInitializeConfigError(
            state,
            error,
            safePublicConfig,
            storedValueRevision,
            storedCredentialsRevision,
            attempt,
        );
    }
}
