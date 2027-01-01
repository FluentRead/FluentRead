/**
 * @file tests/mangaInferenceClient.test.ts
 * 文件职责：验证漫画推理客户端的真实请求队列、Worker 重建与资源生命周期。
 * 主要内容：用可控消息端口和假时钟覆盖阶段超时、立即取消与有界收尾、暖机复用和无人端口释放、失败回退、旧消息和释放；真实 Worker 处理器联测取消超时后的修补阶段时限，共享推理预算使用真实实现。
 * 模块边界：不下载模型、不模拟 GPU 算子；断言可观察结果与资源释放，不改生产代码或共享配置。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {MangaInferenceMessage, MangaInferenceResponse} from '@/src/features/image-translation/runtime/offscreen/mangaInferenceClient';
import type {ImageTextSegmentationSource} from '@/src/features/image-translation/ocr/imageTextSegmentation';
import {createLocalModelResidencyCoordinator} from '@/src/shared/onnx/modelResidency';

type ClientModule = typeof import('@/src/features/image-translation/runtime/offscreen/mangaInferenceClient');
type Client = ReturnType<ClientModule['createMangaInferenceClient']>;

class ControlledWorker {
    onmessage: ((event: MessageEvent<MangaInferenceResponse>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    postMessage = vi.fn<(message: MangaInferenceMessage,transfer?:Transferable[]) => void>();
    terminate = vi.fn();
    get latest(): MangaInferenceMessage { return this.postMessage.mock.calls.at(-1)![0]; }
    emit(response: Partial<MangaInferenceResponse> = {success: true}) {
        this.onmessage?.({data: {requestId: this.latest.requestId, ...response}} as MessageEvent<MangaInferenceResponse>);
    }
    fail(message: string) { this.onerror?.({message} as ErrorEvent); }
}

function observe<T>(promise: Promise<T>) {
    return promise.then(value => ({status: 'fulfilled' as const, value}), reason => ({status: 'rejected' as const, reason}));
}
const flush = () => vi.advanceTimersByTimeAsync(0);
let module: ClientModule;
const clients: Client[] = [];

function harness() {
    const workers: ControlledWorker[] = [];
    const createWorker = vi.fn(() => {
        const worker = new ControlledWorker();
        workers.push(worker);
        return worker as unknown as Worker;
    });
    const client = module.createMangaInferenceClient(createWorker);
    clients.push(client);
    return {client, workers, createWorker};
}

beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {hardwareConcurrency: 2, deviceMemory: 4});
    vi.stubGlobal('chrome', undefined);
    vi.stubGlobal('self', {location: {href: 'https://extension.test/offscreen/index.html'}});
    module = await import('@/src/features/image-translation/runtime/offscreen/mangaInferenceClient');
});

afterEach(() => {
    for (const client of clients.splice(0)) client.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.doUnmock('onnxruntime-web/webgpu');
    vi.doUnmock('@/src/features/image-translation/ocr/mangaOcr');
    vi.doUnmock('@/src/features/image-translation/inpainting/mangaInpainting');
});

describe('图片 CPU/WASM 偏好和诊断', () => {
    it('已到期但迟到的暖机清理回调不能关闭新任务持有的 Worker', async () => {
        const timer = vi.spyOn(globalThis, 'setTimeout');
        const {client, workers} = harness(), abort = new AbortController();
        const canceled = observe(client.prepare('ocr', abort.signal)); await flush(); abort.abort();
        await canceled; workers[0].emit(); await flush();
        const idle = timer.mock.calls.find(([, delay]) => delay === 180_000)![0] as () => void;
        const active = client.request({type: 'recognize'}); await flush(); idle();
        expect(workers[0].terminate).not.toHaveBeenCalled(); workers[0].emit(); await active;
    });
    it('切换后可选分割保持逻辑就绪并重新获得空闲释放期限', async () => {
        const h = harness(); await prepareText(h);
        h.client.setBackend('cpu');
        const recognize = h.client.request({type: 'recognize'}); await flush();
        expect(h.workers[1].latest.cpu).toBe(true); h.workers[1].emit(); await recognize;
        const segment = h.client.segmentText(inputText); await flush();
        h.workers[1].emit({success: true, result: outputText()}); await segment;
        await vi.advanceTimersByTimeAsync(180_000);
        expect(h.workers[1].latest.type).toBe('dispose-seg'); h.workers[1].emit(); await flush();
        // recognize 成功已恢复 ocr 端口，分割空闲释放不会误杀活跃 OCR；释放 ocr 后才终止 Worker。
        expect(h.workers[1].terminate).not.toHaveBeenCalled();
        const releaseOcr = h.client.release('ocr'); await flush();
        h.workers[1].emit(); await releaseOcr;
        expect(h.workers[1].terminate).toHaveBeenCalledOnce();
    });
    it('取消 CPU 准备立即发布取消状态，迟到初始化不恢复页面状态', async () => {
        const {client, workers} = harness(), abort = new AbortController(); client.setBackend('cpu');
        const pending = observe(client.prepare('ocr', abort.signal)); await flush(); abort.abort();
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        workers[0].emit({stage: 'initializing'}); expect(client.getDiagnostics().stage).toBe('canceled');
        workers[0].emit(); await flush(); expect(client.getDiagnostics().stage).toBe('canceled');
    });
    it.each(['prepare-ocr', 'prepare-inpaint', 'prepare-seg', 'recognize', 'inpaint'] as const)('%s 首条消息即 CPU，初始化和推理从首次采用 120 秒预算，失败不再重试', async type => {
        const {client, workers} = harness();
        client.setBackend('cpu');
        const pending = observe(client.request({type}));
        await flush();
        expect(workers[0].latest.cpu).toBe(true);
        expect(client.getDiagnostics()).toMatchObject({preference: 'cpu', cpuFallback: false});
        await vi.advanceTimersByTimeAsync(60_001);
        expect(workers).toHaveLength(1);
        for (const stage of ['initializing', 'recognizing'] as const) {
            workers[0].emit({stage});
            expect(client.getDiagnostics().stage).toBe(stage);
            await vi.advanceTimersByTimeAsync(119_999);
            expect(workers[0].terminate).not.toHaveBeenCalled();
        }
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {message: expect.stringContaining('超时')}});
        expect(workers).toHaveLength(1);
        expect(client.getDiagnostics()).toMatchObject({stage: 'error', executionProviders: []});
    });

    it('切换只在串行请求边界重建，CPU 与自动可往返且旧响应不能覆盖新诊断', async () => {
        const {client, workers} = harness();
        expect(client.getDiagnostics()).toEqual({preference: 'auto', cpuFallback: false, stage: 'idle', executionProviders: []});
        const first = client.prepare('ocr'); await flush();
        const stale = workers[0].onmessage!;
        workers[0].emit({executionProviders: ['webgpu', 'wasm']});
        expect(client.getDiagnostics().executionProviders).toEqual(['webgpu', 'wasm']);
        const snapshot = client.getDiagnostics(); snapshot.executionProviders.length = 0;
        expect(client.getDiagnostics().executionProviders).toHaveLength(2);
        client.setBackend('cpu');
        const next = client.request({type: 'recognize', image: 'next'});
        await flush(); expect(workers[0].terminate).not.toHaveBeenCalled();
        workers[0].emit(); await first; await flush();
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers[1].latest.cpu).toBe(true);
        stale({data: {requestId: 1, executionProviders: ['webgpu'], stage: 'initializing'}} as MessageEvent<MangaInferenceResponse>);
        workers[1].emit({stage: 'recognizing', executionProviders: ['wasm']});
        expect(client.getDiagnostics()).toMatchObject({stage: 'recognizing', executionProviders: ['wasm']});
        workers[1].emit({success: true, result: {results: []}}); await next;
        expect(client.getDiagnostics().stage).toBe('completed');
        client.setBackend('auto');
        const back = client.prepare('inpaint'); await flush();
        expect(workers[2].latest.cpu).toBe(false); workers[2].emit(); await back;
        client.dispose(); expect(client.getDiagnostics().stage).toBe('idle');
    });

    it('CPU 偏好跨释放和重新创建保留，自动回退可诊断，旧请求阶段不泄漏', async () => {
        const {client, workers} = harness();
        const first = client.request({type: 'recognize'}); await flush();
        workers[0].fail('GPU failure'); await flush();
        expect(client.getDiagnostics().cpuFallback).toBe(true);
        workers[1].emit({executionProviders: ['wasm']}); workers[1].emit(); await first;
        client.setBackend('cpu'); client.dispose();
        const prepare = client.prepare('ocr'); await flush(); workers[2].emit(); await prepare;
        const release = client.release('ocr'); await flush(); workers[2].emit(); await release;
        const again = client.prepare('ocr'); await flush();
        expect(workers[3].latest.cpu).toBe(true); workers[3].emit(); await again;
        expect(client.getDiagnostics().cpuFallback).toBe(false);
    });

    it('切换偏好前已取消的排队请求不终止当前端口，也不创建新 Worker', async () => {
        const {client, workers} = harness();
        const first = client.prepare('ocr'); await flush();
        client.setBackend('cpu');
        const abort = new AbortController(), queued = observe(client.request({type: 'recognize'}, abort.signal));
        abort.abort(); workers[0].emit(); await first;
        await expect(queued).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await flush(); expect(workers).toHaveLength(1); expect(workers[0].terminate).not.toHaveBeenCalled();
    });

    it('缺少 JSPI 运行时能力时立即返回错误，不重复重建 CPU Worker', async () => {
        const {client, workers} = harness();
        const request = client.request({type: 'recognize'}); await flush();
        workers[0].fail('ONNX_WASM_JSPI_UNSUPPORTED: WebAssembly JSPI is required');
        await expect(request).rejects.toThrow('ONNX_WASM_JSPI_UNSUPPORTED');
        expect(workers).toHaveLength(1);
    });

    it('prepare 仅在 OCR 请求携带 sourceLanguage 时透传给 Worker', async () => {
        const {client, workers} = harness();
        const ocrPrep = client.prepare('ocr', undefined, undefined, 'en'); await flush();
        expect(workers[0].latest).toMatchObject({type: 'prepare-ocr', sourceLanguage: 'en'});
        workers[0].emit(); await ocrPrep;
        const inpaintPrep = client.prepare('inpaint', undefined, undefined, 'en'); await flush();
        expect(workers[0].latest.type).toBe('prepare-inpaint');
        expect(workers[0].latest.sourceLanguage).toBeUndefined();
        workers[0].emit(); await inpaintPrep;
    });
});

describe('漫画独立 Worker 客户端', () => {
    it('解析同源资源 URL，并延迟创建模块 Worker', async () => {
        expect(module.mangaExtensionUrl('../worker.js')).toBe('https://extension.test/worker.js');
        const getURL = vi.fn(path => `chrome-extension://fixture/${path}`);
        vi.stubGlobal('chrome', {runtime: {getURL}});
        expect(module.mangaExtensionUrl('model.bin')).toBe('chrome-extension://fixture/model.bin');
        vi.stubGlobal('self', undefined);
        expect(module.mangaExtensionUrl('model.bin')).toBe('chrome-extension://fixture/model.bin');
        const browserRuntime = {
            prefix: 'moz-extension://fixture/',
            getURL(path: string) { return `${this.prefix}${path}`; },
        };
        vi.stubGlobal('browser', {runtime: browserRuntime});
        expect(module.mangaExtensionUrl('model.bin')).toBe('moz-extension://fixture/model.bin');
        vi.stubGlobal('self', {location: {href: 'https://extension.test/offscreen/index.html'}});
        vi.stubGlobal('browser', {runtime: {getURL: () => ''}});
        expect(module.mangaExtensionUrl('../fallback.js')).toBe('https://extension.test/fallback.js');
        const {resolveExtensionAssetUrl} = await import('@/src/shared/onnx/workerHelpers');
        vi.stubGlobal('location', {href: 'https://global.test/offscreen/index.html'});
        expect(resolveExtensionAssetUrl('../default.js')).toBe('https://global.test/default.js');
        expect(resolveExtensionAssetUrl('../string.js', 'https://string.test/offscreen/index.html')).toBe('https://string.test/string.js');
        vi.stubGlobal('browser', undefined);
        const worker = new ControlledWorker();
        const WorkerConstructor = vi.fn(function () { return worker; });
        vi.stubGlobal('Worker', WorkerConstructor);
        expect(WorkerConstructor).not.toHaveBeenCalled();
        const result = module.mangaInferenceClient.request({type: 'recognize', image: 'data:image/png;base64,AA=='});
        clients.push(module.mangaInferenceClient);
        await flush();
        expect(WorkerConstructor).toHaveBeenCalledWith('chrome-extension://fixture/mangaInferenceWorker.js', {type: 'module'});
        worker.emit({success: true, result: {results: []}});
        await expect(result).resolves.toEqual({results: []});
    });

    it('串行准备两种模型，复用端口并完整转发真实进度与推理结果', async () => {
        const {client, workers, createWorker} = harness();
        const progress = vi.fn();
        const ocr = client.prepare('ocr', undefined, progress);
        const painter = client.prepare('inpaint');
        await flush();
        const worker = workers[0];
        const defaultMirror = {preference: 'auto', customMirrorUrl: '', probes: []};
        expect(worker.latest).toEqual({type: 'prepare-ocr', requestId: 1, cpu: false, mirrorState: defaultMirror});
        expect(worker.postMessage).toHaveBeenCalledOnce();
        worker.emit({stage: 'preparing', percent: 0});
        worker.emit({stage: 'initializing'});
        expect(progress.mock.calls).toEqual([['preparing', 0], ['initializing', undefined]]);
        worker.emit();
        await ocr;
        await flush();
        expect(worker.latest).toEqual({type: 'prepare-inpaint', requestId: 2, cpu: false, mirrorState: defaultMirror});
        worker.emit({stage: 'preparing', percent: 75});
        worker.emit();
        await painter;
        const page = {results: []};
        const recognized = client.request({type: 'recognize', image: 'page', profile: 'image'}, undefined, progress);
        await flush();
        expect(worker.latest).toMatchObject({type: 'recognize', image: 'page', profile: 'image', requestId: 3});
        worker.emit({stage: 'recognizing'});
        worker.emit({success: true, result: page});
        await expect(recognized).resolves.toBe(page);
        const patch = {image: new Float32Array([1, 2, 3]), mask: new Float32Array([1]), width: 1, height: 1};
        const painted = client.request({type: 'inpaint', patch});
        await flush();
        expect(worker.latest).toMatchObject({type: 'inpaint', patch, requestId: 4});
        const output = new Float32Array([0.5]);
        worker.emit({success: true, result: output});
        await expect(painted).resolves.toBe(output);
        expect(createWorker).toHaveBeenCalledOnce();
        expect(worker.onmessage).toBeNull();
        expect(worker.onerror).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('GPU 失败只重建一次 CPU Worker，后续请求保持 CPU 后端', async () => {
        const {client, workers} = harness();
        const result = client.request({type: 'recognize', image: 'same-page'});
        await flush();
        workers[0].emit({success: false, error: 'GPU device lost'});
        await flush();
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers[1].latest).toEqual({type: 'recognize', image: 'same-page', requestId: 2, cpu: true, mirrorState: {preference: 'auto', customMirrorUrl: '', probes: []}});
        workers[1].emit({success: true, result: {results: []}});
        await expect(result).resolves.toEqual({results: []});
        const next = client.prepare('ocr');
        await flush();
        expect(workers[1].latest).toMatchObject({type: 'prepare-ocr', cpu: true, requestId: 3});
        workers[1].emit();
        await next;
        expect(workers).toHaveLength(2);
    });

    it.each([undefined, '', 'CPU init failed'])('CPU 失败不进行第三次尝试，并保留错误 %s', async error => {
        const {client, workers} = harness();
        const result = observe(client.prepare('ocr'));
        await flush();
        workers[0].emit({success: false, error: 'GPU init failed'});
        await flush();
        workers[1].emit({success: false, error});
        await expect(result).resolves.toMatchObject({status: 'rejected', reason: {message: error || '漫画推理失败'}});
        expect(workers).toHaveLength(2);
        expect(workers[1].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        const next = client.request({type: 'recognize', image: 'next'});
        await flush();
        expect(workers[2].latest.cpu).toBe(true);
        workers[2].emit();
        await next;
    });

    it.each(['script failed', ''])('处理 Worker error 事件并释放失败实例：%s', async message => {
        const {client, workers} = harness();
        const result = observe(client.request({type: 'inpaint'}));
        await flush();
        workers[0].fail('GPU crashed');
        await flush();
        workers[1].fail(message);
        await expect(result).resolves.toMatchObject({status: 'rejected', reason: {message: message || '漫画推理 Worker 已停止'}});
        expect(workers.every(worker => worker.terminate.mock.calls.length === 1)).toBe(true);
    });

    it.each([new Error('cannot clone'), 'cannot clone'])('postMessage 同步抛错也清理监听器、计时器并限次重试：%s', async error => {
        const {client, workers, createWorker} = harness();
        createWorker.mockImplementation(() => {
            const worker = new ControlledWorker();
            worker.postMessage.mockImplementation(() => { throw error; });
            workers.push(worker);
            return worker as unknown as Worker;
        });
        await expect(client.request({type: 'recognize', image: 'page'})).rejects.toThrow('cannot clone');
        expect(workers).toHaveLength(2);
        for (const worker of workers) {
            expect(worker.terminate).toHaveBeenCalledOnce();
            expect(worker.onmessage).toBeNull();
            expect(worker.onerror).toBeNull();
        }
        expect(vi.getTimerCount()).toBe(0);
    });

    it('recognize 处于 preparing 阶段取消时不硬杀下载 Worker；已 detached 缓冲重试时拒绝发送空缓冲', async () => {
        const {client, workers} = harness();
        const abort = new AbortController();
        const pending = observe(client.request({type: 'recognize', image: 'page'}, abort.signal));
        await flush();
        workers[0].emit({requestId: 1, stage: 'preparing', percent: 25});
        abort.abort();
        // 调用方等待 Promise 立即拒绝为 AbortError，但底层下载 Worker 不被硬杀。
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        vi.advanceTimersByTime(5_000);
        await flush();
        expect(workers[0].postMessage).toHaveBeenCalledTimes(1);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        workers[0].emit({requestId: 1, success: true, result: {results: []}});

        const detachedPatch = {
            image: new Float32Array(4),
            mask: new Float32Array(4),
            size: 2,
            x: 0, y: 0, width: 2, height: 2,
        };
        const {client: patchClient, workers: patchWorkers} = harness();
        const patchReq = observe(patchClient.request({type: 'inpaint', patch: detachedPatch as never, transferInputs: true}));
        await flush();
        Object.defineProperty(detachedPatch.image, 'byteLength', {value: 0, configurable: true});
        patchWorkers[0].emit({success: false, error: 'GPU inpaint failed'});
        await flush();
        await expect(patchReq).resolves.toMatchObject({status: 'rejected', reason: {message: 'GPU inpaint failed'}});
        expect(patchWorkers).toHaveLength(1);
    });

    it('Worker 构造失败允许一次 CPU 重建，失败后队列仍能继续', async () => {
        const {client, workers, createWorker} = harness();
        createWorker.mockImplementationOnce(() => { throw new Error('GPU worker unavailable'); });
        const result = client.prepare('ocr');
        await flush();
        expect(createWorker).toHaveBeenCalledTimes(2);
        expect(workers[0].latest.cpu).toBe(true);
        workers[0].emit();
        await result;
    });

    it('忽略缺失消息、错误请求 ID，以及已终止 Worker 的延迟消息和错误', async () => {
        const {client, workers} = harness();
        const progress = vi.fn();
        const result = client.prepare('ocr', undefined, progress);
        await flush();
        const oldMessage = workers[0].onmessage!;
        const oldError = workers[0].onerror!;
        oldMessage({data: undefined} as unknown as MessageEvent<MangaInferenceResponse>);
        workers[0].emit({requestId: 99, stage: 'recognizing'});
        workers[0].emit({requestId: 99, success: true});
        expect(progress).not.toHaveBeenCalled();
        workers[0].emit({success: false, error: 'retry'});
        await flush();
        progress.mockClear();
        oldMessage({data: {requestId: 1, success: true}} as MessageEvent<MangaInferenceResponse>);
        oldError({message: 'late crash'} as ErrorEvent);
        expect(workers[1].terminate).not.toHaveBeenCalled();
        expect(workers[1].onmessage).not.toBeNull();
        workers[1].emit({stage: 'initializing', percent: 100});
        workers[1].emit();
        await result;
        expect(progress.mock.calls).toEqual([['initializing', 100]]);
        const next = client.prepare('inpaint');
        await flush();
        workers[1].emit({requestId: 2, success: false, error: 'old response'});
        expect(workers[1].onmessage).not.toBeNull();
        workers[1].emit();
        await next;
    });

    it('已取消的请求不创建 Worker，排队取消立即结束且不终止当前任务', async () => {
        const {client, workers, createWorker} = harness();
        const aborted = new AbortController();
        aborted.abort();
        await expect(client.prepare('ocr', aborted.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(createWorker).not.toHaveBeenCalled();
        const active = client.prepare('ocr');
        const queuedSignal = new AbortController();
        const queued = observe(client.prepare('inpaint', queuedSignal.signal));
        await flush();
        queuedSignal.abort();
        await expect(queued).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(workers[0].terminate).not.toHaveBeenCalled();
        workers[0].emit();
        await active;
        await flush();
        expect(workers[0].postMessage).toHaveBeenCalledOnce();
        const next = client.prepare('inpaint');
        await flush();
        workers[0].emit();
        await next;
    });

    it('运行中取消立即结束调用方等待，超过 1.5 秒仍未收尾才硬终止，不回退 CPU', async () => {
        const {client, workers} = harness();
        const controller = new AbortController();
        const add = vi.spyOn(controller.signal, 'addEventListener');
        const remove = vi.spyOn(controller.signal, 'removeEventListener');
        const result = observe(client.request({type: 'recognize', image: 'page'}, controller.signal));
        await flush();
        controller.abort();
        await expect(result).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await flush();
        expect(workers[0].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_499);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(workers).toHaveLength(1);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(remove.mock.calls.map(call => call[1])).toEqual(expect.arrayContaining(add.mock.calls.map(call => call[1])));
        expect(vi.getTimerCount()).toBe(0);
        const next = client.prepare('ocr');
        await flush();
        expect(workers[1].latest.cpu).toBe(false);
        workers[1].emit();
        await next;
    });

    it('已取消推理在收尾窗口内完成时丢弃结果和进度，保留 OCR 与修补模型并复用同一 Worker', async () => {
        const {client, workers, createWorker} = harness();
        for (const kind of ['ocr', 'inpaint'] as const) {
            const prepared = client.prepare(kind);
            await flush(); workers[0].emit(); await prepared;
        }
        const controller = new AbortController(), progress = vi.fn();
        const canceled = observe(client.request({type: 'recognize', image: 'old-page'}, controller.signal, progress));
        await flush();
        const oldMessage = workers[0].onmessage!;
        const oldError = workers[0].onerror!;
        const oldId = workers[0].latest.requestId;
        controller.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        const next = client.request<Float32Array>({type: 'inpaint'});
        await vi.advanceTimersByTimeAsync(1_000);
        expect(workers[0].postMessage.mock.calls.map(([message]) => message.type)).toEqual(['prepare-ocr', 'prepare-inpaint', 'recognize', 'cancel']);
        workers[0].emit({stage: 'recognizing', percent: 99});
        workers[0].emit({success: true, result: {results: []}});
        await flush();
        expect(progress).not.toHaveBeenCalled();
        expect(workers[0].latest.type).toBe('inpaint');
        // 已完成的旧 handler 即使迟到也不能清除新请求的监听器。
        oldMessage({data: {requestId: oldId, success: true}} as MessageEvent<MangaInferenceResponse>);
        oldError({message: 'late error from canceled page'} as ErrorEvent);
        const output = new Float32Array([0.5]);
        workers[0].emit({success: true, result: output});
        await expect(next).resolves.toBe(output);
        expect(createWorker).toHaveBeenCalledOnce();
        expect(workers[0].terminate).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        const releaseOcr = client.release('ocr');
        await flush(); workers[0].emit(); await releaseOcr;
        expect(workers[0].terminate).not.toHaveBeenCalled();
        const nextPainter = client.request({type: 'inpaint'});
        await flush(); workers[0].emit(); await nextPainter;
        expect(createWorker).toHaveBeenCalledOnce();
        const releasePainter = client.release('inpaint');
        await flush(); workers[0].emit(); await releasePainter;
        expect(workers[0].terminate).toHaveBeenCalledOnce();
    });

    it('取消模型准备立即返回，原下载和初始化完成后下一页复用，不发布旧页进度', async () => {
        const {client, workers, createWorker} = harness();
        const controller = new AbortController(), progress = vi.fn();
        const canceled = observe(client.prepare('ocr', controller.signal, progress));
        await flush();
        workers[0].emit({stage: 'preparing', percent: 10});
        progress.mockClear(); controller.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        const next = client.prepare('ocr');
        await vi.advanceTimersByTimeAsync(10_000);
        workers[0].emit({stage: 'initializing'});
        workers[0].emit();
        await flush();
        expect(workers[0].latest.requestId).toBe(2);
        workers[0].emit(); await next;
        expect(progress).not.toHaveBeenCalled();
        expect(createWorker).toHaveBeenCalledOnce();
        expect(workers[0].terminate).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('取消准备的无人 Worker 仅空闲保留三分钟，下一次任务重置期限且 dispose 立即清理', async () => {
        const {client, workers, createWorker} = harness();
        const controller = new AbortController();
        const canceled = observe(client.prepare('ocr', controller.signal));
        await flush(); controller.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        workers[0].emit(); await flush();
        await vi.advanceTimersByTimeAsync(179_999);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        const next = client.prepare('inpaint');
        await flush();
        await vi.advanceTimersByTimeAsync(1);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        workers[0].emit(); await next;
        expect(createWorker).toHaveBeenCalledOnce();
        client.dispose();
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        const orphan = new AbortController();
        const pending = observe(client.prepare('ocr', orphan.signal));
        await flush(); orphan.abort();
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        workers[1].emit(); await flush();
        await vi.advanceTimersByTimeAsync(180_000);
        expect(workers[1].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        const fresh = client.prepare('ocr');
        await flush(); expect(workers[2].latest.cpu).toBe(false);
        workers[2].emit(); await fresh;
    });

    it('取消后的模型阶段仍由超时看守，初始化失败硬终止且不重建 CPU', async () => {
        const {client, workers} = harness();
        const controller = new AbortController();
        const canceled = observe(client.prepare('ocr', controller.signal));
        await flush(); controller.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        workers[0].emit({stage: 'initializing'});
        await vi.advanceTimersByTimeAsync(15_000);
        expect(workers).toHaveLength(1);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('准备回复到达后同步取消仍留有空闲释放期限，已回复的旧代不能在 dispose 后取得端口', async () => {
        const {client, workers} = harness();
        const controller = new AbortController();
        const canceled = observe(client.prepare('ocr', controller.signal));
        await flush();
        workers[0].emit(); controller.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await vi.advanceTimersByTimeAsync(180_000);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        const oldGeneration = observe(client.prepare('ocr'));
        await flush();
        workers[1].emit(); client.dispose();
        await expect(oldGeneration).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(workers[1].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('下一条排队请求触发取消时，已完成 prepare 仍不得给旧调用方登记端口', async () => {
        const {client, workers} = harness();
        const controller = new AbortController();
        const canceled = observe(client.prepare('ocr', controller.signal));
        await flush();
        workers[0].postMessage.mockImplementationOnce(() => {
            controller.abort(); workers[0].emit();
        });
        const queued = client.request({type: 'dispose-inpaint'});
        workers[0].emit();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await queued;
        await vi.advanceTimersByTimeAsync(180_000);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('GPU 失败与取消同时发生时，不创建 CPU Worker', async () => {
        const {client, workers} = harness();
        const controller = new AbortController();
        const result = observe(client.prepare('ocr', controller.signal));
        await flush();
        workers[0].emit({success: false, error: 'GPU failed'});
        controller.abort();
        await expect(result).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await flush();
        expect(workers).toHaveLength(1);
    });

    it('CPU 回退通知触发取消时，在第二次 attempt 入口拒绝且不创建新 Worker', async () => {
        const {client, workers} = harness();
        const controller = new AbortController();
        const progress = vi.fn(() => controller.abort());
        const result = observe(client.prepare('ocr', controller.signal, progress));
        await flush();
        workers[0].emit({success: false, error: 'GPU failed'});
        await expect(result).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await flush();
        expect(progress.mock.calls).toEqual([['initializing']]);
        expect(workers).toHaveLength(1);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('两个客户端共享真实并行预算，等待预算时取消不阻塞后续请求', async () => {
        const first = harness(), second = harness();
        const busy = first.client.prepare('ocr');
        await flush();
        const controller = new AbortController();
        const waiting = observe(second.client.prepare('inpaint', controller.signal));
        await flush();
        expect(second.createWorker).not.toHaveBeenCalled();
        controller.abort();
        await expect(waiting).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        first.workers[0].emit();
        await busy;
        const next = second.client.prepare('inpaint');
        await flush();
        second.workers[0].emit();
        await next;
    });

    it('dispose 使尚未启动的旧代请求失效，新的请求可正常创建 Worker', async () => {
        const {client, workers, createWorker} = harness();
        const queued = observe(client.prepare('ocr'));
        client.dispose();
        await expect(queued).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(createWorker).not.toHaveBeenCalled();
        const next = client.prepare('inpaint');
        await flush();
        workers[0].emit();
        await next;
    });

    it('dispose 取消当前和排队任务，禁止已销毁代的 GPU 请求回退重建', async () => {
        const {client, workers} = harness();
        const active = observe(client.prepare('ocr'));
        const queued = observe(client.prepare('inpaint'));
        await flush();
        client.dispose();
        await flush();
        // 即使回归导致错误地启动 CPU 重试，也完成它，避免遗留未处理 Promise 干扰其他用例。
        workers[1]?.emit();
        await flush();
        expect(workers).toHaveLength(1);
        await expect(active).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await expect(queued).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(workers[0].terminate).toHaveBeenCalledOnce();
    });

    it('释放单个端口保留另一个，最后一个释放后终止 Worker 并恢复 GPU 首选', async () => {
        const {client, workers} = harness();
        const ocr = client.prepare('ocr');
        await flush();
        workers[0].emit({success: false, error: 'GPU init failed'});
        await flush();
        workers[1].emit();
        await ocr;
        const painter = client.prepare('inpaint');
        await flush();
        workers[1].emit();
        await painter;
        const releaseOcr = client.release('ocr');
        await flush();
        expect(workers[1].latest.type).toBe('dispose-ocr');
        workers[1].emit();
        await releaseOcr;
        expect(workers[1].terminate).not.toHaveBeenCalled();
        const releasePainter = client.release('inpaint');
        await flush();
        expect(workers[1].latest.type).toBe('dispose-inpaint');
        workers[1].emit();
        await releasePainter;
        expect(workers[1].terminate).toHaveBeenCalledOnce();
        await client.release('inpaint');
        const next = client.prepare('ocr');
        await flush();
        expect(workers[2].latest.cpu).toBe(false);
        workers[2].emit();
        await next;
    });

    it('释放失败不进行 CPU 重试，失败队列仍允许新的请求', async () => {
        const {client, workers} = harness();
        const prepare = client.prepare('ocr');
        await flush();
        workers[0].emit();
        await prepare;
        const release = observe(client.release('ocr'));
        await flush();
        workers[0].emit({success: false, error: 'release failed'});
        await expect(release).resolves.toMatchObject({status: 'rejected', reason: {message: 'release failed'}});
        expect(workers).toHaveLength(1);
        const next = client.prepare('ocr');
        await flush();
        workers[1].emit();
        await next;
    });
});

describe('漫画推理阶段超时契约', () => {
    it('真实 Worker 在 OCR 取消收尾超时后重建修补端口，用 recognizing 重置 15 秒初始化期限为完整 60 秒', async () => {
        const deferred = <T>() => {
            let resolve!: (value: T) => void;
            const promise = new Promise<T>(yes => { resolve = yes; });
            return {promise, resolve};
        };
        const initialization = deferred<void>();
        const inference = deferred<Float32Array>();
        const recognizing = deferred<{results: []}>();
        const painter = {run: vi.fn(() => inference.promise), release: vi.fn(async () => undefined)};
        const createPainter = vi.fn(async (_signal, progress: (percent?: number, initializing?: boolean) => void) => {
            progress(undefined, true);
            if (createPainter.mock.calls.length === 2) await initialization.promise;
            return painter;
        });
        const ort = {InferenceSession: {create: vi.fn()}};
        vi.doMock('onnxruntime-web/webgpu', () => ort);
        vi.doMock('@/src/features/image-translation/ocr/mangaOcr', () => ({
            createBrowserMangaOcr: vi.fn(async () => ({recognize: () => recognizing.promise, destroy: async () => undefined})),
        }));
        vi.doMock('@/src/features/image-translation/inpainting/mangaInpainting', () => ({createBrowserMangaInpainter: createPainter}));
        const {startMangaInferenceWorker} = await import('@/src/features/image-translation/runtime/offscreen/mangaInference.worker');
        const workers: ControlledWorker[] = [];
        const client = module.createMangaInferenceClient(() => {
            const worker = new ControlledWorker();
            const scope = {
                onmessage: undefined as ((event: MessageEvent<MangaInferenceMessage>) => void) | undefined,
                postMessage: (response: MangaInferenceResponse) => worker.onmessage?.({data: response} as MessageEvent<MangaInferenceResponse>),
            };
            const previousScope = globalThis.self;
            vi.stubGlobal('self', scope);
            // 浏览器中的每个 Worker 有自己的 ORT 实例；这里还原其独立创建入口。
            ort.InferenceSession.create = vi.fn();
            startMangaInferenceWorker();
            vi.stubGlobal('self', previousScope);
            worker.postMessage.mockImplementation(message => scope.onmessage!({data: message} as MessageEvent<MangaInferenceMessage>));
            workers.push(worker);
            return worker as unknown as Worker;
        });
        clients.push(client);
        const prepared = client.prepare('inpaint');
        await flush();
        await prepared;
        const controller = new AbortController();
        const canceled = observe(client.request({type: 'recognize', image: 'cancelled-page'}, controller.signal));
        await flush();
        controller.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await vi.advanceTimersByTimeAsync(1_500);
        recognizing.resolve({results: []});
        await flush();
        const progress = vi.fn();
        const pending = observe(client.request({
            type: 'inpaint', patch: {image: new Float32Array(3), mask: new Float32Array(1), width: 1, height: 1},
        }, undefined, progress));
        await flush();
        expect(workers).toHaveLength(2);
        expect(workers[1].latest.cpu).toBe(false);
        await vi.advanceTimersByTimeAsync(14_000);
        expect(workers[1].terminate).not.toHaveBeenCalled();
        initialization.resolve();
        await flush();
        const beforeInference = progress.mock.calls.slice();
        // 推理的 59,999 毫秒内不触发初始化的旧 15 秒期限，也不扣除初始化耗时。
        await vi.advanceTimersByTimeAsync(59_999);
        const output = new Float32Array([0.5]);
        inference.resolve(output);
        await flush();
        await expect(pending).resolves.toEqual({status: 'fulfilled', value: output});
        expect(beforeInference).toEqual([['initializing', undefined], ['recognizing', undefined]]);
        expect(workers).toHaveLength(2);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers[1].terminate).not.toHaveBeenCalled();
        expect(createPainter).toHaveBeenCalledTimes(2);
        expect(painter.run).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('prepare 没有收到任何阶段时也在 120 秒超时，CPU 重试同样有初始期限', async () => {
        const {client, workers} = harness();
        const pending = observe(client.prepare('ocr'));
        await flush();
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(workers).toHaveLength(2);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers[1].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {message: expect.stringContaining('超时')}});
        expect(workers[1].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('prepare 初始允许 120 秒等待，下载进度每次重置 120 秒空闲期限', async () => {
        const {client, workers} = harness();
        const pending = client.prepare('ocr');
        await flush();
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers).toHaveLength(1);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        workers[0].emit({stage: 'preparing', percent: 0});
        await vi.advanceTimersByTimeAsync(119_999);
        workers[0].emit({stage: 'preparing', percent: 25});
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers).toHaveLength(1);
        workers[0].emit();
        await pending;
        expect(vi.getTimerCount()).toBe(0);
    });

    it('准备阶段下载空闲满 120 秒抛出资源错误，终止卡住 Worker 且不误判回退 CPU', async () => {
        const {client, workers} = harness();
        const pending = observe(client.prepare('inpaint'));
        await flush();
        workers[0].emit({stage: 'preparing'});
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers).toHaveLength(1);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {name: 'MangaModelAssetError', message: expect.stringContaining('超时')}});
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers).toHaveLength(1);
        expect(client.getDiagnostics().cpuFallback).toBe(false);
    });

    it('旧请求阶段消息不能重置当前初始化看守期限，LaMa GPU 初始化允许 45 秒', async () => {
        const {client, workers} = harness();
        const prepared = client.prepare('ocr');
        await flush();
        const oldRequest = workers[0].latest.requestId;
        workers[0].emit();
        await prepared;
        const pending = client.prepare('inpaint');
        await flush();
        workers[0].emit({stage: 'initializing'});
        await vi.advanceTimersByTimeAsync(44_999);
        workers[0].emit({requestId: oldRequest, stage: 'preparing', percent: 50});
        expect(workers[0].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers).toHaveLength(2);
        workers[1].emit();
        await pending;
    });

    it('真实 initializing 阶段使用 GPU 15 秒、CPU 120 秒，切阶段清除下载计时器', async () => {
        const {client, workers} = harness();
        const pending = observe(client.prepare('ocr'));
        await flush();
        workers[0].emit({stage: 'preparing', percent: 100});
        await vi.advanceTimersByTimeAsync(100_000);
        expect(workers).toHaveLength(1);
        workers[0].emit({stage: 'initializing'});
        await vi.advanceTimersByTimeAsync(14_999);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        // 重试后收到真实阶段之前，不能沿用 GPU 初始化期限。
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers[1].terminate).not.toHaveBeenCalled();
        workers[1].emit({stage: 'initializing'});
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers[1].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {message: expect.stringContaining('超时')}});
        expect(workers).toHaveLength(2);
    });

    it.each(['recognize', 'inpaint'] as const)('%s 推理 GPU 60 秒、CPU 120 秒，超时硬终止且仅重试一次', async type => {
        const {client, workers} = harness();
        const pending = observe(client.request({type}));
        await flush();
        workers[0].emit({stage: 'recognizing'});
        await vi.advanceTimersByTimeAsync(59_999);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers[1].latest.cpu).toBe(true);
        workers[1].emit({stage: 'recognizing'});
        await vi.advanceTimersByTimeAsync(119_999);
        expect(workers[1].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {message: expect.stringContaining('超时')}});
        expect(workers[1].terminate).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['ocr', 'inpaint'] as const)('dispose-%s 等待至 10 秒时硬终止，并且不回退 CPU', async kind => {
        const {client, workers} = harness();
        const prepared = client.prepare(kind);
        await flush();
        workers[0].emit();
        await prepared;
        const release = observe(client.release(kind));
        await flush();
        await vi.advanceTimersByTimeAsync(9_999);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await expect(release).resolves.toMatchObject({status: 'rejected', reason: {message: expect.stringContaining('超时')}});
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});

async function prepareText(h:ReturnType<typeof harness>,ready=true){
    const pending=h.client.prepareTextSegmentation();await flush();h.workers.at(-1)!.emit({success:true,result:ready});await pending;
}
const inputText=():ImageTextSegmentationSource=>({width:4,height:4,pixels:new Uint8ClampedArray(4*4*4)});
const outputText=()=>new Uint8Array(1024*1024);

describe('可选离线 CTD 客户端',()=>{
    it('必须先prepare可用性，缺模型明确false且工厂零调用',async()=>{
        const h=harness(),factory=vi.fn(inputText);
        await expect(h.client.segmentText(factory)).rejects.toBeInstanceOf(module.MangaSegmentationProtocolError);
        expect(h.createWorker).not.toHaveBeenCalled();expect(factory).not.toHaveBeenCalled();
        const ready=h.client.prepareTextSegmentation();await flush();expect(h.workers[0].latest.type).toBe('prepare-seg');h.workers[0].emit({success:true,result:false});
        await expect(ready).resolves.toBe(false);await expect(h.client.segmentText(factory)).rejects.toThrow('尚未准备');
        expect(factory).not.toHaveBeenCalled();h.client.dispose();expect(vi.getTimerCount()).toBe(0);
    });
    it('RGBA消息真实克隆快照而不detach原图，CPU一次重试重新核对归属并获得独立快照',async()=>{
        const workers:ControlledWorker[]=[],snapshots:ImageTextSegmentationSource[]=[];
        const client=module.createMangaInferenceClient(()=>{
            const worker=new ControlledWorker();workers.push(worker);
            worker.postMessage.mockImplementation((message,transfer)=>{
                expect(transfer).toBeUndefined();
                const copy=structuredClone(message);
                if(copy.source)snapshots.push(copy.source);
            });return worker as unknown as Worker;
        });clients.push(client);
        let pending=client.prepareTextSegmentation();await flush();workers[0].emit({success:true,result:true});await pending;
        const source=inputText();source.pixels[0]=64;const original=source.pixels.slice(),factory=vi.fn(()=>source);
        const result=client.segmentText(factory);await flush();
        expect(source.pixels).toEqual(original);expect(snapshots[0].pixels[0]).toBe(64);
        expect(snapshots[0].pixels.buffer).not.toBe(source.pixels.buffer);
        snapshots[0].pixels[0]=128;expect(source.pixels[0]).toBe(64);
        workers[0].emit({success:false,error:'GPU native failure',errorKind:'execution'});await flush();
        expect(workers).toHaveLength(2);expect(workers[1].latest.cpu).toBe(true);expect(factory).toHaveBeenCalledTimes(2);
        expect(source.pixels).toEqual(original);expect(snapshots[1].pixels).toEqual(original);
        expect(snapshots[1].pixels.buffer).not.toBe(snapshots[0].pixels.buffer);
        workers[1].emit({success:true,result:outputText()});await expect(result).resolves.toHaveLength(1024*1024);
        const release=client.release('seg');await flush();expect(workers[1].latest.type).toBe('dispose-seg');workers[1].emit();await release;
        expect(workers[1].terminate).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
    });
    it.each(['prepare','segment'] as const)('%s协议失败不当GPU问题重建或再次分配',async stage=>{
        const h=harness(),factory=vi.fn(inputText);
        if(stage==='segment')await prepareText(h);
        const result=observe<boolean|Uint8Array>(stage==='prepare'?h.client.prepareTextSegmentation():h.client.segmentText(factory));await flush();
        h.workers[0].emit({success:false,error:'invalid model SHA',errorKind:'protocol'});
        await expect(result).resolves.toMatchObject({status:'rejected',reason:{name:'MangaSegmentationProtocolError',message:'invalid model SHA'}});
        expect(h.workers).toHaveLength(1);expect(h.workers[0].terminate).toHaveBeenCalledOnce();expect(factory).toHaveBeenCalledTimes(stage==='prepare'?0:1);
    });
    it('原图工厂异常保持原对象且不重试，不终止已有OCR/seg会话',async()=>{
        const h=harness();await prepareText(h);const failure=new Error('source owner vanished'),factory=vi.fn(()=>{throw failure;});
        await expect(h.client.segmentText(factory)).rejects.toBe(failure);expect(factory).toHaveBeenCalledOnce();
        expect(h.createWorker).toHaveBeenCalledOnce();expect(h.workers[0].postMessage).toHaveBeenCalledOnce();expect(h.workers[0].terminate).not.toHaveBeenCalled();
    });
    it.each(['short','offset','shared','nan','negative','over','wrong','hidden','type','fraction','area','absent'] as const)('%s原图早拒，不发Worker或CPU重试',async fault=>{
        const h=harness();await prepareText(h);let source:ImageTextSegmentationSource=inputText();
        if(fault==='short')source.pixels=new Uint8ClampedArray(1);
        if(fault==='offset')source.pixels=new Uint8ClampedArray(new ArrayBuffer(65),1);
        if(fault==='shared')source.pixels=new Uint8ClampedArray(new SharedArrayBuffer(64));
        if(fault==='nan')source.width=NaN;if(fault==='negative')source.height=-1;if(fault==='over')source.width=8193;
        if(fault==='wrong')source={} as ImageTextSegmentationSource;
        if(fault==='hidden')source.pixels=new Uint8ClampedArray(new ArrayBuffer(65),0,64);
        if(fault==='type')source.pixels=new Uint8Array(64) as unknown as Uint8ClampedArray;
        if(fault==='fraction')source.height=4.5;if(fault==='area'){source.width=8192;source.height=8192;}
        if(fault==='absent')source=undefined as unknown as ImageTextSegmentationSource;
        await expect(h.client.segmentText(()=>source)).rejects.toBeInstanceOf(module.MangaSegmentationProtocolError);
        expect(h.workers[0].postMessage).toHaveBeenCalledOnce();expect(h.createWorker).toHaveBeenCalledOnce();
    });
    it.each(['prepare','short','offset','shared','wrong'] as const)('%s响应不满足owned固定协议时硬终止且不重试',async fault=>{
        const h=harness();if(fault!=='prepare')await prepareText(h);
        const result=observe<boolean|Uint8Array>(fault==='prepare'?h.client.prepareTextSegmentation():h.client.segmentText(inputText));await flush();
        const value=fault==='prepare'?undefined:fault==='short'?new Uint8Array(1):fault==='offset'?new Uint8Array(new ArrayBuffer(1024*1024+1),1):fault==='shared'?new Uint8Array(new SharedArrayBuffer(1024*1024)):new Float32Array(1024*1024);
        h.workers[0].emit({success:true,result:value});await expect(result).resolves.toMatchObject({status:'rejected',reason:{name:'MangaSegmentationProtocolError'}});
        expect(h.workers).toHaveLength(1);expect(h.workers[0].terminate).toHaveBeenCalledOnce();
    });
    it('排队取消/全局dispose不调用输入工厂，推理取消最多1.5秒收尾',async()=>{
        const h=harness();await prepareText(h);const busy=h.client.request({type:'recognize',image:'other'});await flush();
        const abort=new AbortController(),factory=vi.fn(inputText),queued=observe(h.client.segmentText(factory,abort.signal));abort.abort();
        await expect(queued).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});h.workers[0].emit({success:true,result:{results:[]}});await busy;await flush();expect(factory).not.toHaveBeenCalled();
        const started=new AbortController(),running=observe(h.client.segmentText(factory,started.signal));await flush();started.abort();
        await expect(running).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});await vi.advanceTimersByTimeAsync(1500);expect(h.workers[0].terminate).toHaveBeenCalledOnce();
        await expect(h.client.segmentText(factory)).rejects.toThrow('尚未准备');
    });
    it('已取消prepare迟到成功也保留独立空闲清理，不受OCR持有端口影响',async()=>{
        const h=harness(),ocr=h.client.prepare('ocr');await flush();h.workers[0].emit();await ocr;
        const abort=new AbortController(),pending=observe(h.client.prepareTextSegmentation(abort.signal));await flush();abort.abort();
        await expect(pending).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});h.workers[0].emit({success:true,result:true});await flush();
        await vi.advanceTimersByTimeAsync(180000);expect(h.workers[0].latest.type).toBe('dispose-seg');h.workers[0].emit();await flush();
        expect(h.workers[0].terminate).not.toHaveBeenCalled();const next=h.client.request({type:'recognize'});await flush();h.workers[0].emit({success:true,result:{results:[]}});await next;
    });
    it('seg独立空闲释放，不关闭OCR；没有其他端口则终止整个Worker',async()=>{
        const h=harness();await prepareText(h);await vi.advanceTimersByTimeAsync(179999);expect(h.workers[0].latest.type).toBe('prepare-seg');
        await vi.advanceTimersByTimeAsync(1);expect(h.workers[0].latest.type).toBe('dispose-seg');h.workers[0].emit();await flush();expect(h.workers[0].terminate).toHaveBeenCalledOnce();
    });
    it('已排队idle回调不会释放新seg调用，独立epoch失效后新prepare保持同owner',async()=>{
        const h=harness();await prepareText(h);await vi.advanceTimersByTimeAsync(170000);
        const busy=h.client.request({type:'recognize'});await flush();h.workers[0].emit({stage:'preparing'});await vi.advanceTimersByTimeAsync(10000);
        const renewed=h.client.prepareTextSegmentation();h.workers[0].emit({success:true,result:{results:[]}});await busy;await flush();
        expect(h.workers[0].postMessage.mock.calls.map(([message])=>message.type)).toEqual(['prepare-seg','recognize','prepare-seg']);h.workers[0].emit({success:true,result:true});await renewed;
    });
    it('idle释放失败保留诊断并终止旧owner，不触发CPU恢复',async()=>{
        const warn=vi.spyOn(console,'warn').mockImplementation(()=>{}),h=harness();await prepareText(h);
        await vi.advanceTimersByTimeAsync(180000);h.workers[0].emit({success:false,error:'release failed',errorKind:'execution'});await flush();
        expect(warn).toHaveBeenCalledWith('图片分割空闲释放失败',expect.objectContaining({message:'release failed'}));expect(h.workers).toHaveLength(1);expect(h.workers[0].terminate).toHaveBeenCalledOnce();
    });
});

it('seg准备回复后同tick取消或销毁，不给旧owner登记端口',async()=>{
    const h=harness(),abort=new AbortController(),pending=observe(h.client.prepareTextSegmentation(abort.signal));
    await flush();h.workers[0].emit({success:true,result:true});abort.abort();
    await expect(pending).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});
    const next=observe(h.client.prepareTextSegmentation());await flush();h.workers[0].emit({success:true,result:true});h.client.dispose();
    await expect(next).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});expect(vi.getTimerCount()).toBe(0);
});
it('CPU重试前取消不再调用分割输入工厂，空协议错误保留明确首因',async()=>{
    const h=harness(),abort=new AbortController();await prepareText(h);const factory=vi.fn(inputText);
    const pending=observe(h.client.segmentText(factory,abort.signal,()=>abort.abort()));await flush();
    h.workers[0].emit({success:false,errorKind:'execution',error:'GPU failure'});
    await expect(pending).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});await flush();expect(factory).toHaveBeenCalledOnce();expect(h.workers).toHaveLength(1);
    const bad=observe(h.client.prepareTextSegmentation());await flush();h.workers.at(-1)!.emit({success:false,errorKind:'protocol'});
    await expect(bad).resolves.toMatchObject({status:'rejected',reason:{message:'图片分割协议错误'}});
});

it('已完成seg准备在下一条排队消息同步取消时，不发布旧页ready',async()=>{
    const h=harness(),abort=new AbortController(),pending=observe(h.client.prepareTextSegmentation(abort.signal));await flush();
    h.workers[0].postMessage.mockImplementationOnce(()=>{abort.abort();h.workers[0].emit({success:true,result:{results:[]}});});
    const queued=h.client.request({type:'recognize',image:'next'});h.workers[0].emit({success:true,result:true});
    await expect(pending).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});await queued;
});

it.each(['prepare','segment'] as const)('全局删除释放后旧%s等待者不能创建新Worker或分配tensor',async stage=>{
    const h=harness();if(stage==='segment')await prepareText(h);
    const {withMangaModelRemoval}=await import('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets');
    let done!:()=>void;const removal=withMangaModelRemoval(()=>new Promise<void>(resolve=>{done=resolve;}));
    const factory=vi.fn(inputText),pending=observe<boolean|Uint8Array>(stage==='prepare'?h.client.prepareTextSegmentation():h.client.segmentText(factory));
    await Promise.resolve();h.client.dispose();done();await removal;
    await expect(pending).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});expect(factory).not.toHaveBeenCalled();
    expect(h.createWorker).toHaveBeenCalledTimes(stage==='prepare'?0:1);
});

it.each(['pre-aborted','queued-cancel'] as const)('已有分割端口再次prepare %s后仍独立空闲释放，OCR继续可用',async mode=>{
    const h=harness(),ocr=h.client.prepare('ocr');await flush();h.workers[0].emit();await ocr;
    await prepareText(h);
    let busy:Promise<unknown>|undefined;
    if(mode==='queued-cancel'){busy=h.client.request({type:'recognize',image:'active-ocr'});await flush();}
    const abort=new AbortController();if(mode==='pre-aborted')abort.abort();
    const pending=observe(h.client.prepareTextSegmentation(abort.signal));
    if(mode==='queued-cancel')abort.abort();
    await expect(pending).resolves.toMatchObject({status:'rejected',reason:{name:'AbortError'}});
    if(busy){h.workers[0].emit({success:true,result:{results:[]}});await busy;await flush();}
    // 已取消的准备根本没有到达 Worker；原有效 CTD 会话仍需重新获得空闲期限。
    expect(h.workers[0].postMessage.mock.calls.filter(([message])=>message.type==='prepare-seg')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(179999);
    expect(h.workers[0].postMessage.mock.calls.some(([message])=>message.type==='dispose-seg')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);expect(h.workers[0].latest.type).toBe('dispose-seg');
    h.workers[0].emit();await flush();expect(h.workers[0].terminate).not.toHaveBeenCalled();
    const next=h.client.request({type:'recognize',image:'next-ocr'});await flush();h.workers[0].emit({success:true,result:{results:[]}});await next;
    expect(h.createWorker).toHaveBeenCalledOnce();expect(h.workers[0].terminate).not.toHaveBeenCalled();
});

describe('漫画推理协作取消与端口清理', () => {
    it('协作取消中止在途识别与修补时不终止温热 Worker，下个请求立即复用', async () => {
        const {client, workers, createWorker} = harness();
        const ocr = client.prepare('ocr');
        await flush(); workers[0].emit(); await ocr;
        const abort = new AbortController();
        const canceled = observe(client.request({type: 'recognize', image: 'page-1'}, abort.signal));
        await flush();
        const canceledId = workers[0].latest.requestId;
        abort.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(workers[0].latest).toEqual({type: 'cancel', requestId: canceledId, cpu: false});
        const next = client.request({type: 'recognize', image: 'page-2'});
        workers[0].emit({requestId: canceledId, success: false, aborted: true, error: '漫画处理已取消'});
        await flush();
        expect(workers[0].terminate).not.toHaveBeenCalled();
        expect(workers[0].latest).toMatchObject({type: 'recognize', image: 'page-2'});
        workers[0].emit({success: true, result: {results: []}});
        await expect(next).resolves.toEqual({results: []});
        expect(createWorker).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('取消通知发送失败或 Worker 无响应时仍按 1.5 秒收尾回退硬终止，并清空全部残留端口', async () => {
        const {client, workers} = harness();
        for (const kind of ['ocr', 'inpaint'] as const) {
            const p = client.prepare(kind);
            await flush(); workers[0].emit(); await p;
        }
        const abort = new AbortController();
        const canceled = observe(client.request({type: 'recognize', image: 'stuck'}, abort.signal));
        await flush();
        workers[0].postMessage.mockImplementationOnce(() => { throw new Error('postMessage failed'); });
        abort.abort();
        await expect(canceled).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await vi.advanceTimersByTimeAsync(1_500);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        // 旧 Worker 终止后端口已清空，新准备的单端口释放后应立即终止新 Worker，不再被残留端口锁住。
        const nextPainter = client.prepare('inpaint');
        await flush(); workers[1].emit(); await nextPainter;
        const releasePainter = client.release('inpaint');
        await flush(); workers[1].emit(); await releasePainter;
        expect(workers[1].terminate).toHaveBeenCalledOnce();
    });

    it('真实 Worker 协作取消可立即中止识别与修补，不触发 1.5 秒超时硬终止', async () => {
        const deferred = <T>() => {
            let resolve!: (value: T) => void;
            let reject!: (error: unknown) => void;
            const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
            return {promise, resolve, reject};
        };
        const recognizePending = deferred<{results: []}>();
        const inpaintPending = deferred<Float32Array>();
        const recognize = vi.fn((_image: string, options: {signal?: AbortSignal}) => {
            options.signal?.addEventListener('abort', () => recognizePending.reject(new DOMException('已取消', 'AbortError')), {once: true});
            return recognizePending.promise;
        });
        const run = vi.fn((_patch: unknown, signal?: AbortSignal) => {
            signal?.addEventListener('abort', () => inpaintPending.reject(new DOMException('已取消', 'AbortError')), {once: true});
            return inpaintPending.promise;
        });
        const ort = {InferenceSession: {create: vi.fn()}};
        vi.doMock('onnxruntime-web/webgpu', () => ort);
        vi.doMock('@/src/features/image-translation/ocr/mangaOcr', () => ({
            createBrowserMangaOcr: vi.fn(async () => ({recognize, destroy: async () => undefined})),
        }));
        vi.doMock('@/src/features/image-translation/inpainting/mangaInpainting', () => ({
            createBrowserMangaInpainter: vi.fn(async () => ({run, release: async () => undefined})),
        }));
        const {startMangaInferenceWorker} = await import('@/src/features/image-translation/runtime/offscreen/mangaInference.worker');
        const workers: ControlledWorker[] = [];
        const client = module.createMangaInferenceClient(() => {
            const worker = new ControlledWorker();
            const scope = {
                onmessage: undefined as ((event: MessageEvent<MangaInferenceMessage>) => void) | undefined,
                postMessage: (response: MangaInferenceResponse) => worker.onmessage?.({data: response} as MessageEvent<MangaInferenceResponse>),
            };
            const previousScope = globalThis.self;
            vi.stubGlobal('self', scope);
            ort.InferenceSession.create = vi.fn();
            startMangaInferenceWorker();
            vi.stubGlobal('self', previousScope);
            worker.postMessage.mockImplementation(message => scope.onmessage!({data: message} as MessageEvent<MangaInferenceMessage>));
            workers.push(worker);
            return worker as unknown as Worker;
        });
        clients.push(client);
        const ocrPrepared = client.prepare('ocr'); await flush(); await ocrPrepared;
        const inpaintPrepared = client.prepare('inpaint'); await flush(); await inpaintPrepared;
        const abortOcr = new AbortController();
        const canceledOcr = observe(client.request({type: 'recognize', image: 'page-1'}, abortOcr.signal));
        await flush();
        abortOcr.abort();
        await expect(canceledOcr).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await flush();
        expect(workers[0].terminate).not.toHaveBeenCalled();
        const abortInpaint = new AbortController();
        const canceledInpaint = observe(client.request({
            type: 'inpaint', patch: {image: new Float32Array(3), mask: new Float32Array(1), width: 1, height: 1},
        }, abortInpaint.signal));
        await flush();
        abortInpaint.abort();
        await expect(canceledInpaint).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        await flush();
        expect(workers[0].terminate).not.toHaveBeenCalled();
        expect(workers).toHaveLength(1);
    });

    it('CPU 回退重建保留其他逻辑端口，释放 ocr 不误杀活跃 inpaint 或重置 cpu 标记', async () => {
        const {client, workers} = harness();
        const ocr = client.prepare('ocr'); await flush(); workers[0].emit(); await ocr;
        const painter = client.prepare('inpaint'); await flush(); workers[0].emit(); await painter;
        const rec = client.request({type: 'recognize', image: 'page'}); await flush();
        workers[0].emit({success: false, error: 'GPU device lost'}); await flush();
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(workers[1].latest).toMatchObject({type: 'recognize', cpu: true});
        workers[1].emit({success: true, result: {results: []}}); await rec;
        // 仅释放 ocr 后，inpaint 端口仍存活且保持 CPU 后端，不终止 Worker。
        const relOcr = client.release('ocr'); await flush();
        expect(workers[1].latest.type).toBe('dispose-ocr');
        workers[1].emit(); await relOcr;
        expect(workers[1].terminate).not.toHaveBeenCalled();
        expect(client.getDiagnostics().cpuFallback).toBe(true);
        const paint = client.request({type: 'inpaint'}); await flush();
        expect(workers[1].latest).toMatchObject({type: 'inpaint', cpu: true});
        workers[1].emit({success: true, result: new Float32Array([0.5])}); await paint;
        expect(workers).toHaveLength(2);
        const relPainter = client.release('inpaint'); await flush();
        workers[1].emit(); await relPainter;
        expect(workers[1].terminate).toHaveBeenCalledOnce();
        expect(client.getDiagnostics().cpuFallback).toBe(false);
    });

    it('Worker 回传 DataCloneError 或通道异常时不会卡死后续排队消息', async () => {
        vi.resetModules();
        const ort = {env: {wasm: {numThreads: 4}}, Tensor: class {}, InferenceSession: {create: vi.fn()}};
        vi.doMock('onnxruntime-web/webgpu', () => ort);
        vi.doMock('@/src/features/image-translation/ocr/mangaOcr', () => ({
            createBrowserMangaOcr: vi.fn(async () => ({recognize: vi.fn(async () => ({results: []})), destroy: async () => undefined})),
        }));
        vi.doMock('@/src/features/image-translation/inpainting/mangaInpainting', () => ({
            createBrowserMangaInpainter: vi.fn(async () => ({run: vi.fn(async () => new Float32Array([1])), release: async () => undefined})),
        }));
        const {startMangaInferenceWorker} = await import('@/src/features/image-translation/runtime/offscreen/mangaInference.worker');
        const received: MangaInferenceResponse[] = [];
        let mode: 'throw-first-error' | 'throw-first-string' | 'throw-always' | 'ok' = 'throw-first-error';
        const scope = {
            onmessage: undefined as ((event: MessageEvent<MangaInferenceMessage>) => void) | undefined,
            postMessage: (response: MangaInferenceResponse) => {
                if (mode === 'throw-always') throw new Error('port closed');
                if (mode === 'throw-first-error' && response.success) {
                    mode = 'ok';
                    throw new Error('DataCloneError');
                }
                if (mode === 'throw-first-string' && response.success) {
                    mode = 'ok';
                    throw 'detached buffer';
                }
                received.push(response);
            },
        };
        const previousScope = globalThis.self;
        vi.stubGlobal('self', scope);
        startMangaInferenceWorker();
        vi.stubGlobal('self', previousScope);

        const dispatch = (message: MangaInferenceMessage) => scope.onmessage!({data: message} as MessageEvent<MangaInferenceMessage>);
        dispatch({requestId: 1, type: 'prepare-inpaint', cpu: false});
        await flush();
        expect(received.find(r => r.requestId === 1)).toMatchObject({success: false, error: 'DataCloneError'});

        mode = 'throw-first-string';
        dispatch({requestId: 2, type: 'prepare-inpaint', cpu: false});
        await flush();
        expect(received.find(r => r.requestId === 2)).toMatchObject({success: false, error: 'detached buffer'});

        mode = 'throw-always';
        dispatch({requestId: 3, type: 'prepare-inpaint', cpu: false});
        await flush();

        mode = 'ok';
        dispatch({requestId: 4, type: 'prepare-inpaint', cpu: false});
        await flush();
        expect(received.find(r => r.requestId === 4)).toMatchObject({success: true});
    });

    it('资源下载错误保留健康 GPU Worker 与执行后端，且同步维护下载状态快照', async () => {
        const {client, workers} = harness();
        expect(client.getDownloadState()).toBeUndefined();
        const ocr = client.prepare('ocr'); await flush();
        workers[0].emit({executionProviders: ['webgpu', 'wasm']});
        workers[0].emit(); await ocr;
        const snap = {phase: 'downloading' as const, file: 'lama-manga-dynamic.onnx', loaded: 50, total: 100, source: 'huggingface.co'};
        const firstFail = observe(client.prepare('inpaint')); await flush();
        workers[0].emit({download: snap});
        expect(client.getDownloadState()).toEqual(snap);
        expect(client.getDownloadState()).not.toBe(snap);
        workers[0].emit({download: null});
        expect(client.getDownloadState()).toBeUndefined();
        workers[0].emit({success: false, errorKind: 'asset', error: '网络超时'});
        await expect(firstFail).resolves.toMatchObject({status: 'rejected', reason: {name: 'MangaModelAssetError', message: '网络超时'}});
        expect(workers).toHaveLength(1);
        expect(workers[0].terminate).not.toHaveBeenCalled();
        expect(client.getDiagnostics()).toMatchObject({cpuFallback: false, executionProviders: ['webgpu', 'wasm']});
        const defaultMsgFail = observe(client.prepare('inpaint')); await flush();
        workers[0].emit({download: snap});
        workers[0].emit({success: false, errorKind: 'asset'});
        await expect(defaultMsgFail).resolves.toMatchObject({status: 'rejected', reason: {name: 'MangaModelAssetError', message: expect.stringContaining('下载未完成')}});
        client.dispose();
        expect(client.getDownloadState()).toBeUndefined();
    });

    it('受跨引擎常驻 LRU 总闸保护：推理期间不可驱逐，空闲后被其他重型引擎挤出时终止 Worker 并重置后端标记', async () => {
        const residency = createLocalModelResidencyCoordinator({capacity: 1});
        const workers: ControlledWorker[] = [];
        const client = module.createMangaInferenceClient(() => {
            const worker = new ControlledWorker();
            workers.push(worker);
            return worker as unknown as Worker;
        }, {engineId: 'manga-inference', residency});
        clients.push(client);

        const pending = client.request({type: 'recognize', image: 'page-1'});
        await flush();
        // 推理活跃期间其他引擎进入总闸，不可驱逐正在推理的漫画 Worker
        const releaseBusy = residency.acquire('local-tts');
        expect(workers[0].terminate).not.toHaveBeenCalled();
        releaseBusy();

        workers[0].emit({success: true, result: {results: []}});
        await pending;
        expect(workers[0].terminate).not.toHaveBeenCalled();

        // 推理结束后漫画 Worker 进入空闲常驻，新引擎占满单槽位时按 LRU 立刻驱逐
        const releaseOther = residency.acquire('video-transcription');
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        expect(residency.getSnapshot().totalEvictions).toBe(2);
        releaseOther();
    });

    it('物化独占输入按 Transferable 转移位图与修补图像张量，CPU 重试重新物化并在中止/销毁/发送失败时关闭位图', async () => {
        const {client, workers} = harness();
        const makeBitmap = () => ({width: 64, height: 64, close: vi.fn()} as unknown as ImageBitmap);

        // 1. 识别位图转移 + GPU 失败后 CPU 重试重新物化并关闭首张位图
        const bitmaps = [makeBitmap(), makeBitmap()];
        let bitmapIndex = 0;
        const rec = client.request({type: 'recognize'}, undefined, undefined, undefined, async () => ({type: 'recognize', bitmap: bitmaps[bitmapIndex++]}));
        await flush();
        expect(workers[0].postMessage).toHaveBeenCalledWith(
            expect.objectContaining({type: 'recognize', bitmap: bitmaps[0], cpu: false}),
            [bitmaps[0]],
        );
        workers[0].emit({success: false, error: 'WebGPU lost'});
        await flush();
        expect(bitmaps[0].close).toHaveBeenCalledOnce();
        expect(workers[1].postMessage).toHaveBeenCalledWith(
            expect.objectContaining({type: 'recognize', bitmap: bitmaps[1], cpu: true}),
            [bitmaps[1]],
        );
        workers[1].emit({success: true, result: {results: []}});
        await expect(rec).resolves.toEqual({results: []});
        expect(bitmaps[1].close).toHaveBeenCalledOnce();

        // 2. 修补补丁仅转移 patch.image.buffer（含 GPU 路径），保留 mask 供调用方回写
        const {client: gpuClient, workers: gpuWorkers} = harness();
        const imageBuf = new Float32Array(12);
        const maskBuf = new Float32Array(4);
        const paint = gpuClient.request({type: 'inpaint'}, undefined, undefined, undefined, async () => ({
            type: 'inpaint',
            patch: {image: imageBuf, mask: maskBuf, width: 2, height: 2},
        }));
        await flush();
        expect(gpuWorkers[0].postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({type: 'inpaint', cpu: false}),
            [imageBuf.buffer, maskBuf.buffer],
        );
        gpuWorkers[0].emit({success: true, result: new Float32Array(12)});
        await paint;

        // 3. 物化前/物化期间取消或销毁不发送消息并立即关闭位图
        const preAborted = new AbortController(); preAborted.abort();
        const neverMaterialize = vi.fn(async () => ({type: 'recognize' as const, bitmap: makeBitmap()}));
        await expect(client.request({type: 'recognize'}, preAborted.signal, undefined, undefined, neverMaterialize))
            .rejects.toMatchObject({name: 'AbortError'});
        expect(neverMaterialize).not.toHaveBeenCalled();

        // 排队期间先中止再轮到物化
        const blocker = client.request({type: 'recognize', image: 'block'});
        await flush();
        const queuedAbort = new AbortController();
        const queuedMaterialize = vi.fn(async () => ({type: 'recognize' as const, bitmap: makeBitmap()}));
        const queuedReq = observe(client.request({type: 'recognize'}, queuedAbort.signal, undefined, undefined, queuedMaterialize));
        queuedAbort.abort();
        workers[1].emit({success: true, result: {results: []}});
        await blocker;
        await expect(queuedReq).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(queuedMaterialize).not.toHaveBeenCalled();

        // 物化异步返回后检测到信号已中止，关闭位图且不发消息
        const midAbort = new AbortController();
        const leakedBitmap = makeBitmap();
        let resolveMat!: (value: {type: 'recognize'; bitmap: ImageBitmap}) => void;
        const midReq = observe(client.request({type: 'recognize'}, midAbort.signal, undefined, undefined, () => new Promise(res => { resolveMat = res; })));
        await flush();
        midAbort.abort();
        resolveMat({type: 'recognize', bitmap: leakedBitmap});
        await flush();
        await expect(midReq).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(leakedBitmap.close).toHaveBeenCalledOnce();

        // 物化返回但发送失败时安全传播错误并关闭位图
        const failedBitmap = makeBitmap();
        workers[1].postMessage.mockImplementationOnce(() => { throw new Error('post failed'); });
        await expect(client.request({type: 'recognize'}, undefined, undefined, undefined, async () => ({type: 'recognize', bitmap: failedBitmap})))
            .rejects.toThrow('post failed');
        expect(failedBitmap.close).toHaveBeenCalledOnce();
    });

    it('将共享镜像偏好与测速状态附加到模型下载请求，并支持向活跃 Worker 实时推送 syncMirrorState', async () => {
        const {setSharedModelMirrorPreferences, resetSharedModelMirrorPreferences} = await import('@/src/platform/http/modelDownloads');
        const {recordMirrorProbeResults, resetMirrorProbeResults} = await import('@/src/core/edge-ai/mirrorPolicy');
        try {
            const probe = {id: 'hf-mirror' as const, origin: 'https://hf-mirror.com', reachable: true, latencyMs: 18, probedAt: Date.now()};
            setSharedModelMirrorPreferences({preference: 'mirror', customMirrorUrl: 'https://mirror.example.com/hf'});
            recordMirrorProbeResults([probe]);

            const {client, workers} = harness();
            // 无活跃 Worker 时 syncMirrorState 为空操作
            client.syncMirrorState();
            expect(workers).toHaveLength(0);

            const prep = client.prepare('ocr');
            await flush();
            expect(workers[0].latest.mirrorState).toEqual({
                preference: 'mirror',
                customMirrorUrl: 'https://mirror.example.com/hf',
                probes: [probe],
            });
            workers[0].emit();
            await prep;

            // 显式携带 mirrorState 时保留调用方快照
            const explicitMirror = {preference: 'official' as const, customMirrorUrl: '', probes: []};
            const rec = client.request({type: 'recognize', image: 'page', mirrorState: explicitMirror});
            await flush();
            expect(workers[0].latest.mirrorState).toEqual(explicitMirror);
            workers[0].emit({success: true, result: {results: []}});
            await rec;

            // 活跃 Worker 收到实时 syncMirrorState 推送，发送失败安全吞下
            client.syncMirrorState({preference: 'official', customMirrorUrl: 'https://custom2.example.com', probes: []});
            expect(workers[0].latest).toMatchObject({
                type: 'sync-mirror',
                mirrorState: {preference: 'official', customMirrorUrl: 'https://custom2.example.com', probes: []},
            });
            workers[0].postMessage.mockImplementationOnce(() => { throw new Error('worker closed'); });
            expect(() => client.syncMirrorState()).not.toThrow();
        } finally {
            resetSharedModelMirrorPreferences();
            resetMirrorProbeResults();
        }
    });

    it('仅在调用方显式声明 transferInputs/transferPixels 时零拷贝转移 segment 与非 owned GPU inpaint 缓冲，并剥离内部标记', async () => {
        const h = await (async () => {
            const out = harness();
            const prep = out.client.prepareTextSegmentation();
            await flush();
            out.workers[0].emit({success: true, result: true});
            await prep;
            return out;
        })();
        // 1. segmentText 默认不转移；显式 transferPixels: true 时转移完整独占 pixels.buffer 并剥离 transferInputs
        const ownedSeg = inputText();
        const segPromise = h.client.segmentText(() => ownedSeg, undefined, undefined, {transferPixels: true});
        await flush();
        expect(h.workers[0].postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({type: 'segment', source: ownedSeg, cpu: false}),
            [ownedSeg.pixels.buffer],
        );
        expect('transferInputs' in h.workers[0].latest).toBe(false);
        h.workers[0].emit({success: true, result: outputText()});
        await segPromise;

        // 2. GPU inpaint 默认不转移；显式 transferInputs: true 时仅转移 patch.image.buffer（保留 mask）
        const patchRetained = {image: new Float32Array(12), mask: new Float32Array(4), width: 2, height: 2};
        const p1 = h.client.request({type: 'inpaint', patch: patchRetained});
        await flush();
        expect(h.workers[0].postMessage.mock.calls.at(-1)![1]).toBeUndefined();
        h.workers[0].emit({success: true, result: new Float32Array(12)});
        await p1;

        const patchOwned = {image: new Float32Array(12), mask: new Float32Array(4), width: 2, height: 2};
        const p2 = h.client.request({type: 'inpaint', patch: patchOwned, transferInputs: true});
        await flush();
        expect(h.workers[0].postMessage).toHaveBeenLastCalledWith(
            expect.objectContaining({type: 'inpaint', cpu: false}),
            [patchOwned.image.buffer, patchOwned.mask.buffer],
        );
        expect('transferInputs' in h.workers[0].latest).toBe(false);
        h.workers[0].emit({success: true, result: new Float32Array(12)});
        await p2;
    });

    it('[P2-08] preparing 阶段被取消后，一旦转入 initializing/recognizing 立即补发 cancel 并启动 1.5s 收尾看守', async () => {
        const {client, workers} = harness();
        const ocr = client.prepare('ocr');
        await flush(); workers[0].emit(); await ocr;

        const abort = new AbortController();
        const pending = observe(client.request({type: 'recognize', image: 'delayed-prep'}, abort.signal));
        await flush();
        const requestId = workers[0].latest.requestId;
        workers[0].emit({stage: 'preparing', percent: 50});
        abort.abort();
        await expect(pending).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        // 处于 preparing 时暂不发 cancel 或硬终止
        expect(workers[0].postMessage.mock.calls.some(([msg]) => msg.type === 'cancel')).toBe(false);

        // 转入 initializing 后立即补发 cancel 且仅发一次
        workers[0].emit({stage: 'initializing'});
        workers[0].emit({stage: 'recognizing'});
        const cancelCalls = workers[0].postMessage.mock.calls.filter(([msg]) => msg.type === 'cancel');
        expect(cancelCalls).toEqual([[{type: 'cancel', requestId, cpu: false}]]);

        // 若 Worker 仍未响应，1.5s 后硬终止
        await vi.advanceTimersByTimeAsync(1_500);
        expect(workers[0].terminate).toHaveBeenCalledOnce();
    });

    it('[P3-04] CPU 重试拦截零长度 transferred segment 与 apply-patch 缓冲', async () => {
        const h = harness();
        await prepareText(h);

        // 1. segment with detached (byteLength === 0) pixels skips CPU retry
        const hSeg = harness();
        const detachedSeg = {width: 4, height: 4, pixels: new Uint8ClampedArray(4 * 4 * 4)};
        const segPromise = observe(hSeg.client.request({type: 'segment', source: detachedSeg, transferInputs: true}));
        await flush();
        // 模拟 postMessage transfer 后原缓冲被 detach 成 byteLength 0
        detachedSeg.pixels = new Uint8ClampedArray(0);
        hSeg.workers[0].emit({success: false, error: 'GPU failed', errorKind: 'execution'});
        await expect(segPromise).resolves.toMatchObject({status: 'rejected', reason: {message: 'GPU failed'}});
        expect(hSeg.workers).toHaveLength(1);
        void h;

        // 2. apply-patch with zero-length pixels or output skips CPU retry; non-empty buffers retry once
        const h2 = harness();
        const makeApplyPatch = (pixelsLen: number, outputLen: number) => ({
            pixels: new Uint8ClampedArray(pixelsLen),
            output: new Float32Array(outputLen),
            width: 1,
            region: {text: 'a', bbox: {x0: 0, y0: 0, x1: 1, y1: 1}, fontSize: 1},
            mapping: {patch: {image: new Float32Array(3), mask: new Float32Array(1), width: 1, height: 1}, left: 0, top: 0, sourceWidth: 1, sourceHeight: 1, contentWidth: 1, contentHeight: 1},
        });
        const zeroPixels = makeApplyPatch(4, 4);
        const pZeroPixels = observe(h2.client.request({type: 'apply-patch', applyPatch: zeroPixels}));
        await flush();
        zeroPixels.pixels = new Uint8ClampedArray(0);
        h2.workers[0].emit({success: false, error: 'gpu fail pixels'});
        await expect(pZeroPixels).resolves.toMatchObject({status: 'rejected', reason: {message: 'gpu fail pixels'}});
        expect(h2.workers).toHaveLength(1);

        const h3 = harness();
        const zeroOutput = makeApplyPatch(4, 4);
        const pZeroOutput = observe(h3.client.request({type: 'apply-patch', applyPatch: zeroOutput}));
        await flush();
        zeroOutput.output = new Float32Array(0);
        h3.workers[0].emit({success: false, error: 'gpu fail output'});
        await expect(pZeroOutput).resolves.toMatchObject({status: 'rejected', reason: {message: 'gpu fail output'}});
        expect(h3.workers).toHaveLength(1);

        const h4 = harness();
        const validPatch = makeApplyPatch(4, 4);
        const pValid = observe(h4.client.request({type: 'apply-patch', applyPatch: validPatch}));
        await flush();
        h4.workers[0].emit({success: false, error: 'gpu fail retryable'});
        await flush();
        expect(h4.workers).toHaveLength(2);
        h4.workers[1].emit({success: true, result: new Uint8ClampedArray(4)});
        await expect(pValid).resolves.toMatchObject({status: 'fulfilled'});

        // 子视图 apply-patch 缓冲不进入 Transferable 列表（覆盖 isTransferableFullBuffer false 分支）
        const subPixels = new Uint8ClampedArray(new ArrayBuffer(8), 2, 4);
        const subOutput = new Float32Array(new ArrayBuffer(20), 4, 4);
        const pSub = observe(h4.client.request({type: 'apply-patch', applyPatch: {...makeApplyPatch(4, 4), pixels: subPixels, output: subOutput}}));
        await flush();
        expect(h4.workers[1].postMessage.mock.calls.at(-1)![1]).toBeUndefined();
        h4.workers[1].emit({success: true, result: new Uint8ClampedArray(4)});
        await expect(pSub).resolves.toMatchObject({status: 'fulfilled'});
    });

    it('双通道队列让修补任务优先于排队 OCR 且连续三次后给 OCR 一个公平槽位', async () => {
        const {client, workers} = harness();
        const dispatched: string[] = [];
        const activeOcr = client.request({type: 'recognize', image: 'img-1'});
        await flush();
        dispatched.push(String(workers[0].latest.image ?? workers[0].latest.type));

        const queuedOcr2 = client.request({type: 'recognize', image: 'img-2'});
        const queuedOcr3 = client.request({type: 'recognize', image: 'img-3'});
        const p1 = client.request({type: 'inpaint'});
        const p2 = client.request({type: 'inpaint'});
        const p3 = client.request({type: 'inpaint'});
        const p4 = client.request({type: 'inpaint'});
        const finishNext = async () => {
            workers[0].emit({success: true, result: {results: []}});
            await flush();
            const latest = workers[0].latest;
            dispatched.push(String(latest.image ?? latest.type));
        };

        await finishNext(); // img-1 done -> p1 jumps ahead of img-2
        await finishNext(); // p1 done -> p2
        await finishNext(); // p2 done -> p3
        await finishNext(); // p3 done -> fairness yields to img-2!
        await finishNext(); // img-2 done -> p4
        await finishNext(); // p4 done -> img-3
        workers[0].emit({success: true, result: {results: []}});
        await Promise.all([activeOcr, queuedOcr2, queuedOcr3, p1, p2, p3, p4]);
        expect(dispatched).toEqual(['img-1', 'inpaint', 'inpaint', 'inpaint', 'img-2', 'inpaint', 'img-3']);
    });

    it('release(ocr) 与排队 prepare(inpaint) 竞态时不终止 Worker，且无 Worker release 重置 cpu', async () => {
        const {client, workers} = harness();
        const ocr = client.prepare('ocr');
        await flush(); workers[0].emit(); await ocr;

        const releasing = client.release('ocr');
        await flush();
        expect(workers[0].latest.type).toBe('dispose-ocr');

        const inpaint = client.prepare('inpaint');
        workers[0].emit({success: true});
        await releasing;
        await flush();
        expect(workers[0].terminate).not.toHaveBeenCalled();
        expect(workers[0].latest.type).toBe('prepare-inpaint');
        workers[0].emit({success: true});
        await inpaint;
        expect(workers).toHaveLength(1);
        expect(client.getDiagnostics().cpuFallback).toBe(false);

        const releaseInpaint = client.release('inpaint');
        await flush();
        workers[0].emit({success: true});
        await releaseInpaint;
        expect(workers[0].terminate).toHaveBeenCalledOnce();

        // 无 Worker 且无端口时再次 release 安全返回并重置 cpu。
        await expect(client.release('ocr')).resolves.toBeUndefined();
        expect(client.getDiagnostics().cpuFallback).toBe(false);

        // release('seg') 清除空闲计时器；residency 驱逐无 reason 时使用默认错误消息拒绝 active 请求。
        const segReady = client.prepareTextSegmentation();
        await flush(); workers[1].emit({success: true, result: true}); await segReady;
        const releaseSeg = client.release('seg');
        await flush(); workers[1].emit({success: true}); await releaseSeg;
        expect(workers[1].terminate).toHaveBeenCalledOnce();
    });

    it('residency 驱逐 terminate() 未传 reason 时以默认错误拒绝 active 请求，排队 release 在 Worker 销毁后安全跳过', async () => {
        const workers: ControlledWorker[] = [];
        let evict!: () => void;
        const residency = {
            acquire: (_id: string, cb: () => void) => { evict = cb; return () => undefined; },
            markDisposed: vi.fn(),
        };
        const client = module.createMangaInferenceClient(() => {
            const w = new ControlledWorker();
            workers.push(w);
            return w as unknown as Worker;
        }, {engineId: 'manga-inference', residency: residency as never});
        clients.push(client);
        const ocr = client.prepare('ocr');
        await flush(); workers[0].emit(); await ocr;
        const activeRelease = observe(client.release('ocr'));
        await flush();
        const queuedRelease = client.release('inpaint');
        evict();
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        await expect(activeRelease).resolves.toMatchObject({status: 'rejected', reason: {message: '本地推理 Worker 已终止'}});
        await expect(queuedRelease).resolves.toBeUndefined();
    });

    it('dispose 在请求执行中以 AbortError 拒绝 active 请求并终止 Worker', async () => {
        const {client, workers} = harness();
        const req = observe(client.request({type: 'recognize', image: 'page-dispose'}));
        await flush();
        client.dispose();
        expect(workers[0].terminate).toHaveBeenCalledOnce();
        await expect(req).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
    });

    it('inpaint subarray patch 不转移共享缓冲，且 GPU 失败后若 mask 已分离则停止 CPU 重试', async () => {
        const {client, workers} = harness();
        const backing = new Float32Array(12);
        const subImage = backing.subarray(0, 4);
        const subMask = backing.subarray(4, 8);
        const subReq = client.request({
            type: 'inpaint',
            transferInputs: true,
            patch: {image: subImage, mask: subMask, width: 2, height: 2},
        });
        await flush();
        expect(workers[0].postMessage.mock.calls[0][1]).toBeUndefined();
        workers[0].emit();
        await subReq;

        // GPU retry abort when patch.mask is detached (byteLength === 0)
        const detachedMask = new Float32Array(0);
        const fullImage = new Float32Array(4);
        const failReq = observe(client.request({
            type: 'inpaint',
            patch: {image: fullImage, mask: detachedMask, width: 2, height: 2},
        }));
        await flush();
        workers[0].emit({success: false, error: 'gpu fail'});
        await expect(failReq).resolves.toMatchObject({status: 'rejected', reason: {message: 'gpu fail'}});
    });

    it('已取消信号排队时立刻拒绝且不占位，CPU 重试前取消不重复调用 materialize', async () => {
        const {client, workers} = harness();
        // 1. Busy queue + already-aborted signal rejects immediately without enqueuing dead waiter or calling materialize
        const first = client.request({type: 'recognize', image: 'busy-first'});
        await flush();
        const preAborted = new AbortController();
        preAborted.abort();
        const skippedMaterialize = vi.fn(async () => ({type: 'recognize' as const, image: 'never'}));
        const abortedQueued = observe(client.request({type: 'recognize'}, preAborted.signal, undefined, undefined, skippedMaterialize));
        await flush();
        await expect(abortedQueued).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(skippedMaterialize).not.toHaveBeenCalled();
        workers[0].emit({success: true, result: {results: []}});
        await first;

        // 2. Abort during CPU-fallback progress callback prevents owned() from invoking materialize a second time
        const retryAbort = new AbortController();
        const materialize = vi.fn(async () => ({type: 'recognize' as const, image: 'mat'}));
        const retryReq = observe(client.request(
            {type: 'recognize'},
            retryAbort.signal,
            stage => { if (stage === 'initializing') retryAbort.abort(); },
            undefined,
            materialize,
        ));
        await flush();
        expect(materialize).toHaveBeenCalledTimes(1);
        workers[0].emit({success: false, error: 'gpu lost'});
        await flush();
        await expect(retryReq).resolves.toMatchObject({status: 'rejected', reason: {name: 'AbortError'}});
        expect(materialize).toHaveBeenCalledTimes(1);
    });
});
