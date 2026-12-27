/**
 * @file src/core/messaging/offscreen.ts
 * 文件职责：定义本地视频、翻译与语音跨后台和离屏页面的唯一数据契约。
 * 主要内容：按现有 wire type 关联请求与响应，以字段完整的守卫校验外部消息及成功、失败回包；公开推理结果类型供 Worker 与组合根共用。
 * 模块边界：仅包含纯 DTO 和校验，不导入 feature、浏览器 API、模型运行时或配置存储。
 */
import {inferenceResponse as response, type InferenceBackend, type InferenceResponse} from './inference';
import {isVideoTranscriptionInput, isVideoPreparationResult, isVideoTranscriptionResult, type VideoTranscriptionModel, type VideoTranscriptionCancelReason, type VideoTranscriptionInput, type VideoPrepareInput, type VideoTranscriptionResult, type VideoPreparationResult} from './video';
import {
    isReadingAnnotationRequest,
    isReadingAnnotationBatchRequest,
    isReadingAnnotationCancellation,
    isReadingAnnotationResponse,
    isReadingAnnotationBatchResponse,
    type ReadingAnnotationRequest,
    type ReadingAnnotationBatchRequest,
    type ReadingAnnotationCancellation,
    type ReadingAnnotationResponse,
    type ReadingAnnotationBatchResponse,
} from './readingAnnotation';
export type {InferenceBackend, InferenceFailure, InferenceSuccess} from './inference';
export type {VideoTranscriptionModel, VideoTranscriptionResult, VideoPreparationResult} from './video';
export {isVideoPreparationResult, isVideoTranscriptionResult} from './video';
import {
    isLocalTranslationModel,
    normalizeLocalTranslationDownloadSnapshot,
    normalizeLocalTranslationMirrorUrl,
    type LocalTranslationDownloadSnapshot,
    type LocalTranslationDownloadSourcePreference,
    type LocalTranslationDownloadState,
    type LocalTranslationModelId,
} from '@/src/core/config/localTranslation';
import {normalizeCustomMirrorUrl} from '@/src/core/edge-ai/mirrorPolicy';
import {parseSpeechCues, parseSpeechProgress, type SpeechCue, type SpeechProgress} from '@/src/core/tts/speechProgress';
import {arrayOf, isBoolean, isFiniteNumber, isMessageRecord, isNonEmptyString, isPositiveSafeInteger, isString, oneOf, optional, parseMessage, shape, type Validator} from './validation';

export const READ_ALONG_PORT_NAME = 'fluentread-read-along' as const;
export type ReadAlongPortPhase = 'idle' | 'preparing' | 'buffering' | 'playing' | 'paused' | 'ended' | 'error';
export type ReadAlongControlAction = 'pause' | 'resume' | 'stop' | 'set-rate';
export interface ReadAlongEnqueueCommand {
    type: 'READ_ALONG_ENQUEUE';
    sessionId: string;
    generation: number;
    utteranceId: string;
    text: string;
    language: string;
    voice?: string;
    speed?: number;
}
export interface ReadAlongControlCommand {
    type: 'READ_ALONG_CONTROL';
    sessionId: string;
    action: ReadAlongControlAction;
    generation?: number;
    rate?: number;
}
export type ReadAlongPortCommand = ReadAlongEnqueueCommand | ReadAlongControlCommand;
export interface ReadAlongProgressEvent {
    type: 'READ_ALONG_PROGRESS';
    sessionId: string;
    generation: number;
    utteranceId: string;
    progress: SpeechProgress;
    currentTime: number;
    duration: number;
}
export interface ReadAlongStateEvent {
    type: 'READ_ALONG_STATE';
    sessionId: string;
    generation: number;
    phase: ReadAlongPortPhase;
    activeUtteranceId?: string;
    backend?: InferenceBackend;
    errorCode?: string;
    error?: string;
}
export type ReadAlongPortEvent = ReadAlongProgressEvent | ReadAlongStateEvent;

export interface ModelState {model: string; downloaded: boolean; downloadSizeMb?: number; dtype?: string; revision?: string}
export interface LocalTtsPreparation {model?: string; dtype?: string; revision?: string; warm: boolean; backend?: InferenceBackend; models?: ModelState[]}
export interface LocalTtsStatus {models: ModelState[]}
export interface LocalTranslationStatus {models: ModelState[]; version?: 2; tasks?: LocalTranslationDownloadSnapshot['tasks']}
export interface LocalTtsSerializedAudio {audioBase64?: string; offscreenAudioId?: string; timings?: SpeechCue[]; contentType?: string; voice?: string; backend?: InferenceBackend}
export type LocalTranslationFormat = 'plain' | 'inline-markup';
export type LocalTranslationPriority = 'interactive' | 'batch';
export interface LocalTranslationInput {model: LocalTranslationModelId; text: string; sourceLanguage: string; targetLanguage: string; sourceLanguageDetectionText?: string; format?: LocalTranslationFormat; priority?: LocalTranslationPriority}
export interface OffscreenRequestMap {
    READING_ANNOTATION: ReadingAnnotationRequest;
    READING_ANNOTATION_BATCH: ReadingAnnotationBatchRequest;
    READING_ANNOTATION_CANCEL: ReadingAnnotationCancellation;
    VIDEO_AI_TRANSCRIBE: VideoTranscriptionInput;
    VIDEO_AI_PREPARE: VideoPrepareInput;
    VIDEO_AI_CANCEL: {streamId: string; reason?: VideoTranscriptionCancelReason};
    VIDEO_AI_REMOVE_MODEL: {model?: VideoTranscriptionModel};
    VIDEO_AI_SHARE_MODEL: {model?: VideoTranscriptionModel};
    LOCAL_TRANSLATION_TRANSLATE: LocalTranslationInput & {requestId: string};
    LOCAL_TRANSLATION_PREPARE: {model: LocalTranslationModelId; keepWarm?: boolean; preference?: LocalTranslationDownloadSourcePreference; mirrorUrl?: string};
    LOCAL_TRANSLATION_STATUS: object;
    LOCAL_TRANSLATION_PAUSE: {model: LocalTranslationModelId};
    LOCAL_TRANSLATION_REMOVE_MODEL: {model: LocalTranslationModelId};
    CANCEL_LOCAL_TRANSLATION_OFFSCREEN: {requestId: string};
    LOCAL_TTS_SYNTHESIZE: {requestId: string; text: string; language: string; voice: string; speed?: number; preferHandle?: boolean};
    LOCAL_TTS_READ_AUDIO_HANDLE: {offscreenAudioId: string};
    LOCAL_TTS_RELEASE_AUDIO_HANDLE: {offscreenAudioId: string};
    LOCAL_TTS_PREPARE: {keepWarm?: boolean; preference?: 'auto' | 'mirror' | 'official'; customMirrorUrl?: string};
    LOCAL_TTS_STATUS: object;
    LOCAL_TTS_REMOVE_MODEL: object;
    CANCEL_LOCAL_TTS_OFFSCREEN: {requestId: string};
    READ_ALONG_ENQUEUE: Omit<ReadAlongEnqueueCommand, 'type'>;
    READ_ALONG_CONTROL: Omit<ReadAlongControlCommand, 'type'>;
}
export interface OffscreenResponseMap {
    READING_ANNOTATION: ReadingAnnotationResponse;
    READING_ANNOTATION_BATCH: ReadingAnnotationBatchResponse;
    READING_ANNOTATION_CANCEL: InferenceResponse<{cancelled: boolean}>;
    VIDEO_AI_TRANSCRIBE: InferenceResponse<VideoTranscriptionResult>;
    VIDEO_AI_PREPARE: InferenceResponse<VideoPreparationResult>;
    VIDEO_AI_CANCEL: InferenceResponse;
    VIDEO_AI_REMOVE_MODEL: InferenceResponse;
    VIDEO_AI_SHARE_MODEL: InferenceResponse;
    LOCAL_TRANSLATION_TRANSLATE: InferenceResponse<{result: string; requestId?: string; loadMs?: number}>;
    LOCAL_TRANSLATION_PREPARE: InferenceResponse<LocalTranslationDownloadSnapshot>;
    LOCAL_TRANSLATION_STATUS: InferenceResponse<LocalTranslationStatus>;
    LOCAL_TRANSLATION_PAUSE: InferenceResponse<LocalTranslationDownloadSnapshot>;
    LOCAL_TRANSLATION_REMOVE_MODEL: InferenceResponse;
    CANCEL_LOCAL_TRANSLATION_OFFSCREEN: InferenceResponse<{cancelled?: boolean; requestId?: string}>;
    LOCAL_TTS_SYNTHESIZE: InferenceResponse<LocalTtsSerializedAudio & {requestId?: string}>;
    LOCAL_TTS_READ_AUDIO_HANDLE: InferenceResponse<{audioBase64: string; contentType?: string}>;
    LOCAL_TTS_RELEASE_AUDIO_HANDLE: InferenceResponse;
    LOCAL_TTS_PREPARE: InferenceResponse<LocalTtsPreparation>;
    LOCAL_TTS_STATUS: InferenceResponse<LocalTtsStatus>;
    LOCAL_TTS_REMOVE_MODEL: InferenceResponse;
    CANCEL_LOCAL_TTS_OFFSCREEN: InferenceResponse<{cancelled?: boolean; requestId?: string}>;
    READ_ALONG_ENQUEUE: InferenceResponse<{accepted: boolean; bufferedBytes: number}>;
    READ_ALONG_CONTROL: InferenceResponse<{applied: boolean}>;
}
export type OffscreenRequestType = keyof OffscreenRequestMap;
export type KnownOffscreenRequest<K extends OffscreenRequestType = OffscreenRequestType> = {[T in K]: {type: T} & OffscreenRequestMap[T]}[K];
const backend = oneOf('webgpu', 'wasm');
const videoModel = oneOf('tiny', 'base', 'small');
const requestId: Validator<string> = (value): value is string => isString(value) && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
const readAlongSpeed: Validator<number> = (value): value is number => isFiniteNumber(value) && value >= 0.5 && value <= 2;
const readAlongPhase = oneOf('idle', 'preparing', 'buffering', 'playing', 'paused', 'ended', 'error');
const readAlongAction = oneOf('pause', 'resume', 'stop', 'set-rate');
const isSpeechProgressValue: Validator<SpeechProgress> = (value): value is SpeechProgress => parseSpeechProgress(value) !== null;
const readAlongEnqueuePayload = shape<Omit<ReadAlongEnqueueCommand, 'type'>>({
    sessionId: requestId,
    generation: isPositiveSafeInteger,
    utteranceId: requestId,
    text: isNonEmptyString,
    language: isNonEmptyString,
    voice: optional(isNonEmptyString),
    speed: optional(readAlongSpeed),
});
const readAlongControlPayload = shape<Omit<ReadAlongControlCommand, 'type'>>({
    sessionId: requestId,
    action: readAlongAction,
    generation: optional(isPositiveSafeInteger),
    rate: optional(readAlongSpeed),
});
const readAlongEnqueueCommand = shape<ReadAlongEnqueueCommand>({
    type: oneOf('READ_ALONG_ENQUEUE'),
    sessionId: requestId,
    generation: isPositiveSafeInteger,
    utteranceId: requestId,
    text: isNonEmptyString,
    language: isNonEmptyString,
    voice: optional(isNonEmptyString),
    speed: optional(readAlongSpeed),
});
const readAlongControlCommand = shape<ReadAlongControlCommand>({
    type: oneOf('READ_ALONG_CONTROL'),
    sessionId: requestId,
    action: readAlongAction,
    generation: optional(isPositiveSafeInteger),
    rate: optional(readAlongSpeed),
});
const readAlongProgressEvent = shape<ReadAlongProgressEvent>({
    type: oneOf('READ_ALONG_PROGRESS'),
    sessionId: requestId,
    generation: isPositiveSafeInteger,
    utteranceId: requestId,
    progress: isSpeechProgressValue,
    currentTime: isFiniteNumber,
    duration: isFiniteNumber,
});
const readAlongStateEvent = shape<ReadAlongStateEvent>({
    type: oneOf('READ_ALONG_STATE'),
    sessionId: requestId,
    generation: isPositiveSafeInteger,
    phase: readAlongPhase,
    activeUtteranceId: optional(requestId),
    backend: optional(backend),
    errorCode: optional(isString),
    error: optional(isString),
});
const isReadAlongPortCommand: Validator<ReadAlongPortCommand> = (value): value is ReadAlongPortCommand =>
    readAlongEnqueueCommand(value) || readAlongControlCommand(value);
const isReadAlongPortEvent: Validator<ReadAlongPortEvent> = (value): value is ReadAlongPortEvent =>
    readAlongProgressEvent(value) || readAlongStateEvent(value);
const noFields = shape<object>({});
const cueArray = arrayOf(shape<SpeechCue>({startChar: isFiniteNumber, endChar: isFiniteNumber, startTime: isFiniteNumber, endTime: isFiniteNumber}));
const speechCues: Validator<SpeechCue[]> = (value): value is SpeechCue[] => cueArray(value) && parseSpeechCues(value).length === value.length;
const modelState = shape<ModelState>({model: isString, downloaded: isBoolean, downloadSizeMb: optional(isFiniteNumber), dtype: optional(isString), revision: optional(isString)});
export const isLocalTtsPreparation = shape<LocalTtsPreparation>({model: optional(isString), dtype: optional(isString), revision: optional(isString), warm: isBoolean, backend: optional(backend), models: optional(arrayOf(modelState))});
export const isLocalTtsStatus = shape<LocalTtsStatus>({models: arrayOf(modelState)});
const translationTask = shape<LocalTranslationDownloadState>({
    model: isLocalTranslationModel, phase: oneOf('idle', 'queued', 'downloading', 'verifying', 'paused', 'ready', 'error', 'removing'),
    downloadedBytes: isFiniteNumber, totalBytes: isFiniteNumber, bytesPerSecond: isFiniteNumber, updatedAt: isFiniteNumber,
    error: optional(oneOf('network', 'storage', 'integrity', 'unknown')),
});
const translationSnapshot = shape<LocalTranslationDownloadSnapshot>({version: oneOf(2), tasks: arrayOf(translationTask)});
export const isLocalTranslationSnapshot: Validator<LocalTranslationDownloadSnapshot> = (value): value is LocalTranslationDownloadSnapshot => translationSnapshot(value) && normalizeLocalTranslationDownloadSnapshot(value) !== undefined;
export const isLocalTranslationStatus = shape<LocalTranslationStatus>({models: arrayOf(modelState), version: optional(oneOf(2)), tasks: optional((value): value is LocalTranslationDownloadSnapshot['tasks'] => isLocalTranslationSnapshot({version: 2, tasks: value}))});
const localTtsSerializedAudioShape = shape<LocalTtsSerializedAudio & {requestId?: string}>({
    audioBase64: optional(isNonEmptyString),
    offscreenAudioId: optional(requestId),
    timings: optional(speechCues),
    contentType: optional(isString),
    voice: optional(isString),
    backend: optional(backend),
    requestId: optional(requestId),
});
const localTtsSerializedAudio: Validator<LocalTtsSerializedAudio & {requestId?: string}> = (value): value is LocalTtsSerializedAudio & {requestId?: string} =>
    localTtsSerializedAudioShape(value) && (typeof value.audioBase64 === 'string' || typeof value.offscreenAudioId === 'string');
const responses: {[K in OffscreenRequestType]: Validator<OffscreenResponseMap[K]>} = {
    READING_ANNOTATION: isReadingAnnotationResponse,
    READING_ANNOTATION_BATCH: isReadingAnnotationBatchResponse,
    READING_ANNOTATION_CANCEL: response(shape<{cancelled: boolean}>({cancelled: isBoolean})),
    VIDEO_AI_TRANSCRIBE: response(isVideoTranscriptionResult), VIDEO_AI_PREPARE: response(isVideoPreparationResult), VIDEO_AI_CANCEL: response(noFields), VIDEO_AI_REMOVE_MODEL: response(noFields), VIDEO_AI_SHARE_MODEL: response(noFields),
    LOCAL_TRANSLATION_TRANSLATE: response(shape<{result: string; requestId?: string; loadMs?: number}>({result: isString, requestId: optional(requestId), loadMs: optional(isFiniteNumber)})),
    LOCAL_TRANSLATION_PREPARE: response(isLocalTranslationSnapshot), LOCAL_TRANSLATION_STATUS: response(isLocalTranslationStatus), LOCAL_TRANSLATION_PAUSE: response(isLocalTranslationSnapshot), LOCAL_TRANSLATION_REMOVE_MODEL: response(noFields),
    CANCEL_LOCAL_TRANSLATION_OFFSCREEN: response(shape<{cancelled?: boolean; requestId?: string}>({cancelled: optional(isBoolean), requestId: optional(requestId)})),
    LOCAL_TTS_SYNTHESIZE: response(localTtsSerializedAudio),
    LOCAL_TTS_READ_AUDIO_HANDLE: response(shape<{audioBase64: string; contentType?: string}>({audioBase64: isNonEmptyString, contentType: optional(isString)})),
    LOCAL_TTS_RELEASE_AUDIO_HANDLE: response(noFields),
    LOCAL_TTS_PREPARE: response(isLocalTtsPreparation), LOCAL_TTS_STATUS: response(isLocalTtsStatus), LOCAL_TTS_REMOVE_MODEL: response(noFields),
    CANCEL_LOCAL_TTS_OFFSCREEN: response(shape<{cancelled?: boolean; requestId?: string}>({cancelled: optional(isBoolean), requestId: optional(requestId)})),
    READ_ALONG_ENQUEUE: response(shape<{accepted: boolean; bufferedBytes: number}>({accepted: isBoolean, bufferedBytes: isFiniteNumber})),
    READ_ALONG_CONTROL: response(shape<{applied: boolean}>({applied: isBoolean})),
};
const requests: {[K in OffscreenRequestType]: Validator<OffscreenRequestMap[K]>} = {
    READING_ANNOTATION: isReadingAnnotationRequest,
    READING_ANNOTATION_BATCH: isReadingAnnotationBatchRequest,
    READING_ANNOTATION_CANCEL: isReadingAnnotationCancellation,
    VIDEO_AI_TRANSCRIBE: isVideoTranscriptionInput,
    VIDEO_AI_PREPARE: shape<VideoPrepareInput>({
        model: optional(videoModel),
        streamId: optional(isString),
        keepWarm: optional(isBoolean),
        preference: optional(oneOf('official', 'mirror', 'auto')),
        customMirrorUrl: optional((value): value is string => isString(value) && normalizeCustomMirrorUrl(value) !== undefined),
    }),
    VIDEO_AI_CANCEL: shape<OffscreenRequestMap['VIDEO_AI_CANCEL']>({streamId: isNonEmptyString, reason: optional(oneOf('cancel', 'complete'))}),
    VIDEO_AI_REMOVE_MODEL: shape<OffscreenRequestMap['VIDEO_AI_REMOVE_MODEL']>({model: optional(videoModel)}),
    VIDEO_AI_SHARE_MODEL: shape<OffscreenRequestMap['VIDEO_AI_SHARE_MODEL']>({model: optional(videoModel)}),
    LOCAL_TRANSLATION_TRANSLATE: shape<OffscreenRequestMap['LOCAL_TRANSLATION_TRANSLATE']>({requestId, model: isLocalTranslationModel, text: isNonEmptyString, sourceLanguage: isNonEmptyString, targetLanguage: isNonEmptyString, sourceLanguageDetectionText: optional(isString), format: optional(oneOf('plain', 'inline-markup')), priority: optional(oneOf('interactive', 'batch'))}),
    LOCAL_TRANSLATION_PREPARE: shape<OffscreenRequestMap['LOCAL_TRANSLATION_PREPARE']>({
        model: isLocalTranslationModel,
        keepWarm: optional(isBoolean),
        preference: optional(oneOf('auto', 'mirror', 'official')),
        mirrorUrl: optional((value): value is string => isString(value) && normalizeLocalTranslationMirrorUrl(value) !== undefined),
    }),
    LOCAL_TRANSLATION_STATUS: noFields, LOCAL_TRANSLATION_PAUSE: shape<OffscreenRequestMap['LOCAL_TRANSLATION_PAUSE']>({model: isLocalTranslationModel}), LOCAL_TRANSLATION_REMOVE_MODEL: shape<OffscreenRequestMap['LOCAL_TRANSLATION_REMOVE_MODEL']>({model: isLocalTranslationModel}),
    CANCEL_LOCAL_TRANSLATION_OFFSCREEN: shape<OffscreenRequestMap['CANCEL_LOCAL_TRANSLATION_OFFSCREEN']>({requestId}),
    LOCAL_TTS_SYNTHESIZE: shape<OffscreenRequestMap['LOCAL_TTS_SYNTHESIZE']>({requestId, text: isNonEmptyString, language: isNonEmptyString, voice: isNonEmptyString, speed: optional(isFiniteNumber), preferHandle: optional(isBoolean)}),
    LOCAL_TTS_READ_AUDIO_HANDLE: shape<OffscreenRequestMap['LOCAL_TTS_READ_AUDIO_HANDLE']>({offscreenAudioId: requestId}),
    LOCAL_TTS_RELEASE_AUDIO_HANDLE: shape<OffscreenRequestMap['LOCAL_TTS_RELEASE_AUDIO_HANDLE']>({offscreenAudioId: requestId}),
    LOCAL_TTS_PREPARE: shape<OffscreenRequestMap['LOCAL_TTS_PREPARE']>({
        keepWarm: optional(isBoolean),
        preference: optional(oneOf('auto', 'mirror', 'official')),
        customMirrorUrl: optional((value): value is string => isString(value) && normalizeCustomMirrorUrl(value) !== undefined),
    }), LOCAL_TTS_STATUS: noFields, LOCAL_TTS_REMOVE_MODEL: noFields,
    CANCEL_LOCAL_TTS_OFFSCREEN: shape<OffscreenRequestMap['CANCEL_LOCAL_TTS_OFFSCREEN']>({requestId}),
    READ_ALONG_ENQUEUE: readAlongEnqueuePayload,
    READ_ALONG_CONTROL: readAlongControlPayload,
};
export function parseOffscreenRequest<K extends OffscreenRequestType>(type: K, value: unknown): OffscreenRequestMap[K] {
    return parseMessage(value, requests[type], `Offscreen ${type}`);
}
export function parseOffscreenResponse<K extends OffscreenRequestType>(type: K, value: unknown): OffscreenResponseMap[K] {
    // 旧端传来的可选句段损坏不影响有效音频；规范化后对外只暴露真实 SpeechCue。
    if (type === 'LOCAL_TTS_SYNTHESIZE' && isMessageRecord(value) && value.timings !== undefined) {
        value = {...value, timings: parseSpeechCues(value.timings)};
    }
    return parseMessage(value, responses[type], `Offscreen ${type}响应`);
}
export function parseReadAlongPortCommand(value: unknown): ReadAlongPortCommand {
    return parseMessage(value, isReadAlongPortCommand, 'Read-Along 控制指令');
}
export function parseReadAlongPortEvent(value: unknown): ReadAlongPortEvent {
    return parseMessage(value, isReadAlongPortEvent, 'Read-Along 进度事件');
}
