/**
 * @file src/features/input-translation/content/tooltipUi.ts
 *
 * 文件职责：封装输入框翻译封闭 Shadow Root 状态提示条的单实例挂载复用、独立样式注入、同源 iframe/光标/可见交集智能定位、宿主亮度自适应主题、ResizeObserver 与 rAF 滚动追踪、悬停/聚焦暂停自动消失及退场清理生命周期。
 * 主要内容：导出 createInputTranslationTooltipController 与 getViewportElementRect；从 ./tooltip.css?inline 加载可由 userscript 自动压缩的样式，支持 translating/success/info/error 四类状态、可选目标语言详情后缀、auto 主题下的宿主编辑器背景亮度采样、富文本活动光标锚定、长文本域视口可见区锚定、横纵向离屏自动隐藏，以及降级预览卡片底栏排版的一键复制（含剪贴板回退）与关闭操作。
 * 模块边界：仅负责提示 UI 的渲染、定位和定时清理，不直接发起翻译请求或修改输入框文本；所有界面文案通过 @/src/core/i18n 的 inputWriting.* 键获取，控件类型判定来自 inputBox.ts，请求代次与启用校验由调用方注入。
 */

import type {ShadowRootContentScriptUi} from 'wxt/utils/content-script-ui/shadow-root';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import {
    clampToVisualViewport,
    getSafeVisualViewportRect,
    getVisualViewportRect,
    type VisualViewportRect,
} from '@/src/platform/dom/visualViewport';
import type {InputTranslationContentDependencies} from './configKey';
import {isFormControl} from './inputBox';
import tooltipCss from './tooltip.css?inline';

export type InputTooltipType = 'translating' | 'success' | 'info' | 'error';

export interface InputTooltipAction {
    labelKey: string;
    action: string;
    onAction: () => Promise<void> | void;
}

interface SafeInsets {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

interface RectBox {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
}

const DEFAULT_VIEWPORT: VisualViewportRect = {left: 0, top: 0, right: 1024, bottom: 768, width: 1024, height: 768};
const ZERO_INSETS: SafeInsets = {top: 0, right: 0, bottom: 0, left: 0};

function parseCssColorLuminance(color: string): number | null {
    const match = color.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?|\.\d+))?\s*\)$/i);
    if (!match) return null;
    const alpha = match[4] === undefined ? 1 : Number(match[4]);
    if (alpha < 0.2) return null;
    return (0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3])) / 255;
}

/** 显式明暗主题优先；auto 模式下沿编辑器祖先链采样不透明背景亮度，匹配宿主深浅色。 */
function resolveThemeMode(theme: string | undefined, element: HTMLElement): 'light' | 'dark' | 'auto' {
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

function createStatusIcon(doc: Document, type: InputTooltipType): HTMLElement {
    const icon = doc.createElement('span');
    icon.className = `fluent-input-icon fluent-input-icon-${type}`;
    icon.setAttribute('aria-hidden', 'true');
    if (type === 'translating') {
        const spinner = doc.createElement('span');
        spinner.className = 'fluent-input-spinner';
        icon.appendChild(spinner);
        return icon;
    }
    if (typeof doc.createElementNS === 'function') {
        const svgNs = 'http://www.w3.org/2000/svg';
        const svg = doc.createElementNS(svgNs, 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('width', '14');
        svg.setAttribute('height', '14');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '1.8');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        const path = doc.createElementNS(svgNs, 'path');
        path.setAttribute('d', type === 'success'
            ? 'M3.5 8.5 6.5 11.5 12.5 4.5'
            : type === 'info'
                ? 'M8 7.5v4M8 4.8h.01'
                : 'M8 4.5v4.5M8 11.5h.01');
        svg.appendChild(path);
        icon.appendChild(svg);
    } else {
        icon.textContent = type === 'success' ? '✓' : type === 'info' ? 'i' : '!';
    }
    return icon;
}

function applyInsets(raw: VisualViewportRect, insets: SafeInsets): VisualViewportRect {
    const left = raw.left + insets.left;
    const top = raw.top + insets.top;
    const right = Math.max(left + 1, raw.right - insets.right);
    const bottom = Math.max(top + 1, raw.bottom - insets.bottom);
    return {left, top, right, bottom, width: right - left, height: bottom - top};
}

export interface InputTranslationTooltipOptions {
    deps: InputTranslationContentDependencies;
    later: (callback: () => void, delay: number) => void;
    isEnabled: () => boolean;
    getActiveRequestId: () => number;
    onTooltipDetached: () => void;
}

export interface InputTranslationTooltipController {
    remove: (ownerRequestId?: number, immediately?: boolean) => void;
    clearFading: () => void;
    dismissLater: (requestId: number, delay?: number) => void;
    isVisible: () => boolean;
    getHost: () => HTMLElement | null;
    show: (
        element: HTMLElement,
        messageKey: string,
        type: InputTooltipType,
        requestId: number,
        signal: AbortSignal,
        action?: InputTooltipAction | readonly InputTooltipAction[],
        previewText?: string,
        detail?: string,
    ) => Promise<HTMLElement | null>;
}

export function createInputTranslationTooltipController(
    options: InputTranslationTooltipOptions,
): InputTranslationTooltipController {
    const {deps, later, isEnabled, getActiveRequestId, onTooltipDetached} = options;
    const rootDocument = deps.document;
    const createUi = deps.createUi;
    const logger = deps.logger;

    let inputTooltipUi: ShadowRootContentScriptUi<HTMLElement> | null = null;
    let inputTooltipOwnerRequestId: number | null = null;
    let tooltipRevision = 0;
    let removeTooltipPositionListeners: (() => void) | null = null;
    let repositionCurrent: (() => void) | null = null;
    let activeTargetElement: HTMLElement | null = null;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    let dismissTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingDismissRequestId: number | null = null;
    let pendingDismissDelay = 8000;
    let pointerInside = false;
    let focusInside = false;
    let cachedInsets: SafeInsets = ZERO_INSETS;
    let cachedSafeViewport: VisualViewportRect = DEFAULT_VIEWPORT;

    const t = (key: string): string => translate(key, normalizeUiLanguage(deps.config.uiLanguage));

    const clearDismissTimer = (): void => {
        if (dismissTimer !== null) {
            clearTimeout(dismissTimer);
            dismissTimer = null;
        }
    };

    const clearHideTimer = (): void => {
        if (hideTimer !== null) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
    };

    const scheduleDismissIfAllowed = (): void => {
        clearDismissTimer();
        if (pointerInside || focusInside || pendingDismissRequestId === null) return;
        const targetId = pendingDismissRequestId;
        if (targetId !== getActiveRequestId()) {
            pendingDismissRequestId = null;
            return;
        }
        dismissTimer = setTimeout(() => {
            dismissTimer = null;
            pendingDismissRequestId = null;
            remove(targetId);
        }, pendingDismissDelay);
    };

    const teardownPositioning = (): void => {
        removeTooltipPositionListeners?.();
        removeTooltipPositionListeners = null;
        repositionCurrent = null;
        activeTargetElement = null;
    };

    const destroyUi = (): void => {
        clearHideTimer();
        clearDismissTimer();
        pendingDismissRequestId = null;
        pointerInside = false;
        focusInside = false;
        teardownPositioning();
        const ui = inputTooltipUi;
        inputTooltipUi = null;
        inputTooltipOwnerRequestId = null;
        onTooltipDetached();
        ui?.remove();
    };

    const remove = (ownerRequestId?: number, immediately = false): void => {
        if (ownerRequestId !== undefined && inputTooltipOwnerRequestId !== ownerRequestId) return;
        tooltipRevision += 1;
        clearDismissTimer();
        pendingDismissRequestId = null;

        const ui = inputTooltipUi;
        const existing = ui?.mounted;
        if (!ui) {
            teardownPositioning();
            inputTooltipOwnerRequestId = null;
            onTooltipDetached();
            return;
        }

        if (immediately || !existing || !deps.config.animations) {
            destroyUi();
            return;
        }

        clearHideTimer();
        teardownPositioning();
        inputTooltipOwnerRequestId = null;
        onTooltipDetached();
        existing.classList.remove('show');
        existing.classList.add('hide');
        hideTimer = setTimeout(() => {
            hideTimer = null;
            inputTooltipUi = null;
            pointerInside = false;
            focusInside = false;
            ui.remove();
        }, 220);
    };

    const clearFading = (): void => {
        if (hideTimer !== null) destroyUi();
    };

    const dismissLater = (requestId: number, delay = 8000): void => {
        if (requestId !== getActiveRequestId()) return;
        pendingDismissRequestId = requestId;
        pendingDismissDelay = delay;
        scheduleDismissIfAllowed();
    };

    const copyPreviewText = async (
        previewText: string,
        previewArea: HTMLTextAreaElement,
        copyButton: HTMLButtonElement,
    ): Promise<void> => {
        const view = rootDocument.defaultView;
        const clipboard = view?.navigator?.clipboard ?? globalThis.navigator?.clipboard;
        let copied = false;
        if (clipboard && typeof clipboard.writeText === 'function') {
            try {
                await clipboard.writeText(previewText);
                copied = true;
            } catch {
                // 权限受限或非安全上下文时回退到 execCommand('copy')。
            }
        }
        if (!copied) {
            try {
                previewArea.focus?.();
                previewArea.select?.();
                copied = typeof rootDocument.execCommand === 'function' && rootDocument.execCommand('copy');
            } catch {
                copied = false;
            }
        }
        copyButton.textContent = t(copied ? 'inputWriting.input.tooltipCopied' : 'inputWriting.input.tooltipCopyFailed');
    };

    const renderTooltipContent = (
        tooltip: HTMLElement,
        element: HTMLElement,
        messageKey: string,
        type: InputTooltipType,
        requestId: number,
        signal: AbortSignal,
        action?: InputTooltipAction | readonly InputTooltipAction[],
        previewText?: string,
        detail?: string,
    ): void => {
        const actions = action ? (Array.isArray(action) ? action : [action]) : [];
        const hasPreview = Boolean(previewText);
        const interactive = Boolean(actions.length > 0 || hasPreview);
        // 重建子节点会移除已聚焦按钮且不派发 focusout；切换为不可交互态时同步重置悬停标志，避免自动消失被锁死。
        focusInside = false;
        if (!interactive) pointerInside = false;
        tooltip.className = `fluent-input-tooltip ${type}${interactive ? ' has-actions' : ''}${hasPreview ? ' has-preview' : ''}`;
        tooltip.setAttribute('data-theme', resolveThemeMode(deps.config.theme, element));
        tooltip.setAttribute('role', type === 'error' ? 'alert' : 'status');
        tooltip.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
        tooltip.style.width = hasPreview ? '320px' : '';
        tooltip.style.visibility = '';
        while (tooltip.firstChild) tooltip.removeChild(tooltip.firstChild);

        const row = rootDocument.createElement('div');
        row.className = 'fluent-input-row';
        row.appendChild(createStatusIcon(rootDocument, type));

        const messageEl = rootDocument.createElement('span');
        messageEl.className = 'fluent-input-message';
        messageEl.textContent = t(messageKey);
        if (detail) {
            const detailEl = rootDocument.createElement('span');
            detailEl.className = 'fluent-input-detail';
            detailEl.textContent = ` · ${detail}`;
            messageEl.appendChild(detailEl);
        }
        row.appendChild(messageEl);

        let previewArea: HTMLTextAreaElement | null = null;
        if (previewText) {
            previewArea = rootDocument.createElement('textarea');
            previewArea.readOnly = true;
            previewArea.value = previewText;
            previewArea.setAttribute('aria-label', t('inputWriting.input.tooltipPreviewTitle'));
        }

        let actionsWrap: HTMLSpanElement | null = null;
        if (interactive) {
            actionsWrap = rootDocument.createElement('span');
            actionsWrap.className = 'fluent-input-actions';
            if (previewArea) {
                const copyBtn = rootDocument.createElement('button');
                copyBtn.type = 'button';
                copyBtn.className = 'fluent-input-btn';
                copyBtn.setAttribute('data-action', 'copy');
                copyBtn.textContent = t('inputWriting.input.tooltipCopy');
                copyBtn.addEventListener('mousedown', (event: Event) => event.preventDefault());
                copyBtn.addEventListener('click', (event: Event) => {
                    if (!(event as Event & {isTrusted?: boolean}).isTrusted) return;
                    event.preventDefault();
                    event.stopPropagation();
                    void copyPreviewText(previewText!, previewArea!, copyBtn);
                });
                actionsWrap.appendChild(copyBtn);
            }
            for (const item of actions) {
                const actionBtn = rootDocument.createElement('button');
                actionBtn.type = 'button';
                actionBtn.className = 'fluent-input-btn';
                actionBtn.setAttribute('data-action', item.action);
                actionBtn.textContent = t(item.labelKey);
                actionBtn.addEventListener('mousedown', (event: Event) => event.preventDefault());
                actionBtn.addEventListener('click', (event: Event) => {
                    if (!(event as Event & {isTrusted?: boolean}).isTrusted) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const reportFailure = (error: unknown) => {
                        if (!signal.aborted && requestId === getActiveRequestId()) {
                            logger.error('输入框翻译操作失败:', error);
                        }
                    };
                    void Promise.resolve(item.onAction()).catch(reportFailure);
                });
                actionsWrap.appendChild(actionBtn);
            }
        }

        if (previewArea) {
            // 降级预览卡片把操作区放在底栏，避免长标题在多语环境下被挤压换行。
            tooltip.appendChild(row);
            tooltip.appendChild(previewArea);
            tooltip.appendChild(actionsWrap!);
        } else {
            if (actionsWrap) row.appendChild(actionsWrap);
            tooltip.appendChild(row);
        }
    };

    const bindPositioning = (ui: ShadowRootContentScriptUi<HTMLElement>, tooltip: HTMLElement, element: HTMLElement): void => {
        teardownPositioning();
        activeTargetElement = element;
        const view = rootDocument.defaultView;

        const refreshSafeViewport = () => {
            if (!view) {
                cachedInsets = ZERO_INSETS;
                cachedSafeViewport = DEFAULT_VIEWPORT;
                return;
            }
            const raw = getVisualViewportRect(view);
            const safe = getSafeVisualViewportRect(view);
            cachedInsets = {
                left: Math.max(0, safe.left - raw.left),
                top: Math.max(0, safe.top - raw.top),
                right: Math.max(0, raw.right - safe.right),
                bottom: Math.max(0, raw.bottom - safe.bottom),
            };
            cachedSafeViewport = safe;
        };

        let appliedSizingKey = '';
        const position = () => {
            const rect = getViewportElementRect(element, rootDocument);
            const viewport = cachedSafeViewport;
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

            let point: {left: number; top: number};
            if (anchorCaret) {
                point = {
                    left: anchorCaret.left,
                    top: anchorCaret.bottom + height + verticalGap <= viewport.bottom
                        ? anchorCaret.bottom + verticalGap
                        : anchorCaret.top - height - verticalGap,
                };
            } else if (rect.width >= 420 || rect.height >= 180) {
                // 长文本域或无活动光标的大编辑器按视口可见交集锚定，防止顶部滚出屏幕后出现负坐标偏移。
                const visibleTop = Math.max(rect.top, viewport.top);
                const visibleBottom = Math.min(rect.bottom, viewport.bottom);
                const visibleRight = Math.min(rect.right, viewport.right);
                point = {
                    left: visibleRight - width - 8,
                    top: visibleTop - height - verticalGap >= viewport.top + verticalGap
                        ? visibleTop - height - verticalGap
                        : Math.min(visibleTop + 8, Math.max(viewport.top + verticalGap, visibleBottom - height - 8)),
                };
            } else {
                point = {
                    left: rect.left + (rect.width - width) / 2,
                    top: rect.bottom + height + verticalGap <= viewport.bottom
                        ? rect.bottom + verticalGap
                        : rect.top - height - verticalGap,
                };
            }
            const placement = clampToVisualViewport(point, {width, height}, viewport);
            const verticalPlacement = clampToVisualViewport(point, {width, height}, viewport, verticalGap);
            tooltip.style.left = `${placement.left}px`;
            tooltip.style.top = `${verticalPlacement.top}px`;
        };

        refreshSafeViewport();
        position();
        repositionCurrent = position;

        let positionFrame: number | undefined;
        let positionActive = true;
        let needsSafeRefresh = false;
        let needsViewportScrollRefresh = false;

        const runPosition = () => {
            if (!positionActive || inputTooltipUi !== ui) return;
            if (needsSafeRefresh) {
                needsSafeRefresh = false;
                needsViewportScrollRefresh = false;
                refreshSafeViewport();
            } else if (needsViewportScrollRefresh && view) {
                needsViewportScrollRefresh = false;
                cachedSafeViewport = applyInsets(getVisualViewportRect(view), cachedInsets);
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
        for (const frameView of frameViews) {
            frameView.addEventListener('scroll', onScroll, {capture: true, passive: true});
        }
        view?.addEventListener?.('resize', onResize, {passive: true});
        const visualViewport = view?.visualViewport;
        visualViewport?.addEventListener('resize', onResize);
        visualViewport?.addEventListener('scroll', onViewportScroll, {passive: true});

        let resizeObserver: ResizeObserver | null = null;
        if (typeof view?.ResizeObserver === 'function') {
            resizeObserver = new view.ResizeObserver(() => schedule('scroll'));
            try { resizeObserver.observe(element); } catch { /* 模拟元素无真实 Node 原型时跳过观察。 */ }
        }

        removeTooltipPositionListeners = () => {
            positionActive = false;
            if (positionFrame !== undefined) view?.cancelAnimationFrame(positionFrame);
            positionFrame = undefined;
            view?.removeEventListener?.('scroll', onScroll, true);
            for (const frameView of frameViews) {
                frameView.removeEventListener('scroll', onScroll, true);
            }
            view?.removeEventListener?.('resize', onResize);
            visualViewport?.removeEventListener('resize', onResize);
            visualViewport?.removeEventListener('scroll', onViewportScroll);
            resizeObserver?.disconnect();
            resizeObserver = null;
        };
    };

    const showTooltip = async (
        element: HTMLElement,
        messageKey: string,
        type: InputTooltipType,
        requestId: number,
        signal: AbortSignal,
        action?: InputTooltipAction | readonly InputTooltipAction[],
        previewText?: string,
        detail?: string,
    ): Promise<HTMLElement | null> => {
        tooltipRevision += 1;
        const revision = tooltipRevision;
        clearDismissTimer();
        pendingDismissRequestId = null;
        inputTooltipOwnerRequestId = requestId;

        // 复用已挂载的封闭 ShadowRoot，原地更新状态与文案，避免状态切换时销毁重建闪烁。
        const existingUi = inputTooltipUi;
        const existingTooltip = existingUi?.mounted;
        if (existingUi && existingTooltip) {
            clearHideTimer();
            const targetChanged = activeTargetElement !== element;
            if (targetChanged) pointerInside = false;
            renderTooltipContent(existingTooltip, element, messageKey, type, requestId, signal, action, previewText, detail);
            existingTooltip.classList.remove('hide');
            if (!deps.config.animations) {
                existingTooltip.style.opacity = '1';
                existingTooltip.style.transform = 'translateY(0)';
            } else {
                existingTooltip.style.opacity = '';
                existingTooltip.style.transform = '';
                existingTooltip.classList.add('show');
            }
            if (targetChanged || !repositionCurrent) {
                bindPositioning(existingUi, existingTooltip, element);
            } else {
                // 同一目标状态切换时直接复用既有视口监听与安全区缓存，只重新测量并定位提示框。
                repositionCurrent();
            }
            return existingTooltip;
        }

        const ui = await createUi<HTMLElement>(deps.context, {
            name: 'fluent-read-input-tooltip-ui',
            position: 'overlay',
            alignment: 'top-left',
            zIndex: 2_147_483_647,
            mode: 'closed',
            inheritStyles: false,
            css: tooltipCss,
            onMount(container) {
                const tooltip = rootDocument.createElement('div');
                tooltip.id = 'fluent-input-translation-tooltip';
                tooltip.addEventListener('mouseenter', () => {
                    pointerInside = true;
                    clearDismissTimer();
                });
                tooltip.addEventListener('mouseleave', () => {
                    pointerInside = false;
                    scheduleDismissIfAllowed();
                });
                tooltip.addEventListener('focusin', () => {
                    focusInside = true;
                    clearDismissTimer();
                });
                tooltip.addEventListener('focusout', () => {
                    focusInside = false;
                    scheduleDismissIfAllowed();
                });
                tooltip.style.transform = 'translateY(4px)';
                tooltip.style.opacity = deps.config.animations ? '0' : '1';
                container.appendChild(tooltip);
                return tooltip;
            },
        });

        if (
            signal.aborted
            || requestId !== getActiveRequestId()
            || revision !== tooltipRevision
            || inputTooltipOwnerRequestId !== requestId
            || !isEnabled()
        ) {
            ui.remove();
            return null;
        }

        inputTooltipUi = ui;
        ui.shadowHost.id = 'fluent-input-translation-tooltip-host';
        ui.shadowHost.setAttribute('data-fluent-read-ui', 'input-tooltip');
        ui.mount();

        const tooltip = ui.mounted!;
        renderTooltipContent(tooltip, element, messageKey, type, requestId, signal, action, previewText, detail);
        bindPositioning(ui, tooltip, element);
        if (!deps.config.animations) {
            tooltip.style.opacity = '1';
            tooltip.style.transform = 'translateY(0)';
        } else {
            tooltip.style.opacity = '';
            tooltip.style.transform = '';
            later(() => {
                if (inputTooltipUi === ui && hideTimer === null) tooltip.classList.add('show');
            }, 10);
        }

        return tooltip;
    };

    const show: InputTranslationTooltipController['show'] = async (...args) => {
        try { return await showTooltip(...args); }
        catch (error) {
            if (!args[4].aborted) logger.error('输入框翻译提示创建失败:', error);
            return null;
        }
    };

    return {
        remove,
        clearFading,
        dismissLater,
        isVisible: () => Boolean(inputTooltipUi?.mounted && hideTimer === null),
        getHost: () => inputTooltipUi?.shadowHost ?? null,
        show,
    };
}
