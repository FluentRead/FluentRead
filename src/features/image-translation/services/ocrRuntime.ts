/**
 * @file src/features/image-translation/services/ocrRuntime.ts
 * 文件职责：将基于共享 ONNX Runtime Web 的 PaddleOCR 推理运行时适配为图片、圈选与扫描文档统一调用的 OCR 服务。
 * 返回值隔离：缓存命中和在途共享均独立复制段落框及合并前的物理列框，调用方不能污染其他视图或后续清字坐标。
 * 主要内容：解码并校验图片尺寸（复用调用方已解码的 HTMLImageElement 或按超时/取消安全加载），委托 mangaOcrRuntime 在独立推理 Worker 中执行识别；按用途（image/area/document）和布局隔离有界 LRU 完成缓存与在途合并，支持显式跳过缓存重识别与独立取消；预下载入口准备 PaddleOCR 模型并回报真实字节进度，清除入口保留对历史 IndexedDB 缓存键的清理以回收旧版磁盘空间。
 * 模块边界：不直接引入 Tesseract.js 或访问扩展 storage，不翻译识别文本也不绘制图片；底层推理队列与会话生命周期归 mangaOcr，历史缓存清理归 ocrModelCache。
 */
import type {NumericEvidenceOcrLine, OcrLine} from '@/src/features/image-translation/core';
import {assertLocalOcrLanguageSupported, getImageOcrModelLanguages, type ImageOcrLanguageCode} from '@/src/features/image-translation/ocrLanguages';
import type {DownloadProgress} from '@/src/core/download/progress';
import {mangaOcrRuntime} from './mangaOcr';
import {loadMangaOcrAssets, MANGA_OCR_MODEL_BYTES} from './mangaOcrAssets';
import {removeOcrModelFiles} from './ocrModelCache';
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

function cacheRecognition(key: string, views: RecognitionViews): void {
    const lines: NumericEvidenceOcrLine[] = [...views.ordinary, ...views.manga];
    const bytes = key.length * 2 + lines.reduce((total, line) => total + line.text.length * 2 + 64, 0);
    if (bytes > MAX_CACHED_OCR_BYTES) return;
    // 同键在途任务已合并，完成缓存命中直接返回，因此这里只会写入新条目。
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
    const skipImageEvidence = options.skipImageEvidence ?? profile !== 'image';
    const layoutSuffix = profile === 'document' ? `:${options.documentLayout ?? 'auto'}` : '';
    const cacheKey = `${profile}${layoutSuffix}\0${sourceLanguage}\0${image}`;
    const cached = options.useCache === false ? undefined : completedRecognitionCache.get(cacheKey);
    if (cached) {
        completedRecognitionCache.delete(cacheKey);
        completedRecognitionCache.set(cacheKey, cached);
        return copyOcrLines(options.includeMangaNumericConfidence ? cached.views.manga : cached.views.ordinary);
    }

    // 显式重识别或借用调用方 decodedImage 时使用独立操作身份，不跨调用共享外部图像生命周期。
    const operationKey = options.useCache === false || options.decodedImage ? `${cacheKey}\0fresh:${++uncachedRecognitionSequence}` : cacheKey;
    const canReuseKnownDimensions = !options.decodedImage
        && options.dimensions !== undefined
        && !/^data:image\/svg\+xml[;,]/iu.test(image);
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
            const regions = await mangaOcrRuntime.recognize(
                image,
                sourceLanguage,
                sourceWidth,
                sourceHeight,
                taskSignal,
                (_stage, percent) => {
                    if (typeof percent === 'number') onProgress(percent);
                },
                source,
                'image',
                ...(skipImageEvidence ? [{skipImageEvidence: true}] : []),
            );
            if (taskSignal.aborted) throw abortRecognition();
            const ordinary = regions.filter(line => !line.guardOnly);
            const resultViews: RecognitionViews = {ordinary, manga: regions};
            // 空结果不是稳定成功；用户重试时应重新识别，避免暂时失败被负缓存永久复用。
            if (options.useCache !== false && ordinary.some(line => line.text.trim())) {
                cacheRecognition(cacheKey, resultViews);
            }
            return resultViews;
        } finally {
            if (source && !options.decodedImage) source.src = '';
        }
    }, signal, options.onProgress);
    return copyOcrLines(options.includeMangaNumericConfidence ? views.manga : views.ordinary);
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
    completedRecognitionCache.clear();
    cachedRecognitionBytes = 0;
}

/** 离屏页面退出时释放底层 OCR 会话与内存结果缓存。 */
export function disposeImageOcrWorker(): void {
    void mangaOcrRuntime.dispose().catch(() => undefined);
    completedRecognitionCache.clear();
    cachedRecognitionBytes = 0;
}
