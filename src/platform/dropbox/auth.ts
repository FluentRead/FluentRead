/**
 * @file src/platform/dropbox/auth.ts
 * 文件职责：使用共享 PKCE 会话设施为 Dropbox 配置同步提供短期 OAuth 2.0 委托授权。
 * 主要内容：校验浏览器 identity 与公开 App Key、执行 S256 PKCE 与最小 scope 校验、通过 browser.storage.session 跨 MV3 重启暂存单次同步令牌、支持 AbortSignal 中断与账号一致性核验。
 * 模块边界：不使用 App Secret，固定 online 短期访问模式，不请求 refresh_token；不读取用户配置或向设置页返回访问令牌。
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
    DROPBOX_ACCOUNT_PREFIX,
    DROPBOX_API_BASE,
    DROPBOX_APP_KEY_PATTERN,
    DROPBOX_AUTH_SESSION_KEY,
    DROPBOX_AUTHORIZE_ENDPOINT,
    DROPBOX_REDIRECT_PATH,
    DROPBOX_SCOPES,
    DROPBOX_TOKEN_ENDPOINT,
} from './constants';

export type DropboxErrorKey =
    | 'unsupported'
    | 'notConfigured'
    | 'canceled'
    | 'callback'
    | 'authorization'
    | 'scope'
    | 'account'
    | 'accountChanged'
    | 'abandoned'
    | 'expired'
    | 'permission'
    | 'rateLimit'
    | 'file'
    | 'size'
    | 'encrypted'
    | 'conflict'
    | 'request'
    | 'network';

const ERROR_MESSAGES: Readonly<Record<DropboxErrorKey, string>> = {
    unsupported: '当前浏览器不支持 Dropbox 授权窗口，请改用其他同步方式。',
    notConfigured: '当前构建未配置 Dropbox App Key，请按维护者指南配置后重试。',
    canceled: 'Dropbox 授权已取消或未完成。',
    callback: 'Dropbox 授权回调地址或状态校验失败，请重试。',
    authorization: 'Dropbox 授权失败或返回的令牌无效，请重试。',
    scope: '未授予 Dropbox 应用文件夹读写或账号读取权限，请重新授权。',
    account: '无法读取 Dropbox 账号信息，请重试。',
    accountChanged: 'Dropbox 账号已切换，请重新生成同步预览。',
    abandoned: '上次 Dropbox 授权仍在结束，请稍后重试。',
    expired: 'Dropbox 授权已过期，请重新生成同步预览。',
    permission: 'Dropbox 拒绝访问，请检查应用文件夹权限及账号状态。',
    rateLimit: 'Dropbox 请求过于频繁，请稍后重试。',
    file: 'Dropbox 文件信息无效或路径冲突，请检查应用文件夹。',
    size: 'Dropbox 同步文件过大，请使用完整数据备份。',
    encrypted: '只允许向 Dropbox 上传大小有效的本地加密配置。',
    conflict: 'Dropbox 云端配置已变化，请重新生成同步预览。',
    request: 'Dropbox 请求失败，请重试。',
    network: 'Dropbox 网络请求失败或响应无效，请检查网络后重试。',
};

export class DropboxError extends CloudSyncError {
    readonly errorKey: string;

    constructor(key: DropboxErrorKey, readonly status?: number) {
        super(ERROR_MESSAGES[key]);
        this.name = 'DropboxError';
        this.errorKey = `settings.dropbox.error.${key}`;
    }
}

export type DropboxIdentity = PkceOAuthIdentity;

export interface DropboxAuthPorts {
    appKey: string;
    identity?: DropboxIdentity;
    sessionStorage?: PkceSessionStorage;
    fetch: typeof fetch;
    now?: () => number;
}

const PKCE_ERROR_MAP: Readonly<Record<PkceOAuthErrorCode, DropboxErrorKey>> = {
    unsupported: 'unsupported',
    'invalid-redirect': 'callback',
    'callback-invalid': 'callback',
    canceled: 'canceled',
    denied: 'canceled',
    'scope-missing': 'scope',
    expired: 'expired',
    'token-exchange': 'authorization',
    'invalid-token': 'authorization',
    abandoned: 'abandoned',
    network: 'network',
};

function mapPkceError(error: PkceOAuthError): DropboxError {
    if (error.code === 'token-exchange') {
        if (error.status === 403) return new DropboxError('permission', 403);
        if (error.status === 429) return new DropboxError('rateLimit', 429);
    }
    return new DropboxError(PKCE_ERROR_MAP[error.code], error.status);
}

function hasRequiredDropboxScopes(grantedScope: string): boolean {
    const granted = grantedScope.split(/\s+/u);
    return DROPBOX_SCOPES.every(scope => granted.includes(scope));
}

export function createDropboxAuth(ports: DropboxAuthPorts) {
    const now = ports.now ?? Date.now;
    const oauth = createPkceOAuthClient({
        authorizeEndpoint: DROPBOX_AUTHORIZE_ENDPOINT,
        tokenEndpoint: DROPBOX_TOKEN_ENDPOINT,
        clientId: ports.appKey,
        redirectPath: DROPBOX_REDIRECT_PATH,
        scopes: DROPBOX_SCOPES,
        sessionKey: DROPBOX_AUTH_SESSION_KEY,
        accountIdPrefix: DROPBOX_ACCOUNT_PREFIX,
        identity: ports.identity,
        sessionStorage: ports.sessionStorage,
        fetch: ports.fetch,
        now,
        validateScopes: hasRequiredDropboxScopes,
    });
    let generation = 0;

    function availability() {
        if (!ports.identity?.getRedirectURL || !ports.identity.launchWebAuthFlow) {
            return {available: false, reason: 'settings.dropbox.error.unsupported'};
        }
        let redirectUri = '';
        try {redirectUri = ports.identity.getRedirectURL(DROPBOX_REDIRECT_PATH);} catch {redirectUri = '';}
        if (!isValidHttpsRedirectUri(redirectUri)) {
            return {available: false, reason: 'settings.dropbox.error.callback'};
        }
        if (!DROPBOX_APP_KEY_PATTERN.test(ports.appKey)) {
            return {available: false, reason: 'settings.dropbox.error.notConfigured'};
        }
        return {available: true, reason: ''};
    }

    async function fetchAccount(token: string, signal?: AbortSignal): Promise<CloudSyncAccount> {
        signal?.throwIfAborted();
        const context = createRuntimeAbortContext(30_000, signal);
        let response: Response | undefined;
        try {
            response = await ports.fetch(`${DROPBOX_API_BASE}/users/get_current_account`, {
                method: 'POST',
                headers: {Authorization: `Bearer ${token}`},
                credentials: 'omit',
                cache: 'no-store',
                redirect: 'error',
                referrerPolicy: 'no-referrer',
                signal: context.signal,
            });
            if (!response.ok) {
                if (response.status === 401) throw new DropboxError('expired', 401);
                if (response.status === 403) throw new DropboxError('permission', 403);
                if (response.status === 429) throw new DropboxError('rateLimit', 429);
                throw new DropboxError('authorization', response.status);
            }
            const value = await response.json() as {account_id?: unknown; email?: unknown} | null;
            if (!value || typeof value.account_id !== 'string' || !value.account_id) {
                throw new DropboxError('account');
            }
            return {
                id: `${DROPBOX_ACCOUNT_PREFIX}${value.account_id}`,
                email: typeof value.email === 'string' ? value.email : '',
            };
        } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (error instanceof DropboxError) throw error;
            throw new DropboxError('network');
        } finally {
            if (response) cancelUnreadResponseBody(response);
            context.cleanup();
        }
    }

    async function open(interactive = false, signal?: AbortSignal): Promise<CloudSyncSession> {
        const supported = availability();
        if (!supported.available) {
            const key: DropboxErrorKey = supported.reason.endsWith('.unsupported')
                ? 'unsupported'
                : supported.reason.endsWith('.callback')
                    ? 'callback'
                    : 'notConfigured';
            throw new DropboxError(key);
        }
        signal?.throwIfAborted();
        const version = generation;
        let authorization: PkceStoredSession;
        try {
            if (interactive) {
                await oauth.clearSessionQuietly();
                const token = await oauth.launchAndExchange({
                    interactive: true,
                    extraAuthParams: {token_access_type: 'online'},
                    signal,
                });
                const account = await fetchAccount(token.accessToken, signal);
                if (generation !== version) throw new DropboxError('expired');
                authorization = await oauth.writeSession({
                    token: token.accessToken,
                    expiresAt: oauth.computeExpiry(token.expiresIn),
                    account,
                });
            } else {
                const stored = await oauth.readSession();
                if (!stored) throw new DropboxError('expired');
                const verified = await fetchAccount(stored.token, signal);
                if (verified.id !== stored.account.id || generation !== version) {
                    throw new DropboxError('accountChanged');
                }
                authorization = stored;
            }
        } catch (error) {
            await oauth.clearSessionQuietly();
            if (signal?.aborted) throw signal.reason;
            if (error instanceof DropboxError) throw error;
            if (error instanceof PkceOAuthError) throw mapPkceError(error);
            throw new DropboxError('network');
        }
        return {
            account: authorization.account,
            async request<T>(operation: (token: string) => Promise<T>, requestSignal?: AbortSignal): Promise<T> {
                requestSignal?.throwIfAborted();
                if (generation !== version || authorization.expiresAt <= now()) {
                    throw new DropboxError('expired');
                }
                return operation(authorization.token);
            },
        };
    }

    async function disconnect(): Promise<void> {
        generation += 1;
        await oauth.disconnect();
    }

    return {availability, open, disconnect};
}
