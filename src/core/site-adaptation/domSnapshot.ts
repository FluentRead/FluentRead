/**
 * @file src/core/site-adaptation/domSnapshot.ts
 * 文件职责：为站点适配故障排查生成经过四重本地脱敏的最小可复现 DOM 骨架、安全 URL 与白名单计算样式快照。
 * 主要内容：实现无全局副作用的 URL 清洗、结构属性白名单投影、基于 core/privacy 六类 PII 检测与结构化假文模式的双层文本脱敏、14 项布局计算样式提取，以及节点数/祖先深度/字节体积硬上限与开放 ShadowRoot 宿主链追踪。
 * 模块边界：纯领域算法，仅消费显式传入的 Element、URL 字符串与注入式 readComputedStyle 端口，绝不访问全局 window/document、不修改宿主 DOM、不发起网络请求。
 */

import {createPrivacyDetector} from '@/src/core/privacy/detect';
import {formatPrivacyMaskedDisplay, type PrivacyMaskedCategory} from '@/src/core/privacy/maskDisplay';
import {PRIVACY_CATEGORIES} from '@/src/core/privacy/policy';

export type SnapshotTextMode = 'structural-lorem' | 'pii-masked-only';

export const SNAPSHOT_ALLOWED_ATTRIBUTES = Object.freeze([
    'id',
    'class',
    'role',
    'dir',
    'lang',
    'translate',
    'data-testid',
    'data-slot',
    'itemprop',
    'aria-label',
    'aria-hidden',
    'contenteditable',
] as const);

export const SNAPSHOT_COMPUTED_STYLE_PROPERTIES = Object.freeze([
    'display',
    'position',
    'overflow',
    'overflow-x',
    'overflow-y',
    'white-space',
    'writing-mode',
    'direction',
    'visibility',
    'opacity',
    'line-clamp',
    '-webkit-line-clamp',
    'content-visibility',
    'font-size',
    'line-height',
] as const);

export const SNAPSHOT_DEFAULT_LIMITS = Object.freeze({
    maxAncestorDepth: 6,
    maxNodes: 120,
    maxHtmlBytes: 24 * 1024,
    maxTextChunkLength: 2048,
    maxAttributeLength: 256,
    maxShadowHostHops: 8,
});

export type ComputedStyleSource =
    | {getPropertyValue(property: string): string}
    | Readonly<Record<string, string | undefined>>;

export type ReadComputedStylePort = (element: Element) => ComputedStyleSource | null | undefined;

export interface DomSnapshotRedactionSummary {
    piiHits: number;
    piiByCategory: Partial<Record<PrivacyMaskedCategory, number>>;
    droppedAttributes: number;
    truncatedNodes: number;
    urlSegmentsRedacted: number;
}

export interface SanitizedUrlResult {
    sanitizedOrigin: string;
    sanitizedPathname: string;
    redactedSegments: number;
}

export interface RedactedDomSnapshotOptions {
    url: string;
    textMode?: SnapshotTextMode;
    customTerms?: readonly string[];
    readComputedStyle?: ReadComputedStylePort;
    maxAncestorDepth?: number;
    maxNodes?: number;
    maxHtmlBytes?: number;
}

export interface RedactedDomSnapshot {
    textMode: SnapshotTextMode;
    page: {
        sanitizedOrigin: string;
        sanitizedPathname: string;
        isInOpenShadowDom: boolean;
        shadowHostChain: string[];
    };
    redactionSummary: DomSnapshotRedactionSummary;
    minimalHtml: string;
    targetSelector: string;
    computedStyleSummary: Record<string, string>;
}

const ALLOWED_ATTRIBUTE_SET = new Set<string>(SNAPSHOT_ALLOWED_ATTRIBUTES);
const CODE_TAGS = new Set(['code', 'pre', 'kbd', 'samp']);
const SKIPPED_SUBTREE_TAGS = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed']);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const LONG_DIGITS_RE = /^\d{5,}$/u;
const OPAQUE_TOKEN_RE = /^[A-Za-z0-9_-]{24,}$/u;
const HANDLE_SEGMENT_RE = /^@[\p{L}\p{N}._-]{1,64}$/u;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const FULL_PRIVACY_POLICY = Object.freeze({
    enabled: true,
    mode: 'mask' as const,
    categories: [...PRIVACY_CATEGORIES],
});

const LATIN_LOREM = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
const CJK_LOREM = '示例正文片段，用于复现当前站点的双语翻译排版与节点保护边界。';

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(value)));
}

function escapeHtmlText(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

function escapeHtmlAttribute(value: string): string {
    return escapeHtmlText(value).replaceAll('"', '&quot;');
}

function createRedactor(customTerms: readonly string[], summary: DomSnapshotRedactionSummary) {
    const detect = createPrivacyDetector(FULL_PRIVACY_POLICY, customTerms);
    return (raw: string): {text: string; hadPii: boolean} => {
        if (!raw) return {text: '', hadPii: false};
        const bounded = raw.length > SNAPSHOT_DEFAULT_LIMITS.maxTextChunkLength
            ? raw.slice(0, SNAPSHOT_DEFAULT_LIMITS.maxTextChunkLength)
            : raw;
        const spans = detect(bounded);
        if (spans.length === 0) return {text: bounded, hadPii: false};
        let cursor = 0;
        let output = '';
        for (const span of spans) {
            output += bounded.slice(cursor, span.start);
            output += formatPrivacyMaskedDisplay(bounded.slice(span.start, span.end), span.category);
            cursor = span.end;
            summary.piiHits += 1;
            summary.piiByCategory[span.category] = (summary.piiByCategory[span.category] ?? 0) + 1;
        }
        output += bounded.slice(cursor);
        return {text: output, hadPii: true};
    };
}

function sanitizePathnameInternal(
    pathname: string,
    redact: (value: string) => {text: string; hadPii: boolean},
): {pathname: string; redactedSegments: number} {
    const rawSegments = pathname.split('/');
    let redactedSegments = 0;
    const cleaned = rawSegments.map((segment) => {
        if (!segment) return '';
        let decoded = segment;
        try {
            decoded = decodeURIComponent(segment);
        } catch {
            // 保留原始片段继续做敏感信息检测
        }
        if (UUID_RE.test(decoded)) {
            redactedSegments += 1;
            return ':uuid';
        }
        if (HANDLE_SEGMENT_RE.test(decoded)) {
            redactedSegments += 1;
            return ':@handle';
        }
        if (LONG_DIGITS_RE.test(decoded) || OPAQUE_TOKEN_RE.test(decoded)) {
            redactedSegments += 1;
            return ':id';
        }
        const checked = redact(decoded);
        if (checked.hadPii) {
            redactedSegments += 1;
            return ':redacted';
        }
        return decoded.length > 48 ? `${decoded.slice(0, 48)}...` : decoded;
    });
    return {
        pathname: cleaned.join('/'),
        redactedSegments,
    };
}

/** 清洗 URL：剥离 query/hash，拦截非 http(s) 协议路径泄漏，并对路径中的 UUID/长数字/句柄/敏感段占位替换。 */
export function sanitizeSnapshotUrl(rawUrl: string, customTerms: readonly string[] = []): SanitizedUrlResult {
    const summary: DomSnapshotRedactionSummary = {
        piiHits: 0,
        piiByCategory: {},
        droppedAttributes: 0,
        truncatedNodes: 0,
        urlSegmentsRedacted: 0,
    };
    const redact = createRedactor(customTerms, summary);
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return {sanitizedOrigin: 'unknown', sanitizedPathname: '/', redactedSegments: 0};
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return {
            sanitizedOrigin: parsed.protocol.replace(/:$/u, ''),
            sanitizedPathname: '/',
            redactedSegments: parsed.pathname && parsed.pathname !== '/' ? 1 : 0,
        };
    }
    const pathResult = sanitizePathnameInternal(parsed.pathname, redact);
    const strippedQueryOrHash = (parsed.search ? 1 : 0) + (parsed.hash ? 1 : 0);
    return {
        sanitizedOrigin: parsed.origin,
        sanitizedPathname: pathResult.pathname,
        redactedSegments: pathResult.redactedSegments + strippedQueryOrHash,
    };
}

function buildLengthMatchedPlaceholder(sample: string): string {
    const trimmed = sample.trim();
    if (!trimmed) return sample;
    if (HANDLE_SEGMENT_RE.test(trimmed)) return sample.replace(trimmed, '@user_handle');
    const source = CJK_CHAR_RE.test(trimmed) ? CJK_LOREM : LATIN_LOREM;
    const targetChars = Array.from(trimmed).length;
    let built = '';
    while (Array.from(built).length < targetChars) {
        built += source;
    }
    const replacement = Array.from(built).slice(0, targetChars).join('').trimEnd();
    const leading = sample.match(/^\s*/u)![0];
    const trailing = sample.match(/\s*$/u)![0];
    return `${leading}${replacement}${trailing}`;
}

function transformTextNode(
    raw: string,
    mode: SnapshotTextMode,
    insideCode: boolean,
    redact: (value: string) => {text: string; hadPii: boolean},
): string {
    const redacted = redact(raw);
    if (mode === 'pii-masked-only') return redacted.text;
    if (insideCode) return 'CODE_TOKEN';
    if (redacted.hadPii) {
        return redacted.text
            .split(/(\S*\*\S*)/gu)
            .map((part) => (!part || part.includes('*') ? part : buildLengthMatchedPlaceholder(part)))
            .join('');
    }
    return buildLengthMatchedPlaceholder(redacted.text);
}

function inspectShadowHostChain(element: Element): {isInOpenShadowDom: boolean; shadowHostChain: string[]} {
    const chain: string[] = [];
    let current: Node | null = element;
    for (let hop = 0; hop < SNAPSHOT_DEFAULT_LIMITS.maxShadowHostHops && current; hop += 1) {
        let root: Node = current;
        while (root.parentNode) root = root.parentNode;
        const maybeHost = (root as {host?: unknown}).host;
        if (root.nodeType === 11 && maybeHost && typeof maybeHost === 'object' && 'tagName' in maybeHost) {
            const hostEl = maybeHost as Element;
            chain.push(hostEl.tagName.toLowerCase());
            current = hostEl;
        } else {
            break;
        }
    }
    chain.reverse();
    return {
        isInOpenShadowDom: chain.length > 0,
        shadowHostChain: chain,
    };
}

function extractComputedStyleSummary(
    element: Element,
    readComputedStyle?: ReadComputedStylePort,
): Record<string, string> {
    if (!readComputedStyle) return {};
    let source: ComputedStyleSource | null | undefined;
    try {
        source = readComputedStyle(element);
    } catch {
        return {};
    }
    if (!source || typeof source !== 'object') return {};
    const summary: Record<string, string> = {};
    for (const property of SNAPSHOT_COMPUTED_STYLE_PROPERTIES) {
        let rawValue = '';
        if ('getPropertyValue' in source && typeof source.getPropertyValue === 'function') {
            rawValue = source.getPropertyValue(property);
        } else {
            const record = source as Readonly<Record<string, string | undefined>>;
            rawValue = record[property] ?? '';
        }
        const value = rawValue.trim();
        if (!value || /url\s*\(/iu.test(value)) continue;
        summary[property] = value.slice(0, 96);
    }
    return summary;
}

/**
 * 对传入的目标 DOM 元素执行本地四重隐私脱敏并抽取最小可复现 DOM 骨架快照。
 * 不修改原 DOM，不读取任何浏览器全局对象，受最大祖先层数、最大节点数和最大 HTML 字节数守卫。
 */
export function createRedactedDomSnapshot(
    targetElement: Element,
    options: RedactedDomSnapshotOptions,
): RedactedDomSnapshot {
    const textMode: SnapshotTextMode = options.textMode === 'pii-masked-only' ? 'pii-masked-only' : 'structural-lorem';
    const customTerms = options.customTerms ?? [];
    const maxAncestorDepth = clampInt(options.maxAncestorDepth, SNAPSHOT_DEFAULT_LIMITS.maxAncestorDepth, 1, 12);
    const maxNodes = clampInt(options.maxNodes, SNAPSHOT_DEFAULT_LIMITS.maxNodes, 8, 200);
    const maxHtmlBytes = clampInt(options.maxHtmlBytes, SNAPSHOT_DEFAULT_LIMITS.maxHtmlBytes, 512, SNAPSHOT_DEFAULT_LIMITS.maxHtmlBytes);

    const redactionSummary: DomSnapshotRedactionSummary = {
        piiHits: 0,
        piiByCategory: {},
        droppedAttributes: 0,
        truncatedNodes: 0,
        urlSegmentsRedacted: 0,
    };
    const redact = createRedactor(customTerms, redactionSummary);

    const sanitizedUrl = sanitizeSnapshotUrl(options.url, customTerms);
    redactionSummary.urlSegmentsRedacted = sanitizedUrl.redactedSegments;

    const shadowInfo = inspectShadowHostChain(targetElement);
    const computedStyleSummary = extractComputedStyleSummary(targetElement, options.readComputedStyle);

    // 向上回溯至多 maxAncestorDepth 层语义祖先，构造包含目标节点的最小锚定子树。
    const ancestry: Element[] = [targetElement];
    let cursor = targetElement.parentElement;
    while (cursor && ancestry.length <= maxAncestorDepth) {
        ancestry.push(cursor);
        if (cursor.tagName.toLowerCase() === 'body') break;
        cursor = cursor.parentElement;
    }
    const ancestrySet = new Set<Element>(ancestry);
    const rootElement = ancestry[ancestry.length - 1]!;

    let visitedNodes = 0;

    const renderAttributes = (element: Element): string => {
        const parts: string[] = [];
        for (const attr of Array.from(element.attributes)) {
            const name = attr.name.toLowerCase();
            if (name === 'href') {
                const rawHref = attr.value.trim();
                if (rawHref.startsWith('/') && !rawHref.startsWith('//')) {
                    const sanitizedPath = sanitizePathnameInternal(rawHref.split(/[?#]/u)[0]!, redact);
                    parts.push(`href="${escapeHtmlAttribute(sanitizedPath.pathname)}"`);
                } else {
                    redactionSummary.droppedAttributes += 1;
                }
                continue;
            }
            if (!ALLOWED_ATTRIBUTE_SET.has(name)) {
                redactionSummary.droppedAttributes += 1;
                continue;
            }
            const boundedValue = attr.value.slice(0, SNAPSHOT_DEFAULT_LIMITS.maxAttributeLength);
            const maskedValue = redact(boundedValue).text;
            parts.push(`${name}="${escapeHtmlAttribute(maskedValue)}"`);
        }
        if (element === targetElement) {
            parts.push('data-fr-snapshot-target="true"');
        }
        return parts.length > 0 ? ` ${parts.join(' ')}` : '';
    };

    const serializeNode = (node: Node, insideTargetSubtree: boolean, insideCode: boolean): string => {
        if (node.nodeType === 3) {
            const raw = (node as Text).data;
            if (!raw.trim()) return '';
            return escapeHtmlText(transformTextNode(raw, textMode, insideCode, redact));
        }
        if (node.nodeType !== 1) return '';
        const element = node as Element;
        const tag = element.tagName.toLowerCase();
        if (SKIPPED_SUBTREE_TAGS.has(tag)) {
            redactionSummary.truncatedNodes += 1;
            return '';
        }
        if (visitedNodes >= maxNodes) {
            redactionSummary.truncatedNodes += 1;
            return '';
        }
        visitedNodes += 1;

        const attrs = renderAttributes(element);
        if (VOID_TAGS.has(tag)) {
            return `<${tag}${attrs}>`;
        }

        const isTarget = element === targetElement;
        const onAncestryPath = ancestrySet.has(element);
        // 祖先旁支仅保留轻量结构占位，避免无关页面分支挤占节点预算。
        if (!insideTargetSubtree && !onAncestryPath) {
            return `<${tag}${attrs}><!-- sibling --></${tag}>`;
        }

        const nextInsideTarget = insideTargetSubtree || isTarget;
        const nextInsideCode = insideCode || CODE_TAGS.has(tag);
        const childrenHtml: string[] = [];
        for (const child of Array.from(element.childNodes)) {
            const fragment = serializeNode(child, nextInsideTarget, nextInsideCode);
            if (fragment) childrenHtml.push(fragment);
        }
        return `<${tag}${attrs}>${childrenHtml.join('')}</${tag}>`;
    };

    let minimalHtml = serializeNode(rootElement, rootElement === targetElement, false);
    const encoder = new TextEncoder();
    if (encoder.encode(minimalHtml).byteLength > maxHtmlBytes) {
        const suffix = '<!-- truncated -->';
        const suffixBytes = encoder.encode(suffix).byteLength;
        const budget = Math.max(0, maxHtmlBytes - suffixBytes);
        const chars = Array.from(minimalHtml);
        let kept = '';
        let usedBytes = 0;
        for (const char of chars) {
            const charBytes = encoder.encode(char).byteLength;
            if (usedBytes + charBytes > budget) break;
            kept += char;
            usedBytes += charBytes;
        }
        minimalHtml = `${kept}${suffix}`;
        redactionSummary.truncatedNodes += 1;
    }

    return {
        textMode,
        page: {
            sanitizedOrigin: sanitizedUrl.sanitizedOrigin,
            sanitizedPathname: sanitizedUrl.sanitizedPathname,
            isInOpenShadowDom: shadowInfo.isInOpenShadowDom,
            shadowHostChain: shadowInfo.shadowHostChain,
        },
        redactionSummary,
        minimalHtml,
        targetSelector: '[data-fr-snapshot-target="true"]',
        computedStyleSummary,
    };
}
