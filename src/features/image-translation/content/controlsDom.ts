/**
 * @file src/features/image-translation/content/controlsDom.ts
 * 文件职责：创建图片翻译操作条与居中反馈指示器的 DOM 结构，并处理焦点归属判定、界面文案刷新及状态布局更新。
 * 主要内容：封装 ControlsDomRefs、ControlsRuntimeState、mayFocusReader、createControlsDom、refreshControlsLanguage 与 applyControlsUpdate。
 * 模块边界：仅操作所属 Shadow DOM 节点与传入的状态对象；事件监听绑定与生命周期清理位于 controls.ts。
 */
import {normalizeImageProgress} from '../progress';

export type ImageControlPhase = 'idle' | 'loading' | 'translated' | 'error';
export type ImageErrorLayout = 'wide' | 'compact' | 'popover';
export type ImageSettingsSection = 'settings-services' | 'settings-image-translation';

export interface ImageControlsActions {
    onAction(): void;
    onPrepare(): void;
    onRetranslate?(): void;
    onExportImage?(): void;
    onCopyImage?(): void;
    onPeekOriginal?(peeking: boolean): void;
    onDismiss?(): void;
    onInspect?(): void;
    onSettings?(section: ImageSettingsSection): void;
    onLayoutChange?(): void;
    translate?(source: string): string;
    onWarning?(event: MouseEvent): boolean | void;
}

export interface ImageControlsUpdateOptions {
    prepare?: boolean;
    animations?: boolean;
    progress?: number;
    showPercent?: boolean;
    quiet?: boolean;
    warning?: boolean;
    warningAction?: boolean;
    partialFailure?: boolean;
    queued?: boolean;
    modelSettings?: boolean;
    serviceSettings?: boolean;
    primaryAction?: 'retry' | 'service' | 'model' | 'prepare';
    errorDetails?: string;
    retainedReading?: boolean;
    mangaActions?: boolean;
    mangaOriginalShown?: boolean;
    retranslate?: boolean;
    exportable?: boolean;
    peekable?: boolean;
}

export interface ControlsDomRefs {
    element: HTMLDivElement;
    feedback: HTMLDivElement;
    status: HTMLDivElement;
    spinner: HTMLSpanElement;
    statusText: HTMLSpanElement;
    warningButton: HTMLButtonElement;
    progressBar: HTMLDivElement;
    progressFill: HTMLSpanElement;
    row: HTMLDivElement;
    more: HTMLDetailsElement;
    moreSummary: HTMLElement;
    moreActions: HTMLDivElement;
    button: HTMLButtonElement;
    prepare: HTMLButtonElement;
    modelSettings: HTMLButtonElement;
    serviceSettings: HTMLButtonElement;
    errorDetails: HTMLDetailsElement;
    errorSummary: HTMLElement;
    errorText: HTMLParagraphElement;
    inspect: HTMLButtonElement;
    dismiss: HTMLButtonElement;
    errorBadge: HTMLButtonElement;
    retranslate: HTMLButtonElement;
    partialFailure: HTMLButtonElement;
    exportImage: HTMLButtonElement;
    copyImage: HTMLButtonElement;
    actionButtons: HTMLButtonElement[];
}

export interface ControlsRuntimeState {
    readerTrigger: HTMLElement | null;
    returningFocus: boolean;
    hovered: boolean;
    focused: boolean;
    hasLines: boolean;
    articleMode: boolean;
    phase: ImageControlPhase;
    retainedReading: boolean;
    sourceMessage: string;
    progress: number | undefined;
    showPercent: boolean;
    disposed: boolean;
    peekable: boolean;
    peeking: boolean;
    suppressClick: boolean;
    peekTimer: ReturnType<typeof setTimeout> | null;
    copyFeedback: 'idle' | 'copied' | 'failed';
    copyTimer: ReturnType<typeof setTimeout> | null;
    errorLayout: ImageErrorLayout | null;
    tinyPopoverOpen: boolean;
}

export const ISOLATED_CONTROL_EVENTS = [
    'pointerdown', 'keydown', 'keyup', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'wheel',
] as const;

/** 只在入口拥有完整焦点链或页面没有焦点时转移，避免抢走其他控件的焦点。 */
export function mayFocusReader(trigger: HTMLElement): boolean {
    const doc = trigger.ownerDocument;
    if (!trigger.isConnected) return false;
    const source = trigger.getRootNode() as Document | ShadowRoot;
    const active = doc.activeElement;
    const noFocus = !!active && (active === doc.body || active === doc.documentElement)
        && !active.matches(':focus-within') && (source === doc || source.activeElement === null);
    let current: Node = trigger, owned = true;
    for (;;) {
        const root = current.getRootNode() as Document | ShadowRoot;
        if (root.activeElement !== current) owned = false;
        if (root === doc) return owned || noFocus;
        current = (root as ShadowRoot).host;
    }
}

export function canReadControls(state: ControlsRuntimeState): boolean {
    return state.hasLines && (state.phase === 'translated' || state.retainedReading);
}

function createControlButton(className: string, text?: string): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    if (text !== undefined) button.textContent = text;
    return button;
}

export function createControlsDom(): ControlsDomRefs {
    const element = document.createElement('div');
    element.className = 'fr-image-controls';
    const feedback = document.createElement('div');
    feedback.className = 'fr-image-feedback';
    const status = document.createElement('div');
    status.className = 'fr-image-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const spinner = document.createElement('span');
    spinner.className = 'fr-image-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const statusText = document.createElement('span');
    status.append(spinner, statusText);
    const warningButton = createControlButton('fr-image-warning-button');
    warningButton.hidden = true;
    const progressBar = document.createElement('div');
    progressBar.className = 'fr-image-progress';
    progressBar.setAttribute('role', 'progressbar');
    progressBar.setAttribute('aria-valuemin', '0');
    progressBar.setAttribute('aria-valuemax', '100');
    const progressFill = document.createElement('span');
    progressBar.append(progressFill);
    const row = document.createElement('div');
    row.className = 'fr-image-actions';
    const more = document.createElement('details');
    more.className = 'fr-image-more';
    const moreSummary = document.createElement('summary');
    const moreActions = document.createElement('div');
    more.append(moreSummary, moreActions);
    const button = createControlButton('fluent-read-image-translation-button');
    const prepare = createControlButton('fr-image-prepare', '下载语言包并翻译');
    const modelSettings = createControlButton('fr-image-model-settings');
    const serviceSettings = createControlButton('fr-image-service-settings');
    const errorDetails = document.createElement('details');
    errorDetails.className = 'fr-image-error-details';
    const errorSummary = document.createElement('summary');
    const errorText = document.createElement('p');
    errorDetails.append(errorSummary, errorText);
    const inspect = createControlButton('fr-image-inspect', '文字');
    inspect.setAttribute('aria-label', '查看完整译文');
    inspect.setAttribute('aria-expanded', 'false');
    const dismiss = createControlButton('fr-image-dismiss', '关闭');
    const errorBadge = createControlButton('fr-image-error-badge');
    errorBadge.hidden = true;
    errorBadge.setAttribute('aria-haspopup', 'dialog');
    errorBadge.setAttribute('aria-expanded', 'false');
    const retranslate = createControlButton('fr-image-retranslate');
    retranslate.hidden = true;
    const partialFailure = createControlButton('fr-image-partial-failure');
    partialFailure.hidden = true;
    const exportImage = createControlButton('fr-image-export', '保存译图');
    exportImage.hidden = true;
    const copyImage = createControlButton('fr-image-copy', '复制译图');
    copyImage.hidden = true;
    const actionButtons = [button, prepare, inspect, dismiss, modelSettings, serviceSettings];
    return {
        element, feedback, status, spinner, statusText, warningButton,
        progressBar, progressFill, row, more, moreSummary, moreActions, button,
        prepare, modelSettings, serviceSettings, errorDetails, errorSummary,
        errorText, inspect, dismiss, errorBadge, retranslate, partialFailure, exportImage, copyImage, actionButtons,
    };
}

export function refreshControlsLanguage(
    dom: ControlsDomRefs,
    state: ControlsRuntimeState,
    localize: (source: string) => string,
    refreshReaderLanguage: () => void,
): void {
    const brand = localize('流畅阅读');
    dom.prepare.textContent = localize('下载语言包并翻译');
    dom.modelSettings.textContent = localize('调整模型');
    dom.modelSettings.title = localize('调整本地模型');
    dom.modelSettings.setAttribute('aria-label', dom.modelSettings.title);
    dom.serviceSettings.textContent = localize('切换服务');
    dom.serviceSettings.title = localize('切换图片翻译服务');
    dom.serviceSettings.setAttribute('aria-label', dom.serviceSettings.title);
    dom.errorSummary.textContent = localize('详情');
    dom.errorSummary.title = localize('查看错误详情');
    dom.errorSummary.setAttribute('aria-label', dom.errorSummary.title);
    dom.moreSummary.textContent = localize('更多操作');
    dom.moreSummary.title = localize('更多操作');
    dom.moreSummary.setAttribute('aria-label', dom.moreSummary.title);
    dom.inspect.textContent = localize('文字');
    dom.inspect.title = localize('查看完整译文');
    dom.inspect.setAttribute('aria-label', dom.inspect.title);
    refreshReaderLanguage();
    dom.dismiss.textContent = localize('关闭');
    dom.dismiss.title = localize('关闭图片翻译提示');
    dom.dismiss.setAttribute('aria-label', dom.dismiss.title);
    const manga = dom.feedback.dataset.manga === 'true';
    const mangaActions = dom.element.dataset.mangaActions === 'true';
    const mangaOriginal = mangaActions && dom.element.dataset.mangaOriginal === 'true';
    const originalRetained = !manga && state.sourceMessage === '已识别文字，原图未改动';
    const dismissAction = originalRetained || (state.phase === 'error' && dom.feedback.dataset.preparation === 'true');
    dom.button.textContent = localize(
        mangaOriginal ? '译图' : dismissAction ? '关闭' : state.phase === 'loading' ? '取消' : state.phase === 'translated' ? '原图' : state.phase === 'error' ? '重试' : '翻译',
    );
    const actionTitle = mangaOriginal ? localize('查看译图') : dismissAction ? dom.dismiss.title : localize(
        state.phase === 'loading' ? '取消图片翻译' : state.phase === 'translated' ? '恢复原图' : state.sourceMessage,
    );
    dom.button.title = `${brand} · ${actionTitle}`;
    dom.button.setAttribute('aria-label', dom.button.title);
    dom.retranslate.textContent = localize('重新翻译');
    dom.retranslate.title = `${brand} · ${localize('重新翻译')}`;
    dom.retranslate.setAttribute('aria-label', dom.retranslate.title);
    dom.partialFailure.textContent = localize('部分未译');
    dom.partialFailure.title = localize('部分文字翻译失败，已保留原文，可查看文字或重新翻译');
    dom.partialFailure.setAttribute('aria-label', dom.partialFailure.title);
    dom.exportImage.textContent = localize('保存译图');
    dom.exportImage.title = `${brand} · ${localize('保存译图')}`;
    dom.exportImage.setAttribute('aria-label', dom.exportImage.title);
    const copyLabel = state.copyFeedback === 'copied' ? '已复制' : state.copyFeedback === 'failed' ? '复制失败' : '复制译图';
    const copyTitle = state.copyFeedback === 'copied'
        ? localize('已复制')
        : state.copyFeedback === 'failed'
            ? localize('复制译图失败，请保存后重试')
            : localize('复制译图');
    dom.copyImage.textContent = localize(copyLabel);
    dom.copyImage.title = `${brand} · ${copyTitle}`;
    dom.copyImage.setAttribute('aria-label', dom.copyImage.title);
    dom.copyImage.dataset.copyState = state.copyFeedback;
    const localizedMessage = localize(state.sourceMessage);
    const badgeTitle = `${brand} · ${localizedMessage}`;
    dom.errorBadge.title = badgeTitle;
    dom.errorBadge.setAttribute('aria-label', badgeTitle);
    dom.warningButton.textContent = manga ? localize('未绘制') : originalRetained ? dom.inspect.textContent : '!';
    dom.warningButton.dataset.warningKind = originalRetained ? 'text' : 'alert';
    dom.warningButton.title = manga || state.sourceMessage === '部分译文未绘制，请查看图片文字'
        ? localizedMessage : `${localizedMessage} · ${localize('查看图片文字')}`;
    dom.warningButton.setAttribute('aria-label', dom.warningButton.title);
    dom.statusText.textContent = (dom.feedback.dataset.warning === 'true' && dom.feedback.dataset.warningAction !== 'true'
        ? localize('已识别') : localizedMessage) + (state.showPercent && state.progress !== undefined ? ` ${state.progress}%` : '');
    if (dom.feedback.dataset.warning === 'true') dom.status.setAttribute('aria-label', localizedMessage);
    else dom.status.removeAttribute('aria-label');
    dom.statusText.title = state.phase === 'error' || dom.feedback.dataset.warning === 'true' ? localizedMessage : '';
    dom.progressBar.setAttribute('aria-label', localize(state.sourceMessage));
    if (state.progress !== undefined) dom.progressBar.setAttribute('aria-valuenow', String(state.progress));
    else dom.progressBar.removeAttribute('aria-valuenow');
    dom.progressFill.style.width = `${state.progress ?? 0}%`;
    // 百分比只更新文字，保留转圈节点，避免每次进度通知重新启动动画。
    dom.spinner.hidden = state.phase !== 'loading';
}

function layoutControlsActions(
    dom: ControlsDomRefs,
    state: ControlsRuntimeState,
    details: HTMLElement,
    next: ImageControlPhase,
    options: ImageControlsUpdateOptions,
): void {
    const readable = canReadControls(state);
    const feedbackOwnsActions = next === 'error' || (next === 'loading' && (options.quiet !== true || options.queued === true));
    const actionsOwner = feedbackOwnsActions ? dom.feedback : dom.element;
    // 进度更新会频繁刷新状态；仅在状态容器变化时移动操作条，避免重挂载打断悬停与焦点。
    if (dom.row.parentElement !== actionsOwner) actionsOwner.insertBefore(dom.row, feedbackOwnsActions ? dom.errorDetails : null);
    dom.inspect.hidden = !readable || dom.feedback.dataset.manga === 'true';
    const showExport = next === 'translated' && options.exportable === true;
    dom.exportImage.hidden = !showExport;
    dom.copyImage.hidden = !showExport;
    if (dom.retranslate.hidden) dom.retranslate.remove();
    if (dom.partialFailure.hidden) dom.partialFailure.remove();
    for (const control of dom.actionButtons) {
        delete control.dataset.primary;
    }
    if (next === 'error') {
        dom.exportImage.remove();
        dom.copyImage.remove();
        dom.more.hidden = true;
        dom.more.open = false;
        if (dom.dismiss.parentElement !== dom.feedback) dom.feedback.insertBefore(dom.dismiss, dom.progressBar);
        const requestedPrimary = options.primaryAction === 'prepare' ? dom.prepare
            : options.primaryAction === 'model' ? dom.modelSettings
            : options.primaryAction === 'service' ? dom.serviceSettings
            : options.primaryAction === 'retry' ? dom.button
            : undefined;
        const primary = requestedPrimary && !requestedPrimary.hidden
            ? requestedPrimary
            : !dom.prepare.hidden ? dom.prepare
            : !dom.modelSettings.hidden ? dom.modelSettings
            : !dom.serviceSettings.hidden ? dom.serviceSettings
            : dom.button;
        primary.dataset.primary = 'true';
        const ordered: HTMLButtonElement[] = [primary];
        if (readable && !ordered.includes(dom.inspect)) ordered.push(dom.inspect);
        for (const control of [dom.button, dom.serviceSettings, dom.modelSettings, dom.prepare, dom.inspect]) {
            if (!ordered.includes(control)) ordered.push(control);
        }
        for (const control of ordered) {
            dom.row.insertBefore(control, dom.more);
        }
    } else {
        const expectedFirst = dom.partialFailure.hidden ? dom.button : dom.partialFailure;
        const dismissDetached = dom.dismiss.parentElement !== dom.row;
        if (dismissDetached || dom.actionButtons.some((control) => control.parentElement !== dom.row) || dom.row.firstElementChild !== expectedFirst) {
            for (const control of dom.actionButtons) dom.row.insertBefore(control, dom.more);
        }
        if (!dom.retranslate.hidden && dom.retranslate.nextElementSibling !== dom.more) {
            dom.row.insertBefore(dom.retranslate, dom.more);
        }
        if (!dom.partialFailure.hidden && dom.row.firstElementChild !== dom.partialFailure) {
            dom.row.prepend(dom.partialFailure);
        }
        if (showExport) {
            if (dom.exportImage.parentElement !== dom.moreActions) dom.moreActions.append(dom.exportImage);
            if (dom.copyImage.parentElement !== dom.moreActions) dom.moreActions.append(dom.copyImage);
            dom.more.hidden = false;
        } else {
            dom.exportImage.remove();
            dom.copyImage.remove();
            dom.more.hidden = true;
            dom.more.open = false;
        }
    }
    if (!readable) {
        details.hidden = true;
        state.readerTrigger = null;
        dom.inspect.setAttribute('aria-expanded', 'false');
    }
}

export function applyControlsUpdate(
    dom: ControlsDomRefs,
    state: ControlsRuntimeState,
    details: HTMLElement,
    next: ImageControlPhase,
    message: string,
    options: ImageControlsUpdateOptions,
    cancelPeek: (suppress?: boolean) => void,
    refreshLanguage: () => void,
    refreshVisibility: () => void,
): void {
    state.phase = next;
    state.retainedReading = options.retainedReading === true && (next === 'loading' || next === 'error');
    const mangaActions = options.quiet === true && next === 'translated' && options.mangaActions === true;
    const mangaOriginalShown = mangaActions && options.mangaOriginalShown === true;
    const partialFailure = next === 'translated' && options.partialFailure === true;
    state.peekable = next === 'translated' && options.quiet !== true && options.peekable === true;
    if (!state.peekable) cancelPeek(false);
    dom.element.dataset.phase = next;
    dom.element.dataset.manga = String(options.quiet === true);
    dom.element.dataset.mangaActions = String(mangaActions);
    dom.element.dataset.mangaOriginal = String(mangaOriginalShown);
    dom.element.dataset.partialFailure = String(partialFailure);
    dom.element.dataset.peeking = String(state.peeking);
    dom.button.dataset.phase = next;
    dom.feedback.dataset.phase = next;
    dom.feedback.dataset.manga = String(options.quiet === true);
    dom.feedback.dataset.queued = String(next === 'loading' && options.queued === true);
    dom.feedback.dataset.warning = String(next === 'translated' && options.warning === true);
    dom.feedback.dataset.warningAction = String(options.warningAction === true);
    dom.feedback.dataset.preparation = String(next === 'error' && options.prepare === true);
    dom.element.dataset.preparation = dom.feedback.dataset.preparation;
    // 加载旋转属于任务状态反馈，独立于装饰动效开关；系统减少动态效果偏好由 CSS 保留。
    dom.spinner.dataset.animated = String(next === 'loading');
    state.sourceMessage = message;
    state.progress = next === 'loading' ? normalizeImageProgress(options.progress) : undefined;
    state.showPercent = next === 'loading' && options.showPercent !== false;
    dom.feedback.dataset.compact = String(next === 'loading' && !state.showPercent && options.queued !== true && !canReadControls(state));
    refreshLanguage();
    dom.warningButton.hidden = !(dom.feedback.dataset.warning === 'true' && options.warningAction === true);
    if (dom.warningButton.hidden) dom.warningButton.remove();
    else if (dom.warningButton.parentElement !== dom.feedback) dom.feedback.append(dom.warningButton);
    const showRetranslate = mangaActions || (next === 'translated' && options.quiet !== true && options.retranslate === true);
    dom.retranslate.hidden = !showRetranslate;
    dom.partialFailure.hidden = !partialFailure;
    dom.status.hidden = next === 'idle' || (next === 'translated' && (dom.feedback.dataset.warning !== 'true' || !dom.warningButton.hidden));
    dom.feedback.hidden = dom.feedback.dataset.warning === 'true' ? false : options.quiet === true ? next !== 'loading' && next !== 'error' : dom.status.hidden;
    dom.progressBar.hidden = next !== 'loading' || state.progress === undefined;
    refreshVisibility();
    dom.modelSettings.hidden = next !== 'error' || options.modelSettings !== true;
    dom.serviceSettings.hidden = next !== 'error' || options.serviceSettings !== true;
    dom.feedback.dataset.recovery = String(!dom.modelSettings.hidden);
    dom.errorDetails.hidden = next !== 'error' || !options.errorDetails;
    dom.errorDetails.open = false;
    dom.errorText.textContent = options.errorDetails || '';
    dom.element.setAttribute('aria-busy', String(next === 'loading'));
    dom.element.dataset.animations = String(options.animations !== false);
    dom.feedback.dataset.animations = dom.element.dataset.animations;
    dom.prepare.hidden = next !== 'error' || !options.prepare;
    dom.dismiss.hidden = next !== 'error' || options.prepare === true;
    layoutControlsActions(dom, state, details, next, options);
}
