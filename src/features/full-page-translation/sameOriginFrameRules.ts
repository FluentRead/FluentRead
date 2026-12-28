/**
 * @file src/features/full-page-translation/sameOriginFrameRules.ts
 * 文件职责：提供无循环依赖的 iframe 资格判定纯规则（广告、支付、沙箱、尺寸、敏感表单与同源校验），供 embeddedFrames.ts 与内容脚本同源协调器共用。
 * 主要内容：导出 MIN_ELIGIBLE_FRAME_DIMENSIONS、资格与排除原因类型、广告/支付/沙箱/尺寸辅助判定以及 isSameOriginFrameUrl 与 resolveSameOriginIframeEligibility。
 * 模块边界：零外部导入，不依赖 public.ts、qqMailFrames.ts、DOM 或浏览器 API，避免内容脚本产生循环依赖。
 */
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
export const AD_METADATA_RE = /\b(?:google_ads_iframe\w*|aswift_\d+|advertisement)\b/iu;
export const PAYMENT_METADATA_RE = /\b(?:stripe|paypal|payment|checkout|card number|credit card|cvv|3ds)\b/iu;
const SENSITIVE_FORM_PATH_RE = /\/(?:login|log-in|signin|sign-in|signup|sign-up|oauth|sso|auth|authenticate|checkout|payment|payments|billing|card|pay|2fa|mfa|otp)(?:\/|$|\?)/iu;
const SENSITIVE_FORM_METADATA_RE = /\b(?:login|log[- ]?in|sign[- ]?in|sign[- ]?up|oauth|sso|auth|password|passcode|otp|2fa|mfa|billing|payment|checkout|credit[- ]?card|card[- ]?number|cvv)\b/iu;

function hostMatchesSuffix(hostname: string, suffixes: readonly string[]): boolean {
    const lowered = hostname.toLowerCase();
    return suffixes.some(suffix => lowered === suffix || lowered.endsWith(`.${suffix}`));
}

export function isAdFrame(url: URL, frameName?: string | null, frameTitle?: string | null): boolean {
    return hostMatchesSuffix(url.hostname, AD_FRAME_HOST_SUFFIXES)
        || AD_HOST_PREFIX_RE.test(url.hostname)
        || AD_PATH_RE.test(url.pathname)
        || AD_METADATA_RE.test(`${frameName ?? ''} ${frameTitle ?? ''}`);
}

export function isPaymentFrame(url: URL, frameName?: string | null, frameTitle?: string | null): boolean {
    return hostMatchesSuffix(url.hostname, PAYMENT_FRAME_HOST_SUFFIXES)
        || PAYMENT_METADATA_RE.test(`${frameName ?? ''} ${frameTitle ?? ''}`);
}

export function isTinyDecorativeFrame(dimensions?: {width: number; height: number} | null): boolean {
    if (!dimensions) return false;
    return !Number.isFinite(dimensions.width)
        || !Number.isFinite(dimensions.height)
        || dimensions.width < MIN_ELIGIBLE_FRAME_DIMENSIONS.width
        || dimensions.height < MIN_ELIGIBLE_FRAME_DIMENSIONS.height;
}

export function hasSameOriginSandboxToken(sandboxTokens: readonly string[] | string): boolean {
    const rawTokens = typeof sandboxTokens === 'string'
        ? sandboxTokens.trim().split(/\s+/u)
        : sandboxTokens;
    return rawTokens.some(token => token.trim().toLowerCase() === 'allow-same-origin');
}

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
