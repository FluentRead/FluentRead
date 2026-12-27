/**
 * @file src/features/selection-translation/dictionary/ankiTemplate.ts
 * 文件职责：提供零 eval、符合 CSP 约束的 Anki 卡片模板渲染器与安全 HTML 转义/白名单净化工具。
 * 主要内容：支持 {{word}}、{{reading}}、{{definition}}、{{sentence}}、{{translation}}、{{audio}}、{{screenshot}}、{{url}}、{{title}} 占位符，默认 HTML 转义，支持 {{{rawHtml}}} 经 HTML 解析器与严格标签/属性/协议白名单净化原始标记（无 DOMParser 环境如 MV3 Service Worker 回退至同白名单字符级词法净化），及 {{#field}}...{{/field}} / {{^field}}...{{/field}} 条件块。
 * 模块边界：纯函数文本与惰性文档解析处理，不访问网络、页面 DOM、存储或动态代码执行。
 */

import {decodeHTML} from 'entities/lib/decode.js';

export const ANKI_TEMPLATE_FIELDS = [
    'word',
    'reading',
    'definition',
    'sentence',
    'translation',
    'audio',
    'screenshot',
    'url',
    'title',
] as const;

export interface AnkiTemplateContext {
    word?: string;
    reading?: string;
    definition?: string;
    sentence?: string;
    translation?: string;
    audio?: string;
    screenshot?: string;
    url?: string;
    title?: string;
    [key: string]: string | undefined;
}

const VALID_FIELD_NAME_RE = /^[a-zA-Z0-9_]+$/;
const ALLOWED_TAGS = new Set([
    'a', 'abbr', 'audio', 'b', 'blockquote', 'br', 'cite', 'code', 'dd', 'del', 'div', 'dl', 'dt',
    'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol',
    'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'small', 'source', 'span', 'strong', 'sub', 'sup',
    'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'wbr',
]);
const VOID_TAGS = new Set(['br', 'hr', 'img', 'source', 'wbr']);
const DROP_CONTENT_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'noscript',
    'template', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'head', 'form', 'applet',
]);
const GLOBAL_ALLOWED_ATTRS = new Set(['class', 'title', 'dir', 'lang']);
const TAG_ALLOWED_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = {
    a: new Set(['href', 'rel', 'target']),
    img: new Set(['src', 'alt', 'width', 'height']),
    audio: new Set(['src', 'controls', 'preload']),
    source: new Set(['src', 'type']),
    td: new Set(['colspan', 'rowspan']),
    th: new Set(['colspan', 'rowspan']),
};
const URL_ATTRS = new Set(['href', 'src']);
const SAFE_HTTP_LINK_SCHEME_RE = /^(?:https?|mailto|tel):/iu;
const SAFE_HTTP_MEDIA_SCHEME_RE = /^https?:/iu;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);/iu;
const SAFE_DATA_AUDIO_RE = /^data:audio\/(?:mpeg|mp3|ogg|wav|webm|mp4|aac|flac);/iu;

function escapeTextContent(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

function escapeAttrValue(value: string): string {
    return escapeTextContent(value).replaceAll('"', '&quot;');
}

function isSafeAnkiUrl(tagName: string, attrName: string, value: string): boolean {
    const compact = value.replace(/[\x00-\x20\x7f]+/gu, '');
    if (!compact || compact.startsWith('#') || compact.startsWith('/') || compact.startsWith('?')
        || compact.startsWith('./') || compact.startsWith('../')) {
        return true;
    }
    const colonIndex = compact.indexOf(':');
    if (colonIndex === -1) return true;
    const slashIndex = compact.indexOf('/');
    const queryIndex = compact.indexOf('?');
    const hashIndex = compact.indexOf('#');
    const delimIndex = Math.min(
        slashIndex === -1 ? Infinity : slashIndex,
        queryIndex === -1 ? Infinity : queryIndex,
        hashIndex === -1 ? Infinity : hashIndex,
    );
    if (colonIndex > delimIndex) return true;
    if (attrName === 'href') return SAFE_HTTP_LINK_SCHEME_RE.test(compact);
    if (tagName === 'img') return SAFE_HTTP_MEDIA_SCHEME_RE.test(compact) || SAFE_DATA_IMAGE_RE.test(compact);
    return SAFE_HTTP_MEDIA_SCHEME_RE.test(compact) || SAFE_DATA_AUDIO_RE.test(compact);
}

function isAllowedAttr(tagName: string, attrName: string): boolean {
    return GLOBAL_ALLOWED_ATTRS.has(attrName) || Boolean(TAG_ALLOWED_ATTRS[tagName]?.has(attrName));
}

function formatAllowedAttr(tagName: string, attrName: string, value: string): string {
    if (!isAllowedAttr(tagName, attrName)) return '';
    if (URL_ATTRS.has(attrName) && !isSafeAnkiUrl(tagName, attrName, value)) return '';
    return ` ${attrName}="${escapeAttrValue(value)}"`;
}

function serializeSanitizedDomNode(node: Node): string {
    if (node.nodeType === 3) {
        return escapeTextContent(node.nodeValue!);
    }
    if (node.nodeType !== 1) return '';
    const element = node as Element;
    const tagName = element.tagName.toLowerCase();
    if (DROP_CONTENT_TAGS.has(tagName)) return '';
    let children = '';
    for (let i = 0; i < element.childNodes.length; i += 1) {
        children += serializeSanitizedDomNode(element.childNodes[i]!);
    }
    if (!ALLOWED_TAGS.has(tagName)) return children;
    let attrs = '';
    for (let i = 0; i < element.attributes.length; i += 1) {
        const attr = element.attributes[i]!;
        attrs += formatAllowedAttr(tagName, attr.name.toLowerCase(), attr.value);
    }
    if (VOID_TAGS.has(tagName)) return `<${tagName}${attrs}>`;
    return `<${tagName}${attrs}>${children}</${tagName}>`;
}

function isAsciiLetter(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
    return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58 || code === 95;
}

function isHtmlSpace(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function isAttrSep(code: number): boolean {
    return isHtmlSpace(code) || code === 47;
}

function findTagEnd(html: string, from: number): number {
    let quote = 0;
    for (let i = from; i < html.length; i += 1) {
        const code = html.charCodeAt(i);
        if (quote) {
            if (code === quote) quote = 0;
        } else if (code === 34 || code === 39) {
            quote = code;
        } else if (code === 62) {
            return i;
        }
    }
    return -1;
}

function findDroppedCloseEnd(html: string, lowerHtml: string, tagName: string, from: number): number {
    const needle = `</${tagName}`;
    let searchFrom = from;
    while (searchFrom < html.length) {
        const idx = lowerHtml.indexOf(needle, searchFrom);
        if (idx === -1) return html.length;
        const after = idx + needle.length;
        const nextCode = after < html.length ? html.charCodeAt(after) : 0;
        if (nextCode === 62) return after + 1;
        if (isAttrSep(nextCode)) {
            const closeEnd = findTagEnd(html, after);
            return closeEnd === -1 ? html.length : closeEnd + 1;
        }
        searchFrom = after;
    }
    return html.length;
}

function sanitizeAttrsTokenized(tagName: string, attrsSource: string): string {
    let out = '';
    let i = 0;
    const len = attrsSource.length;
    while (i < len) {
        while (i < len && isAttrSep(attrsSource.charCodeAt(i))) i += 1;
        if (i >= len) break;
        const nameStart = i;
        while (i < len && !isAttrSep(attrsSource.charCodeAt(i)) && attrsSource.charCodeAt(i) !== 61) i += 1;
        const attrName = attrsSource.slice(nameStart, i).toLowerCase();
        while (i < len && isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
        let value = '';
        if (i < len && attrsSource.charCodeAt(i) === 61) {
            i += 1;
            while (i < len && isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
            if (i < len && (attrsSource.charCodeAt(i) === 34 || attrsSource.charCodeAt(i) === 39)) {
                const quote = attrsSource.charCodeAt(i);
                const valStart = i + 1;
                const close = attrsSource.indexOf(String.fromCharCode(quote), valStart);
                if (close === -1) {
                    value = attrsSource.slice(valStart);
                    i = len;
                } else {
                    value = attrsSource.slice(valStart, close);
                    i = close + 1;
                }
            } else {
                const valStart = i;
                while (i < len && !isHtmlSpace(attrsSource.charCodeAt(i))) i += 1;
                value = attrsSource.slice(valStart, i);
            }
        }
        out += formatAllowedAttr(tagName, attrName, decodeHTML(value));
    }
    return out;
}

function sanitizeAnkiRawHtmlTokenized(raw: string): string {
    const out: string[] = [];
    let lowerHtml: string | undefined;
    const len = raw.length;
    let i = 0;
    while (i < len) {
        const lt = raw.indexOf('<', i);
        if (lt === -1) {
            out.push(escapeTextContent(decodeHTML(raw.slice(i))));
            break;
        }
        if (lt > i) out.push(escapeTextContent(decodeHTML(raw.slice(i, lt))));
        const next = lt + 1 < len ? raw.charCodeAt(lt + 1) : 0;
        if (next === 33 || next === 63) {
            const end = raw.startsWith('<!--', lt)
                ? raw.indexOf('-->', lt + 4)
                : raw.indexOf('>', lt + 2);
            i = end === -1 ? len : end + (raw.startsWith('<!--', lt) ? 3 : 1);
            continue;
        }
        if (next === 47 && lt + 2 < len && isAsciiLetter(raw.charCodeAt(lt + 2))) {
            let nameEnd = lt + 3;
            while (nameEnd < len && isTagNameChar(raw.charCodeAt(nameEnd))) nameEnd += 1;
            const tagName = raw.slice(lt + 2, nameEnd).toLowerCase();
            const tagEnd = findTagEnd(raw, nameEnd);
            if (tagEnd !== -1 && ALLOWED_TAGS.has(tagName) && !VOID_TAGS.has(tagName)) out.push(`</${tagName}>`);
            i = tagEnd === -1 ? len : tagEnd + 1;
            continue;
        }
        if (isAsciiLetter(next)) {
            let nameEnd = lt + 2;
            while (nameEnd < len && isTagNameChar(raw.charCodeAt(nameEnd))) nameEnd += 1;
            const tagName = raw.slice(lt + 1, nameEnd).toLowerCase();
            const tagEnd = findTagEnd(raw, nameEnd);
            if (tagEnd === -1) break;
            let innerEnd = tagEnd;
            while (innerEnd > nameEnd && isHtmlSpace(raw.charCodeAt(innerEnd - 1))) innerEnd -= 1;
            const selfClosing = innerEnd > nameEnd && raw.charCodeAt(innerEnd - 1) === 47;
            if (selfClosing) innerEnd -= 1;
            if (DROP_CONTENT_TAGS.has(tagName)) {
                if (selfClosing) {
                    i = tagEnd + 1;
                } else {
                    lowerHtml ??= raw.toLowerCase();
                    i = findDroppedCloseEnd(raw, lowerHtml, tagName, tagEnd + 1);
                }
                continue;
            }
            if (ALLOWED_TAGS.has(tagName)) {
                const attrs = sanitizeAttrsTokenized(tagName, raw.slice(nameEnd, innerEnd));
                out.push(`<${tagName}${attrs}>`);
            }
            i = tagEnd + 1;
            continue;
        }
        out.push('&lt;');
        i = lt + 1;
    }
    return out.join('');
}

export function escapeAnkiHtml(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;')
        .replace(/\r?\n/g, '<br>');
}

export function sanitizeAnkiRawHtml(raw: string): string {
    if (typeof DOMParser !== 'undefined') {
        const doc = new DOMParser().parseFromString(`<!doctype html><html><body>${raw}</body></html>`, 'text/html');
        let output = '';
        for (let i = 0; i < doc.body.childNodes.length; i += 1) {
            output += serializeSanitizedDomNode(doc.body.childNodes[i]!);
        }
        return output;
    }
    return sanitizeAnkiRawHtmlTokenized(raw);
}

function findClosingSectionIndex(template: string, key: string, fromIndex: number): {closeStart: number; closeEnd: number} | null {
    const openNormal = `{{#${key}}}`;
    const openInverted = `{{^${key}}}`;
    const closeTag = `{{/${key}}}`;
    let depth = 1;
    let cursor = fromIndex;

    while (cursor < template.length) {
        const nextOpenNormal = template.indexOf(openNormal, cursor);
        const nextOpenInverted = template.indexOf(openInverted, cursor);
        const nextClose = template.indexOf(closeTag, cursor);

        if (nextClose === -1) return null;

        const nextOpen = nextOpenNormal === -1
            ? nextOpenInverted
            : nextOpenInverted === -1
                ? nextOpenNormal
                : Math.min(nextOpenNormal, nextOpenInverted);

        if (nextOpen !== -1 && nextOpen < nextClose) {
            depth += 1;
            cursor = nextOpen + openNormal.length;
        } else {
            depth -= 1;
            if (depth === 0) {
                return {closeStart: nextClose, closeEnd: nextClose + closeTag.length};
            }
            cursor = nextClose + closeTag.length;
        }
    }
    return null;
}

export function renderAnkiTemplate(template: string, context: AnkiTemplateContext): string {
    let output = '';
    let cursor = 0;

    while (cursor < template.length) {
        const openIndex = template.indexOf('{{', cursor);
        if (openIndex === -1) {
            output += template.slice(cursor);
            break;
        }
        output += template.slice(cursor, openIndex);

        if (template.startsWith('{{{', openIndex)) {
            const closeIndex = template.indexOf('}}}', openIndex + 3);
            if (closeIndex === -1) {
                output += template.slice(openIndex);
                break;
            }
            const key = template.slice(openIndex + 3, closeIndex).trim();
            if (VALID_FIELD_NAME_RE.test(key)) {
                output += sanitizeAnkiRawHtml(context[key] ?? '');
            } else {
                output += template.slice(openIndex, closeIndex + 3);
            }
            cursor = closeIndex + 3;
            continue;
        }

        const closeIndex = template.indexOf('}}', openIndex + 2);
        if (closeIndex === -1) {
            output += template.slice(openIndex);
            break;
        }

        const tag = template.slice(openIndex + 2, closeIndex).trim();
        if ((tag.startsWith('#') || tag.startsWith('^')) && VALID_FIELD_NAME_RE.test(tag.slice(1).trim())) {
            const isInverted = tag.startsWith('^');
            const key = tag.slice(1).trim();
            const closing = findClosingSectionIndex(template, key, closeIndex + 2);
            if (closing) {
                const value = context[key];
                const hasValue = Boolean(value && value.trim().length > 0);
                if (isInverted ? !hasValue : hasValue) {
                    output += renderAnkiTemplate(template.slice(closeIndex + 2, closing.closeStart), context);
                }
                cursor = closing.closeEnd;
                continue;
            }
        } else if (VALID_FIELD_NAME_RE.test(tag)) {
            output += escapeAnkiHtml(context[tag] ?? '');
            cursor = closeIndex + 2;
            continue;
        }

        output += template.slice(openIndex, closeIndex + 2);
        cursor = closeIndex + 2;
    }

    return output;
}

export function renderAnkiFields(
    templates: Record<string, string>,
    context: AnkiTemplateContext,
): Record<string, string> {
    const rendered: Record<string, string> = {};
    for (const [fieldName, fieldTemplate] of Object.entries(templates)) {
        rendered[fieldName] = renderAnkiTemplate(fieldTemplate, context);
    }
    return rendered;
}
