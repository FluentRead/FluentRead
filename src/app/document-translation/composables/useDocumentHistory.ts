/**
 * @file src/app/document-translation/composables/useDocumentHistory.ts
 * 文件职责：管理文档工作台的本地历史列表、防抖自动保存、PDF 批注持久化、会话恢复标记以及历史记录增删改查。
 * 主要内容：导出 DOCUMENT_PARSED_VERSION、DOCUMENT_SESSION_KEY 与 useDocumentHistory composable，统一历史状态、筛选展示条目与历史保存定时器清理。
 * 模块边界：不直接解析上传文件或控制导出流程；实际记录读写经传入的 history 与 historyCommitter 实例完成。
 */
import {computed, ref, toRaw, type Ref} from 'vue';
import {
  computeHistoryProgress,
  countCompletedTranslations,
  DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES,
  extractDocumentSourceHost,
  filterDocumentHistory,
  formatDocumentFileSize,
  getDocumentFormatTone,
  normalizePdfAnnotations,
  type DocumentHistorySummary,
  type DocumentQueueItem,
  type ParsedDocument,
  type PdfAnnotation,
} from '@/src/app/document-translation';

export const DOCUMENT_SESSION_KEY = 'fluentread.document.open';
/** PDF 版面解析升级（含内嵌光栅插图边界、裁剪文本过滤与表格结构增强）后重解析旧快照，按原文及位置恢复校订。 */
export const DOCUMENT_PARSED_VERSION = 27;
const EMPTY_BYTES = new Uint8Array(0);
const ANNOTATION_SAVE_DEBOUNCE_MS = 350;

export interface DocumentHistoryStoreLike {
  listChecked: () => Promise<{status: 'unavailable'} | {status: 'ok'; entries: DocumentHistorySummary[]}>;
  removeChecked: (id: string, expected: string) => Promise<boolean | {status: 'removed' | 'conflict' | 'unavailable'}>;
  clear: () => Promise<boolean | {status: 'removed' | 'conflict' | 'unavailable'}>;
}

export interface DocumentHistoryCommitterLike {
  save: (item: DocumentQueueItem, snapshot: any) => Promise<boolean>;
}

export interface UseDocumentHistoryOptions {
  historyAvailable: boolean;
  history: DocumentHistoryStoreLike;
  historyCommitter: DocumentHistoryCommitterLike;
  documentQueue: Ref<DocumentQueueItem[]>;
  activeTask: Ref<DocumentQueueItem | null>;
  parsedDocument: Ref<ParsedDocument | null>;
  language: Ref<string>;
  isDisposed: () => boolean;
  isQueueBusy: () => boolean;
  taskSegments: (item: DocumentQueueItem) => ParsedDocument['segments'];
  openHistoryById: (id: string) => Promise<void>;
  onBeforeOpenHistory: () => void;
  t: (key: string) => string;
  translateLegacy: (text: string) => string;
}

export function useDocumentHistory(options: UseDocumentHistoryOptions) {
  const historyEntries = ref<DocumentHistorySummary[]>([]);
  const historyQuery = ref('');
  const historyLoading = ref(true);
  const historyError = ref('');
  const historyMutationPending = ref(false);
  let historyRequestEpoch = 0;
  let historyTimer: ReturnType<typeof setTimeout> | undefined;
  let annotationTimer: ReturnType<typeof setTimeout> | undefined;

  const handleBeforeUnload = () => {
    persistHistory();
  };

  function clearAnnotationTimer(): void {
    if (annotationTimer === undefined) return;
    clearTimeout(annotationTimer);
    annotationTimer = undefined;
    globalThis.window?.removeEventListener?.('beforeunload', handleBeforeUnload);
  }

  function scheduleAnnotationSave(): void {
    if (!options.historyAvailable) return;
    if (annotationTimer === undefined) {
      globalThis.window?.addEventListener?.('beforeunload', handleBeforeUnload);
    } else {
      clearTimeout(annotationTimer);
    }
    annotationTimer = setTimeout(() => {
      clearAnnotationTimer();
      persistHistory();
    }, ANNOTATION_SAVE_DEBOUNCE_MS);
  }

  function rememberOpenDocument(id: string | undefined | null): void {
    try {
      if (id) globalThis.sessionStorage?.setItem(DOCUMENT_SESSION_KEY, id);
      else globalThis.sessionStorage?.removeItem(DOCUMENT_SESSION_KEY);
    } catch { /* 无法使用会话存储时刷新回到首页。 */ }
  }

  function openDocumentId(): string | null {
    try {
      return options.historyAvailable ? globalThis.sessionStorage?.getItem(DOCUMENT_SESSION_KEY) ?? null : null;
    } catch {
      return null;
    }
  }

  const restoring = ref(Boolean(openDocumentId()));

  async function refreshHistory(): Promise<void> {
    const epoch = ++historyRequestEpoch;
    historyLoading.value = true;
    const result = await options.history.listChecked();
    if (options.isDisposed() || epoch !== historyRequestEpoch) return;
    historyLoading.value = false;
    if (result.status === 'unavailable') {
      historyError.value = 'document.historyListUnavailable';
      return;
    }
    historyEntries.value = result.entries;
    if (result.entries.length <= 4) historyQuery.value = '';
    historyError.value = '';
  }

  function persistHistory(): void {
    if (historyTimer !== undefined) {
      clearTimeout(historyTimer);
      historyTimer = undefined;
    }
    clearAnnotationTimer();
    if (!options.historyAvailable) return;
    for (const item of options.documentQueue.value) {
      if (!item.document || !item.historyId || item.historyReadUnavailable || item.historyConflict || item.revision === item.savedRevision) continue;
      const rawSize = item.bytes?.byteLength ?? item.originalFile?.size ?? 0;
      const oversizedWithoutBytes = !item.bytes && rawSize > DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES;
      if (oversizedWithoutBytes) {
        item.historyPayloadSkipped = true;
      } else if (!item.bytes) {
        continue;
      }
      const segments = options.taskSegments(item);
      const completed = countCompletedTranslations(item.translations, segments);
      void options.historyCommitter.save(item, {
        id: item.historyId,
        name: item.name,
        format: item.document.format,
        size: rawSize,
        sourceUrl: item.sourceUrl,
        mimeType: item.mimeType || '',
        total: segments.length,
        completed,
        updatedAt: Date.now(),
        bytes: item.bytes ?? EMPTY_BYTES,
        ...(oversizedWithoutBytes ? {hasPayload: false} : {}),
        translations: [...toRaw(item.translations)],
        ...(item.delimitedColumns ? {delimitedColumns: [...item.delimitedColumns]} : {}),
        ...(item.bypassCache ? {bypassCache: true} : {}),
        ...(item.pdfAnnotations ? {pdfAnnotations: toRaw(item.pdfAnnotations)} : {}),
        retainedRevisions: item.retainedRevisions ? toRaw(item.retainedRevisions) : undefined,
        fingerprint: item.fingerprint,
        parsed: toRaw(item.document),
        parsedVersion: DOCUMENT_PARSED_VERSION,
      }).then(written => {
        if (!options.isDisposed() && written && !options.parsedDocument.value) void refreshHistory();
      });
    }
  }

  function updatePdfAnnotations(annotations: PdfAnnotation[]): void {
    const task = options.activeTask.value;
    if (!task || task.document?.binary?.kind !== 'pdf') return;
    task.pdfAnnotations = normalizePdfAnnotations(annotations, task.document.binary.pages.length);
    task.revision += 1;
    scheduleAnnotationSave();
  }

  function scheduleHistorySave(): void {
    if (!options.historyAvailable || historyTimer !== undefined) return;
    historyTimer = setTimeout(persistHistory, 5000);
  }

  async function restoreOpenDocument(): Promise<void> {
    const id = openDocumentId();
    try {
      if (id && !options.parsedDocument.value) await openHistory({id} as DocumentHistorySummary);
    } finally {
      restoring.value = false;
    }
  }

  async function openHistory(entry: DocumentHistorySummary): Promise<void> {
    if (options.isDisposed() || options.isQueueBusy()) return;
    options.onBeforeOpenHistory();
    await options.openHistoryById(entry.id);
  }

  async function changeHistory(operation: () => Promise<boolean | {status: 'removed' | 'conflict' | 'unavailable'}>): Promise<void> {
    if (historyMutationPending.value) return;
    historyMutationPending.value = true;
    ++historyRequestEpoch;
    historyLoading.value = false;
    const confirmed = await operation();
    if (options.isDisposed()) return;
    historyMutationPending.value = false;
    if (typeof confirmed !== 'boolean' && confirmed.status === 'conflict') {
      historyError.value = 'document.historyRemoveConflict';
      return;
    }
    if (confirmed === false || (typeof confirmed !== 'boolean' && confirmed.status === 'unavailable')) {
      historyError.value = 'document.historyChangeUnavailable';
      return;
    }
    await refreshHistory();
  }

  async function removeHistory(entry: DocumentHistorySummary): Promise<void> {
    await changeHistory(() => entry.historyVersion
      ? options.history.removeChecked(entry.id, entry.historyVersion)
      : Promise.resolve({status: 'unavailable'}));
  }

  async function clearHistory(): Promise<void> {
    await changeHistory(() => options.history.clear());
  }

  function historyFormat(entry: DocumentHistorySummary): string {
    return entry.format === 'markdown' ? 'MD' : entry.format.toUpperCase();
  }

  function historyStatus(entry: DocumentHistorySummary): string {
    const date = new Date(entry.updatedAt).toLocaleDateString(options.language.value, {month: 'short', day: 'numeric'});
    const status = entry.pendingOcrPages
      ? options.t('document.pdfReading.scanned')
      : !entry.completed
        ? options.translateLegacy('尚未翻译')
        : entry.completed >= entry.total
          ? options.translateLegacy('翻译完成')
          : `${entry.completed} / ${entry.total}`;
    return [status, formatDocumentFileSize(entry.size), extractDocumentSourceHost(entry.sourceUrl), date].filter(Boolean).join(' · ');
  }

  const visibleHistoryItems = computed(() => filterDocumentHistory(
    historyEntries.value,
    historyEntries.value.length > 4 ? historyQuery.value : '',
  ).map(entry => {
    const progress = computeHistoryProgress(entry);
    return {
      entry,
      formatLabel: historyFormat(entry),
      formatTone: getDocumentFormatTone(entry.format),
      progress,
      progressBadge: progress.tone === 'ocr'
        ? 'OCR'
        : progress.tone === 'complete'
          ? '100%'
          : progress.tone === 'progress'
            ? `${progress.percent}%`
            : '',
      detailLine: historyStatus(entry),
    };
  }));

  function dispose(): void {
    clearTimeout(historyTimer);
    historyTimer = undefined;
    if (annotationTimer !== undefined) {
      persistHistory();
    }
  }

  return {
    historyEntries,
    historyQuery,
    historyLoading,
    historyError,
    historyMutationPending,
    restoring,
    rememberOpenDocument,
    openDocumentId,
    refreshHistory,
    persistHistory,
    updatePdfAnnotations,
    scheduleHistorySave,
    restoreOpenDocument,
    openHistory,
    removeHistory,
    clearHistory,
    historyFormat,
    historyStatus,
    visibleHistoryItems,
    dispose,
  };
}
