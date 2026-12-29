/**
 * @file src/features/local-tts/offscreen/tts.worker.ts
 * 文件职责：在独立 Worker 中加载并运行 Kokoro v1.1 中文 TTS，避免推理阻塞 Offscreen DOM。
 * 主要内容：验证固定版本缓存及精确匹配的当前或历史镜像来源，保持已下载音色离线可用；处理 WebGPU/WASM 回退、有界线程与仅针对 CPU 的推理节流，串行合成并单遍完成 PCM16 校验与 WAV 编码，保留带去空白回退的真实句段时间。
 * 模块边界：只运行本地模型，入站消息先经 feature 公共协议校验；不访问配置、网页、标签页或直接播放 Audio。
 */

import {getErrorMessage as errorMessage} from '@/src/shared/function/guards';
import type {SpeechCue} from '@/src/core/tts/speechProgress';
import {isModelCacheSource} from '@/src/platform/http/modelDownloads';
import {forceSingleThreadInference, localCooperativePacerOptions, localHighThroughputWasmThreads, paceLocalInference, paceLocalInitialization} from '@/src/shared/onnx/resources';
import {resolveExtensionAssetUrl} from '@/src/shared/onnx/workerHelpers';
import {KokoroTTS, env as kokoroEnv} from '@uzen/kokoro-js';
import {env as kokoroTransformersEnv} from '@huggingface/transformers-kokoro';
import {
    LOCAL_TTS_MODEL_DTYPE,
    LOCAL_TTS_MODEL_FILE_NAME,
    LOCAL_TTS_MODEL_REPOSITORY,
    LOCAL_TTS_MODEL_REVISION,
    LOCAL_TTS_VOICE_PATH,
} from '@/src/core/config/localTts';
import {assertOnnxWasmRuntimeSupported, configureOnnxWasmBackend, resolveOnnxWasmAssetPaths, withCompressedWasmBinary} from '@/src/shared/onnx/wasmBinary';
import {probeWebGpu} from '@/src/shared/onnx/webgpu';
import {readWorkerRequestId} from '@/src/core/messaging/validation';
import type {InferenceBackend} from '@/src/core/messaging/offscreen';
import {parseLocalTtsWorkerRequest, type LocalTtsWorkerRequest as WorkerRequest, type LocalTtsWorkerResponse as WorkerResponse} from '../protocol';

type LocalTtsDevice = InferenceBackend;

const VOICE_MEMORY_CACHE_MAX_ENTRIES = 16;
const PHONEME_CACHE_MAX_ENTRIES = 512;
const workerCacheHandles = new WeakMap<CacheStorage, Map<string, Promise<Cache>>>();
const voiceMemoryCache = new Map<string, ArrayBuffer>();
interface CachedPhonemeChunk {
    readonly text: string;
    readonly phonemes: string;
}
const phonemeCache = new Map<string, readonly CachedPhonemeChunk[]>();

function readCachedPhonemes(key: string): readonly CachedPhonemeChunk[] | undefined {
    const cached = phonemeCache.get(key);
    if (!cached) return undefined;
    phonemeCache.delete(key);
    phonemeCache.set(key, cached);
    return cached;
}

function storeCachedPhonemes(key: string, chunks: readonly CachedPhonemeChunk[]): void {
    phonemeCache.delete(key);
    if (phonemeCache.size >= PHONEME_CACHE_MAX_ENTRIES) {
        phonemeCache.delete(phonemeCache.keys().next().value!);
    }
    phonemeCache.set(key, chunks);
}

function readCachedVoiceResponse(url: string): Response | null {
    const bytes = voiceMemoryCache.get(url);
    if (!bytes) return null;
    voiceMemoryCache.delete(url);
    voiceMemoryCache.set(url, bytes);
    return new Response(bytes.slice(0), {status: 200});
}

function storeCachedVoiceBytes(url: string, bytes: ArrayBuffer): void {
    voiceMemoryCache.delete(url);
    if (voiceMemoryCache.size >= VOICE_MEMORY_CACHE_MAX_ENTRIES) {
        voiceMemoryCache.delete(voiceMemoryCache.keys().next().value!);
    }
    voiceMemoryCache.set(url, bytes);
}

let modelPromise: Promise<KokoroTTS> | null = null;
let modelBackend: LocalTtsDevice | undefined;
let taskQueue: Promise<void> = Promise.resolve();
let fetchPatched = false;
let gpuUnavailable = false;
let cpuLocked = false;
let gpuProbePromise: Promise<boolean> | null = null;
let activeRequestId: number | null = null;
const queuedRequestIds = new Set<number>();
const cancelledRequestIds = new Set<number>();

function createCancelledError(): Error & {cancelled: true} {
    return Object.assign(new Error('本地 TTS 请求已取消'), {cancelled: true as const});
}

function isCancelledError(error: unknown): error is {cancelled: true} {
    return typeof error === 'object' && error !== null && (error as {cancelled?: unknown}).cancelled === true;
}

function throwIfCancelled(requestId: number): void {
    if (cancelledRequestIds.has(requestId)) throw createCancelledError();
}

function openWorkerCache(name: string): Promise<Cache> {
    let map = workerCacheHandles.get(caches);
    if (!map) {
        map = new Map<string, Promise<Cache>>();
        workerCacheHandles.set(caches, map);
    }
    let handle = map.get(name);
    if (!handle) {
        const currentMap = map;
        handle = caches.open(name).catch((error) => {
            currentMap.delete(name);
            throw error;
        });
        currentMap.set(name, handle);
    }
    return handle;
}

function isLocalCacheError(error: unknown): boolean {
    if (errorMessage(error).includes('本地 TTS 缓存')) return true;
    const cause = typeof error === 'object' && error !== null ? (error as {cause?: unknown}).cause : undefined;
    return cause !== undefined && errorMessage(cause).includes('本地 TTS 缓存');
}

function retryWithCpuError(error: unknown): Error & {retryWithCpu: true} {
    const wrapped = error instanceof Error ? error : new Error(errorMessage(error));
    return Object.assign(wrapped, {retryWithCpu: true as const});
}

function shouldRetryWithCpu(error: unknown): error is {retryWithCpu: true} {
    return typeof error === 'object' && error !== null && (error as {retryWithCpu?: unknown}).retryWithCpu === true;
}

const extensionUrl = (path: string) => resolveExtensionAssetUrl(path, self.location.href);

function requestUrl(input: RequestInfo | URL): string {
    return typeof input === 'string'
        ? input
        : input instanceof URL
            ? input.toString()
            : input.url;
}

function modelCacheUrls(url: string): string[] {
    const mainPrefix = `/${LOCAL_TTS_MODEL_REPOSITORY}/resolve/main/`;
    const pinnedPrefix = `/${LOCAL_TTS_MODEL_REPOSITORY}/resolve/${LOCAL_TTS_MODEL_REVISION}/`;
    if (url.includes(mainPrefix)) return [url.replace(mainPrefix, pinnedPrefix), url];
    if (url.includes(pinnedPrefix)) return [url, url.replace(pinnedPrefix, mainPrefix)];
    return [url];
}

async function localCacheFetch(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    nativeFetch: typeof fetch,
): Promise<Response> {
    const url = requestUrl(input);
    // 音色 URL 也属于模型仓库的 resolve 命名空间；其它扩展资源保留原生 fetch。
    if (!url.includes(`/${LOCAL_TTS_MODEL_REPOSITORY}/resolve/`)) return nativeFetch(input, init);
    if (typeof caches === 'undefined') throw new Error('本地 TTS 缓存不可用');

    const isVoiceFile = url.startsWith(`${LOCAL_TTS_VOICE_PATH}/`);
    const isVoiceBin = isVoiceFile && url.endsWith('.bin');
    if (isVoiceBin) {
        const memoryHit = readCachedVoiceResponse(url);
        if (memoryHit) return memoryHit;
    }
    const cache = await openWorkerCache(isVoiceFile ? 'kokoro-voices' : 'transformers-cache');
    const cacheUrls = modelCacheUrls(url);
    const pinnedUrl = cacheUrls[0];
    for (const cacheUrl of cacheUrls) {
        const cached = await cache.match(cacheUrl);
        if (cached?.ok) {
            const source = cached.headers.get('X-FluentRead-Model-Source');
            if ((source !== null && isModelCacheSource(pinnedUrl, source))
                || (cacheUrl === pinnedUrl && source === null)) {
                if (isVoiceBin) {
                    const bytes = await cached.arrayBuffer();
                    storeCachedVoiceBytes(url, bytes);
                    return new Response(bytes.slice(0), {status: 200});
                }
                return cached;
            }
        }
    }
    throw new Error(`本地 TTS 缓存缺少模型文件：${url}`);
}

/** @remarks @uzen/kokoro-js 没有 revision 参数；模型 URL 只允许读取固定版本的本地缓存。 */
function installLocalOnlyFetch(): void {
    if (fetchPatched) return;
    fetchPatched = true;
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const offlineFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => localCacheFetch(input, init, nativeFetch);
    globalThis.fetch = offlineFetch as typeof fetch;
    kokoroTransformersEnv.fetch = offlineFetch;
}

function configureRuntime(): void {
    installLocalOnlyFetch();
    kokoroEnv.allowLocalModels = false;
    kokoroTransformersEnv.allowLocalModels = false;
    // Transformers.js uses the remote model namespace as the Cache Storage key;
    // offlineFetch above prevents a cache miss from reaching the network.
    kokoroTransformersEnv.allowRemoteModels = true;
    // 通过验证固定版本的 offlineFetch 只读缓存，避免库误读旧 main 或写入重复权重。
    kokoroTransformersEnv.useBrowserCache = false;
    // MV3 extension CSP rejects the blob URL generated by the WASM factory
    // pre-cache path; keep the MJS static and inject the packaged CPU/WebGPU WASM binary.
    kokoroTransformersEnv.useWasmCache = false;
    const onnxAssets = resolveOnnxWasmAssetPaths(extensionUrl);
    if (kokoroTransformersEnv.backends.onnx.wasm) {
        kokoroTransformersEnv.backends.onnx.wasm.numThreads = localHighThroughputWasmThreads();
        configureOnnxWasmBackend(kokoroTransformersEnv.backends.onnx.wasm, onnxAssets);
    }
    kokoroEnv.wasmPaths = onnxAssets;
}

async function createModel(device: LocalTtsDevice): Promise<KokoroTTS> {
    configureRuntime();
    const create = () => KokoroTTS.from_pretrained(LOCAL_TTS_MODEL_REPOSITORY, {
        dtype: LOCAL_TTS_MODEL_DTYPE,
        device,
        model_file_name: LOCAL_TTS_MODEL_FILE_NAME,
        voicePath: LOCAL_TTS_VOICE_PATH,
    });
    const wasm = kokoroTransformersEnv.backends.onnx.wasm;
    const wasmUrl = resolveOnnxWasmAssetPaths(extensionUrl).wasm;
    return paceLocalInitialization(() => wasm && wasmUrl.split(/[?#]/, 1)[0]!.endsWith('.gz')
        ? withCompressedWasmBinary(wasm, wasmUrl, create)
        : create(), localCooperativePacerOptions(device === 'webgpu'));
}

async function hasUsableWebGpu(): Promise<boolean> {
    if (cpuLocked || gpuUnavailable) return false;
    if (!gpuProbePromise) {
        gpuProbePromise = probeWebGpu()
            .then((result) => result.available)
            .catch(() => false);
    }
    return gpuProbePromise;
}

function loadModel(device: LocalTtsDevice): Promise<KokoroTTS> {
    const loading = createModel(device)
        .then((model) => {
            modelBackend = device;
            return model;
        });
    let settled!: Promise<KokoroTTS>;
    settled = loading
        .catch((error) => {
            if (modelPromise === settled) modelPromise = null;
            modelBackend = undefined;
            throw error;
        });
    modelPromise = settled;
    return settled;
}

async function getModel(): Promise<KokoroTTS> {
    assertOnnxWasmRuntimeSupported();
    if (modelPromise) return modelPromise;
    const preferred: LocalTtsDevice = (await hasUsableWebGpu()) ? 'webgpu' : 'wasm';
    try {
        return await loadModel(preferred);
    } catch (error) {
        if (isLocalCacheError(error) || (preferred !== 'webgpu' && localHighThroughputWasmThreads() === 1)) throw error;
        // 仅在多核 WASM/pthread 本身加载失败时锁定单线程；GPU 回退只禁用 WebGPU，保留多线程 WASM。
        if (preferred !== 'webgpu') forceSingleThreadInference();
        gpuUnavailable = true;
        throw retryWithCpuError(error);
    }
}

function concatAudio(chunks: readonly Float32Array[]): Float32Array {
    const total = chunks.reduce((size, chunk) => size + chunk.length, 0);
    const output = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
    }
    return output;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function floatToPcm16(value: number): number {
    const clamped = value < -1 ? -1 : value > 1 ? 1 : value;
    return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

function quantizeFloat32Into(
    source: Float32Array,
    target: Int16Array,
    offset: number,
    state: {hasSignal: boolean; invalidSamples: number},
): void {
    for (let index = 0; index < source.length; index += 1) {
        const sample = source[index]!;
        if (!Number.isFinite(sample)) {
            state.invalidSamples += 1;
            continue;
        }
        const pcm = floatToPcm16(sample);
        if (pcm !== 0) state.hasSignal = true;
        target[offset + index] = pcm;
    }
}

function quantizeAudioToPcm16(
    samples: Float32Array | readonly Float32Array[],
    state: {hasSignal: boolean; invalidSamples: number},
): Int16Array {
    if (samples instanceof Float32Array) {
        const pcm = new Int16Array(samples.length);
        quantizeFloat32Into(samples, pcm, 0, state);
        return pcm;
    }
    let total = 0;
    for (const part of samples) total += part.length;
    const pcm = new Int16Array(total);
    let offset = 0;
    for (const part of samples) {
        quantizeFloat32Into(part, pcm, offset, state);
        offset += part.length;
    }
    return pcm;
}

export function encodePcm16Wav(
    chunks: readonly Int16Array[],
    totalSamples: number,
    sampleRate: number,
    littleEndian = IS_LITTLE_ENDIAN,
): ArrayBuffer {
    const dataLength = totalSamples * 2;
    const buffer = new ArrayBuffer(44 + dataLength);
    const view = new DataView(buffer);
    const writeAscii = (pos: number, value: string) => {
        for (let index = 0; index < value.length; index += 1) view.setUint8(pos + index, value.charCodeAt(index));
    };
    writeAscii(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeAscii(8, 'WAVE');
    writeAscii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, 'data');
    view.setUint32(40, dataLength, true);
    if (littleEndian) {
        const target = new Int16Array(buffer, 44, totalSamples);
        let offset = 0;
        for (const chunk of chunks) {
            target.set(chunk, offset);
            offset += chunk.length;
        }
    } else {
        let byteOffset = 44;
        for (const chunk of chunks) {
            for (let index = 0; index < chunk.length; index += 1) {
                view.setInt16(byteOffset, chunk[index]!, true);
                byteOffset += 2;
            }
        }
    }
    return buffer;
}

const FIRST_CHUNK_MIN_SENTENCE_CHARS = 14;
const FIRST_CHUNK_MIN_CLAUSE_CHARS = 20;
const FIRST_CHUNK_MAX_CHARS = 88;
const FIRST_CHUNK_SPLIT_THRESHOLD = 72;

/** 流式模式下优先在较短句末或从句标点切出首块，降低 TTFA 同时保留自然停顿。 */
export function splitAdaptiveFirstChunk(text: string): [string] | [string, string] {
    if (text.length <= FIRST_CHUNK_SPLIT_THRESHOLD) return [text];
    const windowEnd = Math.min(text.length, FIRST_CHUNK_MAX_CHARS);
    const findBoundary = (minIndex: number, pattern: RegExp): number => {
        for (let index = minIndex; index < windowEnd; index += 1) {
            if (!pattern.test(text[index]!)) continue;
            let end = index + 1;
            while (end < text.length && /[”’"'」』)）\]】]/u.test(text[end]!)) end += 1;
            const head = text.slice(0, end).trim();
            const tail = text.slice(end).trim();
            if (head && tail) return end;
        }
        return -1;
    };
    const splitAt = findBoundary(FIRST_CHUNK_MIN_SENTENCE_CHARS, /[。！？.!?\n]/u);
    const resolved = splitAt >= 0 ? splitAt : findBoundary(FIRST_CHUNK_MIN_CLAUSE_CHARS, /[，、；,;:]/u);
    if (resolved < 0) return [text];
    return [text.slice(0, resolved).trim(), text.slice(resolved).trim()];
}

interface StreamChunkPayload {
    readonly audio: ArrayBuffer;
    readonly samplingRate: number;
    readonly chunkIndex: number;
    readonly timings: SpeechCue[];
}

async function* iterateSegmentWithPhonemeCache(
    model: KokoroTTS,
    segment: {text: string; maxChunkLength: number},
    voice: string,
    speed: number,
    requestId: number,
): AsyncGenerator<{text?: unknown; phonemes?: unknown; audio: {audio: Float32Array | readonly Float32Array[]; sampling_rate: number}}> {
    const fastModel = model as unknown as {
        tokenizer?: (phonemes: string, options: {truncation: boolean}) => {input_ids: unknown};
        generate_from_ids?: (inputIds: unknown, options: {voice: string; speed: number}) => Promise<{audio: Float32Array | readonly Float32Array[]; sampling_rate: number}>;
    };
    const canBypassPhonemizer = typeof fastModel.tokenizer === 'function' && typeof fastModel.generate_from_ids === 'function';
    const cacheKey = `${voice.charAt(0)}|${segment.maxChunkLength}|${segment.text}`;
    const cached = canBypassPhonemizer ? readCachedPhonemes(cacheKey) : undefined;
    if (cached) {
        for (const chunk of cached) {
            throwIfCancelled(requestId);
            const {input_ids} = fastModel.tokenizer!(chunk.phonemes, {truncation: true});
            const audio = await fastModel.generate_from_ids!(input_ids, {voice, speed});
            yield {text: chunk.text, phonemes: chunk.phonemes, audio};
        }
        return;
    }
    const collected: CachedPhonemeChunk[] = [];
    let cacheable = canBypassPhonemizer;
    const stream = model.stream(segment.text, {voice: voice as never, speed, maxChunkLength: segment.maxChunkLength})[Symbol.asyncIterator]();
    try {
        while (true) {
            const next = await stream.next();
            if (next.done) break;
            const item = next.value;
            if (cacheable) {
                if (typeof item.text === 'string' && item.text && typeof item.phonemes === 'string' && item.phonemes.trim()) {
                    collected.push({text: item.text, phonemes: item.phonemes.trim()});
                } else {
                    cacheable = false;
                }
            }
            yield item;
        }
        if (cacheable && collected.length > 0 && !cancelledRequestIds.has(requestId)) {
            storeCachedPhonemes(cacheKey, collected);
        }
    } finally {
        if (cancelledRequestIds.has(requestId)) {
            void Promise.resolve(stream.return?.()).catch(() => undefined);
        }
    }
}

async function synthesizeWithModel(
    model: KokoroTTS,
    text: string,
    voice: string,
    speed: number,
    requestId: number,
    onChunk?: (chunk: StreamChunkPayload) => void,
): Promise<{audio?: ArrayBuffer; samplingRate: number; timings: SpeechCue[]}> {
    const pcmChunks: Int16Array[] = [];
    const quantizeState = {hasSignal: false, invalidSamples: 0};
    let totalSamples = 0;
    let samplingRate: number | undefined;
    const timings: SpeechCue[] = [];
    let seconds = 0, cursor = 0;
    let isFirstChunk = true;
    let emittedChunks = 0;
    const segments: Array<{text: string; maxChunkLength: number}> = onChunk
        ? (() => {
            const parts = splitAdaptiveFirstChunk(text);
            return parts.length === 2
                ? [{text: parts[0], maxChunkLength: FIRST_CHUNK_MAX_CHARS}, {text: parts[1], maxChunkLength: 180}]
                : [{text, maxChunkLength: 180}];
        })()
        : [{text, maxChunkLength: 180}];

    for (const segment of segments) {
        const stream = iterateSegmentWithPhonemeCache(model, segment, voice, speed, requestId);
        try {
            while (true) {
                const paceOptions = isFirstChunk ? {skipRest: true} : localCooperativePacerOptions(false);
                isFirstChunk = false;
                // WebGPU 推理不占用主 CPU 预算；WASM 仅首块免休眠以降低 TTFA，后续块按核数协作让出。
                const next = modelBackend === 'webgpu'
                    ? await stream.next()
                    : await paceLocalInference(() => {
                        throwIfCancelled(requestId);
                        return stream.next();
                    }, paceOptions);
                throwIfCancelled(requestId);
                if (next.done) break;
                const item = next.value;
                const rate = item.audio.sampling_rate;
                if (!Number.isSafeInteger(rate) || rate <= 0 || rate > 0x7fffffff
                    || (samplingRate !== undefined && samplingRate !== rate)) throw new Error('本地 TTS 音频采样率无效或不一致');
                const chunkState = onChunk ? {hasSignal: false, invalidSamples: 0} : quantizeState;
                const pcmChunk = quantizeAudioToPcm16(item.audio.audio, chunkState);
                if (onChunk) {
                    if (chunkState.invalidSamples) throw new Error(`本地 TTS 生成了无效音频（${chunkState.invalidSamples}/${pcmChunk.length} 个采样）`);
                    if (chunkState.hasSignal) quantizeState.hasSignal = true;
                } else {
                    pcmChunks.push(pcmChunk);
                }
                totalSamples += pcmChunk.length;
                samplingRate = rate;
                let matchedText = typeof item.text === 'string' && item.text ? item.text : '';
                let start = matchedText ? text.indexOf(matchedText, cursor) : -1;
                if (start < 0 && matchedText) {
                    const trimmed = matchedText.trim();
                    if (trimmed && trimmed !== matchedText) {
                        start = text.indexOf(trimmed, cursor);
                        if (start >= 0) matchedText = trimmed;
                    }
                }
                let chunkTiming: SpeechCue | undefined;
                if (start >= 0 && pcmChunk.length > 0) {
                    chunkTiming = {startChar: start, endChar: start + matchedText.length, startTime: seconds, endTime: seconds + pcmChunk.length / samplingRate};
                    timings.push(chunkTiming);
                    cursor = start + matchedText.length;
                }
                seconds += pcmChunk.length / samplingRate;
                if (onChunk && pcmChunk.length > 0 && chunkState.hasSignal) {
                    const chunkWav = encodePcm16Wav([pcmChunk], pcmChunk.length, rate);
                    onChunk({
                        audio: chunkWav,
                        samplingRate: rate,
                        chunkIndex: emittedChunks++,
                        timings: chunkTiming ? [chunkTiming] : [],
                    });
                }
            }
        } finally {
            if (cancelledRequestIds.has(requestId)) void stream.return?.(undefined);
        }
    }
    if (totalSamples === 0) throw new Error('本地 TTS 生成了静音音频');
    if (quantizeState.invalidSamples) throw new Error(`本地 TTS 生成了无效音频（${quantizeState.invalidSamples}/${totalSamples} 个采样）`);
    if (!quantizeState.hasSignal) throw new Error('本地 TTS 生成了静音音频');
    if (onChunk) return {samplingRate: samplingRate!, timings};
    const audio = encodePcm16Wav(pcmChunks, totalSamples, samplingRate!);
    return {audio, samplingRate: samplingRate!, timings};
}

function isOwnedFullFloat32Buffer(samples: Float32Array): boolean {
    return samples.buffer instanceof ArrayBuffer
        && samples.byteOffset === 0
        && samples.byteLength === samples.buffer.byteLength;
}

function normalizeStreamPcm(samples: Float32Array | readonly Float32Array[]): Float32Array {
    // post() 会以 Transferable 移交 pcm.buffer；独占完整 ArrayBuffer 无需再次复制。
    const pcm = samples instanceof Float32Array
        ? (isOwnedFullFloat32Buffer(samples) ? samples : samples.slice())
        : concatAudio(samples);
    if (pcm.length === 0) throw new Error('本地 TTS 生成了静音音频');
    let invalidSamples = 0;
    let hasSignal = false;
    for (let index = 0; index < pcm.length; index += 1) {
        const sample = pcm[index]!;
        if (!Number.isFinite(sample)) {
            invalidSamples += 1;
            continue;
        }
        if (Math.abs(sample) > 1e-6) hasSignal = true;
    }
    if (invalidSamples) throw new Error(`本地 TTS 生成了无效音频（${invalidSamples}/${pcm.length} 个采样）`);
    if (!hasSignal) throw new Error('本地 TTS 生成了静音音频');
    return pcm;
}

function resolveChunkCue(
    text: string,
    itemText: unknown,
    cursor: number,
    seconds: number,
    duration: number,
): {cue: SpeechCue; nextCursor: number} {
    let matchedText = typeof itemText === 'string' && itemText ? itemText : '';
    let start = matchedText ? text.indexOf(matchedText, cursor) : -1;
    if (start < 0 && matchedText) {
        const trimmed = matchedText.trim();
        if (trimmed && trimmed !== matchedText) {
            start = text.indexOf(trimmed, cursor);
            if (start >= 0) matchedText = trimmed;
        }
    }
    if (start >= 0) {
        const endChar = start + matchedText.length;
        return {
            cue: {startChar: start, endChar, startTime: seconds, endTime: seconds + duration},
            nextCursor: endChar,
        };
    }
    const fallbackStart = Math.min(cursor, Math.max(0, text.length - 1));
    return {
        cue: {startChar: fallbackStart, endChar: Math.max(fallbackStart + 1, text.length), startTime: seconds, endTime: seconds + duration},
        nextCursor: cursor,
    };
}

async function synthesizeStreamWithModel(
    model: KokoroTTS,
    request: WorkerRequest,
    text: string,
    voice: string,
    speed: number,
): Promise<number> {
    const generation = request.generation ?? 1;
    const utteranceId = request.utteranceId || String(request.requestId);
    let samplingRate: number | undefined;
    let seconds = 0;
    let cursor = 0;
    let chunkIndex = 0;
    let isFirstChunk = true;
    const parts = splitAdaptiveFirstChunk(text);
    const segments: Array<{text: string; maxChunkLength: number}> = parts.length === 2
        ? [{text: parts[0], maxChunkLength: FIRST_CHUNK_MAX_CHARS}, {text: parts[1], maxChunkLength: 180}]
        : [{text, maxChunkLength: 180}];
    const cpuPaceOptions = localCooperativePacerOptions(false);

    interface BufferedStreamChunk {
        readonly pcm: Float32Array;
        readonly samplingRate: number;
        readonly cue: SpeechCue;
        readonly phonemes?: string;
    }
    let pending: BufferedStreamChunk | null = null;

    const flushPending = (isFinalChunk: boolean) => {
        if (!pending) return;
        const current = pending;
        pending = null;
        post({
            requestId: request.requestId,
            success: true,
            kind: 'chunk',
            generation,
            utteranceId,
            chunkIndex: chunkIndex++,
            isFinalChunk,
            pcm: current.pcm,
            samplingRate: current.samplingRate,
            cue: current.cue,
            ...(current.phonemes ? {phonemes: current.phonemes} : {}),
            backend: modelBackend,
        });
    };

    for (const segment of segments) {
        const stream = iterateSegmentWithPhonemeCache(model, segment, voice, speed, request.requestId);
        try {
            while (true) {
                throwIfCancelled(request.requestId);
                const paceOptions = isFirstChunk ? {skipRest: true} : cpuPaceOptions;
                isFirstChunk = false;
                const next = await (modelBackend === 'webgpu'
                    ? stream.next()
                    : paceLocalInference(() => stream.next(), paceOptions));
                throwIfCancelled(request.requestId);
                if (next.done) break;
                const item = next.value;
                const rate = item.audio.sampling_rate;
                if (!Number.isSafeInteger(rate) || rate <= 0 || rate > 0x7fffffff
                    || (samplingRate !== undefined && samplingRate !== rate)) {
                    throw new Error('本地 TTS 音频采样率无效或不一致');
                }
                const pcm = normalizeStreamPcm(item.audio.audio);
                samplingRate = rate;
                const duration = pcm.length / rate;
                const {cue, nextCursor} = resolveChunkCue(text, item.text, cursor, seconds, duration);
                cursor = nextCursor;
                seconds += duration;
                flushPending(false);
                const phonemes = typeof item.phonemes === 'string' && item.phonemes.trim() ? item.phonemes.trim() : undefined;
                if (request.immediateFirstChunk === true && chunkIndex === 0) {
                    // 首块直出：跳过 1-chunk 前瞻缓冲，让播放端在 ~200–400ms 内立即启动 AudioContext 队列。
                    pending = {pcm, samplingRate: rate, cue, phonemes};
                    flushPending(false);
                } else {
                    pending = {pcm, samplingRate: rate, cue, phonemes};
                }
            }
        } finally {
            if (cancelledRequestIds.has(request.requestId)) {
                void stream.return?.(undefined);
            }
        }
    }

    if (!pending && chunkIndex === 0) throw new Error('本地 TTS 生成了静音音频');
    flushPending(true);
    return chunkIndex;
}

async function synthesizeStream(request: WorkerRequest): Promise<void> {
    const text = request.text?.trim() || '';
    if (!text) throw new Error('本地 TTS 文本为空');
    const voice = request.voice?.trim() || 'zf_001';
    const speed = typeof request.speed === 'number' && Number.isFinite(request.speed)
        ? Math.min(2, Math.max(0.5, request.speed))
        : 1;
    const model = await getModel();
    const backend = modelBackend;
    try {
        await synthesizeStreamWithModel(model, request, text, voice, speed);
    } catch (error) {
        if (isCancelledError(error) || backend !== 'webgpu' || isLocalCacheError(error)) throw error;
        gpuUnavailable = true;
        await disposeModel();
        throw retryWithCpuError(error);
    }
}

async function synthesize(
    request: WorkerRequest,
    onChunk?: (chunk: StreamChunkPayload) => void,
): Promise<{audio?: ArrayBuffer; samplingRate: number; timings: SpeechCue[]}> {
    const text = request.text?.trim() || '';
    if (!text) throw new Error('本地 TTS 文本为空');
    const voice = request.voice?.trim() || 'zf_001';
    const speed = typeof request.speed === 'number' && Number.isFinite(request.speed)
        ? Math.min(2, Math.max(0.5, request.speed))
        : 1;
    const model = await getModel();
    throwIfCancelled(request.requestId);
    const backend = modelBackend;
    let emittedAnyChunk = false;
    const wrappedOnChunk = onChunk
        ? (chunk: StreamChunkPayload) => {
            emittedAnyChunk = true;
            onChunk(chunk);
        }
        : undefined;
    try {
        return await synthesizeWithModel(model, text, voice, speed, request.requestId, wrappedOnChunk);
    } catch (error) {
        if (isCancelledError(error) || backend !== 'webgpu' || isLocalCacheError(error)) throw error;
        // 释放故障 GPU session；仅在尚未发出任何音频块时触发 CPU 重试，避免重复播报。
        gpuUnavailable = true;
        await disposeModel();
        if (emittedAnyChunk) throw error;
        throw retryWithCpuError(error);
    }
}

async function lockCpuForWorker(): Promise<void> {
    // 仅禁用 WebGPU，避免把 GPU 不可用误锁成单线程 WASM；pthread 故障由实际 WASM 加载失败单独锁定。
    cpuLocked = true;
    gpuUnavailable = true;
    if (modelBackend === 'webgpu') await disposeModel();
}

async function disposeModel(): Promise<void> {
    const current = modelPromise;
    modelPromise = null;
    modelBackend = undefined;
    if (!current) return;
    try {
        const model = await current;
        await (model.model as unknown as {dispose?: () => Promise<void> | void}).dispose?.();
    } catch {
        // Worker termination remains the final resource boundary.
    }
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = taskQueue.then(operation, operation);
    taskQueue = run.then(() => undefined, () => undefined);
    return run;
}

function post(response: WorkerResponse): void {
    const workerScope = self as unknown as {postMessage(message: unknown, transfer?: Transferable[]): void};
    if (response.audio) workerScope.postMessage(response, [response.audio]);
    else if (response.pcm) workerScope.postMessage(response, [response.pcm.buffer]);
    else workerScope.postMessage(response);
}

async function handle(request: WorkerRequest): Promise<void> {
    queuedRequestIds.delete(request.requestId);
    activeRequestId = request.requestId;
    try {
        throwIfCancelled(request.requestId);
        if (request.device === 'wasm') await lockCpuForWorker();
        if (request.type === 'dispose') {
            await disposeModel();
            post({requestId: request.requestId, success: true});
            return;
        }
        if (request.type === 'prepare') {
            await getModel();
            post({requestId: request.requestId, success: true, backend: modelBackend});
            return;
        }
        if (request.type === 'synthesize-stream') {
            await synthesizeStream(request);
            post({
                requestId: request.requestId,
                success: true,
                kind: 'done',
                generation: request.generation ?? 1,
                utteranceId: request.utteranceId || String(request.requestId),
                backend: modelBackend,
            });
            return;
        }
        if (request.stream === true) {
            const result = await synthesize(request, (chunk) => {
                post({
                    requestId: request.requestId,
                    success: true,
                    chunk: true,
                    chunkIndex: chunk.chunkIndex,
                    audio: chunk.audio,
                    samplingRate: chunk.samplingRate,
                    timings: chunk.timings,
                    backend: modelBackend,
                });
            });
            post({
                requestId: request.requestId,
                success: true,
                done: true,
                samplingRate: result.samplingRate,
                timings: result.timings,
                backend: modelBackend,
            });
            return;
        }
        const result = await synthesize(request);
        post({
            requestId: request.requestId,
            success: true,
            audio: result.audio,
            samplingRate: result.samplingRate,
            timings: result.timings,
            backend: modelBackend,
        });
    } catch (error) {
        if (isCancelledError(error)) {
            post({
                requestId: request.requestId,
                success: false,
                cancelled: true,
                error: errorMessage(error),
            });
            return;
        }
        post({
            requestId: request.requestId,
            success: false,
            error: errorMessage(error),
            ...(shouldRetryWithCpu(error) ? {retryWithCpu: true as const} : {}),
        });
    } finally {
        activeRequestId = null;
        cancelledRequestIds.delete(request.requestId);
    }
}

export function startLocalTtsWorker(): void {
    self.onmessage = (event: MessageEvent<unknown>) => {
        const requestId = readWorkerRequestId(event.data);
        if (requestId === undefined) return;
        let request: WorkerRequest;
        try { request = parseLocalTtsWorkerRequest(event.data); }
        catch (error) { post({requestId, success: false, error: errorMessage(error)}); return; }
        if (request.type === 'cancel') {
            if (activeRequestId === request.requestId || queuedRequestIds.has(request.requestId)) {
                cancelledRequestIds.add(request.requestId);
            }
            return;
        }
        queuedRequestIds.add(request.requestId);
        void enqueue(() => handle(request));
    };
}
