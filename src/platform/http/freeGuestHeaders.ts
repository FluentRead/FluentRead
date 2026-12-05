/**
 * @file src/platform/http/freeGuestHeaders.ts
 * 文件职责：为需要匿名访客 Cookie 与固定来源头的官方免费翻译端点（有道 webtranslate、Mirai Translate）提供受限内存会话规则传输。
 * 主要内容：严格校验内部标记头、精确官方端点、POST 方法与令牌字符集，剥离内部头及调用方 Cookie/Authorization，在浏览器扩展后台通过串行 DNR 内存会话规则附加匿名 Cookie/Origin/Referer 并在结束后立即清理；支持在不可用环境中抛出带 freeGuestUnavailable 标记的错误供上游回退。
 * 模块边界：不获取或持久化任何访客令牌、不读取个人账户 Cookie 或用户配置；只消费 provider 显式传入的临时匿名值，普通网络请求原样透传。
 */
import type {DeclarativeNetRequest} from 'webextension-polyfill';
import {abortErrorFromSignal, cancelUnreadResponseBody, type RuntimeFetch} from './runtime';

export const YOUDAO_GUEST_HEADER = 'X-FluentRead-Youdao-Guest';
export const MIRAI_GUEST_HEADER = 'X-FluentRead-Mirai-Session';
export const FREE_GUEST_RULE_ID = 2_764_001;

type GuestSpec = {
    readonly header: string;
    readonly origin: string;
    readonly pathname: string;
    readonly referer: string;
    readonly requestOrigin: string;
    readonly formatCookie: (token: string) => string;
    readonly tokenPattern: RegExp;
    readonly errorMessage: string;
};

const GUEST_SPECS: readonly GuestSpec[] = [
    {
        header: YOUDAO_GUEST_HEADER,
        origin: 'https://dict.youdao.com',
        pathname: '/webtranslate',
        requestOrigin: 'https://fanyi.youdao.com',
        referer: 'https://fanyi.youdao.com/',
        formatCookie: token => `OUTFOX_SEARCH_USER_ID=${token}`,
        tokenPattern: /^[A-Za-z0-9._@-]{1,128}$/u,
        errorMessage: '当前运行环境无法发送有道网页匿名请求。',
    },
    {
        header: MIRAI_GUEST_HEADER,
        origin: 'https://trial.miraitranslate.com',
        pathname: '/trial/api/translate.php',
        requestOrigin: 'https://miraitranslate.com',
        referer: 'https://miraitranslate.com/trial/',
        formatCookie: token => `translate_session=${token}`,
        tokenPattern: /^[A-Za-z0-9%._~|+/=-]{1,4096}$/u,
        errorMessage: '当前运行环境无法发送 Mirai 匿名访客请求。',
    },
];

type GuestRulesPort = Pick<DeclarativeNetRequest.Static, 'updateSessionRules'>;

export interface FreeGuestRequest {
    readonly cookie: string;
    readonly origin: string;
    readonly referer: string;
    readonly headers: Headers;
    readonly errorMessage: string;
}

function guestUnavailable(message: string): Error {
    return Object.assign(new Error(message), {freeFailure: 'unavailable', freeGuestUnavailable: true});
}

export function isFreeGuestUnavailableError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as {freeGuestUnavailable?: unknown}).freeGuestUnavailable === true);
}

/** 内部头仅允许作用于固定官方端点，且剥离任何已有 Cookie 与 Authorization。 */
export function readFreeGuestRequest(url: string, method: string, headers: Headers): FreeGuestRequest | undefined {
    const matched = GUEST_SPECS.filter(spec => headers.get(spec.header) !== null);
    if (matched.length === 0) return undefined;
    if (matched.length > 1) throw guestUnavailable('匿名访客请求头冲突。');
    const spec = matched[0]!;
    const token = headers.get(spec.header)!;
    const target = new URL(url);
    if (target.origin !== spec.origin || target.pathname !== spec.pathname || target.username || target.password
        || target.hash || url.length > 1500 || method.toUpperCase() !== 'POST' || !spec.tokenPattern.test(token)) {
        throw guestUnavailable(spec.errorMessage);
    }
    const safeHeaders = new Headers(headers);
    safeHeaders.delete(spec.header);
    safeHeaders.delete('Cookie');
    safeHeaders.delete('Authorization');
    return {
        cookie: spec.formatCookie(token),
        origin: spec.requestOrigin,
        referer: spec.referer,
        headers: safeHeaders,
        errorMessage: spec.errorMessage,
    };
}

const FREE_GUEST_HEADER_NAMES: ReadonlySet<string> = new Set([
    YOUDAO_GUEST_HEADER.toLowerCase(),
    MIRAI_GUEST_HEADER.toLowerCase(),
]);

/** 不构造完整 Headers 实例即快速判断原始请求头是否携带任一内部访客标记，消除 99% 普通 HTTP 请求的额外分配。 */
export function hasAnyRawHeader(
    headersInit: HeadersInit | undefined,
    lowerNames: ReadonlySet<string>,
): boolean {
    if (!headersInit) return false;
    if (headersInit instanceof Headers) {
        for (const name of lowerNames) {
            if (headersInit.has(name)) return true;
        }
        return false;
    }
    if (Array.isArray(headersInit)) {
        return headersInit.some(([key]) => lowerNames.has(key.toLowerCase()));
    }
    for (const key in headersInit) {
        if (Object.prototype.hasOwnProperty.call(headersInit, key) && lowerNames.has(key.toLowerCase())) {
            return true;
        }
    }
    return false;
}

/** 仅在单次请求期间安装内存会话规则，不写入动态规则或浏览器 Cookie 存储。 */
export function createFreeGuestFetch(api: GuestRulesPort | undefined, extensionDomain: string, fetcher: RuntimeFetch): RuntimeFetch {
    let tail = api?.updateSessionRules
        ? api.updateSessionRules({removeRuleIds: [FREE_GUEST_RULE_ID], addRules: []}).catch(() => undefined)
        : Promise.resolve();
    return (input, init) => {
        const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
        if (!hasAnyRawHeader(rawHeaders, FREE_GUEST_HEADER_NAMES)) return fetcher(input, init);
        const url = input instanceof Request ? input.url : String(input);
        const headers = new Headers(rawHeaders);
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        let activeGuest: FreeGuestRequest;
        try { activeGuest = readFreeGuestRequest(url, method, headers)!; }
        catch (error) { return Promise.reject(error); }
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const checkAbort = () => { if (signal?.aborted) throw abortErrorFromSignal(signal); };
        let started = false;
        const request = tail.then(async () => {
            started = true;
            checkAbort();
            if (!api?.updateSessionRules) throw guestUnavailable(activeGuest.errorMessage);
            const rule: DeclarativeNetRequest.Rule = {
                id: FREE_GUEST_RULE_ID,
                priority: 1,
                action: {
                    type: 'modifyHeaders',
                    requestHeaders: [
                        {header: 'Cookie', operation: 'set', value: activeGuest.cookie},
                        {header: 'Origin', operation: 'set', value: activeGuest.origin},
                        {header: 'Referer', operation: 'set', value: activeGuest.referer},
                    ],
                },
                condition: {
                    regexFilter: `^${url.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`,
                    isUrlFilterCaseSensitive: true,
                    initiatorDomains: [extensionDomain],
                    requestMethods: ['post'],
                    resourceTypes: ['xmlhttprequest'],
                },
            };
            try { await api.updateSessionRules({removeRuleIds: [FREE_GUEST_RULE_ID], addRules: [rule]}); }
            catch { throw guestUnavailable(activeGuest.errorMessage); }
            let response: Response | undefined;
            try {
                checkAbort();
                response = await fetcher(input, {...init, headers: activeGuest.headers, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer'});
                return response;
            } finally {
                try { await api.updateSessionRules({removeRuleIds: [FREE_GUEST_RULE_ID], addRules: []}); }
                catch {
                    if (response) cancelUnreadResponseBody(response);
                    checkAbort();
                    throw guestUnavailable(activeGuest.errorMessage);
                }
            }
        });
        tail = request.then(() => undefined, () => undefined);
        if (!signal) return request;
        return new Promise<Response>((resolve, reject) => {
            const onAbort = () => { if (!started) reject(abortErrorFromSignal(signal)); };
            signal.addEventListener('abort', onAbort, {once: true});
            if (signal.aborted) onAbort();
            const cleanup = () => signal.removeEventListener('abort', onAbort);
            request.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
        });
    };
}
