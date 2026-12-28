/**
 * @file src/features/full-page-translation/embeddedFrames.ts
 * 文件职责：限定 OMG! Ubuntu 评论、Kaggle 笔记本、Hugging Face Spaces 正文与 YouTube 直播聊天受限子 frame 的来源配对和消息形状。
 * 主要内容：验证精确 HTTPS 来源、文章/Space/同源观看页关联与有限会话请求，拒绝其他 iframe 借用顶层翻译。
 * 模块边界：只处理纯 URL 和消息值；后台负责校验浏览器 sender，content 负责生命周期与翻译。
 */
import {parseQQMailFrameRequest} from './qqMailFrames';
import type {PageTranslationInvocation} from './public';

export const EMBEDDED_FRAME_REQUEST = 'embeddedFrameRequest' as const;
export const EMBEDDED_FRAME_COMMAND = 'embeddedFrameCommand' as const;
export const EMBEDDED_FRAME_CHANGED = 'embeddedFrameChanged' as const;
export const EMBEDDED_FRAME_REFRESH = 'embeddedFrameRefresh' as const;
export const IFRAME_COORDINATION_STATE_QUERY = 'iframeCoordinationStateQuery' as const;
export const IFRAME_COORDINATION_BROADCAST = 'iframeCoordinationBroadcast' as const;

export const MIN_ELIGIBLE_FRAME_DIMENSIONS = Object.freeze({width: 120, height: 60});

export type EmbeddedFrameExclusionReason =
    | 'invalid-url'
    | 'opaque-origin'
    | 'sandboxed-opaque'
    | 'ad-frame'
    | 'payment-frame'
    | 'tiny-decorative'
    | 'not-opted-in'
    | 'cross-origin'
    | 'hidden-frame'
    | 'sensitive-form'
    | 'site-disabled';

export type EmbeddedFrameEligibilityMode = 'curated' | 'opt-in' | 'same-origin';

export type EmbeddedFrameEligibilityDecision =
    | {eligible: true; mode: EmbeddedFrameEligibilityMode}
    | {eligible: false; reason: EmbeddedFrameExclusionReason};

export interface EmbeddedFrameEligibilityInput {
    topUrl: unknown;
    frameUrl: unknown;
    optIn?: boolean;
    frameOrigin?: string | null;
    sandboxTokens?: readonly string[] | string | null;
    dimensions?: {width: number; height: number} | null;
    frameName?: string | null;
    frameTitle?: string | null;
    ariaHidden?: boolean;
}

const AD_FRAME_HOST_SUFFIXES = [
    'doubleclick.net',
    'googlesyndication.com',
    'googleadservices.com',
    'adnxs.com',
    'amazon-adsystem.com',
    'taboola.com',
    'outbrain.com',
    'criteo.com',
    'pubmatic.com',
    'rubiconproject.com',
    'openx.net',
    'adsafeprotected.com',
] as const;

const PAYMENT_FRAME_HOST_SUFFIXES = [
    'stripe.com',
    'paypal.com',
    'paypalobjects.com',
    'braintreegateway.com',
    'adyen.com',
    'pay.google.com',
    'applepay.cdn-apple.com',
    'razorpay.com',
    'alipay.com',
    'pay.weixin.qq.com',
    'squarecdn.com',
    'squareup.com',
    'hcaptcha.com',
    'recaptcha.net',
    'challenges.cloudflare.com',
] as const;

const AD_HOST_PREFIX_RE = /^(?:ads|adservice|adserver)\./iu;
const AD_PATH_RE = /\/(?:pagead|gampad|ads\/iframe)(?:\/|$)/iu;
const AD_METADATA_RE = /\b(?:google_ads_iframe\w*|aswift_\d+|advertisement)\b/iu;
const PAYMENT_METADATA_RE = /\b(?:stripe|paypal|payment|checkout|card number|credit card|cvv|3ds)\b/iu;

const SPA_EMBEDDED_TOP_ORIGINS: ReadonlySet<string> = new Set([
    'https://huggingface.co',
    'https://www.youtube.com',
]);

export type EmbeddedFrameAction = 'state' | 'toggle';
export interface EmbeddedFrameRequest {
    type: typeof EMBEDDED_FRAME_REQUEST;
    action: EmbeddedFrameAction;
    invocation?: PageTranslationInvocation;
}

function httpsURL(value: unknown): URL | null {
    if (typeof value !== 'string') return null;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : null;
    } catch { return null; }
}

function isOmgArticle(url: URL): boolean {
    return (url.hostname === 'www.omgubuntu.co.uk' || url.hostname === 'omgubuntu.co.uk') &&
        /^\/\d{4}\/\d{2}\/[^/]+\/?$/u.test(url.pathname);
}

function isKaggleNotebook(url: URL): boolean {
    return url.hostname === 'www.kaggle.com' && /^\/code\/[^/]+\/[^/]+\/?$/u.test(url.pathname);
}

/** 只接受可直接映射至官方子域的 Space 标识，拒绝文件页、讨论页及其他 Space。 */
function huggingFaceSpaceHost(url: URL): string | null {
    if (url.hostname !== 'huggingface.co') return null;
    const match = /^\/spaces\/([a-z\d]+(?:-[a-z\d]+)*)\/([a-z\d]+(?:-[a-z\d]+)*)\/?$/iu.exec(url.pathname);
    return match ? `${match[1]}-${match[2]}.hf.space`.toLowerCase() : null;
}

/** 仅接受桌面主站 www.youtube.com 的 /watch 与 /live/<id> 观看页作为直播聊天顶层来源。 */
function isYouTubeLiveChatTop(url: URL): boolean {
    return url.hostname === 'www.youtube.com' &&
        (url.pathname === '/watch' || /^\/live\/[\w-]+\/?$/u.test(url.pathname));
}

function isYouTubeLiveChatFrame(url: URL): boolean {
    return url.hostname === 'www.youtube.com' &&
        (url.pathname === '/live_chat' || url.pathname === '/live_chat_replay');
}

export function isSupportedEmbeddedTopUrl(value: unknown): value is string {
    const url = httpsURL(value);
    return Boolean(url && (isOmgArticle(url) || isKaggleNotebook(url) || huggingFaceSpaceHost(url) || isYouTubeLiveChatTop(url)));
}

/** 判定顶层页面是否需要挂载受限子 frame 桥接（含 Hugging Face / YouTube SPA 软导航源）。 */
export function shouldInstallEmbeddedTopFrameBridge(value: unknown): boolean {
    const url = httpsURL(value);
    return Boolean(url && (isSupportedEmbeddedTopUrl(url.href) || SPA_EMBEDDED_TOP_ORIGINS.has(url.origin)));
}

export function isSupportedEmbeddedFrameUrl(value: unknown): value is string {
    const url = httpsURL(value);
    return Boolean(url && (
        url.hostname === 'disqus.com' && url.pathname === '/embed/comments/' && url.searchParams.get('f') === 'omgubuntu' ||
        url.hostname === 'www.kaggleusercontent.com' && /^\/kf\/[^/]+\/[^/]+\/__results__\.html$/u.test(url.pathname) ||
        /^[a-z\d]+(?:-[a-z\d]+)*(?:\.static)?\.hf\.space$/u.test(url.hostname) ||
        isYouTubeLiveChatFrame(url)
    ));
}

export function isSupportedEmbeddedFramePair(topValue: unknown, frameValue: unknown): boolean {
    const top = httpsURL(topValue);
    const frame = httpsURL(frameValue);
    if (!top || !frame || !isSupportedEmbeddedTopUrl(top.href) || !isSupportedEmbeddedFrameUrl(frame.href)) return false;
    if (isOmgArticle(top)) {
        if (frame.hostname !== 'disqus.com') return false;
        const article = httpsURL(frame.searchParams.get('t_u'));
        if (!article) return false;
        article.hash = '';
        top.hash = '';
        return article.href === top.href;
    }
    const spaceHost = huggingFaceSpaceHost(top);
    if (spaceHost) return frame.hostname === spaceHost || frame.hostname === spaceHost.replace(/\.hf\.space$/u, '.static.hf.space');
    if (isYouTubeLiveChatTop(top)) return isYouTubeLiveChatFrame(frame);
    return isKaggleNotebook(top) && frame.hostname === 'www.kaggleusercontent.com';
}

export function parseEmbeddedFrameRequest(value: unknown): EmbeddedFrameRequest | null {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (value as {type?: unknown}).type !== EMBEDDED_FRAME_REQUEST) return null;
    const parsed = parseQQMailFrameRequest({...value, type: 'qqMailFrameRequest'});
    return parsed ? {type: EMBEDDED_FRAME_REQUEST, action: parsed.action,
        ...(parsed.invocation ? {invocation: parsed.invocation} : {})} : null;
}

function hostMatchesSuffix(hostname: string, suffixes: readonly string[]): boolean {
    const lowered = hostname.toLowerCase();
    return suffixes.some(suffix => lowered === suffix || lowered.endsWith(`.${suffix}`));
}

function isAdFrame(url: URL, frameName?: string | null, frameTitle?: string | null): boolean {
    return hostMatchesSuffix(url.hostname, AD_FRAME_HOST_SUFFIXES)
        || AD_HOST_PREFIX_RE.test(url.hostname)
        || AD_PATH_RE.test(url.pathname)
        || AD_METADATA_RE.test(`${frameName ?? ''} ${frameTitle ?? ''}`);
}

function isPaymentFrame(url: URL, frameName?: string | null, frameTitle?: string | null): boolean {
    return hostMatchesSuffix(url.hostname, PAYMENT_FRAME_HOST_SUFFIXES)
        || PAYMENT_METADATA_RE.test(`${frameName ?? ''} ${frameTitle ?? ''}`);
}

function isTinyDecorativeFrame(dimensions?: {width: number; height: number} | null): boolean {
    if (!dimensions) return false;
    return !Number.isFinite(dimensions.width)
        || !Number.isFinite(dimensions.height)
        || dimensions.width < MIN_ELIGIBLE_FRAME_DIMENSIONS.width
        || dimensions.height < MIN_ELIGIBLE_FRAME_DIMENSIONS.height;
}

function hasSameOriginSandboxToken(sandboxTokens: readonly string[] | string): boolean {
    const rawTokens = typeof sandboxTokens === 'string'
        ? sandboxTokens.trim().split(/\s+/u)
        : sandboxTokens;
    return rawTokens.some(token => token.trim().toLowerCase() === 'allow-same-origin');
}

/** 综合精选白名单与可选通用 opt-in 策略判定子 frame 是否具备同标签页翻译协调资格，自动排除沙箱不透明源、广告、支付及微小装饰 frame。 */
export function resolveEmbeddedFrameEligibility(
    input: EmbeddedFrameEligibilityInput,
): EmbeddedFrameEligibilityDecision {
    if (isSupportedEmbeddedFramePair(input.topUrl, input.frameUrl)) {
        return {eligible: true, mode: 'curated'};
    }
    if (input.frameOrigin === 'null') {
        return {eligible: false, reason: 'opaque-origin'};
    }
    if (input.sandboxTokens !== undefined && input.sandboxTokens !== null && !hasSameOriginSandboxToken(input.sandboxTokens)) {
        return {eligible: false, reason: 'sandboxed-opaque'};
    }
    const top = httpsURL(input.topUrl);
    const frame = httpsURL(input.frameUrl);
    if (!top || !frame) {
        return {eligible: false, reason: 'invalid-url'};
    }
    if (isAdFrame(frame, input.frameName, input.frameTitle)) {
        return {eligible: false, reason: 'ad-frame'};
    }
    if (isPaymentFrame(frame, input.frameName, input.frameTitle)) {
        return {eligible: false, reason: 'payment-frame'};
    }
    if (input.ariaHidden === true || isTinyDecorativeFrame(input.dimensions)) {
        return {eligible: false, reason: 'tiny-decorative'};
    }
    if (input.optIn !== true) {
        return {eligible: false, reason: 'not-opted-in'};
    }
    return {eligible: true, mode: 'opt-in'};
}

export interface SameOriginIframeEligibilityInput {
    topUrl: unknown;
    frameUrl: unknown;
    frameOrigin?: string | null;
    sandboxTokens?: readonly string[] | string | null;
    dimensions?: {width: number; height: number} | null;
    frameName?: string | null;
    frameTitle?: string | null;
    ariaHidden?: boolean;
    hidden?: boolean;
    cssHidden?: boolean;
    hasSensitiveForm?: boolean;
    siteDisabled?: boolean;
}

const SENSITIVE_FORM_PATH_RE = /\/(?:login|log-in|signin|sign-in|signup|sign-up|oauth|sso|auth|authenticate|checkout|payment|payments|billing|card|pay|2fa|mfa|otp)(?:\/|$|\?)/iu;
const SENSITIVE_FORM_METADATA_RE = /\b(?:login|log[- ]?in|sign[- ]?in|sign[- ]?up|oauth|sso|auth|password|passcode|otp|2fa|mfa|billing|payment|checkout|credit[- ]?card|card[- ]?number|cvv)\b/iu;

function httpOrHttpsURL(value: unknown): URL | null {
    if (typeof value !== 'string') return null;
    try {
        const url = new URL(value);
        return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null;
    } catch {
        return null;
    }
}

function isInheritingBlankFrameUrl(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const lowered = value.trim().toLowerCase();
    return lowered === 'about:blank' || lowered === 'about:srcdoc';
}

function isSensitiveFormFrame(url: URL | null, frameName?: string | null, frameTitle?: string | null): boolean {
    if (url && SENSITIVE_FORM_PATH_RE.test(url.pathname)) return true;
    return SENSITIVE_FORM_METADATA_RE.test(`${frameName ?? ''} ${frameTitle ?? ''}`);
}

/** 判定 iframe 地址与顶层页面是否为同源 HTTP(S) 或继承同源的 about:blank / about:srcdoc。 */
export function isSameOriginFrameUrl(topUrl: unknown, frameUrl: unknown): boolean {
    const top = httpOrHttpsURL(topUrl);
    if (!top) return false;
    if (isInheritingBlankFrameUrl(frameUrl)) return true;
    const frame = httpOrHttpsURL(frameUrl);
    return Boolean(frame && frame.origin === top.origin);
}

/** 判定可见同源 iframe 是否允许跟随顶层全文翻译；严格继承站点禁用规则并复用广告/支付/沙箱/尺寸/敏感表单过滤。 */
export function resolveSameOriginIframeEligibility(
    input: SameOriginIframeEligibilityInput,
): EmbeddedFrameEligibilityDecision {
    if (input.siteDisabled === true) {
        return {eligible: false, reason: 'site-disabled'};
    }
    if (input.frameOrigin === 'null') {
        return {eligible: false, reason: 'opaque-origin'};
    }
    if (input.sandboxTokens !== undefined && input.sandboxTokens !== null && !hasSameOriginSandboxToken(input.sandboxTokens)) {
        return {eligible: false, reason: 'sandboxed-opaque'};
    }
    const top = httpOrHttpsURL(input.topUrl);
    if (!top) {
        return {eligible: false, reason: 'invalid-url'};
    }
    const blankInheriting = isInheritingBlankFrameUrl(input.frameUrl);
    const frame = blankInheriting ? null : httpOrHttpsURL(input.frameUrl);
    if (!blankInheriting && !frame) {
        return {eligible: false, reason: 'invalid-url'};
    }
    if (frame && frame.origin !== top.origin) {
        return {eligible: false, reason: 'cross-origin'};
    }
    if (input.hidden === true || input.cssHidden === true || input.ariaHidden === true) {
        return {eligible: false, reason: 'hidden-frame'};
    }
    if (isTinyDecorativeFrame(input.dimensions)) {
        return {eligible: false, reason: 'tiny-decorative'};
    }
    if ((frame && isAdFrame(frame, input.frameName, input.frameTitle))
        || (!frame && AD_METADATA_RE.test(`${input.frameName ?? ''} ${input.frameTitle ?? ''}`))) {
        return {eligible: false, reason: 'ad-frame'};
    }
    if ((frame && isPaymentFrame(frame, input.frameName, input.frameTitle))
        || (!frame && PAYMENT_METADATA_RE.test(`${input.frameName ?? ''} ${input.frameTitle ?? ''}`))) {
        return {eligible: false, reason: 'payment-frame'};
    }
    if (input.hasSensitiveForm === true || isSensitiveFormFrame(frame, input.frameName, input.frameTitle)) {
        return {eligible: false, reason: 'sensitive-form'};
    }
    return {eligible: true, mode: 'same-origin'};
}
