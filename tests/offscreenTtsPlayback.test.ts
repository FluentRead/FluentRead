import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {SpeechProgress} from '@/src/core/tts/speechProgress';
import {
    createSelectionTtsPlayer,
    parseSelectionTtsPlaybackRequest,
    type SelectionAudioPort,
    type SelectionTtsPlaybackRequest,
} from '@/src/app/offscreen/ttsPlayback';

class FakeAudio implements SelectionAudioPort {
    currentTime: number | undefined = 0;
    duration: number | undefined = 4;
    preload = '';
    src = '';
    onended: ((event: Event) => void) | null = null;
    onerror: ((event: Event | string) => void) | null = null;
    playbackRate = 1;
    pause = vi.fn();
    load = vi.fn();
    play = vi.fn(async (): Promise<void> => undefined);
    removeAttribute = vi.fn((name: string) => {
        if (name === 'src') this.src = '';
    });
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return {promise, reject, resolve};
}

function route(clientRequestId: string, tabId = 1) {
    return {tabId, clientRequestId};
}

const players: ReturnType<typeof createSelectionTtsPlayer>[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    for (const player of players.splice(0)) player.dispose();
    vi.useRealTimers();
});

function fixture(progressEnabled = true) {
    const audios: FakeAudio[] = [];
    const notifications: Array<{request: SelectionTtsPlaybackRequest; state: string; error?: unknown}> = [];
    const progressNotifications: Array<{request: SelectionTtsPlaybackRequest; progress: SpeechProgress}> = [];
    const notifyProgress = vi.fn((request: SelectionTtsPlaybackRequest, progress: SpeechProgress) => {
        progressNotifications.push({request, progress});
    });
    const decodeBase64 = vi.fn(() => new Uint8Array([1, 2, 3]));
    const createObjectUrl = vi.fn(() => `blob:${audios.length}`);
    const revokeObjectUrl = vi.fn();
    const defaultCreateAudio = () => {
            const audio = new FakeAudio();
            audios.push(audio);
            return audio;
    };
    let createAudio = defaultCreateAudio;
    const player = createSelectionTtsPlayer({
        createAudio: () => createAudio(),
        decodeBase64,
        createObjectUrl,
        revokeObjectUrl,
        notify: (request, state, error) => notifications.push({request, state, error}),
        ...(progressEnabled ? {notifyProgress} : {}),
    });
    players.push(player);
    return {
        audios,
        createObjectUrl,
        decodeBase64,
        notifications,
        notifyProgress,
        progressNotifications,
        player,
        revokeObjectUrl,
        setCreateAudio: (next: (() => FakeAudio) | undefined) => { createAudio = next ?? defaultCreateAudio; },
    };
}

describe('Offscreen 划词 TTS 播放状态机', () => {
    it('严格校验请求对象、音频来源和自描述路由', () => {
        expect(parseSelectionTtsPlaybackRequest({sourceUrl: ' https://audio ', tabId: 0, clientRequestId: 'request-1'}))
            .toEqual({sourceUrl: ' https://audio ', audioBase64: undefined, contentType: undefined, tabId: 0, clientRequestId: 'request-1'});
        expect(parseSelectionTtsPlaybackRequest({audioBase64: 'YQ==', contentType: 'audio/mp3', tabId: 2, clientRequestId: 'request-3'}))
            .toMatchObject({audioBase64: 'YQ==', contentType: 'audio/mp3', tabId: 2, clientRequestId: 'request-3'});
        expect(() => parseSelectionTtsPlaybackRequest(null)).toThrow('必须是对象');
        expect(() => parseSelectionTtsPlaybackRequest([])).toThrow('必须是对象');
        expect(() => parseSelectionTtsPlaybackRequest({...route('request-2')})).toThrow('必须且只能提供一种');
        expect(() => parseSelectionTtsPlaybackRequest({sourceUrl: 'x', audioBase64: 'y', ...route('request-2')}))
            .toThrow('必须且只能提供一种');
        expect(() => parseSelectionTtsPlaybackRequest({sourceUrl: ' ', ...route('request-2')})).toThrow('sourceUrl');
        expect(() => parseSelectionTtsPlaybackRequest({audioBase64: 'x', contentType: 1, ...route('request-2')}))
            .toThrow('contentType');
        for (const tabId of ['0', -1, Number.MAX_SAFE_INTEGER + 1]) {
            expect(() => parseSelectionTtsPlaybackRequest({sourceUrl: 'x', tabId, clientRequestId: 'request-2'})).toThrow('tabId');
        }
        expect(() => parseSelectionTtsPlaybackRequest({sourceUrl: 'x', tabId: 0, clientRequestId: 1.5})).toThrow('clientRequestId');
    });

    it('播放 URL 音频并在 ended 后完整释放且只通知一次', async () => {
        const state = fixture();
        await state.player.play({sourceUrl: 'https://audio.test/a.mp3', ...route('request-7', 0)});
        const audio = state.audios[0];
        expect(audio.preload).toBe('auto');
        expect(audio.src).toBe('https://audio.test/a.mp3');
        expect(audio.play).toHaveBeenCalledOnce();

        audio.onended?.(new Event('ended'));
        expect(audio.pause).toHaveBeenCalledOnce();
        expect(audio.removeAttribute).toHaveBeenCalledWith('src');
        expect(audio.load).toHaveBeenCalledOnce();
        expect(state.notifications.map(({state: value}) => value)).toEqual(['ended']);
        expect(state.player.stop(route('request-7', 0))).toBe(false);
        expect(state.revokeObjectUrl).not.toHaveBeenCalled();
    });

    it('Base64 使用默认或显式 MIME 创建 Blob URL，并按跨 worker 路由停止', async () => {
        const state = fixture();
        await state.player.play({audioBase64: 'YQ==', ...route('request-11')});
        expect(state.decodeBase64).toHaveBeenCalledWith('YQ==');
        expect(state.createObjectUrl).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), 'audio/mpeg');
        expect(state.player.stop(route('request-10'))).toBe(false);
        expect(state.player.stop(route('request-11', 2))).toBe(false);
        expect(state.player.stop(route('request-11'))).toBe(true);
        expect(state.revokeObjectUrl).toHaveBeenCalledWith('blob:1');
        expect(state.notifications.map(({state: value}) => value)).toEqual(['stopped']);

        await state.player.play({audioBase64: 'Yg==', contentType: 'audio/ogg', ...route('request-12')});
        expect(state.createObjectUrl).toHaveBeenLastCalledWith(new Uint8Array([1, 2, 3]), 'audio/ogg');
        state.player.dispose();
        expect(state.notifications.map(({state: value}) => value)).toEqual(['stopped']);
    });

    it('新资源准备失败不停止当前播放，并回收已创建但未采用的 URL', async () => {
        const state = fixture();
        await state.player.play({sourceUrl: 'https://audio.test/current', ...route('request-1')});
        state.decodeBase64.mockImplementationOnce(() => { throw new Error('bad base64'); });
        await expect(state.player.play({audioBase64: 'bad', ...route('request-2')})).rejects.toThrow('bad base64');
        expect(state.audios[0].pause).not.toHaveBeenCalled();

        state.createObjectUrl.mockImplementationOnce(() => 'blob:orphan');
        const next = state.audios.length;
        state.setCreateAudio(() => {
            const audio = new FakeAudio();
            state.audios.push(audio);
            Object.defineProperty(audio, 'src', {set() { throw new Error('src rejected'); }});
            return audio;
        });
        await expect(state.player.play({audioBase64: 'YQ==', ...route('request-3')})).rejects.toThrow('src rejected');
        expect(state.audios).toHaveLength(next + 1);
        expect(state.revokeObjectUrl).toHaveBeenCalledWith('blob:orphan');
        expect(state.audios[0].pause).not.toHaveBeenCalled();
    });

    it('新请求替换旧请求，旧回调和迟到 reject 不会污染新状态或泄漏 URL', async () => {
        const state = fixture();
        const oldPlay = deferred<void>();
        state.setCreateAudio(() => {
            const audio = new FakeAudio();
            audio.play.mockReturnValue(oldPlay.promise);
            state.audios.push(audio);
            return audio;
        });
        const pending = state.player.play({audioBase64: 'pending', ...route('old-request')});
        await Promise.resolve();
        const staleEnded = state.audios[0].onended;
        state.setCreateAudio(undefined);
        await state.player.play({sourceUrl: 'https://audio.test/new', ...route('new-request')});
        expect(state.player.stop(route('old-request'))).toBe(false);
        staleEnded?.(new Event('ended'));
        oldPlay.reject(new Error('late failure'));
        await expect(pending).rejects.toThrow('late failure');

        expect(state.notifications.map(({state: value}) => value)).toContain('stopped');
        expect(state.notifications.filter(({state: value}) => value === 'error')).toHaveLength(0);
        expect(state.audios[1].pause).not.toHaveBeenCalled();
    });

    it('已开始播放的 error 走通知，启动 play 拒绝只走失败响应并释放资源', async () => {
        const eventState = fixture();
        await eventState.player.play({audioBase64: 'event', ...route('request-4', 2)});
        const staleError = eventState.audios[0].onerror;
        staleError?.(new Event('error'));
        expect(eventState.notifications).toHaveLength(1);
        expect(eventState.notifications[0].state).toBe('error');
        expect(eventState.notifications[0].error).toBeInstanceOf(Error);
        staleError?.(new Event('error'));
        expect(eventState.notifications).toHaveLength(1);

        const rejectionState = fixture();
        const failure = new Error('autoplay blocked');
        rejectionState.setCreateAudio(() => {
            const audio = new FakeAudio();
            audio.play.mockRejectedValue(failure);
            rejectionState.audios.push(audio);
            return audio;
        });
        await expect(rejectionState.player.play({sourceUrl: 'https://audio', ...route('request-5', 2)}))
            .rejects.toBe(failure);
        expect(rejectionState.notifications).toEqual([]);
        expect(rejectionState.audios[0].pause).toHaveBeenCalledOnce();
    });


    it('同一次启动先触发媒体 error 再拒绝 play 仍只有 PLAY 失败响应', async () => {
        const state = fixture();
        const failure = new Error('media startup failed');
        state.setCreateAudio(() => {
            const audio = new FakeAudio();
            audio.play.mockImplementation(async () => {
                audio.onerror?.(new Event('error'));
                throw failure;
            });
            state.audios.push(audio);
            return audio;
        });
        await expect(state.player.play({audioBase64: 'pending', ...route('startup')})).rejects.toBe(failure);
        expect(state.notifications).toEqual([]);
        expect(state.audios[0].pause).toHaveBeenCalledOnce();
        expect(state.revokeObjectUrl).toHaveBeenCalledOnce();
        expect(state.player.stop(route('startup'))).toBe(false);
    });

    it('停止参数校验发生在状态变更前，factory 返回独立实例', async () => {
        const state = fixture();
        await state.player.play({sourceUrl: 'https://audio', ...route('request-9')});
        expect(() => state.player.stop('request-9')).toThrow('路由');
        expect(() => state.player.stop({tabId: 1, clientRequestId: 9})).toThrow('clientRequestId');
        expect(state.audios[0].pause).not.toHaveBeenCalled();
        expect(fixture().player).not.toBe(state.player);
    });
});

describe('Offscreen TTS media progress', () => {
    const text = 'Hello world. 你好世界';
    const timings = [
        {startChar: 0, endChar: 12, startTime: 0, endTime: 1},
        {startChar: 13, endChar: 17, startTime: 1, endTime: 5},
    ];

    it('5 秒跳转使用媒体时间并立即更新高亮，不重建音频或干扰另一条路由', async () => {
        const state = fixture();
        expect(state.player.seek({...route('old'),offsetSeconds:5})).toBe(false);
        await state.player.play({sourceUrl:'https://audio',text:'Hello world',...route('seek',0)});
        const audio=state.audios[0];audio.duration=12;audio.currentTime=2;
        expect(state.player.seek({...route('seek',1),offsetSeconds:5})).toBe(false);
        expect(state.player.seek({...route('old',0),offsetSeconds:5})).toBe(false);
        expect(audio.currentTime).toBe(2);
        expect(state.player.seek({...route('seek',0),offsetSeconds:5})).toBe(true);
        expect(audio.currentTime).toBe(7);
        expect(state.progressNotifications.at(-1)?.progress.start).toBe(6);
        expect(state.notifyProgress).toHaveBeenLastCalledWith(expect.objectContaining(route('seek',0)),expect.any(Object),{currentTime:7,duration:12});
        expect(state.player.seek({...route('seek',0),offsetSeconds:5})).toBe(true);
        expect(audio.currentTime).toBe(12);
        expect(state.player.seek({...route('seek',0),offsetSeconds:-5})).toBe(true);
        expect(audio.currentTime).toBe(7);
        state.player.seek({...route('seek',0),offsetSeconds:-5});state.player.seek({...route('seek',0),offsetSeconds:-5});
        expect(audio.currentTime).toBe(0);
        expect(state.audios).toHaveLength(1);expect(audio.play).toHaveBeenCalledOnce();expect(state.notifications).toEqual([]);
        audio.duration=NaN;expect(state.player.seek({...route('seek',0),offsetSeconds:5})).toBe(false);
        audio.duration=undefined;expect(state.player.seek({...route('seek',0),offsetSeconds:5})).toBe(false);
        audio.duration=12;audio.currentTime=undefined;expect(state.player.seek({...route('seek',0),offsetSeconds:5})).toBe(false);
        expect(()=>state.player.seek({...route('seek',0),offsetSeconds:15})).toThrow('5 秒');
        state.player.stop(route('seek',0));expect(state.player.seek({...route('seek',0),offsetSeconds:5})).toBe(false);
        const legacy=fixture();await legacy.player.play({sourceUrl:'https://audio/legacy',...route('legacy-seek')});
        expect(legacy.player.seek({...route('legacy-seek'),offsetSeconds:5})).toBe(true);
        expect(legacy.notifyProgress).not.toHaveBeenCalled();
        const silent=fixture(false);await silent.player.play({sourceUrl:'https://audio',text:'Hello',...route('silent-seek')});
        expect(silent.player.seek({...route('silent-seek'),offsetSeconds:5})).toBe(true);
    });

    it('samples actual currentTime every 100ms and uses chunk timings for words, Chinese characters and seeks', async () => {
        const state = fixture();
        await state.player.play({sourceUrl: 'https://audio', text, timings, ...route('timed-request', 0)});
        const audio = state.audios[0];
        audio.duration = 5;
        expect(state.progressNotifications).toEqual([
            {request: expect.objectContaining(route('timed-request', 0)), progress: {start: 0, end: 5, fraction: 0, estimated: true}},
        ]);
        audio.currentTime = 3;
        await vi.advanceTimersByTimeAsync(99);
        expect(state.notifyProgress).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(state.progressNotifications.at(-1)?.progress).toEqual({start: 15, end: 16, fraction: 0, estimated: true});
        // 墙钟过去一秒但媒体时间未变，进度必须停在同一个字。
        await vi.advanceTimersByTimeAsync(1_000);
        expect(state.progressNotifications.slice(1).every(({progress}) => progress.start === 15 && progress.fraction === 0)).toBe(true);
        audio.currentTime = 0.75;
        await vi.advanceTimersByTimeAsync(100);
        expect(state.progressNotifications.at(-1)?.progress).toEqual({start: 6, end: 11, fraction: 0.6, estimated: true});
        audio.currentTime = 5;
        await vi.advanceTimersByTimeAsync(100);
        expect(state.progressNotifications.at(-1)?.progress).toEqual({start: 16, end: 17, fraction: 1, estimated: true});
        expect(state.progressNotifications.every(({request}) => request.tabId === 0 && request.clientRequestId === 'timed-request')).toBe(true);
    });

    it.each(['stop', 'ended', 'error', 'dispose'] as const)('clears the progress timer on %s and ignores retained callbacks', async terminal => {
        const state = fixture();
        await state.player.play({audioBase64: 'YQ==', text, timings, ...route('cleanup-request')});
        const audio = state.audios[0];
        const ended = audio.onended, error = audio.onerror;
        expect(vi.getTimerCount()).toBe(1);
        expect(state.player.stop(route('cleanup-request', 2))).toBe(false);
        expect(state.player.stop(route('different-request'))).toBe(false);
        expect(vi.getTimerCount()).toBe(1);
        if (terminal === 'stop') expect(state.player.stop(route('cleanup-request'))).toBe(true);
        else if (terminal === 'ended') ended?.(new Event('ended'));
        else if (terminal === 'error') error?.(new Event('error'));
        else state.player.dispose();
        expect(vi.getTimerCount()).toBe(0);
        expect(audio.onended).toBeNull();
        expect(audio.onerror).toBeNull();
        expect(audio.pause).toHaveBeenCalledOnce();
        expect(state.revokeObjectUrl).toHaveBeenCalledOnce();
        expect(state.revokeObjectUrl).toHaveBeenCalledWith('blob:1');
        const progressCount = state.notifyProgress.mock.calls.length;
        audio.currentTime = 3;
        ended?.(new Event('ended'));
        error?.(new Event('error'));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(state.notifyProgress).toHaveBeenCalledTimes(progressCount);
        expect(state.notifications.map(({state: value}) => value)).toEqual(terminal === 'dispose' ? [] : [terminal === 'stop' ? 'stopped' : terminal]);
    });

    it('replaces the old progress timer and routes later ticks only to the new tab and request', async () => {
        const state = fixture();
        await state.player.play({audioBase64: 'YQ==', text, timings, ...route('old', 0)});
        const oldAudio = state.audios[0], staleEnded = oldAudio.onended, staleError = oldAudio.onerror;
        expect(vi.getTimerCount()).toBe(1);
        await state.player.play({sourceUrl: 'https://audio/new', text: '你好世界', ...route('new', 2)});
        expect(vi.getTimerCount()).toBe(1);
        const oldCount = state.progressNotifications.filter(({request}) => request.clientRequestId === 'old').length;
        const newAudio = state.audios[1];
        oldAudio.currentTime = 3;
        newAudio.currentTime = 1.5;
        staleEnded?.(new Event('ended'));
        staleError?.(new Event('error'));
        expect(state.player.stop(route('old', 0))).toBe(false);
        await vi.advanceTimersByTimeAsync(100);
        expect(state.progressNotifications.filter(({request}) => request.clientRequestId === 'old')).toHaveLength(oldCount);
        expect(state.progressNotifications.at(-1)).toEqual({
            request: expect.objectContaining(route('new', 2)),
            progress: {start: 1, end: 2, fraction: 0.5, estimated: true},
        });
        expect(newAudio.pause).not.toHaveBeenCalled();
        expect(state.notifications).toEqual([expect.objectContaining({request: expect.objectContaining(route('old', 0)), state: 'stopped'})]);
        expect(state.revokeObjectUrl).toHaveBeenCalledOnce();
        expect(state.revokeObjectUrl).toHaveBeenCalledWith('blob:1');
        state.player.stop(route('new', 2));
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['stop', 'replace', 'reject'] as const)('does not start a timer for a pending play promise after %s', async action => {
        const state = fixture();
        const delayed = deferred<void>();
        state.setCreateAudio(() => {
            const audio = new FakeAudio();
            audio.play.mockReturnValue(delayed.promise);
            state.audios.push(audio);
            return audio;
        });
        const pending = state.player.play({audioBase64: 'YQ==', text, timings, ...route('pending')});
        expect(vi.getTimerCount()).toBe(0);
        expect(state.notifyProgress).not.toHaveBeenCalled();
        if (action === 'replace') {
            state.setCreateAudio(undefined);
            await state.player.play({sourceUrl: 'https://audio/new', text: 'New audio', ...route('replacement')});
        } else if (action === 'stop') state.player.stop(route('pending'));
        if (action === 'reject') {
            delayed.reject(new Error('autoplay blocked'));
            await expect(pending).rejects.toThrow('autoplay blocked');
        } else {
            delayed.resolve();
            await pending;
        }
        expect(vi.getTimerCount()).toBe(action === 'replace' ? 1 : 0);
        await vi.advanceTimersByTimeAsync(500);
        expect(state.progressNotifications.every(({request}) => request.clientRequestId === 'replacement')).toBe(true);
        if (action === 'replace') {
            // 相同 currentTime 周期内去重，避免每 100ms 发送重复进度 IPC。
            expect(state.notifyProgress).toHaveBeenCalledTimes(1);
            state.audios[1].currentTime = 1;
            await vi.advanceTimersByTimeAsync(100);
            expect(state.notifyProgress).toHaveBeenCalledTimes(2);
        }
        else expect(state.notifyProgress).not.toHaveBeenCalled();
    });

    it('supports legacy requests without text and callers without a progress callback', async () => {
        const legacy = fixture();
        await legacy.player.play({sourceUrl: 'https://audio/legacy', ...route('legacy')});
        expect(legacy.audios[0].play).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        expect(legacy.notifyProgress).not.toHaveBeenCalled();
        legacy.audios[0].onended?.(new Event('ended'));
        expect(legacy.notifications[0].state).toBe('ended');
        const noProgress = fixture(false);
        await noProgress.player.play({sourceUrl: 'https://audio', text, timings, ...route('no-callback')});
        expect(noProgress.audios[0].play).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, 0])('waits for valid duration metadata (%s) then reports estimated progress without timestamps', async duration => {
        const state = fixture();
        state.setCreateAudio(() => {
            const audio = new FakeAudio();
            audio.duration = duration;
            audio.currentTime = undefined;
            state.audios.push(audio);
            return audio;
        });
        await state.player.play({sourceUrl: 'https://audio', text: 'Hello world', ...route('metadata')});
        await vi.advanceTimersByTimeAsync(100);
        expect(state.notifyProgress).not.toHaveBeenCalled();
        const audio = state.audios[0];
        audio.currentTime = 1.5;
        await vi.advanceTimersByTimeAsync(100);
        expect(state.notifyProgress).not.toHaveBeenCalled();
        audio.duration = 3;
        await vi.advanceTimersByTimeAsync(100);
        expect(state.progressNotifications.at(-1)?.progress).toEqual({start: 6, end: 11, fraction: 0, estimated: true});
        expect(state.notifications).toEqual([]);
        state.player.stop(route('metadata'));
        expect(vi.getTimerCount()).toBe(0);
    });

    it('plays raw audioBytes directly without Base64 decoding and validates audioBytes input', async () => {
        const state = fixture();
        const bytes = new Uint8Array([82, 73, 70, 70]);
        expect(parseSelectionTtsPlaybackRequest({audioBytes: bytes, ...route('raw-1')})).toMatchObject({audioBytes: bytes});
        expect(() => parseSelectionTtsPlaybackRequest({audioBytes: new Uint8Array(0), ...route('raw-empty')})).toThrow('audioBytes');
        expect(() => parseSelectionTtsPlaybackRequest({audioBytes: bytes, audioBase64: 'YQ==', ...route('raw-dup')})).toThrow('必须且只能提供一种');

        await state.player.play({audioBytes: bytes, ...route('raw-play')});
        expect(state.decodeBase64).not.toHaveBeenCalled();
        expect(state.createObjectUrl).toHaveBeenCalledWith(bytes, 'audio/wav');
        expect(state.audios[0].play).toHaveBeenCalledOnce();
        state.player.stop(route('raw-play'));
        expect(state.revokeObjectUrl).toHaveBeenCalledWith('blob:1');
    });

    it('supports gapless multi-chunk playStream with pause, resume, setRate, seek, progress, cancel, and error parity', async () => {
        const state = fixture();
        const onCancel = vi.fn();
        const bytes = (n: number) => new Uint8Array([82, 73, 70, n]);
        const streamRoute = route('stream-1');
        const ctrl = await state.player.playStream(
            {...streamRoute, text: 'First chunk. Second chunk. Third chunk.', rate: 1.25},
            {audioBytes: bytes(1), durationSeconds: 4, timings: [{startChar: 0, endChar: 12, startTime: 0, endTime: 4}]},
            {onCancel},
        );
        expect(state.audios[0].playbackRate).toBe(1.25);
        expect(state.audios[0].play).toHaveBeenCalledOnce();

        ctrl.appendChunk({audioBytes: bytes(2), durationSeconds: 6, timings: [{startChar: 13, endChar: 26, startTime: 4, endTime: 10}]});
        state.audios[1].duration = 6;
        expect(state.player.setRate({...streamRoute, rate: 1.5})).toBe(true);
        expect(state.audios[0].playbackRate).toBe(1.5);
        state.audios[0].onended?.(new Event('ended'));
        await Promise.resolve();
        expect(state.audios[1].play).toHaveBeenCalledOnce();
        expect(state.audios[1].playbackRate).toBe(1.5);

        state.audios[1].currentTime = 2;
        await vi.advanceTimersByTimeAsync(100);
        expect(state.progressNotifications.at(-1)?.progress.start).toBe(13);

        expect(state.player.seek({...streamRoute, offsetSeconds: -5})).toBe(true);
        expect(state.audios[0].currentTime).toBe(1);
        expect(state.player.seek({...streamRoute, offsetSeconds: 5})).toBe(true);
        expect(state.audios[1].currentTime).toBe(2);
        state.audios[1].currentTime = 5.5;
        expect(state.player.seek({...streamRoute, offsetSeconds: -5})).toBe(true);
        expect(state.audios[1].currentTime).toBe(0.5);

        state.audios[1].onended?.(new Event('ended'));
        expect(state.notifications).toEqual([]);
        expect(state.player.pause(streamRoute)).toBe(true);
        ctrl.appendChunk({audioBytes: bytes(3), durationSeconds: 3});
        expect(state.audios[2].play).not.toHaveBeenCalled();
        await expect(state.player.resume(streamRoute)).resolves.toBe(true);
        expect(state.audios[2].play).toHaveBeenCalledOnce();

        state.audios[2].duration = undefined;
        state.audios[2].currentTime = undefined;
        state.audios[2].onended?.(new Event('ended'));
        ctrl.finish();
        ctrl.appendChunk({audioBytes: bytes(4), durationSeconds: 1});
        ctrl.finish();
        expect(state.notifications.at(-1)).toMatchObject({state: 'ended'});
        expect(onCancel).toHaveBeenCalledOnce();
        expect(state.revokeObjectUrl).toHaveBeenCalledTimes(3);

        const state2 = fixture();
        const r2 = route('stream-2');
        const ctrl2 = await state2.player.playStream(r2, {audioBytes: bytes(1), durationSeconds: 0});
        state2.audios[0].onended?.(new Event('ended'));
        ctrl2.appendChunk({audioBytes: bytes(2), durationSeconds: 2});
        await Promise.resolve();
        expect(state2.audios[1].play).toHaveBeenCalledOnce();
        ctrl2.fail();
        ctrl2.fail();
        expect(state2.notifications.at(-1)).toMatchObject({state: 'error'});

        const r3 = route('stream-3');
        const ctrl3 = await state2.player.playStream(r3, {audioBytes: bytes(1), durationSeconds: 2});
        ctrl3.finish();
        state2.audios[2].onended?.(new Event('ended'));
        expect(state2.notifications.at(-1)).toMatchObject({state: 'ended'});

        const r4 = route('stream-4');
        await state2.player.playStream(r4, {audioBytes: bytes(1), durationSeconds: 2});
        state2.audios[3].onerror?.(new Event('error'));
        expect(state2.notifications.at(-1)).toMatchObject({state: 'error'});

        const r5 = route('stream-5');
        const ctrl5 = await state2.player.playStream(r5, {audioBytes: bytes(1), durationSeconds: 4});
        ctrl5.appendChunk({audioBytes: bytes(2), durationSeconds: 4});
        state2.audios[5].play.mockRejectedValueOnce(new Error('chunk decode failed'));
        state2.audios[4].onended?.(new Event('ended'));
        await vi.waitFor(() => expect(state2.notifications.at(-1)).toMatchObject({state: 'error'}));

        const r6 = route('stream-6');
        const ctrl6 = await state2.player.playStream(r6, {audioBytes: bytes(1), durationSeconds: 4});
        ctrl6.appendChunk({audioBytes: bytes(2), durationSeconds: 4});
        state2.audios[6].currentTime = 2;
        state2.audios[7].play.mockRejectedValueOnce(new Error('seek play failed'));
        state2.player.seek({...r6, offsetSeconds: 5});
        await vi.waitFor(() => expect(state2.notifications.at(-1)).toMatchObject({state: 'error'}));

        state2.setCreateAudio(() => {
            const a = new FakeAudio();
            a.play.mockRejectedValueOnce(new Error('first chunk blocked'));
            state2.audios.push(a);
            return a;
        });
        const revokedBeforeStartFail = state2.revokeObjectUrl.mock.calls.length;
        const cancelStartFail = vi.fn();
        await expect(state2.player.playStream(route('stream-fail-start'), {audioBytes: bytes(1), durationSeconds: 1}, {onCancel: cancelStartFail}))
            .rejects.toThrow('first chunk blocked');
        expect(cancelStartFail).not.toHaveBeenCalled();
        expect(state2.revokeObjectUrl).toHaveBeenCalledTimes(revokedBeforeStartFail + 1);

        state2.setCreateAudio(undefined);
        const state3 = fixture();
        const r7 = route('stream-races');
        const pStart = deferred<void>();
        state3.setCreateAudio(() => {
            const a = new FakeAudio();
            if (state3.audios.length === 0) a.play.mockImplementationOnce(() => pStart.promise);
            state3.audios.push(a);
            return a;
        });
        const startPending = state3.player.playStream({...r7, text: 'One two'}, {audioBytes: bytes(1), durationSeconds: 4});
        state3.player.pause(r7);
        pStart.resolve();
        const ctrl7 = await startPending;
        ctrl7.appendChunk({audioBytes: bytes(2), durationSeconds: 4});
        state3.audios[0].currentTime = undefined;
        expect(state3.player.seek({...r7, offsetSeconds: 5})).toBe(true);
        expect(state3.audios[1].play).not.toHaveBeenCalled();

        const staleEnded = state3.audios[1].onended;
        const staleError = state3.audios[1].onerror;
        state3.player.stop(r7);
        staleEnded?.(new Event('ended'));
        staleError?.(new Event('error'));

        const pStopRes = deferred<void>();
        state3.setCreateAudio(() => {
            const a = new FakeAudio();
            a.play.mockImplementationOnce(() => pStopRes.promise);
            state3.audios.push(a);
            return a;
        });
        const r8 = route('stream-stop-start');
        const pending8 = state3.player.playStream(r8, {audioBytes: bytes(1), durationSeconds: 2});
        state3.player.stop(r8);
        pStopRes.resolve();
        await pending8;

        const pStopRej = deferred<void>();
        state3.setCreateAudio(() => {
            const a = new FakeAudio();
            a.play.mockImplementationOnce(() => pStopRej.promise);
            state3.audios.push(a);
            return a;
        });
        const r9 = route('stream-stop-rej');
        const pending9 = state3.player.playStream(r9, {audioBytes: bytes(1), durationSeconds: 2});
        state3.player.stop(r9);
        pStopRej.reject(new Error('late start error'));
        await expect(pending9).rejects.toThrow('late start error');

        state3.setCreateAudio(undefined);
        const r10 = route('stream-seek-stop');
        const ctrl10 = await state3.player.playStream(r10, {audioBytes: bytes(1), durationSeconds: 4});
        ctrl10.appendChunk({audioBytes: bytes(2), durationSeconds: 4});
        const pSeekFail = deferred<void>();
        const seekAudio = state3.audios.at(-1)!;
        seekAudio.play.mockImplementationOnce(() => pSeekFail.promise);
        state3.audios.at(-2)!.currentTime = 2;
        state3.player.seek({...r10, offsetSeconds: 5});
        state3.player.stop(r10);
        pSeekFail.reject(new Error('late seek error'));
        await Promise.resolve();

        const r11 = route('stream-act-pause');
        const ctrl11 = await state3.player.playStream({...r11, text: 'One two'}, {audioBytes: bytes(1), durationSeconds: 4});
        ctrl11.appendChunk({audioBytes: bytes(2), durationSeconds: 4});
        const pActPause = deferred<void>();
        state3.audios.at(-1)!.play.mockImplementationOnce(() => pActPause.promise);
        state3.audios.at(-2)!.onended?.(new Event('ended'));
        state3.player.pause(r11);
        pActPause.resolve();
        await Promise.resolve();

        const r12 = route('stream-act-stop');
        const ctrl12 = await state3.player.playStream(r12, {audioBytes: bytes(1), durationSeconds: 4});
        ctrl12.appendChunk({audioBytes: bytes(2), durationSeconds: 4});
        const pActStop = deferred<void>();
        state3.audios.at(-1)!.play.mockImplementationOnce(() => pActStop.promise);
        state3.audios.at(-2)!.onended?.(new Event('ended'));
        state3.player.stop(r12);
        pActStop.reject(new Error('late chunk error'));
        await Promise.resolve();
    });

    it('流式进入 waitingForChunk 后暂停再恢复不重播末块：未结束时等后续块续播，已结束时直接触发 ended', async () => {
        const bytes = (n: number) => new Uint8Array([n, n + 1]);

        // 场景 A：chunk 0 播完进入 waitingForChunk -> pause -> resume（streamFinished === false）
        // 不得重播 chunk 0；随后 chunk 1 到达自动播放。
        const statePending = fixture();
        const rPending = route('stream-wait-resume-pending');
        const ctrlPending = await statePending.player.playStream(rPending, {audioBytes: bytes(1), durationSeconds: 2});
        expect(statePending.audios[0].play).toHaveBeenCalledTimes(1);
        statePending.audios[0].onended?.(new Event('ended'));
        expect(statePending.player.pause(rPending)).toBe(true);
        await expect(statePending.player.resume(rPending)).resolves.toBe(true);
        expect(statePending.audios[0].play).toHaveBeenCalledTimes(1);
        expect(statePending.notifications).toEqual([]);
        ctrlPending.appendChunk({audioBytes: bytes(2), durationSeconds: 2});
        await Promise.resolve();
        expect(statePending.audios[1].play).toHaveBeenCalledTimes(1);

        // 场景 B：chunk 0 播完进入 waitingForChunk -> pause -> 流在暂停期间 finish() -> resume（streamFinished === true）
        // 不得重播 chunk 0；立即释放资源并通知 ended，返回 false。
        const stateFinished = fixture();
        const rFinished = route('stream-wait-resume-finished');
        const onCancel = vi.fn();
        const ctrlFinished = await stateFinished.player.playStream(rFinished, {audioBytes: bytes(1), durationSeconds: 2}, {onCancel});
        expect(stateFinished.audios[0].play).toHaveBeenCalledTimes(1);
        stateFinished.audios[0].onended?.(new Event('ended'));
        expect(stateFinished.player.pause(rFinished)).toBe(true);
        ctrlFinished.finish();
        expect(stateFinished.notifications).toEqual([]);
        await expect(stateFinished.player.resume(rFinished)).resolves.toBe(false);
        expect(stateFinished.audios[0].play).toHaveBeenCalledTimes(1);
        expect(onCancel).toHaveBeenCalledOnce();
        expect(stateFinished.revokeObjectUrl).toHaveBeenCalledOnce();
        expect(stateFinished.notifications).toEqual([expect.objectContaining({state: 'ended'})]);

        // 场景 C：普通 play() 启动挂起期间被 pause() 中断后 resolve，不启动进度计时器。
        const statePausedStart = fixture();
        const startGate = deferred<void>();
        statePausedStart.setCreateAudio(() => {
            const audio = new FakeAudio();
            audio.play.mockReturnValueOnce(startGate.promise);
            statePausedStart.audios.push(audio);
            return audio;
        });
        const rPausedStart = route('play-paused-during-start');
        const pendingPlay = statePausedStart.player.play({sourceUrl: 'https://audio.test/p.mp3', text: 'Hello', ...rPausedStart});
        expect(statePausedStart.player.pause(rPausedStart)).toBe(true);
        startGate.resolve();
        await pendingPlay;
        expect(statePausedStart.notifyProgress).not.toHaveBeenCalled();
    });

    it('流式播放超过保留窗口后及时释放旧分片 URL，跨分片 seek 夹紧到最早存活分片且暂停后 play 拒绝不销毁会话', async () => {
        const bytes = (n: number) => new Uint8Array([n, n + 1]);
        const state = fixture();
        const r = route('stream-window-evict');
        const ctrl = await state.player.playStream(r, {audioBytes: bytes(1), durationSeconds: 2});
        for (let i = 2; i <= 5; i += 1) {
            ctrl.appendChunk({audioBytes: bytes(i), durationSeconds: 2});
        }
        // 依次播完 0 -> 1 -> 2 -> 3，超出保留窗口（2 个已播分片）的 chunk 0 与 chunk 1 被立即释放。
        state.audios[0]!.onended?.(new Event('ended'));
        await Promise.resolve();
        state.audios[1]!.onended?.(new Event('ended'));
        await Promise.resolve();
        expect(state.revokeObjectUrl).not.toHaveBeenCalled();
        state.audios[2]!.onended?.(new Event('ended'));
        await Promise.resolve();
        expect(state.revokeObjectUrl).toHaveBeenCalledTimes(1);
        state.audios[3]!.onended?.(new Event('ended'));
        await Promise.resolve();
        expect(state.revokeObjectUrl).toHaveBeenCalledTimes(2);
        // 此时 chunk 0/1 已释放，当前在 chunk 4；向后跳转 5 秒落入 chunk 1 -> 夹紧到 chunk 2（最早存活分片）。
        state.audios[4]!.currentTime = 0;
        const seekPlayGate = deferred<void>();
        state.audios[2]!.play.mockReturnValueOnce(seekPlayGate.promise);
        expect(state.player.seek({...r, offsetSeconds: -5})).toBe(true);
        // 跨分片 seek 启动 play() 挂起期间用户 pause，随后 play() 拒绝不得销毁会话。
        expect(state.player.pause(r)).toBe(true);
        seekPlayGate.reject(new Error('late seek play rejection'));
        await Promise.resolve();
        await Promise.resolve();
        expect(state.notifications).toEqual([]);
        expect(state.player.stop(r)).toBe(true);
    });

    it('继续向后播放触发 evictPlayedStreamChunks 跳过已驱逐分片，且 seek 到已驱逐位置夹紧回退到首个存活分片', async () => {
        const bytes = (n: number) => new Uint8Array([n, n + 1]);
        const state = fixture();
        const r = route('stream-evict-skip-and-seek');
        const ctrl = await state.player.playStream(r, {audioBytes: bytes(1), durationSeconds: 1});
        for (let i = 2; i <= 7; i += 1) {
            ctrl.appendChunk({audioBytes: bytes(i), durationSeconds: 1});
        }
        state.audios.forEach(a => { a.duration = 1; });
        // 播完 0 -> 1 -> 2 -> 3 -> 4 -> 5：后续推进时 chunk 0 已被驱逐（覆盖 evictPlayedStreamChunks 的 !chunk.audio 分支）
        for (let i = 0; i <= 5; i += 1) {
            state.audios[i]!.onended?.(new Event('ended'));
            await Promise.resolve();
        }
        expect(state.revokeObjectUrl).toHaveBeenCalledTimes(4);
        // 此时当前在 chunk 6，chunk 0/1/2/3 已释放；后退 5 秒落入 chunk 1（audio === null），应回退到 chunk 4
        state.audios[6]!.currentTime = 0;
        expect(state.player.seek({...r, offsetSeconds: -5})).toBe(true);
        expect(state.audios[4]!.play).toHaveBeenCalledTimes(2);
        expect(state.player.stop(r)).toBe(true);
    });
});
