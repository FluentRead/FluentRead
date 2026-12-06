/**
 * @file src/features/full-page-translation/content/loadingIndicator.ts
 * 文件职责：控制单次翻译的 loading 展示时机，避免全文或悬浮快速缓存命中仍插入并删除临时 DOM。
 * 主要内容：全文等待 180ms、悬浮等待 120ms 后仅为仍存活的 loading generation 显示指示器；也兼容显式布尔参数（false 表示立即显示），取消、请求完成和宿主移除都不会留下迟到的指示器。
 * 模块边界：只编排指示器定时器和 DOM 所有权，不创建翻译请求、不改变状态机、不决定重试。
 */
import {insertLoadingSpinner} from '../ui/translationIndicators';
import {getTranslationState, setSpinner, type TranslationState} from './state';
import {withFullPageViewportAnchor} from './viewportStability';

export const FULL_PAGE_LOADING_DELAY_MS = 180;
export const HOVER_LOADING_DELAY_MS = 120;

/** 返回幂等清理函数；请求结算和取消都应释放计时器，而非等待渲染提交结束。 */
export function scheduleTranslationLoadingIndicator(
    node: HTMLElement,
    state: TranslationState,
    deferred: boolean | number,
): () => void {
    const delayMs = typeof deferred === 'number'
        ? Math.max(0, deferred)
        : deferred ? FULL_PAGE_LOADING_DELAY_MS : 0;
    const signal = state.controller.signal;
    let timer: number | undefined;
    const cancel = () => {
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
        signal.removeEventListener('abort', cancel);
    };
    const show = () => {
        cancel();
        if (signal.aborted || !node.isConnected || getTranslationState(node) !== state || state.phase !== 'loading') return;
        withFullPageViewportAnchor(() => setSpinner(node, insertLoadingSpinner(node)), [node]);
    };
    if (!signal.aborted) {
        if (delayMs > 0) {
            timer = window.setTimeout(show, delayMs);
            signal.addEventListener('abort', cancel, {once: true});
        } else show();
    }
    return cancel;
}
