/**
 * @file src/features/document-translation/core/rtf.ts
 * 文件职责：实现纯 TypeScript 的 RTF 富文本格式解析器，支持将伪装为 `.doc` 的 RTF 文档还原为段落与表格结构。
 * 主要内容：基于分组栈跳过字体表/样式表/图片/域指令等非正文目标，保留域结果文本；支持 `\\ansicpgN` 代码页与双字节 CJK `\\'hh` 缓冲解码、`\\uN`/`\\ucN` Unicode 转义及 `\\cell`/`\\row` 表格单元提取。
 * 模块边界：无浏览器或文件 I/O 副作用的纯解析算法，输出供 legacyDoc 统一构造 Word 文档部件。
 */
import {decodeBytesWithLabel} from './officeSniff';

export interface RtfExtractedParagraph {
    text: string;
    table?: {table: number; row: number; cell: number};
}

const CODEPAGE_MAP: Readonly<Record<number, string>> = {
    874: 'windows-874',
    932: 'shift_jis',
    936: 'gb18030',
    949: 'euc-kr',
    950: 'big5',
    1250: 'windows-1250',
    1251: 'windows-1251',
    1252: 'windows-1252',
    1253: 'windows-1253',
    1254: 'windows-1254',
    1255: 'windows-1255',
    1256: 'windows-1256',
    1257: 'windows-1257',
    1258: 'windows-1258',
    65001: 'utf-8',
};

const SKIPPED_DESTINATIONS = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'listtable',
    'listoverridetable',
    'revtbl',
    'fldinst',
    'mmathpr',
    'themedata',
    'colorschememapping',
    'datastore',
    'latentstyles',
    'xmlnstbl',
    'generator',
    'rsidtbl',
]);

const SPECIAL_WORDS: Readonly<Record<string, string>> = {
    tab: '\t',
    line: '\n',
    emdash: '\u2014',
    endash: '\u2013',
    lquote: '\u2018',
    rquote: '\u2019',
    ldblquote: '\u201c',
    rdblquote: '\u201d',
    bullet: '\u2022',
};

interface RtfGroupState {
    uc: number;
    skip: boolean;
    ignorable: boolean;
}

export function parseRtfDocument(bytes: Uint8Array): RtfExtractedParagraph[] {
    const source = new TextDecoder('latin1').decode(bytes);
    const paragraphs: RtfExtractedParagraph[] = [];
    const stack: RtfGroupState[] = [{uc: 1, skip: false, ignorable: false}];
    let charset = 'windows-1252';
    let buffer = '';
    let hexBytes: number[] = [];
    let unicodeSkip = 0;

    let inTable = false;
    let tableIndex = -1;
    let rowIndex = 0;
    let cellIndex = 0;
    let rowHadCell = false;

    const flushHex = () => {
        if (hexBytes.length === 0) return;
        buffer += decodeBytesWithLabel(new Uint8Array(hexBytes), charset);
        hexBytes = [];
    };

    const flushParagraph = (asTableCell: boolean) => {
        flushHex();
        const text = buffer.replace(/\u0000/gu, '').trim();
        buffer = '';
        if (!text) return;
        if (asTableCell) {
            if (!inTable) {
                inTable = true;
                tableIndex += 1;
                rowIndex = 0;
                cellIndex = 0;
            }
            paragraphs.push({text, table: {table: tableIndex, row: rowIndex, cell: cellIndex}});
        } else {
            inTable = false;
            paragraphs.push({text});
        }
    };

    const top = () => stack[stack.length - 1];
    let cursor = 0;

    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === '{') {
            flushHex();
            const current = top();
            stack.push({uc: current.uc, skip: current.skip, ignorable: false});
            cursor += 1;
            continue;
        }
        if (ch === '}') {
            flushHex();
            if (stack.length > 1) stack.pop();
            cursor += 1;
            continue;
        }
        if (ch === '\r' || ch === '\n') {
            cursor += 1;
            continue;
        }
        if (ch === '\\') {
            cursor += 1;
            if (cursor >= source.length) break;
            const next = source[cursor];

            if (next === "'" && cursor + 2 < source.length) {
                const hex = source.slice(cursor + 1, cursor + 3);
                cursor += 3;
                if (unicodeSkip > 0) {
                    unicodeSkip -= 1;
                    continue;
                }
                if (!top().skip && /^[0-9a-f]{2}$/iu.test(hex)) {
                    hexBytes.push(Number.parseInt(hex, 16));
                }
                continue;
            }

            flushHex();

            if (next === '*') {
                top().ignorable = true;
                cursor += 1;
                continue;
            }
            if (next === '\\' || next === '{' || next === '}') {
                cursor += 1;
                if (unicodeSkip > 0) {unicodeSkip -= 1; continue;}
                if (!top().skip) buffer += next;
                continue;
            }
            if (next === '~' || next === '_' || next === '-') {
                cursor += 1;
                if (!top().skip) {
                    if (next === '~') buffer += '\u00a0';
                    else if (next === '_') buffer += '-';
                }
                continue;
            }
            if (next === '\r' || next === '\n') {
                cursor += 1;
                if (!top().skip) flushParagraph(false);
                continue;
            }
            if (!/[a-z]/iu.test(next)) {
                cursor += 1;
                continue;
            }

            const wordStart = cursor;
            while (cursor < source.length && /[a-z]/iu.test(source[cursor])) cursor += 1;
            const word = source.slice(wordStart, cursor).toLowerCase();

            let param: number | undefined;
            if (cursor < source.length && (source[cursor] === '-' || /[0-9]/u.test(source[cursor]))) {
                const numStart = cursor;
                if (source[cursor] === '-') cursor += 1;
                while (cursor < source.length && /[0-9]/u.test(source[cursor])) cursor += 1;
                param = Number.parseInt(source.slice(numStart, cursor), 10);
            }
            if (cursor < source.length && source[cursor] === ' ') cursor += 1;

            const state = top();
            if (word === 'ansicpg' && param !== undefined && Object.hasOwn(CODEPAGE_MAP, param)) {
                charset = CODEPAGE_MAP[param];
                continue;
            }
            if (word === 'uc' && param !== undefined && param >= 0) {
                state.uc = param;
                continue;
            }
            if (SKIPPED_DESTINATIONS.has(word) || (state.ignorable && word !== 'fldrslt')) {
                state.skip = true;
                state.ignorable = false;
                continue;
            }
            state.ignorable = false;
            if (state.skip) continue;

            if (word === 'u' && param !== undefined) {
                const codeUnit = param < 0 ? param + 65536 : param;
                buffer += String.fromCharCode(codeUnit & 0xffff);
                unicodeSkip = state.uc;
            } else if (word === 'par') {
                flushParagraph(false);
            } else if (word === 'cell') {
                flushParagraph(true);
                cellIndex += 1;
                rowHadCell = true;
            } else if (word === 'row') {
                if (rowHadCell) {
                    rowIndex += 1;
                    cellIndex = 0;
                    rowHadCell = false;
                }
            } else if (Object.hasOwn(SPECIAL_WORDS, word)) {
                buffer += SPECIAL_WORDS[word];
            }
            continue;
        }

        flushHex();
        cursor += 1;
        if (unicodeSkip > 0) {
            unicodeSkip -= 1;
            continue;
        }
        if (!top().skip) buffer += ch;
    }

    flushParagraph(false);
    return paragraphs;
}
