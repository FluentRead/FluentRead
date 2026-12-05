/**
 * @file src/providers/translation/free-official-web.ts
 * 文件职责：直连阿里翻译与 Lara 的官方匿名网页服务。
 * 主要内容：按码点预算且不切术语标记，按供应商协议处理短期缓存的阿里 CSRF 令牌（5 分钟 TTL，401/403 或 CSRF 业务失效时清缓存并重试一次）、语言映射与安全错误，保留文本槽、换行和空白；所有请求省略 Cookie，失败或迟到取消时直接取消未读正文，避免等待错误页 EOF。
 * 模块边界：只访问固定供应商官方端点，不读取用户凭据、代理或存储；超时、并发、竞争和冷却由免费翻译编排层负责。
 */
import {translateFreeTextChunks} from './freeTextChunks';
import {rebuildTranslationSlots} from '@/src/core/translation/slotProtocol';
import {getTranslationGlossarySourceSlots} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequest} from '@/src/services/translation/types';
import {abortErrorFromSignal, cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';

export type OfficialFreeWebProvider = 'alibabaFree' | 'laraFree';
const ALIBABA_BASE = 'https://translate.alibaba.com/api/translate';
const LARA_URL = 'https://webapi.laratranslate.com/translate/segmented';
const MAX_CHUNK_CODEPOINTS = 1000;
const ALIBABA_CSRF_TTL_MS = 5 * 60_000;
interface WebResponse {
    token?: unknown;
    headerName?: unknown;
    success?: unknown;
    httpStatusCode?: unknown;
    code?: unknown;
    message?: unknown;
    status?: unknown;
    data?: {translateText?: unknown};
    content?: {translations?: unknown};
}
interface AlibabaCsrfEntry {
    readonly token: string;
    readonly headerName: string;
    readonly expiresAt: number;
}
let cachedAlibabaCsrf: AlibabaCsrfEntry | null = null;

/** 供测试清理进程内短期 CSRF 缓存，不对外暴露令牌内容。 */
export function resetAlibabaCsrfCache(): void {
    cachedAlibabaCsrf = null;
}

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
}

function failure(statusCode = 502): Error {
    const freeFailure = statusCode === 429 ? 'rate-limit'
        : statusCode === 402 || statusCode === 456 ? 'quota'
            : statusCode === 401 || statusCode === 403 ? 'blocked'
                : statusCode >= 400 && statusCode < 500 ? 'request' : 'unavailable';
    return Object.assign(new Error(`官方网页翻译请求失败: ${statusCode}`), {statusCode, freeFailure});
}

function language(value: string, target: boolean): string {
    const code = value.trim().replaceAll('_', '-').toLowerCase();
    if (code === 'auto' && !target) return code;
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u.test(code) || code === 'auto') throw failure(400);
    if (['zh-hans', 'zh-chs', 'zh-cn'].includes(code)) return 'zh-cn';
    if (['zh-hant', 'zh-cht', 'zh-tw', 'zh-hk', 'zh-mo'].includes(code)) return 'zh-tw';
    return code;
}

function providerLanguage(provider: OfficialFreeWebProvider, code: string): string {
    if (provider === 'alibabaFree') return code === 'zh-cn' ? 'zh' : code;
    if (code === 'auto') return '';
    if (code === 'zh' || code === 'zh-cn') return 'zh-CN';
    if (code === 'zh-tw') return 'zh-TW';
    return code;
}

async function json(url: string, init: RequestInit, signal?: AbortSignal): Promise<WebResponse | null> {
    checkAbort(signal);
    const response = await runtimeFetch(url, {...init, credentials: 'omit', signal});
    try {
        checkAbort(signal);
        if (!response.ok) throw createHttpStatusError(response, '官方网页翻译请求失败');
        const result = await readJsonResponse<WebResponse | null>(response, '官方网页翻译返回的不是有效 JSON');
        checkAbort(signal);
        return result;
    } finally {cancelUnreadResponseBody(response);}
}

async function fetchAlibabaCsrf(signal?: AbortSignal): Promise<AlibabaCsrfEntry> {
    const csrf = await json(`${ALIBABA_BASE}/csrftoken`, {method: 'GET'}, signal);
    if (typeof csrf?.token !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/u.test(csrf.token)
        || csrf.headerName !== 'X-XSRF-TOKEN_PROPERTY_ITEM') throw failure();
    const entry: AlibabaCsrfEntry = {
        token: csrf.token,
        headerName: csrf.headerName,
        expiresAt: Date.now() + ALIBABA_CSRF_TTL_MS,
    };
    cachedAlibabaCsrf = entry;
    return entry;
}

function isCsrfRejection(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as {statusCode?: unknown; csrfInvalid?: unknown};
    return candidate.statusCode === 401 || candidate.statusCode === 403 || candidate.csrfInvalid === true;
}

async function postAlibabaChunk(
    text: string, source: string, target: string, csrf: AlibabaCsrfEntry, signal?: AbortSignal,
): Promise<string> {
    const body = new FormData();
    for (const [key, value] of Object.entries({query: text, srcLang: source, tgtLang: target, domain: 'general', _csrf: csrf.token})) body.append(key, value);
    const result = await json(`${ALIBABA_BASE}/text`, {method: 'POST', headers: {[csrf.headerName]: csrf.token}, body}, signal);
    if (result?.success !== true) {
        const error = failure(businessStatus(result?.httpStatusCode));
        const hint = `${typeof result?.code === 'string' ? result.code : ''} ${typeof result?.message === 'string' ? result.message : ''}`;
        if (/[cx]srf/iu.test(hint)) Object.assign(error, {csrfInvalid: true});
        throw error;
    }
    const translated = result.data?.translateText;
    if (typeof translated !== 'string' || !translated.trim()) throw failure();
    return translated.trim();
}

async function translateAlibabaChunk(text: string, source: string, target: string, signal?: AbortSignal): Promise<string> {
    const cached = cachedAlibabaCsrf && Date.now() < cachedAlibabaCsrf.expiresAt ? cachedAlibabaCsrf : null;
    const csrf = cached ?? await fetchAlibabaCsrf(signal);
    try {
        return await postAlibabaChunk(text, source, target, csrf, signal);
    } catch (error) {
        if (!signal?.aborted && isCsrfRejection(error)) {
            if (cachedAlibabaCsrf === csrf) cachedAlibabaCsrf = null;
            if (cached) {
                const refreshed = await fetchAlibabaCsrf(signal);
                try {
                    return await postAlibabaChunk(text, source, target, refreshed, signal);
                } catch (retryError) {
                    if (isCsrfRejection(retryError) && cachedAlibabaCsrf === refreshed) cachedAlibabaCsrf = null;
                    throw retryError;
                }
            }
        }
        throw error;
    }
}

async function translateChunk(provider: OfficialFreeWebProvider, text: string, source: string, target: string, signal?: AbortSignal): Promise<string> {
    if (provider === 'alibabaFree') return translateAlibabaChunk(text, source, target, signal);
    const result = await json(LARA_URL, {method: 'POST', headers: {'Content-Type': 'application/json', 'X-Lara-Client': 'Webapp'},
        body: JSON.stringify({q: text, source, target, source_hint: '', style: 'faithful', content_type: 'text/plain', adapt_to: [], glossaries: [], instructions: []})}, signal);
    if (result?.status !== 200) throw failure(businessStatus(result?.status));
    const translations = result.content?.translations;
    if (!Array.isArray(translations) || !translations.length || translations.some(item => typeof item?.translation !== 'string' || !item.translation.trim())) throw failure();
    return translations.map(item => item.translation).join('').trim();
}

function businessStatus(value: unknown): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599 ? value : 502;
}

async function translatePlain(
    provider: OfficialFreeWebProvider,
    text: string,
    source: string,
    target: string,
    signal?: AbortSignal,
    options?: {splitLines?: boolean},
): Promise<string> {
    const chunkOptions = options?.splitLines === false ? {splitLines: false} : undefined;
    return translateFreeTextChunks(text, MAX_CHUNK_CODEPOINTS, chunk => translateChunk(provider, chunk, source, target, signal), signal, true, chunkOptions);
}

export async function translateOfficialFreeWebText(
    provider: OfficialFreeWebProvider,
    text: string,
    source: string,
    target: string,
    signal?: AbortSignal,
    options?: {splitLines?: boolean},
): Promise<string> {
    checkAbort(signal);
    if (typeof text !== 'string') throw failure(400);
    if (!text.trim()) return text;
    const from = providerLanguage(provider, language(source, false));
    const to = providerLanguage(provider, language(target, true));
    if (from && from === to) return text;
    const slots = getTranslationGlossarySourceSlots(text);
    if (!slots) return translatePlain(provider, text, from, to, signal, options);
    const translated: string[] = [];
    for (const slot of slots.texts) translated.push(await translatePlain(provider, slot, from, to, signal, options));
    const result = rebuildTranslationSlots(slots.packet, translated);
    if (result === null) throw failure();
    return result;
}

/** 沿用免费池已冻结的语言和取消上下文，不读取独立服务配置。 */
export function translateOfficialFreeWebProvider(
    provider: OfficialFreeWebProvider,
    request: TranslationProviderRequest<string>,
    options?: {splitLines?: boolean},
): Promise<string> {
    return translateOfficialFreeWebText(provider, request.origin, request.sourceLanguage!, request.targetLanguage!, request.abortSignal, options);
}
