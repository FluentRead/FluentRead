/**
 * @file src/app/background/browserSyncRuntime.ts
 * 文件职责：在扩展后台装配浏览器原生同步（browser.storage.sync）服务、自定义 E2EE 口令仓库、学习资产同步、定时自动同步与可信设置页消息处理器。
 * 主要内容：探测 browser.storage.sync 能力，接入强制自定义 E2EE 护栏的同步服务与独立隔离的自动同步闹钟/状态键，暴露配额查询动作与脱敏错误映射，并在页签关闭或刷新时取消未完成预览。
 * 模块边界：属于后台 composition root，只装配依赖与消息处理器；编解码与存储分片由 codec/api 实现，合并与隐私规则由 services 实现。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {createBrowserSyncAuth, type BrowserSyncStorageArea} from '@/src/platform/browser-sync/auth';
import {createBrowserSyncApi} from '@/src/platform/browser-sync/api';
import {
    BROWSER_SYNC_MESSAGE_TYPE,
    BROWSER_SYNC_STATE_KEY,
    BrowserSyncError,
} from '@/src/platform/browser-sync/constants';
import {createBrowserSync} from '@/src/services/config/browserSync';
import type {createCloudPassphraseStore} from '@/src/services/config/cloudPassphraseStore';
import type {createCloudAutoSync} from '@/src/services/config/cloudAutoSync';
import {
    attachCloudSyncTabCancellation,
    createCloudSyncBasePorts,
    installCloudAutoSyncRuntime,
    isTrustedCloudSyncSender,
} from './cloudSyncRuntimeSupport';
import {createCloudSyncHandler, type CloudSyncHandlerMessage} from './handlers/cloudSyncHandler';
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
    const {passphrases, syncPorts} = createCloudSyncBasePorts('browser-sync', BROWSER_SYNC_STATE_KEY, mutations);
    const auth = createBrowserSyncAuth({storage: syncStorage});
    const api = createBrowserSyncApi();
    const service = createBrowserSync({
        auth,
        api,
        inspectQuota: () => api.inspectQuota(syncStorage),
        ...syncPorts,
    });
    const autoSync = installCloudAutoSyncRuntime({
        provider: 'browser-sync',
        service,
        passphrases,
        isAvailable: async () => auth.availability().available,
    });
    attachCloudSyncTabCancellation(service);
    return createBrowserSyncHandler(service, isTrustedCloudSyncSender, {passphrases, autoSync});
}
