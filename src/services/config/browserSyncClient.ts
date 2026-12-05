/**
 * @file src/services/config/browserSyncClient.ts
 * 文件职责：为浏览器原生同步设置页提供类型化的可信后台请求客户端。
 * 主要内容：组合共用云备份预览事务客户端、实时存储配额查询助手以及定时自动同步控制助手。
 * 模块边界：不读取配置、口令或直接操作 browser.storage.sync；所有存储读写、压缩分片与加密由扩展后台完成。
 */
import {BROWSER_SYNC_MESSAGE_TYPE} from '@/src/platform/browser-sync/constants';
import type {BrowserSyncQuotaStatus} from '@/src/platform/browser-sync/api';
import {
    createCloudAutoSyncClientHelpers,
    createCloudBackupClient,
    createCloudQuotaClientHelpers,
} from './cloudBackupClient';

export {BROWSER_SYNC_MESSAGE_TYPE};
export type {BrowserSyncQuotaStatus};

const client = createCloudBackupClient(BROWSER_SYNC_MESSAGE_TYPE);

export const browserSyncClient = {
    ...client,
    ...createCloudQuotaClientHelpers<BrowserSyncQuotaStatus>(client.request),
    ...createCloudAutoSyncClientHelpers(client.request),
};
