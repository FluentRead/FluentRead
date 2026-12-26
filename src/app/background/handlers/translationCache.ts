/**
 * @file src/app/background/handlers/translationCache.ts
 * 文件职责：把翻译缓存用量统计与清空封装为类型化后台消息处理器，为设置、popup 和旧 content 消息提供一致响应。
 * 主要内容：声明统计、clearTranslationCache 请求与清理完成广播，严格等待底层清理后给网页失效通知一秒宽限，区分后台已清空与部分页面通知尚未确认，并兼容原逐标签适配器。
 * 模块边界：本文件不直接访问 IndexedDB、内存缓存或页面 localStorage，也不决定清理代次；缓存一致性和旧写入排空由 translation cache 服务负责。
 */
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import type {TranslationCacheStats} from '@/src/services/translation/cache';

export const CLEAR_TRANSLATION_CACHE_MESSAGE = 'clearTranslationCache' as const;
export const TRANSLATION_CACHE_CLEARED_MESSAGE = 'translationCacheCleared' as const;
export const GET_TRANSLATION_CACHE_STATS_MESSAGE = 'getTranslationCacheStats' as const;
export const BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE = 'bulkLookupTranslationCache' as const;
export const BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE = 'bulkLookupVideoTranslationCache' as const;
export const TRANSLATION_CACHE_BULK_LOOKUP_MAX_ORIGINS = 2048;
const INVALIDATION_GRACE_MS = 1_000;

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

export interface BulkLookupTranslationCacheMessage {
    type: typeof BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE;
    request: TranslationCacheBulkLookupRequest;
}

export interface BulkLookupVideoTranslationCacheMessage {
    type: typeof BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE;
    request: VideoTranslationCacheBulkLookupRequest;
}

export type BulkLookupTranslationCacheResponse =
    | {success: true; translations: Array<string | null>}
    | {success: false; error: string};

export interface TranslationCacheContext {
    sender?: {
        id?: string;
        url?: string;
        tab?: {id?: number};
    };
}

export interface TranslationCacheSenderGuards {
    readonly isStatsSender?: (sender: TranslationCacheContext['sender']) => boolean;
    readonly isClearSender?: (sender: TranslationCacheContext['sender']) => boolean;
    readonly isBulkLookupSender?: (sender: TranslationCacheContext['sender']) => boolean;
    readonly isVideoBulkLookupSender?: (sender: TranslationCacheContext['sender']) => boolean;
}

/** 构造生产环境的缓存消息发送者守卫：统计与非视频批量预查仅限扩展自身页面；视频批量预查与清理允许扩展页及同扩展已挂载网页标签。 */
export function createTranslationCacheSenderGuards(
    runtimeId: string,
    extensionOrigin: string,
): Required<TranslationCacheSenderGuards> {
    const isExtensionSender = (sender: TranslationCacheContext['sender']): boolean =>
        Boolean(sender && sender.id === runtimeId && typeof sender.url === 'string' && sender.url.startsWith(extensionOrigin));
    const isExtensionOrContentTabSender = (sender: TranslationCacheContext['sender']): boolean =>
        isExtensionSender(sender) || Boolean(
            sender
            && sender.id === runtimeId
            && typeof sender.url === 'string'
            && /^(?:https?|file):/iu.test(sender.url)
            && Number.isInteger(sender.tab?.id)
            && (sender.tab!.id as number) >= 0,
        );
    return {
        isStatsSender: isExtensionSender,
        isBulkLookupSender: isExtensionSender,
        isVideoBulkLookupSender: isExtensionOrContentTabSender,
        isClearSender: isExtensionOrContentTabSender,
    };
}

function isValidOriginsList(origins: unknown): origins is readonly string[] {
    return Array.isArray(origins)
        && origins.length <= TRANSLATION_CACHE_BULK_LOOKUP_MAX_ORIGINS
        && origins.every(item => typeof item === 'string');
}

function isOptionalString(value: unknown): value is string | undefined {
    return value === undefined || typeof value === 'string';
}

function sanitizeVideoBulkLookupRequest(request: unknown): VideoTranslationCacheBulkLookupRequest | null {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
    const raw = request as Record<string, unknown>;
    if (!isValidOriginsList(raw.origins)) return null;
    if (
        raw.documentBatch !== undefined
        || raw.pageContext !== undefined
        || raw.pageContextId !== undefined
        || raw.discourseContext !== undefined
        || raw.subtitleContext !== undefined
        || raw.aiMultiSegment !== undefined
        || (raw.glossaryContext !== undefined && raw.glossaryContext !== 'video')
        || !isOptionalString(raw.serviceOverride)
        || !isOptionalString(raw.sourceLanguage)
        || !isOptionalString(raw.targetLanguage)
        || !isOptionalString(raw.modelOverride)
        || !isOptionalString(raw.context)
        || (raw.enableNativeBatch !== undefined && typeof raw.enableNativeBatch !== 'boolean')
        || (raw.glossaryIds !== undefined && raw.glossaryIds !== null
            && (!Array.isArray(raw.glossaryIds) || raw.glossaryIds.some(id => typeof id !== 'string')))
    ) {
        return null;
    }
    return {
        origins: raw.origins,
        ...(raw.serviceOverride !== undefined ? {serviceOverride: raw.serviceOverride} : {}),
        ...(raw.sourceLanguage !== undefined ? {sourceLanguage: raw.sourceLanguage} : {}),
        ...(raw.targetLanguage !== undefined ? {targetLanguage: raw.targetLanguage} : {}),
        ...(raw.modelOverride !== undefined ? {modelOverride: raw.modelOverride} : {}),
        ...(raw.enableNativeBatch !== undefined ? {enableNativeBatch: raw.enableNativeBatch} : {}),
        ...(raw.context !== undefined ? {context: raw.context} : {}),
        ...(raw.glossaryIds !== undefined ? {glossaryIds: raw.glossaryIds as readonly string[] | null} : {}),
    };
}

/** 统计由后台缓存所有者读取，不暴露任何缓存键、译文或用户凭据。 */
export function createTranslationCacheStatsHandler(
    getStats: () => Promise<TranslationCacheStats>,
    isStatsSender?: (sender: TranslationCacheContext['sender']) => boolean,
): BackgroundMessageHandler<TranslationCacheContext | undefined, {type: typeof GET_TRANSLATION_CACHE_STATS_MESSAGE}> {
    return {
        type: GET_TRANSLATION_CACHE_STATS_MESSAGE,
        async handle(_message, context) {
            if (isStatsSender && !isStatsSender(context?.sender)) {
                return {success: false, error: '当前上下文无权读取翻译缓存统计'};
            }
            return {success: true, stats: await getStats()};
        },
    };
}

/** 为文档翻译等扩展页面提供单次批量缓存预查，未命中位置返回 null。 */
export function createTranslationCacheBulkLookupHandler(
    bulkLookup: (request: TranslationCacheBulkLookupRequest) => Promise<Array<string | null>>,
    isBulkLookupSender?: (sender: TranslationCacheContext['sender']) => boolean,
): BackgroundMessageHandler<TranslationCacheContext | undefined, BulkLookupTranslationCacheMessage, BulkLookupTranslationCacheResponse> {
    return {
        type: BULK_LOOKUP_TRANSLATION_CACHE_MESSAGE,
        async handle(message, context) {
            if (isBulkLookupSender && !isBulkLookupSender(context?.sender)) {
                return {success: false, error: '当前上下文无权批量读取翻译缓存'};
            }
            const request = message.request;
            if (!request || typeof request !== 'object' || !isValidOriginsList(request.origins)) {
                return {success: false, error: '批量缓存查询参数无效'};
            }
            if (request.origins.length === 0) return {success: true, translations: []};
            return {success: true, translations: await bulkLookup(request)};
        },
    };
}

/** 为视频字幕内容脚本与扩展页面提供受限视频规范缓存批量预查，严格禁止非 video 字段。 */
export function createVideoTranslationCacheBulkLookupHandler(
    bulkLookupVideo: (request: VideoTranslationCacheBulkLookupRequest) => Promise<Array<string | null>>,
    isVideoBulkLookupSender?: (sender: TranslationCacheContext['sender']) => boolean,
): BackgroundMessageHandler<TranslationCacheContext | undefined, BulkLookupVideoTranslationCacheMessage, BulkLookupTranslationCacheResponse> {
    return {
        type: BULK_LOOKUP_VIDEO_TRANSLATION_CACHE_MESSAGE,
        async handle(message, context) {
            if (isVideoBulkLookupSender && !isVideoBulkLookupSender(context?.sender)) {
                return {success: false, error: '当前上下文无权批量读取视频翻译缓存'};
            }
            const sanitized = sanitizeVideoBulkLookupRequest(message.request);
            if (!sanitized) {
                return {success: false, error: '批量缓存查询参数无效'};
            }
            if (sanitized.origins.length === 0) return {success: true, translations: []};
            return {success: true, translations: await bulkLookupVideo(sanitized)};
        },
    };
}

/** 将设置用量查询、已有清空协议与可选批量预查注册为同一组缓存能力。 */
export function createTranslationCacheHandlers(
    clear: () => Promise<void>,
    getStats: () => Promise<TranslationCacheStats>,
    broadcast: () => Promise<void | boolean>,
    guards?: TranslationCacheSenderGuards,
    bulkLookup?: (request: TranslationCacheBulkLookupRequest) => Promise<Array<string | null>>,
    bulkLookupVideo?: (request: VideoTranslationCacheBulkLookupRequest) => Promise<Array<string | null>>,
): Array<BackgroundMessageHandler<TranslationCacheContext | undefined>> {
    const handlers: Array<BackgroundMessageHandler<TranslationCacheContext | undefined>> = [
        createTranslationCacheHandler(clear, broadcast, guards?.isClearSender),
        createTranslationCacheStatsHandler(getStats, guards?.isStatsSender),
    ];
    if (bulkLookup) {
        handlers.push(createTranslationCacheBulkLookupHandler(bulkLookup, guards?.isBulkLookupSender ?? guards?.isStatsSender));
    }
    if (bulkLookupVideo) {
        handlers.push(createVideoTranslationCacheBulkLookupHandler(bulkLookupVideo, guards?.isVideoBulkLookupSender ?? guards?.isClearSender));
    }
    return handlers;
}

export interface ClearTranslationCacheMessage {
    type: typeof CLEAR_TRANSLATION_CACHE_MESSAGE;
}
export type ClearTranslationCacheResponse =
    | {success: true; invalidationPending?: true}
    | {success: false; error: string};

export interface TranslationCacheInvalidationBroadcastAdapter {
    broadcastTabMessage?(message: {type: typeof TRANSLATION_CACHE_CLEARED_MESSAGE}): Promise<void>;
    queryTabs(): Promise<Array<{id?: number}>>;
    sendTabMessage(tabId: number, message: {type: typeof TRANSLATION_CACHE_CLEARED_MESSAGE}): Promise<unknown>;
    warn(message: string, error: unknown): void;
}

/** 逐标签页通知 content；受限页面或已关闭 tab 不回滚已完成的缓存清理。 */
export function createTranslationCacheInvalidationBroadcaster(
    adapter: TranslationCacheInvalidationBroadcastAdapter,
): () => Promise<void | boolean> {
    return async () => {
        try {
            if (adapter.broadcastTabMessage) {
                await adapter.broadcastTabMessage({type: TRANSLATION_CACHE_CLEARED_MESSAGE});
                return;
            }
            const tabs = await adapter.queryTabs();
            await Promise.allSettled(tabs
                .filter((tab): tab is {id: number} => typeof tab.id === 'number')
                .map((tab) => adapter.sendTabMessage(tab.id, {type: TRANSLATION_CACHE_CLEARED_MESSAGE})));
        } catch (error) {
            adapter.warn('[FluentRead] 翻译缓存清理完成广播失败', error);
            return true;
        }
    };
}

/** 创建翻译缓存清理 handler；具体缓存实现由 composition root 注入。 */
export function createTranslationCacheHandler(
    clearTranslationCache: () => Promise<void>,
    broadcastInvalidation: () => Promise<void | boolean>,
    isClearSender?: (sender: TranslationCacheContext['sender']) => boolean,
): BackgroundMessageHandler<TranslationCacheContext | undefined, ClearTranslationCacheMessage, ClearTranslationCacheResponse> {
    return {
        type: CLEAR_TRANSLATION_CACHE_MESSAGE,
        async handle(_message, context) {
            if (isClearSender && !isClearSender(context?.sender)) {
                return {success: false, error: '当前上下文无权清理翻译缓存'};
            }
            // 步骤 1：同时清理持久译文缓存和 broker 的页面摘要缓存。
            await clearTranslationCache();
            // 步骤 2：底层成功后再失效 content 会话缓存，清理失败时保留当前会话。
            // 挂起页面不应拖住管理界面；这里只限制回复等待，原广播继续投递，
            // Promise.race 也会观察它的迟到拒绝。注入端口在宽限内拒绝仍交给 router。
            let timer: ReturnType<typeof setTimeout>;
            const timeout = new Promise<true>(resolve => {
                timer = setTimeout(() => resolve(true), INVALIDATION_GRACE_MS);
            });
            try {
                const pending = await Promise.race([broadcastInvalidation(), timeout]);
                return pending === true ? {success: true, invalidationPending: true} : {success: true};
            } finally {
                clearTimeout(timer!);
            }
        },
    };
}
