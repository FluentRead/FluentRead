/**
 * @file src/features/video-subtitle/offscreen/vadPackedStreaming.ts
 * 文件职责：在 Offscreen 流式解封装与下游 ASR 之间衔接 Silero VAD v5 检测与 speechPacker 静音裁剪/时间轴重映射。
 * 主要内容：提供懒加载并复用单一 SileroVadSession 的 createVadWindowTransform（每窗 reset 后检测语音、打包紧致窗口、纯静音窗直接丢弃、非取消异常一次性告警并优雅回退原窗口），以及将 packed 时间轴转写段与逐词时间戳回映至原窗口相对偏移的 remapTranscribedSegmentsWithSpliceMap。
 * 模块边界：仅限 Offscreen 层调用（禁止被 content-scripts 导入）；支持完整依赖注入以便脱离真实 ONNX/WASM 进行四维 100% 单元测试。
 */
import {
    acquireSharedSileroVadSession,
    disposeSharedSileroVadSession,
    releaseSharedSileroVadSession,
    segmentProbabilitiesToSpeechRanges,
    type SileroVadFrameProbability,
    type SileroVadHysteresisOptions,
    type SileroVadSession,
    type SileroVadSpeechRange,
} from './sileroVad';
import {
    packSpeechAudioWindows,
    remapPackedCues,
    type PackCueInput,
    type PackedSpeechWindow,
    type SpeechPackOptions,
    type SpeechSpliceMap,
    type SpeechTimeRange,
} from './speechPacker';
import type {StreamingAudioWindow} from './streamingAudioDecoder';
import type {StreamingPipelineTransformResult} from './streamingPipeline';

export interface PackedStreamingAudioWindow extends StreamingAudioWindow {
    readonly spliceMap?: SpeechSpliceMap;
    readonly strippedSilenceMs?: number;
}

export interface VadWindowTransformStats {
    readonly inputWindows: number;
    readonly outputWindows: number;
    readonly droppedSilenceWindows: number;
    readonly strippedSilenceMs: number;
    readonly fallbackActive: boolean;
}

export interface VadWindowTransformOptions {
    readonly createSession?: (signal?: AbortSignal) => Promise<SileroVadSession>;
    readonly detectRanges?: (
        frames: readonly SileroVadFrameProbability[],
        options?: SileroVadHysteresisOptions,
    ) => SileroVadSpeechRange[];
    readonly packWindows?: (
        pcm: Float32Array,
        speechRanges: readonly SpeechTimeRange[],
        options?: SpeechPackOptions,
    ) => PackedSpeechWindow[];
    readonly hysteresis?: SileroVadHysteresisOptions;
    readonly packOptions?: Omit<SpeechPackOptions, 'sourceOffsetMs'>;
    readonly signal?: AbortSignal;
}

export interface VadWindowTransform {
    transform(
        window: StreamingAudioWindow,
        ctx?: {readonly signal?: AbortSignal},
    ): Promise<StreamingPipelineTransformResult<PackedStreamingAudioWindow>>;
    getStats(): VadWindowTransformStats;
    dispose(): Promise<void>;
}

export interface RemappableTranscriptWord {
    readonly text: string;
    readonly startMs: number;
    readonly endMs: number;
}

export interface RemappableTranscriptSegment {
    readonly startMs: number;
    readonly endMs: number;
    readonly text: string;
    readonly words?: readonly RemappableTranscriptWord[];
}

function isAbortLikeError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

function throwIfSignalAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new DOMException('Silero VAD transform aborted', 'AbortError');
    }
}

/**
 * 创建面向流式音频窗口的 Silero VAD 预处理与静音裁剪转换器。
 * 默认复用跨 seek/重启常驻的 SileroVadSession（空闲超时自动回收）；每窗 reset 后独立推理以匹配滑窗时间戳语义。
 */
export function createVadWindowTransform(options: VadWindowTransformOptions = {}): VadWindowTransform {
    const usesSharedSession = !options.createSession;
    const createSession = options.createSession ?? ((signal?: AbortSignal) => acquireSharedSileroVadSession({signal}));
    const detectRanges = options.detectRanges ?? segmentProbabilitiesToSpeechRanges;
    const packWindows = options.packWindows ?? packSpeechAudioWindows;

    let session: SileroVadSession | undefined;
    let fallbackActive = false;
    let disposed = false;
    let nextSequence = 0;
    let inputWindows = 0;
    let outputWindows = 0;
    let droppedSilenceWindows = 0;
    let strippedSilenceMs = 0;

    const ensureSession = async (signal?: AbortSignal): Promise<SileroVadSession> => {
        throwIfSignalAborted(signal);
        if (session) return session;
        const created = await createSession(signal);
        if (disposed || signal?.aborted) {
            if (usesSharedSession) releaseSharedSileroVadSession();
            else await created.dispose();
            throwIfSignalAborted(signal);
            throw new DOMException('Silero VAD transform disposed', 'AbortError');
        }
        session = created;
        return created;
    };

    const activateFallback = (error: unknown): void => {
        fallbackActive = true;
        console.warn('[FluentRead] Silero VAD 预处理不可用，已回退原始音频窗口', error);
    };

    return {
        async transform(window, ctx) {
            const signal = ctx?.signal ?? options.signal;
            inputWindows += 1;

            if (fallbackActive || disposed) {
                outputWindows += 1;
                return {items: [window], strippedMs: 0};
            }

            try {
                const activeSession = await ensureSession(signal);
                activeSession.reset();
                const headFrames = await activeSession.processChunk(window.pcm);
                throwIfSignalAborted(signal);
                const tailFrames = await activeSession.flush();
                throwIfSignalAborted(signal);
                const ranges = detectRanges([...headFrames, ...tailFrames], options.hysteresis);
                const packed = packWindows(window.pcm, ranges, {
                    ...options.packOptions,
                    sourceOffsetMs: window.startMs,
                });
                const windowDurationMs = Math.max(0, window.endMs - window.startMs);

                if (packed.length === 0) {
                    droppedSilenceWindows += 1;
                    strippedSilenceMs += windowDurationMs;
                    return {items: [], strippedMs: windowDurationMs};
                }

                let packedDurationMs = 0;
                const items: PackedStreamingAudioWindow[] = packed.map((item) => {
                    packedDurationMs += item.spliceMap.packedDurationMs;
                    return {
                        startMs: item.sourceStartMs,
                        endMs: item.sourceEndMs,
                        pcm: item.pcm,
                        sequence: nextSequence++,
                        spliceMap: item.spliceMap,
                        strippedSilenceMs: item.strippedSilenceMs,
                    };
                });
                const totalStrippedMs = Math.max(0, windowDurationMs - packedDurationMs);
                outputWindows += items.length;
                strippedSilenceMs += totalStrippedMs;
                return {items, strippedMs: totalStrippedMs};
            } catch (error) {
                if (signal?.aborted || isAbortLikeError(error)) throw error;
                const stale = session;
                session = undefined;
                if (usesSharedSession && stale) await disposeSharedSileroVadSession();
                else await stale?.dispose();
                activateFallback(error);
                outputWindows += 1;
                return {items: [window], strippedMs: 0};
            }
        },

        getStats(): VadWindowTransformStats {
            return {
                inputWindows,
                outputWindows,
                droppedSilenceWindows,
                strippedSilenceMs,
                fallbackActive,
            };
        },

        async dispose(): Promise<void> {
            if (disposed) return;
            disposed = true;
            const activeSession = session;
            session = undefined;
            if (usesSharedSession && activeSession) releaseSharedSileroVadSession();
            else await activeSession?.dispose();
        },
    };
}

/**
 * 将紧致拼接时间轴上的 ASR 分段（及可选逐词卡拉 OK 时间戳）回映为相对于 windowStartMs 的原始时间偏移。
 */
export function remapTranscribedSegmentsWithSpliceMap(
    segments: readonly RemappableTranscriptSegment[] | undefined,
    fallbackText: string,
    audioDurationMs: number,
    spliceMap: SpeechSpliceMap,
    windowStartMs: number,
): RemappableTranscriptSegment[] {
    const sourceCues: PackCueInput[] = segments?.length
        ? segments.map((segment) => ({
            startMs: segment.startMs,
            endMs: segment.endMs,
            text: segment.text,
            ...(segment.words ? {words: segment.words.map((word) => ({...word}))} : {}),
        }))
        : [{startMs: 0, endMs: audioDurationMs, text: fallbackText}];

    return remapPackedCues(sourceCues, spliceMap).map((cue) => ({
        startMs: Math.max(0, cue.startMs - windowStartMs),
        endMs: Math.max(0, cue.endMs - windowStartMs),
        text: cue.text,
        ...(cue.words
            ? {
                words: cue.words.map((word) => ({
                    text: word.text,
                    startMs: Math.max(0, word.startMs - windowStartMs),
                    endMs: Math.max(0, word.endMs - windowStartMs),
                })),
            }
            : {}),
    }));
}
