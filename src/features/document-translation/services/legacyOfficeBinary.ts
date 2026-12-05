/**
 * @file src/features/document-translation/services/legacyOfficeBinary.ts
 * 文件职责：编排旧版 Office（`.doc`、`.ppt`、`.xls`）的魔数格式嗅探、安全解析与可编辑 OOXML（`.docx`/`.pptx`/`.xlsx`）导出打包。
 * 主要内容：提供 parseLegacyDoc、parseLegacyPpt、parseLegacyXls 自动区分 OLE2 二进制、误命名 OOXML 压缩包、RTF、WordML、SpreadsheetML、HTML/MHTML 与 CSV/TSV；提供 renderLegacyDoc、renderLegacyPpt、renderLegacyXls 复用现有 XML 译文回填并生成规范 `.docx`/`.pptx`/`.xlsx` 压缩包。
 * 模块边界：仅负责旧版 Office 服务层解析/导出编排与取消/时间片让出，底层容器与结构算法归 core/ole2Cfb、core/officeSniff、core/legacy* 与 core/ooxmlSynthesize。
 */
import {
    getDocumentFormatLabel,
    getDocumentMimeType,
    type DocumentRenderMode,
    type ParsedDocument,
} from '@/src/features/document-translation/core/document';
import {
    buildLegacyDocParts,
    extractLegacyDocSectionsFromCfb,
    extractLegacyDocSectionsFromHtml,
    extractLegacyDocSectionsFromRtf,
    extractLegacyDocSectionsFromWordMl,
} from '../core/legacyDoc';
import {
    buildLegacyPptParts,
    extractLegacyPptSlidesFromCfb,
} from '../core/legacyPpt';
import {
    buildLegacyXlsSheets,
    extractLegacyXlsSheetsFromCfb,
    extractLegacyXlsSheetsFromDelimited,
    extractLegacyXlsSheetsFromHtml,
    extractLegacyXlsSheetsFromSpreadsheetMl,
} from '../core/legacyXls';
import {
    decodeOfficeTextBytes,
    extractHtmlFromMhtml,
    sniffOfficeContainer,
} from '../core/officeSniff';
import {LegacyOfficeError, parseOle2Cfb} from '../core/ole2Cfb';
import {
    buildMinimalDocxPackage,
    buildMinimalPptxPackage,
    buildMinimalXlsxPackage,
} from '../core/ooxmlSynthesize';
import {generateDocumentArchive} from './archive';
import {
    CFB_MAX_STREAM_BYTES,
    CFB_MAX_TOTAL_BYTES,
    createTimeSlicer,
    type CreateDocumentDownloadOptions,
} from './binaryShared';
import {parseDocx, renderDocxPart} from './docxBinary';
import {parsePptx, parseXlsx} from './officeBinary';

const CFB_LIMITS = {
    maxStreamBytes: CFB_MAX_STREAM_BYTES,
    maxTotalBytes: CFB_MAX_TOTAL_BYTES,
} as const;

export async function parseLegacyDoc(
    fileName: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
): Promise<ParsedDocument> {
    signal?.throwIfAborted();
    const container = sniffOfficeContainer(bytes, 'doc');
    if (container === 'zip') {
        return parseDocx(fileName, bytes, signal);
    }

    const slice = createTimeSlicer();
    let sections;
    if (container === 'ole2') {
        const archive = parseOle2Cfb(bytes, CFB_LIMITS);
        await slice();
        signal?.throwIfAborted();
        sections = extractLegacyDocSectionsFromCfb(archive);
    } else if (container === 'rtf') {
        sections = extractLegacyDocSectionsFromRtf(bytes);
    } else if (container === 'wordml') {
        sections = extractLegacyDocSectionsFromWordMl(decodeOfficeTextBytes(bytes));
    } else if (container === 'mhtml') {
        const html = extractHtmlFromMhtml(bytes);
        if (!html) throw new LegacyOfficeError('corrupted', 'MHTML 文档中缺少可解析的 HTML 正文');
        sections = extractLegacyDocSectionsFromHtml(html);
    } else if (container === 'html') {
        sections = extractLegacyDocSectionsFromHtml(decodeOfficeTextBytes(bytes));
    } else {
        throw new LegacyOfficeError('corrupted', 'DOC 文件格式无效或已损坏，无法识别内容结构');
    }

    await slice();
    signal?.throwIfAborted();
    const {segments, parts} = buildLegacyDocParts(sections);
    if (segments.length === 0) {
        throw new LegacyOfficeError('empty', 'DOC 中没有找到可翻译的段落文字');
    }

    return {
        fileName,
        format: 'doc',
        label: getDocumentFormatLabel('doc'),
        parts: [],
        segments,
        binary: {kind: 'doc', bytes, parts, sourceContainer: container},
    };
}

export async function parseLegacyXls(
    fileName: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
): Promise<ParsedDocument> {
    signal?.throwIfAborted();
    const container = sniffOfficeContainer(bytes, 'xls');
    if (container === 'zip') {
        return parseXlsx(fileName, bytes, signal);
    }

    const slice = createTimeSlicer();
    let drafts;
    if (container === 'ole2') {
        const archive = parseOle2Cfb(bytes, CFB_LIMITS);
        await slice();
        signal?.throwIfAborted();
        drafts = extractLegacyXlsSheetsFromCfb(archive);
    } else if (container === 'spreadsheetml') {
        drafts = extractLegacyXlsSheetsFromSpreadsheetMl(decodeOfficeTextBytes(bytes));
    } else if (container === 'mhtml') {
        const html = extractHtmlFromMhtml(bytes);
        if (!html) throw new LegacyOfficeError('corrupted', 'MHTML 表格文档中缺少可解析的 HTML 内容');
        drafts = extractLegacyXlsSheetsFromHtml(html);
    } else if (container === 'html') {
        drafts = extractLegacyXlsSheetsFromHtml(decodeOfficeTextBytes(bytes));
    } else if (container === 'delimited') {
        drafts = extractLegacyXlsSheetsFromDelimited(decodeOfficeTextBytes(bytes));
    } else {
        throw new LegacyOfficeError('corrupted', 'XLS 文件格式无效或已损坏，无法识别工作表结构');
    }

    await slice();
    signal?.throwIfAborted();
    const {segments, sheets} = buildLegacyXlsSheets(drafts);
    if (segments.length === 0) {
        throw new LegacyOfficeError('empty', 'XLS 中没有找到可翻译的单元格文字');
    }

    return {
        fileName,
        format: 'xls',
        label: getDocumentFormatLabel('xls'),
        parts: [],
        segments,
        binary: {kind: 'xls', bytes, sheets, sourceContainer: container},
    };
}

export async function parseLegacyPpt(
    fileName: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
): Promise<ParsedDocument> {
    signal?.throwIfAborted();
    const container = sniffOfficeContainer(bytes, 'ppt');
    if (container === 'zip') {
        return parsePptx(fileName, bytes, signal);
    }
    if (container !== 'ole2') {
        throw new LegacyOfficeError('corrupted', 'PPT 文件格式无效或已损坏，无法识别幻灯片结构');
    }

    const slice = createTimeSlicer();
    const archive = parseOle2Cfb(bytes, CFB_LIMITS);
    await slice();
    signal?.throwIfAborted();
    const slides = extractLegacyPptSlidesFromCfb(archive);
    const {segments, parts} = buildLegacyPptParts(slides);
    if (segments.length === 0) {
        throw new LegacyOfficeError('empty', 'PPT 中没有找到可翻译的幻灯片文字');
    }

    return {
        fileName,
        format: 'ppt',
        label: getDocumentFormatLabel('ppt'),
        parts: [],
        segments,
        binary: {kind: 'ppt', bytes, parts, sourceContainer: container},
    };
}

async function packSyntheticZip(
    entries: Record<string, string>,
    mimeType: string,
    options: CreateDocumentDownloadOptions,
): Promise<Uint8Array> {
    const {default: JSZip} = await import('jszip');
    const zip = new JSZip();
    for (const [path, xml] of Object.entries(entries)) {
        zip.file(path, xml, {createFolders: false});
    }
    return generateDocumentArchive(zip, {
        mimeType,
        compression: 'DEFLATE',
        compressionOptions: {level: 3},
    }, {signal: options.signal, onProgress: options.onArchiveProgress});
}

export async function renderLegacyDoc(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: CreateDocumentDownloadOptions,
): Promise<Uint8Array> {
    if (document.binary?.kind !== 'doc') throw new Error('DOC 文档状态无效，请重新打开文件');
    const slice = createTimeSlicer();
    const renderedParts: Array<{path: string; xml: string}> = [];
    for (const part of document.binary.parts) {
        await slice();
        options.signal?.throwIfAborted();
        const xml = await renderDocxPart(document, part, translations, mode);
        renderedParts.push({path: part.path, xml});
    }
    return packSyntheticZip(buildMinimalDocxPackage(renderedParts), getDocumentMimeType('docx'), options);
}

export async function renderLegacyXls(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: CreateDocumentDownloadOptions,
): Promise<Uint8Array> {
    if (document.binary?.kind !== 'xls') throw new Error('XLS 文档状态无效，请重新打开文件');
    const {renderXlsxWorksheetXml} = await import('../core/xlsxXml');
    const slice = createTimeSlicer();
    const renderedSheets: Array<{name: string; path: string; xml: string}> = [];
    for (const sheet of document.binary.sheets) {
        await slice();
        options.signal?.throwIfAborted();
        const xml = renderXlsxWorksheetXml(
            sheet.source,
            sheet.cellSegments,
            document.segments,
            translations,
            [],
            mode,
            Number,
        );
        renderedSheets.push({name: sheet.name, path: sheet.path, xml});
    }
    return packSyntheticZip(buildMinimalXlsxPackage(renderedSheets), getDocumentMimeType('xlsx'), options);
}

export async function renderLegacyPpt(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: CreateDocumentDownloadOptions,
): Promise<Uint8Array> {
    if (document.binary?.kind !== 'ppt') throw new Error('PPT 文档状态无效，请重新打开文件');
    const {renderPptxPartXml} = await import('../core/pptxXml');
    const slice = createTimeSlicer();
    const renderedParts: Array<{path: string; kind: 'slide' | 'notes'; slideNumber: number; xml: string}> = [];
    for (const part of document.binary.parts) {
        await slice();
        options.signal?.throwIfAborted();
        const xml = renderPptxPartXml(part.source, part.paragraphSegments, document.segments, translations, mode);
        renderedParts.push({path: part.path, kind: part.kind, slideNumber: part.slideNumber, xml});
    }
    return packSyntheticZip(buildMinimalPptxPackage(renderedParts), getDocumentMimeType('pptx'), options);
}
