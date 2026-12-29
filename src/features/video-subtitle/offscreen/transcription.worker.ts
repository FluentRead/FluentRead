/**
 * @file src/features/video-subtitle/offscreen/transcription.worker.ts
 * 文件职责：运行独立的 Whisper ONNX Worker，复用模型 session 并执行受限时长的本地音频推理。
 * 主要内容：配置 WASM/WebGPU 和分模块精度、串行复用模型，每窗整体只安排一次 CPU 间歇（WebGPU 跳过人工休眠），每窗检测语言并共享特征与编码，跳过数字静音、恢复裁剪偏移，在退化重试时复用已检出语种及同窗特征/编码张量避免重复语言检测与编码计算，仅对真实 WebGPU 或多线程 WASM 初始化/推理故障标记 CPU 回退。生成计时器协作停止解码；独立 Offscreen owner 的墙钟超时负责终止 Worker，同线程计时器不保证原生算子中的实时中断。
 * 模块边界：只运行模型与 Worker 消息循环，入站先经唯一 Worker 协议校验；不访问页面 DOM、后台消息或共享 Offscreen 业务状态。
 */
import {forceSingleThreadInference, localCooperativePacerOptions, localHighThroughputWasmThreads, paceLocalInference, paceLocalInitialization} from '@/src/shared/onnx/resources';
import {resolveExtensionAssetUrl} from '@/src/shared/onnx/workerHelpers';
import { env, InterruptableStoppingCriteria, pipeline, Tensor } from '@huggingface/transformers';
import {
  getVideoLocalTranscriptionModelId,
  getVideoLocalTranscriptionInferenceTimeoutMs,
  isSenseVoiceSupportedLanguage,
  normalizeVideoLocalTranscriptionModel,
  isDegenerateVideoTranscript,
  prepareWhisperAudioWindow,
  type VideoAiModelDtype,
} from '@/src/features/video-subtitle/transcription';
import type {SenseVoiceSession} from './senseVoiceRunner';
import {
  VIDEO_AI_MODEL_REMOTE_HOST,
  VIDEO_AI_MODEL_REMOTE_PATH_TEMPLATE,
  createVideoAiModelCache,
  readCachedVideoAiModelState,
} from './modelCache';
import {VIDEO_AI_MODEL_REVISION} from '@/src/features/video-subtitle/modelFiles';
import {parseWhisperChunkTimestamps} from './timestampParser';
import {buildWhisperTranscriptionGenerationOptions, chooseWhisperSourceLanguage, normalizeWhisperSourceLanguage, type WhisperDetectedLanguage} from './transcriptionOptions';
import {assertOnnxWasmRuntimeSupported, configureOnnxWasmBackend, isOnnxJspiUnsupportedError, resolveOnnxWasmAssetPaths, withCompressedWasmBinary} from '@/src/shared/onnx/wasmBinary';
import {getCachedWebGpuAdapterProbe} from '@/src/shared/onnx/webgpu';
import {prepareWhisperEncoderReuse, prepareWhisperProcessorReuse, withWhisperStoppingCriteria, type WhisperAudioProcessor, type WhisperEncoderReuse, type WhisperEncoderReuseModel, type WhisperProcessorReuse} from './whisperEncoderReuse';
import {computeWhisperInputFeaturesTensor} from './whisperMelSpectrogram';
import {createLiveRepetitionStoppingCriteria, installFastWhisperLogitsProcessors} from './whisperFastLogits';
import type {InferenceBackend} from '@/src/core/messaging/inference';
import type {VideoTranscriptionResult, VideoTranscriptionSegment, VideoTranscriptionWordTiming} from '@/src/core/messaging/video';
import {readWorkerRequestId} from '@/src/core/messaging/validation';
import {isVideoWorkerDisposal, parseVideoWorkerRequest, type VideoWorkerRequest as WorkerRequest, type VideoWorkerResponse as WorkerResponse} from '../workerProtocol';

type LocalTranscriber = ((
  audio: Float32Array,
  options: Record<string, unknown>,
) => Promise<unknown>) & {
  dispose?: () => Promise<void>;
  processor?: WhisperAudioProcessor;
  model?: ((inputs: Record<string, unknown>) => Promise<{logits?: {data: ArrayLike<number>; dims?: readonly number[]}}>) & WhisperEncoderReuseModel & {
    config?: {model_type?: unknown; is_encoder_decoder?: unknown; is_multilingual?: unknown; decoder_start_token_id?: unknown};
    generation_config?: {is_multilingual?: unknown; decoder_start_token_id?: unknown; lang_to_id?: unknown; eos_token_id?: unknown; no_timestamps_token_id?: unknown};
  };
};

type LocalTranscriptionBackend = InferenceBackend;
type LocalVideoTranscriptionSegment = VideoTranscriptionSegment;
interface WorkerTranscriptionResult extends VideoTranscriptionResult {
  text: string;
  segments: LocalVideoTranscriptionSegment[];
  model: string;
}

class WebGpuFallbackError extends Error {
  readonly retryWithCpu = true;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'WebGpuFallbackError';
  }
}

class WasmThreadFallbackError extends Error {
  readonly retryWithCpu = true;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'WasmThreadFallbackError';
  }
}

let transcriberPromise: Promise<LocalTranscriber> | null = null;
let senseVoicePromise: Promise<SenseVoiceSession> | null = null;
let transcriberModelId = '';
let transcriberBackend: LocalTranscriptionBackend | undefined;
let transcriberGpuInfo = '';
let transcriberThreads = 1;
let transcriberDtype: 'fp16' | 'q4' | 'q8' | undefined;
let transcriberEncoderDtype: VideoAiModelDtype | undefined;
let wasmRuntimeThreads: number | null = null;
let webGpuProbePromise: Promise<{available: boolean; f16: boolean; info: string}> | null = null;
let webGpuProbeInfo = '';
let webGpuF16Supported = false;
let webGpuDisabled = false;
let workerTaskQueue: Promise<void> = Promise.resolve();
const autoLanguageLock = createWhisperAutoLanguageLock();
let activeLanguageSessionKey = '';

const MAX_WHISPER_AUDIO_SECONDS = 30;

function configureEnvironment(): void {
env.allowLocalModels = false;
env.allowRemoteModels = true;
// Keep the bundled MJS URL: Transformers v4's WASM cache uses a blob: import blocked by MV3.
Object.assign(env, {useBrowserCache: true, useWasmCache: false});
env.remoteHost = VIDEO_AI_MODEL_REMOTE_HOST;
// Metadata probes omit pipeline's revision. Use the same cache key as the downloaded weights.
env.remotePathTemplate = VIDEO_AI_MODEL_REMOTE_PATH_TEMPLATE.replace('{revision}', VIDEO_AI_MODEL_REVISION);

if (env.backends.onnx.wasm) {
  env.backends.onnx.wasm.numThreads = localHighThroughputWasmThreads();
  // Dedicated worker 已经是隔离执行上下文；proxy worker 在扩展页面中
  // 反而会触发 extension:// WASM 加载失败，因此保持关闭。
  configureOnnxWasmBackend(env.backends.onnx.wasm, resolveOnnxWasmAssetPaths(extensionUrl));
}
}

async function configureModelCache(): Promise<void> {
  const configured = await createVideoAiModelCache();
  if (configured.sharedCache) {
    // CacheStorage 仍作为只读兜底；新增或补齐的文件只写进用户选择的共享目录。
    env.useCustomCache = true;
    env.customCache = configured.cache;
    env.useBrowserCache = false;
    env.useFSCache = false;
    return;
  }
  env.useCustomCache = false;
  env.customCache = null;
  env.useBrowserCache = true;
}

const extensionUrl = (path: string) => resolveExtensionAssetUrl(path, self.location.href);

function configureWasmThreads(
  model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>,
): number {
  // ORT initializes one thread pool per worker lifetime. The offscreen owner
  // recreates this worker when the selected model changes, so the first model
  // reliably determines the pool size and subsequent requests reuse it.
  if (wasmRuntimeThreads !== null) {
    transcriberThreads = wasmRuntimeThreads;
    return wasmRuntimeThreads;
  }
  const available = localHighThroughputWasmThreads();
  // Whisper 编码器始终跑固定 30s（1500 帧），仅 tiny 保守封顶 2 线程以避免小张量 pthread 同步倒挂。
  const threads = model === 'tiny' ? Math.min(2, available) : available;
  if (env.backends.onnx.wasm) env.backends.onnx.wasm.numThreads = threads;
  wasmRuntimeThreads = threads;
  transcriberThreads = threads;
  return threads;
}

async function canUseWebGpu(): Promise<boolean> {
  if (webGpuDisabled) return false;
  const result = await (webGpuProbePromise ||= getCachedWebGpuAdapterProbe());
  webGpuProbeInfo = result.info;
  webGpuF16Supported = result.f16;
  return result.available && !webGpuDisabled;
}

function disableWebGpu(reason: unknown): void {
  if (webGpuDisabled) return;
  webGpuDisabled = true;
  console.warn('[FluentRead] 本地视频 Worker 已禁用 WebGPU，当前生命周期改用 WASM', reason);
}

function initializeOnnxPipeline<T>(createPipeline: () => Promise<T>, skipRest = false): Promise<T> {
  const wasm = env.backends.onnx.wasm;
  const wasmUrl = resolveOnnxWasmAssetPaths(extensionUrl).wasm;
  return paceLocalInitialization(
    () => wasm && wasmUrl.split(/[?#]/, 1)[0]!.endsWith('.gz')
      ? withCompressedWasmBinary(wasm, wasmUrl, createPipeline)
      : createPipeline(),
    skipRest ? {skipRest: true} : localCooperativePacerOptions(false),
  );
}

async function createWasmTranscriber(modelId: string): Promise<LocalTranscriber> {
  const createPipeline = () => pipeline('automatic-speech-recognition', modelId, {
    // ORT 的 CPU arena / memory pattern 会为动态 Whisper 窗口保留大块
    // 中间张量。实测 arenaON 仅快 1.0% 且 RSS 相同，保持关闭以维持可回收峰值。
    session_options: {
      // q8 避开锁定 ORT 的 QDQSelectorActionTransformer 转置缺陷；Tiny/Base/Small 均经 13 语种验证。
      extra: {optimization: {disable_specified_optimizers: 'QDQSelectorActionTransformer'}},
      enableCpuMemArena: false,
      enableMemPattern: false,
      executionMode: 'sequential',
    },
    device: 'wasm',
    dtype: 'q8',
    revision: VIDEO_AI_MODEL_REVISION,
  }) as unknown as Promise<LocalTranscriber>;

  try {
    const transcriber = await initializeOnnxPipeline(createPipeline);
    transcriberDtype = 'q8';
    transcriberEncoderDtype = 'q8';
    return transcriber;
  } catch (error) {
    if (transcriberThreads > 1) throw new WasmThreadFallbackError(error);
    throw error;
  }
}

async function createLocalTranscriber(
  modelId: string,
  model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>,
): Promise<LocalTranscriber> {
  assertOnnxWasmRuntimeSupported();
  await configureModelCache();
  if (await canUseWebGpu()) {
    let gpuTranscriber: LocalTranscriber | null = null;
    try {
      const useFp16 = webGpuF16Supported;
      // Apple M4 Metal WebGPU 下 encoder_model_fp16.onnx 会产生严重乱码；仅 Apple/Metal GPU 回退 fp32 编码器，
      // 其余已验证支持 shader-f16 的 NVIDIA/AMD/Intel GPU 直接启用 fp16 编码器。
      const isAppleGpu = /apple/i.test(webGpuProbeInfo);
      const useSmallGpu = model === 'small';
      const canUseFp16Encoder = useFp16 && !isAppleGpu;
      const gpuDtype: 'fp16' | 'q4' = useSmallGpu || !useFp16 ? 'q4' : 'fp16';
      const encoderDtype: VideoAiModelDtype = canUseFp16Encoder
        ? 'fp16'
        : useSmallGpu || useFp16
          ? 'fp32'
          : 'q4';
      const dtypeConfig = canUseFp16Encoder
        ? {encoder_model: 'fp16' as const, decoder_model_merged: useSmallGpu ? 'q4' as const : 'fp16' as const}
        : useSmallGpu
          ? {encoder_model: 'fp32' as const, decoder_model_merged: 'q4' as const}
          : useFp16
            ? {encoder_model: 'fp32' as const, decoder_model_merged: 'fp16' as const}
            : 'q4' as const;
      const createPipeline = () => pipeline('automatic-speech-recognition', modelId, {
        session_options: {
          enableCpuMemArena: false,
          enableMemPattern: false,
          executionMode: 'sequential',
        },
        device: 'webgpu',
        dtype: dtypeConfig,
        revision: VIDEO_AI_MODEL_REVISION,
      }) as unknown as Promise<LocalTranscriber>;
      gpuTranscriber = await initializeOnnxPipeline(createPipeline, true);
      transcriberBackend = 'webgpu';
      transcriberDtype = gpuDtype;
      transcriberEncoderDtype = encoderDtype;
      transcriberGpuInfo = webGpuProbeInfo;
      transcriberThreads = 0;
      console.info(`[FluentRead] 本地视频 Worker 使用 WebGPU/${gpuDtype} 推理`, transcriberGpuInfo);
      return gpuTranscriber;
    } catch (error) {
      disableWebGpu(error);
      try {
        await gpuTranscriber?.dispose?.();
      } catch {
        // GPU session 清理失败时仍交给 owner 终止当前 Worker。
      }
      transcriberBackend = undefined;
      transcriberGpuInfo = '';
      transcriberDtype = undefined;
      transcriberEncoderDtype = undefined;
      console.warn('[FluentRead] Worker WebGPU Whisper 初始化失败，请求 fresh WASM Worker', error);
      throw new WebGpuFallbackError(error);
    }
  }

  configureWasmThreads(model);
  const transcriber = await createWasmTranscriber(modelId);
  transcriberBackend = 'wasm';
  transcriberGpuInfo = '';
  console.info(`[FluentRead] 本地视频 Worker 使用 WASM/${transcriberDtype} 推理（${transcriberThreads} 线程）`);
  return transcriber;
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

async function resolveEffectiveWorkerModel(
  request: Pick<WorkerRequest, 'model' | 'sourceLanguage'>,
): Promise<ReturnType<typeof normalizeVideoLocalTranscriptionModel>> {
  const requested = normalizeVideoLocalTranscriptionModel(request.model);
  if (requested === 'sensevoice-small' && !isSenseVoiceSupportedLanguage(request.sourceLanguage)) {
    await assertWhisperSmallReadyForSenseVoiceFallback(request.sourceLanguage);
    return 'small';
  }
  return requested;
}

async function getLocalSenseVoiceSession(): Promise<SenseVoiceSession> {
  const modelId = getVideoLocalTranscriptionModelId('sensevoice-small');
  if (senseVoicePromise && transcriberModelId === modelId) return senseVoicePromise;
  if (transcriberPromise) {
    await disposeTranscriber();
  }
  transcriberModelId = modelId;
  senseVoicePromise = (async () => {
    assertOnnxWasmRuntimeSupported();
    const configured = await createVideoAiModelCache();
    const threads = configureWasmThreads('sensevoice-small');
    const {createSenseVoiceSession} = await import('./senseVoiceRunner');
    try {
      const session = await initializeOnnxPipeline(() => createSenseVoiceSession({
        cache: configured.cache,
        numThreads: threads,
        resolveWasmPaths: () => resolveOnnxWasmAssetPaths(extensionUrl),
      }));
      transcriberBackend = 'wasm';
      transcriberGpuInfo = '';
      transcriberDtype = 'q8';
      transcriberEncoderDtype = 'q8';
      transcriberThreads = session.threads;
      return session;
    } catch (error) {
      if (transcriberThreads > 1) throw new WasmThreadFallbackError(error);
      throw error;
    }
  })().catch((error) => {
    senseVoicePromise = null;
    transcriberModelId = '';
    transcriberBackend = undefined;
    transcriberGpuInfo = '';
    transcriberDtype = undefined;
    transcriberEncoderDtype = undefined;
    throw error;
  });
  return senseVoicePromise;
}

async function getLocalTranscriber(model: unknown): Promise<LocalTranscriber> {
  const normalizedModel = normalizeVideoLocalTranscriptionModel(model);
  const modelId = getVideoLocalTranscriptionModelId(normalizedModel);
  if (transcriberPromise && transcriberModelId === modelId) return transcriberPromise;

  if (senseVoicePromise) {
    await disposeTranscriber();
  }

  if (transcriberPromise && transcriberModelId !== modelId) {
    autoLanguageLock.reset();
    activeLanguageSessionKey = '';
    const previousPromise = transcriberPromise;
    transcriberPromise = null;
    transcriberModelId = '';
    try {
      const previous = await previousPromise;
      await previous.dispose?.();
    } catch {
      // 旧模型失败时继续加载当前选择的模型。
    }
  }

  transcriberModelId = modelId;
  transcriberPromise = createLocalTranscriber(modelId, normalizedModel).catch((error) => {
    transcriberPromise = null;
    transcriberModelId = '';
    transcriberBackend = undefined;
    transcriberGpuInfo = '';
    transcriberDtype = undefined;
    transcriberEncoderDtype = undefined;
    throw error;
  });
  return transcriberPromise;
}

async function runModelInference<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    // 语种不支持属于请求参数错误，不能触发 WebGPU/WASM 线程降级或污染会话后端选择。
    if (error instanceof Error && /^Language "[^"]+" is not supported/.test(error.message)) throw error;
    if (transcriberBackend === 'webgpu') throw new WebGpuFallbackError(error);
    if (transcriberBackend === 'wasm' && transcriberThreads > 1) throw new WasmThreadFallbackError(error);
    throw error;
  }
}

function disposeTensorTree(value: unknown, seen = new Set<object>()): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  const disposable = value as {dispose?: unknown};
  if (typeof disposable.dispose === 'function') {
    disposable.dispose();
    return;
  }
  Object.values(value).forEach((child) => disposeTensorTree(child, seen));
}

async function detectWhisperSourceLanguage(
  transcriber: LocalTranscriber,
  audio: Float32Array,
): Promise<{detected: WhisperDetectedLanguage; encoder: WhisperEncoderReuse | null; processor: WhisperProcessorReuse | null; processed: Record<string, unknown> | null} | null> {
  const processor = transcriber.processor;
  const model = transcriber.model;
  const generationConfig = model?.generation_config;
  const modelConfig = model?.config;
  const isMultilingual = generationConfig?.is_multilingual ?? modelConfig?.is_multilingual;
  const langToId = generationConfig?.lang_to_id;
  const decoderStartTokenId = generationConfig?.decoder_start_token_id ?? modelConfig?.decoder_start_token_id;
  if (isMultilingual === false || !processor || !model || typeof decoderStartTokenId !== 'number'
    || !Number.isSafeInteger(decoderStartTokenId)) return null;
  if (!langToId || typeof langToId !== 'object') throw new Error('Whisper 模型缺少语言 token 配置');

  const fastFeature = computeWhisperInputFeaturesTensor(audio, processor, Tensor);
  const processed = fastFeature ? {input_features: fastFeature} : await processor(audio);
  const decoderInputIds = new Tensor(
    'int64', BigInt64Array.from([BigInt(decoderStartTokenId)]), [1, 1],
  );
  let output: {logits?: {data: ArrayLike<number>; dims?: readonly number[]}} | undefined;
  let encoder: WhisperEncoderReuse | null = null;
  let processorReuse: WhisperProcessorReuse | null = null;
  let handedToGeneration = false;
  let processedCleanupAttempted = false;
  try {
    let detected: WhisperDetectedLanguage;
    try {
      encoder = await runModelInference(() => prepareWhisperEncoderReuse(model, processed, env.version));
      output = await runModelInference(() => model({...processed, ...encoder?.modelInputs, decoder_input_ids: decoderInputIds}));
      const language = chooseWhisperSourceLanguage(output.logits, {isMultilingual, langToId});
      if (!language) throw new Error('Whisper 首步没有可用的语言 token logits');
      detected = language;
    } finally {
      // Transformers.js 3.8.1 与 4.2.0 的 generate() 均无法直接复用仅含 encoder cross-KV 的 past_key_values：
      // 只要 past_key_values 非空即置 use_cache_branch=true，缺少 decoder self-KV 校验失败，且会把多 token init_tokens 截成末 token；
      // 因此此处必须立即释放首步 logits 与 KV，避免显存泄漏。
      try {disposeTensorTree(output);}
      finally {decoderInputIds.dispose?.();}
    }
    processorReuse = prepareWhisperProcessorReuse(transcriber, audio, processed, env.version);
    if (!processorReuse) {
      // 清理先于交接；如果抛错，外层仍拥有 encoder，特征也不能重复释放。
      processedCleanupAttempted = true;
      disposeTensorTree(processed);
    }
    handedToGeneration = true;
    return {detected, encoder, processor: processorReuse, processed: processorReuse ? processed : null};
  } finally {
    // A direct model forward bypasses pipeline's normal generation cleanup;
    // 未交给 generation 的 encoder 属于检测失败；其释放失败也不能跳过特征。
    // Compatible features remain owned by this request until generation's
    // finally; unsupported processors retain the original second processing.
    try {if (!handedToGeneration) encoder?.dispose();}
    finally {if (!handedToGeneration && !processedCleanupAttempted) disposeTensorTree(processed);}
  }
}

async function prepareExplicitWindowReuse(
  transcriber: LocalTranscriber,
  audio: Float32Array,
): Promise<ReusedWhisperWindow & {processor: WhisperProcessorReuse | null}> {
  const processor = transcriber.processor;
  const model = transcriber.model;
  if (!processor || !model) return {encoder: null, processed: null, processor: null};
  const fastFeature = computeWhisperInputFeaturesTensor(audio, processor, Tensor);
  const canReuseEncoder = typeof model._prepare_encoder_decoder_kwargs_for_generation === 'function';
  if (!fastFeature && !canReuseEncoder) return {encoder: null, processed: null, processor: null};
  const processed = fastFeature ? {input_features: fastFeature} : await processor(audio);
  let encoder: WhisperEncoderReuse | null = null;
  let processorReuse: WhisperProcessorReuse | null = null;
  let handedToGeneration = false;
  let processedCleanupAttempted = false;
  try {
    encoder = canReuseEncoder
      ? await runModelInference(() => prepareWhisperEncoderReuse(model, processed, env.version))
      : null;
    processorReuse = prepareWhisperProcessorReuse(transcriber, audio, processed, env.version);
    if (!processorReuse) {
      processedCleanupAttempted = true;
      disposeTensorTree(processed);
    }
    handedToGeneration = true;
    return {encoder, processed: processorReuse ? processed : null, processor: processorReuse};
  } finally {
    try {if (!handedToGeneration) encoder?.dispose();}
    finally {if (!handedToGeneration && !processedCleanupAttempted) disposeTensorTree(processed);}
  }
}

async function resolveWhisperSourceLanguage(
  transcriber: LocalTranscriber,
  audio: Float32Array,
): Promise<{language: string; confidence: number; detectionMs: number; encoder: WhisperEncoderReuse | null; processor: WhisperProcessorReuse | null; processed: Record<string, unknown> | null}> {
  const detectionStartedAt = performance.now();
  const detection = await detectWhisperSourceLanguage(transcriber, audio);
  if (!detection) throw new Error('无法自动检测本地视频音频语言，请在视频字幕设置中选择源语言后重试');
  const {detected, encoder, processor, processed} = detection;
  // 混合语种视频可能在任意窗口切换；置信度只描述当前窗口，不永久锁定后续音频。
  return {language: detected.language, confidence: detected.confidence, detectionMs: performance.now() - detectionStartedAt, encoder, processor, processed};
}

function cleanTranscriptText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^\[(?:blank_audio|silence)\]$/i.test(text) ? '' : text;
}

export interface WhisperAutoLanguageLock {
  resolve(sessionKey: string | undefined): {language: string; confidence: number} | null;
  observe(sessionKey: string | undefined, language: string, confidence: number): void;
  reset(sessionKey?: string): void;
}

/** 可选流级语种锁：连续 2 窗高置信度 (>=0.90) 后锁定语种，每 10 窗周期复检，异常/切换/释放即重置。 */
export function createWhisperAutoLanguageLock(options?: {
  minConsecutive?: number;
  minConfidence?: number;
  recheckInterval?: number;
}): WhisperAutoLanguageLock {
  const minConsecutive = Math.max(1, options?.minConsecutive ?? 2);
  const minConfidence = options?.minConfidence ?? 0.9;
  const recheckInterval = Math.max(1, options?.recheckInterval ?? 10);
  const states = new Map<string, {language: string; confidence: number; streak: number; locked: boolean; windowsSinceCheck: number}>();
  return {
    resolve(sessionKey) {
      if (!sessionKey) return null;
      const state = states.get(sessionKey);
      if (!state || !state.locked) return null;
      state.windowsSinceCheck += 1;
      if (state.windowsSinceCheck >= recheckInterval) {
        state.windowsSinceCheck = 0;
        return null;
      }
      return {language: state.language, confidence: state.confidence};
    },
    observe(sessionKey, language, confidence) {
      if (!sessionKey) return;
      if (!Number.isFinite(confidence) || confidence < minConfidence) {
        states.delete(sessionKey);
        return;
      }
      const prev = states.get(sessionKey);
      const streak = prev && prev.language === language ? prev.streak + 1 : 1;
      states.set(sessionKey, {
        language,
        confidence,
        streak,
        locked: streak >= minConsecutive,
        windowsSinceCheck: 0,
      });
    },
    reset(sessionKey) {
      if (sessionKey) states.delete(sessionKey);
      else states.clear();
    },
  };
}

interface ReusedLanguageDetection {
  language: string;
  confidence: number;
  detectionMs: number;
  encoderReuse: boolean;
}

interface ReusedWhisperWindow {
  encoder: WhisperEncoderReuse | null;
  processed: Record<string, unknown> | null;
}

async function transcribeAudioOnce(
  request: WorkerRequest,
  model: ReturnType<typeof normalizeVideoLocalTranscriptionModel>,
  boundedAudio: Float32Array,
  retryDegenerate = false,
  generationAudioSeconds = boundedAudio.length / 16_000,
  forcedLanguageDetection?: ReusedLanguageDetection,
  reusedWindow?: ReusedWhisperWindow,
  remainingTimeoutMs?: number,
): Promise<WorkerTranscriptionResult> {
  const transcriber = await getLocalTranscriber(model);
  const inferenceStartedAt = performance.now();
  const sessionKey = request.languageSessionKey;
  if (sessionKey && activeLanguageSessionKey && sessionKey !== activeLanguageSessionKey) {
    autoLanguageLock.reset(activeLanguageSessionKey);
  }
  if (sessionKey) activeLanguageSessionKey = sessionKey;
  const normalizedExplicitLanguage = normalizeWhisperSourceLanguage(request.sourceLanguage);
  const lockedLanguage = !normalizedExplicitLanguage && !forcedLanguageDetection
    ? autoLanguageLock.resolve(sessionKey)
    : null;
  const explicitSourceLanguage = forcedLanguageDetection?.language
    || normalizedExplicitLanguage
    || lockedLanguage?.language;
  const inferenceTimeoutMs = remainingTimeoutMs ?? getVideoLocalTranscriptionInferenceTimeoutMs(model);
  const owned: ReusedWhisperWindow = {encoder: null, processed: null};
  try {
    // 同一窗内的编码复用、语言检测与解码属于单次窗口任务，只在整窗外围安排一次
    // CPU 间歇（WebGPU 跳过人工休眠），避免子步骤之间被重复插入休眠。
    const {output, languageDetection, encoderReused, interrupted, repetitionAborted} = await paceLocalInference(async () => {
      let detected: Awaited<ReturnType<typeof resolveWhisperSourceLanguage>> | undefined;
      let explicitWindow: Awaited<ReturnType<typeof prepareExplicitWindowReuse>> | undefined;
      if (!explicitSourceLanguage) {
        detected = await resolveWhisperSourceLanguage(transcriber, boundedAudio);
        owned.encoder = detected.encoder;
        owned.processed = detected.processed;
      } else if (!reusedWindow) {
        explicitWindow = await prepareExplicitWindowReuse(transcriber, boundedAudio);
        owned.encoder = explicitWindow.encoder;
        owned.processed = explicitWindow.processed;
      }
      const effectiveSourceLanguage = explicitSourceLanguage || detected!.language;
      const activeEncoder = reusedWindow?.encoder ?? detected?.encoder ?? explicitWindow?.encoder ?? null;
      const activeProcessor = reusedWindow?.processed
        ? prepareWhisperProcessorReuse(transcriber, boundedAudio, reusedWindow.processed, env.version)
        : detected?.processor ?? explicitWindow?.processor ?? null;
      // 正文、timestamp 和 EOS 共用 decoder 预算。Base/Small 保留多字节语言所需容量；
      // Tiny 使用已验证的有界时长预算，所有模型仍受独立停止条件约束。
      const stoppingCriteria = new InterruptableStoppingCriteria();
      const genConfig = transcriber.model?.generation_config;
      const rawEos = genConfig?.eos_token_id;
      const eosTokenId = typeof rawEos === 'number'
        ? rawEos
        : Array.isArray(rawEos) && typeof rawEos[0] === 'number' ? rawEos[0] : undefined;
      const timestampBegin = typeof genConfig?.no_timestamps_token_id === 'number'
        ? genConfig.no_timestamps_token_id + 1
        : undefined;
      const liveRepetitionCriteria = createLiveRepetitionStoppingCriteria({eosTokenId, timestampBegin});
      const restoreLogitsProcessors = installFastWhisperLogitsProcessors(transcriber.model);
      const timeout = self.setTimeout(() => stoppingCriteria.interrupt(), inferenceTimeoutMs);
      try {
        const options = buildWhisperTranscriptionGenerationOptions(model, effectiveSourceLanguage, generationAudioSeconds, stoppingCriteria);
        if (retryDegenerate) {
          options.no_repeat_ngram_size = 4;
          options.repetition_penalty = 1.15;
        }
        const operation = (generationOptions: Record<string, unknown>) => withWhisperStoppingCriteria(
          transcriber.model, [stoppingCriteria, liveRepetitionCriteria], env.version,
          () => runModelInference(() => transcriber(boundedAudio, generationOptions)),
        );
        const generate = () => activeEncoder
          ? activeEncoder.transcribe(options, operation)
          : operation(options);
        const generated = await (activeProcessor
          ? activeProcessor.transcribe(options, generate)
          : generate()) as { text?: unknown; chunks?: unknown };
        return {
          output: generated,
          languageDetection: detected ? {
            language: detected.language,
            confidence: detected.confidence,
            detectionMs: detected.detectionMs,
            encoderReuse: Boolean(detected.encoder),
          } : undefined,
          encoderReused: Boolean(activeEncoder),
          interrupted: stoppingCriteria.interrupted,
          repetitionAborted: liveRepetitionCriteria.interrupted,
        };
      } finally {
        try {restoreLogitsProcessors();}
        finally {self.clearTimeout(timeout);}
      }
    }, localCooperativePacerOptions(transcriberBackend === 'webgpu'));
    if (interrupted) {
      const error = new Error(`本地视频 AI 推理超过 ${inferenceTimeoutMs / 1000} 秒`);
      throw transcriberBackend === 'webgpu' ? new WebGpuFallbackError(error) : error;
    }

    if (repetitionAborted || isDegenerateVideoTranscript(output?.text) || (Array.isArray(output?.chunks)
      && output.chunks.some(chunk => isDegenerateVideoTranscript(chunk?.text)))) {
      if (!retryDegenerate) {
        autoLanguageLock.reset(sessionKey);
        // 退化重试直接沿用已检出语种与同窗特征/编码张量，不再重复语言检测、STFT 或编码计算。
        const reusable = owned.encoder || owned.processed ? owned : undefined;
        const retryTimeoutMs = Math.max(1, inferenceTimeoutMs - (performance.now() - inferenceStartedAt));
        const retried = await transcribeAudioOnce(
          request,
          model,
          boundedAudio,
          true,
          generationAudioSeconds,
          languageDetection,
          reusable,
          retryTimeoutMs,
        );
        retried.inferenceMs = performance.now() - inferenceStartedAt;
        return retried;
      }
      autoLanguageLock.reset(sessionKey);
      throw new Error('AI 字幕识别出现异常重复，请确认有人声并重新识别，或尝试其他模型');
    }

    if (languageDetection) {
      autoLanguageLock.observe(sessionKey, languageDetection.language, languageDetection.confidence);
    }

    const audioDurationMs = boundedAudio.length / 16;
    const segments = Array.isArray(output?.chunks)
      ? parseWhisperChunkTimestamps(output.chunks as any[], audioDurationMs)
        .map((segment) => ({...segment, text: cleanTranscriptText(segment.text)}))
        .filter((segment) => segment.text && segment.endMs > segment.startMs) as LocalVideoTranscriptionSegment[]
      : [];
    const inferenceMs = performance.now() - inferenceStartedAt;
    const detectionMeta = languageDetection || forcedLanguageDetection || (lockedLanguage ? {
      language: lockedLanguage.language,
      confidence: lockedLanguage.confidence,
      detectionMs: 0,
      encoderReuse: false,
    } : undefined);
    // dispatcher 串行：成功加载后到响应序列化前不会执行 dispose/模型切换，
    // 创建成功路径必定已设置 backend 和双模块 dtype；静音早返另行处理。
    const result = {
      text: cleanTranscriptText(output?.text),
      segments,
      model,
      backend: transcriberBackend,
      gpuInfo: transcriberGpuInfo || undefined,
      inferenceMs,
      audioDurationMs,
      threads: transcriberBackend === 'wasm' ? transcriberThreads : undefined,
      dtype: transcriberDtype,
      encoderDtype: transcriberEncoderDtype,
      decoderDtype: transcriberDtype,
      detectedLanguage: detectionMeta?.language,
      languageConfidence: detectionMeta?.confidence,
      languageDetectionMs: detectionMeta?.detectionMs,
      // 以本窗是否真实复用了编码器为准（显式语种/锁定语种/退化重试同样可能复用）。
      encoderReuse: encoderReused,
    };
    return result;
  } finally {
    try {owned.encoder?.dispose();}
    finally {disposeTensorTree(owned.processed);}
  }
}

function shiftSenseVoiceWords(
  words: readonly VideoTranscriptionWordTiming[] | undefined,
  offsetMs: number,
): VideoTranscriptionWordTiming[] | undefined {
  if (!words || words.length === 0) return undefined;
  const shifted: VideoTranscriptionWordTiming[] = [];
  let cursor = offsetMs;
  for (const word of words) {
    const rawStart = Number.isFinite(word.startMs) ? Math.max(0, word.startMs) + offsetMs : cursor;
    const startMs = Math.max(cursor, rawStart);
    const rawEnd = Number.isFinite(word.endMs) ? Math.max(0, word.endMs) + offsetMs : startMs;
    const endMs = Math.max(startMs, rawEnd);
    shifted.push({text: word.text, startMs, endMs});
    cursor = endMs;
  }
  return shifted;
}

async function transcribeAudio(request: WorkerRequest): Promise<WorkerTranscriptionResult> {
  const model = await resolveEffectiveWorkerModel(request);
  const audio = request.audio || new Float32Array();
  const maxSamples = MAX_WHISPER_AUDIO_SECONDS * 16_000;
  const boundedAudio = audio.length > maxSamples ? audio.subarray(0, maxSamples) : audio;
  const prepared = prepareWhisperAudioWindow(boundedAudio);
  if (prepared.audio.length === 0) {
    return {
      text: '',
      segments: [],
      model,
      backend: transcriberBackend,
      threads: transcriberBackend === 'wasm' ? transcriberThreads : undefined,
      dtype: transcriberDtype,
      // 静音早返不加载模型：仅当当前常驻会话正是所请求模型时才附带其精度/GPU 诊断，
      // 避免把其他模型（如 Base）的会话误归因到未加载的模型（如 Small）。
      ...(transcriberModelId === getVideoLocalTranscriptionModelId(model) ? {
        gpuInfo: transcriberGpuInfo || undefined,
        encoderDtype: transcriberEncoderDtype,
        decoderDtype: transcriberDtype,
      } : {}),
      inferenceMs: 0,
      audioDurationMs: prepared.sourceDurationMs,
    };
  }

  if (model === 'sensevoice-small') {
    const session = await getLocalSenseVoiceSession();
    const decoded = await paceLocalInference(
      () => runModelInference(() => session.transcribe(prepared.audio, request.sourceLanguage)),
      localCooperativePacerOptions(false),
    );
    const text = cleanTranscriptText(decoded.text);
    const segments: LocalVideoTranscriptionSegment[] = decoded.segments.map((segment) => {
      const {words: segmentWords, ...segmentRest} = segment;
      const shiftedWords = shiftSenseVoiceWords(segmentWords, prepared.offsetMs);
      return {
        ...segmentRest,
        startMs: segmentRest.startMs + prepared.offsetMs,
        endMs: segmentRest.endMs + prepared.offsetMs,
        ...(shiftedWords ? {words: shiftedWords} : {}),
      };
    });
    if (segments.length === 0 && text && prepared.audio.length !== boundedAudio.length) {
      const fallbackWords = shiftSenseVoiceWords(decoded.words, prepared.offsetMs);
      segments.push({
        startMs: prepared.offsetMs,
        endMs: prepared.offsetMs + prepared.audio.length / 16,
        text,
        ...(fallbackWords ? {words: fallbackWords} : {}),
      });
    }
    return {
      text,
      segments,
      model,
      backend: 'wasm',
      inferenceMs: decoded.inferenceMs,
      audioDurationMs: prepared.sourceDurationMs,
      threads: session.threads,
      dtype: 'q8',
      encoderDtype: 'q8',
      decoderDtype: 'q8',
      detectedLanguage: decoded.detectedLanguage,
    };
  }

  try {
    // 保留原窗时长作为 generation 参数，静音裁剪不改变完整窗的时间基准。
    const result = await transcribeAudioOnce(request, model, prepared.audio, false, boundedAudio.length / 16_000);
    const segments = result.segments.map(segment => ({
      ...segment,
      startMs: segment.startMs + prepared.offsetMs,
      endMs: segment.endMs + prepared.offsetMs,
    }));
    // 无 timestamp 的短句仍必须保留裁剪位置；否则调用方会把它铺满原窗静音。
    if (segments.length === 0 && result.text
      && prepared.audio.length !== boundedAudio.length) {
      segments.push({startMs: prepared.offsetMs, endMs: prepared.offsetMs + prepared.audio.length / 16, text: result.text});
    }
    return {...result, segments, audioDurationMs: prepared.sourceDurationMs};
  } catch (error) {
    if (!(error instanceof WebGpuFallbackError)) throw error;
    disableWebGpu(error);
    await disposeTranscriber();
    console.warn('[FluentRead] Worker GPU Whisper 请求失败，请求 fresh WASM Worker', error);
    throw error;
  }
}

async function disposeTranscriber(): Promise<void> {
  autoLanguageLock.reset();
  activeLanguageSessionKey = '';
  const current = transcriberPromise;
  const currentSenseVoice = senseVoicePromise;
  transcriberPromise = null;
  senseVoicePromise = null;
  transcriberModelId = '';
  transcriberBackend = undefined;
  transcriberGpuInfo = '';
  transcriberDtype = undefined;
  transcriberEncoderDtype = undefined;
  transcriberThreads = wasmRuntimeThreads ?? 1;
  try {
    const [transcriber, senseVoice] = await Promise.all([
      current ? current : null,
      currentSenseVoice ? currentSenseVoice : null,
    ]);
    await Promise.all([
      transcriber?.dispose?.(),
      senseVoice?.dispose(),
    ]);
  } catch (error) {
    console.warn('[FluentRead] Worker 释放本地视频模型失败', error);
  }
}

function enqueueWorkerTask(task: () => Promise<void>): void {
  // 主线程队列通常已经只发送一个请求，但 Worker 自身也必须提供同样的
  // 单消费者边界；否则 prepare/transcribe/dispose 的多个 async handler
  // 会并发触碰同一个 ONNX session，造成重复中间张量和不可预测的峰值内存。
  const next = workerTaskQueue.then(task, task);
  workerTaskQueue = next.catch(() => undefined);
}

const workerScope = self as typeof self & {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
};
function post(response: WorkerResponse): void { workerScope.postMessage(response); }

export function startVideoTranscriptionWorker(): void {
configureEnvironment();
workerScope.onmessage = (event) => {
  if (isVideoWorkerDisposal(event.data)) return;
  const requestId = readWorkerRequestId(event.data);
  if (requestId === undefined) return;
  let request: WorkerRequest;
  try { request = parseVideoWorkerRequest(event.data); }
  catch { post({requestId, success: false, error: '视频 Worker请求消息格式无效'}); return; }
  enqueueWorkerTask(async () => {
    try {
      if (request.singleThreadWasm) {
        forceSingleThreadInference();
      }
      if (request.device === 'wasm') {
        const hadGpuSession = transcriberBackend === 'webgpu';
        disableWebGpu('调用方锁定本 Worker 使用 WASM');
        if (hadGpuSession) await disposeTranscriber();
      }
      if (request.type === 'prepare') {
        const effectiveModel = await resolveEffectiveWorkerModel(request);
        if (effectiveModel === 'sensevoice-small') await getLocalSenseVoiceSession();
        else await getLocalTranscriber(effectiveModel);
        // 与转写相同的单消费者归属：成功初始化设置诊断值，后续 dispose 必须排队。
        post({
          requestId: request.requestId,
          success: true,
          model: effectiveModel,
          backend: transcriberBackend,
          gpuInfo: transcriberGpuInfo || undefined,
          threads: transcriberBackend === 'wasm' ? transcriberThreads : undefined,
          dtype: transcriberDtype,
          encoderDtype: transcriberEncoderDtype,
          decoderDtype: transcriberDtype,
        });
        return;
      }
      const result = await transcribeAudio(request);
      post({ requestId: request.requestId, success: true, ...result });
    } catch (error) {
      const response: WorkerResponse = {
        requestId: request.requestId,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
      if (!isOnnxJspiUnsupportedError(error) && (error instanceof WebGpuFallbackError || error instanceof WasmThreadFallbackError)) {
        response.retryWithCpu = true;
        if (error instanceof WasmThreadFallbackError) response.singleThreadWasm = true;
      }
      post(response);
    }
  });
};

self.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (isVideoWorkerDisposal(event.data)) enqueueWorkerTask(disposeTranscriber);
});

}
