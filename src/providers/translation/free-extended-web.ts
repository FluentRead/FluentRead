/**
 * @file src/providers/translation/free-extended-web.ts
 * 文件职责：直连讯飞听见（iFLYREC）、Vivaldi Mimir、Glosbe、LINDAT CUBBITT、TartuNLP、DuckDuckGo 与 Mirai Translate 七个免密钥官方/开放翻译服务。
 * 主要内容：提供单文本分块翻译与讯飞听见/Vivaldi 原生数组合批入口，处理本地语种识别、方向预过滤、繁体目标守卫、术语占位符严格还原、DuckDuckGo 临时 vqd 刷新与 Mirai 匿名访客会话刷新；所有请求省略个人 Cookie，失败或迟到取消立即取消未读正文。
 * 模块边界：只访问固定供应商或高校开放端点，不读取个人 Cookie、用户密钥、代理或持久化存储；超时、并发、竞争和冷却由免费翻译编排层负责。
 */
import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';
import {detectChineseScript} from '@/src/core/language/detect';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {GlossaryPlaceholderError, validateGlossaryProtectedTokens} from '@/src/core/glossary/protection';
import {rebuildTranslationSlots} from '@/src/core/translation/slotProtocol';
import {getTranslationGlossarySourceSlots} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequest} from '@/src/services/translation/types';
import {abortErrorFromSignal, cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';
import {MIRAI_GUEST_HEADER} from '@/src/platform/http/freeGuestHeaders';
import {translateFreeTextChunks} from './freeTextChunks';

export type ExtendedFreeWebProvider =
    | 'iflyrecFree'
    | 'vivaldiFree'
    | 'glosbeFree'
    | 'lindatFree'
    | 'tartuNlpFree'
    | 'duckDuckGoFree'
    | 'miraiFree';

type FreeFailure = 'rate-limit' | 'quota' | 'blocked' | 'unavailable' | 'request';

const IFLYREC_URL = 'https://www.iflyrec.com/TranslationService/v1/textTranslation';
const VIVALDI_URL = 'https://mimir.vivaldi.com/translate';
const GLOSBE_URL = 'https://translator-api.glosbe.com/translateByLang';
const LINDAT_BASE_URL = 'https://lindat.mff.cuni.cz/services/translation/api/v2/models';
const TARTUNLP_URL = 'https://api.tartunlp.ai/translation/v2';
const DUCKDUCKGO_INIT_URL = 'https://duckduckgo.com/?q=translate&ia=web';
const DUCKDUCKGO_TRANSLATE_URL = 'https://duckduckgo.com/translation.js';
const MIRAI_HOME_URL = 'https://miraitranslate.com/trial/';
const MIRAI_TRANSLATE_URL = 'https://trial.miraitranslate.com/trial/api/translate.php';

const MAX_CHUNK_CODEPOINTS = 1000;
const DUCKDUCKGO_VQD_TTL_MS = 5 * 60_000;
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u;

const IFLYREC_LANGS: Readonly<Record<string, string>> = {
    'zh-Hans': '1', en: '2', ja: '3', ko: '4', ru: '5', fr: '6',
    es: '7', vi: '8', yue: '9', ar: '12', de: '13', it: '14',
};
const LINDAT_MODELS = new Set([
    'en-cs', 'cs-en', 'en-hi', 'en-fr', 'fr-en', 'en-de', 'de-en',
    'ru-en', 'en-ru', 'en-pl', 'pl-en', 'uk-cs', 'cs-uk', 'ru-cs', 'cs-ru',
]);
const LINDAT_TARGETS = new Set(['cs', 'en', 'hi', 'fr', 'de', 'ru', 'pl', 'uk']);
const TARTUNLP_LANGS = new Set(['en', 'et', 'fi', 'de', 'lv', 'lt', 'ru', 'uk']);
const MIRAI_PAIR_LANGS = new Set(['en', 'zh', 'ko', 'fr', 'de', 'es', 'it', 'pt', 'ru', 'vi', 'th', 'id']);

// 仅保存 DuckDuckGo 公开页面短期匿名 vqd，不保存正文、配置或任何用户凭据。
let cachedDuckDuckGoVqd: {value: string; expiresAt: number} | undefined;

export function resetExtendedFreeWebRuntimeForTests(): void {
    cachedDuckDuckGoVqd = undefined;
}

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
}

function failure(message: string, statusCode: 400 | 403 | 429 | 502 = 502): Error {
    const freeFailure: FreeFailure = statusCode === 429 ? 'rate-limit'
        : statusCode === 403 ? 'blocked'
            : statusCode === 400 ? 'request' : 'unavailable';
    return Object.assign(new Error(message), {statusCode, freeFailure});
}

function normalizeTag(value: string, target: boolean): string {
    const normalized = normalizeChineseLanguageCode(value);
    if (normalized === 'auto') {
        if (target) throw failure('免费翻译不接受自动目标语言', 400);
        return 'auto';
    }
    if (normalized === 'zh-Hans' || normalized === 'zh-Hant') return normalized;
    const lower = normalized.toLowerCase();
    if (!LANGUAGE_CODE_PATTERN.test(lower)) throw failure('免费翻译不支持当前语言代码', 400);
    return lower;
}

function primaryCode(tag: string): string {
    if (tag === 'zh-Hans' || tag === 'zh-Hant') return 'zh';
    return tag.split('-')[0]!;
}

function detectLocalSourceTag(text: string): string {
    const script = detectChineseScript(text);
    if (script === 'Hans') return 'zh-Hans';
    if (script === 'Hant') return 'zh-Hant';
    const identified = identifyTextLanguage(text);
    if (identified.status !== 'identified') throw failure('本地语种识别置信度不足', 400);
    return normalizeChineseLanguageCode(identified.languages[0]!);
}

/** 讯飞听见会将 __FRTERM_abcdef123456_0__ 转为大写；仅按本块精确 nonce/index 还原。 */
export function normalizeIflyrecProtectedTokens(query: string, translated: string): string {
    const tokens = query.match(/__FRTERM_[a-f0-9]{12}_x*\d+__/gu);
    if (!tokens) return translated;
    const canonical = new Map(tokens.map(token => [token.toLowerCase(), token]));
    const normalized = translated.replace(/__FRTERM_[a-f0-9]{12}_x*\d+__/giu, marker => {
        const token = canonical.get(marker.toLowerCase());
        if (!token) throw new GlossaryPlaceholderError();
        return token;
    });
    validateGlossaryProtectedTokens(query, normalized, tokens);
    return normalized;
}

/** TartuNLP 偶发吞掉 __FRTERM_..._0__ 末尾一个下划线；只还原本块精确身份。 */
export function normalizeTartuNlpProtectedTokens(query: string, translated: string): string {
    const tokens = query.match(/__FRTERM_[a-f0-9]{12}_x*\d+__/gu);
    if (!tokens) return translated;
    const canonical = new Map(tokens.map(token => [token.slice(0, -1), token]));
    const normalized = translated.replace(/__FRTERM_[a-f0-9]{12}_x*\d+__(?!_)|__FRTERM_[a-f0-9]{12}_x*\d+_(?!_)/gu, marker => {
        if (marker.endsWith('__')) return marker;
        const token = canonical.get(marker);
        if (!token) throw new GlossaryPlaceholderError();
        return token;
    });
    validateGlossaryProtectedTokens(query, normalized, tokens);
    return normalized;
}

function mapIflyrecTag(tag: string, target: boolean): string {
    if (target && tag === 'zh-Hant') throw failure('讯飞听见不支持繁体中文目标', 400);
    const key = tag === 'zh-Hant' ? 'zh-Hans' : tag === 'zh-Hans' ? 'zh-Hans' : primaryCode(tag);
    const mapped = IFLYREC_LANGS[key];
    if (!mapped) throw failure('讯飞听见不支持当前语言', 400);
    return mapped;
}

function resolveIflyrecDirection(source: string, target: string, sampleText: string): {from: string; to: string} {
    const fromTag = normalizeTag(source, false);
    const toTag = normalizeTag(target, true);
    const to = mapIflyrecTag(toTag, true);
    const resolvedFromTag = fromTag === 'auto' ? detectLocalSourceTag(sampleText) : fromTag;
    const from = mapIflyrecTag(resolvedFromTag, false);
    if (from === to || (from !== '1' && to !== '1')) throw failure('讯飞听见仅支持含简体中文的互译方向', 400);
    return {from, to};
}

function resolveLindatModel(source: string, target: string, sampleText: string): string {
    const fromTag = normalizeTag(source, false);
    const toTag = normalizeTag(target, true);
    const to = primaryCode(toTag);
    const from = primaryCode(fromTag === 'auto' ? detectLocalSourceTag(sampleText) : fromTag);
    const model = `${from}-${to}`;
    if (!LINDAT_MODELS.has(model)) throw failure('LINDAT 不支持当前语言方向', 400);
    return model;
}

function resolveTartuNlpDirection(source: string, target: string, sampleText: string): {from: string; to: string} {
    const fromTag = normalizeTag(source, false);
    const toTag = normalizeTag(target, true);
    const to = primaryCode(toTag);
    const from = primaryCode(fromTag === 'auto' ? detectLocalSourceTag(sampleText) : fromTag);
    if (from === to || !TARTUNLP_LANGS.has(from) || !TARTUNLP_LANGS.has(to)) {
        throw failure('TartuNLP 不支持当前语言方向', 400);
    }
    return {from, to};
}

function resolveMiraiDirection(source: string, target: string, sampleText: string): {from: string; to: string} {
    const fromTag = normalizeTag(source, false);
    const toTag = normalizeTag(target, true);
    if (toTag === 'zh-Hant') throw failure('Mirai 翻译不支持繁体中文目标', 400);
    const to = primaryCode(toTag);
    const from = primaryCode(fromTag === 'auto' ? detectLocalSourceTag(sampleText) : fromTag);
    const valid = from !== to && ((from === 'ja' && MIRAI_PAIR_LANGS.has(to)) || (to === 'ja' && MIRAI_PAIR_LANGS.has(from)));
    if (!valid) throw failure('Mirai 翻译仅支持含日语的互译方向', 400);
    return {from, to};
}

export function isKnownUnsupportedIflyrecDirection(source: string, target: string): boolean {
    try {
        const fromTag = normalizeTag(source, false);
        const toTag = normalizeTag(target, true);
        const to = mapIflyrecTag(toTag, true);
        if (fromTag === 'auto') return false;
        const from = mapIflyrecTag(fromTag, false);
        return from === to || (from !== '1' && to !== '1');
    } catch {
        return true;
    }
}

export function isKnownUnsupportedLindatDirection(source: string, target: string): boolean {
    try {
        const fromTag = normalizeTag(source, false);
        const to = primaryCode(normalizeTag(target, true));
        if (!LINDAT_TARGETS.has(to)) return true;
        if (fromTag === 'auto') return false;
        return !LINDAT_MODELS.has(`${primaryCode(fromTag)}-${to}`);
    } catch {
        return true;
    }
}

export function isKnownUnsupportedTartuNlpDirection(source: string, target: string): boolean {
    try {
        const fromTag = normalizeTag(source, false);
        const to = primaryCode(normalizeTag(target, true));
        if (!TARTUNLP_LANGS.has(to)) return true;
        if (fromTag === 'auto') return false;
        const from = primaryCode(fromTag);
        return from === to || !TARTUNLP_LANGS.has(from);
    } catch {
        return true;
    }
}

export function isKnownUnsupportedMiraiDirection(source: string, target: string): boolean {
    try {
        const fromTag = normalizeTag(source, false);
        const toTag = normalizeTag(target, true);
        if (toTag === 'zh-Hant') return true;
        const to = primaryCode(toTag);
        if (to !== 'ja' && !MIRAI_PAIR_LANGS.has(to)) return true;
        if (fromTag === 'auto') return false;
        const from = primaryCode(fromTag);
        return from === to || !((from === 'ja' && MIRAI_PAIR_LANGS.has(to)) || (to === 'ja' && MIRAI_PAIR_LANGS.has(from)));
    } catch {
        return true;
    }
}

function mapBcp47Language(tag: string): string {
    if (tag === 'auto') return '';
    if (tag === 'zh-Hans' || tag === 'zh-Hant') return tag;
    return primaryCode(tag);
}

async function fetchJson<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    checkAbort(signal);
    const response = await runtimeFetch(url, {...init, credentials: 'omit', signal});
    try {
        checkAbort(signal);
        if (!response.ok) throw createHttpStatusError(response, '免费翻译请求失败');
        const result = await readJsonResponse<T>(response, '免费翻译返回的不是有效 JSON');
        checkAbort(signal);
        return result;
    } finally {
        cancelUnreadResponseBody(response);
    }
}

async function callIflyrecBatchRaw(texts: readonly string[], from: string, to: string, signal?: AbortSignal): Promise<string[]> {
    const result = await fetchJson<{code?: unknown; biz?: unknown} | null>(IFLYREC_URL, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({from, to, contents: texts.map(text => ({text, frontBlankLine: 0}))}),
    }, signal);
    if (result?.code !== '000000') {
        const code = String(result?.code ?? '');
        throw failure('讯飞听见翻译请求失败', code === '200004' || code === '200044' ? 400 : 502);
    }
    const items = result.biz;
    if (!Array.isArray(items) || items.length !== texts.length) throw failure('讯飞听见返回条数异常');
    return items.map((item, index) => {
        const translated = (item as {translateResult?: unknown})?.translateResult;
        if (typeof translated !== 'string' || !translated.trim()) throw failure('讯飞听见返回空译文');
        try {
            return normalizeIflyrecProtectedTokens(texts[index]!, translated.trim());
        } catch (error) {
            throw Object.assign(error as Error, {freeFailure: 'request'});
        }
    });
}

async function callVivaldiRaw(q: string | readonly string[], from: string, to: string, signal?: AbortSignal): Promise<unknown> {
    const result = await fetchJson<{translatedText?: unknown} | null>(VIVALDI_URL, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({q, ...(from ? {source: from} : {}), target: to}),
    }, signal);
    return result?.translatedText;
}

async function getDuckDuckGoVqd(forceRefresh: boolean, signal?: AbortSignal): Promise<string> {
    if (!forceRefresh && cachedDuckDuckGoVqd && cachedDuckDuckGoVqd.expiresAt > Date.now()) {
        return cachedDuckDuckGoVqd.value;
    }
    checkAbort(signal);
    const response = await runtimeFetch(DUCKDUCKGO_INIT_URL, {method: 'GET', credentials: 'omit', signal});
    try {
        checkAbort(signal);
        if (!response.ok) throw createHttpStatusError(response, 'DuckDuckGo 翻译初始化失败');
        const html = await response.text();
        checkAbort(signal);
        const vqd = html.match(/vqd=["']?([0-9-]+)["']?/iu)?.[1];
        if (!vqd) throw failure('DuckDuckGo 翻译初始化失败');
        cachedDuckDuckGoVqd = {value: vqd, expiresAt: Date.now() + DUCKDUCKGO_VQD_TTL_MS};
        return vqd;
    } finally {
        cancelUnreadResponseBody(response);
    }
}

async function translateDuckDuckGoChunk(text: string, from: string, to: string, signal?: AbortSignal): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
        const vqd = await getDuckDuckGoVqd(attempt > 0, signal);
        const params = new URLSearchParams({vqd, query: 'translate', to});
        if (from) params.set('from', from);
        checkAbort(signal);
        const response = await runtimeFetch(`${DUCKDUCKGO_TRANSLATE_URL}?${params}`, {
            method: 'POST',
            credentials: 'omit',
            signal,
            headers: {'Content-Type': 'text/plain'},
            body: text,
        });
        try {
            checkAbort(signal);
            if (!response.ok) {
                if (attempt === 0 && (response.status === 400 || response.status === 403)) {
                    cachedDuckDuckGoVqd = undefined;
                    continue;
                }
                throw createHttpStatusError(response, 'DuckDuckGo 翻译请求失败');
            }
            const result = await readJsonResponse<{translated?: unknown} | null>(response, 'DuckDuckGo 返回的不是有效 JSON');
            checkAbort(signal);
            const translated = result?.translated;
            if (typeof translated !== 'string' || !translated.trim()) throw failure('DuckDuckGo 返回空译文');
            return translated.trim();
        } finally {
            cancelUnreadResponseBody(response);
        }
    }
}

interface MiraiGuestSession {tran: string; cookie: string; refreshed: boolean;}

async function bootstrapMiraiGuest(signal?: AbortSignal): Promise<{tran: string; cookie: string}> {
    checkAbort(signal);
    const response = await runtimeFetch(MIRAI_HOME_URL, {method: 'GET', credentials: 'omit', signal});
    try {
        checkAbort(signal);
        if (!response.ok) throw createHttpStatusError(response, 'Mirai 访客初始化失败');
        const cookie = response.headers.get('set-cookie')?.match(/(?:^|[,;]\s*)translate_session=([A-Za-z0-9%._~|+/=-]{1,4096})/u)?.[1];
        const html = await response.text();
        checkAbort(signal);
        const tran = html.match(/tran["':\s=]+["']([A-Za-z0-9_-]{16,256})["']/iu)?.[1];
        if (!cookie || !tran) throw failure('Mirai 访客初始化失败');
        return {tran, cookie};
    } finally {
        cancelUnreadResponseBody(response);
    }
}

async function translateMiraiChunk(text: string, from: string, to: string, session: MiraiGuestSession, signal?: AbortSignal): Promise<string> {
    for (;;) {
        const result = await fetchJson<{
            status?: unknown;
            error_msg?: unknown;
            outputs?: Array<{output?: Array<{translation?: unknown}>}>;
        } | null>(MIRAI_TRANSLATE_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                [MIRAI_GUEST_HEADER]: session.cookie,
            },
            body: JSON.stringify({
                input: text,
                source: from,
                target: to,
                profile: 'inmt',
                filter_profile: 'nmt',
                use_glex: false,
                tran: session.tran,
                adaptPhrase: [],
            }),
        }, signal);
        if (result?.status === 'limit') throw failure('Mirai 翻译已触发频率限制', 429);
        if (result?.status === 'failed' && result.error_msg === 'unauthorized_access') {
            if (!session.refreshed) {
                const next = await bootstrapMiraiGuest(signal);
                session.tran = next.tran;
                session.cookie = next.cookie;
                session.refreshed = true;
                continue;
            }
            throw failure('Mirai 匿名访客会话失效', 403);
        }
        if (result?.status !== 'success') throw failure('Mirai 翻译请求失败');
        const translated = result.outputs?.[0]?.output?.[0]?.translation;
        if (typeof translated !== 'string' || !translated.trim()) throw failure('Mirai 翻译返回空译文');
        return translated.trim();
    }
}

/** 讯飞听见原生数组合批；任一槽超单段上限时作为请求错误交回逐段或换线，不在单次 attempt 内串行循环。 */
export async function translateIflyrecBatch(
    texts: readonly string[],
    source: string,
    target: string,
    signal?: AbortSignal,
): Promise<string[]> {
    checkAbort(signal);
    if (!texts.length) return [];
    if (texts.some(text => typeof text !== 'string' || !text.trim()
        || Array.from(text).length > MAX_CHUNK_CODEPOINTS || Boolean(getTranslationGlossarySourceSlots(text)))) {
        throw failure('讯飞听见合批槽位超限或含内部槽协议', 400);
    }
    const {from, to} = resolveIflyrecDirection(source, target, texts.join('\n'));
    return callIflyrecBatchRaw(texts, from, to, signal);
}

/** Vivaldi Mimir 原生数组合批；任一槽超单段上限或含槽协议时交回逐段或换线。 */
export async function translateVivaldiBatch(
    texts: readonly string[],
    source: string,
    target: string,
    signal?: AbortSignal,
): Promise<string[]> {
    checkAbort(signal);
    if (!texts.length) return [];
    if (texts.some(text => typeof text !== 'string' || !text.trim()
        || Array.from(text).length > MAX_CHUNK_CODEPOINTS || Boolean(getTranslationGlossarySourceSlots(text)))) {
        throw failure('Vivaldi 合批槽位超限或含内部槽协议', 400);
    }
    const from = mapBcp47Language(normalizeTag(source, false));
    const to = mapBcp47Language(normalizeTag(target, true));
    if (from && from === to) return [...texts];
    const translated = await callVivaldiRaw(texts, from, to, signal);
    if (!Array.isArray(translated) || translated.length !== texts.length
        || translated.some(item => typeof item !== 'string' || !item.trim())) {
        throw failure('Vivaldi 合批返回格式异常');
    }
    return translated.map(item => (item as string).trim());
}

export async function translateExtendedFreeWebText(
    provider: ExtendedFreeWebProvider,
    text: string,
    source: string,
    target: string,
    signal?: AbortSignal,
    options?: {splitLines?: boolean},
): Promise<string> {
    checkAbort(signal);
    if (typeof text !== 'string') throw failure('免费翻译仅支持文本输入', 400);
    if (!text.trim()) return text;
    const slots = getTranslationGlossarySourceSlots(text);
    const sample = (slots ? slots.texts : [text]).join('\n');

    let translateChunk: (chunk: string) => Promise<string>;
    if (provider === 'iflyrecFree') {
        const {from, to} = resolveIflyrecDirection(source, target, sample);
        translateChunk = async chunk => (await callIflyrecBatchRaw([chunk], from, to, signal))[0]!;
    } else if (provider === 'vivaldiFree') {
        const from = mapBcp47Language(normalizeTag(source, false));
        const to = mapBcp47Language(normalizeTag(target, true));
        if (from && from === to) return text;
        translateChunk = async chunk => {
            const translated = await callVivaldiRaw(chunk, from, to, signal);
            if (typeof translated !== 'string' || !translated.trim()) throw failure('Vivaldi 返回空译文');
            return translated.trim();
        };
    } else if (provider === 'glosbeFree') {
        const fromTag = normalizeTag(source, false);
        const toTag = normalizeTag(target, true);
        if (toTag === 'zh-Hant') throw failure('Glosbe 不支持繁体中文目标', 400);
        const from = primaryCode(fromTag === 'auto' ? detectLocalSourceTag(sample) : fromTag);
        const to = primaryCode(toTag);
        if (from === to) return text;
        translateChunk = async chunk => {
            const params = new URLSearchParams({sourceLang: from, targetLang: to});
            const result = await fetchJson<{translation?: unknown} | null>(`${GLOSBE_URL}?${params}`, {
                method: 'POST',
                headers: {'Content-Type': 'text/plain;charset=UTF-8'},
                body: chunk,
            }, signal);
            const translated = result?.translation;
            if (typeof translated !== 'string' || !translated.trim()) throw failure('Glosbe 返回空译文');
            return translated.trim();
        };
    } else if (provider === 'lindatFree') {
        const model = resolveLindatModel(source, target, sample);
        translateChunk = async chunk => {
            const result = await fetchJson<unknown>(`${LINDAT_BASE_URL}/${model}`, {
                method: 'POST',
                headers: {'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json'},
                body: new URLSearchParams({input_text: chunk}).toString(),
            }, signal);
            if (!Array.isArray(result) || !result.length || result.some(item => typeof item !== 'string')) {
                throw failure('LINDAT 返回格式异常');
            }
            const translated = result.join('').trim();
            if (!translated) throw failure('LINDAT 返回空译文');
            return translated;
        };
    } else if (provider === 'tartuNlpFree') {
        const {from, to} = resolveTartuNlpDirection(source, target, sample);
        translateChunk = async chunk => {
            const result = await fetchJson<{result?: unknown} | null>(TARTUNLP_URL, {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({text: chunk, src: from, tgt: to, application: 'fluentread'}),
            }, signal);
            const translated = result?.result;
            if (typeof translated !== 'string' || !translated.trim()) throw failure('TartuNLP 返回空译文');
            try {
                return normalizeTartuNlpProtectedTokens(chunk, translated.trim());
            } catch (error) {
                throw Object.assign(error as Error, {freeFailure: 'request'});
            }
        };
    } else if (provider === 'duckDuckGoFree') {
        const from = mapBcp47Language(normalizeTag(source, false));
        const to = mapBcp47Language(normalizeTag(target, true));
        if (from && from === to) return text;
        translateChunk = chunk => translateDuckDuckGoChunk(chunk, from, to, signal);
    } else {
        const {from, to} = resolveMiraiDirection(source, target, sample);
        const guest = await bootstrapMiraiGuest(signal);
        const session: MiraiGuestSession = {...guest, refreshed: false};
        translateChunk = chunk => translateMiraiChunk(chunk, from, to, session, signal);
    }

    const chunkOptions = options?.splitLines === false ? {splitLines: false} : undefined;
    const translatePlain = (plain: string) => translateFreeTextChunks(plain, MAX_CHUNK_CODEPOINTS, translateChunk, signal, true, chunkOptions);
    if (!slots) return translatePlain(text);
    const translated: string[] = [];
    for (const slot of slots.texts) translated.push(await translatePlain(slot));
    const result = rebuildTranslationSlots(slots.packet, translated);
    if (result === null) throw failure('免费翻译返回的文本槽结构无效');
    return result;
}

/** 沿用免费池已冻结的语言和取消上下文，不读取独立服务配置。 */
export function translateExtendedFreeWebProvider(
    provider: ExtendedFreeWebProvider,
    request: TranslationProviderRequest<string>,
    options?: {splitLines?: boolean},
): Promise<string> {
    return translateExtendedFreeWebText(provider, request.origin, request.sourceLanguage!, request.targetLanguage!, request.abortSignal, options);
}
