/**
 * @file src/features/image-translation/content/mangaCanvasStyle.ts
 * 文件职责：定义漫画画布/背景/分段控制器的共享状态、样式借用/归还、身份摘要、加载胶囊和画布裁剪辅助函数。
 * 主要内容：封装 MangaCanvasPorts、CanvasState、MangaCanvasRuntime、simpleCanvasStyle、imageDigest、hideSource/restoreSource、captureNativeCanvas 与 cropSurfaceToViewport。
 * 模块边界：不持有全局单例，不包含布局重排循环或完整翻译管线；由 mangaCanvasLayout.ts 与 mangaCanvas.ts 共享引用。
 */
import type {MangaCompressedPage, MangaPatchPacket, createMangaLightCache} from '../mangaPatchResult';
import {IMAGE_CONTROLS_CSS, type createImageControls, type ImageSettingsSection} from './controls';
import {sha256Hex} from '@/src/shared/function/sha256';
import type {createMangaReadingSnapshots} from './mangaReadingSnapshots';
import type {ImageViewport} from '@/src/shared/image/types';

export const LOADING_CAPSULE_DELAY_MS = 150;
export const MANGA_CANVAS_CSS = IMAGE_CONTROLS_CSS
    + '.fr-manga-surface{transition:opacity 150ms ease-out;}'
    + '.fr-manga-surface[data-reveal=true]{animation:fr-manga-surface-in 150ms ease-out;}'
    + '@keyframes fr-manga-surface-in{from{opacity:0;}}'
    + '.fr-manga-loading{position:fixed;pointer-events:none;display:flex;flex-direction:column;gap:4px;min-width:88px;padding:5px 10px;border:1px solid rgba(255,255,255,.14);border-radius:9999px;background:rgba(15,23,42,.82);backdrop-filter:blur(10px) saturate(135%);box-shadow:0 4px 16px rgba(15,23,42,.28);color:#f8fafc;font:500 11px/1.35 system-ui,-apple-system,sans-serif;animation:fr-manga-surface-in .14s ease-out both;}'
    + '.fr-manga-loading[hidden]{display:none!important;}'
    + '.fr-manga-loading-row{display:flex;align-items:center;gap:6px;white-space:nowrap;}'
    + '.fr-manga-loading-spinner{width:11px;height:11px;flex:0 0 auto;box-sizing:border-box;border:1.5px solid rgba(248,250,252,.22);border-top-color:#f46590;border-radius:50%;animation:fr-image-spin .75s linear infinite;}'
    + '.fr-manga-loading-bar{height:2px;width:100%;border-radius:9999px;background:rgba(248,250,252,.16);overflow:hidden;}'
    + '.fr-manga-loading-bar>span{display:block;height:100%;width:45%;border-radius:inherit;background:linear-gradient(90deg,#ef4776,#f46590);animation:fr-manga-bar 1.1s ease-in-out infinite;}'
    + '@keyframes fr-manga-bar{0%{transform:translateX(-100%);}100%{transform:translateX(260%);}}'
    + '@media (prefers-reduced-motion: reduce){.fr-manga-surface{transition:none;animation:none;}.fr-manga-loading,.fr-manga-loading-spinner,.fr-manga-loading-bar>span{animation:none;}}';

/** 背景等载体在自身绘制层展示已完成译图；隐藏保留缓存，释放归还宿主并销毁资源。 */
export interface MangaSurfacePresentation {
    show(): boolean;
    hide(): void;
    dispose(): void;
}

export interface StyleProperty {
    property: string;
    value: string;
    priority: string;
}

export interface CanvasState {
    identity: string;
    controller: AbortController | null;
    surface: HTMLCanvasElement | null;
    completed: boolean;
    failed: boolean;
    showing: boolean;
    recovery: ReturnType<typeof createImageControls> | null;
    loading?: HTMLElement;
    loadingTimer?: ReturnType<typeof setTimeout>;
    validationPending: boolean;
    contentKey?: string;
    readingKey?: number;
    readingFailure?: 'overBudget' | 'error';
    presentation?: MangaSurfacePresentation;
    sourceLease?: {
        opacity: StyleProperty;
        transition: StyleProperty;
        ownedTransition: StyleProperty[];
        computedOpacity: string;
        originalStyleAttribute: string | null;
        ownedStyleAttribute: string | null;
        classAttribute: string | null;
    };
}

export interface MangaCanvasPorts<T extends object> {
    enabled: () => boolean;
    configurationIdentity: () => string;
    cacheEnabled: () => boolean;
    readingSnapshots?: ReturnType<typeof createMangaReadingSnapshots>;
    lightCacheLimits?: {pages: number; bytes: number};
    acceptsInteractionLayer?: (canvas: T, hit: Element) => boolean;
    source?: {
        anchor?: (element: T) => HTMLElement;
        identity: (element: T) => string | null;
        /** 只读身份检查；背景载体须避免 identity 中的异步探测副作用。 */
        readingIdentity?: (element: T) => string | null;
        readingBounds?: (element: T) => DOMRect | null;
        capture: (element: T, target: HTMLCanvasElement, signal: AbortSignal) => Promise<void>;
        bounds: (element: T) => DOMRect;
        /** 纯同步图像像素坐标查询；不得读取 DOM 布局或执行异步探测。 */
        viewport?: (element: T) => ImageViewport;
        presentation?: (element: T, surface: HTMLCanvasElement, signal: AbortSignal) => Promise<MangaSurfacePresentation>;
    };
    hostId?: string;
    openReading?: (event: MouseEvent) => void;
    recovery?: {
        retry: (surface: T) => boolean;
        openSettings: (section: ImageSettingsSection) => Promise<void>;
        translateUi?: (source: string) => string;
        theme?: () => 'light' | 'dark' | 'auto';
    };
    translate: (image: string, signal: AbortSignal, mangaViewport?: ImageViewport) => Promise<{mangaPatches?: MangaPatchPacket; lines: MangaCompressedPage['lines']}>;
}

export interface MangaCanvasRuntime<T extends object> {
    readonly ports: MangaCanvasPorts<T>;
    readonly states: Map<T, CanvasState>;
    readonly completedByKey: Map<string, CanvasState>;
    readonly ids: WeakMap<T, number>;
    readonly revisions: WeakMap<T, number>;
    readonly lightCache: ReturnType<typeof createMangaLightCache>;
    sequence: number;
    sample: HTMLCanvasElement | null;
    host: HTMLDivElement | null;
    root: ShadowRoot | null;
    peekingOriginal: boolean;
    disposed: boolean;
}

const TRANSITION_PROPERTIES = ['transition-property', 'transition-duration', 'transition-timing-function', 'transition-delay', 'transition-behavior'];

export const anchorElement = <T extends object>(runtime: MangaCanvasRuntime<T>, element: T): HTMLElement =>
    runtime.ports.source?.anchor ? runtime.ports.source.anchor(element) : element as unknown as HTMLElement;

export const untrackCanvasState = <T extends object>(runtime: MangaCanvasRuntime<T>, state: CanvasState): void => {
    if (state.contentKey && runtime.completedByKey.get(state.contentKey) === state) {
        runtime.completedByKey.delete(state.contentKey);
    }
};

export const viewportKey = (viewport: ImageViewport | undefined): string =>
    viewport === undefined ? '' : `:viewport:${viewport.x},${viewport.y},${viewport.width},${viewport.height}`;

export const readStyleProperty = (style: CSSStyleDeclaration, property: string): StyleProperty => ({
    property,
    value: style.getPropertyValue(property),
    priority: style.getPropertyPriority(property),
});

export const matchesStyleProperty = (style: CSSStyleDeclaration, saved: StyleProperty): boolean =>
    style.getPropertyValue(saved.property) === saved.value && style.getPropertyPriority(saved.property) === saved.priority;

function writeStyleProperty(style: CSSStyleDeclaration, saved: StyleProperty): void {
    if (saved.value) style.setProperty(saved.property, saved.value, saved.priority);
    else style.removeProperty(saved.property);
}

/** 固定译层只能等价替代简单画布；复杂绘制继续保留原来的叠层，不隐藏宿主。 */
export function simpleCanvasStyle(style: CSSStyleDeclaration, source: boolean): boolean {
    if ([style.transform, style.translate, style.rotate, style.scale, style.filter, style.backdropFilter, style.maskImage, style.webkitMaskImage, style.clipPath, style.perspective]
        .some((value) => value && value !== 'none')) return false;
    if ((style.zoom && style.zoom !== '1' && style.zoom !== 'normal') || (style.clip && style.clip !== 'auto')) return false;
    if (style.mixBlendMode && style.mixBlendMode !== 'normal') return false;
    if (!source) return true;
    if (style.objectFit && style.objectFit !== 'fill') return false;
    if (style.outlineStyle && style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) return false;
    if ([style.backgroundImage, style.boxShadow].some((value) => value && value !== 'none')) return false;
    if (style.backgroundColor && style.backgroundColor !== 'transparent' && !/^rgba\([^()]+,\s*0(?:\.0+)?\s*\)$/.test(style.backgroundColor)) return false;
    return ![style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth,
        style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft,
        style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomLeftRadius, style.borderBottomRightRadius]
        .some((value) => Number.parseFloat(value) > 0);
}

export function inactiveCanvas(element: Element): boolean {
    return typeof element.getAnimations === 'function'
        && !element.getAnimations().some((animation) => animation.pending || animation.playState === 'running');
}

/** HTTPS 复用异步原生摘要；HTTP 内容环境沿用项目已有的本地 SHA-256。 */
export async function imageDigest(image: string): Promise<string> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return sha256Hex(image);
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(image));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function releaseSurface(surface: HTMLCanvasElement | null): void {
    surface?.remove();
    if (surface) surface.width = surface.height = 0;
}

export function syncFeedbackTheme<T extends object>(runtime: MangaCanvasRuntime<T>, feedback: HTMLElement): void {
    const mode = runtime.ports.recovery?.theme?.();
    if (!mode) return;
    const resolved = mode === 'auto'
        ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
        : mode;
    if (feedback.dataset.theme !== resolved) feedback.dataset.theme = resolved;
}

export function clearLoading(state: CanvasState): void {
    if (state.loadingTimer !== undefined) {
        clearTimeout(state.loadingTimer);
        state.loadingTimer = undefined;
    }
    state.loading?.remove();
    state.loading = undefined;
}

export function restoreSource<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T, state: CanvasState): void {
    const lease = state.sourceLease;
    if (!lease) return;
    const element = anchorElement(runtime, canvas), style = element.style;
    const ownsOpacity = style.getPropertyValue('opacity') === '0' && style.getPropertyPriority('opacity') === 'important';
    const ownsTransition = style.getPropertyValue('transition-property') === 'none' && style.getPropertyPriority('transition-property') === 'important';
    const unchanged = ownsOpacity && ownsTransition && element.getAttribute('style') === lease.ownedStyleAttribute;
    if (ownsOpacity) {
        writeStyleProperty(style, lease.opacity);
        if (ownsTransition) void getComputedStyle(element).opacity;
    }
    // 只借用并归还一个 longhand；不写派生 shorthand，宿主新的 duration 等声明原样保留。
    if (ownsTransition) writeStyleProperty(style, lease.transition);
    if (unchanged) {
        if (lease.originalStyleAttribute === null) element.removeAttribute('style');
        else element.setAttribute('style', lease.originalStyleAttribute);
    }
    state.sourceLease = undefined;
}

export function hideSource<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    canvas: T,
    state: CanvasState,
    computedOpacity: string,
): void {
    if (state.sourceLease) return;
    const element = anchorElement(runtime, canvas), style = element.style;
    const opacity = readStyleProperty(style, 'opacity'), transition = readStyleProperty(style, 'transition-property');
    const originalStyleAttribute = element.getAttribute('style');
    style.setProperty('transition-property', 'none', 'important');
    style.setProperty('opacity', '0', 'important');
    state.sourceLease = {
        opacity,
        transition,
        ownedTransition: TRANSITION_PROPERTIES.map((property) => readStyleProperty(style, property)),
        computedOpacity,
        originalStyleAttribute,
        ownedStyleAttribute: element.getAttribute('style'),
        classAttribute: element.getAttribute('class'),
    };
}

export function ensureCanvasShadowRoot<T extends object>(runtime: MangaCanvasRuntime<T>): ShadowRoot {
    if (!runtime.host) {
        const host = document.createElement('div');
        host.id = runtime.ports.hostId ?? (runtime.ports.source ? 'fluent-read-manga-background-container' : 'fluent-read-manga-canvas-container');
        host.setAttribute('data-fluent-read-ui', 'manga-canvas');
        // Shadow DOM 隔离内部译图，外层宿主也需抵抗页面的全局 !important 规则。
        host.style.cssText = 'all:initial!important;display:block!important;position:fixed!important;left:0!important;top:0!important;width:0!important;height:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483644!important;';
        const root = host.attachShadow({mode: 'closed'});
        const style = document.createElement('style');
        style.textContent = MANGA_CANVAS_CSS;
        root.append(style);
        document.documentElement.append(host);
        runtime.host = host;
        runtime.root = root;
    }
    return runtime.root!;
}

export function sourceIdentity<T extends object>(
    runtime: MangaCanvasRuntime<T>,
    element: T,
    fingerprint: string | null,
    viewport: ImageViewport | undefined,
): string | null {
    if (runtime.disposed || !fingerprint) return null;
    if (!runtime.ids.has(element)) runtime.ids.set(element, ++runtime.sequence);
    return `${runtime.ids.get(element)}:${fingerprint}:${runtime.ports.configurationIdentity()}${viewportKey(viewport)}`;
}

export function resolveCanvasIdentity<T extends object>(runtime: MangaCanvasRuntime<T>, element: T): string | null {
    if (runtime.disposed) return null;
    if (runtime.ports.source) {
        return sourceIdentity(runtime, element, runtime.ports.source.identity(element), runtime.ports.source.viewport?.(element));
    }
    const canvas = element as unknown as HTMLCanvasElement;
    if (canvas.width < 80 || canvas.height < 40 || canvas.width > 8192 || canvas.height > 8192
        || canvas.width * canvas.height > 16_000_000) return null;
    try {
        runtime.sample ??= document.createElement('canvas');
        // 重设尺寸同时清除前一张受污染画布的状态，不让它阻止其他可读正文。
        runtime.sample.width = runtime.sample.height = 8;
        const context = runtime.sample.getContext('2d', {willReadFrequently: true});
        if (!context) return null;
        // 用整数位置的一比一像素抽样，避免缩图采样的边界与插值差异误判未变的原页。
        context.imageSmoothingEnabled = false;
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
                context.drawImage(canvas, Math.floor((x + 0.5) * canvas.width / 8), Math.floor((y + 0.5) * canvas.height / 8), 1, 1, x, y, 1, 1);
            }
        }
        const data = context.getImageData(0, 0, 8, 8).data;
        if (!data.some((value) => value !== 0)) return null;
        let hash = 2166136261;
        for (const value of data) hash = Math.imul(hash ^ value, 16777619);
        if (!runtime.ids.has(element)) runtime.ids.set(element, ++runtime.sequence);
        return `${runtime.ids.get(element)}:${canvas.width}:${canvas.height}:${hash >>> 0}:${runtime.ports.configurationIdentity()}`;
    } catch {
        return null;
    }
}

export function captureNativeCanvas<T extends object>(canvas: T, target: HTMLCanvasElement): void {
    const source = canvas as unknown as HTMLCanvasElement;
    target.width = source.width;
    target.height = source.height;
    const context = target.getContext('2d');
    if (!context) throw new Error('浏览器不支持图片处理');
    context.drawImage(source, 0, 0);
}

export function cropSurfaceToViewport(surface: HTMLCanvasElement, viewport: ImageViewport): HTMLCanvasElement {
    const cropped = document.createElement('canvas');
    cropped.width = viewport.width;
    cropped.height = viewport.height;
    try {
        const context = cropped.getContext('2d');
        if (!context) throw new Error('浏览器不支持图片处理');
        context.drawImage(surface, viewport.x, viewport.y, viewport.width, viewport.height, 0, 0, viewport.width, viewport.height);
    } catch (error) {
        cropped.width = cropped.height = 0;
        throw error;
    } finally {
        surface.width = surface.height = 0;
    }
    return cropped;
}

export function releaseCanvasState<T extends object>(runtime: MangaCanvasRuntime<T>, canvas: T): void {
    const state = runtime.states.get(canvas);
    if (!state) return;
    untrackCanvasState(runtime, state);
    clearLoading(state);
    restoreSource(runtime, canvas, state);
    state.presentation?.dispose();
    state.controller?.abort();
    state.recovery?.dispose();
    if (state.readingKey !== undefined) runtime.ports.readingSnapshots?.remove(state.readingKey);
    releaseSurface(state.surface);
    runtime.states.delete(canvas);
}
