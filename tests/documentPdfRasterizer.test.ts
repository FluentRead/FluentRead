import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createPdfPagePreview, paintPdfTranslation, rasterizePdfBlockPatch, rasterizePdfReadingPages, rasterizePdfTranslationPage, renderPdfFigureImage, renderPdfFigureImages, renderPdfPageBlob, renderPdfReadingPages, samplePdfPageBlockColors} from '@/src/features/document-translation/ui/pdfPreview';
import type {ParsedDocument} from '@/src/features/document-translation/core/document';

const pdf = vi.hoisted(() => ({width: 600, height: 800, render: vi.fn(), cleanup: vi.fn(), viewports: [] as Array<{scale: number; rotation?: number}>}));
vi.mock('@/src/features/document-translation/ui/pdfScanPreview', () => ({readPdfScanGraphics: async () => [], cropPdfScanRegions: () => []}));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
    GlobalWorkerOptions: {},
    getDocument: () => ({promise: Promise.resolve({getPage: async () => ({
        getViewport: (opts: {scale: number; rotation?: number}) => {
            pdf.viewports.push(opts);
            return {width: pdf.width * opts.scale, height: pdf.height * opts.scale};
        },
        render: pdf.render, cleanup: pdf.cleanup,
    })})}),
}));

let canvases: any[];
let sizes: Array<[number, number]>;
let paintedTextCountsAtEncoding: number[];
let failEncoding: boolean;
let encodings: Array<{type?: string; quality?: number}>;
const input = () => ({sourceBytes: new Uint8Array([1]), pageNumber: 1, width: pdf.width, height: pdf.height, blocks: [], translations: []});
const previewDocument = (): ParsedDocument => ({
    fileName: 'sample.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
    segments: [{id: 0, source: 'Original text', contextLabel: '第 1 页', role: 'paragraph'}],
    binary: {kind: 'pdf', bytes: new Uint8Array([1]), pages: [{
        pageNumber: 1, width: pdf.width, height: pdf.height, segmentIndexes: [0],
        blocks: [{segmentIndex: 0, x: 20, y: 30, width: 200, height: 12,
            fontSize: 12, lineHeight: 12, lineCount: 1, fontFamily: 'sans-serif', fontWeight: 600, textAlign: 'left'}],
    }]},
});

beforeEach(() => {
    canvases = [];
    sizes = [];
    paintedTextCountsAtEncoding = [];
    failEncoding = false;
    encodings = [];
    pdf.width = 600;
    pdf.height = 800;
    pdf.viewports = [];
    pdf.cleanup.mockReset();
    pdf.render.mockReset().mockReturnValue({promise: Promise.resolve(), cancel: vi.fn()});
    vi.stubGlobal('window', {location: {origin: 'chrome-extension://fixture'}});
    vi.stubGlobal('document', {createElement: () => {
        const canvas = {width: 0, height: 0,
            getContext: (): object => context,
            toDataURL: vi.fn((type: string) => {
                sizes.push([canvas.width, canvas.height]);
                if (failEncoding) throw new Error('fixture canvas encoding failure');
                return `data:${type};base64,AQID`;
            }),
            toBlob: (done: (value: Blob | null) => void, type?: string, quality?: number) => {
                encodings.push({type, quality});
                sizes.push([canvas.width, canvas.height]);
                paintedTextCountsAtEncoding.push(context.fillText.mock.calls.length);
                done(failEncoding ? null : new Blob([new Uint8Array([1])]));
            },
        };
        const context = {canvas, fillRect: vi.fn(), fillText: vi.fn(),
            measureText: vi.fn((value: string) => ({width: value.length * 8})),
            getImageData: vi.fn((_x: number, _y: number, width: number, height: number) =>
                ({data: new Uint8ClampedArray(width * height * 4).fill(255)})),
            save: vi.fn(), restore: vi.fn(), transform: vi.fn(), scale: vi.fn(), translate: vi.fn(), rotate: vi.fn(), drawImage: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
        };
        canvases.push(canvas);
        return canvas;
    }});
});
afterEach(() => vi.unstubAllGlobals());

describe('PDF visible-text renderer resource lifecycle', () => {
    const text = {kind: 'text' as const, id: 't', pageNumber: 1, segmentIndex: 0, role: 'paragraph',
        source: 'source', text: '中文可复制。'.repeat(1000), translated: true, sourceRect: {x: 20, y: 30, width: 100, height: 20}};
    const region = {kind: 'region' as const, id: 'r', pageNumber: 1, role: 'figure', segmentIndexes: [],
        sourceRect: {x: 20, y: 30, width: 100, height: 750}};
    const rendererInput = (regions = true) => ({...input(), measureText: (value: string) => value.length * 12,
        plan: {pageNumber: 1, hasTranslation: true, entries: regions ? [region, text] : [text]},
    });

    it('does not create Canvas or rasterize any text for text-only continuation pages', async () => {
        const pages = [];
        for await (const page of renderPdfReadingPages(rendererInput(false))) pages.push(page);
        expect(pages.length).toBeGreaterThan(1);
        expect(pages.every(page => !page.regionImage && page.items.every(item => item.kind === 'text'))).toBe(true);
        expect(canvases).toHaveLength(0);
        expect(pdf.render).not.toHaveBeenCalled();
    });

    it('keeps two bounded canvases for many continuation pages and releases pixel memory', async () => {
        const pages = [];
        for await (const page of renderPdfReadingPages(rendererInput())) pages.push(page);
        expect(pages.length).toBeGreaterThan(4);
        expect(pages.some(page => (page as {regionCrops?: unknown[]}).regionCrops?.length)).toBe(true);
        expect(pages.some(page => page.items.some(item => item.kind === 'text'))).toBe(true);
        expect(canvases).toHaveLength(2);
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
        expect(paintedTextCountsAtEncoding.every(count => count === 0)).toBe(true);
        // 紧凑区域裁剪：仅编码每个区域自身 2× 包围盒，绝不分配 1224×1584 整页白底 PNG。
        expect(sizes.every(([width, height]) => width === 300 && height > 0 && height < 1584)).toBe(true);
        expect(pdf.cleanup).toHaveBeenCalledOnce();
    });

    it.each(['break', 'cancel', 'encoding failure'] as const)('releases source and region canvases after %s', async reason => {
        const controller = new AbortController();
        const run = async () => {
            if (reason === 'encoding failure') failEncoding = true;
            for await (const _page of renderPdfReadingPages({...rendererInput(), signal: controller.signal})) {
                if (reason === 'break') break;
                controller.abort(new Error('Canceled region export'));
            }
        };
        if (reason === 'cancel') await expect(run()).rejects.toThrow('Canceled region export');
        else if (reason === 'encoding failure') await expect(run()).rejects.toThrow('无法生成');
        else await run();
        expect(canvases).toHaveLength(2);
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    });
});

describe('PDF translation painter rotated geometry', () => {
    const block = {segmentIndex: 0, x: 10, y: 20, width: 30, height: 40, fontSize: 12, lineHeight: 12, lineCount: 1, fontFamily: 'sans-serif', fontWeight: 400 as const, textAlign: 'left' as const};
    it.each([
        {rotation: 90 as const, size: [200, 100], transform: [0, 1, -1, 0, 200, 0], sample: [140, 10, 40, 30]},
        {rotation: 180 as const, size: [100, 200], transform: [-1, 0, 0, -1, 100, 200], sample: [60, 140, 30, 40]},
        {rotation: 270 as const, size: [200, 100], transform: [0, -1, 1, 0, 0, 100], sample: [20, 60, 40, 30]},
    ])('samples actual pixel coordinates and paints virtual content at $rotation degrees without a second Canvas', ({rotation, size, transform, sample}) => {
        const canvas = document.createElement('canvas'); canvas.width = size[0]; canvas.height = size[1];
        const context = canvases[0].getContext(); const originalBlock = JSON.stringify(block);
        const pixels = new Uint8ClampedArray(size[0] * size[1] * 4).fill(255);
        for (let y = sample[1]; y < sample[1] + sample[3]; y += 1) for (let x = sample[0]; x < sample[0] + sample[2]; x += 1) {
            const at = (y * size[0] + x) * 4; pixels.set([10, 30, 50, 255], at);
        }
        context.getImageData.mockReturnValue({data: pixels});
        expect(paintPdfTranslation(canvas, {...input(), rotation, width: size[0], height: size[1], blocks: [block], translations: ['译文']})).toBe(canvas);
        expect(context.transform).toHaveBeenCalledWith(...transform);
        expect(context.getImageData).toHaveBeenCalledOnce();
        expect(context.getImageData).toHaveBeenCalledWith(0, 0, ...size);
        expect(context.fillStyle).toBe('rgb(10, 30, 50)');
        expect(context.rect).toHaveBeenCalledWith(10, 20, 74, 178.5);
        expect(context.fillRect).toHaveBeenCalledWith(9, 19, 32, 43);
        expect(context.fillText).toHaveBeenCalledWith('译文', 10, 20, 74 * 0.985);
        expect(context.save).toHaveBeenCalledTimes(2); expect(context.restore).toHaveBeenCalledTimes(2);
        expect(canvases).toHaveLength(1); expect(canvas.width).toBe(size[0]); expect(canvas.height).toBe(size[1]);
        expect(JSON.stringify(block)).toBe(originalBlock);
    });

    it.each(['sampling', 'transform', 'painting'] as const)('restores Canvas state when rotated %s fails', phase => {
        const canvas = document.createElement('canvas'); canvas.width = 200; canvas.height = 100;
        const context = canvases[0].getContext();
        const fail = () => {throw new Error(`${phase} failed`);};
        if (phase === 'sampling') context.getImageData.mockImplementationOnce(fail);
        else if (phase === 'transform') context.transform.mockImplementationOnce(fail);
        else context.fillText.mockImplementationOnce(fail);
        expect(() => paintPdfTranslation(canvas, {...input(), rotation: 90, width: 200, height: 100, blocks: [block], translations: ['译文']})).toThrow(`${phase} failed`);
        expect(context.restore.mock.calls.length).toBe(context.save.mock.calls.length);
        expect(context.restore).toHaveBeenCalled(); expect(canvases).toHaveLength(1);
    });

    it('marks a page-edge translation with an ellipsis rather than silently keeping original prose', () => {
        const canvas = document.createElement('canvas'); canvas.width = 200; canvas.height = 100;
        const context = canvases[0].getContext();
        paintPdfTranslation(canvas, {...input(), rotation: 90, width: 200, height: 100, blocks: [{...block, x: 99, y: 199}], translations: ['译文']});
        expect(context.getImageData).toHaveBeenCalledOnce();
        expect(context.getImageData).toHaveBeenCalledWith(0, 0, 200, 100);
        expect(context.rect).toHaveBeenCalledWith(99, 199, 1, 1);
        expect(context.fillRect).toHaveBeenCalled();
        expect(context.fillText).toHaveBeenCalledWith('…', 99, 199, 1);
    });

    it('preserves formulas and graphics, clips erase masks away from overlapping preserved siblings, and uses academic serif fonts', () => {
        const canvas = document.createElement('canvas'); canvas.width = 100; canvas.height = 200;
        const context = canvases[0].getContext();
        const fitting = {...block, width: 80, lines: [{x: 10, y: 20, width: 50, height: 12, text: 'Original', runs: [{x: 10, y: 20, width: 20, height: 12, text: 'One'}]}]};
        paintPdfTranslation(canvas, {...input(), width: 100, height: 200, blocks: [fitting, {...block, segmentIndex: 1, preserveSource: true}], translations: ['译文', '公式']});
        // 保留公式兄弟块占据 x=10..40；擦除遮罩必须向右让出该区间，只擦除剩余 x=40..61。
        expect(context.fillRect).toHaveBeenCalledWith(40, 19, 21, 15);
        expect(context.fillText).toHaveBeenCalledOnce();
        expect(context.font).toContain('sans-serif');
        context.fillText.mockClear(); context.fillRect.mockClear();
        paintPdfTranslation(canvas, {...input(), width: 100, height: 200, blocks: [fitting], preservedRegions: [{id: 'r', kind: 'figure', x: 10, y: 20, width: 50, height: 50}], translations: ['译文']});
        // 过大的图形包围盒不能把普通正文误判为保护区域；与阅读器相同，仍然替换正文。
        expect(context.fillRect).toHaveBeenCalled(); expect(context.fillText).toHaveBeenCalledOnce();
        // 学术衬线族（如 LinLibertineT）应匹配衬线回退字体，且水平分隔线与受保护兄弟块不被擦除遮罩切断。
        context.fillText.mockClear(); context.fillRect.mockClear();
        const serifBlock = {...block, x: 20, y: 40, width: 60, height: 10, fontFamily: 'NTLVIM+LinLibertineT', lines: [{x: 20, y: 40, width: 60, height: 10, text: 'Affiliation'}]};
        const emailSibling = {...block, segmentIndex: -1, x: 10, y: 51, width: 80, height: 10, kind: 'metadata' as const, preserveSource: true};
        paintPdfTranslation(canvas, {
            ...input(),
            width: 100,
            height: 200,
            blocks: [serifBlock, emailSibling],
            layoutBoundaries: [{x: 0, y: 39.2, width: 100, height: 0.4}],
            translations: ['机构'],
        });
        expect(context.font).toContain('serif');
        for (const [rx, ry, rw, rh] of context.fillRect.mock.calls as Array<[number, number, number, number]>) {
            expect(ry).toBeGreaterThanOrEqual(40);
            expect(ry + rh).toBeLessThanOrEqual(51);
            expect(rx).toBeGreaterThanOrEqual(19);
            expect(rx + rw).toBeLessThanOrEqual(81);
        }
        // figure-text 使用按字号收紧的擦除边距，不切断紧邻刻度或箭头。
        context.fillText.mockClear(); context.fillRect.mockClear();
        const figLabel = {...block, x: 40, y: 80, width: 30, height: 6, fontSize: 4.92, lineHeight: 4.92, kind: 'figure-text' as const, lines: [{x: 40, y: 80, width: 30, height: 6, text: 'Normalization'}]};
        paintPdfTranslation(canvas, {...input(), width: 100, height: 200, blocks: [figLabel], translations: ['归一化']});
        expect(context.fillRect).toHaveBeenCalledWith(39, 79, 32, 8);
    });
    it('never trusts original leading beyond the visible page bounds to fit translation', () => {
        const canvas = document.createElement('canvas'); canvas.width = 100; canvas.height = 200;
        const context = canvases[0].getContext();
        paintPdfTranslation(canvas, {...input(), width: 100, height: 200,
            blocks: [{...block, y: 199, width: 80, height: 12, lineHeight: 80, lineCount: 3}], translations: ['甲']});
        expect(context.fillText).toHaveBeenCalledWith(expect.stringMatching(/…$/u), 10, 199, expect.any(Number));
        expect(context.fillRect).toHaveBeenCalled();
    });
    it.each([0, 90, 180, 270] as const)('clips table glyph erasure and translation within the physical cell at rotation %s', rotation => {
        const quarterTurn = rotation === 90 || rotation === 270;
        const canvas = document.createElement('canvas'); canvas.width = quarterTurn ? 200 : 100; canvas.height = quarterTurn ? 100 : 200;
        const context = canvases[0].getContext();
        const cell = {...block, height: 12, kind: 'table' as const, cellBounds: {x: 9, y: 19.5, width: 32, height: 11},
            lines: [{x: 10, y: 20, width: 30, height: 12, text: 'Source'}]};
        const original = structuredClone(cell);
        paintPdfTranslation(canvas, {...input(), rotation, width: canvas.width, height: canvas.height, blocks: [cell], translations: ['译文']});
        expect(context.fillRect).toHaveBeenCalledWith(10, 20, 30, 10);
        expect(context.rect).toHaveBeenCalledWith(10, 20, 30, 10);
        expect(context.fillText).toHaveBeenCalledOnce();
        expect(context.restore.mock.calls.length).toBe(context.save.mock.calls.length);
        expect(cell).toEqual(original);
    });
    it.each([0, 90, 180, 270] as const)('fully erases descender edge pixels at rotation %s without crossing table borders', rotation => {
        const quarterTurn = rotation === 90 || rotation === 270;
        const canvas = document.createElement('canvas'); canvas.width = quarterTurn ? 1900 : 1469; canvas.height = quarterTurn ? 1469 : 1900;
        const context = canvases[0].getContext();
        // Actual source-page 58 monospace `target`: the g outline fits geometrically,
        // but the old fractional bottom leaves only 0.13 physical pixels of margin.
        const run = {x: 420.76614, y: 611.61159875, width: 28.8984384, height: 8, text: 'target'};
        const cell = {x: 410, y: 607, width: 100, height: 17.53738};
        const source = {...block, x: run.x, y: run.y, width: 60, height: 8, fontSize: 8, lineHeight: 8,
            kind: 'table' as const, cellBounds: cell, lines: [{...run, runs: [run]}]};
        const original = structuredClone(source);
        paintPdfTranslation(canvas, {...input(), rotation, width: quarterTurn ? 792 : 612, height: quarterTurn ? 612 : 792,
            blocks: [source], translations: ['译文']});
        const [left, top, width, height] = context.fillRect.mock.calls[0];
        const scaleX = 1469 / 612, scaleY = 1900 / 792;
        const outlineBottom = 620.75613 * scaleY;
        expect([left, top, width, height].every(Number.isInteger)).toBe(true);
        expect(top + height).toBeGreaterThanOrEqual(Math.ceil(outlineBottom));
        expect(left).toBeGreaterThanOrEqual((cell.x + 0.5) * scaleX);
        expect(left + width).toBeLessThanOrEqual((cell.x + cell.width - 0.5) * scaleX);
        expect(top).toBeGreaterThanOrEqual((cell.y + 0.5) * scaleY);
        expect(top + height).toBeLessThanOrEqual((cell.y + cell.height - 0.5) * scaleY);
        expect(source).toEqual(original);
    });
    it.each([{width: 8, x: 10}, {width: 30, x: 99}])('replaces prose even at a narrow page-edge box $width/$x', geometry => {
        const canvas = document.createElement('canvas'); canvas.width = 100; canvas.height = 200;
        const context = canvases[0].getContext();
        paintPdfTranslation(canvas, {...input(), width: 100, height: 200,
            blocks: [{...block, ...geometry, height: 80}], translations: ['甲']});
        expect(context.fillText).toHaveBeenCalled(); expect(context.fillRect).toHaveBeenCalled();
    });
    it('expands vertical clip headroom when CJK glyphs ascend above textBaseline=top (macOS Gecko CoreText) while keeping table cells bounded', () => {
        const canvas = document.createElement('canvas'); canvas.width = 200; canvas.height = 200;
        const context = canvases[0].getContext();
        context.measureText.mockImplementation((value: string) => ({
            width: value.length * 10,
            actualBoundingBoxAscent: 3,
            actualBoundingBoxDescent: 15,
        }));
        // Normal paragraph: clip rect expands upward by 4px so top strokes of Chinese glyphs are not sliced.
        paintPdfTranslation(canvas, {...input(), width: 200, height: 200,
            blocks: [{...block, x: 10, y: 20, width: 120, height: 12, fontSize: 12, lineHeight: 12, lineCount: 1}],
            translations: ['注意力机制']});
        const [, clipTop, , clipHeight] = context.rect.mock.calls[0];
        expect(clipTop).toBeLessThan(20);
        expect(clipTop + clipHeight).toBeGreaterThan(32);

        // Table cell: clip stays strictly inside cell bounds and nudges textY downward instead of crossing borders.
        context.rect.mockClear();
        context.fillText.mockClear();
        const cell = {...block, x: 10, y: 20, width: 120, height: 16, fontSize: 12, lineHeight: 14, lineCount: 1,
            kind: 'table' as const, cellBounds: {x: 9, y: 19.5, width: 122, height: 17}};
        paintPdfTranslation(canvas, {...input(), width: 200, height: 200, blocks: [cell], translations: ['注意力机制']});
        expect(context.rect).toHaveBeenCalledWith(10, 20, 120, 16);
        const fillY = context.fillText.mock.calls[0][2];
        expect(fillY).toBeGreaterThan(20);
        expect(fillY).toBeLessThanOrEqual(24);
    });
});

describe('PDF readable export complete content and resource lifecycle', () => {
    const plan = (text = '完整译文'.repeat(1000) + '最终尾文') => ({pageNumber: 1, hasTranslation: true, entries: [{kind: 'text' as const, id: 's0', pageNumber: 1, segmentIndex: 0, role: 'paragraph', source: 'Original', text, translated: true, sourceRect: {x: 0, y: 0, width: 100, height: 20}}]});
    it('streams fixed-size pages with every character and releases pixels when the consumer ends early', async () => {
        const expected = plan();
        const pages = [];
        for await (const page of rasterizePdfReadingPages({...input(), plan: expected})) pages.push(page);
        expect(pages.length).toBeGreaterThan(1);
        expect(pages.every(page => page.width === 612 && page.height === 792)).toBe(true);
        expect(canvases[0].getContext().fillText.mock.calls.map((args: any[]) => args[0]).join('')).toBe(expected.entries[0].text);
        expect(canvases).toHaveLength(1);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        for await (const _page of rasterizePdfReadingPages({...input(), plan: expected})) break;
        expect(canvases[1]).toMatchObject({width: 0, height: 0});
    });
    it('releases all canvases after encoding failure or cancellation', async () => {
        failEncoding = true;
        await expect(async () => {for await (const _page of rasterizePdfReadingPages({...input(), plan: plan('内容')})) {}}).rejects.toThrow('无法生成');
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        failEncoding = false;
        const controller = new AbortController();
        await expect(async () => {for await (const _page of rasterizePdfReadingPages({...input(), plan: plan(), signal: controller.signal})) controller.abort(new Error('cancel'));}).rejects.toThrow('cancel');
        expect(canvases[1]).toMatchObject({width: 0, height: 0});
    });
    it.each([0, 90, 180, 270] as const)('copies original graphic pixels and releases source at rotation %s', async rotation => {
        const expected = {...plan('前文'), entries: [{kind: 'region' as const, id: 'r', pageNumber: 1, role: 'figure', sourceRect: {x: 10, y: 20, width: 100, height: 200}, segmentIndexes: []}]};
        for await (const _page of rasterizePdfReadingPages({...input(), rotation, plan: expected})) {}
        expect(canvases).toHaveLength(2);
        expect(canvases[0].getContext().drawImage).toHaveBeenCalledOnce();
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    });
});

describe('PDF rasterizer resource lifecycle', () => {
    it('does not encode a PDF OCR image when cancellation arrives after rendering resolves', async () => {
        let rendered!: () => void;
        pdf.render.mockReturnValue({promise: new Promise<void>(resolve => {rendered = resolve;}), cancel: vi.fn()});
        const controller = new AbortController(), reason = new Error('document changed after page rendering');
        const work = renderPdfPageBlob(new Uint8Array([1]), 1, 300, controller.signal);
        await vi.waitFor(() => expect(pdf.render).toHaveBeenCalledOnce());
        rendered(); queueMicrotask(() => controller.abort(reason));
        await expect(work).rejects.toBe(reason);
        expect(encodings).toHaveLength(0);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(pdf.cleanup).toHaveBeenCalledOnce();
    });
    it.each([false, true])('encodes an OCR page at its rendered dimensions and releases its canvas when encoding fails=%s', async fails => {
        failEncoding = fails;
        const work = renderPdfPageBlob(new Uint8Array([1]), 1, 300);
        if (fails) await expect(work).rejects.toThrow('浏览器无法生成 PDF 译文页面');
        else await expect(work).resolves.toMatchObject({bytes: new Uint8Array([1]), format: 'png', width: 2500, height: 3333});
        expect(encodings).toEqual([{type: 'image/png', quality: undefined}]);
        expect(sizes).toEqual([[2500, 3333]]); expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(pdf.cleanup).toHaveBeenCalledOnce();
    });
    it.each([[6000, 8000], [500, 20000]])('bounds the OCR canvas for an oversized %s x %s page', async (width, height) => {
        pdf.width = width; pdf.height = height;
        const result = await renderPdfPageBlob(new Uint8Array([1]), 1, width);
        expect(result.width * result.height).toBeLessThanOrEqual(9_000_000);
        expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(4096);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
    });
    it.each(['短译文\n', '\n短译文\r\n \t\r\n'])('does not add a continuation note for boundary blank lines: %j', async text => {
        const model = previewDocument();
        if (model.binary?.kind !== 'pdf') throw new Error('PDF expected');
        const original = model.binary.pages[0].blocks[0];
        // 紧贴下方的保留块限制借位；旧算法会把首尾空行算进 10pt 的单行区域并误判溢出。
        const blocks = [{...original, height: 10, fontSize: 10, lineHeight: 10},
            {...original, segmentIndex: -1, y: original.y + 10, preserveSource: true}];
        const result = await rasterizePdfTranslationPage({...input(), blocks, translations: [text]});
        if (result instanceof Uint8Array) throw new Error('PDF raster metadata expected');
        expect(result.overflowNotes).toEqual([]);
        expect(result.textItems?.map(item => item.text)).toEqual(['短译文']);
    });
    it('exports a readable excerpt and full overflow note using one JPEG canvas and one pixel readback', async () => {
        const model = previewDocument();
        const binary = model.binary;
        const original = binary?.kind === 'pdf' ? binary.pages[0].blocks[0] : undefined;
        if (!original) throw new Error('block expected');
        const full = '完整译文 中文 👩‍💻 '.repeat(1000);
        const blocks = [{...original, width: 80}, {...original, segmentIndex: 1, y: 60, width: 80, preserveSource: true}];
        const result = await rasterizePdfTranslationPage({...input(), blocks, translations: [full, '公式'], imageFormat: 'jpeg'});
        expect(result).toMatchObject({format: 'jpeg', data: new Uint8Array([1]), overflowNotes: [{segmentIndex: 0, text: full}]});
        const context = canvases[0].getContext();
        expect(context.fillRect).toHaveBeenCalled();
        expect(context.fillText.mock.calls.map((call: any[]) => call[0]).join('')).toMatch(/…$/u);
        expect(context.fillText.mock.calls.map((call: any[]) => call[0]).join('').length).toBeLessThan(full.length);
        expect(context.getImageData).toHaveBeenCalledOnce();
        expect(encodings).toEqual([{type: 'image/jpeg', quality: 0.85}]);
        expect(canvases).toHaveLength(1);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
    });

    it('yields during many-block layout so cancellation restores rotated state and frees pixels before encoding', async () => {
        const model = previewDocument();
        const binary = model.binary;
        const block = binary?.kind === 'pdf' ? binary.pages[0].blocks[0] : undefined;
        if (!block) throw new Error('block expected');
        const controller = new AbortController();
        const blocks = Array.from({length: 40}, (_, index) => ({...block, segmentIndex: index, y: 10 + index * 15}));
        pdf.render.mockImplementationOnce(() => {
            const context = canvases[0].getContext();
            context.getImageData.mockImplementationOnce((_x: number, _y: number, width: number, height: number) => {
                setTimeout(() => controller.abort(new Error('layout canceled')), 0);
                return {data: new Uint8ClampedArray(width * height * 4).fill(255)};
            });
            return {promise: Promise.resolve(), cancel: vi.fn()};
        });
        const work = rasterizePdfTranslationPage({...input(), rotation: 180, blocks, translations: blocks.map(() => '译文'), signal: controller.signal, imageFormat: 'jpeg'});
        void work.catch(() => undefined);
        await expect(work).rejects.toThrow('layout canceled');
        const context = canvases[0].getContext();
        expect(context.restore.mock.calls.length).toBe(context.save.mock.calls.length);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(encodings).toEqual([]);
    });

    it('uses one canvas and releases its pixels after successful export', async () => {
        await rasterizePdfTranslationPage(input());
        expect(canvases).toHaveLength(1);
        expect(sizes).toEqual([[1680, 2240]]);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(pdf.cleanup).toHaveBeenCalledOnce();
    });

    it.each([[20_000, 30_000], [600, 100_000]])('bounds oversized %s x %s pages', async (width, height) => {
        pdf.width = width;
        pdf.height = height;
        await rasterizePdfTranslationPage(input());
        expect(sizes[0][0] * sizes[0][1]).toBeLessThanOrEqual(5_500_000);
        expect(Math.max(...sizes[0])).toBeLessThanOrEqual(8192);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
    });

    it('releases the canvas when encoding fails', async () => {
        failEncoding = true;
        await expect(rasterizePdfTranslationPage(input())).rejects.toThrow('无法生成');
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
    });

    it('cancels an active PDF.js render and releases the canvas on rejection', async () => {
        const controller = new AbortController();
        let reject!: (reason: Error) => void;
        const pending = new Promise<void>((_resolve, fail) => { reject = fail; });
        const cancel = vi.fn(() => reject(new Error('Rendering cancelled')));
        pdf.render.mockReturnValue({promise: pending, cancel});
        const work = rasterizePdfTranslationPage({...input(), signal: controller.signal});
        await vi.waitFor(() => expect(pdf.render).toHaveBeenCalledOnce());
        controller.abort();
        await expect(work).rejects.toThrow('Rendering cancelled');
        expect(cancel).toHaveBeenCalledOnce();
        expect(pdf.cleanup).toHaveBeenCalledOnce();
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(sizes).toHaveLength(0);
    });

    it('encodes the original preview before painting translation and releases the shared canvas', async () => {
        const preview = await createPdfPagePreview(previewDocument(), 1, ['Translated text']);
        expect(preview.original).toEqual(new Uint8Array([1]));
        expect(preview.translated).toEqual(new Uint8Array([1]));
        expect(sizes).toHaveLength(2);
        expect(paintedTextCountsAtEncoding).toEqual([0, 1]);
        expect(canvases).toHaveLength(1);
        expect(canvases[0].getContext().fillText).toHaveBeenCalledWith('Translated text', expect.any(Number), expect.any(Number), expect.any(Number));
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(pdf.cleanup).toHaveBeenCalledOnce();
    });

    it.each(['Original text', ' \nOriginal   text\t '])('keeps only the original preview without repainting an equivalent translation %j', async translation => {
        const preview = await createPdfPagePreview(previewDocument(), 1, [translation]);
        expect(preview).toEqual({original: new Uint8Array([1])});
        expect(sizes).toEqual([[1440, 1920]]);
        expect(paintedTextCountsAtEncoding).toEqual([0]);
        expect(canvases).toHaveLength(1);
        expect(canvases[0].getContext().fillText).not.toHaveBeenCalled();
        expect(canvases[0].getContext().fillRect).toHaveBeenCalledOnce();
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect(pdf.cleanup).toHaveBeenCalledOnce();
    });
});

describe('PDF searchable raster metadata', () => {
    it.each(['left', 'center', 'right'] as const)('exports actual painted line position for %s alignment without retaining pixel memory', async textAlign => {
        const block = {segmentIndex: 0, x: 20, y: 30, width: 200, height: 40, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400 as const, textAlign};
        const result = await rasterizePdfTranslationPage({...input(), blocks: [block], translations: ['Searchable line']});
        expect(result).not.toBeInstanceOf(Uint8Array);
        if (result instanceof Uint8Array) throw new Error('Missing searchable metadata');
        expect(result.textItems).toHaveLength(1);
        const item = result.textItems![0];
        const painted = canvases[0].getContext().fillText.mock.calls[0];
        const scale = 2.8;
        const width = Math.min('Searchable line'.length * 8, painted[3]);
        expect(item).toMatchObject({segmentIndex: 0, text: 'Searchable line'});
        expect(item.y).toBeCloseTo(30);
        expect(item.width).toBeCloseTo(width / scale);
        expect(item.x).toBeCloseTo((painted[1] - (textAlign === 'center' ? width / 2 : textAlign === 'right' ? width : 0)) / scale);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
    });

    it('keeps complete selectable lines and source page footer in offline continuation raster pages', async () => {
        const text = 'Offline continuation 🦄 🔬 text. '.repeat(200) + '\n'.repeat(90) + 'Exact final line.';
        const plan = {pageNumber: 3, hasTranslation: true, entries: [{kind: 'text' as const, id: 'long', pageNumber: 3,
            segmentIndex: 0, role: 'paragraph', source: 'Source', text, translated: true, sourceRect: {x: 20, y: 30, width: 200, height: 40}}]};
        const results = [];
        for await (const result of rasterizePdfReadingPages({...input(), pageNumber: 3, plan, footerLabel: 'Source page 3'})) results.push(result);
        expect(results.length).toBeGreaterThan(1);
        const content = results.flatMap(result => result.textItems!.filter(item => item.segmentIndex === 0).map(item => item.text)).join('').replace(/\s/gu, '');
        expect(content).toBe(text.replace(/\s/gu, ''));
        expect(results.every((result, index) => result.textItems!.at(-1)!.text === `Source page 3 · ${index + 1}/${results.length}`)).toBe(true);
        expect(results.every(result => result.textItems!.some(item => item.segmentIndex === 0 && item.text))).toBe(true);
        expect(results.slice(0, -1).every(result => result.height === 792)).toBe(true);
        expect(results.at(-1)).toMatchObject({width: 612, height: 104, textItems: [{text: 'Exact final line.', y: 42}, {segmentIndex: -1, y: 79}]});
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    });

    it.each([0, 90, 180, 270] as const)('samples block colors on a bounded low-resolution canvas at %s degrees and releases pixels', async rotation => {
        expect(await samplePdfPageBlockColors({...input(), rotation, blocks: []})).toEqual([]);
        expect(canvases).toHaveLength(0);
        const samples = await samplePdfPageBlockColors({
            ...input(),
            rotation,
            width: rotation === 90 || rotation === 270 ? 800 : 600,
            height: rotation === 90 || rotation === 270 ? 600 : 800,
            blocks: [{x: 20, y: 30, width: 100, height: 24}],
        });
        expect(samples).toEqual([{background: [255, 255, 255], foreground: [17, 24, 39]}]);
        expect(canvases).toHaveLength(1);
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
    });

    it('throws when low-resolution color sampler cannot initialize Canvas 2D context', async () => {
        const original = globalThis.document.createElement;
        vi.stubGlobal('document', {createElement: () => {
            const c = original('canvas') as any;
            const first = c.getContext;
            let calls = 0;
            c.getContext = () => (++calls === 1 ? first() : null);
            return c;
        }});
        await expect(samplePdfPageBlockColors({...input(), blocks: [{x: 10, y: 10, width: 50, height: 20}]})).rejects.toThrow('Canvas 初始化失败');
    });
    it('renders non-blocking OCR page blobs, per-block missing-glyph patches, and quality preset budgets cleanly', async () => {
        const blobResult = await renderPdfPageBlob(new Uint8Array([1]), 1, 600, undefined, 'jpeg');
        expect(blobResult).toMatchObject({format: 'jpeg', width: 2500, height: 3333});
        expect(canvases.every(c => c.width === 0 && c.height === 0)).toBe(true);

        const compact = await rasterizePdfTranslationPage({...input(), imageFormat: 'jpeg', pdfQualityPreset: 'compact'});
        expect(compact).toMatchObject({format: 'jpeg'});
        expect(encodings.at(-1)).toEqual({type: 'image/jpeg', quality: 0.75});

        const patch = await rasterizePdfBlockPatch({
            text: 'Emoji 🚀 ' + '溢出长文本测试'.repeat(20),
            width: 80,
            height: 20,
            fontSize: 12,
            lineHeight: 14,
            fontWeight: 600,
            fontFamily: 'serif',
            textAlign: 'center',
            foreground: [0.1, 0.2, 0.3],
            background: [0.95, 0.95, 0.95],
            qualityPreset: 'compact',
        });
        expect(patch.format).toBe('png');
        expect(patch.overflow).toBe(true);
        expect(patch.textItems.length).toBeGreaterThan(0);

        const transparentPatch = await rasterizePdfBlockPatch({
            text: 'Right aligned 🦄',
            width: 120,
            height: 24,
            fontSize: 12,
            lineHeight: 14,
            fontWeight: 400,
            fontFamily: 'sans-serif',
            textAlign: 'right',
            foreground: [0, 0, 0],
        });
        expect(transparentPatch.format).toBe('png');
        expect(canvases.every(c => c.width === 0 && c.height === 0)).toBe(true);
    });

    it('supports sourceRotation and 1800px long-edge scale in renderPdfFigureImage', async () => {
        const wide = await renderPdfFigureImage({
            bytes: new Uint8Array([1]),
            pageNumber: 1,
            rect: {x: 10, y: 20, width: 500, height: 200},
            sourceRotation: 90,
        });
        expect(wide.width).toBe(1800);
        expect(wide.height).toBe(720);
        expect(pdf.viewports.at(-1)).toMatchObject({scale: 3.6, rotation: 90});

        const rotatedFallback = await renderPdfFigureImage({
            bytes: new Uint8Array([1]),
            pageNumber: 1,
            rect: {x: 10, y: 20, width: 100, height: 80},
            rotation: 180,
        });
        expect(rotatedFallback.width).toBe(600);
        expect(rotatedFallback.height).toBe(480);
        expect(pdf.viewports.at(-1)).toMatchObject({scale: 6, rotation: 180});
        expect(canvases.every(c => c.width === 0 && c.height === 0)).toBe(true);
    });

    it('batches same-page rects under one getPage and supports convertToBlob and toBlob in renderPdfFigureImages', async () => {
        expect(await renderPdfFigureImages({bytes: new Uint8Array([1]), pageNumber: 1, rects: []})).toEqual([]);
        const cleanupBefore = pdf.cleanup.mock.calls.length;
        const origCreate = document.createElement.bind(document);
        const pngBytes = Uint8Array.from([1, 2, 3]);
        const spy = vi.spyOn(document, 'createElement').mockImplementationOnce(((tag: string) => {
            const el = origCreate(tag);
            if (tag === 'canvas') {
                Object.assign(el, {
                    convertToBlob: vi.fn(async () => new Blob([pngBytes], {type: 'image/png'})),
                });
            }
            return el;
        }) as typeof document.createElement);
        try {
            const converted = await renderPdfFigureImages({
                bytes: new Uint8Array([1]),
                pageNumber: 1,
                rects: [{x: 0, y: 0, width: 50, height: 50}, {x: 60, y: 10, width: 80, height: 40}],
            });
            expect(converted).toHaveLength(2);
            expect(converted[0].image).toBe('data:image/png;base64,AQID');
            expect(converted[1].image).toBe('data:image/png;base64,AQID');
            expect(pdf.cleanup).toHaveBeenCalledTimes(cleanupBefore + 1);
            expect(canvases.every(c => c.width === 0 && c.height === 0)).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });

    it('overlays translated figures onto renderPdfReadingPages source canvas and encodes figure crops as lossless PNG', async () => {
        const origCreateObjectURL = URL.createObjectURL;
        const origRevokeObjectURL = URL.revokeObjectURL;
        const revokeSpy = vi.fn();
        URL.createObjectURL = vi.fn(() => 'blob:figure-1');
        URL.revokeObjectURL = revokeSpy;
        vi.stubGlobal('Image', class MockImage {
            onload?: () => void;
            set src(_value: string) {
                queueMicrotask(() => this.onload?.());
            }
        });
        try {
            const figureRegion = {kind: 'region' as const, id: 'fig-1', pageNumber: 1, role: 'figure', segmentIndexes: [],
                sourceRect: {x: 20, y: 30, width: 200, height: 150}};
            const formulaRegion = {kind: 'region' as const, id: 'eq-1', pageNumber: 1, role: 'formula', segmentIndexes: [],
                sourceRect: {x: 20, y: 300, width: 200, height: 60}};
            const pages = [];
            for await (const page of renderPdfReadingPages({
                ...input(),
                measureText: (value: string) => value.length * 10,
                plan: {pageNumber: 1, hasTranslation: true, entries: [figureRegion, formulaRegion]},
                pdfFigureImages: {
                    '1:fig-1': {
                        key: '1:fig-1',
                        pageNumber: 1,
                        regionId: 'fig-1',
                        rect: {x: 20, y: 30, width: 200, height: 150},
                        bytes: new Uint8Array([137, 80, 78, 71]),
                        format: 'png',
                        width: 200,
                        height: 150,
                        lines: [{sourceText: 'Input', translatedText: '输入', bbox: {x0: 10, y0: 10, x1: 60, y1: 30}}],
                    },
                },
            })) {
                pages.push(page as {regionCrops?: Array<{format?: string}>});
            }
            expect(pages).toHaveLength(1);
            expect(pages[0].regionCrops?.map(crop => crop.format)).toEqual(['png', 'jpeg']);
            expect(canvases[0].getContext().drawImage).toHaveBeenCalledOnce();
            expect(revokeSpy).toHaveBeenCalledWith('blob:figure-1');
            expect(canvases.every(c => c.width === 0 && c.height === 0)).toBe(true);
        } finally {
            URL.createObjectURL = origCreateObjectURL;
            URL.revokeObjectURL = origRevokeObjectURL;
        }
    });

    it('revokes already-decoded figure ObjectURLs when signal aborts before decoding a subsequent figure', async () => {
        const origCreateObjectURL = URL.createObjectURL;
        const origRevokeObjectURL = URL.revokeObjectURL;
        let urlCounter = 0;
        const createdUrls: string[] = [];
        const revokedUrls: string[] = [];
        URL.createObjectURL = vi.fn(() => {
            const url = `blob:abort-fig-${++urlCounter}`;
            createdUrls.push(url);
            return url;
        });
        URL.revokeObjectURL = vi.fn((url: string) => { revokedUrls.push(url); });
        const controller = new AbortController();
        const OrigImage = globalThis.Image;
        vi.stubGlobal('Image', class {
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            srcValue = '';
            set src(value: string) {
                this.srcValue = value;
                if (value) {
                    queueMicrotask(() => {
                        this.onload?.();
                        controller.abort();
                    });
                }
            }
            get src() { return this.srcValue; }
        });
        try {
            const figureRegion = {kind: 'region' as const, id: 'fig-1', pageNumber: 1, role: 'figure', segmentIndexes: [],
                sourceRect: {x: 20, y: 30, width: 200, height: 150}};
            const gen = renderPdfReadingPages({
                ...input(),
                signal: controller.signal,
                measureText: (value: string) => value.length * 10,
                plan: {pageNumber: 1, hasTranslation: true, entries: [figureRegion]},
                pdfFigureImages: {
                    '1:fig-1': {
                        key: '1:fig-1', pageNumber: 1, regionId: 'fig-1',
                        rect: {x: 20, y: 30, width: 200, height: 150},
                        bytes: new Uint8Array([137, 80, 78, 71]), format: 'png', width: 200, height: 150,
                        lines: [],
                    },
                    '1:fig-2': {
                        key: '1:fig-2', pageNumber: 1, regionId: 'fig-2',
                        rect: {x: 20, y: 200, width: 100, height: 100},
                        bytes: new Uint8Array([137, 80, 78, 71]), format: 'png', width: 100, height: 100,
                        lines: [],
                    },
                },
            });
            await expect(gen[Symbol.asyncIterator]().next()).rejects.toThrow();
            expect(createdUrls).toEqual(['blob:abort-fig-1']);
            expect(revokedUrls).toEqual(['blob:abort-fig-1']);
        } finally {
            vi.stubGlobal('Image', OrigImage);
            URL.createObjectURL = origCreateObjectURL;
            URL.revokeObjectURL = origRevokeObjectURL;
        }
    });

    it('supports top ascender nudge, vertical textAngle, and aligned minFontSize/minScaleX in rasterizePdfBlockPatch', async () => {
        const verticalPatch = await rasterizePdfBlockPatch({
            text: '纵轴标签🚀',
            width: 12,
            height: 90,
            fontSize: 8,
            lineHeight: 10,
            fontWeight: 700,
            fontFamily: 'sans-serif',
            textAlign: 'center',
            blockKind: 'figure-text',
            textAngle: -90,
            foreground: [0.1, 0.1, 0.1],
        });
        expect(verticalPatch.format).toBe('png');
        expect(verticalPatch.textItems).toHaveLength(1);
        expect(verticalPatch.textItems[0].text).toBe('纵轴标签🚀');
        expect(canvases.at(-1).getContext().rotate).toHaveBeenCalledWith((-90 * Math.PI) / 180);

        const origCreate = globalThis.document.createElement;
        vi.stubGlobal('document', {createElement: () => {
            const c = origCreate('canvas') as any;
            const ctx = c.getContext();
            ctx.measureText.mockImplementation((value: string) => ({
                width: value.length * 8,
                actualBoundingBoxAscent: 4,
                actualBoundingBoxDescent: 14,
            }));
            return c;
        }});
        const nudgedPatch = await rasterizePdfBlockPatch({
            text: '表格小字🚀',
            width: 100,
            height: 24,
            fontSize: 8,
            lineHeight: 10,
            fontWeight: 400,
            fontFamily: 'NTLVIM+LinLibertineT',
            textAlign: 'left',
            blockKind: 'table',
            foreground: [0, 0, 0],
        });
        expect(nudgedPatch.format).toBe('png');
        expect(nudgedPatch.textItems[0].y).toBeGreaterThan(0);
        expect(canvases.at(-1).getContext().font).toContain('serif');
    });

    it('skips painting erase boxes and overlay text covered by rendered pdfFigureImages in rasterizePdfTranslationPage', async () => {
        const origCreateObjectURL = URL.createObjectURL;
        const origRevokeObjectURL = URL.revokeObjectURL;
        URL.createObjectURL = vi.fn(() => 'blob:raster-fig-1');
        URL.revokeObjectURL = vi.fn();
        vi.stubGlobal('Image', class MockImage {
            onload?: () => void;
            set src(_value: string) {
                queueMicrotask(() => this.onload?.());
            }
        });
        try {
            const figRect = {x: 100, y: 100, width: 220, height: 220};
            const result = await rasterizePdfTranslationPage({
                ...input(),
                blocks: [
                    {segmentIndex: 0, x: 120, y: 160, width: 100, height: 14, kind: 'text', fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                    {segmentIndex: 1, x: 100, y: 340, width: 160, height: 14, kind: 'caption', fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                ],
                preservedRegions: [{id: 'fig-1', kind: 'figure', ...figRect, hasRasterImage: true}],
                translations: ['图内误识别文字', '图一题注'],
                pdfFigureImages: {
                    '1:fig-1': {
                        key: '1:fig-1',
                        pageNumber: 1,
                        regionId: 'fig-1',
                        rect: figRect,
                        bytes: new Uint8Array([137, 80, 78, 71]),
                        format: 'png',
                        width: 220,
                        height: 220,
                        lines: [],
                    },
                },
            });
            if (result instanceof Uint8Array) throw new Error('Expected raster metadata');
            expect(result.textItems?.map(item => item.text)).toEqual(['图一题注']);
            const context = canvases[0].getContext();
            expect(context.drawImage).toHaveBeenCalledOnce();
            expect(context.fillText.mock.calls.map((call: any[]) => call[0])).toEqual(['图一题注']);
        } finally {
            URL.createObjectURL = origCreateObjectURL;
            URL.revokeObjectURL = origRevokeObjectURL;
        }
    });
});
