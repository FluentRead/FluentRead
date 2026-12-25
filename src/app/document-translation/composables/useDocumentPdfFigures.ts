/**
 * @file src/app/document-translation/composables/useDocumentPdfFigures.ts
 * 文件职责：封装 PDF 内嵌插图翻译工作流、单图重译、行文本校订重绘、保存至阅读记忆及提升至术语库的完整状态与回调。
 * 主要内容：导出 useDocumentPdfFigures composable，管理 pending/error/lineFeedback/progress 状态及 pdfFigureWorkflow 实例的取消与销毁。
 * 模块边界：不直接修改文档解析模型或全局配置，通过注入的任务、服务设置与 toast 回调与 DocumentApp 协作。
 */
import {ref, type Ref} from 'vue';
import {
  buildFigureGlossaryEntryDraft,
  buildFigurePersonalCorrectionInput,
  buildGlossaryRevision,
  collectPdfFigureImageTargets,
  createDocumentMaterialId,
  createPdfFigureImagePorts,
  createPdfFigureImageWorkflow,
  personalCorrections,
  promoteTermToGlossary,
  translatePdfFigureLabels,
  type Config,
  type DocumentQueueItem,
  type ParsedDocument,
  type PdfFigureImageTarget,
  type PdfFigureProgress,
  type PdfTranslatedFigureImage,
} from '@/src/app/document-translation';

export interface UseDocumentPdfFiguresOptions {
  config: Config;
  isDisposed: () => boolean;
  isHydrated: () => boolean;
  hasCredentialWarning: () => boolean;
  isQueueBusy: () => boolean;
  canTranslatePdfFigures: Ref<boolean>;
  canSaveDocumentMemory: Ref<boolean>;
  canPromoteDocumentGlossary: Ref<boolean>;
  translatedPdfFigureCount: Ref<number>;
  parsedDocument: Ref<ParsedDocument | null>;
  activeTask: Ref<DocumentQueueItem | null>;
  pdfFigureImages: Ref<Record<string, PdfTranslatedFigureImage>>;
  taskFingerprint: Ref<string>;
  currentFingerprint: Ref<string>;
  editRevision: Ref<number>;
  effectiveDocumentService: Ref<string>;
  documentUsesModel: Ref<boolean>;
  documentModelValue: Ref<string>;
  documentBatchTranslation: Ref<boolean>;
  bypassCache: Ref<boolean>;
  pdfPage: Ref<number>;
  showTaskbarToast: (message: string) => void;
  t: (key: string) => string;
}

export function useDocumentPdfFigures(options: UseDocumentPdfFiguresOptions) {
  const pdfFigureWorkflow = createPdfFigureImageWorkflow(createPdfFigureImagePorts());
  const pdfFigurePendingKeys = ref<ReadonlySet<string>>(new Set());
  const pdfFigureErrors = ref<Readonly<Record<string, string>>>({});
  const pdfFigureLineFeedback = ref<Readonly<Record<string, Readonly<Record<number, {tone: 'success' | 'error'; message: string}>>>>>({});
  const pdfFigureProgress = ref<PdfFigureProgress | null>(null);

  function clearPdfFigureUiState(): void {
    pdfFigurePendingKeys.value = new Set();
    pdfFigureErrors.value = {};
    pdfFigureLineFeedback.value = {};
    pdfFigureProgress.value = null;
  }

  function setPdfFigureLineFeedback(key: string, lineIndex: number, tone: 'success' | 'error', message: string): void {
    pdfFigureLineFeedback.value = {
      ...pdfFigureLineFeedback.value,
      [key]: {...(pdfFigureLineFeedback.value[key] ?? {}), [lineIndex]: {tone, message}},
    };
  }

  function setPdfFigurePending(key: string, pending: boolean): void {
    const next = new Set(pdfFigurePendingKeys.value);
    if (pending) next.add(key);
    else next.delete(key);
    pdfFigurePendingKeys.value = next;
  }

  function setPdfFigureError(key: string, message?: string): void {
    if (!message) {
      if (!(key in pdfFigureErrors.value)) return;
      const {[key]: _cleared, ...rest} = pdfFigureErrors.value;
      pdfFigureErrors.value = rest;
      return;
    }
    pdfFigureErrors.value = {...pdfFigureErrors.value, [key]: message};
  }

  function createPdfFigureTextTranslator(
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
  ) {
    return async (texts: readonly string[], signal?: AbortSignal, figureContext?: string): Promise<readonly string[]> => {
      if (!texts.length) return [];
      return translatePdfFigureLabels(texts, {
        fileName: document.fileName,
        ...(figureContext ? {figureContext} : {}),
        serviceOverride: settings.serviceOverride,
        modelOverride: settings.modelOverride,
        sourceLanguage: settings.sourceLanguage,
        targetLanguage: settings.targetLanguage,
        glossaryIds,
        glossaryRevision,
        ...(settings.useCache === false ? {useCache: false} : {}),
        signal,
      });
    };
  }

  function commitPdfFigureResult(document: ParsedDocument, figure: PdfTranslatedFigureImage): void {
    if (options.isDisposed() || options.parsedDocument.value !== document) return;
    setPdfFigurePending(figure.key, false);
    setPdfFigureError(figure.key);
    options.pdfFigureImages.value = {...options.pdfFigureImages.value, [figure.key]: figure};
    if (!options.taskFingerprint.value) options.taskFingerprint.value = options.currentFingerprint.value;
    options.editRevision.value += 1;
  }

  async function handleTranslatePdfFigure(target: PdfFigureImageTarget): Promise<void> {
    const document = options.parsedDocument.value;
    if (
      options.isDisposed()
      || !options.config.on
      || !options.isHydrated()
      || options.hasCredentialWarning()
      || options.isQueueBusy()
      || !document
      || document.binary?.kind !== 'pdf'
      || pdfFigurePendingKeys.value.has(target.key)
    ) return;
    const glossaryIds = options.config.documentGlossaryIds === null ? null : [...options.config.documentGlossaryIds];
    const glossaryRevision = buildGlossaryRevision(options.config.glossaryLibraries, options.config.glossaryEnabled);
    const retranslate = Boolean(options.pdfFigureImages.value[target.key]);
    const settings = {
      serviceOverride: options.effectiveDocumentService.value,
      ...(options.bypassCache.value || retranslate ? {useCache: false} : {}),
      modelOverride: options.documentUsesModel.value ? options.documentModelValue.value : undefined,
      sourceLanguage: options.config.from,
      targetLanguage: options.config.to,
      batchTranslation: options.documentBatchTranslation.value,
    };
    await pdfFigureWorkflow.translateSingle(document, target, {
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      serviceId: settings.serviceOverride,
      ...(settings.modelOverride ? {modelId: settings.modelOverride} : {}),
      glossaryRevision,
      ...(settings.useCache === false ? {useCache: false} : {}),
      translateTexts: createPdfFigureTextTranslator(document, settings, glossaryIds, glossaryRevision),
      isCurrent: () => !options.isDisposed() && options.parsedDocument.value === document,
      onFigureStart: item => {
        if (options.isDisposed() || options.parsedDocument.value !== document) return;
        setPdfFigurePending(item.key, true);
        setPdfFigureError(item.key);
      },
      onFigureComplete: figure => commitPdfFigureResult(document, figure),
      onFigureError: (item, error) => {
        if (options.isDisposed() || options.parsedDocument.value !== document) return;
        setPdfFigurePending(item.key, false);
        setPdfFigureError(item.key, error instanceof Error ? error.message : String(error));
      },
    });
    if (!options.isDisposed() && options.parsedDocument.value === document) setPdfFigurePending(target.key, false);
  }

  async function handleEditPdfFigureLine(payload: {target: PdfFigureImageTarget; lineIndex: number; text: string}): Promise<void> {
    const document = options.parsedDocument.value;
    const figure = options.pdfFigureImages.value[payload.target.key];
    if (
      options.isDisposed()
      || options.isQueueBusy()
      || !document
      || document.binary?.kind !== 'pdf'
      || !figure
      || pdfFigurePendingKeys.value.has(payload.target.key)
    ) return;
    const glossaryRevision = buildGlossaryRevision(options.config.glossaryLibraries, options.config.glossaryEnabled);
    setPdfFigurePending(payload.target.key, true);
    setPdfFigureError(payload.target.key);
    try {
      await pdfFigureWorkflow.rerenderCorrected(document, figure, payload.lineIndex, payload.text, {
        sourceLanguage: options.config.from || 'auto',
        targetLanguage: options.config.to,
        serviceId: options.effectiveDocumentService.value,
        ...(options.documentUsesModel.value && options.documentModelValue.value ? {modelId: options.documentModelValue.value} : {}),
        glossaryRevision,
        isCurrent: () => !options.isDisposed() && options.parsedDocument.value === document,
        onFigureComplete: updated => commitPdfFigureResult(document, updated),
        onFigureError: error => {
          if (options.isDisposed() || options.parsedDocument.value !== document) return;
          const message = error instanceof Error ? error.message : String(error);
          setPdfFigureError(payload.target.key, message);
          setPdfFigureLineFeedback(payload.target.key, payload.lineIndex, 'error', message);
        },
      });
    } finally {
      if (!options.isDisposed() && options.parsedDocument.value === document) setPdfFigurePending(payload.target.key, false);
    }
  }

  async function handleSavePdfFigureMemory(payload: {target: PdfFigureImageTarget; lineIndex: number}): Promise<void> {
    const doc = options.parsedDocument.value;
    const task = options.activeTask.value;
    const figure = options.pdfFigureImages.value[payload.target.key];
    const line = figure?.lines[payload.lineIndex];
    if (options.isDisposed() || options.isQueueBusy() || !doc || !task?.historyId || !figure || !line || !options.canSaveDocumentMemory.value) return;
    const materialId = createDocumentMaterialId(task.historyId);
    try {
      const state = await personalCorrections.list();
      if (options.isDisposed() || options.parsedDocument.value !== doc) return;
      const activeProjectId = state.memberships.find(item => item.materialId === materialId)?.projectId;
      const project = activeProjectId ? state.projects.find(item => item.id === activeProjectId) : undefined;
      const scope = project
        ? {kind: 'project' as const, id: project.id, label: project.label}
        : {kind: 'material' as const, id: materialId, label: (doc.fileName || options.t('readingMemory.memoryScopeDocument')).slice(0, 80)};
      const input = buildFigurePersonalCorrectionInput({
        sourceText: line.sourceText,
        translatedText: line.translatedText,
        pageNumber: figure.pageNumber,
        regionId: figure.regionId,
        fileName: doc.fileName,
        materialId,
        sourceLanguage: options.config.from || 'auto',
        targetLanguage: options.config.to,
        scope,
      });
      await personalCorrections.save(input);
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        const message = options.t('readingMemory.savedToMemory');
        setPdfFigureLineFeedback(payload.target.key, payload.lineIndex, 'success', message);
        options.showTaskbarToast(message);
      }
    } catch (error) {
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        const message = error instanceof Error ? error.message : options.t('readingMemory.saveMemoryFailed');
        setPdfFigureLineFeedback(payload.target.key, payload.lineIndex, 'error', message);
        options.showTaskbarToast(message);
      }
    }
  }

  async function handlePromotePdfFigureGlossary(payload: {target: PdfFigureImageTarget; lineIndex: number}): Promise<void> {
    const doc = options.parsedDocument.value;
    const figure = options.pdfFigureImages.value[payload.target.key];
    const line = figure?.lines[payload.lineIndex];
    if (options.isDisposed() || options.isQueueBusy() || !doc || !figure || !line || !options.canPromoteDocumentGlossary.value) return;
    const draft = buildFigureGlossaryEntryDraft({
      sourceText: line.sourceText,
      translatedText: line.translatedText,
      sourceLanguage: options.config.from || 'auto',
      targetLanguage: options.config.to,
    });
    if (!draft) {
      setPdfFigureLineFeedback(payload.target.key, payload.lineIndex, 'error', options.t('readingMemory.promoteFailed'));
      return;
    }
    try {
      const plan = await promoteTermToGlossary({
        source: draft.source,
        target: draft.target,
        sourceLanguage: draft.sourceLanguage,
        targetLanguage: draft.targetLanguage,
        surface: 'document',
      });
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        if (plan.ok) {
          const message = options.t(plan.action === 'unchanged' ? 'readingMemory.alreadyInGlossary' : 'readingMemory.promotedToGlossary');
          setPdfFigureLineFeedback(payload.target.key, payload.lineIndex, 'success', message);
          options.showTaskbarToast(message);
        } else {
          const message = options.t(plan.reason === 'limit-exceeded' ? 'readingMemory.promoteLimitExceeded' : 'readingMemory.promoteFailed');
          setPdfFigureLineFeedback(payload.target.key, payload.lineIndex, 'error', message);
          options.showTaskbarToast(message);
        }
      }
    } catch (error) {
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        const message = error instanceof Error ? error.message : options.t('readingMemory.promoteFailed');
        setPdfFigureLineFeedback(payload.target.key, payload.lineIndex, 'error', message);
        options.showTaskbarToast(message);
      }
    }
  }

  async function handleTranslateAllPdfFigures(): Promise<void> {
    const document = options.parsedDocument.value;
    if (
      options.isDisposed()
      || !options.canTranslatePdfFigures.value
      || !document
      || document.binary?.kind !== 'pdf'
      || pdfFigurePendingKeys.value.size > 0
    ) return;
    const glossaryIds = options.config.documentGlossaryIds === null ? null : [...options.config.documentGlossaryIds];
    const glossaryRevision = buildGlossaryRevision(options.config.glossaryLibraries, options.config.glossaryEnabled);
    const settings = {
      serviceOverride: options.effectiveDocumentService.value,
      ...(options.bypassCache.value ? {useCache: false} : {}),
      modelOverride: options.documentUsesModel.value ? options.documentModelValue.value : undefined,
      sourceLanguage: options.config.from,
      targetLanguage: options.config.to,
      batchTranslation: options.documentBatchTranslation.value,
    };
    const targets = collectPdfFigureImageTargets(document);
    const hasUnattemptedFigures = targets.some(target => !options.pdfFigureImages.value[target.key]);
    const retryAllUnchanged = !hasUnattemptedFigures && targets.length > 0 && options.translatedPdfFigureCount.value === 0;
    await pdfFigureWorkflow.translateAll(document, {
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      serviceId: settings.serviceOverride,
      ...(settings.modelOverride ? {modelId: settings.modelOverride} : {}),
      glossaryRevision,
      ...(settings.useCache === false || retryAllUnchanged ? {useCache: false} : {}),
      currentPage: options.pdfPage.value,
      existing: retryAllUnchanged ? {} : options.pdfFigureImages.value,
      translateTexts: createPdfFigureTextTranslator(document, settings, glossaryIds, glossaryRevision),
      isCurrent: () => !options.isDisposed() && options.parsedDocument.value === document,
      onProgress: value => {
        if (!options.isDisposed() && options.parsedDocument.value === document) pdfFigureProgress.value = value;
      },
      onFigureStart: item => {
        if (options.isDisposed() || options.parsedDocument.value !== document) return;
        setPdfFigurePending(item.key, true);
        setPdfFigureError(item.key);
      },
      onFigureComplete: figure => commitPdfFigureResult(document, figure),
      onFigureError: (item, error) => {
        if (options.isDisposed() || options.parsedDocument.value !== document) return;
        setPdfFigurePending(item.key, false);
        setPdfFigureError(item.key, error instanceof Error ? error.message : String(error));
      },
    });
  }

  return {
    pdfFigureWorkflow,
    pdfFigurePendingKeys,
    pdfFigureErrors,
    pdfFigureLineFeedback,
    pdfFigureProgress,
    clearPdfFigureUiState,
    setPdfFigurePending,
    setPdfFigureError,
    createPdfFigureTextTranslator,
    commitPdfFigureResult,
    handleTranslatePdfFigure,
    handleEditPdfFigureLine,
    handleSavePdfFigureMemory,
    handlePromotePdfFigureGlossary,
    handleTranslateAllPdfFigures,
  };
}
