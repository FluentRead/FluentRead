/**
 * @file src/app/offscreen/routes/shared.ts
 *
 * 文件职责：定义 Offscreen 消息路由共享依赖契约、字段校验守卫、统一响应包装与可取消请求生命周期管理工具。
 * 主要内容：导出 OffscreenMessageDependencies、OffscreenRouteMap、发送方信任校验 isTrustedOffscreenSender、路由释放器绑定 bindRouteDisposer/disposeOffscreenRoutes、基础字段与 OCR/选区解析器、respondWith、createCancellableRequestTracker、runCancellableRequest 和 cancelRequest。
 * 模块边界：仅服务于 src/app/offscreen/messageRouter.ts 及同目录 routes/* 子路由器，不直接创建 Audio/Worker 或调用 browser.offscreen API。
 */

import {getErrorMessage as errorMessage, isRecord} from '@/src/shared/function/guards';
import type {OffscreenRequestMap, VideoTranscriptionResult, VideoPreparationResult, LocalTtsPreparation, LocalTtsStatus, LocalTranslationStatus, LocalTranslationInput, LocalTranslationPriority} from '@/src/core/messaging/offscreen';
import type {Validator} from '@/src/core/messaging/validation';
import type {ImageViewport} from '@/src/shared/image/types';
import type {ReadingAnnotationBatchItemOutcome, ReadingAnnotationInput, VideoReadingAnnotation} from '@/src/core/messaging/readingAnnotation';
import type {LocalTranslationDownloadSnapshot} from '@/src/core/config/localTranslation';
import type {LocalTtsAudio, LocalTtsStreamChunk, LocalTtsStreamChunkPacket, LocalTtsStreamResult} from '@/src/features/local-tts/protocol';
import type {LocalTtsStreamRequest} from '@/src/features/local-tts/offscreen/tts';
import type {AreaTranslationSelection} from '@/src/features/area-translation/protocol';
import {isLocalTranslationModel} from '@/src/core/config/localTranslation';
import {
    IMAGE_OCR_LANGUAGE_PACKS,
    normalizeImageOcrLanguageCodes,
    type ImageOcrLanguageCode,
} from '@/src/features/image-translation/ocrLanguages';
import type {ProgressiveLocalTtsPlayer, ReadAlongStreamPlayer, SelectionTtsPlayer} from '../ttsPlayback';

export type OffscreenSendResponse = (response: unknown) => void;

export type OffscreenRouteHandler = (
    message: Record<string, unknown>,
    sender: unknown,
    sendResponse: OffscreenSendResponse,
) => boolean;

export type OffscreenRouteMap = Record<string, OffscreenRouteHandler>;

const routeDisposers = new WeakMap<OffscreenRouteMap, () => void>();

/** 为路由表登记卸载清理回调，由外层消息路由器在 pagehide 时统一释放。 */
export function bindRouteDisposer<T extends OffscreenRouteMap>(routes: T, dispose: () => void): T {
    routeDisposers.set(routes, dispose);
    return routes;
}

/** 释放指定路由表持有的在途 AbortController、音频句柄与计时器。 */
export function disposeOffscreenRoutes(routes: OffscreenRouteMap): void {
    routeDisposers.get(routes)?.();
}

/** 校验 Offscreen 消息发送方：注入 runtimeId 时仅接受同扩展且无 tab 的可信后台/扩展页发送方。 */
export function isTrustedOffscreenSender(sender: unknown, runtimeId: string | undefined): boolean {
    if (runtimeId === undefined) return true;
    return isRecord(sender) && sender.id === runtimeId && sender.tab === undefined;
}

export interface EdgeAiOffscreenOverview {
    readonly hardware: import('@/src/core/edge-ai/types').EdgeHardwareCapabilities | null;
    readonly estimate: {quota?: number; usage?: number} | null;
    readonly localTranslation: LocalTranslationStatus | null;
    readonly localOcr: Record<string, unknown> | null;
    readonly localTts: LocalTtsStatus | null;
}

export interface EdgeAiMirrorSyncPayload {
    readonly preference: import('@/src/core/edge-ai/types').EdgeMirrorSourcePreference;
    readonly customMirrorUrl: string;
    readonly probes: readonly import('@/src/core/edge-ai/types').EdgeMirrorProbeResult[];
}

export interface OffscreenMessageDependencies {
    readonly readingAnnotation?: {
        annotate(input: ReadingAnnotationInput, signal?: AbortSignal): Promise<VideoReadingAnnotation | null>;
        annotateBatch?(items: readonly ReadingAnnotationInput[], signal?: AbortSignal): Promise<ReadingAnnotationBatchItemOutcome[]>;
    };
    /** 生产组合根注入自身扩展 ID，Offscreen 路由器全局校验同扩展且无 tab 的发送方。 */
    readonly runtimeId?: string;
    readonly translate: (data: unknown, signal: AbortSignal) => Promise<string>;
    readonly translateBatch?: (
        items: ReadonlyArray<{readonly id?: string; readonly data: unknown; readonly signal?: AbortSignal}>,
        signal: AbortSignal,
        options?: {readonly maxConcurrency?: number},
    ) => Promise<Array<
        | {readonly index: number; readonly id?: string; readonly success: true; readonly result: string}
        | {readonly index: number; readonly id?: string; readonly success: false; readonly cancelled?: true; readonly error: Error}
    >>;
    readonly ttsPlayer: Pick<SelectionTtsPlayer, 'play' | 'stop' | 'seek'>
        & Partial<Pick<SelectionTtsPlayer, 'pause' | 'resume' | 'setRate' | 'playStream'>>;
    readonly readAlongPlayer?: Pick<ReadAlongStreamPlayer, 'enqueue' | 'control'>;
    readonly progressiveTtsPlayer?: Pick<ProgressiveLocalTtsPlayer, 'startSession' | 'enqueueChunk' | 'finish' | 'stop'>;
    readonly fetchImage: (url: string, signal: AbortSignal) => Promise<unknown>;
    readonly translateImage: (
        image: string,
        sourceLanguage: string,
        title: string,
        signal: AbortSignal,
        requestId: string,
        manga?: boolean,
        ocrEngine?: 'tesseract' | 'paddle' | 'hybrid' | 'vision',
        mangaViewport?: ImageViewport,
        inferenceBackend?: 'auto' | 'cpu',
        preferRenderPlan?: boolean,
    ) => Promise<unknown>;
    readonly renderPreRecognizedImage?: (input: {
        image: string;
        regions: Array<{
            bbox: [number, number, number, number];
            source: string;
            translation: string;
            role?: string;
            align?: 'left' | 'center' | 'right';
            skipRender?: boolean;
            writingMode?: 'horizontal' | 'vertical';
        }>;
        sourceLanguage: string;
        title?: string;
        signal?: AbortSignal;
        requestId?: string;
        preferRenderPlan?: boolean;
        manga?: boolean;
        mangaViewport?: ImageViewport;
    }) => Promise<unknown>;
    readonly translateArea: (
        image: string,
        sourceLanguage: string,
        title: string,
        selection: AreaTranslationSelection,
        signal: AbortSignal,
        requestId: string,
        inferenceBackend?: 'auto' | 'cpu',
    ) => Promise<unknown>;
    readonly cropArea?: (
        image: string,
        selection: AreaTranslationSelection,
        signal: AbortSignal,
        requestId: string,
    ) => Promise<unknown>;
    readonly removeOcrLanguages?: (languages: ImageOcrLanguageCode[]) => Promise<void>;
    readonly downloadOcrLanguages: (languages: ImageOcrLanguageCode[]) => Promise<void>;
    readonly mangaModelStatus?: () => Promise<unknown>;
    readonly removeMangaModels?: () => Promise<void>;
    readonly videoAi?: {
        removeModel?(request: OffscreenRequestMap['VIDEO_AI_REMOVE_MODEL']): Promise<void>;
        shareModel?(request: OffscreenRequestMap['VIDEO_AI_SHARE_MODEL']): Promise<void>;
        transcribe(request: OffscreenRequestMap['VIDEO_AI_TRANSCRIBE']): Promise<VideoTranscriptionResult>;
        prepare(request: OffscreenRequestMap['VIDEO_AI_PREPARE']): Promise<VideoPreparationResult>;
        cancel(streamId: string, reason?: 'cancel' | 'complete'): Promise<void>;
        streamDirectMedia?(
            request: import('@/src/features/video-subtitle/offscreen/streamingAsrOrchestrator').DirectMediaStreamingAsrRequest,
            signal: AbortSignal,
        ): Promise<import('@/src/features/video-subtitle/offscreen/streamingAsrOrchestrator').StreamBlobAsrResultPayload>;
    };
    readonly localTranslation?: {
        translate(request: OffscreenRequestMap['LOCAL_TRANSLATION_TRANSLATE'], signal: AbortSignal, onModelLoad: (ms: number) => void): Promise<string>;
        translateBatch?(
            items: ReadonlyArray<LocalTranslationInput & {readonly id?: string; readonly signal?: AbortSignal}>,
            options: {readonly signal: AbortSignal; readonly priority?: LocalTranslationPriority; readonly onModelLoad?: (ms: number) => void},
        ): Promise<Array<
            | {readonly index: number; readonly id?: string; readonly success: true; readonly result: string; readonly loadMs?: number}
            | {readonly index: number; readonly id?: string; readonly success: false; readonly cancelled?: true; readonly error: string}
        >>;
        prepare(request: OffscreenRequestMap['LOCAL_TRANSLATION_PREPARE']): Promise<LocalTranslationDownloadSnapshot>;
        status(): Promise<LocalTranslationStatus>;
        pause?(request: OffscreenRequestMap['LOCAL_TRANSLATION_PAUSE']): Promise<LocalTranslationDownloadSnapshot>;
        removeModel(request: OffscreenRequestMap['LOCAL_TRANSLATION_REMOVE_MODEL']): Promise<void>;
        dispose?(): void;
    };
    readonly localTts?: {
        synthesize(request: OffscreenRequestMap['LOCAL_TTS_SYNTHESIZE'], signal: AbortSignal): Promise<LocalTtsAudio>;
        synthesizeStream?(
            request: LocalTtsStreamRequest,
            onChunk: (packet: LocalTtsStreamChunkPacket) => void,
            signal?: AbortSignal,
        ): Promise<{voice: string; backend?: import('@/src/core/messaging/inference').InferenceBackend; chunks: number}>;
        synthesizeWavStream?(
            request: OffscreenRequestMap['LOCAL_TTS_SYNTHESIZE'],
            onChunk: (chunk: LocalTtsStreamChunk) => void,
            signal?: AbortSignal,
        ): Promise<LocalTtsStreamResult>;
        prepare(request: OffscreenRequestMap['LOCAL_TTS_PREPARE']): Promise<LocalTtsPreparation>;
        status(): Promise<LocalTtsStatus>;
        removeModel(request: OffscreenRequestMap['LOCAL_TTS_REMOVE_MODEL']): Promise<void>;
        dispose?(): void;
    };
    readonly edgeAi?: {
        probeHardware(forceRefresh?: boolean): Promise<import('@/src/core/edge-ai/types').EdgeHardwareCapabilities>;
        estimateStorage(): Promise<{quota?: number; usage?: number} | null>;
        cancelLocalTtsPrepare(): boolean;
        cancelVideoAiPrepare(model?: string): boolean;
        getActiveVideoAiDownloads?(): Array<{model: string; progress?: import('@/src/core/download/progress').DownloadProgress}>;
        removeMangaModelAsset(kind: 'ocr' | 'inpainting' | 'segmentation' | 'all'): Promise<void>;
        syncMirrorState?(state: EdgeAiMirrorSyncPayload): void;
        seedMirrorState?(state: EdgeAiMirrorSyncPayload): void;
        collectOverview?(options: {forceRefresh?: boolean}): Promise<EdgeAiOffscreenOverview>;
    };
}

const SUPPORTED_OCR_LANGUAGES = new Set(IMAGE_OCR_LANGUAGE_PACKS.map((pack) => pack.code));
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
// 与 ../translation 的 Chrome 语言码校验保持同一规则；路由共享层不静态导入整套内置翻译实现，使其随首次翻译请求懒加载。
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/iu;

export {errorMessage, isRecord};

export function requiredString(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`Offscreen ${field} 必须是非空字符串`);
    return value;
}

export function requiredLocalTranslationModel(value: unknown): string {
    const model = requiredString(value, 'model');
    if (!isLocalTranslationModel(model)) throw new Error('本地翻译模型标识无效');
    return model;
}

export function requiredRequestId(value: unknown): string {
    const requestId = requiredString(value, 'requestId');
    if (!REQUEST_ID_PATTERN.test(requestId)) throw new TypeError('Offscreen requestId 格式无效');
    return requestId;
}

export function requiredImage(value: unknown): string {
    const image = requiredString(value, 'image');
    if (!image.startsWith('data:image/')) throw new TypeError('Offscreen image 必须是 data:image URL');
    return image;
}

export function requiredImageUrl(value: unknown): string {
    return requiredString(value, 'url');
}

export function requiredSourceLanguage(value: unknown): string {
    if (typeof value !== 'string') throw new TypeError('Chrome 翻译 sourceLanguage 必须是语言代码');
    const language = value.trim();
    if (language === 'auto') return language;
    if (!language || !LANGUAGE_CODE_PATTERN.test(language)) {
        throw new TypeError('Chrome 翻译 sourceLanguage 语言代码无效');
    }
    return language;
}

export function optionalTitle(value: unknown): string {
    if (value === undefined) return '';
    if (typeof value !== 'string') throw new TypeError('Offscreen title 必须是字符串');
    return value;
}

export function requiredBoolean(value: unknown, name: string): boolean {
    if (typeof value !== 'boolean') throw new TypeError(`Offscreen ${name} 必须是布尔值`);
    return value;
}

function requiredFiniteSelectionField(value: Record<string, unknown>, field: keyof AreaTranslationSelection): number {
    const fieldValue = value[field];
    if (typeof fieldValue !== 'number' || !Number.isFinite(fieldValue)) {
        throw new TypeError(`Offscreen selection.${field} 必须是有限数字`);
    }
    return fieldValue;
}

export function parseSelection(value: unknown): AreaTranslationSelection {
    if (!isRecord(value)) throw new TypeError('Offscreen selection 必须是对象');
    const left = requiredFiniteSelectionField(value, 'left');
    const top = requiredFiniteSelectionField(value, 'top');
    const width = requiredFiniteSelectionField(value, 'width');
    const height = requiredFiniteSelectionField(value, 'height');
    const viewportWidth = requiredFiniteSelectionField(value, 'viewportWidth');
    const viewportHeight = requiredFiniteSelectionField(value, 'viewportHeight');
    if (left < 0 || top < 0 || width <= 0 || height <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
        throw new TypeError('Offscreen selection 尺寸无效');
    }
    return {left, top, width, height, viewportWidth, viewportHeight};
}

export function parseOcrLanguages(value: unknown): ImageOcrLanguageCode[] {
    if (!Array.isArray(value) || value.length === 0) throw new TypeError('Offscreen OCR languages 必须是非空数组');
    if (!value.every((language): language is ImageOcrLanguageCode =>
        typeof language === 'string' && SUPPORTED_OCR_LANGUAGES.has(language as ImageOcrLanguageCode))) {
        throw new TypeError('Offscreen OCR languages 包含不支持的语言');
    }
    return normalizeImageOcrLanguageCodes(value);
}

export function validatedResult<T>(value: unknown, validator: Validator<T>, operation: string): T {
    if (!validator(value)) throw new Error(`${operation}结果无效`);
    return value;
}

export function resultRecord(value: unknown, operation: string): Record<string, unknown> {
    if (!isRecord(value)) throw new Error(`${operation}结果无效`);
    return value;
}

export function respondWith<T>(
    operation: () => Promise<T>,
    sendResponse: OffscreenSendResponse,
    shape: (result: T) => unknown,
): void {
    void Promise.resolve()
        .then(operation)
        .then((result) => sendResponse(shape(result)))
        .catch((error) => sendResponse({success: false, error: errorMessage(error)}));
}

export interface CancellableRequestTracker {
    readonly active: Map<string, AbortController>;
    rememberCancellation(requestId: string): void;
    consumeCancellation(requestId: string): boolean;
    dispose(): void;
}

interface ActiveTrackerHooks {
    markStarted(requestId: string): void;
    markSettled(requestId: string): void;
}

const trackerHooksByActive = new WeakMap<Map<string, AbortController>, ActiveTrackerHooks>();

/** 维护有界在途与先取消后启动队列，避免已消费 ID 或已结束请求的重复取消误删后续同 ID 重试。 */
export function createCancellableRequestTracker(maxRememberedCancellations = 512): CancellableRequestTracker {
    const active = new Map<string, AbortController>();
    const cancelledBeforeStart = new Set<string>();
    const recentlySettled = new Set<string>();
    const remember = (set: Set<string>, requestId: string) => {
        if (set.has(requestId)) return;
        set.add(requestId);
        if (set.size > maxRememberedCancellations) {
            set.delete(set.values().next().value!);
        }
    };
    trackerHooksByActive.set(active, {
        markStarted(requestId: string) {
            recentlySettled.delete(requestId);
        },
        markSettled(requestId: string) {
            remember(recentlySettled, requestId);
        },
    });
    return {
        active,
        rememberCancellation(requestId: string) {
            if (recentlySettled.has(requestId)) return;
            remember(cancelledBeforeStart, requestId);
        },
        consumeCancellation(requestId: string) {
            return cancelledBeforeStart.delete(requestId);
        },
        dispose() {
            for (const controller of [...active.values()]) controller.abort();
            active.clear();
            cancelledBeforeStart.clear();
            recentlySettled.clear();
        },
    };
}

/**
 * 在请求表中登记可取消操作：取消、成功与失败只回复一次，结束时只释放自己持有的槽位。
 * 取消后跳过迟到结果与错误的序列化；shape 抛出的结果校验错误与操作失败使用同一 failure 序列化。
 */
export function runCancellableRequest<T>(
    active: Map<string, AbortController>,
    requestId: string,
    sendResponse: OffscreenSendResponse,
    cancelledError: string,
    operation: (signal: AbortSignal) => Promise<T>,
    shape: (result: T) => unknown,
    failure: (error: unknown) => unknown,
): void {
    const trackerHooks = trackerHooksByActive.get(active)!;
    trackerHooks.markStarted(requestId);
    const controller = new AbortController();
    active.set(requestId, controller);
    let settled = false;
    const finish = (response: unknown) => {
        if (settled) return;
        settled = true;
        controller.signal.removeEventListener('abort', handleAbort);
        // 准入拒绝重复身份，Map 只在这里释放；settled 阻止迟到结果清理复用该身份的新任务。
        active.delete(requestId);
        trackerHooks.markSettled(requestId);
        sendResponse(response);
    };
    const handleAbort = () => finish({success: false, cancelled: true, requestId, error: cancelledError});
    controller.signal.addEventListener('abort', handleAbort, {once: true});
    void Promise.resolve()
        .then(() => operation(controller.signal))
        .then((result) => {if (!settled) finish(shape(result));}, (error) => {if (!settled) finish(failure(error));})
        .catch((error) => {if (!settled) finish(failure(error));});
}

/** 校验 requestId 后中止在途请求；未登记时由 onMissing 决定是否记住“先取消后启动”。 */
export function cancelRequest(
    active: Map<string, AbortController>,
    message: Record<string, unknown>,
    sendResponse: OffscreenSendResponse,
    onMissing?: (requestId: string) => void,
): void {
    try {
        const requestId = requiredRequestId(message.requestId);
        const controller = active.get(requestId);
        if (controller) controller.abort();
        else onMissing?.(requestId);
        sendResponse({success: true, cancelled: Boolean(controller), requestId});
    } catch (error) {
        sendResponse({success: false, error: errorMessage(error)});
    }
}
