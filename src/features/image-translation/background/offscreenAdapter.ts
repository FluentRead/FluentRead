/**
 * @file src/features/image-translation/background/offscreenAdapter.ts
 * 通过既有消息透传本地后端偏好和不含原文的会话诊断，不建立额外通信通道。
 * 文件职责：把跨域图片读取、图片识别、整图翻译和 OCR 语言包下载请求适配为平台 Offscreen 消息，并校验隔离文档返回的结构后交还后台 handlers。
 * 主要内容：回查原页面当前图片任务的短期授权；透传单图本地识别方式，校验模型状态并兼容旧响应中缺省的可选文字分割状态；校验 OffscreenResponse、译图、阅读译文、原图保留状态和可选分割就绪后的重试标记，并提供 createImageTranslationOffscreenAdapter 和默认 extensionDomClient 实例。
 * 模块边界：可选漫画可见范围原样透传，不在中间层授予额外绘制范围；适配器不创建 Offscreen document、不执行 OCR/绘制，也不读取配置；文档生命周期属于 platform/offscreen，实际运算在 runtime/offscreen/offscreenRuntime 与 ocr/ocrRuntime 中完成。
 */
import {createImageTranslationFailure} from '../failure';
import {
    getCachedMirrorProbeResults,
    normalizeCustomMirrorUrl,
    normalizeEdgeMirrorPreference,
} from '@/src/core/edge-ai/mirrorPolicy';
import {EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY, type EdgeMirrorSourcePreference} from '@/src/core/edge-ai/types';
import type {ImageViewport} from '@/src/shared/image/types';
import {extensionDomClient} from '@/src/platform/offscreen/extensionClient';
import {
    canUseImageReferrer,
    isImageReferrerEligible,
    isRemoteImageForbiddenError,
    resolveFallbackImageReferrer,
    withFallbackImageReferrer,
    withImageReferrer,
} from './pixivImageReferrer';
import type {MangaDownloadState, MangaModelSource} from '../runtime/offscreen/mangaOcrAssets';
import type {MangaInferenceDiagnostics} from '../runtime/offscreen/mangaInferenceClient';
import type {ImageProgressContext, PreRecognizedImageRegionPayload} from './handlers';
import {IMAGE_PROGRESS_MESSAGE_TYPE, type ImageTranslationStage} from '../progress';
import type {ImageOcrLanguageCode} from '@/src/features/image-translation/ocrLanguages';
import type {OffscreenImageTranslationResult} from '@/src/features/image-translation/runtime/offscreen/offscreenRuntime';
import {
    OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
    type OffscreenClient,
} from '@/src/platform/offscreen/client';

import {parseMangaPatchPacket} from '../mangaPatchResult';
import {canRetryImageAfterSegmentationImport} from '../resultReadiness';
import {imageAbortError} from './operationRegistry';

export type {PreRecognizedImageRegionPayload};

interface OffscreenResponse {
    readonly mangaPatches?: unknown;
    readonly renderPlan?: unknown;
    readonly renderSkipped?: unknown;
    readonly ocrConfidence?: unknown;
    readonly imageUnchanged?: unknown;
    readonly unchangedReason?: unknown;
    readonly retryWhenSegmentationReady?: unknown;
    readonly success?: boolean;
    readonly error?: string;
    readonly errorCode?: unknown;
    readonly image?: unknown;
    readonly lines?: unknown;
}

export interface ImageOffscreenOperationOptions {
    readonly ocrEngine?: 'paddle' | 'hybrid' | 'vision';
    readonly inferenceBackend?: 'auto' | 'cpu';
    readonly documentUrl?: string;
    readonly forceReferrer?: boolean;
    readonly manga?: true;
    readonly mangaViewport?: ImageViewport;
    readonly preferRenderPlan?: boolean;
    readonly url?: string;
    readonly sourceAuth?: unknown;
    readonly requestId: string;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
}

export type OffscreenImageTranslationOutput = OffscreenImageTranslationResult & {
    readonly renderPlan?: unknown;
    readonly renderSkipped?: boolean;
    readonly ocrConfidence?: number;
};

function sendOptions(options: ImageOffscreenOperationOptions) {
    return {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        cancelMessage: {
            type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
            requestId: options.requestId,
        },
    };
}

function errorMessage(response: OffscreenResponse | undefined, fallback: string): string {
    return typeof response?.error === 'string' && response.error ? response.error : fallback;
}

function parseTranslationResult(
    response: OffscreenResponse | undefined,
    fallback: string,
    manga = false,
): OffscreenImageTranslationOutput {
    const hasRenderPlan = response?.renderPlan !== undefined && response.renderPlan !== null
        && typeof response.renderPlan === 'object' && !Array.isArray(response.renderPlan);
    const unchanged = response?.imageUnchanged === true && !manga && response.image === ''
        && response.mangaPatches === undefined && !hasRenderPlan;
    const retry = canRetryImageAfterSegmentationImport(response, unchanged, manga);
    if (!response?.success || (response.imageUnchanged !== undefined && !unchanged)
        || (response.unchangedReason !== undefined && response.unchangedReason !== 'same-target-language')
        || (response.retryWhenSegmentationReady !== undefined && !retry)
        || (response.renderPlan !== undefined && !hasRenderPlan)
        || (response.renderSkipped !== undefined && typeof response.renderSkipped !== 'boolean')
        || (typeof response.image !== 'string' && response.mangaPatches === undefined && !hasRenderPlan) || !Array.isArray(response.lines)
        || (unchanged && response.lines.length === 0 && response.success !== true)) {
        throw createImageTranslationFailure(errorMessage(response, fallback), response);
    }
    const mangaPatches = response.mangaPatches === undefined ? undefined : parseMangaPatchPacket(response.mangaPatches);
    const sameTargetUnchanged = response.unchangedReason === 'same-target-language';
    if (sameTargetUnchanged && !unchanged && !(manga && mangaPatches !== undefined && mangaPatches.patches.length === 0)) {
        throw createImageTranslationFailure(errorMessage(response, fallback), response);
    }
    const ocrConfidence = typeof response.ocrConfidence === 'number' && Number.isFinite(response.ocrConfidence)
        ? response.ocrConfidence
        : undefined;
    return {
        image: typeof response.image === 'string' ? response.image : '',
        lines: response.lines as OffscreenImageTranslationResult['lines'],
        ...(unchanged ? {imageUnchanged: true as const} : {}),
        ...(sameTargetUnchanged ? {unchangedReason: 'same-target-language' as const} : {}),
        ...(retry ? {retryWhenSegmentationReady: true as const} : {}),
        ...(mangaPatches === undefined ? {} : {mangaPatches}),
        ...(hasRenderPlan ? {renderPlan: response.renderPlan} : {}),
        ...(typeof response.renderSkipped === 'boolean' ? {renderSkipped: response.renderSkipped} : {}),
        ...(ocrConfidence !== undefined ? {ocrConfidence} : {}),
    };
}

function parseImageDataResult(response: OffscreenResponse | undefined, fallback: string): string {
    if (!response?.success || typeof response.image !== 'string' || !response.image.startsWith('data:image/')) {
        throw new Error(errorMessage(response, fallback));
    }
    return response.image;
}

export interface ImageOffscreenAdapterOptions {
    readonly syncMirrorState?: (signal?: AbortSignal) => Promise<void>;
}

function parseMirrorPreferenceRecord(value: unknown): {preference: EdgeMirrorSourcePreference; customMirrorUrl: string} {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {preference: 'auto', customMirrorUrl: ''};
    }
    const record = value as Record<string, unknown>;
    return {
        preference: normalizeEdgeMirrorPreference(record.preference),
        customMirrorUrl: normalizeCustomMirrorUrl(record.customMirrorUrl) ?? '',
    };
}

/** 在冷启动或镜像配置变化时向 Offscreen 同步镜像偏好与探测快照；监听 storage.onChanged 缓存偏好并合并并发在途同步，避免每张图阻塞等待存储 IPC。 */
export function createImageMirrorStateSync(
    client: OffscreenClient = extensionDomClient,
    readStoredPreference?: () => Promise<unknown>,
): (signal?: AbortSignal) => Promise<void> {
    let lastSyncedDigest: string | undefined;
    let inFlight: {digest: string; promise: Promise<void>} | undefined;
    let cachedPreference: {value: unknown} | undefined;
    let storageListenerRegistered = false;
    const readPreference = async (): Promise<unknown> => {
        if (readStoredPreference) return readStoredPreference();
        const storage = browser.storage;
        const canObserveChanges = typeof storage?.onChanged?.addListener === 'function';
        if (canObserveChanges && !storageListenerRegistered) {
            storageListenerRegistered = true;
            storage.onChanged.addListener((changes: Record<string, unknown>, areaName: string) => {
                if (areaName === 'local' && EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY in changes) {
                    cachedPreference = undefined;
                }
            });
        }
        if (canObserveChanges && cachedPreference) return cachedPreference.value;
        const stored = await storage?.local?.get(EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY);
        const value = stored?.[EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY];
        if (canObserveChanges) cachedPreference = {value};
        return value;
    };
    return async (signal?: AbortSignal) => {
        if (signal?.aborted) return;
        const raw = await readPreference().catch(() => undefined);
        if (signal?.aborted) return;
        const {preference, customMirrorUrl} = parseMirrorPreferenceRecord(raw);
        const probes = getCachedMirrorProbeResults();
        const rawDigest = JSON.stringify({preference, customMirrorUrl, probes});
        const digest = `${client.getDocumentEpoch?.() ?? 0}:${rawDigest}`;
        if (digest === lastSyncedDigest) return;
        if (inFlight && inFlight.digest === digest) {
            await inFlight.promise;
            if (signal?.aborted || digest === lastSyncedDigest) return;
        }
        const runSync = (async () => {
            const result = await client.send<{success?: boolean}>({
                type: 'EDGE_AI_SYNC_MIRROR_STATE',
                seedOnly: true,
                preference,
                customMirrorUrl,
                probes,
            }, {timeoutMs: 10_000, ...(signal ? {signal} : {})}).catch(() => undefined);
            if (!signal?.aborted && result?.success === true) {
                lastSyncedDigest = `${client.getDocumentEpoch?.() ?? 0}:${rawDigest}`;
            }
        })();
        const entry = {digest, promise: runSync};
        inFlight = entry;
        try {
            await runSync;
        } finally {
            if (inFlight === entry) inFlight = undefined;
        }
    };
}

/** 图片 feature 对平台 Offscreen client 的唯一适配器。 */
export function createImageTranslationOffscreenAdapter(
    client: OffscreenClient = extensionDomClient,
    adapterOptions?: ImageOffscreenAdapterOptions,
) {
    const syncMirrorState = adapterOptions?.syncMirrorState;
    return {
        async cancelOperation(requestId: string): Promise<boolean> {
            const response = await client.sendIfPresent<OffscreenResponse & {cancelled?: unknown}>({
                type: OFFSCREEN_CANCEL_IMAGE_OPERATION_MESSAGE_TYPE,
                requestId,
            }).catch(() => undefined);
            return response?.success === true && response.cancelled === true;
        },
        async getMangaModelStatus() {
            const response = await client.send<{success?:boolean;ready?:boolean;bytes?:number;inpaintingReady?:boolean;segmentationReady?:boolean;error?:string;source?:MangaModelSource;download?:MangaDownloadState;inference?:MangaInferenceDiagnostics}>({type:'FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN'});
            if (!response?.success || typeof response.ready !== 'boolean' || typeof response.inpaintingReady !== 'boolean'
                || (response.segmentationReady !== undefined && typeof response.segmentationReady !== 'boolean')
                || typeof response.bytes !== 'number' || !Number.isSafeInteger(response.bytes) || response.bytes < 0) throw new Error(errorMessage(response,'漫画识别模型状态读取失败'));
            return {ready:response.ready,bytes:response.bytes,inpaintingReady:response.inpaintingReady,
                ...(response.segmentationReady === undefined ? {} : {segmentationReady:response.segmentationReady}),
                ...(response.inference ? {inference:response.inference} : {}),
                ...(response.source ? {source:response.source} : {}),...(response.download ? {download:response.download} : {})};
        },
        async removeMangaModels() {
            const response = await client.send<OffscreenResponse>({type:'FLUENT_READ_MANGA_MODEL_REMOVE_OFFSCREEN'});
            if (!response?.success) throw new Error(errorMessage(response,'漫画识别模型清除失败'));
        },
        async translateImage(
            image: string,
            sourceLanguage: string,
            title: string,
            options?: ImageOffscreenOperationOptions,
        ): Promise<OffscreenImageTranslationOutput> {
            if (syncMirrorState) {
                await syncMirrorState(options?.signal);
                if (options?.signal.aborted) throw imageAbortError(false);
            }
            const directUrl = !image && options?.url ? options.url : undefined;
            const message = {
                type: 'FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN',
                ...(directUrl ? {url: directUrl} : {image}),
                ...(directUrl && options?.sourceAuth !== undefined ? {sourceAuth: options.sourceAuth} : {}),
                sourceLanguage,
                title,
                ...(options?.manga ? {manga: true} : {}),
                ...(options?.mangaViewport !== undefined ? {mangaViewport: options.mangaViewport} : {}),
                ...(options?.ocrEngine ? {ocrEngine: options.ocrEngine} : {}),
                ...(options?.inferenceBackend ? {inferenceBackend: options.inferenceBackend} : {}),
                ...(options?.preferRenderPlan ? {preferRenderPlan: true} : {}),
                ...(options ? {requestId: options.requestId} : {}),
            } as const;
            const response = options
                ? await client.send<OffscreenResponse>(message, sendOptions(options))
                : await client.send<OffscreenResponse>(message);
            return parseTranslationResult(response, '图片翻译失败', options?.manga === true);
        },

        async renderPreRecognizedImage(
            image: string,
            regions: PreRecognizedImageRegionPayload[],
            sourceLanguage: string,
            title: string,
            options?: ImageOffscreenOperationOptions,
        ): Promise<OffscreenImageTranslationOutput> {
            const message = {
                type: 'FLUENT_READ_IMAGE_RENDER_PRE_RECOGNIZED_OFFSCREEN',
                image,
                regions,
                sourceLanguage,
                title,
                ...(options?.manga ? {manga: true} : {}),
                ...(options?.manga && options.mangaViewport !== undefined ? {mangaViewport: options.mangaViewport} : {}),
                ...(options?.preferRenderPlan ? {preferRenderPlan: true} : {}),
                ...(options ? {requestId: options.requestId} : {}),
            } as const;
            const response = options
                ? await client.send<OffscreenResponse>(message, sendOptions(options))
                : await client.send<OffscreenResponse>(message);
            return parseTranslationResult(response, '视觉识别图片重绘失败', options?.manga === true);
        },

        async fetchImage(
            url: string,
            options?: ImageOffscreenOperationOptions,
        ): Promise<string> {
            const message = {
                type: 'FLUENT_READ_IMAGE_FETCH_OFFSCREEN',
                url,
                ...(options ? {requestId: options.requestId} : {}),
            } as const;
            const sendFetch = async (): Promise<string> => {
                const response = options
                    ? await client.send<OffscreenResponse>(message, sendOptions(options))
                    : await client.send<OffscreenResponse>(message);
                return parseImageDataResult(response, '远程图片读取失败');
            };
            if (options?.forceReferrer) {
                return withFallbackImageReferrer(url, options.documentUrl, sendFetch, undefined, undefined, options.signal);
            }
            if (isImageReferrerEligible(url, options?.documentUrl)) {
                return withImageReferrer(url, options?.documentUrl, sendFetch, undefined, undefined, options?.signal);
            }
            try {
                return await sendFetch();
            } catch (error) {
                if (!options?.documentUrl || options.signal.aborted
                    || !isRemoteImageForbiddenError(error)
                    || !canUseImageReferrer()
                    || !resolveFallbackImageReferrer(url, options.documentUrl)) {
                    throw error;
                }
                return withFallbackImageReferrer(url, options.documentUrl, sendFetch, undefined, undefined, options.signal);
            }
        },

        async removeLanguages(languages: ImageOcrLanguageCode[]): Promise<void> {
            const response = await client.send<OffscreenResponse>({type: 'FLUENT_READ_IMAGE_OCR_REMOVE_OFFSCREEN', languages});
            if (!response?.success) throw new Error(errorMessage(response, '图片 OCR 语言包清除失败'));
        },
        async downloadLanguages(languages: ImageOcrLanguageCode[]): Promise<void> {
            if (syncMirrorState) await syncMirrorState();
            const response = await client.send<OffscreenResponse>({
                type: 'FLUENT_READ_IMAGE_OCR_DOWNLOAD_OFFSCREEN',
                languages,
            });
            if (!response?.success) throw new Error(errorMessage(response, '图片 OCR 语言包下载失败'));
        },
    };
}

export const imageTranslationOffscreenAdapter = createImageTranslationOffscreenAdapter(
    extensionDomClient,
    {syncMirrorState: createImageMirrorStateSync(extensionDomClient)},
);

/** 只把可信 Offscreen 阶段发送给发起任务的 frame，导航后的无接收端是正常清理。 */
export const imageTranslationProgressTransport = {
    isOffscreenSender(context: ImageProgressContext): boolean {
        return context.sender?.url === browser.runtime.getURL('/offscreen.html');
    },
    async sendProgress(context: ImageProgressContext, message: {type: typeof IMAGE_PROGRESS_MESSAGE_TYPE; requestId: string; stage: ImageTranslationStage; progress?: number}): Promise<void> {
        const tabId = context.sender?.tab?.id;
        if (typeof tabId !== 'number') return;
        await browser.tabs.sendMessage(tabId, message, {frameId: context.sender?.frameId ?? 0}).catch(() => undefined);
    },
};

/** 后台回查同一 frame 的短期请求授权，扩展 UI 或任意 URL 消息不能直接发起远程抓图。 */
export function createImageSourceVerifier(
    sendTabMessage: (tabId: number, message: object, options: {frameId: number}) => Promise<unknown>,
) {
    return async (url: string, options: ImageOffscreenOperationOptions, context: ImageProgressContext): Promise<void> => {
        const sender = context.sender;
        const tabId = sender?.tab?.id;
        const frameId = sender?.frameId ?? 0;
        if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0
            || !Number.isSafeInteger(frameId) || frameId < 0 || typeof sender?.url !== 'string'
            || !/^(?:https?:|file:)\/\//u.test(sender.url)) throw new Error('图片来源未授权');
        if (options.signal.aborted) throw new Error('图片读取已取消');
        let response: unknown;
        try {
            response = await sendTabMessage(tabId, {
                type: 'fluentReadImageValidateSource', requestId: options.requestId, url, documentUrl: sender.url,
            }, {frameId});
        } catch { throw new Error('图片来源已失效，请重试'); }
        if (options.signal.aborted) throw new Error('图片读取已取消');
        if (!response || typeof response !== 'object' || (response as {valid?: unknown}).valid !== true) {
            throw new Error('图片来源已失效，请重试');
        }
    };
}

export const imageTranslationSourceTransport = {
    assertImageSource: createImageSourceVerifier((tabId, message, options) => browser.tabs.sendMessage(tabId, message, options)),
};
