/**
 * @file src/features/document-translation/public.ts
 * 文件职责：汇总文档翻译 feature 的稳定公共 API，供文档页面一次性取得格式模型、预览、二进制读写、分段翻译和展示辅助能力。
 * 主要内容：再导出 document 与 preview 纯函数、文件解析入口、translation 网关、PDF 页面预览及资源释放、可取消归档编码、文档历史与按原文恢复译文的迁移函数，presentation 中的格式标签和阅读器辅助函数，formatReaders/epubPreviewAssets/docxPreviewAssets 多格式阅读与资源解析助手，富文本预览的原位同步、共用文档缩放手势，以及扫描版 PDF 的逐页识别；通过独立导入、识别与导出控制器统一异步操作所有权和资源清理。
 * 模块边界：本文件不执行解析或翻译，也不暴露内部实现私有函数；调用方应通过这些公共契约注入翻译和 PDF rasterizer，避免绕过 services 层直接耦合 JSZip、pdf-lib 或 pdfjs。
 */
import {defineAsyncComponent} from 'vue';

export * from './core/document';
export * from './core/pdfSource';
export {
    documentGlossaryDestinations, extractDocumentGlossaryCandidates, filterDocumentGlossaryCandidates, planDocumentGlossaryUpdate,
    type DocumentGlossaryChoice,
} from './core/glossaryCandidates';
export {documentSourceLocators, createDocumentMaterialReference, resolveDocumentMaterialReference, normalizeDocumentMaterialReference, DOCUMENT_MATERIAL_REFERENCE_LIMITS} from './core/materialLocator';
export type {DocumentSourceLocator, DocumentMaterialReference} from './core/materialLocator';
export type {PdfReadingPresentation} from './core/pdfReadingPlan';
export type {PdfAnnotation} from './core/pdfAnnotations';
export {normalizePdfAnnotations} from './core/pdfAnnotations';
export {fetchOnlinePdf} from './services/pdfSource';
// 解析与导出公共 API 可独立使用；异步组件工厂无外部副作用，允许未使用阅读器的后台移除其完整依赖图。
export const PdfReader = /* @__PURE__ */ defineAsyncComponent(() => import('./ui/PdfReader.vue').then(module => module.default));
export * from './core/preview';
export {
    parseDocumentFile,
} from './services/binary';
export type {PdfExportProgress} from './services/binary';
export * from './services/translation';
export {generateDocumentArchive} from './services/archive';
export * from './services/history';
export {createDocumentHistoryCommitter} from './services/historyCommitter';
export * from './services/pdfOcr';
export * from './services/pdfSourceEdits';
export {createPdfSourcePreview} from './ui/pdfSourcePreview';
export {
    createPdfPagePreview,
    releasePdfDocument,
} from './ui/pdfPreview';
export * from './ui/presentation';
export * from './ui/formatReaders';
export type {EpubTocItem, ResolvedEpubChapterAssets} from './ui/epubPreviewAssets';
export type {DocxPartMetadata} from './ui/docxPreviewAssets';
export async function resolveEpubChapterAssets(
    bytes: Uint8Array,
    chapterPath: string,
    chapterHtml: string,
): Promise<import('./ui/epubPreviewAssets').ResolvedEpubChapterAssets> {
    const module = await import('./ui/epubPreviewAssets');
    return module.resolveEpubChapterAssets(bytes, chapterPath, chapterHtml);
}
export async function loadEpubNestedToc(
    bytes: Uint8Array,
    chapters: readonly import('./core/document').EpubDocumentChapter[],
): Promise<import('./ui/epubPreviewAssets').EpubTocItem[]> {
    const module = await import('./ui/epubPreviewAssets');
    return module.loadEpubNestedToc(bytes, chapters);
}
export async function loadDocxPartMetadata(
    bytes: Uint8Array,
    partPath: string,
): Promise<import('./ui/docxPreviewAssets').DocxPartMetadata> {
    const module = await import('./ui/docxPreviewAssets');
    return module.loadDocxPartMetadata(bytes, partPath);
}
export * from './ui/richPreviewSync';
export {trackWebArticleReading} from './ui/webArticleReading';
export {
    createReaderArticleFile,
    isReaderArticleId,
    normalizeReaderArticlePayload,
    normalizeWebArticleUrl,
    READER_ARTICLE_MAX_HTML_CHARACTERS,
    READER_ARTICLE_PARAMETER,
    WEB_ARTICLE_PARAMETER,
    type ReaderArticlePayload,
} from './core/webArticle';
export {installDocumentZoomGestures} from './ui/documentZoom';
export type {DocumentZoomOptions, DocumentZoomPoint} from './ui/documentZoom';
export {
    applyDocumentTranslations,
    countCompletedTranslations,
    createDocumentTaskState,
    useDocumentTasks,
} from './ui/useDocumentTasks';
export type {DocumentQueueItem, DocumentTranslationUpdate} from './ui/useDocumentTasks';

export {createDocumentImportWorkflow} from './services/importWorkflow';
export {createDocumentRecognitionWorkflow} from './services/recognitionWorkflow';
export {createDocumentExportWorkflow} from './services/exportWorkflow';
export {
    collectPdfFigureImageTargets,
    groupDiagramOcrLines,
    isTranslatableDiagramImageText,
    pdfFigureImageKey,
    prioritizePdfFigureTargets,
    type PdfFigureGroupedBox,
    type PdfFigureImageTarget,
    type PdfFigureOcrBox,
    type PdfTranslatedFigureImage,
    type PdfTranslatedFigureLine,
} from './core/pdfFigureImages';
export {
    applyFigureLineCorrection,
    buildFigureGlossaryEntryDraft,
    buildFigurePersonalCorrectionInput,
    buildPdfFigureCacheKey,
    createPdfFigureIndexedDbCache,
    createPdfFigureMemoryCache,
    hashPdfFigureContent,
    PDF_FIGURE_CACHE_DB_NAME,
    PDF_FIGURE_CACHE_DEFAULT_MAX_BYTES,
    PDF_FIGURE_CACHE_DEFAULT_MAX_ENTRIES,
    PDF_FIGURE_CACHE_STORE_NAME,
    PDF_FIGURE_CACHE_VERSION,
    type PdfFigureCacheKeyInput,
    type PdfFigureCacheStore,
    type PdfFigureCacheValue,
    type PdfFigureGlossaryCandidate,
    type PdfFigureIndexedDbCacheOptions,
    type PdfFigureMemoryCacheOptions,
    type PdfFigurePromotionInput,
} from './core/pdfFigureCache';
export {
    createPdfFigureImageWorkflow,
    rerenderCorrectedPdfFigure,
    type PdfFigureImageWorkflowPorts,
    type PdfFigureProgress,
    type PdfFigureRerenderInput,
    type RerenderCorrectedPdfFigureInput,
} from './services/pdfFigureImageTranslate';
export {buildPdfPaperDocumentInput, extractPdfPageInternalLinks, normalizePdfAnnotationRect} from './services/pdfLinkAnnotations';
export {createPaperSymbolHighlightController, PAPER_SYMBOL_HIGHLIGHT_NAME} from './ui/paperSymbolHighlight';
export {computePaperPopoverPosition} from './ui/paperPopoverPosition';
export {createPdfPaperWorkbench} from './ui/pdfPaperWorkbench';
export {extractArxivHtmlPaperIndex, extractLatexFromMathElement, mountArxivHtmlPaperOverlay} from './content/arxivHtmlPaperOverlay';
export {
    READ_ALONG_RATES,
    buildReadAlongQueue,
    normalizeReadAlongRate,
    resolveReadAlongLanguage,
    splitTextIntoReadAlongSentences,
    stepReadAlongIndex,
    type BuildReadAlongQueueOptions,
    type ReadAlongBackendLabel,
    type ReadAlongPhase,
    type ReadAlongStateSnapshot,
    type ReadAlongTrack,
    type ReadAlongUtterance,
} from './core/readAlong';
export {
    READ_ALONG_HIGHLIGHT_CSS,
    READ_ALONG_SENTENCE_HIGHLIGHT_NAME,
    READ_ALONG_WORD_HIGHLIGHT_NAME,
    createReadAlongHighlighter,
    type ReadAlongHighlightTarget,
    type ReadAlongHighlighter,
    type ReadAlongHighlighterOptions,
} from './ui/readAlongHighlight';
export {
    createReadAlongController,
    type ReadAlongController,
    type ReadAlongControllerPorts,
    type ReadAlongFallbackCallbacks,
    type ReadAlongPortLike,
} from './services/readAlongController';
export const ReadAlongBar = /* @__PURE__ */ defineAsyncComponent(() => import('./ui/ReadAlongBar.vue').then(module => module.default));
