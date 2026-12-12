/**
 * @file src/platform/onedrive/auth.ts
 * 文件职责：使用共享 PKCE 会话设施为 Microsoft OneDrive 配置同步提供短期 OAuth 2.0 委托授权。
 * 主要内容：检测浏览器 identity 与公开 Client ID 可用性、通过 browser.storage.session 跨 MV3 Service Worker 重启维持单次事务短期令牌、执行 S256 PKCE 与最小权限校验、获取 Microsoft 账号身份、支持 AbortSignal 中断与 401 单次静默续期。
 * 模块边界：不使用 client_secret，不请求 offline_access 或持久化刷新令牌；不读取用户配置，不向设置页返回访问令牌。
 */
import {CloudSyncError, type CloudSyncAccount, type CloudSyncSession} from '@/src/core/config/cloudSync';
import {cancelUnreadResponseBody, createRuntimeAbortContext} from '@/src/platform/http/runtime';
import {
    createPkceOAuthClient,
    isValidHttpsRedirectUri,
    PkceOAuthError,
    type PkceOAuthErrorCode,
    type PkceOAuthIdentity,
    type PkceSessionStorage,
    type PkceStoredSession,
} from '@/src/platform/oauth/pkceSession';
import {
    ONEDRIVE_ACCOUNT_PREFIX,
    ONEDRIVE_AUTH_SESSION_KEY,
    ONEDRIVE_AUTHORIZE_ENDPOINT,
    ONEDRIVE_CLIENT_ID_PATTERN,
    ONEDRIVE_GRAPH,
    ONEDRIVE_REDIRECT_PATH,
    ONEDRIVE_SCOPES,
    ONEDRIVE_TOKEN_ENDPOINT,
} from './constants';

export type OneDriveErrorKey =
    | 'unsupported'
    | 'notConfigured'
    | 'invalidRedirect'
    | 'authCanceled'
    | 'authFailed'
    | 'authorizationExpired'
    | 'invalidAuthorization'
    | 'missingPermission'
    | 'invalidAccount'
    | 'accountChanged'
    | 'abandoned'
    | 'accessDenied'
    | 'rateLimit'
    | 'notFound'
    | 'driveUnavailable'
    | 'cloudChanged'
    | 'quotaExceeded'
    | 'tooLarge'
    | 'invalidFile'
    | 'encryptedOnly'
    | 'requestFailed'
    | 'networkFailed';

const ERROR_MESSAGES: Readonly<Record<OneDriveErrorKey, string>> = {
    unsupported: '当前浏览器不支持 Microsoft OneDrive 授权窗口，请改用其他同步方式。',
    notConfigured: '当前构建未配置 Microsoft OneDrive 客户端标识，请按维护者指南配置后重试。',
    invalidRedirect: 'OneDrive 授权回调地址或状态校验失败，请重试。',
    authCanceled: 'Microsoft OneDrive 授权已取消或未完成。',
    authFailed: 'Microsoft OneDrive 授权失败，请重试。',
    authorizationExpired: 'OneDrive 授权已过期，请重新生成同步预览。',
    invalidAuthorization: 'OneDrive 返回的授权令牌无效，请重试。',
    missingPermission: '未授予 OneDrive 应用文件夹及账号读取权限，请重新授权。',
    invalidAccount: '无法读取 OneDrive 账号信息，请重试。',
    accountChanged: 'Microsoft 账号已切换，请重新生成同步预览。',
    abandoned: '上次 OneDrive 授权仍在结束，请稍后重试。',
    accessDenied: 'OneDrive 拒绝访问，请检查授权范围和账号状态。',
    rateLimit: 'OneDrive 请求过于频繁，请稍后重试。',
    notFound: '未找到 OneDrive 云端备份文件。',
    driveUnavailable: '当前 Microsoft 账号尚未初始化 OneDrive 应用文件夹。',
    cloudChanged: 'OneDrive 云端配置已变化，请重新生成预览。',
    quotaExceeded: 'OneDrive 存储空间不足，无法保存配置备份。',
    tooLarge: 'OneDrive 同步文件过大，请使用完整数据备份。',
    invalidFile: 'OneDrive 文件元数据或传输地址无效。',
    encryptedOnly: '只允许向 OneDrive 上传本地加密后的配置。',
    requestFailed: 'OneDrive 请求失败，请重试。',
    networkFailed: 'OneDrive 网络请求失败或响应无效，请检查网络后重试。',
};

export class OneDriveError extends CloudSyncError {
    readonly errorKey: string;

    constructor(key: OneDriveErrorKey, readonly status?: number) {
        super(ERROR_MESSAGES[key]);
        this.name = 'OneDriveError';
        this.errorKey = `settings.onedrive.error.${key}`;
    }
}

export type OneDriveIdentity = PkceOAuthIdentity;

export interface OneDriveAuthPorts {
    clientId: string;
    identity?: OneDriveIdentity;
    sessionStorage?: PkceSessionStorage;
    fetch: typeof fetch;
    now?: () => number;
}

const PKCE_ERROR_MAP: Readonly<Record<PkceOAuthErrorCode, OneDriveErrorKey>> = {
    unsupported: 'unsupported',
    'invalid-redirect': 'invalidRedirect',
    'callback-invalid': 'invalidRedirect',
    canceled: 'authCanceled',
    denied: 'authCanceled',
    'scope-missing': 'missingPermission',
    expired: 'authorizationExpired',
    'token-exchange': 'authFailed',
    'invalid-token': 'invalidAuthorization',
    abandoned: 'abandoned',
    network: 'networkFailed',
};

function mapPkceError(error: PkceOAuthError, interactive: boolean): OneDriveError {
    if (!interactive && (error.code === 'canceled' || error.code === 'denied')) {
        return new OneDriveError('authorizationExpired', error.status);
    }
    return new OneDriveError(PKCE_ERROR_MAP[error.code], error.status);
}

function hasRequiredOneDriveScopes(grantedScope: string): boolean {
    const granted = grantedScope
        .toLowerCase()
        .split(/\s+/u)
        .map(scope => scope.replace(/^https:\/\/graph\.microsoft\.com\//u, ''));
    return ONEDRIVE_SCOPES.every(scope => granted.includes(scope.toLowerCase()));
}

export function createOneDriveAuth(ports: OneDriveAuthPorts) {
    const now = ports.now ?? Date.now;
    const oauth = createPkceOAuthClient({
        authorizeEndpoint: ONEDRIVE_AUTHORIZE_ENDPOINT,
        tokenEndpoint: ONEDRIVE_TOKEN_ENDPOINT,
        clientId: ports.clientId,
        redirectPath: ONEDRIVE_REDIRECT_PATH,
        scopes: ONEDRIVE_SCOPES,
        sessionKey: ONEDRIVE_AUTH_SESSION_KEY,
        accountIdPrefix: ONEDRIVE_ACCOUNT_PREFIX,
        identity: ports.identity,
        sessionStorage: ports.sessionStorage,
        fetch: ports.fetch,
        now,
        validateScopes: hasRequiredOneDriveScopes,
    });
    let generation = 0;

    function availability() {
        if (!ports.identity?.getRedirectURL || !ports.identity.launchWebAuthFlow) {
            return {available: false, reason: 'settings.onedrive.error.unsupported'};
        }
        let redirectUri = '';
        try {redirectUri = ports.identity.getRedirectURL(ONEDRIVE_REDIRECT_PATH);} catch {redirectUri = '';}
        if (!isValidHttpsRedirectUri(redirectUri)) {
            return {available: false, reason: 'settings.onedrive.error.invalidRedirect'};
        }
        if (!ONEDRIVE_CLIENT_ID_PATTERN.test(ports.clientId)) {
            return {available: false, reason: 'settings.onedrive.error.notConfigured'};
        }
        return {available: true, reason: ''};
    }

    async function fetchAccount(token: string, signal?: AbortSignal): Promise<CloudSyncAccount> {
        signal?.throwIfAborted();
        const context = createRuntimeAbortContext(30_000, signal);
        let response: Response | undefined;
        try {
            response = await ports.fetch(`${ONEDRIVE_GRAPH}/me?$select=id,mail,userPrincipalName`, {
                headers: {Authorization: `Bearer ${token}`},
                redirect: 'error',
                credentials: 'omit',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                signal: context.signal,
            });
            if (!response.ok) {
                if (response.status === 401) throw new OneDriveError('authorizationExpired', 401);
                if (response.status === 403) throw new OneDriveError('accessDenied', 403);
                if (response.status === 429) throw new OneDriveError('rateLimit', 429);
                throw new OneDriveError('authFailed', response.status);
            }
            const user: unknown = await response.json();
            if (!user || typeof user !== 'object' || !('id' in user) || typeof user.id !== 'string' || !user.id) {
                throw new OneDriveError('invalidAccount');
            }
            const record = user as {id: string; mail?: unknown; userPrincipalName?: unknown};
            const email = typeof record.mail === 'string' && record.mail
                ? record.mail
                : typeof record.userPrincipalName === 'string'
                    ? record.userPrincipalName
                    : '';
            return {id: `${ONEDRIVE_ACCOUNT_PREFIX}${record.id}`, email};
        } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (error instanceof OneDriveError) throw error;
            throw new OneDriveError('networkFailed');
        } finally {
            if (response) cancelUnreadResponseBody(response);
            context.cleanup();
        }
    }

    async function authorize(interactive: boolean, signal?: AbortSignal): Promise<PkceStoredSession> {
        signal?.throwIfAborted();
        const version = generation;
        try {
            const token = await oauth.launchAndExchange({
                interactive,
                extraAuthParams: {
                    response_mode: 'query',
                    prompt: interactive ? 'select_account' : 'none',
                },
                signal,
            });
            const account = await fetchAccount(token.accessToken, signal);
            if (generation !== version) {
                await oauth.clearSessionQuietly();
                throw new OneDriveError('authorizationExpired');
            }
            return await oauth.writeSession({
                token: token.accessToken,
                expiresAt: oauth.computeExpiry(token.expiresIn),
                account,
            });
        } catch (error) {
            await oauth.clearSessionQuietly();
            if (signal?.aborted) throw signal.reason;
            if (error instanceof OneDriveError) throw error;
            if (error instanceof PkceOAuthError) throw mapPkceError(error, interactive);
            throw new OneDriveError('networkFailed');
        }
    }

    async function open(interactive = false, signal?: AbortSignal): Promise<CloudSyncSession> {
        const state = availability();
        if (!state.available) {
            const key: OneDriveErrorKey = state.reason.endsWith('.unsupported')
                ? 'unsupported'
                : state.reason.endsWith('.invalidRedirect')
                    ? 'invalidRedirect'
                    : 'notConfigured';
            throw new OneDriveError(key);
        }
        signal?.throwIfAborted();
        let current: PkceStoredSession;
        if (interactive) {
            await oauth.clearSessionQuietly();
            current = await authorize(true, signal);
        } else {
            const stored = await oauth.readSession();
            current = stored ?? await authorize(false, signal);
        }
        const version = generation;
        const owner = current.account;
        let accessToken = current.token;
        return {
            account: owner,
            async request<T>(operation: (token: string) => Promise<T>, requestSignal?: AbortSignal): Promise<T> {
                requestSignal?.throwIfAborted();
                if (generation !== version) throw new OneDriveError('authorizationExpired');
                try {
                    return await operation(accessToken);
                } catch (error) {
                    if (!(error instanceof OneDriveError) || error.status !== 401) throw error;
                    await oauth.clearSessionQuietly(accessToken);
                    const renewed = await authorize(false, requestSignal);
                    if (renewed.account.id !== owner.id || generation !== version) {
                        await oauth.clearSessionQuietly();
                        throw new OneDriveError('accountChanged');
                    }
                    accessToken = renewed.token;
                    return operation(accessToken);
                }
            },
        };
    }

    async function disconnect(): Promise<void> {
        generation += 1;
        await oauth.disconnect();
    }

    return {availability, open, disconnect};
}
