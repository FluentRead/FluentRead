/**
 * @file src/providers/translation/aiSse.ts
 * 文件职责：为原生 AI 翻译适配器提供 O(L) 分块行缓冲的 SSE 事件与 JSON 载荷解析辅助函数。
 * 主要内容：暴露 readSseEvents、readSseJsonEvents 与 parseOpenAiChatSse，集中管理流读取、CRLF/跨块行拼接、UTF-8 尾字节刷新、取消检查与 reader 安全释放。
 * 模块边界：仅处理单次流式 HTTP 响应体解析，不读取全局配置、不发起网络请求、不持有页面状态；非流式响应仍由 aiHttp 复用 readJsonResponse。
 */

import {abortErrorFromSignal, cancelResponseReader} from '@/src/platform/http/runtime';
import type {TranslationModelUsageObservation} from '@/src/services/translation/types';

export interface AiSseResult {
    readonly text: string;
    readonly usage: TranslationModelUsageObservation;
}

/** O(L) 分块行缓冲解析 SSE 数据事件，避免重复拼接与切片不断增长的字符串。 */
export async function readSseEvents(
    response: Response,
    signal: AbortSignal,
    onEvent: (payload: string, eventName: string) => void,
): Promise<void> {
    if (!response.body) throw new Error('流式翻译响应缺少数据体。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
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
    let rejectPendingRead: ((reason?: unknown) => void) | null = null;
    const onAbort = () => {
        void reader.cancel().catch(() => undefined);
        const pendingReject = rejectPendingRead;
        rejectPendingRead = null;
        pendingReject?.(abortErrorFromSignal(signal));
    };
    const readNext = () => new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        rejectPendingRead = reject;
        reader.read().then(
            (result) => {
                rejectPendingRead = null;
                resolve(result);
            },
            (error) => {
                rejectPendingRead = null;
                reject(error);
            },
        );
    });
    signal.addEventListener('abort', onAbort, {once: true});
    try {
        for (;;) {
            if (signal.aborted) throw abortErrorFromSignal(signal);
            const {done, value} = await readNext();
            if (signal.aborted) throw abortErrorFromSignal(signal);
            if (done) break;
            pushDecoded(decoder.decode(value, {stream: true}));
        }
        const tail = decoder.decode();
        if (tail) pushDecoded(tail);
        if (pendingParts.length > 0) consumeLine(pendingParts.join(''));
        if (signal.aborted) throw abortErrorFromSignal(signal);
    } finally {
        rejectPendingRead = null;
        signal.removeEventListener('abort', onAbort);
        cancelResponseReader(reader);
    }
}

const SSE_USAGE_ERROR_MAP = new WeakMap<Error, TranslationModelUsageObservation>();

/** 读取挂接在 SSE 异常上的已解析用量元数据（如有）。 */
export function getSseErrorUsage(error: unknown): TranslationModelUsageObservation | undefined {
    return error instanceof Error ? SSE_USAGE_ERROR_MAP.get(error) : undefined;
}

/** 将已解析的用量元数据挂接在 SSE 异常上，供上层上报 outcome: 'error' 与 statusCode。 */
export function attachSseErrorUsage<T extends Error>(
    error: T,
    usage: TranslationModelUsageObservation | undefined,
): T {
    if (usage) SSE_USAGE_ERROR_MAP.set(error, usage);
    return error;
}

/** 识别 SSE 中途错误事件（event: error、type: error 或携带 error 字段），不回显第三方正文。 */
export function isSseErrorEvent(parsed: unknown, eventName: string): boolean {
    if (eventName.toLowerCase() === 'error') return true;
    if (!parsed || typeof parsed !== 'object') return false;
    const record = parsed as {type?: unknown; error?: unknown};
    return record.type === 'error' || record.error != null;
}

/** 读取并安全解析 SSE JSON 数据事件，静默跳过格式损坏的单个分片（error 事件仍转发）。 */
export async function readSseJsonEvents(
    response: Response,
    signal: AbortSignal,
    onEvent: (parsed: any, eventName: string) => void,
): Promise<void> {
    await readSseEvents(response, signal, (payload, eventName) => {
        let parsed: any;
        try { parsed = JSON.parse(payload); } catch {
            if (eventName.toLowerCase() === 'error') onEvent(undefined, eventName);
            return;
        }
        onEvent(parsed, eventName);
    });
}

/** 解析 OpenAI 兼容 Chat Completions SSE 响应（供 DeepSeek Chat、通义千问、智谱复用）。 */
export async function parseOpenAiChatSse(
    response: Response,
    signal: AbortSignal,
    onTextDelta: (delta: string) => void,
    configuredModel: string,
    resolveUsage: (usage: unknown, actualModel: string) => TranslationModelUsageObservation,
    emptyErrorMessage: string,
    createTruncatedError: (statusCode: number, finishReason?: string) => Error,
    compactBatch = true,
): Promise<AiSseResult> {
    const contentParts: string[] = [];
    let actualModel = configuredModel;
    let usageRaw: unknown;
    let finishReason: unknown;
    let sawEvent = false;
    try {
        await readSseJsonEvents(response, signal, (parsed, eventName) => {
            sawEvent = true;
            if (typeof parsed?.model === 'string' && parsed.model.trim()) actualModel = parsed.model;
            if (parsed?.usage != null) usageRaw = parsed.usage;
            if (isSseErrorEvent(parsed, eventName)) {
                throw Object.assign(new Error('流式翻译响应返回错误'), {
                    kind: 'response',
                    retryable: false,
                    statusCode: response.status,
                });
            }
            const choice = parsed?.choices?.[0];
            if (!choice) return;
            if (choice.finish_reason != null) finishReason = choice.finish_reason;
            if (typeof choice.delta?.content === 'string' && choice.delta.content) {
                contentParts.push(choice.delta.content);
                onTextDelta(choice.delta.content);
            }
        });
        if (compactBatch && finishReason === 'length') throw createTruncatedError(response.status, 'length');
        const text = contentParts.join('');
        if (!sawEvent || !text.trim()) throw new Error(emptyErrorMessage);
        return {text, usage: resolveUsage(usageRaw, actualModel)};
    } catch (error) {
        if (error instanceof Error && (usageRaw != null || actualModel !== configuredModel)) {
            attachSseErrorUsage(error, resolveUsage(usageRaw, actualModel));
        }
        throw error;
    }
}
