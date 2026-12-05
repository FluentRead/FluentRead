/**
 * @file src/features/self-help/content/elementPicker.ts
 * 文件职责：为用户提供轻量、零宿主样式污染且支持 Escape 退出的页面元素点选器，用于指定脱敏 DOM 故障快照的目标节点。
 * 主要内容：在用户激活期间以单一 FluentRead 专属高亮框跟随指针悬停位置，捕获点击选定目标元素，支持 Escape 随时取消，并在选中、取消或页面卸载时彻底移除全部事件监听器与覆盖节点。
 * 模块边界：仅负责交互式目标选择，不执行 DOM 脱敏或网络上报；不修改任何宿主页面元素属性或布局流。
 */

export interface DiagnosticElementPickerOptions {
    document: Document;
    onSelect(element: Element): void;
    onCancel?(): void;
}

export interface DiagnosticElementPickerSession {
    isActive(): boolean;
    cancel(): void;
    dispose(): void;
}

const PICKER_OVERLAY_ATTR = 'data-fr-snapshot-picker';

function isOwnPickerNode(node: EventTarget | null): boolean {
    return Boolean(node && typeof node === 'object' && 'getAttribute' in node
        && typeof (node as Element).getAttribute === 'function'
        && (node as Element).getAttribute(PICKER_OVERLAY_ATTR) === 'true');
}

/** 启动一次交互式目标元素选择会话；选中目标、按下 Escape 或调用 dispose 后自动彻底清理资源。 */
export function startDiagnosticElementPicker(
    options: DiagnosticElementPickerOptions,
): DiagnosticElementPickerSession {
    const doc = options.document;
    let active = true;

    const overlay = doc.createElement('div');
    overlay.setAttribute(PICKER_OVERLAY_ATTR, 'true');
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.cssText = [
        'position:fixed',
        'pointer-events:none',
        'z-index:2147483646',
        'border:2px solid var(--fr-color-brand, currentColor)',
        'background:color-mix(in srgb, var(--fr-color-brand, currentColor) 10%, transparent)',
        'border-radius:6px',
        'box-sizing:border-box',
        'display:none',
    ].join(';');
    (doc.body ?? doc.documentElement)?.appendChild(overlay);

    const highlight = (target: Element | null) => {
        if (!target || isOwnPickerNode(target)) {
            overlay.style.display = 'none';
            return;
        }
        const rect = target.getBoundingClientRect?.();
        if (!rect || (rect.width === 0 && rect.height === 0)) {
            overlay.style.display = 'none';
            return;
        }
        overlay.style.display = 'block';
        overlay.style.top = `${rect.top}px`;
        overlay.style.left = `${rect.left}px`;
        overlay.style.width = `${rect.width}px`;
        overlay.style.height = `${rect.height}px`;
    };

    const cleanup = () => {
        if (!active) return;
        active = false;
        doc.removeEventListener('pointermove', onPointerMove, true);
        doc.removeEventListener('click', onClick, true);
        doc.removeEventListener('keydown', onKeyDown, true);
        overlay.remove();
    };

    const onPointerMove = (event: Event) => {
        const target = event.target instanceof Object && 'nodeType' in event.target && (event.target as Node).nodeType === 1
            ? event.target as Element
            : null;
        highlight(target);
    };

    const onClick = (event: Event) => {
        const target = event.target instanceof Object && 'nodeType' in event.target && (event.target as Node).nodeType === 1
            ? event.target as Element
            : null;
        if (!target || isOwnPickerNode(target)) return;
        event.preventDefault();
        event.stopPropagation();
        cleanup();
        options.onSelect(target);
    };

    const onKeyDown = (event: Event) => {
        const key = (event as KeyboardEvent).key;
        if (key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        cleanup();
        options.onCancel?.();
    };

    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('click', onClick, true);
    doc.addEventListener('keydown', onKeyDown, true);

    return {
        isActive: () => active,
        cancel() {
            if (!active) return;
            cleanup();
            options.onCancel?.();
        },
        dispose() {
            cleanup();
        },
    };
}
