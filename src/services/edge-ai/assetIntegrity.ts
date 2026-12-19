/**
 * @file src/services/edge-ai/assetIntegrity.ts
 * 文件职责：为端侧 AI 模型资源（ONNX/WASM/GGUF 等）提供基于 WebCrypto SHA-256 的完整性校验与损坏缓存自愈拉取编排。
 * 主要内容：提供 `AssetIntegrityError`、`normalizeSha256Hex`、`computeSha256Hex`、`verifyAssetSha256` 与 `fetchVerifiedEdgeAsset`；下载资源写入缓存前校验期望 SHA-256，命中缓存时同样校验完整性并在检测到损坏条目后自动驱逐并重新拉取。
 * 模块边界：位于 services 编排层，仅依赖标准 WebCrypto (`crypto.subtle`) 与调用方注入的缓存/下载端口，不直接耦合特定存储后端或浏览器扩展 API。
 */

export class AssetIntegrityError extends Error {
    readonly code = 'EDGE_AI_ASSET_INTEGRITY_MISMATCH';
    readonly assetId: string;
    readonly expectedSha256: string;
    readonly actualSha256: string;

    constructor(assetId: string, expectedSha256: string, actualSha256: string) {
        super(`Edge AI asset "${assetId}" failed SHA-256 integrity check (expected ${expectedSha256}, got ${actualSha256})`);
        this.name = 'AssetIntegrityError';
        this.assetId = assetId;
        this.expectedSha256 = expectedSha256;
        this.actualSha256 = actualSha256;
    }
}

export interface VerifyAssetSha256Result {
    readonly verified: boolean;
    readonly sha256: string;
}

export interface EdgeAssetCachePort {
    get(cacheKey: string): Promise<ArrayBuffer | ArrayBufferView | null | undefined>;
    put(cacheKey: string, data: ArrayBuffer | ArrayBufferView, sha256: string): Promise<void>;
    delete(cacheKey: string): Promise<void>;
}

export interface FetchVerifiedEdgeAssetOptions {
    readonly assetId: string;
    readonly cacheKey?: string;
    readonly expectedSha256?: string;
    readonly cache?: EdgeAssetCachePort;
    readonly fetchAsset: () => Promise<ArrayBuffer | ArrayBufferView>;
    readonly subtle?: SubtleCrypto;
    readonly onCorruptedCacheEvicted?: (info: {
        readonly assetId: string;
        readonly cacheKey: string;
        readonly expectedSha256: string;
        readonly actualSha256: string;
    }) => void;
}

export interface VerifiedEdgeAssetResult {
    readonly data: ArrayBuffer | ArrayBufferView;
    readonly sha256: string;
    readonly verified: boolean;
    readonly source: 'cache' | 'network';
    readonly evictedCorruptedCache: boolean;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** 规范化并校验 64 位十六进制 SHA-256 摘要（支持可选 `sha256:` / `sha256-` 前缀）。 */
export function normalizeSha256Hex(hash: string): string {
    const normalized = hash.trim().replace(/^sha256[:-]/iu, '').toLowerCase();
    if (!SHA256_HEX_PATTERN.test(normalized)) {
        throw new RangeError('INVALID_SHA256_HEX');
    }
    return normalized;
}

function toDigestSource(data: ArrayBuffer | ArrayBufferView): BufferSource {
    if (!ArrayBuffer.isView(data)) return data;
    if (data.buffer instanceof ArrayBuffer) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return copy;
}

/** 使用 WebCrypto `crypto.subtle.digest('SHA-256', ...)` 计算字节缓冲区的小写十六进制 SHA-256 摘要。 */
export async function computeSha256Hex(
    data: ArrayBuffer | ArrayBufferView,
    subtle?: SubtleCrypto,
): Promise<string> {
    const cryptoSubtle = subtle ?? globalThis.crypto?.subtle;
    if (!cryptoSubtle) {
        throw new Error('WEBCRYPTO_UNAVAILABLE');
    }
    const digest = await cryptoSubtle.digest('SHA-256', toDigestSource(data));
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (const byte of bytes) {
        hex += byte.toString(16).padStart(2, '0');
    }
    return hex;
}

/** 校验资源缓冲区的 SHA-256；未提供期望哈希时返回计算结果并标记 `verified: false`，不匹配时抛出 `AssetIntegrityError`。 */
export async function verifyAssetSha256(
    assetId: string,
    data: ArrayBuffer | ArrayBufferView,
    expectedSha256?: string,
    subtle?: SubtleCrypto,
): Promise<VerifyAssetSha256Result> {
    const actualSha256 = await computeSha256Hex(data, subtle);
    if (expectedSha256 === undefined || expectedSha256.trim() === '') {
        return {verified: false, sha256: actualSha256};
    }
    const normalizedExpected = normalizeSha256Hex(expectedSha256);
    if (actualSha256 !== normalizedExpected) {
        throw new AssetIntegrityError(assetId, normalizedExpected, actualSha256);
    }
    return {verified: true, sha256: actualSha256};
}

/**
 * 读取并校验端侧模型资源：
 * 1. 若命中缓存，先核验 SHA-256；若损坏则自动驱逐该缓存条目并回退网络重下；
 * 2. 网络拉取完成后先通过 SHA-256 校验，再写入缓存，防止损坏文件污染缓存。
 */
export async function fetchVerifiedEdgeAsset(
    options: FetchVerifiedEdgeAssetOptions,
): Promise<VerifiedEdgeAssetResult> {
    const cacheKey = options.cacheKey ?? options.assetId;
    let evictedCorruptedCache = false;

    if (options.cache) {
        const cached = await options.cache.get(cacheKey);
        if (cached !== null && cached !== undefined) {
            try {
                const check = await verifyAssetSha256(options.assetId, cached, options.expectedSha256, options.subtle);
                return {
                    data: cached,
                    sha256: check.sha256,
                    verified: check.verified,
                    source: 'cache',
                    evictedCorruptedCache: false,
                };
            } catch (error) {
                if (!(error instanceof AssetIntegrityError)) throw error;
                await options.cache.delete(cacheKey);
                evictedCorruptedCache = true;
                options.onCorruptedCacheEvicted?.({
                    assetId: options.assetId,
                    cacheKey,
                    expectedSha256: error.expectedSha256,
                    actualSha256: error.actualSha256,
                });
            }
        }
    }

    const fetched = await options.fetchAsset();
    const check = await verifyAssetSha256(options.assetId, fetched, options.expectedSha256, options.subtle);
    if (options.cache) {
        await options.cache.put(cacheKey, fetched, check.sha256);
    }
    return {
        data: fetched,
        sha256: check.sha256,
        verified: check.verified,
        source: 'network',
        evictedCorruptedCache,
    };
}
