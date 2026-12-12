/**
 * @file src/shared/text/ascii.ts
 * 文件职责：提供零分配纯 ASCII 字符串判定，供术语匹配、术语保护与上下文回显规范化跳过冗余 NFKC 归一化。
 * 主要内容：导出 isAsciiText，逐码元检查字符串是否全部位于 U+0000–U+007F 范围内。
 * 模块边界：无任何外部或浏览器依赖，不修改输入字符串，不涉及语言识别或编码转换。
 */
export function isAsciiText(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        if (value.charCodeAt(index) >= 0x80) return false;
    }
    return true;
}
