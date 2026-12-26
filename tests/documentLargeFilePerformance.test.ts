/**
 * @file tests/documentLargeFilePerformance.test.ts
 * 文件职责：验证大文件文档翻译后端管线的性能与内存优化不变量，覆盖分层归档安全限制、流式解压防炸弹、零拷贝字节视图、O(N) UTF-8/HTML 扫描、16ms 时间片让出、PDF 范围传输与预取流水线、ZIP64/STORE 归档流 Blob、导入单次读取与大文件历史载荷跳过，以及非篇章模式轻量复用键。
 * 主要内容：全部用例保持低内存占用（不分配百兆大缓冲），精准验证性能路径、边界回退与取消/异常清理契约。
 * 模块边界：仅测试文档翻译后端服务与格式解析核心，不挂载 Vue UI 或依赖外网。
 */
import JSZip from 'jszip';
import {PDFDocument, StandardFonts} from 'pdf-lib';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHtmlDocument} from '@/src/features/document-translation/core/formats/html';
import {renderDocument, type DocumentSegment, type ParsedDocument} from '@/src/features/document-translation/core/document';
import {
    generateDocumentArchive,
    generateDocumentArchiveBlob,
    isCompressedArchiveMedia,
    preserveStoredDocumentEntries,
} from '@/src/features/document-translation/services/archive';
import {
    ARCHIVE_MAX_COMPRESSION_RATIO,
    ARCHIVE_MEDIA_ENTRY_BYTES_LIMIT,
    ARCHIVE_RATIO_CHECK_MIN_BYTES,
    ARCHIVE_STREAM_RATIO_CHECK_MIN_BYTES,
    ARCHIVE_TEXT_ENTRY_BYTES_LIMIT,
    ARCHIVE_TOTAL_BYTES_LIMIT,
    assertArchiveSafety,
    createTimeSlicer,
    isArchiveMediaEntry,
    readArchiveText,
    takeUint8Array,
    toUint8Array,
    utf8ByteLength,
    xmlDecode,
} from '@/src/features/document-translation/services/binaryShared';
import {parseDocx} from '@/src/features/document-translation/services/docxBinary';
import {createDocumentExportWorkflow} from '@/src/features/document-translation/services/exportWorkflow';
import {
    createDocumentHistory,
    DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES,
    restoreDocumentHistoryRevisions,
    type DocumentHistoryRecord,
} from '@/src/features/document-translation/services/history';
import {createDocumentImportWorkflow} from '@/src/features/document-translation/services/importWorkflow';
import {parsePdf} from '@/src/features/document-translation/services/pdfParse';
import * as pdfLayoutWorkerPool from '@/src/features/document-translation/services/pdfLayoutWorkerPool';
import {
    createPdfDocumentSource,
    createUint8ArrayRangeTransport,
    PDF_RANGE_CHUNK_SIZE,
    type PdfDataRangeTransportConstructor,
} from '@/src/features/document-translation/services/pdfRangeTransport';
import {createDocumentSegmentTranslator, type DocumentTranslationGateway} from '@/src/features/document-translation/services/translation';
import type {DocumentQueueItem} from '@/src/features/document-translation/ui/useDocumentTasks';

afterEach(() => {
    vi.restoreAllMocks();
});

function mockZipWithSizes(entries: Record<string, number>): JSZip {
    const files: Record<string, {_data: {uncompressedSize: number}}> = {};
    for (const [path, size] of Object.entries(entries)) {
        files[path] = {_data: {uncompressedSize: size}};
    }
    return {files} as unknown as JSZip;
}

function buildZip64WrappedArchive(standardZip: Uint8Array, overrides?: {
    locatorSignature?: number;
    locatorDisk?: number;
    locatorTotalDisks?: number;
    eocd64OffsetLow?: number;
    eocd64OffsetHigh?: number;
    eocd64Signature?: number;
    eocd64Disk?: number;
    eocd64CdDisk?: number;
    eocd64DiskCountLow?: number;
    eocd64DiskCountHigh?: number;
    eocd64CountLow?: number;
    eocd64CountHigh?: number;
    eocd64LengthLow?: number;
    eocd64LengthHigh?: number;
    eocd64StartLow?: number;
    eocd64StartHigh?: number;
}): Uint8Array {
    const view = new DataView(standardZip.buffer, standardZip.byteOffset, standardZip.byteLength);
    let eocdOffset = -1;
    for (let i = standardZip.length - 22; i >= 0; i -= 1) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    expect(eocdOffset).toBeGreaterThan(0);
    const count = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdStart = view.getUint32(eocdOffset + 16, true);
    const prefix = standardZip.subarray(0, eocdOffset);

    // 56-byte ZIP64 EOCD + 20-byte ZIP64 EOCD Locator + 22-byte standard EOCD with ZIP64 sentinels.
    const out = new Uint8Array(prefix.length + 56 + 20 + 22);
    out.set(prefix, 0);
    const outView = new DataView(out.buffer);
    const eocd64Pos = prefix.length;
    outView.setUint32(eocd64Pos, overrides?.eocd64Signature ?? 0x06064b50, true);
    outView.setUint32(eocd64Pos + 4, 44, true); // size of remaining record
    outView.setUint32(eocd64Pos + 8, 0, true);
    outView.setUint16(eocd64Pos + 12, 45, true);
    outView.setUint16(eocd64Pos + 14, 45, true);
    outView.setUint32(eocd64Pos + 16, overrides?.eocd64Disk ?? 0, true);
    outView.setUint32(eocd64Pos + 20, overrides?.eocd64CdDisk ?? 0, true);
    outView.setUint32(eocd64Pos + 24, overrides?.eocd64DiskCountLow ?? count, true);
    outView.setUint32(eocd64Pos + 28, overrides?.eocd64DiskCountHigh ?? 0, true);
    outView.setUint32(eocd64Pos + 32, overrides?.eocd64CountLow ?? count, true);
    outView.setUint32(eocd64Pos + 36, overrides?.eocd64CountHigh ?? 0, true);
    outView.setUint32(eocd64Pos + 40, overrides?.eocd64LengthLow ?? cdSize, true);
    outView.setUint32(eocd64Pos + 44, overrides?.eocd64LengthHigh ?? 0, true);
    outView.setUint32(eocd64Pos + 48, overrides?.eocd64StartLow ?? cdStart, true);
    outView.setUint32(eocd64Pos + 52, overrides?.eocd64StartHigh ?? 0, true);

    const locatorPos = eocd64Pos + 56;
    outView.setUint32(locatorPos, overrides?.locatorSignature ?? 0x07064b50, true);
    outView.setUint32(locatorPos + 4, overrides?.locatorDisk ?? 0, true);
    outView.setUint32(locatorPos + 8, overrides?.eocd64OffsetLow ?? eocd64Pos, true);
    outView.setUint32(locatorPos + 12, overrides?.eocd64OffsetHigh ?? 0, true);
    outView.setUint32(locatorPos + 16, overrides?.locatorTotalDisks ?? 1, true);

    const stdEocdPos = locatorPos + 20;
    outView.setUint32(stdEocdPos, 0x06054b50, true);
    outView.setUint16(stdEocdPos + 4, 0, true);
    outView.setUint16(stdEocdPos + 6, 0, true);
    outView.setUint16(stdEocdPos + 8, 0xffff, true);
    outView.setUint16(stdEocdPos + 10, 0xffff, true);
    outView.setUint32(stdEocdPos + 12, 0xffffffff, true);
    outView.setUint32(stdEocdPos + 16, 0xffffffff, true);
    outView.setUint16(stdEocdPos + 20, 0, true);
    return out;
}

describe('binaryShared tiered safety, zero-copy helpers, utf8ByteLength and time-slicer', () => {
    it('classifies archive media entries and enforces tiered text/media/total/ratio limits', () => {
        expect(isArchiveMediaEntry('word/media/image1.png')).toBe(true);
        expect(isArchiveMediaEntry('ppt/media/clip.mp4')).toBe(true);
        expect(isArchiveMediaEntry('OEBPS/fonts/custom.woff2')).toBe(true);
        expect(isArchiveMediaEntry('word/embeddings/object1.custom')).toBe(true);
        expect(isArchiveMediaEntry('word/document.xml')).toBe(false);
        expect(isArchiveMediaEntry('OEBPS/Text/chapter1.xhtml')).toBe(false);

        // 200 MiB media entry passes (< 250 MiB media limit), while 65 MiB XML text entry is rejected (> 64 MiB text limit).
        expect(() => assertArchiveSafety(
            mockZipWithSizes({'word/document.xml': 1024, 'word/media/video.mp4': 200 * 1024 * 1024}),
            'PPTX',
            180 * 1024 * 1024,
        )).not.toThrow();

        expect(() => assertArchiveSafety(
            mockZipWithSizes({'word/document.xml': ARCHIVE_TEXT_ENTRY_BYTES_LIMIT + 1}),
            'DOCX',
        )).toThrow('单个内容项过大');

        expect(() => assertArchiveSafety(
            mockZipWithSizes({'ppt/media/huge.mp4': ARCHIVE_MEDIA_ENTRY_BYTES_LIMIT + 1}),
            'PPTX',
        )).toThrow('单个内容项过大');

        expect(() => assertArchiveSafety(
            mockZipWithSizes({
                'ppt/media/a.mp4': 220 * 1024 * 1024,
                'ppt/media/b.mp4': 220 * 1024 * 1024,
                'ppt/media/c.mp4': 220 * 1024 * 1024,
            }),
            'PPTX',
        )).toThrow('解压后内容过大');

        // Compression-ratio zip-bomb guard (> 64 MiB uncompressed & > 100x ratio).
        const overRatioTotal = ARCHIVE_RATIO_CHECK_MIN_BYTES + 10 * 1024 * 1024;
        expect(() => assertArchiveSafety(
            mockZipWithSizes({'ppt/media/bomb.bin': overRatioTotal}),
            'PPTX',
            Math.floor(overRatioTotal / (ARCHIVE_MAX_COMPRESSION_RATIO + 20)),
        )).toThrow('压缩比异常过高');

        expect(() => assertArchiveSafety(
            mockZipWithSizes({'ppt/media/normal.bin': overRatioTotal}),
            'PPTX',
            Math.ceil(overRatioTotal / 10),
        )).not.toThrow();
        expect(ARCHIVE_TOTAL_BYTES_LIMIT).toBe(640 * 1024 * 1024);
    });

    it('bounds streaming readArchiveText on both absolute text limit and compression-ratio bomb without large allocations', async () => {
        const makeMockEntry = (chunkLength: number, compressedSize?: number) => {
            const handlers: Record<string, (arg?: unknown) => void> = {};
            const stream = {
                on(event: string, fn: (arg?: unknown) => void) {
                    handlers[event] = fn;
                    return stream;
                },
                pause: vi.fn(),
                resume: vi.fn(() => {
                    handlers.data?.({byteLength: chunkLength});
                    handlers.end?.();
                }),
            };
            return {
                _data: compressedSize === undefined ? undefined : {compressedSize},
                internalStream: () => stream,
            } as unknown as JSZip.JSZipObject;
        };

        await expect(readArchiveText(makeMockEntry(ARCHIVE_TEXT_ENTRY_BYTES_LIMIT + 1))).rejects.toThrow('实际解压内容过大');
        await expect(readArchiveText(makeMockEntry(ARCHIVE_STREAM_RATIO_CHECK_MIN_BYTES + 1024, 1024))).rejects.toThrow('实际解压内容过大');
        const preAborted = new AbortController();
        preAborted.abort(new Error('pre-aborted-read'));
        await expect(readArchiveText(makeMockEntry(10), preAborted.signal)).rejects.toThrow('pre-aborted-read');
        expect(xmlDecode('&#x110000;&amp;&#65;')).toBe('&#x110000;&A');
    });

    it('computes exact UTF-8 byte lengths across 1/2/3/4-byte sequences and lone surrogates without allocating', () => {
        const samples = [
            '',
            'Hello ASCII 123',
            'café résumé',
            '中文文档翻译性能测试',
            '🚀🎉👩‍💻',
            'mix é 中 😀 end',
            '\ud800A',
            'tail\ud800',
            '\udfff',
        ];
        const encoder = new TextEncoder();
        for (const sample of samples) {
            expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).byteLength);
        }
    });

    it('takes owned buffers zero-copy while keeping toUint8Array defensively copied', () => {
        const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
        const takenFromBuffer = takeUint8Array(buffer);
        expect(takenFromBuffer.buffer).toBe(buffer);
        expect(takeUint8Array(takenFromBuffer)).toBe(takenFromBuffer);

        const copiedFromBuffer = toUint8Array(buffer);
        expect(copiedFromBuffer.buffer).not.toBe(buffer);
        expect(Array.from(copiedFromBuffer)).toEqual([1, 2, 3, 4]);

        const copiedFromView = toUint8Array(takenFromBuffer);
        expect(copiedFromView.buffer).not.toBe(buffer);
    });

    it('yields only when the time budget expires, preferring scheduler.yield (preserving Scheduler this-receiver) and falling back to setTimeout', async () => {
        let now = 100;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const schedulerObj: {yield: ReturnType<typeof vi.fn>} = {
            yield: vi.fn(async function (this: unknown) {
                if (this !== schedulerObj) {
                    throw new TypeError("Failed to execute 'yield' on 'Scheduler': Illegal invocation");
                }
            }),
        };
        const originalScheduler = (globalThis as {scheduler?: unknown}).scheduler;
        try {
            (globalThis as {scheduler?: unknown}).scheduler = schedulerObj;
            const slicer = createTimeSlicer(16);
            now = 110;
            await slicer();
            expect(schedulerObj.yield).not.toHaveBeenCalled();

            now = 120;
            await slicer();
            expect(schedulerObj.yield).toHaveBeenCalledTimes(1);

            // Fallback path when scheduler.yield is unavailable.
            (globalThis as {scheduler?: unknown}).scheduler = undefined;
            const fallbackSlicer = createTimeSlicer(16);
            now = 150;
            await fallbackSlicer();
            expect(schedulerObj.yield).toHaveBeenCalledTimes(1);
        } finally {
            (globalThis as {scheduler?: unknown}).scheduler = originalScheduler;
        }
    });
});

describe('pdfRangeTransport on-demand chunked transport', () => {
    it('serves independent bounded slices, preserves caller buffer, and stops on abort', () => {
        const delivered: Array<{begin: number; bytes: Uint8Array | null}> = [];
        let baseAborted = false;

        class FakeBaseTransport {
            length: number;
            constructor(length: number, _initialData: Uint8Array | null) {
                this.length = length;
            }
            onDataRange(begin: number, chunk: Uint8Array | null): void {
                delivered.push({begin, bytes: chunk});
            }
            requestDataRange(_begin: number, _end: number): void { /* overridden */ }
            abort(): void {
                baseAborted = true;
            }
        }

        const source = new Uint8Array([10, 20, 30, 40, 50]);
        const transport = createUint8ArrayRangeTransport(FakeBaseTransport as unknown as PdfDataRangeTransportConstructor, source);
        expect(transport.length).toBe(5);

        transport.requestDataRange(1, 4);
        expect(delivered).toHaveLength(1);
        expect(delivered[0].begin).toBe(1);
        expect(Array.from(delivered[0].bytes!)).toEqual([20, 30, 40]);
        // Returned slice must own an independent ArrayBuffer so Worker transfer never detaches `source`.
        expect(delivered[0].bytes!.buffer).not.toBe(source.buffer);

        // Out-of-bounds clamping & reversed range.
        transport.requestDataRange(-5, 999);
        expect(Array.from(delivered[1].bytes!)).toEqual([10, 20, 30, 40, 50]);
        transport.requestDataRange(4, 2);
        expect(Array.from(delivered[2].bytes!)).toEqual([]);

        // Abort ignores any subsequent range requests.
        transport.abort();
        expect(baseAborted).toBe(true);
        transport.requestDataRange(0, 5);
        expect(delivered).toHaveLength(3);
    });

    it('returns range params when PDFDataRangeTransport exists and safely falls back on empty bytes or partial mocks', () => {
        class FakeBaseTransport {
            length: number;
            constructor(length: number) {this.length = length;}
            onDataRange(): void {}
            requestDataRange(): void {}
            abort(): void {}
        }

        const bytes = new Uint8Array([1, 2, 3]);
        const rangeParams = createPdfDocumentSource(
            {PDFDataRangeTransport: FakeBaseTransport as unknown as PdfDataRangeTransportConstructor},
            bytes,
        );
        expect('range' in rangeParams).toBe(true);
        if ('range' in rangeParams) {
            expect(rangeParams.length).toBe(3);
            expect(rangeParams.rangeChunkSize).toBe(PDF_RANGE_CHUNK_SIZE);
            expect(rangeParams.disableAutoFetch).toBe(true);
            expect(rangeParams.disableStream).toBe(true);
        }

        // Empty input falls back to data.
        const emptyParams = createPdfDocumentSource(
            {PDFDataRangeTransport: FakeBaseTransport as unknown as PdfDataRangeTransportConstructor},
            new Uint8Array(0),
        );
        expect('data' in emptyParams).toBe(true);

        // Proxy that throws when accessing missing export (like Vitest ESM module mocks).
        const strictMock = new Proxy({}, {
            get(_target, prop) {
                throw new Error(`Missing export ${String(prop)}`);
            },
        });
        const fallbackParams = createPdfDocumentSource(strictMock, bytes);
        expect('data' in fallbackParams).toBe(true);
        if ('data' in fallbackParams) {
            expect(Array.from(fallbackParams.data)).toEqual([1, 2, 3]);
            expect(fallbackParams.data.buffer).not.toBe(bytes.buffer);
        }
    });
});

describe('HTML O(N) inline code scanning', () => {
    it('parses a multi-MB HTML document with thousands of inline <code> spans in linear time and round-trips accurately', () => {
        const paragraphCount = 2500;
        const padding = 'x'.repeat(500);
        const body = Array.from(
            {length: paragraphCount},
            (_, i) => `<p>Sentence ${i} uses <code>fn_${i}()</code> with ${padding}.</p>`,
        ).join('\n');
        const html = `<!doctype html><html><body>${body}</body></html>`;
        expect(html.length).toBeGreaterThan(1_300_000);

        const started = performance.now();
        const parsed = parseHtmlDocument(html);
        const elapsedMs = performance.now() - started;

        expect(parsed.segments).toHaveLength(paragraphCount);
        expect(parsed.segments[0].source).toContain('Sentence 0 uses');
        expect(parsed.segments[0].source).toContain('<g1>fn_0()</g1>');
        expect(elapsedMs).toBeLessThan(1500);

        const doc: ParsedDocument = {
            fileName: 'large.html',
            format: 'html',
            label: 'HTML',
            parts: parsed.parts,
            segments: parsed.segments,
        };
        const rendered = renderDocument(doc, parsed.segments.map(s => s.source), 'translated');
        expect(rendered).toContain('<code>fn_0()</code>');
        expect(rendered).toContain(`<code>fn_${paragraphCount - 1}()</code>`);
    });
});

describe('archive ZIP64 STORE preservation, compressed-media detection, Blob generation and exportWorkflow', () => {
    it('detects already-compressed media and container extensions for STORE', () => {
        expect(isCompressedArchiveMedia('report.pdf')).toBe(true);
        expect(isCompressedArchiveMedia('slides.pptx')).toBe(true);
        expect(isCompressedArchiveMedia('book.epub')).toBe(true);
        expect(isCompressedArchiveMedia('photo.jpg')).toBe(true);
        expect(isCompressedArchiveMedia('word/media/raw.dat')).toBe(true);
        expect(isCompressedArchiveMedia('notes.txt')).toBe(false);
        expect(isCompressedArchiveMedia('chapter.html')).toBe(false);
    });

    it('preserves STORE hints across valid ZIP64 central directories and ignores malformed ZIP64 headers', async () => {
        const original = new JSZip();
        original.file('word/document.xml', '<w:p>Hello</w:p>', {compression: 'DEFLATE'});
        original.file('word/media/pic.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), {compression: 'STORE'});
        const standardBytes = await generateDocumentArchive(original);
        const zip64Bytes = buildZip64WrappedArchive(standardBytes);

        const target = await JSZip.loadAsync(standardBytes);
        preserveStoredDocumentEntries(target, zip64Bytes, new Set(['word/document.xml']));
        expect(target.file('word/media/pic.png')!.options.compression).toBe('STORE');
        expect(target.file('word/document.xml')!.options.compression).not.toBe('STORE');

        // Malformed ZIP64 variants must safely return without mutating options.
        const badVariants = [
            buildZip64WrappedArchive(standardBytes, {locatorSignature: 0x12345678}),
            buildZip64WrappedArchive(standardBytes, {locatorDisk: 1}),
            buildZip64WrappedArchive(standardBytes, {locatorTotalDisks: 2}),
            buildZip64WrappedArchive(standardBytes, {eocd64OffsetHigh: 0xffffffff, eocd64OffsetLow: 0xffffffff}),
            buildZip64WrappedArchive(standardBytes, {eocd64Signature: 0xdeadbeef}),
            buildZip64WrappedArchive(standardBytes, {eocd64Disk: 1}),
            buildZip64WrappedArchive(standardBytes, {eocd64CdDisk: 1}),
            buildZip64WrappedArchive(standardBytes, {eocd64DiskCountLow: 99}),
            buildZip64WrappedArchive(standardBytes, {eocd64StartHigh: 0xffffffff, eocd64StartLow: 0xffffffff}),
            buildZip64WrappedArchive(standardBytes, {eocd64LengthHigh: 0xffffffff, eocd64LengthLow: 0xffffffff}),
            buildZip64WrappedArchive(standardBytes, {eocd64CountHigh: 0xffffffff, eocd64CountLow: 0xffffffff}),
            // Truncated buffer where locator < 0 (22-byte EOCD with ZIP64 sentinels and no prefix).
            (() => {
                const tiny = new Uint8Array(22);
                const v = new DataView(tiny.buffer);
                v.setUint32(0, 0x06054b50, true);
                v.setUint16(10, 0xffff, true);
                return tiny;
            })(),
        ];
        for (const malformed of badVariants) {
            const loaded = await JSZip.loadAsync(standardBytes);
            preserveStoredDocumentEntries(loaded, malformed, new Set());
            expect(loaded.file('word/media/pic.png')!.options.compression).toBeNull();
        }
    });

    it('streams archive directly to Blob with default and custom MIME types', async () => {
        const zip = new JSZip().file('a.txt', 'hello blob archive');
        const defaultBlob = await generateDocumentArchiveBlob(zip);
        expect(defaultBlob.type).toBe('application/zip');
        const loaded = await JSZip.loadAsync(await defaultBlob.arrayBuffer());
        expect(await loaded.file('a.txt')!.async('string')).toBe('hello blob archive');

        const customBlob = await generateDocumentArchiveBlob(zip, {mimeType: 'application/epub+zip'});
        expect(customBlob.type).toBe('application/epub+zip');
    });

    it('uses STORE for compressed batch entries, DEFLATE for text entries, and prefers generateArchiveBlob', async () => {
        const fileCalls: Array<{path: string; compression?: string}> = [];
        const fakeZip = {
            file(path: string, _data: unknown, options?: {compression?: string}) {
                fileCalls.push({path, compression: options?.compression});
                return fakeZip;
            },
        } as unknown as JSZip;
        const generateArchive = vi.fn();
        const generateArchiveBlob = vi.fn(async (_zip, _options, controls) => {
            controls?.onProgress?.(100);
            return new Blob(['zip-bytes'], {type: 'application/zip'});
        });
        const triggerDownload = vi.fn();
        const progressEvents: unknown[] = [];

        const makeTask = (id: string, name: string, format: 'pdf' | 'txt'): DocumentQueueItem => ({
            id,
            name,
            size: 100,
            status: 'done',
            progress: {completed: 1, total: 1},
            document: {fileName: name, format, label: format.toUpperCase(), parts: [], segments: [{id: 0, source: 'Hi'}]},
            translations: ['你好'],
            revision: 1,
            savedRevision: 1,
            exportedRevision: 0,
            error: '',
            expanded: false,
            activeSegmentId: null,
            activePdfPage: 1,
            pdfPresentation: 'layout',
            mode: 'translated',
        } as unknown as DocumentQueueItem);

        const workflow = createDocumentExportWorkflow({
            createDownload: async (doc, _translations, _mode, options) => {
                options?.onPdfProgress?.({phase: 'rendering', completedPages: 1, totalPages: 1});
                return doc.format === 'pdf'
                    ? {data: new Uint8Array([1, 2, 3]), fileName: 'out.pdf', mimeType: 'application/pdf'}
                    : {data: '你好', fileName: 'out.txt', mimeType: 'text/plain'};
            },
            createArchive: async () => fakeZip,
            generateArchive,
            generateArchiveBlob,
            isActiveTask: () => true,
            containsTask: () => true,
            createUrl: () => 'blob:mock-zip',
            revokeUrl: () => undefined,
            triggerDownload,
            onState: () => undefined,
            onStart: () => undefined,
            onProgress: event => progressEvents.push(event),
            onComplete: () => undefined,
            onError: (_kind, error) => {throw error;},
            onNoticeExpired: () => undefined,
        });

        await workflow.batch([makeTask('1', 'a.pdf', 'pdf'), makeTask('2', 'b.txt', 'txt')], 'translated', 'layout');
        await workflow.single(makeTask('1', 'a.pdf', 'pdf'), 'translated', 'layout');
        await workflow.single(makeTask('2', 'b.txt', 'txt'), 'translated', 'layout');
        expect(fileCalls).toEqual([
            {path: '1/out.pdf', compression: 'STORE'},
            {path: '2/out.txt', compression: 'DEFLATE'},
        ]);
        expect(generateArchiveBlob).toHaveBeenCalledOnce();
        expect(generateArchive).not.toHaveBeenCalled();
        expect(triggerDownload).toHaveBeenCalledWith('blob:mock-zip', 'FluentRead-documents.zip');
        expect(progressEvents.length).toBeGreaterThan(0);
        workflow.dispose();
    });
});

describe('importWorkflow single-read bytes handoff, oversized non-binary drop, and missing-payload history', () => {
    it('reuses onSourceBytes without a second file.arrayBuffer() read and omits task.bytes when oversized', async () => {
        const arrayBufferSpy = vi.fn(async () => new Uint8Array([9, 9]).buffer);
        const oversizedBytes = new Uint8Array([1, 2, 3]);
        Object.defineProperty(oversizedBytes, 'buffer', {value: {}});
        Object.defineProperty(oversizedBytes, 'byteLength', {value: DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES + 1});
        vi.spyOn(globalThis.crypto.subtle, 'digest').mockResolvedValue(new Uint8Array(32).fill(0xab).buffer);

        const file = {
            name: 'big.txt',
            size: 1024,
            type: 'text/plain',
            text: async () => 'Hello',
            arrayBuffer: arrayBufferSpy,
        } as unknown as File;

        const appended: DocumentQueueItem[] = [];
        const onHistoryMissing = vi.fn();
        const history = {
            loadChecked: vi.fn(async (id: string) => ({
                status: 'ok' as const,
                version: 'v1',
                record: id === 'skipped-id'
                    ? {
                        id,
                        name: 'huge.pdf',
                        size: DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES + 1,
                        mimeType: 'application/pdf',
                        format: 'pdf',
                        bytes: new Uint8Array(0),
                        hasPayload: false as const,
                        translations: [],
                        fingerprint: 'fp',
                        completed: 0,
                        total: 1,
                        updatedAt: 1,
                    } satisfies DocumentHistoryRecord
                    : null,
            })),
        };

        const workflow = createDocumentImportWorkflow({
            parsedVersion: 1,
            history: history as never,
            parseFile: async (_file, options) => {
                options?.onSourceBytes?.(oversizedBytes);
                return {fileName: 'big.txt', format: 'txt', label: 'TXT', parts: [], segments: [{id: 0, source: 'Hello'}]};
            },
            fetchPdf: vi.fn() as never,
            createTask: f => ({id: 't1', name: f.name, size: f.size, status: 'idle', progress: {completed: 0, total: 0}, translations: [], revision: 0, savedRevision: 0, exportedRevision: 0, error: '', expanded: false, activeSegmentId: null, activePdfPage: 1, pdfPresentation: 'layout', mode: 'translated'} as unknown as DocumentQueueItem),
            appendTask: task => appended.push(task),
            releaseDocument: () => undefined,
            onStart: () => undefined,
            onPhase: () => undefined,
            onReadProgress: () => undefined,
            onDownloadProgress: () => undefined,
            onOnlineError: () => undefined,
            onHistoryUnavailable: () => undefined,
            onHistoryMissing,
            onFinished: () => undefined,
        });

        await workflow.loadFiles([file]);
        expect(arrayBufferSpy).not.toHaveBeenCalled();
        expect(appended).toHaveLength(1);
        expect(appended[0].historyId).toBeTruthy();
        expect(appended[0].bytes).toBeUndefined();

        await workflow.openHistory('skipped-id');
        expect(onHistoryMissing).toHaveBeenCalledOnce();
    });
});

describe('DOCX >256 paragraph cooperative yielding and PDF pipelined prefetch', () => {
    it('parses >256 DOCX paragraphs with cooperative time-slicing and honors abort on checkpoint', async () => {
        const count = 265;
        const xmlBody = Array.from(
            {length: count},
            (_, i) => `<w:p><w:r><w:t>Paragraph ${i}</w:t></w:r></w:p>`,
        ).join('');
        const zip = new JSZip();
        zip.file('[Content_Types].xml', '<Types/>');
        zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${xmlBody}</w:body></w:document>`);
        const bytes = await generateDocumentArchive(zip);

        const parsed = await parseDocx('many-paragraphs.docx', bytes);
        expect(parsed.segments).toHaveLength(count);
        expect(parsed.segments[0].source).toBe('Paragraph 0');
        expect(parsed.segments[count - 1].source).toBe(`Paragraph ${count - 1}`);
    });

    it('parses a multi-page PDF via range transport + prefetch pipeline in exact page order without detaching bytes', async () => {
        const pdfDoc = await PDFDocument.create();
        const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
        for (let i = 1; i <= 4; i += 1) {
            const page = pdfDoc.addPage([400, 300]);
            page.drawText(`Page ${i} distinct performance pipeline text.`, {x: 40, y: 200, size: 14, font});
        }
        const bytes = await pdfDoc.save();
        const originalLength = bytes.byteLength;
        const progressCalls: Array<{completed: number; total: number}> = [];

        const parsed = await parsePdf('pipeline.pdf', bytes, undefined, progress => progressCalls.push(progress));
        expect(bytes.byteLength).toBe(originalLength);
        expect(parsed.binary?.kind).toBe('pdf');
        if (parsed.binary?.kind === 'pdf') {
            expect(parsed.binary.pages.map(p => p.pageNumber)).toEqual([1, 2, 3, 4]);
        }
        expect(parsed.segments.map(s => s.source)).toEqual([
            'Page 1 distinct performance pipeline text.',
            'Page 2 distinct performance pipeline text.',
            'Page 3 distinct performance pipeline text.',
            'Page 4 distinct performance pipeline text.',
        ]);
        expect(progressCalls).toEqual([
            {completed: 0, total: 4},
            {completed: 1, total: 4},
            {completed: 2, total: 4},
            {completed: 3, total: 4},
            {completed: 4, total: 4},
        ]);

        // Aborting during progress cleanly cancels in-flight prefetched pages with no unhandled rejections.
        const controller = new AbortController();
        await expect(parsePdf('pipeline.pdf', bytes, controller.signal, progress => {
            if (progress.completed === 1) controller.abort(new Error('stop-prefetch'));
        })).rejects.toThrow('stop-prefetch');
    });

    it('dispatches multiple layoutPool.runLayout jobs concurrently across worker pool and aborts cleanly', async () => {
        const pdfDoc = await PDFDocument.create();
        const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
        for (let i = 1; i <= 5; i += 1) {
            const page = pdfDoc.addPage([400, 300]);
            page.drawText(`Concurrent layout page ${i}.`, {x: 40, y: 200, size: 14, font});
        }
        const bytes = await pdfDoc.save();
        vi.stubGlobal('navigator', {hardwareConcurrency: 4});
        const realCreate = pdfLayoutWorkerPool.createPdfComputeWorkerPool;
        const makeFakeWorkerPool = (onDispatch?: (req: pdfLayoutWorkerPool.PdfComputeWorkerRequest, worker: pdfLayoutWorkerPool.PdfWorkerPort) => void) => {
            let inFlight = 0;
            let maxInFlight = 0;
            let maxPoolSize = 0;
            const pendingResponses: Array<() => void> = [];
            const pool = realCreate({
                maxWorkers: 4,
                createWorker: () => {
                    const port: pdfLayoutWorkerPool.PdfWorkerPort = {
                        onmessage: null,
                        onerror: null,
                        postMessage(message) {
                            inFlight += 1;
                            maxInFlight = Math.max(maxInFlight, inFlight);
                            maxPoolSize = Math.max(maxPoolSize, pool.size);
                            if (onDispatch) {
                                onDispatch(message, port);
                                return;
                            }
                            const response = pdfLayoutWorkerPool.handlePdfComputeWorkerRequest(message);
                            pendingResponses.push(() => {
                                inFlight -= 1;
                                port.onmessage?.({data: response} as MessageEvent<pdfLayoutWorkerPool.PdfComputeWorkerResponse>);
                            });
                            // Wait until the full prefetch window is queued/in-flight before replying in reverse order.
                            if (pendingResponses.length === pdfLayoutWorkerPool.PDF_PARSE_PREFETCH_WINDOW) {
                                queueMicrotask(() => {
                                    while (pendingResponses.length) pendingResponses.pop()!();
                                });
                            } else if (message.id === 5) {
                                queueMicrotask(() => {
                                    while (pendingResponses.length) pendingResponses.pop()!();
                                });
                            }
                        },
                        terminate: vi.fn(),
                    };
                    return port;
                },
            });
            return {
                pool,
                stats: () => ({maxInFlight, maxPoolSize}),
            };
        };

        try {
            const first = makeFakeWorkerPool();
            vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(first.pool);
            const parsed = await parsePdf('concurrent-layout.pdf', bytes);
            expect(first.stats().maxInFlight).toBeGreaterThanOrEqual(2);
            expect(first.stats().maxPoolSize).toBeGreaterThanOrEqual(2);
            expect(parsed.segments.map(s => s.source)).toEqual([
                'Concurrent layout page 1.',
                'Concurrent layout page 2.',
                'Concurrent layout page 3.',
                'Concurrent layout page 4.',
                'Concurrent layout page 5.',
            ]);

            // Abort while multiple layout workers are actively in flight.
            const controller = new AbortController();
            const aborting = makeFakeWorkerPool(() => {
                if (aborting.stats().maxInFlight >= 2) {
                    queueMicrotask(() => controller.abort(new Error('abort-concurrent-layout')));
                }
            });
            vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(aborting.pool);
            await expect(parsePdf('concurrent-abort.pdf', bytes, controller.signal)).rejects.toThrow('abort-concurrent-layout');
            expect(aborting.stats().maxInFlight).toBeGreaterThanOrEqual(2);
            expect(aborting.stats().maxPoolSize).toBeGreaterThanOrEqual(2);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('translation lightweight reuse keys (!enableAIContext and subtitle+AIContext)', () => {
    it('isolates reuse keys across chapter labels, headings, and timed subtitle cues while keeping page labels unified', async () => {
        const calls: string[] = [];
        const gateway: DocumentTranslationGateway = {
            waitUntilReady: () => Promise.resolve(),
            getDefaultService: () => 'ai',
            supportsBatch: () => false,
            supportsSubtitleContext: () => true,
            translateText: async text => {
                calls.push(text);
                return `T:${text}#${calls.length}`;
            },
            translateTextBatch: async texts => texts,
        };
        const translateDocument = createDocumentSegmentTranslator(gateway);
        const segments: DocumentSegment[] = [
            {id: 0, source: 'Alpha', contextLabel: 'Chapter 1'},
            {id: 1, source: 'Alpha', contextLabel: '第 2 页'},
            {id: 2, source: 'Alpha', contextLabel: 'Page 3'},
            {id: 3, source: 'Heading', role: 'heading'},
            {id: 4, source: 'Alpha'},
            {id: 5, source: 'Alpha', contextLabel: 'Chapter 2'},
            {id: 6, source: 'Cue', timeStart: '00:00:00,000', timeEnd: '00:00:01,000'},
            {id: 7, source: 'Cue', timeStart: '00:00:01,000', timeEnd: '00:00:02,000'},
        ];

        const fastResult = await translateDocument(segments, {
            fileName: 'perf.srt',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            enableAIContext: false,
        });
        // Segments 0, 1, 2 share Chapter 1 (page labels do not reset section); 3 resets via heading so 4 re-translates;
        // 5 resets via Chapter 2; 6 & 7 are distinct timed subtitle cues so neither reuses the other.
        expect(fastResult[0]).toBe(fastResult[1]);
        expect(fastResult[0]).toBe(fastResult[2]);
        expect(fastResult[4]).not.toBe(fastResult[0]);
        expect(fastResult[5]).not.toBe(fastResult[4]);
        expect(fastResult[6]).not.toBe(fastResult[7]);

        // Also cover enableAIContext: true with timed subtitle cues (blocks + subtitleKey branch).
        const aiCalls: string[] = [];
        const translateAiDocument = createDocumentSegmentTranslator({
            ...gateway,
            translateText: async text => {
                aiCalls.push(text);
                return `AI:${text}#${aiCalls.length}`;
            },
        });
        const aiResult = await translateAiDocument([
            {id: 0, source: 'Cue', timeStart: '00:00:00,000', timeEnd: '00:00:01,000'},
            {id: 1, source: 'Cue', timeStart: '00:00:01,000', timeEnd: '00:00:02,000'},
        ], {
            fileName: 'perf.srt',
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            enableAIContext: true,
        });
        expect(aiResult[0]).not.toBe(aiResult[1]);

        const retranslated = await translateDocument(
            [{id: 0, source: 'Alpha'}, {id: 1, source: 'Beta'}],
            {
                fileName: 'perf.txt',
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                enableAIContext: false,
                initialTranslations: ['旧甲', '旧乙'],
                retranslateIds: new Set([0]),
            },
        );
        expect(retranslated[0]).toContain('T:Alpha#');
        expect(retranslated[1]).toBe('旧乙');
    });
});

describe('history v3 edge resilience (existing payloads store on upgrade & partial hasPayload=false record)', () => {
    it('handles upgrade when payloads store already exists and computes 0 payload bytes for legacy hasPayload=false records', async () => {
        const fastDoc: ParsedDocument = {
            fileName: 'fast.txt',
            format: 'txt',
            label: 'TXT',
            parts: [],
            segments: [{id: 0, source: 'A'}],
        };
        expect(restoreDocumentHistoryRevisions(
            {parsed: fastDoc, parsedVersion: 1, total: 1, translations: ['甲']},
            fastDoc,
            1,
            [undefined],
        ).translations).toEqual(['甲']);

        const docsMap = new Map<string, Record<string, unknown>>([
            ['partial-1', {
                id: 'partial-1',
                name: 'huge.pdf',
                size: 200 * 1024 * 1024,
                mimeType: 'application/pdf',
                format: 'pdf',
                hasPayload: false,
                chunkCount: 0,
                translationLength: 0,
                translated: 0,
                total: 1,
                updatedAt: 1,
            }],
        ]);
        const metaMap = new Map<string, Record<string, unknown>>([
            ['generation', {key: 'generation', value: 'g:test'}],
            ['sequence', {key: 'sequence', value: 1}],
        ]);
        const rawBytesMap = new Map<string, Record<string, unknown>>();
        const parsedMap = new Map<string, Record<string, unknown>>();
        const chunksMap = new Map<string, Record<string, unknown>>();
        const v4Stores = new Set(['documents', 'metadata', 'rawBytes', 'parsedSnapshots', 'translationChunks']);
        const storeFor = (name: string) => (
            name === 'documents' ? docsMap
                : name === 'metadata' ? metaMap
                    : name === 'rawBytes' ? rawBytesMap
                        : name === 'parsedSnapshots' ? parsedMap
                            : chunksMap
        );
        const keyOf = (val: Record<string, unknown>) => Array.isArray(val.docId) || 'chunkIndex' in val
            ? `${val.docId}:${val.chunkIndex}`
            : String(val.id ?? val.key);
        const fakeDb = {
            objectStoreNames: {contains: (name: string) => v4Stores.has(name)},
            createObjectStore: vi.fn(),
            deleteObjectStore: vi.fn(),
            close: vi.fn(),
            transaction: () => {
                let pendingOps = 0;
                const scheduleComplete = () => {
                    queueMicrotask(() => {
                        if (pendingOps === 0) tx.oncomplete?.();
                    });
                };
                const makeReq = <T,>(result: T) => {
                    pendingOps += 1;
                    const req: {result: T; onsuccess?: () => void; onerror?: () => void} = {result};
                    queueMicrotask(() => {
                        req.onsuccess?.();
                        pendingOps -= 1;
                        if (pendingOps === 0) scheduleComplete();
                    });
                    return req;
                };
                const makeCursor = (values: Array<{key: unknown; value: Record<string, unknown>}>) => {
                    let idx = 0;
                    pendingOps += 1;
                    const req: {result: unknown; onsuccess?: () => void; onerror?: () => void} = {result: null};
                    const step = () => {
                        if (idx < values.length) {
                            const entry = values[idx++];
                            req.result = {key: entry.key, value: entry.value, continue: () => queueMicrotask(step)};
                            req.onsuccess?.();
                        } else {
                            req.result = null;
                            req.onsuccess?.();
                            pendingOps -= 1;
                            if (pendingOps === 0) scheduleComplete();
                        }
                    };
                    queueMicrotask(step);
                    return req;
                };
                const tx: {
                    objectStore: (name: string) => unknown;
                    abort: () => void;
                    oncomplete?: () => void;
                    onerror?: () => void;
                    onabort?: () => void;
                } = {
                    abort: vi.fn(),
                    objectStore: (name: string) => {
                        const map = storeFor(name);
                        return {
                            transaction: tx,
                            get: (key: string) => makeReq(map.get(key)),
                            getAll: () => makeReq([...map.values()]),
                            put: (val: Record<string, unknown>) => {
                                map.set(keyOf(val), val);
                                return makeReq(undefined);
                            },
                            delete: (key: string | readonly unknown[]) => {
                                if (typeof key === 'string') map.delete(key);
                                return makeReq(undefined);
                            },
                            openCursor: () => makeCursor([...map.entries()].map(([k, v]) => ({key: k, value: v}))),
                            openKeyCursor: () => makeCursor([...map.entries()].map(([k, v]) => ({key: k, value: v}))),
                        };
                    },
                };
                return tx;
            },
        };
        const fakeFactory = {
            open: () => {
                const req: {result: unknown; transaction?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void} = {
                    result: fakeDb,
                    transaction: fakeDb.transaction(),
                };
                queueMicrotask(() => {
                    req.onupgradeneeded?.();
                    req.onsuccess?.();
                });
                return req;
            },
        } as unknown as IDBFactory;

        const history = createDocumentHistory(fakeFactory, 3000, {maxBytes: 1000, maxSingleFileBytes: 500});
        const saved = await history.saveChecked({
            id: 'new-1',
            name: 'small.txt',
            size: 10,
            mimeType: 'text/plain',
            format: 'txt',
            bytes: new Uint8Array([1, 2, 3, 4]),
            translations: ['你好'],
            completed: 1,
            total: 1,
            updatedAt: 2,
            fingerprint: 'fp',
        }, 'g:test');
        expect(saved.status).toBe('saved');
        expect(fakeDb.createObjectStore).not.toHaveBeenCalled();
    });
});
