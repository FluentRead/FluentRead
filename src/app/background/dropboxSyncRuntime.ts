/**
 * @file src/app/background/dropboxSyncRuntime.ts
 * 文件职责：在扩展后台装配 Dropbox PKCE 授权、应用文件夹存储、端到端口令仓库、学习资产同步与可信设置页消息处理器。
 * 主要内容：从构建宏读取可选公开 App Key、连接 browser.storage.session 短期令牌存储、接入完整配置导入导出及共享修改队列，并在所属设置页签关闭或重新加载时取消待确认同步。
 * 模块边界：仅负责依赖装配；不自行实现差异合并或向设置页返回访问令牌与口令明文。
 */
import browser from 'webextension-polyfill';
import {createDropboxAuth, DropboxError, type DropboxIdentity} from '@/src/platform/dropbox/auth';
import {createDropboxApi} from '@/src/platform/dropbox/api';
import {DROPBOX_DEFAULT_APP_KEY, DROPBOX_SYNC_MESSAGE_TYPE, DROPBOX_SYNC_STATE_KEY} from '@/src/platform/dropbox/constants';
import {createDropboxSync} from '@/src/services/config/dropboxSync';
import {
    attachLazyCloudSyncTabCancellation,
    createCloudSyncBasePorts,
    isTrustedCloudSyncSender,
} from './cloudSyncRuntimeSupport';
import {createCloudSyncHandler, type CloudSyncHandlerMessage} from './handlers/cloudSyncHandler';
import type {ConfigMutationCoordinator, ConfigPersistenceContext} from './handlers/configPersistence';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

declare const __FLUENTREAD_DROPBOX_APP_KEY__: string | undefined;

export interface DropboxSyncMessage extends CloudSyncHandlerMessage {
    type: typeof DROPBOX_SYNC_MESSAGE_TYPE;
}

export interface DropboxSyncRuntimeOptions {
    appKey?: string;
}

export function createDropboxSyncRuntime(
    mutations: ConfigMutationCoordinator,
    options?: DropboxSyncRuntimeOptions,
): BackgroundMessageHandler<ConfigPersistenceContext, DropboxSyncMessage> {
    const envAppKey = typeof __FLUENTREAD_DROPBOX_APP_KEY__ === 'string'
        ? __FLUENTREAD_DROPBOX_APP_KEY__.trim()
        : '';
    const configuredAppKey = options?.appKey !== undefined
        ? options.appKey.trim()
        : (envAppKey || DROPBOX_DEFAULT_APP_KEY);
    let initialized: {
        service: ReturnType<typeof createDropboxSync>;
        handler: BackgroundMessageHandler<ConfigPersistenceContext, DropboxSyncMessage>;
    } | undefined;
    const ensureInitialized = () => {
        if (initialized) return initialized;
        const identity = (browser as unknown as {identity?: DropboxIdentity}).identity;
        const {sessionStorage, passphrases, syncPorts} = createCloudSyncBasePorts('dropbox', DROPBOX_SYNC_STATE_KEY, mutations);
        const service = createDropboxSync({
            auth: createDropboxAuth({
                appKey: configuredAppKey,
                identity,
                sessionStorage,
                fetch: (...args) => fetch(...args),
                now: Date.now,
            }),
            api: createDropboxApi((...args) => fetch(...args)),
            ...syncPorts,
        });
        const handler = createCloudSyncHandler<DropboxSyncMessage>({
            type: DROPBOX_SYNC_MESSAGE_TYPE,
            service,
            trusted: isTrustedCloudSyncSender,
            passphrases,
            errors: {
                untrusted: {success: false, error: 'Dropbox 同步仅允许从扩展设置页面操作。'},
                invalidAction: {success: false, error: '无效的 Dropbox 同步操作。'},
            },
            mapError(error) {
                if (error instanceof DropboxError) {
                    return {success: false, error: error.message, errorKey: error.errorKey};
                }
                return undefined;
            },
        });
        initialized = {service, handler};
        return initialized;
    };
    attachLazyCloudSyncTabCancellation({
        stateKey: DROPBOX_SYNC_STATE_KEY,
        getInitialized: () => initialized,
        ensureInitialized,
    });
    return {
        type: DROPBOX_SYNC_MESSAGE_TYPE,
        handle: (message, context) => ensureInitialized().handler.handle(message, context),
    };
}
