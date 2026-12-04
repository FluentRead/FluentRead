/**
 * @file src/services/config/oneDriveSyncClient.ts
 * 文件职责：为设置页面提供独立的 Microsoft OneDrive 加密同步消息客户端。
 * 主要内容：绑定 oneDriveEncryptedSync 消息通道，封装 OneDrive 状态查询、预览、合并提交、安全删除与端到端口令管理请求。
 * 模块边界：不读取本地配置、口令或微软令牌，不发起 Graph 网络请求；所有同步事务由扩展后台执行。
 */
import {ONEDRIVE_MESSAGE_TYPE} from '@/src/platform/onedrive/constants';
import {createCloudBackupClient} from './cloudBackupClient';

export const oneDriveSyncClient = createCloudBackupClient(ONEDRIVE_MESSAGE_TYPE);
