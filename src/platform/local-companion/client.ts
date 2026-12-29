/**
 * @file src/platform/local-companion/client.ts
 * 文件职责：实现扩展后台专用的 Local Companion 回环 HTTP 客户端，承载健康探针、FOCP v1.1 能力发现、192-bit 安全配对与受鉴权算力调用。
 * 主要内容：在任何 fetch 前强制校验非 Userscript 上下文与 127.0.0.1/[::1] 回环地址，统一附加 credentials:'omit'、redirect:'error'、cache:'no-store' 与 AbortController 超时保护；将配对令牌隔离在独立存储端口，不写入 Config，并对所有错误输出稳定分类码。
 * 模块边界：仅运行于扩展 Background 上下文（豁免 Chrome 145+ LNA），不访问网页 DOM、不直接读写全局 Config 对象，不执行路由策略或降级决策。
 */

import {
    isLocalCompanionAllowedContext,
    isValidCompanionPairingCode,
    maskCompanionToken,
    normalizeLocalCompanionBaseUrl,
    parseCompanionCapabilities,
    type CompanionCapabilitiesManifest,
    type CompanionSyncEnvelope,
} from '@/src/core/config/localCompanion';

export type LocalCompanionErrorCode =
    | 'context-blocked'
    | 'invalid-endpoint'
    | 'invalid-pairing-code'
    | 'unpaired'
    | 'invalid-response'
    | 'unreachable'
    | 'timeout'
    | 'rate-limited'
    | 'service-unavailable'
    | 'auth-failed';

export class LocalCompanionError extends Error {
    readonly code: LocalCompanionErrorCode;
    readonly statusCode?: number;

    constructor(code: LocalCompanionErrorCode, message: string, statusCode?: number) {
        super(message);
        this.name = 'LocalCompanionError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

export interface LocalCompanionTokenStore {
    read(): Promise<string | undefined>;
    write(token: string): Promise<void>;
    clear(): Promise<void>;
}

export interface LocalCompanionHealthInfo {
    readonly ok: true;
    readonly name: string;
    readonly version: string;
    readonly hardware?: string;
}

export interface LocalCompanionClientOptions {
    readonly fetchImpl?: typeof fetch;
    readonly tokenStore: LocalCompanionTokenStore;
    readonly browserTarget?: string;
    readonly probeTimeoutMs?: number;
    readonly invokeTimeoutMs?: number;
}

export interface LocalCompanionClient {
    getPairingStatus(): Promise<{readonly paired: boolean; readonly maskedToken: string}>;
    invalidateTokenCache?(): void;
    probeHealth(baseUrl: string, signal?: AbortSignal): Promise<LocalCompanionHealthInfo>;
    discoverCapabilities(baseUrl: string, signal?: AbortSignal): Promise<CompanionCapabilitiesManifest>;
    pair(baseUrl: string, code: string, signal?: AbortSignal): Promise<{readonly paired: true; readonly maskedToken: string}>;
    unpair(baseUrl: string, signal?: AbortSignal): Promise<void>;
    invokeCapability<TResponse = unknown>(
        baseUrl: string,
        endpoint: string,
        payload: unknown,
        signal?: AbortSignal,
    ): Promise<TResponse>;
    invokeCapabilityBinary?(
        baseUrl: string,
        endpoint: string,
        payload: unknown,
        signal?: AbortSignal,
    ): Promise<ArrayBuffer>;
    pushSyncSnapshot(baseUrl: string, envelope: CompanionSyncEnvelope, signal?: AbortSignal): Promise<{readonly ok: true}>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 400;
const DEFAULT_INVOKE_TIMEOUT_MS = 30_000;

function assertAllowedContext(browserTarget: string | undefined): void {
    if (!isLocalCompanionAllowedContext(browserTarget)) {
        throw new LocalCompanionError('context-blocked', 'Userscript 上下文禁止直连本地算力伴侣');
    }
}

function requireLoopbackOrigin(baseUrl: string): string {
    const origin = normalizeLocalCompanionBaseUrl(baseUrl);
    if (!origin) {
        throw new LocalCompanionError('invalid-endpoint', '本地算力伴侣地址必须是合法回环端口');
    }
    return origin;
}

function assertSafeEndpoint(endpoint: string): void {
    if (!endpoint.startsWith('/v1/fluentread/') || endpoint.includes('..') || /[\u0000-\u0020\u007f?#]/u.test(endpoint)) {
        throw new LocalCompanionError('invalid-endpoint', '本地算力伴侣端点路径无效');
    }
}

function createTimedSignal(timeoutMs: number, parentSignal?: AbortSignal): {
    readonly signal: AbortSignal;
    readonly isTimedOut: () => boolean;
    readonly cleanup: () => void;
} {
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort(parentSignal?.reason);
    if (parentSignal?.aborted) {
        controller.abort(parentSignal.reason);
    } else {
        parentSignal?.addEventListener('abort', onParentAbort, {once: true});
    }
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new LocalCompanionError('timeout', '本地算力伴侣请求超时'));
    }, timeoutMs);

    return {
        signal: controller.signal,
        isTimedOut: () => timedOut,
        cleanup: () => {
            clearTimeout(timer);
            parentSignal?.removeEventListener('abort', onParentAbort);
        },
    };
}

function classifyHttpStatus(status: number): LocalCompanionError {
    if (status === 401 || status === 403) {
        return new LocalCompanionError('auth-failed', '本地算力伴侣鉴权失败，请重新配对', status);
    }
    if (status === 429) {
        return new LocalCompanionError('rate-limited', '本地算力伴侣当前繁忙，已切换浏览器兜底', status);
    }
    if (status >= 500) {
        return new LocalCompanionError('service-unavailable', '本地算力伴侣暂时不可用', status);
    }
    return new LocalCompanionError('invalid-response', `本地算力伴侣返回异常状态码 ${status}`, status);
}

/** 创建严格受限于回环与扩展后台上下文的 FOCP v1.1 客户端。 */
export function createLocalCompanionClient(options: LocalCompanionClientOptions): LocalCompanionClient {
    const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const invokeTimeoutMs = options.invokeTimeoutMs ?? DEFAULT_INVOKE_TIMEOUT_MS;
    let cachedToken: string | undefined;
    let tokenLoaded = false;

    const invalidateTokenCache = (): void => {
        cachedToken = undefined;
        tokenLoaded = false;
    };

    const readCachedToken = async (): Promise<string | undefined> => {
        if (tokenLoaded) return cachedToken;
        const token = await options.tokenStore.read();
        cachedToken = token;
        tokenLoaded = true;
        return token;
    };

    async function performRequest(
        baseUrl: string,
        path: string,
        init: {
            readonly method: 'GET' | 'POST';
            readonly body?: unknown;
            readonly binaryPayload?: boolean;
            readonly requireAuth?: boolean;
            readonly timeoutMs: number;
            readonly signal?: AbortSignal;
            readonly responseType?: 'json' | 'arrayBuffer';
        },
    ): Promise<unknown> {
        assertAllowedContext(options.browserTarget);
        const origin = requireLoopbackOrigin(baseUrl);
        let token: string | undefined;
        if (init.requireAuth) {
            token = await readCachedToken();
            if (!token) {
                throw new LocalCompanionError('unpaired', '尚未与本地算力伴侣完成配对');
            }
        }

        const timed = createTimedSignal(init.timeoutMs, init.signal);
        try {
            const headers: Record<string, string> = {};
            let requestBody: BodyInit | undefined;
            if (init.method === 'POST') {
                if (init.binaryPayload && (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body))) {
                    headers['Content-Type'] = 'application/octet-stream';
                    requestBody = init.body as BodyInit;
                } else {
                    headers['Content-Type'] = 'application/json';
                    requestBody = JSON.stringify(init.body);
                }
            }
            if (token) headers.Authorization = `Bearer ${token}`;
            const response = await fetchFn(`${origin}${path}`, {
                method: init.method,
                headers,
                ...(requestBody !== undefined ? {body: requestBody} : {}),
                credentials: 'omit',
                redirect: 'error',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                signal: timed.signal,
            });
            if (!response.ok) {
                throw classifyHttpStatus(response.status);
            }
            if (init.responseType === 'arrayBuffer') {
                return await response.arrayBuffer();
            }
            try {
                return await response.json();
            } catch {
                throw new LocalCompanionError('invalid-response', '本地算力伴侣返回的 JSON 无效');
            }
        } catch (error) {
            if (error instanceof LocalCompanionError) throw error;
            if (timed.isTimedOut()) {
                throw new LocalCompanionError('timeout', '本地算力伴侣响应超时');
            }
            throw new LocalCompanionError('unreachable', '无法连接本地算力伴侣');
        } finally {
            timed.cleanup();
        }
    }

    const requestJson = (
        baseUrl: string,
        path: string,
        init: {
            readonly method: 'GET' | 'POST';
            readonly body?: unknown;
            readonly requireAuth?: boolean;
            readonly timeoutMs: number;
            readonly signal?: AbortSignal;
        },
    ): Promise<unknown> => performRequest(baseUrl, path, {...init, responseType: 'json'});

    return {
        async getPairingStatus() {
            const token = await readCachedToken();
            const paired = Boolean(token && token.length >= 16);
            return {paired, maskedToken: paired ? maskCompanionToken(token) : ''};
        },
        invalidateTokenCache,
        async probeHealth(baseUrl: string, signal?: AbortSignal): Promise<LocalCompanionHealthInfo> {
            const raw = await requestJson(baseUrl, '/health', {
                method: 'GET',
                timeoutMs: probeTimeoutMs,
                signal,
            });
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                throw new LocalCompanionError('invalid-response', '健康探针响应无效');
            }
            const data = raw as Record<string, unknown>;
            if (typeof data.name !== 'string' || !data.name.trim()
                || (typeof data.version !== 'string' && typeof data.version !== 'number')) {
                throw new LocalCompanionError('invalid-response', '健康探针缺少服务标识或版本');
            }
            return {
                ok: true,
                name: data.name.trim(),
                version: String(data.version),
                ...(typeof data.hardware === 'string' && data.hardware.trim()
                    ? {hardware: data.hardware.trim()}
                    : {}),
            };
        },
        async discoverCapabilities(baseUrl: string, signal?: AbortSignal): Promise<CompanionCapabilitiesManifest> {
            const raw = await requestJson(baseUrl, '/.well-known/fluentread-capabilities.json', {
                method: 'GET',
                timeoutMs: probeTimeoutMs,
                signal,
            });
            const parsed = parseCompanionCapabilities(raw);
            if (!parsed) {
                throw new LocalCompanionError('invalid-response', 'FOCP 能力清单格式无效');
            }
            return parsed;
        },
        async pair(baseUrl: string, code: string, signal?: AbortSignal) {
            assertAllowedContext(options.browserTarget);
            const trimmed = code.trim();
            if (!isValidCompanionPairingCode(trimmed)) {
                throw new LocalCompanionError('invalid-pairing-code', '配对码格式无效');
            }
            const raw = await requestJson(baseUrl, '/v1/fluentread/pair', {
                method: 'POST',
                body: {code: trimmed},
                timeoutMs: probeTimeoutMs,
                signal,
            });
            const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
            const token = typeof data?.bridgeToken === 'string'
                ? data.bridgeToken.trim()
                : typeof data?.token === 'string'
                    ? data.token.trim()
                    : '';
            if (token.length < 32 || token.length > 256) {
                throw new LocalCompanionError('invalid-response', '伴侣未返回有效配对令牌');
            }
            await options.tokenStore.write(token);
            cachedToken = token;
            tokenLoaded = true;
            return {paired: true as const, maskedToken: maskCompanionToken(token)};
        },
        async unpair(baseUrl: string, signal?: AbortSignal): Promise<void> {
            assertAllowedContext(options.browserTarget);
            const existing = await readCachedToken();
            if (existing && normalizeLocalCompanionBaseUrl(baseUrl)) {
                try {
                    await requestJson(baseUrl, '/v1/fluentread/unpair', {
                        method: 'POST',
                        body: {},
                        requireAuth: true,
                        timeoutMs: probeTimeoutMs,
                        signal,
                    });
                } catch {
                    // 即使伴侣已离线，解除配对也必须清理扩展本地令牌。
                }
            }
            await options.tokenStore.clear();
            cachedToken = undefined;
            tokenLoaded = true;
        },
        async invokeCapability<TResponse = unknown>(
            baseUrl: string,
            endpoint: string,
            payload: unknown,
            signal?: AbortSignal,
        ): Promise<TResponse> {
            assertSafeEndpoint(endpoint);
            return await requestJson(baseUrl, endpoint, {
                method: 'POST',
                body: payload,
                requireAuth: true,
                timeoutMs: invokeTimeoutMs,
                signal,
            }) as TResponse;
        },
        async invokeCapabilityBinary(
            baseUrl: string,
            endpoint: string,
            payload: unknown,
            signal?: AbortSignal,
        ): Promise<ArrayBuffer> {
            assertSafeEndpoint(endpoint);
            return await performRequest(baseUrl, endpoint, {
                method: 'POST',
                body: payload,
                binaryPayload: true,
                requireAuth: true,
                timeoutMs: invokeTimeoutMs,
                signal,
                responseType: 'arrayBuffer',
            }) as ArrayBuffer;
        },
        async pushSyncSnapshot(baseUrl: string, envelope: CompanionSyncEnvelope, signal?: AbortSignal) {
            await requestJson(baseUrl, '/v1/fluentread/sync/snapshot', {
                method: 'POST',
                body: envelope,
                requireAuth: true,
                timeoutMs: probeTimeoutMs,
                signal,
            });
            return {ok: true as const};
        },
    };
}
