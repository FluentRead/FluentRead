/**
 * @file src/app/background/imageTranslationRuntime.ts
 * 文件职责：为图片翻译装配当前服务、OCR 资源、可信图片来源及共享翻译端口。
 * 主要内容：沿用用户 AI 上下文开关，区分真正的原生多文本批译与提示词型 AI 多段协议，按直连模型或组合中的可用 AI 成员决定是否附带同图邻文；连接既有语言仓库、Offscreen 和进度端口，按当前配置读取图片推理后端。
 * 模块边界：仅注入依赖，不处理 OCR、邻文内容、供应商协议或缓存；消息生命周期由 messageRuntime 和图片 feature 管理。
 */
import {config} from '@/src/services/config/store';
import {translateWithCache} from '@/src/app/translation/runtime';
import {services, servicesType} from '@/src/core/config/catalog';
import {getFeatureModelById, getFeatureModelOverrideById} from '@/src/core/config/featureServices';
import {hasCompositeTranslationAIContext} from '@/src/core/config/compositeTranslation';
import {supportsNativeTranslationBatch, supportsTranslationBatch} from '@/src/services/translation/capabilities';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {localInferenceLimits} from '@/src/shared/onnx/resources';
import {createImageTranslationBackgroundHandlers, type ImageOcrLanguageRepository} from './handlers/imageTranslation';
import {
    createVisionLlmOcrBridge,
    encodeVisionUploadJpeg,
    imageTranslationOffscreenAdapter,
    imageTranslationProgressTransport,
    imageTranslationSourceTransport,
} from '@/src/features/image-translation/background';

const DATA_URL_BASE64_RE = /^data:([^;,]+);base64,(.+)$/su;

function createVisionAbortError(): Error {
    const error = new Error('AI 视觉翻译请求已取消');
    error.name = 'AbortError';
    return error;
}

export async function encodeVisionUploadInBackground(
    image: string,
    options: {readonly maxSide: number; readonly quality: number; readonly mimeType: 'image/jpeg'},
    signal?: AbortSignal,
): Promise<{readonly dataUrl: string; readonly width?: number; readonly height?: number; readonly sourceWidth?: number; readonly sourceHeight?: number}> {
    if (signal?.aborted) throw createVisionAbortError();
    if (typeof globalThis.createImageBitmap !== 'function' || typeof globalThis.OffscreenCanvas === 'undefined') {
        return {dataUrl: image};
    }
    const match = DATA_URL_BASE64_RE.exec(image);
    if (!match) return {dataUrl: image};
    let bitmap: ImageBitmap | undefined;
    try {
        const binary = atob(match[2]);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        bitmap = await globalThis.createImageBitmap(new Blob([bytes], {type: match[1]}));
        if (signal?.aborted) throw createVisionAbortError();
        const encoded = await encodeVisionUploadJpeg(bitmap, bitmap.width, bitmap.height, {
            maxSide: options.maxSide,
            quality: options.quality,
        });
        return {
            dataUrl: encoded.dataUrl,
            width: encoded.width,
            height: encoded.height,
            sourceWidth: bitmap.width,
            sourceHeight: bitmap.height,
        };
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        return {dataUrl: image};
    } finally {
        bitmap?.close();
    }
}

export function createImageTranslationRuntime(languages: ImageOcrLanguageRepository) {
    const getImageService = () => config.imageTranslationService || config.service;
    const isPrivacyImageAllowed = () => config.privacyProtection?.enabled !== true;
    const isPromptBasedImageService = (service: string) => servicesType.isUseAIContext(
        service,
        getFeatureModelById(config, 'image', service),
    );
    const visionOcrBridge = createVisionLlmOcrBridge({
        getConfig: () => config,
        getService: getImageService,
        getModel: service => getFeatureModelById(config, 'image', service),
        getModelVisionOverrides: () => config.modelVision,
        isPrivacyImageAllowed,
        translateWithImage: translateWithCache,
        encodeImage: encodeVisionUploadInBackground,
    });
    return createImageTranslationBackgroundHandlers({
        assertLanguagesDownloaded: languages.assertDownloaded, getDownloadedLanguages: languages.getDownloaded,
        ...imageTranslationOffscreenAdapter, ...imageTranslationSourceTransport,
        translateTexts: translateWithCache,
        getTranslationService: getImageService,
        getTranslationModel: (service) => getFeatureModelOverrideById(config, 'image', service) || undefined,
        getGlossaryConfig: () => config,
        getImageOcrEngine: () => config.imageTranslationOcrEngine,
        getImageInferenceBackend: () => config.imageTranslationInferenceBackend,
        isPrivacyImageAllowed,
        getWasmThreads: () => (browserCapabilities.offscreenDocument ? localInferenceLimits().threads : 1),
        isCrossOriginIsolated: () => globalThis.crossOriginIsolated === true,
        isVisionOcrConfigured: visionOcrBridge.isVisionAvailable,
        translateWithVision: visionOcrBridge.translateStructured,
        supportsBatchTranslation: supportsTranslationBatch,
        supportsNativeBatch: service => supportsNativeTranslationBatch(service)
            || service === services.freeTranslation
            || service === services.localTranslation,
        supportsAIMultiSegment: isPromptBasedImageService,
        isTextContextEnabled: service => config.enableAIContext && (isPromptBasedImageService(service)
            || hasCompositeTranslationAIContext(config, service)),
        markLanguagesDownloaded: languages.markDownloaded, markLanguagesRemoved: languages.markRemoved,
        ...imageTranslationProgressTransport,
    });
}

