/**
 * @file src/features/document-translation/content/readerArticleCapture.ts
 * 文件职责：在内容脚本中提取当前页面的可读正文，供阅读器模式把正文送入文档翻译工作台，而不受原网站 DOM 与排版约束。
 * 主要内容：按需加载 Defuddle 正文提取器，在当前文档上同步解析出标题与正文 HTML；清洗正文中的可执行或交互元素、事件属性与脚本地址；没有可用正文时返回 null。
 * 模块边界：本文件属于文档翻译的 content 侧适配层，只读取传入文档、不修改页面 DOM、不发送消息、不访问扩展存储；载荷校验、暂存与打开工作台由后台与 core 负责。
 */
import {loadReadablePageExtractor} from '@/src/services/translation/context/readableExtractor';

export interface ReaderArticleDraft {
    readonly title: string;
    readonly html: string;
}

const BLOCKED_ELEMENTS = 'script, style, iframe, frame, object, embed, link, meta, form, input, button, textarea, select, noscript, canvas, svg';
const URL_ATTRIBUTES = /^(?:href|src|action|formaction|xlink:href|srcset|poster|data)$/iu;
const SCRIPT_URL = /^\s*(?:javascript|vbscript|data:text\/html|data:image\/svg\+xml)/iu;

/**
 * 在脱离页面的模板节点里清洗正文：移除可执行或交互元素、事件属性与脚本地址，保留文字、图片与普通链接。
 * 模板内容不会执行脚本或加载图片，因此清洗过程对宿主页面没有副作用。
 */
export function sanitizeReaderArticleHtml(html: string, ownerDocument: Document): string {
    const template = ownerDocument.createElement('template');
    template.innerHTML = html;
    for (const element of Array.from(template.content.querySelectorAll(BLOCKED_ELEMENTS))) element.remove();
    for (const element of Array.from(template.content.querySelectorAll('*'))) {
        for (const name of element.getAttributeNames()) {
            const value = element.getAttribute(name);
            if (/^on/iu.test(name) || (value !== null && URL_ATTRIBUTES.test(name) && SCRIPT_URL.test(value))) element.removeAttribute(name);
        }
    }
    // 序列化从子节点完成：不依赖模板 innerHTML 读取器在各国 DOM 实现中的差异。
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
