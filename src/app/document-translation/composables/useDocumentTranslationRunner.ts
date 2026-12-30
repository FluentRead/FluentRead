/**
 * @file src/app/document-translation/composables/useDocumentTranslationRunner.ts
 * 文件职责：编排单份文档的完整翻译执行链路，涵盖扫描版/混合版 PDF OCR 流式识别、分段批量翻译、退避重试状态反馈、术语局部重译与内嵌插图自动翻译。
 * 主要内容：导出 executeDocumentTranslation 函数，接收显式运行上下文，确保所有异步检查点严格校验请求代次、文档身份与中止信号。
 * 模块边界：不持有 Vue ref 实例或全局单例，所有状态写入均经 ctx 回调完成，方便隔离单测与错误恢复。
 */
import {markRaw, toRaw, type Ref} from 'vue';
import {
  buildGlossaryRevision,
  collectPdfFigureImageTargets,
  countCompletedTranslations,
  createDocumentMaterialId,
  pdfPagesNeedingOcr,
  pdfPagesWithOcrRegions,
  recognizeHybridPdfRegions,
  remapPdfTranslationState,
  resolvePdfTranslationScope,
  translateDocumentSegments,
  TranslationRequestError,
  type Config,
  type DocumentQueueItem,
  type ParsedDocument,
  type PdfFigureImageTarget,
  type PdfFigureProgress,
  type PdfTranslatedFigureImage,
  type PdfTranslationScopeMode,
} from '../workspaceApi';
import type {GlossaryRetranslation} from './useDocumentGlossaryReview';
import type {RawRequestEvidence} from '../model/documentRequestEvidence';

export interface RecognitionStreamHooks {
  priorityPage?: () => number | undefined;
  onPageRecognized?: (event: {
    pageNumber: number;
    document: ParsedDocument;
    newSegmentIds: number[];
    completedPages: number;
    totalPages: number;
    failedPageError?: string;
  }) => void;
}

export interface DocumentTranslationRunnerContext {
  config: Config;
  isDisposed: () => boolean;
  isHydrated: () => boolean;
  isPreparingDownload: () => boolean;
  hasCredentialWarning: () => boolean;
  isPdfDocument: () => boolean;
  needsOcr: () => boolean;
  settingsChanged: () => boolean;
  pdfPageCount: () => number;
  pdfTranslationScope: () => {
    restricted: boolean;
    valid: boolean;
    segmentIds?: ReadonlySet<number>;
    pageIndexes: readonly number[];
    pageNumbers: readonly number[];
    pendingOcrPageIndexes: readonly number[];
  };
  pdfScopeMode: Ref<PdfTranslationScopeMode>;
  pdfScopeRangeInput: Ref<string>;
  pdfPage: Ref<number>;
  parsedDocument: Ref<ParsedDocument | null>;
  activeDocumentId: Ref<number | null>;
  activeTask: Ref<DocumentQueueItem | null>;
  activeSegments: () => ReadonlyArray<ParsedDocument['segments'][number]>;
  columnScope: () => ReadonlySet<number> | undefined;
  translatedSegments: Ref<string[]>;
  settledTranslations: Ref<string[]>;
  confirmedTranslationIds: Ref<number[]>;
  pdfFigureImages: Ref<Record<string, PdfTranslatedFigureImage>>;
  pdfFigureProgress: Ref<PdfFigureProgress | null>;
  taskFingerprint: Ref<string>;
  currentFingerprint: () => string;
  bypassCache: Ref<boolean>;
  pdfOutlineRevision: Ref<number>;
  editRevision: Ref<number>;
  glossaryRetranslation: Ref<GlossaryRetranslation | null>;
  rawRequestEvidence: Ref<RawRequestEvidence | null>;
  documentSupportsGlossary: () => boolean;
  effectiveDocumentService: () => string;
  documentUsesModel: () => boolean;
  documentModelValue: () => string;
  documentBatchTranslation: () => boolean;
  documentAIContextEnabled: () => boolean;
  completedSegments: () => number;
  liveCompletedSegments: Ref<number>;
  translating: Ref<boolean>;
  runState: Ref<string>;
  errorMessage: Ref<string>;
  retryWaiting: Ref<number>;
  retryNotice: Ref<string>;
  recognitionProgress: Ref<string>;
  documentRetryBackoff: Parameters<typeof translateDocumentSegments>[1]['retryBackoff'];
  glossarySavedMessage: () => string;
  getTranslationRequestId: () => number;
  nextTranslationRequestId: () => number;
  setAbortController: (controller: AbortController | null) => void;
  getAbortController: () => AbortController | null;
  setActiveGlossaryRetranslation: (task: GlossaryRetranslation | null) => void;
  setActiveRecognitionStreamHooks: (hooks: RecognitionStreamHooks | null) => void;
  recognizePdf: (document: ParsedDocument, options: Record<string, unknown>) => Promise<ParsedDocument | null>;
  pdfFigureTranslateAll: (document: ParsedDocument, options: Record<string, unknown>) => Promise<unknown>;
  createPdfFigureTextTranslator: (
    document: ParsedDocument,
    settings: {
      serviceOverride: string;
      modelOverride?: string;
      sourceLanguage: string;
      targetLanguage: string;
      batchTranslation: boolean;
      useCache?: boolean;
    },
    glossaryIds: string[] | null,
    glossaryRevision: string,
  ) => (texts: readonly string[], signal?: AbortSignal, figureContext?: string) => Promise<readonly string[]>;
  commitPdfFigureResult: (document: ParsedDocument, figure: PdfTranslatedFigureImage) => void;
  setPdfFigurePending: (key: string, pending: boolean) => void;
  setPdfFigureError: (key: string, message?: string) => void;
  clearPdfFigureUiState: () => void;
  setGlossaryNotice: (message: string) => void;
  flushTranslationBatch: () => void;
  enqueueTranslationSegment: (id: number, translation: string, requestId: number) => void;
  scheduleHistorySave: () => void;
  persistHistory: () => void;
  clearTaskbarToast: () => void;
  pauseTranslation: () => void;
  showError: (message: string) => void;
  prioritizeReadingPosition: <T extends {id: number}>(pending: readonly T[]) => T[];
  readingPriorityKey: () => unknown;
  wsText: (key: string, values?: Record<string, string | number>) => string;
  t: (key: string, params?: Record<string, string | number>) => string;
  translateLegacy: (text: string) => string;
}

function isOcrRegionCoveredByRect(
  region: {x: number; y: number; width: number; height: number},
  rect: {x: number; y: number; width: number; height: number},
): boolean {
  if (!(region.width > 0) || !(region.height > 0) || !(rect.width > 0) || !(rect.height > 0)) return false;
  const ox = Math.min(region.x + region.width, rect.x + rect.width) - Math.max(region.x, rect.x);
  const oy = Math.min(region.y + region.height, rect.y + rect.height) - Math.max(region.y, rect.y);
  return ox >= region.width * 0.7 && oy >= region.height * 0.7;
}

export async function executeDocumentTranslation(
  ctx: DocumentTranslationRunnerContext,
  restart = false,
  glossaryTask?: GlossaryRetranslation,
): Promise<void> {
  let document = ctx.parsedDocument.value;
  if (!glossaryTask && ctx.isPdfDocument() && ctx.pdfScopeMode.value === 'range' && !ctx.pdfTranslationScope().valid) {
    ctx.showError(ctx.wsText('pdf.scope.rangeInvalid', {max: ctx.pdfPageCount()}));
    return;
  }
  const activePdfScope = !glossaryTask && ctx.isPdfDocument() && ctx.pdfTranslationScope().restricted
    ? ctx.pdfTranslationScope()
    : null;
  const scanned = !glossaryTask && (activePdfScope ? activePdfScope.pendingOcrPageIndexes.length > 0 : ctx.needsOcr());
  if (
    !ctx.config.on
    || !document
    || !(ctx.activeSegments().length || scanned)
    || ctx.translating.value
    || !ctx.isHydrated()
    || ctx.isPreparingDownload()
    || ctx.hasCredentialWarning()
  ) return;
  let segmentIds: ReadonlySet<number> | undefined = ctx.columnScope() ?? activePdfScope?.segmentIds;
  const retranslateIds = glossaryTask
    ? new Set([...glossaryTask.pending].filter(id => !segmentIds || segmentIds.has(id)))
    : undefined;
  if (retranslateIds?.size === 0) return;
  if (restart) {
    const initialScope = segmentIds;
    if (initialScope && !ctx.settingsChanged()) {
      ctx.translatedSegments.value = ctx.translatedSegments.value.map((text, id) => initialScope.has(id) ? '' : text);
      ctx.confirmedTranslationIds.value = ctx.confirmedTranslationIds.value.filter(id => !initialScope.has(id));
      if (activePdfScope && Object.keys(ctx.pdfFigureImages.value).length > 0) {
        const scopedPages = new Set(activePdfScope.pageNumbers);
        const keptFigures: Record<string, PdfTranslatedFigureImage> = {};
        let clearedFigure = false;
        for (const [key, figure] of Object.entries(ctx.pdfFigureImages.value)) {
          if (scopedPages.has(figure.pageNumber)) {
            clearedFigure = true;
            ctx.setPdfFigureError(key);
          } else {
            keptFigures[key] = figure;
          }
        }
        if (clearedFigure) ctx.pdfFigureImages.value = keptFigures;
      }
    } else {
      ctx.translatedSegments.value = [];
      ctx.confirmedTranslationIds.value = [];
      if (ctx.activeTask.value) ctx.activeTask.value.translatedAt = undefined;
      ctx.pdfFigureImages.value = {};
      ctx.clearPdfFigureUiState();
    }
    ctx.settledTranslations.value = [...ctx.translatedSegments.value];
    ctx.bypassCache.value = true;
    ctx.pdfOutlineRevision.value += 1;
    ctx.editRevision.value += 1;
    ctx.scheduleHistorySave();
  }
  if (!glossaryTask) {
    if (ctx.glossaryRetranslation.value?.document === document) ctx.glossaryRetranslation.value = null;
    ctx.taskFingerprint.value = ctx.currentFingerprint();
  }
  ctx.setActiveGlossaryRetranslation(glossaryTask ?? null);
  const glossaryIds = ctx.config.documentGlossaryIds === null ? null : [...ctx.config.documentGlossaryIds];
  const glossaryRevision = buildGlossaryRevision(ctx.config.glossaryLibraries, ctx.config.glossaryEnabled);
  const glossaryEnabled = ctx.config.glossaryEnabled;
  const glossarySupported = ctx.documentSupportsGlossary();
  const glossaryLibraries = toRaw(ctx.config.glossaryLibraries).map(library => ({
    ...library,
    domains: [...library.domains],
    entries: library.entries.map(entry => ({...entry})),
  }));
  ctx.rawRequestEvidence.value = null;
  const settings = {
    serviceOverride: ctx.effectiveDocumentService(),
    ...(ctx.bypassCache.value || glossaryTask ? {useCache: false} : {}),
    modelOverride: ctx.documentUsesModel() ? ctx.documentModelValue() : undefined,
    sourceLanguage: ctx.config.from,
    targetLanguage: ctx.config.to,
    batchTranslation: ctx.documentBatchTranslation(),
    materialId: ctx.activeTask.value?.historyId || `document:${ctx.activeDocumentId.value}`,
    enableAIContext: ctx.documentAIContextEnabled(),
  };
  ctx.runState.value = 'ready';
  ctx.liveCompletedSegments.value = ctx.completedSegments();
  ctx.translating.value = true;
  ctx.errorMessage.value = '';
  ctx.clearTaskbarToast();
  ctx.retryWaiting.value = 0;
  const controller = new AbortController();
  const requestId = ctx.nextTranslationRequestId();
  const activeFigurePendingKeys = new Set<string>();
  ctx.setAbortController(controller);
  let ocrIncompleteCount = 0;
  try {
    const commitRecognition = (recognized: ParsedDocument) => {
      if (recognized === document) return;
      ctx.flushTranslationBatch();
      const retained = remapPdfTranslationState(document!, recognized, ctx.translatedSegments.value, ctx.confirmedTranslationIds.value);
      document = markRaw(recognized);
      ctx.parsedDocument.value = document;
      ctx.translatedSegments.value = retained.translations;
      ctx.settledTranslations.value = [...retained.translations];
      ctx.confirmedTranslationIds.value = retained.confirmedTranslationIds;
      ctx.liveCompletedSegments.value = countCompletedTranslations(retained.translations);
      ctx.editRevision.value += 1;
      ctx.scheduleHistorySave();
    };
    let streamingTranslationQueue = Promise.resolve();
    const enqueueStreamedPageTranslation = (event: {
      pageNumber: number;
      document: ParsedDocument;
      newSegmentIds: number[];
      completedPages: number;
      totalPages: number;
    }) => {
      if (requestId !== ctx.getTranslationRequestId() || controller.signal.aborted) return;
      commitRecognition(event.document);
      if (!event.newSegmentIds.length) return;
      const scopedIds = activePdfScope
        ? resolvePdfTranslationScope(document!, ctx.pdfScopeMode.value, ctx.pdfPage.value, ctx.pdfScopeRangeInput.value).segmentIds
        : undefined;
      const targetIds = event.newSegmentIds.filter(id => (!scopedIds || scopedIds.has(id)) && !ctx.translatedSegments.value[id]?.trim());
      if (!targetIds.length) return;
      const pageSegmentSet = new Set(targetIds);
      const snapshotDoc = document!;
      streamingTranslationQueue = streamingTranslationQueue.then(async () => {
        if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== snapshotDoc || controller.signal.aborted) return;
        await translateDocumentSegments(snapshotDoc.segments, {
          fileName: snapshotDoc.fileName,
          ...settings,
          glossaryIds,
          glossaryRevision,
          initialTranslations: [...ctx.translatedSegments.value],
          segmentIds: pageSegmentSet,
          confirmedTranslationIds: [...ctx.confirmedTranslationIds.value],
          signal: controller.signal,
          retryBackoff: ctx.documentRetryBackoff,
          onFailure: ({reason}) => {
            if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== snapshotDoc || controller.signal.aborted) return;
            ctx.runState.value = 'failed';
            ctx.showError(reason);
          },
          onSegment: ({id, translation}) => {
            if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== snapshotDoc || controller.signal.aborted) return;
            if (!ctx.retryWaiting.value) ctx.retryNotice.value = '';
            ctx.enqueueTranslationSegment(id, translation, requestId);
          },
        });
        ctx.flushTranslationBatch();
      }).catch(() => { /* 单页流式翻译失败由最终翻译阶段或 onFailure 统一兜底 */ });
    };

    const rawHybridRegionPages = !glossaryTask && ctx.isPdfDocument()
      ? pdfPagesWithOcrRegions(document).filter(index => {
        if (activePdfScope && !activePdfScope.pageIndexes.includes(index)) return false;
        const page = document?.binary?.kind === 'pdf' ? document.binary.pages[index] : undefined;
        return Boolean(page && !page.ocrRecognized);
      })
      : [];
    let hybridDoc = document;
    const hybridRegionPages: number[] = [];
    if (rawHybridRegionPages.length && ctx.config.documentTranslateImages && document.binary?.kind === 'pdf') {
      const pdfBinary = document.binary;
      const figureTargetsByPage = new Map<number, Array<{x: number; y: number; width: number; height: number}>>();
      for (const target of collectPdfFigureImageTargets(document)) {
        const list = figureTargetsByPage.get(target.pageNumber);
        if (list) list.push(target.rect);
        else figureTargetsByPage.set(target.pageNumber, [target.rect]);
      }
      let patchedPages: typeof pdfBinary.pages | undefined;
      for (const index of rawHybridRegionPages) {
        const page = pdfBinary.pages[index];
        const targetRects = figureTargetsByPage.get(page.pageNumber);
        if (!targetRects?.length || !page.ocrRegions?.length) {
          hybridRegionPages.push(index);
          continue;
        }
        const uncovered = page.ocrRegions.filter(region => !targetRects.some(rect => isOcrRegionCoveredByRect(region, rect)));
        if (!uncovered.length) continue;
        hybridRegionPages.push(index);
        if (uncovered.length < page.ocrRegions.length) {
          patchedPages ??= [...pdfBinary.pages];
          patchedPages[index] = {...page, ocrRegions: uncovered};
        }
      }
      if (patchedPages) {
        hybridDoc = {...document, binary: {...pdfBinary, pages: patchedPages}};
      }
    } else {
      hybridRegionPages.push(...rawHybridRegionPages);
    }

    if (scanned) {
      ctx.setActiveRecognitionStreamHooks({
        priorityPage: () => ctx.pdfPage.value,
        onPageRecognized: enqueueStreamedPageTranslation,
      });
      let recognized: ParsedDocument | null = null;
      try {
        recognized = await ctx.recognizePdf(document, {
          sourceLanguage: settings.sourceLanguage,
          signal: controller.signal,
          startPage: ctx.pdfPage.value - 1,
          ...(activePdfScope ? {pageIndexes: [...activePdfScope.pendingOcrPageIndexes]} : {}),
          isCurrent: () => requestId === ctx.getTranslationRequestId() && ctx.parsedDocument.value === document,
          onCheckpoint: commitRecognition,
        });
      } finally {
        ctx.setActiveRecognitionStreamHooks(null);
      }
      if (!recognized) return;
      ctx.recognitionProgress.value = '';
      commitRecognition(recognized);
      await streamingTranslationQueue;
      if (activePdfScope) {
        segmentIds = resolvePdfTranslationScope(document, ctx.pdfScopeMode.value, ctx.pdfPage.value, ctx.pdfScopeRangeInput.value).segmentIds;
      }
      if (!document.segments.length) {
        throw new Error(ctx.t('document.pdfReading.ocrEmpty'));
      }
      const remainingOcrPages = activePdfScope
        ? pdfPagesNeedingOcr(document).filter(index => activePdfScope.pageIndexes.includes(index))
        : pdfPagesNeedingOcr(document);
      if (remainingOcrPages.length) {
        ocrIncompleteCount = remainingOcrPages.length;
        ctx.showError(ctx.t('document.pdfReading.ocrIncomplete', {count: remainingOcrPages.length}));
      }
    } else if (hybridRegionPages.length) {
      const hybridRecognized = await recognizeHybridPdfRegions(hybridDoc, settings.sourceLanguage, {
        signal: controller.signal,
        startPage: ctx.pdfPage.value - 1,
        pageIndexes: hybridRegionPages,
        priorityPage: () => ctx.pdfPage.value,
        continueOnError: true,
        onProgress: progress => {
          if (requestId === ctx.getTranslationRequestId() && !controller.signal.aborted) {
            ctx.recognitionProgress.value = ctx.t('document.pdfReading.recognizing', progress);
          }
        },
        onCheckpoint: checkpoint => {
          if (requestId === ctx.getTranslationRequestId() && !controller.signal.aborted) commitRecognition(checkpoint);
        },
        onPageRecognized: enqueueStreamedPageTranslation,
      });
      if (requestId !== ctx.getTranslationRequestId() || controller.signal.aborted) return;
      ctx.recognitionProgress.value = '';
      if (hybridRecognized !== hybridDoc) commitRecognition(hybridRecognized);
      await streamingTranslationQueue;
      if (activePdfScope) {
        segmentIds = resolvePdfTranslationScope(document, ctx.pdfScopeMode.value, ctx.pdfPage.value, ctx.pdfScopeRangeInput.value).segmentIds;
      }
    }
    const current = document;
    const shouldTranslateFigures = !glossaryTask
      && current.binary?.kind === 'pdf'
      && ctx.config.documentTranslateImages
      && requestId === ctx.getTranslationRequestId()
      && ctx.parsedDocument.value === current
      && !controller.signal.aborted
      && collectPdfFigureImageTargets(current).length > 0;
    let figureTask: Promise<unknown> | undefined;
    if (shouldTranslateFigures) {
      figureTask = ctx.pdfFigureTranslateAll(current, {
        sourceLanguage: settings.sourceLanguage,
        targetLanguage: settings.targetLanguage,
        serviceId: settings.serviceOverride,
        ...(settings.modelOverride ? {modelId: settings.modelOverride} : {}),
        glossaryRevision,
        ...(settings.useCache === false ? {useCache: false} : {}),
        ...(activePdfScope ? {pageNumbers: new Set(activePdfScope.pageNumbers)} : {}),
        currentPage: ctx.pdfPage.value,
        existing: ctx.pdfFigureImages.value,
        translateTexts: ctx.createPdfFigureTextTranslator(current, settings, glossaryIds, glossaryRevision),
        signal: controller.signal,
        isCurrent: () => !ctx.isDisposed() && requestId === ctx.getTranslationRequestId() && ctx.parsedDocument.value === current && !controller.signal.aborted,
        onProgress: (value: PdfFigureProgress | null) => {
          if (!ctx.isDisposed() && requestId === ctx.getTranslationRequestId() && ctx.parsedDocument.value === current) {
            ctx.pdfFigureProgress.value = value;
          }
        },
        onFigureStart: (item: PdfFigureImageTarget) => {
          if (ctx.isDisposed() || requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== current) return;
          activeFigurePendingKeys.add(item.key);
          ctx.setPdfFigurePending(item.key, true);
          ctx.setPdfFigureError(item.key);
        },
        onFigureComplete: (figure: PdfTranslatedFigureImage) => {
          activeFigurePendingKeys.delete(figure.key);
          ctx.commitPdfFigureResult(current, figure);
        },
        onFigureError: (item: PdfFigureImageTarget, error: unknown) => {
          if (ctx.isDisposed() || requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== current) return;
          activeFigurePendingKeys.delete(item.key);
          ctx.setPdfFigurePending(item.key, false);
          ctx.setPdfFigureError(item.key, error instanceof Error ? error.message : String(error));
        },
      });
      // 防止正文翻译先失败时出现未处理拒绝；下方仍会 await figureTask 传播真实异常或等待其收口。
      void figureTask.catch(() => undefined);
    }
    const documentMaterialKey = ctx.activeTask.value?.historyId ? createDocumentMaterialId(ctx.activeTask.value.historyId) : undefined;
    try {
      await translateDocumentSegments(document.segments, {
        fileName: document.fileName,
        ...settings,
        personalCorrectionMaterialId: documentMaterialKey,
        glossaryIds,
        glossaryRevision,
        initialTranslations: [...ctx.translatedSegments.value],
        ...(segmentIds ? {segmentIds} : {}),
        ...(retranslateIds ? {retranslateIds} : {}),
        confirmedTranslationIds: [...ctx.confirmedTranslationIds.value],
        signal: controller.signal,
        retryBackoff: ctx.documentRetryBackoff,
        onRetry: ({delayMs, reason}) => {
          if (requestId === ctx.getTranslationRequestId() && !controller.signal.aborted) {
            ctx.retryNotice.value = `${ctx.translateLegacy('翻译服务暂时没有响应，将自动重试')} · ${Math.ceil(delayMs / 1000)}s · ${reason}`;
          }
        },
        onRetryStateChange: ({waiting}) => {
          if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== current || controller.signal.aborted) return;
          ctx.retryWaiting.value = waiting;
          if (!waiting) ctx.retryNotice.value = '';
        },
        onFailure: ({reason}) => {
          if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== current || controller.signal.aborted) return;
          ctx.runState.value = 'failed';
          ctx.showError(reason);
        },
        onRequestPrepared: ({segments, discourseContext}) => {
          if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== current || controller.signal.aborted) return;
          ctx.rawRequestEvidence.value = {
            segments,
            discourseContext,
            enableAIContext: settings.enableAIContext,
            sourceLanguage: settings.sourceLanguage || '',
            targetLanguage: settings.targetLanguage || '',
            glossaryIds,
            glossaryEnabled,
            glossarySupported,
            glossaryLibraries,
          };
        },
        prioritize: ctx.prioritizeReadingPosition,
        priorityKey: ctx.readingPriorityKey as () => unknown,
        onSegment: ({id, translation}) => {
          if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== current || controller.signal.aborted) return;
          if (glossaryTask) {
            if (!translation.trim()) return;
            glossaryTask.pending.delete(id);
            ctx.confirmedTranslationIds.value = ctx.confirmedTranslationIds.value.filter(confirmed => confirmed !== id);
          }
          if (!ctx.retryWaiting.value) ctx.retryNotice.value = '';
          ctx.enqueueTranslationSegment(id, translation, requestId);
        },
      });
      ctx.flushTranslationBatch();
      if (figureTask) await figureTask;
    } catch (error) {
      if (figureTask && !controller.signal.aborted) controller.abort();
      if (figureTask) await figureTask.catch(() => undefined);
      throw error;
    }
    if (ocrIncompleteCount > 0 && requestId === ctx.getTranslationRequestId() && ctx.parsedDocument.value === current && !controller.signal.aborted) {
      ctx.runState.value = 'failed';
    }
    if (glossaryTask && !glossaryTask.pending.size && requestId === ctx.getTranslationRequestId() && ctx.parsedDocument.value === current) {
      ctx.taskFingerprint.value = glossaryTask.fingerprint;
      ctx.glossaryRetranslation.value = null;
      ctx.setGlossaryNotice(ctx.glossarySavedMessage());
      ctx.editRevision.value += 1;
    }
  } catch (error) {
    ctx.flushTranslationBatch();
    if (requestId !== ctx.getTranslationRequestId() || ctx.parsedDocument.value !== document) return;
    if (error instanceof TranslationRequestError && error.code === 'TRANSLATION_DISABLED') {
      ctx.pauseTranslation();
      return;
    }
    ctx.runState.value = 'failed';
    ctx.showError(error instanceof Error ? error.message : String(error));
  } finally {
    if (requestId === ctx.getTranslationRequestId()) {
      ctx.flushTranslationBatch();
      ctx.setActiveGlossaryRetranslation(null);
      ctx.translating.value = false;
      ctx.retryNotice.value = '';
      ctx.retryWaiting.value = 0;
      ctx.recognitionProgress.value = '';
      ctx.pdfFigureProgress.value = null;
      for (const key of activeFigurePendingKeys) ctx.setPdfFigurePending(key, false);
      activeFigurePendingKeys.clear();
      if (ctx.getAbortController() === controller) ctx.setAbortController(null);
      ctx.persistHistory();
    }
  }
}
