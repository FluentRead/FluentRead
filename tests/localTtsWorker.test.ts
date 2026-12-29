/**
 * @file tests/localTtsWorker.test.ts
 * 文件职责：验证本地 TTS Worker 的 WebGPU 优先、WASM 回退、流式失败恢复和生命周期锁定。
 * 主要内容：用假 Kokoro 模型驱动真实 Worker 队列，验证句段时间、实际 WAV、PCM16 静音与采样率安全检查。
 * 模块边界：覆盖 tts.worker.ts 的设备选择、模型释放、编码和错误边界，不加载模型或启动浏览器 Worker。
 */

const mocks = vi.hoisted(() => ({
    probeWebGpu: vi.fn(),
    fromPretrained: vi.fn(),
    withCompressedWasmBinary: vi.fn(async (_backend: unknown, _url: string, initialize: () => Promise<unknown>) => initialize()),
    resolveWasmPaths: vi.fn(),
    paceLocalInference: vi.fn((operation: () => Promise<unknown>, _options?: unknown) => operation()),
    paceLocalInitialization: vi.fn((operation: () => Promise<unknown>, _options?: unknown) => operation()),
    localHighThroughputWasmThreads: vi.fn(),
}));

vi.mock('@/src/shared/onnx/resources', async original => {
    const actual = await original<typeof import('@/src/shared/onnx/resources')>();
    return {
        ...actual,
        paceLocalInference: (operation: () => Promise<unknown>, options?: unknown) => mocks.paceLocalInference(operation, options),
        paceLocalInitialization: (operation: () => Promise<unknown>, options?: unknown) => mocks.paceLocalInitialization(operation, options),
        localHighThroughputWasmThreads: () => (
            mocks.localHighThroughputWasmThreads.getMockImplementation()
                ? mocks.localHighThroughputWasmThreads()
                : actual.localHighThroughputWasmThreads()
        ),
    };
});
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {getLocalTtsModelFileUrl, getLocalTtsModelLoaderUrl, getLocalTtsVoiceCacheUrl} from '@/src/features/local-tts/offscreen/modelCache';
import {LOCAL_TTS_MODEL_CACHE_NAME, LOCAL_TTS_VOICE_CACHE_NAME} from '@/src/core/config/localTts';

vi.mock('@uzen/kokoro-js', () => ({
    KokoroTTS: {from_pretrained: mocks.fromPretrained},
    env: {wasmPaths: {}},
}));

vi.mock('@huggingface/transformers-kokoro', () => ({
    env: {
        allowLocalModels: false,
        allowRemoteModels: true,
        useBrowserCache: true,
        useWasmCache: false,
        fetch: globalThis.fetch,
        backends: {onnx: {wasm: {}}},
    },
}));

vi.mock('@/src/shared/onnx/wasmBinary', async () => {
    const actual = await vi.importActual<typeof import('@/src/shared/onnx/wasmBinary')>('@/src/shared/onnx/wasmBinary');
    return {
        ...actual,
        configureOnnxWasmBackend: vi.fn(),
        withCompressedWasmBinary: mocks.withCompressedWasmBinary,
        resolveOnnxWasmAssetPaths: (...args: Parameters<typeof actual.resolveOnnxWasmAssetPaths>) => (
            mocks.resolveWasmPaths.getMockImplementation() ? mocks.resolveWasmPaths(...args) : actual.resolveOnnxWasmAssetPaths(...args)
        ),
    };
});

vi.mock('@/src/shared/onnx/webgpu', () => ({probeWebGpu: mocks.probeWebGpu}));

type FakeModel = {
    stream: ReturnType<typeof vi.fn>;
    model: {dispose: ReturnType<typeof vi.fn>};
};

type WorkerScope = {
    location: {href: string};
    onmessage?: (event: MessageEvent) => void;
    postMessage: ReturnType<typeof vi.fn>;
};

const originalFetch = globalThis.fetch;

function modelFrom(stream: () => AsyncGenerator<unknown>, dispose = vi.fn()): FakeModel {
    return {
        stream: vi.fn(stream),
        model: {dispose},
    };
}

async function* audioChunks(samples: number[], samplingRate = 24_000): AsyncGenerator<unknown> {
    yield {audio: {audio: new Float32Array(samples), sampling_rate: samplingRate}};
}

async function* audioThenError(): AsyncGenerator<unknown> {
    yield {audio: {audio: new Float32Array([1]), sampling_rate: 24_000}};
    throw new Error('webgpu stream failed');
}

async function* errorStream(): AsyncGenerator<unknown> {
    throw new Error('cpu stream failed');
}

function scope(): WorkerScope {
    const value: WorkerScope = {
        location: {href: 'chrome-extension://test/offscreen.html'},
        postMessage: vi.fn(),
    };
    (globalThis as unknown as {self: WorkerScope}).self = value;
    return value;
}

async function start() {
    vi.resetModules();
    const workerScope = scope();
    const worker = await import('@/src/features/local-tts/offscreen/tts.worker');
    worker.startLocalTtsWorker();
    return workerScope;
}

async function send(workerScope: WorkerScope, request: Record<string, unknown>, messageCount: number) {
    workerScope.onmessage?.({data: request} as MessageEvent);
    await vi.waitFor(() => expect(workerScope.postMessage).toHaveBeenCalledTimes(messageCount));
    return workerScope.postMessage.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

beforeEach(() => {
    vi.stubGlobal('WebAssembly', {...WebAssembly, Suspending: function () {}, promising: function () {}});
    mocks.probeWebGpu.mockReset();
    mocks.probeWebGpu.mockResolvedValue({available: true, info: 'test-gpu'});
    mocks.fromPretrained.mockReset();
    mocks.withCompressedWasmBinary.mockClear();
    mocks.resolveWasmPaths.mockReset();
    mocks.paceLocalInference.mockClear().mockImplementation((operation: () => Promise<unknown>) => operation());
    mocks.paceLocalInitialization.mockClear().mockImplementation((operation: () => Promise<unknown>) => operation());
    mocks.localHighThroughputWasmThreads.mockReset();
});

describe('local TTS worker audio and timing integrity', () => {
    it('maps repeated sentence text to original character offsets and cumulative encoded chunk durations', async () => {
        const text = 'Repeat.  Repeat. 你好。';
        const sampleRate = 8_000;
        const cpuModel = modelFrom(async function* () {
            // 无法匹配的文本与缺失文本仍贡献真实音频时长，但不能虚构字符位置。
            yield {text: 'not in source', audio: {audio: new Float32Array(4_000).fill(0.125), sampling_rate: sampleRate}};
            yield {text: 'Repeat.', audio: {audio: new Float32Array(8_000).fill(0.25), sampling_rate: sampleRate}};
            yield {audio: {audio: [new Float32Array(2_000).fill(0.5), new Float32Array(2_000).fill(-0.5)], sampling_rate: sampleRate}};
            yield {text: 'Repeat.', audio: {audio: new Float32Array(12_000).fill(0.75), sampling_rate: sampleRate}};
            yield {text: '你好。', audio: {audio: new Float32Array(4_000).fill(1), sampling_rate: sampleRate}};
        });
        mocks.fromPretrained.mockResolvedValue(cpuModel);
        const workerScope = await start();
        const response = await send(workerScope, {
            requestId: 20, type: 'synthesize', device: 'wasm', text, voice: 'zf_001', speed: 1,
        }, 1);
        expect(response).toMatchObject({requestId: 20, success: true, backend: 'wasm', samplingRate: sampleRate});
        expect(response.timings).toEqual([
            {startChar: 0, endChar: 7, startTime: 0.5, endTime: 1.5},
            {startChar: 9, endChar: 16, startTime: 2, endTime: 3.5},
            {startChar: 17, endChar: 20, startTime: 3.5, endTime: 4},
        ]);
        expect(cpuModel.stream).toHaveBeenCalledWith(text, {voice: 'zf_001', speed: 1, maxChunkLength: 180});
        const audio = response.audio as ArrayBuffer;
        expect(audio).toBeInstanceOf(ArrayBuffer);
        const wav = new DataView(audio);
        expect(wav.getUint32(24, true)).toBe(sampleRate);
        expect(wav.getUint32(40, true)).toBe(32_000 * 2);
        expect(audio.byteLength).toBe(44 + 32_000 * 2);
        expect(wav.getUint32(40, true) / (sampleRate * 2)).toBe(4);
        expect(wav.getInt16(44, true)).toBe(4096);
        expect(wav.getInt16(44 + 4_000 * 2, true)).toBe(8192);
        expect(wav.getInt16(44 + 14_000 * 2, true)).toBe(-16384);
        expect(wav.getInt16(audio.byteLength - 2, true)).toBe(32767);
        expect(workerScope.postMessage).toHaveBeenCalledWith(response, [audio]);
    });

    it('keeps legacy chunks without text playable and returns no fabricated timings', async () => {
        mocks.fromPretrained.mockResolvedValue(modelFrom(() => audioChunks([0.5, -0.5])));
        const workerScope = await start();
        const response = await send(workerScope, {requestId: 21, type: 'synthesize', device: 'wasm', text: 'Legacy audio'}, 1);
        expect(response).toMatchObject({requestId: 21, success: true, samplingRate: 24_000, timings: []});
        const wav = new DataView(response.audio as ArrayBuffer);
        expect(wav.getUint32(40, true)).toBe(4);
        expect(wav.getInt16(44, true)).toBe(16384);
        expect(wav.getInt16(46, true)).toBe(-16384);
    });

    it.each(['webgpu', 'wasm'] as const)('rejects nonzero %s samples that all round to zero in PCM16', async device => {
        const samples = [0.000_001, -0.000_001, 0.000_01, -0.000_01];
        expect(samples.every(sample => sample !== 0)).toBe(true);
        const dispose = vi.fn();
        const model = modelFrom(() => audioChunks(samples), dispose);
        mocks.fromPretrained.mockResolvedValue(model);
        const workerScope = await start();
        const response = await send(workerScope, {
            requestId: 22, type: 'synthesize', text: 'Sub-PCM signal', ...(device === 'wasm' ? {device} : {}),
        }, 1);
        expect(response).toMatchObject({requestId: 22, success: false, error: '本地 TTS 生成了静音音频'});
        expect(response).not.toHaveProperty('audio');
        expect(response).not.toHaveProperty('timings');
        expect(response.retryWithCpu).toBe(device === 'webgpu' ? true : undefined);
        expect(dispose).toHaveBeenCalledTimes(device === 'webgpu' ? 1 : 0);
        expect(model.stream).toHaveBeenCalledOnce();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();
        expect(workerScope.postMessage.mock.calls[0]).toHaveLength(1);
    });

    it('accepts a real nonzero PCM16 signal alongside samples that round to zero', async () => {
        mocks.fromPretrained.mockResolvedValue(modelFrom(() => audioChunks([0.000_01, -0.000_01, 0.000_02, -0.000_02])));
        const workerScope = await start();
        const response = await send(workerScope, {requestId: 23, type: 'synthesize', device: 'wasm', text: 'One PCM step'}, 1);
        expect(response.success).toBe(true);
        const wav = new DataView(response.audio as ArrayBuffer);
        expect([44, 46, 48, 50].map(offset => wav.getInt16(offset, true))).toEqual([0, 0, 1, -1]);
    });

    it.each([0, -24_000, 24_000.5, 0x8000_0000, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
        'rejects invalid sampling rate %s without returning WAV or timings', async sampleRate => {
            mocks.fromPretrained.mockResolvedValue(modelFrom(() => audioChunks([0.5], sampleRate)));
            const workerScope = await start();
            const response = await send(workerScope, {requestId: 24, type: 'synthesize', device: 'wasm', text: 'Bad sampling rate'}, 1);
            expect(response).toEqual({requestId: 24, success: false, error: '本地 TTS 音频采样率无效或不一致'});
            expect(workerScope.postMessage.mock.calls[0]).toHaveLength(1);
        },
    );

    it.each(['webgpu', 'wasm'] as const)('rejects inconsistent %s chunk rates and discards partial audio', async device => {
        const dispose = vi.fn();
        const model = modelFrom(async function* () {
            yield {text: 'First.', audio: {audio: new Float32Array([0.5]), sampling_rate: 24_000}};
            yield {text: 'Second.', audio: {audio: new Float32Array([0.5]), sampling_rate: 16_000}};
        }, dispose);
        mocks.fromPretrained.mockResolvedValue(model);
        const workerScope = await start();
        const response = await send(workerScope, {
            requestId: 25, type: 'synthesize', text: 'First. Second.', ...(device === 'wasm' ? {device} : {}),
        }, 1);
        expect(response).toMatchObject({requestId: 25, success: false, error: '本地 TTS 音频采样率无效或不一致'});
        expect(response).not.toHaveProperty('audio');
        expect(response).not.toHaveProperty('timings');
        expect(response.retryWithCpu).toBe(device === 'webgpu' ? true : undefined);
        expect(dispose).toHaveBeenCalledTimes(device === 'webgpu' ? 1 : 0);
        expect(workerScope.postMessage.mock.calls[0]).toHaveLength(1);
    });
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllGlobals();
    delete (globalThis as unknown as {self?: WorkerScope}).self;
});

describe('local TTS worker device fallback', () => {
    it('loads model and voice bytes from qualified mirror caches through the actual SDK fetch port', async () => {
        const pinned = getLocalTtsModelFileUrl('config.json');
        const voice = getLocalTtsVoiceCacheUrl('zf_001');
        const modelCache = new Map([[pinned, new Response('model-bytes', {
            headers: {'X-FluentRead-Model-Source': pinned.replace('https://huggingface.co/', 'https://hf-mirror.net/')},
        })]]);
        const voiceCache = new Map([[voice, new Response('voice-bytes', {
            headers: {'X-FluentRead-Model-Source': voice.replace('https://huggingface.co/', 'https://hf-mirror.com/')},
        })]]);
        const open = vi.fn(async (name: string) => ({
            match: async (url: string) => (name === LOCAL_TTS_MODEL_CACHE_NAME ? modelCache : voiceCache).get(url)?.clone(),
        }));
        vi.stubGlobal('caches', {open});
        const nativeFetch = vi.fn(async () => { throw new Error('Model inference must remain offline'); });
        vi.stubGlobal('fetch', nativeFetch);
        const consumed: string[] = [];
        mocks.fromPretrained.mockImplementation(async () => {
            const {env} = await import('@huggingface/transformers-kokoro');
            consumed.push(await (await env.fetch(getLocalTtsModelLoaderUrl('config.json'))).text());
            consumed.push(await (await env.fetch(voice)).text());
            return modelFrom(() => audioChunks([0.5]));
        });
        const workerScope = await start();
        const response = await send(workerScope, {requestId: 30, type: 'prepare', device: 'wasm'}, 1);
        expect(response).toMatchObject({requestId: 30, success: true, backend: 'wasm'});
        expect(consumed).toEqual(['model-bytes', 'voice-bytes']);
        expect(open.mock.calls.map(([name]) => name)).toEqual([LOCAL_TTS_MODEL_CACHE_NAME, LOCAL_TTS_VOICE_CACHE_NAME]);
        expect(nativeFetch).not.toHaveBeenCalled();
    });

    it('rejects an unmarked main alias through the public prepare message without falling through to network', async () => {
        const loader = getLocalTtsModelLoaderUrl('config.json');
        vi.stubGlobal('caches', {open: vi.fn(async () => ({
            match: async (url: string) => url === loader ? new Response('unknown-version') : undefined,
        }))});
        const nativeFetch = vi.fn(async () => { throw new Error('No implicit download allowed'); });
        vi.stubGlobal('fetch', nativeFetch);
        mocks.fromPretrained.mockImplementation(async () => {
            const {env} = await import('@huggingface/transformers-kokoro');
            await env.fetch(loader);
            return modelFrom(() => audioChunks([0.5]));
        });
        const workerScope = await start();
        const response = await send(workerScope, {requestId: 31, type: 'prepare', device: 'wasm'}, 1);
        expect(response).toMatchObject({requestId: 31, success: false, error: `本地 TTS 缓存缺少模型文件：${loader}`});
        expect(response).not.toHaveProperty('retryWithCpu');
        expect(nativeFetch).not.toHaveBeenCalled();
    });

    it('prefers WebGPU and reports initialization failure for a fresh CPU worker', async () => {
        mocks.fromPretrained.mockRejectedValueOnce(new Error('webgpu init failed'));
        const workerScope = await start();

        const response = await send(workerScope, {requestId: 1, type: 'prepare'}, 1);
        expect(response).toMatchObject({requestId: 1, success: false, retryWithCpu: true});
        expect(response.error).toBe('webgpu init failed');
        expect(mocks.fromPretrained.mock.calls.map(([_, options]) => options.device)).toEqual(['webgpu']);
        expect(mocks.probeWebGpu).toHaveBeenCalledOnce();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();
    });

    it('discards partial GPU audio, releases the GPU model, and reports a fresh CPU retry hint', async () => {
        const gpuDispose = vi.fn();
        const gpuModel = modelFrom(audioThenError, gpuDispose);
        mocks.fromPretrained.mockResolvedValueOnce(gpuModel);
        const workerScope = await start();

        const response = await send(workerScope, {
            requestId: 3,
            type: 'synthesize',
            text: 'first sentence. second sentence.',
            voice: 'zf_001',
            speed: 1,
        }, 1);

        expect(response).toMatchObject({requestId: 3, success: false, retryWithCpu: true});
        expect(gpuModel.stream).toHaveBeenCalledOnce();
        expect(gpuModel.stream.mock.calls[0][0]).toBe('first sentence. second sentence.');
        expect(gpuDispose).toHaveBeenCalledOnce();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();

        const wasmModel = modelFrom(() => audioChunks([0.5]));
        mocks.fromPretrained.mockReset().mockResolvedValue(wasmModel);
        const cpuWorkerScope = await start();
        const recovered = await send(cpuWorkerScope, {
            requestId: 4,
            type: 'synthesize',
            device: 'wasm',
            text: 'first sentence. second sentence.',
            voice: 'zf_001',
            speed: 1,
        }, 1);
        expect(recovered).toMatchObject({requestId: 4, success: true, backend: 'wasm'});
        expect(wasmModel.stream).toHaveBeenCalledOnce();
        expect(wasmModel.stream.mock.calls[0][0]).toBe('first sentence. second sentence.');
    });

    it('treats NaN GPU audio as an inference failure and reports a fresh CPU retry hint', async () => {
        const gpuDispose = vi.fn();
        const gpuModel = modelFrom(() => audioChunks([Number.NaN]), gpuDispose);
        mocks.fromPretrained.mockResolvedValueOnce(gpuModel);
        const workerScope = await start();

        const response = await send(workerScope, {requestId: 10, type: 'synthesize', text: 'NaN audio'}, 1);
        expect(response).toMatchObject({requestId: 10, success: false, retryWithCpu: true});
        expect(response.error).toContain('本地 TTS 生成了无效音频');
        expect(gpuDispose).toHaveBeenCalledOnce();
        expect(gpuModel.stream).toHaveBeenCalledOnce();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();
    });

    it('rejects silent CPU audio without retrying or emitting a WAV', async () => {
        mocks.probeWebGpu.mockResolvedValue({available: false, info: ''});
        const cpuModel = modelFrom(() => audioChunks([0, -0, 0]));
        mocks.fromPretrained.mockResolvedValue(cpuModel);
        const workerScope = await start();

        const response = await send(workerScope, {requestId: 11, type: 'synthesize', text: 'silent audio'}, 1);
        expect(response).toMatchObject({requestId: 11, success: false, error: '本地 TTS 生成了静音音频'});
        expect(cpuModel.stream).toHaveBeenCalledOnce();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();
    });

    it('rejects non-finite CPU audio without retrying', async () => {
        mocks.probeWebGpu.mockResolvedValue({available: false, info: ''});
        const cpuModel = modelFrom(() => audioChunks([Number.NaN, 0.2]));
        mocks.fromPretrained.mockResolvedValue(cpuModel);
        const workerScope = await start();

        const response = await send(workerScope, {requestId: 12, type: 'synthesize', text: 'invalid audio'}, 1);
        expect(response).toMatchObject({requestId: 12, success: false});
        expect(response.error).toContain('本地 TTS 生成了无效音频');
        expect(cpuModel.stream).toHaveBeenCalledOnce();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();
    });

    it('does not retry a pure CPU stream error or damage the serial queue', async () => {
        mocks.probeWebGpu.mockResolvedValue({available: false, info: ''});
        const cpuModel = modelFrom(errorStream);
        mocks.fromPretrained.mockResolvedValue(cpuModel);
        const workerScope = await start();

        const failed = await send(workerScope, {requestId: 5, type: 'synthesize', text: 'CPU only'}, 1);
        expect(failed).toMatchObject({requestId: 5, success: false, error: 'cpu stream failed'});
        expect(cpuModel.stream).toHaveBeenCalledOnce();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();

        const prepared = await send(workerScope, {requestId: 6, type: 'prepare'}, 2);
        expect(prepared).toMatchObject({requestId: 6, success: true, backend: 'wasm'});
    });

    it('honors an internal WASM request by releasing GPU and locking the worker to CPU', async () => {
        const gpuDispose = vi.fn();
        const gpuModel = modelFrom(() => audioChunks([0.1]), gpuDispose);
        const wasmModel = modelFrom(() => audioChunks([0.2]));
        mocks.fromPretrained
            .mockResolvedValueOnce(gpuModel)
            .mockResolvedValueOnce(wasmModel);
        const workerScope = await start();

        await send(workerScope, {requestId: 7, type: 'prepare'}, 1);
        const forced = await send(workerScope, {requestId: 8, type: 'prepare', device: 'wasm'}, 2);
        expect(forced).toMatchObject({requestId: 8, success: true, backend: 'wasm'});
        expect(gpuDispose).toHaveBeenCalledOnce();

        await send(workerScope, {requestId: 9, type: 'prepare'}, 3);
        expect(mocks.fromPretrained.mock.calls.map(([_, options]) => options.device)).toEqual(['webgpu', 'wasm']);
    });

    it('preserves WebGPU availability when prepare or synthesis hits a local TTS cache miss', async () => {
        const gpuDispose = vi.fn();
        const gpuModel = modelFrom(async function* () {
            throw new Error('本地 TTS 缓存缺少模型文件：https://huggingface.co/onnx-community/Kokoro-82M-v1.1-zh-ONNX/resolve/main/voices/zf_002.bin');
        }, gpuDispose);
        const healthyModel = modelFrom(() => audioChunks([0.4]), gpuDispose);
        mocks.fromPretrained
            .mockRejectedValueOnce(new Error('本地 TTS 缓存缺少模型文件：config.json'))
            .mockRejectedValueOnce(new Error('wrapper', {cause: new Error('本地 TTS 缓存不可用')}))
            .mockResolvedValueOnce(gpuModel);

        const workerScope = await start();
        const miss1 = await send(workerScope, {requestId: 40, type: 'prepare'}, 1);
        expect(miss1).toMatchObject({requestId: 40, success: false, error: expect.stringContaining('本地 TTS 缓存')});
        expect(miss1).not.toHaveProperty('retryWithCpu');

        const miss2 = await send(workerScope, {requestId: 41, type: 'prepare'}, 2);
        expect(miss2).toMatchObject({requestId: 41, success: false, error: 'wrapper'});
        expect(miss2).not.toHaveProperty('retryWithCpu');

        // 缓存补齐后仍然使用 WebGPU，未被误判为 GPU 不可用。
        const ready = await send(workerScope, {requestId: 42, type: 'prepare'}, 3);
        expect(ready).toMatchObject({requestId: 42, success: true, backend: 'webgpu'});
        expect(mocks.fromPretrained.mock.calls.map(([_, options]) => options.device)).toEqual(['webgpu', 'webgpu', 'webgpu']);

        // 合成阶段缺少音色缓存也不得销毁健康 GPU 模型或触发 retryWithCpu。
        const voiceMiss = await send(workerScope, {requestId: 43, type: 'synthesize', text: '测试', voice: 'zf_002'}, 4);
        expect(voiceMiss).toMatchObject({requestId: 43, success: false, error: expect.stringContaining('本地 TTS 缓存')});
        expect(voiceMiss).not.toHaveProperty('retryWithCpu');
        expect(gpuDispose).not.toHaveBeenCalled();

        // 切换到已缓存音色可继续复用同一个 WebGPU 会话。
        gpuModel.stream.mockImplementationOnce(() => audioChunks([0.4]));
        const recovered = await send(workerScope, {requestId: 44, type: 'synthesize', text: '测试', voice: 'zf_001'}, 5);
        expect(recovered).toMatchObject({requestId: 44, success: true, backend: 'webgpu'});
        expect(healthyModel.stream).not.toHaveBeenCalled();
        // 原始 .wasm 直接走流式编译，不调用 withCompressedWasmBinary。
        expect(mocks.withCompressedWasmBinary).not.toHaveBeenCalled();

        // 若资产为 .gz，仍走 withCompressedWasmBinary。
        mocks.resolveWasmPaths.mockImplementation(() => ({
            mjs: 'chrome-extension://test/fluent-read-ai/ort-wasm.mjs',
            wasm: 'chrome-extension://test/fluent-read-ai/ort-wasm.wasm.gz',
        }));
        mocks.fromPretrained.mockResolvedValueOnce(healthyModel);
        const gzScope = await start();
        const gzReady = await send(gzScope, {requestId: 45, type: 'prepare'}, 1);
        expect(gzReady).toMatchObject({requestId: 45, success: true, backend: 'webgpu'});
        expect(mocks.withCompressedWasmBinary).toHaveBeenCalledOnce();
    });

    it('handles out-of-band cancel for active, queued, and unknown requests while preserving warm GPU session', async () => {
        const gpuDispose = vi.fn();
        const streamReturned = vi.fn();
        let releaseFirstChunk!: () => void;
        const waitFirstChunk = new Promise<void>(resolve => { releaseFirstChunk = resolve; });
        const gpuModel = modelFrom(async function* () {
            try {
                yield {text: 'chunk-1.', audio: {audio: new Float32Array([0.5]), sampling_rate: 24_000}};
                await waitFirstChunk;
                yield {text: 'chunk-2.', audio: {audio: new Float32Array([0.5]), sampling_rate: 24_000}};
            } finally {
                streamReturned();
                throw new Error('cleanup failed');
            }
        }, gpuDispose);
        mocks.fromPretrained.mockResolvedValue(gpuModel);
        const workerScope = await start();

        await send(workerScope, {requestId: 50, type: 'prepare'}, 1);
        workerScope.onmessage?.({data: {requestId: 999, type: 'cancel'}} as MessageEvent);

        workerScope.onmessage?.({data: {requestId: 51, type: 'synthesize', text: 'chunk-1. chunk-2.', voice: 'zf_001'}} as MessageEvent);
        workerScope.onmessage?.({data: {requestId: 52, type: 'synthesize', text: 'queued-text', voice: 'zf_001'}} as MessageEvent);
        await vi.waitFor(() => expect(gpuModel.stream).toHaveBeenCalledTimes(1));
        workerScope.onmessage?.({data: {requestId: 51, type: 'cancel'}} as MessageEvent);
        workerScope.onmessage?.({data: {requestId: 52, type: 'cancel'}} as MessageEvent);
        releaseFirstChunk();

        await vi.waitFor(() => expect(workerScope.postMessage).toHaveBeenCalledTimes(3));
        expect(workerScope.postMessage.mock.calls[1][0]).toMatchObject({requestId: 51, success: false, cancelled: true});
        expect(workerScope.postMessage.mock.calls[2][0]).toMatchObject({requestId: 52, success: false, cancelled: true});
        expect(streamReturned).toHaveBeenCalledOnce();
        expect(gpuDispose).not.toHaveBeenCalled();
        expect(mocks.fromPretrained).toHaveBeenCalledOnce();

        const disposed = await send(workerScope, {requestId: 53, type: 'dispose'}, 4);
        expect(disposed).toEqual({requestId: 53, success: true});
        expect(gpuDispose).toHaveBeenCalledOnce();
    });

    it('skips initialization rest on WebGPU and skips inference rest only on the first WASM chunk', async () => {
        const originalCores = Object.getOwnPropertyDescriptor(globalThis.navigator, 'hardwareConcurrency');
        const setCores = (value: number) => {
            Object.defineProperty(globalThis.navigator, 'hardwareConcurrency', {
                value,
                configurable: true,
            });
        };
        try {
            const gpuModel = modelFrom(() => audioChunks([0.5]));
            mocks.fromPretrained.mockResolvedValueOnce(gpuModel);
            const gpuScope = await start();
            await send(gpuScope, {requestId: 60, type: 'prepare'}, 1);
            expect(mocks.paceLocalInitialization).toHaveBeenCalledWith(expect.any(Function), {skipRest: true});

            // 低核 CPU（4 核）后续块不设置 maxRestMs 封顶，保留保守节流策略。
            setCores(4);
            mocks.paceLocalInitialization.mockClear();
            mocks.paceLocalInference.mockClear();
            const wasmModel = modelFrom(async function* () {
                yield {text: 'One.', audio: {audio: new Float32Array([0.5, -1.5, 1.5]), sampling_rate: 24_000}};
                yield {text: 'Two.', audio: {audio: new Float32Array([0.25]), sampling_rate: 24_000}};
            });
            mocks.fromPretrained.mockResolvedValueOnce(wasmModel);
            const wasmScope = await start();
            const response = await send(wasmScope, {requestId: 61, type: 'synthesize', device: 'wasm', text: 'One. Two.'}, 1);
            expect(response.success).toBe(true);
            expect(mocks.paceLocalInitialization).toHaveBeenCalledWith(expect.any(Function), {maxRestMs: 48});
            expect(mocks.paceLocalInference.mock.calls[0][1]).toEqual({skipRest: true});
            expect(mocks.paceLocalInference.mock.calls[1][1]).toEqual({maxRestMs: 48});
            const wav = new DataView(response.audio as ArrayBuffer);
            expect(wav.getInt16(46, true)).toBe(-32768);
            expect(wav.getInt16(48, true)).toBe(32767);

            // >=6 核 CPU 后续块使用 16ms 协作让出上限。
            setCores(8);
            mocks.paceLocalInference.mockClear();
            const multiCoreModel = modelFrom(async function* () {
                yield {text: 'One.', audio: {audio: new Float32Array([0.5]), sampling_rate: 24_000}};
                yield {text: 'Two.', audio: {audio: new Float32Array([0.25]), sampling_rate: 24_000}};
            });
            mocks.fromPretrained.mockResolvedValueOnce(multiCoreModel);
            const multiCoreScope = await start();
            const multiCoreRes = await send(multiCoreScope, {requestId: 62, type: 'synthesize', device: 'wasm', text: 'One. Two.'}, 1);
            expect(multiCoreRes.success).toBe(true);
            expect(mocks.paceLocalInference.mock.calls[0][1]).toEqual({skipRest: true});
            expect(mocks.paceLocalInference.mock.calls[1][1]).toEqual({maxRestMs: 16});
        } finally {
            if (originalCores) Object.defineProperty(globalThis.navigator, 'hardwareConcurrency', originalCores);
            else delete (globalThis.navigator as {hardwareConcurrency?: number}).hardwareConcurrency;
        }
    });

    it('encodes identical WAV bytes on little-endian bulk path and big-endian DataView fallback, and reuses/recovers cache handles', async () => {
        const workerMod = await import('@/src/features/local-tts/offscreen/tts.worker');
        const c1 = new Int16Array([0, 1, -1, 16384, -16384, 32767, -32768]);
        const c2 = new Int16Array([4096, -4096]);
        const fastWav = new Uint8Array(workerMod.encodePcm16Wav([c1, c2], c1.length + c2.length, 24_000, true));
        const fallbackWav = new Uint8Array(workerMod.encodePcm16Wav([c1, c2], c1.length + c2.length, 24_000, false));
        expect(fastWav).toEqual(fallbackWav);

        const pinned = getLocalTtsModelFileUrl('config.json');
        const pinnedTok = getLocalTtsModelFileUrl('tokenizer.json');
        const entries = new Map([
            [pinned, new Response('cfg')],
            [pinnedTok, new Response('tok')],
        ]);
        const open = vi.fn()
            .mockRejectedValueOnce(new Error('transient open failure'))
            .mockResolvedValue({match: async (url: string) => entries.get(url)?.clone()});
        vi.stubGlobal('caches', {open});
        mocks.fromPretrained.mockImplementationOnce(async () => {
            const {env} = await import('@huggingface/transformers-kokoro');
            await expect(env.fetch(pinned)).rejects.toThrow('transient open failure');
            expect(await (await env.fetch(pinned)).text()).toBe('cfg');
            expect(await (await env.fetch(pinnedTok)).text()).toBe('tok');
            return modelFrom(() => audioChunks([0.5]));
        });
        const workerScope = await start();
        const ready = await send(workerScope, {requestId: 70, type: 'prepare', device: 'wasm'}, 1);
        expect(ready).toMatchObject({requestId: 70, success: true, backend: 'wasm'});
        expect(open).toHaveBeenCalledTimes(2);
    });

    it('splits adaptive first chunk at sentence/clause boundaries and streams progressive WAV chunks', async () => {
        const workerMod = await import('@/src/features/local-tts/offscreen/tts.worker');
        expect(workerMod.splitAdaptiveFirstChunk('Short sentence.')).toEqual(['Short sentence.']);
        const longSentence = '这是第一句非常清晰的中文内容！”后面紧跟着第二句非常长非常长的段落，用来验证超过七十二个字符时会先切出首句以降低首音延迟，同时确保整段文字长度远超七十二个字符阈值。';
        const splitSentence = workerMod.splitAdaptiveFirstChunk(longSentence);
        expect(splitSentence).toHaveLength(2);
        expect(splitSentence[0]).toBe('这是第一句非常清晰的中文内容！”');

        const longClause = '当这一长段中文没有提前出现句号但是中间有逗号分隔时，后续内容依然很长很长用来触发从句边界切分并保留自然语调和停顿效果，同时保证总字符数远超过七十二字。';
        const splitClause = workerMod.splitAdaptiveFirstChunk(longClause);
        expect(splitClause).toHaveLength(2);
        expect(splitClause[0].endsWith('，')).toBe(true);

        const noPunct = 'a'.repeat(100);
        expect(workerMod.splitAdaptiveFirstChunk(noPunct)).toEqual([noPunct]);

        let releaseSecond!: () => void;
        const waitSecond = new Promise<void>(resolve => { releaseSecond = resolve; });
        const model = modelFrom(async function* (segText?: string) {
            if (segText === splitSentence[0]) {
                yield {text: splitSentence[0], audio: {audio: new Float32Array([0.5, -0.5]), sampling_rate: 24_000}};
                return;
            }
            await waitSecond;
            yield {text: splitSentence[1], audio: {audio: new Float32Array([0.25, -0.25]), sampling_rate: 24_000}};
        });
        mocks.fromPretrained.mockResolvedValueOnce(model);
        const workerScope = await start();
        workerScope.onmessage?.({
            data: {requestId: 80, type: 'synthesize', device: 'wasm', text: longSentence, voice: 'zf_001', speed: 1, stream: true},
        } as MessageEvent);
        await vi.waitFor(() => expect(workerScope.postMessage).toHaveBeenCalledTimes(1));
        const firstMsg = workerScope.postMessage.mock.calls[0][0] as Record<string, unknown>;
        expect(firstMsg).toMatchObject({requestId: 80, success: true, chunk: true, chunkIndex: 0, samplingRate: 24_000, backend: 'wasm'});
        expect(firstMsg.audio).toBeInstanceOf(ArrayBuffer);

        releaseSecond();
        await vi.waitFor(() => expect(workerScope.postMessage).toHaveBeenCalledTimes(3));
        expect(workerScope.postMessage.mock.calls[1][0]).toMatchObject({requestId: 80, success: true, chunk: true, chunkIndex: 1});
        expect(workerScope.postMessage.mock.calls[2][0]).toMatchObject({requestId: 80, success: true, done: true, samplingRate: 24_000});

        const gpuDispose = vi.fn();
        const gpuFailAfterChunk = modelFrom(audioThenError, gpuDispose);
        mocks.fromPretrained.mockResolvedValueOnce(gpuFailAfterChunk);
        const gpuScope = await start();
        gpuScope.onmessage?.({
            data: {requestId: 81, type: 'synthesize', text: 'First. Second.', voice: 'zf_001', stream: true},
        } as MessageEvent);
        await vi.waitFor(() => expect(gpuScope.postMessage).toHaveBeenCalledTimes(2));
        expect(gpuScope.postMessage.mock.calls[0][0]).toMatchObject({requestId: 81, success: true, chunk: true, chunkIndex: 0});
        expect(gpuScope.postMessage.mock.calls[1][0]).toMatchObject({requestId: 81, success: false, error: 'webgpu stream failed'});
        expect(gpuScope.postMessage.mock.calls[1][0]).not.toHaveProperty('retryWithCpu');
        expect(gpuDispose).toHaveBeenCalledOnce();

        const gpuNan = modelFrom(() => audioChunks([Number.NaN]));
        mocks.fromPretrained.mockResolvedValueOnce(gpuNan);
        const nanScope = await start();
        const nanRes = await send(nanScope, {requestId: 82, type: 'synthesize', text: 'bad', stream: true}, 1);
        expect(nanRes).toMatchObject({requestId: 82, success: false, retryWithCpu: true});
    });

    it('uses cooperative 16ms pacer cap on >=6 cores, skips rest on chunk 0, and avoids cloning owned full-buffer stream PCM while slicing subarrays', async () => {
        vi.stubGlobal('navigator', {hardwareConcurrency: 8, deviceMemory: 8});
        vi.stubGlobal('crossOriginIsolated', true);
        vi.stubGlobal('SharedArrayBuffer', ArrayBuffer);
        const backing = new Float32Array([0.125, 0.25, 0.5, 0.75]);
        const owned = new Float32Array([0.5, -0.5]);
        const sub = backing.subarray(1, 3);
        const ownedBuf = owned.buffer;
        const subBuf = sub.buffer;
        const model = modelFrom(async function* () {
            yield {text: 'First.', audio: {audio: owned, sampling_rate: 24_000}};
            yield {text: 'Second.', audio: {audio: sub, sampling_rate: 24_000}};
        });
        mocks.fromPretrained.mockResolvedValueOnce(model);
        const workerScope = await start();
        workerScope.onmessage?.({
            data: {requestId: 90, type: 'synthesize-stream', device: 'wasm', text: 'First. Second.', voice: 'zf_001', speed: 1, immediateFirstChunk: true},
        } as MessageEvent);
        await vi.waitFor(() => expect(workerScope.postMessage).toHaveBeenCalledTimes(3));
        expect(mocks.paceLocalInitialization).toHaveBeenCalledWith(expect.any(Function), {maxRestMs: 16});
        expect(mocks.paceLocalInference.mock.calls[0][1]).toEqual({skipRest: true});
        expect(mocks.paceLocalInference.mock.calls[1][1]).toEqual({maxRestMs: 16});
        const chunk0 = workerScope.postMessage.mock.calls[0][0] as {pcm: Float32Array};
        const chunk1 = workerScope.postMessage.mock.calls[1][0] as {pcm: Float32Array};
        expect(chunk0.pcm.buffer).toBe(ownedBuf);
        expect(chunk1.pcm.buffer).not.toBe(subBuf);
        expect(Array.from(chunk1.pcm)).toEqual([0.25, 0.5]);
    });

    it('uses high-throughput WASM threads on multicore isolated devices', async () => {
        mocks.localHighThroughputWasmThreads.mockReturnValue(4);
        const {env} = await import('@huggingface/transformers-kokoro');
        mocks.probeWebGpu.mockResolvedValueOnce({available: false, info: ''});
        mocks.fromPretrained.mockResolvedValueOnce(modelFrom(() => audioChunks([0.5])));
        const workerScope = await start();
        const ready = await send(workerScope, {requestId: 91, type: 'prepare'}, 1);
        expect(ready).toMatchObject({requestId: 91, success: true, backend: 'wasm'});
        expect(mocks.localHighThroughputWasmThreads).toHaveBeenCalled();
        expect(env.backends.onnx.wasm?.numThreads).toBe(4);
    });

    it('splits adaptive first chunk in synthesize-stream with skipRest on chunk 0 only', async () => {
        vi.stubGlobal('navigator', {hardwareConcurrency: 8});
        const longSentence = '这是第一句非常清晰的中文内容！”后面紧跟着第二句非常长非常长的段落，用来验证流式朗读超过七十二个字符时会先切出首句以降低首音延迟，同时确保整段文字长度远超七十二个字符阈值。';
        const workerMod = await import('@/src/features/local-tts/offscreen/tts.worker');
        const [firstPart, secondPart] = workerMod.splitAdaptiveFirstChunk(longSentence);
        expect(secondPart).toBeTruthy();

        const model = modelFrom(async function* (segText?: string) {
            if (segText === firstPart) {
                yield {text: firstPart, audio: {audio: new Float32Array([0.5, -0.5]), sampling_rate: 24_000}};
                return;
            }
            yield {text: secondPart, audio: {audio: new Float32Array([0.25, -0.25]), sampling_rate: 24_000}};
        });
        mocks.fromPretrained.mockResolvedValueOnce(model);
        const workerScope = await start();
        workerScope.onmessage?.({
            data: {requestId: 92, type: 'synthesize-stream', device: 'wasm', text: longSentence, voice: 'zf_001', speed: 1, immediateFirstChunk: true},
        } as MessageEvent);
        await vi.waitFor(() => expect(workerScope.postMessage).toHaveBeenCalledTimes(3));
        expect(model.stream).toHaveBeenNthCalledWith(1, firstPart, {voice: 'zf_001', speed: 1, maxChunkLength: 88});
        expect(model.stream).toHaveBeenNthCalledWith(2, secondPart, {voice: 'zf_001', speed: 1, maxChunkLength: 180});
        expect(mocks.paceLocalInference.mock.calls[0][1]).toEqual({skipRest: true});
        expect(mocks.paceLocalInference.mock.calls[1][1]).toEqual({maxRestMs: 16});
        expect(mocks.paceLocalInference.mock.calls[2][1]).toEqual({maxRestMs: 16});
    });

    it('caches validated voice .bin bytes in worker memory with bounded LRU eviction', async () => {
        const match = vi.fn(async (url: string) => new Response(`bytes:${url}`, {
            headers: {'X-FluentRead-Model-Source': url},
        }));
        vi.stubGlobal('caches', {open: vi.fn(async () => ({match}))});
        mocks.fromPretrained.mockImplementationOnce(async () => {
            const {env} = await import('@huggingface/transformers-kokoro');
            const v0 = getLocalTtsVoiceCacheUrl('v0');
            expect(await (await env.fetch(v0)).text()).toBe(`bytes:${v0}`);
            expect(await (await env.fetch(v0)).text()).toBe(`bytes:${v0}`);
            expect(match).toHaveBeenCalledTimes(1);

            for (let index = 1; index <= 16; index += 1) {
                const url = getLocalTtsVoiceCacheUrl(`v${index}`);
                expect(await (await env.fetch(url)).text()).toBe(`bytes:${url}`);
            }
            expect(match).toHaveBeenCalledTimes(17);

            // v0 was evicted at capacity 16 so it misses memory cache and calls cache.match again.
            expect(await (await env.fetch(v0)).text()).toBe(`bytes:${v0}`);
            expect(match).toHaveBeenCalledTimes(18);
            // v16 is still resident in memory cache.
            const v16 = getLocalTtsVoiceCacheUrl('v16');
            expect(await (await env.fetch(v16)).text()).toBe(`bytes:${v16}`);
            expect(match).toHaveBeenCalledTimes(18);
            return modelFrom(() => audioChunks([0.5]));
        });
        const workerScope = await start();
        const ready = await send(workerScope, {requestId: 93, type: 'prepare', device: 'wasm'}, 1);
        expect(ready).toMatchObject({requestId: 93, success: true, backend: 'wasm'});
    });

    it('caches phrase/chunk phonemes in bounded 512-entry LRU and bypasses model.stream on repeat', async () => {
        mocks.probeWebGpu.mockResolvedValue({available: false});
        const tokenizer = vi.fn((phonemes: string) => ({input_ids: [phonemes.length]}));
        const generateFromIds = vi.fn(async () => ({audio: new Float32Array([0.2, 0.3]), sampling_rate: 24_000}));
        let streamCalls = 0;
        const model = {
            tokenizer,
            generate_from_ids: generateFromIds,
            stream: vi.fn(async function* (text: string) {
                streamCalls += 1;
                if (text === 'no-phonemes') {
                    yield {text, audio: {audio: new Float32Array([0.2]), sampling_rate: 24_000}};
                    return;
                }
                yield {text, phonemes: `ph:${text}`, audio: {audio: new Float32Array([0.2, 0.3]), sampling_rate: 24_000}};
            }),
            model: {dispose: vi.fn()},
        };
        mocks.fromPretrained.mockResolvedValueOnce(model);
        const workerScope = await start();
        let count = 0;
        const first = await send(workerScope, {requestId: 100, type: 'synthesize', device: 'wasm', text: 'p0'}, ++count);
        expect(first.success).toBe(true);
        expect(streamCalls).toBe(1);
        expect(generateFromIds).not.toHaveBeenCalled();

        // Repeat hits phoneme LRU cache and invokes tokenizer + generate_from_ids without model.stream.
        const hit = await send(workerScope, {requestId: 101, type: 'synthesize', device: 'wasm', text: 'p0'}, ++count);
        expect(hit.success).toBe(true);
        expect(streamCalls).toBe(1);
        expect(tokenizer).toHaveBeenCalledWith('ph:p0', {truncation: true});
        expect(generateFromIds).toHaveBeenCalledTimes(1);

        // Missing phonemes disables caching for that segment.
        await send(workerScope, {requestId: 102, type: 'synthesize', device: 'wasm', text: 'no-phonemes'}, ++count);
        const beforeMiss = streamCalls;
        await send(workerScope, {requestId: 103, type: 'synthesize', device: 'wasm', text: 'no-phonemes'}, ++count);
        expect(streamCalls).toBe(beforeMiss + 1);

        // Evict p0 after filling 512 newer entries (batch directly via postMessage listener to avoid 512x50ms waitFor polling).
        const waitCount = (target: number) => new Promise<void>((resolve) => {
            if (workerScope.postMessage.mock.calls.length >= target) { resolve(); return; }
            const orig = workerScope.postMessage.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined;
            workerScope.postMessage.mockImplementation((...args: unknown[]) => {
                orig?.(...args);
                if (workerScope.postMessage.mock.calls.length >= target) {
                    if (orig) workerScope.postMessage.mockImplementation(orig);
                    resolve();
                }
            });
        });
        for (let i = 1; i <= 512; i += 1) {
            workerScope.onmessage?.({data: {requestId: 200 + i, type: 'synthesize', device: 'wasm', text: `p${i}`}} as MessageEvent);
        }
        count += 512;
        await waitCount(count);
        const beforeEvicted = streamCalls;
        await send(workerScope, {requestId: 900, type: 'synthesize', device: 'wasm', text: 'p0'}, ++count);
        expect(streamCalls).toBe(beforeEvicted + 1);

        // Multi-threaded WASM load failure locks single-thread inference and emits retryWithCpu.
        mocks.localHighThroughputWasmThreads.mockReturnValue(4);
        mocks.fromPretrained.mockRejectedValueOnce(new Error('pthread spawn failed'));
        const mtFailScope = await start();
        const mtRes = await send(mtFailScope, {requestId: 1, type: 'prepare', device: 'wasm'}, 1);
        expect(mtRes).toMatchObject({success: false, retryWithCpu: true});
        mocks.localHighThroughputWasmThreads.mockReset();

        // Defensive edge paths: probe rejection, trimmed chunk text, empty text, GPU synthesize-stream retry, dispose when idle, invalid messages.
        mocks.probeWebGpu.mockRejectedValueOnce(new Error('probe boom'));
        mocks.fromPretrained.mockResolvedValueOnce(modelFrom(async function* () {
            yield {text: '  Alpha.  ', audio: {audio: new Float32Array([0.3, -0.3]), sampling_rate: 24_000}};
        }));
        const edgeScope = await start();
        edgeScope.onmessage?.({data: {}} as MessageEvent);
        const badReq = await send(edgeScope, {requestId: 1, type: 'bogus'}, 1);
        expect(badReq.success).toBe(false);
        const disposedIdle = await send(edgeScope, {requestId: 2, type: 'dispose'}, 2);
        expect(disposedIdle.success).toBe(true);
        const emptyRes = await send(edgeScope, {requestId: 3, type: 'synthesize', text: '   '}, 3);
        expect(emptyRes.success).toBe(false);
        const trimmedRes = await send(edgeScope, {requestId: 4, type: 'synthesize', text: 'Alpha.'}, 4);
        expect(trimmedRes.success).toBe(true);

        // GPU failure inside synthesize-stream emits retryWithCpu: true.
        mocks.probeWebGpu.mockResolvedValueOnce({available: true});
        mocks.fromPretrained.mockResolvedValueOnce(modelFrom(async function* () {
            throw new Error('gpu stream boom');
        }));
        const gpuStreamScope = await start();
        const gpuStreamErr = await send(gpuStreamScope, {requestId: 1, type: 'synthesize-stream', text: 'hello'}, 1);
        expect(gpuStreamErr).toMatchObject({success: false, retryWithCpu: true});

        // Cancelling synthesize-stream and synthesize mid-iteration invokes stream.return?.() safely even if it rejects.
        mocks.probeWebGpu.mockResolvedValueOnce({available: false});
        const cancelStreamScope = await start();
        let activeId = 1;
        mocks.fromPretrained.mockResolvedValueOnce(modelFrom((() => ({
            [Symbol.asyncIterator]() {
                return {
                    async next() {
                        cancelStreamScope.onmessage?.({data: {requestId: activeId, type: 'cancel'}} as MessageEvent);
                        return {done: false, value: {text: 'a', audio: {audio: new Float32Array([0.1]), sampling_rate: 24_000}}};
                    },
                    return() {
                        return Promise.reject(new Error('return failed'));
                    },
                };
            },
        })) as unknown as () => AsyncGenerator<unknown>));
        const cancelledStream = await send(cancelStreamScope, {requestId: 1, type: 'synthesize-stream', device: 'wasm', text: 'hello'}, 1);
        expect(cancelledStream).toMatchObject({success: false, cancelled: true});
        activeId = 2;
        const cancelledSynth = await send(cancelStreamScope, {requestId: 2, type: 'synthesize', device: 'wasm', text: 'hello'}, 2);
        expect(cancelledSynth).toMatchObject({success: false, cancelled: true});
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
});
