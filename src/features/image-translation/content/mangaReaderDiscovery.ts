/**
 * @file src/features/image-translation/content/mangaReaderDiscovery.ts
 * 文件职责：封装漫画阅读器的章节路由归一、正文载体发现、视口裁切判定、候选合并、像素预算保留与附近页预热辅助函数。
 * 主要内容：导出 MangaSurface、MangaCandidate、MangaReaderPorts、MangaReaderState 及纯 DOM 扫描/视口/预算计算函数。
 * 模块边界：仅操作传入的 DOM、ports 与 MangaReaderState；会话编排、观察器与事件生命周期位于 mangaReader.ts。
 */
import type {MangaTranslationStatus} from './mangaSession';
import {normalizeMangaCachePages, type MangaSiteRule, type resolveMangaSite} from '@/src/core/config/manga';

type ResolvedMangaSite = ReturnType<typeof resolveMangaSite>;
import {imageLoadTracker} from './imageLoads';
import type {MangaImageSegment} from './mangaImageSegments';
import type {MangaReadingResult, MangaReadingSource} from './mangaReadingCoordinator';

export type MangaSurface = HTMLElement | MangaImageSegment;

export interface MangaCandidate {
    image: MangaSurface;
    identity: string;
    ready: boolean;
    visible: boolean;
    pixels: number;
}

export interface SurfacePorts<T> {
    identity: (surface: T) => string | null;
    translate: (surface: T) => Promise<void>;
    reuse: (surface: T) => boolean;
    restore: (surface: T) => void;
    release: (surface: T) => void;
    failed: (surface: T) => boolean;
    update: (knownIdentities?: ReadonlyMap<T, string | null>) => void;
    invalidate?: (surface: T) => void;
}

export interface MangaReaderPorts {
    enabled: () => boolean;
    maxConcurrent?: number;
    siteRules?: () => MangaSiteRule[];
    prefetchPages?: () => number;
    cachePages?: () => number;
    identity: (image: HTMLImageElement) => string;
    translate: (image: HTMLImageElement) => Promise<void | 'deferred'>;
    reuse?: (image: HTMLImageElement) => boolean;
    hasWarmable?: () => boolean;
    warm?: (images: HTMLImageElement[]) => void;
    withIdentityFrame?: <R>(operation: () => R) => R;
    resetCache?: () => void;
    restore: (image: HTMLImageElement) => void;
    release: (image: HTMLImageElement) => void;
    failed: (image: HTMLImageElement) => boolean;
    changed: (status: MangaTranslationStatus) => void;
    /** 按需读取端口只检查已有状态，不得启动发现、OCR、网络或模型。 */
    reading?: {
        live: (source: MangaReadingSource<MangaSurface>, waiting: boolean) => boolean;
        load: (source: MangaReadingSource<MangaSurface>, signal: AbortSignal) => Promise<MangaReadingResult>;
        version?: (source: MangaReadingSource<MangaSurface>) => object | undefined;
    };
    canvas?: SurfacePorts<HTMLCanvasElement>;
    segments?: SurfacePorts<MangaImageSegment> & {
        prepare: (images: HTMLImageElement[]) => ReadonlyMap<HTMLImageElement, MangaImageSegment[]>;
        pixels: (segment: MangaImageSegment) => number;
        bounds: (segment: MangaImageSegment) => DOMRect;
        withFrame?: <R>(operation: () => R) => R;
    };
    background?: SurfacePorts<HTMLElement> & {
        prepare: (elements: HTMLElement[]) => void;
        pixels: (element: HTMLElement) => number;
        bounds: (element: HTMLElement) => DOMRect;
    };
}

export interface MangaReaderState {
    disposed: boolean;
    cacheRoute: string;
    frame: number | null;
    readingFrame: number | null;
    settleTimer: ReturnType<typeof setTimeout> | null;
    settling: boolean;
    needsScrollLayout: boolean;
    readonly observed: Set<HTMLElement>;
    readonly ioObserved: Set<HTMLElement>;
    discovered: HTMLImageElement[];
    discoveredCanvases: HTMLCanvasElement[];
    discoveredBackgrounds: HTMLElement[];
    backgroundReader: boolean;
    discoveryDirty: boolean;
    discoverySelector: string | null;
    areaFallback: boolean;
    candidateCount: number;
    selectedCanvases: HTMLCanvasElement[];
    readingHref: string;
    readingPending: boolean;
    readingAllocated: boolean;
    opened?: {source: MangaReadingSource<MangaSurface>; version: object; invalid: () => void};
    intersection: IntersectionObserver | null;
    mutation: MutationObserver | null;
}

export const isSegment = (surface: MangaSurface): surface is MangaImageSegment => 'image' in surface;
export const isCanvas = (surface: MangaSurface): surface is HTMLCanvasElement => !isSegment(surface) && surface.tagName === 'CANVAS';
export const isImage = (surface: MangaSurface): surface is HTMLImageElement => !isSegment(surface) && surface.tagName === 'IMG';
const candidateElement = (candidate: MangaCandidate): HTMLElement => isSegment(candidate.image) ? candidate.image.image : candidate.image;

/** 各选择器的结果已有 DOM 顺序；固定三路合并不新增扫描或全量排序。 */
export function mergeCandidateStreams(streams: MangaCandidate[][]): MangaCandidate[] {
    const active = streams.filter((stream) => stream.length > 0);
    if (active.length === 0) return [];
    if (active.length === 1) return active[0];
    const positions = active.map(() => 0), merged: MangaCandidate[] = [];
    while (true) {
        let next = -1;
        for (let i = 0; i < active.length; i++) {
            const candidate = active[i][positions[i]];
            if (!candidate) continue;
            if (next < 0) {next = i; continue;}
            const first = candidateElement(active[next][positions[next]]);
            const other = candidateElement(candidate);
            // 同节点分段、断开的节点和宿主重写异常保持发现次序，下一次变动再发现。
            try {
                const position = first.compareDocumentPosition(other);
                if (!(position & 1) && (position & 2)) next = i;
            } catch { /* 不让宿主 DOM 比较异常打断整个阅读器。 */ }
        }
        if (next < 0) return merged;
        merged.push(active[next][positions[next]++]);
    }
}

export function resolveChapterRoute(href: string, site: ResolvedMangaSite | undefined): string {
    const chapterUrl = new URL(href);
    if (site?.chapterPath) chapterUrl.pathname = site.chapterPath;
    if (site?.pageQueryParameter) {
        const pages = chapterUrl.searchParams.getAll(site.pageQueryParameter);
        if (pages.length === 1 && /^[1-9]\d{0,3}$/.test(pages[0])) chapterUrl.searchParams.delete(site.pageQueryParameter);
    }
    return `${chapterUrl.origin}${chapterUrl.pathname}${chapterUrl.search}`;
}

export function discoverMangaElements(
    state: MangaReaderState,
    ports: MangaReaderPorts,
    site: ResolvedMangaSite | undefined,
    selector: string | null,
    available: boolean,
): HTMLImageElement[] {
    if (!available) return [];
    const custom = site?.custom === true;
    const selectorKey = `${selector}:${site?.canvasSelector ?? ''}:${site?.backgroundSelector ?? ''}`;
    // 自定义 CSS 选择器可能依赖任意属性或状态，保留动态查询；已知站点复用正文发现结果。
    if (custom || state.discoveryDirty || state.discoverySelector !== selectorKey) {
        state.discoveryDirty = false;
        state.discoverySelector = selectorKey;
        state.discovered = [];
        state.discoveredCanvases = [];
        state.discoveredBackgrounds = [];
        try {
            const matched = Array.from(document.querySelectorAll(selector!))
                .filter((element) => !element.closest('[data-fluent-read-ui]'));
            state.discovered = matched.filter((image): image is HTMLImageElement => image.tagName === 'IMG');
            if (custom && ports.canvas) {
                state.discoveredCanvases = matched.filter((element): element is HTMLCanvasElement => element.tagName === 'CANVAS');
            }
        } catch { /* 无效用户选择器保持原图，不中断站点或生命周期。 */ }
        if (!custom && site?.canvasSelector && ports.canvas) {
            state.discoveredCanvases = Array.from(document.querySelectorAll(site.canvasSelector))
                .filter((element): element is HTMLCanvasElement => element.tagName === 'CANVAS' && !element.closest('[data-fluent-read-ui]'));
        }
        if (site?.backgroundSelector && ports.background) {
            state.discoveredBackgrounds = Array.from(document.querySelectorAll<HTMLElement>(site.backgroundSelector))
                .filter((element) => !element.closest('[data-fluent-read-ui]'));
        }
    }
    return state.discovered;
}

export function filterSiteImages(
    images: HTMLImageElement[],
    site: ResolvedMangaSite | undefined,
    rectOf: (element: Element) => DOMRect,
): {images: HTMLImageElement[]; lazyImages: HTMLImageElement[]} {
    let filtered = images;
    const lazyImages: HTMLImageElement[] = [];
    if (site?.generic) {
        const sized: HTMLImageElement[] = [];
        for (const image of filtered) {
            if (image.closest('nav, header, footer, aside, [data-ad], [class*="recommend"], [class*="thumbnail"], [class*="avatar"]')) continue;
            const rect = rectOf(image);
            if (rect.width >= 240 && (rect.height >= 240 || (rect.height >= 120 && rect.width * rect.height >= 57_600))) {
                sized.push(image);
            } else if (!image.complete && (image.getAttribute('src') || image.getAttribute('data-src'))) {
                lazyImages.push(image);
            }
        }
        filtered = sized;
    }
    if (site?.name === 'Pixiv') {
        const expanded = filtered.filter((image) => image.closest('.gtm-expand-full-size-illust') && rectOf(image).width > 0);
        if (expanded.length) filtered = expanded;
    }
    return {images: filtered, lazyImages};
}

export function syncObservedElements(
    state: MangaReaderState,
    current: Set<HTMLElement>,
    lazyImages: HTMLImageElement[],
): void {
    const allObserved = new Set<HTMLElement>([...current, ...lazyImages]);
    state.ioObserved.forEach((image) => {
        if (allObserved.has(image)) return;
        state.intersection?.unobserve(image);
        state.ioObserved.delete(image);
    });
    allObserved.forEach((image) => {
        if (state.ioObserved.has(image)) return;
        state.ioObserved.add(image);
        state.intersection?.observe(image);
    });
    state.observed.clear();
    current.forEach((image) => state.observed.add(image));
}

export function createViewportChecker(rectOf: (element: Element) => DOMRect): (image: Element, rect: DOMRect) => boolean {
    // 同一帧共享祖先样式，避免连续图片在滚动时重复读取阅读器容器。
    const ancestorStyles = new Map<Element, CSSStyleDeclaration>();
    return (image: Element, rect: DOMRect) => {
        let left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
        let top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
        if (right <= left || bottom <= top) return false;
        for (let parent = image.parentElement; parent; parent = parent.parentElement) {
            let style = ancestorStyles.get(parent);
            if (!style) {style = getComputedStyle(parent); ancestorStyles.set(parent, style);}
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0') return false;
            if (parent === document.documentElement || parent === document.scrollingElement) continue;
            const x = /^(hidden|clip|auto|scroll)$/.test(style.overflowX), y = /^(hidden|clip|auto|scroll)$/.test(style.overflowY);
            if (!x && !y) continue;
            const clip = rectOf(parent);
            if (x) {left = Math.max(left, clip.left); right = Math.min(right, clip.right);}
            if (y) {top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom);}
        }
        return right > left && bottom > top;
    };
}

export function buildAllMangaCandidates(
    ports: MangaReaderPorts,
    images: HTMLImageElement[],
    canvases: Array<{canvas: HTMLCanvasElement; identity: string | null}>,
    backgrounds: Array<{element: HTMLElement; identity: string | null}>,
    rectOf: (element: Element) => DOMRect,
    inViewport: (image: Element, rect: DOMRect) => boolean,
    segmentIdentities: Map<MangaImageSegment, string | null>,
): MangaCandidate[] {
    const buildImageCandidates = () => {
        const segmented = ports.segments?.prepare(images);
        return images.flatMap<MangaCandidate>((image) => {
            const rect = rectOf(image);
            const style = getComputedStyle(image);
            // 明确阅读器内的正文允许可点击图片和 presentation 角色，不能复用普通悬浮图标的装饰图排除。
            const ready = image.complete && image.naturalWidth >= 80 && image.naturalHeight >= 40
                && rect.width >= 80 && rect.height >= 40 && style.visibility !== 'hidden'
                && style.visibility !== 'collapse' && style.display !== 'none';
            const segments = segmented?.get(image);
            if (segments) {
                return segments.flatMap((segment) => {
                    const id = ports.segments!.identity(segment);
                    segmentIdentities.set(segment, id);
                    return id ? [{image: segment, identity: id, ready, visible: ready && inViewport(image, ports.segments!.bounds(segment)), pixels: ports.segments!.pixels(segment)}] : [];
                });
            }
            return [{
                image,
                identity: `${ports.identity(image)}:${imageLoadTracker.revision(image)}`,
                ready,
                visible: ready && inViewport(image, rect),
                pixels: image.naturalWidth * image.naturalHeight,
            }];
        });
    };
    const imageCandidates = ports.segments?.withFrame ? ports.segments.withFrame(buildImageCandidates) : buildImageCandidates();
    const canvasCandidates = canvases.map(({canvas, identity}) => {
        const rect = rectOf(canvas), style = getComputedStyle(canvas);
        const ready = rect.width >= 80 && rect.height >= 40 && style.display !== 'none'
            && style.visibility !== 'hidden' && style.visibility !== 'collapse';
        return {image: canvas, identity: identity!, ready, visible: ready && inViewport(canvas, rect), pixels: canvas.width * canvas.height};
    });
    const backgroundCandidates = backgrounds.map(({element, identity}) => {
        const rect = ports.background!.bounds(element), style = getComputedStyle(element);
        const ready = rect.width >= 80 && rect.height >= 40 && style.display !== 'none'
            && style.visibility !== 'hidden' && style.visibility !== 'collapse';
        return {image: element, identity: identity!, ready, visible: ready && inViewport(element, rect), pixels: ports.background!.pixels(element)};
    });
    return mergeCandidateStreams([imageCandidates, canvasCandidates, backgroundCandidates]);
}

export function computeRetainedSurfaces(
    candidates: MangaCandidate[],
    ahead: number,
): {nearby: Set<MangaSurface>; upcoming: Set<MangaSurface>} {
    const anchor = candidates.reduce((last, page, index) => page.visible ? index : last, -1);
    const firstVisible = candidates.findIndex((page) => page.visible);
    const nearby = new Set<MangaSurface>(), upcoming = new Set<MangaSurface>();
    let retainedPixels = 0;
    // 关闭预译也保留附近已完成结果：GPU 较快时，下页可能在返页期间完成，不能立刻释放并重复识别。
    // 提前页和前后各两张共享像素预算；先准备最近下页，历史项仅保留不调度。
    const retain = (index: number) => {
        const page = candidates[index];
        if (nearby.has(page.image)) return true;
        const pixels = page.pixels;
        if (!page.ready || retainedPixels + pixels > 16_000_000) return false;
        nearby.add(page.image);
        retainedPixels += pixels;
        return true;
    };
    if (anchor >= 0) {
        for (let index = anchor + 1; index < candidates.length && index <= anchor + ahead; index++) {
            if (!candidates[index].ready) continue;
            if (!retain(index)) break;
            upcoming.add(candidates[index].image);
        }
    }
    for (let index = firstVisible - 1; index >= 0 && index >= firstVisible - 2; index--) retain(index);
    if (anchor >= 0) for (let index = anchor + 1; index < candidates.length && index <= anchor + 2; index++) retain(index);
    return {nearby, upcoming};
}

export function warmNearbyMangaPages(ports: MangaReaderPorts, candidates: MangaCandidate[]): void {
    // 仅重建已完成页面，前后一屏内按可见页优先；无待预合成缓存时跳过全章几何重测。
    if (!ports.warm || ports.hasWarmable?.() === false) return;
    const nearbyPages: Array<{image: HTMLImageElement; visible: boolean; distance: number}> = [];
    // refresh 端口可能归还宿主样式，故在其后测量；以下排序期间不再调用 DOM 或会话端口。
    for (const page of candidates) {
        if (!page.ready || !isImage(page.image)) continue;
        const rect = page.image.getBoundingClientRect();
        if (rect.right > -window.innerWidth && rect.left < 2 * window.innerWidth
            && rect.bottom > -window.innerHeight && rect.top < 2 * window.innerHeight) {
            nearbyPages.push({image: page.image, visible: page.visible, distance: Math.abs(rect.top)});
        }
    }
    nearbyPages.sort((a, b) => Number(b.visible) - Number(a.visible) || a.distance - b.distance);
    ports.warm(nearbyPages.slice(0, normalizeMangaCachePages(ports.cachePages?.())).map((page) => page.image));
}

export function detectAreaFallback(
    site: ResolvedMangaSite | undefined,
    available: boolean,
    hasAnyContent: boolean,
    rectOf: (element: Element) => DOMRect,
    inViewport: (element: Element, rect: DOMRect) => boolean,
): boolean {
    // 无法直接读取的正文提供可见区域圈选，推广封面不进入连续翻译。
    if (!available || hasAnyContent || !site?.areaSelector) return false;
    try {
        return Array.from(document.querySelectorAll(site.areaSelector)).some((element) => {
            if (element.closest('[data-fluent-read-ui]')) return false;
            const rect = rectOf(element), style = getComputedStyle(element);
            return rect.width >= 240 && rect.height >= 80 && rect.bottom > 0 && rect.top < window.innerHeight
                && rect.right > 0 && rect.left < window.innerWidth && style.display !== 'none' && style.visibility !== 'hidden' && inViewport(element, rect);
        });
    } catch { /* 无效选择器不影响宿主页面。 */ return false;}
}

export function detectSiteLoadingIndicator(
    site: ResolvedMangaSite | undefined,
    available: boolean,
    sameChapter: boolean,
    active: boolean,
    currentSize: number,
    rectOf: (element: Element) => DOMRect,
    inViewport: (element: Element, rect: DOMRect) => boolean,
): boolean {
    // 仅已开启的同章会话等待已核对的可见原站加载提示，首次进入或真正离开正文不发布虚假入口。
    return available && sameChapter && active && currentSize === 0 && !!site?.loadingSelector
        && Array.from(document.querySelectorAll(site.loadingSelector)).some((element) => {
            const rect = rectOf(element), style = getComputedStyle(element);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility === 'visible'
                && style.opacity !== '0' && inViewport(element, rect);
        });
}
