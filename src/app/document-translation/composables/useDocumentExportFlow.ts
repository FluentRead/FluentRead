/**
 * @file src/app/document-translation/composables/useDocumentExportFlow.ts
 * 文件职责：管理文档工作台下载弹层定位、部分译文确认、直接导出、原文件下载与离线双语归档快照导出。
 * 主要内容：导出 useDocumentExportFlow composable，统一处理 downloadOpen 尺寸监听、弹窗坐标钳制以及 blob 触发保存错误提示。
 * 模块边界：不直接构造 PDF/DOCX/ZIP 二进制；实际导出任务委托给传入的 exportWorkflow.single 与 saveDownloadBlob。
 */
import {nextTick, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {
  asArrayBufferBytes,
  exportDocumentBilingualArchive,
  type Config,
  type DocumentQueueItem,
  type DocumentRenderMode,
  type ParsedDocument,
  type PdfExportProgress,
  type PdfReadingPresentation,
} from '@/src/app/document-translation';

export type OriginalDocumentDownloadSource =
  | {fileName: string; blob: File}
  | {fileName: string; bytes: Uint8Array; mimeType: string};

export interface UseDocumentExportFlowOptions {
  config: Config;
  isDisposed: () => boolean;
  isQueueBusy: () => boolean;
  parsedDocument: Ref<ParsedDocument | null>;
  activeTask: Ref<DocumentQueueItem | null>;
  translatedSegments: Ref<readonly string[]>;
  isPdfDocument: Ref<boolean>;
  hasTranslation: Ref<boolean>;
  translationComplete: Ref<boolean>;
  effectivePreviewMode: Ref<'source' | DocumentRenderMode>;
  outputMode: Ref<DocumentRenderMode>;
  pdfPresentation: Ref<PdfReadingPresentation>;
  downloadDialog: Ref<HTMLDialogElement | null>;
  downloadButton: Ref<HTMLButtonElement | null>;
  downloadOpen: Ref<boolean>;
  downloadMode: Ref<DocumentRenderMode>;
  downloadPdfPresentation: Ref<PdfReadingPresentation>;
  downloadPdfPresentationOverride: Ref<PdfReadingPresentation | null>;
  pendingDownloadMode: Ref<DocumentRenderMode | null>;
  partialExportAcknowledged: Ref<boolean>;
  preparingDownload: Ref<boolean>;
  downloadError: Ref<string>;
  downloadNotice: Ref<string>;
  downloadProgress: Ref<string>;
  downloadPdfProgress: Ref<PdfExportProgress | null>;
  originalDownloadError: Ref<string>;
  originalDownloadSource: Ref<OriginalDocumentDownloadSource | null>;
  downloadPdfExportOptions: Ref<{valid: boolean; options?: Parameters<typeof Object>[0]}>;
  effectiveDownloadPdfPresentation: Ref<PdfReadingPresentation>;
  closeActionMenus: () => void;
  saveDownloadBlob: (blob: Blob, fileName: string) => void;
  executeSingleExport: () => Promise<void>;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export function useDocumentExportFlow(options: UseDocumentExportFlowOptions) {
  function positionDownloadPanel(): void {
    const panel = options.downloadDialog.value;
    const button = options.downloadButton.value;
    if (!options.downloadOpen.value || !panel?.open || !button?.getBoundingClientRect) return;
    const anchor = button.getBoundingClientRect();
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    panel.style.left = `${Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12))}px`;
    panel.style.top = `${anchor.bottom + 6 + height <= window.innerHeight - 12 ? anchor.bottom + 6 : Math.max(12, anchor.top - height - 6)}px`;
  }

  function closeDownloadOnBackdrop(event: MouseEvent): void {
    const panel = options.downloadDialog.value;
    if (!panel || event.target !== panel || options.preparingDownload.value) return;
    const rect = panel.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      panel.close();
    }
  }

  function openDownload(preserveError = false): void {
    options.closeActionMenus();
    if (!options.parsedDocument.value || (!options.originalDownloadSource.value && (options.isQueueBusy() || !options.hasTranslation.value))) return;
    if (options.downloadOpen.value) return;
    if (!options.preparingDownload.value) {
      options.downloadMode.value = options.outputMode.value;
      options.downloadPdfPresentation.value = options.downloadPdfPresentationOverride.value ?? options.pdfPresentation.value;
      options.pendingDownloadMode.value = null;
      options.partialExportAcknowledged.value = false;
      if (!preserveError) options.downloadError.value = '';
      options.downloadProgress.value = '';
      options.downloadPdfProgress.value = null;
    }
    options.originalDownloadError.value = '';
    options.downloadOpen.value = true;
    options.downloadDialog.value?.showModal();
    void nextTick(positionDownloadPanel);
  }

  async function directDownload(mode: DocumentRenderMode): Promise<void> {
    options.closeActionMenus();
    if (!options.hasTranslation.value || options.isQueueBusy() || options.preparingDownload.value) return;
    if (options.isPdfDocument.value && !options.downloadPdfExportOptions.value.valid) {
      openDownload();
      return;
    }
    options.outputMode.value = mode;
    options.downloadMode.value = mode;
    options.downloadError.value = '';
    options.downloadProgress.value = '';
    options.downloadPdfProgress.value = null;
    options.partialExportAcknowledged.value = true;
    await options.executeSingleExport();
  }

  async function requestDownload(mode: DocumentRenderMode): Promise<void> {
    if (!options.hasTranslation.value || options.isQueueBusy()) return;
    options.outputMode.value = mode;
    if (!options.translationComplete.value) {
      options.pendingDownloadMode.value = mode;
      await nextTick();
      options.downloadDialog.value?.querySelector?.<HTMLButtonElement>('.download-confirmation .ghost-button')?.focus();
      return;
    }
    await options.executeSingleExport();
  }

  function backToDownloadChoices(): void {
    options.pendingDownloadMode.value = null;
    void nextTick(() => options.downloadDialog.value?.querySelector?.<HTMLInputElement>('input[name="document-download-version"]:checked')?.focus());
  }

  async function confirmPartialDownload(): Promise<void> {
    if (!options.pendingDownloadMode.value || options.isQueueBusy()) return;
    options.outputMode.value = options.pendingDownloadMode.value;
    options.partialExportAcknowledged.value = true;
    await options.executeSingleExport();
  }

  function downloadOriginalDocument(): void {
    const source = options.originalDownloadSource.value;
    if (!source) return;
    options.originalDownloadError.value = '';
    try {
      const blob = 'bytes' in source ? new Blob([asArrayBufferBytes(source.bytes)], {type: source.mimeType}) : source.blob;
      options.saveDownloadBlob(blob, source.fileName);
      if (!options.preparingDownload.value) options.downloadDialog.value?.close();
    } catch (error) {
      options.originalDownloadError.value = error instanceof Error ? error.message : String(error);
    }
  }

  function exportBilingualArchiveSnapshot(): void {
    const task = options.activeTask.value;
    if (options.isDisposed() || !task?.document || options.isQueueBusy()) return;
    options.originalDownloadError.value = '';
    try {
      const result = exportDocumentBilingualArchive({
        document: task.document,
        translations: options.translatedSegments.value,
        sourceLanguage: options.config.from || 'auto',
        targetLanguage: options.config.to || 'zh-CN',
        generatorVersion: browser?.runtime?.getManifest?.()?.version || '0.0.44',
        sourceUrl: task.sourceUrl,
        defaultView: options.effectivePreviewMode.value === 'source'
          ? 'source'
          : options.effectivePreviewMode.value === 'translated'
            ? 'translated'
            : 'bilingual',
        annotations: task.pdfAnnotations ?? [],
        labels: {
          bilingual: options.t('bilingualArchive.viewMode.bilingual'),
          source: options.t('bilingualArchive.viewMode.source'),
          translated: options.t('bilingualArchive.viewMode.translated'),
          appendixTitle: options.t('bilingualArchive.appendixTitle'),
          sourceLink: options.t('bilingualArchive.sourceLink'),
        },
      });
      const blob = new Blob([asArrayBufferBytes(result.bytes)], {type: 'text/html;charset=utf-8'});
      options.saveDownloadBlob(blob, result.fileName);
      options.downloadNotice.value = options.t('bilingualArchive.exportSuccess', {fileName: result.fileName});
      if (!options.preparingDownload.value) options.downloadDialog.value?.close();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      options.originalDownloadError.value = options.t('bilingualArchive.exportError', {reason});
    }
  }

  return {
    positionDownloadPanel,
    closeDownloadOnBackdrop,
    openDownload,
    directDownload,
    requestDownload,
    backToDownloadChoices,
    confirmPartialDownload,
    downloadOriginalDocument,
    exportBilingualArchiveSnapshot,
  };
}
