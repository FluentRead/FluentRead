/**
 * @file src/services/config/dropboxSyncClient.ts
 * 文件职责：为设置页面提供独立的 Dropbox 加密同步消息客户端。
 * 主要内容：绑定 dropboxEncryptedSync 消息通道，封装 Dropbox 状态查询、预览、合并提交、安全删除与端到端口令管理请求。
 * 模块边界：不读取本地配置、口令或 Dropbox 令牌，不发起内容传输请求；所有同步事务由扩展后台执行。
 */
import {DROPBOX_SYNC_MESSAGE_TYPE} from '@/src/platform/dropbox/constants';
import {createCloudBackupClient} from './cloudBackupClient';

export const dropboxSyncClient = createCloudBackupClient(DROPBOX_SYNC_MESSAGE_TYPE);
