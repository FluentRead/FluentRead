/**
 * @file src/features/document-translation/services/binary.ts
 * 文件职责：作为 PDF、EPUB、DOCX/DOC、PPTX/PPT、XLSX/XLS 二进制文档与纯文本文件的统一导入导出门面，校验字节大小与编码并按格式及魔数嗅探分发到各独立子服务。
 * 主要内容：提供 parseBinaryDocument、parseDocumentFile 与 createDocumentDownload 公共入口，内部导入使用零拷贝字节视图与 O(N) utf8ByteLength 避免大文件重复拷贝，支持旧版 Office 原生解析与误命名 OOXML 反向嗅探，并将旧版 Office 译文导出为现代可编辑 `.docx`/`.pptx`/`.xlsx`。
 * 模块边界：仅负责格式分发、编码解码与公共契约导出，具体二进制解析与导出实现分别归属 binaryShared、pdfParse、pdfExport、epubBinary、docxBinary、officeBinary 与 legacyOfficeBinary。
 */
import {
    createDocumentDownloadName,
    getDocumentFormat,
    getDocumentMimeType,
    parseDocument,
    renderDocument,
    resolveDocumentTranslation,
    type DocumentFormat,
    type DocumentRenderMode,
    type ParsedDocument,
} from '@/src/features/document-translation/core/document';
import {sniffOfficeContainer} from '../core/officeSniff';
import {
    assertArchiveSafety,
    assertDocumentSize,
    awaitDocumentRead,
    isBinaryDocumentFormat,
    median,
    normalizeZipPath,
    parseXmlAttributes,
    resolveZipPath,
    takeUint8Array,
    toUint8Array,
    utf8ByteLength,
    xmlDecode,
    xmlEscape,
    yieldDocumentTask,
    type CreateDocumentDownloadOptions,
    type DocumentDownload,
    type DocumentFileLike,
    type ParseDocumentFileOptions,
    type PdfBlockColorSample,
    type PdfBlockColorSampler,
    type PdfExportProgress,
    type PdfOverflowNote,
    type PdfPageRasterizer,
    type PdfRasterPageInput,
    type PdfRasterPageResult,
    type PdfRasterTextItem,
    type PdfReadingRasterPage,
    type PdfReadingRasterizer,
    type PdfReadingRenderedPage,
    type PdfReadingRenderer,
    type PdfTextAtom,
    type PdfTextItem,
    type PdfTextLine,
    type PdfTextStyle,
} from './binaryShared';
import {
    parsePdf,
    pdfPageSegments,
    pdfPageTextGeometry,
    pdfTextAtoms,
    pdfTextBlocks,
    pdfTextLines,
} from './pdfParse';
import {renderPdf} from './pdfExport';
import type {
    PdfBackgroundRepairInput,
    PdfBackgroundRepairPatch,
    PdfBackgroundRepairer,
    PdfBlockRasterPatchInput,
    PdfBlockRasterPatchResult,
    PdfBlockRasterizer,
    PdfExportExtendedOptions,
    PdfExportQualityPreset,
    PdfPageRange,
    PdfReadingRegionCrop,
} from './pdf-export/pdfExportPresets';
import {chapterTitle, parseEpub, renderEpub} from './epubBinary';
import {
    docxParagraphRole,
    docxParagraphText,
    docxPartTitle,
    docxTextNodes,
    parseDocx,
    renderDocx,
    renderDocxPart,
} from './docxBinary';
import {parsePptx, parseXlsx, renderPptx, renderXlsx} from './officeBinary';
import {
    parseLegacyDoc,
    parseLegacyPpt,
    parseLegacyXls,
    renderLegacyDoc,
    renderLegacyPpt,
    renderLegacyXls,
} from './legacyOfficeBinary';

export {
    assertArchiveSafety,
    chapterTitle,
    docxParagraphRole,
    docxParagraphText,
    docxPartTitle,
    docxTextNodes,
    isBinaryDocumentFormat,
    median,
    normalizeZipPath,
    parseXmlAttributes,
    pdfPageSegments,
    pdfPageTextGeometry,
    pdfTextAtoms,
    pdfTextBlocks,
    pdfTextLines,
    renderDocxPart,
    resolveZipPath,
    xmlDecode,
    xmlEscape,
    type CreateDocumentDownloadOptions,
    type DocumentDownload,
    type DocumentFileLike,
    type ParseDocumentFileOptions,
    type PdfBlockColorSample,
    type PdfBlockColorSampler,
    type PdfExportProgress,
    type PdfOverflowNote,
    type PdfPageRasterizer,
    type PdfRasterPageInput,
    type PdfRasterPageResult,
    type PdfRasterTextItem,
    type PdfReadingRasterPage,
    type PdfReadingRasterizer,
    type PdfReadingRenderedPage,
    type PdfReadingRenderer,
    type PdfTextAtom,
    type PdfTextItem,
    type PdfTextLine,
    type PdfTextStyle,
    type PdfBackgroundRepairInput,
    type PdfBackgroundRepairPatch,
    type PdfBackgroundRepairer,
    type PdfBlockRasterPatchInput,
    type PdfBlockRasterPatchResult,
    type PdfBlockRasterizer,
    type PdfExportExtendedOptions,
    type PdfExportQualityPreset,
    type PdfPageRange,
    type PdfReadingRegionCrop,
};

async function parseBinaryBytes(
    fileName: string,
    format: DocumentFormat,
    bytes: Uint8Array,
    options: ParseDocumentFileOptions,
): Promise<ParsedDocument> {
    let parsed: ParsedDocument;
    if (format === 'pdf') {
        parsed = await parsePdf(fileName, bytes, options.signal, options.onPdfProgress, options.password);
    } else if (format === 'epub') {
        parsed = await parseEpub(fileName, bytes, options.signal);
    } else if (format === 'doc') {
        parsed = await parseLegacyDoc(fileName, bytes, options.signal);
    } else if (format === 'ppt') {
        parsed = await parseLegacyPpt(fileName, bytes, options.signal);
    } else if (format === 'xls') {
        parsed = await parseLegacyXls(fileName, bytes, options.signal);
    } else if (format === 'docx') {
        const sniffed = sniffOfficeContainer(bytes, 'docx');
        parsed = sniffed === 'ole2' || sniffed === 'rtf' || sniffed === 'wordml' || sniffed === 'mhtml' || sniffed === 'html'
            ? await parseLegacyDoc(fileName, bytes, options.signal)
            : await parseDocx(fileName, bytes, options.signal);
    } else if (format === 'pptx') {
        const sniffed = sniffOfficeContainer(bytes, 'pptx');
        parsed = sniffed === 'ole2'
            ? await parseLegacyPpt(fileName, bytes, options.signal)
            : await parsePptx(fileName, bytes, options.signal);
    } else {
        const sniffed = sniffOfficeContainer(bytes, 'xlsx');
        parsed = sniffed === 'ole2' || sniffed === 'spreadsheetml' || sniffed === 'mhtml' || sniffed === 'html'
            ? await parseLegacyXls(fileName, bytes, options.signal)
            : await parseXlsx(fileName, bytes, options.signal);
    }
    options.signal?.throwIfAborted();
    return parsed;
}

export async function parseBinaryDocument(
    fileName: string,
    input: ArrayBuffer | Uint8Array,
    options: ParseDocumentFileOptions = {},
): Promise<ParsedDocument> {
    options.signal?.throwIfAborted();
    const format = getDocumentFormat(fileName);
    if (!format || !isBinaryDocumentFormat(format)) {
        throw new Error('该文件不是 PDF、ePub、DOCX、PPTX 或 XLSX 二进制文档');
    }
    assertDocumentSize(input.byteLength, fileName);
    return parseBinaryBytes(fileName, format, toUint8Array(input), options);
}

export async function parseDocumentFile(file: DocumentFileLike, options: ParseDocumentFileOptions = {}): Promise<ParsedDocument> {
    options.signal?.throwIfAborted();
    const format = getDocumentFormat(file.name);
    if (!format) {
        throw new Error('暂不支持该文件格式，请选择 PDF、ePub、HTML、JSON、TXT、DOCX、Markdown 或字幕文件');
    }
    if (file.size !== undefined) assertDocumentSize(file.size, file.name);
    if (isBinaryDocumentFormat(format)) {
        const buffer = await awaitDocumentRead(file.arrayBuffer(), options.signal);
        options.signal?.throwIfAborted();
        assertDocumentSize(buffer.byteLength, file.name);
        return parseBinaryBytes(file.name, format, takeUint8Array(buffer), options);
    }
    // 原生 File.text() 固定按 UTF-8 解码，读不到旧字幕和笔记的 UTF-16 BOM。已有文本适配器继续提供解码后的字符串。
    const input = file instanceof Blob
        ? await awaitDocumentRead(file.arrayBuffer(), options.signal)
        : await awaitDocumentRead(file.text(), options.signal);
    options.signal?.throwIfAborted();
    let source: string;
    if (typeof input === 'string') {
        source = input;
        assertDocumentSize(source.length, file.name);
        assertDocumentSize(utf8ByteLength(source), file.name);
    } else {
        assertDocumentSize(input.byteLength, file.name);
        const sourceBytes = takeUint8Array(input);
        options.onSourceBytes?.(sourceBytes);
        const [first, second] = sourceBytes;
        const encoding = first === 0xff && second === 0xfe ? 'utf-16le'
            : first === 0xfe && second === 0xff ? 'utf-16be' : 'utf-8';
        try {
            source = new TextDecoder(encoding, {fatal: true, ignoreBOM: format === 'csv' || format === 'tsv'}).decode(sourceBytes);
        } catch (error) {
            throw new Error('文件编码无效，请另存为 UTF-8 后重试', {cause: error});
        }
    }
    // 文档翻译页面按整句翻译 Markdown：一句话不会被行内链接和代码拆散。
    return parseDocument(file.name, source, {markdownSentences: true});
}

function normalizeExportFileName(fileName: string, exportFormat: DocumentFormat, mode: DocumentRenderMode): string {
    const baseName = exportFormat === 'docx' && /\.doc$/iu.test(fileName)
        ? `${fileName.slice(0, -4)}.docx`
        : exportFormat === 'pptx' && /\.ppt$/iu.test(fileName)
            ? `${fileName.slice(0, -4)}.pptx`
            : exportFormat === 'xlsx' && /\.xls$/iu.test(fileName)
                ? `${fileName.slice(0, -4)}.xlsx`
                : fileName;
    return createDocumentDownloadName(baseName, mode);
}

export async function createDocumentDownload(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: PdfExportExtendedOptions = {},
): Promise<DocumentDownload> {
    // 首次编码之前给下载进度、取消按钮和浏览器事件一个可执行的时间片。
    await yieldDocumentTask();
    options.signal?.throwIfAborted();
    // UI 的完成度按非空译文计算；各格式导出必须采用相同规则。
    const resolved = isBinaryDocumentFormat(document.format)
        ? document.segments.map(segment => resolveDocumentTranslation(segment.source, translations[segment.id]))
        : translations;
    let data: string | Uint8Array;
    let exportFormat: DocumentFormat = document.format;
    if (document.format === 'pdf') {
        if (document.binary?.kind !== 'pdf') throw new Error('PDF 文档状态无效，请重新打开文件');
        if (!options.pdfVectorLayout && !options.pdfPageRasterizer && !options.pdfReadingRasterizer && !options.pdfReadingRenderer) {
            throw new Error('当前环境未提供 PDF 页面渲染器，请在浏览器扩展中下载');
        }
        data = await renderPdf(document, resolved, mode, options);
    } else if (document.format === 'epub') {
        data = await renderEpub(document, resolved, mode, options);
    } else if (document.format === 'docx') {
        data = await renderDocx(document, resolved, mode, options);
    } else if (document.format === 'doc') {
        exportFormat = 'docx';
        data = await renderLegacyDoc(document, resolved, mode, options);
    } else if (document.format === 'pptx') {
        data = await renderPptx(document, resolved, mode, options);
    } else if (document.format === 'ppt') {
        exportFormat = 'pptx';
        data = await renderLegacyPpt(document, resolved, mode, options);
    } else if (document.format === 'xlsx') {
        data = await renderXlsx(document, resolved, mode, options);
    } else if (document.format === 'xls') {
        exportFormat = 'xlsx';
        data = await renderLegacyXls(document, resolved, mode, options);
    } else {
        data = renderDocument(document, resolved, mode);
    }
    options.signal?.throwIfAborted();
    return {
        data,
        fileName: normalizeExportFileName(document.fileName, exportFormat, mode),
        mimeType: getDocumentMimeType(exportFormat),
    };
}
