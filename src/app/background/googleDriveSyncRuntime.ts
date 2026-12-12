/**
 * @file src/app/background/googleDriveSyncRuntime.ts
 * 文件职责：为后台加密同步服务连接现有完整配置、学习数据仓库、端到端口令仓库与 Chrome/Chromium 双通道身份端口。
 * 主要内容：浏览器低熵品牌信息、原生与 Web 授权客户端装配、内存级会话令牌存储、完整凭据读写、密文基线、可选学习资产同步、端到端口令隔离存储、设置页校验，以及由后台处理所属页签关闭或重新加载。
 * 模块边界：仅装配依赖；配置写入复用现有持久化与修改队列，不向内容脚本公开密文基线、令牌或口令。
 */
import {createDriveAuth, type DriveBrowserData, type DriveIdentity} from '@/src/platform/google-drive/auth';
import {createDriveApi} from '@/src/platform/google-drive/api';
import {GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID, GOOGLE_DRIVE_SYNC_STATE_KEY} from '@/src/platform/google-drive/constants';
import {createGoogleDriveSync} from '@/src/services/config/googleDriveSync';
import {
    attachLazyCloudSyncTabCancellation,
    createCloudSyncBasePorts,
    isTrustedCloudSyncSender,
} from './cloudSyncRuntimeSupport';
import {createGoogleDriveSyncHandler, GOOGLE_DRIVE_SYNC_MESSAGE_TYPE, type DriveSyncMessage} from './handlers/googleDriveSync';
import type {ConfigMutationCoordinator, ConfigPersistenceContext} from './handlers/configPersistence';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';

declare const __FLUENTREAD_GOOGLE_WEB_CLIENT_ID__: string | undefined;

export function createGoogleDriveSyncRuntime(
    mutations: ConfigMutationCoordinator,
): BackgroundMessageHandler<ConfigPersistenceContext, DriveSyncMessage> {
    const webClientId = typeof __FLUENTREAD_GOOGLE_WEB_CLIENT_ID__ === 'string' && __FLUENTREAD_GOOGLE_WEB_CLIENT_ID__
        ? __FLUENTREAD_GOOGLE_WEB_CLIENT_ID__
        : GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID;
    let initialized: {
        service: ReturnType<typeof createGoogleDriveSync>;
        handler: ReturnType<typeof createGoogleDriveSyncHandler>;
    } | undefined;
    const ensureInitialized = () => {
        if (initialized) return initialized;
        const nativeChrome = (globalThis as unknown as {chrome?: {identity?: DriveIdentity}}).chrome;
        const {sessionStorage, passphrases, syncPorts} = createCloudSyncBasePorts('google-drive', GOOGLE_DRIVE_SYNC_STATE_KEY, mutations);
        const service = createGoogleDriveSync({
            auth: createDriveAuth({
                userAgent: () => navigator.userAgent,
                userAgentData: () => (navigator as Navigator & {userAgentData?: DriveBrowserData}).userAgentData,
                identity: nativeChrome?.identity,
                runtime: browser.runtime,
                fetch: (...args) => fetch(...args),
                webClientId,
                sessionStorage,
                now: Date.now,
            }),
            api: createDriveApi((...args) => fetch(...args)),
            ...syncPorts,
        });
        const handler = createGoogleDriveSyncHandler(service, isTrustedCloudSyncSender, {passphrases});
        initialized = {service, handler};
        return initialized;
    };
    attachLazyCloudSyncTabCancellation({
        stateKey: GOOGLE_DRIVE_SYNC_STATE_KEY,
        getInitialized: () => initialized,
        ensureInitialized,
    });
    return {
        type: GOOGLE_DRIVE_SYNC_MESSAGE_TYPE,
        handle: (message, context) => ensureInitialized().handler.handle(message, context),
    };
}
