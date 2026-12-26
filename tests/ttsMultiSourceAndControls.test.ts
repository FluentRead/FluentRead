/**
 * @file tests/ttsMultiSourceAndControls.test.ts
 * 文件职责：验证多源在线 TTS（Edge、有道、Google、OpenAI）、浏览器语音选择、多源编排与缓存熔断、暂停/继续/倍速控制及本地 TTS 会话级 GPU 记忆与预热。
 * 主要内容：覆盖新服务协议、分段与超时边界、Edge 401 刷新与限流退避、多源回退与仅本地隐私隔离、Offscreen 播放器 pause/resume/setRate、后台消息路由及本地 TTS 预热与 speed 透传。
 * 模块边界：仅注入模拟 fetch/Worker/Audio 边界，不发起真实网络请求、不加载真实 ONNX 模型。
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {TtsAudioCache} from '@/src/core/tts/audioCache';
import {TtsCircuitBreaker} from '@/src/core/tts/backoff';
import {
    edgeTtsVoiceCandidatesForLanguage,
    formatEdgeTtsRate,
    splitEdgeTtsText,
    splitTtsTextByChars,
} from '@/src/features/selection-translation/services/edgeTtsPolicy';
import {
    resetEdgeTtsStateForTests,
    synthesizeEdgeTts,
} from '@/src/features/selection-translation/services/edgeTts';
import {
    buildYoudaoTtsUrl,
    resolveYoudaoTtsLanguageSpec,
    synthesizeYoudaoTts,
} from '@/src/features/selection-translation/services/youdaoTts';
import {
    buildGoogleTtsUrl,
    normalizeGoogleTtsLanguage,
    splitGoogleTtsText,
    synthesizeGoogleTts,
} from '@/src/features/selection-translation/services/googleTts';
import {
    encodePcm16ToWav,
    isLocalOpenAiTtsEndpoint,
    isOpenAiOfficialEndpoint,
    resolveOpenAiRealtimeClientSecretsUrl,
    resolveOpenAiRealtimeWebSocketUrl,
    resolveOpenAiTtsUrl,
    shouldUseOpenAiRealtimeTransport,
    synthesizeOpenAiTts,
    type OpenAiRealtimeSocket,
} from '@/src/features/selection-translation/services/openAiTts';
import {
    inferWordSpeechLanguage,
    loadBrowserSpeechVoices,
    selectBrowserSpeechVoice,
} from '@/src/features/selection-translation/speech/public';
import {createSelectionTtsSynthesizer} from '@/src/features/selection-translation/background/selectionTtsSynthesis';
import {
    createSelectionTtsBackgroundHandlers,
    SELECTION_TTS_MESSAGE_TYPE,
    SELECTION_TTS_PAUSE_MESSAGE_TYPE,
    SELECTION_TTS_RESUME_MESSAGE_TYPE,
    SELECTION_TTS_SET_RATE_MESSAGE_TYPE,
    type SelectionTtsAudio,
} from '@/src/features/selection-translation/background/ttsHandler';
import {createSelectionTtsOffscreenAdapter} from '@/src/features/selection-translation/background/offscreenAdapter';
import {createSelectionTtsPlayer, parseSelectionTtsPlaybackRequest, type SelectionAudioPort} from '@/src/app/offscreen/ttsPlayback';
import {createOffscreenMessageListener} from '@/src/app/offscreen/messageRouter';
import {createBackgroundMessageRouter} from '@/src/services/messaging/backgroundRouter';
import {createLocalTtsOffscreenAdapter} from '@/src/features/local-tts/background/offscreenAdapter';

function jwtWithExp(expSeconds: number): string {
    const payload = btoa(JSON.stringify({exp: expSeconds}))
        .replace(/\+/gu, '-')
        .replace(/\//gu, '_')
        .replace(/=+$/gu, '');
    return `hdr.${payload}.sig`;
}

function audioBytes(bytes = [1, 2, 3, 4], contentType = 'audio/mpeg'): Response {
    return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {'content-type': contentType},
    });
}

afterEach(() => {
    setRuntimeFetch(undefined);
    resetEdgeTtsStateForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('Edge TTS upgraded policy, session token cache, 401 refresh, backoff and concurrency', () => {
    it('supports expanded locales, dialect fallback for generic base language, rate formatting and punctuation splitting', () => {
        expect(edgeTtsVoiceCandidatesForLanguage('ru-RU')).toEqual(['ru-RU-SvetlanaNeural', 'ru-RU-DmitryNeural']);
        expect(edgeTtsVoiceCandidatesForLanguage('zh-HK')).toEqual(['zh-HK-HiuMaanNeural', 'zh-HK-WanLungNeural']);
        expect(edgeTtsVoiceCandidatesForLanguage('en', ['en-GB-SoniaNeural'])[0]).toBe('en-GB-SoniaNeural');
        expect(edgeTtsVoiceCandidatesForLanguage('en-US', ['en-GB-SoniaNeural'])[0]).toBe('en-US-AvaMultilingualNeural');

        expect(formatEdgeTtsRate(undefined)).toBe('+0%');
        expect(formatEdgeTtsRate(1)).toBe('+0%');
        expect(formatEdgeTtsRate(1.25)).toBe('+25%');
        expect(formatEdgeTtsRate(0.75)).toBe('-25%');
        expect(formatEdgeTtsRate(0.1)).toBe('-50%');
        expect(formatEdgeTtsRate(5)).toBe('+100%');

        const clauseText = `${'甲'.repeat(500)}，${'乙'.repeat(400)}`;
        const chunks = splitEdgeTtsText(clauseText);
        expect(chunks.length).toBe(2);
        expect(chunks[0]?.endsWith('，')).toBe(true);

        const charChunks = splitTtsTextByChars('First sentence! Second sentence? Third.', 20, 4, () => new Error('too long'));
        expect(charChunks.length).toBeGreaterThanOrEqual(2);
        expect(() => splitTtsTextByChars('a'.repeat(50), 10, 2, () => new Error('too long'))).toThrow('too long');
    });

    it('reuses session-cached token, coalesces token fetch, refreshes once on 401 and handles 404 voice cooldown', async () => {
        const stored: Record<string, unknown> = {};
        const sessionStorage = {
            get: vi.fn(async (key: string) => ({[key]: stored[key]})),
            set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(stored, items); }),
            remove: vi.fn(async (key: string) => { delete stored[key]; }),
        };
        const validToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3_600);
        const refreshedToken = jwtWithExp(Math.floor(Date.now() / 1000) + 7_200);
        let endpointCalls = 0;
        let synthCalls = 0;

        setRuntimeFetch(async (input, init) => {
            const url = String(input);
            if (url.includes('dev.microsofttranslator.com')) {
                endpointCalls += 1;
                return new Response(JSON.stringify({t: endpointCalls === 1 ? validToken : refreshedToken, r: 'eastus'}), {
                    status: 200,
                    headers: {'content-type': 'application/json'},
                });
            }
            synthCalls += 1;
            const body = String(init?.body ?? '');
            if (synthCalls === 1) {
                return new Response('unauthorized', {status: 401});
            }
            if (body.includes('en-US-JennyNeural')) {
                return new Response('missing voice', {status: 404});
            }
            expect(body).toContain('rate="+25%"');
            return audioBytes([9, 8]);
        });

        const breaker = new TtsCircuitBreaker();
        const result = await synthesizeEdgeTts('Hello world', 'en-US', ['en-US-JennyNeural'], undefined, {
            rate: 1.25,
            breaker,
            sessionStorage,
            sleep: async () => undefined,
        });
        expect(result.source).toBe('edge');
        expect(result.voice).toBe('en-US-AvaMultilingualNeural');
        expect(endpointCalls).toBe(2);
        expect(sessionStorage.remove).toHaveBeenCalled();
        expect(breaker.isVoiceInCooldown('en-US-JennyNeural')).toBe(true);

        // Reset in-memory token; next request hydrates directly from sessionStorage without hitting endpoint!
        resetEdgeTtsStateForTests();
        const cachedEndpointBefore = endpointCalls;
        const second = await synthesizeEdgeTts('Second phrase', 'en-US', [], undefined, {
            rate: 1.25,
            breaker,
            sessionStorage,
            sleep: async () => undefined,
        });
        expect(second.voice).toBe('en-US-AvaMultilingualNeural');
        expect(endpointCalls).toBe(cachedEndpointBefore);
    });

    it('stops looping voices after bounded transient 429 retry and synthesizes multi-chunk audio concurrently in order', async () => {
        const token = jwtWithExp(Math.floor(Date.now() / 1000) + 3_600);
        let rateLimitHits = 0;
        setRuntimeFetch(async (input) => {
            const url = String(input);
            if (url.includes('dev.microsofttranslator.com')) {
                return new Response(JSON.stringify({t: token, r: 'eastus'}), {status: 200});
            }
            rateLimitHits += 1;
            return new Response('limited', {status: 429, headers: {'retry-after': '1'}});
        });
        const sleeps: number[] = [];
        await expect(synthesizeEdgeTts('Hello', 'en-US', [], undefined, {
            sleep: async (ms) => { sleeps.push(ms); },
        })).rejects.toMatchObject({statusCode: 429});
        // Only 1 initial attempt + 1 bounded retry (not 4 voices hammered!)
        expect(rateLimitHits).toBe(2);
        expect(sleeps).toHaveLength(1);

        // Multi-chunk ordered concatenation.
        let chunkSeq = 0;
        setRuntimeFetch(async (input) => {
            const url = String(input);
            if (url.includes('dev.microsofttranslator.com')) {
                return new Response(JSON.stringify({t: token, r: 'eastus'}), {status: 200});
            }
            const id = ++chunkSeq;
            return audioBytes([id, id + 10]);
        });
        const longText = `${'a'.repeat(1_200)}. ${'b'.repeat(1_200)}.`;
        const combined = await synthesizeEdgeTts(longText, 'en-US');
        expect(new Uint8Array(combined.audio)).toEqual(new Uint8Array([1, 11, 2, 12]));

        // SWR: token inside soft refresh window (<3min, >30s) returns immediately while refreshing in background.
        resetEdgeTtsStateForTests();
        const softToken = jwtWithExp(Math.floor(Date.now() / 1000) + 120);
        const freshToken = jwtWithExp(Math.floor(Date.now() / 1000) + 3_600);
        const swrStored: Record<string, unknown> = {
            fluentReadEdgeTtsEndpointToken: {
                token: softToken,
                region: 'eastus',
                expiresAt: Date.now() + 120_000,
            },
        };
        const swrStorage = {
            get: vi.fn(async (key: string) => ({[key]: swrStored[key]})),
            set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(swrStored, items); }),
        };
        let swrEndpointCalls = 0;
        let resolveSwrRefresh!: (res: Response) => void;
        let usedAuthHeaders: string[] = [];
        setRuntimeFetch((input, init) => {
            const url = String(input);
            if (url.includes('dev.microsofttranslator.com')) {
                swrEndpointCalls += 1;
                return new Promise<Response>((resolve) => { resolveSwrRefresh = resolve; });
            }
            const headers = init?.headers as Record<string, string>;
            usedAuthHeaders.push(headers.Authorization ?? '');
            return Promise.resolve(audioBytes([5, 6]));
        });
        // Session token triggers non-blocking SWR background refresh.
        const swr1 = await synthesizeEdgeTts('First swr', 'en-US', [], undefined, {sessionStorage: swrStorage});
        expect(swr1.source).toBe('edge');
        expect(usedAuthHeaders[0]).toBe(softToken);
        await vi.waitFor(() => expect(swrEndpointCalls).toBe(1));
        // Second call while soft token is still in memory also reuses it immediately without spawning duplicate refresh.
        const swr2 = await synthesizeEdgeTts('Second swr', 'en-US', [], undefined, {sessionStorage: swrStorage});
        expect(swr2.source).toBe('edge');
        expect(swrEndpointCalls).toBe(1);
        resolveSwrRefresh(new Response(JSON.stringify({t: freshToken, r: 'eastus'}), {status: 200}));
        await vi.waitFor(() => expect(swrStorage.set).toHaveBeenCalled());

        // Concurrency 3: three chunks run in parallel.
        let inFlightChunks = 0;
        let peakInFlight = 0;
        const chunkResolvers: Array<() => void> = [];
        setRuntimeFetch(async (input) => {
            const url = String(input);
            if (url.includes('dev.microsofttranslator.com')) {
                return new Response(JSON.stringify({t: freshToken, r: 'eastus'}), {status: 200});
            }
            inFlightChunks += 1;
            peakInFlight = Math.max(peakInFlight, inFlightChunks);
            await new Promise<void>((resolve) => { chunkResolvers.push(resolve); });
            inFlightChunks -= 1;
            return audioBytes([1]);
        });
        const threeChunksPromise = synthesizeEdgeTts(`${'a'.repeat(1_200)}. ${'b'.repeat(1_200)}. ${'c'.repeat(1_200)}.`, 'en-US', [], undefined, {sessionStorage: swrStorage});
        await vi.waitFor(() => expect(chunkResolvers).toHaveLength(3));
        expect(peakInFlight).toBe(3);
        for (const r of chunkResolvers) r();
        await threeChunksPromise;

        // Progressive onChunk: out-of-order network resolution still emits strictly in order 0, 1, 2
        // while keeping full concatenated audio intact.
        const deferred = new Map<number, (res: Response) => void>();
        let callNo = 0;
        setRuntimeFetch((input) => {
            const url = String(input);
            if (url.includes('dev.microsofttranslator.com')) {
                return Promise.resolve(new Response(JSON.stringify({t: freshToken, r: 'eastus'}), {status: 200}));
            }
            const id = callNo++;
            return new Promise<Response>((resolve) => { deferred.set(id, resolve); });
        });
        const emittedEdge: Array<{index: number; total: number; bytes: number[]}> = [];
        const edgeStreamPromise = synthesizeEdgeTts(
            `${'a'.repeat(1_200)}. ${'b'.repeat(1_200)}. ${'c'.repeat(1_200)}.`,
            'en-US',
            [],
            undefined,
            {
                sessionStorage: swrStorage,
                onChunk: (chunk) => emittedEdge.push({
                    index: chunk.index,
                    total: chunk.total,
                    bytes: Array.from(new Uint8Array(chunk.audio)),
                }),
            },
        );
        await vi.waitFor(() => expect(deferred.size).toBe(3));
        deferred.get(2)!(audioBytes([30, 31]));
        await Promise.resolve();
        expect(emittedEdge).toEqual([]);
        deferred.get(0)!(audioBytes([10, 11]));
        await vi.waitFor(() => expect(emittedEdge).toHaveLength(1));
        expect(emittedEdge[0]).toEqual({index: 0, total: 3, bytes: [10, 11]});
        deferred.get(1)!(audioBytes([20, 21]));
        const edgeStreamResult = await edgeStreamPromise;
        expect(emittedEdge.map((c) => c.index)).toEqual([0, 1, 2]);
        expect(new Uint8Array(edgeStreamResult.audio)).toEqual(new Uint8Array([10, 11, 20, 21, 30, 31]));

        // Edge retry safety: once chunk 0 has emitted, a failure on chunk 1 must throw without switching voice.
        let retrySafetyCalls = 0;
        setRuntimeFetch((input) => {
            const url = String(input);
            if (url.includes('dev.microsofttranslator.com')) {
                return Promise.resolve(new Response(JSON.stringify({t: freshToken, r: 'eastus'}), {status: 200}));
            }
            const id = retrySafetyCalls++;
            if (id === 0) return Promise.resolve(audioBytes([1]));
            return new Promise<Response>((resolve) => {
                setTimeout(() => resolve(new Response('voice err', {status: 404})), 5);
            });
        });
        const emittedBeforeFail: number[] = [];
        await expect(synthesizeEdgeTts(
            `${'First adaptive sentence goes right here to trigger split. '}${'Continuation text '.repeat(9)}`,
            'en-US',
            [],
            undefined,
            {
                sessionStorage: swrStorage,
                onChunk: (chunk) => emittedBeforeFail.push(chunk.index),
            },
        )).rejects.toMatchObject({statusCode: 404});
        expect(emittedBeforeFail).toEqual([0]);
        expect(retrySafetyCalls).toBe(2);
    });
});

describe('Youdao, Google and OpenAI TTS multi-source adapters', () => {
    it('resolves Youdao language specs, chunks text, rejects unsupported/long/bad responses and returns MP3', async () => {
        expect(resolveYoudaoTtsLanguageSpec('')).toMatchObject({paramKey: 'type', paramValue: '2'});
        expect(resolveYoudaoTtsLanguageSpec('auto')).toMatchObject({paramKey: 'type', paramValue: '2'});
        expect(resolveYoudaoTtsLanguageSpec('en-GB')).toMatchObject({paramKey: 'type', paramValue: '1', voice: 'Youdao (UK)'});
        expect(resolveYoudaoTtsLanguageSpec('en-UK')).toMatchObject({paramKey: 'type', paramValue: '1', voice: 'Youdao (UK)'});
        expect(resolveYoudaoTtsLanguageSpec('en-GB-oxendict')).toMatchObject({paramKey: 'type', paramValue: '1', voice: 'Youdao (UK)'});
        expect(resolveYoudaoTtsLanguageSpec('en-UK-test')).toMatchObject({paramKey: 'type', paramValue: '1', voice: 'Youdao (UK)'});
        expect(resolveYoudaoTtsLanguageSpec('en-AU')).toMatchObject({paramKey: 'type', paramValue: '2'});
        expect(resolveYoudaoTtsLanguageSpec('ja-JP')).toMatchObject({paramKey: 'le', paramValue: 'jap'});
        expect(resolveYoudaoTtsLanguageSpec('ko-KR')).toMatchObject({paramKey: 'le', paramValue: 'ko'});
        expect(resolveYoudaoTtsLanguageSpec('fr-FR')).toMatchObject({paramKey: 'le', paramValue: 'fr'});
        expect(resolveYoudaoTtsLanguageSpec('zh-CN')).toMatchObject({paramKey: 'le', paramValue: 'zh'});
        expect(resolveYoudaoTtsLanguageSpec('ru-RU')).toBeNull();
        expect(buildYoudaoTtsUrl('hello', resolveYoudaoTtsLanguageSpec('en-GB')!))
            .toBe('https://dict.youdao.com/dictvoice?audio=hello&type=1');

        const aborted = new AbortController();
        aborted.abort();
        await expect(synthesizeYoudaoTts('hi', 'en-US', aborted.signal)).rejects.toMatchObject({name: 'AbortError'});
        await expect(synthesizeYoudaoTts('   ', 'en-US')).rejects.toThrow('为空');
        await expect(synthesizeYoudaoTts('привет', 'ru-RU')).rejects.toMatchObject({code: 'tts-language-unsupported'});
        await expect(synthesizeYoudaoTts('a'.repeat(601), 'en-US')).rejects.toMatchObject({code: 'tts-language-unsupported'});

        let index = 0;
        setRuntimeFetch(async () => audioBytes([++index]));
        const multi = await synthesizeYoudaoTts(`${'hello '.repeat(35)}world`, 'en-GB');
        expect(multi.voice).toBe('Youdao (UK)');
        expect(multi.source).toBe('youdao');
        expect(new Uint8Array(multi.audio)).toEqual(new Uint8Array([1, 2]));

        // Out-of-order Youdao chunks emit strictly in order via onChunk.
        const youdaoDeferred: Array<(res: Response) => void> = [];
        setRuntimeFetch(() => new Promise<Response>((resolve) => { youdaoDeferred.push(resolve); }));
        const youdaoEmitted: Array<{index: number; bytes: number[]}> = [];
        const youdaoStream = synthesizeYoudaoTts(`${'hello '.repeat(35)}world`, 'en-GB', undefined, {
            onChunk: (chunk) => youdaoEmitted.push({index: chunk.index, bytes: Array.from(new Uint8Array(chunk.audio))}),
        });
        await vi.waitFor(() => expect(youdaoDeferred).toHaveLength(2));
        youdaoDeferred[1]!(audioBytes([2]));
        await Promise.resolve();
        expect(youdaoEmitted).toEqual([]);
        youdaoDeferred[0]!(audioBytes([1]));
        const youdaoRes = await youdaoStream;
        expect(youdaoEmitted).toEqual([{index: 0, bytes: [1]}, {index: 1, bytes: [2]}]);
        expect(new Uint8Array(youdaoRes.audio)).toEqual(new Uint8Array([1, 2]));

        setRuntimeFetch(async () => new Response('fail', {status: 503}));
        await expect(synthesizeYoudaoTts('hello', 'en-US')).rejects.toMatchObject({statusCode: 503});

        setRuntimeFetch(async () => new Response('<html>err</html>', {status: 200, headers: {'content-type': 'text/html'}}));
        await expect(synthesizeYoudaoTts('hello', 'en-US')).rejects.toThrow('non-audio');

        setRuntimeFetch(async () => new Response(new Uint8Array(0), {status: 200, headers: {'content-type': 'audio/mpeg'}}));
        await expect(synthesizeYoudaoTts('hello', 'en-US')).rejects.toThrow('empty');

        setRuntimeFetch(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            arrayBuffer: async () => new TextEncoder().encode('<!doctype html>').buffer,
        } as unknown as Response));
        await expect(synthesizeYoudaoTts('hello', 'en-US')).rejects.toThrow('non-audio');

        // Abort mid-flight in Youdao multi-chunk request.
        const abortYoudao = new AbortController();
        setRuntimeFetch((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})), {once: true});
            abortYoudao.abort();
        }));
        await expect(synthesizeYoudaoTts(`${'hello '.repeat(35)}world`, 'en-US', abortYoudao.signal))
            .rejects.toMatchObject({name: 'AbortError'});

        vi.useFakeTimers();
        setRuntimeFetch((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
        }));
        const timedOut = synthesizeYoudaoTts('hello', 'en-US', undefined, {timeoutMs: 50});
        const expectedTimeout = expect(timedOut).rejects.toMatchObject({name: 'TimeoutError'});
        await vi.advanceTimersByTimeAsync(60);
        await expectedTimeout;
    });

    it('normalizes Google TTS languages, splits long text into chunks and validates responses', async () => {
        expect(normalizeGoogleTtsLanguage('auto')).toBe('en');
        expect(normalizeGoogleTtsLanguage('zh-Hans')).toBe('zh-CN');
        expect(normalizeGoogleTtsLanguage('zh-Hant')).toBe('zh-TW');
        expect(normalizeGoogleTtsLanguage('cmn')).toBe('zh-CN');
        expect(normalizeGoogleTtsLanguage('en-UK')).toBe('en-GB');
        expect(normalizeGoogleTtsLanguage('ru-RU')).toBe('ru');
        expect(normalizeGoogleTtsLanguage('12345')).toBe('en');
        expect(buildGoogleTtsUrl('hello', 'en-GB')).toContain('tl=en-GB');
        expect(splitGoogleTtsText('a'.repeat(350)).length).toBe(2);
        expect(() => splitGoogleTtsText('a'.repeat(2_000))).toThrow('too long');

        const aborted = new AbortController();
        aborted.abort();
        await expect(synthesizeGoogleTts('hi', 'en', aborted.signal)).rejects.toMatchObject({name: 'AbortError'});
        await expect(synthesizeGoogleTts('  ', 'en')).rejects.toThrow('为空');

        let calls = 0;
        setRuntimeFetch(async () => audioBytes([++calls, 99]));
        const result = await synthesizeGoogleTts(`${'sentence '.repeat(25)}end.`, 'fr-FR');
        expect(result.source).toBe('google');
        expect(result.voice).toBe('Google TTS');
        expect(new Uint8Array(result.audio)).toEqual(new Uint8Array([1, 99, 2, 99]));

        // Out-of-order Google chunks emit strictly in order via onChunk.
        const googleDeferred: Array<(res: Response) => void> = [];
        setRuntimeFetch(() => new Promise<Response>((resolve) => { googleDeferred.push(resolve); }));
        const googleEmitted: Array<{index: number; bytes: number[]}> = [];
        const googleStream = synthesizeGoogleTts(`${'sentence '.repeat(25)}end.`, 'fr-FR', undefined, {
            onChunk: (chunk) => googleEmitted.push({index: chunk.index, bytes: Array.from(new Uint8Array(chunk.audio))}),
        });
        await vi.waitFor(() => expect(googleDeferred).toHaveLength(2));
        googleDeferred[1]!(audioBytes([2, 88]));
        await Promise.resolve();
        expect(googleEmitted).toEqual([]);
        googleDeferred[0]!(audioBytes([1, 88]));
        const googleRes = await googleStream;
        expect(googleEmitted).toEqual([{index: 0, bytes: [1, 88]}, {index: 1, bytes: [2, 88]}]);
        expect(new Uint8Array(googleRes.audio)).toEqual(new Uint8Array([1, 88, 2, 88]));

        setRuntimeFetch(async () => new Response('blocked', {status: 429}));
        await expect(synthesizeGoogleTts('hi', 'en')).rejects.toMatchObject({statusCode: 429});

        setRuntimeFetch(async () => new Response('<html>captcha</html>', {status: 200, headers: {'content-type': 'text/html'}}));
        await expect(synthesizeGoogleTts('hi', 'en')).rejects.toThrow('non-audio');

        setRuntimeFetch(async () => new Response(new Uint8Array(0), {status: 200, headers: {'content-type': 'audio/mpeg'}}));
        await expect(synthesizeGoogleTts('hi', 'en')).rejects.toThrow('empty');

        setRuntimeFetch(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            arrayBuffer: async () => new TextEncoder().encode('{"err":true}').buffer,
        } as unknown as Response));
        await expect(synthesizeGoogleTts('hi', 'en')).rejects.toThrow('non-audio');

        const abortGoogle = new AbortController();
        setRuntimeFetch((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})), {once: true});
            abortGoogle.abort();
        }));
        await expect(synthesizeGoogleTts(`${'sentence '.repeat(25)}end.`, 'en', abortGoogle.signal))
            .rejects.toMatchObject({name: 'AbortError'});

        vi.useFakeTimers();
        setRuntimeFetch((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
        }));
        const timedOut = synthesizeGoogleTts('hi', 'en', undefined, {timeoutMs: 50});
        const expectedTimeout = expect(timedOut).rejects.toMatchObject({name: 'TimeoutError'});
        await vi.advanceTimersByTimeAsync(60);
        await expectedTimeout;
    });

    it('resolves OpenAI speech & realtime URLs, allows keyless localhost, enforces remote key and sends speed', async () => {
        expect(resolveOpenAiTtsUrl()).toBe('https://api.openai.com/v1/audio/speech');
        expect(resolveOpenAiTtsUrl('https://proxy.example.com/')).toBe('https://proxy.example.com/v1/audio/speech');
        expect(resolveOpenAiTtsUrl('https://proxy.example.com/v1')).toBe('https://proxy.example.com/v1/audio/speech');
        expect(resolveOpenAiTtsUrl('https://proxy.example.com/v1/chat/completions')).toBe('https://proxy.example.com/v1/audio/speech');
        expect(resolveOpenAiTtsUrl('https://proxy.example.com/v1/realtime/client_secrets')).toBe('https://proxy.example.com/v1/audio/speech');
        expect(resolveOpenAiTtsUrl('https://proxy.example.com/custom')).toBe('https://proxy.example.com/custom/v1/audio/speech');
        expect(resolveOpenAiTtsUrl('http://localhost:8880/v1/audio/speech')).toBe('http://localhost:8880/v1/audio/speech');
        expect(() => resolveOpenAiTtsUrl('not a url')).toThrow('无效');
        expect(() => resolveOpenAiTtsUrl('ftp://example.com')).toThrow('HTTP/HTTPS');

        expect(resolveOpenAiRealtimeClientSecretsUrl()).toBe('https://api.openai.com/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('https://proxy.example.com/')).toBe('https://proxy.example.com/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('https://proxy.example.com/v1')).toBe('https://proxy.example.com/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('https://proxy.example.com/v1/chat/completions')).toBe('https://proxy.example.com/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('https://proxy.example.com/v1/realtime')).toBe('https://proxy.example.com/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('https://proxy.example.com/v1/realtime/client_secrets')).toBe('https://proxy.example.com/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('https://proxy.example.com/custom')).toBe('https://proxy.example.com/custom/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('ws://localhost:8880/v1/realtime')).toBe('http://localhost:8880/v1/realtime/client_secrets');
        expect(resolveOpenAiRealtimeClientSecretsUrl('wss://proxy.example.com/v1/realtime?model=foo#bar')).toBe('https://proxy.example.com/v1/realtime/client_secrets');
        expect(() => resolveOpenAiRealtimeClientSecretsUrl('ftp://example.com')).toThrow('HTTP/HTTPS/WS/WSS');

        expect(resolveOpenAiRealtimeWebSocketUrl()).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(resolveOpenAiRealtimeWebSocketUrl('https://proxy.example.com/', 'gpt-realtime-2.1')).toBe('wss://proxy.example.com/v1/realtime?model=gpt-realtime-2.1');
        expect(resolveOpenAiRealtimeWebSocketUrl('http://localhost:8880/v1', 'gpt-realtime-2.1-mini')).toBe('ws://localhost:8880/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(resolveOpenAiRealtimeWebSocketUrl('https://proxy.example.com/v1/chat/completions', 'gpt-realtime-2.1-mini')).toBe('wss://proxy.example.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(resolveOpenAiRealtimeWebSocketUrl('https://proxy.example.com/v1/realtime/client_secrets', 'gpt-realtime-2.1-mini')).toBe('wss://proxy.example.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(resolveOpenAiRealtimeWebSocketUrl('wss://proxy.example.com/v1/realtime?old=1', 'gpt-realtime-2.1-mini')).toBe('wss://proxy.example.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(resolveOpenAiRealtimeWebSocketUrl('https://proxy.example.com/custom', 'gpt-realtime-2.1-mini')).toBe('wss://proxy.example.com/custom/v1/realtime?model=gpt-realtime-2.1-mini');

        expect(isLocalOpenAiTtsEndpoint('http://127.0.0.1:8880/v1/audio/speech')).toBe(true);
        expect(isLocalOpenAiTtsEndpoint('https://api.openai.com/v1/audio/speech')).toBe(false);
        expect(isLocalOpenAiTtsEndpoint('bad')).toBe(false);
        expect(isOpenAiOfficialEndpoint('https://api.openai.com/v1/audio/speech')).toBe(true);
        expect(isOpenAiOfficialEndpoint('wss://api.openai.com/v1/realtime')).toBe(true);
        expect(isOpenAiOfficialEndpoint('https://proxy.example.com/v1/audio/speech')).toBe(false);
        expect(isOpenAiOfficialEndpoint('bad')).toBe(false);

        expect(shouldUseOpenAiRealtimeTransport(undefined, 'gpt-realtime-2.1-mini')).toBe(true);
        expect(shouldUseOpenAiRealtimeTransport(undefined, 'tts-1')).toBe(false);
        expect(shouldUseOpenAiRealtimeTransport('http://localhost:8880/v1/audio/speech', 'gpt-realtime-2.1-mini')).toBe(false);
        expect(shouldUseOpenAiRealtimeTransport('ws://localhost:8880/v1/realtime', 'custom-voice')).toBe(true);
        expect(shouldUseOpenAiRealtimeTransport('https://proxy.example.com/v1/realtime', 'custom-voice')).toBe(true);
        expect(shouldUseOpenAiRealtimeTransport('not a url', 'tts-1')).toBe(false);

        // WAV encoding wraps PCM16 mono chunks and trims trailing odd byte safely.
        const wav = encodePcm16ToWav([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);
        const wavView = new DataView(wav);
        expect(new TextDecoder().decode(new Uint8Array(wav, 0, 4))).toBe('RIFF');
        expect(new TextDecoder().decode(new Uint8Array(wav, 8, 4))).toBe('WAVE');
        expect(wavView.getUint32(24, true)).toBe(24_000);
        expect(wavView.getUint32(40, true)).toBe(4);
        expect(Array.from(new Uint8Array(wav, 44))).toEqual([1, 2, 3, 4]);
        // Exact boundary chunk copy breaks loop cleanly when remaining reaches 0.
        const wavExact = encodePcm16ToWav([new Uint8Array([10, 20]), new Uint8Array([30])]);
        expect(Array.from(new Uint8Array(wavExact, 44))).toEqual([10, 20]);

        const aborted = new AbortController();
        aborted.abort();
        await expect(synthesizeOpenAiTts('hi', {apiKey: 'k'}, aborted.signal)).rejects.toMatchObject({name: 'AbortError'});
        await expect(synthesizeOpenAiTts('   ', {apiKey: 'k'})).rejects.toThrow('为空');
        await expect(synthesizeOpenAiTts('hi', {})).rejects.toMatchObject({code: 'tts-openai-key-missing'});
        await expect(synthesizeOpenAiTts('hi', {model: 'tts-1'})).rejects.toMatchObject({code: 'tts-openai-key-missing'});

        const requests: Array<{url: string; init?: RequestInit}> = [];
        setRuntimeFetch(async (url, init) => {
            requests.push({url: String(url), init});
            return audioBytes([7, 8, 9]);
        });

        // Keyless localhost allowed on compatible /v1/audio/speech!
        const localRes = await synthesizeOpenAiTts('Local server', {
            baseUrl: 'http://localhost:8880',
            model: 'tts-1',
            voice: 'nova',
            rate: 1.5,
            customHeaders: {'X-Test': 'ok', ' ': 'skip'},
        });
        expect(localRes.voice).toBe('OpenAI · nova');
        expect(localRes.source).toBe('openai');
        expect(localRes.contentType).toBe('audio/mpeg');
        expect(requests[0]?.url).toBe('http://localhost:8880/v1/audio/speech');
        expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
            model: 'tts-1',
            input: 'Local server',
            voice: 'nova',
            speed: 1.5,
            response_format: 'mp3',
        });

        // Remote compatible speech with key sends Authorization Bearer.
        await synthesizeOpenAiTts('Cloud', {apiKey: 'sk-test', model: 'tts-1'});
        expect((requests[1]?.init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');

        setRuntimeFetch(async () => new Response('err', {status: 401}));
        await expect(synthesizeOpenAiTts('Cloud', {apiKey: 'sk-bad', model: 'tts-1'})).rejects.toMatchObject({statusCode: 401});

        setRuntimeFetch(async () => new Response('{}', {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(synthesizeOpenAiTts('Cloud', {apiKey: 'sk-ok', model: 'tts-1'})).rejects.toThrow('non-audio');

        setRuntimeFetch(async () => new Response(new Uint8Array(0), {status: 200, headers: {'content-type': 'audio/mpeg'}}));
        await expect(synthesizeOpenAiTts('Cloud', {apiKey: 'sk-ok', model: 'tts-1'})).rejects.toThrow('empty');

        setRuntimeFetch(async () => new Response('<html>err</html>', {status: 200, headers: {'content-type': 'audio/mpeg'}}));
        await expect(synthesizeOpenAiTts('Cloud', {apiKey: 'sk-ok', model: 'tts-1'})).rejects.toThrow('non-audio');

        vi.useFakeTimers();
        setRuntimeFetch((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
        }));
        const timedOut = synthesizeOpenAiTts('Cloud', {apiKey: 'sk-ok', model: 'tts-1', timeoutMs: 50});
        const expectedTimeout = expect(timedOut).rejects.toMatchObject({name: 'TimeoutError'});
        await vi.advanceTimersByTimeAsync(60);
        await expectedTimeout;
    });

    it('synthesizes OpenAI Realtime TTS over WebSocket, handles fallback for retired official models, and enforces errors/timeouts', async () => {
        class FakeRealtimeSocket implements OpenAiRealtimeSocket {
            readonly sent: string[] = [];
            closed = false;
            throwOnSend = false;
            throwOnClose = false;
            private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

            send(data: string): void {
                if (this.throwOnSend) throw new Error('send boom');
                this.sent.push(data);
            }

            close(): void {
                this.closed = true;
                if (this.throwOnClose) throw new Error('close boom');
            }

            addEventListener(type: string, listener: (...args: never[]) => void): void {
                if (!this.listeners.has(type)) this.listeners.set(type, new Set());
                this.listeners.get(type)!.add(listener as (...args: unknown[]) => void);
            }

            removeEventListener(type: string, listener: (...args: never[]) => void): void {
                this.listeners.get(type)?.delete(listener as (...args: unknown[]) => void);
            }

            emit(type: string, event?: unknown): void {
                for (const listener of [...(this.listeners.get(type) ?? [])]) {
                    listener(event);
                }
            }
        }

        const pcmChunkBase64 = btoa(String.fromCharCode(1, 0, 2, 0));
        // Exercise both native Uint8Array.fromBase64 fast path and atob fallback path.
        const originalFromBase64 = (Uint8Array as unknown as {fromBase64?: unknown}).fromBase64;
        const fakeFromBase64 = vi.fn((value: string) => {
            const bin = atob(value);
            return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
        });
        Object.defineProperty(Uint8Array, 'fromBase64', {value: fakeFromBase64, configurable: true, writable: true});
        try {
            const wsNative = new FakeRealtimeSocket();
            setRuntimeFetch(async () => new Response(JSON.stringify({value: 'ek_native_b64'}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            }));
            const nativeRes = await synthesizeOpenAiTts('Fast base64', {
                apiKey: 'sk-rt',
                webSocketFactory: () => {
                    queueMicrotask(() => {
                        wsNative.emit('open');
                        wsNative.emit('message', {data: JSON.stringify({type: 'response.output_audio.delta', delta: pcmChunkBase64})});
                        wsNative.emit('message', {data: JSON.stringify({type: 'response.done', response: {status: 'completed'}})});
                    });
                    return wsNative;
                },
            });
            expect(nativeRes.contentType).toBe('audio/wav');
            expect(fakeFromBase64).toHaveBeenCalledWith(pcmChunkBase64);
        } finally {
            Object.defineProperty(Uint8Array, 'fromBase64', {value: undefined, configurable: true, writable: true});
        }
        try {
            // 1. Official default Realtime model: client_secrets -> WebSocket -> WAV, mapping non-realtime voice & clamping speed.
        const secretRequests: Array<{url: string; body: Record<string, unknown>; headers: Record<string, string>}> = [];
        setRuntimeFetch(async (url, init) => {
            secretRequests.push({
                url: String(url),
                body: JSON.parse(String(init?.body ?? '{}')),
                headers: (init?.headers ?? {}) as Record<string, string>,
            });
            return new Response(JSON.stringify({value: 'ek_live_secret'}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            });
        });

        let capturedWsUrl = '';
        let capturedProtocols: string[] = [];
        const ws1 = new FakeRealtimeSocket();
        const rtPromise = synthesizeOpenAiTts('Hello world', {
            apiKey: 'sk-realtime',
            voice: 'nova',
            rate: 2.0,
            customHeaders: {'X-Org': 'demo', ' ': 'ignored'},
            webSocketFactory: (url, protocols) => {
                capturedWsUrl = url;
                capturedProtocols = protocols;
                queueMicrotask(() => {
                    ws1.emit('open');
                    ws1.emit('message', {data: JSON.stringify({type: 'session.created'})});
                    ws1.emit('message', {data: 123});
                    ws1.emit('message', {data: 'not-json'});
                    ws1.emit('message', {data: 'null'});
                    ws1.emit('message', {data: JSON.stringify({type: 'response.output_audio.delta', delta: ''})});
                    ws1.emit('message', {data: JSON.stringify({type: 'response.output_audio.delta', delta: pcmChunkBase64})});
                    ws1.emit('message', {data: JSON.stringify({type: 'response.output_audio.done'})});
                    ws1.emit('message', {data: JSON.stringify({type: 'response.done', response: {status: 'completed'}})});
                    ws1.emit('close');
                });
                return ws1;
            },
        });
        const rtAudio = await rtPromise;
        expect(secretRequests[0]?.url).toBe('https://api.openai.com/v1/realtime/client_secrets');
        expect(secretRequests[0]?.headers.Authorization).toBe('Bearer sk-realtime');
        expect(secretRequests[0]?.headers['X-Org']).toBe('demo');
        expect(secretRequests[0]?.body).toMatchObject({
            session: {
                type: 'realtime',
                model: 'gpt-realtime-2.1-mini',
                output_modalities: ['audio'],
                audio: {output: {voice: 'alloy', speed: 1.5, format: {type: 'audio/pcm', rate: 24_000}}},
            },
        });
        expect(capturedWsUrl).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
        expect(capturedProtocols).toEqual(['realtime', 'openai-insecure-api-key.ek_live_secret']);
        expect(ws1.sent.map((frame) => JSON.parse(frame).type)).toEqual([
            'conversation.item.create',
            'response.create',
        ]);
        expect(rtAudio.contentType).toBe('audio/wav');
        expect(rtAudio.voice).toBe('OpenAI · alloy');
        expect(new TextDecoder().decode(new Uint8Array(rtAudio.audio, 0, 4))).toBe('RIFF');
        expect(Array.from(new Uint8Array(rtAudio.audio, 44))).toEqual([1, 0, 2, 0]);

        // 2. Keyless localhost Realtime sends session.update directly, accepts beta audio events & resolves on close after audioDone.
        const wsLocal = new FakeRealtimeSocket();
        wsLocal.throwOnClose = true;
        const localRealtime = await synthesizeOpenAiTts('Local realtime', {
            baseUrl: 'ws://localhost:8880/v1/realtime',
            voice: 'marin',
            webSocketFactory: (_url, protocols) => {
                expect(protocols).toEqual(['realtime']);
                queueMicrotask(() => {
                    wsLocal.emit('open');
                    wsLocal.emit('message', {data: JSON.stringify({type: 'response.audio.delta', delta: pcmChunkBase64})});
                    wsLocal.emit('message', {data: JSON.stringify({type: 'response.audio.done'})});
                    wsLocal.emit('close');
                });
                return wsLocal;
            },
        });
        expect(wsLocal.sent.map((frame) => JSON.parse(frame).type)).toEqual([
            'session.update',
            'conversation.item.create',
            'response.create',
        ]);
        expect(localRealtime.voice).toBe('OpenAI · marin');

        // 3. Official retired speech model (gpt-4o-mini-tts) gets HTTP 404 -> seamlessly falls back to Realtime gpt-realtime-2.1-mini.
        const fallbackUrls: string[] = [];
        setRuntimeFetch(async (url) => {
            const target = String(url);
            fallbackUrls.push(target);
            if (target.endsWith('/audio/speech')) {
                return new Response('model deprecated', {status: 404});
            }
            return new Response(JSON.stringify({client_secret: {value: 'ek_nested'}}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            });
        });
        const wsFallback = new FakeRealtimeSocket();
        const fallbackRes = await synthesizeOpenAiTts('Auto migrate', {
            apiKey: 'sk-old-user',
            model: 'gpt-4o-mini-tts',
            voice: 'cedar',
            webSocketFactory: (url) => {
                expect(url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
                queueMicrotask(() => {
                    wsFallback.emit('open');
                    wsFallback.emit('message', {data: JSON.stringify({type: 'response.output_audio.delta', delta: pcmChunkBase64})});
                    wsFallback.emit('message', {data: JSON.stringify({type: 'response.done', response: {status: 'completed'}})});
                });
                return wsFallback;
            },
        });
        expect(fallbackUrls).toEqual([
            'https://api.openai.com/v1/audio/speech',
            'https://api.openai.com/v1/realtime/client_secrets',
        ]);
        expect(fallbackRes.contentType).toBe('audio/wav');
        expect(fallbackRes.voice).toBe('OpenAI · cedar');

        // Non-official proxy 404 does NOT fall back to Realtime.
        setRuntimeFetch(async () => new Response('not found', {status: 404}));
        await expect(synthesizeOpenAiTts('Proxy 404', {
            apiKey: 'sk-proxy',
            baseUrl: 'https://proxy.example.com/v1',
            model: 'gpt-4o-mini-tts',
        })).rejects.toMatchObject({statusCode: 404});

        // Client secret errors (HTTP status & missing value).
        setRuntimeFetch(async () => new Response('unauthorized', {status: 401}));
        await expect(synthesizeOpenAiTts('Bad key', {apiKey: 'sk-bad'})).rejects.toMatchObject({statusCode: 401});

        setRuntimeFetch(async () => new Response(JSON.stringify({}), {
            status: 200,
            headers: {'content-type': 'application/json'},
        }));
        await expect(synthesizeOpenAiTts('No secret', {apiKey: 'sk-ok'})).rejects.toThrow('invalid client secret');

        // Helper for testing WebSocket runtime error branches cleanly.
        const runWsCase = (drive: (ws: FakeRealtimeSocket) => void, extra: Partial<Parameters<typeof synthesizeOpenAiTts>[1]> = {}, signal?: AbortSignal) => {
            setRuntimeFetch(async () => new Response(JSON.stringify({value: 'ek_case'}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            }));
            return synthesizeOpenAiTts('Test', {
                apiKey: 'sk-ok',
                ...extra,
                webSocketFactory: () => {
                    const ws = new FakeRealtimeSocket();
                    queueMicrotask(() => drive(ws));
                    return ws;
                },
            }, signal);
        };

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'error', error: {code: 'rate_limit_exceeded', message: 'slow down'}})});
        })).rejects.toMatchObject({statusCode: 429, message: 'slow down'});

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'error', error: {type: 'authentication_error', message: 'bad auth'}})});
        })).rejects.toMatchObject({statusCode: 401, message: 'bad auth'});

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'error', error: {}})});
        })).rejects.toThrow('OpenAI Realtime TTS request failed');

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'response.done', response: {status: 'failed', status_details: {error: {message: 'model failed'}}}})});
        })).rejects.toThrow('model failed');

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'response.done', response: {status: 'failed'}})});
        })).rejects.toThrow('OpenAI Realtime TTS response failed');

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'response.done', response: {status: 'cancelled'}})});
        })).rejects.toThrow('cancelled');

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'response.done'})});
        })).rejects.toThrow('empty audio');

        await expect(runWsCase((ws) => {
            ws.emit('message', {data: JSON.stringify({type: 'response.output_audio.delta', delta: '%%%invalid%%%'})});
        })).rejects.toThrow('invalid audio chunk');

        await expect(runWsCase((ws) => {
            ws.emit('error');
        })).rejects.toThrow('WebSocket connection failed');

        await expect(runWsCase((ws) => {
            ws.emit('close');
        })).rejects.toThrow('closed unexpectedly');

        await expect(runWsCase((ws) => {
            ws.throwOnSend = true;
            ws.emit('open');
        })).rejects.toThrow('send boom');

        await expect(runWsCase((ws) => {
            ws.send = () => { throw 'raw send failure'; };
            ws.emit('open');
        })).rejects.toThrow('raw send failure');

        // Abort firing right as client_secrets resolves aborts before opening WebSocket.
        const postSecretAbort = new AbortController();
        setRuntimeFetch(async () => {
            postSecretAbort.abort();
            return new Response(JSON.stringify({value: 'ek_aborted_after_secret'}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            });
        });
        await expect(synthesizeOpenAiTts('Abort before WS', {
            apiKey: 'sk-ok',
            webSocketFactory: () => { throw new Error('should not construct socket'); },
        }, postSecretAbort.signal)).rejects.toMatchObject({name: 'AbortError'});

        // Oversized PCM stream triggers safety cap.
        const bigChunk = btoa('A'.repeat(1_024 * 1_024));
        await expect(runWsCase((ws) => {
            for (let i = 0; i < 25; i++) {
                ws.emit('message', {data: JSON.stringify({type: 'response.output_audio.delta', delta: bigChunk})});
            }
        })).rejects.toThrow('size limit');

        // Abort during active WebSocket rejects with AbortError.
        const midAbort = new AbortController();
        await expect(runWsCase(() => {
            midAbort.abort();
        }, {}, midAbort.signal)).rejects.toMatchObject({name: 'AbortError'});

        // Default global WebSocket factory error when WebSocket is unavailable & success when present.
        const originalWebSocket = globalThis.WebSocket;
        try {
            Object.defineProperty(globalThis, 'WebSocket', {value: undefined, configurable: true, writable: true});
            setRuntimeFetch(async () => new Response(JSON.stringify({value: 'ek_no_ws'}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            }));
            await expect(synthesizeOpenAiTts('No WS', {apiKey: 'sk-ok'})).rejects.toThrow('不支持 WebSocket');

            const fakeCtor = vi.fn().mockImplementation(function (this: unknown) {
                const ws = new FakeRealtimeSocket();
                queueMicrotask(() => {
                    ws.emit('open');
                    ws.emit('message', {data: JSON.stringify({type: 'response.output_audio.delta', delta: pcmChunkBase64})});
                    ws.emit('message', {data: JSON.stringify({type: 'response.done', response: {status: 'completed'}})});
                });
                return ws;
            });
            Object.defineProperty(globalThis, 'WebSocket', {value: fakeCtor, configurable: true, writable: true});
            setRuntimeFetch(async () => new Response(JSON.stringify({value: 'ek_global_ws'}), {
                status: 200,
                headers: {'content-type': 'application/json'},
            }));
            const globalWsRes = await synthesizeOpenAiTts('Global WS', {apiKey: 'sk-ok'});
            expect(globalWsRes.contentType).toBe('audio/wav');
            expect(fakeCtor).toHaveBeenCalledOnce();
        } finally {
            Object.defineProperty(globalThis, 'WebSocket', {value: originalWebSocket, configurable: true, writable: true});
        }

        // Realtime timeout during WebSocket stream rejects with TimeoutError.
        vi.useFakeTimers();
        setRuntimeFetch(async () => new Response(JSON.stringify({value: 'ek_timeout'}), {
            status: 200,
            headers: {'content-type': 'application/json'},
        }));
        const wsTimeoutPromise = synthesizeOpenAiTts('Slow realtime', {
            apiKey: 'sk-ok',
            timeoutMs: 50,
            webSocketFactory: () => new FakeRealtimeSocket(),
        });
        const expectedRtTimeout = expect(wsTimeoutPromise).rejects.toMatchObject({name: 'TimeoutError'});
        await vi.advanceTimersByTimeAsync(60);
        await expectedRtTimeout;
        } finally {
            Object.defineProperty(Uint8Array, 'fromBase64', {value: originalFromBase64, configurable: true, writable: true});
        }
    });
});

describe('Browser speech helper: ranking, cold-start loading and word language inference', () => {
    it('ranks exact-locale neural/preferred voices first and loads voices across cold start', async () => {
        const makeVoice = (name: string, lang: string, isDefault = false): SpeechSynthesisVoice => ({
            name, lang, default: isDefault, localService: true, voiceURI: name,
        });
        expect(selectBrowserSpeechVoice([], 'en-US')).toBeUndefined();
        const voices = [
            makeVoice('Generic US', 'en-US'),
            makeVoice('Microsoft Ava Online (Natural)', 'en-US'),
            makeVoice('Daniel', 'en-GB'),
            makeVoice('Broken', ''),
        ];
        expect(selectBrowserSpeechVoice(voices, 'en-US')?.name).toBe('Microsoft Ava Online (Natural)');
        expect(selectBrowserSpeechVoice(voices, 'en-AU')?.name).toBe('Microsoft Ava Online (Natural)');
        expect(selectBrowserSpeechVoice([makeVoice('Plain', 'en-GB')], 'en-US')?.name).toBe('Plain');
        expect(selectBrowserSpeechVoice([makeVoice('Plain', 'en-US', true)], 'en-US')?.name).toBe('Plain');
        expect(selectBrowserSpeechVoice([makeVoice('Plain', 'fr-FR')], 'de-DE')).toBeUndefined();

        expect(await loadBrowserSpeechVoices(null)).toEqual([]);
        const immediateSynth = {
            getVoices: () => voices,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        };
        expect(await loadBrowserSpeechVoices(immediateSynth)).toHaveLength(4);
        expect(immediateSynth.addEventListener).not.toHaveBeenCalled();

        // Cold start: resolves on voiceschanged and cleans up listener.
        let readyVoices: SpeechSynthesisVoice[] = [];
        let listener: (() => void) | undefined;
        const asyncSynth = {
            getVoices: () => readyVoices,
            addEventListener: vi.fn((_type: string, cb: EventListenerOrEventListenerObject) => { listener = cb as () => void; }),
            removeEventListener: vi.fn(),
        };
        const loading = loadBrowserSpeechVoices(asyncSynth as never, 200);
        readyVoices = [voices[0]!];
        listener?.();
        expect(await loading).toHaveLength(1);
        expect(asyncSynth.removeEventListener).toHaveBeenCalled();

        // Timeout fallback when voiceschanged never fires.
        vi.useFakeTimers();
        const emptySynth = {
            getVoices: () => [],
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        };
        expect(await loadBrowserSpeechVoices(emptySynth as never, 0)).toEqual([]);
        const pendingTimeout = loadBrowserSpeechVoices(emptySynth as never, 50);
        await vi.advanceTimersByTimeAsync(60);
        expect(await pendingTimeout).toEqual([]);
        expect(emptySynth.removeEventListener).toHaveBeenCalled();
    });

    it('infers word speech language from UK/US labels, detected language and scripts', () => {
        expect(inferWordSpeechLanguage('colour', 'UK')).toBe('en-GB');
        expect(inferWordSpeechLanguage('colour', '英')).toBe('en-GB');
        expect(inferWordSpeechLanguage('color', '美')).toBe('en-US');
        expect(inferWordSpeechLanguage('bonjour', undefined, 'fr')).toBe('fr-FR');
        expect(inferWordSpeechLanguage('こんにちは', undefined, 'auto')).toBe('ja-JP');
        expect(inferWordSpeechLanguage('안녕하세요')).toBe('ko-KR');
        expect(inferWordSpeechLanguage('你好')).toBe('zh-CN');
        expect(inferWordSpeechLanguage('привет')).toBe('ru-RU');
        expect(inferWordSpeechLanguage('مرحبا')).toBe('ar-SA');
        expect(inferWordSpeechLanguage('नमस्ते')).toBe('hi-IN');
        expect(inferWordSpeechLanguage('สวัสดี')).toBe('th-TH');
        expect(inferWordSpeechLanguage('hello')).toBe('en-US');
    });
});

describe('Multi-source orchestrator, audio cache, pause/resume/rate controls and local prewarm', () => {
    it('routes across configured online sources with circuit breaker, fallback metadata, cache hits and local-only privacy', async () => {
        const breaker = new TtsCircuitBreaker();
        const cache = new TtsAudioCache();
        const edge = vi.fn(async (): Promise<SelectionTtsAudio> => {
            throw Object.assign(new Error('edge 429'), {statusCode: 429});
        });
        const youdao = vi.fn(async (): Promise<SelectionTtsAudio> => ({
            audio: new Uint8Array([5, 6]).buffer,
            contentType: 'audio/mpeg',
            voice: 'Youdao (US)',
            source: 'youdao',
        }));
        const local = vi.fn(async () => ({
            audio: new Uint8Array([7, 8]).buffer,
            contentType: 'audio/wav' as const,
            voice: 'af_maple',
        }));
        let mode = 'online-first';
        const synthesize = createSelectionTtsSynthesizer({
            getMode: () => mode,
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => [],
            getRate: () => 1.25,
            getOnlineSources: () => ['edge', 'youdao'],
            getExtraVoiceCacheKey: () => 'gpt-4o-mini-tts:alloy',
            synthesizeOnline: async () => { throw new Error('unused'); },
            onlineSynthesizers: {edge, youdao},
            synthesizeLocal: local,
            cache,
            breaker,
        });

        const first = await synthesize('hello', 'en-US', []);
        expect(first).toMatchObject({source: 'youdao', voice: 'Youdao (US)', fallbackFrom: 'edge'});
        expect(edge).toHaveBeenCalledOnce();
        expect(youdao).toHaveBeenCalledOnce();

        // Fallback response was NOT cached to avoid cache poisoning; next call skips cooled edge directly to youdao (now primary -> cached!).
        const second = await synthesize('hello', 'en-US', []);
        expect(second).toMatchObject({source: 'youdao'});
        expect(second.fallbackFrom).toBeUndefined();
        expect(edge).toHaveBeenCalledOnce();
        expect(youdao).toHaveBeenCalledTimes(2);

        // Third identical request hits LRU cache (0 additional network calls!).
        const cached = await synthesize('hello', 'en-US', []);
        expect(cached).toMatchObject({source: 'youdao', cached: true});
        expect(youdao).toHaveBeenCalledTimes(2);

        // modeOverride='local-only' forces Kokoro even while config mode is 'online-first' (for settings voice preview!).
        const previewLocal = await synthesize('hello', 'en-US', [], undefined, 1.25, 'local-only');
        expect(previewLocal).toMatchObject({source: 'local', voice: 'af_maple'});
        expect(local).toHaveBeenCalledWith('hello', 'en-US', 'auto', expect.any(AbortSignal), 1.25);

        // Local-only mode never touches online sources and forwards rate.
        mode = 'local-only';
        const localOnly = await synthesize('local phrase', 'en-US', []);
        expect(localOnly).toMatchObject({source: 'local', voice: 'af_maple'});

        // Local-first falls back to online chain on local synthesis crash.
        mode = 'local-first';
        local.mockRejectedValueOnce(new Error('worker boom'));
        const localFirstFallback = await synthesize('fallback text', 'en-US', []);
        expect(localFirstFallback).toMatchObject({source: 'youdao', fallbackFrom: 'local'});

        // Rate-agnostic cache key: when all configured online sources are google/youdao, changing speed hits cache in 0 ms.
        const clientRateCache = new TtsAudioCache();
        const googleOnly = vi.fn(async (): Promise<SelectionTtsAudio> => ({
            audio: new Uint8Array([3, 4]).buffer,
            contentType: 'audio/mpeg',
            voice: 'Google TTS',
            source: 'google',
        }));
        const youdaoOnly = vi.fn(async (): Promise<SelectionTtsAudio> => ({
            audio: new Uint8Array([5, 6]).buffer,
            contentType: 'audio/mpeg',
            voice: 'Youdao (US)',
            source: 'youdao',
        }));
        const rateAgnosticSynth = createSelectionTtsSynthesizer({
            getMode: () => 'online-only',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => [],
            getOnlineSources: () => ['google', 'youdao'],
            onlineSynthesizers: {google: googleOnly, youdao: youdaoOnly},
            synthesizeLocal: local,
            cache: clientRateCache,
        });
        expect(await rateAgnosticSynth('speed test', 'en-US', [], undefined, 0.75)).toMatchObject({source: 'google'});
        expect(await rateAgnosticSynth('speed test', 'en-US', [], undefined, 1.5)).toMatchObject({source: 'google', cached: true});
        expect(googleOnly).toHaveBeenCalledOnce();
    });

    it('supports pause, resume, setRate and rate validation across background handler, offscreen adapter, router and player', async () => {
        class FakeAudio implements SelectionAudioPort {
            currentTime: number | undefined = 1;
            duration: number | undefined = 10;
            playbackRate = 1;
            paused = false;
            preload = '';
            src = '';
            onended: ((event: Event) => void) | null = null;
            onerror: ((event: Event | string) => void) | null = null;
            pause = vi.fn(() => { this.paused = true; });
            load = vi.fn();
            play = vi.fn(async () => { this.paused = false; });
            removeAttribute = vi.fn();
        }

        const audioInstance = new FakeAudio();
        const player = createSelectionTtsPlayer({
            createAudio: () => audioInstance,
            decodeBase64: () => new Uint8Array([1, 2]),
            createObjectUrl: () => 'blob:1',
            revokeObjectUrl: vi.fn(),
            notify: vi.fn(),
            notifyProgress: vi.fn(),
        });

        expect(() => parseSelectionTtsPlaybackRequest({sourceUrl: 'https://a', tabId: 1, clientRequestId: 'r', rate: 5})).toThrow('rate');
        expect(parseSelectionTtsPlaybackRequest({sourceUrl: 'https://a', tabId: 1, clientRequestId: 'r', rate: 1.5}).rate).toBe(1.5);

        await player.play({audioBase64: 'AQI=', text: 'Hello world', rate: 1.25, tabId: 1, clientRequestId: 'req-1'});
        expect(audioInstance.playbackRate).toBe(1.25);
        expect(player.pause({tabId: 1, clientRequestId: 'other'})).toBe(false);
        expect(player.pause({tabId: 1, clientRequestId: 'req-1'})).toBe(true);
        expect(audioInstance.pause).toHaveBeenCalledOnce();
        expect(await player.resume({tabId: 1, clientRequestId: 'other'})).toBe(false);
        expect(await player.resume({tabId: 1, clientRequestId: 'req-1'})).toBe(true);
        expect(audioInstance.play).toHaveBeenCalledTimes(2);

        // Pause arriving while resume() awaits play() invalidates stale resume.
        let finishResumePlay!: () => void;
        audioInstance.play.mockImplementationOnce(() => new Promise<void>((resolve) => { finishResumePlay = resolve; }));
        const racingResume = player.resume({tabId: 1, clientRequestId: 'req-1'});
        expect(player.pause({tabId: 1, clientRequestId: 'req-1'})).toBe(true);
        finishResumePlay();
        expect(await racingResume).toBe(false);

        expect(player.setRate({tabId: 1, clientRequestId: 'other', rate: 1.5})).toBe(false);
        expect(player.setRate({tabId: 1, clientRequestId: 'req-1', rate: 1.5})).toBe(true);
        expect(audioInstance.playbackRate).toBe(1.5);
        expect(() => player.setRate({tabId: 1, clientRequestId: 'req-1', rate: 9})).toThrow('rate');
        player.dispose();

        // Offscreen router + adapter + background handler round-trip.
        const listener = createOffscreenMessageListener({
            runtimeId: 'ext-1',
            translate: vi.fn(),
            recognizeImage: vi.fn(),
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            ttsPlayer: {
                play: vi.fn(async () => undefined),
                stop: vi.fn(() => true),
                seek: vi.fn(() => true),
                pause: vi.fn(() => true),
                resume: vi.fn(async () => true),
                setRate: vi.fn(() => true),
            },
        } as never);
        const send = vi.fn((message: unknown) => new Promise((resolve) => {
            listener({...(message as Record<string, unknown>), target: 'offscreen'}, {id: 'ext-1'}, resolve);
        }));
        const adapter = createSelectionTtsOffscreenAdapter({
            send,
            sendIfPresent: send,
        } as never);
        expect(await adapter.pause({tabId: 1, clientRequestId: 'r1'})).toBe(true);
        expect(await adapter.resume({tabId: 1, clientRequestId: 'r1'})).toBe(true);
        expect(await adapter.setRate({tabId: 1, clientRequestId: 'r1'}, 1.5)).toBe(true);

        // Background handlers route pause/resume/setRate, prevent rate² double scaling, and enforce local-only on Google TTS.
        const playWithOffscreen = vi.fn<(request: unknown, signal?: AbortSignal) => Promise<void>>(async () => undefined);
        let currentMode = 'online-first';
        const synthMock = vi.fn(async () => ({
            audio: new Uint8Array([1, 2, 3]).buffer,
            contentType: 'audio/mpeg',
            voice: 'Youdao (US)',
            source: 'youdao' as const,
            cached: true,
            fallbackFrom: 'edge' as const,
        }));
        const handlers = createSelectionTtsBackgroundHandlers({
            getPreferredVoices: () => [],
            getMode: () => currentMode,
            getDefaultRate: () => 1.25,
            synthesize: synthMock,
            playWithOffscreen,
            stopWithOffscreen: vi.fn(async () => undefined),
            seekWithOffscreen: vi.fn(async () => true),
            pauseWithOffscreen: adapter.pause,
            resumeWithOffscreen: adapter.resume,
            setRateWithOffscreen: adapter.setRate,
            sendTabMessage: vi.fn(async () => undefined),
        });
        const router = createBackgroundMessageRouter(handlers as never);
        const sender = {sender: {tab: {id: 1}}};
        // Youdao does not bake speed into audio, so playWithOffscreen receives rate=1.5 and response reports synthesizedRate=1.
        await expect(router.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'hi', clientRequestId: 'r1', rate: 1.5}, sender))
            .resolves.toMatchObject({handled: true, response: {success: true, source: 'youdao', cached: true, fallbackFrom: 'edge', synthesizedRate: 1}});
        expect(playWithOffscreen).toHaveBeenLastCalledWith(expect.objectContaining({rate: 1.5}), expect.any(AbortSignal));

        // Edge already bakes speed into SSML waveform, so playWithOffscreen omits rate (no rate²!) and reports synthesizedRate=1.5.
        synthMock.mockResolvedValueOnce({
            audio: new Uint8Array([1, 2, 3]).buffer,
            contentType: 'audio/mpeg',
            voice: 'en-US-AvaMultilingualNeural',
            source: 'edge',
        } as never);
        await expect(router.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'hi', clientRequestId: 'r2', rate: 1.5}, sender))
            .resolves.toMatchObject({handled: true, response: {success: true, source: 'edge', synthesizedRate: 1.5}});
        expect((playWithOffscreen.mock.calls.at(-1)?.[0] as Record<string, unknown>).rate).toBeUndefined();

        // Extension page preview can pass modeOverride='local-only', while content tab cannot.
        await router.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'hi', clientRequestId: 'r-ext', modeOverride: 'local-only'}, {sender: {url: 'chrome-extension://ext/options.html'}});
        expect(synthMock).toHaveBeenLastCalledWith('hi', 'en-US', [], expect.any(AbortSignal), undefined, 'local-only');

        // Defense-in-depth: Google TTS handler refuses network calls when mode is local-only.
        currentMode = 'local-only';
        await expect(router.dispatch({type: 'selectionTtsGoogle', text: 'private', clientRequestId: 'r-priv'}, sender))
            .resolves.toEqual({handled: true, response: {success: false, error: '当前处于仅本地朗读模式'}});

        await expect(router.dispatch({type: SELECTION_TTS_PAUSE_MESSAGE_TYPE, clientRequestId: 'r1'}, sender))
            .resolves.toEqual({handled: true, response: {success: true}});
        await expect(router.dispatch({type: SELECTION_TTS_RESUME_MESSAGE_TYPE, clientRequestId: 'r1'}, sender))
            .resolves.toEqual({handled: true, response: {success: true}});
        await expect(router.dispatch({type: SELECTION_TTS_SET_RATE_MESSAGE_TYPE, clientRequestId: 'r1', rate: 1.5}, sender))
            .resolves.toEqual({handled: true, response: {success: true}});
        await expect(router.dispatch({type: SELECTION_TTS_SET_RATE_MESSAGE_TYPE, clientRequestId: 'r1', rate: 5}, sender))
            .rejects.toThrow('0.25 到 4.0');
        await expect(router.dispatch({type: SELECTION_TTS_SET_RATE_MESSAGE_TYPE, clientRequestId: 'r1'}, sender))
            .rejects.toThrow('0.25 到 4.0');
        await expect(router.dispatch({type: SELECTION_TTS_PAUSE_MESSAGE_TYPE, clientRequestId: 'r1'}, {})).resolves.toEqual({handled: true, response: {success: false}});
        await expect(router.dispatch({type: SELECTION_TTS_RESUME_MESSAGE_TYPE, clientRequestId: 'r1'}, {})).resolves.toEqual({handled: true, response: {success: false}});
        await expect(router.dispatch({type: SELECTION_TTS_SET_RATE_MESSAGE_TYPE, clientRequestId: 'r1', rate: 1.5}, {})).resolves.toEqual({handled: true, response: {success: false}});

        // Offscreen adapter error branches & retry-after propagation.
        const failingAdapter = createSelectionTtsOffscreenAdapter({
            send: vi.fn(async () => ({success: false, error: 'boom'})),
            sendIfPresent: vi.fn(async () => ({success: false, error: 'control failed'})),
        } as never);
        await expect(failingAdapter.pause({tabId: 1, clientRequestId: 'r1'})).rejects.toThrow('control failed');
        await expect(failingAdapter.resume({tabId: 1, clientRequestId: 'r1'})).rejects.toThrow('control failed');
        await expect(failingAdapter.setRate({tabId: 1, clientRequestId: 'r1'}, 1.2)).rejects.toThrow('control failed');
        const emptyAdapter = createSelectionTtsOffscreenAdapter({
            send: vi.fn(async () => ({success: false})),
            sendIfPresent: vi.fn(async () => ({success: false})),
        } as never);
        await expect(emptyAdapter.pause({tabId: 1, clientRequestId: 'r1'})).rejects.toThrow('语音暂停失败');
        await expect(emptyAdapter.resume({tabId: 1, clientRequestId: 'r1'})).rejects.toThrow('语音继续失败');
        await expect(emptyAdapter.setRate({tabId: 1, clientRequestId: 'r1'}, 1.2)).rejects.toThrow('语音倍速设置失败');
        setRuntimeFetch(async () => new Response('rate limited', {status: 429, headers: {'retry-after': '2'}}));
        await expect(emptyAdapter.fetchPageAudio('https://example.test/g', new AbortController().signal))
            .rejects.toMatchObject({statusCode: 429, retryAfterMs: 2_000});

        // Local TTS offscreen adapter forwards speed cleanly and handles prepare/status/remove failures.
        const localSend = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({success: true, audioBase64: 'AQI=', voice: 'af_maple'}));
        const localAdapter = createLocalTtsOffscreenAdapter({send: localSend, sendIfPresent: localSend} as never);
        await localAdapter.synthesize('hi', 'en-US', 'auto', undefined, 1.5);
        expect(localSend).toHaveBeenCalledWith(expect.objectContaining({type: 'LOCAL_TTS_SYNTHESIZE', speed: 1.5}), expect.any(Object));
        localSend.mockResolvedValueOnce({success: true, warm: false});
        await expect(localAdapter.prepare()).resolves.toMatchObject({success: true, warm: false});
        localSend.mockResolvedValueOnce({success: false, error: ''});
        await expect(localAdapter.prepare()).rejects.toThrow('下载失败');
        localSend.mockResolvedValueOnce({success: true, models: []});
        await expect(localAdapter.status()).resolves.toMatchObject({success: true});
        localSend.mockResolvedValueOnce({success: false, error: ''});
        await expect(localAdapter.status()).rejects.toThrow('无法读取');
        localSend.mockResolvedValueOnce({success: true});
        await expect(localAdapter.remove()).resolves.toBeUndefined();
        localSend.mockResolvedValueOnce({success: false, error: ''});
        await expect(localAdapter.remove()).rejects.toThrow('清除失败');
    });

    it('covers remaining edge branches across services, synthesizer, browser speech, local prewarm and background runtime', async () => {
        // Edge policy & OpenAI non-audio sniffing + char splitting edge cases.
        expect(edgeTtsVoiceCandidatesForLanguage('')).toContain('en-US-AvaMultilingualNeural');
        expect(splitTtsTextByChars('😀😀', 1, 4, () => new Error('too long'))).toEqual(['😀', '😀']);
        expect(normalizeGoogleTtsLanguage('')).toBe('en');
        expect(normalizeGoogleTtsLanguage('---')).toBe('en');
        setRuntimeFetch(async () => new Response('{"error":"bad"}', {status: 200, headers: {'content-type': 'application/octet-stream'}}));
        await expect(synthesizeOpenAiTts('hi', {apiKey: 'sk-test', model: 'tts-1'})).rejects.toThrow('non-audio');
        const abortOpenAi = new AbortController();
        setRuntimeFetch((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true});
            abortOpenAi.abort();
        }));
        await expect(synthesizeOpenAiTts('hi', {apiKey: 'sk-test', model: 'tts-1'}, abortOpenAi.signal)).rejects.toMatchObject({name: 'AbortError'});
        // OpenAI with missing content-type header still succeeds for valid binary audio.
        setRuntimeFetch(async () => ({
            ok: true,
            status: 200,
            headers: new Headers(),
            arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        } as unknown as Response));
        await expect(synthesizeOpenAiTts('hi', {apiKey: 'sk-test', model: 'tts-1'})).resolves.toMatchObject({source: 'openai'});
        // Google & Youdao concurrent multi-chunk failures exercise hasError=true on 2nd worker.
        setRuntimeFetch(async () => new Response('err', {status: 500}));
        await expect(synthesizeGoogleTts(`${'sentence '.repeat(25)}end.`, 'en', undefined, {concurrency: 2})).rejects.toMatchObject({statusCode: 500});
        await expect(synthesizeYoudaoTts(`${'hello '.repeat(35)}world`, 'en-US', undefined, {concurrency: 2})).rejects.toMatchObject({statusCode: 500});
        // Synthesizer cache with default rate/extraKey + local-first success with timings + source defaulting.
        const minimalCache = new TtsAudioCache();
        const minimalSynth = createSelectionTtsSynthesizer({
            getMode: () => 'local-first',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => [],
            onlineSynthesizers: {edge: async () => ({audio: new Uint8Array([1]).buffer, contentType: 'audio/mpeg', voice: 'e'})},
            synthesizeLocal: async () => ({audio: new Uint8Array([2]).buffer, contentType: 'audio/wav', voice: 'af_maple', timings: [{startChar: 0, endChar: 2, startTime: 0, endTime: 1}]}),
            cache: minimalCache,
        });
        await expect(minimalSynth('hi', 'en-US', [])).resolves.toMatchObject({source: 'local', timings: [{startChar: 0, endChar: 2, startTime: 0, endTime: 1}]});
        await expect(minimalSynth('hi', 'en-US', [], undefined, undefined, 'online-only')).resolves.toMatchObject({source: 'edge'});
        const legacyCacheSynth = createSelectionTtsSynthesizer({
            getMode: () => 'local-first',
            getLocalVoice: () => '',
            getOnlineVoices: () => [],
            synthesizeOnline: async () => ({audio: new Uint8Array([1]).buffer, contentType: 'audio/mpeg', voice: 'legacy'}),
            synthesizeLocal: async () => { throw new Error('local fail'); },
            cache: new TtsAudioCache(),
        });
        await expect(legacyCacheSynth('hi', 'en-US', [])).resolves.toEqual({audio: new Uint8Array([1]).buffer, contentType: 'audio/mpeg', voice: 'legacy'});
        // Youdao chunk overflow with maxChars bypassed via chunk count.
        await expect(synthesizeYoudaoTts(`${'a'.repeat(199)}😀`.repeat(3) + 'z', 'en-US')).rejects.toMatchObject({code: 'tts-language-unsupported'});

        // Browser speech edge cases (duplicate voiceschanged firing, empty word, unrecognized label).
        const listeners: Array<() => void> = [];
        const dupSynth = {
            getVoices: () => [],
            addEventListener: (_t: string, cb: EventListenerOrEventListenerObject) => { listeners.push(cb as () => void); },
            removeEventListener: vi.fn(),
        };
        const dupPromise = loadBrowserSpeechVoices(dupSynth as never, 50);
        listeners[0]?.();
        listeners[0]?.();
        expect(await dupPromise).toEqual([]);
        expect(inferWordSpeechLanguage('', 'other', '')).toBe('en-US');

        // Synthesizer edge branches: fallback to synthesizeOnline when no configured onlineSynthesizers match, abort mid-chain, single-source error, online-first -> local fallback.
        const fallbackOnline = vi.fn(async () => ({audio: new Uint8Array([1]).buffer, contentType: 'audio/mpeg', voice: 'v'}));
        const noMatchSynth = createSelectionTtsSynthesizer({
            getMode: () => 'online-only',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => [],
            getOnlineSources: () => ['edge'],
            synthesizeOnline: fallbackOnline,
            onlineSynthesizers: {youdao: async () => ({audio: new Uint8Array([2]).buffer, contentType: 'audio/mpeg', voice: 'y'})},
            synthesizeLocal: async () => ({audio: new Uint8Array([3]).buffer, contentType: 'audio/wav', voice: 'af_maple'}),
        });
        await expect(noMatchSynth('hi', 'en-US', [])).resolves.toMatchObject({voice: 'v'});
        await expect(noMatchSynth('hi', 'en-US', [], undefined, 1.5)).resolves.toMatchObject({voice: 'v'});

        const singleFail = createSelectionTtsSynthesizer({
            getMode: () => 'online-first',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => [],
            getOnlineSources: () => ['youdao'],
            synthesizeOnline: fallbackOnline,
            onlineSynthesizers: {youdao: async () => { throw new Error('youdao down'); }},
            synthesizeLocal: async () => ({audio: new Uint8Array([3]).buffer, contentType: 'audio/wav', voice: 'af_maple'}),
        });
        await expect(singleFail('hi', 'en-US', [])).resolves.toMatchObject({source: 'local', fallbackFrom: 'youdao'});

        const abortController = new AbortController();
        const breaker = new TtsCircuitBreaker();
        const abortSynth = createSelectionTtsSynthesizer({
            getMode: () => 'online-only',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => [],
            getOnlineSources: () => ['edge'],
            synthesizeOnline: fallbackOnline,
            onlineSynthesizers: {
                edge: async () => {
                    abortController.abort();
                    throw Object.assign(new Error('aborted'), {name: 'AbortError'});
                },
            },
            synthesizeLocal: async () => ({audio: new Uint8Array([3]).buffer, contentType: 'audio/wav', voice: 'af_maple'}),
            breaker,
        });
        await expect(abortSynth('hi', 'en-US', [], abortController.signal)).rejects.toMatchObject({name: 'AbortError'});

        const multiFail = createSelectionTtsSynthesizer({
            getMode: () => 'online-only',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => [],
            getOnlineSources: () => ['edge', 'youdao'],
            synthesizeOnline: fallbackOnline,
            onlineSynthesizers: {
                edge: async () => { throw new Error('edge err'); },
                youdao: async () => { throw 'youdao err'; },
            },
            synthesizeLocal: async () => ({audio: new Uint8Array([3]).buffer, contentType: 'audio/wav', voice: 'af_maple'}),
        });
        await expect(multiFail('hi', 'en-US', [])).rejects.toThrow('在线 TTS 多源均不可用');

        // Local TTS keepWarm=true + sessionGpuUnavailable + speed clamping.
        vi.resetModules();
        const fakeWorkers: Array<{postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; onmessage: ((e: MessageEvent) => void) | null; onerror: ((e: ErrorEvent) => void) | null}> = [];
        class PrewarmFakeWorker {
            onmessage: ((e: MessageEvent) => void) | null = null;
            onerror: ((e: ErrorEvent) => void) | null = null;
            postMessage = vi.fn();
            terminate = vi.fn();
            constructor() { fakeWorkers.push(this); }
        }
        vi.doMock('@/src/features/local-tts/offscreen/modelCache', () => ({
            cacheLocalTtsModelFiles: vi.fn(async () => undefined),
            isLocalTtsModelCached: vi.fn(async () => true),
            removeLocalTtsModelFiles: vi.fn(async () => undefined),
        }));
        vi.stubGlobal('Worker', PrewarmFakeWorker);
        vi.stubGlobal('window', {location: {href: 'chrome-extension://test/offscreen.html'}, setTimeout, clearTimeout});
        const localOwner = await import('@/src/features/local-tts/offscreen/tts');
        try {
            const warmPromise = localOwner.prepareLocalTtsModel(true);
            await vi.waitFor(() => expect(fakeWorkers[0]?.postMessage).toHaveBeenCalled());
            fakeWorkers[0]!.onmessage?.({data: {requestId: fakeWorkers[0]!.postMessage.mock.calls[0]![0].requestId, success: true, backend: 'wasm'}} as MessageEvent);
            await expect(warmPromise).resolves.toMatchObject({warm: true, backend: 'wasm'});

            // Trigger GPU fallback on synthesis #1, then confirm synthesis #2 goes straight to device: 'wasm' with clamped speed.
            const s1 = localOwner.synthesizeLocalTts('hello', 'en-US', 'auto', undefined, 1.5);
            await vi.waitFor(() => expect(fakeWorkers[0]!.postMessage).toHaveBeenCalledTimes(2));
            fakeWorkers[0]!.onmessage?.({data: {requestId: fakeWorkers[0]!.postMessage.mock.calls[1]![0].requestId, success: false, retryWithCpu: true, error: 'gpu fail'}} as MessageEvent);
            await vi.waitFor(() => expect(fakeWorkers[1]?.postMessage).toHaveBeenCalled());
            expect(fakeWorkers[1]!.postMessage.mock.calls[0]![0]).toMatchObject({device: 'wasm', speed: 1.5});
            fakeWorkers[1]!.onmessage?.({data: {requestId: fakeWorkers[1]!.postMessage.mock.calls[0]![0].requestId, success: true, audio: new ArrayBuffer(4), backend: 'wasm'}} as MessageEvent);
            await expect(s1).resolves.toMatchObject({backend: 'wasm'});

            const s2 = localOwner.synthesizeLocalTts('again', 'en-US', 'auto', undefined, Number.NaN);
            await vi.waitFor(() => expect(fakeWorkers[1]!.postMessage).toHaveBeenCalledTimes(2));
            expect(fakeWorkers[1]!.postMessage.mock.calls[1]![0]).toMatchObject({device: 'wasm', speed: 1});
            fakeWorkers[1]!.onmessage?.({data: {requestId: fakeWorkers[1]!.postMessage.mock.calls[1]![0].requestId, success: true, audio: new ArrayBuffer(4), backend: 'wasm'}} as MessageEvent);
            await expect(s2).resolves.toMatchObject({backend: 'wasm'});

            // prepareLocalTtsModel(true) when worker dies (worker === null in finally).
            const dyingWarm = localOwner.prepareLocalTtsModel(true);
            await vi.waitFor(() => expect(fakeWorkers[1]!.postMessage).toHaveBeenCalledTimes(3));
            fakeWorkers[1]!.onerror?.({message: 'dead'} as ErrorEvent);
            await expect(dyingWarm).rejects.toThrow('dead');
        } finally {
            localOwner.disposeLocalTtsWorker();
            vi.doUnmock('@/src/features/local-tts/offscreen/modelCache');
        }

        // Background selectionTtsRuntime composition coverage.
        vi.resetModules();
        const sendTabMessage = vi.fn(async () => undefined);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const edgeMock = vi.fn(async () => ({audio: new Uint8Array([1]).buffer, contentType: 'audio/mpeg', voice: 'edge-v', source: 'edge' as const}));
        const youdaoMock = vi.fn(async () => ({audio: new Uint8Array([2]).buffer, contentType: 'audio/mpeg', voice: 'youdao-v', source: 'youdao' as const}));
        const googleMock = vi.fn(async () => ({audio: new Uint8Array([3]).buffer, contentType: 'audio/mpeg', voice: 'google-v', source: 'google' as const}));
        const openAiMock = vi.fn(async () => ({audio: new Uint8Array([4]).buffer, contentType: 'audio/mpeg', voice: 'openai-v', source: 'openai' as const}));
        const localMock = vi.fn(async () => ({audio: new Uint8Array([5]).buffer, contentType: 'audio/wav' as const, voice: 'af_maple'}));
        const offscreenPlayMock = vi.fn(async (): Promise<void> => { throw new Error('no offscreen'); });
        const mockConfig = {
            selectionTtsMode: 'online-first',
            selectionTtsLocalVoice: 'auto',
            selectionTtsVoices: ['en-US-AvaMultilingualNeural'],
            selectionTtsRate: 1.25,
            selectionTtsOnlineSources: ['edge', 'youdao', 'google', 'openai'],
            selectionTtsOpenAiModel: 'gpt-4o-mini-tts',
            selectionTtsOpenAiVoice: 'alloy',
            proxy: {openai: ''},
            token: {openai: 'sk-123'},
            apiKeys: {},
        };
        vi.doMock('webextension-polyfill', () => ({
            default: {
                runtime: {id: 'rt-1', getURL: (path: string) => `chrome-extension://rt-1${path}`},
                tabs: {sendMessage: sendTabMessage},
            },
        }));
        vi.doMock('@/src/services/config/store', () => ({config: mockConfig, configReady: Promise.resolve()}));
        vi.doMock('@/src/features/selection-translation/services/edgeTts', () => ({synthesizeEdgeTts: edgeMock}));
        vi.doMock('@/src/features/selection-translation/services/youdaoTts', () => ({synthesizeYoudaoTts: youdaoMock}));
        vi.doMock('@/src/features/selection-translation/services/googleTts', () => ({synthesizeGoogleTts: googleMock}));
        vi.doMock('@/src/features/selection-translation/services/openAiTts', () => ({synthesizeOpenAiTts: openAiMock}));
        vi.doMock('@/src/features/local-tts/background/offscreenAdapter', () => ({localTtsOffscreenAdapter: {synthesize: localMock}}));
        vi.doMock('@/src/features/selection-translation/background/offscreenAdapter', () => ({
            selectionTtsOffscreenAdapter: {
                fetchPageAudio: vi.fn(),
                play: offscreenPlayMock,
                stop: vi.fn(async () => undefined),
                seek: vi.fn(async () => true),
                pause: vi.fn(async () => true),
                resume: vi.fn(async () => true),
                setRate: vi.fn(async () => true),
            },
        }));
        const originalCaches = (globalThis as {caches?: CacheStorage}).caches;
        try {
            const {createSelectionTtsRuntimeHandlers} = await import('@/src/app/background/selectionTtsRuntime');
            Object.defineProperty(globalThis, 'caches', {value: undefined, configurable: true, writable: true});
            createSelectionTtsRuntimeHandlers({
                browser: 'chrome',
                manifestVersion: 3,
                offscreenDocument: true,
                extensionDom: true,
                selectionTtsExtensionPlayback: false,
                areaTranslation: true,
                imageTranslation: true,
                chromeTranslation: false,
                sidePanel: true,
            } as never);
            Object.defineProperty(globalThis, 'caches', {
                value: {open: async () => ({match: async () => undefined, put: async () => undefined, delete: async () => false, keys: async () => []}), delete: async () => true},
                configurable: true,
                writable: true,
            });
            const runtimeRouter = createBackgroundMessageRouter(createSelectionTtsRuntimeHandlers({
                browser: 'chrome',
                manifestVersion: 3,
                offscreenDocument: true,
                extensionDom: true,
                selectionTtsExtensionPlayback: true,
                areaTranslation: true,
                imageTranslation: true,
                chromeTranslation: false,
                sidePanel: true,
            } as never) as never);
            // Triggers edge + offscreen warn fallback -> page audio!
            await expect(runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'hello', clientRequestId: 'rt-a'}, {sender: {tab: {id: 1}}})).resolves.toMatchObject({handled: true, response: {success: true, transport: 'page', voice: 'edge-v'}});
            expect(warnSpy).toHaveBeenCalled();

            // Exercise youdao, google, openai, local, and playbackState tab forwarding.
            mockConfig.selectionTtsOnlineSources = ['youdao'];
            await runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'y', clientRequestId: 'rt-b'}, {sender: {url: 'chrome-extension://rt-1/options.html'}});
            mockConfig.selectionTtsOnlineSources = ['google'];
            await runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'g', clientRequestId: 'rt-c'}, {sender: {url: 'chrome-extension://rt-1/options.html'}});
            mockConfig.selectionTtsOnlineSources = ['openai'];
            mockConfig.proxy.openai = '';
            await runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'o0', clientRequestId: 'rt-d0'}, {sender: {url: 'chrome-extension://rt-1/options.html'}});
            mockConfig.proxy.openai = 'https://proxy.test';
            await runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'o', clientRequestId: 'rt-d'}, {sender: {url: 'chrome-extension://rt-1/options.html'}});
            mockConfig.token.openai = '';
            await runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'o2', clientRequestId: 'rt-d2'}, {sender: {url: 'chrome-extension://rt-1/options.html'}});
            mockConfig.selectionTtsMode = 'local-only';
            await runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'l', clientRequestId: 'rt-e'}, {sender: {url: 'chrome-extension://rt-1/options.html'}});
            await expect(runtimeRouter.dispatch({type: SELECTION_TTS_MESSAGE_TYPE, text: 'bad rate', clientRequestId: 'rt-bad-rate', rate: 5}, {sender: {tab: {id: 1}}}))
                .rejects.toThrow('TTS 语速必须在 0.5 到 2.0 之间');
            await expect(runtimeRouter.dispatch({type: 'selectionTtsGoogle', text: 'blocked', clientRequestId: 'rt-f'}, {sender: {tab: {id: 1}}}))
                .resolves.toEqual({handled: true, response: {success: false, error: '当前处于仅本地朗读模式'}});
            mockConfig.selectionTtsMode = 'online-first';
            offscreenPlayMock.mockResolvedValueOnce(undefined);
            await expect(runtimeRouter.dispatch({type: 'selectionTtsGoogle', text: 'fast google', clientRequestId: 'rt-g', rate: 1.5}, {sender: {tab: {id: 1}}}))
                .resolves.toEqual({handled: true, response: {success: true, transport: 'offscreen'}});
            await runtimeRouter.dispatch({type: 'selectionTtsPlaybackState', tabId: 1, clientRequestId: 'rt-a', state: 'ended'}, {sender: {id: 'rt-1', url: 'chrome-extension://rt-1/offscreen.html'}});
            expect(youdaoMock).toHaveBeenCalledOnce();
            expect(googleMock).toHaveBeenCalledOnce();
            expect(openAiMock).toHaveBeenCalledTimes(3);
            expect(localMock).toHaveBeenCalledOnce();
            expect(sendTabMessage).toHaveBeenCalledOnce();
        } finally {
            Object.defineProperty(globalThis, 'caches', {value: originalCaches, configurable: true, writable: true});
            warnSpy.mockRestore();
            vi.doUnmock('webextension-polyfill');
            vi.doUnmock('@/src/services/config/store');
            vi.doUnmock('@/src/features/selection-translation/services/edgeTts');
            vi.doUnmock('@/src/features/selection-translation/services/youdaoTts');
            vi.doUnmock('@/src/features/selection-translation/services/googleTts');
            vi.doUnmock('@/src/features/selection-translation/services/openAiTts');
            vi.doUnmock('@/src/features/local-tts/background/offscreenAdapter');
            vi.doUnmock('@/src/features/selection-translation/background/offscreenAdapter');
        }
    });

    it('awaits optional ready gate before reading mode/config and propagates AbortError in local-first and online-first fallbacks', async () => {
        let resolveReady!: () => void;
        const ready = new Promise<void>(resolve => {resolveReady = resolve;});
        const getMode = vi.fn(() => 'online-only');
        const online = vi.fn(async () => ({audio: new Uint8Array([1]).buffer, contentType: 'audio/mpeg', voice: 'edge-v', source: 'edge' as const}));
        const synthesizeReady = createSelectionTtsSynthesizer({
            ready,
            getMode,
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => ['edge-v'],
            synthesizeOnline: online,
            synthesizeLocal: vi.fn(async () => ({audio: new Uint8Array([2]).buffer, contentType: 'audio/wav' as const, voice: 'af_maple'})),
        });
        const pending = synthesizeReady('hello', 'en-US', ['edge-v']);
        for (let i = 0; i < 3; i += 1) await Promise.resolve();
        expect(getMode).not.toHaveBeenCalled();
        resolveReady();
        await expect(pending).resolves.toMatchObject({voice: 'edge-v'});
        expect(getMode).toHaveBeenCalledOnce();

        // Abort during ready rejects without invoking provider.
        const abortReady = new AbortController();
        let releaseAbortReady!: () => void;
        const gated = createSelectionTtsSynthesizer({
            ready: new Promise<void>(resolve => {releaseAbortReady = resolve;}),
            getMode: () => 'online-only',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => ['edge-v'],
            synthesizeOnline: vi.fn(),
            synthesizeLocal: vi.fn(),
        });
        const abortedPromise = gated('hello', 'en-US', [], abortReady.signal);
        abortReady.abort();
        releaseAbortReady();
        await expect(abortedPromise).rejects.toMatchObject({name: 'AbortError'});

        // local-first fallback preserves AbortError from online fallback instead of wrapping.
        const abortErr = new DOMException('cancelled', 'AbortError');
        const localFirst = createSelectionTtsSynthesizer({
            getMode: () => 'local-first',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => ['edge-v'],
            synthesizeLocal: vi.fn(async () => { throw new Error('local crashed'); }),
            synthesizeOnline: vi.fn(async () => { throw abortErr; }),
        });
        await expect(localFirst('hello', 'en-US', [])).rejects.toBe(abortErr);

        // online-first fallback preserves AbortError from local fallback instead of wrapping.
        const onlineFirst = createSelectionTtsSynthesizer({
            getMode: () => 'online-first',
            getLocalVoice: () => 'auto',
            getOnlineVoices: () => ['edge-v'],
            synthesizeOnline: vi.fn(async () => { throw new Error('online crashed'); }),
            synthesizeLocal: vi.fn(async () => { throw abortErr; }),
        });
        await expect(onlineFirst('hello', 'en-US', [])).rejects.toBe(abortErr);
    });
});
