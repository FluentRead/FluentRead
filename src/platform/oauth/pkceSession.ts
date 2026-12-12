/**
 * @file src/platform/oauth/pkceSession.ts
 * 文件职责：为 OneDrive 与 Dropbox 等公开客户端 OAuth 2.0 供应商提供共享的 Authorization Code + S256 PKCE 与短期会话令牌管理。
 * 主要内容：严格校验 HTTPS 回调地址、生成加密随机 state 与 PKCE 挑战对、拒绝 offline_access 与 client_secret、执行防重定向且不带 Cookie 的令牌换取、
 * 支持 AbortSignal 中断与迟到弹窗隔离清理，并在 browser.storage.session（附内存回退）中保存仅限本次事务的短期访问令牌。
 * 模块边界：只负责 OAuth PKCE 协议与短期会话缓存，不读取用户配置、不请求 refresh_token、不持久化任何长期凭据到 local 或 sync 存储。
 */
import {CloudSyncError, type CloudSyncAccount} from '@/src/core/config/cloudSync';
import {cancelResponseReader, cancelUnreadResponseBody, createRuntimeAbortContext} from '@/src/platform/http/runtime';

export type PkceOAuthErrorCode =
    | 'unsupported'
    | 'invalid-redirect'
    | 'canceled'
    | 'denied'
    | 'callback-invalid'
    | 'token-exchange'
    | 'invalid-token'
    | 'scope-missing'
    | 'network'
    | 'expired'
    | 'abandoned';

export class PkceOAuthError extends CloudSyncError {
    constructor(
        message: string,
        readonly code: PkceOAuthErrorCode,
        readonly status?: number,
    ) {
        super(message);
        this.name = 'PkceOAuthError';
    }
}

export interface PkceOAuthIdentity {
    getRedirectURL(path?: string): string;
    launchWebAuthFlow(details: {url: string; interactive: boolean}): Promise<string | undefined>;
}

export interface PkceSessionStorage {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
    remove(key: string): Promise<void>;
}

export interface PkceStoredSession {
    token: string;
    expiresAt: number;
    account: CloudSyncAccount;
}

export interface PkcePair {
    verifier: string;
    challenge: string;
    method: 'S256';
}

export interface PkceAuthorizationUrlInput {
    authorizeEndpoint: string;
    clientId: string;
    redirectUri: string;
    scopes: readonly string[];
    state: string;
    codeChallenge: string;
    extraParams?: Record<string, string>;
}

export interface PkceTokenExchangeInput {
    fetch: typeof fetch;
    tokenEndpoint: string;
    clientId: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxExpiresInSeconds?: number;
}

export interface PkceTokenResponse {
    accessToken: string;
    expiresIn: number;
    scope: string;
}

export interface PkceSessionStoreOptions {
    sessionKey: string;
    accountIdPrefix: string;
    sessionStorage?: PkceSessionStorage;
    now?: () => number;
    maxSessionLifetimeMs?: number;
}

export interface PkceOAuthClientPorts {
    authorizeEndpoint: string;
    tokenEndpoint: string;
    clientId: string;
    redirectPath: string;
    scopes: readonly string[];
    sessionKey: string;
    accountIdPrefix: string;
    identity?: PkceOAuthIdentity;
    sessionStorage?: PkceSessionStorage;
    fetch: typeof fetch;
    now?: () => number;
    timeoutMs?: number;
    maxSessionLifetimeMs?: number;
    validateScopes?: (grantedScope: string) => boolean;
}

const DEFAULT_TOKEN_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_EXPIRES_IN_SECONDS = 86_400;
const DEFAULT_MAX_SESSION_LIFETIME_MS = 11 * 60_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const MAX_AUTH_CODE_LENGTH = 2048;

export function encodeBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let index = 0; index < bytes.length; index++) {
        binary += String.fromCharCode(bytes[index]!);
    }
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function generateOAuthState(): string {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return encodeBase64Url(bytes);
}

export async function generatePkcePair(): Promise<PkcePair> {
    const verifierBytes = new Uint8Array(32);
    crypto.getRandomValues(verifierBytes);
    const verifier = encodeBase64Url(verifierBytes);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return {
        verifier,
        challenge: encodeBase64Url(new Uint8Array(digest)),
        method: 'S256',
    };
}

export function validateHttpsRedirectUri(uri: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(uri);
    } catch {
        throw new PkceOAuthError('OAuth 回调地址格式无效', 'invalid-redirect');
    }
    if (
        parsed.protocol !== 'https:'
        || !parsed.hostname
        || parsed.username
        || parsed.password
        || parsed.search
        || parsed.hash
    ) {
        throw new PkceOAuthError('OAuth 回调地址必须为不含凭据或查询参数的 HTTPS 地址', 'invalid-redirect');
    }
    return parsed;
}

export function isValidHttpsRedirectUri(uri: string): boolean {
    try {
        validateHttpsRedirectUri(uri);
        return true;
    } catch {
        return false;
    }
}

export function buildPkceAuthorizationUrl(input: PkceAuthorizationUrlInput): string {
    validateHttpsRedirectUri(input.redirectUri);
    if (input.scopes.some(scope => scope.trim().toLowerCase() === 'offline_access')) {
        throw new PkceOAuthError('禁止请求 offline_access 或持久刷新令牌', 'scope-missing');
    }
    const extra = input.extraParams ?? {};
    if ('client_secret' in extra || extra.token_access_type?.toLowerCase() === 'offline') {
        throw new PkceOAuthError('公开客户端 OAuth 不允许使用 client_secret 或离线刷新模式', 'invalid-redirect');
    }
    const url = new URL(input.authorizeEndpoint);
    const params = new URLSearchParams({
        client_id: input.clientId,
        response_type: 'code',
        redirect_uri: input.redirectUri,
        scope: input.scopes.join(' '),
        state: input.state,
        code_challenge: input.codeChallenge,
        code_challenge_method: 'S256',
    });
    for (const [key, value] of Object.entries(extra)) {
        params.set(key, value);
    }
    url.search = params.toString();
    return url.href;
}

export function parsePkceCallbackUrl(
    callbackUrl: string,
    expectedRedirectUri: string,
    expectedState: string,
): {code: string} {
    const expected = validateHttpsRedirectUri(expectedRedirectUri);
    let callback: URL;
    try {
        callback = new URL(callbackUrl);
    } catch {
        throw new PkceOAuthError('OAuth 回调地址无效', 'callback-invalid');
    }
    if (
        callback.origin !== expected.origin
        || callback.pathname !== expected.pathname
        || callback.username
        || callback.password
        || callback.hash
        || callback.searchParams.getAll('state').length !== 1
        || callback.searchParams.get('state') !== expectedState
    ) {
        throw new PkceOAuthError('OAuth 回调地址或状态校验失败', 'callback-invalid');
    }
    if (callback.searchParams.has('error')) {
        const errorCode = callback.searchParams.get('error');
        throw new PkceOAuthError(
            'OAuth 授权未完成或被拒绝',
            errorCode === 'access_denied' ? 'denied' : 'canceled',
        );
    }
    const code = callback.searchParams.get('code');
    if (!code || code.length > MAX_AUTH_CODE_LENGTH || callback.searchParams.getAll('code').length !== 1) {
        throw new PkceOAuthError('OAuth 回调缺少有效授权码', 'callback-invalid');
    }
    return {code};
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
    if (!response.body) {
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > maxBytes) {
            throw new PkceOAuthError('OAuth 令牌响应超出大小限制', 'invalid-token');
        }
        return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const {done, value} = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                throw new PkceOAuthError('OAuth 令牌响应超出大小限制', 'invalid-token');
            }
            chunks.push(value);
        }
    } catch (error) {
        cancelResponseReader(reader);
        throw error;
    }
    reader.releaseLock();
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8', {fatal: true}).decode(merged);
}

export async function exchangePkceAuthorizationCode(input: PkceTokenExchangeInput): Promise<PkceTokenResponse> {
    input.signal?.throwIfAborted();
    validateHttpsRedirectUri(input.redirectUri);
    const abortContext = createRuntimeAbortContext(input.timeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS, input.signal);
    const maxExpiresIn = input.maxExpiresInSeconds ?? DEFAULT_MAX_EXPIRES_IN_SECONDS;
    let response: Response | undefined;
    try {
        response = await input.fetch(input.tokenEndpoint, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded'},
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                client_id: input.clientId,
                code: input.code,
                redirect_uri: input.redirectUri,
                code_verifier: input.codeVerifier,
            }).toString(),
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
            signal: abortContext.signal,
        });
        if (!response.ok) {
            throw new PkceOAuthError(
                `OAuth 令牌换取失败（HTTP ${response.status}）`,
                response.status === 401 ? 'expired' : 'token-exchange',
                response.status,
            );
        }
        const rawText = await readBoundedText(response, MAX_TOKEN_RESPONSE_BYTES);
        let data: unknown;
        try {
            data = JSON.parse(rawText);
        } catch {
            throw new PkceOAuthError('OAuth 令牌响应不是有效 JSON', 'invalid-token');
        }
        const record = data && typeof data === 'object' && !Array.isArray(data)
            ? data as Record<string, unknown>
            : null;
        if (
            !record
            || typeof record.access_token !== 'string'
            || !record.access_token
            || typeof record.token_type !== 'string'
            || record.token_type.toLowerCase() !== 'bearer'
            || typeof record.expires_in !== 'number'
            || !Number.isFinite(record.expires_in)
            || record.expires_in <= 0
            || record.expires_in > maxExpiresIn
        ) {
            throw new PkceOAuthError('OAuth 令牌响应缺少有效字段', 'invalid-token');
        }
        return {
            accessToken: record.access_token,
            expiresIn: record.expires_in,
            scope: typeof record.scope === 'string' ? record.scope : '',
        };
    } catch (error) {
        if (input.signal?.aborted) throw input.signal.reason;
        if (error instanceof PkceOAuthError) throw error;
        throw new PkceOAuthError('无法完成 OAuth 令牌换取，请检查网络连接', 'network');
    } finally {
        if (response) cancelUnreadResponseBody(response);
        abortContext.cleanup();
    }
}

export function computeSafeTokenExpiry(nowMs: number, expiresInSeconds: number, maxLifetimeMs = DEFAULT_MAX_SESSION_LIFETIME_MS): number {
    const rawLifetimeMs = expiresInSeconds * 1000;
    const safetyMarginMs = Math.min(60_000, Math.floor(rawLifetimeMs / 4));
    const safeLifetimeMs = Math.min(Math.max(1_000, rawLifetimeMs - safetyMarginMs), maxLifetimeMs);
    return nowMs + safeLifetimeMs;
}

export function createPkceSessionStore(options: PkceSessionStoreOptions) {
    const now = options.now ?? Date.now;
    const maxLifetimeMs = options.maxSessionLifetimeMs ?? DEFAULT_MAX_SESSION_LIFETIME_MS;
    let memorySession: PkceStoredSession | null = null;

    function parseSession(value: unknown): PkceStoredSession | null {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const record = value as Partial<PkceStoredSession>;
        if (
            typeof record.token !== 'string'
            || !record.token
            || typeof record.expiresAt !== 'number'
            || !Number.isFinite(record.expiresAt)
            || record.expiresAt <= now()
            || !record.account
            || typeof record.account.id !== 'string'
            || !record.account.id.startsWith(options.accountIdPrefix)
            || typeof record.account.email !== 'string'
        ) {
            return null;
        }
        return {
            token: record.token,
            expiresAt: record.expiresAt,
            account: {id: record.account.id, email: record.account.email},
        };
    }

    async function read(): Promise<PkceStoredSession | null> {
        if (memorySession) {
            if (memorySession.expiresAt > now()) return memorySession;
            memorySession = null;
        }
        if (!options.sessionStorage) return null;
        try {
            const stored = await options.sessionStorage.get(options.sessionKey);
            const parsed = parseSession(stored?.[options.sessionKey]);
            if (parsed) {
                memorySession = parsed;
                return parsed;
            }
            if (stored && options.sessionKey in stored) {
                await options.sessionStorage.remove(options.sessionKey);
            }
        } catch {
            return null;
        }
        return null;
    }

    async function write(session: PkceStoredSession): Promise<PkceStoredSession> {
        const clamped: PkceStoredSession = {
            token: session.token,
            expiresAt: Math.min(session.expiresAt, now() + maxLifetimeMs),
            account: {id: session.account.id, email: session.account.email},
        };
        memorySession = clamped;
        if (options.sessionStorage) {
            try {
                await options.sessionStorage.set({[options.sessionKey]: clamped});
            } catch {
                // 会话存储不可用时仅保留当前后台进程内存态，绝不降级到持久化存储。
            }
        }
        return clamped;
    }

    async function clear(matchingToken?: string): Promise<void> {
        if (matchingToken !== undefined && memorySession && memorySession.token !== matchingToken) {
            return;
        }
        memorySession = null;
        if (!options.sessionStorage) return;
        await options.sessionStorage.remove(options.sessionKey);
    }

    async function clearQuietly(matchingToken?: string): Promise<void> {
        try {
            await clear(matchingToken);
        } catch {
            // 保留调用方原始业务错误，不以清理异常掩盖。
        }
    }

    return {read, write, clear, clearQuietly};
}

function waitForAbortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return operation;
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, {once: true});
        operation.then(
            value => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            error => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}

export function createPkceOAuthClient(ports: PkceOAuthClientPorts) {
    const now = ports.now ?? Date.now;
    const store = createPkceSessionStore({
        sessionKey: ports.sessionKey,
        accountIdPrefix: ports.accountIdPrefix,
        sessionStorage: ports.sessionStorage,
        now,
        maxSessionLifetimeMs: ports.maxSessionLifetimeMs,
    });
    const abandonedFlows = new Set<Promise<void>>();
    let abandonedCleanupFailed = false;

    const trackAbandoned = (cleanup: Promise<void>) => {
        const tracked = cleanup.catch(() => {abandonedCleanupFailed = true;});
        abandonedFlows.add(tracked);
        void tracked.then(() => {abandonedFlows.delete(tracked);});
    };

    async function launchAndExchange(options: {
        interactive: boolean;
        extraAuthParams?: Record<string, string>;
        signal?: AbortSignal;
    }): Promise<PkceTokenResponse> {
        if (!ports.identity?.getRedirectURL || !ports.identity.launchWebAuthFlow) {
            throw new PkceOAuthError('当前浏览器不支持 OAuth 身份授权窗口', 'unsupported');
        }
        if (abandonedFlows.size > 0 || abandonedCleanupFailed) {
            throw new PkceOAuthError('上次 OAuth 授权仍在结束，请稍后重试', 'abandoned');
        }
        options.signal?.throwIfAborted();
        const redirectUri = ports.identity.getRedirectURL(ports.redirectPath);
        validateHttpsRedirectUri(redirectUri);
        const state = generateOAuthState();
        const pkce = await generatePkcePair();
        options.signal?.throwIfAborted();
        const authUrl = buildPkceAuthorizationUrl({
            authorizeEndpoint: ports.authorizeEndpoint,
            clientId: ports.clientId,
            redirectUri,
            scopes: ports.scopes,
            state,
            codeChallenge: pkce.challenge,
            extraParams: options.extraAuthParams,
        });
        const flow = Promise.resolve().then(() => {
            options.signal?.throwIfAborted();
            return ports.identity!.launchWebAuthFlow({url: authUrl, interactive: options.interactive});
        });
        const onAbort = () => {
            trackAbandoned(flow.then(async late => {
                if (late) await store.clear();
            }, () => undefined));
        };
        options.signal?.addEventListener('abort', onAbort, {once: true});
        let callbackUrl: string | undefined;
        try {
            callbackUrl = await waitForAbortable(flow, options.signal);
            options.signal?.throwIfAborted();
        } catch {
            if (options.signal?.aborted) throw options.signal.reason;
            throw new PkceOAuthError(
                options.interactive ? 'OAuth 授权已取消或未完成' : 'OAuth 静默授权已过期，请重新授权',
                options.interactive ? 'canceled' : 'expired',
            );
        } finally {
            options.signal?.removeEventListener('abort', onAbort);
        }
        if (!callbackUrl) {
            throw new PkceOAuthError('OAuth 授权已取消或未返回回调地址', 'canceled');
        }
        const {code} = parsePkceCallbackUrl(callbackUrl, redirectUri, state);
        const token = await exchangePkceAuthorizationCode({
            fetch: ports.fetch,
            tokenEndpoint: ports.tokenEndpoint,
            clientId: ports.clientId,
            code,
            codeVerifier: pkce.verifier,
            redirectUri,
            signal: options.signal,
            timeoutMs: ports.timeoutMs,
        });
        if (ports.validateScopes && !ports.validateScopes(token.scope)) {
            throw new PkceOAuthError('OAuth 授权缺少必要的最小权限范围', 'scope-missing');
        }
        return token;
    }

    async function disconnect(): Promise<void> {
        await store.clear();
        if (abandonedFlows.size === 0) abandonedCleanupFailed = false;
    }

    return {
        launchAndExchange,
        readSession: store.read,
        writeSession: store.write,
        clearSession: store.clear,
        clearSessionQuietly: store.clearQuietly,
        disconnect,
        computeExpiry: (expiresInSeconds: number) => computeSafeTokenExpiry(now(), expiresInSeconds, ports.maxSessionLifetimeMs),
    };
}
