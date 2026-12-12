import {afterEach, describe, expect, it, vi} from 'vitest';

const dom = await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window, document} = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.defineProperty(window.Node.prototype, Symbol.toStringTag, {configurable: true, get() {return this.constructor.name;}});
    for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'ShadowRoot', 'Event', 'CustomEvent']) {
        Object.defineProperty(globalThis, key, {configurable: true, writable: true, value: (window as unknown as Record<string, unknown>)[key]});
    }
    return {window, document};
});

import * as runtime from 'vue';
import type {ParsedDocument} from '@/src/features/document-translation/core/document';
import {
    PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES,
    PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES,
    PDF_FIGURE_CACHE_VERSION,
    applyFigureLineCorrection,
    buildFigureGlossaryEntryDraft,
    buildFigurePersonalCorrectionInput,
    buildPdfFigureCacheKey,
    createPdfFigureIndexedDbCache,
    createPdfFigureMemoryCache,
    hashPdfFigureContent,
    type PdfFigureCacheStore,
    type PdfFigureCacheValue,
} from '@/src/features/document-translation/core/pdfFigureCache';
import type {PdfFigureImageTarget, PdfTranslatedFigureImage} from '@/src/features/document-translation/core/pdfFigureImages';
import {
    createPdfFigureImageWorkflow,
    rerenderCorrectedPdfFigure,
} from '@/src/features/document-translation/services/pdfFigureImageTranslate';
import PdfFigureLabelsPanel from '@/src/features/document-translation/ui/PdfFigureLabelsPanel.vue';
import {GLOSSARY_LIMITS} from '@/src/core/glossary';
import {translate} from '@/src/core/i18n';

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        language: runtime.ref('zh-CN'),
        t: (key: string, params?: Record<string, string | number>) => translate(key, 'zh-CN', params as Record<string, string>),
    }),
}));

const MINIMAL_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function makeFigure(overrides: Partial<PdfTranslatedFigureImage> = {}): PdfTranslatedFigureImage {
    return {
        key: '1:fig-1',
        pageNumber: 1,
        regionId: 'fig-1',
        rect: {x: 10, y: 20, width: 120, height: 80},
        bytes: new Uint8Array([1, 2, 3, 4]),
        format: 'png',
        width: 120,
        height: 80,
        lines: [
            {sourceText: 'Encoder', translatedText: '编码器', bbox: {x0: 4, y0: 4, x1: 60, y1: 22}},
            {sourceText: 'N=6', translatedText: 'N=6', bbox: {x0: 4, y0: 26, x1: 30, y1: 42}, skipped: true},
            {sourceText: 'Decoder', translatedText: '解码器', bbox: {x0: 64, y0: 4, x1: 116, y1: 22}},
        ],
        ...overrides,
    };
}

function makePdfDocument(): ParsedDocument {
    return {
        format: 'pdf',
        label: 'PDF',
        fileName: 'transformer.pdf',
        parts: [],
        segments: [],
        binary: {
            kind: 'pdf',
            bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
            pages: [{
                pageNumber: 1,
                width: 400,
                height: 600,
                blocks: [],
                segmentIndexes: [],
                preservedRegions: [{
                    id: 'fig-1',
                    kind: 'figure',
                    x: 10,
                    y: 20,
                    width: 120,
                    height: 80,
                    hasRasterImage: true,
                }],
            }],
        },
    };
}

function makeCacheValue(bytesLength = 8, updatedAt = 1000, overrides: Partial<PdfFigureCacheValue> = {}): PdfFigureCacheValue {
    const bytes = new Uint8Array(bytesLength);
    bytes.fill(7);
    return {
        bytes,
        format: 'png',
        width: 100,
        height: 80,
        lines: [
            {sourceText: 'Encoder', translatedText: '编码器', bbox: {x0: 0, y0: 0, x1: 50, y1: 20}},
            {sourceText: 'X', translatedText: 'X', bbox: {x0: 0, y0: 22, x1: 12, y1: 34}, skipped: true},
        ],
        updatedAt,
        ...overrides,
    };
}

interface MockIdbOptions {
    openBehavior?: 'ok' | 'error' | 'throw';
    existingStore?: boolean;
    failOps?: Partial<Record<'get' | 'put' | 'delete' | 'clear' | 'count' | 'getAll', 'request-error' | 'request-error-null' | 'tx-error' | 'tx-error-null' | 'tx-abort' | 'tx-abort-null'>>;
    initialRecords?: Array<{key: string; value: unknown; updatedAt: number}>;
}

function createMockIdbFactory(options: MockIdbOptions = {}): {factory: IDBFactory; records: Map<string, {key: string; value: unknown; updatedAt: number}>} {
    const records = new Map<string, {key: string; value: unknown; updatedAt: number}>();
    for (const item of options.initialRecords ?? []) records.set(item.key, item);
    const createdStores = new Set<string>(options.existingStore ? ['figures'] : []);

    function schedule(fn: () => void): void {
        queueMicrotask(fn);
    }

    const factory = {
        open(_name: string, _version?: number): IDBOpenDBRequest {
            if (options.openBehavior === 'throw') {
                throw new Error('indexedDB blocked');
            }
            const openReq = {} as IDBOpenDBRequest;
            const db = {
                objectStoreNames: {
                    contains: (storeName: string) => createdStores.has(storeName),
                },
                createObjectStore: (storeName: string) => {
                    createdStores.add(storeName);
                    return {} as IDBObjectStore;
                },
                transaction: (_storeName: string, _mode?: IDBTransactionMode) => {
                    const tx = {
                        error: null as DOMException | null,
                        oncomplete: null as (() => void) | null,
                        onerror: null as (() => void) | null,
                        onabort: null as (() => void) | null,
                    } as unknown as IDBTransaction;
                    let txFailed = false;
                    let txScheduled = false;
                    const finishTx = (mode?: string) => {
                        if (txScheduled) return;
                        txScheduled = true;
                        schedule(() => {
                            if (mode === 'tx-error') {
                                (tx as unknown as {error: Error}).error = new Error('tx boom');
                                tx.onerror?.(new Event('error'));
                            } else if (mode === 'tx-error-null') {
                                (tx as unknown as {error: null}).error = null;
                                tx.onerror?.(new Event('error'));
                            } else if (mode === 'tx-abort') {
                                (tx as unknown as {error: Error}).error = new Error('tx aborted');
                                tx.onabort?.(new Event('abort'));
                            } else if (mode === 'tx-abort-null') {
                                (tx as unknown as {error: null}).error = null;
                                tx.onabort?.(new Event('abort'));
                            } else if (!txFailed) {
                                tx.oncomplete?.(new Event('complete'));
                            }
                        });
                    };

                    const makeReq = <T>(op: keyof NonNullable<MockIdbOptions['failOps']>, compute: () => T): IDBRequest<T> => {
                        const req = {
                            result: undefined as unknown as T,
                            error: null as DOMException | null,
                            onsuccess: null as (() => void) | null,
                            onerror: null as (() => void) | null,
                        } as unknown as IDBRequest<T>;
                        const fail = options.failOps?.[op];
                        schedule(() => {
                            if (fail === 'request-error' || fail === 'request-error-null') {
                                txFailed = true;
                                (req as unknown as {error: Error | null}).error = fail === 'request-error' ? new Error(`${op} failed`) : null;
                                req.onerror?.(new Event('error'));
                                return;
                            }
                            (req as unknown as {result: T}).result = compute();
                            req.onsuccess?.(new Event('success'));
                            finishTx(fail);
                        });
                        return req;
                    };

                    (tx as unknown as {objectStore: () => IDBObjectStore}).objectStore = () => ({
                        get: (key: string) => makeReq('get', () => records.get(key)),
                        put: (value: {key: string; value: unknown; updatedAt: number}) => makeReq('put', () => {
                            records.set(value.key, value);
                            return value.key;
                        }),
                        delete: (key: string) => makeReq('delete', () => {
                            records.delete(key);
                            return undefined;
                        }),
                        clear: () => makeReq('clear', () => {
                            records.clear();
                            return undefined;
                        }),
                        count: () => makeReq('count', () => records.size),
                        getAll: () => makeReq('getAll', () => [...records.values()]),
                    } as unknown as IDBObjectStore);
                    return tx;
                },
            } as unknown as IDBDatabase;

            schedule(() => {
                if (options.openBehavior === 'error') {
                    openReq.onerror?.(new Event('error'));
                    return;
                }
                Object.defineProperty(openReq, 'result', {value: db, configurable: true});
                openReq.onupgradeneeded?.({} as IDBVersionChangeEvent);
                openReq.onsuccess?.(new Event('success'));
            });
            return openReq;
        },
    } as unknown as IDBFactory;

    return {factory, records};
}

describe('pdfFigureCache content hashing, LRU/IndexedDB storage, and line correction', () => {
    it('hashes string and Uint8Array image payloads deterministically and isolates cache keys by metadata', () => {
        expect(PDF_FIGURE_CACHE_VERSION).toBe(2);
        expect(PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES).toBe(64);
        expect(PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES).toBe(24 * 1024 * 1024);

        const hashA = hashPdfFigureContent('data:image/png;base64,AAA');
        const hashB = hashPdfFigureContent(new Uint8Array([1, 2, 3]));
        expect(hashA).toHaveLength(64);
        expect(hashB).toHaveLength(64);
        expect(hashA).not.toBe(hashB);

        const baseKey = buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA',
            sourceLanguage: '  ',
            targetLanguage: 'ZH-CN',
        });
        const sameKey = buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA',
            sourceLanguage: 'auto',
            targetLanguage: 'zh-cn',
            serviceId: 'default',
            modelId: '   ',
            glossaryRevision: '',
        });
        expect(baseKey).toBe(sameKey);

        const modelA = buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA',
            sourceLanguage: 'en',
            targetLanguage: 'zh-cn',
            serviceId: 'openai',
            modelId: 'GPT-4o',
        });
        const modelASame = buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA',
            sourceLanguage: 'en',
            targetLanguage: 'zh-cn',
            serviceId: 'openai',
            modelId: 'gpt-4o',
        });
        const modelB = buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA',
            sourceLanguage: 'en',
            targetLanguage: 'zh-cn',
            serviceId: 'openai',
            modelId: 'gpt-4o-mini',
        });
        expect(modelA).toBe(modelASame);
        expect(modelA).not.toBe(modelB);

        const differentService = buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA',
            sourceLanguage: 'en',
            targetLanguage: 'zh-cn',
            serviceId: 'deepl',
            glossaryRevision: 'rev-2',
        });
        expect(differentService).not.toBe(baseKey);
    });

    it('enforces bounded LRU by entry count and byte budget while cloning values in memory cache', async () => {
        const defaultCache = createPdfFigureMemoryCache({maxEntries: 0, maxBytes: Number.NaN});
        expect(await defaultCache.size()).toBe(0);
        expect(await defaultCache.get('missing')).toBeUndefined();

        const cache = createPdfFigureMemoryCache({maxEntries: 2, maxBytes: 16});
        const first = makeCacheValue(6, 100, {unchanged: true});
        await cache.set('k1', first);
        first.bytes[0] = 99;
        const read1 = await cache.get('k1');
        expect(read1?.bytes[0]).toBe(7);
        expect(read1?.unchanged).toBe(true);
        expect(read1?.lines[1].skipped).toBe(true);

        // Overwriting existing key updates byte accounting cleanly
        await cache.set('k1', makeCacheValue(8, 200));
        await cache.set('k2', makeCacheValue(8, 300));
        expect(await cache.size()).toBe(2);

        // Touch k1 so k2 becomes oldest, then inserting k3 evicts k2 (entry limit)
        await cache.get('k1');
        await cache.set('k3', makeCacheValue(8, 400));
        expect(await cache.get('k2')).toBeUndefined();
        expect(await cache.get('k1')).toBeDefined();

        // Eviction by byte budget: inserting 12-byte entry evicts k3 (oldest now) and keeps total <= 16
        await cache.set('k4', makeCacheValue(12, 500));
        expect(await cache.size()).toBe(1);
        expect(await cache.get('k4')).toBeDefined();

        // Entry larger than maxBytes is ignored
        await cache.set('too-big', makeCacheValue(32, 600));
        expect(await cache.get('too-big')).toBeUndefined();

        // Delete existing & missing keys, then clear
        await cache.delete('missing');
        await cache.delete('k4');
        expect(await cache.size()).toBe(0);
        await cache.set('k5', makeCacheValue(4, 700));
        await cache.clear();
        expect(await cache.size()).toBe(0);
    });

    it('supports IndexedDB L2 persistence, pruning, corruption handling, and graceful fallback', async () => {
        // Null IndexedDB factory falls back cleanly to L1 memory
        const memOnly = createPdfFigureIndexedDbCache({indexedDB: null, maxEntries: 4, maxBytes: 16});
        await memOnly.set('m1', makeCacheValue(4, 10));
        await memOnly.set('too-big', makeCacheValue(32, 20));
        expect(await memOnly.get('m1')).toBeDefined();
        expect(await memOnly.get('missing')).toBeUndefined();
        expect(await memOnly.size()).toBe(1);
        await memOnly.delete('m1');
        await memOnly.clear();
        expect(await memOnly.size()).toBe(0);

        // Full IndexedDB mock with initial records (including a corrupt record & existing store)
        const {factory, records} = createMockIdbFactory({
            existingStore: false,
            initialRecords: [
                {key: 'corrupt', value: {bad: true}, updatedAt: 50},
                {key: 'corrupt-null', value: null, updatedAt: 40},
                {key: 'persisted', value: makeCacheValue(6, 500), updatedAt: 500},
                {key: 'persisted-jpeg', value: makeCacheValue(4, 450, {format: 'jpeg'}), updatedAt: 450},
            ],
        });
        const idbCache = createPdfFigureIndexedDbCache({indexedDB: factory, maxEntries: 2, maxBytes: 16});
        // L1 miss -> L2 hit hydrates L1 (covers both png and jpeg valid formats)
        const loaded = await idbCache.get('persisted');
        expect(loaded?.bytes.byteLength).toBe(6);
        const loadedJpeg = await idbCache.get('persisted-jpeg');
        expect(loadedJpeg?.format).toBe('jpeg');
        // Second read hits L1 directly
        expect(await idbCache.get('persisted')).toBeDefined();
        // Corrupt & missing records return undefined
        expect(await idbCache.get('corrupt')).toBeUndefined();
        expect(await idbCache.get('corrupt-null')).toBeUndefined();
        expect(await idbCache.get('not-found')).toBeUndefined();

        // Writing new entries triggers pruneDb (evicting oldest entries past maxEntries / maxBytes)
        await idbCache.set('new-1', makeCacheValue(8, 1000));
        await idbCache.set('new-2', makeCacheValue(8, 2000));
        expect(await idbCache.size()).toBe(2);
        expect(records.has('new-1')).toBe(true);
        expect(records.has('new-2')).toBe(true);
        expect(records.has('corrupt')).toBe(false);

        // Delete & clear hit IDB
        await idbCache.delete('new-1');
        expect(records.has('new-1')).toBe(false);
        await idbCache.clear();
        expect(records.size).toBe(0);

        // Existing store skips createObjectStore & respects default globalThis.indexedDB when omitted
        const existing = createMockIdbFactory({existingStore: true});
        const prevGlobalIdb = globalThis.indexedDB;
        Object.defineProperty(globalThis, 'indexedDB', {value: existing.factory, configurable: true});
        try {
            const defaultGlobalCache = createPdfFigureIndexedDbCache();
            await defaultGlobalCache.set('g1', makeCacheValue(4, 100));
            expect(await defaultGlobalCache.size()).toBe(1);
        } finally {
            Object.defineProperty(globalThis, 'indexedDB', {value: prevGlobalIdb, configurable: true});
        }

        // Fallback when globalThis.indexedDB is undefined
        const savedIdb = globalThis.indexedDB;
        Object.defineProperty(globalThis, 'indexedDB', {value: undefined, configurable: true});
        try {
            const noGlobal = createPdfFigureIndexedDbCache();
            await noGlobal.set('x', makeCacheValue(4, 1));
            expect(await noGlobal.size()).toBe(1);
        } finally {
            Object.defineProperty(globalThis, 'indexedDB', {value: savedIdb, configurable: true});
        }

        // Open error & open throw both degrade to memory cache
        const openErr = createPdfFigureIndexedDbCache({indexedDB: createMockIdbFactory({openBehavior: 'error'}).factory});
        await openErr.set('e1', makeCacheValue(4, 1));
        expect(await openErr.size()).toBe(1);

        const openThrow = createPdfFigureIndexedDbCache({indexedDB: createMockIdbFactory({openBehavior: 'throw'}).factory});
        await openThrow.set('t1', makeCacheValue(4, 1));
        expect(await openThrow.get('t1')).toBeDefined();

        // Request & transaction errors/aborts on every IDB operation degrade cleanly
        const failCases: MockIdbOptions['failOps'][] = [
            {get: 'request-error', put: 'tx-error', delete: 'tx-abort', clear: 'tx-error-null', count: 'request-error-null'},
            {get: 'request-error-null', put: 'tx-abort-null'},
        ];
        for (const failOps of failCases) {
            const failing = createPdfFigureIndexedDbCache({indexedDB: createMockIdbFactory({failOps}).factory});
            expect(await failing.get('miss')).toBeUndefined();
            await failing.set('k', makeCacheValue(4, 10));
            expect(await failing.size()).toBe(1);
            await failing.delete('k');
            await failing.clear();
        }
    });

    it('immutably applies figure line corrections and builds validated personal correction / glossary payloads', () => {
        const figure = makeFigure();
        // No-op paths return exact same reference
        expect(applyFigureLineCorrection(figure, -1, '新译文')).toBe(figure);
        expect(applyFigureLineCorrection(figure, 99, '新译文')).toBe(figure);
        expect(applyFigureLineCorrection(figure, 1.5, '新译文')).toBe(figure);
        expect(applyFigureLineCorrection(figure, 0, '   ')).toBe(figure);
        expect(applyFigureLineCorrection(figure, 0, ' 编码器 ')).toBe(figure);

        // Editing a skipped line clears skipped even if text matches
        const unskipped = applyFigureLineCorrection(figure, 1, 'N=6');
        expect(unskipped).not.toBe(figure);
        expect(unskipped.lines[1].skipped).toBeUndefined();
        expect(figure.lines[1].skipped).toBe(true);

        // Editing a regular line collapses whitespace and deep-clones bytes/lines + optional line geometry metadata
        const richFigure = makeFigure({
            lines: [
                {
                    sourceText: 'Scaled Dot-Product Attention',
                    translatedText: '缩放点积注意力',
                    bbox: {x0: 10, y0: 10, x1: 110, y1: 44},
                    sourceBoxes: [
                        {x0: 10, y0: 10, x1: 110, y1: 24},
                        {x0: 25, y0: 28, x1: 95, y1: 44},
                    ],
                    fontSize: 14,
                    textAlign: 'left',
                },
                {
                    sourceText: 'Y Axis',
                    translatedText: '纵轴',
                    bbox: {x0: 2, y0: 12, x1: 14, y1: 72},
                    vertical: true,
                    quarterTurn: -1,
                },
            ],
        });
        const editedRich = applyFigureLineCorrection(richFigure, 0, '  多头   注意力  ');
        expect(editedRich.lines[0]).toEqual({
            sourceText: 'Scaled Dot-Product Attention',
            translatedText: '多头 注意力',
            bbox: {x0: 10, y0: 10, x1: 110, y1: 44},
            sourceBoxes: [
                {x0: 10, y0: 10, x1: 110, y1: 24},
                {x0: 25, y0: 28, x1: 95, y1: 44},
            ],
            fontSize: 14,
            textAlign: 'left',
        });
        expect(editedRich.lines[0].sourceBoxes).not.toBe(richFigure.lines[0].sourceBoxes);
        expect(editedRich.lines[1]).toEqual(richFigure.lines[1]);

        const edited = applyFigureLineCorrection(figure, 0, '  多层   编码器  ');
        expect(edited.lines[0].translatedText).toBe('多层 编码器');
        expect(edited.lines[2].translatedText).toBe('解码器');
        expect(edited.bytes).not.toBe(figure.bytes);
        expect(figure.lines[0].translatedText).toBe('编码器');

        // Personal correction payload builder (default material scope & explicit project scope)
        const validMaterialId = `material-${'a'.repeat(64)}`;
        const defaultScope = buildFigurePersonalCorrectionInput({
            sourceText: ' Encoder ',
            translatedText: ' 编码器 ',
            pageNumber: 2,
            regionId: 'fig-1',
            fileName: '   ',
            materialId: validMaterialId,
            sourceLanguage: '',
            targetLanguage: 'zh-Hans',
        });
        expect(defaultScope.scope).toEqual({kind: 'material', id: validMaterialId, label: 'PDF'});
        expect(defaultScope.sourceLanguage).toBe('auto');
        expect(defaultScope.context).toBe('P2 · fig-1');

        const projectScope = buildFigurePersonalCorrectionInput({
            sourceText: 'Decoder',
            translatedText: '解码器',
            pageNumber: 3,
            regionId: 'fig-2',
            fileName: 'paper.pdf',
            materialId: validMaterialId,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            scope: {kind: 'project', id: '11111111-1111-4111-8111-111111111111', label: 'Transformer'},
        });
        expect(projectScope.scope.kind).toBe('project');
        expect(projectScope.context).toBe('paper.pdf · P3 · fig-2');

        // Glossary draft builder
        expect(buildFigureGlossaryEntryDraft({sourceText: '  ', translatedText: '译文'})).toBeNull();
        expect(buildFigureGlossaryEntryDraft({
            sourceText: 'a'.repeat(GLOSSARY_LIMITS.termLength + 1),
            translatedText: '译文',
        })).toBeNull();
        expect(buildFigureGlossaryEntryDraft({
            sourceText: 'Encoder',
            translatedText: 'b'.repeat(GLOSSARY_LIMITS.termLength + 1),
        })).toBeNull();
        expect(buildFigureGlossaryEntryDraft({
            sourceText: '  Encoder ',
            translatedText: ' 编码器 ',
            sourceLanguage: 'en-US',
            targetLanguage: 'zh-CN',
            caseSensitive: true,
        })).toEqual({
            source: 'Encoder',
            target: '编码器',
            sourceLanguage: 'en-us',
            targetLanguage: 'zh-hans',
            caseSensitive: true,
        });
    });
});

describe('pdfFigureImageTranslate cache integration and rerenderCorrectedPdfFigure', () => {
    it('hits content-hash cache to skip OCR/LaMa, honors useCache=false, and survives cache errors', async () => {
        const doc = makePdfDocument();
        const target: PdfFigureImageTarget = {
            key: '1:fig-1',
            pageNumber: 1,
            regionId: 'fig-1',
            rect: {x: 10, y: 20, width: 120, height: 80},
        };
        const cache = createPdfFigureMemoryCache();
        const recognizeAndRender = vi.fn(async (): Promise<{bytes: Uint8Array; format: 'png'; width: number; height: number; lines: PdfTranslatedFigureImage['lines']; unchanged?: boolean}> => ({
            bytes: MINIMAL_PNG,
            format: 'png' as const,
            width: 120,
            height: 80,
            lines: [{sourceText: 'Encoder', translatedText: '编码器', bbox: {x0: 0, y0: 0, x1: 60, y1: 20}}],
            unchanged: true,
        }));
        const workflow = createPdfFigureImageWorkflow({
            cropFigure: async () => ({image: 'data:image/png;base64,FIG1', width: 120, height: 80}),
            recognizeAndRender,
            cache,
        });

        // 1st run: cache miss -> calls recognizeAndRender & writes cache (with unchanged: true)
        const first = await workflow.translateAll(doc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            serviceId: 'deepl',
            glossaryRevision: 'g1',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        expect(first).toHaveLength(1);
        expect(first[0].unchanged).toBe(true);
        expect(recognizeAndRender).toHaveBeenCalledTimes(1);

        // 2nd run: cache hit -> skips recognizeAndRender completely!
        const second = await workflow.translateSingle(doc, target, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            serviceId: 'deepl',
            glossaryRevision: 'g1',
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        expect(second?.unchanged).toBe(true);
        expect(recognizeAndRender).toHaveBeenCalledTimes(1);

        // 3rd run with useCache: false -> forces re-inference (non-unchanged result), then 4th run hits non-unchanged cache
        recognizeAndRender.mockResolvedValueOnce({
            bytes: MINIMAL_PNG,
            format: 'png' as const,
            width: 120,
            height: 80,
            lines: [{sourceText: 'Encoder', translatedText: '编码器', bbox: {x0: 0, y0: 0, x1: 60, y1: 20}}],
        });
        await workflow.translateSingle(doc, target, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            serviceId: 'deepl',
            glossaryRevision: 'g1',
            useCache: false,
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        expect(recognizeAndRender).toHaveBeenCalledTimes(2);
        const fourth = await workflow.translateSingle(doc, target, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            serviceId: 'deepl',
            glossaryRevision: 'g1',
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        expect(fourth?.unchanged).toBeUndefined();
        expect(recognizeAndRender).toHaveBeenCalledTimes(2);

        // Failing cache get/set (non-aborted) degrades cleanly; aborted cache get propagates abort
        const abortController = new AbortController();
        const flakyCache: PdfFigureCacheStore = {
            get: vi.fn(async () => {throw new Error('cache read failed');}),
            set: vi.fn(async () => {throw new Error('cache write failed');}),
            delete: vi.fn(async () => {}),
            clear: vi.fn(async () => {}),
            size: vi.fn(async () => 0),
        };
        const flakyWorkflow = createPdfFigureImageWorkflow({
            cropFigure: async () => ({image: 'data:image/png;base64,FLAKY', width: 120, height: 80}),
            recognizeAndRender: async () => ({
                bytes: MINIMAL_PNG,
                format: 'png',
                width: 120,
                height: 80,
                lines: [],
            }),
            cache: flakyCache,
        });
        const recovered = await flakyWorkflow.translateSingle(doc, target, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        expect(recovered?.key).toBe('1:fig-1');

        vi.mocked(flakyCache.get).mockImplementationOnce(async () => {
            abortController.abort(new Error('user aborted'));
            throw new Error('aborted during get');
        });
        const onError = vi.fn();
        expect(await flakyWorkflow.translateSingle(doc, target, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            signal: abortController.signal,
            translateTexts: async t => t,
            isCurrent: () => true,
            onFigureError: onError,
        })).toBeNull();
        expect(onError).not.toHaveBeenCalled();
    });

    it('rerenders corrected figure lines and syncs updated bitmap back into cache', async () => {
        const doc = makePdfDocument();
        const figure = makeFigure();
        const cache = createPdfFigureMemoryCache();
        const rerenderLines = vi.fn(async ({lines}: {lines: readonly PdfTranslatedFigureImage['lines'][number][]}) => ({
            bytes: new Uint8Array([9, 8, 7]),
            format: 'png' as const,
            width: 120,
            height: 80,
            lines: [...lines],
        }));

        // No-op edit returns original figure immediately
        const same = await rerenderCorrectedPdfFigure({
            document: doc,
            figure,
            lineIndex: 0,
            nextText: '编码器',
            targetLanguage: 'zh-CN',
            ports: {cropFigure: vi.fn(), rerenderLines},
        });
        expect(same).toBe(figure);
        expect(rerenderLines).not.toHaveBeenCalled();

        // Non-PDF document and missing page reject cleanly
        await expect(rerenderCorrectedPdfFigure({
            document: {...doc, binary: undefined},
            figure,
            lineIndex: 0,
            nextText: '编码模块',
            targetLanguage: 'zh-CN',
            ports: {cropFigure: vi.fn(), rerenderLines},
        })).rejects.toThrow('不是 PDF');

        await expect(rerenderCorrectedPdfFigure({
            document: doc,
            figure: makeFigure({pageNumber: 99}),
            lineIndex: 0,
            nextText: '编码模块',
            targetLanguage: 'zh-CN',
            ports: {cropFigure: vi.fn(), rerenderLines},
        })).rejects.toThrow('第 99 页');

        // Successful rerender updates cache (and handles unchanged + cache set failure)
        const updated = await rerenderCorrectedPdfFigure({
            document: doc,
            figure,
            lineIndex: 0,
            nextText: '编码模块',
            targetLanguage: 'zh-CN',
            ports: {
                cropFigure: async () => ({image: 'data:image/png;base64,CROP', width: 120, height: 80}),
                rerenderLines,
                cache,
            },
        });
        expect(updated.lines[0].translatedText).toBe('编码模块');
        expect(await cache.size()).toBe(1);

        const unchangedResult = await rerenderCorrectedPdfFigure({
            document: doc,
            figure,
            lineIndex: 0,
            nextText: '编码模块',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            ports: {
                cropFigure: async () => ({image: 'data:image/png;base64,CROP2', width: 120, height: 80}),
                rerenderLines: async ({lines}) => ({bytes: new Uint8Array(), format: 'png', width: 120, height: 80, lines: [...lines], unchanged: true}),
                cache: {
                    ...cache,
                    set: async () => {throw new Error('quota full');},
                },
            },
        });
        expect(unchangedResult.unchanged).toBe(true);

        // Workflow rerenderCorrected: missing port, stale/disposed guard, error & abort handling, success
        const noPortWorkflow = createPdfFigureImageWorkflow({
            cropFigure: async () => ({image: 'data:image/png;base64,X', width: 120, height: 80}),
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []}),
        });
        const missingPortError = vi.fn();
        expect(await noPortWorkflow.rerenderCorrected(doc, figure, 0, '新词', {
            targetLanguage: 'zh-CN',
            isCurrent: () => true,
            onFigureError: missingPortError,
        })).toBeNull();
        expect(missingPortError).toHaveBeenCalledOnce();

        let isCurrentFlag = true;
        const wf = createPdfFigureImageWorkflow({
            cropFigure: async () => ({image: 'data:image/png;base64,Y', width: 120, height: 80}),
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []}),
            rerenderLines,
            cache,
        });
        const onComplete = vi.fn();
        const ok = await wf.rerenderCorrected(doc, figure, 0, '注意力编码器', {
            targetLanguage: 'zh-CN',
            isCurrent: () => isCurrentFlag,
            onFigureComplete: onComplete,
        });
        expect(ok?.lines[0].translatedText).toBe('注意力编码器');
        expect(onComplete).toHaveBeenCalledOnce();

        // Stale after rerender suppresses onFigureComplete
        const staleWf = createPdfFigureImageWorkflow({
            cropFigure: async () => {isCurrentFlag = false; return {image: 'data:image/png;base64,Z', width: 120, height: 80};},
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []}),
            rerenderLines,
        });
        expect(await staleWf.rerenderCorrected(doc, figure, 0, '延迟结果', {
            targetLanguage: 'zh-CN',
            isCurrent: () => isCurrentFlag,
        })).toBeNull();

        // Rerender failure calls onFigureError; abort suppresses onFigureError
        const failErr = vi.fn();
        const failWf = createPdfFigureImageWorkflow({
            cropFigure: async () => ({image: 'data:image/png;base64,F', width: 120, height: 80}),
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []}),
            rerenderLines: async () => {throw new Error('paint boom');},
        });
        expect(await failWf.rerenderCorrected(doc, figure, 0, '失败', {
            targetLanguage: 'zh-CN',
            isCurrent: () => true,
            onFigureError: failErr,
        })).toBeNull();
        expect(failErr).toHaveBeenCalledOnce();

        const abortCtrl = new AbortController();
        const abortErr = vi.fn();
        const abortWf = createPdfFigureImageWorkflow({
            cropFigure: async () => {abortCtrl.abort(); return {image: 'data:image/png;base64,A', width: 120, height: 80};},
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []}),
            rerenderLines,
        });
        expect(await abortWf.rerenderCorrected(doc, figure, 0, '取消', {
            targetLanguage: 'zh-CN',
            signal: abortCtrl.signal,
            isCurrent: () => true,
            onFigureError: abortErr,
        })).toBeNull();
        expect(abortErr).not.toHaveBeenCalled();

        // Disposed workflow returns null immediately
        wf.dispose();
        expect(await wf.rerenderCorrected(doc, figure, 0, '已销毁', {
            targetLanguage: 'zh-CN',
            isCurrent: () => true,
        })).toBeNull();
    });
});

describe('PdfFigureLabelsPanel inline click-to-edit and promotion UI', () => {
    let cleanup: (() => void) | undefined;

    afterEach(() => {
        cleanup?.();
        cleanup = undefined;
        vi.useRealTimers();
    });

    it('preserves original line indices when editing, copying, saving to memory, and promoting to glossary', async () => {
        vi.useFakeTimers();
        const writeText = vi.fn(async () => {});
        const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
        Object.defineProperty(globalThis, 'navigator', {value: {clipboard: {writeText}}, configurable: true});

        const editedEvents: Array<{lineIndex: number; text: string}> = [];
        const memoryEvents: Array<{lineIndex: number}> = [];
        const glossaryEvents: Array<{lineIndex: number}> = [];
        const figureRef = runtime.ref(makeFigure());
        const feedbackRef = runtime.ref<Record<number, {tone: 'success' | 'error'; message: string}>>({
            2: {tone: 'success', message: '已保存'},
        });

        const host = dom.document.getElementById('root')!;
        host.innerHTML = '';
        const app = runtime.createApp({
            render: () => runtime.h(PdfFigureLabelsPanel, {
                figure: figureRef.value,
                canEdit: true,
                canSaveMemory: true,
                canPromoteGlossary: true,
                lineFeedback: feedbackRef.value,
                'onEdit-line': (payload: {lineIndex: number; text: string}) => editedEvents.push(payload),
                'onSave-memory': (payload: {lineIndex: number}) => memoryEvents.push(payload),
                'onPromote-glossary': (payload: {lineIndex: number}) => glossaryEvents.push(payload),
            }),
        });
        app.mount(host);
        cleanup = () => {
            app.unmount();
            host.innerHTML = '';
            if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
        };

        // Line 1 is skipped so only original indices 0 and 2 are rendered
        const items = host.querySelectorAll('li');
        expect(items).toHaveLength(2);
        expect(items[0].getAttribute('data-figure-line-index')).toBe('0');
        expect(items[1].getAttribute('data-figure-line-index')).toBe('2');
        expect(items[1].querySelector('[data-testid="pdf-figure-label-feedback"]')?.textContent?.trim()).toBe('已保存');

        // Click second visible item (original lineIndex = 2) to edit inline
        const targetButtons = host.querySelectorAll('[data-testid="pdf-figure-label-target"]');
        targetButtons[1].dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        await runtime.nextTick();
        const inputEl = host.querySelector('[data-testid="pdf-figure-label-input"]') as HTMLInputElement;
        expect(inputEl).toBeTruthy();
        inputEl.value = '新型解码器';
        inputEl.dispatchEvent(new dom.window.Event('input', {bubbles: true}));
        await runtime.nextTick();
        host.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', {bubbles: true, cancelable: true}));
        await runtime.nextTick();
        expect(editedEvents).toEqual([{lineIndex: 2, text: '新型解码器'}]);

        // Cancel edit with cancel button
        host.querySelectorAll('[data-testid="pdf-figure-label-edit"]')[0]
            .dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        await runtime.nextTick();
        host.querySelector('[data-testid="pdf-figure-label-cancel"]')!
            .dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        await runtime.nextTick();
        expect(host.querySelector('[data-testid="pdf-figure-label-input"]')).toBeNull();

        // Copy button writes clipboard & resets after timer (also covers clipboard failure)
        host.querySelectorAll('[data-testid="pdf-figure-label-copy"]')[0]
            .dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        await Promise.resolve();
        expect(writeText).toHaveBeenCalledWith('编码器');
        vi.advanceTimersByTime(1900);
        writeText.mockRejectedValueOnce(new Error('clipboard denied'));
        host.querySelectorAll('[data-testid="pdf-figure-label-copy"]')[0]
            .dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        await Promise.resolve();

        // Submitting unchanged text does not emit edit-line
        host.querySelectorAll('[data-testid="pdf-figure-label-edit"]')[0]
            .dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        await runtime.nextTick();
        host.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', {bubbles: true, cancelable: true}));
        await runtime.nextTick();
        expect(editedEvents).toHaveLength(1);

        // Save memory & promote glossary emit original lineIndex = 2
        host.querySelectorAll('[data-testid="pdf-figure-label-save-memory"]')[1]
            .dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        host.querySelectorAll('[data-testid="pdf-figure-label-promote-glossary"]')[1]
            .dispatchEvent(new dom.window.Event('click', {bubbles: true}));
        expect(memoryEvents).toEqual([{lineIndex: 2}]);
        expect(glossaryEvents).toEqual([{lineIndex: 2}]);

        // Switching figure key resets transient state & renders empty state when no translatable lines
        figureRef.value = makeFigure({key: '2:fig-2', lines: []});
        await runtime.nextTick();
        expect(host.querySelector('.pdf-figure-lightbox-empty')).toBeTruthy();
    });
});
