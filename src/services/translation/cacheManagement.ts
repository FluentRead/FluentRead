/**
 * @file src/services/translation/cacheManagement.ts
 * 文件职责：提供设置页管理翻译缓存的消息客户端，只读取后台统计快照或请求清空缓存。
 * 主要内容：复用带离页取消与整体预算的消息等待，检查明确成功响应、页面失效同步状态和非负安全整数统计，区分清库未确认及已清库但页面仍同步；按已有平均大小或明确假设估算可容纳结果与页面数量。
 * 模块边界：本模块不访问 IndexedDB、不调整淘汰策略也不写配置；后台拥有缓存数据，配置上限仍通过配置服务保存。
 */
import browser from 'webextension-polyfill';
import {
    CACHE_REQUEST_TIMEOUT_MS,
    sendTranslationCacheRequest,
    TranslationCacheRequestTimeoutError,
    type CacheRequestOptions,
    type TranslationCacheClearResult,
    type TranslationCacheRequestType,
} from './cacheRequest';

export interface TranslationCacheStats {
    bytes: number;
    entries: number;
    maxBytes: number;
    maxEntries: number;
}

export interface TranslationCacheBulkLookupRequest {
    readonly origins: readonly string[];
    readonly serviceOverride?: string;
    readonly sourceLanguage?: string;
    readonly targetLanguage?: string;
    readonly modelOverride?: string;
    readonly enableAIContext?: boolean;
    readonly enableNativeBatch?: boolean;
    readonly context?: string;
    readonly pageContext?: string;
    readonly subtitleContext?: string;
    readonly glossaryIds?: readonly string[];
    readonly aiMultiSegment?: boolean;
    readonly documentBatch?: boolean;
}

export interface VideoTranslationCacheBulkLookupRequest {
    readonly origins: readonly string[];
    readonly serviceOverride?: string;
    readonly sourceLanguage?: string;
    readonly targetLanguage?: string;
    readonly modelOverride?: string;
    readonly enableNativeBatch?: boolean;
    readonly context?: string;
    readonly glossaryIds?: readonly string[] | null;
}

const BULK_LOOKUP_MESSAGE_TYPE = 'bulkLookupTranslationCache' as const;
const BULK_LOOKUP_VIDEO_MESSAGE_TYPE = 'bulkLookupVideoTranslationCache' as const;
const BULK_LOOKUP_MAX_ORIGINS = 2048;

type BulkLookupMessageType = typeof BULK_LOOKUP_MESSAGE_TYPE | typeof BULK_LOOKUP_VIDEO_MESSAGE_TYPE;

/** 页数只是按每页 50 条结果折算；缓存不是页面快照，空缓存按每条 1 KiB 作参考。 */
export function estimateTranslationCacheCapacity(
    stats: TranslationCacheStats | null,
    limits: Pick<TranslationCacheStats, 'maxBytes' | 'maxEntries'>,
): {entries: number; pages: number; basedOnUsage: boolean} {
    const basedOnUsage = Boolean(stats && stats.entries > 0 && stats.bytes > 0);
    const averageBytes = basedOnUsage ? stats!.bytes / stats!.entries : 1024;
    const entries = Math.min(limits.maxEntries, Math.floor(limits.maxBytes / averageBytes));
    return {entries, pages: entries / 50, basedOnUsage};
}

function sendCacheRequest(type: TranslationCacheRequestType, options: CacheRequestOptions): Promise<unknown> {
    return sendTranslationCacheRequest(message => browser.runtime.sendMessage(message), type, options);
}

function requireSuccess(response: unknown): Record<string, unknown> {
    if (!response || typeof response !== 'object' || (response as {success?: unknown}).success !== true) {
        throw new Error('缓存管理请求失败');
    }
    return response as Record<string, unknown>;
}

/** 读取已成功获取的后台快照；未知状态与存储错误不能伪装成空缓存。 */
export async function getTranslationCacheStats(options: CacheRequestOptions = {}): Promise<TranslationCacheStats> {
    const {stats} = requireSuccess(await sendCacheRequest('getTranslationCacheStats', options));
    if (!stats || typeof stats !== 'object') throw new Error('缓存统计响应无效');
    const {bytes, entries, maxBytes, maxEntries} = stats as TranslationCacheStats;
    if (![bytes, entries, maxBytes, maxEntries].every(value => Number.isSafeInteger(value) && value >= 0)
        || maxBytes === 0 || maxEntries === 0) {
        throw new Error('缓存统计响应无效');
    }
    return {bytes, entries, maxBytes, maxEntries};
}

/** 只在后台实际清空完成后成功返回；页面失效通知尚未结束时由界面单独提示。 */
export async function clearManagedTranslationCache(options: CacheRequestOptions = {}): Promise<TranslationCacheClearResult> {
    const response = requireSuccess(await sendCacheRequest('clearTranslationCache', options));
    if (response.invalidationPending !== undefined && typeof response.invalidationPending !== 'boolean') {
        throw new Error('缓存管理请求失败');
    }
    return {invalidationPending: response.invalidationPending === true};
}

async function sendBulkLookupChunk<TRequest extends {readonly origins: readonly string[]}>(
    type: BulkLookupMessageType,
    request: TRequest,
    {signal, deadline}: CacheRequestOptions,
): Promise<Array<string | null>> {
    const remaining = deadline === undefined ? CACHE_REQUEST_TIMEOUT_MS
        : Math.min(CACHE_REQUEST_TIMEOUT_MS, deadline - performance.now());
    if (signal?.aborted) throw new DOMException('缓存管理等待已取消', 'AbortError');
    if (!(remaining > 0)) throw new TranslationCacheRequestTimeoutError();
    let timer!: ReturnType<typeof setTimeout>;
    let cancel!: () => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(new DOMException('缓存管理等待已取消', 'AbortError'));
        signal?.addEventListener('abort', cancel, {once: true});
        timer = setTimeout(() => reject(new TranslationCacheRequestTimeoutError()), remaining);
    });
    let raw: unknown;
    try {
        const response = new Promise<unknown>(resolve => resolve(browser.runtime.sendMessage({
            type,
            request,
        })));
        raw = await Promise.race([response, interrupted]);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
    const {translations} = requireSuccess(raw);
    if (!Array.isArray(translations)
        || translations.length !== request.origins.length
        || translations.some(item => item !== null && typeof item !== 'string')) {
        throw new Error('批量缓存查询响应无效');
    }
    return translations as Array<string | null>;
}

async function runChunkedBulkLookup<TRequest extends {readonly origins: readonly string[]}>(
    type: BulkLookupMessageType,
    request: TRequest,
    options: CacheRequestOptions = {},
): Promise<Array<string | null>> {
    if (options.signal?.aborted) throw new DOMException('缓存管理等待已取消', 'AbortError');
    if (request.origins.length === 0) return [];
    if (request.origins.length <= BULK_LOOKUP_MAX_ORIGINS) {
        return sendBulkLookupChunk(type, request, options);
    }
    const results: Array<string | null> = [];
    for (let offset = 0; offset < request.origins.length; offset += BULK_LOOKUP_MAX_ORIGINS) {
        const chunk = await sendBulkLookupChunk(
            type,
            {...request, origins: request.origins.slice(offset, offset + BULK_LOOKUP_MAX_ORIGINS)},
            options,
        );
        results.push(...chunk);
    }
    return results;
}

/** 批量预查后台翻译缓存；按 2048 条分片发送，返回与 origins 顺序一致的命中译文（未命中为 null）。 */
export function bulkLookupTranslationCache(
    request: TranslationCacheBulkLookupRequest,
    options: CacheRequestOptions = {},
): Promise<Array<string | null>> {
    return runChunkedBulkLookup(BULK_LOOKUP_MESSAGE_TYPE, request, options);
}

/** 批量预查视频字幕规范缓存；按 2048 条分片发送，后台强制锁定 video 语境。 */
export function bulkLookupVideoTranslationCache(
    request: VideoTranslationCacheBulkLookupRequest,
    options: CacheRequestOptions = {},
): Promise<Array<string | null>> {
    return runChunkedBulkLookup(BULK_LOOKUP_VIDEO_MESSAGE_TYPE, request, options);
}
