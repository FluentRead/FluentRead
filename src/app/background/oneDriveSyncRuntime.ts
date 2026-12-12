/**
 * @file src/app/background/oneDriveSyncRuntime.ts
 * 文件职责：在扩展后台装配 Microsoft OneDrive PKCE 授权、应用文件夹存储、端到端口令仓库、学习资产同步与可信设置页消息处理器。
 * 主要内容：从构建宏读取可选公开 Client ID、连接 browser.storage.session 短期令牌存储、接入完整配置导入导出及共享修改队列，并在所属设置页签关闭或重新加载时取消待确认同步。
 * 模块边界：仅负责依赖装配；不自行实现差异合并或向设置页返回访问令牌与口令明文。
 */
import browser from 'webextension-polyfill';
import {createOneDriveAuth, OneDriveError, type OneDriveIdentity} from '@/src/platform/onedrive/auth';
import {createOneDriveApi} from '@/src/platform/onedrive/api';
import {ONEDRIVE_MESSAGE_TYPE, ONEDRIVE_STATE_KEY} from '@/src/platform/onedrive/constants';
import {createOneDriveSync} from '@/src/services/config/oneDriveSync';
import {
    attachLazyCloudSyncTabCancellation,
    createCloudSyncBasePorts,
    isTrustedCloudSyncSender,
} from './cloudSyncRuntimeSupport';
import {createCloudSyncHandler, type CloudSyncHandlerMessage} from './handlers/cloudSyncHandler';
import type {ConfigMutationCoordinator, ConfigPersistenceContext} from './handlers/configPersistence';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

declare const __FLUENTREAD_ONEDRIVE_CLIENT_ID__: string | undefined;

export interface OneDriveSyncMessage extends CloudSyncHandlerMessage {
    type: typeof ONEDRIVE_MESSAGE_TYPE;
}

export interface OneDriveSyncRuntimeOptions {
    clientId?: string;
}

export function createOneDriveSyncRuntime(
    mutations: ConfigMutationCoordinator,
    options?: OneDriveSyncRuntimeOptions,
): BackgroundMessageHandler<ConfigPersistenceContext, OneDriveSyncMessage> {
    const configuredClientId = options?.clientId !== undefined
        ? options.clientId.trim()
        : typeof __FLUENTREAD_ONEDRIVE_CLIENT_ID__ === 'string'
            ? __FLUENTREAD_ONEDRIVE_CLIENT_ID__.trim()
            : '';
    let initialized: {
        service: ReturnType<typeof createOneDriveSync>;
        handler: BackgroundMessageHandler<ConfigPersistenceContext, OneDriveSyncMessage>;
    } | undefined;
    const ensureInitialized = () => {
        if (initialized) return initialized;
        const identity = (browser as unknown as {identity?: OneDriveIdentity}).identity;
        const {sessionStorage, passphrases, syncPorts} = createCloudSyncBasePorts('onedrive', ONEDRIVE_STATE_KEY, mutations);
        const service = createOneDriveSync({
            auth: createOneDriveAuth({
                clientId: configuredClientId,
                identity,
                sessionStorage,
                fetch: (...args) => fetch(...args),
                now: Date.now,
            }),
            api: createOneDriveApi((...args) => fetch(...args)),
            ...syncPorts,
        });
        const handler = createCloudSyncHandler<OneDriveSyncMessage>({
            type: ONEDRIVE_MESSAGE_TYPE,
            service,
            trusted: isTrustedCloudSyncSender,
            passphrases,
            errors: {
                untrusted: {success: false, error: 'OneDrive 同步仅允许从扩展设置页面操作。'},
                invalidAction: {success: false, error: '无效的 OneDrive 同步操作。'},
            },
            mapError(error) {
                if (error instanceof OneDriveError) {
                    return {success: false, error: error.message, errorKey: error.errorKey};
                }
                return undefined;
            },
        });
        initialized = {service, handler};
        return initialized;
    };
    attachLazyCloudSyncTabCancellation({
        stateKey: ONEDRIVE_STATE_KEY,
        getInitialized: () => initialized,
        ensureInitialized,
    });
    return {
        type: ONEDRIVE_MESSAGE_TYPE,
        handle: (message, context) => ensureInitialized().handler.handle(message, context),
    };
}
