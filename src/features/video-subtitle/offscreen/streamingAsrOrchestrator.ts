/**
 * @file src/features/video-subtitle/offscreen/streamingAsrOrchestrator.ts
 * 文件职责：在 Offscreen Document 内部编排零拷贝流式解封装、Silero VAD v5 静音裁剪、本地 ASR 推理与逐窗 JSON 字幕增量回传，实现音频 PCM 零跨进程/零 BroadcastChannel 传输（0 B PCM IPC）。
 * 主要内容：导出 stream-blob-asr / stream-blob-cue-delta 协议的共享 TypeScript 数据契约、将归一化 Float32Array 量化为 Int16Array 的 encodeFloat32ToPcm16、复用 vadPackedStreaming.remapTranscribedSegmentsWithSpliceMap 将紧致拼接时间轴与逐词时间戳无损回映至绝对媒体毫秒的 remapWindowTranscriptToCues，以及在有界流水线上驱动解封装-VAD-推理-增量推送闭环的 runStreamingAsrOrchestrator。
 * 模块边界：不直接导入 directMediaSource 或 mediabunny（通过 runPipelined 与 transcribeWindow 回调保持无环单向依赖），不重复实现 VAD 打包，也不持有页面 DOM、消息通道或 Worker 实例。
 */
import {
    remapTranscribedSegmentsWithSpliceMap,
    type PackedStreamingAudioWindow,
    type RemappableTranscriptSegment,
} from './vadPackedStreaming';
import type {EmbeddedSubtitleCue, StreamingDecodeTier} from './streamingAudioDecoder';

export interface StreamBlobCueWord {
    readonly text: string;
    readonly startMs: number;
    readonly endMs: number;
}

export interface StreamBlobCue {
    readonly startMs: number;
    readonly endMs: number;
    readonly text: string;
    readonly words?: readonly StreamBlobCueWord[];
}

export interface StreamBlobCueDelta {
    readonly sequence: number;
    readonly windowStartMs: number;
    readonly windowEndMs: number;
    readonly cues: readonly StreamBlobCue[];
    readonly strippedSilenceMs?: number;
    readonly detectedLanguage?: string;
    readonly languageConfidence?: number;
    readonly model?: string;
    readonly backend?: 'webgpu' | 'wasm';
    readonly inferenceMs?: number;
    readonly decodeMs?: number;
    readonly audioDurationMs?: number;
}

export interface StreamBlobAsrResultPayload {
    readonly handled: boolean;
    readonly subtitles?: readonly EmbeddedSubtitleCue[];
    readonly language?: string;
    readonly fallback?: 'whole-file' | 'pcm16';
    readonly fallbackReason?: string;
    readonly durationMs?: number;
    readonly windowCount?: number;
    readonly inferredWindows?: number;
    readonly vadStrippedMs?: number;
    readonly tier?: StreamingDecodeTier;
    readonly usedUrl?: string;
}

export interface DirectMediaStreamingAsrRequest {
    readonly workerStreamId: string;
    readonly targetTabId: number;
    readonly targetFrameId?: number;
    readonly streamId: string;
    readonly generation: number;
    readonly kind: 'url' | 'hls' | 'bilibili-dash';
    readonly url?: string;
    readonly candidateUrls?: readonly string[];
    readonly headers?: Record<string, string>;
    readonly dnrAvailable?: boolean;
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

export interface StreamingAsrWindowRequest {
    readonly streamId: string;
    readonly model?: string;
    readonly sourceLanguage?: string;
}

export interface StreamingAsrWindowResult {
    readonly text: string;
    readonly segments?: readonly RemappableTranscriptSegment[];
    readonly model?: string;
    readonly backend?: 'webgpu' | 'wasm';
    readonly skipped?: boolean;
    readonly decodeMs?: number;
    readonly inferenceMs?: number;
    readonly audioDurationMs?: number;
    readonly detectedLanguage?: string;
    readonly languageConfidence?: number;
}

export type StreamingAsrTranscribeWindow = (
    window: PackedStreamingAudioWindow,
    request: StreamingAsrWindowRequest,
    signal: AbortSignal,
) => Promise<StreamingAsrWindowResult>;

export interface StreamingAsrPipelineOutcome {
    readonly media:
        | {
            readonly status: 'subtitles';
            readonly language?: string;
            readonly cues: readonly EmbeddedSubtitleCue[];
        }
        | {
            readonly status: 'streamed';
            readonly tier: StreamingDecodeTier;
            readonly windowCount: number;
            readonly durationMs: number;
            readonly usedUrl?: string;
        }
        | {
            readonly status: 'fallback';
            readonly reason: string;
        };
    readonly pipeline: {
        readonly telemetry: {
            readonly inferredWindows: number;
            readonly vadStrippedMs: number;
        };
    };
}

export interface StreamingAsrOrchestratorOptions {
    readonly streamId: string;
    readonly model?: string;
    readonly sourceLanguage?: string;
    readonly enableVad?: boolean;
    readonly maxBufferedWindows?: number;
    readonly signal: AbortSignal;
    readonly transcribeWindow: StreamingAsrTranscribeWindow;
    readonly onCueDelta: (delta: StreamBlobCueDelta) => Promise<void> | void;
    readonly runPipelined: (options: {
        readonly signal: AbortSignal;
        readonly maxBufferedWindows: number;
        readonly enableVad: boolean;
        readonly consume: (
            window: PackedStreamingAudioWindow,
            ctx: {readonly signal: AbortSignal},
        ) => Promise<void>;
    }) => Promise<StreamingAsrPipelineOutcome>;
}

/** 将归一化 Float32 PCM 量化为 Int16Array，供 Offscreen 内部直接移交 local-video Whisper/SenseVoice 队列。 */
export function encodeFloat32ToPcm16(samples: Float32Array): Int16Array {
    const out = new Int16Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
        const raw = samples[index]!;
        if (!Number.isFinite(raw)) {
            out[index] = 0;
            continue;
        }
        const clamped = Math.max(-1, Math.min(1, raw));
        out[index] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return out;
}

/**
 * 将单窗 ASR 输出映射为绝对媒体毫秒字幕列表并保留逐词时间戳。
 * 当窗口携带 spliceMap 时复用 remapTranscribedSegmentsWithSpliceMap；否则直接叠加 window.startMs。
 */
export function remapWindowTranscriptToCues(
    window: PackedStreamingAudioWindow,
    transcript: StreamingAsrWindowResult,
): StreamBlobCue[] {
    if (transcript.skipped) return [];
    const fallbackText = transcript.text.trim();
    const rawSegments = transcript.segments;
    if ((!rawSegments || rawSegments.length === 0) && !fallbackText) return [];
    const windowStartMs = window.startMs;
    const audioDurationMs = transcript.audioDurationMs ?? Math.max(0, window.endMs - windowStartMs);

    const relativeSegments: readonly RemappableTranscriptSegment[] = window.spliceMap
        ? remapTranscribedSegmentsWithSpliceMap(
            rawSegments,
            fallbackText,
            audioDurationMs,
            window.spliceMap,
            windowStartMs,
        )
        : (rawSegments && rawSegments.length > 0
            ? rawSegments
            : [{startMs: 0, endMs: audioDurationMs, text: fallbackText}]);

    return relativeSegments.map((segment) => ({
        startMs: windowStartMs + Math.max(0, segment.startMs),
        endMs: windowStartMs + Math.max(0, segment.endMs),
        text: segment.text,
        ...(segment.words
            ? {
                words: segment.words.map((word) => ({
                    text: word.text,
                    startMs: windowStartMs + Math.max(0, word.startMs),
                    endMs: windowStartMs + Math.max(0, word.endMs),
                })),
            }
            : {}),
    }));
}

function buildCueDelta(
    window: PackedStreamingAudioWindow,
    transcript: StreamingAsrWindowResult,
): StreamBlobCueDelta {
    return {
        sequence: window.sequence,
        windowStartMs: window.startMs,
        windowEndMs: window.endMs,
        cues: remapWindowTranscriptToCues(window, transcript),
        ...(window.strippedSilenceMs !== undefined ? {strippedSilenceMs: window.strippedSilenceMs} : {}),
        ...(transcript.detectedLanguage !== undefined ? {detectedLanguage: transcript.detectedLanguage} : {}),
        ...(transcript.languageConfidence !== undefined ? {languageConfidence: transcript.languageConfidence} : {}),
        ...(transcript.model !== undefined ? {model: transcript.model} : {}),
        ...(transcript.backend !== undefined ? {backend: transcript.backend} : {}),
        ...(transcript.inferenceMs !== undefined ? {inferenceMs: transcript.inferenceMs} : {}),
        ...(transcript.decodeMs !== undefined ? {decodeMs: transcript.decodeMs} : {}),
        ...(transcript.audioDurationMs !== undefined ? {audioDurationMs: transcript.audioDurationMs} : {}),
    };
}

/**
 * 共享 Offscreen 内部流式 ASR 编排闭环（同时服务本地 stream-blob-asr 与远端 url/hls/bilibili-dash）：
 * 解封装 -> Silero VAD 打包 -> ASR 推理 -> 绝对时间戳重映射 -> 推送 JSON cue delta。
 */
export async function runDirectMediaStreamingAsr(
    options: StreamingAsrOrchestratorOptions,
): Promise<StreamBlobAsrResultPayload> {
    const request: StreamingAsrWindowRequest = {
        streamId: options.streamId,
        ...(options.model !== undefined ? {model: options.model} : {}),
        ...(options.sourceLanguage !== undefined ? {sourceLanguage: options.sourceLanguage} : {}),
    };
    const outcome = await options.runPipelined({
        signal: options.signal,
        maxBufferedWindows: options.maxBufferedWindows ?? 2,
        enableVad: options.enableVad ?? true,
        consume: async (window, ctx) => {
            const transcript = await options.transcribeWindow(window, request, ctx.signal);
            if (ctx.signal.aborted) return;
            await options.onCueDelta(buildCueDelta(window, transcript));
        },
    });
    if (outcome.media.status === 'subtitles') {
        return {
            handled: true,
            subtitles: outcome.media.cues,
            ...(outcome.media.language ? {language: outcome.media.language} : {}),
        };
    }
    if (outcome.media.status === 'streamed') {
        return {
            handled: true,
            durationMs: outcome.media.durationMs,
            windowCount: outcome.media.windowCount,
            inferredWindows: outcome.pipeline.telemetry.inferredWindows,
            vadStrippedMs: outcome.pipeline.telemetry.vadStrippedMs,
            tier: outcome.media.tier,
            ...(outcome.media.usedUrl !== undefined ? {usedUrl: outcome.media.usedUrl} : {}),
        };
    }
    return {
        handled: false,
        fallback: 'whole-file',
        fallbackReason: outcome.media.reason,
    };
}

export const runStreamingAsrOrchestrator = runDirectMediaStreamingAsr;
