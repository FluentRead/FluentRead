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
    withBilibiliAudioReferrerLease,
} from '@/src/features/video-subtitle/background/bilibiliReferrer';
import {
    attachDirectMediaMessagePort,
    createDefaultDecodeAudioData,
    DIRECT_MEDIA_STREAM_CHANNEL_NAME,
    disposeDirectMediaStreamChannel,
    installDirectMediaStreamChannel,
    streamDirectMediaPipelined,
    streamDirectMediaSource,
    type DirectMediaDependencies,
} from '@/src/features/video-subtitle/offscreen/directMediaSource';
import {
    encodeFloat32ToPcm16,
    remapWindowTranscriptToCues,
    runStreamingAsrOrchestrator,
} from '@/src/features/video-subtitle/offscreen/streamingAsrOrchestrator';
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

    it('withBilibiliAudioReferrerLease 支持并发引用计数租约且不阻塞 withBilibiliAudioReferrer 分片请求', async () => {
        const calls: Array<{removeRuleIds?: number[]; addRules?: Array<{id: number}>}> = [];
        const updateSessionRules = vi.fn(async (update: {removeRuleIds?: number[]; addRules?: Array<{id: number}>}) => {
            calls.push(update);
        });
        const api = {updateSessionRules};
        const urlA = 'https://audio.bilivideo.com/stream-a.m4s';
        const urlB = 'https://audio.bilivideo.com/stream-b.m4s';
        vi.stubGlobal('browser', {
            declarativeNetRequest: api,
            runtime: {getURL: () => 'chrome-extension://ext-id/'},
        });

        let releaseA1!: () => void;
        let releaseA2!: () => void;
        let releaseB!: () => void;
        const gateA1 = new Promise<void>(r => { releaseA1 = r; });
        const gateA2 = new Promise<void>(r => { releaseA2 = r; });
        const gateB = new Promise<void>(r => { releaseB = r; });

        // 长时租约 A1 持有期间，同 URL 的 A2 复用同一规则 ID、异 URL 的 B 分配新 ID、且普通分片请求不被阻塞
        const leaseA1 = withBilibiliAudioReferrerLease(urlA, () => gateA1, api, 'ext-id');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        const ruleIdA = calls[0]!.addRules![0]!.id;
        expect(ruleIdA).toBeGreaterThan(BILIBILI_AUDIO_REFERRER_RULE_ID);

        const leaseA2 = withBilibiliAudioReferrerLease(urlA, () => gateA2, api, 'ext-id');
        const leaseB = withBilibiliAudioReferrerLease(urlB, () => gateB, api, 'ext-id');
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        const ruleIdB = calls[1]!.addRules![0]!.id;
        expect(ruleIdB).not.toBe(ruleIdA);

        const chunkResult = await withBilibiliAudioReferrer(urlA, async () => 'chunk-ok', api, 'ext-id');
        expect(chunkResult).toBe('chunk-ok');

        // 先释放 A1 不移除 A 的规则；释放 A2 后才移除并回收 ruleIdA
        releaseA1();
        await leaseA1;
        expect(calls.some(c => !c.addRules && c.removeRuleIds?.includes(ruleIdA))).toBe(false);

        releaseA2();
        await leaseA2;
        expect(calls.some(c => !c.addRules && c.removeRuleIds?.includes(ruleIdA))).toBe(true);

        // 释放 B 后回收 ruleIdB；再次申请会复用回收的 ID
        releaseB();
        await leaseB;
        expect(calls.some(c => !c.addRules && c.removeRuleIds?.includes(ruleIdB))).toBe(true);

        const reused = await withBilibiliAudioReferrerLease(urlA, async () => 'reused');
        expect(reused).toBe('reused');

        // 非官方域名与无 DNR 支持直接透传
        updateSessionRules.mockClear();
        await expect(withBilibiliAudioReferrerLease('https://evil.example/a.m4s', async () => 1, api, 'ext-id')).resolves.toBe(1);
        await expect(withBilibiliAudioReferrerLease(urlA, async () => 2, {} as typeof api, 'ext-id')).resolves.toBe(2);
        expect(updateSessionRules).not.toHaveBeenCalled();

        // DNR 规则安装失败时 leaseTail 不被毒化，后续租约仍可正常运行
        const flakyApi = {
            updateSessionRules: vi.fn()
                .mockRejectedValueOnce(new Error('dnr busy'))
                .mockResolvedValue(undefined),
        };
        await expect(withBilibiliAudioReferrerLease(urlA, async () => 'never', flakyApi, 'ext-id')).rejects.toThrow('dnr busy');
        await expect(withBilibiliAudioReferrerLease(urlA, async () => 'recovered', flakyApi, 'ext-id')).resolves.toBe('recovered');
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

    it('createDefaultDecodeAudioData 兼容 OfflineAudioContext / AudioContext / webkitAudioContext 与中止关闭，且 deps.decodeAudioData 正确透传', async () => {
        const fakeBuffer = {sampleRate: 16_000, length: 100, numberOfChannels: 1, getChannelData: () => new Float32Array(100)} as unknown as AudioBuffer;

        // 1. OfflineAudioContext / AudioContext 均缺失 -> undefined
        vi.stubGlobal('OfflineAudioContext', undefined);
        vi.stubGlobal('AudioContext', undefined);
        vi.stubGlobal('webkitAudioContext', undefined);
        expect(createDefaultDecodeAudioData()).toBeUndefined();

        // 2. OfflineAudioContext 路径：无 signal、未中止、预中止、运行中中止
        const offlineDecode = vi.fn(async () => fakeBuffer);
        vi.stubGlobal('OfflineAudioContext', class FakeOfflineAudioContext {
            constructor(public ch: number, public len: number, public sr: number) {}
            decodeAudioData = offlineDecode;
        });
        const offlineFn = createDefaultDecodeAudioData()!;
        await expect(offlineFn(new ArrayBuffer(8))).resolves.toBe(fakeBuffer);
        const okAc = new AbortController();
        await expect(offlineFn(new ArrayBuffer(8), okAc.signal)).resolves.toBe(fakeBuffer);
        const preAc = new AbortController();
        preAc.abort();
        await expect(offlineFn(new ArrayBuffer(8), preAc.signal)).rejects.toThrow(/aborted/i);
        offlineDecode.mockImplementationOnce(() => new Promise<AudioBuffer>(() => undefined));
        const midAc = new AbortController();
        const midPromise = offlineFn(new ArrayBuffer(8), midAc.signal);
        midAc.abort();
        await expect(midPromise).rejects.toThrow(/aborted/i);

        // 3. AudioContext 与 webkitAudioContext 回退：正常 close()、已关闭不重复 close()、close() reject 不掩盖结果、中止触发 close()
        vi.stubGlobal('OfflineAudioContext', undefined);
        const ctxClose = vi.fn(async () => undefined);
        const ctxDecode = vi.fn(async () => fakeBuffer);
        let ctxState = 'running';
        class FakeAudioContext {
            get state() { return ctxState; }
            decodeAudioData = ctxDecode;
            close = ctxClose;
        }
        vi.stubGlobal('AudioContext', FakeAudioContext);
        const acFn = createDefaultDecodeAudioData()!;
        await expect(acFn(new ArrayBuffer(8))).resolves.toBe(fakeBuffer);
        expect(ctxClose).toHaveBeenCalledTimes(1);

        ctxClose.mockRejectedValueOnce(new Error('close ignored'));
        await expect(acFn(new ArrayBuffer(8))).resolves.toBe(fakeBuffer);

        ctxState = 'closed';
        ctxClose.mockClear();
        await expect(acFn(new ArrayBuffer(8))).resolves.toBe(fakeBuffer);
        expect(ctxClose).not.toHaveBeenCalled();

        ctxState = 'running';
        await expect(acFn(new ArrayBuffer(8), preAc.signal)).rejects.toThrow(/aborted/i);

        ctxDecode.mockImplementationOnce(() => new Promise<AudioBuffer>(() => undefined));
        const acMid = new AbortController();
        const acMidPromise = acFn(new ArrayBuffer(8), acMid.signal);
        acMid.abort();
        await expect(acMidPromise).rejects.toThrow(/aborted/i);
        expect(ctxClose).toHaveBeenCalled();

        // webkitAudioContext 回退分支
        vi.stubGlobal('AudioContext', undefined);
        vi.stubGlobal('webkitAudioContext', FakeAudioContext);
        await expect(createDefaultDecodeAudioData()!(new ArrayBuffer(8))).resolves.toBe(fakeBuffer);

        // 4. deps.decodeAudioData 覆盖透传给 streamAudio
        const customDecode = vi.fn(async () => fakeBuffer);
        const seenDecodeFns: Array<unknown> = [];
        await streamDirectMediaSource(
            {kind: 'blob', file: new Blob([new Uint8Array([1])]), probeSubtitles: false},
            {onWindow: () => undefined},
            {
                decodeAudioData: customDecode,
                streamAudio: async (_src, opts) => {
                    seenDecodeFns.push(opts.decodeAudioData);
                    return streamedOk();
                },
            },
        );
        expect(seenDecodeFns).toEqual([customDecode]);
    });

    it('streamingAsrOrchestrator 完整覆盖 PCM16 量化、spliceMap 词级时间戳重映射与 stream-blob-asr 0 B PCM IPC 协议', async () => {
        // 1. encodeFloat32ToPcm16 覆盖 NaN/Infinity/越界钳制/正负零
        const pcm16 = encodeFloat32ToPcm16(new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, -2, -0.5, 0, 0.5, 2]));
        expect(Array.from(pcm16)).toEqual([0, 0, -32768, -16384, 0, 16384, 32767]);

        // 2. remapWindowTranscriptToCues 覆盖 skipped、空输出、spliceMap（含 words）、非 VAD（含负时间钳制与 fallbackText）
        const baseWindow = {startMs: 5_000, endMs: 11_000, pcm: new Float32Array(100), sequence: 2};
        expect(remapWindowTranscriptToCues(baseWindow, {text: 'ignored', skipped: true})).toEqual([]);
        expect(remapWindowTranscriptToCues(baseWindow, {text: '   ', segments: []})).toEqual([]);
        expect(remapWindowTranscriptToCues(baseWindow, {text: 'Hello fallback'})).toEqual([
            {startMs: 5_000, endMs: 11_000, text: 'Hello fallback'},
        ]);
        expect(remapWindowTranscriptToCues(baseWindow, {
            text: 'hi there',
            audioDurationMs: 2_000,
            segments: [{
                startMs: -10,
                endMs: 1_500,
                text: 'hi there',
                words: [{text: 'hi', startMs: -5, endMs: 400}, {text: 'there', startMs: 450, endMs: 1_400}],
            }],
        })).toEqual([{
            startMs: 5_000,
            endMs: 6_500,
            text: 'hi there',
            words: [{text: 'hi', startMs: 5_000, endMs: 5_400}, {text: 'there', startMs: 5_450, endMs: 6_400}],
        }]);
        expect(remapWindowTranscriptToCues(
            {
                ...baseWindow,
                spliceMap: {
                    pieces: [
                        {packedStartMs: 0, packedEndMs: 1_000, sourceStartMs: 5_000, sourceEndMs: 6_000},
                        {packedStartMs: 1_000, packedEndMs: 2_000, sourceStartMs: 9_000, sourceEndMs: 10_000},
                    ],
                    packedDurationMs: 2_000,
                    sourceStartMs: 5_000,
                    sourceEndMs: 10_000,
                },
            },
            {
                text: 'alpha beta',
                segments: [{
                    startMs: 100,
                    endMs: 1_800,
                    text: 'alpha beta',
                    words: [
                        {text: 'alpha', startMs: 100, endMs: 900},
                        {text: 'beta', startMs: 1_100, endMs: 1_800},
                    ],
                }],
            },
        )).toEqual([
            {startMs: 5_100, endMs: 5_900, text: 'alpha', words: [{text: 'alpha', startMs: 5_100, endMs: 5_900}]},
            {startMs: 9_100, endMs: 9_800, text: 'beta', words: [{text: 'beta', startMs: 9_100, endMs: 9_800}]},
        ]);
        // 无 words 的 spliceMap 回映分支
        expect(remapWindowTranscriptToCues(
            {
                ...baseWindow,
                spliceMap: {
                    pieces: [{packedStartMs: 0, packedEndMs: 2_000, sourceStartMs: 6_000, sourceEndMs: 8_000}],
                    packedDurationMs: 2_000,
                    sourceStartMs: 6_000,
                    sourceEndMs: 8_000,
                },
            },
            {text: 'plain', segments: [{startMs: 0, endMs: 1_000, text: 'plain'}]},
        )).toEqual([{startMs: 6_000, endMs: 7_000, text: 'plain'}]);

        // 3. runStreamingAsrOrchestrator 默认选项、subtitles（含/不含 language）与 fallback 分支及取消时不发送 cue delta
        const abortedSignal = new AbortController();
        const deltas: unknown[] = [];
        const subWithLang = await runStreamingAsrOrchestrator({
            streamId: 's1',
            signal: abortedSignal.signal,
            transcribeWindow: async () => ({text: 'x'}),
            onCueDelta: (d) => { deltas.push(d); },
            runPipelined: async () => ({
                media: {status: 'subtitles', language: 'en', cues: [{startMs: 0, endMs: 500, text: 'S'}]},
                pipeline: {telemetry: {inferredWindows: 0, vadStrippedMs: 0}},
            }),
        });
        expect(subWithLang).toEqual({handled: true, language: 'en', subtitles: [{startMs: 0, endMs: 500, text: 'S'}]});
        const subNoLang = await runStreamingAsrOrchestrator({
            streamId: 's2',
            signal: abortedSignal.signal,
            transcribeWindow: async () => ({text: 'x'}),
            onCueDelta: (d) => { deltas.push(d); },
            runPipelined: async ({consume, signal}) => {
                await consume(baseWindow, {signal});
                return {
                    media: {status: 'subtitles', cues: [{startMs: 0, endMs: 500, text: 'S2'}]},
                    pipeline: {telemetry: {inferredWindows: 0, vadStrippedMs: 0}},
                };
            },
        });
        expect(subNoLang).toEqual({handled: true, subtitles: [{startMs: 0, endMs: 500, text: 'S2'}]});
        expect(deltas).toHaveLength(1);
        deltas.length = 0;
        const withUsedUrl = await runStreamingAsrOrchestrator({
            streamId: 's-url',
            signal: abortedSignal.signal,
            transcribeWindow: async () => ({text: 'x'}),
            onCueDelta: () => undefined,
            runPipelined: async () => ({
                media: {status: 'streamed', tier: 'webcodecs', windowCount: 1, durationMs: 1_000, usedUrl: 'https://cdn.example/a.m4s'},
                pipeline: {telemetry: {inferredWindows: 1, vadStrippedMs: 0}},
            }),
        });
        expect(withUsedUrl).toEqual({
            handled: true, durationMs: 1_000, windowCount: 1, inferredWindows: 1, vadStrippedMs: 0, tier: 'webcodecs', usedUrl: 'https://cdn.example/a.m4s',
        });
        const fbOutcome = await runStreamingAsrOrchestrator({
            streamId: 's3',
            signal: abortedSignal.signal,
            transcribeWindow: async () => ({text: 'x'}),
            onCueDelta: (d) => { deltas.push(d); },
            runPipelined: async () => ({
                media: {status: 'fallback', reason: 'unsupported-codec'},
                pipeline: {telemetry: {inferredWindows: 0, vadStrippedMs: 0}},
            }),
        });
        expect(fbOutcome).toEqual({handled: false, fallback: 'whole-file', fallbackReason: 'unsupported-codec'});
        await runStreamingAsrOrchestrator({
            streamId: 's4',
            signal: abortedSignal.signal,
            transcribeWindow: async () => {
                abortedSignal.abort();
                return {text: 'late'};
            },
            onCueDelta: (d) => { deltas.push(d); },
            runPipelined: async ({consume, signal}) => {
                await consume(baseWindow, {signal});
                return {
                    media: {status: 'streamed', tier: 'webcodecs', windowCount: 1, durationMs: 6_000},
                    pipeline: {telemetry: {inferredWindows: 0, vadStrippedMs: 0}},
                };
            },
        });
        expect(deltas).toEqual([]);

        // 4. 端点无 transcribeWindow 时：pong 不含 supportsStreamBlobAsr，stream-blob-asr 返回 asr-orchestrator-unavailable
        const file = new Blob([new Uint8Array([1, 2, 3])]);
        const sentNoAsr: Array<Record<string, unknown>> = [];
        const portNoAsr = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => sentNoAsr.push(data as Record<string, unknown>),
            close: vi.fn(),
        };
        const detachNoAsr = attachDirectMediaMessagePort(portNoAsr as unknown as MessagePort, {});
        portNoAsr.onmessage?.({data: {kind: 'stream-blob-ping', requestId: 'p0'}} as MessageEvent<unknown>);
        expect(sentNoAsr[0]).toEqual({kind: 'stream-blob-pong', requestId: 'p0'});
        portNoAsr.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'bad-file', file: 'nope'}} as MessageEvent<unknown>);
        expect(sentNoAsr).toHaveLength(1);
        portNoAsr.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'no-asr', file}} as MessageEvent<unknown>);
        expect(sentNoAsr[1]).toEqual({
            kind: 'stream-blob-result',
            requestId: 'no-asr',
            result: {handled: false, fallback: 'whole-file', fallbackReason: 'asr-orchestrator-unavailable'},
        });
        detachNoAsr();

        // 5. 端点有 transcribeWindow 时：pong 广播 supportsStreamBlobAsr: true，完整 stream-blob-asr 仅发送 JSON cue delta（0 B PCM IPC）
        const sent: Array<Record<string, unknown>> = [];
        const port = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => sent.push(data as Record<string, unknown>),
            close: vi.fn(),
        };
        const probeSubtitles = vi.fn(async () => null);
        const streamAudio = vi.fn(async (_source: StreamingAudioSource, opts: {onWindow: (w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => Promise<void> | void}) => {
            await opts.onWindow({startMs: 1_000, endMs: 5_000, pcm: new Float32Array([0.1, 0.2]), sequence: 0});
            return streamedOk({tier: 'webcodecs', durationMs: 5_000, windowCount: 1});
        });
        const transcribeWindow = vi.fn<import('@/src/features/video-subtitle/offscreen/streamingAsrOrchestrator').StreamingAsrTranscribeWindow>(async () => ({
            text: 'hello world',
            segments: [{
                startMs: 0,
                endMs: 1_000,
                text: 'hello world',
                words: [{text: 'hello', startMs: 0, endMs: 400}, {text: 'world', startMs: 500, endMs: 1_000}],
            }],
            model: 'sensevoice-small',
            backend: 'wasm' as const,
            detectedLanguage: 'en',
            languageConfidence: 0.99,
            inferenceMs: 120,
            decodeMs: 5,
            audioDurationMs: 4_000,
        }));
        const createVadTransform = vi.fn(() => ({
            transform: async (w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => ({
                items: [{
                    ...w,
                    strippedSilenceMs: 2_000,
                    spliceMap: {
                        pieces: [{packedStartMs: 0, packedEndMs: 2_000, sourceStartMs: 1_000, sourceEndMs: 3_000}],
                        packedDurationMs: 2_000,
                        sourceStartMs: 1_000,
                        sourceEndMs: 5_000,
                    },
                }],
                strippedMs: 2_000,
            }),
            getStats: () => ({inputWindows: 1, outputWindows: 1, droppedSilenceWindows: 0, strippedSilenceMs: 2_000, fallbackActive: false}),
            dispose: async () => undefined,
        }));
        const detach = attachDirectMediaMessagePort(port as unknown as MessagePort, {
            probeSubtitles,
            streamAudio,
            transcribeWindow,
            createVadTransform,
        });

        port.onmessage?.({data: {kind: 'stream-blob-ping', requestId: 'p-asr'}} as MessageEvent<unknown>);
        expect(sent[0]).toEqual({kind: 'stream-blob-pong', requestId: 'p-asr', supportsStreamBlobAsr: true});

        port.onmessage?.({
            data: {
                kind: 'stream-blob-asr',
                requestId: 'asr-1',
                streamId: '  custom-stream  ',
                file,
                model: 'sensevoice-small',
                sourceLanguage: 'en',
                seekToMs: 1_000,
                enableVad: true,
                firstWindowMs: 4_000,
                windowMs: 25_000,
                overlapMs: 2_000,
                expectedDurationMs: 5_000,
                probeSubtitles: false,
            },
        } as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-1')).toBe(true));
        expect(transcribeWindow).toHaveBeenCalledWith(
            expect.anything(),
            {streamId: 'custom-stream', model: 'sensevoice-small', sourceLanguage: 'en'},
            expect.any(AbortSignal),
        );
        expect(sent.some(m => m.kind === 'stream-blob-window')).toBe(false);
        const deltaMsg = sent.find(m => m.kind === 'stream-blob-cue-delta' && m.requestId === 'asr-1')!;
        expect(JSON.stringify(deltaMsg)).not.toContain('pcm');
        expect(deltaMsg.delta).toMatchObject({
            sequence: 0,
            windowStartMs: 1_000,
            windowEndMs: 5_000,
            strippedSilenceMs: 2_000,
            detectedLanguage: 'en',
            languageConfidence: 0.99,
            model: 'sensevoice-small',
            backend: 'wasm',
            inferenceMs: 120,
            decodeMs: 5,
            audioDurationMs: 4_000,
            cues: [{
                startMs: 1_000,
                endMs: 2_000,
                text: 'hello world',
                words: [{text: 'hello', startMs: 1_000, endMs: 1_400}, {text: 'world', startMs: 1_500, endMs: 2_000}],
            }],
        });
        expect(sent.find(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-1')?.result).toEqual({
            handled: true,
            durationMs: 5_000,
            windowCount: 1,
            inferredWindows: 1,
            vadStrippedMs: 2_000,
            tier: 'webcodecs',
        });

        // 覆盖 Error 与非 Error 拒绝、以及取消时不发送 result（含默认 streamId = requestId 与 enableVad: false）
        transcribeWindow.mockRejectedValueOnce(new Error('asr crashed'));
        port.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'asr-err1', file, enableVad: false}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-err1')).toBe(true));
        expect(sent.find(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-err1')?.result).toEqual({
            handled: false,
            fallback: 'whole-file',
            fallbackReason: 'asr crashed',
        });

        transcribeWindow.mockRejectedValueOnce('raw asr boom');
        port.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'asr-err2', file, enableVad: false}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-err2')).toBe(true));
        expect(sent.find(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-err2')?.result).toEqual({
            handled: false,
            fallback: 'whole-file',
            fallbackReason: 'raw asr boom',
        });

        transcribeWindow.mockImplementationOnce(async (_w, _r, signal) => {
            await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), {once: true}); });
            return {text: 'cancelled'};
        });
        port.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'asr-cancel1', file, enableVad: false}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(transcribeWindow).toHaveBeenCalledTimes(4));
        port.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'asr-cancel1'}} as MessageEvent<unknown>);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-cancel1')).toBe(false);

        transcribeWindow.mockImplementationOnce(async (_w, _r, signal) => {
            await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), {once: true}); });
            throw new Error('aborted err');
        });
        port.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'asr-cancel2', file, enableVad: false}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(transcribeWindow).toHaveBeenCalledTimes(5));
        port.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'asr-cancel2'}} as MessageEvent<unknown>);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-cancel2')).toBe(false);

        // Cover onRejected when controller.signal.aborted === true (e.g. vadTransform.dispose throws during cancel)
        createVadTransform.mockImplementationOnce(() => ({
            transform: async (w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => ({
                items: [{
                    ...w,
                    strippedSilenceMs: 0,
                    spliceMap: {
                        pieces: [{packedStartMs: 0, packedEndMs: 1_000, sourceStartMs: w.startMs, sourceEndMs: w.endMs}],
                        packedDurationMs: 1_000,
                        sourceStartMs: w.startMs,
                        sourceEndMs: w.endMs,
                    },
                }],
                strippedMs: 0,
            }),
            getStats: () => ({inputWindows: 0, outputWindows: 0, droppedSilenceWindows: 0, strippedSilenceMs: 0, fallbackActive: false}),
            dispose: async () => { throw new Error('dispose after abort'); },
        }));
        transcribeWindow.mockImplementationOnce(async (_w, _r, signal) => {
            await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), {once: true}); });
            return {text: 'cancel-dispose'};
        });
        port.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'asr-cancel-dispose', file}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(transcribeWindow).toHaveBeenCalledTimes(6));
        port.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'asr-cancel-dispose'}} as MessageEvent<unknown>);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sent.some(m => m.kind === 'stream-blob-result' && m.requestId === 'asr-cancel-dispose')).toBe(false);

        detach();
    });

    it('端点保护关闭后 InvalidStateError 的 postMessage 并在重复 requestId 到达时中止旧请求', async () => {
        const file = new Blob([new Uint8Array([1, 2, 3])]);
        const sent: Array<Record<string, unknown>> = [];
        const probeSubtitles = vi.fn(async () => null);
        let postError: unknown = null;
        const port = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => {
                if (postError) throw postError;
                sent.push(data as Record<string, unknown>);
            },
            close: vi.fn(),
        };
        const signals: AbortSignal[] = [];
        const streamAudio = vi.fn(async (_source: StreamingAudioSource, opts: {signal?: AbortSignal; onWindow: (w: {startMs: number; endMs: number; pcm: Float32Array; sequence: number}) => Promise<void> | void}) => {
            const seq = signals.length;
            if (opts.signal) signals.push(opts.signal);
            if (seq === 0) {
                await opts.onWindow({startMs: 0, endMs: 1_000, pcm: new Float32Array([0.1]), sequence: 0});
                await new Promise<void>((resolve) => { opts.signal?.addEventListener('abort', () => resolve(), {once: true}); });
                throw new Error('superseded-blob');
            }
            if (seq === 1) {
                await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
                return streamedOk({durationMs: 2_000});
            }
            if (seq === 2) {
                await new Promise<void>((resolve) => { opts.signal?.addEventListener('abort', () => resolve(), {once: true}); });
                return streamedOk({durationMs: 1_000});
            }
            return streamedOk({durationMs: 3_000});
        });
        const transcribeWindow = vi.fn(async () => ({text: 'ok'}));
        const detach = attachDirectMediaMessagePort(port as unknown as MessagePort, {
            probeSubtitles,
            streamAudio,
            transcribeWindow,
        });

        // 1. 重复 stream-blob requestId：先中止旧请求并释放其 pending ack，再让新请求正常完成
        port.onmessage?.({data: {kind: 'stream-blob', requestId: 'dup-blob', file, backpressure: true}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(sent.some(m => m.kind === 'stream-blob-window' && m.requestId === 'dup-blob')).toBe(true));
        port.onmessage?.({data: {kind: 'stream-blob', requestId: 'dup-blob', file}} as MessageEvent<unknown>);
        expect(signals[0]?.aborted).toBe(true);
        await vi.waitFor(() => expect(sent.filter(m => m.kind === 'stream-blob-result' && m.requestId === 'dup-blob')).toHaveLength(1));
        expect(sent.find(m => m.kind === 'stream-blob-result' && m.requestId === 'dup-blob')?.result).toEqual({handled: true, durationMs: 2_000});

        // 2. 重复 stream-blob-asr requestId：先中止旧请求，新请求正常完成
        port.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'dup-asr', file}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(signals).toHaveLength(3));
        port.onmessage?.({data: {kind: 'stream-blob-asr', requestId: 'dup-asr', file}} as MessageEvent<unknown>);
        expect(signals[2]?.aborted).toBe(true);
        await vi.waitFor(() => expect(sent.filter(m => m.kind === 'stream-blob-result' && m.requestId === 'dup-asr')).toHaveLength(1));
        expect(sent.find(m => m.kind === 'stream-blob-result' && m.requestId === 'dup-asr')?.result).toMatchObject({handled: true, durationMs: 3_000});

        // 3. InvalidStateError 被安全吞掉；非 InvalidStateError 正常抛出
        postError = new DOMException('Port closed', 'InvalidStateError');
        expect(() => port.onmessage?.({data: {kind: 'stream-blob-ping', requestId: 'closed-ping'}} as MessageEvent<unknown>)).not.toThrow();
        postError = new Error('unexpected serialization error');
        expect(() => port.onmessage?.({data: {kind: 'stream-blob-ping', requestId: 'boom-ping'}} as MessageEvent<unknown>)).toThrow('unexpected serialization error');
        postError = null;

        // 4. detach() 之后迟到的异步完成不会调用 postMessage
        const savedOnMessage = port.onmessage!;
        let resolveLate!: (value: StreamingAudioDecodeResult) => void;
        streamAudio.mockImplementationOnce(() => new Promise<StreamingAudioDecodeResult>((resolve) => { resolveLate = resolve; }));
        port.onmessage?.({data: {kind: 'stream-blob', requestId: 'late-after-close', file}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(typeof resolveLate).toBe('function'));
        const sentBeforeClose = sent.length;
        detach();
        savedOnMessage({data: {kind: 'stream-blob-ping', requestId: 'ping-after-close'}} as MessageEvent<unknown>);
        resolveLate(streamedOk({durationMs: 1_000}));
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sent).toHaveLength(sentBeforeClose);

        // 5. stream-blob 在已取消且 dispose 抛错时走 onRejected 的 aborted 分支，不发送错误 result
        const sentCancelDispose: Array<Record<string, unknown>> = [];
        const cancelPort = {
            onmessage: null as ((event: MessageEvent<unknown>) => void) | null,
            postMessage: (data: unknown) => sentCancelDispose.push(data as Record<string, unknown>),
            close: vi.fn(),
        };
        let abortStream!: () => void;
        const detachCancel = attachDirectMediaMessagePort(cancelPort as unknown as MessagePort, {
            probeSubtitles,
            streamAudio: async (_src, opts) => {
                await new Promise<void>((resolve) => {
                    abortStream = resolve;
                    opts.signal?.addEventListener('abort', () => resolve(), {once: true});
                });
                return streamedOk();
            },
            createVadTransform: () => ({
                transform: async (w) => ({items: [{...w, strippedSilenceMs: 0, spliceMap: {pieces: [], packedDurationMs: 0, sourceStartMs: 0, sourceEndMs: 0}}], strippedMs: 0}),
                getStats: () => ({inputWindows: 0, outputWindows: 0, droppedSilenceWindows: 0, strippedSilenceMs: 0, fallbackActive: false}),
                dispose: async () => { throw new Error('dispose boom on cancel'); },
            }),
        });
        cancelPort.onmessage?.({data: {kind: 'stream-blob', requestId: 'cancel-dispose-blob', file, enableVad: true}} as MessageEvent<unknown>);
        await vi.waitFor(() => expect(typeof abortStream).toBe('function'));
        cancelPort.onmessage?.({data: {kind: 'stream-blob-cancel', requestId: 'cancel-dispose-blob'}} as MessageEvent<unknown>);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(sentCancelDispose.some(m => m.kind === 'stream-blob-result')).toBe(false);
        detachCancel();

        // 6. streamDirectMediaPipelined 透传 userAgent、onTelemetry、onController
        const resOpts = await streamDirectMediaPipelined(
            {kind: 'blob', file},
            {userAgent: 'TestUA/1', onTelemetry: () => undefined, onController: () => undefined, consume: () => undefined},
            {probeSubtitles, streamAudio: async () => streamedOk({durationMs: 100})},
        );
        expect(resOpts.media.status).toBe('streamed');
    });
});
