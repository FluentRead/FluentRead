/**
 * @file src/features/video-subtitle/content/trackCacheHydration.ts
 * 文件职责：在视频字幕轨道加载、回访或配置变更时，通过单次批量后台查询预热 L1 内存译文缓存。
 * 主要内容：将轨道字幕去重并规范化为最多 2,048 条一组的 chunk 调用 bulkLookupVideoTranslationCache，复用与 broker 相同的服务、模型、语言对、原生合批偏好、上下文与术语库请求字段；在 userscript 构建或 useCache 关闭时直接跳过，提供 createVideoTrackCacheHydrator 管理 AbortController 与上下文版本，切轨、清库或卸载时丢弃迟到响应，并在非取消异常时输出告警而不吞错。
 * 模块边界：只编排批量缓存预查与注入的 hydrate 回调，不直接访问播放器 DOM、不创建全局消息监听，也不修改翻译请求排队或 LRU 淘汰策略。
 */
import {getFeatureModelById} from '@/src/core/config/featureServices';
import type {Config} from '@/src/core/config/model';
import {isNativeTranslationBatchEnabled} from '@/src/core/config/nativeBatch';
import {resolveTranslationLanguages} from '@/src/core/translation/languages';
import {bulkLookupVideoTranslationCache, type VideoTranslationCacheBulkLookupRequest} from '@/src/services/translation/cacheManagement';
import {normalizeVideoCaptionText} from './subtitleLogic';
import {VIDEO_TRANSLATION_CACHE_MAX_ENTRIES} from './translationCache';
import type {VideoSubtitleCue} from './youtubeSubtitleData';

export const VIDEO_TRACK_HYDRATION_CHUNK_SIZE = 2_048;

export interface VideoTrackCacheHydrationOptions {
    readonly cues: readonly VideoSubtitleCue[];
    readonly config: Config;
    readonly sourceLanguage?: string;
    readonly signal: AbortSignal;
    readonly isCurrent: () => boolean;
    readonly hydrate: (entries: ReadonlyArray<readonly [string, string]>) => number;
    readonly getCacheSize?: () => number;
    readonly onHydrated?: (added: number) => void;
    readonly lookup?: typeof bulkLookupVideoTranslationCache;
    readonly title?: string;
    readonly isUserscript?: boolean;
}

export interface VideoTrackCacheHydratorPorts {
    readonly getConfig: () => Config;
    readonly getSourceLanguage: () => string | undefined;
    readonly isActive: () => boolean;
    readonly getTrackContext: () => string;
    readonly hydrate: (entries: ReadonlyArray<readonly [string, string]>) => number;
    readonly getCacheSize?: () => number;
    readonly onHydrated?: (added: number) => void;
    readonly lookup?: typeof bulkLookupVideoTranslationCache;
    readonly isUserscript?: boolean;
}

export interface VideoTrackCacheHydrator {
    hydrate(cues: readonly VideoSubtitleCue[]): void;
    cancel(): void;
}

function collectUniqueOrigins(cues: readonly VideoSubtitleCue[]): string[] {
    const unique = new Set<string>();
    for (const cue of cues) {
        const key = normalizeVideoCaptionText(cue.text);
        if (key) unique.add(key);
    }
    return [...unique];
}

function buildLookupRequestBase(
    currentConfig: Config,
    sourceLanguage: string | undefined,
    title: string,
): Omit<VideoTranslationCacheBulkLookupRequest, 'origins'> {
    const service = currentConfig.videoService || currentConfig.service;
    const model = getFeatureModelById(currentConfig, 'video', service);
    const languages = resolveTranslationLanguages(
        sourceLanguage ? {sourceLanguage} : undefined,
        {sourceLanguage: currentConfig.from, targetLanguage: currentConfig.to},
    );
    return {
        serviceOverride: service,
        modelOverride: model,
        sourceLanguage: languages.sourceLanguage,
        targetLanguage: languages.targetLanguage,
        enableNativeBatch: isNativeTranslationBatchEnabled(service, currentConfig.nativeBatchTranslationEnabled),
        context: `视频字幕：${title}`,
        glossaryIds: currentConfig.videoGlossaryIds,
    };
}

/** 按 2,048 条分片批量预查当前轨道的持久缓存命中并写入 L1 RAM；非扩展构建或关闭缓存时立即跳过。 */
export async function hydrateVideoTrackTranslationCache(options: VideoTrackCacheHydrationOptions): Promise<number> {
    const isUserscript = options.isUserscript ?? import.meta.env.BROWSER === 'userscript';
    if (isUserscript || options.config.useCache === false || options.signal.aborted || !options.isCurrent()) return 0;
    const origins = collectUniqueOrigins(options.cues);
    if (origins.length === 0) return 0;

    const lookup = options.lookup ?? bulkLookupVideoTranslationCache;
    const title = options.title ?? (typeof document === 'undefined' ? '' : document.title);
    const requestBase = buildLookupRequestBase(options.config, options.sourceLanguage, title);
    let totalAdded = 0;

    for (let offset = 0; offset < origins.length; offset += VIDEO_TRACK_HYDRATION_CHUNK_SIZE) {
        if (options.signal.aborted || !options.isCurrent()) break;
        if (options.getCacheSize && options.getCacheSize() >= VIDEO_TRANSLATION_CACHE_MAX_ENTRIES) break;
        const chunk = origins.slice(offset, offset + VIDEO_TRACK_HYDRATION_CHUNK_SIZE);
        let translations: Array<string | null>;
        try {
            translations = await lookup({...requestBase, origins: chunk}, {signal: options.signal});
        } catch (error) {
            if (options.signal.aborted || !options.isCurrent() || (error as {name?: string} | null)?.name === 'AbortError') {
                return totalAdded;
            }
            console.warn('[FluentRead] 视频字幕缓存预热失败', error);
            return totalAdded;
        }
        if (options.signal.aborted || !options.isCurrent()) break;
        const pairs: Array<readonly [string, string]> = [];
        for (let index = 0; index < chunk.length; index += 1) {
            const value = translations[index];
            if (typeof value === 'string' && value.trim().length > 0) pairs.push([chunk[index]!, value]);
        }
        if (pairs.length > 0) {
            const added = options.hydrate(pairs);
            totalAdded += added;
            if (added > 0) options.onHydrated?.(added);
        }
    }
    return totalAdded;
}

/** 管理单条视频轨道预热请求的取消信号与上下文版本，防止切轨或卸载后写回过期译文。 */
export function createVideoTrackCacheHydrator(ports: VideoTrackCacheHydratorPorts): VideoTrackCacheHydrator {
    let version = 0;
    let activeAbort: AbortController | undefined;

    const cancel = (): void => {
        version += 1;
        activeAbort?.abort();
        activeAbort = undefined;
    };

    const hydrate = (cues: readonly VideoSubtitleCue[]): void => {
        cancel();
        const isUserscript = ports.isUserscript ?? import.meta.env.BROWSER === 'userscript';
        if (isUserscript || !ports.isActive() || cues.length === 0) return;
        const currentConfig = ports.getConfig();
        if (currentConfig.useCache === false) return;

        const requestVersion = version;
        const requestContext = ports.getTrackContext();
        const controller = new AbortController();
        activeAbort = controller;
        const isCurrent = () => requestVersion === version && ports.isActive() && ports.getTrackContext() === requestContext;

        void hydrateVideoTrackTranslationCache({
            cues,
            config: currentConfig,
            sourceLanguage: ports.getSourceLanguage(),
            signal: controller.signal,
            isCurrent,
            hydrate: ports.hydrate,
            getCacheSize: ports.getCacheSize,
            onHydrated: ports.onHydrated,
            lookup: ports.lookup,
            isUserscript,
        }).finally(() => {
            if (activeAbort === controller) activeAbort = undefined;
        });
    };

    return {hydrate, cancel};
}
