/**
 * @file src/features/video-subtitle/offscreen/sileroVad.ts
 * 文件职责：在 Offscreen 文档中按需加载、缓存并运行 Silero VAD v5 FP32 ONNX 语音活动检测模型，输出帧级语音概率与迟滞切分后的语音区间。
 * 主要内容：固定使用 onnx-community/silero-vad 的 FP32 权重（onnx/model.onnx，2.14 MiB，禁止较慢且缺算子的 INT8 模型）；复用 modelCache 本地 CacheStorage、withModelDownload/modelDownloadSources 镜像排序与 shared/onnx WASM 单线程配置；动态导入 onnxruntime-web 避免内容脚本膨胀；严格执行 [1,576] 输入（64 样本上下文 + 512 样本帧）、[2,1,128] 隐藏状态与标量 int64 采样率契约，并在 try/finally 中释放全部输入/输出/状态张量；提供支持任意分块大小的流式会话、迟滞区间切分与失败安全回退。
 * 模块边界：仅负责 VAD 模型缓存与推理（不执行音频重采样、裁剪打包或 Whisper 转写）；支持完整依赖注入以便单元测试脱离网络与 WASM 运行。
 */
import {
  modelDownloadSources,
  withModelDownload,
  type ModelSourcePreference,
} from '@/src/platform/http/modelDownloads';
import {
  configureOnnxWasmBackend,
  resolveOnnxWasmAssetPaths,
  type OnnxWasmBackend,
} from '@/src/shared/onnx/wasmBinary';
import { resolveExtensionAssetUrl } from '@/src/shared/onnx/workerHelpers';
import { createVideoAiModelCache } from './modelCache';

export const SILERO_VAD_MODEL_ID = 'onnx-community/silero-vad';
export const SILERO_VAD_MODEL_FILE = 'onnx/model.onnx';
export const SILERO_VAD_MODEL_REVISION = 'main';
export const SILERO_VAD_MODEL_URL = `https://huggingface.co/${SILERO_VAD_MODEL_ID}/resolve/${SILERO_VAD_MODEL_REVISION}/${SILERO_VAD_MODEL_FILE}`;
export const SILERO_VAD_SAMPLE_RATE = 16_000;
export const SILERO_VAD_WINDOW_SAMPLES = 512;
export const SILERO_VAD_CONTEXT_SAMPLES = 64;
export const SILERO_VAD_INPUT_SAMPLES = 576;
export const SILERO_VAD_STATE_SHAPE = [2, 1, 128] as const;

const SILERO_VAD_STATE_ELEMENT_COUNT = SILERO_VAD_STATE_SHAPE[0] * SILERO_VAD_STATE_SHAPE[1] * SILERO_VAD_STATE_SHAPE[2];
const SILERO_VAD_MAX_MODEL_BYTES = 16 * 1024 * 1024;
const SILERO_VAD_DOWNLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_SPEECH_THRESHOLD = 0.5;
const DEFAULT_NEG_THRESHOLD = 0.35;
const DEFAULT_MIN_SPEECH_MS = 250;
const DEFAULT_MIN_SILENCE_MS = 500;
const DIGITAL_SILENCE_PEAK_THRESHOLD = 1e-4;
const DIGITAL_SILENCE_RMS_SQ_THRESHOLD = 1e-8;
const DIGITAL_SILENCE_SKIP_STREAK = 3;
const SHARED_VAD_IDLE_DISPOSE_MS = 60_000;

export interface SileroVadCachePort {
  match(request: string): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
}

export interface SileroVadTensorLike {
  readonly data: ArrayLike<number | bigint>;
  readonly dims?: readonly number[];
  dispose?(): void;
}

export interface SileroVadInferenceSessionLike {
  run(feeds: Record<string, SileroVadTensorLike>): Promise<Record<string, SileroVadTensorLike>>;
  release?(): Promise<void> | void;
}

export interface SileroVadOrtLike {
  readonly env: { wasm: OnnxWasmBackend };
  readonly Tensor: new (
    type: 'float32' | 'int64',
    data: Float32Array | BigInt64Array,
    dims: readonly number[],
  ) => SileroVadTensorLike;
  readonly InferenceSession: {
    create(
      modelBytes: Uint8Array,
      options?: Record<string, unknown>,
    ): Promise<SileroVadInferenceSessionLike>;
  };
}

export interface SileroVadDependencies {
  readonly ort?: SileroVadOrtLike;
  readonly fetch?: typeof fetch;
  readonly cache?: SileroVadCachePort | null;
  readonly createSession?: (
    modelBytes: Uint8Array,
    options: Record<string, unknown>,
  ) => Promise<SileroVadInferenceSessionLike>;
  readonly resolveWasmPaths?: () => { mjs: string; wasm: string };
  readonly preference?: ModelSourcePreference;
  readonly customMirrorUrl?: string;
}

export interface SileroVadLoadOptions extends SileroVadDependencies {
  readonly signal?: AbortSignal;
}

export interface SileroVadFrameProbability {
  startMs: number;
  endMs: number;
  probability: number;
}

export interface SileroVadSpeechRange {
  startMs: number;
  endMs: number;
}

export interface SileroVadSessionOptions extends SileroVadLoadOptions {
  readonly modelBytes?: Uint8Array;
  readonly sampleRate?: number;
}

export interface SileroVadSession {
  processChunk(pcm16k: Float32Array): Promise<SileroVadFrameProbability[]>;
  flush(): Promise<SileroVadFrameProbability[]>;
  reset(): void;
  dispose(): Promise<void>;
}

export interface SileroVadHysteresisOptions {
  readonly speechThreshold?: number;
  readonly negThreshold?: number;
  readonly minSpeechMs?: number;
  readonly minSilenceMs?: number;
  readonly sampleRate?: number;
}

export interface SileroVadDetectOptions extends SileroVadSessionOptions, SileroVadHysteresisOptions {}

export interface SileroVadDetectResult {
  readonly segments: SileroVadSpeechRange[];
  readonly frames: SileroVadFrameProbability[];
  readonly fallback: boolean;
  readonly reason?: string;
}

function createAbortError(): DOMException {
  return new DOMException('Silero VAD operation aborted', 'AbortError');
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

async function resolveCache(deps: SileroVadDependencies): Promise<SileroVadCachePort | undefined> {
  if (deps.cache === null) return undefined;
  if (deps.cache !== undefined) return deps.cache;
  // 仅使用扩展本地 CacheStorage；共享目录白名单只接受 Whisper 模型 URL。
  const resolved = await createVideoAiModelCache();
  return resolved.localCache;
}

async function downloadWithInjectedFetch(
  fetchImpl: typeof fetch,
  options: SileroVadLoadOptions,
): Promise<Uint8Array> {
  const sources = modelDownloadSources(SILERO_VAD_MODEL_URL, options.preference, options.customMirrorUrl);
  let lastError: unknown;
  for (const source of sources) {
    throwIfAborted(options.signal);
    try {
      const response = await fetchImpl(source, {
        signal: options.signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      throwIfAborted(options.signal);
      if (!response.ok) throw new Error(`Silero VAD model download failed (${response.status})`);
      if (/text\/html/iu.test(response.headers.get('Content-Type') ?? '')) {
        throw new Error('Silero VAD model source returned HTML');
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength === 0) throw new Error('Silero VAD model download returned empty payload');
      if (bytes.byteLength > SILERO_VAD_MAX_MODEL_BYTES) {
        throw new Error('Silero VAD model exceeds maximum allowed size');
      }
      return bytes;
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) throw createAbortError();
      lastError = error;
    }
  }
  throw lastError;
}

/** 按需读取缓存或经镜像优选下载 Silero VAD v5 FP32 ONNX 权重字节。 */
export async function loadSileroVadModelBytes(deps: SileroVadLoadOptions = {}): Promise<Uint8Array> {
  throwIfAborted(deps.signal);
  const cache = await resolveCache(deps);
  throwIfAborted(deps.signal);

  if (cache) {
    const cached = await cache.match(SILERO_VAD_MODEL_URL);
    throwIfAborted(deps.signal);
    if (cached) {
      const cachedBytes = new Uint8Array(await cached.arrayBuffer());
      if (cachedBytes.byteLength > 0) return cachedBytes;
    }
  }

  let bytes: Uint8Array;
  if (deps.fetch) {
    bytes = await downloadWithInjectedFetch(deps.fetch, deps);
  } else {
    bytes = await withModelDownload(
      SILERO_VAD_MODEL_URL,
      async response => {
        const downloaded = new Uint8Array(await response.arrayBuffer());
        if (downloaded.byteLength === 0) {
          throw new Error('Silero VAD model download returned empty payload');
        }
        return downloaded;
      },
      {
        signal: deps.signal,
        maxBytes: SILERO_VAD_MAX_MODEL_BYTES,
        timeoutMs: SILERO_VAD_DOWNLOAD_TIMEOUT_MS,
        preference: deps.preference,
        customMirrorUrl: deps.customMirrorUrl,
      },
    );
  }

  throwIfAborted(deps.signal);
  if (!cache) return bytes;
  // 写入副本，避免底层实现转移或消费返回给调用方的 Uint8Array 缓冲区。
  await cache.put(
    SILERO_VAD_MODEL_URL,
    new Response(bytes.slice(), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
      },
    }),
  );
  return bytes;
}

/** 创建支持任意分块流式推进与 64 样本上下文延续的 Silero VAD v5 会话。 */
export async function createSileroVadSession(options: SileroVadSessionOptions = {}): Promise<SileroVadSession> {
  throwIfAborted(options.signal);
  const sampleRate = options.sampleRate ?? SILERO_VAD_SAMPLE_RATE;
  const ort = options.ort ?? (await import('onnxruntime-web') as unknown as SileroVadOrtLike);
  throwIfAborted(options.signal);
  const modelBytes = options.modelBytes ?? await loadSileroVadModelBytes(options);
  throwIfAborted(options.signal);

  const sessionOptions: Record<string, unknown> = {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  };
  let session: SileroVadInferenceSessionLike;
  if (options.createSession) {
    session = await options.createSession(modelBytes, sessionOptions);
  } else {
    ort.env.wasm.numThreads = 1;
    const wasmPaths = options.resolveWasmPaths
      ? options.resolveWasmPaths()
      : resolveOnnxWasmAssetPaths(path => resolveExtensionAssetUrl(path), { leadingSlash: true });
    configureOnnxWasmBackend(ort.env.wasm, wasmPaths);
    session = await ort.InferenceSession.create(modelBytes, sessionOptions);
  }
  if (options.signal?.aborted) {
    await session.release?.();
    throw createAbortError();
  }

  const srTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(sampleRate)]), []);
  let stateTensor: SileroVadTensorLike | undefined;
  const context = new Float32Array(SILERO_VAD_CONTEXT_SAMPLES);
  const pending = new Float32Array(SILERO_VAD_WINDOW_SAMPLES);
  const inputData = new Float32Array(SILERO_VAD_INPUT_SAMPLES);
  let pendingLength = 0;
  let processedSamples = 0;
  let silentStreak = 0;
  let disposed = false;

  const isDigitalSilenceFrame = (frame: Float32Array, validSamples: number): boolean => {
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < validSamples; i += 1) {
      const s = frame[i]!;
      const abs = s < 0 ? -s : s;
      if (abs > peak) peak = abs;
      sumSq += s * s;
    }
    return peak < DIGITAL_SILENCE_PEAK_THRESHOLD && (sumSq / Math.max(1, validSamples)) < DIGITAL_SILENCE_RMS_SQ_THRESHOLD;
  };

  const assertActive = (): void => {
    if (disposed) throw new Error('Silero VAD session is disposed');
  };

  const ensureStateTensor = (): SileroVadTensorLike => {
    if (!stateTensor) {
      stateTensor = new ort.Tensor(
        'float32',
        new Float32Array(SILERO_VAD_STATE_ELEMENT_COUNT),
        [...SILERO_VAD_STATE_SHAPE],
      );
    }
    return stateTensor;
  };

  const runFrame = async (
    frame: Float32Array,
    validSamples: number,
  ): Promise<SileroVadFrameProbability> => {
    if (isDigitalSilenceFrame(frame, validSamples)) {
      silentStreak += 1;
      if (silentStreak >= DIGITAL_SILENCE_SKIP_STREAK) {
        context.set(frame.subarray(SILERO_VAD_WINDOW_SAMPLES - SILERO_VAD_CONTEXT_SAMPLES));
        const startMs = (processedSamples / sampleRate) * 1000;
        processedSamples += validSamples;
        const endMs = (processedSamples / sampleRate) * 1000;
        return { startMs, endMs, probability: 0 };
      }
    } else {
      silentStreak = 0;
    }

    inputData.set(context, 0);
    inputData.set(frame, SILERO_VAD_CONTEXT_SAMPLES);

    const inputTensor = new ort.Tensor('float32', inputData, [1, SILERO_VAD_INPUT_SAMPLES]);
    const prevState = ensureStateTensor();
    let outputTensor: SileroVadTensorLike | undefined;
    let nextStateTensor: SileroVadTensorLike | undefined;
    let committedNextState = false;

    try {
      const outputs = await session.run({
        input: inputTensor,
        state: prevState,
        sr: srTensor,
      });
      outputTensor = outputs.output;
      nextStateTensor = outputs.stateN;
      assertActive();
      if (!outputTensor || !nextStateTensor) {
        throw new Error('Silero VAD inference returned missing output or stateN tensor');
      }
      const probability = Number(outputTensor.data[0]);
      if (!Number.isFinite(probability)) {
        throw new Error('Silero VAD inference returned non-finite probability');
      }
      // 仅在输出概率有效后提交隐藏状态与上下文尾窗，防止异常帧污染后续流式推理。
      stateTensor = nextStateTensor;
      committedNextState = true;
      context.set(frame.subarray(SILERO_VAD_WINDOW_SAMPLES - SILERO_VAD_CONTEXT_SAMPLES));
      const startMs = (processedSamples / sampleRate) * 1000;
      processedSamples += validSamples;
      const endMs = (processedSamples / sampleRate) * 1000;
      return { startMs, endMs, probability };
    } finally {
      inputTensor.dispose?.();
      outputTensor?.dispose?.();
      if (committedNextState) {
        if (nextStateTensor !== prevState) prevState.dispose?.();
      } else if (nextStateTensor && nextStateTensor !== prevState) {
        nextStateTensor.dispose?.();
      }
    }
  };

  return {
    async processChunk(pcm16k: Float32Array): Promise<SileroVadFrameProbability[]> {
      assertActive();
      const frames: SileroVadFrameProbability[] = [];
      let offset = 0;
      while (offset < pcm16k.length) {
        assertActive();
        if (pendingLength === 0 && pcm16k.length - offset >= SILERO_VAD_WINDOW_SAMPLES) {
          frames.push(
            await runFrame(
              pcm16k.subarray(offset, offset + SILERO_VAD_WINDOW_SAMPLES),
              SILERO_VAD_WINDOW_SAMPLES,
            ),
          );
          offset += SILERO_VAD_WINDOW_SAMPLES;
        } else {
          const take = Math.min(SILERO_VAD_WINDOW_SAMPLES - pendingLength, pcm16k.length - offset);
          pending.set(pcm16k.subarray(offset, offset + take), pendingLength);
          pendingLength += take;
          offset += take;
          if (pendingLength === SILERO_VAD_WINDOW_SAMPLES) {
            pendingLength = 0;
            frames.push(await runFrame(pending, SILERO_VAD_WINDOW_SAMPLES));
          }
        }
      }
      return frames;
    },

    async flush(): Promise<SileroVadFrameProbability[]> {
      assertActive();
      if (pendingLength === 0) return [];
      const remaining = pendingLength;
      pending.fill(0, remaining);
      pendingLength = 0;
      return [await runFrame(pending, remaining)];
    },

    reset(): void {
      stateTensor?.dispose?.();
      stateTensor = undefined;
      context.fill(0);
      pending.fill(0);
      pendingLength = 0;
      processedSamples = 0;
      silentStreak = 0;
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      try {
        await session.release?.();
      } finally {
        stateTensor?.dispose?.();
        stateTensor = undefined;
        srTensor.dispose?.();
        context.fill(0);
        pending.fill(0);
        pendingLength = 0;
      }
    },
  };
}

/** 使用双阈值迟滞与最短语音/静音时长将帧级概率切分为语音时间段。 */
export function segmentProbabilitiesToSpeechRanges(
  frames: readonly SileroVadFrameProbability[],
  options: SileroVadHysteresisOptions = {},
): SileroVadSpeechRange[] {
  if (frames.length === 0) return [];
  const speechThreshold = options.speechThreshold ?? DEFAULT_SPEECH_THRESHOLD;
  const negThreshold = options.negThreshold ?? DEFAULT_NEG_THRESHOLD;
  const minSpeechMs = Math.max(0, options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS);
  const minSilenceMs = Math.max(0, options.minSilenceMs ?? DEFAULT_MIN_SILENCE_MS);
  const sampleRate = options.sampleRate ?? SILERO_VAD_SAMPLE_RATE;
  const minSpeechSamples = (minSpeechMs * sampleRate) / 1000;
  const minSilenceSamples = (minSilenceMs * sampleRate) / 1000;

  const segments: SileroVadSpeechRange[] = [];
  let triggered = false;
  let segmentStartMs = 0;
  let silenceStartMs: number | undefined;

  for (const frame of frames) {
    if (!triggered) {
      if (frame.probability >= speechThreshold) {
        triggered = true;
        segmentStartMs = frame.startMs;
        silenceStartMs = undefined;
      }
      continue;
    }

    if (frame.probability >= negThreshold) {
      silenceStartMs = undefined;
      continue;
    }

    if (silenceStartMs === undefined) silenceStartMs = frame.startMs;
    const silenceSamples = ((frame.endMs - silenceStartMs) * sampleRate) / 1000;
    if (silenceSamples >= minSilenceSamples) {
      const speechSamples = ((silenceStartMs - segmentStartMs) * sampleRate) / 1000;
      if (speechSamples >= minSpeechSamples) {
        segments.push({ startMs: segmentStartMs, endMs: silenceStartMs });
      }
      triggered = false;
      silenceStartMs = undefined;
    }
  }

  if (triggered) {
    const segmentEndMs = silenceStartMs ?? frames[frames.length - 1]!.endMs;
    const speechSamples = ((segmentEndMs - segmentStartMs) * sampleRate) / 1000;
    if (speechSamples >= minSpeechSamples) {
      segments.push({ startMs: segmentStartMs, endMs: segmentEndMs });
    }
  }

  return segments;
}

let sharedVadSession: SileroVadSession | undefined;
let sharedVadUsers = 0;
let sharedVadIdleTimer: ReturnType<typeof setTimeout> | undefined;

function clearSharedVadIdleTimer(): void {
  if (sharedVadIdleTimer === undefined) return;
  clearTimeout(sharedVadIdleTimer);
  sharedVadIdleTimer = undefined;
}

/** 获取跨 seek/重启复用的常驻 Silero VAD 会话；仅在无自定义依赖注入时启用。 */
export async function acquireSharedSileroVadSession(options: SileroVadSessionOptions = {}): Promise<SileroVadSession> {
  clearSharedVadIdleTimer();
  if (!sharedVadSession) {
    sharedVadSession = await createSileroVadSession(options);
  }
  sharedVadUsers += 1;
  return sharedVadSession;
}

/** 归还常驻 Silero VAD 会话，并在空闲超时后自动释放 WASM 内存。 */
export function releaseSharedSileroVadSession(idleMs = SHARED_VAD_IDLE_DISPOSE_MS): void {
  if (sharedVadUsers > 0) sharedVadUsers -= 1;
  if (sharedVadUsers > 0 || !sharedVadSession) return;
  clearSharedVadIdleTimer();
  sharedVadIdleTimer = setTimeout(() => {
    sharedVadIdleTimer = undefined;
    const stale = sharedVadSession!;
    sharedVadSession = undefined;
    void stale.dispose();
  }, idleMs);
}

/** 立即销毁常驻 Silero VAD 会话（用于页面卸载或测试重置）。 */
export async function disposeSharedSileroVadSession(): Promise<void> {
  clearSharedVadIdleTimer();
  sharedVadUsers = 0;
  const stale = sharedVadSession;
  sharedVadSession = undefined;
  await stale?.dispose();
}

function canUseSharedSession(options: SileroVadSessionOptions): boolean {
  return !options.ort && !options.createSession && !options.modelBytes && !options.fetch && !options.cache && !options.resolveWasmPaths;
}

/** 端到端执行 Silero VAD 检测；模型加载或推理失败（非取消）时安全回退为整段透传区间。 */
export async function detectSpeechSegments(
  pcm16k: Float32Array,
  options: SileroVadDetectOptions = {},
): Promise<SileroVadDetectResult> {
  const sampleRate = options.sampleRate ?? SILERO_VAD_SAMPLE_RATE;
  const durationMs = (pcm16k.length / sampleRate) * 1000;
  throwIfAborted(options.signal);
  if (pcm16k.length === 0) {
    return { segments: [], frames: [], fallback: false };
  }

  const useShared = canUseSharedSession(options);
  let session: SileroVadSession | undefined;
  try {
    session = useShared ? await acquireSharedSileroVadSession(options) : await createSileroVadSession(options);
    session.reset();
    throwIfAborted(options.signal);
    const headFrames = await session.processChunk(pcm16k);
    throwIfAborted(options.signal);
    const tailFrames = await session.flush();
    const frames = [...headFrames, ...tailFrames];
    return {
      segments: segmentProbabilitiesToSpeechRanges(frames, options),
      frames,
      fallback: false,
    };
  } catch (error) {
    if (options.signal?.aborted || isAbortError(error)) throw error;
    if (useShared && session) {
      await disposeSharedSileroVadSession();
      session = undefined;
    }
    return {
      segments: [{ startMs: 0, endMs: durationMs }],
      frames: [],
      fallback: true,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (useShared) {
      if (session) releaseSharedSileroVadSession();
    } else {
      await session?.dispose();
    }
  }
}
