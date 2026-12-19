/**
 * @file src/features/image-translation/content/runtimeCache.ts
 * 文件职责：管理网页图片与漫画页面的快速位图缓存、有界压缩轻量缓存及附近页异步预合成队列。
 * 主要内容：导出 clearWarmTasks、clearMangaCache、forgetLightResult、lightResult、releaseSurface、saveLightResult、deleteCachedResult、pruneDisconnectedCacheEntries、trimFastCache、cacheResult、warmMangaPage 与 prepareMangaCachedImages。
 * 模块边界：操作 runtimeStore 缓存集合与合成器；状态创建、显示和按钮反馈经 runtimeStore.hooks 执行。
 */
import {config} from '@/src/services/config/store';
import {releaseTranslatedSurfaceResources} from './imageMemoryCache';
import {imageLoadTracker} from './imageLoads';
import {mangaCachePixelBudget, normalizeMangaCachePages} from '@/src/core/config/manga';
import type {MangaCompressedPage} from '../mangaPatchResult';
import {composeMangaPage} from './mangaCompositor';
import {
    configurationIdentity,
    imageTranslationAllowed,
    MAX_CACHED_IMAGES,
    MAX_CACHED_PIXELS,
    runtimeStore,
    sourceIdentity,
    surfacePixels,
    type ImageTranslationState,
} from './runtimeState';
import {detachLocalBitmapHost} from './runtimeOverlay';

export function clearWarmTasks(): void {
    runtimeStore.warming.forEach((task) => task.controller.abort());
    runtimeStore.warming.clear();
}

export function deleteCachedResult(image: HTMLImageElement): void {
    const cached = runtimeStore.resultCache.get(image);
    if (!cached) return;
    image.removeEventListener('load', cached.invalidate);
    runtimeStore.resultCache.delete(image);
    const surface = cached.translatedImage;
    releaseTranslatedSurfaceResources(surface, {
        stillReferenced: Array.from(runtimeStore.activeStates).some((state) => state.translatedImage === surface),
    });
}

export function clearMangaCache(): void {
    clearWarmTasks();
    runtimeStore.mangaSameLanguageNotifiedTarget = null;
    runtimeStore.lightCache.clear();
    runtimeStore.lightKeys = new WeakMap();
    Array.from(runtimeStore.resultCache.keys()).forEach(deleteCachedResult);
    runtimeStore.mangaCanvas?.resetCache();
    runtimeStore.mangaBackground?.resetCache();
    runtimeStore.mangaSegments?.resetCache();
}

export function forgetLightResult(image: HTMLImageElement): void {
    const key = runtimeStore.lightKeys.get(image);
    if (key) runtimeStore.lightCache.remove(key.key);
    runtimeStore.lightKeys.delete(image);
    runtimeStore.warming.get(image)?.controller.abort();
}

export function lightResult(image: HTMLImageElement): MangaCompressedPage | undefined {
    if (!config.useCache) return;
    const key = runtimeStore.lightKeys.get(image);
    if (!key || key.source !== sourceIdentity(image) || key.identity !== configurationIdentity(true)) return;
    return runtimeStore.lightCache.get(key.key);
}

export function releaseSurface(state: ImageTranslationState): void {
    const surface = state.translatedImage;
    surface?.remove();
    state.translatedImage = null;
    detachLocalBitmapHost(state);
    state.localBitmapHost = undefined;
    state.localBitmapFailure = undefined;
    state.localBitmapGeometry = undefined;
    state.layoutFallback = false;
    releaseTranslatedSurfaceResources(surface, {
        stillReferenced: runtimeStore.resultCache.get(state.image)?.translatedImage === surface,
    });
}

export function saveLightResult(state: ImageTranslationState, page: MangaCompressedPage, identity: string): void {
    forgetLightResult(state.image);
    const key = String(++runtimeStore.lightSequence);
    if (runtimeStore.lightCache.put(key, page)) {
        runtimeStore.lightKeys.set(state.image, {key, source: state.sourceIdentity, identity});
    }
}

export function pruneDisconnectedCacheEntries(): void {
    for (const image of Array.from(runtimeStore.resultCache.keys())) {
        if (!image.isConnected) {
            deleteCachedResult(image);
            forgetLightResult(image);
        }
    }
}

export function trimFastCache(): void {
    pruneDisconnectedCacheEntries();
    const manga = Array.from(runtimeStore.resultCache.values()).some((cached) => cached.manga);
    const capacity = manga ? normalizeMangaCachePages(config.imageTranslationMangaCachePages) : MAX_CACHED_IMAGES;
    const budget = manga ? mangaCachePixelBudget(config.imageTranslationMangaCachePages) : MAX_CACHED_PIXELS;
    let pixels = Array.from(runtimeStore.resultCache.values()).reduce((sum, cached) => sum + cached.pixels, 0);
    while (runtimeStore.resultCache.size > capacity || pixels > budget) {
        const oldest = runtimeStore.resultCache.keys().next().value!;
        pixels -= runtimeStore.resultCache.get(oldest)!.pixels;
        deleteCachedResult(oldest);
    }
}

export function cacheResult(state: ImageTranslationState, identity: string): void {
    deleteCachedResult(state.image);
    const translatedImage = state.translatedImage;
    const pixels = translatedImage ? surfacePixels(translatedImage) : 0;
    const budget = state.manga ? mangaCachePixelBudget(config.imageTranslationMangaCachePages) : MAX_CACHED_PIXELS;
    if (!config.useCache || pixels > budget) return;
    const cachedSourceIdentity = state.sourceIdentity;
    const invalidate = (event: Event) => {
        imageLoadTracker.loaded(event);
        if (sourceIdentity(state.image) !== cachedSourceIdentity) {
            deleteCachedResult(state.image);
            forgetLightResult(state.image);
        }
    };
    runtimeStore.resultCache.set(state.image, {
        sourceIdentity: state.sourceIdentity,
        configurationIdentity: identity,
        translatedImage,
        imageUnchanged: state.imageUnchanged,
        ...(state.unchangedReason ? {unchangedReason: state.unchangedReason} : {}),
        ...(state.retryWhenSegmentationReady ? {retryWhenSegmentationReady: true as const} : {}),
        lines: state.lines,
        pixels,
        manga: state.manga === true,
        invalidate,
    });
    state.image.addEventListener('load', invalidate);
    trimFastCache();
}

/** 独立的单任务合成队列只复用成品，不占用或绕过 OCR 队列。 */
export function warmMangaPage(image: HTMLImageElement): Promise<void> {
    const existing = runtimeStore.warming.get(image);
    // 移出附近窗口后会立即取消，但 finally 可能尚未清槽；同一检查点返页要串行创建新任务。
    if (existing && !existing.controller.signal.aborted) return existing.promise;
    const page = lightResult(image);
    if (!page) return Promise.resolve();
    const source = sourceIdentity(image), identity = configurationIdentity(true);
    const controller = new AbortController();
    const task = {controller, promise: Promise.resolve()};
    task.promise = runtimeStore.warmTail.catch(() => undefined).then(async () => {
        if (controller.signal.aborted) return;
        // 快速缓存淘汰不代表显示层失效；当前页的显示所有权独立于缓存槽。
        if (runtimeStore.states.get(image)?.resultIdentity === identity) return;
        let surface: HTMLCanvasElement | undefined;
        try {
            surface = page.patches.length ? await composeMangaPage(image, page, controller.signal) : undefined;
            if (!runtimeStore.mounted || controller.signal.aborted || !image.isConnected || !imageTranslationAllowed(true)
                || !runtimeStore.mangaStatus.active || document.hidden || !config.useCache || sourceIdentity(image) !== source
                || configurationIdentity(true) !== identity) {
                if (surface) {surface.width = 0; surface.height = 0;}
                return;
            }
            // 排队期间也可能已由同步返页接管；丢弃重复合成，不能撤下仍在阅读的译图。
            if (runtimeStore.states.get(image)?.resultIdentity === identity) {
                if (surface) {surface.width = 0; surface.height = 0;}
                return;
            }
            const current = runtimeStore.states.get(image) || runtimeStore.hooks.createState(image);
            current.manga = true;
            current.mangaOriginalShown = false;
            runtimeStore.hooks.setStateHovered(current, runtimeStore.pointerImage === image);
            releaseSurface(current);
            current.translatedImage = surface || null;
            current.imageUnchanged = false;
            current.lines = page.lines;
            current.resultIdentity = identity;
            cacheResult(current, identity);
            // 隐藏页只进入快速缓存；真正可见时由同一会话完成显示交接。
            if (current.phase === 'loading') runtimeStore.hooks.showTranslatedImage(current);
            else runtimeStore.hooks.removeState(current);
            const reader = runtimeStore.mangaReader as {scheduleLayout?: () => void; schedule: () => void} | null;
            if (reader?.scheduleLayout) reader.scheduleLayout();
            else reader?.schedule();
        } catch (error) {
            if (!controller.signal.aborted) {
                forgetLightResult(image);
                const current = runtimeStore.states.get(image);
                if (current) runtimeStore.hooks.setButtonState(current, 'error', `图片翻译失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }).finally(() => {if (runtimeStore.warming.get(image) === task) runtimeStore.warming.delete(image);});
    runtimeStore.warming.set(image, task);
    runtimeStore.warmTail = task.promise;
    return task.promise;
}

export function prepareMangaCachedImages(images: HTMLImageElement[]): void {
    if (!runtimeStore.mangaStatus.active || document.hidden || !config.useCache) {clearWarmTasks(); return;}
    const nearby = new Set(images);
    runtimeStore.warming.forEach((task, image) => {if (!nearby.has(image)) task.controller.abort();});
    for (const image of images) {
        const page = lightResult(image);
        if (!runtimeStore.resultCache.has(image) && runtimeStore.states.get(image)?.phase !== 'loading'
            && runtimeStore.states.get(image)?.resultIdentity !== configurationIdentity(true) && page
            && page.width * page.height <= mangaCachePixelBudget(config.imageTranslationMangaCachePages)) {
            void warmMangaPage(image);
        }
    }
}
