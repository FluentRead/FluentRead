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
    existingStores?: boolean;
    failOps?: Partial<Record<'get' | 'put' | 'delete' | 'clear' | 'count' | 'getAll', 'request-error' | 'request-error-null' | 'tx-error' | 'tx-error-null' | 'tx-abort' | 'tx-abort-null'>>;
    initialMeta?: Array<{key: string; value: unknown}>;
    initialBlobs?: Array<{key: string; bytes: Uint8Array}>;
}

function createMockIdbFactory(options: MockIdbOptions = {}): {
    factory: IDBFactory;
    metaRecords: Map<string, Record<string, unknown>>;
    blobRecords: Map<string, {key: string; bytes: Uint8Array}>;
    blobGetAllCalls: number[];
} {
    const metaRecords = new Map<string, Record<string, unknown>>();
    for (const item of options.initialMeta ?? []) {
        metaRecords.set(item.key, item.value as Record<string, unknown>);
    }
    const blobRecords = new Map<string, {key: string; bytes: Uint8Array}>();
    for (const item of options.initialBlobs ?? []) blobRecords.set(item.key, item);
    const createdStores = new Set<string>(options.existingStores ? ['figureMeta', 'figureBlobs'] : []);
    const blobGetAllCalls: number[] = [];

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
                transaction: (_storeNames: string | string[], _mode?: IDBTransactionMode) => {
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

                    (tx as unknown as {objectStore: (name: string) => IDBObjectStore}).objectStore = (name: string) => {
                        const isBlob = name === 'figureBlobs';
                        const storeMap = (isBlob ? blobRecords : metaRecords) as Map<string, any>;
                        return {
                            get: (key: string) => makeReq('get', () => storeMap.get(key)),
                            put: (value: {key: string}) => makeReq('put', () => {
                                storeMap.set(value.key, value);
                                return value.key;
                            }),
                            delete: (key: string) => makeReq('delete', () => {
                                storeMap.delete(key);
                                return undefined;
                            }),
                            clear: () => makeReq('clear', () => {
                                storeMap.clear();
                                return undefined;
                            }),
                            count: () => makeReq('count', () => storeMap.size),
                            getAll: () => makeReq('getAll', () => {
                                if (isBlob) blobGetAllCalls.push(1);
                                return [...storeMap.values()];
                            }),
                        } as unknown as IDBObjectStore;
                    };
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

    return {factory, metaRecords, blobRecords, blobGetAllCalls};
}

describe('pdfFigureCache content hashing, LRU/IndexedDB storage, and line correction', () => {
    it('hashes raw PNG bytes decoded from Data URL and Uint8Array payloads asynchronously and isolates cache keys by metadata', async () => {
        expect(PDF_FIGURE_CACHE_VERSION).toBe(3);
        expect(PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES).toBe(64);
        expect(PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES).toBe(24 * 1024 * 1024);

        const pngBase64 = btoa(String.fromCharCode(...MINIMAL_PNG));
        const hashFromDataUrl = await hashPdfFigureContent(`data:image/png;base64,${pngBase64}`);
        const hashFromBytes = await hashPdfFigureContent(MINIMAL_PNG);
        const hashFromSlice = await hashPdfFigureContent(new Uint8Array([0, ...MINIMAL_PNG, 9]).subarray(1, 1 + MINIMAL_PNG.length));
        const hashB = await hashPdfFigureContent(new Uint8Array([1, 2, 3]));
        const hashPlain = await hashPdfFigureContent('plain-text-payload');
        expect(hashFromDataUrl).toHaveLength(64);
        expect(hashFromDataUrl).toBe(hashFromBytes);
        expect(hashFromSlice).toBe(hashFromBytes);
        expect(hashB).toHaveLength(64);
        expect(hashFromDataUrl).not.toBe(hashB);
        expect(hashPlain).toHaveLength(64);

        const baseKey = await buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA=',
            sourceLanguage: '  ',
            targetLanguage: 'ZH-CN',
        });
        const sameKey = await buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA=',
            sourceLanguage: 'auto',
            targetLanguage: 'zh-cn',
            serviceId: 'default',
            modelId: '   ',
            glossaryRevision: '',
        });
        expect(baseKey).toBe(sameKey);

        const modelA = await buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA=',
            sourceLanguage: 'en',
            targetLanguage: 'zh-cn',
            serviceId: 'openai',
            modelId: 'GPT-4o',
        });
        const modelASame = await buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA=',
            sourceLanguage: 'en',
            targetLanguage: 'zh-cn',
            serviceId: 'openai',
            modelId: 'gpt-4o',
        });
        const modelB = await buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA=',
            sourceLanguage: 'en',
            targetLanguage: 'zh-cn',
            serviceId: 'openai',
            modelId: 'gpt-4o-mini',
        });
        expect(modelA).toBe(modelASame);
        expect(modelA).not.toBe(modelB);

        const differentService = await buildPdfFigureCacheKey({
            imageData: 'data:image/png;base64,AAA=',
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

    it('supports split figureMeta + figureBlobs IndexedDB L2 persistence, metadata-only pruning, corruption handling, and graceful fallback', async () => {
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

        const pngEntry = makeCacheValue(6, 500, {unchanged: true});
        const jpegEntry = makeCacheValue(4, 450, {format: 'jpeg'});
        // Full IndexedDB mock with initial records (including corrupt records & missing blob)
        const {factory, metaRecords, blobRecords, blobGetAllCalls} = createMockIdbFactory({
            existingStores: false,
            initialMeta: [
                {key: 'corrupt', value: {key: 'corrupt', bad: true, updatedAt: 50, byteLength: Number.NaN}},
                {key: 'corrupt-null', value: {key: 'corrupt-null'}},
                {key: 'corrupt-prim', value: 42},
                {key: 'missing-blob', value: {key: 'missing-blob', format: 'png', width: 10, height: 10, lines: [], byteLength: 4, updatedAt: 60}},
                {key: 'persisted', value: {key: 'persisted', format: 'png', width: pngEntry.width, height: pngEntry.height, lines: pngEntry.lines, unchanged: true, byteLength: 6, updatedAt: 500}},
                {key: 'persisted-jpeg', value: {key: 'persisted-jpeg', format: 'jpeg', width: jpegEntry.width, height: jpegEntry.height, lines: jpegEntry.lines, byteLength: 4, updatedAt: 450}},
            ],
            initialBlobs: [
                {key: 'persisted', bytes: pngEntry.bytes},
                {key: 'persisted-jpeg', bytes: jpegEntry.bytes},
            ],
        });
        const idbCache = createPdfFigureIndexedDbCache({indexedDB: factory, maxEntries: 2, maxBytes: 16});
        // L1 miss -> L2 hit hydrates L1 (covers both png and jpeg valid formats)
        const loaded = await idbCache.get('persisted');
        expect(loaded?.bytes.byteLength).toBe(6);
        expect(loaded?.unchanged).toBe(true);
        const loadedJpeg = await idbCache.get('persisted-jpeg');
        expect(loadedJpeg?.format).toBe('jpeg');
        // Second read hits L1 directly
        expect(await idbCache.get('persisted')).toBeDefined();
        // Corrupt & missing records return undefined
        expect(await idbCache.get('corrupt')).toBeUndefined();
        expect(await idbCache.get('corrupt-null')).toBeUndefined();
        expect(await idbCache.get('corrupt-prim')).toBeUndefined();
        metaRecords.delete('corrupt-prim');
        expect(await idbCache.get('missing-blob')).toBeUndefined();
        expect(await idbCache.get('not-found')).toBeUndefined();

        // Writing new entries triggers pruneDb on figureMeta ONLY (never calls getAll on figureBlobs)
        await idbCache.set('new-1', makeCacheValue(8, 1000, {unchanged: true}));
        await idbCache.set('new-2', makeCacheValue(8, 2000));
        expect(blobGetAllCalls).toHaveLength(0);
        expect(await idbCache.size()).toBe(2);
        expect(metaRecords.has('new-1')).toBe(true);
        expect(metaRecords.has('new-2')).toBe(true);
        expect(blobRecords.has('new-1')).toBe(true);
        expect(blobRecords.has('new-2')).toBe(true);
        expect(metaRecords.has('corrupt')).toBe(false);
        expect(blobRecords.has('persisted')).toBe(false);

        // Delete & clear hit both IDB stores
        await idbCache.delete('new-1');
        expect(metaRecords.has('new-1')).toBe(false);
        expect(blobRecords.has('new-1')).toBe(false);
        await idbCache.clear();
        expect(metaRecords.size).toBe(0);
        expect(blobRecords.size).toBe(0);

        // Existing stores skip createObjectStore & respect default globalThis.indexedDB when omitted
        const existing = createMockIdbFactory({existingStores: true});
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

        // Lifecycle resilience: sync throw doesn't pin null, onblocked clears dbPromise & closes late open,
        // onversionchange closes & clears dbPromise, upgrade deletes superseded 'figures' store, pruneDb serializes.
        let openCalls = 0;
        const closedDbs: string[] = [];
        const deletedStores: string[] = [];
        const lifecycleFactory = {
            open: () => {
                openCalls += 1;
                const call = openCalls;
                if (call === 1) throw new Error('sync open failure');
                const req: Record<string, unknown> = {};
                const storeSet = new Set<string>(call === 3 ? ['figures'] : ['figureMeta', 'figureBlobs']);
                const db = {
                    objectStoreNames: {contains: (name: string) => storeSet.has(name)},
                    createObjectStore: (name: string) => { storeSet.add(name); return {}; },
                    deleteObjectStore: (name: string) => { deletedStores.push(name); storeSet.delete(name); },
                    close: () => { closedDbs.push(`db-${call}`); },
                    onversionchange: null as (() => void) | null,
                    transaction: () => {
                        const tx: Record<string, unknown> = {
                            error: null,
                            oncomplete: null,
                            onerror: null,
                            onabort: null,
                        };
                        let pruneRejectOnce = call === 3;
                        tx.objectStore = () => ({
                            put: () => ({}),
                            delete: () => ({}),
                            clear: () => ({}),
                            count: () => {
                                const r: Record<string, unknown> = {};
                                queueMicrotask(() => { r.result = 0; (r.onsuccess as (() => void) | undefined)?.(); });
                                return r;
                            },
                            getAll: () => {
                                const r: Record<string, unknown> = {};
                                queueMicrotask(() => {
                                    if (pruneRejectOnce) {
                                        pruneRejectOnce = false;
                                        (r.onerror as (() => void) | undefined)?.();
                                        return;
                                    }
                                    r.result = [];
                                    (r.onsuccess as (() => void) | undefined)?.();
                                });
                                return r;
                            },
                        });
                        queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
                        return tx;
                    },
                };
                req.result = db;
                queueMicrotask(() => {
                    if (call === 2) {
                        (req.onblocked as (() => void) | undefined)?.();
                        (req.onerror as (() => void) | undefined)?.();
                        // Late onsuccess after onblocked must close the stale connection instead of leaking it
                        (req.onsuccess as (() => void) | undefined)?.();
                        return;
                    }
                    if (call === 3) (req.onupgradeneeded as (() => void) | undefined)?.();
                    (req.onsuccess as (() => void) | undefined)?.();
                    if (call === 3) queueMicrotask(() => {
                        db.onversionchange?.();
                        db.onversionchange?.();
                    });
                });
                return req;
            },
        } as unknown as IDBFactory;

        const resilient = createPdfFigureIndexedDbCache({indexedDB: lifecycleFactory});
        expect(await resilient.size()).toBe(0); // call 1 throws synchronously -> not cached
        expect(await resilient.size()).toBe(0); // call 2 hits onblocked -> closes late open & resets dbPromise
        expect(closedDbs).toContain('db-2');
        await Promise.all([
            resilient.set('s1', makeCacheValue(4, 10)),
            resilient.set('s2', makeCacheValue(4, 20)),
        ]); // call 3 deletes legacy 'figures' store & serializes pruneDb even when first prune rejects
        expect(deletedStores).toEqual(['figures']);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(closedDbs).toContain('db-3');
        expect(await resilient.size()).toBe(0); // call 4 reopens cleanly after onversionchange
        expect(openCalls).toBe(4);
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
            cropFigure: async () => ({image: 'data:image/png;base64,RkxBS1k=', width: 120, height: 80}),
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
                cropFigure: async () => ({image: 'data:image/png;base64,Q1JPUA==', width: 120, height: 80}),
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
                cropFigure: async () => ({image: 'data:image/png;base64,Q1JPUDI=', width: 120, height: 80}),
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
            cropFigure: async () => ({image: 'data:image/png;base64,WA==', width: 120, height: 80}),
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
            cropFigure: async () => ({image: 'data:image/png;base64,WQ==', width: 120, height: 80}),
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
            cropFigure: async () => {isCurrentFlag = false; return {image: 'data:image/png;base64,Wg==', width: 120, height: 80};},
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
            cropFigure: async () => ({image: 'data:image/png;base64,Rg==', width: 120, height: 80}),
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
            cropFigure: async () => {abortCtrl.abort(); return {image: 'data:image/png;base64,QQ==', width: 120, height: 80};},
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

    it('batches same-page figure renders via cropPageFigures and falls back cleanly on error or abort', async () => {
        const baseDoc = makePdfDocument();
        const multiDoc: ParsedDocument = {
            ...baseDoc,
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
                pages: [
                    {
                        pageNumber: 1,
                        width: 400,
                        height: 600,
                        sourceRotation: 90,
                        blocks: [{
                            segmentIndex: -1,
                            source: 'Figure 1: Architecture overview.',
                            x: 10, y: 105, width: 160, height: 14,
                            fontSize: 10, lineHeight: 12, lineCount: 1,
                            fontFamily: 'sans-serif', fontWeight: 400, textAlign: 'left', kind: 'caption',
                        }],
                        segmentIndexes: [],
                        preservedRegions: [
                            {id: 'fig-1', kind: 'figure', x: 10, y: 20, width: 120, height: 80, hasRasterImage: true},
                            {id: 'fig-2', kind: 'figure', x: 150, y: 20, width: 120, height: 80, hasRasterImage: true},
                        ],
                    },
                    {
                        pageNumber: 2,
                        width: 400,
                        height: 600,
                        blocks: [],
                        segmentIndexes: [],
                        preservedRegions: [
                            {id: 'fig-3', kind: 'figure', x: 10, y: 20, width: 120, height: 80, hasRasterImage: true},
                        ],
                    },
                ],
            },
        };
        const cropFigure = vi.fn(async () => ({image: 'data:image/png;base64,U0lORw==', width: 120, height: 80}));
        const cropPageFigures = vi.fn(async ({rects}: {rects: readonly unknown[]}) =>
            rects.map((_, idx) => (idx === 0 ? undefined as unknown as {image: string; width: number; height: number} : {image: 'data:image/png;base64,QkFUQ0g=', width: 120, height: 80})));
        const workflow = createPdfFigureImageWorkflow({
            cropFigure,
            cropPageFigures,
            recognizeAndRender: async ({translateTexts}) => {
                expect(await translateTexts([])).toEqual([]);
                expect(await translateTexts(['A', 'A', 'B'])).toEqual(['A', 'A', 'B']);
                return {bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []};
            },
        });
        const results = await workflow.translateAll(multiDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            pageNumbers: new Set([1, 2]),
            translateTexts: async () => [],
            isCurrent: () => true,
        });
        expect(results).toHaveLength(3);
        expect(cropPageFigures).toHaveBeenCalledTimes(1);
        expect(cropPageFigures).toHaveBeenCalledWith(expect.objectContaining({pageNumber: 1, sourceRotation: 90}));
        expect(cropFigure).toHaveBeenCalledTimes(2);

        // Also cover batch without sourceRotation and rerenderCorrectedPdfFigure with sourceRotation
        const unrotatedBatchDoc: ParsedDocument = {
            ...multiDoc,
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
                pages: [{...(multiDoc.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages[0], sourceRotation: undefined}],
            },
        };
        const unrotatedBatch = vi.fn(async ({rects}: {rects: readonly unknown[]}) =>
            rects.map(() => ({image: 'data:image/png;base64,QkFUQ0g=', width: 120, height: 80})));
        const unrotatedWf = createPdfFigureImageWorkflow({
            cropFigure: vi.fn(),
            cropPageFigures: unrotatedBatch,
            recognizeAndRender: async ({translateTexts}) => {
                await translateTexts(['X']);
                return {bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []};
            },
        });
        expect(await unrotatedWf.translateAll(unrotatedBatchDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => true,
        })).toHaveLength(2);
        const rotatedCrop = vi.fn(async () => ({image: 'data:image/png;base64,Uk9U', width: 120, height: 80}));
        await rerenderCorrectedPdfFigure({
            document: multiDoc,
            figure: makeFigure(),
            lineIndex: 0,
            nextText: '旋转编码器',
            targetLanguage: 'zh-CN',
            ports: {
                cropFigure: rotatedCrop,
                rerenderLines: async ({lines}) => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: [...lines]}),
            },
        });
        expect(rotatedCrop).toHaveBeenCalledWith(expect.objectContaining({sourceRotation: 90}));

        // Batch error falls back cleanly to single cropFigure
        const fallbackCrop = vi.fn(async () => ({image: 'data:image/png;base64,RkI=', width: 120, height: 80}));
        const fallbackWf = createPdfFigureImageWorkflow({
            cropFigure: fallbackCrop,
            cropPageFigures: vi.fn(async () => {throw new Error('batch boom');}),
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []}),
        });
        const fallbackResults = await fallbackWf.translateAll(multiDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        expect(fallbackResults).toHaveLength(3);
        expect(fallbackCrop).toHaveBeenCalledTimes(3);

        // Abort inside cropPageFigures stops cleanly without invoking onFigureError
        const ctrl = new AbortController();
        const abortOnError = vi.fn();
        const abortWf = createPdfFigureImageWorkflow({
            cropFigure: vi.fn(),
            cropPageFigures: vi.fn(async () => {ctrl.abort(); throw new Error('aborted batch');}),
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 120, height: 80, lines: []}),
        });
        expect(await abortWf.translateAll(multiDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            signal: ctrl.signal,
            translateTexts: async t => t,
            isCurrent: () => true,
            onFigureError: abortOnError,
        })).toEqual([]);
        expect(abortOnError).not.toHaveBeenCalled();

        // Non-base64 data URL hashes cleanly via UTF-8 fallback
        expect(await hashPdfFigureContent('data:image/svg+xml,<svg/>')).toHaveLength(64);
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
