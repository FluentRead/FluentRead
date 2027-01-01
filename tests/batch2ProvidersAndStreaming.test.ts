/**
 * @file tests/batch2ProvidersAndStreaming.test.ts
 * Verifies Batch 2 provider SSE streaming, prompt prefix-cache splitting, single-pass
 * OpenAI transport normalization, native-batch provider limits/concurrency, Google
 * non-batch concurrency, and free-translation zero-roundtrip marker safety.
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import {buildClaudeUserContent, buildOrderedPromptBlocks} from '@/src/services/translation/promptBlocks';
import {
    claudeMsgTemplate,
    commonMsgTemplate,
    deepseekMsgTemplate,
    deepseekResponsesMsgTemplate,
    geminiMsgTemplate,
    tongyiMsgTemplate,
} from '@/src/services/translation/templates';
import {
    attachTranslationImageInput,
    attachTranslationModelUsageObserver,
    attachTranslationProviderConfig,
    attachTranslationRequestScheduler,
    createTranslationProviderConfigSnapshot,
} from '@/src/services/translation/requestSnapshot';
import {createTranslationRequestScheduler, TranslationRequestCooldownError} from '@/src/services/translation/requestScheduler';
import {
    TRANSLATION_COMPACT_BATCH,
    TRANSLATION_STREAM_OBSERVER,
    type TranslationProviderRequest,
} from '@/src/services/translation/types';
import {attachSseErrorUsage, executeAiJsonRequest, getSseErrorUsage, parseOpenAiChatSse, readSseEvents} from '@/src/providers/translation/aiHttp';
import claude from '@/src/providers/translation/claude';
import gemini from '@/src/providers/translation/gemini';
import deepseek from '@/src/providers/translation/deepseek';
import tongyi from '@/src/providers/translation/tongyi';
import zhipu from '@/src/providers/translation/zhipu';
import {translateOpenAICompatible, type OpenAICompatibleExecution} from '@/src/providers/translation/ai-sdk/openai-transport';
import {standaloneOpenAIExecution} from '@/src/providers/translation/ai-sdk/openai-http';
import {normalizeAiSdkError} from '@/src/providers/translation/ai-sdk/errors';
import {NATIVE_BATCH_PROVIDER_LIMITS} from '@/src/core/translation/nativeBatch';
import {translateNativeTextBatch} from '@/src/providers/translation/native-batch';
import {translateGoogleTexts} from '@/src/providers/translation/google';
import {normalizeOpenAICompatibleUsage} from '@/src/providers/translation/usage';
import {withProviderSnapshot} from './helpers/providerSnapshot';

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

function makeStreamingMessage(
    service: string,
    overrides: Partial<Config> = {},
    origin = '["Hello","World"]',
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
    const snapshot = Object.freeze({
        ...createTranslationProviderConfigSnapshot(cfg),
        [TRANSLATION_COMPACT_BATCH]: true as const,
    });
    return attachTranslationProviderConfig({
        origin,
        serviceOverride: service,
        [TRANSLATION_STREAM_OBSERVER]: onDelta,
        ...extra,
    }, snapshot);
}

afterEach(() => {
    setRuntimeFetch();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Batch 2 prompt prefix-cache splitting and stream flags', () => {
    it('splits dynamic discourse_evidence and subtitle_context out of cacheable pageContext while preserving prefix and Issue #352 order', () => {
        const blocks = buildOrderedPromptBlocks({
            staticRules: ['Static rule'],
            pageContext: '<webpage_context>\nSummary\n</webpage_context>',
            dynamicContext: '<discourse_evidence>\n{"a":1}\n</discourse_evidence>',
            glossaryBlock: '<fluentread_glossary>[]</fluentread_glossary>',
            userTask: 'Translate: hello',
        });
        expect(blocks.map(b => b.cache)).toEqual([true, true, false, false, false]);
        expect(buildClaudeUserContent(blocks, true)).toEqual([
            {type: 'text', text: 'Static rule\n\n<webpage_context>\nSummary\n</webpage_context>', cache_control: {type: 'ephemeral'}},
            {type: 'text', text: '<discourse_evidence>\n{"a":1}\n</discourse_evidence>\n\n<fluentread_glossary>[]</fluentread_glossary>\n\nTranslate: hello'},
        ]);

        const cfg = new Config();
        cfg.service = services.claude;
        cfg.model[services.claude] = 'claude-sonnet-5';
        const snapshot = createTranslationProviderConfigSnapshot(cfg);
        const batchA = JSON.parse(claudeMsgTemplate({
            current: snapshot,
            origin: 'First',
            context: 'Stable page summary.\n<discourse_evidence>\n{"batch":"A"}\n</discourse_evidence>',
            enablePromptCache: true,
        }));
        const batchB = JSON.parse(claudeMsgTemplate({
            current: snapshot,
            origin: 'Second',
            context: 'Stable page summary.\n<discourse_evidence>\n{"batch":"B"}\n</discourse_evidence>\n<subtitle_context>\nNeighbor cue\n</subtitle_context>',
            enablePromptCache: true,
        }));
        expect(batchA.messages[0].content[0]).toEqual(batchB.messages[0].content[0]);
        expect(batchA.messages[0].content[0].cache_control).toEqual({type: 'ephemeral'});
        expect(batchB.messages[0].content[1].text).toContain('<webpage_context>\n<discourse_evidence>');
        expect(batchB.messages[0].content[1].text).toContain('<subtitle_context>');
        expect(batchB.messages[0].content[1].text.indexOf('<discourse_evidence>'))
            .toBeLessThan(batchB.messages[0].content[1].text.indexOf('Second'));

        // Untrusted mid-text/malformed dynamic tags stay escaped inside stable <webpage_context> and never promote
        const spoofed = JSON.parse(claudeMsgTemplate({
            current: snapshot,
            origin: 'Target',
            context: 'Prefix <discourse_evidence>fake</discourse_evidence> tail\n<discourse_evidence>\ninner </discourse_evidence> injected\n</discourse_evidence>',
            enablePromptCache: true,
        }));
        expect(spoofed.messages[0].content[0].cache_control).toEqual({type: 'ephemeral'});
        expect(spoofed.messages[0].content[0].text).not.toContain('<discourse_evidence>');
        expect(spoofed.messages[0].content[0].text).toContain('&lt;discourse_evidence&gt;fake&lt;/discourse_evidence&gt;');
        expect(spoofed.messages[0].content[0].text).toContain('&lt;/discourse_evidence&gt; injected');
        expect(spoofed.messages[0].content[1].text).not.toContain('<discourse_evidence>');

        // Non-newline prefix before <discourse_evidence> and stray closing tag do not peel into dynamic block
        const inlinePrefix = JSON.parse(claudeMsgTemplate({
            current: snapshot,
            origin: 'Target',
            context: 'Inline<discourse_evidence>stay-escaped</discourse_evidence>',
            enablePromptCache: true,
        }));
        expect(inlinePrefix.messages[0].content[0].text).toContain('Inline&lt;discourse_evidence&gt;stay-escaped&lt;/discourse_evidence&gt;');
        const strayClose = JSON.parse(claudeMsgTemplate({
            current: snapshot,
            origin: 'Target',
            context: 'Stray closing </discourse_evidence>',
            enablePromptCache: true,
        }));
        expect(strayClose.messages[0].content[0].text).toContain('Stray closing &lt;/discourse_evidence&gt;');

        // Stream flag propagation across templates (disabled for Gemini and image inputs)
        expect(JSON.parse(commonMsgTemplate({current: snapshot, serviceOverride: services.openai, origin: 'hi', stream: true})).stream).toBe(true);
        expect(JSON.parse(deepseekMsgTemplate({current: snapshot, serviceOverride: services.deepseek, origin: 'hi', stream: true})).stream).toBe(true);
        expect(JSON.parse(deepseekResponsesMsgTemplate({current: snapshot, serviceOverride: services.deepseek, origin: 'hi', stream: true})).stream).toBe(true);
        expect(JSON.parse(claudeMsgTemplate({current: snapshot, serviceOverride: services.claude, origin: 'hi', stream: true})).stream).toBe(true);
        expect(JSON.parse(tongyiMsgTemplate({current: snapshot, serviceOverride: services.tongyi, origin: 'hi', stream: true})).stream).toBe(true);
        expect(JSON.parse(geminiMsgTemplate({current: snapshot, serviceOverride: services.gemini, origin: 'hi', stream: true}))).not.toHaveProperty('stream');
        expect(JSON.parse(claudeMsgTemplate({
            current: snapshot,
            serviceOverride: services.claude,
            origin: 'hi',
            stream: true,
            imageInput: 'data:image/png;base64,AAAA',
        })).stream).toBe(false);
    });
});

describe('Batch 2 aiHttp SSE primitives', () => {
    it('handles split chunks, CRLF, UTF-8 multibyte tails, event resets, abort, missing body, and reader cancel errors', async () => {
        const encoded = new TextEncoder().encode('event: msg\r\ndata: {"t":"中');
        const splitAt = encoded.length - 1;
        const part1 = encoded.slice(0, splitAt);
        const part2 = encoded.slice(splitAt);
        const tail = new TextEncoder().encode('文"}\r\n\r\ndata: [DONE]\r\n\r\ndata: {"tail":1}');
        const events: Array<[string, string]> = [];
        await readSseEvents(
            sseResponse([part1, part2, tail]),
            new AbortController().signal,
            (payload, eventName) => events.push([eventName, payload]),
        );
        expect(events).toEqual([
            ['msg', '{"t":"中文"}'],
            ['', '{"tail":1}'],
        ]);

        // Trailing non-empty UTF-8 flush (no trailing newline) and ignoring non-data lines
        const rawTrailing = new Uint8Array([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0x7b, 0x7d]);
        const trailingEvents: string[] = [];
        await readSseEvents(sseResponse([rawTrailing]), new AbortController().signal, payload => trailingEvents.push(payload));
        expect(trailingEvents).toEqual(['{}']);

        await expect(readSseEvents(
            new Response(null, {status: 200}),
            new AbortController().signal,
            () => undefined,
        )).rejects.toThrow('缺少数据体');

        const aborted = new AbortController();
        aborted.abort();
        await expect(readSseEvents(
            sseResponse(['data: {"a":1}\n']),
            aborted.signal,
            () => undefined,
        )).rejects.toMatchObject({name: 'AbortError'});

        // Reader cancel failure must not mask error and must release lock
        const releaseLock = vi.fn();
        const failingReader = {
            read: vi.fn(async () => ({done: false as const, value: new TextEncoder().encode('event: x\n')})),
            cancel: vi.fn(async () => { throw new Error('cancel boom'); }),
            releaseLock,
        };
        const fakeResp = {body: {getReader: () => failingReader}} as unknown as Response;
        const cancelCtrl = new AbortController();
        failingReader.read.mockImplementationOnce(async () => {
            cancelCtrl.abort();
            return {done: false, value: new TextEncoder().encode('data: {"x":1}\n')};
        });
        await expect(readSseEvents(fakeResp, cancelCtrl.signal, () => undefined)).rejects.toMatchObject({name: 'AbortError'});
        expect(releaseLock).toHaveBeenCalledOnce();

        // Reader rejection propagates and releases lock
        const rejectReader = {
            read: vi.fn(async () => { throw new Error('stream read boom'); }),
            cancel: vi.fn(async () => undefined),
            releaseLock: vi.fn(),
        };
        await expect(readSseEvents(
            {body: {getReader: () => rejectReader}} as unknown as Response,
            new AbortController().signal,
            () => undefined,
        )).rejects.toThrow('stream read boom');
        expect(rejectReader.releaseLock).toHaveBeenCalledOnce();

        // Abort flipping true right as reader.read() resolves triggers post-read abort check
        let flippedAborted = false;
        const flipSignal = {
            get aborted() { return flippedAborted; },
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        } as unknown as AbortSignal;
        const flipReader = {
            read: vi.fn(async () => {
                flippedAborted = true;
                return {done: false as const, value: new TextEncoder().encode('data: {"a":1}\n')};
            }),
            cancel: vi.fn(async () => undefined),
            releaseLock: vi.fn(),
        };
        await expect(readSseEvents(
            {body: {getReader: () => flipReader}} as unknown as Response,
            flipSignal,
            () => undefined,
        )).rejects.toMatchObject({name: 'AbortError'});

        // Usage error helpers handle non-Error inputs and undefined usage safely
        expect(getSseErrorUsage('not-an-error')).toBeUndefined();
        const plainError = new Error('no usage');
        expect(attachSseErrorUsage(plainError, undefined)).toBe(plainError);
        expect(getSseErrorUsage(plainError)).toBeUndefined();
    });

    it('parseOpenAiChatSse handles valid stream, malformed JSON, truncation, empty stream, and post-stream abort', async () => {
        const deltas: string[] = [];
        const parsed = await parseOpenAiChatSse(
            sseResponse([
                'data: bad-json\n',
                'data: {"model":"m-real","choices":[]}\n',
                'data: {"choices":[{"delta":{"content":"你"}}]}\n',
                'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n',
            ]),
            new AbortController().signal,
            d => deltas.push(d),
            'm-cfg',
            normalizeOpenAICompatibleUsage,
            'empty',
        );
        expect(deltas).toEqual(['你', '好']);
        expect(parsed.text).toBe('你好');
        expect(parsed.usage.actualModel).toBe('m-real');

        await expect(parseOpenAiChatSse(
            sseResponse(['data: {"choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}\n']),
            new AbortController().signal,
            () => undefined,
            'm-cfg',
            normalizeOpenAICompatibleUsage,
            'empty',
        )).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', finishReason: 'length'});

        await expect(parseOpenAiChatSse(
            sseResponse(['data: [DONE]\n']),
            new AbortController().signal,
            () => undefined,
            'm-cfg',
            normalizeOpenAICompatibleUsage,
            'empty',
        )).rejects.toThrow('empty');

        const snap = Object.freeze({
            ...createTranslationProviderConfigSnapshot(new Config()),
            [TRANSLATION_COMPACT_BATCH]: true as const,
        });
        await expect(executeAiJsonRequest({
            message: makeStreamingMessage(services.tongyi),
            current: snap,
            configuredModel: 'm',
            httpErrorLabel: 'err',
            invalidJsonMessage: 'bad',
            fetch: async () => sseResponse(['data: {}\n']),
            resolveUsage: (r, m) => normalizeOpenAICompatibleUsage(r?.usage, m),
            parseResult: () => 'unused',
            parseSse: async () => ({text: 'ok', usage: normalizeOpenAICompatibleUsage(undefined, 'm')}),
        })).resolves.toBe('ok');
        // Verify abort check right after parseSse
        const abortCtrl = new AbortController();
        const msg = makeStreamingMessage(services.tongyi, {}, '["a"]', () => undefined, {abortSignal: abortCtrl.signal});
        await expect(executeAiJsonRequest({
            message: msg,
            current: snap,
            configuredModel: 'm',
            httpErrorLabel: 'err',
            invalidJsonMessage: 'bad',
            fetch: async () => sseResponse(['data: {}\n']),
            resolveUsage: (r, m) => normalizeOpenAICompatibleUsage(r?.usage, m),
            parseResult: () => 'unused',
            parseSse: async () => {
                abortCtrl.abort();
                return {text: 'late', usage: normalizeOpenAICompatibleUsage(undefined, 'm')};
            },
        })).rejects.toMatchObject({name: 'AbortError'});
    });
});

describe('Batch 2 native LLM provider SSE wiring', () => {
    it('claude streams SSE, validates error/tool_use/max_tokens, and falls back to JSON', async () => {
        const deltas: string[] = [];
        const observations: any[] = [];
        let capturedBody: any;
        setRuntimeFetch(async (_url, init) => {
            capturedBody = JSON.parse(String(init?.body));
            return sseResponse([
                'data: invalid\n',
                'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-actual","usage":{"input_tokens":5}}}\n\n',
                'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"thinking"}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你"}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"好"}}\n\n',
                'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
            ]);
        });
        const msg = attachTranslationModelUsageObserver(
            makeStreamingMessage(services.claude, {}, '["Hello"]', d => deltas.push(d)),
            o => observations.push(o),
        );
        await expect(claude(msg)).resolves.toBe('你好');
        expect(capturedBody.stream).toBe(true);
        expect(capturedBody.system[0].cache_control).toEqual({type: 'ephemeral'});
        expect(deltas).toEqual(['你', '好']);
        expect(observations[0]).toMatchObject({outcome: 'success', actualModel: 'claude-actual'});

        // max_tokens truncation
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"part"}}\n',
            'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n',
        ]));
        await expect(claude(makeStreamingMessage(services.claude))).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});

        // error event & invalid block
        setRuntimeFetch(async () => sseResponse(['event: error\ndata: {"type":"error","error":{"message":"boom"}}\n']));
        await expect(claude(makeStreamingMessage(services.claude))).rejects.toThrow('Claude 响应未完整完成');

        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"content_block_start","content_block":{"type":"tool_use"}}\n',
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n',
        ]));
        await expect(claude(makeStreamingMessage(services.claude))).rejects.toThrow('Claude 响应未完整完成');

        // JSON fallback when upstream ignores stream:true
        setRuntimeFetch(async () => new Response(JSON.stringify({
            model: 'claude-sonnet-5',
            stop_reason: 'end_turn',
            content: [{type: 'text', text: 'json-ok'}],
        }), {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(claude(makeStreamingMessage(services.claude))).resolves.toBe('json-ok');

        // Post-stream abort check
        const abortCtrl = new AbortController();
        setRuntimeFetch(async () => {
            abortCtrl.abort();
            return sseResponse(['data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}\n']);
        });
        await expect(claude(makeStreamingMessage(services.claude, {}, '["a"]', () => undefined, {abortSignal: abortCtrl.signal})))
            .rejects.toMatchObject({name: 'AbortError'});
    });

    it('gemini uses :streamGenerateContent?alt=sse on official endpoint, skips thought parts, handles MAX_TOKENS and empty output', async () => {
        const deltas: string[] = [];
        let capturedUrl = '';
        let capturedBody: any;
        setRuntimeFetch(async (url, init) => {
            capturedUrl = String(url);
            capturedBody = JSON.parse(String(init?.body));
            return sseResponse([
                'data: not-json\n',
                'data: {"candidates":[]}\n',
                'data: {"modelVersion":"gemini-2.5-real","candidates":[{"content":{"parts":[{"text":"think","thought":true},{"text":"第"}]}}]}\n',
                'data: {"candidates":[{"content":{"parts":[{"text":"一段"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2,"totalTokenCount":6}}\n',
            ]);
        });
        const observations: any[] = [];
        const msg = attachTranslationModelUsageObserver(
            makeStreamingMessage(services.gemini, {}, '["Hi"]', d => deltas.push(d)),
            o => observations.push(o),
        );
        await expect(gemini(msg)).resolves.toBe('第一段');
        expect(capturedUrl).toContain(':streamGenerateContent?alt=sse');
        expect(capturedBody).not.toHaveProperty('stream');
        expect(deltas).toEqual(['第', '一段']);
        expect(observations[0]).toMatchObject({outcome: 'success', actualModel: 'gemini-2.5-real'});

        setRuntimeFetch(async () => sseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"cut"}]},"finishReason":"MAX_TOKENS"}]}\n',
        ]));
        await expect(gemini(makeStreamingMessage(services.gemini))).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});

        setRuntimeFetch(async () => sseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"thought","thought":true}]}}]}\n',
        ]));
        await expect(gemini(makeStreamingMessage(services.gemini))).rejects.toThrow('Gemini 返回数据格式异常：缺少文本内容');
    });

    it('deepseek streams both Chat and Responses SSE, handles fallback output_text, incomplete, and truncation', async () => {
        const chatDeltas: string[] = [];
        let body: any;
        setRuntimeFetch(async (_url, init) => {
            body = JSON.parse(String(init?.body));
            return sseResponse([
                'data: {"model":"deepseek-v4","choices":[{"delta":{"content":"chat-"}}]}\n',
                'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n',
            ]);
        });
        await expect(deepseek(makeStreamingMessage(services.deepseek, {}, '["a"]', d => chatDeltas.push(d)))).resolves.toBe('chat-ok');
        expect(body.stream).toBe(true);
        expect(chatDeltas).toEqual(['chat-', 'ok']);

        // Responses SSE with deltas
        const respDeltas: string[] = [];
        setRuntimeFetch(async (_url, init) => {
            body = JSON.parse(String(init?.body));
            return sseResponse([
                'data: bad\n',
                'data: {"type":"response.output_text.delta","delta":"resp-"}\n',
                'event: response.completed\ndata: {"response":{"model":"ds-r","status":"completed","usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}\n',
            ]);
        });
        await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'}, '["a"]', d => respDeltas.push(d))))
            .resolves.toBe('resp-');
        expect(body.stream).toBe(true);
        expect(respDeltas).toEqual(['resp-']);

        // Responses SSE fallback to readResponsesApiText when zero deltas
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"response.completed","response":{"status":"completed","output_text":"final-only"}}\n',
        ]));
        await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'}))).resolves.toBe('final-only');

        // Responses SSE incomplete (max_output_tokens vs other) & empty text
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n',
        ]));
        await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'})))
            .rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', finishReason: 'max_output_tokens'});

        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"response.failed","response":{"status":"failed","error":{"message":"fail"}}}\n',
        ]));
        await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'})))
            .rejects.toThrow('DeepSeek Responses 未完整完成');

        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"response.completed","response":{"status":"completed"}}\n',
        ]));
        await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'})))
            .rejects.toThrow('缺少 Responses API 输出文本');
    });

    it('tongyi and zhipu stream SSE and handle length truncation cleanly', async () => {
        const tongyiDeltas: string[] = [];
        let tongyiBody: any;
        setRuntimeFetch(async (_url, init) => {
            tongyiBody = JSON.parse(String(init?.body));
            return sseResponse(['data: {"choices":[{"delta":{"content":"通义"},"finish_reason":"stop"}]}\n']);
        });
        await expect(tongyi(makeStreamingMessage(services.tongyi, {}, '["a"]', d => tongyiDeltas.push(d)))).resolves.toBe('通义');
        expect(tongyiBody.stream).toBe(true);
        expect(tongyiDeltas).toEqual(['通义']);

        // qwen-mt stays non-streaming
        setRuntimeFetch(async (_url, init) => {
            tongyiBody = JSON.parse(String(init?.body));
            return new Response(JSON.stringify({choices: [{message: {content: 'ok'}}]}), {status: 200, headers: {'content-type': 'application/json'}});
        });
        await expect(tongyi(makeStreamingMessage(services.tongyi, {}, 'hi', () => undefined, {modelOverride: 'qwen-mt-plus'}))).resolves.toBe('ok');
        expect(tongyiBody).not.toHaveProperty('stream');

        // tongyi JSON compactBatch length truncation
        setRuntimeFetch(async () => new Response(JSON.stringify({
            choices: [{message: {content: 'cut'}, finish_reason: 'length'}],
        }), {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(tongyi(makeStreamingMessage(services.tongyi))).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});

        // zhipu SSE
        const zhipuDeltas: string[] = [];
        let zhipuBody: any;
        setRuntimeFetch(async (_url, init) => {
            zhipuBody = JSON.parse(String(init?.body));
            return sseResponse(['data: {"choices":[{"delta":{"content":"智谱"},"finish_reason":"stop"}]}\n']);
        });
        await expect(zhipu(makeStreamingMessage(services.zhipu, {}, '["a"]', d => zhipuDeltas.push(d)))).resolves.toBe('智谱');
        expect(zhipuBody.stream).toBe(true);
        expect(zhipuDeltas).toEqual(['智谱']);
    });
});

describe('Batch 2 openai-transport single-pass read, SSE chunk buffer & scheduled array concurrency', () => {
    it('streams the selected LLM Hub model over Chat Completions with its own key', async () => {
        const deltas: string[] = [];
        setRuntimeFetch(async (url, init) => {
            expect(String(url)).toBe('https://api.llmhub.com.cn/v1/chat/completions');
            expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key');
            expect(JSON.parse(String(init?.body))).toMatchObject({model: 'qwen4-max', stream: true});
            return sseResponse([
                'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n',
                'data: [DONE]\n\n',
            ]);
        });
        const message = makeStreamingMessage(services.llmhub, {disabledTranslationServices: []}, '["Hello"]', d => deltas.push(d));
        await expect(translateOpenAICompatible(message, standaloneOpenAIExecution)).resolves.toBe('你好');
        expect(deltas).toEqual(['你', '好']);
    });

    it('handles multi-chunk SSE lines, tail bytes, response.text() failures, and scheduled quotaScope concurrency', async () => {
        const encoded = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"甲');
        const splitAt = encoded.length - 1;
        setRuntimeFetch(async () => sseResponse([
            encoded.slice(0, splitAt),
            encoded.slice(splitAt),
            new TextEncoder().encode('乙"}}]}\n'),
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"丙"},"finish_reason":"stop"}]}\ndata: '),
            new Uint8Array([0xe4]),
        ]));
        const deltas: string[] = [];
        const streamRes = await translateOpenAICompatible(
            makeStreamingMessage(services.openai, {}, '["a"]', d => deltas.push(d)),
            standaloneOpenAIExecution,
        );
        expect(streamRes).toBe('甲乙丙');
        expect(deltas).toEqual(['甲乙', '丙']);

        // response.text() throws -> throws explicit LlmTransportError instead of returning broken Response
        const brokenTextResp = {
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: new Headers({'content-type': 'application/json'}),
            text: vi.fn(async () => { throw new Error('read error'); }),
            body: null,
        } as unknown as Response;
        setRuntimeFetch(async () => brokenTextResp);
        const exec: OpenAICompatibleExecution = {
            run: async (call) => {
                await call.fetch('https://fixture.invalid/v1/chat/completions', {signal: call.signal});
                return 'unreachable';
            },
            normalizeError: normalizeAiSdkError,
        };
        const openAiCfg = {service: services.openai, model: {openai: 'gpt-4o-mini'}, token: {openai: 'test-key'}, user_role: {openai: '{{origin}}'}, translationMaxRetries: 0};
        await expect(translateOpenAICompatible(withProviderSnapshot({origin: 'x', serviceOverride: services.openai}, openAiCfg), exec))
            .rejects.toMatchObject({name: 'LlmTransportError', kind: 'response', retryable: true, statusCode: 200});

        // Scheduled quotaScope array runs with bounded concurrency 2
        const scheduler = createTranslationRequestScheduler(() => ({maxConcurrentTranslations: 4}));
        let active = 0;
        let maxActive = 0;
        const releaseQueue: Array<() => void> = [];
        setRuntimeFetch(async (_url, init) => {
            const payload = JSON.parse(String(init?.body));
            const text = String(payload.messages[1].content);
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise<void>(resolve => releaseQueue.push(resolve));
            active -= 1;
            return new Response(JSON.stringify({choices: [{message: {content: `译:${text}`}}]}), {status: 200, headers: {'content-type': 'application/json'}});
        });
        const scheduledReq = attachTranslationRequestScheduler(
            withProviderSnapshot({origin: ['one', 'two', 'three'], serviceOverride: services.openai, requestTimeoutMs: 5_000}, openAiCfg),
            scheduler,
            {quotaScope: 'openai-batch-test'},
        );
        const batchPromise = translateOpenAICompatible(scheduledReq, standaloneOpenAIExecution);
        await vi.waitFor(() => expect(releaseQueue).toHaveLength(2));
        expect(maxActive).toBe(2);
        releaseQueue.shift()!();
        await vi.waitFor(() => expect(releaseQueue).toHaveLength(2));
        releaseQueue.splice(0).forEach(fn => fn());
        await expect(batchPromise).resolves.toEqual(['译:one', '译:two', '译:three']);

        // Scheduled error fails atomically
        setRuntimeFetch(async () => new Response('boom', {status: 500}));
        await expect(translateOpenAICompatible(
            attachTranslationRequestScheduler(
                withProviderSnapshot({origin: ['a', 'b'], serviceOverride: services.openai, requestTimeoutMs: 5_000}, openAiCfg),
                scheduler,
                {quotaScope: 'openai-batch-err'},
            ),
            standaloneOpenAIExecution,
        )).rejects.toThrow();

        // Image input ignores streamObserver even when compactBatch is true
        setRuntimeFetch(async (_url, init) => {
            expect(JSON.parse(String(init?.body)).stream).toBe(false);
            return new Response(JSON.stringify({choices: [{message: {content: 'img'}}]}), {status: 200, headers: {'content-type': 'application/json'}});
        });
        await expect(translateOpenAICompatible(
            attachTranslationImageInput(makeStreamingMessage(services.openai), 'data:image/png;base64,AAAA'),
            standaloneOpenAIExecution,
        )).resolves.toBe('img');
    });
});

describe('Batch 2 native-batch provider limits and bounded concurrency', () => {
    it('exports expected per-provider limits and enforces maxBytes across ASCII, 2/3/4-byte UTF-8, and lone surrogates', async () => {
        expect(NATIVE_BATCH_PROVIDER_LIMITS.deepl).toMatchObject({maxItems: 50, maxCharacters: 128_000, maxBytes: 131_072});
        expect(NATIVE_BATCH_PROVIDER_LIMITS.googleCloudTranslation).toMatchObject({maxItems: 128, maxCharacters: 30_000});
        expect(NATIVE_BATCH_PROVIDER_LIMITS.azureTranslator).toMatchObject({maxItems: 1_000, maxCharacters: 50_000});

        const translate = vi.fn(async (sources: readonly string[]) => sources.map(s => `译:${s}`));
        const sources = ['a', 'é', '中', '😀', '\ud800x']; // UTF-8 bytes: 1, 2, 3, 4, 4
        const res = await translateNativeTextBatch(sources, translate, undefined, undefined, true, {
            maxItems: 10,
            maxCharacters: 100,
            maxBytes: 6,
            maxConcurrency: 1,
        });
        expect(res).toEqual(sources.map(s => `译:${s}`));
        expect(translate.mock.calls.map(([g]) => g)).toEqual([['a', 'é', '中'], ['😀'], ['\ud800x']]);
    });

    it('runs groups with bounded concurrency and rejects atomically on first failure', async () => {
        let active = 0;
        let maxActive = 0;
        const resolvers: Array<() => void> = [];
        const translate = vi.fn(async (sources: readonly string[]) => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            await new Promise<void>(resolve => resolvers.push(resolve));
            active -= 1;
            return sources.map(s => `译:${s}`);
        });
        const pending = translateNativeTextBatch(['1', '2', '3'], translate, undefined, undefined, true, {
            maxItems: 1,
            maxCharacters: 100,
            maxConcurrency: 2,
        });
        await vi.waitFor(() => expect(resolvers).toHaveLength(2));
        expect(maxActive).toBe(2);
        resolvers.shift()!();
        await vi.waitFor(() => expect(resolvers).toHaveLength(2));
        resolvers.splice(0).forEach(fn => fn());
        await expect(pending).resolves.toEqual(['译:1', '译:2', '译:3']);

        // Failure stops subsequent groups
        const failTranslate = vi.fn(async (sources: readonly string[]) => {
            if (sources[0] === '1') throw new Error('chunk-1 failed');
            return sources.map(s => `译:${s}`);
        });
        await expect(translateNativeTextBatch(['1', '2', '3'], failTranslate, undefined, undefined, true, {
            maxItems: 1,
            maxCharacters: 100,
            maxConcurrency: 2,
        })).rejects.toThrow('chunk-1 failed');
    });
});

describe('Batch 2 google non-batch parallel dispatch abort check', () => {
    it('aborts queued non-batch worker immediately when controller aborts before next entry', async () => {
        vi.useFakeTimers();
        const ctrl = new AbortController();
        const fetchMock = vi.fn(async () => {
            ctrl.abort(new Error('mid-flight stop'));
            return new Response('[["译"]]', {status: 200, headers: {'content-type': 'application/json'}});
        });
        vi.stubGlobal('fetch', fetchMock);
        await expect(translateGoogleTexts(['A', 'B', 'C'], 'en', 'zh', ctrl.signal, 5_000, false))
            .rejects.toThrow('mid-flight stop');
        vi.useRealTimers();
    });
});

describe('Batch 2 remaining branch edge cases', () => {
    it('covers aiHttp comment line, multibyte tail flush, empty delta, and post-stream abort', async () => {
        const events: string[] = [];
        // Leading ":" comment line (non-data) + incomplete UTF-8 lead byte forcing TextDecoder() tail flush
        await readSseEvents(
            sseResponse([': keepalive\n', new Uint8Array([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xe4])]),
            new AbortController().signal,
            payload => events.push(payload),
        );
        expect(events).toHaveLength(1);

        const abortCtrl = new AbortController();
        await expect(parseOpenAiChatSse(
            sseResponse([
                'data: {"choices":[{"delta":{}}]}\n',
                'data: {"choices":[{"delta":{"content":"x"}}]}\n',
            ]),
            abortCtrl.signal,
            () => { abortCtrl.abort(); },
            'm-cfg',
            normalizeOpenAICompatibleUsage,
            'empty',
        )).rejects.toMatchObject({name: 'AbortError'});
    });

    it('covers claude/gemini/deepseek/zhipu SSE & truncation branch edges', async () => {
        // claude empty message_start / message_delta metadata + post-delta abort
        const claudeAbort = new AbortController();
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"message_start","message":{}}\n',
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"a"}}\n',
            'data: {"type":"message_delta","delta":{}}\n',
        ]));
        await expect(claude(makeStreamingMessage(services.claude, {}, '["a"]', () => claudeAbort.abort(), {abortSignal: claudeAbort.signal})))
            .rejects.toMatchObject({name: 'AbortError'});

        // gemini post-delta abort
        const geminiAbort = new AbortController();
        setRuntimeFetch(async () => sseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"a"}]}}]}\n',
        ]));
        await expect(gemini(makeStreamingMessage(services.gemini, {}, '["a"]', () => geminiAbort.abort(), {abortSignal: geminiAbort.signal})))
            .rejects.toMatchObject({name: 'AbortError'});

        // deepseek chat JSON compactBatch length truncation
        setRuntimeFetch(async () => new Response(JSON.stringify({
            choices: [{message: {content: 'cut'}, finish_reason: 'length'}],
        }), {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(deepseek(makeStreamingMessage(services.deepseek))).rejects.toMatchObject({code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID'});

        // zhipu pre-aborted + <think> strip on non-compactBatch
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(zhipu(withProviderSnapshot({origin: 'hi', serviceOverride: services.zhipu, abortSignal: preAborted.signal}, {
            service: services.zhipu,
            token: {zhipu: 'id.secret'},
            model: {zhipu: 'glm-4.6-flash'},
        }))).rejects.toMatchObject({name: 'AbortError'});
        setRuntimeFetch(async () => new Response(JSON.stringify({
            choices: [{message: {content: '<think>reasoning</think>最终译文'}}],
        }), {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(zhipu(withProviderSnapshot({origin: 'hi', serviceOverride: services.zhipu}, {
            service: services.zhipu,
            token: {zhipu: 'id.secret'},
            model: {zhipu: 'glm-4.6-flash'},
        }))).resolves.toBe('最终译文');
    });

    it('covers concurrent dual-failure branches in native-batch, openai-transport, and openai-transport !sawEvent', async () => {
        const dualFail = vi.fn(async (sources: readonly string[]) => {
            await Promise.resolve();
            throw new Error(`fail:${sources[0]}`);
        });
        await expect(translateNativeTextBatch(['1', '2'], dualFail, undefined, undefined, true, {
            maxItems: 1,
            maxCharacters: 100,
            maxConcurrency: 2,
        })).rejects.toThrow('fail:1');

        const openAiCfg = {service: services.openai, model: {openai: 'gpt-4o-mini'}, token: {openai: 'test-key'}, user_role: {openai: '{{origin}}'}, translationMaxRetries: 0};
        const scheduler = createTranslationRequestScheduler(() => ({maxConcurrentTranslations: 4}));
        setRuntimeFetch(async () => new Response('boom', {status: 500}));
        await expect(translateOpenAICompatible(
            attachTranslationRequestScheduler(
                withProviderSnapshot({origin: ['a', 'b'], serviceOverride: services.openai, requestTimeoutMs: 5_000}, openAiCfg),
                scheduler,
                {quotaScope: 'openai-dual-fail'},
            ),
            standaloneOpenAIExecution,
        )).rejects.toThrow();

        // Empty SSE stream triggers !sawEvent
        setRuntimeFetch(async () => sseResponse(['data: [DONE]\n']));
        await expect(translateOpenAICompatible(makeStreamingMessage(services.openai), standaloneOpenAIExecution))
            .rejects.toThrow('未包含有效事件');

        // Scheduled cooldown response triggers cooldownError cleanup path
        setRuntimeFetch(async () => new Response('rate limit', {status: 429, headers: {'retry-after': '1'}}));
        await expect(translateOpenAICompatible(
            attachTranslationRequestScheduler(
                withProviderSnapshot({origin: 'x', serviceOverride: services.openai, requestTimeoutMs: 5_000}, openAiCfg),
                scheduler,
                {quotaScope: 'openai-cooldown'},
            ),
            standaloneOpenAIExecution,
        )).rejects.toThrow();

        // Refusal SSE delta path in openai-transport
        setRuntimeFetch(async () => sseResponse([
            'data: {"choices":[{"delta":{"refusal":"blocked"},"finish_reason":"content_filter"}]}\n',
        ]));
        await expect(translateOpenAICompatible(makeStreamingMessage(services.openai), standaloneOpenAIExecution))
            .rejects.toThrow('没有返回有效译文');

        // Claude non-aborted message_delta with empty delta/usage
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"message_start","message":{}}\n',
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n',
            'data: {"type":"message_delta","delta":{}}\n',
        ]));
        await expect(claude(makeStreamingMessage(services.claude))).resolves.toBe('ok');

        // Claude message_delta with nullish usage fields preserves message_start usage counts
        const claudeUsageEvents: unknown[] = [];
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"message_start","message":{"model":"claude-test","usage":{"input_tokens":11,"cache_read_input_tokens":7}}}\n',
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":null,"cache_read_input_tokens":null,"output_tokens":5}}\n',
        ]));
        await expect(claude(attachTranslationModelUsageObserver(
            makeStreamingMessage(services.claude),
            event => claudeUsageEvents.push(event),
        ))).resolves.toBe('ok');
        expect(claudeUsageEvents).toHaveLength(1);
        expect(claudeUsageEvents[0]).toMatchObject({
            usageAvailability: 'reported',
            inputTokens: 18,
            outputTokens: 5,
            cachedInputTokens: 7,
        });

        // DeepSeek Chat & Responses JSON compactBatch happy paths + unknown SSE event skip
        setRuntimeFetch(async () => new Response(JSON.stringify({
            choices: [{message: {content: '[[0,"c"]]'}, finish_reason: 'stop'}],
        }), {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(deepseek(makeStreamingMessage(services.deepseek))).resolves.toBe('[[0,"c"]]');

        setRuntimeFetch(async () => new Response(JSON.stringify({
            status: 'completed',
            output_text: '[[0,"r"]]',
        }), {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'}))).resolves.toBe('[[0,"r"]]');

        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"response.ignored"}\n',
            'data: {"type":"response.completed","response":{"status":"completed","output_text":"done"}}\n',
        ]));
        await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'}))).resolves.toBe('done');

        // aiHttp.ts:113 abort triggered while flushing trailing line without newline
        const tailAbort = new AbortController();
        await expect(readSseEvents(
            sseResponse(['data: {"last":true}']),
            tailAbort.signal,
            () => { tailAbort.abort(); },
        )).rejects.toMatchObject({name: 'AbortError'});

        // claude.ts:92 unknown event kind (e.g. content_block_stop)
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n',
            'data: {"type":"content_block_stop","index":0}\n',
        ]));
        await expect(claude(makeStreamingMessage(services.claude))).resolves.toBe('ok');

        // openai-transport.ts:401-402 cooldownError returned by observeResponse
        const cdErr = new TranslationRequestCooldownError(429, 1000);
        const cdScheduler = createTranslationRequestScheduler(() => ({maxConcurrentTranslations: 4}));
        vi.spyOn(cdScheduler, 'observeResponse').mockReturnValueOnce(cdErr as never);
        setRuntimeFetch(async () => new Response(JSON.stringify({choices: [{message: {content: 'x'}}]}), {status: 429}));
        await expect(translateOpenAICompatible(
            attachTranslationRequestScheduler(
                withProviderSnapshot({origin: 'x', serviceOverride: services.openai, requestTimeoutMs: 5_000}, openAiCfg),
                cdScheduler,
                {quotaScope: 'openai-cd-direct'},
            ),
            standaloneOpenAIExecution,
        )).rejects.toBe(cdErr);
    });

    it('rejects mid-stream SSE errors without echoing body text, handles body-read timeout, and preserves billed usage/status', async () => {
        // 1. parseOpenAiChatSse: handles non-object JSON event cleanly and rejects event: error / type: error / error field
        await expect(parseOpenAiChatSse(
            sseResponse(['data: null\n', 'data: {"choices":[{"delta":{"content":"ok"}}]}\n']),
            new AbortController().signal,
            () => undefined,
            'm-cfg',
            normalizeOpenAICompatibleUsage,
            'empty',
        )).resolves.toMatchObject({text: 'ok'});
        for (const chunks of [
            ['data: {"choices":[{"delta":{"content":"partial"}}]}\n', 'event: error\ndata: secret-third-party-body\n\n'],
            ['event: error\ndata: {"message":"secret-third-party-body"}\n\n'],
            ['data: {"type":"error","message":"secret-third-party-body"}\n\n'],
            ['data: {"error":{"message":"secret-third-party-body"}}\n\n'],
        ]) {
            await expect(parseOpenAiChatSse(
                sseResponse(chunks),
                new AbortController().signal,
                () => undefined,
                'm-cfg',
                normalizeOpenAICompatibleUsage,
                'empty',
            )).rejects.toSatisfy((error: unknown) => (
                error instanceof Error
                && error.message === '流式翻译响应返回错误'
                && !error.message.includes('secret-third-party-body')
            ));
        }

        // 2. executeAiJsonRequest preserves billed usage, actualModel, and statusCode when parseSse throws
        const usages: Array<Record<string, unknown>> = [];
        const snap = Object.freeze({
            ...createTranslationProviderConfigSnapshot(new Config()),
            [TRANSLATION_COMPACT_BATCH]: true as const,
        });
        await expect(executeAiJsonRequest({
            message: attachTranslationModelUsageObserver(makeStreamingMessage(services.tongyi), u => usages.push(u as unknown as Record<string, unknown>)),
            current: snap,
            configuredModel: 'm-cfg',
            httpErrorLabel: 'err',
            invalidJsonMessage: 'bad',
            fetch: async () => sseResponse([
                'data: {"model":"m-billed","choices":[{"delta":{"content":"partial"}}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}\n',
                'data: {"error":{"message":"secret-boom"}}\n',
            ], 200),
            resolveUsage: (r, m) => normalizeOpenAICompatibleUsage(r?.usage, m),
            parseResult: () => '',
            parseSse: (resp, signal, onDelta) => parseOpenAiChatSse(resp, signal, onDelta, 'm-cfg', normalizeOpenAICompatibleUsage, 'empty'),
        })).rejects.toThrow('流式翻译响应返回错误');
        expect(usages).toHaveLength(1);
        expect(usages[0]).toMatchObject({
            actualModel: 'm-billed',
            outcome: 'error',
            statusCode: 200,
            inputTokens: 10,
            outputTokens: 4,
            totalTokens: 14,
        });

        // 3. executeAiJsonRequest preserves statusCode when SSE throws without usage
        const noUsageObservations: Array<Record<string, unknown>> = [];
        await expect(executeAiJsonRequest({
            message: attachTranslationModelUsageObserver(makeStreamingMessage(services.tongyi), u => noUsageObservations.push(u as unknown as Record<string, unknown>)),
            current: snap,
            configuredModel: 'm-cfg',
            httpErrorLabel: 'err',
            invalidJsonMessage: 'bad',
            fetch: async () => sseResponse(['event: error\ndata: plain-error\n\n'], 201),
            resolveUsage: (r, m) => normalizeOpenAICompatibleUsage(r?.usage, m),
            parseResult: () => '',
            parseSse: (resp, signal, onDelta) => parseOpenAiChatSse(resp, signal, onDelta, 'm-cfg', normalizeOpenAICompatibleUsage, 'empty'),
        })).rejects.toThrow('流式翻译响应返回错误');
        expect(noUsageObservations[0]).toMatchObject({outcome: 'error', statusCode: 201});

        // 4. executeAiJsonRequest preserves statusCode when SSE times out without usage
        vi.useFakeTimers();
        const timeoutUsages: Array<Record<string, unknown>> = [];
        const hangingSse = new Response(new ReadableStream<Uint8Array>({start() {}}), {
            status: 200,
            headers: {'content-type': 'text/event-stream'},
        });
        const timeoutPromise = executeAiJsonRequest({
            message: attachTranslationModelUsageObserver(
                makeStreamingMessage(services.tongyi, {}, '["a"]', () => undefined, {requestTimeoutMs: 50}),
                u => timeoutUsages.push(u as unknown as Record<string, unknown>),
            ),
            current: snap,
            configuredModel: 'm-cfg',
            httpErrorLabel: 'err',
            invalidJsonMessage: 'bad',
            fetch: async () => hangingSse,
            resolveUsage: (r, m) => normalizeOpenAICompatibleUsage(r?.usage, m),
            parseResult: () => '',
            parseSse: (resp, signal, onDelta) => parseOpenAiChatSse(resp, signal, onDelta, 'm-cfg', normalizeOpenAICompatibleUsage, 'empty'),
        });
        const timeoutAssertion = expect(timeoutPromise).rejects.toMatchObject({name: 'TimeoutError'});
        await vi.advanceTimersByTimeAsync(100);
        await timeoutAssertion;
        expect(timeoutUsages[0]).toMatchObject({outcome: 'error', statusCode: 200});
        vi.useRealTimers();

        // 5. openai-transport readOpenAISseStream rejects SSE error events (non-JSON & JSON)
        for (const chunks of [
            ['event: error\ndata: secret-openai\n\n'],
            ['data: {"type":"error","message":"secret-openai"}\n\n'],
            ['data: {"error":{"message":"secret-openai"}}\n\n'],
        ]) {
            setRuntimeFetch(async () => sseResponse(chunks));
            await expect(translateOpenAICompatible(
                makeStreamingMessage(services.openai),
                standaloneOpenAIExecution,
            )).rejects.toMatchObject({
                name: 'LlmTransportError',
                kind: 'response',
                retryable: false,
                message: '流式翻译响应返回错误。',
            });
        }

        // 6. openai-transport non-streaming 200 OK body-read timeout throws timeout LlmTransportError
        vi.useFakeTimers();
        const stalledBody = new Response(new ReadableStream<Uint8Array>({start() {}}), {
            status: 200,
            headers: {'content-type': 'application/json'},
        });
        setRuntimeFetch(async () => stalledBody);
        const bodyTimeoutPromise = translateOpenAICompatible(
            withProviderSnapshot({origin: 'x', serviceOverride: services.openai}, {
                service: services.openai,
                model: {openai: 'gpt-4o-mini'},
                token: {openai: 'test-key'},
                translationMaxRetries: 0,
            }),
            standaloneOpenAIExecution,
        );
        const bodyTimeoutAssertion = expect(bodyTimeoutPromise).rejects.toMatchObject({
            name: 'LlmTransportError',
            kind: 'timeout',
            retryable: true,
            statusCode: 200,
        });
        await vi.advanceTimersByTimeAsync(31_000);
        await bodyTimeoutAssertion;
        vi.useRealTimers();

        // 7. deepseek Responses SSE rejects error events and response.failed without parsed.response, preserving usage if present
        for (const chunks of [
            ['event: error\ndata: secret-ds\n\n'],
            ['data: {"type":"error","message":"secret-ds"}\n\n'],
            ['data: {"type":"response.output_text.delta","delta":"partial"}\n', 'data: {"type":"response.failed"}\n'],
        ]) {
            setRuntimeFetch(async () => sseResponse(chunks));
            await expect(deepseek(makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'})))
                .rejects.toSatisfy((error: unknown) => error instanceof Error && !error.message.includes('secret-ds'));
        }
        const dsUsages: Array<Record<string, unknown>> = [];
        setRuntimeFetch(async () => sseResponse([
            'data: {"type":"response.completed","response":{"model":"ds-real","status":"incomplete","usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10}}}\n',
        ]));
        await expect(deepseek(attachTranslationModelUsageObserver(
            makeStreamingMessage(services.deepseek, {deepseekApiType: 'responses'}),
            u => dsUsages.push(u as unknown as Record<string, unknown>),
        ))).rejects.toThrow('DeepSeek Responses 未完整完成');
        expect(dsUsages[0]).toMatchObject({
            actualModel: 'ds-real',
            outcome: 'error',
            statusCode: 200,
            inputTokens: 7,
            outputTokens: 3,
            totalTokens: 10,
        });
    });
});
