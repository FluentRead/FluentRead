/**
 * @file src/shared/text/htmlEscape.ts
 * 文件职责：提供跨文档预览、双语归档与 Office XML 导出共用的 HTML/XML 特殊字符转义函数，统一文本安全转义口径。
 * 主要内容：提供将单引号转为 `&#39;` 的 `escapeHtml` 与遵循 XML 预定义实体将单引号转为 `&apos;` 的 `escapeXml`。
 * 模块边界：位于 src/shared 文本工具层，只处理纯字符串字符转义，不解析标签、不清洗 DOM，也不执行字符实体解码。
 */

const MARKUP_ESCAPE_NEEDED = /[&<>"']/u;
const MARKUP_ESCAPE_RE = /[&<>"']/gu;
const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};
const XML_ESCAPE_MAP: Readonly<Record<string, string>> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
};

/** 转义 HTML 文本与属性中的五个保留字符，单引号使用数字实体 `&#39;`。 */
export function escapeHtml(value: string): string {
    return MARKUP_ESCAPE_NEEDED.test(value)
        ? value.replace(MARKUP_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]!)
        : value;
}

/** 转义 XML 文本与属性中的五个预定义实体字符，单引号使用 `&apos;`。 */
export function escapeXml(value: string): string {
    return MARKUP_ESCAPE_NEEDED.test(value)
        ? value.replace(MARKUP_ESCAPE_RE, (ch) => XML_ESCAPE_MAP[ch]!)
        : value;
}
