/**
 * @file src/features/video-subtitle/offscreen/streamingAudioDecoder.ts
 * 文件职责：在 Offscreen Document 中执行只读容器解复用、内嵌软字幕探测、四级音频流式解码阶梯与有界滑窗输出。
 * 主要内容：树摇只读引入 mediabunny 探测音频轨与按包解复用；补齐 mediabunny 1.66.8 尚未解复用的 MP4（tx3g/wvtt/stpp/text）
 * 与 Matroska/WebM（S_TEXT/UTF8、S_TEXT/WEBVTT、S_TEXT/ASS/SSA）软字幕有界探测；提供 Tier 0 纯 JS WAV/PCM 流式读取
 * （规避 Firefox 140–161 Bug 2089217）、Tier 1 WebCodecs AudioDecoder（含 Safari FLAC 显式绕过、预滚裁剪、首包错误兜底与
 * audioData.close() 零泄漏）、Tier 2 分段 decodeAudioData 以及 Tier 3 显式回退信号；复用 VideoAiStreamingResampler 与
 * 60s（3.84 MB）环形缓冲区并执行 750 ms A/V 漂移保护与 seekToMs 就近起解。
 * 模块边界：仅限 offscreen 层导入 mediabunny（禁止 ALL_FORMATS 与任何 Output/Encoder/Muxer）；不管理页面 UI、消息路由或 DNR 规则。
 */
import {
  ADTS,
  BlobSource,
  BufferSource,
  EncodedPacketSink,
  FLAC,
  Input,
  MATROSKA,
  MP3,
  MP4,
  MPEG_TS,
  OGG,
  UrlSource,
  WAVE,
  WEBM,
  type InputAudioTrack,
  type Source,
} from 'mediabunny';
import {
  VIDEO_AI_SAMPLE_RATE,
  VideoAiStreamingResampler,
} from '@/src/features/video-subtitle/content/video-ai/audioWindow';

export const STREAMING_AUDIO_SAMPLE_RATE = VIDEO_AI_SAMPLE_RATE;
export const DEFAULT_RING_BUFFER_MAX_DURATION_MS = 60_000;
export const DEFAULT_AV_DRIFT_GUARD_MS = 750;
export const DEFAULT_STREAMING_WINDOW_MS = 25_000;
export const DEFAULT_FIRST_WINDOW_MS = 6_000;
export const DEFAULT_STREAMING_OVERLAP_MS = 2_000;
export const DEFAULT_SEEK_PRE_ROLL_MS = 500;
export const DEFAULT_MAX_DECODE_QUEUE_SIZE = 16;
export const WAV_STREAM_CHUNK_BYTES = 256 * 1024;
const DECODE_QUEUE_POLL_INTERVAL_MS = 10;
const MEDIA_SOURCE_MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_SUBTITLE_BOX_BYTES = 8 * 1024 * 1024;
const MAX_SUBTITLE_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_SUBTITLE_SAMPLES = 50_000;
const MAX_CONTAINER_SCAN_ITEMS = 256;
const MAX_MKV_CLUSTER_CHILDREN = 8_192;
const MAX_MKV_CLUSTER_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_WAV_CHANNELS = 32;
const WAV_HEADER_PROBE_BYTES = 64 * 1024;
const READ_ONLY_FORMATS = [MP4, WEBM, MATROSKA, MP3, OGG, FLAC, WAVE, ADTS, MPEG_TS];
const UTF8_DECODER = new TextDecoder('utf-8');
const ASCII_DECODER = new TextDecoder('ascii');
const TEXT_MP4_SUBTITLE_CODECS = new Set(['tx3g', 'wvtt', 'stpp', 'text']);
const TEXT_MKV_SUBTITLE_CODECS = new Set(['S_TEXT/UTF8', 'S_TEXT/WEBVTT', 'S_TEXT/SSA', 'S_TEXT/ASS', 'webvtt']);

export type StreamingAudioSource =
  | { kind: 'blob'; file: Blob }
  | {
      kind: 'url';
      url: string;
      headers?: Record<string, string>;
      fetchInit?: RequestInit;
      customFetch?: typeof fetch;
    }
  | { kind: 'bytes'; bytes: ArrayBuffer | Uint8Array; mimeType?: string };

export interface EmbeddedSubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface EmbeddedSubtitleTrackResult {
  language?: string;
  codec?: string;
  cues: EmbeddedSubtitleCue[];
}

export interface StreamingAudioWindow {
  startMs: number;
  endMs: number;
  pcm: Float32Array;
  sequence: number;
}

export type StreamingDecodeTier =
  | 'wav-pcm'
  | 'webcodecs'
  | 'chunked-decode-audio-data'
  | 'fallback-whole-file'
  | 'fallback-playback';

export type StreamingFallbackReason =
  | 'safari-flac-bypass'
  | 'unsupported-codec'
  | 'decoder-unavailable'
  | 'decoder-error'
  | 'av-drift'
  | 'no-audio-track'
  | 'demux-error'
  | 'aborted';

export type WavPcmEncoding = 'u8' | 's16' | 's24' | 's32' | 'f32' | 'f64';

export interface WavHeader {
  encoding: WavPcmEncoding;
  audioFormat: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  blockAlign: number;
  byteRate: number;
  dataOffset: number;
  dataSize: number;
  durationMs: number;
}

export interface AudioDataLike {
  readonly timestamp: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly numberOfFrames: number;
  copyTo(destination: ArrayBuffer | ArrayBufferView, options: { planeIndex: number; format: 'f32-planar' | 'f32' }): void;
  close(): void;
}

export interface AudioDecoderLike {
  readonly state: string;
  readonly decodeQueueSize?: number;
  ondequeue?: ((event: Event) => void) | null;
  configure(config: AudioDecoderConfig): void;
  decode(chunk: EncodedAudioChunk): void;
  flush(): Promise<void>;
  close(): void;
}

export interface AudioDecoderLikeCtor {
  new (init: { output: (data: AudioDataLike) => void; error: (err: unknown) => void }): AudioDecoderLike;
  isConfigSupported(config: AudioDecoderConfig): Promise<{ supported?: boolean }>;
}

export type RangeReader = (start: number, end: number, signal?: AbortSignal) => Promise<Uint8Array>;

export interface StreamingAudioDecodeOptions {
  windowMs?: number;
  firstWindowMs?: number;
  overlapMs?: number;
  expectedDurationMs?: number;
  seekToMs?: number;
  signal?: AbortSignal;
  userAgent?: string;
  chunkBytes?: number;
  maxRingDurationMs?: number;
  maxDecodeQueueSize?: number;
  onWindow: (window: StreamingAudioWindow) => Promise<void> | void;
  readTier2Segment?: (signal?: AbortSignal) => Promise<ArrayBuffer | Uint8Array | null>;
  decodeAudioData?: (bytes: ArrayBuffer, signal?: AbortSignal) => Promise<AudioBuffer>;
  audioDecoderCtor?: AudioDecoderLikeCtor;
  readRange?: RangeReader;
}

export interface StreamingAudioDecodeResult {
  tier: StreamingDecodeTier;
  codec?: string;
  sampleRate: number;
  durationMs: number;
  windowCount: number;
  fallbackReason?: StreamingFallbackReason;
  errorMessage?: string;
}

interface BoundedReader {
  getSize(): Promise<number | null>;
  read(start: number, end: number): Promise<Uint8Array>;
}

/**
 * 固定上限（默认 60s @ 16 kHz = 960,000 Float32 = 3.84 MB）的环形 PCM 缓冲区。
 * 所有写满覆盖与逐窗淘汰均在定长 TypedArray 内完成，确保长视频解码内存恒定。
 */
export class PcmSlidingRingBuffer {
  readonly sampleRate: number;
  readonly capacity: number;
  private readonly buffer: Float32Array;
  private head = 0;
  private count = 0;
  private startSampleIndex = 0;

  constructor(
    maxDurationMs = DEFAULT_RING_BUFFER_MAX_DURATION_MS,
    sampleRate = STREAMING_AUDIO_SAMPLE_RATE,
  ) {
    this.sampleRate = sampleRate;
    this.capacity = Math.max(1, Math.round((maxDurationMs / 1000) * sampleRate));
    this.buffer = new Float32Array(this.capacity);
  }

  get byteLength(): number {
    return this.buffer.byteLength;
  }

  get length(): number {
    return this.count;
  }

  get baseSampleIndex(): number {
    return this.startSampleIndex;
  }

  get endSampleIndex(): number {
    return this.startSampleIndex + this.count;
  }

  push(samples: Float32Array, startSampleIndex?: number): void {
    const len = samples.length;
    if (len === 0) return;
    if (startSampleIndex !== undefined && this.count === 0) {
      this.startSampleIndex = startSampleIndex;
    }
    if (len >= this.capacity) {
      const skip = len - this.capacity;
      this.buffer.set(samples.subarray(skip), 0);
      this.head = 0;
      this.startSampleIndex += this.count + skip;
      this.count = this.capacity;
      return;
    }
    const writePos = (this.head + this.count) % this.capacity;
    const firstPart = Math.min(len, this.capacity - writePos);
    this.buffer.set(samples.subarray(0, firstPart), writePos);
    if (len > firstPart) {
      this.buffer.set(samples.subarray(firstPart), 0);
    }
    const overflow = Math.max(0, this.count + len - this.capacity);
    if (overflow > 0) {
      this.head = (this.head + overflow) % this.capacity;
      this.startSampleIndex += overflow;
      this.count = this.capacity;
    } else {
      this.count += len;
    }
  }

  readWindow(startMs: number, endMs: number): Float32Array {
    const from = Math.max(this.startSampleIndex, Math.round((startMs / 1000) * this.sampleRate));
    const to = Math.min(this.startSampleIndex + this.count, Math.round((endMs / 1000) * this.sampleRate));
    if (to <= from) return new Float32Array(0);
    const length = to - from;
    const out = new Float32Array(length);
    const offset = (this.head + (from - this.startSampleIndex)) % this.capacity;
    const firstPart = Math.min(length, this.capacity - offset);
    out.set(this.buffer.subarray(offset, offset + firstPart), 0);
    if (length > firstPart) {
      out.set(this.buffer.subarray(0, length - firstPart), firstPart);
    }
    return out;
  }

  evictBefore(sampleIndex: number): void {
    if (sampleIndex <= this.startSampleIndex) return;
    const drop = Math.min(this.count, sampleIndex - this.startSampleIndex);
    this.head = (this.head + drop) % this.capacity;
    this.startSampleIndex += drop;
    this.count -= drop;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.startSampleIndex = 0;
  }
}

/**
 * Safari/WebKit 对 FLAC 的 AudioDecoder.isConfigSupported() 会误报 true 并在首包抛 EncodingError；
 * 仅在非 Chrome/Chromium/Edge/Opera/Firefox/Android 的 WebKit/Safari 上跳过 Tier 1。
 */
export function isSafariFlacBypass(codec: string | null | undefined, userAgent?: string): boolean {
  if (!codec || codec.trim().toLowerCase() !== 'flac') return false;
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const isWebKit = /safari|applewebkit/i.test(ua);
  const isExcluded = /chrome|chromium|edg|opr|opera|firefox|android/i.test(ua);
  return isWebKit && !isExcluded;
}

function toUint8Array(bytes: ArrayBuffer | Uint8Array): Uint8Array {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function toArrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDriftExceeded(durationMs: number, expectedDurationMs?: number): boolean {
  if (expectedDurationMs === undefined || !Number.isFinite(expectedDurationMs) || expectedDurationMs <= 0) {
    return false;
  }
  return Math.abs(durationMs - expectedDurationMs) > DEFAULT_AV_DRIFT_GUARD_MS;
}

function readU32Be(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] << 24)
    | (bytes[offset + 1] << 16)
    | (bytes[offset + 2] << 8)
    | bytes[offset + 3]
  ) >>> 0;
}

function readU64Be(bytes: Uint8Array, offset: number): number {
  return readU32Be(bytes, offset) * 0x1_0000_0000 + readU32Be(bytes, offset + 4);
}

function readI32Be(bytes: Uint8Array, offset: number): number {
  return readU32Be(bytes, offset) | 0;
}

function readU16Be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readI16Be(bytes: Uint8Array, offset: number): number {
  return (readU16Be(bytes, offset) << 16) >> 16;
}

function readFourCc(bytes: Uint8Array, offset: number): string {
  return ASCII_DECODER.decode(bytes.subarray(offset, offset + 4));
}

function createAbortError(): Error {
  const err = new Error('Streaming audio operation aborted');
  err.name = 'AbortError';
  return err;
}

function mergeRequestHeaders(source: Extract<StreamingAudioSource, { kind: 'url' }>): Record<string, string> {
  const merged: Record<string, string> = {};
  if (source.fetchInit?.headers) {
    new Headers(source.fetchInit.headers).forEach((value, key) => {
      merged[key] = value;
    });
  }
  if (source.headers) {
    for (const [key, value] of Object.entries(source.headers)) {
      merged[key] = value;
    }
  }
  return merged;
}

function buildUrlRequestInit(source: Extract<StreamingAudioSource, { kind: 'url' }>): Omit<RequestInit, 'signal'> {
  const { signal: _ignored, headers: _ignoredHeaders, ...rest } = source.fetchInit ?? {};
  const headers = mergeRequestHeaders(source);
  return Object.keys(headers).length > 0 ? { ...rest, headers } : rest;
}

function parseTotalSizeFromContentRange(header: string | null): number | null {
  if (!header) return null;
  const match = /\/(\d+)$/.exec(header.trim());
  return match ? Number(match[1]) : null;
}

function createBoundedReader(
  source: StreamingAudioSource,
  signal?: AbortSignal,
  rangeOverride?: RangeReader,
): BoundedReader {
  if (source.kind === 'bytes') {
    const raw = toUint8Array(source.bytes);
    return {
      getSize: async () => raw.byteLength,
      read: async (start, end) => raw.subarray(Math.max(0, start), Math.min(raw.byteLength, end)),
    };
  }
  if (source.kind === 'blob') {
    return {
      getSize: async () => source.file.size,
      read: async (start, end) => new Uint8Array(await source.file.slice(start, end).arrayBuffer()),
    };
  }
  if (rangeOverride) {
    return {
      getSize: async () => null,
      read: (start, end) => rangeOverride(start, end, signal),
    };
  }
  const fetchImpl = source.customFetch ?? fetch;
  const baseInit = buildUrlRequestInit(source);
  const baseHeaders = mergeRequestHeaders(source);
  let knownSize: number | null = null;
  return {
    getSize: async () => knownSize,
    read: async (start, end) => {
      const response = await fetchImpl(source.url, {
        ...baseInit,
        headers: { ...baseHeaders, Range: `bytes=${start}-${end - 1}` },
        signal,
      });
      if (response.status !== 206) {
        await response.body?.cancel();
        return new Uint8Array(0);
      }
      const total = parseTotalSizeFromContentRange(response.headers.get('Content-Range'));
      if (total !== null) knownSize = total;
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

function createMediabunnySource(source: StreamingAudioSource): Source {
  if (source.kind === 'blob') {
    return new BlobSource(source.file, { maxCacheSize: MEDIA_SOURCE_MAX_CACHE_BYTES });
  }
  if (source.kind === 'bytes') {
    return new BufferSource(source.bytes);
  }
  return new UrlSource(source.url, {
    requestInit: buildUrlRequestInit(source),
    fetchFn: source.customFetch,
    maxCacheSize: MEDIA_SOURCE_MAX_CACHE_BYTES,
    getRetryDelay: () => null,
  });
}

function resolveWavEncoding(audioFormat: number, bitsPerSample: number): WavPcmEncoding | null {
  if (audioFormat === 1) {
    if (bitsPerSample === 8) return 'u8';
    if (bitsPerSample === 16) return 's16';
    if (bitsPerSample === 24) return 's24';
    if (bitsPerSample === 32) return 's32';
  }
  if (audioFormat === 3) {
    if (bitsPerSample === 32) return 'f32';
    if (bitsPerSample === 64) return 'f64';
  }
  return null;
}

/** 解析 RIFF/WAVE 头与线性 PCM / IEEE float 格式参数，非法或非 PCM 格式返回 null。 */
export function parseWavHeader(bytes: Uint8Array, totalFileSize?: number): WavHeader | null {
  if (bytes.byteLength < 12) return null;
  if (readFourCc(bytes, 0) !== 'RIFF' || readFourCc(bytes, 8) !== 'WAVE') return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let audioFormat = -1;
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let rawDataSize = 0;

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readFourCc(bytes, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const contentOffset = offset + 8;
    if (chunkId === 'fmt ' && contentOffset + 16 <= bytes.byteLength) {
      audioFormat = view.getUint16(contentOffset, true);
      channels = view.getUint16(contentOffset + 2, true);
      sampleRate = view.getUint32(contentOffset + 4, true);
      byteRate = view.getUint32(contentOffset + 8, true);
      blockAlign = view.getUint16(contentOffset + 12, true);
      bitsPerSample = view.getUint16(contentOffset + 14, true);
      if (audioFormat === 0xfffe && chunkSize >= 40 && contentOffset + 26 <= bytes.byteLength) {
        audioFormat = view.getUint16(contentOffset + 24, true);
      }
    } else if (chunkId === 'data') {
      dataOffset = contentOffset;
      rawDataSize = chunkSize;
    }
    if (dataOffset >= 0 && audioFormat >= 0) break;
    offset = contentOffset + chunkSize + (chunkSize & 1);
  }

  if (dataOffset < 0 || channels <= 0 || channels > MAX_WAV_CHANNELS || sampleRate <= 0 || blockAlign <= 0) return null;
  const encoding = resolveWavEncoding(audioFormat, bitsPerSample);
  if (!encoding) return null;
  if (blockAlign < channels * (bitsPerSample / 8)) return null;
  const dataSize = totalFileSize !== undefined && (rawDataSize === 0xffffffff || dataOffset + rawDataSize > totalFileSize)
    ? Math.max(0, totalFileSize - dataOffset)
    : rawDataSize;
  const totalFrames = Math.floor(dataSize / blockAlign);
  return {
    encoding,
    audioFormat,
    sampleRate,
    channels,
    bitsPerSample,
    blockAlign,
    byteRate,
    dataOffset,
    dataSize,
    durationMs: (totalFrames / sampleRate) * 1000,
  };
}

function decodePcmChunkToChannels(chunk: Uint8Array, header: WavHeader): Float32Array[] {
  const { encoding, channels, blockAlign, bitsPerSample } = header;
  const bytesPerSample = bitsPerSample / 8;
  const frames = Math.floor(chunk.byteLength / blockAlign);
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const out = Array.from({ length: channels }, () => new Float32Array(frames));

  for (let frame = 0; frame < frames; frame += 1) {
    const frameOffset = frame * blockAlign;
    for (let ch = 0; ch < channels; ch += 1) {
      const pos = frameOffset + ch * bytesPerSample;
      let sample: number;
      if (encoding === 'u8') {
        sample = (view.getUint8(pos) - 128) / 128;
      } else if (encoding === 's16') {
        sample = view.getInt16(pos, true) / 32_768;
      } else if (encoding === 's24') {
        const value = view.getUint8(pos) | (view.getUint8(pos + 1) << 8) | (view.getInt8(pos + 2) << 16);
        sample = value / 8_388_608;
      } else if (encoding === 's32') {
        sample = view.getInt32(pos, true) / 2_147_483_648;
      } else if (encoding === 'f32') {
        const value = view.getFloat32(pos, true);
        sample = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
      } else {
        const value = view.getFloat64(pos, true);
        sample = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
      }
      out[ch][frame] = sample;
    }
  }
  return out;
}

class StreamingWindowEmitter {
  private readonly ring: PcmSlidingRingBuffer;
  private readonly firstWindowSamples: number;
  private readonly windowSamples: number;
  private readonly overlapSamples: number;
  private readonly signal?: AbortSignal;
  private readonly onWindow: (window: StreamingAudioWindow) => Promise<void> | void;
  private readonly overflow: Float32Array[] = [];
  private overflowSamples = 0;
  private nextStartSample: number;
  private lastEmittedEndSample: number;
  private sequence = 0;

  constructor(options: {
    startMs: number;
    windowMs: number;
    firstWindowMs: number;
    overlapMs: number;
    maxRingDurationMs: number;
    signal?: AbortSignal;
    onWindow: (window: StreamingAudioWindow) => Promise<void> | void;
  }) {
    const windowMs = Math.max(100, options.windowMs);
    const firstWindowMs = Math.min(windowMs, Math.max(100, options.firstWindowMs));
    const overlapMs = Math.min(Math.max(0, options.overlapMs), windowMs - 100);
    // 保证环形缓冲区容量至少容纳一个完整窗口，确保溢出队列可严格单调排空。
    const effectiveRingDurationMs = Math.max(options.maxRingDurationMs, windowMs);
    this.ring = new PcmSlidingRingBuffer(effectiveRingDurationMs, STREAMING_AUDIO_SAMPLE_RATE);
    this.windowSamples = Math.round((windowMs / 1000) * STREAMING_AUDIO_SAMPLE_RATE);
    this.firstWindowSamples = Math.round((firstWindowMs / 1000) * STREAMING_AUDIO_SAMPLE_RATE);
    this.overlapSamples = Math.round((overlapMs / 1000) * STREAMING_AUDIO_SAMPLE_RATE);
    this.signal = options.signal;
    this.onWindow = options.onWindow;
    this.nextStartSample = Math.round((options.startMs / 1000) * STREAMING_AUDIO_SAMPLE_RATE);
    this.lastEmittedEndSample = this.nextStartSample;
  }

  get windowCount(): number {
    return this.sequence;
  }

  get hasHighWaterPressure(): boolean {
    const targetLen = this.sequence === 0 ? this.firstWindowSamples : this.windowSamples;
    const highWater = Math.max(targetLen, Math.floor(this.ring.capacity * 0.5));
    const bufferedSamples = (this.ring.endSampleIndex - this.nextStartSample) + this.overflowSamples;
    return bufferedSamples >= highWater;
  }

  private drainOverflowIntoRing(): void {
    while (this.overflow.length > 0) {
      const freeSpace = this.ring.capacity - this.ring.length;
      if (freeSpace <= 0) break;
      const head = this.overflow[0]!;
      const startIndex = this.ring.length === 0 ? this.nextStartSample : undefined;
      if (head.length <= freeSpace) {
        this.ring.push(head, startIndex);
        this.overflow.shift();
        this.overflowSamples -= head.length;
      } else {
        this.ring.push(head.subarray(0, freeSpace), startIndex);
        this.overflow[0] = head.subarray(freeSpace);
        this.overflowSamples -= freeSpace;
      }
    }
  }

  push(samples: Float32Array): void {
    if (samples.length === 0) return;
    const freeSpace = this.ring.capacity - this.ring.length;
    if (this.overflow.length === 0 && samples.length <= freeSpace) {
      this.ring.push(samples, this.ring.length === 0 ? this.nextStartSample : undefined);
      return;
    }
    if (this.overflow.length === 0 && freeSpace > 0) {
      this.ring.push(samples.subarray(0, freeSpace), this.ring.length === 0 ? this.nextStartSample : undefined);
      const rest = samples.subarray(freeSpace);
      this.overflow.push(rest);
      this.overflowSamples += rest.length;
      return;
    }
    this.overflow.push(samples);
    this.overflowSamples += samples.length;
  }

  clear(): void {
    this.overflow.length = 0;
    this.overflowSamples = 0;
    this.ring.clear();
  }

  async flushReady(): Promise<void> {
    while (!this.signal?.aborted) {
      this.drainOverflowIntoRing();
      const targetLen = this.sequence === 0 ? this.firstWindowSamples : this.windowSamples;
      const available = this.ring.endSampleIndex - this.nextStartSample;
      if (available < targetLen) break;
      const startSample = this.nextStartSample;
      const endSample = startSample + targetLen;
      const startMs = (startSample / STREAMING_AUDIO_SAMPLE_RATE) * 1000;
      const endMs = (endSample / STREAMING_AUDIO_SAMPLE_RATE) * 1000;
      const pcm = this.ring.readWindow(startMs, endMs);
      await this.onWindow({ startMs, endMs, pcm, sequence: this.sequence });
      this.sequence += 1;
      this.lastEmittedEndSample = endSample;
      this.nextStartSample = Math.max(startSample + 1, endSample - this.overlapSamples);
      this.ring.evictBefore(this.nextStartSample);
      this.drainOverflowIntoRing();
    }
  }

  async flushFinal(): Promise<void> {
    await this.flushReady();
    if (this.signal?.aborted || this.ring.endSampleIndex <= this.lastEmittedEndSample) return;
    const startSample = this.nextStartSample;
    const endSample = this.ring.endSampleIndex;
    const startMs = (startSample / STREAMING_AUDIO_SAMPLE_RATE) * 1000;
    const endMs = (endSample / STREAMING_AUDIO_SAMPLE_RATE) * 1000;
    const pcm = this.ring.readWindow(startMs, endMs);
    await this.onWindow({ startMs, endMs, pcm, sequence: this.sequence });
    this.sequence += 1;
    this.lastEmittedEndSample = endSample;
    this.clear();
  }
}

function createWindowEmitter(options: StreamingAudioDecodeOptions): StreamingWindowEmitter {
  return new StreamingWindowEmitter({
    startMs: Math.max(0, options.seekToMs ?? 0),
    windowMs: options.windowMs ?? DEFAULT_STREAMING_WINDOW_MS,
    firstWindowMs: options.firstWindowMs ?? DEFAULT_FIRST_WINDOW_MS,
    overlapMs: options.overlapMs ?? DEFAULT_STREAMING_OVERLAP_MS,
    maxRingDurationMs: options.maxRingDurationMs ?? DEFAULT_RING_BUFFER_MAX_DURATION_MS,
    signal: options.signal,
    onWindow: options.onWindow,
  });
}

function trimChannelsBeforeSample(channels: Float32Array[], skipFrames: number): Float32Array[] {
  if (skipFrames <= 0) return channels;
  return channels.map((ch) => ch.subarray(skipFrames));
}

/**
 * Tier 0：纯 JS 分块 DataView 读取 RIFF/WAVE 线性 PCM，绝不送入 WebCodecs AudioDecoder。
 */
export async function decodeWavStream(
  source: StreamingAudioSource,
  options: StreamingAudioDecodeOptions,
  knownHeader?: WavHeader,
): Promise<StreamingAudioDecodeResult> {
  if (options.signal?.aborted) {
    return {
      tier: 'fallback-playback',
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: 0,
      windowCount: 0,
      fallbackReason: 'aborted',
    };
  }
  const reader = createBoundedReader(source, options.signal, options.readRange);
  let header = knownHeader ?? null;
  if (!header) {
    const size = await reader.getSize();
    const probeEnd = size !== null ? Math.min(size, WAV_HEADER_PROBE_BYTES) : WAV_HEADER_PROBE_BYTES;
    const probeBytes = await reader.read(0, probeEnd);
    header = parseWavHeader(probeBytes, size ?? undefined);
  }
  if (!header) {
    return {
      tier: 'fallback-whole-file',
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: 0,
      windowCount: 0,
      fallbackReason: 'demux-error',
    };
  }
  const codec = `pcm-${header.encoding}`;
  if (isDriftExceeded(header.durationMs, options.expectedDurationMs)) {
    return {
      tier: 'fallback-whole-file',
      codec,
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: header.durationMs,
      windowCount: 0,
      fallbackReason: 'av-drift',
    };
  }

  const seekMs = Math.max(0, Math.min(header.durationMs, options.seekToMs ?? 0));
  const preRollStartMs = seekMs > 0 ? Math.max(0, seekMs - DEFAULT_SEEK_PRE_ROLL_MS) : 0;
  const startFrame = Math.floor((preRollStartMs / 1000) * header.sampleRate);
  const seekTargetFrame = Math.round((seekMs / 1000) * header.sampleRate);
  const dataEnd = header.dataOffset + header.dataSize;
  const requestedChunk = options.chunkBytes ?? WAV_STREAM_CHUNK_BYTES;
  const alignedChunkBytes = Math.max(
    header.blockAlign,
    Math.floor(requestedChunk / header.blockAlign) * header.blockAlign,
  );
  const resampler = new VideoAiStreamingResampler();
  const emitter = createWindowEmitter({ ...options, seekToMs: seekMs });

  let pos = header.dataOffset + startFrame * header.blockAlign;
  let cursorFrame = startFrame;
  while (pos < dataEnd) {
    if (options.signal?.aborted) {
      return {
        tier: 'fallback-playback',
        codec,
        sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
        durationMs: header.durationMs,
        windowCount: emitter.windowCount,
        fallbackReason: 'aborted',
      };
    }
    const end = Math.min(dataEnd, pos + alignedChunkBytes);
    const bytes = await reader.read(pos, end);
    if (bytes.byteLength < header.blockAlign) break;
    const rawChannels = decodePcmChunkToChannels(bytes, header);
    const chunkFrames = rawChannels[0].length;
    const chunkEndFrame = cursorFrame + chunkFrames;
    if (chunkEndFrame > seekTargetFrame) {
      const skip = Math.max(0, seekTargetFrame - cursorFrame);
      const trimmed = trimChannelsBeforeSample(rawChannels, skip);
      const mono = resampler.process(trimmed, header.sampleRate, STREAMING_AUDIO_SAMPLE_RATE);
      emitter.push(mono);
      await emitter.flushReady();
    }
    cursorFrame = chunkEndFrame;
    pos = end;
  }

  await emitter.flushFinal();
  return {
    tier: 'wav-pcm',
    codec,
    sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
    durationMs: header.durationMs,
    windowCount: emitter.windowCount,
  };
}

function readAudioDataChannels(audioData: AudioDataLike): Float32Array[] {
  const frames = audioData.numberOfFrames;
  const channelCount = audioData.numberOfChannels;
  try {
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < channelCount; ch += 1) {
      const buf = new Float32Array(frames);
      audioData.copyTo(buf, { planeIndex: ch, format: 'f32-planar' });
      channels.push(buf);
    }
    return channels;
  } catch {
    const interleaved = new Float32Array(frames * channelCount);
    audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
    const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
    for (let frame = 0; frame < frames; frame += 1) {
      const base = frame * channelCount;
      for (let ch = 0; ch < channelCount; ch += 1) {
        channels[ch][frame] = interleaved[base + ch];
      }
    }
    return channels;
  }
}

async function runTier2ChunkedDecode(
  codec: string | undefined,
  options: StreamingAudioDecodeOptions,
  fallbackReason: StreamingFallbackReason,
  fallbackTier: 'fallback-whole-file' | 'fallback-playback',
  errorMessage?: string,
): Promise<StreamingAudioDecodeResult> {
  const readSegment = options.readTier2Segment;
  if (!readSegment) {
    return {
      tier: fallbackTier,
      codec,
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: 0,
      windowCount: 0,
      fallbackReason,
      errorMessage,
    };
  }
  const decodeFn = options.decodeAudioData;
  if (!decodeFn) {
    return {
      tier: fallbackTier,
      codec,
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: 0,
      windowCount: 0,
      fallbackReason: 'decoder-unavailable',
      errorMessage,
    };
  }

  const resampler = new VideoAiStreamingResampler();
  const emitter = createWindowEmitter(options);
  let decodedDurationMs = 0;
  while (true) {
    if (options.signal?.aborted) {
      return {
        tier: 'fallback-playback',
        codec,
        sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
        durationMs: decodedDurationMs,
        windowCount: emitter.windowCount,
        fallbackReason: 'aborted',
      };
    }
    const segBytes = await readSegment(options.signal);
    if (!segBytes) break;
    const buffer = await decodeFn(toArrayBuffer(segBytes), options.signal);
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));
    decodedDurationMs += (buffer.length / buffer.sampleRate) * 1000;
    const mono = resampler.process(channels, buffer.sampleRate, STREAMING_AUDIO_SAMPLE_RATE);
    emitter.push(mono);
    await emitter.flushReady();
  }

  if (isDriftExceeded(decodedDurationMs, options.expectedDurationMs)) {
    return {
      tier: 'fallback-whole-file',
      codec,
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: decodedDurationMs,
      windowCount: emitter.windowCount,
      fallbackReason: 'av-drift',
    };
  }
  await emitter.flushFinal();
  return {
    tier: 'chunked-decode-audio-data',
    codec,
    sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
    durationMs: decodedDurationMs,
    windowCount: emitter.windowCount,
  };
}

function waitForDecoderDrain(
  decoder: AudioDecoderLike,
  signal: AbortSignal | undefined,
  registerWake: (wake: (() => void) | null) => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      decoder.ondequeue = null;
      registerWake(null);
      resolve();
    };
    const timer = setTimeout(finish, DECODE_QUEUE_POLL_INTERVAL_MS);
    registerWake(finish);
    decoder.ondequeue = finish;
    signal?.addEventListener('abort', finish, { once: true });
  });
}

async function decodeWithWebCodecs(
  track: InputAudioTrack,
  codec: string,
  decoderConfig: AudioDecoderConfig,
  metaDurationMs: number | null,
  options: StreamingAudioDecodeOptions,
): Promise<StreamingAudioDecodeResult> {
  const AudioDecoderCtor = options.audioDecoderCtor
    ?? (globalThis as { AudioDecoder?: AudioDecoderLikeCtor }).AudioDecoder;
  if (typeof AudioDecoderCtor !== 'function') {
    return runTier2ChunkedDecode(codec, options, 'decoder-unavailable', 'fallback-whole-file');
  }
  const support = await AudioDecoderCtor.isConfigSupported(decoderConfig);
  if (!support.supported) {
    return runTier2ChunkedDecode(codec, options, 'unsupported-codec', 'fallback-whole-file');
  }

  const seekSec = Math.max(0, (options.seekToMs ?? 0) / 1000);
  const preRollSec = seekSec > 0 ? Math.max(0, Number(await track.getPreRollDuration())) : 0;
  const decodeStartSec = Math.max(0, seekSec - preRollSec);
  const sink = new EncodedPacketSink(track);
  const startPacket = seekSec > 0
    ? ((await sink.getKeyPacket(decodeStartSec)) ?? (await sink.getFirstPacket()))
    : await sink.getFirstPacket();
  if (!startPacket) {
    return {
      tier: 'webcodecs',
      codec,
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: metaDurationMs ?? 0,
      windowCount: 0,
    };
  }

  const resampler = new VideoAiStreamingResampler();
  const emitter = createWindowEmitter(options);
  const maxQueueSize = Math.max(1, Math.floor(options.maxDecodeQueueSize ?? DEFAULT_MAX_DECODE_QUEUE_SIZE));
  let decoderError: string | null = null;
  let emittedValidSamples = false;
  let maxDecodedEndMs = 0;
  let wakeDequeue: (() => void) | null = null;

  const createAbortedResult = (): StreamingAudioDecodeResult => ({
    tier: 'fallback-playback',
    codec,
    sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
    durationMs: maxDecodedEndMs,
    windowCount: emitter.windowCount,
    fallbackReason: 'aborted',
  });

  const decoder = new AudioDecoderCtor({
    output: (audioData) => {
      try {
        const frameStartSec = audioData.timestamp / 1_000_000;
        const frameEndSec = frameStartSec + audioData.numberOfFrames / audioData.sampleRate;
        if (frameEndSec <= seekSec) return;
        const rawChannels = readAudioDataChannels(audioData);
        const skipFrames = frameStartSec < seekSec
          ? Math.ceil((seekSec - frameStartSec) * audioData.sampleRate)
          : 0;
        const trimmed = trimChannelsBeforeSample(rawChannels, skipFrames);
        const mono = resampler.process(trimmed, audioData.sampleRate, STREAMING_AUDIO_SAMPLE_RATE);
        emittedValidSamples = true;
        maxDecodedEndMs = Math.max(maxDecodedEndMs, frameEndSec * 1000);
        emitter.push(mono);
      } finally {
        audioData.close();
      }
    },
    error: (err) => {
      decoderError = toErrorMessage(err);
      wakeDequeue?.();
    },
  });

  try {
    let configured = false;
    try {
      decoder.configure(decoderConfig);
      configured = true;
    } catch (err) {
      decoderError = toErrorMessage(err);
    }
    if (configured) {
      for await (const packet of sink.packets(startPacket)) {
        if (options.signal?.aborted) {
          return createAbortedResult();
        }
        if (decoderError !== null) break;
        const readQueueSize = () => decoder.decodeQueueSize ?? 0;
        while (decoderError === null) {
          if (readQueueSize() < maxQueueSize && !emitter.hasHighWaterPressure) break;
          await emitter.flushReady();
          if (options.signal?.aborted) {
            return createAbortedResult();
          }
          if (decoderError !== null) break;
          if (readQueueSize() < maxQueueSize && !emitter.hasHighWaterPressure) break;
          await waitForDecoderDrain(decoder, options.signal, (wake) => { wakeDequeue = wake; });
          if (options.signal?.aborted) {
            return createAbortedResult();
          }
        }
        if (decoderError !== null) break;
        try {
          decoder.decode(packet.toEncodedAudioChunk());
        } catch (err) {
          decoderError = toErrorMessage(err);
          break;
        }
        await emitter.flushReady();
      }
      if (decoderError === null && !options.signal?.aborted) {
        try {
          await decoder.flush();
        } catch (err) {
          decoderError = toErrorMessage(err);
        }
      }
    }
  } finally {
    wakeDequeue = null;
    decoder.ondequeue = null;
    if (decoder.state !== 'closed') {
      decoder.close();
    }
    if (decoderError !== null || options.signal?.aborted) {
      emitter.clear();
    }
  }

  if (options.signal?.aborted) {
    return createAbortedResult();
  }

  if (decoderError !== null) {
    if (!emittedValidSamples) {
      return runTier2ChunkedDecode(codec, options, 'decoder-error', 'fallback-whole-file', decoderError);
    }
    return {
      tier: 'fallback-playback',
      codec,
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: maxDecodedEndMs,
      windowCount: emitter.windowCount,
      fallbackReason: 'decoder-error',
      errorMessage: decoderError,
    };
  }

  const finalDurationMs = Math.max(metaDurationMs ?? 0, maxDecodedEndMs);
  if (isDriftExceeded(finalDurationMs, options.expectedDurationMs)) {
    return {
      tier: 'fallback-whole-file',
      codec,
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: finalDurationMs,
      windowCount: emitter.windowCount,
      fallbackReason: 'av-drift',
    };
  }
  await emitter.flushFinal();
  return {
    tier: 'webcodecs',
    codec,
    sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
    durationMs: finalDurationMs,
    windowCount: emitter.windowCount,
  };
}

/**
 * 四级零回归流式音频解码入口：
 * Tier 0 (纯 JS WAV/PCM) -> Tier 1 (WebCodecs AudioDecoder) -> Tier 2 (分段 decodeAudioData) -> Tier 3 (显式回退)。
 */
export async function streamDecodedAudioWindows(
  source: StreamingAudioSource,
  options: StreamingAudioDecodeOptions,
): Promise<StreamingAudioDecodeResult> {
  if (options.signal?.aborted) {
    return {
      tier: 'fallback-playback',
      sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
      durationMs: 0,
      windowCount: 0,
      fallbackReason: 'aborted',
    };
  }

  const input = new Input({ source: createMediabunnySource(source), formats: READ_ONLY_FORMATS });
  try {
    let format;
    try {
      format = await input.getFormat();
    } catch (err) {
      return runTier2ChunkedDecode(undefined, options, 'demux-error', 'fallback-whole-file', toErrorMessage(err));
    }
    if (format === WAVE) {
      input.dispose();
      return decodeWavStream(source, options);
    }

    const track = await input.getPrimaryAudioTrack();
    if (!track) {
      return {
        tier: 'fallback-playback',
        sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
        durationMs: 0,
        windowCount: 0,
        fallbackReason: 'no-audio-track',
      };
    }

    const codec = (await track.getCodec()) ?? undefined;
    if (codec?.startsWith('pcm-')) {
      return runTier2ChunkedDecode(codec, options, 'unsupported-codec', 'fallback-whole-file');
    }
    if (isSafariFlacBypass(codec, options.userAgent)) {
      return runTier2ChunkedDecode(codec, options, 'safari-flac-bypass', 'fallback-whole-file');
    }
    const decoderConfig = await track.getDecoderConfig();
    if (!codec || !decoderConfig) {
      return runTier2ChunkedDecode(codec, options, 'unsupported-codec', 'fallback-whole-file');
    }

    const metaDurationSec = await input.getDurationFromMetadata([track], { skipLiveWait: true });
    const metaDurationMs = metaDurationSec !== null && Number.isFinite(metaDurationSec) && metaDurationSec >= 0
      ? metaDurationSec * 1000
      : null;
    if (metaDurationMs !== null && isDriftExceeded(metaDurationMs, options.expectedDurationMs)) {
      return {
        tier: 'fallback-whole-file',
        codec,
        sampleRate: STREAMING_AUDIO_SAMPLE_RATE,
        durationMs: metaDurationMs,
        windowCount: 0,
        fallbackReason: 'av-drift',
      };
    }
    return await decodeWithWebCodecs(track, codec, decoderConfig, metaDurationMs, options);
  } finally {
    if (!input.disposed) input.dispose();
  }
}

/* ---------------- Soft-Subtitle Probing (MP4 + Matroska/WebM) ---------------- */

interface BoxHeader {
  type: string;
  contentOffset: number;
  endOffset: number;
}

function readBoxHeader(bytes: Uint8Array, offset: number, limit: number): BoxHeader | null {
  if (offset + 8 > limit || offset + 8 > bytes.byteLength) return null;
  let size = readU32Be(bytes, offset);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > limit || offset + 16 > bytes.byteLength) return null;
    size = readU64Be(bytes, offset + 8);
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerSize || offset + size > limit) return null;
  return {
    type: readFourCc(bytes, offset + 4),
    contentOffset: offset + headerSize,
    endOffset: offset + size,
  };
}

function findChildBox(bytes: Uint8Array, start: number, end: number, targetType: string): BoxHeader | null {
  let offset = start;
  while (offset + 8 <= end) {
    const box = readBoxHeader(bytes, offset, end);
    if (!box) return null;
    if (box.type === targetType) return box;
    offset = box.endOffset;
  }
  return null;
}

function decodeIso639Packed(packed: number): string | undefined {
  const c1 = ((packed >> 10) & 0x1f) + 0x60;
  const c2 = ((packed >> 5) & 0x1f) + 0x60;
  const c3 = (packed & 0x1f) + 0x60;
  const lang = String.fromCharCode(c1, c2, c3);
  return lang === 'und' ? undefined : lang;
}

function parseMp4SubtitleTrack(moov: Uint8Array, moovContentOffset: number, trak: BoxHeader): {
  codec: string;
  language?: string;
  timescale: number;
  editOffsetSec: number;
  sampleDurations: number[];
  sampleSizes: number[];
  chunkOffsets: number[];
  stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }>;
} | null {
  const mdia = findChildBox(moov, trak.contentOffset, trak.endOffset, 'mdia');
  if (!mdia) return null;
  const hdlr = findChildBox(moov, mdia.contentOffset, mdia.endOffset, 'hdlr');
  if (!hdlr || hdlr.endOffset - hdlr.contentOffset < 12) return null;
  const handler = readFourCc(moov, hdlr.contentOffset + 8);
  if (handler !== 'sbtl' && handler !== 'subt' && handler !== 'text') return null;

  const minf = findChildBox(moov, mdia.contentOffset, mdia.endOffset, 'minf');
  if (!minf) return null;
  const stbl = findChildBox(moov, minf.contentOffset, minf.endOffset, 'stbl');
  if (!stbl) return null;
  const stsd = findChildBox(moov, stbl.contentOffset, stbl.endOffset, 'stsd');
  if (!stsd || stsd.endOffset - stsd.contentOffset < 16) return null;
  const codec = readFourCc(moov, stsd.contentOffset + 12);
  if (!TEXT_MP4_SUBTITLE_CODECS.has(codec)) return null;

  const mdhd = findChildBox(moov, mdia.contentOffset, mdia.endOffset, 'mdhd');
  if (!mdhd) return null;
  const mdhdVersion = moov[mdhd.contentOffset];
  const mdhdMinLen = mdhdVersion === 1 ? 34 : 22;
  if (mdhd.endOffset - mdhd.contentOffset < mdhdMinLen) return null;
  const timescale = readU32Be(moov, mdhd.contentOffset + (mdhdVersion === 1 ? 20 : 12));
  const langPacked = readU16Be(moov, mdhd.contentOffset + (mdhdVersion === 1 ? 32 : 20));
  if (timescale <= 0) return null;

  const edts = findChildBox(moov, trak.contentOffset, trak.endOffset, 'edts');
  const elst = edts ? findChildBox(moov, edts.contentOffset, edts.endOffset, 'elst') : null;
  let editOffsetSec = 0;
  if (elst && elst.endOffset - elst.contentOffset >= 12) {
    const version = moov[elst.contentOffset];
    const count = readU32Be(moov, elst.contentOffset + 4);
    const entrySize = version === 1 ? 20 : 12;
    const entryOffset = elst.contentOffset + 8;
    if (count > 0 && entryOffset + entrySize <= elst.endOffset) {
      const mvhd = findChildBox(moov, moovContentOffset, moov.byteLength, 'mvhd');
      const mvhdVersion = mvhd && mvhd.contentOffset < mvhd.endOffset ? moov[mvhd.contentOffset] : 0;
      const mvhdTsOffset = mvhdVersion === 1 ? 20 : 12;
      const movieTimescale = mvhd && mvhd.contentOffset + mvhdTsOffset + 4 <= mvhd.endOffset
        ? readU32Be(moov, mvhd.contentOffset + mvhdTsOffset)
        : timescale;
      if (movieTimescale <= 0) return null;
      const segDur = version === 1 ? readU64Be(moov, entryOffset) : readU32Be(moov, entryOffset);
      const mediaTime = version === 1
        ? (readI32Be(moov, entryOffset + 8) < 0 ? -1 : readU32Be(moov, entryOffset + 12))
        : readI32Be(moov, entryOffset + 4);
      editOffsetSec = mediaTime < 0 ? segDur / movieTimescale : -mediaTime / timescale;
    }
  }

  const stts = findChildBox(moov, stbl.contentOffset, stbl.endOffset, 'stts');
  const stsz = findChildBox(moov, stbl.contentOffset, stbl.endOffset, 'stsz');
  const stsc = findChildBox(moov, stbl.contentOffset, stbl.endOffset, 'stsc');
  const stco = findChildBox(moov, stbl.contentOffset, stbl.endOffset, 'stco');
  const co64 = stco ? null : findChildBox(moov, stbl.contentOffset, stbl.endOffset, 'co64');
  if (!stts || !stsz || !stsc || (!stco && !co64)) return null;
  if (stts.endOffset - stts.contentOffset < 8
    || stsz.endOffset - stsz.contentOffset < 12
    || stsc.endOffset - stsc.contentOffset < 8) {
    return null;
  }

  const sampleDurations: number[] = [];
  const sttsCount = readU32Be(moov, stts.contentOffset + 4);
  for (let i = 0; i < sttsCount; i += 1) {
    const entryOffset = stts.contentOffset + 8 + i * 8;
    if (entryOffset + 8 > stts.endOffset) return null;
    const entryCount = readU32Be(moov, entryOffset);
    const delta = readU32Be(moov, entryOffset + 4);
    if (entryCount > MAX_SUBTITLE_SAMPLES - sampleDurations.length) return null;
    for (let j = 0; j < entryCount; j += 1) sampleDurations.push(delta);
  }

  const defaultSize = readU32Be(moov, stsz.contentOffset + 4);
  const sampleCount = readU32Be(moov, stsz.contentOffset + 8);
  if (sampleCount > MAX_SUBTITLE_SAMPLES) return null;
  const sampleSizes: number[] = [];
  for (let i = 0; i < sampleCount; i += 1) {
    if (defaultSize > 0) {
      sampleSizes.push(defaultSize);
    } else {
      const sizeOffset = stsz.contentOffset + 12 + i * 4;
      if (sizeOffset + 4 > stsz.endOffset) return null;
      sampleSizes.push(readU32Be(moov, sizeOffset));
    }
  }

  const stscCount = readU32Be(moov, stsc.contentOffset + 4);
  if (stscCount > MAX_SUBTITLE_SAMPLES) return null;
  const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  for (let i = 0; i < stscCount; i += 1) {
    const entryOffset = stsc.contentOffset + 8 + i * 12;
    if (entryOffset + 12 > stsc.endOffset) return null;
    stscEntries.push({
      firstChunk: readU32Be(moov, entryOffset),
      samplesPerChunk: readU32Be(moov, entryOffset + 4),
    });
  }

  const chunkOffsets: number[] = [];
  const offsetBox = stco ?? co64!;
  if (offsetBox.endOffset - offsetBox.contentOffset < 8) return null;
  const offsetCount = readU32Be(moov, offsetBox.contentOffset + 4);
  if (offsetCount > MAX_SUBTITLE_SAMPLES) return null;
  const entryWidth = stco ? 4 : 8;
  for (let i = 0; i < offsetCount; i += 1) {
    const entryOffset = offsetBox.contentOffset + 8 + i * entryWidth;
    if (entryOffset + entryWidth > offsetBox.endOffset) return null;
    chunkOffsets.push(stco ? readU32Be(moov, entryOffset) : readU64Be(moov, entryOffset));
  }

  return {
    codec,
    language: decodeIso639Packed(langPacked),
    timescale,
    editOffsetSec,
    sampleDurations,
    sampleSizes,
    chunkOffsets,
    stscEntries,
  };
}

function parseMp4SampleText(codec: string, sample: Uint8Array): string {
  if (codec === 'tx3g' || codec === 'text') {
    if (sample.byteLength < 2) return '';
    const textLen = readU16Be(sample, 0);
    return UTF8_DECODER.decode(sample.subarray(2, Math.min(sample.byteLength, 2 + textLen))).trim();
  }
  if (codec === 'wvtt') {
    const vttc = findChildBox(sample, 0, sample.byteLength, 'vttc');
    const payl = vttc ? findChildBox(sample, vttc.contentOffset, vttc.endOffset, 'payl') : null;
    return payl ? UTF8_DECODER.decode(sample.subarray(payl.contentOffset, payl.endOffset)).trim() : '';
  }
  const xml = UTF8_DECODER.decode(sample);
  const stripped = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return stripped;
}

async function probeMp4Subtitles(reader: BoundedReader, fileSize: number): Promise<EmbeddedSubtitleTrackResult | null> {
  let offset = 0;
  let moovBytes: Uint8Array | null = null;
  for (let i = 0; i < MAX_CONTAINER_SCAN_ITEMS && offset + 8 <= fileSize; i += 1) {
    const headerBuf = await reader.read(offset, Math.min(fileSize, offset + 16));
    const header = readBoxHeader(headerBuf, 0, headerBuf.byteLength + Math.max(0, fileSize - offset - headerBuf.byteLength));
    if (!header) break;
    const boxSize = header.endOffset - 0;
    if (header.type === 'moov') {
      if (boxSize > MAX_SUBTITLE_BOX_BYTES) return null;
      moovBytes = await reader.read(offset, offset + boxSize);
      break;
    }
    offset += boxSize;
  }
  if (!moovBytes) return null;
  const moovHeader = readBoxHeader(moovBytes, 0, moovBytes.byteLength);
  if (!moovHeader) return null;

  let trakOffset = moovHeader.contentOffset;
  while (trakOffset + 8 <= moovHeader.endOffset) {
    const trak = readBoxHeader(moovBytes, trakOffset, moovHeader.endOffset);
    if (!trak) break;
    trakOffset = trak.endOffset;
    if (trak.type !== 'trak') continue;
    const parsed = parseMp4SubtitleTrack(moovBytes, moovHeader.contentOffset, trak);
    if (!parsed) continue;

    const cues: EmbeddedSubtitleCue[] = [];
    let sampleIndex = 0;
    let timeTicks = 0;
    let bytesRead = 0;
    for (let chunkIdx = 0; chunkIdx < parsed.chunkOffsets.length; chunkIdx += 1) {
      const chunkNum = chunkIdx + 1;
      let samplesPerChunk = 1;
      for (const entry of parsed.stscEntries) {
        if (entry.firstChunk <= chunkNum) samplesPerChunk = entry.samplesPerChunk;
      }
      let filePos = parsed.chunkOffsets[chunkIdx];
      for (let s = 0; s < samplesPerChunk && sampleIndex < parsed.sampleSizes.length; s += 1) {
        const size = parsed.sampleSizes[sampleIndex];
        const duration = parsed.sampleDurations[sampleIndex] ?? 0;
        const startMs = Math.max(0, ((timeTicks / parsed.timescale) + parsed.editOffsetSec) * 1000);
        const endMs = Math.max(startMs, (((timeTicks + duration) / parsed.timescale) + parsed.editOffsetSec) * 1000);
        if (size > 0 && bytesRead + size <= MAX_SUBTITLE_PAYLOAD_BYTES) {
          const sample = await reader.read(filePos, filePos + size);
          bytesRead += size;
          const text = parseMp4SampleText(parsed.codec, sample);
          if (text) cues.push({ startMs, endMs, text });
        }
        filePos += size;
        timeTicks += duration;
        sampleIndex += 1;
      }
    }
    if (cues.length > 0) {
      return { language: parsed.language, codec: parsed.codec, cues };
    }
  }
  return null;
}

interface EbmlHeader {
  id: number;
  dataOffset: number;
  endOffset: number;
  unknownSize: boolean;
}

function readEbmlVint(bytes: Uint8Array, offset: number, maskLeadingBit: boolean): { value: number; length: number; unknown: boolean } | null {
  if (offset >= bytes.byteLength) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (offset + length > bytes.byteLength) return null;
  let value = maskLeadingBit ? first & (mask - 1) : first;
  let allOnes = maskLeadingBit ? value === mask - 1 : false;
  for (let i = 1; i < length; i += 1) {
    const byte = bytes[offset + i];
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: allOnes };
}

function readEbmlHeader(bytes: Uint8Array, offset: number, limit: number): EbmlHeader | null {
  if (offset >= limit) return null;
  const idVint = readEbmlVint(bytes, offset, false);
  if (!idVint) return null;
  const sizeVint = readEbmlVint(bytes, offset + idVint.length, true);
  if (!sizeVint) return null;
  const dataOffset = offset + idVint.length + sizeVint.length;
  const endOffset = sizeVint.unknown ? limit : Math.min(limit, dataOffset + sizeVint.value);
  return { id: idVint.value, dataOffset, endOffset, unknownSize: sizeVint.unknown };
}

function readEbmlUint(bytes: Uint8Array, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i += 1) {
    value = value * 256 + bytes[i];
  }
  return value;
}

function decodeAssPayload(raw: string): string {
  const parts = raw.split(',');
  const text = parts.length > 8 ? parts.slice(8).join(',') : raw;
  return text.replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').trim();
}

function parseMkvBlockPayload(
  bytes: Uint8Array,
  start: number,
  end: number,
  trackMap: Map<number, { codec: string; language?: string }>,
): { trackNumber: number; relTimestamp: number; text: string; codec: string; language?: string } | null {
  const slice = bytes.subarray(start, end);
  const trackVint = readEbmlVint(slice, 0, true);
  if (!trackVint || trackVint.length + 3 > slice.byteLength) return null;
  const trackInfo = trackMap.get(trackVint.value);
  if (!trackInfo) return null;
  const relTimestamp = readI16Be(slice, trackVint.length);
  const rawText = UTF8_DECODER.decode(slice.subarray(trackVint.length + 3)).trim();
  const text = trackInfo.codec === 'S_TEXT/ASS' || trackInfo.codec === 'S_TEXT/SSA'
    ? decodeAssPayload(rawText)
    : rawText;
  if (!text) return null;
  return { trackNumber: trackVint.value, relTimestamp, text, codec: trackInfo.codec, language: trackInfo.language };
}

function parseMkvTracks(bytes: Uint8Array, start: number, end: number): Map<number, { codec: string; language?: string }> {
  const map = new Map<number, { codec: string; language?: string }>();
  let pos = start;
  while (pos < end) {
    const entry = readEbmlHeader(bytes, pos, end);
    if (!entry) break;
    pos = entry.endOffset;
    if (entry.id !== 0xae) continue;
    let trackNumber = 0;
    let trackType = 0;
    let codec = '';
    let language: string | undefined;
    let inner = entry.dataOffset;
    while (inner < entry.endOffset) {
      const child = readEbmlHeader(bytes, inner, entry.endOffset);
      if (!child) break;
      inner = child.endOffset;
      if (child.id === 0xd7) trackNumber = readEbmlUint(bytes, child.dataOffset, child.endOffset);
      else if (child.id === 0x83) trackType = readEbmlUint(bytes, child.dataOffset, child.endOffset);
      else if (child.id === 0x86) codec = ASCII_DECODER.decode(bytes.subarray(child.dataOffset, child.endOffset));
      else if (child.id === 0x22b59c || child.id === 0x22b59d) {
        const value = ASCII_DECODER.decode(bytes.subarray(child.dataOffset, child.endOffset));
        if (value !== 'und') language = value;
      }
    }
    if (trackType === 17 && trackNumber > 0 && TEXT_MKV_SUBTITLE_CODECS.has(codec)) {
      map.set(trackNumber, { codec, language });
    }
  }
  return map;
}

async function probeMkvSubtitles(reader: BoundedReader, fileSize: number): Promise<EmbeddedSubtitleTrackResult | null> {
  const headerProbe = await reader.read(0, Math.min(fileSize, 64));
  const ebml = readEbmlHeader(headerProbe, 0, headerProbe.byteLength);
  if (!ebml || ebml.id !== 0x1a45dfa3) return null;
  const segHeader = readEbmlHeader(headerProbe, ebml.endOffset, fileSize);
  if (!segHeader || segHeader.id !== 0x18538067) return null;
  const segmentEnd = segHeader.unknownSize ? fileSize : Math.min(fileSize, segHeader.endOffset);
  const scanLimit = Math.min(segmentEnd, segHeader.dataOffset + MAX_MKV_CLUSTER_SCAN_BYTES);

  let timestampScaleNs = 1_000_000;
  let trackMap = new Map<number, { codec: string; language?: string }>();
  const cues: EmbeddedSubtitleCue[] = [];
  let chosenMeta: { codec: string; language?: string } | null = null;
  let pos = segHeader.dataOffset;
  let clusterBytesRead = 0;
  const readBudgeted = async (start: number, end: number): Promise<Uint8Array | null> => {
    const len = Math.max(0, end - start);
    if (clusterBytesRead + len > MAX_MKV_CLUSTER_SCAN_BYTES) return null;
    clusterBytesRead += len;
    return reader.read(start, end);
  };

  for (let i = 0; i < MAX_CONTAINER_SCAN_ITEMS && pos < scanLimit; i += 1) {
    const peek = await reader.read(pos, Math.min(fileSize, pos + 16));
    const el = readEbmlHeader(peek, 0, peek.byteLength + Math.max(0, fileSize - pos - peek.byteLength));
    if (!el) break;
    const elemSize = el.endOffset;
    if (el.id === 0x1549a966) {
      if (elemSize > MAX_SUBTITLE_BOX_BYTES) return null;
      const info = await reader.read(pos + el.dataOffset, Math.min(fileSize, pos + elemSize));
      let inner = 0;
      while (inner < info.byteLength) {
        const child = readEbmlHeader(info, inner, info.byteLength);
        if (!child) break;
        inner = child.endOffset;
        if (child.id === 0x2ad7b1) timestampScaleNs = readEbmlUint(info, child.dataOffset, child.endOffset);
      }
    } else if (el.id === 0x1654ae6b) {
      if (elemSize > MAX_SUBTITLE_BOX_BYTES) return null;
      const tracks = await reader.read(pos + el.dataOffset, Math.min(fileSize, pos + elemSize));
      trackMap = parseMkvTracks(tracks, 0, tracks.byteLength);
    } else if (el.id === 0x1f43b675) {
      if (trackMap.size === 0) return null;
      let clusterTs = 0;
      const clusterEnd = Math.min(fileSize, pos + elemSize);
      let innerPos = pos + el.dataOffset;
      let clusterChildren = 0;
      while (innerPos < clusterEnd && clusterChildren < MAX_MKV_CLUSTER_CHILDREN && clusterBytesRead < MAX_MKV_CLUSTER_SCAN_BYTES) {
        clusterChildren += 1;
        const cPeek = await reader.read(innerPos, Math.min(clusterEnd, innerPos + 32));
        clusterBytesRead += cPeek.byteLength;
        const child = readEbmlHeader(cPeek, 0, Math.max(cPeek.byteLength, clusterEnd - innerPos));
        if (!child) break;
        const absData = innerPos + child.dataOffset;
        const absEnd = Math.min(clusterEnd, innerPos + child.endOffset);
        innerPos = absEnd;
        const payloadLen = absEnd - absData;
        let targetKind: 'ts' | 'block' | 'group' | null = null;
        if (child.id === 0xe7) {
          targetKind = 'ts';
        } else if (child.id === 0xa3) {
          const trackVint = readEbmlVint(cPeek, child.dataOffset, true);
          if (!trackVint || !trackMap.has(trackVint.value) || payloadLen > MAX_SUBTITLE_PAYLOAD_BYTES) continue;
          targetKind = 'block';
        } else if (child.id === 0xa0 && payloadLen <= MAX_SUBTITLE_PAYLOAD_BYTES) {
          const grpPeek = readEbmlHeader(cPeek, child.dataOffset, cPeek.byteLength);
          if (grpPeek && grpPeek.id === 0xa1) {
            const trackVint = readEbmlVint(cPeek, grpPeek.dataOffset, true);
            if (trackVint && !trackMap.has(trackVint.value)) continue;
          }
          targetKind = 'group';
        }
        if (!targetKind) continue;
        const data = await readBudgeted(absData, absEnd);
        if (!data) break;
        if (targetKind === 'ts') {
          clusterTs = readEbmlUint(data, 0, data.byteLength);
        } else if (targetKind === 'block') {
          const parsed = parseMkvBlockPayload(data, 0, data.byteLength, trackMap);
          if (parsed) {
            const startMs = Math.max(0, ((clusterTs + parsed.relTimestamp) * timestampScaleNs) / 1_000_000);
            cues.push({ startMs, endMs: startMs + 2000, text: parsed.text });
            chosenMeta ??= { codec: parsed.codec, language: parsed.language };
          }
        } else {
          let blockParsed: ReturnType<typeof parseMkvBlockPayload> = null;
          let blockDurTicks = 0;
          let grpPos = 0;
          while (grpPos < data.byteLength) {
            const gChild = readEbmlHeader(data, grpPos, data.byteLength);
            if (!gChild) break;
            grpPos = gChild.endOffset;
            if (gChild.id === 0xa1) {
              blockParsed = parseMkvBlockPayload(data, gChild.dataOffset, gChild.endOffset, trackMap);
            } else if (gChild.id === 0x9b) {
              blockDurTicks = readEbmlUint(data, gChild.dataOffset, gChild.endOffset);
            }
          }
          if (blockParsed) {
            const startMs = Math.max(0, ((clusterTs + blockParsed.relTimestamp) * timestampScaleNs) / 1_000_000);
            const durMs = blockDurTicks > 0 ? (blockDurTicks * timestampScaleNs) / 1_000_000 : 2000;
            cues.push({ startMs, endMs: startMs + durMs, text: blockParsed.text });
            chosenMeta ??= { codec: blockParsed.codec, language: blockParsed.language };
          }
        }
      }
    }
    pos += elemSize;
  }

  return cues.length > 0 && chosenMeta
    ? { language: chosenMeta.language, codec: chosenMeta.codec, cues }
    : null;
}

/**
 * 在不触发 ASR 计算的前提下有界探测 MP4 / Matroska / WebM 内嵌文本软字幕轨。
 * 注：mediabunny@1.66.8 的解复用器仅保留 video/audio 轨，此处直接以有界 Range 切片解析字幕盒/EBML。
 */
export async function probeEmbeddedSubtitleTracks(
  source: StreamingAudioSource,
  options?: { signal?: AbortSignal; readRange?: RangeReader; totalSize?: number },
): Promise<EmbeddedSubtitleTrackResult | null> {
  if (options?.signal?.aborted) throw createAbortError();
  const reader = createBoundedReader(source, options?.signal, options?.readRange);
  const magic = await reader.read(0, 16);
  if (magic.byteLength < 12) return null;

  const size = (await reader.getSize()) ?? options?.totalSize ?? (options?.readRange ? MAX_MKV_CLUSTER_SCAN_BYTES : magic.byteLength);
  const isEbml = magic[0] === 0x1a && magic[1] === 0x45 && magic[2] === 0xdf && magic[3] === 0xa3;
  if (isEbml) {
    return probeMkvSubtitles(reader, size);
  }
  const topType = readFourCc(magic, 4);
  if (topType === 'ftyp' || topType === 'moov' || topType === 'free' || topType === 'mdat' || topType === 'styp') {
    return probeMp4Subtitles(reader, size);
  }
  return null;
}
