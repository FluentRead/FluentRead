/**
 * @file tests/videoDirectMediaSource.test.ts
 * 文件职责：验证 B 站 DNR Referer 规则封装与 Offscreen directMediaSource 多源流式协调器的全部正常与回退路径。
 * 主要内容：覆盖 bilibiliReferrer 的域名/协议/端口/凭据校验、串行规则队列、异常 finally 清理与 Safari 优雅透传；覆盖 directMediaSource 的 X/URL 匿名直连、401/403 content-script 回退、blob URL playback 回退、B 站 DASH DNR/Safari/403 回退、本地 Blob 内嵌软字幕零 ASR 跳过与音频窗流式传输，以及 BroadcastChannel/MessagePort 零拷贝端点绑定。
 * 模块边界：通过依赖注入模拟 fetch、streamingAudioDecoder 与 DNR API，不依赖真实网络、浏览器扩展进程或真实媒体编解码器。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    BILIBILI_AUDIO_REFERRER,
    BILIBILI_AUDIO_REFERRER_RULE_ID,
    BILIBILI_AUDIO_REQUEST_DOMAINS,
    canUseBilibiliAudioReferrer,
    isEligibleBilibiliAudioUrl,
    withBilibiliAudioReferrer,
} from '@/src/features/video-subtitle/background/bilibiliReferrer';
import {
    attachDirectMediaMessagePort,
    DIRECT_MEDIA_STREAM_CHANNEL_NAME,
    disposeDirectMediaStreamChannel,
    installDirectMediaStreamChannel,
    streamDirectMediaPipelined,
    streamDirectMediaSource,
    type DirectMediaDependencies,
} from '@/src/features/video-subtitle/offscreen/directMediaSource';
import type {EmbeddedSubtitleTrackResult, StreamingAudioDecodeResult, StreamingAudioSource} from '@/src/features/video-subtitle/offscreen/streamingAudioDecoder';

afterEach(() => {
    disposeDirectMediaStreamChannel();
    vi.unstubAllGlobals();
});

const streamedOk = (overrides: Partial<StreamingAudioDecodeResult> = {}): StreamingAudioDecodeResult => ({
    tier: 'webcodecs',
    sampleRate: 16_000,
    durationMs: 12_000,
    windowCount: 1,
    ...overrides,
});

describe('B 站 DASH 音轨临时 DNR Referer 规则', () => {
    it('仅允许 HTTPS、无凭据、无自定义端口的 bilivideo/hdslb 官方域名', () => {
        expect(isEligibleBilibiliAudioUrl('https://upos-sz-mirror.bilivideo.com/audio.m4s')).toBe(true);
        expect(isEligibleBilibiliAudioUrl('https://bilivideo.cn/audio.m4s')).toBe(true);
        expect(isEligibleBilibiliAudioUrl('https://cdn.hdslb.com:443/audio.m4s')).toBe(true);
        for (const bad of [
            'http://upos.bilivideo.com/audio.m4s',
            'https://bilivideo.com.evil.test/audio.m4s',
            'https://user:pass@upos.bilivideo.com/audio.m4s',
            'https://upos.bilivideo.com:8443/audio.m4s',
            'not-a-url',
        ]) {
            expect(isEligibleBilibiliAudioUrl(bad)).toBe(false);
        }
    });

    it('按串行队列安装并移除独立 RULE_ID，支持异常清理与无 DNR 环境透传', async () => {
        expect(canUseBilibiliAudioReferrer(undefined)).toBe(false);
        const events: string[] = [];
        const updateSessionRules = vi.fn(async (update: {removeRuleIds?: number[]; addRules?: unknown[]}) => {
            events.push(update.addRules ? 'add' : 'remove');
        });
        const api = {updateSessionRules};
        expect(canUseBilibiliAudioReferrer(api)).toBe(true);

        const url = 'https://audio.bilivideo.com/a+b(1).m4s?sign=abc';
        vi.stubGlobal('browser', {
            declarativeNetRequest: api,
            runtime: {getURL: () => 'chrome-extension://ext-id/'},
        });
        expect(canUseBilibiliAudioReferrer()).toBe(true);

        let releaseFirst!: () => void;
        const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
        const first = withBilibiliAudioReferrer(url, async () => {
            events.push('op1');
            await firstGate;
            throw new Error('boom1');
        }, api, 'my-ext');
        const second = withBilibiliAudioReferrer(url, async () => {
            events.push('op2');
            return 'ok2';
        });

        await vi.waitFor(() => expect(events).toEqual(['add', 'op1']));
        releaseFirst();
        await expect(first).rejects.toThrow('boom1');
        await expect(second).resolves.toBe('ok2');
        expect(events).toEqual(['add', 'op1', 'remove', 'add', 'op2', 'remove']);

        const addedRule = updateSessionRules.mock.calls[0]![0].addRules![0] as {
            id: number;
            action: {requestHeaders: Array<{header: string; value: string}>};
            condition: {initiatorDomains: string[]; requestDomains: string[]; requestMethods: string[]; resourceTypes: string[]; regexFilter: string};
        };
        expect(addedRule.id).toBe(BILIBILI_AUDIO_REFERRER_RULE_ID);
        expect(addedRule.id).toBe(2_001_461);
        expect(addedRule.action.requestHeaders).toEqual([{header: 'Referer', operation: 'set', value: BILIBILI_AUDIO_REFERRER}]);
        expect(addedRule.condition.initiatorDomains).toEqual(['my-ext']);
        expect(addedRule.condition.requestDomains).toEqual([...BILIBILI_AUDIO_REQUEST_DOMAINS]);
        expect(addedRule.condition.requestMethods).toEqual(['get']);
        expect(addedRule.condition.resourceTypes).toEqual(['xmlhttprequest', 'other']);
        expect(new RegExp(addedRule.condition.regexFilter).test(url)).toBe(true);

        // 非官方域名与无 DNR 支持时直接执行回调而不写入规则
        updateSessionRules.mockClear();
        await expect(withBilibiliAudioReferrer('https://evil.example/a.m4s', async () => 42, api, 'my-ext')).resolves.toBe(42);
        await expect(withBilibiliAudioReferrer(url, async () => 99, {} as typeof api, 'my-ext')).resolves.toBe(99);
        expect(updateSessionRules).not.toHaveBeenCalled();

        vi.stubGlobal('browser', undefined);
        expect(canUseBilibiliAudioReferrer()).toBe(false);
        await expect(withBilibiliAudioReferrer(url, async () => 'safari')).resolves.toBe('safari');
    });
});

describe('Offscreen directMediaSource 协调器', () => {
    it('Blob 来源优先探测内嵌软字幕并跳过 ASR，无字幕时透传 seekToMs 流式解码与回退原因', async () => {
        const file = new Blob([new Uint8Array([1, 2, 3])], {type: 'video/mp4'});
        const onWindow = vi.fn();
        const probeSubtitles = vi.fn<() => Promise<EmbeddedSubtitleTrackResult | null>>(async () => ({
            language: 'en',
            codec: 'tx3g',
            cues: [{startMs: 0, endMs: 1_000, text: 'Soft subtitle'}],
        }));
        const streamAudio = vi.fn(async () => streamedOk({tier: 'wav-pcm', durationMs: 5_000}));

        const subResult = await streamDirectMediaSource(
            {kind: 'blob', file, seekToMs: 2_000},
            {onWindow},
            {probeSubtitles, streamAudio},
        );
        expect(subResult).toEqual({
            status: 'subtitles',
            sourceKind: 'blob',
            language: 'en',
            codec: 'tx3g',
            cues: [{startMs: 0, endMs: 1_000, text: 'Soft subtitle'}],
        });
        expect(streamAudio).not.toHaveBeenCalled();

        probeSubtitles.mockResolvedValueOnce(null);
        const activeSignal = new AbortController().signal;
        const streamed = await streamDirectMediaSource(
            {kind: 'blob', file, seekToMs: 2_000, firstWindowMs: 6_000, windowMs: 25_000, overlapMs: 1_200, expectedDurationMs: 5_000},
            {onWindow, signal: activeSignal, userAgent: 'Chrome/130'},
            {probeSubtitles, streamAudio},
        );
        expect(streamed).toEqual({status: 'streamed', sourceKind: 'blob', tier: 'wav-pcm', windowCount: 1, durationMs: 5_000});
        expect(streamAudio).toHaveBeenCalledWith(
            {kind: 'blob', file},
            expect.objectContaining({seekToMs: 2_000, firstWindowMs: 6_000, windowMs: 25_000, overlapMs: 1_200, expectedDurationMs: 5_000, signal: activeSignal, userAgent: 'Chrome/130'}),
        );

        // 默认依赖路径（真实 streamingAudioDecoder）：空 Blob 无音轨直接回退 whole-file
        const defaultResult = await streamDirectMediaSource({kind: 'blob', file: new Blob([new Uint8Array(0)])}, {onWindow});
        expect(defaultResult).toMatchObject({status: 'fallback', sourceKind: 'blob'});

        // probeSubtitles: false 跳过探测，fallback-whole-file / fallback-playback 正确映射
        streamAudio.mockResolvedValueOnce(streamedOk({tier: 'fallback-whole-file', fallbackReason: 'unsupported-codec'}));
        expect(await streamDirectMediaSource({kind: 'blob', file, probeSubtitles: false}, {onWindow}, {probeSubtitles, streamAudio})).toEqual({
            status: 'fallback', sourceKind: 'blob', fallback: 'whole-file', reason: 'unsupported-codec',
        });

        streamAudio.mockResolvedValueOnce(streamedOk({tier: 'fallback-playback', errorMessage: 'drift'}));
        expect(await streamDirectMediaSource({kind: 'blob', file, probeSubtitles: false}, {onWindow}, {probeSubtitles, streamAudio})).toEqual({
            status: 'fallback', sourceKind: 'blob', fallback: 'playback', reason: 'drift',
        });

        streamAudio.mockResolvedValueOnce(streamedOk({tier: 'fallback-whole-file'}));
        expect(await streamDirectMediaSource({kind: 'blob', file, probeSubtitles: false}, {onWindow}, {probeSubtitles, streamAudio})).toEqual({
            status: 'fallback', sourceKind: 'blob', fallback: 'whole-file', reason: 'fallback-whole-file',
        });
    });

    it('URL / HLS 使用匿名 credentials: omit 直连，并在 401/403、blob URL、取消及全部失败时返回正确 fallback', async () => {
        const onWindow = vi.fn();
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1, 2]), {status: 200}));
        const probeSubtitles = vi.fn(async () => null);
        const streamAudio = vi.fn(async (source: StreamingAudioSource) => {
            if (source.kind === 'url' && source.customFetch) {
                await source.customFetch(source.url, {method: 'GET'});
            }
            return streamedOk();
        });

        expect(await streamDirectMediaSource({kind: 'url', url: 'blob:https://x.com/abc'}, {onWindow}, {fetch: fetchMock, probeSubtitles, streamAudio})).toEqual({
            status: 'fallback', sourceKind: 'url', fallback: 'playback', reason: 'ephemeral-or-unsupported-url',
        });
        expect(await streamDirectMediaSource({kind: 'url', url: 'not-a-url'}, {onWindow}, {fetch: fetchMock, probeSubtitles, streamAudio})).toEqual({
            status: 'fallback', sourceKind: 'url', fallback: 'playback', reason: 'ephemeral-or-unsupported-url',
        });

        const okUrl = await streamDirectMediaSource(
            {kind: 'url', url: 'https://video.twimg.com/a.mp4', headers: {'X-Test': '1'}},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        );
        expect(okUrl).toMatchObject({status: 'streamed', sourceKind: 'url', usedUrl: 'https://video.twimg.com/a.mp4'});
        expect(fetchMock.mock.calls[0]![1]?.credentials).toBe('omit');

        // 403 -> fallback: 'content-script'
        fetchMock.mockResolvedValueOnce(new Response('denied', {status: 403}));
        expect(await streamDirectMediaSource(
            {kind: 'hls', url: 'https://video.twimg.com/a.m3u8', candidateUrls: ['https://video.twimg.com/a.m3u8']},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'fallback', sourceKind: 'hls', fallback: 'content-script', reason: 'http-auth-required', httpStatus: 403,
        });

        // 第一候选返回软字幕直接短路
        probeSubtitles.mockResolvedValueOnce({cues: [{startMs: 100, endMs: 900, text: 'HLS sub'}]} as never);
        expect(await streamDirectMediaSource(
            {kind: 'hls', url: 'https://video.twimg.com/sub.m3u8'},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'subtitles', sourceKind: 'hls', cues: [{startMs: 100, endMs: 900, text: 'HLS sub'}],
        });

        // 全部失败且非 401/403 -> playback
        fetchMock.mockResolvedValueOnce(new Response('ok', {status: 200}));
        streamAudio.mockResolvedValueOnce(streamedOk({tier: 'fallback-playback', fallbackReason: 'av-drift'}));
        expect(await streamDirectMediaSource(
            {kind: 'hls', url: 'https://video.twimg.com/drift.m3u8'},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'fallback', sourceKind: 'hls', fallback: 'playback', reason: 'av-drift',
        });

        streamAudio.mockResolvedValueOnce(streamedOk({tier: 'fallback-whole-file'}));
        expect(await streamDirectMediaSource(
            {kind: 'hls', url: 'https://video.twimg.com/plain.m3u8'},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'fallback', sourceKind: 'hls', fallback: 'playback', reason: 'fallback-whole-file',
        });

        // 预取消
        const aborted = new AbortController();
        aborted.abort();
        expect(await streamDirectMediaSource(
            {kind: 'url', url: 'https://video.twimg.com/a.mp4'},
            {onWindow, signal: aborted.signal},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'fallback', sourceKind: 'url', fallback: 'playback', reason: 'aborted',
        });
    });

    it('B 站 DASH 支持 DNR 包装、Safari dnrAvailable=false、401/403 故障转移与 content-script-range 回退', async () => {
        const onWindow = vi.fn();
        const probeSubtitles = vi.fn<() => Promise<EmbeddedSubtitleTrackResult | null>>(async () => null);
        const withBilibiliReferrerMock = vi.fn(async <T>(_url: string, op: () => Promise<T>) => op());
        const withBilibiliReferrer = withBilibiliReferrerMock as unknown as NonNullable<DirectMediaDependencies['withBilibiliReferrer']>;
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok', {status: 200}));
        const streamAudio = vi.fn(async (source: StreamingAudioSource) => {
            if (source.kind === 'url' && source.customFetch) await source.customFetch(source.url, {method: 'GET'});
            return streamedOk({tier: 'webcodecs'});
        });

        expect(await streamDirectMediaSource(
            {kind: 'bilibili-dash', candidateUrls: ['https://evil.example/a.m4s', 'not-a-url']},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio, withBilibiliReferrer},
        )).toEqual({
            status: 'fallback', sourceKind: 'bilibili-dash', fallback: 'content-script-range', reason: 'no-valid-candidate-url',
        });

        const url1 = 'https://a.bilivideo.com/1.m4s';
        const url2 = 'https://b.hdslb.com/2.m4s';
        expect(await streamDirectMediaSource(
            {kind: 'bilibili-dash', candidateUrls: [url1], dnrAvailable: false},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio, withBilibiliReferrer},
        )).toEqual({
            status: 'fallback', sourceKind: 'bilibili-dash', fallback: 'content-script-range', reason: 'dnr-unavailable',
        });

        // 第一个候选 401，第二个成功
        fetchMock.mockResolvedValueOnce(new Response('', {status: 401})).mockResolvedValueOnce(new Response('', {status: 200}));
        expect(await streamDirectMediaSource(
            {kind: 'bilibili-dash', candidateUrls: [url1, url2]},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio, withBilibiliReferrer},
        )).toMatchObject({status: 'streamed', sourceKind: 'bilibili-dash', usedUrl: url2});
        expect(withBilibiliReferrerMock).toHaveBeenCalledTimes(2);

        // 无 withBilibiliReferrer 注入直接执行，且命中字幕短路
        probeSubtitles.mockResolvedValueOnce({language: 'zh', cues: [{startMs: 0, endMs: 500, text: 'hi'}]});
        expect(await streamDirectMediaSource(
            {kind: 'bilibili-dash', candidateUrls: [url1]},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'subtitles', sourceKind: 'bilibili-dash', language: 'zh', cues: [{startMs: 0, endMs: 500, text: 'hi'}],
        });

        // 全部返回 403 或失败
        fetchMock.mockResolvedValueOnce(new Response('', {status: 403}));
        expect(await streamDirectMediaSource(
            {kind: 'bilibili-dash', candidateUrls: [url1]},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'fallback', sourceKind: 'bilibili-dash', fallback: 'content-script-range', reason: 'http-auth-required', httpStatus: 403,
        });

        fetchMock.mockResolvedValueOnce(new Response('', {status: 200}));
        streamAudio.mockResolvedValueOnce(streamedOk({tier: 'fallback-whole-file'}));
        expect(await streamDirectMediaSource(
            {kind: 'bilibili-dash', candidateUrls: [url1]},
            {onWindow},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'fallback', sourceKind: 'bilibili-dash', fallback: 'content-script-range', reason: 'fallback-whole-file',
        });

        const aborted = new AbortController();
        aborted.abort();
        expect(await streamDirectMediaSource(
            {kind: 'bilibili-dash', candidateUrls: [url1]},
            {onWindow, signal: aborted.signal},
            {fetch: fetchMock, probeSubtitles, streamAudio},
        )).toEqual({
            status: 'fallback', sourceKind: 'bilibili-dash', fallback: 'content-script-range', reason: 'aborted',
        });
    });

    it('BroadcastChannel 与 MessagePort 零拷贝端点处理 ping、软字幕、音频窗、回退与异常', async () => {
        vi.stubGlobal('BroadcastChannel', undefined);
        expect(installDirectMediaStreamChannel()).toBe(false);
        disposeDirectMediaStreamChannel();

        const peers = new Map<string, Set<FakeChannel>>();
        class FakeChannel {
            onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
            constructor(readonly name: string) {
                if (!peers.has(name)) peers.set(name, new Set());
                peers.get(name)!.add(this);
            }
            postMessage(data: unknown) {
                queueMicrotask(() => {
                    for (const peer of peers.get(this.name) ?? []) {
                        if (peer !== this) peer.onmessage?.({data} as MessageEvent<unknown>);
                    }
                });
            }
            close() {
                peers.get(this.name)?.delete(this);
                this.onmessage = null;
            }
        }
        vi.stubGlobal('BroadcastChannel', FakeChannel);

        const probeSubtitles = vi.fn(async () => null);
        const streamAudio = vi.fn(async (_source: StreamingAudioSource, opts: {onWindow: (w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => void}) => {
            opts.onWindow({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1, 0.2]), sequence: 0});
            return streamedOk({durationMs: 1_000});
        });
        expect(installDirectMediaStreamChannel(DIRECT_MEDIA_STREAM_CHANNEL_NAME, {probeSubtitles, streamAudio})).toBe(true);
        // 再次安装会先释放旧实例
        expect(installDirectMediaStreamChannel(undefined, {probeSubtitles, streamAudio})).toBe(true);

        const client = new FakeChannel(DIRECT_MEDIA_STREAM_CHANNEL_NAME);
        const received: Array<Record<string, unknown>> = [];
        client.onmessage = (event) => received.push(event.data as Record<string, unknown>);
        client.postMessage(null);
        client.postMessage({kind: 'stream-blob-ping', requestId: 'p1'});
        client.postMessage({kind: 'stream-blob', requestId: 'bad', file: 'not-blob'});
        client.postMessage({kind: 'stream-blob', requestId: 'r1', file: new Blob([new Uint8Array([1])]), seekToMs: 500});
        await vi.waitFor(() => expect(received.some(m => m.requestId === 'r1' && m.kind === 'stream-blob-result')).toBe(true));
        expect(received).toContainEqual({kind: 'stream-blob-pong', requestId: 'p1'});
        expect(received.some(m => m.kind === 'stream-blob-window' && m.requestId === 'r1')).toBe(true);
        expect(received.find(m => m.requestId === 'r1' && m.kind === 'stream-blob-result')?.result).toEqual({handled: true, durationMs: 1_000});

        // MessagePort: 软字幕 / fallback / reject / string error
        const portSent: Array<Record<string, unknown>> = [];
        const fakePort = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => portSent.push(data as Record<string, unknown>),
            close: vi.fn(),
        };
        const detach = attachDirectMediaMessagePort(fakePort as unknown as MessagePort, {probeSubtitles, streamAudio});

        probeSubtitles.mockResolvedValueOnce({language: 'en', cues: [{startMs: 0, endMs: 1_000, text: 'embedded'}]} as never);
        fakePort.onmessage?.({data: {kind: 'stream-blob', requestId: 'sub1', file: new Blob([new Uint8Array([1])])}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(portSent.some(m => m.requestId === 'sub1')).toBe(true));
        expect(portSent.find(m => m.requestId === 'sub1')?.result).toEqual({handled: true, subtitles: [{startMs: 0, endMs: 1_000, text: 'embedded'}], language: 'en'});

        probeSubtitles.mockResolvedValueOnce({cues: [{startMs: 0, endMs: 1_000, text: 'nolang'}]} as never);
        fakePort.onmessage?.({data: {kind: 'stream-blob', requestId: 'sub2', file: new Blob([new Uint8Array([1])])}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(portSent.some(m => m.requestId === 'sub2')).toBe(true));
        expect(portSent.find(m => m.requestId === 'sub2')?.result).toEqual({handled: true, subtitles: [{startMs: 0, endMs: 1_000, text: 'nolang'}]});

        streamAudio.mockResolvedValueOnce(streamedOk({tier: 'fallback-whole-file', fallbackReason: 'unsupported-codec'}));
        fakePort.onmessage?.({data: {kind: 'stream-blob', requestId: 'fb1', file: new Blob([new Uint8Array([1])])}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(portSent.some(m => m.requestId === 'fb1')).toBe(true));
        expect(portSent.find(m => m.requestId === 'fb1')?.result).toEqual({handled: false, fallback: 'whole-file', fallbackReason: 'unsupported-codec'});

        streamAudio.mockRejectedValueOnce(new Error('stream crash'));
        fakePort.onmessage?.({data: {kind: 'stream-blob', requestId: 'err1', file: new Blob([new Uint8Array([1])])}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(portSent.some(m => m.requestId === 'err1')).toBe(true));
        expect(portSent.find(m => m.requestId === 'err1')?.result).toEqual({handled: false, fallback: 'whole-file', fallbackReason: 'stream crash'});

        streamAudio.mockRejectedValueOnce('raw fail');
        fakePort.onmessage?.({data: {kind: 'stream-blob', requestId: 'err2', file: new Blob([new Uint8Array([1])])}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(portSent.some(m => m.requestId === 'err2')).toBe(true));
        expect(portSent.find(m => m.requestId === 'err2')?.result).toEqual({handled: false, fallback: 'whole-file', fallbackReason: 'raw fail'});

        detach();
        expect(fakePort.close).toHaveBeenCalledOnce();
        client.close();
        disposeDirectMediaStreamChannel();
    });

    it('streamDirectMediaPipelined 支持 enableVad 链式 transform 与 finally 自动 dispose，端点支持 backpressure/ack、cancel 与 close 清理', async () => {
        const file = new Blob([new Uint8Array([1, 2, 3])]);
        const dispose = vi.fn(async () => undefined);
        const transform = vi.fn(async (window: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => ({
            items: [{...window, strippedSilenceMs: 250}],
            strippedMs: 250,
        }));
        const createVadTransform = vi.fn(() => ({
            transform,
            getStats: () => ({
                inputWindows: 1,
                outputWindows: 1,
                droppedSilenceWindows: 0,
                strippedSilenceMs: 250,
                fallbackActive: false,
            }),
            dispose,
        }));
        const probeSubtitles = vi.fn(async () => null);
        const streamAudio = vi.fn(async (_source: StreamingAudioSource, opts: {onWindow: (w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => void; signal?: AbortSignal}) => {
            await opts.onWindow({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1]), sequence: 0});
            await opts.onWindow({startMs: 1_000, endMs: 2_000, pcm: new Float32Array([0.2]), sequence: 1});
            return streamedOk({durationMs: 2_000, windowCount: 2});
        });

        // 1. enableVad + 数组与对象两种 caller transformWindow 链式调用（含缺失 strippedMs 的默认 0 分支）
        const consumed: number[] = [];
        const res = await streamDirectMediaPipelined(
            {kind: 'blob', file},
            {
                enableVad: true,
                transformWindow: async (w) => (w.sequence === 0 ? [w] : {items: [w]}),
                consume: (item) => { consumed.push(item.sequence); },
            },
            {probeSubtitles, streamAudio, createVadTransform},
        );
        expect(res.media.status).toBe('streamed');
        expect(consumed).toEqual([0, 1]);
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(res.pipeline.telemetry.vadStrippedMs).toBe(500);

        // 1b. vadTransform 未返回 strippedMs 时默认按 0 计算，且默认 createVadTransform 工厂可正常构造并 dispose
        const noStripTransform = vi.fn(async (w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => ({items: [w]}));
        await streamDirectMediaPipelined(
            {kind: 'blob', file},
            {
                enableVad: true,
                transformWindow: async (w) => [w],
                consume: () => undefined,
            },
            {
                probeSubtitles,
                streamAudio,
                createVadTransform: () => ({
                    transform: noStripTransform,
                    getStats: () => ({inputWindows: 0, outputWindows: 0, droppedSilenceWindows: 0, strippedSilenceMs: 0, fallbackActive: false}),
                    dispose: async () => undefined,
                }),
            },
        );
        await streamDirectMediaPipelined(
            {kind: 'blob', file: new Blob([new Uint8Array(0)])},
            {enableVad: true, consume: () => undefined},
            {probeSubtitles, streamAudio: async () => streamedOk({durationMs: 0, windowCount: 0})},
        );

        // 2. enableVad 仅使用 VAD transform（无 caller transform）
        const consumed2: number[] = [];
        await streamDirectMediaPipelined(
            {kind: 'blob', file},
            {
                enableVad: true,
                consume: (item) => { consumed2.push(item.sequence); },
            },
            {probeSubtitles, streamAudio, createVadTransform},
        );
        expect(consumed2).toEqual([0, 1]);
        expect(dispose).toHaveBeenCalledTimes(2);

        // 3. 端点 backpressure + stream-blob-ack + enableVad
        const sent: Array<Record<string, unknown>> = [];
        const port = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => sent.push(data as Record<string, unknown>),
            close: vi.fn(),
        };
        const detach = attachDirectMediaMessagePort(port as unknown as MessagePort, {
            probeSubtitles,
            streamAudio,
            createVadTransform,
        });
        port.onmessage?.({
            data: {kind: 'stream-blob', requestId: 'bp1', file, enableVad: true, backpressure: true},
        } as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-window' && m.requestId === 'bp1')).toBe(true));
        expect(sent.filter(m => m.kind === 'stream-blob-window' && m.requestId === 'bp1')).toHaveLength(1);
        // 发送孤立 ack 不应报错
        port.onmessage?.({data: {kind: 'stream-blob-ack', requestId: 'unknown'}} as MessageEvent<unknown>);
        // ack 第一窗后才放行第二窗
        port.onmessage?.({data: {kind: 'stream-blob-ack', requestId: 'bp1', sequence: 0}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.filter(m => m.kind === 'stream-blob-window' && m.requestId === 'bp1')).toHaveLength(2));
        port.onmessage?.({data: {kind: 'stream-blob-ack', requestId: 'bp1', sequence: 1}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'bp1')).toBe(true));

        // 4. stream-blob-cancel 立即中止并释放 pending ack，不发送 result（含未知 requestId 与 reject 收尾）
        port.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'unknown-cancel'}} as MessageEvent<unknown>);
        let cancelSignal: AbortSignal | undefined;
        streamAudio.mockImplementationOnce(async (_source, opts) => {
            cancelSignal = opts.signal;
            await opts.onWindow({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1]), sequence: 0});
            await new Promise<void>((resolve) => { opts.signal?.addEventListener('abort', () => resolve(), {once: true}); });
            return streamedOk({tier: 'fallback-whole-file', fallbackReason: 'aborted'});
        });
        port.onmessage?.({
            data: {kind: 'stream-blob', requestId: 'c1', file, backpressure: true},
        } as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-window' && m.requestId === 'c1')).toBe(true));
        port.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'c1'}} as MessageEvent<unknown>);
        expect(cancelSignal?.aborted).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'c1')).toBe(false);

        streamAudio.mockImplementationOnce(async (_source, opts) => {
            await opts.onWindow({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1]), sequence: 0});
            await new Promise<void>((resolve) => { opts.signal?.addEventListener('abort', () => resolve(), {once: true}); });
            throw new Error('aborted crash');
        });
        port.onmessage?.({
            data: {kind: 'stream-blob', requestId: 'c2', file, backpressure: true},
        } as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-window' && m.requestId === 'c2')).toBe(true));
        port.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'c2'}} as MessageEvent<unknown>);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'c2')).toBe(false);

        // 5. detach / close 清理活跃请求与等待中的 ack
        streamAudio.mockImplementationOnce(async (_source, opts) => {
            await opts.onWindow({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1]), sequence: 0});
            await new Promise<void>(() => undefined);
            return streamedOk();
        });
        port.onmessage?.({
            data: {kind: 'stream-blob', requestId: 'close1', file, backpressure: true},
        } as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-window' && m.requestId === 'close1')).toBe(true));
        detach();
        expect(port.close).toHaveBeenCalledOnce();

        // 6. postMessage 发送 window 时同步触发 cancel（覆盖 waitForAckOrAbort 的 signal.aborted 短路）
        const syncAbortPort = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                const msg = data as {kind?: string; requestId?: string};
                if (msg.kind === 'stream-blob-window' && msg.requestId === 'sync-abort') {
                    syncAbortPort.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'sync-abort'}} as MessageEvent<unknown>);
                }
            },
            close: vi.fn(),
        };
        const detachSync = attachDirectMediaMessagePort(syncAbortPort as unknown as MessagePort, {
            probeSubtitles,
            streamAudio,
        });
        syncAbortPort.onmessage?.({
            data: {kind: 'stream-blob', requestId: 'sync-abort', file, backpressure: true},
        } as MessageEvent<unknown>);
        await new Promise(resolve => setTimeout(resolve, 10));
        detachSync();
    });
});
