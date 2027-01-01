/**
 * @file src/features/image-translation/ocr/mangaOcr.ts
 * 文件职责：在扩展独立 Worker 中按需运行 PaddleOCR 漫画识别，并隔离排队、取消、失败和空闲释放。
 * 主要内容：延迟导入浏览器 OCR 和本地 ONNX WASM，用频繁读取的画布完成 OCR 预处理，透明像素仅在识别画布上按前景亮度合成对比底色，读取已校验模型并融合 ONNX 执行图，硬件可用时加速识别，GPU 故障有界切换 CPU；已解码原图直接生成位图并转移至 Worker（SVG 先按自然尺寸栅格化到画布再建位图），取消或失败释放自有画布与位图且保留借用原图；大图以有重叠的原像素瓦片识别并按物理行去重，整页原文与放大的独立气泡共同参与可靠性回退，检测框精修/过滤/复识/注音救援/旋转标签/词界证明均委托 mangaOcrDetection，空闲三分钟释放会话，统一清理 OCR 与修补会话。
 * 识别颜色：仅装饰原生识别缩放副本的一次既有读回，在完整不透明端点边缘和原页像素预算内补足红通道缺失对比；复用原会话，不改裁切、原图或检测输入，推理收尾恢复上下文，页级 finally 清理取消信号。
 * 模型形状：资源层仅在原文件完整校验与入库后生成固定识别图的内存副本，CPU 重载同样处理；本入口固定识别高度48，并在每次原生调用前核对正 batch、三通道和至少八像素宽度，不把未证明输入交给优化图。
 * 段落间距：普通图片与漫画均在全部物理框映回后借用仍存活的既有识别像素，生成有界局部静区关系；不新增画布读回、整图副本或推理。漫画只请求轻量段落侧车，不开启普通图片检测帧；关系随同一结果对象图传输，漫画收集器只采用仍为单原框的整页物理行，不授予擦除权限。
 * 气泡补绘：仅漫画结果将收集阶段记录的局部气泡提示绑定到当前原图与尺寸，不向公开行属性附加坐标，也不增加 Worker 消息或模型调用；提示只供后续纯白空处复核。
 * 模块边界：不访问宿主 DOM、不翻译文本、不处理译图；统一承担漫画、普通图片、圈选区域及扫描文档的本地 PaddleOCR ONNX 识别。
 */
import {localCooperativePacerOptions, localHighThroughputWasmThreads, paceLocalInference} from '@/src/shared/onnx/resources';
import {localModelIdleMs} from '@/src/shared/onnx/modelResidency';
import {assertLocalOcrLanguageSupported} from '../ocrLanguages';
import type {DocumentOcrLayout} from './documentOcrPostProcess';
import {mangaInferenceClient, mangaExtensionUrl, type MangaInferenceProgress} from '../runtime/offscreen/mangaInferenceClient';
import {probeWebGpuAdapter} from '@/src/shared/onnx/webgpu';
import {protectMangaSession} from '../runtime/offscreen/mangaSessionFallback';
import {assertOnnxWasmRuntimeSupported, configureOnnxWasmBackend, resolveOnnxWasmAssetPaths} from '@/src/shared/onnx/wasmBinary';
import {assertMangaOcrActive, loadMangaOcrAssets, loadMangaOcrAssetsForLanguage, loadOptionalEnInt8Assets, removeMangaOcrAssets, withMangaModelAdmission} from '../runtime/offscreen/mangaOcrAssets';
import type {MangaOcrItem, MangaRegion} from '../core/mangaRegions';
import {findMangaBubbleLayout, assignMangaLayoutBubbles, collectMangaRegions, type MangaOcrPage} from './mangaBubbles';
import {getOcrAlphaProfile} from './ocrPixels';
import {collectMangaOcrTileNumericEvidence, mergeMangaOcrTiles, planMangaOcrTiles, SINGLE_TILE_MAX_SIDE, type MangaOcrTileResult} from './mangaOcrTiles';
import {withMangaOcrColorRead} from './mangaOcrColor';
import {buildDirectDetectionTensor, buildDirectRecognitionBatches, createMangaRecognitionInput, expandWideRecognitionBoxes, extractResizedDirectCropRgba} from './mangaRecognitionInput';
import {createMangaRecognitionWhitespace} from './mangaRecognitionWhitespace';
import {assertMangaRecognitionInput, MANGA_REC_ARGMAX_OUTPUT, MANGA_REC_MAXPROB_OUTPUT, MANGA_REC_SPACEPROB_OUTPUT} from './mangaRecognitionShapes';
import {bindImageParagraphGapEvidence, produceImageParagraphGapProofs} from '../layout/imageParagraphGapEvidence';
import {bindMangaBubblePlacements} from './mangaBubblePlacement';
import {createMangaDetectionCore} from './mangaDetectionCore';
import {isMangaRotatedLabelParent} from './mangaRotatedLabel';
import type {HorizontalSplitPixels} from './mangaDetectionHorizontalSplit';
import {computeSafeRecBatchSize, estimateRecognitionTimesteps, isOrtFlatBufferModel, resolveWebGpuSessionOptions, selectRecognitionModel, V6_ONNX_REC_ASSET} from './modelRouter';
import {alignCtcDictionary, decodeCompactCtcRow, decodeFusedCtcRow} from './fusedCtcDecoder';
import {pruneEnhancedSpuriousSpaces, stitchSplitLineTexts} from './wideLineSplit';
import {
    compositeOcrAlphaBackground,
    createMangaPageBudget,
    createOcrCanvas,
    extractDbnetRegionsFromProbabilityMap,
    filterImageOcrResults,
    getOcr2dContext,
    isLowContrastOcrWatermark,
    padMangaOcrDetectionBox,
    planMangaRubyRescueCrops,
    proveMangaWordBoundaryPairs,
    readOcrSourceRegion,
    refineDetectedRegions,
    runBubbleReOcrPass,
    runDetectionFrameRecovery,
    runMangaRetryAndDeskewPass,
    runRotatedLabelRecovery,
    runRubyRescuePass,
    sanitizeImageOcrItem,
    shouldRescanTallMangaLatin,
    shouldRotateMangaOcrRetry,
    shouldSkipMangaBubbleReOcr,
    type MangaOriginalSource,
} from './mangaOcrDetection';

export {
    padMangaOcrDetectionBox,
    shouldSkipMangaBubbleReOcr,
    isLowContrastOcrWatermark,
    sanitizeImageOcrItem,
    shouldRotateMangaOcrRetry,
    shouldRescanTallMangaLatin,
    planMangaRubyRescueCrops,
};

interface MangaOcrPort {
    recognize(image: string, options: {
        flatten: true;
        noCache: true;
        strategy: 'per-box';
        signal?: AbortSignal;
        decodedImage?: HTMLImageElement;
        bitmap?: ImageBitmap;
        progress?: MangaInferenceProgress;
        profile?: 'manga' | 'image';
        sourceLanguage?: string;
        mangaParagraphGapEvidence?: true;
    }): Promise<MangaOcrPage>;
    destroy(): Promise<void>;
}
type Progress = MangaInferenceProgress;

/** 单队列持有模型会话，取消排队请求不能终止其他页正在使用的模型。 */
export function createMangaOcrRuntime(create: (signal?: AbortSignal, progress?: Progress, sourceLanguage?: string) => Promise<MangaOcrPort>) {
    let service: MangaOcrPort | undefined;
    let tail: Promise<void> = Promise.resolve();
    let idle: ReturnType<typeof setTimeout> | undefined;
    function clearIdle() { clearTimeout(idle); idle = undefined; }
    async function release() {
        clearIdle();
        const current = service;
        service = undefined;
        await current?.destroy();
    }
    function queue<T>(operation: () => Promise<T>): Promise<T> {
        const result = tail.then(operation);
        tail = result.then(() => undefined, () => undefined);
        return result;
    }
    return {
        recognize(image: string, language: string, width: number, height: number, signal?: AbortSignal, progress?: Progress, decodedImage?: HTMLImageElement, profile: 'manga' | 'image' | 'document' = 'manga', options?: {skipImageEvidence?: boolean; documentLayout?: DocumentOcrLayout}): Promise<MangaRegion[]> {
            const result = withMangaModelAdmission(() => queue(async () => {
                assertMangaOcrActive(signal);
                assertLocalOcrLanguageSupported(language);
                clearIdle();
                try {
                    return await (async () => {
                        if (!service) {
                            progress?.('preparing', 0);
                            service = await create(signal, progress, language);
                        }
                        assertMangaOcrActive(signal);
                        progress?.('recognizing');
                        const workerProfile: 'manga' | 'image' = profile === 'manga' ? 'manga' : 'image';
                        const includeImageEvidence = profile === 'image' && options?.skipImageEvidence !== true;
                        const response = await service.recognize(image, {
                            flatten: true, noCache: true, strategy: 'per-box', signal, decodedImage, progress,
                            profile: workerProfile, sourceLanguage: language,
                            ...(profile === 'manga' ? {mangaParagraphGapEvidence: true as const} : {}),
                        });
                        assertMangaOcrActive(signal);
                        const regions = collectMangaRegions(response, language, width, height, profile, profile === 'manga' ? image : undefined, options?.documentLayout);
                        if (typeof response.isOpaque === 'boolean') {
                            Object.defineProperty(regions, 'isOpaque', {value: response.isOpaque, configurable: true});
                        }
                        let confidenceSum = 0;
                        let confidenceCount = 0;
                        const collectConfidence = (items: readonly MangaOcrItem[]) => {
                            for (const item of items) {
                                const c = item.confidence;
                                if (Number.isFinite(c) && c >= 0 && c <= 1) {
                                    confidenceSum += c;
                                    confidenceCount++;
                                }
                            }
                        };
                        collectConfidence(response.results);
                        if (response.bubbles) {
                            for (const bubble of response.bubbles) collectConfidence(bubble.results);
                        }
                        if (confidenceCount > 0) {
                            Object.defineProperty(regions, 'ocrConfidence', {value: confidenceSum / confidenceCount, configurable: true});
                        }
                        if (profile === 'manga') bindMangaBubblePlacements(regions, image, width, height);
                        if (includeImageEvidence) bindImageParagraphGapEvidence(regions, image, width, height);
                        return regions;
                    })().catch(async error => {
                        // 滚动取消只丢弃本页结果；端口仍可复用，由 Worker owner 看守原生推理收尾。
                        if (signal?.aborted && (error as Error | undefined)?.name === 'AbortError') throw error;
                        const current = service;
                        service = undefined;
                        await Promise.resolve().then(() => current?.destroy()).catch(() => undefined);
                        throw error;
                    });
                } finally {
                    // 不把输入图或结果缓存在库内；跨页结果缓存仍由 content 的像素预算管理。
                    const idleMs = localModelIdleMs((globalThis.navigator as {deviceMemory?: number} | undefined)?.deviceMemory ?? 8);
                    idle = setTimeout(() => { void queue(release).catch(() => undefined); }, idleMs);
                }
            }));
            if (!signal) return result;
            return new Promise((resolve, reject) => {
                const abort = () => reject(new DOMException('漫画识别已取消', 'AbortError'));
                signal.addEventListener('abort', abort, {once: true});
                if (signal.aborted) abort();
                void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
            });
        },
        dispose: () => queue(release),
        removeModels: () => queue(async () => { try { await release(); } finally { await removeMangaOcrAssets(); } }),
    };
}

export async function createBrowserMangaOcr(signal?: AbortSignal, progress?: Progress, onBroken?: () => void, sourceLanguage?: string): Promise<MangaOcrPort> {
    assertOnnxWasmRuntimeSupported();
    let primaryModelId: 'en-v5-int8' | 'cjk-v6-onnx' = 'cjk-v6-onnx';
    let model: {detection: ArrayBuffer; recognition: ArrayBuffer; charactersDictionary: ArrayBuffer};
    if (sourceLanguage) {
        const loaded = await loadMangaOcrAssetsForLanguage(sourceLanguage, {signal, onProgress: percent => progress?.('preparing', percent)});
        primaryModelId = loaded.selectedModel.id;
        model = loaded;
    } else {
        model = await loadMangaOcrAssets(signal, percent => progress?.('preparing', percent)) as {detection: ArrayBuffer; recognition: ArrayBuffer; charactersDictionary: ArrayBuffer};
    }
    assertMangaOcrActive(signal);
    progress?.('initializing');
    // 两个包共享同一 ONNX 实例；在导入 SDK 前覆盖其 CDN 默认路径，符合扩展 CSP。
    const ort = await import('onnxruntime-web/webgpu');
    ort.env.wasm.numThreads = localHighThroughputWasmThreads();
    if (ort.env.webgpu) ort.env.webgpu.powerPreference = 'high-performance';
    configureOnnxWasmBackend(ort.env.wasm, resolveOnnxWasmAssetPaths(mangaExtensionUrl, {leadingSlash: true}));
    const {PaddleOcrService, DetectionService, RecognitionService} = await import('ppu-paddle-ocr/web');
    const gpu = await probeWebGpuAdapter();
    const detIsOrt = isOrtFlatBufferModel(model.detection);
    const recIsOrt = isOrtFlatBufferModel(model.recognition);
    const resolvedSession = resolveWebGpuSessionOptions({adapterSupportsF16: Boolean(gpu.f16), webGpuAvailable: gpu.available});
    const initialSession = detIsOrt ? resolveWebGpuSessionOptions({adapterSupportsF16: Boolean(gpu.f16), webGpuAvailable: gpu.available, isOrtModel: true}) : resolvedSession;
    const cpuSessionExtra = resolvedSession.extra;
    let activeSignal = signal;
    const whitespace = createMangaRecognitionWhitespace();
    const recognitionInput = createMangaRecognitionInput('bgr', whitespace), colorAdapter = recognitionInput.adapter;
    let activeRecognitionPixels: {canvas: HTMLCanvasElement | OffscreenCanvas; data: Uint8ClampedArray; width: number; height: number; offsetX: number; offsetY: number} | undefined;
    let pagePixelsForDetection: Uint8ClampedArray | undefined;
    let detectionObservation: {canvas: HTMLCanvasElement | OffscreenCanvas; frame: {pageWidth: number; pageHeight: number; x: number; y: number; width: number; height: number}} | undefined;
    let activeDetectionPixels: HorizontalSplitPixels | undefined;
    let activeDetectionMap: {data: Float32Array; width: number; height: number} | undefined;
    let activeProfile: 'manga' | 'image' = 'manga';
    let cpuFallbackActive = false;
    const rotatedLabelParents: MangaOcrItem['box'][] = [];

    class MangaRecognition extends RecognitionService {
        private pendingColorReads = new Set<() => void>();
        private readonly nativeTensor: typeof this.platform.ort.Tensor;
        constructor(...args: ConstructorParameters<typeof RecognitionService>) {
            super(...args);
            // platform 为本 RecognitionService 新建；ort 本身是共享模块，只替换本 provider 的 facade。
            const nativeOrt = this.platform.ort;
            this.nativeTensor = nativeOrt.Tensor;
            this.platform.ort = {
                ...nativeOrt,
                Tensor: new Proxy(nativeOrt.Tensor, {
                    construct(target, constructArgs, newTarget) {
                        try {
                            const receipt = recognitionInput.patchInput(constructArgs), tensor = Reflect.construct(target, constructArgs, newTarget);
                            try { if (receipt) whitespace.bindInput(tensor, receipt); return tensor; }
                            catch (error) { try { tensor.dispose(); } catch {/* 尚未交给 SDK 的 Tensor 仍须释放，清理不能覆盖首因。 */} throw error; }
                        } catch (error) { recognitionInput.fail(error); throw error; }
                    },
                }),
            };
            const createProcessor = this.platform.canvas.createProcessor.bind(this.platform.canvas);
            this.platform.canvas.createProcessor = canvas => {
                const processor = createProcessor(canvas), resize = processor.resize.bind(processor);
                processor.resize = options => {
                    try {
                        // 返回值才是 SDK 后续读取的处理器；不假定 resize 一定返回原对象。
                        const resized = resize(options), output = resized.toCanvas(), context = output.getContext('2d');
                        if (context) {
                            const restore = withMangaOcrColorRead(context, output.width, output.height, colorAdapter,
                                consumed => this.pendingColorReads.delete(consumed), recognitionInput.fail);
                            if (restore) this.pendingColorReads.add(restore);
                        }
                        return resized;
                    } catch (error) { recognitionInput.fail(error); throw error; }
                };
                return processor;
            };
        }
        async run(...args: Parameters<InstanceType<typeof RecognitionService>['run']>) {
            const metadata = this.session.inputMetadata?.[0];
            const batchDimension = metadata && 'shape' in metadata ? metadata.shape[0] : undefined;
            const requestedBatch = args[4]?.recBatchSize ?? this.options.recBatchSize ?? 16;
            let cropCount = 0, finiteBoxes = true, maxEstimatedWidth = 8;
            for (const box of args[1]) {
                if (box.width > 0 && box.height > 0) {
                    cropCount++;
                    const longSide = Math.max(box.width, box.height), shortSide = Math.max(1, Math.min(box.width, box.height));
                    maxEstimatedWidth = Math.max(maxEstimatedWidth, Math.round(48 * (box.height >= box.width * 1.5 ? longSide / shortSide : box.width / shortSide)));
                }
                if (!Number.isFinite(box.width) || !Number.isFinite(box.height)) finiteBoxes = false;
            }
            const dictionary = args[2] ?? this.options.charactersDictionary ?? [];
            const vocabSize = dictionary.length > 0 ? dictionary.length : V6_ONNX_REC_ASSET.numClasses;
            const safeMaxBatch = computeSafeRecBatchSize({maxTimesteps: estimateRecognitionTimesteps(maxEstimatedWidth), vocabSize, maxBatchSize: Math.max(1, requestedBatch)});
            const batchSize = typeof batchDimension === 'number' && !(batchDimension < 0) ? 1 : safeMaxBatch;
            const enabled = (args[3] ?? 'per-line') === 'per-box' && !this.debugging.debug && (this.options.imageHeight ?? 48) === 48 && finiteBoxes;
            const source = args[0], cap = this.options.maxCropSourceSideLength ?? 2000;
            const sourceRatioOne = 'width' in source && 'height' in source && Number.isFinite(source.width) && Number.isFinite(source.height)
                && source.width > 0 && source.height > 0 && Math.max(source.width, source.height) <= cap;
            const spaceRecovery = args[4]?.spaceRecovery ?? this.options.spaceRecovery ?? false;
            const validBoxes = args[1].filter(box => box.width > 0 && box.height > 0);
            const directCandidate = enabled && cropCount > 0 && sourceRatioOne && activeRecognitionPixels?.canvas === source
                && typeof (this as unknown as {runInference?: unknown}).runInference === 'function' ? activeRecognitionPixels : undefined;
            const directSource = directCandidate && validBoxes.every(box =>
                Math.min(directCandidate.width, Math.ceil(box.x + directCandidate.offsetX + box.width)) > Math.max(0, Math.floor(box.x + directCandidate.offsetX))
                && Math.min(directCandidate.height, Math.ceil(box.y + directCandidate.offsetY + box.height)) > Math.max(0, Math.floor(box.y + directCandidate.offsetY)))
                ? directCandidate : undefined;
            recognitionInput.beginRun({cropCount, batchSize, enabled: enabled && !directSource});
            let completed = false;
            try {
                whitespace.beginRun({boxes: args[1], batchSize, dictionary, supportedPerBox: enabled && spaceRecovery && !directSource, sourceRatioOne});
                if (directSource) {
                    const widthBucket = gpu.available ? 64 : 1;
                    const rotateVerticalCrops = args[4]?.rotateVerticalCrops ?? this.options.rotateVerticalCrops ?? true;
                    const expanded = expandWideRecognitionBoxes(directSource.data, directSource.width, directSource.height, validBoxes, {
                        boxOffsetX: directSource.offsetX, boxOffsetY: directSource.offsetY, rotateVerticalCrops,
                    });
                    const expandedBoxes = expanded.map(entry => entry.box);
                    const batches = buildDirectRecognitionBatches(directSource.data, directSource.width, directSource.height, expandedBoxes, {
                        batchSize: typeof batchDimension === 'number' && !(batchDimension < 0) ? 1 : Math.max(1, requestedBatch),
                        widthBucket, vocabSize, splitWideLines: false, order: 'bgr', rotateVerticalCrops,
                        boxOffsetX: directSource.offsetX, boxOffsetY: directSource.offsetY,
                    });
                    const decoded: Array<{text: string; confidence: number}> = new Array(expandedBoxes.length);
                    const outputNames = this.session.outputNames ?? [];
                    const hasCompactOutputs = outputNames.includes(MANGA_REC_ARGMAX_OUTPUT)
                        && outputNames.includes(MANGA_REC_MAXPROB_OUTPUT)
                        && outputNames.includes(MANGA_REC_SPACEPROB_OUTPUT);
                    const inputName = this.session.inputNames?.[0] ?? 'x';
                    const runInference = (this as unknown as {runInference: (tensor: unknown) => Promise<{dims: readonly number[]; data: Float32Array; dispose?: () => void}>}).runInference.bind(this);
                    const maybeRefineDirectRow = (
                        readIndex: number,
                        resizedWidth: number,
                        paddedWidth: number,
                        seqLen: number,
                        fused: ReturnType<typeof decodeFusedCtcRow>,
                    ): string => {
                        const lastPos = fused.positions.at(-1);
                        const needsTerminalPeriodCheck = lastPos !== undefined
                            && /[A-Za-z]$/u.test(fused.text)
                            && resizedWidth - lastPos * resizedWidth <= 56;
                        if (!spaceRecovery || (!(fused.hasSpaceAmbiguity && fused.trace.validSteps > 0) && !needsTerminalPeriodCheck)) {
                            return fused.text;
                        }
                        const crop = extractResizedDirectCropRgba(directSource.data, directSource.width, directSource.height, expandedBoxes[readIndex], {
                            boxOffsetX: directSource.offsetX, boxOffsetY: directSource.offsetY, rotateVerticalCrops,
                        });
                        if (!crop) return fused.text;
                        return whitespace.refineDirectRow(crop.pixels, crop.width, fused.text, fused.positions, {
                            indices: fused.trace.indices, spaces: fused.trace.spaces, valid: fused.trace.validSteps, paddedWidth, seqLen,
                        }, dictionary);
                    };
                    for (const batch of batches) {
                        const tensor = new this.nativeTensor('float32', batch.data, [...batch.dims]);
                        try {
                            if (hasCompactOutputs) {
                                const compactOut = await this.session.run({[inputName]: tensor});
                                try {
                                    const argmax = compactOut[MANGA_REC_ARGMAX_OUTPUT];
                                    const maxprob = compactOut[MANGA_REC_MAXPROB_OUTPUT];
                                    const spaceprob = compactOut[MANGA_REC_SPACEPROB_OUTPUT];
                                    const seqLen = argmax.dims.length === 2 ? argmax.dims[1] : argmax.dims[0];
                                    const alignedDict = alignCtcDictionary(dictionary, vocabSize);
                                    for (let row = 0; row < batch.receipt.readIndices.length; row++) {
                                        const readIndex = batch.receipt.readIndices[row];
                                        const validSeq = seqLen > 0
                                            ? Math.max(1, Math.min(seqLen, Math.ceil(seqLen * (batch.receipt.resizedWidths[row] / batch.receipt.paddedWidth))))
                                            : 0;
                                        const fused = decodeCompactCtcRow(
                                            argmax.data as ArrayLike<number | bigint>,
                                            maxprob.data as Float32Array,
                                            spaceprob.data as Float32Array,
                                            row * seqLen,
                                            validSeq,
                                            vocabSize,
                                            alignedDict,
                                            {spaceRecovery},
                                        );
                                        const text = maybeRefineDirectRow(readIndex, batch.receipt.resizedWidths[row], batch.receipt.paddedWidth, seqLen, fused);
                                        decoded[readIndex] = {text: pruneEnhancedSpuriousSpaces(text), confidence: fused.confidence};
                                    }
                                } finally {
                                    for (const outTensor of Object.values(compactOut)) outTensor?.dispose?.();
                                }
                                continue;
                            }
                            const output = await runInference(tensor);
                            try {
                                const [, seqLen, numClasses] = output.dims;
                                const alignedDict = alignCtcDictionary(dictionary, numClasses);
                                const rowSize = seqLen * numClasses;
                                for (let row = 0; row < batch.receipt.readIndices.length; row++) {
                                    const readIndex = batch.receipt.readIndices[row];
                                    const validSeq = seqLen > 0
                                        ? Math.max(1, Math.min(seqLen, Math.ceil(seqLen * (batch.receipt.resizedWidths[row] / batch.receipt.paddedWidth))))
                                        : 0;
                                    const fused = decodeFusedCtcRow(output.data, row * rowSize, validSeq, numClasses, alignedDict, {spaceRecovery});
                                    // 仅在融合 CTC 解码检测到空格歧义或末字母贴近右缘（疑似裁切句点）时懒触发像素投影与词界复核。
                                    const text = maybeRefineDirectRow(readIndex, batch.receipt.resizedWidths[row], batch.receipt.paddedWidth, seqLen, fused);
                                    decoded[readIndex] = {text: pruneEnhancedSpuriousSpaces(text), confidence: fused.confidence};
                                }
                            } finally {
                                output.dispose?.();
                            }
                        } finally { tensor.dispose(); }
                    }
                    const groupedTexts: string[][] = validBoxes.map(() => []);
                    const groupedConf: number[][] = validBoxes.map(() => []);
                    for (let i = 0; i < expanded.length; i++) {
                        groupedTexts[expanded[i].parentIndex].push(decoded[i].text);
                        groupedConf[expanded[i].parentIndex].push(decoded[i].confidence);
                    }
                    const ordered = validBoxes.map((box, index) => {
                        const parts = groupedTexts[index];
                        const text = parts.length > 1 ? pruneEnhancedSpuriousSpaces(stitchSplitLineTexts(parts)) : parts[0];
                        const confs = groupedConf[index];
                        return {text, box, confidence: confs.reduce((sum, v) => sum + v, 0) / confs.length};
                    }).sort((a, b) => Math.abs(a.box.y - b.box.y) < (a.box.height + b.box.height) / 4 ? a.box.x - b.box.x : a.box.y - b.box.y);
                    const minConf = args[4]?.minimumConfidence ?? this.options.minimumConfidence ?? 0;
                    const filtered = minConf > 0 ? ordered.filter(r => r.confidence >= (/[\p{L}\p{N}]/u.test(r.text) ? minConf : Math.min(1, minConf + 0.3))) : ordered;
                    completed = true;
                    return filtered;
                }
                const result = await super.run(...args);
                completed = true;
                return whitespace.applyToSdkResults(result);
            } finally {
                try { for (const restore of this.pendingColorReads) restore(); }
                finally {
                    this.pendingColorReads.clear();
                    try { recognitionInput.endRun(completed); } finally { whitespace.endRun(); }
                }
            }
        }
    }

    class MangaDetection extends DetectionService {
        private readonly evidenceSideLimit: number | 'auto' | undefined;
        private activeOutputTensor: {dispose?: () => void} | undefined;
        lastDetectedBoxes: MangaOcrItem['box'][] = [];
        readonly detectionCore = createMangaDetectionCore();
        trackOutputTensor(tensor: unknown): void {
            this.activeOutputTensor = tensor && typeof tensor === 'object' ? (tensor as {dispose?: () => void}) : undefined;
        }
        private disposeOutputTensor(): void {
            const detTensor = this.activeOutputTensor;
            this.activeOutputTensor = undefined;
            detTensor?.dispose?.();
        }
        constructor(session: ConstructorParameters<typeof DetectionService>[0], options: ConstructorParameters<typeof DetectionService>[1]) {
            super(session, options);
            this.evidenceSideLimit = options?.maxSideLength;
            // 只装饰本实例公开的处理器入口，不改 SDK 私有后处理，也不创建第二个模型会话。
            const createProcessor = this.platform.canvas.createProcessor.bind(this.platform.canvas);
            this.platform.canvas.createProcessor = canvas => {
                const processor = createProcessor(canvas), findRegions = processor.findRegions.bind(processor);
                const ticket = this.detectionCore.ticket;
                processor.findRegions = (options = {}) => {
                    const rawRegions = findRegions({...options, padding: undefined, scale: 1});
                    return refineDetectedRegions(this.detectionCore, rawRegions, canvas.width, canvas.height, options.padding, options.scale, ticket, activeDetectionMap, activeDetectionPixels);
                };
                return processor;
            };
            const self = this as unknown as {
                postprocessDetection?: (detection: Float32Array, input: {width: number; height: number; resizeRatio: number; originalWidth: number; originalHeight: number}, minBoxAreaOnPadded?: number, paddingVertical?: number, paddingHorizontal?: number) => MangaOcrItem['box'][];
            };
            const basePostprocess = self.postprocessDetection?.bind(this);
            self.postprocessDetection = (detection, input, minBoxAreaOnPadded = this.options.minimumAreaThreshold ?? 50, paddingVertical = this.options.paddingVertical || 0.4, paddingHorizontal = this.options.paddingHorizontal || 0.6) => {
                if (!this.debugging?.debug && detection instanceof Float32Array && detection.length === input.width * input.height) {
                    const rawRegions = extractDbnetRegionsFromProbabilityMap(detection, input.width, input.height, minBoxAreaOnPadded);
                    const refined = refineDetectedRegions(this.detectionCore, rawRegions, input.width, input.height, {vertical: paddingVertical, horizontal: paddingHorizontal}, 1 / input.resizeRatio, this.detectionCore.ticket, activeDetectionMap, activeDetectionPixels);
                    const boxes: MangaOcrItem['box'][] = [];
                    for (const {bbox} of refined) {
                        const x = Math.max(0, bbox.x0), y = Math.max(0, bbox.y0);
                        const width = Math.min(input.originalWidth - x, bbox.x1 - x), height = Math.min(input.originalHeight - y, bbox.y1 - y);
                        if (width > 5 && height > 5) boxes.push({x, y, width, height});
                    }
                    return boxes;
                }
                return basePostprocess!(detection, input, minBoxAreaOnPadded, paddingVertical, paddingHorizontal);
            };
            const selfPre = this as unknown as {
                preprocessDetection?: (canvas: {width: number; height: number}) => Promise<{tensor: Float32Array; width: number; height: number; resizeRatio: number; originalWidth: number; originalHeight: number}>;
            };
            const basePreprocess = selfPre.preprocessDetection?.bind(this);
            selfPre.preprocessDetection = async canvas => {
                const source = activeDetectionPixels
                    ?? (activeRecognitionPixels?.canvas === canvas ? activeRecognitionPixels : undefined);
                if (!this.debugging?.debug && source && typeof this.evidenceSideLimit === 'number' && this.evidenceSideLimit > 0
                    && source.data.length === source.width * source.height * 4) {
                    return buildDirectDetectionTensor(
                        source.data, source.width, source.height,
                        source.offsetX!, source.offsetY!,
                        canvas.width, canvas.height, this.evidenceSideLimit,
                        this.options.mean as readonly [number, number, number] | undefined,
                        this.options.stdDeviation as readonly [number, number, number] | undefined,
                    );
                }
                return basePreprocess!(canvas);
            };
        }
        async run(image: Parameters<InstanceType<typeof DetectionService>['run']>[0]) {
            const observation = detectionObservation, limit = this.evidenceSideLimit;
            const ticket = this.detectionCore.beginFrame((image as HTMLCanvasElement)?.width, (image as HTMLCanvasElement)?.height, limit,
                observation && image === observation.canvas ? observation.frame : undefined);
            activeDetectionMap = undefined;
            this.activeOutputTensor = undefined;
            if (observation && image === observation.canvas && typeof limit === 'number' && limit > 0) {
                const frame = observation.frame, resizeRatio = Math.min(1, limit / Math.max(frame.width, frame.height));
                activeDetectionPixels = {data: pagePixelsForDetection!, width: frame.pageWidth, height: frame.pageHeight, offsetX: frame.x, offsetY: frame.y, scale: 1 / resizeRatio};
            }
            try {
                this.lastDetectedBoxes = [];
                const boxes = await super.run(image);
                this.lastDetectedBoxes = boxes;
                this.detectionCore.bindBoxes(ticket, boxes);
                if (observation?.canvas === image) {
                    const {frame} = observation;
                    for (const box of boxes) {
                        if (rotatedLabelParents.length >= 16) break;
                        if (isMangaRotatedLabelParent(box, frame.width, frame.height))
                            rotatedLabelParents.push({...box, x: box.x + frame.x, y: box.y + frame.y});
                    }
                }
                return boxes;
            } finally {
                this.detectionCore.endFrame(ticket);
                activeDetectionPixels = undefined;
                activeDetectionMap = undefined;
                this.disposeOutputTensor();
            }
        }
    }

    class MangaService extends PaddleOcrService {
        private checks: Array<() => void> = [];
        private inferenceFailure: {error: unknown} | undefined;
        private activeModelId: 'en-v5-int8' | 'cjk-v6-onnx' = primaryModelId;
        private recSlots = new Map<'en-v5-int8' | 'cjk-v6-onnx', {recognitor: MangaRecognition; session: NonNullable<MangaService['recognitionSession']>; dict: string[]; primary?: boolean}>();
        readonly budget = createMangaPageBudget();
        constructor(...args: ConstructorParameters<typeof PaddleOcrService>) {
            super(...args);
            const self = this as unknown as {_createSession?: (modelData: Uint8Array) => Promise<NonNullable<MangaService['recognitionSession']>>};
            const baseCreateSession = self._createSession?.bind(this);
            if (baseCreateSession) {
                self._createSession = async modelData => {
                    if (isOrtFlatBufferModel(modelData.subarray(0, 8).slice().buffer)) {
                        return await ort.InferenceSession.create(modelData, {executionProviders: ['wasm'], graphOptimizationLevel: 'all', extra: cpuSessionExtra});
                    }
                    return await baseCreateSession(modelData);
                };
            }
        }
        get remainingRetries() { return this.budget.remainingRetries; }
        set remainingRetries(value: number) { this.budget.remainingRetries = value; }
        get remainingRubyRescues() { return this.budget.remainingRubyRescues; }
        set remainingRubyRescues(value: number) { this.budget.remainingRubyRescues = value; }
        get remainingPreprocessingPixels() { return this.budget.remainingPreprocessingPixels; }
        set remainingPreprocessingPixels(value: number) { this.budget.remainingPreprocessingPixels = value; }
        tryReserveMangaRubyRescue(sourcePixels: number): boolean {
            if (this.budget.remainingRubyRescues <= 0 || !Number.isSafeInteger(sourcePixels) || sourcePixels <= 0 || sourcePixels > this.budget.remainingPreprocessingPixels) return false;
            this.budget.remainingRubyRescues--;
            this.budget.remainingPreprocessingPixels -= sourcePixels;
            return true;
        }
        private originalSource: MangaOriginalSource | undefined;
        private async withDirectCropSource<T>(target: HTMLCanvasElement | OffscreenCanvas, width: number, height: number, operation: () => Promise<T>): Promise<T> {
            const previous = activeRecognitionPixels;
            const ctx = getOcr2dContext(target, {willReadFrequently: true});
            if (ctx && width > 0 && height > 0) {
                activeRecognitionPixels = {canvas: target, data: ctx.getImageData(0, 0, width, height).data, width, height, offsetX: 0, offsetY: 0};
            }
            try { return await operation(); }
            finally { activeRecognitionPixels = previous; }
        }
        async recognizeCropManga(crop: HTMLCanvasElement | OffscreenCanvas, options: {flatten: true; noCache: true; strategy: 'per-box'}) {
            return await this.withDirectCropSource(crop, crop.width, crop.height, () => this.recognizeManga(crop, options));
        }
        async recoverDetectionFrames(canvas: HTMLCanvasElement | OffscreenCanvas, pixels: Uint8ClampedArray, page: MangaOcrPage, bubbles: NonNullable<MangaOcrPage['bubbles']>): Promise<void> {
            const records = this.detector instanceof MangaDetection ? this.detector.detectionCore.takeRefinements() : [];
            await runDetectionFrameRecovery(records, canvas, pixels, page, bubbles, async (crop, w, h) => {
                const results = await this.withDirectCropSource(crop, w, h, () =>
                    this.recognitor!.run(crop, [{x: 0, y: 0, width: w, height: h}], this.options.recognition!.charactersDictionary, 'per-box'),
                );
                this.checkInferenceFailure();
                return results;
            }, activeSignal);
        }
        async recoverRotatedLabels(canvas: HTMLCanvasElement | OffscreenCanvas, pixels: Uint8ClampedArray, page: MangaOcrPage, bubbles: NonNullable<MangaOcrPage['bubbles']>): Promise<void> {
            const detector = this.detector as MangaDetection;
            await runRotatedLabelRecovery(rotatedLabelParents, canvas, pixels, page, bubbles, this.budget, async crop => {
                const result = await this.withDirectCropSource(crop, crop.width, crop.height, () =>
                    this.recognize(crop, {flatten: true, noCache: true, strategy: 'per-box'}),
                );
                assertMangaOcrActive(activeSignal);
                this.checkInferenceFailure();
                return result.results.filter(item => !detector.detectionCore.rejects(item.box));
            }, activeSignal);
        }
        beginMangaPage(): void {
            this.inferenceFailure = undefined;
            for (const check of this.checks) { try { check(); } catch {/* 新页开始前清除上页残留的会话失败锁存。 */} }
            Object.assign(this.budget, createMangaPageBudget());
            this.originalSource = undefined;
            colorAdapter.beginPage(activeSignal);
            whitespace.beginPage(activeSignal);
            if (this.detector instanceof MangaDetection) this.detector.detectionCore.beginPage(activeSignal);
        }
        bindMangaSource(image: ImageBitmap | HTMLImageElement, width: number, height: number): void {
            this.originalSource = {image, width, height, ...('naturalWidth' in image ? {identity: {src: image.src, currentSrc: image.currentSrc}} : {})};
        }
        clearMangaSource(): void {
            this.originalSource = undefined;
            rotatedLabelParents.length = 0;
            if (this.detector instanceof MangaDetection) this.detector.detectionCore.endPage();
        }
        readMangaSourceRegion(region: {left: number; top: number; width: number; height: number}, maxPixels = 131072): Uint8ClampedArray | undefined {
            return readOcrSourceRegion(this.originalSource, region, maxPixels, this.budget, activeSignal);
        }
        proveMangaWordBoundaries(page: MangaOcrPage, bubbles: NonNullable<MangaOcrPage['bubbles']>, width: number, height: number) {
            return proveMangaWordBoundaryPairs(page, bubbles, width, height, (roi, max) => this.readMangaSourceRegion(roi, max), activeSignal);
        }
        private checkInferenceFailure(): void {
            if (this.inferenceFailure) throw this.inferenceFailure.error;
        }
        private async recognizeRotated180(canvas: HTMLCanvasElement | OffscreenCanvas, box: MangaOcrItem['box'], options: {flatten: true; noCache: true; strategy: 'per-box'}) {
            const crop = createOcrCanvas();
            try {
                assertMangaOcrActive(activeSignal);
                crop.width = Math.round(box.width);
                crop.height = Math.round(box.height);
                const ctx = getOcr2dContext(crop, {willReadFrequently: true});
                if (!ctx) throw new Error('浏览器不支持图片处理');
                ctx.translate(crop.width, crop.height);
                ctx.rotate(Math.PI);
                ctx.drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, crop.width, crop.height);
                const candidates = await this.withDirectCropSource(crop, crop.width, crop.height, () =>
                    this.recognitor!.run(crop, [{x: 0, y: 0, width: crop.width, height: crop.height}], this.options.recognition!.charactersDictionary, 'per-box', options),
                );
                assertMangaOcrActive(activeSignal);
                this.checkInferenceFailure();
                return candidates
                    .filter(candidate => candidate.box.x === 0 && candidate.box.y === 0 && candidate.box.width === crop.width && candidate.box.height === crop.height)
                    .map(candidate => ({...candidate, box}));
            } finally { crop.width = 0; crop.height = 0; }
        }
        async recognizeManga(canvas: HTMLCanvasElement | OffscreenCanvas, options: {flatten: true; noCache: true; strategy: 'per-box'}, deskewSource?: {data: Uint8ClampedArray; width: number; height: number; offsetX: number; offsetY: number}) {
            this.inferenceFailure = undefined;
            const detectionCore = this.detector instanceof MangaDetection ? this.detector.detectionCore : undefined;
            try {
                const page = !Object.prototype.hasOwnProperty.call(this, 'recognize') && this.detector && this.recognitor
                    ? await (async () => {
                        const boxes = await this.detector!.run(canvas);
                        if (!boxes.length) return {text: '', results: [], confidence: 0};
                        const results = await this.recognitor!.run(canvas, boxes, this.options.recognition?.charactersDictionary, options.strategy, options);
                        return {text: results.map(r => r.text).join('\n'), results, confidence: results.length ? results.reduce((s, r) => s + r.confidence, 0) / results.length : 0};
                    })()
                    : await this.recognize(canvas, options);
                const detectedBoxes = this.detector instanceof MangaDetection ? this.detector.lastDetectedBoxes : [];
                if (this.detector instanceof MangaDetection) this.detector.lastDetectedBoxes = [];
                return await runMangaRetryAndDeskewPass({
                    canvas, page, detectedBoxes, detectionCore, budget: this.budget, activeSignal, activeProfile, deskewSource,
                    recognizeCanvas: target => this.withDirectCropSource(target, target.width, target.height, () => this.recognize(target, options)),
                    recognizeBoxes: (target, boxes) => this.withDirectCropSource(target, target.width, target.height, () =>
                        this.recognitor!.run(target, boxes, this.options.recognition!.charactersDictionary, 'per-box', options),
                    ),
                    recognizeRotated180: (target, box) => this.recognizeRotated180(target, box, options),
                    checkInferenceFailure: () => this.checkInferenceFailure(),
                });
            } finally {
                this.checks.forEach(check => check());
                this.checkInferenceFailure();
            }
        }
        private attachSession(key: 'detection' | 'recognition' | 'enRecognition', session: NonNullable<typeof this.recognitionSession>, loadBytes: () => Promise<ArrayBuffer>, useGpu: boolean) {
            const isRec = key !== 'detection';
            if (useGpu) this.checks.push(protectMangaSession(session, async () => {
                assertMangaOcrActive(activeSignal);
                const bytes = await loadBytes();
                assertMangaOcrActive(activeSignal);
                const cpu = await ort.InferenceSession.create(bytes, {executionProviders: ['wasm'], graphOptimizationLevel: 'all', extra: cpuSessionExtra});
                try { assertMangaOcrActive(activeSignal); } catch (error) { await Promise.resolve().then(() => cpu.release()).catch(() => undefined); throw error; }
                cpuFallbackActive = true;
                return cpu;
            }, () => activeSignal, onBroken));
            const run = session.run.bind(session), invoke = run as (...args: Parameters<typeof run>) => ReturnType<typeof run>;
            session.run = (async (...args: Parameters<typeof run>) => {
                const detector = key === 'detection' && this.detector instanceof MangaDetection ? this.detector : undefined, ticket = detector?.detectionCore.ticket;
                try {
                    if (isRec) assertMangaRecognitionInput(args[0]);
                    const step = async () => {
                        assertMangaOcrActive(activeSignal);
                        const output = await invoke(...args);
                        if (detector && output && typeof output === 'object') {
                            const detOutput = output[session.outputNames?.[0] || 'sigmoid_0.tmp_0'];
                            detector.trackOutputTensor(detOutput);
                            detector.detectionCore.observe(ticket, args[0]?.x, detOutput);
                            if (detOutput?.dims?.length === 4 && detOutput.dims[0] === 1 && detOutput.dims[1] === 1 && detOutput.data instanceof Float32Array && detOutput.data.length === detOutput.dims[2] * detOutput.dims[3])
                                activeDetectionMap = {data: detOutput.data, width: detOutput.dims[3], height: detOutput.dims[2]};
                        }
                        if (isRec && args[0]?.x && output && typeof output === 'object') {
                            if (!(MANGA_REC_ARGMAX_OUTPUT in output)) {
                                const first = Object.keys(output)[0];
                                if (first) whitespace.observeOutput(args[0].x, output[first]);
                            }
                        }
                        return output;
                    };
                    return (activeProfile === 'image' || (useGpu && !cpuFallbackActive)) ? await step() : await paceLocalInference(step, localCooperativePacerOptions(false));
                } catch (error) { this.inferenceFailure ??= {error}; if (isRec) recognitionInput.fail(error); throw error; }
            }) as typeof session.run;
        }
        private async loadRecBytes(target: 'en-v5-int8' | 'cjk-v6-onnx', required = false) {
            if (target === 'en-v5-int8') { const en = await loadOptionalEnInt8Assets(activeSignal); if (!en && required) throw new Error('英文识别模型不可用'); return en; }
            return await loadMangaOcrAssets(activeSignal);
        }
        async ensureRecognitionModel(sourceLanguage?: string) {
            if (!sourceLanguage) return;
            const target = selectRecognitionModel({sourceLanguage, hasEnModelCached: true}).id;
            if (target === this.activeModelId) return;
            let slot = this.recSlots.get(target);
            if (!slot) {
                const assets = await this.loadRecBytes(target);
                if (!assets) return;
                assertMangaOcrActive(activeSignal);
                const useGpuForRec = gpu.available && !cpuFallbackActive && !isOrtFlatBufferModel(assets.recognition);
                const session = await ort.InferenceSession.create(assets.recognition, useGpuForRec ? resolvedSession : {executionProviders: ['wasm'], graphOptimizationLevel: 'all', extra: cpuSessionExtra});
                try { assertMangaOcrActive(activeSignal); } catch (error) { await Promise.resolve().then(() => session.release()).catch(() => undefined); throw error; }
                this.attachSession(target === 'en-v5-int8' ? 'enRecognition' : 'recognition', session, async () => (await this.loadRecBytes(target, true))!.recognition, useGpuForRec);
                const dict = new TextDecoder('utf-8').decode(assets.charactersDictionary).split(/\r?\n/);
                slot = {recognitor: new MangaRecognition(session, {...this.options.recognition, charactersDictionary: dict}, this.options.debugging), session, dict};
                this.recSlots.set(target, slot);
            }
            this.activeModelId = target;
            this.recognitor = slot.recognitor;
            this.options.recognition!.charactersDictionary = slot.dict;
        }
        async releaseSecondarySessions() {
            const extra = [...this.recSlots.values()].filter(s => !s.primary);
            this.recSlots.clear();
            for (const s of extra) await s.session.release();
        }
        async initialize() {
            await super.initialize();
            const detUseGpu = gpu.available && !detIsOrt;
            const recUseGpu = gpu.available && !detIsOrt && !recIsOrt;
            if (this.detectionSession) {
                this.detector = new MangaDetection(this.detectionSession, this.options.detection);
                this.attachSession('detection', this.detectionSession, async () => (await (this.activeModelId === 'en-v5-int8' && !this.recSlots.has('cjk-v6-onnx') ? loadMangaOcrAssetsForLanguage('en', {signal: activeSignal}) : loadMangaOcrAssets(activeSignal))).detection as ArrayBuffer, detUseGpu);
            }
            if (this.recognitionSession) {
                const rec = new MangaRecognition(this.recognitionSession, this.options.recognition, this.options.debugging);
                this.recognitor = rec;
                this.recSlots.set(primaryModelId, {recognitor: rec, session: this.recognitionSession, dict: this.options.recognition?.charactersDictionary ?? [], primary: true});
                this.attachSession(primaryModelId === 'en-v5-int8' ? 'enRecognition' : 'recognition', this.recognitionSession, async () => (await this.loadRecBytes(primaryModelId, true))!.recognition, recUseGpu);
            }
        }
    }

    const service = new MangaService({
        model,
        detection: {maxSideLength: SINGLE_TILE_MAX_SIDE, paddingVertical: 0.1, paddingHorizontal: 0.2},
        recognition: {charactersDictionary: [], imageHeight: 48, recBatchSize: 16, minimumConfidence: 0.65, strategy: 'per-box', spaceRecovery: true, mainThreadYieldMs: typeof document === 'undefined' ? 0 : 1, maxCropSourceSideLength: 8192},
        session: initialSession,
    });
    try {
        await service.initialize();
        assertMangaOcrActive(signal);
        return {
            recognize: async (image, options) => {
                activeSignal = options.signal;
                const profile = options.profile ?? 'manga', isImage = profile === 'image';
                activeProfile = profile;
                try {
                    assertMangaOcrActive(options.signal);
                    service.beginMangaPage();
                    await service.ensureRecognitionModel(options.sourceLanguage);
                    const sdkOptions = {flatten: true as const, noCache: true as const, strategy: 'per-box' as const};
                    const recognizeFrame = async (
                        canvas: HTMLCanvasElement | OffscreenCanvas,
                        frame: {pageWidth: number; pageHeight: number; x: number; y: number; width: number; height: number},
                        deskewSource: {data: Uint8ClampedArray; width: number; height: number; offsetX: number; offsetY: number} | undefined,
                        recSource: {data: Uint8ClampedArray; width: number; height: number; offsetX: number; offsetY: number},
                    ) => {
                        detectionObservation = {canvas, frame};
                        activeRecognitionPixels = {canvas, ...recSource};
                        try { return await service.recognizeManga(canvas, sdkOptions, deskewSource); }
                        finally { detectionObservation = undefined; activeRecognitionPixels = undefined; }
                    };
                    const bitmap = options.bitmap ?? options.decodedImage ?? await createImageBitmap(await (await fetch(image)).blob());
                    try {
                        const canvas = createOcrCanvas();
                        try {
                            assertMangaOcrActive(options.signal);
                            const width = 'naturalWidth' in bitmap ? (bitmap.naturalWidth || bitmap.width) : bitmap.width;
                            const height = 'naturalHeight' in bitmap ? (bitmap.naturalHeight || bitmap.height) : bitmap.height;
                            service.bindMangaSource(bitmap, width, height);
                            const tiles = planMangaOcrTiles(width, height);
                            canvas.width = width;
                            canvas.height = height;
                            const context = getOcr2dContext(canvas, {willReadFrequently: true});
                            if (!context) throw new Error('浏览器不支持图片处理');
                            context.drawImage(bitmap, 0, 0);
                            const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
                            const alphaProfile = getOcrAlphaProfile(pixels.data), alphaBackground = alphaProfile.background;
                            const directRgba = alphaBackground !== undefined
                                ? compositeOcrAlphaBackground(context, canvas.width, canvas.height, pixels.data, alphaBackground)
                                : pixels.data;
                            pagePixelsForDetection = directRgba;
                            const {recognition: boxes, ownership} = isImage ? {recognition: [], ownership: []} : findMangaBubbleLayout(pixels.data, canvas.width, canvas.height);
                            let page: MangaOcrPage;
                            const opaqueDeskew = alphaBackground === undefined ? pixels.data : undefined;
                            if (tiles.length === 1) {
                                page = await recognizeFrame(canvas, {pageWidth: width, pageHeight: height, x: 0, y: 0, width, height}, opaqueDeskew ? {data: opaqueDeskew, width, height, offsetX: 0, offsetY: 0} : undefined, {data: directRgba, width, height, offsetX: 0, offsetY: 0});
                            } else {
                                const tileCanvas = createOcrCanvas(), pages: MangaOcrTileResult[] = [];
                                try {
                                    const tileContext = getOcr2dContext(tileCanvas, {willReadFrequently: true});
                                    if (!tileContext) throw new Error('浏览器不支持图片处理');
                                    for (const tile of tiles) {
                                        assertMangaOcrActive(options.signal);
                                        if (tileCanvas.width !== tile.width || tileCanvas.height !== tile.height) {
                                            tileCanvas.width = tile.width;
                                            tileCanvas.height = tile.height;
                                        }
                                        tileContext.drawImage(canvas, tile.x, tile.y, tile.width, tile.height, 0, 0, tile.width, tile.height);
                                        const result = await recognizeFrame(tileCanvas, {pageWidth: width, pageHeight: height, x: tile.x, y: tile.y, width: tile.width, height: tile.height}, opaqueDeskew ? {data: opaqueDeskew, width, height, offsetX: tile.x, offsetY: tile.y} : undefined, {data: directRgba, width, height, offsetX: tile.x, offsetY: tile.y});
                                        assertMangaOcrActive(options.signal);
                                        pages.push({tile, results: result.results, numericEvidence: result.numericEvidence});
                                    }
                                    const numericEvidence = collectMangaOcrTileNumericEvidence(pages, width, height);
                                    page = {results: mergeMangaOcrTiles(pages, width, height), ...(numericEvidence.length ? {numericEvidence} : {})};
                                } finally { tileCanvas.width = 0; tileCanvas.height = 0; }
                            }
                            const bubbles = await runBubbleReOcrPass(canvas, pixels.data, boxes, page, c => service.recognizeCropManga(c, sdkOptions), options.signal);
                            if (!isImage) await runRubyRescuePass(canvas, pixels.data, width, height, page, bubbles, service.budget, c => service.recognizeCropManga(c, sdkOptions), options.signal, sourcePixels => service.tryReserveMangaRubyRescue(sourcePixels));
                            assertMangaOcrActive(options.signal);
                            await service.recoverDetectionFrames(canvas, pixels.data, page, bubbles);
                            await service.recoverRotatedLabels(canvas, pixels.data, page, bubbles);
                            assertMangaOcrActive(options.signal);
                            if (isImage) page.results = filterImageOcrResults(page.results, pixels.data, canvas.width, canvas.height);
                            const layoutBubbles = isImage ? [] : assignMangaLayoutBubbles(pixels.data, canvas.width, canvas.height, ownership, page.results);
                            const hasLargeAlphaHoles = alphaProfile.totalPixels > 0 && alphaProfile.transparentPixels / alphaProfile.totalPixels >= .2;
                            const finalPage: MangaOcrPage = {results: page.results, bubbles, isOpaque: alphaProfile.transparentPixels === 0, ...(page.numericEvidence?.length ? {numericEvidence: page.numericEvidence} : {}), ...(layoutBubbles.length ? {layoutBubbles} : {}), ...(hasLargeAlphaHoles ? {largeAlphaHoles: true as const} : {})};
                            const wordBoundaryProofs = service.proveMangaWordBoundaries(finalPage, bubbles, canvas.width, canvas.height);
                            if (wordBoundaryProofs.length) finalPage.wordBoundaryProofs = wordBoundaryProofs;
                            if (options.mangaParagraphGapEvidence === true) {
                                const proofs = produceImageParagraphGapProofs(finalPage, canvas.width, canvas.height, pixels.data, () => assertMangaOcrActive(options.signal), false);
                                if (proofs.length) finalPage.imageParagraphGapProofs = proofs;
                            }
                            return finalPage;
                        } finally { canvas.width = 0; canvas.height = 0; }
                    } finally { if ('close' in bitmap) bitmap.close(); }
                } finally {
                    try { service.clearMangaSource(); }
                    finally {
                        try { colorAdapter.endPage(); }
                        finally {
                            try { whitespace.endPage(); }
                            finally { activeSignal = undefined; activeProfile = 'manga'; pagePixelsForDetection = undefined; detectionObservation = undefined; activeRecognitionPixels = undefined; activeDetectionPixels = undefined; activeDetectionMap = undefined; }
                        }
                    }
                }
            },
            destroy: async () => { try { await service.releaseSecondarySessions(); } finally { await service.destroy(); } },
        };
    } catch (error) {
        colorAdapter.endPage();
        whitespace.endPage();
        activeSignal = undefined;
        await Promise.resolve().then(() => service.destroy()).catch(() => undefined);
        throw error;
    }
}

async function createWorkerMangaOcr(signal?: AbortSignal, progress?: Progress, sourceLanguage?: string): Promise<MangaOcrPort> {
    await mangaInferenceClient.prepare('ocr', signal, progress, sourceLanguage);
    return {
        recognize: async (image, options) => {
            const message = {type: 'recognize' as const, profile: options.profile, sourceLanguage: options.sourceLanguage, ...(options.mangaParagraphGapEvidence === true ? {mangaParagraphGapEvidence: true as const} : {})};
            const source = options.decodedImage;
            if (!source || typeof createImageBitmap !== 'function') return mangaInferenceClient.request<MangaOcrPage>({...message, image}, options.signal, options.progress);
            const svg = /^data:image\/svg\+xml[;,]/iu.test(image);
            return mangaInferenceClient.request<MangaOcrPage>(message, options.signal, options.progress, undefined, async () => {
                assertMangaOcrActive(options.signal);
                if (!svg) return {...message, bitmap: await createImageBitmap(source)};
                const canvas = document.createElement('canvas');
                try {
                    canvas.width = source.naturalWidth || source.width;
                    canvas.height = source.naturalHeight || source.height;
                    const context = canvas.getContext('2d');
                    if (!context) throw new Error('浏览器不支持图片处理');
                    context.drawImage(source, 0, 0);
                    return {...message, bitmap: await createImageBitmap(canvas)};
                } finally { canvas.width = 0; canvas.height = 0; }
            });
        },
        destroy: () => mangaInferenceClient.release('ocr'),
    };
}

export const mangaOcrRuntime = /* @__PURE__ */ createMangaOcrRuntime(createWorkerMangaOcr);
