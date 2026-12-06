/**
 * @file src/features/input-translation/content/tooltipPositioning.ts
 * 文件职责：为输入框翻译提示条提供同源 iframe 视口坐标换算、编辑器亮度主题采样、活动光标/可见交集智能锚定以及 ResizeObserver 与 rAF 滚动追踪绑定。
 * 主要内容：导出 getViewportElementRect、resolveThemeMode 与 bindTooltipPositioning；负责沿同源 iframe 链累加坐标偏移、缓存安全视觉视口 insets、按光标/大文本框/普通控件三策略定位提示卡片，并在卸载或切换目标时完整解除所有滚动、尺寸与动画帧监听。
 * 模块边界：仅处理提示条的几何测量、定位样式与视口事件监听，不创建或销毁 ShadowRoot，也不渲染提示条内部按钮与文案。
 */
import {
    clampToVisualViewport,
    getSafeVisualViewportRect,
    getVisualViewportRect,
    type VisualViewportRect,
} from '@/src/platform/dom/visualViewport';
import {isFormControl} from './inputBox';

interface SafeInsets {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

export interface RectBox {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
}

export interface TooltipPositioningState {
    cachedInsets: SafeInsets;
    cachedSafeViewport: VisualViewportRect;
}

export const DEFAULT_VIEWPORT: VisualViewportRect = {left: 0, top: 0, right: 1024, bottom: 768, width: 1024, height: 768};
export const ZERO_INSETS: SafeInsets = {top: 0, right: 0, bottom: 0, left: 0};

function parseCssColorLuminance(color: string): number | null {
    const match = color.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?|\.\d+))?\s*\)$/i);
    if (!match) return null;
    const alpha = match[4] === undefined ? 1 : Number(match[4]);
    if (alpha < 0.2) return null;
    return (0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3])) / 255;
}

/** 显式明暗主题优先；auto 模式下沿编辑器祖先链采样不透明背景亮度，匹配宿主深浅色。 */
export function resolveThemeMode(theme: string | undefined, element: HTMLElement): 'light' | 'dark' | 'auto' {
    if (theme === 'light' || theme === 'dark') return theme;
    const view = element.ownerDocument?.defaultView;
    if (!view || typeof view.getComputedStyle !== 'function') return 'auto';
    let current: Element | null = element;
    for (let depth = 0; depth < 6 && current; depth += 1) {
        try {
            const bg = view.getComputedStyle(current).backgroundColor || '';
            const luminance = parseCssColorLuminance(bg);
            if (luminance !== null) return luminance < 0.5 ? 'dark' : 'light';
        } catch {
            return 'auto';
        }
        current = current.parentElement;
    }
    return 'auto';
}

/** 沿同源 iframe 链向上遍历直到顶级文档，供坐标偏移累加与 iframe 内滚动监听复用。 */
function walkSameOriginFrames(
    doc: Document | null | undefined,
    rootDocument: Document,
    visit: (frameView: Window | null, frame: Element | null) => void,
): void {
    let currentDoc = doc ?? null;
    while (currentDoc && currentDoc !== rootDocument) {
        const frameView = currentDoc.defaultView ?? null;
        let frame: Element | null = null;
        try {
            frame = frameView?.frameElement ?? null;
        } catch {
            visit(frameView, null);
            break;
        }
        visit(frameView, frame);
        if (!frame) break;
        currentDoc = frame.ownerDocument;
    }
}

/** 计算同源 iframe 嵌套文档相对于顶级文档的视口坐标偏移。 */
function getIframeOffset(doc: Document | null | undefined, rootDocument: Document): {x: number; y: number} {
    let x = 0;
    let y = 0;
    walkSameOriginFrames(doc, rootDocument, (_frameView, frame) => {
        if (frame && typeof frame.getBoundingClientRect === 'function') {
            const frameRect = frame.getBoundingClientRect();
            x += frameRect.left;
            y += frameRect.top;
        }
    });
    return {x, y};
}

/** 收集目标元素所在同源 iframe 链上的中间窗口，用于在 iframe 内部滚动时保持提示条跟随锚定。 */
function collectFrameViews(doc: Document | null | undefined, rootDocument: Document): Window[] {
    const views: Window[] = [];
    walkSameOriginFrames(doc, rootDocument, (frameView) => {
        if (frameView && typeof frameView.addEventListener === 'function') {
            views.push(frameView);
        }
    });
    return views;
}

/** 把目标元素的矩形换算到顶级视口坐标系，兼容同源 iframe 内的 TinyMCE/CKEditor/邮件编辑器。 */
export function getViewportElementRect(element: HTMLElement, rootDocument: Document): RectBox {
    const raw = element.getBoundingClientRect();
    const offset = getIframeOffset(element.ownerDocument, rootDocument);
    const rawTop = typeof raw.top === 'number' ? raw.top : 0;
    const left = raw.left + offset.x;
    const top = rawTop + offset.y;
    const width = raw.width;
    const height = typeof raw.height === 'number' ? raw.height : Math.max(0, raw.bottom - rawTop);
    const right = typeof raw.right === 'number' ? raw.right + offset.x : left + width;
    const bottom = raw.bottom + offset.y;
    return {left, top, right, bottom, width, height};
}

/** 尝试读取富文本编辑宿主当前活动光标的顶级视口矩形；无有效选区或全零矩形时返回 null。 */
function getCaretAnchorRect(element: HTMLElement, rootDocument: Document): RectBox | null {
    const root = element.getRootNode?.() as (Node & {getSelection?: () => Selection | null}) | undefined;
    const selection = (root && root !== element.ownerDocument && typeof root.getSelection === 'function'
        ? root.getSelection()
        : null) ?? element.ownerDocument?.getSelection?.() ?? null;
    if (!selection || selection.rangeCount < 1) return null;
    const range = selection.getRangeAt(0);
    if (!element.contains?.(range.endContainer) || typeof range.getBoundingClientRect !== 'function') return null;
    const raw = range.getBoundingClientRect();
    if (raw.width === 0 && raw.height === 0 && raw.left === 0 && raw.top === 0) return null;
    const offset = getIframeOffset(element.ownerDocument, rootDocument);
    return {
        left: raw.left + offset.x,
        top: raw.top + offset.y,
        right: raw.right + offset.x,
        bottom: raw.bottom + offset.y,
        width: raw.width,
        height: raw.height,
    };
}

function applyInsets(raw: VisualViewportRect, insets: SafeInsets): VisualViewportRect {
    const left = raw.left + insets.left;
    const top = raw.top + insets.top;
    const right = Math.max(left + 1, raw.right - insets.right);
    const bottom = Math.max(top + 1, raw.bottom - insets.bottom);
    return {left, top, right, bottom, width: right - left, height: bottom - top};
}

function refreshSafeViewportState(view: Window | null, state: TooltipPositioningState): void {
    if (!view) {
        state.cachedInsets = ZERO_INSETS;
        state.cachedSafeViewport = DEFAULT_VIEWPORT;
        return;
    }
    const raw = getVisualViewportRect(view);
    const safe = getSafeVisualViewportRect(view);
    state.cachedInsets = {
        left: Math.max(0, safe.left - raw.left),
        top: Math.max(0, safe.top - raw.top),
        right: Math.max(0, raw.right - safe.right),
        bottom: Math.max(0, raw.bottom - safe.bottom),
    };
    state.cachedSafeViewport = safe;
}

function computeAnchorPoint(
    rect: RectBox,
    anchorCaret: RectBox | null,
    size: {width: number; height: number},
    viewport: VisualViewportRect,
    verticalGap: number,
): {left: number; top: number} {
    const {width, height} = size;
    if (anchorCaret) {
        return {
            left: anchorCaret.left,
            top: anchorCaret.bottom + height + verticalGap <= viewport.bottom
                ? anchorCaret.bottom + verticalGap
                : anchorCaret.top - height - verticalGap,
        };
    }
    if (rect.width >= 420 || rect.height >= 180) {
        // 长文本域或无活动光标的大编辑器按视口可见交集锚定，防止顶部滚出屏幕后出现负坐标偏移。
        const visibleTop = Math.max(rect.top, viewport.top);
        const visibleBottom = Math.min(rect.bottom, viewport.bottom);
        const visibleRight = Math.min(rect.right, viewport.right);
        return {
            left: visibleRight - width - 8,
            top: visibleTop - height - verticalGap >= viewport.top + verticalGap
                ? visibleTop - height - verticalGap
                : Math.min(visibleTop + 8, Math.max(viewport.top + verticalGap, visibleBottom - height - 8)),
        };
    }
    return {
        left: rect.left + (rect.width - width) / 2,
        top: rect.bottom + height + verticalGap <= viewport.bottom
            ? rect.bottom + verticalGap
            : rect.top - height - verticalGap,
    };
}

function createTooltipPositioner(
    rootDocument: Document,
    tooltip: HTMLElement,
    element: HTMLElement,
    state: TooltipPositioningState,
): () => void {
    let appliedSizingKey = '';
    return () => {
        const rect = getViewportElementRect(element, rootDocument);
        const viewport = state.cachedSafeViewport;
        const offscreen = rect.bottom < viewport.top
            || rect.top > viewport.bottom
            || rect.right < viewport.left
            || rect.left > viewport.right;
        tooltip.style.visibility = offscreen ? 'hidden' : '';

        // 高度不足 84 时先回收留白；可用高度至少 44 时仍给完整触控按钮留出内容空间。
        // 仅在视口尺寸变化时写入约束样式，避免滚动 rAF 中反复写样式再读取布局造成强制重排。
        const verticalGap = Math.max(0, Math.min(12, (viewport.height - 60) / 2));
        const sizingKey = `${viewport.width}:${viewport.height}`;
        if (sizingKey !== appliedSizingKey) {
            appliedSizingKey = sizingKey;
            const paddingBlock = Math.max(0, Math.min(8, (viewport.height - 44) / 2));
            tooltip.style.paddingBlock = `${paddingBlock}px`;
            tooltip.style.maxWidth = `${Math.max(1, Math.min(360, viewport.width - 24))}px`;
            tooltip.style.maxHeight = `${Math.max(1, viewport.height - verticalGap * 2)}px`;
        }
        const bounds = tooltip.getBoundingClientRect();
        const width = bounds.width || 120;
        const height = bounds.height || 44;

        const caretRect = isFormControl(element) ? null : getCaretAnchorRect(element, rootDocument);
        const anchorCaret = caretRect
            && caretRect.bottom >= viewport.top
            && caretRect.top <= viewport.bottom
            && caretRect.right >= viewport.left
            && caretRect.left <= viewport.right
            ? caretRect
            : null;

        const point = computeAnchorPoint(rect, anchorCaret, {width, height}, viewport, verticalGap);
        const placement = clampToVisualViewport(point, {width, height}, viewport);
        const verticalPlacement = clampToVisualViewport(point, {width, height}, viewport, verticalGap);
        tooltip.style.left = `${placement.left}px`;
        tooltip.style.top = `${verticalPlacement.top}px`;
    };
}

export interface BindTooltipPositioningParams {
    rootDocument: Document;
    tooltip: HTMLElement;
    element: HTMLElement;
    state: TooltipPositioningState;
    isCurrentUi: () => boolean;
}

export interface TooltipPositioningBinding {
    reposition: () => void;
    dispose: () => void;
}

/** 绑定目标输入框的视口滚动、窗口缩放、visualViewport 与 ResizeObserver 定位跟踪。 */
export function bindTooltipPositioning(params: BindTooltipPositioningParams): TooltipPositioningBinding {
    const {rootDocument, tooltip, element, state, isCurrentUi} = params;
    const view = rootDocument.defaultView;
    const position = createTooltipPositioner(rootDocument, tooltip, element, state);

    refreshSafeViewportState(view, state);
    position();

    let positionFrame: number | undefined;
    let positionActive = true;
    let needsSafeRefresh = false;
    let needsViewportScrollRefresh = false;

    const runPosition = () => {
        if (!positionActive || !isCurrentUi()) return;
        if (needsSafeRefresh) {
            needsSafeRefresh = false;
            needsViewportScrollRefresh = false;
            refreshSafeViewportState(view, state);
        } else if (needsViewportScrollRefresh && view) {
            needsViewportScrollRefresh = false;
            state.cachedSafeViewport = applyInsets(getVisualViewportRect(view), state.cachedInsets);
        }
        position();
    };

    const schedule = (kind: 'scroll' | 'viewportScroll' | 'resize') => {
        if (!positionActive) return;
        if (kind === 'resize') needsSafeRefresh = true;
        else if (kind === 'viewportScroll') needsViewportScrollRefresh = true;
        if (positionFrame !== undefined) return;
        if (typeof view?.requestAnimationFrame !== 'function') {
            runPosition();
            return;
        }
        positionFrame = view.requestAnimationFrame(() => {
            positionFrame = undefined;
            runPosition();
        });
    };

    const onScroll = () => schedule('scroll');
    const onResize = () => schedule('resize');
    const onViewportScroll = () => schedule('viewportScroll');

    const frameViews = collectFrameViews(element.ownerDocument, rootDocument);
    view?.addEventListener?.('scroll', onScroll, {capture: true, passive: true});
    for (const frameView of frameViews) frameView.addEventListener('scroll', onScroll, {capture: true, passive: true});
    view?.addEventListener?.('resize', onResize, {passive: true});
    const visualViewport = view?.visualViewport;
    visualViewport?.addEventListener('resize', onResize);
    visualViewport?.addEventListener('scroll', onViewportScroll, {passive: true});

    let resizeObserver: ResizeObserver | null = null;
    if (typeof view?.ResizeObserver === 'function') {
        resizeObserver = new view.ResizeObserver(() => schedule('scroll'));
        try { resizeObserver.observe(element); } catch { /* 模拟元素无真实 Node 原型时跳过观察。 */ }
    }

    return {
        reposition: position,
        dispose: () => {
            positionActive = false;
            if (positionFrame !== undefined) view?.cancelAnimationFrame(positionFrame);
            positionFrame = undefined;
            view?.removeEventListener?.('scroll', onScroll, true);
            for (const frameView of frameViews) frameView.removeEventListener('scroll', onScroll, true);
            view?.removeEventListener?.('resize', onResize);
            visualViewport?.removeEventListener('resize', onResize);
            visualViewport?.removeEventListener('scroll', onViewportScroll);
            resizeObserver?.disconnect();
            resizeObserver = null;
        },
    };
}
