import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {ParsedDocument} from '../src/features/document-translation/core/document';
import type {AttachmentSource} from '../integrations/zotero/contracts';
import {defaultSettings} from '../integrations/zotero/settings';

const ports = vi.hoisted(() => ({parse: vi.fn(), download: vi.fn(), acquire: vi.fn(), release: vi.fn(), resources: vi.fn(), font: vi.fn(),
    translate: vi.fn(), selection: vi.fn(), rasterize: vi.fn(), blockPatch: vi.fn(), reading: vi.fn(), renderReading: vi.fn(), sampleColors: vi.fn(), pdfLoad: vi.fn()}));
vi.mock('../src/features/document-translation/services/binary', () => ({parseDocumentFile: ports.parse, createDocumentDownload: ports.download}));
vi.mock('../src/features/document-translation/services/pdfResources', () => ({configurePdfResources: ports.resources}));
vi.mock('../src/features/document-translation/services/pdfReadingFont', () => ({createPdfReadingFontLoader: ports.font}));
vi.mock('../src/features/document-translation/ui/pdfPreview', () => ({acquirePdfDocument: ports.acquire, rasterizePdfBlockPatch: ports.blockPatch,
    rasterizePdfTranslationPage: ports.rasterize, rasterizePdfReadingPages: ports.reading, renderPdfReadingPages: ports.renderReading,
    samplePdfPageBlockColors: ports.sampleColors, releasePdfDocument: ports.release}));
vi.mock('../integrations/zotero/translation', () => ({createZoteroTranslator: () => ({segments: ports.translate, selection: ports.selection})}));
vi.mock('pdf-lib', () => {
    class EncryptedPDFError extends Error {
        constructor() {super('Input document to `PDFDocument.load` is encrypted.');}
    }
    return {PDFDocument: {load: ports.pdfLoad}, EncryptedPDFError};
});
import {createZoteroEngine} from '../integrations/zotero/engine';

const pdf = (): ParsedDocument => ({fileName: 'paper.pdf', format: 'pdf', label: 'PDF', parts: [], segments: [{id: 0, source: 'Paper'}],
    binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: []}});
const source = (extra: Partial<AttachmentSource> = {}): AttachmentSource => ({id: 1, libraryID: 1, key: 'PAPERKEY', title: 'Paper', fileName: 'paper.pdf',
    bytes: new TextEncoder().encode('%PDF-fixture'), fingerprint: 'hash', ...extra});
beforeEach(() => {vi.clearAllMocks(); ports.parse.mockResolvedValue(pdf()); ports.font.mockReturnValue(async () => new Uint8Array([7])); ports.pdfLoad.mockResolvedValue({});});
afterEach(() => vi.restoreAllMocks());
describe('Zotero document engine composition', () => {
    it('configures packaged Gecko PDF resources, normalizes .pdf extension, and copies source bytes at the parse boundary', async () => {
        const engine = createZoteroEngine(); const input = source({fileName: 'arXiv_2401_12345'}), progress = vi.fn();
        await engine.parse(input, new AbortController().signal, progress);
        expect(ports.resources).toHaveBeenCalledWith({assetRoot: 'chrome://fluentread/content/pdfjs', workerUrl: 'chrome://fluentread/content/pdfjs/pdf.worker.min.mjs'});
        const [file, options] = ports.parse.mock.calls[0];
        expect(file.name).toBe('arXiv_2401_12345.pdf'); expect(file.size).toBe(input.bytes.byteLength);
        const bytes = new Uint8Array(await file.arrayBuffer());
        expect(bytes).toEqual(input.bytes); expect(bytes).not.toBe(input.bytes);
        expect(await file.text()).toBe('%PDF-fixture');
        options.onPdfProgress({completed: 2, total: 4});
        expect(progress).toHaveBeenLastCalledWith({phase: '正在解析 PDF', completed: 2, total: 4});
    });
    it('rejects fully scanned or empty PDFs, while allowing mixed PDFs with scanned pages and reporting a warning phase', async () => {
        const engine = createZoteroEngine(); const parsed = pdf();
        parsed.segments = [];
        ports.parse.mockResolvedValueOnce(parsed);
        await expect(engine.parse(source(), new AbortController().signal, vi.fn())).rejects.toThrow('OCR');
        ports.parse.mockResolvedValueOnce({...pdf(), binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{pageNumber: 1, width: 10, height: 10,
            segmentIndexes: [], blocks: [], scanned: true}]}});
        await expect(engine.parse(source(), new AbortController().signal, vi.fn())).rejects.toThrow('扫描页');

        const mixed: ParsedDocument = {
            ...pdf(),
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1]),
                pages: [
                    {pageNumber: 1, width: 10, height: 10, segmentIndexes: [0], blocks: [], scanned: false},
                    {pageNumber: 2, width: 10, height: 10, segmentIndexes: [], blocks: [], scanned: true},
                ],
            },
        };
        ports.parse.mockResolvedValueOnce(mixed);
        const progress = vi.fn();
        expect(await engine.parse(source(), new AbortController().signal, progress)).toBe(mixed);
        expect(progress).toHaveBeenLastCalledWith({phase: '包含 1 页纯图/扫描页，已保留原页'});
    });
    it('fails fast during parse preflight on owner-encrypted PDFs before translating', async () => {
        const {EncryptedPDFError} = await import('pdf-lib');
        ports.pdfLoad.mockRejectedValueOnce(new EncryptedPDFError());
        const encrypted = source({bytes: new TextEncoder().encode('%PDF-1.7 trailer << /Encrypt 5 0 R >>')});
        await expect(createZoteroEngine().parse(encrypted, new AbortController().signal, vi.fn())).rejects.toThrow('加密保护');
        expect(ports.parse).not.toHaveBeenCalled();
    });
    it('passes checkpoints and immediate segment progress into the existing document translator', async () => {
        const engine = createZoteroEngine(); const segment = vi.fn(), progress = vi.fn();
        ports.translate.mockImplementation(async (_segments, options) => {
            options.onSegment({id: 0, translation: '论文'}); options.onProgress({completed: 1, total: 1});
            options.onRetry({delayMs: 1200}); return ['论文'];
        });
        expect(await engine.translate(pdf(), defaultSettings, new AbortController().signal, ['saved'], segment, progress)).toEqual(['论文']);
        expect(ports.translate.mock.calls[0][1]).toMatchObject({
            initialTranslations: ['saved'],
            batchConcurrency: 3,
            enableAIContext: false,
            pageContext: 'paper.pdf',
            retryBackoff: {maxWaitMs: 120_000, maxDurationMs: 360_000},
        });
        expect(segment).toHaveBeenCalledWith(0, '论文');
        expect(progress).toHaveBeenCalledWith({phase: '正在翻译', completed: 1, total: 1});
        expect(progress).toHaveBeenLastCalledWith({phase: '服务繁忙，2 秒后重试'});
    });
    it('tunes batchConcurrency, batchLimits, discourse context, and user concurrency overrides per service', async () => {
        const engine = createZoteroEngine();
        ports.translate.mockResolvedValue(['论文']);

        await engine.translate(pdf(), {...defaultSettings, service: 'free'}, new AbortController().signal, [], vi.fn(), vi.fn());
        expect(ports.translate.mock.calls.at(-1)![1]).toMatchObject({
            serviceOverride: 'free',
            batchConcurrency: 4,
            enableAIContext: false,
        });

        await engine.translate(pdf(), {...defaultSettings, service: 'deepseek', apiKey: 'k'}, new AbortController().signal, [], vi.fn(), vi.fn());
        expect(ports.translate.mock.calls.at(-1)![1]).toMatchObject({
            serviceOverride: 'deepseek',
            modelOverride: 'deepseek-flash',
            batchConcurrency: 3,
            enableAIContext: true,
            pageContext: 'paper.pdf',
        });

        await engine.translate(pdf(), {...defaultSettings, service: 'ollama'}, new AbortController().signal, [], vi.fn(), vi.fn());
        expect(ports.translate.mock.calls.at(-1)![1]).toMatchObject({
            serviceOverride: 'ollama',
            modelOverride: 'gemma3:4b',
            batchConcurrency: 1,
            batchLimits: {items: 6, characters: 1800},
            enableAIContext: true,
        });

        await engine.translate(pdf(), {
            ...defaultSettings,
            service: 'deepseek',
            apiKey: 'k',
            concurrency: 5,
            enableDiscourseContext: false,
        }, new AbortController().signal, [], vi.fn(), vi.fn());
        expect(ports.translate.mock.calls.at(-1)![1]).toMatchObject({
            batchConcurrency: 5,
            enableAIContext: false,
        });
    });
    it.each(['success', 'failure', 'cancel'] as const)('enables vector layout, acquires lazy PDF lease on adapter use, and releases after export %s', async phase => {
        const release = vi.fn(), controller = new AbortController(); const progress = vi.fn();
        ports.acquire.mockReturnValue({promise: Promise.resolve({}), release});
        ports.sampleColors.mockResolvedValue([]);
        ports.rasterize.mockResolvedValue(new Uint8Array([9]));
        ports.renderReading.mockImplementation(async function* () {yield {width: 100, height: 100, items: []};});
        ports.reading.mockImplementation(async function* () {yield {width: 100, height: 100, image: new Uint8Array([9])};});
        ports.download.mockImplementation(async (_document, _translations, _mode, options) => {
            expect(options.pdfVectorLayout).toBe(true);
            expect(typeof options.pdfBlockColorSampler).toBe('function');
            expect(typeof options.pdfPageRasterizer).toBe('function');
            expect(typeof options.pdfReadingRenderer).toBe('function');
            expect(typeof options.pdfReadingRasterizer).toBe('function');
            expect(options.pdfPresentation).toBe('readable');
            expect(ports.acquire).not.toHaveBeenCalled();
            await options.pdfBlockColorSampler({pageNumber: 1});
            await options.pdfPageRasterizer({pageNumber: 1});
            for await (const _p of options.pdfReadingRenderer({pageNumber: 1})) { /* drain */ }
            for await (const _p of options.pdfReadingRasterizer({pageNumber: 1})) { /* drain */ }
            expect(ports.acquire).toHaveBeenCalledOnce();
            expect(ports.sampleColors).toHaveBeenCalledOnce();
            expect(ports.rasterize).toHaveBeenCalledOnce();
            expect(ports.renderReading).toHaveBeenCalledOnce();
            expect(ports.reading).toHaveBeenCalledOnce();
            options.onPdfProgress({phase: 'rendering', completedPages: 1, totalPages: 2});
            options.onPdfProgress({phase: 'saving', completedPages: 2, totalPages: 2});
            if (phase === 'failure') throw new Error('render failed');
            if (phase === 'cancel') controller.abort(new Error('canceled export'));
            return {data: new Uint8Array([3])};
        });
        const work = createZoteroEngine().export(pdf(), ['论文'], {...defaultSettings, pdfPresentation: 'readable'}, controller.signal, progress);
        if (phase === 'success') expect(await work).toEqual(new Uint8Array([3]));
        else await expect(work).rejects.toThrow(phase === 'failure' ? 'render failed' : 'canceled export');
        expect(release).toHaveBeenCalledOnce();
        expect(progress).toHaveBeenCalledWith({phase: '正在保存 PDF', completed: 2, total: 2});
    });
    it('skips PDF.js lease acquisition when pure vector export succeeds without raster/color fallback and wires pdfBlockRasterizer in browser environments', async () => {
        const release = vi.fn();
        ports.acquire.mockReturnValue({promise: Promise.resolve({}), release});
        ports.download.mockResolvedValue({data: new Uint8Array([5])});
        const originalDocument = globalThis.document;
        vi.stubGlobal('document', {});
        try {
            expect(await createZoteroEngine().export(pdf(), ['论文'], defaultSettings, new AbortController().signal, vi.fn())).toEqual(new Uint8Array([5]));
            expect(ports.download.mock.calls[0][3].pdfVectorLayout).toBe(true);
            expect(ports.download.mock.calls[0][3].pdfBlockRasterizer).toBe(ports.blockPatch);
            expect(ports.acquire).not.toHaveBeenCalled();
            expect(release).not.toHaveBeenCalled();
        } finally {
            vi.stubGlobal('document', originalDocument);
        }
    });
    it('falls back to pure-JS SHA-256 digest in zoteroSha256Digest when crypto.subtle is unavailable', async () => {
        const {zoteroSha256Digest} = await import('../integrations/zotero/fontCache');
        const originalCrypto = globalThis.crypto;
        vi.stubGlobal('crypto', undefined);
        try {
            const bytes = new TextEncoder().encode('fluentread').buffer;
            const digest = await zoteroSha256Digest(bytes);
            const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
            // Known SHA-256("fluentread")
            expect(hex).toMatch(/^[0-9a-f]{64}$/u);
            vi.stubGlobal('crypto', originalCrypto);
            const webDigest = await zoteroSha256Digest(bytes);
            const webHex = Array.from(new Uint8Array(webDigest), b => b.toString(16).padStart(2, '0')).join('');
            expect(hex).toBe(webHex);
        } finally {
            vi.stubGlobal('crypto', originalCrypto);
        }
    });
    it('supports English locale phases and errors', async () => {
        const engine = createZoteroEngine({locale: 'en-US'});
        const progress = vi.fn();
        await engine.parse(source(), new AbortController().signal, progress);
        expect(progress).toHaveBeenCalledWith({phase: 'Parsing PDF'});
    });
    it('supports injected font resources, releases documents, and delegates selected text', async () => {
        const font = vi.fn(); const engine = createZoteroEngine({pdfFontLoader: font}); const parsed = pdf();
        ports.acquire.mockReturnValue({promise: Promise.resolve({}), release: vi.fn()});
        ports.download.mockResolvedValue({data: 'text export'});
        expect(await engine.export(parsed, [], defaultSettings, new AbortController().signal, vi.fn())).toEqual(new TextEncoder().encode('text export'));
        expect(ports.download.mock.calls[0][3].pdfFontLoader).toBe(font);
        const originalBytes = parsed.binary?.bytes;
        engine.release(parsed);
        expect(ports.release).toHaveBeenCalledWith(originalBytes);
        expect(parsed.binary?.bytes.byteLength).toBe(0);
        ports.selection.mockResolvedValue('论文');
        expect(await engine.selection('Paper', defaultSettings, new AbortController().signal)).toBe('论文');
    });
    it('reuses validated default font bytes across exports without exposing the stored array', async () => {
        const underlying = vi.fn(async () => new Uint8Array([7]));
        ports.font.mockReturnValueOnce(underlying);
        ports.acquire.mockReturnValue({promise: Promise.resolve({}), release: vi.fn()});
        ports.download.mockImplementation(async (_document, _translations, _mode, options) => {
            const bytes = await options.pdfFontLoader();
            expect(bytes).toEqual(new Uint8Array([7])); bytes[0] = 99;
            return {data: new Uint8Array([1])};
        });
        const engine = createZoteroEngine();
        await engine.export(pdf(), [], defaultSettings, new AbortController().signal, vi.fn());
        await engine.export(pdf(), [], defaultSettings, new AbortController().signal, vi.fn());
        expect(underlying).toHaveBeenCalledOnce();
    });
    it('filters translated segments by pageRange and forwards pdfQualityPreset and pdfPageRange to export', async () => {
        const engine = createZoteroEngine();
        const multiPage: ParsedDocument = {
            fileName: 'paper.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments: [
                {id: 0, source: 'Page 1'},
                {id: 1, source: 'Page 2A'},
                {id: 2, source: 'Page 2B'},
                {id: 3, source: 'Page 3'},
            ],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1, 2, 3]),
                pages: [
                    {pageNumber: 1, width: 600, height: 800, segmentIndexes: [0], blocks: [], scanned: false},
                    {pageNumber: 2, width: 600, height: 800, segmentIndexes: [1, 2], blocks: [], scanned: false},
                    {pageNumber: 3, width: 600, height: 800, segmentIndexes: [3], blocks: [], scanned: false},
                ],
            },
        };
        ports.translate.mockResolvedValue(['', '译 2A', '译 2B', '']);
        ports.acquire.mockReturnValue({promise: Promise.resolve({}), release: vi.fn()});
        ports.download.mockResolvedValue({data: new Uint8Array([9])});

        const rangeSettings = {...defaultSettings, pdfQualityPreset: 'high-fidelity' as const, pageRange: {start: 2, end: 2}};
        const translated = await engine.translate(multiPage, rangeSettings, new AbortController().signal, [], vi.fn(), vi.fn());
        expect(ports.translate).toHaveBeenCalledWith(
            multiPage.segments,
            expect.objectContaining({fileName: 'paper.pdf', segmentIds: new Set([1, 2])}),
        );
        expect(translated).toEqual(['', '译 2A', '译 2B', '']);

        await engine.export(multiPage, translated, rangeSettings, new AbortController().signal, vi.fn());
        expect(ports.download.mock.calls[0][3]).toMatchObject({
            pdfQualityPreset: 'high-fidelity',
            pdfPageRange: {start: 2, end: 2},
        });
    });
});
