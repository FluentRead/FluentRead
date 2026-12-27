/**
 * @file tests/pdfOcrPipeline.test.ts
 * 文件职责：验证可插拔 PDF OCR 引擎注册表与流式逐页/混合页区域识别管线的全部路径与边界条件。
 * 主要内容：测试 createPdfOcrEngineRegistry 注册/覆盖/路由、streamRecognizePdfDocument 动态阅读优先调度、增量快照前缀复用、onPageRecognized 新增片段编号、混合页 ocrRegions 合并、乱码页识别以及单页故障隔离与取消处理。
 * 模块边界：仅通过纯内存 ParsedDocument 与桩 OCR 引擎验证服务编排，不加载真实模型、PDF.js 或浏览器 Canvas。
 */
import {describe, expect, it, vi} from 'vitest';
import type {ParsedDocument, PdfDocumentBlock, PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {
    createLegacyPdfOcrEngine,
    createPdfOcrEngineRegistry,
    streamRecognizePdfDocument,
    type PdfOcrEngine,
    type PdfPageRecognizedEvent,
} from '@/src/features/document-translation/services/pdfOcrPipeline';
import {hasPdfPagesNeedingOcr, pdfPagesNeedingOcr, pdfPagesWithOcrRegions} from '@/src/features/document-translation/services/pdfOcr';

const scannedPage = (pageNumber: number, extra: Partial<PdfDocumentPage> = {}): PdfDocumentPage => ({
    pageNumber,
    width: 600,
    height: 800,
    segmentIndexes: [],
    blocks: [],
    scanned: true,
    classification: 'scanned',
    ...extra,
});

const nativeBlock = (segmentIndex: number, source: string, y = 60): PdfDocumentBlock => ({
    segmentIndex,
    source,
    x: 40,
    y,
    width: 480,
    height: 16,
    fontSize: 11,
    lineHeight: 14,
    lineCount: 1,
    fontFamily: 'sans-serif',
    fontWeight: 400,
    textAlign: 'left',
    kind: 'text',
});

const makePdf = (pages: PdfDocumentPage[], sources: string[] = []): ParsedDocument => ({
    fileName: 'scan.pdf',
    format: 'pdf',
    label: 'PDF 文件',
    parts: [],
    segments: sources.map((source, id) => ({id, source, role: 'paragraph'})),
    binary: {kind: 'pdf', bytes: new Uint8Array([37, 80, 68, 70, 45]), pages},
});

describe('pdfOcrPipeline', () => {
    it('registers, replaces, lists, and resolves pluggable OCR engines by page context', () => {
        const visionEngine: PdfOcrEngine = {
            id: 'vision',
            supports: ctx => ctx.sourceLanguage === 'ko' || ctx.classification === 'garbled-text',
            recognizePage: vi.fn(async () => []),
        };
        const localEngine = createLegacyPdfOcrEngine(async () => [], 'paddle');
        const registry = createPdfOcrEngineRegistry([visionEngine, localEngine]);
        expect(registry.list().map(e => e.id)).toEqual(['vision', 'paddle']);
        expect(registry.get('paddle')).toBe(localEngine);
        expect(registry.resolve({pageNumber: 1, width: 600, height: 800, sourceLanguage: 'ko'})?.id).toBe('vision');
        expect(registry.resolve({pageNumber: 1, width: 600, height: 800, sourceLanguage: 'en'})?.id).toBe('paddle');

        const replacement: PdfOcrEngine = {id: 'paddle', supports: () => true, recognizePage: vi.fn(async () => [])};
        registry.register(replacement);
        expect(registry.list()).toHaveLength(2);
        expect(registry.get('paddle')).toBe(replacement);
    });

    it('dynamically re-prioritizes pending pages via priorityPage and reuses unchanged prefix page references', async () => {
        const source = makePdf([
            scannedPage(1),
            scannedPage(2),
            scannedPage(3),
            scannedPage(4),
        ]);
        let currentVisiblePage: number | undefined = undefined;
        const visitedOrder: number[] = [];
        const events: PdfPageRecognizedEvent[] = [];
        const checkpoints: ParsedDocument[] = [];
        const engine = createLegacyPdfOcrEngine(async ({pageNumber}) => {
            visitedOrder.push(pageNumber);
            // 首轮 priorityPage 返回 undefined 时顺序领取第 1 页；随后用户跳到第 4 页，下一轮优先第 4 页再回第 2 页
            if (pageNumber === 1) currentVisiblePage = 4;
            else if (pageNumber === 4) currentVisiblePage = 2;
            else currentVisiblePage = Number.NaN;
            return [{text: `Recognized body text on page ${pageNumber} for streaming.`, x: 40, y: 100, width: 420, height: 14}];
        });

        const result = await streamRecognizePdfDocument(source, engine, {
            priorityPage: () => currentVisiblePage,
            onCheckpoint: doc => checkpoints.push(doc),
            onPageRecognized: event => events.push(event),
        });

        expect(visitedOrder).toEqual([1, 4, 2, 3]);
        expect(events.map(e => [e.pageNumber, e.completedPages, e.totalPages, e.newSegmentIds])).toEqual([
            [1, 1, 4, [0]],
            [4, 2, 4, [1]],
            [2, 3, 4, [1]],
            [3, 4, 4, [2]],
        ]);
        // 第 1 页在后续页更新时偏移未变，应直接复用原页对象引用而非重复克隆
        const page1AfterFirst = (checkpoints[0].binary as {pages: PdfDocumentPage[]}).pages[0];
        const page1AfterSecond = (checkpoints[1].binary as {pages: PdfDocumentPage[]}).pages[0];
        expect(page1AfterSecond).toBe(page1AfterFirst);
        expect(result.segments.map(s => s.id)).toEqual([0, 1, 2, 3]);
    });

    it('supports hybrid page region OCR alongside native text without discarding native blocks', async () => {
        const hybridPage: PdfDocumentPage = {
            pageNumber: 1,
            width: 600,
            height: 800,
            segmentIndexes: [0],
            blocks: [nativeBlock(0, 'Native introduction paragraph.')],
            classification: 'hybrid',
            ocrRegions: [{id: 'hybrid-image-1', x: 40, y: 200, width: 400, height: 200, reason: 'embedded-image'}],
        };
        const garbledPage: PdfDocumentPage = scannedPage(2, {
            scanned: false,
            classification: 'garbled-text',
            ocrRegions: [{id: 'page-garbled', x: 0, y: 0, width: 600, height: 800, reason: 'garbled-glyphs'}],
        });
        const doc = makePdf([hybridPage, garbledPage], ['Native introduction paragraph.']);

        expect(hasPdfPagesNeedingOcr(doc)).toBe(true);
        expect(hasPdfPagesNeedingOcr(makePdf([hybridPage], ['Native introduction paragraph.']))).toBe(false);
        expect(hasPdfPagesNeedingOcr(null)).toBe(false);
        expect(pdfPagesNeedingOcr(doc)).toEqual([1]);
        expect(pdfPagesWithOcrRegions(doc)).toEqual([0]);
        expect(pdfPagesWithOcrRegions(null)).toEqual([]);

        const engine: PdfOcrEngine = {
            id: 'hybrid-capable',
            supports: () => true,
            recognizePage: vi.fn(async () => [{text: 'Recovered garbled page text.', x: 40, y: 120, width: 320, height: 14}]),
            recognizeRegion: vi.fn(async () => [
                {text: 'Embedded table cell text inside hybrid image.', x: 60, y: 240, width: 300, height: 14},
                {text: '', x: 60, y: 260, width: 40, height: 12, needsReview: true},
            ]),
        };

        const events: PdfPageRecognizedEvent[] = [];
        const recognized = await streamRecognizePdfDocument(doc, engine, {
            includeHybridRegions: true,
            onPageRecognized: event => events.push(event),
        });

        expect(engine.recognizeRegion).toHaveBeenCalledOnce();
        expect(engine.recognizePage).toHaveBeenCalledOnce();
        expect(recognized.segments.map(s => s.source)).toEqual([
            'Native introduction paragraph.',
            'Embedded table cell text inside hybrid image.',
            'Recovered garbled page text.',
        ]);
        expect(events[0].newSegmentIds).toEqual([1]);
        expect(events[1].newSegmentIds).toEqual([2]);

        // Once recognized, both garbled-text and hybrid pages exit pending OCR state and a second pass is a strict no-op
        expect(pdfPagesNeedingOcr(recognized)).toEqual([]);
        expect(hasPdfPagesNeedingOcr(recognized)).toBe(false);
        expect(pdfPagesWithOcrRegions(recognized)).toEqual([]);
        const secondPass = await streamRecognizePdfDocument(recognized, engine, {includeHybridRegions: true});
        expect(secondPass).toBe(recognized);
        expect(engine.recognizeRegion).toHaveBeenCalledOnce();
        expect(engine.recognizePage).toHaveBeenCalledOnce();

        // Explicit pageIndexes + includeHybridRegions on an already-recognized hybrid page must NOT duplicate blocks or segments
        const explicitHybridRerun = await streamRecognizePdfDocument(recognized, engine, {
            includeHybridRegions: true,
            pageIndexes: [0],
        });
        expect(explicitHybridRerun).toBe(recognized);
        expect(explicitHybridRerun.segments).toHaveLength(3);
        expect((explicitHybridRerun.binary as {pages: PdfDocumentPage[]}).pages[0].blocks).toHaveLength(2);
        expect(engine.recognizeRegion).toHaveBeenCalledOnce();
        expect(engine.recognizePage).toHaveBeenCalledOnce();

        // Explicit full-page re-OCR (without includeHybridRegions) on an already-recognized garbled page remains allowed
        const explicitGarbledRerun = await streamRecognizePdfDocument(recognized, engine, {pageIndexes: [1]});
        expect(engine.recognizePage).toHaveBeenCalledTimes(2);
        expect(explicitGarbledRerun.segments).toHaveLength(3);

        // Hybrid page with empty region recognition + explicit pageIndexes (useCache: false)
        const emptyRegionEngine: PdfOcrEngine = {
            id: 'empty-region',
            supports: () => true,
            recognizePage: async () => [],
            recognizeRegion: vi.fn(async () => []),
        };
        const unchangedHybrid = await streamRecognizePdfDocument(makePdf([hybridPage], ['Native introduction paragraph.']), emptyRegionEngine, {
            includeHybridRegions: true,
            pageIndexes: [0],
        });
        expect(unchangedHybrid.segments).toHaveLength(1);
        expect(emptyRegionEngine.recognizeRegion).toHaveBeenCalledWith(expect.objectContaining({useCache: false}));

        // Hybrid page with an engine that does NOT implement recognizeRegion skips cleanly
        const pageOnlyEngine = createLegacyPdfOcrEngine(async () => []);
        const skippedHybrid = await streamRecognizePdfDocument(makePdf([hybridPage], ['Native introduction paragraph.']), pageOnlyEngine, {
            includeHybridRegions: true,
        });
        expect(skippedHybrid.segments).toHaveLength(1);
    });

    it('handles missing engine and per-page failures under both strict and continueOnError modes', async () => {
        const emptyRegistry = createPdfOcrEngineRegistry([]);
        const doc = makePdf([scannedPage(1), scannedPage(2)]);
        await expect(streamRecognizePdfDocument(doc, emptyRegistry)).rejects.toThrow('未找到支持第 1 页的 OCR 引擎');

        const missingEvents: PdfPageRecognizedEvent[] = [];
        await streamRecognizePdfDocument(doc, emptyRegistry, {
            continueOnError: true,
            onPageRecognized: e => missingEvents.push(e),
        });
        expect(missingEvents).toHaveLength(2);
        expect(missingEvents[0].failedPageError).toContain('未找到支持第 1 页的 OCR 引擎');

        const flakyEngine = createLegacyPdfOcrEngine(async ({pageNumber}) => {
            if (pageNumber === 1) throw new Error('temporary GPU failure');
            if (pageNumber === 2) throw 'non-error string failure';
            return [{text: 'Page 3 succeeded cleanly.', x: 40, y: 100, width: 300, height: 14}];
        });
        const events: PdfPageRecognizedEvent[] = [];
        const doc3 = makePdf([scannedPage(1), scannedPage(2), scannedPage(3)]);
        const out = await streamRecognizePdfDocument(doc3, flakyEngine, {
            continueOnError: true,
            onPageRecognized: e => events.push(e),
        });
        expect(events[0].failedPageError).toBe('temporary GPU failure');
        expect(events[1].failedPageError).toBe('non-error string failure');
        expect(events[2].failedPageError).toBeUndefined();
        expect(out.segments.map(s => s.source)).toEqual(['Page 3 succeeded cleanly.']);

        // Equidistant priorityPage tie-breaking picks forward reading direction (>= target) regardless of queue order
        const tieOrder: number[] = [];
        const tieEngine = createLegacyPdfOcrEngine(async ({pageNumber}) => {
            tieOrder.push(pageNumber);
            return [{text: `Tie page ${pageNumber}`, x: 40, y: 100, width: 200, height: 14}];
        });
        await streamRecognizePdfDocument(makePdf([scannedPage(1), scannedPage(3)]), tieEngine, {
            priorityPage: () => 2,
        });
        expect(tieOrder).toEqual([3, 1]);

        const reverseTieOrder: number[] = [];
        const reverseTieEngine = createLegacyPdfOcrEngine(async ({pageNumber}) => {
            reverseTieOrder.push(pageNumber);
            return [{text: `Rev ${pageNumber}`, x: 40, y: 100, width: 200, height: 14}];
        });
        await streamRecognizePdfDocument(makePdf([
            scannedPage(1),
            {pageNumber: 2, width: 600, height: 800, segmentIndexes: [0], blocks: [nativeBlock(0, 'Native middle')], classification: 'native'},
            scannedPage(3),
        ], ['Native middle']), reverseTieEngine, {
            startPage: 1,
            priorityPage: () => 2,
        });
        expect(reverseTieOrder).toEqual([3, 1]);
    });

    it('materializes dirty scanned slots after a native prefix page when no checkpoint callback is supplied', async () => {
        const mixed = makePdf([
            {pageNumber: 1, width: 600, height: 800, segmentIndexes: [0, 1], blocks: [nativeBlock(0, 'Native one', 60), nativeBlock(1, 'Native two', 120)], classification: 'native'},
            scannedPage(2),
            scannedPage(3),
        ], ['Native one', 'Native two']);
        const engine = createLegacyPdfOcrEngine(async ({pageNumber}) => [
            {text: `OCR text on page ${pageNumber}.`, x: 40, y: 100, width: 280, height: 14},
        ]);
        const result = await streamRecognizePdfDocument(mixed, engine, {startPage: 1});
        const pages = (result.binary as {pages: PdfDocumentPage[]}).pages;
        expect(pages[0].segmentIndexes).toEqual([0, 1]);
        expect(pages[1].segmentIndexes).toEqual([2]);
        expect(pages[1].blocks[0].segmentIndex).toBe(2);
        expect(pages[2].segmentIndexes).toEqual([3]);
        expect(pages[2].blocks[0].segmentIndex).toBe(3);
        expect(result.segments.map(s => [s.id, s.source])).toEqual([
            [0, 'Native one'],
            [1, 'Native two'],
            [2, 'OCR text on page 2.'],
            [3, 'OCR text on page 3.'],
        ]);
    });

    it('prefetches 1 page ahead for scanned pages, uses recognizePageRegions for hybrid pages, and skips cloning un-OCR trailing pages', async () => {
        const prefetched: number[] = [];
        const doc = makePdf([
            scannedPage(1),
            scannedPage(2),
            scannedPage(3),
            {
                pageNumber: 4,
                width: 600,
                height: 800,
                segmentIndexes: [0],
                blocks: [nativeBlock(0, 'Hybrid native text')],
                classification: 'hybrid',
                ocrRegions: [
                    {id: 'r1', x: 40, y: 200, width: 200, height: 100, reason: 'embedded-image'},
                    {id: 'r2', x: 300, y: 200, width: 200, height: 100, reason: 'embedded-image'},
                ],
            },
            scannedPage(5),
        ], ['Hybrid native text']);

        const recognizePageRegions = vi.fn(async ({regions}) =>
            regions.map((r: {x: number; y: number}, i: number) => ({
                text: `Region text ${i + 1}`,
                x: r.x + 10,
                y: r.y + 10,
                width: 120,
                height: 14,
            })));
        const engine: PdfOcrEngine = {
            id: 'prefetch-batch-engine',
            supports: () => true,
            prefetchPage: input => {prefetched.push(input.pageNumber);},
            recognizePage: vi.fn(async ({pageNumber}) => [
                {text: `Scanned ${pageNumber}`, x: 40, y: 100, width: 200, height: 14},
            ]),
            recognizePageRegions,
        };
        const checkpoints: ParsedDocument[] = [];
        let targetPriority: number | undefined = 3;
        const result = await streamRecognizePdfDocument(doc, engine, {
            includeHybridRegions: true,
            priorityPage: () => targetPriority,
            onCheckpoint: next => checkpoints.push(next),
        });
        expect(prefetched).toEqual([5, 1]);
        expect(recognizePageRegions).toHaveBeenCalledOnce();
        // Un-OCR'd zero-segment trailing scanned page 5 is NOT cloned when earlier pages gain segments
        const origPage5 = (doc.binary as {pages: PdfDocumentPage[]}).pages[4];
        const checkpoint1Page5 = (checkpoints[0].binary as {pages: PdfDocumentPage[]}).pages[4];
        expect(checkpoint1Page5).toBe(origPage5);
        expect(result.segments.some(s => s.source === 'Region text 1')).toBe(true);
        expect(result.segments.some(s => s.source === 'Region text 2')).toBe(true);
        // Also cover explicit pageIndexes + prefetchPage + empty hybrid region lines
        targetPriority = undefined;
        const explicitPrefetch: number[] = [];
        const explicitEngine: PdfOcrEngine = {
            id: 'explicit-engine',
            supports: () => true,
            prefetchPage: input => {explicitPrefetch.push(input.pageNumber);},
            recognizePage: vi.fn(async () => [{text: 'Again', x: 40, y: 100, width: 100, height: 14}]),
            recognizePageRegions: vi.fn(async () => []),
        };
        await streamRecognizePdfDocument(makePdf([
            scannedPage(1),
            scannedPage(2),
            {
                pageNumber: 3,
                width: 600,
                height: 800,
                segmentIndexes: [],
                blocks: [],
                classification: 'hybrid',
                ocrRegions: [{id: 'r1', x: 40, y: 200, width: 200, height: 100, reason: 'embedded-image'}],
            },
        ]), createPdfOcrEngineRegistry([explicitEngine]), {
            includeHybridRegions: true,
            pageIndexes: [0, 1, 2],
        });
        expect(explicitPrefetch).toEqual([2]);
        expect(explicitEngine.recognizePageRegions).toHaveBeenCalledWith(expect.objectContaining({useCache: false}));
    });

    it('skips rotated outer-margin arXiv stamps and clamps fontSize on tall narrow OCR boxes', async () => {
        const engine = createLegacyPdfOcrEngine(async () => [
            {text: 'arXiv:1706.03762v7 [cs.CL]', x: 10, y: 200, width: 18, height: 160, fontSize: 136},
            {text: 'SideNoteLabel', x: 200, y: 200, width: 16, height: 120},
            {text: 'Normal body sentence.', x: 60, y: 100, width: 220, height: 14},
        ]);
        const result = await streamRecognizePdfDocument(makePdf([scannedPage(1)]), engine);
        const sources = result.segments.map(segment => segment.source);
        expect(sources).not.toContain('arXiv:1706.03762v7 [cs.CL]');
        expect(sources).toContain('Normal body sentence.');
        const sideBlock = (result.binary as {pages: PdfDocumentPage[]}).pages[0].blocks.find(b => b.source === 'SideNoteLabel');
        expect(sideBlock?.fontSize).toBeLessThanOrEqual(16);
    });

    it('isolates prefetchPage throws when continueOnError is true without duplicating already-recognized hybrid pages', async () => {
        const prefetchCalls: number[] = [];
        const hybridReOcr = vi.fn(async () => [{text: 'Re-recognized hybrid text', x: 40, y: 210, width: 180, height: 14}]);
        const engine: PdfOcrEngine = {
            id: 'prefetch-throw-engine',
            supports: () => true,
            prefetchPage: input => {
                prefetchCalls.push(input.pageNumber);
                throw new Error('prefetch raster boom');
            },
            recognizePage: async input => [{text: `Page ${input.pageNumber}`, x: 40, y: 100, width: 120, height: 14}],
            recognizePageRegions: hybridReOcr,
        };
        const res = await streamRecognizePdfDocument(makePdf([
            scannedPage(1),
            scannedPage(2),
            {
                pageNumber: 3,
                width: 600,
                height: 800,
                segmentIndexes: [],
                blocks: [],
                classification: 'hybrid',
                ocrRecognized: true,
                ocrRegions: [{id: 'r1', x: 40, y: 200, width: 200, height: 100, reason: 'embedded-image'}],
            },
        ]), createPdfOcrEngineRegistry([engine]), {
            includeHybridRegions: true,
            continueOnError: true,
            pageIndexes: [0, 1, 2],
        });
        expect(prefetchCalls).toEqual([2]);
        expect(hybridReOcr).not.toHaveBeenCalled();
        expect(res.segments.map(s => s.source)).toEqual(['Page 1', 'Page 2']);
    });
});
