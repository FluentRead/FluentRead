/**
 * @file src/platform/dropbox/constants.ts
 * 文件职责：定义 Dropbox 公开客户端 OAuth 2.0（PKCE）与 Scoped App Folder 存储协议常量。
 * 主要内容：固定官方公开 PKCE App Key、Dropbox 授权、令牌、RPC 与内容传输端点、最小权限范围、固定密文路径、会话令牌键及后台消息类型。
 * 模块边界：只声明纯协议常量与公开 App Key 格式规则，不保存 App Secret、刷新令牌、账号状态或发起任何网络请求。
 */
// FluentRead 官方 Dropbox Scoped Access + App Folder 公开 PKCE App key（无 App Secret）。
export const DROPBOX_DEFAULT_APP_KEY = 'j4xsci8j10d7j53';
export const DROPBOX_AUTHORIZE_ENDPOINT = 'https://www.dropbox.com/oauth2/authorize';
export const DROPBOX_TOKEN_ENDPOINT = 'https://api.dropboxapi.com/oauth2/token';
export const DROPBOX_API_BASE = 'https://api.dropboxapi.com/2';
export const DROPBOX_CONTENT_BASE = 'https://content.dropboxapi.com/2';
export const DROPBOX_SCOPES = [
    'account_info.read',
    'files.metadata.read',
    'files.content.read',
    'files.content.write',
] as const;
export const DROPBOX_CONFIG_PATH = '/fluentread-config.encrypted.json';
export const DROPBOX_SYNC_STATE_KEY = 'local:dropboxEncryptedSyncState';
export const DROPBOX_AUTH_SESSION_KEY = 'fluentreadDropboxSyncSession';
export const DROPBOX_REDIRECT_PATH = 'dropbox';
export const DROPBOX_SYNC_MESSAGE_TYPE = 'dropboxEncryptedSync';
export const DROPBOX_ACCOUNT_PREFIX = 'dropbox:';
export const DROPBOX_APP_KEY_PATTERN = /^[a-zA-Z0-9]{5,128}$/u;
