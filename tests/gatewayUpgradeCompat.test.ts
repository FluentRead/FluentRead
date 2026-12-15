/**
 * @file tests/gatewayUpgradeCompat.test.ts
 * 文件职责：验证原生 AI 网关与多供应商升级兼容性、有界错误读取、非流式 JSON 降级、SSE 解析边界、用量统计与思考偏好。
 * 主要内容：覆盖 C-P0-1~5、C-P1-1~8 与 C-P2-3 的回归场景，包括 HTTP/2 空 statusText 错误正文、408/409 可重试、HTML 嗅探、400 凭据轮转、OpenAI/Claude/Gemini 非流式 JSON 降级、Gemini/DeepSeek 代理展开、OpenAI 工具增量与 `[DONE]` 容错、Claude SSE 细节、Gemini thoughtSignature/promptFeedback、O(N) 游标解析、B站尾部 `<` 与 provider 超时/代理 trim。
 * 模块边界：不访问真实网络，使用可控 runtimeFetch/fetch stub 验证生产模块契约与 100% 覆盖分支。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {createHarnessStreamExecutor, getHarnessModelInputKey} from '@/src/services/harness/modelGateway';
import {createBilibiliVisibleStream} from '@/src/services/harness/visibleStream';
import {ChatGPTPlanResponseError, readChatGPTPlanStream, streamChatGPTPlanEvents} from '@/src/platform/chatgpt-plan/events';
import {setRuntimeFetch} from '@/src/platform/http/runtime';
import claude from '@/src/providers/translation/claude';
import deepseek from '@/src/providers/translation/deepseek';
import tongyi from '@/src/providers/translation/tongyi';
import {attachTranslationImageInput} from '@/src/services/translation/requestSnapshot';
import {withProviderSnapshot} from './helpers/providerSnapshot';
import type {HarnessGenerateInput, HarnessToolDefinition} from '@/src/core/harness/loop';

const sse = (chunks: unknown[], headers: Record<string, string> = {'content-type': 'text/event-stream'}) => new Response(
    chunks.map(chunk => `data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`).join(''),
    {status: 200, headers},
);
const jsonResp = (payload: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(payload), {
    status: 200,
    headers: {'content-type': 'application/json; charset=utf-8'},
    ...init,
});
const input = (overrides: Partial<HarnessGenerateInput> = {}): HarnessGenerateInput => ({
    system: 'System prompt',
    messages: [{role: 'user', content: 'Explain this.'}],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
});
const readContextTools: HarnessToolDefinition[] = [{name: 'read_context', description: 'read', input: {type: 'object', properties: {reason: {type: 'string'}}}}];

afterEach(() => {
    setRuntimeFetch();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('C-P0-1: 有界非 2xx 错误正文与 408/409/400 轮转兼容', () => {
    it('保留 HTTP/2 空 statusText 的错误正文，识别 HTML 错误页与 408/409 可重试状态', async () => {
        const config = new Config();
        config.token[services.openai] = 'sk-fixture-secret-key-123456';

        setRuntimeFetch(async () => new Response(JSON.stringify({error: {message: 'Model quota exhausted for sk-fixture-secret-key-123456', code: 'model_not_found'}}), {
            status: 400, statusText: '', headers: {'content-type': 'application/json'},
        }));
        const badReq = await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input()).catch(err => err);
        expect(badReq.message).toContain('Model quota exhausted');
        expect(badReq.message).not.toContain('sk-fixture-secret-key-123456');
        expect(badReq.code).toBe('model_not_found');
        expect(badReq.retryable).toBe(false);

        setRuntimeFetch(async () => new Response('<!doctype html><html><body>502 Bad Gateway</body></html>', {
            status: 400, statusText: '', headers: {'content-type': 'text/html'},
        }));
        const htmlErr = await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input()).catch(err => err);
        expect(htmlErr.message).toContain('HTML 网页');

        for (const status of [408, 409]) {
            setRuntimeFetch(async () => new Response(JSON.stringify({error: {message: `status ${status}`}}), {status, statusText: ''}));
            const err = await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input()).catch(cause => cause);
            expect(err.statusCode).toBe(status);
            expect(err.retryable).toBe(true);
        }
    });

    it('HTTP 400 返回 API_KEY_INVALID 时触发冷却并轮转到下一个 Key', async () => {
        const config = new Config();
        config.customOpenAIProviders = [{id: 'custom:rot400', name: 'Rot400', endpoint: 'https://rot400.test/v1/chat/completions', models: ['m']}];
        config.apiKeys['custom:rot400'] = ['key-bad-400', 'key-good-400'];
        config.token['custom:rot400'] = 'key-bad-400';
        const seen: string[] = [];
        setRuntimeFetch(async (_url, init) => {
            const auth = new Headers(init?.headers).get('authorization') || '';
            seen.push(auth);
            if (auth.includes('key-bad-400')) {
                return new Response(JSON.stringify({error: {message: 'API key not valid', code: 'API_KEY_INVALID'}}), {
                    status: 400, statusText: '', headers: {'content-type': 'application/json'},
                });
            }
            return sse([{choices: [{delta: {content: 'ok'}, finish_reason: 'stop'}]}]);
        });
        const result = await createHarnessStreamExecutor(config, 'custom:rot400', 'm', [])(input());
        expect(result.text).toBe('ok');
        expect(seen).toEqual(['Bearer key-bad-400', 'Bearer key-good-400']);
    });

    it('有界错误读取对空正文、已取消信号、超 32KiB、超时与读取异常均安全释放 reader', async () => {
        const config = new Config();
        // 空 body
        setRuntimeFetch(async () => new Response(null, {status: 500, statusText: 'Empty'}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toMatchObject({statusCode: 500});

        // 预先取消的 signal
        const preAborted = new AbortController();
        setRuntimeFetch(async () => {
            preAborted.abort();
            return new Response('ignored', {status: 500});
        });
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input({signal: preAborted.signal}))).rejects.toMatchObject({statusCode: 500});

        // 超过 32 KiB 截断并取消后续读取
        const cancelOversized = vi.fn();
        const oversizedStream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new Uint8Array(20_000).fill(65));
                controller.enqueue(new Uint8Array(20_000).fill(66));
            },
            cancel: cancelOversized,
        });
        setRuntimeFetch(async () => new Response(oversizedStream, {status: 400}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toMatchObject({statusCode: 400});
        expect(cancelOversized).toHaveBeenCalledOnce();
        expect(oversizedStream.locked).toBe(false);

        // 读取时流抛错回退空正文
        const failingStream = new ReadableStream<Uint8Array>({
            pull(controller) {controller.error(new Error('stream broken'));},
        });
        setRuntimeFetch(async () => new Response(failingStream, {status: 400, statusText: 'Bad Request'}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toMatchObject({statusCode: 400});

        // 读取超时在 1000ms 内终止并释放流
        vi.useFakeTimers();
        const cancelTimeout = vi.fn();
        const stalledStream = new ReadableStream<Uint8Array>({cancel: cancelTimeout});
        setRuntimeFetch(async () => new Response(stalledStream, {status: 502, statusText: 'Bad Gateway'}));
        const pending = createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input()).catch(err => err);
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pending).resolves.toMatchObject({statusCode: 502});
        expect(cancelTimeout).toHaveBeenCalledOnce();
        expect(stalledStream.locked).toBe(false);
    });
});

describe('C-P0-2: application/json 及无 SSE 帧非流式 JSON 降级', () => {
    it('解码 OpenAI 非流式 JSON（正文、reasoning、tool_calls、缺省 finish_reason 与无 content-type 降级）', async () => {
        const config = new Config();
        const usage = vi.fn();
        // application/json 含 reasoning_content + tool_calls + usage
        setRuntimeFetch(async () => jsonResp({
            model: 'gpt-actual',
            choices: [{
                message: {
                    role: 'assistant',
                    content: 'Hello',
                    reasoning_content: 'think',
                    tool_calls: [{id: 'c1', function: {name: 'read_context', arguments: '{"reason":"why"}'}}],
                },
                finish_reason: null,
            }],
            usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15},
        }));
        const res1 = await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', readContextTools, usage)(input({tools: readContextTools}));
        expect(res1.text).toBe('Hello');
        expect(res1.toolCalls).toEqual([{id: 'c1', name: 'read_context', input: {reason: 'why'}}]);
        expect((res1.assistant.content as unknown[])[0]).toEqual({type: 'reasoning', text: 'think'});
        expect(usage).toHaveBeenLastCalledWith(expect.objectContaining({actualModel: 'gpt-actual', inputTokens: 10, outputTokens: 5}));

        // 无 application/json 头、无 SSE data: 帧但正文是 JSON 对象 -> 降级为 JSON
        setRuntimeFetch(async () => new Response(JSON.stringify({
            choices: [{message: {role: 'assistant', content: 'Fallback text', reasoning: {ignored: true}}}],
        }), {status: 200, headers: {'content-type': 'text/plain'}}));
        const res2 = await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input());
        expect(res2.text).toBe('Fallback text');

        // Bilibili JSON 降级必须要求 finish_reason === 'stop'
        setRuntimeFetch(async () => jsonResp({choices: [{message: {content: 'Bili answer'}, finish_reason: 'stop'}]}));
        expect((await createHarnessStreamExecutor(config, services.bilibili, '', [])(input())).text).toBe('Bili answer');
        setRuntimeFetch(async () => jsonResp({choices: [{message: {content: 'Bili no finish'}}]}));
        await expect(createHarnessStreamExecutor(config, services.bilibili, '', [])(input())).rejects.toThrow('响应未完成');

        // HTTP 200 JSON 业务错误、非法 JSON、非对象、无效 choices/message 及纯文本无 data 帧
        setRuntimeFetch(async () => jsonResp({error: {message: 'Upstream overloaded', code: 'overloaded'}}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('Upstream overloaded');

        setRuntimeFetch(async () => new Response('{broken', {status: 200, headers: {'content-type': 'application/json'}}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('无效的 JSON 响应');

        setRuntimeFetch(async () => jsonResp([]));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('无效事件');

        setRuntimeFetch(async () => jsonResp({choices: 'bad'}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('无效 choices');

        setRuntimeFetch(async () => jsonResp({choices: [{message: 'bad', finish_reason: 'stop'}]}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('无效 delta');

        setRuntimeFetch(async () => jsonResp({choices: [{finish_reason: 'stop'}]}));
        expect((await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).text).toBe('');

        setRuntimeFetch(async () => jsonResp({choices: [{message: {content: ''}}]}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('响应未完成');

        setRuntimeFetch(async () => new Response('plain non-json text', {status: 200, headers: {'content-type': 'text/plain'}}));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('响应未完成');
    });

    it('解码 Claude 与 Gemini 非流式 JSON 响应并校验无效块', async () => {
        const config = new Config();
        // Claude JSON：thinking(带/不带签名)、redacted_thinking、text(空/非空)、tool_use、未知块、缺省 stop_reason
        setRuntimeFetch(async () => jsonResp({
            model: 'claude-actual',
            content: [
                {type: 'thinking', thinking: 'step1', signature: 'sig1'},
                {type: 'thinking', thinking: 'step2'},
                {type: 'redacted_thinking', data: 'opaque'},
                {type: 'text', text: ''},
                {type: 'text', text: 'Claude text'},
                {type: 'tool_use', id: 'tu1', name: 'read_context', input: {reason: 'ctx'}},
                {type: 'server_tool_use', name: 'ignored'},
            ],
            usage: {input_tokens: 12, output_tokens: 8},
        }));
        const usage = vi.fn();
        const claudeRes = await createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', readContextTools, usage)(input({tools: readContextTools}));
        expect(claudeRes.text).toBe('Claude text');
        expect(claudeRes.toolCalls).toEqual([{id: 'tu1', name: 'read_context', input: {reason: 'ctx'}}]);
        expect(usage).toHaveBeenCalledWith(expect.objectContaining({actualModel: 'claude-actual', inputTokens: 12, outputTokens: 8}));

        // Claude JSON 仅正文省略 model 与 stop_reason -> 默认 end_turn 与 configuredModel
        setRuntimeFetch(async () => jsonResp({content: [{type: 'text', text: 'Only text'}]}));
        expect((await createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', [])(input())).text).toBe('Only text');

        // Claude JSON 空内容省略 stop_reason -> 未完成；非法块类型/非字符串 text/thinking 抛错
        setRuntimeFetch(async () => jsonResp({content: []}));
        await expect(createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', [])(input())).rejects.toThrow('响应未完成');
        for (const bad of [{content: [null]}, {content: [{type: 'text', text: 1}]}, {content: [{type: 'thinking', thinking: 1}]}]) {
            setRuntimeFetch(async () => jsonResp({...bad, stop_reason: 'end_turn'}));
            await expect(createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', [])(input())).rejects.toThrow();
        }

        // Gemini JSON（正常 + promptFeedback 拦截）
        setRuntimeFetch(async () => jsonResp({
            modelVersion: 'gemini-actual',
            candidates: [{content: {parts: [{text: 'Gemini json'}]}, finishReason: 'STOP'}],
            usageMetadata: {promptTokenCount: 4, candidatesTokenCount: 6, totalTokenCount: 10},
        }));
        const gemRes = await createHarnessStreamExecutor(config, services.gemini, 'gemini-2.5-flash', [])(input());
        expect(gemRes.text).toBe('Gemini json');

        setRuntimeFetch(async () => jsonResp({candidates: [], promptFeedback: {blockReason: 'SAFETY'}}));
        await expect(createHarnessStreamExecutor(config, services.gemini, 'gemini-2.5-flash', [])(input())).rejects.toThrow('SAFETY');
    });
});

describe('C-P0-3: Gemini 占位符代理与 DeepSeek /v1 /responses 代理兼容', () => {
    it('展开 Gemini {model}/{key} 占位符、代理不自动附带 x-goog-api-key、官方端点保留头部并校验代理协议', async () => {
        const config = new Config();
        config.token[services.gemini] = 'g-key&1';
        config.proxy[services.gemini] = 'https://proxy.test/models/{model}:streamGenerateContent?key={key}&alt=sse';
        setRuntimeFetch(async (url, init) => {
            expect(String(url)).toBe('https://proxy.test/models/gemini%2F2.5:streamGenerateContent?key=g-key%261&alt=sse');
            expect(new Headers(init?.headers).has('x-goog-api-key')).toBe(false);
            return sse([{candidates: [{content: {parts: [{text: 'ok'}]}, finishReason: 'STOP'}]}]);
        });
        await createHarnessStreamExecutor(config, services.gemini, 'gemini/2.5', [])(input());

        config.proxy[services.gemini] = 'https://proxy.test/models/{model}:streamGenerateContent?alt=sse';
        setRuntimeFetch(async (url, init) => {
            expect(String(url)).toBe('https://proxy.test/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
            expect(new Headers(init?.headers).has('x-goog-api-key')).toBe(false);
            return sse([{candidates: [{content: {parts: [{text: 'ok'}]}, finishReason: 'STOP'}]}]);
        });
        await createHarnessStreamExecutor(config, services.gemini, 'gemini-2.5-flash', [])(input());

        config.proxy[services.gemini] = '';
        setRuntimeFetch(async (url, init) => {
            expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
            expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('g-key&1');
            return sse([{candidates: [{content: {parts: [{text: 'ok'}]}, finishReason: 'STOP'}]}]);
        });
        await createHarnessStreamExecutor(config, services.gemini, 'gemini-2.5-flash', [])(input());

        config.proxy[services.gemini] = 'javascript:alert(1)';
        await expect(createHarnessStreamExecutor(config, services.gemini, 'gemini-2.5-flash', [])(input()))
            .rejects.toThrow('HTTP 或 HTTPS');
    });

    it('DeepSeek 代理填写 /v1 或 /responses 时自动规范为 /chat/completions', async () => {
        for (const proxy of ['https://ds.proxy.test/v1', 'https://ds.proxy.test/v1/responses']) {
            const config = new Config();
            config.proxy[services.deepseek] = proxy;
            setRuntimeFetch(async url => {
                expect(String(url)).toBe('https://ds.proxy.test/v1/chat/completions');
                return sse([{choices: [{delta: {content: 'ok'}, finish_reason: 'stop'}]}]);
            });
            await expect(createHarnessStreamExecutor(config, services.deepseek, 'deepseek-chat', [])(input())).resolves.toMatchObject({text: 'ok'});
        }
    });
});

describe('C-P0-4 & C-P0-5 & C-P1-3: OpenAI SSE 工具续帧、[DONE]、无 choices 元数据与非字符串 reasoning', () => {
    it('容忍空字符串 id/name 续帧、缺省 index 续帧、usage-only 元数据帧、非字符串 reasoning 与 [DONE] 缺省 finish_reason', async () => {
        const config = new Config();
        const usage = vi.fn();
        setRuntimeFetch(async () => sse([
            {model: 'gpt-real', choices: null},
            {choices: [{delta: {content: 'hi', reasoning_content: {opaque: true}, reasoning: ['ignored'], tool_calls: [{id: 'c1', function: {name: 'read_context', arguments: '{"rea'}}]}}]},
            {choices: [{delta: {tool_calls: [{index: 0, id: '', function: {name: '', arguments: 'son":"a'}}]}}]},
            {choices: [{delta: {tool_calls: [{function: {arguments: 'bc"}'}}]}}]},
            {choices: [{delta: {tool_calls: [{index: 0, id: 'c1', function: {name: 'read_context'}}]}}]},
            {usage: {prompt_tokens: 7, completion_tokens: 3, total_tokens: 10}},
            '  [DONE]  ',
        ]));
        const result = await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', readContextTools, usage)(input({tools: readContextTools}));
        expect(result.text).toBe('hi');
        expect(result.toolCalls).toEqual([{id: 'c1', name: 'read_context', input: {reason: 'abc'}}]);
        expect(usage).toHaveBeenCalledWith(expect.objectContaining({actualModel: 'gpt-real', inputTokens: 7, outputTokens: 3}));

        // 纯文本 + [DONE] 无 finish_reason -> 默认 'stop'；含数据后的注释行安全忽略
        setRuntimeFetch(async () => new Response(
            'data: {"choices":[{"delta":{"content":"done text"}}]}\n\n: keepalive after data\n\ndata: [DONE]\n\n',
            {status: 200, headers: {'content-type': 'text/event-stream'}},
        ));
        expect((await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).text).toBe('done text');

        // 仅 [DONE] 无正文/工具调用、以及 Bilibili 缺少 finish_reason 均不视为完成
        setRuntimeFetch(async () => sse([{choices: [{delta: {}}]}, '[DONE]']));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('响应未完成');
        setRuntimeFetch(async () => sse([{choices: [{delta: {content: 'partial'}}]}, '[DONE]']));
        await expect(createHarnessStreamExecutor(config, services.bilibili, '', [])(input())).rejects.toThrow('响应未完成');

        // 合法流中非数组 choices 仍然拒绝
        setRuntimeFetch(async () => sse([{choices: 'not-array'}]));
        await expect(createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).rejects.toThrow('无效 choices');
    });
});

describe('C-P1-1 & C-P1-2: Claude SSE 细节与 Gemini thoughtSignature', () => {
    it('省略 eager_input_streaming 和空 system/空文本块，合并非空 usage，拼接 signature_delta，保留初始文本，忽略未知事件并透传 SSE 错误', async () => {
        const config = new Config();
        const usage = vi.fn();
        let capturedBody: any;
        setRuntimeFetch(async (_url, init) => {
            capturedBody = JSON.parse(String(init?.body));
            return sse([
                {type: 'message_start', message: {model: 'claude-5', usage: {input_tokens: 50, output_tokens: 0}}},
                {type: 'compaction_delta', ignored: true},
                {type: 'content_block_start', index: 0, content_block: {type: 'thinking', thinking: 'Init '}},
                {type: 'content_block_delta', index: 0, delta: {type: 'thinking_delta', thinking: 'thought'}},
                {type: 'content_block_delta', index: 0, delta: {type: 'signature_delta', signature: 'sig-'}},
                {type: 'content_block_delta', index: 0, delta: {type: 'signature_delta', signature: 'part2'}},
                {type: 'content_block_start', index: 1, content_block: {type: 'text', text: 'Seed '}},
                {type: 'content_block_delta', index: 1, delta: {type: 'text_delta', text: 'tail'}},
                {type: 'message_delta', delta: {stop_reason: 'end_turn'}, usage: {input_tokens: null, output_tokens: 12}},
                {type: 'message_stop'},
            ]);
        });
        const onText = vi.fn();
        const result = await createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', readContextTools, usage)(input({
            system: '   ',
            messages: [
                {role: 'user', content: [{type: 'text', text: ''}, {type: 'text', text: 'Real question'}]},
                {role: 'assistant', content: [{type: 'text', text: ''}]},
            ],
            tools: readContextTools,
            onText,
        }));
        expect(capturedBody.system).toBeUndefined();
        expect(capturedBody.messages).toEqual([{role: 'user', content: [{type: 'text', text: 'Real question'}]}]);
        expect(capturedBody.tools[0]).not.toHaveProperty('eager_input_streaming');
        expect(onText).toHaveBeenCalledWith('Seed ');
        expect(onText).toHaveBeenLastCalledWith('Seed tail');
        expect((result.assistant.content as unknown[])[0]).toEqual({
            type: 'reasoning', text: 'Init thought', providerOptions: {anthropic: {signature: 'sig-part2'}},
        });
        expect(usage).toHaveBeenCalledWith(expect.objectContaining({inputTokens: 50, outputTokens: 12}));

        // input_json_delta 非字符串 partial_json 抛错
        setRuntimeFetch(async () => sse([
            {type: 'content_block_start', index: 0, content_block: {type: 'tool_use', id: 't1', name: 'read_context', input: {}}},
            {type: 'content_block_delta', index: 0, delta: {type: 'input_json_delta', partial_json: 123}},
            {type: 'message_delta', delta: {stop_reason: 'tool_use'}},
        ]));
        await expect(createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', readContextTools)(input({tools: readContextTools}))).rejects.toThrow('工具参数无效');

        // SSE error 保留详情与兜底文案
        setRuntimeFetch(async () => sse([{type: 'error', error: {type: 'overloaded_error', message: 'Claude overloaded'}}]));
        await expect(createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', [])(input())).rejects.toThrow('Claude overloaded');
        setRuntimeFetch(async () => sse([{type: 'error'}]));
        await expect(createHarnessStreamExecutor(config, services.claude, 'claude-sonnet-5', [])(input())).rejects.toThrow('阅读服务返回错误，请重试');
    });

    it('Gemini 尾部空 thought part 将 thoughtSignature 绑定到 reasoning 块', async () => {
        const config = new Config();
        setRuntimeFetch(async () => sse([
            {candidates: [{content: {parts: [{text: 'deep thought', thought: true}]}}]},
            {candidates: [{content: {parts: [{text: '', thought: true, thoughtSignature: 'sig-reasoning'}]}}]},
            {candidates: [{content: {parts: [{text: 'answer'}]}, finishReason: 'STOP'}]},
        ]));
        const result = await createHarnessStreamExecutor(config, services.gemini, 'gemini-2.5-flash', [])(input());
        expect(result.assistant.content).toEqual([
            {type: 'reasoning', text: 'deep thought', providerOptions: {google: {thoughtSignature: 'sig-reasoning'}}},
            {type: 'text', text: 'answer'},
        ]);
    });
});

describe('C-P1-4, C-P1-5, C-P1-6, C-P1-8 & C-P2-3: 性能游标、用量保留、Thinking 与 B站尾部 <', () => {
    it('validateStep 失败时错误遥测保留真实 token 用量，且建连后流失败不加权失败 Key', async () => {
        const config = new Config();
        config.customOpenAIProviders = [{id: 'custom:usage-check', name: 'UC', endpoint: 'https://uc.test/v1/chat/completions', models: ['m']}];
        config.apiKeys['custom:usage-check'] = ['k-first', 'k-second'];
        config.token['custom:usage-check'] = 'k-first';
        const usage = vi.fn();
        setRuntimeFetch(async () => sse([
            {model: 'm-actual', choices: [{delta: {content: 'partial'}, finish_reason: 'length'}], usage: {prompt_tokens: 20, completion_tokens: 30, total_tokens: 50}},
        ]));
        await expect(createHarnessStreamExecutor(config, 'custom:usage-check', 'm', [], usage, {
            validateStep: step => {if (step.finishReason === 'length') throw new Error('输出被截断');},
        })(input())).rejects.toThrow('输出被截断');
        expect(usage).toHaveBeenCalledWith(expect.objectContaining({
            outcome: 'error', actualModel: 'm-actual', inputTokens: 20, outputTokens: 30, totalTokens: 50, usageAvailability: 'reported',
        }));

        // 建连后网络流失败：不重放，也不提升失败 Key 的权重
        const seen: string[] = [];
        let streamFailOnce = true;
        setRuntimeFetch(async (_url, init) => {
            const auth = new Headers(init?.headers).get('authorization') || '';
            seen.push(auth);
            if (streamFailOnce) {
                streamFailOnce = false;
                return new Response(new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
                        controller.error(new TypeError('Failed to fetch'));
                    },
                }), {status: 200, headers: {'content-type': 'text/event-stream'}});
            }
            return sse([{choices: [{delta: {content: 'ok'}, finish_reason: 'stop'}]}]);
        });
        await expect(createHarnessStreamExecutor(config, 'custom:usage-check', 'm', [])(input())).rejects.toThrow();
        expect(seen).toHaveLength(1);
        await createHarnessStreamExecutor(config, 'custom:usage-check', 'm', [])(input());
        expect(seen[1]).not.toBe(seen[0]);
    });

    it('跨服务应用 modelThinking（保留 customBody 覆盖）并使输入指纹随 Thinking 切换失效', async () => {
        for (const [service, model, check] of [
            [services.tongyi, 'qwen3.6-flash', (body: any, enabled: boolean) => expect(body.enable_thinking).toBe(enabled)],
            [services.claude, 'claude-sonnet-5', (body: any, enabled: boolean) => expect(body.thinking).toEqual({type: enabled ? 'adaptive' : 'disabled'})],
            [services.gemini, 'gemini-2.5-flash', (body: any, enabled: boolean) => expect(body.generationConfig.thinkingConfig).toEqual({thinkingBudget: enabled ? -1 : 0})],
            [services.openai, 'gpt-6-luna', (body: any, enabled: boolean) => expect(body.reasoning_effort).toBe(enabled ? 'low' : 'none')],
        ] as const) {
            const config = new Config();
            const disabledKey = getHarnessModelInputKey(config, service, model);
            config.modelThinking[service] = {[model]: true};
            expect(getHarnessModelInputKey(config, service, model)).not.toBe(disabledKey);
            for (const enabled of [false, true]) {
                config.modelThinking[service] = {[model]: enabled};
                let captured: any;
                setRuntimeFetch(async (_url, init) => {
                    captured = JSON.parse(String(init?.body));
                    return service === services.claude
                        ? sse([{type: 'content_block_start', index: 0, content_block: {type: 'text', text: 'ok'}}, {type: 'message_delta', delta: {stop_reason: 'end_turn'}}])
                        : service === services.gemini
                            ? sse([{candidates: [{content: {parts: [{text: 'ok'}]}, finishReason: 'STOP'}]}])
                            : sse([{choices: [{delta: {content: 'ok'}, finish_reason: 'stop'}]}]);
                });
                await createHarnessStreamExecutor(config, service, model, [])(input());
                check(captured, enabled);
            }
        }
        // 档位变化同样刷新输入指纹，并在请求体中发出对应档位
        const effortConfig = new Config();
        effortConfig.modelThinking[services.openai] = {'gpt-6-luna': 'low'};
        const lowKey = getHarnessModelInputKey(effortConfig, services.openai, 'gpt-6-luna');
        effortConfig.modelThinking[services.openai] = {'gpt-6-luna': 'xhigh'};
        expect(getHarnessModelInputKey(effortConfig, services.openai, 'gpt-6-luna')).not.toBe(lowKey);
        setRuntimeFetch(async (_url, init) => {
            expect(JSON.parse(String(init?.body)).reasoning_effort).toBe('xhigh');
            return sse([{choices: [{delta: {content: 'ok'}, finish_reason: 'stop'}]}]);
        });
        await createHarnessStreamExecutor(effortConfig, services.openai, 'gpt-6-luna', [])(input());
        // customBody 覆盖优先于默认 modelThinking
        const config = new Config();
        config.customBody[services.tongyi] = JSON.stringify({enable_thinking: true});
        setRuntimeFetch(async (_url, init) => {
            expect(JSON.parse(String(init?.body)).enable_thinking).toBe(true);
            return sse([{choices: [{delta: {content: 'ok'}, finish_reason: 'stop'}]}]);
        });
        await createHarnessStreamExecutor(config, services.tongyi, 'qwen3.6-flash', [])(input());
    });

    it('B站可见流允许深度为 0 且无畸形时刷新尾部孤立 <，并支持大量 SSE 行游标解析与 ChatGPT 尾部缓冲处理', async () => {
        const okStream = createBilibiliVisibleStream();
        okStream.append('Use <');
        expect(okStream.finish()).toBe('Use <');

        const malformedStream = createBilibiliVisibleStream();
        malformedStream.append('</think>a<');
        expect(() => malformedStream.finish()).toThrow('B站');

        // 大量行在一个 chunk 中通过游标解析
        const config = new Config();
        const manyLines = Array.from({length: 500}, (_, index) => ({choices: [{delta: {content: index === 0 ? 'A' : ''}}]}));
        manyLines.push({choices: [{delta: {content: 'B'}, finish_reason: 'stop'}]} as any);
        setRuntimeFetch(async () => sse(manyLines));
        expect((await createHarnessStreamExecutor(config, services.openai, 'gpt-4o', [])(input())).text).toBe('AB');

        // ChatGPT Plan SSE: 多帧单块 + EOF 无空行错误事件精确分类 + 仅注释尾部缓冲
        const multiFrame = Array.from({length: 20}, () => 'data: {"type":"response.output_text.delta","delta":"a"}\n\n').join('')
            + 'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","status":"completed","content":[{"type":"output_text","text":"' + 'a'.repeat(20) + '"}]}]}}\n\n';
        const events: unknown[] = [];
        for await (const ev of streamChatGPTPlanEvents(new Response(multiFrame, {headers: {'content-type': 'text/event-stream'}}))) events.push(ev);
        expect(events).toHaveLength(21);

        await expect(readChatGPTPlanStream(new Response(
            'event: error\ndata: {"type":"error","code":"rate_limit_exceeded"}',
            {headers: {'content-type': 'text/event-stream'}},
        ))).rejects.toMatchObject({kind: 'rate-limit', statusCode: 429});

        await expect(readChatGPTPlanStream(new Response(
            ': keepalive',
            {headers: {'content-type': 'text/event-stream'}},
        ))).rejects.toBeInstanceOf(ChatGPTPlanResponseError);
    });
});

describe('C-P1-7: Claude/DeepSeek/Tongyi 代理 trim 与超时控制一致', () => {
    it('自动去除 proxy 两侧空白，空白 proxy 回退默认地址，并为 DeepSeek/Tongyi 启用超时控制', async () => {
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);
        try {
            const cfg = new Config();
            cfg.token[services.claude] = 'k';
            cfg.token[services.deepseek] = 'k';
            cfg.token[services.tongyi] = 'k';
            cfg.proxy[services.claude] = '  https://claude.trim.test/v1/messages  ';
            cfg.proxy[services.deepseek] = '  https://ds.trim.test/v1/chat/completions  ';
            cfg.proxy[services.tongyi] = '  https://ty.trim.test/v1/chat/completions  ';

            fetchMock
                .mockResolvedValueOnce(jsonResp({content: [{type: 'text', text: 'c'}]}))
                .mockResolvedValueOnce(jsonResp({choices: [{message: {content: 'd'}}]}))
                .mockResolvedValueOnce(jsonResp({choices: [{message: {content: 't'}}]}));

            await expect(claude(withProviderSnapshot({origin: 'hi', serviceOverride: services.claude}, cfg))).resolves.toBe('c');
            await expect(deepseek(withProviderSnapshot({origin: 'hi', serviceOverride: services.deepseek}, cfg))).resolves.toBe('d');
            await expect(tongyi(withProviderSnapshot({origin: 'hi', serviceOverride: services.tongyi}, cfg))).resolves.toBe('t');
            expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
                'https://claude.trim.test/v1/messages',
                'https://ds.trim.test/v1/chat/completions',
                'https://ty.trim.test/v1/chat/completions',
            ]);

            // DeepSeek 与 Tongyi 超时预算
            vi.useFakeTimers();
            for (const [service, runner] of [[services.deepseek, deepseek], [services.tongyi, tongyi]] as const) {
                fetchMock.mockImplementationOnce((_url, init) => new Promise((_, reject) => init!.signal!.addEventListener('abort',
                    () => reject(new DOMException('aborted', 'AbortError')), {once: true})));
                const pending = runner(withProviderSnapshot({origin: 'hi', serviceOverride: service, requestTimeoutMs: 25}, cfg)).catch(err => err);
                await vi.advanceTimersByTimeAsync(25);
                await expect(pending).resolves.toMatchObject({name: 'TimeoutError', kind: 'timeout', retryable: true});
            }
            vi.useRealTimers();

            // 空白 proxy 回退默认地址与 HTTP 失败处理（文本与图片输入）
            cfg.proxy[services.claude] = '   ';
            cfg.proxy[services.deepseek] = '   ';
            cfg.proxy[services.tongyi] = '   ';
            for (const [service, runner] of [[services.claude, claude], [services.deepseek, deepseek], [services.tongyi, tongyi]] as const) {
                fetchMock.mockResolvedValueOnce(new Response('err', {status: 502}));
                await expect(runner(withProviderSnapshot({origin: 'hi', serviceOverride: service}, cfg))).rejects.toMatchObject({statusCode: 502});
                fetchMock.mockResolvedValueOnce(new Response('{"error":{"message":"image unsupported"}}', {status: 400}));
                await expect(runner(withProviderSnapshot(attachTranslationImageInput({origin: 'hi', serviceOverride: service}, 'data:image/png;base64,AAAA'), cfg))).rejects.toMatchObject({statusCode: 400});
            }
            // Claude 非数组 content 与 DeepSeek Responses 缺少输出文本
            fetchMock.mockResolvedValueOnce(jsonResp({content: null}));
            await expect(claude(withProviderSnapshot({origin: 'hi', serviceOverride: services.claude}, cfg))).rejects.toThrow('缺少文本内容');
            cfg.deepseekApiType = 'responses';
            fetchMock.mockResolvedValueOnce(jsonResp({status: 'completed', output: []}));
            await expect(deepseek(withProviderSnapshot({origin: 'hi', serviceOverride: services.deepseek}, cfg))).rejects.toThrow('缺少 Responses API 输出文本');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('交叉审计修复：Gemini ?key={key} 传输错误不泄露 URL 编码密钥、reasoning_content 空串不遮蔽 reasoning、ChatGPT 截断 JSON EOF 保持可重试', async () => {
        const {sanitizeHarnessModelMessage} = await import('@/src/services/harness/modelConfig');
        expect(sanitizeHarnessModelMessage('Failed to fetch https://proxy.test/v1beta/models/gemini:streamGenerateContent?key=AIzaSecret%261&alt=sse'))
            .toBe('Failed to fetch https://proxy.test/v1beta/models/gemini:streamGenerateContent?key=[已隐藏]&alt=sse');

        // 1. Gemini ?key={key} 含需编码字符在传输层报错时不泄露原文或编码密钥
        const cfg = new Config();
        cfg.token[services.gemini] = 'g-key&special/1';
        cfg.proxy[services.gemini] = 'https://proxy.test/v1beta/models/{model}:streamGenerateContent?key={key}';
        setRuntimeFetch(async () => {
            throw new Error('Network error on https://proxy.test/v1beta/models/gemini-2.5-flash:streamGenerateContent?key=g-key%26special%2F1');
        });
        const exec = createHarnessStreamExecutor(cfg, services.gemini, 'gemini-2.5-flash', []);
        const err = await exec(input()).catch(e => e);
        expect(err.message).not.toContain('g-key&special/1');
        expect(err.message).not.toContain('g-key%26special%2F1');

        // 2. OpenAI reasoning_content 为空串时继续读取 reasoning
        const oaiCfg = new Config();
        oaiCfg.token[services.openai] = 'sk-test';
        setRuntimeFetch(async () => sse([
            {choices: [{delta: {reasoning_content: '', reasoning: 'step-1', content: 'ok'}, finish_reason: 'stop'}]},
            '[DONE]',
        ]));
        const oaiExec = createHarnessStreamExecutor(oaiCfg, services.openai, 'gpt-4o-mini', []);
        const res = await oaiExec(input());
        expect(res.text).toBe('ok');
        expect(res.assistant.content).toEqual(expect.arrayContaining([
            expect.objectContaining({type: 'reasoning', text: 'step-1'}),
        ]));

        // 3. ChatGPT Plan 流在半截 JSON 处 EOF 断流时保持 retryable: true
        const truncatedResp = new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","del'));
                controller.close();
            },
        }), {headers: {'content-type': 'text/event-stream'}});
        const iter = streamChatGPTPlanEvents(truncatedResp);
        await expect(iter.next()).rejects.toMatchObject({kind: 'response', retryable: true});
    });
});
