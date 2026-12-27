/**
 * @file src/app/document-translation/composables/useDocumentBatchQueue.ts
 * 文件职责：管理文档工作台的多文件批量翻译队列状态文案、批量顺序翻译、队列移除确认以及已完成文件打包下载。
 * 主要内容：导出 useDocumentBatchQueue composable，提供 queueStatus、startBatch、removeDocument 与 downloadBatch，并在配置变更时安全中断批量任务。
 * 模块边界：不直接解析文件或执行翻译算法，通过回调触发 selectDocument、startTranslation 与 exportWorkflow.batch。
 */
import type {Ref} from 'vue';
import {
  countCompletedTranslations,
  type Config,
  type DocumentQueueItem,
  type DocumentRenderMode,
  type ParsedDocument,
} from '../workspaceApi';

export interface UseDocumentBatchQueueOptions {
  config: Config;
  isDisposed: () => boolean;
  isHydrated: () => boolean;
  isQueueBusy: () => boolean;
  hasCredentialWarning: () => boolean;
  settingsChanged: () => boolean;
  documentQueue: Ref<DocumentQueueItem[]>;
  activeDocumentId: Ref<number | null>;
  batchRunning: Ref<boolean>;
  batchNotice: Ref<string>;
  outputMode: Ref<DocumentRenderMode>;
  downloadPdfQualityPreset: Ref<string>;
  pendingAction: Ref<'reset' | 'restart' | 'remove' | null>;
  confirmDialog: Ref<HTMLDialogElement | null>;
  settledTranslations: Ref<readonly string[]>;
  statusLabel: () => string;
  progress: () => number;
  currentFingerprint: () => string;
  completeItem: (item: DocumentQueueItem) => boolean;
  taskSegments: (item: DocumentQueueItem) => ParsedDocument['segments'];
  compatibleTranslationSettings: (previous: string, current: string) => boolean;
  getBatchGeneration: () => number;
  nextBatchGeneration: () => number;
  setPendingRemoval: (item: DocumentQueueItem | null) => void;
  selectDocument: (item: DocumentQueueItem) => void;
  startTranslation: (restart: boolean) => Promise<void>;
  isFatalFailure?: () => boolean;
  releaseDocumentPreview: (document: ParsedDocument | null) => void;
  rememberOpenDocument: (id: string | null) => void;
  clearSelection: () => void;
  exportBatch: (completed: DocumentQueueItem[], mode: DocumentRenderMode, pdfPresentation: 'layout', extra?: {pdfQualityPreset: string}) => Promise<void>;
  t: (key: string) => string;
  translateLegacy: (text: string) => string;
}

export function useDocumentBatchQueue(options: UseDocumentBatchQueueOptions) {
  function queueStatus(item: DocumentQueueItem): string {
    if (!item.document) return options.t('document.batch.importFailed');
    if (!item.document.segments.length && item.document.binary?.kind === 'pdf') return options.t('document.pdfReading.selectableSource');
    if (item.id === options.activeDocumentId.value) return `${options.translateLegacy(options.statusLabel())} · ${options.progress()}%`;
    if (options.completeItem(item)) return options.translateLegacy('翻译完成');
    const segments = options.taskSegments(item);
    const done = countCompletedTranslations(item.translations, segments);
    return `${options.translateLegacy(item.state === 'failed' ? '翻译中断' : item.state === 'paused' ? '已暂停' : '等待翻译')} · ${done}/${segments.length}`;
  }

  async function startBatch(): Promise<void> {
    if (!options.config.on || options.isQueueBusy() || !options.isHydrated() || options.hasCredentialWarning()) return;
    const pending = options.documentQueue.value.filter(item => item.document && !options.completeItem(item));
    if (pending.some(item => item.translations.some(text => text?.trim()) && !options.compatibleTranslationSettings(item.fingerprint, options.currentFingerprint()))) {
      options.batchNotice.value = options.t('document.batch.settingsChanged');
      return;
    }
    const generation = options.nextBatchGeneration();
    const fingerprint = options.currentFingerprint();
    options.batchRunning.value = true;
    options.batchNotice.value = '';
    try {
      for (const item of pending) {
        if (generation !== options.getBatchGeneration()) break;
        if (!options.compatibleTranslationSettings(fingerprint, options.currentFingerprint())) {
          options.batchNotice.value = options.t('document.batch.externalSettings');
          break;
        }
        options.selectDocument(item);
        await options.startTranslation(options.settingsChanged());
        if (options.isFatalFailure?.()) break;
      }
    } finally {
      if (generation === options.getBatchGeneration()) options.batchRunning.value = false;
    }
  }

  function removeDocument(item: DocumentQueueItem, confirmed = false): void {
    if (options.isQueueBusy()) return;
    if (!confirmed && item.revision > item.downloaded) {
      options.setPendingRemoval(item);
      options.pendingAction.value = 'remove';
      options.confirmDialog.value?.showModal();
      return;
    }
    options.releaseDocumentPreview(item.document);
    options.documentQueue.value = options.documentQueue.value.filter(entry => entry.id !== item.id);
    if (item.id === options.activeDocumentId.value) {
      const next = options.documentQueue.value.find(entry => entry.document);
      if (next) options.selectDocument(next);
      else {
        options.rememberOpenDocument(null);
        options.clearSelection();
        options.settledTranslations.value = [];
      }
    }
  }

  async function downloadBatch(): Promise<void> {
    if (options.isDisposed() || options.isQueueBusy()) return;
    const completed = options.documentQueue.value.filter(options.completeItem);
    const hasPdf = completed.some(item => item.document?.binary?.kind === 'pdf');
    await options.exportBatch(
      completed,
      options.outputMode.value,
      'layout',
      hasPdf ? {pdfQualityPreset: options.downloadPdfQualityPreset.value} : undefined,
    );
  }

  return {queueStatus, startBatch, removeDocument, downloadBatch};
}
