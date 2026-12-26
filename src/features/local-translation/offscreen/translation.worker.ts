/**
 * @file src/features/local-translation/offscreen/translation.worker.ts
 *
 * 文件职责：在隔离 Worker 中运行轻量 OPUS 翻译和混元翻译。
 * 主要内容：只读取已校验的离线模型；混元按 Worker 生命周期记忆硬件 WebGPU 探测、跳过软件适配器并启用提示词前缀 KV 缓存、流式重复早停、WebGPU 路径跳过人工休眠与批处理调优，按模型 ID 跟踪会话切换；OPUS 保持 CPU 内存池优化并按设备内存做双语 LRU(2) 缓存与长度分组批处理；按输入规模计算动态输出 token 上限、复用同请求内重复分块、支持带外协作取消、仅在多分块/多批间让出事件循环，复用有界线程与计算间歇，失败重建单线程 Worker，分句推理和重复保护约束资源与输出。
 * 模块边界：入站先经 feature 公共协议校验，不下载模型、不读取页面配置；空闲释放、请求取消宽限和最终超时由外层 Worker 生命周期控制。
 */
import {forceSingleThreadInference, localCooperativePacerOptions, localHighThroughputWasmThreads, localWasmThreads, paceLocalInference, paceLocalInitialization} from '@/src/shared/onnx/resources';
import {env, InterruptableStoppingCriteria, pipeline} from '@huggingface/transformers';
import {Wllama} from '@wllama/wllama/esm/index.js';
import {
    getLocalTranslationModel, resolveOpusTranslationRepository,
    LOCAL_TRANSLATION_DTYPE, LOCAL_TRANSLATION_MODEL_REMOTE_HOST,
} from '@/src/core/config/localTranslation';
import {assertLocalTranslationOutput, hunyuanTranslationPrompt, splitLocalTranslationText} from '@/src/core/translation/localInference';
import {getTranslationArtifacts, matchTranslationArtifact, translationArtifactBlob} from './artifactStore';
import {supportsHunyuanTranslation, supportsOpusTranslation} from '@/src/platform/browser/localTranslationSupport';
import {configureOnnxWasmBackend, resolveOnnxWasmAssetPaths, withCompressedWasmBinary} from '@/src/shared/onnx/wasmBinary';
import {probeWebGpu} from '@/src/shared/onnx/webgpu';
import {readWorkerRequestId} from '@/src/core/messaging/validation';
import {parseLocalTranslationWorkerRequest, type LocalTranslationWorkerRequest as WorkerRequest, type LocalTranslationWorkerResponse as WorkerResponse} from '../workerProtocol';

type Translator = ((text: string | string[], options?: Record<string, unknown>) => Promise<unknown>) & {dispose?: () => Promise<void>};
const MAX_INFERENCE_MS = 90_000;
const OPUS_LENGTH_BATCH_MAX = 6;
const STREAM_REPETITION_WINDOW = 352;
const translators = new Map<string, Translator>();
let hunyuan: Wllama | undefined;
let hunyuanModel = '';
let hunyuanGpu = false;
let webGpuAvailablePromise: Promise<boolean> | undefined;
let backend: WorkerResponse['backend'];
let taskQueue = Promise.resolve();
const pendingRequestIds = new Set<number>();
const cancelledRequestIds = new Set<number>();
const activeCancels = new Map<number, () => void>();

function extensionUrl(path: string): string { return new URL(path, self.location.href).toString(); }

/** COI+SAB 且 8GB+ 多核设备上为 OPUS 推理放宽线程上限（最高 6 线程），否则沿用 localWasmThreads()。 */
export function resolveTranslationWasmThreads(): number {
    const base = localWasmThreads();
    if (base <= 1 || globalThis.crossOriginIsolated !== true || typeof SharedArrayBuffer === 'undefined') {
        return base;
    }
    const nav = globalThis.navigator as {hardwareConcurrency?: number; deviceMemory?: number} | undefined;
    const cores = typeof nav?.hardwareConcurrency === 'number' && Number.isFinite(nav.hardwareConcurrency)
        ? Math.floor(nav.hardwareConcurrency)
        : 1;
    const memory = typeof nav?.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory)
        ? nav.deviceMemory
        : 8;
    if (memory < 8 || cores < 4) return base;
    return Math.min(6, Math.max(base, Math.floor(cores * 0.5)));
}

/** 将非空分块按字符长度升序分组（每组 4–8 块），减少 OPUS 批量推理填充开销并保留原索引。 */
export function groupOpusChunksByLength(
    chunks: readonly string[],
    maxBatchSize: number = OPUS_LENGTH_BATCH_MAX,
): Array<{indices: number[]; texts: string[]}> {
    const nonEmpty: Array<{index: number; text: string}> = [];
    for (let index = 0; index < chunks.length; index += 1) {
        const trimmed = chunks[index]!.trim();
        if (trimmed) nonEmpty.push({index, text: trimmed});
    }
    if (nonEmpty.length === 0) return [];
    const sorted = [...nonEmpty].sort((left, right) => left.text.length - right.text.length || left.index - right.index);
    const size = Math.max(1, Math.min(8, Math.floor(maxBatchSize)));
    const groups: Array<{indices: number[]; texts: string[]}> = [];
    for (let offset = 0; offset < sorted.length; offset += size) {
        const slice = sorted.slice(offset, offset + size);
        groups.push({
            indices: slice.map(item => item.index),
            texts: slice.map(item => item.text),
        });
    }
    return groups;
}

function maxOpusTranslators(): number {
    const memory = (globalThis.navigator as {deviceMemory?: unknown} | undefined)?.deviceMemory;
    return typeof memory === 'number' && memory >= 8 ? 2 : 1;
}

/** 按源文本脚本密度计算带充裕余量的输出 token 上限，防止短文本陷入失控生成。 */
export function computeLocalTranslationMaxTokens(text: string, engine: 'hunyuan' | 'opus'): number {
    let estimate = 0;
    for (let index = 0; index < text.length; index++) {
        estimate += text.charCodeAt(index) > 0x7f ? 4 : 1.25;
    }
    const margin = engine === 'hunyuan' ? 64 : 48;
    const min = engine === 'hunyuan' ? 96 : 64;
    const max = engine === 'hunyuan' ? 768 : 512;
    return Math.min(max, Math.max(min, Math.ceil(estimate) + margin));
}

function hasStreamRepetition(streamed: string, pieceLength: number, source: string): boolean {
    const windowSize = STREAM_REPETITION_WINDOW + pieceLength;
    const tail = streamed.length > windowSize ? streamed.slice(-windowSize) : streamed;
    const repeated = /(.{1,32}?)\1{9,}/gu;
    for (const match of tail.matchAll(repeated)) {
        if (match[0].trim().length >= 16 && !source.includes(match[0])) return true;
    }
    return false;
}

function detectWebGpuAvailable(): Promise<boolean> {
    if (!webGpuAvailablePromise) {
        webGpuAvailablePromise = probeWebGpu().then((result) => result.available);
    }
    return webGpuAvailablePromise;
}

function configureEnvironment(): void {
    let legacyCachePromise: Promise<Cache> | undefined;
    const openLegacyCache = (): Promise<Cache> => {
        if (!legacyCachePromise) {
            legacyCachePromise = caches.open('transformers-cache').catch((error) => {
                legacyCachePromise = undefined;
                throw error;
            });
        }
        return legacyCachePromise;
    };
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.localModelPath = extensionUrl('local-models/');
    // The bundled Transformers v4 WASM cache imports a blob: MJS, blocked by MV3 CSP.
    Object.assign(env, {useBrowserCache: false, useWasmCache: false});
    env.useFSCache = false;
    env.useCustomCache = true;
    env.customCache = {
        match: async (request: string | Request) => {
            const key = typeof request === 'string' ? request : (request as Request).url;
            // Avoid even a local missing-file probe for optional tokenizer metadata.
            if (key.startsWith(env.localModelPath)) return undefined;
            return await matchTranslationArtifact(key)
                || await (await openLegacyCache()).match(key);
        },
        put: async () => { throw new Error('LOCAL_TRANSLATION_NOT_DOWNLOADED'); },
    };
    env.remoteHost = LOCAL_TRANSLATION_MODEL_REMOTE_HOST;
    if (env.backends.onnx.wasm) {
        env.backends.onnx.wasm.numThreads = resolveTranslationWasmThreads();
        configureOnnxWasmBackend(env.backends.onnx.wasm, resolveOnnxWasmAssetPaths(extensionUrl));
    }
}

async function disposeAll(entries: Array<() => Promise<void> | undefined>): Promise<void> {
    let firstError: unknown;
    let hasError = false;
    for (const close of entries) {
        try {
            await close();
        } catch (error) {
            if (!hasError) {
                hasError = true;
                firstError = error;
            }
        }
    }
    if (hasError) throw firstError;
}

async function dispose(): Promise<void> {
    backend = undefined;
    const previousTranslators = [...translators.values()];
    translators.clear();
    const previousHunyuan = hunyuan;
    hunyuan = undefined;
    hunyuanModel = '';
    hunyuanGpu = false;
    // 释放失败也不能让损坏会话继续占用缓存；下一条队列请求应能够创建新实例。
    await disposeAll([
        ...previousTranslators.map((item) => () => item.dispose?.()),
        () => previousHunyuan?.exit(),
    ]);
}

async function getTranslator(request: Extract<WorkerRequest, {type: 'translate'}>, checkAborted: () => void): Promise<Translator> {
    if (!supportsOpusTranslation()) throw new Error('LOCAL_TRANSLATION_BROWSER_UNSUPPORTED');
    checkAborted();
    const item = getLocalTranslationModel(request.model);
    const repository = item.engine === 'opus'
        ? resolveOpusTranslationRepository(request.model, request.sourceLanguage!, request.targetLanguage!) : request.model;
    const cached = translators.get(repository);
    if (cached) {
        translators.delete(repository);
        translators.set(repository, cached);
        backend = 'wasm';
        return cached;
    }
    if (hunyuan) {
        const previousHunyuan = hunyuan;
        hunyuan = undefined;
        hunyuanModel = '';
        hunyuanGpu = false;
        backend = undefined;
        await previousHunyuan.exit();
    }
    checkAborted();
    const capacity = maxOpusTranslators();
    while (translators.size >= capacity) {
        const oldestKey = translators.keys().next().value!;
        const oldest = translators.get(oldestKey)!;
        translators.delete(oldestKey);
        await oldest.dispose?.();
    }
    checkAborted();
    const revision = getTranslationArtifacts(request.model).find((file) => file.repo === repository)?.revision || 'main';
    // v4 probes config and tokenizer metadata before forwarding pipeline's revision.
    // Pipeline creation is serialized; pin these probes to the same files as the weights.
    env.remotePathTemplate = `{model}/resolve/${revision}/`;
    const create = () => pipeline('translation', repository, {
        device: 'wasm', dtype: LOCAL_TRANSLATION_DTYPE, revision, local_files_only: true,
        // OPUS q8 的合并权重不兼容此 ORT 版本的 QDQ 转置优化；只排除此优化器，保留其余完整图优化。
        session_options: {
            graphOptimizationLevel: 'all',
            extra: {optimization: {disable_specified_optimizers: 'QDQSelectorActionTransformer'}},
            enableCpuMemArena: true, enableMemPattern: false, executionMode: 'sequential',
        },
    }) as unknown as Promise<Translator>;
    const wasm = env.backends.onnx.wasm;
    const wasmUrl = resolveOnnxWasmAssetPaths(extensionUrl).wasm;
    const instance = await paceLocalInitialization(() => wasm && wasmUrl.split(/[?#]/, 1)[0]!.endsWith('.gz')
        ? withCompressedWasmBinary(wasm, wasmUrl, create)
        : create(), localCooperativePacerOptions(false));
    translators.set(repository, instance);
    backend = 'wasm';
    checkAborted();
    return instance;
}

/**
 * 计算混元 Wllama 推理线程数：调用 `localHighThroughputWasmThreads()` 计算设备上限，
 * 但当前打包的静态 `wllama.worker.js`（`scripts/testing/wllama-extension-build.ts`）无 pthread 引导且会在 `nbThread > 1` 时抛错，
 * 因此在启用多线程 WASM 资源前安全收敛为 1。
 */
export function resolveWllamaThreadCount(pthreadBootstrapAvailable = false): number {
    const recommended = localHighThroughputWasmThreads();
    return pthreadBootstrapAvailable ? recommended : 1;
}

async function getHunyuan(model: string, checkAborted: () => void): Promise<Wllama> {
    if (!supportsHunyuanTranslation()) throw new Error('LOCAL_TRANSLATION_BROWSER_UNSUPPORTED');
    checkAborted();
    if (hunyuan && hunyuanModel === model) return hunyuan;
    await dispose();
    checkAborted();
    const file = getTranslationArtifacts(model)[0];
    if (!file) throw new Error('LOCAL_TRANSLATION_INVALID_MODEL');
    const blob = await translationArtifactBlob(file);
    checkAborted();
    const makeEngine = () => {
        const engine = new Wllama({default: extensionUrl('fluent-read-ai/wllama.wasm')}, {
            suppressNativeLog: true,
            logger: {debug() {}, log() {}, warn() {}, error() {}},
        });
        engine.setCompat(null);
        return engine;
    };
    const supportsGpu = 'Suspending' in WebAssembly && await detectWebGpuAvailable();
    checkAborted();
    let engine = makeEngine();
    const load = (gpu: boolean) => paceLocalInitialization(() => engine.loadModel([blob], {
        n_ctx: 2048, n_batch: 512, n_ubatch: 256, n_threads: resolveWllamaThreadCount(false), n_parallel: 1,
        n_gpu_layers: gpu ? 99 : 0, warmup: false, jinja: true,
        cache_idle_slots: false, ctx_shift: false,
    }), localCooperativePacerOptions(gpu));
    try {
        await load(supportsGpu);
        // 能力探测和请求 GPU 层数不证明实际卸载；无执行证据时保持未知。
        hunyuanGpu = supportsGpu;
        backend = supportsGpu ? undefined : 'wasm';
    } catch (error) {
        await engine.exit().catch(() => undefined);
        checkAborted();
        if (!supportsGpu) throw error;
        engine = makeEngine();
        try { await load(false); } catch (fallbackError) { await engine.exit().catch(() => undefined); throw fallbackError; }
        hunyuanGpu = false;
        backend = 'wasm';
    }
    hunyuan = engine;
    hunyuanModel = model;
    checkAborted();
    return engine;
}

async function translate(request: Extract<WorkerRequest, {type: 'translate'}>): Promise<{result: string; loadMs?: number}> {
    if (!request.text?.trim() || !request.sourceLanguage || !request.targetLanguage) throw new Error('LOCAL_TRANSLATION_INVALID_REQUEST');
    const isHunyuan = getLocalTranslationModel(request.model).engine === 'hunyuan';
    const abort = new AbortController();
    const stop = new InterruptableStoppingCriteria();
    let cancelled = false;
    let timedOut = false;
    activeCancels.set(request.requestId, () => {
        cancelled = true;
        abort.abort();
        stop.interrupt();
    });
    const timer = self.setTimeout(() => {
        timedOut = true;
        abort.abort();
        stop.interrupt();
    }, MAX_INFERENCE_MS);
    try {
        const previous = hunyuan;
        const started = performance.now();
        const checkAborted = () => {
            if (cancelled) throw new Error('LOCAL_TRANSLATION_CANCELLED');
            if (timedOut) throw new Error('LOCAL_TRANSLATION_TIMEOUT');
        };
        const engine = isHunyuan ? await getHunyuan(request.model, checkAborted) : await getTranslator(request, checkAborted);
        const loadMs = previous === engine ? 0 : performance.now() - started;
        checkAborted();
        const chunks = splitLocalTranslationText(request.text);
        const results: string[] = chunks.slice();
        if (isHunyuan) {
            const chunkCache = new Map<string, string>();
            for (let index = 0; index < chunks.length; index += 1) {
                const chunk = chunks[index]!;
                if (!chunk.trim()) continue;
                if (cancelled) throw new Error('LOCAL_TRANSLATION_CANCELLED');
                if (timedOut) throw new Error('LOCAL_TRANSLATION_TIMEOUT');
                const trimmed = chunk.trim();
                const cached = chunkCache.get(trimmed);
                if (cached !== undefined) {
                    results[index] = chunk.match(/^\s*/u)![0] + cached + chunk.match(/\s*$/u)![0];
                    continue;
                }
                const chunkAbort = new AbortController();
                const forwardAbort = () => chunkAbort.abort();
                abort.signal.addEventListener('abort', forwardAbort, {once: true});
                let streamed = '';
                let finishReason: string | null | undefined;
                let repetitionAborted = false;
                try {
                    await paceLocalInference(() => (engine as Wllama).createChatCompletion({
                        messages: [{role: 'user', content: hunyuanTranslationPrompt(trimmed, request.sourceLanguage, request.targetLanguage)}],
                        max_tokens: computeLocalTranslationMaxTokens(trimmed, 'hunyuan'),
                        temperature: 0.7, top_p: 0.6, top_k: 20,
                        penalty_repeat: 1.05, seed: 42, cache_prompt: true,
                        stream: true,
                        abortSignal: chunkAbort.signal,
                        onData: (deltaChunk) => {
                            const choice = deltaChunk.choices[0];
                            if (choice?.finish_reason) finishReason = choice.finish_reason;
                            const piece = choice?.delta?.content;
                            if (!piece) return;
                            streamed += piece;
                            if (streamed.length >= 16 && hasStreamRepetition(streamed, piece.length, chunk)) {
                                repetitionAborted = true;
                                chunkAbort.abort();
                            }
                        },
                    }), localCooperativePacerOptions(hunyuanGpu));
                } catch (error) {
                    if (repetitionAborted) throw new Error('LOCAL_TRANSLATION_REPETITION');
                    if (cancelled) throw new Error('LOCAL_TRANSLATION_CANCELLED');
                    if (timedOut) throw new Error('LOCAL_TRANSLATION_TIMEOUT');
                    throw error;
                } finally {
                    abort.signal.removeEventListener('abort', forwardAbort);
                }
                if (repetitionAborted) throw new Error('LOCAL_TRANSLATION_REPETITION');
                if (cancelled) throw new Error('LOCAL_TRANSLATION_CANCELLED');
                if (timedOut) throw new Error('LOCAL_TRANSLATION_TIMEOUT');
                if (finishReason === 'length') throw new Error('LOCAL_TRANSLATION_OUTPUT_LIMIT');
                assertLocalTranslationOutput(streamed, chunk);
                const cleaned = streamed.trim();
                chunkCache.set(trimmed, cleaned);
                results[index] = chunk.match(/^\s*/u)![0] + cleaned + chunk.match(/\s*$/u)![0];
                if (index < chunks.length - 1) {
                    await new Promise((resolve) => self.setTimeout(resolve, 0));
                }
            }
        } else {
            const uniqueIndicesByText = new Map<string, number[]>();
            const uniqueFirstChunks: string[] = [];
            const uniqueRepresentativeIndices: number[] = [];
            for (let index = 0; index < chunks.length; index += 1) {
                const trimmed = chunks[index]!.trim();
                if (!trimmed) continue;
                const existing = uniqueIndicesByText.get(trimmed);
                if (existing) {
                    existing.push(index);
                } else {
                    uniqueIndicesByText.set(trimmed, [index]);
                    uniqueFirstChunks.push(chunks[index]!);
                    uniqueRepresentativeIndices.push(index);
                }
            }
            const applyOpusTranslation = (uniquePos: number, translated: string) => {
                if (cancelled) throw new Error('LOCAL_TRANSLATION_CANCELLED');
                if (timedOut || stop.interrupted) throw new Error('LOCAL_TRANSLATION_TIMEOUT');
                const representativeChunk = chunks[uniqueRepresentativeIndices[uniquePos]!]!;
                assertLocalTranslationOutput(translated, representativeChunk);
                const cleaned = translated.trim();
                for (const targetIndex of uniqueIndicesByText.get(representativeChunk.trim())!) {
                    const targetChunk = chunks[targetIndex]!;
                    results[targetIndex] = targetChunk.match(/^\s*/u)![0] + cleaned + targetChunk.match(/\s*$/u)![0];
                }
            };
            const baseOpusOptions = {
                src_lang: request.sourceLanguage, tgt_lang: request.targetLanguage,
                do_sample: false, num_beams: 1,
                no_repeat_ngram_size: 4, repetition_penalty: 1.1, stopping_criteria: stop,
            };
            const opusPaceOptions = localCooperativePacerOptions(false);
            const groups = groupOpusChunksByLength(uniqueFirstChunks);
            for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
                if (cancelled) throw new Error('LOCAL_TRANSLATION_CANCELLED');
                if (timedOut) throw new Error('LOCAL_TRANSLATION_TIMEOUT');
                const group = groups[groupIndex]!;
                if (group.texts.length === 1) {
                    const singleText = group.texts[0]!;
                    const output = await paceLocalInference(() => (engine as Translator)(singleText, {
                        ...baseOpusOptions,
                        max_new_tokens: computeLocalTranslationMaxTokens(singleText, 'opus'),
                    }), opusPaceOptions);
                    const first = Array.isArray(output) ? output[0] : output;
                    applyOpusTranslation(group.indices[0]!, (first as {translation_text?: string})?.translation_text || '');
                } else {
                    const batchMaxTokens = Math.max(...group.texts.map(text => computeLocalTranslationMaxTokens(text, 'opus')));
                    const batchOutput = await paceLocalInference(() => (engine as Translator)(group.texts, {
                        ...baseOpusOptions,
                        max_new_tokens: batchMaxTokens,
                    }), opusPaceOptions);
                    if (cancelled) throw new Error('LOCAL_TRANSLATION_CANCELLED');
                    if (timedOut || stop.interrupted) throw new Error('LOCAL_TRANSLATION_TIMEOUT');
                    if (Array.isArray(batchOutput) && batchOutput.length === group.texts.length) {
                        for (let offset = 0; offset < group.indices.length; offset += 1) {
                            const item = batchOutput[offset] as {translation_text?: string} | undefined;
                            applyOpusTranslation(group.indices[offset]!, item?.translation_text || '');
                        }
                    } else {
                        for (let offset = 0; offset < group.indices.length; offset += 1) {
                            const singleText = group.texts[offset]!;
                            const single = await paceLocalInference(() => (engine as Translator)(singleText, {
                                ...baseOpusOptions,
                                max_new_tokens: computeLocalTranslationMaxTokens(singleText, 'opus'),
                            }), opusPaceOptions);
                            const first = Array.isArray(single) ? single[0] : single;
                            applyOpusTranslation(group.indices[offset]!, (first as {translation_text?: string})?.translation_text || '');
                        }
                    }
                }
                if (groupIndex < groups.length - 1) {
                    await new Promise((resolve) => self.setTimeout(resolve, 0));
                }
            }
        }
        return {result: results.join(''), ...(isHunyuan ? {loadMs} : {})};
    } finally {
        self.clearTimeout(timer);
        activeCancels.delete(request.requestId);
    }
}

const NON_RETRYABLE_SINGLE_THREAD_ERRORS = new Set([
    'LOCAL_TRANSLATION_NOT_DOWNLOADED',
    'LOCAL_TRANSLATION_INTEGRITY',
    'LOCAL_TRANSLATION_INVALID_REQUEST',
    'LOCAL_TRANSLATION_TIMEOUT',
    'LOCAL_TRANSLATION_CANCELLED',
    'LOCAL_TRANSLATION_OUTPUT_LIMIT',
    'LOCAL_TRANSLATION_BROWSER_UNSUPPORTED',
    'LOCAL_TRANSLATION_EMPTY',
    'LOCAL_TRANSLATION_REPETITION',
    'LOCAL_TRANSLATION_OUTPUT_EMPTY',
    'LOCAL_TRANSLATION_OUTPUT_CORRUPTED',
]);

function shouldOfferSingleThreadRetry(request: WorkerRequest, errorMessage: string): boolean {
    if (request.type !== 'translate' || localWasmThreads() <= 1) return false;
    if (getLocalTranslationModel(request.model).engine !== 'opus') return false;
    return !NON_RETRYABLE_SINGLE_THREAD_ERRORS.has(errorMessage);
}

export function startLocalTranslationWorker(): void {
    configureEnvironment();
    const post = (response: WorkerResponse) => self.postMessage(response);
    self.addEventListener('message', (event: MessageEvent<unknown>) => {
        const requestId = readWorkerRequestId(event.data);
        if (requestId === undefined) return;
        let request: WorkerRequest;
        try { request = parseLocalTranslationWorkerRequest(event.data); }
        catch (error) { post({requestId, success: false, error: error instanceof Error ? error.message : 'LOCAL_TRANSLATION_INVALID_REQUEST'}); return; }
        if (request.type === 'cancel') {
            const activeCancel = activeCancels.get(request.requestId);
            if (activeCancel) activeCancel();
            else if (pendingRequestIds.has(request.requestId)) cancelledRequestIds.add(request.requestId);
            return;
        }
        if (request.type === 'translate') pendingRequestIds.add(request.requestId);
        const run = async () => {
            try {
                if (request.type === 'translate' && cancelledRequestIds.delete(request.requestId)) {
                    post({requestId: request.requestId, success: false, error: 'LOCAL_TRANSLATION_CANCELLED'});
                    return;
                }
                if (request.singleThread) {forceSingleThreadInference(); configureEnvironment();}
                if (request.type === 'dispose') { await dispose(); post({requestId: request.requestId, success: true}); return; }
                const started = performance.now();
                const result = await translate(request);
                post({requestId: request.requestId, success: true, ...result, ...(backend === undefined ? {} : {backend}), elapsedMs: performance.now() - started});
            } catch (error) {
                const message = error instanceof Error ? error.message : 'LOCAL_TRANSLATION_FAILED';
                post({
                    requestId: request.requestId,
                    success: false,
                    error: message,
                    ...(shouldOfferSingleThreadRetry(request, message) ? {retrySingleThread: true} : {}),
                });
            } finally {
                pendingRequestIds.delete(request.requestId);
                cancelledRequestIds.delete(request.requestId);
                activeCancels.delete(request.requestId);
            }
        };
        taskQueue = taskQueue.then(run, run);
    });
}
