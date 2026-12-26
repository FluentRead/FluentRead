/**
 * @file src/features/document-translation/pdf/canvasReclaimer.ts
 * 文件职责：为 PDF 阅读器提供有界活跃页 Canvas LRU 缓存与离屏画布显存回收控制器。
 * 主要内容：提供 `reclaimCanvasBackingStore` 与 `PdfCanvasReclaimer`，按可见视口与 LRU 上限追踪已渲染页画布；超出保留上限或滚出视口缓冲时，先保留容器显式 CSS 尺寸避免滚动跳动，再清空 2D 上下文并收缩离屏 `<canvas>` 位图尺寸以释放 GPU/RAM，同时标记页面待重绘；在切换文档或卸载时统一释放全部画布。
 * 模块边界：纯浏览器 DOM/Canvas 显存回收与 LRU 调度器，不直接依赖 PDF.js、Vue 或翻译服务。
 */

export const DEFAULT_MAX_RETAINED_CANVASES = 8;
export const DEFAULT_MAX_RETAINED_BYTES = 128 * 1024 * 1024;
export const DEFAULT_VIEWPORT_BUFFER_PAGES = 2;

export interface ReclaimableCanvasContextLike {
    clearRect?: (x: number, y: number, width: number, height: number) => void;
}

export interface ReclaimableCanvasLike {
    width: number;
    height: number;
    style?: {width?: string; height?: string};
    dataset?: Record<string, string | undefined>;
    getContext?: (contextId: '2d') => ReclaimableCanvasContextLike | null;
    remove?: () => void;
}

export interface ReclaimablePageContainerLike {
    style: {width?: string; height?: string};
}

export interface PdfCanvasPageView {
    readonly pageIndex: number;
    readonly container?: ReclaimablePageContainerLike | null;
    readonly cssWidth?: number;
    readonly cssHeight?: number;
    readonly canvases: readonly (ReclaimableCanvasLike | undefined)[];
    readonly onReclaim?: () => void;
}

export interface PdfCanvasReclaimerOptions {
    /** 允许同时保留位图的最大画布数（默认 8）。 */
    readonly maxRetainedCanvases?: number;
    /** 允许同时保留位图的最大字节数（按 RGBA 4B/px 估算，默认 128 MB）。 */
    readonly maxRetainedBytes?: number;
    /** 相对可见页保留的缓冲页数，超出范围的离屏页自动回收（默认 2）。 */
    readonly viewportBufferPages?: number;
    /** 回收时将画布宽高收缩到的像素维度（0 或 1，默认 0 以立即释放位图内存）。 */
    readonly shrinkDimension?: 0 | 1;
}

export interface ReclaimCanvasOptions {
    readonly shrinkDimension?: 0 | 1;
    readonly removeFromDom?: boolean;
}

export interface ReclaimPageOptions {
    readonly removeFromDom?: boolean;
    readonly markNeedsRerender?: boolean;
}

interface TrackedPageView {
    readonly pageIndex: number;
    readonly container?: ReclaimablePageContainerLike | null;
    readonly cssWidth?: number;
    readonly cssHeight?: number;
    readonly canvases: readonly ReclaimableCanvasLike[];
    readonly byteCount: number;
    readonly onReclaim?: () => void;
}

function estimateCanvasBytes(canvases: readonly ReclaimableCanvasLike[]): number {
    let bytes = 0;
    for (const canvas of canvases) {
        bytes += Math.max(0, canvas.width) * Math.max(0, canvas.height) * 4;
    }
    return bytes;
}

function normalizeLimit(value: number | undefined, fallback: number, minimum: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(minimum, Math.floor(value));
}

function preserveContainerDimensions(
    container: ReclaimablePageContainerLike | null | undefined,
    cssWidth: number | undefined,
    cssHeight: number | undefined,
): void {
    if (!container) return;
    if (cssWidth !== undefined && cssWidth > 0) container.style.width = `${cssWidth}px`;
    if (cssHeight !== undefined && cssHeight > 0) container.style.height = `${cssHeight}px`;
}

/** 清空 2D 上下文并收缩单个 Canvas 位图存储，同时不破坏外部容器 CSS 占位尺寸。 */
export function reclaimCanvasBackingStore(
    canvas: ReclaimableCanvasLike | undefined,
    options: ReclaimCanvasOptions = {},
): void {
    if (!canvas) return;
    const shrinkDimension = options.shrinkDimension ?? 0;
    if (canvas.width > 0 && canvas.height > 0 && typeof canvas.getContext === 'function') {
        const context = canvas.getContext('2d');
        if (context && typeof context.clearRect === 'function') {
            context.clearRect(0, 0, canvas.width, canvas.height);
        }
    }
    if (canvas.dataset && 'rendered' in canvas.dataset) {
        delete canvas.dataset.rendered;
    }
    canvas.width = shrinkDimension;
    canvas.height = shrinkDimension;
    if (options.removeFromDom && typeof canvas.remove === 'function') {
        canvas.remove();
    }
}

/**
 * 有界活跃页 Canvas LRU 与离屏画布回收控制器。
 * - 可见页受保护，优先淘汰最早访问的离屏页；
 * - 超出视口缓冲范围、超过 `maxRetainedCanvases` 或 `maxRetainedBytes` 上限时回收离屏画布并标记需重绘；
 * - `dispose()` 释放全部已追踪画布并重置状态。
 */
export class PdfCanvasReclaimer {
    private maxRetainedCanvases: number;
    private maxRetainedBytes: number;
    private readonly viewportBufferPages: number;
    private readonly shrinkDimension: 0 | 1;
    private readonly tracked = new Map<number, TrackedPageView>();
    private readonly visiblePages = new Set<number>();
    private readonly rerenderRequired = new Set<number>();
    private retainedCanvasCount = 0;
    private retainedBytes = 0;

    constructor(options: PdfCanvasReclaimerOptions = {}) {
        this.maxRetainedCanvases = normalizeLimit(options.maxRetainedCanvases, DEFAULT_MAX_RETAINED_CANVASES, 1);
        this.maxRetainedBytes = normalizeLimit(options.maxRetainedBytes, DEFAULT_MAX_RETAINED_BYTES, 1);
        this.viewportBufferPages = normalizeLimit(options.viewportBufferPages, DEFAULT_VIEWPORT_BUFFER_PAGES, 0);
        this.shrinkDimension = options.shrinkDimension ?? 0;
    }

    setMaxRetainedCanvases(limit: number): readonly number[] {
        this.maxRetainedCanvases = normalizeLimit(limit, DEFAULT_MAX_RETAINED_CANVASES, 1);
        return this.enforceCanvasCap();
    }

    setMaxRetainedBytes(limit: number): readonly number[] {
        this.maxRetainedBytes = normalizeLimit(limit, DEFAULT_MAX_RETAINED_BYTES, 1);
        return this.enforceCanvasCap();
    }

    /** 登记已渲染页的画布视图，刷新其 LRU 顺序并在超出上限时回收最旧离屏页。 */
    registerRendered(view: PdfCanvasPageView): readonly number[] {
        preserveContainerDimensions(view.container, view.cssWidth, view.cssHeight);
        const canvases = view.canvases.filter((canvas): canvas is ReclaimableCanvasLike => canvas !== undefined);
        this.rerenderRequired.delete(view.pageIndex);
        const previous = this.tracked.get(view.pageIndex);
        if (previous) {
            this.retainedCanvasCount -= previous.canvases.length;
            this.retainedBytes -= previous.byteCount;
            this.tracked.delete(view.pageIndex);
        }
        if (canvases.length > 0) {
            const byteCount = estimateCanvasBytes(canvases);
            this.tracked.set(view.pageIndex, {
                pageIndex: view.pageIndex,
                container: view.container,
                cssWidth: view.cssWidth,
                cssHeight: view.cssHeight,
                canvases,
                byteCount,
                onReclaim: view.onReclaim,
            });
            this.retainedCanvasCount += canvases.length;
            this.retainedBytes += byteCount;
        }
        return this.enforceCanvasCap(view.pageIndex);
    }

    /** 更新当前视口可见页集合：刷新可见页 LRU，并回收超出视口缓冲或超出上限的离屏页。 */
    updateVisiblePages(visibleIndexes: readonly number[]): readonly number[] {
        this.visiblePages.clear();
        for (const index of visibleIndexes) {
            this.visiblePages.add(index);
            const existing = this.tracked.get(index);
            if (existing) {
                this.tracked.delete(index);
                this.tracked.set(index, existing);
            }
        }
        const reclaimed: number[] = [];
        if (this.visiblePages.size > 0) {
            for (const pageIndex of this.tracked.keys()) {
                if (this.isWithinViewportBuffer(pageIndex)) continue;
                this.reclaimPage(pageIndex);
                reclaimed.push(pageIndex);
            }
        }
        reclaimed.push(...this.enforceCanvasCap());
        return reclaimed;
    }

    /** 显式回收指定页面的所有画布，并默认标记该页重新进入视口时需要重绘。 */
    reclaimPage(pageIndex: number, options: ReclaimPageOptions = {}): boolean {
        const entry = this.tracked.get(pageIndex);
        if (!entry) return false;
        this.tracked.delete(pageIndex);
        this.retainedCanvasCount -= entry.canvases.length;
        this.retainedBytes -= entry.byteCount;
        preserveContainerDimensions(entry.container, entry.cssWidth, entry.cssHeight);
        for (const canvas of entry.canvases) {
            reclaimCanvasBackingStore(canvas, {
                shrinkDimension: this.shrinkDimension,
                removeFromDom: options.removeFromDom,
            });
        }
        if (options.markNeedsRerender !== false) {
            this.rerenderRequired.add(pageIndex);
        }
        entry.onReclaim?.();
        return true;
    }

    needsRerender(pageIndex: number): boolean {
        return this.rerenderRequired.has(pageIndex);
    }

    clearNeedsRerender(pageIndex: number): void {
        this.rerenderRequired.delete(pageIndex);
    }

    getRetainedCanvasCount(): number {
        return this.retainedCanvasCount;
    }

    getRetainedBytes(): number {
        return this.retainedBytes;
    }

    getTrackedPageIndexes(): number[] {
        return [...this.tracked.keys()];
    }

    /** 文档切换或组件卸载时回收全部已追踪画布并清空所有状态。 */
    dispose(removeFromDom = false): void {
        for (const pageIndex of this.tracked.keys()) {
            this.reclaimPage(pageIndex, {removeFromDom, markNeedsRerender: false});
        }
        this.visiblePages.clear();
        this.rerenderRequired.clear();
    }

    private isWithinViewportBuffer(pageIndex: number): boolean {
        if (this.visiblePages.has(pageIndex)) return true;
        for (const visible of this.visiblePages) {
            if (Math.abs(pageIndex - visible) <= this.viewportBufferPages) return true;
        }
        return false;
    }

    private enforceCanvasCap(protectedPageIndex?: number): number[] {
        const reclaimed: number[] = [];
        if (this.retainedCanvasCount <= this.maxRetainedCanvases && this.retainedBytes <= this.maxRetainedBytes) {
            return reclaimed;
        }
        for (const pageIndex of this.tracked.keys()) {
            if (this.retainedCanvasCount <= this.maxRetainedCanvases && this.retainedBytes <= this.maxRetainedBytes) break;
            if (pageIndex === protectedPageIndex || this.visiblePages.has(pageIndex)) continue;
            this.reclaimPage(pageIndex);
            reclaimed.push(pageIndex);
        }
        return reclaimed;
    }
}
