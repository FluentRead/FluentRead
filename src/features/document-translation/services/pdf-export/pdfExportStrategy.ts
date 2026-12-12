/**
 * @file src/features/document-translation/services/pdf-export/pdfExportStrategy.ts
 * 文件职责：定义可扩展的 PDF 单页导出策略接口与静态策略注册表，将未变更页复用、矢量阅读重排、扫描页背景修复叠加、数字矢量原版排版与光栅回退解耦为独立可测策略。
 * 主要内容：提供 PdfPageExportContext、PdfPageExportStrategy 与 createPdfPageStrategyRegistry，内置 UnchangedPageStrategy、VectorReflowStrategy、ScannedOverlayStrategy、VectorLayoutStrategy 与 RasterFallbackStrategy 五种有序策略；仅在策略真正绘制原页时延迟嵌入原页 Form XObject，杜绝孤儿对象。
 * 模块边界：仅负责单页导出策略路由与编排，不直接执行 PDF.js 渲染、Canvas 光栅化或字体网络下载；具体能力由上下文注入。
 */
import {
    TextRenderingMode,
    popGraphicsState,
    pushGraphicsState,
    rgb,
    setLineWidth,
    setStrokingRgbColor,
    setTextRenderingMode,
    type PDFDocument,
    type PDFImage,
    type PDFPage,
} from 'pdf-lib';
import type {
    DocumentRenderMode,
    ParsedDocument,
    PdfDocumentPage,
} from '@/src/features/document-translation/core/document';
import {buildPdfReadingPlan, type PdfReadingPlan} from '../../core/pdfReadingPlan';
import type {PdfTranslatedFigureImage} from '../../core/pdfFigureImages';
import type {PdfReadingOutputPage} from '../../core/pdfTextLayout';
import type {PdfReadingEmbeddedFont} from '../pdfReadingFont';
import type {
    PdfRasterPageInput,
    PdfRasterTextItem,
    PdfReadingRenderedPage,
} from '../binaryShared';
import {awaitDocumentRead} from '../binaryShared';
import {
    createPdfSourceEmbedder,
    drawFormXObject,
    type EmbeddedSourceForm,
} from '../pdfVectorEmbed';

export {createPdfSourceEmbedder};
import {tryRenderVectorLayoutPage, tryRenderVectorReadingPages} from '../pdfVectorLayout';
import type {PdfExportExtendedOptions, PdfReadingRegionCrop} from './pdfExportPresets';

export type PdfSourceEmbedder = ReturnType<typeof createPdfSourceEmbedder>;

export type PdfReadingRenderedPageWithCrops = PdfReadingRenderedPage & {
    regionCrops?: readonly PdfReadingRegionCrop[];
};

export interface PdfPageExportContext {
    document: ParsedDocument;
    sourceBytes: Uint8Array;
    outputPdf: PDFDocument;
    pageData: PdfDocumentPage;
    translations: readonly string[];
    visibleTranslations: readonly string[];
    mode: DocumentRenderMode;
    readingExport: boolean;
    pageChanged: boolean;
    offsetX: number;
    gap: number;
    options: PdfExportExtendedOptions;
    pageFigures: readonly PdfTranslatedFigureImage[];
    figureSearchTextItems: readonly PdfRasterTextItem[];
    sourceEmbedder?: PdfSourceEmbedder;
    getOriginalSource: () => EmbeddedSourceForm | undefined;
    canSupportReadingText: (text: string) => Promise<boolean>;
    prepareReadingFont: () => Promise<PdfReadingEmbeddedFont>;
    embedImage: (data: Uint8Array, format?: 'png' | 'jpeg') => Promise<PDFImage>;
    labelLayoutPage: (label: string) => void;
    recordLayoutOutline: (pageData: PdfDocumentPage, page: PDFPage, offsetX?: number) => void;
    recordReadingOutline: (pageData: PdfDocumentPage, page: PDFPage, items: readonly {segmentIndex: number; x: number; y: number}[]) => void;
    appendRasterReadingPages: (
        pageData: PdfDocumentPage,
        plan: PdfReadingPlan,
        requireText?: boolean,
    ) => Promise<void>;
    drawSelectableLayout: (target: PDFPage, pageData: PdfDocumentPage, painted: PdfRasterTextItem[], offsetX: number) => Promise<void>;
    readingRegionText: (pageData: PdfDocumentPage, items: PdfReadingOutputPage['items']) => PdfRasterTextItem[];
    yieldToBrowser: () => Promise<void>;
}

export interface PdfPageExportStrategy {
    readonly id: string;
    supports(context: PdfPageExportContext): boolean;
    render(context: PdfPageExportContext): Promise<boolean>;
}

function buildRasterInput(context: PdfPageExportContext): PdfRasterPageInput & {pdfQualityPreset?: PdfExportExtendedOptions['pdfQualityPreset']} {
    const lossless = context.options.pdfQualityPreset === 'high-fidelity' && context.pageFigures.length > 0;
    return {
        ...context.pageData,
        sourceBytes: context.sourceBytes,
        translations: context.visibleTranslations,
        ...(context.options.pdfFigureImages ? {pdfFigureImages: context.options.pdfFigureImages} : {}),
        signal: context.options.signal,
        imageFormat: lossless ? 'png' : 'jpeg',
        ...(context.options.pdfQualityPreset ? {pdfQualityPreset: context.options.pdfQualityPreset} : {}),
    };
}

function isScannedOverlayPage(pageData: PdfDocumentPage): boolean {
    return Boolean(pageData.scanned || (pageData as PdfDocumentPage & {classification?: string}).classification === 'scanned');
}

export const unchangedPageStrategy: PdfPageExportStrategy = {
    id: 'unchanged-page',
    supports: (context) => !context.pageChanged,
    async render(context) {
        const {outputPdf, pageData, offsetX, gap, readingExport} = context;
        const source = context.getOriginalSource();
        const page = outputPdf.addPage([offsetX ? pageData.width * 2 + gap : pageData.width, pageData.height]);
        context.recordLayoutOutline(pageData, page, offsetX);
        if (!readingExport) context.labelLayoutPage(String(pageData.pageNumber));
        if (source) drawFormXObject(page, source.ref, source.box, pageData);
        if (source && offsetX) drawFormXObject(page, source.ref, source.box, pageData, offsetX);
        return true;
    },
};

export const vectorReflowStrategy: PdfPageExportStrategy = {
    id: 'vector-reflow',
    supports: (context) => context.readingExport,
    async render(context) {
        const {outputPdf, pageData, mode, document, translations, options, sourceEmbedder} = context;
        // 双语下载保留原页内容流，后接固定字号的完整译文续页。
        if (mode === 'bilingual') {
            const source = context.getOriginalSource();
            const page = outputPdf.addPage([pageData.width, pageData.height]);
            if (source) drawFormXObject(page, source.ref, source.box, pageData);
        }
        const plan = buildPdfReadingPlan(document, pageData, translations);
        const canVectorReading = Boolean(options.pdfVectorLayout && sourceEmbedder);
        if (options.pdfReadingRenderer || canVectorReading) {
            const textEntries = plan.entries.filter(entry => entry.kind === 'text');
            let hasUnsupportedText = false;
            try {
                for (const entry of textEntries) {
                    options.signal?.throwIfAborted();
                    if (!(await context.canSupportReadingText(entry.text))) {
                        hasUnsupportedText = true;
                        break;
                    }
                }
            } catch (error) {
                options.signal?.throwIfAborted();
                if (!options.pdfReadingRasterizer) throw error;
                await context.appendRasterReadingPages(pageData, plan, true);
                return true;
            }
            if (canVectorReading && await tryRenderVectorReadingPages({
                outputPdf,
                pageData,
                plan,
                sourceEmbedder: sourceEmbedder!,
                canSupportText: context.canSupportReadingText,
                prepareFont: context.prepareReadingFont,
                embedImage: context.embedImage,
                figureImages: context.pageFigures,
                blockRasterizer: options.pdfBlockRasterizer,
                qualityPreset: options.pdfQualityPreset,
                drawSelectableLayout: context.drawSelectableLayout,
                onReadingPage: (page, textItems) => context.recordReadingOutline(pageData, page, textItems),
                signal: options.signal,
                yieldIfNeeded: context.yieldToBrowser,
            })) {
                return true;
            }
            if (hasUnsupportedText || !options.pdfReadingRenderer) {
                if (options.pdfReadingRasterizer) {
                    await context.appendRasterReadingPages(pageData, plan, true);
                    return true;
                }
                if (hasUnsupportedText) {
                    // 既无可用微图又无光栅重排端口时，沿用严格缺字报错契约。
                    const embedded = await context.prepareReadingFont();
                    for (const entry of textEntries) await embedded.prepareText(entry.text);
                }
                throw new Error('当前页面无法直接以矢量方式导出阅读重排，且未提供重排回退渲染器');
            }
            const embedded = await context.prepareReadingFont();
            for (const entry of textEntries) await embedded.prepareText(entry.text);
            const rasterInput = buildRasterInput(context);
            for await (const rawRendered of options.pdfReadingRenderer({
                ...rasterInput,
                plan,
                measureText: (text, font) => embedded.measureText(text.replace(/\t/gu, ' '), font.size),
            })) {
                const rendered = rawRendered as PdfReadingRenderedPageWithCrops;
                options.signal?.throwIfAborted();
                const page = outputPdf.addPage([rendered.width, rendered.height]);
                context.recordReadingOutline(pageData, page, rendered.items.filter(item => item.kind === 'text'));
                if (rendered.regionCrops?.length) {
                    for (const crop of rendered.regionCrops) {
                        const image = await context.embedImage(crop.bytes, crop.format);
                        page.drawImage(image, {
                            x: crop.x,
                            y: rendered.height - crop.y - crop.height,
                            width: crop.width,
                            height: crop.height,
                        });
                    }
                } else if (rendered.regionImage) {
                    const image = await context.embedImage(rendered.regionImage, 'png');
                    page.drawImage(image, {x: 0, y: 0, width: rendered.width, height: rendered.height});
                }
                for (const item of rendered.items) if (item.kind === 'text' && item.text) {
                    options.signal?.throwIfAborted();
                    const bold = item.font.weight >= 600;
                    if (bold) {
                        page.pushOperators(
                            pushGraphicsState(),
                            setTextRenderingMode(TextRenderingMode.FillAndOutline),
                            setLineWidth(Math.max(0.18, item.font.size * 0.025)),
                            setStrokingRgbColor(0.094, 0.129, 0.184),
                        );
                    }
                    embedded.drawText(page, item.text.replace(/\t/gu, ' '), {
                        size: item.font.size,
                        x: item.x,
                        y: rendered.height - item.y - embedded.ascentAtSize(item.font.size),
                        color: rgb(0.094, 0.129, 0.184),
                    });
                    if (bold) page.pushOperators(popGraphicsState());
                }
                const regionText = context.readingRegionText(pageData, rendered.items);
                if (regionText.length) {
                    await context.drawSelectableLayout(page, {...pageData, rotation: 0, width: rendered.width, height: rendered.height, blocks: []}, regionText, 0);
                }
                await context.yieldToBrowser();
                options.signal?.throwIfAborted();
            }
            return true;
        }
        await context.appendRasterReadingPages(pageData, plan);
        return true;
    },
};

async function runVectorLayout(context: PdfPageExportContext, useBackgroundRepairer: boolean): Promise<boolean> {
    const {outputPdf, pageData, sourceBytes, visibleTranslations, mode, offsetX, gap, sourceEmbedder, options} = context;
    const vector = await tryRenderVectorLayoutPage({
        outputPdf,
        pageData,
        sourceBytes,
        visibleTranslations,
        mode,
        offsetX,
        gap,
        sourceEmbedder: sourceEmbedder!,
        getOriginalSource: context.getOriginalSource,
        canSupportText: context.canSupportReadingText,
        prepareFont: context.prepareReadingFont,
        embedImage: context.embedImage,
        colorSampler: options.pdfBlockColorSampler,
        figureImages: context.pageFigures,
        blockRasterizer: options.pdfBlockRasterizer,
        backgroundRepairer: useBackgroundRepairer ? options.pdfBackgroundRepairer : undefined,
        qualityPreset: options.pdfQualityPreset,
        signal: options.signal,
        yieldIfNeeded: context.yieldToBrowser,
    });
    if (vector.ok && vector.page) {
        context.recordLayoutOutline(pageData, vector.page, offsetX);
        context.labelLayoutPage(String(pageData.pageNumber));
        const layoutSearchItems = [
            ...(vector.patchTextItems ?? []),
            ...context.figureSearchTextItems,
        ];
        if (layoutSearchItems.length) {
            await context.drawSelectableLayout(vector.page, {...pageData, blocks: []}, layoutSearchItems, offsetX);
        }
        return true;
    }
    if (!options.pdfPageRasterizer) {
        throw new Error('当前页面无法直接以矢量方式导出，且未提供光栅回退渲染器');
    }
    return false;
}

export const scannedOverlayStrategy: PdfPageExportStrategy = {
    id: 'scanned-overlay',
    supports: (context) => Boolean(context.options.pdfVectorLayout && context.sourceEmbedder && isScannedOverlayPage(context.pageData)),
    render: (context) => runVectorLayout(context, true),
};

export const vectorLayoutStrategy: PdfPageExportStrategy = {
    id: 'vector-layout',
    supports: (context) => Boolean(context.options.pdfVectorLayout && context.sourceEmbedder),
    render: (context) => runVectorLayout(context, Boolean(context.options.pdfBackgroundRepairer)),
};

export const rasterFallbackStrategy: PdfPageExportStrategy = {
    id: 'raster-fallback',
    supports: (context) => Boolean(context.options.pdfPageRasterizer),
    async render(context) {
        const {outputPdf, pageData, mode, offsetX, gap, options} = context;
        const rendered = await awaitDocumentRead(options.pdfPageRasterizer!(buildRasterInput(context)), options.signal);
        const encoded = rendered instanceof Uint8Array ? {data: rendered} : rendered;
        const image = await context.embedImage(encoded.data, 'format' in encoded ? encoded.format : undefined);
        const source = mode === 'bilingual' ? context.getOriginalSource() : undefined;
        const page = outputPdf.addPage([offsetX ? pageData.width * 2 + gap : pageData.width, pageData.height]);
        context.recordLayoutOutline(pageData, page, offsetX);
        context.labelLayoutPage(String(pageData.pageNumber));
        if (source && mode === 'bilingual') drawFormXObject(page, source.ref, source.box, pageData);
        page.drawImage(image, {x: offsetX, y: 0, width: pageData.width, height: pageData.height});
        const rasterTextItems = [
            ...('textItems' in encoded && encoded.textItems ? encoded.textItems : []),
            ...context.figureSearchTextItems,
        ];
        if (rasterTextItems.length) {
            await context.drawSelectableLayout(page, pageData, rasterTextItems, offsetX);
        }
        return true;
    },
};

export function createPdfPageStrategyRegistry(
    strategies: readonly PdfPageExportStrategy[] = [
        unchangedPageStrategy,
        vectorReflowStrategy,
        scannedOverlayStrategy,
        vectorLayoutStrategy,
        rasterFallbackStrategy,
    ],
) {
    return {
        strategies,
        async renderPage(context: PdfPageExportContext): Promise<string> {
            for (const strategy of strategies) {
                if (!strategy.supports(context)) continue;
                const handled = await strategy.render(context);
                if (handled) return strategy.id;
            }
            throw new Error('当前环境未提供可用的 PDF 页面导出策略');
        },
    };
}
