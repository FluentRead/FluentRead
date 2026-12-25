/**
 * @file src/app/document-translation/composables/useDocumentGlossaryReview.ts
 * 文件职责：管理文档术语候选提取、AI 译名建议、勾选保存至术语库以及触发受影响段落局部重译的审核流程。
 * 主要内容：导出 GlossaryRetranslation 类型与 useDocumentGlossaryReview composable，包含中止控制、指纹变更校验、配置补丁写入与局部重译调度。
 * 模块边界：不直接操作设置弹窗 DOM 或全局配置存储实例，所有外部依赖均通过 options 回调与 refs 注入。
 */
import {nextTick, reactive, ref, shallowRef, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {
  buildGlossaryRevision,
  extractDocumentGlossaryCandidates,
  filterDocumentGlossaryCandidates,
  planDocumentGlossaryUpdate,
  requestConfigPatch,
  translateDocumentSegments,
  type Config,
  type DocumentGlossaryChoice,
  type ParsedDocument,
} from '@/src/app/document-translation';

export type GlossaryRetranslation = {
  document: ParsedDocument;
  fingerprint: string;
  pending: Set<number>;
};

export interface UseDocumentGlossaryReviewOptions {
  config: Config;
  runtimeConfig: Config;
  isDisposed: () => boolean;
  isQueueBusy: () => boolean;
  hasCredentialWarning: () => boolean;
  settingsChanged: Ref<boolean>;
  parsedDocument: Ref<ParsedDocument | null>;
  activeSegments: Ref<readonly ParsedDocument['segments'][number][]>;
  translatedSegments: Ref<readonly string[]>;
  columnScope: Ref<Set<number> | undefined>;
  currentFingerprint: Ref<string>;
  taskFingerprint: Ref<string>;
  editRevision: Ref<number>;
  effectiveDocumentService: Ref<string>;
  documentUsesModel: Ref<boolean>;
  documentModelValue: Ref<string>;
  canExtractGlossary: Ref<boolean>;
  canApplyGlossary: Ref<boolean>;
  glossaryDestinations: Ref<Array<{id: string}>>;
  glossaryCopy: Ref<{
    suggestionUnavailable: string;
    settingsChanged: string;
    libraryName: string;
    changedAfterSave: string;
    saved: string;
    saveFailed: string;
    [key: string]: string;
  }>;
  documentSettingsDialog: Ref<HTMLDialogElement | null>;
  documentSettingsHeading: Ref<HTMLElement | null>;
  glossaryReviewButton: Ref<HTMLButtonElement | null>;
  saveConfigEditor: () => Promise<void>;
  scheduleHistorySave: () => void;
  startTranslation: (restart?: boolean, glossaryTask?: GlossaryRetranslation) => Promise<void>;
  hasPendingGlossaryRetranslation: () => GlossaryRetranslation | null;
}

export function useDocumentGlossaryReview(options: UseDocumentGlossaryReviewOptions) {
  const glossaryRetranslation = shallowRef<GlossaryRetranslation | null>(null);
  const glossaryReviewOpen = ref(false);
  const glossarySaving = ref(false);
  const glossarySuggesting = ref(false);
  const glossaryReviewError = ref('');
  const glossaryNotice = ref('');
  const glossaryDestinationId = ref('');
  const glossaryChoices = ref<(DocumentGlossaryChoice & {selected: boolean})[]>([]);
  let glossaryController: AbortController | null = null;

  function clearGlossaryReview(): void {
    glossaryController?.abort();
    glossaryController = null;
    glossaryReviewOpen.value = false;
    glossarySuggesting.value = false;
    glossaryChoices.value = [];
    glossaryReviewError.value = '';
  }

  function returnFromGlossaryReview(): void {
    clearGlossaryReview();
    void nextTick(() => options.glossaryReviewButton.value?.focus?.());
  }

  async function extractGlossaryCandidates(): Promise<void> {
    const document = options.parsedDocument.value;
    if (!document || !options.canExtractGlossary.value || options.isQueueBusy()) return;
    clearGlossaryReview();
    glossaryReviewOpen.value = true;
    void nextTick(() => options.documentSettingsHeading.value?.focus?.());
    glossaryDestinationId.value = options.glossaryDestinations.value[0]?.id ?? '';
    const candidates = filterDocumentGlossaryCandidates(
      options.config,
      extractDocumentGlossaryCandidates(options.activeSegments.value),
    );
    glossaryChoices.value = candidates.map(candidate => ({...candidate, target: '', selected: false}));
    if (!candidates.length) return;
    if (options.hasCredentialWarning()) {
      glossaryReviewError.value = options.glossaryCopy.value.suggestionUnavailable;
      return;
    }
    const controller = glossaryController = new AbortController();
    glossarySuggesting.value = true;
    try {
      const result = await translateDocumentSegments(candidates.map(({source}, id) => ({id, source})), {
        fileName: document.fileName,
        signal: controller.signal,
        glossaryIds: [],
        sourceLanguage: options.config.from === 'auto' ? 'en' : options.config.from,
        targetLanguage: options.config.to,
        serviceOverride: options.effectiveDocumentService.value,
        modelOverride: options.documentUsesModel.value ? options.documentModelValue.value : undefined,
      });
      if (glossaryController !== controller) return;
      glossaryChoices.value.forEach((choice, id) => {
        choice.target = result[id]?.trim().slice(0, 200) ?? '';
      });
    } catch {
      if (glossaryController === controller) {
        glossaryReviewError.value = options.glossaryCopy.value.suggestionUnavailable;
      }
    } finally {
      if (glossaryController === controller) {
        glossaryController = null;
        glossarySuggesting.value = false;
      }
    }
  }

  async function applyGlossaryChoices(): Promise<void> {
    const document = options.parsedDocument.value;
    if (!document || !options.canApplyGlossary.value) return;
    if (options.settingsChanged.value) {
      glossaryReviewError.value = options.glossaryCopy.value.settingsChanged;
      return;
    }
    const choices = glossaryChoices.value.filter(choice => choice.selected);
    const destinationId = glossaryDestinationId.value;
    const reviewedFingerprint = options.currentFingerprint.value;
    const reviewedColumns = options.columnScope.value;
    glossarySaving.value = true;
    glossaryReviewError.value = '';
    glossaryNotice.value = '';
    try {
      await options.saveConfigEditor();
      if (options.isDisposed() || options.parsedDocument.value !== document) return;
      if (reviewedFingerprint !== options.currentFingerprint.value || reviewedColumns !== options.columnScope.value || options.settingsChanged.value) {
        glossaryReviewError.value = options.glossaryCopy.value.settingsChanged;
        return;
      }
      const plan = planDocumentGlossaryUpdate(
        options.runtimeConfig,
        document.segments,
        choices,
        destinationId,
        options.glossaryCopy.value.libraryName,
      );
      if ('error' in plan) {
        glossaryReviewError.value = options.glossaryCopy.value[plan.error];
        return;
      }
      const {affectedIds, ...patch} = plan;
      const fingerprint = JSON.stringify({
        ...JSON.parse(options.currentFingerprint.value),
        glossaryIds: patch.documentGlossaryIds,
        glossaryRevision: buildGlossaryRevision(patch.glossaryLibraries, patch.glossaryEnabled),
      });
      await requestConfigPatch(patch, browser.runtime.sendMessage.bind(browser.runtime));
      await nextTick();
      if (options.isDisposed() || options.parsedDocument.value !== document) return;
      if (
        options.currentFingerprint.value !== fingerprint
        || reviewedColumns !== options.columnScope.value
        || !options.config.on
        || options.hasCredentialWarning()
      ) {
        glossaryNotice.value = options.glossaryCopy.value.changedAfterSave;
        options.documentSettingsDialog.value?.close();
        return;
      }
      options.documentSettingsDialog.value?.close();
      const pending = reactive(new Set(
        [...affectedIds].filter(id => !reviewedColumns || reviewedColumns.has(id) || Boolean(options.translatedSegments.value[id]?.trim())),
      ));
      glossaryNotice.value = options.glossaryCopy.value.saved;
      if (!pending.size) {
        options.taskFingerprint.value = fingerprint;
        options.editRevision.value += 1;
        options.scheduleHistorySave();
        return;
      }
      const task = {document, fingerprint, pending};
      glossaryRetranslation.value = task;
      if (options.hasPendingGlossaryRetranslation()) void options.startTranslation(false, task);
    } catch {
      if (!options.isDisposed() && options.parsedDocument.value === document) {
        glossaryReviewError.value = options.glossaryCopy.value.saveFailed;
      }
    } finally {
      glossarySaving.value = false;
    }
  }

  function resumeGlossaryRetranslation(): void {
    const task = options.hasPendingGlossaryRetranslation();
    if (task && !options.isQueueBusy()) void options.startTranslation(false, task);
  }

  return {
    glossaryRetranslation,
    glossaryReviewOpen,
    glossarySaving,
    glossarySuggesting,
    glossaryReviewError,
    glossaryNotice,
    glossaryDestinationId,
    glossaryChoices,
    clearGlossaryReview,
    returnFromGlossaryReview,
    extractGlossaryCandidates,
    applyGlossaryChoices,
    resumeGlossaryRetranslation,
  };
}
