/**
 * @file src/features/image-translation/background/pixivImageReferrer.ts
 * 文件职责：让已获页面短期授权的 Pixiv、MangaLib 等防盗链图片读取携带其真实站点来源，处理图片 CDN 的防盗链要求。
 * 主要内容：Pixiv 作品页与 MangaLib 官方图片 CDN 预置 Referer；其他公网 HTTPS 页面仅在图片服务器返回 403 时回退一次仅源站 Referer；串行临时 session rule 精确绑定图片 URL 与本扩展发起者，结束即移除，同一规则编号在下次执行前清理。
 * 模块边界：调用前必须通过当前 DOM 图片授权；不更改宿主请求，不附带 Cookie，不修改响应/CORS，不绕过登录付费限制；网络读取和字节验证仍属于 Offscreen。
 */
import type {DeclarativeNetRequest} from 'webextension-polyfill';
import {normalizeRemoteImageUrl} from '../core/remoteImage';

const RULE_ID = 2_001_460;
const MANGALIB_IMAGE_HOST_PATTERN = /(?:^|\.)(?:cdnlibs\.org|imglib\.info|cdnrulib\.link|imgslib\.link|mixlib\.me|mangalib\.me)$/u;
type RulesPort = Pick<typeof browser.declarativeNetRequest, 'updateSessionRules'>;
type SessionRule = DeclarativeNetRequest.Rule;
let tail: Promise<unknown> = Promise.resolve();

function getRulesPort(api?: RulesPort): RulesPort | undefined {
    return api ?? (globalThis as {browser?: {declarativeNetRequest?: RulesPort}}).browser?.declarativeNetRequest;
}

export function isPixivImageReferrerEligible(source: string, documentUrl?: string): boolean {
    try {
        const page = new URL(documentUrl || 'about:blank'), image = new URL(source);
        return page.protocol === 'https:' && ['pixiv.net','www.pixiv.net'].includes(page.hostname)
            && /^\/(?:[a-z]{2}\/)?artworks\/\d+\/?$/.test(page.pathname)
            && image.protocol === 'https:' && image.hostname === 'i.pximg.net' && !image.port && !image.username && !image.password;
    } catch {
        /* 非 Pixiv 请求沿用原有读取；来源授权与 URL 策略已经在调用方验证。 */
        return false;
    }
}

export function isMangaLibImageReferrerEligible(source: string, documentUrl?: string): boolean {
    try {
        const page = new URL(documentUrl || 'about:blank'), image = new URL(source);
        return page.protocol === 'https:' && !page.port && !page.username && !page.password
            && page.hostname === 'mangalib.me'
            && image.protocol === 'https:' && !image.port && !image.username && !image.password
            && MANGALIB_IMAGE_HOST_PATTERN.test(image.hostname);
    } catch {
        /* 非 MangaLib 请求沿用原有读取；来源授权与 URL 策略已经在调用方验证。 */
        return false;
    }
}

export function resolveImageReferrer(source: string, documentUrl?: string): string | null {
    if (isPixivImageReferrerEligible(source, documentUrl)) return 'https://www.pixiv.net/';
    if (isMangaLibImageReferrerEligible(source, documentUrl)) return 'https://mangalib.me/';
    return null;
}

export function isImageReferrerEligible(source: string, documentUrl?: string): boolean {
    return resolveImageReferrer(source, documentUrl) !== null;
}

export function resolveFallbackImageReferrer(source: string, documentUrl?: string): string | null {
    if (!documentUrl) return null;
    try {
        normalizeRemoteImageUrl(source);
        const normalizedPage = normalizeRemoteImageUrl(documentUrl);
        return `${new URL(normalizedPage).origin}/`;
    } catch {
        /* 非公网 HTTPS 来源或图片地址不安装通用 Referer 规则。 */
        return null;
    }
}

export function isRemoteImageForbiddenError(error: unknown): boolean {
    return error instanceof Error && error.message === '图片服务器返回 403';
}

export function canUseImageReferrer(api?: RulesPort): boolean {
    return typeof getRulesPort(api)?.updateSessionRules === 'function';
}

function createReferrerAbortError(): Error {
    const error = new Error('图片读取已取消');
    error.name = 'AbortError';
    return error;
}

function withSessionImageReferrer<T>(
    source: string,
    referrer: string | null,
    operation: () => Promise<T>,
    api?: RulesPort,
    extensionId?: string,
    signal?: AbortSignal,
): Promise<T> {
    if (signal?.aborted) return Promise.reject(createReferrerAbortError());
    if (!referrer) return operation();
    const port = getRulesPort(api);
    if (typeof port?.updateSessionRules !== 'function') return operation();
    const id = extensionId ?? new URL(browser.runtime.getURL('')).hostname;
    const normalizedSource = normalizeRemoteImageUrl(source);
    const rule: SessionRule = {
        id: RULE_ID,
        priority: 1,
        action: {type: 'modifyHeaders', requestHeaders: [{header: 'Referer', operation: 'set', value: referrer}]},
        condition: {
            regexFilter: `^${normalizedSource.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
            initiatorDomains: [id],
            resourceTypes: ['xmlhttprequest'],
        },
    };
    const result = tail.then(async () => {
        if (signal?.aborted) throw createReferrerAbortError();
        await port.updateSessionRules({removeRuleIds: [RULE_ID], addRules: [rule]});
        try {
            if (signal?.aborted) throw createReferrerAbortError();
            return await operation();
        } finally {
            await port.updateSessionRules({removeRuleIds: [RULE_ID]}).catch(() => undefined);
        }
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
}

export function withPixivImageReferrer<T>(source: string, documentUrl: string | undefined, operation: () => Promise<T>,
    api?: RulesPort, extensionId?: string, signal?: AbortSignal): Promise<T> {
    return withSessionImageReferrer(
        source,
        isPixivImageReferrerEligible(source, documentUrl) ? 'https://www.pixiv.net/' : null,
        operation,
        api,
        extensionId,
        signal,
    );
}

export function withImageReferrer<T>(source: string, documentUrl: string | undefined, operation: () => Promise<T>,
    api?: RulesPort, extensionId?: string, signal?: AbortSignal): Promise<T> {
    return withSessionImageReferrer(
        source,
        resolveImageReferrer(source, documentUrl),
        operation,
        api,
        extensionId,
        signal,
    );
}

export function withFallbackImageReferrer<T>(source: string, documentUrl: string | undefined, operation: () => Promise<T>,
    api?: RulesPort, extensionId?: string, signal?: AbortSignal): Promise<T> {
    return withSessionImageReferrer(
        source,
        resolveFallbackImageReferrer(source, documentUrl),
        operation,
        api,
        extensionId,
        signal,
    );
}
