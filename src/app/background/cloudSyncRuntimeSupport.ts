/**
 * @file src/app/background/cloudSyncRuntimeSupport.ts
 * 文件职责：为后台云同步与云备份运行时提供统一的配置导入导出、学习资产仓库、口令仓库、自动同步调度、可信设置页校验与页签关闭取消装配。
 * 主要内容：复用单一配置导入落地逻辑、共享学习数据同步与本机加密状态存储端口、统一注册常驻与懒加载页签卸载/重载取消监听器，并提供通用的自动同步调度装配器。
 * 模块边界：仅作为后台 composition root 共享装配层，不实现具体云存储协议、差异合并或 UI 消息路由。
 */
import browser from 'webextension-polyfill';
import type {CloudSyncProviderId} from '@/src/core/config/cloudSync';
import {prepareConfigForImport} from '@/src/core/config/transfer';
import {MaterialRepository} from '@/src/features/vocabulary/materialRepository';
import {vocabularyBook} from '@/src/features/vocabulary/repository';
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {PersonalCorrectionRepository} from '@/src/platform/storage/personalCorrectionRepository';
import {
    cloudAutoSyncAlarmName,
    cloudAutoSyncClientId,
    cloudAutoSyncStateKey,
    createCloudAutoSync,
    type CloudAutoSyncAlarmApi,
} from '@/src/services/config/cloudAutoSync';
import {
    createCloudPassphraseStore,
    type CloudPassphraseSessionStorage,
} from '@/src/services/config/cloudPassphraseStore';
import {createLearningCloudSync} from '@/src/services/config/learningCloudSync';
import {config, configReady, prepareHydratedConfigForExport, saveConfig} from '@/src/services/config/store';
import type {
    DriveSyncDirection,
    DriveSyncPreview,
    DriveSyncStatus,
    RemoteSyncCommitOptions,
    RemoteSyncPrepareOptions,
} from '@/src/services/config/remoteConfigSync';
import type {ConfigMutationCoordinator, ConfigPersistenceContext} from './handlers/configPersistence';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import {consumePendingCloudAutoSyncAlarm} from './lazyMessageHandlers';

const ignoreAsyncError = () => undefined;

export function createCloudSyncBasePorts(
    provider: CloudSyncProviderId,
    stateKey: string,
    mutations: ConfigMutationCoordinator,
) {
    const sessionStorage = (browser.storage as unknown as {session?: CloudPassphraseSessionStorage}).session;
    const passphrases = createCloudPassphraseStore({
        provider,
        deviceStorage: configStorage,
        sessionStorage,
    });
    const learning = createLearningCloudSync({
        vocabulary: vocabularyBook,
        personalCorrections: new PersonalCorrectionRepository(configStorage),
        materials: new MaterialRepository(),
    });
    return {
        sessionStorage,
        passphrases,
        syncPorts: {
            snapshot: prepareHydratedConfigForExport,
            async apply(value: Record<string, unknown>) {
                await configReady;
                const imported = prepareConfigForImport({...value, videoServiceDefaultMigrated: true, selectionTranslatorMultiClickDefaultMigrated: true}, config, {credentialMode: 'replace'});
                if (!imported) throw new Error('配置导入失败');
                imported.uiLanguageSetupCompleted = config.uiLanguageSetupCompleted;
                await saveConfig(imported, {recordHistory: true, immediateHistory: true});
            },
            runLocalMutation: <T>(operation: () => Promise<T>) => mutations.run(operation),
            async readState() {
                await configReady;
                return configStorage.getItem(stateKey);
            },
            writeState: (state: unknown) => configStorage.setItem(stateKey, state),
            now: Date.now,
            learning,
        },
    };
}

export function attachCloudSyncTabCancellation(service: {cancelTab(tabId: number): Promise<unknown>}): void {
    browser.tabs.onRemoved.addListener((tabId: number) => {
        void service.cancelTab(tabId).catch(ignoreAsyncError);
    });
    browser.tabs.onUpdated.addListener((tabId: number, change: {status?: string}) => {
        if (change.status === 'loading') void service.cancelTab(tabId).catch(ignoreAsyncError);
    });
}

interface LazyCloudSyncServicePort {
    cancelTab(tabId: number): Promise<unknown>;
    cancel(id?: string, tabId?: number, clientId?: string): Promise<unknown>;
}

export function attachLazyCloudSyncTabCancellation(options: {
    stateKey: string;
    getInitialized: () => {service: LazyCloudSyncServicePort} | undefined;
    ensureInitialized: () => {service: LazyCloudSyncServicePort};
}): void {
    let persistedPreview: {tabId: number; id: string; clientId?: string} | null | undefined;
    let persistedProbe: Promise<{tabId: number; id: string; clientId?: string} | null> | undefined;
    const probePersistedPreview = (): Promise<{tabId: number; id: string; clientId?: string} | null> => {
        if (persistedPreview !== undefined) return Promise.resolve(persistedPreview);
        return persistedProbe ??= (async () => {
            try {
                await configReady;
                const raw = await configStorage.getItem(options.stateKey) as {
                    prepared?: {id?: unknown; tabId?: unknown; clientId?: unknown};
                } | null | undefined;
                const info = typeof raw?.prepared?.tabId === 'number'
                    && typeof raw.prepared.id === 'string' && raw.prepared.id
                    ? {
                        tabId: raw.prepared.tabId,
                        id: raw.prepared.id,
                        ...(typeof raw.prepared.clientId === 'string' && raw.prepared.clientId ? {clientId: raw.prepared.clientId} : {}),
                    }
                    : null;
                persistedPreview = info;
                return info;
            } catch {
                return null;
            } finally {
                persistedProbe = undefined;
            }
        })();
    };
    const handleTabEvent = (tabId: number): void => {
        const current = options.getInitialized();
        if (current) {
            void current.service.cancelTab(tabId).catch(ignoreAsyncError);
            return;
        }
        if (persistedPreview === null) return;
        if (persistedPreview !== undefined && persistedPreview.tabId !== tabId) return;
        void probePersistedPreview().then((owner) => {
            if (!owner || owner.tabId !== tabId) return undefined;
            const loaded = options.getInitialized();
            if (loaded) {
                return owner.clientId ? loaded.service.cancel(owner.id, tabId, owner.clientId) : undefined;
            }
            const runtime = options.ensureInitialized();
            persistedPreview = null;
            return runtime.service.cancelTab(tabId);
        }).catch(ignoreAsyncError);
    };
    browser.tabs.onRemoved.addListener((tabId: number) => {
        handleTabEvent(tabId);
    });
    browser.tabs.onUpdated.addListener((tabId: number, change: {status?: string}) => {
        if (change.status === 'loading') handleTabEvent(tabId);
    });
}

export function isTrustedCloudSyncSender(sender: ConfigPersistenceContext['sender']): boolean {
    return isTrustedSettingsSender(sender, browser.runtime.id, browser.runtime.getURL('options.html'));
}

interface CloudAutoSyncServicePort {
    prepare(passphrase: string, tabId?: number, clientId?: string, includeSensitive?: boolean, options?: RemoteSyncPrepareOptions): Promise<DriveSyncPreview>;
    commit(id: string, passphrase: string, direction: DriveSyncDirection, choices: Record<string, unknown>, tabId?: number, clientId?: string, options?: RemoteSyncCommitOptions): Promise<DriveSyncStatus>;
    cancel(id?: string, tabId?: number, clientId?: string): Promise<void>;
}

export function installCloudAutoSyncRuntime(options: {
    provider: CloudSyncProviderId;
    service: CloudAutoSyncServicePort;
    passphrases: ReturnType<typeof createCloudPassphraseStore>;
    isAvailable: () => Promise<boolean>;
}) {
    const clientId = cloudAutoSyncClientId(options.provider);
    const alarmName = cloudAutoSyncAlarmName(options.provider);
    const autoSync = createCloudAutoSync({
        storage: configStorage,
        alarms: browser.alarms as unknown as CloudAutoSyncAlarmApi,
        alarmName,
        stateKey: cloudAutoSyncStateKey(options.provider),
        isAvailable: options.isAvailable,
        resolvePassphrase: () => options.passphrases.resolveForSync(),
        prepare: (passphrase, includeSensitive, prepareOptions) => options.service.prepare(passphrase, undefined, clientId, includeSensitive, prepareOptions),
        commit: (id, passphrase, direction, choices, commitOptions) => options.service.commit(id, passphrase, direction, choices, undefined, clientId, commitOptions),
        cancel: id => options.service.cancel(id, undefined, clientId),
        isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
        now: Date.now,
    });
    void autoSync.install().then(() => {
        if (consumePendingCloudAutoSyncAlarm(alarmName)) {
            void autoSync.runScheduled().catch(ignoreAsyncError);
        }
    }).catch(ignoreAsyncError);
    return autoSync;
}
