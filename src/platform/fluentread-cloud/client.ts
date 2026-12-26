/**
 * @file src/platform/fluentread-cloud/client.ts
 * 文件职责：封装仅运行于扩展后台的 FluentRead 云同步 HTTP 客户端、单飞令牌刷新锁与服务端错误码映射。
 * 主要内容：实现 /healthz、OTP 登录、刷新与退出、保险库元数据读写、槽位条件读写删除、配额查询和保险库重置接口，并发 401 时复用同一刷新请求防止轮换竞态。
 * 模块边界：仅通过注入的 fetch 与会话读写端口发起请求，不持有长期持久化存储、不执行密码学操作、不记录敏感令牌日志。
 */
import {
    FLUENTREAD_CLOUD_DEFAULT_API_URL,
    FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN,
    FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN,
    FluentReadCloudError,
    mapWireQuotaToStatus,
    type CloudErrorCode,
    type CloudHealthResult,
    type CloudOtpRequestResult,
    type CloudQuotaStatus,
    type CloudQuotaWirePayload,
    type CloudStepUpPurpose,
    type CloudUserProfile,
    type EncryptedSlotEnvelope,
    type FluentReadCloudSlot,
    type VaultMetaPayload,
} from './types';
import {abortErrorFromSignal, cancelResponseReader, cancelUnreadResponseBody, createRuntimeAbortContext} from '@/src/platform/http/runtime';
import {parseVaultMetaPayload} from './vaultCrypto';

export const FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const FLUENTREAD_CLOUD_MAX_ERROR_BODY_BYTES = 32 * 1024;
export const FLUENTREAD_CLOUD_REQUEST_TIMEOUT_MS = 30_000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export interface CloudAuthTokens {
    accessToken: string;
    accessExpiresAt: number;
    refreshToken: string;
    refreshExpiresAt: number;
    sessionId: string;
}

export interface CloudVerifyOtpResponse {
    user: CloudUserProfile;
    tokens: CloudAuthTokens;
    hasVault: boolean;
}

export interface CloudVaultMetaResponse {
    meta: VaultMetaPayload;
    etag: string;
}

export type CloudGetSlotResponse =
    | {status: 'not-modified'}
    | {status: 'not-found'}
    | {
        status: 'ok';
        envelope: EncryptedSlotEnvelope;
        etag: string;
        vaultVersion: number;
        revision: number;
    };

export interface CloudPutSlotResponse {
    slot: FluentReadCloudSlot;
    vaultVersion: number;
    revision: number;
    etag: string;
    byteSize: number;
    updatedAt: string;
    quota: CloudQuotaStatus;
}

export interface FluentReadCloudClientPorts {
    fetch: typeof globalThis.fetch;
    getBaseUrl(): string;
    getTokens(): CloudAuthTokens | null;
    onTokensRefreshed(tokens: CloudAuthTokens, expectedSessionId: string): Promise<void> | void;
    onAuthInvalidated(): Promise<void> | void;
    timeoutMs?: number;
    now?: () => number;
}

const KNOWN_SERVER_ERROR_CODES = new Set<CloudErrorCode>([
    'VAULT_NOT_INITIALIZED',
    'VAULT_VERSION_MISMATCH',
    'PRECONDITION_FAILED',
    'IDEMPOTENCY_CONFLICT',
    'QUOTA_EXCEEDED',
    'INSTANCE_STORAGE_FULL',
    'PAYLOAD_TOO_LARGE',
    'RATE_LIMITED',
    'INVALID_OTP',
    'UNAUTHORIZED',
    'ACCOUNT_SUSPENDED',
    'REGISTRATION_CLOSED',
    'EMAIL_NOT_ALLOWED',
    'REGISTRATION_LIMIT_REACHED',
    'SLOT_NOT_FOUND',
    'INVALID_INPUT',
    'SERVER_ERROR',
]);

export function isLoopbackCloudHost(hostname: string): boolean {
    return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function normalizeCloudApiBaseUrl(raw: unknown): string {
    if (typeof raw !== 'string') {
        throw new FluentReadCloudError('INVALID_API_URL', '服务地址格式无效。');
    }
    const trimmed = raw.trim();
    if (!trimmed) return FLUENTREAD_CLOUD_DEFAULT_API_URL;
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new FluentReadCloudError('INVALID_API_URL', '服务地址不是有效的 URL。');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new FluentReadCloudError('INVALID_API_URL', '服务地址仅支持 HTTPS 协议（本地开发支持回环 HTTP）。');
    }
    if (parsed.username || parsed.password) {
        throw new FluentReadCloudError('INVALID_API_URL', '服务地址不能包含内嵌凭据。');
    }
    if (parsed.protocol === 'http:' && !isLoopbackCloudHost(parsed.hostname)) {
        throw new FluentReadCloudError('INSECURE_API_URL', '远程云同步服务必须使用 HTTPS 安全连接。');
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/u, '');
}

function mapStatusToErrorCode(status: number): CloudErrorCode {
    if (status === 400) return 'INVALID_INPUT';
    if (status === 401) return 'UNAUTHORIZED';
    if (status === 404) return 'ENDPOINT_NOT_FOUND';
    if (status === 409) return 'VAULT_VERSION_MISMATCH';
    if (status === 412) return 'PRECONDITION_FAILED';
    if (status === 413) return 'PAYLOAD_TOO_LARGE';
    if (status === 429) return 'RATE_LIMITED';
    if (status === 507) return 'QUOTA_EXCEEDED';
    return 'SERVER_ERROR';
}

async function readResponseTextBounded(
    response: Response,
    maxBytes = FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES,
    timeoutMs = FLUENTREAD_CLOUD_REQUEST_TIMEOUT_MS,
): Promise<string> {
    const contentLengthHeader = response.headers.get('Content-Length');
    if (contentLengthHeader !== null) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            cancelUnreadResponseBody(response);
            throw new FluentReadCloudError('PAYLOAD_TOO_LARGE', '云服务响应体积超过安全上限。', {status: response.status});
        }
    }
    const readAbort = createRuntimeAbortContext(timeoutMs);
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
        readAbort.signal.addEventListener('abort', () => {
            reject(new FluentReadCloudError('NETWORK_ERROR', '读取 FluentRead 云同步响应超时，请稍后重试。'));
        }, {once: true});
    });
    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            while (true) {
                const {done, value} = await Promise.race([reader.read(), timeoutPromise]);
                if (done) break;
                total += value.byteLength;
                if (total > maxBytes) {
                    throw new FluentReadCloudError('PAYLOAD_TOO_LARGE', '云服务响应体积超过安全上限。', {status: response.status});
                }
                chunks.push(value);
            }
        } finally {
            readAbort.cleanup();
            cancelResponseReader(reader);
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return textDecoder.decode(merged);
    }
    try {
        const text = await Promise.race([response.text(), timeoutPromise]);
        if (textEncoder.encode(text).byteLength > maxBytes) {
            throw new FluentReadCloudError('PAYLOAD_TOO_LARGE', '云服务响应体积超过安全上限。', {status: response.status});
        }
        return text;
    } finally {
        readAbort.cleanup();
    }
}

async function parseErrorResponse(
    response: Response,
    timeoutMs = FLUENTREAD_CLOUD_REQUEST_TIMEOUT_MS,
): Promise<FluentReadCloudError> {
    let payload: {error?: {code?: unknown; message?: unknown; details?: unknown}} | null = null;
    try {
        const rawText = await readResponseTextBounded(response, FLUENTREAD_CLOUD_MAX_ERROR_BODY_BYTES, timeoutMs);
        payload = JSON.parse(rawText) as {error?: {code?: unknown; message?: unknown; details?: unknown}};
    } catch {
        payload = null;
    }
    const rawCode = payload?.error?.code;
    const code: CloudErrorCode = typeof rawCode === 'string' && KNOWN_SERVER_ERROR_CODES.has(rawCode as CloudErrorCode)
        ? rawCode as CloudErrorCode
        : mapStatusToErrorCode(response.status);
    const message = typeof payload?.error?.message === 'string' && payload.error.message.trim().length > 0
        ? payload.error.message
        : response.status === 404
            ? '云服务接口不存在（HTTP 404），请检查服务地址是否正确。'
            : `云服务请求失败（HTTP ${response.status}）`;
    const details = payload?.error?.details && typeof payload.error.details === 'object' && !Array.isArray(payload.error.details)
        ? payload.error.details as Record<string, unknown>
        : undefined;
    return new FluentReadCloudError(code, message, {status: response.status, details});
}

async function parseJsonBody<T>(
    response: Response,
    timeoutMs = FLUENTREAD_CLOUD_REQUEST_TIMEOUT_MS,
): Promise<T> {
    const rawText = await readResponseTextBounded(response, FLUENTREAD_CLOUD_MAX_RESPONSE_BYTES, timeoutMs);
    try {
        return JSON.parse(rawText) as T;
    } catch {
        throw new FluentReadCloudError('SERVER_ERROR', '云服务返回了无效的 JSON 响应。', {status: response.status});
    }
}

export interface FluentReadCloudClient {
    checkHealth(overrideBaseUrl?: string, signal?: AbortSignal): Promise<CloudHealthResult>;
    requestOtp(email: string, overrideBaseUrl?: string): Promise<CloudOtpRequestResult>;
    verifyOtp(params: {
        email: string;
        code: string;
        deviceName: string;
        platform: string;
        overrideBaseUrl?: string;
    }): Promise<CloudVerifyOtpResponse>;
    requestStepUpOtp(purpose: CloudStepUpPurpose): Promise<CloudOtpRequestResult>;
    logout(): Promise<void>;
    getVaultMeta(): Promise<CloudVaultMetaResponse>;
    putVaultMeta(
        meta: VaultMetaPayload,
        precondition: {ifNoneMatch?: '*'; ifMatch?: string},
    ): Promise<CloudVaultMetaResponse>;
    resetVault(expectedVaultVersion: number, otpCode: string): Promise<{nextVaultVersion: number}>;
    deleteAccount(otpCode: string): Promise<void>;
    getSlot(slot: FluentReadCloudSlot, ifNoneMatch?: string): Promise<CloudGetSlotResponse>;
    putSlot(slot: FluentReadCloudSlot, params: {
        envelope: EncryptedSlotEnvelope;
        vaultVersion: number;
        ifMatch?: string;
        ifNoneMatch?: '*';
        idempotencyKey?: string;
    }): Promise<CloudPutSlotResponse>;
    deleteSlot(slot: FluentReadCloudSlot, ifMatch: string): Promise<void>;
    getQuota(): Promise<CloudQuotaStatus>;
}

export function createFluentReadCloudClient(ports: FluentReadCloudClientPorts): FluentReadCloudClient {
    const now = ports.now ?? Date.now;
    const timeoutMs = ports.timeoutMs ?? FLUENTREAD_CLOUD_REQUEST_TIMEOUT_MS;
    let refreshInFlight: Promise<CloudAuthTokens> | null = null;

    const parseError = (response: Response) => parseErrorResponse(response, timeoutMs);
    const parseJson = <T>(response: Response) => parseJsonBody<T>(response, timeoutMs);

    function buildUrl(path: string, overrideBaseUrl?: string): string {
        const base = normalizeCloudApiBaseUrl(overrideBaseUrl ?? ports.getBaseUrl());
        return `${base}${path}`;
    }

    async function doFetch(url: string, init: RequestInit): Promise<Response> {
        const abortContext = createRuntimeAbortContext(timeoutMs, init.signal ?? undefined);
        try {
            return await ports.fetch(url, {...init, redirect: 'error', signal: abortContext.signal});
        } catch {
            if (init.signal?.aborted) throw abortErrorFromSignal(init.signal);
            if (abortContext.didTimeout()) {
                throw new FluentReadCloudError('NETWORK_ERROR', '连接 FluentRead 云同步服务超时，请检查网络或稍后重试。');
            }
            throw new FluentReadCloudError('NETWORK_ERROR', '无法连接到 FluentRead 云同步服务，请检查网络或服务地址。');
        } finally {
            abortContext.cleanup();
        }
    }

    async function refreshTokensSingleflight(): Promise<CloudAuthTokens> {
        if (refreshInFlight) return refreshInFlight;
        const current = ports.getTokens();
        if (!current?.refreshToken) {
            await ports.onAuthInvalidated();
            throw new FluentReadCloudError('UNAUTHORIZED', '登录会话已失效，请重新登录。');
        }
        const expectedSessionId = current.sessionId;
        const task = (async () => {
            const response = await doFetch(buildUrl('/v1/auth/refresh'), {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({refresh_token: current.refreshToken}),
            });
            if (!response.ok) {
                const err = await parseError(response);
                if (err.code === 'UNAUTHORIZED' && ports.getTokens()?.sessionId === expectedSessionId) {
                    await ports.onAuthInvalidated();
                }
                throw err;
            }
            const body = await parseJson<{
                access_token: string;
                access_expires_in: number;
                refresh_token: string;
                refresh_expires_in: number;
                session_id: string;
            }>(response);
            const issuedAt = now();
            const refreshed: CloudAuthTokens = {
                accessToken: body.access_token,
                accessExpiresAt: issuedAt + body.access_expires_in * 1000,
                refreshToken: body.refresh_token,
                refreshExpiresAt: issuedAt + body.refresh_expires_in * 1000,
                sessionId: body.session_id,
            };
            if (ports.getTokens()?.sessionId !== expectedSessionId) {
                throw new FluentReadCloudError('UNAUTHORIZED', '登录会话已变更，请重试。');
            }
            await ports.onTokensRefreshed(refreshed, expectedSessionId);
            return refreshed;
        })();
        refreshInFlight = task;
        try {
            return await task;
        } finally {
            refreshInFlight = null;
        }
    }

    async function getUsableAccessToken(): Promise<string> {
        const current = ports.getTokens();
        if (!current?.accessToken) {
            throw new FluentReadCloudError('UNAUTHORIZED', '尚未登录 FluentRead 云同步账号。');
        }
        // 距离过期不足 30 秒时主动刷新，减少并发请求触发 401。
        if (current.accessExpiresAt - now() <= 30_000) {
            const refreshed = await refreshTokensSingleflight();
            return refreshed.accessToken;
        }
        return current.accessToken;
    }

    async function authedFetch(path: string, init: RequestInit): Promise<Response> {
        const token = await getUsableAccessToken();
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${token}`);
        const first = await doFetch(buildUrl(path), {...init, headers});
        if (first.status !== 401) return first;

        // 二次验证 OTP 错误可能返回 401 INVALID_OTP，绝不触发令牌刷新、重试消费 OTP 或强制登出。
        const firstErr = await parseError(first.clone());
        if (firstErr.code === 'INVALID_OTP') return first;
        cancelUnreadResponseBody(first);

        const refreshed = await refreshTokensSingleflight();
        const retryHeaders = new Headers(init.headers);
        retryHeaders.set('Authorization', `Bearer ${refreshed.accessToken}`);
        const retried = await doFetch(buildUrl(path), {...init, headers: retryHeaders});
        if (retried.status === 401) {
            const retriedErr = await parseError(retried.clone());
            if (retriedErr.code !== 'INVALID_OTP' && ports.getTokens()?.sessionId === refreshed.sessionId) {
                await ports.onAuthInvalidated();
            }
        }
        return retried;
    }

    return {
        async checkHealth(overrideBaseUrl?: string, signal?: AbortSignal): Promise<CloudHealthResult> {
            const response = await doFetch(buildUrl('/healthz', overrideBaseUrl), {method: 'GET', signal});
            if (!response.ok) return {ok: false};
            try {
                const body = await parseJson<{status?: string; env?: string}>(response);
                return {ok: body.status === 'ok', env: typeof body.env === 'string' ? body.env : undefined};
            } catch {
                return {ok: false};
            }
        },

        async requestOtp(email: string, overrideBaseUrl?: string): Promise<CloudOtpRequestResult> {
            const response = await doFetch(buildUrl('/v1/auth/otp/request', overrideBaseUrl), {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({email}),
            });
            if (!response.ok) throw await parseError(response);
            const body = await parseJson<{expires_in_sec: number}>(response);
            return {expiresInSec: body.expires_in_sec};
        },

        async verifyOtp(params): Promise<CloudVerifyOtpResponse> {
            const response = await doFetch(buildUrl('/v1/auth/otp/verify', params.overrideBaseUrl), {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({
                    email: params.email,
                    code: params.code,
                    device_name: params.deviceName,
                    platform: params.platform,
                }),
            });
            if (!response.ok) throw await parseError(response);
            const body = await parseJson<{
                user: CloudUserProfile;
                access_token: string;
                access_expires_in: number;
                refresh_token: string;
                refresh_expires_in: number;
                session_id: string;
                has_vault: boolean;
            }>(response);
            const issuedAt = now();
            return {
                user: body.user,
                hasVault: Boolean(body.has_vault),
                tokens: {
                    accessToken: body.access_token,
                    accessExpiresAt: issuedAt + body.access_expires_in * 1000,
                    refreshToken: body.refresh_token,
                    refreshExpiresAt: issuedAt + body.refresh_expires_in * 1000,
                    sessionId: body.session_id,
                },
            };
        },

        async requestStepUpOtp(purpose: CloudStepUpPurpose): Promise<CloudOtpRequestResult> {
            const response = await authedFetch('/v1/auth/step-up/request', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({purpose}),
            });
            if (!response.ok) throw await parseError(response);
            const body = await parseJson<{expires_in_sec: number}>(response);
            return {expiresInSec: body.expires_in_sec};
        },

        async logout(): Promise<void> {
            const current = ports.getTokens();
            if (!current?.accessToken) return;
            try {
                const token = await getUsableAccessToken();
                await doFetch(buildUrl('/v1/auth/logout'), {
                    method: 'POST',
                    headers: {Authorization: `Bearer ${token}`},
                });
            } catch {
                // 登出以清理本机凭据为先，网络或刷新失败不阻塞退出。
            }
        },

        async getVaultMeta(): Promise<CloudVaultMetaResponse> {
            const response = await authedFetch('/v1/vault/meta', {method: 'GET'});
            if (!response.ok) throw await parseError(response);
            const rawMeta = await parseJson<unknown>(response);
            const meta = parseVaultMetaPayload(rawMeta);
            const etag = response.headers.get('ETag') ?? `"vv-${meta.vault_version}-kw-${meta.key_wrap_version}"`;
            return {meta, etag};
        },

        async putVaultMeta(meta, precondition): Promise<CloudVaultMetaResponse> {
            const headers: Record<string, string> = {'Content-Type': 'application/json'};
            if (precondition.ifNoneMatch) headers['If-None-Match'] = precondition.ifNoneMatch;
            if (precondition.ifMatch) headers['If-Match'] = precondition.ifMatch;
            const response = await authedFetch('/v1/vault/meta', {
                method: 'PUT',
                headers,
                body: JSON.stringify(meta),
            });
            if (!response.ok) throw await parseError(response);
            const rawSaved = await parseJson<unknown>(response);
            const saved = parseVaultMetaPayload(rawSaved);
            const etag = response.headers.get('ETag') ?? `"vv-${saved.vault_version}-kw-${saved.key_wrap_version}"`;
            return {meta: saved, etag};
        },

        async resetVault(expectedVaultVersion: number, otpCode: string): Promise<{nextVaultVersion: number}> {
            const response = await authedFetch('/v1/vault/reset', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({
                    confirm: FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN,
                    expected_vault_version: expectedVaultVersion,
                    otp_code: otpCode,
                }),
            });
            if (!response.ok) throw await parseError(response);
            const body = await parseJson<{next_vault_version: number}>(response);
            return {nextVaultVersion: body.next_vault_version};
        },

        async deleteAccount(otpCode: string): Promise<void> {
            const response = await authedFetch('/v1/account', {
                method: 'DELETE',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({
                    confirm: FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN,
                    otp_code: otpCode,
                }),
            });
            if (!response.ok) throw await parseError(response);
        },

        async getSlot(slot, ifNoneMatch): Promise<CloudGetSlotResponse> {
            const headers: Record<string, string> = {};
            if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch;
            const response = await authedFetch(`/v1/vault/slots/${encodeURIComponent(slot)}`, {
                method: 'GET',
                headers,
            });
            if (response.status === 304) return {status: 'not-modified'};
            if (response.status === 404) {
                const err = await parseError(response);
                if (err.code === 'SLOT_NOT_FOUND') return {status: 'not-found'};
                throw err;
            }
            if (!response.ok) throw await parseError(response);
            const envelope = await parseJson<EncryptedSlotEnvelope>(response);
            const etag = response.headers.get('ETag') ?? '';
            const headerVv = Number(response.headers.get('X-Vault-Version'));
            const headerRev = Number(response.headers.get('X-Vault-Revision'));
            return {
                status: 'ok',
                envelope,
                etag,
                vaultVersion: Number.isSafeInteger(headerVv) && headerVv >= 1 ? headerVv : envelope.vault_version,
                revision: Number.isSafeInteger(headerRev) && headerRev >= 1 ? headerRev : envelope.revision,
            };
        },

        async putSlot(slot, params): Promise<CloudPutSlotResponse> {
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                'X-Vault-Version': String(params.vaultVersion),
            };
            if (params.ifNoneMatch) headers['If-None-Match'] = params.ifNoneMatch;
            if (params.ifMatch) headers['If-Match'] = params.ifMatch;
            if (params.idempotencyKey) headers['Idempotency-Key'] = params.idempotencyKey;
            const response = await authedFetch(`/v1/vault/slots/${encodeURIComponent(slot)}`, {
                method: 'PUT',
                headers,
                body: JSON.stringify(params.envelope),
            });
            if (!response.ok) throw await parseError(response);
            const body = await parseJson<{
                slot: FluentReadCloudSlot;
                vault_version: number;
                revision: number;
                etag: string;
                byte_size: number;
                updated_at: string;
                quota: CloudQuotaWirePayload;
            }>(response);
            return {
                slot: body.slot,
                vaultVersion: body.vault_version,
                revision: body.revision,
                etag: response.headers.get('ETag') ?? body.etag,
                byteSize: body.byte_size,
                updatedAt: body.updated_at,
                quota: mapWireQuotaToStatus(body.quota),
            };
        },

        async deleteSlot(slot, ifMatch): Promise<void> {
            const response = await authedFetch(`/v1/vault/slots/${encodeURIComponent(slot)}`, {
                method: 'DELETE',
                headers: {'If-Match': ifMatch},
            });
            if (!response.ok) throw await parseError(response);
        },

        async getQuota(): Promise<CloudQuotaStatus> {
            const response = await authedFetch('/v1/vault/quota', {method: 'GET'});
            if (!response.ok) throw await parseError(response);
            const body = await parseJson<CloudQuotaWirePayload>(response);
            return mapWireQuotaToStatus(body);
        },
    };
}
