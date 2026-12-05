/**
 * @file src/features/document-translation/core/officeTextFilter.ts
 * 文件职责：为 PowerPoint（`.ppt`/`.pptx`）与 Excel（`.xls`/`.xlsx`）提供轻量无依赖的可译文本判定函数，解除旧版二进制解析器对完整 OOXML 解析器的静态耦合。
 * 主要内容：导出 `isTranslatablePptxText` 与 `isTranslatableXlsxText`，过滤纯数字、版本号、日期、UUID、网址、邮箱与字面量，同时保留合法正文与表格文本。
 * 模块边界：仅包含无副作用的纯正则判定函数，不依赖 SaxesParser、JSZip 或浏览器 API；`pptxXml.ts` 与 `xlsxXml.ts` 保持原名重导出以维持公共契约稳定。
 */

/** 过滤幻灯片中纯数字、版本号、网址、邮箱与代码标识符，避免无意义送翻或破坏编号占位。 */
export function isTranslatablePptxText(value: string): boolean {
    const trimmed = value.trim();
    return /\p{L}/u.test(trimmed)
        && !/^(?:[a-z][\w+.-]*:\/\/|mailto:|www\.)\S+$|^[^@\s]+@[^@\s]+\.[^@\s]+$/iu.test(trimmed)
        && !/^(?:true|false|null|NaN|#[0-9a-f]{3,8}|v?\d+(?:\.\d+)+[\w.-]*|[\d.]+e[+-]?\d+|\d{4}-\d{2}-\d{2}[Tt]\d.*|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/iu.test(trimmed);
}

/** Excel 中不含 `<f>` 的字符串单元格不会被当作公式求值，因此保留 `-`、`+`、`@` 开头的普通文本，只跳过非文字与纯链接/邮箱。 */
export function isTranslatableXlsxText(value: string): boolean {
    return /\p{L}/u.test(value)
        && !/^(?:true|false|null|NaN|[\d.]+e[+-]?\d+|\d{4}-\d{2}-\d{2}[Tt]\d.*|[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/iu.test(value)
        && !/^(?:[a-z][\w+.-]*:\/\/|mailto:|www\.)\S+$|^[^@\s]+@[^@\s]+\.[^@\s]+$/iu.test(value);
}
