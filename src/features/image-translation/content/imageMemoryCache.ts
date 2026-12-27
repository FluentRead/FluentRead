/**
 * @file src/features/image-translation/content/imageMemoryCache.ts
 * 文件职责：封装网页图片翻译内容层的位图资源释放、离屏活跃位图预算淘汰与自有 UI 变更过滤，防止长页与漫画阅读时累积解码位图内存及无效 MutationObserver 唤醒。
 * 主要内容：提供 releaseTranslatedSurfaceResources（释放 Canvas 显存及释放已孤立 HTMLImageElement 的 blob URL 与 src 引用）、evictOffscreenActiveBitmaps（按总解码像素预算优先回收最旧的离屏译图）以及 isFluentReadUiMutationRecord（识别仅发生在扩展自有 UI 节点内的 DOM 变更）。
 * 模块边界：仅操作传入的 DOM 表面对象与状态条目，不持有全局状态、不调用后台或扩展 API。
 */

export type TranslatedBitmapSurface = HTMLImageElement | HTMLCanvasElement;

export const DEFAULT_ACTIVE_BITMAP_PIXEL_BUDGET = 24_000_000;

export interface ReleaseSurfaceOptions {
    /** 若另一结构（如 resultCache 或 activeStates）仍持有同一表面，则跳过底层位图清空。 */
    readonly stillReferenced?: boolean;
}

/** 释放已脱离展示与缓存的译图表面：Canvas 清零尺寸，HTMLImageElement 撤销 blob URL 并清空 src。 */
export function releaseTranslatedSurfaceResources(
    surface: TranslatedBitmapSurface | null | undefined,
    options?: ReleaseSurfaceOptions,
): void {
    if (!surface || options?.stillReferenced) return;
    if (surface.tagName === 'CANVAS') {
        const canvas = surface as HTMLCanvasElement;
        canvas.width = 0;
        canvas.height = 0;
        return;
    }
    const img = surface as HTMLImageElement;
    const currentSrc = typeof img.src === 'string' ? img.src : '';
    if (currentSrc.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(currentSrc);
    }
    if (typeof img.removeAttribute === 'function') {
        img.removeAttribute('src');
    } else if ('src' in img) {
        img.src = '';
    }
}

export interface EvictableBitmapEntry {
    readonly translatedImage: TranslatedBitmapSurface | null;
    readonly visible?: boolean;
}

/** 当所有活跃译图累计像素超过预算时，按迭代顺序优先回收离屏（visible === false）条目，返回回收数量。 */
export function evictOffscreenActiveBitmaps<T extends EvictableBitmapEntry>(
    entries: Iterable<T>,
    measurePixels: (surface: TranslatedBitmapSurface) => number,
    onEvict: (entry: T) => void,
    maxActivePixels = DEFAULT_ACTIVE_BITMAP_PIXEL_BUDGET,
): number {
    const budget = Number.isFinite(maxActivePixels) && maxActivePixels > 0
        ? maxActivePixels
        : DEFAULT_ACTIVE_BITMAP_PIXEL_BUDGET;
    const items: Array<{entry: T; pixels: number}> = [];
    let totalPixels = 0;
    for (const entry of entries) {
        if (!entry.translatedImage) continue;
        const pixels = Math.max(0, measurePixels(entry.translatedImage));
        totalPixels += pixels;
        items.push({entry, pixels});
    }
    if (totalPixels <= budget) return 0;
    let evicted = 0;
    for (const item of items) {
        if (totalPixels <= budget) break;
        if (item.entry.visible !== false) continue;
        onEvict(item.entry);
        totalPixels -= item.pixels;
        evicted++;
    }
    return evicted;
}

function isFluentReadUiNode(node: Node): boolean {
    if (!node || node.nodeType !== 1) return false;
    try {
        return (node as Element & {dataset?: DOMStringMap}).dataset?.fluentReadUi !== undefined;
    } catch {
        return false;
    }
}

/** 判断某条 DOM 变更是否完全发生在 FluentRead 自有 UI 容器或节点上，以便跳过冗余的布局重算。 */
export function isFluentReadUiMutationRecord(record: MutationRecord): boolean {
    const target = record.target;
    if (target && target.nodeType === 1) {
        const element = target as Element & {dataset?: DOMStringMap};
        try {
            if (element.dataset?.fluentReadUi !== undefined) return true;
            if (typeof element.closest === 'function' && element.closest('[data-fluent-read-ui]')) return true;
        } catch {
            return false;
        }
    }
    if (record.type === 'childList') {
        const added = record.addedNodes;
        const removed = record.removedNodes;
        const addedLen = added?.length ?? 0;
        const removedLen = removed?.length ?? 0;
        if (addedLen + removedLen === 0) return false;
        for (let i = 0; i < addedLen; i++) {
            if (!isFluentReadUiNode(added[i])) return false;
        }
        for (let i = 0; i < removedLen; i++) {
            if (!isFluentReadUiNode(removed[i])) return false;
        }
        return true;
    }
    return false;
}
