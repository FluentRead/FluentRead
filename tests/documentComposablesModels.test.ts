/**
 * @file tests/documentComposablesModels.test.ts
 * 文件职责：为文档翻译工作台的 5 个纯模型模块与 5 个轻量 composable 提供 100% 四维覆盖率单元测试。
 * 主要内容：覆盖 documentAppearance、documentStructuredView、documentModelOverrides、documentOutlineBuilder、documentRequestEvidence、useDocumentSettingsModel、useDocumentFocusAndMenus、useDocumentReadingPriority、useDocumentTranslationBatch 与 useDocumentBatchQueue。
 * 模块边界：通过受控 Config、Fake Timers 与模拟 DOM 引用隔离测试，不访问真实浏览器存储或网络。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {reactive, ref} from 'vue';
import {Config} from '@/src/core/config/model';
import {featureServiceDefinitions} from '@/src/core/config/featureServices';
import * as featureModels from '@/src/core/config/featureModels';
import {parseDocument, type DocumentQueueItem, type EpubTocItem, type ParsedDocument} from '@/src/app/document-translation/workspaceApi';
import {
  APPEARANCE_STORAGE_KEY,
  readSavedAppearance,
  writeSavedAppearance,
} from '@/src/app/document-translation/model/documentAppearance';
import {
  buildInitialJsonExpandedPaths,
  buildSubtitleDisplayRows,
  delimitedCellCoord,
  docxRunClasses,
} from '@/src/app/document-translation/model/documentStructuredView';
import {
  buildDocumentConfigPatch,
  mergeChangedDocumentFeatureModels,
  mergeChangedDocumentModelMapping,
  sameDocumentFeatureModels,
  sameDocumentModelMapping,
} from '@/src/app/document-translation/model/documentModelOverrides';
import {buildDocumentOutlineRows} from '@/src/app/document-translation/model/documentOutlineBuilder';
import {
  compatibleTranslationSettings,
  computeDocumentRequestEvidence,
  documentFailureSummary,
  requestEvidenceKindLabel,
} from '@/src/app/document-translation/model/documentRequestEvidence';
import {useDocumentSettingsModel} from '@/src/app/document-translation/composables/useDocumentSettingsModel';
import {useDocumentFocusAndMenus} from '@/src/app/document-translation/composables/useDocumentFocusAndMenus';
import {useDocumentReadingPriority} from '@/src/app/document-translation/composables/useDocumentReadingPriority';
import {computeViewportWindowSegmentIds, createViewportJitScheduler, useDocumentTranslationBatch} from '@/src/app/document-translation/composables/useDocumentTranslationBatch';
import {useDocumentBatchQueue} from '@/src/app/document-translation/composables/useDocumentBatchQueue';

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {sendMessage: vi.fn(), getManifest: () => ({version: '1.0.0'})},
    extension: {inIncognitoContext: false},
    tabs: {create: vi.fn(async () => undefined)},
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

const id = (v: string) => v;

function makePdfDoc(pageCount = 2): ParsedDocument {
  return {
    fileName: 'paper.pdf',
    format: 'pdf',
    segments: [
      {id: 0, source: 'Page 1 A'},
      {id: 1, source: 'Page 1 B'},
      {id: 2, source: 'Page 2 A'},
    ],
    binary: {
      kind: 'pdf',
      bytes: new Uint8Array([1]),
      pages: [
        {pageNumber: 1, width: 600, height: 800, items: [], segmentIndexes: [0, 0, 1]},
        ...(pageCount > 1 ? [{pageNumber: 2, width: 600, height: 800, items: [], segmentIndexes: [2]}] : []),
      ],
    },
  } as unknown as ParsedDocument;
}

function makeQueueItem(overrides: Partial<DocumentQueueItem> = {}): DocumentQueueItem {
  const doc = parseDocument('note.txt', 'Hello\n\nWorld');
  return {
    id: 1,
    name: 'note.txt',
    mimeType: 'text/plain',
    bytes: new Uint8Array([1, 2]),
    document: doc,
    translations: ['', ''],
    confirmedTranslationIds: [],
    revision: 0,
    savedRevision: 0,
    downloaded: 0,
    state: 'ready',
    fingerprint: '{"from":"en","to":"zh-CN"}',
    ...overrides,
  } as DocumentQueueItem;
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('documentAppearance', () => {
  it('reads defaults, valid themes/layouts/fonts, fallbacks, and handles storage errors', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, val: string) => { store.set(key, val); },
    });

    expect(readSavedAppearance()).toEqual({bilingualLayout: 'split', readingTheme: 'auto', fontFamily: 'sans'});

    writeSavedAppearance({bilingualLayout: 'stacked', readingTheme: 'light', fontFamily: 'serif'});
    expect(readSavedAppearance()).toEqual({bilingualLayout: 'stacked', readingTheme: 'light', fontFamily: 'serif'});

    for (const theme of ['sepia', 'green', 'dark'] as const) {
      store.set(APPEARANCE_STORAGE_KEY, JSON.stringify({bilingualLayout: 'split', readingTheme: theme, fontFamily: 'sans'}));
      expect(readSavedAppearance().readingTheme).toBe(theme);
    }

    store.set(APPEARANCE_STORAGE_KEY, JSON.stringify({bilingualLayout: 'other', readingTheme: 'unknown', fontFamily: 'mono'}));
    expect(readSavedAppearance()).toEqual({bilingualLayout: 'split', readingTheme: 'auto', fontFamily: 'sans'});

    store.set(APPEARANCE_STORAGE_KEY, '{bad-json');
    expect(readSavedAppearance()).toEqual({bilingualLayout: 'split', readingTheme: 'auto', fontFamily: 'sans'});

    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('quota'); },
    });
    expect(readSavedAppearance()).toEqual({bilingualLayout: 'split', readingTheme: 'auto', fontFamily: 'sans'});
    expect(() => writeSavedAppearance({bilingualLayout: 'split', readingTheme: 'auto', fontFamily: 'sans'})).not.toThrow();
  });
});

describe('documentStructuredView', () => {
  it('formats DOCX run classes, delimited cell coords, JSON expanded paths, and subtitle display rows', () => {
    expect(docxRunClasses({text: 'a', bold: true, italic: false, underline: true, strike: true, code: true})).toEqual({
      'docx-run-bold': true,
      'docx-run-italic': false,
      'docx-run-underline': true,
      'docx-run-strike': true,
      'docx-run-code': true,
    });
    expect(delimitedCellCoord({row: 0, column: 2, raw: 'x', translation: '', translatable: true, selected: true, isNumeric: false, isFormula: false})).toBe('R1C3');

    expect([...buildInitialJsonExpandedPaths(null)]).toEqual(['$']);
    expect([...buildInitialJsonExpandedPaths({format: 'txt', segments: []} as unknown as ParsedDocument)]).toEqual(['$']);
    expect([...buildInitialJsonExpandedPaths({format: 'json', segments: [], jsonValue: [1, 2]} as unknown as ParsedDocument)]).toEqual(['$']);
    expect([...buildInitialJsonExpandedPaths({format: 'json', segments: [], jsonValue: undefined} as unknown as ParsedDocument)]).toEqual(['$']);
    const jsonDoc = {
      format: 'json',
      segments: [],
      jsonValue: {alpha: 1, 'bad-key': 2, b: 3, c: 4, d: 5, e: 6, f: 7, g: 8, h: 9, i: 10, j: 11},
    } as unknown as ParsedDocument;
    const expanded = buildInitialJsonExpandedPaths(jsonDoc);
    expect(expanded.has('$.alpha')).toBe(true);
    expect(expanded.has('$["bad-key"]')).toBe(true);
    expect(expanded.has('$.j')).toBe(false);

    const rows = [
      {index: 0, source: 'Hello', translation: '你好', timeStart: '00:00:01', timeEnd: '00:00:03'},
      {index: 1, source: 'Same', translation: 'Same', timeStart: '00:00:04', timeEnd: '00:00:06'},
      {index: 2, source: 'Untranslated', translation: '', timeStart: '00:00:07', timeEnd: '00:00:09'},
      {index: 3, source: '<i>Rich</i>', translation: '<b>富</b>', timeStart: '00:00:10', timeEnd: '00:00:12'},
    ];
    const cues = new Map<number, {actor?: string; style?: string}>([[0, {actor: 'Alice', style: 'Default'}]]);
    const translated = buildSubtitleDisplayRows(rows, 'ass', cues, 'translated', v => v.replace(/<[^>]+>/gu, ''));
    expect(translated[0]).toMatchObject({showSource: false, showTranslation: true, speaker: 'Alice', style: 'Default'});
    expect(translated[1]).toMatchObject({showSource: true, showTranslation: false, speaker: '', style: ''});
    expect(translated[2]).toMatchObject({showSource: false, showTranslation: true, translationRuns: []});
    expect(translated[3].sourceRuns.length).toBeGreaterThan(0);

    expect(buildSubtitleDisplayRows(
      [{index: 0, source: 'Plain', translation: '译文', timeStart: '00:00:00', timeEnd: '00:00:01'}],
      'srt',
      undefined,
      'bilingual',
      v => v,
    )[0].translationRuns).toEqual([{text: '译文'}]);
    expect(buildSubtitleDisplayRows(
      [{index: 0, source: 'Plain', translation: 'Same', timeStart: '00:00:00', timeEnd: '00:00:01'}],
      'srt',
      undefined,
      'bilingual',
      v => v,
    )[0].showTranslation).toBe(true);
    expect(buildSubtitleDisplayRows(
      [{index: 0, source: 'Plain', translation: '<i></i>', timeStart: '00:00:00', timeEnd: '00:00:01'}],
      'srt',
      undefined,
      'bilingual',
      v => v,
    )[0].translationRuns).toEqual([{text: '<i></i>'}]);
    const sourceOnly = buildSubtitleDisplayRows(
      [{index: 0, source: '', translation: '译文', timeStart: '00:00:00', timeEnd: '00:00:01'}],
      'srt',
      undefined,
      'source',
      v => v,
    );
    expect(sourceOnly[0]).toMatchObject({showSource: true, showTranslation: false, sourceRuns: [{text: ''}]});
    expect(sourceOnly[0].translationRuns).toEqual([{text: '译文'}]);
  });
});

describe('documentModelOverrides', () => {
  it('compares, merges, and builds config patches including deletions and featureModels', () => {
    expect(sameDocumentModelMapping({a: '1'}, {a: '1'})).toBe(true);
    expect(sameDocumentModelMapping({a: '1'}, {a: '2'})).toBe(false);
    expect(mergeChangedDocumentModelMapping({a: 'latest', b: 'keep'}, {a: 'prev', c: 'del'}, {a: 'next'})).toEqual({
      a: 'next',
      b: 'keep',
    });
    expect(sameDocumentFeatureModels(undefined, {document: {}})).toBe(true);
    expect(sameDocumentFeatureModels({document: {x: '1'}}, undefined)).toBe(false);

    expect(mergeChangedDocumentFeatureModels(undefined, undefined, undefined)).toEqual({});
    expect(mergeChangedDocumentFeatureModels(
      {document: {a: '1'}},
      {document: {a: '1'}},
      {document: {a: '2'}},
    )).toEqual({document: {a: '2'}});
    expect(mergeChangedDocumentFeatureModels(
      {document: {a: '1'}},
      {document: {a: '1'}},
      {document: {}},
    )).toEqual({});

    const prev = new Config();
    const auth = new Config();
    const next = new Config();
    expect(buildDocumentConfigPatch(next, prev, auth)).toEqual({});

    next.from = 'en';
    next.to = 'ja';
    next.documentService = 'openai';
    next.documentTranslateImages = !prev.documentTranslateImages;
    next.documentGlossaryIds = ['g1'];
    next.documentModel = {...next.documentModel, openai: 'gpt-4o'};
    next.documentCustomModel = {...next.documentCustomModel, openai: 'custom-m'};
    next.featureModels = {document: {openai: 'gpt-4.1'}};
    const patch = buildDocumentConfigPatch(next, prev, auth);
    expect(patch).toMatchObject({
      from: 'en',
      to: 'ja',
      documentService: 'openai',
      documentTranslateImages: !prev.documentTranslateImages,
      documentGlossaryIds: ['g1'],
      documentModel: {openai: 'gpt-4o'},
      documentCustomModel: {openai: 'custom-m'},
      featureModels: {document: {openai: 'gpt-4.1'}},
    });

    const nullGlossary = new Config();
    nullGlossary.documentGlossaryIds = null;
    expect(buildDocumentConfigPatch(nullGlossary, next, auth).documentGlossaryIds).toBeNull();
  });
});

describe('documentOutlineBuilder', () => {
  it('builds outline rows for JSON, subtitle, rich, DOCX, and ePub nested TOC', () => {
    const jsonRows = buildDocumentOutlineRows({
      isJsonDocument: true,
      isSubtitleDocument: false,
      isEpubDocument: false,
      isDocxDocument: false,
      translating: false,
      readerPage: 2,
      epubChapterIndex: 0,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'source',
      documentOutline: [],
      jsonOutlineEntries: [
        {path: '$.a', key: 'a', page: 1, startSegmentIndex: 0, completed: 1, total: 1},
        {path: '$.b', key: 'b', page: 2, startSegmentIndex: 1, completed: 0, total: 1},
        {path: '$.c', key: 'c', page: 2, startSegmentIndex: 2, completed: 0, total: 1},
      ],
      subtitleTimelineBuckets: [],
      epubChapters: [],
      epubNestedToc: [],
      parsedDocument: null,
      settledTranslations: [],
    });
    expect(jsonRows[1].current).toBe(true);
    expect(jsonRows[2].current).toBe(false);
    expect(jsonRows[0].coverage).toEqual({completed: 1, total: 1});

    const jsonTranslating = buildDocumentOutlineRows({
      isJsonDocument: true,
      isSubtitleDocument: false,
      isEpubDocument: false,
      isDocxDocument: false,
      translating: true,
      readerPage: 1,
      epubChapterIndex: 0,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'source',
      documentOutline: [],
      jsonOutlineEntries: [{path: '$.a', key: 'a', page: 1, startSegmentIndex: 0, completed: 0, total: 1}],
      subtitleTimelineBuckets: [],
      epubChapters: [],
      epubNestedToc: [],
      parsedDocument: null,
      settledTranslations: [],
    });
    expect(jsonTranslating[0].coverage).toBeUndefined();

    expect(buildDocumentOutlineRows({
      isJsonDocument: false,
      isSubtitleDocument: true,
      isEpubDocument: false,
      isDocxDocument: false,
      translating: false,
      readerPage: 1,
      epubChapterIndex: 0,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'source',
      documentOutline: [],
      jsonOutlineEntries: [],
      subtitleTimelineBuckets: [{id: 'b0', label: '00:00', page: 1, firstSegmentId: 0, completed: 0, total: 1}],
      epubChapters: [],
      epubNestedToc: [],
      parsedDocument: null,
      settledTranslations: [],
    })).toEqual([]);

    const subRows = buildDocumentOutlineRows({
      isJsonDocument: false,
      isSubtitleDocument: true,
      isEpubDocument: false,
      isDocxDocument: false,
      translating: true,
      readerPage: 2,
      epubChapterIndex: 0,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'source',
      documentOutline: [],
      jsonOutlineEntries: [],
      subtitleTimelineBuckets: [
        {id: 'b0', label: '00:00', page: 1, firstSegmentId: 0, completed: 1, total: 1},
        {id: 'b1', label: '05:00', page: 2, firstSegmentId: 10, completed: 0, total: 2},
      ],
      epubChapters: [],
      epubNestedToc: [],
      parsedDocument: null,
      settledTranslations: [],
    });
    expect(subRows[1]).toMatchObject({current: true, coverage: undefined});

    const subIdle = buildDocumentOutlineRows({
      isJsonDocument: false,
      isSubtitleDocument: true,
      isEpubDocument: false,
      isDocxDocument: false,
      translating: false,
      readerPage: 1,
      epubChapterIndex: 0,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'source',
      documentOutline: [],
      jsonOutlineEntries: [],
      subtitleTimelineBuckets: [
        {id: 'b0', label: '00:00', page: 1, firstSegmentId: 0, completed: 1, total: 1},
        {id: 'b1', label: '05:00', page: 2, firstSegmentId: 10, completed: 0, total: 2},
      ],
      epubChapters: [],
      epubNestedToc: [],
      parsedDocument: null,
      settledTranslations: [],
    });
    expect(subIdle[0].coverage).toEqual({completed: 1, total: 1});

    const richRows = buildDocumentOutlineRows({
      isJsonDocument: false,
      isSubtitleDocument: false,
      isEpubDocument: false,
      isDocxDocument: false,
      translating: false,
      readerPage: 1,
      epubChapterIndex: 0,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'translated',
      documentOutline: [
        {index: 0, level: 1, source: 'Intro', translation: '简介'},
        {index: 1, level: 2, source: 'Body', translation: ''},
      ],
      jsonOutlineEntries: [],
      subtitleTimelineBuckets: [],
      epubChapters: [],
      epubNestedToc: [],
      parsedDocument: null,
      settledTranslations: [],
    });
    expect(richRows[0]).toMatchObject({label: '简介', current: true});
    expect(richRows[1]).toMatchObject({label: 'Body', current: false});

    const epubDoc = {
      format: 'epub',
      segments: [
        {id: 0, source: 'Chapter One'},
        {id: 1, source: 'Details'},
        {id: 2, source: 'Chapter Two'},
      ],
    } as unknown as ParsedDocument;

    const epubRows = buildDocumentOutlineRows({
      isJsonDocument: false,
      isSubtitleDocument: false,
      isEpubDocument: true,
      isDocxDocument: false,
      translating: false,
      readerPage: 1,
      epubChapterIndex: 1,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'translated',
      documentOutline: [
        {index: 0, level: 1, source: 'Chapter Two', translation: '第二章'},
        {index: 1, level: 2, source: 'Extra', translation: '额外'},
      ],
      jsonOutlineEntries: [],
      subtitleTimelineBuckets: [],
      epubChapters: [
        {title: 'Ch1', segmentOffset: 0, segmentCount: 2},
        {title: 'Chapter Two', segmentOffset: 2, segmentCount: 1},
        {title: 'Empty', segmentOffset: 3, segmentCount: 0},
      ],
      epubNestedToc: [
        {id: 'orphan', title: 'Orphan', chapterIndex: -1, level: 1, fragment: '', href: 'orphan.xhtml'},
        {id: 'ch1', title: 'Chapter One', chapterIndex: 0, level: 1, fragment: 'top', href: 'ch1.xhtml#top'},
        {id: 'sub', title: 'Sub', chapterIndex: 0, level: 2, fragment: 'sub', href: 'ch1.xhtml#sub'},
      ],
      parsedDocument: epubDoc,
      settledTranslations: ['第一章', '', '第二章'],
    });
    expect(epubRows.some(r => r.label === 'Sub' && r.fragment === 'sub')).toBe(true);
    expect(epubRows.some(r => r.label === '额外')).toBe(true);
    expect(epubRows.find(r => r.title === 'Empty')?.coverage).toBeUndefined();

    // Also test sub-TOC item with undefined level & empty fragment
    const epubSubDefaults = buildDocumentOutlineRows({
      isJsonDocument: false,
      isSubtitleDocument: false,
      isEpubDocument: true,
      isDocxDocument: false,
      translating: true,
      readerPage: 1,
      epubChapterIndex: 0,
      activeRichHeadingIndex: 0,
      richOutlineLanguage: 'source',
      documentOutline: [],
      jsonOutlineEntries: [],
      subtitleTimelineBuckets: [],
      epubChapters: [{title: 'Ch1', segmentOffset: 0, segmentCount: 1}],
      epubNestedToc: [
        {id: 'root', title: 'Root', chapterIndex: 0, level: 1, fragment: '', href: 'ch1.xhtml'},
        {id: 'child', title: 'Child', chapterIndex: 0, fragment: '', href: 'ch1.xhtml'} as unknown as EpubTocItem,
      ],
      parsedDocument: epubDoc,
      settledTranslations: [],
    });
    expect(epubSubDefaults[1]).toMatchObject({level: 2, fragment: undefined});
  });
});

describe('documentRequestEvidence', () => {
  it('computes evidence items, glossary counts, failure summaries, kind labels, and compatible settings', () => {
    expect(computeDocumentRequestEvidence(null)).toBeNull();

    const libraries = [
      {
        id: 'lib1',
        name: 'Tech',
        enabled: true,
        sourceLanguage: 'en',
        targetLanguage: 'zh-CN',
        domains: [],
        entries: Array.from({length: 10}, (_, i) => ({source: `term${i}`, target: `术语${i}`, caseSensitive: false})),
      },
    ];
    const segments = [
      {id: 0, source: 'term0 term0 term1 term2 term3 term4 term5 term6 term7 term8 term9', contextLabel: ''},
    ];
    const evidence = computeDocumentRequestEvidence({
      segments,
      discourseContext: JSON.stringify({
        version: 1,
        section: 'Intro',
        position: 'p1',
        evidence: [
          null,
          [],
          {kind: 'invalid', blockId: 'b', section: 's', position: 'p', source: 'x'},
          {kind: 'definition', blockId: 'b1', section: 's1', position: 'p1', source: 'def', translation: '定义'},
          {kind: 'nearby', blockId: 'b2', section: 's2', position: 'p2', source: 'near', translation: ''},
        ],
      }),
      enableAIContext: true,
      sourceLanguage: 'en',
      targetLanguage: 'zh-CN',
      glossaryIds: null,
      glossaryEnabled: true,
      glossarySupported: true,
      glossaryLibraries: libraries as unknown as Config['glossaryLibraries'],
    })!;
    expect(evidence.section).toBe('Intro');
    expect(evidence.positions).toContain('p1');
    expect(evidence.contextItems).toHaveLength(2);
    expect(evidence.contextItems[0].translation).toBe('定义');
    expect(evidence.contextItems[1].translation).toBeUndefined();
    expect(evidence.glossaryTermCount).toBe(10);
    expect(evidence.omittedGlossaryTerms).toBe(2);
    expect(evidence.glossaryTerms[0].source).toBe('term0');
    expect(evidence.glossaryTerms[0].occurrences).toBe(2);

    // Invalid JSON, non-object JSON, wrong version, generic section, array positions
    expect(computeDocumentRequestEvidence({
      segments: [{id: 0, source: 'plain'}],
      discourseContext: '{invalid',
      enableAIContext: false,
      sourceLanguage: 'en',
      targetLanguage: 'zh-CN',
      glossaryIds: [],
      glossaryEnabled: false,
      glossarySupported: false,
      glossaryLibraries: [],
    })!.contextItems).toEqual([]);

    expect(computeDocumentRequestEvidence({
      segments: [{id: 0, source: 'plain'}],
      discourseContext: '[]',
      enableAIContext: false,
      sourceLanguage: 'en',
      targetLanguage: 'zh-CN',
      glossaryIds: [],
      glossaryEnabled: true,
      glossarySupported: true,
      glossaryLibraries: [{id: 'x', name: 'Other', enabled: false, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: [], entries: []}] as unknown as Config['glossaryLibraries'],
    })!.contextItems).toEqual([]);

    expect(computeDocumentRequestEvidence({
      segments: [{id: 0, source: 'plain'}],
      discourseContext: JSON.stringify({version: 2, section: 'x'}),
      enableAIContext: false,
      sourceLanguage: 'en',
      targetLanguage: 'zh-CN',
      glossaryIds: [],
      glossaryEnabled: false,
      glossarySupported: true,
      glossaryLibraries: [],
    })!.section).toBe('');

    expect(computeDocumentRequestEvidence({
      segments: [{id: 0, source: 'plain', contextLabel: 'Sec 1'}],
      discourseContext: JSON.stringify({version: 1, section: 'document', positions: ['  ', 'p2']}),
      enableAIContext: true,
      sourceLanguage: 'en',
      targetLanguage: 'zh-CN',
      glossaryIds: [],
      glossaryEnabled: false,
      glossarySupported: true,
      glossaryLibraries: [],
    })!.positions).toContain('p2');

    // Library entry with surrounding whitespace is normalized by resolveGlossaryEntries -> unmatched raw entry branch
    expect(computeDocumentRequestEvidence({
      segments: [{id: 0, source: 'alpha'}],
      discourseContext: undefined,
      enableAIContext: true,
      sourceLanguage: 'en',
      targetLanguage: 'zh-CN',
      glossaryIds: null,
      glossaryEnabled: true,
      glossarySupported: true,
      glossaryLibraries: [
        {id: 'lib-w', name: 'W', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: [], entries: [{source: '  alpha  ', target: 'α', caseSensitive: false}]},
      ] as unknown as Config['glossaryLibraries'],
    })!.glossaryTermCount).toBe(0);
    // Ineligible library candidate branch
    expect(computeDocumentRequestEvidence({
      segments: [{id: 0, source: 'alpha'}],
      discourseContext: JSON.stringify({version: 1, section: 'document', positions: ['p']}),
      enableAIContext: true,
      sourceLanguage: 'en',
      targetLanguage: 'zh-CN',
      glossaryIds: null,
      glossaryEnabled: true,
      glossarySupported: true,
      glossaryLibraries: [
        {id: 'lib-a', name: 'A', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: [], entries: [{source: 'alpha', target: 'α', caseSensitive: false}]},
        {id: 'lib-b', name: 'B', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-CN', domains: ['other.example'], entries: [{source: 'alpha', target: 'α', caseSensitive: false}]},
      ] as unknown as Config['glossaryLibraries'],
    })!.glossaryTermCount).toBe(1);

    // Failure summaries
    expect(documentFailureSummary('something weird', id)).toBe('document.translationRecovery.interrupted');
    expect(documentFailureSummary('400 bad request', id)).toBe('document.translationRecovery.unavailable');
    expect(documentFailureSummary('HTTP 429 rate limit', id)).toContain('translationStats.errorKind.');

    // Evidence kind labels
    expect(requestEvidenceKindLabel('definition', id)).toBe('document.requestEvidence.kind.definition');
    expect(requestEvidenceKindLabel('nearby', id)).toBe('document.requestEvidence.kind.nearby');
    expect(requestEvidenceKindLabel('section_opening', id)).toBe('document.requestEvidence.kind.sectionOpening');
    expect(requestEvidenceKindLabel('previous_machine', id)).toBe('document.requestEvidence.kind.previousMachine');
    expect(requestEvidenceKindLabel('user_confirmed', id)).toBe('document.requestEvidence.kind.userConfirmed');

    // Compatible settings
    expect(compatibleTranslationSettings('raw', 'raw')).toBe(true);
    expect(compatibleTranslationSettings('raw', 'diff')).toBe(false);
    expect(compatibleTranslationSettings('[]', '{}')).toBe(false);
    expect(compatibleTranslationSettings(
      JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r1', documentAIContext: false, service: 'a', compositeConnection: 'c1'}),
      JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r1', documentAIContext: false, service: 'b', compositeConnection: 'c1'}),
    )).toBe(true);
    expect(compatibleTranslationSettings(
      JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r1', documentAIContext: false, service: 'a', compositeConnection: 'c1'}),
      JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r1', documentAIContext: false, service: 'a', compositeConnection: 'c2'}),
    )).toBe(false);
    expect(compatibleTranslationSettings(
      JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r1', documentAIContext: false, service: 'a', compositeConnection: 'c1'}),
      JSON.stringify({from: 'en', to: 'zh-CN', glossaryIds: null, glossaryRevision: 'r1', documentAIContext: false, service: 'a', compositeConnection: 'c1'}),
    )).toBe(true);
  });
});

describe('useDocumentSettingsModel', () => {
  it('derives labels, model overrides, AI context, glossary support, and credential warnings', () => {
    const config = reactive(new Config());
    config.service = 'openai';
    config.model = {...config.model, openai: 'gpt-4o-mini'};
    config.customOpenAIProviders = [{id: 'custom-1', name: 'MyCustom', endpoint: 'https://x.test', models: []}];
    config.compositeTranslationProviders = [{id: 'composite:comp-1', name: 'MyComp', services: ['openai']} as unknown as Config['compositeTranslationProviders'][number]];
    const serviceOptions = ref([{value: 'openai', label: 'OpenAI'}]);
    const aiOverride = ref<boolean | null>(null);
    const clearRequestEvidence = vi.fn();

    const docDef = featureServiceDefinitions.find(d => d.id === 'document')!;
    const model = useDocumentSettingsModel({
      config,
      documentFeatureDefinition: docDef,
      serviceOptions,
      documentAIContextOverride: aiOverride,
      clearRequestEvidence,
      t: (k, p) => p ? `${k}:${JSON.stringify(p)}` : k,
      translateLegacy: v => v,
    });

    expect(model.followDefaultLabel.value).toContain('OpenAI');
    expect(model.documentDefaultModelLabel.value).toContain('gpt-4o-mini');
    model.selectedDocumentModelSelection.value = 'gpt-4o';
    expect(model.selectedDocumentModel.value).toBe('gpt-4o');
    model.selectedDocumentModel.value = 'gpt-4.1';
    expect(model.documentModelValue.value).toBe('gpt-4.1');

    model.documentAIContextPreference.value = true;
    expect(aiOverride.value).toBe(true);
    expect(clearRequestEvidence).toHaveBeenCalledTimes(1);

    // Custom OpenAI provider without model
    config.documentService = 'custom-1';
    expect(model.unavailableDocumentServiceLabel.value).toBe('MyCustom');
    expect(model.documentIsCustomOpenAIProvider.value).toBe(true);
    expect(model.credentialWarning.value).toContain('自定义服务');

    // Composite provider label fallback & serviceOptions miss fallback
    config.service = 'unknown-svc';
    serviceOptions.value = [];
    expect(model.followDefaultLabel.value).toContain('unknown-svc');
    config.documentService = 'composite:comp-1';
    expect(model.unavailableDocumentServiceLabel.value).toBe('MyComp');
    expect(model.documentSupportsGlossary.value).toBe(true);

    // Disabled service message
    config.disabledTranslationServices = ['composite:comp-1'];
    expect(model.documentServiceUnavailableMessage.value).toBe('settings.services.library.serviceDisabledMessage');
    expect(model.credentialWarning.value).toBe('settings.services.library.serviceDisabledMessage');

    // Standard service using model without configured model -> warning
    config.disabledTranslationServices = [];
    config.documentService = 'openai';
    config.model = {...config.model, openai: ''};
    config.customModel = {...config.customModel, openai: ''};
    config.documentModel = {...config.documentModel, openai: ''};
    config.documentCustomModel = {...config.documentCustomModel, openai: ''};
    config.featureModels = {document: {}};
    expect(model.documentDefaultModelLabel.value).toBe('featureModels.useProviderDefault');
    expect(model.documentModelValue.value).toBeTruthy();

    // Unknown catalog label fallback & non-model service
    config.documentService = 'missing-service';
    expect(model.unavailableDocumentServiceLabel.value).toBe('missing-service');
    config.documentService = 'microsoft';
    expect(model.documentUsesModel.value).toBe(false);
    expect(model.activeDocumentModels.value).toBe(config.documentModel);
    expect(model.activeDocumentCustomModels.value).toBe(config.documentCustomModel);
    // Cover documentAIContextSupported / Enabled with composite provider & override
    aiOverride.value = null;
    expect(typeof model.documentAIContextPreference.value).toBe('boolean');
    expect(typeof model.documentAIContextSupported.value).toBe('boolean');
    expect(typeof model.documentAIContextEnabled.value).toBe('boolean');
    // Cover empty followDefaultLabel (no name)
    config.service = '';
    expect(model.followDefaultLabel.value).toBe('featureServices.followDefault');
    // Cover standard model service missing model warning & getMissingCredentialMessage branch
    config.documentService = 'newapi';
    config.model = {...config.model, newapi: ''};
    config.customModel = {...config.customModel, newapi: ''};
    config.documentModel = {...config.documentModel, newapi: ''};
    config.documentCustomModel = {...config.documentCustomModel, newapi: ''};
    config.featureModels = {document: {}};
    config.customOpenAIProviders = [];
    expect(model.selectedCustomOpenAIProvider.value).toBeUndefined();
    expect(model.credentialWarning.value).toContain('API Key');
    // Cover documentService = 'microsoft' (non-model service) with empty default model
    config.documentService = 'microsoft';
    config.service = 'microsoft';
    expect(model.documentUsesModel.value).toBe(false);
    expect(model.documentSupportsGlossary.value).toBe(true);
    expect(model.documentAIContextSupported.value).toBe(false);
    expect(model.documentAIContextEnabled.value).toBe(false);
    // Cover documentService = 'openai' with AI context supported & disabled/enabled
    config.documentService = 'openai';
    config.service = 'openai';
    config.model = {...config.model, openai: 'gpt-4o'};
    config.documentModel = {...config.documentModel, openai: 'gpt-4o'};
    config.documentCustomModel = {...config.documentCustomModel, openai: ''};
    config.token = {...config.token, openai: ''};
    aiOverride.value = true;
    expect(model.documentAIContextSupported.value).toBe(true);
    expect(model.documentAIContextEnabled.value).toBe(true);
    aiOverride.value = false;
    expect(model.documentAIContextEnabled.value).toBe(false);
    expect(model.activeDocumentModels.value).toBe(config.documentModel);
    expect(model.activeDocumentCustomModels.value).toBe(config.documentCustomModel);
    // Cover documentService === '' falling back to config.service
    config.documentService = '';
    expect(model.effectiveDocumentService.value).toBe('openai');
    expect(model.activeDocumentModels.value).toBe(config.model);
    expect(model.activeDocumentCustomModels.value).toBe(config.customModel);
    expect(model.credentialWarning.value).toBeTruthy();
    // Cover documentService = 'openai' with explicit documentModel & documentCustomModel
    config.documentService = 'openai';
    config.documentModel = {...config.documentModel, openai: 'custom-model'};
    config.documentCustomModel = {...config.documentCustomModel, openai: 'my-doc-model'};
    config.model = {...config.model, openai: ''};
    config.customModel = {...config.customModel, openai: ''};
    config.featureModels = {document: {}};
    expect(model.selectedDocumentModel.value).toBe('custom-model');
    // Cover documentService === '' with chatgptPlan (unavailable message takes precedence)
    config.documentService = '';
    config.service = 'chatgptPlan';
    config.model = {...config.model, chatgptPlan: ''};
    config.customModel = {...config.customModel, chatgptPlan: ''};
    config.featureModels = {document: {}};
    expect(model.documentModelOptions.value).toEqual([]);
    expect(model.selectedDocumentModel.value).toBe('');
    expect(model.credentialWarning.value).toContain('ChatGPT');
    // Cover non-custom model service with empty available models -> missing model warning
    const emptyModelsSpy = vi.spyOn(featureModels, 'getAvailableServiceModels').mockReturnValue([]);
    config.documentService = 'openai';
    config.service = 'openai';
    config.model = {...config.model, openai: ''};
    config.customModel = {...config.customModel, openai: ''};
    config.documentModel = {...config.documentModel, openai: ''};
    config.documentCustomModel = {...config.documentCustomModel, openai: ''};
    config.featureModels = {document: {}};
    expect(model.credentialWarning.value).toContain('文档翻译模型尚未配置');
    emptyModelsSpy.mockRestore();
    // Also cover custom OpenAI provider with configured model returning empty string
    config.customOpenAIProviders = [{id: 'custom-1', name: 'C', endpoint: 'https://x.test', models: []}];
    config.documentService = 'custom-1';
    expect(model.credentialWarning.value).toContain('自定义服务');
    // Cover composite provider with AI context enabled/disabled
    config.documentService = 'composite:comp-1';
    config.compositeTranslationProviders = [{id: 'composite:comp-1', name: 'MyComp', services: ['openai']} as unknown as Config['compositeTranslationProviders'][number]];
    expect(model.documentSupportsGlossary.value).toBe(true);
    expect(typeof model.documentAIContextSupported.value).toBe('boolean');
  });
});

describe('useDocumentFocusAndMenus', () => {
  it('handles menus, outside pointers, focus/fullscreen, keyboard shortcuts, and taskbar toast timers', () => {
    vi.useFakeTimers();
    const insideTranslate = {contains: (node: Node) => node === insideTranslate} as unknown as HTMLElement;
    const insideDownload = {contains: (node: Node) => node === insideDownload} as unknown as HTMLElement;
    const sidebarOpen = ref(false);
    const previewMode = ref<'source' | 'bilingual' | 'translated'>('bilingual');
    const downloadNotice = ref('');
    let hasDoc = false;
    let hasModal = false;
    let canCompare = true;
    let disposed = false;

    const reqFs = vi.fn(async () => undefined);
    const exitFs = vi.fn(async () => undefined);
    const docStub = {
      fullscreenElement: null as Element | null,
      activeElement: null as HTMLElement | null,
      documentElement: {requestFullscreen: reqFs},
      exitFullscreen: exitFs,
      querySelector: () => null,
    };
    vi.stubGlobal('window', {document: docStub});

    const api = useDocumentFocusAndMenus({
      translateSplitRef: ref(insideTranslate),
      downloadSplitRef: ref(insideDownload),
      hasParsedDocument: () => hasDoc,
      hasOpenModalDialog: () => hasModal,
      sidebarOpen,
      previewMode,
      canCompare: () => canCompare,
      downloadNotice,
      isDisposed: () => disposed,
    });

    api.toggleActionMenu('translate');
    expect(api.openActionMenu.value).toBe('translate');
    api.toggleActionMenu('translate');
    expect(api.openActionMenu.value).toBeNull();
    api.toggleActionMenu('download');
    api.handleActionMenuOutsidePointer({target: insideDownload} as unknown as Event);
    expect(api.openActionMenu.value).toBe('download');
    api.handleActionMenuOutsidePointer({target: {}} as unknown as Event);
    expect(api.openActionMenu.value).toBeNull();
    api.handleActionMenuOutsidePointer({target: {}} as unknown as Event);

    // Focus mode + fullscreen
    api.setFocusMode(true);
    expect(api.focusMode.value).toBe(true);
    expect(reqFs).toHaveBeenCalledTimes(1);
    docStub.fullscreenElement = {} as Element;
    api.setFocusMode(false);
    expect(exitFs).toHaveBeenCalledTimes(1);
    // Rejecting requestFullscreen is swallowed safely
    reqFs.mockRejectedValueOnce(new Error('denied'));
    api.setFocusMode(true);
    // Synchronous throw is caught safely
    reqFs.mockImplementationOnce(() => { throw new Error('sync'); });
    api.setFocusMode(true);
    // Rejecting exitFullscreen is swallowed safely
    docStub.fullscreenElement = {} as Element;
    exitFs.mockRejectedValueOnce(new Error('exit denied'));
    api.setFocusMode(false);
    // leaveFocusWithFullscreen when still fullscreen keeps focusMode true
    api.setFocusMode(true);
    docStub.fullscreenElement = {} as Element;
    api.leaveFocusWithFullscreen();
    expect(api.focusMode.value).toBe(true);
    docStub.fullscreenElement = null;
    api.leaveFocusWithFullscreen();
    expect(api.focusMode.value).toBe(false);

    // Keyboard shortcuts
    const makeKey = (init: Partial<KeyboardEvent> & {key: string}) => ({
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      code: '',
      preventDefault: vi.fn(),
      ...init,
    }) as unknown as KeyboardEvent;

    api.leaveFocusOnEscape(makeKey({key: 'Escape', defaultPrevented: true}));
    api.toggleActionMenu('translate');
    api.leaveFocusOnEscape(makeKey({key: 'Escape'}));
    expect(api.openActionMenu.value).toBeNull();

    api.setFocusMode(true);
    api.leaveFocusOnEscape(makeKey({key: 'Escape'}));
    expect(api.focusMode.value).toBe(false);

    // No parsed document -> early return
    api.leaveFocusOnEscape(makeKey({key: 'b', ctrlKey: true}));
    expect(sidebarOpen.value).toBe(false);

    hasDoc = true;
    // Active input element blocks shortcut
    docStub.activeElement = {tagName: 'INPUT', getAttribute: () => null, isContentEditable: false} as unknown as HTMLElement;
    api.leaveFocusOnEscape(makeKey({key: 'b', ctrlKey: true}));
    expect(sidebarOpen.value).toBe(false);

    docStub.activeElement = {tagName: 'DIV', getAttribute: () => 'combobox', isContentEditable: false} as unknown as HTMLElement;
    api.leaveFocusOnEscape(makeKey({key: 'b', ctrlKey: true}));
    expect(sidebarOpen.value).toBe(false);

    docStub.activeElement = null;
    hasModal = true;
    api.leaveFocusOnEscape(makeKey({key: 'b', ctrlKey: true}));
    expect(sidebarOpen.value).toBe(false);
    hasModal = false;

    api.leaveFocusOnEscape(makeKey({key: 'b', metaKey: true}));
    expect(sidebarOpen.value).toBe(true);

    api.leaveFocusOnEscape(makeKey({key: '1', altKey: true}));
    expect(previewMode.value).toBe('source');
    api.leaveFocusOnEscape(makeKey({key: '2', altKey: true, code: 'Digit2'}));
    expect(previewMode.value).toBe('bilingual');
    api.leaveFocusOnEscape(makeKey({key: '3', altKey: true, code: 'Digit3'}));
    expect(previewMode.value).toBe('translated');
    api.leaveFocusOnEscape(makeKey({key: 'x', altKey: true}));
    canCompare = false;
    api.leaveFocusOnEscape(makeKey({key: '1', altKey: true}));
    expect(previewMode.value).toBe('translated');

    // Toast timers
    api.showTaskbarToast('First', 1000);
    api.showTaskbarToast('Second', 500);
    expect(downloadNotice.value).toBe('Second');
    api.clearTaskbarToast();
    api.showTaskbarToast('Third', 500);
    vi.advanceTimersByTime(500);
    expect(downloadNotice.value).toBe('');
    api.showTaskbarToast('Persist', 0);
    api.clearTaskbarToast();
    expect(downloadNotice.value).toBe('');
    api.showTaskbarToast('Disposed', 100);
    disposed = true;
    vi.advanceTimersByTime(100);
    expect(downloadNotice.value).toBe('Disposed');
  });
});

describe('useDocumentReadingPriority', () => {
  it('prioritizes PDF pages, ePub/DOCX/XLSX/rich anchors, ascending and unsorted queues', () => {
    const doc = ref<ParsedDocument | null>(makePdfDoc(2));
    const pdfPage = ref(2);
    const readerPage = ref(1);
    const isRichDocument = ref(false);
    const richFrame = ref<HTMLIFrameElement | null>(null);
    let epubChapter: {segmentOffset: number; segmentCount: number} | undefined;
    let docxPart: {paragraphSegments: Array<{segmentIndex: number}>} | undefined;
    let xlsxSheet: {cellSegments: Array<{segmentIndex: number}>} | undefined;
    let activeSegs: Array<{id: number}> = [{id: 0}, {id: 1}, {id: 2}];

    const priority = useDocumentReadingPriority({
      readerPageSize: 2,
      parsedDocument: doc,
      pdfPage,
      readerPage,
      isRichDocument,
      richFrame,
      getCurrentEpubChapter: () => epubChapter,
      getCurrentDocxPart: () => docxPart,
      getCurrentXlsxSheet: () => xlsxSheet,
      getActiveSegments: () => activeSegs,
    });

    const snap1 = priority.readingPriorityKey();
    expect(priority.readingPriorityKey()).toBe(snap1);
    expect(priority.prioritizeReadingPosition([{id: 0}, {id: 2}, {id: 1}, {id: 99}]).map(x => x.id)).toEqual([2, 0, 1, 99]);

    // Non-PDF plain doc with active segments
    doc.value = parseDocument('a.txt', 'Zero\n\nOne\n\nTwo\n\nThree');
    readerPage.value = 1;
    expect(priority.prioritizeReadingPosition([{id: 0}, {id: 1}, {id: 2}]).map(x => x.id)).toEqual([0, 1, 2]);
    readerPage.value = 2;
    // Ascending split O(N) path
    expect(priority.prioritizeReadingPosition([{id: 0}, {id: 1}, {id: 2}, {id: 3}]).map(x => x.id)).toEqual([2, 3, 0, 1]);
    // Unsorted fallback sort path
    expect(priority.prioritizeReadingPosition([{id: 3}, {id: 1}, {id: 2}, {id: 0}]).map(x => x.id)).toEqual([2, 3, 0, 1]);

    // Empty active segments fallback to 0
    activeSegs = [];
    expect(priority.readingPriorityKey().start).toBe(0);

    // DOCX / XLSX / ePub + rich preview scroll position
    docxPart = {paragraphSegments: []};
    expect(priority.readingPriorityKey().start).toBe(0);
    docxPart = undefined;
    xlsxSheet = {cellSegments: []};
    expect(priority.readingPriorityKey().start).toBe(0);
    xlsxSheet = undefined;
    isRichDocument.value = true;
    richFrame.value = {contentDocument: {scrollingElement: {scrollTop: 50, scrollHeight: 100}}} as unknown as HTMLIFrameElement;
    expect(priority.readingPriorityKey().start).toBe(2);
    epubChapter = {segmentOffset: 10, segmentCount: 4};
    expect(priority.readingPriorityKey().start).toBe(12);
    // Null parsedDocument total fallback
    doc.value = null;
    expect(priority.readingPriorityKey().total).toBe(1);
  });
});

describe('useDocumentTranslationBatch', () => {
  it('batches segments via rAF or 32ms fallback, guards ownership/requestId, and cancels pending flushes', () => {
    vi.useFakeTimers();
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafId = 1;
    const cancelRaf = vi.fn((handle: number) => { rafQueue.delete(handle); });
    const reqRaf = vi.fn((cb: FrameRequestCallback) => {
      const handle = rafId++;
      rafQueue.set(handle, cb);
      return handle;
    });
    const docStub = {visibilityState: 'visible'};
    vi.stubGlobal('window', {requestAnimationFrame: reqRaf, cancelAnimationFrame: cancelRaf, document: docStub});

    let disposed = false;
    let currentReqId = 1;
    const activeDocId = ref<number | null>(1);
    const translatedSegments = ref<readonly string[]>(['', '']);
    const liveCompleted = ref(0);
    const editRevision = ref(0);
    const addPending = vi.fn();
    const clearPending = vi.fn();
    const applyBatch = vi.fn();
    const markTranslated = vi.fn();
    const scheduleSave = vi.fn();
    const schedulePreview = vi.fn();

    const batch = useDocumentTranslationBatch({
      isDisposed: () => disposed,
      activeDocumentId: activeDocId,
      getCurrentRequestId: () => currentReqId,
      translatedSegments,
      liveCompletedSegments: liveCompleted,
      editRevision,
      hasRichPreview: () => true,
      addPendingRichSegmentId: addPending,
      clearPendingRichSegmentIds: clearPending,
      setDocumentTranslationBatch: applyBatch,
      markActiveTaskTranslated: markTranslated,
      scheduleHistorySave: scheduleSave,
      scheduleRichPreview: schedulePreview,
    });

    // Empty flush is a no-op
    batch.flushTranslationBatch();
    expect(applyBatch).not.toHaveBeenCalled();

    // Enqueue twice for same segment updates liveCompleted delta accurately
    batch.enqueueTranslationSegment(0, '你好', 1);
    batch.enqueueTranslationSegment(0, '你好世界', 1);
    expect(liveCompleted.value).toBe(1);
    expect(addPending).toHaveBeenCalledWith(0);
    batch.flushTranslationBatch();
    expect(cancelRaf).toHaveBeenCalled();
    expect(applyBatch).toHaveBeenCalledTimes(1);
    expect(markTranslated).toHaveBeenCalledTimes(1);
    // Out-of-bounds segment id falls back to '' previous value
    batch.enqueueTranslationSegment(99, '新', 1);
    batch.flushTranslationBatch();
    expect(applyBatch).toHaveBeenCalledTimes(2);

    // Owner/request mismatch discards old batch
    batch.enqueueTranslationSegment(1, '   ', 1);
    activeDocId.value = 2;
    batch.enqueueTranslationSegment(0, '新文档', 2);
    expect(clearPending).toHaveBeenCalledTimes(1);
    // Simulate activeDocId changing right before flush -> ignored
    activeDocId.value = 3;
    batch.flushTranslationBatch();
    expect(applyBatch).toHaveBeenCalledTimes(2);

    // Hidden document skips rAF and uses 32ms timer
    docStub.visibilityState = 'hidden';
    currentReqId = 5;
    batch.enqueueTranslationSegment(0, '   ', 5);
    vi.advanceTimersByTime(32);
    expect(applyBatch).toHaveBeenCalledTimes(3);
    expect(markTranslated).toHaveBeenCalledTimes(2);
    // Non-rich preview skips addPendingRichSegmentId
    const noRichBatch = useDocumentTranslationBatch({
      isDisposed: () => false,
      activeDocumentId: activeDocId,
      getCurrentRequestId: () => 5,
      translatedSegments,
      liveCompletedSegments: liveCompleted,
      editRevision,
      hasRichPreview: () => false,
      addPendingRichSegmentId: addPending,
      clearPendingRichSegmentIds: clearPending,
      setDocumentTranslationBatch: applyBatch,
      markActiveTaskTranslated: markTranslated,
      scheduleHistorySave: scheduleSave,
      scheduleRichPreview: schedulePreview,
    });
    noRichBatch.enqueueTranslationSegment(0, 'plain', 5);
    noRichBatch.flushTranslationBatch();

    disposed = true;
    batch.enqueueTranslationSegment(0, 'x', 5);
    batch.flushTranslationBatch();
    expect(applyBatch).toHaveBeenCalledTimes(4);
  });

  it('computes viewport ±2 windows and schedules/aborts JIT follow-reading jobs cleanly', async () => {
    vi.useFakeTimers();
    expect(computeViewportWindowSegmentIds(null, {firstPage: 1, lastPage: 1, currentPage: 1}, [])).toEqual([]);

    const pdfDoc = {
      segments: [{id: 0}, {id: 1}, {id: 2}, {id: 3}, {id: 4}, {id: 5}],
      binary: {
        kind: 'pdf',
        pages: [
          {pageNumber: 1, segmentIndexes: [0, 0]},
          {pageNumber: 2, segmentIndexes: [1]},
          {pageNumber: 3, segmentIndexes: [2]},
          {pageNumber: 4, segmentIndexes: [3]},
          {pageNumber: 5, segmentIndexes: [4]},
          undefined as unknown as {pageNumber: number; segmentIndexes: number[]},
        ],
      },
    };
    expect(computeViewportWindowSegmentIds(pdfDoc, {firstPage: 3, lastPage: 3, currentPage: 3}, ['', 'done', '', '', ''], 2)).toEqual([2, 3, 4, 0]);
    expect(computeViewportWindowSegmentIds(pdfDoc, {firstPage: 1, lastPage: 1, currentPage: 1}, [], 1, {scopeIds: new Set([1])})).toEqual([1]);
    expect(computeViewportWindowSegmentIds(pdfDoc, {firstPage: 6, lastPage: 6, currentPage: 6}, [], 1)).toEqual([4]);

    expect(computeViewportWindowSegmentIds({segments: []}, {firstPage: 1, lastPage: 1, currentPage: 1}, [])).toEqual([]);
    const nonPdfDoc = {segments: [{id: 0}, {id: 1}, {id: 2}, {id: 3}, {id: 4}]};
    expect(computeViewportWindowSegmentIds(nonPdfDoc, {firstPage: 2, lastPage: 2, currentPage: 2}, ['', '', '', '', ''], 1, {pageSize: 2})).toEqual([0, 1, 2, 3, 4]);

    const calls: Array<{first: number; signal: AbortSignal}> = [];
    const resolvers: Array<() => void> = [];
    const scheduler = createViewportJitScheduler({
      debounceMs: 120,
      radius: 2,
      runWindow: async (range, signal) => {
        calls.push({first: range.firstPage, signal});
        await new Promise<void>(resolve => { resolvers.push(resolve); });
      },
    });
    expect(scheduler.isActive()).toBe(false);
    // updateRange while inactive is a no-op
    scheduler.updateRange({firstPage: 2, lastPage: 2, currentPage: 2});
    expect(calls).toHaveLength(0);

    scheduler.start({firstPage: 1, lastPage: 1, currentPage: 1});
    expect(scheduler.isActive()).toBe(true);
    expect(scheduler.getWindowKey()).toBe('1-3');
    expect(calls).toHaveLength(1);

    // Same window while in-flight is skipped
    scheduler.updateRange({firstPage: 1, lastPage: 1, currentPage: 1});
    vi.advanceTimersByTime(150);
    expect(calls).toHaveLength(1);

    // Scrolling to a new window aborts stale in-flight job and starts new window after debounce
    scheduler.updateRange({firstPage: 5, lastPage: 5, currentPage: 5});
    expect(calls[0].signal.aborted).toBe(true);
    vi.advanceTimersByTime(120);
    expect(calls).toHaveLength(2);
    expect(calls[1].first).toBe(5);

    // Resolving superseded first promise does not clear active controller
    resolvers[0]();
    await Promise.resolve();
    resolvers[1]();
    await Promise.resolve();

    // Stop during pending debounce prevents launch
    scheduler.updateRange({firstPage: 8, lastPage: 8, currentPage: 8});
    scheduler.stop();
    vi.advanceTimersByTime(200);
    expect(calls).toHaveLength(2);
    expect(scheduler.isActive()).toBe(false);
    expect(scheduler.getWindowKey()).toBe('');

    // Dispose aborts active run
    scheduler.start({firstPage: 2, lastPage: 2, currentPage: 2});
    scheduler.dispose();
    expect(calls[2].signal.aborted).toBe(true);
    resolvers[2]();
    await Promise.resolve();

    // Default options + superseded controller finally leaves newer controller intact
    const defaultResolvers: Array<() => void> = [];
    const defaultScheduler = createViewportJitScheduler({
      runWindow: async () => {
        await new Promise<void>(resolve => { defaultResolvers.push(resolve); });
      },
    });
    defaultScheduler.start({firstPage: 1, lastPage: 1, currentPage: 1});
    defaultScheduler.start({firstPage: 4, lastPage: 4, currentPage: 4});
    expect(defaultScheduler.getWindowKey()).toBe('2-6');
    defaultResolvers[0]();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    defaultResolvers[1]();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    defaultScheduler.dispose();
  });

  it('swallows rejected runWindow promises and still clears the active controller', async () => {
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);
    try {
      const scheduler = createViewportJitScheduler({
        runWindow: async () => { throw new Error('window boom'); },
      });
      scheduler.start({firstPage: 1, lastPage: 1, currentPage: 1});
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
      scheduler.dispose();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('useDocumentBatchQueue', () => {
  it('reports queue status, runs/aborts batch translations, removes items with confirmation, and exports batch', async () => {
    const config = new Config();
    config.on = true;
    let disposed = false;
    let hydrated = true;
    let busy = false;
    let credWarning = false;
    let settingsChanged = false;
    let batchGen = 0;
    let fp = 'fp-1';
    const itemA = makeQueueItem({id: 1, name: 'a.txt', state: 'ready', fingerprint: 'fp-1'});
    const itemB = makeQueueItem({id: 2, name: 'b.txt', state: 'failed', fingerprint: 'fp-1', translations: ['']});
    const itemC = makeQueueItem({id: 3, name: 'c.txt', state: 'paused', fingerprint: 'fp-1', revision: 2, downloaded: 1});
    const failedImport = makeQueueItem({id: 4, name: 'bad.txt', document: null as unknown as ParsedDocument});
    const emptyPdf = makeQueueItem({
      id: 5,
      name: 'empty.pdf',
      document: {fileName: 'empty.pdf', format: 'pdf', segments: [], binary: {kind: 'pdf', bytes: new Uint8Array(), pages: []}} as unknown as ParsedDocument,
    });
    const documentQueue = ref<DocumentQueueItem[]>([itemA, itemB, itemC, failedImport, emptyPdf]);
    const activeDocumentId = ref<number | null>(1);
    const batchRunning = ref(false);
    const batchNotice = ref('');
    const outputMode = ref<'bilingual' | 'translated'>('bilingual');
    const downloadPdfQualityPreset = ref('balanced');
    const pendingAction = ref<'reset' | 'restart' | 'remove' | null>(null);
    const confirmDialog = ref<HTMLDialogElement | null>({showModal: vi.fn()} as unknown as HTMLDialogElement);
    const settledTranslations = ref<readonly string[]>(['old']);
    const startTranslation = vi.fn(async () => undefined);
    const selectDocument = vi.fn((item: DocumentQueueItem) => { activeDocumentId.value = item.id; });
    const releasePreview = vi.fn();
    const rememberOpen = vi.fn();
    const clearSelection = vi.fn();
    const exportBatch = vi.fn(async () => undefined);
    const setPendingRemoval = vi.fn();
    const completeItem = (item: DocumentQueueItem) => item.id === 5 || item.translations.every(t => Boolean(t?.trim()));

    const queue = useDocumentBatchQueue({
      config,
      isDisposed: () => disposed,
      isHydrated: () => hydrated,
      isQueueBusy: () => busy,
      hasCredentialWarning: () => credWarning,
      settingsChanged: () => settingsChanged,
      documentQueue,
      activeDocumentId,
      batchRunning,
      batchNotice,
      outputMode,
      downloadPdfQualityPreset,
      pendingAction,
      confirmDialog,
      settledTranslations,
      statusLabel: () => '翻译中',
      progress: () => 50,
      currentFingerprint: () => fp,
      completeItem,
      taskSegments: item => item.document?.segments ?? [],
      compatibleTranslationSettings: (a, b) => a === b,
      getBatchGeneration: () => batchGen,
      nextBatchGeneration: () => ++batchGen,
      setPendingRemoval,
      selectDocument,
      startTranslation,
      releaseDocumentPreview: releasePreview,
      rememberOpenDocument: rememberOpen,
      clearSelection,
      exportBatch,
      t: id,
      translateLegacy: id,
    });

    expect(queue.queueStatus(failedImport)).toBe('document.batch.importFailed');
    expect(queue.queueStatus(emptyPdf)).toBe('document.pdfReading.selectableSource');
    expect(queue.queueStatus(itemA)).toBe('翻译中 · 50%');
    itemB.translations = ['译A', '译B'];
    expect(queue.queueStatus(itemB)).toBe('翻译完成');
    itemB.translations = ['', ''];
    expect(queue.queueStatus(itemB)).toContain('翻译中断');
    expect(queue.queueStatus(itemC)).toContain('已暂停');
    itemC.state = 'ready';
    expect(queue.queueStatus(itemC)).toContain('等待翻译');

    // Early guard on startBatch
    config.on = false;
    await queue.startBatch();
    config.on = true;
    expect(startTranslation).not.toHaveBeenCalled();

    // Settings mismatch on existing translated item
    itemB.translations = ['已译', ''];
    itemB.fingerprint = 'old-fp';
    await queue.startBatch();
    expect(batchNotice.value).toBe('document.batch.settingsChanged');

    // Normal batch run + external settings change stops loop
    itemB.fingerprint = 'fp-1';
    startTranslation.mockImplementationOnce(async () => { fp = 'external'; });
    await queue.startBatch();
    expect(batchNotice.value).toBe('document.batch.externalSettings');
    expect(batchRunning.value).toBe(false);

    // Generation bump exits loop early without clearing newer batchRunning
    fp = 'fp-1';
    startTranslation.mockImplementationOnce(async () => { batchGen += 1; });
    await queue.startBatch();
    expect(startTranslation).toHaveBeenCalledTimes(2);

    // removeDocument guards & confirmation modal
    busy = true;
    queue.removeDocument(itemC);
    busy = false;
    queue.removeDocument(itemC);
    expect(setPendingRemoval).toHaveBeenCalledWith(itemC);
    expect(pendingAction.value).toBe('remove');
    expect(confirmDialog.value?.showModal).toHaveBeenCalled();

    // Confirmed removal of active item selects next valid document
    activeDocumentId.value = itemA.id;
    queue.removeDocument(itemA, true);
    expect(releasePreview).toHaveBeenCalled();
    expect(selectDocument).toHaveBeenCalled();

    // Confirmed removal of INACTIVE item leaves activeDocumentId alone
    const inactiveItem = makeQueueItem({id: 42, revision: 0, downloaded: 0});
    documentQueue.value = [itemB, inactiveItem];
    activeDocumentId.value = itemB.id;
    queue.removeDocument(inactiveItem, true);
    expect(activeDocumentId.value).toBe(itemB.id);

    // Removing all remaining docs clears selection
    activeDocumentId.value = itemB.id;
    documentQueue.value = [itemB];
    queue.removeDocument(itemB, true);
    expect(rememberOpen).toHaveBeenCalledWith(null);
    expect(clearSelection).toHaveBeenCalled();
    expect(settledTranslations.value).toEqual([]);

    // downloadBatch with & without PDF
    documentQueue.value = [emptyPdf];
    await queue.downloadBatch();
    expect(exportBatch).toHaveBeenCalledWith([emptyPdf], 'bilingual', 'layout', {pdfQualityPreset: 'balanced'});

    const doneTxt = makeQueueItem({id: 9, translations: ['甲', '乙']});
    documentQueue.value = [doneTxt];
    await queue.downloadBatch();
    expect(exportBatch).toHaveBeenLastCalledWith([doneTxt], 'bilingual', 'layout', undefined);

    disposed = true;
    await queue.downloadBatch();
    expect(exportBatch).toHaveBeenCalledTimes(2);
  });

  it('stops batch loop immediately when isFatalFailure returns true', async () => {
    const config = new Config();
    config.on = true;
    const itemA = makeQueueItem({id: 1, name: 'a.txt', state: 'ready', fingerprint: 'fp-1'});
    const itemB = makeQueueItem({id: 2, name: 'b.txt', state: 'ready', fingerprint: 'fp-1'});
    const documentQueue = ref<DocumentQueueItem[]>([itemA, itemB]);
    const activeDocumentId = ref<number | null>(1);
    const batchRunning = ref(false);
    const batchNotice = ref('');
    let batchGen = 0;
    const startTranslation = vi.fn(async () => undefined);
    const isFatalFailure = vi.fn(() => true);
    const queue = useDocumentBatchQueue({
      config,
      isDisposed: () => false,
      isHydrated: () => true,
      isQueueBusy: () => false,
      hasCredentialWarning: () => false,
      settingsChanged: () => false,
      documentQueue,
      activeDocumentId,
      batchRunning,
      batchNotice,
      outputMode: ref<'bilingual' | 'translated'>('bilingual'),
      downloadPdfQualityPreset: ref('balanced'),
      pendingAction: ref<'reset' | 'restart' | 'remove' | null>(null),
      confirmDialog: ref<HTMLDialogElement | null>(null),
      settledTranslations: ref<readonly string[]>([]),
      statusLabel: () => '等待翻译',
      progress: () => 0,
      currentFingerprint: () => 'fp-1',
      completeItem: () => false,
      taskSegments: item => item.document?.segments ?? [],
      compatibleTranslationSettings: (a, b) => a === b,
      getBatchGeneration: () => batchGen,
      nextBatchGeneration: () => ++batchGen,
      setPendingRemoval: vi.fn(),
      selectDocument: item => { activeDocumentId.value = item.id; },
      startTranslation,
      isFatalFailure,
      releaseDocumentPreview: vi.fn(),
      rememberOpenDocument: vi.fn(),
      clearSelection: vi.fn(),
      exportBatch: vi.fn(async () => undefined),
      t: id,
      translateLegacy: id,
    });

    await queue.startBatch();
    expect(startTranslation).toHaveBeenCalledTimes(1);
    expect(isFatalFailure).toHaveBeenCalledTimes(1);
    expect(batchRunning.value).toBe(false);
  });
});
