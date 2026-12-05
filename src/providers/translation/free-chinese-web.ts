/**
 * @file src/providers/translation/free-chinese-web.ts
 * 文件职责：适配有道网页翻译（中英 jsonapi_s 与多语/繁体 webtranslate AES-CBC）及金山词霸多语匿名网页翻译接口。
 * 主要内容：金山词霸支持 auto 与主流多语种互译并显式拒绝繁体目标以防静默降级；有道在中英方向继续走零 DNR 依赖的 jsonapi_s，并在多语种、繁体目标或可信非中英 auto 正文时自动切换至 dict.youdao.com/webtranslate（按单次调用获取匿名密钥并用 AES-128-CBC 解密）；保留按码点分块、全文文本槽、换行空白、取消、结构化失败分类与未读正文取消。
 * 模块边界：本文件只负责固定匿名 HTTP provider；不读取个人账号、Cookie、用户密钥、代理或存储，不负责免费服务编排、重试和并发。
 */
import {aesCbcDecryptBase64UrlUtf8, aesEcbDecryptBase64Utf8, aesEcbEncryptUtf8Base64, md5Bytes, md5Hex} from '@/src/shared/crypto/lightCrypto';
import {translateFreeTextChunks} from './freeTextChunks';
import {normalizeLanguageCode} from '@/src/core/language/codes';
import {detectChineseScript} from '@/src/core/language/detect';
import {identifyTextLanguage} from '@/src/core/language/identify';
import {segmentScriptWords} from '@/src/core/language/scripts';
import {createLanguageDetectionCopy} from '@/src/core/language/technicalTokens';
import {rebuildTranslationSlots} from '@/src/core/translation/slotProtocol';
import {getTranslationGlossarySourceSlots} from '@/src/services/translation/requestSnapshot';
import {abortErrorFromSignal, cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';
import {YOUDAO_GUEST_HEADER} from '@/src/platform/http/freeGuestHeaders';
import {GlossaryPlaceholderError, validateGlossaryProtectedTokens} from '@/src/core/glossary/protection';

export type FreeChineseWebProvider = 'youdaoFree' | 'icibaFree';

type FreeFailure = 'rate-limit' | 'quota' | 'blocked' | 'unavailable' | 'request';
type FreeError = Error & {statusCode?: number; freeFailure?: FreeFailure; retryAfterMs?: number};
type YoudaoWebKey = {secretKey: string; aesKey: Uint8Array; aesIv: Uint8Array; guestId: string};

const YOUDAO_URL = 'https://dict.youdao.com/jsonapi_s?doctype=json&jsonversion=4';
const YOUDAO_WEB_KEY_URL = 'https://dict.youdao.com/webtranslate/key';
const YOUDAO_WEB_URL = 'https://dict.youdao.com/webtranslate';
const YOUDAO_WEB_KEY_SECRET = 'asdjnjfenknafdfsdfsd';
const YOUDAO_KEYFROM = 'webfanyi.webmain';
const YOUDAO_CLIENT = 'webmain';
const YOUDAO_SECRET = 't2he2k4m2g6QKRigK0KAmSpXKgAezyWg';
const ICIBA_URL = 'https://ifanyi.iciba.com/index.php?c=trans&m=fyV2';
const ICIBA_CLIENT = '6';
const ICIBA_AUTH_USER = 'key_web_new_fanyi';
const ICIBA_SIGN_PREFIX = '6key_web_new_fanyi6dVjYLFyzfkFkk';
const ICIBA_SIGN_KEY = 'L4fBtD5fLC9FQw22';
const ICIBA_RESPONSE_KEY = 'aahc3TfyfCEmER33';
// 有道 jsonapi_s 会静默截断约 600 字符后的内容；低于该边界分块以保留长段落末尾。
const YOUDAO_MAX_CHUNK_CODEPOINTS = 500;
const MULTILANG_MAX_CHUNK_CODEPOINTS = 1000;
const LANGUAGE_CODE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u;

function failure(message: string, freeFailure: FreeFailure, statusCode?: number): FreeError {
    return Object.assign(new Error(message), {freeFailure, ...(statusCode === undefined ? {} : {statusCode})});
}

function classifyStatus(statusCode: number): FreeFailure {
    if (statusCode === 401 || statusCode === 403 || statusCode === 404 || statusCode === 410) return 'blocked';
    if (statusCode === 402 || statusCode === 456) return 'quota';
    if (statusCode === 429) return 'rate-limit';
    if (statusCode >= 500 || statusCode === 408) return 'unavailable';
    return 'request';
}

function normalizeChineseWebLanguage(value: string): string {
    return value.trim().toLowerCase() === 'auto' ? 'auto' : normalizeLanguageCode(value);
}

function normalizeLanguageTag(value: string, target: boolean): string {
    const normalized = normalizeChineseWebLanguage(value);
    if (normalized === 'auto') {
        if (target) throw failure('免费网页翻译不支持自动目标语言', 'request', 400);
        return 'auto';
    }
    if (normalized === 'zh-Hans' || normalized === 'zh-Hant') return normalized;
    const lower = normalized.toLowerCase();
    if (!LANGUAGE_CODE_PATTERN.test(lower)) throw failure('免费网页翻译不支持该语言方向', 'request', 400);
    return lower;
}

/** 有道 jsonapi_s 仅支持中英互译；夹带假名、谚文等其他文字体系时转交多语 webtranslate。 */
function hasUnsupportedJsonApiScript(text: string): boolean {
    const words = segmentScriptWords(createLanguageDetectionCopy(text).text);
    return words.some(word =>
        word.script !== 'Latin'
        && word.script !== 'Han'
        && !(word.script === 'Greek' && word.letters === 1),
    );
}

function resolveJsonApiSlotLanguage(text: string): 'en' | 'zh-CHS' | null {
    const script = detectChineseScript(text);
    if (script === 'Hans') return 'zh-CHS';
    if (script === 'Hant') return null;
    const identification = identifyTextLanguage(text);
    if ((identification.status === 'identified'
        && identification.languages.some(language => !['en', 'zh-Hans', 'zh-Hant'].includes(language)))
        || hasUnsupportedJsonApiScript(text)) {
        return null;
    }
    return 'en';
}

function mapYoudaoWebLanguage(code: string): string {
    if (code === 'auto') return 'auto';
    if (code === 'zh-Hans') return 'zh-CHS';
    if (code === 'zh-Hant') return 'zh-CHT';
    return code.split('-')[0]!;
}

function resolveYoudaoRoute(
    source: string,
    target: string,
    slots: readonly string[],
): {protocol: 'jsonapi' | 'webtranslate'; from: string; to: string} {
    const fromTag = normalizeLanguageTag(source, false);
    const normalizedTarget = normalizeChineseWebLanguage(target);
    if (normalizedTarget === 'auto') {
        const combinedText = slots.join('\n');
        const resolvedFrom = fromTag === 'auto' ? resolveJsonApiSlotLanguage(combinedText)
            : fromTag === 'en' ? 'en' : fromTag === 'zh-Hans' ? 'zh-CHS' : null;
        if (resolvedFrom) {
            return {protocol: 'jsonapi', from: resolvedFrom, to: resolvedFrom === 'zh-CHS' ? 'en' : 'zh-CHS'};
        }
        throw failure('免费网页翻译不支持自动目标语言', 'request', 400);
    }
    const toTag = normalizeLanguageTag(target, true);
    if ((fromTag === 'en' && toTag === 'zh-Hans') || (fromTag === 'zh-Hans' && toTag === 'en')) {
        return {protocol: 'jsonapi', from: fromTag === 'en' ? 'en' : 'zh-CHS', to: toTag === 'en' ? 'en' : 'zh-CHS'};
    }
    if (fromTag === 'auto' && (toTag === 'zh-Hans' || toTag === 'en')) {
        const combined = slots.every(slot => resolveJsonApiSlotLanguage(slot) !== null)
            ? resolveJsonApiSlotLanguage(slots.join('\n')) : null;
        if (combined) {
            const targetCode = toTag === 'en' ? 'en' : 'zh-CHS';
            if (combined === targetCode) throw failure('免费网页翻译不支持相同语言方向', 'request', 400);
            return {protocol: 'jsonapi', from: combined, to: targetCode};
        }
    }
    const from = mapYoudaoWebLanguage(fromTag);
    const to = mapYoudaoWebLanguage(toTag);
    if (from !== 'auto' && from === to) throw failure('免费网页翻译不支持相同语言方向', 'request', 400);
    return {protocol: 'webtranslate', from, to};
}

function resolveIcibaDirection(source: string, target: string): {from: string; to: string} {
    const fromTag = normalizeLanguageTag(source, false);
    const toTag = normalizeLanguageTag(target, true);
    // 词霸接口会把繁体目标静默降级为简体中文；显式拒绝繁体目标，交由免费池换线。
    if (toTag === 'zh-Hant') throw failure('免费网页翻译不支持繁体中文方向', 'request', 400);
    const from = fromTag === 'auto' ? 'auto' : fromTag === 'zh-Hans' || fromTag === 'zh-Hant' ? 'zh' : fromTag.split('-')[0]!;
    const to = toTag === 'zh-Hans' ? 'zh' : toTag.split('-')[0]!;
    if (from !== 'auto' && from === to) throw failure('免费网页翻译不支持相同语言方向', 'request', 400);
    return {from, to};
}

function youdaoTimestamp(query: string): string {
    return String(Date.now() + ((query + YOUDAO_KEYFROM).length % 10));
}

function youdaoSign(query: string, timestamp: string): string {
    const queryDigest = md5Hex(query + YOUDAO_KEYFROM);
    return md5Hex(`${YOUDAO_CLIENT}${query}${timestamp}${YOUDAO_SECRET}${queryDigest}`);
}

function createSyntheticYoudaoGuestId(): string {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    const id = Array.from(bytes, byte => byte.toString(10)).join('').slice(0, 10);
    return `-${id}@10.108.162.139`;
}

/** 有道会把 __FRTERM_nonce_0__ 写成 FRTERM nonce0 或 FRTERM nonce 0；只还原本块完整 nonce/index，不猜测丢字或跨块身份。 */
export function normalizeYoudaoProtectedTokens(query: string, translated: string): string {
    const tokens = query.match(/__FRTERM_[a-f0-9]{12}_x*\d+__/gu);
    if (!tokens) return translated;
    const canonical = new Map(tokens.map(token => [token.replace(/_/gu, ''), token]));
    const normalized = translated.replace(/__FRTERM_[a-f0-9]{12}_x*\d+__|(?<![A-Za-z0-9_])FRTERM[ _]*[a-z0-9]{12}x*[ _]*\d+(?![A-Za-z0-9_])/giu, marker => {
        // 完整标记逐字保留；不能吞掉与标记相邻、实际属于正文的额外下划线。
        if (marker.startsWith('__')) return marker;
        const token = canonical.get(marker.replace(/[ _]/gu, ''));
        if (!token) throw new GlossaryPlaceholderError();
        return token;
    });
    validateGlossaryProtectedTokens(query, normalized, tokens);
    return normalized;
}

function decryptIciba(content: unknown): Record<string, unknown> {
    if (typeof content !== 'string' || !content) throw failure('词霸返回内容无效', 'unavailable');
    try {
        const plain = aesEcbDecryptBase64Utf8(content, ICIBA_RESPONSE_KEY);
        const value: unknown = JSON.parse(plain);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        return value as Record<string, unknown>;
    } catch {
        throw failure('词霸返回内容无效', 'unavailable');
    }
}

async function fetchYoudaoWebKey(signal?: AbortSignal): Promise<YoudaoWebKey> {
    const ts = String(Date.now());
    const sign = md5Hex(`client=fanyideskweb&mysticTime=${ts}&product=webfanyi&key=${YOUDAO_WEB_KEY_SECRET}`);
    const params = new URLSearchParams({
        keyid: 'webfanyi-key-getter',
        client: 'fanyideskweb',
        product: 'webfanyi',
        appVersion: '1.0.0',
        vendor: 'web',
        pointParam: 'client,mysticTime,product',
        mysticTime: ts,
        keyfrom: 'fanyi.web',
        mid: '1',
        screen: '1',
        model: '1',
        network: 'wifi',
        abtest: '0',
        yduuid: 'abcdefg',
        sign,
    });
    let response: Response;
    try {
        response = await runtimeFetch(`${YOUDAO_WEB_KEY_URL}?${params}`, {method: 'GET', credentials: 'omit', signal});
    } catch (error) {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        throw failure('有道多语密钥初始化失败', 'unavailable');
    }
    try {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        if (!response.ok) {
            const statusError = createHttpStatusError(response, '有道多语密钥初始化失败');
            throw Object.assign(statusError, {freeFailure: classifyStatus(response.status)});
        }
        const body = await readJsonResponse<{code?: unknown; data?: {secretKey?: unknown; aesKey?: unknown; aesIv?: unknown}} | null>(response, '有道密钥返回不是有效 JSON');
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        const data = body?.data;
        if (body?.code !== 0 || typeof data?.secretKey !== 'string' || !data.secretKey
            || typeof data.aesKey !== 'string' || !data.aesKey || typeof data.aesIv !== 'string' || !data.aesIv) {
            throw failure('有道多语密钥无效', 'unavailable');
        }
        return {
            secretKey: data.secretKey,
            aesKey: md5Bytes(data.aesKey),
            aesIv: md5Bytes(data.aesIv),
            guestId: createSyntheticYoudaoGuestId(),
        };
    } finally {
        cancelUnreadResponseBody(response);
    }
}

async function fetchYoudaoWebTranslate(query: string, from: string, to: string, key: YoudaoWebKey, signal?: AbortSignal): Promise<string> {
    const ts = String(Date.now());
    const sign = md5Hex(`client=fanyideskweb&mysticTime=${ts}&product=webfanyi&key=${key.secretKey}`);
    const form = new URLSearchParams({
        i: query,
        from,
        to,
        domain: '0',
        dictResult: 'false',
        keyid: 'webfanyi',
        sign,
        client: 'fanyideskweb',
        product: 'webfanyi',
        appVersion: '1.0.0',
        vendor: 'web',
        pointParam: 'client,mysticTime,product',
        mysticTime: ts,
        keyfrom: 'fanyi.web',
        mid: '1',
        screen: '1',
        model: '1',
        network: 'wifi',
        abtest: '0',
        yduuid: 'abcdefg',
    });
    let response: Response;
    try {
        response = await runtimeFetch(YOUDAO_WEB_URL, {
            method: 'POST',
            credentials: 'omit',
            signal,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                [YOUDAO_GUEST_HEADER]: key.guestId,
            },
            body: form.toString(),
        });
    } catch (error) {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        if (error instanceof Error && (error as FreeError).freeFailure) throw error;
        throw failure('有道多语网页翻译请求失败', 'unavailable');
    }
    try {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        if (!response.ok) {
            const statusError = createHttpStatusError(response, '有道多语网页翻译请求失败');
            throw Object.assign(statusError, {freeFailure: classifyStatus(response.status)});
        }
        const ciphertext = await response.text();
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        let parsed: {code?: unknown; translateResult?: unknown};
        try {
            const plain = aesCbcDecryptBase64UrlUtf8(ciphertext, key.aesKey, key.aesIv);
            const value: unknown = JSON.parse(plain);
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
            parsed = value as {code?: unknown; translateResult?: unknown};
        } catch {
            throw failure('有道多语返回内容无效', 'unavailable');
        }
        if (parsed.code !== 0) {
            throw failure('有道多语业务请求失败', parsed.code === 50 ? 'blocked' : 'unavailable');
        }
        if (!Array.isArray(parsed.translateResult) || !parsed.translateResult.length) {
            throw failure('有道多语返回内容无效', 'unavailable');
        }
        const paragraphs: string[] = [];
        for (const paragraph of parsed.translateResult) {
            if (!Array.isArray(paragraph)) throw failure('有道多语返回内容无效', 'unavailable');
            let line = '';
            for (const segment of paragraph) {
                if (!segment || typeof segment !== 'object' || typeof (segment as {tgt?: unknown}).tgt !== 'string') {
                    throw failure('有道多语返回内容无效', 'unavailable');
                }
                line += (segment as {tgt: string}).tgt;
            }
            paragraphs.push(line);
        }
        const translated = paragraphs.join('\n').trim();
        if (!translated) throw failure('有道多语返回内容无效', 'unavailable');
        return translated;
    } finally {
        cancelUnreadResponseBody(response);
    }
}

async function fetchJson(provider: FreeChineseWebProvider, query: string, from: string, to: string, signal?: AbortSignal): Promise<string> {
    const init: RequestInit = {method: 'POST', credentials: 'omit', signal};
    let url: string;
    if (provider === 'youdaoFree') {
        const timestamp = youdaoTimestamp(query);
        const params = new URLSearchParams({q: query, from, to, t: timestamp, client: YOUDAO_CLIENT, sign: youdaoSign(query, timestamp), keyfrom: YOUDAO_KEYFROM});
        url = `${YOUDAO_URL}&${params}`;
        init.method = 'GET';
    } else {
        const digest = md5Hex(ICIBA_SIGN_PREFIX + query).slice(0, 16);
        const encryptedSign = aesEcbEncryptUtf8Base64(digest, ICIBA_SIGN_KEY);
        const params = new URLSearchParams({from, to, q: query, client: ICIBA_CLIENT, auth_user: ICIBA_AUTH_USER, sign: encryptedSign});
        url = ICIBA_URL;
        init.headers = {'Content-Type': 'application/x-www-form-urlencoded'};
        init.body = params.toString();
    }
    let response: Response;
    try {
        response = await runtimeFetch(url, init);
    } catch (error) {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        throw failure('免费网页翻译请求失败', 'unavailable');
    }
    try {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        if (!response.ok) {
            const statusError = createHttpStatusError(response, '免费网页翻译请求失败');
            throw Object.assign(statusError, {freeFailure: classifyStatus(response.status)});
        }
        if (provider === 'youdaoFree') {
            const result = await readJsonResponse<{fanyi?: {tran?: unknown; type?: unknown}} | null>(response, '有道返回的不是有效 JSON');
            if (signal?.aborted) throw abortErrorFromSignal(signal);
            // jsonapi_s 在中英混合文本上可能忽略 from/to 并返回反向结果。
            // 只依据已观察到的两种明确协议值拒绝；缺失或未知 type 不猜方向，继续交给公共结果校验。
            const responseDirection = typeof result?.fanyi?.type === 'string' ? result.fanyi.type.trim().toLowerCase() : '';
            if ((responseDirection === 'en2zh-chs' || responseDirection === 'zh-chs2en')
                && responseDirection !== `${from}2${to}`.toLowerCase()) {
                throw failure('有道返回的翻译方向与请求不一致', 'request');
            }
            const translated = result?.fanyi?.tran;
            if (typeof translated !== 'string' || !translated.trim()) throw failure('有道返回内容无效', 'unavailable');
            try { return normalizeYoudaoProtectedTokens(query, translated); }
            catch (error) {
                // 本块标记不兼容只换线，不冷却服务或影响下一段普通文字的权重。
                throw Object.assign(error as Error, {freeFailure: 'request'});
            }
        }
        const envelope = await readJsonResponse<{content?: unknown} | null>(response, '词霸返回的不是有效 JSON');
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        const result = decryptIciba(envelope?.content);
        if (result.err_no !== 0) {
            const code = Number(result.err_no);
            const kind: FreeFailure = code === 429 ? 'rate-limit' : code === 403 ? 'blocked' : code === 402 ? 'quota' : 'request';
            throw failure('词霸翻译业务请求失败', kind, Number.isInteger(code) ? code : undefined);
        }
        if (typeof result.out !== 'string' || !result.out.trim()) throw failure('词霸返回内容无效', 'unavailable');
        return result.out;
    } finally {
        cancelUnreadResponseBody(response);
    }
}

export async function translateFreeChineseWebText(
    provider: FreeChineseWebProvider,
    text: string,
    source: string,
    target: string,
    signal?: AbortSignal,
    options?: {splitLines?: boolean},
): Promise<string> {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    if (typeof text !== 'string') throw failure('免费网页翻译仅支持文本输入', 'request', 400);
    if (!text.trim()) return text;
    const slots = getTranslationGlossarySourceSlots(text);
    const sourceTexts = slots ? slots.texts : [text];
    const chunkOptions = options?.splitLines === false ? {splitLines: false} : undefined;
    let translatePlain: (plain: string) => Promise<string>;
    if (provider === 'icibaFree') {
        const {from, to} = resolveIcibaDirection(source, target);
        translatePlain = plain => translateFreeTextChunks(plain, MULTILANG_MAX_CHUNK_CODEPOINTS, chunk => fetchJson('icibaFree', chunk, from, to, signal), signal, true, chunkOptions);
    } else {
        const route = resolveYoudaoRoute(source, target, sourceTexts);
        if (route.protocol === 'jsonapi') {
            translatePlain = plain => translateFreeTextChunks(plain, YOUDAO_MAX_CHUNK_CODEPOINTS, chunk => fetchJson('youdaoFree', chunk, route.from, route.to, signal), signal, true, chunkOptions);
        } else {
            const key = await fetchYoudaoWebKey(signal);
            translatePlain = plain => translateFreeTextChunks(plain, MULTILANG_MAX_CHUNK_CODEPOINTS, chunk => fetchYoudaoWebTranslate(chunk, route.from, route.to, key, signal), signal, true, chunkOptions);
        }
    }
    if (!slots) return translatePlain(text);
    const translated: string[] = [];
    for (const slot of slots.texts) translated.push(await translatePlain(slot));
    const result = rebuildTranslationSlots(slots.packet, translated);
    if (result === null) throw failure('免费网页翻译返回的文本槽结构无效', 'request');
    return result;
}
