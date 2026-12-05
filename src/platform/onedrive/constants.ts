/**
 * @file src/platform/onedrive/constants.ts
 * 文件职责：定义 Microsoft OneDrive 公开客户端 OAuth 2.0（PKCE）与 Graph AppFolder 存储协议常量。
 * 主要内容：固定微软授权与令牌端点、Graph API 地址、最小委托权限、应用文件夹配置文件名、安全传输域名白名单、会话令牌键及后台消息类型。
 * 模块边界：只声明纯协议常量与公开格式校验规则，不保存客户端密钥、刷新令牌、账号状态或发起任何网络请求。
 */
export const ONEDRIVE_AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0';
export const ONEDRIVE_AUTHORIZE_ENDPOINT = `${ONEDRIVE_AUTHORITY}/authorize`;
export const ONEDRIVE_TOKEN_ENDPOINT = `${ONEDRIVE_AUTHORITY}/token`;
export const ONEDRIVE_GRAPH = 'https://graph.microsoft.com/v1.0';
export const ONEDRIVE_SCOPES = ['Files.ReadWrite.AppFolder', 'User.Read'] as const;
export const ONEDRIVE_REDIRECT_PATH = 'onedrive';
export const ONEDRIVE_CONFIG_FILE = 'fluentread-config.encrypted.json';
export const ONEDRIVE_STATE_KEY = 'local:oneDriveEncryptedSyncState';
export const ONEDRIVE_AUTH_SESSION_KEY = 'fluentreadOneDriveSyncSession';
export const ONEDRIVE_MESSAGE_TYPE = 'oneDriveEncryptedSync';
export const ONEDRIVE_ACCOUNT_PREFIX = 'onedrive:';
export const ONEDRIVE_CLIENT_ID_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
export const ONEDRIVE_TRANSFER_DOMAINS = [
    '1drv.com',
    'sharepoint.com',
    'onedrive.com',
    'storage.live.com',
    'microsoftpersonalcontent.com',
] as const;
