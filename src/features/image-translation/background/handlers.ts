/**
 * @file src/features/image-translation/background/handlers.ts
 * 图片与漫画的后端偏好仅从后台当前配置读取，并随已有可取消任务发送。
 * 文件职责：定义跨域图片读取、整图翻译、文本批译、阶段进度、取消和语言包下载后台消息，并编排各项后台 handler 的入口分发。
 * 主要内容：组合任务取消登记表、OCR 语言包串行下载/移除队列及文本翻译流水线；单图与漫画统一走 PaddleOCR ONNX 识别链路并透传推理后端配置；将结构化错误与阶段进度转发给对应标签页。
 * 模块边界：可选漫画可见范围保留原值交给最终绘制端校验，不把异常空值降为缺省；本文件只负责协议入口与用例编排，不直接运行 OCR、Canvas、网络 fetch 或 Offscreen；参数校验归 operationRegistry，文本批译流水线归 imageTextTranslator。
 */
import {normalizeRemoteImageUrl} from '../core/remoteImage';
import type {ImageViewport} from '@/src/shared/image/types';
import {getGlossaryScopeReason} from '@/src/core/glossary';
import {imageTranslationFailureCode, imageTranslationFailureResponse} from '../failure';
import {IMAGE_PROGRESS_MESSAGE_TYPE, isImageTranslationStage, normalizeImageProgress, type ImageTranslationStage} from '../progress';
import {getUnsupportedLocalOcrLanguageLabel, type ImageOcrLanguageCode, type ImageOcrDownloadState} from '@/src/features/image-translation/ocrLanguages';
import {routeImageTranslationTier, type ImageComplexityHints, type ImageOcrEngineMode} from '../cloud/hybridRouter';
import {buildUnlocalizedVisionFallback, VisionUnlocalizedResponseError} from '../cloud/visionParser';
import {DEFAULT_VISION_TIMEOUT_MS, type VisionEngineResult} from '../cloud/visionEngine';
import type {VisionGlossaryHint} from '../cloud/visionPrompt';
import type {ImageBox} from '../core/sceneIr';
import {isImageReferrerEligible, isRemoteImageForbiddenError, resolveFallbackImageReferrer} from './pixivImageReferrer';
import type {VisionStructuredTranslateRequest} from './visionOcrBridge';
import {
    IMAGE_OPERATION_TIMEOUT_MS,
    createImageOperationRegistry,
    parseDataImage,
    parseObjectResult,
    parseOcrLanguages,
    parseOptionalTitle,
    parseRequestId,
    parseRequiredString,
    parseTexts,
    type ImageOperationMessage,
    type ImageOperationOptions,
    type ImageOperationRegistry,
} from './operationRegistry';
import {
    IMAGE_TEXT_TRANSLATION_TIMEOUT_MS,
    IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
    parseImagePromptPageContext,
    translateImageTexts,
    type ImageTextTranslationDependencies,
    type ImageTranslateTextsMessage,
} from './imageTextTranslator';

export {
    IMAGE_OPERATION_TIMEOUT_MS,
    IMAGE_TEXT_TRANSLATION_TIMEOUT_MS,
    IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
    createImageOperationRegistry,
    type ImageOperationMessage,
    type ImageOperationOptions,
    type ImageOperationRegistry,
    type ImageTranslateTextsMessage,
};

export const IMAGE_TRANSLATE_MESSAGE_TYPE = 'fluentReadImageTranslate' as const;
export const IMAGE_OCR_DOWNLOAD_MESSAGE_TYPE = 'fluentReadImageOcrDownload' as const;
export const IMAGE_CANCEL_MESSAGE_TYPE = 'fluentReadImageCancel' as const;
export const IMAGE_FETCH_MESSAGE_TYPE = 'fluentReadImageFetch' as const;

export interface ImageTranslateMessage {
    manga?: unknown;
    mangaViewport?: ImageViewport;
    ocrEngine?: unknown;
    type: typeof IMAGE_TRANSLATE_MESSAGE_TYPE;
    image?: unknown;
    srcUrl?: unknown;
    sourceAuth?: unknown;
    sourceLanguage?: unknown;
    title?: unknown;
    pageContext?: unknown;
    forceRetranslate?: unknown;
    bypassTranslationCache?: unknown;
    preferRenderPlan?: unknown;
    complexity?: unknown;
    anchorBoxes?: unknown;
    requestId?: unknown;
    timeoutMs?: unknown;
}

export interface ImageCancelMessage {
    type: typeof IMAGE_CANCEL_MESSAGE_TYPE;
    requestId?: unknown;
}

export interface ImageOcrDownloadMessage {
    type: typeof IMAGE_OCR_DOWNLOAD_MESSAGE_TYPE | 'fluentReadImageOcrRemove';
    languages?: unknown;
}

export interface ImageFetchMessage {
    type: typeof IMAGE_FETCH_MESSAGE_TYPE;
    url?: unknown;
    requestId?: unknown;
    timeoutMs?: unknown;
}

export interface ImageProgressContext {readonly sender?: {readonly tab?: {readonly id?: number; readonly incognito?: boolean}; readonly frameId?: number; readonly url?: string}}
export interface ImageProgressMessage {type: typeof IMAGE_PROGRESS_MESSAGE_TYPE; requestId?: unknown; stage?: unknown; progress?: unknown}

export type ImageTranslationBackgroundMessage =
    | {type: 'fluentReadImageOcrStatus'}
    | {type: 'fluentReadMangaModelStatus' | 'fluentReadMangaModelRemove'}
    | ImageProgressMessage
    | ImageTranslateMessage
    | ImageTranslateTextsMessage
    | ImageOcrDownloadMessage
    | ImageFetchMessage
    | ImageCancelMessage;

export interface PreRecognizedImageRegionPayload {
    readonly bbox: [number, number, number, number];
    readonly source: string;
    readonly translation: string;
    readonly role?: string;
    readonly align?: 'left' | 'center' | 'right';
    readonly skipRender?: boolean;
    readonly writingMode?: 'horizontal' | 'vertical';
}

export interface ImageTranslationTranslateOptions extends ImageOperationOptions {
    readonly manga?: true;
    readonly mangaViewport?: ImageViewport;
    readonly ocrEngine?: 'paddle' | 'hybrid' | 'vision';
    readonly inferenceBackend?: 'auto' | 'cpu';
    readonly preferRenderPlan?: boolean;
    readonly url?: string;
    readonly sourceAuth?: unknown;
}

export interface ImageTranslationBackgroundDependencies extends ImageTextTranslationDependencies {
    readonly getImageOcrEngine?: () => 'tesseract' | 'paddle' | 'hybrid' | 'vision';
    readonly getImageInferenceBackend?: () => 'auto' | 'cpu';
    readonly isPrivacyImageAllowed?: () => boolean;
    readonly getWasmThreads?: () => number;
    readonly isCrossOriginIsolated?: () => boolean;
    readonly isVisionOcrConfigured?: () => boolean;
    readonly translateWithVision?: (image: string, options: VisionStructuredTranslateRequest) => Promise<VisionEngineResult>;
    readonly renderPreRecognizedImage?: (
        image: string,
        regions: PreRecognizedImageRegionPayload[],
        sourceLanguage: string,
        title: string,
        options?: ImageTranslationTranslateOptions,
    ) => Promise<unknown>;
    readonly cancelOperation?: (requestId: string) => Promise<boolean | void> | boolean | void;
    readonly getMangaModelStatus?: () => Promise<{ready: boolean; bytes: number; inpaintingReady: boolean; segmentationReady?: boolean}>;
    readonly removeMangaModels?: () => Promise<void>;
    readonly assertLanguagesDownloaded?: (sourceLanguage: string) => Promise<void>;
    readonly translateImage: (
        image: string,
        sourceLanguage: string,
        title: string,
        options: ImageTranslationTranslateOptions,
    ) => Promise<unknown>;
    readonly fetchImage: (url: string, options: ImageOperationOptions) => Promise<unknown>;
    readonly assertImageSource?: (url: string, options: ImageOperationOptions, context: ImageProgressContext) => Promise<void>;
    readonly removeLanguages?: (languages: ImageOcrLanguageCode[]) => Promise<void>;
    readonly markLanguagesRemoved?: (languages: ImageOcrLanguageCode[]) => Promise<ImageOcrLanguageCode[]>;
    readonly getDownloadedLanguages?: () => Promise<ImageOcrLanguageCode[]>;
    readonly downloadLanguages: (languages: ImageOcrLanguageCode[]) => Promise<void>;
    readonly markLanguagesDownloaded: (languages: ImageOcrLanguageCode[]) => Promise<ImageOcrLanguageCode[]>;
    readonly sendProgress?: (context: ImageProgressContext, message: {type: typeof IMAGE_PROGRESS_MESSAGE_TYPE; requestId: string; stage: ImageTranslationStage; progress?: number}) => Promise<void>;
    readonly isOffscreenSender?: (context: ImageProgressContext) => boolean;
}

export interface ImageTranslationBackgroundHandler<TMessage extends ImageTranslationBackgroundMessage> {
    readonly type: TMessage['type'];
    handle(message: TMessage, context?: ImageProgressContext): Promise<unknown>;
}

function normalizeImageOcrEngine(raw: unknown): ImageOcrEngineMode {
    if (raw === 'paddle' || raw === 'tesseract') return 'paddle';
    if (raw === 'vision') return 'vision';
    return 'hybrid';
}

function parseComplexityHints(raw: unknown): ImageComplexityHints | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    const hints: {
        denseDocument?: boolean;
        isDiagram?: boolean;
        logoHeavy?: boolean;
        lowConfidenceOcr?: boolean;
        ocrConfidence?: number;
        hasAnchorBoxes?: boolean;
        regionCount?: number;
    } = {};
    if (typeof record.denseDocument === 'boolean') hints.denseDocument = record.denseDocument;
    if (typeof record.isDiagram === 'boolean') hints.isDiagram = record.isDiagram;
    if (typeof record.logoHeavy === 'boolean') hints.logoHeavy = record.logoHeavy;
    if (typeof record.lowConfidenceOcr === 'boolean') hints.lowConfidenceOcr = record.lowConfidenceOcr;
    if (typeof record.ocrConfidence === 'number' && Number.isFinite(record.ocrConfidence)) {
        hints.ocrConfidence = record.ocrConfidence;
    }
    if (typeof record.hasAnchorBoxes === 'boolean') hints.hasAnchorBoxes = record.hasAnchorBoxes;
    if (typeof record.regionCount === 'number' && Number.isFinite(record.regionCount) && record.regionCount >= 0) {
        hints.regionCount = record.regionCount;
    }
    return Object.keys(hints).length > 0 ? hints : undefined;
}

function parseAnchorBoxes(raw: unknown): ImageBox[] | undefined {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const boxes: ImageBox[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const candidate = item as Record<string, unknown>;
        const {x0, y0, x1, y1} = candidate;
        if (typeof x0 === 'number' && Number.isFinite(x0)
            && typeof y0 === 'number' && Number.isFinite(y0)
            && typeof x1 === 'number' && Number.isFinite(x1)
            && typeof y1 === 'number' && Number.isFinite(y1)
            && x0 < x1 && y0 < y1) {
            boxes.push({x0, y0, x1, y1});
        }
    }
    return boxes.length > 0 ? boxes : undefined;
}

function extractLocalAnchorBoxes(localResult: object): ImageBox[] {
    const record = localResult as {anchorBoxes?: unknown; lines?: unknown};
    const explicit = parseAnchorBoxes(record.anchorBoxes);
    if (explicit) return explicit;
    if (!Array.isArray(record.lines)) return [];
    return parseAnchorBoxes(record.lines.map(line => (
        line && typeof line === 'object' ? (line as {bbox?: unknown}).bbox : undefined
    ))) ?? [];
}

const MAX_VISION_GLOSSARY_HINTS = 24;

function collectVisionGlossaryHints(
    glossaryConfig: ReturnType<NonNullable<ImageTranslationBackgroundDependencies['getGlossaryConfig']>> | undefined,
    sourceLanguage: string,
    targetLanguage: string,
    pageUrl: string | undefined,
): VisionGlossaryHint[] | undefined {
    if (!glossaryConfig?.glossaryEnabled || !glossaryConfig.glossaryLibraries.length) return undefined;
    const seen = new Set<string>();
    const hints: VisionGlossaryHint[] = [];
    const scopeContext = {text: '', sourceLanguage, targetLanguage, pageUrl};
    for (const library of glossaryConfig.glossaryLibraries) {
        if (getGlossaryScopeReason(library, scopeContext) !== 'eligible') continue;
        for (const entry of library.entries) {
            const source = entry.source.trim();
            if (!source) continue;
            const key = source.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            hints.push({source, target: entry.target.trim() || source});
            if (hints.length >= MAX_VISION_GLOSSARY_HINTS) return hints;
        }
    }
    return hints.length > 0 ? hints : undefined;
}

/** 创建图片 OCR/翻译/取消/语言包下载 handlers。 */
export function createImageTranslationBackgroundHandlers(
    dependencies: ImageTranslationBackgroundDependencies,
): ImageTranslationBackgroundHandler<ImageTranslationBackgroundMessage>[] {
    const operationRegistry = createImageOperationRegistry('image');
    const textOperationRegistry = createImageOperationRegistry('image-text');
    const progressOwners = new Map<string, {context: ImageProgressContext}>();
    const activeRequestContexts = new Map<string, {bypassCache: boolean; pageContext?: unknown}>();

    // 语言包任务属于后台而非设置组件，关闭/重开设置仍可恢复真实排队状态。
    const modelStates = new Map<ImageOcrLanguageCode, ImageOcrDownloadState>();
    const pendingDownloads = new Map<ImageOcrLanguageCode, Promise<ImageOcrLanguageCode[]>>();
    let modelMutationTail: Promise<unknown> = Promise.resolve();
    const mutateModels = <T>(operation: () => Promise<T>): Promise<T> => {
        const result = modelMutationTail.then(operation, operation);
        modelMutationTail = result.then(() => undefined, () => undefined);
        return result;
    };
    const downloadOne = (language: ImageOcrLanguageCode): Promise<ImageOcrLanguageCode[]> => {
        const existing = pendingDownloads.get(language);
        if (existing) return existing;
        modelStates.set(language, {phase: 'queued'});
        const pending = mutateModels(async () => {
            try {
                const downloaded = await dependencies.getDownloadedLanguages?.();
                if (downloaded?.includes(language)) {
                    modelStates.delete(language);
                    return downloaded;
                }
                modelStates.set(language, {phase: 'downloading'});
                await dependencies.downloadLanguages([language]);
                // 每个包单独落库，后续失败不会丢失已完成的进度。
                const languages = await dependencies.markLanguagesDownloaded([language]);
                modelStates.delete(language);
                return languages;
            } catch (error) {
                if (pendingDownloads.get(language) === pending) {
                    modelStates.set(language, {phase: 'error', error: error instanceof Error ? error.message : String(error)});
                }
                throw error;
            }
        }).finally(() => {
            if (pendingDownloads.get(language) === pending) pendingDownloads.delete(language);
        });
        pendingDownloads.set(language, pending);
        return pending;
    };
    return [
        {
            type: 'fluentReadMangaModelStatus',
            async handle() {
                if (!dependencies.getMangaModelStatus) throw new Error('漫画识别模型管理不可用');
                return {success: true, ...await dependencies.getMangaModelStatus()};
            },
        },
        {
            type: 'fluentReadMangaModelRemove',
            async handle() {
                if (!dependencies.removeMangaModels) throw new Error('漫画识别模型管理不可用');
                await dependencies.removeMangaModels();
                return {success: true};
            },
        },
        {
            type: 'fluentReadImageOcrStatus',
            async handle() {
                const languages = await dependencies.getDownloadedLanguages?.() ?? [];
                return {success: true, languages, states: Object.fromEntries(modelStates)};
            },
        },
        {
            type: IMAGE_PROGRESS_MESSAGE_TYPE,
            async handle(message: ImageProgressMessage, context: ImageProgressContext = {}) {
                if (!dependencies.isOffscreenSender?.(context) || !isImageTranslationStage(message.stage)) return {success: false};
                const requestId = parseRequestId(message.requestId);
                const owner = progressOwners.get(requestId);
                if (owner) await dependencies.sendProgress?.(owner.context, {type: IMAGE_PROGRESS_MESSAGE_TYPE, requestId, stage: message.stage, progress: normalizeImageProgress(message.progress)});
                return {success: true};
            },
        },
        {
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            async handle(message: ImageTranslateMessage, context: ImageProgressContext = {}) {
                const hasInlineImage = message.image !== undefined && message.image !== '';
                const hasDirectUrl = !hasInlineImage && typeof message.srcUrl === 'string' && message.srcUrl.trim().length > 0;
                const image = hasInlineImage ? parseDataImage(message.image) : (hasDirectUrl ? '' : parseDataImage(message.image));
                const srcUrl = hasDirectUrl ? normalizeRemoteImageUrl(message.srcUrl as string) : undefined;
                const sourceLanguage = parseRequiredString(message.sourceLanguage, 'sourceLanguage');
                const rawTitle = parseOptionalTitle(message.title);
                const pageContext = parseImagePromptPageContext(message.pageContext, rawTitle, message.manga === true);
                const title = rawTitle || pageContext.title || '';
                const bypassCache = message.forceRetranslate === true || message.bypassTranslationCache === true;
                const preferRenderPlan = message.preferRenderPlan === true ? true : undefined;
                if (message.manga !== undefined && typeof message.manga !== 'boolean') throw new TypeError('漫画翻译模式无效');
                try {
                    const result = parseObjectResult(
                        await operationRegistry.run(message, async (options) => {
                            textOperationRegistry.clearCancellation(options.requestId);
                            const now = dependencies.now ?? (() => performance.now());
                            const deadline = now() + options.timeoutMs;
                            const remainingTimeoutMs = () => Math.min(options.timeoutMs, Math.max(1, Math.ceil(deadline - now())));
                            const progressOwner = {context};
                            const requestContext = {bypassCache, pageContext: message.pageContext};
                            progressOwners.set(options.requestId, progressOwner);
                            activeRequestContexts.set(options.requestId, requestContext);
                            const clearProgressOwner = () => {
                                if (progressOwners.get(options.requestId) === progressOwner) progressOwners.delete(options.requestId);
                                if (activeRequestContexts.get(options.requestId) === requestContext) activeRequestContexts.delete(options.requestId);
                            };
                            options.signal.addEventListener('abort', clearProgressOwner, {once: true});
                            try {
                                if (srcUrl && dependencies.assertImageSource) {
                                    const authOptions = typeof message.sourceAuth === 'string' && message.sourceAuth.trim()
                                        ? {...options, requestId: message.sourceAuth}
                                        : options;
                                    await dependencies.assertImageSource(message.srcUrl as string, authOptions, context);
                                    if (options.signal.aborted) throw Object.assign(new Error('图片读取已取消'), {name: 'AbortError'});
                                }
                                const requestedEngine = message.ocrEngine === 'paddle'
                                    || message.ocrEngine === 'hybrid'
                                    || message.ocrEngine === 'vision'
                                    || message.ocrEngine === 'auto'
                                    ? normalizeImageOcrEngine(message.ocrEngine)
                                    : normalizeImageOcrEngine(dependencies.getImageOcrEngine?.());
                                const visionReady = Boolean(dependencies.isVisionOcrConfigured?.() && dependencies.translateWithVision);
                                const privacyAllowed = dependencies.isPrivacyImageAllowed?.() ?? true;
                                const glossaryConfig = dependencies.getGlossaryConfig?.();
                                const targetLanguage = glossaryConfig?.to || 'zh-Hans';
                                const privateContext = context.sender?.tab?.incognito === true;
                                const complexity = parseComplexityHints(message.complexity);
                                const crossOriginIsolated = dependencies.isCrossOriginIsolated
                                    ? dependencies.isCrossOriginIsolated()
                                    : (typeof globalThis.crossOriginIsolated === 'boolean' ? globalThis.crossOriginIsolated : undefined);
                                const routeInput = {
                                    mode: requestedEngine,
                                    visionReady,
                                    privacyAllowed,
                                    sourceLanguage,
                                    targetLanguage,
                                    ...(dependencies.getWasmThreads ? {wasmThreads: dependencies.getWasmThreads()} : {}),
                                    ...(crossOriginIsolated !== undefined ? {crossOriginIsolated} : {}),
                                };
                                const decision = routeImageTranslationTier({
                                    ...routeInput,
                                    ...(complexity ? {complexity} : {}),
                                });
                                const messageAnchors = parseAnchorBoxes(message.anchorBoxes);
                                if (requestedEngine === 'vision' && !visionReady) {
                                    throw new Error('当前图片翻译服务模型不支持 AI 视觉识图，请先配置支持识图的 AI 模型或切回本地识别');
                                }
                                const unsupportedLocal = getUnsupportedLocalOcrLanguageLabel(sourceLanguage);
                                let fetchedImage = '';
                                const ensureFetchedImage = async (forceReferrer = false): Promise<string> => {
                                    if (!fetchedImage) {
                                        const fetched = await dependencies.fetchImage(srcUrl!, {
                                            ...options,
                                            timeoutMs: remainingTimeoutMs(),
                                            ...(context.sender?.url ? {documentUrl: context.sender.url} : {}),
                                            ...(forceReferrer ? {forceReferrer: true} : {}),
                                        });
                                        fetchedImage = parseDataImage(fetched);
                                    }
                                    return fetchedImage;
                                };
                                let visionAttempted = false;
                                const tryVisionTranslate = async (
                                    anchorBoxes: readonly ImageBox[] | undefined,
                                    capForLocalFallback: boolean,
                                ): Promise<{rendered?: Record<string, unknown>; error?: unknown}> => {
                                    visionAttempted = true;
                                    let visionImage = image;
                                    try {
                                        if (!visionImage && srcUrl) {
                                            visionImage = await ensureFetchedImage();
                                        }
                                        const visionGlossary = collectVisionGlossaryHints(
                                            glossaryConfig,
                                            sourceLanguage,
                                            targetLanguage,
                                            context.sender?.url,
                                        );
                                        const visionTimeoutMs = capForLocalFallback
                                            ? Math.min(remainingTimeoutMs(), DEFAULT_VISION_TIMEOUT_MS)
                                            : remainingTimeoutMs();
                                        const visionResult = await dependencies.translateWithVision!(visionImage, {
                                            sourceLanguage,
                                            targetLanguage,
                                            profile: message.manga ? 'manga' : 'image',
                                            mode: 'translate',
                                            ...(anchorBoxes?.length ? {anchorBoxes} : {}),
                                            pageTitle: pageContext.title,
                                            imgAlt: pageContext.alt,
                                            figcaption: pageContext.figcaption,
                                            surroundingContext: pageContext.surroundingContext,
                                            ...(visionGlossary ? {glossary: visionGlossary} : {}),
                                            ...(privateContext ? {privateContext: true} : {}),
                                            bypassCache,
                                            allowPrivacyImageInput: privacyAllowed,
                                            signal: options.signal,
                                            timeoutMs: visionTimeoutMs,
                                            requestId: options.requestId,
                                        });
                                        if (visionResult.regions.length > 0 && dependencies.renderPreRecognizedImage) {
                                            const rendered = parseObjectResult(await dependencies.renderPreRecognizedImage(
                                                visionImage,
                                                visionResult.regions.map(region => ({
                                                    bbox: [region.bbox[0], region.bbox[1], region.bbox[2], region.bbox[3]] as [number, number, number, number],
                                                    source: region.source,
                                                    translation: region.translation,
                                                    role: region.role,
                                                    align: region.align,
                                                    skipRender: region.skipRender,
                                                    ...(region.writingMode ? {writingMode: region.writingMode} : {}),
                                                })),
                                                sourceLanguage,
                                                title,
                                                {
                                                    ...options,
                                                    timeoutMs: remainingTimeoutMs(),
                                                    ...(message.manga === true ? {manga: true as const} : {}),
                                                    ...(message.manga === true && message.mangaViewport !== undefined ? {mangaViewport: message.mangaViewport} : {}),
                                                    ...(preferRenderPlan ? {preferRenderPlan: true} : {}),
                                                },
                                            ), '视觉识别图片重绘');
                                            return {
                                                rendered: {
                                                    ...rendered,
                                                    ocrProvider: 'vision-llm',
                                                    renderSkipped: false,
                                                    ...(anchorBoxes?.length ? {routingTier: 'hybrid-b' as const} : {}),
                                                },
                                            };
                                        }
                                        return {};
                                    } catch (error) {
                                        if (options.signal.aborted) throw error;
                                        if (error instanceof VisionUnlocalizedResponseError) {
                                            const fallback = buildUnlocalizedVisionFallback(error.rawText, message.manga === true);
                                            if (fallback) return {rendered: {...fallback}};
                                        }
                                        return {error};
                                    }
                                };
                                const canFallbackLocally = requestedEngine === 'hybrid' && !unsupportedLocal;
                                if (decision.tier === 'vision' && dependencies.translateWithVision) {
                                    const attempt = await tryVisionTranslate(undefined, canFallbackLocally);
                                    if (attempt.rendered) return attempt.rendered;
                                    if (unsupportedLocal) {
                                        if (attempt.error) throw attempt.error;
                                        throw new Error(`AI 视觉识图未返回可用区域，且本地 PaddleOCR 暂不支持${unsupportedLocal}文字识别`);
                                    }
                                } else if (decision.tier === 'hybrid-b' && messageAnchors && dependencies.translateWithVision) {
                                    const attempt = await tryVisionTranslate(messageAnchors, canFallbackLocally);
                                    if (attempt.rendered) return attempt.rendered;
                                }
                                let localImage = image || fetchedImage;
                                if (!localImage && srcUrl && isImageReferrerEligible(srcUrl, context.sender?.url)) {
                                    localImage = await ensureFetchedImage();
                                }
                                const useDirectUrl = !localImage && Boolean(srcUrl);
                                const inferenceBackend = dependencies.getImageInferenceBackend?.();
                                const scopedOptions: ImageTranslationTranslateOptions = {
                                    ...options,
                                    timeoutMs: remainingTimeoutMs(),
                                    ...(message.manga ? {manga: true as const} : {}),
                                    ocrEngine: 'paddle' as const,
                                    ...(inferenceBackend ? {inferenceBackend} : {}),
                                    ...(message.mangaViewport !== undefined ? {mangaViewport: message.mangaViewport} : {}),
                                    ...(preferRenderPlan ? {preferRenderPlan: true} : {}),
                                    ...(useDirectUrl ? {url: srcUrl} : {}),
                                    ...(useDirectUrl && message.sourceAuth !== undefined ? {sourceAuth: message.sourceAuth} : {}),
                                };
                                let localResult: unknown;
                                try {
                                    localResult = await dependencies.translateImage(localImage, sourceLanguage, title, scopedOptions);
                                } catch (error) {
                                    if (!useDirectUrl || !srcUrl || options.signal.aborted
                                        || !isRemoteImageForbiddenError(error)
                                        || !resolveFallbackImageReferrer(srcUrl, context.sender?.url)) {
                                        throw error;
                                    }
                                    localImage = await ensureFetchedImage(true);
                                    const {url: _omitUrl, sourceAuth: _omitSourceAuth, ...retryOptions} = scopedOptions;
                                    localResult = await dependencies.translateImage(localImage, sourceLanguage, title, {
                                        ...retryOptions,
                                        timeoutMs: remainingTimeoutMs(),
                                    });
                                }
                                const isSameTargetUnchanged = Boolean(
                                    localResult && typeof localResult === 'object'
                                    && (localResult as {unchangedReason?: unknown}).unchangedReason === 'same-target-language',
                                );
                                if (!visionAttempted && !isSameTargetUnchanged && requestedEngine === 'hybrid' && visionReady && privacyAllowed
                                    && dependencies.translateWithVision && localResult && typeof localResult === 'object') {
                                    const ocrConfidence = (localResult as {ocrConfidence?: unknown}).ocrConfidence;
                                    const hasConfidence = typeof ocrConfidence === 'number' && Number.isFinite(ocrConfidence);
                                    const localAnchors = extractLocalAnchorBoxes(localResult);
                                    if (hasConfidence || localAnchors.length > 0) {
                                        const fallbackDecision = routeImageTranslationTier({
                                            ...routeInput,
                                            complexity: {
                                                ...complexity,
                                                ...(hasConfidence ? {ocrConfidence} : {}),
                                                ...(localAnchors.length > 0 ? {hasAnchorBoxes: true, regionCount: localAnchors.length} : {}),
                                            },
                                        });
                                        if (fallbackDecision.tier === 'hybrid-b') {
                                            const attempt = await tryVisionTranslate(localAnchors, true);
                                            if (attempt.rendered) return attempt.rendered;
                                        } else if (fallbackDecision.tier === 'vision') {
                                            const attempt = await tryVisionTranslate(undefined, true);
                                            if (attempt.rendered) return attempt.rendered;
                                        }
                                    }
                                }
                                return localResult;
                            } finally {
                                clearProgressOwner();
                                options.signal.removeEventListener('abort', clearProgressOwner);
                            }
                        }),
                        '图片翻译',
                    );
                    return {success: true, ...result};
                } catch (error) {
                    if (!imageTranslationFailureCode(error)) throw error;
                    return imageTranslationFailureResponse(error);
                }
            },
        },
        {
            type: IMAGE_FETCH_MESSAGE_TYPE,
            async handle(message: ImageFetchMessage, context: ImageProgressContext = {}) {
                const source = parseRequiredString(message.url, 'url');
                const url = normalizeRemoteImageUrl(source);
                const image = await operationRegistry.run(message, async options => {
                    if (!dependencies.assertImageSource) throw new Error('图片来源未授权');
                    await dependencies.assertImageSource(source, options, context);
                    if (options.signal.aborted) throw Object.assign(new Error('图片读取已取消'), {name: 'AbortError'});
                    return dependencies.fetchImage(url, {...options, ...(context.sender?.url ? {documentUrl: context.sender.url} : {})});
                });
                if (typeof image !== 'string' || !image.startsWith('data:image/')) {
                    throw new Error('远程图片结果无效');
                }
                return {success: true, image};
            },
        },
        {
            type: IMAGE_CANCEL_MESSAGE_TYPE,
            async handle(message: ImageCancelMessage) {
                const image = operationRegistry.cancel(message.requestId);
                const text = textOperationRegistry.cancel(message.requestId);
                const cancelled = image.cancelled || text.cancelled;
                if (!cancelled && dependencies.cancelOperation) {
                    const remoteCancelled = await Promise.resolve(dependencies.cancelOperation(image.requestId)).catch(() => false);
                    return {...image, cancelled: Boolean(remoteCancelled)};
                }
                return {...image, cancelled};
            },
        },
        {
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            async handle(message: ImageTranslateTextsMessage, context: ImageProgressContext = {}) {
                const texts = parseTexts(message.texts);
                try {
                    const result = await textOperationRegistry.run(message, options => {
                        const activeContext = dependencies.isOffscreenSender?.(context)
                            ? activeRequestContexts.get(options.requestId)
                            : undefined;
                        const effectiveMessage: ImageTranslateTextsMessage = activeContext
                            ? {
                                ...message,
                                ...(activeContext.bypassCache ? {forceRetranslate: true, bypassTranslationCache: true} : {}),
                                ...(message.pageContext === undefined && activeContext.pageContext !== undefined
                                    ? {pageContext: activeContext.pageContext}
                                    : {}),
                            }
                            : message;
                        return translateImageTexts(
                            texts, parseOptionalTitle(message.title), dependencies, options, effectiveMessage,
                        );
                    });
                    return {success: true, ...result};
                } catch (error) {
                    if (!imageTranslationFailureCode(error)) throw error;
                    return imageTranslationFailureResponse(error);
                }
            },
        },
        {
            type: 'fluentReadImageOcrRemove',
            async handle(message: ImageOcrDownloadMessage) {
                const languages = parseOcrLanguages(message.languages);
                if (!dependencies.removeLanguages || !dependencies.markLanguagesRemoved) throw new Error('语言包清除不可用');
                // 删除后的新下载必须排在删除之后，不能复用删除之前尚在结束的任务。
                languages.forEach(language => pendingDownloads.delete(language));
                return mutateModels(async () => {
                    languages.forEach(language => modelStates.set(language, {phase: 'removing'}));
                    try {
                        await dependencies.removeLanguages!(languages);
                        const remaining = await dependencies.markLanguagesRemoved!(languages);
                        return {success: true, languages: remaining};
                    } finally {
                        languages.forEach(language => {
                            if (pendingDownloads.has(language)) modelStates.set(language, {phase: 'queued'});
                            else modelStates.delete(language);
                        });
                    }
                });
            },
        },
        {
            type: IMAGE_OCR_DOWNLOAD_MESSAGE_TYPE,
            async handle(message: ImageOcrDownloadMessage) {
                const languages = parseOcrLanguages(message.languages);
                // 接住每个排队任务的失败并继续准备其他语言，调用方最后获得完整结果或明确错误。
                const results = await Promise.allSettled(languages.map(downloadOne));
                const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
                if (failed) throw failed.reason;
                const last = results[results.length - 1] as PromiseFulfilledResult<ImageOcrLanguageCode[]>;
                return {success: true, languages: await dependencies.getDownloadedLanguages?.() ?? last.value};
            },
        },
    ];
}
