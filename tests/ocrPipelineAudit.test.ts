/**
 * @file tests/ocrPipelineAudit.test.ts
 * 针对 OCR 子系统审计修复与性能优化的定向回归与边界覆盖测试：
 * 覆盖 ocrPreprocess、ocrModelCache、recognitionPipeline、wideLineSplit、fusedCtcDecoder、
 * mangaRecognitionInput、mangaRecognitionWhitespace、mangaRecognitionInkProjection、
 * mangaOcrDetection、mangaDetectionHorizontalSplit、imageTextSegmentation 的所有修复分支与位精确优化。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    planOcrPreprocess,
    preparePreprocessedOcrInputAsync,
    restorePreprocessedOcrLines,
} from '@/src/features/image-translation/ocr/ocrPreprocess';
import {
    listCachedOcrModelFiles,
    removeOcrModelFiles,
    writeOcrModelFile,
} from '@/src/features/image-translation/ocr/ocrModelCache';
import {parseVisionOcrResponse} from '@/src/features/image-translation/ocr/recognitionPipeline';
import {splitWideRecognitionLine} from '@/src/features/image-translation/ocr/wideLineSplit';
import {decodeCompactCtcRow, decodeFusedCtcRow} from '@/src/features/image-translation/ocr/fusedCtcDecoder';
import {
    buildDirectDetectionTensor,
    buildDirectRecognitionBatches,
    expandWideRecognitionBoxes,
    extractResizedDirectCropRgba,
    snapRecognitionBatchWidth,
} from '@/src/features/image-translation/ocr/mangaRecognitionInput';
import {createMangaRecognitionWhitespace} from '@/src/features/image-translation/ocr/mangaRecognitionWhitespace';
import {
    extractDbnetRegionsFromProbabilityMap,
    getOcr2dContext,
    readOcrSourceRegion,
    runBubbleReOcrPass,
    shouldSkipMangaBubbleReOcr,
} from '@/src/features/image-translation/ocr/mangaOcrDetection';
import {splitHorizontalDetectionBoxWithBounds} from '@/src/features/image-translation/ocr/mangaDetectionHorizontalSplit';
import {
    createImageTextSegmentationInput,
    createImageTextSegmentationInputAsync,
    createImageTextSegmentationSupport,
} from '@/src/features/image-translation/ocr/imageTextSegmentation';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('ocrPreprocess 审计修复', () => {
    it('restorePreprocessedOcrLines 全部 ruby 落在白边被裁掉时不泄漏原 2x 坐标，且竖排 ruby fontSize 按 scaleX 还原', () => {
        const plan = {width: 400, height: 100, padding: 10, scale: 2, needsTransform: true};
        const lines = [
            {
                text: '横排正文',
                bbox: {x0: 20, y0: 20, x1: 120, y1: 60},
                ruby: [{text: '边', bbox: {x0: 0, y0: 0, x1: 8, y1: 8}, fontSize: 16}],
            },
            {
                text: '縦書き',
                vertical: true as const,
                bbox: {x0: 110, y0: 10, x1: 210, y1: 110},
                fontSize: 40,
                baseline: 150,
                ruby: [{text: 'たて', bbox: {x0: 210, y0: 20, x1: 250, y1: 80}, fontSize: 20}],
            },
        ];
        // sourceWidth=200 (scaleX=0.5), sourceHeight=100 (scaleY=1)
        const restored = restorePreprocessedOcrLines(lines, 200, 100, plan);
        expect(restored).toHaveLength(2);
        expect('ruby' in restored[0]!).toBe(false);
        expect(restored[0]!.ruby).toBeUndefined();
        expect(restored[1]!.fontSize).toBe(20);
        expect(restored[1]!.ruby?.[0]?.fontSize).toBe(10);
    });

    it('preparePreprocessedOcrInputAsync 创建 ImageBitmap 后立即归零临时 canvas 释放显存', async () => {
        const close = vi.fn();
        const fakeCanvas = {
            width: 0,
            height: 0,
            getContext: () => ({
                fillStyle: '',
                fillRect: vi.fn(),
                imageSmoothingEnabled: false,
                imageSmoothingQuality: '',
                drawImage: vi.fn(),
            }),
            toDataURL: vi.fn(() => 'data:image/png;base64,X'),
        };
        vi.stubGlobal('document', {createElement: () => fakeCanvas});
        vi.stubGlobal('createImageBitmap', vi.fn(async (canvas: {width: number; height: number}) => {
            expect(canvas.width).toBe(420);
            expect(canvas.height).toBe(220);
            return {width: 420, height: 220, close} as unknown as ImageBitmap;
        }));
        const plan = planOcrPreprocess(200, 100, 'area');
        expect(plan.needsTransform).toBe(true);
        const result = await preparePreprocessedOcrInputAsync(
            'data:image/png;base64,SRC',
            {naturalWidth: 200, naturalHeight: 100} as HTMLImageElement,
            200,
            100,
            'area',
        );
        // 在调用 dispose() 前临时 canvas 已被立即归零
        expect(fakeCanvas.width).toBe(0);
        expect(fakeCanvas.height).toBe(0);
        expect(result.canvas).toBeUndefined();
        expect(result.imageBitmap).toBeDefined();
        result.dispose();
        expect(close).toHaveBeenCalledOnce();
    });
});

describe('ocrModelCache 审计修复', () => {
    it('onupgradeneeded 已存在 store 时不重复创建；transaction/operate 同步异常与 transaction.onerror 关闭连接并 reject', async () => {
        const createObjectStore = vi.fn();
        const close = vi.fn();
        let containsOnUpgrade = true;
        let throwOnTx = false;
        let triggerTxError: 'with-error' | 'without-error' | undefined;

        vi.stubGlobal('indexedDB', {
            open: vi.fn(() => {
                const request: Record<string, unknown> = {};
                queueMicrotask(() => {
                    const db = {
                        objectStoreNames: {
                            contains: () => containsOnUpgrade,
                        },
                        createObjectStore,
                        close,
                        transaction: () => {
                            if (throwOnTx) throw new Error('tx-sync-boom');
                            const tx: Record<string, unknown> = {
                                error: triggerTxError === 'with-error' ? new Error('tx-err') : null,
                                objectStore: () => ({
                                    delete: vi.fn(),
                                    put: vi.fn(),
                                    count: () => ({}),
                                }),
                            };
                            queueMicrotask(() => {
                                if (triggerTxError) (tx.onerror as () => void)?.();
                                else (tx.oncomplete as () => void)?.();
                            });
                            return tx;
                        },
                    };
                    request.result = db;
                    (request.onupgradeneeded as (() => void) | undefined)?.();
                    (request.onsuccess as (() => void) | undefined)?.();
                });
                return request;
            }),
        });

        await removeOcrModelFiles(['eng']);
        expect(createObjectStore).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledTimes(1);

        containsOnUpgrade = false;
        await listCachedOcrModelFiles(['eng']);
        expect(createObjectStore).toHaveBeenCalledWith('keyval');

        containsOnUpgrade = true;
        throwOnTx = true;
        await expect(writeOcrModelFile('eng', new Uint8Array([1]))).rejects.toThrow('tx-sync-boom');
        expect(close).toHaveBeenCalledTimes(3);

        throwOnTx = false;
        triggerTxError = 'with-error';
        await expect(removeOcrModelFiles(['eng'])).rejects.toThrow('tx-err');
        triggerTxError = 'without-error';
        await expect(removeOcrModelFiles(['eng'])).rejects.toThrow('语言包清除失败');
    });
});

describe('recognitionPipeline / wideLineSplit / fusedCtcDecoder 边界修复', () => {
    it('parseVisionOcrResponse 纯文本多行回退夹紧 y0/y1 在 [0, height] 内', () => {
        const dense = parseVisionOcrResponse('A\nB\nC\nD\nE\nF', 100, 3, 'image');
        expect(dense).toHaveLength(6);
        for (const line of dense) {
            expect(line.bbox.y0).toBeGreaterThanOrEqual(0);
            expect(line.bbox.y0).toBeLessThan(line.bbox.y1);
            expect(line.bbox.y1).toBeLessThanOrEqual(3);
        }
        const subPixel = parseVisionOcrResponse('A\nB', 50, 0.5, 'image');
        expect(subPixel).toHaveLength(2);
        expect(subPixel.every(l => l.bbox.y0 === 0 && l.bbox.y1 === 0.5)).toBe(true);
    });

    it('splitWideRecognitionLine 拒绝 NaN 与 Infinity 坐标', () => {
        const pixels = new Uint8ClampedArray(100 * 48 * 4).fill(255);
        expect(splitWideRecognitionLine(pixels, 100, 48, {x: Number.NaN, y: 0, width: 50, height: 48})).toEqual([]);
        expect(splitWideRecognitionLine(pixels, 100, 48, {x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 48})).toEqual([]);
    });

    it('fusedCtcDecoder 校验 rowOffset/缓冲长度与负 maxIndex 防越界崩溃', () => {
        const dict = ['', 'A', 'B', ''];
        const logits = new Float32Array(2 * 4);
        expect(decodeFusedCtcRow(logits, -1, 2, 4, dict).text).toBe('');
        expect(decodeFusedCtcRow(logits, Number.NaN, 2, 4, dict).text).toBe('');
        expect(decodeFusedCtcRow(logits, 4, 2, 4, dict).text).toBe('');

        const argmax = new Int32Array([-1, 1, 2]);
        const probs = new Float32Array([0.9, 0.9, 0.9]);
        const spaces = new Float32Array([0, 0, 0]);
        const decoded = decodeCompactCtcRow(argmax, probs, spaces, 0, 3, 4, dict);
        expect(decoded.text).toBe('AB');
        expect(decodeCompactCtcRow(argmax, probs, spaces, -1, 2, 4, dict).text).toBe('');
        expect(decodeCompactCtcRow(argmax, probs, spaces, 2, 2, 4, dict).text).toBe('');
    });
});

describe('mangaRecognitionInput 边界修复与位精确加速', () => {
    it('拒绝 NaN/Infinity 框坐标与非法 buildDirectDetectionTensor 窗口，snapRecognitionBatchWidth 兜底非有限值', () => {
        const pixels = new Uint8ClampedArray(64 * 64 * 4).fill(200);
        expect(expandWideRecognitionBoxes(pixels, 64, 64, [{x: Number.NaN, y: 0, width: 20, height: 10}])).toEqual([]);
        expect(extractResizedDirectCropRgba(pixels, 64, 64, {x: 0, y: Number.POSITIVE_INFINITY, width: 20, height: 10})).toBeUndefined();
        expect(buildDirectRecognitionBatches(pixels, 64, 64, [{x: 0, y: 0, width: Number.NaN, height: 10}], {splitWideLines: false})).toEqual([]);
        expect(snapRecognitionBatchWidth(Number.NaN, Number.NaN, Number.NaN)).toBe(64);
        expect(snapRecognitionBatchWidth(100, Number.POSITIVE_INFINITY, 200)).toBe(128);

        expect(() => buildDirectDetectionTensor(pixels, 0, 64, 0, 0, 10, 10, 1920)).toThrow();
        expect(() => buildDirectDetectionTensor(pixels, 64, 64, -1, 0, 10, 10, 1920)).toThrow();
        expect(() => buildDirectDetectionTensor(pixels, 64, 64, 0, 0, 0, 10, 1920)).toThrow();
        expect(() => buildDirectDetectionTensor(pixels, 64, 64, 60, 0, 10, 10, 1920)).toThrow();
        expect(() => buildDirectDetectionTensor(pixels, 64, 64, 0, 60, 10, 10, 1920)).toThrow();
        expect(() => buildDirectDetectionTensor(pixels, 64, 64, Number.NaN, 0, 10, 10, 1920)).toThrow();
        expect(() => buildDirectDetectionTensor(new Uint8ClampedArray(4), 64, 64, 0, 0, 10, 10, 1920)).toThrow();
    });

    it('buildDirectDetectionTensor 1:1 快路径与 1px 宽/高条带缩放均准确无越界', () => {
        const w = 16, h = 12;
        const pixels = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const o = (y * w + x) * 4;
                pixels[o] = (x * 15) & 255;
                pixels[o + 1] = (y * 20) & 255;
                pixels[o + 2] = ((x + y) * 9) & 255;
                pixels[o + 3] = 255;
            }
        }
        const sub = buildDirectDetectionTensor(pixels, w, h, 3, 2, 10, 8, 1920);
        expect(sub.resizeRatio).toBe(1);
        expect(sub.width).toBe(32);
        expect(sub.height).toBe(32);
        const expectedR = pixels[(2 * w + 3) * 4]! / (255 * 0.229) - 0.485 / 0.229;
        expect(sub.tensor[0]).toBeCloseTo(expectedR, 6);

        // 1×80 和 80×1 缩小，覆盖 maxSrcX=0 / maxSrcY=0 双线性边界
        const tall = new Uint8ClampedArray(1 * 80 * 4).fill(180);
        const detTall = buildDirectDetectionTensor(tall, 1, 80, 0, 0, 1, 80, 32);
        expect(detTall.height).toBe(32);
        const wide = new Uint8ClampedArray(80 * 1 * 4).fill(120);
        const detWide = buildDirectDetectionTensor(wide, 80, 1, 0, 0, 80, 1, 32);
        expect(detWide.width).toBe(32);

        // 旋转裁图带 observer 覆盖旋转 + scratch 路径
        const observed: number[] = [];
        const rotPixels = new Uint8ClampedArray(20 * 60 * 4).fill(100);
        const batches = buildDirectRecognitionBatches(rotPixels, 20, 60, [{x: 2, y: 4, width: 12, height: 48}], {
            order: 'bgr',
            widthBucket: 1,
            observer: {observeBorrowedRead: (idx) => { observed.push(idx); }},
        });
        expect(batches).toHaveLength(1);
        expect(observed).toEqual([0]);
    });
});

describe('mangaRecognitionWhitespace 438 类 EN 字典与伪空格/触边墨迹支持', () => {
    it('438 类 en-v5-int8 字典支持 refineDirectRow 空格恢复、全大写伪空格抑制及 SDK 完整管线', () => {
        const dict = Array.from({length: 438}, (_, idx) => idx === 0 || idx === 437 ? '' : `c${idx}`);
        dict[1] = 'A'; dict[2] = 'B'; dict[3] = 'C'; dict[4] = 'D'; dict[5] = 'E'; dict[6] = 'F';

        // 1. 恒色白底 + 词间宽空隙（refineDirectRow 恢复 "AB C"）
        const w = 120;
        const data = new Uint8ClampedArray(w * 48 * 4).fill(255);
        for (const [x0, x1] of [[10, 20], [23, 33], [60, 70]]) {
            for (let y = 10; y < 38; y++) for (let x = x0; x < x1; x++) data.set([10, 10, 10, 255], (y * w + x) * 4);
        }
        const ws = createMangaRecognitionWhitespace();
        ws.beginPage();
        const T = 15;
        const indices = new Uint32Array(T);
        const spaces = new Float32Array(T);
        indices[1] = 1; indices[3] = 2; indices[8] = 3;
        spaces[5] = 0.2;
        const recovered = ws.refineDirectRow(data, w, 'ABC', [0.1, 0.23, 0.56], {indices, spaces, valid: T, paddedWidth: w, seqLen: T}, dict);
        expect(recovered).toBe('AB C');

        // 2. SDK 管线（beginRun / observeBorrowedRead / bindInput / observeOutput / applyToSdkResults）支持 438 类
        const box = {width: w, height: 48};
        ws.beginRun({boxes: [box], batchSize: 1, dictionary: dict, supportedPerBox: true, sourceRatioOne: true});
        ws.observeBorrowedRead(0, w, 48, data);
        const inputToken = {};
        ws.bindInput(inputToken, {readIndices: [0], resizedWidths: [w], paddedWidth: w, height: 48});
        const logits = new Float32Array(T * 438);
        for (let t = 0; t < T; t++) logits[t * 438] = 0.9;
        logits[1 * 438] = 0; logits[1 * 438 + 1] = 0.95;
        logits[3 * 438] = 0; logits[3 * 438 + 2] = 0.95;
        logits[8 * 438] = 0; logits[8 * 438 + 3] = 0.95;
        logits[5 * 438] = 0.6; logits[5 * 438 + 437] = 0.3;
        ws.observeOutput(inputToken, {dims: [1, T, 438], data: logits});
        expect(ws.applyToSdkResults([{text: 'ABC', box}])[0]?.text).toBe('AB C');

        // 3. 伪空格抑制：全大写相邻字母 `A B` 物理空隙极窄且无空格峰，同时存在两处真实宽词距（18px）
        const sw = 160;
        const sData = new Uint8ClampedArray(sw * 48 * 4).fill(255);
        // 字形分布：[8..14] A, [16..22] B (2px narrow), [40..46] C (18px wide), [48..54] D (2px narrow), [72..78] E (18px wide), [80..86] F (2px narrow)
        for (const [x0, x1] of [[8, 14], [16, 22], [40, 46], [48, 54], [72, 78], [80, 86]]) {
            for (let y = 10; y < 38; y++) for (let x = x0; x < x1; x++) sData.set([10, 10, 10, 255], (y * sw + x) * 4);
        }
        const sT = 20;
        const sIdx = new Uint32Array(sT);
        const sSp = new Float32Array(sT);
        // frameWidth = 160 / 20 = 8px
        sIdx[1] = 1; // A @ 12px
        sIdx[2] = 2; // B @ 20px (gap=2px, low space prob -> spurious!)
        sIdx[4] = 437; sSp[4] = 0.9; // real space
        sIdx[5] = 3; // C @ 44px
        sIdx[6] = 4; // D @ 52px
        sIdx[8] = 437; sSp[8] = 0.9; // real space
        sIdx[9] = 5; // E @ 76px
        sIdx[10] = 6; // F @ 84px
        const pruned = ws.refineDirectRow(sData, sw, 'A B CD EF', [0.075, 0.125, 0.275, 0.325, 0.475, 0.525], {indices: sIdx, spaces: sSp, valid: sT, paddedWidth: sw, seqLen: sT}, dict);
        expect(pruned).toBe('AB CD EF');

        // 4. 非恒色中性边 + 彩色深墨触及上下边界（覆盖 clippedInk: true 分支）
        const cw = 120;
        const cData = new Uint8ClampedArray(cw * 48 * 4).fill(245);
        for (let i = 3; i < cData.length; i += 4) cData[i] = 255;
        cData.set([240, 240, 240, 255], 4); // 非恒色边框（中性）
        for (const [x0, x1] of [[10, 18], [21, 29], [60, 68]]) {
            for (let y = 0; y < 48; y++) for (let x = x0; x < x1; x++) cData.set([10, 20, 120, 255], (y * cw + x) * 4);
        }
        const clippedRec = ws.refineDirectRow(cData, cw, 'ABC', [0.1, 0.23, 0.56], {indices, spaces, valid: T, paddedWidth: cw, seqLen: T}, dict);
        expect(clippedRec).toBe('AB C');
        ws.endPage();
    });
});

describe('mangaOcrDetection 审计修复与性能优化', () => {
    it('runBubbleReOcrPass 溢出换行不留下 8px 透明黑条，跳过非法框，且同行高+矮气泡精确取 maxY', async () => {
        const seenSizes: Array<[number, number]> = [];
        const pixels = new Uint8ClampedArray(1000 * 1000 * 4).fill(0);
        for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
        const mockCanvas = {width: 1000, height: 1000} as unknown as OffscreenCanvas;
        const fakeCtx = {drawImage: vi.fn(), fillRect: vi.fn(), fillStyle: '', imageSmoothingEnabled: false, imageSmoothingQuality: ''};
        const createdCanvas = {width: 0, height: 0, getContext: vi.fn(() => fakeCtx)};
        vi.stubGlobal('document', {createElement: () => createdCanvas});

        const recognize = vi.fn(async (atlas: {width: number; height: number}) => {
            seenSizes.push([atlas.width, atlas.height]);
            return {results: []};
        });
        // 含非法框（宽0/高负/NaN）+ 两个 400x400（3x -> 1200x1200，每个必须恰好 1200x1200 而非 1200x1208）
        await runBubbleReOcrPass(
            mockCanvas,
            pixels,
            [
                {x0: 10, y0: 10, x1: 10, y1: 50},
                {x0: Number.NaN, y0: 0, x1: 50, y1: 50},
                {x0: 0, y0: 0, x1: 400, y1: 400},
                {x0: 410, y0: 0, x1: 810, y1: 400},
            ],
            {results: []},
            recognize,
            undefined,
        );
        expect(seenSizes).toEqual([[1200, 1200], [1200, 1200]]);

        // 同行先高（200x300 -> 600x900）后矮（200x100 -> 600x300），覆盖 bottom <= maxY
        seenSizes.length = 0;
        await runBubbleReOcrPass(
            mockCanvas,
            pixels,
            [{x0: 0, y0: 0, x1: 200, y1: 300}, {x0: 210, y0: 0, x1: 410, y1: 100}],
            {results: []},
            recognize,
            undefined,
        );
        expect(seenSizes).toEqual([[1208, 900]]);
    });

    it('extractDbnetRegionsFromProbabilityMap 动态扩容 DFS 栈（>16384 像素）精确提取大连通域', () => {
        const w = 300, h = 300;
        const probs = new Float32Array(w * h).fill(0.9);
        const regions = extractDbnetRegionsFromProbabilityMap(probs, w, h, 50);
        expect(regions).toEqual([{bbox: {x0: 0, y0: 0, x1: 300, y1: 300}, area: 90000}]);
    });

    it('getOcr2dContext 无参数回退、shouldSkipMangaBubbleReOcr 行过滤与 readOcrSourceRegion naturalWidth=0 回退', () => {
        const getContext = vi.fn(() => ({drawImage: vi.fn(), getImageData: () => ({data: new Uint8ClampedArray(16).fill(255)})}));
        const mockCanvas = {width: 0, height: 0, getContext} as unknown as HTMLCanvasElement;
        expect(getOcr2dContext(mockCanvas)).not.toBeNull();
        expect(getContext).toHaveBeenCalledWith('2d');

        const pixels = new Uint8ClampedArray(100 * 100 * 4).fill(255);
        // 在已覆盖区放深色像素（跳过），未覆盖区无深色 -> true
        for (let y = 20; y < 44; y++) for (let x = 20; x < 44; x++) pixels.set([10, 10, 10, 255], (y * 100 + x) * 4);
        const item = {text: 'Hi', confidence: 0.99, box: {x: 20, y: 20, width: 24, height: 24}};
        expect(shouldSkipMangaBubbleReOcr({x0: 10, y0: 10, x1: 90, y1: 90}, [item], pixels, 100, 100)).toBe(true);
        // 同行未覆盖区新增 >=12 个深色像素 -> false（同时覆盖同行 active box 未命中 x 分支）
        for (let x = 60; x < 75; x++) pixels.set([10, 10, 10, 255], (30 * 100 + x) * 4);
        expect(shouldSkipMangaBubbleReOcr({x0: 10, y0: 10, x1: 90, y1: 90}, [item], pixels, 100, 100)).toBe(false);

        vi.stubGlobal('document', {createElement: () => mockCanvas});
        const img = {naturalWidth: 0, naturalHeight: 0, width: 100, height: 100, src: 'a', currentSrc: 'a'} as unknown as HTMLImageElement;
        const read = readOcrSourceRegion({image: img, width: 100, height: 100, identity: {src: 'a', currentSrc: 'a'}}, {left: 0, top: 0, width: 2, height: 2}, 1024, {remainingRetries: 4, remainingRubyRescues: 2, remainingPreprocessingPixels: 1024}, undefined);
        expect(read).toHaveLength(16);
    });
});

describe('mangaDetectionHorizontalSplit 中空彩色图标分支与直方图中位数', () => {
    it('裁去高饱和中空彩色前导图标并覆盖低饱和/矮高度/窄间隙反例', () => {
        const runCase = (opts: {topRgb: [number, number, number]; bottomRgb?: [number, number, number]; iconY0: number; iconY1: number; gap: number}) => {
            const w = 140, h = 40;
            const data = new Uint8ClampedArray(w * h * 4).fill(255);
            const paint = (x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
                for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) data.set([...rgb, 255], (y * w + x) * 4);
            };
            // 12x(iconY1-iconY0) 中空方框（仅描 2px 边 -> 填充率 < 72%，宽 < 0.85*ph 避免命中 oversizedIcon）
            const ix0 = 12, ix1 = 24;
            const botRgb = opts.bottomRgb ?? opts.topRgb;
            const midY = Math.floor((opts.iconY0 + opts.iconY1) / 2);
            paint(ix0, opts.iconY0, ix1, opts.iconY0 + 2, opts.topRgb);
            paint(ix0, opts.iconY1 - 2, ix1, opts.iconY1, botRgb);
            paint(ix0, opts.iconY0, ix0 + 2, midY, opts.topRgb);
            paint(ix1 - 2, opts.iconY0, ix1, midY, opts.topRgb);
            paint(ix0, midY, ix0 + 2, opts.iconY1, botRgb);
            paint(ix1 - 2, midY, ix1, opts.iconY1, botRgb);
            // 正文（彩色字符使 chromaticSwatch 失败，字符内间距 4px 使 oversizedIcon 的 gap > median*1.4 失败）
            const tx0 = ix1 + opts.gap;
            for (let i = 0; i < 6; i++) {
                paint(tx0 + i * 11, 15, tx0 + i * 11 + 7, 25, [40, 120, 210]);
            }
            const probs = new Float32Array(w * h);
            for (let y = 10; y < 30; y++) for (let x = 10; x < 120; x++) probs[y * w + x] = 0.85;
            return splitHorizontalDetectionBoxWithBounds(
                {x0: 10, y0: 10, x1: 120, y1: 30},
                {probabilities: probs, mapWidth: w, mapHeight: h, pixels: {data, width: w, height: h}},
            );
        };
        // 满足 hollowChromaticIcon：高饱和、runH=12 >= ceil(10*1.15)=12、gap=4 >= 4
        const trimmed = runCase({topRgb: [220, 30, 30], iconY0: 14, iconY1: 26, gap: 4});
        expect(trimmed[0]!.bbox.x0).toBeGreaterThan(24);
        // 均值饱和度不足（上下红青互补：逐像素 chromatic>=48 但 meanRunChroma < 36）
        const lowMeanChroma = runCase({topRgb: [200, 100, 100], bottomRgb: [100, 200, 200], iconY0: 14, iconY1: 26, gap: 4});
        expect(lowMeanChroma[0]!.bbox.x0).toBe(10);
        // 高度不足（runH=10 < ceil(10*1.15)=12）
        const shortIcon = runCase({topRgb: [220, 30, 30], iconY0: 15, iconY1: 25, gap: 4});
        expect(shortIcon[0]!.bbox.x0).toBe(10);
        // 间隙过窄（gap=3 < 4）
        const narrowGap = runCase({topRgb: [220, 30, 30], iconY0: 14, iconY1: 26, gap: 3});
        expect(narrowGap[0]!.bbox.x0).toBe(10);
    });
});

describe('imageTextSegmentation 异步路径与行池化覆盖', () => {
    it('createImageTextSegmentationInputAsync 覆盖非法像素、完整缓冲、willReadFrequently、ctx 为空、异常与环境回退', async () => {
        await expect(createImageTextSegmentationInputAsync(new Uint8ClampedArray(3), 1, 1)).rejects.toThrow('原始像素无效');
        await expect(createImageTextSegmentationInputAsync(new Uint8Array(4) as unknown as Uint8ClampedArray, 1, 1)).rejects.toThrow('原始像素无效');

        const full = new Uint8ClampedArray(4 * 4 * 4).fill(255);
        const ref = createImageTextSegmentationInput(full, 4, 4);
        const assertExactFloat32 = (actual: Float32Array) => {
            expect(actual.length).toBe(ref.length);
            expect(Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength)
                .equals(Buffer.from(ref.buffer, ref.byteOffset, ref.byteLength))).toBe(true);
        };
        // 环境缺少 OffscreenCanvas -> 回退纯 JS 路径
        vi.stubGlobal('OffscreenCanvas', undefined);
        const jsFallback = await createImageTextSegmentationInputAsync(full, 4, 4);
        assertExactFloat32(jsFallback);

        // 完整 ArrayBuffer + 验证 willReadFrequently: true
        const ctxCalls: unknown[][] = [];
        const close = vi.fn();
        vi.stubGlobal('ImageData', class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} });
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({close})));
        let returnNullCtx = false;
        vi.stubGlobal('OffscreenCanvas', class {
            constructor(public width: number, public height: number) {}
            getContext(...args: unknown[]) {
                ctxCalls.push(args);
                if (returnNullCtx) return null;
                return {
                    fillStyle: '',
                    fillRect: vi.fn(),
                    drawImage: vi.fn(),
                    getImageData: (_x: number, _y: number, w: number, h: number) => ({data: new Uint8ClampedArray(w * h * 4).fill(255)}),
                };
            }
        });
        const ok = await createImageTextSegmentationInputAsync(full, 4, 4);
        expect(ok[0]).toBeCloseTo(1, 5);
        expect(ctxCalls[0]).toEqual(['2d', {willReadFrequently: true}]);

        // ctx 为 null -> 回退纯 JS 路径
        returnNullCtx = true;
        const nullCtxOut = await createImageTextSegmentationInputAsync(full, 4, 4);
        assertExactFloat32(nullCtxOut);

        // createImageBitmap 抛错 -> canvas 未创建分支 + 回退纯 JS 路径
        vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('bitmap-fail'); }));
        const errOut = await createImageTextSegmentationInputAsync(full, 4, 4);
        assertExactFloat32(errOut);
    });

    it('createImageTextSegmentationSupport 逐行池化复用与像素支持精确一致', () => {
        const seg = new Uint8Array(1024 * 1024);
        for (let y = 100; y < 220; y++) {
            seg[y * 1024 + 120] = 255;
            seg[y * 1024 + 121] = 255;
        }
        const sup = createImageTextSegmentationSupport(seg, 512, 512);
        const query = sup.forBox({x0: 55, y0: 50, x1: 65, y1: 110}, {left: 47, top: 42, width: 26, height: 76})!;
        expect(query(60, 75)).toBe(true);
        expect(query(48, 75)).toBe(false);
        sup.dispose();
    });
});
