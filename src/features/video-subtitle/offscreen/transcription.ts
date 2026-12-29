/**
 * @file src/features/video-subtitle/offscreen/transcription.ts
 * 文件职责：在 Offscreen Document 中串行调度视频 Whisper Worker、PCM 解码和模型预热。
 * 主要内容：复用共享并行预算及排队任务代次保护，管理单待处理转写、prepare 去重、模型切换、会话级粘性设备偏好（WebGPU 失败或确认单线程 WASM 后粘滞到 WASM，使用完整超时并跳过冗余音频副本）、规范 Base64 查表直解 PCM16、GPU 生命周期失败后的单次 CPU 重建、超时终止、首窗等待的有界预热租期、取消清理、显式页面卸载释放与按设备内存安排的空闲释放，兼容解码返回后先检查会话归属再读取 PCM；透传实际语言检测诊断，预下载时校验本次来源偏好，并把字节及连接状态交给调用方。
 * 模块边界：只编排 Offscreen/Worker 资源，收到未知载荷先经共享 Worker 协议校验；不解析字幕时间轴，也不管理后台 tab owner。
 */
import {withLocalInferenceBudget} from '@/src/shared/onnx/resources';
import {localModelIdleMs, sharedLocalModelResidency} from '@/src/shared/onnx/modelResidency';
import {
  createWorkerLifecycleError,
  isWorkerLifecycleError,
  resolveExtensionAssetUrl,
  toWorkerError,
} from '@/src/shared/onnx/workerHelpers';
import {
  isSenseVoiceSupportedLanguage,
  normalizeVideoLocalTranscriptionModel,
  getVideoLocalTranscriptionWorkerTimeoutMs,
  VIDEO_LOCAL_TRANSCRIPTION_MODELS,
  normalizeVideoAiRecognitionMetadata,
  resampleToWhisperAudio,
  LOCAL_MEDIA_BINARY_CHANNEL_NAME,
  type LocalMediaBinaryChannelMessage,
  type VideoLocalTranscriptionModel,
} from '@/src/features/video-subtitle/transcription';
import {getCachedWebGpuAdapterProbe} from '@/src/shared/onnx/webgpu';
import { cacheVideoAiModelFiles, readCachedVideoAiModelState, removeVideoAiModelFiles } from './modelCache';
import type {DownloadProgress} from '@/src/core/download/progress';
import type {ModelSourcePreference} from '@/src/platform/http/modelDownloads';
import type {VideoPreparationResult, VideoTranscriptionCancelReason, VideoTranscriptionResult, VideoTranscriptionSegment} from '@/src/core/messaging/video';
import {readWorkerRequestId} from '@/src/core/messaging/validation';
import {parseVideoWorkerResponse, type VideoWorkerRequest as WorkerRequest, type VideoWorkerResponse as WorkerResponse} from '../workerProtocol';

export type LocalVideoTranscriptionSegment = VideoTranscriptionSegment;
export interface LocalVideoTranscriptionResult extends VideoTranscriptionResult {
  text: string;
  segments: LocalVideoTranscriptionSegment[];
  model: string;
}
export type LocalVideoTranscriptionPreparation = VideoPreparationResult;
export type LocalVideoTranscriptionCancelReason = VideoTranscriptionCancelReason;

export interface LocalVideoTranscriptionRequest {
  streamId?: string;
  audioBase64?: string;
  audioPcm16Base64?: string;
  audioPcm16?: Int16Array;
  audioFloat32?: Float32Array;
  model?: unknown;
  sourceLanguage?: string;
}
export {LOCAL_MEDIA_BINARY_CHANNEL_NAME, type LocalMediaBinaryChannelMessage};

interface PendingWorkerRequest {
  type: WorkerRequest['type'];
  resolve: (response: WorkerResponse) => void;
  reject: (error: unknown) => void;
  timeout: number;
}

interface PendingTranscriptionJob {
  request: LocalVideoTranscriptionRequest;
  resolve: (result: LocalVideoTranscriptionResult) => void;
  reject: (error: unknown) => void;
}

interface PendingPrepareJob {
  model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>;
  keepWarm: boolean;
  streamId: string;
  progressListeners: Set<(progress: DownloadProgress, options?: {force?: boolean}) => void>;
  lastProgress?: DownloadProgress;
  preference: ModelSourcePreference;
  customMirrorUrl?: string;
  abortController: AbortController;
  resolve: (result: LocalVideoTranscriptionPreparation) => void;
  reject: (error: unknown) => void;
}

// 覆盖 X 的 5 秒媒体发现、60 秒独立读取和 8 秒解码，首窗提交即消费。
const MODEL_FIRST_AUDIO_WARM_LEASE_MS = 90_000;
const MAX_WHISPER_AUDIO_SECONDS = 30;
const MODEL_PREPARE_TIMEOUT_MS = 120_000;
const AUDIO_DECODE_TIMEOUT_MS = 8_000;

let transcriptionWorker: Worker | null = null;
let transcriptionWorkerModel: ReturnType<typeof normalizeVideoLocalTranscriptionModel> | '' = '';
let workerRequestId = 0;
const pendingWorkerRequests = new Map<number, PendingWorkerRequest>();
let decodeAudioContext: AudioContext | null = null;
let queueRunning = false;
let removingModel = false;
let workerDisposing = false;
let pendingTranscription: PendingTranscriptionJob | null = null;
const pendingPrepare: PendingPrepareJob[] = [];
const pendingPrepareEntries = new Map<string, {promise: Promise<LocalVideoTranscriptionPreparation>; job: PendingPrepareJob}>();
let activePrepareJob: PendingPrepareJob | null = null;
let idleDisposeTimer: number | undefined;
let firstAudioWarmLease: {streamId: string; deadlineAt: number} | null = null;
let activeStreamId = '';
let workerGeneration = 0;
let currentTranscriptionStreamId = '';
let transcriptionCancellationVersion = 0;
let preferredDevice: 'auto' | 'wasm' = 'auto';
let forceSingleThreadWasm = false;
let confirmedBackend: 'webgpu' | 'wasm' | undefined;
let leasedStreamId = '';
const wasmThreadErrors = new WeakSet<Error>();

function isWasmThreadError(error: unknown): boolean {
  if (error instanceof Error && wasmThreadErrors.has(error)) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /pthread|sharedarraybuffer|worker thread|failed to spawn thread|wasm.*thread|could not create.*thread|thread creation/i.test(message);
}

function ensureStreamResidencyLease(streamId: string): void {
  leasedStreamId = streamId;
  // offscreen/transcription 自身持有唯一的 idleDisposeTimer，到期/完成/取消/卸载都会显式释放租约；此处不再叠建重复定时器。
  sharedLocalModelResidency.acquireLease('video-transcription', streamId, {timeoutMs: 0});
}

function releaseStreamResidencyLease(): void {
  if (!leasedStreamId) return;
  const id = leasedStreamId;
  leasedStreamId = '';
  sharedLocalModelResidency.releaseLease('video-transcription', id);
}

function terminateWorker(error = new Error('本地视频 AI 字幕已取消'), releaseStream = false): void {
  firstAudioWarmLease = null;
  clearIdleDisposal();
  workerGeneration++;
  const current = transcriptionWorker;
  transcriptionWorker = null;
  transcriptionWorkerModel = '';
  confirmedBackend = undefined;
  leasedStreamId = '';
  sharedLocalModelResidency.markDisposed('video-transcription');
  if (releaseStream) activeStreamId = '';
  current?.terminate();
  const pending = [...pendingWorkerRequests.values()];
  pendingWorkerRequests.clear();
  pending.forEach((request) => {
    window.clearTimeout(request.timeout);
    request.reject(error);
  });
}

function getWorker(): Worker {
  if (transcriptionWorker) return transcriptionWorker;
  const workerUrl = resolveExtensionAssetUrl('videoTranscriptionWorker.js', window.location.href);
  const worker = new Worker(workerUrl, { type: 'module' });
  worker.onmessage = (event: MessageEvent<unknown>) => {
    if (transcriptionWorker !== worker) return;
    const requestId = readWorkerRequestId(event.data);
    if (requestId === undefined) return;
    const pending = pendingWorkerRequests.get(requestId);
    if (!pending) return;
    pendingWorkerRequests.delete(requestId);
    window.clearTimeout(pending.timeout);
    let response: WorkerResponse;
    try { response = parseVideoWorkerResponse(event.data, pending.type); }
    catch (error) { pending.reject(error); return; }
    if (response.success) {
      if (response.backend === 'webgpu' || response.backend === 'wasm') confirmedBackend = response.backend;
      pending.resolve(response);
    } else if (response.retryWithCpu === true) {
      const error = createWorkerLifecycleError(response.error || '本地视频 AI GPU Worker 失败，准备使用 CPU 重试');
      if (response.singleThreadWasm === true || isWasmThreadError(response.error)) {
        wasmThreadErrors.add(error);
      }
      // The current request was removed above; explicitly reject it after the
      // worker teardown so the fallback helper can create a fresh CPU Worker.
      terminateWorker(error);
      pending.reject(error);
    }
    else pending.reject(new Error(response.error || '本地视频 AI Worker 失败'));
  };
  worker.onerror = (event) => {
    if (transcriptionWorker !== worker) return;
    terminateWorker(createWorkerLifecycleError(event.message || '本地视频 AI Worker 已停止'));
  };
  transcriptionWorker = worker;
  return worker;
}

function requestWorker(message: Omit<WorkerRequest, 'requestId'>, transfer: Transferable[] = [], timeoutMs: number): Promise<WorkerResponse> {
  const generation = workerGeneration;
  // 已确认运行在 WebGPU 的活跃 ASR 不再与 CPU 本地翻译争抢同一个 CPU 槽位。
  if (confirmedBackend === 'webgpu' && message.device !== 'wasm') {
    return requestWorkerNow(message, transfer, timeoutMs);
  }
  return withLocalInferenceBudget(() => {
    if (generation !== workerGeneration) throw new Error('本地视频 AI 字幕已取消');
    return requestWorkerNow(message, transfer, timeoutMs);
  }, undefined, 'interactive');
}

function requestWorkerNow(
  message: Omit<WorkerRequest, 'requestId'>,
  transfer: Transferable[] = [],
  timeoutMs: number,
): Promise<WorkerResponse> {
  const requestId = ++workerRequestId;
  const requestedModel = normalizeVideoLocalTranscriptionModel(message.model);
  // ONNX Runtime fixes the WASM thread pool when its runtime starts. Recreate
  // the dedicated worker only when the selected model changes; repeated live
  // requests for the same model continue to reuse the warm session.
  if (transcriptionWorker && transcriptionWorkerModel && transcriptionWorkerModel !== requestedModel) {
    terminateWorker(new Error('本地视频 AI 模型已切换'));
  }
  const worker = getWorker();
  transcriptionWorkerModel = requestedModel;
  const releaseResidency = sharedLocalModelResidency.acquire('video-transcription', () => terminateWorker());
  return new Promise<WorkerResponse>((resolve, reject) => {
    const settleResolve = (response: WorkerResponse) => {
      releaseResidency();
      resolve(response);
    };
    const settleReject = (error: unknown) => {
      releaseResidency();
      reject(error);
    };
    const timeout = window.setTimeout(() => {
      const error = createWorkerLifecycleError(`本地视频 AI Worker 超过 ${timeoutMs / 1000} 秒，已终止以保护浏览器性能`);
      terminateWorker(error);
    }, timeoutMs);
    pendingWorkerRequests.set(requestId, { type: message.type, resolve: settleResolve, reject: settleReject, timeout });
    try {
      worker.postMessage({ ...message, requestId }, transfer);
    } catch (error) {
      window.clearTimeout(timeout);
      const workerError = toWorkerError(error, '无法启动本地视频 AI Worker');
      terminateWorker(workerError, true);
      settleReject(workerError);
    }
  });
}

type WorkerRetryPayload = {
  message: Omit<WorkerRequest, 'requestId'>;
  transfer: Transferable[];
};

function requestWorkerWithCpuFallback(
  message: Omit<WorkerRequest, 'requestId'> & {type: 'transcribe'},
  retry: (Omit<WorkerRequest, 'requestId'> & {type: 'transcribe'}) | (() => WorkerRetryPayload) | undefined,
  transfer: Transferable[], retryTransfer: Transferable[], timeoutMs: number,
): Promise<WorkerResponse & VideoTranscriptionResult>;
function requestWorkerWithCpuFallback(
  message: Omit<WorkerRequest, 'requestId'>,
  retry: Omit<WorkerRequest, 'requestId'> | (() => WorkerRetryPayload) | undefined,
  transfer: Transferable[], retryTransfer: Transferable[], timeoutMs: number,
): Promise<WorkerResponse>;
async function requestWorkerWithCpuFallback(
  message: Omit<WorkerRequest, 'requestId'>,
  retry: Omit<WorkerRequest, 'requestId'> | (() => WorkerRetryPayload) | undefined,
  transfer: Transferable[],
  retryTransfer: Transferable[],
  timeoutMs: number,
): Promise<WorkerResponse> {
  const deadlineAt = Date.now() + timeoutMs;
  const cancellationVersion = transcriptionCancellationVersion;
  const useWasmOnly = preferredDevice === 'wasm';
  const firstMessage = useWasmOnly
    ? {...message, device: 'wasm' as const, singleThreadWasm: forceSingleThreadWasm}
    : {...message, singleThreadWasm: forceSingleThreadWasm};
  // 已锁定 WASM 时直接给出完整超时，不再对半切分；首次自动路径为冷启动
  // WebGPU 着色器编译保留 65% 预算，同时为单次 CPU 重建留出余量。
  const firstAttemptTimeout = useWasmOnly
    ? timeoutMs
    : Math.max(1, Math.round(timeoutMs * 0.65));
  try {
    return await requestWorker(firstMessage, transfer, firstAttemptTimeout);
  } catch (error) {
    // 卸载或取消后即使首轮因生命周期错误失败，也不得污染设备偏好或拉起孤儿 CPU Worker。
    if (cancellationVersion !== transcriptionCancellationVersion) throw new Error('本地视频 AI 字幕已取消');
    const remainingMs = deadlineAt - Date.now();
    if (!isWorkerLifecycleError(error)) throw error;
    if (isWasmThreadError(error)) forceSingleThreadWasm = true;
    if (!useWasmOnly) preferredDevice = 'wasm';
    if (useWasmOnly || remainingMs <= 0) {
      activeStreamId = '';
      throw error;
    }
    try {
      const next = typeof retry === 'function' ? retry() : {message: retry!, transfer: retryTransfer};
      return await requestWorker({...next.message, device: 'wasm', singleThreadWasm: forceSingleThreadWasm}, next.transfer, remainingMs);
    } catch (retryError) {
      if (isWasmThreadError(retryError)) forceSingleThreadWasm = true;
      if (isWorkerLifecycleError(retryError)) activeStreamId = '';
      throw retryError;
    }
  }
}

function decodeBase64(value: string): ArrayBuffer {
  const encoded = value.startsWith('data:') ? value.slice(value.indexOf(',') + 1) : value;
  const nativeFromBase64 = (Uint8Array as unknown as {fromBase64?: (input: string) => Uint8Array}).fromBase64;
  if (typeof nativeFromBase64 === 'function') {
    const decoded = nativeFromBase64.call(Uint8Array, encoded);
    return decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength) as ArrayBuffer;
  }
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

const BASE64_DECODE_TABLE = (() => {
  const table = new Int8Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let index = 0; index < alphabet.length; index += 1) table[alphabet.charCodeAt(index)] = index;
  return table;
})();

/**
 * 内容页编码器产出规范 Base64：查表直接写入 Float32Array，省去 atob 的整窗二进制字符串。
 * 含空白、非法字符或异常长度/填充的输入返回 null，由原 atob 路径保持既有接受与报错语义。
 */
function decodeCanonicalPcm16Base64(encoded: string): Float32Array | null {
  const length = encoded.length;
  if (length === 0 || (length & 3) !== 0) return null;
  const padding = encoded.charCodeAt(length - 1) === 61 ? (encoded.charCodeAt(length - 2) === 61 ? 2 : 1) : 0;
  const byteLength = (length >>> 2) * 3 - padding;
  if ((byteLength & 1) !== 0) return null;
  const acceptedSamples = Math.min(byteLength, MAX_WHISPER_AUDIO_SECONDS * 16_000 * 2) >>> 1;
  const audio = new Float32Array(acceptedSamples);
  const table = BASE64_DECODE_TABLE;
  const fullGroups = (length >>> 2) - (padding > 0 ? 1 : 0);
  let pending = -1;
  let written = 0;
  const pushByte = (byte: number) => {
    if (pending < 0) {
      pending = byte;
      return;
    }
    if (written < acceptedSamples) {
      const unsigned = pending | (byte << 8);
      const sample = unsigned >= 0x8000 ? unsigned - 0x10000 : unsigned;
      audio[written] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
      written += 1;
    }
    pending = -1;
  };
  for (let group = 0; group < fullGroups; group += 1) {
    const offset = group << 2;
    const c0 = encoded.charCodeAt(offset), c1 = encoded.charCodeAt(offset + 1);
    const c2 = encoded.charCodeAt(offset + 2), c3 = encoded.charCodeAt(offset + 3);
    if ((c0 | c1 | c2 | c3) >= 128) return null;
    const v0 = table[c0], v1 = table[c1], v2 = table[c2], v3 = table[c3];
    if ((v0 | v1 | v2 | v3) < 0) return null;
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    pushByte(triple >>> 16);
    pushByte((triple >>> 8) & 0xff);
    pushByte(triple & 0xff);
  }
  if (padding > 0) {
    const offset = length - 4;
    const c0 = encoded.charCodeAt(offset), c1 = encoded.charCodeAt(offset + 1);
    const c2 = padding === 1 ? encoded.charCodeAt(offset + 2) : 65;
    if ((c0 | c1 | c2) >= 128) return null;
    const v0 = table[c0], v1 = table[c1], v2 = table[c2];
    if ((v0 | v1 | v2) < 0) return null;
    pushByte((v0 << 2) | (v1 >>> 4));
    if (padding === 1) pushByte(((v1 & 0x0f) << 4) | (v2 >>> 2));
  }
  return audio;
}

function decodePcm16Base64(value: string): Float32Array {
  const encoded = value.startsWith('data:') ? value.slice(value.indexOf(',') + 1) : value;
  const direct = decodeCanonicalPcm16Base64(encoded);
  if (direct) return direct;
  const binary = atob(encoded);
  if (binary.length % 2 !== 0) throw new Error('本地视频 PCM 数据长度无效');

  // Convert only the accepted 30-second window. This avoids allocating a
  // second full-size byte buffer before the Float32Array for malformed input.
  const maxBytes = MAX_WHISPER_AUDIO_SECONDS * 16_000 * 2;
  const byteLength = Math.min(binary.length, maxBytes);
  const audio = new Float32Array(byteLength / 2);
  for (let index = 0, offset = 0; offset < byteLength; index += 1, offset += 2) {
    const unsigned = binary.charCodeAt(offset) | (binary.charCodeAt(offset + 1) << 8);
    const sample = unsigned >= 0x8000 ? unsigned - 0x10000 : unsigned;
    audio[index] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
  }
  return audio;
}

/** 将同源二进制通道直传的 Int16Array PCM 零 Base64 转换为有界 30 秒 Whisper Float32Array。 */
export function convertPcm16ToWhisperFloat32(pcm16: Int16Array): Float32Array {
  const maxSamples = MAX_WHISPER_AUDIO_SECONDS * 16_000;
  const sampleCount = Math.min(pcm16.length, maxSamples);
  const audio = new Float32Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = pcm16[index]!;
    audio[index] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
  }
  return audio;
}

function getAudioContextConstructor(): typeof AudioContext | undefined {
  return window.AudioContext
    || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

async function closeDecodeAudioContext(): Promise<void> {
  const context = decodeAudioContext;
  decodeAudioContext = null;
  if (context) await context.close().catch(() => undefined);
}

async function decodeAudioToWhisperAudio(
  audio: ArrayBuffer,
  cancellationVersion: number,
  streamId: LocalVideoTranscriptionRequest['streamId'],
): Promise<Float32Array> {
  const AudioContextConstructor = getAudioContextConstructor();
  if (!AudioContextConstructor) throw new Error('当前浏览器没有可用的 Web Audio 解码器');

  if (!decodeAudioContext || decodeAudioContext.state === 'closed') {
    decodeAudioContext = new AudioContextConstructor();
  }
  let decodeTimeout: number | undefined;
  let decodeError: Error | undefined;
  try {
    // decodeBase64 每次创建独占 ArrayBuffer，直接移交 decodeAudioData 避免整段音频二次拷贝。
    const decoded = await Promise.race([
      decodeAudioContext.decodeAudioData(audio),
      new Promise<never>((_, reject) => {
        decodeTimeout = window.setTimeout(
          () => reject(new Error(`音频解码超过 ${AUDIO_DECODE_TIMEOUT_MS / 1000} 秒`)),
          AUDIO_DECODE_TIMEOUT_MS,
        );
      }),
    ]);
    // close() 不保证原生 decode 已停止；迟到的旧会话不能再复制或重采样整段 PCM。
    if (cancellationVersion !== transcriptionCancellationVersion || streamId !== activeStreamId) {
      throw new Error('本地视频 AI 字幕已取消');
    }
    const channels = Array.from({ length: decoded.numberOfChannels }, (_, index) => decoded.getChannelData(index));
    return resampleToWhisperAudio(channels, decoded.sampleRate);
  } catch (error) {
    // 取消已负责关闭自己的 context；保留取消错误，不能把它改写为解码失败。
    if (cancellationVersion !== transcriptionCancellationVersion || streamId !== activeStreamId) {
      throw new Error('本地视频 AI 字幕已取消');
    }
    await closeDecodeAudioContext();
    decodeError = new Error(`音频解码失败：${toWorkerError(error, '未知解码错误').message}`);
  } finally {
    if (decodeTimeout !== undefined) window.clearTimeout(decodeTimeout);
  }
  throw decodeError;
}

async function disposeLoadedTranscriber(): Promise<void> {
  workerDisposing = true;
  terminateWorker();
  await closeDecodeAudioContext();
  workerDisposing = false;
  drainQueue();
}

function scheduleIdleDisposal(): void {
  if (idleDisposeTimer !== undefined) window.clearTimeout(idleDisposeTimer);
  idleDisposeTimer = window.setTimeout(() => {
    idleDisposeTimer = undefined;
    if (queueRunning || pendingTranscription || pendingPrepare.length > 0 || workerDisposing) return;
    void disposeLoadedTranscriber();
  }, firstAudioWarmLease?.streamId === activeStreamId && firstAudioWarmLease.deadlineAt > Date.now()
    ? firstAudioWarmLease.deadlineAt - Date.now()
    : localModelIdleMs());
}

function clearIdleDisposal(): void {
  if (idleDisposeTimer === undefined) return;
  window.clearTimeout(idleDisposeTimer);
  idleDisposeTimer = undefined;
}

async function assertWhisperSmallReadyForSenseVoiceFallback(sourceLanguage?: string): Promise<void> {
  const lang = sourceLanguage!.trim();
  let state: Awaited<ReturnType<typeof readCachedVideoAiModelState>>;
  try {
    state = await readCachedVideoAiModelState(['small']);
  } catch (error) {
    throw new Error(
      `SenseVoice Small 不支持「${lang}」，且无法检查回退模型 Whisper Small 的本地缓存状态，请先在设置页下载 Whisper Small 或切换源语言后重试`,
      {cause: error},
    );
  }
  if (!state.models.includes('small')) {
    throw new Error(
      `SenseVoice Small 不支持「${lang}」，且回退模型 Whisper Small 尚未下载，请先在设置页下载 Whisper Small 或切换源语言后重试`,
    );
  }
}

async function transcribeLocalVideoAudioNow(request: LocalVideoTranscriptionRequest): Promise<LocalVideoTranscriptionResult> {
  if (!request.audioFloat32 && !request.audioPcm16 && !request.audioPcm16Base64 && !request.audioBase64) throw new Error('没有捕获到视频音频');
  const startedAt = performance.now();
  const cancellationVersion = transcriptionCancellationVersion;
  // 同源 Offscreen 直连流优先直传 Float32Array（零 Int16 往返/零拷贝）；其次 BroadcastChannel Int16Array；其次 PCM16 Base64；旧 audioBase64 作为兼容后备。
  const audio = request.audioFloat32
    ? request.audioFloat32
    : request.audioPcm16
      ? convertPcm16ToWhisperFloat32(request.audioPcm16)
      : request.audioPcm16Base64
        ? decodePcm16Base64(request.audioPcm16Base64)
        : await decodeAudioToWhisperAudio(decodeBase64(request.audioBase64!), cancellationVersion, request.streamId);
  // 关闭 AudioContext 不保证未决解码不会迟到；同一 streamId 重启也不能
  // 重新取得旧任务的归属，必须在空音频返回或启动 Worker 前检查取消版本。
  if (cancellationVersion !== transcriptionCancellationVersion || request.streamId !== activeStreamId) {
    throw new Error('本地视频 AI 字幕已取消');
  }
  const decodeMs = performance.now() - startedAt;
  if (audio.length === 0) {
    return {
      text: '',
      segments: [],
      model: normalizeVideoLocalTranscriptionModel(request.model),
      decodeMs,
      inferenceMs: 0,
      audioDurationMs: 0,
    };
  }

  const maxSamples = MAX_WHISPER_AUDIO_SECONDS * 16_000;
  const boundedAudio = audio.length > maxSamples ? audio.subarray(0, maxSamples) : audio;
  // audioFloat32 可能被调用方复用或持有更大底层 buffer；先 slice 保证不转移调用方所有权且仅传有界 30s 窗口。
  const workerAudio = request.audioFloat32
    ? boundedAudio.slice()
    : boundedAudio.byteOffset === 0 && boundedAudio.byteLength === boundedAudio.buffer.byteLength
      ? boundedAudio
      : boundedAudio.slice();
  const requestedModel = normalizeVideoLocalTranscriptionModel(request.model);
  let normalizedModel = requestedModel;
  if (requestedModel === 'sensevoice-small' && !isSenseVoiceSupportedLanguage(request.sourceLanguage)) {
    await assertWhisperSmallReadyForSenseVoiceFallback(request.sourceLanguage);
    if (cancellationVersion !== transcriptionCancellationVersion || request.streamId !== activeStreamId) {
      throw new Error('本地视频 AI 字幕已取消');
    }
    normalizedModel = 'small';
  }
  const canRecreateRetryFromSource = Boolean(request.audioFloat32 || request.audioPcm16 || request.audioPcm16Base64);
  const eagerRetryAudio = preferredDevice === 'wasm' || canRecreateRetryFromSource ? undefined : boundedAudio.slice();
  const buildRetryPayload = preferredDevice === 'wasm'
    ? undefined
    : canRecreateRetryFromSource
      ? () => {
        const ownedRetry = request.audioFloat32
          ? boundedAudio.slice()
          : request.audioPcm16
            ? convertPcm16ToWhisperFloat32(request.audioPcm16)
            : decodePcm16Base64(request.audioPcm16Base64!);
        return {
          message: {
            type: 'transcribe' as const,
            model: normalizedModel,
            sourceLanguage: request.sourceLanguage,
            languageSessionKey: request.streamId,
            audio: ownedRetry,
          },
          transfer: [ownedRetry.buffer],
        };
      }
      : {
        type: 'transcribe' as const,
        model: normalizedModel,
        sourceLanguage: request.sourceLanguage,
        languageSessionKey: request.streamId,
        audio: eagerRetryAudio,
      };
  const response = await requestWorkerWithCpuFallback({
    type: 'transcribe',
    model: normalizedModel,
    sourceLanguage: request.sourceLanguage,
    languageSessionKey: request.streamId,
    audio: workerAudio,
  }, buildRetryPayload, [workerAudio.buffer], eagerRetryAudio ? [eagerRetryAudio.buffer] : [], getVideoLocalTranscriptionWorkerTimeoutMs(normalizedModel));
  if (normalizedModel !== 'sensevoice-small' && response.backend === 'wasm' && response.threads === 1) preferredDevice = 'wasm';
  if (activeStreamId === request.streamId) {
    firstAudioWarmLease = {streamId: request.streamId!, deadlineAt: 0};
    ensureStreamResidencyLease(request.streamId!);
  }
  return {
    text: response.text,
    segments: Array.isArray(response.segments) ? response.segments : [],
    model: typeof response.model === 'string'
      ? response.model
      : normalizedModel,
    backend: response.backend === 'webgpu' || response.backend === 'wasm' ? response.backend : undefined,
    gpuInfo: typeof response.gpuInfo === 'string' ? response.gpuInfo : undefined,
    decodeMs,
    inferenceMs: typeof response.inferenceMs === 'number' ? response.inferenceMs : undefined,
    audioDurationMs: typeof response.audioDurationMs === 'number' ? response.audioDurationMs : undefined,
    threads: typeof response.threads === 'number' ? response.threads : undefined,
    dtype: response.dtype === 'fp16' || response.dtype === 'q4' || response.dtype === 'q8' ? response.dtype : undefined,
    ...normalizeVideoAiRecognitionMetadata(response),
  };
}

/** 预下载的权重必须与 worker 运行期请求一致：Small+WebGPU → q4（fp32+q4）；Tiny/Base WebGPU+f16 → fp16（fp32+fp16）；无 f16 → q4；其余 → q8（WASM）。 */
async function resolvePreferredDownloadDtype(model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>): Promise<'fp16' | 'q4' | 'q8'> {
  if (preferredDevice !== 'wasm') {
    const gpu = await getCachedWebGpuAdapterProbe();
    if (gpu.available) {
      if (model === 'small') return 'q4';
      return gpu.f16 ? 'fp16' : 'q4';
    }
  }
  return 'q8';
}

async function prepareLocalVideoTranscriptionModelNow(
  model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>,
  keepWarm: boolean,
  onProgress?: (progress: DownloadProgress) => void,
  preference: ModelSourcePreference = 'auto',
  signal?: AbortSignal,
  customMirrorUrl?: string,
): Promise<LocalVideoTranscriptionPreparation> {
  if (!keepWarm) {
    const targetDtype = model === 'sensevoice-small' ? 'q8' : await resolvePreferredDownloadDtype(model);
    await cacheVideoAiModelFiles(model, targetDtype, onProgress, {
      preference,
      signal,
      ...(customMirrorUrl ? {customMirrorUrl} : {}),
    });
    return { model, dtype: targetDtype };
  }
  const response = await requestWorkerWithCpuFallback({ type: 'prepare', model }, { type: 'prepare', model }, [], [], model === 'small' ? 600_000 : MODEL_PREPARE_TIMEOUT_MS);
  if (model !== 'sensevoice-small' && response.backend === 'wasm' && response.threads === 1) preferredDevice = 'wasm';
  const result = {
    model,
    backend: response.backend === 'webgpu' || response.backend === 'wasm' ? response.backend : undefined,
    gpuInfo: typeof response.gpuInfo === 'string' ? response.gpuInfo : undefined,
    threads: typeof response.threads === 'number' ? response.threads : undefined,
    dtype: response.dtype === 'fp16' || response.dtype === 'q4' || response.dtype === 'q8' ? response.dtype : undefined,
    ...normalizeVideoAiRecognitionMetadata(response),
  };
  return result;
}

function createSkippedResult(model: unknown): LocalVideoTranscriptionResult {
  return {
    text: '',
    segments: [],
    model: normalizeVideoLocalTranscriptionModel(model),
    skipped: true,
  };
}

function drainQueue(): void {
  if (queueRunning || workerDisposing) return;
  // 播放中的实时窗口优先；模型下载不能插队并销毁当前 ASR session。
  const transcriptionJob = pendingTranscription;
  const prepareCandidate = pendingPrepare[0];
  const prepareJob = !transcriptionJob && prepareCandidate
    ? pendingPrepare.shift()!
    : null;
  if (!prepareJob && !transcriptionJob) return;
  if (transcriptionJob) pendingTranscription = null;
  queueRunning = true;
  currentTranscriptionStreamId = transcriptionJob?.request.streamId || '';
  const drainCancellationVersion = transcriptionCancellationVersion;
  void (async () => {
    try {
      if (prepareJob) {
        if (prepareJob.streamId && activeStreamId && activeStreamId !== prepareJob.streamId) {
          deletePendingPrepareEntry(prepareJob);
          prepareJob.reject(new Error('另一个标签页正在使用本地 AI 字幕，请先停止后再试'));
          return;
        }
        activePrepareJob = prepareJob;
        if (prepareJob.streamId) {
          activeStreamId = prepareJob.streamId;
          currentTranscriptionStreamId = prepareJob.streamId;
        }
        const prepared = await prepareLocalVideoTranscriptionModelNow(
          prepareJob.model,
          prepareJob.keepWarm,
          prepareJob.keepWarm ? undefined : (progress) => {
            prepareJob.lastProgress = progress;
            for (const listener of prepareJob.progressListeners) {
              try { listener(progress); } catch { /* 进度展示异常不能中断模型下载。 */ }
            }
          },
          prepareJob.preference,
          prepareJob.abortController.signal,
          prepareJob.customMirrorUrl,
        );
        if (prepareJob.keepWarm && prepareJob.streamId && activeStreamId === prepareJob.streamId) {
          if (pendingTranscription?.request.streamId !== prepareJob.streamId && !firstAudioWarmLease) {
            firstAudioWarmLease = {streamId: prepareJob.streamId, deadlineAt: Date.now() + MODEL_FIRST_AUDIO_WARM_LEASE_MS};
          }
          ensureStreamResidencyLease(prepareJob.streamId);
        }
        prepareJob.resolve(prepared);
      } else {
        // 队列入口已排除两个任务都为空；prepare 分支之外必定归转写任务所有。
        transcriptionJob!.resolve(await transcribeLocalVideoAudioNow(transcriptionJob!.request));
      }
    } catch (error) {
      firstAudioWarmLease = null;
      if (prepareJob) prepareJob.reject(error);
      else transcriptionJob?.reject(error);
    } finally {
      if (prepareJob && activePrepareJob === prepareJob) activePrepareJob = null;
      queueRunning = false;
      currentTranscriptionStreamId = '';
      if (drainCancellationVersion === transcriptionCancellationVersion) scheduleIdleDisposal();
      drainQueue();
    }
  })();
}

/** 预热模型；模型和推理均在独立 Worker 中运行，offscreen 主线程保持可响应。 */
export function prepareLocalVideoTranscriptionModel(model?: unknown, options?: {
  keepWarm?: boolean;
  streamId?: unknown;
  /** 仅预下载（keepWarm 为 false）时回报模型文件的真实字节进度；并发的相同请求共用首个调用者的回调。 */
  onProgress?: (progress: DownloadProgress, reportOptions?: {force?: boolean}) => void;
  /** 只影响这次预下载；任意外部值回退到自动选择。 */
  preference?: unknown;
  /** 可选自定义公网 HTTPS 镜像地址，由上游归一化后透传。 */
  customMirrorUrl?: string;
}): Promise<LocalVideoTranscriptionPreparation> {
  if (removingModel) return Promise.reject(new Error('正在清除模型，请稍后重试'));
  const normalizedModel = normalizeVideoLocalTranscriptionModel(model);
  const keepWarm = options?.keepWarm === true;
  const preference = options?.preference === 'official' || options?.preference === 'mirror' ? options.preference : 'auto';
  const customMirrorUrl = typeof options?.customMirrorUrl === 'string' && options.customMirrorUrl.trim()
    ? options.customMirrorUrl.trim()
    : undefined;
  const streamId = keepWarm && typeof options?.streamId === 'string' ? options.streamId.trim() : '';
  const requestKey = `${normalizedModel}:${keepWarm ? 'warm' : 'cache'}:${streamId}`;
  const existing = pendingPrepareEntries.get(requestKey);
  if (existing) {
    // 合并并发预下载时保留新调用方的进度订阅，并强制回放最近一次真实字节进度以刷新存储时间戳。
    if (!keepWarm && options?.onProgress) {
      existing.job.progressListeners.add(options.onProgress);
      if (existing.job.lastProgress) {
        try { options.onProgress(existing.job.lastProgress, {force: true}); } catch { /* ignore */ }
      }
    }
    return existing.promise;
  }

  let createdJob!: PendingPrepareJob;
  const request = new Promise<LocalVideoTranscriptionPreparation>((resolve, reject) => {
    const progressListeners = new Set<(progress: DownloadProgress, reportOptions?: {force?: boolean}) => void>();
    if (options?.onProgress) progressListeners.add(options.onProgress);
    createdJob = {
      model: normalizedModel,
      keepWarm,
      streamId,
      progressListeners,
      preference,
      customMirrorUrl,
      abortController: new AbortController(),
      resolve,
      reject,
    };
    if (streamId && activeStreamId && activeStreamId !== streamId) {
      reject(new Error('另一个标签页正在使用本地 AI 字幕，请先停止后再试'));
      return;
    }
    clearIdleDisposal();
    pendingPrepare.push(createdJob);
    drainQueue();
  });
  pendingPrepareEntries.set(requestKey, {promise: request, job: createdJob});
  const cleanupEntry = () => {
    if (pendingPrepareEntries.get(requestKey)?.job === createdJob) {
      pendingPrepareEntries.delete(requestKey);
    }
  };
  void request.then(cleanupEntry, cleanupEntry);
  return request;
}

function deletePendingPrepareEntry(job: PendingPrepareJob): void {
  for (const [key, entry] of pendingPrepareEntries) {
    if (entry.job === job) pendingPrepareEntries.delete(key);
  }
}

/** 只保留一个待处理分片；Worker 超时会被 terminate，绝不继续堆积音频。 */
export function transcribeLocalVideoAudio(request: LocalVideoTranscriptionRequest): Promise<LocalVideoTranscriptionResult> {
  if (removingModel) return Promise.reject(new Error('正在清除模型，请稍后重试'));
  return new Promise((resolve, reject) => {
    const streamId = typeof request.streamId === 'string' && request.streamId.trim()
      ? request.streamId.trim()
      : 'legacy-video-stream';
    if (activeStreamId && activeStreamId !== streamId) {
      reject(new Error('另一个标签页正在使用本地 AI 字幕，请先停止后再试'));
      return;
    }
    clearIdleDisposal();
    // 保留已消费标记，重复的同 owner prepare 不能重新延长首窗租期。
    firstAudioWarmLease = {streamId, deadlineAt: 0};
    activeStreamId = streamId;
    request.streamId = streamId;
    if (pendingTranscription) {
      pendingTranscription.resolve(createSkippedResult(pendingTranscription.request.model));
    }
    pendingTranscription = { request, resolve, reject };
    drainQueue();
  });
}

/** 取消当前流并立即终止 Worker，确保停止/换页后 CPU 不再继续跑满。 */
export async function cancelLocalVideoTranscription(
  streamId: unknown,
  reason: LocalVideoTranscriptionCancelReason = 'cancel',
): Promise<void> {
  const normalizedStreamId = typeof streamId === 'string' ? streamId.trim() : '';
  const ownsStream = normalizedStreamId && (
    activeStreamId === normalizedStreamId
    || currentTranscriptionStreamId === normalizedStreamId
    || pendingPrepare.some((job) => job.streamId === normalizedStreamId)
  );
  if (!ownsStream) return;
  if (reason === 'complete') {
    if (
      currentTranscriptionStreamId === normalizedStreamId
      || pendingTranscription?.request.streamId === normalizedStreamId
      || pendingPrepare.some((job) => job.streamId === normalizedStreamId)
    ) return;
    firstAudioWarmLease = null;
    // ownsStream 的其他归属已在上方排除，此处只可能由 activeStreamId 持有。
    activeStreamId = '';
    releaseStreamResidencyLease();
    scheduleIdleDisposal();
    return;
  }
  firstAudioWarmLease = null;
  releaseStreamResidencyLease();
  if (currentTranscriptionStreamId === normalizedStreamId) transcriptionCancellationVersion += 1;
  if (activeStreamId === normalizedStreamId) activeStreamId = '';
  if (pendingTranscription?.request.streamId === normalizedStreamId) {
    pendingTranscription.resolve(createSkippedResult(pendingTranscription.request.model));
    pendingTranscription = null;
  }
  for (let index = pendingPrepare.length - 1; index >= 0; index -= 1) {
    if (pendingPrepare[index].streamId !== normalizedStreamId) continue;
    const [job] = pendingPrepare.splice(index, 1);
    deletePendingPrepareEntry(job);
    job.reject(new Error('本地视频 AI 字幕已取消'));
  }
  if (currentTranscriptionStreamId === normalizedStreamId || transcriptionWorker) {
    terminateWorker(new Error('本地视频 AI 字幕已取消'));
  }
  await closeDecodeAudioContext();
  clearIdleDisposal();
  drainQueue();
}

/** 返回当前 Offscreen 中进行中或排队中的 Whisper 预下载任务及其最新真实进度。 */
export function getActiveVideoAiModelDownloads(): Array<{model: VideoLocalTranscriptionModel; progress?: DownloadProgress}> {
  const seen = new Set<VideoLocalTranscriptionModel>();
  const active: Array<{model: VideoLocalTranscriptionModel; progress?: DownloadProgress}> = [];
  const collect = (job: PendingPrepareJob | null) => {
    if (!job || job.keepWarm || seen.has(job.model)) return;
    seen.add(job.model);
    active.push({
      model: job.model,
      ...(job.lastProgress ? {progress: job.lastProgress} : {}),
    });
  };
  collect(activePrepareJob);
  for (const job of pendingPrepare) collect(job);
  return active;
}

/** 取消指定或全部排队中与进行中的 Whisper 预下载任务，不影响实时字幕转写流。 */
export function cancelVideoAiModelPrepare(model?: unknown): boolean {
  const targetModel = model === undefined ? undefined : normalizeVideoLocalTranscriptionModel(model);
  let cancelled = false;
  for (let index = pendingPrepare.length - 1; index >= 0; index -= 1) {
    const job = pendingPrepare[index]!;
    if (job.keepWarm) continue;
    if (targetModel !== undefined && job.model !== targetModel) continue;
    pendingPrepare.splice(index, 1);
    deletePendingPrepareEntry(job);
    job.abortController.abort();
    job.reject(new DOMException('模型下载已取消', 'AbortError'));
    cancelled = true;
  }
  if (activePrepareJob && !activePrepareJob.keepWarm && (targetModel === undefined || activePrepareJob.model === targetModel)) {
    activePrepareJob.abortController.abort();
    cancelled = true;
  }
  return cancelled;
}

/** 离屏页面卸载或显式重置时终止 Worker、清空排队任务、中止进行中预下载、关闭解码上下文并恢复初始设备偏好。 */
export function disposeLocalVideoTranscriber(): void {
  const cancelError = new Error('本地视频 AI 字幕已取消');
  preferredDevice = 'auto';
  forceSingleThreadWasm = false;
  transcriptionCancellationVersion += 1;
  activePrepareJob?.abortController.abort();
  if (pendingTranscription) {
    const queued = pendingTranscription;
    pendingTranscription = null;
    queued.reject(cancelError);
  }
  while (pendingPrepare.length > 0) {
    const job = pendingPrepare.shift()!;
    deletePendingPrepareEntry(job);
    job.abortController.abort();
    job.reject(cancelError);
  }
  terminateWorker(cancelError, true);
  void closeDecodeAudioContext();
}

/** 空闲时释放已加载 Worker，再删除指定模型；使用或下载过程中拒绝删除。 */
export async function removeLocalVideoTranscriptionModel(model: unknown): Promise<void> {
  if (!VIDEO_LOCAL_TRANSCRIPTION_MODELS.some(item => item.value === model)) throw new Error('无效的本地字幕模型');
  if (removingModel || queueRunning || pendingTranscription || pendingPrepare.length || pendingPrepareEntries.size || workerDisposing) throw new Error('模型正在使用或下载，请结束后再清除');
  removingModel = true;
  try {
    clearIdleDisposal();
    firstAudioWarmLease = null;
    if (transcriptionWorkerModel === model) await disposeLoadedTranscriber();
    await removeVideoAiModelFiles(model);
  } finally {
    removingModel = false;
    if (transcriptionWorker) scheduleIdleDisposal();
  }
}

let binaryChannel: BroadcastChannel | null = null;

/** 在 Offscreen 上下文安装同源 BroadcastChannel 二进制通道，直接接收 local-media 页的 Int16Array PCM 并跳过 Base64 与 SW 双跳。 */
export function installLocalMediaBinaryChannel(
  channelName: string = LOCAL_MEDIA_BINARY_CHANNEL_NAME,
  transcribeFn: (request: LocalVideoTranscriptionRequest) => Promise<LocalVideoTranscriptionResult> = transcribeLocalVideoAudio,
): boolean {
  if (typeof BroadcastChannel === 'undefined') return false;
  disposeLocalMediaBinaryChannel();
  const channel = new BroadcastChannel(channelName);
  const safePostMessage = (message: LocalMediaBinaryChannelMessage): void => {
    if (binaryChannel !== channel) return;
    try {
      channel.postMessage(message);
    } catch (error) {
      if (typeof error !== 'object' || error === null || (error as {name?: unknown}).name !== 'InvalidStateError') {
        throw error;
      }
    }
  };
  channel.onmessage = (event: MessageEvent<unknown>) => {
    const data = event.data as Partial<LocalMediaBinaryChannelMessage> | null;
    if (!data || typeof data !== 'object' || typeof data.requestId !== 'string') return;
    if (data.kind === 'ping') {
      safePostMessage({kind: 'pong', requestId: data.requestId});
      return;
    }
    if (data.kind !== 'transcribe-pcm16' || !(data.pcm16 instanceof Int16Array)) return;
    const requestId = data.requestId;
    void transcribeFn({
      streamId: data.streamId,
      model: data.model,
      sourceLanguage: data.sourceLanguage,
      audioPcm16: data.pcm16,
    }).then(
      (result) => {
        safePostMessage({kind: 'transcribe-result', requestId, success: true, result});
      },
      (error) => {
        safePostMessage({
          kind: 'transcribe-result',
          requestId,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  };
  binaryChannel = channel;
  return true;
}

export function disposeLocalMediaBinaryChannel(): void {
  if (!binaryChannel) return;
  binaryChannel.onmessage = null;
  binaryChannel.close();
  binaryChannel = null;
}
