/**
 * @file src/features/image-translation/runtime/offscreen/offscreenImageIo.ts
 * 文件职责：封装 Offscreen 图片翻译的图像解码校验、取消信号让出、进度上报、跨上下文文本批译与选区裁剪 I/O 能力。
 * 主要内容：提供带尺寸和超时预算的图像加载器、事件循环取消检查、旁路进度通知、扩展后台文字翻译 RPC 及可取消的 Canvas 选区裁剪，并支持注入发往后台的 callback runtime。
 * 模块边界：仅处理 Offscreen 侧基础图像与消息 I/O，不执行 OCR 推理、文本排版、Alpha 保护或像素修补算法；回传后台的 callback runtime 由组合根注入（Safari 为同源页面通道），未注入时回退 chrome.runtime。
 */
import {createImageTranslationFailure} from '../../failure';
import {IMAGE_PROGRESS_MESSAGE_TYPE, type ImageTranslationStage} from '../../progress';
import type {OcrLine} from '@/src/features/image-translation/core';
import {areaRectToImageCrop, type AreaTranslationSelection} from '../../core/areaContract';
import {encodeImageCanvas} from '../../core/imageEncoding';

const IMAGE_TEXT_TRANSLATION_TIMEOUT_MS = 120_000;
const IMAGE_DECODE_TIMEOUT_MS = 30_000;
const MAX_RENDER_IMAGE_PIXELS = 16_777_216;
const MAX_RENDER_IMAGE_SIDE = 8192;
let legacyImageTextRequestSequence = 0;

export function createImageOperationAbortError(): Error {
    const error = new Error('图片翻译请求已取消');
    error.name = 'AbortError';
    return error;
}

export function throwIfImageOperationAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    throw createImageOperationAbortError();
}

export function loadImage(dataUrl: string, signal?: AbortSignal): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(createImageOperationAbortError());
            return;
        }
        const source = new Image();
        source.decoding = 'async';
        let settled = false;
        let timeout: ReturnType<typeof setTimeout>;
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            source.onload = null;
            source.onerror = null;
            signal?.removeEventListener('abort', handleAbort);
            callback();
        };
        const fail = (error: Error) => finish(() => {
            source.src = '';
            reject(error);
        });
        const handleAbort = () => fail(createImageOperationAbortError());
        source.onload = () => {
            const width = source.naturalWidth || source.width;
            const height = source.naturalHeight || source.height;
            if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
                fail(new Error('图片尺寸无效'));
            } else if (width * height > MAX_RENDER_IMAGE_PIXELS || Math.max(width, height) > MAX_RENDER_IMAGE_SIDE) {
                fail(new Error('图片过大，请缩小图片或使用圈选翻译'));
            } else finish(() => resolve(source));
        };
        source.onerror = () => fail(new Error('图片数据无法解码'));
        signal?.addEventListener('abort', handleAbort, {once: true});
        timeout = setTimeout(() => fail(new Error('图片解码超时，请重试')), IMAGE_DECODE_TIMEOUT_MS);
        try {
            source.src = dataUrl;
        } catch {
            fail(new Error('图片数据无法解码'));
        }
    });
}

/** 在像素阶段让出事件循环，使已发送的取消消息有机会在编码和返回结果前生效；等待期间收到取消立即唤醒并清理计时器。 */
export async function checkImageCancellation(signal?: AbortSignal): Promise<void> {
    throwIfImageOperationAborted(signal);
    await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(createImageOperationAbortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, 0);
        signal?.addEventListener('abort', onAbort, {once: true});
    });
}

/** 发往后台的 callback runtime；Safari 后台 iframe 由组合根注入同源页面通道，其余容器使用 chrome.runtime。 */
export interface ImageOffscreenBackgroundRuntime {
    readonly lastError?: {readonly message?: string};
    sendMessage(message: unknown, callback: (response: unknown) => void): void;
}

let backgroundRuntime: ImageOffscreenBackgroundRuntime | undefined;

/** 由 app/offscreen 组合根在启动时注入，使文字翻译、取消与进度与其他离屏回传走同一通道。 */
export function configureImageOffscreenBackgroundRuntime(runtime: ImageOffscreenBackgroundRuntime | undefined): void {
    backgroundRuntime = runtime;
}

function getBackgroundRuntime(): ImageOffscreenBackgroundRuntime {
    return backgroundRuntime ?? chrome.runtime as unknown as ImageOffscreenBackgroundRuntime;
}

export function reportProgress(requestId: string | undefined, stage: ImageTranslationStage, progress?: number): void {
    if (!requestId) return;
    // 进度是旁路；页面已关闭时不得影响取消与 OCR 主链。
    try {
        const runtime = getBackgroundRuntime();
        runtime.sendMessage({type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId, stage, progress}, () => void runtime.lastError);
    } catch { /* 扩展上下文可能已销毁。 */ }
}

export async function translateImageTextsInExtension(
    texts: string[],
    title: string,
    requestId: string | undefined,
    signal?: AbortSignal,
    imageLabelSlots?: number[],
): Promise<{
    translations: string[];
    targetLanguage?: string;
    unchangedReason?: 'same-target-language';
    failedRegionIndexes?: number[];
}> {
    const operationId = requestId || `legacy-image-text-${++legacyImageTextRequestSequence}`;
    const runtime = getBackgroundRuntime();
    const response = await new Promise<any>((resolve, reject) => {
        let settled = false;
        let timeout: ReturnType<typeof setTimeout>;
        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort', handleAbort);
            callback();
        };
        const notifyCancellation = () => {
            try {
                runtime.sendMessage({
                    type: 'fluentReadImageCancel',
                    requestId: operationId,
                }, () => void runtime.lastError);
            } catch {
                // Offscreen 正在销毁时取消消息可能无法投递；本地等待仍必须立即结束。
            }
        };
        const handleAbort = () => finish(() => {
            notifyCancellation();
            reject(createImageOperationAbortError());
        });
        if (signal?.aborted) {
            handleAbort();
            return;
        }
        signal?.addEventListener('abort', handleAbort, {once: true});
        timeout = setTimeout(() => finish(() => {
            notifyCancellation();
            reject(new Error('图片文字翻译超时，请重试'));
        }), IMAGE_TEXT_TRANSLATION_TIMEOUT_MS);
        try {
            runtime.sendMessage({
                type: 'fluentReadImageTranslateTexts',
                texts,
                ...(imageLabelSlots?.length ? {imageLabelSlots} : {}),
                ...(texts.length > 1 ? {allowPartialFailure: true} : {}),
                title,
                requestId: operationId,
                timeoutMs: IMAGE_TEXT_TRANSLATION_TIMEOUT_MS,
            }, result => finish(() => {
                const lastError = runtime.lastError;
                if (lastError) reject(new Error(lastError.message));
                else resolve(result);
            }));
        } catch (error) {
            finish(() => reject(error));
        }
    });
    throwIfImageOperationAborted(signal);
    if (!response?.success || !Array.isArray(response.translations)) {
        throw createImageTranslationFailure(response?.error || '图片文字翻译失败', response);
    }
    const targetLanguage = typeof response.targetLanguage === 'string' ? response.targetLanguage : undefined;
    const unchangedReason = response.unchangedReason === 'same-target-language' ? 'same-target-language' as const : undefined;
    const failedRegionIndexes: number[] | undefined = Array.isArray(response.failedRegions)
        ? [...new Set<number>(
            (response.failedRegions as unknown[])
                .map(entry => (entry && typeof entry === 'object' ? (entry as {index?: unknown}).index : undefined))
                .filter((index): index is number => Number.isSafeInteger(index) && (index as number) >= 0 && (index as number) < texts.length),
        )]
        : undefined;
    return {
        translations: response.translations,
        targetLanguage,
        ...(unchangedReason ? {unchangedReason} : {}),
        ...(failedRegionIndexes?.length ? {failedRegionIndexes} : {}),
    };
}

export interface CroppedImageResult {
    image: string;
    width: number;
    height: number;
}

export async function cropImageWithDimensions(
    dataUrl: string,
    selection: AreaTranslationSelection,
    signal?: AbortSignal,
): Promise<CroppedImageResult> {
    const source = await loadImage(dataUrl, signal);
    let canvas: HTMLCanvasElement | undefined;
    try {
        throwIfImageOperationAborted(signal);
        const imageWidth = source.naturalWidth || source.width;
        const imageHeight = source.naturalHeight || source.height;
        const crop = areaRectToImageCrop(selection, imageWidth, imageHeight);
        canvas = document.createElement('canvas');
        canvas.width = crop.width;
        canvas.height = crop.height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('浏览器不支持区域截图处理');
        context.drawImage(source, crop.left, crop.top, crop.width, crop.height, 0, 0, crop.width, crop.height);
        throwIfImageOperationAborted(signal);
        // 画布已拥有裁剪像素；等待编码时不继续持有整张解码截图。
        source.src = '';
        const image = await encodeImageCanvas(canvas, signal);
        throwIfImageOperationAborted(signal);
        return {image, width: crop.width, height: crop.height};
    } finally {
        if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
        }
        source.src = '';
    }
}

export async function cropImage(dataUrl: string, selection: AreaTranslationSelection, signal?: AbortSignal): Promise<string> {
    return (await cropImageWithDimensions(dataUrl, selection, signal)).image;
}

/** 仅裁剪选区供视觉模型使用；此路径不加载 OCR 语言包，也不执行本地识别。 */
export async function cropAreaInOffscreen(
    image: string,
    selection: AreaTranslationSelection,
    signal?: AbortSignal,
): Promise<{image: string; lines: OcrLine[]}> {
    const croppedImage = await cropImage(image, selection, signal);
    throwIfImageOperationAborted(signal);
    return {image: croppedImage, lines: []};
}
