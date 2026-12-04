/**
 * @file src/platform/browser-sync/constants.ts
 * 文件职责：定义浏览器原生同步（browser.storage.sync）后端的标识、存储状态键、消息类型与受控错误类型。
 * 主要内容：声明确定性本地账号标识、固定文件标识、后台同步状态键、可信消息类型以及带受控错误码的 BrowserSyncError。
 * 模块边界：只声明常量与错误类，不访问浏览器扩展 API、网络或用户配置。
 */
import {CloudSyncError} from '@/src/core/config/cloudSync';

export const BROWSER_SYNC_STATE_KEY = 'local:browserNativeEncryptedSyncState';
export const BROWSER_SYNC_ACCOUNT_ID = 'browser-sync:native';
export const BROWSER_SYNC_FILE_ID = 'browser-sync:fluentread-config';
export const BROWSER_SYNC_MESSAGE_TYPE = 'browserNativeConfigSync';

export type BrowserSyncErrorCode =
    | 'unavailable'
    | 'quota'
    | 'conflict'
    | 'corrupt'
    | 'integrity'
    | 'encryptedOnly'
    | 'version'
    | 'storage';

export class BrowserSyncError extends CloudSyncError {
    constructor(readonly code: BrowserSyncErrorCode, message?: string) {
        super(message ?? `Browser sync ${code}`);
    }
}
