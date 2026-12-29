import {afterEach, describe, expect, it, vi, type Mock} from 'vitest';
import {createReadingAnnotationRuntime, readingAnnotationResidency} from '@/src/features/video-subtitle/offscreen/readingAnnotation';
import {createVideoReadingAnnotationHandlers} from '@/src/features/video-subtitle/background/readingAnnotation';
import {
  isReadingAnnotationBatchItemOutcome,
  isReadingAnnotationBatchResults,
  isReadingAnnotationWorkerBatchRequest,
  isReadingAnnotationWorkerBatchResponse,
  isReadingAnnotationWorkerRequest,
  isReadingAnnotationWorkerResponse,
  parseReadingAnnotationBatchResponse,
  parseReadingAnnotationResponse,
  READING_ANNOTATION_BATCH_MAX_ITEMS,
  READING_ANNOTATION_BATCH_MAX_TOTAL_CHARACTERS,
  type ReadingAnnotationBatchItemOutcome,
  type ReadingAnnotationBatchRequest,
  type ReadingAnnotationInput,
  type ReadingAnnotationRequest,
} from '@/src/core/messaging/readingAnnotation';
import {parseOffscreenRequest, parseOffscreenResponse} from '@/src/core/messaging/offscreen';
import {createOffscreenMessageListener, type OffscreenMessageDependencies} from '@/src/app/offscreen/messageRouter';
import type {OffscreenClient} from '@/src/platform/offscreen/client';
import {READING_ANNOTATION_REQUEST_TIMEOUT_MS, READING_ANNOTATION_WORKER_TIMEOUT_MS} from '@/src/core/readingAnnotation';
import {localModelIdleMs, sharedLocalModelResidency} from '@/src/shared/onnx/modelResidency';

type AnnotateReading = NonNullable<OffscreenMessageDependencies['readingAnnotation']>['annotate'];
type AnnotateReadingBatch = NonNullable<NonNullable<OffscreenMessageDependencies['readingAnnotation']>['annotateBatch']>;

const reading = {text: 'konnichiwa', language: 'ja', scheme: 'hepburn'};
const input = {text: 'こんにちは', language: 'ja'};
const flush = async () => { for (let index = 0; index < 8; index += 1) await Promise.resolve(); };
const owner = (tab = 1, frame = 0, documentId = 'doc') => ({sender: {id: 'extension', tab: {id: tab}, frameId: frame, documentId}});
function fakeWorker() {
  const instance = {postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null, onmessageerror: null} as unknown as Worker;
  return {instance, reply: (data: unknown) => instance.onmessage?.call(instance, {data} as MessageEvent),
    fail: () => instance.onerror?.call(instance, {} as ErrorEvent)};
}

afterEach(() => { sharedLocalModelResidency.reset(); readingAnnotationResidency.reset(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('读音标注消息边界', () => {
  it('严格限制请求文本、语言、请求标识及Worker回包，允许明确无需标注结果', () => {
    const request = {...input, requestId: 'reading:1'};
    expect(parseOffscreenRequest('READING_ANNOTATION', request)).toEqual(request);
    expect(parseOffscreenRequest('READING_ANNOTATION_CANCEL', {requestId: 'reading:1'})).toEqual({requestId: 'reading:1'});
    for (const invalid of [{...request, text: ''}, {...request, text: 'a'.repeat(3001)}, {...request, language: 'auto'}, {...request, requestId: '../bad'}]) {
      expect(() => parseOffscreenRequest('READING_ANNOTATION', invalid)).toThrow();
    }
    for (const result of [reading, null]) {
      expect(parseReadingAnnotationResponse({success: true, result})).toEqual({success: true, result});
      expect(parseOffscreenResponse('READING_ANNOTATION', {success: true, result})).toEqual({success: true, result});
    }
    expect(parseOffscreenResponse('READING_ANNOTATION_CANCEL', {success: true, cancelled: false})).toEqual({success: true, cancelled: false});
    expect(parseReadingAnnotationResponse({success: false, error: 'failed'})).toEqual({success: false, error: 'failed'});
    for (const result of [{...reading, text: ''}, {...reading, scheme: ''}, {...reading, text: 'a'.repeat(12001)}, {...reading, scheme: 'a'.repeat(65)}]) {
      expect(() => parseReadingAnnotationResponse({success: true, result})).toThrow();
    }
    expect(isReadingAnnotationWorkerRequest({id: 1, ...input})).toBe(true);
    expect(isReadingAnnotationWorkerRequest({id: 0, ...input})).toBe(false);
    for (const reply of [null, {}, {id: 0, ok: true, result: reading}, {id: 1, ok: false}, {id: 1, ok: 'yes'}, {id: 1, ok: true, result: {}}]) expect(isReadingAnnotationWorkerResponse(reply)).toBe(false);
    expect(isReadingAnnotationWorkerResponse({id: 1, ok: true, result: null})).toBe(true);
    expect(isReadingAnnotationWorkerResponse({id: 1, ok: false, error: 'offline'})).toBe(true);

    // 批量协议校验：条数上限 16、总字符上限 12000、条目级成功/空/失败结果。
    expect(READING_ANNOTATION_BATCH_MAX_ITEMS).toBe(16);
    expect(READING_ANNOTATION_BATCH_MAX_TOTAL_CHARACTERS).toBe(12_000);
    const batchReq = {items: [input, {text: '次', language: 'ja'}], requestId: 'reading:batch:1'};
    expect(parseOffscreenRequest('READING_ANNOTATION_BATCH', batchReq)).toEqual(batchReq);
    for (const badBatch of [
      {items: [], requestId: 'b:1'},
      {items: Array.from({length: 17}, () => input), requestId: 'b:2'},
      {items: [{...input, text: ''}], requestId: 'b:3'},
      {items: Array.from({length: 5}, () => ({text: 'あ'.repeat(2_500), language: 'ja'})), requestId: 'b:4'},
      {items: 'not-array', requestId: 'b:5'},
      {items: [input], requestId: '../bad'},
    ]) {
      expect(() => parseOffscreenRequest('READING_ANNOTATION_BATCH', badBatch)).toThrow();
    }
    const outcomes: ReadingAnnotationBatchItemOutcome[] = [
      {ok: true, result: reading},
      {ok: true, result: null},
      {ok: false, error: 'item error'},
    ];
    expect(isReadingAnnotationBatchResults(outcomes)).toBe(true);
    expect(isReadingAnnotationBatchItemOutcome({ok: false, error: 123})).toBe(false);
    expect(isReadingAnnotationBatchItemOutcome({ok: true, result: {}})).toBe(false);
    expect(parseReadingAnnotationBatchResponse({success: true, results: outcomes})).toEqual({success: true, results: outcomes});
    expect(parseOffscreenResponse('READING_ANNOTATION_BATCH', {success: true, results: outcomes})).toEqual({success: true, results: outcomes});
    expect(parseReadingAnnotationBatchResponse({success: false, error: 'failed'})).toEqual({success: false, error: 'failed'});
    expect(isReadingAnnotationWorkerBatchRequest({id: 1, items: [input]})).toBe(true);
    expect(isReadingAnnotationWorkerBatchRequest({id: 0, items: [input]})).toBe(false);
    expect(isReadingAnnotationWorkerBatchResponse({id: 1, ok: true, results: outcomes})).toBe(true);
    expect(isReadingAnnotationWorkerBatchResponse({id: 1, ok: false, error: 'offline'})).toBe(true);
    expect(isReadingAnnotationWorkerBatchResponse({id: 1, ok: true, results: [{}]})).toBe(false);
    expect(isReadingAnnotationWorkerBatchResponse(null)).toBe(false);
    expect(isReadingAnnotationWorkerBatchResponse({id: 1, ok: 'nope'})).toBe(false);
  });
});

describe('离屏读音Worker资源归属', () => {
  it.each(['onerror','onmessageerror'] as const)('忽略已释放 Worker 迟到的 %s，不中止新 Worker 的读音请求', async event => {
    vi.useFakeTimers();const old=fakeWorker(),fresh=fakeWorker();
    const runtime=createReadingAnnotationRuntime({createWorker:vi.fn().mockReturnValueOnce(old.instance).mockReturnValue(fresh.instance),idleMs:10});
    const first=runtime.annotate(input);const delayed=old.instance[event] as (()=>void);
    expect(typeof delayed).toBe('function');old.reply({id:1,ok:true,result:reading});await first;
    await vi.advanceTimersByTimeAsync(10);expect(old.instance.terminate).toHaveBeenCalledOnce();
    const next=runtime.annotate(input);delayed();
    expect(fresh.instance.terminate).not.toHaveBeenCalled();fresh.reply({id:2,ok:true,result:reading});
    await expect(next).resolves.toEqual(reading);runtime.dispose();
  });
  it('首次请求才创建Worker，串行处理，忽略无关消息，空闲释放后按需重建', async () => {
    vi.useFakeTimers(); const first = fakeWorker(), second = fakeWorker();
    const createWorker = vi.fn().mockReturnValueOnce(first.instance).mockReturnValue(second.instance);
    const runtime = createReadingAnnotationRuntime({createWorker}); expect(createWorker).not.toHaveBeenCalled();
    const envelope: ReadingAnnotationInput & {id: number; requestId: string} = {...input, id: 999, requestId: 'offscreen:1'};
    const a = runtime.annotate(envelope), b = runtime.annotate({...input, text: '次'});
    expect(first.instance.postMessage).toHaveBeenCalledTimes(1);
    expect(first.instance.postMessage).toHaveBeenCalledWith({id: 1, ...input});
    first.reply(null); first.reply({id: 999, ok: true, result: reading});
    first.reply({id: 1, ok: true, result: reading}); await expect(a).resolves.toEqual(reading);
    expect(first.instance.postMessage).toHaveBeenLastCalledWith({id: 2, text: '次', language: 'ja'});
    first.reply({id: 2, ok: true, result: null}); await expect(b).resolves.toBeNull();
    first.reply({id: 2, ok: true, result: reading});
    const defaultIdle = localModelIdleMs();
    vi.advanceTimersByTime(defaultIdle - 1); expect(first.instance.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(first.instance.terminate).toHaveBeenCalledOnce();
    const c = runtime.annotate(input); second.reply({id: 3, ok: true, result: reading}); await c;
    second.fail(); expect(second.instance.terminate).toHaveBeenCalledOnce(); runtime.dispose();
  });

  it('未指定 idleMs 时按设备内存遵循 localModelIdleMs，显式传入 idleMs 优先', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', {deviceMemory: 4});
    const lowWorker = fakeWorker();
    const lowRuntime = createReadingAnnotationRuntime({createWorker: () => lowWorker.instance});
    const lowJob = lowRuntime.annotate(input); lowWorker.reply({id: 1, ok: true, result: reading}); await lowJob;
    vi.advanceTimersByTime(59_999); expect(lowWorker.instance.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(lowWorker.instance.terminate).toHaveBeenCalledOnce();
    lowRuntime.dispose();

    vi.stubGlobal('navigator', {deviceMemory: 8});
    const highWorker = fakeWorker();
    const highRuntime = createReadingAnnotationRuntime({createWorker: () => highWorker.instance});
    const highJob = highRuntime.annotate(input); highWorker.reply({id: 1, ok: true, result: reading}); await highJob;
    vi.advanceTimersByTime(179_999); expect(highWorker.instance.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(highWorker.instance.terminate).toHaveBeenCalledOnce();
    highRuntime.dispose();

    const customWorker = fakeWorker();
    const customRuntime = createReadingAnnotationRuntime({createWorker: () => customWorker.instance, idleMs: 15_000});
    const customJob = customRuntime.annotate(input); customWorker.reply({id: 1, ok: true, result: reading}); await customJob;
    vi.advanceTimersByTime(14_999); expect(customWorker.instance.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1); expect(customWorker.instance.terminate).toHaveBeenCalledOnce();
    customRuntime.dispose();
  });

  it('慢下载超过旧预算后换句不重启共享词典，取消句不派发或泄漏迟到结果', async () => {
    vi.useFakeTimers();
    const worker = fakeWorker(); const createWorker = vi.fn(() => worker.instance);
    const runtime = createReadingAnnotationRuntime({createWorker});
    const oldAbort = new AbortController(), queuedAbort = new AbortController();
    const old = runtime.annotate(input, oldAbort.signal), queued = runtime.annotate(input, queuedAbort.signal);
    const oldRejected = expect(old).rejects.toMatchObject({name: 'AbortError'}), queuedRejected = expect(queued).rejects.toMatchObject({name: 'AbortError'});
    await vi.advanceTimersByTimeAsync(45_000);
    expect(worker.instance.terminate).not.toHaveBeenCalled();
    oldAbort.abort(); queuedAbort.abort(); await oldRejected; await queuedRejected;
    const latest = runtime.annotate({...input, text: '次の文'});
    expect(worker.instance.postMessage).toHaveBeenCalledTimes(1); expect(worker.instance.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    worker.reply({id: 1, ok: true, result: reading});
    expect(worker.instance.postMessage).toHaveBeenLastCalledWith({id: 3, text: '次の文', language: 'ja'});
    const latestReading = {...reading, text: 'tsugi no bun'};
    worker.reply({id: 1, ok: true, result: reading});
    worker.reply({id: 3, ok: true, result: latestReading});
    await expect(latest).resolves.toEqual(latestReading);
    expect(createWorker).toHaveBeenCalledOnce();
    const pending = runtime.annotate(input); const pendingRejected = expect(pending).rejects.toMatchObject({name: 'AbortError'});
    const queuedOnDispose = runtime.annotate(input); const queuedOnDisposeRejected = expect(queuedOnDispose).rejects.toMatchObject({name: 'AbortError'});
    runtime.dispose(); await pendingRejected; await queuedOnDisposeRejected;
    await expect(runtime.annotate(input)).rejects.toMatchObject({name: 'AbortError'});
    const stopped = new AbortController(); stopped.abort();
    await expect(createReadingAnnotationRuntime({createWorker}).annotate(input, stopped.signal)).rejects.toMatchObject({name: 'AbortError'});
  });

  it('首次下载等待仍有总上限，到期回收Worker并允许重试', async () => {
    vi.useFakeTimers(); const worker = fakeWorker(), retryWorker = fakeWorker();
    const createWorker = vi.fn().mockReturnValueOnce(worker.instance).mockReturnValue(retryWorker.instance);
    const runtime = createReadingAnnotationRuntime({createWorker});
    const pending = runtime.annotate(input), rejected = expect(pending).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(READING_ANNOTATION_WORKER_TIMEOUT_MS - 1);
    expect(worker.instance.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); await rejected;
    expect(worker.instance.terminate).toHaveBeenCalledOnce();
    const retry = runtime.annotate(input);
    retryWorker.reply({id: 2, ok: true, result: reading});
    await expect(retry).resolves.toEqual(reading);
    runtime.dispose();
  });

  it('超时、损坏回包和Worker错误都回收实例，后续任务可以重试', async () => {
    vi.useFakeTimers(); const workers = Array.from({length: 6}, () => fakeWorker()); let index = 0;
    const runtime = createReadingAnnotationRuntime({createWorker: () => workers[index++].instance, timeoutMs: 50, idleMs: 20});
    const timeout = runtime.annotate(input); const timedOut = expect(timeout).rejects.toThrow('超时'); vi.advanceTimersByTime(50); await timedOut;
    const malformed = runtime.annotate(input); const malformedRejected = expect(malformed).rejects.toThrow('格式'); workers[1].reply({id: 2, ok: true, result: {}}); await malformedRejected;
    const mismatch = runtime.annotate(input); const mismatchRejected = expect(mismatch).rejects.toThrow('语言'); workers[2].reply({id: 3, ok: true, result: {...reading, language: 'ko'}}); await mismatchRejected;
    const crash = runtime.annotate(input); const crashRejected = expect(crash).rejects.toThrow('执行'); workers[3].fail(); await crashRejected;
    const clone = runtime.annotate(input); const cloneRejected = expect(clone).rejects.toThrow('读取'); workers[4].instance.onmessageerror?.call(workers[4].instance, {} as MessageEvent); await cloneRejected;
    const engineFailure = runtime.annotate(input); const engineRejected = expect(engineFailure).rejects.toThrow('failed'); workers[5].reply({id: 6, ok: false, error: 'failed'}); await engineRejected;
    const retry = runtime.annotate(input); workers[5].reply({id: 7, ok: true, result: reading}); await retry;
    runtime.dispose();
  });

  it('创建和postMessage异常不锁死槽位，队列有界且新请求延后空闲回收', async () => {
    vi.useFakeTimers(); const worker = fakeWorker(); const createWorker = vi.fn().mockImplementationOnce(() => {throw new Error('create');}).mockReturnValue(worker.instance);
    const runtime = createReadingAnnotationRuntime({createWorker});
    await expect(runtime.annotate(input)).rejects.toThrow('create');
    (worker.instance.postMessage as Mock<Worker['postMessage']>).mockImplementationOnce(() => {throw new Error('post');});
    await expect(runtime.annotate(input)).rejects.toThrow('post');
    const active = runtime.annotate(input); const jobs = Array.from({length: 16}, () => runtime.annotate(input));
    await expect(runtime.annotate(input)).rejects.toThrow('队列已满');
    const outcomes = Promise.allSettled([active, ...jobs]); runtime.dispose(); await outcomes;
    const otherWorker = fakeWorker(); const other = createReadingAnnotationRuntime({createWorker: () => otherWorker.instance, idleMs: 20});
    const first = other.annotate(input); otherWorker.reply({id: 1, ok: true, result: null}); await first;
    vi.advanceTimersByTime(10); const second = other.annotate(input); vi.advanceTimersByTime(10); expect(otherWorker.instance.terminate).not.toHaveBeenCalled();
    otherWorker.reply({id: 2, ok: true, result: null}); await second; other.dispose();
  });

  it('读音 Worker 常驻协调器完全隔离于 sharedLocalModelResidency，不被重型 ONNX 驱逐也不驱逐大模型', async () => {
    vi.stubGlobal('navigator', {deviceMemory: 4});
    const heavyEvict = vi.fn();
    const firstWorker = fakeWorker(), recreatedWorker = fakeWorker();
    const createWorker = vi.fn().mockReturnValueOnce(firstWorker.instance).mockReturnValueOnce(recreatedWorker.instance);
    const runtime = createReadingAnnotationRuntime({createWorker, idleMs: 60_000});

    // 重型引擎常驻在 sharedLocalModelResidency，读音 Worker 启动不应驱逐它，也不应出现在 shared 快照中。
    sharedLocalModelResidency.markResident('whisper-asr', heavyEvict);
    const activeJob = runtime.annotate(input);
    expect(heavyEvict).not.toHaveBeenCalled();
    expect(sharedLocalModelResidency.getSnapshot().entries.find(entry => entry.id === 'reading-annotation')).toBeUndefined();
    expect(readingAnnotationResidency.getSnapshot().entries.find(entry => entry.id === 'reading-annotation')?.activeCount).toBe(1);

    firstWorker.reply({id: 1, ok: true, result: reading});
    await expect(activeJob).resolves.toEqual(reading);

    // 4GB 单槽位下重型引擎进入 sharedLocalModelResidency，空闲读音 Worker 绝不会被驱逐。
    const releaseOther = sharedLocalModelResidency.acquire('video-transcription');
    expect(firstWorker.instance.terminate).not.toHaveBeenCalled();
    releaseOther();

    // 独立协调器自身仍保持容量 1：其内部有新引擎占用时可驱逐空闲读音 Worker，再次请求时重建。
    const releasePeer = readingAnnotationResidency.acquire('other-reading-slot');
    expect(firstWorker.instance.terminate).toHaveBeenCalledOnce();
    releasePeer();

    const retryJob = runtime.annotate(input);
    recreatedWorker.reply({id: 2, ok: true, result: reading});
    await expect(retryJob).resolves.toEqual(reading);
    expect(createWorker).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });

  it('annotateBatch 单次 postMessage 派发并严格校验回包、长度、语言与取消边界', async () => {
    const workers = Array.from({length: 5}, () => fakeWorker());
    let index = 0;
    const runtime = createReadingAnnotationRuntime({createWorker: () => workers[index++].instance, idleMs: 60_000});

    await expect(runtime.annotateBatch([])).resolves.toEqual([]);
    await expect(runtime.annotateBatch(Array.from({length: 17}, () => input))).rejects.toThrow('数量超限');
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(runtime.annotateBatch([input], preAborted.signal)).rejects.toMatchObject({name: 'AbortError'});

    const items: ReadingAnnotationInput[] = [input, {text: '次', language: 'ja'}, {text: '失敗', language: 'ja'}];
    const batch = runtime.annotateBatch(items);
    expect(workers[0].instance.postMessage).toHaveBeenCalledTimes(1);
    expect(workers[0].instance.postMessage).toHaveBeenCalledWith({id: 1, items});
    const outcomes: ReadingAnnotationBatchItemOutcome[] = [
      {ok: true, result: reading},
      {ok: true, result: null},
      {ok: false, error: '读音暂不可用'},
    ];
    workers[0].reply({id: 1, ok: true, results: outcomes});
    await expect(batch).resolves.toEqual(outcomes);

    const badFormat = runtime.annotateBatch(items);
    const badFormatErr = expect(badFormat).rejects.toThrow('格式');
    workers[0].reply({id: 2, ok: true, results: 'bad'});
    await badFormatErr;

    const failedEnvelope = runtime.annotateBatch(items);
    const failedEnvelopeErr = expect(failedEnvelope).rejects.toThrow('worker boom');
    workers[1].reply({id: 3, ok: false, error: 'worker boom'});
    await failedEnvelopeErr;

    const wrongLen = runtime.annotateBatch(items);
    const wrongLenErr = expect(wrongLen).rejects.toThrow('格式');
    workers[1].reply({id: 4, ok: true, results: [{ok: true, result: reading}]});
    await wrongLenErr;

    const wrongLang = runtime.annotateBatch([input]);
    const wrongLangErr = expect(wrongLang).rejects.toThrow('语言');
    workers[2].reply({id: 5, ok: true, results: [{ok: true, result: {...reading, language: 'ko'}}]});
    await wrongLangErr;

    runtime.dispose();
    await expect(runtime.annotateBatch([input])).rejects.toMatchObject({name: 'AbortError'});
  });

  it('extends idle TTL during active video playback session and restores base TTL when paused/ended', async () => {
    vi.useFakeTimers();
    const w = fakeWorker();
    const runtime = createReadingAnnotationRuntime({createWorker: () => w.instance, idleMs: 60_000, playbackIdleMs: 300_000});
    const job = runtime.annotate(input);
    w.reply({id: 1, ok: true, result: reading});
    await job;
    runtime.setPlaybackActive(true);
    vi.advanceTimersByTime(180_000);
    expect(w.instance.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(120_000);
    expect(w.instance.terminate).toHaveBeenCalledOnce();

    const w2 = fakeWorker();
    const runtime2 = createReadingAnnotationRuntime({createWorker: () => w2.instance, idleMs: 60_000});
    runtime2.setPlaybackActive(true);
    const job2 = runtime2.annotate(input);
    w2.reply({id: 1, ok: true, result: reading});
    await job2;
    vi.advanceTimersByTime(240_000);
    expect(w2.instance.terminate).not.toHaveBeenCalled();
    runtime2.setPlaybackActive(false);
    vi.advanceTimersByTime(59_999);
    expect(w2.instance.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(w2.instance.terminate).toHaveBeenCalledOnce();
    runtime.dispose();
    runtime2.dispose();
  });
});

describe('后台读音发送方与取消隔离', () => {
  it('请求标识生成失败后释放占位，同一读音请求可重试', async () => {
    const send = vi.fn(async () => ({success: true, result: reading}));
    const createRequestId = vi.fn().mockImplementationOnce(() => {throw new Error('random generator unavailable');}).mockReturnValue('offscreen:retry');
    const handlers = createVideoReadingAnnotationHandlers({runtimeId: 'extension', offscreen: {send} as unknown as OffscreenClient, createRequestId});
    const request: ReadingAnnotationRequest & {type: 'fluentReadAnnotateVideoReading'} = {type: 'fluentReadAnnotateVideoReading', ...input, requestId: 'page:retry'};
    await expect(handlers[0].handle(request, owner())).rejects.toThrow('random generator unavailable'); expect(send).not.toHaveBeenCalled();
    await expect(handlers[0].handle(request, owner())).resolves.toEqual({success: true, result: reading}); expect(send).toHaveBeenCalledOnce();
  });
  it('真实content信封依次路由到离屏与Worker，只转发正文语言并保留各层自有编号', async () => {
    const worker = fakeWorker();
    const runtime = createReadingAnnotationRuntime({createWorker: () => worker.instance});
    const dependencies = {runtimeId: 'extension', readingAnnotation: runtime,
      translate: vi.fn(), ttsPlayer: {play: vi.fn(), stop: vi.fn(), seek: vi.fn()}, fetchImage: vi.fn(), translateImage: vi.fn(), translateArea: vi.fn(), downloadOcrLanguages: vi.fn()} as OffscreenMessageDependencies;
    const listener = createOffscreenMessageListener(dependencies);
    const send = vi.fn((message: object) => new Promise(resolve => listener({...message, target: 'offscreen'}, {id: 'extension'}, resolve)));
    const handlers = createVideoReadingAnnotationHandlers({runtimeId: 'extension', offscreen: {send} as unknown as OffscreenClient, createRequestId: () => 'offscreen:unique'});
    const envelope: ReadingAnnotationRequest & {type: 'fluentReadAnnotateVideoReading'; id: number} = {
      type: 'fluentReadAnnotateVideoReading', ...input, requestId: 'page:1', id: 999,
    };
    const pending = handlers[0].handle(envelope, owner()); await flush();
    expect(send).toHaveBeenCalledWith({type: 'READING_ANNOTATION', ...input, requestId: 'offscreen:unique'}, expect.objectContaining({signal: expect.any(AbortSignal), timeoutMs: READING_ANNOTATION_REQUEST_TIMEOUT_MS}));
    expect(worker.instance.postMessage).toHaveBeenCalledWith({id: 1, ...input});
    worker.reply({id: 1, ok: true, result: reading});
    await expect(pending).resolves.toEqual({success: true, result: reading});
    runtime.dispose();
  });

  it('绑定tab/frame/document所有权，在离屏等待期间取消并忽略迟到成功', async () => {
    let complete!: (value: unknown) => void;
    const send = vi.fn((_message: unknown, _options: {signal: AbortSignal}) => new Promise(resolve => {complete = resolve;}));
    const handlers = createVideoReadingAnnotationHandlers({runtimeId: 'extension', offscreen: {send} as unknown as OffscreenClient, createRequestId: () => 'offscreen:unique'});
    const request: ReadingAnnotationRequest & {type: 'fluentReadAnnotateVideoReading'} = {type: 'fluentReadAnnotateVideoReading', ...input, requestId: 'page:1'};
    const pending = handlers[0].handle(request as never, owner()); await flush();
    expect(await handlers[2].handle({requestId: 'page:1'} as never, owner(2))).toMatchObject({cancelled: false});
    expect(await handlers[2].handle({requestId: 'page:1'} as never, owner(1, 1))).toMatchObject({cancelled: false});
    expect(await handlers[2].handle({requestId: 'page:1'} as never, owner(1, 0, 'new-document'))).toMatchObject({cancelled: false});
    expect(send.mock.calls[0][1].signal.aborted).toBe(false);
    expect(await handlers[2].handle({requestId: 'page:1'} as never, owner())).toMatchObject({cancelled: true});
    expect(send.mock.calls[0][1].signal.aborted).toBe(true);
    expect(send.mock.calls[0][0]).toEqual({type: 'READING_ANNOTATION', ...input, requestId: 'offscreen:unique'});
    complete({success: true, result: reading}); await expect(pending).resolves.toMatchObject({success: false, error: '读音标注已取消'});
  });

  it('拒绝损坏、非内容页面和重复标识，先取消不会启动，失败后可以新请求', async () => {
    const send = vi.fn().mockResolvedValue({success: true, result: reading});
    const handlers = createVideoReadingAnnotationHandlers({runtimeId: 'extension', offscreen: {send} as unknown as OffscreenClient});
    const request = {...input, requestId: 'page:1'};
    for (const context of [{}, {sender: {id: 'extension'}}, {sender: {id: 'other', tab: {id: 1}}}, owner(-1)]) await expect(handlers[0].handle(request as never, context)).rejects.toThrow('发送方');
    await expect(handlers[0].handle({...request, text: ''} as never, owner())).rejects.toThrow('格式');
    expect(() => handlers[2].handle({requestId: '../bad'} as never, owner())).toThrow('格式');
    expect(() => handlers[2].handle({requestId: 'valid'} as never, {})).toThrow('发送方');
    await handlers[2].handle({requestId: 'page:1'} as never, owner());
    await expect(handlers[0].handle(request as never, owner())).resolves.toMatchObject({success: false}); expect(send).not.toHaveBeenCalled();
    const first = handlers[0].handle(request as never, owner());
    await expect(handlers[0].handle(request as never, owner())).rejects.toThrow('重复'); await first;
    expect(send.mock.calls[0][0].requestId).toMatch(/^reading:/);
    send.mockRejectedValueOnce(new Error('offline'));
    await expect(handlers[0].handle(request as never, owner())).rejects.toThrow('offline');
    await expect(handlers[0].handle(request as never, owner())).resolves.toMatchObject({success: true});
  });

  it('批量读音处理器完整路由至离屏 Worker，剥离额外字段并共享取消隔离与队列上限', async () => {
    const worker = fakeWorker();
    const runtime = createReadingAnnotationRuntime({createWorker: () => worker.instance});
    const dependencies = {runtimeId: 'extension', readingAnnotation: runtime,
      translate: vi.fn(), ttsPlayer: {play: vi.fn(), stop: vi.fn(), seek: vi.fn()}, fetchImage: vi.fn(), translateImage: vi.fn(), translateArea: vi.fn(), downloadOcrLanguages: vi.fn()} as OffscreenMessageDependencies;
    const listener = createOffscreenMessageListener(dependencies);
    const send = vi.fn((message: object) => new Promise(resolve => listener({...message, target: 'offscreen'}, {id: 'extension'}, resolve)));
    const handlers = createVideoReadingAnnotationHandlers({runtimeId: 'extension', offscreen: {send} as unknown as OffscreenClient, createRequestId: () => 'offscreen:batch'});
    const batchHandler = handlers[1];
    expect(batchHandler.type).toBe('fluentReadAnnotateVideoReadingBatch');
    const envelope: ReadingAnnotationBatchRequest & {type: 'fluentReadAnnotateVideoReadingBatch'; items: Array<ReadingAnnotationInput & {extra?: string}>} = {
      type: 'fluentReadAnnotateVideoReadingBatch',
      items: [{...input, extra: 'drop'}, {text: '次', language: 'ja'}],
      requestId: 'page:batch:1',
    };
    const pending = batchHandler.handle(envelope, owner());
    await flush();
    expect(send).toHaveBeenCalledWith(
      {type: 'READING_ANNOTATION_BATCH', items: [input, {text: '次', language: 'ja'}], requestId: 'offscreen:batch'},
      expect.objectContaining({signal: expect.any(AbortSignal), timeoutMs: READING_ANNOTATION_REQUEST_TIMEOUT_MS}),
    );
    expect(worker.instance.postMessage).toHaveBeenCalledWith({id: 1, items: [input, {text: '次', language: 'ja'}]});
    const results: ReadingAnnotationBatchItemOutcome[] = [{ok: true, result: reading}, {ok: true, result: null}];
    worker.reply({id: 1, ok: true, results});
    await expect(pending).resolves.toEqual({success: true, results});
    runtime.dispose();
  });

  it('同时挂起和先取消记录都有上限，未带frame/document的发送方仍使用稳定隔离键', async () => {
    const send = vi.fn().mockImplementation(() => new Promise(() => undefined));
    const handlers = createVideoReadingAnnotationHandlers({runtimeId: 'extension', offscreen: {send} as unknown as OffscreenClient, createRequestId: () => 'unique'});
    const minimalOwner = {sender: {id: 'extension', tab: {id: 1}}};
    for (let index = 0; index < 257; index += 1) await handlers[2].handle({requestId: `cancel:${index}`} as never, minimalOwner);
    void handlers[0].handle({...input, requestId: 'cancel:0'} as never, minimalOwner);
    await expect(handlers[0].handle({...input, requestId: 'cancel:256'} as never, minimalOwner)).resolves.toMatchObject({success: false});
    for (let index = 0; index < 31; index += 1) void handlers[0].handle({...input, requestId: `pending:${index}`} as never, minimalOwner);
    await expect(handlers[0].handle({...input, requestId: 'overflow'} as never, minimalOwner)).rejects.toThrow('队列已满');
    expect(send).toHaveBeenCalledTimes(32);
  });
});

describe('离屏读音路由', () => {
  function setup(annotate = vi.fn<AnnotateReading>(async () => reading), feature = true) {
    const dependencies = {runtimeId: 'extension', readingAnnotation: feature ? {annotate} : undefined,
      translate: vi.fn(), ttsPlayer: {play: vi.fn(), stop: vi.fn(), seek: vi.fn()}, fetchImage: vi.fn(), translateImage: vi.fn(), translateArea: vi.fn(), downloadOcrLanguages: vi.fn()} as OffscreenMessageDependencies;
    const listener = createOffscreenMessageListener(dependencies);
    const dispatch = (message: object, sender: unknown = {id: 'extension'}) => new Promise<any>(resolve => listener({target: 'offscreen', ...message}, sender, resolve));
    return {annotate, listener, dispatch};
  }
  it('只接受后台代理，完整校验输入和结果，传播失败与null结果', async () => {
    const request = {type: 'READING_ANNOTATION', ...input, requestId: 'a'};
    const {dispatch, annotate} = setup();
    for (const sender of [{}, {id: 'other'}, {id: 'extension', tab: {id: 1}}]) await expect(dispatch(request, sender)).resolves.toMatchObject({success: false});
    await expect(setup(undefined, false).dispatch(request)).resolves.toMatchObject({success: false});
    await expect(dispatch({...request, text: ''})).resolves.toMatchObject({success: false});
    await expect(dispatch(request)).resolves.toEqual({success: true, result: reading});
    annotate.mockResolvedValueOnce(null as never); await expect(dispatch({...request, requestId: 'b'})).resolves.toEqual({success: true, result: null});
    annotate.mockResolvedValueOnce({text: ''} as never); await expect(dispatch({...request, requestId: 'c'})).resolves.toMatchObject({success: false, error: '读音标注结果无效'});
    annotate.mockRejectedValueOnce(new Error('engine')); await expect(dispatch({...request, requestId: 'd'})).resolves.toMatchObject({success: false, error: 'engine'});
  });

  it('先取消、重复请求与在途取消均不放行旧结果，回复保持一次', async () => {
    let complete!: (value: typeof reading) => void;
    const annotate = vi.fn<AnnotateReading>(() => new Promise<typeof reading>(resolve => {complete = resolve;}));
    const {dispatch} = setup(annotate); const request = {type: 'READING_ANNOTATION', ...input, requestId: 'a'};
    await dispatch({type: 'READING_ANNOTATION_CANCEL', requestId: 'a'});
    await expect(dispatch(request)).resolves.toMatchObject({success: false}); expect(annotate).not.toHaveBeenCalled();
    const pending = dispatch(request); await flush();
    await expect(dispatch(request)).resolves.toMatchObject({success: false, error: '读音标注请求标识重复'});
    await expect(dispatch({type: 'READING_ANNOTATION_CANCEL', requestId: 'a'})).resolves.toMatchObject({success: true, cancelled: true});
    await expect(pending).resolves.toMatchObject({success: false, cancelled: true});
    expect(annotate.mock.calls[0][1]!.aborted).toBe(true); complete(reading); await flush();
    await expect(dispatch({type: 'READING_ANNOTATION_CANCEL', requestId: '../bad'})).resolves.toMatchObject({success: false});
    for (let index = 0; index < 257; index += 1) await dispatch({type: 'READING_ANNOTATION_CANCEL', requestId: `cancel:${index}`});
    await expect(dispatch({...request, requestId: 'cancel:256'})).resolves.toMatchObject({success: false});
  });

  it('READING_ANNOTATION_BATCH 支持直接批量、先取消、重复标识、结果校验与单条回退', async () => {
    const annotateBatch = vi.fn<AnnotateReadingBatch>(async () => [{ok: true, result: reading}, {ok: true, result: null}]);
    const annotate = vi.fn<AnnotateReading>(async () => reading);
    const dependencies = {runtimeId: 'extension', readingAnnotation: {annotate, annotateBatch},
      translate: vi.fn(), ttsPlayer: {play: vi.fn(), stop: vi.fn(), seek: vi.fn()}, fetchImage: vi.fn(), translateImage: vi.fn(), translateArea: vi.fn(), downloadOcrLanguages: vi.fn()} as OffscreenMessageDependencies;
    const listener = createOffscreenMessageListener(dependencies);
    const dispatch = (message: object) => new Promise<any>(resolve => listener({target: 'offscreen', ...message}, {id: 'extension'}, resolve));
    const batchReq = {type: 'READING_ANNOTATION_BATCH', items: [input, {text: '次', language: 'ja'}], requestId: 'batch:1'};

    await expect(dispatch({...batchReq, items: []})).resolves.toMatchObject({success: false});
    await dispatch({type: 'READING_ANNOTATION_CANCEL', requestId: 'batch:1'});
    await expect(dispatch(batchReq)).resolves.toMatchObject({success: false, error: '读音标注已取消'});
    expect(annotateBatch).not.toHaveBeenCalled();

    let resolvePending!: (value: ReadingAnnotationBatchItemOutcome[]) => void;
    annotateBatch.mockImplementationOnce(() => new Promise(resolve => { resolvePending = resolve; }));
    const pending = dispatch({...batchReq, requestId: 'batch:dup'});
    await flush();
    await expect(dispatch({...batchReq, requestId: 'batch:dup'})).resolves.toMatchObject({success: false, error: '读音标注请求标识重复'});
    resolvePending([{ok: true, result: reading}, {ok: true, result: null}]);
    await expect(pending).resolves.toEqual({success: true, results: [{ok: true, result: reading}, {ok: true, result: null}]});

    annotateBatch.mockResolvedValueOnce([{ok: true, result: reading}]);
    await expect(dispatch({...batchReq, requestId: 'batch:badlen'})).resolves.toMatchObject({success: false, error: '批量读音标注结果无效'});
    annotateBatch.mockRejectedValueOnce(new Error('batch failed'));
    await expect(dispatch({...batchReq, requestId: 'batch:err'})).resolves.toMatchObject({success: false, error: 'batch failed'});

    // 未实现 annotateBatch 时按条回退：隔离坏结果与抛错，并在取消时中止后续条目。
    const fallbackAnnotate = vi.fn<AnnotateReading>()
      .mockResolvedValueOnce(reading)
      .mockResolvedValueOnce({text: ''} as never)
      .mockRejectedValueOnce(new Error('single fail'));
    const fallback = setup(fallbackAnnotate);
    await expect(fallback.dispatch({
      type: 'READING_ANNOTATION_BATCH',
      items: [input, {text: '坏', language: 'ja'}, {text: '错', language: 'ja'}],
      requestId: 'batch:fallback',
    })).resolves.toEqual({
      success: true,
      results: [
        {ok: true, result: reading},
        {ok: false, error: '读音标注结果无效'},
        {ok: false, error: 'single fail'},
      ],
    });

    let resolveFirst!: (value: typeof reading) => void;
    fallbackAnnotate.mockReset().mockImplementationOnce((_item, _signal) => new Promise(resolve => { resolveFirst = resolve; }));
    const cancelPending = fallback.dispatch({type: 'READING_ANNOTATION_BATCH', items: [input, {text: '次', language: 'ja'}], requestId: 'batch:cancel'});
    await flush();
    await fallback.dispatch({type: 'READING_ANNOTATION_CANCEL', requestId: 'batch:cancel'});
    resolveFirst(reading);
    await expect(cancelPending).resolves.toMatchObject({success: false, cancelled: true});
    expect(fallbackAnnotate).toHaveBeenCalledTimes(1);
  });
});
