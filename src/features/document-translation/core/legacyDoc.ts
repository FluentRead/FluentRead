/**
 * @file src/features/document-translation/core/legacyDoc.ts
 * 文件职责：实现旧版 Word `.doc` 文档的纯 TypeScript 解析器，覆盖 MS-DOC 二进制（Word 97–2003 及 Word 6/95 回退）、RTF、WordML 2003 XML 与 HTML/MHTML 伪装 `.doc`，并统一生成可供预览与 `.docx` 导出的部件模型。
 * 主要内容：解析 WordDocument FIB、0Table/1Table 中的 Clx/PlcPcd 片段表（区分 UTF-16LE 与压缩 Windows-1252 片段），清理嵌套域代码并重建表格与正文/页眉/脚注/尾注分段；复用 saxes 解析 WordML，复用 rtf 模块解析 RTF。
 * 模块边界：无浏览器或 ZIP I/O 副作用的纯解析算法，不读取 File 对象；压缩包打包与异步调度归 services/legacyOfficeBinary。
 */
import {decodeHTML} from 'entities';
import {SaxesParser} from 'saxes';
import {getDocxPartLabel} from './document';
import type {DocxDocumentPart, DocumentSegment} from './formats/shared';
import {
    createDrmOfficeError,
    createEncryptedOfficeError,
    detectOle2Protection,
    LegacyOfficeError,
    type CfbArchive,
} from './ole2Cfb';
import {
    synthesizeDocxPartXml,
    type LegacyDocXmlBlock,
} from './ooxmlSynthesize';
import {parseRtfDocument} from './rtf';

export interface LegacyDocBlockDraft {
    kind: 'paragraph';
    text: string;
    role: NonNullable<DocumentSegment['role']>;
    headingLevel?: number;
}

export interface LegacyDocTableDraft {
    kind: 'table';
    rows: Array<Array<Array<{text: string; role: NonNullable<DocumentSegment['role']>}>>>;
}

export type LegacyDocDraft = LegacyDocBlockDraft | LegacyDocTableDraft;

export interface LegacyDocSectionDraft {
    path: string;
    rootKind: 'document' | 'hdr' | 'ftr' | 'footnotes' | 'endnotes';
    blocks: LegacyDocDraft[];
}

export interface LegacyDocBuildResult {
    segments: DocumentSegment[];
    parts: DocxDocumentPart[];
}

const WORD97_MAGIC = 0xa5ec;
const WORD6_MAGIC = 0xa5dc;

/** 清理 Word 二进制嵌套域代码（0x13 开始、0x14 分隔、0x15 结束），丢弃域指令并保留可见结果文本。 */
export function stripWordFieldCodes(raw: string): string {
    if (!raw.includes('\u0013') && !raw.includes('\u0014') && !raw.includes('\u0015')) return raw;
    const output: string[] = [];
    let depth = 0;
    let instructionDepth = 0;
    let instructionMask = 0n;
    let sliceStart = 0;
    const flushVisible = (end: number) => {
        if (instructionDepth === 0 && end > sliceStart) output.push(raw.slice(sliceStart, end));
    };
    for (let index = 0; index < raw.length; index += 1) {
        const code = raw.charCodeAt(index);
        if (code === 0x13) {
            flushVisible(index);
            instructionMask |= 1n << BigInt(depth);
            depth += 1;
            instructionDepth += 1;
            sliceStart = index + 1;
        } else if (code === 0x14) {
            flushVisible(index);
            if (depth > 0) {
                const bit = 1n << BigInt(depth - 1);
                if ((instructionMask & bit) !== 0n) {
                    instructionMask &= ~bit;
                    instructionDepth -= 1;
                }
            }
            sliceStart = index + 1;
        } else if (code === 0x15) {
            flushVisible(index);
            if (depth > 0) {
                depth -= 1;
                const bit = 1n << BigInt(depth);
                if ((instructionMask & bit) !== 0n) {
                    instructionMask &= ~bit;
                    instructionDepth -= 1;
                }
            }
            sliceStart = index + 1;
        }
    }
    flushVisible(raw.length);
    return output.join('');
}

function cleanWordSegmentText(raw: string): string {
    return raw
        .replace(/\u000b/gu, '\n')
        .replace(/[\u0000-\u0008\u000e-\u001f\u007f]/gu, '')
        .trim();
}

function parseWordSubdocumentBlocks(raw: string, defaultRole: NonNullable<DocumentSegment['role']>): LegacyDocDraft[] {
    const cleaned = stripWordFieldCodes(raw);
    const blocks: LegacyDocDraft[] = [];
    let activeTable: LegacyDocTableDraft | undefined;
    let currentRow: Array<Array<{text: string; role: NonNullable<DocumentSegment['role']>}>> = [];
    let currentCell: Array<{text: string; role: NonNullable<DocumentSegment['role']>} > = [];

    const flushTable = () => {
        if (currentCell.length > 0) {
            currentRow.push(currentCell);
            currentCell = [];
        }
        if (currentRow.length > 0) {
            activeTable!.rows.push(currentRow);
            currentRow = [];
        }
        if (activeTable && activeTable.rows.length > 0) {
            blocks.push(activeTable);
        }
        activeTable = undefined;
    };

    const chunks = cleaned.split(/[\r\u000c]/u);
    for (const chunk of chunks) {
        if (chunk.includes('\u0007')) {
            const pieces = chunk.split('\u0007');
            activeTable ??= {kind: 'table', rows: []};
            for (let index = 0; index < pieces.length; index += 1) {
                const isLast = index === pieces.length - 1;
                const text = cleanWordSegmentText(pieces[index]);
                if (isLast) {
                    if (text) currentCell.push({text, role: defaultRole});
                    break;
                }
                if (text) currentCell.push({text, role: defaultRole});
                if (currentCell.length === 0 && currentRow.length > 0) {
                    activeTable.rows.push(currentRow);
                    currentRow = [];
                } else {
                    currentRow.push(currentCell);
                    currentCell = [];
                }
            }
            continue;
        }
        const text = cleanWordSegmentText(chunk);
        if (activeTable) {
            if (currentRow.length > 0 || currentCell.length > 0) {
                if (text) currentCell.push({text, role: defaultRole});
                continue;
            }
            flushTable();
        }
        if (text) {
            blocks.push({kind: 'paragraph', text, role: defaultRole});
        }
    }
    flushTable();
    return blocks;
}

function readWordClxText(wordStream: Uint8Array, tableStream: Uint8Array, fcClx: number, lcbClx: number): string {
    if (lcbClx === 0 || fcClx + lcbClx > tableStream.byteLength) {
        throw new LegacyOfficeError('corrupted', 'DOC 文件的片段表偏移无效或已截断');
    }
    const tableView = new DataView(tableStream.buffer, tableStream.byteOffset, tableStream.byteLength);
    let pos = fcClx;
    const end = fcClx + lcbClx;
    while (pos < end && tableStream[pos] === 0x01) {
        if (pos + 3 > end) throw new LegacyOfficeError('corrupted', 'DOC 片段表 Prc 记录损坏');
        const cbGrpprl = tableView.getUint16(pos + 1, true);
        pos += 3 + cbGrpprl;
    }
    if (pos + 5 > end || tableStream[pos] !== 0x02) {
        throw new LegacyOfficeError('corrupted', 'DOC 缺少有效的 PlcPcd 片段表');
    }
    const plcSize = tableView.getUint32(pos + 1, true);
    const plcStart = pos + 5;
    if (plcSize < 4 || plcStart + plcSize > end || (plcSize - 4) % 12 !== 0) {
        throw new LegacyOfficeError('corrupted', 'DOC 片段表长度不合法');
    }

    const pieceCount = (plcSize - 4) / 12;
    const cpBase = plcStart;
    const pcdBase = plcStart + (pieceCount + 1) * 4;
    const cp1252 = new TextDecoder('windows-1252');
    const utf16 = new TextDecoder('utf-16le');
    const pieces: string[] = [];

    for (let index = 0; index < pieceCount; index += 1) {
        const cpStart = tableView.getUint32(cpBase + index * 4, true);
        const cpEnd = tableView.getUint32(cpBase + (index + 1) * 4, true);
        if (cpEnd <= cpStart) continue;
        const charCount = cpEnd - cpStart;
        const fc = tableView.getUint32(pcdBase + index * 8 + 2, true);
        const compressed = (fc & 0x40000000) !== 0;
        const byteOffset = compressed ? (fc & 0x3fffffff) >>> 1 : (fc & 0x3fffffff);
        const byteLength = compressed ? charCount : charCount * 2;
        if (byteOffset >= wordStream.byteLength) continue;
        const safeEnd = Math.min(wordStream.byteLength, byteOffset + byteLength);
        const slice = wordStream.subarray(byteOffset, safeEnd);
        pieces.push(compressed ? cp1252.decode(slice) : utf16.decode(slice));
    }
    return pieces.join('');
}

export function extractLegacyDocSectionsFromCfb(archive: CfbArchive): LegacyDocSectionDraft[] {
    const protection = detectOle2Protection(archive);
    if (protection === 'drm') throw createDrmOfficeError();
    if (protection === 'encrypted') throw createEncryptedOfficeError();

    const wordStream = archive.getStream('WordDocument');
    if (!wordStream || wordStream.byteLength < 32) {
        throw new LegacyOfficeError('corrupted', 'DOC 文件缺少有效的 WordDocument 主流');
    }
    const view = new DataView(wordStream.buffer, wordStream.byteOffset, wordStream.byteLength);
    const wIdent = view.getUint16(0, true);
    const nFib = view.getUint16(2, true);
    const flags = view.getUint16(0x0a, true);

    if (wIdent !== WORD97_MAGIC && wIdent !== WORD6_MAGIC) {
        throw new LegacyOfficeError('corrupted', 'DOC 文件头标识无效，文件可能已损坏');
    }
    if ((flags & 0x0100) !== 0) {
        throw createEncryptedOfficeError();
    }

    if (nFib < 0x00c1) {
        const fcMin = view.getUint32(0x18, true);
        const fcMac = view.getUint32(0x1c, true);
        if (fcMac <= fcMin || fcMac > wordStream.byteLength) {
            throw new LegacyOfficeError('unsupported', '暂不支持该早期 Word 6.0/95 复合文档结构');
        }
        const raw = new TextDecoder('windows-1252').decode(wordStream.subarray(fcMin, fcMac));
        const blocks = parseWordSubdocumentBlocks(raw, 'paragraph');
        return blocks.length > 0 ? [{path: 'word/document.xml', rootKind: 'document', blocks}] : [];
    }

    const tableStreamName = (flags & 0x0200) !== 0 ? '1Table' : '0Table';
    const tableStream = archive.getStream(tableStreamName);
    if (!tableStream) {
        throw new LegacyOfficeError('corrupted', `DOC 文件缺少 ${tableStreamName} 结构流`);
    }

    if (wordStream.byteLength < 34) {
        throw new LegacyOfficeError('corrupted', 'DOC 文件 FIB 长度不足');
    }
    const csw = view.getUint16(32, true);
    const cslwPos = 34 + csw * 2;
    if (cslwPos + 2 > wordStream.byteLength) {
        throw new LegacyOfficeError('corrupted', 'DOC 文件 FibRgW 越界');
    }
    const cslw = view.getUint16(cslwPos, true);
    const lwStart = cslwPos + 2;
    const cbFcPos = lwStart + cslw * 4;
    if (cslw < 11 || cbFcPos + 2 > wordStream.byteLength) {
        throw new LegacyOfficeError('corrupted', 'DOC 文件 FibRgLw 越界');
    }
    const ccpText = view.getUint32(lwStart + 3 * 4, true);
    const ccpFtn = view.getUint32(lwStart + 4 * 4, true);
    const ccpHdd = view.getUint32(lwStart + 5 * 4, true);
    const ccpMcr = view.getUint32(lwStart + 6 * 4, true);
    const ccpAtn = view.getUint32(lwStart + 7 * 4, true);
    const ccpEdn = view.getUint32(lwStart + 8 * 4, true);
    const ccpTxbx = view.getUint32(lwStart + 9 * 4, true);

    const cbRgFcLcb = view.getUint16(cbFcPos, true);
    const clxPairPos = cbFcPos + 2 + 33 * 8;
    if (cbRgFcLcb < 34 || clxPairPos + 8 > wordStream.byteLength) {
        throw new LegacyOfficeError('corrupted', 'DOC 文件 FibRgFcLcb 缺少片段表索引');
    }
    const fcClx = view.getUint32(clxPairPos, true);
    const lcbClx = view.getUint32(clxPairPos + 4, true);

    const fullText = readWordClxText(wordStream, tableStream, fcClx, lcbClx);
    const sections: LegacyDocSectionDraft[] = [];

    const mainRaw = ccpText > 0 ? fullText.slice(0, ccpText) : fullText;
    const txbxOffset = ccpText + ccpFtn + ccpHdd + ccpMcr + ccpAtn + ccpEdn;
    const txbxRaw = ccpTxbx > 0 ? fullText.slice(txbxOffset, txbxOffset + ccpTxbx) : '';
    const mainBlocks = parseWordSubdocumentBlocks(txbxRaw ? `${mainRaw}\r${txbxRaw}` : mainRaw, 'paragraph');
    if (mainBlocks.length > 0) {
        sections.push({path: 'word/document.xml', rootKind: 'document', blocks: mainBlocks});
    }

    if (ccpHdd > 0) {
        const hddRaw = fullText.slice(ccpText + ccpFtn, ccpText + ccpFtn + ccpHdd);
        const hddBlocks = parseWordSubdocumentBlocks(hddRaw, 'header');
        if (hddBlocks.length > 0) {
            sections.push({path: 'word/header1.xml', rootKind: 'hdr', blocks: hddBlocks});
        }
    }
    if (ccpFtn > 0) {
        const ftnRaw = fullText.slice(ccpText, ccpText + ccpFtn);
        const ftnBlocks = parseWordSubdocumentBlocks(ftnRaw, 'note');
        if (ftnBlocks.length > 0) {
            sections.push({path: 'word/footnotes.xml', rootKind: 'footnotes', blocks: ftnBlocks});
        }
    }
    if (ccpEdn > 0) {
        const ednStart = ccpText + ccpFtn + ccpHdd + ccpMcr + ccpAtn;
        const ednRaw = fullText.slice(ednStart, ednStart + ccpEdn);
        const ednBlocks = parseWordSubdocumentBlocks(ednRaw, 'note');
        if (ednBlocks.length > 0) {
            sections.push({path: 'word/endnotes.xml', rootKind: 'endnotes', blocks: ednBlocks});
        }
    }
    return sections;
}

export function extractLegacyDocSectionsFromRtf(bytes: Uint8Array): LegacyDocSectionDraft[] {
    const items = parseRtfDocument(bytes);
    const blocks: LegacyDocDraft[] = [];
    const tableByIndex = new Map<number, LegacyDocTableDraft>();

    for (const item of items) {
        if (!item.table) {
            blocks.push({kind: 'paragraph', text: item.text, role: 'paragraph'});
            continue;
        }
        let table = tableByIndex.get(item.table.table);
        if (!table) {
            table = {kind: 'table', rows: []};
            tableByIndex.set(item.table.table, table);
            blocks.push(table);
        }
        while (table.rows.length <= item.table.row) table.rows.push([]);
        const row = table.rows[item.table.row];
        while (row.length <= item.table.cell) row.push([]);
        row[item.table.cell].push({text: item.text, role: 'paragraph'});
    }
    return blocks.length > 0 ? [{path: 'word/document.xml', rootKind: 'document', blocks}] : [];
}

function classifyWordStyle(styleName: string): {role: NonNullable<DocumentSegment['role']>; headingLevel?: number} {
    const heading = styleName.match(/(?:heading|标题)\s*([1-6])/iu);
    if (heading) return {role: 'heading', headingLevel: Number(heading[1])};
    if (/title/iu.test(styleName)) return {role: 'title', headingLevel: 1};
    return {role: 'paragraph'};
}

export function extractLegacyDocSectionsFromWordMl(xml: string): LegacyDocSectionDraft[] {
    const blocks: LegacyDocDraft[] = [];
    const parser = new SaxesParser({xmlns: false as const});
    let inBody = false;
    let tableDepth = 0;
    let activeTable: LegacyDocTableDraft | undefined;
    let activeRow: Array<Array<{text: string; role: NonNullable<DocumentSegment['role']>}>> | undefined;
    let activeCell: Array<{text: string; role: NonNullable<DocumentSegment['role']>} > | undefined;
    let inParagraph = false;
    let inText = false;
    let pText = '';
    let pStyle = '';
    let isList = false;

    parser.on('opentag', (tag) => {
        const name = tag.name;
        if (name === 'w:body') {inBody = true; return;}
        if (!inBody) return;
        if (name === 'w:tbl') {
            tableDepth += 1;
            if (tableDepth === 1) {
                activeTable = {kind: 'table', rows: []};
                blocks.push(activeTable);
            }
        } else if (tableDepth === 1 && name === 'w:tr') {
            activeRow = [];
            activeTable!.rows.push(activeRow);
        } else if (tableDepth === 1 && name === 'w:tc') {
            activeCell = [];
            activeRow?.push(activeCell);
        } else if (name === 'w:p') {
            inParagraph = true;
            pText = '';
            pStyle = '';
            isList = false;
        } else if (inParagraph && name === 'w:pStyle') {
            pStyle = String(tag.attributes['w:val'] ?? '');
        } else if (inParagraph && (name === 'w:listPr' || name === 'w:numPr')) {
            isList = true;
        } else if (inParagraph && name === 'w:t') {
            inText = true;
        } else if (inParagraph && name === 'w:br') {
            pText += '\n';
        } else if (inParagraph && name === 'w:tab') {
            pText += '\t';
        }
    });
    parser.on('closetag', (tag) => {
        const name = tag.name;
        if (name === 'w:body') {inBody = false; return;}
        if (!inBody) return;
        if (name === 'w:t') {
            inText = false;
        } else if (name === 'w:p' && inParagraph) {
            inParagraph = false;
            const text = pText.replace(/\u0000/gu, '').trim();
            if (text) {
                if (tableDepth > 0 && activeCell) {
                    activeCell.push({text, role: 'paragraph'});
                } else {
                    const style = classifyWordStyle(pStyle);
                    const role = style.role !== 'paragraph' ? style.role : (isList ? 'list-item' : 'paragraph');
                    blocks.push({kind: 'paragraph', text, role, headingLevel: style.headingLevel});
                }
            }
        } else if (tableDepth === 1 && name === 'w:tc') {
            activeCell = undefined;
        } else if (tableDepth === 1 && name === 'w:tr') {
            activeRow = undefined;
        } else if (name === 'w:tbl' && tableDepth > 0) {
            tableDepth -= 1;
            if (tableDepth === 0) activeTable = undefined;
        }
    });
    const append = (text: string) => {if (inText) pText += text;};
    parser.on('text', append);
    parser.on('cdata', append);
    try {
        parser.write(xml).close();
    } catch {
        throw new LegacyOfficeError('corrupted', 'WordML 文档 XML 结构无效');
    }
    return blocks.length > 0 ? [{path: 'word/document.xml', rootKind: 'document', blocks}] : [];
}

function htmlFragmentToText(fragment: string): string {
    const withBreaks = fragment
        .replace(/<br\s*\/?>/giu, '\n')
        .replace(/<[^>]+>/gu, ' ');
    return decodeHTML(withBreaks)
        .replace(/[ \t\f\v]+/gu, ' ')
        .replace(/ *\n */gu, '\n')
        .trim();
}

export function extractLegacyDocSectionsFromHtml(html: string): LegacyDocSectionDraft[] {
    const stripped = html
        .replace(/<!--[\s\S]*?-->/gu, '')
        .replace(/<(?:head|script|style|xml|noscript)\b[\s\S]*?<\/(?:head|script|style|xml|noscript)\s*>/giu, '');
    const blocks: LegacyDocDraft[] = [];
    const tokenPattern = /<table\b[^>]*>[\s\S]*?<\/table\s*>|<(h[1-6]|p|li|blockquote|pre)\b[^>]*>([\s\S]*?)<\/\1\s*>/giu;
    let match = tokenPattern.exec(stripped);

    while (match) {
        if (!match[1]) {
            const rows: LegacyDocTableDraft['rows'] = [];
            for (const rowMatch of match[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)) {
                const rowCells: Array<Array<{text: string; role: NonNullable<DocumentSegment['role']>}>> = [];
                for (const cellMatch of rowMatch[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/giu)) {
                    const text = htmlFragmentToText(cellMatch[1]);
                    rowCells.push(text ? [{text, role: 'paragraph'}] : []);
                }
                if (rowCells.some((cell) => cell.length > 0)) rows.push(rowCells);
            }
            if (rows.length > 0) blocks.push({kind: 'table', rows});
        } else {
            const tag = match[1].toLowerCase();
            const text = htmlFragmentToText(match[2]);
            if (text) {
                if (tag.startsWith('h')) {
                    const level = Number(tag.slice(1));
                    blocks.push({kind: 'paragraph', text, role: level === 1 ? 'title' : 'heading', headingLevel: level});
                } else {
                    blocks.push({kind: 'paragraph', text, role: tag === 'li' ? 'list-item' : 'paragraph'});
                }
            }
        }
        match = tokenPattern.exec(stripped);
    }

    if (blocks.length === 0) {
        const fallback = htmlFragmentToText(stripped);
        for (const line of fallback.split(/\n+/u)) {
            const trimmed = line.trim();
            if (trimmed) blocks.push({kind: 'paragraph', text: trimmed, role: 'paragraph'});
        }
    }
    return blocks.length > 0 ? [{path: 'word/document.xml', rootKind: 'document', blocks}] : [];
}

export function buildLegacyDocParts(sections: readonly LegacyDocSectionDraft[]): LegacyDocBuildResult {
    const segments: DocumentSegment[] = [];
    const parts: DocxDocumentPart[] = [];

    for (const section of sections) {
        const label = getDocxPartLabel(section.path);
        let sectionSegCount = 0;
        const xmlBlocks: LegacyDocXmlBlock[] = [];

        const pushSegment = (text: string, role: NonNullable<DocumentSegment['role']>): number => {
            const id = segments.length;
            segments.push({
                id,
                source: text,
                contextLabel: sectionSegCount === 0 ? label : undefined,
                pathLabel: label,
                role,
            });
            sectionSegCount += 1;
            return id;
        };

        for (const block of section.blocks) {
            if (block.kind === 'paragraph') {
                const segmentIndex = pushSegment(block.text, block.role);
                xmlBlocks.push({
                    kind: 'paragraph',
                    text: block.text,
                    segmentIndex,
                    role: block.role,
                    headingLevel: block.headingLevel,
                });
            } else {
                const rows = block.rows.map((row) => row.map((cell) => cell.map((item) => ({
                    text: item.text,
                    role: item.role,
                    segmentIndex: pushSegment(item.text, item.role),
                }))));
                xmlBlocks.push({kind: 'table', rows});
            }
        }

        if (sectionSegCount > 0) {
            const synthesized = synthesizeDocxPartXml(xmlBlocks, section.rootKind);
            parts.push({
                path: section.path,
                source: synthesized.source,
                paragraphSegments: synthesized.paragraphSegments,
            });
        }
    }

    return {segments, parts};
}
