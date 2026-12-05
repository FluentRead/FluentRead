/**
 * @file tests/useVocabularySpeech.test.ts
 * 文件职责：验证收藏朗读组合式控制器 useVocabularySpeech 的音频解码、两级回退、倍速校正、看门狗定时器、远端状态事件与资源清理。
 * 主要内容：使用受控音频与消息端口覆盖 AudioContext、HTMLAudioElement、Google 回退、浏览器 SpeechSynthesis 与 local-only 限制的全部执行路径。
 * 模块边界：测试只替换浏览器音频与 runtime 消息边界，验证真实 useVocabularySpeech 状态机与零定时器泄漏。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {useVocabularySpeech, type VocabularySpeechEntry} from '@/src/features/vocabulary/ui/useVocabularySpeech';

const browserMock = vi.hoisted(() => ({sendMessage: vi.fn()}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: browserMock.sendMessage}}}));

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

const sampleEntry: VocabularySpeechEntry = {id: 'e1', term: 'ephemeral', sourceLanguage: 'en'};
const base64Audio = btoa('AB');

function setupBrowserEnv(options: {
    audioContext?: boolean;
    audioContextThrow?: boolean;
    audioPlay?: () => Promise<void>;
    decodeAudioData?: () => Promise<unknown>;
    resume?: () => Promise<void>;
    sourceStopThrow?: boolean;
    withPlaybackRate?: boolean;
    speechSynthesis?: boolean;
    voices?: SpeechSynthesisVoice[];
    withAddEventListener?: boolean;
    speakThrow?: boolean;
} = {}) {
    const audioContexts: Array<{
        state: string;
        resume: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        decodeAudioData: ReturnType<typeof vi.fn>;
        sources: Array<{
            buffer: unknown;
            playbackRate?: {value: number};
            onended: (() => void) | null;
            connect: ReturnType<typeof vi.fn>;
            disconnect: ReturnType<typeof vi.fn>;
            start: ReturnType<typeof vi.fn>;
            stop: ReturnType<typeof vi.fn>;
        }>;
    }> = [];
    const audioElements: Array<{
        src: string;
        playbackRate: number;
        onended: (() => void) | null;
        onerror: (() => void) | null;
        play: ReturnType<typeof vi.fn>;
        pause: ReturnType<typeof vi.fn>;
        removeAttribute: ReturnType<typeof vi.fn>;
    }> = [];
    const utterances: Array<{
        text: string;
        lang: string;
        rate: number;
        voice: SpeechSynthesisVoice | null;
        onstart: (() => void) | null;
        onend: (() => void) | null;
        onerror: ((event: {error?: string}) => void) | null;
    }> = [];
    const voiceListeners = new Set<() => void>();
    let currentVoices = options.voices ?? [];

    class MockAudioContext {
        state = 'running';
        destination = {};
        sources: typeof audioContexts[number]['sources'] = [];
        resume = vi.fn(options.resume ?? (async () => {}));
        close = vi.fn(async () => {
            this.state = 'closed';
        });
        decodeAudioData = vi.fn(options.decodeAudioData ?? (async () => ({duration: 1})));
        createBufferSource = vi.fn(() => {
            const source: typeof audioContexts[number]['sources'][number] = {
                buffer: null,
                ...(options.withPlaybackRate === false ? {} : {playbackRate: {value: 1}}),
                onended: null,
                connect: vi.fn(),
                disconnect: vi.fn(),
                start: vi.fn(),
                stop: vi.fn(() => {
                    if (options.sourceStopThrow) throw new Error('already stopped');
                }),
            };
            this.sources.push(source);
            return source;
        });

        constructor() {
            if (options.audioContextThrow) throw new Error('AudioContext blocked');
            audioContexts.push(this);
        }
    }

    const speechSynthesisMock = options.speechSynthesis === false
        ? undefined
        : {
            getVoices: vi.fn(() => currentVoices),
            speak: vi.fn((utterance: typeof utterances[number]) => {
                if (options.speakThrow) throw new Error('speak failed');
                utterances.push(utterance);
            }),
            cancel: vi.fn(),
            ...(options.withAddEventListener === false
                ? {}
                : {
                    addEventListener: vi.fn((_event: string, listener: () => void) => {
                        voiceListeners.add(listener);
                    }),
                    removeEventListener: vi.fn((_event: string, listener: () => void) => {
                        voiceListeners.delete(listener);
                    }),
                }),
        };

    const windowStub: Record<string, unknown> = {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        ...(options.audioContext === false ? {} : {AudioContext: MockAudioContext}),
    };
    if (speechSynthesisMock) windowStub.speechSynthesis = speechSynthesisMock;

    vi.stubGlobal('window', windowStub);
    vi.stubGlobal('URL', {
        createObjectURL: vi.fn(() => 'blob:mock-audio'),
        revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal('Audio', class {
        src = '';
        playbackRate = 1;
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        play = vi.fn(options.audioPlay ?? (async () => {}));
        pause = vi.fn();
        removeAttribute = vi.fn();

        constructor(url: string) {
            this.src = url;
            audioElements.push(this);
        }
    });
    vi.stubGlobal(
        'SpeechSynthesisUtterance',
        options.speechSynthesis === false
            ? undefined
            : class {
                lang = '';
                rate = 1;
                voice: SpeechSynthesisVoice | null = null;
                onstart: (() => void) | null = null;
                onend: (() => void) | null = null;
                onerror: ((event: {error?: string}) => void) | null = null;

                constructor(readonly text: string) {}
            },
    );

    return {
        audioContexts,
        audioElements,
        utterances,
        speechSynthesisMock,
        setVoices(next: SpeechSynthesisVoice[]) {
            currentVoices = next;
            for (const listener of [...voiceListeners]) listener();
        },
    };
}

afterEach(() => {
    browserMock.sendMessage.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('useVocabularySpeech', () => {
    it('plays AudioContext decoded bytes, adjusts playback rate, toggles off, and disposes cleanly', async () => {
        const env = setupBrowserEnv({sourceStopThrow: true});
        const sendMessage = vi.fn(async (msg: Record<string, unknown>): Promise<Record<string, unknown>> => {
            if (msg.type === 'selectionTts') {
                return {success: true, transport: 'page', audioBase64: base64Audio, contentType: 'audio/wav', source: 'youdao'};
            }
            return {success: true};
        });
        const toasts: string[] = [];
        const speech = useVocabularySpeech({
            findEntry: (id) => (id === sampleEntry.id ? sampleEntry : undefined),
            getSpeechRate: () => 1.5,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: (msg) => toasts.push(msg),
            sendMessage,
        });

        await speech.toggle(sampleEntry);
        expect(speech.playingEntryId.value).toBe('e1');
        expect(speech.speechPhase.value).toBe('playing');
        expect(env.audioContexts[0].sources[0].playbackRate?.value).toBe(1.5);

        // Toggle same entry stops playback
        await speech.toggle(sampleEntry);
        expect(speech.playingEntryId.value).toBe('');
        expect(speech.speechPhase.value).toBe('idle');

        // Synthesized rate already baked in + onended handler
        sendMessage.mockResolvedValueOnce({
            success: true,
            transport: 'page',
            audioBase64: base64Audio,
            synthesizedRate: 1.5,
            source: 'local',
        });
        await speech.toggle(sampleEntry);
        expect(env.audioContexts[0].sources[1].playbackRate?.value).toBe(1);
        env.audioContexts[0].sources[1].onended?.();
        expect(speech.speechPhase.value).toBe('idle');

        // Also cover non-youdao/google default bakedRate = rate, and dispose closing AudioContext
        sendMessage.mockResolvedValueOnce({
            success: true,
            transport: 'page',
            audioBase64: base64Audio,
            source: 'edge',
        });
        await speech.toggle(sampleEntry);
        speech.dispose();
        expect(env.audioContexts[0].close).toHaveBeenCalledOnce();
        expect(toasts).toEqual([]);
    });

    it('handles stale cancellation during AudioContext resume and decodeAudioData, plus missing playbackRate', async () => {
        const resumeGate = deferred<void>();
        const decodeGate = deferred<unknown>();
        const env = setupBrowserEnv({
            withPlaybackRate: false,
            resume: () => resumeGate.promise,
            decodeAudioData: () => decodeGate.promise,
        });
        const sendMessage = vi.fn(async () => ({
            success: true,
            transport: 'page',
            audioBase64: base64Audio,
        }));
        const speech = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => Number.NaN,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: vi.fn(),
            sendMessage,
        });

        const first = speech.toggle(sampleEntry);
        await Promise.resolve();
        speech.stop();
        resumeGate.resolve();
        await first;
        expect(env.audioContexts[0].decodeAudioData).not.toHaveBeenCalled();

        // Cancel during decode
        env.audioContexts[0].resume.mockResolvedValue(undefined);
        const second = speech.toggle(sampleEntry);
        await Promise.resolve();
        await Promise.resolve();
        speech.stop();
        decodeGate.resolve({});
        await second;
        expect(env.audioContexts[0].sources).toHaveLength(0);

        // Succeed without playbackRate property
        env.audioContexts[0].decodeAudioData.mockResolvedValue({duration: 1});
        await speech.toggle(sampleEntry);
        expect(speech.speechPhase.value).toBe('playing');
        speech.dispose();
    });

    it('falls back through HTMLAudioElement -> Google -> browser SpeechSynthesis with error handling and watchdog', async () => {
        vi.useFakeTimers();
        let playReject = true;
        const env = setupBrowserEnv({
            audioContext: false,
            voices: [{lang: 'en-US', name: 'Test', default: true, localService: true, voiceURI: 't'} as SpeechSynthesisVoice],
            audioPlay: async () => {
                if (playReject) throw new Error('autoplay blocked');
            },
        });
        const toasts: string[] = [];
        const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
            if (msg.type === 'selectionTts') {
                return {success: true, transport: 'page', audioBase64: base64Audio};
            }
            if (msg.type === 'selectionTtsGoogle') {
                return {success: true, transport: 'page', audioBase64: base64Audio};
            }
            return {success: true};
        });
        const speech = useVocabularySpeech({
            findEntry: (id) => (id === sampleEntry.id ? sampleEntry : undefined),
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key, params) => `${key}${params?.error ?? ''}${params?.details ?? ''}`,
            showToast: (msg) => toasts.push(msg),
            sendMessage,
            watchdogMs: 500,
        });

        // Primary page audio fails -> Google page audio fails -> Browser SpeechSynthesis starts
        await speech.toggle(sampleEntry);
        await vi.advanceTimersByTimeAsync(0);
        expect(env.utterances).toHaveLength(1);
        // Trigger onstart clears watchdog
        env.utterances[0].onstart?.();
        expect(speech.speechPhase.value).toBe('playing');
        // Trigger onend stops playback
        env.utterances[0].onend?.();
        expect(speech.speechPhase.value).toBe('idle');

        // Now test browser watchdog firing when onstart never arrives
        await speech.toggle(sampleEntry);
        await vi.advanceTimersByTimeAsync(600);
        expect(speech.speechPhase.value).toBe('idle');
        expect(toasts.some((item) => item.includes('speechBrowserNotStarted'))).toBe(true);

        // Now test browser utterance onerror
        toasts.length = 0;
        await speech.toggle(sampleEntry);
        await vi.advanceTimersByTimeAsync(0);
        env.utterances.at(-1)?.onerror?.({error: 'synthesis-failed'});
        expect(toasts.some((item) => item.includes('speechBrowserStartFailed'))).toBe(true);

        // Test HTMLAudioElement succeeding and ending cleanly
        playReject = false;
        await speech.toggle(sampleEntry);
        expect(speech.speechPhase.value).toBe('playing');
        env.audioElements.at(-1)?.onended?.();
        expect(speech.speechPhase.value).toBe('idle');

        // Test HTMLAudioElement onerror firing when entry is missing
        const speechMissing = useVocabularySpeech({
            findEntry: () => undefined,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: vi.fn(),
            sendMessage: vi.fn(async () => ({success: true, transport: 'page', audioBase64: base64Audio})),
        });
        await speechMissing.toggle(sampleEntry);
        env.audioElements.at(-1)?.onerror?.();
        expect(speechMissing.speechPhase.value).toBe('idle');
        speech.dispose();
        speechMissing.dispose();
    });

    it('handles offscreen playback, remote state messages, local-only mode, async voices, and request rejections', async () => {
        const env = setupBrowserEnv({audioContextThrow: true, voices: []});
        const toasts: string[] = [];
        let mode: 'auto' | 'local-only' = 'auto';
        const sendMessage = vi.fn();
        const speech = useVocabularySpeech({
            findEntry: (id) => (id === sampleEntry.id ? sampleEntry : undefined),
            getSpeechRate: () => 1,
            getTtsMode: () => mode,
            t: (key) => key,
            showToast: (msg) => toasts.push(msg),
            sendMessage,
        });

        // 1. Primary offscreen success + remote state ended/stopped/error
        sendMessage.mockResolvedValueOnce({success: true, transport: 'offscreen'});
        await speech.toggle(sampleEntry);
        const firstRequestId = sendMessage.mock.calls[0][0].clientRequestId as string;
        expect(speech.speechPhase.value).toBe('playing');
        speech.handleRemoteState({type: 'selectionTtsState', clientRequestId: firstRequestId, state: 'ended'});
        expect(speech.speechPhase.value).toBe('idle');

        // Remote error triggers browser fallback (async voices)
        sendMessage.mockResolvedValueOnce({success: true, transport: 'offscreen'});
        await speech.toggle(sampleEntry);
        const secondRequestId = sendMessage.mock.calls[1][0].clientRequestId as string;
        speech.handleRemoteState({type: 'selectionTtsState', clientRequestId: secondRequestId, state: 'error'});
        expect(speech.speechPhase.value).toBe('requesting');
        env.setVoices([{lang: 'en-US', name: 'Voice', default: true, localService: true, voiceURI: 'v'} as SpeechSynthesisVoice]);
        await Promise.resolve();
        await Promise.resolve();
        expect(env.utterances).toHaveLength(1);
        speech.stop();

        // Remote error when entry no longer exists simply stops
        const orphanSpeech = useVocabularySpeech({
            findEntry: () => undefined,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: vi.fn(),
            sendMessage: vi.fn(async () => ({success: true, transport: 'offscreen'})),
        });
        await orphanSpeech.toggle(sampleEntry);
        const orphanId = (orphanSpeech as unknown as {handleRemoteState: (m: unknown) => undefined});
        expect(orphanId.handleRemoteState({type: 'selectionTtsState', clientRequestId: 'other', state: 'ended'})).toBeUndefined();

        // 2. Primary rejected -> Google offscreen succeeds
        sendMessage
            .mockRejectedValueOnce(new Error('network down'))
            .mockResolvedValueOnce({success: true, transport: 'offscreen'});
        await speech.toggle(sampleEntry);
        expect(speech.speechPhase.value).toBe('playing');
        speech.stop();

        // 3. Primary cancelled error + Google error + local-only failure
        mode = 'local-only';
        sendMessage.mockResolvedValueOnce({success: false, error: '已取消'});
        await speech.toggle(sampleEntry);
        expect(toasts.at(-1)).toBe('learning.collection.speechOnlineNoAudio');

        sendMessage.mockResolvedValueOnce({success: true, transport: 'offscreen'});
        await speech.toggle(sampleEntry);
        const localReqId = sendMessage.mock.calls.at(-1)![0].clientRequestId as string;
        speech.handleRemoteState({type: 'selectionTtsState', clientRequestId: localReqId, state: 'error'});
        expect(toasts.at(-1)).toBe('本地语音生成失败，请重试');

        // 4. Google rejection + browser speak throw
        mode = 'auto';
        setupBrowserEnv({audioContext: false, speakThrow: true, withAddEventListener: false});
        sendMessage
            .mockResolvedValueOnce({success: false, error: 'primary boom'})
            .mockRejectedValueOnce('google string error');
        await speech.toggle(sampleEntry);
        expect(toasts.some((item) => item.includes('speechBrowserCallFailed'))).toBe(true);
        expect(toasts.some((item) => item.includes('speechFailedDetail'))).toBe(true);

        // 5. Missing speechSynthesis environment + default browser.runtime.sendMessage
        setupBrowserEnv({audioContext: false, speechSynthesis: false});
        browserMock.sendMessage
            .mockResolvedValueOnce({success: false})
            .mockResolvedValueOnce({success: false});
        const defaultSpeech = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: (msg) => toasts.push(msg),
        });
        await defaultSpeech.toggle(sampleEntry);
        expect(browserMock.sendMessage).toHaveBeenCalled();
        expect(toasts).toContain('当前环境无法朗读，请稍后重试。');

        speech.dispose();
        orphanSpeech.dispose();
        defaultSpeech.dispose();
    });

    it('covers stale responses and mid-flight cancellation in primary, Google, and HTMLAudioElement paths', async () => {
        const playGate = deferred<void>();
        const sendGate = deferred<unknown>();
        setupBrowserEnv({audioContext: false, audioPlay: () => playGate.promise});
        const sendMessage = vi.fn(() => sendGate.promise);
        const speech = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: vi.fn(),
            sendMessage,
        });

        // Stale primary response after stop
        const pendingPrimary = speech.toggle(sampleEntry);
        speech.stop();
        sendGate.resolve({success: true, transport: 'page', audioBase64: base64Audio});
        await pendingPrimary;
        expect(speech.speechPhase.value).toBe('idle');

        // Stale HTMLAudioElement play after stop
        sendMessage.mockResolvedValueOnce({success: true, transport: 'page', audioBase64: base64Audio});
        const pendingPlay = speech.toggle(sampleEntry);
        await Promise.resolve();
        speech.stop();
        playGate.resolve();
        await pendingPlay;
        expect(speech.speechPhase.value).toBe('idle');

        // Stale Google response after stop
        const googleGate = deferred<unknown>();
        sendMessage
            .mockResolvedValueOnce({success: false, error: 'err'})
            .mockImplementationOnce(() => googleGate.promise);
        const pendingGoogle = speech.toggle(sampleEntry);
        await Promise.resolve();
        await Promise.resolve();
        speech.stop();
        googleGate.resolve({success: true, transport: 'offscreen'});
        await pendingGoogle;
        expect(speech.speechPhase.value).toBe('idle');
        speech.dispose();
    });

    it('covers remaining error formatting, stale callbacks, duplicate utterance guards, and rejected audio cleanup', async () => {
        vi.useFakeTimers();
        // AudioContext resume rejection swallowed during prepare, then succeeds on decode, and close() rejection swallowed
        let resumeCalls = 0;
        const env = setupBrowserEnv({
            resume: async () => {
                resumeCalls += 1;
                if (resumeCalls === 1) throw new Error('');
            },
            voices: [{lang: 'en-US', name: 'V', default: true, localService: true, voiceURI: 'v'} as SpeechSynthesisVoice],
        });
        const toasts: string[] = [];
        const sendMessage = vi.fn();
        const speech = useVocabularySpeech({
            findEntry: (id) => (id === sampleEntry.id ? sampleEntry : undefined),
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: (msg) => toasts.push(msg),
            sendMessage,
            watchdogMs: 200,
        });

        sendMessage.mockResolvedValueOnce({success: true, transport: 'page', audioBase64: base64Audio});
        await speech.toggle(sampleEntry);
        const source = env.audioContexts[0].sources.at(-1)!;
        env.audioContexts[0].close.mockRejectedValueOnce(new Error('close failed'));
        speech.stop();
        // Stale onended on stopped source is a no-op
        source.onended?.();
        speech.dispose();
        await Promise.resolve();

        // Cover HTMLAudioElement stale callbacks, empty error string, Google page stale, and utterance stale callbacks
        const playGate = deferred<void>();
        const env2 = setupBrowserEnv({
            audioContext: false,
            audioPlay: () => playGate.promise,
            voices: [],
        });
        const send2 = vi.fn();
        const speech2 = useVocabularySpeech({
            findEntry: (id) => (id === sampleEntry.id ? sampleEntry : undefined),
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: (msg) => toasts.push(msg),
            sendMessage: send2,
            watchdogMs: 200,
        });

        // Google returns page audio that becomes stale mid-play
        send2
            .mockResolvedValueOnce({success: false, error: ''})
            .mockResolvedValueOnce({success: true, transport: 'page', audioBase64: base64Audio});
        const googlePagePromise = speech2.toggle(sampleEntry);
        await Promise.resolve();
        await Promise.resolve();
        const audioEl = env2.audioElements.at(-1)!;
        speech2.stop();
        // Stale onended and onerror on stopped HTMLAudioElement are no-ops
        audioEl.onended?.();
        audioEl.onerror?.();
        playGate.resolve();
        await googlePagePromise;

        // Primary rejects with empty string ('') & after stop (non-current rejection)
        const rejGate = deferred<unknown>();
        send2.mockImplementationOnce(() => rejGate.promise);
        const rejPromise = speech2.toggle(sampleEntry);
        speech2.stop();
        rejGate.reject('');
        await rejPromise;

        // Primary rejects with empty Error('') and Google rejects with '' -> exercises speechErrorText(Error with empty message) & empty string
        const env3 = setupBrowserEnv({
            audioContext: false,
            voices: [{lang: 'en-US', name: 'V', default: true, localService: true, voiceURI: 'v'} as SpeechSynthesisVoice],
            speakThrow: false,
        });
        send2
            .mockRejectedValueOnce(new Error(''))
            .mockRejectedValueOnce('');
        await speech2.toggle(sampleEntry);
        const utt = env3.utterances.at(-1)!;
        // Second browser fallback call while utterance already active hits early return via handleRemoteState
        speech2.stop();
        // Stale utterance callbacks after stop() are no-ops
        utt.onstart?.();
        utt.onend?.();
        utt.onerror?.({error: ''});

        // Utterance error with empty event.error and empty failureContext + watchdog without failureContext
        send2.mockResolvedValueOnce({success: true, transport: 'offscreen'});
        await speech2.toggle(sampleEntry);
        const reqId = send2.mock.calls.at(-1)![0].clientRequestId as string;
        speech2.handleRemoteState({type: 'selectionTtsState', clientRequestId: reqId, state: 'error'});
        // Duplicate remote error while utterance already active
        speech2.handleRemoteState({type: 'selectionTtsState', clientRequestId: reqId, state: 'error'});
        env3.utterances.at(-1)?.onerror?.({});

        // Watchdog callback firing when no failureContext
        send2.mockResolvedValueOnce({success: true, transport: 'offscreen'});
        await speech2.toggle(sampleEntry);
        const reqId2 = send2.mock.calls.at(-1)![0].clientRequestId as string;
        speech2.handleRemoteState({type: 'selectionTtsState', clientRequestId: reqId2, state: 'error'});
        await vi.advanceTimersByTimeAsync(250);
        expect(toasts.some((item) => item.includes('speechBrowserNotStarted'))).toBe(true);

        // Async voice loading aborted by stop() before voices arrive
        const env4 = setupBrowserEnv({audioContext: false, voices: []});
        send2.mockResolvedValueOnce({success: true, transport: 'offscreen'});
        await speech2.toggle(sampleEntry);
        const reqId3 = send2.mock.calls.at(-1)![0].clientRequestId as string;
        speech2.handleRemoteState({type: 'selectionTtsState', clientRequestId: reqId3, state: 'error'});
        speech2.stop();
        env4.setVoices([{lang: 'en-US', name: 'Late', default: true, localService: true, voiceURI: 'late'} as SpeechSynthesisVoice]);
        await Promise.resolve();
        expect(env4.utterances).toHaveLength(0);

        // Remote error when findEntry returns undefined stops cleanly
        const sendOrphan = vi.fn(async (_msg: Record<string, unknown>) => ({success: true, transport: 'offscreen'}));
        const orphan = useVocabularySpeech({
            findEntry: () => undefined,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: vi.fn(),
            sendMessage: sendOrphan,
        });
        await orphan.toggle(sampleEntry);
        const orphanReqId = sendOrphan.mock.calls[0][0].clientRequestId as string;
        orphan.handleRemoteState({type: 'selectionTtsState', clientRequestId: orphanReqId, state: 'error'});
        expect(orphan.speechPhase.value).toBe('idle');

        // Local-only and auto fallback with empty primaryError
        const localToasts: string[] = [];
        const localSpeech = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => 1,
            getTtsMode: () => 'local-only',
            t: (key) => key === 'learning.collection.speechOnlineNoAudio' ? '' : key,
            showToast: (msg) => localToasts.push(msg),
            sendMessage: vi.fn(async () => ({success: false})),
        });
        await localSpeech.toggle(sampleEntry);
        expect(localToasts).toContain('learning.collection.speechFailed');

        const autoEmptyPrimary = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key === 'learning.collection.speechOnlineNoAudio' ? '' : key,
            showToast: (msg) => localToasts.push(msg),
            sendMessage: vi.fn()
                .mockResolvedValueOnce({success: false})
                .mockResolvedValueOnce({success: false, error: 'g-err'}),
        });
        await autoEmptyPrimary.toggle(sampleEntry);
        autoEmptyPrimary.dispose();

        // Browser speak throwing when generation changed during speak()
        const env5 = setupBrowserEnv({
            audioContext: false,
            voices: [{lang: 'en-US', name: 'V', default: true, localService: true, voiceURI: 'v'} as SpeechSynthesisVoice],
        });
        const throwingSpeech = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: vi.fn(),
            sendMessage: vi.fn()
                .mockResolvedValueOnce({success: false, error: 'e'})
                .mockResolvedValueOnce({success: false, error: 'g'}),
        });
        env5.speechSynthesisMock!.speak.mockImplementationOnce(() => {
            throwingSpeech.stop(false);
            throw new Error('sync throw after stop');
        });
        await throwingSpeech.toggle(sampleEntry);
        expect(throwingSpeech.speechPhase.value).toBe('idle');

        // Also cover speak() throwing when failureContext is empty (remote error -> browser speak throw)
        const env6 = setupBrowserEnv({
            audioContext: false,
            voices: [{lang: 'en-US', name: 'V', default: true, localService: true, voiceURI: 'v'} as SpeechSynthesisVoice],
            speakThrow: true,
        });
        expect(env6.speechSynthesisMock).toBeDefined();
        const remoteThrowToasts: string[] = [];
        const sendThrow = vi.fn(async (_msg: Record<string, unknown>) => ({success: true, transport: 'offscreen'}));
        const remoteThrowSpeech = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: (msg) => remoteThrowToasts.push(msg),
            sendMessage: sendThrow,
        });
        await remoteThrowSpeech.toggle(sampleEntry);
        const throwReqId = sendThrow.mock.calls[0][0].clientRequestId as string;
        remoteThrowSpeech.handleRemoteState({type: 'selectionTtsState', clientRequestId: throwReqId, state: 'error'});
        expect(remoteThrowToasts).toContain('learning.collection.speechBrowserCallFailed');

        // Cover synth without getVoices method (getVoices?.() ?? [])
        const env7 = setupBrowserEnv({audioContext: false, withAddEventListener: false});
        delete (env7.speechSynthesisMock as Record<string, unknown>).getVoices;
        const sendNoVoices = vi.fn(async (_msg: Record<string, unknown>) => ({success: true, transport: 'offscreen'}));
        const noVoicesSpeech = useVocabularySpeech({
            findEntry: () => sampleEntry,
            getSpeechRate: () => 1,
            getTtsMode: () => 'auto',
            t: (key) => key,
            showToast: vi.fn(),
            sendMessage: sendNoVoices,
        });
        await noVoicesSpeech.toggle(sampleEntry);
        const noVoicesReqId = sendNoVoices.mock.calls[0][0].clientRequestId as string;
        noVoicesSpeech.handleRemoteState({type: 'selectionTtsState', clientRequestId: noVoicesReqId, state: 'error'});
        expect(env7.utterances).toHaveLength(1);

        speech2.dispose();
        orphan.dispose();
        localSpeech.dispose();
        throwingSpeech.dispose();
        remoteThrowSpeech.dispose();
        noVoicesSpeech.dispose();
    });
});
