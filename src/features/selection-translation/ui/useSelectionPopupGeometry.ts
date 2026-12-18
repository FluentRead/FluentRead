/**
 * @file src/features/selection-translation/ui/useSelectionPopupGeometry.ts
 * 文件职责：封装划词翻译浮层的纯几何样式计算与可视视口缩放/安全区状态管理。
 * 主要内容：提供提示条、缩放样式、手动位置与尺寸夹边、拖边缩放、选区触发入口与目标语言菜单的纯几何计算函数，以及管理 pageZoom、viewportSize、popupScale、anchoredPopupMaxHeight 与惰性安全区缓存的 useSelectionPopupGeometry composable。
 * 模块边界：仅负责视口与浮层样式几何计算和局部响应式状态，不注册全局事件监听、不发送扩展消息，也不持有选区快照、手势会话或业务展示权威。
 */

import {computed, ref, toRaw, type Ref} from 'vue';
import {
    getSafeVisualViewportRect,
    getVisualViewportRect,
    type VisualViewportRect,
} from '@/src/platform/dom/visualViewport';

export interface PopupPoint {
    left: number;
    top: number;
}

export interface PopupDimensions {
    width: number;
    height: number;
}

export interface SelectionPopupRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export interface SelectionManualPopupGeometryInput {
    manualPosition: PopupPoint;
    manualSize: PopupDimensions | null;
    measuredWidth: number;
    viewport: VisualViewportRect;
    popupScale: number;
    anchoredPopupMaxHeight: number | null;
    manuallyAdjusted: boolean;
    compact: boolean;
}

export interface SelectionManualPopupGeometryResult {
    nextPosition: PopupPoint;
    nextSize: PopupDimensions | null;
    style: Record<string, string>;
}

export interface SelectionIndicatorStyleInput {
    anchor: SelectionPopupRect;
    isForward: boolean;
    viewport: VisualViewportRect;
    popupScale: number;
    touchInteraction: boolean;
    firefoxTouch: boolean;
}

export interface UseSelectionPopupGeometryOptions {
    touchInteraction: Readonly<Ref<boolean>>;
    readVisualViewportRect?: () => VisualViewportRect;
    readSafeVisualViewportRect?: () => VisualViewportRect;
}

const px = (value: number): string => `${value}px`;
const viewportKey = (rect: SelectionPopupRect): string => `${rect.left},${rect.top},${rect.right},${rect.bottom}`;

/** 正常卡至少保留 140px 内容外框和上下 12px 间距；不足时让整卡成为滚动所有者。 */
export function isShortSelectionViewport(
    viewportHeight: number,
    popupScale: number,
    anchoredPopupMaxHeight: number | null,
): boolean {
    return viewportHeight < 140 * popupScale + 24
        || (anchoredPopupMaxHeight !== null && anchoredPopupMaxHeight < 52 * popupScale);
}

/** 计算底部提示条在可视视口中的贴边坐标与紧凑内边距样式。 */
export function computeSelectionNoticeViewportStyle(
    viewport: VisualViewportRect,
    touchInteraction: boolean,
): Record<string, string> {
    const gap = touchInteraction ? 12 : 18;
    // 44px 动作加两侧 9px 内边距；先收外边距，极矮时再收内边距，不压小动作。
    const gapY = Math.min(gap, Math.max(0, (viewport.height - 62) / 2));
    const height = Math.max(1, viewport.height - gapY * 2);
    const padding = Math.min(9, Math.max(0, (height - 44) / 2));
    // 与主卡使用相同的布局坐标；不假设键盘出现后的 innerHeight 仍是布局视口高度。
    return {
        left: px(viewport.right - gap),
        top: px(viewport.bottom - gapY),
        right: 'auto',
        bottom: 'auto',
        transform: 'translate(-100%, -100%)',
        maxWidth: px(Math.max(1, viewport.width - gap * 2)),
        maxHeight: px(height),
        paddingBlock: px(padding),
        '--fr-notice-content-height': px(Math.max(1, height - padding * 2)),
        alignItems: height < 44 ? 'flex-start' : 'center',
    };
}

/** 计算划词卡片的缩放变换、最大宽高与极矮视口内边距变量。 */
export function computeSelectionTooltipScaleStyle(
    viewport: VisualViewportRect,
    popupScale: number,
    compact: boolean,
): Record<string, string> {
    const {width, height} = viewport;
    return {
        transform: `scale(${popupScale})`,
        transformOrigin: 'top left',
        maxWidth: px(Math.max(1, width - 24) / popupScale),
        maxHeight: px(Math.min(520, Math.max(1, height - (compact ? 0 : 20)) / popupScale)),
        ...(compact ? {'--fr-pad': px(Math.min(4, Math.max(0, (height / popupScale - 44) / 2)))} : {}),
    };
}

/** 计算手动定位或自动锚点夹边后的卡片位置、尺寸写回值与内联样式。 */
export function computeSelectionManualPopupGeometry(
    input: SelectionManualPopupGeometryInput,
): SelectionManualPopupGeometryResult {
    const {manualPosition, manualSize, measuredWidth, viewport, popupScale, anchoredPopupMaxHeight, manuallyAdjusted, compact} = input;
    const width = Math.min(measuredWidth, Math.max(1, viewport.width - 24));
    const left = Math.max(viewport.left + 12, Math.min(manualPosition.left, viewport.right - width - 12));
    // 临时退化只改变呈现，不写回用户几何；常规卡仍保留左上角和原高度限制。
    const minimumHeight = manuallyAdjusted || manualSize ? 140 * popupScale : 1;
    const top = compact
        ? viewport.top
        : Math.max(
            viewport.top + 12,
            Math.min(manualPosition.top, viewport.bottom - Math.min(minimumHeight, Math.max(1, viewport.height - 24)) - 12),
        );
    const availableHeight = compact ? viewport.height : Math.max(1, viewport.bottom - top - 12);
    const height = manualSize ? Math.min(manualSize.height, availableHeight) : undefined;
    const maxHeight = compact ? availableHeight : Math.min(anchoredPopupMaxHeight ?? 520 * popupScale, availableHeight);
    return {
        nextPosition: {left, top},
        nextSize: manualSize ? {width, height: height!} : null,
        style: {
            left: px(left),
            top: px(top),
            maxHeight: px((compact || manualSize ? availableHeight : maxHeight) / popupScale),
            ...(manualSize ? {width: px(width / popupScale)} : {}),
            ...(height !== undefined ? {height: px(height / popupScale)} : {}),
        },
    };
}

/** 计算拖边调整卡片尺寸后的目标位置与宽高，保持最小可读尺寸并受视口边距约束。 */
export function computeSelectionPopupResizeRect(
    rect: SelectionPopupRect,
    edge: string,
    dx: number,
    dy: number,
    viewport: VisualViewportRect,
    popupScale: number,
): {position: PopupPoint; size: PopupDimensions} {
    const minWidth = Math.min(280 * popupScale, Math.max(1, viewport.width - 24));
    const minHeight = Math.min(140 * popupScale, Math.max(1, viewport.height - 24));
    let {left, top, right, bottom} = rect;
    if (edge.includes('w')) left = Math.max(viewport.left + 12, Math.min(rect.left + dx, right - minWidth));
    if (edge.includes('e')) right = Math.min(viewport.right - 12, Math.max(rect.right + dx, left + minWidth));
    if (edge.includes('n')) top = Math.max(viewport.top + 12, Math.min(rect.top + dy, bottom - minHeight));
    if (edge.includes('s')) bottom = Math.min(viewport.bottom - 12, Math.max(rect.bottom + dy, top + minHeight));
    return {
        position: {left, top},
        size: {width: Math.max(1, right - left), height: Math.max(1, bottom - top)},
    };
}

/** 计算选区悬浮图标在鼠标/触摸与 Gecko 原生手柄避让场景下的位置样式。 */
export function computeSelectionIndicatorStyle(input: SelectionIndicatorStyleInput): Record<string, string> {
    const {anchor, isForward, viewport, popupScale, touchInteraction, firefoxTouch} = input;
    const viewportInset = (touchInteraction ? 28 : 14) * popupScale;
    // Gecko 的原生触摸手柄还覆盖文字端点；锚点距离独立于视口边距，不能一起放大。
    const anchorOffset = (firefoxTouch ? 72 : touchInteraction ? 28 : 14) * popupScale;
    const minEntryLeft = viewport.left + viewportInset;
    const maxEntryLeft = viewport.right - viewportInset;
    let entryLeft = isForward ? anchor.right + anchorOffset : anchor.left - anchorOffset;
    if (touchInteraction) {
        // 原生选区菜单在文字上方或下方；触摸入口放在端点所在行的侧面，不探测或猜测系统菜单尺寸。
        // 端点靠边时优先换到该行另一侧；整行都占满时仍由可见视口保留入口的完整触摸面积。
        const oppositeLeft = isForward ? anchor.left - anchorOffset : anchor.right + anchorOffset;
        if (entryLeft < minEntryLeft || entryLeft > maxEntryLeft) {
            if (oppositeLeft >= minEntryLeft && oppositeLeft <= maxEntryLeft) {
                entryLeft = oppositeLeft;
            } else if (firefoxTouch) {
                // 满行时选择远离两端的行内位置；普通夹边会把较大侧距重新压回原生手柄旁。
                const safeLeft = Math.max(anchor.left + anchorOffset, minEntryLeft);
                const safeRight = Math.min(anchor.right - anchorOffset, maxEntryLeft);
                if (safeLeft <= safeRight) entryLeft = (safeLeft + safeRight) / 2;
                // 极窄视口没有安全区时保留可见性退化，不声称此时仍能保证原生手柄侧距。
            }
        }
    }
    const rawEntryBottom = anchor.bottom + anchorOffset;
    const rawEntryTop = anchor.top - anchorOffset;
    const entryTop = touchInteraction
        ? (anchor.top + anchor.bottom) / 2
        : (rawEntryBottom > viewport.bottom - viewportInset && rawEntryTop >= viewport.top + viewportInset ? rawEntryTop : rawEntryBottom);
    return {
        left: px(Math.max(minEntryLeft, Math.min(maxEntryLeft, entryLeft))),
        top: px(Math.max(viewport.top + viewportInset, Math.min(viewport.bottom - viewportInset, entryTop))),
    };
}

/** 计算目标语言下拉菜单的展开方向、最大高度与缩放位置样式。 */
export function computeSelectionTargetMenuStyle(
    triggerRect: SelectionPopupRect,
    viewport: VisualViewportRect,
    popupScale: number,
    measuredHeight: number,
): Record<string, string> {
    const margin = 12;
    const gap = 6 * popupScale;
    const availableWidth = Math.max(1, (viewport.width - margin * 2) / popupScale);
    const width = Math.min(236, availableWidth);
    const scaledWidth = width * popupScale;
    const below = Math.max(0, viewport.bottom - triggerRect.bottom - margin - gap);
    const above = Math.max(0, triggerRect.top - viewport.top - margin - gap);
    const estimatedHeight = Math.min(288 * popupScale, measuredHeight || 288 * popupScale);
    const openUpward = below < estimatedHeight && above > below;
    const availableHeight = openUpward ? above : below;
    const viewportHeightBudget = Math.max(1, viewport.height - margin * 2);
    const maxHeightPx = Math.max(
        1,
        Math.min(288, Math.floor((availableHeight > 0 ? availableHeight : viewportHeightBudget) / popupScale)),
    );
    const finalScaledHeight = measuredHeight > 0 ? Math.min(measuredHeight, maxHeightPx * popupScale) : maxHeightPx * popupScale;
    const rawLeft = Math.max(viewport.left + margin, Math.min(triggerRect.left, viewport.right - margin - scaledWidth));
    const rawTop = openUpward
        ? Math.max(viewport.top + margin, triggerRect.top - gap - finalScaledHeight)
        : Math.max(viewport.top + margin, Math.min(viewport.bottom - margin - finalScaledHeight, triggerRect.bottom + gap));
    return {
        left: px(rawLeft),
        top: px(rawTop),
        width: px(width),
        transform: `scale(${popupScale})`,
        transformOrigin: 'top left',
        '--fr-target-menu-max-height': px(maxHeightPx),
    };
}

/** 管理划词浮层的可视视口安全区惰性缓存、页面缩放比例与派生样式。 */
export function useSelectionPopupGeometry(options: UseSelectionPopupGeometryOptions) {
    const readVisualViewportRect = options.readVisualViewportRect ?? getVisualViewportRect;
    const readSafeVisualViewportRect = options.readSafeVisualViewportRect ?? getSafeVisualViewportRect;
    const pageZoom = ref(1);
    const anchoredPopupMaxHeight = ref<number | null>(null);
    const initialRawViewport = readVisualViewportRect();
    let safeViewportInsets = {left: 0, top: 0, right: 0, bottom: 0};
    let safeViewportInsetsMeasured = false;
    let lastRawViewportKey = viewportKey(initialRawViewport);

    function readSafeViewportAndCacheInsets(): VisualViewportRect {
        const raw = readVisualViewportRect();
        lastRawViewportKey = viewportKey(raw);
        const safe = readSafeVisualViewportRect();
        safeViewportInsetsMeasured = true;
        safeViewportInsets = {
            left: Math.max(0, safe.left - raw.left),
            top: Math.max(0, safe.top - raw.top),
            right: Math.max(0, raw.right - safe.right),
            bottom: Math.max(0, raw.bottom - safe.bottom),
        };
        return safe;
    }

    function resetSafeViewportInsetsCache(): void {
        safeViewportInsetsMeasured = false;
        lastRawViewportKey = '';
    }

    const viewportSize = ref<VisualViewportRect>(initialRawViewport);

    function refreshViewportSize(): void {
        const raw = readVisualViewportRect();
        const key = viewportKey(raw);
        if (!safeViewportInsetsMeasured) {
            const rawChanged = key !== lastRawViewportKey;
            const unchangedFromInitial = toRaw(viewportSize.value) === initialRawViewport;
            const safe = readSafeViewportAndCacheInsets();
            if (unchangedFromInitial || rawChanged) viewportSize.value = safe;
            return;
        }
        if (key === lastRawViewportKey) return;
        lastRawViewportKey = key;
        const left = raw.left + safeViewportInsets.left;
        const top = raw.top + safeViewportInsets.top;
        const right = Math.max(left + 1, raw.right - safeViewportInsets.right);
        const bottom = Math.max(top + 1, raw.bottom - safeViewportInsets.bottom);
        viewportSize.value = {left, top, right, bottom, width: right - left, height: bottom - top};
    }

    const popupScale = computed(() => 1 / pageZoom.value);
    const isShortViewport = () => isShortSelectionViewport(
        viewportSize.value.height,
        popupScale.value,
        anchoredPopupMaxHeight.value,
    );
    const noticeViewportStyle = computed(() =>
        computeSelectionNoticeViewportStyle(viewportSize.value, options.touchInteraction.value),
    );
    const tooltipScaleStyle = computed(() =>
        computeSelectionTooltipScaleStyle(viewportSize.value, popupScale.value, isShortViewport()),
    );

    return {
        pageZoom,
        viewportSize,
        popupScale,
        anchoredPopupMaxHeight,
        readSafeViewportAndCacheInsets,
        resetSafeViewportInsetsCache,
        refreshViewportSize,
        isShortViewport,
        noticeViewportStyle,
        tooltipScaleStyle,
    };
}
