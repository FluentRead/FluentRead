/**
 * @file src/features/image-translation/ocr/modelRouter.ts
 * 文件职责：维护已校验的 PP-OCRv6 小型 `.onnx` 主模型与 PP-OCRv5 英文 INT8（438 类）可选识别 `.ort` 模型的固定清单，并提供纯函数式模型路由、安全批大小计算与 WebGPU 会话选项解析。
 * 主要内容：固定 HuggingFace 提交哈希与字节数、SHA-256 摘要，定义检测与双识别模型资产描述符；实现 `selectRecognitionModel` 在纯英文或自动检测纯拉丁文本且已缓存英文模型时切换至 438 类 INT8 识别模型并在缺失时回退至 18,710 类 CJK+Latin 模型；实现 `computeSafeRecBatchSize` 与 `estimateRecognitionTimesteps` 按 64 MiB 输出预算约束动态批次防 WebGPU 缓冲溢出；实现 `resolveWebGpuSessionOptions` 生成合法 ONNX Runtime Web 会话配置并在 `.ort` FlatBuffer 模型上强制走 WASM EP 以避免 WebGPU 崩溃。
 * 模块边界：纯配置与计算模块，不发起网络下载、不访问 CacheStorage 或 DOM、不导入 ONNX Runtime 或 `services/` 模块；所有资产哈希均来自固定上游提交实测结果，缓存读取与会话生命周期由上层运行时负责。
 */

export const OCR_MODEL_ROOT = 'https://huggingface.co/snowfluke/ppu-paddle-ocr-models/resolve/bf1d5edb0335d3262be7caf13f766ba274b4cadd/';
export const DEFAULT_REC_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_REC_MAX_BATCH_SIZE = 16;
export const DEFAULT_REC_INPUT_HEIGHT = 48;
const FLOAT32_BYTES = 4;

export interface OcrVerifiedAsset {
    readonly key: string;
    readonly path: string;
    readonly url: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly format: 'onnx' | 'ort' | 'dict';
}

export interface OcrRecognitionModelAsset extends OcrVerifiedAsset {
    readonly format: 'onnx' | 'ort';
    readonly numClasses: number;
    readonly inputHeight: 48;
}

export interface OcrDictionaryAsset extends OcrVerifiedAsset {
    readonly format: 'dict';
    readonly numClasses: number;
}

/** 固定上游提交校验后的 PP-OCRv6 小型检测 `.onnx` 模型（兼容 WebGPU EP 与 WASM）。 */
export const V6_ONNX_DET_ASSET: OcrVerifiedAsset = Object.freeze({
    key: 'detection',
    path: 'detection/PP-OCRv6_small_det.onnx',
    url: `${OCR_MODEL_ROOT}detection/PP-OCRv6_small_det.onnx`,
    bytes: 9_880_512,
    sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
    format: 'onnx',
});

/** 固定上游提交校验后的 PP-OCRv6 小型多语（CJK+Latin，18,710 类）识别 `.onnx` 模型（兼容 WebGPU EP 与 WASM）。 */
export const V6_ONNX_REC_ASSET: OcrRecognitionModelAsset = Object.freeze({
    key: 'recognition',
    path: 'recognition/PP-OCRv6_small_rec.onnx',
    url: `${OCR_MODEL_ROOT}recognition/PP-OCRv6_small_rec.onnx`,
    bytes: 21_159_378,
    sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
    format: 'onnx',
    numClasses: 18_710,
    inputHeight: 48,
});

/** 固定上游提交校验后的 PP-OCRv5 英文 INT8（438 类）识别 `.ort` 模型，输出规模约为 CJK 模型的 1/42.7。 */
export const V5_EN_INT8_REC_ASSET: OcrRecognitionModelAsset = Object.freeze({
    key: 'enRecognition',
    path: 'recognition/multi/en/v5/en_PP-OCRv5_mobile_rec_infer_int8.ort',
    url: `${OCR_MODEL_ROOT}recognition/multi/en/v5/en_PP-OCRv5_mobile_rec_infer_int8.ort`,
    bytes: 7_133_720,
    sha256: 'e4b45a3c7a841a80c244868bd87edf9ca661f383049c2f3cef379a715820d43f',
    format: 'ort',
    numClasses: 438,
    inputHeight: 48,
});

/** 与 438 类英文 INT8 模型配套的字典（按 `\r?\n` 分割共 438 行，首尾为空串无字面空格行）。 */
export const V5_EN_DICT_ASSET: OcrDictionaryAsset = Object.freeze({
    key: 'enCharactersDictionary',
    path: 'recognition/multi/en/v5/ppocrv5_en_dict.txt',
    url: `${OCR_MODEL_ROOT}recognition/multi/en/v5/ppocrv5_en_dict.txt`,
    bytes: 1_417,
    sha256: 'c60d46e9e01d500ed6388fe8681051eac9cf6692e0d57238315be171927a0a1b',
    format: 'dict',
    numClasses: 438,
});

export interface RecognitionModelSelectionInput {
    readonly sourceLanguage?: string;
    readonly hasEnModelCached: boolean;
    readonly detectedLatinOnly?: boolean;
}

export interface SelectedRecognitionModel {
    readonly id: 'en-v5-int8' | 'cjk-v6-onnx';
    readonly model: OcrRecognitionModelAsset;
    readonly dictionary?: OcrDictionaryAsset;
    readonly numClasses: number;
    readonly usedFallback: boolean;
}

/** 仅显式英文或自动检测纯拉丁文本时选用 438 类英文 INT8；未缓存时无缝回退至 CJK+Latin v6。 */
export function selectRecognitionModel(input: RecognitionModelSelectionInput): SelectedRecognitionModel {
    const primary = (input.sourceLanguage ?? '').trim().replace(/_/gu, '-').toLowerCase().split('-')[0];
    const wantsEn = primary === 'en' || ((primary === '' || primary === 'auto') && input.detectedLatinOnly === true);
    if (wantsEn && input.hasEnModelCached) {
        return {
            id: 'en-v5-int8',
            model: V5_EN_INT8_REC_ASSET,
            dictionary: V5_EN_DICT_ASSET,
            numClasses: V5_EN_INT8_REC_ASSET.numClasses,
            usedFallback: false,
        };
    }
    return {
        id: 'cjk-v6-onnx',
        model: V6_ONNX_REC_ASSET,
        numClasses: V6_ONNX_REC_ASSET.numClasses,
        usedFallback: wantsEn,
    };
}

/** 检测二进制缓冲是否为 ONNX Runtime `.ort` FlatBuffer 模型（偏移 4..7 为 `ORTM`）。 */
export function isOrtFlatBufferModel(buffer: ArrayBuffer): boolean {
    const view = new Uint8Array(buffer);
    if (view.byteLength < 8) return false;
    return view[4] === 0x4f && view[5] === 0x52 && view[6] === 0x54 && view[7] === 0x4d;
}

/** 按 H=48 SVTR 下采样步长 8 估算输入宽度对应的 CTC 时间步数。 */
export function estimateRecognitionTimesteps(width: number): number {
    const safeWidth = Number.isFinite(width) ? Math.max(8, Math.ceil(width)) : 8;
    return Math.max(1, Math.floor((safeWidth + 3) / 8));
}

export interface SafeRecBatchSizeInput {
    readonly maxTimesteps: number;
    readonly vocabSize: number;
    readonly maxOutputBytes?: number;
    readonly maxBatchSize?: number;
}

/** 按 Float32 输出张量 `[B, T, vocab]` 字节预算计算安全批大小，避免超宽 CJK 行撑爆 WebGPU 缓冲区。 */
export function computeSafeRecBatchSize(input: SafeRecBatchSizeInput): number {
    const cap = Number.isFinite(input.maxBatchSize) && (input.maxBatchSize as number) >= 1
        ? Math.floor(input.maxBatchSize as number)
        : DEFAULT_REC_MAX_BATCH_SIZE;
    const budget = input.maxOutputBytes ?? DEFAULT_REC_MAX_OUTPUT_BYTES;
    if (!Number.isFinite(input.maxTimesteps) || input.maxTimesteps <= 0
        || !Number.isFinite(input.vocabSize) || input.vocabSize <= 0
        || !Number.isFinite(budget) || budget <= 0) {
        return 1;
    }
    const bytesPerRow = Math.ceil(input.maxTimesteps) * Math.ceil(input.vocabSize) * FLOAT32_BYTES;
    return Math.max(1, Math.min(cap, Math.floor(budget / bytesPerRow)));
}

export interface WebGpuProviderOption {
    readonly name: 'webgpu';
    readonly preferredLayout: 'NCHW';
    readonly validationMode: 'wgpuOnly';
}

export interface WebGpuSessionOptionsInput {
    readonly adapterSupportsF16: boolean;
    readonly webGpuAvailable?: boolean;
    readonly isOrtModel?: boolean;
}

export interface ResolvedWebGpuSessionOptions {
    readonly executionProviders: readonly (WebGpuProviderOption | 'wasm')[];
    readonly graphOptimizationLevel: 'all';
    readonly enableMemPattern: boolean;
    readonly preferredPrecision: 'fp16' | 'fp32';
    readonly extra: {
        readonly session: {
            readonly set_denormal_as_zero: '1';
            readonly flush_to_zero: '1';
        };
    };
}

/** 解析符合 ONNX Runtime Web 契约的会话选项，`.ort` FlatBuffer 模型强制走 WASM EP 以避免 WebGPU 崩溃。 */
export function resolveWebGpuSessionOptions(input: WebGpuSessionOptionsInput): ResolvedWebGpuSessionOptions {
    const useWebGpu = (input.webGpuAvailable ?? true) && input.isOrtModel !== true;
    const extra = {session: {set_denormal_as_zero: '1' as const, flush_to_zero: '1' as const}};
    if (!useWebGpu) {
        return {
            executionProviders: ['wasm'],
            graphOptimizationLevel: 'all',
            enableMemPattern: true,
            preferredPrecision: 'fp32',
            extra,
        };
    }
    return {
        executionProviders: [
            {name: 'webgpu', preferredLayout: 'NCHW', validationMode: 'wgpuOnly'},
            'wasm',
        ],
        graphOptimizationLevel: 'all',
        enableMemPattern: false,
        preferredPrecision: input.adapterSupportsF16 ? 'fp16' : 'fp32',
        extra,
    };
}
