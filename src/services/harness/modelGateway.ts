/**
 * @file src/services/harness/modelGateway.ts
 * 文件职责：为阅读与写作共享 Harness 提供轻量原生 HTTP/SSE 模型网关与配置身份。
 * 主要内容：复用模型配置、Key 轮转与可见正文规则，在 OpenAI 兼容、Claude、Gemini 与 B站匿名入口上完成流式 SSE 与非流式 JSON 降级、推理签名、只读工具调用、有界错误读取与用量统计；统一拒绝已关闭或未适配服务并对错误凭据脱敏。
 * 模块边界：不引入第三方 AI SDK 运行时、不管理会话或提示词，不直接调用全局 fetch；ChatGPT 套餐分支由 generation.ts 单独装配，保证脚本产物不携带扩展专用桥接。
 */
import type {Config} from '@/src/core/config/model';
import {services} from '@/src/core/config/catalog';
import {isHarnessService} from '@/src/core/config/harness';
import {isCustomOpenAIProviderId, shouldOmitCustomOpenAISystemRole} from '@/src/core/config/customOpenAI';
import {mergeCustomHeaders, parseCustomHeaders} from '@/src/core/config/customHeaders';
import {getServiceApiKeys} from '@/src/core/config/apiKeys';
import {BILIBILI_FREE_TRANSLATION_DOMAIN, BILIBILI_FREE_TRANSLATION_MODEL} from '@/src/core/config/freeTranslation';
import {isTranslationServiceDisabled, TRANSLATION_SERVICE_DISABLED_MESSAGE} from '@/src/core/config/serviceAvailability';
import type {HarnessGenerate, HarnessGenerateInput, HarnessGenerateResult, HarnessToolCall, HarnessToolDefinition} from '@/src/core/harness/loop';
import type {HarnessMessage} from '@/src/core/harness/surface';
import type {ModelUsageEvent} from '@/src/core/stats/modelUsageTypes';
import {runtimeFetch, cancelUnreadResponseBody, cancelResponseReader} from '@/src/platform/http/runtime';
import {runWithApiKeyRotation, withServiceApiKey, redactApiKeyError} from '@/src/services/translation/apiKeyRotation';
import {normalizeAiSdkError} from '@/src/providers/translation/ai-sdk/errors';
import {normalizeLlmTransportError, LlmTransportError} from '@/src/providers/translation/ai-sdk/transport-errors';
import {resolveOfficialMimoModel} from '@/src/providers/translation/ai-sdk/endpoints';
import {normalizeOpenAICompatibleUsage, normalizeClaudeUsage, normalizeGeminiUsage} from '@/src/providers/translation/usage';
import {appendOptionalHeader, resolveGeminiEndpoint, resolveHttpProxyUrl} from '@/src/providers/translation/auth';
import {endpointFor, zhipuBearer, serviceHeaders, transformBody, applyHarnessThinking, snapshotHarnessConfig, normalizeHarnessTransportError} from './modelConfig';
import {createBilibiliVisibleStream} from './visibleStream';
import {createHarnessUsageEvent} from './usage';
import {READ_CONTEXT_INPUT_SCHEMA} from './readContext';
export {getHarnessModelInputKey, sanitizeHarnessModelMessage} from './modelConfig';

export interface HarnessStepMeta {
    text: string;
    toolCalls: readonly HarnessToolCall[];
    actualModel: string;
    finishReason: string;
}

export interface HarnessStreamOptions {
    maxOutputTokens?: number;
    purpose?: ModelUsageEvent['purpose'];
    allowedTools?: readonly string[];
    validateStep?: (step: HarnessStepMeta) => void;
}

export function normalizeHarnessModelError(error: unknown, service: string, apiKey = '', customHeaders?: string): Error {
    return normalizeHarnessTransportError(error, service, apiKey, customHeaders, normalizeAiSdkError);
}

type RecordValue = Record<string, any>;
const object = (value: unknown): value is RecordValue => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const parts = (message: HarnessMessage): RecordValue[] => typeof message.content === 'string' ? [{type: 'text', text: message.content}]
    : Array.isArray(message.content) ? message.content : [];
const text = (message: HarnessMessage) => parts(message).filter(part => part.type === 'text').map(part => part.text).join('');
const output = (part: RecordValue) => part.output?.value ?? '';
const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 32_768;
const ERROR_BODY_TIMEOUT_MS = 1_000;
const JSON_CONTENT_TYPE = /\bapplication\/(?:[\w.+-]+\+)?json\b/iu;
const parseJson = (body: string, errorMessage: string): unknown => {
    try {return JSON.parse(body);} catch {throw new Error(errorMessage);}
};
const scalar = (value: unknown): string => {
    if (value == null) return '';
    if (typeof value !== 'string') throw new Error('阅读服务返回了无效字符串字段');
    return value;
};
const array = (value: unknown): any[] => {
    if (value == null) return [];
    if (!Array.isArray(value)) throw new Error('阅读服务返回了无效列表字段');
    return value;
};
const toolSchema = (tool: HarnessToolDefinition) => ({
    ...(object(tool.input) && 'properties' in tool.input ? tool.input : READ_CONTEXT_INPUT_SCHEMA),
    $schema: 'http://json-schema.org/draft-07/schema#',
});

function openaiMessages(input: HarnessGenerateInput, omitSystemRole = false): RecordValue[] {
    const messages = input.messages.flatMap<RecordValue>(message => {
        if (message.role === 'user') return [{role: 'user', content: text(message)}];
        if (message.role === 'tool') return parts(message).map(part => ({role: 'tool', tool_call_id: part.toolCallId, content: output(part)}));
        const calls = parts(message).filter(part => part.type === 'tool-call');
        const reasoning = parts(message).filter(part => part.type === 'reasoning').map(part => part.text).join('');
        return [{role: 'assistant', content: calls.length ? text(message) || null : text(message),
            ...(reasoning ? {reasoning_content: reasoning} : {}), ...(calls.length ? {tool_calls: calls.map(part => ({
                id: part.toolCallId, type: 'function', function: {name: part.toolName, arguments: JSON.stringify(part.input)},
                ...(part.providerOptions?.google?.thoughtSignature ? {extra_content: {google: {thought_signature: part.providerOptions.google.thoughtSignature}}} : {}),
            }))} : {})}];
    });
    if (!omitSystemRole) return [{role: 'system', content: input.system}, ...messages];
    const system = input.system.trim();
    if (!system) return messages;
    if (messages[0]?.role === 'user') {
        return [{...messages[0], content: `${system}\n\n${String(messages[0].content)}`}, ...messages.slice(1)];
    }
    return [{role: 'user', content: system}, ...messages];
}
function claudeMessages(input: HarnessGenerateInput): RecordValue[] {
    const messages: RecordValue[] = [];
    for (const message of input.messages) {
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        const content = parts(message).flatMap<RecordValue>(part => {
            if (part.type === 'text') return part.text ? [{type: 'text', text: part.text}] : [];
            if (part.type === 'tool-call') return [{type: 'tool_use', id: part.toolCallId, name: part.toolName, input: part.input}];
            if (part.type === 'tool-result') return [{type: 'tool_result', tool_use_id: part.toolCallId, content: output(part)}];
            if (part.type === 'reasoning') {
                const metadata = part.providerOptions?.anthropic;
                if (metadata?.signature != null) return [{type: 'thinking', thinking: part.text, signature: metadata.signature}];
                if (metadata?.redactedData != null) return [{type: 'redacted_thinking', data: metadata.redactedData}];
            }
            return [];
        });
        if (!content.length) continue;
        const previous = messages.at(-1);
        if (previous?.role === role) previous.content.push(...content);
        else messages.push({role, content});
    }
    return messages;
}
function geminiMessages(input: HarnessGenerateInput, model: string): RecordValue {
    const needsSignature = /(^|\/)gemini-/iu.test(model)
        && !/(^|\/)gemini-(?:[12](?:[.-]|$)|pro(?:-vision)?$|robotics-er-1\.5(?:[.-]|$))/iu.test(model);
    const contents = input.messages.map(message => {
        let signedFunction = false;
        return {role: message.role === 'assistant' ? 'model' : 'user', parts: parts(message).flatMap<RecordValue>(part => {
            const signature = part.providerOptions?.google?.thoughtSignature;
            const signed = signature ? {thoughtSignature: signature} : {};
            if (part.type === 'text') return part.text ? [{text: part.text, ...signed}] : [];
            if (part.type === 'reasoning') return [{text: part.text, thought: true, ...signed}];
            if (part.type === 'tool-call') {
                const effective = signature || (needsSignature && !signedFunction ? 'skip_thought_signature_validator' : undefined);
                if (signature) signedFunction = true;
                return [{functionCall: {name: part.toolName, args: part.input, id: part.toolCallId}, ...(effective ? {thoughtSignature: effective} : {})}];
            }
            if (part.type === 'tool-result') return [{functionResponse: {name: part.toolName, response: {name: part.toolName, content: output(part)}, id: part.toolCallId}}];
            return [];
        })};
    });
    if (model.toLowerCase().startsWith('gemma-') && contents[0]?.role === 'user') {
        contents[0].parts.unshift({text: input.system}); return {contents};
    }
    return {contents, systemInstruction: {parts: [{text: input.system}]}};
}
function prepare(config: Config, service: string, model: string, tools: readonly HarnessToolDefinition[], input: HarnessGenerateInput, maxOutputTokens: number) {
    const key = config.token[service]?.trim() || '';
    const headers = new Headers({'content-type': 'application/json'});
    if (service === services.claude) {
        if (key) headers.set('x-api-key', key);
        headers.set('anthropic-version', '2023-06-01'); headers.set('anthropic-dangerous-direct-browser-access', 'true');
        return {url: resolveHttpProxyUrl(config.proxy[service], 'https://api.anthropic.com/v1/messages', 'Claude 代理地址'), headers,
            body: applyHarnessThinking(service, config, model, {
                model, stream: true, max_tokens: maxOutputTokens,
                ...(input.system.trim() ? {system: [{type: 'text', text: input.system}]} : {}),
                messages: claudeMessages(input),
                ...(tools.length ? {tools: tools.map(tool => ({name: tool.name, description: tool.description, input_schema: toolSchema(tool)})), tool_choice: {type: 'auto'}} : {}),
            })};
    }
    if (service === services.gemini) {
        // 与 gemini.ts 及 credentialBinding 统一：仅官方直连发送 x-goog-api-key，代理需显式使用 {key} 占位符。
        const {url, usesOfficialEndpoint} = resolveGeminiEndpoint({
            rawProxy: config.proxy[service],
            officialUrl: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
            model,
            apiKey: key,
        });
        if (usesOfficialEndpoint) appendOptionalHeader(headers, 'x-goog-api-key', key);
        return {url, headers,
            body: applyHarnessThinking(service, config, model, {
                ...geminiMessages(input, model), generationConfig: {maxOutputTokens},
                ...(tools.length ? {tools: [{functionDeclarations: tools.map(tool => ({name: tool.name, description: tool.description, parametersJsonSchema: toolSchema(tool)}))}], toolConfig: {functionCallingConfig: {mode: 'AUTO'}}} : {}),
            })};
    }
    if (service === services.bilibili) return {
        url: `https://${BILIBILI_FREE_TRANSLATION_DOMAIN}/v1/chat/completions`, headers,
        body: {model: BILIBILI_FREE_TRANSLATION_MODEL, messages: openaiMessages(input), stream: true, max_tokens: maxOutputTokens, temperature: 0, chat_template_kwargs: {enable_thinking: false}},
    };
    const endpoint = endpointFor(config, service, model);
    const url = new URL(endpoint.exactEndpoint || `${endpoint.baseURL.replace(/\/$/u, '')}/chat/completions`);
    if (!endpoint.exactEndpoint && endpoint.queryParams) url.search = new URLSearchParams(endpoint.queryParams).toString();
    if (key && service !== services.azureOpenai) headers.set('authorization', `Bearer ${service === services.zhipu ? zhipuBearer(key) : key}`);
    Object.entries(serviceHeaders(service, key) ?? {}).forEach(([name, value]) => headers.set(name, value));
    const customHeaders = parseCustomHeaders(isCustomOpenAIProviderId(service) ? config.customHeaders[service] : undefined);
    if (!customHeaders) throw new Error('自定义请求头必须是有效的 JSON 对象，头名称和值必须符合 HTTP 格式。');
    return {url: url.toString(), headers: mergeCustomHeaders(headers, customHeaders), body: transformBody(service, config, model, {
        model: resolveOfficialMimoModel(endpoint.endpoint, model),
        messages: openaiMessages(input, shouldOmitCustomOpenAISystemRole(config.customOpenAIProviders, service)),
        stream: true, max_tokens: maxOutputTokens,
        ...(tools.length ? {tools: tools.map(tool => ({type: 'function', function: {name: tool.name, description: tool.description, parameters: toolSchema(tool)}})), tool_choice: 'auto'} : {}),
    }, endpoint.endpoint)};
}

/** 有界读取非 2xx 响应正文（<= 32 KiB 且 <= 1000 ms），超时、超限或取消时立即释放底层流。 */
async function readBoundedErrorBody(response: Response, signal: AbortSignal): Promise<string> {
    if (!response.body || signal.aborted) {cancelUnreadResponseBody(response); return '';}
    const reader = response.body.getReader();
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onStop!: () => void;
    const stop = new Promise<'stop'>(resolve => {
        onStop = () => resolve('stop');
        timer = setTimeout(onStop, ERROR_BODY_TIMEOUT_MS);
        signal.addEventListener('abort', onStop, {once: true});
    });
    const readLoop = (async (): Promise<string> => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
            for (;;) {
                const part = await reader.read();
                if (part.done) {done = true; break;}
                const remaining = MAX_ERROR_BODY_BYTES - size;
                if (part.value.byteLength >= remaining) {
                    chunks.push(part.value.subarray(0, remaining));
                    size = MAX_ERROR_BODY_BYTES;
                    break;
                }
                chunks.push(part.value);
                size += part.value.byteLength;
            }
        } catch {return '';}
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.byteLength;}
        return new TextDecoder().decode(bytes);
    })();
    try {
        const result = await Promise.race([readLoop, stop]);
        return result === 'stop' ? '' : result;
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onStop);
        if (done) reader.releaseLock();
        else cancelResponseReader(reader);
    }
}

type ConsumedResponse = {mode: 'sse'; sawDone: boolean} | {mode: 'json'; payload: unknown};

/** SSE 的 CR/LF 和多行 data 均按事件边界用游标单次切片组装；同时支持 application/json 及无 SSE 帧时的 JSON 降级。 */
async function consumeResponse(response: Response, signal: AbortSignal, receive: (value: unknown) => void): Promise<ConsumedResponse> {
    if (!response.body) throw new Error('阅读服务返回了空响应');
    const isJsonContent = JSON_CONTENT_TYPE.test(response.headers.get('content-type') || '');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    const lineBreak = /\r\n|\r|\n/gu;
    let buffered = '', data: string[] = [], fallbackLines: string[] = [], size = 0, done = false, sawData = false, sawDone = false;
    const abort = () => {void reader.cancel().catch(() => undefined);};
    signal.addEventListener('abort', abort, {once: true});
    const dispatch = () => {
        const body = data.join('\n'); data = [];
        if (!body) return;
        if (body.trim() === '[DONE]') {sawDone = true; return;}
        // 读后检查至此只有同步解析；receive/onText 才能由外部回调同步取消。
        receive(parseJson(body, '阅读服务返回了无效的流式数据'));
        if (signal.aborted) throw new DOMException('Reading cancelled', 'AbortError');
    };
    const line = (value: string) => {
        if (value === '') {dispatch(); return;}
        if (value.startsWith('data:')) {
            if (!sawData) {sawData = true; fallbackLines = [];}
            data.push(value.slice(5).replace(/^ /u, ''));
        } else if (!sawData) {
            fallbackLines.push(value);
        }
    };
    try {
        for (;;) {
            if (signal.aborted) throw new DOMException('Reading cancelled', 'AbortError');
            const chunk = await reader.read();
            if (signal.aborted) throw new DOMException('Reading cancelled', 'AbortError');
            if (chunk.done) {done = true; buffered += decoder.decode(); break;}
            size += chunk.value.byteLength; if (size > MAX_STREAM_BYTES) throw new Error('阅读服务响应过大');
            buffered += decoder.decode(chunk.value, {stream: true});
            if (!isJsonContent) {
                let cursor = 0;
                lineBreak.lastIndex = 0;
                for (;;) {
                    const match = lineBreak.exec(buffered); if (!match) break;
                    // CR 可能位于两个网络块的交界，等待后续字节再消费 CRLF。
                    if (match[0] === '\r' && match.index === buffered.length - 1) break;
                    line(buffered.slice(cursor, match.index));
                    cursor = match.index + match[0].length;
                }
                if (cursor > 0) buffered = buffered.slice(cursor);
            }
        }
        if (isJsonContent) return {mode: 'json', payload: parseJson(buffered, '阅读服务返回了无效的 JSON 响应')};
        if (buffered) line(buffered.replace(/\r$/u, ''));
        dispatch();
        if (!sawData) {
            const raw = fallbackLines.join('\n').trim();
            if (raw.startsWith('{')) return {mode: 'json', payload: parseJson(raw, '阅读服务返回了无效的 JSON 响应')};
        }
        return {mode: 'sse', sawDone};
    } finally {
        signal.removeEventListener('abort', abort);
        // 远端取消握手可能永久挂起；未读尽时通过 cancelResponseReader 立即取消并释放锁。
        if (done) reader.releaseLock();
        else cancelResponseReader(reader);
    }
}

const PARTIAL_ARG_PATHS: Record<string, Record<string, string>> = {
    read_context: {'$.reason': 'reason'},
    search_memory: {'$.query': 'query'},
};

type PendingCall = {id: string; name: string; input: string; value?: unknown; signature?: string; part?: RecordValue};
async function generate(config: Config, service: string, model: string, tools: readonly HarnessToolDefinition[], input: HarnessGenerateInput,
    options: HarnessStreamOptions, captureUsage?: (event: ModelUsageEvent) => void, connected?: () => void): Promise<HarnessGenerateResult> {
    const purpose = options.purpose ?? 'reading';
    const maxOutputTokens = options.maxOutputTokens ?? 1200;
    const prepared = prepare(config, service, model, tools, input, maxOutputTokens);
    const startedAt = Date.now();
    const rawSecrets = [...getServiceApiKeys(config, service), ...Object.values(parseCustomHeaders(config.customHeaders[service]) ?? {})];
    const secrets = rawSecrets.flatMap(value => {
        const encoded = encodeURIComponent(value);
        return encoded === value ? [value] : [value, encoded];
    });
    let measuredUsage: ReturnType<typeof normalizeOpenAICompatibleUsage> | undefined;
    try {
        const response = await runtimeFetch(prepared.url, {method: 'POST', headers: prepared.headers, body: JSON.stringify(prepared.body),
            signal: input.signal, redirect: 'error', ...(service === services.bilibili ? {credentials: 'omit' as const} : {})});
        if (!response.ok) {
            const responseBody = await readBoundedErrorBody(response, input.signal);
            throw normalizeLlmTransportError(service, new Error(response.statusText), secrets, input.signal.aborted, {
                message: response.statusText, statusCode: response.status, responseBody,
                responseHeaders: Object.fromEntries(response.headers.entries()),
                isRetryable: response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500,
            });
        }
        connected?.();
        let visible = '', reasoning = '', finish = '', actualModel = model, usage: any;
        const calls = new Map<number, PendingCall>(); const assistant: RecordValue[] = [];
        const claudeBlocks = new Map<number, RecordValue>();
        let geminiText: RecordValue | undefined, geminiReasoning: RecordValue | undefined, geminiCall: PendingCall | undefined;
        const bili = service === services.bilibili ? createBilibiliVisibleStream() : undefined;
        const providerError = (raw: RecordValue) => {
            const normalized = normalizeLlmTransportError(service, new Error('阅读服务返回错误，请重试'), secrets, input.signal.aborted, {
                message: '阅读服务返回错误，请重试', data: raw,
                responseHeaders: Object.fromEntries(response.headers.entries()), isRetryable: false,
            });
            if (!normalized.message.includes('阅读服务返回错误')) normalized.message = `阅读服务返回错误：${normalized.message}`;
            return normalized;
        };
        const append = (value: unknown) => {
            if (value == null) return; if (typeof value !== 'string') throw new Error('阅读服务返回了无效正文');
            const next = bili ? bili.append(value) : visible + value; if (next !== visible) {visible = next; input.onText?.(visible);}
        };
        const appendOpenAIReasoning = (source: RecordValue) => {
            if (typeof source.reasoning_content === 'string' && source.reasoning_content) reasoning += source.reasoning_content;
            else if (typeof source.reasoning === 'string') reasoning += source.reasoning;
        };
        const pending = (index: unknown) => {
            if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) > 16) throw new Error('阅读服务返回了无效工具编号');
            let call = calls.get(index as number); if (!call) {call = {id: '', name: '', input: ''}; calls.set(index as number, call);} return call;
        };
        const applyOpenAIToolCall = (part: unknown) => {
            if (!object(part)) throw new Error('阅读服务返回了无效工具调用');
            const incomingId = part.id;
            const incomingName = part.function?.name;
            if (incomingId != null && typeof incomingId !== 'string') throw new Error('阅读服务工具标识冲突');
            if (incomingName != null && typeof incomingName !== 'string') throw new Error('阅读服务工具名称冲突');
            const id = incomingId || '';
            const name = incomingName || '';
            const call = pending(part.index ?? (calls.size > 0 && !id && !name ? calls.size - 1 : calls.size));
            if (id) {if (call.id && call.id !== id) throw new Error('阅读服务工具标识冲突'); call.id = id;}
            if (name) {if (call.name && call.name !== name) throw new Error('阅读服务工具名称冲突'); call.name = name;}
            if (part.function?.arguments != null) {
                if (typeof part.function.arguments !== 'string') throw new Error('阅读服务工具参数无效');
                call.input += part.function.arguments;
            }
            call.signature ||= part.extra_content?.google?.thought_signature;
        };
        const handleGeminiPayload = (raw: RecordValue) => {
            actualModel = scalar(raw.modelVersion) || actualModel; usage = raw.usageMetadata || usage;
            const candidates = array(raw.candidates);
            if (!candidates.length && raw.promptFeedback?.blockReason) {
                throw new Error(`Gemini 拦截了本次请求（${scalar(raw.promptFeedback.blockReason)}）`);
            }
            const candidate = candidates[0]; finish = scalar(candidate?.finishReason) || finish;
            for (const part of array(candidate?.content?.parts)) {
                if (!object(part)) throw new Error('阅读服务返回了无效正文块');
                if (part.functionCall) {
                    const fn = part.functionCall;
                    if (!object(fn)) throw new Error('阅读服务工具调用无效');
                    if (fn.partialArgs != null || fn.willContinue === true) {
                        if (fn.name != null) {geminiCall = pending(calls.size); geminiCall.id = fn.id || crypto.randomUUID(); geminiCall.name = fn.name; geminiCall.value = {};}
                        if (!geminiCall || fn.partialArgs != null && !Array.isArray(fn.partialArgs)) throw new Error('阅读服务流式工具参数无效');
                        for (const arg of fn.partialArgs ?? []) {
                            // 只允许白名单内的扁平字符串参数，拒绝额外/嵌套路径，避免把 JSONPath 当可执行赋值。
                            const allowedPaths = PARTIAL_ARG_PATHS[geminiCall.name];
                            const field = object(arg) && typeof arg.jsonPath === 'string' ? allowedPaths?.[arg.jsonPath] : undefined;
                            if (!field || typeof arg.stringValue !== 'string') throw new Error(`${geminiCall.name} 工具参数无效`);
                            const value = geminiCall.value as Record<string, string>; value[field] = (value[field] || '') + arg.stringValue;
                        }
                        geminiCall.signature ||= part.thoughtSignature;
                        if (fn.willContinue !== true && fn.partialArgs.every((arg: RecordValue) => arg.willContinue !== true)) geminiCall = undefined;
                    } else if (fn.name == null && fn.args == null && geminiCall) {geminiCall = undefined;}
                    else {
                        const call = pending(calls.size); call.id = fn.id || crypto.randomUUID(); call.name = fn.name; call.signature = part.thoughtSignature;
                        if (typeof fn.args === 'string') call.input = fn.args; else call.value = fn.args;
                    }
                } else if (part.text !== undefined) {
                    if (typeof part.text !== 'string') throw new Error('阅读服务返回了无效正文');
                    let target: RecordValue | undefined;
                    if (!part.text) target = part.thought === true ? geminiReasoning : geminiText;
                    else if (part.thought === true) {
                        geminiText = undefined;
                        if (!geminiReasoning) {geminiReasoning = {type: 'reasoning', text: ''}; assistant.push(geminiReasoning);}
                        target = geminiReasoning; target.text += part.text;
                    } else {
                        geminiReasoning = undefined; append(part.text);
                        if (!geminiText) {geminiText = {type: 'text', text: ''}; assistant.push(geminiText);}
                        target = geminiText; target.text += part.text;
                    }
                    if (target && part.thoughtSignature) target.providerOptions = {google: {thoughtSignature: part.thoughtSignature}};
                }
            }
        };
        const consumed = await consumeResponse(response, input.signal, raw => {
            input.onActivity?.();
            if (!object(raw)) throw new Error('阅读服务返回了无效事件');
            if (raw.error || raw.type === 'error') throw providerError(raw);
            if (service === services.claude) {
                if (raw.type === 'message_start') {actualModel = scalar(raw.message?.model) || model; usage = raw.message?.usage;}
                else if (raw.type === 'content_block_start') {
                    const part = raw.content_block;
                    if (part?.type === 'tool_use') {const call = pending(raw.index); call.id = part.id; call.name = part.name; call.value = part.input; call.part = {}; assistant.push(call.part);}
                    else if (part?.type === 'text' || part?.type === 'thinking' || part?.type === 'redacted_thinking') {
                        const initial = part.type === 'text' ? scalar(part.text) : part.type === 'thinking' ? scalar(part.thinking) : '';
                        const block: RecordValue = {type: part.type === 'text' ? 'text' : 'reasoning', text: initial,
                            ...(part.type === 'redacted_thinking' ? {providerOptions: {anthropic: {redactedData: part.data}}} : {})};
                        if (part.type === 'text' && initial) append(initial);
                        claudeBlocks.set(raw.index, block); assistant.push(block);
                    }
                } else if (raw.type === 'content_block_delta') {
                    if (raw.delta?.type === 'text_delta' || raw.delta?.type === 'thinking_delta' || raw.delta?.type === 'signature_delta') {
                        const block = claudeBlocks.get(raw.index); if (!block) throw new Error('阅读服务返回了未知正文块');
                        if (raw.delta.type === 'signature_delta') {
                            const prev = block.providerOptions?.anthropic?.signature ?? '';
                            block.providerOptions = {anthropic: {signature: prev + scalar(raw.delta.signature)}};
                        } else {
                            const delta = raw.delta.type === 'text_delta' ? raw.delta.text : raw.delta.thinking;
                            if (typeof delta !== 'string') throw new Error('阅读服务返回了无效正文');
                            block.text += delta; if (raw.delta.type === 'text_delta') append(delta);
                        }
                    } else if (raw.delta?.type === 'input_json_delta') {
                        if (typeof raw.delta.partial_json !== 'string') throw new Error('阅读服务工具参数无效');
                        pending(raw.index).input += raw.delta.partial_json;
                    }
                } else if (raw.type === 'message_delta') {
                    finish = scalar(raw.delta?.stop_reason) || finish;
                    if (object(raw.usage)) {
                        const merged: RecordValue = {...usage};
                        for (const [key, value] of Object.entries(raw.usage)) if (value != null) merged[key] = value;
                        usage = merged;
                    }
                }
            } else if (service === services.gemini) {
                handleGeminiPayload(raw);
            } else {
                actualModel = scalar(raw.model) || actualModel; usage = raw.usage || usage;
                if (raw.choices != null) {
                    if (!Array.isArray(raw.choices)) throw new Error('阅读服务返回了无效 choices');
                    const choice = raw.choices[0]; finish = scalar(choice?.finish_reason) || finish;
                    const delta = choice?.delta;
                    if (delta) {
                        if (!object(delta)) throw new Error('阅读服务返回了无效 delta');
                        append(delta.content); appendOpenAIReasoning(delta);
                        for (const part of array(delta.tool_calls)) applyOpenAIToolCall(part);
                    }
                }
            }
        });
        if (consumed.mode === 'json') {
            const payload = consumed.payload;
            if (!object(payload)) throw new Error('阅读服务返回了无效事件');
            if (payload.error || payload.type === 'error') throw providerError(payload);
            if (service === services.claude) {
                actualModel = scalar(payload.model) || model; usage = payload.usage;
                for (const part of array(payload.content)) {
                    if (!object(part)) throw new Error('阅读服务返回了无效正文块');
                    if (part.type === 'text') {
                        if (typeof part.text !== 'string') throw new Error('阅读服务返回了无效正文');
                        if (part.text) {append(part.text); assistant.push({type: 'text', text: part.text});}
                    } else if (part.type === 'thinking') {
                        if (typeof part.thinking !== 'string') throw new Error('阅读服务返回了无效正文');
                        assistant.push({type: 'reasoning', text: part.thinking,
                            ...(typeof part.signature === 'string' && part.signature ? {providerOptions: {anthropic: {signature: part.signature}}} : {})});
                    } else if (part.type === 'redacted_thinking') {
                        assistant.push({type: 'reasoning', text: '', providerOptions: {anthropic: {redactedData: part.data}}});
                    } else if (part.type === 'tool_use') {
                        const call = pending(calls.size); call.id = part.id; call.name = part.name; call.value = part.input; call.part = {}; assistant.push(call.part);
                    }
                }
                finish = scalar(payload.stop_reason) || (calls.size ? 'tool_use' : visible ? 'end_turn' : '');
            } else if (service === services.gemini) {
                handleGeminiPayload(payload);
            } else {
                if (!Array.isArray(payload.choices)) throw new Error('阅读服务返回了无效 choices');
                actualModel = scalar(payload.model) || actualModel; usage = payload.usage || usage;
                const choice = payload.choices[0]; finish = scalar(choice?.finish_reason) || finish;
                const message = choice?.message;
                if (message) {
                    if (!object(message)) throw new Error('阅读服务返回了无效 delta');
                    append(message.content); appendOpenAIReasoning(message);
                    for (const part of array(message.tool_calls)) applyOpenAIToolCall(part);
                }
                if (!finish && !bili && (visible || calls.size)) finish = calls.size ? 'tool_calls' : 'stop';
            }
        } else if (!finish && !bili && service !== services.claude && service !== services.gemini && consumed.sawDone && (visible || calls.size)) {
            finish = calls.size ? 'tool_calls' : 'stop';
        }
        if (!finish) throw new Error('阅读服务响应未完成，请重试');
        if (bili) {
            if (finish === 'length') throw new Error('B站讲解已截断，请缩短选文后重试');
            if (finish !== 'stop') throw new Error('B站没有返回完整有效的讲解，请重试');
            visible = bili.finish();
        }
        const toolCalls: HarnessToolCall[] = [...calls.values()].map(call => {
            if (typeof call.id !== 'string' || !call.id || typeof call.name !== 'string' || !call.name) throw new Error('阅读服务工具调用缺少标识');
            let value = call.value;
            if (call.input) {try {value = JSON.parse(call.input);} catch {throw new Error('阅读服务工具参数不是有效 JSON');}}
            // 缺省参数使用空对象；显式 null 必须原样交给共享严格校验，不能被转换成合法输入。
            const parsedInput = value === undefined ? {} : value;
            const part = {type: 'tool-call', toolCallId: call.id, toolName: call.name, input: parsedInput,
                ...(call.signature ? {providerOptions: {google: {thoughtSignature: call.signature}}} : {})};
            if (call.part) Object.assign(call.part, part); else assistant.push(part);
            return {id: call.id, name: call.name, input: parsedInput};
        });
        if (service !== services.gemini && service !== services.claude) {
            if (visible) assistant.unshift({type: 'text', text: visible});
            if (reasoning && !bili) assistant.unshift({type: 'reasoning', text: reasoning});
        }
        measuredUsage = service === services.claude ? normalizeClaudeUsage(usage, actualModel)
            : service === services.gemini ? normalizeGeminiUsage(usage, actualModel) : normalizeOpenAICompatibleUsage(usage, actualModel);
        options.validateStep?.({text: visible, toolCalls, actualModel, finishReason: finish});
        captureUsage?.({serviceId: service, configuredModel: model, startedAt, durationMs: Date.now() - startedAt,
            purpose, outcome: 'success', ...measuredUsage});
        return {text: visible, assistant: {role: 'assistant', content: assistant}, toolCalls};
    } catch (error) {
        const outcome = input.signal.aborted
            ? input.signal.reason instanceof Error && /超时/u.test(input.signal.reason.message) ? 'timeout' : 'cancelled'
            : 'error';
        captureUsage?.(measuredUsage
            ? {serviceId: service, configuredModel: model, startedAt, durationMs: Date.now() - startedAt, purpose, outcome, ...measuredUsage}
            : {...createHarnessUsageEvent({service, model, startedAt, durationMs: Date.now() - startedAt, outcome}), purpose});
        throw error;
    }
}

export function createHarnessStreamExecutor(
    config: Config, service: string, model: string, tools: readonly HarnessToolDefinition[],
    recordUsage?: (event: ModelUsageEvent) => void, options: HarnessStreamOptions = {},
): HarnessGenerate {
    if (isTranslationServiceDisabled(config.disabledTranslationServices, service)) throw new Error(TRANSLATION_SERVICE_DISABLED_MESSAGE);
    const allowedTools = options.allowedTools ?? ['read_context'];
    if (tools.some(tool => !allowedTools.includes(tool.name))) throw new Error('不支持的阅读助手工具');
    if (service !== services.bilibili) {
        model = model.trim();
        if (!model) throw new Error('请先为阅读助手选择一个模型');
        if (!isHarnessService(service, config.customOpenAIProviders)) throw new Error(`阅读助手尚未适配这个服务: ${service}`);
    }
    const frozen = snapshotHarnessConfig(config);
    return async input => {
        const startedAt = Date.now();
        let event: ModelUsageEvent | undefined;
        const capture = recordUsage ? (value: ModelUsageEvent) => {event = value;} : undefined;
        try {
            if (service === services.bilibili) return await generate(frozen, service, model, tools, input, options, capture);
            const keys = getServiceApiKeys(frozen, service);
            let connected = false;
            const run = async (selected: Config): Promise<HarnessGenerateResult> => {
                connected = false;
                try {return await generate(selected, service, model, tools, input, options, capture, () => {connected = true;});}
                catch (error) {
                    throw normalizeHarnessTransportError(error, service, '', frozen.customHeaders[service],
                        (provider, failure, headers) => failure instanceof LlmTransportError
                            ? redactApiKeyError(failure, [...keys, ...headers]) : normalizeLlmTransportError(provider, failure, [...keys, ...headers], input.signal.aborted));
                }
            };
            // 建连失败可换 Key，已经收到响应后不重放已开始的生成，且不再把失败记成成功。
            return await (keys.length < 2 ? run(withServiceApiKey(frozen, service, keys[0] ?? ''))
                : runWithApiKeyRotation(frozen, service, run, {signal: input.signal, model, shouldRotate: () => !connected}));
        } finally {
            if (event) {try {recordUsage?.({...event, startedAt, durationMs: Date.now() - startedAt});} catch { /* 保持一次生成一条统计，失败回调不影响正文。 */ }}
        }
    };
}
