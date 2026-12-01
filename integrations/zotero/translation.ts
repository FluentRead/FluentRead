/**
 * @file integrations/zotero/translation.ts
 * 文件职责：把 Zotero 独立设置连接到 FluentRead 的分段翻译、微软协议和 OpenAI 兼容 HTTP 执行器。
 * 主要内容：每次调用固定设置，术语在本地用已有占位符规则保护与恢复（支持留空保留原词与短大写缩写精确匹配）；兼容端点保留 exactEndpoint 路径、有界读取错误正文、规范非标准网关 JSON 并拦截截断/拒绝/未闭合思考标签；微软批量异常自动逐段降级，401/403 给出专属提示；支持 thinkingEffort 与连接测试。
 * 模块边界：不读取 Zotero、浏览器扩展配置或持久化，不自建供应商协议；网络端口由独立应用组合根注入。
 */
import {services} from '../../src/core/config/catalog';
import {protectGlossaryText, type GlossaryProtectionEntry} from '../../src/core/glossary';
import {isNativeBatchResponseError} from '../../src/core/translation/nativeBatch';
import {serializeTranslationSlots, parseTranslationSlots} from '../../src/core/translation/slotProtocol';
import {stripTranslationReasoning} from '../../src/core/translation/prompts';
import {createRuntimeAbortContext, type RuntimeFetch} from '../../src/platform/http/runtime';
import {translateMicrosoftTextsWithTransport} from '../../src/providers/translation/microsoftTransport';
import {standaloneOpenAIExecution} from '../../src/providers/translation/ai-sdk/openai-http';
import {parseChatCompletionsEndpoint} from '../../src/providers/translation/ai-sdk/endpoints';
import {LlmTransportError, normalizeLlmTransportError} from '../../src/providers/translation/ai-sdk/transport-errors';
import {commonMsgTemplate} from '../../src/services/translation/templates';
import {createTranslationProviderConfigSnapshot} from '../../src/services/translation/requestSnapshot';
import {createDocumentSegmentTranslator} from '../../src/features/document-translation/services/translation';
import type {DocumentTranslationRequestOptions} from '../../src/features/document-translation/services/translation';
import {isTimeoutError} from './compat';
import type {TranslationSettings} from './contracts';
import {normalizeCompatibleEndpoint, normalizeSettings} from './settings';

export interface ZoteroTranslationOptions {fetch?: RuntimeFetch; timeoutMs?: number}

const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_SUCCESS_BODY_BYTES = 16 * 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function buildSyntheticResponse(response: Response, body: BodyInit | null): Response {
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

function isShortAllCapsAcronym(term: string): boolean {
    return /^[A-Z0-9][A-Z0-9_-]{1,7}$/u.test(term) && /[A-Z]{2}/u.test(term);
}

export function parseZoteroGlossary(value: string): GlossaryProtectionEntry[] {
    const entries: GlossaryProtectionEntry[] = [];
    for (const line of value.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const match = trimmed.match(/^([^=\t]+?)(?:\t|\s*=\s*)(.*)$/u);
        const source = match?.[1].trim() ?? '';
        if (!match || !source) throw new Error('术语表请每行填写“原词 = 译法”（留空译法可保留原词不译）');
        const target = match[2].trim();
        entries.push({source, target, caseSensitive: isShortAllCapsAcronym(source)});
        if (entries.length > 500) throw new Error('术语表最多支持 500 个词条');
    }
    return entries;
}

function isRedirectFetchError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const message = typeof (error as {message?: unknown}).message === 'string' ? (error as {message: string}).message : '';
    const cause = (error as {cause?: {message?: unknown}}).cause;
    const causeMessage = cause && typeof cause.message === 'string' ? cause.message : '';
    return /redirect/iu.test(`${message} ${causeMessage}`);
}

/** 按字节上限读取响应体，防止异常或恶意端点返回超大错误页耗尽内存。 */
async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    if (!response.body) {
        const text = await response.text();
        const encoded = new TextEncoder().encode(text);
        const bounded = encoded.byteLength > maxBytes ? encoded.subarray(0, maxBytes) : encoded;
        const copy = new Uint8Array(new ArrayBuffer(bounded.byteLength));
        copy.set(bounded);
        return copy;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (total < maxBytes) {
            const {done, value} = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            const remaining = maxBytes - total;
            if (value.byteLength > remaining) {
                chunks.push(value.subarray(0, remaining));
                total += remaining;
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
    } finally {
        try {await reader.cancel();} catch { /* 取消流失败不覆盖已读取内容。 */ }
        finally {reader.releaseLock();}
    }
    const output = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

function coerceFiniteNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value.trim());
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
}

function normalizeUsageFields(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const source = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
        const num = coerceFiniteNumber(source[key]);
        if (num !== undefined) normalized[key] = num;
    }
    const normalizeDetails = (raw: unknown, keys: readonly string[]) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const details: Record<string, unknown> = {};
        for (const key of keys) {
            const num = coerceFiniteNumber((raw as Record<string, unknown>)[key]);
            if (num !== undefined) details[key] = num;
        }
        return Object.keys(details).length ? details : undefined;
    };
    const promptDetails = normalizeDetails(source.prompt_tokens_details, ['cached_tokens']);
    if (promptDetails) normalized.prompt_tokens_details = promptDetails;
    const completionDetails = normalizeDetails(source.completion_tokens_details,
        ['reasoning_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens']);
    if (completionDetails) normalized.completion_tokens_details = completionDetails;
    return normalized;
}

/**
 * 兼容常见 OpenAI 网关的轻微类型偏差（数值 id、字符串时间戳/usage、对象型 reasoning），
 * 同时显式拦截模型拒绝（refusal）、内容审核（content_filter）与截断（length）。
 */
function normalizeCompatiblePayload(parsed: unknown): unknown {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
    const root = {...(parsed as Record<string, unknown>)};
    if (typeof root.id === 'number') root.id = String(root.id);
    else if (root.id != null && typeof root.id !== 'string') delete root.id;
    if (root.model != null && typeof root.model !== 'string') root.model = String(root.model);
    if (root.created != null) {
        const created = coerceFiniteNumber(root.created);
        if (created !== undefined) root.created = created;
        else delete root.created;
    }
    if (root.usage != null) {
        const usage = normalizeUsageFields(root.usage);
        if (usage) root.usage = usage;
        else delete root.usage;
    }
    if (Array.isArray(root.choices)) {
        root.choices = root.choices.map(rawChoice => {
            if (!rawChoice || typeof rawChoice !== 'object' || Array.isArray(rawChoice)) return rawChoice;
            const choice = {...(rawChoice as Record<string, unknown>)};
            const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason.trim().toLowerCase() : '';
            if (finishReason === 'content_filter') {
                throw new LlmTransportError('翻译内容触发了模型安全过滤（content_filter），请调整服务或分段后重试', {
                    kind: 'response', retryable: false, code: 'CONTENT_FILTER',
                });
            }
            if (finishReason === 'length') {
                throw new LlmTransportError('模型输出因长度限制被截断，请重试或改用更大输出上限的模型', {
                    kind: 'response', retryable: true, code: 'OUTPUT_TRUNCATED',
                });
            }
            if (choice.finish_reason != null && typeof choice.finish_reason !== 'string') {
                choice.finish_reason = String(choice.finish_reason);
            }
            if (choice.message && typeof choice.message === 'object' && !Array.isArray(choice.message)) {
                const message = {...(choice.message as Record<string, unknown>)};
                if (typeof message.refusal === 'string' && message.refusal.trim()) {
                    throw new LlmTransportError('模型拒绝了该段翻译请求，请检查模型策略或切换服务', {
                        kind: 'response', retryable: false, code: 'MODEL_REFUSAL',
                    });
                }
                if (message.reasoning != null && typeof message.reasoning !== 'string') delete message.reasoning;
                if (message.reasoning_content != null && typeof message.reasoning_content !== 'string') delete message.reasoning_content;
                choice.message = message;
            }
            return choice;
        });
    }
    return root;
}

/** 清理完整与未闭合的 <think> 推理块，避免推理文本泄漏进译文 PDF。 */
function stripAllReasoning(text: string): string {
    return stripTranslationReasoning(text).replace(/<think\b[^>]*>[\s\S]*$/iu, '').trim();
}

/** 即使适配网络忽略取消，也立即结束当前调用并观察晚到拒绝。 */
async function withRequestBudget<T>(work: (signal: AbortSignal) => Promise<T>, caller: AbortSignal | undefined,
    timeoutMs: number): Promise<T> {
    const budget = createRuntimeAbortContext(timeoutMs, caller);
    const signal = budget.signal;
    let abort: (() => void) | undefined;
    try {
        signal.throwIfAborted();
        return await new Promise<T>((resolve, reject) => {
            abort = () => reject(new DOMException(budget.didTimeout() ? '翻译请求超时，请重试或更换服务' : '翻译已取消',
                budget.didTimeout() ? 'TimeoutError' : 'AbortError'));
            signal.addEventListener('abort', abort, {once: true});
            Promise.resolve().then(() => {signal.throwIfAborted(); return work(signal);}).then(resolve, reject);
            if (signal.aborted) abort();
        });
    } finally {
        if (abort) signal.removeEventListener('abort', abort);
        budget.cleanup();
    }
}

export function createZoteroTranslator(rawSettings: TranslationSettings, options: ZoteroTranslationOptions = {}) {
    const settings = normalizeSettings(rawSettings);
    const glossary = parseZoteroGlossary(settings.glossary);
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs! > 0 ? options.timeoutMs!
        : settings.service === 'compatible' ? 120_000 : 30_000;
    const rawFetch = options.fetch ?? globalThis.fetch;

    const sendFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        try {
            return await rawFetch(input, {
                ...init, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
            });
        } catch (error) {
            if (!init?.signal?.aborted && isRedirectFetchError(error)) {
                throw new LlmTransportError('接口返回了重定向响应；为保护 API 密钥安全已禁用自动重定向，请填写最终直连地址', {
                    kind: 'bad-request', retryable: false, code: 'REDIRECT_NOT_ALLOWED',
                });
            }
            throw error;
        }
    };

    const transport: RuntimeFetch = (input, init) => sendFetch(input, init);

    async function translate(sources: string[], _context: string, request: DocumentTranslationRequestOptions): Promise<string[]> {
        const signal = request.signal;
        signal?.throwIfAborted();
        const sourceLanguage = request.sourceLanguage ?? settings.sourceLanguage;
        const targetLanguage = request.targetLanguage ?? settings.targetLanguage;
        try {
            return await withRequestBudget(async activeSignal => {
                if (settings.service === 'microsoft') {
                    const packets = sources.map((source, index) => protectGlossaryText(source, glossary, String(index)));
                    const runMicrosoft = async (batchPackets: typeof packets, enableBatch: boolean) => {
                        const results = await translateMicrosoftTextsWithTransport(transport, batchPackets.map(packet => packet.text),
                            sourceLanguage, targetLanguage, activeSignal, enableBatch);
                        activeSignal.throwIfAborted();
                        return results.map((result, index) => batchPackets[index].restore(result));
                    };
                    try {
                        return await runMicrosoft(packets, request.enableNativeBatch !== false);
                    } catch (error) {
                        if (packets.length > 1 && isNativeBatchResponseError(error)) {
                            const fallbackResults: string[] = [];
                            for (const packet of packets) {
                                activeSignal.throwIfAborted();
                                const [single] = await runMicrosoft([packet], false);
                                fallbackResults.push(single);
                            }
                            return fallbackResults;
                        }
                        throw error;
                    }
                }
                const endpoint = normalizeCompatibleEndpoint(settings.endpoint);
                if (!settings.model || /[\u0000-\u001f]/u.test(settings.model)) throw new Error('请在设置中填写有效的模型名称');
                const parsedEndpoint = parseChatCompletionsEndpoint(endpoint);
                const compatibleTransport: RuntimeFetch = async (input, init) => {
                    const response = await sendFetch(parsedEndpoint.exactEndpoint ?? input, init);
                    if (NULL_BODY_STATUSES.has(response.status)) {
                        return buildSyntheticResponse(response, null);
                    }
                    if (!response.ok) {
                        const bounded = await readBoundedBytes(response, MAX_ERROR_BODY_BYTES);
                        return buildSyntheticResponse(response, bounded);
                    }
                    const rawBytes = await readBoundedBytes(response, MAX_SUCCESS_BODY_BYTES);
                    const rawText = new TextDecoder().decode(rawBytes);
                    let parsed: unknown;
                    try {parsed = JSON.parse(rawText);} catch {
                        return buildSyntheticResponse(response, rawText);
                    }
                    const normalized = normalizeCompatiblePayload(parsed);
                    return buildSyntheticResponse(response, JSON.stringify(normalized));
                };
                const slot = sources.length > 1 ? serializeTranslationSlots(sources) : undefined;
                const packet = protectGlossaryText(slot?.payload ?? sources[0] ?? '', glossary, 'zotero');
                const thinkingEffort = settings.thinkingEffort ?? 'auto';
                const current = createTranslationProviderConfigSnapshot({
                    service: services.custom, from: sourceLanguage, to: targetLanguage, useCache: false, enableAIContext: false,
                    model: {[services.custom]: settings.model}, customModel: {}, proxy: {}, custom: endpoint,
                    deeplx: '', newApiUrl: '', minimaxBillingPlan: '', minimaxRegion: '', mimoBillingPlan: '', mimoRegion: '',
                    azureOpenaiEndpoint: '', customBody: {}, system_role: {}, user_role: {},
                    deepseekApiType: '', deepseekThinkingMode: '', token: {[services.custom]: settings.apiKey},
                    ...(thinkingEffort !== 'auto' ? {modelThinking: {[services.custom]: {[settings.model]: thinkingEffort}}} : {}),
                    glossaryProtectedTokens: packet.tokens,
                });
                const contextParts = [request.pageContext?.trim(), request.discourseContext?.trim()].filter(Boolean) as string[];
                const effectiveContext = contextParts.length > 0 ? contextParts.join('\n\n') : undefined;
                const body = JSON.parse(commonMsgTemplate({
                    current, origin: packet.text, context: effectiveContext,
                    serviceOverride: services.custom, targetLanguage, sourceLanguage, modelOverride: settings.model,
                    thinkingOverride: thinkingEffort,
                })) as Record<string, unknown>;
                const result = await standaloneOpenAIExecution.run({
                    endpoint: parsedEndpoint,
                    apiKey: settings.apiKey || undefined,
                    requestBody: {...body, stream: false},
                    fetch: compatibleTransport,
                    signal: activeSignal,
                    maxRetries: 0,
                });
                activeSignal.throwIfAborted();
                const restored = packet.restore(stripAllReasoning(result));
                if (!restored.trim()) throw new Error('翻译服务没有返回有效译文');
                if (!slot) return [restored];
                const values = parseTranslationSlots(slot, restored);
                if (!values) throw new LlmTransportError('模型未完整保留文档分段，正在改为逐段翻译', {
                    code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', kind: 'response', retryable: false,
                });
                return values;
            }, signal, Math.min(timeoutMs, request.timeout ?? timeoutMs));
        } catch (error) {
            if (signal?.aborted) throw new DOMException('翻译已取消', 'AbortError');
            if (isTimeoutError(error)) {
                throw new LlmTransportError('翻译请求超时，请重试或更换服务', {kind: 'timeout', retryable: true});
            }
            if (error instanceof LlmTransportError || (error as {code?: unknown})?.code === 'GLOSSARY_PLACEHOLDER_INVALID') throw error;
            const http = error as {statusCode?: number; retryAfterMs?: number};
            if (settings.service === 'microsoft' && Number.isInteger(http?.statusCode)) {
                const status = http.statusCode!;
                if (status === 401 || status === 403) {
                    throw new LlmTransportError('微软公共翻译接口暂时拒绝访问，请稍后重试或切换为自定义模型', {
                        kind: 'authentication', statusCode: status, retryable: false, retryAfterMs: http.retryAfterMs,
                    });
                }
                const normalized = normalizeLlmTransportError(settings.service, error, [], false, {
                    message: `HTTP ${status}`, statusCode: status,
                    isRetryable: status === 408 || status === 429 || status >= 500,
                });
                throw new LlmTransportError(normalized.message, {...normalized, retryAfterMs: http.retryAfterMs});
            }
            throw standaloneOpenAIExecution.normalizeError(settings.service, error,
                [settings.apiKey, settings.endpoint].filter(Boolean), false);
        }
    }

    const segments = createDocumentSegmentTranslator({
        waitUntilReady: () => undefined,
        getDefaultService: () => settings.service,
        getDefaultModel: () => settings.model,
        getRequestTimeout: () => timeoutMs,
        supportsBatch: service => service === 'microsoft',
        supportsAIMultiSegment: service => service === 'compatible',
        translateText: async (source, context, request) => (await translate([source], context, request))[0],
        translateTextBatch: translate,
    });
    return {segments, selection: async (text: string, signal: AbortSignal) => {
        const source = text.trim();
        if (!source || source.length > 30_000) throw new Error('请选择不超过 30000 字符的正文');
        return (await translate([source], '', {signal, pageContext: ''}))[0];
    }};
}

/** 发送极小样本验证翻译接口、模型与密钥配置，避免解析大 PDF 后才暴露配置错误。 */
export async function testZoteroTranslationConnection(
    rawSettings: TranslationSettings,
    options: ZoteroTranslationOptions = {},
    signal?: AbortSignal,
): Promise<string> {
    const activeSignal = signal ?? new AbortController().signal;
    const translator = createZoteroTranslator(rawSettings, {
        ...options,
        timeoutMs: Math.min(options.timeoutMs ?? 20_000, 30_000),
    });
    return await translator.selection('Hello', activeSignal);
}
