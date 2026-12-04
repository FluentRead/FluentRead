/**
 * @file src/services/config/browserSync.ts
 * 文件职责：编排浏览器原生同步（browser.storage.sync）的配置云备份事务与实时配额查询。
 * 主要内容：复用共用云备份事务引擎，强制开启 requireCustomPassphraseForSensitive 隐私护栏（阻止未启用自定义端到端加密口令时将敏感凭据写入浏览器厂商同步服务器），并提供实时配额检查接口。
 * 模块边界：通过端口访问 browser.storage.sync 适配层与本地状态仓库，不直接读取浏览器全局对象或执行 UI 渲染。
 */
import type {BrowserSyncQuotaStatus} from '@/src/platform/browser-sync/api';
import type {BrowserSyncSession} from '@/src/platform/browser-sync/auth';
import {createRemoteConfigSync, type DriveSyncPorts} from './remoteConfigSync';

export type {
    CloudBackupDeletePreview,
    CloudBackupDeleteResult,
    DriveSyncDirection,
    DriveSyncPreview,
    DriveSyncState,
    DriveSyncStatus,
} from './remoteConfigSync';

export interface BrowserSyncPorts extends Omit<DriveSyncPorts<BrowserSyncSession>, 'requireCustomPassphraseForSensitive'> {
    inspectQuota(): Promise<BrowserSyncQuotaStatus>;
}

export function createBrowserSync(ports: BrowserSyncPorts) {
    const sync = createRemoteConfigSync({
        ...ports,
        // 关键隐私护栏：未启用自定义 E2EE 口令时，严禁将敏感 API 密钥上传至浏览器厂商同步服务。
        requireCustomPassphraseForSensitive: true,
        accountChangedError: '浏览器原生同步状态已变化，请重新生成同步预览。',
    });

    return {
        ...sync,
        quotaStatus: () => ports.inspectQuota(),
    };
}
