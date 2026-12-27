/**
 * @file src/features/video-subtitle/content/video-ai/fullCapture.ts
 * 文件职责：执行完整视频 AI 字幕的独立音频读取、分窗识别和最终 cue 整理。
 * 主要内容：普通 HTML 流媒体及缺失快速音轨源的 X MSE 媒体可只读采集原播放音轨，优先由 AudioWorklet 在渲染线程采集 PCM（不可用或加载受阻时自动回退到 ScriptProcessorNode），在 playback 模式下以更短首窗（4.5 秒）与 8 秒稳态窗降低首条字幕延迟并在 Firefox mozCaptureStream 路径并行直通音频输出防止静音，以原始时间轴发布字幕，跳转或倍速变化作废请求、积压超过一分钟时停止，结束的片段不冒充整片缓存；支持 HLS PCM 注入、限额流式媒体读取、独立 30 秒分块存储以逐步释放已消费缓冲与零拷贝 16 kHz 原生解码（兼容采样率回退）、快速解码模式对 base/small 启用 12 秒首窗 + 26 秒稳态自适应窗并跳过环境底噪静音窗以显著减少 Whisper 编码次数、可取消元数据等待的隐藏扫描副本、有界串行 Whisper 窗口、完整模式字幕整理和取消清理；解码返回先复核会话再读取 PCM，解码上下文的关闭握手不阻塞识别完成或扫描回退。
 * 模块边界：不得接管用户可见 video 的播放状态；页面源隔离由调用方通过选项注入。
 */
import {
  normalizeVideoLocalTranscriptionModel,
  type VideoAiRecognitionMetadata,
  resampleToWhisperAudio,
} from '@/src/features/video-subtitle/transcription';
import {
  isVideoAiAmbientSilence,
  measureVideoAiSpeechActivity,
  VIDEO_AI_SAMPLE_RATE,
  VideoAiStreamingResampler,
} from './audioWindow';
import {
  createIncrementalCueMerger,
  mergeVideoAiSubtitleCues,
  normalizeVideoAiSubtitleTimeline,
} from './cueTimeline';
import {
  areVideoAiTranscriptCorrectionVariants,
  VideoAiTranscriptStabilizer,
  type VideoAiStabilizedCue,
} from './streamingTranscript';
import {alignVideoAiSegmentsToSpeech, findVideoAiPauseBoundary} from './speechAlignment';
import {readBoundedMediaResponse} from '../hlsAudio';
import type {VideoSubtitleCue} from '../youtubeSubtitleData';
export interface VideoAiAudioChunk {
  /** 连续采集后的 16 kHz 单声道 PCM；不会再经过 WebM 编解码。 */
  pcm: Float32Array;
  /** 这段滚动窗口在播放器时间轴上的起点。 */
  startMs: number;
  /** 这段滚动窗口覆盖的播放器时间轴长度。 */
  durationMs: number;
  /** PCM 自身的墙钟时长，供诊断和非 1x 播放映射使用。 */
  audioDurationMs: number;
  playbackRate: number;
  sequence: number;
  sessionId: number;
}

export interface VideoAiTranscriptionSegment {
  startMs?: number;
  endMs?: number;
  text?: string;
}

export interface VideoAiTranscriptionResult extends VideoAiRecognitionMetadata {
  provider?: 'browser' | 'native-qwen';
  timingSource?: 'audio-window' | 'model';
  text?: string;
  segments?: VideoAiTranscriptionSegment[];
  /** 当 offscreen 正在处理另一条流时，旧请求被丢弃；这不是识别错误。 */
  skipped?: boolean;
  model?: string;
  backend?: 'webgpu' | 'wasm';
  gpuInfo?: string;
  decodeMs?: number;
  inferenceMs?: number;
  audioDurationMs?: number;
  threads?: number;
  dtype?: 'fp16' | 'q4' | 'q8';
}


export type VideoAiFullCapturePhase =
  | 'idle'
  | 'capturing'
  | 'transcribing'
  | 'translating'
  | 'ready'
  | 'error';

export interface VideoAiFullCaptureProgress {
  phase: VideoAiFullCapturePhase;
  captureMode?: 'fast-decode' | 'realtime-scan' | 'playback';
  progress: number;
  capturedMs: number;
  durationMs: number;
  transcribedMs: number;
  windowIndex: number;
  windowCount: number;
}

export interface VideoAiStreamingAudioWindow {
  startMs: number;
  endMs: number;
  pcm: Float32Array;
  sequence: number;
}

export interface VideoAiStreamingAudioResult {
  handled: boolean;
  fallbackReason?: string;
}

export interface VideoAiDirectAsrCueWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface VideoAiDirectAsrCue {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly words?: readonly VideoAiDirectAsrCueWord[];
}

export interface VideoAiDirectAsrCueDelta {
  readonly sequence: number;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly cues: readonly VideoAiDirectAsrCue[];
  readonly strippedSilenceMs?: number;
  readonly detectedLanguage?: string;
  readonly languageConfidence?: number;
  readonly model?: string;
  readonly backend?: 'webgpu' | 'wasm';
  readonly inferenceMs?: number;
  readonly decodeMs?: number;
  readonly audioDurationMs?: number;
}

export interface VideoAiDirectAsrResult {
  readonly handled: boolean;
  readonly subtitles?: readonly {readonly startMs: number; readonly endMs: number; readonly text: string}[];
  readonly language?: string;
  readonly fallback?: string;
  readonly fallbackReason?: string;
  readonly durationMs?: number;
  readonly windowCount?: number;
}

export interface VideoAiFullCaptureOptions {
  getVideo: () => HTMLMediaElement | null;
  /** 可选的 Offscreen 直连流式 ASR（仅回传 JSON cue 增量，0 B PCM IPC）；未命中或失败时透明回退 streamAudio / getAudio / playback。 */
  streamDirectAsr?: (
    video: HTMLMediaElement,
    signal: AbortSignal,
    options: {
      sessionId: number;
      seekToMs?: number;
      onCueDelta: (delta: VideoAiDirectAsrCueDelta) => void;
    },
  ) => Promise<VideoAiDirectAsrResult | null>;
  /** 可选的流式音频读取器；使用流式路径时解除整文件 20 分钟/48 MB 上限并支持 seekToMs。 */
  streamAudio?: (
    video: HTMLMediaElement,
    signal: AbortSignal,
    options: {
      seekToMs?: number;
      onWindow: (window: VideoAiStreamingAudioWindow) => Promise<void> | void;
    },
  ) => Promise<VideoAiStreamingAudioResult | null>;
  /** 显式声明调用方处于流式模式（仅在流式未回退整文件前跳过 20 分钟启动门槛）。 */
  streaming?: boolean;
  /** 可选的播放头跳转提示（毫秒），用于流式解码从当前播放位置优先开始。 */
  seekToMs?: (video: HTMLMediaElement) => number | undefined;
  /** 可选的 HLS/独立音轨快速读取器，返回 16 kHz 单声道 PCM。 */
  getAudio?: (video: HTMLMediaElement, signal: AbortSignal) => Promise<Float32Array | null>;
  /** 可选的独立扫描元素/源，由 X runtime 提供以支持 MSE/blob 媒体。 */
  getIsolatedVideo?: (sourceVideo: HTMLMediaElement, sessionId: number) => Promise<HTMLMediaElement | null>;
  /** 不可复制的 HTML 流或长媒体只采集用户正在播放的音轨；不改变原媒体状态。 */
  capturePlayback?: (media: HTMLMediaElement) => boolean;
  /** 快速音轨读取未命中后（例如桥接晚于页面 GraphQL 加载的 X MSE 视频），可安全回退到只读播放采集。 */
  fallbackToPlayback?: (media: HTMLMediaElement) => boolean;
  /** 由扩展组合层提供的静态 AudioWorklet 地址；旧调用方可保留兼容采集器。 */
  pcmWorkletUrl?: string;
  getModel: () => unknown;
  isSupported: () => boolean;
  transcribe: (chunk: VideoAiAudioChunk) => Promise<VideoAiTranscriptionResult>;
  onTranscriptionComplete: (cues: VideoAiStabilizedCue[], sessionId: number) => Promise<void>;
  /** 逐窗发布已经稳定的原文字幕；仍由完整回调声明成功并写入完整缓存。 */
  onCuesProgress?: (cues: VideoAiStabilizedCue[], sessionId: number) => void;
  onError: (error: Error) => void;
  onStateChange: () => void;
  onProgress?: (progress: VideoAiFullCaptureProgress) => void;
  onSessionStart?: (sessionId: number) => void;
  onInvalidate?: (reason: 'cancel' | 'error' | 'destroy', sessionId: number) => void;
}

type CaptureStreamVideo = HTMLMediaElement & {
  captureStream?: () => MediaStream;
  mozCaptureStream?: () => MediaStream;
};

type AudioContextConstructor = new (contextOptions?: AudioContextOptions) => AudioContext;

interface FullAudioWindow {
  overlapMs?: number;
  startMs: number;
  endMs: number;
  offsetMs: number;
  playbackRate: number;
  pcm: Float32Array;
}

const AUDIO_PROCESSOR_BUFFER_SIZE = 4_096;
const FULL_TINY_WINDOW_MS = 10_000;
const FULL_BASE_WINDOW_MS = 14_000;
// Whisper 编码器始终按 30 秒满窗口计算；fast-decode 已有完整 PCM，base/small 用 12 秒首窗保证首字响应，
// 后续使用 26 秒稳态窗将编码/IPC 轮次几乎减半。tiny 的 max_new_tokens 受限，继续保持 10 秒窗口。
const FULL_FAST_BASE_FIRST_WINDOW_MS = 12_000;
const FULL_FAST_BASE_STEADY_WINDOW_MS = 26_000;
const PLAYBACK_FIRST_WINDOW_MS = 4_500;
const PLAYBACK_STEADY_WINDOW_MS = 8_000;
const PLAYBACK_MIN_RATE = 0.5;
const PLAYBACK_MAX_RATE = 2.5;
const FULL_WINDOW_OVERLAP_MS = 1_200;
const FULL_MIN_WINDOW_MS = 900;
const FULL_MAX_DURATION_MS = 20 * 60 * 1_000;
const FAST_AUDIO_BLOCK_SAMPLES = 30 * VIDEO_AI_SAMPLE_RATE;
const FULL_CAPTURE_FINALIZE_DELAY_MS = 420;
const FULL_FAST_DECODE_MAX_BYTES = 48 * 1024 * 1024;
const FULL_FAST_DECODE_FETCH_TIMEOUT_MS = 8_000;
const FULL_FAST_DECODE_TIMEOUT_MS = 8_000;
const FULL_FAST_DECODE_DURATION_TOLERANCE_MS = 750;
// X 的 MediaSource/blob URL 通常只能绑定可见播放器；完整模式不接管可见
// video，无法建立独立扫描源时由上层切换到实时模式。
const FULL_SCAN_VIDEO_LOAD_TIMEOUT_MS = 2_500;

const FULL_CANCELLED_ERROR = '本地视频 AI 字幕已取消';
const FULL_TOO_LONG_ERROR = '当前视频超过 20 分钟，完整本地识别会占用过多内存，请改用较短视频';
const PLAYBACK_RATE_UNSUPPORTED_ERROR = '实时本地字幕仅支持 0.5–2.5 倍速播放，请调整倍速后重试';

function isSupportedPlaybackRate(rate: number): boolean {
  return Number.isFinite(rate) && rate >= PLAYBACK_MIN_RATE && rate <= PLAYBACK_MAX_RATE;
}

function scalePlaybackSegments(
  segments: readonly VideoAiTranscriptionSegment[],
  rate: number,
): VideoAiTranscriptionSegment[] {
  if (rate === 1) return [...segments];
  return segments.map(segment => ({
    ...segment,
    startMs: Number.isFinite(segment.startMs) ? segment.startMs! * rate : segment.startMs,
    endMs: Number.isFinite(segment.endMs) ? segment.endMs! * rate : segment.endMs,
  }));
}

function toError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(typeof value === 'string' ? value : fallback);
}

function getAudioContextConstructor(): AudioContextConstructor | undefined {
  return window.AudioContext
    || (window as typeof window & { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext;
}

function createAudioContext(
  AudioContextClass: AudioContextConstructor,
  options?: AudioContextOptions,
): AudioContext {
  try {
    return new AudioContextClass(options);
  } catch {
    return new AudioContextClass();
  }
}

function splitAudioIntoBlocks(audio: Float32Array): Float32Array[] {
  if (audio.length <= FAST_AUDIO_BLOCK_SAMPLES) return [audio];
  const blocks: Float32Array[] = [];
  for (let offset = 0; offset < audio.length; offset += FAST_AUDIO_BLOCK_SAMPLES) {
    // 使用 slice 分配独立 ArrayBuffer，保证 trimAudioBlocksBefore splice 后能真实释放已消费内存。
    blocks.push(audio.slice(offset, Math.min(audio.length, offset + FAST_AUDIO_BLOCK_SAMPLES)));
  }
  return blocks;
}

function getWindowLengthMs(model: unknown): number {
  return normalizeVideoLocalTranscriptionModel(model) !== 'tiny'
    ? FULL_BASE_WINDOW_MS
    : FULL_TINY_WINDOW_MS;
}

function getFullCueEndMs(cue: VideoAiStabilizedCue): number {
  const spokenEndMs = typeof cue.spokenEndMs === 'number' && Number.isFinite(cue.spokenEndMs)
    ? cue.spokenEndMs
    : cue.startMs + cue.durationMs;
  return Math.max(cue.startMs, spokenEndMs);
}

function fullCueTextScore(cue: VideoAiStabilizedCue): number {
  const words = [...cue.text.matchAll(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)].length;
  const visibleUnits = cue.text.replace(/[\s\p{P}\p{S}]/gu, '').length;
  const hasSentenceStop = /[.!?。！？][”’"']?$/u.test(cue.text.trim());
  return words * 10 + visibleUnits + (hasSentenceStop ? 16 : 0) + (cue.partial ? 0 : 12);
}

/**
 * 完整识别可以在回放前看到所有重叠窗口。若两个 cue 在 spoken 时间上
 * 实际重叠且起点很近，较短的那条通常是 Whisper 的边界幻觉/半句候选；
 * 只保留信息量更高的 cue，避免“Back inside ... / Back in some parts ...”
 * 这类无法靠实时稳定器及时判断的片段进入最终时间轴。
 */
export function consolidateVideoAiFullCues(cues: VideoAiStabilizedCue[]): VideoAiStabilizedCue[] {
  const ordered = [...cues]
    .filter((cue) => cue.text.trim() && Number.isFinite(cue.startMs))
    .sort((left, right) => left.startMs - right.startMs);
  const result: VideoAiStabilizedCue[] = [];
  for (const cue of ordered) {
    const previous = result[result.length - 1];
    if (!previous) {
      result.push(cue);
      continue;
    }
    const previousEndMs = getFullCueEndMs(previous);
    const cueEndMs = getFullCueEndMs(cue);
    const overlapMs = Math.min(previousEndMs, cueEndMs) - Math.max(previous.startMs, cue.startMs);
    const startsNear = Math.abs(previous.startMs - cue.startMs) <= 900;
    // 四个条件为合取：先做数值判断，只有时间上重叠且起点接近时才分词并运行 LCS，结果不变。
    if (overlapMs >= 450 && startsNear
      && previous.text.trim().split(/\s+/u, 1)[0].toLocaleLowerCase() === cue.text.trim().split(/\s+/u, 1)[0].toLocaleLowerCase()
      && areVideoAiTranscriptCorrectionVariants(previous.text, cue.text)) {
      const winner = fullCueTextScore(cue) > fullCueTextScore(previous) ? cue : previous;
      result[result.length - 1] = {
        ...winner,
        startMs: Math.min(previous.startMs, cue.startMs),
        durationMs: Math.max(winner.durationMs, previousEndMs, cueEndMs) - Math.min(previous.startMs, cue.startMs),
        availableAtMs: 0,
        translationAvailableAtMs: 0,
        spokenEndMs: Math.max(previousEndMs, cueEndMs),
      } as VideoAiStabilizedCue;
      continue;
    }
    result.push(cue);
  }
  return result;
}

/**
 * X 视频的完整 AI 字幕控制器。
 *
 * 这个控制器和实时捕获器刻意分开：完整模式不允许音频在用户播放器时间轴上
 * “边走边等结果”，而是读取独立音频源、再串行识别和等待翻译。
 */
export class VideoAiFullCaptureController {
  private phase: VideoAiFullCapturePhase = 'idle';
  private requested = false;
  private session = 0;
  private audioContext: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | MediaElementAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | AudioWorkletNode | null = null;
  private silentSinkNode: GainNode | null = null;
  private stream: MediaStream | null = null;
  private captureSourceStream: MediaStream | null = null;
  private scanVideo: HTMLMediaElement | null = null;
  private trackEndCleanups: Array<() => void> = [];
  private videoEndedCleanup: (() => void) | null = null;
  private finalizeTimer: number | undefined;
  private readonly resampler = new VideoAiStreamingResampler();
  private audioBlocks: Float32Array[] = [];
  private audioBlocksStartSample = 0;
  private bufferedSamples = 0;
  private priorCapturedSamples = 0;
  private activePlaybackRate = 1;
  private flushedPlaybackWindows: Array<{window: FullAudioWindow; sequence: number}> = [];
  private audioHasSpeech = false;
  private captureStartOffsetMs = 0;
  private expectedDurationMs = 0;
  // 完整模式逐窗发布稳定 cue；识别可以和隐藏扫描并行。
  // 单个 producer 只保留一个活动窗和一个预备窗；其余音频仍由连续
  // blocks 持有，逐窗让出页面任务并复用同一个 Whisper Worker。
  private fullTranscriptionChain: Promise<void> | null = null;
  private readonly fullTranscriptionStabilizer = new VideoAiTranscriptStabilizer({mode: 'complete'});
  private readonly fullCuesById = new Map<string, VideoAiStabilizedCue>();
  private readonly fullProgressCueMerger = createIncrementalCueMerger<VideoAiStabilizedCue>({
    afterMerge: (merged) => merged.filter(cue => !cue.partial).map(cue => ({...cue})),
    consolidate: consolidateVideoAiFullCues,
  });
  private fullDirtyFromMs = Infinity;
  private fullStableCuesDirty = false;
  private fullTranscriptionError: Error | null = null;
  private fullCaptureFinished = false;
  private fullNextWindowStartMs = 0;
  private fullNextWindowOverlapMs = 0;
  private fullAttributedSpeechEndMs = 0;
  private fullWindowSequence = 0;
  private fullWindowCount = 0;
  private lastProgressNotifyAt = 0;
  private audioAbortController: AbortController | null = null;
  private pendingSeekMs: number | undefined;
  private progress: VideoAiFullCaptureProgress = {
    phase: 'idle',
    progress: 0,
    capturedMs: 0,
    durationMs: 0,
    transcribedMs: 0,
    windowIndex: 0,
    windowCount: 0,
  };
  private error = '';

  constructor(private readonly options: VideoAiFullCaptureOptions) {}

  seekToMs(positionMs: number): void {
    this.pendingSeekMs = Number.isFinite(positionMs) && positionMs >= 0 ? positionMs : undefined;
  }

  private consumeInitialSeekMs(video: HTMLMediaElement): number | undefined {
    const candidate = this.pendingSeekMs ?? this.options.seekToMs?.(video);
    this.pendingSeekMs = undefined;
    return typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0 ? candidate : undefined;
  }

  getPhase(): VideoAiFullCapturePhase {
    return this.phase;
  }

  getError(): string {
    return this.error;
  }

  getProgress(): VideoAiFullCaptureProgress {
    return { ...this.progress };
  }

  getSessionId(): number {
    return this.session;
  }

  isRequested(): boolean {
    return this.requested;
  }

  isActive(): boolean {
    return this.requested;
  }

  private isCurrentSession(session: number): boolean {
    return this.requested && session === this.session;
  }

  start(): boolean {
    if (this.isActive()) return true;
    if (!this.options.isSupported()) {
      this.failBeforeStart(new Error('当前浏览器无法完整采集媒体音频，请使用桌面版 Edge 或 Chrome'));
      return false;
    }

    const video = this.options.getVideo() as CaptureStreamVideo | null;
    const captureStream = video?.captureStream;
    const legacyCaptureStream = video?.mozCaptureStream;
    const AudioContextClass = getAudioContextConstructor();
    const playback = Boolean(video && this.options.capturePlayback?.(video));
    const streamingEnabled = Boolean(this.options.streamDirectAsr || this.options.streamAudio || this.options.streaming);
    const suppliedStream = video?.srcObject as MediaStream | null;
    const hasSuppliedAudio = typeof suppliedStream?.getAudioTracks === 'function';
    if (!video || (!captureStream && !legacyCaptureStream && !this.options.getAudio && !this.options.streamAudio && !this.options.streamDirectAsr && !hasSuppliedAudio)
      || ((playback || (!this.options.getAudio && !this.options.streamAudio && !this.options.streamDirectAsr)) && !AudioContextClass)) {
      this.failBeforeStart(new Error('当前浏览器无法完整采集媒体音频，请使用桌面版 Edge 或 Chrome'));
      return false;
    }

    if (playback && !isSupportedPlaybackRate(video.playbackRate)) {
      this.failBeforeStart(new Error(PLAYBACK_RATE_UNSUPPORTED_ERROR)); return false;
    }
    if (!playback && !streamingEnabled && Number.isFinite(video.duration) && video.duration * 1_000 > FULL_MAX_DURATION_MS) {
      this.failBeforeStart(new Error(FULL_TOO_LONG_ERROR));
      return false;
    }

    this.session += 1;
    const session = this.session;
    this.requested = true;
    this.error = '';
    this.phase = 'capturing';
    const audioAbortController = new AbortController();
    this.audioAbortController = audioAbortController;
    this.resetAudio();
    if (playback) this.activePlaybackRate = video.playbackRate;
    this.expectedDurationMs = !playback && Number.isFinite(video.duration) && video.duration > 0
      ? (streamingEnabled ? video.duration * 1_000 : Math.min(FULL_MAX_DURATION_MS, video.duration * 1_000))
      : 0;
    this.setProgress({
      phase: 'capturing',
      captureMode: playback ? 'playback' : 'realtime-scan',
      progress: 0,
      capturedMs: 0,
      durationMs: this.expectedDurationMs,
      transcribedMs: 0,
      windowIndex: 0,
      windowCount: 0,
    });

    const isMozCaptureStream = !captureStream && Boolean(legacyCaptureStream);
    void this.startAudioGraph(video, captureStream || legacyCaptureStream, isMozCaptureStream, AudioContextClass, session, audioAbortController.signal)
      .catch((error) => {
        if (session === this.session) this.fail(toError(error, '本地视频完整 AI 字幕启动失败'));
      });
    return true;
  }

  /** 复用完整识别结果，只重建当前翻译会话，不启动音频读取或模型预热。 */
  restore(cues: readonly VideoSubtitleCue[]): boolean {
    if (this.isActive()) return true;
    const normalized = normalizeVideoAiSubtitleTimeline([...cues]);
    if (!this.options.isSupported() || normalized.length === 0) return false;
    const session = ++this.session;
    this.requested = true;
    this.error = '';
    this.phase = 'translating';
    const complete = normalized.map(cue => ({
      ...cue, availableAtMs: 0, spokenEndMs: cue.startMs + cue.durationMs,
    }));
    const durationMs = Math.max(...complete.map(cue => cue.spokenEndMs));
    this.setProgress({phase: 'translating', captureMode: undefined, progress: .85,
      capturedMs: durationMs, durationMs, transcribedMs: durationMs, windowIndex: 0, windowCount: complete.length});
    void this.options.onTranscriptionComplete(complete, session).then(() => {
      if (!this.isCurrentSession(session)) return;
      this.phase = 'ready';
      this.setProgress({phase: 'ready', progress: 1, windowIndex: complete.length});
    }).catch(error => {
      if (this.isCurrentSession(session)) this.fail(toError(error, '缓存字幕翻译失败，请重试'));
    });
    return true;
  }

  cancel(): void {
    if (!this.requested && this.phase === 'idle') return;
    const session = this.session;
    this.session += 1;
    this.requested = false;
    this.audioAbortController?.abort();
    this.audioAbortController = null;
    this.options.onInvalidate?.('cancel', session);
    this.clearFinalizeTimer();
    this.stopAudioGraph();
    this.resetAudio();
    this.phase = 'idle';
    this.error = '';
    this.setProgress({
      phase: 'idle',
      progress: 0,
      capturedMs: 0,
      durationMs: 0,
      transcribedMs: 0,
      windowIndex: 0,
      windowCount: 0,
    });
  }

  destroy(): void {
    if (!this.requested && this.phase === 'idle') {
      this.stopAudioGraph();
      return;
    }
    const session = this.session;
    this.session += 1;
    this.requested = false;
    this.audioAbortController?.abort();
    this.audioAbortController = null;
    this.options.onInvalidate?.('destroy', session);
    this.clearFinalizeTimer();
    this.stopAudioGraph();
    this.resetAudio();
    this.phase = 'idle';
    this.setProgress({
      phase: 'idle',
      progress: 0,
      capturedMs: 0,
      durationMs: 0,
      transcribedMs: 0,
      windowIndex: 0,
      windowCount: 0,
    });
  }

  private async startAudioGraph(
    video: CaptureStreamVideo,
    captureStreamFactory: (() => MediaStream) | undefined,
    isMozCaptureStream: boolean,
    AudioContextClass: AudioContextConstructor | undefined,
    session: number,
    signal: AbortSignal,
  ): Promise<void> {
    let createdStream: MediaStream | null = null;
    let createdSourceStream: MediaStream | null = null;
    let createdContext: AudioContext | null = null;
    let scanVideo: HTMLMediaElement | null = null;
    try {
      if (!this.isCurrentSession(session)) return;
      // 模型预热与媒体解码/扫描并行。对于可直接读取的 data/blob 媒体，
      // 后面的 fast path 会跳过 1x 播放；对 X MediaSource 仍自动回退到
      // captureStream，不改变它原本的时间轴和兼容性。
      this.options.onSessionStart?.(session);
      if (!this.isCurrentSession(session) || signal.aborted) return;
      let playback = this.progress.captureMode === 'playback';
      const initialSeekMs = !playback && (this.options.streamDirectAsr || this.options.streamAudio)
        ? this.consumeInitialSeekMs(video)
        : undefined;
      if (!playback && this.options.streamDirectAsr) {
        const directHandled = await this.runDirectAsrStream(video, session, signal, initialSeekMs);
        if (directHandled || !this.isCurrentSession(session)) return;
      }
      if (!playback && this.options.streamAudio) {
        const streamed = await this.runStreamingAudio(video, session, signal, initialSeekMs);
        if (streamed || !this.isCurrentSession(session)) return;
        if (Number.isFinite(video.duration) && video.duration * 1_000 > FULL_MAX_DURATION_MS) {
          throw new Error(FULL_TOO_LONG_ERROR);
        }
      } else if (!playback && (this.options.streaming || this.options.streamDirectAsr) && Number.isFinite(video.duration) && video.duration * 1_000 > FULL_MAX_DURATION_MS) {
        throw new Error(FULL_TOO_LONG_ERROR);
      }
      const customAudio = !playback && this.options.getAudio
        ? await this.options.getAudio(video, signal)
        : null;
      if (signal.aborted || !this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
      if (customAudio && customAudio.length > FULL_MAX_DURATION_MS * VIDEO_AI_SAMPLE_RATE / 1_000) throw new Error(FULL_TOO_LONG_ERROR);
      const fastAudio = (customAudio && customAudio.length > 0)
        ? customAudio
        : playback ? null : await this.tryFastDecodeAudio(video, session, signal);
      if (!this.isCurrentSession(session)) return;
      if (fastAudio) {
        this.audioBlocks = splitAudioIntoBlocks(fastAudio);
        this.audioBlocksStartSample = 0;
        this.bufferedSamples = fastAudio.length;
        this.captureStartOffsetMs = 0;
        this.audioHasSpeech = measureVideoAiSpeechActivity(fastAudio).active;
        this.expectedDurationMs = this.expectedDurationMs || fastAudio.length * 1_000 / VIDEO_AI_SAMPLE_RATE;
        this.setProgress({
          phase: 'capturing',
          captureMode: 'fast-decode',
          progress: 0.45,
          capturedMs: fastAudio.length * 1_000 / VIDEO_AI_SAMPLE_RATE,
          durationMs: this.expectedDurationMs,
          transcribedMs: 0,
          windowIndex: 0,
          windowCount: 0,
        });
        await this.finishCapture(session);
        return;
      }

      if (!playback && AudioContextClass && captureStreamFactory && this.options.fallbackToPlayback?.(video)) {
        if (!isSupportedPlaybackRate(video.playbackRate)) throw new Error(PLAYBACK_RATE_UNSUPPORTED_ERROR);
        playback = true;
        this.activePlaybackRate = video.playbackRate;
        this.expectedDurationMs = 0;
        this.setProgress({captureMode: 'playback', durationMs: 0});
      }

      // 完整模式使用独立扫描副本；失败向用户显示重试入口，不能接管可见 video。
      const audioVideo = playback ? video : this.options.getIsolatedVideo
        ? await this.options.getIsolatedVideo(video, session) || await this.createScanVideo(video, session, signal)
        : await this.createScanVideo(video, session, signal);
      scanVideo = playback ? null : audioVideo;
      if (!this.isCurrentSession(session) || signal.aborted) throw new Error(FULL_CANCELLED_ERROR);
      this.scanVideo = playback ? null : audioVideo;

      let context: AudioContext;
      let source: MediaStreamAudioSourceNode | MediaElementAudioSourceNode;
      let audioTracks: MediaStreamTrack[] = [];
      let sourceStream: MediaStream | null = null;
      let audioStream: MediaStream | null = null;
      let usedMozCaptureStream = false;
      if (playback) {
        const provided = video.srcObject as MediaStream | null;
        // srcObject 的捕获 API 可能返回原轨；优先克隆，停止自有采集时不结束网页音轨。
        audioTracks = typeof provided?.getAudioTracks === 'function' ? provided.getAudioTracks().map(track => track.clone()) : [];
        if (!audioTracks.length) {
          sourceStream = captureStreamFactory?.call(video) || null;
          createdSourceStream = sourceStream;
          audioTracks = sourceStream?.getAudioTracks() || [];
          usedMozCaptureStream = isMozCaptureStream && audioTracks.length > 0;
        }
        if (!audioTracks.length) throw new Error('当前媒体没有可读取的音轨，请先播放后重试；受保护媒体无法生成本地字幕');
        audioStream = new MediaStream(audioTracks); createdStream = audioStream;
        // Firefox mozCaptureStream 需直通到扬声器；保持设备默认采样率避免外放降质，由重采样器下采样到 16 kHz。
        context = createAudioContext(
          AudioContextClass!,
          usedMozCaptureStream ? {latencyHint: 'playback'} : {sampleRate: VIDEO_AI_SAMPLE_RATE, latencyHint: 'playback'},
        );
        createdContext = context;
        source = context.createMediaStreamSource(audioStream);
      } else {
        context = createAudioContext(AudioContextClass!, {
          sampleRate: VIDEO_AI_SAMPLE_RATE,
          latencyHint: 'playback',
        });
        createdContext = context;
        try {
          // MediaElementAudioSourceNode 会接管该 video 的默认音频输出；这里只
          // 把它接到 0 增益 sink，因此扫描期间不会把原声播放给用户。
          source = context.createMediaElementSource(audioVideo);
          audioVideo.muted = false;
          audioVideo.volume = 1;
        } catch {
          // 某些 X 跨域包装播放器禁止 MediaElementAudioSourceNode，退回
          // captureStream；这是兼容路径，若页面把 volume 传播为静音，后续
          // 的能量检查会给出明确提示而不是产出空字幕。
          if (!captureStreamFactory) throw new Error('当前视频没有可用的独立音频源');
          sourceStream = captureStreamFactory.call(audioVideo);
          // 即使兼容路径的 captureStream 不受 volume 影响，也不要让隐藏扫描
          // 副本把原声直接送到用户扬声器；PCM 能量检查会决定该路径是否可用。
          audioVideo.volume = 0;
          createdSourceStream = sourceStream;
          audioTracks = sourceStream.getAudioTracks();
          const providedStream = video.srcObject as (MediaStream & {
            getAudioTracks?: () => MediaStreamTrack[];
          }) | null;
          if (audioTracks.length === 0 && providedStream && typeof providedStream.getAudioTracks === 'function') {
            audioTracks = providedStream.getAudioTracks().map((track) => track.clone());
          }
          if (audioTracks.length === 0) throw new Error('当前媒体没有可捕获的音轨');
          audioStream = new MediaStream(audioTracks);
          createdStream = audioStream;
          source = context.createMediaStreamSource(audioStream);
        }
      }
      let processor: ScriptProcessorNode | AudioWorkletNode | undefined;
      if (this.options.pcmWorkletUrl && context.audioWorklet && typeof AudioWorkletNode === 'function') {
        try {
          await context.audioWorklet.addModule(this.options.pcmWorkletUrl);
          if (signal.aborted || !this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
          processor = new AudioWorkletNode(context, 'fluent-read-video-pcm', {numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1]});
        } catch (error) {
          if (signal.aborted || !this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
          if (typeof context.createScriptProcessor !== 'function') throw error;
        }
      }
      if (!processor) {
        if (typeof context.createScriptProcessor !== 'function') {
          throw new Error('播放采集需要 HTTPS 或本地页面及支持 AudioWorklet 的浏览器');
        }
        processor = context.createScriptProcessor(AUDIO_PROCESSOR_BUFFER_SIZE, 1, 1);
      }
      const silentSink = context.createGain();
      silentSink.gain.value = 0;
      source.connect(processor);
      // Firefox mozCaptureStream 会断开媒体默认扬声器输出；在 playback 模式下
      // 并行直通到 destination，避免用户播放视频被静音。
      if (usedMozCaptureStream) source.connect(context.destination);
      processor.connect(silentSink);
      silentSink.connect(context.destination);

      const epoch = session;
      this.stream = audioStream;
      this.captureSourceStream = sourceStream;
      this.audioContext = context;
      this.sourceNode = source;
      this.processorNode = processor;
      this.silentSinkNode = silentSink;
      createdStream = null;
      createdSourceStream = null;
      createdContext = null;

      const receiveAudio = (channels: Float32Array[], sampleRate: number) => {
        if (!this.isCurrentSession(epoch) || this.phase !== 'capturing' || playback && (video.paused || video.seeking)) return;
        const pcm = this.resampler.process(channels, sampleRate, VIDEO_AI_SAMPLE_RATE);
        if (pcm.length === 0) return;
        if (this.bufferedSamples === 0 && this.audioBlocksStartSample === 0) {
          const currentTimeMs = Number.isFinite(audioVideo.currentTime) ? Math.max(0, audioVideo.currentTime * 1_000) : 0;
          const blockDurationMs = pcm.length * 1_000 / VIDEO_AI_SAMPLE_RATE;
          this.captureStartOffsetMs = Math.max(0, currentTimeMs - blockDurationMs * this.activePlaybackRate);
        }
        // resampler.process 已经返回了独立的 Float32Array；这里直接保留，
        // 避免每个采集回调再复制一遍 PCM。
        this.audioBlocks.push(pcm);
        this.bufferedSamples += pcm.length;
        if (!this.audioHasSpeech && measureVideoAiSpeechActivity(pcm).active) {
          this.audioHasSpeech = true;
        }
        const capturedSamples = this.audioBlocksStartSample + this.bufferedSamples;
        const capturedMs = this.captureStartOffsetMs + capturedSamples * 1_000 / VIDEO_AI_SAMPLE_RATE * this.activePlaybackRate;
        if (playback && this.bufferedSamples > 60 * VIDEO_AI_SAMPLE_RATE) {
          this.fail(new Error('本地识别速度跟不上播放，已停止以保护浏览器性能，请暂停后重试')); return;
        }
        if (!playback && capturedMs > FULL_MAX_DURATION_MS + 1_000) {
          this.fail(new Error('本地视频音频缓冲超过安全上限，已停止以保护浏览器性能'));
          return;
        }
        this.setProgress({
          phase: 'capturing',
          progress: this.expectedDurationMs > 0
            ? Math.min(0.45, capturedMs / this.expectedDurationMs * 0.45)
            : 0,
          capturedMs,
          durationMs: this.expectedDurationMs || capturedMs,
        });
        this.queueAvailableFullTranscriptionWindows(epoch);
      };

      if ('port' in processor) {
        processor.port.onmessage = event => {
          if (event.data?.pcm) receiveAudio([event.data.pcm], event.data.sampleRate);
        };
        processor.onprocessorerror = () => {if (this.isCurrentSession(epoch)) this.fail(new Error('当前浏览器无法完整采集媒体音频，请使用桌面版 Edge 或 Chrome'));};
      } else {
        processor.onaudioprocess = event => receiveAudio(Array.from({length: event.inputBuffer.numberOfChannels},
          (_, channel) => event.inputBuffer.getChannelData(channel).slice()), event.inputBuffer.sampleRate);
      }

      const handleTrackEnded = () => {
        if (this.isCurrentSession(epoch) && this.phase === 'capturing' && !audioVideo.ended) {
          if (playback) void this.finishCapture(epoch);
          else this.fail(new Error('X 视频音轨在完整采集前结束，请重新请求 AI 字幕'));
        }
      };
      this.trackEndCleanups = audioTracks.map((track) => {
        track.addEventListener('ended', handleTrackEnded);
        return () => track.removeEventListener('ended', handleTrackEnded);
      });

      const handleVideoEnded = () => {
        if (!this.isCurrentSession(epoch) || this.phase !== 'capturing') return;
        this.clearFinalizeTimer();
        this.finalizeTimer = window.setTimeout(() => {
          if (this.isCurrentSession(epoch) && this.phase === 'capturing') {
            void this.finishCapture(epoch);
          }
        }, FULL_CAPTURE_FINALIZE_DELAY_MS);
      };
      audioVideo.addEventListener('ended', handleVideoEnded);
      const onSeeking = () => {
        this.flushAndReanchorPlaybackSegment(epoch, video, this.activePlaybackRate);
      };
      const onRateChange = () => {
        if (!this.isCurrentSession(epoch) || this.phase !== 'capturing') return;
        const nextRate = video.playbackRate;
        if (Math.abs(nextRate - this.activePlaybackRate) <= 1e-3) return;
        if (!isSupportedPlaybackRate(nextRate)) {
          this.fail(new Error(PLAYBACK_RATE_UNSUPPORTED_ERROR));
          return;
        }
        this.flushAndReanchorPlaybackSegment(epoch, video, nextRate);
      };
      if (playback) {video.addEventListener('seeking', onSeeking); video.addEventListener('ratechange', onRateChange);}
      this.videoEndedCleanup = () => {
        audioVideo.removeEventListener('ended', handleVideoEnded);
        if (playback) {video.removeEventListener('seeking', onSeeking); video.removeEventListener('ratechange', onRateChange);}
      };

      await context.resume();
      if (!this.isCurrentSession(epoch)) throw new Error(FULL_CANCELLED_ERROR);
      // 完整扫描的 audio source 已经接到 0 增益 sink；视频本身先前已经在
      // 播放时，桌面浏览器通常会直接允许该播放请求。
      if (!playback) await audioVideo.play();
    } catch (error) {
      createdStream?.getTracks().forEach((track) => track.stop());
      createdSourceStream?.getTracks().forEach((track) => track.stop());
      if (createdContext && createdContext.state !== 'closed') {
        void createdContext.close().catch(() => undefined);
      }
      const scanVideoWasReusedByNewerSession = scanVideo
        && this.scanVideo === scanVideo
        && session !== this.session;
      if (scanVideo && !scanVideoWasReusedByNewerSession) {
        try { scanVideo.pause(); } catch { /* 副本可能尚未完成加载。 */ }
        try { scanVideo.srcObject = null; } catch { /* 只读包装播放器忽略。 */ }
        scanVideo.remove();
      }
      if (this.scanVideo === scanVideo && session === this.session) this.scanVideo = null;
      throw error;
    }
  }

  private async tryFastDecodeAudio(
    video: HTMLMediaElement,
    session: number,
    signal?: AbortSignal,
  ): Promise<Float32Array | null> {
    const source = video.currentSrc || video.src || '';
    if (!source || !/^(?:blob:|data:|https?:)/i.test(source)) return null;
    if (source.startsWith('data:') && source.length > FULL_FAST_DECODE_MAX_BYTES * 1.5) return null;

    const AudioContextClass = getAudioContextConstructor();
    if (!AudioContextClass) return null;

    const fetchController = new AbortController();
    const abortFetch = () => fetchController.abort();
    signal?.addEventListener('abort', abortFetch, { once: true });
    let fetchTimeout: number | undefined;
    let decodeContext: AudioContext | null = null;
    let timeout: number | undefined;
    let abortDecode: (() => void) | undefined;
    try {
      fetchTimeout = window.setTimeout(
        () => fetchController.abort(),
        FULL_FAST_DECODE_FETCH_TIMEOUT_MS,
      );
      const response = await fetch(source, {
        // X 媒体 CDN 使用匿名 CORS；跨域强带凭证会让可解码的 MP4 被浏览器拒绝。
        credentials: 'same-origin',
        signal: fetchController.signal,
      });
      const encoded = await readBoundedMediaResponse(response, FULL_FAST_DECODE_MAX_BYTES, fetchController.signal);
      if (encoded.byteLength === 0) return null;
      if (!this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);

      const interrupted = new Promise<never>((_, reject) => {
        abortDecode = () => reject(new Error(FULL_CANCELLED_ERROR));
        signal?.addEventListener('abort', abortDecode, {once: true});
        timeout = window.setTimeout(
          () => reject(new Error('本地视频音频快速解码超时')),
          FULL_FAST_DECODE_TIMEOUT_MS,
        );
      });
      // 原生解码按 context 的采样率重采样，避免先以设备采样率解码再线性降采样；
      // 浏览器不支持 16 kHz 时自动回退默认采样率并由下方重采样统一转换。
      decodeContext = createAudioContext(AudioContextClass, {sampleRate: VIDEO_AI_SAMPLE_RATE});
      const decoded = await Promise.race([
        decodeContext.decodeAudioData(encoded.buffer),
        interrupted,
      ]);
      // decode 与取消可在同一 turn 竞争；成功分支已赢得 race 也不代表会话仍有效。
      if (!this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
      const channels = Array.from(
        { length: decoded.numberOfChannels },
        (_, channel) => decoded.getChannelData(channel),
      );
      // 元数据可能缺失或过时；先核对实际 PCM 时长，再分配下采样副本。
      if (channels.some(channel => channel.length * 1_000 / decoded.sampleRate > FULL_MAX_DURATION_MS)) throw new Error(FULL_TOO_LONG_ERROR);
      const audio = resampleToWhisperAudio(channels, decoded.sampleRate, VIDEO_AI_SAMPLE_RATE);
      if (audio.length === 0) return null;
      const decodedAudioDurationMs = audio.length * 1_000 / VIDEO_AI_SAMPLE_RATE;
      const videoDurationMs = Number.isFinite(video.duration) && video.duration > 0
        ? video.duration * 1_000
        : 0;
      // decodeAudioData 不暴露容器编辑列表或 A/V 起始偏移；明显的时长差异
      // 说明这个媒体不能安全地从 0ms 建立字幕时间轴，退回以播放器时钟为准。
      if (videoDurationMs > 0
        && Math.abs(decodedAudioDurationMs - videoDurationMs) > FULL_FAST_DECODE_DURATION_TOLERANCE_MS) {
        return null;
      }
      return audio;
    } catch (error) {
      if (error instanceof Error && (error.message === FULL_CANCELLED_ERROR || error.message === FULL_TOO_LONG_ERROR)) throw error;
    } finally {
      abortFetch();
      window.clearTimeout(fetchTimeout);
      signal?.removeEventListener('abort', abortFetch);
      if (abortDecode) signal?.removeEventListener('abort', abortDecode);
      if (timeout !== undefined) window.clearTimeout(timeout);
      if (decodeContext && decodeContext.state !== 'closed') {
        // 关闭握手可能迟到，不能延长解码预算或阻塞成功结果与扫描回退。
        void decodeContext.close().catch(() => undefined);
      }
    }
    return null;
  }

  private async createScanVideo(sourceVideo: HTMLMediaElement, session: number, signal: AbortSignal): Promise<HTMLMediaElement> {
    if (signal.aborted) throw new Error(FULL_CANCELLED_ERROR);
    const scanVideo = document.createElement('video');
    try {
      scanVideo.preload = 'auto';
      scanVideo.playsInline = true;
      scanVideo.controls = false;
      scanVideo.loop = false;
      scanVideo.muted = false;
      scanVideo.volume = 1;
      scanVideo.playbackRate = 1;
      scanVideo.className = 'fluent-read-video-ui';
      scanVideo.setAttribute('aria-hidden', 'true');
      scanVideo.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;opacity:0;pointer-events:none;';
      if (sourceVideo.crossOrigin) scanVideo.crossOrigin = sourceVideo.crossOrigin;
      if (sourceVideo.srcObject) {
        scanVideo.srcObject = sourceVideo.srcObject;
      } else {
        const source = sourceVideo.currentSrc || sourceVideo.src;
        if (!source) throw new Error('当前媒体没有可复制的音频源');
        scanVideo.src = source;
      }
      document.documentElement.appendChild(scanVideo);
      scanVideo.load();
      if (signal.aborted) throw new Error(FULL_CANCELLED_ERROR);
      if (scanVideo.readyState < 1) {
        await new Promise<void>((resolve, reject) => {
          let timeout: number | undefined;
          const cleanup = () => {
            scanVideo.removeEventListener('loadedmetadata', onReady);
            scanVideo.removeEventListener('canplay', onReady);
            scanVideo.removeEventListener('error', onError);
            signal.removeEventListener('abort', onAbort);
            window.clearTimeout(timeout);
          };
          const onReady = () => { cleanup(); resolve(); };
          const onError = () => { cleanup(); reject(new Error('扫描副本无法加载 X 视频音频')); };
          const onAbort = () => { cleanup(); reject(new Error(FULL_CANCELLED_ERROR)); };
          scanVideo.addEventListener('loadedmetadata', onReady, { once: true });
          scanVideo.addEventListener('canplay', onReady, { once: true });
          scanVideo.addEventListener('error', onError, { once: true });
          signal.addEventListener('abort', onAbort, {once: true});
          timeout = window.setTimeout(() => {
            cleanup();
            reject(new Error('扫描副本加载 X 视频音频超时'));
          }, FULL_SCAN_VIDEO_LOAD_TIMEOUT_MS);
        });
      }
      if (!this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
      try { scanVideo.currentTime = 0; } catch { /* 资源已从 0 秒开始时可忽略。 */ }
      return scanVideo;
    } catch (error) {
      // 失败的 MediaSource/blob 隐藏副本不会进入 this.scanVideo（只有成功
      // 返回后才登记），所以必须在这里立即解绑并移除，避免每次点击泄漏
      // 一个 video 元素和一份媒体缓冲。
      try { scanVideo.pause(); } catch { /* 副本可能尚未加载。 */ }
      try { scanVideo.srcObject = null; } catch { /* 只读包装播放器忽略。 */ }
      scanVideo.remove();
      throw error;
    }
  }

  finishPlaybackCapture(): boolean {
    if (this.progress.captureMode !== 'playback' || this.phase !== 'capturing') return false;
    void this.finishCapture(this.session); return true;
  }

  private async flushWorklet(): Promise<void> {
    const node = this.processorNode as AudioWorkletNode;
    await new Promise<void>((resolve) => {
      const previous = node.port.onmessage;
      const done = () => {
        window.clearTimeout(timer);
        if (this.processorNode === node) node.port.onmessage = previous;
        resolve();
      };
      const timer = window.setTimeout(done, 40);
      node.port.onmessage = (event) => {
        const data = event?.data as {type?: unknown} | null | undefined;
        if (data?.type === 'flushed') {
          done();
          return;
        }
        try {
          previous?.call(node.port, event);
        } catch {
          done();
        }
      };
      try { node.port.postMessage({type: 'flush'}); } catch { done(); }
    });
  }

  private async runDirectAsrStream(
    video: HTMLMediaElement,
    session: number,
    signal: AbortSignal,
    seekToMs: number | undefined,
  ): Promise<boolean> {
    let hasDelta = false;
    let hasSpeech = false;
    let lastTranscribedMs = seekToMs ?? 0;
    const outcome = await this.options.streamDirectAsr!(video, signal, {
      sessionId: session,
      ...(seekToMs !== undefined ? {seekToMs} : {}),
      onCueDelta: (delta) => {
        if (signal.aborted || !this.isCurrentSession(session)) return;
        hasDelta = true;
        this.fullWindowCount = Math.max(this.fullWindowCount, delta.sequence + 1);
        const segments = delta.cues.map((cue) => ({
          startMs: Math.max(0, cue.startMs - delta.windowStartMs),
          endMs: Math.max(0, cue.endMs - delta.windowStartMs),
          text: cue.text,
        }));
        const text = segments.map((segment) => segment.text.trim()).filter(Boolean).join(' ');
        if (text) hasSpeech = true;
        const durationMs = Math.max(0, delta.windowEndMs - delta.windowStartMs);
        const cues = this.fullTranscriptionStabilizer.ingest({
          startMs: delta.windowStartMs,
          durationMs,
          availableAtMs: 0,
          text,
          segments,
        });
        this.absorbCues(cues);
        this.emitProgressCuesIfDirty(session);
        lastTranscribedMs = Math.max(lastTranscribedMs, delta.windowEndMs);
        this.phase = 'transcribing';
        const progress = 0.45 + Math.min(0.4, lastTranscribedMs / Math.max(1, this.expectedDurationMs || lastTranscribedMs) * 0.4);
        this.setProgress({
          phase: 'transcribing',
          captureMode: 'fast-decode',
          progress,
          capturedMs: lastTranscribedMs,
          durationMs: this.expectedDurationMs || lastTranscribedMs,
          transcribedMs: lastTranscribedMs,
          windowIndex: delta.sequence + 1,
          windowCount: this.fullWindowCount,
        });
      },
    });
    if (signal.aborted || !this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
    if (!outcome?.handled) {
      this.resetFullTranscriptionState();
      this.phase = 'capturing';
      return false;
    }
    if (outcome.subtitles && outcome.subtitles.length > 0) {
      const embeddedCues: VideoAiStabilizedCue[] = outcome.subtitles.map((cue, index) => ({
        cueId: `embedded:${index}:${cue.startMs}`,
        startMs: cue.startMs,
        durationMs: Math.max(100, cue.endMs - cue.startMs),
        text: cue.text,
        partial: false,
        availableAtMs: 0,
        spokenEndMs: Math.max(cue.startMs + 100, cue.endMs),
      }));
      this.absorbCues(embeddedCues);
      this.fullWindowCount = Math.max(1, embeddedCues.length);
      const lastCue = embeddedCues[embeddedCues.length - 1]!;
      this.phase = 'transcribing';
      await this.finalizeTranscribedCues(session, outcome.durationMs ?? lastCue.spokenEndMs);
      return true;
    }
    if (!hasDelta || !hasSpeech) {
      this.fail(new Error('没有捕获到可识别的视频音频，请确认视频有声音后重试'));
      return true;
    }
    this.phase = 'transcribing';
    await this.finalizeTranscribedCues(session, outcome.durationMs ?? lastTranscribedMs);
    return true;
  }

  private async runStreamingAudio(
    video: HTMLMediaElement,
    session: number,
    signal: AbortSignal,
    seekToMs: number | undefined,
  ): Promise<boolean> {
    let hasWindow = false;
    let hasSpeech = false;
    let lastTranscribedMs = seekToMs ?? 0;
    const outcome = await this.options.streamAudio!(video, signal, {
      ...(seekToMs !== undefined ? {seekToMs} : {}),
      onWindow: async (window) => {
        if (signal.aborted || !this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
        hasWindow = true;
        this.fullWindowCount = Math.max(this.fullWindowCount, window.sequence + 1);
        const audioDurationMs = window.pcm.length * 1_000 / VIDEO_AI_SAMPLE_RATE;
        const activity = measureVideoAiSpeechActivity(window.pcm);
        if (activity.active) hasSpeech = true;
        const chunk: VideoAiAudioChunk = {
          pcm: window.pcm,
          startMs: window.startMs,
          durationMs: window.endMs - window.startMs,
          audioDurationMs,
          playbackRate: 1,
          sequence: window.sequence + 1,
          sessionId: session,
        };
        let result: VideoAiTranscriptionResult = {text: '', segments: []};
        if (!isVideoAiAmbientSilence(activity)) {
          result = await this.options.transcribe(chunk);
          if (result.skipped) throw new Error('本地视频 AI 完整识别请求被跳过，请重试');
        }
        if (signal.aborted || !this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
        const segments = alignVideoAiSegmentsToSpeech(
          window.pcm,
          result.segments?.length ? result.segments : [{startMs: 0, endMs: audioDurationMs, text: result.text}],
          this.fullAttributedSpeechEndMs - window.startMs,
        );
        this.fullAttributedSpeechEndMs = window.startMs + Math.max(0, ...segments.map(segment => segment.endMs!));
        const cues = this.fullTranscriptionStabilizer.ingest({
          startMs: chunk.startMs,
          durationMs: chunk.durationMs,
          availableAtMs: 0,
          text: result.text,
          segments,
        });
        this.absorbCues(cues);
        this.emitProgressCuesIfDirty(session);
        lastTranscribedMs = Math.max(lastTranscribedMs, window.endMs);
        this.phase = 'transcribing';
        const progress = 0.45 + Math.min(0.4, lastTranscribedMs / Math.max(1, this.expectedDurationMs || lastTranscribedMs) * 0.4);
        this.setProgress({
          phase: 'transcribing',
          captureMode: 'fast-decode',
          progress,
          capturedMs: lastTranscribedMs,
          durationMs: this.expectedDurationMs || lastTranscribedMs,
          transcribedMs: lastTranscribedMs,
          windowIndex: window.sequence + 1,
          windowCount: this.fullWindowCount,
        });
      },
    });
    if (signal.aborted || !this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
    if (!outcome?.handled) {
      this.resetFullTranscriptionState();
      this.phase = 'capturing';
      return false;
    }
    if (!hasWindow || !hasSpeech) {
      this.fail(new Error('没有捕获到可识别的视频音频，请确认视频有声音后重试'));
      return true;
    }
    this.phase = 'transcribing';
    await this.finalizeTranscribedCues(session, lastTranscribedMs);
    return true;
  }

  private async finalizeTranscribedCues(session: number, capturedDurationMs: number): Promise<void> {
    const flushed = this.fullTranscriptionStabilizer.flush(0, true);
    this.absorbCues(flushed);
    const cues = normalizeVideoAiSubtitleTimeline(consolidateVideoAiFullCues(mergeVideoAiSubtitleCues([
      ...this.fullCuesById.values(),
    ]).map((cue) => ({
      ...cue,
      // 完整采集已结束：流式短句标记不再代表未完成的识别会话。
      partial: false,
      availableAtMs: 0,
      translationAvailableAtMs: 0,
    })) as unknown as VideoAiStabilizedCue[])) as unknown as VideoAiStabilizedCue[];
    if (cues.length === 0) throw new Error(normalizeVideoLocalTranscriptionModel(this.options.getModel()) !== 'tiny'
      ? '本地 AI 没有识别出可读字幕，请确认视频有清晰人声并检查视频原语言后重试'
      : '本地 AI 没有识别出可读字幕，请换用 Base 模型重试');
    this.phase = 'translating';
    this.setProgress({
      phase: 'translating',
      progress: 0.85,
      windowIndex: this.fullWindowCount,
      windowCount: this.fullWindowCount,
      transcribedMs: capturedDurationMs,
    });
    if (!this.isCurrentSession(session) || this.phase !== 'translating') return;
    await this.options.onTranscriptionComplete(cues, session);
    if (!this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);

    this.phase = 'ready';
    this.setProgress({
      phase: 'ready',
      progress: 1,
      windowIndex: this.fullWindowCount,
      windowCount: this.fullWindowCount,
      transcribedMs: capturedDurationMs,
    });
    if (!this.isCurrentSession(session) || this.phase !== 'ready') return;
    this.releaseAudioBuffers();
    this.options.onStateChange();
  }

  private emitProgressCuesIfDirty(session: number): void {
    if (this.options.onCuesProgress && this.fullStableCuesDirty) {
      this.fullStableCuesDirty = false;
      const stableCues = this.fullProgressCueMerger.merge(
        [...this.fullCuesById.values()],
        this.fullDirtyFromMs,
      );
      this.fullDirtyFromMs = Infinity;
      if (stableCues.length > 0) this.options.onCuesProgress(stableCues, session);
      if (!this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
    }
  }

  private async finishCapture(session: number): Promise<void> {
    if (!this.isCurrentSession(session) || this.phase !== 'capturing') return;
    this.clearFinalizeTimer();
    if (this.processorNode && 'port' in this.processorNode && typeof this.processorNode.port.postMessage === 'function') {
      await this.flushWorklet();
      if (!this.isCurrentSession(session) || this.phase !== 'capturing') return;
    }
    this.stopAudioGraph();
    const capturedSamples = this.priorCapturedSamples + this.audioBlocksStartSample + this.bufferedSamples;
    if (capturedSamples === 0 || !this.audioHasSpeech) {
      this.fail(new Error('没有捕获到可识别的视频音频，请确认视频有声音后重试'));
      return;
    }

    // 标记音频完整，让同一个有界 producer 继续消费剩余完整窗和尾窗；
    // 扫描期间已经识别的前缀不会再次从头提交。
    this.queueAvailableFullTranscriptionWindows(session, true);
    const transcriptionChain = this.fullTranscriptionChain;
    this.phase = 'transcribing';
    const capturedDurationMs = capturedSamples * 1_000 / VIDEO_AI_SAMPLE_RATE;
    this.setProgress({
      phase: 'transcribing',
      progress: 0.45,
      capturedMs: this.captureStartOffsetMs + capturedDurationMs,
      durationMs: this.expectedDurationMs || capturedDurationMs,
      transcribedMs: 0,
      windowIndex: 0,
      windowCount: this.fullWindowCount,
    });
    if (!this.isCurrentSession(session) || this.phase !== 'transcribing') return;

    try {
      await transcriptionChain!;
      if (this.fullTranscriptionError) throw this.fullTranscriptionError;
      if (!this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
      await this.finalizeTranscribedCues(session, capturedDurationMs);
    } catch (error) {
      if (!this.isCurrentSession(session)) return;
      this.fail(toError(error, '本地视频完整 AI 字幕失败'));
    } finally {
      if (session === this.session) this.releaseAudioBuffers();
    }
  }

  private absorbCues(incoming: VideoAiStabilizedCue[]): void {
    for (const cue of incoming) {
      const normalized = { ...cue, availableAtMs: 0, translationAvailableAtMs: 0 } as VideoAiStabilizedCue;
      const existing = this.fullCuesById.get(normalized.cueId!);
      if (existing) this.fullDirtyFromMs = Math.min(this.fullDirtyFromMs, existing.startMs);
      this.fullDirtyFromMs = Math.min(this.fullDirtyFromMs, normalized.startMs);
      this.fullCuesById.set(normalized.cueId!, normalized);
      if (!normalized.partial) this.fullStableCuesDirty = true;
    }
  }

  private createFullAudioWindowFromBlocks(startMs: number, endMs: number): FullAudioWindow {
    const startSample = Math.max(0, Math.floor(startMs * VIDEO_AI_SAMPLE_RATE / 1_000));
    const endSample = Math.min(
      this.audioBlocksStartSample + this.bufferedSamples,
      Math.max(startSample, Math.ceil(endMs * VIDEO_AI_SAMPLE_RATE / 1_000)),
    );
    // 仅由 queue 中的完整窗/有效尾窗调用，起止点已处于当前连续 PCM 区间内。
    const pcm = new Float32Array(endSample - startSample);
    let blockStartSample = this.audioBlocksStartSample;
    let copiedSamples = 0;
    for (const block of this.audioBlocks) {
      const blockEndSample = blockStartSample + block.length;
      const sourceStart = Math.max(0, startSample - blockStartSample);
      const sourceEnd = Math.min(block.length, endSample - blockStartSample);
      if (sourceEnd > sourceStart) {
        const slice = block.subarray(sourceStart, sourceEnd);
        pcm.set(slice, copiedSamples);
        copiedSamples += slice.length;
      }
      blockStartSample = blockEndSample;
    }

    // trimAudioBlocksBefore 保证保留块覆盖 [audioBlocksStartSample, end] 的
    // 连续区间，因此这里直接返回已复制窗口；不再保留不可达的空洞分支。
    return {
      startMs: startSample * 1_000 / VIDEO_AI_SAMPLE_RATE,
      endMs: endSample * 1_000 / VIDEO_AI_SAMPLE_RATE,
      offsetMs: this.captureStartOffsetMs,
      playbackRate: this.activePlaybackRate,
      pcm,
    };
  }

  private trimAudioBlocksBefore(startMs: number): void {
    const targetSample = Math.max(
        this.audioBlocksStartSample,
        Math.min(
        this.audioBlocksStartSample + this.bufferedSamples,
        Math.floor(startMs * VIDEO_AI_SAMPLE_RATE / 1_000),
      ),
    );
    // producer 只在消费完整窗或有效尾窗后调用，目标一定推进到新的 sample。

    let blockStartSample = this.audioBlocksStartSample;
    let removeCount = 0;
    let removedSamples = 0;
    while (removeCount < this.audioBlocks.length) {
      const block = this.audioBlocks[removeCount];
      const blockEndSample = blockStartSample + block.length;
      if (blockEndSample > targetSample) break;
      blockStartSample = blockEndSample;
      removedSamples += block.length;
      removeCount += 1;
    }
    if (removeCount > 0) this.audioBlocks.splice(0, removeCount);

    if (this.audioBlocks.length === 0) {
      this.audioBlocksStartSample = targetSample;
      this.bufferedSamples = Math.max(0, this.bufferedSamples - removedSamples);
      return;
    }

    const firstBlockOffset = targetSample - blockStartSample;
    if (firstBlockOffset > 0) {
      this.audioBlocks[0] = this.audioBlocks[0].subarray(firstBlockOffset);
      blockStartSample = targetSample;
      removedSamples += firstBlockOffset;
    }
    this.audioBlocksStartSample = blockStartSample;
    this.bufferedSamples = Math.max(0, this.bufferedSamples - removedSamples);
  }

  private getCurrentWindowLengthMs(): number {
    if (this.progress.captureMode === 'playback') {
      return this.fullWindowSequence === 0 ? PLAYBACK_FIRST_WINDOW_MS : PLAYBACK_STEADY_WINDOW_MS;
    }
    const model = normalizeVideoLocalTranscriptionModel(this.options.getModel());
    if (this.progress.captureMode === 'fast-decode' && model !== 'tiny') {
      return this.fullWindowSequence === 0 ? FULL_FAST_BASE_FIRST_WINDOW_MS : FULL_FAST_BASE_STEADY_WINDOW_MS;
    }
    return getWindowLengthMs(model);
  }

  private flushAndReanchorPlaybackSegment(
    epoch: number,
    video: HTMLMediaElement,
    nextPlaybackRate: number,
  ): void {
    if (!this.isCurrentSession(epoch) || this.phase !== 'capturing') return;
    const capturedSamples = this.audioBlocksStartSample + this.bufferedSamples;
    const capturedMs = capturedSamples * 1_000 / VIDEO_AI_SAMPLE_RATE;
    const startMs = this.fullNextWindowStartMs;
    const overlapMs = this.fullNextWindowOverlapMs;
    if (capturedMs > startMs + 1) {
      const durationMs = capturedMs - startMs;
      const window = this.createFullAudioWindowFromBlocks(startMs, capturedMs);
      const keepFlushed = !(this.fullWindowSequence > 0
        && durationMs < FULL_MIN_WINDOW_MS
        && !measureVideoAiSpeechActivity(window.pcm).active);
      if (keepFlushed) {
        window.overlapMs = overlapMs;
        this.flushedPlaybackWindows.push({window, sequence: this.fullWindowSequence++});
        this.fullWindowCount += 1;
      }
    }
    this.priorCapturedSamples += capturedSamples;
    this.resampler.reset();
    this.audioBlocks = [];
    this.audioBlocksStartSample = 0;
    this.bufferedSamples = 0;
    this.fullNextWindowStartMs = 0;
    this.fullNextWindowOverlapMs = 0;
    this.activePlaybackRate = nextPlaybackRate;
    this.captureStartOffsetMs = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime * 1_000) : 0;
    if (this.flushedPlaybackWindows.length > 0) this.queueAvailableFullTranscriptionWindows(epoch);
  }

  /** 音频继续扫描时也只启动一个 producer，不按整片时长扩张 Promise 链。 */
  private queueAvailableFullTranscriptionWindows(session: number, forceTail = false): void {
    if (!this.isCurrentSession(session) || this.phase !== 'capturing') return;
    this.fullCaptureFinished ||= forceTail;
    if (this.fullTranscriptionChain) return;
    const capturedMs = (this.audioBlocksStartSample + this.bufferedSamples) * 1_000 / VIDEO_AI_SAMPLE_RATE;
    const windowLengthMs = this.getCurrentWindowLengthMs();
    if (!this.fullCaptureFinished
      && this.flushedPlaybackWindows.length === 0
      && capturedMs + 1 < this.fullNextWindowStartMs + windowLengthMs) return;

    const signal = this.audioAbortController!.signal;
    this.fullTranscriptionChain = Promise.resolve().then(async () => {
      let prepared: {window: FullAudioWindow; sequence: number} | null = null;
      const discardPrepared = () => { if (prepared) prepared.window.pcm = new Float32Array(); };
      signal.addEventListener('abort', discardPrepared, {once: true});
      try {
        while (this.isCurrentSession(session)) {
          prepared ||= this.takeNextFullAudioWindow();
          if (!prepared) return;
          const active = prepared;
          prepared = this.takeNextFullAudioWindow();
          await this.transcribeFullAudioWindow(active.window, active.sequence, session);
          if (!this.isCurrentSession(session)) return;
          // 扫描可能在当前识别期间追加了 PCM；重新读取可用范围，既不丢窗
          // 也不把尚未结束的音频当作最终尾窗。数字静音窗同样让出任务。
          prepared ||= this.takeNextFullAudioWindow();
          if (prepared) await this.yieldFullTranscription(signal);
        }
      } finally {
        signal.removeEventListener('abort', discardPrepared);
        discardPrepared();
      }
    }).catch(error => {
      if (!this.isCurrentSession(session)) return;
      const normalized = toError(error, '本地视频完整 AI 字幕失败');
      this.fullTranscriptionError ||= normalized;
      this.fail(normalized);
    }).finally(() => {
      if (session === this.session) this.fullTranscriptionChain = null;
    });
  }

  private yieldFullTranscription(signal: AbortSignal): Promise<void> {
    const timerWindow = window as typeof window & {MessageChannel?: typeof MessageChannel};
    const Channel = timerWindow.MessageChannel;
    if (typeof Channel === 'function') {
      // 优先使用 MessageChannel 让出宏任务，避免后台标签页 setTimeout 被浏览器钳制到 1 秒以上。
      return new Promise(resolve => {
        const channel = new Channel();
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          channel.port1.onmessage = null;
          channel.port1.close();
          channel.port2.close();
          signal.removeEventListener('abort', finish);
          resolve();
        };
        channel.port1.onmessage = finish;
        signal.addEventListener('abort', finish, {once: true});
        channel.port2.postMessage(undefined);
      });
    }
    return new Promise(resolve => {
      const finish = () => {
        timerWindow.clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = timerWindow.setTimeout(finish, 0);
      signal.addEventListener('abort', finish, {once: true});
    });
  }

  /** 每次只复制一个原规则窗口；已复制前缀可以释放，未消费音频继续保留。 */
  private takeNextFullAudioWindow(): {window: FullAudioWindow; sequence: number} | null {
    if (this.flushedPlaybackWindows.length > 0) return this.flushedPlaybackWindows.shift()!;
    const capturedMs = (this.audioBlocksStartSample + this.bufferedSamples) * 1_000 / VIDEO_AI_SAMPLE_RATE;
    const startMs = this.fullNextWindowStartMs;
    const overlapMs = this.fullNextWindowOverlapMs;
    const windowLengthMs = this.getCurrentWindowLengthMs();
    const windowStepMs = Math.max(FULL_MIN_WINDOW_MS, windowLengthMs - FULL_WINDOW_OVERLAP_MS);
    let window: FullAudioWindow;
    if (capturedMs + 1 >= startMs + windowLengthMs) {
      window = this.createFullAudioWindowFromBlocks(startMs, startMs + windowLengthMs);
      const pauseMs = findVideoAiPauseBoundary(window.pcm);
      window.endMs = startMs + (pauseMs || windowLengthMs);
      if (pauseMs) {
        window.pcm = window.pcm.subarray(0, Math.round(pauseMs * VIDEO_AI_SAMPLE_RATE / 1_000));
      }
      this.fullNextWindowStartMs = startMs + (pauseMs || windowStepMs);
      this.fullNextWindowOverlapMs = pauseMs ? 0 : FULL_WINDOW_OVERLAP_MS;
    } else {
      if (!this.fullCaptureFinished || capturedMs <= startMs + 1) return null;
      const durationMs = capturedMs - startMs;
      window = this.createFullAudioWindowFromBlocks(startMs, capturedMs);
      this.fullNextWindowStartMs = capturedMs;
      // 无重叠覆盖的停顿后短词必须保留；重叠覆盖或数字静音短尾沿用旧规则。
      if (this.fullWindowSequence > 0 && durationMs < FULL_MIN_WINDOW_MS
        && (overlapMs !== 0 || !measureVideoAiSpeechActivity(window.pcm).active)) {
        this.trimAudioBlocksBefore(capturedMs);
        return null;
      }
    }
    window.overlapMs = overlapMs;
    const sequence = this.fullWindowSequence++;
    this.fullWindowCount += 1;
    this.trimAudioBlocksBefore(this.fullNextWindowStartMs);
    return {window, sequence};
  }

  private async transcribeFullAudioWindow(
    window: FullAudioWindow,
    sequence: number,
    session: number,
  ): Promise<void> {
    try {
      if (window.overlapMs === 0) {
        this.absorbCues(this.fullTranscriptionStabilizer.flush(0, true));
        this.fullTranscriptionStabilizer.reset(true);
        this.fullAttributedSpeechEndMs = 0;
      }
      const segmentOffsetMs = window.offsetMs;
      const segmentRate = window.playbackRate;
      const audioDurationMs = window.pcm.length * 1_000 / VIDEO_AI_SAMPLE_RATE;
      const chunk: VideoAiAudioChunk = {
        pcm: window.pcm,
        startMs: segmentOffsetMs + window.startMs * segmentRate,
        durationMs: (window.endMs - window.startMs) * segmentRate,
        audioDurationMs,
        playbackRate: segmentRate,
        sequence: sequence + 1,
        sessionId: session,
      };
      let result: VideoAiTranscriptionResult = { text: '', segments: [] };
      if (!isVideoAiAmbientSilence(measureVideoAiSpeechActivity(window.pcm))) {
        result = await this.options.transcribe(chunk);
        if (result.skipped) throw new Error('本地视频 AI 完整识别请求被跳过，请重试');
      }
      if (!this.isCurrentSession(session)) throw new Error(FULL_CANCELLED_ERROR);
      // 重叠窗口开头会重新带上前一窗已经归属的词尾；把该终点交给对齐器，
      // 让下一句从其后的停顿之后起声，而不是贴在上一句的结尾。
      const segments = alignVideoAiSegmentsToSpeech(
        window.pcm,
        result.segments?.length ? result.segments : [{startMs: 0, endMs: audioDurationMs, text: result.text}],
        this.fullAttributedSpeechEndMs - window.startMs,
      );
      this.fullAttributedSpeechEndMs = window.startMs
        + Math.max(0, ...segments.map(segment => segment.endMs!));
      const cues = this.fullTranscriptionStabilizer.ingest({
        startMs: chunk.startMs,
        durationMs: chunk.durationMs,
        availableAtMs: 0,
        text: result.text,
        segments: scalePlaybackSegments(segments, segmentRate),
      });
      this.absorbCues(cues);
      this.emitProgressCuesIfDirty(session);
      const transcribedMs = window.endMs * segmentRate;
      const progressPhase = this.phase === 'capturing' ? 'capturing' : 'transcribing';
      const progress = progressPhase === 'capturing'
        ? Math.min(0.45, transcribedMs / Math.max(1, this.expectedDurationMs) * 0.45)
        : 0.45 + Math.min(0.4, transcribedMs / Math.max(1, this.expectedDurationMs || transcribedMs) * 0.4);
      this.setProgress({
        phase: progressPhase,
        progress,
        transcribedMs,
        windowIndex: sequence + 1,
        windowCount: this.fullWindowCount,
      });
    } finally {
      // producer 交接到预备窗之前释放活动 PCM；取消和失败也走同一清理。
      window.pcm = new Float32Array();
    }
  }

  private resetFullTranscriptionState(): void {
    this.fullTranscriptionChain = null;
    this.fullTranscriptionStabilizer.reset();
    this.fullCuesById.clear();
    this.fullProgressCueMerger.reset();
    this.fullDirtyFromMs = Infinity;
    this.fullStableCuesDirty = false;
    this.fullTranscriptionError = null;
    this.fullCaptureFinished = false;
    this.fullNextWindowStartMs = 0;
    this.fullNextWindowOverlapMs = 0;
    this.fullAttributedSpeechEndMs = 0;
    this.fullWindowSequence = 0;
    this.fullWindowCount = 0;
  }

  private resetAudio(): void {
    this.resampler.reset();
    this.releaseAudioBuffers();
    this.priorCapturedSamples = 0;
    this.activePlaybackRate = 1;
    this.captureStartOffsetMs = 0;
    this.expectedDurationMs = 0;
    this.resetFullTranscriptionState();
  }

  private releaseAudioBuffers(): void {
    for (const item of this.flushedPlaybackWindows) item.window.pcm = new Float32Array();
    this.flushedPlaybackWindows = [];
    this.audioBlocks = [];
    this.audioBlocksStartSample = 0;
    this.bufferedSamples = 0;
    this.audioHasSpeech = false;
  }

  private stopAudioGraph(): void {
    this.videoEndedCleanup?.();
    this.videoEndedCleanup = null;
    this.trackEndCleanups.forEach((cleanup) => cleanup());
    this.trackEndCleanups = [];
    if (this.processorNode) {
      if ('port' in this.processorNode) {
        this.processorNode.port.onmessage = null;
        this.processorNode.port.close();
        this.processorNode.onprocessorerror = null;
      } else this.processorNode.onaudioprocess = null;
    }
    try { this.sourceNode?.disconnect(); } catch { /* 浏览器可能已关闭节点。 */ }
    try { this.processorNode?.disconnect(); } catch { /* 浏览器可能已关闭节点。 */ }
    try { this.silentSinkNode?.disconnect(); } catch { /* 浏览器可能已关闭节点。 */ }
    this.sourceNode = null;
    this.silentSinkNode = null;
    const context = this.audioContext;
    this.audioContext = null;
    if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    this.processorNode = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.captureSourceStream?.getTracks().forEach((track) => track.stop());
    this.captureSourceStream = null;
    const scanVideo = this.scanVideo;
    this.scanVideo = null;
    if (scanVideo) {
      try { scanVideo.pause(); } catch { /* 副本可能已经结束。 */ }
      try { scanVideo.srcObject = null; } catch { /* 只读包装播放器忽略。 */ }
      scanVideo.remove();
    }
  }

  private clearFinalizeTimer(): void {
    if (this.finalizeTimer !== undefined) {
      window.clearTimeout(this.finalizeTimer);
      this.finalizeTimer = undefined;
    }
  }

  private failBeforeStart(error: Error): void {
    // start 在没有活动采集时才进入；旧 controller 已由 cancel/fail 清理。
    this.phase = 'error';
    this.requested = false;
    this.error = error.message;
    this.options.onError(error);
    this.setProgress({ ...this.progress, phase: 'error', progress: 0 });
  }

  private fail(error: Error): void {
    this.audioAbortController?.abort();
    this.audioAbortController = null;
    const session = this.session;
    this.session += 1;
    this.requested = false;
    this.error = error.message;
    this.options.onInvalidate?.('error', session);
    this.clearFinalizeTimer();
    this.stopAudioGraph();
    this.releaseAudioBuffers();
    this.phase = 'error';
    this.options.onError(error);
    this.setProgress({ ...this.progress, phase: 'error', progress: 0 });
  }

  private setProgress(patch: Partial<VideoAiFullCaptureProgress>): void {
    const previousPhase = this.progress.phase;
    const continuingRecognition = (previousPhase === 'capturing' || previousPhase === 'transcribing')
      && (patch.phase === 'capturing' || patch.phase === 'transcribing');
    const next = { ...this.progress, ...patch };
    // 扫描与识别并行时，“较早窗口刚完成”不能把已读音频进度拉回去；
    // 扫描结束也不能将已经完成的窗口数和时间重置为零。新会话从 idle/error
    // 开始，不沿用旧会话的指标。
    if (continuingRecognition) {
      next.progress = Math.max(this.progress.progress, next.progress);
      next.transcribedMs = Math.max(this.progress.transcribedMs, next.transcribedMs);
      next.windowIndex = Math.max(this.progress.windowIndex, next.windowIndex);
    }
    this.progress = next;
    const now = performance.now();
    // ScriptProcessorNode 的回调频率会随浏览器实际 AudioContext 采样率变化。
    // 采集阶段只保留最新内部进度，限制 UI/播放器控件刷新到 4Hz；阶段切换
    // 和识别/翻译完成仍然立即通知，避免页面在本地推理时被重复 DOM 更新拖慢。
    if (this.progress.phase === 'capturing'
      && previousPhase === 'capturing'
      && now - this.lastProgressNotifyAt < 250) {
      return;
    }
    this.lastProgressNotifyAt = now;
    this.options.onProgress?.({ ...this.progress });
    this.options.onStateChange();
  }
}
