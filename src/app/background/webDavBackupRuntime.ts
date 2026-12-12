/**
 * @file src/app/background/webDavBackupRuntime.ts
 * 文件职责：在扩展后台装配 WebDAV 连接仓库、网络端口、学习数据同步、端到端口令仓库、自动同步调度与现有配置持久化。
 * 主要内容：复用完整凭据快照及导入历史，按设置页授权消息，安装默认关闭的 WebDAV 定时自动同步闹钟，并在所属页签关闭时清除预览。
 * 模块边界：只装配依赖；云备份与自动同步规则由服务实现；连接记录与自定义口令留在后台加密 IndexedDB 中。
 */
import {configStorage} from '@/src/platform/storage/configStorageRuntime';
import {createWebDavConnectionStore, WEBDAV_SYNC_STATE_KEY} from '@/src/platform/webdav/connection';
import {createWebDavApi} from '@/src/platform/webdav/api';
import {createWebDavBackup} from '@/src/services/config/webDavBackup';
import {
    attachCloudSyncTabCancellation,
    createCloudSyncBasePorts,
    installCloudAutoSyncRuntime,
    isTrustedCloudSyncSender,
} from './cloudSyncRuntimeSupport';
import {createWebDavBackupHandler} from './handlers/webDavBackup';
import type {ConfigMutationCoordinator} from './handlers/configPersistence';

export function createWebDavBackupRuntime(mutations: ConfigMutationCoordinator) {
    const {passphrases, syncPorts} = createCloudSyncBasePorts('webdav', WEBDAV_SYNC_STATE_KEY, mutations);
    const service = createWebDavBackup({
        connections: createWebDavConnectionStore(configStorage),
        api: createWebDavApi((...args) => fetch(...args)),
        ...syncPorts,
        removeState: () => configStorage.removeItem(WEBDAV_SYNC_STATE_KEY),
    });
    const autoSync = installCloudAutoSyncRuntime({
        provider: 'webdav',
        service,
        passphrases,
        isAvailable: async () => Boolean(await service.settings()),
    });
    attachCloudSyncTabCancellation(service);
    return createWebDavBackupHandler(service, isTrustedCloudSyncSender, {passphrases, autoSync});
}
