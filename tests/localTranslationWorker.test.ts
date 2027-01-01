import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {LOCAL_TRANSLATION_MODEL_IDS} from '@/src/core/config/localTranslation';

const mocks = vi.hoisted(() => ({pipeline: vi.fn(), threads: vi.fn(), forceSingleThread: vi.fn(), dispose: vi.fn(),
    env: {backends: {onnx: {}}} as any, artifacts: vi.fn(), matchArtifact: vi.fn(), artifactBlob: vi.fn(),
    supportsHunyuan: vi.fn(), supportsOpus: vi.fn(), engine: vi.fn(), configureWasm: vi.fn(), compressedWasm: vi.fn(),
    resolveWasmPaths: vi.fn(), paceInference: vi.fn(), paceInit: vi.fn()}));
vi.mock('@huggingface/transformers', () => ({env: mocks.env, pipeline: mocks.pipeline,
    InterruptableStoppingCriteria: class {interrupted = false; interrupt() {this.interrupted = true;}}}));
vi.mock('@wllama/wllama/esm/index.js', () => ({Wllama: function(...args: unknown[]) {return mocks.engine(...args);}}));
vi.mock('@/src/shared/onnx/resources', async () => {
    const actual = await vi.importActual<typeof import('@/src/shared/onnx/resources')>('@/src/shared/onnx/resources');
    return {
        forceSingleThreadInference: mocks.forceSingleThread,
        localWasmThreads: mocks.threads,
        localHighThroughputWasmThreads: actual.localHighThroughputWasmThreads,
        localCooperativePacerOptions: actual.localCooperativePacerOptions,
        paceLocalInference: (...args: unknown[]) => mocks.paceInference(...args),
        paceLocalInitialization: (...args: unknown[]) => mocks.paceInit(...args),
    };
});
vi.mock('@/src/features/local-translation/offscreen/artifactStore', () => ({getTranslationArtifacts: mocks.artifacts, matchTranslationArtifact: mocks.matchArtifact, translationArtifactBlob: mocks.artifactBlob}));
vi.mock('@/src/platform/browser/localTranslationSupport', () => ({supportsHunyuanTranslation: mocks.supportsHunyuan, supportsOpusTranslation: mocks.supportsOpus}));
vi.mock('@/src/shared/onnx/wasmBinary', async () => {
    const actual = await vi.importActual<typeof import('@/src/shared/onnx/wasmBinary')>('@/src/shared/onnx/wasmBinary');
    return {
        ...actual,
        configureOnnxWasmBackend: mocks.configureWasm,
        withCompressedWasmBinary: mocks.compressedWasm,
        resolveOnnxWasmAssetPaths: (...args: Parameters<typeof actual.resolveOnnxWasmAssetPaths>) => (
            mocks.resolveWasmPaths.getMockImplementation() ? mocks.resolveWasmPaths(...args) : actual.resolveOnnxWasmAssetPaths(...args)
        ),
    };
});

beforeEach(() => {vi.resetModules();vi.resetAllMocks();mocks.threads.mockReturnValue(1);mocks.env.backends.onnx = {};
    mocks.artifacts.mockReturnValue([]);mocks.supportsHunyuan.mockReturnValue(true);mocks.supportsOpus.mockReturnValue(true);
    mocks.compressedWasm.mockImplementation((_wasm, _url, create) => create());
    mocks.paceInference.mockImplementation((run: () => Promise<unknown>) => run());
    mocks.paceInit.mockImplementation((run: () => Promise<unknown>) => run());
    vi.stubGlobal('navigator', {});
    mocks.pipeline.mockResolvedValue(Object.assign(vi.fn(async () => [{translation_text: '你好'}]), {dispose: mocks.dispose}));});
afterEach(() => {vi.useRealTimers();vi.unstubAllGlobals();});
async function start() {
    const postMessage = vi.fn(), addEventListener = vi.fn();
    vi.stubGlobal('self', {postMessage, addEventListener, setTimeout, clearTimeout, location: {href: 'chrome-extension://test/localTranslationWorker.js'}});
    (await import('@/src/app/offscreen/localTranslationWorker')).startLocalTranslationWorkerApp();
    const listener = addEventListener.mock.calls[0][1] as (event: {data: unknown}) => void;
    return {postMessage, send: (value: unknown) => listener({data: value})};
}
const command = {type: 'translate', model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn, text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh'};
async function reply(scope: Awaited<ReturnType<typeof start>>, value: Record<string, unknown>) {
    scope.send(value);
    await vi.waitFor(() => expect(scope.postMessage.mock.calls.some(([message]) => message.requestId === value.requestId)).toBe(true));
    return scope.postMessage.mock.calls.find(([message]) => message.requestId === value.requestId)![0];
}
function streamHunyuanChunks(
    chunks: Array<{content?: string | null; finish_reason?: string | null; emptyChoice?: boolean}>,
) {
    return async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void; abortSignal?: AbortSignal}) => {
        for (const item of chunks) {
            if (options.abortSignal?.aborted) break;
            options.onData?.({
                choices: item.emptyChoice
                    ? []
                    : [{finish_reason: item.finish_reason ?? null, delta: {content: item.content ?? null}}],
            });
        }
    };
}
function hunyuanEngine(text = '你好') {
    return {
        setCompat: vi.fn(),
        loadModel: vi.fn().mockResolvedValue(undefined),
        exit: vi.fn().mockResolvedValue(undefined),
        createChatCompletion: vi.fn(streamHunyuanChunks([
            {content: text.slice(0, 1)},
            {content: text.slice(1), finish_reason: 'stop'},
        ])),
    };
}
function hardwareGpu() {
    return {gpu: {requestAdapter: vi.fn(async () => ({isFallbackAdapter: false, info: {vendor: 'apple', architecture: 'metal'}}))}};
}
describe('actual local translation Worker message boundary', () => {
    it.each(['text', 'sourceLanguage', 'targetLanguage'])('rejects a validated %s cleared before its queued execution', async field => {
        const scope = await start();
        const request: Record<string, unknown> = {...command, requestId: 1};
        scope.send(request);
        request[field] = field === 'text' ? undefined : '';
        await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledWith({requestId: 1, success: false, error: 'LOCAL_TRANSLATION_INVALID_REQUEST'}));
        expect(mocks.pipeline).not.toHaveBeenCalled();
    });

    it('normalizes a non-Error validation fault without acquiring a model', async () => {
        const scope = await start();
        scope.send({requestId: 1, get type() {throw null;}});
        expect(scope.postMessage).toHaveBeenCalledWith({requestId: 1, success: false, error: 'LOCAL_TRANSLATION_INVALID_REQUEST'});
        expect(mocks.pipeline).not.toHaveBeenCalled();
    });

    it('rejects OPUS translation cleanly when browser lacks ONNX JSPI support', async () => {
        mocks.supportsOpus.mockReturnValue(false);
        const scope = await start();
        const response = await reply(scope, {...command, requestId: 2});
        expect(response).toMatchObject({requestId: 2, success: false, error: 'LOCAL_TRANSLATION_BROWSER_UNSUPPORTED'});
        expect(mocks.pipeline).not.toHaveBeenCalled();
    });

    it('rejects malformed controls before loading a model, then translates and disposes through the same queue', async () => {
        const scope = await start();
        for (const value of [null, {}, {requestId: '1'}, {requestId: 0}, {requestId: NaN}]) scope.send(value);
        expect(scope.postMessage).not.toHaveBeenCalled();
        scope.send({requestId: 1, type: 'translate', model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn, text: 1});
        expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 1, success: false, error: expect.stringContaining('消息格式无效')});
        expect(mocks.pipeline).not.toHaveBeenCalled();
        scope.send({requestId: 2, type: 'translate', model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn, text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh'});
        await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(2));
        expect(scope.postMessage.mock.calls[1][0]).toMatchObject({requestId: 2, success: true, result: '你好', backend: 'wasm'});
        scope.send({requestId: 3, type: 'dispose'});
        await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(3));
        expect(mocks.dispose).toHaveBeenCalledOnce();expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 3, success: true});
    });
    it('keeps a typed single-thread retry hint on actual initialization failure and accepts a later forced retry', async () => {
        const scope = await start();mocks.threads.mockReturnValue(2);mocks.pipeline.mockRejectedValueOnce(new Error('pthread unavailable'));
        const command = {type: 'translate', model: LOCAL_TRANSLATION_MODEL_IDS.opusZhEn, text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh'};
        scope.send({requestId: 1, ...command});
        await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(1));
        expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 1, success: false, error: 'pthread unavailable', retrySingleThread: true});
        scope.send({requestId: 2, ...command, singleThread: true});
        await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(2));
        expect(mocks.forceSingleThread).toHaveBeenCalledOnce();expect(scope.postMessage.mock.calls[1][0]).toMatchObject({requestId: 2, success: true, result: '你好'});
    });

    it('only loads verified cache artifacts, skips optional local probes, and configures the compressed WASM session once', async () => {
        const wasm = {};mocks.env.backends.onnx.wasm = wasm;
        const legacyMatch = vi.fn(async () => new Response('legacy'));
        const open = vi.fn().mockResolvedValue({match: legacyMatch});vi.stubGlobal('caches', {open});
        const scope = await start();
        expect(mocks.configureWasm).toHaveBeenCalledWith(wasm, {
            mjs: 'chrome-extension://test/fluent-read-ai/ort-wasm-simd-threaded.jspi.mjs',
            wasm: 'chrome-extension://test/fluent-read-ai/ort-wasm-simd-threaded.jspi.wasm',
        });
        expect(wasm).toMatchObject({numThreads: 1});
        expect(mocks.env).toMatchObject({allowRemoteModels: false, useBrowserCache: false, useWasmCache: false, useFSCache: false, useCustomCache: true});
        await expect(mocks.env.customCache.match(`${mocks.env.localModelPath}optional.json`)).resolves.toBeUndefined();
        expect(mocks.matchArtifact).not.toHaveBeenCalled();expect(open).not.toHaveBeenCalled();
        const artifact = new Response('verified');mocks.matchArtifact.mockResolvedValueOnce(artifact);
        const remote = 'https://huggingface.co/Xenova/opus-mt-en-zh/resolve/pinned/tokenizer.json';
        await expect(mocks.env.customCache.match(new Request(remote))).resolves.toBe(artifact);
        expect(mocks.matchArtifact).toHaveBeenLastCalledWith(remote);expect(open).not.toHaveBeenCalled();
        expect(await (await mocks.env.customCache.match(remote)).text()).toBe('legacy');
        expect(await (await mocks.env.customCache.match(remote)).text()).toBe('legacy');
        expect(open).toHaveBeenCalledTimes(1);expect(open).toHaveBeenCalledWith('transformers-cache');expect(legacyMatch).toHaveBeenCalledWith(remote);
        await expect(mocks.env.customCache.put('key', new Response('unverified'))).rejects.toThrow('LOCAL_TRANSLATION_NOT_DOWNLOADED');
        mocks.artifacts.mockReturnValue([{repo: 'Xenova/opus-mt-en-zh', revision: 'pinned'}]);
        expect(await reply(scope, {...command, requestId: 1})).toMatchObject({success: true, result: '你好'});
        expect(await reply(scope, {...command, requestId: 2})).toMatchObject({success: true, result: '你好'});
        // 原始 .wasm 直接走 wasmPaths 流式编译，不再额外注入 JS wasmBinary 缓冲。
        expect(mocks.pipeline).toHaveBeenCalledOnce();expect(mocks.compressedWasm).not.toHaveBeenCalled();
        expect(mocks.pipeline).toHaveBeenCalledWith('translation', 'Xenova/opus-mt-en-zh', expect.objectContaining({
            revision: 'pinned', local_files_only: true,
            session_options: expect.objectContaining({enableCpuMemArena: true, enableMemPattern: false, executionMode: 'sequential'}),
        }));

        // 兼容旧版 .gz 压缩资源时仍通过 withCompressedWasmBinary 解压注入。
        vi.resetModules();
        mocks.resolveWasmPaths.mockImplementation(() => ({
            mjs: 'chrome-extension://test/fluent-read-ai/ort-wasm.mjs',
            wasm: 'chrome-extension://test/fluent-read-ai/ort-wasm.wasm.gz',
        }));
        mocks.env.backends.onnx.wasm = {};
        const gzScope = await start();
        expect(await reply(gzScope, {...command, requestId: 9})).toMatchObject({success: true, result: '你好'});
        expect(mocks.compressedWasm).toHaveBeenCalledOnce();
    });

    it('can retry the opposite OPUS direction after the previous model fails to dispose', async () => {
        const scope = await start();
        expect(await reply(scope, {...command, requestId: 1})).toMatchObject({success: true});
        mocks.dispose.mockRejectedValue(new Error('session dispose failed'));
        const reverse = {...command, text: '你好', sourceLanguage: 'zh', targetLanguage: 'en'};
        expect(await reply(scope, {...reverse, requestId: 2})).toMatchObject({success: false, error: 'session dispose failed'});
        const fresh = vi.fn().mockResolvedValue({translation_text: 'Hello'});
        mocks.pipeline.mockResolvedValue(fresh);
        expect(await reply(scope, {...reverse, requestId: 3})).toMatchObject({success: true, result: 'Hello'});
        expect(mocks.dispose).toHaveBeenCalledOnce();expect(mocks.pipeline).toHaveBeenCalledTimes(2);
        await reply(scope, {type: 'dispose', requestId: 4});
        expect(mocks.dispose).toHaveBeenCalledOnce();
    });

    it('caches two OPUS directions with LRU eviction on 8GB+ devices and falls back to capacity 1 otherwise', async () => {
        vi.stubGlobal('navigator', {deviceMemory: 8});
        const disposeEnZh = vi.fn().mockRejectedValueOnce(new Error('first dispose failed'));
        const disposeZhEn = vi.fn().mockResolvedValue(undefined);
        const disposeJaEn = vi.fn().mockRejectedValueOnce(new Error('second dispose failed'));
        const enZh = Object.assign(vi.fn(async () => [{translation_text: '中文'}]), {dispose: disposeEnZh});
        const zhEn = Object.assign(vi.fn(async () => [{translation_text: 'English'}]), {dispose: disposeZhEn});
        const jaEn = Object.assign(vi.fn(async () => [{translation_text: 'FromJa'}]), {dispose: disposeJaEn});
        mocks.artifacts.mockReturnValue([
            {repo: 'Xenova/opus-mt-en-zh', revision: 'english'},
            {repo: 'Xenova/opus-mt-zh-en', revision: 'chinese'},
        ]);
        mocks.pipeline
            .mockResolvedValueOnce(enZh)
            .mockResolvedValueOnce(zhEn)
            .mockResolvedValueOnce(jaEn);
        const scope = await start();
        const reverse = {...command, text: '你好', sourceLanguage: 'zh', targetLanguage: 'en'};
        const ja = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.opusJaEn, text: '\n\nこんにちは', sourceLanguage: 'ja', targetLanguage: 'en'};
        expect(await reply(scope, {...command, requestId: 1})).toMatchObject({success: true, result: '中文'});
        expect(mocks.env.remotePathTemplate).toBe('{model}/resolve/english/');
        expect(await reply(scope, {...reverse, requestId: 2})).toMatchObject({success: true, result: 'English'});
        expect(mocks.env.remotePathTemplate).toBe('{model}/resolve/chinese/');
        // Refresh en->zh so zh->en becomes least-recently-used.
        expect(await reply(scope, {...command, requestId: 3})).toMatchObject({success: true, result: '中文'});
        expect(mocks.pipeline).toHaveBeenCalledTimes(2);
        expect(disposeEnZh).not.toHaveBeenCalled();
        expect(disposeZhEn).not.toHaveBeenCalled();
        // Loading ja->en evicts zh->en, keeping en->zh cached, and preserves leading blank-line chunks.
        expect(await reply(scope, {...ja, requestId: 4})).toMatchObject({success: true, result: '\n\nFromJa'});
        expect(disposeZhEn).toHaveBeenCalledOnce();
        expect(disposeEnZh).not.toHaveBeenCalled();
        // Dispose cleans up all cached entries and keeps the first error even when multiple entries reject.
        expect(await reply(scope, {type: 'dispose', requestId: 5})).toMatchObject({success: false, error: 'first dispose failed'});
        expect(disposeEnZh).toHaveBeenCalledOnce();
        expect(disposeJaEn).toHaveBeenCalledOnce();

        // Low-memory (4GB) and missing navigator fall back to capacity 1.
        vi.stubGlobal('navigator', {deviceMemory: 4});
        const lowA = Object.assign(vi.fn(async () => [{translation_text: 'A'}]), {dispose: vi.fn().mockResolvedValue(undefined)});
        const lowB = Object.assign(vi.fn(async () => [{translation_text: 'B'}]), {dispose: vi.fn().mockResolvedValue(undefined)});
        mocks.pipeline.mockResolvedValueOnce(lowA).mockResolvedValueOnce(lowB);
        expect(await reply(scope, {...command, requestId: 6})).toMatchObject({success: true, result: 'A'});
        expect(await reply(scope, {...reverse, requestId: 7})).toMatchObject({success: true, result: 'B'});
        expect(lowA.dispose).toHaveBeenCalledOnce();

        vi.stubGlobal('navigator', undefined);
        const noNav = Object.assign(vi.fn(async () => [{translation_text: 'C'}]), {dispose: vi.fn().mockResolvedValue(undefined)});
        mocks.pipeline.mockResolvedValueOnce(noNav);
        expect(await reply(scope, {...command, requestId: 8})).toMatchObject({success: true, result: 'C'});
        expect(lowB.dispose).toHaveBeenCalledOnce();
    });

    it.each(['gpu', 'fallback', 'cpu'] as const)('initializes Hunyuan using %s, reuses its session, and releases it when switching to OPUS', async mode => {
        mocks.env.backends.onnx.wasm = {};
        mocks.threads.mockReturnValue(4);
        if (mode !== 'cpu') {vi.stubGlobal('navigator', hardwareGpu());vi.stubGlobal('WebAssembly', {Suspending: class {}});}
        const failed = hunyuanEngine();failed.loadModel.mockRejectedValue(new Error('GPU unavailable'));failed.exit.mockRejectedValue(new Error('already stopped'));
        const active = hunyuanEngine();mocks.engine.mockReturnValue(active);
        if (mode === 'fallback') mocks.engine.mockReturnValueOnce(failed);
        const artifact = {repo: 'hunyuan', revision: 'pinned'};const blob = new Blob(['verified model']);
        mocks.artifacts.mockReturnValue([artifact]);mocks.artifactBlob.mockResolvedValue(blob);
        const scope = await start(), hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, text: '  Hello.\n\nWorld!  '};
        const result = await reply(scope, {...hunyuanCommand, requestId: 1});
        expect(result).toMatchObject({success: true, result: '  你好\n\n你好  '});
        expect(result.loadMs).toBeGreaterThanOrEqual(0);
        if (mode === 'gpu') expect(result).not.toHaveProperty('backend');
        else expect(result.backend).toBe('wasm');
        expect(active.setCompat).toHaveBeenCalledWith(null);
        expect(active.loadModel).toHaveBeenCalledWith([blob], expect.objectContaining({
            n_gpu_layers: mode === 'gpu' ? 99 : 0, n_threads: 1, n_ctx: 2048, n_batch: 512, n_ubatch: 256,
        }));
        expect(mocks.paceInit).toHaveBeenCalledWith(expect.any(Function), mode === 'cpu' ? {maxRestMs: 48} : {skipRest: true});
        if (mode === 'fallback') expect(mocks.paceInit).toHaveBeenLastCalledWith(expect.any(Function), {maxRestMs: 48});
        expect(mocks.paceInference).toHaveBeenCalledWith(expect.any(Function), mode === 'gpu' ? {skipRest: true} : {maxRestMs: 48});
        expect(active.createChatCompletion).toHaveBeenCalledTimes(2);
        expect(active.createChatCompletion).toHaveBeenCalledWith(expect.objectContaining({
            abortSignal: expect.any(AbortSignal), max_tokens: 96, cache_prompt: true, stream: true,
            temperature: 0.7, top_p: 0.6, top_k: 20, penalty_repeat: 1.05, seed: 42,
        }));
        if (mode === 'fallback') expect(failed.exit).toHaveBeenCalledOnce();
        expect(await reply(scope, {...hunyuanCommand, requestId: 2})).toMatchObject({success: true, loadMs: 0});
        expect(active.loadModel).toHaveBeenCalledOnce();expect(mocks.artifactBlob).toHaveBeenCalledOnce();
        expect(await reply(scope, {...command, requestId: 3})).toMatchObject({success: true});
        expect(mocks.env.backends.onnx.wasm).toMatchObject({numThreads: 4});
        expect(active.exit).toHaveBeenCalledOnce();
    });

    it('skips WebGPU for software fallback adapters like SwiftShader and takes CPU WASM directly', async () => {
        vi.stubGlobal('navigator', {gpu: {requestAdapter: vi.fn(async () => ({isFallbackAdapter: true, info: {description: 'SwiftShader'}}))}});
        vi.stubGlobal('WebAssembly', {Suspending: class {}});
        const active = hunyuanEngine();mocks.engine.mockReturnValue(active);
        mocks.artifacts.mockReturnValue([{}]);mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const scope = await start();
        const result = await reply(scope, {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, requestId: 1});
        expect(result).toMatchObject({success: true, result: '你好', backend: 'wasm'});
        expect(active.loadModel).toHaveBeenCalledOnce();
        expect(active.loadModel).toHaveBeenCalledWith([expect.any(Blob)], expect.objectContaining({n_gpu_layers: 0}));
    });

    it('reloads Hunyuan when switching between distinct Hunyuan model IDs and memoizes WebGPU probing', async () => {
        const gpu = hardwareGpu();
        vi.stubGlobal('navigator', gpu);
        vi.stubGlobal('WebAssembly', {Suspending: class {}});
        const firstEngine = hunyuanEngine('你好');
        const secondEngine = hunyuanEngine('新版你好');
        mocks.engine.mockReturnValueOnce(firstEngine).mockReturnValueOnce(secondEngine);
        mocks.artifacts.mockImplementation((model: string) => [{repo: model, revision: 'pinned'}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const scope = await start();
        expect(await reply(scope, {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, requestId: 1})).toMatchObject({success: true, result: '你好'});
        expect(await reply(scope, {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan3, requestId: 2})).toMatchObject({success: true, result: '新版你好'});
        expect(firstEngine.exit).toHaveBeenCalledOnce();
        expect(secondEngine.loadModel).toHaveBeenCalledOnce();
        expect(gpu.gpu.requestAdapter).toHaveBeenCalledOnce();
    });

    it.each([false, true])('never carries an old WASM label into an unconfirmed GPU session after disposal failure=%s', async failDisposal => {
        vi.stubGlobal('navigator', hardwareGpu());
        vi.stubGlobal('WebAssembly', {Suspending: class {}});
        mocks.engine.mockImplementation(() => hunyuanEngine());
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const scope = await start(), hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};
        expect(await reply(scope, {...command, requestId: 1})).toMatchObject({success: true, backend: 'wasm'});
        if (failDisposal) {
            mocks.dispose.mockRejectedValueOnce(new Error('dispose failed'));
            expect(await reply(scope, {...hunyuanCommand, requestId: 2})).toMatchObject({success: false, error: 'dispose failed'});
        }
        const gpu = await reply(scope, {...hunyuanCommand, requestId: 3});
        expect(gpu).toMatchObject({success: true, result: '你好'});
        expect(gpu).not.toHaveProperty('backend');
        expect(await reply(scope, {...command, requestId: 4})).toMatchObject({success: true, backend: 'wasm'});
        expect(await reply(scope, {type: 'dispose', requestId: 5})).toMatchObject({success: true});
        expect(await reply(scope, {...hunyuanCommand, requestId: 6})).not.toHaveProperty('backend');
    });

    it.each(['unsupported', 'missing-artifact', 'cpu-load', 'gpu-and-cpu-load'] as const)('reports Hunyuan %s failure without retaining a broken engine', async mode => {
        const engine = hunyuanEngine();engine.loadModel.mockRejectedValue(new Error('model load failed'));
        if (mode === 'gpu-and-cpu-load') engine.exit.mockRejectedValue(new Error('exit failed'));
        mocks.engine.mockReturnValue(engine);mocks.artifacts.mockReturnValue(mode === 'missing-artifact' ? [] : [{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));mocks.supportsHunyuan.mockReturnValue(mode !== 'unsupported');
        if (mode === 'gpu-and-cpu-load') {vi.stubGlobal('navigator', hardwareGpu());vi.stubGlobal('WebAssembly', {Suspending: class {}});}
        const scope = await start();
        expect(await reply(scope, {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, requestId: 1})).toMatchObject({success: false,
            error: mode === 'unsupported' ? 'LOCAL_TRANSLATION_BROWSER_UNSUPPORTED' : mode === 'missing-artifact' ? 'LOCAL_TRANSLATION_INVALID_MODEL' : 'model load failed'});
        expect(engine.exit).toHaveBeenCalledTimes(mode === 'cpu-load' ? 1 : mode === 'gpu-and-cpu-load' ? 2 : 0);
        expect(await reply(scope, {...command, requestId: 2})).toMatchObject({success: true});
    });

    it('suppresses native model logs at every level without changing the public translation result', async () => {
        const levels = ['debug', 'log', 'warn', 'error'] as const;
        const consoleSpies = levels.map(level => vi.spyOn(console, level).mockImplementation(() => undefined));
        try {
            const engine = hunyuanEngine();
            mocks.engine.mockImplementation((_paths, options: {logger: Record<typeof levels[number], (...messages: unknown[]) => void>}) => {
                engine.loadModel.mockImplementation(async () => {
                    // 模拟原生推理库使用收到的 logger 端口，不调用 Worker 私有函数。
                    for (const level of levels) options.logger[level]('synthetic private model diagnostic', {modelPath: '/private/controlled-model'});
                });
                return engine;
            });
            mocks.artifacts.mockReturnValue([{}]);mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
            const scope = await start();
            expect(await reply(scope, {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, requestId: 1}))
                .toMatchObject({success: true, result: '你好', backend: 'wasm'});
            expect(engine.loadModel).toHaveBeenCalledOnce();expect(engine.createChatCompletion).toHaveBeenCalledOnce();
            for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
            expect(JSON.stringify(scope.postMessage.mock.calls)).not.toContain('synthetic private model diagnostic');
        } finally {for (const spy of consoleSpies) spy.mockRestore();}
    });

    it('does not reuse a Hunyuan engine after its exit rejects during a model switch', async () => {
        const engine = hunyuanEngine();engine.exit.mockRejectedValue(new Error('Hunyuan exit failed'));
        mocks.engine.mockReturnValue(engine);mocks.artifacts.mockReturnValue([{}]);mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const scope = await start();
        expect(await reply(scope, {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, requestId: 1})).toMatchObject({success: true});
        expect(await reply(scope, {...command, requestId: 2})).toMatchObject({success: false, error: 'Hunyuan exit failed'});
        expect(await reply(scope, {...command, requestId: 3})).toMatchObject({success: true, result: '你好'});
        expect(engine.exit).toHaveBeenCalledOnce();
    });

    it('supports the multilingual pipeline and rejects empty output and non-Error initialization failures', async () => {
        const scope = await start(), multilingual = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.m2m100};
        mocks.pipeline.mockRejectedValueOnce('failed to initialize');
        expect(await reply(scope, {...multilingual, requestId: 1})).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_FAILED'});
        const translator = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce({translation_text: ''}).mockResolvedValue({translation_text: '你好'});
        mocks.pipeline.mockResolvedValue(translator);
        for (const requestId of [2, 3]) expect(await reply(scope, {...multilingual, requestId})).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_EMPTY'});
        expect(await reply(scope, {...multilingual, requestId: 4})).toMatchObject({success: true, result: '你好'});
        expect(mocks.pipeline).toHaveBeenLastCalledWith('translation', LOCAL_TRANSLATION_MODEL_IDS.m2m100, expect.objectContaining({revision: 'main'}));
    });

    it.each(['length', 'empty-choice', 'empty-content'] as const)('rejects Hunyuan %s output and can translate again on the same loaded engine', async mode => {
        const engine = hunyuanEngine();mocks.engine.mockReturnValue(engine);mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        engine.createChatCompletion.mockImplementationOnce(streamHunyuanChunks(
            mode === 'empty-choice'
                ? [{emptyChoice: true}]
                : [{content: mode === 'length' ? '部分输出' : '', finish_reason: mode === 'length' ? 'length' : 'stop'}],
        ));
        const scope = await start(), hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};
        expect(await reply(scope, {...hunyuanCommand, requestId: 1})).toMatchObject({success: false, error: mode === 'length' ? 'LOCAL_TRANSLATION_OUTPUT_LIMIT' : 'LOCAL_TRANSLATION_EMPTY'});
        expect(await reply(scope, {...hunyuanCommand, requestId: 2})).toMatchObject({success: true, result: '你好'});
        expect(engine.loadModel).toHaveBeenCalledOnce();
    });

    it('interrupts an overdue inference, rejects its late output, and keeps the queue usable', async () => {
        vi.useFakeTimers();let finish!: (value: unknown) => void;
        const translator = Object.assign(vi.fn().mockImplementationOnce(() => new Promise(resolve => {finish = resolve;})).mockResolvedValue([{translation_text: '你好'}]), {dispose: mocks.dispose});
        mocks.pipeline.mockResolvedValue(translator);const scope = await start();
        scope.send({...command, requestId: 1});await vi.advanceTimersByTimeAsync(0);
        expect(translator).toHaveBeenCalledOnce();const stop = translator.mock.calls[0][1].stopping_criteria;
        await vi.advanceTimersByTimeAsync(90_000);expect(stop.interrupted).toBe(true);
        finish([{translation_text: 'late'}]);await vi.advanceTimersByTimeAsync(0);
        expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 1, success: false, error: 'LOCAL_TRANSLATION_TIMEOUT'});
        expect(vi.getTimerCount()).toBe(0);
        scope.send({...command, requestId: 2});await vi.advanceTimersByTimeAsync(1);
        expect(scope.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({requestId: 2, success: true, result: '你好'}));
        expect(vi.getTimerCount()).toBe(0);
    });

    it('computes dynamic max tokens with generous CJK/Latin headroom and bounded caps', async () => {
        const {computeLocalTranslationMaxTokens} = await import('@/src/features/local-translation/offscreen/translation.worker');
        expect(computeLocalTranslationMaxTokens('Sign in', 'opus')).toBe(64);
        expect(computeLocalTranslationMaxTokens('Sign in', 'hunyuan')).toBe(96);
        expect(computeLocalTranslationMaxTokens('性价比', 'opus')).toBe(64);
        expect(computeLocalTranslationMaxTokens('性价比', 'hunyuan')).toBe(96);
        expect(computeLocalTranslationMaxTokens('这是一段中等长度的中文句子用于测试扩展余量。', 'opus')).toBe(22 * 4 + 48);
        expect(computeLocalTranslationMaxTokens('这是一段中等长度的中文句子用于测试扩展余量。', 'hunyuan')).toBe(22 * 4 + 64);
        expect(computeLocalTranslationMaxTokens('a'.repeat(120), 'opus')).toBe(120 * 1.25 + 48);
        expect(computeLocalTranslationMaxTokens('a'.repeat(120), 'hunyuan')).toBe(120 * 1.25 + 64);
        expect(computeLocalTranslationMaxTokens('中'.repeat(200), 'opus')).toBe(512);
        expect(computeLocalTranslationMaxTokens('中'.repeat(200), 'hunyuan')).toBe(768);
        expect(computeLocalTranslationMaxTokens('a'.repeat(600), 'opus')).toBe(512);
        expect(computeLocalTranslationMaxTokens('a'.repeat(600), 'hunyuan')).toBe(768);

        // Also cover resolveTranslationWasmThreads (including M4 10-core 5->4 guard) and resolveOpusLengthBatchMax.
        const {resolveTranslationWasmThreads, resolveOpusLengthBatchMax} = await import('@/src/features/local-translation/offscreen/translation.worker');
        const prevCoi = (globalThis as {crossOriginIsolated?: boolean}).crossOriginIsolated;
        try {
            mocks.threads.mockReturnValue(2);
            Object.defineProperty(globalThis, 'crossOriginIsolated', {value: true, configurable: true});
            vi.stubGlobal('navigator', {hardwareConcurrency: Number.NaN, deviceMemory: undefined});
            expect(resolveTranslationWasmThreads()).toBe(2);
            expect(resolveOpusLengthBatchMax()).toBe(6);
            vi.stubGlobal('navigator', {hardwareConcurrency: 2, deviceMemory: 16});
            expect(resolveTranslationWasmThreads()).toBe(2);
            expect(resolveOpusLengthBatchMax()).toBe(6);
            vi.stubGlobal('navigator', {hardwareConcurrency: 10, deviceMemory: 16});
            expect(resolveTranslationWasmThreads()).toBe(4);
            expect(resolveOpusLengthBatchMax()).toBe(8);
            vi.stubGlobal('navigator', {hardwareConcurrency: 12});
            expect(resolveTranslationWasmThreads()).toBe(6);
            expect(resolveOpusLengthBatchMax()).toBe(6);
            vi.stubGlobal('navigator', {hardwareConcurrency: Number.NaN, deviceMemory: 8});
            expect(resolveOpusLengthBatchMax()).toBe(6);
            Object.defineProperty(globalThis, 'crossOriginIsolated', {value: false, configurable: true});
            expect(resolveOpusLengthBatchMax()).toBe(6);
        } finally {
            Object.defineProperty(globalThis, 'crossOriginIsolated', {value: prevCoi, configurable: true});
        }
    });

    it('deduplicates repeated chunks in OPUS (batched & single fallback) and Hunyuan, and skips trailing macrotask yield on single-chunk/single-group requests', async () => {
        const scheduledDelays: number[] = [];
        const postMessage = vi.fn(), addEventListener = vi.fn();
        const trackedSetTimeout = ((fn: () => void, ms?: number) => {
            scheduledDelays.push(ms ?? 0);
            return setTimeout(fn, ms);
        }) as unknown as typeof setTimeout;
        vi.stubGlobal('self', {postMessage, addEventListener, setTimeout: trackedSetTimeout, clearTimeout, location: {href: 'chrome-extension://test/localTranslationWorker.js'}});
        const translator = Object.assign(vi.fn(async (input: string | string[]): Promise<unknown> => (
            Array.isArray(input)
                ? input.map(text => ({translation_text: `T:${text}`}))
                : [{translation_text: `T:${input}`}]
        )), {dispose: mocks.dispose});
        mocks.pipeline.mockResolvedValue(translator);
        (await import('@/src/app/offscreen/localTranslationWorker')).startLocalTranslationWorkerApp();
        const listener = addEventListener.mock.calls[0][1] as (event: {data: unknown}) => void;
        const sendAndWait = async (value: Record<string, unknown>) => {
            listener({data: value});
            await vi.waitFor(() => expect(postMessage.mock.calls.some(([msg]) => msg.requestId === value.requestId)).toBe(true));
            return postMessage.mock.calls.find(([msg]) => msg.requestId === value.requestId)![0];
        };

        // Single-chunk OPUS request: only the 90s inference timeout is scheduled, no trailing setTimeout(0).
        expect(await sendAndWait({...command, requestId: 1, text: 'Hello'})).toMatchObject({success: true, result: 'T:Hello'});
        expect(scheduledDelays).toEqual([90_000]);

        // Multi-chunk OPUS request with repeated paragraphs: deduplicates to 2 unique chunks in 1 batch, preserves whitespace, no trailing setTimeout(0).
        scheduledDelays.length = 0;
        const batched = await sendAndWait({...command, requestId: 2, text: '  Alpha.\n\nBeta.\n\n  Alpha.  '});
        expect(batched).toMatchObject({success: true, result: '  T:Alpha.\n\nT:Beta.\n\n  T:Alpha.  '});
        expect(translator).toHaveBeenCalledTimes(2);
        expect(translator.mock.calls[1][0]).toEqual(['Beta.', 'Alpha.']);
        expect(scheduledDelays).toEqual([90_000]);

        // OPUS batch fallback when pipeline returns a non-matching result -> falls back per unique chunk (covers array/object return, empty output, and cancel/timeout mid-fallback).
        translator.mockImplementationOnce(async () => ({translation_text: 'ignored-non-array'}))
            .mockImplementationOnce(async (input: string | string[]) => ({translation_text: `T:${String(input)}`}))
            .mockImplementationOnce(async (input: string | string[]) => [{translation_text: `T:${String(input)}`}]);
        const fallback = await sendAndWait({...command, requestId: 3, text: 'One.\n\nTwo.\n\nOne.'});
        expect(fallback).toMatchObject({success: true, result: 'T:One.\n\nT:Two.\n\nT:One.'});

        // Empty batch item and empty single-fallback item both trip LOCAL_TRANSLATION_EMPTY cleanly.
        translator.mockImplementationOnce(async () => [undefined, {translation_text: 'T:Two.'}] as any);
        expect(await sendAndWait({...command, requestId: 31, text: 'One.\n\nTwo.'})).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_EMPTY'});
        translator.mockImplementationOnce(async () => ({translation_text: 'bad'} as any)).mockImplementationOnce(async () => ({} as any));
        expect(await sendAndWait({...command, requestId: 32, text: 'One.\n\nTwo.'})).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_EMPTY'});

        // Cancel during OPUS single-fallback loop stops before translating remaining items.
        let finishFallbackItem!: (v: unknown) => void;
        translator.mockImplementationOnce(async () => ({translation_text: 'bad'} as any))
            .mockImplementationOnce(() => new Promise(resolve => { finishFallbackItem = resolve; }));
        listener({data: {...command, requestId: 33, text: 'FallbackA.\n\nFallbackB.'}});
        await vi.waitFor(() => expect(finishFallbackItem).toBeTypeOf('function'));
        listener({data: {requestId: 33, type: 'cancel'}});
        finishFallbackItem([{translation_text: 'T:FallbackA.'}]);
        await vi.waitFor(() => expect(postMessage.mock.calls.some(([m]) => m.requestId === 33)).toBe(true));
        expect(postMessage.mock.calls.find(([m]) => m.requestId === 33)![0]).toEqual({requestId: 33, success: false, error: 'LOCAL_TRANSLATION_CANCELLED'});

        // Multi-group OPUS request (>6 unique chunks) has no redundant setTimeout(0) after paceLocalInference.
        scheduledDelays.length = 0;
        const sevenChunks = ['P1.', 'P2.', 'P3.', 'P4.', 'P5.', 'P6.', 'P7.'].join('\n\n');
        const multiGroup = await sendAndWait({...command, requestId: 4, text: sevenChunks});
        expect(multiGroup).toMatchObject({success: true, result: ['T:P1.', 'T:P2.', 'T:P3.', 'T:P4.', 'T:P5.', 'T:P6.', 'T:P7.'].join('\n\n')});
        expect(multiGroup.loadMs).toBeGreaterThanOrEqual(0);
        expect(scheduledDelays).toEqual([90_000]);

        // Hunyuan intra-call chunk dedup + blank-line preservation + no redundant setTimeout(0) yield.
        const engine = hunyuanEngine();
        engine.createChatCompletion.mockImplementation(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
            const prompt = options.messages?.[0]?.content || '';
            const label = prompt.includes('Alpha.') ? '甲' : '乙';
            options.onData?.({choices: [{finish_reason: 'stop', delta: {content: label}}]});
        });
        mocks.engine.mockReturnValue(engine);
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        scheduledDelays.length = 0;
        const hunyuanDup = await sendAndWait({...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan, requestId: 5, text: '\n\n  Alpha.\n\nBeta.\n\n  Alpha.  '});
        expect(hunyuanDup).toMatchObject({success: true, result: '\n\n  甲\n\n乙\n\n  甲  '});
        expect(engine.createChatCompletion).toHaveBeenCalledTimes(2);
        expect(scheduledDelays).toEqual([90_000]);
    });

    it.each(['throw-on-abort', 'resolve-after-abort'] as const)('aborts Hunyuan streaming early on mid-stream repetition (%s) every 8 tokens and checks on completion', async mode => {
        const engine = hunyuanEngine();
        mocks.engine.mockReturnValue(engine);
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const prefix = '前缀'.repeat(200);
        let emittedAfterAbort = 0;
        engine.createChatCompletion.mockImplementationOnce(async (options: {onData?: (chunk: unknown) => void; abortSignal?: AbortSignal}) => {
            options.onData?.({choices: [{delta: {content: prefix}}]});
            for (let i = 0; i < 6; i++) {
                options.onData?.({choices: [{delta: {content: '好'}}]});
            }
            // 8th token triggers the throttled repetition check and aborts mid-stream.
            options.onData?.({choices: [{delta: {content: '重复'.repeat(10)}}]});
            if (options.abortSignal?.aborted) {
                if (mode === 'throw-on-abort') throw new Error('WllamaAbortError');
                return;
            }
            emittedAfterAbort++;
        });
        const scope = await start();
        const hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};
        const bad = await reply(scope, {...hunyuanCommand, requestId: 1});
        expect(bad).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_REPETITION'});
        expect(emittedAfterAbort).toBe(0);
        // Short stream (<8 tokens) still caught by final repetition check on completion.
        engine.createChatCompletion.mockImplementationOnce(streamHunyuanChunks([
            {content: '重复'.repeat(10), finish_reason: 'stop'},
        ]));
        expect(await reply(scope, {...hunyuanCommand, requestId: 11})).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_REPETITION'});
        engine.createChatCompletion.mockImplementationOnce(streamHunyuanChunks([
            {content: 'ab'.repeat(10), finish_reason: 'stop'},
        ]));
        const validEcho = await reply(scope, {...hunyuanCommand, requestId: 2, text: 'ab'.repeat(10)});
        expect(validEcho).toMatchObject({success: true, result: 'ab'.repeat(10)});
        expect(engine.loadModel).toHaveBeenCalledOnce();
    });

    it('invalidates cached transformers-cache handle when caches.open rejects and retries cleanly', async () => {
        const legacyMatch = vi.fn().mockResolvedValue(new Response('recovered'));
        const open = vi.fn()
            .mockRejectedValueOnce(new Error('cache unavailable'))
            .mockResolvedValue({match: legacyMatch});
        vi.stubGlobal('caches', {open});
        await start();
        const url = 'https://huggingface.co/Xenova/opus-mt-en-zh/resolve/pinned/optional.json';
        await expect(mocks.env.customCache.match(url)).rejects.toThrow('cache unavailable');
        expect(await (await mocks.env.customCache.match(url)).text()).toBe('recovered');
        expect(open).toHaveBeenCalledTimes(2);
    });

    it('supports out-of-band cooperative cancel for active OPUS, queued requests, init phase, and unknown IDs without retrySingleThread', async () => {
        mocks.threads.mockReturnValue(2);
        let finishFirst!: (value: unknown) => void;
        const translator = Object.assign(vi.fn()
            .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
            .mockResolvedValue([{translation_text: '继续翻译'}]), {dispose: mocks.dispose});
        mocks.pipeline.mockResolvedValue(translator);
        const scope = await start();

        scope.send({requestId: 999, type: 'cancel'});
        expect(scope.postMessage).not.toHaveBeenCalled();

        scope.send({...command, requestId: 1, text: 'First'});
        scope.send({...command, requestId: 2, text: 'Queued'});
        scope.send({...command, requestId: 3, text: 'Third'});
        await vi.waitFor(() => expect(translator).toHaveBeenCalledTimes(1));
        const stop = translator.mock.calls[0][1].stopping_criteria;
        scope.send({requestId: 2, type: 'cancel'});
        scope.send({requestId: 1, type: 'cancel'});
        expect(stop.interrupted).toBe(true);
        finishFirst([{translation_text: 'partial'}]);

        await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledTimes(3));
        expect(scope.postMessage.mock.calls[0][0]).toEqual({requestId: 1, success: false, error: 'LOCAL_TRANSLATION_CANCELLED'});
        expect(scope.postMessage.mock.calls[1][0]).toEqual({requestId: 2, success: false, error: 'LOCAL_TRANSLATION_CANCELLED'});
        expect(scope.postMessage.mock.calls[2][0]).toMatchObject({requestId: 3, success: true, result: '继续翻译'});
        expect(mocks.pipeline).toHaveBeenCalledOnce();
        expect(translator).toHaveBeenCalledTimes(2);
    });

    it.each(['throw', 'resolve'] as const)('handles cooperative cancel and timeout during Hunyuan streaming (%s) and keeps engine usable', async mode => {
        vi.useFakeTimers();
        const engine = hunyuanEngine();
        mocks.engine.mockReturnValue(engine);
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        let finishCall!: (err?: Error) => void;
        engine.createChatCompletion.mockImplementationOnce((options: {abortSignal?: AbortSignal}) => new Promise<void>((resolve, reject) => {
            finishCall = (err) => err ? reject(err) : resolve();
            options.abortSignal?.addEventListener('abort', () => finishCall(mode === 'throw' ? new Error('aborted') : undefined), {once: true});
        }));
        const scope = await start();
        const hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};

        scope.send({...hunyuanCommand, requestId: 1});
        await vi.advanceTimersByTimeAsync(0);
        expect(engine.createChatCompletion).toHaveBeenCalledTimes(1);
        scope.send({requestId: 1, type: 'cancel'});
        await vi.advanceTimersByTimeAsync(0);
        expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 1, success: false, error: 'LOCAL_TRANSLATION_CANCELLED'});

        engine.createChatCompletion.mockImplementationOnce((options: {abortSignal?: AbortSignal}) => new Promise<void>((resolve, reject) => {
            options.abortSignal?.addEventListener('abort', () => mode === 'throw' ? reject(new Error('timed out')) : resolve(), {once: true});
        }));
        scope.send({...hunyuanCommand, requestId: 2});
        await vi.advanceTimersByTimeAsync(90_000);
        expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 2, success: false, error: 'LOCAL_TRANSLATION_TIMEOUT'});

        mocks.threads.mockReturnValue(2);
        engine.createChatCompletion.mockRejectedValueOnce(new Error('inference crash'));
        scope.send({...hunyuanCommand, requestId: 3});
        await vi.advanceTimersByTimeAsync(0);
        expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 3, success: false, error: 'inference crash'});

        scope.send({...hunyuanCommand, requestId: 4});
        await vi.advanceTimersByTimeAsync(0);
        expect(scope.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({requestId: 4, success: true, result: '你好'}));
        expect(engine.loadModel).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('handles cancel or timeout during model init and between multi-chunk/multi-group iterations', async () => {
        vi.useFakeTimers();
        let finishInit!: (value: unknown) => void;
        mocks.pipeline.mockImplementationOnce(() => new Promise(resolve => { finishInit = resolve; }));
        const scope = await start();

        scope.send({...command, requestId: 1});
        await vi.advanceTimersByTimeAsync(0);
        scope.send({requestId: 1, type: 'cancel'});
        const translator = Object.assign(vi.fn(async () => [{translation_text: '译文'}]), {dispose: mocks.dispose});
        finishInit(translator);
        await vi.advanceTimersByTimeAsync(0);
        expect(scope.postMessage).toHaveBeenLastCalledWith({requestId: 1, success: false, error: 'LOCAL_TRANSLATION_CANCELLED'});

        vi.resetModules();
        mocks.pipeline.mockImplementationOnce(() => new Promise(resolve => { finishInit = resolve; }));
        const scope2 = await start();
        scope2.send({...command, requestId: 2});
        await vi.advanceTimersByTimeAsync(90_000);
        finishInit(translator);
        await vi.advanceTimersByTimeAsync(0);
        expect(scope2.postMessage).toHaveBeenLastCalledWith({requestId: 2, success: false, error: 'LOCAL_TRANSLATION_TIMEOUT'});

        // Cancel & timeout while OPUS batch call is in flight (before batchOutput unpacks).
        const postMessage = vi.fn(), addEventListener = vi.fn();
        vi.resetModules();
        vi.stubGlobal('self', {postMessage, addEventListener, setTimeout, clearTimeout, location: {href: 'chrome-extension://test/localTranslationWorker.js'}});
        const batchTranslator = Object.assign(vi.fn(async (input: string | string[]): Promise<unknown> => (
            Array.isArray(input) ? input.map(() => ({translation_text: '分块译文'})) : [{translation_text: '分块译文'}]
        )), {dispose: mocks.dispose});
        mocks.pipeline.mockResolvedValue(batchTranslator);
        (await import('@/src/app/offscreen/localTranslationWorker')).startLocalTranslationWorkerApp();
        const listener = addEventListener.mock.calls[0][1] as (event: {data: unknown}) => void;

        let finishBatch!: (v: unknown) => void;
        batchTranslator.mockImplementationOnce(() => new Promise(resolve => { finishBatch = resolve; }));
        listener({data: {...command, requestId: 41, text: 'BatchA.\n\nBatchB.'}});
        await vi.waitFor(() => expect(finishBatch).toBeTypeOf('function'));
        listener({data: {requestId: 41, type: 'cancel'}});
        finishBatch([{translation_text: 'A'}, {translation_text: 'B'}]);
        await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({requestId: 41, success: false, error: 'LOCAL_TRANSLATION_CANCELLED'}));

        let finishBatchTimeout!: (v: unknown) => void;
        batchTranslator.mockImplementationOnce(() => new Promise(resolve => { finishBatchTimeout = resolve; }));
        listener({data: {...command, requestId: 42, text: 'BatchC.\n\nBatchD.'}});
        await vi.waitFor(() => expect(finishBatchTimeout).toBeTypeOf('function'));
        await vi.advanceTimersByTimeAsync(90_000);
        finishBatchTimeout([{translation_text: 'C'}, {translation_text: 'D'}]);
        await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({requestId: 42, success: false, error: 'LOCAL_TRANSLATION_TIMEOUT'}));

        expect(vi.getTimerCount()).toBe(0);
    });

    it('wires localHighThroughputWasmThreads safely through resolveWllamaThreadCount', async () => {
        const {resolveWllamaThreadCount} = await import('@/src/features/local-translation/offscreen/translation.worker');
        vi.stubGlobal('crossOriginIsolated', true);
        vi.stubGlobal('navigator', {hardwareConcurrency: 8, deviceMemory: 8});
        expect(resolveWllamaThreadCount()).toBe(1);
        expect(resolveWllamaThreadCount(false)).toBe(1);
        expect(resolveWllamaThreadCount(true)).toBe(4);
        vi.stubGlobal('crossOriginIsolated', false);
        expect(resolveWllamaThreadCount(true)).toBe(1);
    });

    it('parses packed batch envelopes, builds stable Hy-MT prompts, and strictly validates numbered outputs', async () => {
        const worker = await import('@/src/features/local-translation/offscreen/translation.worker');
        const PREFIX = '__FR_LOCAL_BATCH_V1__:';

        expect(worker.tryParsePackedLocalBatch('plain text')).toBeNull();
        expect(worker.tryParsePackedLocalBatch(`${PREFIX}{invalid`)).toBeNull();
        expect(worker.tryParsePackedLocalBatch(`${PREFIX}["only-one"]`)).toBeNull();
        expect(worker.tryParsePackedLocalBatch(`${PREFIX}["a"," "]`)).toBeNull();
        expect(worker.tryParsePackedLocalBatch(`${PREFIX}["a","b"]`)).toEqual(['a', 'b']);

        const p1 = worker.buildHunyuanPackedPrompt(['First.', 'Second.'], 'en', 'zh');
        const p2 = worker.buildHunyuanPackedPrompt(['Third.', 'Fourth.'], 'en', 'zh');
        expect(p1.slice(0, p1.indexOf('\n\n'))).toBe(p2.slice(0, p2.indexOf('\n\n')));
        expect(worker.buildHunyuanPackedPrompt(['One.', 'Two.'], 'en', 'zh-Hant')).toContain('繁体中文');
        expect(worker.buildHunyuanPackedPrompt(['一。', '二。'], 'zh', 'en')).toContain('英语');
        expect(worker.buildHunyuanPackedPrompt(['One.', 'Two.'], 'en', 'ja')).toContain('Japanese');
        expect(() => worker.buildHunyuanPackedPrompt(['One.', 'Two.'], 'en', 'xx-bad')).toThrow('LOCAL_TRANSLATION_LANGUAGE_UNSUPPORTED');

        expect(worker.parseHunyuanPackedOutput('[0] 第一。\n[1] 第二。', ['First.', 'Second.'])).toEqual(['第一。', '第二。']);
        expect(worker.parseHunyuanPackedOutput('[0] 第一。', ['First.', 'Second.'])).toBeNull();
        expect(worker.parseHunyuanPackedOutput('[1] 第一。\n[0] 第二。', ['First.', 'Second.'])).toBeNull();
        expect(worker.parseHunyuanPackedOutput('[0]   \n[1] 第二。', ['First.', 'Second.'])).toBeNull();
        expect(worker.parseHunyuanPackedOutput('[0] 含 [1] 标记\n[1] 第二。', ['First.', 'Second.'])).toBeNull();
        expect(worker.parseHunyuanPackedOutput('[0] ' + '重复'.repeat(12) + '\n[1] 第二。', ['First.', 'Second.'])).toBeNull();

        expect(worker.parseHunyuanPackedOutputPartial('ignored line\n[5] out\n[0] 第一。\n[1] ' + '重复'.repeat(12) + '\n[2] 第三。', ['A', 'B', 'C'])).toEqual(['第一。', null, '第三。']);
        expect(worker.parseHunyuanPackedOutputPartial('[0] 第一。\n[0] 覆盖\n[1] 第二。', ['A', 'B'])).toEqual([null, '第二。']);
        expect(worker.parseHunyuanPackedOutputPartial('[1] 第二。\n[0] 第一。', ['A', 'B'])).toEqual([null, null]);
        expect(worker.parseHunyuanPackedOutputPartial('[0]   \n[1] 第二。', ['A', 'B'])).toEqual([null, '第二。']);
    });

    it('falls back safely from multi-threaded wllama load failure to n_threads: 1 on both GPU+CPU and CPU-only paths', async () => {
        vi.stubGlobal('crossOriginIsolated', true);
        vi.stubGlobal('navigator', {hardwareConcurrency: 8, deviceMemory: 8});
        const gpuFail = hunyuanEngine();
        gpuFail.loadModel.mockRejectedValue(new Error('gpu failed'));
        const cpuMtFail = hunyuanEngine();
        cpuMtFail.loadModel.mockRejectedValue(new Error('pthread failed'));
        cpuMtFail.exit.mockRejectedValueOnce(new Error('exit failed'));
        const cpuSingle = hunyuanEngine('单线程成功');
        mocks.engine
            .mockReturnValueOnce(gpuFail)
            .mockReturnValueOnce(cpuMtFail)
            .mockReturnValueOnce(cpuSingle);
        vi.stubGlobal('WebAssembly', {Suspending: class {}});
        vi.stubGlobal('navigator', {...hardwareGpu(), hardwareConcurrency: 8, deviceMemory: 8});
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const scope = await start();
        const hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};
        expect(await reply(scope, {...hunyuanCommand, requestId: 1})).toMatchObject({success: true, result: '单线程成功', backend: 'wasm'});
        expect(gpuFail.loadModel).toHaveBeenCalledWith([expect.any(Blob)], expect.objectContaining({n_gpu_layers: 99, n_threads: 4}));
        expect(cpuMtFail.loadModel).toHaveBeenCalledWith([expect.any(Blob)], expect.objectContaining({n_gpu_layers: 0, n_threads: 4}));
        expect(cpuSingle.loadModel).toHaveBeenCalledWith([expect.any(Blob)], expect.objectContaining({n_gpu_layers: 0, n_threads: 1}));

        // CPU-only multi-thread failure -> falls back directly to n_threads: 1.
        vi.resetModules();
        vi.stubGlobal('WebAssembly', {});
        const cpuMtFail2 = hunyuanEngine();
        cpuMtFail2.loadModel.mockRejectedValue(new Error('pthread blocked'));
        const cpuSingle2 = hunyuanEngine('回退单线程');
        mocks.engine.mockReturnValueOnce(cpuMtFail2).mockReturnValueOnce(cpuSingle2);
        const scope2 = await start();
        expect(await reply(scope2, {...hunyuanCommand, requestId: 2})).toMatchObject({success: true, result: '回退单线程', backend: 'wasm'});
        expect(cpuMtFail2.loadModel).toHaveBeenCalledWith([expect.any(Blob)], expect.objectContaining({n_gpu_layers: 0, n_threads: 4}));
        expect(cpuSingle2.loadModel).toHaveBeenCalledWith([expect.any(Blob)], expect.objectContaining({n_gpu_layers: 0, n_threads: 1}));
    });

    it('re-runs only missing or corrupted indices when a packed Hy-MT output is partially valid', async () => {
        const PREFIX = '__FR_LOCAL_BATCH_V1__:';
        const engine = hunyuanEngine();
        mocks.engine.mockReturnValue(engine);
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const scope = await start();
        const hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};
        engine.createChatCompletion
            .mockImplementationOnce(streamHunyuanChunks([{content: '[0] 第一。\n[2] 第三。', finish_reason: 'stop'}]))
            .mockImplementationOnce(streamHunyuanChunks([{content: '补跑第二。', finish_reason: 'stop'}]));
        const partialRes = await reply(scope, {...hunyuanCommand, requestId: 1, text: `${PREFIX}${JSON.stringify(['One.', 'Two.', 'Three.'])}`});
        expect(partialRes).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['第一。', '补跑第二。', '第三。'])}`});
        expect(engine.createChatCompletion).toHaveBeenCalledTimes(2);

        // Unsupported OPUS language pair handled cleanly inside previousEngine lookup.
        expect(await reply(scope, {...command, requestId: 2, sourceLanguage: 'fr', targetLanguage: 'zh'}))
            .toMatchObject({success: false, error: 'LOCAL_TRANSLATION_LANGUAGE_UNSUPPORTED'});

        // groupOpusChunksByLength handles blank/whitespace-only inputs.
        const {groupOpusChunksByLength} = await import('@/src/features/local-translation/offscreen/translation.worker');
        expect(groupOpusChunksByLength(['', '   '])).toEqual([]);

        // Cancel and timeout detected at the start of subsequent OPUS groups.
        vi.resetModules();
        let groupCall = 0;
        let freshScope!: Awaited<ReturnType<typeof start>>;
        const multiGroupTranslator = Object.assign(vi.fn(async (input: string | string[]) => {
            groupCall += 1;
            if (groupCall === 1) {
                freshScope.send({requestId: 30, type: 'cancel'});
            }
            return Array.isArray(input) ? input.map(() => ({translation_text: 'ok'})) : [{translation_text: 'ok'}];
        }), {dispose: mocks.dispose});
        mocks.pipeline.mockResolvedValue(multiGroupTranslator);
        freshScope = await start();
        const sevenChunks = ['P1.', 'P2.', 'P3.', 'P4.', 'P5.', 'P6.', 'P7.'].join('\n\n');
        freshScope.send({...command, requestId: 30, text: sevenChunks});
        await vi.waitFor(() => expect(freshScope.postMessage.mock.calls.some(([m]) => m.requestId === 30)).toBe(true));
        expect(freshScope.postMessage.mock.calls.find(([m]) => m.requestId === 30)![0]).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_CANCELLED'});
        // Timeout between OPUS groups (using fake timers only for requestId 31).
        vi.resetModules();
        vi.useFakeTimers();
        const timeoutScope = await start();
        let tGroup = 0;
        mocks.pipeline.mockResolvedValue(Object.assign(vi.fn(async (input: string | string[]) => {
            tGroup += 1;
            if (tGroup === 1) vi.advanceTimersByTime(90_000);
            return Array.isArray(input) ? input.map(() => ({translation_text: 'ok'})) : [{translation_text: 'ok'}];
        }), {dispose: mocks.dispose}));
        timeoutScope.send({...command, requestId: 31, text: sevenChunks});
        await vi.advanceTimersByTimeAsync(10);
        expect(timeoutScope.postMessage.mock.calls.find(([m]) => m.requestId === 31)?.[0]).toMatchObject({success: false, error: 'LOCAL_TRANSLATION_TIMEOUT'});
        vi.useRealTimers();
    });

    it('runs packed OPUS batches through groupOpusChunksByLength(6) and packed Hy-MT with automatic single-cue fallback', async () => {
        const PREFIX = '__FR_LOCAL_BATCH_V1__:';
        const opusBatch = Object.assign(vi.fn(async (input: string | string[]) => (
            Array.isArray(input) ? input.map(text => ({translation_text: `译:${text}`})) : [{translation_text: `译:${input}`}]
        )), {dispose: mocks.dispose});
        mocks.pipeline.mockResolvedValue(opusBatch);
        const scope = await start();

        const cues = ['Hi.', 'Hello world.', 'Hi.', 'Short.', 'Medium sentence.', 'Another cue.', 'One more.'];
        const opusReply = await reply(scope, {...command, requestId: 1, text: `${PREFIX}${JSON.stringify(cues)}`});
        expect(opusReply).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(cues.map(c => `译:${c}`))}`});
        // 6 个唯一分块打包为单次数组推理，不再逐条拆分。
        expect(opusBatch).toHaveBeenCalledOnce();
        expect(Array.isArray(opusBatch.mock.calls[0]![0])).toBe(true);
        expect(opusBatch.mock.calls[0]![0]).toHaveLength(6);

        const engine = hunyuanEngine();
        mocks.engine.mockReturnValue(engine);
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};

        engine.createChatCompletion.mockImplementationOnce(streamHunyuanChunks([
            {content: '[0] 第一句。\n[1] 第二句。', finish_reason: 'stop'},
        ]));
        const packedOk = await reply(scope, {...hunyuanCommand, requestId: 2, text: `${PREFIX}${JSON.stringify(['First.', 'Second.'])}`});
        expect(packedOk).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['第一句。', '第二句。'])}`});
        expect(engine.createChatCompletion).toHaveBeenCalledWith(expect.objectContaining({cache_prompt: true}));

        // 编号错位 -> 自动回退到逐条单句翻译。
        engine.createChatCompletion
            .mockImplementationOnce(streamHunyuanChunks([{content: '无编号合并输出', finish_reason: 'stop'}]))
            .mockImplementationOnce(streamHunyuanChunks([{content: '单句甲', finish_reason: 'stop'}]))
            .mockImplementationOnce(streamHunyuanChunks([{content: '单句乙', finish_reason: 'stop'}]));
        const fallbackMismatch = await reply(scope, {...hunyuanCommand, requestId: 3, text: `${PREFIX}${JSON.stringify(['A.', 'B.'])}`});
        expect(fallbackMismatch).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['单句甲', '单句乙'])}`});

        // 含换行或 [0] 字面标记 -> 跳过编号合批直接逐条翻译。
        engine.createChatCompletion
            .mockImplementationOnce(streamHunyuanChunks([{content: '逐条一', finish_reason: 'stop'}]))
            .mockImplementationOnce(streamHunyuanChunks([{content: '逐条二', finish_reason: 'stop'}]));
        const fallbackLiteral = await reply(scope, {...hunyuanCommand, requestId: 4, text: `${PREFIX}${JSON.stringify(['Line [0].', 'Second.'])}`});
        expect(fallbackLiteral).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['逐条一', '逐条二'])}`});

        // 输出截断 (finish_reason === 'length') -> 自动回退单句。
        engine.createChatCompletion
            .mockImplementationOnce(streamHunyuanChunks([{content: '[0] 截断', finish_reason: 'length'}]))
            .mockImplementationOnce(streamHunyuanChunks([{content: '完整甲', finish_reason: 'stop'}]))
            .mockImplementationOnce(streamHunyuanChunks([{content: '完整乙', finish_reason: 'stop'}]));
        const fallbackLength = await reply(scope, {...hunyuanCommand, requestId: 5, text: `${PREFIX}${JSON.stringify(['Cut A.', 'Cut B.'])}`});
        expect(fallbackLength).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['完整甲', '完整乙'])}`});
    });

    it('packs only eligible single-line Hy-MT items in mixed batches, preserves original indices, and skips packing when fewer than 2 items are eligible', async () => {
        const PREFIX = '__FR_LOCAL_BATCH_V1__:';
        const engine = hunyuanEngine();
        mocks.engine.mockReturnValue(engine);
        mocks.artifacts.mockReturnValue([{}]);
        mocks.artifactBlob.mockResolvedValue(new Blob(['model']));
        const scope = await start();
        const hunyuanCommand = {...command, model: LOCAL_TRANSLATION_MODEL_IDS.hunyuan};

        // 4 single-line bubbles + 1 multi-line bubble in the middle -> 1 packed call for the 4 eligible items + 1 chunked call for the multi-line item.
        const mixedPrompts: string[] = [];
        engine.createChatCompletion
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                mixedPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '[0] 气泡零\n[1] 气泡二\n[2] 气泡三\n[3] 气泡四'}}]});
            })
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                mixedPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '上行'}}]});
            })
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                mixedPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '下行'}}]});
            });
        const mixedInput = ['Zero.', 'LineA\n\nLineB', 'Two.', 'Three.', 'Four.'];
        const mixedRes = await reply(scope, {...hunyuanCommand, requestId: 1, text: `${PREFIX}${JSON.stringify(mixedInput)}`});
        expect(mixedRes).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['气泡零', '上行\n\n下行', '气泡二', '气泡三', '气泡四'])}`});
        expect(engine.createChatCompletion).toHaveBeenCalledTimes(3);
        expect(mixedPrompts[0]).toContain('[0] Zero.\n[1] Two.\n[2] Three.\n[3] Four.');
        expect(mixedPrompts[0]).not.toContain('LineA');
        expect(mixedPrompts[1]).toContain('LineA');
        expect(mixedPrompts[2]).toContain('LineB');

        // Mixed batch with [n] literal marker + partial packed parse -> re-runs only unparsed index and the [n] item.
        engine.createChatCompletion.mockClear();
        const partialPrompts: string[] = [];
        engine.createChatCompletion
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                partialPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '[0] 零\n[2] 三'}}]});
            })
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                partialPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '补跑一'}}]});
            })
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                partialPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '字面标记'}}]});
            });
        const markerInput = ['Alpha.', 'Beta.', 'Note [0].', 'Gamma.'];
        const markerRes = await reply(scope, {...hunyuanCommand, requestId: 2, text: `${PREFIX}${JSON.stringify(markerInput)}`});
        expect(markerRes).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['零', '补跑一', '字面标记', '三'])}`});
        expect(engine.createChatCompletion).toHaveBeenCalledTimes(3);
        expect(partialPrompts[0]).toContain('[0] Alpha.\n[1] Beta.\n[2] Gamma.');
        expect(partialPrompts[1]).toContain('Beta.');
        expect(partialPrompts[2]).toContain('Note [0].');

        // < 2 packable items -> skips packed prompt entirely and translates directly per item.
        engine.createChatCompletion.mockClear();
        const directPrompts: string[] = [];
        engine.createChatCompletion
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                directPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '单条一'}}]});
            })
            .mockImplementationOnce(async (options: {messages?: Array<{content: string}>; onData?: (chunk: unknown) => void}) => {
                directPrompts.push(options.messages?.[0]?.content ?? '');
                options.onData?.({choices: [{finish_reason: 'stop', delta: {content: '字面二'}}]});
            });
        const fewerThanTwo = ['OnlyOne.', 'Has [1] marker.'];
        const fewerRes = await reply(scope, {...hunyuanCommand, requestId: 3, text: `${PREFIX}${JSON.stringify(fewerThanTwo)}`});
        expect(fewerRes).toMatchObject({success: true, result: `${PREFIX}${JSON.stringify(['单条一', '字面二'])}`});
        expect(engine.createChatCompletion).toHaveBeenCalledTimes(2);
        expect(directPrompts[0]).not.toContain('[0] OnlyOne.');
        expect(directPrompts[1]).not.toContain('[0] ');
    });
});
