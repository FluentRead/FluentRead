/**
 * @file src/features/video-subtitle/offscreen/directMediaSource.ts
 * 文件职责：在 Offscreen 文档中统一编排直连 URL / HLS / B 站 DASH 与零拷贝本地 File/Blob 的流式解封装与内嵌软字幕探测。
 * 主要内容：复用 streamingAudioDecoder 的 probeEmbeddedSubtitleTracks 与 streamDecodedAudioWindows，以 credentials: 'omit' 匿名直连绕过页面 CORS，在 401/403/blob/DNR 不可用时返回明确的 fallback 信号供内容脚本或播放采集无缝回退，并通过 BroadcastChannel/MessagePort 接收零拷贝 File/Blob 引用；另导出可选的 streamDirectMediaPipelined 包装器衔接有界重叠流水线。
 * 模块边界：不直接导入 mediabunny（仅依赖 ./streamingAudioDecoder），不持有页面 Cookie 或执行 Whisper 推理；DNR Referer 规则与网络依赖均由调用方注入。
 */
import {
    probeEmbeddedSubtitleTracks,
    STREAMING_AUDIO_SAMPLE_RATE,
    streamDecodedAudioWindows,
    type EmbeddedSubtitleCue,
    type EmbeddedSubtitleTrackResult,
    type StreamingAudioDecodeOptions,
    type StreamingAudioDecodeResult,
    type StreamingAudioSource,
    type StreamingAudioWindow,
    type StreamingDecodeTier,
} from './streamingAudioDecoder';
import {
    runStreamingPipeline,
    type StreamingPipelineController,
    type StreamingPipelineResult,
    type StreamingPipelineStageContext,
    type StreamingPipelineTelemetry,
    type StreamingPipelineTransformResult,
} from './streamingPipeline';
import {
    createVadWindowTransform,
    type PackedStreamingAudioWindow,
} from './vadPackedStreaming';
import {
    runStreamingAsrOrchestrator,
    type StreamBlobAsrResultPayload,
    type StreamBlobCueDelta,
    type StreamingAsrTranscribeWindow,
} from './streamingAsrOrchestrator';

export const DIRECT_MEDIA_STREAM_CHANNEL_NAME = 'fluentread-direct-media-stream-v1' as const;

export type DirectMediaFallback = 'content-script' | 'content-script-range' | 'playback' | 'whole-file';

interface DirectMediaCommonFields {
    readonly expectedDurationMs?: number;
    readonly seekToMs?: number;
    readonly firstWindowMs?: number;
    readonly windowMs?: number;
    readonly overlapMs?: number;
    readonly probeSubtitles?: boolean;
}

export type DirectMediaRequest =
    | ({
        readonly kind: 'url';
        readonly url: string;
        readonly headers?: Record<string, string>;
    } & DirectMediaCommonFields)
    | ({
        readonly kind: 'hls';
        readonly url: string;
        readonly candidateUrls?: readonly string[];
    } & DirectMediaCommonFields)
    | ({
        readonly kind: 'bilibili-dash';
        readonly candidateUrls: readonly string[];
        readonly dnrAvailable?: boolean;
    } & DirectMediaCommonFields)
    | ({
        readonly kind: 'blob';
        readonly file: Blob;
    } & DirectMediaCommonFields);

export type DirectMediaResult =
    | {
        readonly status: 'subtitles';
        readonly sourceKind: DirectMediaRequest['kind'];
        readonly language?: string;
        readonly codec?: string;
        readonly cues: readonly EmbeddedSubtitleCue[];
    }
    | {
        readonly status: 'streamed';
        readonly sourceKind: DirectMediaRequest['kind'];
        readonly tier: StreamingDecodeTier;
        readonly windowCount: number;
        readonly durationMs: number;
        readonly usedUrl?: string;
    }
    | {
        readonly status: 'fallback';
        readonly sourceKind: DirectMediaRequest['kind'];
        readonly fallback: DirectMediaFallback;
        readonly reason: string;
        readonly httpStatus?: number;
    };

export interface DirectMediaStreamOptions {
    readonly signal?: AbortSignal;
    readonly userAgent?: string;
    readonly onWindow: (window: StreamingAudioWindow) => Promise<void> | void;
}

export interface DirectMediaDependencies {
    readonly fetch?: typeof fetch;
    readonly probeSubtitles?: (source: StreamingAudioSource, options?: {signal?: AbortSignal}) => Promise<EmbeddedSubtitleTrackResult | null>;
    readonly streamAudio?: (source: StreamingAudioSource, options: StreamingAudioDecodeOptions) => Promise<StreamingAudioDecodeResult>;
    readonly decodeAudioData?: StreamingAudioDecodeOptions['decodeAudioData'];
    readonly withBilibiliReferrer?: <T>(url: string, operation: () => Promise<T>) => Promise<T>;
    readonly createVadTransform?: typeof createVadWindowTransform;
    readonly transcribeWindow?: StreamingAsrTranscribeWindow;
}

export interface DirectBlobChannelMessage {
    readonly kind:
        | 'stream-blob-ping'
        | 'stream-blob-pong'
        | 'stream-blob'
        | 'stream-blob-asr'
        | 'stream-blob-window'
        | 'stream-blob-cue-delta'
        | 'stream-blob-ack'
        | 'stream-blob-cancel'
        | 'stream-blob-result';
    readonly requestId: string;
    readonly supportsStreamBlobAsr?: true;
    readonly streamId?: string;
    readonly file?: Blob;
    readonly model?: string;
    readonly sourceLanguage?: string;
    readonly seekToMs?: number;
    readonly enableVad?: boolean;
    readonly backpressure?: boolean;
    readonly firstWindowMs?: number;
    readonly windowMs?: number;
    readonly overlapMs?: number;
    readonly expectedDurationMs?: number;
    readonly probeSubtitles?: boolean;
    readonly sequence?: number;
    readonly window?: PackedStreamingAudioWindow;
    readonly delta?: StreamBlobCueDelta;
    readonly result?: StreamBlobAsrResultPayload;
}

interface MessageEndpoint {
    onmessage: ((event: MessageEvent<unknown>) => void) | null;
    postMessage(message: unknown): void;
    close(): void;
}

function createDecodeAbortError(): Error {
    const error = new Error('Audio decode aborted');
    error.name = 'AbortError';
    return error;
}

function raceDecodeWithAbort(
    work: Promise<AudioBuffer>,
    signal?: AbortSignal,
    onAbortCleanup?: () => void,
): Promise<AudioBuffer> {
    if (!signal) return work;
    return new Promise<AudioBuffer>((resolve, reject) => {
        const onAbort = () => {
            onAbortCleanup?.();
            reject(createDecodeAbortError());
        };
        signal.addEventListener('abort', onAbort, {once: true});
        void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

/**
 * 构建默认 Tier-2 decodeAudioData 回调：优先使用 OfflineAudioContext，
 * 缺失时回退 AudioContext / webkitAudioContext 并在中止或结束时显式 close()。
 */
export function createDefaultDecodeAudioData(): StreamingAudioDecodeOptions['decodeAudioData'] | undefined {
    const scope = globalThis as {
        OfflineAudioContext?: typeof OfflineAudioContext;
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
    };
    if (typeof scope.OfflineAudioContext === 'function') {
        const OfflineCtor = scope.OfflineAudioContext;
        return (bytes, signal) => {
            if (signal?.aborted) return Promise.reject(createDecodeAbortError());
            const offline = new OfflineCtor(1, 1, STREAMING_AUDIO_SAMPLE_RATE);
            return raceDecodeWithAbort(offline.decodeAudioData(bytes), signal);
        };
    }
    const AudioCtor = scope.AudioContext ?? scope.webkitAudioContext;
    if (typeof AudioCtor !== 'function') return undefined;
    return async (bytes, signal) => {
        if (signal?.aborted) throw createDecodeAbortError();
        const context = new AudioCtor();
        const closeContext = () => {
            if (context.state !== 'closed' && typeof context.close === 'function') {
                void context.close().catch(() => undefined);
            }
        };
        try {
            return await raceDecodeWithAbort(context.decodeAudioData(bytes), signal, closeContext);
        } finally {
            closeContext();
        }
    };
}

function isHttpUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
    } catch {
        return false;
    }
}

function isOfficialBilibiliAudioUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:'
            && !parsed.port
            && !parsed.username
            && !parsed.password
            && /(?:^|\.)(?:bilivideo\.com|bilivideo\.cn|hdslb\.com)$/.test(parsed.hostname);
    } catch {
        return false;
    }
}

function isStreamingFallbackTier(tier: StreamingDecodeTier): tier is 'fallback-whole-file' | 'fallback-playback' {
    return tier === 'fallback-whole-file' || tier === 'fallback-playback';
}

function createStatusTrackingFetch(baseFetch: typeof fetch, tracker: {httpStatus?: number}, extraInit?: RequestInit): typeof fetch {
    return async (input, init) => {
        const response = await baseFetch(input, {
            ...extraInit,
            ...init,
            credentials: 'omit',
        });
        if (response.status === 401 || response.status === 403) {
            tracker.httpStatus = response.status;
        }
        return response;
    };
}

function buildDecodeOptions(
    request: DirectMediaCommonFields,
    options: DirectMediaStreamOptions,
    deps: Pick<DirectMediaDependencies, 'decodeAudioData'> = {},
): StreamingAudioDecodeOptions {
    const decodeAudioData = deps.decodeAudioData ?? createDefaultDecodeAudioData();
    return {
        ...(request.windowMs !== undefined ? {windowMs: request.windowMs} : {}),
        ...(request.firstWindowMs !== undefined ? {firstWindowMs: request.firstWindowMs} : {}),
        ...(request.overlapMs !== undefined ? {overlapMs: request.overlapMs} : {}),
        ...(request.expectedDurationMs !== undefined ? {expectedDurationMs: request.expectedDurationMs} : {}),
        ...(request.seekToMs !== undefined ? {seekToMs: request.seekToMs} : {}),
        ...(options.signal ? {signal: options.signal} : {}),
        ...(options.userAgent !== undefined ? {userAgent: options.userAgent} : {}),
        ...(decodeAudioData ? {decodeAudioData} : {}),
        onWindow: options.onWindow,
    };
}

async function tryProbeSubtitles(
    source: StreamingAudioSource,
    sourceKind: DirectMediaRequest['kind'],
    shouldProbe: boolean,
    probeFn: NonNullable<DirectMediaDependencies['probeSubtitles']>,
    signal?: AbortSignal,
): Promise<Extract<DirectMediaResult, {status: 'subtitles'}> | null> {
    if (!shouldProbe) return null;
    const found = await probeFn(source, signal ? {signal} : undefined);
    if (!found || found.cues.length === 0) return null;
    return {
        status: 'subtitles',
        sourceKind,
        ...(found.language ? {language: found.language} : {}),
        ...(found.codec ? {codec: found.codec} : {}),
        cues: found.cues,
    };
}

async function streamUrlCandidates(
    sourceKind: 'url' | 'hls',
    urls: readonly string[],
    request: DirectMediaCommonFields & {readonly headers?: Record<string, string>},
    options: DirectMediaStreamOptions,
    deps: Required<Pick<DirectMediaDependencies, 'fetch' | 'probeSubtitles' | 'streamAudio'>> & Pick<DirectMediaDependencies, 'decodeAudioData'>,
): Promise<DirectMediaResult> {
    const validUrls = [...new Set(urls.filter(isHttpUrl))];
    if (validUrls.length === 0) {
        return {
            status: 'fallback',
            sourceKind,
            fallback: 'playback',
            reason: 'ephemeral-or-unsupported-url',
        };
    }
    const shouldProbe = request.probeSubtitles !== false;
    let lastReason = 'stream-failed';
    let lastAuthStatus: number | undefined;

    for (const candidateUrl of validUrls) {
        if (options.signal?.aborted) {
            return {status: 'fallback', sourceKind, fallback: 'playback', reason: 'aborted'};
        }
        const tracker: {httpStatus?: number} = {};
        const customFetch = createStatusTrackingFetch(deps.fetch, tracker);
        const source: StreamingAudioSource = {
            kind: 'url',
            url: candidateUrl,
            ...(request.headers ? {headers: request.headers} : {}),
            customFetch,
        };
        const subtitles = await tryProbeSubtitles(source, sourceKind, shouldProbe, deps.probeSubtitles, options.signal);
        if (subtitles) return subtitles;
        const decoded = await deps.streamAudio(source, buildDecodeOptions(request, options, deps));
        if (tracker.httpStatus !== undefined) {
            lastAuthStatus = tracker.httpStatus;
            lastReason = 'http-auth-required';
            continue;
        }
        if (!isStreamingFallbackTier(decoded.tier)) {
            return {
                status: 'streamed',
                sourceKind,
                tier: decoded.tier,
                windowCount: decoded.windowCount,
                durationMs: decoded.durationMs,
                usedUrl: candidateUrl,
            };
        }
        lastReason = decoded.fallbackReason ?? decoded.errorMessage ?? decoded.tier;
    }

    if (lastAuthStatus !== undefined) {
        return {
            status: 'fallback',
            sourceKind,
            fallback: 'content-script',
            reason: lastReason,
            httpStatus: lastAuthStatus,
        };
    }
    return {
        status: 'fallback',
        sourceKind,
        fallback: 'playback',
        reason: lastReason,
    };
}

/** 统一协调直连 URL / HLS / B 站 DASH 与本地 Blob 的软字幕探测及四级流式解封装。 */
export async function streamDirectMediaSource(
    request: DirectMediaRequest,
    options: DirectMediaStreamOptions,
    deps: DirectMediaDependencies = {},
): Promise<DirectMediaResult> {
    const resolvedDeps = {
        fetch: deps.fetch ?? fetch,
        probeSubtitles: deps.probeSubtitles ?? probeEmbeddedSubtitleTracks,
        streamAudio: deps.streamAudio ?? streamDecodedAudioWindows,
        ...(deps.decodeAudioData !== undefined ? {decodeAudioData: deps.decodeAudioData} : {}),
    };
    const shouldProbe = request.probeSubtitles !== false;

    if (request.kind === 'blob') {
        const source: StreamingAudioSource = {kind: 'blob', file: request.file};
        const subtitles = await tryProbeSubtitles(source, 'blob', shouldProbe, resolvedDeps.probeSubtitles, options.signal);
        if (subtitles) return subtitles;
        const decoded = await resolvedDeps.streamAudio(source, buildDecodeOptions(request, options, resolvedDeps));
        if (isStreamingFallbackTier(decoded.tier)) {
            return {
                status: 'fallback',
                sourceKind: 'blob',
                fallback: decoded.tier === 'fallback-playback' ? 'playback' : 'whole-file',
                reason: decoded.fallbackReason ?? decoded.errorMessage ?? decoded.tier,
            };
        }
        return {
            status: 'streamed',
            sourceKind: 'blob',
            tier: decoded.tier,
            windowCount: decoded.windowCount,
            durationMs: decoded.durationMs,
        };
    }

    if (request.kind === 'url') {
        return streamUrlCandidates('url', [request.url], request, options, resolvedDeps);
    }

    if (request.kind === 'hls') {
        return streamUrlCandidates('hls', [request.url, ...(request.candidateUrls ?? [])], request, options, resolvedDeps);
    }

    // B 站 DASH：由内容脚本先完成 2 KB 带 Cookie 的 playurl 解析，再由 Offscreen 借 DNR Referer 直连。
    const candidates = [...new Set(request.candidateUrls.filter(isOfficialBilibiliAudioUrl))];
    if (candidates.length === 0) {
        return {
            status: 'fallback',
            sourceKind: 'bilibili-dash',
            fallback: 'content-script-range',
            reason: 'no-valid-candidate-url',
        };
    }
    if (request.dnrAvailable === false) {
        return {
            status: 'fallback',
            sourceKind: 'bilibili-dash',
            fallback: 'content-script-range',
            reason: 'dnr-unavailable',
        };
    }
    let lastReason = 'stream-failed';
    let lastAuthStatus: number | undefined;
    for (const candidateUrl of candidates) {
        if (options.signal?.aborted) {
            return {status: 'fallback', sourceKind: 'bilibili-dash', fallback: 'content-script-range', reason: 'aborted'};
        }
        const tracker: {httpStatus?: number} = {};
        const customFetch = createStatusTrackingFetch(resolvedDeps.fetch, tracker, {
            redirect: 'error',
            referrer: 'https://www.bilibili.com/',
        });
        const source: StreamingAudioSource = {kind: 'url', url: candidateUrl, customFetch};
        const run = async () => {
            const subtitles = await tryProbeSubtitles(source, 'bilibili-dash', shouldProbe, resolvedDeps.probeSubtitles, options.signal);
            if (subtitles) return {subtitles};
            const decoded = await resolvedDeps.streamAudio(source, buildDecodeOptions(request, options, resolvedDeps));
            return {decoded};
        };
        const outcome = deps.withBilibiliReferrer
            ? await deps.withBilibiliReferrer(candidateUrl, run)
            : await run();
        if ('subtitles' in outcome && outcome.subtitles) return outcome.subtitles;
        if (tracker.httpStatus !== undefined) {
            lastAuthStatus = tracker.httpStatus;
            lastReason = 'http-auth-required';
            continue;
        }
        const decoded = outcome.decoded!;
        if (!isStreamingFallbackTier(decoded.tier)) {
            return {
                status: 'streamed',
                sourceKind: 'bilibili-dash',
                tier: decoded.tier,
                windowCount: decoded.windowCount,
                durationMs: decoded.durationMs,
                usedUrl: candidateUrl,
            };
        }
        lastReason = decoded.fallbackReason ?? decoded.errorMessage ?? decoded.tier;
    }
    return {
        status: 'fallback',
        sourceKind: 'bilibili-dash',
        fallback: 'content-script-range',
        reason: lastReason,
        ...(lastAuthStatus !== undefined ? {httpStatus: lastAuthStatus} : {}),
    };
}

export interface DirectMediaPipelinedStreamOptions<TItem = PackedStreamingAudioWindow> {
    readonly signal?: AbortSignal;
    readonly userAgent?: string;
    readonly maxBufferedWindows?: number;
    readonly enableVad?: boolean;
    readonly transformWindow?: (
        window: PackedStreamingAudioWindow,
        ctx: StreamingPipelineStageContext,
    ) => Promise<StreamingPipelineTransformResult<TItem> | readonly TItem[]> | StreamingPipelineTransformResult<TItem> | readonly TItem[];
    readonly consume: (
        item: TItem,
        ctx: StreamingPipelineStageContext,
    ) => Promise<void> | void;
    readonly onTelemetry?: (snapshot: StreamingPipelineTelemetry) => void;
    readonly onController?: (controller: StreamingPipelineController) => void;
}

export interface DirectMediaPipelinedResult {
    readonly media: DirectMediaResult;
    readonly pipeline: StreamingPipelineResult;
}

const ABORTED_FALLBACK_BY_KIND: Record<DirectMediaRequest['kind'], DirectMediaFallback> = {
    url: 'playback',
    hls: 'playback',
    'bilibili-dash': 'content-script-range',
    blob: 'whole-file',
};

/** 使用有界生产者/消费者环形缓冲区重叠直连流式解封装与下游 transform/consume（如 Silero VAD + ASR）。 */
export async function streamDirectMediaPipelined<TItem = PackedStreamingAudioWindow>(
    request: DirectMediaRequest,
    options: DirectMediaPipelinedStreamOptions<TItem>,
    deps: DirectMediaDependencies = {},
): Promise<DirectMediaPipelinedResult> {
    const vadTransform = options.enableVad
        ? (deps.createVadTransform ?? createVadWindowTransform)({signal: options.signal})
        : undefined;
    const callerTransform = options.transformWindow;
    const effectiveTransform = vadTransform
        ? async (
            window: StreamingAudioWindow,
            ctx: StreamingPipelineStageContext,
        ): Promise<StreamingPipelineTransformResult<TItem>> => {
            const vadResult = await vadTransform.transform(window, ctx);
            if (!callerTransform) {
                return vadResult as unknown as StreamingPipelineTransformResult<TItem>;
            }
            const nextItems: TItem[] = [];
            let strippedMs = vadResult.strippedMs ?? 0;
            for (const packedWindow of vadResult.items) {
                const chained = await callerTransform(packedWindow, ctx);
                if (Array.isArray(chained)) {
                    nextItems.push(...chained);
                } else {
                    const chainedResult = chained as StreamingPipelineTransformResult<TItem>;
                    nextItems.push(...chainedResult.items);
                    strippedMs += Math.max(0, chainedResult.strippedMs ?? 0);
                }
            }
            return {items: nextItems, strippedMs};
        }
        : callerTransform;

    let mediaResult: DirectMediaResult | undefined;
    let pipeline: StreamingPipelineResult;
    try {
        pipeline = await runStreamingPipeline<StreamingAudioWindow, TItem>({
            ...(options.maxBufferedWindows !== undefined ? {maxBufferedWindows: options.maxBufferedWindows} : {}),
            ...(options.signal ? {signal: options.signal} : {}),
            ...(effectiveTransform ? {transformWindow: effectiveTransform} : {}),
            ...(options.onTelemetry ? {onTelemetry: options.onTelemetry} : {}),
            ...(options.onController ? {onController: options.onController} : {}),
            produce: async ({push, signal}) => {
                mediaResult = await streamDirectMediaSource(
                    request,
                    {
                        signal,
                        ...(options.userAgent !== undefined ? {userAgent: options.userAgent} : {}),
                        onWindow: push,
                    },
                    deps,
                );
            },
            consume: options.consume,
        });
    } finally {
        await vadTransform?.dispose();
    }
    return {
        media: mediaResult ?? {
            status: 'fallback',
            sourceKind: request.kind,
            fallback: ABORTED_FALLBACK_BY_KIND[request.kind],
            reason: 'aborted',
        },
        pipeline,
    };
}

function attachDirectMediaEndpoint(endpoint: MessageEndpoint, deps: DirectMediaDependencies = {}): () => void {
    const activeControllers = new Map<string, AbortController>();
    const pendingAcks = new Map<string, () => void>();
    let closed = false;

    const safePostMessage = (message: DirectBlobChannelMessage): void => {
        if (closed) return;
        try {
            endpoint.postMessage(message);
        } catch (error) {
            if (typeof error !== 'object' || error === null || (error as {name?: unknown}).name !== 'InvalidStateError') {
                throw error;
            }
        }
    };

    const resolveAck = (requestId: string): void => {
        const waiter = pendingAcks.get(requestId);
        if (!waiter) return;
        pendingAcks.delete(requestId);
        waiter();
    };

    const replaceActiveController = (requestId: string): AbortController => {
        const previous = activeControllers.get(requestId);
        if (previous) {
            resolveAck(requestId);
            previous.abort();
        }
        const controller = new AbortController();
        activeControllers.set(requestId, controller);
        return controller;
    };

    const waitForAckOrAbort = (requestId: string, signal: AbortSignal): Promise<void> => {
        if (signal.aborted) return Promise.resolve();
        return new Promise<void>((resolve) => {
            const done = () => {
                signal.removeEventListener('abort', done);
                if (pendingAcks.get(requestId) === done) {
                    pendingAcks.delete(requestId);
                }
                resolve();
            };
            pendingAcks.set(requestId, done);
            signal.addEventListener('abort', done, {once: true});
        });
    };

    endpoint.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data as Partial<DirectBlobChannelMessage> | null;
        if (!data || typeof data !== 'object' || typeof data.requestId !== 'string') return;
        const requestId = data.requestId;
        if (data.kind === 'stream-blob-ping') {
            safePostMessage({
                kind: 'stream-blob-pong',
                requestId,
                ...(deps.transcribeWindow ? {supportsStreamBlobAsr: true as const} : {}),
            });
            return;
        }
        if (data.kind === 'stream-blob-ack') {
            resolveAck(requestId);
            return;
        }
        if (data.kind === 'stream-blob-cancel') {
            resolveAck(requestId);
            const controller = activeControllers.get(requestId);
            if (controller) {
                activeControllers.delete(requestId);
                controller.abort();
            }
            return;
        }
        if (data.kind === 'stream-blob-asr') {
            if (typeof Blob === 'undefined' || !(data.file instanceof Blob)) return;
            if (!deps.transcribeWindow) {
                safePostMessage({
                    kind: 'stream-blob-result',
                    requestId,
                    result: {handled: false, fallback: 'whole-file', fallbackReason: 'asr-orchestrator-unavailable'},
                });
                return;
            }
            const controller = replaceActiveController(requestId);
            const mediaRequest: DirectMediaRequest = {
                kind: 'blob',
                file: data.file,
                ...(data.seekToMs !== undefined ? {seekToMs: data.seekToMs} : {}),
                ...(data.firstWindowMs !== undefined ? {firstWindowMs: data.firstWindowMs} : {}),
                ...(data.windowMs !== undefined ? {windowMs: data.windowMs} : {}),
                ...(data.overlapMs !== undefined ? {overlapMs: data.overlapMs} : {}),
                ...(data.expectedDurationMs !== undefined ? {expectedDurationMs: data.expectedDurationMs} : {}),
                ...(data.probeSubtitles !== undefined ? {probeSubtitles: data.probeSubtitles} : {}),
            };
            void runStreamingAsrOrchestrator({
                streamId: typeof data.streamId === 'string' && data.streamId.trim() ? data.streamId.trim() : requestId,
                ...(data.model !== undefined ? {model: data.model} : {}),
                ...(data.sourceLanguage !== undefined ? {sourceLanguage: data.sourceLanguage} : {}),
                ...(data.enableVad !== undefined ? {enableVad: data.enableVad} : {}),
                signal: controller.signal,
                transcribeWindow: deps.transcribeWindow,
                onCueDelta: (delta) => {
                    safePostMessage({
                        kind: 'stream-blob-cue-delta',
                        requestId,
                        delta,
                    });
                },
                runPipelined: (pipelinedOpts) => streamDirectMediaPipelined<PackedStreamingAudioWindow>(
                    mediaRequest,
                    pipelinedOpts,
                    deps,
                ),
            }).then(
                (result) => {
                    if (activeControllers.get(requestId) === controller) {
                        activeControllers.delete(requestId);
                    }
                    if (controller.signal.aborted) return;
                    safePostMessage({kind: 'stream-blob-result', requestId, result});
                },
                (error) => {
                    if (activeControllers.get(requestId) === controller) {
                        activeControllers.delete(requestId);
                    }
                    if (controller.signal.aborted) return;
                    safePostMessage({
                        kind: 'stream-blob-result',
                        requestId,
                        result: {
                            handled: false,
                            fallback: 'whole-file',
                            fallbackReason: error instanceof Error ? error.message : String(error),
                        },
                    });
                },
            );
            return;
        }
        if (data.kind !== 'stream-blob' || typeof Blob === 'undefined' || !(data.file instanceof Blob)) return;
        const controller = replaceActiveController(requestId);
        const requireAck = data.backpressure === true;

        void streamDirectMediaPipelined<PackedStreamingAudioWindow>(
            {
                kind: 'blob',
                file: data.file,
                ...(data.seekToMs !== undefined ? {seekToMs: data.seekToMs} : {}),
            },
            {
                maxBufferedWindows: 2,
                signal: controller.signal,
                enableVad: data.enableVad === true,
                consume: async (window, ctx) => {
                    safePostMessage({kind: 'stream-blob-window', requestId, window});
                    if (requireAck) {
                        await waitForAckOrAbort(requestId, ctx.signal);
                    }
                },
            },
            deps,
        ).then(
            ({media: outcome}) => {
                if (activeControllers.get(requestId) === controller) {
                    activeControllers.delete(requestId);
                    resolveAck(requestId);
                }
                if (controller.signal.aborted) return;
                if (outcome.status === 'subtitles') {
                    safePostMessage({
                        kind: 'stream-blob-result',
                        requestId,
                        result: {
                            handled: true,
                            subtitles: outcome.cues,
                            ...(outcome.language ? {language: outcome.language} : {}),
                        },
                    });
                    return;
                }
                if (outcome.status === 'streamed') {
                    safePostMessage({
                        kind: 'stream-blob-result',
                        requestId,
                        result: {handled: true, durationMs: outcome.durationMs},
                    });
                    return;
                }
                safePostMessage({
                    kind: 'stream-blob-result',
                    requestId,
                    result: {handled: false, fallback: 'whole-file', fallbackReason: outcome.reason},
                });
            },
            (error) => {
                if (activeControllers.get(requestId) === controller) {
                    activeControllers.delete(requestId);
                    resolveAck(requestId);
                }
                if (controller.signal.aborted) return;
                safePostMessage({
                    kind: 'stream-blob-result',
                    requestId,
                    result: {
                        handled: false,
                        fallback: 'whole-file',
                        fallbackReason: error instanceof Error ? error.message : String(error),
                    },
                });
            },
        );
    };
    return () => {
        closed = true;
        endpoint.onmessage = null;
        for (const controller of activeControllers.values()) {
            controller.abort();
        }
        activeControllers.clear();
        pendingAcks.clear();
        endpoint.close();
    };
}

/** 绑定零拷贝 MessagePort 接收来自本地媒体页面的 File/Blob 流式请求。 */
export function attachDirectMediaMessagePort(port: MessagePort, deps: DirectMediaDependencies = {}): () => void {
    return attachDirectMediaEndpoint(port, deps);
}

let activeDirectMediaCleanup: (() => void) | null = null;

/** 在 Offscreen 上下文安装同源 BroadcastChannel 零拷贝 File/Blob 流式通道。 */
export function installDirectMediaStreamChannel(
    channelName: string = DIRECT_MEDIA_STREAM_CHANNEL_NAME,
    deps: DirectMediaDependencies = {},
): boolean {
    if (typeof BroadcastChannel === 'undefined') return false;
    disposeDirectMediaStreamChannel();
    const channel = new BroadcastChannel(channelName);
    activeDirectMediaCleanup = attachDirectMediaEndpoint(channel, deps);
    return true;
}

export function disposeDirectMediaStreamChannel(): void {
    if (!activeDirectMediaCleanup) return;
    const cleanup = activeDirectMediaCleanup;
    activeDirectMediaCleanup = null;
    cleanup();
}
