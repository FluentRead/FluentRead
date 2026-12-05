/**
 * @file src/features/document-translation/ui/pdfFigureLightbox.ts
 * 文件职责：提供 PDF 插图放大对照查看器的纯布局适配、缩放步进、双栏同步滚动映射与插图悬浮工具条防遮挡定位算法。
 * 主要内容：导出缩放上下限常量与夹紧/步进函数（50%–400%，25% 步进）；基于对比面板可视尺寸与插图自然宽高比计算默认 100% 完整自适应（contain）与放大后的真实布局像素宽高，彻底替代会裁切顶/左边缘的 CSS transform 缩放；计算并排对比模式下的归一化双栏同步滚动坐标；按插图距页顶距离判定悬浮微操作栏应外置在顶边之上还是翻转至内部防裁切。
 * 模块边界：无 DOM、无 Vue、无网络副作用的纯几何计算模块，供 PdfReader.vue 与单测直接调用。
 */

export const FIGURE_LIGHTBOX_MIN_ZOOM = 0.5;
export const FIGURE_LIGHTBOX_MAX_ZOOM = 4;
export const FIGURE_LIGHTBOX_ZOOM_STEP = 0.25;
export const FIGURE_LIGHTBOX_CANVAS_PADDING = 24;
export const FIGURE_CONTROLS_TOP_CLEARANCE = 38;

export interface FigureLightboxSizeInput {
    readonly viewportWidth: number;
    readonly viewportHeight: number;
    readonly naturalWidth: number;
    readonly naturalHeight: number;
    readonly zoom: number;
    readonly padding?: number;
}

export interface FigureLightboxComputedSize {
    readonly width: number;
    readonly height: number;
    readonly baseWidth: number;
    readonly baseHeight: number;
    readonly overflowX: boolean;
    readonly overflowY: boolean;
}

export interface FigureLightboxScrollMetrics {
    readonly scrollLeft: number;
    readonly scrollTop: number;
    readonly scrollWidth: number;
    readonly scrollHeight: number;
    readonly clientWidth: number;
    readonly clientHeight: number;
}

export interface FigureLightboxTargetMetrics {
    readonly scrollWidth: number;
    readonly scrollHeight: number;
    readonly clientWidth: number;
    readonly clientHeight: number;
}

/** 将插图查看器缩放倍率夹紧到 50%–400% 并保留两位小数，非法值回退为 100%。 */
export function clampFigureLightboxZoom(value: number): number {
    if (!Number.isFinite(value) || value <= 0) return 1;
    const clamped = Math.max(FIGURE_LIGHTBOX_MIN_ZOOM, Math.min(FIGURE_LIGHTBOX_MAX_ZOOM, value));
    return Math.round(clamped * 100) / 100;
}

/** 按固定步进（默认 25%）调整插图查看器缩放倍率。 */
export function stepFigureLightboxZoom(current: number, deltaSteps: number): number {
    const base = clampFigureLightboxZoom(current);
    const steps = Number.isFinite(deltaSteps) ? deltaSteps : 0;
    return clampFigureLightboxZoom(base + steps * FIGURE_LIGHTBOX_ZOOM_STEP);
}

/**
 * 计算插图在对比面板中的真实布局尺寸：
 * - 100%（zoom = 1）时严格按 contain 完整适配面板宽高，既无大块顶底留白也不裁切长图/宽图；
 * - 放大（zoom > 1）时等比放大真实 layout box，配合外层 flex + margin: auto 实现无负溢出的全向滚动。
 */
export function computeFigureLightboxSize(input: FigureLightboxSizeInput): FigureLightboxComputedSize | null {
    const {viewportWidth, viewportHeight, naturalWidth, naturalHeight} = input;
    if (
        !Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight)
        || !Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight)
        || viewportWidth <= 0 || viewportHeight <= 0
        || naturalWidth <= 0 || naturalHeight <= 0
    ) {
        return null;
    }
    const padding = Number.isFinite(input.padding) && (input.padding as number) >= 0
        ? (input.padding as number)
        : FIGURE_LIGHTBOX_CANVAS_PADDING;
    const availWidth = Math.max(1, viewportWidth - padding);
    const availHeight = Math.max(1, viewportHeight - padding);
    const aspect = naturalWidth / naturalHeight;
    let baseWidth: number;
    let baseHeight: number;
    if (availWidth / availHeight > aspect) {
        baseHeight = availHeight;
        baseWidth = availHeight * aspect;
    } else {
        baseWidth = availWidth;
        baseHeight = availWidth / aspect;
    }
    const zoom = clampFigureLightboxZoom(input.zoom);
    const width = Math.max(1, Math.round(baseWidth * zoom));
    const height = Math.max(1, Math.round(baseHeight * zoom));
    return {
        width,
        height,
        baseWidth,
        baseHeight,
        overflowX: width > availWidth + 0.5,
        overflowY: height > availHeight + 0.5,
    };
}

/** 将源对比面板的当前滚动进度按归一化比例映射到对侧面板，确保原图与译图放大后始终对齐。 */
export function computeSynchronizedScrollPosition(
    source: FigureLightboxScrollMetrics,
    target: FigureLightboxTargetMetrics,
): {readonly scrollLeft: number; readonly scrollTop: number} {
    const maxSrcX = Math.max(0, source.scrollWidth - source.clientWidth);
    const maxSrcY = Math.max(0, source.scrollHeight - source.clientHeight);
    const maxTargetX = Math.max(0, target.scrollWidth - target.clientWidth);
    const maxTargetY = Math.max(0, target.scrollHeight - target.clientHeight);
    const ratioX = maxSrcX > 0 ? Math.max(0, Math.min(1, source.scrollLeft / maxSrcX)) : 0;
    const ratioY = maxSrcY > 0 ? Math.max(0, Math.min(1, source.scrollTop / maxSrcY)) : 0;
    return {
        scrollLeft: Math.round(ratioX * maxTargetX),
        scrollTop: Math.round(ratioY * maxTargetY),
    };
}

/** 判断插图悬浮操作栏是否因紧贴页面顶部而必须退回图内顶部，避免被页框 overflow: clip 裁切。 */
export function shouldPlaceFigureControlsInside(
    rectTop: number,
    clearance = FIGURE_CONTROLS_TOP_CLEARANCE,
): boolean {
    return !Number.isFinite(rectTop) || rectTop < clearance;
}
