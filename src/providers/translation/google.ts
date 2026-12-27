/**
 * @file src/providers/translation/google.ts
 *
 * 文件职责：适配无需用户密钥的 Google 浏览器批量接口与网页 RPC，在统一截止时间内合批、换线和冷却失败入口；可信同图批次优先使用有界 HTML 邻文，拒绝槽位或句末边界异常后回退，且不混入其他图片或网页请求。
 * 主要内容：编码 translateHtml、translate_a/t 与带编号的 batchexecute 批次，严格校验结果数量与槽位，保护纯文本、换行及取消所有权；按冻结偏好选择 120 毫秒合并同语言请求或直接逐条传输，满批提前发送，通过共享 HTTP 队列暂停全部限流入口并按 Retry-After 单独探测恢复；为每个实际入批 owner 登记真实传输租约，取消或超时立即返回但并发槽保留到网络及正文结算；按近期可靠性、延迟和在途负载动态排序，定期探索备用入口，保留非限流入口故障的独立冷却。为免费池提供不跨 owner 合批的数组传输入口。公开符号包括 translateGoogleOwnerTexts、translateGoogleTexts、translateGoogleText、default:google。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。图片协议仅进入支持图片翻译的扩展构建，userscript 沿用普通网页传输。
 */

import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';
import {getImageLabelSlots, getTranslationProviderLanguages, getTranslationRequestScheduler, isImageTextBatch, requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {createHttpStatusError} from '@/src/platform/http/errors';
import {
    getDynamicFreeProviderWeight,
    observeFreeProviderPerformance,
    type FreeProviderPerformance,
} from '@/src/services/translation/freeRoutingPolicy';
import {
    abortErrorFromSignal,
    cancelUnreadResponseBody,
    createRuntimeAbortContext,
    runtimeFetch,
} from '@/src/platform/http/runtime';
import type {TranslationProviderRequest, TranslationRequestPriority} from '@/src/services/translation/types';
import type {TranslationRequestLease} from '@/src/services/translation/requestScheduler';
import {isNativeTranslationBatchEnabled} from '@/src/core/config/nativeBatch';
import {FREE_TRANSLATION_TOTAL_TIMEOUT_MS} from '@/src/core/config/freeTranslation';
import {createGoogleRequestGate, googleRequestDeadlineError} from './googleRequestGate';
import {isNativeBatchResponseError, NativeBatchResponseError} from '@/src/core/translation/nativeBatch';
import {hasTranslationContent} from '@/src/core/translation/result';
import {inspectGoogleErrorBody, isGoogleHtmlResponse} from './googleErrorBody';
import {createGoogleImageContext, parseGoogleImageContext} from './googleImageContext';

const GOOGLE_TRANSLATE_RPC_ID = 'MkEWBc';
const GOOGLE_TRANSLATE_BATCH_URLS = [
    `https://translate.google.com/_/TranslateWebserverUi/data/batchexecute?rpcids=${GOOGLE_TRANSLATE_RPC_ID}`,
    `https://translate.google.co.uk/_/TranslateWebserverUi/data/batchexecute?rpcids=${GOOGLE_TRANSLATE_RPC_ID}`,
] as const;
const GOOGLE_TRANSLATE_HTML_URL = 'https://translate-pa.googleapis.com/v1/translateHtml';
const GOOGLE_TRANSLATE_LIST_URL = 'https://translate.googleapis.com/translate_a/t';
// Google 网页组件随浏览器脚本分发的公开协议标识，不是用户的 Google Cloud 凭据。
const GOOGLE_BROWSER_PUBLIC_KEY = 'AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520';
const GOOGLE_TRANSLATE_TOTAL_TIMEOUT_MS = 8_000;
const GOOGLE_IMAGE_TOTAL_TIMEOUT_MS = 45_000;
const GOOGLE_TRANSLATE_ATTEMPT_TIMEOUT_MS = 2_000;
const GOOGLE_IMAGE_ATTEMPT_TIMEOUT_MS = 4_000;
const GOOGLE_CAPTCHA_HINT = '可能触发了 CAPTCHA，请稍后重试';
const GOOGLE_BLOCKED_COOLDOWN_MS = 300_000;
const GOOGLE_FAILURE_COOLDOWN_MS = 30_000;
const GOOGLE_BATCH_MAX_ITEMS = 32;
const GOOGLE_BATCH_MAX_CHARACTERS = 10_000;
const GOOGLE_BATCH_WINDOW_MS = 120;
const GOOGLE_BATCH_EXPLICIT_WINDOW_MS = 0;
const GOOGLE_EXPLORATION_INTERVAL = 10;
const googleRequestGate = createGoogleRequestGate();

type EndpointHealth = {
    retryAt: number; failures: number; version: number; statusCode?: number; probing: boolean;
    active: number; observations: number; lastAttemptAt: number; performance?: FreeProviderPerformance;
};
// 仅保存固定入口的状态；不保存用户原文、密钥或服务端响应。
const endpointHealth = new Map<string, EndpointHealth>();
let googleSelectionSequence = 0;
type GoogleProvider = {
    name: string;
    endpoint: string;
    baseWeight: number;
    translate: (deadlineAt: number) => Promise<string[]>;
};

function getEndpointHealth(endpoint: string): EndpointHealth {
    let state = endpointHealth.get(endpoint);
    if (!state) {
        state = {retryAt: 0, failures: 0, version: 0, probing: false, active: 0, observations: 0, lastAttemptAt: 0};
        endpointHealth.set(endpoint, state);
    }
    return state;
}

function prioritizeGoogleProviders(providers: readonly GoogleProvider[], explore: boolean): GoogleProvider[] {
    const now = Date.now();
    const eligible = providers.filter(provider => {
        const state = getEndpointHealth(provider.endpoint);
        return state.retryAt <= now && !state.probing;
    });
    const scores = new Map(providers.map(provider => {
        const state = getEndpointHealth(provider.endpoint);
        return [provider.endpoint, getDynamicFreeProviderWeight(provider.baseWeight, state.performance, now) / (1 + state.active)];
    }));
    // 冷却到期的入口先获得一次受控恢复机会，不能因历史失败一直排在最后。
    const recovery = eligible.find(provider => getEndpointHealth(provider.endpoint).retryAt > 0);
    const exploratory = explore ? [...eligible].sort((left, right) => {
        const a = getEndpointHealth(left.endpoint), b = getEndpointHealth(right.endpoint);
        return a.observations - b.observations || a.lastAttemptAt - b.lastAttemptAt;
    })[0] : undefined;
    const probe = recovery ?? exploratory;
    const ranked = [...providers].sort((left, right) => {
        const a = getEndpointHealth(left.endpoint), b = getEndpointHealth(right.endpoint);
        const unavailableA = a.retryAt > now || a.probing;
        const unavailableB = b.retryAt > now || b.probing;
        return Number(unavailableA) - Number(unavailableB) || scores.get(right.endpoint)! - scores.get(left.endpoint)!;
    });
    // 探索消费这一批的真实请求，不额外发送后台测试，也不绕过冷却窗口。
    return probe ? [probe, ...ranked.filter(provider => provider !== probe)] : ranked;
}

function createGoogleBatchRequest(texts: readonly string[], fromLang: string, toLang: string): string {
    return JSON.stringify([texts.map((text, index) => [
        GOOGLE_TRANSLATE_RPC_ID,
        JSON.stringify([[text, fromLang, toLang, true], [null]]),
        null,
        String(index),
    ])]);
}

function googleLanguage(code: string): string {
    const normalized = normalizeChineseLanguageCode(code);
    const aliases: Record<string, string> = {'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW', nb: 'no', fil: 'tl'};
    return Object.hasOwn(aliases, normalized) ? aliases[normalized]! : normalized;
}

const GOOGLE_ESCAPE_TEST_RE = /[&<>"']/;
const GOOGLE_ESCAPE_REPLACE_RE = /[&<>"']/g;
const GOOGLE_ESCAPE_MAP: Readonly<Record<string, string>> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};
const GOOGLE_HTML_ENTITIES: Readonly<Record<string, string>> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};
const GOOGLE_DECODE_ENTITY_RE = /&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi;

function escapeGoogleText(text: string): string {
    if (!GOOGLE_ESCAPE_TEST_RE.test(text)) return text;
    return text.replace(GOOGLE_ESCAPE_REPLACE_RE, (ch) => GOOGLE_ESCAPE_MAP[ch]!);
}

function decodeGoogleText(text: string): string {
    if (!text.includes('&')) return text;
    // 单次解码，避免把原文中的字面量 &lt; 再解释成标签；无需 DOMParser。
    return text.replace(GOOGLE_DECODE_ENTITY_RE, (entity, code: string) => {
        if (!code.startsWith('#')) return GOOGLE_HTML_ENTITIES[code.toLowerCase()]!;
        const value = code[1]?.toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
        return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
            ? String.fromCodePoint(value) : entity;
    });
}

function requireGoogleTexts(value: unknown, expectedLength: number): string[] {
    if (!Array.isArray(value) || value.length !== expectedLength
        || value.some(text => typeof text !== 'string' || !hasTranslationContent(text))) {
        throw new Error('返回格式或译文数量异常');
    }
    return value as string[];
}

function getArrayItem(value: unknown, index: number): unknown {
    return Array.isArray(value) ? value[index] : undefined;
}

function joinTranslationSegments(value: unknown): string | null {
    if (!Array.isArray(value) || Array.from(value).some(segment =>
        !Array.isArray(segment) || typeof segment[0] !== 'string')) {
        return null;
    }

    const translatedText = value.map(segment => segment[0]).join('');
    return translatedText.length > 0 ? translatedText : null;
}

function getGoogleBatchSegments(payload: unknown): unknown {
    const translationGroups = getArrayItem(payload, 1);
    const firstGroup = getArrayItem(translationGroups, 0);
    const firstTranslation = getArrayItem(firstGroup, 0);
    return getArrayItem(firstTranslation, 5);
}

function extractGoogleRpcRecordText(record: readonly unknown[]): string | null {
    if (typeof record[2] !== 'string') {
        return null;
    }

    let payload: unknown;
    try {
        payload = JSON.parse(record[2]);
    } catch {
        return null;
    }

    return joinTranslationSegments(getGoogleBatchSegments(payload));
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function createGoogleParseError(error: unknown, responseBody: string): Error {
    const message = getErrorMessage(error);
    return isGoogleHtmlResponse(responseBody) ? new Error(`${message}（${GOOGLE_CAPTCHA_HINT}）`)
        : new NativeBatchResponseError(message);
}

async function fetchGoogleResponse(
    url: string | URL,
    init: RequestInit,
    deadlineAt: number,
    callerSignal: AbortSignal,
    attemptTimeoutMs = GOOGLE_TRANSLATE_ATTEMPT_TIMEOUT_MS,
    priority?: TranslationRequestPriority,
): Promise<{responseBody: string}> {
    let lease = await googleRequestGate.acquire(callerSignal, deadlineAt, priority);
    // 其他在途响应可能在交付许可后的微任务中返回 429；真实 fetch 前再核对暂停版本。
    while (!lease.isCurrent()) {
        lease.finish(false, false);
        lease = await googleRequestGate.acquire(callerSignal, deadlineAt, priority);
    }
    // 许可交付后的微任务边界仍可能取消；不得因排队结束而发出失去所有者的请求。
    if (callerSignal.aborted) {
        lease.finish(false, false);
        throw abortErrorFromSignal(callerSignal);
    }
    const remainingTime = deadlineAt - Date.now();
    if (remainingTime <= 0) {
        lease.finish(false, false);
        throw googleRequestDeadlineError();
    }
    const timeoutMs = Math.min(attemptTimeoutMs, remainingTime);
    const abortContext = createRuntimeAbortContext(timeoutMs, callerSignal);
    let success = false;

    try {
        let response: Response;
        try {
            response = await runtimeFetch(url, {...init, signal: abortContext.signal});
        } catch {
            if (callerSignal?.aborted) throw abortErrorFromSignal(callerSignal);
            if (abortContext.didTimeout()) {
                throw new Error(`请求超时（${timeoutMs / 1000} 秒）`);
            }
            throw new Error('网络请求失败');
        }

        // 在读取响应体之前冻结整个 Google 队列；慢速错误响应也不能让别的入口继续突发请求。
        const statusError = !response.ok ? createHttpStatusError(response) : undefined;
        if (response.status === 429) {
            googleRequestGate.pause(statusError!);
            // 限流状态及冷却都已由响应头确定，正文没有可用译文；不可等待无限错误流。
            cancelUnreadResponseBody(response);
            statusError!.message = `${statusError!.message}（${GOOGLE_CAPTCHA_HINT}）`;
            throw statusError;
        }
        // 自定义 transport 可能忽略 abort 后仍返回响应；即便调用方已结束，真实正文
        // 也要结算后才归还传输许可。迟到结果在读取后继续检查取消，不能标记探测成功。
        let responseBody = '';
        let errorMarkers: Awaited<ReturnType<typeof inspectGoogleErrorBody>> | undefined;
        try {
            if (response.ok) responseBody = await response.text();
            else errorMarkers = await inspectGoogleErrorBody(response);
        } catch {
            if (callerSignal?.aborted) throw abortErrorFromSignal(callerSignal);
            if (abortContext.didTimeout()) {
                throw new Error(`请求超时（${timeoutMs / 1000} 秒）`);
            }
            throw new Error('响应读取失败');
        }
        if (callerSignal.aborted) throw abortErrorFromSignal(callerSignal);
        if (abortContext.didTimeout()) throw new Error(`请求超时（${timeoutMs / 1000} 秒）`);
        if (!response.ok) {
            if (response.status === 400 && errorMarkers?.xsrf) {
                Object.assign(statusError!, {googleXsrfRejected: true});
            }
            if (errorMarkers?.html) {
                // CAPTCHA 提示只扩展安全文案，保留标准 HTTP 状态供外层判断冷却。
                statusError!.message = `${statusError!.message}（${GOOGLE_CAPTCHA_HINT}）`;
            }
            throw statusError;
        }
        success = true;
        return {responseBody};
    } finally {
        abortContext.cleanup();
        lease.finish(success);
    }
}

async function translateGoogleBatch(
    endpoint: string,
    texts: readonly string[],
    fromLang: string,
    toLang: string,
    deadlineAt: number,
    callerSignal: AbortSignal,
    attemptTimeoutMs = GOOGLE_TRANSLATE_ATTEMPT_TIMEOUT_MS,
    priority?: TranslationRequestPriority,
): Promise<string[]> {
    const {responseBody} = await fetchGoogleResponse(endpoint, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'},
        body: new URLSearchParams({'f.req': createGoogleBatchRequest(texts, fromLang, toLang)}).toString(),
    }, deadlineAt, callerSignal, attemptTimeoutMs, priority);
    try {
        // RPC 响应可能乱序；只按请求编号还原，不按服务端返回顺序猜测文本槽。
        const translations = new Array<string>(texts.length);
        const seen = new Set<number>();
        for (const line of responseBody.replace(/^\)\]\}'(?:\r?\n)?/, '').split(/\r?\n/)) {
            if (!line.trim().startsWith('[')) continue;
            let records: unknown[];
            try { records = JSON.parse(line) as unknown[]; } catch { continue; }
            for (const record of records) {
                if (!Array.isArray(record) || record[0] !== 'wrb.fr' || record[1] !== GOOGLE_TRANSLATE_RPC_ID) continue;
                const id = typeof record[6] === 'string' && /^(0|[1-9][0-9]*)$/.test(record[6]) ? Number(record[6]) : -1;
                if (id < 0 || id >= texts.length || seen.has(id)) throw new Error('返回槽位编号异常');
                const translated = extractGoogleRpcRecordText(record);
                if (translated === null) throw new Error('返回格式异常');
                translations[id] = translated;
                seen.add(id);
            }
        }
        if (seen.size !== texts.length) throw new Error('返回译文数量异常');
        return requireGoogleTexts(translations, texts.length);
    } catch (error) {
        throw createGoogleParseError(error, responseBody);
    }
}

type ImageContextInput = boolean | readonly number[];

async function translateGoogleHtml(
    texts: readonly string[], fromLang: string, toLang: string, deadlineAt: number, signal: AbortSignal,
    imageContext: ImageContextInput, priority?: TranslationRequestPriority,
): Promise<string[]> {
    const imagePlan = import.meta.env.BROWSER !== 'userscript' && imageContext
        ? createGoogleImageContext(texts, escapeGoogleText, imageContext === true ? undefined : imageContext)
        : undefined;
    const documents = imagePlan?.documents ?? texts.map(text => `<pre>${escapeGoogleText(text)}</pre>`);
    // 在 try 外选择解析器，避免异常保护的保守打包分析为 userscript 保留不可达的图片协议。
    const parseImageResponse = import.meta.env.BROWSER !== 'userscript' && imageContext ? parseGoogleImageContext : undefined;
    const {responseBody} = await fetchGoogleResponse(GOOGLE_TRANSLATE_HTML_URL, {
        method: 'POST',
        headers: {'Content-Type': 'application/json+protobuf', 'X-Goog-API-Key': GOOGLE_BROWSER_PUBLIC_KEY},
        // pre 保留换行、缩进和空行；原文始终作为转义后的纯文本，不执行任意 HTML。
        body: JSON.stringify([[documents, fromLang, toLang], 'wt_lib']),
    }, deadlineAt, signal, import.meta.env.BROWSER !== 'userscript' && imageContext ? 4_000 : GOOGLE_TRANSLATE_ATTEMPT_TIMEOUT_MS, priority);
    try {
        const translations = requireGoogleTexts(getArrayItem(JSON.parse(responseBody), 0), documents.length);
        if (parseImageResponse) return parseImageResponse(translations, texts, decodeGoogleText, imagePlan?.labelSlots);
        return requireGoogleTexts(translations.map(text => decodeGoogleText(text.replace(/^<pre(?:\s[^>]*)?>([\s\S]*)<\/pre>$/i, '$1'))), texts.length);
    } catch (error) {
        const failure = createGoogleParseError(new Error('返回格式或译文数量异常'), responseBody);
        // 语境改变语气或槽位时先沿用同一引擎逐项翻译，避免直接换接口又损失普通译文质量。
        if (import.meta.env.BROWSER !== 'userscript' && imageContext && isNativeBatchResponseError(failure)) {
            return translateGoogleHtml(texts, fromLang, toLang, deadlineAt, signal, false, priority);
        }
        throw failure;
    }
}

async function translateGoogleList(
    texts: readonly string[], fromLang: string, toLang: string, deadlineAt: number, signal: AbortSignal,
    attemptTimeoutMs = GOOGLE_TRANSLATE_ATTEMPT_TIMEOUT_MS, priority?: TranslationRequestPriority,
): Promise<string[]> {
    const url = new URL(GOOGLE_TRANSLATE_LIST_URL);
    url.search = new URLSearchParams({client: 'gtx', sl: fromLang, tl: toLang, dt: 't'}).toString();
    const body = new URLSearchParams();
    for (const text of texts) body.append('q', text);
    const {responseBody} = await fetchGoogleResponse(url, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'},
        body: body.toString(),
    }, deadlineAt, signal, attemptTimeoutMs, priority);
    try {
        const result: unknown = JSON.parse(responseBody);
        // auto 源语言时服务端可返回 [译文, 检测语言]，显式源语言时返回字符串。
        return requireGoogleTexts(Array.isArray(result) ? result.map(item => Array.isArray(item) ? item[0] : item) : result, texts.length);
    } catch (error) {
        throw createGoogleParseError(new Error('返回格式或译文数量异常'), responseBody);
    }
}

async function executeGoogleTexts(texts: readonly string[], fromLang: string, toLang: string, signal: AbortSignal,
    deadline = Date.now() + GOOGLE_TRANSLATE_TOTAL_TIMEOUT_MS, imageContext: ImageContextInput = false,
    preferHtml = false, priority?: TranslationRequestPriority): Promise<string[]> {
    const attemptTimeoutMs = import.meta.env.BROWSER !== 'userscript' && imageContext
        ? GOOGLE_IMAGE_ATTEMPT_TIMEOUT_MS
        : GOOGLE_TRANSLATE_ATTEMPT_TIMEOUT_MS;
    const providers: GoogleProvider[] = [
        {name: '浏览器批量接口', endpoint: GOOGLE_TRANSLATE_HTML_URL, baseWeight: 1.2,
            translate: timeout => translateGoogleHtml(texts, fromLang, toLang, timeout, signal, imageContext, priority)},
        {name: '网页批量接口', endpoint: GOOGLE_TRANSLATE_LIST_URL, baseWeight: 1,
            translate: timeout => translateGoogleList(texts, fromLang, toLang, timeout, signal, attemptTimeoutMs, priority)},
        ...GOOGLE_TRANSLATE_BATCH_URLS.map((endpoint, index) => ({
            name: index === 0 ? '主网页 RPC' : '备用网页 RPC', endpoint, baseWeight: index === 0 ? 0.8 : 0.7,
            translate: (timeout: number) => translateGoogleBatch(endpoint, texts, fromLang, toLang, timeout, signal, attemptTimeoutMs, priority),
        })),
    ];
    const failures: string[] = [];
    const failureStatuses: Array<number | undefined> = [];
    const structuralFailures: boolean[] = [];
    const rateLimitRetries = new Map<string, number>();
    const GOOGLE_MAX_EXPLICIT_429_RETRIES = 2;
    const GOOGLE_MAX_BACKOFF_429_RETRIES = 3;
    const ranked = prioritizeGoogleProviders(providers, ++googleSelectionSequence % GOOGLE_EXPLORATION_INTERVAL === 0);
    // 只有 HTML 入口消费同图邻文；先尝试它，仍尊重共享冷却和限流，再沿原排序回退。
    if (import.meta.env.BROWSER !== 'userscript' && imageContext) {
        ranked.sort((a, b) => Number(b.endpoint === GOOGLE_TRANSLATE_HTML_URL) - Number(a.endpoint === GOOGLE_TRANSLATE_HTML_URL));
    } else if (preferHtml) {
        const now = Date.now();
        ranked.sort((a, b) => {
            const stateA = getEndpointHealth(a.endpoint), stateB = getEndpointHealth(b.endpoint);
            const unavailableA = stateA.retryAt > now || stateA.probing;
            const unavailableB = stateB.retryAt > now || stateB.probing;
            return Number(unavailableA) - Number(unavailableB)
                || Number(b.endpoint === GOOGLE_TRANSLATE_HTML_URL) - Number(a.endpoint === GOOGLE_TRANSLATE_HTML_URL);
        });
    }
    for (let index = 0; index < ranked.length; index++) {
        const provider = ranked[index]!;
        if (signal.aborted) throw abortErrorFromSignal(signal);
        const health = getEndpointHealth(provider.endpoint);
        if (health.retryAt > Date.now() || health.probing) {
            failures.push(`${provider.name}: 入口暂时冷却`);
            failureStatuses.push(health.statusCode);
            structuralFailures.push(false);
            continue;
        }
        const remainingTime = deadline - Date.now();
        if (remainingTime <= 0) break;
        const version = health.version;
        const recovering = health.retryAt > 0;
        if (recovering) health.probing = true;
        const startedAt = Date.now();
        health.lastAttemptAt = startedAt;
        health.active += 1;
        try {
            const result = await provider.translate(deadline);
            if (signal.aborted) throw abortErrorFromSignal(signal);
            if (Date.now() >= deadline) throw googleRequestDeadlineError();
            // 较早的在途成功不能清掉后来请求记录的故障。
            if (health.version === version) {
                health.performance = observeFreeProviderPerformance(health.performance, true, Date.now() - startedAt, Date.now());
                health.observations += 1;
                health.retryAt = 0;
                health.failures = 0;
                health.statusCode = undefined;
            }
            return result;
        } catch (error) {
            if (signal.aborted) throw abortErrorFromSignal(signal);
            if ((error as {googleQueueError?: boolean}).googleQueueError) throw error;
            const statusCode = (error as {statusCode?: number}).statusCode;
            const xsrfRejected = (error as {googleXsrfRejected?: boolean}).googleXsrfRejected;
            if (statusCode === 429) {
                // 429 属于所有 Google 入口共享的访问限制，不能立即换域名继续请求。
                // gate 在真实 HTTP 时记录恢复时间；显式短 Retry-After 最多重试 2 次，无 Retry-After 沿 gate 指数退避最多 3 次。
                const retries = rateLimitRetries.get(provider.endpoint) ?? 0;
                const retryAfterMs = (error as {retryAfterMs?: unknown}).retryAfterMs;
                const maxRetries = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
                    ? GOOGLE_MAX_EXPLICIT_429_RETRIES
                    : GOOGLE_MAX_BACKOFF_429_RETRIES;
                if (retries < maxRetries) {
                    rateLimitRetries.set(provider.endpoint, retries + 1);
                    index -= 1;
                    continue;
                }
                failures.push(`${provider.name}: ${getErrorMessage(error)}`);
                failureStatuses.push(statusCode);
                structuralFailures.push(false);
                break;
            }
            // 参数、语言或过大输入错误属于这次请求，不应淘汰正常接口。
            // 合批结构异常可能只影响多项响应，允许 broker 随后逐段恢复；单项与网络故障仍冷却。
            if (!(texts.length > 1 && isNativeBatchResponseError(error))
                && (xsrfRejected || ![400, 413, 415, 422].includes(statusCode ?? 0))) {
                const failureCount = health.failures + 1;
                const blocked = xsrfRejected || statusCode === 403;
                const cooldown = blocked ? GOOGLE_BLOCKED_COOLDOWN_MS
                    : Math.min(GOOGLE_BLOCKED_COOLDOWN_MS, GOOGLE_FAILURE_COOLDOWN_MS * 2 ** Math.min(failureCount - 1, 4));
                health.performance = observeFreeProviderPerformance(health.performance, false, Date.now() - startedAt, Date.now());
                health.observations += 1;
                health.retryAt = Date.now() + cooldown;
                health.failures = failureCount;
                health.version += 1;
                health.statusCode = statusCode;
            }
            failures.push(`${provider.name}: ${getErrorMessage(error)}`);
            failureStatuses.push(statusCode);
            structuralFailures.push(isNativeBatchResponseError(error));
        } finally {
            health.active -= 1;
            if (recovering) health.probing = false;
        }
    }
    const summary = failures.length > 0 ? failures.join('；') : '总请求时间已耗尽';
    const aggregateMessage = `谷歌翻译所有匿名接口均失败：${summary}`;
    const aggregate = structuralFailures.length > 0 && structuralFailures.every(Boolean)
        ? new NativeBatchResponseError(aggregateMessage) : new Error(aggregateMessage);
    const firstStatus = failureStatuses[0];
    const requestErrors = new Set([400, 404, 413, 415, 422]);
    if (firstStatus !== undefined && failureStatuses.every(status => status === firstStatus
        || (requestErrors.has(firstStatus) && status !== undefined && requestErrors.has(status)))) {
        Object.assign(aggregate, {statusCode: firstStatus});
    }
    throw aggregate;
}

type PendingGoogleText = {
    text: string; escapedCharacters: number; fromLang: string; toLang: string; pairKey: string; signal: AbortSignal; deadlineAt: number;
    lease?: TranslationRequestLease; priority?: TranslationRequestPriority;
    settled: boolean; resolve: (text: string) => void; reject: (error: unknown) => void;
    removeAbortListener: () => void; cancelBatch?: () => void;
};
const pendingTexts = new Set<PendingGoogleText>();
const pendingPairStats = new Map<string, {count: number; characters: number}>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushTimerDelay = Infinity;

function scheduleFlush(delayMs: number): void {
    if (pendingTexts.size === 0) return;
    if (flushTimer !== undefined && flushTimerDelay <= delayMs) return;
    clearTimeout(flushTimer);
    flushTimerDelay = delayMs;
    flushTimer = setTimeout(flushGoogleTexts, delayMs);
}

function settleGoogleText(task: PendingGoogleText, result: string | Error, failed: boolean): void {
    if (task.settled) return;
    task.settled = true;
    task.removeAbortListener();
    // 排队取消立即摘除原文并回收最后一个收集计时器，不等下一次 flush 才释放。
    if (pendingTexts.delete(task)) {
        const stat = pendingPairStats.get(task.pairKey)!;
        stat.count -= 1;
        stat.characters -= task.escapedCharacters;
        if (stat.count <= 0) pendingPairStats.delete(task.pairKey);
        if (pendingTexts.size === 0) {
            clearTimeout(flushTimer);
            flushTimer = undefined;
            flushTimerDelay = Infinity;
        }
    }
    if (failed) task.reject(result);
    else task.resolve(result as string);
}

function dispatchGoogleBatch(tasks: PendingGoogleText[]): void {
    const controller = new AbortController();
    for (const task of tasks) task.cancelBatch = () => {
        // 独立调用者取消只移除自身；全部调用者离开后才终止共享网络请求。
        if (tasks.every(item => item.settled)) controller.abort();
    };
    const batchPriority: TranslationRequestPriority = tasks.some(task => task.priority === 'interactive') ? 'interactive' : 'batch';
    const transport = executeGoogleTexts(tasks.map(task => task.text), tasks[0]!.fromLang, tasks[0]!.toLang, controller.signal,
        Math.max(...tasks.map(task => task.deadlineAt)), false, false, batchPriority);
    // 同一 owner 的数组槽共享租约，只登记一次；不同 owner 各自保留外层及免费池许可。
    for (const lease of new Set(tasks.map(task => task.lease))) lease?.holdUntil(transport);
    void transport.then(results => tasks.forEach((task, index) => settleGoogleText(task, results[index]!, false)),
            error => tasks.forEach(task => settleGoogleText(task, error, true)));
}

function flushGoogleTexts(): void {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    flushTimerDelay = Infinity;
    const tasks = [...pendingTexts];
    pendingTexts.clear();
    pendingPairStats.clear();
    const groups = new Map<string, {tasks: PendingGoogleText[]; characters: number}>();
    for (const task of tasks) {
        let group = groups.get(task.pairKey);
        const characters = task.escapedCharacters;
        if (group && (group.tasks.length >= GOOGLE_BATCH_MAX_ITEMS || group.characters + characters > GOOGLE_BATCH_MAX_CHARACTERS)) {
            dispatchGoogleBatch(group.tasks);
            group = undefined;
        }
        if (!group) {
            group = {tasks: [], characters: 0};
            groups.set(task.pairKey, group);
        }
        group.tasks.push(task);
        group.characters += characters;
    }
    for (const group of groups.values()) dispatchGoogleBatch(group.tasks);
}

function enqueueGoogleText(
    text: string, fromLang: string, toLang: string, signal: AbortSignal,
    subscribeAbort: (callback: VoidFunction) => VoidFunction, deadlineAt: number,
    lease?: TranslationRequestLease, priority?: TranslationRequestPriority,
): Promise<string> {
    if (signal?.aborted) return Promise.reject(abortErrorFromSignal(signal));
    if (!hasTranslationContent(text)) return Promise.resolve(text);
    const escapedCharacters = escapeGoogleText(text).length + 11;
    const pairKey = `${fromLang}\u0000${toLang}`;
    return new Promise((resolve, reject) => {
        const task: PendingGoogleText = {text, escapedCharacters, fromLang, toLang, pairKey, signal, deadlineAt, lease, priority,
            settled: false, resolve, reject, removeAbortListener: subscribeAbort(() => {
                settleGoogleText(task, abortErrorFromSignal(signal), true);
                task.cancelBatch?.();
            })};
        pendingTexts.add(task);
        let stat = pendingPairStats.get(pairKey);
        if (!stat) {
            stat = {count: 0, characters: 0};
            pendingPairStats.set(pairKey, stat);
        }
        stat.count += 1;
        stat.characters += escapedCharacters;
        if (stat.count >= GOOGLE_BATCH_MAX_ITEMS || stat.characters >= GOOGLE_BATCH_MAX_CHARACTERS) flushGoogleTexts();
        else scheduleFlush(GOOGLE_BATCH_WINDOW_MS);
    });
}

function normalizeGoogleTimeoutMs(requestTimeoutMs?: number, maxTimeoutMs = FREE_TRANSLATION_TOTAL_TIMEOUT_MS): number {
    return typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs)
        ? Math.min(maxTimeoutMs, Math.max(0, requestTimeoutMs)) : GOOGLE_TRANSLATE_TOTAL_TIMEOUT_MS;
}

/** 上层已限定组大小并保留纯空白槽；本入口只复用原端点排序/超时，不共享在途请求或信号。 */
export function translateGoogleOwnerTexts(
    texts: readonly string[], fromLang: string, toLang: string, signal: AbortSignal, lease?: TranslationRequestLease,
    requestTimeoutMs?: number, priority?: TranslationRequestPriority,
): Promise<string[]> {
    const transport = executeGoogleTexts([...texts], googleLanguage(fromLang), googleLanguage(toLang), signal,
        Date.now() + normalizeGoogleTimeoutMs(requestTimeoutMs), false, false, priority);
    lease?.holdUntil(transport);
    return transport;
}

export async function translateGoogleTexts(texts: readonly string[], fromLang: string, toLang: string, signal?: AbortSignal,
    requestTimeoutMs?: number, enableNativeBatch = true, lease?: TranslationRequestLease, imageContext: ImageContextInput = false,
    priority?: TranslationRequestPriority): Promise<string[]> {
    const timeoutMs = normalizeGoogleTimeoutMs(
        requestTimeoutMs,
        import.meta.env.BROWSER !== 'userscript' && imageContext ? GOOGLE_IMAGE_TOTAL_TIMEOUT_MS : FREE_TRANSLATION_TOTAL_TIMEOUT_MS,
    );
    if (timeoutMs <= 0 && !signal?.aborted) throw new Error('谷歌翻译请求超时：总请求时间已耗尽');
    texts = [...texts];
    const controller = new AbortController();
    const abortCallbacks = new Set<VoidFunction>();
    const cancelTasks = () => { for (const callback of [...abortCallbacks]) callback(); };
    controller.signal.addEventListener('abort', cancelTasks, {once: true});
    const subscribeAbort = (callback: VoidFunction): VoidFunction => {
        abortCallbacks.add(callback);
        return () => { abortCallbacks.delete(callback); };
    };
    const onAbort = () => controller.abort(signal?.reason);
    const deadlineAt = Date.now() + timeoutMs;
    const timer = setTimeout(() => controller.abort(new Error('谷歌翻译请求超时：总请求时间已耗尽')), timeoutMs);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, {once: true});
    try {
        if (import.meta.env.BROWSER !== 'userscript' && imageContext && enableNativeBatch) {
            if (controller.signal.aborted) throw abortErrorFromSignal(controller.signal);
            // 同图邻文不进入全局收集窗；每批独占原始顺序，仍共享限流、截止时间和真实传输租约。
            const groups: string[][] = [];
            let group: string[] = [], characters = 0;
            for (const text of texts) {
                const size = escapeGoogleText(text).length + 64;
                if (group.length && (group.length === GOOGLE_BATCH_MAX_ITEMS || characters + size > GOOGLE_BATCH_MAX_CHARACTERS)) {
                    groups.push(group); group = []; characters = 0;
                }
                group.push(text); characters += size;
            }
            if (group.length) groups.push(group);
            const labelSlots = imageContext === true ? undefined : new Set(imageContext);
            let offset = 0;
            return (await Promise.all(groups.map(items => {
                const groupContext = labelSlots ? items.flatMap((_, index) => labelSlots.has(offset + index) ? [index] : []) : true;
                offset += items.length;
                const transport = executeGoogleTexts(items, googleLanguage(fromLang), googleLanguage(toLang), controller.signal, deadlineAt, groupContext, false, priority);
                lease?.holdUntil(transport);
                return new Promise<string[]>((resolve, reject) => {
                    const remove = subscribeAbort(() => reject(abortErrorFromSignal(controller.signal)));
                    void transport.then(value => {remove(); resolve(value);}, error => {remove(); reject(error);});
                });
            }))).flat();
        }
        if (!enableNativeBatch || (texts.length === 1 && priority === 'interactive')) {
            // 共享 HTTP 限流仍有效；关闭收集窗或 interactive 单条直通避免 120ms 空等，完整结果才交给调用方。
            if (controller.signal.aborted) throw abortErrorFromSignal(controller.signal);
            const translated = [...texts];
            const entries = texts.flatMap((text, index) => hasTranslationContent(text) ? [{index, text}] : []);
            let nextIndex = 0;
            const worker = async (): Promise<void> => {
                while (nextIndex < entries.length) {
                    const entry = entries[nextIndex++]!;
                    const transport = executeGoogleTexts([entry.text], googleLanguage(fromLang), googleLanguage(toLang), controller.signal, deadlineAt, false, true, priority);
                    lease?.holdUntil(transport);
                    const single = await new Promise<string[]>((resolve, reject) => {
                        const remove = subscribeAbort(() => reject(abortErrorFromSignal(controller.signal)));
                        void transport.then(value => {remove(); resolve(value);}, error => {remove(); reject(error);});
                    });
                    translated[entry.index] = single[0]!;
                }
            };
            await Promise.all(Array.from({length: Math.min(2, entries.length)}, () => worker()));
            return translated;
        }
        const requests = texts.map(text => enqueueGoogleText(text, googleLanguage(fromLang), googleLanguage(toLang),
            controller.signal, subscribeAbort, deadlineAt, lease, priority));
        // 显式多条批次跳过 120ms 空等，通过 0ms 宏任务合并同 tick 调用后立即进入有序 HTTP 队列。
        if (texts.length >= 2) scheduleFlush(GOOGLE_BATCH_EXPLICIT_WINDOW_MS);
        return await Promise.all(requests);
    } catch (error) {
        controller.abort(error);
        throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        controller.signal.removeEventListener('abort', cancelTasks);
    }
}

export async function translateGoogleText(text: string, fromLang: string, toLang: string, signal?: AbortSignal,
    enableNativeBatch = true, requestTimeoutMs?: number, lease?: TranslationRequestLease,
    priority?: TranslationRequestPriority): Promise<string> {
    return (await translateGoogleTexts([text], fromLang, toLang, signal, requestTimeoutMs, enableNativeBatch, lease, false, priority))[0]!;
}

async function google(message: TranslationProviderRequest) {
    const {sourceLanguage, targetLanguage} = getTranslationProviderLanguages(message);
    const current = requireTranslationProviderConfig(message);
    const enableNativeBatch = message.enableNativeBatch
        ?? isNativeTranslationBatchEnabled('google', current.nativeBatchTranslationEnabled);
    const texts = typeof message.origin === 'string' ? [message.origin] : message.origin;
    const imageContext = import.meta.env.BROWSER !== 'userscript' && isImageTextBatch(message)
        && (getImageLabelSlots(message) ?? true);
    const results = await translateGoogleTexts(texts, sourceLanguage, targetLanguage, message.abortSignal, message.requestTimeoutMs,
        enableNativeBatch, getTranslationRequestScheduler(message)?.lease, imageContext, message.priority);
    return typeof message.origin === 'string' ? results[0]! : results;
}

export default google;
