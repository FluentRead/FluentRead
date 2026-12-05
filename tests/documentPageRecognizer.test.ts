/**
 * @file tests/documentPageRecognizer.test.ts
 * 文件职责：验证文档页面组合根为扫描版 PDF 组装的页面识别器：渲染页面、调用文字识别、把识别框换算回页面坐标。
 * 主要内容：识别引擎按页面的源语言与取消信号被调用；识别框按页面与光栅的宽高分别换算，避免像素取整造成纵向偏移；渲染或识别失败原样抛出；没有识别结果时返回空列表。
 * 模块边界：页面渲染与识别引擎均由模块桩替代，不启动浏览器、不加载 PDF.js 或 Tesseract；识别结果如何重建段落由 pdfOcr 测试覆盖。
 */
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
    render: vi.fn(),
    recognize: vi.fn(),
    repair: vi.fn(),
    renderSourceCanvas: vi.fn(),
    canvasToImageBytes: vi.fn(),
    acquire: vi.fn(),
    release: vi.fn(),
    createDownload: vi.fn(),
}));

vi.mock('@/src/services/config/store', () => ({config: {service: 'microsoft'}, configReady: Promise.resolve()}));
vi.mock('@/src/core/config/catalog', () => ({services: {microsoft: 'microsoft', freeTranslation: 'freeTranslation'}}));
vi.mock('@/src/services/translation/client', () => ({translateText: vi.fn(), translateTextBatch: vi.fn()}));
vi.mock('@/src/features/document-translation/services/binary', () => ({
    createDocumentDownload: mocks.createDownload,
}));
vi.mock('@/src/features/document-translation/ui/pdfPreview', () => ({
    acquirePdfDocument: mocks.acquire,
    canvasToImageBytes: mocks.canvasToImageBytes,
    rasterizePdfBlockPatch: vi.fn(),
    rasterizePdfReadingPages: vi.fn(),
    rasterizePdfTranslationPage: vi.fn(),
    renderPdfPageBlob: mocks.render,
    renderPdfReadingPages: vi.fn(),
    renderPdfSourceCanvas: mocks.renderSourceCanvas,
    sampledBackgroundRgb: vi.fn(() => [245, 240, 230] as [number, number, number]),
    sampledForegroundRgb: vi.fn(() => [25, 28, 32] as [number, number, number]),
    samplePdfPageBlockColors: vi.fn(),
}));
vi.mock('@/src/features/image-translation/ocr', () => ({
    recognizeDocumentImage: mocks.recognize,
    repairScannedDocumentRegion: mocks.repair,
}));

import {
    createDocumentDownload,
    createPdfBackgroundRepairer,
    createPdfHybridOcrEngine,
    createPdfPageRecognizer,
    recognizeHybridPdfRegions,
} from '@/src/app/document-translation/runtime';
import type {ParsedDocument} from '@/src/features/document-translation/core/document';

describe('scanned PDF page recogniser', () => {
    beforeEach(() => {
        mocks.render.mockReset();
        mocks.recognize.mockReset();
        mocks.repair.mockReset();
        mocks.renderSourceCanvas.mockReset();
        mocks.canvasToImageBytes.mockReset();
        mocks.acquire.mockReset().mockReturnValue({promise: Promise.resolve(), release: mocks.release});
        mocks.release.mockReset();
        mocks.createDownload.mockReset().mockResolvedValue({data: new Uint8Array([1]), fileName: 'out.pdf', mimeType: 'application/pdf'});
    });

    it('renders the page, recognises it in the source language and maps boxes back to page points', async () => {
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pdf-page-1');
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        try {
            mocks.render.mockResolvedValue({bytes: new Uint8Array([137, 80, 78, 71]), format: 'png', width: 1200, height: 1600, graphics: [], regions: []});
            mocks.recognize.mockResolvedValue([{text: 'Recognised line', bbox: {x0: 120, y0: 200, x1: 1080, y1: 240}}]);
            const signal = new AbortController().signal;
            const bytes = new Uint8Array([1, 2]);
            const {lines, graphics} = await createPdfPageRecognizer('zh-Hans')({bytes, pageNumber: 3, width: 600, height: 800, signal});
            expect(mocks.render).toHaveBeenCalledWith(bytes, 3, 600, signal);
            expect(mocks.recognize).toHaveBeenCalledWith('blob:pdf-page-1', 'zh-Hans', signal, {documentLayout: 'auto'});
            expect(revokeObjectURL).toHaveBeenCalledWith('blob:pdf-page-1');
            expect(graphics).toEqual([]);
            expect(lines).toEqual([{text: 'Recognised line', x: 60, y: 100, width: 480, height: 20}]);
        } finally {
            createObjectURL.mockRestore();
            revokeObjectURL.mockRestore();
        }
    });

    it('accounts for independently rounded raster dimensions and stops before OCR after render cancellation', async () => {
        mocks.render.mockResolvedValue({bytes: new Uint8Array([0xff, 0xd8]), format: 'jpeg', width: 1200, height: 1599, graphics: [], regions: []});
        mocks.recognize.mockResolvedValue([{text: 'Edge', bbox: {x0: 120, y0: 1599, x1: 1080, y1: 1599}, baseline: 1500, fontSize: 40}]);
        const input = {bytes: new Uint8Array([1]), pageNumber: 1, width: 600, height: 800};
        const {lines: [line]} = await createPdfPageRecognizer('en')(input);
        expect(line.y).toBe(800);
        expect(line.baseline).toBeCloseTo(1500 * 800 / 1599);
        expect(line.fontSize).toBeCloseTo(40 * 800 / 1599);
        const controller = new AbortController(); controller.abort();
        await expect(createPdfPageRecognizer('en')({...input, signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.recognize).toHaveBeenCalledOnce();
    });

    it('returns no lines for a blank page and passes failures through', async () => {
        mocks.render.mockResolvedValue({bytes: new Uint8Array([1]), format: 'png', width: 600, height: 800, graphics: [], regions: []});
        mocks.recognize.mockResolvedValue([]);
        expect(await createPdfPageRecognizer('auto')({bytes: new Uint8Array(), pageNumber: 1, width: 600, height: 800})).toEqual({lines: [], graphics: [], regions: []});
        mocks.recognize.mockRejectedValue(new Error('language pack unavailable'));
        await expect(createPdfPageRecognizer('auto')({bytes: new Uint8Array(), pageNumber: 1, width: 600, height: 800})).rejects.toThrow('language pack unavailable');
        mocks.render.mockRejectedValue(new Error('render failed'));
        await expect(createPdfPageRecognizer('auto')({bytes: new Uint8Array(), pageNumber: 1, width: 600, height: 800})).rejects.toThrow('render failed');
    });

    it('carries uncertain script boxes into page coordinates without turning them into source text', async () => {
        mocks.render.mockResolvedValue({bytes: new Uint8Array([1]), format: 'png', width: 1200, height: 1600, graphics: [], regions: []});
        mocks.recognize.mockResolvedValue([{text: '', bbox: {x0: 120, y0: 200, x1: 140, y1: 220}, documentReview: true}]);
        expect(await createPdfPageRecognizer('en')({bytes: new Uint8Array([1]), pageNumber: 1, width: 600, height: 800}))
            .toEqual({lines: [{text: '', x: 60, y: 100, width: 10, height: 10, needsReview: true}], graphics: [], regions: []});
    });
    it('maps graphic boundaries and table rules using the same independent pixel axes as text', async () => {
        mocks.render.mockResolvedValue({bytes:new Uint8Array([1]),format:'png',width:1200,height:1599,graphics:[{x:120,y:200,width:600,height:300,rules:[{kind:'path',x:120,y:200,width:600,height:0}]}],regions:[]});
        mocks.recognize.mockResolvedValue([]);
        const result=await createPdfPageRecognizer('en')({bytes:new Uint8Array([1]),pageNumber:1,width:600,height:800});
        expect(result.graphics[0].x).toBe(60);expect(result.graphics[0].y).toBeCloseTo(200*800/1599);
        expect(result.graphics[0].rules[0]).toEqual({kind:'path',x:60,y:200*(800/1599),width:300,height:0});
        expect(result.lines).toEqual([]);
    });

    it('rechecks a grid with sparse document layout, offsets lines and preserves an unprocessed region for review',async()=>{
        mocks.render.mockResolvedValue({bytes:new Uint8Array([1]),format:'png',width:1200,height:1600,graphics:[],regions:[{graphicIndex:0,image:'crop',x:100,y:200},{graphicIndex:1,x:300,y:400}]});
        mocks.recognize.mockResolvedValueOnce([]).mockResolvedValueOnce([{text:'Cell',bbox:{x0:10,y0:20,x1:70,y1:40},baseline:35,fontSize:20}]);
        const result=await createPdfPageRecognizer('en')({bytes:new Uint8Array([1]),pageNumber:1,width:600,height:800});
        expect(mocks.recognize).toHaveBeenLastCalledWith('crop','en',undefined,{documentLayout:'sparse'});
        expect(result.regions).toEqual([{graphicIndex:0,lines:[{text:'Cell',x:55,y:110,width:30,height:10,baseline:117.5,fontSize:10}]},{graphicIndex:1}]);
    });
    it('bypasses completed and in-flight OCR reuse for both the current page and its table crops',async()=>{
        mocks.render.mockResolvedValue({bytes:new Uint8Array([1]),format:'png',width:600,height:800,graphics:[],regions:[{graphicIndex:0,image:'crop',x:0,y:0}]});mocks.recognize.mockResolvedValue([]);
        await createPdfPageRecognizer('en')({bytes:new Uint8Array([1]),pageNumber:1,width:600,height:800,useCache:false});
        expect(mocks.recognize.mock.calls.map(call=>call[3])).toEqual([{documentLayout:'auto',useCache:false},{documentLayout:'sparse',useCache:false}]);
    });
    it('rejects a late cancelled regional result instead of publishing a partial page',async()=>{
        const controller=new AbortController();
        mocks.render.mockResolvedValue({bytes:new Uint8Array([1]),format:'png',width:600,height:800,graphics:[],regions:[{graphicIndex:0,image:'crop',x:0,y:0}]});
        mocks.recognize.mockResolvedValueOnce([]).mockImplementationOnce(async()=>{controller.abort();return [];});
        await expect(createPdfPageRecognizer('en')({bytes:new Uint8Array([1]),pageNumber:1,width:600,height:800,signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});
    });
});

describe('Wave 2 cross-system runtime adapters (background repairer, block rasterizer & hybrid OCR)', () => {
    it('repairs upright scanned PDF block backgrounds via repairScannedDocumentRegion and cleanly falls back on rotated/invalid canvases', async () => {
        const ensureLease = vi.fn();
        const repairer = createPdfBackgroundRepairer(ensureLease);
        const bytes = new Uint8Array([37, 80, 68, 70]);

        // 无 DOM / 空块 / 旋转页安全返回空数组，不借用 PDF.js 租约
        vi.stubGlobal('document', undefined);
        expect(await repairer({pageNumber: 1, width: 600, height: 800, sourceBytes: bytes, blocks: [{x: 10, y: 10, width: 100, height: 20}]})).toEqual([]);

        const patchCtx = {putImageData: vi.fn()};
        const patchCanvases: Array<{width: number; height: number}> = [];
        vi.stubGlobal('document', {
            createElement: () => {
                const c = {width: 0, height: 0, getContext: () => patchCtx};
                patchCanvases.push(c);
                return c;
            },
        });
        vi.stubGlobal('ImageData', class FakeImageData {
            data: Uint8ClampedArray;
            width: number;
            height: number;
            constructor(data: Uint8ClampedArray, width: number, height: number) {
                this.data = data; this.width = width; this.height = height;
            }
        });
        try {
            expect(await repairer({pageNumber: 1, width: 600, height: 800, sourceBytes: bytes, blocks: []})).toEqual([]);
            expect(await repairer({pageNumber: 1, rotation: 90, width: 600, height: 800, sourceBytes: bytes, blocks: [{x: 10, y: 10, width: 100, height: 20}]})).toEqual([]);
            expect(ensureLease).not.toHaveBeenCalled();

            // 正向扫描页成功修补：局部 getImageData + repairScannedDocumentRegion + JPEG 编码 + 画布归零释放
            const sourceCanvas = {
                width: 1200,
                height: 1600,
                getContext: () => ({
                    getImageData: (_x: number, _y: number, w: number, h: number) => ({data: new Uint8ClampedArray(w * h * 4), width: w, height: h}),
                }),
            };
            mocks.renderSourceCanvas.mockResolvedValueOnce(sourceCanvas);
            mocks.repair.mockImplementationOnce((rgba: Uint8ClampedArray) => ({pixels: rgba, repairedBoxes: 1, strategies: ['ruled-paper'], dirtyRects: []}));
            mocks.canvasToImageBytes.mockResolvedValueOnce(new Uint8Array([0xff, 0xd8, 0xff]));

            const patches = await repairer({
                pageNumber: 1,
                width: 600,
                height: 800,
                sourceBytes: bytes,
                blocks: [{x: 20, y: 40, width: 100, height: 20}],
                qualityPreset: 'compact',
            });
            expect(ensureLease).toHaveBeenCalledOnce();
            expect(patches).toEqual([{
                x: 20,
                y: 40,
                width: 100,
                height: 20,
                data: new Uint8Array([0xff, 0xd8, 0xff]),
                format: 'jpeg',
                foreground: [25, 28, 32],
            }]);
            expect(sourceCanvas.width).toBe(0);
            expect(patchCanvases[0].width).toBe(0);

            // repairedBoxes === 0 / 空上下文 / 极小画布 / 空 patchCtx 均安全回退空数组
            mocks.renderSourceCanvas.mockResolvedValueOnce({width: 0, height: 0, getContext: () => null});
            expect(await repairer({pageNumber: 1, width: 600, height: 800, sourceBytes: bytes, blocks: [{x: 20, y: 40, width: 100, height: 20}]})).toEqual([]);

            mocks.renderSourceCanvas.mockResolvedValueOnce({
                width: 1,
                height: 1,
                getContext: () => ({getImageData: () => ({data: new Uint8ClampedArray(4), width: 1, height: 1})}),
            });
            expect(await repairer({pageNumber: 1, width: 600, height: 800, sourceBytes: bytes, blocks: [{x: 0, y: 0, width: 1, height: 1}]})).toEqual([]);

            mocks.renderSourceCanvas.mockResolvedValueOnce({
                width: 1200,
                height: 1600,
                getContext: () => ({getImageData: (_x: number, _y: number, w: number, h: number) => ({data: new Uint8ClampedArray(w * h * 4), width: w, height: h})}),
            });
            mocks.repair.mockReturnValueOnce({pixels: new Uint8ClampedArray(0), repairedBoxes: 0, strategies: [], dirtyRects: []});
            expect(await repairer({pageNumber: 1, width: 600, height: 800, sourceBytes: bytes, blocks: [{x: 20, y: 40, width: 100, height: 20}]})).toEqual([]);

            vi.stubGlobal('document', {createElement: () => ({width: 0, height: 0, getContext: () => null})});
            mocks.renderSourceCanvas.mockResolvedValueOnce({
                width: 1200,
                height: 1600,
                getContext: () => ({getImageData: (_x: number, _y: number, w: number, h: number) => ({data: new Uint8ClampedArray(w * h * 4), width: w, height: h})}),
            });
            mocks.repair.mockImplementationOnce((rgba: Uint8ClampedArray) => ({pixels: rgba, repairedBoxes: 1, strategies: ['exact-flat'], dirtyRects: []}));
            expect(await repairer({pageNumber: 1, width: 600, height: 800, sourceBytes: bytes, blocks: [{x: 20, y: 40, width: 100, height: 20}]})).toEqual([]);

            // createDocumentDownload 在浏览器 DOM 下默认装配 pdfBlockRasterizer 与 pdfBackgroundRepairer，无 DOM 时安全跳过
            const pdfDoc: ParsedDocument = {
                fileName: 'scan.pdf', format: 'pdf', label: 'PDF', parts: [], segments: [{id: 0, source: 'Hi'}],
                binary: {kind: 'pdf', bytes, pages: []},
            };
            await createDocumentDownload(pdfDoc, ['你好'], 'translated');
            expect(mocks.createDownload).toHaveBeenCalledWith(
                pdfDoc,
                ['你好'],
                'translated',
                expect.objectContaining({
                    pdfVectorLayout: true,
                    pdfBlockRasterizer: expect.any(Function),
                    pdfBackgroundRepairer: expect.any(Function),
                }),
            );
            vi.stubGlobal('document', undefined);
            await createDocumentDownload(pdfDoc, ['你好'], 'translated');
            expect(mocks.createDownload.mock.calls.at(-1)![3].pdfBlockRasterizer).toBeUndefined();
            expect(mocks.createDownload.mock.calls.at(-1)![3].pdfBackgroundRepairer).toBeUndefined();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('crops hybrid PDF image regions, runs sparse recognizeDocumentImage, maps coordinates back, and releases resources', async () => {
        const bytes = new Uint8Array([37, 80, 68, 70]);
        const drawImage = vi.fn();
        const cropCanvases: Array<{width: number; height: number}> = [];
        vi.stubGlobal('document', {
            createElement: () => {
                const c = {
                    width: 0,
                    height: 0,
                    getContext: () => ({drawImage}),
                    toDataURL: () => 'data:image/png;base64,CROP',
                };
                cropCanvases.push(c);
                return c;
            },
        });
        const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pdf-crop');
        const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        try {
            const sourceCanvas = {width: 1200, height: 1600};
            mocks.renderSourceCanvas.mockResolvedValueOnce(sourceCanvas);
            mocks.canvasToImageBytes.mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
            mocks.recognize.mockResolvedValueOnce([
                {text: 'Diagram Label', bbox: {x0: 20, y0: 10, x1: 120, y1: 30}, baseline: 26, fontSize: 16},
            ]);
            const engine = createPdfHybridOcrEngine('en');
            expect(engine.supports({pageNumber: 1, width: 600, height: 800})).toBe(true);
            mocks.render.mockResolvedValueOnce({bytes: new Uint8Array([1]), format: 'png', width: 600, height: 800, graphics: [], regions: []});
            mocks.recognize.mockResolvedValueOnce([]);
            await engine.recognizePage({bytes, pageNumber: 1, width: 600, height: 800});

            mocks.recognize.mockReset();
            mocks.recognize.mockResolvedValueOnce([
                {text: 'Diagram Label', bbox: {x0: 20, y0: 10, x1: 120, y1: 30}, baseline: 26, fontSize: 16},
            ]);
            const lines = await engine.recognizeRegion!({
                bytes,
                pageNumber: 1,
                pageWidth: 600,
                pageHeight: 800,
                region: {id: 'r1', x: 100, y: 200, width: 150, height: 100, reason: 'embedded-image'},
                useCache: false,
            });
            expect(drawImage).toHaveBeenCalledWith(sourceCanvas, 200, 400, 300, 200, 0, 0, 300, 200);
            expect(mocks.recognize).toHaveBeenCalledWith('blob:pdf-crop', 'en', undefined, {documentLayout: 'sparse', useCache: false});
            expect(revokeObjectURL).toHaveBeenCalledWith('blob:pdf-crop');
            expect(lines).toEqual([{
                text: 'Diagram Label',
                x: 110,
                y: 205,
                width: 50,
                height: 10,
                baseline: 213,
                fontSize: 8,
            }]);
            expect(sourceCanvas.width).toBe(0);
            expect(cropCanvases[0].width).toBe(0);
            expect(mocks.release).toHaveBeenCalledOnce();

            // recognizeHybridPdfRegions 端到端合并混合页区域文本块
            const hybridDoc: ParsedDocument = {
                fileName: 'hybrid.pdf', format: 'pdf', label: 'PDF', parts: [],
                segments: [{id: 0, source: 'Native paragraph.'}],
                binary: {
                    kind: 'pdf',
                    bytes,
                    pages: [{
                        pageNumber: 1,
                        width: 600,
                        height: 800,
                        scanned: false,
                        classification: 'hybrid',
                        ocrRegions: [{id: 'r1', x: 100, y: 200, width: 150, height: 100, reason: 'embedded-image'}],
                        blocks: [{
                            segmentIndex: 0, x: 20, y: 20, width: 200, height: 20, fontSize: 12, lineHeight: 14,
                            lineCount: 1, fontFamily: 'sans-serif', fontWeight: 400, textAlign: 'left',
                        }],
                        segmentIndexes: [0],
                    }],
                },
            };
            mocks.renderSourceCanvas.mockResolvedValueOnce({width: 1200, height: 1600});
            mocks.recognize.mockResolvedValueOnce([{text: 'Chart Title', bbox: {x0: 10, y0: 10, x1: 110, y1: 30}}]);
            const merged = await recognizeHybridPdfRegions(hybridDoc, 'en');
            expect(merged.segments.map(s => s.source)).toEqual(['Native paragraph.', 'Chart Title']);

            // 无 DOM / 空 cropCtx / lease 拒绝时均安全降级返回空数组并释放租约
            vi.stubGlobal('document', {createElement: () => ({width: 0, height: 0, getContext: () => null})});
            mocks.acquire.mockReturnValueOnce({promise: Promise.reject(new Error('lease err')), release: mocks.release});
            mocks.renderSourceCanvas.mockResolvedValueOnce({width: 600, height: 800});
            expect(await engine.recognizeRegion!({
                bytes, pageNumber: 1, pageWidth: 600, pageHeight: 800,
                region: {id: 'r2', x: 0, y: 0, width: 50, height: 50, reason: 'embedded-image'},
            })).toEqual([]);
            vi.stubGlobal('document', undefined);
            expect(await engine.recognizeRegion!({
                bytes, pageNumber: 1, pageWidth: 600, pageHeight: 800,
                region: {id: 'r3', x: 0, y: 0, width: 50, height: 50, reason: 'embedded-image'},
            })).toEqual([]);
        } finally {
            createObjectURL.mockRestore();
            revokeObjectURL.mockRestore();
            vi.unstubAllGlobals();
        }
    });
});
