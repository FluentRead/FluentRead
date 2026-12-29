import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {describe, expect, it} from 'vitest';

interface ReferenceCtcResult {
    text: string;
    confidence: number;
    positions: number[];
}

async function loadReferenceCtcGreedyDecode(): Promise<
    (logits: Float32Array, seqLen: number, numClasses: number, dict: readonly string[], spaceRecovery?: boolean) => ReferenceCtcResult
> {
    const modUrl = pathToFileURL(resolve(__dirname, '../node_modules/ppu-paddle-ocr/core/recognition/ctc.js')).href;
    const mod = await import(/* @vite-ignore */ modUrl) as {
        ctcGreedyDecode: (
            logits: Float32Array,
            seqLen: number,
            numClasses: number,
            dict: readonly string[],
            spaceRecovery?: boolean,
        ) => ReferenceCtcResult;
    };
    return mod.ctcGreedyDecode;
}
import {
    computeSafeRecBatchSize,
    DEFAULT_REC_MAX_BATCH_SIZE,
    DEFAULT_REC_MAX_OUTPUT_BYTES,
    estimateRecognitionTimesteps,
    isOrtFlatBufferModel,
    OCR_MODEL_ROOT,
    resolveWebGpuSessionOptions,
    selectRecognitionModel,
    V5_EN_DICT_ASSET,
    V5_EN_INT8_REC_ASSET,
    V6_ONNX_DET_ASSET,
    V6_ONNX_REC_ASSET,
} from '../src/features/image-translation/ocr/modelRouter';
import {
    pruneEnhancedSpuriousSpaces,
    splitWideRecognitionLine,
    stitchSplitLineTexts,
    WIDE_LINE_MAX_SCALED_WIDTH,
} from '../src/features/image-translation/ocr/wideLineSplit';
import {
    alignCtcDictionary,
    decodeCompactCtcRow,
    decodeFusedCtcRow,
    FUSED_CTC_DEFAULT_SPACE_THRESHOLD,
} from '../src/features/image-translation/ocr/fusedCtcDecoder';

function makeSolidRgba(width: number, height: number, r = 255, g = 255, b = 255): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
    }
    return data;
}

function paintDarkRect(
    data: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    shade = 0,
): void {
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const offset = (y * width + x) * 4;
            data[offset] = shade;
            data[offset + 1] = shade;
            data[offset + 2] = shade;
        }
    }
}

function makeEn438Dict(): string[] {
    const dict = new Array<string>(438).fill('?');
    dict[0] = '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,!-:';
    for (let i = 0; i < chars.length; i++) dict[i + 1] = chars[i];
    dict[437] = '';
    return dict;
}

function makeCjk18710Dict(): string[] {
    const dict = new Array<string>(18_710).fill('字');
    dict[0] = '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,!-:';
    for (let i = 0; i < chars.length; i++) dict[i + 1] = chars[i];
    dict[68] = '中';
    dict[69] = '文';
    dict[70] = 'Ａ';
    dict[71] = '\u3000';
    dict[72] = ' ';
    dict[73] = '<unk>';
    dict[18_709] = '';
    return dict;
}

function setStepProb(
    logits: Float32Array,
    rowOffset: number,
    numClasses: number,
    t: number,
    entries: readonly [number, number][],
): void {
    const base = rowOffset + t * numClasses;
    for (const [cls, prob] of entries) logits[base + cls] = prob;
}

describe('ocr/modelRouter', () => {
    it('exports exact pinned HuggingFace commit URLs, byte counts, and SHA-256 digests', () => {
        expect(OCR_MODEL_ROOT).toBe(
            'https://huggingface.co/snowfluke/ppu-paddle-ocr-models/resolve/bf1d5edb0335d3262be7caf13f766ba274b4cadd/',
        );
        expect(V6_ONNX_DET_ASSET).toEqual({
            key: 'detection',
            path: 'detection/PP-OCRv6_small_det.onnx',
            url: `${OCR_MODEL_ROOT}detection/PP-OCRv6_small_det.onnx`,
            bytes: 9_880_512,
            sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
            format: 'onnx',
        });
        expect(V6_ONNX_REC_ASSET).toEqual({
            key: 'recognition',
            path: 'recognition/PP-OCRv6_small_rec.onnx',
            url: `${OCR_MODEL_ROOT}recognition/PP-OCRv6_small_rec.onnx`,
            bytes: 21_159_378,
            sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
            format: 'onnx',
            numClasses: 18_710,
            inputHeight: 48,
        });
        expect(V5_EN_INT8_REC_ASSET).toEqual({
            key: 'enRecognition',
            path: 'recognition/multi/en/v5/en_PP-OCRv5_mobile_rec_infer_int8.ort',
            url: `${OCR_MODEL_ROOT}recognition/multi/en/v5/en_PP-OCRv5_mobile_rec_infer_int8.ort`,
            bytes: 7_133_720,
            sha256: 'e4b45a3c7a841a80c244868bd87edf9ca661f383049c2f3cef379a715820d43f',
            format: 'ort',
            numClasses: 438,
            inputHeight: 48,
        });
        expect(V5_EN_DICT_ASSET).toEqual({
            key: 'enCharactersDictionary',
            path: 'recognition/multi/en/v5/ppocrv5_en_dict.txt',
            url: `${OCR_MODEL_ROOT}recognition/multi/en/v5/ppocrv5_en_dict.txt`,
            bytes: 1_417,
            sha256: 'c60d46e9e01d500ed6388fe8681051eac9cf6692e0d57238315be171927a0a1b',
            format: 'dict',
            numClasses: 438,
        });
    });

    it('routes pure EN/Latin to 438-class INT8 when cached and falls back cleanly to CJK v6 when absent', () => {
        expect(selectRecognitionModel({sourceLanguage: 'en', hasEnModelCached: true})).toEqual({
            id: 'en-v5-int8',
            model: V5_EN_INT8_REC_ASSET,
            dictionary: V5_EN_DICT_ASSET,
            numClasses: 438,
            usedFallback: false,
        });
        expect(selectRecognitionModel({sourceLanguage: 'en_US', hasEnModelCached: true}).id).toBe('en-v5-int8');
        expect(selectRecognitionModel({sourceLanguage: 'auto', hasEnModelCached: true, detectedLatinOnly: true}).id).toBe('en-v5-int8');
        expect(selectRecognitionModel({hasEnModelCached: true, detectedLatinOnly: true}).id).toBe('en-v5-int8');

        expect(selectRecognitionModel({sourceLanguage: 'en', hasEnModelCached: false})).toEqual({
            id: 'cjk-v6-onnx',
            model: V6_ONNX_REC_ASSET,
            numClasses: 18_710,
            usedFallback: true,
        });
        expect(selectRecognitionModel({sourceLanguage: 'auto', hasEnModelCached: false, detectedLatinOnly: true}).usedFallback).toBe(true);
        expect(selectRecognitionModel({sourceLanguage: 'auto', hasEnModelCached: true, detectedLatinOnly: false})).toEqual({
            id: 'cjk-v6-onnx',
            model: V6_ONNX_REC_ASSET,
            numClasses: 18_710,
            usedFallback: false,
        });
        expect(selectRecognitionModel({sourceLanguage: 'zh-Hans', hasEnModelCached: true, detectedLatinOnly: true}).id).toBe('cjk-v6-onnx');
        expect(selectRecognitionModel({sourceLanguage: 'ja', hasEnModelCached: true, detectedLatinOnly: true}).usedFallback).toBe(false);
    });

    it('detects ORT FlatBuffer models strictly by ORTM magic bytes at offset 4..7', () => {
        expect(isOrtFlatBufferModel(new ArrayBuffer(7))).toBe(false);
        const misaligned = new ArrayBuffer(12);
        new Uint8Array(misaligned).set([0x4f, 0x52, 0x54, 0x4d, 0x00, 0x00, 0x00, 0x00]);
        expect(isOrtFlatBufferModel(misaligned)).toBe(false);
        const onnx = new ArrayBuffer(12);
        new Uint8Array(onnx).set([0x08, 0x06, 0x12, 0x04, 0x70, 0x74, 0x6f, 0x72]);
        expect(isOrtFlatBufferModel(onnx)).toBe(false);
        const v6Ort = new ArrayBuffer(16);
        new Uint8Array(v6Ort).set([0x14, 0x00, 0x00, 0x00, 0x4f, 0x52, 0x54, 0x4d]);
        expect(isOrtFlatBufferModel(v6Ort)).toBe(true);
        const enOrt = new ArrayBuffer(16);
        new Uint8Array(enOrt).set([0x18, 0x00, 0x00, 0x00, 0x4f, 0x52, 0x54, 0x4d]);
        expect(isOrtFlatBufferModel(enOrt)).toBe(true);
    });

    it('bounds recognition batch size to 64 MiB output buffers (Pair 3 W=2176 CJK <= 3, EN 438-class = 16)', () => {
        expect(DEFAULT_REC_MAX_OUTPUT_BYTES).toBe(64 * 1024 * 1024);
        expect(DEFAULT_REC_MAX_BATCH_SIZE).toBe(16);
        const pair3Timesteps = estimateRecognitionTimesteps(2176);
        expect(pair3Timesteps).toBe(272);
        expect(estimateRecognitionTimesteps(320)).toBe(40);
        expect(estimateRecognitionTimesteps(960)).toBe(120);
        expect(estimateRecognitionTimesteps(Number.NaN)).toBe(1);

        const cjkBatch = computeSafeRecBatchSize({maxTimesteps: pair3Timesteps, vocabSize: 18_710});
        expect(cjkBatch).toBeLessThanOrEqual(3);
        expect(cjkBatch).toBe(3);
        expect(cjkBatch * pair3Timesteps * 18_710 * 4).toBeLessThanOrEqual(DEFAULT_REC_MAX_OUTPUT_BYTES);

        const enBatch = computeSafeRecBatchSize({maxTimesteps: pair3Timesteps, vocabSize: 438});
        expect(enBatch).toBe(16);

        expect(computeSafeRecBatchSize({maxTimesteps: 272, vocabSize: 18_710, maxOutputBytes: 1024})).toBe(1);
        expect(computeSafeRecBatchSize({maxTimesteps: 40, vocabSize: 438, maxBatchSize: 8})).toBe(8);
        expect(computeSafeRecBatchSize({maxTimesteps: 0, vocabSize: 438})).toBe(1);
        expect(computeSafeRecBatchSize({maxTimesteps: 40, vocabSize: -1})).toBe(1);
        expect(computeSafeRecBatchSize({maxTimesteps: 40, vocabSize: 438, maxOutputBytes: 0})).toBe(1);
    });

    it('resolves valid ORT WebGPU and WASM session options reflecting shader-f16 capability', () => {
        expect(resolveWebGpuSessionOptions({adapterSupportsF16: true})).toEqual({
            executionProviders: [
                {name: 'webgpu', preferredLayout: 'NCHW', validationMode: 'wgpuOnly'},
                'wasm',
            ],
            graphOptimizationLevel: 'all',
            enableMemPattern: false,
            preferredPrecision: 'fp16',
            extra: {session: {set_denormal_as_zero: '1', flush_to_zero: '1'}},
        });
        expect(resolveWebGpuSessionOptions({adapterSupportsF16: false}).preferredPrecision).toBe('fp32');
        expect(resolveWebGpuSessionOptions({adapterSupportsF16: true, webGpuAvailable: false})).toEqual({
            executionProviders: ['wasm'],
            graphOptimizationLevel: 'all',
            enableMemPattern: true,
            preferredPrecision: 'fp32',
            extra: {session: {set_denormal_as_zero: '1', flush_to_zero: '1'}},
        });
        expect(resolveWebGpuSessionOptions({adapterSupportsF16: true, webGpuAvailable: true, isOrtModel: true})).toEqual({
            executionProviders: ['wasm'],
            graphOptimizationLevel: 'all',
            enableMemPattern: true,
            preferredPrecision: 'fp32',
            extra: {session: {set_denormal_as_zero: '1', flush_to_zero: '1'}},
        });
    });
});

describe('ocr/wideLineSplit', () => {
    it('validates input buffer and returns fast single segment for normal-width lines', () => {
        const pixels = makeSolidRgba(400, 48);
        expect(() => splitWideRecognitionLine(pixels, 399, 48, {x: 0, y: 0, width: 100, height: 48})).toThrow();
        expect(splitWideRecognitionLine(pixels, 400, 48, {x: 400, y: 0, width: 20, height: 48})).toEqual([]);
        expect(splitWideRecognitionLine(pixels, 400, 48, {x: 10, y: 0, width: 300, height: 48})).toEqual([
            {x: 10, y: 0, width: 300, height: 48, overlapLeft: 0, overlapRight: 0},
        ]);
    });

    it('splits a 44x ultra-wide line (W=2112, H=48) at widest zero-ink word valleys keeping every segment <= 960px', () => {
        const width = 2112;
        const height = 48;
        const pixels = makeSolidRgba(width, height, 250, 250, 250);
        // 连续深色文字块，在 x=700..740 和 x=1420..1460 留出最宽零墨词间谷底
        paintDarkRect(pixels, width, 10, 12, 700, 36, 20);
        paintDarkRect(pixels, width, 740, 12, 1420, 36, 20);
        paintDarkRect(pixels, width, 1460, 12, 2100, 36, 20);
        // 增加两个较窄谷底确认切分器优先选择最宽谷底
        paintDarkRect(pixels, width, 620, 12, 628, 36, 250);
        paintDarkRect(pixels, width, 1320, 12, 1328, 36, 250);

        const segments = splitWideRecognitionLine(pixels, width, height, {x: 0, y: 0, width, height});
        expect(segments.length).toBeGreaterThanOrEqual(3);
        expect(segments[0].x).toBe(0);
        expect(segments[0].overlapLeft).toBe(0);
        expect(segments.at(-1)!.x + segments.at(-1)!.width).toBe(width);
        expect(segments.at(-1)!.overlapRight).toBe(0);
        for (const seg of segments) {
            expect(seg.width).toBeLessThanOrEqual(WIDE_LINE_MAX_SCALED_WIDTH);
            expect(estimateRecognitionTimesteps(seg.width)).toBeLessThanOrEqual(120);
        }
        // 第一刀应落在 [700, 740] 最宽谷底附近，第二刀落在 [1420, 1460] 附近
        expect(segments[0].x + segments[0].width).toBeGreaterThanOrEqual(720);
        expect(segments[0].x + segments[0].width).toBeLessThanOrEqual(745);
        expect(segments[1].x).toBeLessThanOrEqual(720);
        expect(segments[1].overlapLeft).toBeGreaterThan(0);
        expect(segments[1].overlapRight).toBeGreaterThan(0);
    });

    it('falls back to low-ink valleys when no zero-ink column exists and breaks ties by closeness to preferred cut', () => {
        const width = 1000;
        const height = 1;
        const pixels = makeSolidRgba(width, height, 255, 255, 255);
        // 整行填满深色墨迹 -> 无零墨列；用较小 maxScaledWidth 触发等宽谷底距离平局决策
        paintDarkRect(pixels, width, 0, 0, width, 1, 0);
        const segments = splitWideRecognitionLine(pixels, width, height, {x: 0, y: 0, width, height}, {
            targetHeight: 1,
            maxScaledWidth: 500,
        });
        expect(segments.length).toBeGreaterThanOrEqual(2);
        for (const seg of segments) expect(seg.width).toBeLessThanOrEqual(500);

        // 构造少数派边框色与三道等宽（10px）等浅墨（1px）谷底，验证非主导边框色忽略及更靠近 preferredCut 的平局选择
        const w2 = 1100;
        const h2 = 48;
        const p2 = makeSolidRgba(w2, h2, 255, 255, 255);
        paintDarkRect(p2, w2, 0, 0, 1, 1, 0);
        paintDarkRect(p2, w2, 0, 10, w2, 30, 10);
        paintDarkRect(p2, w2, 500, 11, 510, 30, 255);
        paintDarkRect(p2, w2, 680, 11, 690, 30, 255);
        paintDarkRect(p2, w2, 860, 11, 870, 30, 255);
        const tieSegments = splitWideRecognitionLine(p2, w2, h2, {x: 0, y: 0, width: w2, height: h2});
        expect(tieSegments.length).toBe(2);
        expect(tieSegments[0].width).toBeGreaterThan(680);
        expect(tieSegments[0].width).toBeLessThan(720);
    });

    it('stitches split line segments across whole-word, partial-word, and clean-valley seams', () => {
        expect(stitchSplitLineTexts(['', '   ', 'Nest Trading', 'Trading Limited'])).toBe('Nest Trading Limited');
        expect(stitchSplitLineTexts(['Nest Trading', 'Nest Trading'])).toBe('Nest Trading');
        expect(stitchSplitLineTexts(['Nest Tradi', 'rading Limited'])).toBe('Nest Trading Limited');
        expect(stitchSplitLineTexts(['Nest Trading', 'Limited'])).toBe('Nest Trading Limited');
        expect(stitchSplitLineTexts(['a b c', 'b c d e'])).toBe('a b c d e');
        expect(stitchSplitLineTexts(['hello wor', 'world today'])).toBe('hello world today');
    });

    it('prunes enhanced spurious spaces without breaking legitimate English phrases', () => {
        expect(pruneEnhancedSpuriousSpaces('')).toBe('');
        expect(pruneEnhancedSpuriousSpaces('NVIDIA')).toBe('NVIDIA');
        expect(pruneEnhancedSpuriousSpaces('N VIDIA')).toBe('NVIDIA');
        expect(pruneEnhancedSpuriousSpaces('in N VIDIA GPUs')).toBe('in NVIDIA GPUs');
        expect(pruneEnhancedSpuriousSpaces('T ERMS OF USE')).toBe('TERMS OF USE');
        expect(pruneEnhancedSpuriousSpaces('A 0178104K')).toBe('A0178104K');
        expect(pruneEnhancedSpuriousSpaces('ID: A 0178104K.')).toBe('ID: A0178104K.');
        expect(pruneEnhancedSpuriousSpaces('A0178104 K')).toBe('A0178104K');
        expect(pruneEnhancedSpuriousSpaces('T 204B')).toBe('T204B');

        // 不应破坏合法英文短语
        expect(pruneEnhancedSpuriousSpaces('AI Model')).toBe('AI Model');
        expect(pruneEnhancedSpuriousSpaces('I am')).toBe('I am');
        expect(pruneEnhancedSpuriousSpaces('I AM HERE')).toBe('I AM HERE');
        expect(pruneEnhancedSpuriousSpaces('A NEW DAY')).toBe('A NEW DAY');
        expect(pruneEnhancedSpuriousSpaces('A 2024 report')).toBe('A 2024 report');
        expect(pruneEnhancedSpuriousSpaces('Model 3')).toBe('Model 3');
        expect(pruneEnhancedSpuriousSpaces('Plan B')).toBe('Plan B');
    });
});

describe('ocr/fusedCtcDecoder', () => {
    it('aligns 438-class EN and 18,710-class CJK dictionaries identically to ppu-paddle-ocr', () => {
        const en = makeEn438Dict();
        expect(alignCtcDictionary(en, 438)).toBe(en);
        expect(alignCtcDictionary([...en, '', ''], 438)).toEqual(en);
        expect(alignCtcDictionary(['a', 'b'], 4)).toEqual(['', 'a', 'b', '']);
        expect(alignCtcDictionary(['', 'a', 'b', ''], 3)).toEqual(['', 'a', 'b']);
        expect(alignCtcDictionary(['', 'a', 'b'], 3)).toEqual(['', 'a', 'b']);
        expect(alignCtcDictionary(['', 'a', 'b'], 5)).toEqual(['', 'a', 'b']);

        const empty = decodeFusedCtcRow(new Float32Array(0), 0, 0, 438, en);
        expect(empty).toEqual({
            text: '',
            confidence: 0,
            positions: [],
            hasSpaceAmbiguity: false,
            gapPositions: [],
            trace: {indices: new Uint32Array(0), spaces: new Float32Array(0), validSteps: 0},
        });
    });

    it('matches ppu-paddle-ocr ctcGreedyDecode output on both 438-class EN and 18,710-class CJK dictionaries', async () => {
        const ctcGreedyDecode = await loadReferenceCtcGreedyDecode();
        const enDict = makeEn438Dict();
        const T = 10;
        const enLogits = new Float32Array(T * 438);
        // "H i <space> A" (H=8, i=35, space=437, A=1) with repeated frames and blanks
        setStepProb(enLogits, 0, 438, 0, [[8, 0.9]]);
        setStepProb(enLogits, 0, 438, 1, [[8, 0.85]]);
        setStepProb(enLogits, 0, 438, 2, [[0, 0.9]]);
        setStepProb(enLogits, 0, 438, 3, [[35, 0.95]]);
        setStepProb(enLogits, 0, 438, 4, [[437, 0.98]]);
        setStepProb(enLogits, 0, 438, 5, [[0, 0.9]]);
        setStepProb(enLogits, 0, 438, 6, [[1, 0.92]]);
        setStepProb(enLogits, 0, 438, 7, [[0, 0.8]]);
        setStepProb(enLogits, 0, 438, 8, [[0, 0.8]]);
        setStepProb(enLogits, 0, 438, 9, [[0, 0.8]]);

        const refEn = ctcGreedyDecode(enLogits, T, 438, enDict, true);
        const fusedEn = decodeFusedCtcRow(enLogits, 0, T, 438, enDict, {spaceRecovery: true});
        expect(fusedEn.text).toBe(refEn.text);
        expect(fusedEn.text).toBe('Hi A');
        expect(fusedEn.confidence).toBeCloseTo(refEn.confidence, 6);
        expect(fusedEn.positions).toEqual(refEn.positions);
        // 强显式空格类且字母间无候选空格概率 -> hasSpaceAmbiguity 为 false，无需触发重型像素观察器
        expect(fusedEn.hasSpaceAmbiguity).toBe(false);
        expect(fusedEn.gapPositions).toEqual([]);
        expect(fusedEn.trace.validSteps).toBe(T);
        expect(fusedEn.trace.indices[4]).toBe(437);
        expect(fusedEn.trace.spaces[4]).toBeCloseTo(0.98, 6);

        // 18,710 类 CJK 字典 + 第二行偏移 + 全角/半角规范化
        const cjkDict = makeCjk18710Dict();
        const C = 18_710;
        const batchT = 6;
        const rowOffset = batchT * C;
        const cjkLogits = new Float32Array(2 * batchT * C);
        // 行 1: "中文" (68, 69)
        setStepProb(cjkLogits, rowOffset, C, 0, [[68, 0.9]]);
        setStepProb(cjkLogits, rowOffset, C, 2, [[69, 0.8]]);
        setStepProb(cjkLogits, rowOffset, C, 3, [[70, 0.7]]);
        const refCjk = ctcGreedyDecode(cjkLogits.subarray(rowOffset), batchT, C, cjkDict, true);
        const fusedCjk = decodeFusedCtcRow(cjkLogits, rowOffset, batchT, C, cjkDict, {spaceRecovery: true});
        expect(fusedCjk.text).toBe(refCjk.text);
        expect(fusedCjk.text).toBe('中文Ａ');
        expect(fusedCjk.confidence).toBeCloseTo(refCjk.confidence, 6);
        expect(fusedCjk.hasSpaceAmbiguity).toBe(false);

        // 无 CJK 时全角 'Ａ' (65313) -> 'A'；含 U+3000 (\u3000) 时与 ppu-paddle-ocr 保持一致不转换
        const fwLogits = new Float32Array(4 * C);
        setStepProb(fwLogits, 0, C, 0, [[70, 0.9]]);
        setStepProb(fwLogits, 0, C, 1, [[18_709, 0.9]]);
        setStepProb(fwLogits, 0, C, 2, [[70, 0.9]]);
        const refFw = ctcGreedyDecode(fwLogits, 4, C, cjkDict, false);
        const fusedFw = decodeFusedCtcRow(fwLogits, 0, 4, C, cjkDict);
        expect(fusedFw.text).toBe(refFw.text);
        expect(fusedFw.text).toBe('A A');

        const ideographicLogits = new Float32Array(4 * C);
        setStepProb(ideographicLogits, 0, C, 0, [[70, 0.9]]);
        setStepProb(ideographicLogits, 0, C, 1, [[71, 0.9]]);
        setStepProb(ideographicLogits, 0, C, 2, [[70, 0.9]]);
        const refIdeo = ctcGreedyDecode(ideographicLogits, 4, C, cjkDict, false);
        const fusedIdeo = decodeFusedCtcRow(ideographicLogits, 0, 4, C, cjkDict);
        expect(fusedIdeo.text).toBe(refIdeo.text);
        expect(fusedIdeo.text).toBe('Ａ\u3000Ａ');
    });

    it('flags hasSpaceAmbiguity for borderline missing-space blank runs and heuristic injected gaps', async () => {
        const ctcGreedyDecode = await loadReferenceCtcGreedyDecode();
        const dict = makeEn438Dict();
        const C = 438;
        // 场景 1: "Hi" 间有 blank 帧且 space prob=0.05 > 0.001（未触发 argmax 空格）
        const missingSpace = new Float32Array(5 * C);
        setStepProb(missingSpace, 0, C, 0, [[8, 0.9]]); // H
        setStepProb(missingSpace, 0, C, 1, [[0, 0.8], [437, 0.05]]); // blank with weak space prob
        setStepProb(missingSpace, 0, C, 2, [[35, 0.9]]); // i
        const decodedMissing = decodeFusedCtcRow(missingSpace, 0, 5, C, dict, {
            spaceRecovery: false,
            ambiguitySpaceFloor: FUSED_CTC_DEFAULT_SPACE_THRESHOLD,
        });
        expect(decodedMissing.text).toBe('Hi');
        expect(decodedMissing.hasSpaceAmbiguity).toBe(true);
        expect(decodedMissing.gapPositions).toHaveLength(1);
        expect(decodedMissing.gapPositions[0].afterCharIndex).toBe(1);
        expect(decodedMissing.gapPositions[0].injectedGap).toBe(false);
        expect(decodedMissing.gapPositions[0].maxSpaceProb).toBeCloseTo(0.05, 5);

        // 场景 2: "aa1" 大间距触发 injectGapSpaces（同类别与跨类别阈值均覆盖）
        const gapLogits = new Float32Array(12 * C);
        setStepProb(gapLogits, 0, C, 0, [[27, 0.9]]); // a
        setStepProb(gapLogits, 0, C, 1, [[28, 0.9]]); // b
        setStepProb(gapLogits, 0, C, 2, [[29, 0.9]]); // c
        // 大跨度间隔 t=3..8 留白（含一帧低空格分数 0.02），t=9 为 d，t=10 为 1（跨类别）
        setStepProb(gapLogits, 0, C, 5, [[0, 0.9], [437, 0.02]]);
        setStepProb(gapLogits, 0, C, 8, [[30, 0.9]]); // d
        setStepProb(gapLogits, 0, C, 11, [[54, 0.9]]); // 1
        const refGap = ctcGreedyDecode(gapLogits, 12, C, dict, true);
        const fusedGap = decodeFusedCtcRow(gapLogits, 0, 12, C, dict, {spaceRecovery: true});
        expect(fusedGap.text).toBe(refGap.text);
        expect(fusedGap.text).toContain(' ');
        expect(fusedGap.hasSpaceAmbiguity).toBe(true);
        expect(fusedGap.gapPositions.some(g => g.injectedGap)).toBe(true);

        // 场景 3: 连续 spaceRecovery 同帧双发（t=0..2）导致相邻位置差 [0,1/3,0,1/3,0] 中位数为 0，不注入空格
        const zeroMedianLogits = new Float32Array(3 * C);
        setStepProb(zeroMedianLogits, 0, C, 0, [[1, 0.9], [437, 0.05]]);
        setStepProb(zeroMedianLogits, 0, C, 1, [[2, 0.9], [437, 0.05]]);
        setStepProb(zeroMedianLogits, 0, C, 2, [[3, 0.9], [437, 0.05]]);
        const decodedZeroMedian = decodeFusedCtcRow(zeroMedianLogits, 0, 3, C, dict, {spaceRecovery: true});
        expect(decodedZeroMedian.text).toBe(' A B C');
        expect(decodedZeroMedian.hasSpaceAmbiguity).toBe(false);
    });

    it('handles spaceRecovery, duplicate-space collapse, <unk>, short dict, symbol gap class, and non-finite logits', () => {
        const cjkDict = makeCjk18710Dict();
        const C = 18_710;
        const logits = new Float32Array(6 * C);
        // t=0: A, t=1: B with spaceRecovery prob=0.05 -> emits recovery space between A and B
        setStepProb(logits, 0, C, 0, [[1, 0.9]]);
        setStepProb(logits, 0, C, 1, [[2, 0.9], [18_709, 0.05]]);
        // t=2: literal space (72), t=3: space class (18709) -> double space collapsed
        setStepProb(logits, 0, C, 2, [[72, 0.9]]);
        setStepProb(logits, 0, C, 3, [[18_709, 0.9]]);
        // t=4: punctuation '.' (class 63) then blank
        setStepProb(logits, 0, C, 4, [[63, 0.9]]);
        const decoded = decodeFusedCtcRow(logits, 0, 6, C, cjkDict, {spaceRecovery: true});
        expect(decoded.text).toBe('A B .');

        // 字典长度大于 numClasses（hasSpaceSlot=false）+ <unk> 末项 + 非有限值置 validSteps=0
        const shortDict = ['', 'A', '<unk>'];
        const shortLogits = new Float32Array(3 * 2);
        shortLogits[1] = 0.9; // A
        shortLogits[2] = Number.NaN;
        const bad = decodeFusedCtcRow(shortLogits, 0, 3, 2, shortDict);
        expect(bad.text).toBe('A');
        expect(bad.trace.validSteps).toBe(0);

        // <unk> 位于 lastDictIndex 时不输出空格
        const unkDict = ['', 'A', '<unk>'];
        const unkLogits = new Float32Array(3 * 3);
        setStepProb(unkLogits, 0, 3, 0, [[1, 0.9]]);
        setStepProb(unkLogits, 0, 3, 1, [[2, 0.9]]);
        setStepProb(unkLogits, 0, 3, 2, [[1, 0.9]]);
        const unkDecoded = decodeFusedCtcRow(unkLogits, 0, 3, 3, unkDict);
        expect(unkDecoded.text).toBe('AA');
        expect(unkDecoded.trace.validSteps).toBe(3);

        // numClasses > alignedDict.length 时忽略越界类
        const oobLogits = new Float32Array(2 * 5);
        setStepProb(oobLogits, 0, 5, 0, [[4, 0.9]]);
        const oobDecoded = decodeFusedCtcRow(oobLogits, 0, 2, 5, ['', 'A', 'B']);
        expect(oobDecoded.text).toBe('');
        expect(oobDecoded.confidence).toBe(0);

        // 跨符号类触发 charClass === 2 分支
        const symLogits = new Float32Array(10 * 438);
        const en = makeEn438Dict();
        setStepProb(symLogits, 0, 438, 0, [[63, 0.9]]); // '.'
        setStepProb(symLogits, 0, 438, 1, [[63, 0.9]]);
        setStepProb(symLogits, 0, 438, 2, [[1, 0.9]]);
        setStepProb(symLogits, 0, 438, 3, [[2, 0.9]]);
        setStepProb(symLogits, 0, 438, 9, [[63, 0.9]]); // '.' after large gap
        const symDecoded = decodeFusedCtcRow(symLogits, 0, 10, 438, en);
        expect(symDecoded.text).toBe('.AB .');
        expect(symDecoded.hasSpaceAmbiguity).toBe(true);
    });

    it('decodeCompactCtcRow matches decodeFusedCtcRow including space recovery, fullwidth, empty, and non-finite guards', () => {
        const dict = ['', 'A', 'B', 'C', '！', ' '];
        const C = dict.length;
        const T = 10;
        const logits = new Float32Array(T * C);
        const argmax = new BigInt64Array(T);
        const maxProb = new Float32Array(T);
        const spaceProb = new Float32Array(T);
        const pattern: Array<[number, number, number]> = [
            [1, 0.9, 0.01], [0, 0.8, 0.2], [2, 0.95, 0.01], [2, 0.92, 0.01],
            [0, 0.9, 0.0], [0, 0.9, 0.0], [0, 0.9, 0.0], [3, 0.93, 0.01],
            [5, 0.88, 0.88], [4, 0.91, 0.01],
        ];
        pattern.forEach(([idx, prob, sp], t) => {
            logits[t * C + idx] = prob;
            logits[t * C + (C - 1)] = sp;
            argmax[t] = BigInt(idx);
            maxProb[t] = prob;
            spaceProb[t] = sp;
        });
        expect(decodeCompactCtcRow(argmax, maxProb, spaceProb, 0, T, C, dict, {spaceRecovery: true}))
            .toEqual(decodeFusedCtcRow(logits, 0, T, C, dict, {spaceRecovery: true}));
        expect(decodeCompactCtcRow([], new Float32Array(0), new Float32Array(0), 0, 0, C, dict).text).toBe('');
        expect(decodeCompactCtcRow([1], new Float32Array([Number.NaN]), new Float32Array([0]), 0, 1, C, dict).trace.validSteps).toBe(0);

        // Cover gap injection, duplicate-space collapse, space-range ambiguity, <unk>, and out-of-bounds class
        const gapDict = ['', 'A', 'B', '.', ' '];
        const gC = gapDict.length;
        const gT = 16;
        const gArgmax = [1, 0, 2, 0, 0, 0, 0, 0, 0, 1, 4, 0, 4, 3, 1, 0];
        const gMax = new Float32Array(gT).fill(0.9);
        const gSp = new Float32Array(gT);
        gSp[1] = 0.25; // ambiguity between A and B
        const gOut = decodeCompactCtcRow(gArgmax, gMax, gSp, 0, gT, gC, gapDict, {spaceRecovery: true});
        expect(gOut.text).toBe('AB A .A');
        expect(gOut.hasSpaceAmbiguity).toBe(true);
        expect(gOut.gapPositions.some(g => g.injectedGap)).toBe(true);
        expect(gOut.gapPositions.some(g => !g.injectedGap)).toBe(true);
        expect(decodeCompactCtcRow([99], new Float32Array([0.9]), new Float32Array([0]), 0, 1, gC, ['', 'A']).text).toBe('');
        expect(decodeCompactCtcRow([1, 2, 1, 0, 0, 0, 0, 0, 0, 3], new Float32Array(10).fill(0.9), new Float32Array(10), 0, 10, gC, gapDict, {spaceRecovery: true}).text).toBe('ABA .');
        expect(decodeCompactCtcRow([1, 2, 1], new Float32Array([0.9, 0.9, 0.9]), new Float32Array(3), 0, 3, 3, ['', 'A', '<unk>']).text).toBe('AA');
        // CJK text skips fullwidth ASCII folding
        expect(decodeCompactCtcRow([1, 2], new Float32Array([0.9, 0.9]), new Float32Array(2), 0, 2, 4, ['', '漢', '！', ' ']).text).toBe('漢！');
    });
});
