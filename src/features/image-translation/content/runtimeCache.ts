/**
 * @file src/features/image-translation/content/runtimeCache.ts
 * 文件职责：管理网页图片与漫画页面的快速位图缓存、有界压缩轻量缓存、L1/L3 渲染计划缓存桥接及附近页异步预合成队列。
 * 主要内容：导出 clearWarmTasks、clearMangaCache、lookupPersistentRenderPlan、storePersistentRenderPlan、clearPersistentRenderPlanCache、forgetLightResult、lightResult、releaseSurface、saveLightResult、deleteCachedResult、pruneDisconnectedCacheEntries、trimFastCache、cacheResult、warmMangaPage 与 prepareMangaCachedImages。
 * 模块边界：操作 runtimeStore 缓存集合、合成器与持久化渲染计划缓存单例；状态创建、显示和按钮反馈经 runtimeStore.hooks 执行，不引入 ONNX 或推理依赖。
 */
import {resolveConfiguredModel} from '@/src/core/config/catalog';
import {getCompositeTranslationConfigFingerprint} from '@/src/core/config/compositeTranslation';
import {getFeatureModelOverrideById} from '@/src/core/config/featureServices';
import {buildGlossaryRevision} from '@/src/core/glossary';
import {config} from '@/src/services/config/store';
import type {ImageRenderPlan} from '../core/sceneIr';
import {
    buildPersistentRenderCacheKey,
    estimatePersistentRenderPlanBytes,
    persistentRenderCache,
    type PersistentRenderCache,
    type PersistentRenderCacheKeyInput,
    type PersistentRenderPlanPayload,
} from '../runtime/content/persistentRenderCache';
import type {HybridCompositorHandle} from './hybridCompositor';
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
    type ImageTranslationLine,
    type ImageTranslationState,
    type TranslatedSurface,
} from './runtimeState';
import {detachLocalBitmapHost} from './runtimeOverlay';

export const MAX_RENDER_PLAN_CACHED_IMAGES = 100;
export const MAX_RENDER_PLAN_CACHE_BYTES = 16 * 1024 * 1024;

export interface CachedRenderPlanEntry {
    readonly sourceKey: string;
    readonly configurationIdentity: string;
    readonly renderPlan: ImageRenderPlan;
    readonly lines: ImageTranslationLine[];
    readonly imageUnchanged: boolean;
    readonly unchangedReason?: 'same-target-language';
    readonly retryWhenSegmentationReady?: true;
    readonly bytes: number;
}

const renderPlanCache = new Map<string, CachedRenderPlanEntry>();
const hybridCompositors = new WeakMap<ImageTranslationState, HybridCompositorHandle>();

function hashStringContent(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 0x01000193);
        h2 = Math.imul(h2 ^ code, 0x85ebca6b);
    }
    return `data:${input.length}:${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

/** 将普通图片源规范化为内容寻址缓存键；忽略 ephemeral blob: URL 并对 data: URL 哈希以避免占用键内存。 */
export function canonicalImageCacheKey(sourceUrl: string): string | null {
    const trimmed = sourceUrl.trim();
    if (!trimmed || trimmed.startsWith('blob:')) return null;
    if (trimmed.startsWith('data:')) return hashStringContent(trimmed);
    try {
        const parsed = new URL(trimmed);
        parsed.hash = '';
        return parsed.href;
    } catch {
        const hashIndex = trimmed.indexOf('#');
        return (hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed) || null;
    }
}

function estimateRenderPlanBytes(plan: ImageRenderPlan, lines: readonly ImageTranslationLine[]): number {
    return estimatePersistentRenderPlanBytes({renderPlan: plan, lines, imageUnchanged: false});
}

function renderPlanCompositeKey(configId: string, sourceKey: string): string {
    return `${configId}\0${sourceKey}`;
}

function trimRenderPlanCache(): void {
    let totalBytes = 0;
    for (const entry of renderPlanCache.values()) totalBytes += entry.bytes;
    while (renderPlanCache.size > MAX_RENDER_PLAN_CACHED_IMAGES || totalBytes > MAX_RENDER_PLAN_CACHE_BYTES) {
        const oldestKey = renderPlanCache.keys().next().value!;
        totalBytes -= renderPlanCache.get(oldestKey)!.bytes;
        renderPlanCache.delete(oldestKey);
    }
}

export function getCachedRenderPlan(sourceUrl: string, configId: string): CachedRenderPlanEntry | undefined {
    if (!config.useCache) return undefined;
    const sourceKey = canonicalImageCacheKey(sourceUrl);
    if (!sourceKey) return undefined;
    const key = renderPlanCompositeKey(configId, sourceKey);
    const entry = renderPlanCache.get(key);
    if (!entry) return undefined;
    renderPlanCache.delete(key);
    renderPlanCache.set(key, entry);
    return entry;
}

export function hasCachedRenderPlan(image: HTMLImageElement, configId: string): boolean {
    if (!config.useCache) return false;
    const sourceKey = canonicalImageCacheKey(image.currentSrc || image.src);
    return sourceKey !== null && renderPlanCache.has(renderPlanCompositeKey(configId, sourceKey));
}

export interface CachedRenderPlanInput extends Omit<CachedRenderPlanEntry, 'sourceKey' | 'configurationIdentity' | 'bytes' | 'lines'> {
    readonly lines: readonly ImageTranslationLine[];
}

export function saveCachedRenderPlan(
    sourceUrl: string,
    configId: string,
    entry: CachedRenderPlanInput,
): boolean {
    if (!config.useCache) return false;
    const sourceKey = canonicalImageCacheKey(sourceUrl);
    if (!sourceKey) return false;
    const bytes = estimateRenderPlanBytes(entry.renderPlan, entry.lines);
    if (bytes > MAX_RENDER_PLAN_CACHE_BYTES) return false;
    const key = renderPlanCompositeKey(configId, sourceKey);
    renderPlanCache.delete(key);
    renderPlanCache.set(key, {...entry, lines: [...entry.lines], sourceKey, configurationIdentity: configId, bytes});
    trimRenderPlanCache();
    return true;
}

export function deleteCachedRenderPlan(sourceUrl: string, configId?: string): void {
    const sourceKey = canonicalImageCacheKey(sourceUrl);
    if (!sourceKey) return;
    if (configId !== undefined) {
        renderPlanCache.delete(renderPlanCompositeKey(configId, sourceKey));
    } else {
        for (const [key, entry] of Array.from(renderPlanCache.entries())) {
            if (entry.sourceKey === sourceKey) renderPlanCache.delete(key);
        }
    }
    try {
        void Promise.resolve(persistentRenderCache.delete(buildPersistentRenderPlanKey(sourceKey))).catch(() => false);
    } catch { /* ignore persistent delete errors */ }
}

export function getRenderPlanCacheStats(): {size: number; bytes: number} {
    let bytes = 0;
    for (const entry of renderPlanCache.values()) bytes += entry.bytes;
    return {size: renderPlanCache.size, bytes};
}

export interface PersistentRenderPlanOptions {
    readonly key?: Partial<Omit<PersistentRenderCacheKeyInput, 'sourceKey'>>;
    readonly cache?: PersistentRenderCache;
}

function buildPersistentRenderPlanKey(
    sourceKey: string,
    overrides?: Partial<Omit<PersistentRenderCacheKeyInput, 'sourceKey'>>,
): string {
    const service = overrides?.service ?? (config.imageTranslationService || config.service);
    const featureModel = getFeatureModelOverrideById(config, 'image', service);
    const resolvedModel = resolveConfiguredModel(config.model?.[service], config.customModel?.[service]);
    const model = overrides?.model ?? (featureModel || resolvedModel || '');
    const glossaryLibraries = Array.isArray(config.glossaryLibraries) ? config.glossaryLibraries : [];
    let glossaryRevision = overrides?.glossaryRevision;
    if (glossaryRevision === undefined) {
        const baseGlossary = buildGlossaryRevision(glossaryLibraries, Boolean(config.glossaryEnabled));
        const extraConfig = hashStringContent(JSON.stringify([
            config.system_role?.[service],
            config.user_role?.[service],
            config.modelThinking?.[service]?.[featureModel],
            config.modelThinking?.[service]?.[config.model?.[service]],
            config.modelThinking?.[service]?.[config.customModel?.[service]],
            config.modelVision?.[service]?.[featureModel],
            config.modelVision?.[service]?.[config.model?.[service]],
            config.modelVision?.[service]?.[config.customModel?.[service]],
            config.enableAIContext,
            config.deepseekApiType,
            config.deepseekThinkingMode,
            config.minimaxBillingPlan,
            config.minimaxRegion,
            config.mimoBillingPlan,
            config.mimoRegion,
            config.serviceRegion?.[service],
            Boolean(config.privacyProtection?.enabled),
            config.imageTranslationOcrEngine,
            config.imageTranslationInferenceBackend,
            getCompositeTranslationConfigFingerprint(config, service),
        ])).slice(5);
        glossaryRevision = `${baseGlossary}|${extraConfig}`;
    }
    return buildPersistentRenderCacheKey({
        sourceKey,
        sourceLang: overrides?.sourceLang ?? config.from,
        targetLang: overrides?.targetLang ?? config.to,
        service,
        model,
        glossaryRevision,
        schemaVersion: overrides?.schemaVersion,
    });
}

/** 优先查询 L1 内存缓存，未命中时异步查询 L3 IndexedDB 持久化缓存并回填 L1。 */
export async function lookupPersistentRenderPlan(
    sourceUrl: string,
    configId: string,
    options?: PersistentRenderPlanOptions,
): Promise<CachedRenderPlanEntry | undefined> {
    if (!config.useCache) return undefined;
    const hit = getCachedRenderPlan(sourceUrl, configId);
    if (hit) return hit;
    const sourceKey = canonicalImageCacheKey(sourceUrl);
    if (!sourceKey) return undefined;
    const persistentKey = buildPersistentRenderPlanKey(sourceKey, options?.key);
    let payload: PersistentRenderPlanPayload | undefined;
    try {
        payload = await (options?.cache ?? persistentRenderCache).get(persistentKey);
    } catch {
        return undefined;
    }
    if (!payload || !config.useCache) return undefined;
    const restored = {
        renderPlan: payload.renderPlan,
        lines: payload.lines.map((line) => ({...line})),
        imageUnchanged: payload.imageUnchanged,
        ...(payload.unchangedReason ? {unchangedReason: payload.unchangedReason} : {}),
        ...(payload.retryWhenSegmentationReady ? {retryWhenSegmentationReady: true as const} : {}),
    };
    saveCachedRenderPlan(sourceUrl, configId, restored);
    return {
        ...restored,
        sourceKey,
        configurationIdentity: configId,
        bytes: estimatePersistentRenderPlanBytes(payload),
    };
}

/** 异步将紧凑渲染计划写入 L3 IndexedDB 持久化缓存；不可用或超出配额时静默返回 false。 */
export async function storePersistentRenderPlan(
    sourceUrl: string,
    entry: CachedRenderPlanInput,
    options?: PersistentRenderPlanOptions,
): Promise<boolean> {
    if (!config.useCache) return false;
    const sourceKey = canonicalImageCacheKey(sourceUrl);
    if (!sourceKey) return false;
    const persistentKey = buildPersistentRenderPlanKey(sourceKey, options?.key);
    const payload: PersistentRenderPlanPayload = {
        renderPlan: entry.renderPlan,
        lines: entry.lines,
        imageUnchanged: entry.imageUnchanged,
        ...(entry.unchangedReason ? {unchangedReason: entry.unchangedReason} : {}),
        ...(entry.retryWhenSegmentationReady ? {retryWhenSegmentationReady: true as const} : {}),
    };
    try {
        return await (options?.cache ?? persistentRenderCache).put(persistentKey, payload);
    } catch {
        return false;
    }
}

/** 尽力清空 L3 IndexedDB 持久化渲染计划缓存，任何同步或异步异常都会被吞并并返回 false。 */
export function clearPersistentRenderPlanCache(cache: PersistentRenderCache = persistentRenderCache): Promise<boolean> {
    try {
        return Promise.resolve(cache.clear()).catch(() => false);
    } catch {
        return Promise.resolve(false);
    }
}

export function getHybridCompositor(state: ImageTranslationState): HybridCompositorHandle | undefined {
    return hybridCompositors.get(state);
}

export function setHybridCompositor(state: ImageTranslationState, handle: HybridCompositorHandle | undefined): void {
    const previous = hybridCompositors.get(state);
    if (previous && previous !== handle) previous.destroy();
    const active = Boolean(handle && !handle.isDestroyed());
    if (active) hybridCompositors.set(state, handle!);
    else hybridCompositors.delete(state);
    state.hasHybridCompositor = active;
}

export function clearWarmTasks(): void {
    runtimeStore.warming.forEach((task) => task.controller.abort());
    runtimeStore.warming.clear();
}

function matchesSurfaceOrBlobUrl(
    candidate: TranslatedSurface | null | undefined,
    target: TranslatedSurface,
    blobUrl: string,
): boolean {
    if (!candidate) return false;
    if (candidate === target) return true;
    return Boolean(blobUrl) && candidate.tagName === 'IMG' && (candidate as HTMLImageElement).src === blobUrl;
}

export function isSurfaceReferenced(surface: TranslatedSurface | null | undefined): boolean {
    if (!surface) return false;
    const rawSrc = surface.tagName === 'IMG' ? (surface as HTMLImageElement).src : '';
    const blobUrl = typeof rawSrc === 'string' && rawSrc.startsWith('blob:') ? rawSrc : '';
    if (matchesSurfaceOrBlobUrl(runtimeStore.pendingPreview?.bitmap, surface, blobUrl)
        || matchesSurfaceOrBlobUrl(runtimeStore.imagePreview?.bitmap, surface, blobUrl)) return true;
    for (const state of runtimeStore.activeStates) {
        if (matchesSurfaceOrBlobUrl(state.translatedImage, surface, blobUrl)) return true;
    }
    for (const cached of runtimeStore.resultCache.values()) {
        if (matchesSurfaceOrBlobUrl(cached.translatedImage, surface, blobUrl)) return true;
    }
    return false;
}

export function deleteCachedResult(image: HTMLImageElement): void {
    const cached = runtimeStore.resultCache.get(image);
    if (!cached) return;
    image.removeEventListener('load', cached.invalidate);
    runtimeStore.resultCache.delete(image);
    const surface = cached.translatedImage;
    releaseTranslatedSurfaceResources(surface, {
        stillReferenced: isSurfaceReferenced(surface),
    });
}

export function clearMangaCache(): void {
    clearWarmTasks();
    runtimeStore.mangaSameLanguageNotifiedTarget = null;
    runtimeStore.singleImageSameLanguageAttempt = null;
    runtimeStore.lightCache.clear();
    runtimeStore.lightKeys = new WeakMap();
    renderPlanCache.clear();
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

export function lightResult(image: HTMLImageElement, identity = configurationIdentity(true)): MangaCompressedPage | undefined {
    if (!config.useCache) return;
    const key = runtimeStore.lightKeys.get(image);
    if (!key || key.source !== sourceIdentity(image) || key.identity !== identity) return;
    return runtimeStore.lightCache.get(key.key);
}

export function releaseSurface(state: ImageTranslationState): void {
    setHybridCompositor(state, undefined);
    const surface = state.translatedImage;
    surface?.remove();
    state.translatedImage = null;
    detachLocalBitmapHost(state);
    state.localBitmapHost = undefined;
    state.localBitmapFailure = undefined;
    state.localBitmapGeometry = undefined;
    state.layoutFallback = false;
    releaseTranslatedSurfaceResources(surface, {
        stillReferenced: isSurfaceReferenced(surface),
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
    let manga = false;
    let pixels = 0;
    for (const cached of runtimeStore.resultCache.values()) {
        manga ||= cached.manga;
        pixels += cached.pixels;
    }
    const capacity = manga ? normalizeMangaCachePages(config.imageTranslationMangaCachePages) : MAX_CACHED_IMAGES;
    const budget = manga ? mangaCachePixelBudget(config.imageTranslationMangaCachePages) : MAX_CACHED_PIXELS;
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
export function warmMangaPage(image: HTMLImageElement, options?: {readonly allowInactive?: boolean}): Promise<void> {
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
                || (!options?.allowInactive && !runtimeStore.mangaStatus.active) || document.hidden || !config.useCache || sourceIdentity(image) !== source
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
                if (current) {
                    const message = (error instanceof Error ? error.message : String(error)).trim();
                    current.localFailure = undefined;
                    current.errorDetails = undefined;
                    current.errorPrimaryAction = 'retry';
                    current.errorShowServiceSettings = false;
                    runtimeStore.hooks.setButtonState(current, 'error', message);
                }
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
    const identity = configurationIdentity(true);
    const pixelBudget = mangaCachePixelBudget(config.imageTranslationMangaCachePages);
    for (const image of images) {
        const page = lightResult(image, identity);
        if (!runtimeStore.resultCache.has(image) && runtimeStore.states.get(image)?.phase !== 'loading'
            && runtimeStore.states.get(image)?.resultIdentity !== identity && page
            && page.width * page.height <= pixelBudget) {
            void warmMangaPage(image);
        }
    }
}
