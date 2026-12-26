/**
 * @file tests/document100xPerformanceBenchmarks.test.ts
 * 文件职责：以完全确定性的基准断言锁定文档与 PDF 翻译 Wave 0–3 的 7 项核心性能不变量，防止后续重构造成数量级性能回退。
 * 主要内容：使用模拟异步延迟、假时钟、Worker 池与 IndexedDB 操作计数间谍以及真实维护的 WOFF2 字体，验证：
 *   1. PDF 4-Worker 并行页面调度（maxConcurrent >= 2 且 <= 4）；
 *   2. parsePdfProgressive Phase-0/1 首屏可见（TTFP）在剩余页完成前产出骨架与前 1..2 页；
 *   3. AI 篇章上下文批量吞吐（>= 20× 模拟提速）与提示词字符数上限（>= 10× 缩减）；
 *   4. 输出超长截断时二分拆批而不永久退化为 singleFallback；
 *   5. 历史存储 v4 重开后批注/进度保存零 rawBytes 重写，且仅写脏 256 段 translationChunks；
 *   6. 插图缓存 set() 在淘汰时对 figureBlobs 零 getAll() 调用；
 *   7. WOFF2 字体 SHA-256 解压一次缓存（重复嵌入复用同一份 SFNT/TTF 字节，仅解码 1 次，同时产生独立可变 fontkit 实例）。
 * 模块边界：纯隔离确定性基准测试，不依赖脆弱的真实墙钟阈值、外网请求或浏览器启动。
 */
import {readFileSync} from 'node:fs';
import {IDBFactory} from 'fake-indexeddb';
import fontkit from '@pdf-lib/fontkit';
import {PDFDocument, StandardFonts} from 'pdf-lib';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {DocumentSegment, ParsedDocument} from '@/src/features/document-translation/core/document';
import {
    createPdfFigureIndexedDbCache,
    PDF_FIGURE_CACHE_BLOB_STORE_NAME,
    PDF_FIGURE_CACHE_META_STORE_NAME,
    type PdfFigureCacheValue,
} from '@/src/features/document-translation/core/pdfFigureCache';
import {createDocumentHistory, type DocumentHistoryRecord} from '@/src/features/document-translation/services/history';
import * as pdfLayoutWorkerPool from '@/src/features/document-translation/services/pdfLayoutWorkerPool';
import {parsePdf, parsePdfProgressive, type PdfProgressiveUpdate} from '@/src/features/document-translation/services/pdfParse';
import {embedPdfReadingFont} from '@/src/features/document-translation/services/pdfReadingFont';
import {
    createDocumentSegmentTranslator,
    type DocumentTranslationGateway,
} from '@/src/features/document-translation/services/translation';

const WOFF2_FONT_BYTES = new Uint8Array(
    readFileSync(new URL('../assets/pdf-fonts/FluentReadNotoSansSC-Regular.woff2', import.meta.url)),
);

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

async function buildSamplePdfBytes(pageCount: number, prefix: string): Promise<Uint8Array> {
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    for (let pageIndex = 1; pageIndex <= pageCount; pageIndex += 1) {
        const page = pdfDoc.addPage([400, 300]);
        page.drawText(`${prefix} page ${pageIndex}.`, {x: 40, y: 200, size: 14, font});
    }
    return pdfDoc.save();
}

function makeFigureCacheValue(seed: number, bytesLength = 64): PdfFigureCacheValue {
    const bytes = new Uint8Array(bytesLength);
    bytes.fill(seed);
    return {
        bytes,
        format: 'png',
        width: 120,
        height: 80,
        lines: [{sourceText: `Label ${seed}`, translatedText: `标签 ${seed}`, bbox: {x0: 0, y0: 0, x1: 60, y1: 18}}],
        updatedAt: 1_000 + seed,
    };
}

function createInstrumentedIdbFactory(baseFactory: IDBFactory = new IDBFactory()) {
    const putCounts = new Map<string, number>();
    const getAllCounts = new Map<string, number>();
    const writtenChunkIndices: number[] = [];

    const resetCounters = () => {
        putCounts.clear();
        getAllCounts.clear();
        writtenChunkIndices.length = 0;
    };

    const wrapDb = (db: IDBDatabase): IDBDatabase => {
        const originalTransaction = db.transaction.bind(db);
        const wrappedTransaction: IDBDatabase['transaction'] = ((
            storeNames: string | Iterable<string>,
            mode?: IDBTransactionMode,
            options?: IDBTransactionOptions,
        ) => {
            const tx = originalTransaction(storeNames, mode, options);
            const originalObjectStore = tx.objectStore.bind(tx);
            tx.objectStore = ((name: string) => {
                const store = originalObjectStore(name);
                const originalPut = store.put.bind(store);
                const originalGetAll = store.getAll.bind(store);
                store.put = ((value: unknown, key?: IDBValidKey) => {
                    putCounts.set(name, (putCounts.get(name) ?? 0) + 1);
                    if (name === 'translationChunks' && value && typeof value === 'object' && 'chunkIndex' in value) {
                        writtenChunkIndices.push(Number((value as {chunkIndex: number}).chunkIndex));
                    }
                    return key === undefined ? originalPut(value) : originalPut(value, key);
                }) as IDBObjectStore['put'];
                store.getAll = ((query?: IDBValidKey | IDBKeyRange | null, count?: number) => {
                    getAllCounts.set(name, (getAllCounts.get(name) ?? 0) + 1);
                    if (query === undefined) return originalGetAll();
                    return count === undefined ? originalGetAll(query) : originalGetAll(query, count);
                }) as IDBObjectStore['getAll'];
                return store;
            }) as IDBTransaction['objectStore'];
            return tx;
        }) as IDBDatabase['transaction'];

        return new Proxy(db, {
            get(target, prop) {
                if (prop === 'transaction') return wrappedTransaction;
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
    };

    const factory = {
        open(name: string, version?: number): IDBOpenDBRequest {
            const request = baseFactory.open(name, version);
            return new Proxy(request, {
                get(target, prop) {
                    if (prop === 'result') {
                        const result = Reflect.get(target, prop, target) as IDBDatabase;
                        return result && typeof result.transaction === 'function' ? wrapDb(result) : result;
                    }
                    const value = Reflect.get(target, prop, target);
                    return typeof value === 'function' ? value.bind(target) : value;
                },
                set(target, prop, value) {
                    return Reflect.set(target, prop, value, target);
                },
            }) as IDBOpenDBRequest;
        },
        deleteDatabase: baseFactory.deleteDatabase.bind(baseFactory),
        cmp: baseFactory.cmp.bind(baseFactory),
        databases: baseFactory.databases.bind(baseFactory),
    } as IDBFactory;

    return {
        factory,
        baseFactory,
        putCount: (store: string) => putCounts.get(store) ?? 0,
        getAllCount: (store: string) => getAllCounts.get(store) ?? 0,
        writtenChunkIndices,
        resetCounters,
    };
}

function isWoff2Magic(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 4
        && bytes[0] === 0x77
        && bytes[1] === 0x4f
        && bytes[2] === 0x46
        && bytes[3] === 0x32;
}

function isSfntMagic(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 4
        && bytes[0] === 0x00
        && bytes[1] === 0x01
        && bytes[2] === 0x00
        && bytes[3] === 0x00;
}

describe('Document & PDF 100x deterministic performance regression benchmarks', () => {
    it('1. dispatches PDF page pipeline work in parallel across up to 4 workers (maxConcurrent >= 2)', async () => {
        const pageCount = 8;
        const bytes = await buildSamplePdfBytes(pageCount, 'Parallel worker');
        vi.stubGlobal('navigator', {hardwareConcurrency: 4});

        const realCreate = pdfLayoutWorkerPool.createPdfComputeWorkerPool;
        let inFlight = 0;
        let maxConcurrent = 0;
        let maxPoolSize = 0;
        const queuedReplies: Array<() => void> = [];
        let dispatched = 0;

        const flushReplies = () => {
            while (queuedReplies.length > 0) {
                queuedReplies.shift()!();
            }
        };

        const pool = realCreate({
            maxWorkers: 4,
            createWorker: () => {
                const port: pdfLayoutWorkerPool.PdfWorkerPort = {
                    onmessage: null,
                    onerror: null,
                    postMessage(message) {
                        inFlight += 1;
                        dispatched += 1;
                        maxConcurrent = Math.max(maxConcurrent, inFlight);
                        maxPoolSize = Math.max(maxPoolSize, pool.size);
                        const response = pdfLayoutWorkerPool.handlePdfComputeWorkerRequest(message);
                        queuedReplies.push(() => {
                            inFlight -= 1;
                            port.onmessage?.({data: response} as MessageEvent<pdfLayoutWorkerPool.PdfComputeWorkerResponse>);
                        });
                        if (queuedReplies.length >= pdfLayoutWorkerPool.PDF_LAYOUT_MAX_WORKERS || dispatched === pageCount) {
                            queueMicrotask(flushReplies);
                        }
                    },
                    terminate: vi.fn(),
                };
                return port;
            },
        });
        vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(pool);

        const parsed = await parsePdf('parallel-8p.pdf', bytes);
        expect(maxPoolSize).toBeGreaterThanOrEqual(2);
        expect(maxPoolSize).toBeLessThanOrEqual(4);
        expect(maxConcurrent).toBeGreaterThanOrEqual(2);
        expect(maxConcurrent).toBeLessThanOrEqual(4);
        expect(parsed.segments.map(s => s.source)).toEqual(
            Array.from({length: pageCount}, (_, idx) => `Parallel worker page ${idx + 1}.`),
        );
    });

    it('2. yields parsePdfProgressive Phase-0 shell and Phase-1 initial pages 1..2 before remaining pages finish', async () => {
        const pageCount = 10;
        const bytes = await buildSamplePdfBytes(pageCount, 'Progressive TTFP');
        vi.stubGlobal('navigator', {hardwareConcurrency: 4});

        const realCreate = pdfLayoutWorkerPool.createPdfComputeWorkerPool;
        const heldRemaining: Array<() => void> = [];
        let remainingReleased = false;
        let initialPhaseObservedBeforeRelease = false;
        let resolveInitialReached!: () => void;
        const initialReached = new Promise<void>(resolve => {
            resolveInitialReached = resolve;
        });

        const pool = realCreate({
            maxWorkers: 4,
            createWorker: () => {
                const port: pdfLayoutWorkerPool.PdfWorkerPort = {
                    onmessage: null,
                    onerror: null,
                    postMessage(message) {
                        const response = pdfLayoutWorkerPool.handlePdfComputeWorkerRequest(message);
                        const reply = () => port.onmessage?.({data: response} as MessageEvent<pdfLayoutWorkerPool.PdfComputeWorkerResponse>);
                        if (message.id <= 2 || remainingReleased) {
                            queueMicrotask(reply);
                        } else {
                            heldRemaining.push(reply);
                        }
                    },
                    terminate: vi.fn(),
                };
                return port;
            },
        });
        vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(pool);

        const updates: Array<{phase: PdfProgressiveUpdate['phase']; completedPages: number; totalPages: number; released: boolean}> = [];
        const session = parsePdfProgressive('ttfp-10p.pdf', bytes, {
            initialPages: 2,
            onUpdate: update => {
                updates.push({
                    phase: update.phase,
                    completedPages: update.completedPages,
                    totalPages: update.totalPages,
                    released: remainingReleased,
                });
                if (update.phase === 'initial') {
                    initialPhaseObservedBeforeRelease = !remainingReleased;
                    expect(update.completedPages).toBe(2);
                    expect(update.totalPages).toBe(pageCount);
                    expect(update.document.binary?.kind).toBe('pdf');
                    if (update.document.binary?.kind === 'pdf') {
                        expect(update.document.binary.pages[0].blocks.length).toBeGreaterThan(0);
                        expect(update.document.binary.pages[1].blocks.length).toBeGreaterThan(0);
                        expect(update.document.binary.pages.slice(2).every(p => p.blocks.length === 0)).toBe(true);
                    }
                    resolveInitialReached();
                }
            },
        });

        await initialReached;
        expect(initialPhaseObservedBeforeRelease).toBe(true);
        expect(updates.slice(0, 2)).toEqual([
            {phase: 'shell', completedPages: 0, totalPages: pageCount, released: false},
            {phase: 'initial', completedPages: 2, totalPages: pageCount, released: false},
        ]);

        // Unblock remaining Phase-2 pages only after verifying TTFP shell + pages 1..2 already arrived.
        remainingReleased = true;
        while (heldRemaining.length > 0) heldRemaining.shift()!();

        const completedDoc = await session.promise;
        expect(completedDoc.segments).toHaveLength(pageCount);
        expect(updates[updates.length - 1]).toEqual({
            phase: 'complete',
            completedPages: pageCount,
            totalPages: pageCount,
            released: true,
        });
    });

    it('3. achieves >= 20x simulated wall-time speedup and >= 10x fewer prompt chars in AI-Context batched mode', async () => {
        vi.useFakeTimers();
        const REQUEST_RTT_MS = 100;
        const SYSTEM_PROMPT_OVERHEAD_CHARS = 1_500;
        const segments: DocumentSegment[] = [];
        for (let chapter = 1; chapter <= 4; chapter += 1) {
            for (let row = 0; row < 16; row += 1) {
                segments.push({
                    id: segments.length,
                    source: `Ch${chapter} item ${row} optics ray line.`,
                    contextLabel: `Chapter ${chapter}`,
                });
            }
        }

        const runWorkload = async (batchTranslation: boolean, batchConcurrency: number) => {
            const startMs = Date.now();
            let requests = 0;
            let promptChars = 0;
            const waitLatency = () => new Promise<void>(resolve => {
                setTimeout(resolve, REQUEST_RTT_MS);
            });
            const gateway: DocumentTranslationGateway = {
                waitUntilReady: () => Promise.resolve(),
                getDefaultService: () => 'ai-bench',
                supportsBatch: () => batchTranslation,
                supportsAIMultiSegment: () => batchTranslation,
                translateText: async source => {
                    requests += 1;
                    await waitLatency();
                    return `译:${source}`;
                },
                translateTextBatch: async sources => {
                    requests += 1;
                    await waitLatency();
                    return sources.map(source => `译:${source}`);
                },
            };
            const translate = createDocumentSegmentTranslator(gateway);
            const promise = translate(segments, {
                fileName: 'bench-ai-context.pdf',
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                enableAIContext: true,
                batchTranslation,
                batchConcurrency,
                batchLimits: {items: 16, characters: 3_500},
                onRequestPrepared: ({segments: batch, discourseContext}) => {
                    const sourceChars = batch.reduce((sum, seg) => sum + seg.source.length, 0);
                    promptChars += SYSTEM_PROMPT_OVERHEAD_CHARS + (discourseContext?.length ?? 0) + sourceChars;
                },
            });
            await vi.runAllTimersAsync();
            const translations = await promise;
            return {
                elapsedMs: Date.now() - startMs,
                requests,
                promptChars,
                translations,
            };
        };

        const serial = await runWorkload(false, 1);
        const batched = await runWorkload(true, 3);

        expect(serial.translations).toEqual(batched.translations);
        expect(serial.requests).toBe(64);
        expect(batched.requests).toBe(4);
        expect(serial.elapsedMs / batched.elapsedMs).toBeGreaterThanOrEqual(20);
        expect(serial.promptChars / batched.promptChars).toBeGreaterThanOrEqual(10);
    });

    it('4. bisects oversized AI-Context batches on output-length limit without tripping singleFallback', async () => {
        const segments: DocumentSegment[] = Array.from({length: 16}, (_, id) => ({
            id,
            source: `Unique bisection segment ${id} with balanced text.`,
            contextLabel: 'Chapter 1',
        }));

        const batchSizes: number[] = [];
        const translateTextSpy = vi.fn(async (source: string) => `single:${source}`);
        const gateway: DocumentTranslationGateway = {
            waitUntilReady: () => Promise.resolve(),
            getDefaultService: () => 'ai-bisect',
            supportsBatch: () => true,
            supportsAIMultiSegment: () => true,
            translateText: translateTextSpy,
            translateTextBatch: async sources => {
                batchSizes.push(sources.length);
                if (sources.length > 4) {
                    throw Object.assign(new Error('output truncated at max_tokens'), {
                        finishReason: 'length',
                        outputLengthExceeded: true,
                    });
                }
                return sources.map(source => `batch:${source}`);
            },
        };

        const translate = createDocumentSegmentTranslator(gateway);
        const translations = await translate(segments, {
            fileName: 'bisect.pdf',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            enableAIContext: true,
            batchTranslation: true,
            batchConcurrency: 1,
            batchLimits: {items: 8, characters: 3_500},
        });

        expect(batchSizes).toEqual([8, 4, 4, 4, 4]);
        expect(translateTextSpy).not.toHaveBeenCalled();
        expect(translations).toEqual(segments.map(seg => `batch:${seg.source}`));
    });

    it('5. performs zero rawBytes rewrites on reopen/annotation/progress saves and writes only dirty 256-segment chunks', async () => {
        const instrumented = createInstrumentedIdbFactory();
        const bytes = new Uint8Array(2048).fill(42);
        const segments = Array.from({length: 600}, (_, id) => ({id, source: `Segment ${id}`}));
        const parsed: ParsedDocument = {
            fileName: 'history-v4.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments,
            binary: {
                kind: 'pdf',
                bytes,
                pages: [{pageNumber: 1, width: 600, height: 800, blocks: [], segmentIndexes: []}],
            },
        };
        const initialTranslations = Array.from({length: 600}, (_, id) => `t-${id}`);
        const baseRecord: DocumentHistoryRecord = {
            id: 'doc-v4-bench',
            name: 'history-v4.pdf',
            format: 'pdf',
            size: bytes.byteLength,
            total: 600,
            completed: 600,
            updatedAt: 1_000,
            bytes,
            mimeType: 'application/pdf',
            translations: initialTranslations,
            fingerprint: 'fp-v4',
            parsed,
            parsedVersion: 1,
        };

        // Initial write persists rawBytes once, parsedSnapshots once, and 3 chunks (0, 1, 2).
        const writer = createDocumentHistory(instrumented.factory);
        expect(await writer.save(baseRecord)).toBe(true);
        expect(instrumented.putCount('rawBytes')).toBe(1);
        expect(instrumented.putCount('parsedSnapshots')).toBe(1);
        expect([...instrumented.writtenChunkIndices].sort((a, b) => a - b)).toEqual([0, 1, 2]);

        // Reopen with a brand-new history instance to simulate a cold reload.
        const reopened = createDocumentHistory(instrumented.factory);
        const loaded = await reopened.loadChecked('doc-v4-bench');
        expect(loaded.status).toBe('ok');
        if (loaded.status !== 'ok' || !loaded.record) throw new Error('Expected persisted v4 record');

        // Annotation-only save after reopen: zero rawBytes, zero parsedSnapshots, zero translationChunks rewrites.
        instrumented.resetCounters();
        const annotatedRecord: DocumentHistoryRecord = {
            ...loaded.record,
            updatedAt: 2_000,
            pdfAnnotations: [{
                id: 'ann-1',
                page: 1,
                kind: 'highlight',
                color: 'yellow',
                quote: 'key phrase',
                note: 'check',
                rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}],
            }],
        };
        const annotationSaved = await reopened.saveChecked(annotatedRecord, loaded.version);
        expect(annotationSaved.status).toBe('saved');
        expect(instrumented.putCount('rawBytes')).toBe(0);
        expect(instrumented.putCount('parsedSnapshots')).toBe(0);
        expect(instrumented.putCount('translationChunks')).toBe(0);

        // Progress save mutating only segment 300 (inside chunk index 1 = [256..511]).
        instrumented.resetCounters();
        const updatedTranslations = [...annotatedRecord.translations];
        updatedTranslations[300] = 't-300-revised';
        if (annotationSaved.status !== 'saved') throw new Error('Expected saved status');
        const progressSaved = await reopened.saveChecked(
            {
                ...annotatedRecord,
                updatedAt: 3_000,
                translations: updatedTranslations,
            },
            annotationSaved.version,
        );
        expect(progressSaved.status).toBe('saved');
        expect(instrumented.putCount('rawBytes')).toBe(0);
        expect(instrumented.putCount('parsedSnapshots')).toBe(0);
        expect(instrumented.putCount('translationChunks')).toBe(1);
        expect(instrumented.writtenChunkIndices).toEqual([1]);

        // Article progress save also performs zero payload or chunk rewrites.
        instrumented.resetCounters();
        expect(await reopened.saveArticleProgress('doc-v4-bench', 0.45)).toBe(true);
        expect(instrumented.putCount('rawBytes')).toBe(0);
        expect(instrumented.putCount('parsedSnapshots')).toBe(0);
        expect(instrumented.putCount('translationChunks')).toBe(0);

        // Verify persisted delta round-trips cleanly.
        const verified = await reopened.load('doc-v4-bench');
        expect(verified?.translations[300]).toBe('t-300-revised');
        expect(verified?.translations[0]).toBe('t-0');
        expect(verified?.translations[599]).toBe('t-599');
        expect(verified?.pdfAnnotations).toHaveLength(1);
    });

    it('6. performs zero figureBlobs getAll() calls during figure cache set() and eviction', async () => {
        const instrumented = createInstrumentedIdbFactory();
        const cache = createPdfFigureIndexedDbCache({
            indexedDB: instrumented.factory,
            maxEntries: 2,
            maxBytes: 1024,
        });

        await cache.set('fig-1', makeFigureCacheValue(1));
        await cache.set('fig-2', makeFigureCacheValue(2));
        await cache.set('fig-3', makeFigureCacheValue(3));
        await cache.set('fig-4', makeFigureCacheValue(4));

        expect(instrumented.putCount(PDF_FIGURE_CACHE_META_STORE_NAME)).toBe(4);
        expect(instrumented.putCount(PDF_FIGURE_CACHE_BLOB_STORE_NAME)).toBe(4);
        expect(instrumented.getAllCount(PDF_FIGURE_CACHE_BLOB_STORE_NAME)).toBe(0);
        expect(instrumented.getAllCount(PDF_FIGURE_CACHE_META_STORE_NAME)).toBe(4);
        expect(await cache.size()).toBe(2);
        expect(await cache.get('fig-1')).toBeUndefined();
        expect(await cache.get('fig-2')).toBeUndefined();
        expect((await cache.get('fig-3'))?.lines[0].sourceText).toBe('Label 3');
        expect((await cache.get('fig-4'))?.lines[0].sourceText).toBe('Label 4');
    });

    it('7. decodes WOFF2 font bytes once via SHA-256 cache while yielding fresh mutable fontkit instances', async () => {
        let woff2DecodeCalls = 0;
        const createdFontInstances: object[] = [];
        const originalCreate = fontkit.create.bind(fontkit);
        vi.spyOn(fontkit, 'create').mockImplementation(((buffer: Uint8Array, postscriptName?: string) => {
            if (isWoff2Magic(buffer)) woff2DecodeCalls += 1;
            const instance = originalCreate(buffer, postscriptName);
            createdFontInstances.push(instance as object);
            return instance;
        }) as typeof fontkit.create);

        const pdf1 = await PDFDocument.create();
        const pdf2 = await PDFDocument.create();
        const embeddedBytesArg: Uint8Array[] = [];
        const origEmbed1 = pdf1.embedFont.bind(pdf1);
        const origEmbed2 = pdf2.embedFont.bind(pdf2);
        vi.spyOn(pdf1, 'embedFont').mockImplementation(((fontData, options) => {
            if (fontData instanceof Uint8Array) embeddedBytesArg.push(fontData);
            return origEmbed1(fontData, options);
        }) as typeof pdf1.embedFont);
        vi.spyOn(pdf2, 'embedFont').mockImplementation(((fontData, options) => {
            if (fontData instanceof Uint8Array) embeddedBytesArg.push(fontData);
            return origEmbed2(fontData, options);
        }) as typeof pdf2.embedFont);

        // Pass distinct copies so the SHA-256 cache (not just WeakMap buffer identity) is exercised.
        const copy1 = WOFF2_FONT_BYTES.slice();
        const copy2 = WOFF2_FONT_BYTES.slice();
        const embedded1 = await embedPdfReadingFont(pdf1, copy1);
        const embedded2 = await embedPdfReadingFont(pdf2, copy2);

        expect(woff2DecodeCalls).toBe(1);
        expect(embeddedBytesArg).toHaveLength(2);
        expect(isSfntMagic(embeddedBytesArg[0]!)).toBe(true);
        expect(embeddedBytesArg[0]).toBe(embeddedBytesArg[1]);

        // Ensure each embed receives an isolated mutable fontkit instance (never shared across embeds).
        const embedFont1 = (embedded1.font as unknown as {embedder?: {font?: Record<string, unknown>}}).embedder?.font;
        const embedFont2 = (embedded2.font as unknown as {embedder?: {font?: Record<string, unknown>}}).embedder?.font;
        expect(embedFont1).toBeDefined();
        expect(embedFont2).toBeDefined();
        expect(embedFont1).not.toBe(embedFont2);
        expect(createdFontInstances.length).toBeGreaterThanOrEqual(3);

        const sentinel = Symbol('isolated-mutation');
        embedFont1!.__frBenchmarkMarker = sentinel;
        expect(embedFont2!.__frBenchmarkMarker).toBeUndefined();
    });
});
