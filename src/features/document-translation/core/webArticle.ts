/**
 * @file src/features/document-translation/core/webArticle.ts
 * 文件职责：维护文档工作台中网页正文的读取契约——已保存正文的续读，以及阅读器模式把当前页正文送入工作台的暂存载荷。
 * 主要内容：定义历史正文与阅读器的路由参数及暂存标识格式、校验来源链接与续读位置；校验并归一化阅读器载荷（标题、正文 HTML、来源地址），把载荷封装为带标题的独立 HTML 文件，供按网页文章身份导入与保存。
 * 模块边界：仅处理值，不读取页面 DOM 或标签页，不访问网络，不写入历史；正文提取在内容脚本完成，暂存读写由后台服务负责。
 */
export const WEB_ARTICLE_PARAMETER = 'article';
/** 阅读器模式：工作台启动时用该参数向后台换取暂存的当前页正文。 */
export const READER_ARTICLE_PARAMETER = 'reader';
export const READER_ARTICLE_ID_PATTERN = /^[a-f0-9]{32}$/u;
/** 正文 HTML 的上限；超过时拒绝，避免把整页源码塞进工作台。 */
export const READER_ARTICLE_MAX_HTML_CHARACTERS = 2 * 1024 * 1024;
const READER_ARTICLE_MAX_TITLE_CHARACTERS = 500;

export interface ReaderArticlePayload {
    readonly title: string;
    readonly html: string;
    readonly url: string;
}

export function isReaderArticleId(value: unknown): value is string {
    return typeof value === 'string' && READER_ARTICLE_ID_PATTERN.test(value);
}

/** 校验内容脚本发来的阅读器载荷：标题与正文必须是长度有界的非空字符串，来源必须是 http(s) 地址。 */
export function normalizeReaderArticlePayload(value: unknown): ReaderArticlePayload | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as {title?: unknown; html?: unknown; url?: unknown};
    if (typeof candidate.title !== 'string' || typeof candidate.html !== 'string') return null;
    const title = candidate.title.trim().slice(0, READER_ARTICLE_MAX_TITLE_CHARACTERS);
    const html = candidate.html.trim();
    if (!title || !html || html.length > READER_ARTICLE_MAX_HTML_CHARACTERS) return null;
    const url = normalizeWebArticleUrl(candidate.url);
    return url ? {title, html, url} : null;
}

/** 把正文封装为带标题的独立 HTML 文件，标题按文本转义后再写入 <title>。 */
export function createReaderArticleFile(payload: ReaderArticlePayload): File {
    const escape = (text: string) => text
        .replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
    const html = `<!doctype html>\n<html><head><meta charset="utf-8"><title>${escape(payload.title)}</title></head><body>${payload.html}</body></html>`;
    // 文件名去掉路径与通配符；标题只剩符号时退回通用名称，避免生成无法辨认的文件名。
    const stem = payload.title.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '_').slice(0, 120);
    return new File([html], `${/[\p{L}\p{N}]/u.test(stem) ? stem : 'article'}.html`, {type: 'text/html;charset=utf-8'});
}

export function normalizeWebArticleUrl(value: unknown, base?: string): string | null {
    if (typeof value !== 'string' || !value.trim() || value.length > 8192) return null;
    try {
        const url = new URL(value, base);
        return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
            ? url.href : null;
    } catch {
        return null;
    }
}

/** 相同转载内容在不同网址各自保存原文链接及阅读位置。 */
export function webArticleIdentityBytes(sourceUrl: string, html: Uint8Array): Uint8Array {
    const prefix = new TextEncoder().encode(`fluentread:web-article\0${sourceUrl}\0`);
    const identity = new Uint8Array(prefix.length + html.length);
    identity.set(prefix);
    identity.set(html, prefix.length);
    return identity;
}

export function normalizeWebArticleProgress(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}
