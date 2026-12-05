/**
 * @file src/providers/translation/free-public-web.ts
 * 文件职责：直连 360 翻译、iTranslate、Translate.com、PONS 与 Wikimedia MinT 五个免密钥官方网页与开放神经翻译服务。
 * 主要内容：按码点预算且不切术语标记，固定匿名端点与语言映射，处理 360 中英方向守卫、Translate.com 自动检测、Wikimedia MinT 本地语种识别与繁体目标显式拒绝，保留全文文本槽、换行和边缘空白；所有请求省略 Cookie，不读取用户凭据或代理，失败或迟到取消时直接取消未读正文，避免等待错误页 EOF。
 * 模块边界：只访问固定供应商官方或维基媒体开放端点，不读取用户密钥、代理或配置存储；超时、并发、竞争和冷却由免费翻译编排层负责。
 */
import {detectChineseScript} from '@/src/core/language/detect';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {segmentScriptWords} from '@/src/core/language/scripts';
import {createLanguageDetectionCopy} from '@/src/core/language/technicalTokens';
import {rebuildTranslationSlots} from '@/src/core/translation/slotProtocol';
import {getTranslationGlossarySourceSlots} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequest} from '@/src/services/translation/types';
import {abortErrorFromSignal, cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';
import {translateFreeTextChunks} from './freeTextChunks';

export type PublicFreeWebProvider =
    | 'so360Free'
    | 'itranslateFree'
    | 'translateComFree'
    | 'ponsFree'
    | 'wikimediaMintFree';

const SO360_URL = 'https://fanyi.so.com/index/search';
const ITRANSLATE_URL = 'https://web-api.itranslateapp.com/v3/texts/translate';
const TRANSLATE_COM_DETECT_URL = 'https://www.translate.com/translator/ajax_lang_auto_detect';
const TRANSLATE_COM_URL = 'https://www.translate.com/translator/ajax_translate';
const PONS_URL = 'https://api.pons.com/text-translation-web/v4/translate?locale=en';
const WIKIMEDIA_MINT_URL = 'https://translate.wmcloud.org/api/translate';
const MAX_CHUNK_CODEPOINTS = 1000;

interface PublicWebResponse {
    error?: unknown;
    data?: {fanyi?: unknown};
    target?: {text?: unknown};
    result?: unknown;
    message?: unknown;
    language?: unknown;
    translated_text?: unknown;
    text?: unknown;
    translation?: unknown;
}

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
}

function failure(statusCode: 400 | 403 | 502 = 502): Error {
    const freeFailure = statusCode === 403 ? 'blocked' : statusCode === 400 ? 'request' : 'unavailable';
    return Object.assign(new Error(`官方免费翻译请求失败: ${statusCode}`), {statusCode, freeFailure});
}

function normalizeLanguage(value: string, target: boolean): string {
    const code = value.trim().replaceAll('_', '-').toLowerCase();
    if (code === 'auto' && !target) return code;
    if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u.test(code) || code === 'auto') throw failure(400);
    if (['zh-hans', 'zh-chs', 'zh-cn', 'zh'].includes(code)) return 'zh-cn';
    if (['zh-hant', 'zh-cht', 'zh-tw', 'zh-hk', 'zh-mo'].includes(code)) return 'zh-tw';
    return code;
}

/** 360 翻译匿名网页接口仅支持中英互译；夹带假名、谚文等其他文字体系时直接交回换线。 */
function hasUnsupportedSo360Script(text: string): boolean {
    const words = segmentScriptWords(createLanguageDetectionCopy(text).text);
    return words.some(word =>
        word.script !== 'Latin'
        && word.script !== 'Han'
        && !(word.script === 'Greek' && word.letters === 1),
    );
}

function resolveSo360Language(code: string, text: string): 'en' | 'zh' {
    if (code === 'auto') {
        const script = detectChineseScript(text);
        if (script === 'Hans') return 'zh';
        if (script === 'Hant') throw failure(400);
        const identification = identifyTextLanguage(text);
        if ((identification.status === 'identified'
            && identification.languages.some(lang => !['en', 'zh-Hans', 'zh-Hant'].includes(lang)))
            || hasUnsupportedSo360Script(text)) {
            throw failure(400);
        }
        return 'en';
    }
    if (code === 'en') return 'en';
    if (code === 'zh-cn') return 'zh';
    throw failure(400);
}

function resolveSo360Direction(source: string, target: string, slots: readonly string[]): {from: 'en' | 'zh'; to: 'en' | 'zh'} {
    if (source === 'auto') for (const slot of slots) resolveSo360Language(source, slot);
    const from = resolveSo360Language(source, slots.join('\n'));
    const to = resolveSo360Language(target, slots.join('\n'));
    if (from === to) throw failure(400);
    return {from, to};
}

/** Wikimedia MinT 不支持 auto 源语言；沿用本地可信语种识别，低置信度短文交由免费池尝试其他服务。 */
function detectWikimediaSource(text: string): string {
    const script = detectChineseScript(text);
    if (script === 'Hans' || script === 'Hant') return 'zh';
    const identification = identifyTextLanguage(text);
    if (identification.status !== 'identified') throw failure(400);
    return identification.languages[0]!.toLowerCase().split('-')[0]!;
}

function providerLanguage(provider: PublicFreeWebProvider, code: string, target: boolean, sampleText: string): string {
    if (provider === 'itranslateFree') {
        if (code === 'auto') return 'auto';
        if (code === 'zh-cn') return 'zh-CN';
        if (code === 'zh-tw') return 'zh-TW';
        return code;
    }
    if (provider === 'translateComFree') {
        if (code === 'auto') return 'auto';
        if (code === 'zh-cn') return 'zh';
        if (code === 'zh-tw') return 'zh-TW';
        return code.split('-')[0]!;
    }
    if (provider === 'ponsFree') {
        if (code === 'auto') return '';
        if (code === 'zh-cn') return 'zh-cn';
        if (code === 'zh-tw') return 'zh-tw';
        return code.split('-')[0]!;
    }
    // wikimediaMintFree
    if (target && code === 'zh-tw') throw failure(400);
    if (code === 'auto') return detectWikimediaSource(sampleText);
    if (code === 'zh-cn' || code === 'zh-tw') return 'zh';
    return code.split('-')[0]!;
}

async function fetchJson(url: string, init: RequestInit, signal?: AbortSignal): Promise<PublicWebResponse | null> {
    checkAbort(signal);
    const response = await runtimeFetch(url, {...init, credentials: 'omit', signal});
    try {
        checkAbort(signal);
        if (!response.ok) throw createHttpStatusError(response, '官方免费翻译请求失败');
        const result = await readJsonResponse<PublicWebResponse | null>(response, '官方免费翻译返回的不是有效 JSON');
        checkAbort(signal);
        return result;
    } finally {cancelUnreadResponseBody(response);}
}

async function detectTranslateComLanguage(text: string, signal?: AbortSignal): Promise<string> {
    const body = new URLSearchParams({text_to_translate: text}).toString();
    const result = await fetchJson(TRANSLATE_COM_DETECT_URL, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest'},
        body,
    }, signal);
    if (result?.result !== 'success' || typeof result.language !== 'string' || !/^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/u.test(result.language)) {
        throw failure();
    }
    return result.language;
}

async function translateChunk(
    provider: PublicFreeWebProvider,
    text: string,
    from: string,
    to: string,
    signal?: AbortSignal,
): Promise<string> {
    let translated: unknown;
    if (provider === 'so360Free') {
        const body = new URLSearchParams({eng: from === 'en' ? '1' : '0', validate: '', ignore_trans: '0', query: text}).toString();
        const result = await fetchJson(SO360_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded', pro: 'fanyi'},
            body,
        }, signal);
        if (result?.error !== 0) throw failure();
        translated = result.data?.fanyi;
    } else if (provider === 'itranslateFree') {
        const result = await fetchJson(ITRANSLATE_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({source: {dialect: from, text}, target: {dialect: to}}),
        }, signal);
        translated = result?.target?.text;
    } else if (provider === 'translateComFree') {
        const body = new URLSearchParams({text_to_translate: text, source_lang: from, translated_lang: to, use_cache_only: 'false'}).toString();
        const result = await fetchJson(TRANSLATE_COM_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest'},
            body,
        }, signal);
        if (result?.result !== 'success') throw failure(result?.message === 'must_log_in' ? 403 : 502);
        translated = result.translated_text;
    } else if (provider === 'ponsFree') {
        const result = await fetchJson(PONS_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({impressionId: crypto.randomUUID(), ...(from ? {sourceLanguage: from} : {}), targetLanguage: to, text}),
        }, signal);
        translated = result?.text;
    } else {
        const result = await fetchJson(WIKIMEDIA_MINT_URL, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({content: text, source_language: from, target_language: to, format: 'text'}),
        }, signal);
        translated = result?.translation;
    }
    if (typeof translated !== 'string' || !translated.trim()) throw failure();
    return translated.trim();
}

export async function translatePublicFreeWebText(
    provider: PublicFreeWebProvider,
    text: string,
    source: string,
    target: string,
    signal?: AbortSignal,
    options?: {splitLines?: boolean},
): Promise<string> {
    checkAbort(signal);
    if (typeof text !== 'string') throw failure(400);
    if (!text.trim()) return text;
    const normalizedFrom = normalizeLanguage(source, false);
    const normalizedTo = normalizeLanguage(target, true);
    const slots = getTranslationGlossarySourceSlots(text);
    const sampleTexts = slots ? slots.texts : [text];
    let from: string;
    let to: string;
    if (provider === 'so360Free') {
        ({from, to} = resolveSo360Direction(normalizedFrom, normalizedTo, sampleTexts));
    } else {
        const sample = sampleTexts.join('\n');
        from = providerLanguage(provider, normalizedFrom, false, sample);
        to = providerLanguage(provider, normalizedTo, true, sample);
        if (provider === 'translateComFree' && from === 'auto') {
            from = await detectTranslateComLanguage(sample.slice(0, MAX_CHUNK_CODEPOINTS), signal);
        }
        if (from && from.toLowerCase() === to.toLowerCase()) return text;
    }
    const chunkOptions = options?.splitLines === false ? {splitLines: false} : undefined;
    const translatePlain = (plain: string) => translateFreeTextChunks(
        plain,
        MAX_CHUNK_CODEPOINTS,
        chunk => translateChunk(provider, chunk, from, to, signal),
        signal,
        true,
        chunkOptions,
    );
    if (!slots) return translatePlain(text);
    const translated: string[] = [];
    for (const slot of slots.texts) translated.push(await translatePlain(slot));
    const result = rebuildTranslationSlots(slots.packet, translated);
    if (result === null) throw failure();
    return result;
}

/** 沿用免费池已冻结的语言和取消上下文，不读取独立服务配置。 */
export function translatePublicFreeWebProvider(
    provider: PublicFreeWebProvider,
    request: TranslationProviderRequest<string>,
    options?: {splitLines?: boolean},
): Promise<string> {
    return translatePublicFreeWebText(provider, request.origin, request.sourceLanguage!, request.targetLanguage!, request.abortSignal, options);
}
