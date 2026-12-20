/**
 * @file src/platform/http/errors.ts
 *
 * 文件职责：封装 provider HTTP 与 JSON 响应的安全错误构造，统一状态文案、有界错误读取、取消语义保留和外部错误码长度限制。
 * 主要内容：提供 createHttpStatusError、createImageInputHttpError、readBoundedJsonError、getSafeProviderErrorCode、createProviderCodeError 与 readJsonResponse，在协议适配器中复用并避免直接信任任意响应字段；图片与上游错误读取均限制体积与耗时，绝不回显第三方正文。 可核对的公开符号包括 createHttpStatusError、createImageInputHttpError、readBoundedJsonError、getSafeProviderErrorCode、createProviderCodeError、readJsonResponse。
 * 模块边界：本文件属于 platform 基础设施边界，只封装浏览器、网络、存储上下文或 Shadow DOM 机制；不决定翻译业务策略，不直接实现 feature，业务层通过类型化端口消费这里的能力。
 */

type HttpStatus = Pick<Response, 'status' | 'statusText'> & {headers?: Pick<Headers, 'get'>};
type JsonResponse = Pick<Response, 'json'>;
import {isExplicitImageInputRejection} from '@/src/core/config/visionProbe';
import {abortErrorFromSignal, cancelResponseReader, cancelUnreadResponseBody} from './runtime';

const MAX_PROVIDER_CODE_LENGTH = 16;
const MAX_ERROR_BODY_BYTES = 32_768;
const ERROR_BODY_READ_TIMEOUT_MS = 1000;
const MAX_RETRY_AFTER_MS = 7 * 86_400_000;

export interface ReadBoundedJsonErrorOptions {
    maxBytes?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
}

/** 兼容相对毫秒、相对秒数及 HTTP 日期，拒绝会被 Date.parse 当作日期的畸形数字。 */
export function readRetryAfterMs(headers: Pick<Headers, 'get'>, now = Date.now()): number | undefined {
    const milliseconds = headers.get('retry-after-ms')?.trim() ?? '';
    if (/^\d+(?:\.\d+)?$/u.test(milliseconds) && Number.isFinite(Number(milliseconds))) {
        return Math.min(Number(milliseconds), MAX_RETRY_AFTER_MS);
    }
    const value = headers.get('retry-after')?.trim() ?? '';
    const duration = /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) * 1000
        : /[A-Za-z]{3}/u.test(value) ? Math.max(0, Date.parse(value) - now) : NaN;
    return Number.isFinite(duration) ? Math.min(duration, MAX_RETRY_AFTER_MS) : undefined;
}

/**
 * 构造不回显第三方响应正文的 HTTP 错误。
 * 正文可能包含原文、译文、provider 诊断或代理回显的凭据，因此只暴露协议状态码。
 */
export function createHttpStatusError(response: HttpStatus, label = '请求失败'): Error {
    const retryAfterMs = response.headers && readRetryAfterMs(response.headers);
    return Object.assign(new Error(`${label}: ${response.status}`), {
        statusCode: response.status,
        ...(retryAfterMs ? {retryAfterMs} : {}),
    });
}

/** 有界读取 ReadableStream 文本，超限、超时或取消时立即终止 reader 并返回 undefined。 */
export async function readBoundedStreamText(
    body: ReadableStream<Uint8Array>,
    maxBytes: number,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<string | undefined> {
    const reader = body.getReader();
    let cancelTimer: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    try {
        const collect = async (): Promise<string | undefined> => {
            const decoder = new TextDecoder();
            let bytes = 0;
            let text = '';
            while (true) {
                const part = await reader.read();
                if (part.done) return text + decoder.decode();
                bytes += part.value.byteLength;
                if (bytes > maxBytes) return undefined;
                text += decoder.decode(part.value, {stream: true});
            }
        };
        const racers: Array<Promise<string | undefined>> = [
            collect(),
            new Promise<undefined>(resolve => {
                const timer = setTimeout(() => resolve(undefined), timeoutMs);
                cancelTimer = () => clearTimeout(timer);
            }),
        ];
        if (signal) {
            racers.push(new Promise<undefined>(resolve => {
                onAbort = () => resolve(undefined);
                signal.addEventListener('abort', onAbort, {once: true});
            }));
        }
        return await Promise.race(racers);
    } finally {
        cancelTimer?.();
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        cancelResponseReader(reader);
    }
}

/** 有界读取失败响应 JSON（默认 <= 32 KiB 且 <= 1000 ms），结束后始终取消未读响应体。 */
export async function readBoundedJsonError<T = unknown>(
    response: Response,
    options: ReadBoundedJsonErrorOptions = {},
): Promise<T | undefined> {
    const signal = options.signal;
    if (signal?.aborted) {
        cancelUnreadResponseBody(response);
        throw abortErrorFromSignal(signal);
    }
    try {
        const body = response.body;
        if (!body) return undefined;
        const text = await readBoundedStreamText(
            body,
            options.maxBytes ?? MAX_ERROR_BODY_BYTES,
            options.timeoutMs ?? ERROR_BODY_READ_TIMEOUT_MS,
            signal,
        );
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        if (text === undefined) return undefined;
        return JSON.parse(text) as T;
    } catch {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        return undefined;
    } finally {
        cancelUnreadResponseBody(response);
    }
}

/** 图片错误只提取可验证的能力标记，第三方正文不进入错误、日志或能力缓存。 */
export async function createImageInputHttpError(response: Response, label = '请求失败'): Promise<Error> {
    const error = createHttpStatusError(response, label);
    if (response.status !== 400 && response.status !== 422) return error;
    try {
        // 原始响应仍可能由 SDK 读取；只检查克隆分支，限制未知错误正文的体积和等待时间。
        const body = response.clone().body;
        if (!body) return error;
        const text = await readBoundedStreamText(body, MAX_ERROR_BODY_BYTES, ERROR_BODY_READ_TIMEOUT_MS);
        if (text === undefined) return error;
        const parsed = JSON.parse(text);
        const detail = parsed?.error?.message ?? parsed?.message;
        if (typeof detail === 'string' && detail.length <= 2048 && isExplicitImageInputRejection(response.status, detail)) {
            Object.assign(error, {imageInputUnsupported: true});
        }
    } catch { /* 非 JSON、过大或无法读取时只保留状态，不能认定模型没有视觉能力。 */ }
    return error;
}

/** 只有短小且确实形似数字错误码的 provider 字段可以回显。 */
export function getSafeProviderErrorCode(value: unknown): string | undefined {
    if (typeof value !== 'string' && typeof value !== 'number') return undefined;

    const code = String(value).trim();
    if (
        code.length === 0
        || code.length > MAX_PROVIDER_CODE_LENGTH
        || !/^\d+$/.test(code)
    ) {
        return undefined;
    }
    return code;
}

export function createProviderCodeError(label: string, value: unknown): Error {
    const code = getSafeProviderErrorCode(value);
    return new Error(code ? `${label}（错误码 ${code}）` : label);
}

/**
 * 解析第三方 JSON，但不传播 parser 自带的输入预览。
 * V8 的 SyntaxError 可能包含损坏 JSON 的片段，其中可能有原文或代理诊断。
 * 仅明确传入的 signal 已取消时保留调用方原因；不提前结束或释放不合作的读取。
 */
export async function readJsonResponse<T = unknown>(
    response: JsonResponse,
    label = '返回的不是有效 JSON',
    signal?: AbortSignal,
): Promise<T> {
    try {
        return await response.json() as T;
    } catch {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        throw new Error(label);
    }
}
