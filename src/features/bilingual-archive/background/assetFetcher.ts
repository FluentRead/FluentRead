/**
 * @file src/features/bilingual-archive/background/assetFetcher.ts
 * 文件职责：在扩展后台安全抓取双语离线归档所需的公网静态资源并转为 Data URI，严格防范 SSRF、重定向内网穿透与超大资源内存膨胀。
 * 主要内容：复用 `src/core/edge-ai/mirrorPolicy.ts` 的 `isPublicMirrorHostname` 校验主机名，拒绝 `127.0.0.1`、私网 IPv4/IPv6、链路本地与非公网协议；出站请求强制使用 `redirect: 'error'`、`credentials: 'omit'` 与 `referrerPolicy: 'no-referrer'`；执行单资源 ≤2 MiB 与总预算 ≤15 MiB 流式字节守卫，超限时立即取消读取并将全部受限或失败资源诚实记录到 `skippedAssets`。
 * 模块边界：仅负责受控资源抓取与 Data URI 编码，不访问 DOM、不写入本地存储，也不生成 HTML 归档外壳。
 */

import {
    DEFAULT_BILINGUAL_ARCHIVE_BUDGET,
    type ArchiveSkipReason,
    type ArchiveSkippedAssetRecord,
    type BilingualArchiveBudget,
} from '@/src/core/archive/manifest';
import {isPublicMirrorHostname} from '@/src/core/edge-ai/mirrorPolicy';
import {
    cancelResponseReader,
    cancelUnreadResponseBody,
    createRuntimeAbortContext,
    runtimeFetch,
    type RuntimeFetch,
} from '@/src/platform/http/runtime';

export type ArchiveAssetUrlValidation =
    | {readonly ok: true; readonly url: string}
    | {readonly ok: false; readonly reason: ArchiveSkipReason};

export interface FetchArchiveAssetsOptions {
    readonly budget?: Partial<BilingualArchiveBudget>;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: RuntimeFetch;
}

export interface FetchArchiveAssetsResult {
    readonly inlined: ReadonlyMap<string, string>;
    readonly skippedAssets: readonly ArchiveSkippedAssetRecord[];
    readonly totalInlinedBytes: number;
    readonly truncated: boolean;
}

const ALLOWED_ASSET_MIME_RE = /^(?:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|font\/(?:woff2?|ttf|otf)|text\/css)/iu;

/** 严格校验归档外链资源 URL：仅放行无凭据的公网 http/https，拦截回环、私网 IPv4/IPv6 与非十进制 IP 伪装。 */
export function validateArchiveAssetUrl(rawUrl: string): ArchiveAssetUrlValidation {
    const trimmed = rawUrl.trim();
    if (!trimmed) return {ok: false, reason: 'invalid-url'};
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return {ok: false, reason: 'invalid-url'};
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {ok: false, reason: 'blocked-scheme'};
    }
    if (parsed.username || parsed.password) {
        return {ok: false, reason: 'credentials-in-url'};
    }
    const rawHost = /^https?:\/\/([^/?#@]+)/iu.exec(trimmed)![1]!.replace(/:\d+$/u, '');
    if (!isPublicMirrorHostname(rawHost) || !isPublicMirrorHostname(parsed.hostname)) {
        return {ok: false, reason: 'ssrf-blocked'};
    }
    return {ok: true, url: parsed.toString()};
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
}

async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
            cancelUnreadResponseBody(response);
            return null;
        }
    }
    if (!response.body) {
        const buf = new Uint8Array(await response.arrayBuffer());
        return buf.byteLength <= maxBytes ? buf : null;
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
                cancelResponseReader(reader);
                return null;
            }
            chunks.push(value);
        }
    } catch (error) {
        cancelResponseReader(reader);
        throw error;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

/** 并发抓取并内联公网静态资源，严格遵守 SSRF 拦截、禁止重定向、无凭据请求及 2 MiB / 15 MiB 体积预算。 */
export async function fetchArchiveAssets(
    urls: readonly string[],
    options: FetchArchiveAssetsOptions = {},
): Promise<FetchArchiveAssetsResult> {
    const budget: BilingualArchiveBudget = {
        ...DEFAULT_BILINGUAL_ARCHIVE_BUDGET,
        ...options.budget,
    };
    const fetchFn: RuntimeFetch = options.fetchImpl ?? runtimeFetch;
    const uniqueUrls = [...new Set(urls)];
    const inlined = new Map<string, string>();
    const skippedAssets: ArchiveSkippedAssetRecord[] = [];
    let totalInlinedBytes = 0;
    let truncated = false;
    let cursor = 0;

    const processOne = async (rawUrl: string): Promise<void> => {
        if (options.signal?.aborted) {
            skippedAssets.push({url: rawUrl, reason: 'timeout'});
            return;
        }
        const validation = validateArchiveAssetUrl(rawUrl);
        if (!validation.ok) {
            skippedAssets.push({url: rawUrl, reason: validation.reason});
            return;
        }
        if (totalInlinedBytes >= budget.maxTotalArchiveBytes) {
            truncated = true;
            skippedAssets.push({url: rawUrl, reason: 'budget-exceeded'});
            return;
        }

        const abortCtx = createRuntimeAbortContext(budget.fetchTimeoutMs, options.signal);
        try {
            const response = await fetchFn(validation.url, {
                method: 'GET',
                redirect: 'error',
                credentials: 'omit',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
                signal: abortCtx.signal,
            });
            if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
                cancelUnreadResponseBody(response);
                skippedAssets.push({url: rawUrl, reason: 'redirect-blocked'});
                return;
            }
            if (!response.ok) {
                cancelUnreadResponseBody(response);
                skippedAssets.push({url: rawUrl, reason: 'network-error'});
                return;
            }
            const rawMime = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
            if (!ALLOWED_ASSET_MIME_RE.test(rawMime)) {
                cancelUnreadResponseBody(response);
                skippedAssets.push({url: rawUrl, reason: 'unsupported-content-type'});
                return;
            }
            const remainingBudget = budget.maxTotalArchiveBytes - totalInlinedBytes;
            const limit = Math.min(budget.maxSingleAssetBytes, remainingBudget);
            const bytes = await readBoundedResponseBytes(response, limit);
            if (!bytes) {
                const isBudget = remainingBudget < budget.maxSingleAssetBytes;
                if (isBudget) truncated = true;
                skippedAssets.push({url: rawUrl, reason: isBudget ? 'budget-exceeded' : 'asset-too-large'});
                return;
            }
            if (totalInlinedBytes + bytes.byteLength > budget.maxTotalArchiveBytes) {
                truncated = true;
                skippedAssets.push({url: rawUrl, reason: 'budget-exceeded'});
                return;
            }
            totalInlinedBytes += bytes.byteLength;
            inlined.set(rawUrl, `data:${rawMime};base64,${bytesToBase64(bytes)}`);
        } catch (error) {
            const message = error instanceof Error ? error.message.toLowerCase() : '';
            if (abortCtx.didTimeout() || options.signal?.aborted) {
                skippedAssets.push({url: rawUrl, reason: 'timeout'});
            } else if (message.includes('redirect')) {
                skippedAssets.push({url: rawUrl, reason: 'redirect-blocked'});
            } else {
                skippedAssets.push({url: rawUrl, reason: 'network-error'});
            }
        } finally {
            abortCtx.cleanup();
        }
    };

    const concurrency = Math.max(1, Math.min(budget.maxFetchConcurrency, uniqueUrls.length));
    const workers = Array.from({length: concurrency}, async () => {
        while (cursor < uniqueUrls.length) {
            const index = cursor;
            cursor += 1;
            await processOne(uniqueUrls[index]!);
        }
    });
    await Promise.all(workers);

    return {inlined, skippedAssets, totalInlinedBytes, truncated};
}
