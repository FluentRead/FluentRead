/**
 * @file src/features/writing-assistant/shortcutRuntime.ts
 * 文件职责：在任意常规网页监听写作助手呼出快捷键，支持聚焦编辑框按需打开、再次按快捷键收起面板并记录最近聚焦的编辑目标。
 * 主要内容：提供无 Vue 依赖的按需打开与面板收起桥接函数，追踪最近聚焦的可编辑元素以支持命令面板与程序化呼出；校验可信非重复按键、全局开关、站点禁用名单与配置组合键，面板已打开时再次按下 writingHotkey 即收起并归还焦点。
 * 模块边界：不静态引入 Vue 或界面组件，只负责键盘触发、待打开目标队列、面板显隐桥接与按需挂载协调；实际界面渲染与模型请求分别由 WritingSurface 与后台运行时承担。
 */
import {config} from '@/src/services/config/store';
import {isWritingEligibleUrl, matchesWritingHotkey} from '@/src/core/config/writing';
import {isExtensionDisabledOnSite} from '@/src/core/site-rules/domain';

type WritingEditorsModule = typeof import('./editors');
let loadedEditors: WritingEditorsModule | null = null;
let editorsLoadPromise: Promise<WritingEditorsModule> | null = null;

export function ensureWritingEditorsLoaded(): Promise<WritingEditorsModule> {
    if (loadedEditors) return Promise.resolve(loadedEditors);
    editorsLoadPromise ??= import('./editors').then((mod) => {
        loadedEditors = mod;
        return mod;
    }).finally(() => {
        editorsLoadPromise = null;
    });
    return editorsLoadPromise;
}

function prefetchWritingEditors(): void {
    void ensureWritingEditorsLoaded().catch((error) => {
        console.warn('[FluentRead] 写作编辑框检测模块加载失败', error);
    });
}

export interface WritingPanelController {
    isOpen(): boolean;
    isBusy?(): boolean;
    close(restoreFocus?: boolean): void;
}

let pendingOpenTarget: HTMLElement | null = null;
let openHandler: ((element: HTMLElement) => void) | null = null;
let panelController: WritingPanelController | null = null;
let genericReleaser: ((href?: string) => void) | null = null;
let lastFocusedEditor: HTMLElement | null = null;

export function registerWritingOpenHandler(handler: ((element: HTMLElement) => void) | null): void {
    openHandler = handler;
    if (handler && pendingOpenTarget) {
        const target = pendingOpenTarget;
        pendingOpenTarget = null;
        handler(target);
    }
}

export function registerWritingPanelController(controller: WritingPanelController | null): void {
    panelController = controller;
}

export function registerGenericWritingReleaser(releaser: ((href?: string) => void) | null): void {
    genericReleaser = releaser;
}

export function notifyGenericWritingClosed(href?: string): void {
    genericReleaser?.(href);
}

export function isWritingPanelOpen(): boolean {
    return panelController?.isOpen() ?? false;
}

export function isWritingPanelBusy(): boolean {
    return panelController?.isBusy?.() ?? false;
}

export function hasWritingPanelController(): boolean {
    return panelController !== null;
}

export function requestOpenWritingForEditor(element: HTMLElement): void {
    lastFocusedEditor = element;
    if (openHandler) { openHandler(element); return; }
    pendingOpenTarget = element;
}

export function clearPendingWritingOpenTarget(): void {
    pendingOpenTarget = null;
}

export function recordFocusedWritingEditor(element: HTMLElement | null): void {
    lastFocusedEditor = element;
}

function isEditorVisible(element: HTMLElement): boolean {
    const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
    return element.getClientRects().length > 0;
}

/** 解析当前聚焦、最近聚焦或一等写作站点的首个可见编辑框，供命令面板与程序化呼出复用。 */
export function getLastFocusedWritingEditor(doc: Document = document, href: string = window.location.href): HTMLElement | null {
    if (!loadedEditors) return null;
    const site = loadedEditors.resolveWritingSite(href);
    if (!site) return null;
    const active = loadedEditors.resolveEditableTarget(loadedEditors.deepActiveElement(doc), site);
    if (active && active.isConnected) {
        lastFocusedEditor = active;
        return active;
    }
    if (lastFocusedEditor && lastFocusedEditor.isConnected && loadedEditors.isWritingEditor(lastFocusedEditor, site)) {
        return lastFocusedEditor;
    }
    if (site !== 'generic') {
        const first = loadedEditors.findReplyEditors(doc, site, href).find(isEditorVisible) ?? null;
        if (first) return first;
    }
    return null;
}

export interface WritingShortcutDeps {
    document?: Document;
    getHref?: () => string;
    isSiteDisabled: () => boolean;
    mount: () => Promise<void>;
    unmount: () => void;
    isMounted: () => boolean;
}

export function mountWritingShortcut(
    signal: AbortSignal,
    deps: WritingShortcutDeps,
): () => void {
    if (signal.aborted) return () => {};
    const doc = deps.document ?? document;
    const getHref = deps.getHref ?? (() => window.location.href);
    let mounting: Promise<void> | null = null;
    let mountToken = 0;
    let listenerController: AbortController | null = null;

    const onFocusIn = () => {
        if (!loadedEditors) return;
        const href = getHref();
        const site = loadedEditors.resolveWritingSite(href);
        if (!site) return;
        const editor = loadedEditors.resolveEditableTarget(loadedEditors.deepActiveElement(doc), site);
        if (editor) lastFocusedEditor = editor;
    };

    const onKeydown = (event: KeyboardEvent) => {
        if (!event.isTrusted || event.repeat || event.isComposing || event.keyCode === 229) return;
        if (!config.on || !config.writing.enabled || deps.isSiteDisabled()) return;
        const href = getHref();
        if (!isWritingEligibleUrl(href)) return;
        if (isExtensionDisabledOnSite(href, [...config.disabledExtensionDomains, ...config.writing.disabledDomains])) return;
        if (!matchesWritingHotkey(event, config.writing)) return;

        // 面板已打开时再次按下快捷键直接收起并归还焦点，无需宿主编辑框仍持有焦点。
        if (panelController?.isOpen()) {
            event.preventDefault();
            event.stopPropagation();
            panelController.close(true);
            return;
        }
        if (!loadedEditors) {
            prefetchWritingEditors();
            return;
        }

        const site = loadedEditors.resolveWritingSite(href);
        const editor = loadedEditors.resolveEditableTarget(loadedEditors.deepActiveElement(doc), site);
        if (!editor) return;

        event.preventDefault();
        event.stopPropagation();
        requestOpenWritingForEditor(editor);
        if (!deps.isMounted() && !mounting) {
            const token = ++mountToken;
            const pending = Promise.resolve(deps.mount()).catch(() => {
                if (mountToken === token) clearPendingWritingOpenTarget();
            }).finally(() => {
                if (mounting === pending) mounting = null;
            });
            mounting = pending;
        }
    };

    const syncListeners = () => {
        const shouldListen = !signal.aborted && Boolean(config.on) && Boolean(config.writing.enabled) && !deps.isSiteDisabled();
        if (!shouldListen) {
            listenerController?.abort();
            listenerController = null;
            return;
        }
        prefetchWritingEditors();
        if (listenerController) return;
        const next = new AbortController();
        listenerController = next;
        doc.addEventListener('focusin', onFocusIn, {capture: true, signal: next.signal});
        doc.addEventListener('keydown', onKeydown, {capture: true, signal: next.signal});
    };

    syncListeners();
    signal.addEventListener('abort', () => {
        listenerController?.abort();
        listenerController = null;
        mountToken++;
        const shouldUnmount = deps.isMounted() || mounting !== null;
        mounting = null;
        lastFocusedEditor = null;
        clearPendingWritingOpenTarget();
        if (shouldUnmount) deps.unmount();
    }, {once: true});
    return syncListeners;
}
