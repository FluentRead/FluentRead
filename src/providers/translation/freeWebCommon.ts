/**
 * @file src/providers/translation/freeWebCommon.ts
 *
 * 文件职责：为免密钥匿名网页翻译适配器提供共享的取消检查、匿名 JSON/文本请求、HTTP 状态分类、中英脚本守卫与文本槽重组逻辑。
 * 主要内容：暴露 assertFreeWebNotAborted、classifyFreeHttpFailure、fetchFreeJson、fetchFreeText、hasNonLatinHanScript 与 translateFreeGlossarySlots，统一省略个人 Cookie 并在失败或迟到取消时立即取消未读响应体。
 * 模块边界：本文件位于 provider 适配层，仅提供无状态匿名网页翻译基础能力；不持有全局配置、用户凭据或持久化存储，免费链超时、并发与冷却由上层编排负责。
 */

import {segmentScriptWords} from '@/src/core/language/scripts';
import {createLanguageDetectionCopy} from '@/src/core/language/technicalTokens';
import {rebuildTranslationSlots} from '@/src/core/translation/slotProtocol';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';
import {abortErrorFromSignal, cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import type {getTranslationGlossarySourceSlots} from '@/src/services/translation/requestSnapshot';
import type {FreeFallbackLease} from '@/src/services/translation/freeFallback';

export type FreeWebFailureKind = 'rate-limit' | 'quota' | 'blocked' | 'unavailable' | 'request';

/** 若调用方取消信号已触发，立即抛出原始取消异常。 */
export function assertFreeWebNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
}

/** 将 HTTP 或业务状态码归类为免费翻译池统一的失败类别。 */
export function classifyFreeHttpFailure(statusCode: number): FreeWebFailureKind {
    if (statusCode === 429) return 'rate-limit';
    if (statusCode === 402 || statusCode === 456) return 'quota';
    if (statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 410) return 'blocked';
    if (statusCode >= 500 || statusCode === 408) return 'unavailable';
    return 'request';
}

/** 发送省略个人 Cookie 的匿名 JSON 请求，并在 HTTP 错误或迟到取消时立即释放未读正文。 */
export async function fetchFreeJson<T>(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    httpErrorMessage: string,
    invalidJsonMessage: string,
    lease?: FreeFallbackLease,
): Promise<T> {
    assertFreeWebNotAborted(signal);
    const pendingFetch = runtimeFetch(url, {...init, credentials: 'omit', signal});
    lease?.holdUntil(pendingFetch);
    const response = await pendingFetch;
    try {
        assertFreeWebNotAborted(signal);
        if (!response.ok) throw createHttpStatusError(response, httpErrorMessage);
        const result = await readJsonResponse<T>(response, invalidJsonMessage, signal);
        assertFreeWebNotAborted(signal);
        return result;
    } finally {
        cancelUnreadResponseBody(response);
    }
}

/** 发送省略个人 Cookie 的匿名 GET 请求并读取响应文本与响应头，在错误或迟到取消时释放未读正文。 */
export async function fetchFreeText(
    url: string,
    signal: AbortSignal | undefined,
    httpErrorMessage: string,
): Promise<{text: string; headers: Headers}> {
    assertFreeWebNotAborted(signal);
    const response = await runtimeFetch(url, {method: 'GET', credentials: 'omit', signal});
    try {
        assertFreeWebNotAborted(signal);
        if (!response.ok) throw createHttpStatusError(response, httpErrorMessage);
        const text = await response.text();
        assertFreeWebNotAborted(signal);
        return {text, headers: response.headers};
    } finally {
        cancelUnreadResponseBody(response);
    }
}

/** 中英专用匿名网页接口仅支持拉丁与汉字文本；夹带假名、谚文等其他文字体系时返回 true 以便换线。 */
export function hasNonLatinHanScript(text: string): boolean {
    const words = segmentScriptWords(createLanguageDetectionCopy(text).text);
    return words.some(word =>
        word.script !== 'Latin'
        && word.script !== 'Han'
        && !(word.script === 'Greek' && word.letters === 1),
    );
}

/** 若输入包含文本槽协议则逐槽翻译并校验重组，否则直接翻译纯文本。 */
export async function translateFreeGlossarySlots(
    text: string,
    slots: ReturnType<typeof getTranslationGlossarySourceSlots>,
    translatePlain: (plain: string) => Promise<string>,
    createInvalidSlotsError: () => Error,
): Promise<string> {
    if (!slots) return translatePlain(text);
    const translated: string[] = [];
    for (const slot of slots.texts) translated.push(await translatePlain(slot));
    const result = rebuildTranslationSlots(slots.packet, translated);
    if (result === null) throw createInvalidSlotsError();
    return result;
}
