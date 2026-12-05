/**
 * @file src/features/document-translation/ui/paperPopoverPosition.ts
 * 文件职责：计算学术实体悬浮卡的视口边缘自动翻转与防遮挡定位坐标，确保悬浮卡绝不遮挡当前阅读行。
 * 主要内容：根据锚点矩形、卡片尺寸和视口宽高自动选择下方、上方或左右侧安全位置，执行水平与垂直视口内夹紧，并输出箭头相对偏移量供视觉对齐。
 * 模块边界：纯几何坐标计算模块，不读取 DOM 布局属性也不操作浏览器窗口，供 PDF 阅读器与 ArXiv HTML 悬浮卡共用。
 */

export interface PopoverAnchorRect {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

export interface PopoverSize {
    readonly width: number;
    readonly height: number;
}

export interface PopoverViewportSize {
    readonly width: number;
    readonly height: number;
}

export type PopoverPlacement = 'bottom' | 'top' | 'right' | 'left';

export interface PopoverPositionResult {
    readonly left: number;
    readonly top: number;
    readonly placement: PopoverPlacement;
    readonly arrowOffset: number;
}

function clamp(value: number, min: number, max: number): number {
    if (max <= min) return min;
    return Math.max(min, Math.min(max, value));
}

/**
 * 计算悬浮卡防遮挡坐标：优先放在当前阅读行下方，空间不足自动翻转到上方；
 * 若上下均放不下则避让至左右侧；始终保证不遮盖锚点所在行并留在视口安全边距内。
 */
export function computePaperPopoverPosition(
    anchor: PopoverAnchorRect,
    popover: PopoverSize,
    viewport: PopoverViewportSize,
    options: {readonly margin?: number; readonly topMargin?: number; readonly gap?: number} = {},
): PopoverPositionResult {
    const margin = options.margin ?? 12;
    const topMargin = options.topMargin ?? margin;
    const gap = options.gap ?? 12;
    const anchorBottom = anchor.top + anchor.height;
    const anchorRight = anchor.left + anchor.width;
    const anchorCenterX = anchor.left + anchor.width / 2;
    const anchorCenterY = anchor.top + anchor.height / 2;

    const spaceBelow = viewport.height - anchorBottom - gap - margin;
    const spaceAbove = anchor.top - gap - topMargin;
    const spaceRight = viewport.width - anchorRight - gap - margin;
    const spaceLeft = anchor.left - gap - margin;

    let placement: PopoverPlacement;
    let left: number;
    let top: number;

    if (spaceBelow >= popover.height) {
        placement = 'bottom';
        top = anchorBottom + gap;
        left = clamp(anchorCenterX - popover.width / 2, margin, viewport.width - popover.width - margin);
    } else if (spaceAbove >= popover.height) {
        placement = 'top';
        top = anchor.top - gap - popover.height;
        left = clamp(anchorCenterX - popover.width / 2, margin, viewport.width - popover.width - margin);
    } else if (spaceRight >= popover.width || spaceLeft >= popover.width) {
        if (spaceRight >= spaceLeft) {
            placement = 'right';
            left = anchorRight + gap;
        } else {
            placement = 'left';
            left = Math.max(margin, anchor.left - gap - popover.width);
        }
        top = clamp(anchorCenterY - popover.height / 2, topMargin, viewport.height - popover.height - margin);
    } else if (spaceBelow >= spaceAbove) {
        placement = 'bottom';
        top = clamp(anchorBottom + gap, topMargin, viewport.height - popover.height - margin);
        left = clamp(anchorCenterX - popover.width / 2, margin, viewport.width - popover.width - margin);
    } else {
        placement = 'top';
        top = clamp(anchor.top - gap - popover.height, topMargin, viewport.height - popover.height - margin);
        left = clamp(anchorCenterX - popover.width / 2, margin, viewport.width - popover.width - margin);
    }

    const arrowOffset = placement === 'top' || placement === 'bottom'
        ? clamp(anchorCenterX - left, 16, Math.max(16, popover.width - 16))
        : clamp(anchorCenterY - top, 16, Math.max(16, popover.height - 16));

    return {
        left: Math.round(left),
        top: Math.round(top),
        placement,
        arrowOffset: Math.round(arrowOffset),
    };
}
