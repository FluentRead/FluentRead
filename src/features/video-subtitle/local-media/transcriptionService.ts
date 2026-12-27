/**
 * @file src/features/video-subtitle/local-media/transcriptionService.ts
 * 文件职责：编排本地音视频离线转写、字幕时间轴整理、批量双语翻译与 SRT/WebVTT/Markdown 导出会话。
 * 主要内容：复用后台 Whisper 与本机 Qwen3 ASR 协议逐窗推理并实时推送字幕，支持可取消并发翻译、失败重试与防迟到回写，最终复用既有导出器生成多格式双语字幕文件。
 * 模块边界：不直接操作 DOM 或持有 Object URL，后台消息、解码与翻译能力均通过端口注入，销毁或取消时主动通知后台释放推理流。
 */
import {isAbortError} from '@/src/shared/function/abort';
import {services, servicesType} from '@/src/core/config/catalog';
import type {VideoTranscriptionProvider} from '@/src/core/config/model';
import {NATIVE_QWEN_ASR_MODEL} from '@/src/core/messaging/video';
import {localModelResidencyLimit} from '@/src/shared/onnx/modelResidency';
import {normalizeVideoLocalTranscriptionModel, type VideoLocalTranscriptionModel} from '../transcription';
import {
    computeLocalMediaCacheFingerprint,
    VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE,
    VIDEO_AI_SUBTITLE_CACHE_SET_MESSAGE,
} from '../transcriptionCache';
import {sendVideoSubtitleRequest} from '../content/backgroundClient';
import {requestDownloadedLocalVideoModels} from '../content/localModelReadiness';
import {encodeVideoAiPcm16Base64} from '../content/video-ai/audioWindow';
import {VideoAiRequestSession} from '../content/video-ai/requestSession';
import {alignVideoAiSegmentsToSpeech} from '../content/video-ai/speechAlignment';
import {remapPackedCues, type PackCueInput, type SpeechSpliceMap} from '../offscreen/speechPacker';
import {VideoAiTranscriptStabilizer, type VideoAiStabilizedCue} from '../content/video-ai/streamingTranscript';
import {createIncrementalCueMerger, mergeVideoAiSubtitleCues, normalizeVideoAiSubtitleTimeline} from '../content/video-ai/cueTimeline';
import {consolidateVideoAiFullCues} from '../content/video-ai/fullCapture';
import {isVideoSubtitleInTargetLanguage} from '../content/subtitleLanguage';
import {serializeSubtitleFile, type SubtitleExportFormat} from '../content/subtitleExport';
import {sanitizeSubtitleFilename, type VideoSubtitleCue} from '../content/youtubeSubtitleData';
import {decodeLocalMediaToPcm16k, sliceLocalMediaWindows, type LocalMediaAudioSource, type LocalMediaDecodePorts} from './audioDecoder';
import {validateLocalMediaFile} from './mediaValidation';
import {
    LOCAL_MEDIA_BINARY_CHANNEL_NAME,
    type LocalMediaBinaryChannelMessage,
} from '../transcription';
import type {VideoTranscriptionResult} from '@/src/core/messaging/video';

export const LOCAL_MEDIA_DIRECT_MEDIA_CHANNEL_NAME = 'fluentread-direct-media-stream-v1' as const;

export interface LocalMediaBlobStreamWindow {
    readonly startMs: number;
    readonly endMs: number;
    readonly pcm: Float32Array;
    readonly sequence: number;
    readonly spliceMap?: SpeechSpliceMap;
    readonly strippedSilenceMs?: number;
}

export interface LocalMediaStreamBlobCueWord {
    readonly text: string;
    readonly startMs: number;
    readonly endMs: number;
}

export interface LocalMediaStreamBlobCue {
    readonly startMs: number;
    readonly endMs: number;
    readonly text: string;
    readonly words?: readonly LocalMediaStreamBlobCueWord[];
}

export interface LocalMediaStreamBlobCueDelta {
    readonly sequence: number;
    readonly windowStartMs: number;
    readonly windowEndMs: number;
    readonly cues: readonly LocalMediaStreamBlobCue[];
    readonly strippedSilenceMs?: number;
    readonly detectedLanguage?: string;
    readonly languageConfidence?: number;
    readonly model?: string;
    readonly backend?: 'webgpu' | 'wasm';
    readonly inferenceMs?: number;
    readonly decodeMs?: number;
    readonly audioDurationMs?: number;
}

export interface LocalMediaBlobStreamRequest {
    readonly streamId: string;
    readonly file: Blob;
    readonly model: string;
    readonly sourceLanguage: string;
    readonly seekToMs?: number;
    readonly signal: AbortSignal;
    readonly onWindow?: (window: LocalMediaBlobStreamWindow) => Promise<void> | void;
}

export interface LocalMediaBlobStreamAsrRequest {
    readonly streamId: string;
    readonly file: Blob;
    readonly model: string;
    readonly sourceLanguage: string;
    readonly seekToMs?: number;
    readonly enableVad?: boolean;
    readonly firstWindowMs?: number;
    readonly windowMs?: number;
    readonly overlapMs?: number;
    readonly expectedDurationMs?: number;
    readonly probeSubtitles?: boolean;
    readonly signal: AbortSignal;
    readonly onCueDelta?: (delta: LocalMediaStreamBlobCueDelta) => Promise<void> | void;
}

export interface LocalMediaBlobStreamResult {
    readonly handled: boolean;
    readonly subtitles?: readonly {readonly startMs: number; readonly endMs: number; readonly text: string}[];
    readonly language?: string;
    readonly fallback?: 'whole-file' | 'pcm16';
    readonly fallbackReason?: string;
    readonly durationMs?: number;
    readonly windowCount?: number;
    readonly inferredWindows?: number;
    readonly vadStrippedMs?: number;
    readonly tier?: string;
}

export type LocalMediaDirectBlobChannelMessage =
    | {readonly kind: 'stream-blob-ping'; readonly requestId: string}
    | {readonly kind: 'stream-blob-pong'; readonly requestId: string; readonly supportsStreamBlobAsr?: boolean}
    | {
        readonly kind: 'stream-blob';
        readonly requestId: string;
        readonly streamId: string;
        readonly file: Blob;
        readonly model: string;
        readonly sourceLanguage: string;
        readonly seekToMs?: number;
        readonly enableVad?: boolean;
        readonly backpressure?: boolean;
    }
    | {
        readonly kind: 'stream-blob-asr';
        readonly requestId: string;
        readonly file: Blob;
        readonly streamId?: string;
        readonly model?: string;
        readonly sourceLanguage?: string;
        readonly seekToMs?: number;
        readonly enableVad?: boolean;
        readonly firstWindowMs?: number;
        readonly windowMs?: number;
        readonly overlapMs?: number;
        readonly expectedDurationMs?: number;
        readonly probeSubtitles?: boolean;
    }
    | {
        readonly kind: 'stream-blob-cue-delta';
        readonly requestId: string;
        readonly delta: LocalMediaStreamBlobCueDelta;
    }
    | {
        readonly kind: 'stream-blob-window';
        readonly requestId: string;
        readonly window: LocalMediaBlobStreamWindow;
    }
    | {
        readonly kind: 'stream-blob-ack';
        readonly requestId: string;
        readonly sequence: number;
    }
    | {
        readonly kind: 'stream-blob-cancel';
        readonly requestId: string;
    }
    | {
        readonly kind: 'stream-blob-result';
        readonly requestId: string;
        readonly result: LocalMediaBlobStreamResult;
    };

export interface LocalMediaDirectBinaryTransport {
    transcribePcm16(request: {
        streamId: string;
        model: string;
        sourceLanguage: string;
        pcm16: Int16Array;
        signal: AbortSignal;
    }): Promise<VideoTranscriptionResult | null>;
    streamBlob?(request: LocalMediaBlobStreamRequest): Promise<LocalMediaBlobStreamResult | null>;
    streamBlobAsr?(request: LocalMediaBlobStreamAsrRequest): Promise<LocalMediaBlobStreamResult | null>;
    close(): void;
}

interface BlobStreamEndpoint {
    onmessage: ((event: MessageEvent<unknown>) => void) | null;
    postMessage(message: unknown): void;
    close(): void;
}

/**
 * 基于 MessagePort 或同源 BroadcastChannel 发送零拷贝 File/Blob 引用，
 * 供 Offscreen BlobSource 按需 slice() 流式解封装；支持 stream-blob-asr（仅回传 JSON cue 增量，0 B PCM IPC），
 * 未握手或不支持时返回 null 供上层平滑回退。
 */
export function createBlobStreamClient(
    endpoint: BlobStreamEndpoint,
    handshakeTimeoutMs: number = 120,
    requestTimeoutMs: number = 120_000,
): {
    streamBlob(request: LocalMediaBlobStreamRequest): Promise<LocalMediaBlobStreamResult | null>;
    streamBlobAsr(request: LocalMediaBlobStreamAsrRequest): Promise<LocalMediaBlobStreamResult | null>;
    close(): void;
} {
    const pending = new Map<string, {
        resolve: (value: LocalMediaBlobStreamResult | null) => void;
        onWindow?: (window: LocalMediaBlobStreamWindow) => Promise<void> | void;
        onCueDelta?: (delta: LocalMediaStreamBlobCueDelta) => Promise<void> | void;
        onTimeout: () => void;
        windowChain: Promise<void>;
        timer: ReturnType<typeof setTimeout>;
    }>();
    let readyPromise: Promise<boolean> | null = null;
    let supportsStreamBlobAsr = false;
    let closed = false;

    const resetIdleTimer = (entry: {timer: ReturnType<typeof setTimeout>; onTimeout: () => void}) => {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(entry.onTimeout, requestTimeoutMs);
    };

    endpoint.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data as LocalMediaDirectBlobChannelMessage | null;
        if (!data || typeof data !== 'object' || typeof data.requestId !== 'string') return;
        const entry = pending.get(data.requestId);
        if (!entry) return;
        if (data.kind === 'stream-blob-pong') {
            supportsStreamBlobAsr = data.supportsStreamBlobAsr === true;
            clearTimeout(entry.timer);
            pending.delete(data.requestId);
            entry.resolve({handled: true});
            return;
        }
        if (data.kind === 'stream-blob-cue-delta') {
            resetIdleTimer(entry);
            const delta = data.delta;
            entry.windowChain = entry.windowChain
                .then(async () => {
                    await entry.onCueDelta?.(delta);
                })
                .catch(() => undefined);
            return;
        }
        if (data.kind === 'stream-blob-window') {
            resetIdleTimer(entry);
            const requestId = data.requestId;
            const window = data.window;
            entry.windowChain = entry.windowChain
                .then(async () => {
                    await entry.onWindow?.(window);
                })
                .catch(() => undefined)
                .then(() => {
                    if (!closed && pending.get(requestId) === entry) {
                        endpoint.postMessage({
                            kind: 'stream-blob-ack',
                            requestId,
                            sequence: window.sequence,
                        } satisfies LocalMediaDirectBlobChannelMessage);
                    }
                });
            return;
        }
        if (data.kind !== 'stream-blob-result') return;
        clearTimeout(entry.timer);
        pending.delete(data.requestId);
        void entry.windowChain.then(() => entry.resolve(data.result));
    };

    const ensureHandshake = (): Promise<boolean> => {
        if (readyPromise) return readyPromise;
        const pendingHandshake = new Promise<boolean>((resolve) => {
            const requestId = `blob-ping:${crypto.randomUUID()}`;
            const onTimeout = () => {
                pending.delete(requestId);
                resolve(false);
            };
            const timer = setTimeout(onTimeout, handshakeTimeoutMs);
            pending.set(requestId, {
                resolve: () => resolve(true),
                onTimeout,
                windowChain: Promise.resolve(),
                timer,
            });
            endpoint.postMessage({kind: 'stream-blob-ping', requestId} satisfies LocalMediaDirectBlobChannelMessage);
        }).then((ok) => {
            if (!ok && readyPromise === pendingHandshake) readyPromise = null;
            return ok;
        });
        readyPromise = pendingHandshake;
        return pendingHandshake;
    };

    const sendStreamRequest = (
        signal: AbortSignal,
        messageBuilder: (requestId: string) => LocalMediaDirectBlobChannelMessage,
        callbacks: {
            onWindow?: (window: LocalMediaBlobStreamWindow) => Promise<void> | void;
            onCueDelta?: (delta: LocalMediaStreamBlobCueDelta) => Promise<void> | void;
        },
    ): Promise<LocalMediaBlobStreamResult | null> => {
        const requestId = `blob:${crypto.randomUUID()}`;
        return new Promise<LocalMediaBlobStreamResult | null>((resolve) => {
            const entry = {
                resolve: (value: LocalMediaBlobStreamResult | null) => finish(value),
                ...callbacks,
                onTimeout: () => finish(null),
                windowChain: Promise.resolve(),
                timer: undefined as unknown as ReturnType<typeof setTimeout>,
            };
            const finish = (value: LocalMediaBlobStreamResult | null) => {
                clearTimeout(entry.timer);
                signal.removeEventListener('abort', onAbort);
                pending.delete(requestId);
                resolve(value);
            };
            const onAbort = () => {
                endpoint.postMessage({kind: 'stream-blob-cancel', requestId} satisfies LocalMediaDirectBlobChannelMessage);
                finish(null);
            };
            entry.timer = setTimeout(entry.onTimeout, requestTimeoutMs);
            signal.addEventListener('abort', onAbort, {once: true});
            pending.set(requestId, entry);
            endpoint.postMessage(messageBuilder(requestId));
        });
    };

    return {
        async streamBlob(request): Promise<LocalMediaBlobStreamResult | null> {
            if (closed || request.signal.aborted) return null;
            const available = await ensureHandshake();
            if (!available || closed || request.signal.aborted) return null;
            return sendStreamRequest(
                request.signal,
                (requestId) => ({
                    kind: 'stream-blob',
                    requestId,
                    streamId: request.streamId,
                    file: request.file,
                    model: request.model,
                    sourceLanguage: request.sourceLanguage,
                    enableVad: true,
                    backpressure: true,
                    ...(request.seekToMs !== undefined ? {seekToMs: request.seekToMs} : {}),
                }),
                {onWindow: request.onWindow},
            );
        },
        async streamBlobAsr(request): Promise<LocalMediaBlobStreamResult | null> {
            if (closed || request.signal.aborted) return null;
            const available = await ensureHandshake();
            if (!available || !supportsStreamBlobAsr || closed || request.signal.aborted) return null;
            return sendStreamRequest(
                request.signal,
                (requestId) => ({
                    kind: 'stream-blob-asr',
                    requestId,
                    streamId: request.streamId,
                    file: request.file,
                    model: request.model,
                    sourceLanguage: request.sourceLanguage,
                    enableVad: request.enableVad ?? true,
                    probeSubtitles: request.probeSubtitles ?? true,
                    ...(request.seekToMs !== undefined ? {seekToMs: request.seekToMs} : {}),
                    ...(request.firstWindowMs !== undefined ? {firstWindowMs: request.firstWindowMs} : {}),
                    ...(request.windowMs !== undefined ? {windowMs: request.windowMs} : {}),
                    ...(request.overlapMs !== undefined ? {overlapMs: request.overlapMs} : {}),
                    ...(request.expectedDurationMs !== undefined ? {expectedDurationMs: request.expectedDurationMs} : {}),
                }),
                {onCueDelta: request.onCueDelta},
            );
        },
        close(): void {
            if (closed) return;
            closed = true;
            supportsStreamBlobAsr = false;
            for (const [requestId, entry] of pending.entries()) {
                clearTimeout(entry.timer);
                if (!requestId.startsWith('blob-ping:')) {
                    endpoint.postMessage({kind: 'stream-blob-cancel', requestId} satisfies LocalMediaDirectBlobChannelMessage);
                }
                entry.resolve(null);
            }
            pending.clear();
            endpoint.onmessage = null;
            endpoint.close();
        },
    };
}

/** 将归一化 Float32 PCM 量化为 Int16Array，供同源二进制通道零 Base64 直传。 */
export function encodePcmFloat32ToInt16(samples: Float32Array): Int16Array {
    const out = new Int16Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
        const clamped = Math.max(-1, Math.min(1, samples[index]!));
        out[index] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return out;
}

/**
 * 创建同源 BroadcastChannel 二进制转写传输：
 * 绕过 Base64 编码与 Background SW 双跳；Offscreen 未响应握手或环境不支持时返回 null 供调用方透明回退。
 */
export function createDirectBinaryTranscriptionTransport(
    channelName: string = LOCAL_MEDIA_BINARY_CHANNEL_NAME,
    handshakeTimeoutMs: number = 120,
    requestTimeoutMs: number = 120_000,
): LocalMediaDirectBinaryTransport | null {
    if (typeof BroadcastChannel === 'undefined') return null;
    const channel = new BroadcastChannel(channelName);
    const pending = new Map<string, {
        resolve: (value: VideoTranscriptionResult | null) => void;
        reject?: (error: unknown) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    let readyPromise: Promise<boolean> | null = null;
    let closed = false;

    channel.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data as LocalMediaBinaryChannelMessage | null;
        if (!data || typeof data !== 'object' || typeof data.requestId !== 'string') return;
        const entry = pending.get(data.requestId);
        if (!entry) return;
        if (data.kind === 'pong') {
            clearTimeout(entry.timer);
            pending.delete(data.requestId);
            entry.resolve({text: '', segments: []});
            return;
        }
        if (data.kind !== 'transcribe-result') return;
        clearTimeout(entry.timer);
        pending.delete(data.requestId);
        if (data.success) entry.resolve(data.result);
        else entry.reject?.(new Error(data.error || '本地离线识别失败'));
    };

    const ensureHandshake = (): Promise<boolean> => {
        if (readyPromise) return readyPromise;
        const pendingHandshake = new Promise<boolean>((resolve) => {
            const requestId = `ping:${crypto.randomUUID()}`;
            const timer = setTimeout(() => {
                pending.delete(requestId);
                resolve(false);
            }, handshakeTimeoutMs);
            pending.set(requestId, {
                resolve: () => resolve(true),
                timer,
            });
            channel.postMessage({kind: 'ping', requestId} satisfies LocalMediaBinaryChannelMessage);
        }).then((ok) => {
            if (!ok && readyPromise === pendingHandshake) readyPromise = null;
            return ok;
        });
        readyPromise = pendingHandshake;
        return pendingHandshake;
    };

    let blobClient: ReturnType<typeof createBlobStreamClient> | null = null;

    return {
        async transcribePcm16(request): Promise<VideoTranscriptionResult | null> {
            if (closed || request.signal.aborted) return null;
            const available = await ensureHandshake();
            if (!available || closed || request.signal.aborted) return null;
            const requestId = `pcm:${crypto.randomUUID()}`;
            return new Promise<VideoTranscriptionResult | null>((resolve, reject) => {
                const finish = (value: VideoTranscriptionResult | null) => {
                    clearTimeout(timer);
                    request.signal.removeEventListener('abort', onAbort);
                    pending.delete(requestId);
                    resolve(value);
                };
                const onAbort = () => finish(null);
                const timer = setTimeout(() => finish(null), requestTimeoutMs);
                request.signal.addEventListener('abort', onAbort, {once: true});
                pending.set(requestId, {
                    resolve: finish,
                    reject: (error) => {
                        clearTimeout(timer);
                        request.signal.removeEventListener('abort', onAbort);
                        reject(error);
                    },
                    timer,
                });
                channel.postMessage({
                    kind: 'transcribe-pcm16',
                    requestId,
                    streamId: request.streamId,
                    model: request.model,
                    sourceLanguage: request.sourceLanguage,
                    pcm16: request.pcm16,
                } satisfies LocalMediaBinaryChannelMessage);
            });
        },
        async streamBlob(request): Promise<LocalMediaBlobStreamResult | null> {
            if (closed || request.signal.aborted) return null;
            blobClient ??= createBlobStreamClient(
                new BroadcastChannel(LOCAL_MEDIA_DIRECT_MEDIA_CHANNEL_NAME),
                handshakeTimeoutMs,
                requestTimeoutMs,
            );
            return blobClient.streamBlob(request);
        },
        async streamBlobAsr(request): Promise<LocalMediaBlobStreamResult | null> {
            if (closed || request.signal.aborted) return null;
            blobClient ??= createBlobStreamClient(
                new BroadcastChannel(LOCAL_MEDIA_DIRECT_MEDIA_CHANNEL_NAME),
                handshakeTimeoutMs,
                requestTimeoutMs,
            );
            return blobClient.streamBlobAsr(request);
        },
        close(): void {
            if (closed) return;
            closed = true;
            blobClient?.close();
            blobClient = null;
            for (const entry of pending.values()) {
                entry.resolve(null);
            }
            pending.clear();
            channel.onmessage = null;
            channel.close();
        },
    };
}

export const LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY = 'fluentread-local-media-checkpoints-v1' as const;
export const MAX_LOCAL_MEDIA_CHECKPOINTS = 8;
export const MAX_LOCAL_MEDIA_CHECKPOINT_CUES = 4_000;
export const MAX_LOCAL_MEDIA_CHECKPOINT_BYTES = 512 * 1024;
export const MAX_LOCAL_MEDIA_CHECKPOINT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface LocalMediaCheckpointIdentity {
    readonly key: string;
    readonly fingerprint: string;
    readonly provider: VideoTranscriptionProvider;
    readonly model: VideoLocalTranscriptionModel | typeof NATIVE_QWEN_ASR_MODEL;
    readonly sourceLanguage: string;
    readonly nativeBaseUrl?: string;
}

export interface LocalMediaPartialCheckpoint extends LocalMediaCheckpointIdentity {
    readonly version: 1;
    readonly resumeAtMs: number;
    readonly windowIndex: number;
    readonly durationMs: number;
    readonly cues: readonly VideoSubtitleCue[];
    readonly updatedAt: number;
}

export interface LocalMediaCheckpointStore {
    load(key: string): LocalMediaPartialCheckpoint | null;
    save(checkpoint: LocalMediaPartialCheckpoint): void;
    remove(key: string): void;
}

/** 根据文件指纹、推理方式、模型与源语言生成稳定的断点续传键。 */
export function buildLocalMediaCheckpointKey(identity: Omit<LocalMediaCheckpointIdentity, 'key'>): string {
    return JSON.stringify([
        1,
        identity.fingerprint,
        identity.provider,
        identity.model,
        identity.sourceLanguage,
        identity.provider === 'native-qwen' ? (identity.nativeBaseUrl ?? '') : '',
    ]);
}

function isValidCheckpointCueArray(value: unknown): value is VideoSubtitleCue[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LOCAL_MEDIA_CHECKPOINT_CUES) return false;
    for (const item of value) {
        if (!item || typeof item !== 'object') return false;
        const cue = item as {startMs?: unknown; durationMs?: unknown; text?: unknown};
        if (typeof cue.startMs !== 'number' || !Number.isFinite(cue.startMs)
            || typeof cue.durationMs !== 'number' || !Number.isFinite(cue.durationMs)
            || typeof cue.text !== 'string' || !cue.text.trim()) {
            return false;
        }
    }
    return true;
}

function isValidCheckpointEntry(key: string, value: unknown, now: number): value is LocalMediaPartialCheckpoint {
    if (!value || typeof value !== 'object') return false;
    const item = value as Partial<LocalMediaPartialCheckpoint>;
    if (item.version !== 1 || item.key !== key) return false;
    if (typeof item.fingerprint !== 'string' || !item.fingerprint) return false;
    if (item.provider !== 'browser' && item.provider !== 'native-qwen') return false;
    if (typeof item.model !== 'string' || !item.model) return false;
    if (typeof item.sourceLanguage !== 'string' || !item.sourceLanguage) return false;
    if (typeof item.resumeAtMs !== 'number' || !Number.isFinite(item.resumeAtMs) || item.resumeAtMs <= 0) return false;
    if (typeof item.windowIndex !== 'number' || !Number.isInteger(item.windowIndex) || item.windowIndex < 0) return false;
    if (typeof item.durationMs !== 'number' || !Number.isFinite(item.durationMs) || item.durationMs < 0) return false;
    if (typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt)) return false;
    if (now - item.updatedAt > MAX_LOCAL_MEDIA_CHECKPOINT_AGE_MS) return false;
    return isValidCheckpointCueArray(item.cues);
}

function serializedByteLength(value: unknown): number {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function readDefaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
    try {
        return typeof globalThis.localStorage === 'object' && globalThis.localStorage ? globalThis.localStorage : null;
    } catch {
        return null;
    }
}

/** 创建有界（条数/字幕数/字节数/TTL）的本地媒体转写断点存储，默认使用 localStorage 并在不可用时安全退化。 */
export function createLocalMediaCheckpointStore(
    storage: Pick<Storage, 'getItem' | 'setItem'> | null = readDefaultStorage(),
    now: () => number = () => Date.now(),
): LocalMediaCheckpointStore {
    const readMap = (timestamp: number): Record<string, LocalMediaPartialCheckpoint> => {
        let raw: string | null;
        try {
            raw = storage!.getItem(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY);
        } catch {
            return {};
        }
        if (!raw) return {};
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return {};
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const result: Record<string, LocalMediaPartialCheckpoint> = {};
        for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
            if (isValidCheckpointEntry(key, entry, timestamp)) {
                result[key] = entry;
            }
        }
        return result;
    };

    const writeMap = (map: Record<string, LocalMediaPartialCheckpoint>): void => {
        const sorted = Object.values(map).sort((left, right) => left.updatedAt - right.updatedAt);
        while (sorted.length > MAX_LOCAL_MEDIA_CHECKPOINTS) sorted.shift();
        const buildRecord = () => {
            const record: Record<string, LocalMediaPartialCheckpoint> = {};
            for (const entry of sorted) record[entry.key] = entry;
            return record;
        };
        let record = buildRecord();
        while (sorted.length > 0 && serializedByteLength(record) > MAX_LOCAL_MEDIA_CHECKPOINT_BYTES) {
            sorted.shift();
            record = buildRecord();
        }
        try {
            storage!.setItem(LOCAL_MEDIA_CHECKPOINT_STORAGE_KEY, JSON.stringify(record));
        } catch {
            // 存储配额耗尽或受浏览器隐私策略限制时忽略写入，不中断转写主流程。
        }
    };

    return {
        load(key: string): LocalMediaPartialCheckpoint | null {
            if (!storage) return null;
            const timestamp = now();
            const map = readMap(timestamp);
            return map[key] ?? null;
        },
        save(checkpoint: LocalMediaPartialCheckpoint): void {
            if (!storage) return;
            const timestamp = now();
            if (!isValidCheckpointEntry(checkpoint.key, checkpoint, timestamp)) return;
            if (serializedByteLength(checkpoint) > MAX_LOCAL_MEDIA_CHECKPOINT_BYTES) return;
            const map = readMap(timestamp);
            map[checkpoint.key] = {
                ...checkpoint,
                cues: checkpoint.cues.map(({startMs, durationMs, text}) => ({startMs, durationMs, text})),
            };
            writeMap(map);
        },
        remove(key: string): void {
            if (!storage) return;
            const map = readMap(now());
            if (!(key in map)) return;
            delete map[key];
            writeMap(map);
        },
    };
}

export type LocalMediaTranscriptionPhase =
    | 'idle'
    | 'checking'
    | 'decoding'
    | 'transcribing'
    | 'translating'
    | 'ready'
    | 'error';

export type LocalMediaExportMode = 'original' | 'translated' | 'bilingual';

export interface LocalMediaCue extends VideoSubtitleCue {
    translation?: string;
    translationError?: string;
}

export interface LocalMediaSessionSnapshot {
    readonly phase: LocalMediaTranscriptionPhase;
    readonly progress: number;
    readonly windowIndex: number;
    readonly windowCount: number;
    readonly translatedCount: number;
    readonly failedTranslationCount: number;
    readonly totalCues: number;
    readonly durationMs: number;
    readonly cues: readonly LocalMediaCue[];
    readonly error: string;
}

export interface LocalMediaTranscriptionPorts {
    send(message: unknown): Promise<unknown>;
    translate(text: string, signal: AbortSignal, sourceLanguage?: string): Promise<string>;
    translateBatch?(texts: string[], signal: AbortSignal, sourceLanguage?: string): Promise<string[]>;
    getModel(): VideoLocalTranscriptionModel;
    getSourceLanguage(): string;
    getTargetLanguage(): string;
    getProvider(): VideoTranscriptionProvider;
    getNativeBaseUrl(): string;
    getTranslationService?: () => string;
    decode?: LocalMediaDecodePorts;
    directBinary?: LocalMediaDirectBinaryTransport | null;
    checkpoints?: LocalMediaCheckpointStore | null;
    onUpdate(snapshot: LocalMediaSessionSnapshot): void;
}

const TRANSLATION_CONCURRENCY = 3;
const TRANSLATION_PROGRESS_THROTTLE_MS = 150;
const LOCAL_MEDIA_LLM_BATCH_SIZE = 20;
const LOCAL_MEDIA_MT_BATCH_SIZE = 24;

function resolveLocalMediaBatchSize(translationService: string | undefined): number {
    return translationService && servicesType.isAI(translationService)
        ? LOCAL_MEDIA_LLM_BATCH_SIZE
        : LOCAL_MEDIA_MT_BATCH_SIZE;
}

function shouldPhaseSeparateTranslation(
    provider: VideoTranscriptionProvider,
    translationService: string | undefined,
): boolean {
    const isLocalMt = translationService === services.localTranslation || translationService === services.chromeTranslator;
    return isLocalMt && (provider !== 'native-qwen' || localModelResidencyLimit() === 1);
}

async function buildLocalMediaCacheRequest(
    source: LocalMediaAudioSource,
    provider: VideoTranscriptionProvider,
    model: VideoLocalTranscriptionModel,
    sourceLanguage: string,
    nativeBaseUrl: string,
): Promise<Record<string, unknown> | null> {
    if (typeof Blob === 'undefined' || !(source instanceof Blob)) return null;
    try {
        const fingerprint = await computeLocalMediaCacheFingerprint(source);
        return {
            source: {mediaId: fingerprint},
            model: provider === 'native-qwen' ? NATIVE_QWEN_ASR_MODEL : model,
            sourceLanguage,
            provider,
            ...(provider === 'native-qwen' ? {nativeBaseUrl} : {}),
        };
    } catch {
        return null;
    }
}

async function readLocalMediaCachedCues(
    send: LocalMediaTranscriptionPorts['send'],
    cacheRequest: Record<string, unknown>,
): Promise<VideoSubtitleCue[] | null> {
    try {
        const response = await send({
            type: VIDEO_AI_SUBTITLE_CACHE_GET_MESSAGE,
            ...cacheRequest,
        }) as {success?: unknown; hit?: unknown; cues?: unknown} | null;
        if (!response || response.success !== true || response.hit !== true || !Array.isArray(response.cues) || response.cues.length === 0) {
            return null;
        }
        const cues: VideoSubtitleCue[] = [];
        for (const item of response.cues) {
            if (!item || typeof item !== 'object') return null;
            const cue = item as {startMs?: unknown; durationMs?: unknown; text?: unknown};
            if (typeof cue.startMs !== 'number' || !Number.isFinite(cue.startMs)
                || typeof cue.durationMs !== 'number' || !Number.isFinite(cue.durationMs)
                || typeof cue.text !== 'string' || !cue.text.trim()) {
                return null;
            }
            cues.push({startMs: cue.startMs, durationMs: cue.durationMs, text: cue.text});
        }
        return cues;
    } catch {
        return null;
    }
}

function normalizeTranslationKey(text: string): string {
    return text.trim().replace(/\s+/gu, ' ');
}

function finalizeTranscriptCues(rawCues: readonly VideoAiStabilizedCue[]): VideoSubtitleCue[] {
    const finalized = rawCues.map(cue => ({...cue, partial: false, availableAtMs: 0, translationAvailableAtMs: 0}));
    const merged = mergeVideoAiSubtitleCues(finalized) as VideoAiStabilizedCue[];
    const consolidated = consolidateVideoAiFullCues(merged);
    return normalizeVideoAiSubtitleTimeline(consolidated).map(({startMs, durationMs, text}) => ({
        startMs,
        durationMs,
        text,
    }));
}

export function buildLocalMediaExport(
    baseName: string,
    cues: readonly LocalMediaCue[],
    mode: LocalMediaExportMode,
    format: SubtitleExportFormat,
): {filename: string; text: string; mime: string} {
    const prepared: VideoSubtitleCue[] = [];
    for (const cue of cues) {
        const translation = cue.translation?.trim() || '';
        if (mode === 'original') {
            prepared.push({startMs: cue.startMs, durationMs: cue.durationMs, text: cue.text});
        } else if (mode === 'translated') {
            if (translation) prepared.push({startMs: cue.startMs, durationMs: cue.durationMs, text: translation});
        } else {
            const text = translation && translation !== cue.text ? `${cue.text}\n${translation}` : cue.text;
            prepared.push({startMs: cue.startMs, durationMs: cue.durationMs, text});
        }
    }
    const serialized = serializeSubtitleFile(prepared, format);
    const stripped = baseName.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/gu, '').replace(/^\.+|\.+$/gu, '').trim();
    const safeName = stripped ? sanitizeSubtitleFilename(stripped) : 'local-media';
    return {
        filename: `${safeName}-${mode}.${serialized.extension}`,
        text: serialized.text,
        mime: serialized.mime,
    };
}

export class LocalMediaTranscriptionSession {
    private phase: LocalMediaTranscriptionPhase = 'idle';
    private progress = 0;
    private windowIndex = 0;
    private windowCount = 0;
    private durationMs = 0;
    private cues: LocalMediaCue[] = [];
    private error = '';
    private revision = 0;
    private disposed = false;
    private controller: AbortController | null = null;
    private progressEmitTimer: ReturnType<typeof setTimeout> | null = null;
    private progressEmitDirty = false;
    private lastProgressEmitAt = 0;
    private readonly requests = new VideoAiRequestSession(`local-media:${crypto.randomUUID()}`);
    private readonly workerStreamIds = new Map<number, string>();
    private readonly checkpointStore: LocalMediaCheckpointStore | null;
    private activeCheckpointKey: string | null = null;

    constructor(private readonly ports: LocalMediaTranscriptionPorts) {
        this.checkpointStore = ports.checkpoints !== undefined ? ports.checkpoints : createLocalMediaCheckpointStore();
    }

    getSnapshot(): LocalMediaSessionSnapshot {
        let translatedCount = 0;
        let failedTranslationCount = 0;
        for (const cue of this.cues) {
            if (cue.translation) translatedCount += 1;
            else if (cue.translationError) failedTranslationCount += 1;
        }
        return {
            phase: this.phase,
            progress: this.progress,
            windowIndex: this.windowIndex,
            windowCount: this.windowCount,
            translatedCount,
            failedTranslationCount,
            totalCues: this.cues.length,
            durationMs: this.durationMs,
            cues: this.cues.map(cue => ({...cue})),
            error: this.error,
        };
    }

    async transcribe(
        source: LocalMediaAudioSource,
        translateAfter: boolean | (() => boolean) = true,
    ): Promise<boolean> {
        if (this.disposed) return false;
        this.abortActive('cancel');
        const revision = ++this.revision;
        const controller = new AbortController();
        this.controller = controller;
        this.cues = [];
        this.error = '';
        this.windowIndex = 0;
        this.windowCount = 0;
        this.durationMs = 0;
        this.phase = 'checking';
        this.progress = 0;
        this.emit();

        try {
            const provider = this.ports.getProvider();
            const model = normalizeVideoLocalTranscriptionModel(this.ports.getModel());
            const sourceLanguage = this.ports.getSourceLanguage();
            const nativeBaseUrl = this.ports.getNativeBaseUrl();
            const cacheRequest = await buildLocalMediaCacheRequest(source, provider, model, sourceLanguage, nativeBaseUrl);
            if (!this.isCurrent(revision, controller.signal)) return false;
            const checkpointIdentity: LocalMediaCheckpointIdentity | null = cacheRequest
                ? (() => {
                    const fingerprint = (cacheRequest.source as {mediaId: string}).mediaId;
                    const resolvedModel = cacheRequest.model as VideoLocalTranscriptionModel | typeof NATIVE_QWEN_ASR_MODEL;
                    const base = {
                        fingerprint,
                        provider,
                        model: resolvedModel,
                        sourceLanguage,
                        ...(provider === 'native-qwen' ? {nativeBaseUrl} : {}),
                    };
                    return {key: buildLocalMediaCheckpointKey(base), ...base};
                })()
                : null;
            this.activeCheckpointKey = checkpointIdentity?.key ?? null;
            const clearActiveCheckpoint = (): void => {
                if (this.activeCheckpointKey) {
                    this.checkpointStore?.remove(this.activeCheckpointKey);
                }
            };
            const matchesCheckpointIdentity = (
                candidate: LocalMediaPartialCheckpoint,
                expected: LocalMediaCheckpointIdentity,
            ): boolean => (
                candidate.version === 1
                && candidate.key === expected.key
                && candidate.fingerprint === expected.fingerprint
                && candidate.provider === expected.provider
                && candidate.model === expected.model
                && candidate.sourceLanguage === expected.sourceLanguage
                && (expected.provider !== 'native-qwen' || candidate.nativeBaseUrl === expected.nativeBaseUrl)
            );
            let initialCheckpoint: LocalMediaPartialCheckpoint | null = null;
            if (checkpointIdentity && this.checkpointStore) {
                const candidate = this.checkpointStore.load(checkpointIdentity.key);
                if (candidate) {
                    if (matchesCheckpointIdentity(candidate, checkpointIdentity)) {
                        initialCheckpoint = candidate;
                    } else {
                        this.checkpointStore.remove(checkpointIdentity.key);
                    }
                }
            }
            if (cacheRequest) {
                const cachedCues = await readLocalMediaCachedCues(this.ports.send, cacheRequest);
                if (!this.isCurrent(revision, controller.signal)) return false;
                if (cachedCues) {
                    clearActiveCheckpoint();
                    this.cues = cachedCues;
                    const lastCue = cachedCues[cachedCues.length - 1]!;
                    this.durationMs = Math.max(0, lastCue.startMs + lastCue.durationMs);
                    const shouldTranslateCached = typeof translateAfter === 'function' ? translateAfter() : translateAfter;
                    if (shouldTranslateCached) {
                        await this.runTranslationPass(revision, controller.signal);
                        if (!this.isCurrent(revision, controller.signal)) return false;
                    }
                    this.phase = 'ready';
                    this.progress = 1;
                    this.controller = null;
                    this.emit();
                    return true;
                }
            }
            if (provider !== 'native-qwen') {
                const downloaded = await requestDownloadedLocalVideoModels(this.ports.send);
                if (!this.isCurrent(revision, controller.signal)) return false;
                if (!downloaded.includes(model)) {
                    throw new Error('请先在上方本地模型管理中下载所选 Whisper 模型，再开始离线转写');
                }
            }

            const identity = this.requests.start(
                revision,
                provider === 'native-qwen' ? NATIVE_QWEN_ASR_MODEL : model,
                sourceLanguage,
                {provider, nativeBaseUrl},
            )!;
            const preparePromise = sendVideoSubtitleRequest(this.ports.send, {
                type: 'fluentReadPrepareLocalVideoModel',
                ...identity,
                keepWarm: true,
            }).then(
                (prepared) => {
                    if (prepared.success && prepared.workerStreamId) {
                        this.workerStreamIds.set(revision, prepared.workerStreamId);
                        return prepared.workerStreamId;
                    }
                    return undefined;
                },
                () => undefined,
            );

            const ownedDirectTransport = this.ports.directBinary === undefined
                && provider !== 'native-qwen'
                && typeof window !== 'undefined'
                && window.location?.protocol?.endsWith('-extension:')
                ? createDirectBinaryTranscriptionTransport()
                : null;
            const directTransport = this.ports.directBinary !== undefined ? this.ports.directBinary : ownedDirectTransport;

            const finalizeAndTranslate = async (
                finalCues: LocalMediaCue[],
                pipelineResults?: Map<string, string>,
                pipelineErrors?: Map<string, string>,
                waitForDrain?: () => Promise<void>,
            ): Promise<boolean> => {
                if (finalCues.length === 0) {
                    throw new Error('未识别出可读字幕，请确认媒体包含清晰人声或切换更大的本地模型后重试');
                }
                clearActiveCheckpoint();
                if (cacheRequest) {
                    void Promise.resolve(this.ports.send({
                        type: VIDEO_AI_SUBTITLE_CACHE_SET_MESSAGE,
                        ...cacheRequest,
                        cues: finalCues,
                    })).catch(() => undefined);
                }
                this.cues = finalCues;
                const shouldTranslate = typeof translateAfter === 'function' ? translateAfter() : translateAfter;
                if (shouldTranslate) {
                    if (waitForDrain) await waitForDrain();
                    if (!this.isCurrent(revision, controller.signal)) return false;
                    if (pipelineResults && pipelineErrors) {
                        for (const cue of this.cues) {
                            const key = normalizeTranslationKey(cue.text);
                            if (pipelineResults.has(key)) cue.translation = pipelineResults.get(key)!;
                            else if (pipelineErrors.has(key)) cue.translationError = pipelineErrors.get(key)!;
                        }
                    }
                    await this.runTranslationPass(revision, controller.signal, Boolean(pipelineResults));
                    if (!this.isCurrent(revision, controller.signal)) return false;
                }
                this.phase = 'ready';
                this.progress = 1;
                this.controller = null;
                this.emit();
                return true;
            };

            const transcribeWindowPcm = async (
                pcm: Float32Array,
                directStreamId: string,
            ) => {
                const directResult = directTransport && provider !== 'native-qwen'
                    ? await directTransport.transcribePcm16({
                        streamId: directStreamId,
                        model: identity.model,
                        sourceLanguage: identity.sourceLanguage,
                        pcm16: encodePcmFloat32ToInt16(pcm),
                        signal: controller.signal,
                    })
                    : null;
                const response = directResult
                    ? {success: true as const, text: directResult.text, segments: directResult.segments, skipped: false}
                    : await sendVideoSubtitleRequest(this.ports.send, {
                        type: 'fluentReadTranscribeLocalVideoAudio',
                        ...identity,
                        audioPcm16Base64: encodeVideoAiPcm16Base64(pcm),
                    });
                if (!this.isCurrent(revision, controller.signal)) return null;
                if (!response.success) throw new Error(response.error || '本地离线识别失败');
                if (response.skipped) throw new Error('本地识别请求被新任务打断，请重试');
                return response;
            };

            this.phase = 'decoding';
            this.progress = 0.08;
            this.emit();

            try {
            let directStreamId = identity.streamId;
            if (directTransport && provider !== 'native-qwen') {
                const canonicalStreamId = await preparePromise;
                if (!this.isCurrent(revision, controller.signal)) return false;
                if (canonicalStreamId) directStreamId = canonicalStreamId;
            }

            const stabilizer = new VideoAiTranscriptStabilizer({mode: 'complete'});
            const cueMap = new Map<string, VideoAiStabilizedCue>();
            const stableMerger = createIncrementalCueMerger<VideoAiStabilizedCue>({
                consolidate: consolidateVideoAiFullCues,
            });
            let dirtyFromMs = Infinity;
            let attributedEndMs = 0;

            const phaseSeparate = shouldPhaseSeparateTranslation(provider, this.ports.getTranslationService?.());
            const targetLanguage = this.ports.getTargetLanguage();
            const pipelineResults = new Map<string, string>();
            const pipelineErrors = new Map<string, string>();
            const pipelineQueued = new Set<string>();
            const pipelineQueue: string[] = [];
            let pipelineActive = 0;
            let pipelineWaiters: Array<() => void> = [];
            let allowPipeline = false;
            const notifyPipelineIdle = () => {
                if (pipelineActive === 0 && pipelineQueue.length === 0) {
                    const waiters = pipelineWaiters;
                    pipelineWaiters = [];
                    waiters.forEach(resolve => resolve());
                }
            };
            const pumpPipeline = () => {
                while (pipelineActive < TRANSLATION_CONCURRENCY && pipelineQueue.length > 0) {
                    if (!this.isCurrent(revision, controller.signal)) {
                        pipelineQueue.length = 0;
                        notifyPipelineIdle();
                        return;
                    }
                    const batchSize = this.ports.translateBatch
                        ? resolveLocalMediaBatchSize(this.ports.getTranslationService?.())
                        : 1;
                    if (this.ports.translateBatch && pipelineQueue.length >= 2) {
                        const texts = pipelineQueue.splice(0, batchSize);
                        const translatePipelineScalar = async (text: string) => {
                            try {
                                const scalar = await this.ports.translate(text, controller.signal, sourceLanguage);
                                if (this.isCurrent(revision, controller.signal)) pipelineResults.set(text, scalar);
                            } catch (error) {
                                if (this.isCurrent(revision, controller.signal) && !isAbortError(error)) {
                                    pipelineErrors.set(text, error instanceof Error ? error.message : '翻译失败');
                                }
                            }
                        };
                        pipelineActive += 1;
                        void Promise.resolve()
                            .then(() => this.ports.translateBatch!(texts, controller.signal, sourceLanguage))
                            .then(async (translatedBatch) => {
                                const validBatch = Array.isArray(translatedBatch) && translatedBatch.length === texts.length;
                                for (let index = 0; index < texts.length; index += 1) {
                                    if (!this.isCurrent(revision, controller.signal)) break;
                                    const text = texts[index]!;
                                    const candidate = validBatch ? translatedBatch[index] : undefined;
                                    if (typeof candidate === 'string' && candidate.trim()) {
                                        pipelineResults.set(text, candidate);
                                    } else {
                                        await translatePipelineScalar(text);
                                    }
                                }
                            }, async (error) => {
                                if (!this.isCurrent(revision, controller.signal) || isAbortError(error)) return;
                                for (const text of texts) {
                                    if (!this.isCurrent(revision, controller.signal)) break;
                                    await translatePipelineScalar(text);
                                }
                            })
                            .finally(() => {
                                pipelineActive -= 1;
                                pumpPipeline();
                                notifyPipelineIdle();
                            });
                        continue;
                    }
                    const text = pipelineQueue.shift()!;
                    pipelineActive += 1;
                    void Promise.resolve()
                        .then(() => this.ports.translate(text, controller.signal, sourceLanguage))
                        .then(
                            translated => {
                                if (this.isCurrent(revision, controller.signal)) {
                                    pipelineResults.set(text, translated);
                                }
                            },
                            error => {
                                if (this.isCurrent(revision, controller.signal) && !isAbortError(error)) {
                                    pipelineErrors.set(text, error instanceof Error ? error.message : '翻译失败');
                                }
                            },
                        )
                        .finally(() => {
                            pipelineActive -= 1;
                            pumpPipeline();
                            notifyPipelineIdle();
                        });
                }
            };
            const enqueuePipelineCues = (cues: readonly VideoSubtitleCue[]) => {
                if (!allowPipeline || phaseSeparate) return;
                const allowNow = typeof translateAfter === 'function' ? translateAfter() : translateAfter;
                if (!allowNow) return;
                for (const cue of cues) {
                    const key = normalizeTranslationKey(cue.text);
                    if (!key || pipelineQueued.has(key) || isVideoSubtitleInTargetLanguage(key, targetLanguage)) continue;
                    pipelineQueued.add(key);
                    pipelineQueue.push(key);
                }
                pumpPipeline();
            };
            const waitForPipelineDrain = (): Promise<void> => (
                pipelineActive === 0 && pipelineQueue.length === 0
                    ? Promise.resolve()
                    : new Promise<void>(resolve => { pipelineWaiters.push(resolve); })
            );

            const absorb = (incoming: VideoAiStabilizedCue[]) => {
                for (const cue of incoming) {
                    const existing = cueMap.get(cue.cueId!);
                    if (existing) dirtyFromMs = Math.min(dirtyFromMs, existing.startMs);
                    dirtyFromMs = Math.min(dirtyFromMs, cue.startMs);
                    cueMap.set(cue.cueId!, {...cue, availableAtMs: 0});
                }
            };

            const persistCheckpoint = (resumeAtMs: number, windowIndex: number, cues: readonly VideoSubtitleCue[]): void => {
                if (!checkpointIdentity || !this.checkpointStore || resumeAtMs <= 0 || cues.length === 0) return;
                this.checkpointStore.save({
                    version: 1,
                    ...checkpointIdentity,
                    resumeAtMs,
                    windowIndex,
                    durationMs: this.durationMs,
                    cues,
                    updatedAt: Date.now(),
                });
            };
            const resetAndSeedFromCheckpoint = (): {resumeAtMs: number; baseWindowIndex: number} => {
                stabilizer.reset();
                cueMap.clear();
                stableMerger.reset();
                dirtyFromMs = Infinity;
                attributedEndMs = 0;
                this.windowIndex = 0;
                this.windowCount = 0;
                this.cues = [];
                if (!initialCheckpoint) return {resumeAtMs: 0, baseWindowIndex: 0};
                initialCheckpoint.cues.forEach((cue, index) => {
                    const seeded: VideoAiStabilizedCue = {
                        cueId: `checkpoint:${index}:${cue.startMs}`,
                        startMs: cue.startMs,
                        durationMs: cue.durationMs,
                        text: cue.text,
                        partial: false,
                        availableAtMs: 0,
                        spokenEndMs: cue.startMs + cue.durationMs,
                    };
                    cueMap.set(seeded.cueId!, seeded);
                    attributedEndMs = Math.max(attributedEndMs, seeded.spokenEndMs);
                });
                this.cues = initialCheckpoint.cues.map(cue => ({...cue}));
                this.durationMs = Math.max(this.durationMs, initialCheckpoint.durationMs);
                this.windowIndex = initialCheckpoint.windowIndex;
                this.windowCount = initialCheckpoint.windowIndex;
                return {resumeAtMs: initialCheckpoint.resumeAtMs, baseWindowIndex: initialCheckpoint.windowIndex};
            };
            const validateResumeDuration = (durationMs: number | undefined): void => {
                if (!initialCheckpoint || durationMs === undefined) return;
                if (initialCheckpoint.resumeAtMs > durationMs + 1_000) {
                    clearActiveCheckpoint();
                    initialCheckpoint = null;
                    throw new Error('本地转写断点与当前媒体时长不匹配，已清除旧断点，请重试');
                }
            };
            const flushStableCues = (windowNum: number, progressValue: number, checkpointEndMs: number): void => {
                this.windowIndex = windowNum;
                this.progress = progressValue;
                const nonPartial: VideoAiStabilizedCue[] = [];
                for (const cue of cueMap.values()) {
                    if (!cue.partial) nonPartial.push(cue);
                }
                const stable = stableMerger.merge(nonPartial, dirtyFromMs)
                    .map(({startMs, durationMs, text}) => ({startMs, durationMs, text}));
                dirtyFromMs = Infinity;
                if (stable.length > 0) {
                    this.cues = stable;
                    enqueuePipelineCues(stable);
                }
                persistCheckpoint(checkpointEndMs, windowNum, this.cues);
                this.emit();
            };

            const ingestWindowResponse = (
                item: {readonly startMs: number; readonly endMs: number; readonly pcm: Float32Array; readonly spliceMap?: SpeechSpliceMap},
                response: {text: string; segments?: {startMs: number; endMs: number; text: string; words?: {text: string; startMs: number; endMs: number}[]}[]},
                windowNum: number,
                progressValue: number,
            ): void => {
                const durationMs = item.endMs - item.startMs;
                const segments = item.spliceMap
                    ? (() => {
                        const rawCues: PackCueInput[] = response.segments?.length
                            ? response.segments.map(segment => ({
                                startMs: segment.startMs,
                                endMs: segment.endMs,
                                text: segment.text,
                                ...(segment.words ? {words: segment.words.map(word => ({...word}))} : {}),
                            }))
                            : [{startMs: 0, endMs: item.spliceMap.packedDurationMs, text: response.text}];
                        return remapPackedCues(rawCues, item.spliceMap).map(cue => ({
                            startMs: Math.max(0, cue.startMs - item.startMs),
                            endMs: Math.max(0, cue.endMs - item.startMs),
                            text: cue.text,
                            ...(cue.words
                                ? {
                                    words: cue.words.map(word => ({
                                        text: word.text,
                                        startMs: Math.max(0, word.startMs - item.startMs),
                                        endMs: Math.max(0, word.endMs - item.startMs),
                                    })),
                                }
                                : {}),
                        }));
                    })()
                    : alignVideoAiSegmentsToSpeech(
                        item.pcm,
                        response.segments?.length
                            ? response.segments
                            : [{startMs: 0, endMs: durationMs, text: response.text}],
                        attributedEndMs - item.startMs,
                    );
                attributedEndMs = item.startMs + Math.max(0, ...segments.map(segment => segment.endMs!));
                absorb(stabilizer.ingest({
                    startMs: item.startMs,
                    durationMs,
                    availableAtMs: 0,
                    text: response.text,
                    segments,
                }));
                flushStableCues(windowNum, progressValue, item.endMs);
            };

            let resumeState = resetAndSeedFromCheckpoint();
            let skipLegacyBlobStream = false;

            if (directTransport?.streamBlobAsr && provider !== 'native-qwen' && typeof Blob !== 'undefined' && source instanceof Blob) {
                let streamedError: unknown;
                let streamedWindowCount = 0;
                const streamAbort = new AbortController();
                const onParentAbort = () => streamAbort.abort(controller.signal.reason);
                controller.signal.addEventListener('abort', onParentAbort, {once: true});
                let streamResult: LocalMediaBlobStreamResult | null;
                try {
                    streamResult = await directTransport.streamBlobAsr({
                        streamId: directStreamId,
                        file: source,
                        model: identity.model,
                        sourceLanguage: identity.sourceLanguage,
                        ...(resumeState.resumeAtMs > 0 ? {seekToMs: resumeState.resumeAtMs} : {}),
                        enableVad: true,
                        probeSubtitles: true,
                        signal: streamAbort.signal,
                        onCueDelta: async (delta) => {
                            if (streamedError || !this.isCurrent(revision, controller.signal)) return;
                            try {
                                if (streamedWindowCount === 0) {
                                    this.phase = 'transcribing';
                                    this.progress = Math.max(this.progress, 0.2);
                                }
                                streamedWindowCount += 1;
                                const totalWindows = resumeState.baseWindowIndex + streamedWindowCount;
                                this.windowCount = Math.max(this.windowCount, totalWindows);
                                this.durationMs = Math.max(this.durationMs, delta.windowEndMs);
                                allowPipeline = totalWindows > 1;
                                const windowDurationMs = Math.max(0, delta.windowEndMs - delta.windowStartMs);
                                const segments = delta.cues.map(cue => ({
                                    startMs: Math.max(0, cue.startMs - delta.windowStartMs),
                                    endMs: Math.max(0, cue.endMs - delta.windowStartMs),
                                    text: cue.text,
                                }));
                                const text = segments.map(segment => segment.text).filter(Boolean).join(' ');
                                attributedEndMs = Math.max(
                                    attributedEndMs,
                                    delta.windowStartMs + Math.max(0, ...segments.map(segment => segment.endMs)),
                                );
                                absorb(stabilizer.ingest({
                                    startMs: delta.windowStartMs,
                                    durationMs: windowDurationMs,
                                    availableAtMs: 0,
                                    text,
                                    segments,
                                }));
                                flushStableCues(
                                    totalWindows,
                                    Math.min(0.75, 0.2 + totalWindows * 0.05),
                                    delta.windowEndMs,
                                );
                            } catch (error) {
                                streamedError = error;
                                streamAbort.abort(error);
                            }
                        },
                    });
                } finally {
                    controller.signal.removeEventListener('abort', onParentAbort);
                }
                if (!this.isCurrent(revision, controller.signal)) return false;
                if (streamedError) throw streamedError;
                if (streamResult?.handled) {
                    validateResumeDuration(streamResult.durationMs);
                    if (streamResult.subtitles && streamResult.subtitles.length > 0) {
                        const subtitleCues: LocalMediaCue[] = streamResult.subtitles.map(cue => ({
                            startMs: cue.startMs,
                            durationMs: Math.max(100, cue.endMs - cue.startMs),
                            text: cue.text,
                        }));
                        const last = subtitleCues[subtitleCues.length - 1]!;
                        this.durationMs = streamResult.durationMs ?? Math.max(0, last.startMs + last.durationMs);
                        this.cancelBackendStream(revision, 'complete');
                        return await finalizeAndTranslate(subtitleCues);
                    }
                    absorb(stabilizer.flush(0, true));
                    const finalCues: LocalMediaCue[] = finalizeTranscriptCues([...cueMap.values()]);
                    if (streamResult.durationMs !== undefined) this.durationMs = streamResult.durationMs;
                    this.cancelBackendStream(revision, 'complete');
                    return await finalizeAndTranslate(finalCues, pipelineResults, pipelineErrors, waitForPipelineDrain);
                }
                if (streamResult && !streamResult.fallback && streamResult.fallbackReason && streamResult.fallbackReason !== 'asr-orchestrator-unavailable') {
                    throw new Error(streamResult.fallbackReason);
                }
                if (streamResult?.fallback === 'whole-file') {
                    skipLegacyBlobStream = true;
                }
                resumeState = resetAndSeedFromCheckpoint();
            }

            if (!skipLegacyBlobStream && directTransport?.streamBlob && provider !== 'native-qwen' && typeof Blob !== 'undefined' && source instanceof Blob) {
                let streamedError: unknown;
                let streamedWindowCount = 0;
                const streamAbort = new AbortController();
                const onParentAbort = () => streamAbort.abort(controller.signal.reason);
                controller.signal.addEventListener('abort', onParentAbort, {once: true});
                let streamResult: LocalMediaBlobStreamResult | null;
                try {
                    streamResult = await directTransport.streamBlob({
                        streamId: directStreamId,
                        file: source,
                        model: identity.model,
                        sourceLanguage: identity.sourceLanguage,
                        ...(resumeState.resumeAtMs > 0 ? {seekToMs: resumeState.resumeAtMs} : {}),
                        signal: streamAbort.signal,
                        onWindow: async (item) => {
                            if (streamedError || !this.isCurrent(revision, controller.signal)) return;
                            try {
                                if (streamedWindowCount === 0) {
                                    this.phase = 'transcribing';
                                    this.progress = 0.2;
                                }
                                streamedWindowCount += 1;
                                const totalWindows = resumeState.baseWindowIndex + streamedWindowCount;
                                this.windowCount = Math.max(this.windowCount, totalWindows);
                                this.durationMs = Math.max(this.durationMs, item.endMs);
                                allowPipeline = totalWindows > 1;
                                const response = await transcribeWindowPcm(item.pcm, directStreamId);
                                if (!response) return;
                                ingestWindowResponse(
                                    item,
                                    response,
                                    totalWindows,
                                    Math.min(0.75, 0.2 + totalWindows * 0.05),
                                );
                            } catch (error) {
                                streamedError = error;
                                streamAbort.abort(error);
                            }
                        },
                    });
                } finally {
                    controller.signal.removeEventListener('abort', onParentAbort);
                }
                if (!this.isCurrent(revision, controller.signal)) return false;
                if (streamedError) throw streamedError;
                if (streamResult?.handled) {
                    validateResumeDuration(streamResult.durationMs);
                    if (streamResult.subtitles && streamResult.subtitles.length > 0) {
                        const subtitleCues: LocalMediaCue[] = streamResult.subtitles.map(cue => ({
                            startMs: cue.startMs,
                            durationMs: Math.max(100, cue.endMs - cue.startMs),
                            text: cue.text,
                        }));
                        const last = subtitleCues[subtitleCues.length - 1]!;
                        this.durationMs = streamResult.durationMs ?? Math.max(0, last.startMs + last.durationMs);
                        this.cancelBackendStream(revision, 'complete');
                        return await finalizeAndTranslate(subtitleCues);
                    }
                    absorb(stabilizer.flush(0, true));
                    const finalCues: LocalMediaCue[] = finalizeTranscriptCues([...cueMap.values()]);
                    if (streamResult.durationMs !== undefined) this.durationMs = streamResult.durationMs;
                    this.cancelBackendStream(revision, 'complete');
                    return await finalizeAndTranslate(finalCues, pipelineResults, pipelineErrors, waitForPipelineDrain);
                }
                resumeState = resetAndSeedFromCheckpoint();
            }

            if (typeof Blob !== 'undefined' && source instanceof Blob) {
                const wholeFileCheck = validateLocalMediaFile({name: 'local-media.mp4', type: 'video/mp4', size: source.size});
                if (!wholeFileCheck.ok) {
                    throw new Error('文件超过 200 MB 上限，当前浏览器无法流式解封装，请先压缩或剪辑后再导入');
                }
            }

            const decoded = await decodeLocalMediaToPcm16k(source, controller.signal, this.ports.decode);
            if (!this.isCurrent(revision, controller.signal)) return false;
            validateResumeDuration(decoded.durationMs);
            this.durationMs = decoded.durationMs;

            const windows = sliceLocalMediaWindows(decoded.pcm, model);
            this.windowCount = windows.length;
            this.phase = 'transcribing';
            this.progress = 0.2;
            this.emit();
            allowPipeline = windows.length > 1;

            for (let index = 0; index < windows.length; index += 1) {
                if (!this.isCurrent(revision, controller.signal)) return false;
                const item = windows[index];
                if (resumeState.resumeAtMs > 0 && item.endMs <= resumeState.resumeAtMs) {
                    this.windowIndex = Math.max(this.windowIndex, index + 1);
                    continue;
                }
                if (item.overlapMs === 0 && index > 0) {
                    absorb(stabilizer.flush(0, true));
                    stabilizer.reset(true);
                }
                const response = await transcribeWindowPcm(item.pcm, directStreamId);
                if (!response) return false;
                ingestWindowResponse(
                    item,
                    response,
                    index + 1,
                    0.2 + ((index + 1) / Math.max(1, windows.length)) * 0.55,
                );
            }

            absorb(stabilizer.flush(0, true));
            const finalCues: LocalMediaCue[] = finalizeTranscriptCues([...cueMap.values()]);
            this.cancelBackendStream(revision, 'complete');
            return await finalizeAndTranslate(finalCues, pipelineResults, pipelineErrors, waitForPipelineDrain);
            } finally {
                ownedDirectTransport?.close();
            }
        } catch (error) {
            if (!this.isCurrent(revision, controller.signal) || isAbortError(error)) return false;
            this.cancelBackendStream(revision, 'cancel');
            this.controller = null;
            this.phase = 'error';
            this.progress = 0;
            this.error = error instanceof Error ? error.message : '本地音视频转写失败';
            this.emit();
            return false;
        }
    }

    async translatePending(): Promise<boolean> {
        if (this.disposed || this.cues.length === 0) return false;
        this.abortActive('cancel');
        const revision = ++this.revision;
        const controller = new AbortController();
        this.controller = controller;
        this.error = '';
        await this.runTranslationPass(revision, controller.signal);
        if (!this.isCurrent(revision, controller.signal)) return false;
        this.phase = 'ready';
        this.progress = 1;
        this.controller = null;
        this.emit();
        return true;
    }

    cancel(): void {
        if (this.disposed) return;
        this.abortActive('cancel');
        this.phase = this.cues.length > 0 ? 'ready' : 'idle';
        this.progress = this.cues.length > 0 ? 1 : 0;
        this.error = '';
        this.emit();
    }

    reset(options?: {readonly clearCheckpoint?: boolean}): void {
        if (this.disposed) return;
        this.abortActive('cancel');
        if (options?.clearCheckpoint !== false && this.activeCheckpointKey) {
            this.checkpointStore?.remove(this.activeCheckpointKey);
            this.activeCheckpointKey = null;
        }
        this.cues = [];
        this.phase = 'idle';
        this.progress = 0;
        this.windowIndex = 0;
        this.windowCount = 0;
        this.durationMs = 0;
        this.error = '';
        this.emit();
    }

    destroy(): void {
        this.disposed = true;
        this.abortActive('cancel');
        this.requests.dispose();
        this.workerStreamIds.clear();
        this.cues = [];
    }

    private isCurrent(revision: number, signal: AbortSignal): boolean {
        return !this.disposed && revision === this.revision && !signal.aborted;
    }

    private cancelBackendStream(session: number, reason: 'cancel' | 'complete'): void {
        const identity = this.requests.read(session);
        const workerStreamId = this.workerStreamIds.get(session);
        this.workerStreamIds.delete(session);
        if (identity) {
            void sendVideoSubtitleRequest(this.ports.send, {
                type: 'fluentReadCancelLocalVideoTranscription',
                ...identity,
                ...(workerStreamId ? {workerStreamId} : {}),
                reason,
            }).catch(() => undefined);
        }
    }

    private abortActive(reason: 'cancel' | 'complete'): void {
        this.clearProgressEmitTimer();
        const activeRevision = this.revision;
        this.revision += 1;
        this.controller?.abort();
        this.controller = null;
        this.cancelBackendStream(activeRevision, reason);
    }

    private async runTranslationPass(revision: number, signal: AbortSignal, skipErrored = false): Promise<void> {
        const pendingIndices = this.cues
            .map((cue, index) => (!cue.translation && (!skipErrored || !cue.translationError) ? index : -1))
            .filter(index => index >= 0);
        if (pendingIndices.length === 0) return;

        this.phase = 'translating';
        this.progress = 0.75;
        this.emit();

        const targetLanguage = this.ports.getTargetLanguage();
        const sourceLanguage = this.ports.getSourceLanguage();
        const groups: Array<{text: string; indices: number[]}> = [];
        const groupByKey = new Map<string, {text: string; indices: number[]}>();
        for (const cueIndex of pendingIndices) {
            const key = normalizeTranslationKey(this.cues[cueIndex].text);
            const existing = groupByKey.get(key);
            if (existing) {
                existing.indices.push(cueIndex);
            } else {
                const group = {text: key, indices: [cueIndex]};
                groupByKey.set(key, group);
                groups.push(group);
            }
        }

        let completed = 0;
        const applyGroupResult = (group: {text: string; indices: number[]}, translated: string | null) => {
            for (const cueIndex of group.indices) {
                const cue = this.cues[cueIndex];
                cue.translation = translated ?? cue.text;
                cue.translationError = undefined;
            }
            completed += group.indices.length;
            this.progress = 0.75 + (completed / pendingIndices.length) * 0.25;
            this.emitProgress();
        };
        const applyGroupError = (group: {text: string; indices: number[]}, error: unknown) => {
            const message = error instanceof Error ? error.message : '翻译失败';
            for (const cueIndex of group.indices) {
                this.cues[cueIndex].translationError = message;
            }
            completed += group.indices.length;
            this.progress = 0.75 + (completed / pendingIndices.length) * 0.25;
            this.emitProgress();
        };
        const translateScalarGroup = async (group: {text: string; indices: number[]}) => {
            if (!this.isCurrent(revision, signal)) return;
            try {
                const translated = await this.ports.translate(group.text, signal, sourceLanguage);
                if (!this.isCurrent(revision, signal)) return;
                applyGroupResult(group, translated);
            } catch (error) {
                if (!this.isCurrent(revision, signal) || isAbortError(error)) return;
                applyGroupError(group, error);
            }
        };

        const remoteGroups: Array<{text: string; indices: number[]}> = [];
        for (const group of groups) {
            if (isVideoSubtitleInTargetLanguage(group.text, targetLanguage)) applyGroupResult(group, null);
            else remoteGroups.push(group);
        }

        if (this.ports.translateBatch && remoteGroups.length > 1) {
            const batchSize = resolveLocalMediaBatchSize(this.ports.getTranslationService?.());
            const chunks: Array<Array<{text: string; indices: number[]}>> = [];
            for (let offset = 0; offset < remoteGroups.length; offset += batchSize) {
                chunks.push(remoteGroups.slice(offset, offset + batchSize));
            }
            let chunkCursor = 0;
            const batchWorker = async () => {
                while (chunkCursor < chunks.length) {
                    if (!this.isCurrent(revision, signal)) return;
                    const chunk = chunks[chunkCursor++]!;
                    if (chunk.length === 1) {
                        await translateScalarGroup(chunk[0]!);
                        continue;
                    }
                    let fallbackGroups: Array<{text: string; indices: number[]}> = [];
                    try {
                        const batchResults = await this.ports.translateBatch!(
                            chunk.map(group => group.text),
                            signal,
                            sourceLanguage,
                        );
                        if (!this.isCurrent(revision, signal)) return;
                        if (Array.isArray(batchResults) && batchResults.length === chunk.length) {
                            for (let index = 0; index < chunk.length; index += 1) {
                                const group = chunk[index]!;
                                const candidate = batchResults[index];
                                if (typeof candidate === 'string' && candidate.trim()) applyGroupResult(group, candidate);
                                else fallbackGroups.push(group);
                            }
                        } else {
                            fallbackGroups = chunk;
                        }
                    } catch (error) {
                        if (!this.isCurrent(revision, signal) || isAbortError(error)) return;
                        fallbackGroups = chunk;
                    }
                    for (const group of fallbackGroups) {
                        await translateScalarGroup(group);
                    }
                }
            };
            await Promise.all(Array.from({length: Math.min(TRANSLATION_CONCURRENCY, chunks.length)}, () => batchWorker()));
        } else {
            let cursor = 0;
            const worker = async () => {
                while (cursor < remoteGroups.length) {
                    if (!this.isCurrent(revision, signal)) return;
                    await translateScalarGroup(remoteGroups[cursor++]!);
                }
            };
            await Promise.all(Array.from({length: Math.min(TRANSLATION_CONCURRENCY, remoteGroups.length)}, () => worker()));
        }

        if (this.isCurrent(revision, signal) && this.progressEmitDirty) {
            this.emit();
        }
    }

    private clearProgressEmitTimer(): void {
        if (this.progressEmitTimer !== null) {
            clearTimeout(this.progressEmitTimer);
            this.progressEmitTimer = null;
        }
        this.progressEmitDirty = false;
    }

    private emit(): void {
        this.clearProgressEmitTimer();
        this.lastProgressEmitAt = Date.now();
        this.ports.onUpdate(this.getSnapshot());
    }

    private emitProgress(): void {
        const elapsed = Date.now() - this.lastProgressEmitAt;
        if (elapsed >= TRANSLATION_PROGRESS_THROTTLE_MS) {
            this.emit();
            return;
        }
        this.progressEmitDirty = true;
        if (this.progressEmitTimer !== null) return;
        this.progressEmitTimer = setTimeout(() => {
            this.progressEmitTimer = null;
            this.emit();
        }, TRANSLATION_PROGRESS_THROTTLE_MS - elapsed);
    }
}
