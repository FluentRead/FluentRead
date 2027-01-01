/**
 * @file src/features/image-translation/content/runtimeTranslation.ts
 * 文件职责：实现网页单图与漫画图片的翻译执行流水、状态切换、漫画原图对照、配置变更监听及状态广播。
 * 主要内容：导出 publishMangaStatus、setMangaPeekOriginal、setButtonState、showTranslatedImage、restoreImageTranslation、restoreMangaImage、translateMangaImage、requestImageTranslation、reuseMangaImage、translateImage 与 watchTranslationConfiguration。
 * 模块边界：协调 runtimeState/runtimeImageData/runtimeOverlay/runtimeCache 与后台 translateImageInExtension；状态创建和销毁通过 runtimeStore.hooks 回调执行。
 */
import {imageLocalFailureMessage, imageTranslationFailureCode} from '../failure';
import {diagnoseFailure, getDiagnosticText} from '@/src/services/diagnostics';
import {
    IMAGE_LOADING_MESSAGE,
    IMAGE_PREPARING_MESSAGE,
    IMAGE_PREPARING_REVEAL_DELAY_MS,
    IMAGE_QUEUED_MESSAGE,
    imageLoadingProgress,
    normalizeImageProgress,
    type ImageTranslationStage,
} from '../progress';
import {config, requestConfigPatch, subscribeConfig} from '@/src/services/config/store';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {dismissSameLanguageNotice, notifySameLanguageSkipped} from '@/src/features/page-notice/public';
import {getPageSourceTitle} from '@/src/features/full-page-translation/public';
import {watch} from 'vue';
import {fetchImageInExtension, translateImageInExtension, type ImagePageContextPayload} from '@/src/features/image-translation/runtime/content/client';
import type {ImageRenderPlan} from '../core/sceneIr';
import {synthesizeCompositeCanvas} from '../rendering/renderPlan';
import {presentationMatchesSource} from './presentation';
import type {ImageControlPhase} from './controls';
import type {MangaTranslationStatus} from './mangaSession';
import {compressMangaPage} from '../mangaPatchResult';
import {composeMangaPage} from './mangaCompositor';
import {createHybridCompositor, type HybridCompositeExportRequest, type HybridCompositorHandle} from './hybridCompositor';
import {withImageSourceAuthorization} from './sourceAuthorization';
import {
    clearHoverTimer,
    configurationIdentity,
    createImageAbortError,
    IMAGE_READ_TIMEOUT_MS,
    IMAGE_SETTINGS_CHANGED_MESSAGE,
    IMAGE_TRANSLATION_TIMEOUT_MS,
    imageTranslationAllowed,
    invalidateTranslationTask,
    mangaSourceLanguage,
    notifyMangaListener,
    probeOptionalSegmentationReady,
    readTranslationConfigurationFingerprint,
    resolveControlTheme,
    restoreOriginalImage,
    runtimeStore,
    setImageReaderLines,
    sourceIdentity,
    syncImageOverlayTranslatedAttribute,
    translatedImageMessage,
    withTimeout,
    type ImageTranslationState,
} from './runtimeState';
import {getImageData, loadImage, readAuthorizedImage, shouldBypassCanvasForCrossOrigin, waitForImageReady} from './runtimeImageData';
import {attachHybridCompositorToOverlay, updateOverlayPosition} from './runtimeOverlay';
import {
    cacheResult,
    clearMangaCache,
    clearPersistentRenderPlanCache,
    clearWarmTasks,
    deleteCachedResult,
    getCachedRenderPlan,
    getHybridCompositor,
    hasCachedRenderPlan,
    lightResult,
    lookupPersistentRenderPlan,
    releaseSurface,
    saveCachedRenderPlan,
    saveLightResult,
    setHybridCompositor,
    storePersistentRenderPlan,
    trimFastCache,
    warmMangaPage,
} from './runtimeCache';

const forceRetranslateStates = new WeakSet<ImageTranslationState>();

/** 标记下次单图或漫画请求必须跳过本地 L1 缓存与后台翻译缓存。 */
export function markForceRetranslate(state: ImageTranslationState): void {
    forceRetranslateStates.add(state);
}

function sanitizeContextField(raw: string | null | undefined, maxCodePoints: number): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
    if (!cleaned) return undefined;
    const points = Array.from(cleaned);
    return points.length > maxCodePoints ? points.slice(0, maxCodePoints).join('') : cleaned;
}

/** 提取并裁剪供翻译提示词使用的可读元数据（标题、img.alt、figcaption）。 */
export function collectImagePageContext(image: HTMLImageElement, pageTitle = getPageSourceTitle()): ImagePageContextPayload | undefined {
    const title = sanitizeContextField(pageTitle, 200);
    const imgAlt = sanitizeContextField(image.alt || image.getAttribute?.('alt'), 300);
    const figure = image.closest?.('figure');
    const figcaption = sanitizeContextField(figure?.querySelector?.('figcaption')?.textContent, 400);
    if (!title && !imgAlt && !figcaption) return undefined;
    return {
        ...(title ? {title} : {}),
        ...(imgAlt ? {imgAlt} : {}),
        ...(figcaption ? {figcaption} : {}),
    };
}

const RETRY_PRIMARY_DIAGNOSTIC_CODES = new Set(['timeout', 'network', 'offline']);
const TRANSIENT_LOCAL_IMAGE_ERROR_RE = /^(?:图片加载|图片读取|译图加载|图片数据无法解码|图片尚未加载|图片分割模型状态读取|图片翻译连接中断)/u;

function clearStateErrorFields(state: ImageTranslationState): void {
    state.localFailure = undefined;
    state.errorDetails = undefined;
    state.retryPrimary = undefined;
}

function setSettingsChangedError(state: ImageTranslationState): void {
    state.localFailure = undefined;
    state.errorDetails = undefined;
    state.retryPrimary = true;
    setButtonState(state, 'error', IMAGE_SETTINGS_CHANGED_MESSAGE);
}

function isLegacyMissingImageError(error: unknown): boolean {
    return error instanceof Error && /图片数据无效/u.test(error.message);
}

/** 按住对照原图时无损临时隐藏全部四种漫画载体的译层，不暂停会话、不取消任务、不驱逐缓存。 */
export function setMangaPeekOriginal(peeking: boolean): void {
    const next = runtimeStore.mounted && peeking && runtimeStore.mangaStatus.active && imageTranslationAllowed(true);
    if (runtimeStore.mangaPeekingOriginal === next) return;
    runtimeStore.mangaPeekingOriginal = next;
    runtimeStore.mangaCanvas?.setPeekOriginal(next);
    runtimeStore.mangaBackground?.setPeekOriginal(next);
    runtimeStore.mangaSegments?.setPeekOriginal(next);
    for (const state of runtimeStore.activeStates) {
        if (state.manga && state.phase === 'translated') {
            getHybridCompositor(state)?.showOriginal(next);
            updateOverlayPosition(state);
        }
    }
}

export function publishMangaStatus(status: MangaTranslationStatus): void {
    if (!status.active || !status.available) {
        clearWarmTasks();
        if (runtimeStore.mangaPeekingOriginal) setMangaPeekOriginal(false);
    }
    const modeChanged = Boolean(runtimeStore.mangaStatus.prefetching) !== Boolean(status.prefetching);
    runtimeStore.mangaStatus = {
        ...status,
        message: status.pending ? ('message' in status ? status.message : modeChanged ? undefined : runtimeStore.mangaStatus.message) : undefined,
        progress: status.pending ? ('progress' in status ? status.progress : modeChanged ? undefined : runtimeStore.mangaStatus.progress) : undefined,
        stage: status.pending ? ('stage' in status ? status.stage : modeChanged ? undefined : runtimeStore.mangaStatus.stage) : undefined,
    };
    const snapshot = runtimeStore.mangaStatus;
    for (const listener of Array.from(runtimeStore.mangaListeners)) {
        if (runtimeStore.mangaListeners.has(listener)) notifyMangaListener(listener, snapshot);
    }
}

function hasVisibleMangaImageLoading(): boolean {
    for (const candidate of runtimeStore.activeStates) {
        if (candidate.manga && candidate.phase === 'loading' && candidate.overlay.style.display !== 'none') return true;
    }
    return false;
}

export function setButtonState(
    state: ImageTranslationState,
    phase: ImageControlPhase,
    message: string,
    progress?: number,
    stage?: ImageTranslationStage,
    showPercent?: boolean,
): void {
    const phaseChanged = state.phase !== phase;
    state.phase = phase;
    syncImageOverlayTranslatedAttribute();
    const hasRendered = Boolean(state.translatedImage || getHybridCompositor(state));
    const mangaActions = state.manga === true && phase === 'translated' && hasRendered;
    const partialFailure = phase === 'translated' && state.lines.some((line) => line.translationFailed);
    const nonMangaWarning = state.manga !== true && (state.lines.some((line) => line.renderSkipped)
        || (!hasRendered && state.lines.length > 0));
    state.controls.update(phase, message, {
        prepare: false, animations: config.animations, progress, showPercent, quiet: state.manga === true,
        mangaActions,
        mangaOriginalShown: mangaActions && state.mangaOriginalShown === true,
        partialFailure,
        retranslate: state.manga !== true && phase === 'translated' && Boolean(hasRendered || state.imageUnchanged),
        exportable: phase === 'translated' && hasRendered,
        peekable: state.manga !== true && phase === 'translated' && hasRendered,
        warning: phase === 'translated' && (state.layoutFallback || nonMangaWarning),
        warningAction: phase === 'translated' && (state.layoutFallback || nonMangaWarning),
        queued: phase === 'loading' && Boolean(state.queuedTranslation),
        retainedReading: state.manga !== true && state.retryWhenSegmentationReady === true,
        modelSettings: phase === 'error' && Boolean(state.localFailure),
        serviceSettings: phase === 'error',
        preferRetry: phase === 'error' && state.retryPrimary === true,
        errorDetails: state.errorDetails,
    });
    // 状态改变本身未必触发下一帧布局；仅阶段切换时布置边角/居中提示，进度百分比不重复测量图片。
    if (phaseChanged && (phase === 'loading' || phase === 'error')) updateOverlayPosition(state);
    if (state.manga && phase === 'loading') {
        const visible = state.overlay.style.display !== 'none';
        if (visible || (runtimeStore.mangaStatus.prefetching === true && !hasVisibleMangaImageLoading())) {
            publishMangaStatus({...runtimeStore.mangaStatus, message, progress, stage});
        }
    }
}

const SINGLE_IMAGE_SAME_LANGUAGE_ATTEMPT_THRESHOLD = 2;
const SINGLE_IMAGE_SAME_LANGUAGE_ATTEMPT_WINDOW_MS = 20_000;
const IMAGE_SAME_LANGUAGE_NOTICE_DURATION_MS = 3500;

function recordSingleImageSameLanguageAttempt(targetLanguage: string): number {
    const now = Date.now();
    const previous = runtimeStore.singleImageSameLanguageAttempt;
    if (
        !previous
        || previous.targetLanguage !== targetLanguage
        || now - previous.lastAttemptAt > SINGLE_IMAGE_SAME_LANGUAGE_ATTEMPT_WINDOW_MS
    ) {
        runtimeStore.singleImageSameLanguageAttempt = {targetLanguage, count: 1, lastAttemptAt: now};
        return 1;
    }
    runtimeStore.singleImageSameLanguageAttempt = {
        targetLanguage,
        count: previous.count + 1,
        lastAttemptAt: now,
    };
    return runtimeStore.singleImageSameLanguageAttempt.count;
}

function syncSameLanguageImageNotice(state: ImageTranslationState): void {
    if (state.translatedImage
        || getHybridCompositor(state)
        || state.lines.some((line) => line.sourceText !== undefined && line.text !== line.sourceText)) {
        runtimeStore.singleImageSameLanguageAttempt = null;
        dismissSameLanguageNotice('image');
        return;
    }
    if (state.unchangedReason !== 'same-target-language') return;
    const targetLanguage = config.to;
    if (state.manga) {
        if (runtimeStore.mangaSameLanguageNotifiedTarget === targetLanguage) return;
        runtimeStore.mangaSameLanguageNotifiedTarget = targetLanguage;
    } else {
        if (recordSingleImageSameLanguageAttempt(targetLanguage) < SINGLE_IMAGE_SAME_LANGUAGE_ATTEMPT_THRESHOLD) return;
        runtimeStore.singleImageSameLanguageAttempt = null;
    }
    notifySameLanguageSkipped({
        scene: 'image',
        reason: 'same-target',
        targetLanguage,
        uiLanguage: config.uiLanguage,
        durationMs: IMAGE_SAME_LANGUAGE_NOTICE_DURATION_MS,
        onSwitchTargetLanguage: async (nextTargetLanguage) => {
            await requestConfigPatch({to: nextTargetLanguage}, sendRuntimeMessage);
            if (!runtimeStore.mounted || !state.image.isConnected || runtimeStore.states.get(state.image) !== state) return;
            deleteCachedResult(state.image);
            state.resultIdentity = null;
            state.imageUnchanged = false;
            state.unchangedReason = undefined;
            requestImageTranslation(state);
        },
        onOpenSettings: async () => {
            await sendRuntimeMessage({type: 'openOptionsPage'});
        },
    });
}

export function showTranslatedImage(state: ImageTranslationState): void {
    const image = state.translatedImage;
    if (image) {
        image.className = 'fluent-read-image-translation-bitmap';
        image.dataset.animations = String(config.animations !== false);
        if (image.tagName === 'IMG') (image as HTMLImageElement).alt = '';
        image.setAttribute('aria-hidden', 'true');
        if (!state.localBitmapHost) state.overlay.prepend(image);
    }
    const compositor = getHybridCompositor(state);
    if (compositor) {
        const peeking = state.manga
            ? (runtimeStore.mangaPeekingOriginal || state.mangaOriginalShown === true)
            : state.peekingOriginal === true;
        compositor.showOriginal(peeking);
    }
    setImageReaderLines(state);
    const message = translatedImageMessage(state, Boolean(state.translatedImage || compositor));
    setButtonState(state, 'translated', message);
    updateOverlayPosition(state);
    syncSameLanguageImageNotice(state);
}

export function restoreImageTranslation(state: ImageTranslationState): void {
    getHybridCompositor(state)?.setVisible(false);
    attachHybridCompositorToOverlay(state, undefined);
    state.resultIdentity = null;
    state.imageUnchanged = false;
    state.unchangedReason = undefined;
    state.mangaOriginalShown = false;
    state.mangaQueuedRetry = false;
    state.peekingOriginal = false;
    state.retryWhenSegmentationReady = undefined;
    clearStateErrorFields(state);
    runtimeStore.warming.get(state.image)?.controller.abort();
    state.abortController?.abort();
    invalidateTranslationTask(state);
    state.abortController = null;
    state.waitingForImage = false;
    restoreOriginalImage(state);
    releaseSurface(state);
    state.lines = [];
    state.controls.setLines([]);
    const hasCached = runtimeStore.resultCache.has(state.image)
        || hasCachedRenderPlan(state.image, configurationIdentity(state.manga));
    setButtonState(state, 'idle', hasCached ? '查看译图' : '翻译图片');
    updateOverlayPosition(state);
    runtimeStore.hooks.scheduleIdleStateRemoval(state);
}

/** 原文对照保留当前可见页的已解码结果；离屏和卸载仍由有界缓存/状态释放负责。 */
export function restoreMangaImage(image: HTMLImageElement): void {
    const state = runtimeStore.states.get(image);
    if (!state) return;
    state.mangaOriginalShown = false;
    if (state.phase === 'loading' || state.resultIdentity === null) {restoreImageTranslation(state); return;}
    getHybridCompositor(state)?.showOriginal(true);
    restoreOriginalImage(state);
    state.translatedImage?.remove();
    state.controls.hideReader();
    setButtonState(state, 'idle', '查看译图');
    updateOverlayPosition(state);
}

function requestIsCurrent(state: ImageTranslationState, controller: AbortController): boolean {
    if (controller.signal.aborted || state.abortController !== controller || runtimeStore.states.get(state.image) !== state) return false;
    // 普通图片与漫画共用挂载；关闭其中一个模式时，迟到结果不能重显或重启该模式。
    if (!imageTranslationAllowed(state.manga === true)) {restoreImageTranslation(state); return false;}
    if (!state.image.isConnected) {runtimeStore.hooks.removeState(state); return false;}
    if (sourceIdentity(state.image) !== state.sourceIdentity || !presentationMatchesSource(state.image, state.presentation)) {
        runtimeStore.hooks.invalidateSource(state);
        return false;
    }
    return true;
}

function applySyncReuseCandidate(
    state: ImageTranslationState,
    identity: string,
    currentReusable: unknown,
    cachedReusable: boolean | undefined,
    cached: ReturnType<typeof runtimeStore.resultCache.get>,
): boolean {
    if (currentReusable) {showTranslatedImage(state); return true;}
    if (cachedReusable && cached) {
        runtimeStore.resultCache.delete(state.image);
        runtimeStore.resultCache.set(state.image, cached);
        // 状态探测让出期间此项可能已被其他图片淘汰，重新纳入时仍遵守数量/像素预算。
        trimFastCache();
        state.resultIdentity = identity;
        state.translatedImage = cached.translatedImage;
        state.imageUnchanged = cached.imageUnchanged;
        state.unchangedReason = cached.unchangedReason;
        state.retryWhenSegmentationReady = cached.retryWhenSegmentationReady;
        state.lines = cached.lines;
        showTranslatedImage(state);
        return true;
    }
    return false;
}

async function probeRetainedSegmentation(
    state: ImageTranslationState,
    retained: {lines: ImageTranslationState['lines']; translatedImage: ImageTranslationState['translatedImage']},
    identity: string,
): Promise<'abort' | 'reuse' | 'retry'> {
    // 恢复原图已清空活动文字，探测失败或等待时仍保留缓存中的完整阅读译文。
    state.lines = retained.lines;
    state.retryWhenSegmentationReady = true;
    clearStateErrorFields(state);
    setImageReaderLines(state);
    const controller = new AbortController();
    state.abortController = controller;
    setButtonState(state, 'loading', IMAGE_LOADING_MESSAGE, imageLoadingProgress(), undefined, false);
    try {
        const retryWithResource = await probeOptionalSegmentationReady(controller.signal).catch((error) => {
            // 临时译图可用时，状态读取异常仍可复用它。原图保留分支继续显示可重试的错误。
            if (retained.translatedImage) return false;
            throw error;
        });
        if (!requestIsCurrent(state, controller)) return 'abort';
        if (configurationIdentity(state.manga) !== identity) throw new Error(IMAGE_SETTINGS_CHANGED_MESSAGE);
        return retryWithResource ? 'retry' : 'reuse';
    } catch (error) {
        if (!requestIsCurrent(state, controller)) return 'abort';
        const message = error instanceof Error ? error.message : String(error);
        if (message === IMAGE_SETTINGS_CHANGED_MESSAGE) {
            setSettingsChangedError(state);
        } else {
            state.localFailure = undefined;
            state.errorDetails = message;
            state.retryPrimary = true;
            setButtonState(state, 'error', `图片翻译失败：${message}`);
        }
        return 'abort';
    } finally {
        if (state.abortController === controller) state.abortController = null;
    }
}

function createTranslationProgressTracker(state: ImageTranslationState, controller: AbortController) {
    let loadingProgress = imageLoadingProgress();
    let preparingRevealed = false;
    let preparingProgress: number | undefined;
    let preparingTimer: number | null = null;
    const clearPreparingReveal = () => {
        if (preparingTimer !== null) {
            window.clearTimeout(preparingTimer);
            preparingTimer = null;
        }
        preparingRevealed = false;
        preparingProgress = undefined;
    };
    const onProgress = (stage: ImageTranslationStage, progress?: number) => {
        if (!requestIsCurrent(state, controller)) return;
        if (stage === 'preparing') {
            preparingProgress = normalizeImageProgress(progress);
            if (preparingRevealed) {
                setButtonState(state, 'loading', IMAGE_PREPARING_MESSAGE, preparingProgress, stage, true);
                return;
            }
            if (preparingTimer === null) {
                preparingTimer = window.setTimeout(() => {
                    preparingTimer = null;
                    if (!requestIsCurrent(state, controller)) return;
                    preparingRevealed = true;
                    setButtonState(state, 'loading', IMAGE_PREPARING_MESSAGE, preparingProgress, 'preparing', true);
                }, IMAGE_PREPARING_REVEAL_DELAY_MS);
            }
            loadingProgress = imageLoadingProgress(stage, progress, loadingProgress);
            setButtonState(state, 'loading', IMAGE_LOADING_MESSAGE, loadingProgress, stage, false);
            return;
        }
        clearPreparingReveal();
        loadingProgress = imageLoadingProgress(stage, progress, loadingProgress);
        setButtonState(state, 'loading', IMAGE_LOADING_MESSAGE, loadingProgress, stage, false);
    };
    const advanceToRendering = () => {
        loadingProgress = imageLoadingProgress('rendering', undefined, loadingProgress);
        setButtonState(state, 'loading', IMAGE_LOADING_MESSAGE, loadingProgress, 'rendering', false);
    };
    return {initialProgress: loadingProgress, clearPreparingReveal, onProgress, advanceToRendering};
}

function applyEmptyMangaTranslationResult(state: ImageTranslationState, identity: string): void {
    restoreOriginalImage(state);
    releaseSurface(state);
    state.imageUnchanged = false;
    state.unchangedReason = undefined;
    state.resultIdentity = identity;
    state.lines = [];
    if (config.useCache) saveLightResult(state, {width: 1, height: 1, patches: [], lines: []}, identity);
    cacheResult(state, identity);
    showTranslatedImage(state);
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise<Blob>((resolve, reject) => {
        if (typeof canvas.toBlob !== 'function') {
            reject(new Error('浏览器不支持图片导出'));
            return;
        }
        canvas.toBlob((blob) => {
            if (blob) resolve(blob);
            else reject(new Error('译图编码失败'));
        }, 'image/png');
    });
}

async function exportHybridCompositeBlob(request: HybridCompositeExportRequest): Promise<Blob> {
    const {image, plan, width, height, patchBitmaps, signal} = request;
    const doc = image.ownerDocument;
    const renderSource = async (source: HTMLImageElement): Promise<Blob> => {
        const canvas = doc.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            canvas.width = 0;
            canvas.height = 0;
            throw new Error('浏览器不支持图片导出');
        }
        try {
            synthesizeCompositeCanvas(ctx, width, height, source, plan, patchBitmaps);
            return await canvasToPngBlob(canvas);
        } finally {
            canvas.width = 0;
            canvas.height = 0;
        }
    };
    const renderFromAuthorizedFetch = async (): Promise<Blob> => {
        const dataUrl = await readAuthorizedImage(image, {signal});
        if (signal?.aborted) throw createImageAbortError();
        const corsImage = await loadImage(dataUrl, signal ?? new AbortController().signal);
        return renderSource(corsImage);
    };
    if (shouldBypassCanvasForCrossOrigin(image)) {
        return renderFromAuthorizedFetch();
    }
    try {
        return await renderSource(image);
    } catch (error) {
        if (error instanceof Error && error.name === 'SecurityError') {
            return renderFromAuthorizedFetch();
        }
        throw error;
    }
}

async function mountHybridRenderPlan(
    state: ImageTranslationState,
    renderPlan: ImageRenderPlan,
    identity: string,
    controller: AbortController,
): Promise<HybridCompositorHandle | null> {
    const compositor = createHybridCompositor(state.image, {
        theme: resolveControlTheme(),
        enableHitLayer: true,
        managedByRuntime: true,
        onExportComposite: exportHybridCompositeBlob,
        onAutoDestroy: () => {
            if (getHybridCompositor(state) === compositor) {
                setHybridCompositor(state, undefined);
                attachHybridCompositorToOverlay(state, undefined);
                syncImageOverlayTranslatedAttribute();
            }
        },
    });
    try {
        await compositor.updatePlan(renderPlan);
    } catch (error) {
        compositor.destroy();
        throw error;
    }
    if (!requestIsCurrent(state, controller)) {
        compositor.destroy();
        return null;
    }
    if (configurationIdentity(state.manga) !== identity) {
        compositor.destroy();
        throw new Error(IMAGE_SETTINGS_CHANGED_MESSAGE);
    }
    return compositor;
}

function finalizeTranslatedImageState(
    state: ImageTranslationState,
    result: Awaited<ReturnType<typeof translateImageInExtension>>,
    identity: string,
    controller: AbortController,
    page: ReturnType<typeof compressMangaPage> | undefined,
    translatedImage: ImageTranslationState['translatedImage'],
    hybridCompositor?: HybridCompositorHandle | null,
    renderPlanSourceUrl?: string,
    persistRenderPlan = true,
): void {
    if (!requestIsCurrent(state, controller)) {
        hybridCompositor?.destroy();
        if (translatedImage?.tagName === 'CANVAS') {(translatedImage as HTMLCanvasElement).width = 0; (translatedImage as HTMLCanvasElement).height = 0;}
        return;
    }
    // 设置在途中变化时不能将旧请求当成新配置的结果；保留原图并让用户直接重试。
    if (configurationIdentity(state.manga) !== identity) {
        hybridCompositor?.destroy();
        if (translatedImage?.tagName === 'CANVAS') {(translatedImage as HTMLCanvasElement).width = 0; (translatedImage as HTMLCanvasElement).height = 0;}
        throw new Error(IMAGE_SETTINGS_CHANGED_MESSAGE);
    }
    state.resultIdentity = identity;
    if (hybridCompositor) {
        releaseSurface(state);
        setHybridCompositor(state, hybridCompositor);
        attachHybridCompositorToOverlay(state, hybridCompositor);
        state.translatedImage = null;
    } else {
        setHybridCompositor(state, undefined);
        attachHybridCompositorToOverlay(state, undefined);
        state.translatedImage = translatedImage;
    }
    state.imageUnchanged = result.imageUnchanged === true;
    state.unchangedReason = result.unchangedReason;
    state.retryWhenSegmentationReady = result.retryWhenSegmentationReady;
    state.lines = result.lines;
    if (state.manga && page && config.useCache) saveLightResult(state, page, identity);
    if (hybridCompositor && result.renderPlan && !state.manga && config.useCache && renderPlanSourceUrl) {
        const hasPartialFailure = result.lines.some((line) => line.translationFailed);
        const renderPlanEntry = {
            renderPlan: result.renderPlan,
            lines: result.lines,
            imageUnchanged: false,
            ...(result.unchangedReason ? {unchangedReason: result.unchangedReason} : {}),
            ...(result.retryWhenSegmentationReady ? {retryWhenSegmentationReady: true as const} : {}),
        };
        saveCachedRenderPlan(renderPlanSourceUrl, identity, renderPlanEntry);
        if (persistRenderPlan && !hasPartialFailure) void storePersistentRenderPlan(renderPlanSourceUrl, renderPlanEntry);
    } else if (!hybridCompositor) {
        cacheResult(state, identity);
    }
    showTranslatedImage(state);
}

async function applyCachedRenderPlan(
    state: ImageTranslationState,
    cachedPlan: NonNullable<ReturnType<typeof getCachedRenderPlan>>,
    identity: string,
    sourceUrl: string,
    controller: AbortController,
): Promise<void> {
    const compositor = await mountHybridRenderPlan(state, cachedPlan.renderPlan, identity, controller);
    if (!compositor) return;
    finalizeTranslatedImageState(
        state,
        {
            image: '',
            lines: cachedPlan.lines,
            renderPlan: cachedPlan.renderPlan,
            ...(cachedPlan.unchangedReason ? {unchangedReason: cachedPlan.unchangedReason} : {}),
            ...(cachedPlan.retryWhenSegmentationReady ? {retryWhenSegmentationReady: true as const} : {}),
        },
        identity,
        controller,
        undefined,
        null,
        compositor,
        sourceUrl,
        false,
    );
}

async function reuseCachedRenderPlan(
    state: ImageTranslationState,
    cachedPlan: NonNullable<ReturnType<typeof getCachedRenderPlan>>,
    identity: string,
    sourceUrl: string,
): Promise<void> {
    clearStateErrorFields(state);
    const controller = new AbortController();
    state.abortController = controller;
    setButtonState(state, 'loading', IMAGE_LOADING_MESSAGE, imageLoadingProgress('rendering'), 'rendering', false);
    try {
        await applyCachedRenderPlan(state, cachedPlan, identity, sourceUrl, controller);
    } catch (error) {
        handleTranslationError(state, controller, error);
    } finally {
        if (state.abortController === controller) state.abortController = null;
    }
}

function handleTranslationError(state: ImageTranslationState, controller: AbortController, error: unknown): void {
    if (!requestIsCurrent(state, controller)) return;
    controller.abort();
    const message = error instanceof Error ? error.message : String(error);
    if (message === IMAGE_SETTINGS_CHANGED_MESSAGE) {
        setSettingsChangedError(state);
        runtimeStore.hooks.scheduleIdleStateRemoval(state);
        return;
    }
    state.localFailure = imageTranslationFailureCode(error);
    state.errorDetails = message;
    if (state.localFailure) {
        state.retryPrimary = undefined;
        setButtonState(state, 'error', imageLocalFailureMessage(state.localFailure));
    } else {
        const diagnostic = diagnoseFailure(error, {online: typeof navigator === 'undefined' ? undefined : navigator.onLine});
        const isLocalImageStage = /^(?:图片|译图)/u.test(message);
        state.retryPrimary = RETRY_PRIMARY_DIAGNOSTIC_CODES.has(diagnostic.code) || TRANSIENT_LOCAL_IMAGE_ERROR_RE.test(message);
        if (diagnostic.code !== 'unknown' && !isLocalImageStage) {
            const copy = getDiagnosticText(diagnostic, config.uiLanguage);
            const heading = /[\u4e00-\u9fff]/u.test(message) ? message : copy.title;
            setButtonState(state, 'error', `${heading} · ${copy.detail}`);
        } else {
            setButtonState(state, 'error', `图片翻译失败：${message}`);
        }
    }
    runtimeStore.hooks.scheduleIdleStateRemoval(state);
}

async function performImageTranslation(state: ImageTranslationState): Promise<void> {
    if (state.phase === 'loading' || !state.image.isConnected || !imageTranslationAllowed(state.manga === true)) return;
    const forceRetranslate = forceRetranslateStates.delete(state);
    state.hoverEntry = false;
    if (sourceIdentity(state.image) !== state.sourceIdentity || !presentationMatchesSource(state.image, state.presentation)) {
        runtimeStore.hooks.invalidateSource(state);
    }
    clearHoverTimer(state);
    const identity = configurationIdentity(state.manga);
    const sourceUrl = state.image.currentSrc || state.image.src;
    const currentReusable = !forceRetranslate && state.resultIdentity === identity
        && Boolean(state.translatedImage || getHybridCompositor(state) || state.manga || state.imageUnchanged);
    const cached = forceRetranslate ? undefined : runtimeStore.resultCache.get(state.image);
    const cachedReusable = !forceRetranslate && config.useCache && cached?.sourceIdentity === state.sourceIdentity && cached.configurationIdentity === identity;
    const cachedPlan = !forceRetranslate && !state.manga ? getCachedRenderPlan(sourceUrl, identity) : undefined;
    const retained = currentReusable
        ? state
        : cachedReusable
            ? cached
            : cachedPlan
                ? {lines: cachedPlan.lines, translatedImage: null, retryWhenSegmentationReady: cachedPlan.retryWhenSegmentationReady}
                : undefined;
    let retryWithResource = false;
    if (!state.manga && retained?.retryWhenSegmentationReady) {
        const probe = await probeRetainedSegmentation(state, retained, identity);
        if (probe === 'abort') return;
        retryWithResource = probe === 'retry';
    }
    if (!retryWithResource && applySyncReuseCandidate(state, identity, currentReusable, cachedReusable, cached)) return;
    if (!retryWithResource && cachedPlan) {
        await reuseCachedRenderPlan(state, cachedPlan, identity, sourceUrl);
        return;
    }
    if (!forceRetranslate && state.manga && lightResult(state.image)) {
        setButtonState(state, 'loading', IMAGE_LOADING_MESSAGE, imageLoadingProgress('rendering'), 'rendering', false);
        await warmMangaPage(state.image, {allowInactive: true});
        // Re-read state after await because warmMangaPage mutates state.phase asynchronously.
        const current = runtimeStore.states.get(state.image);
        if (current === state && current.phase === 'loading') {
            if (config.useCache && lightResult(state.image)) {
                restoreImageTranslation(state);
                return;
            }
        } else {
            return;
        }
    }
    deleteCachedResult(state.image);
    state.imageUnchanged = false; state.unchangedReason = undefined; state.retryWhenSegmentationReady = undefined;
    const sourceLanguage = state.manga ? mangaSourceLanguage() : config.from;
    clearStateErrorFields(state);
    const controller = new AbortController();
    state.abortController = controller;
    const tracker = createTranslationProgressTracker(state, controller);
    controller.signal.addEventListener('abort', tracker.clearPreparingReveal, {once: true});
    setButtonState(state, 'loading', IMAGE_LOADING_MESSAGE, tracker.initialProgress, undefined, false);
    try {
        state.waitingForImage = !state.image.complete;
        await withTimeout(waitForImageReady(state.image, controller.signal), IMAGE_READ_TIMEOUT_MS, '图片加载超时', controller.signal);
        state.waitingForImage = false;
        if (!requestIsCurrent(state, controller)) return;
        const activeSourceUrl = state.image.currentSrc || state.image.src;
        if (!state.manga && !forceRetranslate && !retryWithResource && config.useCache !== false) {
            let persistentPlan = await lookupPersistentRenderPlan(activeSourceUrl, identity);
            if (!requestIsCurrent(state, controller)) return;
            if (configurationIdentity(state.manga) !== identity) throw new Error(IMAGE_SETTINGS_CHANGED_MESSAGE);
            if (persistentPlan?.retryWhenSegmentationReady) {
                const ready = await probeOptionalSegmentationReady(controller.signal).catch(() => false);
                if (!requestIsCurrent(state, controller)) return;
                if (configurationIdentity(state.manga) !== identity) throw new Error(IMAGE_SETTINGS_CHANGED_MESSAGE);
                if (ready) persistentPlan = undefined;
            }
            if (persistentPlan) {
                tracker.advanceToRendering();
                await applyCachedRenderPlan(state, persistentPlan, identity, activeSourceUrl, controller);
                return;
            }
        }
        const pageTitle = getPageSourceTitle();
        const pageContext = collectImagePageContext(state.image, pageTitle);
        const translateOptions = {
            ...(state.manga ? {manga: true} : {preferRenderPlan: true}),
            ...(pageContext ? {pageContext} : {}),
            ...(forceRetranslate ? {forceRetranslate: true, bypassTranslationCache: true} : {}),
            signal: controller.signal,
            timeoutMs: state.manga ? 300_000 : IMAGE_TRANSLATION_TIMEOUT_MS,
            onProgress: tracker.onProgress,
        };
        let result: Awaited<ReturnType<typeof translateImageInExtension>>;
        if (shouldBypassCanvasForCrossOrigin(state.image)) {
            result = await withImageSourceAuthorization(state.image, activeSourceUrl, controller.signal, async (sourceAuth) => {
                try {
                    return await translateImageInExtension('', sourceLanguage, pageTitle, {
                        ...translateOptions,
                        srcUrl: activeSourceUrl,
                        sourceAuth,
                        requestId: sourceAuth,
                    });
                } catch (error) {
                    if (controller.signal.aborted || !isLegacyMissingImageError(error)) throw error;
                    const fetched = await withTimeout(
                        fetchImageInExtension(activeSourceUrl, {signal: controller.signal, requestId: sourceAuth, timeoutMs: IMAGE_READ_TIMEOUT_MS}),
                        IMAGE_READ_TIMEOUT_MS, '图片读取超时', controller.signal,
                    );
                    if (!requestIsCurrent(state, controller)) throw createImageAbortError();
                    return translateImageInExtension(fetched, sourceLanguage, pageTitle, translateOptions);
                }
            });
        } else {
            const imageData = await withTimeout(
                getImageData(state.image, {signal: controller.signal, timeoutMs: IMAGE_READ_TIMEOUT_MS}),
                IMAGE_READ_TIMEOUT_MS, '图片读取超时', controller.signal,
            );
            if (!requestIsCurrent(state, controller)) return;
            result = await translateImageInExtension(imageData, sourceLanguage, pageTitle, translateOptions);
        }
        tracker.clearPreparingReveal();
        if (!requestIsCurrent(state, controller)) return;
        if (state.manga && result.lines.length === 0 && configurationIdentity(state.manga) === identity) {
            applyEmptyMangaTranslationResult(state, identity);
            return;
        }
        tracker.advanceToRendering();
        const page = result.mangaPatches ? compressMangaPage(result.mangaPatches, result.lines) : undefined;
        if (!page && result.renderPlan) {
            try {
                const compositor = await mountHybridRenderPlan(state, result.renderPlan, identity, controller);
                if (!compositor) return;
                finalizeTranslatedImageState(state, result, identity, controller, undefined, null, compositor, activeSourceUrl);
                return;
            } catch (error) {
                if (!requestIsCurrent(state, controller) || configurationIdentity(state.manga) !== identity || !result.image) {
                    throw error;
                }
            }
        }
        const translatedImage = page
            ? (page.patches.length ? await composeMangaPage(state.image, page, controller.signal) : null)
            : result.imageUnchanged ? null : await withTimeout(loadImage(result.image, controller.signal), IMAGE_READ_TIMEOUT_MS, '译图加载超时', controller.signal);
        finalizeTranslatedImageState(state, result, identity, controller, page, translatedImage);
    } catch (error) {
        handleTranslationError(state, controller, error);
    } finally {
        tracker.clearPreparingReveal();
        controller.signal.removeEventListener('abort', tracker.clearPreparingReveal);
        if (state.abortController === controller) {state.waitingForImage = false; state.abortController = null;}
    }
}

export function translateImage(state: ImageTranslationState): Promise<void> {
    if (state.queuedTranslation) return state.queuedTranslation.promise;
    const manga = state.manga === true, source = sourceIdentity(state.image), identity = configurationIdentity(manga);
    const previous = state.translationTask;
    if (previous) {
        if (state.phase === 'loading' && !previous.invalidated && previous.manga === manga && previous.source === source && previous.identity === identity
            && presentationMatchesSource(state.image, state.presentation)) return previous.promise;
        // 漫画交接在 translateMangaImage 中等待；普通单图沿用取消后可立即重试的行为。
        if (!previous.invalidated) restoreImageTranslation(state);
        if (manga) {
            const generation = state.translationGeneration;
            const queued = {promise: Promise.resolve()};
            const start = () => {
                if (state.queuedTranslation !== queued || runtimeStore.states.get(state.image) !== state || state.translationGeneration !== generation || !state.image.isConnected
                    || state.manga !== true || sourceIdentity(state.image) !== source || configurationIdentity(true) !== identity
                    || runtimeStore.mangaReader?.status().active) {
                    // 来源或状态可能在布局通知前变化，不能留下无人持有的等待提示。
                    if (state.queuedTranslation === queued && runtimeStore.states.get(state.image) === state) restoreImageTranslation(state);
                    return;
                }
                state.queuedTranslation = undefined;
                setButtonState(state, 'idle', '翻译图片');
                return translateImage(state);
            };
            queued.promise = previous.promise.then(start, start);
            state.queuedTranslation = queued;
            setButtonState(state, 'loading', IMAGE_QUEUED_MESSAGE);
            return queued.promise;
        }
    }
    if (sourceIdentity(state.image) !== state.sourceIdentity || !presentationMatchesSource(state.image, state.presentation)) {
        runtimeStore.hooks.invalidateSource(state);
    }
    let resolve!: () => void, reject!: (reason: unknown) => void;
    const promise = new Promise<void>((yes, no) => {resolve = yes; reject = no;});
    const task = {promise, invalidated: false, manga, source: sourceIdentity(state.image), identity: configurationIdentity(manga)};
    state.translationTask = task;
    runtimeStore.imageInFlight.set(state.image, task);
    void performImageTranslation(state).finally(() => {
        if (state.translationTask === task) state.translationTask = undefined;
        if (runtimeStore.imageInFlight.get(state.image) === task) runtimeStore.imageInFlight.delete(state.image);
    }).then(resolve, reject);
    return promise;
}

export async function translateMangaImage(image: HTMLImageElement): Promise<void | 'deferred'> {
    const state = runtimeStore.states.get(image) || runtimeStore.hooks.createState(image);
    // 不兼容的旧请求（含节点重连或换源前尚未结算的同图任务）须先取消并等待；普通单图的取消回调仍能看到原来的模式。
    const previous = state.translationTask ?? runtimeStore.imageInFlight.get(image);
    if (previous && (previous.invalidated || !previous.manga || previous.source !== sourceIdentity(image)
        || previous.identity !== configurationIdentity(true) || !presentationMatchesSource(image, state.presentation))) {
        if (state.translationTask === previous && !previous.invalidated) restoreImageTranslation(state);
        const reader = runtimeStore.mangaReader;
        await previous.promise.catch(() => undefined);
        // 仅同图同源同配置的漫画暂停重开在旧请求结束后可立即重排队；其余场景先同步关闸并重新发现。
        const sameMangaResume = previous.manga && runtimeStore.states.get(image) === state && image.isConnected
            && runtimeStore.mangaStatus.active && !document.hidden && sourceIdentity(image) === previous.source
            && configurationIdentity(true) === previous.identity && presentationMatchesSource(image, state.presentation);
        if (!sameMangaResume && runtimeStore.mangaReader === reader) reader?.deferForRefresh();
        return 'deferred';
    }
    if (!state.manga && (state.translatedImage || getHybridCompositor(state))) restoreImageTranslation(state);
    state.manga = true;
    state.mangaOriginalShown = false;
    if (state.mangaQueuedRetry && !state.abortController) {state.mangaQueuedRetry = false; state.phase = 'idle';}
    runtimeStore.hooks.setStateHovered(state, runtimeStore.pointerImage === image);
    await translateImage(state);
}

/** 漫画中的显式单页操作也由会话排队，重试进度、错误和暂停保持同一所有权。 */
export function requestImageTranslation(state: ImageTranslationState): void {
    if (state.manga && runtimeStore.mangaReader?.status().active) {
        if (document.hidden || runtimeStore.mangaReader.retry(state.image)) return;
    }
    if (state.mangaQueuedRetry && !state.abortController) {state.mangaQueuedRetry = false; state.phase = 'idle';}
    void translateImage(state);
}

/** 同步交接已完成的漫画结果；不能因其他页在推理而让用户等待或重新识别。 */
export function reuseMangaImage(image: HTMLImageElement): boolean {
    const state = runtimeStore.states.get(image);
    if (state?.phase === 'loading' || !image.isConnected || !imageTranslationAllowed(true)) return false;
    if (state && (sourceIdentity(image) !== state.sourceIdentity || !presentationMatchesSource(image, state.presentation))) return false;
    const identity = configurationIdentity(true);
    if (state && sourceIdentity(image) === state.sourceIdentity && presentationMatchesSource(image, state.presentation) && state.resultIdentity === identity) {
        state.mangaOriginalShown = false;
        runtimeStore.hooks.setStateHovered(state, runtimeStore.pointerImage === image);
        showTranslatedImage(state);
        return true;
    }
    const cached = runtimeStore.resultCache.get(image);
    if (!config.useCache || !cached || cached.sourceIdentity !== sourceIdentity(image) || cached.configurationIdentity !== identity) return false;
    const current = state || runtimeStore.hooks.createState(image);
    current.manga = true; current.mangaOriginalShown = false;
    runtimeStore.hooks.setStateHovered(current, runtimeStore.pointerImage === image);
    current.resultIdentity = identity; current.translatedImage = cached.translatedImage;
    current.imageUnchanged = cached.imageUnchanged; current.unchangedReason = cached.unchangedReason; current.lines = cached.lines;
    runtimeStore.resultCache.delete(image); runtimeStore.resultCache.set(image, cached);
    showTranslatedImage(current);
    return true;
}

export function watchTranslationConfiguration(): () => void {
    // 生产环境 config 是普通对象（需 subscribeConfig），测试夹具可能使用 Vue reactive 代理（需 watch）；
    // 两者共用指纹去重回调，确保任一路径变更都能立即失效缓存与在途任务且不重复触发。
    let lastFingerprint = readTranslationConfigurationFingerprint(config);
    const handleChange = (source = config) => {
        const nextFingerprint = readTranslationConfigurationFingerprint(source);
        if (nextFingerprint === lastFingerprint) return;
        lastFingerprint = nextFingerprint;
        runtimeStore.configurationRevision += 1;
        runtimeStore.singleImageSameLanguageAttempt = null;
        dismissSameLanguageNotice('image');
        clearMangaCache();
        void clearPersistentRenderPlanCache();
        for (const state of runtimeStore.activeStates) {
            if (!state.abortController && !(state.phase === 'loading' && state.translationTask)) continue;
            state.abortController?.abort();
            invalidateTranslationTask(state);
            state.abortController = null;
            state.waitingForImage = false;
            setSettingsChangedError(state);
        }
        runtimeStore.mangaReader?.schedule();
    };
    const stopSubscription = subscribeConfig(handleChange);
    const stopReactiveWatch = watch(() => readTranslationConfigurationFingerprint(config), () => handleChange(config), {flush: 'sync'});
    return () => {
        stopSubscription();
        stopReactiveWatch();
    };
}
