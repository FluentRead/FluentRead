/**
 * @file src/features/image-translation/ocr/ocrRuntime.ts
 * 文件职责：将基于共享 ONNX Runtime Web 的 PaddleOCR 推理运行时适配为图片、圈选与扫描文档统一调用的 OCR 服务。
 * 返回值隔离：缓存命中和在途共享均独立复制段落框及合并前的物理列框，调用方不能污染其他视图或后续清字坐标。
 * 主要内容：解码并校验图片尺寸（复用调用方已解码的 HTMLImageElement 或按超时/取消安全加载），按 `image`/`area`/`document` 场景执行白边放大预处理与文档保真后处理，使用紧凑双通道 FNV-1a 指纹作为有界 LRU 完成缓存键并保留按原图长度的字节预算；同时导出 `recognizeDocumentImage` 供扫描 PDF 消费真实的 baseline、fontSize 与 documentReview；预下载入口准备 PaddleOCR 模型并回报真实字节进度，清除入口保留对历史 IndexedDB 缓存键的清理以回收旧版磁盘空间。
 * 模块边界：不直接引入 Tesseract.js 或访问扩展 storage，不翻译识别文本也不绘制图片；底层推理队列与会话生命周期归 mangaOcr，历史缓存清理归 ocrModelCache。
 */
import type {NumericEvidenceOcrLine, OcrLine} from '@/src/features/image-translation/core';
import {assertLocalOcrLanguageSupported, getImageOcrModelLanguages, type ImageOcrLanguageCode} from '@/src/features/image-translation/ocrLanguages';
import type {DownloadProgress} from '@/src/core/download/progress';
import type {DocumentOcrLayout} from './documentOcrPostProcess';
import {hashOcrImageKey, planOcrPreprocess, preparePreprocessedOcrInput, preparePreprocessedOcrInputAsync, restorePreprocessedOcrLines} from './ocrPreprocess';
import {mangaOcrRuntime} from './mangaOcr';
import {loadMangaOcrAssets, MANGA_OCR_MODEL_BYTES} from '../runtime/offscreen/mangaOcrAssets';
import {removeOcrModelFiles} from './ocrModelCache';
import {
    createPaddleOcrProvider,
    createRegionGroupingRegistry,
    createTextRecognitionRegistry,
    type LocalOcrRecognizePort,
    type RegionGroupingRegistry,
    type RegionGroupingStrategy,
    type TextRecognitionProvider,
    type TextRecognitionRegistry,
} from './recognitionPipeline';
import {createOcrAbortError as abortRecognition, createSharedOcrTasks} from './sharedOcrTasks';

const MAX_CACHED_OCR_IMAGES = 3;
const MAX_CACHED_OCR_BYTES = 12 * 1024 * 1024;
const OCR_IMAGE_DECODE_TIMEOUT_MS = 15_000;

export type OcrRecognitionOptions = {
    useCache?: boolean;
    profile?: 'image' | 'area' | 'document';
    documentLayout?: 'auto' | 'sparse';
    onProgress?: (percent: number) => void;
    decodedImage?: HTMLImageElement;
    /** 已知非 SVG 图片尺寸时跳过重复 DOM Image 解码，直接交给底层识别运行时。 */
    dimensions?: {width: number; height: number};
    includeMangaNumericConfidence?: boolean;
    skipImageEvidence?: boolean;
};

type RecognitionViews = {ordinary: OcrLine[]; manga: NumericEvidenceOcrLine[]};

const sharedRecognition = createSharedOcrTasks<RecognitionViews>();
const completedRecognitionCache = new Map<string, {views: RecognitionViews; bytes: number}>();
let cachedRecognitionBytes = 0;
let uncachedRecognitionSequence = 0;

function copyOcrLines(lines: NumericEvidenceOcrLine[]): NumericEvidenceOcrLine[] {
    return lines.map(line => ({
        ...line,
        bbox: {...line.bbox},
        ...(line.sourceBoxes ? {sourceBoxes: line.sourceBoxes.map(box => ({...box}))} : {}),
        ...(line.ruby ? {ruby: line.ruby.map(item => ({...item, bbox: {...item.bbox}}))} : {}),
    }));
}

function buildRecognitionCacheKey(
    image: string,
    sourceLanguage: string,
    profile: 'image' | 'area' | 'document',
    documentLayout: DocumentOcrLayout,
): {cacheKey: string; sourceKeyChars: number} {
    const layoutSuffix = profile === 'document' ? `:${documentLayout}` : '';
    const cachePrefix = `${profile}${layoutSuffix}\0${sourceLanguage}\0`;
    return {
        cacheKey: `${cachePrefix}${hashOcrImageKey(image)}`,
        sourceKeyChars: cachePrefix.length + image.length,
    };
}

function cacheRecognition(key: string, views: RecognitionViews, sourceKeyChars: number): void {
    const lines: NumericEvidenceOcrLine[] = [...views.ordinary, ...views.manga];
    const bytes = sourceKeyChars * 2 + lines.reduce((total, line) => total + line.text.length * 2 + 64, 0);
    if (bytes > MAX_CACHED_OCR_BYTES) return;
    const existing = completedRecognitionCache.get(key);
    if (existing) {
        cachedRecognitionBytes -= existing.bytes;
        completedRecognitionCache.delete(key);
    }
    completedRecognitionCache.set(key, {
        views: {ordinary: copyOcrLines(views.ordinary), manga: copyOcrLines(views.manga)},
        bytes,
    });
    cachedRecognitionBytes += bytes;
    while (completedRecognitionCache.size > MAX_CACHED_OCR_IMAGES || cachedRecognitionBytes > MAX_CACHED_OCR_BYTES) {
        const oldestKey = completedRecognitionCache.keys().next().value!;
        cachedRecognitionBytes -= completedRecognitionCache.get(oldestKey)!.bytes;
        completedRecognitionCache.delete(oldestKey);
    }
}

/** 查询共享完成缓存，供 Offscreen 普通图片翻译复用既有 OCR 结果并保持独立拷贝隔离。 */
export function lookupCachedImageRecognition(
    image: string,
    sourceLanguage: string,
    options: Pick<OcrRecognitionOptions, 'profile' | 'documentLayout' | 'includeMangaNumericConfidence'> = {},
): NumericEvidenceOcrLine[] | undefined {
    const profile = options.profile ?? 'image';
    const documentLayout: DocumentOcrLayout = options.documentLayout ?? 'auto';
    const {cacheKey} = buildRecognitionCacheKey(image, sourceLanguage, profile, documentLayout);
    const cached = completedRecognitionCache.get(cacheKey);
    if (!cached) return undefined;
    completedRecognitionCache.delete(cacheKey);
    completedRecognitionCache.set(cacheKey, cached);
    return copyOcrLines(options.includeMangaNumericConfidence ? cached.views.manga : cached.views.ordinary);
}

/** 将非空 OCR 结果写入共享 LRU 完成缓存，避免 Offscreen 重复识别同一图片。 */
export function storeCachedImageRecognition(
    image: string,
    sourceLanguage: string,
    regions: NumericEvidenceOcrLine[],
    options: Pick<OcrRecognitionOptions, 'profile' | 'documentLayout'> = {},
): void {
    const ordinary = regions.filter(line => !line.guardOnly);
    if (!ordinary.some(line => line.text.trim())) return;
    const profile = options.profile ?? 'image';
    const documentLayout: DocumentOcrLayout = options.documentLayout ?? 'auto';
    const {cacheKey, sourceKeyChars} = buildRecognitionCacheKey(image, sourceLanguage, profile, documentLayout);
    cacheRecognition(cacheKey, {ordinary, manga: regions}, sourceKeyChars);
}

/** 清空共享 OCR 完成缓存并重置字节计数。 */
export function clearImageRecognitionCache(): void {
    completedRecognitionCache.clear();
    cachedRecognitionBytes = 0;
}

function loadOcrImage(image: string, signal?: AbortSignal): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const source = new Image();
        const cleanup = () => {
            clearTimeout(timeout);
            source.onload = null;
            source.onerror = null;
            signal?.removeEventListener('abort', handleAbort);
        };
        const fail = (error: Error) => {
            cleanup();
            source.src = '';
            reject(error);
        };
        const handleAbort = () => fail(abortRecognition());
        const timeout = setTimeout(() => fail(new Error('图片解码超时，请重新圈选或重试')), OCR_IMAGE_DECODE_TIMEOUT_MS);
        source.onload = () => {
            cleanup();
            resolve(source);
        };
        source.onerror = () => fail(new Error('图片数据无法解码'));
        if (signal?.aborted) {
            handleAbort();
            return;
        }
        signal?.addEventListener('abort', handleAbort, {once: true});
        source.src = image;
    });
}

export async function recognizeImage(
    image: string,
    sourceLanguage: string,
    signal?: AbortSignal,
    options: OcrRecognitionOptions = {},
): Promise<NumericEvidenceOcrLine[]> {
    if (signal?.aborted) throw abortRecognition();
    assertLocalOcrLanguageSupported(sourceLanguage);
    const profile = options.profile ?? 'image';
    const documentLayout: DocumentOcrLayout = options.documentLayout ?? 'auto';
    const skipImageEvidence = options.skipImageEvidence ?? profile !== 'image';
    const {cacheKey, sourceKeyChars} = buildRecognitionCacheKey(image, sourceLanguage, profile, documentLayout);
    const cached = options.useCache === false
        ? undefined
        : lookupCachedImageRecognition(image, sourceLanguage, options);
    if (cached) return cached;

    // 显式重识别或借用调用方 decodedImage 时使用独立操作身份，不跨调用共享外部图像生命周期。
    const operationKey = options.useCache === false || options.decodedImage ? `${cacheKey}\0fresh:${++uncachedRecognitionSequence}` : cacheKey;
    const isSvg = /^data:image\/svg\+xml[;,]/iu.test(image);
    const canReuseKnownDimensions = !options.decodedImage
        && options.dimensions !== undefined
        && !isSvg
        && !planOcrPreprocess(options.dimensions.width, options.dimensions.height, profile, documentLayout).needsTransform;
    const views = await sharedRecognition.run(operationKey, async (taskSignal, onProgress) => {
        const source = canReuseKnownDimensions
            ? undefined
            : options.decodedImage ?? await loadOcrImage(image, taskSignal);
        try {
            if (taskSignal.aborted) throw abortRecognition();
            const sourceWidth = source ? (source.naturalWidth || source.width) : options.dimensions!.width;
            const sourceHeight = source ? (source.naturalHeight || source.height) : options.dimensions!.height;
            if (!Number.isFinite(sourceWidth) || !Number.isFinite(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) {
                throw new Error('图片尺寸无效');
            }
            // SVG 需先栅格化为 PNG data URL（避免下游 SVG 分支读取 ImageBitmap 上不存在的 naturalWidth）；普通位图优先走零编码 ImageBitmap。
            const preprocessed = isSvg
                ? preparePreprocessedOcrInput(image, source, sourceWidth, sourceHeight, profile, documentLayout)
                : await preparePreprocessedOcrInputAsync(image, source, sourceWidth, sourceHeight, profile, documentLayout);
            try {
                if (taskSignal.aborted) throw abortRecognition();
                const mangaProfile: 'image' | 'document' = profile === 'document' ? 'document' : 'image';
                const extraOptions = profile === 'document'
                    ? {skipImageEvidence: true, documentLayout}
                    : skipImageEvidence
                        ? {skipImageEvidence: true}
                        : undefined;
                const recognitionSource = (preprocessed.imageBitmap ?? (preprocessed.plan.needsTransform ? undefined : source)) as HTMLImageElement | undefined;
                const rawRegions = await mangaOcrRuntime.recognize(
                    preprocessed.image,
                    sourceLanguage,
                    preprocessed.width,
                    preprocessed.height,
                    taskSignal,
                    (_stage, percent) => {
                        if (typeof percent === 'number') onProgress(percent);
                    },
                    recognitionSource,
                    mangaProfile,
                    ...(extraOptions ? [extraOptions] : []),
                );
                if (taskSignal.aborted) throw abortRecognition();
                const regions = restorePreprocessedOcrLines(rawRegions, sourceWidth, sourceHeight, preprocessed.plan);
                const ordinary = regions.filter(line => !line.guardOnly);
                const resultViews: RecognitionViews = {ordinary, manga: regions};
                // 空结果不是稳定成功；用户重试时应重新识别，避免暂时失败被负缓存永久复用。
                if (options.useCache !== false && ordinary.some(line => line.text.trim())) {
                    cacheRecognition(cacheKey, resultViews, sourceKeyChars);
                }
                return resultViews;
            } finally {
                preprocessed.dispose();
            }
        } finally {
            if (source && !options.decodedImage) source.src = '';
        }
    }, signal, options.onProgress);
    return copyOcrLines(options.includeMangaNumericConfidence ? views.manga : views.ordinary);
}

/** 装配默认可插拔识别与区域分组管线，串联本地 PaddleOCR 与可选视觉供应商。 */
export function createDefaultOcrPipeline(options: {
    readonly recognizeLocal?: LocalOcrRecognizePort;
    readonly visionProvider?: TextRecognitionProvider;
    readonly groupingStrategies?: readonly RegionGroupingStrategy[];
} = {}): {
    readonly recognition: TextRecognitionRegistry;
    readonly grouping: RegionGroupingRegistry;
} {
    const providers: TextRecognitionProvider[] = [createPaddleOcrProvider(options.recognizeLocal ?? recognizeImage)];
    if (options.visionProvider) providers.push(options.visionProvider);
    return {
        recognition: createTextRecognitionRegistry(providers),
        grouping: createRegionGroupingRegistry(options.groupingStrategies),
    };
}

/** 扫描文档专用公开识别入口：强制启用 document 保真管线，返回含 baseline、fontSize 与 documentReview 的行列表。 */
export function recognizeDocumentImage(
    image: string,
    sourceLanguage: string,
    signal?: AbortSignal,
    options: Omit<OcrRecognitionOptions, 'profile' | 'includeMangaNumericConfidence'> = {},
): Promise<OcrLine[]> {
    return recognizeImage(image, sourceLanguage, signal, {
        ...options,
        profile: 'document',
        documentLayout: options.documentLayout ?? 'auto',
    });
}

export async function downloadImageOcrLanguages(
    _languages: ImageOcrLanguageCode[],
    signal?: AbortSignal,
    onProgress?: (progress: DownloadProgress) => void,
): Promise<void> {
    if (signal?.aborted) throw abortRecognition();
    await loadMangaOcrAssets(
        signal,
        percent => onProgress?.({
            loaded: Math.round(percent * MANGA_OCR_MODEL_BYTES / 100),
            total: MANGA_OCR_MODEL_BYTES,
        }),
    );
}

/** 清理历史 Tesseract IndexedDB 缓存文件并清空完成缓存，帮助升级用户回收磁盘空间。 */
export async function removeImageOcrLanguages(languages: ImageOcrLanguageCode[]): Promise<void> {
    await removeOcrModelFiles(getImageOcrModelLanguages(languages));
    clearImageRecognitionCache();
}

/** 离屏页面退出时释放底层 OCR 会话与内存结果缓存。 */
export function disposeImageOcrWorker(): void {
    void mangaOcrRuntime.dispose().catch(() => undefined);
    clearImageRecognitionCache();
}
