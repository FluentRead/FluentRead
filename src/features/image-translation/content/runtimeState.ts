/**
 * @file src/features/image-translation/content/runtimeState.ts
 * 文件职责：定义图片翻译内容运行时的共享常量、状态模型、单例容器与无循环依赖的基础原图样式/身份/覆盖层根辅助函数。
 * 主要内容：导出 runtimeStore、ImageTranslationState 等核心类型，以及源图身份计算、配置指纹、原图透明度样式借用/归还、Shadow 覆盖层根挂载与超时取消工具。
 * 模块边界：作为 runtime 子模块的底层叶子模块，不依赖任何其他 runtime*.ts 模块；跨子模块协调回调通过 runtimeStore.hooks 注入。
 */
import type {ImageLocalFailure} from '../failure';
import type {ImageErrorPrimaryAction} from './errorPresentation';
import {sendRuntimeMessage} from '@/src/platform/browser/runtimeMessages';
import {config} from '@/src/services/config/store';
import {getCompositeTranslationConfigFingerprint} from '@/src/core/config/compositeTranslation';
import {getReadableTargetLanguageLabel} from '@/src/core/config/catalog/targetLanguageLabels';
import {getFeatureModelOverrideById} from '@/src/core/config/featureServices';
import {buildGlossaryRevision} from '@/src/core/glossary';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {normalizeLanguageCode} from '@/src/core/language/codes';
import type {OcrLine} from '@/src/features/image-translation/core';
import type {ImageParagraphSemanticRole} from '../core/sceneIr';
import {isArticleReaderLines} from './textReader';
import type {ImagePresentation} from './presentation';
import {isNativeModal, type PreviewImageSource} from './imagePreview';
import type {createImageControls, ImageControlPhase, ImageSettingsSection} from './controls';
import type {createMangaReader} from './mangaReader';
import type {MangaTranslationStatus} from './mangaSession';
import {imageLoadTracker} from './imageLoads';
import {resolveMangaSourceLanguage} from '@/src/core/config/manga';
import {createMangaLightCache} from '../mangaPatchResult';
import type {createMangaCanvas} from './mangaCanvas';
import type {createMangaBackground} from './mangaBackground';
import type {createMangaImageSegments} from './mangaImageSegments';

export const IMAGE_TRANSLATION_OVERLAY = 'fluent-read-image-translation-overlay';
export const IMAGE_TRANSLATION_ROOT = 'fluent-read-image-translation-root';
export const IMAGE_BITMAP_CSS = '.fluent-read-image-translation-bitmap{position:absolute!important;inset:var(--fluent-read-bitmap-inset,0)!important;display:block!important;box-sizing:border-box!important;width:var(--fluent-read-bitmap-width,100%)!important;height:var(--fluent-read-bitmap-height,100%)!important;max-width:none!important;max-height:none!important;pointer-events:none!important;animation:fr-image-bitmap-reveal 150ms cubic-bezier(.23,1,.32,1)}'
    + '.fluent-read-image-translation-bitmap[data-animations=false]{animation:none!important}'
    + '@keyframes fr-image-bitmap-reveal{from{opacity:0}}'
    + '@media (prefers-reduced-motion: reduce){.fluent-read-image-translation-bitmap{animation:none!important}}';
export const MIN_IMAGE_WIDTH = 80;
export const MIN_IMAGE_HEIGHT = 40;
export const IMAGE_READ_TIMEOUT_MS = 15_000;
export const IMAGE_TRANSLATION_TIMEOUT_MS = 180_000;
export const MAX_IMAGE_READ_PIXELS = 16_000_000;
export const MAX_IMAGE_READ_EDGE = 8192;
export const MAX_CACHED_IMAGES = 6;
export const MAX_CACHED_PIXELS = 8_000_000;
export const IMAGE_PREVIEW_TIMEOUT_MS = 2500;
export const IMAGE_SETTINGS_CHANGED_MESSAGE = '翻译设置已更改，请重试';
export const CLIPPING_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'auto', 'scroll']);

export type TranslatedSurface = HTMLImageElement | HTMLCanvasElement;
export type ImageTranslationLine = OcrLine & {
    backgroundColor: string;
    sourceText?: string;
    role?: ImageParagraphSemanticRole;
    renderSkipped?: true;
    numericUncertain?: true;
    translationFailed?: true;
};
export type ImageControls = ReturnType<typeof createImageControls>;
export type PointerHitEvent = Pick<PointerEvent, 'target' | 'clientX' | 'clientY' | 'isTrusted' | 'pointerType'>;

export interface ImageTranslationState {
    manga?: boolean;
    mangaOriginalShown?: boolean;
    mangaQueuedRetry?: boolean;
    peekingOriginal?: boolean;
    image: HTMLImageElement;
    presentation: ImagePresentation;
    localFailure?: ImageLocalFailure;
    errorDetails?: string;
    errorPrimaryAction?: ImageErrorPrimaryAction;
    errorShowServiceSettings?: boolean;
    overlay: HTMLDivElement;
    controls: ImageControls;
    phase: ImageControlPhase;
    abortController: AbortController | null;
    translationTask?: {promise: Promise<void>; invalidated: boolean; manga: boolean; source: string; identity: string};
    translationGeneration?: number;
    queuedTranslation?: {promise: Promise<void>};
    hovered: boolean;
    hoverEntry: boolean;
    hoverTimer: number | null;
    resizeObserver: ResizeObserver | null;
    imageLoadHandler: ((event: Event) => void) | null;
    sourceIdentity: string;
    sourceSnapshot?: {values: Array<string | number | null>; identity: string};
    waitingForImage: boolean;
    lines: ImageTranslationLine[];
    translatedImage: TranslatedSurface | null;
    hasHybridCompositor?: boolean;
    localBitmapHost?: HTMLDivElement | null;
    localBitmapFailure?: {parent: HTMLElement | null; offsetParent: Element | null; geometry: string};
    localBitmapGeometry?: string;
    layoutFallback?: boolean;
    imageUnchanged: boolean;
    unchangedReason?: 'same-target-language';
    retryWhenSegmentationReady?: true;
    resultIdentity: string | null;
    sourceStyleLease: {
        opacity: {value: string; priority: string};
        transitionProperty: {value: string; priority: string};
        computedOpacity: string;
        originalStyleAttribute: string | null;
        ownedStyleAttribute: string | null;
    } | null;
}

export interface CachedImageTranslation {
    sourceIdentity: string;
    configurationIdentity: string;
    translatedImage: TranslatedSurface | null;
    imageUnchanged: boolean;
    unchangedReason?: 'same-target-language';
    retryWhenSegmentationReady?: true;
    lines: ImageTranslationLine[];
    pixels: number;
    manga: boolean;
    invalidate: (event: Event) => void;
}

export interface PendingImagePreview {
    sourceImage: HTMLImageElement;
    resource: PreviewImageSource;
    bitmap?: HTMLImageElement;
    lines: ImageTranslationLine[];
    existingViewers: Set<HTMLElement>;
    viewer?: HTMLElement;
    revision: number;
    controller: AbortController;
    timer: number;
    openingAnimations: WeakSet<Animation>;
    loadedImages: WeakSet<HTMLImageElement>;
    settlingImage?: HTMLImageElement;
}

export interface OpenImagePreview {
    viewer: HTMLElement;
    state: ImageTranslationState;
    resource: PreviewImageSource;
    bitmap: HTMLImageElement;
    revision: number;
    declaredSrc: string;
    variantLoading: boolean;
}

export interface RuntimeHooks {
    createState: (image: HTMLImageElement, hoverEntry?: boolean) => ImageTranslationState;
    removeState: (state: ImageTranslationState) => void;
    setPresentation: (state: ImageTranslationState, presentation: ImagePresentation) => void;
    invalidateSource: (state: ImageTranslationState) => void;
    syncImageSource: (state: ImageTranslationState) => void;
    setStateHovered: (state: ImageTranslationState, hovered: boolean) => void;
    scheduleIdleStateRemoval: (state: ImageTranslationState) => void;
    showImageButton: (image: HTMLImageElement) => void;
    hideImageButton: (image: HTMLImageElement) => void;
    setButtonState: (
        state: ImageTranslationState,
        phase: ImageControlPhase,
        message: string,
        progress?: number,
        stage?: import('../progress').ImageTranslationStage,
        showPercent?: boolean,
    ) => void;
    showTranslatedImage: (state: ImageTranslationState) => void;
    restoreImageTranslation: (state: ImageTranslationState) => void;
    syncLayoutObservation: () => void;
    scheduleOverlayPositionUpdate: (scrollOnly?: boolean) => void;
    beginPendingPreview: (input: Omit<PendingImagePreview, 'controller' | 'timer' | 'openingAnimations' | 'loadedImages'>) => PendingImagePreview;
    ensureImageOverlayRoot: () => HTMLDivElement;
}

export const runtimeStore = {
    mounted: false,
    removeListeners: null as (() => void) | null,
    imageOverlayHost: null as HTMLDivElement | null,
    imageOverlayContainer: null as HTMLDivElement | null,
    overlayRecoveryAttempts: 0,
    layoutObserver: null as MutationObserver | null,
    positionFrame: null as number | null,
    layoutRecheckPending: false,
    configurationRevision: 0,
    stopConfigurationWatch: null as (() => void) | null,
    pendingPreview: null as PendingImagePreview | null,
    imagePreview: null as OpenImagePreview | null,
    states: new WeakMap<HTMLImageElement, ImageTranslationState>(),
    imageInFlight: new WeakMap<HTMLImageElement, NonNullable<ImageTranslationState['translationTask']>>(),
    activeStates: new Set<ImageTranslationState>(),
    // Map 有明确数量/像素上限；缓存监听原图 load，悬浮状态卸载期间同 URL 重载也不能复用旧位图。
    resultCache: new Map<HTMLImageElement, CachedImageTranslation>(),
    lightCache: createMangaLightCache(),
    lightKeys: new WeakMap<HTMLImageElement, {key: string; source: string; identity: string}>(),
    lightSequence: 0,
    warming: new Map<HTMLImageElement, {controller: AbortController; promise: Promise<void>}>(),
    warmTail: Promise.resolve() as Promise<void>,
    mangaReader: null as ReturnType<typeof createMangaReader> | null,
    mangaCanvas: null as ReturnType<typeof createMangaCanvas<HTMLCanvasElement>> | null,
    mangaBackground: null as ReturnType<typeof createMangaBackground> | null,
    mangaSegments: null as ReturnType<typeof createMangaImageSegments> | null,
    mangaReadingOverlay: null as {host: HTMLElement} | null,
    mangaStatus: {available: false, active: false, pending: false, errors: 0} as MangaTranslationStatus,
    mangaPeekingOriginal: false,
    mangaSameLanguageNotifiedTarget: null as string | null,
    singleImageSameLanguageAttempt: null as {targetLanguage: string; count: number; lastAttemptAt: number} | null,
    mangaListeners: new Set<(status: MangaTranslationStatus) => void>(),
    mangaReadingOpener: undefined as ((event: MouseEvent) => boolean) | undefined,
    // 仅保存可信右键产生的 DOM 身份；不按 URL 扫描全页，避免同源多图和菜单打开后换图误命中。
    contextImage: null as {image: HTMLImageElement; source: string} | null,
    pointerImage: null as HTMLImageElement | null,
    pointerMoveFrame: null as number | null,
    pendingPointerMove: null as PointerHitEvent | null,
    pointerRevealTimer: null as number | null,
    pointerRevealPoint: null as {x: number; y: number} | null,
    hooks: {} as RuntimeHooks,
};

export function surfacePixels(surface: TranslatedSurface): number {
    return surface.tagName === 'CANVAS'
        ? (surface as HTMLCanvasElement).width * (surface as HTMLCanvasElement).height
        : (surface as HTMLImageElement).naturalWidth * (surface as HTMLImageElement).naturalHeight;
}

export function notifyMangaListener(listener: (status: MangaTranslationStatus) => void, status: MangaTranslationStatus): void {
    try {listener({...status});}
    catch { /* 界面订阅失败不能阻止其他订阅、翻译调度或原图归还。 */ }
}

export function imageTranslationAllowed(manga: boolean): boolean {
    return config.on && (manga ? config.imageTranslationMangaEnabled !== false : !config.disableImageTranslator);
}

export function sourceIdentity(image: HTMLImageElement): string {
    const values: Array<string | number | null> = [
        image.currentSrc || image.src,
        image.getAttribute('src'), image.getAttribute('srcset'), image.getAttribute('sizes'),
        imageLoadTracker.revision(image),
    ];
    const picture = image.closest('picture');
    if (picture) {
        for (const source of picture.querySelectorAll('source')) {
            values.push(source.getAttribute('srcset'), source.getAttribute('sizes'), source.getAttribute('media'), source.getAttribute('type'));
        }
    }
    const state = runtimeStore.states.get(image);
    const previous = state?.sourceSnapshot;
    if (previous && previous.values.length === values.length && values.every((value, index) => value === previous.values[index])) {
        return previous.identity;
    }
    const identity = JSON.stringify(values);
    if (state) state.sourceSnapshot = {values, identity};
    return identity;
}

export function mangaSourceLanguage(): string {
    return resolveMangaSourceLanguage(window.location?.href || '', config.from, config.imageTranslationMangaSites);
}

let configurationIdentityFrameCache: {single?: string; manga?: string} | null = null;

/** 在单帧同步读取期间复用配置身份，避免长章节按图重复执行术语表 SHA-256 与序列化。 */
export function withConfigurationIdentityFrame<T>(operation: () => T): T {
    if (configurationIdentityFrameCache) return operation();
    configurationIdentityFrameCache = {};
    try {
        return operation();
    } finally {
        configurationIdentityFrameCache = null;
    }
}

export function configurationIdentity(manga = false): string {
    const slot = manga ? 'manga' : 'single';
    const frameCached = configurationIdentityFrameCache?.[slot];
    if (frameCached !== undefined) return frameCached;
    const service = config.imageTranslationService || config.service;
    const featureModel = getFeatureModelOverrideById(config, 'image', service);
    const selectedModel = config.model?.[service];
    const customModel = config.customModel?.[service];
    const sourceLanguage = manga ? mangaSourceLanguage() : config.from;
    const glossaryLibraries = Array.isArray(config.glossaryLibraries) ? config.glossaryLibraries : [];
    const glossaryRevision = buildGlossaryRevision(glossaryLibraries, Boolean(config.glossaryEnabled));
    // 只保留公开翻译语义；端点、请求体、凭据、完整 provider 对象与易变页面标题不进入配置身份。
    const identity = JSON.stringify([
        runtimeStore.configurationRevision,
        sourceLanguage, config.to, service, featureModel, selectedModel, customModel,
        getCompositeTranslationConfigFingerprint(config, service),
        config.modelThinking?.[service]?.[featureModel],
        config.modelThinking?.[service]?.[selectedModel],
        config.modelThinking?.[service]?.[customModel],
        config.modelVision?.[service]?.[featureModel],
        config.modelVision?.[service]?.[selectedModel],
        config.modelVision?.[service]?.[customModel],
        config.system_role?.[service], config.user_role?.[service],
        config.enableAIContext,
        config.deepseekApiType, config.deepseekThinkingMode,
        config.minimaxBillingPlan, config.minimaxRegion, config.mimoBillingPlan, config.mimoRegion,
        config.serviceRegion?.[service],
        Boolean(config.glossaryEnabled), glossaryRevision,
        Boolean(config.privacyProtection?.enabled),
        config.imageTranslationOcrEngine,
        config.imageTranslationInferenceBackend,
        manga,
    ]);
    if (configurationIdentityFrameCache) configurationIdentityFrameCache[slot] = identity;
    return identity;
}

export function readTranslationConfigurationFingerprint(source = config): string {
    const service = source.imageTranslationService || source.service;
    const featureModel = getFeatureModelOverrideById(source, 'image', service);
    const selectedModel = source.model?.[service];
    const customModel = source.customModel?.[service];
    const glossaryLibraries = Array.isArray(source.glossaryLibraries) ? source.glossaryLibraries : [];
    return JSON.stringify([
        service, featureModel, selectedModel, customModel,
        getCompositeTranslationConfigFingerprint(source, service),
        source.from, source.to, source.useCache,
        source.system_role?.[service], source.user_role?.[service],
        source.modelThinking?.[service]?.[featureModel],
        source.modelThinking?.[service]?.[selectedModel],
        source.modelThinking?.[service]?.[customModel],
        source.modelVision?.[service]?.[featureModel],
        source.modelVision?.[service]?.[selectedModel],
        source.modelVision?.[service]?.[customModel],
        source.customBody?.[service], source.proxy?.[service],
        source.customOpenAIProviders?.find((provider) => provider.id === service)?.endpoint,
        source.enableAIContext, source.custom, source.newApiUrl, source.deeplx,
        source.azureOpenaiEndpoint, source.deepseekApiType, source.deepseekThinkingMode,
        source.minimaxBillingPlan, source.minimaxRegion, source.mimoBillingPlan, source.mimoRegion,
        source.serviceRegion?.[service], Boolean(source.glossaryEnabled),
        buildGlossaryRevision(glossaryLibraries, Boolean(source.glossaryEnabled)),
        Boolean(source.privacyProtection?.enabled),
        source.imageTranslationOcrEngine,
        source.imageTranslationInferenceBackend, source.imageTranslationMangaSites,
    ]);
}

export function placeImageOverlayRoot(): void {
    if (!runtimeStore.imageOverlayHost) return;
    const viewer = runtimeStore.imagePreview?.viewer;
    // 原生模态框在浏览器顶层，译图需要与大图处在同一层。
    const parent = viewer && isNativeModal(viewer) ? viewer : document.documentElement;
    if (runtimeStore.imageOverlayHost.parentElement !== parent) parent.append(runtimeStore.imageOverlayHost);
}

export function removeImageOverlayRoot(): void {
    runtimeStore.imageOverlayHost?.remove();
    runtimeStore.imageOverlayHost = null;
    runtimeStore.imageOverlayContainer = null;
    runtimeStore.overlayRecoveryAttempts = 0;
}

/** 同步译图顶层宿主属性，供全文诊断在不穿透闭合 Shadow DOM 的前提下感知当前页是否存在有效译图。 */
export function syncImageOverlayTranslatedAttribute(): void {
    const host = runtimeStore.imageOverlayHost;
    if (!host) return;
    let hasTranslated = false;
    for (const state of runtimeStore.activeStates) {
        if (state.phase === 'translated' && (state.translatedImage || state.hasHybridCompositor) && state.image.isConnected) {
            hasTranslated = true;
            break;
        }
    }
    if (hasTranslated) host.setAttribute('data-fr-has-translated-images', 'true');
    else host.removeAttribute('data-fr-has-translated-images');
}

export function createImageAbortError(): Error {
    const error = new Error('图片翻译已取消');
    error.name = 'AbortError';
    return error;
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            window.clearTimeout(timer);
            signal?.removeEventListener('abort', handleAbort);
        };
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            cleanup();
            callback();
        };
        const handleAbort = () => finish(() => reject(createImageAbortError()));
        const timer = window.setTimeout(() => finish(() => reject(new Error(message))), timeoutMs);
        // 无论信号是否已经取消，都消费传入 promise 的拒绝，避免并行取消产生 unhandled rejection。
        void promise.then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
        if (signal?.aborted) handleAbort();
        else signal?.addEventListener('abort', handleAbort, {once: true});
    });
}

export function clearHoverTimer(state: ImageTranslationState): void {
    if (state.hoverTimer !== null) {
        window.clearTimeout(state.hoverTimer);
        state.hoverTimer = null;
    }
}

export function clearPointerRevealTimer(): void {
    if (runtimeStore.pointerRevealTimer !== null) window.clearTimeout(runtimeStore.pointerRevealTimer);
    runtimeStore.pointerRevealTimer = null;
    runtimeStore.pointerRevealPoint = null;
}

export function cancelPointerMoveFrame(): void {
    if (runtimeStore.pointerMoveFrame !== null) window.cancelAnimationFrame(runtimeStore.pointerMoveFrame);
    runtimeStore.pointerMoveFrame = null;
    runtimeStore.pendingPointerMove = null;
}

export function resolveControlTheme(): 'light' | 'dark' {
    return config.theme === 'dark' || (config.theme === 'auto' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
}

export async function openImageTranslationSettings(section: ImageSettingsSection): Promise<void> {
    const response = await sendRuntimeMessage({
        type: 'openOptionsPage',
        section,
        ...(section === 'settings-services' ? {service: 'localTranslation'} : {}),
    });
    if (response?.success !== true) throw new Error('无法打开设置，请从扩展菜单打开设置后重试');
}

export function ownsHiddenImage(state: ImageTranslationState): boolean {
    return state.presentation.element.style.getPropertyValue('opacity') === '0'
        && state.presentation.element.style.getPropertyPriority('opacity') === 'important';
}

export function hideOriginalImage(state: ImageTranslationState): void {
    if (state.sourceStyleLease) return;
    const surface = state.presentation.element;
    const style = surface.style;
    const lease: NonNullable<ImageTranslationState['sourceStyleLease']> = {
        opacity: {value: style.getPropertyValue('opacity'), priority: style.getPropertyPriority('opacity')},
        transitionProperty: {value: style.getPropertyValue('transition-property'), priority: style.getPropertyPriority('transition-property')},
        computedOpacity: getComputedStyle(surface).opacity || '1',
        originalStyleAttribute: surface.getAttribute('style'),
        ownedStyleAttribute: null,
    };
    state.sourceStyleLease = lease;
    // 关闭过渡对象时保留网站的时长、缓动与延迟，隐藏前也不会出现渐变。
    style.setProperty('transition-property', 'none', 'important');
    style.setProperty('opacity', '0', 'important');
    lease.ownedStyleAttribute = surface.getAttribute('style');
}

export function restoreOriginalImage(state: ImageTranslationState): void {
    const lease = state.sourceStyleLease;
    if (!lease) return;
    const surface = state.presentation.element;
    const style = surface.style;
    const ownsOpacity = ownsHiddenImage(state);
    const ownsTransition = style.getPropertyValue('transition-property') === 'none'
        && style.getPropertyPriority('transition-property') === 'important';
    const unchanged = ownsOpacity && ownsTransition && surface.getAttribute('style') === lease.ownedStyleAttribute;
    if (ownsOpacity) {
        if (lease.opacity.value) style.setProperty('opacity', lease.opacity.value, lease.opacity.priority);
        else style.removeProperty('opacity');
        // 先在过渡关闭时结算原透明度，再归还 transition，避免恢复原图时发生意外淡入。
        if (ownsTransition) void getComputedStyle(surface).opacity;
    }
    if (ownsTransition) {
        const {value, priority} = lease.transitionProperty;
        if (value) style.setProperty('transition-property', value, priority);
        else style.removeProperty('transition-property');
    }
    if (unchanged) {
        if (lease.originalStyleAttribute === null) surface.removeAttribute('style');
        else surface.setAttribute('style', lease.originalStyleAttribute);
    }
    state.sourceStyleLease = null;
}

export function translatedImageMessage(state: ImageTranslationState, hasRendered = Boolean(state.translatedImage)): string {
    if (state.layoutFallback) return '当前布局无法覆盖，请查看译文';
    if ((state.manga || hasRendered) && state.lines.some((line) => line.renderSkipped)) {
        return state.manga ? '部分译文未绘制，请查看漫画文字' : '部分译文未绘制，请查看图片文字';
    }
    if (hasRendered) {
        return state.lines.some((line) => line.translationFailed)
            ? '部分文字翻译失败，已保留原文，可查看文字或重新翻译'
            : '已翻译 · 点击恢复原图';
    }
    if (state.unchangedReason === 'same-target-language') {
        const uiLanguage = normalizeUiLanguage(config.uiLanguage);
        return translate('notice.sameTargetLanguage.image', uiLanguage, {
            language: getReadableTargetLanguageLabel(config.to, uiLanguage),
        });
    }
    return state.lines.length ? '已识别文字，原图未改动' : '未检测到文字，已保留原图';
}

export function setImageReaderLines(state: ImageTranslationState): void {
    const articleMode = !state.manga && isArticleReaderLines(state.lines);
    state.controls.setLines(state.lines, {
        source: normalizeLanguageCode(state.manga ? mangaSourceLanguage() : config.from),
        target: normalizeLanguageCode(config.to),
        ...(articleMode ? {articleMode: true} : {}),
    });
}

export function invalidateTranslationTask(state: ImageTranslationState): void {
    state.translationGeneration = (state.translationGeneration ?? 0) + 1;
    if (state.translationTask) state.translationTask.invalidated = true;
    state.queuedTranslation = undefined;
}

/** 仅显式重用缺资源回退时轻查状态，不下载模型；错误保留首因，取消结束本次等待。 */
export async function probeOptionalSegmentationReady(signal: AbortSignal): Promise<boolean> {
    const response = await withTimeout(
        sendRuntimeMessage({type: 'fluentReadMangaModelStatus'}),
        IMAGE_READ_TIMEOUT_MS,
        '图片分割模型状态读取超时',
        signal,
    );
    if (response?.success !== true) throw new Error(typeof response?.error === 'string' && response.error ? response.error : '图片分割模型状态读取失败');
    if (typeof response.segmentationReady !== 'boolean') throw new Error('图片分割模型状态无效');
    return response.segmentationReady;
}
