/**
 * @file src/app/document-translation/composables/useDocumentTranslationBatch.ts
 * 文件职责：合并文档翻译期间逐段到达的流式结果，在 rAF 或 32ms 定时器内批量写入译文状态并触发历史保存与富文本原位补丁。
 * 主要内容：导出 useDocumentTranslationBatch composable，提供 enqueueTranslationSegment、flushTranslationBatch、discardPendingTranslationBatch 与 cancelScheduledTranslationFlush。
 * 模块边界：不发起翻译或 OCR 请求，仅维护当前文档请求代次的内存缓冲批次并委托回调更新响应式译文数组。
 */
import {toRaw, type Ref} from 'vue';

export interface UseDocumentTranslationBatchOptions {
  isDisposed: () => boolean;
  activeDocumentId: Ref<number | null>;
  getCurrentRequestId: () => number;
  translatedSegments: Ref<readonly string[]>;
  liveCompletedSegments: Ref<number>;
  editRevision: Ref<number>;
  hasRichPreview: () => boolean;
  addPendingRichSegmentId: (id: number) => void;
  clearPendingRichSegmentIds: () => void;
  setDocumentTranslationBatch: (batch: Array<{id: number; translation: string}>) => void;
  markActiveTaskTranslated: () => void;
  scheduleHistorySave: () => void;
  scheduleRichPreview: () => void;
}

export type DocumentTranslationMode = 'full' | 'viewport-jit';

export interface VisiblePageRange {
  readonly firstPage: number;
  readonly lastPage: number;
  readonly currentPage: number;
}

export interface ViewportWindowDocument {
  readonly segments: ReadonlyArray<{readonly id: number}>;
  readonly binary?: {
    readonly kind: string;
    readonly pages?: ReadonlyArray<{readonly pageNumber: number; readonly segmentIndexes: readonly number[]}>;
  };
}

/** 计算 visiblePage ± radius 窗口内尚未翻译的片段 ID（可见页优先，随后向前后扩散）。 */
export function computeViewportWindowSegmentIds(
  document: ViewportWindowDocument | null,
  range: VisiblePageRange,
  translations: readonly string[],
  radius = 2,
  options?: {pageSize?: number; scopeIds?: ReadonlySet<number>},
): number[] {
  if (!document) return [];
  const scopeIds = options?.scopeIds;
  const seen = new Set<number>();
  const result: number[] = [];
  const pushIfPending = (id: number) => {
    if (seen.has(id)) return;
    if (scopeIds && !scopeIds.has(id)) return;
    if (translations[id]?.trim()) return;
    seen.add(id);
    result.push(id);
  };
  if (document.binary?.kind === 'pdf' && document.binary.pages?.length) {
    const pages = document.binary.pages;
    const total = pages.length;
    const first = Math.max(1, Math.min(total, range.firstPage));
    const last = Math.max(first, Math.min(total, range.lastPage));
    const order: number[] = [];
    for (let page = first; page <= last; page += 1) order.push(page);
    for (let step = 1; step <= radius; step += 1) {
      if (last + step <= total) order.push(last + step);
      if (first - step >= 1) order.push(first - step);
    }
    for (const pageNumber of order) {
      const page = pages[pageNumber - 1];
      if (!page) continue;
      for (const id of page.segmentIndexes) pushIfPending(id);
    }
    return result;
  }
  const pageSize = options?.pageSize ?? 80;
  const total = document.segments.length;
  if (!total) return [];
  const minPage = Math.max(1, range.firstPage - radius);
  const maxPage = Math.max(minPage, range.lastPage + radius);
  const start = Math.max(0, (minPage - 1) * pageSize);
  const end = Math.min(total, maxPage * pageSize);
  for (let index = start; index < end; index += 1) {
    pushIfPending(document.segments[index].id);
  }
  return result;
}

export interface ViewportJitScheduler {
  start(range: VisiblePageRange): void;
  updateRange(range: VisiblePageRange): void;
  stop(): void;
  isActive(): boolean;
  getWindowKey(): string;
  dispose(): void;
}

/** 随读即译调度器：防抖追踪视口页范围，仅翻译当前窗口 ±2 页并在滚动出窗时中止陈旧任务。 */
export function createViewportJitScheduler(options: {
  debounceMs?: number;
  radius?: number;
  runWindow: (range: VisiblePageRange, signal: AbortSignal) => Promise<void>;
}): ViewportJitScheduler {
  const debounceMs = options.debounceMs ?? 120;
  const radius = options.radius ?? 2;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | null = null;
  let currentWindowKey = '';
  let lastRange: VisiblePageRange = {firstPage: 1, lastPage: 1, currentPage: 1};

  const windowKeyOf = (range: VisiblePageRange) =>
    `${Math.max(1, range.firstPage - radius)}-${range.lastPage + radius}`;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const abortInFlight = () => {
    if (controller) {
      controller.abort();
      controller = null;
    }
  };

  const launch = (range: VisiblePageRange) => {
    clearTimer();
    abortInFlight();
    lastRange = range;
    currentWindowKey = windowKeyOf(range);
    const nextController = new AbortController();
    controller = nextController;
    void options.runWindow(range, nextController.signal)
      .catch(() => undefined)
      .finally(() => {
        if (controller === nextController) controller = null;
      });
  };

  const stop = () => {
    active = false;
    clearTimer();
    abortInFlight();
    currentWindowKey = '';
  };

  return {
    start(range: VisiblePageRange) {
      active = true;
      launch(range);
    },
    updateRange(range: VisiblePageRange) {
      lastRange = range;
      if (!active) return;
      const nextKey = windowKeyOf(range);
      if (nextKey === currentWindowKey && controller) return;
      clearTimer();
      abortInFlight();
      timer = setTimeout(() => {
        launch(lastRange);
      }, debounceMs);
    },
    stop,
    isActive: () => active,
    getWindowKey: () => currentWindowKey,
    dispose: stop,
  };
}

export function useDocumentTranslationBatch(options: UseDocumentTranslationBatchOptions) {
  let pendingTranslationBatch: Array<{id: number; translation: string}> = [];
  const pendingTranslationById = new Map<number, string>();
  let translationBatchOwnerId: number | null = null;
  let translationBatchRequestId = 0;
  let translationFlushRaf: number | undefined;
  let translationFlushTimer: ReturnType<typeof setTimeout> | undefined;

  function cancelScheduledTranslationFlush(): void {
    if (translationFlushRaf !== undefined) {
      window.cancelAnimationFrame?.(translationFlushRaf);
      translationFlushRaf = undefined;
    }
    if (translationFlushTimer !== undefined) {
      clearTimeout(translationFlushTimer);
      translationFlushTimer = undefined;
    }
  }

  function discardPendingTranslationBatch(): void {
    cancelScheduledTranslationFlush();
    pendingTranslationBatch = [];
    pendingTranslationById.clear();
    options.clearPendingRichSegmentIds();
    translationBatchOwnerId = null;
    translationBatchRequestId = 0;
  }

  function flushTranslationBatch(): void {
    cancelScheduledTranslationFlush();
    if (options.isDisposed() || !pendingTranslationBatch.length) return;
    const ownerId = translationBatchOwnerId;
    const batchRequestId = translationBatchRequestId;
    const batch = pendingTranslationBatch;
    pendingTranslationBatch = [];
    pendingTranslationById.clear();
    translationBatchOwnerId = null;
    translationBatchRequestId = 0;
    if (
      (ownerId !== null && ownerId !== options.activeDocumentId.value)
      || (batchRequestId !== 0 && batchRequestId !== options.getCurrentRequestId())
    ) return;
    options.setDocumentTranslationBatch(batch);
    if (batch.some(entry => entry.translation.trim())) options.markActiveTaskTranslated();
    options.scheduleHistorySave();
    options.scheduleRichPreview();
  }

  function enqueueTranslationSegment(id: number, translation: string, requestId: number): void {
    const ownerId = options.activeDocumentId.value;
    if (
      (translationBatchOwnerId !== null && translationBatchOwnerId !== ownerId)
      || (translationBatchRequestId !== 0 && translationBatchRequestId !== requestId)
    ) {
      discardPendingTranslationBatch();
    }
    translationBatchOwnerId = ownerId;
    translationBatchRequestId = requestId;
    const previous = pendingTranslationById.has(id)
      ? pendingTranslationById.get(id)!
      : (toRaw(options.translatedSegments.value)[id] ?? '');
    options.liveCompletedSegments.value += Number(Boolean(translation.trim())) - Number(Boolean(previous.trim()));
    pendingTranslationById.set(id, translation);
    pendingTranslationBatch.push({id, translation});
    if (options.hasRichPreview()) options.addPendingRichSegmentId(id);
    options.editRevision.value += 1;
    if (translationFlushRaf === undefined && translationFlushTimer === undefined) {
      const hidden = window.document?.visibilityState === 'hidden';
      if (!hidden && typeof window.requestAnimationFrame === 'function') {
        translationFlushRaf = window.requestAnimationFrame(flushTranslationBatch);
      }
      translationFlushTimer = setTimeout(flushTranslationBatch, 32);
    }
  }

  return {
    cancelScheduledTranslationFlush,
    discardPendingTranslationBatch,
    flushTranslationBatch,
    enqueueTranslationSegment,
  };
}
