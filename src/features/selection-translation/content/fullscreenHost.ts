/**
 * @file src/features/selection-translation/content/fullscreenHost.ts
 * 文件职责：监听文档全屏状态变化，在进入容器型全屏元素时将划词/悬停浮层 Shadow host 迁入全屏子树以确保可见，退出全屏时归还文档根容器，并提供全屏期焦点保护判定。
 * 主要内容：导出 isFullscreenReparentTarget、isDocumentFullscreen 与 createFullscreenHostController；复用 platform/dom/fullscreen 的跨浏览器 API，排除 iframe 与替换元素，在 dispose 时彻底移除监听并还原宿主位置。
 * 模块边界：只管理 host 在 fullscreenElement 与文档常规容器之间的 DOM 归属，不干预原生 modal dialog（由 modalDialogHost.ts 处理）、不创建 Vue 实例也不调用 window.focus()。
 */
import {getFullscreenElement, onFullscreenChange} from '@/src/platform/dom/fullscreen';

const NON_CONTAINER_FULLSCREEN_TAGS = new Set([
    'IFRAME',
    'VIDEO',
    'AUDIO',
    'IMG',
    'CANVAS',
    'EMBED',
    'OBJECT',
    'SVG',
    'INPUT',
    'TEXTAREA',
    'SELECT',
]);

/** 判断文档当前是否处于全屏状态；全屏期间不得调用 window.focus() 或抢占焦点。 */
export function isDocumentFullscreen(doc: Document | null | undefined): boolean {
    return Boolean(doc && getFullscreenElement(doc));
}

/** 只有可承载子节点的非替换容器元素才能作为全屏重挂载目标（排除 iframe/video/canvas/img 等）。 */
export function isFullscreenReparentTarget(element: Element | null | undefined): element is Element {
    if (!element || !element.isConnected) return false;
    return !NON_CONTAINER_FULLSCREEN_TAGS.has(element.tagName.toUpperCase());
}

export interface FullscreenHostController {
    /** 主动根据当前 fullscreenElement 同步 host 所在父容器；返回是否已迁入全屏容器。 */
    sync(): boolean;
    /** 当前是否处于全屏重挂载状态。 */
    isReparented(): boolean;
    /** 卸载监听并在必要时将 host 迁回原文档容器。 */
    dispose(): void;
}

/**
 * 为划词/悬停浮层 host 安装全屏重挂载控制器。
 * 进入可容纳子节点的 fullscreenElement 时将 host appendChild 至其内部；退出全屏或 dispose 时迁回原父节点（失效则回退 body/documentElement）。
 */
export function createFullscreenHostController(host: HTMLElement): FullscreenHostController | null {
    const ownerDocument = host?.ownerDocument;
    if (!ownerDocument) return null;

    const originalParent = host.parentNode;
    const originalNextSibling = host.nextSibling;
    let activeFullscreenContainer: Element | null = null;
    let disposed = false;

    const restoreToDocument = (): void => {
        if (!activeFullscreenContainer) return;
        const previousContainer = activeFullscreenContainer;
        activeFullscreenContainer = null;
        if (host.parentNode !== previousContainer) return;
        const fallbackParent = originalParent?.isConnected
            ? originalParent
            : (ownerDocument.body ?? ownerDocument.documentElement);
        if (!fallbackParent || !fallbackParent.isConnected) return;
        if (originalNextSibling?.parentNode === fallbackParent) {
            fallbackParent.insertBefore(host, originalNextSibling);
        } else {
            fallbackParent.appendChild(host);
        }
    };

    const sync = (): boolean => {
        if (disposed) return false;
        const fullscreenElement = getFullscreenElement(ownerDocument);
        if (!isFullscreenReparentTarget(fullscreenElement)) {
            restoreToDocument();
            return false;
        }
        if (fullscreenElement === host || host.contains(fullscreenElement)) {
            return false;
        }
        if (activeFullscreenContainer === fullscreenElement && host.parentNode === fullscreenElement) {
            return true;
        }
        activeFullscreenContainer = fullscreenElement;
        fullscreenElement.appendChild(host);
        return true;
    };

    const removeListener = onFullscreenChange(ownerDocument, () => {
        sync();
    }, true);

    sync();

    return {
        sync,
        isReparented: () => activeFullscreenContainer !== null,
        dispose() {
            if (disposed) return;
            disposed = true;
            removeListener();
            restoreToDocument();
        },
    };
}
