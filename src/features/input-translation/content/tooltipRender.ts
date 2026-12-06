/**
 * @file src/features/input-translation/content/tooltipRender.ts
 * 文件职责：负责输入框翻译提示卡片内部 DOM 结构的构建、状态图标生成、交互操作按钮绑定以及降级预览文本框的一键剪贴板复制回退逻辑。
 * 主要内容：导出 InputTooltipType、InputTooltipAction 与 renderInputTooltipContent；按提示类型创建 SVG/文本状态图标，渲染本地化标题与目标语言详情，并为降级预览卡片组装底栏复制按钮（含 execCommand 回退）与信任点击回调。
 * 模块边界：仅负责提示条内容区 DOM 渲染与按钮事件装配，不管理 ShadowRoot 挂载、窗口定位或自动消失计时器；主题亮度判定复用 ./tooltipPositioning。
 */
import type {InputTranslationContentDependencies} from './configKey';
import {resolveThemeMode} from './tooltipPositioning';

export type InputTooltipType = 'translating' | 'success' | 'info' | 'error';

export interface InputTooltipAction {
    labelKey: string;
    action: string;
    onAction: () => Promise<void> | void;
}

export interface RenderTooltipContentContext {
    rootDocument: Document;
    theme: string | undefined;
    logger: InputTranslationContentDependencies['logger'];
    t: (key: string) => string;
    getActiveRequestId: () => number;
    onResetInteractionState: (interactive: boolean) => void;
}

export interface RenderTooltipContentParams {
    tooltip: HTMLElement;
    element: HTMLElement;
    messageKey: string;
    type: InputTooltipType;
    requestId: number;
    signal: AbortSignal;
    action?: InputTooltipAction | readonly InputTooltipAction[];
    previewText?: string;
    detail?: string;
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

async function copyPreviewText(
    rootDocument: Document,
    t: (key: string) => string,
    previewText: string,
    previewArea: HTMLTextAreaElement,
    copyButton: HTMLButtonElement,
): Promise<void> {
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
}

function buildActionsWrap(
    ctx: RenderTooltipContentContext,
    actions: readonly InputTooltipAction[],
    previewText: string | undefined,
    previewArea: HTMLTextAreaElement | null,
    requestId: number,
    signal: AbortSignal,
): HTMLSpanElement {
    const {rootDocument, logger, t, getActiveRequestId} = ctx;
    const actionsWrap = rootDocument.createElement('span');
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
            void copyPreviewText(rootDocument, t, previewText!, previewArea, copyBtn);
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
    return actionsWrap;
}

/** 原地重建提示卡片的图标、文案、降级预览区与交互操作按钮。 */
export function renderInputTooltipContent(
    ctx: RenderTooltipContentContext,
    params: RenderTooltipContentParams,
): void {
    const {rootDocument, theme, t, onResetInteractionState} = ctx;
    const {tooltip, element, messageKey, type, requestId, signal, action, previewText, detail} = params;
    const actions = action ? (Array.isArray(action) ? action : [action]) : [];
    const hasPreview = Boolean(previewText);
    const interactive = Boolean(actions.length > 0 || hasPreview);
    // 重建子节点会移除已聚焦按钮且不派发 focusout；切换为不可交互态时同步重置悬停标志，避免自动消失被锁死。
    onResetInteractionState(interactive);
    tooltip.className = `fluent-input-tooltip ${type}${interactive ? ' has-actions' : ''}${hasPreview ? ' has-preview' : ''}`;
    tooltip.setAttribute('data-theme', resolveThemeMode(theme, element));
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

    const actionsWrap = interactive
        ? buildActionsWrap(ctx, actions, previewText, previewArea, requestId, signal)
        : null;

    if (previewArea) {
        // 降级预览卡片把操作区放在底栏，避免长标题在多语环境下被挤压换行。
        tooltip.appendChild(row);
        tooltip.appendChild(previewArea);
        tooltip.appendChild(actionsWrap!);
    } else {
        if (actionsWrap) row.appendChild(actionsWrap);
        tooltip.appendChild(row);
    }
}
