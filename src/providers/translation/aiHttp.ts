/**
 * @file src/providers/translation/aiHttp.ts
 *
 * 文件职责：为原生 JSON AI 翻译适配器提供共享的超时、取消、HTTP 错误处理、JSON 读取与模型用量上报生命周期。
 * 主要内容：暴露 buildAiTemplateInput、createCompactBatchTruncatedError、resolveAiRequestTimeoutMs 与 executeAiJsonRequest，统一完成模板参数组装、超时/调用方取消合并、响应限流观察、非 2xx 错误（含多模态图片不支持检测）、JSON 解析、实际模型与用量归一上报及异常降级上报。
 * 模块边界：本文件位于 provider 适配层，仅编排单次 JSON AI 请求的通用响应与计量生命周期；具体 HTTP 请求发起（含 runtimeFetch 与 signal 传递）和供应商响应正文解析仍由各 provider 适配器提供，不持有全局配置或页面状态。
 */

import {normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {createHttpStatusError, createImageInputHttpError, readJsonResponse} from '@/src/platform/http/errors';
import {abortErrorFromSignal, cancelUnreadResponseBody, createRuntimeAbortContext} from '@/src/platform/http/runtime';
import {
    getTranslationImageInput,
    observeTranslationHttpResponse,
    reportTranslationModelUsage,
    reportTranslationModelUsageFailure,
} from '@/src/services/translation/requestSnapshot';
import {
    TRANSLATION_COMPACT_BATCH,
    TRANSLATION_STREAM_OBSERVER,
    type TranslationModelUsageObservation,
    type TranslationProviderConfigSnapshot,
    type TranslationProviderRequest,
} from '@/src/services/translation/types';

export interface AiSseResult {
    readonly text: string;
    readonly usage: TranslationModelUsageObservation;
}

export interface AiJsonRequestOptions<TResult = any> {
    readonly message: TranslationProviderRequest<string>;
    readonly current: TranslationProviderConfigSnapshot;
    readonly configuredModel: string;
    readonly httpErrorLabel: string;
    readonly invalidJsonMessage: string;
    readonly fetch: (signal: AbortSignal) => Promise<Response>;
    readonly resolveUsage: (result: TResult, actualModel: string) => TranslationModelUsageObservation;
    readonly resolveActualModel?: (result: TResult, configuredModel: string) => string;
    readonly parseResult: (result: TResult, status: number) => string;
    readonly parseSse?: (
        response: Response,
        signal: AbortSignal,
        onTextDelta: (delta: string) => void,
    ) => Promise<AiSseResult>;
}

const SSE_DECODER = new TextDecoder();

/** 仅在纯文本紧凑批次且调用方显式挂接观察器时启用供应商 SSE 流式传输。 */
export function resolveTranslationStreamObserver(
    message: TranslationProviderRequest<string>,
    current: TranslationProviderConfigSnapshot,
): ((delta: string) => void) | undefined {
    return current[TRANSLATION_COMPACT_BATCH] === true && !getTranslationImageInput(message)
        ? message[TRANSLATION_STREAM_OBSERVER]
        : undefined;
}

/** O(L) 分块行缓冲解析 SSE 数据事件，避免重复拼接与切片不断增长的字符串。 */
export async function readSseEvents(
    response: Response,
    signal: AbortSignal,
    onEvent: (payload: string, eventName: string) => void,
): Promise<void> {
    if (!response.body) throw new Error('流式翻译响应缺少数据体。');
    const reader = response.body.getReader();
    const pendingParts: string[] = [];
    let eventName = '';
    const consumeLine = (rawLine: string) => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line) {
            eventName = '';
            return;
        }
        if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
            return;
        }
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        onEvent(payload, eventName);
    };
    const pushDecoded = (text: string) => {
        let cursor = 0;
        let newlineIdx = text.indexOf('\n', cursor);
        while (newlineIdx !== -1) {
            const segment = text.slice(cursor, newlineIdx);
            if (pendingParts.length > 0) {
                pendingParts.push(segment);
                const complete = pendingParts.join('');
                pendingParts.length = 0;
                consumeLine(complete);
            } else {
                consumeLine(segment);
            }
            cursor = newlineIdx + 1;
            newlineIdx = text.indexOf('\n', cursor);
        }
        if (cursor < text.length) pendingParts.push(text.slice(cursor));
    };
    try {
        for (;;) {
            if (signal.aborted) throw abortErrorFromSignal(signal);
            const {done, value} = await reader.read();
            if (done) break;
            pushDecoded(SSE_DECODER.decode(value, {stream: true}));
        }
        const tail = SSE_DECODER.decode();
        if (tail) pushDecoded(tail);
        if (pendingParts.length > 0) consumeLine(pendingParts.join(''));
        if (signal.aborted) throw abortErrorFromSignal(signal);
    } finally {
        try { await reader.cancel(); } catch { /* 保留原始流错误。 */ }
        finally { reader.releaseLock(); }
    }
}

/** 解析 OpenAI 兼容 Chat Completions SSE 响应（供 DeepSeek Chat、通义千问、智谱复用）。 */
export async function parseOpenAiChatSse(
    response: Response,
    signal: AbortSignal,
    onTextDelta: (delta: string) => void,
    configuredModel: string,
    resolveUsage: (usage: unknown, actualModel: string) => TranslationModelUsageObservation,
    emptyErrorMessage: string,
): Promise<AiSseResult> {
    const contentParts: string[] = [];
    let actualModel = configuredModel;
    let usageRaw: unknown;
    let finishReason: unknown;
    let sawEvent = false;
    await readSseEvents(response, signal, (payload) => {
        let parsed: {
            model?: unknown;
            usage?: unknown;
            choices?: Array<{delta?: {content?: unknown}; finish_reason?: unknown}>;
        };
        try { parsed = JSON.parse(payload); } catch { return; }
        sawEvent = true;
        if (typeof parsed.model === 'string' && parsed.model.trim()) actualModel = parsed.model;
        if (parsed.usage != null) usageRaw = parsed.usage;
        const choice = parsed.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason != null) finishReason = choice.finish_reason;
        if (typeof choice.delta?.content === 'string' && choice.delta.content) {
            contentParts.push(choice.delta.content);
            onTextDelta(choice.delta.content);
        }
    });
    if (finishReason === 'length') throw createCompactBatchTruncatedError(response.status, 'length');
    const text = contentParts.join('');
    if (!sawEvent || !text.trim()) throw new Error(emptyErrorMessage);
    return {text, usage: resolveUsage(usageRaw, actualModel)};
}

/** 统一组装各原生/OpenAI 兼容 AI 提示词模板共用的请求上下文参数。 */
export function buildAiTemplateInput(
    message: Pick<
        TranslationProviderRequest<string>,
        'pageContext' | 'subtitleContext' | 'summaryPrompt' | 'summarySystemPrompt' | 'targetLanguage' | 'modelOverride' | 'thinkingOverride'
    >,
    origin: string,
    serviceOverride: string,
    current: TranslationProviderConfigSnapshot,
) {
    return {
        origin,
        context: message.pageContext,
        subtitleContext: message.subtitleContext,
        prompt: message.summaryPrompt,
        systemPrompt: message.summarySystemPrompt,
        serviceOverride,
        targetLanguage: message.targetLanguage,
        modelOverride: message.modelOverride,
        current,
        thinkingOverride: message.thinkingOverride,
        imageInput: getTranslationImageInput(message),
    };
}

/** 构造紧凑批量翻译被模型 max_tokens/length 截断时的统一不可重试错误。 */
export function createCompactBatchTruncatedError(statusCode: number, finishReason = 'length'): Error {
    return Object.assign(new Error('批量翻译返回格式异常'), {
        kind: 'response',
        retryable: false,
        code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID',
        statusCode,
        outputLengthExceeded: true,
        finishReason,
    });
}

/** broker 数值是扣除排队/摘要后的预算；直接 provider 调用才使用冻结配置默认值。 */
export function resolveAiRequestTimeoutMs(
    requestTimeoutMs: number | undefined,
    configuredTimeoutMs: number | undefined,
): number {
    return typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs)
        ? Math.max(1, Math.floor(requestTimeoutMs))
        : normalizeAiRequestTimeoutMs(configuredTimeoutMs);
}

function resolveDefaultActualModel(result: unknown, configuredModel: string): string {
    const model = (result as {model?: unknown} | null | undefined)?.model;
    return typeof model === 'string' && model.trim() ? model : configuredModel;
}

/**
 * 执行一次原生 JSON AI 翻译请求，统一管理超时、取消、HTTP/多模态错误、JSON 解析及按实际计费模型上报 token 用量。
 * 当 HTTP 200 返回截断、拒绝或空文本时，同样如实上报已解析的 actualModel、statusCode 与 usage，避免遗漏已计费调用。
 */
export async function executeAiJsonRequest<TResult = any>(
    options: AiJsonRequestOptions<TResult>,
): Promise<string> {
    const {message, current, configuredModel, httpErrorLabel, invalidJsonMessage} = options;
    const timeoutMs = resolveAiRequestTimeoutMs(message.requestTimeoutMs, current.aiRequestTimeoutMs);
    const abortContext = createRuntimeAbortContext(timeoutMs, message.abortSignal);
    const startedAt = Date.now();
    let attemptReported = false;
    try {
        const resp = await options.fetch(abortContext.signal);
        observeTranslationHttpResponse(message, resp);
        if (!resp.ok) {
            reportTranslationModelUsageFailure(message, undefined, startedAt, configuredModel, resp.status);
            attemptReported = true;
            const error = getTranslationImageInput(message)
                ? await createImageInputHttpError(resp, httpErrorLabel)
                : createHttpStatusError(resp, httpErrorLabel);
            cancelUnreadResponseBody(resp);
            throw error;
        }

        const streamObserver = resolveTranslationStreamObserver(message, current);
        if (streamObserver && options.parseSse
            && resp.headers?.get('content-type')?.toLowerCase().includes('text/event-stream')) {
            const streamed = await options.parseSse(resp, abortContext.signal, streamObserver);
            if (abortContext.signal.aborted) throw abortErrorFromSignal(abortContext.signal);
            attemptReported = true;
            reportTranslationModelUsage(message, {
                ...streamed.usage,
                startedAt,
                durationMs: Math.max(0, Date.now() - startedAt),
                outcome: 'success',
                statusCode: resp.status,
            });
            return streamed.text;
        }

        const result = await readJsonResponse<TResult>(resp, invalidJsonMessage, abortContext.signal);
        if (abortContext.signal.aborted) throw abortErrorFromSignal(abortContext.signal);

        const actualModel = options.resolveActualModel
            ? options.resolveActualModel(result, configuredModel)
            : resolveDefaultActualModel(result, configuredModel);
        const usage = options.resolveUsage(result, actualModel);

        let translatedText: string;
        try {
            translatedText = options.parseResult(result, resp.status);
        } catch (error) {
            attemptReported = true;
            reportTranslationModelUsage(message, {
                ...usage,
                startedAt,
                durationMs: Math.max(0, Date.now() - startedAt),
                outcome: 'error',
                statusCode: resp.status,
            });
            throw error;
        }

        attemptReported = true;
        reportTranslationModelUsage(message, {
            ...usage,
            startedAt,
            durationMs: Math.max(0, Date.now() - startedAt),
            outcome: 'success',
            statusCode: resp.status,
        });
        return translatedText;
    } catch (error) {
        const failure = abortContext.didTimeout()
            ? Object.assign(new Error('当前翻译服务请求超时，请稍后重试。'), {
                name: 'TimeoutError',
                kind: 'timeout',
                retryable: true,
            })
            : error;
        if (!attemptReported) {
            reportTranslationModelUsageFailure(message, failure, startedAt, configuredModel);
        }
        throw failure;
    } finally {
        abortContext.cleanup();
    }
}
