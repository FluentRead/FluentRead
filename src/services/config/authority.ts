/**
 * @file src/services/config/authority.ts
 * 文件职责：独立持有一个配置权威实例的公开快照、凭据水合、存储观察和唯一落盘状态。
 * 主要内容：保护 revision、计数日志与凭据迁移，保留原子多键提交和失败重试；客户端拥有在途字段与 ACK，历史拥有自己的快照队列，权威端只通过类型化端口协作；订阅者异常与水合、落盘和后续通知隔离。
 * 模块边界：导入和构造均不启动 I/O；start 明确注册观察并水合，具体浏览器存储与可信上下文由默认组装根注入。
 */
import type {ConfigClientAuthorityPort} from './mutationClient';
import {prepareConfigPatchFromSnapshot, prepareConfigSaveSnapshot} from '@/src/core/config/mutations';
import {CONFIG_STORAGE_KEY, type SaveConfigOptions} from './protocol';
import {normalizeConfig, type Config} from '@/src/core/config/model';
import {prepareConfigForExport as prepareCompleteConfigSnapshot} from '@/src/core/config/transfer';
import {
    applyConfig,
    cloneNormalizedConfig,
    committedConfigFromStoredValue,
    createConfigAuthorityState,
    notifyListener,
    rememberCommittedConfig,
    type ConfigAuthorityDependencies,
    type ConfigAuthorityState,
    type ConfigListener,
} from './authorityState';
import {
    incrementConfigCount,
    restoreConfigSnapshot,
    saveConfig,
    waitForConfigPersistenceQueue,
} from './authorityPersistence';
import {handleStoredConfigChange, initializeConfig} from './authoritySync';

export type {ConfigAuthorityDependencies} from './authorityState';

function createClientAuthorityPort(state: ConfigAuthorityState): ConfigClientAuthorityPort {
    return {
        knownFields: state.knownFields,
        get config() {return state.config;},
        get initialized() {return state.initialized;},
        get ready() {return state.configReady;},
        get trusted() {return state.trustedCredentialStorageContext;},
        get writesBlocked() {return state.configStorageWritesBlocked;},
        get revision() {return state.persistedConfigRevision;},
        get credentials() {return state.lastKnownCommittedCredentials;},
        get committedConfig() {return state.lastKnownCommittedConfig;},
        get committedRevision() {return state.lastKnownCommittedConfigRevision;},
        get credentialRevision() {return state.credentialWatchSequence;},
        storage: state.storage,
        advanceRevision(revision) {state.persistedConfigRevision = Math.max(state.persistedConfigRevision, revision);},
        acceptCredentials(credentials) {state.lastKnownCommittedCredentials = credentials;},
        publish: (nextConfig) => applyConfig(state, nextConfig),
        rememberCommitted: (value, revision) => rememberCommittedConfig(state, value, revision),
        rememberStored: (value, credentials) => committedConfigFromStoredValue(state, value, credentials),
        receiveStored: (value, options) => handleStoredConfigChange(state, value, options),
        save: (value, options) => saveConfig(state, value, options),
        incrementCount: (delta, operationId) => incrementConfigCount(state, delta, operationId),
    };
}

export function createConfigAuthority(dependencies: ConfigAuthorityDependencies) {
    const state = createConfigAuthorityState(dependencies);

    async function prepareHydratedConfigForExport(): Promise<Record<string, unknown>> {
        await waitForConfigPersistenceQueue(state);
        if (!state.trustedCredentialStorageContext) {
            throw new Error('当前页面无权导出包含 API 凭据的完整备份');
        }
        if (!state.initialized || state.configStorageWritesBlocked) {
            throw new Error('配置或凭据安全水合未完成，无法导出完整备份；请重新加载扩展后重试');
        }
        return prepareCompleteConfigSnapshot(state.config);
    }

    function subscribeConfig(listener: ConfigListener): () => void {
        state.listeners.add(listener);
        if (state.initialized) notifyListener(listener, cloneNormalizedConfig(state.config));
        return () => state.listeners.delete(listener);
    }

    function start(): Promise<void> {
        if (state.started) return state.configReady;
        state.started = true;
        try {
            // 观察先于首次读取，避免启动窗口丢失别的上下文提交。
            state.storage.watch(CONFIG_STORAGE_KEY, (value) => handleStoredConfigChange(state, value));
            void initializeConfig(state)
                .finally(() => {state.initializationStoredConfig = null;})
                .then(state.resolveReady, state.rejectReady);
        } catch (error) {
            state.rejectReady(error);
        }
        return state.configReady;
    }

    return {
        config: state.config,
        configReady: state.configReady,
        start,
        clientPort: createClientAuthorityPort(state),
        restore: (normalized: Config) => restoreConfigSnapshot(state, normalized),
        subscribeConfig,
        getConfigRevision: () => state.persistedConfigRevision,
        prepareHydratedConfigForExport,
        prepareConfigSaveRequest: (value: unknown, currentValue: unknown = state.config, allowCredentialUpdates = false) =>
            prepareConfigSaveSnapshot(value, currentValue, allowCredentialUpdates),
        prepareConfigPatchRequest: (
            value: unknown,
            expectedValue: unknown,
            currentValue: unknown = state.config,
            allowCredentialUpdates = false,
        ) => prepareConfigPatchFromSnapshot(value, expectedValue, normalizeConfig(currentValue), allowCredentialUpdates, state.knownFields),
        saveConfig: (value: unknown = state.config, options: SaveConfigOptions = {}) => saveConfig(state, value, options),
        incrementConfigCount: (delta: number, operationId?: string) => incrementConfigCount(state, delta, operationId),
        waitForConfigPersistenceQueue: () => waitForConfigPersistenceQueue(state),
    };
}

export type ConfigAuthority = ReturnType<typeof createConfigAuthority>;
