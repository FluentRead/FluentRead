import JSZip from 'jszip';
import {SaxesParser} from 'saxes';
import {describe, expect, it} from 'vitest';

import {
    getDocumentAcceptAttribute,
    getDocumentFormat,
    getDocumentFormatLabel,
    getDocumentMaxBytes,
    getDocumentMimeType,
    parseDocument,
    PRESENTATION_MAX_BYTES,
    RICH_DOCUMENT_MAX_BYTES,
    type ParsedDocument,
} from '@/src/features/document-translation/core/document';
import {
    buildLegacyDocParts,
    extractLegacyDocSectionsFromCfb,
    extractLegacyDocSectionsFromHtml,
    extractLegacyDocSectionsFromWordMl,
    stripWordFieldCodes,
} from '@/src/features/document-translation/core/legacyDoc';
import {
    buildLegacyPptParts,
    extractLegacyPptSlidesFromCfb,
} from '@/src/features/document-translation/core/legacyPpt';
import {
    buildLegacyXlsSheets,
    decodeRkNumber,
    extractLegacyXlsSheetsFromCfb,
    extractLegacyXlsSheetsFromDelimited,
    extractLegacyXlsSheetsFromHtml,
    extractLegacyXlsSheetsFromSpreadsheetMl,
    parseBiff8Sst,
} from '@/src/features/document-translation/core/legacyXls';
import {documentSourceLocators} from '@/src/features/document-translation/core/materialLocator';
import {
    decodeBytesWithLabel,
    decodeOfficeTextBytes,
    extractHtmlFromMhtml,
    isZipSignature,
    sniffOfficeContainer,
} from '@/src/features/document-translation/core/officeSniff';
import {
    isOle2Signature,
    LegacyOfficeError,
    OLE2_SIGNATURE,
    parseOle2Cfb,
} from '@/src/features/document-translation/core/ole2Cfb';
import {
    buildMinimalDocxPackage,
    buildMinimalPptxPackage,
    buildMinimalXlsxPackage,
    columnIndexToLetters,
    synthesizeDocxPartXml,
} from '@/src/features/document-translation/core/ooxmlSynthesize';
import {parseRtfDocument} from '@/src/features/document-translation/core/rtf';
import {
    createDocumentDownload,
    isBinaryDocumentFormat,
    parseBinaryDocument,
    parseDocumentFile,
} from '@/src/features/document-translation/services/binary';
import {
    renderLegacyDoc,
    renderLegacyPpt,
    renderLegacyXls,
} from '@/src/features/document-translation/services/legacyOfficeBinary';
import {
    getDocumentFormatTone,
    getDocumentGeneratedPositionLabels,
} from '@/src/features/document-translation/ui/presentation';
import {resolveDocumentReaderDescriptor} from '@/src/features/document-translation/ui/pdfWorkspaceModel';
import {
    captureDocumentMaterialLocator,
    resolveMaterialDocumentResume,
} from '@/src/app/document-translation/materialResume';

const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const FATSECT = 0xfffffffd;

function assertValidXml(xml: string): void {
    const parser = new SaxesParser({xmlns: false});
    parser.write(xml).close();
}

function encodeUtf16Le(text: string): Uint8Array {
    const out = new Uint8Array(text.length * 2);
    const view = new DataView(out.buffer);
    for (let index = 0; index < text.length; index += 1) {
        view.setUint16(index * 2, text.charCodeAt(index), true);
    }
    return out;
}

function encodeLatin1(text: string): Uint8Array {
    const out = new Uint8Array(text.length);
    for (let index = 0; index < text.length; index += 1) {
        out[index] = text.charCodeAt(index) & 0xff;
    }
    return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
    const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

/** 构造规范的 MS-CFB v3/v4 复合文档（支持常规 FAT 流与 <4096B 的 Mini-Stream / Mini-FAT 流）。 */
function buildSyntheticCfb(
    streams: ReadonlyArray<{name: string; data: Uint8Array; type?: number}>,
    options: {version?: 3 | 4; useMiniStream?: boolean} = {},
): Uint8Array {
    const version = options.version ?? 3;
    const sectorSize = version === 4 ? 4096 : 512;
    const miniSectorSize = 64;
    const miniCutoff = options.useMiniStream ? 4096 : 0;

    const sectors: Uint8Array[] = [];
    const fat: number[] = [];

    const allocSector = (fill?: Uint8Array): number => {
        const idx = sectors.length;
        const buf = new Uint8Array(sectorSize);
        if (fill) buf.set(fill.subarray(0, Math.min(fill.byteLength, sectorSize)));
        sectors.push(buf);
        fat.push(ENDOFCHAIN);
        return idx;
    };

    const writeChain = (data: Uint8Array): number => {
        if (data.byteLength === 0) return ENDOFCHAIN;
        const count = Math.ceil(data.byteLength / sectorSize);
        const start = allocSector(data.subarray(0, sectorSize));
        let prev = start;
        for (let index = 1; index < count; index += 1) {
            const next = allocSector(data.subarray(index * sectorSize, (index + 1) * sectorSize));
            fat[prev] = next;
            prev = next;
        }
        return start;
    };

    const miniChunks: Uint8Array[] = [];
    const miniFat: number[] = [];
    const writeMiniChain = (data: Uint8Array): number => {
        if (data.byteLength === 0) return ENDOFCHAIN;
        const count = Math.ceil(data.byteLength / miniSectorSize);
        const start = miniChunks.length;
        for (let index = 0; index < count; index += 1) {
            const block = new Uint8Array(miniSectorSize);
            block.set(data.subarray(index * miniSectorSize, Math.min(data.byteLength, (index + 1) * miniSectorSize)));
            miniChunks.push(block);
            miniFat.push(index + 1 < count ? start + index + 1 : ENDOFCHAIN);
        }
        return start;
    };

    const dirRecords: Array<{name: string; type: number; start: number; size: number}> = [];
    for (const stream of streams) {
        const type = stream.type ?? 2;
        if (type !== 2) {
            dirRecords.push({name: stream.name, type, start: ENDOFCHAIN, size: 0});
            continue;
        }
        if (stream.data.byteLength > 0 && stream.data.byteLength < miniCutoff) {
            const start = writeMiniChain(stream.data);
            dirRecords.push({name: stream.name, type: 2, start, size: stream.data.byteLength});
        } else {
            const start = writeChain(stream.data);
            dirRecords.push({name: stream.name, type: 2, start, size: stream.data.byteLength});
        }
    }

    let rootStart = ENDOFCHAIN;
    let rootSize = 0;
    let firstMiniFatSector = ENDOFCHAIN;
    let miniFatSectorCount = 0;
    if (miniChunks.length > 0) {
        const miniStreamBytes = concatBytes(...miniChunks);
        rootStart = writeChain(miniStreamBytes);
        rootSize = miniStreamBytes.byteLength;
        const miniFatBuf = new Uint8Array(Math.ceil((miniFat.length * 4) / sectorSize) * sectorSize);
        const mfView = new DataView(miniFatBuf.buffer);
        miniFatBuf.fill(0xff);
        miniFat.forEach((entry, idx) => mfView.setUint32(idx * 4, entry, true));
        firstMiniFatSector = writeChain(miniFatBuf);
        miniFatSectorCount = Math.ceil(miniFatBuf.byteLength / sectorSize);
    }

    const allDir = [{name: 'Root Entry', type: 5, start: rootStart, size: rootSize}, ...dirRecords];
    const dirBuf = new Uint8Array(Math.ceil((allDir.length * 128) / sectorSize) * sectorSize);
    const dirView = new DataView(dirBuf.buffer);
    allDir.forEach((entry, idx) => {
        const off = idx * 128;
        const nameBytes = encodeUtf16Le(`${entry.name}\u0000`);
        dirBuf.set(nameBytes.subarray(0, 64), off);
        dirView.setUint16(off + 0x40, Math.min(64, nameBytes.byteLength), true);
        dirBuf[off + 0x42] = entry.type;
        dirView.setUint32(off + 0x74, entry.start, true);
        dirView.setUint32(off + 0x78, entry.size >>> 0, true);
        if (version === 4) dirView.setUint32(off + 0x7c, Math.floor(entry.size / 0x100000000), true);
    });
    const firstDirSector = writeChain(dirBuf);

    const intsPerSector = sectorSize >>> 2;
    const fatSectorIndexes: number[] = [];
    let neededFatSectors = Math.max(1, Math.ceil((fat.length + 1) / intsPerSector));
    while (Math.ceil((fat.length + neededFatSectors) / intsPerSector) > neededFatSectors) {
        neededFatSectors += 1;
    }
    for (let index = 0; index < neededFatSectors; index += 1) {
        const fatIdx = allocSector();
        fat[fatIdx] = FATSECT;
        fatSectorIndexes.push(fatIdx);
    }

    fatSectorIndexes.forEach((sectorIdx, fatPage) => {
        const buf = sectors[sectorIdx];
        buf.fill(0xff);
        const view = new DataView(buf.buffer);
        for (let slot = 0; slot < intsPerSector; slot += 1) {
            const globalIdx = fatPage * intsPerSector + slot;
            if (globalIdx < fat.length) view.setUint32(slot * 4, fat[globalIdx], true);
        }
    });

    const header = new Uint8Array(sectorSize);
    const hView = new DataView(header.buffer);
    header.set(OLE2_SIGNATURE, 0);
    hView.setUint16(0x18, 0x003e, true);
    hView.setUint16(0x1a, version, true);
    hView.setUint16(0x1c, 0xfffe, true);
    hView.setUint16(0x1e, version === 4 ? 12 : 9, true);
    hView.setUint16(0x20, 6, true);
    hView.setUint32(0x2c, fatSectorIndexes.length, true);
    hView.setUint32(0x30, firstDirSector, true);
    hView.setUint32(0x38, miniCutoff, true);
    hView.setUint32(0x3c, firstMiniFatSector, true);
    hView.setUint32(0x40, miniFatSectorCount, true);
    hView.setUint32(0x44, ENDOFCHAIN, true);
    hView.setUint32(0x48, 0, true);
    for (let index = 0; index < 109; index += 1) {
        hView.setUint32(0x4c + index * 4, fatSectorIndexes[index] ?? FREESECT, true);
    }
    return concatBytes(header, ...sectors);
}

/** 构造真实 Word 97-2003 二进制 `.doc`（支持压缩 CP1252 + UTF-16LE 混合片段、域代码、表格、页眉、脚注、尾注、文本框）。 */
function buildSyntheticWord97Doc(options: {
    pieces: ReadonlyArray<{text: string; compressed: boolean}>;
    ccpText?: number;
    ccpFtn?: number;
    ccpHdd?: number;
    ccpEdn?: number;
    ccpTxbx?: number;
    use1Table?: boolean;
    encrypted?: boolean;
    withPrcPrefix?: boolean;
}): Uint8Array {
    // FIB: 32B base + 2B csw(14) + 28B FibRgW + 2B cslw(22) + 88B FibRgLw + 2B cbRgFcLcb(93) + 744B FibRgFcLcb = 898 bytes, align to 1024.
    const textStart = 1024;
    const encodedPieces = options.pieces.map((piece) => ({
        compressed: piece.compressed,
        charCount: piece.text.length,
        bytes: piece.compressed ? encodeLatin1(piece.text) : encodeUtf16Le(piece.text),
    }));
    const totalChars = encodedPieces.reduce((sum, item) => sum + item.charCount, 0);
    const wordTotalSize = textStart + encodedPieces.reduce((sum, item) => sum + item.bytes.byteLength, 0);
    const wordStream = new Uint8Array(wordTotalSize);
    const wView = new DataView(wordStream.buffer);

    wView.setUint16(0, 0xa5ec, true);
    wView.setUint16(2, 0x00c1, true);
    const flags = (options.encrypted ? 0x0100 : 0) | (options.use1Table ? 0x0200 : 0);
    wView.setUint16(0x0a, flags, true);

    wView.setUint16(32, 14, true); // csw
    const cslwPos = 34 + 14 * 2; // 62
    wView.setUint16(cslwPos, 22, true); // cslw
    const lwStart = cslwPos + 2; // 64
    wView.setUint32(lwStart + 3 * 4, options.ccpText ?? totalChars, true);
    wView.setUint32(lwStart + 4 * 4, options.ccpFtn ?? 0, true);
    wView.setUint32(lwStart + 5 * 4, options.ccpHdd ?? 0, true);
    wView.setUint32(lwStart + 8 * 4, options.ccpEdn ?? 0, true);
    wView.setUint32(lwStart + 9 * 4, options.ccpTxbx ?? 0, true);

    const cbFcPos = lwStart + 22 * 4; // 152
    wView.setUint16(cbFcPos, 93, true);

    // Write piece text into WordDocument stream
    const pieceOffsets: number[] = [];
    let cursor = textStart;
    for (const piece of encodedPieces) {
        pieceOffsets.push(cursor);
        wordStream.set(piece.bytes, cursor);
        cursor += piece.bytes.byteLength;
    }

    // Build Clx (optional Prc + Pcdt + PlcPcd)
    const prc = options.withPrcPrefix ? new Uint8Array([0x01, 0x02, 0x00, 0xaa, 0xbb]) : new Uint8Array(0);
    const n = encodedPieces.length;
    const plcSize = (n + 1) * 4 + n * 8;
    const pcdt = new Uint8Array(5 + plcSize);
    const pView = new DataView(pcdt.buffer);
    pcdt[0] = 0x02;
    pView.setUint32(1, plcSize, true);
    let cp = 0;
    for (let index = 0; index < n; index += 1) {
        pView.setUint32(5 + index * 4, cp, true);
        cp += encodedPieces[index].charCount;
    }
    pView.setUint32(5 + n * 4, cp, true);
    const pcdBase = 5 + (n + 1) * 4;
    for (let index = 0; index < n; index += 1) {
        const piece = encodedPieces[index];
        const fc = piece.compressed
            ? ((pieceOffsets[index] << 1) | 0x40000000) >>> 0
            : pieceOffsets[index] >>> 0;
        pView.setUint32(pcdBase + index * 8 + 2, fc, true);
    }
    const tableStream = concatBytes(prc, pcdt);

    const clxPairPos = cbFcPos + 2 + 33 * 8;
    wView.setUint32(clxPairPos, 0, true);
    wView.setUint32(clxPairPos + 4, tableStream.byteLength, true);

    return buildSyntheticCfb([
        {name: 'WordDocument', data: wordStream},
        {name: options.use1Table ? '1Table' : '0Table', data: tableStream},
    ], {useMiniStream: true});
}

function biffRecord(opcode: number, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(4 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint16(0, opcode, true);
    view.setUint16(2, payload.byteLength, true);
    out.set(payload, 4);
    return out;
}

function buildSyntheticBiff8Xls(options: {encrypted?: boolean} = {}): Uint8Array {
    const bofWb = new Uint8Array(16);
    new DataView(bofWb.buffer).setUint16(0, 0x0600, true);
    new DataView(bofWb.buffer).setUint16(2, 0x0005, true);

    const cpPayload = new Uint8Array(2);
    new DataView(cpPayload.buffer).setUint16(0, 1200, true);

    // SST split across CONTINUE with fHighByte flip:
    // String 0: "Hello 世界" -> first 6 chars "Hello " in Latin-1 in SST, then CONTINUE starts with flag=1 + UTF-16LE "世界"!
    // String 1: "Unit Price" (Latin-1 with 1 rich run + 2 ext bytes to exercise skipping)
    const sstChunk1 = concatBytes(
        (() => {
            const hdr = new Uint8Array(8);
            const v = new DataView(hdr.buffer);
            v.setUint32(0, 2, true); // cstTotal
            v.setUint32(4, 2, true); // cstUnique
            return hdr;
        })(),
        new Uint8Array([8, 0, 0x00]), // cch=8, flags=0 (Latin-1)
        encodeLatin1('Hello '),
    );
    const sstContinue = concatBytes(
        new Uint8Array([0x01]), // fHighByte = 1 (UTF-16LE!)
        encodeUtf16Le('世界'),
        new Uint8Array([10, 0, 0x0c, 1, 0, 2, 0, 0, 0]), // cch=10, flags=hasRich|hasExt, cRun=1, cbExtRst=2
        encodeLatin1('Unit Price'),
        new Uint8Array([0, 0, 0, 0, 0xaa, 0xbb]), // 4B rich + 2B ext
    );

    const eof = biffRecord(0x000a, new Uint8Array(0));

    // Sheet 1 substream
    const bofSheet = new Uint8Array(16);
    new DataView(bofSheet.buffer).setUint16(0, 0x0600, true);
    new DataView(bofSheet.buffer).setUint16(2, 0x0010, true);

    const labelSst0 = new Uint8Array(10);
    new DataView(labelSst0.buffer).setUint16(0, 0, true); // row 0
    new DataView(labelSst0.buffer).setUint16(2, 0, true); // col 0 (A1)
    new DataView(labelSst0.buffer).setUint32(6, 0, true); // isst=0

    const labelSst1 = new Uint8Array(10);
    new DataView(labelSst1.buffer).setUint16(0, 0, true);
    new DataView(labelSst1.buffer).setUint16(2, 1, true); // B1
    new DataView(labelSst1.buffer).setUint32(6, 1, true); // isst=1

    const labelInline = concatBytes(
        (() => {
            const h = new Uint8Array(9);
            const v = new DataView(h.buffer);
            v.setUint16(0, 1, true); // row 1 (A2)
            v.setUint16(2, 0, true);
            v.setUint16(6, 6, true); // cch=6
            h[8] = 0x00; // Latin-1
            return h;
        })(),
        encodeLatin1('Direct'),
    );

    const numCell = new Uint8Array(14);
    const nView = new DataView(numCell.buffer);
    nView.setUint16(0, 1, true);
    nView.setUint16(2, 1, true); // B2
    nView.setFloat64(6, 99.5, true);

    const rkCell = new Uint8Array(10);
    const rView = new DataView(rkCell.buffer);
    rView.setUint16(0, 1, true);
    rView.setUint16(2, 2, true); // C2
    rView.setInt32(6, (42 << 2) | 0x02, true); // integer 42

    const mulRk = new Uint8Array(18);
    const mrView = new DataView(mulRk.buffer);
    mrView.setUint16(0, 2, true); // row 2
    mrView.setUint16(2, 0, true); // firstCol 0
    mrView.setInt32(6, (1250 << 2) | 0x03, true); // 12.50
    mrView.setInt32(12, 0x3ff00000, true); // IEEE float 1.0
    mrView.setUint16(16, 1, true); // lastCol 1

    const boolCell = new Uint8Array(8);
    new DataView(boolCell.buffer).setUint16(0, 2, true);
    new DataView(boolCell.buffer).setUint16(2, 2, true); // C3
    boolCell[6] = 1;
    boolCell[7] = 0;

    const formulaCell = new Uint8Array(22);
    const fView = new DataView(formulaCell.buffer);
    fView.setUint16(0, 2, true);
    fView.setUint16(2, 3, true); // D3
    fView.setFloat64(6, 123, true);

    const sheet1Stream = concatBytes(
        biffRecord(0x0809, bofSheet),
        biffRecord(0x00fd, labelSst0),
        biffRecord(0x00fd, labelSst1),
        biffRecord(0x0204, labelInline),
        biffRecord(0x0203, numCell),
        biffRecord(0x027e, rkCell),
        biffRecord(0x00bd, mulRk),
        biffRecord(0x0205, boolCell),
        biffRecord(0x0006, formulaCell),
        eof,
    );

    // Chart sheet (dt=0x02, should be skipped) + Worksheet (dt=0x00)
    const makeBoundSheet = (offset: number, dt: number, name: string) => concatBytes(
        (() => {
            const h = new Uint8Array(8);
            const v = new DataView(h.buffer);
            v.setUint32(0, offset, true);
            h[5] = dt;
            h[6] = name.length;
            h[7] = 0x01; // UTF-16LE
            return h;
        })(),
        encodeUtf16Le(name),
    );

    const preParts = [
        biffRecord(0x0809, bofWb),
        ...(options.encrypted ? [biffRecord(0x002f, new Uint8Array(4))] : []),
        biffRecord(0x0042, cpPayload),
        biffRecord(0x00fc, sstChunk1),
        biffRecord(0x003c, sstContinue),
    ];
    const bsChartPlaceholder = biffRecord(0x0085, makeBoundSheet(0, 0x02, 'Chart1'));
    const bsSheetPlaceholder = biffRecord(0x0085, makeBoundSheet(0, 0x00, '总览'));
    const sheet1Offset = concatBytes(...preParts, bsChartPlaceholder, bsSheetPlaceholder, eof).byteLength;
    const bsSheet = biffRecord(0x0085, makeBoundSheet(sheet1Offset, 0x00, '总览'));

    const workbook = concatBytes(...preParts, bsChartPlaceholder, bsSheet, eof, sheet1Stream);
    return buildSyntheticCfb([{name: 'Workbook', data: workbook}]);
}

function pptRecord(ver: number, instance: number, type: number, payload: Uint8Array): Uint8Array {
    const out = new Uint8Array(8 + payload.byteLength);
    const view = new DataView(out.buffer);
    view.setUint16(0, (ver & 0x0f) | ((instance & 0x0fff) << 4), true);
    view.setUint16(2, type, true);
    view.setUint32(4, payload.byteLength, true);
    out.set(payload, 8);
    return out;
}

function buildSyntheticPpt(options: {encrypted?: boolean; withoutCurrentUser?: boolean} = {}): Uint8Array {
    const textHeader = (textType: number) => {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, textType, true);
        return pptRecord(0, 0, 0x0f9f, b);
    };
    const textChars = (text: string) => pptRecord(0, 0, 0x0fa0, encodeUtf16Le(text));
    const textBytes = (text: string) => pptRecord(0, 0, 0x0fa8, encodeLatin1(text));
    const slidePersist = (persistIdRef: number, slideId: number) => {
        const b = new Uint8Array(20);
        const v = new DataView(b.buffer);
        v.setUint32(0, persistIdRef, true);
        v.setUint32(12, slideId, true);
        return pptRecord(0, 0, 0x03f3, b);
    };

    // Slide 1 container (persistId 2): has SlideAtom linking notesIdRef=201 + extra shape textbox
    const slide1Atom = new Uint8Array(24);
    new DataView(slide1Atom.buffer).setUint32(16, 201, true);
    const slide1Container = pptRecord(0x0f, 0, 0x03ee, concatBytes(
        pptRecord(2, 0, 0x03ef, slide1Atom),
        pptRecord(0x0f, 0, 0x040c, pptRecord(0x0f, 0, 0xf00d, concatBytes(
            textHeader(4),
            textChars('Extra shape callout'),
        ))),
    ));

    // Notes 1 container (persistId 3): additional note text
    const notes1Container = pptRecord(0x0f, 0, 0x03f0, concatBytes(
        textHeader(2),
        textChars('Speaker note from container'),
    ));

    // DocumentContainer (persistId 1) with master SLWT (instance=1, ignored), slide SLWT (instance=0), notes SLWT (instance=2)
    const masterSlwt = pptRecord(0x0f, 1, 0x0ff0, concatBytes(
        slidePersist(99, 999),
        textHeader(0),
        textChars('Click to edit Master title style'),
    ));
    const slideSlwt = pptRecord(0x0f, 0, 0x0ff0, concatBytes(
        slidePersist(2, 256),
        textHeader(0),
        textChars('Quarterly Roadmap'),
        textHeader(1),
        textBytes('Expand native formats\rImprove large-file speed'),
    ));
    const notesSlwt = pptRecord(0x0f, 2, 0x0ff0, concatBytes(
        slidePersist(3, 201),
        textHeader(2),
        textChars('Remind audience about Q3'),
    ));
    const docContainer = pptRecord(0x0f, 0, 0x03e8, concatBytes(
        ...(options.encrypted ? [pptRecord(0x0f, 0, 0x2f14, new Uint8Array(4))] : []),
        masterSlwt,
        slideSlwt,
        notesSlwt,
    ));

    if (options.withoutCurrentUser) {
        return buildSyntheticCfb([{name: 'PowerPoint Document', data: concatBytes(slide1Container)}]);
    }

    const docOffset = 0;
    const slide1Offset = docContainer.byteLength;
    const notes1Offset = slide1Offset + slide1Container.byteLength;
    const persistDirOffset = notes1Offset + notes1Container.byteLength;

    // PersistDirectoryAtom: baseId=1, count=3 -> [docOffset, slide1Offset, notes1Offset]
    const persistPayload = new Uint8Array(16);
    const pdView = new DataView(persistPayload.buffer);
    pdView.setUint32(0, (3 << 20) | 1, true);
    pdView.setUint32(4, docOffset, true);
    pdView.setUint32(8, slide1Offset, true);
    pdView.setUint32(12, notes1Offset, true);
    const persistDir = pptRecord(0, 0, 0x1772, persistPayload);

    const userEditOffset = persistDirOffset + persistDir.byteLength;
    const userEditPayload = new Uint8Array(28);
    const ueView = new DataView(userEditPayload.buffer);
    ueView.setUint32(8, 0, true); // lastEditOffset
    ueView.setUint32(12, persistDirOffset, true);
    ueView.setUint32(16, 1, true); // docPersistIdRef
    const userEdit = pptRecord(0, 0, 0x0ff5, userEditPayload);

    const pptStream = concatBytes(docContainer, slide1Container, notes1Container, persistDir, userEdit);

    const cuPayload = new Uint8Array(20);
    new DataView(cuPayload.buffer).setUint32(8, userEditOffset, true);
    const currentUser = pptRecord(0, 0, 0x0ff6, cuPayload);

    return buildSyntheticCfb([
        {name: 'PowerPoint Document', data: pptStream},
        {name: 'Current User', data: currentUser},
    ]);
}

async function buildZipBytes(entries: Record<string, string | Uint8Array>): Promise<Uint8Array> {
    const zip = new JSZip();
    for (const [path, value] of Object.entries(entries)) zip.file(path, value);
    return zip.generateAsync({type: 'uint8array'});
}

describe('Native Legacy Office (.doc, .ppt, .xls) & Magic-Byte Sniffing', () => {
    it('registers doc/ppt/xls metadata, size limits, accept attribute, tones, and reader descriptors', () => {
        expect(getDocumentFormat('memo.DOC')).toBe('doc');
        expect(getDocumentFormat('deck.PPT')).toBe('ppt');
        expect(getDocumentFormat('sheet.XLS')).toBe('xls');
        expect(getDocumentFormatLabel('doc')).toBe('DOC 文档');
        expect(getDocumentFormatLabel('ppt')).toBe('PPT 演示文稿');
        expect(getDocumentFormatLabel('xls')).toBe('XLS 电子表格');
        expect(getDocumentMimeType('doc')).toBe('application/msword');
        expect(getDocumentMimeType('ppt')).toBe('application/vnd.ms-powerpoint');
        expect(getDocumentMimeType('xls')).toBe('application/vnd.ms-excel');
        expect(getDocumentMaxBytes('memo.doc')).toBe(RICH_DOCUMENT_MAX_BYTES);
        expect(getDocumentMaxBytes('sheet.xls')).toBe(RICH_DOCUMENT_MAX_BYTES);
        expect(getDocumentMaxBytes('deck.ppt')).toBe(PRESENTATION_MAX_BYTES);
        expect(getDocumentAcceptAttribute()).toContain('.doc');
        expect(getDocumentAcceptAttribute()).toContain('.ppt');
        expect(getDocumentAcceptAttribute()).toContain('.xls');
        expect(isBinaryDocumentFormat('doc')).toBe(true);
        expect(isBinaryDocumentFormat('ppt')).toBe(true);
        expect(isBinaryDocumentFormat('xls')).toBe(true);
        expect(getDocumentFormatTone('doc')).toBe('slate');
        expect(getDocumentFormatTone('ppt')).toBe('coral');
        expect(getDocumentFormatTone('xls')).toBe('teal');
        expect(() => parseDocument('memo.doc', '')).toThrow('需要按二进制文件解析');
        expect(() => parseDocument('deck.ppt', '')).toThrow('需要按二进制文件解析');
        expect(() => parseDocument('sheet.xls', '')).toThrow('需要按二进制文件解析');
    });

    it('parses OLE2 CFB v3 (with Mini-Stream) and v4 containers and enforces bounds, cycle, and size guards', () => {
        const smallData = encodeLatin1('hello mini stream');
        const bigData = new Uint8Array(5000).fill(0x41);
        const cfbV3 = buildSyntheticCfb([
            {name: 'StorageA', data: new Uint8Array(0), type: 1},
            {name: 'Small', data: smallData},
            {name: 'Big', data: bigData},
            {name: 'Empty', data: new Uint8Array(0)},
        ], {version: 3, useMiniStream: true});
        const archive3 = parseOle2Cfb(cfbV3);
        expect(archive3.version).toBe(3);
        expect(archive3.sectorSize).toBe(512);
        expect(archive3.hasStream('small')).toBe(true);
        expect(archive3.getStream('SMALL')).toEqual(smallData);
        expect(archive3.getStream('small')).toEqual(smallData); // cached hit
        expect(archive3.getStream('Big')).toEqual(bigData);
        expect(archive3.getStream('Empty')).toEqual(new Uint8Array(0));
        expect(archive3.getStream('Missing')).toBeUndefined();

        const cfbV4 = buildSyntheticCfb([{name: 'Payload', data: smallData}], {version: 4});
        const archive4 = parseOle2Cfb(cfbV4);
        expect(archive4.version).toBe(4);
        expect(archive4.sectorSize).toBe(4096);
        expect(archive4.getStream('Payload')).toEqual(smallData);

        // Stream & total size limits
        expect(() => parseOle2Cfb(cfbV3, {maxStreamBytes: 2048}).getStream('Big')).toThrow('超出安全上限');
        expect(() => parseOle2Cfb(cfbV3, {maxTotalBytes: 2048}).getStream('Big')).toThrow('累计读取字节超出安全上限');

        // Signature / header validation errors
        expect(isOle2Signature(new Uint8Array([0xd0]))).toBe(false);
        expect(() => parseOle2Cfb(new Uint8Array(10))).toThrow(LegacyOfficeError);

        const badByteOrder = cfbV3.slice();
        new DataView(badByteOrder.buffer).setUint16(0x1c, 0x1234, true);
        expect(() => parseOle2Cfb(badByteOrder)).toThrow('字节序标记无效');

        const badVersion = cfbV3.slice();
        new DataView(badVersion.buffer).setUint16(0x1a, 5, true);
        expect(() => parseOle2Cfb(badVersion)).toThrow('版本或扇区尺寸参数无效');

        const truncV4 = cfbV4.slice(0, 1024);
        expect(() => parseOle2Cfb(truncV4)).toThrow('文件头长度不足');

        const badHeaderFat = cfbV3.slice();
        new DataView(badHeaderFat.buffer).setUint32(0x4c, 99999, true);
        expect(() => parseOle2Cfb(badHeaderFat)).toThrow('FAT 扇区索引无效或重复');

        const noFat = cfbV3.slice();
        new DataView(noFat.buffer).setUint32(0x2c, 0, true);
        for (let i = 0; i < 109; i += 1) new DataView(noFat.buffer).setUint32(0x4c + i * 4, FREESECT, true);
        expect(() => parseOle2Cfb(noFat)).toThrow('缺少 FAT 分配表');

        // Cycle in FAT chain detection
        const cyclic = cfbV3.slice();
        const fatSector = new DataView(cyclic.buffer).getUint32(0x4c, true);
        const dirSector = new DataView(cyclic.buffer).getUint32(0x30, true);
        new DataView(cyclic.buffer).setUint32((fatSector + 1) * 512 + dirSector * 4, dirSector, true);
        expect(() => parseOle2Cfb(cyclic)).toThrow('检测到扇区链路环路');

        // DIFAT chaining test (valid distinct FAT sector + duplicate FAT DoS guard + OOB FAT sector + corrupt start)
        const withDifat = concatBytes(cfbV3, new Uint8Array(512).fill(0xff), new Uint8Array(512).fill(0xff));
        const difatSecIdx = (withDifat.byteLength - 512) / 512 - 2;
        const extraFatSecIdx = difatSecIdx + 1;
        const dView = new DataView(withDifat.buffer);
        dView.setUint32(0x2c, 2, true); // 2 distinct FAT sectors
        dView.setUint32(0x44, difatSecIdx, true);
        dView.setUint32(0x48, 1, true);
        dView.setUint32((difatSecIdx + 1) * 512, extraFatSecIdx, true);
        dView.setUint32((difatSecIdx + 1) * 512 + 508, ENDOFCHAIN, true);
        expect(parseOle2Cfb(withDifat).getStream('Big')).toEqual(bigData);

        // Duplicate FAT sector index in DIFAT (memory amplification DoS guard)
        const dupFatDifat = withDifat.slice();
        new DataView(dupFatDifat.buffer).setUint32((difatSecIdx + 1) * 512, fatSector, true);
        expect(() => parseOle2Cfb(dupFatDifat)).toThrow('FAT 扇区索引无效或重复');

        // FAT table allocation exceeding maxStreamBytes guard
        expect(() => parseOle2Cfb(withDifat, {maxStreamBytes: 512})).toThrow('FAT 扇区索引无效或重复');

        const badDifat = withDifat.slice();
        new DataView(badDifat.buffer).setUint32((difatSecIdx + 1) * 512, 99999, true);
        expect(() => parseOle2Cfb(badDifat)).toThrow('FAT 扇区索引无效或重复');

        const badDifatStart = withDifat.slice();
        new DataView(badDifatStart.buffer).setUint32(0x44, 99999, true);
        expect(() => parseOle2Cfb(badDifatStart)).toThrow('DIFAT 链路损坏');

        // Missing mini-stream storage
        const noMini = cfbV3.slice();
        new DataView(noMini.buffer).setUint32(0x3c, ENDOFCHAIN, true);
        expect(() => parseOle2Cfb(noMini).getStream('Small')).toThrow('缺少 Mini-Stream 存储区');
    });

    it('parses Word 97-2003 binary .doc (CP1252 + UTF-16LE, fields, tables, headers, footnotes, endnotes) and round-trips to .docx', async () => {
        const mainText = 'Intro \u0013 HYPERLINK "https://x" \u0014Click link\u0015 end\rCell A\u0007Cell B\u0007\u0007\rRow2 A\u0007Row2 B\u0007\u0007\rTrailing line\u000bsoft break\r';
        const ftnText = 'Footnote explanation\r';
        const hddText = 'Header banner\r';
        const ednText = 'Endnote citation\r';
        const txbxText = 'Textbox callout\r';

        const docBytes = buildSyntheticWord97Doc({
            pieces: [
                {text: mainText, compressed: true},
                {text: ftnText, compressed: false},
                {text: hddText, compressed: false},
                {text: ednText, compressed: false},
                {text: txbxText, compressed: true},
            ],
            ccpText: mainText.length,
            ccpFtn: ftnText.length,
            ccpHdd: hddText.length,
            ccpEdn: ednText.length,
            ccpTxbx: txbxText.length,
            use1Table: true,
            withPrcPrefix: true,
        });

        const parsed = await parseBinaryDocument('legacy-report.doc', docBytes);
        expect(parsed.format).toBe('doc');
        expect(parsed.binary?.kind).toBe('doc');
        expect(parsed.segments.map((s) => s.source)).toEqual([
            'Intro Click link end',
            'Cell A',
            'Cell B',
            'Row2 A',
            'Row2 B',
            'Trailing line\nsoft break',
            'Textbox callout',
            'Header banner',
            'Footnote explanation',
            'Endnote citation',
        ]);

        // Reader descriptor, position labels, material locator & resume wiring
        expect(resolveDocumentReaderDescriptor(parsed).kind).toBe('docx');
        const labels = getDocumentGeneratedPositionLabels(parsed, (p) => `P${p}`, (l) => `[${l}]`);
        expect(labels.get(0)).toBe('[正文]');
        expect(labels.get(7)).toBe('[页眉]');
        expect(labels.get(8)).toBe('[脚注]');
        expect(labels.get(9)).toBe('[尾注]');
        const locators = documentSourceLocators(parsed);
        expect(locators[0]?.scope).toBe('docx:word/document.xml');
        const materialId = '0123456789abcdef0123456789abcdef';
        const captured = captureDocumentMaterialLocator(materialId, parsed, 0, 80);
        expect(captured?.section).toBe('docx:0');
        expect(resolveMaterialDocumentResume(captured, materialId, parsed, 80).status).toBe('exact');
        expect(resolveMaterialDocumentResume({kind: 'document', fingerprint: materialId, section: 'docx:0', page: 1}, materialId, parsed, 80).status).toBe('coarse');

        // Export to clean .docx (bilingual + translated) and re-parse with parseDocx!
        const translations = parsed.segments.map((s) => `译:${s.source}`);
        const bilingual = await createDocumentDownload(parsed, translations, 'bilingual');
        expect(bilingual.fileName).toBe('legacy-report.bilingual.docx');
        expect(bilingual.mimeType).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');

        const biZip = await JSZip.loadAsync(bilingual.data as Uint8Array);
        for (const path of Object.keys(biZip.files)) {
            assertValidXml(await biZip.file(path)!.async('string'));
        }
        const reparsed = await parseBinaryDocument('legacy-report.bilingual.docx', bilingual.data as Uint8Array);
        expect(reparsed.format).toBe('docx');
        expect(reparsed.segments.some((s) => s.source === 'Intro Click link end')).toBe(true);
        expect(reparsed.segments.some((s) => s.source === '译:Intro Click link end')).toBe(true);
        expect(reparsed.segments.some((s) => s.source === '译:Header banner')).toBe(true);

        const translatedOnly = await createDocumentDownload(parsed, translations, 'translated');
        expect(translatedOnly.fileName).toBe('legacy-report.translated.docx');
        const trReparsed = await parseBinaryDocument('legacy-report.translated.docx', translatedOnly.data as Uint8Array);
        expect(trReparsed.segments[0]?.source).toBe('译:Intro Click link end');

        // Word 6.0 / 95 fallback
        const word6Stream = new Uint8Array(128);
        const w6v = new DataView(word6Stream.buffer);
        w6v.setUint16(0, 0xa5dc, true);
        w6v.setUint16(2, 0x0065, true);
        w6v.setUint32(0x18, 64, true);
        const w6Text = encodeLatin1('Word 95 paragraph\r');
        word6Stream.set(w6Text, 64);
        w6v.setUint32(0x1c, 64 + w6Text.byteLength, true);
        const w6Cfb = buildSyntheticCfb([{name: 'WordDocument', data: word6Stream}]);
        const parsedW6 = await parseBinaryDocument('old95.doc', w6Cfb);
        expect(parsedW6.segments.map((s) => s.source)).toEqual(['Word 95 paragraph']);

        // Nested field stripping edge case
        expect(stripWordFieldCodes('A \u0013 outer \u0013 inner \u0015 \u0014Shown\u0015 B')).toBe('A Shown B');
        expect(stripWordFieldCodes('plain')).toBe('plain');
    });

    it('parses RTF, WordML 2003, HTML, and MHTML saved as .doc (plus misnamed .docx->.doc and .doc->.docx)', async () => {
        // RTF with CJK GBK hex bytes, \uN Unicode, skipped fonttbl/fldinst, kept fldrslt, and table
        const rtfRaw = '{\\rtf1\\ansi\\ansicpg936\\uc1{\\fonttbl{\\f0 SimSun;}}{\\*\\generator test}\\par Hello \\\'c4\\\'e3\\\'ba\\\'c3 \\u20013?\\~world\\emdash\\endash\\lquote\\rquote\\ldblquote\\rdblquote\\bullet\\tab\\{\\\\\\}\\line next\\par{\\field{\\*\\fldinst HYPERLINK "http://a"}{\\fldrslt Link Text}}\\par Col1\\cell Col2\\cell\\row}';
        const rtfDoc = await parseBinaryDocument('note.doc', encodeLatin1(rtfRaw));
        expect(rtfDoc.format).toBe('doc');
        expect(rtfDoc.binary?.kind === 'doc' && rtfDoc.binary.sourceContainer).toBe('rtf');
        expect(rtfDoc.segments.some((s) => s.source.includes('你好') && s.source.includes('中'))).toBe(true);
        expect(rtfDoc.segments.some((s) => s.source === 'Link Text')).toBe(true);
        expect(rtfDoc.segments.some((s) => s.source === 'Col1')).toBe(true);
        expect(rtfDoc.segments.some((s) => s.source === 'Col2')).toBe(true);

        // WordML 2003 saved as .doc
        const wordMl = `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Word.Document"?>
<w:wordDocument xmlns:w="http://schemas.microsoft.com/office/word/2003/wordml">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Annual Plan</w:t></w:r></w:p>
    <w:p><w:pPr><w:listPr/></w:pPr><w:r><w:t>Bullet item</w:t><w:br/><w:tab/><w:t>continued</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table value</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body>
</w:wordDocument>`;
        const wordMlDoc = await parseBinaryDocument('plan.doc', new TextEncoder().encode(wordMl));
        expect(wordMlDoc.segments.map((s) => [s.role, s.source])).toEqual([
            ['heading', 'Annual Plan'],
            ['list-item', 'Bullet item\n\tcontinued'],
            ['paragraph', 'Table value'],
        ]);

        // HTML saved as .doc
        const htmlDocBytes = new TextEncoder().encode('<!DOCTYPE html><html><head><style>body{color:red}</style></head><body><h1>Report Title</h1><p>First &amp; best paragraph.</p><ul><li>Item one</li></ul><table><tr><th>Name</th><th>Note</th></tr><tr><td>Alpha</td><td>Ready</td></tr></table></body></html>');
        const htmlDoc = await parseBinaryDocument('oa-export.doc', htmlDocBytes);
        expect(htmlDoc.segments.map((s) => [s.role, s.source])).toEqual([
            ['title', 'Report Title'],
            ['paragraph', 'First & best paragraph.'],
            ['list-item', 'Item one'],
            ['paragraph', 'Name'],
            ['paragraph', 'Note'],
            ['paragraph', 'Alpha'],
            ['paragraph', 'Ready'],
        ]);

        // MHTML saved as .doc (quoted-printable + base64)
        const mhtmlQp = 'MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary="BOUND"\r\n\r\n--BOUND\r\nContent-Type: text/html; charset="utf-8"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<html><body><p>Hello=20MHTML=\r\n=20World</p></body></html>\r\n--BOUND--\r\n';
        const mhtmlDoc = await parseBinaryDocument('web.doc', encodeLatin1(mhtmlQp));
        expect(mhtmlDoc.segments.map((s) => s.source)).toEqual(['Hello MHTML World']);

        const b64Html = globalThis.btoa('<html><body><p>Base64 MHTML</p></body></html>');
        const mhtmlB64 = `MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=B2\r\n\r\n--B2\r\nContent-Type: text/plain\r\n\r\nskip\r\n--B2\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64Html}\r\n--B2--`;
        expect(extractHtmlFromMhtml(encodeLatin1(mhtmlB64))).toContain('Base64 MHTML');

        // Misnamed OOXML .docx with .doc extension -> lossless parseDocx + exports .docx
        const realDocxZip = await buildZipBytes({
            '[Content_Types].xml': '<Types/>',
            'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Actually DOCX</w:t></w:r></w:p></w:body></w:document>',
        });
        const renamedDoc = await parseBinaryDocument('misnamed.doc', realDocxZip);
        expect(renamedDoc.format).toBe('docx');
        expect(renamedDoc.segments[0]?.source).toBe('Actually DOCX');
        const renamedExport = await createDocumentDownload(renamedDoc, ['实际是 DOCX'], 'translated');
        expect(renamedExport.fileName).toBe('misnamed.translated.docx');

        // Reverse misnaming: OLE2 .doc renamed to .docx -> parsed automatically via legacy parser!
        const oleDoc = buildSyntheticWord97Doc({pieces: [{text: 'Legacy inside docx ext\r', compressed: true}]});
        const reverseDoc = await parseBinaryDocument('renamed-to.docx', oleDoc);
        expect(reverseDoc.format).toBe('doc');
        expect(reverseDoc.segments[0]?.source).toBe('Legacy inside docx ext');
    });

    it('parses BIFF8 .xls (with SST+CONTINUE flip, RK/MULRK/NUMBER/BOOLERR/FORMULA), SpreadsheetML, HTML & CSV-as-xls, and exports .xlsx', async () => {
        const xlsBytes = buildSyntheticBiff8Xls();
        const parsed = await parseDocumentFile({
            name: 'budget.xls',
            size: xlsBytes.byteLength,
            text: async () => '',
            arrayBuffer: async () => xlsBytes.slice().buffer,
        });
        expect(parsed.format).toBe('xls');
        expect(parsed.binary?.kind).toBe('xls');
        expect(parsed.segments.map((s) => [s.contextLabel, s.source])).toEqual([
            ['总览!A1', 'Hello 世界'],
            ['总览!B1', 'Unit Price'],
            ['总览!A2', 'Direct'],
        ]);

        // Reader descriptor, locator & resume
        expect(resolveDocumentReaderDescriptor(parsed).kind).toBe('xlsx');
        const locators = documentSourceLocators(parsed);
        expect(locators[0]?.scope).toBe('xlsx:xl/worksheets/sheet1.xml');
        expect(locators[0]?.position).toBe('cell:A1');
        const materialId = 'fedcba9876543210fedcba9876543210';
        const captured = captureDocumentMaterialLocator(materialId, parsed, 0, 80);
        expect(captured?.section).toBe('xlsx:0');
        expect(resolveMaterialDocumentResume(captured, materialId, parsed, 80).status).toBe('exact');
        expect(resolveMaterialDocumentResume({kind: 'document', fingerprint: materialId, section: 'xlsx:0', page: 1}, materialId, parsed, 80).status).toBe('coarse');

        // Export to clean .xlsx and round-trip!
        const bilingual = await createDocumentDownload(parsed, ['你好世界', '单价', '直写'], 'bilingual');
        expect(bilingual.fileName).toBe('budget.bilingual.xlsx');
        expect(bilingual.mimeType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        const biZip = await JSZip.loadAsync(bilingual.data as Uint8Array);
        for (const path of Object.keys(biZip.files)) {
            assertValidXml(await biZip.file(path)!.async('string'));
        }
        const sheetXml = await biZip.file('xl/worksheets/sheet1.xml')!.async('string');
        expect(sheetXml).toContain('<v>99.5</v>');
        expect(sheetXml).toContain('<v>42</v>');
        expect(sheetXml).toContain('<v>12.5</v>');
        expect(sheetXml).toContain('<v>123</v>');

        const reparsed = await parseBinaryDocument('budget.bilingual.xlsx', bilingual.data as Uint8Array);
        expect(reparsed.format).toBe('xlsx');
        expect(reparsed.segments.map((s) => [s.contextLabel, s.source])).toEqual([
            ['总览!A1', 'Hello 世界\n你好世界'],
            ['总览!B1', 'Unit Price\n单价'],
            ['总览!A2', 'Direct\n直写'],
        ]);

        // SpreadsheetML 2003 saved as .xls
        const ssml = `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Worksheet ss:Name="Sales"><Table>
    <Row ss:Index="2">
      <Cell ss:Index="2"><Data ss:Type="String">Quarter</Data></Cell>
      <Cell><Data ss:Type="Number">2026</Data></Cell>
      <Cell ss:Formula="=SUM(C2:C2)"><Data ss:Type="Number">2026</Data></Cell>
      <Cell><Data ss:Type="Boolean">1</Data></Cell>
    </Row>
  </Table></Worksheet>
</Workbook>`;
        const ssmlDoc = await parseBinaryDocument('erp.xls', new TextEncoder().encode(ssml));
        expect(ssmlDoc.segments.map((s) => [s.contextLabel, s.source])).toEqual([['Sales!B2', 'Quarter']]);

        // HTML table saved as .xls (with colspan) + MHTML-as-xls
        const htmlXls = await parseBinaryDocument('web.xls', new TextEncoder().encode('<html><body><table><tr><th colspan="2">Product Name</th><th>Price</th></tr><tr><td>Widget</td><td>Pro</td><td>100</td></tr></table></body></html>'));
        expect(htmlXls.segments.map((s) => [s.contextLabel, s.source])).toEqual([
            ['Sheet 1!A1', 'Product Name'],
            ['Sheet 1!C1', 'Price'],
            ['Sheet 1!A2', 'Widget'],
            ['Sheet 1!B2', 'Pro'],
        ]);

        // CSV / TSV saved as .xls
        const csvXls = await parseBinaryDocument('export.xls', new TextEncoder().encode('Title,Amount\nLaunch Plan,42\n'));
        expect(csvXls.segments.map((s) => [s.contextLabel, s.source])).toEqual([
            ['Sheet 1!A1', 'Title'],
            ['Sheet 1!B1', 'Amount'],
            ['Sheet 1!A2', 'Launch Plan'],
        ]);
        const tsvXls = await parseBinaryDocument('tab.xls', new TextEncoder().encode('ColA\tColB\nHello\tWorld\n'));
        expect(tsvXls.segments).toHaveLength(4);

        // Misnamed XLSX as .xls + reverse OLE2 .xls renamed to .xlsx
        const realXlsx = await buildZipBytes({
            '[Content_Types].xml': '<Types/>',
            'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Real XLSX</t></is></c></row></sheetData></worksheet>',
        });
        const renamedXls = await parseBinaryDocument('fake.xls', realXlsx);
        expect(renamedXls.format).toBe('xlsx');
        expect((await createDocumentDownload(renamedXls, ['真 XLSX'], 'translated')).fileName).toBe('fake.translated.xlsx');

        const reverseXls = await parseBinaryDocument('old-renamed.xlsx', xlsBytes);
        expect(reverseXls.format).toBe('xls');
        expect(reverseXls.segments[0]?.source).toBe('Hello 世界');

        // Helpers edge cases
        expect(columnIndexToLetters(0)).toBe('A');
        expect(columnIndexToLetters(26)).toBe('AA');
        expect(decodeRkNumber((100 << 2) | 0x03)).toBe(1);
        expect(decodeRkNumber(0x3ff00001)).toBe(0.01);
        expect(parseBiff8Sst([new Uint8Array(2)])).toEqual([]);
    });

    it('parses PowerPoint 97-2003 .ppt (Current User + UserEdit + PersistDir + SLWT + shapes + notes) and exports .pptx', async () => {
        const pptBytes = buildSyntheticPpt();
        const parsed = await parseBinaryDocument('deck.ppt', pptBytes);
        expect(parsed.format).toBe('ppt');
        expect(parsed.binary?.kind).toBe('ppt');
        expect(parsed.segments.map((s) => [s.contextLabel, s.role, s.source])).toEqual([
            ['Slide 1', 'heading', 'Quarterly Roadmap'],
            [undefined, 'paragraph', 'Expand native formats'],
            [undefined, 'paragraph', 'Improve large-file speed'],
            [undefined, 'paragraph', 'Extra shape callout'],
            ['Slide 1 Notes', 'paragraph', 'Remind audience about Q3'],
            [undefined, 'paragraph', 'Speaker note from container'],
        ]);
        // Master slide boilerplate excluded!
        expect(parsed.segments.some((s) => s.source.includes('Master title'))).toBe(false);

        const locators = documentSourceLocators(parsed);
        expect(locators[0]?.scope).toBe('pptx:ppt/slides/slide1.xml');

        // Export to clean .pptx and round-trip via parsePptx!
        const translations = ['季度路线图', '扩展原生格式', '提升大文件性能', '额外图形标注', '提醒听众关注 Q3', '备注容器补充'];
        const bilingual = await createDocumentDownload(parsed, translations, 'bilingual');
        expect(bilingual.fileName).toBe('deck.bilingual.pptx');
        expect(bilingual.mimeType).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');
        const biZip = await JSZip.loadAsync(bilingual.data as Uint8Array);
        for (const path of Object.keys(biZip.files)) {
            assertValidXml(await biZip.file(path)!.async('string'));
        }
        const reparsed = await parseBinaryDocument('deck.bilingual.pptx', bilingual.data as Uint8Array);
        expect(reparsed.format).toBe('pptx');
        expect(reparsed.segments.some((s) => s.source === '季度路线图')).toBe(true);
        expect(reparsed.segments.some((s) => s.source === '提醒听众关注 Q3')).toBe(true);

        // Fallback when Current User stream is missing
        const noCuPpt = buildSyntheticPpt({withoutCurrentUser: true});
        const parsedFallback = await parseBinaryDocument('fallback.ppt', noCuPpt);
        expect(parsedFallback.segments.map((s) => s.source)).toEqual(['Extra shape callout']);

        // Misnamed PPTX as .ppt + reverse OLE2 .ppt renamed to .pptx
        const realPptx = await buildZipBytes({
            '[Content_Types].xml': '<Types/>',
            'ppt/slides/slide1.xml': '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Real PPTX</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
        });
        const renamedPpt = await parseBinaryDocument('fake.ppt', realPptx);
        expect(renamedPpt.format).toBe('pptx');
        expect((await createDocumentDownload(renamedPpt, ['真 PPTX'], 'translated')).fileName).toBe('fake.translated.pptx');

        const reversePpt = await parseBinaryDocument('old-renamed.pptx', pptBytes);
        expect(reversePpt.format).toBe('ppt');
        expect(reversePpt.segments[0]?.source).toBe('Quarterly Roadmap');
    });

    it('reports clear errors for password-encrypted, DRM-protected, corrupted, empty, and aborted legacy Office files', async () => {
        // Encrypted .doc (FIB fEncrypted)
        const encDoc = buildSyntheticWord97Doc({pieces: [{text: 'Secret\r', compressed: true}], encrypted: true});
        await expect(parseBinaryDocument('secret.doc', encDoc)).rejects.toThrow('受密码保护');

        // Encrypted OOXML (OLE2 with EncryptionInfo + EncryptedPackage) even with .docx extension!
        const encOoxml = buildSyntheticCfb([
            {name: 'EncryptionInfo', data: new Uint8Array(16)},
            {name: 'EncryptedPackage', data: new Uint8Array(32)},
        ]);
        await expect(parseBinaryDocument('locked.docx', encOoxml)).rejects.toThrow('受密码保护');

        // DRM/IRM protected OLE2
        const drmDoc = buildSyntheticCfb([
            {name: '\u0006DataSpaces', data: new Uint8Array(0), type: 1},
            {name: 'WordDocument', data: new Uint8Array(64)},
        ]);
        await expect(parseBinaryDocument('irm.doc', drmDoc)).rejects.toThrow('权限保护（DRM/IRM）');
        await expect(parseBinaryDocument('irm.xls', drmDoc)).rejects.toThrow('权限保护（DRM/IRM）');
        await expect(parseBinaryDocument('irm.ppt', drmDoc)).rejects.toThrow('权限保护（DRM/IRM）');

        // Encrypted .xls (FILEPASS) & encrypted .ppt (CryptSession10Container & EncryptedSummary)
        await expect(parseBinaryDocument('secret.xls', buildSyntheticBiff8Xls({encrypted: true}))).rejects.toThrow('受密码保护');
        await expect(parseBinaryDocument('secret.ppt', buildSyntheticPpt({encrypted: true}))).rejects.toThrow('受密码保护');
        const encSummaryPpt = buildSyntheticCfb([
            {name: 'EncryptedSummary', data: new Uint8Array(16)},
            {name: 'PowerPoint Document', data: new Uint8Array(16)},
        ]);
        await expect(parseBinaryDocument('enc2.ppt', encSummaryPpt)).rejects.toThrow('受密码保护');

        // Corrupted / unknown formats
        await expect(parseBinaryDocument('bad.doc', new Uint8Array([1, 2, 3]))).rejects.toThrow('DOC 文件格式无效');
        await expect(parseBinaryDocument('bad.xls', new Uint8Array([1, 2, 3]))).rejects.toThrow('XLS 文件格式无效');
        await expect(parseBinaryDocument('bad.ppt', new Uint8Array([1, 2, 3]))).rejects.toThrow('PPT 文件格式无效');

        // Empty translatable content
        await expect(parseBinaryDocument('empty.doc', encodeLatin1('{\\rtf1 }'))).rejects.toThrow('没有找到可翻译的段落文字');
        await expect(parseBinaryDocument('empty.xls', new TextEncoder().encode('123,456\n789,0'))).rejects.toThrow('没有找到可翻译的单元格文字');
        const emptyPpt = buildSyntheticCfb([{name: 'PowerPoint Document', data: pptRecord(0x0f, 0, 0x03e8, new Uint8Array(0))}]);
        await expect(parseBinaryDocument('empty.ppt', emptyPpt)).rejects.toThrow('没有找到可翻译的幻灯片文字');

        // Invalid binary state on render
        const invalidDoc: ParsedDocument = {fileName: 'a.doc', format: 'doc', label: 'DOC', parts: [], segments: [{id: 0, source: 'Hi'}]};
        await expect(renderLegacyDoc(invalidDoc, ['你好'], 'translated', {})).rejects.toThrow('DOC 文档状态无效');
        await expect(renderLegacyXls({...invalidDoc, format: 'xls'}, ['你好'], 'translated', {})).rejects.toThrow('XLS 文档状态无效');
        await expect(renderLegacyPpt({...invalidDoc, format: 'ppt'}, ['你好'], 'translated', {})).rejects.toThrow('PPT 文档状态无效');

        // Cancellation
        const controller = new AbortController();
        controller.abort(new Error('canceled legacy'));
        await expect(parseBinaryDocument('a.doc', encDoc, {signal: controller.signal})).rejects.toThrow('canceled legacy');
    });

    it('covers officeSniff, rtf, legacyDoc, legacyXls, legacyPpt, and ooxmlSynthesize edge cases', () => {
        // officeSniff decoding & sniffing branches
        expect(isZipSignature(new Uint8Array([0x50]))).toBe(false);
        expect(sniffOfficeContainer(new Uint8Array(0))).toBe('unknown');
        expect(decodeBytesWithLabel(encodeLatin1('abc'), 'not-a-real-charset')).toBe('abc');
        expect(decodeOfficeTextBytes(concatBytes(new Uint8Array([0xff, 0xfe]), encodeUtf16Le('Hi')))).toBe('Hi');
        expect(decodeOfficeTextBytes(new Uint8Array([0xfe, 0xff, 0x00, 0x41]))).toBe('A');
        expect(decodeOfficeTextBytes(concatBytes(new Uint8Array([0xef, 0xbb, 0xbf]), encodeLatin1('BOM')))).toBe('BOM');
        expect(decodeOfficeTextBytes(new Uint8Array([0xc4, 0xe3]))).toBe('你'); // invalid UTF-8 falls back to gb18030
        expect(decodeOfficeTextBytes(encodeLatin1('<?xml version="1.0" encoding="windows-1252"?><a/>'))).toContain('<a/>');
        expect(extractHtmlFromMhtml(encodeLatin1('no boundary here'))).toBeUndefined();
        expect(extractHtmlFromMhtml(encodeLatin1('boundary=B\r\n--B\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n\r\n@@@invalid@@@\r\n--B--'))).toBeUndefined();
        expect(extractHtmlFromMhtml(encodeLatin1('boundary=B\r\n--B\r\nContent-Type: text/html\r\n\r\n<p>Plain 8bit</p>\r\n--B--'))).toContain('Plain 8bit');

        // RTF edge cases (escaped newline, unknown symbol, trailing backslash)
        expect(parseRtfDocument(encodeLatin1('{\\rtf1 a\\\nb\\_\\-\\!\\'))).toEqual([{text: 'a'}, {text: 'b-'}]);

        // WordML & SpreadsheetML invalid XML
        expect(() => extractLegacyDocSectionsFromWordMl('<unclosed')).toThrow('WordML 文档 XML 结构无效');
        expect(() => extractLegacyXlsSheetsFromSpreadsheetMl('<unclosed')).toThrow('SpreadsheetML 文档 XML 结构无效');

        // HTML fallback without block tags
        expect(extractLegacyDocSectionsFromHtml('<div>Plain fallback text</div>')).toHaveLength(1);
        expect(extractLegacyXlsSheetsFromHtml('<table><tr><td>Only</td></tr></table>')).toHaveLength(1);
        expect(extractLegacyXlsSheetsFromDelimited('')).toEqual([]);

        // Legacy CFB missing/bad stream branches
        const emptyCfb = parseOle2Cfb(buildSyntheticCfb([{name: 'Other', data: new Uint8Array(8)}]));
        expect(() => extractLegacyDocSectionsFromCfb(emptyCfb)).toThrow('缺少有效的 WordDocument');
        expect(() => extractLegacyXlsSheetsFromCfb(emptyCfb)).toThrow('缺少有效的 Workbook');
        expect(() => extractLegacyPptSlidesFromCfb(emptyCfb)).toThrow('缺少有效的 PowerPoint Document');

        const badWordIdent = parseOle2Cfb(buildSyntheticCfb([{name: 'WordDocument', data: new Uint8Array(64)}]));
        expect(() => extractLegacyDocSectionsFromCfb(badWordIdent)).toThrow('DOC 文件头标识无效');

        // Synthesize fallback without main document.xml + footer + formula cell + empty table cell
        const synthDoc = synthesizeDocxPartXml([
            {kind: 'paragraph', text: 'Title', segmentIndex: 0, role: 'title'},
            {kind: 'paragraph', text: 'H3', segmentIndex: 1, role: 'heading', headingLevel: 3},
            {kind: 'paragraph', text: 'Item', segmentIndex: 2, role: 'list-item'},
            {kind: 'table', rows: [[[], [{text: 'Val', segmentIndex: 3, role: 'paragraph'}]]]},
        ], 'ftr');
        assertValidXml(synthDoc.source);
        const minDocx = buildMinimalDocxPackage([{path: 'word/footer1.xml', xml: synthDoc.source}]);
        expect(minDocx['word/document.xml']).toContain('w:footerReference');
        assertValidXml(minDocx['word/document.xml']);

        const minXlsx = buildMinimalXlsxPackage([{name: 'S1', path: 'xl/worksheets/sheet1.xml', xml: '<worksheet/>'}]);
        assertValidXml(minXlsx['xl/workbook.xml']);

        const minPptx = buildMinimalPptxPackage([{path: 'ppt/slides/slide1.xml', kind: 'slide', slideNumber: 1, xml: '<p:sld/>'}]);
        assertValidXml(minPptx['ppt/presentation.xml']);

        // Empty builders
        expect(buildLegacyDocParts([])).toEqual({segments: [], parts: []});
        expect(buildLegacyXlsSheets([])).toEqual({segments: [], sheets: []});
        expect(buildLegacyPptParts([])).toEqual({segments: [], parts: []});
    });

    it('covers remaining edge branches across ole2Cfb, officeSniff, rtf, legacyDoc, legacyXls, legacyPpt, ooxmlSynthesize, and legacyOfficeBinary', async () => {
        // --- ole2Cfb remaining branches ---
        const cfbMini = buildSyntheticCfb([
            {name: 'Small', data: encodeLatin1('mini')},
            {name: 'Big', data: new Uint8Array(5000).fill(0x42)},
        ], {useMiniStream: true});
        // Out-of-range FAT sector entry
        const badFatTarget = cfbMini.slice();
        const fatSec = new DataView(badFatTarget.buffer).getUint32(0x4c, true);
        const dirSec = new DataView(badFatTarget.buffer).getUint32(0x30, true);
        new DataView(badFatTarget.buffer).setUint32((fatSec + 1) * 512 + dirSec * 4, 999999, true);
        expect(() => parseOle2Cfb(badFatTarget)).toThrow('扇区索引无效');

        // Directory stream exceeding maxStreamBytes -> hits chain.length > maxSectors AND targetLength > maxStreamBytes
        const cfbMultiDir = buildSyntheticCfb([
            {name: 'S1', data: encodeLatin1('a')},
            {name: 'S2', data: encodeLatin1('b')},
            {name: 'S3', data: encodeLatin1('c')},
            {name: 'S4', data: encodeLatin1('d')},
        ]);
        expect(() => parseOle2Cfb(cfbMultiDir, {maxStreamBytes: 512})).toThrow('扇区链超出文件上限');
        expect(() => parseOle2Cfb(cfbMultiDir, {maxStreamBytes: 600})).toThrow('单个复合流体积超过安全上限');

        // Truncated final sector (written < targetLength)
        const truncatedCfb = cfbMini.slice(0, cfbMini.byteLength - 100);
        const truncArchive = parseOle2Cfb(truncatedCfb);
        expect(truncArchive.getStream('Big')!.byteLength).toBeLessThanOrEqual(5000);

        // Directory entry with nameLen = 0 and name without trailing NUL
        const dirMut = cfbMini.slice();
        const dirOffset = (dirSec + 1) * 512;
        new DataView(dirMut.buffer).setUint16(dirOffset + 128 + 0x40, 0, true); // Small -> empty name
        const noNulName = encodeUtf16Le('NoNulStream');
        dirMut.set(noNulName, dirOffset + 256);
        new DataView(dirMut.buffer).setUint16(dirOffset + 256 + 0x40, noNulName.byteLength, true);
        const mutArchive = parseOle2Cfb(dirMut);
        expect(mutArchive.hasStream('NoNulStream')).toBe(true);

        // Truncated DIFAT sector
        const truncDifat = concatBytes(cfbMini, new Uint8Array(200));
        const extraSec = Math.ceil((truncDifat.byteLength - 512) / 512) - 1;
        new DataView(truncDifat.buffer).setUint32(0x44, extraSec, true);
        new DataView(truncDifat.buffer).setUint32(0x48, 1, true);
        expect(() => parseOle2Cfb(truncDifat)).toThrow('DIFAT 扇区越界');

        // MiniFAT with miniFatSectorCount = 0 (auto-length read)
        const zeroMiniCount = cfbMini.slice();
        new DataView(zeroMiniCount.buffer).setUint32(0x40, 0, true);
        expect(parseOle2Cfb(zeroMiniCount).getStream('Small')).toEqual(encodeLatin1('mini'));

        // --- officeSniff remaining branches ---
        expect(isZipSignature(new Uint8Array([0x50, 0x4b, 0x05, 0x06]))).toBe(true);
        expect(isZipSignature(new Uint8Array([0x50, 0x4b, 0x07, 0x08]))).toBe(true);
        expect(sniffOfficeContainer(encodeLatin1('<w:wordDocument><w:body/></w:wordDocument>'))).toBe('wordml');
        expect(sniffOfficeContainer(encodeLatin1('<Workbook><Worksheet/></Workbook>'))).toBe('spreadsheetml');
        expect(extractHtmlFromMhtml(encodeLatin1('boundary=X\r\n--X\r\nmalformed-without-sep\r\n--X--\r\n'))).toBeUndefined();
        expect(extractHtmlFromMhtml(encodeLatin1('boundary=X\r\n--X--\r\n'))).toBeUndefined();

        // --- rtf remaining branches ---
        expect(parseRtfDocument(encodeLatin1('{\\rtf1\\uc1 \\u-20013\\\'3f\\u65\\\\\\par {\\*\\unknown ignored}\\row }'))).toHaveLength(1);
        expect(parseRtfDocument(encodeLatin1('{\\rtf1 {\\pict \\\'aa\\\'bb} ok\\par}'))).toEqual([{text: 'ok'}]);

        // --- legacyDoc remaining branches ---
        // Multi-line table cell (paragraph followed by cell terminator inside table) + unclosed trailing table
        const docTableEdge = buildSyntheticWord97Doc({
            pieces: [{text: 'A1\rA2\u0007B1\u0007\u0007\rTrailingCell\u0007AfterCell', compressed: true}],
            ccpText: 0, // triggers fallback to fullText when ccpText === 0
        });
        const parsedTableEdge = await parseBinaryDocument('tbl-edge.doc', docTableEdge);
        expect(parsedTableEdge.segments.map((s) => s.source)).toEqual(['A1', 'A2', 'B1', 'TrailingCell', 'AfterCell']);

        // Word 6.0/95 invalid fcMin/fcMac
        const badW6 = new Uint8Array(64);
        new DataView(badW6.buffer).setUint16(0, 0xa5dc, true);
        new DataView(badW6.buffer).setUint16(2, 0x0065, true);
        expect(() => extractLegacyDocSectionsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'WordDocument', data: badW6}])))).toThrow('Word 6.0/95');

        // Missing 0Table stream
        const w97NoTable = new Uint8Array(64);
        new DataView(w97NoTable.buffer).setUint16(0, 0xa5ec, true);
        new DataView(w97NoTable.buffer).setUint16(2, 0x00c1, true);
        expect(() => extractLegacyDocSectionsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'WordDocument', data: w97NoTable}])))).toThrow('缺少 0Table');

        // Truncated FIBs (len 32, FibRgW OOB, FibRgLw OOB, FibRgFcLcb OOB)
        const makeBadWord = (wordData: Uint8Array, tableData: Uint8Array = new Uint8Array(16)) => parseOle2Cfb(buildSyntheticCfb([
            {name: 'WordDocument', data: wordData},
            {name: '0Table', data: tableData},
        ]));
        const fib32 = new Uint8Array(32);
        new DataView(fib32.buffer).setUint16(0, 0xa5ec, true);
        new DataView(fib32.buffer).setUint16(2, 0x00c1, true);
        expect(() => extractLegacyDocSectionsFromCfb(makeBadWord(fib32))).toThrow('FIB 长度不足');

        const fibBadW = new Uint8Array(40);
        new DataView(fibBadW.buffer).setUint16(0, 0xa5ec, true);
        new DataView(fibBadW.buffer).setUint16(2, 0x00c1, true);
        new DataView(fibBadW.buffer).setUint16(32, 100, true);
        expect(() => extractLegacyDocSectionsFromCfb(makeBadWord(fibBadW))).toThrow('FibRgW 越界');

        const fibBadLw = new Uint8Array(44);
        new DataView(fibBadLw.buffer).setUint16(0, 0xa5ec, true);
        new DataView(fibBadLw.buffer).setUint16(2, 0x00c1, true);
        new DataView(fibBadLw.buffer).setUint16(32, 0, true);
        new DataView(fibBadLw.buffer).setUint16(34, 2, true);
        expect(() => extractLegacyDocSectionsFromCfb(makeBadWord(fibBadLw))).toThrow('FibRgLw 越界');

        const fibBadFc = new Uint8Array(100);
        new DataView(fibBadFc.buffer).setUint16(0, 0xa5ec, true);
        new DataView(fibBadFc.buffer).setUint16(2, 0x00c1, true);
        new DataView(fibBadFc.buffer).setUint16(32, 0, true);
        new DataView(fibBadFc.buffer).setUint16(34, 11, true);
        new DataView(fibBadFc.buffer).setUint16(36 + 44, 10, true); // cbRgFcLcb < 34
        expect(() => extractLegacyDocSectionsFromCfb(makeBadWord(fibBadFc))).toThrow('FibRgFcLcb');

        // Clx errors (zero lcbClx, truncated Prc, missing Pcdt, bad PlcPcd size, piece with cpEnd<=cpStart & OOB byteOffset)
        const makeClxWord = (tableData: Uint8Array, lcbOverride?: number) => {
            const w = new Uint8Array(400);
            const v = new DataView(w.buffer);
            v.setUint16(0, 0xa5ec, true);
            v.setUint16(2, 0x00c1, true);
            v.setUint16(32, 0, true);
            v.setUint16(34, 11, true);
            v.setUint16(80, 34, true);
            v.setUint32(82 + 33 * 8, 0, true);
            v.setUint32(82 + 33 * 8 + 4, lcbOverride ?? tableData.byteLength, true);
            return makeBadWord(w, tableData);
        };
        expect(() => extractLegacyDocSectionsFromCfb(makeClxWord(new Uint8Array(4), 0))).toThrow('片段表偏移无效');
        expect(() => extractLegacyDocSectionsFromCfb(makeClxWord(new Uint8Array([0x01, 0x00])))).toThrow('Prc 记录损坏');
        expect(() => extractLegacyDocSectionsFromCfb(makeClxWord(new Uint8Array([0x99, 0, 0, 0, 0])))).toThrow('PlcPcd');
        expect(() => extractLegacyDocSectionsFromCfb(makeClxWord(new Uint8Array([0x02, 5, 0, 0, 0, 0, 0, 0, 0, 0])))).toThrow('片段表长度不合法');

        // Piece with zero-length CP and OOB byteOffset -> returns empty sections safely
        const oobPlc = new Uint8Array(5 + 3 * 4 + 2 * 8);
        const oobV = new DataView(oobPlc.buffer);
        oobPlc[0] = 0x02;
        oobV.setUint32(1, 3 * 4 + 2 * 8, true);
        oobV.setUint32(5, 5, true);
        oobV.setUint32(9, 5, true); // cpEnd <= cpStart
        oobV.setUint32(13, 10, true);
        oobV.setUint32(5 + 12 + 8 + 2, 999999, true); // byteOffset >= wordStream.byteLength
        expect(extractLegacyDocSectionsFromCfb(makeClxWord(oobPlc))).toEqual([]);

        // WordML with Title style + nested table + text outside body
        const wordMlTitle = '<w:wordDocument xmlns:w="http://schemas.microsoft.com/office/word/2003/wordml"><w:p><w:t>Outside</w:t></w:p><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Main Title</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Nested</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl></w:body></w:wordDocument>';
        expect(extractLegacyDocSectionsFromWordMl(wordMlTitle)[0]?.blocks).toHaveLength(2);

        // --- legacyXls remaining branches ---
        // Truncated SST, odd-byte truncated UTF-16 SST chunk (must terminate without infinite loop!), BIFF5 Book stream
        expect(parseBiff8Sst([new Uint8Array([1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0x01, 0x41])])).toEqual(['']);
        expect(parseBiff8Sst([new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0, 5, 0, 0x00, 0x41])])).toEqual(['A']);
        expect(parseBiff8Sst([new Uint8Array([1, 0, 0, 0, 1, 0, 0, 0, 5, 0, 0x0c])])).toEqual(['']);

        // BIFF5 Book stream with codepage 936 + LABEL + BOUNDSHEET (empty name -> default Sheet 1) + OOB BOUNDSHEET
        const bof5 = new Uint8Array(8);
        new DataView(bof5.buffer).setUint16(0, 0x0500, true);
        const cp936 = new Uint8Array(2);
        new DataView(cp936.buffer).setUint16(0, 936, true);
        const biff5Label = concatBytes(new Uint8Array([0, 0, 0, 0, 0, 0, 4, 0]), new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]));
        const biff5Sheet = concatBytes(biffRecord(0x0809, bof5), biffRecord(0x0204, biff5Label), biffRecord(0x000a, new Uint8Array(0)));
        const bsEmptyName = new Uint8Array([0, 0, 0, 0, 0, 0, 1, 0x20]);
        const bsOob = new Uint8Array([0xff, 0xff, 0x00, 0x00, 0, 0, 1, 0x41]);
        const pre5 = concatBytes(biffRecord(0x0809, bof5), biffRecord(0x0042, cp936));
        const sheet5Off = pre5.byteLength + (4 + bsEmptyName.byteLength) + (4 + bsOob.byteLength) + 4;
        new DataView(bsEmptyName.buffer).setUint32(0, sheet5Off, true);
        const book5 = concatBytes(pre5, biffRecord(0x0085, bsEmptyName), biffRecord(0x0085, bsOob), biffRecord(0x000a, new Uint8Array(0)), biff5Sheet);
        const parsedBiff5 = extractLegacyXlsSheetsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'Book', data: book5}])));
        expect(parsedBiff5[0]?.name).toBe('Sheet 1');
        expect(parsedBiff5[0]?.cells[0]?.value).toBe('你好');

        // BIFF8 without BOUNDSHEET + FILEPASS inside sheet
        const noBsBook = concatBytes(
            biffRecord(0x0809, new Uint8Array([0x00, 0x06, 0x10, 0x00])),
            biffRecord(0x00d6, concatBytes(new Uint8Array([0, 0, 0, 0, 0, 0, 2, 0, 0x0d, 0, 0, 0, 0, 0, 0]), encodeUtf16Le('AB'))),
            biffRecord(0x000a, new Uint8Array(0)),
        );
        expect(extractLegacyXlsSheetsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'Workbook', data: noBsBook}])))[0]?.cells[0]?.value).toBe('AB');

        const encInSheet = concatBytes(
            biffRecord(0x0809, new Uint8Array([0x00, 0x06, 0x05, 0x00])),
            biffRecord(0x0085, new Uint8Array([25, 0, 0, 0, 0, 0, 1, 0, 0x53])),
            biffRecord(0x000a, new Uint8Array(0)),
            biffRecord(0x002f, new Uint8Array(4)),
        );
        expect(() => extractLegacyXlsSheetsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'Workbook', data: encInSheet}])))).toThrow('受密码保护');

        // SpreadsheetML default sheet name + formula with string cached value + non-prefixed tags + boolean false
        const ssmlEdge = '<Workbook><Worksheet Name=""><Table><Row><Cell><Data Type="Boolean">0</Data></Cell><Cell ss:Formula="=A1"><Data ss:Type="String">CachedText</Data></Cell></Row></Table></Worksheet></Workbook>';
        const ssmlDrafts = extractLegacyXlsSheetsFromSpreadsheetMl(ssmlEdge);
        expect(ssmlDrafts[0]?.name).toBe('Sheet 1');
        const builtSsml = buildLegacyXlsSheets([{name: 'S', cells: [...ssmlDrafts[0]!.cells, {row: 0, col: 2, kind: 'formula', value: ''}, {row: 0, col: 3, kind: 'string', value: 'Hello'}]}]);
        expect(builtSsml.sheets[0]?.source).toContain('t="str"');

        // HTML-as-xls without <table> wrapper & invalid colspan
        expect(extractLegacyXlsSheetsFromHtml('<tr><td colspan="0">Cell</td><td></td></tr>')[0]?.cells).toHaveLength(1);

        // --- legacyPpt remaining branches ---
        // Deep recursion > 32 guard, bad Current User header, UserEditAtom loop, duplicate text in container, top-level CryptSession10Container
        const badCuPpt = buildSyntheticCfb([
            {name: 'PowerPoint Document', data: pptRecord(0x0f, 0, 0x03e8, new Uint8Array(0))},
            {name: 'Current User', data: pptRecord(0, 0, 0x1234, new Uint8Array(20))},
        ]);
        expect(extractLegacyPptSlidesFromCfb(parseOle2Cfb(badCuPpt))).toEqual([]);

        // CryptSession10Container at top level & inside SlideContainer
        const topCrypt = buildSyntheticCfb([
            {name: 'PowerPoint Document', data: pptRecord(0x0f, 0, 0x2f14, new Uint8Array(4))},
        ]);
        expect(() => extractLegacyPptSlidesFromCfb(parseOle2Cfb(topCrypt))).toThrow('受密码保护');

        const slideCrypt = buildSyntheticCfb([
            {name: 'PowerPoint Document', data: pptRecord(0x0f, 0, 0x03ee, pptRecord(0x0f, 0, 0x2f14, new Uint8Array(4)))},
        ]);
        expect(() => extractLegacyPptSlidesFromCfb(parseOle2Cfb(slideCrypt))).toThrow('受密码保护');

        // Deeply nested container > 32 levels inside SlideContainer
        let nested = pptRecord(0, 0, 0x0fa0, encodeUtf16Le('Too deep'));
        for (let depth = 0; depth < 35; depth += 1) {
            nested = pptRecord(0x0f, 0, 0xf003, nested);
        }
        const deepSlide = buildSyntheticCfb([{name: 'PowerPoint Document', data: pptRecord(0x0f, 0, 0x03ee, nested)}]);
        expect(extractLegacyPptSlidesFromCfb(parseOle2Cfb(deepSlide))).toEqual([]);

        // Body-only slide synthesis + heading without headingLevel + empty paragraph
        const bodyOnlyPpt = buildLegacyPptParts([{slideNumber: 1, paragraphs: [{text: 'Only body', role: 'paragraph'}], notes: []}]);
        assertValidXml(bodyOnlyPpt.parts[0]!.source);
        const docHeadingDefault = synthesizeDocxPartXml([
            {kind: 'paragraph', text: '', segmentIndex: 0, role: 'heading'},
        ], 'document');
        assertValidXml(docHeadingDefault.source);
        expect(docHeadingDefault.source).toContain('Heading2');
        expect(docHeadingDefault.source).toContain('<w:t></w:t>');

        // --- legacyOfficeBinary MHTML branches ---
        const mhtmlBad = encodeLatin1('MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=Z\r\n\r\n--Z\r\nContent-Type: text/plain\r\n\r\nhi\r\n--Z--');
        await expect(parseBinaryDocument('bad-mhtml.doc', mhtmlBad)).rejects.toThrow('MHTML 文档中缺少');
        await expect(parseBinaryDocument('bad-mhtml.xls', mhtmlBad)).rejects.toThrow('MHTML 表格文档中缺少');
        const mhtmlXls = encodeLatin1('MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=Z\r\n\r\n--Z\r\nContent-Type: text/html\r\n\r\n<table><tr><td>Sales</td></tr></table>\r\n--Z--');
        expect((await parseBinaryDocument('ok-mhtml.xls', mhtmlXls)).segments[0]?.source).toBe('Sales');

        // Reverse misnamed OOXML export with .docx/.pptx/.xlsx extensions stays .docx/.pptx/.xlsx
        const badBiffBook = buildSyntheticCfb([{name: 'WordDocument', data: new Uint8Array(10)}]);
        expect(() => extractLegacyDocSectionsFromCfb(parseOle2Cfb(badBiffBook))).toThrow('缺少有效的 WordDocument');
    });

    it('closes 100% branch coverage on all legacy Office core modules', async () => {
        // --- officeSniff ---
        expect(decodeOfficeTextBytes(new Uint8Array([0x41]))).toBe('A'); // byteLength < 2
        expect(extractHtmlFromMhtml(encodeLatin1('boundary=Q\r\n--Q\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>A=ZZB</p>\r\n--Q--'))).toContain('A=ZZB');
        expect(sniffOfficeContainer(encodeLatin1('<?xml version="1.0"?><unknown/>'))).toBe('unknown');

        // --- rtf ---
        // Extra closing brace (stack.length === 1), raw \r\n, skipped escaped chars (\{ \~ \\\n) inside skipped group
        expect(parseRtfDocument(encodeLatin1('{\\rtf1}}\r\n{\\pict \\{\\~\\\n}Text\\par'))).toEqual([{text: 'Text'}]);

        // --- ooxmlSynthesize ---
        const docOnly = buildMinimalDocxPackage([
            {path: 'word/document.xml', xml: '<w:document><w:body><w:p/><w:sectPr/></w:body></w:document>'},
            {path: 'word/custom.xml', xml: '<x/>'},
        ]);
        expect(docOnly['word/custom.xml']).toBe('<x/>');
        const headingOnlyPpt = buildLegacyPptParts([
            {slideNumber: 1, paragraphs: [{text: 'Only Title', role: 'heading'}], notes: []},
            {slideNumber: 2, paragraphs: [], notes: ['Note without slide body']},
        ]);
        expect(headingOnlyPpt.parts).toHaveLength(2);
        const boolFalseSheet = buildLegacyXlsSheets([
            {name: 'S', cells: [{row: 0, col: 0, kind: 'boolean', value: '0'}, {row: 0, col: 1, kind: 'string', value: 'Text'}]},
        ]);
        expect(boolFalseSheet.sheets[0]?.source).toContain('<v>0</v>');

        // --- legacyDoc ---
        // Orphan \x14 & \x15 without matching \x13
        expect(stripWordFieldCodes('a\u0014b\u0015c')).toBe('abc');
        // Non-table blank line and text line inside active table cell (currentCell/currentRow > 0)
        const docMultiLineCell = buildSyntheticWord97Doc({
            pieces: [{text: 'C1\u0007C2\r\rLineInCell\r\u0007\u0007\r', compressed: true}],
        });
        expect(extractLegacyDocSectionsFromCfb(parseOle2Cfb(docMultiLineCell))[0]?.blocks).toHaveLength(1);
        // Empty Word 6.0/95 content + empty hdd/ftn/edn subdocs
        const emptyW6 = new Uint8Array(96);
        new DataView(emptyW6.buffer).setUint16(0, 0xa5dc, true);
        new DataView(emptyW6.buffer).setUint16(2, 0x0065, true);
        new DataView(emptyW6.buffer).setUint32(0x18, 64, true);
        emptyW6.set(encodeLatin1('   \r'), 64);
        new DataView(emptyW6.buffer).setUint32(0x1c, 68, true);
        expect(extractLegacyDocSectionsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'WordDocument', data: emptyW6}])))).toEqual([]);
        const emptySubdocs = buildSyntheticWord97Doc({
            pieces: [{text: 'Body\r   \r   \r   \r', compressed: true}],
            ccpText: 5,
            ccpFtn: 4,
            ccpHdd: 4,
            ccpEdn: 4,
        });
        expect(extractLegacyDocSectionsFromCfb(parseOle2Cfb(emptySubdocs))).toHaveLength(1);
        // WordML: pStyle without w:val, empty paragraph, plain paragraph, empty WordML
        expect(extractLegacyDocSectionsFromWordMl('<w:wordDocument xmlns:w="http://schemas.microsoft.com/office/word/2003/wordml"><w:body><w:p><w:pPr><w:pStyle/></w:pPr><w:r><w:t>Plain</w:t></w:r></w:p><w:p><w:r><w:t>   </w:t></w:r></w:p></w:body></w:wordDocument>')[0]?.blocks).toHaveLength(1);
        expect(extractLegacyDocSectionsFromWordMl('<w:wordDocument xmlns:w="http://schemas.microsoft.com/office/word/2003/wordml"><w:body/></w:wordDocument>')).toEqual([]);
        // HTML: h2 heading, empty <p>, table with empty cell & empty row, empty table, empty HTML
        expect(extractLegacyDocSectionsFromHtml('<h2>Sub</h2><p>  </p><table><tr><td></td><td>Val</td></tr><tr><td></td></tr></table><table><tr><td></td></tr></table>')[0]?.blocks).toHaveLength(2);
        expect(extractLegacyDocSectionsFromHtml('   \n  \n  ')).toEqual([]);
        // buildLegacyDocParts with section containing zero blocks
        expect(buildLegacyDocParts([{path: 'word/document.xml', rootKind: 'document', blocks: []}]).parts).toEqual([]);

        // --- legacyXls ---
        // Encrypted OLE2 OOXML in XLS
        const encXlsOoxml = buildSyntheticCfb([
            {name: 'EncryptionInfo', data: new Uint8Array(8)},
            {name: 'EncryptedPackage', data: new Uint8Array(8)},
        ]);
        expect(() => extractLegacyXlsSheetsFromCfb(parseOle2Cfb(encXlsOoxml))).toThrow('受密码保护');
        // Unknown codepage, invalid SST index, NaN NUMBER, BOOLERR error + false, FORMULA string marker (0xFFFF) + NaN, truncated LABEL/RSTRING
        const bof8 = new Uint8Array([0x00, 0x06, 0x10, 0x00]);
        const unknownCp = new Uint8Array([0x99, 0x99]);
        const badSstRef = new Uint8Array(10);
        new DataView(badSstRef.buffer).setUint32(6, 99, true);
        const nanNum = new Uint8Array(14);
        new DataView(nanNum.buffer).setFloat64(6, Number.NaN, true);
        const boolFalse = new Uint8Array([0, 0, 1, 0, 0, 0, 0, 0]);
        const boolErr = new Uint8Array([0, 0, 2, 0, 0, 0, 7, 1]);
        const formulaStrMarker = new Uint8Array(14);
        new DataView(formulaStrMarker.buffer).setUint16(12, 0xffff, true);
        const formulaNan = new Uint8Array(14);
        new DataView(formulaNan.buffer).setFloat64(6, Number.NaN, true);
        const truncLabel1 = new Uint8Array(7); // too short for lengthBytes=2 at off=6
        const truncLabel2 = new Uint8Array(8); // cch present at 6..7, no flags byte at 8
        const edgeBook = concatBytes(
            biffRecord(0x0809, bof8),
            biffRecord(0x0042, unknownCp),
            biffRecord(0x00fd, badSstRef),
            biffRecord(0x0203, nanNum),
            biffRecord(0x0205, boolFalse),
            biffRecord(0x0205, boolErr),
            biffRecord(0x0006, formulaStrMarker),
            biffRecord(0x0006, formulaNan),
            biffRecord(0x0204, truncLabel1),
            biffRecord(0x0204, truncLabel2),
            biffRecord(0x000a, new Uint8Array(0)),
        );
        const edgeXls = extractLegacyXlsSheetsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'Workbook', data: edgeBook}])));
        expect(edgeXls[0]?.cells.some((c) => c.kind === 'boolean' && c.value === '0')).toBe(true);
        // Boundsheet with short payload (<8) hitting decodeBiffString lengthBytes check directly via RSTRING with 6-byte payload
        const shortLabelRec = new Uint8Array(8);
        new DataView(shortLabelRec.buffer).setUint16(6, 5, true); // no flags byte at offset 8 -> pos >= payload.byteLength
        const edgeBook2 = concatBytes(
            biffRecord(0x0809, bof8),
            biffRecord(0x00d6, shortLabelRec),
            biffRecord(0x000a, new Uint8Array(0)),
        );
        expect(extractLegacyXlsSheetsFromCfb(parseOle2Cfb(buildSyntheticCfb([{name: 'Workbook', data: edgeBook2}])))[0]?.cells[0]?.value).toBe('');
        // SpreadsheetML with namespaced tags (<ss:Worksheet>), empty <Data>, and missing name attribute
        const nsSsml = '<ss:Workbook xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><ss:Worksheet><ss:Table><ss:Row><ss:Cell><ss:Data/></ss:Cell></ss:Row></ss:Table></ss:Worksheet></ss:Workbook>';
        expect(extractLegacyXlsSheetsFromSpreadsheetMl(nsSsml)[0]?.name).toBe('Sheet 1');
        // HTML empty table + delimited with empty cells
        expect(extractLegacyXlsSheetsFromHtml('<table><tr><td></td></tr></table>')).toEqual([]);
        expect(extractLegacyXlsSheetsFromDelimited('A,,B\n')).toHaveLength(1);

        // --- legacyPpt ---
        // Exercise: out-of-bounds readRecordHeader (via UserEdit pointing near EOF), invalid persistDir type, invalid UserEdit type,
        // SlideAtom with notesIdRef=0, heading inside SlideContainer, non-container atom inside SlideContainer,
        // unknown record inside SLWT, docPersistId missing from persistMap, candidate != RT_DOCUMENT, non-SLWT inside DocumentContainer,
        // slideOffset missing / wrong type, duplicate text in SlideContainer & NotesContainer, slide with no notes, noteOffset missing / wrong type, empty slide in SLWT
        const textHeader = (t: number) => {const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, t, true); return pptRecord(0, 0, 0x0f9f, b);};
        const textChars = (s: string) => pptRecord(0, 0, 0x0fa0, encodeUtf16Le(s));
        const slidePersist = (p: number, id: number) => {const b = new Uint8Array(20); const v = new DataView(b.buffer); v.setUint32(0, p, true); v.setUint32(12, id, true); return pptRecord(0, 0, 0x03f3, b);};

        // Case 1: CurrentUser -> UserEdit with bad persistDir offset & bad docPersistId -> falls back to top-level DocumentContainer
        const slideAtomZero = new Uint8Array(24); // notesIdRef = 0
        const slideC = pptRecord(0x0f, 0, 0x03ee, concatBytes(
            pptRecord(2, 0, 0x03ef, slideAtomZero),
            pptRecord(0, 0, 0x9999, new Uint8Array(4)), // unknown non-container atom
            textHeader(0),
            textChars('DupTitle\r12345'), // DupTitle already in SLWT + non-translatable 12345
        ));
        const wrongTypeRec = pptRecord(0, 0, 0x9999, new Uint8Array(4));
        const notesDupContainer = pptRecord(0x0f, 0, 0x03f0, concatBytes(
            textHeader(2),
            textChars('DupNote'),
        ));
        const slideAtomNote = new Uint8Array(24);
        new DataView(slideAtomNote.buffer).setUint32(16, 301, true);
        const slideWithNote = pptRecord(0x0f, 0, 0x03ee, pptRecord(2, 0, 0x03ef, slideAtomNote));

        const docRec = pptRecord(0x0f, 0, 0x03e8, concatBytes(
            pptRecord(0, 0, 0x9999, new Uint8Array(4)), // non-SLWT child
            pptRecord(0x0f, 0, 0x0ff0, concatBytes(
                pptRecord(0, 0, 0x9999, new Uint8Array(4)), // before SlidePersistAtom
                slidePersist(10, 100), // points to slideC (notesIdRef=0, dup text)
                textHeader(0),
                textChars('DupTitle'),
                slidePersist(11, 101), // points to wrongTypeRec (not RT_SLIDE)
                slidePersist(999, 102), // missing from persistMap & no text -> skipped!
                slidePersist(12, 103), // points to slideWithNote -> links note 301
            )),
            pptRecord(0x0f, 2, 0x0ff0, concatBytes(
                slidePersist(13, 301), // points to notesDupContainer with duplicate note text
                textHeader(2),
                textChars('DupNote\rDupNote'),
                slidePersist(14, 302), // unused note with wrong type
            )),
        ));

        const oSlideC = docRec.byteLength;
        const oWrong = oSlideC + slideC.byteLength;
        const oSlideNote = oWrong + wrongTypeRec.byteLength;
        const oNotesDup = oSlideNote + slideWithNote.byteLength;
        const oPd = oNotesDup + notesDupContainer.byteLength;
        const pdBuf = new Uint8Array(4 + 5 * 4);
        const pdV = new DataView(pdBuf.buffer);
        pdV.setUint32(0, (5 << 20) | 10, true);
        pdV.setUint32(4, oSlideC, true); // 10 -> slideC
        pdV.setUint32(8, oWrong, true); // 11 -> wrongTypeRec
        pdV.setUint32(12, oSlideNote, true); // 12 -> slideWithNote
        pdV.setUint32(16, oNotesDup, true); // 13 -> notesDupContainer
        pdV.setUint32(20, oWrong, true); // 14 -> wrongTypeRec
        const pdRec = pptRecord(0, 0, 0x1772, pdBuf);

        const oUe1 = oPd + pdRec.byteLength;
        const ue1Buf = new Uint8Array(28);
        const ue1V = new DataView(ue1Buf.buffer);
        ue1V.setUint32(8, oWrong, true); // lastEditOffset points to wrong record -> hits break on line 141
        ue1V.setUint32(12, oPd, true);
        ue1V.setUint32(16, 11, true); // docPersistId=11 points to wrongTypeRec -> candidate?.type !== RT_DOCUMENT!
        const ue1Rec = pptRecord(0, 0, 0x0ff5, ue1Buf);

        const pptStreamEdge = concatBytes(docRec, slideC, wrongTypeRec, slideWithNote, notesDupContainer, pdRec, ue1Rec);
        const cuBuf = new Uint8Array(20);
        new DataView(cuBuf.buffer).setUint32(8, oUe1, true);
        const edgePptArchive = parseOle2Cfb(buildSyntheticCfb([
            {name: 'PowerPoint Document', data: pptStreamEdge},
            {name: 'Current User', data: pptRecord(0, 0, 0x0ff6, cuBuf)},
        ]));
        const edgeSlides = extractLegacyPptSlidesFromCfb(edgePptArchive);
        expect(edgeSlides).toHaveLength(2);
        expect(edgeSlides[1]?.notes).toEqual(['DupNote']);

        // Case 2: UserEdit pointing to non-PersistDirectory + missing docPersistId in map + note with missing persistId & wrong type
        const slideAtom302 = new Uint8Array(24);
        new DataView(slideAtom302.buffer).setUint32(16, 302, true);
        const slideAtom303 = new Uint8Array(24);
        new DataView(slideAtom303.buffer).setUint32(16, 303, true);
        const s302 = pptRecord(0x0f, 0, 0x03ee, pptRecord(2, 0, 0x03ef, slideAtom302));
        const s303 = pptRecord(0x0f, 0, 0x03ee, pptRecord(2, 0, 0x03ef, slideAtom303));
        const doc2 = pptRecord(0x0f, 0, 0x03e8, concatBytes(
            pptRecord(0x0f, 0, 0x0ff0, concatBytes(slidePersist(20, 200), slidePersist(21, 201))),
            pptRecord(0x0f, 2, 0x0ff0, concatBytes(
                slidePersist(22, 302), textChars('Note302'),
                slidePersist(999, 303), textChars('Note303'),
            )),
        ));
        const oS302 = doc2.byteLength;
        const oS303 = oS302 + s302.byteLength;
        const oWrong2 = oS303 + s303.byteLength;
        const oPd2 = oWrong2 + wrongTypeRec.byteLength;
        const pd2Buf = new Uint8Array(4 + 3 * 4);
        const pd2V = new DataView(pd2Buf.buffer);
        pd2V.setUint32(0, (3 << 20) | 20, true);
        pd2V.setUint32(4, oS302, true);
        pd2V.setUint32(8, oS303, true);
        pd2V.setUint32(12, oWrong2, true); // 22 -> wrongTypeRec (not RT_NOTES)
        const pd2Rec = pptRecord(0, 0, 0x1772, pd2Buf);
        const oUe2 = oPd2 + pd2Rec.byteLength;
        const ue2Buf = new Uint8Array(28);
        const ue2V = new DataView(ue2Buf.buffer);
        ue2V.setUint32(8, oUe2 + 36, true); // chain to ue3 with bad persistDir
        ue2V.setUint32(12, oPd2, true);
        ue2V.setUint32(16, 777, true); // docPersistId not in persistMap!
        const ue2Rec = pptRecord(0, 0, 0x0ff5, ue2Buf);
        const ue3Buf = new Uint8Array(28);
        const ue3V = new DataView(ue3Buf.buffer);
        ue3V.setUint32(12, oWrong2, true); // not RT_PERSIST_DIRECTORY_ATOM!
        ue3V.setUint32(16, 777, true);
        const ue3Rec = pptRecord(0, 0, 0x0ff5, ue3Buf);
        const stream2 = concatBytes(doc2, s302, s303, wrongTypeRec, pd2Rec, ue2Rec, ue3Rec);
        const cu2 = new Uint8Array(20);
        new DataView(cu2.buffer).setUint32(8, oUe2, true);
        expect(extractLegacyPptSlidesFromCfb(parseOle2Cfb(buildSyntheticCfb([
            {name: 'PowerPoint Document', data: stream2},
            {name: 'Current User', data: pptRecord(0, 0, 0x0ff6, cu2)},
        ])))).toHaveLength(2);

        // Case 3: CurrentUser pointing to offset near EOF (<8 bytes remaining) -> triggers readRecordHeader limit guard
        const cuNearEof = new Uint8Array(20);
        new DataView(cuNearEof.buffer).setUint32(8, 12, true);
        expect(extractLegacyPptSlidesFromCfb(parseOle2Cfb(buildSyntheticCfb([
            {name: 'PowerPoint Document', data: new Uint8Array(16)},
            {name: 'Current User', data: pptRecord(0, 0, 0x0ff6, cuNearEof)},
        ])))).toEqual([]);
    });
});
