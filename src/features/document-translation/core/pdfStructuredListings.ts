/**
 * @file src/features/document-translation/core/pdfStructuredListings.ts
 * 文件职责：辨认 PDF 中被拆成公式和正文的多行 JSON 示例。
 * 主要内容：按阅读顺序检查等宽行、同栏连续性、外层定界符和多行字段结构。
 * 模块边界：只返回应保留原文的版面块，不拼接段落、不修改字形或阅读顺序。
 */
import type {PdfLayoutBlock} from './pdfLayoutGeometry';

// PDF 可能在引号内部折行，也可能打乱相邻闭括号的提取顺序。只检查结构证据，不执行或修复示例。
function hasObjectFields(lines: string[]): boolean {
    const skeleton = lines.join('\n').replace(/\\./gu, '_').replace(/"[^"]*"/gu, '""');
    if (skeleton.split('\n').filter(line => /""\s*:/u.test(line)).length < 2) return false;
    if (skeleton.split('{').length !== skeleton.split('}').length || skeleton.split('[').length !== skeleton.split(']').length) return false;
    const punctuation = skeleton.replace(/""|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu, '');
    return !/[^\s{}[\],:]/u.test(punctuation);
}

/** 外层括号必须独占首尾行且对齐，避免误保护夹有代码的普通段落。 */
export function pdfStructuredListings(blocks: readonly PdfLayoutBlock[]): Set<PdfLayoutBlock> {
    const preserved = new Set<PdfLayoutBlock>();
    let start = -1;
    let text: string[] = [];
    for (const [index, block] of blocks.entries()) {
        const lines = block.lines;
        if ((block.kind !== 'text' && block.kind !== 'formula') || !lines?.length
            || !lines.every(line => line.fontFamily === 'monospace')) {
            start = -1;
            continue;
        }
        const previous = blocks[index - 1];
        if (start >= 0 && (block.column !== previous.column || block.y < previous.y
            || block.y - previous.y - previous.height > block.fontSize)) start = -1;
        if (start < 0) {
            const first = lines[0].text.trim();
            if (first !== '{' && first !== '[') continue;
            start = index;
            text = [];
        }
        for (const line of lines) text.push(line.text.trim());
        const last = lines[lines.length - 1];
        if (text[text.length - 1] !== (text[0] === '{' ? '}' : ']')
            || Math.abs(last.x - blocks[start].lines![0].x) > block.fontSize / 2) continue;
        if (hasObjectFields(text)) {
            for (let i = start; i <= index; i++) preserved.add(blocks[i]);
        }
        start = -1;
    }
    return preserved;
}
