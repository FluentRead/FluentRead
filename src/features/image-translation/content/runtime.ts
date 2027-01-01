/**
 * @file src/features/image-translation/content/runtime.ts
 * 文件职责：实现网页图片翻译的独立悬浮/右键入口、可信目标快照、异步请求所有权和单图及漫画连续模式的原图/译图切换，保持宿主图片与响应式图片资源不变。
 * 主要内容：作为内容运行时的公共入口与组装根，衔接 runtimeState、runtimeImageData、runtimeOverlay、runtimeCache、runtimeTranslation、runtimeInteraction 与漫画各载体控制器，提供挂载、卸载、右键翻译、漫画连续会话切换/重试/订阅、无损原图对照与阅读候选查询能力。
 * 模块边界：识别、文本翻译、图像修复与本地模型管理位于 background/services，控件交互由 controls 提供，图片读取/覆盖层/缓存/交互/翻译执行拆分在同目录子模块中。
 */
import {IMAGE_QUEUED_MESSAGE} from '../progress';
import {config, subscribeConfig} from '@/src/services/config/store';
import {normalizeUiLanguage, translateLegacyText} from '@/src/core/i18n';
import {renderWithUiLanguageBundle} from '@/src/platform/i18n/uiLanguageBundles';
import {translateImageInExtension} from '@/src/features/image-translation/runtime/content/client';
import {getPageSourceTitle} from '@/src/features/full-page-translation/public';
import type {ImageViewport} from '@/src/shared/image/types';
import {resolveImagePresentation, resolveMangaPresentationBounds, presentationMatchesSource, type ImagePresentation} from './presentation';
import {isOpenImageViewer, samePreviewImage, samePreviewResource} from './imagePreview';
import {createImageControls, IMAGE_CONTROLS_CSS} from './controls';
import {isImageHoverEligible} from './hoverEligibility';
import {createMangaReader} from './mangaReader';
import {createMangaReadingSnapshots, prepareMangaReadingLines} from './mangaReadingSnapshots';
import type {MangaReadingList, MangaReadingResult, MangaReadingSource} from './mangaReadingCoordinator';
import type {MangaTranslationStatus} from './mangaSession';
import {imageLoadTracker} from './imageLoads';
import {resolveMangaSite} from '@/src/core/config/manga';
import {createMangaCanvas} from './mangaCanvas';
import {createMangaBackground} from './mangaBackground';
import {createMangaImageSegments, type MangaImageSegment} from './mangaImageSegments';
import {
    cancelPointerMoveFrame,
    clearHoverTimer,
    clearPointerRevealTimer,
    CLIPPING_OVERFLOW_VALUES,
    configurationIdentity,
    IMAGE_BITMAP_CSS,
    IMAGE_TRANSLATION_OVERLAY,
    IMAGE_TRANSLATION_ROOT,
    imageTranslationAllowed,
    invalidateTranslationTask,
    mangaSourceLanguage,
    MIN_IMAGE_HEIGHT,
    MIN_IMAGE_WIDTH,
    notifyMangaListener,
    openImageTranslationSettings,
    placeImageOverlayRoot,
    removeImageOverlayRoot,
    resolveControlTheme,
    restoreOriginalImage,
    runtimeStore,
    sourceIdentity,
    syncImageOverlayTranslatedAttribute,
    translatedImageMessage,
    withConfigurationIdentityFrame,
    type ImageTranslationState,
} from './runtimeState';
import {getImageData, readAuthorizedImage, readPageImageInCors} from './runtimeImageData';
import {getOverlayHybridCompositor, updateOverlayPosition} from './runtimeOverlay';
import {
    cacheResult,
    clearMangaCache,
    deleteCachedRenderPlan,
    deleteCachedResult,
    forgetLightResult,
    getHybridCompositor,
    prepareMangaCachedImages,
    releaseSurface,
    trimFastCache,
} from './runtimeCache';
import {
    markForceRetranslate,
    publishMangaStatus,
    requestImageTranslation,
    restoreImageTranslation,
    restoreMangaImage,
    reuseMangaImage,
    setButtonState,
    setMangaPeekOriginal,
    showTranslatedImage,
    translateMangaImage,
    watchTranslationConfiguration,
} from './runtimeTranslation';
import {
    beginPendingPreview,
    clearPendingPreview,
    contextMenuImageAllowed,
    handleImageContextMenu,
    handleImagePreviewClick,
    handlePointerMove,
    handlePointerOut,
    handlePointerOver,
    pointerRemainsOnImage,
    scheduleOverlayPositionUpdate,
    scheduleViewportLayout,
    syncLayoutObservation,
    updateImagePreview,
} from './runtimeInteraction';

export {readPageImageInCors, getImageData, setMangaPeekOriginal};

/** 漫画入口注册可信点击动作；卸载时只撤销自己的注册。 */
export function registerMangaReadingOpener(opener: (event: MouseEvent) => boolean): () => void {
    runtimeStore.mangaReadingOpener = opener;
    return () => {if (runtimeStore.mangaReadingOpener === opener) runtimeStore.mangaReadingOpener = undefined;};
}
const openMangaReading = (event: MouseEvent) => runtimeStore.mangaReadingOpener?.(event) ?? false;

/** 仅豁免扩展实际持有的阅读层，不信任页面可伪造的标记属性。 */
export function registerMangaReadingOverlayHost(host: HTMLElement): () => void {
    const owner = {host};
    runtimeStore.mangaReadingOverlay = owner;
    return () => {if (runtimeStore.mangaReadingOverlay === owner) runtimeStore.mangaReadingOverlay = null;};
}

export function subscribeMangaTranslation(listener: (status: MangaTranslationStatus) => void): () => void {
    runtimeStore.mangaListeners.add(listener);
    notifyMangaListener(listener, runtimeStore.mangaStatus);
    return () => {runtimeStore.mangaListeners.delete(listener);};
}

export function toggleMangaTranslation(): boolean {
    const toggled = runtimeStore.mangaReader?.toggle() ?? false;
    // 连续会话接管时撤销单页等待；新会话按自己的队列重新判断当前页。
    if (toggled && runtimeStore.mangaReader?.status().active) {
        runtimeStore.activeStates.forEach((state) => {
            if (state.queuedTranslation) restoreImageTranslation(state);
        });
    }
    return toggled;
}

/** 一键重试当前漫画会话中的全部失败页面，回到同一受控并发队列。 */
export function retryFailedMangaTranslation(): number {
    return runtimeStore.mangaReader?.retryFailed() ?? 0;
}

function ensureImageOverlayRoot(): HTMLDivElement {
    if (runtimeStore.imageOverlayContainer && runtimeStore.imageOverlayHost) {
        placeImageOverlayRoot();
        return runtimeStore.imageOverlayContainer;
    }
    const host = document.createElement('div');
    host.id = IMAGE_TRANSLATION_ROOT;
    host.setAttribute('data-fluent-read-ui', 'image-translation');
    host.style.cssText = [
        'all: initial !important', 'position: fixed !important', 'inset: 0 !important',
        'width: 100vw !important', 'height: 100vh !important',
        'pointer-events: none !important', 'z-index: 2147483645 !important',
    ].join(';');
    const shadow = host.attachShadow({mode: 'closed'});
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; position: fixed; inset: 0; width: 100vw; height: 100vh; pointer-events: none; z-index: 2147483645; }
      .${IMAGE_TRANSLATION_OVERLAY} { position: fixed !important; overflow: hidden !important; pointer-events: none !important; box-sizing: border-box !important; }
      ${IMAGE_BITMAP_CSS}
      ${IMAGE_CONTROLS_CSS}
    `;
    const container = document.createElement('div');
    shadow.append(style, container);
    document.documentElement.appendChild(host);
    runtimeStore.imageOverlayHost = host;
    runtimeStore.imageOverlayContainer = container;
    return container;
}

const scheduleViewportChange = () => scheduleViewportLayout(false);
const scheduleViewportScroll = () => scheduleViewportLayout(true);

function scheduleIdleStateRemoval(state: ImageTranslationState): void {
    clearHoverTimer(state);
    if (state.phase !== 'idle' || state.hovered || state.translatedImage || getHybridCompositor(state) || runtimeStore.imagePreview?.state === state) return;
    state.hoverTimer = window.setTimeout(() => {
        state.hoverTimer = null;
        if (state.phase === 'idle' && !state.hovered) removeState(state);
    }, 180);
}

function setStateHovered(state: ImageTranslationState, hovered: boolean): void {
    state.hovered = hovered;
    state.controls.setHovered(hovered);
    if (hovered) clearHoverTimer(state);
    else scheduleIdleStateRemoval(state);
}

function removeState(state: ImageTranslationState): void {
    clearHoverTimer(state);
    state.abortController?.abort();
    invalidateTranslationTask(state);
    state.abortController = null;
    restoreOriginalImage(state);
    state.resizeObserver?.disconnect();
    if (state.imageLoadHandler) {
        state.image.removeEventListener('load', state.imageLoadHandler);
        state.image.removeEventListener('error', state.imageLoadHandler);
    }
    state.controls.dispose();
    state.overlay.remove();
    runtimeStore.activeStates.delete(state);
    if (runtimeStore.imagePreview?.state === state) {
        const preview = runtimeStore.imagePreview;
        runtimeStore.imagePreview = null;
        placeImageOverlayRoot();
        if (runtimeStore.mounted && !runtimeStore.pendingPreview && !state.image.isConnected && state.phase === 'translated'
            && state.translatedImage === preview.bitmap && preview.revision === runtimeStore.configurationRevision && isOpenImageViewer(preview.viewer)) {
            beginPendingPreview({
                sourceImage: state.image, resource: preview.resource, bitmap: preview.bitmap,
                lines: state.lines, existingViewers: new Set(), viewer: preview.viewer, revision: preview.revision,
            });
        }
    }
    syncLayoutObservation();
    if (runtimeStore.states.get(state.image) === state) runtimeStore.states.delete(state.image);
    syncImageOverlayTranslatedAttribute();
    if (!state.image.isConnected) {deleteCachedResult(state.image); forgetLightResult(state.image);}
    releaseSurface(state);
}

function setPresentation(state: ImageTranslationState, presentation: ImagePresentation): void {
    const previous = state.presentation;
    if (previous.element !== presentation.element && state.resizeObserver) {
        state.resizeObserver.unobserve?.(previous.element);
        state.resizeObserver.observe(presentation.element);
    }
    state.presentation = presentation;
}

function invalidateSource(state: ImageTranslationState): void {
    forgetLightResult(state.image);
    deleteCachedResult(state.image);
    state.sourceIdentity = sourceIdentity(state.image);
    runtimeStore.warming.get(state.image)?.controller.abort();
    state.abortController?.abort();
    invalidateTranslationTask(state);
    state.abortController = null;
    state.waitingForImage = false;
    restoreOriginalImage(state);
    setPresentation(state, resolveImagePresentation(state.image));
    releaseSurface(state);
    state.lines = [];
    state.resultIdentity = null;
    state.imageUnchanged = false;
    state.mangaOriginalShown = false;
    state.mangaQueuedRetry = false;
    state.peekingOriginal = false;
    state.localFailure = undefined;
    state.errorDetails = undefined;
    state.errorPrimaryAction = undefined;
    state.errorShowServiceSettings = undefined;
    state.controls.setLines([]);
    setButtonState(state, 'idle', '翻译图片');
    scheduleIdleStateRemoval(state);
}

function syncImageSource(state: ImageTranslationState): void {
    const identity = sourceIdentity(state.image);
    const preview = runtimeStore.imagePreview;
    const image = state.image;
    const variantLoading = preview?.state === state && preview.variantLoading;
    if (identity === state.sourceIdentity && !(variantLoading && image.complete)) return;
    if (preview?.state === state && state.phase === 'translated' && state.translatedImage === preview.bitmap
        && preview.revision === runtimeStore.configurationRevision && state.presentation.kind === 'image'
        && !image.getAttribute('srcset') && !image.closest('picture')
        && (image.src !== preview.declaredSrc || preview.variantLoading)) {
        const hostname = image.ownerDocument.location?.hostname || '';
        const current = image.currentSrc;
        const sameDisplayedResource = image.complete ? samePreviewImage(preview.resource, image)
            : !current || samePreviewResource(preview.resource, current, hostname);
        if (sameDisplayedResource && samePreviewResource(preview.resource, image.src, hostname)) {
            // 已知的同一媒体尺寸变体可以保留显示权；重新载入同一 URL 与换图仍走正常失效。
            preview.declaredSrc = image.src;
            preview.variantLoading = !image.complete || Boolean(current && current !== image.src);
            if (state.sourceIdentity !== identity) {
                state.sourceIdentity = identity;
                if (state.resultIdentity) cacheResult(state, state.resultIdentity);
            }
            return;
        }
    }
    if (variantLoading && preview) preview.variantLoading = false;
    invalidateSource(state);
}

function exportTranslatedImageBlob(state: ImageTranslationState): Promise<Blob> | null {
    const compositor = getHybridCompositor(state);
    const surface = state.translatedImage;
    if (!compositor && !surface) return null;
    if (compositor) return compositor.exportCompositeBlob();
    if (surface!.tagName === 'CANVAS') {
        return new Promise<Blob>((resolve, reject) => {
            const canvas = surface as HTMLCanvasElement;
            if (typeof canvas.toBlob !== 'function') {reject(new Error('浏览器不支持图片导出')); return;}
            canvas.toBlob((blob) => {
                if (blob) resolve(blob);
                else reject(new Error('译图编码失败'));
            }, 'image/png');
        });
    }
    return fetch((surface as HTMLImageElement).src).then((response) => {
        if (!response.ok) throw new Error('译图读取失败');
        return response.blob();
    });
}

function createStateControls(image: HTMLImageElement) {
    return createImageControls({
        translate: (source) => translateLegacyText(source, normalizeUiLanguage(config.uiLanguage)),
        onWarning: openMangaReading,
        onAction: () => {
            const state = runtimeStore.states.get(image);
            if (!state || !imageTranslationAllowed(state.manga === true)) return;
            const compositor = getHybridCompositor(state);
            if (state.manga && state.phase === 'translated' && (state.translatedImage || compositor)) {
                state.mangaOriginalShown = !state.mangaOriginalShown;
                compositor?.showOriginal(state.mangaOriginalShown);
                setButtonState(state, 'translated', translatedImageMessage(state, Boolean(state.translatedImage || compositor)));
                updateOverlayPosition(state);
                return;
            }
            if (state.phase === 'translated' || state.phase === 'loading') restoreImageTranslation(state);
            else requestImageTranslation(state);
        },
        onPeekOriginal: (peeking) => {
            const state = runtimeStore.states.get(image);
            const compositor = state && getHybridCompositor(state);
            if (!state || state.manga || state.phase !== 'translated' || (!state.translatedImage && !compositor)) return;
            if (Boolean(state.peekingOriginal) === peeking) return;
            state.peekingOriginal = peeking;
            compositor?.showOriginal(peeking);
            updateOverlayPosition(state);
        },
        onRetranslate: () => {
            const state = runtimeStore.states.get(image);
            if (!state) return;
            const currentUrl = state.image.currentSrc || state.image.src;
            if (state.manga) {
                if (!imageTranslationAllowed(true) || (runtimeStore.mangaReader?.status().active && document.hidden)) return;
                state.mangaOriginalShown = false;
                forgetLightResult(state.image);
                deleteCachedResult(state.image);
                deleteCachedRenderPlan(currentUrl, configurationIdentity(true));
                state.resultIdentity = null;
                state.imageUnchanged = false;
                restoreOriginalImage(state);
                releaseSurface(state);
                state.mangaQueuedRetry = true;
                markForceRetranslate(state);
                setButtonState(state, 'loading', IMAGE_QUEUED_MESSAGE, undefined, undefined, false);
                requestImageTranslation(state);
                return;
            }
            if (!imageTranslationAllowed(false)) return;
            state.peekingOriginal = false;
            deleteCachedResult(state.image);
            deleteCachedRenderPlan(currentUrl, configurationIdentity(false));
            state.resultIdentity = null;
            state.imageUnchanged = false;
            state.retryWhenSegmentationReady = undefined;
            restoreOriginalImage(state);
            releaseSurface(state);
            state.lines = [];
            state.controls.setLines([]);
            markForceRetranslate(state);
            setButtonState(state, 'idle', '翻译图片');
            requestImageTranslation(state);
        },
        onDismiss: () => {const state = runtimeStore.states.get(image); if (state) removeState(state);},
        onInspect: () => {
            const current = runtimeStore.states.get(image);
            if (current && !current.controls.reader.hidden) runtimeStore.activeStates.forEach((state) => {if (state !== current) state.controls.hideReader();});
        },
        onSettings: (section) => {
            const state = runtimeStore.states.get(image);
            if (!state) return;
            void openImageTranslationSettings(section).catch(() => {
                if (runtimeStore.states.get(image) === state) {
                    state.localFailure = undefined;
                    state.errorDetails = undefined;
                    state.errorPrimaryAction = 'retry';
                    state.errorShowServiceSettings = false;
                    setButtonState(state, 'error', '无法打开设置，请从扩展菜单打开设置后重试');
                }
            });
        },
        onExportImage: () => {
            const state = runtimeStore.states.get(image);
            if (!state || state.phase !== 'translated') return;
            const blobPromise = exportTranslatedImageBlob(state);
            if (!blobPromise) return;
            void blobPromise.then((blob) => {
                const rawUrl = state.image.currentSrc || state.image.src || '';
                const base = rawUrl.split(/[?#]/u)[0]?.split('/').pop()?.replace(/\.[a-z0-9]{1,8}$/iu, '').replace(/[^a-z0-9_-]+/giu, '-').slice(0, 48) || '';
                const filename = base ? `fluentread-${base}-translated.png` : 'fluentread-translated.png';
                const objectUrl = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = objectUrl;
                link.download = filename;
                link.style.display = 'none';
                (document.body || document.documentElement).append(link);
                link.click();
                link.remove();
                window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
            }).catch(() => {
                if (runtimeStore.states.get(image) === state && state.phase === 'translated') {
                    setButtonState(state, 'translated', '导出译图失败，请重试');
                }
            });
        },
        onCopyImage: () => {
            const state = runtimeStore.states.get(image);
            if (!state || state.phase !== 'translated') return;
            const blobPromise = exportTranslatedImageBlob(state);
            if (!blobPromise) return;
            if (typeof ClipboardItem !== 'function' || typeof navigator.clipboard?.write !== 'function') {
                state.controls.flashCopyResult(false);
                return;
            }
            void blobPromise
                .then((blob) => navigator.clipboard.write([new ClipboardItem({'image/png': blob})]))
                .then(() => {
                    if (runtimeStore.states.get(image) === state && state.phase === 'translated') {
                        state.controls.flashCopyResult(true);
                    }
                })
                .catch(() => {
                    if (runtimeStore.states.get(image) === state && state.phase === 'translated') {
                        state.controls.flashCopyResult(false);
                    }
                });
        },
        onPrepare: () => {const state = runtimeStore.states.get(image); if (state) requestImageTranslation(state);},
        onLayoutChange: () => scheduleViewportChange(),
    });
}

function createState(image: HTMLImageElement, hoverEntry = false): ImageTranslationState {
    const overlay = document.createElement('div');
    overlay.className = IMAGE_TRANSLATION_OVERLAY;
    overlay.dataset.fluentReadImageTranslation = 'true';
    const controls = createStateControls(image);
    overlay.append(controls.feedback, controls.errorBadge, controls.element);
    ensureImageOverlayRoot().append(overlay, controls.reader);
    const state: ImageTranslationState = {
        image, presentation: resolveImagePresentation(image), overlay, controls, phase: 'idle', abortController: null, hovered: true, hoverEntry,
        hoverTimer: null, resizeObserver: null, imageLoadHandler: null,
        sourceIdentity: sourceIdentity(image), waitingForImage: false,
        lines: [], translatedImage: null, imageUnchanged: false, resultIdentity: null, sourceStyleLease: null,
    };
    state.imageLoadHandler = (event: Event) => {
        if (event.type === 'error') {
            if (runtimeStore.imagePreview?.state === state && runtimeStore.imagePreview.variantLoading) {
                runtimeStore.imagePreview.variantLoading = false;
                invalidateSource(state);
                scheduleViewportChange();
            }
            return;
        }
        imageLoadTracker.loaded(event);
        // 新源的首次 load 可能晚于 ready 和处理；共享版本只让真正重载或来源变化撤下结果。
        if (state.waitingForImage) state.sourceIdentity = sourceIdentity(image);
        else syncImageSource(state);
        scheduleViewportChange();
    };
    state.resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleViewportChange);
    state.resizeObserver?.observe(image);
    if (state.presentation.element !== image) state.resizeObserver?.observe(state.presentation.element);
    image.addEventListener('load', state.imageLoadHandler);
    image.addEventListener('error', state.imageLoadHandler);
    runtimeStore.states.set(image, state);
    runtimeStore.activeStates.add(state);
    syncLayoutObservation();
    controls.element.addEventListener('pointerenter', () => setStateHovered(state, true));
    controls.element.addEventListener('pointerleave', (event) => {
        if (runtimeStore.pointerImage === image
            && (controls.element.hidden || pointerRemainsOnImage(image, event as PointerEvent))) return;
        setStateHovered(state, false);
    });
    controls.element.addEventListener('focusin', () => setStateHovered(state, true));
    controls.element.addEventListener('focusout', (event) => {
        if (!(event.relatedTarget instanceof Node) || !controls.element.contains(event.relatedTarget)) {
            setStateHovered(state, false);
        }
    });
    setButtonState(state, 'idle', '翻译图片');
    updateOverlayPosition(state);
    return state;
}

function showImageButton(image: HTMLImageElement): void {
    if (!runtimeStore.mounted || !config.on || config.disableImageTranslator || image.closest('[data-fluent-read-ui]') || image.closest('video')) return;
    const existing = runtimeStore.states.get(image);
    if ((!existing || existing.phase === 'idle') && !isImageHoverEligible(image)) return;
    const rect = image.getBoundingClientRect();
    if (rect.width < MIN_IMAGE_WIDTH || rect.height < MIN_IMAGE_HEIGHT) return;
    const state = runtimeStore.states.get(image) || createState(image, true);
    setStateHovered(state, true);
    updateOverlayPosition(state);
}

function hideImageButton(image: HTMLImageElement): void {
    const state = runtimeStore.states.get(image);
    if (!state) return;
    setStateHovered(state, false);
}

runtimeStore.hooks = {
    createState,
    removeState,
    setPresentation,
    invalidateSource,
    syncImageSource,
    setStateHovered,
    scheduleIdleStateRemoval,
    showImageButton,
    hideImageButton,
    setButtonState,
    showTranslatedImage,
    restoreImageTranslation,
    syncLayoutObservation,
    scheduleOverlayPositionUpdate,
    beginPendingPreview,
    ensureImageOverlayRoot,
};

/** 后台只传递原生菜单动作；目标必须匹配本 document 最近一次可信右键的图片快照。 */
export function toggleContextMenuImage(srcUrl?: unknown, fallbackTarget?: HTMLImageElement | null): boolean {
    const captured = runtimeStore.contextImage;
    runtimeStore.contextImage = null;
    const target = captured
        ?? (fallbackTarget && fallbackTarget.isConnected ? {image: fallbackTarget, source: sourceIdentity(fallbackTarget)} : null);
    if (!runtimeStore.mounted || !contextMenuImageAllowed()
        || !target?.image.isConnected || sourceIdentity(target.image) !== target.source) return false;
    const image = target.image;
    if (typeof srcUrl === 'string' && srcUrl !== image.currentSrc && srcUrl !== image.src) return false;
    const state = runtimeStore.states.get(image) || createState(image);
    if (config.disableImageTranslator) {
        state.manga = true;
        setStateHovered(state, runtimeStore.pointerImage === image);
    }
    if (state.phase === 'translated') restoreImageTranslation(state);
    else requestImageTranslation(state);
    return true;
}

function createMangaReadingBridge() {
    const getSurfaceController = (kind: MangaReadingSource<HTMLElement | MangaImageSegment>['kind']) =>
        kind === 'canvas' ? runtimeStore.mangaCanvas : kind === 'background' ? runtimeStore.mangaBackground : runtimeStore.mangaSegments;
    return {
        version: (source: MangaReadingSource<HTMLElement | MangaImageSegment>) => {
            if (source.kind === 'image') {
                const state = runtimeStore.states.get(source.surface as HTMLImageElement);
                return state?.phase === 'translated' && state.resultIdentity === configurationIdentity(true) ? state.lines : undefined;
            }
            return getSurfaceController(source.kind)?.readingVersion(source.surface as never);
        },
        live: (source: MangaReadingSource<HTMLElement | MangaImageSegment>, waiting: boolean) => {
            if (source.kind !== 'image') {
                const controller = getSurfaceController(source.kind);
                if (!controller) return false;
                // 各载体必须明确提供无网络、副作用的来源查询。
                const surface = source.surface as never;
                const identity = controller.readingIdentity(surface);
                return identity === source.identity && controller.readingVisible(surface, identity, runtimeStore.mangaReadingOverlay?.host, waiting);
            }
            const image = source.surface as HTMLImageElement, state = runtimeStore.states.get(image);
            if ((!state || !state.manga) && !waiting) return false;
            const currentSource = sourceIdentity(image);
            if (!image.isConnected || !imageTranslationAllowed(true)
                || source.identity !== `${currentSource}:${configurationIdentity(true)}:${imageLoadTracker.revision(image)}`
                || (state?.manga && (state.sourceIdentity !== currentSource || !presentationMatchesSource(image, state.presentation)))) return false;
            const presentation = state?.manga ? state.presentation : resolveImagePresentation(image);
            const surface = presentation.element;
            if (!surface.isConnected || typeof document.elementsFromPoint !== 'function') return false;
            const rect = surface.getBoundingClientRect();
            let left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
            let top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
            for (let item: Element | null = surface; item; item = item.parentElement) {
                const style = getComputedStyle(item), opacity = item === surface && state?.manga && state.sourceStyleLease ? state.sourceStyleLease.computedOpacity : style.opacity;
                if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || opacity === '0') return false;
                if (item === document.documentElement || item === document.scrollingElement) continue;
                if (item !== surface) {
                    const x = CLIPPING_OVERFLOW_VALUES.has(style.overflowX), y = CLIPPING_OVERFLOW_VALUES.has(style.overflowY);
                    if (x || y) {
                        const clip = item.getBoundingClientRect();
                        if (x) {left = Math.max(left, clip.left); right = Math.min(right, clip.right);}
                        if (y) {top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom);}
                    }
                }
            }
            return right > left && bottom > top
                && resolveMangaPresentationBounds(surface, {left, top, right, bottom}, runtimeStore.imageOverlayHost, image, runtimeStore.mangaReadingOverlay?.host, (state ? getOverlayHybridCompositor(state)?.host : null) ?? null) !== null;
        },
        load: async (source: MangaReadingSource<HTMLElement | MangaImageSegment>, signal: AbortSignal): Promise<MangaReadingResult> => {
            if (source.kind !== 'image') return getSurfaceController(source.kind)?.readLines(source.surface as never, signal) ?? {status: 'unavailable'};
            const state = runtimeStore.states.get(source.surface as HTMLImageElement);
            if (!state || !state.manga) return {status: 'unavailable'};
            if (state.phase === 'loading') return {status: 'pending'};
            if (state.phase === 'error') return {status: 'error'};
            if (state.phase !== 'translated' || state.resultIdentity !== configurationIdentity(true)) return {status: 'unavailable'};
            const prepared = prepareMangaReadingLines(state.lines);
            if (prepared.status !== 'ready') return {status: prepared.status === 'overBudget' ? 'overBudget' : 'error'};
            return prepared.lines.length ? {status: 'ready', lines: prepared.lines} : {status: 'empty'};
        },
    };
}

function mountMangaSubsystems(readingSnapshots: ReturnType<typeof createMangaReadingSnapshots>): void {
    const translateSnapshot = (image: string, signal: AbortSignal, mangaViewport?: ImageViewport) => {
        const identity = configurationIdentity(true);
        const sourceLanguage = mangaSourceLanguage();
        return translateImageInExtension(image, sourceLanguage, getPageSourceTitle(), {
            manga: true, signal, timeoutMs: 300_000,
            ...(mangaViewport !== undefined ? {mangaViewport} : {}),
            onProgress: (stage, progress) => {
                if (signal.aborted || identity !== configurationIdentity(true) || !runtimeStore.mangaStatus.active) return;
                publishMangaStatus({...runtimeStore.mangaStatus, stage, progress});
            },
        });
    };
    const recovery = {
        retry: (surface: HTMLElement | MangaImageSegment) => runtimeStore.mangaReader?.retry(surface) ?? false,
        openSettings: openImageTranslationSettings,
        translateUi: (source: string) => translateLegacyText(source, normalizeUiLanguage(config.uiLanguage)),
        theme: resolveControlTheme,
    };
    runtimeStore.mangaCanvas = createMangaCanvas<HTMLCanvasElement>({
        enabled: () => runtimeStore.mounted && imageTranslationAllowed(true),
        configurationIdentity: () => configurationIdentity(true),
        cacheEnabled: () => config.useCache,
        readingSnapshots, recovery, openReading: openMangaReading,
        acceptsInteractionLayer: (_canvas, hit) => {
            const selector = resolveMangaSite(window.location.href, config.imageTranslationMangaSites)?.canvasInteractionSelector;
            return !!selector && hit.matches(selector);
        },
        translate: translateSnapshot,
    });
    runtimeStore.mangaBackground = createMangaBackground({
        enabled: () => runtimeStore.mounted && imageTranslationAllowed(true),
        configurationIdentity: () => configurationIdentity(true),
        cacheEnabled: () => config.useCache,
        readingSnapshots, recovery, openReading: openMangaReading,
        ready: () => runtimeStore.mangaReader?.schedule(),
        translate: translateSnapshot,
    });
    runtimeStore.mangaSegments = createMangaImageSegments({
        enabled: () => runtimeStore.mounted && imageTranslationAllowed(true),
        configurationIdentity: () => configurationIdentity(true),
        cacheEnabled: () => config.useCache,
        readingSnapshots, recovery, openReading: openMangaReading,
        imageIdentity: sourceIdentity,
        readSource: (image, signal) => readAuthorizedImage(image, {signal}),
        translate: translateSnapshot,
    });
    runtimeStore.mangaReader = createMangaReader({
        enabled: () => config.on && config.imageTranslationMangaEnabled !== false,
        maxConcurrent: 2,
        siteRules: () => config.imageTranslationMangaSites,
        prefetchPages: () => config.imageTranslationMangaPrefetchPages,
        cachePages: () => config.imageTranslationMangaCachePages,
        identity: (image) => `${sourceIdentity(image)}:${configurationIdentity(true)}`,
        translate: translateMangaImage,
        reuse: reuseMangaImage,
        hasWarmable: () => (runtimeStore.lightCache.stats().pages > 0 && config.useCache) || runtimeStore.warming.size > 0,
        warm: prepareMangaCachedImages,
        withIdentityFrame: withConfigurationIdentityFrame,
        resetCache: clearMangaCache,
        restore: restoreMangaImage,
        release: (image) => {const state = runtimeStore.states.get(image); if (state) removeState(state);},
        failed: (image) => runtimeStore.states.get(image)?.phase === 'error',
        changed: publishMangaStatus,
        reading: createMangaReadingBridge(),
        canvas: runtimeStore.mangaCanvas,
        background: runtimeStore.mangaBackground,
        segments: runtimeStore.mangaSegments,
    });
}

function bindImageTranslatorListeners(readingSnapshots: ReturnType<typeof createMangaReadingSnapshots>): () => void {
    const stopHoverWatch = subscribeConfig((next) => {
        if (next.imageTranslationHoverEnabled !== false && !next.disableImageTranslator && next.on) return;
        cancelPointerMoveFrame();
        clearPointerRevealTimer();
        runtimeStore.pointerImage = null;
        runtimeStore.activeStates.forEach((state) => {if (state.phase === 'idle' && state.hoverEntry) removeState(state);});
    });
    let currentCachePages = config.imageTranslationMangaCachePages;
    let currentUiLanguage = config.uiLanguage;
    const stopLanguageWatch = subscribeConfig((next) => {
        if (next.imageTranslationMangaCachePages !== currentCachePages) {currentCachePages = next.imageTranslationMangaCachePages; trimFastCache();}
        if (runtimeStore.mangaPeekingOriginal && !imageTranslationAllowed(true)) setMangaPeekOriginal(false);
        runtimeStore.mangaReader?.schedule();
        scheduleOverlayPositionUpdate();
        if (next.uiLanguage === currentUiLanguage) return;
        const language = currentUiLanguage = next.uiLanguage;
        renderWithUiLanguageBundle(language, () => {
            if (runtimeStore.mounted && currentUiLanguage === language) {
                runtimeStore.activeStates.forEach((state) => state.controls.refreshLanguage());
                runtimeStore.mangaCanvas?.refreshLanguage();
                runtimeStore.mangaBackground?.refreshLanguage();
                runtimeStore.mangaSegments?.refreshLanguage();
            }
        });
    });
    const handleImageLoad = (event: Event) => {
        imageLoadTracker.loaded(event);
        if (runtimeStore.pendingPreview && event.target instanceof HTMLImageElement) {
            runtimeStore.pendingPreview.loadedImages.add(event.target);
            if (runtimeStore.pendingPreview.viewer?.contains(event.target)) {
                // 同一查看器重建节点时，在首次 load 的捕获阶段交接，赶在下一帧前复用已解码译图。
                imageLoadTracker.markHandled(event);
                updateImagePreview();
            }
            scheduleOverlayPositionUpdate();
        }
    };
    const handlePreviewAnimationEnd = () => {
        if (runtimeStore.pendingPreview || runtimeStore.imagePreview) scheduleOverlayPositionUpdate();
    };
    document.addEventListener('click', handleImagePreviewClick, true);
    document.addEventListener('contextmenu', handleImageContextMenu, true);
    document.addEventListener('load', handleImageLoad, true);
    document.addEventListener('transitionend', handlePreviewAnimationEnd, true);
    document.addEventListener('animationend', handlePreviewAnimationEnd, true);
    document.addEventListener('pointermove', handlePointerMove, true);
    document.addEventListener('pointerover', handlePointerOver, true);
    document.addEventListener('pointerout', handlePointerOut, true);
    window.addEventListener('scroll', scheduleViewportScroll, true);
    window.addEventListener('resize', scheduleViewportChange);
    return () => {
        stopHoverWatch();
        stopLanguageWatch();
        runtimeStore.stopConfigurationWatch?.();
        runtimeStore.stopConfigurationWatch = null;
        cancelPointerMoveFrame();
        clearPendingPreview();
        document.removeEventListener('click', handleImagePreviewClick, true);
        document.removeEventListener('contextmenu', handleImageContextMenu, true);
        document.removeEventListener('load', handleImageLoad, true);
        document.removeEventListener('transitionend', handlePreviewAnimationEnd, true);
        document.removeEventListener('animationend', handlePreviewAnimationEnd, true);
        document.removeEventListener('pointermove', handlePointerMove, true);
        document.removeEventListener('pointerover', handlePointerOver, true);
        document.removeEventListener('pointerout', handlePointerOut, true);
        window.removeEventListener('scroll', scheduleViewportScroll, true);
        window.removeEventListener('resize', scheduleViewportChange);
        runtimeStore.layoutObserver?.disconnect();
        runtimeStore.layoutObserver = null;
        readingSnapshots.clear();
        if (runtimeStore.positionFrame !== null) {
            window.cancelAnimationFrame(runtimeStore.positionFrame);
            runtimeStore.positionFrame = null;
        }
        runtimeStore.layoutRecheckPending = false;
    };
}

export function mountImageTranslator(): void {
    if (runtimeStore.mounted) return;
    runtimeStore.mounted = true;
    const readingSnapshots = createMangaReadingSnapshots();
    runtimeStore.stopConfigurationWatch = watchTranslationConfiguration();
    mountMangaSubsystems(readingSnapshots);
    runtimeStore.removeListeners = bindImageTranslatorListeners(readingSnapshots);
}

/** 仅使用当前会话已发现的候选；不会触发识别或图片读取。 */
export function getMangaReadingCandidates(): MangaReadingList {return runtimeStore.mangaReader?.readingCandidates() ?? {status: 'unavailable'};}
export function readMangaReadingCandidate(token: object, signal: AbortSignal): Promise<MangaReadingResult> {
    return runtimeStore.mangaReader?.readReadingCandidate(token, signal) ?? Promise.resolve({status: signal.aborted ? 'cancelled' : 'unavailable'});
}
/** 读取成功后立即建立唯一观察；返回 undefined 表示目标已经失效。 */
export function observeMangaReadingCandidate(token: object, onInvalid: () => void): (() => void) | undefined {
    return runtimeStore.mangaReader?.observeReadingCandidate(token, onInvalid);
}

export function isImageTranslatorMounted(): boolean {
    return runtimeStore.mounted;
}

export function unmountImageTranslator(): void {
    if (!runtimeStore.mounted) return;
    runtimeStore.mounted = false;
    runtimeStore.mangaPeekingOriginal = false;
    runtimeStore.imageInFlight = new WeakMap();
    runtimeStore.mangaReader?.dispose();
    runtimeStore.mangaReader = null;
    runtimeStore.mangaCanvas?.dispose();
    runtimeStore.mangaCanvas = null;
    runtimeStore.mangaBackground?.dispose();
    runtimeStore.mangaBackground = null;
    runtimeStore.mangaSegments?.dispose();
    runtimeStore.mangaSegments = null;
    clearPointerRevealTimer();
    runtimeStore.contextImage = null;
    runtimeStore.pointerImage = null;
    runtimeStore.removeListeners?.();
    runtimeStore.removeListeners = null;
    Array.from(runtimeStore.activeStates).forEach(removeState);
    clearMangaCache();
    removeImageOverlayRoot();
    imageLoadTracker.reset();
}
