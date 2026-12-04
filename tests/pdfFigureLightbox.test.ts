import {describe, expect, it} from 'vitest';
import {
    FIGURE_CONTROLS_TOP_CLEARANCE,
    FIGURE_LIGHTBOX_CANVAS_PADDING,
    FIGURE_LIGHTBOX_MAX_ZOOM,
    FIGURE_LIGHTBOX_MIN_ZOOM,
    FIGURE_LIGHTBOX_ZOOM_STEP,
    clampFigureLightboxZoom,
    computeFigureLightboxSize,
    computeSynchronizedScrollPosition,
    shouldPlaceFigureControlsInside,
    stepFigureLightboxZoom,
} from '@/src/features/document-translation/ui/pdfFigureLightbox';

describe('pdfFigureLightbox geometry & zoom helpers', () => {
    it('clamps and steps zoom safely within 50%–400%', () => {
        expect(FIGURE_LIGHTBOX_MIN_ZOOM).toBe(0.5);
        expect(FIGURE_LIGHTBOX_MAX_ZOOM).toBe(4);
        expect(FIGURE_LIGHTBOX_ZOOM_STEP).toBe(0.25);

        expect(clampFigureLightboxZoom(1)).toBe(1);
        expect(clampFigureLightboxZoom(1.254)).toBe(1.25);
        expect(clampFigureLightboxZoom(0.2)).toBe(0.5);
        expect(clampFigureLightboxZoom(6)).toBe(4);
        expect(clampFigureLightboxZoom(0)).toBe(1);
        expect(clampFigureLightboxZoom(-1)).toBe(1);
        expect(clampFigureLightboxZoom(Number.NaN)).toBe(1);
        expect(clampFigureLightboxZoom(Number.POSITIVE_INFINITY)).toBe(1);

        expect(stepFigureLightboxZoom(1, 1)).toBe(1.25);
        expect(stepFigureLightboxZoom(1, -1)).toBe(0.75);
        expect(stepFigureLightboxZoom(0.5, -1)).toBe(0.5);
        expect(stepFigureLightboxZoom(4, 1)).toBe(4);
        expect(stepFigureLightboxZoom(1.5, Number.NaN)).toBe(1.5);
    });

    it('fits tall portrait, wide landscape, and square figures at 100% and computes zoomed layout boxes', () => {
        // 非法或零尺寸输入返回 null
        expect(computeFigureLightboxSize({viewportWidth: 0, viewportHeight: 500, naturalWidth: 400, naturalHeight: 600, zoom: 1})).toBeNull();
        expect(computeFigureLightboxSize({viewportWidth: 400, viewportHeight: -1, naturalWidth: 400, naturalHeight: 600, zoom: 1})).toBeNull();
        expect(computeFigureLightboxSize({viewportWidth: 400, viewportHeight: 500, naturalWidth: 0, naturalHeight: 600, zoom: 1})).toBeNull();
        expect(computeFigureLightboxSize({viewportWidth: 400, viewportHeight: 500, naturalWidth: 400, naturalHeight: Number.NaN, zoom: 1})).toBeNull();
        expect(computeFigureLightboxSize({viewportWidth: Number.POSITIVE_INFINITY, viewportHeight: 500, naturalWidth: 400, naturalHeight: 600, zoom: 1})).toBeNull();

        // 竖长架构图（如 Transformer 400x900）：100% 时严格按高度完整适配面板，无裁切
        const tallFit = computeFigureLightboxSize({
            viewportWidth: 420,
            viewportHeight: 600,
            naturalWidth: 400,
            naturalHeight: 900,
            zoom: 1,
        })!;
        expect(tallFit.baseHeight).toBe(600 - FIGURE_LIGHTBOX_CANVAS_PADDING);
        expect(tallFit.baseWidth).toBeCloseTo(256, 4);
        expect(tallFit.width).toBe(256);
        expect(tallFit.height).toBe(576);
        expect(tallFit.overflowX).toBe(false);
        expect(tallFit.overflowY).toBe(false);

        // 放大至 200% 时真实布局盒双轴放大并标记可拖拽滚动
        const tallZoomed = computeFigureLightboxSize({
            viewportWidth: 420,
            viewportHeight: 600,
            naturalWidth: 400,
            naturalHeight: 900,
            zoom: 2,
        })!;
        expect(tallZoomed.width).toBe(512);
        expect(tallZoomed.height).toBe(1152);
        expect(tallZoomed.overflowX).toBe(true);
        expect(tallZoomed.overflowY).toBe(true);

        // 缩小至 50%
        const tallShrunk = computeFigureLightboxSize({
            viewportWidth: 420,
            viewportHeight: 600,
            naturalWidth: 400,
            naturalHeight: 900,
            zoom: 0.5,
        })!;
        expect(tallShrunk.width).toBe(128);
        expect(tallShrunk.height).toBe(288);
        expect(tallShrunk.overflowX).toBe(false);
        expect(tallShrunk.overflowY).toBe(false);

        // 宽图（1200x400）：100% 时按宽度完整适配，150% 时仅横向溢出
        const wideFit = computeFigureLightboxSize({
            viewportWidth: 420,
            viewportHeight: 600,
            naturalWidth: 1200,
            naturalHeight: 400,
            zoom: 1,
        })!;
        expect(wideFit.width).toBe(396);
        expect(wideFit.height).toBe(132);
        expect(wideFit.overflowX).toBe(false);
        expect(wideFit.overflowY).toBe(false);

        const wideZoomed = computeFigureLightboxSize({
            viewportWidth: 420,
            viewportHeight: 600,
            naturalWidth: 1200,
            naturalHeight: 400,
            zoom: 1.5,
        })!;
        expect(wideZoomed.width).toBe(594);
        expect(wideZoomed.height).toBe(198);
        expect(wideZoomed.overflowX).toBe(true);
        expect(wideZoomed.overflowY).toBe(false);

        // 自定义 padding=0 与非法负数 padding 回退、极小视口保底 1px
        const zeroPad = computeFigureLightboxSize({
            viewportWidth: 300,
            viewportHeight: 300,
            naturalWidth: 500,
            naturalHeight: 500,
            zoom: 1,
            padding: 0,
        })!;
        expect(zeroPad.width).toBe(300);
        expect(zeroPad.height).toBe(300);

        const negativePadFallback = computeFigureLightboxSize({
            viewportWidth: 10,
            viewportHeight: 10,
            naturalWidth: 500,
            naturalHeight: 500,
            zoom: 1,
            padding: -12,
        })!;
        expect(negativePadFallback.width).toBe(1);
        expect(negativePadFallback.height).toBe(1);
    });

    it('maps synchronized scroll offsets proportionally between split panes', () => {
        // 无可滚动范围时归零
        expect(computeSynchronizedScrollPosition(
            {scrollLeft: 0, scrollTop: 0, scrollWidth: 400, scrollHeight: 500, clientWidth: 400, clientHeight: 500},
            {scrollWidth: 400, scrollHeight: 500, clientWidth: 400, clientHeight: 500},
        )).toEqual({scrollLeft: 0, scrollTop: 0});

        // 相同与略有差异的尺寸均按归一化比例对齐
        expect(computeSynchronizedScrollPosition(
            {scrollLeft: 100, scrollTop: 250, scrollWidth: 600, scrollHeight: 1000, clientWidth: 400, clientHeight: 500},
            {scrollWidth: 620, scrollHeight: 1040, clientWidth: 400, clientHeight: 500},
        )).toEqual({scrollLeft: 110, scrollTop: 270});

        // 超出边界的滚动值被安全夹紧到 [0, max]
        expect(computeSynchronizedScrollPosition(
            {scrollLeft: -50, scrollTop: 9999, scrollWidth: 600, scrollHeight: 1000, clientWidth: 400, clientHeight: 500},
            {scrollWidth: 600, scrollHeight: 1000, clientWidth: 400, clientHeight: 500},
        )).toEqual({scrollLeft: 0, scrollTop: 500});
    });

    it('flips figure hover controls inside only when too close to page top', () => {
        expect(FIGURE_CONTROLS_TOP_CLEARANCE).toBe(38);
        expect(shouldPlaceFigureControlsInside(85)).toBe(false);
        expect(shouldPlaceFigureControlsInside(38)).toBe(false);
        expect(shouldPlaceFigureControlsInside(37.5)).toBe(true);
        expect(shouldPlaceFigureControlsInside(0)).toBe(true);
        expect(shouldPlaceFigureControlsInside(Number.NaN)).toBe(true);
        expect(shouldPlaceFigureControlsInside(45, 50)).toBe(true);
        expect(shouldPlaceFigureControlsInside(55, 50)).toBe(false);
    });
});
