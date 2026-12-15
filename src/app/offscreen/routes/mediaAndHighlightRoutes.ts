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
import {isReadingAnnotationResult} from '@/src/core/messaging/readingAnnotation';
import {
    bindRouteDisposer,
    cancelRequest,
    createCancellableRequestTracker,
    errorMessage,
    respondWith,
    runCancellableRequest,
    validatedResult,
    type OffscreenMessageDependencies,
    type OffscreenRouteHandler,
    type OffscreenRouteMap,
} from './shared';

export function createMediaAndHighlightRoutes(dependencies: OffscreenMessageDependencies): OffscreenRouteMap {
    const readingRequests = createCancellableRequestTracker(256);
    const activeReadingAnnotations = readingRequests.active;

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
        VIDEO_AI_TRANSCRIBE: (message, _sender, sendResponse) => {
            if (!dependencies.videoAi) { sendResponse({success: false, error: '视频 AI 未启用'}); return true; }
            respondWith(
                () => dependencies.videoAi!.transcribe(parseOffscreenRequest('VIDEO_AI_TRANSCRIBE', message)),
                sendResponse,
                (result) => ({success: true, ...validatedResult(result, isVideoTranscriptionResult, '视频 AI 转写')}),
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
                    return dependencies.videoAi!.cancel(request.streamId, request.reason || 'cancel');
                },
                sendResponse,
                () => ({success: true}),
            );
            return true;
        },
    }, () => {
        readingRequests.dispose();
    });
}
