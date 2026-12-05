/**
 * @file src/core/stats/translationStatsMeasure.ts
 * 文件职责：以单次遍历统计单条或批量翻译原文的段落数与 Unicode 码点字符数，为翻译统计提供零副作用的文本规模度量。
 * 主要内容：正确处理 UTF-16 代理对，把非字符串槽位按空文本计段以保持段落数与请求一致，避免对译文和 UTF-8 字节做无用二次扫描。
 * 模块边界：本文件只返回段落数与字符数两个数值，不保存、截取或转换原文，也不依赖浏览器 API、配置或存储。
 */

export interface TranslationTextSize {
    segmentCount: number;
    chars: number;
}

function countCodePoints(text: string): number {
    let chars = 0;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        chars += 1;
        if (code >= 0xD800 && code <= 0xDBFF && index + 1 < text.length) {
            const next = text.charCodeAt(index + 1);
            if (next >= 0xDC00 && next <= 0xDFFF) index += 1;
        }
    }
    return chars;
}

/** 统计单条或批量原文的段落数与字符数；非字符串槽位按空文本计段。 */
export function measureTranslationText(value: string | readonly unknown[]): TranslationTextSize {
    if (typeof value === 'string') {
        return {segmentCount: 1, chars: countCodePoints(value)};
    }
    let chars = 0;
    for (const segment of value) {
        if (typeof segment === 'string') chars += countCodePoints(segment);
    }
    return {segmentCount: value.length, chars};
}
