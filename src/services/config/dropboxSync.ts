/**
 * @file src/services/config/dropboxSync.ts
 * 文件职责：将 Dropbox 端口接入共用的配置与学习资产云备份事务。
 * 主要内容：复用 remoteConfigSync 的预览、端到端口令加密、三方合并、删除与清理契约，并绑定 Dropbox 账号切换错误文案。
 * 模块边界：授权、网络与本地存储由调用方装配；事务、加密与冲突规则由 remoteConfigSync 统一实现。
 */
import {createRemoteConfigSync, type DriveSyncPorts} from './remoteConfigSync';

export type {DriveSyncState, DriveSyncStatus, DriveSyncPreview, DriveSyncDirection, DriveSyncPorts} from './remoteConfigSync';

export function createDropboxSync(ports: DriveSyncPorts) {
    return createRemoteConfigSync({
        ...ports,
        accountChangedError: 'Dropbox 账号已切换，请重新生成同步预览。',
    });
}
