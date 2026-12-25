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
