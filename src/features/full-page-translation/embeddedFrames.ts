/**
 * @file src/features/full-page-translation/embeddedFrames.ts
 * 文件职责：限定 OMG! Ubuntu 评论、Kaggle 笔记本、Hugging Face Spaces 正文与 YouTube 直播聊天受限子 frame 的来源配对和消息形状。
 * 主要内容：验证精确 HTTPS 来源、文章/Space/同源观看页关联与有限会话请求，拒绝其他 iframe 借用顶层翻译。
 * 模块边界：只处理纯 URL 和消息值；后台负责校验浏览器 sender，content 负责生命周期与翻译。
 */
import {parseQQMailFrameRequest} from './qqMailFrames';
import type {PageTranslationInvocation} from './public';
import {
    hasSameOriginSandboxToken,
    isAdFrame,
    isPaymentFrame,
    isSameOriginFrameUrl,
    isTinyDecorativeFrame,
    MIN_ELIGIBLE_FRAME_DIMENSIONS,
    resolveSameOriginIframeEligibility,
    type EmbeddedFrameEligibilityDecision,
    type EmbeddedFrameEligibilityMode,
    type EmbeddedFrameExclusionReason,
    type SameOriginIframeEligibilityInput,
} from './sameOriginFrameRules';

export {
    isSameOriginFrameUrl,
    MIN_ELIGIBLE_FRAME_DIMENSIONS,
    resolveSameOriginIframeEligibility,
    type EmbeddedFrameEligibilityDecision,
    type EmbeddedFrameEligibilityMode,
    type EmbeddedFrameExclusionReason,
    type SameOriginIframeEligibilityInput,
};
export const EMBEDDED_FRAME_REQUEST = 'embeddedFrameRequest' as const;
export const EMBEDDED_FRAME_COMMAND = 'embeddedFrameCommand' as const;
export const EMBEDDED_FRAME_CHANGED = 'embeddedFrameChanged' as const;
export const EMBEDDED_FRAME_REFRESH = 'embeddedFrameRefresh' as const;
export const IFRAME_COORDINATION_STATE_QUERY = 'iframeCoordinationStateQuery' as const;
export const IFRAME_COORDINATION_BROADCAST = 'iframeCoordinationBroadcast' as const;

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
