/**
 * @file src/core/config/browserSyncCodec.ts
 * 文件职责：为浏览器原生同步（browser.storage.sync）提供纯函数压缩、分片、校验与配额估算编解码器。
 * 主要内容：使用 Web CompressionStream/DecompressionStream 压缩加密信封（不可用时平滑回退未压缩编码），
 * 强制解压字节上限防 zip 炸弹，按严格单键 <= 7,400 字节与总计 <= 92,000 字节切分 base64url 分片并生成带 SHA-256 与修订号的清单，
 * 提供过期尾部分片与全量清理键收集以及实时配额估算。
 * 模块边界：位于 src/core，不访问浏览器扩展 API、本地存储或网络；仅处理纯字符串、字节与清单数据结构。
 */
import {CloudSyncError, isConditionalCloudVersion} from './cloudSync';

export const BROWSER_SYNC_MANIFEST_KEY = 'fluentreadSync:m';
export const BROWSER_SYNC_CHUNK_PREFIX = 'fluentreadSync:c:';
export const BROWSER_SYNC_MAX_ITEM_BYTES = 7_400;
export const BROWSER_SYNC_MAX_TOTAL_BYTES = 92_000;
export const BROWSER_SYNC_MAX_DECOMPRESSED_BYTES = 512 * 1024;
export const BROWSER_SYNC_MAX_CHUNKS = 32;

export type BrowserSyncCodecErrorCode = 'quota' | 'corrupt' | 'integrity' | 'tooLarge' | 'unsupported';

export class BrowserSyncCodecError extends CloudSyncError {
    constructor(readonly code: BrowserSyncCodecErrorCode, message?: string) {
        super(message ?? `Browser sync codec ${code}`);
    }
}

export type BrowserSyncEncoding = 'gzip+b64url' | 'raw+b64url';

export interface BrowserSyncManifest {
    version: 1;
    revision: string;
    modifiedTime: string;
    encoding: BrowserSyncEncoding;
    chunkCount: number;
    totalBytes: number;
    sha256: string;
}

export interface BrowserSyncEncodedPayload {
    manifest: BrowserSyncManifest;
    items: Record<string, string>;
    usedBytes: number;
    chunkCount: number;
}

export interface BrowserSyncQuotaEstimate {
    usedBytes: number;
    maxBytes: number;
    percent: number;
    chunkCount: number;
    fits: boolean;
}

export interface BrowserSyncEncodeOptions {
    revision: string;
    modifiedTime: string;
    compressionStream?: typeof CompressionStream | null;
    precomputedSha256?: string;
}

export interface BrowserSyncDecodeOptions {
    maxDecompressedBytes?: number;
    decompressionStream?: typeof DecompressionStream | null;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', {fatal: true});
const CHUNK_KEY_PATTERN = /^fluentreadSync:c:(0|[1-9]\d*)$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/u;

function toOwnedBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
        return bytes as Uint8Array<ArrayBuffer>;
    }
    const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
    copy.set(bytes);
    return copy;
}

export function browserSyncChunkKey(index: number): string {
    return `${BROWSER_SYNC_CHUNK_PREFIX}${index}`;
}

export function utf8ByteLength(value: string): number {
    let bytes = 0;
    const length = value.length;
    for (let index = 0; index < length; index += 1) {
        const code = value.charCodeAt(index);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff) {
            if (index + 1 < length) {
                const next = value.charCodeAt(index + 1);
                if (next >= 0xdc00 && next <= 0xdfff) {
                    bytes += 4;
                    index += 1;
                    continue;
                }
            }
            bytes += 3;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/** 按 Chrome/Firefox storage.sync 规则计算单项占用：key UTF-8 字节数 + JSON 序列化值字节数。 */
export function measureBrowserSyncItemBytes(key: string, value: unknown): number {
    const serialized = JSON.stringify(value);
    return utf8ByteLength(key) + utf8ByteLength(serialized ?? 'null');
}

export function encodeBytesToBase64Url(bytes: Uint8Array): string {
    let binary = '';
    const step = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += step) {
        const slice = bytes.subarray(offset, offset + step);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

export function decodeBase64UrlToBytes(encoded: string): Uint8Array {
    if (!BASE64URL_PATTERN.test(encoded) || encoded.length % 4 === 1) {
        throw new BrowserSyncCodecError('corrupt', '浏览器同步分片编码损坏。');
    }
    const base64 = encoded.replace(/-/gu, '+').replace(/_/gu, '/');
    const padLength = (4 - (base64.length % 4)) % 4;
    const binary = atob(base64 + '='.repeat(padLength));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const view = toOwnedBufferView(bytes);
    const digest = await crypto.subtle.digest('SHA-256', view);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function readStreamWithLimit(
    stream: ReadableStream<Uint8Array>,
    maxBytes: number,
    errorCode: BrowserSyncCodecErrorCode,
): Promise<Uint8Array> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let finished = false;
    try {
        while (true) {
            const part = await reader.read();
            if (part.done) {
                finished = true;
                break;
            }
            total += part.value.byteLength;
            if (total > maxBytes) {
                throw new BrowserSyncCodecError(errorCode, '浏览器同步数据超出安全大小上限。');
            }
            chunks.push(part.value);
        }
    } finally {
        if (finished) {
            reader.releaseLock();
        } else {
            try { void reader.cancel().catch(() => undefined); } catch { /* ignore */ }
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

async function compressPayloadBytes(
    bytes: Uint8Array,
    streamCtor: typeof CompressionStream | null | undefined,
): Promise<{bytes: Uint8Array; encoding: BrowserSyncEncoding}> {
    const Ctor = streamCtor === undefined
        ? (typeof CompressionStream === 'function' ? CompressionStream : null)
        : streamCtor;
    if (!Ctor) {
        return {bytes, encoding: 'raw+b64url'};
    }
    const stream = new Ctor('gzip');
    const writer = stream.writable.getWriter();
    const writePromise = writer.write(toOwnedBufferView(bytes)).then(() => writer.close()).catch(() => undefined);
    try {
        const compressed = await readStreamWithLimit(
            stream.readable as ReadableStream<Uint8Array>,
            BROWSER_SYNC_MAX_TOTAL_BYTES * 2,
            'quota',
        );
        await writePromise;
        return {bytes: compressed, encoding: 'gzip+b64url'};
    } catch (error) {
        await writePromise;
        throw error;
    }
}

async function decompressPayloadBytes(
    bytes: Uint8Array,
    encoding: BrowserSyncEncoding,
    maxBytes: number,
    streamCtor: typeof DecompressionStream | null | undefined,
): Promise<Uint8Array> {
    if (encoding === 'raw+b64url') {
        if (bytes.byteLength > maxBytes) {
            throw new BrowserSyncCodecError('tooLarge', '浏览器同步数据超出安全解压上限。');
        }
        return bytes;
    }
    const Ctor = streamCtor === undefined
        ? (typeof DecompressionStream === 'function' ? DecompressionStream : null)
        : streamCtor;
    if (!Ctor) {
        throw new BrowserSyncCodecError('unsupported', '当前运行环境不支持 gzip 解压，无法读取浏览器同步备份。');
    }
    const stream = new Ctor('gzip');
    const writer = stream.writable.getWriter();
    const writePromise = writer.write(toOwnedBufferView(bytes)).then(() => writer.close()).catch(() => undefined);
    try {
        const result = await readStreamWithLimit(
            stream.readable as ReadableStream<Uint8Array>,
            maxBytes,
            'tooLarge',
        );
        await writePromise;
        return result;
    } catch (error) {
        await writePromise;
        if (error instanceof BrowserSyncCodecError) throw error;
        throw new BrowserSyncCodecError('corrupt', '浏览器同步压缩数据损坏，无法解压。');
    }
}

export async function encodeBrowserSyncPayload(
    content: string,
    options: BrowserSyncEncodeOptions,
): Promise<BrowserSyncEncodedPayload> {
    if (!isConditionalCloudVersion(options.revision)) {
        throw new BrowserSyncCodecError('corrupt', '浏览器同步修订号无效。');
    }
    const rawBytes = textEncoder.encode(content);
    if (rawBytes.byteLength === 0) {
        throw new BrowserSyncCodecError('corrupt', '浏览器同步内容不能为空。');
    }
    const sha256 = options.precomputedSha256 && SHA256_PATTERN.test(options.precomputedSha256)
        ? options.precomputedSha256
        : await sha256Hex(rawBytes);
    const compressed = await compressPayloadBytes(rawBytes, options.compressionStream);
    const encoded = encodeBytesToBase64Url(compressed.bytes);

    const items: Record<string, string> = {};
    let chunkBytesTotal = 0;
    let chunkCount = 0;
    let offset = 0;

    while (offset < encoded.length) {
        if (chunkCount >= BROWSER_SYNC_MAX_CHUNKS) {
            throw new BrowserSyncCodecError('quota', '配置超出浏览器原生同步分片与配额上限（约 92 KB）。');
        }
        const key = browserSyncChunkKey(chunkCount);
        // base64url 仅包含安全 ASCII，JSON 序列化后仅增加首尾 2 个双引号字节。
        const maxChunkChars = BROWSER_SYNC_MAX_ITEM_BYTES - utf8ByteLength(key) - 2;
        const slice = encoded.slice(offset, offset + maxChunkChars);
        items[key] = slice;
        chunkBytesTotal += measureBrowserSyncItemBytes(key, slice);
        offset += slice.length;
        chunkCount += 1;
    }

    const baseManifest: BrowserSyncManifest = {
        version: 1,
        revision: options.revision,
        modifiedTime: options.modifiedTime,
        encoding: compressed.encoding,
        chunkCount,
        totalBytes: chunkBytesTotal,
        sha256,
    };

    // 两轮收敛计算精确 totalBytes（包含 manifest 本身）。
    let manifestJson = JSON.stringify(baseManifest);
    let totalBytes = chunkBytesTotal + measureBrowserSyncItemBytes(BROWSER_SYNC_MANIFEST_KEY, manifestJson);
    let manifest: BrowserSyncManifest = {...baseManifest, totalBytes};
    manifestJson = JSON.stringify(manifest);
    const finalTotalBytes = chunkBytesTotal + measureBrowserSyncItemBytes(BROWSER_SYNC_MANIFEST_KEY, manifestJson);
    if (finalTotalBytes !== totalBytes) {
        totalBytes = finalTotalBytes;
        manifest = {...baseManifest, totalBytes};
        manifestJson = JSON.stringify(manifest);
    }

    const manifestItemBytes = measureBrowserSyncItemBytes(BROWSER_SYNC_MANIFEST_KEY, manifestJson);
    if (manifestItemBytes > BROWSER_SYNC_MAX_ITEM_BYTES || totalBytes > BROWSER_SYNC_MAX_TOTAL_BYTES) {
        throw new BrowserSyncCodecError('quota', '配置超出浏览器原生同步配额上限（约 92 KB），请精简配置或改用其他云同步后端。');
    }

    items[BROWSER_SYNC_MANIFEST_KEY] = manifestJson;
    return {
        manifest,
        items,
        usedBytes: totalBytes,
        chunkCount,
    };
}

export function parseBrowserSyncManifest(raw: unknown): BrowserSyncManifest | null {
    if (raw === undefined || raw === null) return null;
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new BrowserSyncCodecError('corrupt', '浏览器同步清单 JSON 损坏。');
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BrowserSyncCodecError('corrupt', '浏览器同步清单结构无效。');
    }
    const candidate = parsed as Partial<BrowserSyncManifest>;
    if (
        candidate.version !== 1
        || !isConditionalCloudVersion(candidate.revision)
        || typeof candidate.modifiedTime !== 'string'
        || (candidate.encoding !== 'gzip+b64url' && candidate.encoding !== 'raw+b64url')
        || typeof candidate.chunkCount !== 'number'
        || !Number.isInteger(candidate.chunkCount)
        || candidate.chunkCount < 1
        || candidate.chunkCount > BROWSER_SYNC_MAX_CHUNKS
        || typeof candidate.totalBytes !== 'number'
        || !Number.isInteger(candidate.totalBytes)
        || candidate.totalBytes < 1
        || candidate.totalBytes > BROWSER_SYNC_MAX_TOTAL_BYTES
        || typeof candidate.sha256 !== 'string'
        || !SHA256_PATTERN.test(candidate.sha256)
    ) {
        throw new BrowserSyncCodecError('corrupt', '浏览器同步清单字段校验失败。');
    }
    return {
        version: 1,
        revision: candidate.revision,
        modifiedTime: candidate.modifiedTime,
        encoding: candidate.encoding,
        chunkCount: candidate.chunkCount,
        totalBytes: candidate.totalBytes,
        sha256: candidate.sha256,
    };
}

export async function decodeBrowserSyncPayload(
    items: Record<string, unknown>,
    options: BrowserSyncDecodeOptions = {},
): Promise<{manifest: BrowserSyncManifest; content: string} | null> {
    if (!items || typeof items !== 'object' || Array.isArray(items)) return null;
    const manifest = parseBrowserSyncManifest(
        Object.hasOwn(items, BROWSER_SYNC_MANIFEST_KEY) ? items[BROWSER_SYNC_MANIFEST_KEY] : undefined,
    );
    if (!manifest) return null;

    let combined = '';
    for (let index = 0; index < manifest.chunkCount; index += 1) {
        const chunkKey = browserSyncChunkKey(index);
        const chunk = Object.hasOwn(items, chunkKey) ? items[chunkKey] : undefined;
        if (typeof chunk !== 'string') {
            throw new BrowserSyncCodecError('corrupt', '浏览器同步分片缺失或已损坏。');
        }
        combined += chunk;
    }

    const compressedBytes = decodeBase64UrlToBytes(combined);
    const maxBytes = options.maxDecompressedBytes ?? BROWSER_SYNC_MAX_DECOMPRESSED_BYTES;
    const rawBytes = await decompressPayloadBytes(
        compressedBytes,
        manifest.encoding,
        maxBytes,
        options.decompressionStream,
    );
    const actualSha256 = await sha256Hex(rawBytes);
    if (actualSha256 !== manifest.sha256) {
        throw new BrowserSyncCodecError('integrity', '浏览器同步备份完整性校验失败（SHA-256 不匹配）。');
    }
    let content: string;
    try {
        content = textDecoder.decode(rawBytes);
    } catch {
        throw new BrowserSyncCodecError('corrupt', '浏览器同步备份 UTF-8 解码失败。');
    }
    return {manifest, content};
}

export function collectStaleBrowserSyncChunkKeys(existingKeys: readonly string[], keepChunkCount: number): string[] {
    const stale: string[] = [];
    for (const key of existingKeys) {
        const match = CHUNK_KEY_PATTERN.exec(key);
        if (!match) continue;
        const index = Number(match[1]);
        if (index >= keepChunkCount) stale.push(key);
    }
    return stale.sort();
}

export function collectAllBrowserSyncKeys(existingKeys: readonly string[]): string[] {
    const owned: string[] = [];
    for (const key of existingKeys) {
        if (key === BROWSER_SYNC_MANIFEST_KEY || CHUNK_KEY_PATTERN.test(key)) {
            owned.push(key);
        }
    }
    return owned.sort();
}

export function estimateBrowserSyncQuota(items: Record<string, unknown> | null | undefined): BrowserSyncQuotaEstimate {
    let usedBytes = 0;
    let chunkCount = 0;
    if (items && typeof items === 'object') {
        for (const [key, value] of Object.entries(items)) {
            if (key === BROWSER_SYNC_MANIFEST_KEY) {
                usedBytes += measureBrowserSyncItemBytes(key, value);
            } else if (CHUNK_KEY_PATTERN.test(key)) {
                usedBytes += measureBrowserSyncItemBytes(key, value);
                chunkCount += 1;
            }
        }
    }
    const percent = usedBytes === 0
        ? 0
        : Math.min(100, Math.round((usedBytes / BROWSER_SYNC_MAX_TOTAL_BYTES) * 1000) / 10);
    return {
        usedBytes,
        maxBytes: BROWSER_SYNC_MAX_TOTAL_BYTES,
        percent,
        chunkCount,
        fits: usedBytes <= BROWSER_SYNC_MAX_TOTAL_BYTES,
    };
}
