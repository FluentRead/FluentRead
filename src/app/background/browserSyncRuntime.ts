/**
 * @file src/app/background/browserSyncRuntime.ts
 * 文件职责：在扩展后台装配浏览器原生同步（browser.storage.sync）服务、自定义 E2EE 口令仓库、学习资产同步、定时自动同步与可信设置页消息处理器。
 * 主要内容：探测 browser.storage.sync 能力，接入强制自定义 E2EE 护栏的同步服务与独立隔离的自动同步闹钟/状态键，暴露配额查询动作与脱敏错误映射，并在页签关闭或刷新时取消未完成预览。
 * 模块边界：属于后台 composition root，只装配依赖与消息处理器；编解码与存储分片由 codec/api 实现，合并与隐私规则由 services 实现。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {config, configReady, prepareHydratedConfigForExport, saveConfig} from '@/src/services/config/store';
import {prepareConfigForImport} from '@/src/core/config/transfer';
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {PersonalCorrectionRepository} from '@/src/platform/storage/personalCorrectionRepository';
import {vocabularyBook} from '@/src/features/vocabulary/repository';
import {MaterialRepository} from '@/src/features/vocabulary/materialRepository';
import {createBrowserSyncAuth, type BrowserSyncStorageArea} from '@/src/platform/browser-sync/auth';
import {createBrowserSyncApi} from '@/src/platform/browser-sync/api';
import {
    BROWSER_SYNC_MESSAGE_TYPE,
    BROWSER_SYNC_STATE_KEY,
    BrowserSyncError,
} from '@/src/platform/browser-sync/constants';
import {createBrowserSync} from '@/src/services/config/browserSync';
import {createLearningCloudSync} from '@/src/services/config/learningCloudSync';
import {createCloudPassphraseStore, type CloudPassphraseSessionStorage} from '@/src/services/config/cloudPassphraseStore';
import {
    cloudAutoSyncAlarmName,
    cloudAutoSyncClientId,
    cloudAutoSyncStateKey,
    createCloudAutoSync,
    type CloudAutoSyncAlarmApi,
} from '@/src/services/config/cloudAutoSync';
import {createCloudSyncHandler, type CloudSyncHandlerMessage} from './handlers/cloudSyncHandler';
import {isTrustedSettingsSender} from './handlers/trustedSettingsSender';
import type {ConfigMutationCoordinator, ConfigPersistenceContext} from './handlers/configPersistence';

export {BROWSER_SYNC_MESSAGE_TYPE};

export interface BrowserSyncMessage extends CloudSyncHandlerMessage {
    type: typeof BROWSER_SYNC_MESSAGE_TYPE;
}

export interface BrowserSyncHandlerExtras {
    passphrases?: ReturnType<typeof createCloudPassphraseStore>;
    autoSync?: ReturnType<typeof createCloudAutoSync>;
}

export function createBrowserSyncHandler(
    service: ReturnType<typeof createBrowserSync>,
    trusted: (sender: ConfigPersistenceContext['sender']) => boolean,
    extras?: BrowserSyncHandlerExtras,
): BackgroundMessageHandler<ConfigPersistenceContext, BrowserSyncMessage> {
    return createCloudSyncHandler<BrowserSyncMessage>({
        type: BROWSER_SYNC_MESSAGE_TYPE,
        service,
        trusted,
        passphrases: extras?.passphrases,
        autoSync: extras?.autoSync,
        extraActions: {
            quotaStatus: () => service.quotaStatus(),
        },
        errors: {
            untrusted: {
                success: false,
                error: '浏览器原生同步仅允许从扩展设置页面操作。',
                errorKey: 'settings.browserSync.error.trusted',
            },
            invalidAction: {
                success: false,
                error: '无效的浏览器原生同步操作。',
                errorKey: 'settings.browserSync.error.action',
            },
            tooLarge: {
                success: false,
                error: '配置超出浏览器原生同步配额上限（约 92 KB），请精简配置或改用其他云同步后端。',
                errorKey: 'settings.browserSync.error.quota',
            },
        },
        mapError(error) {
            if (error instanceof BrowserSyncError) {
                return {
                    success: false,
                    error: error.message,
                    errorKey: `settings.browserSync.error.${error.code}`,
                };
            }
            return undefined;
        },
    });
}

export function createBrowserSyncRuntime(mutations: ConfigMutationCoordinator) {
    const syncStorage = (browser.storage as unknown as {sync?: BrowserSyncStorageArea}).sync;
    const sessionStorage = (browser.storage as unknown as {session?: CloudPassphraseSessionStorage}).session;
    const passphrases = createCloudPassphraseStore({
        provider: 'browser-sync',
        deviceStorage: configStorage,
        sessionStorage,
    });
    const learning = createLearningCloudSync({
        vocabulary: vocabularyBook,
        personalCorrections: new PersonalCorrectionRepository(configStorage),
        materials: new MaterialRepository(),
    });
    const auth = createBrowserSyncAuth({storage: syncStorage});
    const api = createBrowserSyncApi();
    const service = createBrowserSync({
        auth,
        api,
        inspectQuota: () => api.inspectQuota(syncStorage),
        snapshot: prepareHydratedConfigForExport,
        async apply(value) {
            await configReady;
            const imported = prepareConfigForImport({...value, videoServiceDefaultMigrated: true}, config, {credentialMode: 'replace'});
            if (!imported) throw new Error('配置导入失败');
            imported.uiLanguageSetupCompleted = config.uiLanguageSetupCompleted;
            await saveConfig(imported, {recordHistory: true, immediateHistory: true});
        },
        readState: () => configStorage.getItem(BROWSER_SYNC_STATE_KEY),
        writeState: state => configStorage.setItem(BROWSER_SYNC_STATE_KEY, state),
        now: Date.now,
        learning,
    });
    const autoSyncClientId = cloudAutoSyncClientId('browser-sync');
    const autoSync = createCloudAutoSync({
        storage: configStorage,
        alarms: browser.alarms as unknown as CloudAutoSyncAlarmApi,
        alarmName: cloudAutoSyncAlarmName('browser-sync'),
        stateKey: cloudAutoSyncStateKey('browser-sync'),
        isAvailable: async () => auth.availability().available,
        resolvePassphrase: () => passphrases.resolveForSync(),
        prepare: (passphrase, includeSensitive, options) => service.prepare(passphrase, undefined, autoSyncClientId, includeSensitive, options),
        commit: (id, passphrase, direction, choices, options) => mutations.run(() => service.commit(id, passphrase, direction, choices, undefined, autoSyncClientId, options)),
        cancel: id => service.cancel(id, undefined, autoSyncClientId),
        isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
        now: Date.now,
    });
    const ignoreAsyncError = () => undefined;
    void autoSync.install().catch(ignoreAsyncError);
    browser.tabs.onRemoved.addListener((tabId: number) => {void service.cancelTab(tabId).catch(ignoreAsyncError);});
    browser.tabs.onUpdated.addListener((tabId: number, change: {status?: string}) => {if (change.status === 'loading') void service.cancelTab(tabId).catch(ignoreAsyncError);});
    return createBrowserSyncHandler(
        {...service, commit: (...args) => mutations.run(() => service.commit(...args))},
        sender => isTrustedSettingsSender(sender, browser.runtime.id, browser.runtime.getURL('options.html')),
        {passphrases, autoSync},
    );
}
