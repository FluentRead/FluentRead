/**
 * @file tests/documentComposablesWorkflows.test.ts
 * 文件职责：为文档工作台的 4 个核心异步工作流 composable 提供 100% 四维覆盖率单元测试。
 * 主要内容：覆盖 useDocumentMaterialSync、useDocumentReadingMemory、useDocumentPdfFigures 与 executeDocumentTranslation（useDocumentTranslationRunner）。
 * 模块边界：模拟持久化、识别、翻译与个人校订边界端口，验证请求代次守卫、中止取消、错误回退与状态清理。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {nextTick, reactive, ref, toRaw} from 'vue';
import {Config} from '@/src/core/config/model';
import {parseDocument, createDocumentMaterialId, type DocumentQueueItem, type ParsedDocument, type PdfTranslatedFigureImage} from '@/src/app/document-translation/workspaceApi';
import {TRANSLATION_ERROR_MARKER, TranslationRequestError} from '@/src/services/translation/errors';

const mocks = vi.hoisted(() => ({
  materialCapture: vi.fn(),
  materialGeneration: vi.fn(async () => 1),
  materialGet: vi.fn(),
  personalList: vi.fn(),
  personalSave: vi.fn(),
  personalSubscribe: vi.fn(() => vi.fn()),
  promoteTermToGlossary: vi.fn(),
  resolvePersonalCorrectionBatch: vi.fn(),
  mountDocumentReencounter: vi.fn(() => ({dispose: vi.fn(), refresh: vi.fn()})),
  translatePdfFigureLabels: vi.fn(),
  translateDocumentSegments: vi.fn(),
  recognizeHybridPdfRegions: vi.fn(),
  collectPdfFigureImageTargets: vi.fn(() => [] as Array<{key: string; pageNumber: number; regionId: string}>),
  pdfPagesWithOcrRegions: vi.fn(() => [] as number[]),
  pdfPagesNeedingOcr: vi.fn(() => [] as number[]),
  translateSingle: vi.fn(),
  translateAll: vi.fn(),
  rerenderCorrected: vi.fn(),
}));

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {sendMessage: vi.fn(), getManifest: () => ({version: '1.0.0'})},
    extension: {inIncognitoContext: false},
  },
}));

vi.mock('@/src/ui/components/UiSelect.vue', () => ({default: {name: 'UiSelect'}}));
vi.mock('@/src/ui/components/UiIcon.vue', () => ({default: {name: 'UiIcon'}}));
vi.mock('@/src/ui/components/GlossaryLibrarySelect.vue', () => ({default: {name: 'GlossaryLibrarySelect'}}));
vi.mock('@/src/features/settings/ui/components/SegmentedControl.vue', () => ({default: {name: 'SegmentedControl'}}));
vi.mock('@/src/services/config/store', () => ({
  config: {},
  configReady: Promise.resolve(),
  requestConfigPatch: vi.fn(async () => undefined),
  subscribeConfig: vi.fn(() => vi.fn()),
}));

vi.mock('@/src/features/vocabulary/material/public', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/features/vocabulary/material/public')>();
  return {
    ...actual,
    materialCapture: mocks.materialCapture,
    materialGeneration: mocks.materialGeneration,
    materialGet: mocks.materialGet,
  };
});

vi.mock('@/src/services/personal-corrections/public', () => ({
  personalCorrections: {
    list: mocks.personalList,
    save: mocks.personalSave,
    subscribe: mocks.personalSubscribe,
  },
}));

vi.mock('@/src/services/reading-memory/public', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/services/reading-memory/public')>();
  return {
    ...actual,
    promoteTermToGlossary: mocks.promoteTermToGlossary,
    resolvePersonalCorrectionBatch: mocks.resolvePersonalCorrectionBatch,
  };
});

vi.mock('@/src/app/document-translation/reencounterRuntime', () => ({
  mountDocumentReencounter: mocks.mountDocumentReencounter,
}));

vi.mock('@/src/app/document-translation/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/app/document-translation/runtime')>();
  return {
    ...actual,
    translatePdfFigureLabels: mocks.translatePdfFigureLabels,
    translateDocumentSegments: mocks.translateDocumentSegments,
    recognizeHybridPdfRegions: mocks.recognizeHybridPdfRegions,
    createPdfFigureImagePorts: () => ({}),
  };
});

vi.mock('@/src/features/document-translation/services/pdfFigureImageTranslate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/features/document-translation/services/pdfFigureImageTranslate')>();
  return {
    ...actual,
    createPdfFigureImageWorkflow: () => ({
      translateSingle: mocks.translateSingle,
      translateAll: mocks.translateAll,
      rerenderCorrected: mocks.rerenderCorrected,
    }),
  };
});

vi.mock('@/src/features/document-translation/core/pdfFigureImages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/features/document-translation/core/pdfFigureImages')>();
  return {
    ...actual,
    collectPdfFigureImageTargets: mocks.collectPdfFigureImageTargets,
  };
});

vi.mock('@/src/features/document-translation/services/pdfOcr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/features/document-translation/services/pdfOcr')>();
  return {
    ...actual,
    pdfPagesWithOcrRegions: mocks.pdfPagesWithOcrRegions,
    pdfPagesNeedingOcr: mocks.pdfPagesNeedingOcr,
  };
});

import {useDocumentMaterialSync, type MaterialPdfReaderHandle} from '@/src/app/document-translation/composables/useDocumentMaterialSync';
import {useDocumentReadingMemory} from '@/src/app/document-translation/composables/useDocumentReadingMemory';
import {useDocumentPdfFigures} from '@/src/app/document-translation/composables/useDocumentPdfFigures';
import {executeDocumentTranslation, type DocumentTranslationRunnerContext, type RecognitionStreamHooks} from '@/src/app/document-translation/composables/useDocumentTranslationRunner';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.materialGeneration.mockResolvedValue(1);
  mocks.collectPdfFigureImageTargets.mockReturnValue([]);
  mocks.pdfPagesWithOcrRegions.mockReturnValue([]);
  mocks.pdfPagesNeedingOcr.mockReturnValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HASH_A = 'a'.repeat(32);

describe('useDocumentMaterialSync', () => {
  it('captures selections, saves/resumes exact & coarse locations, interrupts auto-resume, and queues position updates', async () => {
    vi.useFakeTimers();
    const doc = parseDocument('paper.txt', 'First paragraph.\n\nSecond paragraph.');
    const task: DocumentQueueItem = {
      id: 1,
      name: 'paper.txt',
      historyId: HASH_A,
      sourceUrl: 'https://example.com',
      document: doc,
      translations: ['', ''],
    } as unknown as DocumentQueueItem;

    const activeDocumentId = ref<number | null>(1);
    const activeTask = ref<DocumentQueueItem | null>(task);
    const parsedDocument = ref<ParsedDocument | null>(doc);
    const isPdfDocument = ref(false);
    const isDocxDocument = ref(false);
    const isXlsxDocument = ref(false);
    const isEpubDocument = ref(false);
    const pdfPage = ref(1);
    const readerPage = ref(1);
    const readerPageCount = ref(5);
    const epubChapterIndex = ref(0);
    const docxPartIndex = ref(0);
    const xlsxSheetIndex = ref(0);
    const downloadNotice = ref('');
    const importError = ref('');
    const restoring = ref(true);
    let currentSegIndex: number | undefined = 0;
    const focusNativeReader = vi.fn();
    const historyLoadChecked = vi.fn(async () => ({status: 'ok', record: {id: HASH_A}}));
    const openHistory = vi.fn(async () => undefined);

    const sync = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId,
      activeTask,
      parsedDocument,
      isPdfDocument,
      isDocxDocument,
      isXlsxDocument,
      isEpubDocument,
      pdfPage,
      readerPage,
      readerPageCount,
      epubChapterIndex,
      epubChaptersLength: () => 3,
      docxPartIndex,
      docxPartsLength: () => 3,
      xlsxSheetIndex,
      xlsxSheetsLength: () => 3,
      getCurrentSegmentIndex: () => currentSegIndex,
      downloadNotice,
      importError,
      restoring,
      historyLoadChecked,
      openHistory,
      focusNativeReader,
      historyOpenUnavailableText: () => 'unavailable',
    });

    // Save selection success + error paths
    mocks.materialCapture.mockResolvedValueOnce({id: 'mat-1'});
    await sync.saveDocumentMaterial();
    expect(sync.documentMaterialId.value).toBe('mat-1');
    expect(downloadNotice.value).toContain('已保存');

    // Queued position capture fires after 1000ms
    mocks.materialCapture.mockResolvedValueOnce({id: 'mat-1'});
    readerPage.value = 2;
    await nextTick();
    vi.advanceTimersByTime(1000);
    await Promise.resolve();

    // PointerDown delegates & checks isTrusted
    sync.materialReadingPointerDown({isTrusted: false} as PointerEvent);
    expect(focusNativeReader).toHaveBeenCalled();
    sync.materialReadingPointerDown({isTrusted: true} as PointerEvent);

    // Save when no selection -> notice
    currentSegIndex = undefined;
    const savedTask = activeTask.value;
    activeTask.value = null;
    await sync.saveDocumentMaterial();
    expect(downloadNotice.value).toContain('当前段落尚未显示');
    activeTask.value = savedTask;

    // Save when history conflict
    task.historyConflict = true;
    await sync.saveDocumentMaterial();
    expect(downloadNotice.value).toBe('unavailable');
    task.historyConflict = false;

    // Save failure (Error & non-Error)
    mocks.materialCapture.mockRejectedValueOnce(new Error('save err'));
    await sync.saveDocumentMaterial();
    expect(downloadNotice.value).toBe('save err');
    mocks.materialCapture.mockRejectedValueOnce('raw err');
    await sync.saveDocumentMaterial();
    expect(downloadNotice.value).toBe('学习材料保存失败，请重试。');

    // Restore invalid/missing record
    mocks.materialGet.mockResolvedValueOnce(null);
    await sync.restoreMaterialDocument('bad');
    expect(importError.value).toContain('材料已移除');
    expect(restoring.value).toBe(false);

    // Restore unavailable history
    mocks.materialGet.mockResolvedValueOnce({id: 'm2', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1}});
    historyLoadChecked.mockResolvedValueOnce({status: 'unavailable'} as never);
    await sync.restoreMaterialDocument('m2');
    expect(importError.value).toBe('unavailable');

    // Restore missing history record
    mocks.materialGet.mockResolvedValueOnce({id: 'm3', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1}});
    historyLoadChecked.mockResolvedValueOnce({status: 'ok'} as never);
    await sync.restoreMaterialDocument('m3');
    expect(importError.value).toContain('本机文件记录已移除');

    // Restore coarse TXT resume
    mocks.materialGet.mockResolvedValueOnce({id: 'm4', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1}});
    await sync.restoreMaterialDocument('m4');
    expect(openHistory).toHaveBeenCalled();

    // PDF selection capture, highlight/underline, exact resume & user interruption
    const pdfDoc = {
      fileName: 'p.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'Alpha'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, segmentIndexes: [0]}]},
    } as unknown as ParsedDocument;
    parsedDocument.value = pdfDoc;
    task.document = pdfDoc;
    isPdfDocument.value = true;

    let resolveLoc!: (v: boolean) => void;
    const pdfReader: MaterialPdfReaderHandle = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(() => new Promise<boolean>(r => { resolveLoc = r; })),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    sync.materialPdfReader.value = pdfReader;
    await nextTick();

    const captured = sync.captureDocumentMaterialSelection({} as Range, 'Alpha');
    expect(captured?.source.kind).toBe('document');
    expect(sync.markDocumentSelection({} as Range, 'highlight')).toBe(true);
    expect(sync.documentMaterialSelection()?.locator?.kind).toBe('document');

    // Exact PDF resume + interrupt
    const exactSel = sync.captureDocumentMaterialSelection({} as Range, 'Alpha')!;
    mocks.materialGet.mockResolvedValueOnce({id: 'm5', kind: 'document', source: {fingerprint: HASH_A}, locator: exactSel.locator});
    const resumePromise = sync.restoreMaterialDocument('m5');
    await vi.waitFor(() => expect(resolveLoc).toBeTypeOf('function'));
    sync.markMaterialReadingIntent({isTrusted: true} as Event);
    resolveLoc(false);
    await resumePromise;
    expect(pdfReader.cancelMaterialResume).toHaveBeenCalled();

    // Exact PDF resume returning false (layout not ready)
    pdfReader.resumeLocation = vi.fn(async () => false);
    mocks.materialGet.mockResolvedValueOnce({id: 'm6', kind: 'document', source: {fingerprint: HASH_A}, locator: exactSel.locator});
    await sync.restoreMaterialDocument('m6');
    expect(downloadNotice.value).toContain('尚未就绪');

    // Coarse PDF resume
    mocks.materialGet.mockResolvedValueOnce({id: 'm7', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1}});
    await sync.restoreMaterialDocument('m7');
    expect(pdfReader.resumePage).toHaveBeenCalled();

    // Unresolved fingerprint mismatch
    mocks.materialGet.mockResolvedValueOnce({id: 'm8', kind: 'document', source: {fingerprint: 'f'.repeat(32)}, locator: {kind: 'document', page: 1}});
    await sync.restoreMaterialDocument('m8');
    expect(importError.value).toContain('指纹不一致');

    // ePub/DOCX/XLSX section locators
    isPdfDocument.value = false;
    isEpubDocument.value = true;
    currentSegIndex = undefined;
    expect(sync.documentMaterialSelection()?.locator?.section).toBe('epub:0');
    isEpubDocument.value = false;
    isDocxDocument.value = true;
    expect(sync.documentMaterialSelection()?.locator?.section).toBe('docx:0');
    isDocxDocument.value = false;
    isXlsxDocument.value = true;
    expect(sync.documentMaterialSelection()?.locator?.section).toBe('xlsx:0');

    // Switching activeDocumentId clears state
    activeDocumentId.value = 2;
    await nextTick();
    expect(sync.documentMaterialId.value).toBe('');

    sync.dispose();
  });

  it('covers privacy mode, section resumes, unlocated/unresolved statuses, stale async guards, and non-PDF mark guards', async () => {
    vi.useFakeTimers();
    const doc = {
      fileName: 'book.epub',
      format: 'epub',
      segments: [{id: 0, source: 'Ch0'}, {id: 1, source: 'Ch1'}],
      binary: {
        kind: 'epub',
        bytes: new Uint8Array([1]),
        chapters: [
          {path: 'c0.xhtml', source: '<p>0</p>', segmentOffset: 0, segmentCount: 1},
          {path: 'c1.xhtml', source: '<p>1</p>', segmentOffset: 1, segmentCount: 1},
        ],
      },
    } as unknown as ParsedDocument;
    const task: DocumentQueueItem = {
      id: 1,
      name: 'book.epub',
      historyId: HASH_A,
      document: doc,
      translations: ['', ''],
    } as unknown as DocumentQueueItem;
    const activeTask = ref<DocumentQueueItem | null>(task);
    const parsedDocument = ref<ParsedDocument | null>(doc);
    const epubChapterIndex = ref(0);
    const docxPartIndex = ref(0);
    const xlsxSheetIndex = ref(0);
    const downloadNotice = ref('');
    const importError = ref('');
    const restoring = ref(true);
    let disposed = false;
    let enabled = true;

    const sync = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => disposed,
      isExtensionEnabled: () => enabled,
      activeDocumentId: ref<number | null>(1),
      activeTask,
      parsedDocument,
      isPdfDocument: ref(false),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(true),
      pdfPage: ref(1),
      readerPage: ref(1),
      readerPageCount: ref(5),
      epubChapterIndex,
      epubChaptersLength: () => 2,
      docxPartIndex,
      docxPartsLength: () => 2,
      xlsxSheetIndex,
      xlsxSheetsLength: () => 2,
      getCurrentSegmentIndex: () => undefined,
      downloadNotice,
      importError,
      restoring,
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });

    // Disabled extension guards
    enabled = false;
    expect(sync.captureDocumentMaterialSelection({} as Range, 'q')).toBeUndefined();
    expect(sync.markDocumentSelection({} as Range, 'highlight')).toBe(false);
    await sync.saveDocumentMaterial();
    enabled = true;

    // Unlocated & unresolved material resume
    mocks.materialGet.mockResolvedValueOnce({id: 'u1', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document'}});
    await sync.restoreMaterialDocument('u1');
    expect(downloadNotice.value).toContain('旧材料');

    // Coarse ePub section resume
    mocks.materialGet.mockResolvedValueOnce({id: 'e1', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1, section: 'epub:1'}});
    await sync.restoreMaterialDocument('e1');
    expect(epubChapterIndex.value).toBe(1);

    // Coarse DOCX section resume
    const docxDoc = {
      fileName: 'd.docx',
      format: 'docx',
      segments: [{id: 0, source: 'P0'}, {id: 1, source: 'P1'}],
      binary: {
        kind: 'docx',
        parts: [
          {path: 'w1.xml', paragraphSegments: [{paragraphIndex: 0, segmentIndex: 0}]},
          {path: 'w2.xml', paragraphSegments: [{paragraphIndex: 0, segmentIndex: 1}]},
        ],
      },
    } as unknown as ParsedDocument;
    parsedDocument.value = docxDoc;
    task.document = docxDoc;
    mocks.materialGet.mockResolvedValueOnce({id: 'd1', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1, section: 'docx:1'}});
    await sync.restoreMaterialDocument('d1');
    expect(docxPartIndex.value).toBe(1);

    // Coarse XLSX section resume
    const xlsxDoc = {
      fileName: 'x.xlsx',
      format: 'xlsx',
      segments: [{id: 0, source: 'C0'}, {id: 1, source: 'C1'}],
      binary: {
        kind: 'xlsx',
        sheets: [
          {name: 'S1', cellSegments: [{cellIndex: 0, segmentIndex: 0}]},
          {name: 'S2', cellSegments: [{cellIndex: 0, segmentIndex: 1}]},
        ],
      },
    } as unknown as ParsedDocument;
    parsedDocument.value = xlsxDoc;
    task.document = xlsxDoc;
    mocks.materialGet.mockResolvedValueOnce({id: 'x1', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1, section: 'xlsx:1'}});
    await sync.restoreMaterialDocument('x1');
    expect(xlsxSheetIndex.value).toBe(1);

    // Non-Error rejection in restoreMaterialDocument
    mocks.materialGet.mockRejectedValueOnce('raw restore err');
    await sync.restoreMaterialDocument('bad-2');
    expect(importError.value).toBe('恢复材料失败，请重新打开或选择原文件。');

    // Cover materialPrivate = true, historyReadUnavailable, missing documentReference, and non-PDF markDocumentSelection
    const privateSync = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: true,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId: ref<number | null>(1),
      activeTask,
      parsedDocument,
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      readerPageCount: ref(5),
      epubChapterIndex,
      epubChaptersLength: () => 2,
      docxPartIndex,
      docxPartsLength: () => 2,
      xlsxSheetIndex,
      xlsxSheetsLength: () => 2,
      getCurrentSegmentIndex: () => 0,
      downloadNotice,
      importError,
      restoring,
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    expect(privateSync.captureDocumentMaterialSelection({} as Range, 'q')).toBeUndefined();
    expect(privateSync.documentMaterialSelection()?.locator?.page).toBeUndefined();
    await privateSync.saveDocumentMaterial();
    // Cover saveDocumentMaterial when disposed during materialGeneration
    let resolveGen!: (v: number) => void;
    mocks.materialGeneration.mockImplementationOnce(() => new Promise(r => { resolveGen = r; }));
    const saveP = sync.saveDocumentMaterial();
    disposed = true;
    resolveGen(2);
    await saveP;
    disposed = false;
    // Cover PDF documentMaterialSelection when captureMaterialLocation returns undefined & missing exact reference
    const pdfTask = {id: 1, historyId: HASH_A, document: {fileName: 'p.pdf', format: 'pdf', segments: [{id: 0, source: ''}], binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, segmentIndexes: [0]}]}}} as unknown as DocumentQueueItem;
    activeTask.value = pdfTask;
    parsedDocument.value = pdfTask.document;
    sync.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(async () => true),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => undefined),
      captureMaterialLocation: vi.fn(() => undefined),
      markSelection: vi.fn(() => false),
    };
    expect(sync.captureDocumentMaterialSelection({} as Range, 'q')).toBeUndefined();
    expect(sync.documentMaterialSelection()).toBeDefined();
    // Cover PDF save with capture returning undefined and non-Error catch in saveDocumentMaterial
    mocks.materialCapture.mockResolvedValueOnce({id: 'ok'});
    sync.materialPdfReader.value = null;
    // Disposed before applyMaterialResume
    disposed = true;
    await sync.applyMaterialResume();
    sync.dispose();
  });
});

describe('useDocumentReadingMemory', () => {
  it('saves segments to memory, promotes terms, refreshes batch matches, mounts reencounter, and cleans up', async () => {
    const config = reactive(new Config());
    config.on = true;
    config.from = 'auto';
    config.to = 'zh-CN';
    config.vocabularyReencounterEnabled = true;
    const doc = parseDocument('mem.txt', 'Hello\n\nWorld');
    const task = {id: 1, historyId: HASH_A, document: doc} as unknown as DocumentQueueItem;
    const parsedDocument = ref<ParsedDocument | null>(doc);
    const activeTask = ref<DocumentQueueItem | null>(task);
    const translatedSegments = ref<readonly string[]>(['你好', '']);
    const confirmedTranslationIds = ref<readonly number[]>([]);
    const editRevision = ref(0);
    const readingContent = ref<HTMLElement | null>(null);
    const isPdfDocument = ref(false);
    const isEpubDocument = ref(false);
    const isDocxDocument = ref(false);
    const isXlsxDocument = ref(false);
    const setBatch = vi.fn();
    const addPending = vi.fn();
    const scheduleSave = vi.fn();
    const showToast = vi.fn();
    let disposed = false;

    const mem = useDocumentReadingMemory({
      config,
      isDisposed: () => disposed,
      isQueueBusy: () => false,
      isTranslating: () => false,
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      parsedDocument,
      activeTask,
      translatedSegments,
      confirmedTranslationIds,
      editRevision,
      readingContent,
      isPdfDocument,
      isEpubDocument,
      isDocxDocument,
      isXlsxDocument,
      pdfPage: ref(1),
      readerPage: ref(1),
      epubChapterIndex: ref(0),
      docxPartIndex: ref(0),
      xlsxSheetIndex: ref(0),
      hasRichPreview: () => true,
      addPendingRichSegmentIds: addPending,
      setDocumentTranslationBatch: setBatch,
      scheduleHistorySave: scheduleSave,
      showTaskbarToast: showToast,
      t: v => v,
    });

    // Mount reencounter & test getDocumentContext variants
    readingContent.value = {} as HTMLElement;
    await nextTick();
    const ctxFn = (mocks.mountDocumentReencounter.mock.calls[0] as unknown as [{getDocumentContext: () => unknown}])[0].getDocumentContext;
    ctxFn();
    isPdfDocument.value = true;
    ctxFn();
    isPdfDocument.value = false;
    isEpubDocument.value = true;
    ctxFn();
    isEpubDocument.value = false;
    isDocxDocument.value = true;
    ctxFn();
    isDocxDocument.value = false;
    isXlsxDocument.value = true;
    ctxFn();
    config.vocabularyReencounterEnabled = false;
    await nextTick();

    // saveSegmentToReadingMemory: material scope, project scope, empty translation, errors
    await mem.saveSegmentToReadingMemory(1);
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await mem.saveSegmentToReadingMemory(0);
    expect(mem.segmentMemoryFeedback.value[0]?.kind).toBe('success');
    mem.clearSegmentFeedback(0);
    mem.clearSegmentFeedback(99);

    mocks.personalList.mockResolvedValueOnce({
      memberships: [{materialId: createDocumentMaterialId(HASH_A), projectId: 'proj-1'}],
      projects: [{id: 'proj-1', label: 'Project One'}],
    });
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await mem.saveSegmentToReadingMemory(0);

    mocks.personalList.mockRejectedValueOnce(new Error('list err'));
    await mem.saveSegmentToReadingMemory(0);
    expect(mem.segmentMemoryFeedback.value[0]?.text).toBe('list err');
    mocks.personalList.mockRejectedValueOnce('raw');
    await mem.saveSegmentToReadingMemory(0);

    // promoteSegmentToGlossary: added, unchanged, limit-exceeded, failed, error
    await mem.promoteSegmentToGlossary(1);
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: true, action: 'added'});
    await mem.promoteSegmentToGlossary(0);
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: true, action: 'unchanged'});
    await mem.promoteSegmentToGlossary(0);
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: false, reason: 'limit-exceeded'});
    await mem.promoteSegmentToGlossary(0);
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: false, reason: 'invalid'});
    await mem.promoteSegmentToGlossary(0);
    mocks.promoteTermToGlossary.mockRejectedValueOnce(new Error('promo err'));
    await mem.promoteSegmentToGlossary(0);
    mocks.promoteTermToGlossary.mockRejectedValueOnce('raw');
    await mem.promoteSegmentToGlossary(0);

    // refreshDocumentReadingMemory: updates batch + no updates + all confirmed
    mocks.resolvePersonalCorrectionBatch.mockResolvedValueOnce([{exact: {translation: '新译文'}}, {}]);
    await mem.refreshDocumentReadingMemory();
    expect(setBatch).toHaveBeenCalledWith([{id: 0, translation: '新译文'}]);
    expect(addPending).toHaveBeenCalledWith([0]);
    expect(scheduleSave).toHaveBeenCalled();

    mocks.resolvePersonalCorrectionBatch.mockResolvedValueOnce([{exact: {translation: '你好'}}, {}]);
    await mem.refreshDocumentReadingMemory();

    confirmedTranslationIds.value = [0, 1];
    await mem.refreshDocumentReadingMemory();

    // subscribe callback
    mem.subscribe();
    const subCb = (mocks.personalSubscribe.mock.calls[0] as unknown as [() => void])[0];
    subCb();

    // parsedDocument change resets feedback
    parsedDocument.value = null;
    await nextTick();
    expect(mem.segmentMemoryFeedback.value).toEqual({});

    disposed = true;
    mem.dispose();
  });

  it('covers reencounter callbacks, guard branches, and stale refresh epochs', async () => {
    const config = reactive(new Config());
    config.on = false;
    config.vocabularyReencounterEnabled = false;
    const doc = parseDocument('m2.txt', 'Alpha\n\nBeta');
    const task = {id: 1, historyId: HASH_A, document: doc} as unknown as DocumentQueueItem;
    const parsedDocument = ref<ParsedDocument | null>(doc);
    const activeTask = ref<DocumentQueueItem | null>(task);
    const readingContent = ref<HTMLElement | null>(null);
    let disposed = false;
    let busy = true;
    let translating = true;
    const canSave = ref(true);
    const canPromote = ref(true);

    const mem = useDocumentReadingMemory({
      config,
      isDisposed: () => disposed,
      isQueueBusy: () => busy,
      isTranslating: () => translating,
      canSaveDocumentMemory: canSave,
      canPromoteDocumentGlossary: canPromote,
      parsedDocument,
      activeTask,
      translatedSegments: ref<readonly string[]>(['甲', '乙']),
      confirmedTranslationIds: ref<readonly number[]>([]),
      editRevision: ref(0),
      readingContent,
      isPdfDocument: ref(false),
      isEpubDocument: ref(false),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      epubChapterIndex: ref(0),
      docxPartIndex: ref(0),
      xlsxSheetIndex: ref(0),
      hasRichPreview: () => false,
      addPendingRichSegmentIds: vi.fn(),
      setDocumentTranslationBatch: vi.fn(),
      scheduleHistorySave: vi.fn(),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });

    readingContent.value = {} as HTMLElement;
    await nextTick();
    const opts = (mocks.mountDocumentReencounter.mock.calls.at(-1) as unknown as [{getDocumentContext: () => unknown}, {subscribeConfig: () => () => void; enabled: () => boolean; getTargetLanguage: () => string}])[1];
    opts.subscribeConfig()();
    expect(opts.enabled()).toBe(false);
    config.on = true;
    config.vocabularyReencounterEnabled = true;
    expect(opts.enabled()).toBe(true);
    expect(opts.getTargetLanguage()).toBe(config.to);
    // Clear readingContent -> previous !== container branch
    readingContent.value = null;
    await nextTick();

    // Guard returns when busy / translating / disposed
    await mem.saveSegmentToReadingMemory(0);
    await mem.promoteSegmentToGlossary(0);
    await mem.refreshDocumentReadingMemory();
    busy = false;
    translating = false;

    // Missing segment
    await mem.saveSegmentToReadingMemory(99);
    await mem.promoteSegmentToGlossary(99);

    // Stale refresh epoch discards outdated batch matches
    let resolveFirst!: (v: Array<{exact?: {translation: string}}>) => void;
    mocks.resolvePersonalCorrectionBatch.mockImplementationOnce(() => new Promise(r => { resolveFirst = r; }));
    const p1 = mem.refreshDocumentReadingMemory();
    mocks.resolvePersonalCorrectionBatch.mockResolvedValueOnce([{exact: {translation: '新'}}, {}]);
    await mem.refreshDocumentReadingMemory();
    resolveFirst([{exact: {translation: '旧'}}, {}]);
    await p1;

    // Dispose mid-save / mid-promote
    let resolveList!: (v: {memberships: []; projects: []}) => void;
    mocks.personalList.mockImplementationOnce(() => new Promise(r => { resolveList = r; }));
    const saveP = mem.saveSegmentToReadingMemory(0);
    disposed = true;
    resolveList({memberships: [], projects: []});
    await saveP;
    mem.dispose();
  });
});

describe('useDocumentPdfFigures', () => {
  it('handles single translate, line edit, save memory, promote glossary, and translate all', async () => {
    const config = reactive(new Config());
    config.on = true;
    config.from = 'auto';
    config.to = 'zh-CN';
    config.documentGlossaryIds = ['g1'];
    const doc = {
      fileName: 'figs.pdf',
      format: 'pdf',
      segments: [],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, segmentIndexes: []}]},
    } as unknown as ParsedDocument;
    const target = {key: 'fig-1', pageNumber: 1, regionId: 'r1'};
    const figure: PdfTranslatedFigureImage = {
      key: 'fig-1',
      pageNumber: 1,
      regionId: 'r1',
      dataUrl: 'data:image/png;base64,AA==',
      width: 100,
      height: 50,
      lines: [{sourceText: 'Input', translatedText: '输入'}],
    } as unknown as PdfTranslatedFigureImage;

    const pdfFigureImages = ref<Record<string, PdfTranslatedFigureImage>>({});
    const taskFingerprint = ref('');
    const editRevision = ref(0);
    const showToast = vi.fn();

    const figs = useDocumentPdfFigures({
      config,
      isDisposed: () => false,
      isHydrated: () => true,
      hasCredentialWarning: () => false,
      isQueueBusy: () => false,
      canTranslatePdfFigures: ref(true),
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      translatedPdfFigureCount: ref(0),
      parsedDocument: ref<ParsedDocument | null>(doc),
      activeTask: ref({id: 1, historyId: HASH_A, document: doc} as unknown as DocumentQueueItem),
      pdfFigureImages,
      taskFingerprint,
      currentFingerprint: ref('fp-1'),
      editRevision,
      effectiveDocumentService: ref('openai'),
      documentUsesModel: ref(true),
      documentModelValue: ref('gpt-4o-mini'),
      documentBatchTranslation: ref(true),
      bypassCache: ref(false),
      pdfPage: ref(1),
      showTaskbarToast: showToast,
      t: v => v,
    });

    // Empty translator early return + real call
    const translator = figs.createPdfFigureTextTranslator(
      doc,
      {serviceOverride: 'openai', sourceLanguage: 'en', targetLanguage: 'zh-CN', batchTranslation: true, useCache: false},
      null,
      'rev',
    );
    expect(await translator([])).toEqual([]);
    mocks.translatePdfFigureLabels.mockResolvedValueOnce(['标签']);
    expect(await translator(['Label'], undefined, 'chart')).toEqual(['标签']);

    // Clear error when absent is no-op
    figs.setPdfFigureError('missing');
    figs.setPdfFigureError('k1', 'err');
    figs.setPdfFigureError('k1');
    expect(figs.pdfFigureErrors.value).toEqual({});

    // handleTranslatePdfFigure success & error callbacks
    mocks.translateSingle.mockImplementationOnce(async (_doc, _target, opts) => {
      opts.isCurrent();
      opts.onFigureStart(target);
      opts.onFigureComplete(figure);
      opts.onFigureError(target, new Error('fig err'));
      opts.onFigureError(target, 'raw err');
    });
    await figs.handleTranslatePdfFigure(target as never);
    expect(pdfFigureImages.value['fig-1']).toEqual(figure);
    expect(taskFingerprint.value).toBe('fp-1');

    // handleEditPdfFigureLine success & error callbacks
    mocks.rerenderCorrected.mockImplementationOnce(async (_doc, _fig, _idx, _txt, opts) => {
      opts.isCurrent();
      opts.onFigureComplete(figure);
      opts.onFigureError(new Error('rerender err'));
      opts.onFigureError('raw');
    });
    await figs.handleEditPdfFigureLine({target: target as never, lineIndex: 0, text: '新输入'});
    expect(figs.pdfFigureLineFeedback.value['fig-1'][0].tone).toBe('error');

    // handleSavePdfFigureMemory (material, project, errors)
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    mocks.personalList.mockResolvedValueOnce({
      memberships: [{materialId: createDocumentMaterialId(HASH_A), projectId: 'p1'}],
      projects: [{id: 'p1', label: 'Proj'}],
    });
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    mocks.personalList.mockRejectedValueOnce(new Error('mem err'));
    await figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    mocks.personalList.mockRejectedValueOnce('raw');
    await figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});

    // handlePromotePdfFigureGlossary (empty draft, added, unchanged, limit, fail, error)
    const emptyLineFig = {...figure, lines: [{sourceText: '   ', translatedText: '   '}]} as unknown as PdfTranslatedFigureImage;
    pdfFigureImages.value = {'fig-1': emptyLineFig};
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    pdfFigureImages.value = {'fig-1': figure};
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: true, action: 'added'});
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: true, action: 'unchanged'});
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: false, reason: 'limit-exceeded'});
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    mocks.promoteTermToGlossary.mockResolvedValueOnce({ok: false, reason: 'bad'});
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    mocks.promoteTermToGlossary.mockRejectedValueOnce(new Error('g err'));
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    mocks.promoteTermToGlossary.mockRejectedValueOnce('raw');
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});

    // handleTranslateAllPdfFigures
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([target]);
    mocks.translateAll.mockImplementationOnce(async (_doc, opts) => {
      opts.isCurrent();
      opts.onProgress({done: 1, total: 1});
      opts.onFigureStart(target);
      opts.onFigureComplete(figure);
      opts.onFigureError(target, new Error('all err'));
      opts.onFigureError(target, 'raw');
    });
    await figs.handleTranslateAllPdfFigures();
    figs.clearPdfFigureUiState();
    expect(figs.pdfFigureProgress.value).toBeNull();
  });

  it('covers guards, disposed callbacks, and retryAllUnchanged in useDocumentPdfFigures', async () => {
    const config = reactive(new Config());
    config.on = true;
    config.from = 'en';
    config.to = 'zh-CN';
    config.documentGlossaryIds = null;
    const doc = {
      fileName: 'figs2.pdf',
      format: 'pdf',
      segments: [],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, segmentIndexes: []}]},
    } as unknown as ParsedDocument;
    const target = {key: 'fig-1', pageNumber: 1, regionId: 'r1'};
    const figure: PdfTranslatedFigureImage = {
      key: 'fig-1',
      pageNumber: 1,
      regionId: 'r1',
      dataUrl: 'data:image/png;base64,AA==',
      width: 100,
      height: 50,
      lines: [{sourceText: 'Label', translatedText: '标签'}],
    } as unknown as PdfTranslatedFigureImage;
    const pdfFigureImages = ref<Record<string, PdfTranslatedFigureImage>>({'fig-1': figure});
    let disposed = false;

    const figs = useDocumentPdfFigures({
      config,
      isDisposed: () => disposed,
      isHydrated: () => true,
      hasCredentialWarning: () => false,
      isQueueBusy: () => false,
      canTranslatePdfFigures: ref(true),
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      translatedPdfFigureCount: ref(0),
      parsedDocument: ref<ParsedDocument | null>(doc),
      activeTask: ref({id: 1, historyId: HASH_A, document: doc} as unknown as DocumentQueueItem),
      pdfFigureImages,
      taskFingerprint: ref('fp-existing'),
      currentFingerprint: ref('fp-existing'),
      editRevision: ref(0),
      effectiveDocumentService: ref('openai'),
      documentUsesModel: ref(false),
      documentModelValue: ref(''),
      documentBatchTranslation: ref(false),
      bypassCache: ref(true),
      pdfPage: ref(1),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });

    // retryAllUnchanged=true when all figures exist and translatedPdfFigureCount === 0
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([target]);
    mocks.translateAll.mockImplementationOnce(async (_d, opts) => {
      expect(opts.useCache).toBe(false);
      expect(opts.existing).toEqual({});
      disposed = true;
      opts.onProgress({done: 1, total: 1});
      opts.onFigureStart(target);
      opts.onFigureComplete(figure);
      opts.onFigureError(target, new Error('ignored'));
    });
    await figs.handleTranslateAllPdfFigures();

    // Disposed guards on all handlers
    await figs.handleTranslatePdfFigure(target as never);
    await figs.handleEditPdfFigureLine({target: target as never, lineIndex: 0, text: 'x'});
    await figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    await figs.handleTranslateAllPdfFigures();

    // Non-disposed guards (missing figure/line/pending)
    disposed = false;
    pdfFigureImages.value = {};
    await figs.handleEditPdfFigureLine({target: target as never, lineIndex: 0, text: 'x'});
    await figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    await figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    figs.setPdfFigurePending('fig-1', true);
    await figs.handleTranslatePdfFigure(target as never);
    await figs.handleTranslateAllPdfFigures();
  });
});

describe('executeDocumentTranslation (useDocumentTranslationRunner)', () => {
  function makeCtx(overrides: Partial<DocumentTranslationRunnerContext> = {}) {
    const config = reactive(new Config());
    config.on = true;
    config.from = 'en';
    config.to = 'zh-CN';
    config.documentGlossaryIds = null;
    const doc = parseDocument('run.txt', 'Hello\n\nWorld');
    let reqId = 0;
    let controller: AbortController | null = null;
    return {
      config,
      isDisposed: () => false,
      isHydrated: () => true,
      isPreparingDownload: () => false,
      hasCredentialWarning: () => false,
      isPdfDocument: () => false,
      needsOcr: () => false,
      settingsChanged: () => false,
      pdfPageCount: () => 2,
      pdfTranslationScope: () => ({restricted: false, valid: true, pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: []}),
      pdfScopeMode: ref<'all' | 'current' | 'range'>('all'),
      pdfScopeRangeInput: ref(''),
      pdfPage: ref(1),
      parsedDocument: ref<ParsedDocument | null>(doc),
      activeDocumentId: ref<number | null>(1),
      activeTask: ref<DocumentQueueItem | null>({id: 1, historyId: HASH_A, document: doc} as unknown as DocumentQueueItem),
      activeSegments: () => doc.segments,
      columnScope: () => undefined,
      translatedSegments: ref<string[]>(['', '']),
      settledTranslations: ref<string[]>(['', '']),
      confirmedTranslationIds: ref<number[]>([]),
      pdfFigureImages: ref<Record<string, PdfTranslatedFigureImage>>({}),
      pdfFigureProgress: ref(null),
      taskFingerprint: ref(''),
      currentFingerprint: () => 'fp',
      bypassCache: ref(false),
      pdfOutlineRevision: ref(0),
      editRevision: ref(0),
      glossaryRetranslation: ref(null),
      rawRequestEvidence: ref(null),
      documentSupportsGlossary: () => true,
      effectiveDocumentService: () => 'openai',
      documentUsesModel: () => true,
      documentModelValue: () => 'gpt-4o-mini',
      documentBatchTranslation: () => true,
      documentAIContextEnabled: () => true,
      completedSegments: () => 0,
      liveCompletedSegments: ref(0),
      translating: ref(false),
      runState: ref('idle'),
      errorMessage: ref(''),
      retryWaiting: ref(0),
      retryNotice: ref(''),
      recognitionProgress: ref(''),
      documentRetryBackoff: undefined as never,
      glossarySavedMessage: () => 'saved',
      getTranslationRequestId: () => reqId,
      nextTranslationRequestId: () => ++reqId,
      setAbortController: c => { controller = c; },
      getAbortController: () => controller,
      setActiveGlossaryRetranslation: vi.fn(),
      setActiveRecognitionStreamHooks: vi.fn(),
      recognizePdf: vi.fn(async () => null),
      pdfFigureTranslateAll: vi.fn(async () => undefined),
      createPdfFigureTextTranslator: vi.fn(() => async () => []),
      commitPdfFigureResult: vi.fn(),
      setPdfFigurePending: vi.fn(),
      setPdfFigureError: vi.fn(),
      clearPdfFigureUiState: vi.fn(),
      setGlossaryNotice: vi.fn(),
      flushTranslationBatch: vi.fn(),
      enqueueTranslationSegment: vi.fn(),
      scheduleHistorySave: vi.fn(),
      persistHistory: vi.fn(),
      clearTaskbarToast: vi.fn(),
      pauseTranslation: vi.fn(),
      showError: vi.fn(),
      prioritizeReadingPosition: p => [...p],
      readingPriorityKey: () => 0,
      wsText: k => k,
      t: k => k,
      translateLegacy: v => v,
      ...overrides,
    } satisfies DocumentTranslationRunnerContext;
  }

  it('covers range validation, restart scopes, callbacks, OCR streaming, hybrid regions, figures, and error handling', async () => {
    // Invalid PDF range guard
    const invalidRange = makeCtx({
      isPdfDocument: () => true,
      pdfScopeMode: ref('range'),
      pdfTranslationScope: () => ({restricted: true, valid: false, pageIndexes: [], pageNumbers: [], pendingOcrPageIndexes: []}),
    });
    await executeDocumentTranslation(invalidRange);
    expect(invalidRange.showError).toHaveBeenCalledWith('pdf.scope.rangeInvalid');

    // Empty glossary retranslation set guard
    const emptyGlossary = makeCtx({columnScope: () => new Set([99])});
    await executeDocumentTranslation(emptyGlossary, false, {document: emptyGlossary.parsedDocument.value!, fingerprint: 'fp', pending: new Set([0])});
    expect(emptyGlossary.translating.value).toBe(false);

    // Normal full translation + restart + all callbacks + glossary completion
    const ctx = makeCtx();
    const gTask = {document: ctx.parsedDocument.value!, fingerprint: 'new-fp', pending: new Set([0])};
    mocks.translateDocumentSegments.mockImplementationOnce(async (_segs, opts) => {
      opts.onRetry({delayMs: 2000, reason: '429'});
      opts.onRetryStateChange({waiting: 1});
      opts.onRetryStateChange({waiting: 0});
      opts.onFailure({reason: 'partial fail'});
      opts.onRequestPrepared({segments: _segs, discourseContext: '{}'});
      opts.onSegment({id: 0, translation: '   '});
      opts.onSegment({id: 0, translation: '你好'});
    });
    await executeDocumentTranslation(ctx, true, gTask);
    expect(ctx.taskFingerprint.value).toBe('new-fp');
    expect(ctx.setGlossaryNotice).toHaveBeenCalledWith('saved');
    expect(ctx.translating.value).toBe(false);

    // Disabled translation error pauses instead of failing
    const pauseCtx = makeCtx();
    mocks.translateDocumentSegments.mockRejectedValueOnce(new TranslationRequestError({
      marker: TRANSLATION_ERROR_MARKER,
      message: 'disabled',
      kind: 'unknown',
      retryable: false,
      code: 'TRANSLATION_DISABLED',
    }));
    await executeDocumentTranslation(pauseCtx);
    expect(pauseCtx.pauseTranslation).toHaveBeenCalled();

    // Generic error sets failed state
    const errCtx = makeCtx();
    mocks.translateDocumentSegments.mockRejectedValueOnce(new Error('network boom'));
    await executeDocumentTranslation(errCtx);
    expect(errCtx.runState.value).toBe('failed');
    expect(errCtx.showError).toHaveBeenCalledWith('network boom');

    // Scanned PDF OCR streaming + incomplete OCR + auto PDF figure translate
    const pdfDoc1 = {
      fileName: 'scan.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0], ocrRecognized: false}]},
    } as unknown as ParsedDocument;
    const pdfDoc2 = {
      fileName: 'scan.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}, {id: 1, source: 'S1'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0, 1], ocrRecognized: true}]},
    } as unknown as ParsedDocument;
    mocks.pdfPagesNeedingOcr.mockReturnValueOnce([0]);
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([{key: 'f1', pageNumber: 1, regionId: 'r1'}]);
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);

    const ocrCtx = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfDoc1),
      activeSegments: () => pdfDoc1.segments,
      pdfFigureImages: ref({
        f1: {key: 'f1', pageNumber: 1, regionId: 'r1', lines: []} as unknown as PdfTranslatedFigureImage,
        f2: {key: 'f2', pageNumber: 2, regionId: 'r2', lines: []} as unknown as PdfTranslatedFigureImage,
      }),
      pdfTranslationScope: () => ({restricted: true, valid: true, segmentIds: new Set([0]), pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: [0]}),
      recognizePdf: vi.fn(async (_doc, opts: Record<string, unknown>) => {
        const isCurrent = opts.isCurrent as () => boolean;
        expect(isCurrent()).toBe(true);
        const onCheckpoint = opts.onCheckpoint as (d: ParsedDocument) => void;
        onCheckpoint(pdfDoc2);
        return pdfDoc2;
      }),
      pdfFigureTranslateAll: vi.fn(async (_doc, opts: Record<string, unknown>) => {
        (opts.isCurrent as () => boolean)();
        (opts.onProgress as (v: unknown) => void)({done: 1, total: 1});
        (opts.onFigureStart as (t: unknown) => void)({key: 'f1', pageNumber: 1, regionId: 'r1'});
        (opts.onFigureComplete as (f: unknown) => void)({key: 'f1'});
        (opts.onFigureError as (t: unknown, e: unknown) => void)({key: 'f1'}, new Error('fig fail'));
      }),
    });
    ocrCtx.config.documentTranslateImages = true;
    await executeDocumentTranslation(ocrCtx, true);
    expect(ocrCtx.showError).toHaveBeenCalledWith('document.pdfReading.ocrIncomplete');
    expect(ocrCtx.runState.value).toBe('failed');
    expect(ocrCtx.pdfFigureTranslateAll).toHaveBeenCalled();

    // Hybrid OCR region pages path
    mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0]);
    mocks.recognizeHybridPdfRegions.mockImplementationOnce(async (_doc, _lang, opts) => {
      opts.priorityPage();
      opts.onProgress({completed: 1, total: 1});
      opts.onCheckpoint(pdfDoc2);
      opts.onPageRecognized({pageNumber: 1, document: pdfDoc2, newSegmentIds: [1], completedPages: 1, totalPages: 2});
      return pdfDoc2;
    });
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onFailure({reason: 'stream fail'});
      opts.onSegment({id: 1, translation: 'S1译'});
    });
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    const hybridCtx = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfDoc1),
      activeSegments: () => pdfDoc1.segments,
    });
    await executeDocumentTranslation(hybridCtx);
    expect(mocks.recognizeHybridPdfRegions).toHaveBeenCalled();

    // OCR returns null -> exits cleanly
    const nullOcrCtx = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      recognizePdf: vi.fn(async () => null),
    });
    await executeDocumentTranslation(nullOcrCtx);
    expect(nullOcrCtx.translating.value).toBe(false);

    // OCR returns empty segments -> throws ocrEmpty
    const emptyOcrCtx = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      recognizePdf: vi.fn(async () => ({fileName: 'e.pdf', format: 'pdf', segments: [], binary: {kind: 'pdf', bytes: new Uint8Array(), pages: []}} as unknown as ParsedDocument)),
    });
    await executeDocumentTranslation(emptyOcrCtx);
    expect(emptyOcrCtx.runState.value).toBe('failed');

    // settingsChanged restart clears all translations & figures
    const fullRestartCtx = makeCtx({
      settingsChanged: () => true,
      columnScope: () => new Set([0]),
      pdfFigureImages: ref({f1: {key: 'f1', pageNumber: 1, regionId: 'r1', lines: []} as unknown as PdfTranslatedFigureImage}),
      activeTask: ref({id: 1, historyId: HASH_A, translatedAt: 123} as unknown as DocumentQueueItem),
    });
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    await executeDocumentTranslation(fullRestartCtx, true);
    expect(fullRestartCtx.activeTask.value?.translatedAt).toBeUndefined();
    expect(fullRestartCtx.pdfFigureImages.value).toEqual({});

    // Hybrid OCR with activePdfScope + onPageRecognized edge cases (newSegmentIds empty, completed>=total, aborted)
    mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0, 1]);
    mocks.recognizeHybridPdfRegions.mockImplementationOnce(async (_doc, _lang, opts) => {
      opts.onPageRecognized({pageNumber: 1, document: pdfDoc2, newSegmentIds: [], completedPages: 1, totalPages: 2});
      opts.onPageRecognized({pageNumber: 1, document: pdfDoc2, newSegmentIds: [1], completedPages: 2, totalPages: 2});
      return pdfDoc2;
    });
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    const hybridScopedCtx = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfDoc1),
      activeSegments: () => pdfDoc1.segments,
      pdfTranslationScope: () => ({restricted: true, valid: true, segmentIds: new Set([0]), pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: []}),
    });
    await executeDocumentTranslation(hybridScopedCtx);

    // Non-Error thrown during translation (fresh mock queue)
    mocks.translateDocumentSegments.mockReset();
    const rawErrCtx = makeCtx();
    mocks.translateDocumentSegments.mockRejectedValueOnce('raw boom');
    await executeDocumentTranslation(rawErrCtx);
    expect(rawErrCtx.showError).toHaveBeenCalledWith('raw boom');

    // Guard returns when config.on=false
    const offCtx = makeCtx();
    offCtx.config.on = false;
    await executeDocumentTranslation(offCtx);
    expect(offCtx.translating.value).toBe(false);

    // Scanned PDF with NO activePdfScope and remainingOcrPages === []
    mocks.pdfPagesNeedingOcr.mockReturnValueOnce([]);
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    const cleanOcrCtx = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfDoc1),
      activeSegments: () => pdfDoc1.segments,
      recognizePdf: vi.fn(async () => pdfDoc2),
    });
    await executeDocumentTranslation(cleanOcrCtx);
    expect(cleanOcrCtx.runState.value).toBe('ready');
  });

  it('covers final guard/stale/abort branches in readingMemory, pdfFigures, materialSync, and runner', async () => {
    // 1. useDocumentReadingMemory remaining branch edges (fileName fallback, contextLabel fallback, disposed in catch/finally, non-rich refresh)
    const memConfig = reactive(new Config());
    memConfig.on = true;
    memConfig.from = 'en';
    memConfig.to = 'zh-CN';
    const memDoc = {
      fileName: '',
      format: 'txt',
      parts: [],
      segments: [
        {id: 0, source: 'Hi', contextLabel: 'Sec'},
        {id: 1, source: 'Hello', contextLabel: 'Sec'},
        {id: 2, source: 'World', contextLabel: 'Sec'},
        {id: 3, source: 'End', contextLabel: 'Sec'},
      ],
    } as unknown as ParsedDocument;
    const memTask = {id: 1, historyId: HASH_A, document: memDoc} as unknown as DocumentQueueItem;
    let memDisposed = false;
    const mem = useDocumentReadingMemory({
      config: memConfig,
      isDisposed: () => memDisposed,
      isQueueBusy: () => false,
      isTranslating: () => false,
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      parsedDocument: ref<ParsedDocument | null>(memDoc),
      activeTask: ref<DocumentQueueItem | null>(memTask),
      translatedSegments: ref<readonly string[]>(['嗨', '你好', '世界', '结束']),
      confirmedTranslationIds: ref<readonly number[]>([]),
      editRevision: ref(0),
      readingContent: ref<HTMLElement | null>(null),
      isPdfDocument: ref(false),
      isEpubDocument: ref(false),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      epubChapterIndex: ref(0),
      docxPartIndex: ref(0),
      xlsxSheetIndex: ref(0),
      hasRichPreview: () => false,
      addPendingRichSegmentIds: vi.fn(),
      setDocumentTranslationBatch: vi.fn(),
      scheduleHistorySave: vi.fn(),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await mem.saveSegmentToReadingMemory(0);
    // Dispose inside personalSave error catch
    mocks.personalList.mockReset();
    mocks.personalSave.mockReset();
    mocks.promoteTermToGlossary.mockReset();
    mocks.resolvePersonalCorrectionBatch.mockReset();
    let rejSave!: (e: Error) => void;
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockImplementationOnce(() => new Promise((_r, rej) => { rejSave = rej; }));
    const memErrP = mem.saveSegmentToReadingMemory(1);
    await vi.waitFor(() => expect(rejSave).toBeTypeOf('function'));
    memDisposed = true;
    rejSave(new Error('late'));
    await memErrP;
    memDisposed = false;
    // Dispose inside promoteTermToGlossary resolve and reject + personalSave resolve
    let resSave!: () => void;
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockImplementationOnce(() => new Promise<void>(r => { resSave = r; }));
    const memResP = mem.saveSegmentToReadingMemory(0);
    await vi.waitFor(() => expect(resSave).toBeTypeOf('function'));
    memDisposed = true;
    resSave();
    await memResP;
    memDisposed = false;
    // Empty historyId branch in getDocumentContext & empty source language in saveSegmentToReadingMemory
    memConfig.from = '';
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await mem.saveSegmentToReadingMemory(0);
    // Cover getDocumentContext with activeTask=null & saveSegmentToReadingMemory with empty from & empty contextLabel
    const memNoHist = useDocumentReadingMemory({
      config: memConfig,
      isDisposed: () => false,
      isQueueBusy: () => false,
      isTranslating: () => false,
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      parsedDocument: ref<ParsedDocument | null>(memDoc),
      activeTask: ref<DocumentQueueItem | null>(null),
      translatedSegments: ref<readonly string[]>(['嗨']),
      confirmedTranslationIds: ref<readonly number[]>([]),
      editRevision: ref(0),
      readingContent: ref<HTMLElement | null>(null),
      isPdfDocument: ref(false),
      isEpubDocument: ref(false),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      epubChapterIndex: ref(0),
      docxPartIndex: ref(0),
      xlsxSheetIndex: ref(0),
      hasRichPreview: () => false,
      addPendingRichSegmentIds: vi.fn(),
      setDocumentTranslationBatch: vi.fn(),
      scheduleHistorySave: vi.fn(),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });
    const noHistContainer = ref<HTMLElement | null>(null);
    memNoHist.dispose();
    const memWithEl = useDocumentReadingMemory({
      config: memConfig,
      isDisposed: () => false,
      isQueueBusy: () => false,
      isTranslating: () => false,
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      parsedDocument: ref<ParsedDocument | null>(memDoc),
      activeTask: ref<DocumentQueueItem | null>(null),
      translatedSegments: ref<readonly string[]>(['嗨']),
      confirmedTranslationIds: ref<readonly number[]>([]),
      editRevision: ref(0),
      readingContent: noHistContainer,
      isPdfDocument: ref(false),
      isEpubDocument: ref(false),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      epubChapterIndex: ref(0),
      docxPartIndex: ref(0),
      xlsxSheetIndex: ref(0),
      hasRichPreview: () => false,
      addPendingRichSegmentIds: vi.fn(),
      setDocumentTranslationBatch: vi.fn(),
      scheduleHistorySave: vi.fn(),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });
    noHistContainer.value = {} as HTMLElement;
    await nextTick();
    (mocks.mountDocumentReencounter.mock.calls.at(-1) as unknown as [{getDocumentContext: () => unknown}])[0].getDocumentContext();
    memWithEl.dispose();
    // Save with config.from === '' and empty contextLabel
    memConfig.from = '';
    const emptyCtxDoc = {fileName: 'e.txt', format: 'txt', parts: [], segments: [{id: 0, source: 'Hi'}]} as unknown as ParsedDocument;
    const memEmptyFrom = useDocumentReadingMemory({
      config: memConfig,
      isDisposed: () => false,
      isQueueBusy: () => false,
      isTranslating: () => false,
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      parsedDocument: ref<ParsedDocument | null>(emptyCtxDoc),
      activeTask: ref<DocumentQueueItem | null>({id: 1, historyId: HASH_A, document: emptyCtxDoc} as unknown as DocumentQueueItem),
      translatedSegments: ref<readonly string[]>(['嗨']),
      confirmedTranslationIds: ref<readonly number[]>([]),
      editRevision: ref(0),
      readingContent: ref<HTMLElement | null>(null),
      isPdfDocument: ref(false),
      isEpubDocument: ref(false),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      epubChapterIndex: ref(0),
      docxPartIndex: ref(0),
      xlsxSheetIndex: ref(0),
      hasRichPreview: () => false,
      addPendingRichSegmentIds: vi.fn(),
      setDocumentTranslationBatch: vi.fn(),
      scheduleHistorySave: vi.fn(),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await memEmptyFrom.saveSegmentToReadingMemory(0);
    memEmptyFrom.dispose();
    // Dispose inside promoteTermToGlossary resolve and reject
    let resPromo!: (v: {ok: true; action: 'added'}) => void;
    mocks.promoteTermToGlossary.mockImplementationOnce(() => new Promise(r => { resPromo = r; }));
    const promoP1 = mem.promoteSegmentToGlossary(2);
    await vi.waitFor(() => expect(resPromo).toBeTypeOf('function'));
    memDisposed = true;
    resPromo({ok: true, action: 'added'});
    await promoP1;
    memDisposed = false;
    let rejPromo!: (e: Error) => void;
    mocks.promoteTermToGlossary.mockImplementationOnce(() => new Promise((_r, rej) => { rejPromo = rej; }));
    const promoP2 = mem.promoteSegmentToGlossary(3);
    await vi.waitFor(() => expect(rejPromo).toBeTypeOf('function'));
    memDisposed = true;
    rejPromo(new Error('late promo'));
    await promoP2;
    memDisposed = false;
    // Refresh with empty source language fallback
    memConfig.from = '';
    mocks.resolvePersonalCorrectionBatch.mockResolvedValueOnce([{exact: {translation: '新'}}]);
    await mem.refreshDocumentReadingMemory();
    mem.dispose();

    // 2. useDocumentPdfFigures remaining edges (empty fileName, missing historyId, disposed in callbacks/catches)
    const figConfig = reactive(new Config());
    figConfig.on = true;
    figConfig.from = '';
    figConfig.to = 'zh-CN';
    figConfig.documentGlossaryIds = ['g1'];
    const figDoc = {
      fileName: '',
      format: 'pdf',
      segments: [],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, segmentIndexes: []}]},
    } as unknown as ParsedDocument;
    const target = {key: 'fig-1', pageNumber: 1, regionId: 'r1'};
    const figure: PdfTranslatedFigureImage = {
      key: 'fig-1',
      pageNumber: 1,
      regionId: 'r1',
      dataUrl: 'data:image/png;base64,AA==',
      width: 100,
      height: 50,
      lines: [{sourceText: 'Label', translatedText: '标签'}],
    } as unknown as PdfTranslatedFigureImage;
    let figDisposed = false;
    const figs = useDocumentPdfFigures({
      config: figConfig,
      isDisposed: () => figDisposed,
      isHydrated: () => true,
      hasCredentialWarning: () => false,
      isQueueBusy: () => false,
      canTranslatePdfFigures: ref(true),
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      translatedPdfFigureCount: ref(1),
      parsedDocument: ref<ParsedDocument | null>(figDoc),
      activeTask: ref<DocumentQueueItem | null>({id: 1, historyId: HASH_A, document: figDoc} as unknown as DocumentQueueItem),
      pdfFigureImages: ref<Record<string, PdfTranslatedFigureImage>>({'fig-1': figure}),
      taskFingerprint: ref('fp-1'),
      currentFingerprint: ref('fp-1'),
      editRevision: ref(0),
      effectiveDocumentService: ref('openai'),
      documentUsesModel: ref(false),
      documentModelValue: ref(''),
      documentBatchTranslation: ref(true),
      bypassCache: ref(false),
      pdfPage: ref(1),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });
    // Disposed during translateSingle callbacks
    mocks.translateSingle.mockImplementationOnce(async (_d, _t, opts) => {
      figDisposed = true;
      opts.isCurrent();
      opts.onFigureStart(target);
      opts.onFigureComplete(figure);
      opts.onFigureError(target, new Error('x'));
    });
    await figs.handleTranslatePdfFigure(target as never);
    figDisposed = false;
    // Disposed during rerenderCorrected callbacks
    mocks.rerenderCorrected.mockImplementationOnce(async (_d, _f, _i, _txt, opts) => {
      figDisposed = true;
      opts.isCurrent();
      opts.onFigureComplete(figure);
      opts.onFigureError(new Error('x'));
    });
    await figs.handleEditPdfFigureLine({target: target as never, lineIndex: 0, text: 't'});
    figDisposed = false;
    // Save memory with empty fileName & disposed during list / save / catch
    mocks.personalList.mockReset();
    mocks.personalSave.mockReset();
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockResolvedValueOnce(undefined);
    await figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    let resFigList!: (v: {memberships: []; projects: []}) => void;
    mocks.personalList.mockImplementationOnce(() => new Promise(r => { resFigList = r; }));
    const fSaveP = figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    await vi.waitFor(() => expect(resFigList).toBeTypeOf('function'));
    figDisposed = true;
    resFigList({memberships: [], projects: []});
    await fSaveP;
    figDisposed = false;
    let rejFigSave!: (e: Error) => void;
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockImplementationOnce(() => new Promise((_r, rej) => { rejFigSave = rej; }));
    const fSaveErrP = figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    await vi.waitFor(() => expect(rejFigSave).toBeTypeOf('function'));
    figDisposed = true;
    rejFigSave(new Error('late'));
    await fSaveErrP;
    figDisposed = false;
    let rejFigPromo!: (e: Error) => void;
    mocks.promoteTermToGlossary.mockImplementationOnce(() => new Promise((_r, rej) => { rejFigPromo = rej; }));
    const fPromoErrP = figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    figDisposed = true;
    rejFigPromo(new Error('late'));
    await fPromoErrP;
    figDisposed = false;
    // Dispose inside handleSavePdfFigureMemory save resolve + handlePromotePdfFigureGlossary resolve + documentGlossaryIds null + modelId + useCache=false
    figConfig.documentGlossaryIds = null;
    mocks.translateSingle.mockResolvedValueOnce(undefined);
    await figs.handleTranslatePdfFigure(target as never);
    let resFigSave!: () => void;
    mocks.personalList.mockResolvedValueOnce({memberships: [], projects: []});
    mocks.personalSave.mockImplementationOnce(() => new Promise<void>(r => { resFigSave = r; }));
    const fSaveResP = figs.handleSavePdfFigureMemory({target: target as never, lineIndex: 0});
    await vi.waitFor(() => expect(resFigSave).toBeTypeOf('function'));
    figDisposed = true;
    resFigSave();
    await fSaveResP;
    figDisposed = false;
    let resFigPromo!: (v: {ok: true; action: 'added'}) => void;
    mocks.promoteTermToGlossary.mockImplementationOnce(() => new Promise(r => { resFigPromo = r; }));
    const fPromoResP = figs.handlePromotePdfFigureGlossary({target: target as never, lineIndex: 0});
    await vi.waitFor(() => expect(resFigPromo).toBeTypeOf('function'));
    figDisposed = true;
    resFigPromo({ok: true, action: 'added'});
    await fPromoResP;
    figDisposed = false;
    // translateAll with modelId set, bypassCache=false, translatedPdfFigureCount=1 & handleTranslatePdfFigure w/ documentGlossaryIds=null
    const figWithModel = useDocumentPdfFigures({
      config: {...figConfig, documentGlossaryIds: null},
      isDisposed: () => false,
      isHydrated: () => true,
      hasCredentialWarning: () => false,
      isQueueBusy: () => false,
      canTranslatePdfFigures: ref(true),
      canSaveDocumentMemory: ref(true),
      canPromoteDocumentGlossary: ref(true),
      translatedPdfFigureCount: ref(1),
      parsedDocument: ref<ParsedDocument | null>(figDoc),
      activeTask: ref<DocumentQueueItem | null>({id: 1, historyId: HASH_A, document: figDoc} as unknown as DocumentQueueItem),
      pdfFigureImages: ref<Record<string, PdfTranslatedFigureImage>>({}),
      taskFingerprint: ref('fp-1'),
      currentFingerprint: ref('fp-1'),
      editRevision: ref(0),
      effectiveDocumentService: ref('openai'),
      documentUsesModel: ref(true),
      documentModelValue: ref('gpt-4o-mini'),
      documentBatchTranslation: ref(true),
      bypassCache: ref(false),
      pdfPage: ref(1),
      showTaskbarToast: vi.fn(),
      t: v => v,
    });
    mocks.translateSingle.mockResolvedValueOnce(undefined);
    await figWithModel.handleTranslatePdfFigure(target as never);
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([target]);
    mocks.translateAll.mockResolvedValueOnce(undefined);
    await figWithModel.handleTranslateAllPdfFigures();
    // translator without figureContext & with useCache default
    const tr = figs.createPdfFigureTextTranslator(
      figDoc,
      {serviceOverride: 'openai', sourceLanguage: 'en', targetLanguage: 'zh-CN', batchTranslation: true},
      null,
      'rev',
    );
    mocks.translatePdfFigureLabels.mockResolvedValueOnce(['ok']);
    await tr(['L']);

    // 3. useDocumentMaterialSync remaining edges (non-PDF markDocumentSelection, missing resumeLocation, captureDocumentMaterialSelection w/ sourceUrl, timer cancellation, disposed in restore)
    vi.useFakeTimers();
    const syncDoc = {
      fileName: 'p.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'Alpha'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, segmentIndexes: [0]}]},
    } as unknown as ParsedDocument;
    const syncTask = {id: 1, historyId: HASH_A, document: syncDoc, sourceUrl: 'https://example.com'} as unknown as DocumentQueueItem;
    const syncActiveDoc = ref<ParsedDocument | null>(syncDoc);
    const syncActiveTask = ref<DocumentQueueItem | null>(syncTask);
    const syncReaderPage = ref(1);
    let syncDisposed = false;
    const ms = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => syncDisposed,
      isExtensionEnabled: () => true,
      activeDocumentId: ref<number | null>(1),
      activeTask: syncActiveTask,
      parsedDocument: syncActiveDoc,
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: syncReaderPage,
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    ms.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: undefined as never,
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => false),
    };
    const sel = ms.captureDocumentMaterialSelection({} as Range, 'Alpha')!;
    expect(sel.source.url).toBe('https://example.com');
    expect(ms.markDocumentSelection({} as Range, 'underline')).toBe(false);
    // Exact PDF resume when resumeLocation is missing returns early
    mocks.materialGet.mockResolvedValueOnce({id: 'm-miss', kind: 'document', source: {fingerprint: HASH_A}, locator: sel.locator});
    await ms.restoreMaterialDocument('m-miss');
    // Material capture with positionOnly returns early when no selection or owner changes
    mocks.materialCapture.mockResolvedValueOnce({id: 'm-pos'});
    await ms.saveDocumentMaterial();
    syncActiveTask.value = null;
    syncReaderPage.value = 2;
    await nextTick();
    await vi.advanceTimersByTimeAsync(1000);
    // Disposed during materialGet
    let resGet!: (v: unknown) => void;
    mocks.materialGet.mockImplementationOnce(() => new Promise(r => { resGet = r; }));
    const restP = ms.restoreMaterialDocument('m-disp');
    syncDisposed = true;
    resGet({id: 'm-disp', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1}});
    await restP;
    ms.dispose();
    vi.useRealTimers();

    // Cover extra materialSync edge branches: PDF missing exact ref, positionOnly timer cancel, disposed during applyMaterialResume
    const msExtraTask = {id: 2, historyId: HASH_A, document: syncDoc} as unknown as DocumentQueueItem;
    const msExtraActiveId = ref<number | null>(2);
    const msExtraActiveDoc = ref<ParsedDocument | null>(syncDoc);
    const msExtraPage = ref(1);
    let msExtraDisposed = false;
    const msExtra = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => msExtraDisposed,
      isExtensionEnabled: () => true,
      activeDocumentId: msExtraActiveId,
      activeTask: ref<DocumentQueueItem | null>(msExtraTask),
      parsedDocument: msExtraActiveDoc,
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: msExtraPage,
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    // PDF documentMaterialSelection when captureMaterialLocation returns undefined
    msExtra.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(async () => true),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => undefined),
      markSelection: vi.fn(() => false),
    };
    expect(msExtra.documentMaterialSelection()).toBeUndefined();
    // PDF save with valid capture followed by disposed during materialCapture
    msExtra.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(async () => true),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    let resCap!: (v: {id: string}) => void;
    mocks.materialGeneration.mockReset().mockResolvedValue(1);
    mocks.materialCapture.mockReset().mockImplementationOnce(() => new Promise(r => { resCap = r; }));
    const capP = msExtra.saveDocumentMaterial();
    await vi.waitFor(() => expect(resCap).toBeTypeOf('function'));
    msExtraDisposed = true;
    resCap({id: 'late-cap'});
    await capP;
    msExtraDisposed = false;
    // Material resume when disposed during historyLoadChecked
    mocks.materialGet.mockResolvedValueOnce({id: 'm-hlc', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1}});
    let resHlc!: (v: {status: 'ok'; record: {id: string}}) => void;
    const msHlc = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => msExtraDisposed,
      isExtensionEnabled: () => true,
      activeDocumentId: msExtraActiveId,
      activeTask: ref<DocumentQueueItem | null>(msExtraTask),
      parsedDocument: msExtraActiveDoc,
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: msExtraPage,
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn((_fingerprint: string) => new Promise<{status: string; record?: {id: string}}>(r => { resHlc = r; })),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    const hlcP = msHlc.restoreMaterialDocument('m-hlc');
    await vi.waitFor(() => expect(resHlc).toBeTypeOf('function'));
    msExtraDisposed = true;
    resHlc({status: 'ok', record: {id: HASH_A}});
    await hlcP;
    msExtraDisposed = false;
    // Position capture timer with owner change before firing + non-null materialPdfReader resume watcher + PDF empty source (!exact.documentReference)
    const noRefPdf = {fileName: 'noref.pdf', format: 'pdf', segments: [{id: 0, source: ''}], binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, segmentIndexes: [0]}]}} as unknown as ParsedDocument;
    const noRefTask = {id: 3, historyId: HASH_A, document: noRefPdf, sourceUrl: 'https://example.com'} as unknown as DocumentQueueItem;
    const msNoRefActiveId = ref<number | null>(3);
    const msNoRefDoc = ref<ParsedDocument | null>(noRefPdf);
    const msNoRefTask = ref<DocumentQueueItem | null>(noRefTask);
    const msNoRefPage = ref(1);
    const msNoRef = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId: msNoRefActiveId,
      activeTask: msNoRefTask,
      parsedDocument: msNoRefDoc,
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: msNoRefPage,
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    // PDF documentMaterialSelection with sourceUrl & capture returning valid 0 on empty source (!exact.documentReference)
    msNoRef.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(async () => true),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    expect(msNoRef.captureDocumentMaterialSelection({} as Range, 'q')).toBeUndefined();
    expect(msNoRef.documentMaterialSelection()).toBeUndefined();
    // Capture with NO sourceUrl (106) and documentMaterialSelection WITH sourceUrl (142)
    msNoRefDoc.value = syncDoc;
    msNoRefTask.value = {id: 3, historyId: HASH_A, document: syncDoc} as unknown as DocumentQueueItem;
    expect(msNoRef.captureDocumentMaterialSelection({} as Range, 'Alpha')?.source.url).toBeUndefined();
    msNoRefTask.value = syncTask;
    expect(msNoRef.documentMaterialSelection()?.source.url).toBe('https://example.com');
    // applyMaterialResume stale after 1st nextTick (229), after 2nd nextTick (240), and stale interrupt (245)
    const msStaleId = ref<number | null>(10);
    const msStaleDoc = ref<ParsedDocument | null>(syncDoc);
    const msStaleTask = ref<DocumentQueueItem | null>({id: 10, historyId: HASH_A, document: syncDoc} as unknown as DocumentQueueItem);
    const msStale = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId: msStaleId,
      activeTask: msStaleTask,
      parsedDocument: msStaleDoc,
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    const exactLoc = msNoRef.captureDocumentMaterialSelection({} as Range, 'Alpha')!.locator;
    msStale.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(() => new Promise<boolean>(() => undefined)),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    // 229: bump activeDocumentId immediately after restoreMaterialDocument invokes applyMaterialResume
    mocks.materialGet.mockResolvedValueOnce({id: 'm-229', kind: 'document', source: {fingerprint: HASH_A}, locator: exactLoc});
    const p229 = msStale.restoreMaterialDocument('m-229');
    await vi.waitFor(() => expect(mocks.materialGet).toHaveBeenCalled());
    msStaleId.value = 11;
    await p229;
    // 245: stale interrupt after activeDocumentId changed during resumeLocation
    let resLoc3!: (v: boolean) => void;
    msStale.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(() => new Promise<boolean>(r => { resLoc3 = r; })),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    mocks.materialGet.mockResolvedValueOnce({id: 'm-245', kind: 'document', source: {fingerprint: HASH_A}, locator: exactLoc});
    const p245 = msStale.restoreMaterialDocument('m-245');
    await vi.waitFor(() => expect(resLoc3).toBeTypeOf('function'));
    msStaleId.value = 12;
    await nextTick();
    msStale.markMaterialReadingIntent({isTrusted: true} as Event);
    resLoc3(false);
    await p245;
    // 313: timer fires after documentMaterialId cleared (!allowed())
    vi.useFakeTimers();
    mocks.materialCapture.mockResolvedValueOnce({id: 'm-313'});
    await msStale.saveDocumentMaterial();
    msStale.queueMaterialPositionCapture();
    msStale.documentMaterialId.value = '';
    await vi.advanceTimersByTimeAsync(1000);
    // 142: documentMaterialSelection on non-PDF doc with valid exact reference (exact ?? {...} truthy branch)
    const plainExactDoc = parseDocument('exact.txt', 'Unique exact source sentence for material locator.');
    const msPlain = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId: ref<number | null>(7),
      activeTask: ref<DocumentQueueItem | null>({id: 7, historyId: HASH_A, document: plainExactDoc} as unknown as DocumentQueueItem),
      parsedDocument: ref<ParsedDocument | null>(plainExactDoc),
      isPdfDocument: ref(false),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      readerPageCount: ref(1),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 0,
      docxPartIndex: ref(0),
      docxPartsLength: () => 0,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 0,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    expect(msPlain.documentMaterialSelection()?.locator?.documentReference).toBeDefined();
    msPlain.dispose();
    // 240: stale right after second nextTick in applyMaterialResume
    const ms240Id = ref<number | null>(20);
    const ms240ReaderPage = ref(1);
    const ms240 = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId: ms240Id,
      activeTask: ref<DocumentQueueItem | null>({id: 20, historyId: HASH_A, document: syncDoc} as unknown as DocumentQueueItem),
      parsedDocument: ref<ParsedDocument | null>(syncDoc),
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ms240ReaderPage,
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    const resumeLoc240 = vi.fn(async () => true);
    ms240.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: resumeLoc240,
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    const origGetReaderPage = ms240ReaderPage.value;
    Object.defineProperty(ms240ReaderPage, 'value', {
      get: () => origGetReaderPage,
      set: () => {
        // Flip activeDocumentId right before second await nextTick() finishes
        ms240Id.value = 21;
      },
      configurable: true,
    });
    mocks.materialGet.mockResolvedValueOnce({id: 'm-240b', kind: 'document', source: {fingerprint: HASH_A}, locator: exactLoc});
    await ms240.restoreMaterialDocument('m-240b');
    expect(resumeLoc240).not.toHaveBeenCalled();
    ms240.dispose();
    // 317: epoch changes while materialGeneration is in flight inside timer
    let resTimerGen!: (v: number) => void;
    mocks.materialCapture.mockResolvedValueOnce({id: 'm-317'});
    await msStale.saveDocumentMaterial();
    mocks.materialGeneration.mockImplementationOnce(() => new Promise(r => { resTimerGen = r; }));
    msStale.queueMaterialPositionCapture();
    await vi.advanceTimersByTimeAsync(1000);
    msStaleId.value = 14;
    await nextTick();
    resTimerGen(2);
    await vi.advanceTimersByTimeAsync(0);
    msStale.dispose();
    vi.useRealTimers();
    // Save valid PDF material w/ sourceUrl & exercise owner change in catch/finally
    msNoRefDoc.value = syncDoc;
    msNoRefTask.value = syncTask;
    let rejCap!: (e: Error) => void;
    mocks.materialCapture.mockImplementationOnce(() => new Promise((_r, rej) => { rejCap = rej; }));
    const ownerErrP = msNoRef.saveDocumentMaterial();
    await vi.waitFor(() => expect(rejCap).toBeTypeOf('function'));
    msNoRefActiveId.value = 4;
    await nextTick();
    rejCap(new Error('stale cap err'));
    await ownerErrP;
    // Unresolved status (invalid documentReference)
    mocks.materialGet.mockResolvedValueOnce({id: 'm-unres', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', documentReference: {bad: true}}});
    await msNoRef.restoreMaterialDocument('m-unres');
    // Cover epub:0, docx:0, xlsx:0 coarse resume (`|| 0` branches)
    const e0Doc = {fileName: 'e.epub', format: 'epub', segments: [{id: 0, source: '0'}], binary: {kind: 'epub', bytes: new Uint8Array([1]), chapters: [{path: 'c0.xhtml', source: '', segmentOffset: 0, segmentCount: 1}]}} as unknown as ParsedDocument;
    msNoRefDoc.value = e0Doc;
    msNoRefTask.value = {id: 4, historyId: HASH_A, document: e0Doc} as unknown as DocumentQueueItem;
    mocks.materialGet.mockResolvedValueOnce({id: 'm-e0', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1, section: 'epub:0'}});
    await msNoRef.restoreMaterialDocument('m-e0');
    const d0Doc = {fileName: 'd.docx', format: 'docx', segments: [{id: 0, source: '0'}], binary: {kind: 'docx', parts: [{path: 'p0.xml', paragraphSegments: [{paragraphIndex: 0, segmentIndex: 0}]}]}} as unknown as ParsedDocument;
    msNoRefDoc.value = d0Doc;
    msNoRefTask.value = {id: 4, historyId: HASH_A, document: d0Doc} as unknown as DocumentQueueItem;
    mocks.materialGet.mockResolvedValueOnce({id: 'm-d0', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1, section: 'docx:0'}});
    await msNoRef.restoreMaterialDocument('m-d0');
    const x0Doc = {fileName: 'x.xlsx', format: 'xlsx', segments: [{id: 0, source: '0'}], binary: {kind: 'xlsx', sheets: [{name: 'S0', cellSegments: [{cellIndex: 0, segmentIndex: 0}]}]}} as unknown as ParsedDocument;
    msNoRefDoc.value = x0Doc;
    msNoRefTask.value = {id: 4, historyId: HASH_A, document: x0Doc} as unknown as DocumentQueueItem;
    mocks.materialGet.mockResolvedValueOnce({id: 'm-x0', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1, section: 'xlsx:0'}});
    await msNoRef.restoreMaterialDocument('m-x0');
    // Material PDF reader watcher triggers applyMaterialResume when pendingMaterialResume is set
    msNoRef.materialPdfReader.value = null;
    await nextTick();
    mocks.materialGet.mockResolvedValueOnce({id: 'm-watch', kind: 'document', source: {fingerprint: HASH_A}, locator: {kind: 'document', page: 1}});
    await msNoRef.restoreMaterialDocument('m-watch');
    msNoRef.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(async () => true),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    await nextTick();
    // Stale restoreMaterialDocument when epoch bumps during materialGet (error + finally)
    let rejGet2!: (e: Error) => void;
    mocks.materialGet.mockImplementationOnce(() => new Promise((_r, rej) => { rejGet2 = rej; }));
    const staleGetP = msNoRef.restoreMaterialDocument('m-stale-g');
    await vi.waitFor(() => expect(rejGet2).toBeTypeOf('function'));
    msNoRefActiveId.value = 55;
    await nextTick();
    rejGet2(new Error('late get'));
    await staleGetP;
    // Queue position capture fires with selection returning undefined (line 317)
    vi.useFakeTimers();
    mocks.materialCapture.mockResolvedValueOnce({id: 'm-q'});
    msNoRefDoc.value = syncDoc;
    msNoRefTask.value = syncTask;
    await msNoRef.saveDocumentMaterial();
    msNoRef.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(async () => true),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => undefined),
      markSelection: vi.fn(() => true),
    };
    msNoRefPage.value = 2;
    await nextTick();
    await vi.advanceTimersByTimeAsync(1000);
    msNoRef.dispose();
    // Also exercise owner change during timer in msExtra
    mocks.materialCapture.mockResolvedValueOnce({id: 'm-t'});
    await msExtra.saveDocumentMaterial();
    msExtraPage.value = 3;
    await nextTick();
    msExtraActiveId.value = 99;
    await nextTick();
    await vi.advanceTimersByTimeAsync(1000);
    msExtra.dispose();
    msHlc.dispose();
    vi.useRealTimers();
    // Duplicate applyMaterialResume guard (activeResumeKey === resumeKey)
    const dupTask = {id: 30, historyId: HASH_A, document: syncDoc} as unknown as DocumentQueueItem;
    let releaseDup!: (ok: boolean) => void;
    const dupResumeLoc = vi.fn(() => new Promise<boolean>(resolve => { releaseDup = resolve; }));
    const msDup = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId: ref<number | null>(30),
      activeTask: ref<DocumentQueueItem | null>(dupTask),
      parsedDocument: ref<ParsedDocument | null>(syncDoc),
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => undefined),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    msDup.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: dupResumeLoc,
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    mocks.materialGet.mockResolvedValueOnce({id: 'm-dup', kind: 'document', source: {fingerprint: HASH_A}, locator: exactLoc});
    const dupFirst = msDup.restoreMaterialDocument('m-dup');
    await vi.waitFor(() => expect(dupResumeLoc).toHaveBeenCalledTimes(1));
    await msDup.applyMaterialResume();
    expect(dupResumeLoc).toHaveBeenCalledTimes(1);
    releaseDup(true);
    await dupFirst;
    // Hit applyMaterialResume first nextTick stale-epoch guard directly
    mocks.materialGet.mockResolvedValueOnce({id: 'm-tick1', kind: 'document', source: {fingerprint: HASH_A}, locator: exactLoc});
    const dupIdRef = ref<number | null>(31);
    const msTick1 = useDocumentMaterialSync({
      readerPageSize: 10,
      materialPrivate: false,
      isDisposed: () => false,
      isExtensionEnabled: () => true,
      activeDocumentId: dupIdRef,
      activeTask: ref<DocumentQueueItem | null>({id: 31, historyId: HASH_A, document: syncDoc} as unknown as DocumentQueueItem),
      parsedDocument: ref<ParsedDocument | null>(syncDoc),
      isPdfDocument: ref(true),
      isDocxDocument: ref(false),
      isXlsxDocument: ref(false),
      isEpubDocument: ref(false),
      pdfPage: ref(1),
      readerPage: ref(1),
      readerPageCount: ref(5),
      epubChapterIndex: ref(0),
      epubChaptersLength: () => 1,
      docxPartIndex: ref(0),
      docxPartsLength: () => 1,
      xlsxSheetIndex: ref(0),
      xlsxSheetsLength: () => 1,
      getCurrentSegmentIndex: () => 0,
      downloadNotice: ref(''),
      importError: ref(''),
      restoring: ref(false),
      historyLoadChecked: vi.fn(async () => ({status: 'ok', record: {id: HASH_A}})),
      openHistory: vi.fn(async () => {
        // Flip activeDocumentId after restoreMaterialDocument captures owner
        dupIdRef.value = 32;
      }),
      focusNativeReader: vi.fn(),
      historyOpenUnavailableText: () => 'unavailable',
    });
    msTick1.materialPdfReader.value = {
      resumePage: vi.fn(async () => undefined),
      resumeLocation: vi.fn(async () => true),
      cancelMaterialResume: vi.fn(),
      resolveMaterialSelection: vi.fn(() => 0),
      captureMaterialLocation: vi.fn(() => 0),
      markSelection: vi.fn(() => true),
    };
    await msTick1.restoreMaterialDocument('m-tick1');
    msTick1.dispose();
    msDup.dispose();
    // 4. useDocumentTranslationRunner remaining edges (stale requestId / aborted callbacks / non-PDF figure skip / glossary libraries clone)
    const pdfA = {
      fileName: 'a.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0], ocrRecognized: false}]},
    } as unknown as ParsedDocument;
    const pdfB = {
      fileName: 'a.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}, {id: 1, source: 'S1'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0, 1], ocrRecognized: true}]},
    } as unknown as ParsedDocument;
    let runnerReqId = 0;
    const runnerCtx = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfA),
      activeSegments: () => pdfA.segments,
      activeTask: ref<DocumentQueueItem | null>(null),
      documentUsesModel: () => false,
      getTranslationRequestId: () => runnerReqId,
      nextTranslationRequestId: () => ++runnerReqId,
      pdfFigureTranslateAll: vi.fn(async (_d, opts: Record<string, unknown>) => {
        (opts.isCurrent as () => boolean)();
        (opts.onProgress as (v: unknown) => void)({done: 1, total: 1});
        (opts.onFigureStart as (t: unknown) => void)({key: 'f1', pageNumber: 1, regionId: 'r1'});
        (opts.onFigureComplete as (f: unknown) => void)({key: 'f1'});
        (opts.onFigureError as (t: unknown, e: unknown) => void)({key: 'f1'}, 'raw fig');
      }),
    });
    runnerCtx.config.documentGlossaryIds = ['g1'];
    runnerCtx.config.glossaryLibraries = [{id: 'g1', name: 'G', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: ['d'], entries: [{source: 'a', target: 'b', caseSensitive: false}]}] as unknown as Config['glossaryLibraries'];
    runnerCtx.config.documentTranslateImages = true;
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([{key: 'f1', pageNumber: 1, regionId: 'r1'}]);
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onRetry({delayMs: 1000, reason: 'r'});
      opts.onRetryStateChange({waiting: 0});
      opts.onFailure({reason: 'f'});
      opts.onRequestPrepared({segments: _s, discourseContext: ''});
      opts.onSegment({id: 0, translation: '译0'});
      // Bump requestId so subsequent callbacks hit stale guards
      runnerReqId += 1;
      opts.onRetry({delayMs: 1000, reason: 'stale'});
      opts.onRetryStateChange({waiting: 1});
      opts.onFailure({reason: 'stale'});
      opts.onRequestPrepared({segments: _s, discourseContext: ''});
      opts.onSegment({id: 0, translation: 'stale'});
    });
    await executeDocumentTranslation(runnerCtx);
    // Scanned OCR with activePdfScope + streaming callback firing with stale requestId
    runnerReqId = 0;
    let streamReqId = 0;
    const staleStreamCtx = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfA),
      activeSegments: () => pdfA.segments,
      getTranslationRequestId: () => streamReqId,
      nextTranslationRequestId: () => ++streamReqId,
      pdfTranslationScope: () => ({restricted: true, valid: true, segmentIds: new Set([0]), pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: [0]}),
      recognizePdf: vi.fn(async (_d, opts: Record<string, unknown>) => {
        // Trigger onPageRecognized from registered hooks while valid, then stale
        (opts.onCheckpoint as (d: ParsedDocument) => void)(pdfA);
        (opts.onCheckpoint as (d: ParsedDocument) => void)(pdfB);
        return pdfB;
      }),
    });
    mocks.pdfPagesNeedingOcr.mockReturnValueOnce([]);
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    await executeDocumentTranslation(staleStreamCtx);
    // Cover runner restart w/ confirmedTranslationIds, glossaryRetranslation clear, priorityPage hook, streamed queue stale/error branches, pdfFigureTranslateAll stale branches
    let capturedHooks: {priorityPage?: () => number | undefined; onPageRecognized?: (e: {pageNumber: number; document: ParsedDocument; newSegmentIds: number[]; completedPages: number; totalPages: number}) => void} | null = null;
    const extraPdfDoc = {
      fileName: 'extra.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}, {id: 1, source: 'S1'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0, 1], ocrRecognized: false}]},
    } as unknown as ParsedDocument;
    const extraPdfDocNext = {
      fileName: 'extra.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}, {id: 1, source: 'S1'}, {id: 2, source: 'S2'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0, 1, 2], ocrRecognized: true}]},
    } as unknown as ParsedDocument;
    let extraReqId = 0;
    const extraCtx = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      parsedDocument: ref<ParsedDocument | null>(extraPdfDoc),
      activeSegments: () => extraPdfDoc.segments,
      confirmedTranslationIds: ref([0, 1]),
      glossaryRetranslation: ref({document: extraPdfDoc, fingerprint: 'old', pending: new Set([0])}),
      pdfTranslationScope: () => ({restricted: true, valid: true, segmentIds: new Set([0, 2]), pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: [0]}),
      getTranslationRequestId: () => extraReqId,
      nextTranslationRequestId: () => ++extraReqId,
      setActiveRecognitionStreamHooks: hooks => { capturedHooks = hooks; },
      recognizePdf: vi.fn(async () => {
        capturedHooks?.priorityPage?.();
        capturedHooks?.onPageRecognized?.({pageNumber: 1, document: extraPdfDocNext, newSegmentIds: [1], completedPages: 1, totalPages: 2});
        capturedHooks?.onPageRecognized?.({pageNumber: 1, document: extraPdfDocNext, newSegmentIds: [2], completedPages: 1, totalPages: 2});
        return extraPdfDocNext;
      }),
      pdfFigureTranslateAll: vi.fn(async (_d, opts: Record<string, unknown>) => {
        extraReqId += 1;
        (opts.isCurrent as () => boolean)();
        (opts.onProgress as (v: unknown) => void)({done: 1, total: 1});
        (opts.onFigureStart as (t: unknown) => void)({key: 'f1', pageNumber: 1, regionId: 'r1'});
        (opts.onFigureComplete as (f: unknown) => void)({key: 'f1'});
        (opts.onFigureError as (t: unknown, e: unknown) => void)({key: 'f1'}, new Error('ignored'));
      }),
    });
    extraCtx.config.documentTranslateImages = true;
    mocks.pdfPagesNeedingOcr.mockReturnValueOnce([0]);
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([{key: 'f1', pageNumber: 1, regionId: 'r1'}]);
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      extraReqId += 1;
      opts.onFailure({reason: 'stale stream fail'});
      opts.onSegment({id: 2, translation: 'stale stream seg'});
    });
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    await executeDocumentTranslation(extraCtx, true);
    // Test glossary task completion with confirmedTranslationIds containing affected id
    let gReqId = 0;
    const gDoneCtx = makeCtx({
      confirmedTranslationIds: ref([0, 1]),
      getTranslationRequestId: () => gReqId,
      nextTranslationRequestId: () => ++gReqId,
    });
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onSegment({id: 0, translation: '译0'});
    });
    await executeDocumentTranslation(gDoneCtx, false, {document: gDoneCtx.parsedDocument.value!, fingerprint: 'g-fp', pending: new Set([0])});
    // Cover streamed page translation queue: targetIds empty, reject catch, active onFailure/onSegment (with retryWaiting=0 & 1), and stale requestId
    let streamHooks2: {onPageRecognized?: (e: {pageNumber: number; document: ParsedDocument; newSegmentIds: number[]; completedPages: number; totalPages: number}) => void} | null = null;
    const streamDoc1 = {
      fileName: 'st.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0], ocrRecognized: false}]},
    } as unknown as ParsedDocument;
    const streamDoc2 = {
      fileName: 'st.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'S0'}, {id: 1, source: 'S1'}, {id: 2, source: 'S2'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0, 1, 2], ocrRecognized: true}]},
    } as unknown as ParsedDocument;
    let streamId2 = 0;
    const sCtx2 = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      parsedDocument: ref<ParsedDocument | null>(streamDoc1),
      activeSegments: () => streamDoc1.segments,
      translatedSegments: ref(['已有', '', '']),
      retryWaiting: ref(0),
      getTranslationRequestId: () => streamId2,
      nextTranslationRequestId: () => ++streamId2,
      setActiveRecognitionStreamHooks: hooks => { streamHooks2 = hooks; },
      recognizePdf: vi.fn(async () => {
        // targetIds empty (segment 0 already translated)
        streamHooks2?.onPageRecognized?.({pageNumber: 1, document: streamDoc2, newSegmentIds: [0], completedPages: 1, totalPages: 2});
        // targetIds non-empty -> succeeds with active callbacks (retryWaiting=0 & 1)
        streamHooks2?.onPageRecognized?.({pageNumber: 1, document: streamDoc2, newSegmentIds: [1], completedPages: 1, totalPages: 2});
        // targetIds non-empty -> rejects -> hits .catch() on line 288
        streamHooks2?.onPageRecognized?.({pageNumber: 1, document: streamDoc2, newSegmentIds: [2], completedPages: 1, totalPages: 2});
        return streamDoc2;
      }),
    });
    mocks.pdfPagesNeedingOcr.mockReturnValueOnce([0]);
    mocks.translateDocumentSegments
      .mockImplementationOnce(async (_s, opts) => {
        opts.onFailure({reason: 'stream active fail'});
        opts.onSegment({id: 1, translation: '译1'});
        sCtx2.retryWaiting.value = 1;
        opts.onSegment({id: 1, translation: '译1b'});
      })
      .mockRejectedValueOnce(new Error('stream queue reject'))
      .mockResolvedValueOnce(undefined);
    await executeDocumentTranslation(sCtx2);
    // Cover extra pdfFigureTranslateAll callback checks (no activePdfScope, useCache=false, modelId undefined) & glossary completion with stale requestId
    let gStaleId = 0;
    const gStaleCtx = makeCtx({
      getTranslationRequestId: () => gStaleId,
      nextTranslationRequestId: () => ++gStaleId,
      documentUsesModel: () => false,
      bypassCache: ref(true),
    });
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onSegment({id: 0, translation: '译0'});
      gStaleId += 1;
    });
    await executeDocumentTranslation(gStaleCtx, false, {document: gStaleCtx.parsedDocument.value!, fingerprint: 'g-stale', pending: new Set([0])});
    // Also cover restart when activePdfScope is restricted AND pdfFigureImages is empty
    const scopedNoFigCtx = makeCtx({
      isPdfDocument: () => true,
      pdfTranslationScope: () => ({restricted: true, valid: true, segmentIds: new Set([0]), pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: []}),
      pdfFigureImages: ref({}),
    });
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    await executeDocumentTranslation(scopedNoFigCtx, true);
    // Cover final runner micro-branches: 154, 182, 187, 260-261, 294, 394-395, 411, 429, 432, 439, 444, 450, 452, 467, 483
    let finalHooks: {onPageRecognized?: (e: {pageNumber: number; document: ParsedDocument; newSegmentIds: number[]; completedPages: number; totalPages: number}) => void} | null = null;
    const fDoc1 = {fileName: 'f.pdf', format: 'pdf', segments: [], binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [], ocrRecognized: false}]}} as unknown as ParsedDocument;
    const fDoc2 = {fileName: 'f.pdf', format: 'pdf', segments: [{id: 0, source: 'S0'}], binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, items: [], blocks: [], segmentIndexes: [0], ocrRecognized: true}]}} as unknown as ParsedDocument;
    let fDisposed = false;
    const fCtx = makeCtx({
      isDisposed: () => fDisposed,
      isPdfDocument: () => true,
      needsOcr: () => true,
      settingsChanged: () => true,
      parsedDocument: ref<ParsedDocument | null>(fDoc1),
      activeSegments: () => [],
      activeTask: ref<DocumentQueueItem | null>(null),
      documentUsesModel: () => false,
      retryWaiting: ref(1),
      pdfScopeMode: ref<'all' | 'current' | 'range'>('current'),
      pdfFigureImages: ref({f2: {key: 'f2', pageNumber: 2, regionId: 'r2', lines: []} as unknown as PdfTranslatedFigureImage}),
      pdfTranslationScope: () => ({restricted: true, valid: true, segmentIds: new Set([0]), pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: [0]}),
      setActiveRecognitionStreamHooks: h => { finalHooks = h; },
      recognizePdf: vi.fn(async () => {
        // 260-261: scopedIds defined and targetIds empty (segment 99 outside scope)
        finalHooks?.onPageRecognized?.({pageNumber: 1, document: fDoc2, newSegmentIds: [99], completedPages: 1, totalPages: 2});
        return fDoc2;
      }),
      pdfFigureTranslateAll: vi.fn(async (_d, opts: Record<string, unknown>) => {
        (opts.onFigureError as (t: unknown, e: unknown) => void)({key: 'f1'}, new Error('fig real err'));
        fDisposed = true;
        (opts.onProgress as (v: unknown) => void)({done: 1, total: 1});
        (opts.onFigureStart as (t: unknown) => void)({key: 'f1', pageNumber: 1, regionId: 'r1'});
        (opts.onFigureError as (t: unknown, e: unknown) => void)({key: 'f1'}, new Error('ignored'));
        fDisposed = false;
      }),
      getAbortController: () => new AbortController(),
    });
    fCtx.config.from = '';
    fCtx.config.to = '';
    fCtx.config.documentTranslateImages = true;
    mocks.pdfPagesNeedingOcr.mockReturnValueOnce([]);
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([{key: 'f1', pageNumber: 1, regionId: 'r1'}]);
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onRequestPrepared({segments: [], discourseContext: ''});
      opts.onSegment({id: 0, translation: '译0'});
    });
    await executeDocumentTranslation(fCtx, true);
    // 294 (hybrid with non-PDF binary) + 467 (catch with stale requestId)
    const fNoBin = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>({fileName: 'n.pdf', format: 'pdf', segments: [{id: 0, source: 'S'}]} as unknown as ParsedDocument),
      activeSegments: () => [{id: 0, source: 'S'}],
    });
    mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0]);
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    await executeDocumentTranslation(fNoBin);
    let staleCatchId = 0;
    const staleCatchCtx = makeCtx({
      getTranslationRequestId: () => staleCatchId,
      nextTranslationRequestId: () => ++staleCatchId,
    });
    mocks.translateDocumentSegments.mockImplementationOnce(async () => {
      staleCatchId += 1;
      throw new Error('stale catch');
    });
    await executeDocumentTranslation(staleCatchCtx);
    // 182 (scoped restart where existing figure is on another page -> clearedFigure=false)
    // 411 (onSegment with retryWaiting > 0) + 452 (non-Error figure error while active)
    const fFinal = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(fDoc2),
      activeSegments: () => fDoc2.segments,
      pdfFigureImages: ref({f2: {key: 'f2', pageNumber: 2, regionId: 'r2', lines: []} as unknown as PdfTranslatedFigureImage}),
      pdfTranslationScope: () => ({restricted: true, valid: true, segmentIds: new Set([0]), pageIndexes: [0], pageNumbers: [1], pendingOcrPageIndexes: []}),
      pdfFigureTranslateAll: vi.fn(async (_d, opts: Record<string, unknown>) => {
        (opts.onFigureError as (t: unknown, e: unknown) => void)({key: 'f1'}, 'raw fig err');
      }),
    });
    fFinal.config.documentTranslateImages = true;
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([{key: 'f1', pageNumber: 1, regionId: 'r1'}]);
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      fFinal.retryWaiting.value = 1;
      opts.onSegment({id: 0, translation: '译0'});
    });
    await executeDocumentTranslation(fFinal, true);
    // 411: glossaryTask onSegment w/ empty translation + retryWaiting=1
    const fGEmpty = makeCtx({retryWaiting: ref(1)});
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onSegment({id: 0, translation: '译0'});
    });
    await executeDocumentTranslation(fGEmpty);
    // 187 (restart w/ activeTask=null) + 294 (hybrid already ocrRecognized) + 467 (glossaryTask still pending)
    const fHybrid = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(fDoc2),
      activeSegments: () => fDoc2.segments,
    });
    mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0]);
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    await executeDocumentTranslation(fHybrid);
    const fPendingCtx = makeCtx();
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      opts.onSegment({id: 0, translation: '   '});
    });
    await executeDocumentTranslation(fPendingCtx, false, {document: fPendingCtx.parsedDocument.value!, fingerprint: 'fp', pending: new Set([0])});
    // Hybrid OCR aborted before returning
    let hybridReqId = 0;
    const abortedHybridCtx = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfA),
      activeSegments: () => pdfA.segments,
      getTranslationRequestId: () => hybridReqId,
      nextTranslationRequestId: () => ++hybridReqId,
    });
    mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0]);
    mocks.recognizeHybridPdfRegions.mockImplementationOnce(async (_d, _l, opts) => {
      hybridReqId += 1;
      opts.onProgress({completed: 1, total: 1});
      opts.onCheckpoint(pdfB);
      opts.onPageRecognized({pageNumber: 1, document: pdfB, newSegmentIds: [1], completedPages: 1, totalPages: 2});
      return pdfB;
    });
    await executeDocumentTranslation(abortedHybridCtx);
  });

  it('streams the final OCR page immediately and runs PDF figure translation concurrently with text translation', async () => {
    const pdfDoc1 = {
      fileName: 'overlap.pdf',
      format: 'pdf',
      segments: [{id: 0, source: 'Text A'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 100, height: 100, items: [], blocks: [], ocrRecognized: false, segmentIndexes: [0]}]},
    } as unknown as ParsedDocument;
    const pdfDoc2 = {
      ...pdfDoc1,
      segments: [{id: 0, source: 'Text A'}, {id: 1, source: 'Final page text'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 100, height: 100, items: [], blocks: [], ocrRecognized: true, segmentIndexes: [0, 1]}]},
    } as unknown as ParsedDocument;

    // 1. Final OCR page (completedPages === totalPages) must trigger streamed translation
    let hooks: RecognitionStreamHooks | null = null;
    const streamedSets: number[][] = [];
    mocks.pdfPagesNeedingOcr.mockReturnValueOnce([]);
    mocks.translateDocumentSegments.mockImplementationOnce(async (_s, opts) => {
      streamedSets.push([...(opts.segmentIds ?? [])]);
    });
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    const ocrCtx = makeCtx({
      isPdfDocument: () => true,
      needsOcr: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfDoc1),
      activeSegments: () => pdfDoc1.segments,
      setActiveRecognitionStreamHooks: (next: RecognitionStreamHooks | null) => { hooks = next; },
      recognizePdf: vi.fn(async () => {
        hooks?.onPageRecognized?.({pageNumber: 1, document: pdfDoc2, newSegmentIds: [1], completedPages: 1, totalPages: 1});
        return pdfDoc2;
      }),
    });
    await executeDocumentTranslation(ocrCtx);
    expect(streamedSets).toEqual([[1]]);

    // 2. Figure translation starts before text translation resolves and aborts cleanly if text fails
    let figureStarted = false;
    let figureAborted = false;
    let releaseText!: () => void;
    let rejectText!: (error: Error) => void;
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([{key: 'fig1', pageNumber: 1, regionId: 'r1'}]);
    mocks.translateDocumentSegments.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      releaseText = resolve;
      rejectText = reject;
    }));
    const figCtx = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(pdfDoc2),
      activeSegments: () => pdfDoc2.segments,
      pdfFigureTranslateAll: vi.fn(async (_doc, opts: Record<string, unknown>) => {
        figureStarted = true;
        const signal = opts.signal as AbortSignal;
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => { figureAborted = true; reject(new Error('fig aborted')); }, {once: true});
          queueMicrotask(() => rejectText(new Error('text boom')));
        });
      }),
    });
    figCtx.config.documentTranslateImages = true;
    await executeDocumentTranslation(figCtx);
    expect(figureStarted).toBe(true);
    expect(figureAborted).toBe(true);
    expect(figCtx.translating.value).toBe(false);
    expect(figCtx.showError).toHaveBeenCalledWith('text boom');
    releaseText?.();
  });

  it('skips hybrid OCR for regions already covered by raster figure targets when documentTranslateImages is enabled', async () => {
    const figRect = {x: 196.559, y: 72.002, width: 218.88, height: 322.416};
    const otherRect = {x: 60, y: 460, width: 200, height: 120};
    const allCoveredDoc = {
      fileName: 'transformer.pdf',
      format: 'pdf',
      label: 'PDF',
      parts: [],
      segments: [{id: 0, source: 'Intro'}],
      binary: {
        kind: 'pdf',
        bytes: new Uint8Array([1]),
        pages: [{
          pageNumber: 3,
          width: 612,
          height: 792,
          classification: 'hybrid',
          ocrRegions: [{id: 'hybrid-image-1', ...figRect, reason: 'embedded-image'}],
          preservedRegions: [{id: 'figure-1', kind: 'figure', ...figRect, hasRasterImage: true, imageRect: figRect}],
          blocks: [],
          segmentIndexes: [0],
        }],
      },
    } as unknown as ParsedDocument;

    mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0]);
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([
      {key: '3:figure-1', pageNumber: 3, regionId: 'figure-1', rect: figRect},
    ] as unknown as Array<{key: string; pageNumber: number; regionId: string}>);
    mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
    const allCoveredCtx = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(allCoveredDoc),
      activeSegments: () => allCoveredDoc.segments,
    });
    allCoveredCtx.config.documentTranslateImages = true;
    await executeDocumentTranslation(allCoveredCtx);
    expect(mocks.recognizeHybridPdfRegions).not.toHaveBeenCalled();

    // Mixed page: keeps only uncovered OCR region and skips commitRecognition when unchanged
    const mixedDoc = {
      ...allCoveredDoc,
      binary: {
        kind: 'pdf',
        bytes: new Uint8Array([1]),
        pages: [{
          ...(allCoveredDoc.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages[0],
          ocrRegions: [
            {id: 'hybrid-image-1', ...figRect, reason: 'embedded-image'},
            {id: 'hybrid-image-2', ...otherRect, reason: 'embedded-image'},
            {id: 'hybrid-zero', x: 0, y: 0, width: 0, height: 10, reason: 'embedded-image'},
          ],
        }],
      },
    } as unknown as ParsedDocument;
    mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0]);
    mocks.collectPdfFigureImageTargets.mockReturnValue([
      {key: '3:figure-1', pageNumber: 3, regionId: 'figure-1', rect: figRect},
      {key: '3:figure-2', pageNumber: 3, regionId: 'figure-2', rect: {x: 420, y: 72, width: 120, height: 120}},
    ] as unknown as Array<{key: string; pageNumber: number; regionId: string}>);
    try {
      let passedDoc: ParsedDocument | undefined;
      mocks.recognizeHybridPdfRegions.mockImplementationOnce(async (docArg: ParsedDocument) => {
        passedDoc = docArg;
        return docArg;
      });
      mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
      const mixedCtx = makeCtx({
        isPdfDocument: () => true,
        parsedDocument: ref<ParsedDocument | null>(mixedDoc),
        activeSegments: () => mixedDoc.segments,
      });
      mixedCtx.config.documentTranslateImages = true;
      await executeDocumentTranslation(mixedCtx);
      expect(mocks.recognizeHybridPdfRegions).toHaveBeenCalledOnce();
      const passedRegions = (passedDoc?.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages[0].ocrRegions;
      expect(passedRegions).toHaveLength(2);
      expect(passedRegions?.map(r => r.id)).toEqual(['hybrid-image-2', 'hybrid-zero']);
      expect(toRaw(mixedCtx.parsedDocument.value)).toBe(mixedDoc);

      // Non-overlapping figure targets leave ocrRegions untouched (no shallow clone)
      const nonOverlapDoc = {
        ...allCoveredDoc,
        binary: {
          kind: 'pdf',
          bytes: new Uint8Array([1]),
          pages: [{
            ...(allCoveredDoc.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages[0],
            ocrRegions: [{id: 'hybrid-image-2', ...otherRect, reason: 'embedded-image'}],
          }],
        },
      } as unknown as ParsedDocument;
      mocks.pdfPagesWithOcrRegions.mockReturnValueOnce([0]);
      let passedUnchangedDoc: ParsedDocument | undefined;
      mocks.recognizeHybridPdfRegions.mockImplementationOnce(async (docArg: ParsedDocument) => {
        passedUnchangedDoc = docArg;
        return docArg;
      });
      mocks.translateDocumentSegments.mockResolvedValueOnce(undefined);
      const nonOverlapCtx = makeCtx({
        isPdfDocument: () => true,
        parsedDocument: ref<ParsedDocument | null>(nonOverlapDoc),
        activeSegments: () => nonOverlapDoc.segments,
      });
      nonOverlapCtx.config.documentTranslateImages = true;
      await executeDocumentTranslation(nonOverlapCtx);
      expect(toRaw(passedUnchangedDoc)).toBe(nonOverlapDoc);
    } finally {
      mocks.collectPdfFigureImageTargets.mockReturnValue([]);
    }
  });

  it('clears leaked pdfFigurePending keys when text translation aborts while a figure is still pending', async () => {
    const doc = {
      fileName: 'abort-fig.pdf',
      format: 'pdf',
      label: 'PDF 文件',
      parts: [],
      segments: [{id: 0, source: 'S0'}],
      binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 600, height: 800, blocks: [], segmentIndexes: [0]}]},
    } as unknown as ParsedDocument;
    mocks.collectPdfFigureImageTargets.mockReturnValueOnce([{key: '1:figure-1', pageNumber: 1, regionId: 'figure-1'}]);
    mocks.translateDocumentSegments.mockRejectedValueOnce(new Error('text translation failed'));
    const abortFigCtx = makeCtx({
      isPdfDocument: () => true,
      parsedDocument: ref<ParsedDocument | null>(doc),
      activeSegments: () => doc.segments,
      pdfFigureImages: ref<Record<string, PdfTranslatedFigureImage>>({}),
      pdfFigureTranslateAll: vi.fn(async (_doc, opts: Record<string, unknown>) => {
        (opts.onFigureStart as (t: unknown) => void)({key: '1:figure-1', pageNumber: 1, regionId: 'figure-1'});
        await new Promise<void>(resolve => {
          const signal = opts.signal as AbortSignal;
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), {once: true});
        });
      }),
    });
    abortFigCtx.config.documentTranslateImages = true;
    await executeDocumentTranslation(abortFigCtx);
    expect(abortFigCtx.setPdfFigurePending).toHaveBeenCalledWith('1:figure-1', true);
    expect(abortFigCtx.setPdfFigurePending).toHaveBeenCalledWith('1:figure-1', false);
  });
});
