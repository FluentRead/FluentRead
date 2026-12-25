/**
 * @file src/app/document-translation/composables/useDocumentReadingMemory.ts
 * 文件职责：管理文档段落保存到个人校订阅读记忆、提升为术语库条目、批量回填阅读记忆以及重遇提示挂载生命周期。
 * 主要内容：导出 useDocumentReadingMemory composable，维护 busyMemorySegmentIds 与 segmentMemoryFeedback，并在卸载时注销个人校订订阅与重遇观察器。
 * 模块边界：通过回调读取文档任务与配置，不持有文档队列或翻译调度器，所有 UI toast 均委托给宿主回调。
 */
import {ref, watch, type Ref} from 'vue';
import {
  createDocumentMaterialId,
  documentSegmentMarkupSources,
  formatDocumentReaderText,
  mountDocumentReencounter,
  personalCorrections,
  promoteTermToGlossary,
  resolvePersonalCorrectionBatch,
  type Config,
  type DocumentQueueItem,
  type ParsedDocument,
} from '@/src/app/document-translation';

export interface UseDocumentReadingMemoryOptions {
  config: Config;
  isDisposed: () => boolean;
  isQueueBusy: () => boolean;
  isTranslating: () => boolean;
  canSaveDocumentMemory: Ref<boolean>;
  canPromoteDocumentGlossary: Ref<boolean>;
  parsedDocument: Ref<ParsedDocument | null>;
  activeTask: Ref<DocumentQueueItem | null>;
  translatedSegments: Ref<readonly string[]>;
  confirmedTranslationIds: Ref<readonly number[]>;
  editRevision: Ref<number>;
  readingContent: Ref<HTMLElement | null>;
  isPdfDocument: Ref<boolean>;
  isEpubDocument: Ref<boolean>;
  isDocxDocument: Ref<boolean>;
  isXlsxDocument: Ref<boolean>;
  pdfPage: Ref<number>;
  readerPage: Ref<number>;
  epubChapterIndex: Ref<number>;
  docxPartIndex: Ref<number>;
  xlsxSheetIndex: Ref<number>;
  hasRichPreview: () => boolean;
  addPendingRichSegmentIds: (ids: number[]) => void;
  setDocumentTranslationBatch: (updates: Array<{id: number; translation: string}>) => void;
  scheduleHistorySave: () => void;
  showTaskbarToast: (message: string) => void;
  t: (key: string) => string;
}

export function useDocumentReadingMemory(options: UseDocumentReadingMemoryOptions) {
  const busyMemorySegmentIds = ref<ReadonlySet<number>>(new Set());
  const segmentMemoryFeedback = ref<Record<number, {kind: 'success' | 'error'; text: string}>>({});
  let readingMemoryRefreshEpoch = 0;
  let stopPersonalCorrectionsSubscription: (() => void) | undefined;
  let documentReencounter: {dispose(): void; refresh(): void} | undefined;

  watch(options.parsedDocument, () => {
    busyMemorySegmentIds.value = new Set();
    segmentMemoryFeedback.value = {};
  });

  function setSegmentMemoryBusy(index: number, busy: boolean): void {
    const next = new Set(busyMemorySegmentIds.value);
    if (busy) next.add(index);
    else next.delete(index);
    busyMemorySegmentIds.value = next;
  }

  function setSegmentMemoryFeedback(index: number, kind: 'success' | 'error', text: string): void {
    segmentMemoryFeedback.value = {...segmentMemoryFeedback.value, [index]: {kind, text}};
  }

  function clearSegmentFeedback(index: number): void {
    if (index in segmentMemoryFeedback.value) {
      const {[index]: _cleared, ...rest} = segmentMemoryFeedback.value;
      segmentMemoryFeedback.value = rest;
    }
  }

  watch(options.readingContent, (container, previous) => {
    if (previous === container) return;
    documentReencounter?.dispose();
    documentReencounter = undefined;
    if (!options.isDisposed() && container) {
      documentReencounter = mountDocumentReencounter({
        root: container,
        getDocumentContext: () => ({
          fingerprint: options.activeTask.value?.historyId || undefined,
          page: options.isPdfDocument.value ? options.pdfPage.value : options.readerPage.value,
          section: options.isEpubDocument.value
            ? `epub:${options.epubChapterIndex.value}`
            : options.isDocxDocument.value
              ? `docx:${options.docxPartIndex.value}`
              : options.isXlsxDocument.value
                ? `xlsx:${options.xlsxSheetIndex.value}`
                : undefined,
          title: options.parsedDocument.value?.fileName,
        }),
      }, {
        subscribeConfig: () => () => undefined,
        enabled: () => options.config.on !== false && options.config.vocabularyReencounterEnabled === true,
        getTargetLanguage: () => options.config.to,
      });
    }
  });

  watch(() => [options.config.on, options.config.vocabularyReencounterEnabled], () => {
    documentReencounter?.refresh();
  });

  async function saveSegmentToReadingMemory(index: number): Promise<void> {
    const doc = options.parsedDocument.value;
    const task = options.activeTask.value;
    if (
      options.isDisposed()
      || options.isQueueBusy()
      || busyMemorySegmentIds.value.has(index)
      || !doc
      || !task?.historyId
      || !options.canSaveDocumentMemory.value
    ) return;
    const segment = doc.segments.find(item => item.id === index);
    const translation = options.translatedSegments.value[index]?.trim() || '';
    if (!segment || !translation) return;
    const materialId = createDocumentMaterialId(task.historyId);
    const context = (segment.contextLabel || '').trim().slice(0, 512);
    setSegmentMemoryBusy(index, true);
    try {
      const state = await personalCorrections.list();
      if (options.isDisposed() || options.parsedDocument.value !== doc) return;
      const activeProjectId = state.memberships.find(item => item.materialId === materialId)?.projectId;
      const project = activeProjectId ? state.projects.find(item => item.id === activeProjectId) : undefined;
      const scope = project
        ? {kind: 'project' as const, id: project.id, label: project.label}
        : {kind: 'material' as const, id: materialId, label: (doc.fileName || options.t('readingMemory.memoryScopeDocument')).slice(0, 80)};
      await personalCorrections.save({
        scope,
        source: segment.source,
        translation,
        sourceLanguage: options.config.from || 'auto',
        targetLanguage: options.config.to,
        context,
      });
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        const message = options.t('readingMemory.savedToMemory');
        setSegmentMemoryFeedback(index, 'success', message);
        options.showTaskbarToast(message);
      }
    } catch (error) {
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        const message = error instanceof Error ? error.message : options.t('readingMemory.saveMemoryFailed');
        setSegmentMemoryFeedback(index, 'error', message);
        options.showTaskbarToast(message);
      }
    } finally {
      if (!options.isDisposed() && options.parsedDocument.value === doc) setSegmentMemoryBusy(index, false);
    }
  }

  async function promoteSegmentToGlossary(index: number): Promise<void> {
    const doc = options.parsedDocument.value;
    if (options.isDisposed() || options.isQueueBusy() || busyMemorySegmentIds.value.has(index) || !doc || !options.canPromoteDocumentGlossary.value) return;
    const segment = doc.segments.find(item => item.id === index);
    const translation = options.translatedSegments.value[index]?.trim() || '';
    if (!segment || !translation) return;
    const displaySource = formatDocumentReaderText(
      doc.format,
      documentSegmentMarkupSources(doc).get(segment.id) ?? segment.source,
      segment.docxInline,
    );
    setSegmentMemoryBusy(index, true);
    try {
      const plan = await promoteTermToGlossary({
        source: displaySource,
        target: translation,
        sourceLanguage: options.config.from || 'auto',
        targetLanguage: options.config.to,
        surface: 'document',
      });
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        if (plan.ok) {
          const message = options.t(plan.action === 'unchanged' ? 'readingMemory.alreadyInGlossary' : 'readingMemory.promotedToGlossary');
          setSegmentMemoryFeedback(index, 'success', message);
          options.showTaskbarToast(message);
        } else {
          const message = options.t(plan.reason === 'limit-exceeded' ? 'readingMemory.promoteLimitExceeded' : 'readingMemory.promoteFailed');
          setSegmentMemoryFeedback(index, 'error', message);
          options.showTaskbarToast(message);
        }
      }
    } catch (error) {
      if (!options.isDisposed() && options.parsedDocument.value === doc) {
        const message = error instanceof Error ? error.message : options.t('readingMemory.promoteFailed');
        setSegmentMemoryFeedback(index, 'error', message);
        options.showTaskbarToast(message);
      }
    } finally {
      if (!options.isDisposed() && options.parsedDocument.value === doc) setSegmentMemoryBusy(index, false);
    }
  }

  async function refreshDocumentReadingMemory(): Promise<void> {
    const doc = options.parsedDocument.value;
    const task = options.activeTask.value;
    if (options.isDisposed() || options.isTranslating() || !doc || !task?.historyId || !options.canSaveDocumentMemory.value) return;
    const epoch = ++readingMemoryRefreshEpoch;
    const materialId = createDocumentMaterialId(task.historyId);
    const confirmed = new Set(options.confirmedTranslationIds.value);
    const candidates = doc.segments.filter(segment => !confirmed.has(segment.id) && segment.source.trim());
    if (!candidates.length) return;
    const queries = candidates.map(segment => ({
      source: segment.source,
      sourceLanguage: options.config.from || 'auto',
      targetLanguage: options.config.to,
      context: (segment.contextLabel || '').trim().slice(0, 512),
      materialId,
    }));
    const matches = await resolvePersonalCorrectionBatch(queries);
    if (options.isDisposed() || epoch !== readingMemoryRefreshEpoch || options.isTranslating() || options.parsedDocument.value !== doc || options.activeTask.value !== task) return;
    const updates: Array<{id: number; translation: string}> = [];
    candidates.forEach((segment, position) => {
      const exact = matches[position]?.exact;
      if (exact && exact.translation !== options.translatedSegments.value[segment.id]) {
        updates.push({id: segment.id, translation: exact.translation});
      }
    });
    if (!updates.length) return;
    options.setDocumentTranslationBatch(updates);
    if (options.hasRichPreview()) options.addPendingRichSegmentIds(updates.map(item => item.id));
    options.editRevision.value += 1;
    options.scheduleHistorySave();
  }

  function subscribe(): void {
    stopPersonalCorrectionsSubscription = personalCorrections.subscribe(() => {
      void refreshDocumentReadingMemory();
    });
  }

  function dispose(): void {
    readingMemoryRefreshEpoch += 1;
    stopPersonalCorrectionsSubscription?.();
    stopPersonalCorrectionsSubscription = undefined;
    documentReencounter?.dispose();
    documentReencounter = undefined;
  }

  return {
    busyMemorySegmentIds,
    segmentMemoryFeedback,
    clearSegmentFeedback,
    saveSegmentToReadingMemory,
    promoteSegmentToGlossary,
    refreshDocumentReadingMemory,
    subscribe,
    dispose,
  };
}
