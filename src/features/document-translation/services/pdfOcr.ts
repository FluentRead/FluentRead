/**
 * @file src/features/document-translation/services/pdfOcr.ts
 * 文件职责：作为扫描版 PDF 文字识别与译文状态迁移的稳定服务入口，委托可插拔流式管线 pdfOcrPipeline 执行逐页识别，并在识别前后保持已有译文与人工确认精确迁移。
 * 主要内容：转发 PdfOcrLine、PdfPageRecognition、PdfPageRecognizer 与 RecognizePdfOptions 契约，提供 pdfPagesNeedingOcr（兼容扫描页与乱码回退页）、pdfPagesWithOcrRegions（混合页待补识区域）、remapPdfTranslationState 及向后兼容的 recognizePdfDocument。
 * 模块边界：不渲染页面、不加载识别引擎、不发起翻译；底层可插拔引擎注册与增量流式编排归 services/pdfOcrPipeline。
 */
import type {ParsedDocument, PdfDocumentPage} from '../core/document';
import {
    createLegacyPdfOcrEngine,
    streamRecognizePdfDocument,
    type PdfOcrLine,
    type PdfPageRecognition,
    type PdfPageRecognitionInput,
    type PdfPageRecognizer,
    type PdfRegionRecognition,
    type StreamRecognizePdfOptions,
} from './pdfOcrPipeline';

export type {
    PdfOcrLine,
    PdfPageRecognition,
    PdfPageRecognitionInput,
    PdfPageRecognizer,
    PdfRegionRecognition,
};

export type RecognizePdfOptions = Pick<
    StreamRecognizePdfOptions,
    'signal' | 'pageIndexes' | 'startPage' | 'priorityPage' | 'onProgress' | 'onCheckpoint' | 'onPageRecognized' | 'continueOnError'
>;

function isPageNeedingFullOcr(page: PdfDocumentPage): boolean {
    return Boolean(page.scanned || (page.classification === 'garbled-text' && !page.ocrRecognized));
}

/** 需要整页文字识别的页：扫描页或尚未识别的损坏 ToUnicode 乱码页；文字 PDF 里的扫描页和旋转扫描页同样在内，空白页不在内。 */
export function pdfPagesNeedingOcr(document: ParsedDocument | null | undefined): number[] {
    if (document?.binary?.kind !== 'pdf') return [];
    const indexes: number[] = [];
    const pages = document.binary.pages;
    for (let index = 0; index < pages.length; index += 1) {
        if (isPageNeedingFullOcr(pages[index])) indexes.push(index);
    }
    return indexes;
}

/** O(1) 短路判断 PDF 是否仍存在待整页 OCR 的扫描/乱码页，避免状态与队列渲染重复分配页码数组。 */
export function hasPdfPagesNeedingOcr(document: ParsedDocument | null | undefined): boolean {
    if (document?.binary?.kind !== 'pdf') return false;
    const pages = document.binary.pages;
    for (let index = 0; index < pages.length; index += 1) {
        if (isPageNeedingFullOcr(pages[index])) return true;
    }
    return false;
}

/** 含有待补识内嵌大图区域的未识别混合页下标列表，供按需区域 OCR 消费。 */
export function pdfPagesWithOcrRegions(document: ParsedDocument | null | undefined): number[] {
    if (document?.binary?.kind !== 'pdf') return [];
    const indexes: number[] = [];
    const pages = document.binary.pages;
    for (let index = 0; index < pages.length; index += 1) {
        const page = pages[index];
        if (!page.scanned && !page.ocrRecognized && page.classification === 'hybrid' && page.ocrRegions?.length) indexes.push(index);
    }
    return indexes;
}

/** OCR 只重建扫描页；已有文字页的块顺序与几何保持不变，重复原文也按所在页和块区分。 */
export function remapPdfTranslationState(
    previous: ParsedDocument,
    recognized: ParsedDocument,
    translations: readonly string[],
    confirmedTranslationIds: readonly number[],
): {translations: string[]; confirmedTranslationIds: number[]} {
    const result = {translations: [] as string[], confirmedTranslationIds: [] as number[]};
    if (previous.binary?.kind !== 'pdf' || recognized.binary?.kind !== 'pdf') return result;
    result.translations = Array<string>(recognized.segments.length).fill('');
    const nextPages = new Map(recognized.binary.pages.map(page => [page.pageNumber, page]));
    const confirmed = new Set(confirmedTranslationIds);
    for (const page of previous.binary.pages) {
        const nextPage = nextPages.get(page.pageNumber);
        if (!nextPage || (page.scanned && !nextPage.scanned)) continue;
        page.blocks.forEach((block, index) => {
            const nextBlock = nextPage.blocks[index];
            if (block.segmentIndex < 0 || !nextBlock || nextBlock.segmentIndex < 0) return;
            const source = previous.segments[block.segmentIndex];
            const target = recognized.segments[nextBlock.segmentIndex];
            if (!source || !target || source.source !== target.source
                || !(['x', 'y', 'width', 'height'] as const).every(key => block[key] === nextBlock[key])) return;
            const translation = translations[block.segmentIndex] ?? '';
            result.translations[nextBlock.segmentIndex] = translation;
            if (translation.trim() && confirmed.has(block.segmentIndex)) result.confirmedTranslationIds.push(nextBlock.segmentIndex);
        });
    }
    return result;
}

/**
 * 逐页识别扫描页并返回带有新片段的文档；原文档对象保持不变。没有需要识别的页时原样返回。
 */
export async function recognizePdfDocument(
    document: ParsedDocument,
    recognize: PdfPageRecognizer,
    options: RecognizePdfOptions = {},
): Promise<ParsedDocument> {
    return streamRecognizePdfDocument(document, createLegacyPdfOcrEngine(recognize), options);
}
