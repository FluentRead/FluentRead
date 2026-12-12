/**
 * @file src/features/document-translation/content/readerArticleCapture.ts
 * 文件职责：在内容脚本中提取当前页面的可读正文，供阅读器模式把正文送入文档翻译工作台，而不受原网站 DOM 与排版约束。
 * 主要内容：按需加载 Defuddle 正文提取器，在当前文档上同步解析出标题与正文 HTML；清洗正文中的可执行、交互及嵌套解析风险元素（含 base/template/math）、事件属性，并按严格协议白名单（http/https/mailto）校验全部 URL 属性与 srcset 候选；没有可用正文时返回 null。
 * 模块边界：本文件属于文档翻译的 content 侧适配层，只读取传入文档、不修改页面 DOM、不发送消息、不访问扩展存储；载荷校验、暂存与打开工作台由后台与 core 负责。
 */
import {loadReadablePageExtractor} from '@/src/services/translation/context/readableExtractor';

export interface ReaderArticleDraft {
    readonly title: string;
    readonly html: string;
}

const ALLOWED_ELEMENTS = new Set([
    'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br',
    'caption', 'cite', 'code', 'col', 'colgroup', 'data', 'dd', 'del', 'details', 'dfn',
    'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'header', 'hgroup', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol',
    'p', 'picture', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small', 'span',
    'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead',
    'time', 'tr', 'u', 'ul', 'var', 'wbr',
]);
const GLOBAL_ALLOWED_ATTRIBUTES = new Set(['dir', 'id', 'lang', 'title']);
const ELEMENT_ALLOWED_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = {
    a: new Set(['href', 'rel', 'target']),
    col: new Set(['span']),
    colgroup: new Set(['span']),
    data: new Set(['value']),
    details: new Set(['open']),
    img: new Set(['alt', 'decoding', 'height', 'loading', 'sizes', 'src', 'srcset', 'width']),
    ol: new Set(['reversed', 'start', 'type']),
    td: new Set(['colspan', 'headers', 'rowspan']),
    th: new Set(['colspan', 'headers', 'rowspan', 'scope']),
    time: new Set(['datetime']),
};
const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const SRCSET_DESCRIPTOR_PATTERN = /^(?:\d+w|\d+(?:\.\d+)?x)$/iu;
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/gu;
const ASCII_WHITESPACE = /[\t\n\f\r ]/u;
const FALLBACK_BASE_URL = 'https://invalid.local/';

function resolveDocumentBaseUrl(ownerDocument: Document): string {
    for (const candidate of [ownerDocument.baseURI, ownerDocument.location?.href]) {
        if (candidate && /^https?:/iu.test(candidate)) return candidate;
    }
    return FALLBACK_BASE_URL;
}

function resolveAllowedReaderUrl(rawUrl: string, baseUrl: string): string | null {
    const cleaned = rawUrl.replace(ASCII_CONTROL_CHARS, '').trim();
    if (!cleaned) return null;
    try {
        const resolved = new URL(cleaned, baseUrl);
        return ALLOWED_URL_PROTOCOLS.has(resolved.protocol) ? resolved.href : null;
    } catch {
        return null;
    }
}

/** 按 WHATWG HTML srcset 状态机拆分候选，拒绝 URL 内逗号偷渡，并把合法候选解析为规范绝对 URL。 */
function sanitizeSrcset(rawSrcset: string, baseUrl: string): string {
    const safeCandidates: string[] = [];
    let index = 0;
    const length = rawSrcset.length;

    while (index < length) {
        while (index < length && (ASCII_WHITESPACE.test(rawSrcset[index]!) || rawSrcset[index] === ',')) index += 1;
        if (index >= length) break;

        const urlStart = index;
        while (index < length && !ASCII_WHITESPACE.test(rawSrcset[index]!)) index += 1;
        let rawUrl = rawSrcset.slice(urlStart, index);
        let descriptor = '';

        if (rawUrl.endsWith(',')) {
            rawUrl = rawUrl.replace(/,+$/u, '');
        } else {
            while (index < length && ASCII_WHITESPACE.test(rawSrcset[index]!)) index += 1;
            const descStart = index;
            let inParens = false;
            while (index < length) {
                const ch = rawSrcset[index]!;
                if (ch === '(') inParens = true;
                else if (ch === ')' && inParens) inParens = false;
                else if (ch === ',' && !inParens) break;
                index += 1;
            }
            descriptor = rawSrcset.slice(descStart, index).trim();
            if (index < length && rawSrcset[index] === ',') index += 1;
        }

        if (!rawUrl || rawUrl.includes(',')) continue;
        if (descriptor && !SRCSET_DESCRIPTOR_PATTERN.test(descriptor)) continue;
        const resolved = resolveAllowedReaderUrl(rawUrl, baseUrl);
        if (resolved && !resolved.includes(',') && !ASCII_WHITESPACE.test(resolved)) {
            safeCandidates.push(descriptor ? `${resolved} ${descriptor}` : resolved);
        }
    }
    return safeCandidates.join(', ');
}

/**
 * 在脱离页面的模板节点里按严格元素与属性白名单清洗正文：移除可执行、RAWTEXT、样式及交互元素，
 * 解析相对链接/图片为规范绝对 URL，并为外链强制添加 rel="noopener noreferrer" 与 target="_blank"。
 * 模板内容不会执行脚本或加载图片，因此清洗过程对宿主页面没有副作用。
 */
export function sanitizeReaderArticleHtml(html: string, ownerDocument: Document): string {
    const baseUrl = resolveDocumentBaseUrl(ownerDocument);
    const template = ownerDocument.createElement('template');
    template.innerHTML = html;
    for (const element of Array.from(template.content.querySelectorAll('*'))) {
        if (!template.content.contains(element)) continue;
        const tag = element.tagName.toLowerCase();
        if (!ALLOWED_ELEMENTS.has(tag)) {
            element.remove();
            continue;
        }
        const tagAllowed = ELEMENT_ALLOWED_ATTRIBUTES[tag];
        for (const name of element.getAttributeNames()) {
            const lower = name.toLowerCase();
            if (!GLOBAL_ALLOWED_ATTRIBUTES.has(lower) && !tagAllowed?.has(lower)) {
                element.removeAttribute(name);
                continue;
            }
            if (lower === 'srcset') {
                const sanitized = sanitizeSrcset(element.getAttribute(name)!, baseUrl);
                if (sanitized) element.setAttribute('srcset', sanitized);
                else element.removeAttribute(name);
            } else if (lower === 'href' || lower === 'src') {
                const resolved = resolveAllowedReaderUrl(element.getAttribute(name)!, baseUrl);
                if (resolved) element.setAttribute(lower, resolved);
                else element.removeAttribute(name);
            }
        }
        if (tag === 'a') {
            if (element.hasAttribute('href')) {
                element.setAttribute('target', '_blank');
                element.setAttribute('rel', 'noopener noreferrer');
            } else {
                element.removeAttribute('target');
                element.removeAttribute('rel');
            }
        }
    }
    // 序列化从子节点完成：不依赖模板 innerHTML 读取器在各 DOM 实现中的差异。
    const output = ownerDocument.createElement('div');
    output.appendChild(template.content.cloneNode(true));
    return output.innerHTML;
}

/** 提取当前文档的可读正文；提取器不可用、解析失败或没有文字内容时返回 null。 */
export async function captureReaderArticle(page: Document): Promise<ReaderArticleDraft | null> {
    const extractor = await loadReadablePageExtractor();
    if (!extractor) return null;
    const result = await Promise.resolve(new extractor.Defuddle(page, {url: page.location?.href ?? '', useAsync: false}).parse());
    if (!result?.content) return null;
    const html = sanitizeReaderArticleHtml(result.content, page);
    if (!/\S/u.test(html.replace(/<[^>]*>/gu, ' '))) return null;
    let fallbackTitle = '';
    if (page.location?.href) {
        try {
            fallbackTitle = new URL(page.location.href).hostname;
        } catch {
            // 非法 URL 跳过主机名回退。
        }
    }
    return {title: (result.title || page.title || fallbackTitle || 'Article').trim(), html};
}
