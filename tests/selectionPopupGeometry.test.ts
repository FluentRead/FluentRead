/**
 * @file tests/selectionPopupGeometry.test.ts
 * 文件职责：验证划词翻译浮层纯几何计算与视口安全区缩放 composable 的全部边界分支。
 * 主要内容：覆盖短视口判定、提示条紧凑退化、卡片缩放样式、手动定位与拖边缩放夹边、鼠标/触摸/Firefox 手柄避让入口坐标、目标语言菜单上下翻转以及惰性 safe-area inset 测量与缓存刷新。
 * 模块边界：仅测试 useSelectionPopupGeometry.ts 导出的纯函数与局部响应式状态，不挂载整张 SelectionTranslator 组件，也不访问真实浏览器扩展消息。
 */

import {ref} from 'vue';
import {describe, expect, it, vi} from 'vitest';
import type {VisualViewportRect} from '@/src/platform/dom/visualViewport';
import {
    computeSelectionIndicatorStyle,
    computeSelectionManualPopupGeometry,
    computeSelectionNoticeViewportStyle,
    computeSelectionPopupResizeRect,
    computeSelectionTargetMenuStyle,
    computeSelectionTooltipScaleStyle,
    isShortSelectionViewport,
    useSelectionPopupGeometry,
} from '@/src/features/selection-translation/ui/useSelectionPopupGeometry';

const desktopViewport: VisualViewportRect = {
    left: 0,
    top: 0,
    right: 1280,
    bottom: 800,
    width: 1280,
    height: 800,
};

describe('useSelectionPopupGeometry', () => {
    it('detects short viewports from both viewport height and constrained anchored height', () => {
        expect(isShortSelectionViewport(800, 1, null)).toBe(false);
        expect(isShortSelectionViewport(163, 1, null)).toBe(true);
        expect(isShortSelectionViewport(800, 1, 51)).toBe(true);
        expect(isShortSelectionViewport(800, 1, 52)).toBe(false);
        expect(isShortSelectionViewport(300, 2, null)).toBe(true);
    });

    it('computes notice viewport styles for desktop, touch, and ultra-short viewports', () => {
        const desktop = computeSelectionNoticeViewportStyle(desktopViewport, false);
        expect(desktop).toMatchObject({
            left: '1262px',
            top: '782px',
            maxWidth: '1244px',
            maxHeight: '764px',
            paddingBlock: '9px',
            alignItems: 'center',
        });

        const tinyTouch = computeSelectionNoticeViewportStyle(
            {left: 10, top: 20, right: 210, bottom: 50, width: 200, height: 30},
            true,
        );
        expect(tinyTouch).toMatchObject({
            left: '198px',
            top: '50px',
            maxWidth: '176px',
            maxHeight: '30px',
            paddingBlock: '0px',
            '--fr-notice-content-height': '30px',
            alignItems: 'flex-start',
        });
    });

    it('computes tooltip scale styles for normal and compact viewports', () => {
        const normal = computeSelectionTooltipScaleStyle(desktopViewport, 0.5, false);
        expect(normal).toEqual({
            transform: 'scale(0.5)',
            transformOrigin: 'top left',
            maxWidth: '2512px',
            maxHeight: '520px',
        });

        const compact = computeSelectionTooltipScaleStyle(
            {left: 0, top: 0, right: 320, bottom: 48, width: 320, height: 48},
            1,
            true,
        );
        expect(compact).toEqual({
            transform: 'scale(1)',
            transformOrigin: 'top left',
            maxWidth: '296px',
            maxHeight: '48px',
            '--fr-pad': '2px',
        });
    });

    it('computes manual popup geometry for auto-sized, manually-resized, anchored, and compact cards', () => {
        const autoSized = computeSelectionManualPopupGeometry({
            manualPosition: {left: 1100, top: 760},
            manualSize: null,
            measuredWidth: 360,
            viewport: desktopViewport,
            popupScale: 1,
            anchoredPopupMaxHeight: null,
            manuallyAdjusted: false,
            compact: false,
        });
        expect(autoSized.nextPosition).toEqual({left: 908, top: 760});
        expect(autoSized.nextSize).toBeNull();
        expect(autoSized.style).toEqual({
            left: '908px',
            top: '760px',
            maxHeight: '28px',
        });

        const manuallyResized = computeSelectionManualPopupGeometry({
            manualPosition: {left: -40, top: 700},
            manualSize: {width: 420, height: 300},
            measuredWidth: 420,
            viewport: desktopViewport,
            popupScale: 2,
            anchoredPopupMaxHeight: 200,
            manuallyAdjusted: true,
            compact: false,
        });
        expect(manuallyResized.nextPosition).toEqual({left: 12, top: 508});
        expect(manuallyResized.nextSize).toEqual({width: 420, height: 280});
        expect(manuallyResized.style).toEqual({
            left: '12px',
            top: '508px',
            maxHeight: '140px',
            width: '210px',
            height: '140px',
        });

        const compactAnchored = computeSelectionManualPopupGeometry({
            manualPosition: {left: 100, top: 80},
            manualSize: null,
            measuredWidth: 300,
            viewport: {left: 0, top: 10, right: 400, bottom: 90, width: 400, height: 80},
            popupScale: 1,
            anchoredPopupMaxHeight: 40,
            manuallyAdjusted: false,
            compact: true,
        });
        expect(compactAnchored.nextPosition).toEqual({left: 88, top: 10});
        expect(compactAnchored.style).toEqual({
            left: '88px',
            top: '10px',
            maxHeight: '80px',
        });

        const nonCompactWithAnchorCap = computeSelectionManualPopupGeometry({
            manualPosition: {left: 100, top: 100},
            manualSize: null,
            measuredWidth: 300,
            viewport: desktopViewport,
            popupScale: 1,
            anchoredPopupMaxHeight: 220,
            manuallyAdjusted: false,
            compact: false,
        });
        expect(nonCompactWithAnchorCap.style.maxHeight).toBe('220px');
    });

    it('computes popup resize rectangles across all four edges with minimum and viewport clamps', () => {
        const base = {left: 200, top: 200, right: 600, bottom: 500};
        const nw = computeSelectionPopupResizeRect(base, 'nw', -300, -300, desktopViewport, 1);
        expect(nw).toEqual({position: {left: 12, top: 12}, size: {width: 588, height: 488}});

        const se = computeSelectionPopupResizeRect(base, 'se', 900, 600, desktopViewport, 1);
        expect(se).toEqual({position: {left: 200, top: 200}, size: {width: 1068, height: 588}});

        const shrunk = computeSelectionPopupResizeRect(base, 'nw', 500, 500, desktopViewport, 1);
        expect(shrunk).toEqual({position: {left: 320, top: 360}, size: {width: 280, height: 140}});

        const tinyViewport = {left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20};
        const tinyResized = computeSelectionPopupResizeRect({left: 2, top: 2, right: 18, bottom: 18}, 'nwse', 50, 50, tinyViewport, 1);
        expect(tinyResized.size.width).toBeGreaterThanOrEqual(1);
        expect(tinyResized.size.height).toBeGreaterThanOrEqual(1);
    });

    it('computes indicator placement for mouse forward/backward, touch flip, Firefox full-line safe zone, and narrow fallback', () => {
        const mouseForward = computeSelectionIndicatorStyle({
            anchor: {left: 100, top: 100, right: 200, bottom: 120},
            isForward: true,
            viewport: desktopViewport,
            popupScale: 1,
            touchInteraction: false,
            firefoxTouch: false,
        });
        expect(mouseForward).toEqual({left: '214px', top: '134px'});

        const mouseNearBottom = computeSelectionIndicatorStyle({
            anchor: {left: 100, top: 760, right: 200, bottom: 785},
            isForward: false,
            viewport: desktopViewport,
            popupScale: 1,
            touchInteraction: false,
            firefoxTouch: false,
        });
        expect(mouseNearBottom).toEqual({left: '86px', top: '746px'});

        const touchFlipsToOppositeSide = computeSelectionIndicatorStyle({
            anchor: {left: 100, top: 200, right: 1260, bottom: 220},
            isForward: true,
            viewport: desktopViewport,
            popupScale: 1,
            touchInteraction: true,
            firefoxTouch: false,
        });
        expect(touchFlipsToOppositeSide).toEqual({left: '72px', top: '210px'});

        const touchBackwardFlips = computeSelectionIndicatorStyle({
            anchor: {left: 10, top: 200, right: 400, bottom: 220},
            isForward: false,
            viewport: desktopViewport,
            popupScale: 1,
            touchInteraction: true,
            firefoxTouch: false,
        });
        expect(touchBackwardFlips).toEqual({left: '428px', top: '210px'});

        const touchFullLineNonFirefox = computeSelectionIndicatorStyle({
            anchor: {left: 5, top: 200, right: 1275, bottom: 220},
            isForward: true,
            viewport: desktopViewport,
            popupScale: 1,
            touchInteraction: true,
            firefoxTouch: false,
        });
        expect(touchFullLineNonFirefox).toEqual({left: '1252px', top: '210px'});

        const firefoxFullLineMidpoint = computeSelectionIndicatorStyle({
            anchor: {left: 10, top: 200, right: 390, bottom: 220},
            isForward: true,
            viewport: {left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600},
            popupScale: 1,
            touchInteraction: true,
            firefoxTouch: true,
        });
        expect(firefoxFullLineMidpoint).toEqual({left: '200px', top: '210px'});

        const firefoxUltraNarrowFallback = computeSelectionIndicatorStyle({
            anchor: {left: 10, top: 200, right: 90, bottom: 220},
            isForward: true,
            viewport: {left: 0, top: 0, right: 100, bottom: 600, width: 100, height: 600},
            popupScale: 1,
            touchInteraction: true,
            firefoxTouch: true,
        });
        expect(firefoxUltraNarrowFallback).toEqual({left: '72px', top: '210px'});

        const touchInBounds = computeSelectionIndicatorStyle({
            anchor: {left: 200, top: 200, right: 300, bottom: 220},
            isForward: true,
            viewport: desktopViewport,
            popupScale: 1,
            touchInteraction: true,
            firefoxTouch: false,
        });
        expect(touchInBounds).toEqual({left: '328px', top: '210px'});
    });

    it('computes target language menu styles opening downward, upward, and with zero available space fallback', () => {
        const downward = computeSelectionTargetMenuStyle(
            {left: 100, top: 100, right: 200, bottom: 130},
            desktopViewport,
            1,
            0,
        );
        expect(downward).toEqual({
            left: '100px',
            top: '136px',
            width: '236px',
            transform: 'scale(1)',
            transformOrigin: 'top left',
            '--fr-target-menu-max-height': '288px',
        });

        const upward = computeSelectionTargetMenuStyle(
            {left: 1180, top: 700, right: 1260, bottom: 730},
            desktopViewport,
            1,
            180,
        );
        expect(upward).toEqual({
            left: '1032px',
            top: '514px',
            width: '236px',
            transform: 'scale(1)',
            transformOrigin: 'top left',
            '--fr-target-menu-max-height': '288px',
        });

        const zeroSpace = computeSelectionTargetMenuStyle(
            {left: 20, top: 12, right: 120, bottom: 100},
            {left: 0, top: 0, right: 300, bottom: 110, width: 300, height: 110},
            1,
            150,
        );
        expect(zeroSpace).toMatchObject({
            top: '12px',
            '--fr-target-menu-max-height': '86px',
        });

        const narrowShort = computeSelectionTargetMenuStyle(
            {left: 20, top: 20, right: 100, bottom: 44},
            {left: 0, top: 0, right: 160, bottom: 120, width: 160, height: 120},
            1,
            200,
        );
        expect(narrowShort).toMatchObject({
            left: '12px',
            width: '136px',
            top: '50px',
            '--fr-target-menu-max-height': '58px',
        });
    });

    it('lazily measures safe viewport insets on first refresh and caches them across subsequent refreshes', () => {
        let raw: VisualViewportRect = {left: 0, top: 0, right: 400, bottom: 800, width: 400, height: 800};
        const safe: VisualViewportRect = {left: 10, top: 44, right: 390, bottom: 766, width: 380, height: 722};
        const readVisualViewportRect = vi.fn(() => raw);
        const readSafeVisualViewportRect = vi.fn(() => safe);
        const touchInteraction = ref(false);

        const geometry = useSelectionPopupGeometry({
            touchInteraction,
            readVisualViewportRect,
            readSafeVisualViewportRect,
        });
        // Cold start does not probe safe viewport DOM until first refresh.
        expect(readSafeVisualViewportRect).not.toHaveBeenCalled();
        expect(geometry.viewportSize.value).toEqual(raw);
        expect(geometry.popupScale.value).toBe(1);
        expect(geometry.isShortViewport()).toBe(false);

        // First refresh measures and caches safe viewport insets.
        geometry.refreshViewportSize();
        expect(readSafeVisualViewportRect).toHaveBeenCalledTimes(1);
        expect(geometry.viewportSize.value).toEqual(safe);
        expect(geometry.noticeViewportStyle.value.left).toBe('372px');
        expect(geometry.tooltipScaleStyle.value.transform).toBe('scale(1)');

        // Same raw viewport key does not reallocate viewportSize.
        const initialRef = geometry.viewportSize.value;
        geometry.refreshViewportSize();
        expect(geometry.viewportSize.value).toBe(initialRef);

        // Keyboard shrink changes raw viewport and reuses cached safe insets without re-probing DOM.
        raw = {left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200};
        geometry.refreshViewportSize();
        expect(readSafeVisualViewportRect).toHaveBeenCalledTimes(1);
        expect(geometry.viewportSize.value).toEqual({
            left: 10,
            top: 44,
            right: 390,
            bottom: 166,
            width: 380,
            height: 122,
        });
        expect(geometry.isShortViewport()).toBe(true);

        // Resetting safe-area cache forces the next refresh to re-probe safe viewport insets.
        geometry.resetSafeViewportInsetsCache();
        geometry.refreshViewportSize();
        expect(readSafeVisualViewportRect).toHaveBeenCalledTimes(2);
        expect(geometry.viewportSize.value).toEqual(safe);

        // Changing zoom updates popupScale and tooltipScaleStyle reactively.
        geometry.pageZoom.value = 2;
        expect(geometry.popupScale.value).toBe(0.5);
        expect(geometry.tooltipScaleStyle.value.transform).toBe('scale(0.5)');

        // If caller already replaced viewportSize before first refresh and raw rect has not changed, keep caller's rect.
        const customRaw: VisualViewportRect = {left: 0, top: 0, right: 500, bottom: 700, width: 500, height: 700};
        const customOverride: VisualViewportRect = {left: 5, top: 5, right: 495, bottom: 695, width: 490, height: 690};
        const lazyCustom = useSelectionPopupGeometry({
            touchInteraction,
            readVisualViewportRect: () => customRaw,
            readSafeVisualViewportRect: () => safe,
        });
        lazyCustom.viewportSize.value = customOverride;
        lazyCustom.refreshViewportSize();
        expect(lazyCustom.viewportSize.value).toEqual(customOverride);

        // Default viewport readers work without custom overrides.
        vi.stubGlobal('window', {
            innerWidth: 1024,
            innerHeight: 768,
            visualViewport: {width: 1024, height: 768, offsetLeft: 0, offsetTop: 0},
            document: {},
        });
        try {
            const defaultGeometry = useSelectionPopupGeometry({touchInteraction});
            expect(defaultGeometry.viewportSize.value).toEqual({
                left: 0,
                top: 0,
                right: 1024,
                bottom: 768,
                width: 1024,
                height: 768,
            });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
