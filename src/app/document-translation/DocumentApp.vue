<!--
 @file src/app/document-translation/DocumentApp.vue
 文件职责：作为独立文档翻译页面的轻量冷启动外壳（零 Element Plus、零重型解析与阅读器依赖），连接配置同步、外观与减少动效桥接、本地历史、统一文件/链接/剪贴板导入与按需异步挂载的 DocumentWorkspace。
 主要内容：首屏仅渲染 Meso 单纸面 DocumentLanding；导入任意文件（含双语快照）、在线链接、剪贴板内容或打开历史记录时通过 loadWorkspaceApi() 懒加载解析/抓取/PDF 辅助能力并直接进入阅读工作台；双语归档恢复与阅读器/PDF/校订/导出/划词运行时均懒加载；统一管理主题、界面字体、双重减少动效属性（[data-reduced-motion="true"]）、BFCache pagehide 与 beforeunload 保护及卸载清理；提供轻量转发门面委托 DocumentWorkspace。
 模块边界：仅经由 @/src/app/document-translation 唯一 app 出口引用外部能力；不静态导入 workspaceApi、element-plus、PdfReader、ReadAlongBar 或重型二进制解析模块。
-->
<template>
  <div
    class="document-app"
    :class="{ dark: isDark, 'is-workspace': inWorkspace, 'is-restoring': restoring && !inWorkspace }"
  >
    <input
      ref="fileInput"
      class="visually-hidden"
      type="file"
      multiple
      :accept="accept"
      :aria-label="t('document.landing.chooseFileAria')"
      tabindex="-1"
      @change="handleFileInput"
    />

    <section v-if="!inWorkspace && restoring" class="restoring-section" role="status" aria-live="polite">
      <i class="spinner dark-spinner" aria-hidden="true" />
    </section>

    <DocumentLanding
      v-else-if="!inWorkspace"
      :config="config"
      :hydrated="hydrated"
      :queue-busy="queueBusy"
      :opening-file="openingFile"
      :downloading-pdf="downloadingPdf"
      :import-progress="importProgress"
      :import-ratio="importRatio"
      :import-error="importError"
      :error-message="errorMessage"
      :paste-notice="pasteNotice"
      :online-pdf-url="onlinePdfUrl"
      :size-limit-text="landingSizeLimitText"
      :preset-status="landingPresetStatus"
      :service-display="landingServiceDisplay"
      :language-display="landingLanguageDisplay"
      :preset-tooltip="landingPresetTooltip"
      :follow-default-label="followDefaultLabel"
      :unavailable-service-label="unavailableDocumentServiceLabel"
      :service-unavailable="Boolean(config.documentService && documentServiceUnavailableMessage)"
      :document-uses-model="documentUsesModel"
      :model-selection="selectedDocumentModelSelection"
      :default-model-label="documentDefaultModelLabel"
      :source-options="localizedDialogSourceOptions"
      :target-options="localizedDialogTargetOptions"
      :service-options="serviceOptions"
      :model-options="documentModelOptions"
      :isCustomOpenAIProvider="documentIsCustomOpenAIProvider"
      :document-supports-glossary="documentSupportsGlossary"
      :credential-warning="credentialWarning ?? ''"
      :config-save-error="configSaveError"
      :history-entries="historyEntries"
      :visible-history-items="visibleHistoryItems"
      :history-query="historyQuery"
      :history-loading="historyLoading"
      :history-error="historyError"
      :history-mutation-pending="historyMutationPending"
      @open-file-picker="openFilePicker"
      @drop-files="files => void loadFiles(files)"
      @cancel-import="cancelImport"
      @load-sample="loadSample"
      @update:online-pdf-url="onlinePdfUrl = $event"
      @open-online-url="void openOnlinePdf()"
      @update:history-query="historyQuery = $event"
      @open-history="openHistory"
      @remove-history="removeHistory"
      @clear-history="clearHistory"
      @refresh-history="refreshHistory"
      @open-global-settings="openSettings"
      @open-general-settings="openGeneralSettings"
      @update:from="config.from = $event"
      @update:to="config.to = $event"
      @update:service="config.documentService = $event"
      @update:model="selectedDocumentModelSelection = $event"
      @update:translate-images="config.documentTranslateImages = $event"
      @update:glossary-ids="config.documentGlossaryIds = $event"
    />

    <DocumentWorkspace
      v-else
      ref="workspaceRef"
      :config="config"
      :hydrated="hydrated"
      :config-save-error="configSaveError"
      :is-dark="isDark"
      :material-private="materialPrivate"
      :history-available="historyAvailable"
      :history-mutation-pending="historyMutationPending"
      :document-tasks="documentTasks"
      :history="history"
      :history-committer="historyCommitter"
      :opening-file="openingFile"
      :downloading-pdf="downloadingPdf"
      :import-progress="importProgress"
      :import-ratio="importRatio"
      :import-error="importError"
      :pending-material-resume-id="pendingMaterialResumeId"
      :save-config-editor="async () => { await configEditor.save(); }"
      :open-history-entry="entry => openHistory(entry as any)"
      @request-file-picker="openFilePicker"
      @retry-history="void retryDocumentHistory()"
      @cancel-import="cancelImport"
      @remember-open-document="rememberOpenDocument"
      @persist-history="persistHistory"
      @schedule-history-save="scheduleHistorySave"
      @refresh-history="void refreshHistory()"
      @update-pdf-annotations="updatePdfAnnotations"
      @back-to-landing="resetDocument"
      @open-global-settings="(section?: string) => section === 'general' ? void openGeneralSettings() : void openSettings()"
      @load-files="(files, sourceUrl) => void loadFiles(files, sourceUrl)"
      @select-document="activateDocument"
      @clear-import-error="importError = ''"
    />
  </div>
</template>

<script lang="ts" setup>
import {computed, defineAsyncComponent, markRaw, onMounted, onUnmounted, reactive, ref, shallowRef, watch} from 'vue';
import browser from 'webextension-polyfill';
import DocumentLanding from './DocumentLanding.vue';
import {
  applyInterfaceFont,
  applyInterfaceReducedMotion,
  BILINGUAL_ARCHIVE_MANIFEST_MIME,
  Config,
  configReady,
  createDocumentHistory,
  createDocumentHistoryCommitter,
  createDocumentImportWorkflow,
  createDocumentTaskState,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_QUICK_SAMPLES,
  documentSegmentsInColumns,
  featureServiceDefinitions,
  filterAvailableTranslationServices,
  filterEnabledTranslationServices,
  getDocumentAcceptAttribute,
  getMultilingualTargetLanguageLabel,
  getPdfWorkspaceMessage,
  loadBilingualArchive,
  loadWorkspaceApi,
  MATERIAL_RESUME_PARAMETER,
  options,
  PDF_MAX_BYTES,
  PPTX_MAX_BYTES,
  READER_ARTICLE_PARAMETER,
  requestConfigPatch,
  RICH_DOCUMENT_MAX_BYTES,
  runtimeConfig,
  subscribeConfig,
  useConfigEditor,
  useDocumentTasks,
  useUiI18n,
  WEB_ARTICLE_PARAMETER,
  withCompositeTranslationServiceOptions,
  withCustomOpenAIServiceOptions,
  type DocumentQueueItem,
  type MaterialSelection,
  type ParsedDocument,
  type PdfWorkspaceMessageKey,
} from '@/src/app/document-translation';
import {buildDocumentConfigPatch} from './model/documentModelOverrides';
import {useDocumentHistory, DOCUMENT_PARSED_VERSION as PARSED_VERSION} from './composables/useDocumentHistory';
import {useDocumentSettingsModel} from './composables/useDocumentSettingsModel';

type WorkspaceApiModule = Awaited<ReturnType<typeof loadWorkspaceApi>>;

interface DocumentWorkspaceExpose {
  captureDocumentMaterialSelection?: (range: Range, quote: string) => MaterialSelection | undefined;
  documentMaterialSelection?: () => MaterialSelection | undefined;
  markDocumentSelection?: (range: Range, kind: 'highlight' | 'underline') => boolean;
  applyMaterialResume?: () => Promise<void>;
  restoreMaterialDocument?: (id: string) => Promise<void>;
  buildRichPreview?: () => unknown;
  startTranslation?: (restart?: boolean) => Promise<void>;
  pauseTranslation?: () => void;
  editSegment?: (id: number, value: string) => void;
  downloadDocument?: (...args: unknown[]) => Promise<void>;
  requestReset?: () => void;
  requestTranslation?: () => void;
  updateDelimitedColumns?: (values: unknown) => void;
  setJitMode?: (enabled: boolean) => void;
  hasUnsavedWork?: boolean | (() => boolean);
  completedSegments?: number;
  progress?: number;
  translationComplete?: boolean;
  handlePageHide?: (persisted: boolean) => void;
  onConfigDisabled?: () => void;
}

const DocumentWorkspace = defineAsyncComponent(() => import('./DocumentWorkspace.vue'));

const documentFeatureDefinition = featureServiceDefinitions.find((item) => item.id === 'document')!;
const config = reactive(new Config());
const {language, t, translateLegacy} = useUiI18n();
const fileInput = ref<HTMLInputElement | null>(null);
const workspaceRef = shallowRef<DocumentWorkspaceExpose | null>(null);
let cachedWorkspaceApi: WorkspaceApiModule | null = null;
async function ensureWorkspaceApi(): Promise<WorkspaceApiModule> {
  cachedWorkspaceApi ??= await loadWorkspaceApi();
  return cachedWorkspaceApi;
}

const documentTasks = useDocumentTasks();
const {
  documentQueue,
  activeDocumentId,
  activeTask,
  parsedDocument,
  translatedSegments,
  confirmedTranslationIds,
  completedCount,
  errorMessage,
} = documentTasks;

const inWorkspace = computed(() => Boolean(parsedDocument.value));
const hydrated = ref(false);
const configSaveError = ref('');
const openingFile = ref(false);
const downloadingPdf = ref(false);
const importProgress = ref('');
const importRatio = ref(0);
const importError = ref('');
const onlinePdfUrl = ref('');
const pasteNotice = ref('');
const pendingMaterialResumeId = ref('');

let pasteNoticeTimer: ReturnType<typeof setTimeout> | undefined;
let nextDocumentId = 0;
let disposed = false;

const colorSchemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
const systemDark = ref(colorSchemeMedia.matches);
const isDark = computed({
  get: () => config.theme === 'dark' ? true : config.theme === 'light' ? false : systemDark.value,
  set: (value: boolean) => { systemDark.value = value; },
});
watch(isDark, dark => {
  window.document?.documentElement?.classList?.toggle('dark', dark);
}, {immediate: true});
watch(() => config.interfaceFont, font => {
  applyInterfaceFont(font);
}, {immediate: true});
watch(() => config.animations, animations => {
  applyInterfaceReducedMotion(animations === false);
}, {immediate: true});

const taskSegments = (item: DocumentQueueItem) => item.document ? documentSegmentsInColumns(item.document, item.delimitedColumns) : [];
const activeSegments = computed(() => activeTask.value ? taskSegments(activeTask.value) : []);
const completedSegments = computed(() => workspaceRef.value?.completedSegments ?? completedCount.value);
const progress = computed(() => workspaceRef.value?.progress ?? (activeSegments.value.length ? Math.floor(completedCount.value / activeSegments.value.length * 100) : 0));
const translationComplete = computed(() => workspaceRef.value?.translationComplete ?? Boolean(activeSegments.value.length && completedCount.value === activeSegments.value.length));
const queueBusy = computed(() => openingFile.value || downloadingPdf.value);

const historyAvailable = typeof indexedDB !== 'undefined';
const history = createDocumentHistory();
const historyCommitter = createDocumentHistoryCommitter<DocumentQueueItem>(async (record, owner) => {
  if (owner.historyVersion === undefined || owner.historyConflict) return false;
  const result = await history.saveChecked(record, owner.historyVersion);
  if (result.status === 'conflict') {
    owner.historyConflict = true;
    if (activeDocumentId.value === owner.id) rememberOpenDocument(null);
    return false;
  }
  if (result.status !== 'saved') {
    owner.historyReadUnavailable = true;
    if (activeDocumentId.value === owner.id) rememberOpenDocument(null);
    return false;
  }
  owner.historyVersion = result.version;
  owner.historyPayloadSkipped = result.payloadSkipped === true;
  if (result.payloadSkipped && activeDocumentId.value === owner.id) rememberOpenDocument(null);
  return true;
});

const materialPrivate = browser.extension?.inIncognitoContext === true;
const {
  historyEntries,
  historyQuery,
  historyLoading,
  historyError,
  historyMutationPending,
  restoring,
  rememberOpenDocument,
  refreshHistory,
  persistHistory,
  updatePdfAnnotations,
  scheduleHistorySave,
  restoreOpenDocument,
  openHistory,
  removeHistory,
  clearHistory,
  historyStatus,
  visibleHistoryItems,
  dispose: disposeHistory,
} = useDocumentHistory({
  historyAvailable,
  history,
  historyCommitter,
  documentQueue,
  activeTask,
  parsedDocument,
  language,
  isDisposed: () => disposed,
  isQueueBusy: () => queueBusy.value,
  taskSegments,
  openHistoryById: (id) => importWorkflow.openHistory(id),
  onBeforeOpenHistory: () => {},
  t,
  translateLegacy,
});

function wsText(key: PdfWorkspaceMessageKey, values?: Record<string, string | number>): string {
  return getPdfWorkspaceMessage(language.value, key, values);
}

function formatPdfImportError(error: unknown): string {
  const key = cachedWorkspaceApi?.classifyPdfImportError(error);
  if (key) return wsText(key);
  return error instanceof Error ? error.message : String(error);
}

function releaseDocumentPreview(document: ParsedDocument | null): void {
  if (document?.binary?.kind === 'pdf') {
    const bytes = document.binary.bytes;
    if (cachedWorkspaceApi) cachedWorkspaceApi.releasePdfDocument(bytes);
  }
}

function activateDocument(item: DocumentQueueItem): void {
  if (!item.document || item.id === activeDocumentId.value) return;
  releaseDocumentPreview(parsedDocument.value);
  activeDocumentId.value = item.id;
  rememberOpenDocument(item.historyReadUnavailable || item.historyConflict || item.historyPayloadSkipped ? null : item.historyId);
}

function selectDocument(item: DocumentQueueItem): void {
  if (!item.document || item.id === activeDocumentId.value) return;
  cancelImport();
  workspaceRef.value?.pauseTranslation?.();
  activateDocument(item);
}

const importWorkflow = createDocumentImportWorkflow({
  parseFile: async (file, parseOptions) => (await ensureWorkspaceApi()).parseDocumentFile(file, parseOptions),
  fetchPdf: async (url, fetchOptions) => (await ensureWorkspaceApi()).fetchOnlinePdf(url, fetchOptions),
  history: historyAvailable ? history : null,
  parsedVersion: PARSED_VERSION,
  formatError: formatPdfImportError,
  createTask: (file, sourceUrl) => ({...createDocumentTaskState(), id: ++nextDocumentId, name: file.name, sourceUrl}),
  appendTask: (item, select) => {
    if (item.document) item.document = markRaw(item.document);
    if (item.originalFile) item.originalFile = markRaw(item.originalFile);
    documentQueue.value.push(item);
    if (item.error && !item.document && !inWorkspace.value) {
      importError.value = item.error;
    }
    if (select) {
      activateDocument(documentQueue.value[documentQueue.value.length - 1]);
    }
  },
  releaseDocument: releaseDocumentPreview,
  onStart: () => {
    importError.value = '';
    importProgress.value = '';
    importRatio.value = 0;
  },
  onPhase: phase => {
    openingFile.value = phase === 'reading';
    downloadingPdf.value = phase === 'downloading';
    importProgress.value = phase === 'downloading' ? t('document.pdfReading.downloading') : '';
  },
  onReadProgress: ({completed, total}) => {
    importProgress.value = t('document.pdfReading.importPages', {completed, total});
    importRatio.value = total ? completed / total : 0;
  },
  onDownloadProgress: ({received, total}) => {
    const size = (received / 1024 / 1024).toFixed(1);
    importRatio.value = total ? received / total : 0;
    importProgress.value = total
      ? t('document.pdfReading.downloadProgress', {size, percent: Math.round(received / total * 100)})
      : t('document.pdfReading.downloadBytes', {size});
  },
  onOnlineError: error => { importError.value = formatPdfImportError(error); },
  onHistoryUnavailable: () => { importError.value = t('document.historyOpenUnavailable'); },
  onFinished: () => { persistHistory(); },
  onHistoryMissing: refreshHistory,
});

async function retryDocumentHistory(): Promise<void> {
  const item = activeTask.value;
  if (queueBusy.value || !(item?.historyReadUnavailable || item?.historyConflict)) return;
  const file = item.originalFile ?? (item.bytes ? new File([item.bytes.slice().buffer as ArrayBuffer], item.name, {type: item.mimeType || ''}) : undefined);
  if (!file) return;
  await importWorkflow.loadFiles([file], item.sourceUrl);
}

const configEditor = useConfigEditor({
  copySnapshot: value => JSON.parse(JSON.stringify(value)) as Config,
  readDraft: () => config,
  writeDraft: snapshot => {
    Object.assign(config, snapshot);
    if (!config.on) workspaceRef.value?.onConfigDisabled?.();
  },
  saveDraft: (value, previous) => {
    const patch = buildDocumentConfigPatch(value, previous, runtimeConfig);
    return Object.keys(patch).length === 0 ? Promise.resolve()
      : requestConfigPatch(patch, browser.runtime.sendMessage.bind(browser.runtime));
  },
  subscribe: subscribeConfig,
  ready: configReady,
  readAuthority: () => runtimeConfig,
  flush: 'post',
  onEdited: () => {},
  onSaved: () => { configSaveError.value = ''; },
  onSaveError: () => { configSaveError.value = wsText('workspace.config.saveFailed'); },
  onReady: () => { hydrated.value = true; },
  onReadyError: () => { configSaveError.value = t('document.config.loadFailed'); },
});

const accept = getDocumentAcceptAttribute();
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
const landingSizeLimitText = computed(() => t('document.landing.sizeLimitTiered', {
  pdf: megabytes(PDF_MAX_BYTES),
  presentation: megabytes(PPTX_MAX_BYTES),
  rich: megabytes(RICH_DOCUMENT_MAX_BYTES),
  text: megabytes(DOCUMENT_MAX_BYTES),
}));

const serviceOptions = computed(() => filterEnabledTranslationServices(filterAvailableTranslationServices(withCompositeTranslationServiceOptions(withCustomOpenAIServiceOptions(
  options.services,
  config.customOpenAIProviders,
  config.customScriptProviders,
), config.compositeTranslationProviders)).filter((item: any) => !item.disabled).map((item: any) => ({
  ...item,
  label: translateLegacy(item.label),
  description: item.description ? translateLegacy(item.description) : item.description,
})), config.disabledTranslationServices));

function mapMultilingualLanguageOptions(
  items: readonly {value: string; label: string}[],
  lang: Parameters<typeof getMultilingualTargetLanguageLabel>[2],
  keepAutoLegacy = false,
) {
  return items.map(item => ({
    value: item.value,
    label: keepAutoLegacy && item.value === 'auto'
      ? translateLegacy(item.label)
      : getMultilingualTargetLanguageLabel(item.value, item.label, lang),
  }));
}

const localizedDialogSourceOptions = computed(() => mapMultilingualLanguageOptions(options.from, language.value, true));
const localizedDialogTargetOptions = computed(() => mapMultilingualLanguageOptions(options.to, language.value));

const {
  effectiveDocumentService,
  unavailableDocumentServiceLabel,
  followDefaultLabel,
  documentServiceUnavailableMessage,
  documentIsCustomOpenAIProvider,
  documentUsesModel,
  documentModelOptions,
  documentDefaultModelLabel,
  selectedDocumentModelSelection,
  selectedDocumentModel,
  documentSupportsGlossary,
  credentialWarning,
} = useDocumentSettingsModel({
  config,
  documentFeatureDefinition,
  serviceOptions: computed(() => serviceOptions.value),
  documentAIContextOverride: ref<boolean | null>(null),
  clearRequestEvidence: () => {},
  t,
  translateLegacy,
});

const landingPresetStatus = computed<'ready' | 'warning' | 'paused'>(() =>
  !config.on ? 'paused' : credentialWarning.value ? 'warning' : 'ready',
);
const landingServiceDisplay = computed(() => {
  const service = serviceOptions.value.find(item => item.value === effectiveDocumentService.value)?.label
    || unavailableDocumentServiceLabel.value
    || effectiveDocumentService.value;
  return documentUsesModel.value && selectedDocumentModel.value ? `${service} · ${selectedDocumentModel.value}` : service;
});
const landingLanguageDisplay = computed(() => {
  const fromOpt = options.from.find(item => item.value === config.from);
  const toOpt = options.to.find(item => item.value === config.to);
  const fromLabel = fromOpt ? translateLegacy(fromOpt.label) : config.from;
  const toLabel = toOpt ? translateLegacy(toOpt.label) : config.to;
  return `${fromLabel} → ${toLabel}`;
});
const landingPresetTooltip = computed(() => {
  const statusKey = landingPresetStatus.value === 'paused'
    ? 'document.landing.presetPaused'
    : landingPresetStatus.value === 'warning'
      ? 'document.landing.presetNeedsSetup'
      : 'document.landing.presetReady';
  return `${t(statusKey)} · ${landingServiceDisplay.value} · ${landingLanguageDisplay.value}`;
});

function showPasteNotice(message: string): void {
  clearTimeout(pasteNoticeTimer);
  pasteNotice.value = message;
  pasteNoticeTimer = setTimeout(() => {
    pasteNoticeTimer = undefined;
    pasteNotice.value = '';
  }, 3000);
}

function openFilePicker(): void {
  fileInput.value?.click();
}

function handleFileInput(event: Event): void {
  const input = event.target as HTMLInputElement;
  void loadFiles(Array.from(input.files || []));
  input.value = '';
}

async function loadSample(sample: (typeof DOCUMENT_QUICK_SAMPLES)[number]): Promise<void> {
  await loadFiles([new File([sample.content], sample.name, {type: 'text/plain;charset=utf-8'})]);
}

async function loadFiles(files: File[], sourceUrl?: string): Promise<void> {
  if (disposed || queueBusy.value || !files.length) return;
  const remaining: File[] = [];
  for (const file of files) {
    if (/\.(?:html|htm)$/iu.test(file.name)) {
      try {
        const text = await file.text();
        if (disposed) return;
        if (text.includes(BILINGUAL_ARCHIVE_MANIFEST_MIME)) {
          const {restoreDocumentFromBilingualArchive} = await loadBilingualArchive();
          if (disposed) return;
          const restored = restoreDocumentFromBilingualArchive(text, file.name);
          if (restored) {
            const task = {
              ...createDocumentTaskState(),
              id: ++nextDocumentId,
              name: restored.document.fileName,
              sourceUrl: restored.manifest.sourceUrl ?? sourceUrl,
              document: markRaw(restored.document),
              originalFile: markRaw(file),
              translations: [...restored.translations],
            };
            documentQueue.value.push(task);
            activateDocument(documentQueue.value[documentQueue.value.length - 1]);
            continue;
          }
        }
      } catch {
        // 非双语归档或读取失败时交由常规导入管线处理。
      }
    }
    remaining.push(file);
  }
  if (remaining.length) await importWorkflow.loadFiles(remaining, sourceUrl);
}

function cancelImport(): void {
  importWorkflow.cancel();
  openingFile.value = false;
  downloadingPdf.value = false;
}

async function openOnlinePdf(): Promise<void> {
  if (disposed || queueBusy.value) return;
  await importWorkflow.openOnlinePdf(onlinePdfUrl.value);
}

function handleGlobalPaste(event: ClipboardEvent): void {
  if (disposed || inWorkspace.value || queueBusy.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.('input, textarea, select, [contenteditable]')) return;
  const data = event.clipboardData;
  if (!data) return;
  if (data.files && data.files.length > 0) {
    event.preventDefault();
    showPasteNotice(t('document.landing.pastedFile'));
    void loadFiles(Array.from(data.files));
    return;
  }
  const text = data.getData('text/plain')?.trim();
  if (!text) return;
  if (/^https?:\/\/\S+$/iu.test(text)) {
    event.preventDefault();
    onlinePdfUrl.value = text;
    showPasteNotice(t('document.landing.pastedUrl'));
    void openOnlinePdf();
    return;
  }
  event.preventDefault();
  showPasteNotice(t('document.landing.pastedText'));
  void loadFiles([new File([text], t('document.landing.pastedFileName'), {type: 'text/plain;charset=utf-8'})]);
}

function resetDocument(): void {
  const hadDocument = Boolean(parsedDocument.value);
  persistHistory();
  cancelImport();
  workspaceRef.value?.handlePageHide?.(false);
  releaseDocumentPreview(parsedDocument.value);
  documentQueue.value.forEach(item => releaseDocumentPreview(item.document));
  configEditor.invalidateFeedback();
  documentTasks.clear();
  rememberOpenDocument(null);
  openingFile.value = false;
  downloadingPdf.value = false;
  importProgress.value = '';
  importRatio.value = 0;
  pendingMaterialResumeId.value = '';
  if (hadDocument && historyAvailable && !disposed) void refreshHistory();
}

function applyTheme(): void {
  systemDark.value = colorSchemeMedia.matches;
}

function isWorkspaceUnsaved(): boolean {
  const value = workspaceRef.value?.hasUnsavedWork;
  return typeof value === 'function' ? Boolean(value()) : Boolean(value);
}

function handlePageHide(event: Event): void {
  const persisted = (event as PageTransitionEvent).persisted === true;
  if (persisted) {
    workspaceRef.value?.handlePageHide?.(true);
    persistHistory();
    return;
  }
  resetDocument();
}

function guardBeforeUnload(event: BeforeUnloadEvent): void {
  if (!openingFile.value && !downloadingPdf.value && !isWorkspaceUnsaved()) return;
  event.preventDefault();
  event.returnValue = '';
}

async function openGeneralSettings(): Promise<void> {
  await browser.tabs.create({url: `${browser.runtime.getURL('options.html')}#settings-general`});
}

async function openSettings(): Promise<void> {
  await browser.tabs.create({url: `${browser.runtime.getURL('options.html')}#settings-services`});
}

async function openStashedReaderArticle(id: string): Promise<void> {
  const response = await browser.runtime.sendMessage({type: 'takeReaderArticle', id}).catch(() => undefined) as {payload?: unknown} | undefined;
  const ws = await ensureWorkspaceApi();
  if (disposed) return;
  const payload = ws.normalizeReaderArticlePayload(response?.payload);
  if (!payload) {
    importError.value = t('readerMode.openUnavailable');
    return;
  }
  await importWorkflow.loadFiles([ws.createReaderArticleFile(payload)], payload.url);
}

async function restoreMaterialDocument(materialId: string): Promise<void> {
  if (workspaceRef.value?.restoreMaterialDocument) {
    await workspaceRef.value.restoreMaterialDocument(materialId);
    return;
  }
  restoring.value = true;
  try {
    const ws = await ensureWorkspaceApi();
    if (disposed) return;
    const record = await ws.materialGet(materialId);
    if (disposed) return;
    if (!record || record.kind !== 'document' || !record.source.fingerprint) {
      importError.value = '材料已移除或文档来源不完整，请从学习工作区检查。';
      return;
    }
    pendingMaterialResumeId.value = materialId;
    const loaded = await history.loadChecked(record.source.fingerprint);
    if (disposed) return;
    if (loaded.status === 'unavailable') {
      importError.value = t('document.historyOpenUnavailable');
      return;
    }
    if (!loaded.record) {
      importError.value = '本机文件记录已移除。请选择原文件，FluentRead 会按内容指纹找回阅读位置与学习记录。';
      return;
    }
    await openHistory(loaded.record);
  } catch (error) {
    if (!disposed) {
      importError.value = error instanceof Error ? error.message : '恢复材料失败，请重新打开或选择原文件。';
    }
  } finally {
    if (!disposed) restoring.value = false;
  }
}

onMounted(() => {
  colorSchemeMedia.addEventListener?.('change', applyTheme);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('beforeunload', guardBeforeUnload);
  window.addEventListener('paste', handleGlobalPaste);
  void refreshHistory();
  let materialUrl: URL | undefined;
  try { materialUrl = new URL(window.location.href); } catch { /* 仅在完整浏览器页面解析启动参数。 */ }
  const materialId = materialUrl?.searchParams.get(MATERIAL_RESUME_PARAMETER);
  if (materialUrl && materialId && !materialPrivate) {
    materialUrl.searchParams.delete(MATERIAL_RESUME_PARAMETER);
    window.history.replaceState(window.history.state, '', materialUrl.href);
    void restoreMaterialDocument(materialId);
    return;
  }
  const articleId = materialUrl?.searchParams.get(WEB_ARTICLE_PARAMETER);
  if (articleId && /^[a-f0-9]{32}$/u.test(articleId)) {
    void importWorkflow.openHistory(articleId).then(() => {
      if (!disposed && !activeTask.value && !importError.value) importError.value = t('document.historyOpenUnavailable');
    });
    return;
  }
  const readerId = materialUrl?.searchParams.get(READER_ARTICLE_PARAMETER);
  if (materialUrl && readerId) {
    materialUrl.searchParams.delete(READER_ARTICLE_PARAMETER);
    window.history.replaceState(window.history.state, '', materialUrl.href);
    void openStashedReaderArticle(readerId);
    return;
  }
  const hash = window.location.hash || '';
  if (hash && hash !== '#') {
    void ensureWorkspaceApi().then(ws => {
      if (disposed) return;
      const source = ws.readPdfSourceFragment(hash);
      if (source) {
        onlinePdfUrl.value = source;
        void openOnlinePdf();
      } else {
        void restoreOpenDocument();
      }
    });
  } else {
    void restoreOpenDocument();
  }
});

onUnmounted(() => {
  disposed = true;
  clearTimeout(pasteNoticeTimer);
  pasteNoticeTimer = undefined;
  disposeHistory();
  configEditor.dispose();
  importWorkflow.dispose();
  resetDocument();
  window.document?.documentElement?.classList?.remove('dark');
  colorSchemeMedia.removeEventListener?.('change', applyTheme);
  window.removeEventListener('pagehide', handlePageHide);
  window.removeEventListener('beforeunload', guardBeforeUnload);
  window.removeEventListener('paste', handleGlobalPaste);
});

const captureDocumentMaterialSelection = (range: Range, quote: string): MaterialSelection | undefined =>
  workspaceRef.value?.captureDocumentMaterialSelection?.(range, quote);
const documentMaterialSelection = (): MaterialSelection | undefined =>
  workspaceRef.value?.documentMaterialSelection?.();
const markDocumentSelection = (range: Range, kind: 'highlight' | 'underline'): boolean =>
  workspaceRef.value?.markDocumentSelection?.(range, kind) ?? false;
const applyMaterialResume = async (): Promise<void> => {
  await workspaceRef.value?.applyMaterialResume?.();
};
const buildRichPreview = (): unknown => workspaceRef.value?.buildRichPreview?.();
const editSegment = (id: number, value: string): void => {
  workspaceRef.value?.editSegment?.(id, value);
};
const startTranslation = async (restart = false): Promise<void> => {
  await workspaceRef.value?.startTranslation?.(restart);
};
const pauseTranslation = (): void => {
  workspaceRef.value?.pauseTranslation?.();
};
const downloadDocument = async (...args: unknown[]): Promise<void> => {
  await workspaceRef.value?.downloadDocument?.(...args);
};
const requestReset = (): void => {
  workspaceRef.value?.requestReset?.();
};
const requestTranslation = (): void => {
  workspaceRef.value?.requestTranslation?.();
};
const updateDelimitedColumns = (values: unknown): void => {
  workspaceRef.value?.updateDelimitedColumns?.(values);
};

defineExpose({
  captureDocumentMaterialSelection,
  documentMaterialSelection,
  markDocumentSelection,
  applyMaterialResume,
  restoreMaterialDocument,
  historyStatus,
  buildRichPreview,
  translatedSegments,
  confirmedTranslationIds,
  completedSegments,
  progress,
  translationComplete,
  editSegment,
  startTranslation,
  pauseTranslation,
  downloadDocument,
  requestReset,
  requestTranslation,
  selectDocument,
  updateDelimitedColumns,
});
</script>
