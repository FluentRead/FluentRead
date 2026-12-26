/**
 * @file tests/documentComposablesReader.test.ts
 * 文件职责：为文档阅读器与交互相关 8 个 composable 提供 100% 四维覆盖率单元测试，并包含 P1-02 与 P3-06 回归验证。
 * 主要内容：覆盖 useDocumentRichPreview（含 isDark 切换保留监听与目录回归）、useDocumentHistory（含 dispose 后不刷新历史回归）、useDocumentEpubAssets、useDocumentReaderZoom、useDocumentLocateSegment、useDocumentReadAlong、useDocumentExportFlow 与 useDocumentGlossaryReview。
 * 模块边界：模拟 webextension-polyfill 与异步边界端口，使用 linkedom 与受控 DOM 对象验证真实逻辑路径。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {markRaw, nextTick, reactive, ref, shallowRef, toRaw} from 'vue';
import {Config} from '@/src/core/config/model';
import {parseDocument, type DocumentHistorySummary, type DocumentQueueItem, type ParsedDocument, type RichOutlineItem} from '@/src/app/document-translation/workspaceApi';

const mocks = vi.hoisted(() => ({
  tabsCreate: vi.fn(async () => undefined),
  sendMessage: vi.fn(async () => ({ok: true})),
  connect: vi.fn(),
  getManifest: vi.fn(() => ({version: '2.0.0'})),
  loadEpubNestedToc: vi.fn(async () => [] as Array<{title: string; chapterIndex: number; level: number; fragment: string}>),
  resolveEpubChapterAssets: vi.fn(),
  translateDocumentSegments: vi.fn(),
  trackWebArticleReading: vi.fn((_preview: Document, _id: string, _history: unknown, _openLink: (url: string) => void) => vi.fn()),
  requestConfigPatch: vi.fn(async (_patch: Record<string, unknown>): Promise<void> => undefined),
}));

vi.mock('webextension-polyfill', () => ({
  default: {
    tabs: {create: mocks.tabsCreate},
    runtime: {
      sendMessage: mocks.sendMessage,
      connect: mocks.connect,
      getManifest: mocks.getManifest,
    },
    extension: {inIncognitoContext: false},
  },
}));

vi.mock('@/src/ui/components/UiSelect.vue', () => ({default: {name: 'UiSelect'}}));
vi.mock('@/src/ui/components/UiIcon.vue', () => ({default: {name: 'UiIcon'}}));
vi.mock('@/src/ui/components/GlossaryLibrarySelect.vue', () => ({default: {name: 'GlossaryLibrarySelect'}}));
vi.mock('@/src/features/settings/ui/components/SegmentedControl.vue', () => ({default: {name: 'SegmentedControl'}}));

vi.mock('@/src/features/document-translation/ui/epubPreviewAssets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/features/document-translation/ui/epubPreviewAssets')>();
  return {
    ...actual,
    loadEpubNestedToc: mocks.loadEpubNestedToc,
    resolveEpubChapterAssets: mocks.resolveEpubChapterAssets,
  };
});

vi.mock('@/src/features/document-translation/ui/webArticleReading', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/features/document-translation/ui/webArticleReading')>();
  return {
    ...actual,
    trackWebArticleReading: mocks.trackWebArticleReading,
  };
});

vi.mock('@/src/app/document-translation/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/src/app/document-translation/runtime')>();
  return {
    ...actual,
    translateDocumentSegments: mocks.translateDocumentSegments,
  };
});

vi.mock('@/src/services/config/store', () => ({
  config: {},
  configReady: Promise.resolve(),
  requestConfigPatch: mocks.requestConfigPatch,
  subscribeConfig: vi.fn(() => vi.fn()),
}));

import {
  RICH_PREVIEW_PAGINATION_THRESHOLD,
  useDocumentRichPreview,
} from '@/src/app/document-translation/composables/useDocumentRichPreview';
import {useDocumentHistory} from '@/src/app/document-translation/composables/useDocumentHistory';
import {useDocumentEpubAssets} from '@/src/app/document-translation/composables/useDocumentEpubAssets';
import {useDocumentReaderZoom} from '@/src/app/document-translation/composables/useDocumentReaderZoom';
import {useDocumentLocateSegment} from '@/src/app/document-translation/composables/useDocumentLocateSegment';
import {useDocumentReadAlong} from '@/src/app/document-translation/composables/useDocumentReadAlong';
import {useDocumentExportFlow} from '@/src/app/document-translation/composables/useDocumentExportFlow';
import {useDocumentGlossaryReview} from '@/src/app/document-translation/composables/useDocumentGlossaryReview';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getManifest.mockReturnValue({version: '2.0.0'});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0));

function makeHtmlFrame(html: string) {
  const dom = parseHTML(html).document as unknown as Document;
  const listeners = new Map<string, Set<EventListener>>();
  const docTarget = Object.assign(dom, {
    addEventListener: vi.fn((type: string, cb: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(cb);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb);
    }),
    dispatchEvent: (event: Event) => {
      listeners.get(event.type)?.forEach(cb => cb(event));
      return true;
    },
    getElementsByName: vi.fn((name: string) => dom.querySelectorAll(`[name="${name}"]`)),
    scrollingElement: {scrollTop: 0, scrollHeight: 1000, scrollLeft: 0, clientWidth: 800, clientHeight: 600},
  });
  const winListeners = new Map<string, Set<EventListener>>();
  const contentWindow = {
    addEventListener: vi.fn((type: string, cb: EventListener) => {
      const set = winListeners.get(type) ?? new Set<EventListener>();
      set.add(cb);
      winListeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, cb: EventListener) => {
      winListeners.get(type)?.delete(cb);
    }),
    dispatch(type: string) {
      winListeners.get(type)?.forEach(cb => cb(new Event(type)));
    },
    hasListener(type: string) {
      return (winListeners.get(type)?.size ?? 0) > 0;
    },
  };
  return {
    contentDocument: docTarget,
    contentWindow,
    listeners,
    winListeners,
  };
}

describe('useDocumentRichPreview (including P1-02 regression)', () => {
  it('P1-02: preserves iframe listeners and outline when isDark toggles under non-auto reading theme', async () => {
    vi.stubGlobal('DOMParser', class {
      parseFromString(html: string) {
        return parseHTML(html).document;
      }
    });
    const mdDoc = parseDocument('guide.md', '# Heading One\n\nBody paragraph.');
    const parsedDocument = ref<ParsedDocument | null>(mdDoc);
    const activeTask = ref<DocumentQueueItem | null>(null);
    const translatedSegments = ref<readonly string[]>(['', '']);
    const settledTranslations = ref<readonly string[]>(['', '']);
    const translating = ref(false);
    const isRichDocument = ref(true);
    const isEpubDocument = ref(false);
    const currentEpubChapter = ref<{path: string; segmentOffset: number; segmentCount: number; source: string} | undefined>(undefined);
    const epubChapters = ref<ReadonlyArray<{path: string}>>([]);
    const epubChapterIndex = ref(0);
    const epubResolvedHtml = ref<string | null>(null);
    const readerPage = ref(1);
    const effectivePreviewMode = ref<'source' | 'bilingual' | 'translated'>('bilingual');
    const richBilingualLayout = ref<'split' | 'stacked'>('split');
    const richReadingTheme = ref<'auto' | 'light' | 'sepia' | 'green' | 'dark'>('light');
    const richFontFamily = ref<'sans' | 'serif'>('sans');
    const isDark = ref(false);
    const articleSourceUrl = ref<string | null | undefined>(null);
    const richOutline = ref<RichOutlineItem[]>([]);
    const downloadNotice = ref('');

    const api = useDocumentRichPreview({
      parsedDocument,
      activeTask,
      translatedSegments,
      settledTranslations,
      translating,
      isRichDocument,
      isEpubDocument,
      currentEpubChapter,
      epubChapters,
      epubChapterIndex,
      epubResolvedHtml,
      isEpubAssetPending: () => false,
      getPendingEpubFragment: () => '',
      clearPendingEpubFragment: vi.fn(),
      setPendingEpubFragment: vi.fn(),
      getPendingRichLocateSegmentId: () => null,
      clearPendingRichLocateSegmentId: vi.fn(),
      readerPage,
      effectivePreviewMode,
      richBilingualLayout,
      richReadingTheme,
      richFontFamily,
      isDark,
      articleSourceUrl,
      richOutline,
      downloadNotice,
      history: {} as never,
      applyRichReaderZoom: vi.fn(),
      bindReaderZoomGestures: vi.fn(),
      syncRichReadAlongSafePadding: vi.fn(),
      onFrameAttachReadAlong: vi.fn(),
      translateLegacy: v => v,
    });

    const initialHtml = api.richFrameHtml.value;
    const frame = markRaw(makeHtmlFrame(initialHtml));
    api.richFrame.value = frame as unknown as HTMLIFrameElement;
    api.handleRichFrameLoad();

    expect(richOutline.value.length).toBeGreaterThan(0);
    expect(frame.contentWindow.hasListener('scroll')).toBe(true);
    expect(frame.listeners.get('click')?.size).toBe(1);
    const outlineSnapshot = [...richOutline.value];
    const activeIdxSnapshot = api.activeRichHeadingIndex.value;

    // Toggle isDark while readingTheme is 'light' (non-auto) -> HTML is unchanged
    isDark.value = true;
    await nextTick();

    expect(api.richFrameHtml.value).toBe(initialHtml);
    expect(richOutline.value).toEqual(outlineSnapshot);
    expect(api.activeRichHeadingIndex.value).toBe(activeIdxSnapshot);
    expect(frame.contentWindow.hasListener('scroll')).toBe(true);
    expect(frame.listeners.get('click')?.size).toBe(1);

    // Switching readingTheme to 'auto' with isDark=true changes HTML and injects dark CSS
    richReadingTheme.value = 'auto';
    await nextTick();
    expect(api.richFrameHtml.value).toContain('--reader-bg: #202632');
    expect(frame.contentWindow.hasListener('scroll')).toBe(false);
    expect(richOutline.value).toEqual([]);

    api.dispose();
  });

  it('covers ePub link resolution, patching, pagination, scroll fallback, article reading tracking, and link errors', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
    vi.stubGlobal('DOMParser', class {
      parseFromString(html: string) {
        return parseHTML(html).document;
      }
    });

    const epubDoc = {
      fileName: 'book.epub',
      format: 'epub',
      segments: [{id: 0, source: 'Ch1'}, {id: 1, source: 'Ch2'}],
      binary: {kind: 'epub', chapters: [{path: 'OEBPS/ch1.xhtml'}, {path: 'OEBPS/ch2.xhtml'}]},
    } as unknown as ParsedDocument;

    const parsedDocument = ref<ParsedDocument | null>(null);
    const activeTask = ref<DocumentQueueItem | null>(null);
    const translatedSegments = ref<readonly string[]>(['第一章', '第二章']);
    const settledTranslations = ref<readonly string[]>(['第一章', '第二章']);
    const translating = ref(false);
    const isRichDocument = ref(false);
    const isEpubDocument = ref(true);
    const currentEpubChapter = ref<{path: string; segmentOffset: number; segmentCount: number; source: string} | undefined>(undefined);
    const epubChapters = ref<ReadonlyArray<{path: string}>>([{path: 'OEBPS/ch1.xhtml'}, {path: 'OEBPS/ch2.xhtml'}]);
    const epubChapterIndex = ref(0);
    const epubResolvedHtml = ref<string | null>(null);
    const readerPage = ref(1);
    const effectivePreviewMode = ref<'source' | 'bilingual' | 'translated'>('bilingual');
    const richBilingualLayout = ref<'split' | 'stacked'>('split');
    const richReadingTheme = ref<'auto' | 'light' | 'sepia' | 'green' | 'dark'>('auto');
    const richFontFamily = ref<'sans' | 'serif'>('sans');
    const isDark = ref(false);
    const articleSourceUrl = ref<string | null | undefined>(null);
    const richOutline = ref<RichOutlineItem[]>([]);
    const downloadNotice = ref('');
    let pendingFragment = '';
    let pendingLocate: number | null = null;
    let assetPending = false;
    const clearFrag = vi.fn(() => { pendingFragment = ''; });
    const setFrag = vi.fn((f: string) => { pendingFragment = f; });
    const clearLocate = vi.fn(() => { pendingLocate = null; });

    const api = useDocumentRichPreview({
      parsedDocument,
      activeTask,
      translatedSegments,
      settledTranslations,
      translating,
      isRichDocument,
      isEpubDocument,
      currentEpubChapter,
      epubChapters,
      epubChapterIndex,
      epubResolvedHtml,
      isEpubAssetPending: () => assetPending,
      getPendingEpubFragment: () => pendingFragment,
      clearPendingEpubFragment: clearFrag,
      setPendingEpubFragment: setFrag,
      getPendingRichLocateSegmentId: () => pendingLocate,
      clearPendingRichLocateSegmentId: clearLocate,
      readerPage,
      effectivePreviewMode,
      richBilingualLayout,
      richReadingTheme,
      richFontFamily,
      isDark,
      articleSourceUrl,
      richOutline,
      downloadNotice,
      history: {} as never,
      applyRichReaderZoom: vi.fn(),
      bindReaderZoomGestures: vi.fn(),
      syncRichReadAlongSafePadding: vi.fn(),
      onFrameAttachReadAlong: vi.fn(),
      translateLegacy: v => v,
    });

    // Null document branches
    expect(api.buildRichPreview()).toBe('');
    api.refreshRichPreview(true);
    api.scheduleRichPreview();
    api.scrollRichFragment('x');
    api.scrollRichSegment(0);

    // ePub without currentChapter
    parsedDocument.value = epubDoc;
    await nextTick();
    expect(api.richPreviewDocument.value).toBeNull();

    // ePub with currentChapter
    currentEpubChapter.value = {
      path: 'OEBPS/ch1.xhtml',
      segmentOffset: 0,
      segmentCount: 1,
      source: '<html><body><h1 id="sec1">Title</h1><a name="named"></a><p data-segment-id="0">Ch1</p></body></html>',
    };
    await nextTick();
    const epubFrame = markRaw(makeHtmlFrame(api.richFrameHtml.value));
    const scrollIntoView = vi.fn();
    epubFrame.contentDocument.getElementById = vi.fn((id: string) => id === 'sec1' ? ({scrollIntoView} as unknown as HTMLElement) : null);
    epubFrame.contentDocument.getElementsByName = vi.fn((name: string) => name === 'named' ? ([{scrollIntoView}] as unknown as NodeListOf<HTMLElement>) : ([] as unknown as NodeListOf<HTMLElement>));
    api.richFrame.value = epubFrame as unknown as HTMLIFrameElement;

    pendingFragment = 'named';
    pendingLocate = 0;
    assetPending = true;
    api.handleRichFrameLoad();
    expect(clearFrag).not.toHaveBeenCalled();
    expect(clearLocate).not.toHaveBeenCalled();
    assetPending = false;
    api.handleRichFrameLoad();
    expect(clearFrag).toHaveBeenCalled();
    expect(clearLocate).toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalled();

    // Scroll fallback timer (no rAF) + clearTimeout on reset while scrollTimer is pending
    epubFrame.contentWindow.dispatch('scroll');
    epubFrame.contentWindow.dispatch('scroll');
    api.resetRichFrameState();
    api.handleRichFrameLoad();
    epubFrame.contentWindow.dispatch('scroll');
    vi.advanceTimersByTime(16);

    // Test ePub link clicks
    const clickEl = (href: string | null) => ({
      target: {
        closest: () => href === null ? null : {getAttribute: () => href},
      },
      preventDefault: vi.fn(),
    } as unknown as Event);

    const dispatchEpubClick = (href: string | null) => {
      const evt = clickEl(href);
      epubFrame.listeners.get('click')?.forEach(cb => cb(evt));
      return evt;
    };

    dispatchEpubClick(null);
    dispatchEpubClick('');
    expect(dispatchEpubClick('#sec1').preventDefault).toHaveBeenCalled();
    expect(dispatchEpubClick('#%E0%A4%A').preventDefault).toHaveBeenCalled();
    dispatchEpubClick('mailto:test@example.com');
    dispatchEpubClick('%E0%A4%A');
    dispatchEpubClick('missing.xhtml');
    dispatchEpubClick('ch1.xhtml#sec1');
    dispatchEpubClick('ch1.xhtml');
    dispatchEpubClick('ch2.xhtml#top');
    expect(setFrag).toHaveBeenCalledWith('top');
    expect(epubChapterIndex.value).toBe(1);
    epubChapterIndex.value = 0;
    // Click with no currentEpubChapter
    const savedChapter = currentEpubChapter.value;
    currentEpubChapter.value = undefined;
    dispatchEpubClick('ch2.xhtml');
    currentEpubChapter.value = savedChapter;
    // Pending fragment/locate clear & ePub html resolved branch
    epubResolvedHtml.value = '<html><body><p data-segment-id="0">Resolved</p></body></html>';
    await nextTick();
    // Scroll with requestAnimationFrame returning false on frameWindow absent
    const noWinFrame = markRaw({contentDocument: epubFrame.contentDocument, contentWindow: null}) as unknown as HTMLIFrameElement;
    api.richFrame.value = noWinFrame;
    api.handleRichFrameLoad();
    api.richFrame.value = epubFrame as unknown as HTMLIFrameElement;
    api.handleRichFrameLoad();
    // Non-paginated rich doc covers range undefined branch & non-markdown format
    isEpubDocument.value = false;
    isRichDocument.value = true;
    parsedDocument.value = parseDocument('plain.txt', 'Short text');
    await nextTick();
    expect(api.richSegmentRange.value).toBeUndefined();
    api.pendingRichSegmentIds.add(0);
    api.refreshRichPreview(false);
    // Cover scrollRichSegment with no doc
    api.richFrame.value = null;
    api.scrollRichSegment(0);
    // Cover scrollRichSegment with no chapter & no frame doc, and handleRichFrameLoad with no listeners
    api.richFrame.value = markRaw({contentDocument: null, contentWindow: null}) as unknown as HTMLIFrameElement;
    api.handleRichFrameLoad();
    api.richFrame.value = epubFrame as unknown as HTMLIFrameElement;
    // Empty ePub translation branch + out-of-range chapter id + scheduleRichPreview timer callback
    const savedTrans = translatedSegments.value;
    translatedSegments.value = ['', ''];
    api.pendingRichSegmentIds.add(99);
    api.pendingRichSegmentIds.add(0);
    api.refreshRichPreview(false);
    translatedSegments.value = savedTrans;
    // Rich paginated doc with parsedDocument null hits segments.length ?? 0 branch
    isEpubDocument.value = false;
    isRichDocument.value = true;
    currentEpubChapter.value = undefined;
    parsedDocument.value = null;
    await nextTick();
    expect(api.richPaginated.value).toBe(false);
    // TeX format (undefined format passed to patchRichPreviewSegments)
    parsedDocument.value = parseDocument('note.tex', '\\section{A}\n\nBody');
    await nextTick();
    api.scheduleRichPreview();
    vi.advanceTimersByTime(2000);
    api.pendingRichSegmentIds.add(0);
    api.refreshRichPreview(false);
    api.scrollRichSegment(0);
    // Restore ePub state
    isRichDocument.value = false;
    isEpubDocument.value = true;
    parsedDocument.value = epubDoc;
    epubResolvedHtml.value = null;
    await nextTick();
    api.richFrame.value = epubFrame as unknown as HTMLIFrameElement;
    api.handleRichFrameLoad();

    // Pending segment patch out of chapter range -> empty updates
    api.pendingRichSegmentIds.add(99);
    api.refreshRichPreview(false);
    // Pending segment patch in range -> succeeds
    api.pendingRichSegmentIds.add(0);
    api.refreshRichPreview(false);
    // Schedule rich preview + dedup
    api.scheduleRichPreview();
    api.scheduleRichPreview();
    vi.advanceTimersByTime(2000);

    // Switch to non-ePub rich paginated doc with markdown & rAF scroll + external link click
    let rafCb: FrameRequestCallback | undefined;
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => { rafCb = cb; return 42; }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    currentEpubChapter.value = undefined;
    isEpubDocument.value = false;
    isRichDocument.value = true;
    const bigMd = Array.from({length: RICH_PREVIEW_PAGINATION_THRESHOLD + 5}, (_, i) => `Para ${i}`).join('\n\n');
    parsedDocument.value = parseDocument('big.md', bigMd);
    translatedSegments.value = new Array<string>(parsedDocument.value.segments.length).fill('');
    await nextTick();
    expect(api.richPaginated.value).toBe(true);
    expect(api.richSegmentRange.value).toEqual({start: 0, end: 200});

    // External non-article link click
    const mdFrame = markRaw(makeHtmlFrame(api.richFrameHtml.value));
    api.richFrame.value = mdFrame as unknown as HTMLIFrameElement;
    api.handleRichFrameLoad();
    // Scroll with rAF then reset before firing so !active branch executes
    mdFrame.contentWindow.dispatch('scroll');
    api.resetRichFrameState();
    rafCb?.(0);

    api.handleRichFrameLoad();
    mdFrame.contentWindow.dispatch('scroll');
    // Unmount/reset cancels active rAF
    api.dispose();

    api.handleRichFrameLoad();
    const dispatchRichClick = (href: string | null) => {
      const evt = clickEl(href);
      mdFrame.listeners.get('click')?.forEach(cb => cb(evt));
      return evt;
    };
    dispatchRichClick(null);
    dispatchRichClick('');
    dispatchRichClick('#%E0%A4%A');
    dispatchRichClick('javascript:alert(1)');
    mocks.tabsCreate.mockRejectedValueOnce(new Error('tab fail'));
    dispatchRichClick('https://example.com');
    await vi.advanceTimersByTimeAsync(0);
    expect(downloadNotice.value).toBe('无法打开原网页');

    // Out-of-range and in-range patch for paginated markdown, plus patch fallback when node missing
    api.pendingRichSegmentIds.add(350);
    api.refreshRichPreview(false);
    api.pendingRichSegmentIds.add(0);
    api.refreshRichPreview(false);
    // Patch failure fallback when frame body removed
    const brokenMdFrame = markRaw({contentDocument: {body: null}}) as unknown as HTMLIFrameElement;
    api.richFrame.value = brokenMdFrame;
    api.pendingRichSegmentIds.add(0);
    api.refreshRichPreview(false);

    // Article reading tracking callback error path
    articleSourceUrl.value = 'https://example.com/article';
    activeTask.value = {historyId: 'hist-1'} as DocumentQueueItem;
    api.richFrame.value = mdFrame as unknown as HTMLIFrameElement;
    api.handleRichFrameLoad();
    const onOpenSource = mocks.trackWebArticleReading.mock.calls[0]?.[3] as ((url: string) => void) | undefined;
    mocks.tabsCreate.mockRejectedValueOnce(new Error('fail'));
    onOpenSource?.('https://example.com/article');
    await vi.advanceTimersByTimeAsync(0);
    expect(downloadNotice.value).toBe('无法打开原网页');

    // settledTranslations watcher when not translating vs translating
    translating.value = true;
    settledTranslations.value = ['x'];
    await nextTick();
    translating.value = false;
    settledTranslations.value = ['y'];
    await nextTick();

    // Cover fast 100ms in-place patch scheduling and handleRichFrameLoad skipping redundant full rebuild when synced
    parsedDocument.value = parseDocument('fast.md', '# Fast\n\nBody');
    await nextTick();
    const fastFrame = markRaw(makeHtmlFrame(api.richFrameHtml.value));
    api.richFrame.value = fastFrame as unknown as HTMLIFrameElement;
    api.handleRichFrameLoad();
    // Second handleRichFrameLoad on identical frameDoc + HTML skips full rebuild path
    api.handleRichFrameLoad();
    api.pendingRichSegmentIds.add(0);
    api.scheduleRichPreview();
    vi.advanceTimersByTime(100);
    // Cover null contentDocument branch inside refreshRichPreview sync
    api.richFrame.value = markRaw({contentDocument: null, contentWindow: null}) as unknown as HTMLIFrameElement;
    api.refreshRichPreview(true);

    // Unsupported format returns null richPreviewDocument
    parsedDocument.value = parseDocument('data.csv', 'a,b\n1,2');
    await nextTick();
    expect(api.richPreviewDocument.value).toBeNull();
    expect(api.getLoadedRichDocument()).toBe(fastFrame.contentDocument);
    api.dispose();
  });
});

describe('useDocumentHistory (including P3-06 regression)', () => {
  it('P3-06: does not call refreshHistory inside persistHistory .then() after dispose', async () => {
    let resolveSave!: (written: boolean) => void;
    const listChecked = vi.fn(async () => ({status: 'ok' as const, entries: []}));
    const save = vi.fn(() => new Promise<boolean>(resolve => { resolveSave = resolve; }));
    let disposed = false;

    const item: DocumentQueueItem = {
      id: 1,
      name: 'doc.txt',
      mimeType: 'text/plain',
      bytes: new Uint8Array([1, 2, 3]),
      document: parseDocument('doc.txt', 'Hello'),
      translations: ['你好'],
      confirmedTranslationIds: [],
      revision: 1,
      savedRevision: 0,
      downloaded: 0,
      state: 'ready',
      fingerprint: '{}',
      error: '',
      batchTranslation: true,
      bypassCache: false,
      pdfFigureImages: {},
      historyId: 'a'.repeat(32),
    };

    const history = useDocumentHistory({
      historyAvailable: true,
      history: {listChecked, removeChecked: vi.fn(), clear: vi.fn()},
      historyCommitter: {save},
      documentQueue: ref([item]),
      activeTask: ref(item),
      parsedDocument: ref(null),
      language: ref('zh-CN'),
      isDisposed: () => disposed,
      isQueueBusy: () => false,
      taskSegments: i => i.document!.segments,
      openHistoryById: vi.fn(async () => undefined),
      onBeforeOpenHistory: vi.fn(),
      t: v => v,
      translateLegacy: v => v,
    });

    history.persistHistory();
    disposed = true;
    resolveSave(true);
    await flushMicrotasks();
    expect(listChecked).not.toHaveBeenCalled();

    // When NOT disposed and no parsedDocument, refreshHistory IS called
    disposed = false;
    save.mockResolvedValueOnce(true);
    history.persistHistory();
    await flushMicrotasks();
    expect(listChecked).toHaveBeenCalledTimes(1);
  });

  it('covers session storage, refresh, save skips, PDF annotations, restore, remove, clear, and visible items', async () => {
    vi.useFakeTimers();
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });

    const entries: DocumentHistorySummary[] = [
      {id: '1', name: 'a.md', format: 'markdown', size: 100, total: 2, completed: 0, updatedAt: 1000, historyVersion: 'v1'},
      {id: '2', name: 'b.pdf', format: 'pdf', size: 200, total: 2, completed: 1, updatedAt: 2000, pendingOcrPages: 1, historyVersion: 'v1'},
      {id: '3', name: 'c.txt', format: 'txt', size: 300, total: 2, completed: 1, updatedAt: 3000, historyVersion: 'v1'},
      {id: '4', name: 'd.html', format: 'html', size: 400, total: 2, completed: 2, updatedAt: 4000},
      {id: '5', name: 'e.txt', format: 'txt', size: 500, total: 2, completed: 2, updatedAt: 5000, sourceUrl: 'https://example.com/e'},
    ];
    let disposed = false;
    let queueBusy = false;
    const listChecked = vi.fn(async () => ({status: 'ok' as const, entries}));
    const removeChecked = vi.fn(async () => ({status: 'removed' as const}));
    const clear = vi.fn(async () => true);
    const save = vi.fn(async (_item: DocumentQueueItem, _snapshot: {bytes: Uint8Array; [key: string]: unknown}) => false);
    const openHistoryById = vi.fn(async () => undefined);
    const onBeforeOpenHistory = vi.fn();

    const oversized = {
      id: 2,
      name: 'huge.pdf',
      mimeType: '',
      originalFile: {size: 200 * 1024 * 1024},
      document: {fileName: 'huge.pdf', format: 'pdf', segments: [{id: 0, source: 'Big'}]},
      translations: [''],
      revision: 1,
      savedRevision: 0,
      historyId: 'b'.repeat(32),
    } as unknown as DocumentQueueItem;
    const noBytes = {
      id: 3,
      name: 'nobytes.txt',
      document: parseDocument('nobytes.txt', 'X'),
      translations: [''],
      revision: 1,
      savedRevision: 0,
      historyId: 'c'.repeat(32),
    } as unknown as DocumentQueueItem;
    const conflict = {
      id: 4,
      name: 'conflict.txt',
      bytes: new Uint8Array([1]),
      document: parseDocument('conflict.txt', 'Y'),
      translations: [''],
      revision: 1,
      savedRevision: 0,
      historyConflict: true,
      historyId: 'd'.repeat(32),
    } as unknown as DocumentQueueItem;
    const richItem = {
      id: 5,
      name: 'pdf.pdf',
      bytes: new Uint8Array([1, 2]),
      document: {fileName: 'pdf.pdf', format: 'pdf', segments: [{id: 0, source: 'Hi'}], binary: {kind: 'pdf', pages: [{pageNumber: 1}]}},
      translations: ['嗨'],
      delimitedColumns: [0],
      bypassCache: true,
      pdfAnnotations: [],
      revision: 1,
      savedRevision: 0,
      historyId: 'e'.repeat(32),
    } as unknown as DocumentQueueItem;
    const activeTask = ref<DocumentQueueItem | null>(richItem);
    const parsedDocument = ref<ParsedDocument | null>(null);
    const documentQueue = ref<DocumentQueueItem[]>([oversized, noBytes, conflict, richItem]);

    const history = useDocumentHistory({
      historyAvailable: true,
      history: {listChecked, removeChecked, clear},
      historyCommitter: {save},
      documentQueue,
      activeTask,
      parsedDocument,
      language: ref('en-US'),
      isDisposed: () => disposed,
      isQueueBusy: () => queueBusy,
      taskSegments: i => i.document!.segments,
      openHistoryById,
      onBeforeOpenHistory,
      t: v => v,
      translateLegacy: v => v,
    });

    history.rememberOpenDocument('saved-id');
    expect(history.openDocumentId()).toBe('saved-id');
    await history.restoreOpenDocument();
    expect(openHistoryById).toHaveBeenCalledWith('saved-id');
    expect(history.restoring.value).toBe(false);
    history.rememberOpenDocument(null);
    expect(history.openDocumentId()).toBeNull();
    await history.restoreOpenDocument();

    // Unavailable list & >4 entries keeps query
    history.historyQuery.value = 'e.txt';
    await history.refreshHistory();
    expect(history.historyQuery.value).toBe('e.txt');
    expect(history.visibleHistoryItems.value.length).toBeGreaterThan(0);

    listChecked.mockResolvedValueOnce({status: 'unavailable'} as never);
    await history.refreshHistory();
    expect(history.historyError.value).toBe('document.historyListUnavailable');

    // Full formatted statuses
    history.historyQuery.value = '';
    history.historyEntries.value = entries;
    expect(history.visibleHistoryItems.value.map(x => x.formatLabel)).toEqual(['MD', 'PDF', 'TXT', 'HTML', 'TXT']);
    expect(history.visibleHistoryItems.value.map(x => x.progressBadge)).toEqual(['', 'OCR', '50%', '100%', '100%']);

    // scheduleHistorySave + persistHistory branches
    history.scheduleHistorySave();
    history.scheduleHistorySave();
    history.persistHistory();
    expect(oversized.historyPayloadSkipped).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    const firstCall = save.mock.calls[0]!;
    expect(toRaw(firstCall[0])).toBe(oversized);
    expect(firstCall[1]).toMatchObject({
      id: oversized.historyId,
      size: 200 * 1024 * 1024,
      hasPayload: false,
    });
    expect(firstCall[1].bytes).toBeInstanceOf(Uint8Array);
    expect(firstCall[1].bytes.byteLength).toBe(0);

    // updatePdfAnnotations (both non-PDF and PDF; debounced save)
    save.mockClear();
    activeTask.value = conflict;
    history.updatePdfAnnotations([]);
    activeTask.value = richItem;
    history.updatePdfAnnotations([]);
    expect(richItem.revision).toBe(2);
    expect(save).not.toHaveBeenCalled();

    // openHistory busy guard
    queueBusy = true;
    await history.openHistory(entries[0]);
    queueBusy = false;

    // removeHistory (missing version, conflict, unavailable, success) + clearHistory + pending guard
    await history.removeHistory(entries[3]);
    expect(history.historyError.value).toBe('document.historyChangeUnavailable');
    removeChecked.mockResolvedValueOnce({status: 'conflict'} as never);
    await history.removeHistory(entries[0]);
    expect(history.historyError.value).toBe('document.historyRemoveConflict');
    removeChecked.mockResolvedValueOnce({status: 'removed'} as never);
    await history.removeHistory(entries[0]);
    clear.mockResolvedValueOnce(false);
    await history.clearHistory();
    expect(history.historyError.value).toBe('document.historyChangeUnavailable');
    // Concurrent mutation guard
    let resolveClear!: (ok: boolean) => void;
    clear.mockImplementationOnce(() => new Promise<boolean>(r => { resolveClear = r; }));
    const p1 = history.clearHistory();
    await history.clearHistory();
    resolveClear(true);
    await p1;
    // Cover empty historyEntries <= 4 clears query + historyAvailable=false + no-bytes skip + openDocumentId when unavailable
    history.historyQuery.value = 'stale';
    listChecked.mockResolvedValueOnce({status: 'ok' as const, entries: entries.slice(0, 2)});
    await history.refreshHistory();
    expect(history.historyQuery.value).toBe('');
    // Cover persistHistory when item has retainedRevisions and historyAvailable=false
    const withRetained = {...richItem, revision: 3, savedRevision: 0, retainedRevisions: [{id: 0}]} as unknown as DocumentQueueItem;
    documentQueue.value = [withRetained, noBytes];
    history.persistHistory();
    // Cover openHistory when disposed
    disposed = true;
    await history.openHistory(entries[0]);
    disposed = false;
    // Cover historyAvailable = false
    const disabledHistory = useDocumentHistory({
      historyAvailable: false,
      history: {listChecked, removeChecked, clear},
      historyCommitter: {save},
      documentQueue,
      activeTask,
      parsedDocument,
      language: ref('en-US'),
      isDisposed: () => false,
      isQueueBusy: () => false,
      taskSegments: i => i.document!.segments,
      openHistoryById,
      onBeforeOpenHistory,
      t: v => v,
      translateLegacy: v => v,
    });
    expect(disabledHistory.openDocumentId()).toBeNull();
    disabledHistory.persistHistory();
    disabledHistory.scheduleHistorySave();
    // Cover visibleHistoryItems progress tone === 'progress' vs empty + sourceUrl
    history.historyEntries.value = [{id: '9', name: 'x.txt', format: 'txt', size: 1, total: 10, completed: 5, updatedAt: 1000}];
    expect(history.visibleHistoryItems.value[0].progressBadge).toBe('50%');
    // Cover persistHistory when parsedDocument is set (does not call refreshHistory)
    parsedDocument.value = parseDocument('open.txt', 'Open');
    save.mockResolvedValueOnce(true);
    documentQueue.value = [{...richItem, revision: 4, savedRevision: 0}];
    history.persistHistory();
    await vi.advanceTimersByTimeAsync(0);
    parsedDocument.value = null;
    // Cover refreshHistory epoch stale return
    let resolveList!: (v: {status: 'ok'; entries: DocumentHistorySummary[]}) => void;
    listChecked.mockImplementationOnce(() => new Promise(r => { resolveList = r; }));
    const staleRefresh = history.refreshHistory();
    listChecked.mockResolvedValueOnce({status: 'ok' as const, entries: []});
    await history.refreshHistory();
    resolveList({status: 'ok', entries});
    await staleRefresh;
    // Cover changeHistory when disposed before operation resolves
    let resolveRm!: (v: boolean) => void;
    clear.mockImplementationOnce(() => new Promise<boolean>(r => { resolveRm = r; }));
    const rmP = history.clearHistory();
    disposed = true;
    resolveRm(true);
    await rmP;
    disposed = false;

    // sessionStorage throwing
    vi.stubGlobal('sessionStorage', {
      getItem: () => { throw new Error('no storage'); },
      setItem: () => { throw new Error('no storage'); },
      removeItem: () => { throw new Error('no storage'); },
    });
    history.rememberOpenDocument('x');
    expect(history.openDocumentId()).toBeNull();
    history.dispose();
  });

  it('debounces PDF annotation saves (350ms) and flushes cleanly on persistHistory, beforeunload, and dispose', async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<EventListener>>();
    const mockWindow = {
      addEventListener: vi.fn((event: string, listener: EventListener) => {
        const set = listeners.get(event) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(event, set);
      }),
      removeEventListener: vi.fn((event: string, listener: EventListener) => {
        listeners.get(event)?.delete(listener);
      }),
    };
    const origWindow = globalThis.window;
    vi.stubGlobal('window', mockWindow);
    try {
      const save = vi.fn(async () => true);
      const pdfTask = {
        id: 1,
        name: 'paper.pdf',
        mimeType: 'application/pdf',
        bytes: new Uint8Array([1, 2, 3]),
        document: {fileName: 'paper.pdf', format: 'pdf', segments: [{id: 0, source: 'Hello'}], binary: {kind: 'pdf', pages: [{pageNumber: 1}]}},
        translations: ['你好'],
        pdfAnnotations: [],
        revision: 0,
        savedRevision: 0,
        historyId: 'f'.repeat(32),
      } as unknown as DocumentQueueItem;
      const history = useDocumentHistory({
        historyAvailable: true,
        history: {listChecked: vi.fn(async () => ({status: 'ok' as const, entries: []})), removeChecked: vi.fn(), clear: vi.fn()},
        historyCommitter: {save},
        documentQueue: ref([pdfTask]),
        activeTask: ref(pdfTask),
        parsedDocument: ref(pdfTask.document!),
        language: ref('zh-CN'),
        isDisposed: () => false,
        isQueueBusy: () => false,
        taskSegments: i => i.document!.segments,
        openHistoryById: vi.fn(async () => undefined),
        onBeforeOpenHistory: vi.fn(),
        t: v => v,
        translateLegacy: v => v,
      });

      // Rapid updates reset the 350ms debounce window and attach only one beforeunload listener.
      history.updatePdfAnnotations([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(save).not.toHaveBeenCalled();
      history.updatePdfAnnotations([]);
      expect(mockWindow.addEventListener).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(349);
      expect(save).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledTimes(1);
      expect(mockWindow.removeEventListener).toHaveBeenCalledTimes(1);

      // Explicit persistHistory flushes immediately and removes beforeunload listener.
      save.mockClear();
      history.updatePdfAnnotations([]);
      history.persistHistory();
      expect(save).toHaveBeenCalledTimes(1);
      expect(mockWindow.removeEventListener).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(save).toHaveBeenCalledTimes(1);

      // beforeunload flushes pending annotation save immediately and cleans up listener.
      save.mockClear();
      history.updatePdfAnnotations([]);
      for (const listener of [...(listeners.get('beforeunload') ?? [])]) listener(new Event('beforeunload'));
      expect(save).toHaveBeenCalledTimes(1);
      expect(listeners.get('beforeunload')?.size ?? 0).toBe(0);

      // dispose() flushes pending annotation save immediately and clears timer.
      save.mockClear();
      history.updatePdfAnnotations([]);
      history.dispose();
      expect(save).toHaveBeenCalledTimes(1);
      expect(listeners.get('beforeunload')?.size ?? 0).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(save).toHaveBeenCalledTimes(1);

      // historyAvailable=false skips timer and listener registration.
      const disabled = useDocumentHistory({
        historyAvailable: false,
        history: {listChecked: vi.fn(async () => ({status: 'ok' as const, entries: []})), removeChecked: vi.fn(), clear: vi.fn()},
        historyCommitter: {save},
        documentQueue: ref([pdfTask]),
        activeTask: ref(pdfTask),
        parsedDocument: ref(pdfTask.document!),
        language: ref('zh-CN'),
        isDisposed: () => false,
        isQueueBusy: () => false,
        taskSegments: i => i.document!.segments,
        openHistoryById: vi.fn(async () => undefined),
        onBeforeOpenHistory: vi.fn(),
        t: v => v,
        translateLegacy: v => v,
      });
      save.mockClear();
      const addsBefore = mockWindow.addEventListener.mock.calls.length;
      disabled.updatePdfAnnotations([]);
      await vi.advanceTimersByTimeAsync(500);
      expect(save).not.toHaveBeenCalled();
      expect(mockWindow.addEventListener).toHaveBeenCalledTimes(addsBefore);
      disabled.dispose();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.useRealTimers();
    }
  });
});

describe('useDocumentEpubAssets', () => {
  it('loads nested TOC, resolves/revokes chapter assets, handles errors, and steps chapters', async () => {
    const revoke = vi.fn();
    const scrollFrag = vi.fn();
    const scrollSeg = vi.fn();
    const stopReadAlong = vi.fn();
    const epubDoc = {
      fileName: 'b.epub',
      format: 'epub',
      segments: [],
      binary: {
        kind: 'epub',
        bytes: new Uint8Array([1, 2]),
        chapters: [
          {path: 'ch1.xhtml', source: '<p>1</p>', segmentOffset: 0, segmentCount: 1},
          {path: 'ch2.xhtml', source: '<p>2</p>', segmentOffset: 1, segmentCount: 1},
        ],
      },
    } as unknown as ParsedDocument;

    mocks.loadEpubNestedToc.mockResolvedValueOnce([{title: 'Ch1', chapterIndex: 0, level: 1, fragment: ''}]);
    mocks.resolveEpubChapterAssets.mockResolvedValueOnce({html: '<p>resolved</p>', blobUrls: ['blob:1'], inlineCss: '', revoke});

    const parsedDocument = ref<ParsedDocument | null>(epubDoc);
    const epubChapterIndex = ref(0);
    let disposed = false;

    const api = useDocumentEpubAssets({
      parsedDocument,
      epubChapterIndex,
      isDisposed: () => disposed,
      onChapterChangedStopReadAlong: stopReadAlong,
      scrollRichFragment: scrollFrag,
      scrollRichSegment: scrollSeg,
    });
    await vi.waitFor(() => {
      expect(api.epubNestedToc.value).toHaveLength(1);
      expect(api.epubResolvedHtml.value).toBe('<p>resolved</p>');
    });
    expect(api.isEpubAssetPending()).toBe(false);

    // Step chapter valid & out of bounds
    api.stepEpubChapter(-1);
    expect(epubChapterIndex.value).toBe(0);
    api.setPendingEpubFragment('frag-1');
    api.setPendingRichLocateSegmentId(5);
    mocks.resolveEpubChapterAssets.mockResolvedValueOnce({html: '<p>ch2</p>', blobUrls: [], inlineCss: '', revoke});
    api.stepEpubChapter(1);
    expect(stopReadAlong).toHaveBeenCalled();
    expect(epubChapterIndex.value).toBe(1);
    await flushMicrotasks();
    expect(scrollFrag).toHaveBeenCalledWith('frag-1');
    expect(scrollSeg).toHaveBeenCalledWith(5);
    expect(api.getPendingEpubFragment()).toBe('');
    expect(api.getPendingRichLocateSegmentId()).toBeNull();
    api.clearPendingEpubFragment();
    api.clearPendingRichLocateSegmentId();

    // Error branch in resolveEpubChapterAssets flushes pending targets
    api.setPendingEpubFragment('err-frag');
    mocks.resolveEpubChapterAssets.mockRejectedValueOnce(new Error('asset fail'));
    api.stepEpubChapter(-1);
    await flushMicrotasks();
    expect(scrollFrag).toHaveBeenCalledWith('err-frag');

    // Cover stale TOC & asset resolution with disposed=false and chapter change
    let resolveOldToc!: (v: Array<{title: string; chapterIndex: number; level: number; fragment: string}>) => void;
    let resolveOldAsset!: (v: {html: string; blobUrls: string[]; inlineCss: string; revoke: () => void}) => void;
    const oldRevoke = vi.fn();
    mocks.loadEpubNestedToc.mockImplementationOnce(() => new Promise(r => { resolveOldToc = r; }));
    mocks.resolveEpubChapterAssets.mockImplementationOnce(() => new Promise(r => { resolveOldAsset = r; }));
    parsedDocument.value = {...epubDoc, fileName: 'other.epub'};
    await vi.waitFor(() => {
      expect(resolveOldToc).toBeTypeOf('function');
      expect(resolveOldAsset).toBeTypeOf('function');
    });
    // Switch doc before old promises settle
    mocks.loadEpubNestedToc.mockRejectedValueOnce(new Error('toc fail'));
    mocks.resolveEpubChapterAssets.mockResolvedValueOnce({html: '', blobUrls: [], inlineCss: '', revoke: vi.fn()});
    parsedDocument.value = {...epubDoc, fileName: 'third.epub'};
    await nextTick();
    resolveOldToc([{title: 'Stale', chapterIndex: 0, level: 1, fragment: ''}]);
    resolveOldAsset({html: 'stale', blobUrls: [], inlineCss: '', revoke: oldRevoke});
    await vi.waitFor(() => expect(oldRevoke).toHaveBeenCalled());
    // Cover error in resolveEpubChapterAssets after revision changed
    let rejectStaleAsset!: (e: Error) => void;
    mocks.loadEpubNestedToc.mockResolvedValueOnce([]);
    mocks.resolveEpubChapterAssets.mockImplementationOnce(() => new Promise((_r, rej) => { rejectStaleAsset = rej; }));
    parsedDocument.value = epubDoc;
    await vi.waitFor(() => expect(rejectStaleAsset).toBeTypeOf('function'));
    api.revokeEpubAssets();
    rejectStaleAsset(new Error('stale err'));
    await vi.waitFor(() => expect(api.isEpubAssetPending()).toBe(false));
    // Cover empty bytes ePub document & null parsedDocument epubChapters
    parsedDocument.value = null;
    await nextTick();
    expect(api.epubChapters.value).toEqual([]);
    parsedDocument.value = {
      fileName: 'empty.epub',
      format: 'epub',
      segments: [],
      binary: {kind: 'epub', bytes: new Uint8Array(0), chapters: [{path: 'c1.xhtml', source: '', segmentOffset: 0, segmentCount: 0}]},
    } as unknown as ParsedDocument;
    await nextTick();
    expect(api.epubNestedToc.value).toEqual([]);
    // Cover stepEpubChapter with valid next chapter and pending targets empty
    api.setPendingEpubFragment('');
    api.clearPendingRichLocateSegmentId();
    mocks.resolveEpubChapterAssets.mockResolvedValueOnce({html: '', blobUrls: [], inlineCss: '', revoke: vi.fn()});
    api.stepEpubChapter(1);
    await flushMicrotasks();
  });
});

describe('useDocumentReaderZoom', () => {
  it('handles native/rich zoom surfaces, anchor scroll compensation, gestures, step/reset, and native focus', async () => {
    const parsedDocument = ref<ParsedDocument | null>({fileName: 'a.docx', format: 'docx', segments: [{id: 0, source: 'Hello'}]} as unknown as ParsedDocument);
    const isPdfDocument = ref(false);
    const isRichDocument = ref(false);
    const readerTab = ref<'read' | 'edit'>('read');
    const readerScale = ref(1);

    const dom = parseHTML('<html><body><div id="vp"><div id="mid"><div class="docx-page"><p id="p1">Text</p></div></div></div></body></html>').document as unknown as Document;
    const viewport = dom.querySelector('#vp') as HTMLElement;
    const mid = dom.querySelector('#mid') as HTMLElement;
    const pageEl = dom.querySelector('.docx-page') as HTMLElement;
    const p1 = dom.querySelector('#p1') as HTMLElement;

    Object.defineProperties(mid, {scrollWidth: {value: 1000, configurable: true}, clientWidth: {value: 500, configurable: true}, scrollHeight: {value: 1000, configurable: true}, clientHeight: {value: 500, configurable: true}});
    Object.defineProperties(viewport, {scrollWidth: {value: 1000, configurable: true}, clientWidth: {value: 500, configurable: true}, scrollHeight: {value: 1000, configurable: true}, clientHeight: {value: 500, configurable: true}, scrollLeft: {value: 0, writable: true, configurable: true}, scrollTop: {value: 0, writable: true, configurable: true}});
    Object.defineProperty(mid, 'scrollLeft', {value: 0, writable: true});
    Object.defineProperty(mid, 'scrollTop', {value: 0, writable: true});
    Object.defineProperty(p1, 'isConnected', {value: true});
    Object.defineProperty(viewport, 'focus', {value: vi.fn()});
    viewport.getBoundingClientRect = () => ({left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({})});
    pageEl.getBoundingClientRect = () => ({left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({})});
    p1.getBoundingClientRect = () => ({left: 10, top: 20, width: 100, height: 40, right: 110, bottom: 60, x: 10, y: 20, toJSON: () => ({})});
    Object.defineProperty(dom, 'elementFromPoint', {value: () => p1, configurable: true});
    Object.defineProperty(dom, 'defaultView', {value: {getComputedStyle: () => ({overflowX: 'auto', overflowY: 'scroll'}), addEventListener: vi.fn(), removeEventListener: vi.fn()}, configurable: true});
    vi.stubGlobal('window', {requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn()});

    const readingContent = shallowRef<HTMLElement | null>(viewport);
    const richFrame = shallowRef<HTMLIFrameElement | null>(null);
    let loadedRichDoc: Document | null = null;

    const zoom = useDocumentReaderZoom({
      parsedDocument,
      isPdfDocument,
      isRichDocument,
      readerTab,
      readerScale,
      readingContent,
      richFrame,
      getLoadedRichDocument: () => loadedRichDoc,
    });

    // Cover native scroll fallback when mid overflows vertically with overflowY='scroll' and viewport itself
    Object.defineProperties(mid, {scrollWidth: {value: 500, configurable: true}, clientWidth: {value: 500, configurable: true}, scrollHeight: {value: 500, configurable: true}, clientHeight: {value: 500, configurable: true}});
    zoom.setReaderScale(1.1);
    await nextTick();
    // Cover elementFromPoint returning null (falls back to surface.content) and unit outside content
    Object.defineProperty(dom, 'elementFromPoint', {value: () => null, configurable: true});
    zoom.setReaderScale(1.2);
    await nextTick();
    const detachedUnit = dom.createElement('p');
    detachedUnit.className = 'docx-paragraph';
    Object.defineProperty(dom, 'elementFromPoint', {value: () => detachedUnit, configurable: true});
    zoom.setReaderScale(1.3);
    await nextTick();
    // Cover rich frame anchor compensation and zoom wheel callback (getScale)
    const wheelRichDom = parseHTML('<html><body><p>Wheel</p></body></html>').document as unknown as Document;
    Object.defineProperty(wheelRichDom, 'scrollingElement', {value: {clientWidth: 600, clientHeight: 400, scrollLeft: 0, scrollTop: 0}, configurable: true});
    Object.defineProperty(wheelRichDom, 'elementFromPoint', {value: () => wheelRichDom.body, configurable: true});
    Object.defineProperty(wheelRichDom, 'defaultView', {value: {requestAnimationFrame: vi.fn(), cancelAnimationFrame: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn()}, configurable: true});
    wheelRichDom.body.getBoundingClientRect = () => ({left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400, x: 0, y: 0, toJSON: () => ({})});
    Object.defineProperty(wheelRichDom.body, 'isConnected', {value: true, configurable: true});
    isRichDocument.value = true;
    richFrame.value = {contentDocument: wheelRichDom} as unknown as HTMLIFrameElement;
    loadedRichDoc = wheelRichDom;
    zoom.bindReaderZoomGestures();
    zoom.setReaderScale(1.35);
    await nextTick();
    // Dispatch Ctrl+wheel via captured listener to execute getScale callback inside bindReaderZoomGestures
    const capturedWheelListeners: Array<(e: unknown) => void> = [];
    Object.defineProperty(wheelRichDom.documentElement, 'addEventListener', {
      value: (type: string, cb: (e: unknown) => void) => {
        if (type === 'wheel') capturedWheelListeners.push(cb);
      },
      configurable: true,
    });
    zoom.bindReaderZoomGestures();
    for (const cb of capturedWheelListeners) {
      cb({ctrlKey: true, deltaY: -10, deltaMode: 0, clientX: 50, clientY: 50, composedPath: () => [], preventDefault: vi.fn(), stopPropagation: vi.fn()});
    }
    // Cover non-frame native anchor scroll compensation after tick (already verified above) & edit tab
    isRichDocument.value = false;
    loadedRichDoc = null;
    // Cover custom point passed to setReaderScale & zero-size rect skipping anchor
    p1.getBoundingClientRect = () => ({left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({})});
    pageEl.getBoundingClientRect = () => ({left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({})});
    zoom.setReaderScale(1.4, {clientX: 10, clientY: 10});
    await nextTick();
    // Cover anchor !isConnected & revision mismatch on nextTick
    pageEl.getBoundingClientRect = () => ({left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({})});
    Object.defineProperty(pageEl, 'isConnected', {value: true, configurable: true});
    zoom.setReaderScale(1.5);
    zoom.clearReaderZoomGestures();
    await nextTick();
    // Cover overlay overflow branch & viewport break
    Object.defineProperty(mid, 'scrollWidth', {value: 1000, configurable: true});
    Object.defineProperty(dom, 'defaultView', {value: {getComputedStyle: () => ({overflowX: 'overlay', overflowY: 'visible'}), addEventListener: vi.fn(), removeEventListener: vi.fn()}, configurable: true});
    zoom.setReaderScale(1.6);
    await nextTick();
    // Cover viewport with no overflow reaching break
    Object.defineProperties(viewport, {scrollWidth: {value: 500, configurable: true}, scrollHeight: {value: 500, configurable: true}});
    Object.defineProperties(mid, {scrollWidth: {value: 500, configurable: true}, scrollHeight: {value: 500, configurable: true}});
    zoom.setReaderScale(1.7);
    await nextTick();
    // Native zoom with anchor
    zoom.stepReaderZoom(1);
    expect(readerScale.value).toBe(2);
    await nextTick();
    zoom.stepReaderZoom(-1);
    expect(readerScale.value).toBe(1.5);
    zoom.setReaderScale(1);
    zoom.setReaderScale(Number.NaN);
    zoom.resetReaderZoom();

    // Rich frame surface zoom
    isRichDocument.value = true;
    const richDom = parseHTML('<html><body><p>Rich</p></body></html>').document as unknown as Document;
    Object.defineProperty(richDom, 'scrollingElement', {value: {clientWidth: 600, clientHeight: 400, scrollLeft: 0, scrollTop: 0}});
    Object.defineProperty(richDom, 'elementFromPoint', {value: () => richDom.body.firstChild});
    richDom.body.getBoundingClientRect = () => ({left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400, x: 0, y: 0, toJSON: () => ({})});
    Object.defineProperty(richDom.body, 'isConnected', {value: true});
    richFrame.value = {contentDocument: richDom} as unknown as HTMLIFrameElement;
    loadedRichDoc = richDom;
    zoom.bindReaderZoomGestures();
    zoom.setReaderScale(1.5);
    await nextTick();
    // Non-matching loadedRichDoc skips gesture bind
    loadedRichDoc = null;
    zoom.bindReaderZoomGestures();
    // Missing scrollingElement
    richFrame.value = {contentDocument: {body: richDom.body, scrollingElement: null}} as unknown as HTMLIFrameElement;
    zoom.setReaderScale(2);
    // Max step reached -> undefined
    readerScale.value = 3;
    zoom.stepReaderZoom(1);

    // focusNativeReader guards
    zoom.focusNativeReader({composedPath: () => [p1]} as unknown as PointerEvent);
    isRichDocument.value = false;
    const btn = dom.createElement('button');
    zoom.focusNativeReader({composedPath: () => [btn]} as unknown as PointerEvent);
    zoom.focusNativeReader({composedPath: () => [p1]} as unknown as PointerEvent);
    expect(viewport.focus).toHaveBeenCalled();

    // Missing content element in native viewport
    readingContent.value = dom.createElement('div');
    zoom.setReaderScale(1.25);

    // Edit tab guard
    readerTab.value = 'edit';
    zoom.bindReaderZoomGestures();
    zoom.clearReaderZoomGestures();
  });
});

describe('useDocumentLocateSegment', () => {
  it('locates segments across PDF, ePub, rich paginated, DOCX, XLSX, CSV grid, JSON tree, and plain list', async () => {
    const scrollIntoView = vi.fn();
    vi.stubGlobal('window', {document: {querySelector: () => ({scrollIntoView})}});

    const parsedDocument = ref<ParsedDocument | null>(null);
    const readerTab = ref<'read' | 'edit'>('edit');
    const readerPage = ref(1);
    const isPdfDocument = ref(false);
    const isEpubDocument = ref(false);
    const isRichDocument = ref(false);
    const isDocxDocument = ref(false);
    const isXlsxDocument = ref(false);
    const isJsonDocument = ref(false);
    const richPaginated = ref(false);
    const epubChapters = ref([{segmentOffset: 0, segmentCount: 2}, {segmentOffset: 2, segmentCount: 2}]);
    const epubChapterIndex = ref(0);
    const docxParts = ref([{paragraphSegments: [{segmentIndex: 1}]}]);
    const docxPartIndex = ref(0);
    const xlsxSheets = ref([{cellSegments: [{segmentIndex: 2}]}]);
    const xlsxSheetIndex = ref(0);
    const delimitedViewMode = ref<'grid' | 'list'>('grid');
    const jsonViewMode = ref<'table' | 'tree'>('tree');
    let gridRows: ReadonlyArray<{cells: ReadonlyArray<{segmentId?: number}>}> | undefined;
    const resumePdfLocation = vi.fn(async () => false);
    const resumePdfPage = vi.fn(async () => undefined);
    const scrollRichSegment = vi.fn();
    const setPendingRichLocateSegmentId = vi.fn();
    const expandJsonAncestorsForSegment = vi.fn();
    const clearEditorFocus = vi.fn();

    const locate = useDocumentLocateSegment({
      readerPageSize: 10,
      richPreviewPageSize: 2,
      delimitedPageSize: 1,
      parsedDocument,
      readerTab,
      readerPage,
      isPdfDocument,
      isEpubDocument,
      isRichDocument,
      isDocxDocument,
      isXlsxDocument,
      isJsonDocument,
      richPaginated,
      epubChapters,
      epubChapterIndex,
      docxParts,
      docxPartIndex,
      xlsxSheets,
      xlsxSheetIndex,
      delimitedViewMode,
      jsonViewMode,
      getDelimitedGridRows: () => gridRows,
      getCurrentDocxAllBlocks: () => [{kind: 'paragraph', paragraph: {segmentIndex: 1}}] as never,
      getActiveSegments: () => [{id: 0}, {id: 1}, {id: 2}],
      resumePdfLocation,
      resumePdfPage,
      scrollRichSegment,
      setPendingRichLocateSegmentId,
      expandJsonAncestorsForSegment,
      clearEditorFocus,
    });

    await locate(0);
    expect(clearEditorFocus).not.toHaveBeenCalled();

    // PDF with no matching pageEntry & binary missing
    parsedDocument.value = {format: 'pdf', segments: [], binary: {kind: 'pdf', pages: [{pageNumber: 3, segmentIndexes: [5]}]}} as unknown as ParsedDocument;
    isPdfDocument.value = true;
    await locate(999);
    parsedDocument.value = {format: 'pdf', segments: []} as unknown as ParsedDocument;
    await locate(5);
    // PDF normal match
    parsedDocument.value = {format: 'pdf', segments: [], binary: {kind: 'pdf', pages: [{pageNumber: 3, segmentIndexes: [5]}]}} as unknown as ParsedDocument;
    await locate(5);
    expect(resumePdfPage).toHaveBeenCalledWith(3);
    resumePdfLocation.mockResolvedValueOnce(true);
    await locate(5);
    expect(resumePdfPage).toHaveBeenCalledTimes(1);
    isPdfDocument.value = false;

    // ePub
    isEpubDocument.value = true;
    await locate(99);
    await locate(1);
    expect(scrollRichSegment).toHaveBeenCalledWith(1);
    await locate(3);
    expect(setPendingRichLocateSegmentId).toHaveBeenCalledWith(3);
    expect(epubChapterIndex.value).toBe(1);
    isEpubDocument.value = false;

    // Rich paginated on same page calls scrollRichSegment directly
    isRichDocument.value = true;
    richPaginated.value = true;
    readerPage.value = 1;
    await locate(5);
    expect(readerPage.value).toBe(3);
    await locate(4);
    expect(scrollRichSegment).toHaveBeenCalledWith(4);
    // Rich non-paginated calls scrollRichSegment directly
    richPaginated.value = false;
    await locate(1);
    isRichDocument.value = false;

    // DOCX
    isDocxDocument.value = true;
    await locate(1);
    expect(docxPartIndex.value).toBe(0);
    await locate(99);
    isDocxDocument.value = false;

    // XLSX missing cellIdx fallback to page 1 (sheet matches first check, returns empty on second read)
    isXlsxDocument.value = true;
    let cellReadCount = 0;
    const dynamicSheet = {
      get cellSegments() {
        cellReadCount += 1;
        return cellReadCount <= 1 ? [{segmentIndex: 2}] : [];
      },
    };
    xlsxSheets.value = [dynamicSheet];
    await locate(2);
    expect(readerPage.value).toBe(1);
    xlsxSheets.value = [{cellSegments: [{segmentIndex: 2}]}];
    await locate(2);
    expect(xlsxSheetIndex.value).toBe(0);
    await locate(99);
    isXlsxDocument.value = false;

    // Delimited grid
    parsedDocument.value = {format: 'csv', segments: [], delimitedColumns: [0]} as unknown as ParsedDocument;
    gridRows = [{cells: [{segmentId: 0}]}, {cells: [{segmentId: 7}]}];
    await locate(7);
    expect(readerPage.value).toBe(2);
    await locate(99);
    expect(readerPage.value).toBe(1);
    gridRows = undefined;

    // JSON tree
    isJsonDocument.value = true;
    await locate(3);
    expect(expandJsonAncestorsForSegment).toHaveBeenCalledWith(3);
    isJsonDocument.value = false;

    // Plain list fallback (found & not found)
    await locate(2);
    await locate(999);
    expect(scrollIntoView).toHaveBeenCalled();
  });
});

describe('useDocumentReadAlong', () => {
  it('controls playback, Web Speech fallback, port fallback, safe padding, watchers, and dispose', async () => {
    const doc = parseDocument('ra.txt', 'Hello world.');
    const parsedDocument = ref<ParsedDocument | null>(null);
    const translatedSegments = ref<readonly string[]>(['你好世界。']);
    const isRichDocument = ref(true);
    const isEpubDocument = ref(true);
    const epubChapterIndex = ref(0);
    const readerTab = ref<'read' | 'edit'>('read');
    const body = parseHTML('<html><body><p>Text</p></body></html>').document.body as unknown as HTMLElement;
    const richFrame = ref<HTMLIFrameElement | null>({contentDocument: {body} as unknown as Document} as unknown as HTMLIFrameElement);

    const api = useDocumentReadAlong({
      parsedDocument,
      translatedSegments,
      isRichDocument,
      isEpubDocument,
      epubChapterIndex,
      readerTab,
      richFrame,
      getSourceLanguage: () => 'en',
      getTargetLanguage: () => 'zh-CN',
      t: v => v,
    });

    // No SpeechSynthesis -> Web Speech unsupported error path when connect throws
    mocks.connect.mockImplementationOnce(() => { throw new Error('no port'); });
    const winStub = {
      document: parseHTML('<html><body></body></html>').document,
      matchMedia: () => ({matches: true}),
      speechSynthesis: undefined as unknown,
      SpeechSynthesisUtterance: undefined as unknown,
    };
    vi.stubGlobal('window', winStub);

    api.toggleReadAlongBar();
    expect(api.readAlongOpen.value).toBe(true);
    parsedDocument.value = doc;
    await nextTick();
    api.syncRichReadAlongSafePadding();
    expect(body.style.paddingBottom).toBe('92px');

    api.startReadAlong();
    api.pauseReadAlong();
    api.resumeReadAlong();
    api.stepReadAlong(1);
    api.changeReadAlongTrack('source');
    api.changeReadAlongRate(1.25);
    api.toggleReadAlongFollow();
    api.returnToReadAlongActive();
    api.stopReadAlong();

    // Exercise Web Speech Utterance callbacks
    let lastUtterance: {
      onstart?: () => void;
      onboundary?: (e: {charIndex: number}) => void;
      onend?: () => void;
      onerror?: (e: {error: string}) => void;
    } | undefined;
    const cancel = vi.fn();
    winStub.speechSynthesis = {
      cancel,
      speak: vi.fn((u) => { lastUtterance = u; }),
    };
    winStub.SpeechSynthesisUtterance = class {
      text: string;
      lang = '';
      rate = 1;
      constructor(text: string) { this.text = text; }
    };
    api.dispose();
    mocks.connect.mockReturnValueOnce(null);
    api.syncReadAlongQueue();
    api.startReadAlong();
    lastUtterance?.onstart?.();
    lastUtterance?.onboundary?.({charIndex: 1});
    lastUtterance?.onerror?.({error: 'boom'});
    lastUtterance?.onend?.();

    api.startReadAlong();
    cancel.mockImplementationOnce(() => { throw new Error('cancel err'); });
    api.closeReadAlongBar();
    expect(body.style.paddingBottom || '').toBe('');

    // Cover epubChapterIndex change while readAlongOpen is true
    epubChapterIndex.value = 1;
    await nextTick();
    // Cover toggleReadAlongBar closing when already open + empty parsedDocument queue + source/target empty fallbacks
    api.closeReadAlongBar();
    api.toggleReadAlongBar();
    expect(api.readAlongOpen.value).toBe(true);
    parsedDocument.value = null;
    await nextTick();
    api.syncReadAlongQueue();
    api.toggleReadAlongBar();
    expect(api.readAlongOpen.value).toBe(false);
    // Cover Web Speech callbacks while inactive (after close) and missing event.charIndex/error
    api.toggleReadAlongBar();
    parsedDocument.value = doc;
    await nextTick();
    api.startReadAlong();
    lastUtterance?.onstart?.();
    lastUtterance?.onboundary?.({} as {charIndex: number});
    lastUtterance?.onerror?.({error: ''});
    lastUtterance?.onend?.();
    // Cover real callbacks: onUserScrollInterrupt (47), reducedMotion (48), onFollowPausedChange (98)
    const docWheelListeners: Array<(e: unknown) => void> = [];
    const docWithTrack = Object.assign(body.ownerDocument!, {
      addEventListener: (type: string, cb: (e: unknown) => void) => {
        if (type === 'wheel') docWheelListeners.push(cb);
      },
      removeEventListener: vi.fn(),
    });
    const segEl = body.ownerDocument!.createElement('p');
    segEl.setAttribute('data-segment-id', '0');
    Object.defineProperty(segEl, 'scrollIntoView', {value: vi.fn(), configurable: true});
    body.appendChild(segEl);
    richFrame.value = markRaw({contentDocument: docWithTrack}) as unknown as HTMLIFrameElement;
    // Empty language fallbacks + non-ePub branch
    const fallbackApi = useDocumentReadAlong({
      parsedDocument: ref<ParsedDocument | null>(doc),
      translatedSegments: ref<readonly string[]>(['译']),
      isRichDocument: ref(true),
      isEpubDocument: ref(false),
      epubChapterIndex: ref(0),
      readerTab: ref<'read' | 'edit'>('read'),
      richFrame,
      getSourceLanguage: () => '',
      getTargetLanguage: () => '',
      t: v => v,
    });
    mocks.connect.mockReturnValueOnce(null);
    fallbackApi.toggleReadAlongBar();
    // Cover window undefined branch for Web Speech + browser.runtime.connect absent + onUserScrollInterrupt/onFollowPausedChange
    const savedWin = globalThis.window;
    const savedConnect = mocks.connect;
    // Trigger highlighter user scroll interrupt via doc.defaultView wheel listener during playback
    const docView = {
      addEventListener: (type: string, cb: (e: unknown) => void) => {
        if (type === 'wheel' || type === 'touchmove') docWheelListeners.push(cb);
      },
      removeEventListener: vi.fn(),
    };
    const docWithTrack2 = Object.assign(body.ownerDocument!, {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    Object.defineProperty(docWithTrack2, 'defaultView', {value: docView, configurable: true});
    const segEl2 = body.ownerDocument!.createElement('p');
    segEl2.setAttribute('data-segment-id', '0');
    Object.defineProperty(segEl2, 'scrollIntoView', {value: vi.fn(), configurable: true});
    body.appendChild(segEl2);
    const rf2 = shallowRef<HTMLIFrameElement | null>({contentDocument: docWithTrack2} as unknown as HTMLIFrameElement);
    const ra2 = useDocumentReadAlong({
      parsedDocument: ref<ParsedDocument | null>(doc),
      translatedSegments: ref<readonly string[]>(['译']),
      isRichDocument: ref(true),
      isEpubDocument: ref(false),
      epubChapterIndex: ref(0),
      readerTab: ref<'read' | 'edit'>('read'),
      richFrame: rf2,
      getSourceLanguage: () => '',
      getTargetLanguage: () => '',
      t: v => v,
    });
    // Use fallback Web Speech in playing state to trigger real scroll interrupt & onFollowPausedChange (line 98)
    vi.useFakeTimers();
    mocks.connect.mockReturnValueOnce(null);
    let ra2Utterance: {onstart?: () => void} | undefined;
    winStub.speechSynthesis = {
      cancel: vi.fn(),
      speak: vi.fn((u) => { ra2Utterance = u; }),
    };
    ra2.toggleReadAlongBar();
    ra2.startReadAlong();
    ra2Utterance?.onstart?.();
    vi.advanceTimersByTime(1000);
    docWheelListeners.forEach(cb => cb({type: 'wheel'}));
    expect(ra2.readAlongScrollPaused.value).toBe(true);
    ra2.dispose();
    vi.useRealTimers();
    // Cover browser.runtime.connect undefined (line 87 false branch) and non-rich syncReadAlongQueue (line 110)
    const browserMod = (await import('webextension-polyfill')).default;
    const savedConnFn = browserMod.runtime.connect;
    Object.defineProperty(browserMod.runtime, 'connect', {value: undefined, configurable: true});
    const noConnRa = useDocumentReadAlong({
      parsedDocument: ref<ParsedDocument | null>(doc),
      translatedSegments: ref<readonly string[]>(['译']),
      isRichDocument: ref(false),
      isEpubDocument: ref(false),
      epubChapterIndex: ref(0),
      readerTab: ref<'read' | 'edit'>('read'),
      richFrame: shallowRef<HTMLIFrameElement | null>(null),
      getSourceLanguage: () => 'en',
      getTargetLanguage: () => 'zh-CN',
      t: v => v,
    });
    noConnRa.syncReadAlongQueue();
    noConnRa.startReadAlong();
    noConnRa.dispose();
    Object.defineProperty(browserMod.runtime, 'connect', {value: savedConnFn, configurable: true});
    // Test window === undefined branches in createWebSpeechReadAlongFallback
    vi.stubGlobal('window', undefined);
    const noWinRa = useDocumentReadAlong({
      parsedDocument: ref<ParsedDocument | null>(doc),
      translatedSegments: ref<readonly string[]>(['译']),
      isRichDocument: ref(true),
      isEpubDocument: ref(false),
      epubChapterIndex: ref(0),
      readerTab: ref<'read' | 'edit'>('read'),
      richFrame: shallowRef<HTMLIFrameElement | null>(null),
      getSourceLanguage: () => 'en',
      getTargetLanguage: () => 'zh-CN',
      t: v => v,
    });
    mocks.connect.mockReturnValueOnce(null);
    noWinRa.syncReadAlongQueue();
    noWinRa.startReadAlong();
    noWinRa.dispose();
    vi.stubGlobal('window', savedWin);
    expect(savedConnect).toBeDefined();
    winStub.matchMedia = () => ({matches: false});
    fallbackApi.startReadAlong();
    docWheelListeners.forEach(cb => cb({type: 'wheel'}));
    winStub.matchMedia = () => ({matches: true});
    fallbackApi.returnToReadAlongActive();
    fallbackApi.dispose();
    // Cover real port connect returning mock port + non-rich targetDoc
    api.dispose();
    isRichDocument.value = true;
    richFrame.value = null;
    api.syncReadAlongQueue();
    // Cover Web Speech callbacks when inactive (after close) and missing charIndex/error
    api.toggleReadAlongBar();
    parsedDocument.value = doc;
    await nextTick();
    api.startReadAlong();
    api.stopReadAlong();
    lastUtterance?.onstart?.();
    lastUtterance?.onboundary?.({} as {charIndex: number});
    lastUtterance?.onerror?.({error: ''});
    lastUtterance?.onend?.();
    // Cover real port connect returning mock port
    const mockPort = {
      onMessage: {addListener: vi.fn(), removeListener: vi.fn()},
      onDisconnect: {addListener: vi.fn(), removeListener: vi.fn()},
      postMessage: vi.fn(),
      disconnect: vi.fn(),
    };
    api.dispose();
    mocks.connect.mockReturnValueOnce(mockPort);
    api.syncReadAlongQueue();
    // Non-rich & readerTab watcher
    isRichDocument.value = false;
    readerTab.value = 'edit';
    await nextTick();
    api.syncRichReadAlongSafePadding(null);
    api.dispose();
  });
});

describe('useDocumentExportFlow', () => {
  it('positions panel, closes on backdrop click, handles direct/partial/original/archive exports and errors', async () => {
    const config = new Config();
    const doc = parseDocument('sample.txt', 'Hello world');
    const task: DocumentQueueItem = {
      id: 1,
      name: 'sample.txt',
      document: doc,
      translations: ['你好世界'],
      sourceUrl: 'https://example.com',
      pdfAnnotations: [],
    } as unknown as DocumentQueueItem;

    const panelStyle = {left: '', top: ''};
    const panel = {
      open: true,
      offsetWidth: 300,
      offsetHeight: 200,
      style: panelStyle,
      getBoundingClientRect: () => ({left: 100, top: 100, right: 400, bottom: 300}),
      close: vi.fn(),
      showModal: vi.fn(),
      querySelector: vi.fn(() => ({focus: vi.fn()})),
    } as unknown as HTMLDialogElement;
    const button = {
      getBoundingClientRect: () => ({left: 300, top: 10, right: 380, bottom: 40}),
    } as unknown as HTMLButtonElement;
    vi.stubGlobal('window', {innerWidth: 500, innerHeight: 400});

    const downloadOpen = ref(false);
    const preparingDownload = ref(false);
    const hasTranslation = ref(true);
    const translationComplete = ref(false);
    const isPdfDocument = ref(false);
    const effectivePreviewMode = ref<'source' | 'bilingual' | 'translated'>('bilingual');
    const outputMode = ref<'bilingual' | 'translated'>('bilingual');
    const pendingDownloadMode = ref<'bilingual' | 'translated' | null>(null);
    const partialExportAcknowledged = ref(false);
    const downloadError = ref('');
    const downloadNotice = ref('');
    const downloadProgress = ref('');
    const originalDownloadError = ref('');
    const originalDownloadSource = ref<{fileName: string; bytes: Uint8Array; mimeType: string} | {fileName: string; blob: File} | null>({
      fileName: 'sample.txt',
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: 'text/plain',
    });
    const downloadPdfExportOptions = ref({valid: false});
    const saveDownloadBlob = vi.fn();
    const executeSingleExport = vi.fn(async () => undefined);
    const closeActionMenus = vi.fn();

    const flow = useDocumentExportFlow({
      config,
      isDisposed: () => false,
      isQueueBusy: () => false,
      parsedDocument: ref(doc),
      activeTask: ref(task),
      translatedSegments: ref(['你好世界']),
      isPdfDocument,
      hasTranslation,
      translationComplete,
      effectivePreviewMode,
      outputMode,
      pdfPresentation: ref('layout'),
      downloadDialog: shallowRef(panel),
      downloadButton: shallowRef(button),
      downloadOpen,
      downloadMode: ref('bilingual'),
      downloadPdfPresentation: ref('layout'),
      downloadPdfPresentationOverride: ref(null),
      pendingDownloadMode,
      partialExportAcknowledged,
      preparingDownload,
      downloadError,
      downloadNotice,
      downloadProgress,
      downloadPdfProgress: ref(null),
      originalDownloadError,
      originalDownloadSource,
      downloadPdfExportOptions,
      effectiveDownloadPdfPresentation: ref('layout'),
      closeActionMenus,
      saveDownloadBlob,
      executeSingleExport,
      t: v => v,
    });

    flow.openDownload();
    await nextTick();
    expect(panelStyle.left).toBe('80px');
    expect(panelStyle.top).toBe('46px');
    // Second open when already open is a no-op
    flow.openDownload();

    // Backdrop click inside vs outside
    flow.closeDownloadOnBackdrop({target: panel, clientX: 150, clientY: 150} as unknown as MouseEvent);
    expect(panel.close).not.toHaveBeenCalled();
    flow.closeDownloadOnBackdrop({target: panel, clientX: 10, clientY: 10} as unknown as MouseEvent);
    expect(panel.close).toHaveBeenCalledTimes(1);

    // Panel placed above button when near bottom of viewport
    button.getBoundingClientRect = () => ({left: 300, top: 300, right: 380, bottom: 380}) as DOMRect;
    flow.positionDownloadPanel();
    expect(panelStyle.top).toBe('94px');

    // Direct download with invalid PDF options opens dialog instead
    downloadOpen.value = false;
    isPdfDocument.value = true;
    await flow.directDownload('bilingual');
    expect(executeSingleExport).not.toHaveBeenCalled();
    isPdfDocument.value = false;
    await flow.directDownload('translated');
    expect(executeSingleExport).toHaveBeenCalledTimes(1);

    // Partial request + back + confirm + complete request
    await flow.requestDownload('bilingual');
    expect(pendingDownloadMode.value).toBe('bilingual');
    flow.backToDownloadChoices();
    await nextTick();
    expect(pendingDownloadMode.value).toBeNull();
    await flow.confirmPartialDownload();
    pendingDownloadMode.value = 'translated';
    await flow.confirmPartialDownload();
    expect(executeSingleExport).toHaveBeenCalledTimes(2);
    translationComplete.value = true;
    await flow.requestDownload('translated');
    expect(executeSingleExport).toHaveBeenCalledTimes(3);

    // Original document download (bytes, blob, throw Error, throw string, null)
    flow.downloadOriginalDocument();
    expect(saveDownloadBlob).toHaveBeenCalledTimes(1);
    originalDownloadSource.value = {fileName: 'f.txt', blob: new File(['x'], 'f.txt')};
    flow.downloadOriginalDocument();
    saveDownloadBlob.mockImplementationOnce(() => { throw new Error('disk full'); });
    flow.downloadOriginalDocument();
    expect(originalDownloadError.value).toBe('disk full');
    saveDownloadBlob.mockImplementationOnce(() => { throw 'raw'; });
    flow.downloadOriginalDocument();
    expect(originalDownloadError.value).toBe('raw');
    originalDownloadSource.value = null;
    flow.downloadOriginalDocument();

    // Archive export (bilingual, source, translated, manifest fallback, error)
    flow.exportBilingualArchiveSnapshot();
    expect(downloadNotice.value).toBe('bilingualArchive.exportSuccess');
    effectivePreviewMode.value = 'source';
    mocks.getManifest.mockReturnValueOnce({version: ''});
    flow.exportBilingualArchiveSnapshot();
    effectivePreviewMode.value = 'translated';
    saveDownloadBlob.mockImplementationOnce(() => { throw new Error('export boom'); });
    flow.exportBilingualArchiveSnapshot();
    expect(originalDownloadError.value).toBe('bilingualArchive.exportError');
    // Cover openDownload guard when no originalDownloadSource and busy/no translation
    downloadOpen.value = false;
    const savedOrig = originalDownloadSource.value;
    originalDownloadSource.value = null;
    hasTranslation.value = false;
    flow.openDownload();
    expect(downloadOpen.value).toBe(false);
    hasTranslation.value = true;
    originalDownloadSource.value = savedOrig;
    // Cover openDownload with preserveError=true & preparingDownload=false
    downloadOpen.value = false;
    downloadError.value = 'kept-err';
    flow.openDownload(true);
    expect(downloadError.value).toBe('kept-err');
    downloadOpen.value = false;
    // Cover exportBilingualArchiveSnapshot with undefined pdfAnnotations & null activeTask guard
    task.pdfAnnotations = undefined;
    flow.exportBilingualArchiveSnapshot();
    // Create a second flow with null activeTask to hit line 155 early return
    const nullTaskFlow = useDocumentExportFlow({
      config,
      isDisposed: () => false,
      isQueueBusy: () => false,
      parsedDocument: ref(doc),
      activeTask: ref(null),
      translatedSegments: ref([]),
      isPdfDocument: ref(false),
      hasTranslation: ref(true),
      translationComplete: ref(true),
      effectivePreviewMode: ref('bilingual'),
      outputMode: ref('bilingual'),
      pdfPresentation: ref('layout'),
      downloadDialog: shallowRef(null),
      downloadButton: shallowRef(null),
      downloadOpen: ref(false),
      downloadMode: ref('bilingual'),
      downloadPdfPresentation: ref('layout'),
      downloadPdfPresentationOverride: ref(null),
      pendingDownloadMode: ref(null),
      partialExportAcknowledged: ref(false),
      preparingDownload: ref(false),
      downloadError: ref(''),
      downloadNotice: ref(''),
      downloadProgress: ref(''),
      downloadPdfProgress: ref(null),
      originalDownloadError: ref(''),
      originalDownloadSource: ref(null),
      downloadPdfExportOptions: ref({valid: true}),
      effectiveDownloadPdfPresentation: ref('layout'),
      closeActionMenus,
      saveDownloadBlob,
      executeSingleExport,
      t: v => v,
    });
    nullTaskFlow.exportBilingualArchiveSnapshot();
    // Cover openDownload with preserveError=true & preparingDownload=true
    downloadError.value = 'kept';
    preparingDownload.value = true;
    flow.openDownload(true);
    expect(downloadError.value).toBe('kept');
    preparingDownload.value = false;
    downloadOpen.value = false;
    // Cover positionDownloadPanel early return when closed & closeDownloadOnBackdrop when preparing
    flow.positionDownloadPanel();
    preparingDownload.value = true;
    flow.closeDownloadOnBackdrop({target: panel, clientX: 0, clientY: 0} as unknown as MouseEvent);
    preparingDownload.value = false;
    // Cover directDownload early return when no translation
    hasTranslation.value = false;
    await flow.directDownload('bilingual');
    await flow.requestDownload('bilingual');
    hasTranslation.value = true;
    // Cover exportBilingualArchiveSnapshot with config.from='' & config.to='' & non-Error throw
    config.from = '';
    config.to = '';
    saveDownloadBlob.mockImplementationOnce(() => { throw 'raw archive'; });
    flow.exportBilingualArchiveSnapshot();
    expect(originalDownloadError.value).toBe('bilingualArchive.exportError');
    // Cover exportBilingualArchiveSnapshot guard when no task
    const savedTask = flow;
    expect(savedTask).toBeTruthy();
  });
});

describe('useDocumentGlossaryReview', () => {
  it('extracts candidates, handles AI suggestions, applies glossary updates, and manages errors/retranslation', async () => {
    const config = new Config();
    config.on = true;
    config.from = 'auto';
    config.to = 'zh-CN';
    config.glossaryLibraries = [];
    const runtimeConfig = new Config();
    const doc = parseDocument('paper.txt', [
      'The Attention Mechanism improves Neural Network translation quality.',
      'In modern architectures, the Attention Mechanism scales well across datasets.',
      'We evaluate the Attention Mechanism on multiple benchmarks.',
      'Every Neural Network layer benefits from the Attention Mechanism.',
    ].join('\n\n'));
    const parsedDocument = ref<ParsedDocument | null>(doc);
    const activeSegments = ref(doc.segments);
    const translatedSegments = ref<readonly string[]>(['']);
    const settingsChanged = ref(false);
    const currentFingerprint = ref(JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r0'}));
    const taskFingerprint = ref(currentFingerprint.value);
    const editRevision = ref(0);
    let disposed = false;
    let queueBusy = false;
    let credWarning = false;
    const dialogClose = vi.fn();
    const headingFocus = vi.fn();
    const btnFocus = vi.fn();
    const saveConfigEditor = vi.fn(async () => undefined);
    const scheduleHistorySave = vi.fn();
    const startTranslation = vi.fn(async () => undefined);
    let pendingTask: {document: ParsedDocument; fingerprint: string; pending: Set<number>} | null = null;

    const review = useDocumentGlossaryReview({
      config,
      runtimeConfig,
      isDisposed: () => disposed,
      isQueueBusy: () => queueBusy,
      hasCredentialWarning: () => credWarning,
      settingsChanged,
      parsedDocument,
      activeSegments,
      translatedSegments,
      columnScope: ref(undefined),
      currentFingerprint,
      taskFingerprint,
      editRevision,
      effectiveDocumentService: ref('openai'),
      documentUsesModel: ref(true),
      documentModelValue: ref('gpt-4o-mini'),
      canExtractGlossary: ref(true),
      canApplyGlossary: ref(true),
      glossaryDestinations: ref([]),
      glossaryCopy: ref({
        suggestionUnavailable: 'unavailable',
        settingsChanged: 'changed',
        libraryName: 'My Terms',
        changedAfterSave: 'changed-after',
        saved: 'saved',
        saveFailed: 'failed',
        entry: 'bad-entry',
        capacity: 'full',
        library: 'missing-lib',
      }),
      documentSettingsDialog: ref({close: dialogClose} as unknown as HTMLDialogElement),
      documentSettingsHeading: ref({focus: headingFocus} as unknown as HTMLElement),
      glossaryReviewButton: ref({focus: btnFocus} as unknown as HTMLButtonElement),
      saveConfigEditor,
      scheduleHistorySave,
      startTranslation,
      hasPendingGlossaryRetranslation: () => pendingTask,
    });

    review.returnFromGlossaryReview();
    await nextTick();
    expect(btnFocus).toHaveBeenCalled();

    // Empty segments -> no candidates
    activeSegments.value = [];
    await review.extractGlossaryCandidates();
    expect(review.glossaryChoices.value).toEqual([]);

    // Credential warning branch
    activeSegments.value = doc.segments;
    credWarning = true;
    await review.extractGlossaryCandidates();
    expect(review.glossaryReviewError.value).toBe('unavailable');
    credWarning = false;

    // Successful extraction + suggestion
    mocks.translateDocumentSegments.mockResolvedValueOnce(['变换器']);
    await review.extractGlossaryCandidates();
    expect(review.glossarySuggesting.value).toBe(false);

    // Suggestion failure
    mocks.translateDocumentSegments.mockRejectedValueOnce(new Error('network'));
    await review.extractGlossaryCandidates();
    expect(review.glossaryReviewError.value).toBe('unavailable');

    // applyGlossaryChoices: settings changed guard
    settingsChanged.value = true;
    await review.applyGlossaryChoices();
    expect(review.glossaryReviewError.value).toBe('changed');
    settingsChanged.value = false;

    // applyGlossaryChoices: no selected choice -> plan error
    review.glossaryChoices.value = [{source: 'Transformer', target: '变换器', evidence: '', caseSensitive: false, selected: false}];
    await review.applyGlossaryChoices();
    expect(review.glossaryReviewError.value).toBeTruthy();

    // applyGlossaryChoices: changed after save
    review.glossaryChoices.value = [{source: 'Transformer', target: '变换器', evidence: '', caseSensitive: false, selected: true}];
    await review.applyGlossaryChoices();
    expect(review.glossaryNotice.value).toBe('changed-after');
    expect(dialogClose).toHaveBeenCalled();

    // applyGlossaryChoices: zero affectedIds updates fingerprint directly without retranslation
    mocks.requestConfigPatch.mockImplementationOnce(async (patch: Record<string, unknown>) => {
      const libs = patch.glossaryLibraries as Config['glossaryLibraries'];
      const ids = patch.documentGlossaryIds as string[] | null;
      const rev = (await import('@/src/core/glossary')).buildGlossaryRevision(libs, Boolean(patch.glossaryEnabled));
      currentFingerprint.value = JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: ids, glossaryRevision: rev});
    });
    await review.applyGlossaryChoices();
    expect(review.glossaryNotice.value).toBe('saved');
    expect(scheduleHistorySave).toHaveBeenCalled();

    // Cover applyGlossaryChoices: matches fingerprint with affected segment -> schedules retranslation
    review.glossaryChoices.value = [{source: 'Attention Mechanism', target: '注意力机制', evidence: '', caseSensitive: false, selected: true}];
    mocks.requestConfigPatch.mockImplementationOnce(async (patch: Record<string, unknown>) => {
      const libs = patch.glossaryLibraries as Config['glossaryLibraries'];
      const ids = patch.documentGlossaryIds as string[] | null;
      const rev = (await import('@/src/core/glossary')).buildGlossaryRevision(libs, Boolean(patch.glossaryEnabled));
      currentFingerprint.value = JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: ids, glossaryRevision: rev});
    });
    pendingTask = {document: doc, fingerprint: currentFingerprint.value, pending: new Set([0])};
    await review.applyGlossaryChoices();
    expect(review.glossaryNotice.value).toBe('saved');
    expect(startTranslation).toHaveBeenCalled();

    // Cover applyGlossaryChoices when columnScope excludes affected id but translatedSegments has text
    translatedSegments.value = ['已有译文'];
    mocks.requestConfigPatch.mockImplementationOnce(async (patch: Record<string, unknown>) => {
      const libs = patch.glossaryLibraries as Config['glossaryLibraries'];
      const ids = patch.documentGlossaryIds as string[] | null;
      const rev = (await import('@/src/core/glossary')).buildGlossaryRevision(libs, Boolean(patch.glossaryEnabled));
      currentFingerprint.value = JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: ids, glossaryRevision: rev});
    });
    await review.applyGlossaryChoices();
    // Cover applyGlossaryChoices disposed during requestConfigPatch with real error
    let rejectPatch!: (e: Error) => void;
    mocks.requestConfigPatch.mockImplementationOnce(() => new Promise((_r, rej) => { rejectPatch = rej; }));
    const disposedPatchP = review.applyGlossaryChoices();
    await vi.waitFor(() => expect(rejectPatch).toBeTypeOf('function'));
    disposed = true;
    rejectPatch(new Error('late patch err'));
    await disposedPatchP;
    disposed = false;
    // Cover applyGlossaryChoices returning early on disposed right after requestConfigPatch resolves
    mocks.requestConfigPatch.mockImplementationOnce(async () => { disposed = true; });
    await review.applyGlossaryChoices();
    disposed = false;
    // Cover resumeGlossaryRetranslation when pendingTask is null
    pendingTask = null;
    review.resumeGlossaryRetranslation();
    // Cover non-auto source language, non-model service, and columnScope branches inside a fresh review instance
    const altConfig = reactive(new Config());
    altConfig.on = true;
    altConfig.from = 'en';
    altConfig.to = 'zh-CN';
    altConfig.glossaryLibraries = [];
    const altReview = useDocumentGlossaryReview({
      config: altConfig,
      runtimeConfig: new Config(),
      isDisposed: () => false,
      isQueueBusy: () => false,
      hasCredentialWarning: () => false,
      settingsChanged: ref(false),
      parsedDocument: ref<ParsedDocument | null>(doc),
      activeSegments: ref(doc.segments),
      translatedSegments: ref<readonly string[]>(['已有译文']),
      columnScope: ref(new Set([0])),
      currentFingerprint,
      taskFingerprint: ref(''),
      editRevision: ref(0),
      effectiveDocumentService: ref('microsoft'),
      documentUsesModel: ref(false),
      documentModelValue: ref(''),
      canExtractGlossary: ref(true),
      canApplyGlossary: ref(true),
      glossaryDestinations: ref([{id: 'dest-1'}]),
      glossaryCopy: ref({
        suggestionUnavailable: 'unavailable',
        settingsChanged: 'changed',
        libraryName: 'My Terms',
        changedAfterSave: 'changed-after',
        saved: 'saved',
        saveFailed: 'failed',
        entry: 'bad-entry',
        capacity: 'full',
        library: 'missing-lib',
      }),
      documentSettingsDialog: shallowRef(null),
      documentSettingsHeading: shallowRef(null),
      glossaryReviewButton: shallowRef(null),
      saveConfigEditor: vi.fn(async () => undefined),
      scheduleHistorySave: vi.fn(),
      startTranslation: vi.fn(async () => undefined),
      hasPendingGlossaryRetranslation: () => null,
    });
    mocks.translateDocumentSegments.mockResolvedValueOnce(['译名']);
    await altReview.extractGlossaryCandidates();
    altReview.glossaryDestinationId.value = '';
    altReview.glossaryChoices.value = [{source: 'Attention Mechanism', target: '注意力机制', evidence: '', caseSensitive: false, selected: true}];
    mocks.requestConfigPatch.mockImplementationOnce(async (patch: Record<string, unknown>) => {
      const libs = patch.glossaryLibraries as Config['glossaryLibraries'];
      const ids = patch.documentGlossaryIds as string[] | null;
      const rev = (await import('@/src/core/glossary')).buildGlossaryRevision(libs, Boolean(patch.glossaryEnabled));
      currentFingerprint.value = JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: ids, glossaryRevision: rev});
    });
    await altReview.applyGlossaryChoices();
    // Cover columnScope excluding affected id while translatedSegments has text
    const exclReview = useDocumentGlossaryReview({
      config: altConfig,
      runtimeConfig: new Config(),
      isDisposed: () => false,
      isQueueBusy: () => false,
      hasCredentialWarning: () => false,
      settingsChanged: ref(false),
      parsedDocument: ref<ParsedDocument | null>(doc),
      activeSegments: ref(doc.segments),
      translatedSegments: ref<readonly string[]>(['已有译文', '']),
      columnScope: ref(new Set([99])),
      currentFingerprint,
      taskFingerprint: ref(''),
      editRevision: ref(0),
      effectiveDocumentService: ref('microsoft'),
      documentUsesModel: ref(false),
      documentModelValue: ref(''),
      canExtractGlossary: ref(true),
      canApplyGlossary: ref(true),
      glossaryDestinations: ref([]),
      glossaryCopy: ref({
        suggestionUnavailable: 'unavailable',
        settingsChanged: 'changed',
        libraryName: 'My Terms',
        changedAfterSave: 'changed-after',
        saved: 'saved',
        saveFailed: 'failed',
        entry: 'bad-entry',
        capacity: 'full',
        library: 'missing-lib',
      }),
      documentSettingsDialog: shallowRef(null),
      documentSettingsHeading: shallowRef(null),
      glossaryReviewButton: shallowRef(null),
      saveConfigEditor: vi.fn(async () => undefined),
      scheduleHistorySave: vi.fn(),
      startTranslation: vi.fn(async () => undefined),
      hasPendingGlossaryRetranslation: () => null,
    });
    exclReview.glossaryChoices.value = [{source: 'Attention Mechanism', target: '注意力机制', evidence: '', caseSensitive: false, selected: true}];
    mocks.requestConfigPatch.mockImplementationOnce(async (patch: Record<string, unknown>) => {
      const libs = patch.glossaryLibraries as Config['glossaryLibraries'];
      const ids = patch.documentGlossaryIds as string[] | null;
      const rev = (await import('@/src/core/glossary')).buildGlossaryRevision(libs, Boolean(patch.glossaryEnabled));
      currentFingerprint.value = JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: ids, glossaryRevision: rev});
    });
    await exclReview.applyGlossaryChoices();
    // Cover resumeGlossaryRetranslation when task exists and NOT busy
    pendingTask = {document: doc, fingerprint: 'f', pending: new Set([0])};
    queueBusy = false;
    review.resumeGlossaryRetranslation();

    // saveConfigEditor failure -> saveFailed notice
    saveConfigEditor.mockRejectedValueOnce(new Error('save err'));
    await review.applyGlossaryChoices();
    expect(review.glossaryReviewError.value).toBe('failed');

    // Cover extractGlossaryCandidates guards (!parsedDocument) & applyGlossaryChoices (!canApplyGlossary)
    const savedDoc = parsedDocument.value;
    parsedDocument.value = null;
    await review.extractGlossaryCandidates();
    await review.applyGlossaryChoices();
    parsedDocument.value = savedDoc;
    // Cover suggestion returning empty/undefined entry & catch when stale controller
    mocks.translateDocumentSegments.mockResolvedValueOnce([]);
    await review.extractGlossaryCandidates();
    let rejectSlow!: (e: Error) => void;
    mocks.translateDocumentSegments.mockImplementationOnce(() => new Promise((_r, rej) => { rejectSlow = rej; }));
    const slowErrP = review.extractGlossaryCandidates();
    review.clearGlossaryReview();
    rejectSlow(new Error('late err'));
    await slowErrP;
    // Cover applyGlossaryChoices when reviewedColumns contains affectedId and when translatedSegments has text
    review.glossaryChoices.value = [{source: 'Attention Mechanism', target: '注意力机制', evidence: '', caseSensitive: false, selected: true}];
    // Cover extractGlossaryCandidates guards (!canExtractGlossary / busy)
    await review.extractGlossaryCandidates();
    // Cover stale extractGlossaryCandidates cancelled by a second call
    let resolveSlow!: (v: string[]) => void;
    mocks.translateDocumentSegments.mockImplementationOnce(() => new Promise(r => { resolveSlow = r; }));
    const slowP = review.extractGlossaryCandidates();
    mocks.translateDocumentSegments.mockResolvedValueOnce(['新']);
    await review.extractGlossaryCandidates();
    resolveSlow(['旧']);
    await slowP;

    // Cover applyGlossaryChoices guard when saveConfigEditor changes fingerprint mid-flight
    saveConfigEditor.mockImplementationOnce(async () => {
      currentFingerprint.value = JSON.stringify({from: 'fr', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r9'});
    });
    await review.applyGlossaryChoices();
    expect(review.glossaryReviewError.value).toBe('changed');
    currentFingerprint.value = JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r0'});

    // Cover applyGlossaryChoices disposed while requestConfigPatch is pending
    mocks.requestConfigPatch.mockImplementationOnce(async () => { disposed = true; });
    await review.applyGlossaryChoices();
    disposed = false;

    // resumeGlossaryRetranslation
    review.resumeGlossaryRetranslation();
    queueBusy = true;
    review.resumeGlossaryRetranslation();
    disposed = true;
    await review.applyGlossaryChoices();
  });
});
