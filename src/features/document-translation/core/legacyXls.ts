/**
 * @file src/features/document-translation/core/legacyXls.ts
 * 文件职责：实现旧版 Excel `.xls` 电子表格的纯 TypeScript 解析器，覆盖 BIFF8/BIFF5 二进制工作簿、SpreadsheetML 2003 XML、HTML 表格与 CSV/TSV 伪装 `.xls`，并统一合成工作表模型。
 * 主要内容：支持 BIFF `FILEPASS` 加密检测、`CODEPAGE` 编码识别、`BOUNDSHEET` 工作表发现、`SST` 跨 `CONTINUE` 变编码拼接及 `LABELSST`/`LABEL`/`RSTRING`/`NUMBER`/`RK`/`MULRK`/`BOOLERR`/`FORMULA` 记录；兼容 SpreadsheetML 稀疏索引与 HTML `colspan`。
 * 模块边界：无浏览器或 ZIP I/O 副作用的纯解析算法，复用 officeTextFilter 的可译文本判定与 ooxmlSynthesize 的工作表 XML 合成，不负责归档打包。
 */
import {decodeHTML} from 'entities';
import {SaxesParser} from 'saxes';
import {readDelimitedCells} from './delimited';
import type {DocumentSegment, XlsxDocumentSheet} from './formats/shared';
import {decodeBytesWithLabel} from './officeSniff';
import {
    createDrmOfficeError,
    createEncryptedOfficeError,
    detectOle2Protection,
    LegacyOfficeError,
    type CfbArchive,
} from './ole2Cfb';
import {
    columnIndexToLetters,
    synthesizeXlsxWorksheetXml,
    type LegacyXlsCell,
} from './ooxmlSynthesize';
import {isTranslatableXlsxText} from './officeTextFilter';

export interface LegacyXlsSheetDraft {
    name: string;
    cells: Array<Omit<LegacyXlsCell, 'segmentIndex'>>;
}

export interface LegacyXlsBuildResult {
    segments: DocumentSegment[];
    sheets: XlsxDocumentSheet[];
}

interface BiffRecord {
    opcode: number;
    offset: number;
    payload: Uint8Array;
}

const BIFF_EOF = 0x000a;
const BIFF_FORMULA = 0x0006;
const BIFF_FILEPASS = 0x002f;
const BIFF_CONTINUE = 0x003c;
const BIFF_CODEPAGE = 0x0042;
const BIFF_BOUNDSHEET = 0x0085;
const BIFF_MULRK = 0x00bd;
const BIFF_RSTRING = 0x00d6;
const BIFF_SST = 0x00fc;
const BIFF_LABELSST = 0x00fd;
const BIFF_NUMBER = 0x0203;
const BIFF_LABEL = 0x0204;
const BIFF_BOOLERR = 0x0205;
const BIFF_RK = 0x027e;
const BIFF_BOF = 0x0809;

const BIFF_CODEPAGE_CHARSETS: Readonly<Record<number, string>> = {
    874: 'windows-874',
    932: 'shift_jis',
    936: 'gb18030',
    949: 'euc-kr',
    950: 'big5',
    1200: 'utf-16le',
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

function readBiffRecords(stream: Uint8Array, startOffset = 0, stopAtEof = false): BiffRecord[] {
    const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
    const records: BiffRecord[] = [];
    let pos = startOffset;
    while (pos + 4 <= stream.byteLength) {
        const opcode = view.getUint16(pos, true);
        const length = view.getUint16(pos + 2, true);
        const payloadStart = pos + 4;
        const payloadEnd = Math.min(stream.byteLength, payloadStart + length);
        records.push({opcode, offset: pos, payload: stream.subarray(payloadStart, payloadEnd)});
        pos = payloadStart + length;
        if (stopAtEof && opcode === BIFF_EOF) break;
    }
    return records;
}

const UTF16LE_DECODER = new TextDecoder('utf-16le');
const SHARED_RK_BUFFER = new ArrayBuffer(8);
const SHARED_RK_VIEW = new DataView(SHARED_RK_BUFFER);

/** 跨 CONTINUE 记录游标读取 BIFF8 共享字符串表（处理字符段跨块时首字节 fHighByte 翻转）。 */
class BiffContinueReader {
    private chunkIndex = 0;
    private offset = 0;

    constructor(private readonly chunks: readonly Uint8Array[]) {}

    remainingInChunk(): number {
        return this.chunkIndex < this.chunks.length ? this.chunks[this.chunkIndex].byteLength - this.offset : 0;
    }

    private advanceChunkIfNeeded(): boolean {
        while (this.chunkIndex < this.chunks.length && this.offset >= this.chunks[this.chunkIndex].byteLength) {
            this.chunkIndex += 1;
            this.offset = 0;
        }
        return this.chunkIndex < this.chunks.length;
    }

    readUint8(): number | undefined {
        if (!this.advanceChunkIfNeeded()) return undefined;
        const value = this.chunks[this.chunkIndex][this.offset];
        this.offset += 1;
        return value;
    }

    readUint16(): number | undefined {
        const lo = this.readUint8();
        const hi = this.readUint8();
        return lo !== undefined && hi !== undefined ? lo | (hi << 8) : undefined;
    }

    readUint32(): number | undefined {
        const lo = this.readUint16();
        const hi = this.readUint16();
        return lo !== undefined && hi !== undefined ? (lo | (hi << 16)) >>> 0 : undefined;
    }

    skipBytes(count: number): void {
        let left = count;
        while (left > 0 && this.advanceChunkIfNeeded()) {
            const step = Math.min(left, this.remainingInChunk());
            this.offset += step;
            left -= step;
        }
    }

    readBiff8Chars(charCount: number, initialHighByte: boolean): string {
        let left = charCount;
        let isUtf16 = initialHighByte;
        const parts: string[] = [];

        while (left > 0) {
            if (this.remainingInChunk() === 0) {
                const flag = this.readUint8();
                if (flag === undefined) break;
                isUtf16 = (flag & 0x01) !== 0;
            }
            const chunk = this.chunks[this.chunkIndex];
            const availBytes = this.remainingInChunk();
            if (isUtf16) {
                const charsHere = Math.min(left, availBytes >>> 1);
                if (charsHere === 0) {
                    this.offset += availBytes;
                    continue;
                }
                const slice = chunk.subarray(this.offset, this.offset + charsHere * 2);
                parts.push(UTF16LE_DECODER.decode(slice));
                this.offset += charsHere * 2;
                left -= charsHere;
            } else {
                const charsHere = Math.min(left, availBytes);
                let segment = '';
                for (let index = 0; index < charsHere; index += 1) {
                    segment += String.fromCharCode(chunk[this.offset + index]);
                }
                parts.push(segment);
                this.offset += charsHere;
                left -= charsHere;
            }
        }
        return parts.join('');
    }
}

export function parseBiff8Sst(sstChunks: readonly Uint8Array[]): string[] {
    const reader = new BiffContinueReader(sstChunks);
    const total = reader.readUint32();
    const unique = reader.readUint32();
    if (total === undefined || unique === undefined) return [];
    const strings: string[] = [];
    for (let index = 0; index < unique; index += 1) {
        const cch = reader.readUint16();
        const flags = reader.readUint8();
        if (cch === undefined || flags === undefined) break;
        const isUtf16 = (flags & 0x01) !== 0;
        const hasExt = (flags & 0x04) !== 0;
        const hasRich = (flags & 0x08) !== 0;
        const richRuns = hasRich ? (reader.readUint16() ?? 0) : 0;
        const extBytes = hasExt ? (reader.readUint32() ?? 0) : 0;
        strings.push(reader.readBiff8Chars(cch, isUtf16));
        if (richRuns > 0) reader.skipBytes(richRuns * 4);
        if (extBytes > 0) reader.skipBytes(extBytes);
    }
    return strings;
}

export function decodeRkNumber(rk: number): number {
    const isInt = (rk & 0x02) !== 0;
    const isDiv100 = (rk & 0x01) !== 0;
    let value: number;
    if (isInt) {
        value = rk >> 2;
    } else {
        SHARED_RK_VIEW.setUint32(0, 0, true);
        SHARED_RK_VIEW.setUint32(4, rk & 0xfffffffc, true);
        value = SHARED_RK_VIEW.getFloat64(0, true);
    }
    return isDiv100 ? value / 100 : value;
}

function decodeBiffString(payload: Uint8Array, offset: number, lengthBytes: 1 | 2, isBiff8: boolean, charset: string): string {
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const cch = lengthBytes === 1 ? payload[offset] : view.getUint16(offset, true);
    let pos = offset + lengthBytes;
    if (!isBiff8) {
        return decodeBytesWithLabel(payload.subarray(pos, Math.min(payload.byteLength, pos + cch)), charset);
    }
    if (pos >= payload.byteLength) return '';
    const flags = payload[pos];
    pos += 1;
    const isUtf16 = (flags & 0x01) !== 0;
    const hasExt = (flags & 0x04) !== 0;
    const hasRich = (flags & 0x08) !== 0;
    if (hasRich) pos += 2;
    if (hasExt) pos += 4;
    if (isUtf16) {
        const end = Math.min(payload.byteLength, pos + cch * 2);
        return UTF16LE_DECODER.decode(payload.subarray(pos, end));
    }
    const end = Math.min(payload.byteLength, pos + cch);
    let out = '';
    for (let index = pos; index < end; index += 1) out += String.fromCharCode(payload[index]);
    return out;
}

export function extractLegacyXlsSheetsFromCfb(archive: CfbArchive): LegacyXlsSheetDraft[] {
    const protection = detectOle2Protection(archive);
    if (protection === 'drm') throw createDrmOfficeError();
    if (protection === 'encrypted') throw createEncryptedOfficeError();

    const stream = archive.getStream('Workbook') ?? archive.getStream('Book');
    if (!stream || stream.byteLength < 8) {
        throw new LegacyOfficeError('corrupted', 'XLS 文件缺少有效的 Workbook 工作簿流');
    }

    const globalRecords = readBiffRecords(stream, 0, true);
    let isBiff8 = true;
    let charset = 'windows-1252';
    let sst: string[] = [];
    const boundSheets: Array<{offset: number; name: string}> = [];

    for (let index = 0; index < globalRecords.length; index += 1) {
        const record = globalRecords[index];
        const view = new DataView(record.payload.buffer, record.payload.byteOffset, record.payload.byteLength);
        if (record.opcode === BIFF_FILEPASS) {
            throw createEncryptedOfficeError();
        }
        if (record.opcode === BIFF_BOF && record.payload.byteLength >= 2) {
            const biffVersion = view.getUint16(0, true);
            isBiff8 = biffVersion >= 0x0600;
        } else if (record.opcode === BIFF_CODEPAGE && record.payload.byteLength >= 2) {
            const cp = view.getUint16(0, true);
            if (BIFF_CODEPAGE_CHARSETS[cp]) charset = BIFF_CODEPAGE_CHARSETS[cp];
        } else if (record.opcode === BIFF_BOUNDSHEET && record.payload.byteLength >= 8) {
            const lbPlyPos = view.getUint32(0, true);
            const sheetType = record.payload[5];
            if (sheetType === 0x00) {
                const name = decodeBiffString(record.payload, 6, 1, isBiff8, charset).trim() || `Sheet ${boundSheets.length + 1}`;
                boundSheets.push({offset: lbPlyPos, name});
            }
        } else if (record.opcode === BIFF_SST) {
            const chunks = [record.payload];
            while (index + 1 < globalRecords.length && globalRecords[index + 1].opcode === BIFF_CONTINUE) {
                index += 1;
                chunks.push(globalRecords[index].payload);
            }
            sst = parseBiff8Sst(chunks);
        }
    }

    const sheetTargets = boundSheets.length > 0 ? boundSheets : [{offset: 0, name: 'Sheet 1'}];
    const sheets: LegacyXlsSheetDraft[] = [];

    for (const target of sheetTargets) {
        if (target.offset >= stream.byteLength) continue;
        const records = readBiffRecords(stream, target.offset, true);
        const cells: Array<Omit<LegacyXlsCell, 'segmentIndex'>> = [];

        for (const record of records) {
            const payload = record.payload;
            const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
            if (record.opcode === BIFF_FILEPASS) throw createEncryptedOfficeError();

            if (record.opcode === BIFF_LABELSST && payload.byteLength >= 10) {
                const row = view.getUint16(0, true);
                const col = view.getUint16(2, true);
                const isst = view.getUint32(6, true);
                const text = sst[isst];
                if (text !== undefined) cells.push({row, col, kind: 'string', value: text});
            } else if ((record.opcode === BIFF_LABEL || record.opcode === BIFF_RSTRING) && payload.byteLength >= 8) {
                const row = view.getUint16(0, true);
                const col = view.getUint16(2, true);
                const text = decodeBiffString(payload, 6, 2, isBiff8, charset);
                cells.push({row, col, kind: 'string', value: text});
            } else if (record.opcode === BIFF_NUMBER && payload.byteLength >= 14) {
                const row = view.getUint16(0, true);
                const col = view.getUint16(2, true);
                const num = view.getFloat64(6, true);
                if (Number.isFinite(num)) cells.push({row, col, kind: 'number', value: String(num)});
            } else if (record.opcode === BIFF_RK && payload.byteLength >= 10) {
                const row = view.getUint16(0, true);
                const col = view.getUint16(2, true);
                const num = decodeRkNumber(view.getInt32(6, true));
                cells.push({row, col, kind: 'number', value: String(num)});
            } else if (record.opcode === BIFF_MULRK && payload.byteLength >= 12) {
                const row = view.getUint16(0, true);
                const firstCol = view.getUint16(2, true);
                const lastCol = view.getUint16(payload.byteLength - 2, true);
                for (let col = firstCol, off = 4; col <= lastCol && off + 6 <= payload.byteLength - 2; col += 1, off += 6) {
                    const num = decodeRkNumber(view.getInt32(off + 2, true));
                    cells.push({row, col, kind: 'number', value: String(num)});
                }
            } else if (record.opcode === BIFF_BOOLERR && payload.byteLength >= 8) {
                const row = view.getUint16(0, true);
                const col = view.getUint16(2, true);
                const isErr = payload[7];
                if (isErr === 0) cells.push({row, col, kind: 'boolean', value: payload[6] ? '1' : '0'});
            } else if (record.opcode === BIFF_FORMULA && payload.byteLength >= 14) {
                const row = view.getUint16(0, true);
                const col = view.getUint16(2, true);
                const marker = view.getUint16(12, true);
                if (marker !== 0xffff) {
                    const num = view.getFloat64(6, true);
                    if (Number.isFinite(num)) cells.push({row, col, kind: 'number', value: String(num)});
                }
            }
        }
        sheets.push({name: target.name, cells});
    }
    return sheets;
}

export function extractLegacyXlsSheetsFromSpreadsheetMl(xml: string): LegacyXlsSheetDraft[] {
    const sheets: LegacyXlsSheetDraft[] = [];
    const parser = new SaxesParser({xmlns: false as const});
    let currentSheet: LegacyXlsSheetDraft | undefined;
    let rowIdx = -1;
    let colIdx = -1;
    let inCell = false;
    let cellFormula: string | undefined;
    let inData = false;
    let dataType = 'String';
    let dataText = '';

    parser.on('opentag', (tag) => {
        const local = tag.name.includes(':') ? tag.name.slice(tag.name.indexOf(':') + 1) : tag.name;
        if (local === 'Worksheet') {
            const name = String(tag.attributes['ss:Name'] ?? tag.attributes.Name ?? '').trim() || `Sheet ${sheets.length + 1}`;
            currentSheet = {name, cells: []};
            sheets.push(currentSheet);
            rowIdx = -1;
        } else if (currentSheet && local === 'Row') {
            const explicit = Number.parseInt(String(tag.attributes['ss:Index'] ?? ''), 10);
            rowIdx = Number.isInteger(explicit) && explicit > 0 ? explicit - 1 : rowIdx + 1;
            colIdx = -1;
        } else if (currentSheet && local === 'Cell') {
            const explicit = Number.parseInt(String(tag.attributes['ss:Index'] ?? ''), 10);
            colIdx = Number.isInteger(explicit) && explicit > 0 ? explicit - 1 : colIdx + 1;
            inCell = true;
            const formula = String(tag.attributes['ss:Formula'] ?? '').trim();
            cellFormula = formula || undefined;
            dataType = 'String';
            dataText = '';
        } else if (inCell && local === 'Data') {
            inData = true;
            dataType = String(tag.attributes['ss:Type'] ?? 'String');
            dataText = '';
        }
    });
    parser.on('closetag', (tag) => {
        const local = tag.name.includes(':') ? tag.name.slice(tag.name.indexOf(':') + 1) : tag.name;
        if (local === 'Data') {
            inData = false;
        } else if (local === 'Cell' && inCell && currentSheet) {
            inCell = false;
            if (cellFormula) {
                currentSheet.cells.push({row: Math.max(0, rowIdx), col: Math.max(0, colIdx), kind: 'formula', formula: cellFormula, value: dataText});
            } else if (dataText) {
                const kind = dataType === 'Number' ? 'number' : dataType === 'Boolean' ? 'boolean' : 'string';
                currentSheet.cells.push({row: Math.max(0, rowIdx), col: Math.max(0, colIdx), kind, value: dataText});
            }
        }
    });
    const append = (text: string) => {if (inData) dataText += text;};
    parser.on('text', append);
    parser.on('cdata', append);
    try {
        parser.write(xml).close();
    } catch {
        throw new LegacyOfficeError('corrupted', 'SpreadsheetML 文档 XML 结构无效');
    }
    return sheets;
}

export function extractLegacyXlsSheetsFromHtml(html: string): LegacyXlsSheetDraft[] {
    const stripped = html
        .replace(/<!--[\s\S]*?-->/gu, '')
        .replace(/<(?:head|script|style|xml|noscript)\b[\s\S]*?<\/(?:head|script|style|xml|noscript)\s*>/giu, '');
    const sheets: LegacyXlsSheetDraft[] = [];
    const tableMatches = [...stripped.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table\s*>/giu)];
    const sources = tableMatches.length > 0 ? tableMatches.map((item) => item[1]) : [stripped];

    sources.forEach((tableBody, tableIndex) => {
        const cells: Array<Omit<LegacyXlsCell, 'segmentIndex'>> = [];
        let rowIdx = 0;
        for (const rowMatch of tableBody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu)) {
            let colIdx = 0;
            for (const cellMatch of rowMatch[1].matchAll(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]\s*>/giu)) {
                const spanRaw = Number.parseInt(cellMatch[1].match(/\bcolspan\s*=\s*["']?(\d+)/iu)?.[1] ?? '1', 10);
                const colspan = Number.isInteger(spanRaw) && spanRaw > 0 ? Math.min(spanRaw, 64) : 1;
                const text = decodeHTML(cellMatch[2].replace(/<br\s*\/?>/giu, '\n').replace(/<[^>]+>/gu, ' '))
                    .replace(/[ \t\f\v]+/gu, ' ')
                    .replace(/ *\n */gu, '\n')
                    .trim();
                if (text) {
                    const isNum = /^-?\d+(?:\.\d+)?$/u.test(text);
                    cells.push({row: rowIdx, col: colIdx, kind: isNum ? 'number' : 'string', value: text});
                }
                colIdx += colspan;
            }
            rowIdx += 1;
        }
        if (cells.length > 0) sheets.push({name: `Sheet ${tableIndex + 1}`, cells});
    });
    return sheets;
}

export function extractLegacyXlsSheetsFromDelimited(text: string): LegacyXlsSheetDraft[] {
    const firstLine = text.split(/\r?\n/u, 1)[0];
    const delimiter: ',' | '\t' = firstLine.includes('\t') ? '\t' : ',';
    const cells: Array<Omit<LegacyXlsCell, 'segmentIndex'>> = [];
    for (const item of readDelimitedCells(text, delimiter)) {
        const value = item.value.trim();
        if (!value) continue;
        const isNum = /^-?\d+(?:\.\d+)?$/u.test(value);
        cells.push({row: item.row, col: item.column, kind: isNum ? 'number' : 'string', value});
    }
    return cells.length > 0 ? [{name: 'Sheet 1', cells}] : [];
}

export function buildLegacyXlsSheets(drafts: readonly LegacyXlsSheetDraft[]): LegacyXlsBuildResult {
    const segments: DocumentSegment[] = [];
    const sheets: XlsxDocumentSheet[] = [];

    drafts.forEach((draft, sheetIndex) => {
        const sortedCells = [...draft.cells].sort((left, right) => left.row - right.row || left.col - right.col);
        const xmlCells: LegacyXlsCell[] = [];
        let sheetSegmentCount = 0;

        for (const cell of sortedCells) {
            if (cell.kind === 'string') {
                const trimmed = cell.value.trim();
                if (trimmed && isTranslatableXlsxText(trimmed)) {
                    const segmentIndex = segments.length;
                    const cellRef = `${columnIndexToLetters(cell.col)}${cell.row + 1}`;
                    const label = `${draft.name}!${cellRef}`;
                    segments.push({
                        id: segmentIndex,
                        source: trimmed,
                        contextLabel: label,
                        pathLabel: label,
                    });
                    sheetSegmentCount += 1;
                    xmlCells.push({...cell, segmentIndex});
                    continue;
                }
            }
            xmlCells.push({...cell});
        }

        if (sheetSegmentCount > 0) {
            const synthesized = synthesizeXlsxWorksheetXml(xmlCells);
            sheets.push({
                name: draft.name,
                path: `xl/worksheets/sheet${sheetIndex + 1}.xml`,
                source: synthesized.source,
                cellSegments: synthesized.cellSegments,
            });
        }
    });

    return {segments, sheets};
}
