/**
 * @file src/features/full-page-translation/content/streamingPreview.ts
 * 文件职责：为单槽双语内容提供按帧合并（requestAnimationFrame）的纯文本流式译文预览控制器。
 * 主要内容：在首个非空增量到达时取消延迟加载指示器，创建并登记带 FluentRead 专属标记的纯文本 <span> 预览节点（仅通过 textContent 更新，零 innerHTML），复用 state.ts 的 spinner 所有权与视口锚点机制；在取消、完成或销毁时立即释放待执行动画帧并阻止迟到写入，确保与最终双语渲染原子切换且零闪烁。
 * 模块边界：仅负责单候选双语加载期的纯文本预览 DOM 写入与帧调度，不修改原文节点、不管理翻译请求队列、不处理单译文（single）模式。
 */
import {getTranslationState, setSpinner, type TranslationState} from './state';
import {prepareTranslationStyleRoot} from './styleRoots';
import {withFullPageViewportAnchor} from './viewportStability';

export interface StreamingPreviewOptions {
    node: HTMLElement;
    state: TranslationState;
    targetLanguage?: string;
    translationBeforeOriginal?: boolean;
    cancelLoading?: () => void;
    animated?: boolean;
}

export interface StreamingPreviewController {
    /** 接收流式增量回调；在同一帧内多次触发时仅在 rAF 回调中写入一次 textContent。 */
    onDelta: (delta: string, accumulated: string) => void;
    /** 停止后续流式更新并取消未执行的 rAF，保留已挂载预览供最终渲染原子替换。 */
    stop: () => void;
    /** 停止流式更新并在预览节点仍由当前控制器持有时将其从 DOM 移除。 */
    dispose: () => void;
    /** 返回当前已挂载的预览元素（未挂载时为 undefined）。 */
    getElement: () => HTMLElement | undefined;
}

export function createStreamingPreview(options: StreamingPreviewOptions): StreamingPreviewController {
    const {
        node,
        state,
        targetLanguage,
        translationBeforeOriginal = false,
        cancelLoading,
        animated = true,
    } = options;
    const signal = state.controller.signal;
    let previewEl: HTMLSpanElement | undefined;
    let pendingText: string | null = null;
    let frameId: number | null = null;
    let stopped = signal.aborted;
    let loadingCancelled = false;

    const isCurrent = (): boolean =>
        !stopped
        && !signal.aborted
        && node.isConnected
        && getTranslationState(node) === state
        && state.phase === 'loading';

    const cancelFrame = (): void => {
        if (frameId === null) return;
        const id = frameId;
        frameId = null;
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
    };

    const flush = (): void => {
        frameId = null;
        const text = pendingText;
        pendingText = null;
        if (text === null || !isCurrent()) return;
        if (!previewEl) {
            prepareTranslationStyleRoot(node);
            const el = node.ownerDocument.createElement('span');
            el.className = animated
                ? 'fluent-read-bilingual-content fluent-read-streaming-preview'
                : 'fluent-read-bilingual-content fluent-read-streaming-preview fluent-read-streaming-preview-static';
            el.setAttribute('data-fr-translation-owned', 'true');
            el.setAttribute('data-fr-streaming-preview', 'true');
            el.setAttribute('translate', 'no');
            el.dir = 'auto';
            if (targetLanguage) el.lang = targetLanguage;
            // 严禁使用 innerHTML；仅以纯文本写入流式预览。
            el.textContent = text;
            withFullPageViewportAnchor(() => {
                const previousSpinner = state.spinner;
                if (previousSpinner && previousSpinner !== el) previousSpinner.remove();
                if (translationBeforeOriginal) node.insertBefore(el, node.firstChild);
                else node.appendChild(el);
                setSpinner(node, el);
            }, [node]);
            previewEl = el;
            return;
        }
        if (previewEl.parentNode !== node || state.spinner !== previewEl) {
            stopped = true;
            return;
        }
        previewEl.textContent = text;
    };

    const stop = (): void => {
        if (stopped && frameId === null) return;
        stopped = true;
        pendingText = null;
        cancelFrame();
        signal.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
        stop();
    };

    if (!signal.aborted) {
        signal.addEventListener('abort', onAbort, {once: true});
    }

    const onDelta = (_delta: string, accumulated: string): void => {
        if (!isCurrent()) return;
        if (!previewEl && !accumulated.trim()) return;
        if (!loadingCancelled) {
            loadingCancelled = true;
            cancelLoading?.();
        }
        pendingText = accumulated;
        if (frameId !== null) return;
        if (typeof requestAnimationFrame === 'function') {
            let flushedSynchronously = false;
            const id = requestAnimationFrame(() => {
                flushedSynchronously = true;
                flush();
            });
            if (!flushedSynchronously) frameId = id;
        } else {
            flush();
        }
    };

    const dispose = (): void => {
        stop();
        if (previewEl?.parentNode) previewEl.remove();
        previewEl = undefined;
    };

    return {
        onDelta,
        stop,
        dispose,
        getElement: () => previewEl,
    };
}

/** 仅对单槽双语非会话合成正文启用 DOM 流式预览，隔离单译文模式、控件与多槽候选。 */
export function createCandidateStreamingPreview(
    kind: 'content' | 'control',
    displayMode: 'bilingual' | 'single',
    slotCount: number,
    syntheticInSession: boolean,
    options: StreamingPreviewOptions,
): StreamingPreviewController | undefined {
    if (kind !== 'content' || displayMode !== 'bilingual' || slotCount !== 1 || syntheticInSession) return undefined;
    return createStreamingPreview(options);
}
