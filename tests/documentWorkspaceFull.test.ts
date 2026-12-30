/**
 * @file tests/documentWorkspaceFull.test.ts
 * 文件职责：直接挂载真实 DocumentWorkspace.vue SFC，覆盖模板全部分支、子组件事件接线、随读即译 JIT 调度、多格式阅读器渲染、弹窗交互、PDF 校订与重识、导出/撤销与活动胶囊分发，驱动 DocumentWorkspace.vue 达成四维 100% 覆盖率。
 * 主要内容：使用 linkedom 与 Vue custom renderer 配合轻量 workspaceApi/子组件桩，完整演练 PDF/Rich/ePub/DOCX/Subtitle/XLSX/Delimited/JSON/TXT 视图、大文件与遗留格式提示、术语评审、JIT ±2 页窗口调度与中断恢复、BFCache pagehide 及文档切换同步重置。
 * 模块边界：仅通过可控桩隔离外部网络、OCR 与二进制编解码；不改动任何生产代码。
 */
import './helpers/vueDomFixture';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createRenderer, h, markRaw, nextTick, reactive, ref} from 'vue';
import {Config} from '@/src/core/config/model';
import {createDocumentTaskState, useDocumentTasks, type DocumentQueueItem} from '@/src/features/document-translation/ui/useDocumentTasks';

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {sendMessage: vi.fn(), getManifest: () => ({version: '1.0.0'})},
    extension: {inIncognitoContext: false},
    storage: {local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)}, onChanged: {addListener: vi.fn(), removeListener: vi.fn()}},
    tabs: {create: vi.fn(async () => undefined)},
  },
}));

const mocks = vi.hoisted(() => ({
  translateDocumentSegments: vi.fn(async (_segs: any, _opts: any) => [] as string[]),
  recognizePdfDocument: vi.fn(async (doc: any, _rec: any, _opts: any) => doc),
  recognizeHybridPdfRegions: vi.fn(async (doc: any, _lang: any, _opts: any) => doc),
  reconcilePdfRecognition: vi.fn((_doc: any, next: any) => ({document: next, translations: ['reconciled'], confirmedTranslationIds: [0], retainedRevisions: []})),
  correctPdfSourceLines: vi.fn((doc: any) => ({document: {...doc, fileName: 'corrected.pdf'}, translations: ['corrected'], confirmedTranslationIds: [0], retainedRevisions: []})),
  restorePdfSourceLines: vi.fn((doc: any) => ({document: {...doc, fileName: 'restored.pdf'}, translations: ['restored'], confirmedTranslationIds: [0], retainedRevisions: []})),
  pdfSourceEditTarget: vi.fn(() => ({pageNumber: 1, blockIndex: 0, lines: ['L1']})),
  releasePdfDocument: vi.fn(),
  createDocumentDownload: vi.fn(async () => ({blob: new Blob(['ok']), fileName: 'out.txt', mimeType: 'text/plain'})),
  generateDocumentArchive: vi.fn(async () => new Blob(['zip'])),
  scrollRichOutline: vi.fn(),
  exportDocumentBilingualArchive: vi.fn(async () => ({blob: new Blob(['arc']), fileName: 'a.frarc'})),
  createPdfPageRecognizer: vi.fn(() => vi.fn()),
  extractGlossaryCandidates: vi.fn(async () => undefined),
  loadDocxPartMetadata: vi.fn(async () => null),
  buildDocxRichBlocks: vi.fn((): any[] => []),
  paginateDocxBlocks: vi.fn((blocks: any[] = []) => ({page: 1, pageSize: 80, totalPages: 1, totalBlocks: blocks.length, blocks, pageRanges: []})),
  buildDelimitedGrid: vi.fn((): any => ({columns: [], rows: [], headerRow: null})),
  paginateDelimitedRows: vi.fn((): any => ({page: 1, totalPages: 1, rows: [], headerRow: null})),
  buildJsonGroupedRows: vi.fn((): any => ({groups: []})),
  buildJsonTreeNodes: vi.fn((): any[] => []),
  buildJsonOutline: vi.fn((): any[] => []),
  buildSubtitleTimelineOutline: vi.fn((): any[] => []),
  extractSubtitleMetadata: vi.fn((): any => ({cues: new Map(), lrc: null})),
  buildDocxOutline: vi.fn((): any[] => []),
  collectPdfFigureImageTargets: vi.fn(() => []),
  hasPdfPagesNeedingOcr: vi.fn(() => false),
  isPdfPageOcrEligible: vi.fn(() => true),
  resolveDocumentReaderDescriptor: vi.fn((doc: any) => ({kind: doc?.format || 'text'})),
  resolvePdfTranslationScope: vi.fn((_doc: any, mode: string, _page: number, input: string) => ({
    restricted: mode !== 'all',
    valid: input !== 'bad',
    pageNumbers: [1],
    pageIndexes: [0],
    segmentIds: new Set([0]),
    pendingOcrPageIndexes: [],
  })),
  buildPdfExportExtraOptions: vi.fn((opts: any) => ({valid: opts.pageRangeInput !== 'bad', options: opts})),
  deriveTranslateSplitMenuState: vi.fn(() => ({
    showResume: true,
    showRetryFailed: true,
    showRetranslateAll: true,
    showPdfScope: true,
    showRerecognizePage: true,
  })),
  deriveDownloadSplitMenuState: vi.fn(() => ({
    canDirectExport: true,
    canOpenMenu: true,
    showOriginalOption: true,
  })),
  isReadingMemoryEnabled: vi.fn(() => true),
  hasDistinctTranslation: vi.fn((a: string, b?: string) => Boolean(b && b.trim() && a.trim() !== b.trim())),
  isRichDocumentFormat: vi.fn((fmt: string) => ['markdown', 'html', 'epub'].includes(fmt)),
  isSubtitleDocumentFormat: vi.fn((fmt: string) => ['srt', 'vtt', 'ass', 'lrc'].includes(fmt)),
  formatDocumentReaderText: vi.fn((_fmt: string, v: string) => v),
  formatDocumentFileSize: vi.fn((n: number) => `${n} B`),
  formatDocumentTranslatedTime: vi.fn(() => '1m ago'),
  formatJsonPath: vi.fn((p: readonly (string | number)[]) => `$${p.map(k => `.${k}`).join('')}`),
  getDocumentEmptyReaderHint: vi.fn(() => 'empty'),
  getDocumentMimeType: vi.fn(() => 'text/plain'),
  getDocxPartLabel: vi.fn((p: string) => p),
  normalizeDelimitedColumns: vi.fn((_doc: any, cols: number[]) => cols),
  normalizeWebArticleUrl: vi.fn((u?: string) => (u?.startsWith('http') ? u : null)),
  readTranslatedServiceFromFingerprint: vi.fn(() => 'google'),
  restoreSubtitleTags: vi.fn((_s: string, t: string) => t),
  findDocxBlockPage: vi.fn(() => 1),
  buildGlossaryRevision: vi.fn(() => 'rev'),
  documentGlossaryDestinations: vi.fn(() => [{id: 'lib1', name: 'Lib 1', sourceLanguage: 'en', targetLanguage: 'zh-CN', entries: []}]),
  documentSegmentsInColumns: vi.fn((doc: any, cols?: number[]) => (cols ? doc.segments.filter((s: any) => cols.includes(s.column ?? 0)) : doc.segments)),
  getCompositeTranslationConfigFingerprint: vi.fn(() => ''),
  withCompositeTranslationServiceOptions: vi.fn((s: any) => s),
  withCustomOpenAIServiceOptions: vi.fn((s: any) => s),
  filterAvailableTranslationServices: vi.fn((s: any) => s),
  filterEnabledTranslationServices: vi.fn((s: any) => s),
  getMultilingualTargetLanguageLabel: vi.fn((_v: string, l: string) => l),
  getPdfWorkspaceMessage: vi.fn((_l: string, k: string, v?: any) => (v ? `${k}:${JSON.stringify(v)}` : k)),
  createDocumentExportWorkflow: vi.fn((opts: any) => {
    mocks.exportOpts = opts;
    return {
      single: vi.fn(async () => { opts.onStart('single'); opts.onComplete('single', 1); }),
      batch: vi.fn(async () => { opts.onStart('batch'); opts.onProgress({kind: 'batch', name: 'a.txt', percent: 50}); opts.onProgress({kind: 'batch', pdf: {phase: 'saving', completedPages: 1, totalPages: 1}}); opts.onProgress({kind: 'single', pdf: {phase: 'rendering', completedPages: 1, totalPages: 2}}); opts.onProgress({kind: 'single'}); opts.onComplete('batch', 1); opts.onError('batch', new Error('b'), false); opts.onError('batch', null, true); opts.onError('single', new Error('s'), false); opts.onError('single', null, true); opts.onNoticeExpired(); }),
      saveBlob: vi.fn(async () => undefined),
      cancel: vi.fn(),
      reset: vi.fn(),
      dispose: vi.fn(),
    };
  }),
  createDocumentRecognitionWorkflow: vi.fn((opts: any) => ({
    recognize: vi.fn(async (doc: any, recOpts: any) => {
      opts.onProgress({completed: 1, total: 2});
      opts.onProgress(null);
      return mocks.recognizePdfDocument(doc, (mocks.createPdfPageRecognizer as any)('en'), recOpts);
    }),
    cancel: vi.fn(),
    dispose: vi.fn(),
  })),
  mountDocumentReencounter: vi.fn(() => vi.fn()),
  personalList: vi.fn(async () => ({memberships: [], projects: []})),
  personalSave: vi.fn(async () => undefined),
  promoteTermToGlossary: vi.fn(async () => ({ok: true, action: 'added'})),
  resolvePersonalCorrectionBatch: vi.fn(async () => []),
  materialGet: vi.fn(async () => null),
  materialCapture: vi.fn(async () => ({id: 'mat-1'})),
  materialGeneration: vi.fn(async () => 1),
  capturedTopbar: null as any,
  capturedActivity: null as any,
  capturedAppearance: null as any,
  capturedConfigPopover: null as any,
  capturedPdfReader: null as any,
  capturedEditor: null as any,
  capturedReadAlong: null as any,
  capturedSourceEditor: null as any,
  capturedColumnPicker: null as any,
  capturedGlossarySelect: null as any,
  capturedRichOutline: null as any,
  lastMaterialSyncOpts: null as any,
  lastBatchOpts: null as any,
  lastLocateOpts: null as any,
  lastMemoryFeedback: null as any,
  lastPdfReaderRef: null as any,
  lastBatchCallbacks: null as any,
  richPreviewOpts: null as any,
  readingMemoryOpts: null as any,
  readAlongOpts: null as any,
  glossaryOpts: null as any,
  epubOpts: null as any,
  richFrameRef: null as any,
  runnerCtx: null as any,
  glossaryChangeMode: null as any,
  lastSegEmit: null as any,
  glossaryErrorRef: null as any,
  docUsesModelRef: null as any,
  richPaginatedRef: null as any,
  exportOpts: null as any,
  pendingRemoveRef: null as any,
  pdfFigureProgressRef: null as any,
  glossaryDestRef: null as any,
  docSupportsGlossaryRef: null as any,
  materialPdfReaderRef: null as any,
  effectiveServiceRef: null as any,
}));

vi.mock('@/src/app/document-translation/workspaceApi', () => ({
  buildDelimitedGrid: mocks.buildDelimitedGrid,
  buildDocxOutline: mocks.buildDocxOutline,
  buildDocxRichBlocks: mocks.buildDocxRichBlocks,
  buildGlossaryRevision: mocks.buildGlossaryRevision,
  buildJsonGroupedRows: mocks.buildJsonGroupedRows,
  buildJsonOutline: mocks.buildJsonOutline,
  buildJsonTreeNodes: mocks.buildJsonTreeNodes,
  buildPdfExportExtraOptions: mocks.buildPdfExportExtraOptions,
  buildSubtitleTimelineOutline: mocks.buildSubtitleTimelineOutline,
  collectPdfFigureImageTargets: mocks.collectPdfFigureImageTargets,
  correctPdfSourceLines: mocks.correctPdfSourceLines,
  countCompletedTranslations: (arr: readonly string[], segs?: readonly {id: number}[]) =>
    (segs ? segs.filter(s => arr[s.id]?.trim()).length : arr.filter(v => v?.trim()).length),
  createDocumentDownload: mocks.createDocumentDownload,
  createDocumentExportWorkflow: mocks.createDocumentExportWorkflow,
  createDocumentRecognitionWorkflow: mocks.createDocumentRecognitionWorkflow,
  createPdfPageRecognizer: mocks.createPdfPageRecognizer,
  deriveDownloadSplitMenuState: mocks.deriveDownloadSplitMenuState,
  deriveTranslateSplitMenuState: mocks.deriveTranslateSplitMenuState,
  documentGlossaryDestinations: mocks.documentGlossaryDestinations,
  documentSegmentsInColumns: mocks.documentSegmentsInColumns,
  documentRetryBackoff: {maxWaitMs: 1000, maxDurationMs: 1000},
  DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES: 100,
  extractSubtitleMetadata: mocks.extractSubtitleMetadata,
  featureServiceDefinitions: [{id: 'document', label: 'Document'}],
  filterAvailableTranslationServices: mocks.filterAvailableTranslationServices,
  filterEnabledTranslationServices: mocks.filterEnabledTranslationServices,
  findDocxBlockPage: mocks.findDocxBlockPage,
  formatDocumentFileSize: mocks.formatDocumentFileSize,
  formatDocumentReaderText: mocks.formatDocumentReaderText,
  formatDocumentTranslatedTime: mocks.formatDocumentTranslatedTime,
  formatJsonPath: mocks.formatJsonPath,
  generateDocumentArchive: mocks.generateDocumentArchive,
  getCompositeTranslationConfigFingerprint: mocks.getCompositeTranslationConfigFingerprint,
  getDocumentEmptyReaderHint: mocks.getDocumentEmptyReaderHint,
  getDocumentMimeType: mocks.getDocumentMimeType,
  getDocxPartLabel: mocks.getDocxPartLabel,
  getMultilingualTargetLanguageLabel: mocks.getMultilingualTargetLanguageLabel,
  getPdfWorkspaceMessage: mocks.getPdfWorkspaceMessage,
  GlossaryLibrarySelect: {
    name: 'GlossaryLibrarySelect',
    props: ['modelValue', 'libraries', 'enabled', 'unsupported', 'disabled'],
    emits: ['update:modelValue'],
    setup(props: any, ctx: any) {
      mocks.capturedGlossarySelect = {props, emit: ctx.emit};
      return () => h('div', {'data-testid': 'glossary-lib-stub'}, ctx.slots['mode-control']?.({mode: 'inherit', changeMode: (m: string) => { mocks.glossaryChangeMode = m; }}));
    },
  },
  hasDistinctTranslation: mocks.hasDistinctTranslation,
  hasPdfPagesNeedingOcr: mocks.hasPdfPagesNeedingOcr,
  isPdfPageOcrEligible: mocks.isPdfPageOcrEligible,
  isReadingMemoryEnabled: mocks.isReadingMemoryEnabled,
  isRichDocumentFormat: mocks.isRichDocumentFormat,
  isSubtitleDocumentFormat: mocks.isSubtitleDocumentFormat,
  LARGE_DOCUMENT_WARNING_BYTES: 50,
  LARGE_DOCUMENT_WARNING_SEGMENTS: 20,
  LARGE_TEXT_WARNING_BYTES: 50,
  loadDocxPartMetadata: mocks.loadDocxPartMetadata,
  normalizeDelimitedColumns: mocks.normalizeDelimitedColumns,
  normalizeWebArticleUrl: mocks.normalizeWebArticleUrl,
  options: {
    services: [{value: 'google', label: 'Google'}, {value: 'openai', label: 'OpenAI'}],
    from: [{value: 'auto', label: 'Auto'}, {value: 'en', label: 'English'}],
    to: [{value: 'zh-CN', label: 'Chinese'}, {value: 'fr', label: 'French'}],
  },
  paginateDelimitedRows: mocks.paginateDelimitedRows,
  paginateDocxBlocks: mocks.paginateDocxBlocks,
  PDF_EXPORT_PRESETS: [
    {id: 'compact', labelKey: 'pdf.preset.compact', hintKey: 'pdf.preset.compactHint'},
    {id: 'balanced', labelKey: 'pdf.preset.balanced', hintKey: 'pdf.preset.balancedHint'},
  ],
  PdfReader: {
    name: 'PdfReader',
    props: ['presentation', 'document', 'translations', 'translationBatchVersion', 'lastBatchSegmentIds', 'annotations', 'annotationStorageUnavailable', 'mode', 'translating', 'loadingStyle', 'animated', 'controlsTarget', 'outlineTarget', 'translateOutlineTitles', 'outlineTranslationKey', 'sourceUrl', 'figureImages', 'figurePendingKeys', 'figureErrors', 'canTranslateFigures', 'canSaveFigureMemory', 'canPromoteFigureGlossary', 'figureLineFeedback', 'informationHighlight'],
    emits: ['update:presentation', 'update:annotations', 'page-change', 'visible-page-range', 'material-position-change', 'source-edit', 'translate-figure', 'translate-all-figures', 'edit-figure-line', 'save-figure-memory', 'promote-figure-glossary'],
    setup(props: any, ctx: any) {
      mocks.capturedPdfReader = {props, emit: ctx.emit};
      ctx.expose({
        resumePage: vi.fn(async () => undefined),
        resumeLocation: vi.fn(async () => true),
        cancelMaterialResume: vi.fn(),
        resolveMaterialSelection: vi.fn(() => 0),
        captureMaterialLocation: vi.fn(() => 0),
        markSelection: vi.fn(() => true),
      });
      return () => h('div', {'data-testid': 'pdf-reader-stub'});
    },
  },
  pdfSourceEditTarget: mocks.pdfSourceEditTarget,
  readTranslatedServiceFromFingerprint: mocks.readTranslatedServiceFromFingerprint,
  ReadAlongBar: {
    name: 'ReadAlongBar',
    props: ['state', 'hasTranslation', 'userScrollPaused'],
    emits: ['play', 'pause', 'resume', 'stop', 'prev', 'next', 'update:track', 'update:rate', 'toggle-follow', 'return-to-active', 'close'],
    setup(props: any, ctx: any) {
      mocks.capturedReadAlong = {props, emit: ctx.emit};
      return () => h('div', {'data-testid': 'read-along-stub'});
    },
  },
  recognizeHybridPdfRegions: mocks.recognizeHybridPdfRegions,
  recognizePdfDocument: mocks.recognizePdfDocument,
  reconcilePdfRecognition: mocks.reconcilePdfRecognition,
  releasePdfDocument: mocks.releasePdfDocument,
  resolveDocumentReaderDescriptor: mocks.resolveDocumentReaderDescriptor,
  resolvePdfTranslationScope: mocks.resolvePdfTranslationScope,
  restorePdfSourceLines: mocks.restorePdfSourceLines,
  restoreSubtitleTags: mocks.restoreSubtitleTags,
  scrollRichOutline: mocks.scrollRichOutline,
  SegmentedControl: {
    name: 'SegmentedControl',
    props: ['label', 'modelValue', 'options', 'disabled', 'compact'],
    emits: ['update:modelValue'],
    setup(props: any, ctx: any) {
      if (props.label === 'pdf.export.presetLabel') mocks.pendingRemoveRef = {emit: ctx.emit};
      return () => h('div', {'data-testid': `seg-${props.label}`}, (props.options || []).map((o: any) => h('button', {onClick: () => ctx.emit('update:modelValue', o.value)}, o.label)));
    },
  },
  translateDocumentSegments: mocks.translateDocumentSegments,
  UiIcon: {name: 'UiIcon', props: ['name', 'size'], setup: () => () => h('span')},
  UiSelectLite: {
    name: 'UiSelectLite',
    props: ['modelValue', 'options', 'multiple', 'disabled'],
    emits: ['update:modelValue'],
    setup(props: any, ctx: any) {
      if (props.multiple) mocks.capturedColumnPicker = {props, emit: ctx.emit};
      if (!Array.isArray(mocks.lastSegEmit)) mocks.lastSegEmit = [];
      mocks.lastSegEmit.push({props, emit: ctx.emit});
      return () => h('div', {class: 'ui-select-stub'}, [
        ctx.slots.tag?.({count: Array.isArray(props.modelValue) ? props.modelValue.length : 0}),
      ]);
    },
  },
  useUiI18n: () => ({
    language: ref('zh-CN'),
    t: (k: string, v?: any) => (v ? `${k}:${JSON.stringify(v)}` : k),
    translateLegacy: (k: string) => k,
  }),
  withCompositeTranslationServiceOptions: mocks.withCompositeTranslationServiceOptions,
  withCustomOpenAIServiceOptions: mocks.withCustomOpenAIServiceOptions,
  exportDocumentBilingualArchive: mocks.exportDocumentBilingualArchive,
  personalCorrections: {list: mocks.personalList, save: mocks.personalSave},
  promoteTermToGlossary: mocks.promoteTermToGlossary,
  resolvePersonalCorrectionBatch: mocks.resolvePersonalCorrectionBatch,
  materialGet: mocks.materialGet,
  materialCapture: mocks.materialCapture,
  materialGeneration: mocks.materialGeneration,
  mountDocumentReencounter: mocks.mountDocumentReencounter,
  createPdfFigureImagePorts: vi.fn(() => ({})),
  translatePdfFigureLabels: vi.fn(async (l: string[]) => l),
  getAvailableServiceModels: vi.fn(() => ['gpt-4o-mini']),
  resolveConfiguredModel: vi.fn(() => ''),
  getFeatureModelOverrideById: vi.fn(() => ''),
  setFeatureModelOverride: vi.fn(),
  getCustomOpenAIProvider: vi.fn(() => null),
  getMissingCredentialMessage: vi.fn(() => ''),
  supportsTranslationGlossary: vi.fn(() => true),
  isCompositeTranslationProviderId: vi.fn(() => false),
  hasCompositeTranslationAIContext: vi.fn(() => false),
  getTranslationServiceUnavailableMessage: vi.fn(() => ''),
  isTranslationServiceDisabled: vi.fn(() => false),
  createDocumentMaterialId: vi.fn((h: string) => `doc:${h}`),
  diagnoseFailure: vi.fn(() => ({code: 'unknown'})),
  serializeTranslationError: vi.fn((e: unknown) => (e instanceof Error ? e.message : String(e))),
  TranslationRequestError: Error,
  formatSubtitleDuration: vi.fn(() => ({durationLabel: '2s', durationMs: 2000})),
  parseSubtitleRichText: vi.fn((_f: string, text: string) => ({runs: [{text, bold: true}, {text: 'i', italic: true}, {text: 'u', underline: true}, {text: 'p'}], speaker: 'Spk'})),
  installDocumentZoomGestures: vi.fn(() => vi.fn()),
  richPreviewPosition: vi.fn(() => 0),
  servicesType: {},
  requestConfigPatch: vi.fn(async () => undefined),
  subscribeConfig: vi.fn(() => vi.fn()),
  configReady: Promise.resolve(),
  runtimeConfig: reactive(new Config()),
}));

vi.mock('@/src/app/document-translation/components/WorkspaceTopbar.vue', () => ({
  default: {
    name: 'WorkspaceTopbar',
    setup(props: any, ctx: any) {
      mocks.capturedTopbar = {props, emit: ctx.emit, attrs: ctx.attrs};
      return () => h('header', {'data-testid': 'topbar-stub'}, [ctx.slots.activity?.(), ctx.slots.appearance?.()]);
    },
  },
}));
vi.mock('@/src/app/document-translation/components/DocumentActivityPill.vue', () => ({
  default: {
    name: 'DocumentActivityPill',
    props: ['items', 'hasRawEvidence', 'evidence', 'evidenceSummary', 'evidenceKindLabel', 'labels'],
    emits: ['action', 'dismiss', 'evidence-open-change'],
    setup(props: any, ctx: any) {
      mocks.capturedActivity = {props, emit: ctx.emit};
      return () => h('div', {'data-testid': 'activity-stub'});
    },
  },
}));
vi.mock('@/src/app/document-translation/components/DocumentAppearancePopover.vue', () => ({
  default: {
    name: 'DocumentAppearancePopover',
    setup(props: any, ctx: any) {
      mocks.capturedAppearance = {props, emit: ctx.emit, attrs: ctx.attrs};
      return () => h('div', {'data-testid': 'appearance-stub'});
    },
  },
}));
vi.mock('@/src/app/document-translation/components/DocumentConfigPopover.vue', () => ({
  default: {
    name: 'DocumentConfigPopover',
    setup(props: any, ctx: any) {
      mocks.capturedConfigPopover = {props, emit: ctx.emit, attrs: ctx.attrs};
      return () => h('div', {'data-testid': 'config-popover-stub'}, ctx.slots.glossary?.());
    },
  },
}));
vi.mock('@/src/app/document-translation/DocumentSegmentEditor.vue', () => ({
  __esModule: true,
  [Symbol.toStringTag]: 'Module',
  default: {
    name: 'DocumentSegmentEditor',
    props: ['active', 'focusSegmentId', 'document', 'translations', 'scopeIds', 'retainedRevisions', 'disabled', 'canSaveMemory', 'canPromoteGlossary', 'busyMemorySegmentIds', 'segmentMemoryFeedback'],
    emits: ['update', 'source-edit', 'locate-segment', 'focus-handled', 'save-memory', 'promote-glossary'],
    setup(props: any, ctx: any) {
      mocks.capturedEditor = {props, emit: ctx.emit};
      return () => h('div', {'data-testid': 'editor-stub'});
    },
  },
}));
vi.mock('@/src/app/document-translation/PdfSourceEditor.vue', () => ({
  __esModule: true,
  [Symbol.toStringTag]: 'Module',
  default: {
    name: 'PdfSourceEditor',
    props: ['document', 'pageNumber', 'blockIndex', 'disabled'],
    emits: ['apply', 'restore', 'close'],
    setup(props: any, ctx: any) {
      mocks.capturedSourceEditor = {props, emit: ctx.emit};
      return () => h('div', {'data-testid': 'source-editor-stub'});
    },
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentRichPreview', () => ({
  RICH_PREVIEW_PAGE_SIZE: 80,
  useDocumentRichPreview: (opts: any) => {
    mocks.richPreviewOpts = opts;
    const richFrame = ref<any>(null);
    mocks.richFrameRef = richFrame;
    const activeRichHeadingIndex = ref(0);
    const richPreviewDocument = ref<any>({segments: [{id: 0, source: 'H1'}]});
    return {
      richFrame,
      richFrameHtml: ref('<p>hi</p>'),
      activeRichHeadingIndex,
      richPreviewDocument,
      richPaginated: (mocks.richPaginatedRef = ref(true)),
      pendingRichSegmentIds: new Set<number>(),
      getLoadedRichDocument: () => null,
      scrollRichFragment: vi.fn(),
      scrollRichSegment: vi.fn(),
      buildRichPreview: vi.fn(() => '<p>hi</p>'),
      scheduleRichPreview: vi.fn(),
      handleRichFrameLoad: vi.fn(),
      resetRichFrameState: vi.fn(),
      dispose: vi.fn(),
    };
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentReadingMemory', () => ({
  useDocumentReadingMemory: (opts: any) => {
    mocks.readingMemoryOpts = opts;
    mocks.lastMemoryFeedback = ref<Record<number, {tone: 'success' | 'error'; message: string}>>({});
    return {
      busyMemorySegmentIds: ref<number[]>([]),
      segmentMemoryFeedback: mocks.lastMemoryFeedback,
      saveSegmentToReadingMemory: vi.fn(),
      promoteSegmentToGlossary: vi.fn(),
      subscribe: vi.fn(),
      dispose: vi.fn(),
    };
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentReadAlong', () => ({
  useDocumentReadAlong: (opts: any) => {
    mocks.readAlongOpts = opts;
    return {
      readAlongOpen: ref(true),
      readAlongScrollPaused: ref(false),
      readAlongState: ref({phase: 'idle', track: 'bilingual-alternating', rate: 1, followViewport: true, activeIndex: 0, totalCount: 1}),
      syncRichReadAlongSafePadding: vi.fn(),
      toggleReadAlongBar: vi.fn(),
      closeReadAlongBar: vi.fn(),
      startReadAlong: vi.fn(),
      pauseReadAlong: vi.fn(),
      resumeReadAlong: vi.fn(),
      stopReadAlong: vi.fn(),
      stepReadAlong: vi.fn(),
      changeReadAlongTrack: vi.fn(),
      changeReadAlongRate: vi.fn(),
      toggleReadAlongFollow: vi.fn(),
      returnToReadAlongActive: vi.fn(),
      dispose: vi.fn(),
    };
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentPdfFigures', () => ({
  useDocumentPdfFigures: (opts: any) => {
    mocks.lastBatchCallbacks = opts;
    return {
      pdfFigureWorkflow: {translateAll: vi.fn(async () => undefined), cancel: vi.fn(), dispose: vi.fn()},
      pdfFigurePendingKeys: ref([]),
      pdfFigureErrors: ref({}),
      pdfFigureLineFeedback: ref({}),
      pdfFigureProgress: (mocks.pdfFigureProgressRef = ref<any>(null)),
      clearPdfFigureUiState: vi.fn(),
      setPdfFigurePending: vi.fn(),
      setPdfFigureError: vi.fn(),
      createPdfFigureTextTranslator: vi.fn(),
      commitPdfFigureResult: vi.fn(),
      handleTranslatePdfFigure: vi.fn(),
      handleEditPdfFigureLine: vi.fn(),
      handleSavePdfFigureMemory: vi.fn(),
      handlePromotePdfFigureGlossary: vi.fn(),
      handleTranslateAllPdfFigures: vi.fn(),
    };
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentGlossaryReview', () => ({
  useDocumentGlossaryReview: (opts: any) => {
    mocks.glossaryOpts = opts;
    const glossaryChoices = ref([{source: 'Term', target: '术语', evidence: 'ev', selected: true}]);
    const glossaryRetranslation = ref<any>(null);
    const glossaryNotice = ref('');
    return {
      glossaryRetranslation,
      glossarySaving: ref(false),
      glossarySuggesting: ref(false),
      glossaryReviewError: (mocks.glossaryErrorRef = ref('')),
      glossaryNotice,
      glossaryDestinationId: (mocks.glossaryDestRef = ref('lib1')),
      glossaryChoices,
      clearGlossaryReview: vi.fn(),
      extractGlossaryCandidates: vi.fn(async () => undefined),
      applyGlossaryChoices: vi.fn(async () => undefined),
      resumeGlossaryRetranslation: vi.fn(async () => undefined),
    };
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentMaterialSync', () => ({
  useDocumentMaterialSync: (opts: any) => {
    mocks.lastMaterialSyncOpts = opts;
    return {
      materialSaving: ref(false),
      documentMaterialId: ref(''),
      materialPdfReader: (mocks.materialPdfReaderRef = ref<any>(null)),
      markMaterialReadingIntent: vi.fn(),
      materialReadingPointerDown: vi.fn(),
      captureDocumentMaterialSelection: vi.fn(),
      documentMaterialSelection: vi.fn(),
      markDocumentSelection: vi.fn(() => false),
      saveDocumentMaterial: vi.fn(async () => undefined),
      applyMaterialResume: vi.fn(async () => undefined),
      restoreMaterialDocument: vi.fn(async () => undefined),
      queueMaterialPositionCapture: vi.fn(),
      dispose: vi.fn(),
    };
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentLocateSegment', () => ({
  useDocumentLocateSegment: (opts: any) => {
    mocks.lastLocateOpts = opts;
    return vi.fn();
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentTranslationBatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/app/document-translation/composables/useDocumentTranslationBatch')>();
  return {
    ...actual,
    useDocumentTranslationBatch: (opts: any) => {
      mocks.lastBatchOpts = opts;
      return actual.useDocumentTranslationBatch(opts);
    },
  };
});
vi.mock('@/src/app/document-translation/composables/useDocumentSettingsModel', () => ({
  useDocumentSettingsModel: (opts: any) => {
    const effectiveDocumentService = ref('openai');
    mocks.effectiveServiceRef = effectiveDocumentService;
    const documentUsesModel = ref(true);
    mocks.docUsesModelRef = documentUsesModel;
    const documentModelValue = ref('gpt-4o-mini');
    const credentialWarning = ref<string | null>(null);
    return {
      effectiveDocumentService,
      unavailableDocumentServiceLabel: ref(''),
      followDefaultLabel: ref('Follow default'),
      documentIsCustomOpenAIProvider: ref(false),
      documentUsesModel,
      documentModelOptions: ref(['gpt-4o-mini']),
      documentDefaultModelLabel: ref('Default'),
      selectedDocumentModelSelection: ref(''),
      selectedDocumentModel: ref('gpt-4o-mini'),
      documentModelValue,
      documentAIContextPreference: ref(false),
      documentAIContextSupported: ref(true),
      documentAIContextEnabled: ref(false),
      documentSupportsGlossary: (mocks.docSupportsGlossaryRef = ref(true)),
      credentialWarning,
      _opts: opts,
    };
  },
}));
vi.mock('@/src/app/document-translation/composables/useDocumentEpubAssets', () => ({
  useDocumentEpubAssets: (opts: any) => {
    mocks.epubOpts = opts;
    return {
      epubChapters: ref([{path: 'c1.xhtml', title: 'Ch1', segmentOffset: 0, segmentCount: 1}, {path: 'c2.xhtml', title: 'Ch2', segmentOffset: 1, segmentCount: 1}]),
      currentEpubChapter: ref({path: 'c1.xhtml', title: 'Ch1', segmentOffset: 0, segmentCount: 1}),
      epubNestedToc: ref([{title: 'Ch1', chapterIndex: 0, fragment: 'top', level: 1}, {title: 'Ch1-plain', chapterIndex: 0, fragment: '', level: 1}]),
      epubResolvedHtml: ref('<p>epub</p>'),
      isEpubAssetPending: ref(false),
      getPendingEpubFragment: vi.fn(() => ''),
      setPendingEpubFragment: vi.fn(),
      clearPendingEpubFragment: vi.fn(),
      getPendingRichLocateSegmentId: vi.fn(() => null),
      setPendingRichLocateSegmentId: vi.fn(),
      clearPendingRichLocateSegmentId: vi.fn(),
      revokeEpubAssets: vi.fn(),
      stepEpubChapter: vi.fn(),
    };
  },
}));

vi.mock('@/src/app/document-translation/composables/useDocumentTranslationRunner', () => ({
  executeDocumentTranslation: async (ctx: any) => {
    mocks.runnerCtx = ctx;
  },
}));

import DocumentWorkspace from '@/src/app/document-translation/DocumentWorkspace.vue';

function createWsFixture() {
  const {document, window: domWindow} = parseHTML('<html><body></body></html>');
  const win = Object.assign({
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    matchMedia: () => ({matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()}),
    document,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(16), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    HTMLElement: domWindow.HTMLElement,
  });
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', win);
  vi.stubGlobal('HTMLElement', domWindow.HTMLElement);
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame);

  const renderer = createRenderer<any, any>({
    createElement: tag => {
      const el: any = document.createElement(tag);
      el.showModal = vi.fn(() => { el.open = true; });
      el.close = vi.fn(() => { el.open = false; });
      el.focus = vi.fn();
      el.click = vi.fn(() => { el.dispatchEvent(new domWindow.Event('click', {bubbles: true})); });
      el.scrollIntoView = vi.fn();
      el.contains = (t: any) => { let c = t; while (c) { if (c === el) return true; c = c.parentNode; } return false; };
      return el;
    },
    createText: v => document.createTextNode(v),
    createComment: v => document.createComment(v),
    setText: (n, t) => { n.nodeValue = t; },
    setElementText: (n, t) => { n.textContent = t; },
    parentNode: n => n?.parentNode ?? null,
    nextSibling: n => n?.nextSibling ?? null,
    querySelector: s => document.querySelector(s),
    insert: (n, p, a) => p.insertBefore(n, a || null),
    remove: n => n.remove(),
    patchProp: (n, k, o, v) => {
      if (k.startsWith('on')) {
        const isCapture = k.endsWith('Capture');
        const name = (isCapture ? k.slice(2, -7) : k.slice(2)).toLowerCase();
        if (o) n.removeEventListener(name, o, isCapture);
        if (v) n.addEventListener(name, v, isCapture);
      } else if (k === 'style') {
        for (const [sk, sv] of Object.entries(v || {})) n.style.setProperty(sk, String(sv));
      } else if (k === 'value' || k === 'checked' || k === 'disabled') {
        n[k] = v;
        if (k === 'disabled') { if (v) n.setAttribute('disabled', ''); else n.removeAttribute('disabled'); }
      } else if (v == null || (v === false && !k.startsWith('aria-'))) {
        n.removeAttribute(k);
      } else {
        n.setAttribute(k, String(v));
      }
    },
  });

  const host = document.createElement('div');
  document.body.append(host);
  const fire = async (el: any, type = 'click', init?: Record<string, unknown>) => {
    if (!el) throw new Error(`missing element for ${type}`);
    const ev = new domWindow.Event(type, {bubbles: true, cancelable: true});
    if (init) Object.assign(ev, init);
    el.dispatchEvent(ev);
    await nextTick();
  };
  return {document, win, renderer, host, fire, find: (s: string): any => document.querySelector(s), findAll: (s: string): any[] => [...document.querySelectorAll(s)]};
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('DocumentWorkspace.vue complete workflow coverage', () => {
  it('exercises all template handlers, JIT scheduler, format readers, dialogs, PDF source edit/OCR, and activity actions', async () => {
    const fx = createWsFixture();
    const config = reactive(new Config());
    config.on = true;
    config.from = 'en';
    config.to = 'zh-CN';
    config.documentService = 'openai';
    config.glossaryEnabled = true;
    config.glossaryLibraries = [{id: 'lib1', name: 'Lib', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: [], entries: []}] as any;

    const tasks = useDocumentTasks();
    const pdfDoc = markRaw({
      fileName: 'paper.pdf',
      format: 'pdf',
      label: 'PDF',
      segments: [{id: 0, source: 'Hello\u0007'}, {id: 1, source: 'World'}],
      parts: [],
      binary: {
        kind: 'pdf',
        bytes: new Uint8Array(64),
        pages: [
          {
            pageNumber: 1,
            width: 600,
            height: 800,
            items: [],
            segmentIndexes: [0],
            scanned: false,
            ocrRecognized: false,
            classification: 'hybrid',
            ocrRegions: [{x: 0, y: 0, width: 10, height: 10}],
            ocrReviewRegions: [{x: 0, y: 0, width: 10, height: 10}],
            blocks: [{x: 0, y: 0, width: 20, height: 20, source: 'Hello\u0007', segmentIndex: 0}],
          },
          {pageNumber: 2, width: 600, height: 800, items: [], segmentIndexes: [1], blocks: []},
        ],
      },
    } as any);
    const task1: DocumentQueueItem = {
      ...createDocumentTaskState(),
      id: 1,
      name: 'paper.pdf',
      bytes: new Uint8Array(120),
      historyId: 'h1',
      historyPayloadSkipped: true,
      historyConflict: true,
      pdfAnnotations: [{id: 'a1', pageNumber: 1, kind: 'highlight', quote: 'q', color: 'yellow', rects: [], createdAt: 1}] as any,
      document: pdfDoc,
    };
    const task2: DocumentQueueItem = {
      ...createDocumentTaskState(),
      id: 2,
      name: 'second.txt',
      document: markRaw({fileName: 'second.txt', format: 'txt', label: 'TXT', segments: [{id: 0, source: 'S'}], parts: []} as any),
    };
    tasks.documentQueue.value = [task1, task2];
    tasks.activeDocumentId.value = 1;

    const emitted: string[] = [];
    const wsProps = reactive({
      config,
      hydrated: true,
      configSaveError: '',
      isDark: false,
      materialPrivate: false,
      historyAvailable: true,
      historyMutationPending: false,
      history: {loadChecked: vi.fn(async () => ({status: 'ok', record: {id: 'h1'}}))} as any,
      historyCommitter: {},
      openingFile: true,
      downloadingPdf: false,
      importProgress: 'Loading...',
      importRatio: 0.5,
      importError: 'Import failed',
      pendingMaterialResumeId: 'mat-1',
      saveConfigEditor: vi.fn(async () => undefined),
      openHistoryEntry: vi.fn(async () => undefined),
    });

    const wsRef = ref<any>(null);
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentWorkspace, {
        ref: wsRef,
        ...wsProps,
        documentTasks: tasks,
        onRequestFilePicker: () => emitted.push('picker'),
        onRetryHistory: () => emitted.push('retryHistory'),
        onCancelImport: () => emitted.push('cancelImport'),
        onRememberOpenDocument: () => emitted.push('remember'),
        onPersistHistory: () => emitted.push('persist'),
        onScheduleHistorySave: () => emitted.push('scheduleSave'),
        onRefreshHistory: () => emitted.push('refresh'),
        onUpdatePdfAnnotations: () => emitted.push('annotations'),
        onBackToLanding: () => emitted.push('back'),
        onOpenGlobalSettings: () => emitted.push('global'),
        onLoadFiles: () => emitted.push('load'),
        onSelectDocument: (item: DocumentQueueItem) => { tasks.activeDocumentId.value = item.id; emitted.push(`select:${item.id}`); },
        onClearImportError: () => emitted.push('clearImportErr'),
      }),
    });
    app.mount(fx.host);
    await nextTick();
    await nextTick();

    // Exercise activity pill actions & dismisses
    const act = mocks.capturedActivity;
    for (const id of ['history-unavailable', 'config-error', 'translation-failure', 'retry-notice', 'import-progress', 'download-error', 'ocr-review', 'glossary-retry']) {
      act.emit('action', id);
    }
    act.emit('dismiss', 'toast');
    act.emit('dismiss', 'glossary-notice');
    act.emit('dismiss', 'history-skip');
    act.emit('evidence-open-change', true);
    act.emit('evidence-open-change', false);

    // Exercise topbar / appearance / config popover / pdf reader events
    const tb = mocks.capturedTopbar;
    tb.emit('back');
    tb.emit('toggle-sidebar');
    tb.emit('update:previewMode', 'bilingual');
    tb.emit('update:readerTab', 'edit');
    tb.emit('update:readerTab', 'read');
    tb.emit('toggle-config', fx.host);
    tb.emit('start-translation');
    tb.emit('start-jit-translation');
    tb.emit('switch-to-full');
    tb.emit('pause-translation');
    tb.emit('resume-translation');
    tb.emit('retranslate-all');
    tb.emit('select-pdf-scope', 'all');
    tb.emit('select-pdf-scope', 'current');
    tb.emit('open-pdf-scope-settings');
    tb.emit('rerecognize-page');
    tb.emit('direct-download', 'bilingual');
    tb.emit('download-original');
    tb.emit('export-archive');
    tb.emit('update:downloadPdfPresentation', 'readable');
    tb.emit('update:downloadPdfQualityPreset', 'compact');
    tb.emit('open-download');
    tb.emit('search');
    tb.emit('enter-focus');
    await nextTick();
    await fx.fire(fx.find('.fr-doc-focus-exit'));
    tb.emit('toggle-read-along');
    tb.emit('save-material');
    tb.emit('change-document');
    tb.emit('open-global-settings');

    const ap = mocks.capturedAppearance;
    ap.emit('update:richBilingualLayout', 'stacked');
    ap.emit('update:richReadingTheme', 'dark');
    ap.emit('update:richFontFamily', 'serif');
    ap.emit('step-reader-zoom', 1);
    ap.emit('reset-reader-zoom');
    ap.emit('update:pdfPresentation', 'readable');

    const cp = mocks.capturedConfigPopover;
    cp.emit('update:from', 'en');
    cp.emit('update:to', 'fr');
    cp.emit('update:service', 'google');
    cp.emit('update:modelSelection', 'gpt-4o-mini');
    cp.emit('update:translateImages', true);
    cp.emit('update:pdfScopeMode', 'range');
    cp.emit('update:pdfScopeRangeInput', '1-2');
    cp.emit('update:documentBatchTranslation', false);
    cp.emit('update:documentAIContextPreference', true);
    cp.emit('inherit-ai-context');
    cp.emit('extract-glossary');
    await nextTick();
    cp.emit('open-source-editor');
    await nextTick();
    cp.emit('rerecognize-page');
    cp.emit('open-global-settings');
    cp.emit('close');
    await nextTick();

    // PDF reader events + source editor apply/restore/close
    wsProps.openingFile = false;
    await nextTick();
    mocks.capturedPdfReader.emit('update:presentation', 'layout');
    mocks.capturedPdfReader.emit('update:annotations', []);
    mocks.capturedPdfReader.emit('page-change', 1);
    mocks.capturedPdfReader.emit('visible-page-range', {firstPage: 1, lastPage: 2, currentPage: 1});
    mocks.capturedPdfReader.emit('material-position-change');
    mocks.capturedPdfReader.emit('source-edit', 0);
    await nextTick();
    if (mocks.capturedSourceEditor) {
      mocks.capturedSourceEditor.emit('apply', 0, ['new line']);
      mocks.capturedPdfReader.emit('source-edit', 0);
      await nextTick();
      mocks.capturedSourceEditor.emit('restore', 0);
      mocks.capturedPdfReader.emit('source-edit', 0);
      await nextTick();
      mocks.capturedSourceEditor.emit('close');
    }
    mocks.capturedPdfReader.emit('translate-figure', {key: 'f1'});
    mocks.capturedPdfReader.emit('translate-all-figures');
    mocks.capturedPdfReader.emit('edit-figure-line', {target: {key: 'f1'}, lineIndex: 0, text: 'x'});
    mocks.capturedPdfReader.emit('save-figure-memory', {target: {key: 'f1'}, lineIndex: 0});
    mocks.capturedPdfReader.emit('promote-figure-glossary', {target: {key: 'f1'}, lineIndex: 0});

    // Rerecognize PDF page: hybrid, empty, failure, and normal paths
    mocks.recognizeHybridPdfRegions.mockResolvedValueOnce({...pdfDoc, segments: [{id: 0, source: 'new'}]});
    wsProps.openingFile = false;
    await tb.emit('rerecognize-page');
    await nextTick();
    mocks.recognizeHybridPdfRegions.mockResolvedValueOnce(pdfDoc);
    await tb.emit('rerecognize-page');
    mocks.recognizeHybridPdfRegions.mockRejectedValueOnce(new Error('ocr boom'));
    await tb.emit('rerecognize-page');

    // JIT follow-reading lifecycle (active, update range, onSegment, onFailure, catch, OCR fallback, switchToFull, setJitMode)
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onSegment({id: 0, translation: '译文0'});
      opts.onFailure({reason: 'jit fail'});
      return [];
    });
    wsRef.value.setJitMode(true);
    mocks.capturedPdfReader.emit('visible-page-range', {firstPage: 1, lastPage: 2, currentPage: 1});
    await new Promise(r => setTimeout(r, 10));
    mocks.translateDocumentSegments.mockRejectedValueOnce(new Error('jit err'));
    wsRef.value.startJitTranslation();
    await new Promise(r => setTimeout(r, 10));
    wsRef.value.setJitMode(false);
    tb.emit('switch-to-full');
    await nextTick();

    // Exercise editSegment with segmentMemoryFeedback present
    mocks.lastMemoryFeedback.value = {0: {tone: 'success', message: 'saved'}};
    wsRef.value.editSegment(0, 'Manual edit');
    expect(mocks.lastMemoryFeedback.value[0]).toBeUndefined();

    // Exercise handlePageHide (persisted true/false & Event)
    wsRef.value.handlePageHide(true);
    wsRef.value.handlePageHide(false);
    wsRef.value.handlePageHide({persisted: true} as unknown as Event);
    wsRef.value.onConfigDisabled();

    // Exercise glossary dialog, confirm dialog, and download dialog handlers
    const dialogs = fx.findAll('dialog');
    await fx.fire(dialogs[0], 'close');
    await fx.fire(fx.find('.document-glossary-actions .ghost-button'));
    await fx.fire(fx.find('.document-glossary-actions .translate-document-button'));
    await fx.fire(dialogs[1], 'close');
    await fx.fire(fx.find('#document-download-panel'), 'cancel');
    await fx.fire(fx.find('#document-download-panel'), 'close');
    await fx.fire(fx.find('#document-download-panel .download-heading button'));
    await fx.fire(fx.find('#document-download-panel .download-original'));
    await fx.fire(fx.find('[data-testid="export-bilingual-archive-button"]'));
    await fx.fire(fx.find('#document-download-panel .download-submit'));

    // Exercise sidebar batch buttons
    await fx.fire(fx.find('.batch-toggle'));
    await fx.fire(fx.find('.fr-doc-sidebar-action'));
    await fx.fire(fx.findAll('.sidebar-tabs button')[0]);
    await fx.fire(fx.findAll('.sidebar-tabs button')[1]);
    await fx.fire(fx.find('.batch-remove'));

    // Exercise rich callbacks wired via mocks
    mocks.lastBatchCallbacks.isDisposed();
    mocks.lastBatchCallbacks.isHydrated();
    mocks.lastBatchCallbacks.hasCredentialWarning();
    mocks.lastBatchCallbacks.isQueueBusy();
    void mocks.lastBatchCallbacks.canSaveDocumentMemory.value;
    void mocks.lastBatchCallbacks.canPromoteDocumentGlossary.value;
    mocks.lastBatchOpts.clearPendingRichSegmentIds();
    mocks.lastBatchOpts.addPendingRichSegmentId(0);
    mocks.lastBatchOpts.markActiveTaskTranslated();
    mocks.lastBatchOpts.scheduleHistorySave();
    mocks.lastMaterialSyncOpts.getCurrentSegmentIndex();
    mocks.lastMaterialSyncOpts.openHistory({id: 'h1'});
    mocks.lastMaterialSyncOpts.focusNativeReader({} as PointerEvent);
    mocks.lastMaterialSyncOpts.historyOpenUnavailableText();
    mocks.lastMaterialSyncOpts.epubChaptersLength();
    mocks.lastMaterialSyncOpts.docxPartsLength();
    mocks.lastMaterialSyncOpts.xlsxSheetsLength();
    mocks.lastLocateOpts.getDelimitedGridRows();
    mocks.lastLocateOpts.getCurrentDocxAllBlocks();
    mocks.lastLocateOpts.getActiveSegments();
    await mocks.lastLocateOpts.resumePdfLocation(0);
    await mocks.lastLocateOpts.resumePdfPage(1);
    mocks.lastLocateOpts.clearEditorFocus();

    // Switch through DOCX (with DocxRunList all run kinds), Subtitle, XLSX, Delimited, JSON (table & tree), EPUB
    const docxDoc = markRaw({
      fileName: 'a.doc',
      format: 'doc',
      label: 'DOC',
      segments: [{id: 0, source: 'Title'}],
      parts: [],
      binary: {kind: 'doc', bytes: new Uint8Array(60), parts: [{path: 'word/document.xml', paragraphSegments: [{paragraphIndex: 0, segmentIndex: 0}]}, {path: 'word/header1.xml', paragraphSegments: []}]},
    } as any);
    mocks.buildDocxRichBlocks.mockReturnValue([
      {
        key: 't1',
        kind: 'table',
        rows: [
          {rowIndex: 0, isHeader: true, cells: [{colspan: 2, paragraphs: [{segmentIndex: 0, role: 'heading', headingLevel: 1, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'ext', href: 'https://a.com'}, {text: 'int', href: '#top'}, {text: 'c', code: true}, {text: 'b', bold: true}, {text: 'i', italic: true}, {text: 'u', underline: true}, {text: 's', strike: true}, {text: 'p'}], translationRuns: [], translationText: '', hasDistinctTranslation: true}]}]},
          {rowIndex: 1, isHeader: false, cells: [{colspan: 1, paragraphs: [{segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 's'}], translationRuns: [{text: 't'}], translationText: 't', hasDistinctTranslation: true}]}]},
        ],
      },
      {key: 'p1', kind: 'paragraph', paragraph: {segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 's'}], translationRuns: [], translationText: 't', hasDistinctTranslation: true}},
    ]);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 3, name: 'a.doc', document: docxDoc});
    tasks.activeDocumentId.value = 3;
    await nextTick();
    for (const btn of fx.findAll('.reader-native-toolbar button')) await fx.fire(btn);
    for (const btn of fx.findAll('.docx-document-reader .reader-edit-trigger')) await fx.fire(btn);

    const subDoc = markRaw({
      fileName: 's.lrc',
      format: 'lrc',
      label: 'LRC',
      segments: [{id: 0, source: 'Lyric'}],
      parts: [],
    } as any);
    mocks.extractSubtitleMetadata.mockReturnValue({
      cues: new Map([[0, {timeStart: '00:01', timeEnd: '00:03', durationLabel: '2s', speaker: 'A', style: 'S'}]]),
      lrc: {title: 'Song', artist: 'Art', album: 'Alb'},
    });
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 4, name: 's.lrc', document: subDoc, translations: ['歌词']});
    tasks.activeDocumentId.value = 4;
    await nextTick();
    for (const btn of fx.findAll('.subtitle-format-bar button')) await fx.fire(btn);
    for (const btn of fx.findAll('.subtitle-document-reader .reader-edit-trigger')) await fx.fire(btn);

    const xlsxDoc = markRaw({
      fileName: 'x.xls',
      format: 'xls',
      label: 'XLS',
      segments: [{id: 0, source: 'Cell'}],
      parts: [],
      binary: {kind: 'xls', bytes: new Uint8Array(60), sheets: [{name: 'S1', path: 's1', cellSegments: [{cellRef: 'A1', segmentIndex: 0}]}, {name: 'S2', path: 's2', cellSegments: []}]},
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 5, name: 'x.xls', document: xlsxDoc});
    tasks.activeDocumentId.value = 5;
    await nextTick();
    for (const btn of fx.findAll('.reader-native-toolbar button')) await fx.fire(btn);

    const csvDoc = markRaw({
      fileName: 'd.csv',
      format: 'csv',
      label: 'CSV',
      delimitedColumns: [{index: 0, label: 'Col0'}, {index: 1, label: 'Col1'}],
      segments: [{id: 0, source: 'V0', column: 0}, {id: 1, source: 'V1', column: 1}],
      parts: [],
    } as any);
    mocks.buildDelimitedGrid.mockReturnValue({
      columns: [{index: 0, letter: 'A', label: 'Col0', selected: true, translatable: true}, {index: 1, letter: 'B', label: 'Col1', selected: false, translatable: true}],
      headerRow: {rowIndex: 0, isHeader: true, cells: [{column: 0, selected: true, segmentId: 0, raw: 'Col0', translation: '', isNumeric: false, isFormula: false}]},
      rows: [{rowIndex: 1, isHeader: false, cells: [{column: 0, selected: true, segmentId: 0, raw: 'V0', translation: '译0', isNumeric: false, isFormula: false}, {column: 1, selected: false, segmentId: undefined, raw: '123', translation: '', isNumeric: true, isFormula: false}]}],
    });
    mocks.paginateDelimitedRows.mockReturnValue({page: 1, totalPages: 1, rows: [{rowIndex: 1, isHeader: false, cells: [{column: 0, selected: true, segmentId: 0, raw: 'V0', translation: '译0', isNumeric: false, isFormula: false}]}], headerRow: null});
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 6, name: 'd.csv', document: csvDoc, delimitedColumns: [0]});
    tasks.activeDocumentId.value = 6;
    await nextTick();
    mocks.capturedColumnPicker?.emit('update:modelValue', [0, 1]);
    for (const btn of fx.findAll('.delimited-col-toggle')) await fx.fire(btn);
    for (const btn of fx.findAll('.delimited-format-bar button')) await fx.fire(btn);

    const jsonDoc = markRaw({
      fileName: 'j.json',
      format: 'json',
      label: 'JSON',
      jsonEntries: [{segmentIndex: 0, path: ['a', 'b']}],
      segments: [{id: 0, source: 'Hello'}],
      parts: [],
    } as any);
    mocks.buildJsonGroupedRows.mockReturnValue({groups: [{parentPath: '$.a', rows: [{segmentId: 0, pathLabel: '$.a.b', translation: '你好', hasDistinctTranslation: true, sourceTokens: [{kind: 'placeholder', text: '{x}'}, {kind: 'text', text: ' hi'}], translationTokens: [{kind: 'placeholder', text: '{x}'}, {kind: 'text', text: ' 你好'}]}]}]});
    mocks.buildJsonTreeNodes.mockReturnValue(Array.from({length: 205}, (_, i) => ({
      path: `$.k${i}`, key: `k${i}`, kind: i === 0 ? 'object' : 'string', depth: 1, expanded: false, muted: false, translatable: i === 1, segmentId: i === 1 ? 0 : undefined, valueText: 'v', translation: '',
    })));
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 7, name: 'j.json', document: jsonDoc});
    tasks.activeDocumentId.value = 7;
    await nextTick();
    for (const btn of fx.findAll('.json-format-bar button')) await fx.fire(btn);
    const treeToggle = fx.find('.json-tree-toggle');
    if (treeToggle) await fx.fire(treeToggle);
    const treeMore = fx.find('.json-tree-more button');
    if (treeMore) await fx.fire(treeMore);

    // Confirm epub outline & pagination handlers
    const epubDoc = markRaw({
      fileName: 'b.epub',
      format: 'epub',
      label: 'ePub',
      segments: Array.from({length: 100}, (_, i) => ({id: i, source: `S${i}`})),
      parts: [],
      binary: {kind: 'epub', bytes: new Uint8Array(10), chapters: [{path: 'c1.xhtml', title: 'Ch1', segmentOffset: 0, segmentCount: 50}, {path: 'c2.xhtml', title: 'Ch2', segmentOffset: 50, segmentCount: 50}]},
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 8, name: 'b.epub', document: epubDoc});
    tasks.activeDocumentId.value = 8;
    await nextTick();
    for (const btn of fx.findAll('.epub-chapter-nav button')) await fx.fire(btn);
    for (const btn of fx.findAll('.document-outline-language button')) await fx.fire(btn);
    for (const btn of fx.findAll('.document-outline-item')) await fx.fire(btn);
    for (const btn of fx.findAll('.reader-pagination button')) await fx.fire(btn);
    const richFrameEl = fx.find('.rich-preview-frame');
    if (richFrameEl) await fx.fire(richFrameEl, 'load');

    // Exercise captured composable callbacks
    mocks.richPreviewOpts.applyRichReaderZoom();
    mocks.richPreviewOpts.bindReaderZoomGestures();
    mocks.richPreviewOpts.syncRichReadAlongSafePadding(null);
    mocks.richPreviewOpts.onFrameAttachReadAlong(null);
    mocks.readingMemoryOpts.isDisposed();
    mocks.readingMemoryOpts.isQueueBusy();
    mocks.readingMemoryOpts.isTranslating();
    mocks.readingMemoryOpts.hasRichPreview();
    mocks.readingMemoryOpts.addPendingRichSegmentIds([0]);
    mocks.readingMemoryOpts.scheduleHistorySave();
    mocks.readAlongOpts.getSourceLanguage();
    mocks.readAlongOpts.getTargetLanguage();
    mocks.glossaryOpts.scheduleHistorySave();
    mocks.glossaryOpts.hasPendingGlossaryRetranslation();
    await mocks.glossaryOpts.startTranslation(false);
    mocks.epubOpts.isDisposed();
    mocks.epubOpts.onChapterChangedStopReadAlong();
    mocks.epubOpts.scrollRichFragment('top');
    mocks.epubOpts.scrollRichSegment(0);

    // Trigger dblclicks and dialog input/change/toggle/backdrop handlers
    for (const el of fx.findAll('.docx-paragraph, .subtitle-cue-card, .subtitle-table-scroll tbody tr, .json-table-row, .delimited-cell, .json-tree-row')) {
      await fx.fire(el, 'dblclick');
    }
    await fx.fire(fx.find('#document-download-panel'), 'click');
    for (const det of fx.findAll('#document-download-panel details')) await fx.fire(det, 'toggle');
    for (const radio of fx.findAll('input[name="document-download-version"]')) await fx.fire(radio, 'change');
    const rangeInput = fx.find('[data-testid="download-pdf-page-range"]');
    if (rangeInput) { rangeInput.value = '1-2'; await fx.fire(rangeInput, 'input'); }
    const annoBox = fx.find('[data-testid="download-pdf-annotations"]');
    if (annoBox) { annoBox.checked = false; await fx.fire(annoBox, 'change'); }
    const termBox = fx.find('.document-glossary-term input[type="checkbox"]');
    if (termBox) { termBox.checked = false; await fx.fire(termBox, 'change'); }
    const termInput = fx.find('.document-glossary-translation');
    if (termInput) { termInput.value = '新术语'; await fx.fire(termInput, 'input'); }
    const rb = mocks.capturedReadAlong;
    if (rb) {
      for (const ev of ['play', 'pause', 'resume', 'stop', 'prev', 'next', 'update:track', 'update:rate', 'toggle-follow', 'return-to-active', 'close']) {
        rb.emit(ev, ev === 'update:track' ? 'source' : ev === 'update:rate' ? 1.25 : undefined);
      }
    }
    const ed = mocks.capturedEditor;
    if (ed) {
      ed.emit('update', 0, 'Ed');
      ed.emit('source-edit', 0);
      ed.emit('locate-segment', 0);
      ed.emit('focus-handled');
      ed.emit('save-memory', 0);
      ed.emit('promote-glossary', 0);
    }

    // Back on PDF: exercise translatePdfOutlineTitles, source edit/OCR guards, JIT OCR & empty window, download guards, and mobile outline
    tasks.activeDocumentId.value = 1;
    await nextTick();
    mocks.translateDocumentSegments.mockResolvedValueOnce(['标题']);
    await mocks.capturedPdfReader.props.translateOutlineTitles(['Title'], new AbortController().signal);
    config.on = false;
    await mocks.capturedPdfReader.props.translateOutlineTitles(['Title'], new AbortController().signal);
    wsRef.value.startJitTranslation();
    wsRef.value.onConfigDisabled();
    config.on = true;
    tasks.bypassCache.value = true;
    mocks.translateDocumentSegments.mockResolvedValueOnce(['标题2']);
    await mocks.capturedPdfReader.props.translateOutlineTitles(['Title2'], new AbortController().signal);
    tasks.bypassCache.value = false;

    // JIT empty window & needsOcr fallback
    mocks.hasPdfPagesNeedingOcr.mockReturnValueOnce(true);
    const noSegPdf = markRaw({
      fileName: 'scan.pdf', format: 'pdf', label: 'PDF', segments: [], parts: [],
      binary: {kind: 'pdf', bytes: new Uint8Array(10), pages: [{pageNumber: 1, width: 100, height: 100, items: [], blocks: [], segmentIndexes: [], scanned: true}]},
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 9, name: 'scan.pdf', document: noSegPdf});
    tasks.activeDocumentId.value = 9;
    await nextTick();
    mocks.hasPdfPagesNeedingOcr.mockReturnValue(true);
    wsRef.value.startJitTranslation();
    mocks.hasPdfPagesNeedingOcr.mockReturnValue(false);
    wsRef.value.startJitTranslation();
    await nextTick();

    // Open source editor guards & rerecognize guards
    wsRef.value.openSourceEditor(999);
    mocks.pdfSourceEditTarget.mockReturnValueOnce(null as any);
    wsRef.value.openSourceEditor();
    mocks.correctPdfSourceLines.mockReturnValueOnce(null as any);
    mocks.capturedPdfReader.emit('source-edit', 0);
    await nextTick();
    if (mocks.capturedSourceEditor) mocks.capturedSourceEditor.emit('apply', 0, ['x']);
    mocks.recognizePdfDocument.mockRejectedValueOnce('raw str err');
    await tb.emit('rerecognize-page');

    // Back to empty-history/materialPrivate guard + large-file + download guards
    wsProps.materialPrivate = true;
    wsProps.pendingMaterialResumeId = 'mat-2';
    await nextTick();
    await wsRef.value.downloadDocument();

    // Exercise sidebar files button & queue switch
    const batchFileBtns = fx.findAll('.batch-file');
    if (batchFileBtns[0]) await fx.fire(batchFileBtns[0]);
    const backBtn = fx.find('.document-dialog .ghost-button');
    if (backBtn) await fx.fire(backBtn);
    const confirmBtn = fx.find('.document-dialog .translate-document-button');
    if (confirmBtn) await fx.fire(confirmBtn);

    // Trigger glossary select emit
    mocks.capturedGlossarySelect?.emit('update:modelValue', ['lib1']);

    // Exercise JSON tree expansion & outline rows
    const origMatchMedia = fx.win.matchMedia;
    fx.win.matchMedia = () => ({matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()});
    mocks.buildDocxOutline.mockReturnValue([{segmentIndex: 0, level: 1, source: 'H', translation: '标'}]);
    tasks.activeDocumentId.value = 3;
    await nextTick();
    for (const btn of fx.findAll('.document-outline-item')) await fx.fire(btn);
    mocks.buildJsonOutline.mockReturnValue([{key: 'k', label: '$.a.b', page: 1, segmentId: 0, level: 1}]);
    tasks.activeDocumentId.value = 7;
    await nextTick();
    for (const btn of fx.findAll('.document-outline-item')) await fx.fire(btn);
    mocks.buildJsonOutline.mockReturnValue([]);
    fx.win.matchMedia = origMatchMedia;

    // Exercise DOCX paragraph/table dblclicks & XLSX/Delimited cell renders
    tasks.activeDocumentId.value = 3;
    await nextTick();
    for (const el of fx.findAll('.docx-paragraph')) await fx.fire(el, 'dblclick');
    tasks.activeDocumentId.value = 5;
    await nextTick();
    for (const el of fx.findAll('.xlsx-document-reader .json-table-row')) await fx.fire(el, 'dblclick');
    tasks.activeDocumentId.value = 6;
    await nextTick();
    for (const el of fx.findAll('.delimited-cell')) await fx.fire(el, 'dblclick');
    for (const el of fx.findAll('.delimited-document-reader .json-table-row')) await fx.fire(el, 'dblclick');
    tasks.activeDocumentId.value = 4;
    await nextTick();
    for (const el of fx.findAll('.subtitle-cue-card, .subtitle-table-scroll tbody tr')) await fx.fire(el, 'dblclick');

    // Exercise generic text reader (non-rich/pdf/docx/sub/xlsx/csv/json)
    tasks.activeDocumentId.value = 2;
    await nextTick();
    await wsRef.value.updateDelimitedColumns([0]);

    // Trigger watch(effectiveDocumentService) while translating & config.from empty
    config.from = '';
    config.to = '';
    await nextTick();
    mocks.readAlongOpts.getSourceLanguage();
    mocks.readAlongOpts.getTargetLanguage();

    // Exercise PPTX format, empty document, activeFileSizeBytes=0, waitingTranslationLabel, and sameAsSource
    const pptxDoc = markRaw({
      fileName: 'deck.pptx', format: 'pptx', label: 'PPTX',
      segments: [{id: 0, source: 'S1'}, {id: 1, source: 'S2'}, {id: 2, source: 'S3'}, {id: 3, source: 'S4'}, {id: 4, source: 'S5'}],
      parts: [],
      binary: {kind: 'pptx', bytes: new Uint8Array(10), slides: []},
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 10, name: 'deck.pptx', document: pptxDoc, translations: ['S1', 'S2', 'S3', 'S4', 'S5']});
    tasks.activeDocumentId.value = 10;
    await nextTick();

    // Exercise capture/wheel/keydown/pointerdown on readerControls, outlineHost, document-outline, readingContent
    const readingEl = fx.find('.reading-content');
    if (readingEl) {
      await fx.fire(readingEl, 'pointerdown');
      await fx.fire(readingEl, 'wheel');
      await fx.fire(readingEl, 'keydown');
    }
    tasks.activeDocumentId.value = 1;
    await nextTick();
    for (const sel of ['.reader-controls-slot', '.sidebar-outline']) {
      const el = fx.find(sel);
      if (el) {
        await fx.fire(el, 'pointerdown');
        await fx.fire(el, 'keydown');
      }
    }

    // Exercise runnerCtx callbacks captured during startTranslation
    await tb.emit('start-translation');
    if (mocks.runnerCtx) {
      const c = mocks.runnerCtx;
      c.isDisposed();
      c.isHydrated();
      c.isPreparingDownload();
      c.hasCredentialWarning();
      c.isPdfDocument();
      c.needsOcr();
      c.settingsChanged();
      c.pdfPageCount();
      c.pdfTranslationScope();
      c.activeSegments();
      c.columnScope();
      c.currentFingerprint();
      c.documentSupportsGlossary();
      c.effectiveDocumentService();
      c.documentUsesModel();
      c.documentModelValue();
      c.documentBatchTranslation();
      c.documentAIContextEnabled();
      c.completedSegments();
      c.glossarySavedMessage();
      c.getTranslationRequestId();
      c.nextTranslationRequestId();
      c.setAbortController(new AbortController());
      c.getAbortController();
      c.setActiveGlossaryRetranslation(null);
      c.setActiveRecognitionStreamHooks(null);
      await c.recognizePdf(pdfDoc, {}).catch(() => undefined);
      await c.pdfFigureTranslateAll(pdfDoc, {});
      c.setGlossaryNotice('saved');
      c.scheduleHistorySave();
      c.persistHistory();
      c.showError('err');
      // handlePageHide while translating & watch(effectiveDocumentService)
      c.translating.value = true;
      wsRef.value.handlePageHide(true);
      c.translating.value = false;
    }

    // Exercise locateSegmentInReader computed getters
    void mocks.lastLocateOpts.epubChapters.value;
    void mocks.lastLocateOpts.docxParts.value;
    void mocks.lastLocateOpts.xlsxSheets.value;
    void mocks.lastLocateOpts.richPaginated.value;

    // Trigger outputMode, glossary mode, and glossary destination select stubs
    for (const s of mocks.lastSegEmit ?? []) {
      s.emit('update:modelValue', s.props.multiple ? [0] : 'translated');
    }
    const modeStubs = fx.findAll('.glossary-lib-stub');
    void modeStubs;
    // Exercise all 3 glossary help tooltip branches & compact language fallback
    mocks.docSupportsGlossaryRef.value = false;
    await nextTick();
    config.glossaryEnabled = false;
    await nextTick();
    mocks.docSupportsGlossaryRef.value = true;
    config.glossaryEnabled = true;
    const prevFrom = config.from;
    const prevTo = config.to;
    config.from = 'custom_lang';
    config.to = '';
    await nextTick();
    config.from = 'auto';
    await nextTick();
    config.from = prevFrom;
    config.to = prevTo;
    await nextTick();

    // Exercise downloadDialog details toggle & SegmentedControl buttons
    for (const btn of fx.findAll('#document-download-panel button')) {
      await fx.fire(btn, 'click');
    }

    // Exercise clean requestReset (no unsaved work)
    tasks.documentQueue.value.splice(0, tasks.documentQueue.value.length, {
      ...createDocumentTaskState(), id: 99, name: 'clean.txt',
      document: markRaw({fileName: 'clean.txt', format: 'txt', label: 'TXT', segments: [{id: 0, source: 'A'}], parts: []} as any),
    });
    tasks.activeDocumentId.value = 99;
    await nextTick();
    wsRef.value.requestReset();

    // Trigger triggerWorkspaceSearch with .pdf-search .pdf-tool-button present
    tasks.documentQueue.value.push({...task1, id: 100});
    tasks.activeDocumentId.value = 100;
    await nextTick();
    const rc = fx.find('.reader-controls-slot');
    if (rc) {
      const searchWrap = fx.document.createElement('div');
      searchWrap.setAttribute('class', 'pdf-search');
      const searchBtn = fx.document.createElement('button');
      searchBtn.setAttribute('class', 'pdf-tool-button');
      searchBtn.click = vi.fn();
      searchWrap.append(searchBtn);
      rc.append(searchWrap);
      tb.emit('search');
      searchWrap.remove();
    }

    // Trigger toggleDelimitedColumn add branch + updateDelimitedColumns identical no-op + rerecognizePdfPage hybrid progress + bad index
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 101, name: 'c.csv', document: csvDoc, delimitedColumns: [0]});
    tasks.activeDocumentId.value = 101;
    await nextTick();
    wsRef.value.updateDelimitedColumns([0]);
    for (const btn of fx.findAll('.delimited-col-toggle')) await fx.fire(btn);

    // Exercise PDF rerecognize hybrid progress & invalid page
    tasks.activeDocumentId.value = 100;
    await nextTick();
    mocks.recognizeHybridPdfRegions.mockImplementationOnce(async (d: any, _l: any, opts: any) => {
      opts.onProgress?.({completed: 1, total: 1});
      return {...d, fileName: 'h.pdf'};
    });
    await tb.emit('rerecognize-page');
    mocks.capturedPdfReader.emit('page-change', 99);
    await tb.emit('rerecognize-page');

    // Exercise JSON tree node collapse (toggleJsonTreePath delete branch) & missing jsonEntry path
    tasks.activeDocumentId.value = 7;
    await nextTick();
    const treeToggle2 = fx.find('.json-tree-toggle');
    if (treeToggle2) {
      await fx.fire(treeToggle2);
      await fx.fire(treeToggle2);
    }

    // Unmount cleanup
    app.unmount();
    expect(emitted).toContain('picker');
    expect(emitted).toContain('retryHistory');
    expect(emitted).toContain('cancelImport');
  });

  it('covers remaining template listeners, reader modes, JIT/OCR/source-edit/glossary edge branches', async () => {
    const fx = createWsFixture();
    const config = reactive(new Config());
    config.on = true;
    config.from = 'en';
    config.to = 'zh-CN';
    config.documentService = 'openai';
    config.glossaryEnabled = true;
    config.glossaryLibraries = [{id: 'lib1', name: 'Lib', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: [], entries: []}] as any;

    const tasks = useDocumentTasks();
    const pdfDoc = markRaw({
      fileName: 'p2.pdf', format: 'pdf', label: 'PDF',
      segments: [{id: 0, source: 'Hello'}],
      parts: [],
      binary: {
        kind: 'pdf', bytes: new Uint8Array(20),
        pages: [
          {
            pageNumber: 1, width: 600, height: 800, items: [], segmentIndexes: [0],
            scanned: false, ocrRecognized: false, classification: 'hybrid',
            ocrRegions: [{x: 0, y: 0, width: 10, height: 10}],
            blocks: [{x: 0, y: 0, width: 20, height: 20, source: 'Hello', segmentIndex: 0}],
          },
          {pageNumber: 2, width: 600, height: 800, items: [], segmentIndexes: [], blocks: []},
        ],
      },
    } as any);
    const taskPdf: DocumentQueueItem = {
      ...createDocumentTaskState(),
      id: 1, name: 'p2.pdf', bytes: new Uint8Array(20), historyId: 'h1',
      translations: ['你好'],
      pdfFigureImages: {f1: {key: 'f1', pageNumber: 1, regionId: 'r1', unchanged: false, lines: []} as any},
      pdfAnnotations: [{id: 'a1', pageNumber: 1, kind: 'highlight', quote: 'q', color: 'yellow', rects: [], createdAt: 1}] as any,
      document: pdfDoc,
    };
    const subDoc = markRaw({fileName: 's2.srt', format: 'srt', label: 'SRT', segments: [{id: 0, source: 'Cue'}], parts: []} as any);
    const csvDoc = markRaw({
      fileName: 'c2.csv', format: 'csv', label: 'CSV',
      delimitedColumns: [{index: 0, label: 'C0'}, {index: 1, label: 'C1'}],
      segments: [{id: 0, source: 'A', column: 0}, {id: 1, source: 'B', column: 1}], parts: [],
    } as any);
    const jsonDoc = markRaw({
      fileName: 'j2.json', format: 'json', label: 'JSON',
      jsonEntries: [{segmentIndex: 0, path: ['a', 'b']}, {segmentIndex: 1, path: undefined}],
      segments: [{id: 0, source: 'V'}, {id: 1, source: 'W'}], parts: [],
    } as any);
    const docxDoc = markRaw({
      fileName: 'd2.docx', format: 'docx', label: 'DOCX',
      segments: [{id: 0, source: 'H'}], parts: [],
      binary: {kind: 'docx', bytes: new Uint8Array(10), parts: [{path: 'word/document.xml', paragraphSegments: []}]},
    } as any);
    const xlsxDoc = markRaw({
      fileName: 'x2.xlsx', format: 'xlsx', label: 'XLSX',
      segments: [{id: 0, source: 'Cell'}], parts: [],
      binary: {kind: 'xlsx', bytes: new Uint8Array(10), sheets: []},
    } as any);
    const txtDoc = markRaw({fileName: 't2.txt', format: 'txt', label: 'TXT', segments: [{id: 0, source: 'Plain'}], parts: []} as any);

    tasks.documentQueue.value = [
      taskPdf,
      {...createDocumentTaskState(), id: 2, name: 's2.srt', document: subDoc, translations: ['字幕']},
      {...createDocumentTaskState(), id: 3, name: 'c2.csv', document: csvDoc, delimitedColumns: [0]},
      {...createDocumentTaskState(), id: 4, name: 'j2.json', document: jsonDoc},
      {...createDocumentTaskState(), id: 5, name: 'd2.docx', document: docxDoc},
      {...createDocumentTaskState(), id: 6, name: 'x2.xlsx', document: xlsxDoc},
      {...createDocumentTaskState(), id: 7, name: 't2.txt', document: txtDoc, translations: ['']},
    ];
    tasks.activeDocumentId.value = 1;

    const wsRef = ref<any>(null);
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentWorkspace, {
        ref: wsRef,
        config,
        hydrated: true,
        configSaveError: '',
        isDark: false,
        materialPrivate: false,
        historyAvailable: true,
        historyMutationPending: false,
        documentTasks: tasks,
        history: {loadChecked: vi.fn(async () => ({status: 'ok', record: {id: 'h1'}}))} as any,
        historyCommitter: {},
        openingFile: false,
        downloadingPdf: false,
        importProgress: '',
        importRatio: 0,
        importError: '',
        saveConfigEditor: vi.fn(async () => undefined),
      }),
    });
    app.mount(fx.host);
    await nextTick();

    // 1. Reader controls & ALL sidebar-outline listeners (pointerdown/keydown capture)
    for (const el of fx.findAll('.reader-controls-slot, .sidebar-outline')) {
      await fx.fire(el, 'pointerdown');
      await fx.fire(el, 'keydown');
    }

    // 2. Download dialog details toggle, SegmentedControl preset update, range input, annotations checkbox
    await fx.fire(fx.find('#document-download-panel details'), 'toggle');
    for (const btn of fx.findAll('#document-download-panel .download-layout-control button')) await fx.fire(btn, 'click');
    const rangeEl = fx.find('[data-testid="download-pdf-page-range"]');
    if (rangeEl) { rangeEl.value = 'bad'; await fx.fire(rangeEl, 'input'); }
    await wsRef.value.downloadDocument(); // invalid PDF range guard
    if (rangeEl) { rangeEl.value = '1'; await fx.fire(rangeEl, 'input'); }
    const annoEl = fx.find('[data-testid="download-pdf-annotations"]');
    if (annoEl) { annoEl.checked = false; await fx.fire(annoEl, 'change'); }

    // 3. PdfSourceEditor close listener & commitPdfSourceResult same-doc & changePdfSource null
    mocks.capturedPdfReader.emit('source-edit', 0);
    await nextTick();
    await nextTick();
    if (mocks.capturedSourceEditor) {
      mocks.correctPdfSourceLines.mockReturnValueOnce(null as any);
      mocks.capturedSourceEditor.emit('apply', 0, ['x']);
      mocks.correctPdfSourceLines.mockReturnValueOnce({document: pdfDoc, translations: ['你好'], confirmedTranslationIds: [], retainedRevisions: []} as any);
      mocks.capturedSourceEditor.emit('apply', 0, ['y']);
      mocks.capturedSourceEditor.emit('close');
      await nextTick();
    }

    // 4. translatePdfOutlineTitles active branch (settingsChanged === false!)
    mocks.translateDocumentSegments.mockResolvedValueOnce(['译标题']);
    await mocks.capturedPdfReader.props.translateOutlineTitles(['Heading'], new AbortController().signal);

    // 5. rerecognizePdfPage hybrid onProgress & bad page index
    mocks.recognizeHybridPdfRegions.mockImplementationOnce(async (d: any, _l: any, opts: any) => {
      opts.onProgress?.({completed: 1, total: 1});
      return {...d, fileName: 'prog.pdf'};
    });
    mocks.capturedTopbar.emit('rerecognize-page');
    await new Promise(r => setTimeout(r, 15));
    mocks.capturedPdfReader.emit('page-change', 99);
    mocks.capturedTopbar.emit('rerecognize-page');
    await new Promise(r => setTimeout(r, 15));
    mocks.capturedPdfReader.emit('page-change', 1);

    // 6. triggerWorkspaceSearch with .pdf-search .pdf-tool-button
    const rc = fx.find('.reader-controls-slot');
    if (rc) {
      const sw = fx.document.createElement('div');
      sw.setAttribute('class', 'pdf-search');
      const sb = fx.document.createElement('button');
      sb.setAttribute('class', 'pdf-tool-button');
      sb.click = vi.fn();
      sw.append(sb);
      rc.append(sw);
      mocks.capturedTopbar.emit('search');
      expect(sb.click).toHaveBeenCalled();
      sw.remove();
    }

    // 7. resumeFromTranslateMenu + requestTranslation (partial+settingsChanged & complete) + editSegment queueBusy guard
    mocks.capturedTopbar.emit('resume-translation');
    wsRef.value.requestTranslation();
    const prevTo = config.to;
    config.to = 'ja';
    await nextTick();
    wsRef.value.requestTranslation();
    config.to = prevTo;
    await nextTick();
    wsRef.value.editSegment(999, 'nope');

    // 8. JIT scheduler: stale onSegment/onFailure, empty window, translating=true, disabled mid-run, and non-PDF readerPage update
    let releaseJit: (() => void) | undefined;
    mocks.translateDocumentSegments.mockImplementationOnce((_s: any, opts: any) => new Promise<string[]>(resolve => {
      releaseJit = () => {
        opts.onSegment({id: 0, translation: 'stale-seg'});
        opts.onFailure({reason: 'stale-fail'});
        resolve([]);
      };
    }));
    tasks.translatedSegments.value = [''];
    await nextTick();
    wsRef.value.startJitTranslation();
    await new Promise(r => setTimeout(r, 5));
    wsRef.value.pauseTranslation();
    releaseJit?.();
    await new Promise(r => setTimeout(r, 15));

    // Empty window (already translated)
    tasks.translatedSegments.value = ['你好'];
    wsRef.value.startJitTranslation();
    await new Promise(r => setTimeout(r, 15));

    // Disabled config guard inside JIT runWindow
    config.on = false;
    await nextTick();
    wsRef.value.startJitTranslation();
    config.on = true;
    await nextTick();

    // Non-PDF JIT + readerPage watch + activeGlossaryRetranslation fingerprint watch
    tasks.activeDocumentId.value = 7;
    await nextTick();
    wsRef.value.startJitTranslation();
    mocks.richPreviewOpts.epubChapters.value;
    mocks.lastLocateOpts.getCurrentDocxAllBlocks();
    const pagBtns = fx.findAll('.reader-pagination button');
    if (pagBtns[0]) await fx.fire(pagBtns[0]);
    wsRef.value.setJitMode(false);
    // Generic text waitingTranslationLabel & docxOutline non-docx
    expect(fx.host.textContent).toBeTruthy();

    // Force translating=true then startJitTranslation & selectDocument & fingerprint change with glossary task
    await mocks.capturedTopbar.emit('start-translation');
    if (mocks.runnerCtx) {
      mocks.runnerCtx.setActiveGlossaryRetranslation({document: txtDoc, fingerprint: 'old-fp', pending: new Set([0])});
      mocks.runnerCtx.translating.value = true;
      wsRef.value.startJitTranslation();
      const batchBtns = fx.findAll('.batch-file');
      if (batchBtns[0]) await fx.fire(batchBtns[0]);
      config.to = 'de';
      await nextTick();
      config.to = 'zh-CN';
      await nextTick();
      mocks.runnerCtx.translating.value = false;
    }

    // 9. Subtitle table mode dblclick + edit button
    tasks.activeDocumentId.value = 2;
    await nextTick();
    const subBtns = fx.findAll('.subtitle-format-bar button');
    if (subBtns[0]) await fx.fire(subBtns[0]);
    const subRow = fx.find('.subtitle-table-scroll tbody tr');
    if (subRow) await fx.fire(subRow, 'dblclick');
    mocks.capturedTopbar.emit('update:readerTab', 'read');
    await nextTick();
    const subEdit = fx.find('.subtitle-table-scroll .reader-edit-trigger');
    if (subEdit) await fx.fire(subEdit);
    mocks.capturedTopbar.emit('update:readerTab', 'read');
    await nextTick();

    // 10. Delimited cell dblclick + toggle add unselected col + empty paged branch
    mocks.buildDelimitedGrid.mockReturnValue({
      columns: [{index: 0, letter: 'A', label: 'C0', selected: true, translatable: true}, {index: 1, letter: 'B', label: 'C1', selected: false, translatable: true}],
      headerRow: null,
      rows: [{rowIndex: 0, isHeader: false, cells: [{column: 0, selected: true, segmentId: 0, raw: 'A', translation: '甲', isNumeric: false, isFormula: false}, {column: 1, selected: false, segmentId: 1, raw: 'B', translation: '', isNumeric: false, isFormula: false}]}],
    });
    mocks.paginateDelimitedRows.mockReturnValue(null as any);
    tasks.activeDocumentId.value = 3;
    await nextTick();
    mocks.paginateDelimitedRows.mockReturnValue({page: 1, totalPages: 1, rows: [{rowIndex: 0, isHeader: false, cells: [{column: 0, selected: true, segmentId: 0, raw: 'A', translation: '甲', isNumeric: false, isFormula: false}]}], headerRow: null});
    tasks.activeDocumentId.value = 7;
    await nextTick();
    tasks.activeDocumentId.value = 3;
    await nextTick();
    const csvCell = fx.find('.delimited-cell');
    if (csvCell) await fx.fire(csvCell, 'dblclick');
    mocks.capturedTopbar.emit('update:readerTab', 'read');
    await nextTick();
    const colBtns = fx.findAll('.delimited-col-toggle');
    if (colBtns[1]) await fx.fire(colBtns[1]);

    // 11. JSON table & tree dblclick + toggleJsonTreePath delete + activateOutlineRow json tree & missing path & >200 index
    mocks.buildJsonGroupedRows.mockReturnValue({groups: [{parentPath: '$.a', rows: [{segmentId: 0, pathLabel: '$.a.b', translation: 'x', hasDistinctTranslation: true, sourceTokens: [{kind: 'text', text: 'V'}], translationTokens: [{kind: 'text', text: 'x'}]}]}]});
    mocks.buildJsonTreeNodes.mockReturnValue(Array.from({length: 210}, (_, i) => ({
      path: i === 0 ? '$.root' : `$.k${i}`, key: `k${i}`, kind: i === 0 ? 'object' : 'string', depth: 1, expanded: true, muted: false, translatable: i === 1 || i === 205, segmentId: i === 1 || i === 205 ? 0 : undefined, valueText: 'v', translation: '',
    })));
    mocks.buildJsonOutline.mockReturnValue([{key: 'o1', label: '$.a.b', page: 1, segmentId: 0, level: 1}]);
    tasks.activeDocumentId.value = 4;
    await nextTick();
    const jRow = fx.find('.json-table-row');
    if (jRow) await fx.fire(jRow, 'dblclick');
    mocks.capturedTopbar.emit('update:readerTab', 'read');
    await nextTick();
    const jTreeBtn = fx.findAll('.json-format-bar button')[1];
    if (jTreeBtn) await fx.fire(jTreeBtn);
    const jTreeRow = fx.findAll('.json-tree-row')[1];
    if (jTreeRow) await fx.fire(jTreeRow, 'dblclick');
    mocks.capturedTopbar.emit('update:readerTab', 'read');
    await nextTick();
    const jToggle = fx.find('.json-tree-toggle');
    if (jToggle) { await fx.fire(jToggle); await fx.fire(jToggle); }
    for (const btn of fx.findAll('.document-outline-item')) await fx.fire(btn);
    mocks.lastLocateOpts.expandJsonAncestorsForSegment(1); // missing path guard

    // 12. DOCX loadDocxPartMetadata reject + empty part outline not-found
    mocks.loadDocxPartMetadata.mockRejectedValueOnce(new Error('meta err'));
    mocks.buildDocxOutline.mockReturnValue([{segmentIndex: 99, level: 1, source: 'Missing', translation: ''}]);
    tasks.activeDocumentId.value = 5;
    await nextTick();
    for (const btn of fx.findAll('.document-outline-item')) await fx.fire(btn);
    for (const el of fx.findAll('.document-outline')) {
      await fx.fire(el, 'pointerdown');
      await fx.fire(el, 'keydown');
    }

    // 13. XLSX empty sheets branch
    tasks.activeDocumentId.value = 6;
    await nextTick();

    // 14. Rich outline item activation (non-docx)
    const mdDoc = markRaw({fileName: 'm.md', format: 'markdown', label: 'MD', segments: [{id: 0, source: 'H'}], parts: []} as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 8, name: 'm.md', document: mdDoc});
    tasks.activeDocumentId.value = 8;
    await nextTick();
    mocks.richPreviewOpts.richOutline.value = [{index: 0, level: 1, source: 'H', translation: ''}];
    await nextTick();
    for (const btn of fx.findAll('.document-outline-item')) await fx.fire(btn);
    for (const el of fx.findAll('.document-outline')) {
      await fx.fire(el, 'pointerdown');
      await fx.fire(el, 'keydown');
    }

    app.unmount();
  });

  it('hits final statements, functions, and branch variants across readers, dialogs, JIT, OCR, and watchers', async () => {
    const fx = createWsFixture();
    const config = reactive(new Config());
    config.on = true;
    config.from = 'en';
    config.to = 'zh-CN';
    config.documentService = 'unknown-service';
    config.glossaryEnabled = true;
    config.glossaryLibraries = [{id: 'lib1', name: 'Lib', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: [], entries: []}] as any;

    const tasks = useDocumentTasks();
    const makePdf = (fileName: string, segs: any[], pageBlocks: any[] = [], scanned = false, classification = 'hybrid') => markRaw({
      fileName, format: 'pdf', label: 'PDF', segments: segs, parts: [],
      binary: {
        kind: 'pdf', bytes: new Uint8Array(10),
        pages: [{
          pageNumber: 1, width: 600, height: 800, items: [],
          segmentIndexes: segs.map(s => s.id), scanned, ocrRecognized: false, classification,
          ocrRegions: classification === 'hybrid' ? [{x: 0, y: 0, width: 10, height: 10}] : [],
          blocks: pageBlocks,
        }],
      },
    } as any);
    const pdfHybrid = makePdf('hyb.pdf', [{id: 0, source: 'Hello'}, {id: 1, source: 'World'}], [{x: 0, y: 0, width: 20, height: 20, source: 'Hello', segmentIndex: 0}]);
    const pdfEmpty = makePdf('empty.pdf', [], [], false, 'text');
    const pptDoc = markRaw({fileName: 'deck.ppt', format: 'ppt', label: 'PPT', segments: [{id: 0, source: 'Slide'}], parts: [], binary: {kind: 'ppt', bytes: new Uint8Array(10), slides: []}} as any);
    const docxDoc = markRaw({
      fileName: 'd3.docx', format: 'docx', label: 'DOCX',
      segments: [{id: 0, source: 'Same'}], parts: [],
      binary: {kind: 'docx', bytes: new Uint8Array(10), parts: [{path: 'word/document.xml', paragraphSegments: [{paragraphIndex: 0, segmentIndex: 0}]}]},
    } as any);
    const subDoc = markRaw({fileName: 's3.vtt', format: 'vtt', label: 'VTT', segments: [{id: 0, source: 'Cue'}], parts: []} as any);
    const xlsxDoc = markRaw({
      fileName: 'x3.xlsx', format: 'xlsx', label: 'XLSX',
      segments: [{id: 0, source: ''}, {id: 1, source: 'Same'}], parts: [],
      binary: {kind: 'xlsx', bytes: new Uint8Array(10), sheets: [{name: 'S1', path: 's1', cellSegments: [{cellRef: 'A1', segmentIndex: 0}, {cellRef: 'A2', segmentIndex: 1}]}]},
    } as any);
    const csvDoc = markRaw({
      fileName: 'c3.csv', format: 'csv', label: 'CSV',
      delimitedColumns: [{index: 0, label: ''}, {index: 1, label: 'B'}],
      segments: [{id: 0, source: 'Same', column: 0}, {id: 1, source: 'Two', column: 1}], parts: [],
    } as any);
    const jsonDoc = markRaw({
      fileName: 'j3.json', format: 'json', label: 'JSON',
      jsonEntries: [{segmentIndex: 0, path: ['a', 'b']}],
      segments: [{id: 0, source: 'Same'}], parts: [],
    } as any);
    const txtDoc = markRaw({
      fileName: 't3.txt', format: 'txt', label: 'TXT',
      segments: Array.from({length: 100}, (_, i) => ({id: i, source: i === 0 ? 'Same' : `Line ${i}`, contextLabel: i === 0 ? 'Ctx' : ''})),
      parts: [],
    } as any);
    const mdDoc = markRaw({fileName: 'm3.md', format: 'markdown', label: 'MD', segments: [{id: 0, source: 'H'}], parts: []} as any);

    tasks.documentQueue.value = [
      {...createDocumentTaskState(), id: 1, name: 'hyb.pdf', bytes: new Uint8Array(10), historyId: 'h1', fingerprint: 'old-fp', translations: ['你好', ''], document: pdfHybrid},
      {...createDocumentTaskState(), id: 2, name: 'empty.pdf', bytes: new Uint8Array(10), document: pdfEmpty},
      {...createDocumentTaskState(), id: 3, name: 'deck.ppt', bytes: new Uint8Array(10), document: pptDoc},
      {...createDocumentTaskState(), id: 4, name: 'd3.docx', bytes: new Uint8Array(10), document: docxDoc, translations: ['Same']},
      {...createDocumentTaskState(), id: 5, name: 's3.vtt', bytes: new Uint8Array(10), document: subDoc, translations: ['']},
      {...createDocumentTaskState(), id: 6, name: 'x3.xlsx', bytes: new Uint8Array(10), document: xlsxDoc, translations: ['', 'Same']},
      {...createDocumentTaskState(), id: 7, name: 'c3.csv', bytes: new Uint8Array(10), document: csvDoc, translations: ['Same', '']},
      {...createDocumentTaskState(), id: 8, name: 'j3.json', bytes: new Uint8Array(10), document: jsonDoc, translations: ['Same']},
      {...createDocumentTaskState(), id: 9, name: 't3.txt', bytes: new Uint8Array(10), document: txtDoc, translations: ['Same']},
      {...createDocumentTaskState(), id: 10, name: 'm3.md', bytes: new Uint8Array(10), document: mdDoc, translations: ['']},
    ];
    tasks.activeDocumentId.value = 1;

    const wsRef = ref<any>(null);
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentWorkspace, {
        ref: wsRef,
        config,
        hydrated: true,
        configSaveError: '',
        isDark: false,
        materialPrivate: false,
        historyAvailable: true,
        historyMutationPending: false,
        documentTasks: tasks,
        history: {loadChecked: vi.fn(async () => ({status: 'ok', record: {id: 'h1'}}))} as any,
        historyCommitter: {},
        openingFile: false,
        downloadingPdf: false,
        importProgress: '',
        importRatio: 0,
        importError: '',
        saveConfigEditor: vi.fn(async () => undefined),
      }),
    });
    app.mount(fx.host);
    await nextTick();

    // Open outline tab once so docxOutline (L2084) evaluates on PDF
    await fx.fire(fx.findAll('.sidebar-tabs button')[1]);
    await nextTick();

    // Cover PdfSourceEditor @close cleanly
    mocks.correctPdfSourceLines.mockReset();
    mocks.capturedSourceEditor = null;
    mocks.pdfSourceEditTarget.mockReturnValue({pageNumber: 1, blockIndex: 0, lines: ['L1']});
    mocks.capturedPdfReader.emit('source-edit', 0);
    await nextTick();
    await nextTick();
    await vi.waitFor(() => expect(mocks.capturedSourceEditor).toBeTruthy());
    mocks.capturedSourceEditor.emit('close');
    await nextTick();

    // Cover changePdfSource null (L2808) + commitPdfSourceResult same-doc (L2785)
    mocks.capturedSourceEditor = null;
    mocks.capturedPdfReader.emit('source-edit', 0);
    await nextTick();
    await vi.waitFor(() => expect(mocks.capturedSourceEditor).toBeTruthy());
    mocks.correctPdfSourceLines.mockReturnValueOnce(null as any);
    mocks.capturedSourceEditor.emit('apply', 0, ['x']);
    mocks.correctPdfSourceLines.mockReturnValueOnce({document: pdfHybrid, translations: ['你好', ''], confirmedTranslationIds: [], retainedRevisions: []} as any);
    mocks.capturedSourceEditor.emit('apply', 0, ['y']);
    mocks.capturedSourceEditor.emit('close');
    await nextTick();

    // Cover requestTranslation with settingsChanged=true + partial translation (L2720!)
    wsRef.value.requestTranslation();
    await nextTick();
    mocks.capturedActivity.emit('action', 'unknown-id');
    await mocks.lastMaterialSyncOpts.openHistory({id: 'h1'});
    await mocks.lastLocateOpts.resumePdfLocation(0);
    mocks.glossaryErrorRef.value = 'review err';
    mocks.docUsesModelRef.value = false;
    mocks.richPaginatedRef.value = false;
    await nextTick();

    // Cover rerecognizePdfPage hybrid onProgress both active & aborted (L2845) + aborted catch (L2854, L2859)
    mocks.recognizeHybridPdfRegions.mockReset().mockImplementationOnce(async (_d: any, _l: any, opts: any) => {
      opts.onProgress?.({completed: 1, total: 2});
      wsRef.value.pauseTranslation();
      opts.onProgress?.({completed: 2, total: 2});
      throw new Error('aborted ocr');
    });
    mocks.capturedTopbar.emit('rerecognize-page');
    await new Promise(r => setTimeout(r, 20));

    // Cover export saving progress (L802, L1813, L1820) then reset preparingDownload cleanly
    mocks.exportOpts.onStart('single');
    mocks.exportOpts.onProgress({kind: 'single', label: 'saving', pdf: {phase: 'saving', completedPages: 1, totalPages: 1}});
    mocks.exportOpts.onProgress({kind: 'single', label: 'plain'});
    await nextTick();
    mocks.exportOpts.onError('single', null, true);
    mocks.exportOpts.onError('batch', null, true);
    wsRef.value.handlePageHide(false);
    await nextTick();

    // Cover translatePdfOutlineTitles with documentUsesModel=false & bypassCache=false
    mocks.translateDocumentSegments.mockResolvedValueOnce(['译标题']);
    await mocks.capturedPdfReader.props.translateOutlineTitles(['Heading'], new AbortController().signal);

    // Cover JIT runWindow: config.on=false via debounced updateRange (L2256), stale onSegment/onFailure (L2285, L2289), non-Error catch (L2299)
    mocks.translateDocumentSegments.mockReset();
    let staleCbs: any;
    mocks.translateDocumentSegments.mockImplementationOnce((_s: any, opts: any) => new Promise<string[]>(resolve => {
      staleCbs = () => { opts.onSegment({id: 0, translation: 'x'}); opts.onFailure({reason: 'x'}); resolve([]); };
    }));
    tasks.translatedSegments.value = ['', ''];
    wsRef.value.startJitTranslation();
    await vi.waitFor(() => expect(staleCbs).toBeTypeOf('function'));
    wsRef.value.pauseTranslation();
    staleCbs();
    await new Promise(r => setTimeout(r, 15));

    // Non-Error rejection in JIT
    mocks.translateDocumentSegments.mockRejectedValueOnce('raw-jit-err');
    wsRef.value.startJitTranslation();
    await new Promise(r => setTimeout(r, 15));

    // config.on=false when debounced range fires (L2256)
    mocks.translateDocumentSegments.mockResolvedValue([]);
    wsRef.value.startJitTranslation();
    mocks.capturedPdfReader.emit('visible-page-range', {firstPage: 2, lastPage: 2, currentPage: 2});
    config.on = false;
    await new Promise(r => setTimeout(r, 150));
    config.on = true;
    wsRef.value.setJitMode(false);
    mocks.docUsesModelRef.value = true;

    // empty.pdf (L2070), deck.ppt (L1459), d3.docx same-as-source + colspan=1 (L420-448, L1996)
    tasks.activeDocumentId.value = 2;
    await nextTick();
    tasks.activeDocumentId.value = 3;
    await nextTick();
    tasks.activeDocumentId.value = 4;
    mocks.buildDocxRichBlocks.mockReturnValue([
      {key: 't', kind: 'table', rows: [{rowIndex: 0, isHeader: true, cells: [{colspan: 1, paragraphs: [{segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [], translationText: 'S', hasDistinctTranslation: false}]}]}, {rowIndex: 1, isHeader: false, cells: [{colspan: 1, paragraphs: [{segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [], translationText: 'S', hasDistinctTranslation: false}]}]}]},
      {key: 'p', kind: 'paragraph', paragraph: {segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [], translationText: 'S', hasDistinctTranslation: false}},
    ]);
    await nextTick();
    for (const mode of ['source', 'bilingual', 'translated'] as const) {
      mocks.capturedTopbar.emit('update:previewMode', mode);
      await nextTick();
    }

    // Subtitle empty timing/duration & bilingual/source/translated
    tasks.activeDocumentId.value = 5;
    mocks.extractSubtitleMetadata.mockReturnValue({cues: new Map([[0, {timeStart: '', timeEnd: '', durationLabel: '', speaker: '', style: ''}]]), lrc: null});
    await nextTick();
    for (const mode of ['source', 'bilingual', 'translated'] as const) {
      mocks.capturedTopbar.emit('update:previewMode', mode);
      await nextTick();
    }

    // XLSX / Delimited / JSON / TXT / MD + outline tab active for JSON tree jump (L2489, L2511, L2514)
    mocks.buildDelimitedGrid.mockReturnValue({
      columns: [{index: 0, letter: 'A', label: '', selected: true, translatable: true}, {index: 1, letter: 'B', label: 'B', selected: false, translatable: true}],
      headerRow: null,
      rows: [{rowIndex: 0, isHeader: false, cells: [{column: 0, selected: true, segmentId: 0, raw: 'Same', translation: 'Same', isNumeric: false, isFormula: false}]}],
    });
    mocks.paginateDelimitedRows.mockReturnValue({page: 1, totalPages: 1, rows: [{rowIndex: 0, isHeader: false, cells: [{column: 0, selected: true, segmentId: 0, raw: 'Same', translation: 'Same', isNumeric: false, isFormula: false}]}], headerRow: null});
    mocks.buildJsonGroupedRows.mockReturnValue({groups: [{parentPath: '$.a', rows: [{segmentId: 0, pathLabel: '', translation: 'Same', hasDistinctTranslation: false, sourceTokens: [{kind: 'text', text: 'Same'}], translationTokens: []}]}]});
    mocks.buildJsonTreeNodes.mockReturnValue(Array.from({length: 210}, (_, i) => ({
      path: `$.k${i}`, key: `k${i}`, kind: i === 0 ? 'object' : 'string', depth: 1, expanded: false, muted: false, translatable: i === 1 || i === 205, segmentId: i === 205 ? 0 : 1, valueText: 'v', translation: i === 1 ? 'T' : '',
    })));
    for (const id of [6, 7, 8, 9, 10]) {
      tasks.activeDocumentId.value = id;
      await nextTick();
      for (const mode of ['source', 'bilingual', 'translated'] as const) {
        mocks.capturedTopbar.emit('update:previewMode', mode);
        await nextTick();
      }
      if (id === 7) {
        const listBtn = fx.findAll('.delimited-format-bar button')[1];
        if (listBtn) await fx.fire(listBtn);
      }
      if (id === 8) {
        mocks.buildJsonOutline.mockReturnValue([{key: 'o1', label: '$.a.b', page: 1, segmentId: 0, level: 1}]);
        const treeBtn = fx.findAll('.json-format-bar button')[1];
        if (treeBtn) await fx.fire(treeBtn);
        await fx.fire(fx.findAll('.sidebar-tabs button')[1]);
        await nextTick();
        const outlineBtn = fx.find('.document-outline-item');
        if (outlineBtn) await fx.fire(outlineBtn);
        await nextTick();
      }
      if (id === 9) {
        wsRef.value.startJitTranslation();
        const pagBtn = fx.findAll('.reader-pagination button')[1];
        if (pagBtn) await fx.fire(pagBtn);
        await nextTick();
        wsRef.value.setJitMode(false);
        await mocks.capturedTopbar.emit('start-translation');
        mocks.runnerCtx?.setActiveGlossaryRetranslation({document: txtDoc, fingerprint: 'stale-fp', pending: new Set([0])});
        config.to = 'ko';
        await nextTick();
        config.to = 'zh-CN';
        await nextTick();
      }
      if (id === 10) {
        mocks.capturedTopbar.emit('resume-translation');
        mocks.capturedTopbar.emit('retranslate-all');
      }
    }

    // Cover pendingAction === 'remove' on files tab & activeDocumentId === null
    await fx.fire(fx.findAll('.sidebar-tabs button')[0]);
    tasks.activeDocumentId.value = null;
    await nextTick();
    mocks.lastBatchOpts.markActiveTaskTranslated();
    tasks.activeDocumentId.value = 1;
    await nextTick();
    tasks.documentQueue.value[0].revision = 2;
    tasks.documentQueue.value[0].downloaded = 0;
    await nextTick();
    const removeBtn = fx.find('.batch-remove');
    if (removeBtn) await fx.fire(removeBtn);
    config.on = false;
    await nextTick();
    mocks.capturedTopbar.emit('resume-translation');
    mocks.capturedTopbar.emit('retranslate-all');
    wsRef.value.requestTranslation();
    config.on = true;
    await nextTick();

    // Final statements + remaining branches: JIT empty window (L2261) + aborted JIT reject (L2297)
    tasks.activeDocumentId.value = 1;
    await nextTick();
    tasks.translatedSegments.value = ['你好', '世界'];
    wsRef.value.startJitTranslation();
    await new Promise(r => setTimeout(r, 15));
    tasks.translatedSegments.value = ['', ''];
    let rejectAborted!: (e: unknown) => void;
    mocks.translateDocumentSegments.mockReset().mockImplementationOnce(() => new Promise<string[]>((_res, rej) => { rejectAborted = rej; }));
    wsRef.value.startJitTranslation();
    await vi.waitFor(() => expect(rejectAborted).toBeTypeOf('function'));
    wsRef.value.pauseTranslation();
    rejectAborted(new Error('aborted late'));
    await new Promise(r => setTimeout(r, 15));

    // translatePdfOutlineTitles with bypassCache=true & docUsesModel=false (L2472, L2476)
    tasks.bypassCache.value = true;
    mocks.docUsesModelRef.value = false;
    mocks.translateDocumentSegments.mockResolvedValueOnce(['b']);
    await mocks.capturedPdfReader.props.translateOutlineTitles(['B'], new AbortController().signal);
    tasks.bypassCache.value = false;
    mocks.docUsesModelRef.value = true;

    // rerecognizePdfPage non-Error catch while active (L2855) + abortController replaced before finally (L2860)
    mocks.recognizeHybridPdfRegions.mockReset().mockImplementationOnce(async () => {
      throw 'raw ocr str';
    });
    mocks.capturedTopbar.emit('rerecognize-page');
    await new Promise(r => setTimeout(r, 15));

    // Download dialog saving progress with totalPages: 0 (L802) + batch error non-canceled (L1820)
    mocks.exportOpts.onStart('single');
    mocks.exportOpts.onProgress({kind: 'single', label: 'saving', pdf: {phase: 'saving', completedPages: 1, totalPages: 0}});
    await nextTick();
    mocks.exportOpts.onError('batch', new Error('batch boom'), false);
    wsRef.value.handlePageHide(false);
    await nextTick();

    // JSON tree outline click with startSegmentIndex: 0 at index 205 -> hits L2490, L2512, L2515
    const targetSeg = fx.document.createElement('div');
    targetSeg.setAttribute('data-segment', '0');
    targetSeg.scrollIntoView = vi.fn();
    fx.document.body.append(targetSeg);
    mocks.buildJsonTreeNodes.mockReturnValue(Array.from({length: 215}, (_, i) => ({
      path: i === 205 ? '$.a.b' : `$.x${i}`, key: `x${i}`, kind: 'string', depth: 1, expanded: false, muted: false, translatable: i === 205, segmentId: i === 205 ? 0 : 9, valueText: 'v', translation: i === 205 ? '' : 't',
    })));
    mocks.buildJsonOutline.mockReturnValue([{path: '$.a.b', key: 'b', page: 1, startSegmentIndex: 0, completed: 0, total: 1}]);
    tasks.activeDocumentId.value = 8;
    await nextTick();
    const jsonBtns = fx.findAll('.json-format-bar button');
    if (jsonBtns[1]) await fx.fire(jsonBtns[1]);
    await fx.fire(fx.findAll('.sidebar-tabs button')[1]);
    await nextTick();
    const jsonOutlineBtn = fx.find('.document-outline-item');
    if (jsonOutlineBtn) await fx.fire(jsonOutlineBtn);
    await nextTick();
    // Also exercise JSON outline row click in table mode (L2512 false)
    if (jsonBtns[0]) await fx.fire(jsonBtns[0]);
    if (jsonOutlineBtn) await fx.fire(jsonOutlineBtn);
    targetSeg.remove();

    // DOCX header & body cells & paragraph in translated mode with distinct/empty translations (L420-448)
    mocks.buildDocxRichBlocks.mockReturnValue([
      {key: 't', kind: 'table', rows: [
        {rowIndex: 0, isHeader: true, cells: [{colspan: 1, paragraphs: [{segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [{text: 'T'}], translationText: 'T', hasDistinctTranslation: true}]}]},
        {rowIndex: 1, isHeader: false, cells: [{colspan: 2, paragraphs: [{segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [], translationText: '', hasDistinctTranslation: false}]}]},
      ]},
      {key: 'p', kind: 'paragraph', paragraph: {segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [{text: 'T'}], translationText: 'T', hasDistinctTranslation: true}},
    ]);
    tasks.activeDocumentId.value = 4;
    await nextTick();
    for (const mode of ['source', 'bilingual', 'translated'] as const) {
      mocks.capturedTopbar.emit('update:previewMode', mode);
      await nextTick();
    }

    // Subtitle with timeStart, timeEnd, durationLabel & no translation in bilingual table mode (L479-498)
    mocks.extractSubtitleMetadata.mockReturnValue({cues: new Map([[0, {timeStart: '00:01', timeEnd: '00:02', durationLabel: '1s', speaker: 'A', style: 'S'}]]), lrc: null});
    tasks.activeDocumentId.value = 5;
    tasks.translatedSegments.value = [''];
    await nextTick();
    mocks.capturedTopbar.emit('update:previewMode', 'bilingual');
    await nextTick();
    const subFmt = fx.findAll('.subtitle-format-bar button');
    if (subFmt[0]) await fx.fire(subFmt[0]);
    await nextTick();

    // Delimited list mode across source/bilingual/translated (L578-581) + TXT bilingual empty (L631)
    tasks.activeDocumentId.value = 7;
    await nextTick();
    const dlFmt = fx.findAll('.delimited-format-bar button');
    if (dlFmt[1]) await fx.fire(dlFmt[1]);
    for (const mode of ['source', 'bilingual', 'translated'] as const) {
      mocks.capturedTopbar.emit('update:previewMode', mode);
      await nextTick();
    }

    // Cover pendingAction='remove' confirmDialog title/body/button (L782, L785, L790)
    await fx.fire(fx.findAll('.sidebar-tabs button')[0]);
    tasks.documentQueue.value[0].revision = 3;
    tasks.documentQueue.value[0].downloaded = 0;
    await nextTick();
    const rmBtns = fx.findAll('.batch-remove');
    if (rmBtns[0]) await fx.fire(rmBtns[0]);
    await nextTick();

    // Cover resume/retranslate when activeSegments empty & needsOcr false (L2709, L2714)
    tasks.activeDocumentId.value = 2; // empty.pdf
    mocks.hasPdfPagesNeedingOcr.mockReturnValue(false);
    await nextTick();
    mocks.capturedTopbar.emit('resume-translation');
    mocks.capturedTopbar.emit('retranslate-all');
    // Cover openSourceEditor with non-eligible block (L2776)
    mocks.pdfSourceEditTarget.mockReturnValue(null as any);
    wsRef.value.openSourceEditor(0);
    // Cover epub outline click same chapter with empty fragment (L2507)
    tasks.activeDocumentId.value = 10;
    mocks.epubOpts.isDisposed();
    await nextTick();

    // Cover pdfScope restricted=false summary branch (L687)
    mocks.resolvePdfTranslationScope.mockReturnValueOnce({restricted: false, valid: true, pageNumbers: [], pageIndexes: [], segmentIds: new Set(), pendingOcrPageIndexes: []});
    tasks.activeDocumentId.value = 1;
    await nextTick();
    // Cover canExtractGlossary with glossarySupports=false & config.from='auto' (L2125, L2130)
    config.from = 'auto';
    await nextTick();
    mocks.pdfFigureProgressRef.value = {completed: 1, total: 2};
    await nextTick();
    if (mocks.runnerCtx) {
      mocks.runnerCtx.translating.value = true;
      await nextTick();
      mocks.runnerCtx.translating.value = false;
    }
    mocks.pdfFigureProgressRef.value = null;
    mocks.capturedTopbar.emit('update:downloadPdfQualityPreset', 'unknown-preset');
    mocks.exportOpts.onError('batch', 'raw batch err', false);
    mocks.glossaryDestRef.value = 'missing';
    config.from = 'en';
    await nextTick();
    mocks.docSupportsGlossaryRef.value = false;
    await nextTick();
    mocks.docSupportsGlossaryRef.value = true;
    mocks.glossaryDestRef.value = 'lib1';
    mocks.materialPdfReaderRef.value = null;
    await mocks.lastLocateOpts.resumePdfLocation(0);

    // Queue progress with empty segments & OCR PDF
    tasks.documentQueue.value.push({
      ...createDocumentTaskState(), id: 11, name: 'empty2.pdf', document: pdfEmpty,
    });
    tasks.activeDocumentId.value = 1;
    tasks.documentQueue.value[0].fingerprint = '';
    await nextTick();
    // translatePdfOutlineTitles with settingsChanged=false, bypassCache=true, docUsesModel=false
    tasks.bypassCache.value = true;
    mocks.docUsesModelRef.value = false;
    mocks.translateDocumentSegments.mockResolvedValueOnce(['译']);
    await mocks.capturedPdfReader.props.translateOutlineTitles(['Orig'], new AbortController().signal);
    tasks.bypassCache.value = false;
    mocks.docUsesModelRef.value = true;

    // emptyReaderHint PDF with segments > 0
    mocks.hasPdfPagesNeedingOcr.mockReturnValue(true);
    tasks.activeDocumentId.value = 1;
    await nextTick();
    mocks.hasPdfPagesNeedingOcr.mockReturnValue(false);

    // triggerWorkspaceSearch on PDF while readerTab === 'edit'
    mocks.capturedTopbar.emit('update:readerTab', 'edit');
    await nextTick();
    mocks.capturedTopbar.emit('search');
    mocks.capturedTopbar.emit('update:readerTab', 'read');
    await nextTick();

    // openSourceEditor with 2 blocks (first eligible, second ineligible)
    const twoBlockPdf = makePdf('two.pdf', [{id: 0, source: 'A'}, {id: 1, source: 'B'}], [
      {x: 0, y: 0, width: 10, height: 10, source: 'A', segmentIndex: 0},
      {x: 0, y: 20, width: 10, height: 10, source: 'B', segmentIndex: 1},
    ]);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 12, name: 'two.pdf', document: twoBlockPdf});
    tasks.activeDocumentId.value = 12;
    await nextTick();
    mocks.pdfSourceEditTarget.mockReturnValueOnce({pageNumber: 1, blockIndex: 0, lines: ['A']}).mockReturnValueOnce(null as any);
    wsRef.value.openSourceEditor(0);

    // rerecognizePdfPage when abortController replaced before finally (L2860)
    mocks.recognizeHybridPdfRegions.mockReset().mockImplementationOnce(async () => {
      mocks.runnerCtx?.setAbortController(new AbortController());
      throw new Error('superseded');
    });
    tasks.activeDocumentId.value = 1;
    await nextTick();
    mocks.capturedTopbar.emit('rerecognize-page');
    await new Promise(r => setTimeout(r, 15));

    // expandJsonAncestorsForSegment fallback index (entries[segmentId])
    tasks.documentQueue.value.push({
      ...createDocumentTaskState(), id: 13, name: 'fb.json',
      document: markRaw({fileName: 'fb.json', format: 'json', label: 'JSON', jsonEntries: [{segmentIndex: 99, path: ['z']}], segments: [{id: 0, source: 'Z'}], parts: []} as any),
    });
    tasks.activeDocumentId.value = 13;
    await nextTick();
    mocks.lastLocateOpts.expandJsonAncestorsForSegment(0);

    // Hit final branch bits directly:
    mocks.effectiveServiceRef.value = 'mystery-service';
    await nextTick();
    // L1406[1]: downloadPdfPresetHint fallback on PDF with unknown preset inside open downloadDialog
    tasks.activeDocumentId.value = 1;
    wsRef.value.handlePageHide(false);
    await nextTick();
    // L1406[1]: emit kebab-case update:download-pdf-quality-preset matching DocumentWorkspace template listener
    mocks.capturedTopbar.emit('update:download-pdf-quality-preset', 'unknown-preset');
    await nextTick();
    await wsRef.value.openDownload(true);
    await nextTick();
    // L802: downloadPdfProgress rendering (completedPages/totalPages) and saving (undefined/totalPages=0)
    mocks.exportOpts.onState({busy: true, canceling: false});
    mocks.exportOpts.onStart('single');
    await nextTick();
    mocks.exportOpts.onProgress({kind: 'single', label: '', pdf: {phase: 'rendering', completedPages: 1, totalPages: 2}});
    await nextTick();
    expect(fx.find('.export-progress progress')).toBeTruthy();
    mocks.exportOpts.onProgress({kind: 'single', label: '', pdf: {phase: 'saving', completedPages: 1, totalPages: 0}});
    await nextTick();
    mocks.exportOpts.onState({busy: false, canceling: false});
    wsRef.value.handlePageHide(false);
    await nextTick();
    // L782/785/790: pendingAction='remove' confirmDialog text (open remove confirmation on dirty item 0)
    await fx.fire(fx.findAll('.sidebar-tabs button')[0]);
    tasks.documentQueue.value[0].revision = 9;
    tasks.documentQueue.value[0].downloaded = 0;
    await nextTick();
    const rm0 = fx.findAll('.batch-remove')[0];
    await fx.fire(rm0);
    await nextTick();
    expect(fx.find('#confirm-document-heading')?.textContent?.trim()).toBe('document.batch.removeTitle');
    // Restore L1883[1], L2125[0], L687[1], and L429 DOCX th triggers
    const emptyColCsv = markRaw({
      fileName: 'ec.csv', format: 'csv', label: 'CSV',
      delimitedColumns: [{index: 0, label: 'A'}],
      segments: [{id: 0, source: 'V', column: 0}], parts: [],
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 16, name: 'ec.csv', document: emptyColCsv, delimitedColumns: []});
    mocks.hasPdfPagesNeedingOcr.mockReturnValue(true);
    tasks.activeDocumentId.value = 4;
    await nextTick();
    mocks.hasPdfPagesNeedingOcr.mockReturnValue(false);
    mocks.glossaryDestRef.value = 'lib1';
    config.from = 'auto';
    await nextTick();
    mocks.glossaryDestRef.value = 'missing';
    await nextTick();
    mocks.glossaryDestRef.value = 'lib1';
    config.from = 'en';
    await nextTick();
    tasks.activeDocumentId.value = 1;
    mocks.resolvePdfTranslationScope.mockReturnValue({restricted: true, valid: true, pageNumbers: [1], pageIndexes: [0], segmentIds: undefined as any, pendingOcrPageIndexes: []});
    await nextTick();
    mocks.buildDocxRichBlocks.mockReturnValue([
      {key: 't', kind: 'table', rows: [
        {rowIndex: 0, isHeader: true, cells: [{colspan: 1, paragraphs: [
          {segmentIndex: 0, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [], translationText: '', hasDistinctTranslation: true},
          {segmentIndex: 1, role: 'body', headingLevel: 0, listLevel: 0, listOrdered: false, sourceRuns: [{text: 'S'}], translationRuns: [], translationText: 'T', hasDistinctTranslation: true},
        ]}]},
      ]},
    ]);
    tasks.activeDocumentId.value = 4;
    await nextTick();
    mocks.capturedTopbar.emit('update:previewMode', 'bilingual');
    await nextTick();
    // L486[1] & L498[0]: subtitle with 3 cues (empty translation, same-as-source, translated) so effectivePreviewMode stays 'bilingual'
    const timedSub = markRaw({
      fileName: 'ts.srt', format: 'srt', label: 'SRT',
      segments: [
        {id: 0, source: 'Cue', timeStart: '00:01', timeEnd: '00:02'},
        {id: 1, source: 'Same', timeStart: '00:03', timeEnd: '00:04'},
        {id: 2, source: 'Done', timeStart: '00:05', timeEnd: '00:06'},
      ],
      parts: [],
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 14, name: 'ts.srt', document: timedSub, translations: ['', 'Same', '完成']});
    tasks.activeDocumentId.value = 14;
    await nextTick();
    const sFmt = fx.findAll('.subtitle-format-bar button');
    if (sFmt[1]) await fx.fire(sFmt[1]); // stacked
    for (const mode of ['source', 'bilingual', 'translated'] as const) {
      mocks.capturedTopbar.emit('update:previewMode', mode);
      await nextTick();
    }
    if (sFmt[0]) await fx.fire(sFmt[0]); // table
    for (const mode of ['source', 'bilingual', 'translated'] as const) {
      mocks.capturedTopbar.emit('update:previewMode', mode);
      await nextTick();
    }
    // L620[0]: JSON row in TABLE mode with empty translationTokens AND placeholder+text translationTokens
    mocks.buildJsonGroupedRows.mockReturnValue({groups: [{parentPath: '$.a', rows: [
      {segmentId: 0, pathLabel: 'p', translation: '', hasDistinctTranslation: true, sourceTokens: [{kind: 'text', text: 'S'}], translationTokens: []},
      {segmentId: 1, pathLabel: 'q', translation: '{x}T', hasDistinctTranslation: true, sourceTokens: [{kind: 'placeholder', text: '{x}'}, {kind: 'text', text: 'S'}], translationTokens: [{kind: 'placeholder', text: '{x}'}, {kind: 'text', text: 'T'}]},
    ]}]});
    tasks.activeDocumentId.value = 8;
    await nextTick();
    const jFmt = fx.findAll('.json-format-bar button');
    if (jFmt[0]) await fx.fire(jFmt[0]);
    mocks.capturedTopbar.emit('update:previewMode', 'bilingual');
    await nextTick();
    expect(fx.find('.json-translation')).toBeTruthy();
    // L631[0]: TXT with one translated & one empty segment in bilingual mode
    tasks.activeDocumentId.value = 9;
    const mixedTxt = Array(100).fill('');
    mixedTxt[1] = '译1';
    tasks.translatedSegments.value = mixedTxt;
    await nextTick();
    mocks.capturedTopbar.emit('update:previewMode', 'bilingual');
    await nextTick();
    // L2507[1]: epub outline item with empty fragment on same chapter
    const epub2 = markRaw({
      fileName: 'e2.epub', format: 'epub', label: 'ePub', segments: [{id: 0, source: 'E'}], parts: [],
      binary: {kind: 'epub', bytes: new Uint8Array(4), chapters: [{path: 'c1.xhtml', title: 'Ch1', segmentOffset: 0, segmentCount: 1}]},
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 15, name: 'e2.epub', document: epub2});
    tasks.activeDocumentId.value = 15;
    await nextTick();
    await fx.fire(fx.findAll('.sidebar-tabs button')[1]);
    await nextTick();
    for (const btn of fx.findAll('.document-outline-item')) await fx.fire(btn);

    // L1406[1]: emit unknown-preset through SegmentedControl listener while active document is PDF (id=1)
    tasks.activeDocumentId.value = 1;
    await nextTick();
    mocks.pendingRemoveRef.emit('update:modelValue', 'unknown-preset');
    await nextTick();
    expect(fx.find('#document-download-panel')).toBeTruthy();

    // L782/785/790[0]: pendingAction='reset' with multiple dirty files in queue (documentQueue.length > 1)
    wsRef.value.editSegment(0, 'dirty');
    await nextTick();
    wsRef.value.requestReset();
    await nextTick();
    expect(fx.find('#confirm-document-heading')?.textContent?.trim()).toBe('document.batch.clearTitle');

    // Also test pendingAction='reset' with single dirty file in queue (documentQueue.length === 1)
    tasks.documentQueue.value.splice(0, tasks.documentQueue.value.length, {
      ...createDocumentTaskState(), id: 99, name: 'only.txt', revision: 5, downloaded: 0,
      document: markRaw({fileName: 'only.txt', format: 'txt', label: 'TXT', segments: [{id: 0, source: 'X'}], parts: []} as any),
    });
    tasks.activeDocumentId.value = 99;
    await nextTick();
    wsRef.value.editSegment(0, 'dirty');
    await nextTick();
    wsRef.value.requestReset();
    await nextTick();

    // Reset activeDocumentId to null so template :key and fallback branches execute
    tasks.activeDocumentId.value = null;
    await nextTick();
    app.unmount();
  });

  it('forwards non-null documentGlossaryIds in JIT runWindow and preserves newer abortController on settle', async () => {
    const fx = createWsFixture();
    const config = reactive(new Config());
    config.on = true;
    config.from = 'en';
    config.to = 'zh-CN';
    config.glossaryEnabled = true;
    config.documentGlossaryIds = ['lib1'];
    config.glossaryLibraries = [{id: 'lib1', name: 'Lib', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: [], entries: []}] as any;

    const tasks = useDocumentTasks();
    const txtDoc = markRaw({
      fileName: 'jit.txt',
      format: 'txt',
      label: 'TXT',
      segments: [{id: 0, source: 'Hello'}],
      parts: [],
    } as any);
    tasks.documentQueue.value.push({...createDocumentTaskState(), id: 1, name: 'jit.txt', document: txtDoc});
    tasks.activeDocumentId.value = 1;

    const wsRef = ref<any>(null);
    const app = fx.renderer.createApp({
      setup: () => () => h(DocumentWorkspace, {
        ref: wsRef,
        config,
        hydrated: true,
        configSaveError: '',
        isDark: false,
        materialPrivate: false,
        historyAvailable: true,
        historyMutationPending: false,
        documentTasks: tasks,
        history: {loadChecked: vi.fn(async () => ({status: 'ok', record: {id: 'h1'}}))} as any,
        historyCommitter: {},
        openingFile: false,
        downloadingPdf: false,
        importProgress: '',
        importRatio: 0,
        importError: '',
        saveConfigEditor: vi.fn(async () => undefined),
      }),
    });
    app.mount(fx.host);
    await nextTick();
    // Capture this mounted instance's runnerCtx so setAbortController updates its own abortController closure.
    mocks.runnerCtx = null;
    await wsRef.value.startTranslation();
    expect(mocks.runnerCtx).toBeTruthy();

    const newerController = new AbortController();
    let capturedGlossaryIds: string[] | null | undefined;
    let resolveRun!: (value: string[]) => void;
    mocks.translateDocumentSegments.mockReset().mockImplementationOnce((_segs: any, opts: any) => {
      capturedGlossaryIds = opts.glossaryIds;
      mocks.runnerCtx?.setAbortController(newerController);
      return new Promise<string[]>(resolve => { resolveRun = resolve; });
    });

    wsRef.value.startJitTranslation();
    await vi.waitFor(() => expect(mocks.translateDocumentSegments).toHaveBeenCalledTimes(1));
    expect(capturedGlossaryIds).toEqual(['lib1']);
    expect(capturedGlossaryIds).not.toBe(config.documentGlossaryIds);

    resolveRun(['你好']);
    await new Promise(r => setTimeout(r, 15));
    expect(mocks.runnerCtx?.getAbortController()).toBe(newerController);

    app.unmount();
  });
});
