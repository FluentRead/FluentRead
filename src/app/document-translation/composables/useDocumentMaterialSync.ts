/**
 * @file src/app/document-translation/composables/useDocumentMaterialSync.ts
 * 文件职责：管理文档工作台与学习材料中心之间的位置保存、精确/粗略断点恢复、PDF 划选引用捕获与高亮/下划线透传。
 * 主要内容：导出 useDocumentMaterialSync composable，封装防抖位置捕获、用户阅读意图中断自动定位、材料指纹一致性校验及生命周期定时器清理。
 * 模块边界：通过回调与 refs 与 DocumentApp 协作，不直接持有文档队列或翻译任务，也不在隐私模式下读写学习材料。
 */
import {nextTick, ref, watch, type Ref} from 'vue';
import {
  materialCapture,
  materialGeneration,
  materialGet,
  type DocumentQueueItem,
  type MaterialRecord,
  type MaterialSelection,
  type ParsedDocument,
} from '../workspaceApi';
import {captureDocumentMaterialLocator, resolveMaterialDocumentResume} from '../materialResume';

export interface MaterialPdfReaderHandle {
  resumePage(page: number): Promise<void>;
  resumeLocation(segmentIndex: number): Promise<boolean>;
  cancelMaterialResume(): void;
  resolveMaterialSelection(range: Range): number | undefined;
  captureMaterialLocation(): number | undefined;
  markSelection(range: Range, kind: 'highlight' | 'underline'): boolean;
}

export interface UseDocumentMaterialSyncOptions {
  readerPageSize: number;
  materialPrivate: boolean;
  isDisposed: () => boolean;
  isExtensionEnabled: () => boolean;
  activeDocumentId: Ref<number | null>;
  activeTask: Ref<DocumentQueueItem | null>;
  parsedDocument: Ref<ParsedDocument | null>;
  isPdfDocument: Ref<boolean>;
  isDocxDocument: Ref<boolean>;
  isXlsxDocument: Ref<boolean>;
  isEpubDocument: Ref<boolean>;
  pdfPage: Ref<number>;
  readerPage: Ref<number>;
  readerPageCount: Ref<number>;
  epubChapterIndex: Ref<number>;
  epubChaptersLength: () => number;
  docxPartIndex: Ref<number>;
  docxPartsLength: () => number;
  xlsxSheetIndex: Ref<number>;
  xlsxSheetsLength: () => number;
  getCurrentSegmentIndex: () => number | undefined;
  downloadNotice: Ref<string>;
  importError: Ref<string>;
  restoring: Ref<boolean>;
  historyLoadChecked: (fingerprint: string) => Promise<{status: string; record?: {id: string} | null}>;
  openHistory: (entry: {id: string}) => Promise<void>;
  focusNativeReader: (event: PointerEvent) => void;
  historyOpenUnavailableText: () => string;
}

export function useDocumentMaterialSync(options: UseDocumentMaterialSyncOptions) {
  const materialSaving = ref(false);
  const documentMaterialId = ref('');
  const materialPdfReader = ref<MaterialPdfReaderHandle | null>(null);
  let pendingMaterialResume: MaterialRecord | undefined;
  let materialPositionTimer: ReturnType<typeof setTimeout> | undefined;
  let materialEpoch = 0;
  let materialResumeRevision = 0;
  let materialPositionCaptureAllowed = false;
  let interruptMaterialResume: (() => void) | undefined;
  let activeResumeKey = '';

  function markMaterialReadingIntent(event: Event): void {
    if (!event.isTrusted) return;
    interruptMaterialResume?.();
    if (documentMaterialId.value && !pendingMaterialResume) materialPositionCaptureAllowed = true;
  }

  function materialReadingPointerDown(event: PointerEvent): void {
    options.focusNativeReader(event);
    markMaterialReadingIntent(event);
  }

  function captureDocumentMaterialSelection(range: Range, quote: string): MaterialSelection | undefined {
    const item = options.activeTask.value;
    const doc = options.parsedDocument.value;
    const reader = materialPdfReader.value;
    if (
      options.isDisposed()
      || !options.isExtensionEnabled()
      || options.materialPrivate
      || !item?.historyId
      || item.historyReadUnavailable
      || item.historyConflict
      || !doc
      || doc.binary?.kind !== 'pdf'
      || typeof reader?.resolveMaterialSelection !== 'function'
    ) return;
    const index = reader.resolveMaterialSelection(range);
    const locator = index === undefined
      ? undefined
      : captureDocumentMaterialLocator(item.historyId, doc, index, options.readerPageSize);
    if (!locator?.documentReference) return;
    return {
      source: {
        kind: 'document',
        fingerprint: item.historyId,
        title: doc.fileName,
        ...(item.sourceUrl ? {url: item.sourceUrl} : {}),
      },
      locator: {...locator, quote: quote.slice(0, 6000)},
    };
  }

  function markDocumentSelection(range: Range, kind: 'highlight' | 'underline'): boolean {
    return !options.isDisposed()
      && options.isExtensionEnabled()
      && options.isPdfDocument.value
      && materialPdfReader.value?.markSelection(range, kind)
      || false;
  }

  function documentMaterialSelection(): MaterialSelection | undefined {
    const item = options.activeTask.value;
    const doc = options.parsedDocument.value;
    if (!item?.historyId || item.historyReadUnavailable || item.historyConflict || !doc) return;
    const index = options.isPdfDocument.value
      ? materialPdfReader.value?.captureMaterialLocation?.()
      : options.getCurrentSegmentIndex();
    if (options.isPdfDocument.value && index === undefined) return;
    const exact = index === undefined
      ? undefined
      : captureDocumentMaterialLocator(item.historyId, doc, index, options.readerPageSize);
    if (options.isPdfDocument.value && !exact?.documentReference) return;
    return {
      source: {
        kind: 'document',
        fingerprint: item.historyId,
        title: doc.fileName,
        ...(item.sourceUrl ? {url: item.sourceUrl} : {}),
      },
      locator: exact ?? {
        kind: 'document',
        fingerprint: item.historyId,
        page: options.readerPage.value,
        ...(options.isEpubDocument.value
          ? {section: `epub:${options.epubChapterIndex.value}`}
          : options.isDocxDocument.value
            ? {section: `docx:${options.docxPartIndex.value}`}
            : options.isXlsxDocument.value
              ? {section: `xlsx:${options.xlsxSheetIndex.value}`}
              : {}),
      },
    };
  }

  async function saveDocumentMaterial(): Promise<void> {
    if (!options.isExtensionEnabled() || options.materialPrivate || materialSaving.value) return;
    if (options.activeTask.value?.historyReadUnavailable || options.activeTask.value?.historyConflict) {
      options.downloadNotice.value = options.historyOpenUnavailableText();
      return;
    }
    const selection = documentMaterialSelection();
    if (!selection) {
      options.downloadNotice.value = '当前段落尚未显示，请等待页面加载或滚动到文字后重试；原阅读位置已保留。';
      return;
    }
    const owner = materialEpoch;
    const capturedAt = Date.now();
    materialSaving.value = true;
    try {
      const generation = await materialGeneration();
      if (options.isDisposed() || owner !== materialEpoch || !options.isExtensionEnabled()) return;
      const record = await materialCapture({...selection, generation, capturedAt});
      if (!options.isDisposed() && owner === materialEpoch) {
        pendingMaterialResume = undefined;
        materialPositionCaptureAllowed = true;
        documentMaterialId.value = record.id;
        options.downloadNotice.value = '已保存本机学习位置，可从学习中心继续阅读。';
      }
    } catch (error) {
      if (owner === materialEpoch) {
        options.downloadNotice.value = error instanceof Error ? error.message : '学习材料保存失败，请重试。';
      }
    } finally {
      if (owner === materialEpoch) materialSaving.value = false;
    }
  }

  async function applyMaterialResume(): Promise<void> {
    const record = pendingMaterialResume;
    const item = options.activeTask.value;
    const doc = options.parsedDocument.value;
    if (!record || !item?.historyId || !doc || options.isDisposed()) return;
    const resumeKey = `${materialEpoch}:${record.id}:${item.historyId}`;
    if (activeResumeKey === resumeKey) return;
    if (item.historyId !== record.source.fingerprint) {
      options.importError.value = '所选文件与材料内容指纹不一致。请选择原文件；同名文件不会覆盖原材料。';
      return;
    }
    activeResumeKey = resumeKey;
    const request = ++materialResumeRevision;
    const owner = materialEpoch;
    const locator = record.locator;
    materialPositionCaptureAllowed = false;
    try {
      const position = resolveMaterialDocumentResume(locator, item.historyId, doc, options.readerPageSize);
      if (position.status === 'unresolved' || position.status === 'unlocated') {
        documentMaterialId.value = record.id;
        options.downloadNotice.value = position.status === 'unresolved'
          ? '原文位置已变化或无法唯一匹配，已保留原定位。请找到原文后点击「更新学习位置」。'
          : '旧材料未保存可用的阅读位置。请找到原文后点击「更新学习位置」。';
        return;
      }
      const section = position.section;
      const page = position.page;
      if (section?.startsWith('epub:') || (section && /^\d+$/u.test(section))) {
        options.epubChapterIndex.value = Math.min(
          Math.max(0, Number(section.replace(/^epub:/u, '')) || 0),
          Math.max(0, options.epubChaptersLength() - 1),
        );
      }
      if (section?.startsWith('docx:')) {
        options.docxPartIndex.value = Math.min(
          Math.max(0, Number(section.slice(5)) || 0),
          Math.max(0, options.docxPartsLength() - 1),
        );
      }
      if (section?.startsWith('xlsx:')) {
        options.xlsxSheetIndex.value = Math.min(
          Math.max(0, Number(section.slice(5)) || 0),
          Math.max(0, options.xlsxSheetsLength() - 1),
        );
      }
      await nextTick();
      if (options.isDisposed() || request !== materialResumeRevision || owner !== materialEpoch || doc !== options.parsedDocument.value || pendingMaterialResume !== record) return;
      const pdfReader = materialPdfReader.value;
      if (
        doc.binary?.kind === 'pdf'
        && (typeof pdfReader?.resumePage !== 'function'
          || (position.status === 'exact' && (typeof pdfReader?.resumeLocation !== 'function' || typeof pdfReader?.cancelMaterialResume !== 'function')))
      ) return;
      documentMaterialId.value = record.id;
      options.downloadNotice.value = position.status === 'coarse' ? '已恢复保存的页码或章节，请核对原文；开始阅读后记录新的位置。' : '';
      options.readerPage.value = Math.max(1, Math.min(page, options.readerPageCount.value));
      await nextTick();
      if (options.isDisposed() || request !== materialResumeRevision || owner !== materialEpoch || doc !== options.parsedDocument.value || pendingMaterialResume !== record) return;
      if (doc.binary?.kind === 'pdf') {
        let restored: boolean;
        if (position.status === 'exact') {
          const interrupt = () => {
            if (options.isDisposed() || request !== materialResumeRevision || owner !== materialEpoch || doc !== options.parsedDocument.value || pendingMaterialResume !== record) return;
            materialResumeRevision += 1;
            interruptMaterialResume = undefined;
            pdfReader!.cancelMaterialResume();
            pendingMaterialResume = undefined;
            options.downloadNotice.value = '已停止自动定位，继续记录当前阅读位置。';
          };
          interruptMaterialResume = interrupt;
          try { restored = await pdfReader!.resumeLocation(position.segmentIndex); }
          finally { if (interruptMaterialResume === interrupt) interruptMaterialResume = undefined; }
        } else {
          await pdfReader!.resumePage(page);
          restored = true;
        }
        if (options.isDisposed() || request !== materialResumeRevision || owner !== materialEpoch || doc !== options.parsedDocument.value || pendingMaterialResume !== record) return;
        if (!restored) {
          options.downloadNotice.value = '原段落布局尚未就绪，已保留阅读位置。请重新打开这份材料重试。';
          return;
        }
      }
      pendingMaterialResume = undefined;
    } finally {
      if (activeResumeKey === resumeKey) activeResumeKey = '';
    }
  }

  async function restoreMaterialDocument(id: string): Promise<void> {
    const owner = materialEpoch;
    try {
      const record = await materialGet(id);
      if (options.isDisposed() || owner !== materialEpoch) return;
      if (!record || record.kind !== 'document' || !record.source.fingerprint) {
        throw new Error('材料已移除或文档来源不完整，请从学习工作区检查。');
      }
      pendingMaterialResume = record;
      const loaded = await options.historyLoadChecked(record.source.fingerprint);
      if (options.isDisposed() || owner !== materialEpoch) return;
      if (loaded.status === 'unavailable') {
        options.importError.value = options.historyOpenUnavailableText();
        return;
      }
      const existing = loaded.record;
      if (!existing) {
        options.importError.value = '本机文件记录已移除。请选择原文件，FluentRead 会按内容指纹找回阅读位置与学习记录。';
        return;
      }
      await options.openHistory(existing);
      if (options.isDisposed() || owner !== materialEpoch) return;
      await applyMaterialResume();
    } catch (error) {
      if (!options.isDisposed() && owner === materialEpoch) {
        options.importError.value = error instanceof Error ? error.message : '恢复材料失败，请重新打开或选择原文件。';
      }
    } finally {
      if (!options.isDisposed() && (owner === materialEpoch || pendingMaterialResume?.id === id || documentMaterialId.value === id)) {
        options.restoring.value = false;
      }
    }
  }

  function queueMaterialPositionCapture(): void {
    clearTimeout(materialPositionTimer);
    const allowed = () => !options.isDisposed()
      && options.isExtensionEnabled()
      && Boolean(documentMaterialId.value)
      && materialPositionCaptureAllowed
      && !options.materialPrivate
      && !pendingMaterialResume;
    if (!allowed()) return;
    const owner = materialEpoch;
    const timer = setTimeout(async () => {
      try {
        if (owner !== materialEpoch || materialPositionTimer !== timer || !allowed()) return;
        const selection = documentMaterialSelection();
        if (!selection) return;
        const generation = await materialGeneration();
        if (owner !== materialEpoch || materialPositionTimer !== timer || !allowed()) return;
        await materialCapture({...selection, positionOnly: true, generation, capturedAt: Date.now()});
      } catch { /* 已移除、归档、未布局或隐私禁用时保留原定位。 */ }
    }, 1000);
    materialPositionTimer = timer;
  }

  watch(options.activeDocumentId, () => {
    materialEpoch++;
    materialResumeRevision++;
    activeResumeKey = '';
    materialPositionCaptureAllowed = false;
    clearTimeout(materialPositionTimer);
    documentMaterialId.value = '';
    materialSaving.value = false;
    if (pendingMaterialResume) void nextTick(applyMaterialResume);
  });

  watch(materialPdfReader, reader => {
    if (typeof reader?.resumePage === 'function' && pendingMaterialResume) {
      void applyMaterialResume();
    }
  }, {flush: 'post'});

  watch([options.pdfPage, options.readerPage, options.epubChapterIndex, options.docxPartIndex, options.xlsxSheetIndex], queueMaterialPositionCapture);

  function dispose(): void {
    materialEpoch++;
    activeResumeKey = '';
    clearTimeout(materialPositionTimer);
  }

  return {
    materialSaving,
    documentMaterialId,
    materialPdfReader,
    markMaterialReadingIntent,
    materialReadingPointerDown,
    captureDocumentMaterialSelection,
    documentMaterialSelection,
    markDocumentSelection,
    saveDocumentMaterial,
    applyMaterialResume,
    restoreMaterialDocument,
    queueMaterialPositionCapture,
    dispose,
  };
}
