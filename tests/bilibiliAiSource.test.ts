import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
    BilibiliAiSource,
    createMemoizedBilibiliAiSource,
    createMemoizedBilibiliCidResolver,
    type BilibiliAiPorts,
} from '@/src/features/video-subtitle/content/bilibiliAiSource';
import type {VideoAiFullCaptureOptions} from '@/src/features/video-subtitle/content/video-ai/fullCapture';
const harness = vi.hoisted(() => ({options: null as VideoAiFullCaptureOptions | null, start: vi.fn(), cancel: vi.fn(), destroy: vi.fn()}));
vi.mock('@/src/features/video-subtitle/content/video-ai/fullCapture', () => ({VideoAiFullCaptureController: class {
    constructor(options: VideoAiFullCaptureOptions) {harness.options = options;}
    start = harness.start; cancel = harness.cancel; destroy = harness.destroy; getSessionId = () => 1;
}}));
beforeEach(() => {harness.start.mockReset(); harness.cancel.mockReset(); harness.destroy.mockReset();});
function fixture() {
    const send = vi.fn(async (_message: unknown): Promise<unknown> => ({success: true, models: ['small']}));
    const ports: BilibiliAiPorts = {send, getVideo: () => null, getAudio: async () => new Float32Array(), getModel: () => 'small',
        getLanguage: () => 'en', getProvider: () => 'browser', getNativeBaseUrl: () => 'http://127.0.0.1:8000', changed: vi.fn()};
    const source = new BilibiliAiSource(ports); source.sync('one');
    return {source, send, ports, options: harness.options!};
}
describe('B 站 AI 字幕会话', () => {
    it('自带字幕标记到达时取消自动模型检查，保留后续手动生成', async () => {
        const f = fixture(); let resolve!: (value: unknown) => void;
        f.send.mockImplementationOnce(() => new Promise(done => {resolve = done;}));
        const pending = f.source.start(true); f.source.stopAutomatic();
        resolve({success: true, models: ['small']}); await pending;
        expect(harness.start).not.toHaveBeenCalled(); expect(f.source.status).toBe('idle');
        f.send.mockResolvedValue({success: true, models: ['small']});
        await f.source.start(); const cancellations = harness.cancel.mock.calls.length;
        f.source.stopAutomatic(); expect(harness.cancel).toHaveBeenCalledTimes(cancellations);
        expect(f.source.status).toBe('running');
    });
    it('仅使用已下载模型，自动尝试去重且手动停止后不会自动重启', async () => {
        const f = fixture();
        await f.source.start(true); expect(harness.start).toHaveBeenCalledOnce();
        await f.source.start(true); expect(f.send).toHaveBeenCalledOnce();
        f.source.stop(); await f.source.start(true); expect(harness.start).toHaveBeenCalledOnce();
        await f.source.start(); expect(harness.start).toHaveBeenCalledTimes(2);
        f.source.sync('two'); expect(f.source.status).toBe('idle');
        await f.source.start(true); expect(harness.start).toHaveBeenCalledTimes(3);
        f.source.destroy(); expect(harness.destroy).toHaveBeenCalledOnce();
    });
    it('缺模型时明确提示设置，状态读取失败可重试，均不下载模型', async () => {
        const f = fixture(); f.send.mockResolvedValueOnce({success: true, models: []});
        await f.source.start(true); expect(f.source.error).toContain('下载');
        await f.source.start(true); expect(f.send).toHaveBeenCalledOnce();
        f.send.mockRejectedValueOnce(new Error('offline'));
        await f.source.start(); expect(f.source.error).toContain('无法读取');
        await f.source.start(); expect(harness.start).toHaveBeenCalledOnce();
        expect(f.send.mock.calls.every(([message]) => (message as {type: string}).type === 'fluentReadGetLocalVideoModelState')).toBe(true);
    });
    it.each(['switch', 'stop', 'destroy'] as const)('检查模型期间 %s 会隔离迟到结果', async action => {
        const f = fixture(); let resolve!: (value: unknown) => void;
        f.send.mockImplementationOnce(() => new Promise(done => {resolve = done;}));
        const pending = f.source.start(); await f.source.start();
        if (action === 'switch') f.source.sync('two'); else if (action === 'stop') f.source.stop(); else f.source.destroy();
        resolve({success: true, models: ['small']}); await pending;
        expect(harness.start).not.toHaveBeenCalled();
    });
    it('隔离迟到的检查错误，未绑定或销毁后不能开始', async () => {
        const f = fixture(); let reject!: (error: Error) => void;
        f.send.mockImplementationOnce(() => new Promise((_done, fail) => {reject = fail;}));
        const pending = f.source.start(); f.source.sync(''); reject(new Error('late')); await pending;
        expect(f.source.error).toBe(''); await f.source.start(); expect(harness.start).not.toHaveBeenCalled();
        f.source.destroy(); f.source.sync('three'); await f.source.start(); expect(f.options.isSupported()).toBe(false);
    });
    it('冻结后台身份，传递 PCM，发布进度，完成后释放后台资源', async () => {
        const f = fixture(); await f.source.start(); expect(f.options.isSupported()).toBe(true);
        f.send.mockResolvedValueOnce({success: true});
        f.options.onSessionStart!(1);
        expect(f.send.mock.calls.at(-1)![0]).toMatchObject({type: 'fluentReadPrepareLocalVideoModel', sourceLanguage: 'en', model: 'small', provider: 'browser', keepWarm: true});
        f.options.onProgress!({phase: 'transcribing', progress: .5, capturedMs: 1, durationMs: 1, transcribedMs: 0, windowIndex: 0, windowCount: 1});
        expect(f.source.progress).toBe(.5);
        const chunk = {pcm: new Float32Array([.1]), sessionId: 1, startMs: 0, durationMs: 1, audioDurationMs: 1, playbackRate: 1, sequence: 1};
        f.send.mockResolvedValueOnce({success: true, text: 'hello'});
        expect(await f.options.transcribe(chunk)).toMatchObject({text: 'hello'});
        expect(f.send.mock.calls.at(-1)![0]).toMatchObject({type: 'fluentReadTranscribeLocalVideoAudio', sourceLanguage: 'en', model: 'small', provider: 'browser'});
        const cues = [{startMs: 0, durationMs: 1000, text: 'hello', availableAtMs: 0, spokenEndMs: 1000}];
        f.options.onCuesProgress!(cues, 1); expect(f.source.cues).toEqual(cues);
        await f.options.onTranscriptionComplete(cues, 1);
        f.send.mockResolvedValueOnce({success: true});
        f.options.onProgress!({phase: 'ready', progress: 1, capturedMs: 1, durationMs: 1, transcribedMs: 1, windowIndex: 1, windowCount: 1});
        expect(f.source.status).toBe('ready'); await f.source.start(); expect(harness.start).toHaveBeenCalledOnce();
        expect(f.send.mock.calls.at(-1)![0]).toMatchObject({type: 'fluentReadCancelLocalVideoTranscription', reason: 'complete'});
        f.options.onStateChange();
        f.options.onError(new Error('audio unavailable')); expect(f.source.cues).toEqual([]); expect(f.source.error).toBe('audio unavailable');
        const callsBeforeDestroy = f.send.mock.calls.length;
        f.source.destroy();
        f.options.onSessionStart!(2);
        expect(f.send).toHaveBeenCalledTimes(callsBeforeDestroy);
        expect(await f.options.transcribe(chunk)).toEqual({skipped: true});
    });
    it('未创建会话不转写，推理失败保留错误，取消传输失败不掩盖清理', async () => {
        const f = fixture();
        const chunk = {pcm: new Float32Array([.1]), sessionId: 1, startMs: 0, durationMs: 1, audioDurationMs: 1, playbackRate: 1, sequence: 1};
        expect(await f.options.transcribe(chunk)).toEqual({skipped: true});
        f.options.onInvalidate!('cancel', 1); expect(f.send).not.toHaveBeenCalled();
        f.send.mockRejectedValueOnce(new Error('prewarm offline'));
        f.options.onSessionStart!(1);
        await Promise.resolve();
        f.send.mockResolvedValueOnce({success: false, error: 'worker failed'});
        await expect(f.options.transcribe(chunk)).rejects.toThrow('worker failed');
        f.send.mockResolvedValueOnce({success: false, error: ''});
        await expect(f.options.transcribe(chunk)).rejects.toThrow('本地识别失败');
        f.send.mockRejectedValueOnce(new Error('disconnected')); f.options.onInvalidate!('cancel', 1); await Promise.resolve();
    });
    it('尊重本机识别方式且不请求浏览器模型下载', async () => {
        const f = fixture(); f.ports.getProvider = () => 'native-qwen';
        await f.source.start(); expect(f.send).not.toHaveBeenCalled();
        f.send.mockResolvedValueOnce({success: true});
        f.options.onSessionStart!(1);
        f.send.mockResolvedValueOnce({success: true}); f.options.onInvalidate!('cancel', 1);
        expect(f.send.mock.calls[0][0]).toMatchObject({type: 'fluentReadPrepareLocalVideoModel', model: 'Qwen/Qwen3-ASR-1.7B', provider: 'native-qwen', keepWarm: true});
        expect(f.send.mock.calls[1][0]).toMatchObject({type: 'fluentReadCancelLocalVideoTranscription', model: 'Qwen/Qwen3-ASR-1.7B', provider: 'native-qwen', reason: 'cancel'});
        f.source.sync('one'); expect(f.source.status).toBe('running');
    });
    it('命中 B 站持久化缓存时直接恢复字幕并跳过模型检查与采集', async () => {
        const f = fixture();
        const cachedCues = [{startMs: 0, durationMs: 1200, spokenEndMs: 1200, text: 'Cached sentence.'}];
        f.ports.getCid = vi.fn(async () => 456);
        f.send.mockImplementationOnce(async message => {
            expect(message).toEqual({
                type: 'fluentReadGetVideoAiSubtitleCache',
                source: {mediaId: 'bilibili:one:456'},
                model: 'small',
                videoSourceLanguage: 'en',
                provider: 'browser',
            });
            return {success: true, hit: true, cues: cachedCues};
        });
        await f.source.start(true);
        expect(f.source.status).toBe('ready');
        expect(f.source.progress).toBe(1);
        expect(f.source.cues).toEqual(cachedCues);
        expect(harness.start).not.toHaveBeenCalled();
    });
    it('缓存未命中时在完整识别结束后写入 bilibili:part:cid，并在 native-qwen 下隔离 endpoint', async () => {
        const f = fixture();
        f.ports.getProvider = () => 'native-qwen';
        f.ports.getCid = vi.fn(async () => 789);
        f.send.mockImplementationOnce(async () => ({success: true, hit: false, cues: []}));
        await f.source.start();
        expect(f.source.status).toBe('running');
        expect(harness.start).toHaveBeenCalledOnce();
        const completed = [{startMs: 0, durationMs: 1000, text: 'Completed line.', availableAtMs: 0, spokenEndMs: 1000}];
        f.send.mockResolvedValueOnce({success: true, cached: true});
        await f.options.onTranscriptionComplete(completed, 1);
        expect(f.send.mock.calls.at(-1)![0]).toEqual({
            type: 'fluentReadSetVideoAiSubtitleCache',
            source: {mediaId: 'bilibili:one:789'},
            model: 'Qwen/Qwen3-ASR-1.7B',
            videoSourceLanguage: 'en',
            provider: 'native-qwen',
            nativeBaseUrl: 'http://127.0.0.1:8000',
            cues: completed,
        });
        // Stale sessionId must not overwrite cache
        const writes = f.send.mock.calls.length;
        await f.options.onTranscriptionComplete(completed, 999);
        expect(f.send).toHaveBeenCalledTimes(writes);
    });
    it('getCid 失败或返回无效 CID 时回退正常识别且不阻塞；取消隔离迟到缓存/CID 结果', async () => {
        const badCid = fixture();
        badCid.ports.getCid = vi.fn(async () => 0);
        await badCid.source.start();
        expect(badCid.source.status).toBe('running');
        expect(harness.start).toHaveBeenCalledOnce();

        const failCid = fixture();
        failCid.ports.getCid = vi.fn(async () => { throw new Error('bridge timeout'); });
        await failCid.source.start();
        expect(failCid.source.status).toBe('running');

        for (const action of ['stop', 'destroy'] as const) {
            const raceCid = fixture();
            let resolveCid!: (cid: number) => void;
            raceCid.ports.getCid = vi.fn(() => new Promise<number>(resolve => { resolveCid = resolve; }));
            const pending = raceCid.source.start();
            if (action === 'stop') raceCid.source.stop(); else raceCid.source.destroy();
            resolveCid(321);
            await pending;
            expect(harness.start).toHaveBeenCalledTimes(2);

            const raceCidErr = fixture();
            let rejectCid!: (error: Error) => void;
            raceCidErr.ports.getCid = vi.fn(() => new Promise<number>((_resolve, reject) => { rejectCid = reject; }));
            const pendingErr = raceCidErr.source.start();
            if (action === 'stop') raceCidErr.source.stop(); else raceCidErr.source.destroy();
            rejectCid(new Error('late cid error'));
            await pendingErr;
            expect(raceCidErr.source.error).toBe('');

            const raceCache = fixture();
            raceCache.ports.getCid = vi.fn(async () => 654);
            let resolveCache!: (value: unknown) => void;
            raceCache.send.mockImplementationOnce(() => new Promise(resolve => { resolveCache = resolve; }));
            const pendingCache = raceCache.source.start();
            await vi.waitFor(() => expect(resolveCache).toBeTypeOf('function'));
            if (action === 'stop') raceCache.source.stop(); else raceCache.source.destroy();
            resolveCache({success: true, hit: true, cues: [{startMs: 0, durationMs: 1000, text: 'Stale.'}]});
            await pendingCache;
            expect(raceCache.source.cues).toEqual([]);
        }
    });
    it('按分 P 复用已解析的 CID，并向 BilibiliAiSource 与 readAudio 共享同一解析器', async () => {
        const resolveCid = vi.fn(async (part: string) => part === 'BV1:1' ? 111 : part === 'BV1:2' ? 222 : 0);
        const resolver = createMemoizedBilibiliCidResolver(resolveCid);
        const signal = new AbortController().signal;
        expect(await resolver('BV1:1', signal)).toBe(111);
        expect(await resolver('BV1:1', signal)).toBe(111);
        expect(resolveCid).toHaveBeenCalledTimes(1);
        expect(await resolver('BV1:2', signal)).toBe(222);
        expect(resolveCid).toHaveBeenCalledTimes(2);
        expect(await resolver('BV1:bad', signal)).toBe(0);
        expect(await resolver('', signal)).toBe(0);

        const sharedResolve = vi.fn(async () => 333);
        const readAudio = vi.fn(async (_video: HTMLMediaElement, sig: AbortSignal, manifest: (part: string, s: AbortSignal) => Promise<number>) => {
            expect(await manifest('BV1:3', sig)).toBe(333);
            return new Float32Array();
        });
        const send = vi.fn(async () => ({success: true, hit: false, cues: []}));
        const source = createMemoizedBilibiliAiSource({
            send, getVideo: () => null, getModel: () => 'small', getLanguage: () => 'en',
            getProvider: () => 'native-qwen', getNativeBaseUrl: () => 'http://127.0.0.1:8000',
            changed: vi.fn(), resolveCid: sharedResolve, readAudio,
        });
        source.sync('BV1:3');
        await source.start();
        await harness.options!.getAudio!({} as HTMLMediaElement, signal);
        expect(sharedResolve).toHaveBeenCalledTimes(1);
        expect(readAudio).toHaveBeenCalledTimes(1);
    });
    it('复合 aiKey 与真实 B 站 part 分离时，getCid 与缓存读写均使用真实 part', async () => {
        const f = fixture();
        const getCid = vi.fn(async () => 456);
        f.ports.getCid = getCid;
        f.source.sync('media:BV1xx411c7mD:2:en:small:en:browser:http://127.0.0.1:8000', 'BV1xx411c7mD:2');
        // 相同 key 与 part 不重置；仅 part 变化也重置。
        f.source.sync('media:BV1xx411c7mD:2:en:small:en:browser:http://127.0.0.1:8000', 'BV1xx411c7mD:2');
        f.source.sync('media:BV1xx411c7mD:2:en:small:en:browser:http://127.0.0.1:8000', 'BV1xx411c7mD:3');
        f.send.mockResolvedValueOnce({success: true, hit: false, cues: []});
        await f.source.start();
        expect(getCid).toHaveBeenCalledWith('BV1xx411c7mD:3', expect.any(AbortSignal));
        expect(f.send.mock.calls[0][0]).toMatchObject({
            type: 'fluentReadGetVideoAiSubtitleCache',
            source: {mediaId: 'bilibili:BV1xx411c7mD:3:456'},
        });
        const completed = [{startMs: 0, durationMs: 1000, text: 'Cached with real part.', availableAtMs: 0, spokenEndMs: 1000}];
        f.send.mockResolvedValueOnce({success: true, cached: true});
        await f.options.onTranscriptionComplete(completed, 1);
        expect(f.send.mock.calls.at(-1)![0]).toMatchObject({
            type: 'fluentReadSetVideoAiSubtitleCache',
            source: {mediaId: 'bilibili:BV1xx411c7mD:3:456'},
        });
    });
});
