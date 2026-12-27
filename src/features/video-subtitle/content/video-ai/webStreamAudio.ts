/**
 * @file src/features/video-subtitle/content/video-ai/webStreamAudio.ts
 * 文件职责：为 X、B 站与普通 HTML5 网页视频构造直连流式 ASR 适配器，衔接后台描述符预检与 Offscreen JSON cue 增量回传。
 * 主要内容：复用 X HLS 与 B 站 DASH 既有描述符解析结果，过滤 blob/data 与非 HTTP(S) 临时地址；依次调用 fluentReadPrepareDirectMediaStream 与 fluentReadStreamDirectMediaAsr，仅订阅匹配 (streamId, generation) 的 fluentReadDirectMediaCueDelta 消息实现 0 B PCM IPC，并在取消或完成时发送取消信号且确保移除全部监听。
 * 模块边界：不读取音频字节或执行解码推理，不修改可见播放器状态，也不直接打开扩展同源 BroadcastChannel；运行时消息通道与描述符解析器均通过端口注入。
 */
import type {VideoAiDirectAsrCueDelta, VideoAiDirectAsrResult} from './fullCapture';
import type {VideoAiRequestIdentity} from './requestSession';

export const PREPARE_DIRECT_MEDIA_STREAM_MESSAGE = 'fluentReadPrepareDirectMediaStream' as const;
export const STREAM_DIRECT_MEDIA_ASR_MESSAGE = 'fluentReadStreamDirectMediaAsr' as const;
export const DIRECT_MEDIA_CUE_DELTA_MESSAGE = 'fluentReadDirectMediaCueDelta' as const;

export type DirectMediaStreamDescriptor =
    | {readonly kind: 'url'; readonly url: string; readonly headers?: Record<string, string>}
    | {readonly kind: 'hls'; readonly url: string; readonly candidateUrls?: readonly string[]}
    | {readonly kind: 'bilibili-dash'; readonly candidateUrls: readonly string[]};

export interface XDescriptorLike {
    readonly candidates: readonly {readonly url: string; readonly manifestText: string | null}[];
}

export interface BilibiliDescriptorLike {
    readonly candidateUrls: readonly string[];
}

export interface ResolveWebDirectMediaOptions {
    readonly resolveXDescriptor?: (video: HTMLMediaElement, signal: AbortSignal) => Promise<XDescriptorLike | null>;
    readonly resolveBilibiliDescriptor?: (video: HTMLMediaElement, signal: AbortSignal) => Promise<BilibiliDescriptorLike | null>;
}

export interface DirectMediaCueDeltaMessage {
    readonly type: typeof DIRECT_MEDIA_CUE_DELTA_MESSAGE;
    readonly streamId: string;
    readonly generation: number;
    readonly delta: VideoAiDirectAsrCueDelta;
}

export interface PrepareDirectMediaStreamResponse {
    readonly success?: boolean;
    readonly mode?: 'offscreen' | 'playback' | 'content-script-range';
    readonly dnrAvailable?: boolean;
    readonly url?: string;
    readonly candidateUrls?: readonly string[];
    readonly reason?: string;
}

export interface StreamDirectMediaAsrResponse {
    readonly success?: boolean;
    readonly handled?: boolean;
    readonly subtitles?: readonly {readonly startMs: number; readonly endMs: number; readonly text: string}[];
    readonly language?: string;
    readonly fallback?: 'whole-file' | 'pcm16';
    readonly fallbackReason?: string;
    readonly durationMs?: number;
    readonly windowCount?: number;
    readonly error?: string;
}

export interface WebDirectAsrMessageTarget {
    addListener(listener: (message: unknown) => undefined): void;
    removeListener(listener: (message: unknown) => undefined): void;
}

export interface WebDirectAsrStreamerPorts {
    send(message: unknown): Promise<unknown>;
    getRequestIdentity(sessionId: number): VideoAiRequestIdentity | null;
    resolveDescriptor(video: HTMLMediaElement, signal: AbortSignal): Promise<DirectMediaStreamDescriptor | null>;
    messageTarget?: WebDirectAsrMessageTarget | null;
}

function isHttpMediaUrl(value: string): boolean {
    if (!value || /^(?:blob|data):/i.test(value)) return false;
    try {
        const parsed = new URL(value);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
    } catch {
        return false;
    }
}

function isHlsUrl(url: string): boolean {
    return /\.m3u8(?:[?#]|$)/i.test(url);
}

/** 将 X、B 站或普通 HTML5 媒体元素解析为可交给 Offscreen 流式解封装的轻量描述符。 */
export async function resolveWebDirectMediaDescriptor(
    video: HTMLMediaElement,
    signal: AbortSignal,
    options: ResolveWebDirectMediaOptions = {},
): Promise<DirectMediaStreamDescriptor | null> {
    if (signal.aborted) return null;
    if (options.resolveXDescriptor) {
        const resolved = await options.resolveXDescriptor(video, signal);
        if (!resolved || signal.aborted) return null;
        const urls = [...new Set(resolved.candidates.map((item) => item.url).filter(isHttpMediaUrl))];
        if (urls.length === 0) return null;
        const hlsUrls = urls.filter(isHlsUrl);
        if (hlsUrls.length > 0) {
            const rest = urls.filter((url) => url !== hlsUrls[0]);
            return {kind: 'hls', url: hlsUrls[0]!, ...(rest.length > 0 ? {candidateUrls: rest} : {})};
        }
        return {kind: 'url', url: urls[0]!};
    }
    if (options.resolveBilibiliDescriptor) {
        const resolved = await options.resolveBilibiliDescriptor(video, signal);
        if (!resolved || signal.aborted) return null;
        const candidateUrls = [...new Set(resolved.candidateUrls.filter(isHttpMediaUrl))];
        if (candidateUrls.length === 0) return null;
        return {kind: 'bilibili-dash', candidateUrls};
    }
    const src = (video.currentSrc || video.src || '').trim();
    if (!isHttpMediaUrl(src)) return null;
    return isHlsUrl(src) ? {kind: 'hls', url: src} : {kind: 'url', url: src};
}

function buildValidatedStreamPayload(
    descriptor: DirectMediaStreamDescriptor,
    prepared: PrepareDirectMediaStreamResponse,
): DirectMediaStreamDescriptor | null {
    if (descriptor.kind === 'bilibili-dash') {
        const candidateUrls = Array.isArray(prepared.candidateUrls) && prepared.candidateUrls.length > 0
            ? prepared.candidateUrls
            : descriptor.candidateUrls;
        return candidateUrls.length > 0 ? {kind: 'bilibili-dash', candidateUrls} : null;
    }
    const url = typeof prepared.url === 'string' && isHttpMediaUrl(prepared.url) ? prepared.url : descriptor.url;
    if (descriptor.kind === 'hls') {
        const candidateUrls = Array.isArray(prepared.candidateUrls) && prepared.candidateUrls.length > 0
            ? prepared.candidateUrls
            : descriptor.candidateUrls;
        return {kind: 'hls', url, ...(candidateUrls ? {candidateUrls} : {})};
    }
    return {kind: 'url', url, ...(descriptor.headers ? {headers: descriptor.headers} : {})};
}

/** 创建可注入到 VideoAiFullCaptureOptions.streamDirectAsr 的直连流式 ASR 调用器（0 B PCM IPC）。 */
export function createWebDirectAsrStreamer(ports: WebDirectAsrStreamerPorts) {
    return async (
        video: HTMLMediaElement,
        signal: AbortSignal,
        options: {
            sessionId: number;
            seekToMs?: number;
            onCueDelta: (delta: VideoAiDirectAsrCueDelta) => void;
        },
    ): Promise<VideoAiDirectAsrResult | null> => {
        if (signal.aborted) return {handled: false, fallbackReason: 'aborted'};
        const identity = ports.getRequestIdentity(options.sessionId);
        if (!identity || identity.provider === 'native-qwen') return null;

        const descriptor = await ports.resolveDescriptor(video, signal);
        if (!descriptor || signal.aborted) return null;

        let prepared: PrepareDirectMediaStreamResponse | null;
        try {
            prepared = await ports.send({
                type: PREPARE_DIRECT_MEDIA_STREAM_MESSAGE,
                ...descriptor,
            }) as PrepareDirectMediaStreamResponse | null;
        } catch (error) {
            return {
                handled: false,
                fallbackReason: signal.aborted ? 'aborted' : (error instanceof Error ? error.message : String(error)),
            };
        }
        if (signal.aborted) return {handled: false, fallbackReason: 'aborted'};
        if (!prepared || prepared.success !== true || prepared.mode !== 'offscreen') {
            return {handled: false, fallbackReason: prepared?.reason || 'prepare-declined'};
        }

        const payload = buildValidatedStreamPayload(descriptor, prepared);
        if (!payload) return {handled: false, fallbackReason: 'no-valid-candidate-url'};

        const onMessage = (raw: unknown): undefined => {
            if (signal.aborted || !raw || typeof raw !== 'object') return undefined;
            const message = raw as Partial<DirectMediaCueDeltaMessage>;
            if (message.type !== DIRECT_MEDIA_CUE_DELTA_MESSAGE) return undefined;
            if (message.streamId !== identity.streamId || message.generation !== identity.generation) return undefined;
            if (!message.delta || typeof message.delta !== 'object') return undefined;
            options.onCueDelta(message.delta);
            return undefined;
        };
        const onAbort = (): void => {
            void Promise.resolve(ports.send({
                type: 'fluentReadCancelLocalVideoTranscription',
                streamId: identity.streamId,
                generation: identity.generation,
                reason: 'cancel',
            })).catch(() => undefined);
        };

        ports.messageTarget?.addListener(onMessage);
        signal.addEventListener('abort', onAbort, {once: true});
        try {
            const response = await ports.send({
                type: STREAM_DIRECT_MEDIA_ASR_MESSAGE,
                streamId: identity.streamId,
                generation: identity.generation,
                ...payload,
                model: identity.model,
                sourceLanguage: identity.sourceLanguage,
                enableVad: true,
                probeSubtitles: true,
                ...(options.seekToMs !== undefined ? {seekToMs: options.seekToMs} : {}),
                ...(Number.isFinite(video.duration) && video.duration > 0 ? {expectedDurationMs: video.duration * 1_000} : {}),
            }) as StreamDirectMediaAsrResponse | null;
            if (signal.aborted) return {handled: false, fallbackReason: 'aborted'};
            if (!response || response.success !== true) {
                return {handled: false, fallbackReason: response?.error || 'stream-direct-asr-failed'};
            }
            if (!response.handled) {
                return {
                    handled: false,
                    ...(response.fallback ? {fallback: response.fallback} : {}),
                    ...(response.fallbackReason ? {fallbackReason: response.fallbackReason} : {}),
                };
            }
            return {
                handled: true,
                ...(response.subtitles ? {subtitles: response.subtitles} : {}),
                ...(response.language ? {language: response.language} : {}),
                ...(response.durationMs !== undefined ? {durationMs: response.durationMs} : {}),
                ...(response.windowCount !== undefined ? {windowCount: response.windowCount} : {}),
            };
        } catch (error) {
            return {
                handled: false,
                fallbackReason: signal.aborted ? 'aborted' : (error instanceof Error ? error.message : String(error)),
            };
        } finally {
            signal.removeEventListener('abort', onAbort);
            ports.messageTarget?.removeListener(onMessage);
        }
    };
}
