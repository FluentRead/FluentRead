/**
 * @file src/features/local-tts/offscreen/tts.ts
 * 文件职责：编排本地 Kokoro TTS 模型缓存、Worker 生命周期、下载状态和合成请求。
 * 主要内容：朗读不自动下载模型，串行复用一个 Worker，并按设备内存保留有界空闲会话；支持可选语速与 keepWarm 预热；GPU 生命周期失败按总预算重建一次 CPU Worker 并在会话内记住 GPU 不可用状态，资源重建与显式取消分别校验代次；释放时取消在途及排队任务，模型操作互斥，真实下载字节进度原样发布。
 * 模块边界：只负责扩展自有 Offscreen 运行时，Worker 回复先经共享协议校验；不决定在线/本地策略，也不直接操作网页 UI。
 */

import {readWorkerRequestId} from '@/src/core/messaging/validation';
import type {InferenceBackend} from '@/src/core/messaging/inference';
import {createLocalInferenceBudget, withLocalInferenceBudget} from '@/src/shared/onnx/resources';
import {localModelIdleMs, sharedLocalModelResidency} from '@/src/shared/onnx/modelResidency';
import {
    createWorkerAbortError,
    createWorkerLifecycleError,
    isWorkerLifecycleError,
    resolveExtensionAssetUrl,
    toWorkerError,
} from '@/src/shared/onnx/workerHelpers';
import {
    LOCAL_TTS_MODEL,
    LOCAL_TTS_MODEL_ID,
    LOCAL_TTS_MODEL_DTYPE,
    LOCAL_TTS_MODEL_REVISION,
    LOCAL_TTS_MODEL_STATE_KEY,
    localTtsVoiceForLanguage,
    supportsLocalTtsLanguage,
} from '@/src/core/config/localTts';
import {
    cacheLocalTtsModelFiles,
    cancelLocalTtsModelPrepare,
    isLocalTtsModelCached,
    removeLocalTtsModelFiles,
} from './modelCache';
import type {DownloadProgress} from '@/src/core/download/progress';
import {
    LocalTtsLanguageUnsupportedError,
    LocalTtsModelNotDownloadedError,
    type LocalTtsAudio,
    type LocalTtsStreamChunk,
    type LocalTtsStreamChunkPacket,
    type LocalTtsStreamResult,
    parseLocalTtsWorkerResponse,
    type LocalTtsWorkerRequest as WorkerRequest,
    type LocalTtsWorkerResponse as WorkerResponse,
} from '../protocol';

type LocalTtsWorkerBackend = InferenceBackend;

interface PendingWorkerRequest {
    resolve: (response: WorkerResponse) => void;
    reject: (error: unknown) => void;
    timeout: number;
    signal: AbortSignal;
    onAbort: () => void;
    onChunk?: (packet: LocalTtsStreamChunkPacket) => void;
    onWavChunk?: (response: WorkerResponse) => void;
}

interface DrainingCancel {
    readonly requestId: number;
    readonly timer: number;
    readonly promise: Promise<void>;
    readonly finish: () => void;
}

interface InFlightAudioSynthesis {
    readonly promise: Promise<LocalTtsAudio>;
    readonly controller: AbortController;
    waiters: number;
}

const SYNTHESIS_TIMEOUT_MS = 120_000;
const WARM_GPU_INFERENCE_TIMEOUT_MS = 20_000;
const CANCEL_DRAIN_GRACE_MS = 1_500;
const LOCAL_TTS_CACHE_MAX_ENTRIES = 24;
const LOCAL_TTS_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const LOCAL_TTS_STREAM_CACHE_MAX_ENTRIES = 16;
const LOCAL_TTS_STREAM_CACHE_MAX_BYTES = 8 * 1024 * 1024;

interface CachedStreamChunk {
    readonly pcm: Float32Array;
    readonly samplingRate: number;
    readonly cue: import('@/src/core/tts/speechProgress').SpeechCue;
    readonly phonemes?: string;
}

interface CachedStreamAudio {
    readonly voice: string;
    readonly backend?: LocalTtsWorkerBackend;
    readonly chunks: readonly CachedStreamChunk[];
    readonly bytes: number;
}

let worker: Worker | null = null;
let workerModelWarm = false;
let workerBackend: LocalTtsWorkerBackend | undefined;
let workerGeneration = 0;
let workerRequestId = 0;
let pendingRequests = new Map<number, PendingWorkerRequest>();
let drainingCancel: DrainingCancel | null = null;
let idleDisposeTimer: number | undefined;
const runInTtsQueue = createLocalInferenceBudget(1);
// Worker 重建允许 CPU 回退；显式释放才作废整批在途/排队的调用。
let cancellationGeneration = 0;
let synthesisLifetime = new AbortController();
let activeSyntheses = 0;
let preparingModels = 0;
let removingModel = false;
// 记录当前离屏会话内已证实的 GPU 不可用状态，避免空闲回收重建 Worker 后重复消耗 60 秒探测。
let sessionGpuUnavailable = false;
const audioCache = new Map<string, LocalTtsAudio>();
let audioCacheBytes = 0;
const streamAudioCache = new Map<string, CachedStreamAudio>();
let streamAudioCacheBytes = 0;
const inFlightAudio = new Map<string, InFlightAudioSynthesis>();

function normalizeLocalTtsSpeed(speed: number): number {
    return typeof speed === 'number' && Number.isFinite(speed)
        ? Math.round(Math.min(2, Math.max(0.5, speed)) * 100) / 100
        : 1;
}

function buildAudioCacheKey(voice: string, speed: number, text: string): string | null {
    const trimmed = text.trim();
    return trimmed ? `${voice}|${speed}|${trimmed}` : null;
}

function getCachedAudio(key: string): LocalTtsAudio | undefined {
    const cached = audioCache.get(key);
    if (!cached) return undefined;
    audioCache.delete(key);
    audioCache.set(key, cached);
    return {...cached};
}

function storeCachedAudio(key: string, audio: LocalTtsAudio): void {
    const bytes = audio.audio.byteLength;
    if (bytes <= 0 || bytes > LOCAL_TTS_CACHE_MAX_BYTES) return;
    while (audioCache.size > 0 && (audioCache.size >= LOCAL_TTS_CACHE_MAX_ENTRIES || audioCacheBytes + bytes > LOCAL_TTS_CACHE_MAX_BYTES)) {
        const oldestKey = audioCache.keys().next().value!;
        const oldest = audioCache.get(oldestKey)!;
        audioCacheBytes -= oldest.audio.byteLength;
        audioCache.delete(oldestKey);
    }
    audioCache.set(key, audio);
    audioCacheBytes += bytes;
}

function getCachedStreamAudio(key: string): CachedStreamAudio | undefined {
    const cached = streamAudioCache.get(key);
    if (!cached) return undefined;
    streamAudioCache.delete(key);
    streamAudioCache.set(key, cached);
    return cached;
}

function storeCachedStreamAudio(key: string, entry: CachedStreamAudio): void {
    while (streamAudioCache.size > 0 && (streamAudioCache.size >= LOCAL_TTS_STREAM_CACHE_MAX_ENTRIES || streamAudioCacheBytes + entry.bytes > LOCAL_TTS_STREAM_CACHE_MAX_BYTES)) {
        const oldestKey = streamAudioCache.keys().next().value!;
        const oldest = streamAudioCache.get(oldestKey)!;
        streamAudioCacheBytes -= oldest.bytes;
        streamAudioCache.delete(oldestKey);
    }
    streamAudioCache.set(key, entry);
    streamAudioCacheBytes += entry.bytes;
}

function clearAudioCache(): void {
    audioCache.clear();
    audioCacheBytes = 0;
    streamAudioCache.clear();
    streamAudioCacheBytes = 0;
    for (const entry of inFlightAudio.values()) entry.controller.abort();
    inFlightAudio.clear();
}

function clearDrainingCancel(): void {
    const current = drainingCancel;
    if (!current) return;
    drainingCancel = null;
    window.clearTimeout(current.timer);
    current.finish();
}

const createAbortError = () => createWorkerAbortError('本地 TTS 请求已取消');

/** 释放调用者的等待；不声称中断 Cache Storage 等底层操作。 */
function awaitCancellable<T>(promise: Promise<T>, signal: AbortSignal | undefined, lifetime: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (action: () => void) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            lifetime.removeEventListener('abort', onAbort);
            action();
        };
        const onAbort = () => finish(() => reject(createAbortError()));
        // 即使等待已取消，也必须消费底层任务的迟到失败。
        void promise.then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
        if (signal?.aborted || lifetime.aborted) {onAbort();return;}
        signal?.addEventListener('abort', onAbort, {once: true});
        lifetime.addEventListener('abort', onAbort, {once: true});
    });
}

function clearIdleDispose(): void {
    if (idleDisposeTimer !== undefined) {
        window.clearTimeout(idleDisposeTimer);
        idleDisposeTimer = undefined;
    }
}

function scheduleIdleDispose(): void {
    clearIdleDispose();
    idleDisposeTimer = window.setTimeout(() => {
        idleDisposeTimer = undefined;
        if (pendingRequests.size === 0 && activeSyntheses === 0) terminateWorker();
    }, localModelIdleMs());
}

function rejectPending(error: Error): void {
    for (const [requestId, pending] of pendingRequests) {
        window.clearTimeout(pending.timeout);
        pending.signal.removeEventListener('abort', pending.onAbort);
        pending.reject(error);
        pendingRequests.delete(requestId);
    }
}

function terminateWorker(error?: Error): void {
    workerGeneration++;
    workerModelWarm = false;
    workerBackend = undefined;
    clearIdleDispose();
    clearDrainingCancel();
    const current = worker;
    worker = null;
    sharedLocalModelResidency.markDisposed('local-tts');
    current?.terminate();
    if (error) rejectPending(error);
}

function getWorker(): Worker {
    if (worker) return worker;
    const workerUrl = resolveExtensionAssetUrl('localTtsWorker.js', window.location.href);
    const next = new Worker(workerUrl, {type: 'module'});
    next.onmessage = (event: MessageEvent<unknown>) => {
        if (worker !== next) return;
        const requestId = readWorkerRequestId(event.data);
        if (requestId === undefined) return;
        if (drainingCancel && drainingCancel.requestId === requestId) {
            clearDrainingCancel();
            if (pendingRequests.size === 0 && activeSyntheses === 0) scheduleIdleDispose();
            return;
        }
        const pending = pendingRequests.get(requestId);
        if (!pending) return;
        let response: WorkerResponse;
        try { response = parseLocalTtsWorkerResponse(event.data); }
        catch (error) {
            pendingRequests.delete(requestId);
            window.clearTimeout(pending.timeout);
            pending.signal.removeEventListener('abort', pending.onAbort);
            pending.reject(error);
            return;
        }
        if (response.success && response.kind === 'chunk') {
            if (!response.pcm || !response.samplingRate || !response.cue || response.chunkIndex === undefined) {
                pendingRequests.delete(requestId);
                window.clearTimeout(pending.timeout);
                pending.signal.removeEventListener('abort', pending.onAbort);
                pending.reject(new Error('本地 TTS 流式音频分片缺少必要字段'));
                return;
            }
            workerModelWarm = true;
            if (response.backend !== undefined) workerBackend = response.backend;
            pending.onChunk?.({
                requestId: response.requestId,
                generation: response.generation ?? 1,
                utteranceId: response.utteranceId ?? String(response.requestId),
                chunkIndex: response.chunkIndex,
                isFinalChunk: response.isFinalChunk === true,
                pcm: response.pcm,
                samplingRate: response.samplingRate,
                cue: response.cue,
                ...(response.phonemes ? {phonemes: response.phonemes} : {}),
                ...(response.backend ? {backend: response.backend} : {}),
            });
            return;
        }
        if (response.success && response.chunk === true) {
            workerModelWarm = true;
            if (response.backend !== undefined) workerBackend = response.backend;
            pending.onWavChunk?.(response);
            return;
        }
        pendingRequests.delete(requestId);
        window.clearTimeout(pending.timeout);
        pending.signal.removeEventListener('abort', pending.onAbort);
        if (response.success) {
            workerModelWarm = true;
            if (response.backend !== undefined) workerBackend = response.backend;
            pending.resolve(response);
        }
        else if (response.retryWithCpu === true) {
            sessionGpuUnavailable = true;
            const error = createWorkerLifecycleError(response.error || '本地 TTS GPU Worker 失败，准备使用 CPU 重试');
            // The current request was removed above, so terminateWorker cannot
            // lose its reject path; reject it explicitly after tearing down.
            terminateWorker(error);
            pending.reject(error);
        }
        else pending.reject(new Error(response.error || '本地 TTS Worker 失败'));
    };
    next.onerror = (event) => {
        if (worker !== next) return;
        terminateWorker(createWorkerLifecycleError(event.message || '本地 TTS Worker 已停止'));
    };
    worker = next;
    return next;
}

// 私有 Worker 请求只由 runSerial 调用，始终持有其内部联动取消信号。
function requestWorker(
    message: Omit<WorkerRequest, 'requestId'>,
    timeoutMs: number,
    signal: AbortSignal,
    onChunk?: (packet: LocalTtsStreamChunkPacket) => void,
    onWavChunk?: (response: WorkerResponse) => void,
): Promise<WorkerResponse> {
    clearIdleDispose();
    const generation = workerGeneration;
    const cancelGen = cancellationGeneration;
    return withLocalInferenceBudget(async () => {
        if (generation !== workerGeneration || cancelGen !== cancellationGeneration) throw createAbortError();
        if (drainingCancel) {
            await awaitCancellable(drainingCancel.promise, signal, synthesisLifetime.signal);
        }
        return requestWorkerNow(message, timeoutMs, signal, onChunk, onWavChunk);
    }, signal, 'interactive');
}

function requestWorkerNow(
    message: Omit<WorkerRequest, 'requestId'>,
    timeoutMs: number,
    signal: AbortSignal,
    onChunk?: (packet: LocalTtsStreamChunkPacket) => void,
    onWavChunk?: (response: WorkerResponse) => void,
): Promise<WorkerResponse> {
    if (signal.aborted) return Promise.reject(createAbortError());
    clearIdleDispose();
    const currentWorker = getWorker();
    const releaseResidency = sharedLocalModelResidency.acquire('local-tts', () => terminateWorker());
    const requestId = ++workerRequestId;
    return new Promise<WorkerResponse>((resolve, reject) => {
        let posted = false;
        const timeout = window.setTimeout(() => {
            terminateWorker(createWorkerLifecycleError(`本地 TTS Worker 超过 ${timeoutMs / 1000} 秒，已终止以保护浏览器性能`));
        }, timeoutMs);
        const beginCooperativeCancel = () => {
            window.clearTimeout(timeout);
            signal.removeEventListener('abort', onAbort);
            pendingRequests.delete(requestId);
            let finish!: () => void;
            const promise = new Promise<void>((done) => { finish = done; });
            const timer = window.setTimeout(() => {
                terminateWorker(createWorkerLifecycleError('本地 TTS Worker 取消排空超时，已终止以保护浏览器性能'));
            }, CANCEL_DRAIN_GRACE_MS);
            drainingCancel = {requestId, timer, promise, finish};
            try {
                currentWorker.postMessage({requestId, type: 'cancel'});
            } catch {
                terminateWorker();
            }
            reject(createAbortError());
        };
        const onAbort = () => {
            if (posted && workerModelWarm && (message.type === 'synthesize' || message.type === 'synthesize-stream')) {
                beginCooperativeCancel();
            } else {
                terminateWorker(createAbortError());
            }
        };
        pendingRequests.set(requestId, {
            resolve,
            reject,
            timeout,
            signal,
            onAbort,
            ...(onChunk ? {onChunk} : {}),
            ...(onWavChunk ? {onWavChunk} : {}),
        });
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener('abort', onAbort, {once: true});
        try {
            currentWorker.postMessage({requestId, ...message});
            posted = true;
        } catch (error) {
            window.clearTimeout(timeout);
            signal.removeEventListener('abort', onAbort);
            pendingRequests.delete(requestId);
            const workerError = toWorkerError(error, '无法启动本地 TTS Worker');
            terminateWorker(workerError);
            reject(workerError);
        }
    }).finally(releaseResidency);
}

async function requestWorkerWithCpuFallback(
    message: Omit<WorkerRequest, 'requestId'>,
    timeoutMs: number,
    signal: AbortSignal,
    onChunk?: (packet: LocalTtsStreamChunkPacket) => void,
    canRetryWithCpu: () => boolean = () => true,
    onWavChunk?: (response: WorkerResponse) => void,
): Promise<WorkerResponse> {
    const effectiveMessage = sessionGpuUnavailable && message.device === undefined
        ? {...message, device: 'wasm' as const}
        : message;
    const deadlineAt = Date.now() + timeoutMs;
    const generation = cancellationGeneration;
    const warmGpuInference = workerModelWarm
        && workerBackend === 'webgpu'
        && message.type === 'synthesize'
        && effectiveMessage.device !== 'wasm';
    const firstAttemptTimeout = effectiveMessage.device === 'wasm'
        ? timeoutMs
        : warmGpuInference
            ? Math.min(WARM_GPU_INFERENCE_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs / 2)))
            : Math.max(1, Math.floor(timeoutMs / 2));
    let wavChunkEmitted = false;
    const trackWavChunk = onWavChunk
        ? (chunk: WorkerResponse) => {
            wavChunkEmitted = true;
            onWavChunk(chunk);
        }
        : undefined;
    try {
        return await requestWorker(effectiveMessage, firstAttemptTimeout, signal, onChunk, trackWavChunk);
    } catch (error) {
        if (signal.aborted || generation !== cancellationGeneration) throw createAbortError();
        const remainingMs = deadlineAt - Date.now();
        if (wavChunkEmitted || !isWorkerLifecycleError(error) || effectiveMessage.device === 'wasm' || remainingMs <= 0 || !canRetryWithCpu()) throw error;
        const result = await requestWorker({...effectiveMessage, device: 'wasm'}, remainingMs, signal, onChunk, trackWavChunk);
        sessionGpuUnavailable = true;
        return result;
    }
}

function runSerial<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal | undefined, lifetime: AbortSignal): Promise<T> {
    const linked = new AbortController();
    const onAbort = () => linked.abort();
    // 上游已在同一同步调用栈中验证两种取消状态。
    signal?.addEventListener('abort', onAbort, {once: true});
    lifetime.addEventListener('abort', onAbort, {once: true});
    // 排队取消会从共享的 FIFO 中移除，已启动的任务也把取消传给推理预算和 Worker。
    return runInTtsQueue(() => operation(linked.signal), linked.signal).finally(() => {
        signal?.removeEventListener('abort', onAbort);
        lifetime.removeEventListener('abort', onAbort);
    });
}

export async function prepareLocalTtsModel(
    keepWarm = false,
    onProgress?: (progress: DownloadProgress) => void,
    signal?: AbortSignal,
    options?: {
        readonly preference?: import('@/src/platform/http/modelDownloads').ModelSourcePreference;
        readonly customMirrorUrl?: string;
    },
): Promise<{
    model: typeof LOCAL_TTS_MODEL_ID;
    dtype: typeof LOCAL_TTS_MODEL_DTYPE;
    revision: typeof LOCAL_TTS_MODEL_REVISION;
    warm: boolean;
    backend?: LocalTtsWorkerBackend;
}> {
    if (removingModel) throw new Error('正在清除本地 TTS 模型，请稍后重试');
    const generation = cancellationGeneration;
    const lifetime = synthesisLifetime.signal;
    preparingModels += 1;
    try {
        const cacheOptions = {
            ...(signal ? {signal} : {}),
            ...(options?.preference ? {preference: options.preference} : {}),
            ...(options?.customMirrorUrl ? {customMirrorUrl: options.customMirrorUrl} : {}),
        };
        await (Object.keys(cacheOptions).length > 0 ? cacheLocalTtsModelFiles(onProgress, cacheOptions) : cacheLocalTtsModelFiles(onProgress));
        if (!(await isLocalTtsModelCached())) throw new Error('本地 TTS 模型缓存不完整');
        if (!keepWarm) {
            return {
                model: LOCAL_TTS_MODEL_ID,
                dtype: LOCAL_TTS_MODEL_DTYPE,
                revision: LOCAL_TTS_MODEL_REVISION,
                // 设置页的下载动作只确认文件完整性；首次真正朗读时再加载推理 Worker。
                warm: false,
            };
        }
        if (signal?.aborted || generation !== cancellationGeneration) throw createAbortError();
        clearIdleDispose();
        activeSyntheses += 1;
        try {
            const response = await runSerial(
                linkedSignal => requestWorkerWithCpuFallback({type: 'prepare'}, SYNTHESIS_TIMEOUT_MS, linkedSignal),
                signal,
                lifetime,
            );
            return {
                model: LOCAL_TTS_MODEL_ID,
                dtype: LOCAL_TTS_MODEL_DTYPE,
                revision: LOCAL_TTS_MODEL_REVISION,
                warm: true,
                backend: response.backend,
            };
        } finally {
            activeSyntheses -= 1;
            if (worker && pendingRequests.size === 0 && activeSyntheses === 0 && !drainingCancel) scheduleIdleDispose();
        }
    } finally {
        preparingModels -= 1;
    }
}

export async function getLocalTtsModelStatus(): Promise<{
    models: Array<{
        model: typeof LOCAL_TTS_MODEL_ID;
        downloaded: boolean;
        downloadSizeMb: number;
        dtype: typeof LOCAL_TTS_MODEL_DTYPE;
        revision: typeof LOCAL_TTS_MODEL_REVISION;
    }>;
}> {
    return {
        models: [{
            model: LOCAL_TTS_MODEL_ID,
            downloaded: await isLocalTtsModelCached(),
            downloadSizeMb: LOCAL_TTS_MODEL.downloadSizeMb,
            dtype: LOCAL_TTS_MODEL_DTYPE,
            revision: LOCAL_TTS_MODEL_REVISION,
        }],
    };
}

async function executeSynthesis(
    text: string,
    voice: string,
    normalizedSpeed: number,
    signal: AbortSignal | undefined,
    generation: number,
    lifetime: AbortSignal,
    cacheKey: string | null,
): Promise<LocalTtsAudio> {
    // 文件校验和共享预算等待也属于本次请求，先撤销上一轮空闲回收。
    clearIdleDispose();
    activeSyntheses += 1;
    try {
        if (!workerModelWarm && !(await awaitCancellable(isLocalTtsModelCached(), signal, lifetime))) throw new LocalTtsModelNotDownloadedError();
        if (signal?.aborted || generation !== cancellationGeneration) throw createAbortError();

        const response = await runSerial(linkedSignal => {
            return requestWorkerWithCpuFallback({
                type: 'synthesize',
                text,
                voice,
                speed: normalizedSpeed,
            }, SYNTHESIS_TIMEOUT_MS, linkedSignal);
        }, signal, lifetime);
        if (signal?.aborted || generation !== cancellationGeneration) throw createAbortError();
        if (!response.audio) throw new Error('本地 TTS 未返回音频');
        const result: LocalTtsAudio = {
            audio: response.audio,
            ...(response.timings === undefined ? {} : {timings: response.timings}),
            contentType: 'audio/wav',
            voice,
            backend: response.backend,
        };
        if (cacheKey !== null) storeCachedAudio(cacheKey, result);
        return result;
    } finally {
        activeSyntheses -= 1;
        if (worker && pendingRequests.size === 0 && activeSyntheses === 0 && !drainingCancel) scheduleIdleDispose();
    }
}

export async function synthesizeLocalTts(
    text: string,
    language: string,
    preferredVoice: unknown,
    signal?: AbortSignal,
    speed = 1,
): Promise<LocalTtsAudio> {
    if (signal?.aborted) throw createAbortError();
    if (removingModel) throw new Error('正在清除本地 TTS 模型，请稍后重试');
    if (!supportsLocalTtsLanguage(language)) throw new LocalTtsLanguageUnsupportedError(language);

    const voice = localTtsVoiceForLanguage(language, preferredVoice);
    const normalizedSpeed = normalizeLocalTtsSpeed(speed);
    const generation = cancellationGeneration;
    const lifetime = synthesisLifetime.signal;
    const cacheKey = buildAudioCacheKey(voice, normalizedSpeed, text);
    if (cacheKey === null) {
        return executeSynthesis(text, voice, normalizedSpeed, signal, generation, lifetime, null);
    }

    const cached = getCachedAudio(cacheKey);
    if (cached) return cached;

    let entry = inFlightAudio.get(cacheKey);
    if (!entry) {
        const controller = new AbortController();
        const created: InFlightAudioSynthesis = {
            controller,
            waiters: 0,
            promise: executeSynthesis(text, voice, normalizedSpeed, controller.signal, generation, lifetime, cacheKey).finally(() => {
                if (inFlightAudio.get(cacheKey) === created) inFlightAudio.delete(cacheKey);
            }),
        };
        void created.promise.catch(() => undefined);
        inFlightAudio.set(cacheKey, created);
        entry = created;
    }

    const currentEntry = entry;
    currentEntry.waiters += 1;
    let released = false;
    const releaseWaiter = (cancelled: boolean) => {
        if (released) return;
        released = true;
        currentEntry.waiters = Math.max(0, currentEntry.waiters - 1);
        if (cancelled && currentEntry.waiters === 0) {
            if (inFlightAudio.get(cacheKey) === currentEntry) inFlightAudio.delete(cacheKey);
            currentEntry.controller.abort();
        }
    };
    const onCallerAbort = () => releaseWaiter(true);
    signal?.addEventListener('abort', onCallerAbort, {once: true});
    try {
        const result = await awaitCancellable(currentEntry.promise, signal, lifetime);
        releaseWaiter(false);
        return {...result};
    } catch (error) {
        releaseWaiter(false);
        throw error;
    } finally {
        signal?.removeEventListener('abort', onCallerAbort);
    }
}

function wavSampleRate(audio: ArrayBuffer): number {
    if (audio.byteLength < 44) return 24_000;
    const rate = new DataView(audio).getUint32(24, true);
    return rate > 0 ? rate : 24_000;
}

function wavDurationSeconds(audio: ArrayBuffer, samplingRate: number): number {
    return audio.byteLength > 44 ? (audio.byteLength - 44) / (samplingRate * 2) : 0;
}

function stitchWavChunks(chunks: readonly ArrayBuffer[]): ArrayBuffer | null {
    if (chunks.length === 1) return chunks[0]!;
    let totalDataBytes = 0;
    for (const chunk of chunks) {
        if (chunk.byteLength <= 44) return null;
        totalDataBytes += chunk.byteLength - 44;
    }
    const stitched = new ArrayBuffer(44 + totalDataBytes);
    const bytes = new Uint8Array(stitched);
    bytes.set(new Uint8Array(chunks[0]!, 0, 44), 0);
    const view = new DataView(stitched);
    view.setUint32(4, 36 + totalDataBytes, true);
    view.setUint32(40, totalDataBytes, true);
    let offset = 44;
    for (const chunk of chunks) {
        const pcm = new Uint8Array(chunk, 44);
        bytes.set(pcm, offset);
        offset += pcm.byteLength;
    }
    return stitched;
}

export async function synthesizeLocalTtsWavStream(
    text: string,
    language: string,
    preferredVoice: unknown,
    onChunk: (chunk: LocalTtsStreamChunk) => void,
    signal?: AbortSignal,
    speed = 1,
): Promise<LocalTtsStreamResult> {
    if (signal?.aborted) throw createAbortError();
    if (removingModel) throw new Error('正在清除本地 TTS 模型，请稍后重试');
    if (!supportsLocalTtsLanguage(language)) throw new LocalTtsLanguageUnsupportedError(language);

    const voice = localTtsVoiceForLanguage(language, preferredVoice);
    const normalizedSpeed = normalizeLocalTtsSpeed(speed);
    const generation = cancellationGeneration;
    const lifetime = synthesisLifetime.signal;
    const cacheKey = buildAudioCacheKey(voice, normalizedSpeed, text);
    if (cacheKey !== null) {
        const cached = getCachedAudio(cacheKey);
        if (cached) {
            const samplingRate = wavSampleRate(cached.audio);
            onChunk({
                audio: cached.audio,
                samplingRate,
                durationSeconds: wavDurationSeconds(cached.audio, samplingRate),
                ...(cached.timings === undefined ? {} : {timings: cached.timings}),
                chunkIndex: 0,
                voice: cached.voice,
                backend: cached.backend,
            });
            return {
                voice: cached.voice,
                backend: cached.backend,
                samplingRate,
                ...(cached.timings === undefined ? {} : {timings: cached.timings}),
            };
        }
    }

    clearIdleDispose();
    activeSyntheses += 1;
    try {
        if (!workerModelWarm && !(await awaitCancellable(isLocalTtsModelCached(), signal, lifetime))) throw new LocalTtsModelNotDownloadedError();
        if (signal?.aborted || generation !== cancellationGeneration) throw createAbortError();

        const collectedWavs: ArrayBuffer[] = [];
        let collectedBytes = 0;
        let cacheable = cacheKey !== null;
        let lastSamplingRate = 24_000;
        let chunkCount = 0;
        const response = await runSerial(linkedSignal => {
            return requestWorkerWithCpuFallback(
                {type: 'synthesize', text, voice, speed: normalizedSpeed, stream: true},
                SYNTHESIS_TIMEOUT_MS,
                linkedSignal,
                undefined,
                undefined,
                (chunkResponse) => {
                    if (!chunkResponse.audio || signal?.aborted || generation !== cancellationGeneration) return;
                    const rate = chunkResponse.samplingRate ?? wavSampleRate(chunkResponse.audio);
                    lastSamplingRate = rate;
                    if (cacheable) {
                        collectedBytes += Math.max(0, chunkResponse.audio.byteLength - 44);
                        if (44 + collectedBytes > LOCAL_TTS_CACHE_MAX_BYTES) {
                            cacheable = false;
                            collectedWavs.length = 0;
                        } else {
                            collectedWavs.push(chunkResponse.audio);
                        }
                    }
                    const index = chunkResponse.chunkIndex ?? chunkCount;
                    chunkCount += 1;
                    onChunk({
                        audio: chunkResponse.audio,
                        samplingRate: rate,
                        durationSeconds: wavDurationSeconds(chunkResponse.audio, rate),
                        ...(chunkResponse.timings === undefined ? {} : {timings: chunkResponse.timings}),
                        chunkIndex: index,
                        voice,
                        backend: chunkResponse.backend,
                    });
                },
            );
        }, signal, lifetime);
        if (signal?.aborted || generation !== cancellationGeneration) throw createAbortError();
        if (chunkCount === 0) throw new Error('本地 TTS 未返回音频');
        const finalRate = response.samplingRate ?? lastSamplingRate;
        if (cacheable && cacheKey !== null && collectedWavs.length > 0) {
            const stitched = stitchWavChunks(collectedWavs);
            if (stitched) {
                storeCachedAudio(cacheKey, {
                    audio: stitched,
                    ...(response.timings === undefined ? {} : {timings: response.timings}),
                    contentType: 'audio/wav',
                    voice,
                    backend: response.backend,
                });
            }
        }
        return {
            voice,
            backend: response.backend,
            samplingRate: finalRate,
            ...(response.timings === undefined ? {} : {timings: response.timings}),
        };
    } finally {
        activeSyntheses -= 1;
        if (worker && pendingRequests.size === 0 && activeSyntheses === 0 && !drainingCancel) scheduleIdleDispose();
    }
}

export interface LocalTtsStreamRequest {
    readonly text: string;
    readonly language: string;
    readonly preferredVoice?: unknown;
    readonly speed?: number;
    readonly generation: number;
    readonly utteranceId: string;
    readonly immediateFirstChunk?: boolean;
}

/**
 * 复用 Offscreen 单例 Kokoro Worker 执行分句零拷贝流式合成：
 * 每个分片通过 Transferable Float32Array 直接回传至当前线程，不编码 WAV/Base64，也不额外加载模型副本。
 */
export function acquireLocalTtsLease(leaseId: string, timeoutMs?: number): void {
    sharedLocalModelResidency.acquireLease('local-tts', leaseId, {
        evict: () => terminateWorker(),
        ...(timeoutMs !== undefined ? {timeoutMs} : {}),
    });
}

export function releaseLocalTtsLease(leaseId: string): void {
    sharedLocalModelResidency.releaseLease('local-tts', leaseId);
}

export async function synthesizeLocalTtsStream(
    request: LocalTtsStreamRequest,
    onChunk: (packet: LocalTtsStreamChunkPacket) => void,
    signal?: AbortSignal,
): Promise<{voice: string; backend?: LocalTtsWorkerBackend; chunks: number}> {
    if (signal?.aborted) throw createAbortError();
    if (removingModel) throw new Error('正在清除本地 TTS 模型，请稍后重试');
    if (!supportsLocalTtsLanguage(request.language)) throw new LocalTtsLanguageUnsupportedError(request.language);
    const voice = localTtsVoiceForLanguage(request.language, request.preferredVoice);
    const normalizedSpeed = normalizeLocalTtsSpeed(request.speed ?? 1);
    const cacheKey = buildAudioCacheKey(voice, normalizedSpeed, request.text);
    if (cacheKey !== null) {
        const cached = getCachedStreamAudio(cacheKey);
        if (cached) {
            const total = cached.chunks.length;
            for (let index = 0; index < total; index += 1) {
                const chunk = cached.chunks[index]!;
                onChunk({
                    requestId: 0,
                    generation: request.generation,
                    utteranceId: request.utteranceId,
                    chunkIndex: index,
                    isFinalChunk: index === total - 1,
                    pcm: chunk.pcm.slice(),
                    samplingRate: chunk.samplingRate,
                    cue: chunk.cue,
                    ...(chunk.phonemes ? {phonemes: chunk.phonemes} : {}),
                    ...(cached.backend ? {backend: cached.backend} : {}),
                });
            }
            return {voice: cached.voice, backend: cached.backend, chunks: total};
        }
    }
    clearIdleDispose();
    const generation = cancellationGeneration;
    const lifetime = synthesisLifetime.signal;
    const leaseId = `read-along:${request.generation}`;
    acquireLocalTtsLease(leaseId);
    activeSyntheses += 1;
    let receivedChunks = 0;
    const collectedChunks: CachedStreamChunk[] = [];
    let collectedBytes = 0;
    let cacheable = cacheKey !== null;
    try {
        if (!workerModelWarm && !(await awaitCancellable(isLocalTtsModelCached(), signal, lifetime))) throw new LocalTtsModelNotDownloadedError();
        if (signal?.aborted || generation !== cancellationGeneration) throw createAbortError();
        const response = await runSerial(linkedSignal => {
            return requestWorkerWithCpuFallback(
                {
                    type: 'synthesize-stream',
                    text: request.text,
                    voice,
                    speed: normalizedSpeed,
                    generation: request.generation,
                    utteranceId: request.utteranceId,
                    ...(request.immediateFirstChunk ? {immediateFirstChunk: true} : {}),
                },
                SYNTHESIS_TIMEOUT_MS,
                linkedSignal,
                (packet) => {
                    if (signal?.aborted || generation !== cancellationGeneration) return;
                    if (cacheable) {
                        collectedBytes += packet.pcm.byteLength;
                        if (collectedBytes > LOCAL_TTS_STREAM_CACHE_MAX_BYTES) {
                            cacheable = false;
                            collectedChunks.length = 0;
                        } else {
                            collectedChunks.push({
                                pcm: packet.pcm.slice(),
                                samplingRate: packet.samplingRate,
                                cue: packet.cue,
                                ...(packet.phonemes ? {phonemes: packet.phonemes} : {}),
                            });
                        }
                    }
                    receivedChunks += 1;
                    onChunk(packet);
                },
                () => receivedChunks === 0,
            );
        }, signal, lifetime);
        if (signal?.aborted || generation !== cancellationGeneration) throw createAbortError();
        if (receivedChunks === 0) throw new Error('本地 TTS 未返回音频');
        if (cacheable && cacheKey !== null && collectedChunks.length > 0 && collectedBytes > 0) {
            storeCachedStreamAudio(cacheKey, {
                voice,
                backend: response.backend,
                chunks: collectedChunks,
                bytes: collectedBytes,
            });
        }
        return {voice, backend: response.backend, chunks: receivedChunks};
    } finally {
        activeSyntheses -= 1;
        if (worker && pendingRequests.size === 0 && activeSyntheses === 0 && !drainingCancel) scheduleIdleDispose();
    }
}

export async function removeLocalTtsModel(): Promise<void> {
    if (pendingRequests.size > 0 || activeSyntheses > 0) throw new Error('本地 TTS 正在运行，请完成后再清除模型');
    if (preparingModels > 0) throw new Error('本地 TTS 模型正在下载，请完成后再清除模型');
    if (removingModel) throw new Error('正在清除本地 TTS 模型，请稍后重试');
    removingModel = true;
    try {
        sessionGpuUnavailable = false;
        clearAudioCache();
        terminateWorker();
        await removeLocalTtsModelFiles();
    } finally {
        removingModel = false;
    }
}

export function disposeLocalTtsWorker(): void {
    cancellationGeneration += 1;
    clearAudioCache();
    const previousLifetime = synthesisLifetime;
    synthesisLifetime = new AbortController();
    previousLifetime.abort();
    terminateWorker(createAbortError());
}

export {cancelLocalTtsModelPrepare, LOCAL_TTS_MODEL_STATE_KEY};
