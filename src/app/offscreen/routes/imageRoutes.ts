/**
 * @file src/app/offscreen/routes/imageRoutes.ts
 *
 * 文件职责：路由 Offscreen 远程图片拉取、整图与区域 OCR 翻译、区域裁剪、漫画模型与 OCR 语言包下载清除消息。
 * 主要内容：导出 createImageRoutes，统一管理图片操作在途表与先取消后启动队列（上限 512），校验 OCR 引擎与推理后端枚举并在清除模型期间互斥新任务。
 * 模块边界：仅负责图片/区域消息的准入、取消与结果契约校验，不直接执行 Canvas 渲染或 OCR 推理。
 */

import type {ImageViewport} from '@/src/shared/image/types';
import {imageTranslationFailureResponse} from '@/src/features/image-translation/failure';
import {OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE} from '@/src/platform/offscreen/client';
import {
    bindRouteDisposer,
    cancelRequest,
    createCancellableRequestTracker,
    errorMessage,
    isRecord,
    optionalTitle,
    parseOcrLanguages,
    parseSelection,
    requiredBoolean,
    requiredImage,
    requiredImageUrl,
    requiredRequestId,
    requiredSourceLanguage,
    respondWith,
    resultRecord,
    runCancellableRequest,
    type OffscreenMessageDependencies,
    type OffscreenRouteMap,
    type OffscreenSendResponse,
} from './shared';

type PreRecognizedRegion = NonNullable<Parameters<NonNullable<OffscreenMessageDependencies['renderPreRecognizedImage']>>[0]>['regions'][number];

const VALID_REGION_ALIGNS = new Set(['left', 'center', 'right']);
const VALID_WRITING_MODES = new Set(['horizontal', 'vertical']);

function parsePreRecognizedRegions(value: unknown): PreRecognizedRegion[] {
    if (!Array.isArray(value)) {
        throw new TypeError('Offscreen regions 必须是数组');
    }
    return value.map((item) => {
        if (!isRecord(item)) throw new TypeError('Offscreen region 必须是对象');
        const bbox = item.bbox;
        if (!Array.isArray(bbox) || bbox.length !== 4
            || !bbox.every((coord): coord is number => typeof coord === 'number' && Number.isFinite(coord) && coord >= 0 && coord <= 1000)
            || bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) {
            throw new TypeError('Offscreen region.bbox 无效');
        }
        if (typeof item.source !== 'string' || typeof item.translation !== 'string') {
            throw new TypeError('Offscreen region 文本字段无效');
        }
        if (item.role !== undefined && typeof item.role !== 'string') {
            throw new TypeError('Offscreen region.role 无效');
        }
        if (item.align !== undefined && (typeof item.align !== 'string' || !VALID_REGION_ALIGNS.has(item.align))) {
            throw new TypeError('Offscreen region.align 无效');
        }
        if (item.skipRender !== undefined && typeof item.skipRender !== 'boolean') {
            throw new TypeError('Offscreen region.skipRender 无效');
        }
        if (item.writingMode !== undefined && (typeof item.writingMode !== 'string' || !VALID_WRITING_MODES.has(item.writingMode))) {
            throw new TypeError('Offscreen region.writingMode 无效');
        }
        return {
            bbox: [bbox[0], bbox[1], bbox[2], bbox[3]] as [number, number, number, number],
            source: item.source,
            translation: item.translation,
            ...(item.role !== undefined ? {role: item.role} : {}),
            ...(item.align !== undefined ? {align: item.align as 'left' | 'center' | 'right'} : {}),
            ...(item.skipRender !== undefined ? {skipRender: item.skipRender} : {}),
            ...(item.writingMode !== undefined ? {writingMode: item.writingMode as 'horizontal' | 'vertical'} : {}),
        };
    });
}

export function createImageRoutes(dependencies: OffscreenMessageDependencies): OffscreenRouteMap {
    let removingOcrModels = false;
    let downloadingOcrModels = 0;
    const imageRequests = createCancellableRequestTracker(512);
    const activeImageOperations = imageRequests.active;
    let legacyImageRequestSequence = 0;

    const startImageOperation = (
        message: Record<string, unknown>,
        sendResponse: OffscreenSendResponse,
        operation: (signal: AbortSignal, requestId: string) => Promise<unknown>,
        shape: (result: unknown) => unknown,
    ): void => {
        let requestId: string;
        try {
            if (removingOcrModels) throw new Error('正在清除语言包，请稍后重试');
            requestId = message.requestId === undefined
                ? `legacy-image-${++legacyImageRequestSequence}`
                : requiredRequestId(message.requestId);
            if (imageRequests.consumeCancellation(requestId)) {
                sendResponse({success: false, cancelled: true, requestId, error: '图片 OCR 请求已取消'});
                return;
            }
            if (activeImageOperations.has(requestId)) {
                throw new Error('Offscreen 图片 requestId 正在执行');
            }
        } catch (error) {
            sendResponse({success: false, error: errorMessage(error)});
            return;
        }

        runCancellableRequest(
            activeImageOperations,
            requestId,
            sendResponse,
            '图片 OCR 请求已取消',
            (signal) => operation(signal, requestId),
            shape,
            imageTranslationFailureResponse,
        );
    };

    return bindRouteDisposer({
        FLUENT_READ_IMAGE_FETCH_OFFSCREEN: (message, _sender, sendResponse) => {
            startImageOperation(
                message,
                sendResponse,
                signal => dependencies.fetchImage(requiredImageUrl(message.url), signal),
                (image) => {
                    if (typeof image !== 'string' || !image.startsWith('data:image/')) {
                        throw new Error('远程图片结果无效');
                    }
                    return {success: true, image};
                },
            );
            return true;
        },
        FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN: (message, _sender, sendResponse) => {
            startImageOperation(
                message,
                sendResponse,
                async (signal, requestId) => {
                    const rawOcrEngine = message.ocrEngine;
                    if (rawOcrEngine !== undefined && rawOcrEngine !== 'paddle' && rawOcrEngine !== 'hybrid' && rawOcrEngine !== 'vision') {
                        throw new Error('图片识别方式无效');
                    }
                    const ocrEngine = rawOcrEngine ?? 'paddle';
                    if (message.inferenceBackend !== undefined && message.inferenceBackend !== 'auto' && message.inferenceBackend !== 'cpu') {
                        throw new Error('图片处理后端无效');
                    }
                    const preferRenderPlan = message.preferRenderPlan === undefined
                        ? undefined
                        : requiredBoolean(message.preferRenderPlan, 'preferRenderPlan');
                    const image = message.image === undefined && typeof message.url === 'string' && message.url.trim()
                        ? requiredImage(await dependencies.fetchImage(requiredImageUrl(message.url), signal))
                        : requiredImage(message.image);
                    const extraArgs: [mangaViewport?: ImageViewport, inferenceBackend?: 'auto' | 'cpu', preferRenderPlan?: boolean] = preferRenderPlan !== undefined
                        ? [message.mangaViewport as ImageViewport | undefined, message.inferenceBackend, preferRenderPlan]
                        : message.inferenceBackend !== undefined
                            ? [message.mangaViewport as ImageViewport | undefined, message.inferenceBackend]
                            : message.mangaViewport === undefined ? [] : [message.mangaViewport as ImageViewport];
                    return dependencies.translateImage(
                        image,
                        requiredSourceLanguage(message.sourceLanguage),
                        optionalTitle(message.title),
                        signal,
                        requestId,
                        message.manga === undefined ? false : requiredBoolean(message.manga, 'manga'),
                        ocrEngine,
                        ...extraArgs,
                    );
                },
                (result) => ({...resultRecord(result, '图片翻译'), success: true}),
            );
            return true;
        },
        FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN: (message, _sender, sendResponse) => {
            if (!dependencies.renderPreRecognizedImage) {
                sendResponse({success: false, error: '视觉图片重绘不可用'});
                return true;
            }
            startImageOperation(
                message,
                sendResponse,
                (signal, requestId) => {
                    const image = requiredImage(message.image);
                    const sourceLanguage = requiredSourceLanguage(message.sourceLanguage);
                    const title = optionalTitle(message.title);
                    const manga = message.manga === undefined ? undefined : requiredBoolean(message.manga, 'manga');
                    const preferRenderPlan = message.preferRenderPlan === undefined
                        ? undefined
                        : requiredBoolean(message.preferRenderPlan, 'preferRenderPlan');
                    const regions = parsePreRecognizedRegions(message.regions);
                    return dependencies.renderPreRecognizedImage!({
                        image,
                        regions,
                        sourceLanguage,
                        title,
                        signal,
                        requestId,
                        ...(manga ? {manga: true as const} : {}),
                        ...(manga && message.mangaViewport !== undefined ? {mangaViewport: message.mangaViewport as ImageViewport} : {}),
                        ...(preferRenderPlan !== undefined ? {preferRenderPlan} : {}),
                    });
                },
                (result) => ({...resultRecord(result, '视觉识别图片重绘'), success: true}),
            );
            return true;
        },
        FLUENT_READ_AREA_TRANSLATE_OFFSCREEN: (message, _sender, sendResponse) => {
            startImageOperation(
                message,
                sendResponse,
                (signal, requestId) => {
                    if (message.inferenceBackend !== undefined && message.inferenceBackend !== 'auto' && message.inferenceBackend !== 'cpu') {
                        throw new Error('图片处理后端无效');
                    }
                    const translateArea = dependencies.translateArea as (
                        image: string,
                        sourceLanguage: string,
                        title: string,
                        selection: ReturnType<typeof parseSelection>,
                        signal: AbortSignal,
                        requestId: string,
                        inferenceBackend?: 'auto' | 'cpu',
                    ) => Promise<unknown>;
                    const image = requiredImage(message.image);
                    const sourceLanguage = requiredSourceLanguage(message.sourceLanguage);
                    const title = optionalTitle(message.title);
                    const selection = parseSelection(message.selection);
                    return message.inferenceBackend === undefined
                        ? translateArea(image, sourceLanguage, title, selection, signal, requestId)
                        : translateArea(image, sourceLanguage, title, selection, signal, requestId, message.inferenceBackend);
                },
                (result) => ({...resultRecord(result, '区域翻译'), success: true}),
            );
            return true;
        },
        FLUENT_READ_AREA_CROP_OFFSCREEN: (message, _sender, sendResponse) => {
            if (!dependencies.cropArea) { sendResponse({success: false, error: '区域裁剪不可用'}); return true; }
            startImageOperation(
                message,
                sendResponse,
                (signal, requestId) => dependencies.cropArea!(
                    requiredImage(message.image),
                    parseSelection(message.selection),
                    signal,
                    requestId,
                ),
                (result) => ({...resultRecord(result, '区域裁剪'), success: true}),
            );
            return true;
        },
        [OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE]: (message, _sender, sendResponse) => {
            cancelRequest(activeImageOperations, message, sendResponse, imageRequests.rememberCancellation);
            return true;
        },
        FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN: (message, _sender, sendResponse) => {
            respondWith(async () => {
                if (!dependencies.removeOcrLanguages) throw new Error('语言包清除不可用');
                if (activeImageOperations.size || removingOcrModels || downloadingOcrModels > 0) throw new Error('图片识别正在运行，请完成后再清除语言包');
                removingOcrModels = true;
                try { await dependencies.removeOcrLanguages(parseOcrLanguages(message.languages)); }
                finally { removingOcrModels = false; }
            }, sendResponse, () => ({success: true}));
            return true;
        },
        FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN: (_message, _sender, sendResponse) => {
            respondWith(async () => {
                if (!dependencies.mangaModelStatus) throw new Error('漫画识别模型管理不可用');
                return dependencies.mangaModelStatus();
            }, sendResponse, result => ({...resultRecord(result, '漫画模型状态'), success: true}));
            return true;
        },
        FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN: (_message, _sender, sendResponse) => {
            respondWith(async () => {
                if (!dependencies.removeMangaModels) throw new Error('漫画识别模型管理不可用');
                if (activeImageOperations.size || removingOcrModels || downloadingOcrModels > 0) throw new Error('图片识别正在运行，请完成后再清除语言包');
                removingOcrModels = true;
                try { await dependencies.removeMangaModels(); }
                finally { removingOcrModels = false; }
            }, sendResponse, () => ({success: true}));
            return true;
        },
        FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN: (message, _sender, sendResponse) => {
            respondWith(async () => {
                if (removingOcrModels) throw new Error('正在清除语言包，请稍后重试');
                downloadingOcrModels += 1;
                try { await dependencies.downloadOcrLanguages(parseOcrLanguages(message.languages)); }
                finally { downloadingOcrModels -= 1; }
            }, sendResponse, () => ({success: true}));
            return true;
        },
    }, () => {
        imageRequests.dispose();
    });
}
