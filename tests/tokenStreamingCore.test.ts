/**
 * @file tests/tokenStreamingCore.test.ts
 * 文件职责：端到端验证 UX #5 单条 AI Token 级流式翻译核心链路（streamPreviewFilter、Provider 单条 SSE 契约、Broker/ProviderTransport/RecoveryPipeline 安全不变量、Background Port 中继与 Client translateTextStreaming）。
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
import {createTokenStreamPreviewFilter} from '@/src/core/translation/streamPreviewFilter';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {services, servicesType, resolveConfiguredModel} from '@/src/core/config/catalog';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {
    attachTranslationImageInput,
    attachTranslationModelUsageObserver,
    attachTranslationProviderConfig,
    createTranslationProviderConfigSnapshot,
} from '@/src/services/translation/requestSnapshot';
import {
    TRANSLATION_COMPACT_BATCH,
    TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
    TRANSLATION_STREAM_OBSERVER,
    TRANSLATION_TOKEN_OBSERVER,
    type TranslationModelUsageObservation,
    type TranslationProviderRequest,
    type TranslationStreamPortEvent,
} from '@/src/services/translation/types';
import {parseOpenAiChatSse, resolveTranslationStreamObserver} from '@/src/providers/translation/aiHttp';
import {translateOpenAICompatible} from '@/src/providers/translation/ai-sdk/openai-transport';
import {standaloneOpenAIExecution} from '@/src/providers/translation/ai-sdk/openai-http';
import claude from '@/src/providers/translation/claude';
import gemini from '@/src/providers/translation/gemini';
import deepseek from '@/src/providers/translation/deepseek';
import tongyi from '@/src/providers/translation/tongyi';
import zhipu from '@/src/providers/translation/zhipu';
import {normalizeOpenAICompatibleUsage} from '@/src/providers/translation/usage';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {buildTranslationCacheKey} from '@/src/services/translation/cache';
import {serializeTranslationError} from '@/src/services/translation/errors';
import {
    createTranslationStreamPortHandler,
    type TranslationStreamPortLike,
} from '@/src/app/background/handlers/translation';
import {serializeTranslationSlots} from '@/src/core/translation/slotProtocol';
import {sha256Hex} from '@/src/shared/function/sha256';

function sseResponse(chunks: Array<string | Uint8Array>, status = 200): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status,
        headers: {'content-type': 'text/event-stream; charset=utf-8'},
    });
}

function makeSingleStreamMessage(
    service: string,
    overrides: Partial<Config> = {},
    origin = 'Hello world',
    onDelta: (delta: string) => void = () => undefined,
    extra: Partial<TranslationProviderRequest<string>> = {},
) {
    const cfg = new Config();
    cfg.service = service;
    cfg.from = 'en';
    cfg.to = 'zh-Hans';
    cfg.token[service] = service === services.zhipu ? 'id.secret' : 'test-key';
    if (service === services.claude) cfg.model[service] = 'claude-sonnet-5';
    if (service === services.gemini) cfg.model[service] = 'gemini-2.5-flash';
    if (service === services.deepseek) cfg.model[service] = 'deepseek-chat';
    if (service === services.tongyi) cfg.model[service] = 'qwen3.6-flash';
    if (service === services.zhipu) cfg.model[service] = 'glm-4.6-flash';
    if (service === services.openai) cfg.model[service] = 'gpt-4o-mini';
    Object.assign(cfg, overrides);
    const snapshot = createTranslationProviderConfigSnapshot(cfg);
    return attachTranslationProviderConfig({
        origin,
        serviceOverride: service,
        [TRANSLATION_STREAM_OBSERVER]: onDelta,
        ...extra,
    }, snapshot);
}

function createTestBroker(options: {
    config: Config;
    providers: Record<string, (req: any) => Promise<unknown>>;
    store?: Map<string, string>;
    warn?: (msg: string, err: unknown) => void;
}) {
    const store = options.store ?? new Map<string, string>();
    return createTranslationBroker({
        ready: Promise.resolve(),
        getConfig: () => createTranslationProviderConfigSnapshot(options.config),
        providers: options.providers as never,
        cache: {
            get: async (k) => store.get(k) ?? null,
            set: async (k, v) => { store.set(k, v); return true; },
            getMany: async (keys) => keys.map((k) => store.get(k) ?? null),
            setMany: async (entries) => { for (const e of entries) store.set(e.key, e.value); return entries.length; },
            clear: async () => { store.clear(); },
            cleanup: async () => undefined,
        },
        serviceTypes: servicesType,
        endpointResolver: {
            resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://api.openai.com/v1'}),
            aiSdkTransportProfile: 'test-profile',
        },
        promptBuilder: {
            buildPageSummaryPrompt: (p) => `Summary: ${p}`,
            buildPageSummarySystemPrompt: () => 'Summarize',
        },
        getMissingCredentialMessage: () => null,
        getTranslationLanguages: (o) => ({
            sourceLanguage: o?.sourceLanguage || options.config.from || 'en',
            targetLanguage: o?.targetLanguage || options.config.to || 'zh-Hans',
        }),
        resolveConfiguredModel,
        buildTranslationCacheKey,
        logger: {warn: options.warn ?? (() => undefined)},
    });
}

afterEach(() => {
    setRuntimeFetch();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('streamPreviewFilter', () => {
    it('strips <think>...</think> incrementally, buffers partial tags, trims leading whitespace, and supports flush/reset', () => {
        const filter = createTokenStreamPreviewFilter();

        // Empty chunk and whitespace-only leading chunks emit nothing
        expect(filter.push('')).toBe('');
        expect(filter.push('   \n\t ')).toBe('');

        // Split opening tag char-by-char never flashes partial tag
        let streamed = '';
        for (const ch of '<think>internal reasoning</think>   \n你好 世界') {
            streamed += filter.push(ch);
        }
        streamed += filter.flush();
        expect(streamed).toBe('你好 世界');

        // Reset restores leading whitespace trimming & tag state
        filter.reset();
        expect(filter.push('  <THINK>A</THINK>  <Think>B</Think>  结果')).toBe('结果');
        expect(filter.push('  保留内部空白  ')).toBe('  保留内部空白  ');

        // Non-think '<' sequences flush immediately once disambiguated (both short < tag.length and long >= tag.length)
        filter.reset();
        expect(filter.push('x <')).toBe('x ');
        expect(filter.push(' 5 and a <foo> bar')).toBe('< 5 and a <foo> bar');
        expect(filter.push(' a <br>')).toBe(' a <br>');
        expect(filter.push(' a <longer-tag-name> b')).toBe(' a <longer-tag-name> b');
        expect(filter.push(' <<thi')).toBe(' <');
        expect(filter.push('nk>hidden <foo bar</thi')).toBe('');
        expect(filter.push('nk>tail')).toBe('tail');

        // Unicode İ before <think> (tests exact UTF-16 index without .toLowerCase() length shift)
        filter.reset();
        expect(filter.push('İstanbul <think>secret</think> OK')).toBe('İstanbul  OK');

        // Trailing non-think incomplete prefix emits on flush(); unclosed <think> discards on flush()
        filter.reset();
        expect(filter.push('  <th')).toBe('');
        expect(filter.flush()).toBe('<th');
        expect(filter.flush()).toBe('');

        filter.reset();
        expect(filter.push('<think>unclosed </thi')).toBe('');
        expect(filter.flush()).toBe('');

        // Reset from inside <think> recovers cleanly
        filter.push('<think>mid');
        filter.reset();
        expect(filter.push('  新译文')).toBe('新译文');
    });
});

describe('Single-text provider SSE streaming and non-SSE parity', () => {
    it('resolveTranslationStreamObserver enables single-text SSE and blocks image requests', () => {
        const observer = vi.fn();
        const plain = makeSingleStreamMessage(services.openai, {}, 'Hello', observer);
        expect(resolveTranslationStreamObserver(plain)).toBe(observer);

        const withImage = attachTranslationImageInput(
            makeSingleStreamMessage(services.openai, {}, 'Hello', observer),
            'data:image/png;base64,AAAA',
        );
        expect(resolveTranslationStreamObserver(withImage)).toBeUndefined();
    });

    it('parseOpenAiChatSse respects compactBatch=false on finish_reason=length while compactBatch=true still throws', async () => {
        const deltas: string[] = [];
        const single = await parseOpenAiChatSse(
            sseResponse(['data: {"choices":[{"delta":{"content":"单条结果"},"finish_reason":"length"}]}\n']),
            new AbortController().signal,
            (d) => deltas.push(d),
            'gpt-4o-mini',
            normalizeOpenAICompatibleUsage,
            'empty',
            false,
        );
        expect(single.text).toBe('单条结果');
        expect(deltas).toEqual(['单条结果']);

        await expect(parseOpenAiChatSse(
            sseResponse(['data: {"choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}\n']),
            new AbortController().signal,
            () => undefined,
            'gpt-4o-mini',
            normalizeOpenAICompatibleUsage,
            'empty',
            true,
        )).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', finishReason: 'length'});
    });

    it('openai-transport streams single-text SSE, strips reasoning on final result, and blocks image streaming', async () => {
        const deltas: string[] = [];
        let capturedBody: Record<string, unknown> | undefined;
        vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
            capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return sseResponse([
                'data: {"model":"gpt-4o-mini","choices":[{"delta":{"content":"<think>plan</think>"}}]}\n',
                'data: {"choices":[{"delta":{"content":"你好"}}]}\n',
                'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"length"}]}\n',
                'data: [DONE]\n',
            ]);
        }));
        const req = makeSingleStreamMessage(services.openai, {}, 'Hello world', (d) => deltas.push(d));
        const res = await translateOpenAICompatible(req, standaloneOpenAIExecution);
        expect(capturedBody?.stream).toBe(true);
        expect(deltas).toEqual(['<think>plan</think>', '你好', '世界']);
        expect(res).toBe('你好世界');

        // Image request MUST NOT enable stream
        let imageBody: Record<string, unknown> | undefined;
        vi.stubGlobal('fetch', vi.fn(async (_input: unknown, init?: RequestInit) => {
            imageBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return new Response(JSON.stringify({
                model: 'gpt-4o-mini',
                choices: [{message: {role: 'assistant', content: '图片译文'}, finish_reason: 'stop'}],
            }), {status: 200, headers: {'content-type': 'application/json'}});
        }));
        const imgReq = attachTranslationImageInput(
            makeSingleStreamMessage(services.openai, {}, 'Read image', () => undefined),
            'data:image/png;base64,AAAA',
        );
        expect(await translateOpenAICompatible(imgReq, standaloneOpenAIExecution)).toBe('图片译文');
        expect(imageBody?.stream).toBe(false);

        // Mid-SSE ECONNRESET retry inside openai-transport emits reset=true on retry attempt's first delta
        vi.useFakeTimers();
        try {
            let attemptCount = 0;
            vi.stubGlobal('fetch', vi.fn(async () => {
                attemptCount += 1;
                if (attemptCount === 1) {
                    const encoder = new TextEncoder();
                    let pulled = 0;
                    const stream = new ReadableStream<Uint8Array>({
                        pull(controller) {
                            pulled += 1;
                            if (pulled === 1) {
                                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"旧预览<think>stuck"}}]}\n'));
                                return;
                            }
                            controller.error(Object.assign(new Error('socket reset'), {code: 'ECONNRESET'}));
                        },
                    });
                    return new Response(stream, {status: 200, headers: {'content-type': 'text/event-stream'}});
                }
                return sseResponse([
                    'data: {"choices":[{"delta":{"content":"重连"}}]}\n',
                    'data: {"choices":[{"delta":{"content":"成功"},"finish_reason":"stop"}]}\n',
                    'data: [DONE]\n',
                ]);
            }));
            const retryEvents: Array<[string, boolean | undefined]> = [];
            const retryReq = makeSingleStreamMessage(
                services.openai,
                {proxy: {openai: 'http://127.0.0.1:8080/v1'}},
                'Retry mid-stream',
                ((d: string, reset?: boolean) => retryEvents.push([d, reset])) as (delta: string) => void,
                {maxRetries: 1},
            );
            const retryPromise = translateOpenAICompatible(retryReq, standaloneOpenAIExecution);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await retryPromise).toBe('重连成功');
            expect(attemptCount).toBe(2);
            expect(retryEvents).toEqual([
                ['旧预览<think>stuck', undefined],
                ['重连', true],
                ['成功', undefined],
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('claude & gemini stream single-text SSE with full non-SSE parity', async () => {
        // Claude single-text SSE streams text_delta and keeps non-compact max_tokens error parity
        const claudeDeltas: string[] = [];
        let claudeBody: Record<string, unknown> | undefined;
        setRuntimeFetch(async (_url, init) => {
            claudeBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return sseResponse([
                'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5","usage":{"input_tokens":4}}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hidden"}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你"}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"好"}}\n\n',
                'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
            ]);
        });
        expect(await claude(makeSingleStreamMessage(services.claude, {}, 'Hello', (d) => claudeDeltas.push(d)))).toBe('你好');
        expect(claudeBody?.stream).toBe(true);
        expect(claudeDeltas).toEqual(['你', '好']);

        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial"}}\n',
            'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n',
        ]));
        await expect(claude(makeSingleStreamMessage(services.claude))).rejects.toMatchObject({
            message: 'Claude 响应未完整完成，已拒绝部分输出',
            outputLengthExceeded: true,
            finishReason: 'max_tokens',
        });

        // Gemini single-text SSE uses :streamGenerateContent?alt=sse, ignores thought parts, allows MAX_TOKENS when !compactBatch
        const geminiDeltas: string[] = [];
        let geminiUrl = '';
        setRuntimeFetch(async (url) => {
            geminiUrl = String(url);
            return sseResponse([
                'data: {"modelVersion":"gemini-2.5-flash","candidates":[{"content":{"parts":[{"text":"thinking","thought":true}]}}]}\n',
                'data: {"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}\n',
                'data: {"candidates":[{"content":{"parts":[{"text":"世界"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3,"totalTokenCount":8}}\n',
            ]);
        });
        expect(await gemini(makeSingleStreamMessage(services.gemini, {}, 'Hello world', (d) => geminiDeltas.push(d)))).toBe('你好世界');
        expect(geminiUrl).toContain(':streamGenerateContent?alt=sse');
        expect(geminiDeltas).toEqual(['你好', '世界']);
    });

    it('deepseek (chat & responses), tongyi, and zhipu support single-text SSE with reasoning stripping and length/usage parity', async () => {
        // 1. DeepSeek Chat single-text SSE: strips <think>, accepts finish_reason=length, rejects reasoning-only with usage
        const dsDeltas: string[] = [];
        setRuntimeFetch(async () => sseResponse([
            'data: {"model":"deepseek-chat","choices":[{"delta":{"content":"<think>reasoning</think>"}}]}\n',
            'data: {"choices":[{"delta":{"content":"深寻译文"},"finish_reason":"length"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n',
        ]));
        expect(await deepseek(makeSingleStreamMessage(services.deepseek, {}, 'Hello', (d) => dsDeltas.push(d)))).toBe('深寻译文');
        expect(dsDeltas).toEqual(['<think>reasoning</think>', '深寻译文']);

        const dsUsage: TranslationModelUsageObservation[] = [];
        setRuntimeFetch(async () => sseResponse([
            'data: {"model":"deepseek-chat","choices":[{"delta":{"content":"<think>only thought</think>"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":4,"total_tokens":12}}\n',
        ]));
        await expect(deepseek(attachTranslationModelUsageObserver(
            makeSingleStreamMessage(services.deepseek, {}, 'Hello'),
            (obs) => dsUsage.push(obs),
        ))).rejects.toThrow('DeepSeek 返回数据格式异常：缺少有效文本内容');
        expect(dsUsage[0]).toMatchObject({outcome: 'error', inputTokens: 8, outputTokens: 4});

        // 2. DeepSeek Responses single-text SSE: strips <think>, non-compact max_output_tokens throws non-compact error (not AI_MULTI_SEGMENT_RESPONSE_INVALID)
        const dsRespDeltas: string[] = [];
        setRuntimeFetch(async () => sseResponse([
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"<think>r</think>响应译文"}\n\n',
            'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"deepseek-chat","usage":{"input_tokens":6,"output_tokens":3,"total_tokens":9}}}\n\n',
        ]));
        expect(await deepseek(makeSingleStreamMessage(
            services.deepseek,
            {deepseekApiType: 'responses'},
            'Hello',
            (d) => dsRespDeltas.push(d),
        ))).toBe('响应译文');
        expect(dsRespDeltas).toEqual(['<think>r</think>响应译文']);

        setRuntimeFetch(async () => sseResponse([
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"half"}\n\n',
            'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"model":"deepseek-chat","usage":{"input_tokens":6,"output_tokens":3,"total_tokens":9}}}\n\n',
        ]));
        await expect(deepseek(makeSingleStreamMessage(
            services.deepseek,
            {deepseekApiType: 'responses'},
            'Hello',
        ))).rejects.toMatchObject({
            message: 'DeepSeek Responses 未完整完成，已拒绝部分输出',
            outputLengthExceeded: true,
            finishReason: 'max_output_tokens',
        });

        // DeepSeek Responses compactBatch=true keeps AI_MULTI_SEGMENT_RESPONSE_INVALID
        const dsCompactCfg = Object.freeze({
            ...createTranslationProviderConfigSnapshot(normalizeConfig({
                service: services.deepseek,
                deepseekApiType: 'responses',
                token: {deepseek: 'k'},
                model: {deepseek: 'deepseek-chat'},
            })),
            [TRANSLATION_COMPACT_BATCH]: true as const,
        });
        setRuntimeFetch(async () => sseResponse([
            'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
        ]));
        await expect(deepseek(attachTranslationProviderConfig({
            origin: '["a"]',
            serviceOverride: services.deepseek,
            [TRANSLATION_STREAM_OBSERVER]: () => undefined,
        }, dsCompactCfg))).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', finishReason: 'max_output_tokens'});
        // Parity check: non-SSE JSON response with compactBatch=true + max_output_tokens matches SSE error shape
        setRuntimeFetch(async () => new Response(JSON.stringify({
            status: 'incomplete',
            incomplete_details: {reason: 'max_output_tokens'},
        }), {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(deepseek(attachTranslationProviderConfig({
            origin: '["a"]',
            serviceOverride: services.deepseek,
        }, dsCompactCfg))).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', finishReason: 'max_output_tokens'});

        // 3. Tongyi single-text SSE: streams regular Qwen models (allows length), keeps qwen-mt non-streaming
        const tyDeltas: string[] = [];
        setRuntimeFetch(async () => sseResponse([
            'data: {"model":"qwen3.6-flash","choices":[{"delta":{"content":"通义译文"},"finish_reason":"length"}]}\n',
        ]));
        expect(await tongyi(makeSingleStreamMessage(services.tongyi, {}, 'Hello', (d) => tyDeltas.push(d)))).toBe('通义译文');
        expect(tyDeltas).toEqual(['通义译文']);

        let qwenMtBody: Record<string, unknown> | undefined;
        setRuntimeFetch(async (_url, init) => {
            qwenMtBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
            return new Response(JSON.stringify({
                model: 'qwen-mt-turbo',
                choices: [{message: {content: '机翻译文'}, finish_reason: 'stop'}],
            }), {status: 200, headers: {'content-type': 'application/json'}});
        });
        const qwenMtMsg = makeSingleStreamMessage(services.tongyi, {}, 'Hello', () => undefined, {modelOverride: 'qwen-mt-turbo'});
        expect(await tongyi(qwenMtMsg)).toBe('机翻译文');
        expect(qwenMtBody?.stream).toBeUndefined();

        // 4. Zhipu single-text SSE: strips <think>, preserves plain text, rejects think-only with usage, allows length
        const zpDeltas: string[] = [];
        setRuntimeFetch(async () => sseResponse([
            'data: {"model":"glm-4.6-flash","choices":[{"delta":{"content":"<think>t</think>智谱译文"},"finish_reason":"length"}]}\n',
        ]));
        expect(await zhipu(makeSingleStreamMessage(services.zhipu, {}, 'Hello', (d) => zpDeltas.push(d)))).toBe('智谱译文');
        expect(zpDeltas).toEqual(['<think>t</think>智谱译文']);

        setRuntimeFetch(async () => sseResponse([
            'data: {"model":"glm-4.6-flash","choices":[{"delta":{"content":"纯文本译文"},"finish_reason":"stop"}]}\n',
        ]));
        expect(await zhipu(makeSingleStreamMessage(services.zhipu, {}, 'Hello'))).toBe('纯文本译文');

        const zpUsage: TranslationModelUsageObservation[] = [];
        setRuntimeFetch(async () => sseResponse([
            'data: {"model":"glm-4.6-flash","choices":[{"delta":{"content":"<think>only</think>"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n',
        ]));
        await expect(zhipu(attachTranslationModelUsageObserver(
            makeSingleStreamMessage(services.zhipu, {}, 'Hello'),
            (obs) => zpUsage.push(obs),
        ))).rejects.toThrow('智谱返回数据格式异常：缺少文本内容');
        expect(zpUsage[0]).toMatchObject({outcome: 'error', inputTokens: 7, outputTokens: 2});
    });
});

describe('Broker, providerTransport, recoveryPipeline & Port relay safety invariants', () => {
    it('relays filtered single-text deltas over persistent Port, strips <think>, flushes safe tail, and serves cache hits without upstream calls', async () => {
        const cfg = normalizeConfig({
            service: services.openai,
            from: 'en',
            to: 'zh-Hans',
            useCache: true,
            enableAIContext: false,
            token: {openai: 'sk-test'},
            model: {openai: 'gpt-4o-mini'},
        });
        let providerCalls = 0;
        const broker = createTestBroker({
            config: cfg,
            providers: {
                openai: async (req) => {
                    providerCalls += 1;
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    obs?.('  <thi');
                    obs?.('nk>secret</thi');
                    obs?.('nk>  你好');
                    obs?.(' <th');
                    return '你好 <th';
                },
            },
        });
        const events: TranslationStreamPortEvent[] = [];
        let onMsg!: (msg: unknown) => void;
        const port: TranslationStreamPortLike = {
            sender: {id: 'ext', tab: {id: 1}, frameId: 0},
            postMessage: (ev) => events.push(ev),
            onMessage: {addListener: (fn) => { onMsg = fn; }},
            onDisconnect: {addListener: () => undefined},
        };
        createTranslationStreamPortHandler({
            translate: (m) => broker.translateWithCache(m),
            serializeError: serializeTranslationError,
        })(port);

        onMsg({type: 'translate', requestId: 'tok-1', message: {origin: 'Hello world'}});
        await vi.waitFor(() => expect(events.some((e) => e.type === 'done' && e.requestId === 'tok-1')).toBe(true));
        expect(events).toEqual([
            {type: 'delta', requestId: 'tok-1', delta: '你好'},
            {type: 'delta', requestId: 'tok-1', delta: ' '},
            {type: 'delta', requestId: 'tok-1', delta: '<th'},
            {type: 'done', requestId: 'tok-1', result: '你好 <th'},
        ]);
        expect(providerCalls).toBe(1);

        // Cache hit: 0 deltas, 0 provider calls, immediate done!
        events.length = 0;
        onMsg({type: 'translate', requestId: 'tok-2', message: {origin: 'Hello world'}});
        await vi.waitFor(() => expect(events.some((e) => e.type === 'done' && e.requestId === 'tok-2')).toBe(true));
        expect(events).toEqual([{type: 'done', requestId: 'tok-2', result: '你好 <th'}]);
        expect(providerCalls).toBe(1);
    });

    it('NEVER attaches TRANSLATION_STREAM_OBSERVER for privacy redaction, glossary placeholders, image, summary, slot-protocol, or inline-code requests', async () => {
        const observedStreamFlags: Array<{tag: string; hasObserver: boolean}> = [];
        let currentTag = '';
        const cfg = normalizeConfig({
            service: services.openai,
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            enableAIContext: true,
            token: {openai: 'sk-test'},
            model: {openai: 'gpt-4o-mini'},
            privacyProtection: {enabled: true, mode: 'mask', categories: ['email']},
            glossaryEnabled: true,
            glossaryLibraries: [{
                id: 'lib-1',
                name: 'Tech',
                enabled: true,
                domains: [],
                entries: [{id: 'e1', source: 'QuantumWidget', target: '量子微件', caseSensitive: true, enabled: true}],
            }],
        });
        const broker = createTestBroker({
            config: cfg,
            providers: {
                openai: async (req) => {
                    const tag = req.summaryPrompt ? 'summary' : currentTag;
                    observedStreamFlags.push({tag, hasObserver: Boolean(req[TRANSLATION_STREAM_OBSERVER])});
                    if (req.summaryPrompt) return 'Short summary.';
                    return String(req.origin).replace(/\b[A-Za-z0-9_]+\b/gu, (w) => (
                        w.startsWith('__FR') || w.startsWith('___FLUENTREAD') ? w : '译'
                    ));
                },
            },
        });
        const deltas: string[] = [];
        const attachTokenObs = <T extends object>(msg: T): T => {
            Object.defineProperty(msg, TRANSLATION_TOKEN_OBSERVER, {value: (d: string) => deltas.push(d)});
            return msg;
        };

        // 1. Privacy redaction + long page summary
        currentTag = 'privacy';
        await broker.translateWithCache(attachTokenObs({
            origin: 'Contact alice@example.com for details.',
            pageContext: 'A long page context that triggers AI summarization before translation. '.repeat(10),
        }));

        // 2. Glossary placeholder substitution (turn privacy off so glossary triggers cleanly)
        cfg.privacyProtection = {enabled: false, mode: 'mask', categories: []};
        currentTag = 'glossary';
        await broker.translateWithCache(attachTokenObs({
            origin: 'Install QuantumWidget right now.',
            enableAIContext: false,
        }));

        // 3. Slot-protocol request
        currentTag = 'slots';
        const packet = serializeTranslationSlots(['First slot', 'Second slot']);
        await broker.translateWithCache(attachTokenObs({
            origin: packet.payload,
            validateTranslationSlots: true,
            enableAIContext: false,
        }));

        // 4. Inline-code validation request
        currentTag = 'inline-code';
        const parts = ['Call ', ' now.'];
        const nonce = sha256Hex(parts.join('\0')).slice(0, 16);
        const inlineOrigin = `${parts[0]}__FRCODE_${nonce}_0__${parts[1]}`;
        await broker.translateWithCache(attachTokenObs({
            origin: inlineOrigin,
            validateInlineCodeTranslation: true,
            enableAIContext: false,
        }));

        // 5. Image input request
        currentTag = 'image';
        const imgMsg = attachTranslationImageInput(attachTokenObs({
            origin: 'Translate image text',
            enableAIContext: false,
        }), 'data:image/png;base64,AAAA');
        await broker.translateWithCache(imgMsg);

        expect(observedStreamFlags).toEqual([
            {tag: 'summary', hasObserver: false},
            {tag: 'privacy', hasObserver: false},
            {tag: 'glossary', hasObserver: false},
            {tag: 'slots', hasObserver: false},
            {tag: 'inline-code', hasObserver: false},
            {tag: 'image', hasObserver: false},
        ]);
        expect(deltas).toEqual([]);
    });

    it('emits reset:true across API key rotation, composite routing, and smart routing fallbacks, and suppresses deltas on abort', async () => {
        // 1. API key rotation mid-stream failure -> retry emits reset:true + abort guard suppresses late deltas
        const keyCfg = normalizeConfig({
            service: services.openai,
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            enableAIContext: false,
            token: {openai: 'sk-key-1'},
            apiKeys: {openai: ['sk-key-1', 'sk-key-2']},
            apiKeyRotationEnabled: {openai: true},
            model: {openai: 'gpt-4o-mini'},
        });
        let keyAttempt = 0;
        const keyBroker = createTestBroker({
            config: keyCfg,
            providers: {
                openai: async (req) => {
                    keyAttempt += 1;
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    if (keyAttempt === 1) {
                        obs?.('错误预览');
                        throw Object.assign(new Error('rate limited'), {statusCode: 429, retryable: true, kind: 'rate-limit'});
                    }
                    obs?.('正确译文');
                    return '正确译文';
                },
            },
        });
        const keyEvents: Array<[string, boolean | undefined]> = [];
        const keyMsg = {origin: 'Rotate me'};
        Object.defineProperty(keyMsg, TRANSLATION_TOKEN_OBSERVER, {
            value: (delta: string, reset?: boolean) => keyEvents.push([delta, reset]),
        });
        expect(await keyBroker.translateWithCache(keyMsg)).toBe('正确译文');
        expect(keyEvents).toEqual([['错误预览', undefined], ['正确译文', true]]);

        // 2. Port relay forwards reset:true over TranslationStreamPortEvent + Composite routing fallback
        const compCfg = normalizeConfig({
            service: 'composite:test',
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            enableAIContext: false,
            token: {openai: 'sk-1', deepseek: 'sk-2'},
            model: {openai: 'gpt-4o-mini', deepseek: 'deepseek-chat'},
            compositeTranslationProviders: [{
                id: 'composite:test',
                name: 'Composite',
                strategy: 'sequential',
                services: [services.openai, services.deepseek],
                timeoutMs: 10_000,
            }],
        });
        const compBroker = createTestBroker({
            config: compCfg,
            providers: {
                openai: async (req) => {
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    obs?.('半截失败');
                    throw new Error('openai down');
                },
                deepseek: async (req) => {
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    obs?.('备用成功');
                    return '备用成功';
                },
            },
        });
        const compPortEvents: TranslationStreamPortEvent[] = [];
        let compOnMsg!: (m: unknown) => void;
        createTranslationStreamPortHandler({
            translate: (m) => compBroker.translateWithCache(m),
            serializeError: serializeTranslationError,
        })({
            sender: {id: 'ext', tab: {id: 2}, frameId: 0},
            postMessage: (ev) => compPortEvents.push(ev),
            onMessage: {addListener: (fn) => { compOnMsg = fn; }},
            onDisconnect: {addListener: () => undefined},
        });
        compOnMsg({type: 'translate', requestId: 'comp-1', message: {origin: 'Composite fallback'}});
        await vi.waitFor(() => expect(compPortEvents.some((e) => e.type === 'done')).toBe(true));
        expect(compPortEvents).toEqual([
            {type: 'delta', requestId: 'comp-1', delta: '半截失败'},
            {type: 'delta', requestId: 'comp-1', delta: '备用成功', reset: true},
            {type: 'done', requestId: 'comp-1', result: '备用成功'},
        ]);

        // 3. Smart routing fallback resets preview when routed fast service fails mid-stream
        const smartCfg = normalizeConfig({
            service: services.deepseek,
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            enableAIContext: false,
            token: {openai: 'sk-1', deepseek: 'sk-2'},
            model: {openai: 'gpt-4o-mini', deepseek: 'deepseek-chat'},
            smartRouting: {
                enabled: true,
                mode: 'service-and-thinking',
                fastService: services.openai,
                deepService: services.deepseek,
                fallbackToPrimary: true,
                thinkingByTier: {fast: false, standard: false, deep: true},
            },
        });
        const smartBroker = createTestBroker({
            config: smartCfg,
            providers: {
                openai: async (req) => {
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    obs?.('快档残片');
                    throw new Error('fast failed');
                },
                deepseek: async (req) => {
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    obs?.('主档译文');
                    return '主档译文';
                },
            },
        });
        const smartEvents: Array<[string, boolean | undefined]> = [];
        const smartMsg = {origin: 'Short text', allowSmartRouting: true};
        Object.defineProperty(smartMsg, TRANSLATION_TOKEN_OBSERVER, {
            value: (delta: string, reset?: boolean) => smartEvents.push([delta, reset]),
        });
        expect(await smartBroker.translateWithCache(smartMsg)).toBe('主档译文');
        expect(smartEvents).toEqual([['快档残片', undefined], ['主档译文', true]]);

        // 4. Late delta emitted after AbortSignal aborts is suppressed inside providerTransport
        let lateEmit: ((d: string) => void) | undefined;
        let finishLate!: (v: string) => void;
        const abortCfg = normalizeConfig({
            service: services.openai,
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            enableAIContext: false,
            token: {openai: 'sk-1'},
            model: {openai: 'gpt-4o-mini'},
        });
        const abortBroker = createTestBroker({
            config: abortCfg,
            providers: {
                openai: (req) => new Promise((resolve) => {
                    lateEmit = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    finishLate = resolve;
                }),
            },
        });
        const abortPortEvents: TranslationStreamPortEvent[] = [];
        let abortOnMsg!: (m: unknown) => void;
        createTranslationStreamPortHandler({
            translate: (m) => abortBroker.translateWithCache(m),
            serializeError: serializeTranslationError,
        })({
            sender: {id: 'ext', tab: {id: 3}, frameId: 0},
            postMessage: (ev) => abortPortEvents.push(ev),
            onMessage: {addListener: (fn) => { abortOnMsg = fn; }},
            onDisconnect: {addListener: () => undefined},
        });
        abortOnMsg({type: 'translate', requestId: 'ab-1', message: {origin: 'Abort late delta'}});
        await vi.waitFor(() => expect(lateEmit).toBeDefined());
        abortOnMsg({type: 'cancel', requestId: 'ab-1'});
        await vi.waitFor(() => expect(abortPortEvents.some((e) => e.type === 'error')).toBe(true));
        lateEmit!('should-not-emit');
        finishLate('done-too-late');
        await new Promise((r) => setTimeout(r, 10));
        expect(abortPortEvents.filter((e) => e.type === 'delta')).toEqual([]);

        // 5. Internal provider retry reset=true resets stuck <think> state in previewFilter (both think-start and text-start)
        const internalRetryCfg = normalizeConfig({
            service: services.openai,
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            enableAIContext: false,
            token: {openai: 'sk-1'},
            model: {openai: 'gpt-4o-mini'},
        });
        const internalRetryBroker = createTestBroker({
            config: internalRetryCfg,
            providers: {
                openai: async (req) => {
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string, reset?: boolean) => void) | undefined;
                    if (req.origin === 'Retry with think') {
                        obs?.('旧字<think>dropped-mid-think');
                        obs?.('<think>fresh-thought</think>', true);
                        obs?.('干净译文');
                        return '干净译文';
                    }
                    obs?.('旧预览');
                    obs?.('直接替换', true);
                    return '直接替换';
                },
            },
        });
        const thinkResetEvents: Array<[string, boolean | undefined]> = [];
        const thinkResetMsg = {origin: 'Retry with think'};
        Object.defineProperty(thinkResetMsg, TRANSLATION_TOKEN_OBSERVER, {
            value: (d: string, reset?: boolean) => thinkResetEvents.push([d, reset]),
        });
        expect(await internalRetryBroker.translateWithCache(thinkResetMsg)).toBe('干净译文');
        expect(thinkResetEvents).toEqual([
            ['旧字', undefined],
            ['', true],
            ['干净译文', undefined],
        ]);

        const directResetEvents: Array<[string, boolean | undefined]> = [];
        const directResetMsg = {origin: 'Retry direct text'};
        Object.defineProperty(directResetMsg, TRANSLATION_TOKEN_OBSERVER, {
            value: (d: string, reset?: boolean) => directResetEvents.push([d, reset]),
        });
        expect(await internalRetryBroker.translateWithCache(directResetMsg)).toBe('直接替换');
        expect(directResetEvents).toEqual([
            ['旧预览', undefined],
            ['直接替换', true],
        ]);

        // 6. Cancelled deduplicated port request never posts late delta or segment IPC messages
        const dedupPortEvents: TranslationStreamPortEvent[] = [];
        let dedupOnMsg!: (m: unknown) => void;
        let capturedTokenObs: ((d: string, reset?: boolean) => void) | undefined;
        let capturedSegObs: ((idx: number, text: string) => void) | undefined;
        let finishDedupToken!: (v: string) => void;
        let finishDedupSeg!: (v: string[]) => void;
        createTranslationStreamPortHandler({
            translate: (m) => {
                if (Array.isArray(m.origin)) {
                    capturedSegObs = (m as unknown as Record<PropertyKey, ((i: number, t: string) => void) | undefined>)[
                        Object.getOwnPropertySymbols(m).find((s) => s.description === 'fluentread.translation-segment-observer')!
                    ];
                    return new Promise<string[]>((resolve) => { finishDedupSeg = resolve; });
                }
                capturedTokenObs = (m as unknown as Record<PropertyKey, ((d: string, r?: boolean) => void) | undefined>)[
                    TRANSLATION_TOKEN_OBSERVER
                ];
                return new Promise<string>((resolve) => { finishDedupToken = resolve; });
            },
            serializeError: serializeTranslationError,
        })({
            sender: {id: 'ext', tab: {id: 4}, frameId: 0},
            postMessage: (ev) => dedupPortEvents.push(ev),
            onMessage: {addListener: (fn) => { dedupOnMsg = fn; }},
            onDisconnect: {addListener: () => undefined},
        });
        dedupOnMsg({type: 'translate', requestId: 'dedup-tok', message: {origin: 'Shared single'}});
        dedupOnMsg({type: 'translate', requestId: 'dedup-seg', message: {origin: ['Shared batch'], aiMultiSegment: true}});
        await vi.waitFor(() => expect(capturedTokenObs).toBeDefined());
        await vi.waitFor(() => expect(capturedSegObs).toBeDefined());
        dedupOnMsg({type: 'cancel', requestId: 'dedup-tok'});
        dedupOnMsg({type: 'cancel', requestId: 'dedup-seg'});
        capturedTokenObs!('late-delta-after-cancel');
        capturedSegObs!(0, 'late-segment-after-cancel');
        finishDedupToken('final');
        finishDedupSeg(['final']);
        await new Promise((r) => setTimeout(r, 10));
        expect(dedupPortEvents.filter((e) => e.type === 'delta' || e.type === 'segment')).toEqual([]);
    });

    it('recoveryPipeline strips tokenObserver during context-leak and untranslated retries', async () => {
        const cfg = normalizeConfig({
            service: services.openai,
            from: 'en',
            to: 'zh-Hans',
            useCache: false,
            enableAIContext: true,
            token: {openai: 'sk-test'},
            model: {openai: 'gpt-4o-mini'},
        });
        const streamObserved: boolean[] = [];
        let mode: 'leak' | 'untranslated' = 'leak';
        let attempt = 0;
        const broker = createTestBroker({
            config: cfg,
            providers: {
                openai: async (req) => {
                    attempt += 1;
                    const obs = req[TRANSLATION_STREAM_OBSERVER] as ((d: string) => void) | undefined;
                    streamObserved.push(Boolean(obs));
                    if (mode === 'leak' && attempt === 1) {
                        obs?.('<webpage_context>leaked');
                        return '<webpage_context>leaked';
                    }
                    if (mode === 'untranslated' && attempt === 1) {
                        const echoed = 'This complete English paragraph clearly needs translation into Chinese.';
                        obs?.(echoed);
                        return echoed;
                    }
                    obs?.('SHOULD NOT STREAM');
                    return '干净的最终译文';
                },
            },
        });

        // 1. Page context leak recovery
        const leakDeltas: string[] = [];
        const leakMsg = {
            origin: 'Hello',
            pageContext: 'Reference webpage material.',
        };
        Object.defineProperty(leakMsg, TRANSLATION_TOKEN_OBSERVER, {
            value: (d: string) => leakDeltas.push(d),
        });
        expect(await broker.translateWithCache(leakMsg)).toBe('干净的最终译文');
        expect(streamObserved).toEqual([true, false]);
        expect(leakDeltas).toEqual(['<webpage_context>leaked']);

        // 2. Untranslated echo recovery
        mode = 'untranslated';
        attempt = 0;
        streamObserved.length = 0;
        const echoDeltas: string[] = [];
        const echoOrigin = 'This complete English paragraph clearly needs translation into Chinese.';
        const echoMsg = {
            origin: echoOrigin,
            enableAIContext: false,
        };
        Object.defineProperty(echoMsg, TRANSLATION_TOKEN_OBSERVER, {
            value: (d: string) => echoDeltas.push(d),
        });
        expect(await broker.translateWithCache(echoMsg)).toBe('干净的最终译文');
        expect(streamObserved).toEqual([true, false]);
        expect(echoDeltas).toEqual([echoOrigin]);
    });
});

describe('Client translateTextStreaming', () => {
    it('streams deltas with reset/callback-isolation, handles fallbacks, abort, disconnect recovery, and SW-restart pageContextId recovery', async () => {
        vi.resetModules();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const sentMessages: Array<Record<string, unknown>> = [];
        let portMsg: ((ev: unknown) => void) | undefined;
        let portDisc: (() => void) | undefined;
        let hasConnect = true;
        let portMode: 'stream' | 'reset' | 'malformed' | 'empty-done' | 'disconnect' | 'disconnect-empty' | 'sw-restart' | 'hang' = 'stream';
        let swRestartTriggered = false;
        const cancelledIds: string[] = [];

        const fakePort = {
            postMessage: vi.fn((raw: Record<string, unknown>) => {
                if (raw.type === 'cancel') {
                    cancelledIds.push(String(raw.requestId));
                    return;
                }
                if (raw.type !== 'translate') return;
                const reqId = String(raw.requestId);
                const msg = raw.message as Record<string, unknown>;
                queueMicrotask(() => {
                    if (portMode === 'hang') return;
                    if (portMode === 'disconnect' || portMode === 'disconnect-empty') {
                        portMsg?.({type: 'delta', requestId: reqId, delta: '断前'});
                        portDisc?.();
                        return;
                    }
                    if (portMode === 'sw-restart' && !swRestartTriggered && msg.pageContextId && !msg.pageContext) {
                        swRestartTriggered = true;
                        portMsg?.({
                            type: 'error',
                            requestId: reqId,
                            error: {
                                marker: 'fluentread-translation-error-v1',
                                message: 'unknown ctx',
                                kind: 'bad-request',
                                retryable: true,
                                code: TRANSLATION_PAGE_CONTEXT_UNKNOWN_CODE,
                            },
                        });
                        return;
                    }
                    if (portMode === 'malformed') {
                        portMsg?.({type: 'done', requestId: reqId, result: ['bad-array']});
                        return;
                    }
                    if (portMode === 'empty-done') {
                        portMsg?.({type: 'done', requestId: reqId, result: ''});
                        return;
                    }
                    if (portMode === 'reset') {
                        portMsg?.({type: 'segment', requestId: reqId, index: 0, text: 'ignored-cross-type'});
                        portMsg?.({type: 'delta', requestId: reqId, delta: ''}); // empty non-reset ignored
                        portMsg?.({type: 'delta', requestId: reqId, delta: '旧'});
                        portMsg?.({type: 'delta', requestId: reqId, delta: '', reset: true});
                        portMsg?.({type: 'delta', requestId: reqId, delta: '新', reset: true});
                        portMsg?.({type: 'delta', requestId: reqId, delta: '译'});
                        portMsg?.({type: 'done', requestId: reqId, result: '新译'});
                        return;
                    }
                    portMsg?.({type: 'delta', requestId: reqId, delta: '你'});
                    portMsg?.({type: 'delta', requestId: reqId, delta: '好'});
                    portMsg?.({type: 'done', requestId: reqId, result: '你好'});
                });
            }),
            onMessage: {addListener: (fn: (ev: unknown) => void) => { portMsg = fn; }},
            onDisconnect: {addListener: (fn: () => void) => { portDisc = fn; }},
        };

        vi.doMock('webextension-polyfill', () => ({
            default: {
                runtime: {
                    sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
                        sentMessages.push(msg);
                        if (portMode === 'disconnect-empty') return '';
                        return `FB:${String(msg.origin)}`;
                    }),
                    get connect() {
                        return hasConnect ? (() => fakePort) : undefined;
                    },
                },
            },
        }));
        const mockCfg = normalizeConfig({
            service: services.openai,
            from: 'en',
            to: 'zh-Hans',
            enableAIContext: true,
            token: {openai: 'sk-1'},
            model: {openai: 'gpt-4o-mini'},
        });
        vi.doMock('@/src/services/config/store', () => ({
            config: mockCfg,
            requestConfigCountIncrement: vi.fn(async () => 1),
        }));
        vi.doMock('@/src/platform/storage/credentialContext', () => ({
            isTrustedCredentialStorageContext: () => false,
        }));

        const client = await import('@/src/services/translation/client');
        client.resetRegisteredPageContextIdsForTesting();

        // 1. Happy path single-text streaming + throwing onDelta isolation
        const seen: Array<[string, string]> = [];
        const res1 = await client.translateTextStreaming('Hello', 'Title', {skipLanguageDetection: true}, (d, acc) => {
            seen.push([d, acc]);
            if (d === '你') throw new Error('ui callback err');
        });
        expect(res1).toBe('你好');
        expect(seen).toEqual([['你', '你'], ['好', '你好']]);
        expect(warnSpy).toHaveBeenCalled();

        // 2. Reset events + empty delta + cross-type segment ignored
        portMode = 'reset';
        const resetSeen: Array<[string, string]> = [];
        expect(await client.translateTextStreaming('Reset test', 'Title', {skipLanguageDetection: true}, (d, acc) => {
            resetSeen.push([d, acc]);
        })).toBe('新译');
        expect(resetSeen).toEqual([['旧', '旧'], ['', ''], ['新', '新'], ['译', '新译']]);

        // Cross-type delta ignored on batch request
        const batchPortSpy = fakePort.postMessage;
        batchPortSpy.mockImplementationOnce((raw: Record<string, unknown>) => {
            const reqId = String(raw.requestId);
            queueMicrotask(() => {
                portMsg?.({type: 'delta', requestId: reqId, delta: 'ignored-delta'});
                portMsg?.({type: 'segment', requestId: reqId, index: 0, text: '甲'});
                portMsg?.({type: 'done', requestId: reqId, result: ['甲']});
            });
        });
        expect(await client.translateTextBatchStreaming(['A'], 'Title', {skipLanguageDetection: true}, () => undefined)).toEqual(['甲']);

        // 3. Language detection skip (already zh-Hans) returns origin with 0 port/sendMessage calls
        const callsBeforeSkip = fakePort.postMessage.mock.calls.length;
        expect(await client.translateTextStreaming('已经是中文文本了', 'Title', {}, () => undefined)).toBe('已经是中文文本了');
        expect(fakePort.postMessage.mock.calls.length).toBe(callsBeforeSkip);

        // Non-target text passes through language detection (evidence check) and streams
        portMode = 'stream';
        expect(await client.translateTextStreaming('This is an English paragraph for testing.', 'Title', {}, () => undefined)).toBe('你好');

        // 4. Transparent fallbacks to translateText
        expect(await client.translateTextStreaming('NoCb', 'Title', {skipLanguageDetection: true})).toBe('FB:NoCb');
        expect(await client.translateTextStreaming('   ', 'Title', {skipLanguageDetection: true}, () => undefined)).toBe('   ');
        expect(await client.translateTextStreaming('Slot', 'Title', {skipLanguageDetection: true, validateTranslationSlots: true}, () => undefined)).toBe('FB:Slot');
        expect(await client.translateTextStreaming('Code', 'Title', {skipLanguageDetection: true, validateInlineCodeTranslation: true}, () => undefined)).toBe('FB:Code');
        expect(await client.translateTextStreaming('Google', 'Title', {skipLanguageDetection: true, serviceOverride: services.google}, () => undefined)).toBe('FB:Google');
        hasConnect = false;
        portDisc?.();
        expect(await client.translateTextStreaming('NoPort', 'Title', {skipLanguageDetection: true}, () => undefined)).toBe('FB:NoPort');
        hasConnect = true;

        // 5. Malformed non-string done & empty done -> origin
        portMode = 'malformed';
        await expect(client.translateTextStreaming('BadDone', 'Title', {skipLanguageDetection: true}, () => undefined))
            .rejects.toThrow('单条翻译返回格式异常');
        portMode = 'empty-done';
        expect(await client.translateTextStreaming('KeepOrigin', 'Title', {skipLanguageDetection: true}, () => undefined))
            .toBe('KeepOrigin');

        // 6. Port disconnect fallback inside same queue lease (non-empty and empty fallback)
        portMode = 'disconnect';
        expect(await client.translateTextStreaming('AfterDisc', 'Title', {skipLanguageDetection: true}, () => undefined))
            .toBe('FB:AfterDisc');
        portMode = 'disconnect-empty';
        expect(await client.translateTextStreaming('EmptyFb', 'Title', {skipLanguageDetection: true}, () => undefined))
            .toBe('EmptyFb');

        // 7. SW-restart pageContextId recovery on single-text stream
        portMode = 'stream';
        const longCtx = 'Long shared article context for single streaming SW recovery. '.repeat(15);
        expect(await client.translateTextStreaming('First ctx', 'Title', {skipLanguageDetection: true, pageContext: longCtx}, () => undefined)).toBe('你好');
        portMode = 'sw-restart';
        expect(await client.translateTextStreaming('Second ctx', 'Title', {skipLanguageDetection: true, pageContext: longCtx}, () => undefined)).toBe('你好');
        expect(swRestartTriggered).toBe(true);

        // 8. AbortSignal cancellation sends {type:'cancel', requestId}
        portMode = 'hang';
        const ac = new AbortController();
        const callsBeforeHang = fakePort.postMessage.mock.calls.length;
        const hangPromise = client.translateTextStreaming('CancelMe', 'Title', {skipLanguageDetection: true, signal: ac.signal}, () => undefined);
        await vi.waitFor(() => expect(fakePort.postMessage.mock.calls.length).toBeGreaterThan(callsBeforeHang));
        ac.abort();
        await expect(hangPromise).rejects.toThrow('翻译已取消');
        expect(cancelledIds.length).toBeGreaterThan(0);

        portDisc?.();
        vi.doUnmock('webextension-polyfill');
        vi.doUnmock('@/src/services/config/store');
        vi.doUnmock('@/src/platform/storage/credentialContext');
        vi.resetModules();
        warnSpy.mockRestore();
    });
});
