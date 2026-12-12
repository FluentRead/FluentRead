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

const BLOCKED_ELEMENTS = 'script, style, iframe, frame, object, embed, link, meta, base, template, math, form, input, button, textarea, select, noscript, canvas, svg';
const URL_ATTRIBUTES = /^(?:href|src|action|formaction|xlink:href|srcset|poster|data)$/iu;
const ALLOWED_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/gu;
const FALLBACK_BASE_URL = 'https://invalid.local/';

function isAllowedReaderUrl(rawUrl: string, baseUrl: string): boolean {
    const cleaned = rawUrl.replace(ASCII_CONTROL_CHARS, '').trim();
    if (!cleaned) return false;
    try {
        return ALLOWED_URL_PROTOCOLS.has(new URL(cleaned, baseUrl).protocol);
    } catch {
        return false;
    }
}

function sanitizeSrcset(rawSrcset: string, baseUrl: string): string {
    const safeCandidates: string[] = [];
    // 按 HTML srcset 候选语法拆分：URL 内非末尾逗号（如 data:text/html,evil）归属同一候选，不拆成新相对路径。
    const pattern = /\s*([^,\s]\S*)(?:(?<=,)|(?:\s+([^,]*))?(?:,|$))/gu;
    for (const match of rawSrcset.matchAll(pattern)) {
        const url = match[1]!.replace(/,+$/u, '');
        const descriptor = match[2]?.trim();
        if (isAllowedReaderUrl(url, baseUrl)) {
            safeCandidates.push(descriptor ? `${url} ${descriptor}` : url);
        }
    }
    return safeCandidates.join(', ');
}

/**
 * 在脱离页面的模板节点里清洗正文：移除可执行或交互元素、事件属性与非白名单协议地址，保留文字、图片与普通链接。
 * 模板内容不会执行脚本或加载图片，因此清洗过程对宿主页面没有副作用。
 */
export function sanitizeReaderArticleHtml(html: string, ownerDocument: Document): string {
    const baseUrl = ownerDocument.location?.href || FALLBACK_BASE_URL;
    const template = ownerDocument.createElement('template');
    template.innerHTML = html;
    for (const element of Array.from(template.content.querySelectorAll(BLOCKED_ELEMENTS))) element.remove();
    for (const element of Array.from(template.content.querySelectorAll('*'))) {
        for (const name of element.getAttributeNames()) {
            if (/^on/iu.test(name)) {
                element.removeAttribute(name);
                continue;
            }
            if (!URL_ATTRIBUTES.test(name)) continue;
            const value = element.getAttribute(name)!;
            if (name.toLowerCase() === 'srcset') {
                const sanitized = sanitizeSrcset(value, baseUrl);
                if (sanitized) element.setAttribute(name, sanitized);
                else element.removeAttribute(name);
            } else if (!isAllowedReaderUrl(value, baseUrl)) {
                element.removeAttribute(name);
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
    return {title: (result.title || page.title || '').trim(), html};
}
