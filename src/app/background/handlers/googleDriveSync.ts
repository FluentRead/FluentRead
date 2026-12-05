/**
 * @file src/app/background/handlers/googleDriveSync.ts
 * 文件职责：将 Google Drive 加密同步、端到端口令管理、学习资产同步与备份删除协议绑定到共享可信设置页消息处理器。
 * 主要内容：声明 Google Drive 消息类型与专属错误映射（DriveUploadVerificationError 与 DriveError），其余参数校验与事务路由统一委托给 createCloudSyncHandler。
 * 模块边界：不读取配置或令牌；依赖服务与口令仓库执行同步，返回值仅含状态与隐藏内容的预览。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import type {ConfigPersistenceContext} from './configPersistence';
import type {createGoogleDriveSync} from '@/src/services/config/googleDriveSync';
import type {createCloudPassphraseStore} from '@/src/services/config/cloudPassphraseStore';
import {DriveError} from '@/src/platform/google-drive/auth';
import {DriveUploadVerificationError} from '@/src/platform/google-drive/api';
import {createCloudSyncHandler, type CloudSyncHandlerMessage} from './cloudSyncHandler';

export const GOOGLE_DRIVE_SYNC_MESSAGE_TYPE = 'googleDriveEncryptedSync';
export interface DriveSyncMessage extends CloudSyncHandlerMessage {
    type: typeof GOOGLE_DRIVE_SYNC_MESSAGE_TYPE;
}
type Service = ReturnType<typeof createGoogleDriveSync>;
export interface GoogleDriveSyncHandlerExtras {
    passphrases?: ReturnType<typeof createCloudPassphraseStore>;
}

export function createGoogleDriveSyncHandler(
    service: Service,
    trusted: (sender: ConfigPersistenceContext['sender']) => boolean,
    extras?: GoogleDriveSyncHandlerExtras,
): BackgroundMessageHandler<ConfigPersistenceContext, DriveSyncMessage> {
    return createCloudSyncHandler<DriveSyncMessage>({
        type: GOOGLE_DRIVE_SYNC_MESSAGE_TYPE,
        service,
        trusted,
        passphrases: extras?.passphrases,
        errors: {
            untrusted: {success: false, error: 'Google Drive 同步仅允许从扩展设置页面操作。'},
            invalidAction: {success: false, error: '无效的 Google Drive 同步操作。'},
        },
        mapError(error) {
            if (error instanceof DriveUploadVerificationError) {
                return {success: false, error: error.message, errorKey: 'settings.cloud.uploadUnverified'};
            }
            if (error instanceof DriveError) {
                return {success: false, error: error.message};
            }
            return undefined;
        },
    });
}
