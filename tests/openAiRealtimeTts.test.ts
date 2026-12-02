/**
 * @file tests/openAiRealtimeTts.test.ts
 * 文件职责：验证 OpenAI 官方端点停服后的朗读迁移——官方 api.openai.com 改走 Realtime 会话合成，兼容与自托管端点继续走 /v1/audio/speech。
 * 主要内容：覆盖官方端点判定与地址派生、client secret 请求体、WebSocket 子协议与会话事件流、PCM16 到 WAV 的封装、音色与语速映射、自定义模型名归一化，以及连接失败、服务端错误、空音频、超时与取消等失败出口。
 * 模块边界：只注入模拟 fetch 与 WebSocket 替身，不发起真实网络请求，不读取真实密钥。
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {
    DEFAULT_SELECTION_TTS_OPENAI_MODEL,
    SELECTION_TTS_OPENAI_REALTIME_MODEL,
    normalizeSelectionTtsOpenAiModel,
    resolveSelectionTtsOpenAiRealtimeSpeed,
    resolveSelectionTtsOpenAiRealtimeVoice,
} from '@/src/core/config/selectionTts';
import {
    isLocalOpenAiTtsEndpoint,
    resolveOpenAiTtsUrl,
    synthesizeOpenAiTts,
} from '@/src/features/selection-translation/services/openAiTts';
import {
    encodePcm16Wav,
    isOfficialOpenAiTtsEndpoint,
    resolveOpenAiRealtimeClientSecretsUrl,
    resolveOpenAiRealtimeSocketUrl,
    synthesizeOpenAiRealtimeTts,
    type OpenAiRealtimeSocket,
} from '@/src/features/selection-translation/services/openAiRealtimeTts';

const OFFICIAL_SPEECH_URL = 'https://api.openai.com/v1/audio/speech';

/** 记录全部往返消息的最小 WebSocket 替身。 */
class FakeSocket implements OpenAiRealtimeSocket {
    readonly sent: string[] = [];
    closes = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: {data: unknown}) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(
        readonly url: string,
        readonly protocols: string[],
    ) {}
    send(data: string): void {
        this.sent.push(data);
    }
    close(): void {
        this.closes += 1;
    }
    emit(event: unknown): void {
        this.onmessage?.({data: typeof event === 'string' ? event : JSON.stringify(event)});
    }
}

interface SecretRequest {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body: unknown;
}

function secretFetch(options: {ok?: boolean; status?: number; payload?: unknown; json?: boolean} = {}): {
    fetch: typeof fetch & ((url: unknown, init?: RequestInit) => Promise<Response>);
    requests: SecretRequest[];
} {
    const requests: SecretRequest[] = [];
    const ok = options.ok ?? true;
    const status = options.status ?? 200;
    const payload = options.payload ?? {value: 'ek_test'};
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        requests.push({url: String(url), method: init?.method, headers, body: init?.body ? JSON.parse(String(init.body)) : undefined});
        if (!ok) {
            return {ok: false, status, headers: new Headers(), body: undefined, bodyUsed: false} as unknown as Response;
        }
        return {
            ok: true,
            status,
            headers: new Headers(),
            json: options.json === false
                ? async () => { throw new SyntaxError('bad json'); }
                : async () => payload,
        } as unknown as Response;
    });
    return {fetch: fetch as never, requests};
}

function harness() {
    const sockets: FakeSocket[] = [];
    const createSocket = vi.fn((url: string, protocols: string[]) => {
        const socket = new FakeSocket(url, protocols);
        sockets.push(socket);
        return socket;
    });
    return {sockets, createSocket};
}

/** 驱动替身走完“连接 → 会话确认”两步，返回待发送的会话消息。 */
function openSession(socket: FakeSocket): Array<Record<string, unknown>> {
    socket.onopen?.();
    socket.emit({type: 'session.updated'});
    return socket.sent.map((message) => JSON.parse(message) as Record<string, unknown>);
}

afterEach(() => {
    setRuntimeFetch(undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('OpenAI Realtime speech endpoints, voices and speeds', () => {
    it('derives Realtime endpoints from the official speech URL only', () => {
        expect(isOfficialOpenAiTtsEndpoint(OFFICIAL_SPEECH_URL)).toBe(true);
        expect(isOfficialOpenAiTtsEndpoint('https://API.OpenAI.com/v1/audio/speech')).toBe(true);
        expect(isOfficialOpenAiTtsEndpoint('http://api.openai.com/v1/audio/speech')).toBe(false);
        expect(isOfficialOpenAiTtsEndpoint('https://api.openai.com.example.com/v1/audio/speech')).toBe(false);
        expect(isOfficialOpenAiTtsEndpoint('not a url')).toBe(false);
        expect(resolveOpenAiRealtimeClientSecretsUrl(OFFICIAL_SPEECH_URL)).toBe('https://api.openai.com/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeSocketUrl(OFFICIAL_SPEECH_URL, SELECTION_TTS_OPENAI_REALTIME_MODEL)).toBe(
            'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini',
        );
    });

    it('maps retired voices and clamps the speed to the Realtime range', () => {
        expect(resolveSelectionTtsOpenAiRealtimeVoice('Fable ')).toBe('cedar');
        expect(resolveSelectionTtsOpenAiRealtimeVoice('nova')).toBe('marin');
        expect(resolveSelectionTtsOpenAiRealtimeVoice('onyx')).toBe('cedar');
        expect(resolveSelectionTtsOpenAiRealtimeVoice('Shimmer')).toBe('shimmer');
        expect(resolveSelectionTtsOpenAiRealtimeVoice('unknown-voice')).toBe('alloy');
        expect(resolveSelectionTtsOpenAiRealtimeVoice(undefined)).toBe('alloy');
        expect(resolveSelectionTtsOpenAiRealtimeSpeed(2)).toBe(1.5);
        expect(resolveSelectionTtsOpenAiRealtimeSpeed(1.25)).toBe(1.25);
        expect(resolveSelectionTtsOpenAiRealtimeSpeed(undefined)).toBe(1);
    });

    it('keeps preset models and accepts bounded custom model names for compatible endpoints', () => {
        expect(normalizeSelectionTtsOpenAiModel('tts-1-hd')).toBe('tts-1-hd');
        expect(normalizeSelectionTtsOpenAiModel(' kokoro-v1 ')).toBe('kokoro-v1');
        expect(normalizeSelectionTtsOpenAiModel('-leading')).toBe(DEFAULT_SELECTION_TTS_OPENAI_MODEL);
        expect(normalizeSelectionTtsOpenAiModel('a'.repeat(129))).toBe(DEFAULT_SELECTION_TTS_OPENAI_MODEL);
        expect(normalizeSelectionTtsOpenAiModel(42)).toBe(DEFAULT_SELECTION_TTS_OPENAI_MODEL);
    });

    it('wraps PCM16 chunks in a mono 24 kHz WAV container', () => {
        const wav = new DataView(encodePcm16Wav([new Uint8Array([1, 0, 2, 0]), new Uint8Array(0), new Uint8Array([3, 0])], 24_000));
        const ascii = (offset: number, length: number) => String.fromCharCode(...Array.from({length}, (_, index) => wav.getUint8(offset + index)));
        expect(wav.byteLength).toBe(50);
        expect(ascii(0, 4)).toBe('RIFF');
        expect(wav.getUint32(4, true)).toBe(42);
        expect(ascii(8, 4)).toBe('WAVE');
        expect(ascii(12, 4)).toBe('fmt ');
        expect(wav.getUint16(20, true)).toBe(1);
        expect(wav.getUint16(22, true)).toBe(1);
        expect(wav.getUint32(24, true)).toBe(24_000);
        expect(wav.getUint32(28, true)).toBe(48_000);
        expect(wav.getUint16(32, true)).toBe(2);
        expect(wav.getUint16(34, true)).toBe(16);
        expect(ascii(36, 4)).toBe('data');
        expect(wav.getUint32(40, true)).toBe(6);
        expect(Array.from(new Uint8Array(wav.buffer, 44))).toEqual([1, 0, 2, 0, 3, 0]);
    });
});

describe('OpenAI Realtime speech synthesis', () => {
    it('exchanges the API key for a client secret and collects audio deltas into a WAV', async () => {
        const {fetch, requests} = secretFetch();
        const {sockets, createSocket} = harness();

        const pending = synthesizeOpenAiRealtimeTts('  Hello there  ', {
            apiKey: ' sk-secret ',
            voice: 'nova',
            rate: 2,
        }, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never, createSocket});
        await vi.waitFor(() => expect(sockets).toHaveLength(1));
        const socket = sockets[0]!;
        expect(requests[0]?.url).toBe('https://api.openai.com/v1/realtime/client_secrets');
        expect(requests[0]?.method).toBe('POST');
        expect(requests[0]?.headers).toMatchObject({Authorization: 'Bearer sk-secret'});
        expect(requests[0]?.body).toMatchObject({
            expires_after: {anchor: 'created_at', seconds: 60},
            session: {
                type: 'realtime',
                model: 'gpt-realtime-2.1-mini',
                output_modalities: ['audio'],
                audio: {
                    input: {turn_detection: null, format: {type: 'audio/pcm', rate: 24_000}},
                    output: {voice: 'marin', speed: 1.5, format: {type: 'audio/pcm', rate: 24_000}},
                },
            },
        });
        expect(socket.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(socket.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek_test']);
        expect(socket.sent.every((message) => !message.includes('sk-secret'))).toBe(true);

        const messages = openSession(socket);
        expect(messages[0]).toMatchObject({type: 'session.update', session: {output_modalities: ['audio'], audio: {output: {voice: 'marin', speed: 1.5}}}});
        expect(messages[1]).toMatchObject({type: 'conversation.item.create', item: {content: [{type: 'input_text', text: 'Hello there'}]}});
        expect(messages[2]).toEqual({type: 'response.create', response: {output_modalities: ['audio']}});

        socket.emit({type: 'response.output_audio.delta', delta: btoa('\u0001\u0000')});
        socket.emit({type: 'response.output_audio_transcript.delta', delta: 'ignored'});
        socket.emit('not json');
        socket.emit({type: 'response.output_audio.delta', delta: 7});
        socket.emit({type: 'response.output_audio.delta', delta: btoa('\u0002\u0000')});
        // 已结算后再收到迟到的服务端错误，不得改变结果或重复关闭连接。
        const lateMessage = socket.onmessage!;
        socket.emit({type: 'response.done', response: {status: 'completed'}});
        lateMessage({data: JSON.stringify({type: 'error', error: {message: 'late error'}})});
        socket.emit({type: 'response.output_audio.delta', delta: btoa('\u0009\u0000')});

        const result = await pending;
        expect(result).toMatchObject({contentType: 'audio/wav', voice: 'OpenAI · marin', source: 'openai'});
        expect(Array.from(new Uint8Array(result.audio).slice(44))).toEqual([1, 0, 2, 0]);
        expect(socket.closes).toBe(1);
        expect(socket.onmessage).toBeNull();
    });

    it('rejects before connecting when the text or API key is missing', async () => {
        const {fetch, requests} = secretFetch();
        await expect(synthesizeOpenAiRealtimeTts('   ', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never})).rejects.toThrow('为空');
        await expect(synthesizeOpenAiRealtimeTts('hi', {}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never})).rejects.toThrow('需要 API Key');
        expect(requests).toHaveLength(0);
    });

    it('surfaces client secret HTTP failures without leaking the key', async () => {
        const {fetch} = secretFetch({ok: false, status: 401});
        await expect(synthesizeOpenAiRealtimeTts('hi', {apiKey: 'sk-secret'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never}))
            .rejects.toMatchObject({statusCode: 401, message: 'OpenAI Realtime client secret request failed: 401'});
    });

    it('rejects client secret payloads without a usable value', async () => {
        const malformed = secretFetch({payload: {session: {}}});
        await expect(synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: malformed.fetch as never}))
            .rejects.toThrow('未返回可用的 client secret');
        const undecodable = secretFetch({json: false});
        await expect(synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: undecodable.fetch as never}))
            .rejects.toThrow('未返回可用的 client secret');
    });

    it('fails clearly when the socket errors, closes early or the server reports an error', async () => {
        const {fetch} = secretFetch();
        const erroring = harness();
        const erroringResult = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never, createSocket: erroring.createSocket});
        await vi.waitFor(() => expect(erroring.sockets).toHaveLength(1));
        erroring.sockets[0]!.onerror?.(new Event('error'));
        await expect(erroringResult).rejects.toThrow('语音连接失败');
        expect(erroring.sockets[0]!.closes).toBe(1);

        const closing = harness();
        const closingResult = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never, createSocket: closing.createSocket});
        await vi.waitFor(() => expect(closing.sockets).toHaveLength(1));
        closing.sockets[0]!.onclose?.();
        await expect(closingResult).rejects.toThrow('合成完成前被关闭');

        const serverError = harness();
        const serverErrorResult = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never, createSocket: serverError.createSocket});
        await vi.waitFor(() => expect(serverError.sockets).toHaveLength(1));
        serverError.sockets[0]!.emit({type: 'error', error: {message: 'bad voice'}});
        serverError.sockets[0]!.onerror?.(new Event('error'));
        await expect(serverErrorResult).rejects.toThrow('语音合成失败：bad voice');

        const unknownError = harness();
        const unknownErrorResult = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never, createSocket: unknownError.createSocket});
        await vi.waitFor(() => expect(unknownError.sockets).toHaveLength(1));
        unknownError.sockets[0]!.emit({type: 'error'});
        await expect(unknownErrorResult).rejects.toThrow('语音合成失败：未知错误');
    });

    it('rejects incomplete, empty and non-completed responses', async () => {
        const {fetch} = secretFetch();
        const incomplete = harness();
        const incompleteResult = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never, createSocket: incomplete.createSocket});
        await vi.waitFor(() => expect(incomplete.sockets).toHaveLength(1));
        incomplete.sockets[0]!.emit({type: 'response.done', response: {status: 'incomplete'}});
        await expect(incompleteResult).rejects.toThrow('未完成语音合成');

        const empty = harness();
        const emptyResult = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never, createSocket: empty.createSocket});
        await vi.waitFor(() => expect(empty.sockets).toHaveLength(1));
        openSession(empty.sockets[0]!);
        empty.sockets[0]!.emit({type: 'response.output_audio.delta', delta: ''});
        empty.sockets[0]!.emit({type: 'response.done', response: {status: 'completed'}});
        await expect(emptyResult).rejects.toThrow('returned empty audio');
    });

    it('times out while waiting for the client secret and when the deadline passes before connecting', async () => {
        const hanging = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
        }));
        await expect(synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k', timeoutMs: 5}, OFFICIAL_SPEECH_URL, undefined, {fetch: hanging as never}))
            .rejects.toMatchObject({name: 'TimeoutError'});

        vi.useFakeTimers();
        const {fetch, requests} = secretFetch();
        const {sockets, createSocket} = harness();
        const raced = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k', timeoutMs: 5}, OFFICIAL_SPEECH_URL, undefined, {
            fetch: (async (url: unknown, init?: RequestInit) => {
                queueMicrotask(() => vi.advanceTimersByTime(50));
                return fetch(url as never, init);
            }) as never,
            createSocket,
        });
        await expect(raced).rejects.toMatchObject({name: 'TimeoutError'});
        expect(requests).toHaveLength(1);
        expect(sockets[0]?.closes).toBe(1);
    });

    it('closes the socket when the caller aborts mid-synthesis', async () => {
        const {fetch} = secretFetch();
        const {sockets, createSocket} = harness();
        const controller = new AbortController();
        const pending = synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, controller.signal, {fetch: fetch as never, createSocket});
        await vi.waitFor(() => expect(sockets).toHaveLength(1));
        openSession(sockets[0]!);
        sockets[0]!.emit({type: 'response.output_audio.delta', delta: btoa('ab')});
        controller.abort();
        await expect(pending).rejects.toMatchObject({name: 'AbortError'});
        expect(sockets[0]!.closes).toBe(1);
        expect(sockets[0]!.onopen).toBeNull();
    });

    it('requires a WebSocket-capable environment for the official endpoint', async () => {
        const {fetch} = secretFetch();
        vi.stubGlobal('WebSocket', undefined);
        await expect(synthesizeOpenAiRealtimeTts('hi', {apiKey: 'k'}, OFFICIAL_SPEECH_URL, undefined, {fetch: fetch as never}))
            .rejects.toThrow('当前环境不支持 OpenAI Realtime');
    });
});

describe('OpenAI speech routing', () => {
    it('routes the official endpoint to Realtime and keeps compatible endpoints on /v1/audio/speech', async () => {
        expect(resolveOpenAiTtsUrl()).toBe(OFFICIAL_SPEECH_URL);
        expect(isLocalOpenAiTtsEndpoint(OFFICIAL_SPEECH_URL)).toBe(false);
        await expect(synthesizeOpenAiTts('hi', {})).rejects.toMatchObject({code: 'tts-openai-key-missing'});

        // 浏览器全局 WebSocket：记录实例并走默认的 createBrowserSocket 路径。
        const created: FakeSocket[] = [];
        vi.stubGlobal('WebSocket', function createFakeSocket(url: string, protocols: string[]) {
            const socket = new FakeSocket(url, protocols);
            created.push(socket);
            return socket;
        });
        const requests: SecretRequest[] = [];
        setRuntimeFetch(async (url, init) => {
            requests.push({url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined});
            if (String(url).endsWith('/audio/speech')) {
                return new Response(new Uint8Array([9, 8, 7]), {status: 200, headers: {'content-type': 'audio/mpeg'}});
            }
            return new Response(JSON.stringify({value: 'ek_browser'}), {status: 200});
        });

        const official = synthesizeOpenAiTts('Official narration', {apiKey: 'sk-official'});
        await vi.waitFor(() => expect(created).toHaveLength(1));
        expect(created[0]?.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(created[0]?.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek_browser']);
        openSession(created[0]!);
        created[0]!.emit({type: 'response.output_audio.delta', delta: btoa('\u0005\u0000')});
        created[0]!.emit({type: 'response.done', response: {status: 'completed'}});
        await expect(official).resolves.toMatchObject({contentType: 'audio/wav', voice: 'OpenAI · alloy', source: 'openai'});

        const compatible = await synthesizeOpenAiTts('Compatible narration', {
            apiKey: 'sk-compat',
            baseUrl: 'https://proxy.example.com/v1',
            model: 'Qwen3-TTS:12Hz-0.6B',
        });
        expect(compatible).toMatchObject({contentType: 'audio/mpeg', source: 'openai'});
        expect(Array.from(new Uint8Array(compatible.audio))).toEqual([9, 8, 7]);
        expect(requests.map((request) => request.url)).toEqual([
            'https://api.openai.com/v1/realtime/client_secrets',
            'https://proxy.example.com/v1/audio/speech',
        ]);
        expect(requests[1]?.body).toMatchObject({model: 'Qwen3-TTS:12Hz-0.6B', input: 'Compatible narration'});
        expect(created).toHaveLength(1);
    });
});
