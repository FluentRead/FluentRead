/**
 * @file src/features/input-translation/content/tooltipUi.ts
 * 文件职责：封装输入框翻译封闭 Shadow Root 状态提示条的单实例挂载复用、独立样式注入、悬停/聚焦暂停自动消失及退场清理生命周期。
 * 主要内容：导出 createInputTranslationTooltipController、getViewportElementRect、InputTooltipType 与 InputTooltipAction；从 ./tooltip.css?inline 加载样式并编排 Shadow UI 挂载复用、淡出销毁与定时消失。
 * 模块边界：仅负责提示条 ShadowRoot 生命周期与状态协调，不直接发起翻译请求或修改输入框文本；视口定位与亮度主题由 tooltipPositioning.ts 负责，卡片内容 DOM 渲染与复制由 tooltipRender.ts 负责。
 */

import type {ShadowRootContentScriptUi} from 'wxt/utils/content-script-ui/shadow-root';
import {normalizeUiLanguage, translate} from '@/src/core/i18n';
import type {InputTranslationContentDependencies} from './configKey';
import tooltipCss from './tooltip.css?inline';
import {
    bindTooltipPositioning,
    DEFAULT_VIEWPORT,
    getViewportElementRect,
    ZERO_INSETS,
    type TooltipPositioningState,
} from './tooltipPositioning';
import {
    renderInputTooltipContent,
    type InputTooltipAction,
    type InputTooltipType,
} from './tooltipRender';

export {getViewportElementRect, type InputTooltipAction, type InputTooltipType};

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

let sharedTooltipSheet: CSSStyleSheet | null = null;
let sharedTooltipSheetCtor: typeof CSSStyleSheet | null = null;

function attachSharedTooltipSheet(shadow: ShadowRoot): void {
    if ('adoptedStyleSheets' in shadow) {
        try {
            if (!sharedTooltipSheet || sharedTooltipSheetCtor !== CSSStyleSheet) {
                const sheet = new CSSStyleSheet();
                sheet.replaceSync(tooltipCss);
                sharedTooltipSheet = sheet;
                sharedTooltipSheetCtor = CSSStyleSheet;
            }
            shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sharedTooltipSheet];
            return;
        } catch {
            sharedTooltipSheet = null;
            sharedTooltipSheetCtor = null;
        }
    }
    const style = shadow.ownerDocument.createElement('style');
    style.textContent = tooltipCss;
    shadow.append(style);
}

class InputTranslationTooltipManager implements InputTranslationTooltipController {
    private readonly deps: InputTranslationContentDependencies;
    private readonly later: (callback: () => void, delay: number) => void;
    private readonly isEnabled: () => boolean;
    private readonly getActiveRequestId: () => number;
    private readonly onTooltipDetached: () => void;
    private inputTooltipUi: ShadowRootContentScriptUi<HTMLElement> | null = null;
    private inputTooltipOwnerRequestId: number | null = null;
    private tooltipRevision = 0;
    private removeTooltipPositionListeners: (() => void) | null = null;
    private repositionCurrent: (() => void) | null = null;
    private activeTargetElement: HTMLElement | null = null;
    private hideTimer: ReturnType<typeof setTimeout> | null = null;
    private dismissTimer: ReturnType<typeof setTimeout> | null = null;
    private pendingDismissRequestId: number | null = null;
    private pendingDismissDelay = 8000;
    private pointerInside = false;
    private focusInside = false;
    private readonly positioningState: TooltipPositioningState = {
        cachedInsets: ZERO_INSETS,
        cachedSafeViewport: DEFAULT_VIEWPORT,
    };

    constructor(options: InputTranslationTooltipOptions) {
        this.deps = options.deps;
        this.later = options.later;
        this.isEnabled = options.isEnabled;
        this.getActiveRequestId = options.getActiveRequestId;
        this.onTooltipDetached = options.onTooltipDetached;
    }

    private t(key: string): string {
        return translate(key, normalizeUiLanguage(this.deps.config.uiLanguage));
    }

    private clearDismissTimer(): void {
        if (this.dismissTimer !== null) {
            clearTimeout(this.dismissTimer);
            this.dismissTimer = null;
        }
    }

    private clearHideTimer(): void {
        if (this.hideTimer !== null) {
            clearTimeout(this.hideTimer);
            this.hideTimer = null;
        }
    }

    private scheduleDismissIfAllowed(): void {
        this.clearDismissTimer();
        if (this.pointerInside || this.focusInside || this.pendingDismissRequestId === null) return;
        const targetId = this.pendingDismissRequestId;
        if (targetId !== this.getActiveRequestId()) {
            this.pendingDismissRequestId = null;
            return;
        }
        this.dismissTimer = setTimeout(() => {
            this.dismissTimer = null;
            this.pendingDismissRequestId = null;
            this.remove(targetId);
        }, this.pendingDismissDelay);
    }

    private teardownPositioning(): void {
        this.removeTooltipPositionListeners?.();
        this.removeTooltipPositionListeners = null;
        this.repositionCurrent = null;
        this.activeTargetElement = null;
    }

    private destroyUi(): void {
        this.clearHideTimer();
        this.clearDismissTimer();
        this.pendingDismissRequestId = null;
        this.pointerInside = false;
        this.focusInside = false;
        this.teardownPositioning();
        const ui = this.inputTooltipUi;
        this.inputTooltipUi = null;
        this.inputTooltipOwnerRequestId = null;
        this.onTooltipDetached();
        ui?.remove();
    }

    private attachPositioning(
        ui: ShadowRootContentScriptUi<HTMLElement>,
        tooltip: HTMLElement,
        element: HTMLElement,
    ): void {
        this.teardownPositioning();
        this.activeTargetElement = element;
        const binding = bindTooltipPositioning({
            rootDocument: this.deps.document,
            tooltip,
            element,
            state: this.positioningState,
            isCurrentUi: () => this.inputTooltipUi === ui,
        });
        this.repositionCurrent = binding.reposition;
        this.removeTooltipPositionListeners = binding.dispose;
    }

    private renderContent(
        tooltip: HTMLElement,
        element: HTMLElement,
        messageKey: string,
        type: InputTooltipType,
        requestId: number,
        signal: AbortSignal,
        action?: InputTooltipAction | readonly InputTooltipAction[],
        previewText?: string,
        detail?: string,
    ): void {
        renderInputTooltipContent({
            rootDocument: this.deps.document,
            theme: this.deps.config.theme,
            logger: this.deps.logger,
            t: (key) => this.t(key),
            getActiveRequestId: this.getActiveRequestId,
            onResetInteractionState: (interactive) => {
                this.focusInside = false;
                if (!interactive) this.pointerInside = false;
            },
        }, {tooltip, element, messageKey, type, requestId, signal, action, previewText, detail});
    }

    private createShadowTooltipUi(useConstructableStyles: boolean): Promise<ShadowRootContentScriptUi<HTMLElement>> {
        const rootDocument = this.deps.document;
        return this.deps.createUi<HTMLElement>(this.deps.context, {
            name: 'fluent-read-input-tooltip-ui',
            position: 'overlay',
            alignment: 'top-left',
            zIndex: 2_147_483_647,
            mode: 'closed',
            inheritStyles: false,
            css: useConstructableStyles ? '' : tooltipCss,
            onMount: (container) => {
                const tooltip = rootDocument.createElement('div');
                tooltip.id = 'fluent-input-translation-tooltip';
                tooltip.addEventListener('mouseenter', () => {
                    this.pointerInside = true;
                    this.clearDismissTimer();
                });
                tooltip.addEventListener('mouseleave', () => {
                    this.pointerInside = false;
                    this.scheduleDismissIfAllowed();
                });
                tooltip.addEventListener('focusin', () => {
                    this.focusInside = true;
                    this.clearDismissTimer();
                });
                tooltip.addEventListener('focusout', () => {
                    this.focusInside = false;
                    this.scheduleDismissIfAllowed();
                });
                tooltip.style.transform = 'translateY(4px)';
                tooltip.style.opacity = this.deps.config.animations ? '0' : '1';
                container.appendChild(tooltip);
                return tooltip;
            },
        });
    }

    private updateExistingTooltip(
        existingUi: ShadowRootContentScriptUi<HTMLElement>,
        existingTooltip: HTMLElement,
        element: HTMLElement,
        messageKey: string,
        type: InputTooltipType,
        requestId: number,
        signal: AbortSignal,
        action?: InputTooltipAction | readonly InputTooltipAction[],
        previewText?: string,
        detail?: string,
    ): HTMLElement {
        this.clearHideTimer();
        const targetChanged = this.activeTargetElement !== element;
        if (targetChanged) this.pointerInside = false;
        this.renderContent(existingTooltip, element, messageKey, type, requestId, signal, action, previewText, detail);
        existingTooltip.classList.remove('hide');
        if (!this.deps.config.animations) {
            existingTooltip.style.opacity = '1';
            existingTooltip.style.transform = 'translateY(0)';
        } else {
            existingTooltip.style.opacity = '';
            existingTooltip.style.transform = '';
            existingTooltip.classList.add('show');
        }
        if (targetChanged || !this.repositionCurrent) {
            this.attachPositioning(existingUi, existingTooltip, element);
        } else {
            // 同一目标状态切换时直接复用既有视口监听与安全区缓存，只重新测量并定位提示框。
            this.repositionCurrent();
        }
        return existingTooltip;
    }

    private async showTooltip(
        element: HTMLElement,
        messageKey: string,
        type: InputTooltipType,
        requestId: number,
        signal: AbortSignal,
        action?: InputTooltipAction | readonly InputTooltipAction[],
        previewText?: string,
        detail?: string,
    ): Promise<HTMLElement | null> {
        this.tooltipRevision += 1;
        const revision = this.tooltipRevision;
        this.clearDismissTimer();
        this.pendingDismissRequestId = null;
        this.inputTooltipOwnerRequestId = requestId;

        // 复用已挂载的封闭 ShadowRoot，原地更新状态与文案，避免状态切换时销毁重建闪烁。
        const existingUi = this.inputTooltipUi;
        const existingTooltip = existingUi?.mounted;
        if (existingUi && existingTooltip) {
            return this.updateExistingTooltip(
                existingUi, existingTooltip, element, messageKey, type, requestId, signal, action, previewText, detail,
            );
        }

        const useConstructableStyles = typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype;
        const ui = await this.createShadowTooltipUi(useConstructableStyles);
        if (
            signal.aborted
            || requestId !== this.getActiveRequestId()
            || revision !== this.tooltipRevision
            || this.inputTooltipOwnerRequestId !== requestId
            || !this.isEnabled()
        ) {
            ui.remove();
            return null;
        }

        this.inputTooltipUi = ui;
        if (useConstructableStyles && ui.shadow) attachSharedTooltipSheet(ui.shadow);
        ui.shadowHost.id = 'fluent-input-translation-tooltip-host';
        ui.shadowHost.setAttribute('data-fluent-read-ui', 'input-tooltip');
        ui.mount();

        const tooltip = ui.mounted!;
        this.renderContent(tooltip, element, messageKey, type, requestId, signal, action, previewText, detail);
        this.attachPositioning(ui, tooltip, element);
        if (!this.deps.config.animations) {
            tooltip.style.opacity = '1';
            tooltip.style.transform = 'translateY(0)';
        } else {
            tooltip.style.opacity = '';
            tooltip.style.transform = '';
            this.later(() => {
                if (this.inputTooltipUi === ui && this.hideTimer === null) tooltip.classList.add('show');
            }, 10);
        }
        return tooltip;
    }

    remove = (ownerRequestId?: number, immediately = false): void => {
        if (ownerRequestId !== undefined && this.inputTooltipOwnerRequestId !== ownerRequestId) return;
        this.tooltipRevision += 1;
        this.clearDismissTimer();
        this.pendingDismissRequestId = null;

        const ui = this.inputTooltipUi;
        const existing = ui?.mounted;
        if (!ui) {
            this.teardownPositioning();
            this.inputTooltipOwnerRequestId = null;
            this.onTooltipDetached();
            return;
        }
        if (immediately || !existing || !this.deps.config.animations) {
            this.destroyUi();
            return;
        }

        this.clearHideTimer();
        this.teardownPositioning();
        this.inputTooltipOwnerRequestId = null;
        this.onTooltipDetached();
        existing.classList.remove('show');
        existing.classList.add('hide');
        this.hideTimer = setTimeout(() => {
            this.hideTimer = null;
            this.inputTooltipUi = null;
            this.pointerInside = false;
            this.focusInside = false;
            ui.remove();
        }, 220);
    };

    clearFading = (): void => {
        if (this.hideTimer !== null) this.destroyUi();
    };

    dismissLater = (requestId: number, delay = 8000): void => {
        if (requestId !== this.getActiveRequestId()) return;
        this.pendingDismissRequestId = requestId;
        this.pendingDismissDelay = delay;
        this.scheduleDismissIfAllowed();
    };

    isVisible = (): boolean => Boolean(this.inputTooltipUi?.mounted && this.hideTimer === null);

    getHost = (): HTMLElement | null => this.inputTooltipUi?.shadowHost ?? null;

    show: InputTranslationTooltipController['show'] = async (...args) => {
        try { return await this.showTooltip(...args); }
        catch (error) {
            if (!args[4].aborted) this.deps.logger.error('输入框翻译提示创建失败:', error);
            return null;
        }
    };
}

export function createInputTranslationTooltipController(
    options: InputTranslationTooltipOptions,
): InputTranslationTooltipController {
    return new InputTranslationTooltipManager(options);
}
