/**
 * @file src/services/config/authorityState.ts
 * 文件职责：定义配置权威实例的共享状态结构、规范克隆、计数操作日志和提交影子辅助函数。
 * 主要内容：封装 ConfigAuthorityDependencies 与 ConfigAuthorityState，提供计数操作日志解析/截断、存储记录构造、订阅者隔离通知、已提交快照记忆与写入守卫。
 * 模块边界：仅操作传入的 ConfigAuthorityState 与纯配置模型；不启动浏览器存储 I/O 或注册监听器。
 */
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import type {ConfigMutationClient} from './mutationClient';
import type {ConfigHistoryRuntime} from './historyRuntime';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {cloneConfigValue} from '@/src/core/config/model/clone';
import {extractConfigCredentials, mergeConfigCredentials, type ConfigCredentials} from '@/src/core/config/credentials';
import {toPublicConfig} from './history';
import {CONFIG_REVISION_FIELD, getStoredConfigRevision, parseStoredConfig} from './schema';
import {parseConfigCountIncrement, parseConfigCountOperationId} from './count';

export interface ConfigAuthorityDependencies {
    storage: ConfigStoragePort;
    trustedContext: boolean;
    client(): ConfigMutationClient;
    history(): ConfigHistoryRuntime;
}

export type ConfigListener = (nextConfig: Config) => void;

export interface PersistedCountOperation {
    id: string;
    delta: number;
    count: number;
}

export const CONFIG_COUNT_OPERATION_CACHE_LIMIT = 1_024;
export const CONFIG_COUNT_OPERATIONS_FIELD = '__fluentCountOperations' as const;
export const CONFIG_COUNT_STORAGE_KEY = 'local:translationCount' as const;
export const CONFIG_HISTORY_SANITIZED_MARKER_KEY = 'meta:historySanitizedV1' as const;

export interface PersistedCountRecord {
    count: number;
    operations: PersistedCountOperation[];
}

export interface ConfigAuthorityState {
    readonly dependencies: ConfigAuthorityDependencies;
    readonly storage: ConfigStoragePort;
    readonly trustedCredentialStorageContext: boolean;
    readonly configStorageWriteOwner: boolean;
    readonly config: Config;
    readonly knownFields: Set<string>;
    readonly listeners: Set<ConfigListener>;
    readonly completedCountOperations: Map<string, {delta: number; count: number}>;
    readonly activeCountOperations: Map<string, {delta: number; promise: Promise<number>}>;
    cachedCountOperations: PersistedCountOperation[] | null;
    readonly configReady: Promise<void>;
    resolveReady: () => void;
    rejectReady: (error: unknown) => void;
    started: boolean;
    storageRevision: number;
    initializationStoredConfig: Record<string, unknown> | null;
    initialized: boolean;
    lastPersistedSerialized: string;
    writeRevision: number;
    writeQueue: Promise<void>;
    persistedConfigRevision: number;
    lastKnownCommittedCredentials: ConfigCredentials | null;
    lastKnownCommittedConfig: Config | null;
    lastKnownCommittedConfigRevision: number;
    credentialWatchSequence: number;
    credentialWatchRegistered: boolean;
    configStorageWritesBlocked: boolean;
}

export function cloneNormalizedConfig(source: Config): Config {
    return cloneConfigValue(source, Object.create(Config.prototype) as Record<string, unknown>) as Config;
}

export function createConfigAuthorityState(dependencies: ConfigAuthorityDependencies): ConfigAuthorityState {
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const configReady = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    const config = new Config();
    // 在观察和水合之前冻结规范字段；复用唯一公开实例，避免额外默认对象或 watch 扩权。
    const knownFields = new Set(Object.keys(config));
    return {
        dependencies,
        storage: dependencies.storage,
        trustedCredentialStorageContext: dependencies.trustedContext,
        configStorageWriteOwner: dependencies.storage.writeOwner !== false,
        config,
        knownFields,
        listeners: new Set<ConfigListener>(),
        completedCountOperations: new Map(),
        activeCountOperations: new Map(),
        cachedCountOperations: null,
        configReady,
        resolveReady,
        rejectReady,
        started: false,
        storageRevision: 0,
        initializationStoredConfig: null,
        initialized: false,
        lastPersistedSerialized: '',
        writeRevision: 0,
        writeQueue: Promise.resolve(),
        persistedConfigRevision: 0,
        lastKnownCommittedCredentials: null,
        lastKnownCommittedConfig: null,
        lastKnownCommittedConfigRevision: 0,
        credentialWatchSequence: 0,
        credentialWatchRegistered: false,
        configStorageWritesBlocked: false,
    };
}

export function parsePersistedCountOperations(value: unknown): PersistedCountOperation[] | null {
    const record = parseStoredConfig(value);
    const rawOperations = record?.[CONFIG_COUNT_OPERATIONS_FIELD];
    if (!Array.isArray(rawOperations)) return null;
    return parseRawCountOperations(rawOperations);
}

function parseRawCountOperations(rawOperations: readonly unknown[]): PersistedCountOperation[] {
    const operations: PersistedCountOperation[] = [];
    for (const entry of rawOperations.slice(-CONFIG_COUNT_OPERATION_CACHE_LIMIT)) {
        if (!entry || typeof entry !== 'object') continue;
        const candidate = entry as Partial<PersistedCountOperation>;
        const id = parseConfigCountOperationId(candidate.id);
        const delta = parseConfigCountIncrement(candidate.delta);
        if (!id || delta === null || !Number.isSafeInteger(candidate.count) || Number(candidate.count) < delta) continue;
        operations.push({id, delta, count: Number(candidate.count)});
    }
    return operations;
}

export function parsePersistedCountRecord(value: unknown): PersistedCountRecord | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const candidate = value as {count?: unknown; operations?: unknown};
    if (!Number.isSafeInteger(candidate.count) || Number(candidate.count) < 0) return null;
    const operations = Array.isArray(candidate.operations) ? parseRawCountOperations(candidate.operations) : [];
    return {count: Number(candidate.count), operations};
}

export function mergeCompletedCountOperations(
    state: ConfigAuthorityState,
    operations: readonly PersistedCountOperation[],
    maximumCount: number,
): void {
    let changed = false;
    for (const operation of operations) {
        if (operation.count <= maximumCount) {
            state.completedCountOperations.set(operation.id, {delta: operation.delta, count: operation.count});
            changed = true;
        }
    }
    if (changed) state.cachedCountOperations = null;
}

export function replaceCompletedCountOperations(
    state: ConfigAuthorityState,
    operations: PersistedCountOperation[],
    maximumCount: number,
): void {
    state.completedCountOperations.clear();
    const cached: PersistedCountOperation[] = [];
    for (const operation of operations) {
        if (operation.count <= maximumCount) {
            state.completedCountOperations.set(operation.id, {delta: operation.delta, count: operation.count});
            cached.push(operation);
        }
    }
    state.cachedCountOperations = cached.slice(-CONFIG_COUNT_OPERATION_CACHE_LIMIT);
}

export function getPersistedCountOperations(
    state: ConfigAuthorityState,
    nextOperation?: PersistedCountOperation,
): PersistedCountOperation[] {
    let operations = state.cachedCountOperations;
    if (!operations) {
        operations = [...state.completedCountOperations].map(([id, value]) => ({id, ...value}))
            .slice(-CONFIG_COUNT_OPERATION_CACHE_LIMIT);
        state.cachedCountOperations = operations;
    }
    if (!nextOperation) return operations;
    // 唯一调用方已在水合前后检查完成日志；进入此处的新操作 ID 尚未提交。
    return operations.length >= CONFIG_COUNT_OPERATION_CACHE_LIMIT
        ? [...operations.slice(-(CONFIG_COUNT_OPERATION_CACHE_LIMIT - 1)), nextOperation]
        : [...operations, nextOperation];
}

/** 从已脱敏公开对象构造带 revision 的公开投影，避免重复 normalizeConfig。 */
export function buildPublicConfigProjectionFromPublic(
    publicConfig: Record<string, unknown>,
    revision: number,
): Record<string, unknown> {
    return revision > 0 ? {...publicConfig, [CONFIG_REVISION_FIELD]: revision} : {...publicConfig};
}

/** 构造严格脱敏的公开配置投影：经 toPublicConfig 移除所有凭据字段，仅保留非敏感公开配置及 revision。 */
export function buildPublicConfigProjection(config: Config, revision: number): Record<string, unknown> {
    return buildPublicConfigProjectionFromPublic(toPublicConfig(config) as unknown as Record<string, unknown>, revision);
}

export function createStoredConfigRecord(
    state: ConfigAuthorityState,
    nextConfig: Config,
    revision: number,
    countOperations = getPersistedCountOperations(state),
    publicConfig: Record<string, unknown> = toPublicConfig(nextConfig) as unknown as Record<string, unknown>,
): Record<string, unknown> {
    return {
        ...publicConfig,
        [CONFIG_REVISION_FIELD]: revision,
        ...(state.trustedCredentialStorageContext && countOperations.length > 0
            ? {[CONFIG_COUNT_OPERATIONS_FIELD]: countOperations}
            : {}),
    };
}

export function notifyListener(listener: ConfigListener, snapshot: Config): void {
    try {
        listener(snapshot);
    } catch {
        console.warn('[FluentRead] 配置订阅通知失败');
    }
}

export function notifyListeners(state: ConfigAuthorityState, nextConfig: Config): void {
    if (state.listeners.size === 0) return;
    const snapshot = cloneNormalizedConfig(nextConfig);
    // UI/副作用订阅失败不能被 initializeConfig 误判为迁移失败，也不能阻止落盘。
    state.listeners.forEach((listener) => notifyListener(listener, snapshot));
}

export function applyConfig(state: ConfigAuthorityState, nextConfig: Config): void {
    Object.assign(state.config, nextConfig);
    notifyListeners(state, state.config);
}

export function rememberCommittedConfig(
    state: ConfigAuthorityState,
    value: unknown,
    revision = state.persistedConfigRevision,
): Config {
    const normalized = value instanceof Config ? cloneNormalizedConfig(value) : normalizeConfig(value);
    // revision 来自已校验的存储/响应；本地递增在写入前另行检查溢出。
    if (!state.lastKnownCommittedConfig || revision >= state.lastKnownCommittedConfigRevision) {
        state.lastKnownCommittedConfig = normalized;
        state.lastKnownCommittedConfigRevision = revision;
    }
    return state.lastKnownCommittedConfig;
}

export function committedConfigFromStoredValue(
    state: ConfigAuthorityState,
    value: unknown,
    credentials: ConfigCredentials | null = state.lastKnownCommittedCredentials,
): Config | null {
    const parsed = parseStoredConfig(value);
    if (!parsed) return null;
    return rememberCommittedConfig(
        state,
        mergeConfigCredentials(parsed, credentials || extractConfigCredentials(state.config)),
        getStoredConfigRevision(parsed),
    );
}

export function assertConfigStorageWritesAllowed(state: ConfigAuthorityState): void {
    if (!state.configStorageWriteOwner) {
        throw new Error('当前上下文必须通过后台配置协议保存');
    }
    if (state.configStorageWritesBlocked) {
        throw new Error('配置安全迁移未完成，暂不写入存储；请重新加载扩展后重试');
    }
}
