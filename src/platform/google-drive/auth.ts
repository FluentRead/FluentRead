/**
 * @file src/platform/google-drive/auth.ts
 * 文件职责：为 Google Drive 配置同步提供双通道短期授权，并将一次同步绑定到同一个 Google 账号。
 * 主要内容：在桌面 Google Chrome 使用原生 Identity getAuthToken，在 Dia、Brave、Vivaldi、Arc、Edge 等桌面 Chromium 浏览器使用标准 launchWebAuthFlow 网页授权与内存级会话缓存；执行单项 drive.appdata 范围校验、CSRF state 校验、Drive permissionId 账号识别、401 单次刷新与取消隔离。
 * 模块边界：令牌绝不写入持久化本地存储或同步配置；只在后台同步事务期间短期持有，并在完成、取消或失败时立即清除。
 */
import {cancelResponseReader, cancelUnreadResponseBody} from '@/src/platform/http/runtime';
import {
    GOOGLE_DRIVE_DEFAULT_CLIENT_ID,
    GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID,
    GOOGLE_DRIVE_EXTENSION_ID,
    GOOGLE_DRIVE_SCOPES,
    GOOGLE_DRIVE_WEB_AUTH_ENDPOINT,
    GOOGLE_DRIVE_WEB_AUTH_REDIRECT_PATH,
    GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY,
} from './constants';

const UNSUPPORTED_BROWSER = 'Google Drive 同步仅支持桌面版 Chrome 及 Chromium 浏览器；请改用 WebDAV 或本地备份。';
const AUTHORIZATION_INCOMPLETE = 'Google 授权未完成。请在弹出的 Google 页面完成登录后重试；也可改用 WebDAV 或本地备份。';
const EXTENSION_ID_MISMATCH = '当前开发版扩展 ID 与 Google OAuth 客户端不匹配，请按维护者指南设置扩展公钥或单独创建开发客户端。';
const MISSING_SCOPES = '扩展缺少 Google Drive 应用数据授权范围，请重新构建。';
const SCOPE_DENIED = '未允许 Google Drive 配置数据权限，请重新同步并在 Google 授权页面允许访问配置数据。';
const GOOGLE_ACCOUNT_MAX_BYTES = 32_768;

// 邮箱仅用于预览展示；账号绑定始终使用 Drive permissionId，不依赖邮箱或额外身份授权。
export interface DriveAccount {id: string; email: string}
export interface DriveSession {
    account: DriveAccount;
    request<T>(operation: (token: string) => Promise<T>, signal?: AbortSignal): Promise<T>;
}
export interface DriveIdentity {
    getAuthToken?(details: {interactive: boolean; enableGranularPermissions: boolean; scopes: string[]}): Promise<{token?: string; grantedScopes?: string[]}>;
    removeCachedAuthToken?(details: {token: string}): Promise<void>;
    clearAllCachedAuthTokens?(): Promise<void>;
    launchWebAuthFlow?(details: {url: string; interactive: boolean}): Promise<string | undefined>;
    getRedirectURL?(path?: string): string;
}
export interface DriveSessionStorage {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
}
export class DriveError extends Error {
    constructor(message: string, readonly status?: number) {super(message); this.name = 'DriveError';}
}
export interface DriveBrowserData {
    brands: readonly {brand: string}[];
    mobile: boolean;
}
export interface DriveAuthPorts {
    userAgent(): string;
    userAgentData(): DriveBrowserData | undefined;
    identity?: DriveIdentity;
    runtime: {id: string; getManifest(): {oauth2?: {client_id?: string; scopes?: string[]}}};
    fetch: typeof fetch;
    webClientId?: string;
    sessionStorage?: DriveSessionStorage;
    now?: () => number;
}

type AuthMode =
    | {available: false; reason: string; kind: 'none'}
    | {available: true; reason: ''; kind: 'native'}
    | {available: true; reason: ''; kind: 'web'; clientId: string; redirectUri: string};

interface CachedWebToken {
    token: string;
    expiresAt: number;
}

function isValidHttpsRedirect(uri: string): boolean {
    try {
        const parsed = new URL(uri);
        return parsed.protocol === 'https:' && Boolean(parsed.hostname);
    } catch {
        return false;
    }
}

function createOAuthState(): string {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function buildWebAuthUrl(clientId: string, redirectUri: string, state: string, interactive: boolean): string {
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'token',
        scope: GOOGLE_DRIVE_SCOPES.join(' '),
        state,
        prompt: interactive ? 'select_account' : 'none',
    });
    return `${GOOGLE_DRIVE_WEB_AUTH_ENDPOINT}?${params.toString()}`;
}

function parseWebAuthRedirect(responseUrl: string, expectedRedirectUri: string, expectedState: string, now: number): CachedWebToken {
    let parsed: URL;
    try {parsed = new URL(responseUrl);} catch {throw new DriveError(AUTHORIZATION_INCOMPLETE);}
    const expected = new URL(expectedRedirectUri);
    if (parsed.origin !== expected.origin || parsed.pathname !== expected.pathname) {
        throw new DriveError(AUTHORIZATION_INCOMPLETE);
    }
    const fragment = new URLSearchParams(parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '');
    if (fragment.get('state') !== expectedState || fragment.get('error') || parsed.searchParams.get('error')) {
        throw new DriveError(AUTHORIZATION_INCOMPLETE);
    }
    const accessToken = fragment.get('access_token');
    const tokenType = fragment.get('token_type');
    if (!accessToken || (tokenType && tokenType.toLowerCase() !== 'bearer')) {
        throw new DriveError(AUTHORIZATION_INCOMPLETE);
    }
    const scopeParam = fragment.get('scope');
    const granted = new Set((scopeParam ?? '').trim().split(/\s+/u).filter(Boolean));
    if (!GOOGLE_DRIVE_SCOPES.every(scope => granted.has(scope))) {
        throw new DriveError(SCOPE_DENIED);
    }
    const rawExpiresIn = Number(fragment.get('expires_in'));
    const expiresInSec = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? Math.min(rawExpiresIn, 86_400) : 3_600;
    const lifetimeMs = expiresInSec * 1000;
    const safetyMarginMs = Math.min(60_000, Math.floor(lifetimeMs / 4));
    return {token: accessToken, expiresAt: now + lifetimeMs - safetyMarginMs};
}

export function createDriveAuth(ports: DriveAuthPorts) {
    // 浏览器身份弹窗无法由 AbortSignal 强制关闭；迟到结果必须先隔离清理，再允许下一轮授权。
    const abandonedIdentities = new Set<Promise<void>>();
    let abandonedCleanupFailed = false;
    const now = ports.now ?? Date.now;
    let cachedWebToken: CachedWebToken | null = null;

    const trackAbandoned = (cleanup: Promise<void>) => {
        const tracked = cleanup.catch(() => {abandonedCleanupFailed = true;});
        abandonedIdentities.add(tracked);
        void tracked.then(() => {abandonedIdentities.delete(tracked);});
    };

    const waitForSignal = <T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> => {
        if (!signal) return operation;
        return new Promise((resolve, reject) => {
            const abort = () => {signal.removeEventListener('abort', abort); reject(signal.reason);};
            signal.addEventListener('abort', abort, {once: true});
            operation.then(value => {signal.removeEventListener('abort', abort); resolve(value);}, error => {signal.removeEventListener('abort', abort); reject(error);});
            if (signal.aborted) abort();
        });
    };

    function parseCachedWebToken(value: unknown): CachedWebToken | null {
        if (!value || typeof value !== 'object') return null;
        const record = value as Partial<CachedWebToken>;
        if (typeof record.token !== 'string' || !record.token || typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt)) {
            return null;
        }
        return record.expiresAt > now() ? {token: record.token, expiresAt: record.expiresAt} : null;
    }

    async function readWebSessionToken(): Promise<string | null> {
        if (cachedWebToken) {
            if (cachedWebToken.expiresAt > now()) return cachedWebToken.token;
            cachedWebToken = null;
        }
        if (!ports.sessionStorage) return null;
        try {
            const stored = await ports.sessionStorage.get(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY);
            const parsed = parseCachedWebToken(stored?.[GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY]);
            if (parsed) {
                cachedWebToken = parsed;
                return parsed.token;
            }
            if (stored && GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY in stored) {
                await ports.sessionStorage.remove(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY);
            }
        } catch {
            return null;
        }
        return null;
    }

    async function writeWebSessionToken(entry: CachedWebToken): Promise<void> {
        cachedWebToken = entry;
        if (!ports.sessionStorage) return;
        try {
            await ports.sessionStorage.set({[GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY]: entry});
        } catch {
            // 内存缓存已就绪；若会话存储不可用，仅影响后台休眠后的复用。
        }
    }

    async function clearWebSessionToken(matchingToken?: string): Promise<void> {
        if (matchingToken !== undefined && cachedWebToken && cachedWebToken.token !== matchingToken) {
            return;
        }
        cachedWebToken = null;
        if (!ports.sessionStorage) return;
        await ports.sessionStorage.remove(GOOGLE_DRIVE_WEB_TOKEN_SESSION_KEY);
    }

    async function clearWebTokenQuietly(authResult: {accessToken: string; mode: 'native' | 'web'}): Promise<void> {
        if (authResult.mode !== 'web') return;
        try {await clearWebSessionToken(authResult.accessToken);} catch { /* 保留原始错误，不以清理异常掩盖业务失败。 */ }
    }

    function resolveMode(): AuthMode {
        const oauth = ports.runtime.getManifest().oauth2;
        const userAgent = ports.userAgent();
        const browserData = ports.userAgentData();
        const isMobile = browserData?.mobile === true || /\b(?:Android|Mobile)\b/iu.test(userAgent);
        if (isMobile || !/\bChrome\//u.test(userAgent) || !oauth) {
            return {available: false, reason: UNSUPPORTED_BROWSER, kind: 'none'};
        }
        // 只读取低熵品牌信息；桌面版 Google Chrome 优先走原生 getAuthToken。
        const isDesktopGoogleChrome = Boolean(
            browserData?.brands.some(({brand}) => brand === 'Google Chrome')
            && !/\b(?:Edg\w*|OPR|Vivaldi|Aside|Ego(?:Lite)?)\//iu.test(userAgent),
        );
        if (isDesktopGoogleChrome) {
            if (typeof ports.identity?.getAuthToken !== 'function' || !oauth.client_id) {
                return {available: false, reason: UNSUPPORTED_BROWSER, kind: 'none'};
            }
            if (oauth.client_id === GOOGLE_DRIVE_DEFAULT_CLIENT_ID && ports.runtime.id !== GOOGLE_DRIVE_EXTENSION_ID) {
                return {available: false, reason: EXTENSION_ID_MISMATCH, kind: 'none'};
            }
            if (!GOOGLE_DRIVE_SCOPES.every(scope => oauth.scopes?.includes(scope))) {
                return {available: false, reason: MISSING_SCOPES, kind: 'none'};
            }
            return {available: true, reason: '', kind: 'native'};
        }
        // Dia、Brave、Vivaldi、Arc、Opera、Edge 等桌面 Chromium 浏览器不支持 Chrome 专有 getAuthToken，
        // 统一走标准 identity.launchWebAuthFlow，并通过同项目 Web OAuth 客户端访问相同的 appDataFolder。
        const webClientId = (ports.webClientId ?? GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID).trim();
        if (typeof ports.identity?.launchWebAuthFlow !== 'function'
            || typeof ports.identity?.getRedirectURL !== 'function'
            || !webClientId) {
            return {available: false, reason: UNSUPPORTED_BROWSER, kind: 'none'};
        }
        if (webClientId === GOOGLE_DRIVE_DEFAULT_WEB_CLIENT_ID && ports.runtime.id !== GOOGLE_DRIVE_EXTENSION_ID) {
            return {available: false, reason: EXTENSION_ID_MISMATCH, kind: 'none'};
        }
        if (!GOOGLE_DRIVE_SCOPES.every(scope => oauth.scopes?.includes(scope))) {
            return {available: false, reason: MISSING_SCOPES, kind: 'none'};
        }
        let redirectUri: string;
        try {redirectUri = ports.identity.getRedirectURL(GOOGLE_DRIVE_WEB_AUTH_REDIRECT_PATH);} catch {redirectUri = '';}
        if (!isValidHttpsRedirect(redirectUri)) {
            return {available: false, reason: UNSUPPORTED_BROWSER, kind: 'none'};
        }
        return {available: true, reason: '', kind: 'web', clientId: webClientId, redirectUri};
    }

    function availability(): {available: boolean; reason: string} {
        const mode = resolveMode();
        return {available: mode.available, reason: mode.reason};
    }

    async function token(interactive: boolean, signal?: AbortSignal): Promise<{accessToken: string; mode: 'native' | 'web'}> {
        const mode = resolveMode();
        if (!mode.available) throw new DriveError(mode.reason);
        if (abandonedIdentities.size || abandonedCleanupFailed) throw new DriveError('上次 Google 授权仍在结束，请稍后重试。');
        signal?.throwIfAborted();
        if (mode.kind === 'web') {
            if (!interactive) {
                const cached = await waitForSignal(readWebSessionToken(), signal);
                signal?.throwIfAborted();
                if (cached) return {accessToken: cached, mode: 'web'};
            }
            const state = createOAuthState();
            const authUrl = buildWebAuthUrl(mode.clientId, mode.redirectUri, state, interactive);
            const request = Promise.resolve().then(() => {
                signal?.throwIfAborted();
                return ports.identity!.launchWebAuthFlow!({url: authUrl, interactive});
            });
            let responseUrl: string | undefined;
            const abort = () => {
                trackAbandoned(request.then(async late => {if (late) await clearWebSessionToken();}, () => undefined));
            };
            signal?.addEventListener('abort', abort, {once: true});
            try {
                responseUrl = await waitForSignal(request, signal);
                signal?.throwIfAborted();
            } catch {
                if (signal?.aborted) throw signal.reason;
                throw new DriveError(AUTHORIZATION_INCOMPLETE);
            } finally {signal?.removeEventListener('abort', abort);}
            if (!responseUrl) throw new DriveError(AUTHORIZATION_INCOMPLETE);
            const parsed = parseWebAuthRedirect(responseUrl, mode.redirectUri, state, now());
            await writeWebSessionToken(parsed);
            if (signal?.aborted) {
                await clearWebSessionToken(parsed.token).catch(() => {abandonedCleanupFailed = true;});
                throw signal.reason;
            }
            return {accessToken: parsed.token, mode: 'web'};
        }
        const request = Promise.resolve().then(() => {
            signal?.throwIfAborted();
            return ports.identity!.getAuthToken!({interactive, enableGranularPermissions: true, scopes: [...GOOGLE_DRIVE_SCOPES]});
        });
        let result: Awaited<ReturnType<NonNullable<DriveIdentity['getAuthToken']>>>;
        const abort = () => {
            trackAbandoned(request.then(async late => {if (late?.token) await ports.identity!.removeCachedAuthToken!({token: late.token});}, () => undefined));
        };
        signal?.addEventListener('abort', abort, {once: true});
        try {
            result = await waitForSignal(request, signal);
            signal?.throwIfAborted();
        } catch {
            if (signal?.aborted) throw signal.reason;
            throw new DriveError(AUTHORIZATION_INCOMPLETE);
        } finally {signal?.removeEventListener('abort', abort);}
        if (!result?.token) throw new DriveError(AUTHORIZATION_INCOMPLETE);
        if (result.grantedScopes && !result.grantedScopes.includes(GOOGLE_DRIVE_SCOPES[0])) throw new DriveError(SCOPE_DENIED);
        return {accessToken: result.token, mode: 'native'};
    }

    async function evictToken(accessToken: string, mode: 'native' | 'web', signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        const operation = Promise.resolve().then(() => {
            signal?.throwIfAborted();
            return mode === 'native'
                ? ports.identity!.removeCachedAuthToken!({token: accessToken})
                : clearWebSessionToken(accessToken);
        });
        const abort = () => {trackAbandoned(operation);};
        signal?.addEventListener('abort', abort, {once: true});
        try {
            await waitForSignal(operation, signal);
            signal?.throwIfAborted();
        } finally {signal?.removeEventListener('abort', abort);}
    }

    async function readBoundedAccountJson(response: Response): Promise<unknown> {
        if (Number(response.headers.get('content-length')) > GOOGLE_ACCOUNT_MAX_BYTES) {
            throw new DriveError('Google 账号响应无效，请重新同步。');
        }
        const reader = response.body?.getReader();
        if (!reader) throw new DriveError('Google 账号响应无效，请重新同步。');
        const chunks: Uint8Array[] = [];
        let size = 0;
        let finished = false;
        try {
            while (true) {
                const chunk = await reader.read();
                if (chunk.done) {finished = true; break;}
                size += chunk.value.byteLength;
                if (size > GOOGLE_ACCOUNT_MAX_BYTES) throw new DriveError('Google 账号响应无效，请重新同步。');
                chunks.push(chunk.value);
            }
        } finally {
            if (finished) reader.releaseLock();
            else cancelResponseReader(reader);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.byteLength;}
        return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
    }

    async function account(accessToken: string, signal?: AbortSignal): Promise<DriveAccount> {
        signal?.throwIfAborted();
        const controller = new AbortController();
        const abort = () => controller.abort(signal?.reason);
        signal?.addEventListener('abort', abort, {once: true});
        const timer = setTimeout(() => controller.abort(), 30_000);
        const operation = (async () => {
            let response: Response | undefined;
            try {
                response = await ports.fetch('https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)', {
                    headers: {Authorization: `Bearer ${accessToken}`},
                    signal: controller.signal,
                    credentials: 'omit',
                    redirect: 'error',
                    cache: 'no-store',
                    referrerPolicy: 'no-referrer',
                });
                if (!response.ok) throw new DriveError(`读取 Google 账号失败（HTTP ${response.status}）。`, response.status);
                const data: unknown = await readBoundedAccountJson(response);
                const user = data && typeof data === 'object' && 'user' in data ? data.user : null;
                if (!user || typeof user !== 'object' || !('permissionId' in user) || typeof user.permissionId !== 'string' || !user.permissionId) throw new DriveError('Google 账号响应无效，请重新同步。');
                // 与旧 OAuth 身份 ID 分开命名，旧基线回到明确选方向的首次同步，不能按邮箱冒认同一账号。
                return {id: `drive:${user.permissionId}`, email: 'emailAddress' in user && typeof user.emailAddress === 'string' ? user.emailAddress : ''};
            } finally {
                if (response) cancelUnreadResponseBody(response);
            }
        })();
        return waitForSignal(operation, signal).catch(error => {
            if (signal?.aborted) throw signal.reason;
            if (error instanceof DriveError) throw error;
            throw new DriveError('无法读取 Google 账号，请检查网络后重试。');
        }).finally(() => {clearTimeout(timer); signal?.removeEventListener('abort', abort);});
    }

    async function open(interactive = false, signal?: AbortSignal): Promise<DriveSession> {
        let authResult = await token(interactive, signal);
        let owner: DriveAccount;
        try {owner = await account(authResult.accessToken, signal);} catch (error) {
            signal?.throwIfAborted();
            if (!(error instanceof DriveError) || error.status !== 401) {
                await clearWebTokenQuietly(authResult);
                throw error;
            }
            await evictToken(authResult.accessToken, authResult.mode, signal);
            authResult = await token(false, signal);
            try {owner = await account(authResult.accessToken, signal);} catch (retryError) {
                await clearWebTokenQuietly(authResult);
                throw retryError;
            }
        }
        return {
            account: owner,
            async request(operation, requestSignal) {
                requestSignal?.throwIfAborted();
                const current = authResult;
                try {return await operation(current.accessToken);} catch (error) {
                    requestSignal?.throwIfAborted();
                    if (!(error instanceof DriveError) || error.status !== 401) throw error;
                    await evictToken(current.accessToken, current.mode, requestSignal);
                    const refreshedAuth = await token(false, requestSignal);
                    let refreshed: DriveAccount;
                    try {
                        refreshed = await account(refreshedAuth.accessToken, requestSignal);
                        if (refreshed.id !== owner.id) throw new DriveError('Google 账号已切换，请重新生成同步预览。');
                    } catch (verifyError) {
                        await clearWebTokenQuietly(refreshedAuth);
                        throw verifyError;
                    }
                    // 只有验证属于本会话账号的令牌才可成为后续请求的凭据。
                    authResult = refreshedAuth;
                    return operation(refreshedAuth.accessToken);
                }
            },
        };
    }

    async function disconnect() {
        await clearWebSessionToken();
        const mode = resolveMode();
        if (mode.kind === 'native' && typeof ports.identity?.clearAllCachedAuthTokens === 'function') {
            await ports.identity.clearAllCachedAuthTokens();
        }
        if (!abandonedIdentities.size) abandonedCleanupFailed = false;
    }

    return {availability, open, disconnect};
}
