/**
 * @file src/app/offscreen/routes/mediaAndHighlightRoutes.ts
 *
 * 文件职责：路由 Offscreen 视频语音转写模型与视频读音标注消息。
 * 主要内容：导出 createMediaAndHighlightRoutes，处理读音标注的先取消后启动队列、结果校验与卸载取消，以及视频 AI 准备/转写/取消/模型管理消息；发送方身份由外层 messageRouter 统一校验。
 * 模块边界：仅协调消息准入与取消表状态，不实现 ASR 转写或分词注音算法。
 */

import {
    isVideoPreparationResult,
    isVideoTranscriptionResult,
    parseOffscreenRequest,
} from '@/src/core/messaging/offscreen';
import {isReadingAnnotationBatchResults, isReadingAnnotationResult} from '@/src/core/messaging/readingAnnotation';
import type {DirectMediaStreamingAsrRequest} from '@/src/features/video-subtitle/offscreen/streamingAsrOrchestrator';
import {
    bindRouteDisposer,
    cancelRequest,
    createCancellableRequestTracker,
    errorMessage,
    isRecord,
    requiredString,
    respondWith,
    runCancellableRequest,
    validatedResult,
    type OffscreenMessageDependencies,
    type OffscreenRouteHandler,
    type OffscreenRouteMap,
} from './shared';

function parseOptionalFiniteNumber(value: unknown, field: string): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`Offscreen ${field} 必须是有限数字`);
    }
    return value;
}

function parseDirectMediaStreamingRequest(message: Record<string, unknown>): DirectMediaStreamingAsrRequest {
    const workerStreamId = requiredString(message.workerStreamId, 'workerStreamId');
    const streamId = requiredString(message.streamId, 'streamId');
    const targetTabId = message.targetTabId;
    if (typeof targetTabId !== 'number' || !Number.isSafeInteger(targetTabId) || targetTabId < 0) {
        throw new TypeError('Offscreen targetTabId 必须是非负整数');
    }
    const targetFrameId = message.targetFrameId;
    if (targetFrameId !== undefined && (typeof targetFrameId !== 'number' || !Number.isSafeInteger(targetFrameId) || targetFrameId < 0)) {
        throw new TypeError('Offscreen targetFrameId 必须是非负整数');
    }
    const generation = message.generation;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0) {
        throw new TypeError('Offscreen generation 必须是正整数');
    }
    const kind = message.kind;
    if (kind !== 'url' && kind !== 'hls' && kind !== 'bilibili-dash') {
        throw new TypeError('Offscreen direct media kind 无效');
    }
    const url = typeof message.url === 'string' ? message.url : undefined;
    const candidateUrls = Array.isArray(message.candidateUrls)
        ? message.candidateUrls.filter((item): item is string => typeof item === 'string')
        : undefined;
    let headers: Record<string, string> | undefined;
    if (isRecord(message.headers)) {
        headers = {};
        for (const [k, v] of Object.entries(message.headers)) {
            if (typeof v === 'string') headers[k] = v;
        }
    }
    return {
        workerStreamId,
        targetTabId,
        ...(targetFrameId !== undefined ? {targetFrameId} : {}),
        streamId,
        generation,
        kind,
        ...(url !== undefined ? {url} : {}),
        ...(candidateUrls !== undefined ? {candidateUrls} : {}),
        ...(headers !== undefined ? {headers} : {}),
        ...(typeof message.dnrAvailable === 'boolean' ? {dnrAvailable: message.dnrAvailable} : {}),
        ...(typeof message.model === 'string' ? {model: message.model} : {}),
        ...(typeof message.sourceLanguage === 'string' ? {sourceLanguage: message.sourceLanguage} : {}),
        ...(parseOptionalFiniteNumber(message.seekToMs, 'seekToMs') !== undefined ? {seekToMs: message.seekToMs as number} : {}),
        ...(typeof message.enableVad === 'boolean' ? {enableVad: message.enableVad} : {}),
        ...(parseOptionalFiniteNumber(message.firstWindowMs, 'firstWindowMs') !== undefined ? {firstWindowMs: message.firstWindowMs as number} : {}),
        ...(parseOptionalFiniteNumber(message.windowMs, 'windowMs') !== undefined ? {windowMs: message.windowMs as number} : {}),
        ...(parseOptionalFiniteNumber(message.overlapMs, 'overlapMs') !== undefined ? {overlapMs: message.overlapMs as number} : {}),
        ...(parseOptionalFiniteNumber(message.expectedDurationMs, 'expectedDurationMs') !== undefined ? {expectedDurationMs: message.expectedDurationMs as number} : {}),
        ...(typeof message.probeSubtitles === 'boolean' ? {probeSubtitles: message.probeSubtitles} : {}),
    };
}

export function createMediaAndHighlightRoutes(dependencies: OffscreenMessageDependencies): OffscreenRouteMap {
    const readingRequests = createCancellableRequestTracker(256);
    const activeReadingAnnotations = readingRequests.active;
    const activeDirectMediaStreams = new Map<string, AbortController>();

    const readingAnnotationGuard = (handler: OffscreenRouteHandler): OffscreenRouteHandler =>
        (message, sender, sendResponse) => {
            if (!dependencies.readingAnnotation) {
                sendResponse({success: false, error: '读音标注未启用'});
                return true;
            }
            return handler(message, sender, sendResponse);
        };

    return bindRouteDisposer({
        READING_ANNOTATION_CANCEL: readingAnnotationGuard((message, _sender, sendResponse) => {
            cancelRequest(activeReadingAnnotations, message, sendResponse, readingRequests.rememberCancellation);
            return true;
        }),
        READING_ANNOTATION: readingAnnotationGuard((message, _sender, sendResponse) => {
            try {
                const request = parseOffscreenRequest('READING_ANNOTATION', message);
                if (readingRequests.consumeCancellation(request.requestId)) {
                    sendResponse({success: false, error: '读音标注已取消'});
                    return true;
                }
                if (activeReadingAnnotations.has(request.requestId)) throw new Error('读音标注请求标识重复');
                runCancellableRequest(
                    activeReadingAnnotations,
                    request.requestId,
                    sendResponse,
                    '读音标注已取消',
                    signal => dependencies.readingAnnotation!.annotate(request, signal),
                    result => {
                        if (!isReadingAnnotationResult(result)) throw new Error('读音标注结果无效');
                        return {success: true, result};
                    },
                    error => ({success: false, error: errorMessage(error)}),
                );
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
            }
            return true;
        }),
        READING_ANNOTATION_BATCH: readingAnnotationGuard((message, _sender, sendResponse) => {
            try {
                const request = parseOffscreenRequest('READING_ANNOTATION_BATCH', message);
                if (readingRequests.consumeCancellation(request.requestId)) {
                    sendResponse({success: false, error: '读音标注已取消'});
                    return true;
                }
                if (activeReadingAnnotations.has(request.requestId)) throw new Error('读音标注请求标识重复');
                runCancellableRequest(
                    activeReadingAnnotations,
                    request.requestId,
                    sendResponse,
                    '读音标注已取消',
                    async signal => {
                        const runtime = dependencies.readingAnnotation!;
                        if (runtime.annotateBatch) return runtime.annotateBatch(request.items, signal);
                        const results = [];
                        for (const item of request.items) {
                            if (signal.aborted) throw Object.assign(new Error('读音标注已取消'), {name: 'AbortError'});
                            try {
                                const result = await runtime.annotate(item, signal);
                                results.push(isReadingAnnotationResult(result) ? {ok: true as const, result} : {ok: false as const, error: '读音标注结果无效'});
                            } catch (error) {
                                results.push({ok: false as const, error: errorMessage(error)});
                            }
                        }
                        return results;
                    },
                    results => {
                        if (!isReadingAnnotationBatchResults(results) || results.length !== request.items.length) {
                            throw new Error('批量读音标注结果无效');
                        }
                        return {success: true, results};
                    },
                    error => ({success: false, error: errorMessage(error)}),
                );
            } catch (error) {
                sendResponse({success: false, error: errorMessage(error)});
            }
            return true;
        }),
        VIDEO_AI_TRANSCRIBE: (message, _sender, sendResponse) => {
            if (!dependencies.videoAi) { sendResponse({success: false, error: '视频 AI 未启用'}); return true; }
            respondWith(
                () => dependencies.videoAi!.transcribe(parseOffscreenRequest('VIDEO_AI_TRANSCRIBE', message)),
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isVideoTranscriptionResult, '视频 AI 转写')}),
            );
            return true;
        },
        VIDEO_AI_STREAM_DIRECT_MEDIA: (message, _sender, sendResponse) => {
            if (!dependencies.videoAi?.streamDirectMedia) {
                sendResponse({success: false, error: '直连流式视频转写未启用'});
                return true;
            }
            respondWith(
                async () => {
                    const request = parseDirectMediaStreamingRequest(message);
                    if (activeDirectMediaStreams.has(request.workerStreamId)) {
                        throw new Error('直连流式视频转写流标识重复');
                    }
                    const controller = new AbortController();
                    activeDirectMediaStreams.set(request.workerStreamId, controller);
                    try {
                        return await dependencies.videoAi!.streamDirectMedia!(request, controller.signal);
                    } finally {
                        if (activeDirectMediaStreams.get(request.workerStreamId) === controller) {
                            activeDirectMediaStreams.delete(request.workerStreamId);
                        }
                    }
                },
                sendResponse,
                (result) => ({success: true, ...result}),
            );
            return true;
        },
        VIDEO_AI_REMOVE_MODEL: (message, _sender, sendResponse) => {
            respondWith(async () => {
                if (!dependencies.videoAi?.removeModel) throw new Error('模型清除不可用');
                await dependencies.videoAi.removeModel(parseOffscreenRequest('VIDEO_AI_REMOVE_MODEL', message));
            }, sendResponse, () => ({success: true}));
            return true;
        },
        VIDEO_AI_SHARE_MODEL: (message, _sender, sendResponse) => {
            respondWith(async () => {
                if (!dependencies.videoAi?.shareModel) throw new Error('共享模型迁移不可用');
                await dependencies.videoAi.shareModel(parseOffscreenRequest('VIDEO_AI_SHARE_MODEL', message));
            }, sendResponse, () => ({success: true}));
            return true;
        },
        VIDEO_AI_PREPARE: (message, _sender, sendResponse) => {
            if (!dependencies.videoAi) { sendResponse({success: false, error: '视频 AI 未启用'}); return true; }
            respondWith(
                () => dependencies.videoAi!.prepare(parseOffscreenRequest('VIDEO_AI_PREPARE', message)),
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isVideoPreparationResult, '视频 AI 模型')}),
            );
            return true;
        },
        VIDEO_AI_CANCEL: (message, _sender, sendResponse) => {
            if (!dependencies.videoAi) { sendResponse({success: true}); return true; }
            respondWith(
                () => {
                    const request = parseOffscreenRequest('VIDEO_AI_CANCEL', message);
                    if (request.reason !== 'complete') {
                        const active = activeDirectMediaStreams.get(request.streamId);
                        if (active) {
                            activeDirectMediaStreams.delete(request.streamId);
                            active.abort();
                        }
                    }
                    return dependencies.videoAi!.cancel(request.streamId, request.reason || 'cancel');
                },
                sendResponse,
                () => ({success: true}),
            );
            return true;
        },
    }, () => {
        readingRequests.dispose();
        for (const controller of activeDirectMediaStreams.values()) {
            controller.abort();
        }
        activeDirectMediaStreams.clear();
    });
}
