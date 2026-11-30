/**
 * @file src/features/writing-assistant/markdown.ts
 * 文件职责：把写作草稿的安全 Markdown 转成纯文本站点可直接插入或复制的可读纯文本。
 * 主要内容：复用阅读回答的块与行内解析，保留段落、引用前缀、嵌套列表缩进与编号、代码和表格单元格；清除闭合删除线语法，链接与图片支持嵌套方括号标签并只保留文字与地址。
 * 模块边界：仅转换字符串，不操作 DOM、不生成 HTML、不访问链接；沿用安全 Markdown 子集，不扩展共享预览解析器。
 */
import {readingAnswerBlocks, readingAnswerSpans} from '@/src/features/reading-assistant/answer/public';

// 先保护代码、转义字符和链接地址，防止把 URL 中的下划线等内容当作强调语法；链接标签支持一层嵌套方括号。
const inlineLiteral = /\\([\\`*{}\[\]()#+.!_>~-])|`([^`\n]+)`|!?\[((?:\\.|[^\[\]\\\n]|\[(?:\\.|[^\[\]\\\n])*\])*)\]\(\s*(<[^>\n]*>|(?:\\.|[^()\s\\]|\([^()\n]*\))*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/gu;
const unescapePunctuation = (text: string) => text.replace(/\\([\\`*{}\[\]()#+.!_>~-])/gu, '$1');
const stripStrikethrough = (text: string) => text.replace(/~~([^~\n]+?)~~/gu, '$1');
const plainSpans = (text: string) => stripStrikethrough(readingAnswerSpans(stripStrikethrough(text)).map(span => span.text).join(''));
const INDENTED_LIST_ITEM = /^([ \t]*)([-*+]|\d+[.)])\s+(.+)$/u;
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})/u;

function plainInline(text: string): string {
    const literals: string[] = [];
    let marker = '\uE000';
    while (text.includes(marker)) marker += '\uE000';
    // 不含输入字符的占位符让外层强调仍可成对解析，恢复时不会误替换用户原文。
    const protectedText = text.replace(inlineLiteral, (_match, escaped: string | undefined, code: string | undefined, label: string, destination: string) => {
        let literal: string;
        if (escaped !== undefined) literal = escaped;
        else if (code !== undefined) literal = code;
        else {
            const title = plainInline(label);
            const url = unescapePunctuation(destination.startsWith('<') ? destination.slice(1, -1) : destination);
            literal = title && url && title !== url ? `${title} (${url})` : title || url;
        }
        const placeholder = `${marker}${literals.length}${marker}`;
        literals.push(literal);
        return placeholder;
    });
    return plainSpans(protectedText).replace(new RegExp(`${marker}(\\d+)${marker}`, 'gu'), (_match, index: string) => literals[Number(index)]);
}

function projectStandardBlocks(chunk: string): string[] {
    return readingAnswerBlocks(chunk).map(block => {
        if (block.kind === 'code') return block.text;
        if (block.kind === 'quote') {
            return block.text.split('\n').map(line => `> ${plainInline(line)}`.trimEnd()).join('\n');
        }
        if (block.kind === 'table') return [block.headers, ...block.rows].map(row => row.map(plainInline).join('\t')).join('\n');
        return plainInline((block as {text: string}).text);
    }).filter(text => text !== '');
}

function projectListLines(lines: string[]): string {
    const counters = new Map<number, number>();
    const projected: string[] = [];
    for (const line of lines) {
        const match = line.match(INDENTED_LIST_ITEM)!;
        const indent = match[1].replace(/\t/gu, '  ');
        const depth = indent.length;
        for (const level of [...counters.keys()]) {
            if (level > depth) counters.delete(level);
        }
        const marker = match[2];
        const ordered = /^\d/u.test(marker);
        if (ordered) {
            const next = counters.has(depth) ? counters.get(depth)! + 1 : Number.parseInt(marker, 10);
            counters.set(depth, next);
            projected.push(`${indent}${next}. ${plainInline(match[3])}`);
        } else {
            counters.delete(depth);
            projected.push(`${indent}• ${plainInline(match[3])}`);
        }
    }
    return projected.join('\n');
}

/** 代码原样保留，引用保留 > 前缀，嵌套列表保留缩进，删除线与强调移除显示标记；表格用制表符分列，链接地址始终只是文本。 */
export function writingPlainText(markdown: string): string {
    const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
    const blocks: string[] = [];
    let buffer: string[] = [];
    let fenceClose: RegExp | null = null;
    const flushBuffer = () => {
        if (!buffer.length) return;
        blocks.push(...projectStandardBlocks(buffer.join('\n')));
        buffer = [];
    };

    let index = 0;
    while (index < lines.length) {
        const line = lines[index];
        if (fenceClose) {
            buffer.push(line);
            if (fenceClose.test(line.trim())) fenceClose = null;
            index += 1;
            continue;
        }
        const fence = line.match(FENCE_LINE);
        if (fence) {
            buffer.push(line);
            fenceClose = new RegExp(`^${fence[1][0]}{${fence[1].length},}\\s*$`, 'u');
            index += 1;
            continue;
        }
        const listStart = line.match(INDENTED_LIST_ITEM);
        if (listStart) {
            flushBuffer();
            const listLines = [line];
            const rootOrdered = /^\d/u.test(listStart[2]);
            const rootDepth = listStart[1].replace(/\t/gu, '  ').length;
            index += 1;
            while (index < lines.length) {
                const nextMatch = lines[index].match(INDENTED_LIST_ITEM);
                if (!nextMatch) break;
                const nextDepth = nextMatch[1].replace(/\t/gu, '  ').length;
                if (nextDepth === rootDepth && /^\d/u.test(nextMatch[2]) !== rootOrdered) break;
                listLines.push(lines[index]);
                index += 1;
            }
            blocks.push(projectListLines(listLines));
            continue;
        }
        buffer.push(line);
        index += 1;
    }
    flushBuffer();
    return blocks.join('\n\n');
}
