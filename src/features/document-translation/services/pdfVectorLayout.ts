/**
 * @file src/features/document-translation/services/pdfVectorLayout.ts
 * 文件职责：在原版排版、扫描覆盖与阅读重排导出中直接以矢量 PDF 对象绘制译文与保留图表，避免整页光栅化导致的体积膨胀、模糊和孤儿流。
 * 主要内容：基于 pdfOverlayBlocks 与 fitPdfBlockText 在嵌入式子集字体上完成精确换行与边界安全的防裁切排版，支持延迟获取原页 Form XObject、单块缺字微图回退（保留整页其余矢量）、扫描页可插拔背景修复端口或低分辨率取色遮罩，以及阅读重排的先校验后提交零孤儿矢量裁切。
 * 模块边界：属于 PDF 导出服务子模块，仅操作 pdf-lib 文档、字体端口与注入的取色/微图/修复端口，不直接访问 DOM、Canvas 或 PDF.js。
 */
import {
    TextRenderingMode,
    clip,
    concatTransformationMatrix,
    endPath,
    fill,
    popGraphicsState,
    pushGraphicsState,
    rectangle,
    rgb,
    setFillingRgbColor,
    setLineWidth,
    setStrokingRgbColor,
    setTextRenderingMode,
    type PDFDocument,
    type PDFImage,
    type PDFPage,
} from 'pdf-lib';
import type {PdfDocumentPage} from '@/src/features/document-translation/core/document';
import type {PdfTranslatedFigureImage} from '../core/pdfFigureImages';
import {fitPdfBlockText, pdfOverlayBlocks} from '../core/pdfBlockFit';
import type {PdfMat6, PdfRgbColor, PdfStripRect} from '../core/pdfContentStrip';
import type {PdfReadingPlan} from '../core/pdfReadingPlan';
import {paginatePdfReadingPlan, pdfReadingFont, wrapPdfReadingText} from '../core/pdfTextLayout';
import type {PdfReadingEmbeddedFont} from './pdfReadingFont';
import {
    awaitDocumentRead,
    type PdfBlockColorSample,
    type PdfBlockColorSampler,
    type PdfRasterTextItem,
} from './binaryShared';
import {
    drawCroppedRegionXObject,
    drawFormXObject,
    type EmbeddedSourceForm,
    type PreparedCroppedRegion,
    type createPdfSourceEmbedder,
} from './pdfVectorEmbed';
import type {
    PdfBackgroundRepairPatch,
    PdfBackgroundRepairer,
    PdfBlockRasterizer,
    PdfExportQualityPreset,
} from './pdf-export/pdfExportPresets';

type SourceEmbedder = ReturnType<typeof createPdfSourceEmbedder>;

const DEFAULT_FOREGROUND: PdfRgbColor = [17 / 255, 24 / 255, 39 / 255];
const DEFAULT_BACKGROUND: PdfRgbColor = [1, 1, 1];
const READING_TEXT_COLOR: PdfRgbColor = [0.094, 0.129, 0.184];
const READING_AVAILABLE_WIDTH = 612 - 42 * 2;
const READING_AVAILABLE_HEIGHT = 792 - 42 * 2;

function estimateReadingTextWidth(text: string, fontSize: number): number {
    let width = 0;
    for (const ch of text) {
        width += ch.codePointAt(0)! > 0x2e7f ? fontSize : fontSize * 0.56;
    }
    return width;
}

function rotationContentMatrix(
    rotation: 0 | 90 | 180 | 270,
    pageWidth: number,
    pageHeight: number,
    offsetX: number,
): PdfMat6 {
    if (rotation === 90) return [0, -1, 1, 0, offsetX, pageHeight];
    if (rotation === 180) return [-1, 0, 0, -1, offsetX + pageWidth, pageHeight];
    if (rotation === 270) return [0, 1, -1, 0, offsetX + pageWidth, 0];
    return [1, 0, 0, 1, offsetX, 0];
}

function normalizeSampleRgb(channels: readonly [number, number, number]): PdfRgbColor {
    return [
        Math.max(0, Math.min(1, channels[0] / 255)),
        Math.max(0, Math.min(1, channels[1] / 255)),
        Math.max(0, Math.min(1, channels[2] / 255)),
    ];
}

function blockEraseRectangles(
    block: PdfDocumentPage['blocks'][number],
    x: number,
    y: number,
    contentWidth: number,
    contentHeight: number,
    padding: number,
): Array<{x: number; y: number; width: number; height: number}> {
    const rawRects = block.lines?.flatMap(line => line.runs?.length ? line.runs : [line]);
    const rects = rawRects?.length ? rawRects : [{x, y, width: block.width, height: block.height}];
    const boundary = block.cellBounds ?? block.panelBounds;
    const out: Array<{x: number; y: number; width: number; height: number}> = [];
    for (const rect of rects) {
        const left = Math.max(0, rect.x - padding, boundary ? boundary.x + 0.5 : 0);
        const top = Math.max(0, rect.y - padding, boundary ? boundary.y + 0.5 : 0);
        const right = Math.min(contentWidth, rect.x + rect.width + padding, boundary ? boundary.x + boundary.width - 0.5 : contentWidth);
        const bottom = Math.min(contentHeight, rect.y + rect.height + padding, boundary ? boundary.y + boundary.height - 0.5 : contentHeight);
        if (right > left && bottom > top) out.push({x: left, y: top, width: right - left, height: bottom - top});
    }
    return out;
}

function blockMinFontSize(block: PdfDocumentPage['blocks'][number]): number {
    if (block.kind === 'figure-text') return Math.max(3.2, block.fontSize * 0.55);
    if (block.kind === 'table' || block.fontSize <= 8.5) return Math.max(3.8, block.fontSize * 0.45);
    return Math.max(5, block.fontSize * 0.45);
}

export interface VectorLayoutPageRequest {
    outputPdf: PDFDocument;
    pageData: PdfDocumentPage;
    sourceBytes: Uint8Array;
    visibleTranslations: readonly string[];
    mode: 'translated' | 'bilingual';
    offsetX: number;
    gap: number;
    sourceEmbedder: SourceEmbedder;
    getOriginalSource: () => EmbeddedSourceForm | undefined;
    canSupportText: (text: string) => Promise<boolean>;
    prepareFont: () => Promise<PdfReadingEmbeddedFont>;
    embedImage?: (data: Uint8Array, format?: 'png' | 'jpeg') => Promise<PDFImage>;
    colorSampler?: PdfBlockColorSampler;
    /** 当前页已翻译且可嵌入的光栅插图列表（未旋转内容坐标系）。 */
    figureImages?: readonly PdfTranslatedFigureImage[];
    blockRasterizer?: PdfBlockRasterizer;
    backgroundRepairer?: PdfBackgroundRepairer;
    qualityPreset?: PdfExportQualityPreset;
    signal?: AbortSignal;
    yieldIfNeeded: () => Promise<void>;
}

async function embedFigurePdfImage(outputPdf: PDFDocument, figure: PdfTranslatedFigureImage, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const isJpeg = figure.format === 'jpeg' || (figure.bytes[0] === 0xff && figure.bytes[1] === 0xd8);
    const bytes = isJpeg && (figure.bytes.byteOffset || figure.bytes.byteLength !== figure.bytes.buffer.byteLength)
        ? figure.bytes.slice()
        : figure.bytes;
    const embedded = await (isJpeg ? outputPdf.embedJpg(bytes) : outputPdf.embedPng(bytes));
    signal?.throwIfAborted();
    await embedded.embed();
    signal?.throwIfAborted();
    return embedded;
}

export interface VectorLayoutPageResult {
    ok: boolean;
    page?: PDFPage;
    /** 单块缺字微图回退产生的可搜索文字项，由调用方写入不可见 CID 文字层。 */
    patchTextItems?: PdfRasterTextItem[];
}

export async function tryRenderVectorLayoutPage(request: VectorLayoutPageRequest): Promise<VectorLayoutPageResult> {
    const {
        outputPdf, pageData, sourceBytes, visibleTranslations, mode, offsetX, gap,
        sourceEmbedder, getOriginalSource, canSupportText, prepareFont, embedImage, colorSampler,
        figureImages = [], blockRasterizer, backgroundRepairer, qualityPreset, signal, yieldIfNeeded,
    } = request;
    signal?.throwIfAborted();
    const rotation = pageData.rotation ?? 0;
    const quarterTurn = rotation === 90 || rotation === 270;
    const contentWidth = quarterTurn ? pageData.height : pageData.width;
    const contentHeight = quarterTurn ? pageData.width : pageData.height;
    const activeFigures = figureImages.filter(fig => !fig.unchanged && fig.bytes.length > 0
        && [fig.rect.x, fig.rect.y, fig.rect.width, fig.rect.height].every(Number.isFinite)
        && fig.rect.width > 0 && fig.rect.height > 0);

    const overlays = pdfOverlayBlocks({...pageData, segmentIndexes: pageData.blocks.map(block => block.segmentIndex)})
        .flatMap(entry => {
            const {block} = entry;
            const translation = visibleTranslations[block.segmentIndex] || '';
            if (!translation.trim() || ![block.x, block.y, block.width, block.height, block.fontSize].every(Number.isFinite)) return [];
            const x = Math.max(0, Math.min(contentWidth - 1, block.x));
            const y = Math.max(0, Math.min(contentHeight - 1, block.y));
            const width = Math.max(1, Math.min(contentWidth - x, block.width + (block.lineCount <= 1 ? entry.spaceRight : 0)));
            const height = Math.max(1, Math.min(contentHeight - y, block.height + entry.spaceBelow));
            return [{block, translation, x, y, width, height, spaceBelow: entry.spaceBelow}];
        });

    if (!overlays.length) {
        const embeddedFigures = [];
        for (const fig of activeFigures) {
            embeddedFigures.push({fig, image: await embedFigurePdfImage(outputPdf, fig, signal)});
        }
        const originalSource = getOriginalSource();
        const page = outputPdf.addPage([offsetX ? pageData.width * 2 + gap : pageData.width, pageData.height]);
        if (originalSource) {
            if (mode === 'bilingual') drawFormXObject(page, originalSource.ref, originalSource.box, pageData, 0);
            drawFormXObject(page, originalSource.ref, originalSource.box, pageData, offsetX);
        }
        if (embeddedFigures.length) {
            page.pushOperators(
                pushGraphicsState(),
                concatTransformationMatrix(...rotationContentMatrix(rotation, pageData.width, pageData.height, offsetX)),
            );
            for (const {fig, image} of embeddedFigures) {
                page.drawImage(image, {
                    x: fig.rect.x,
                    y: contentHeight - fig.rect.y - fig.rect.height,
                    width: fig.rect.width,
                    height: fig.rect.height,
                });
            }
            page.pushOperators(popGraphicsState());
        }
        return {ok: true, page};
    }

    // 先只核对字符集而不向 outputPdf 嵌入字体；避免整页回退光栅或纯微图页留下 5 个未引用空字体孤儿对象。
    const unsupportedIndices = new Set<number>();
    const supportedIndices: number[] = [];
    try {
        for (const [overlayIndex, item] of overlays.entries()) {
            signal?.throwIfAborted();
            if (await canSupportText(item.translation)) {
                supportedIndices.push(overlayIndex);
            } else {
                if (!blockRasterizer || !embedImage) {
                    return {ok: false};
                }
                unsupportedIndices.add(overlayIndex);
            }
        }
    } catch {
        signal?.throwIfAborted();
        return {ok: false};
    }

    const overlaidBlocks = new Set(overlays.map(item => item.block));
    const eraseRects: PdfStripRect[] = [];
    overlays.forEach((item, overlayIndex) => {
        for (const rect of blockEraseRectangles(item.block, item.x, item.y, contentWidth, contentHeight, 0.8)) {
            eraseRects.push({...rect, blockIndex: overlayIndex});
        }
    });
    // 只保护未替换的文本块（公式、图内标签、页眉页脚等）；大范围图形/表格包围盒可能包含可译单元格正文，不能屏蔽单元格剔除。
    const preservedRects: PdfStripRect[] = pageData.blocks
        .filter(block => !overlaidBlocks.has(block) && block.width > 0 && block.height > 0)
        .map(block => ({x: block.x, y: block.y, width: block.width, height: block.height}));

    const preparedStrip = sourceEmbedder.prepareStrippedPage(pageData.pageNumber, pageData, eraseRects, preservedRects);
    sourceEmbedder.releasePageDecodeCache(pageData.pageNumber);
    if (!preparedStrip || !preparedStrip.ok || !preparedStrip.result) {
        return {ok: false};
    }

    const strippedResult = preparedStrip.result;
    const strippedIndexes = strippedResult.strippedBlockIndexes;
    const unstrippedIndices: number[] = [];
    overlays.forEach((_item, index) => {if (!strippedIndexes.has(index)) unstrippedIndices.push(index);});

    let repairedPatches: PdfBackgroundRepairPatch[] | undefined;
    let sampledColors: Map<number, PdfBlockColorSample> | undefined;
    if (unstrippedIndices.length) {
        const unstrippedBoxes = unstrippedIndices.map(index => {
            const item = overlays[index];
            return {x: item.x, y: item.y, width: item.block.width, height: item.block.height};
        });
        if (backgroundRepairer && embedImage) {
            try {
                const patches = await awaitDocumentRead(backgroundRepairer({
                    pageNumber: pageData.pageNumber,
                    rotation: pageData.rotation,
                    width: pageData.width,
                    height: pageData.height,
                    sourceBytes,
                    blocks: unstrippedBoxes,
                    qualityPreset,
                    signal,
                }), signal);
                if (patches.length) {
                    repairedPatches = patches;
                    sampledColors = new Map();
                    unstrippedIndices.forEach((overlayIndex, patchIndex) => {
                        const fg = patches[patchIndex]?.foreground;
                        if (fg) sampledColors!.set(overlayIndex, {background: [255, 255, 255], foreground: fg});
                    });
                }
            } catch {
                signal?.throwIfAborted();
            }
        }
        if (!repairedPatches && colorSampler) {
            try {
                const samples = await awaitDocumentRead(colorSampler({
                    pageNumber: pageData.pageNumber,
                    rotation: pageData.rotation,
                    width: pageData.width,
                    height: pageData.height,
                    sourceBytes,
                    signal,
                    blocks: unstrippedBoxes,
                }), signal);
                sampledColors = new Map();
                unstrippedIndices.forEach((overlayIndex, sampleIndex) => {
                    const sample = samples[sampleIndex];
                    if (sample) sampledColors!.set(overlayIndex, sample);
                });
            } catch {
                signal?.throwIfAborted();
            }
        }
    }

    const patchTextItems: PdfRasterTextItem[] = [];
    const pendingRasterPatches: Array<{
        overlayIndex: number;
        item: (typeof overlays)[number];
        data: Uint8Array;
        format: 'png' | 'jpeg';
    }> = [];

    // 先完成全部可失败步骤（缺字微图光栅化），仍不向 outputPdf 注册字体或 XObject；失败回退严格保证 0 孤儿对象。
    for (const overlayIndex of unsupportedIndices) {
        signal?.throwIfAborted();
        const item = overlays[overlayIndex];
        const sample = sampledColors?.get(overlayIndex);
        const fg = strippedResult.blockColors.get(overlayIndex)
            ?? (sample ? normalizeSampleRgb(sample.foreground) : DEFAULT_FOREGROUND);
        const bg = !strippedIndexes.has(overlayIndex) && sample ? normalizeSampleRgb(sample.background) : undefined;
        try {
            const patch = await awaitDocumentRead(blockRasterizer!({
                text: item.translation,
                width: item.width,
                height: item.height,
                fontSize: item.block.fontSize,
                lineHeight: item.block.lineCount <= 1 ? item.block.fontSize : item.block.lineHeight,
                fontWeight: item.block.fontWeight,
                fontFamily: item.block.fontFamily,
                textAlign: item.block.textAlign,
                foreground: fg,
                ...(bg ? {background: bg} : {}),
                qualityPreset,
                signal,
            }), signal);
            pendingRasterPatches.push({overlayIndex, item, data: patch.data, format: patch.format});
            for (const textItem of patch.textItems) {
                patchTextItems.push({
                    ...textItem,
                    segmentIndex: item.block.segmentIndex,
                    x: item.x + textItem.x,
                    y: item.y + textItem.y,
                });
            }
        } catch {
            signal?.throwIfAborted();
            return {ok: false};
        }
        await yieldIfNeeded();
    }

    // 全部校验与微图生成均已成功，此时再嵌入子集字体并排版矢量文本块。
    let embedded: PdfReadingEmbeddedFont | undefined;
    if (supportedIndices.length) {
        embedded = await prepareFont();
        for (const overlayIndex of supportedIndices) {
            signal?.throwIfAborted();
            await embedded.prepareText(overlays[overlayIndex].translation);
        }
    }

    const measure = (text: string, fontSize: number) => embedded!.measureText(text.replace(/\t/gu, ' '), fontSize);
    const measuredLayouts: Array<{
        overlayIndex: number;
        item: (typeof overlays)[number];
        fontSize: number;
        lineHeight: number;
        lines: string[];
        maxWidth: number;
        scaleX: number;
        vertical: boolean;
    }> = [];

    for (const overlayIndex of supportedIndices) {
        signal?.throwIfAborted();
        const item = overlays[overlayIndex];
        const vertical = item.block.textAngle === -90 || item.block.textAngle === 90;
        const boxWidth = vertical ? Math.max(item.height, item.block.fontSize * 6) : item.width;
        const boxHeight = vertical ? Math.max(item.width, item.block.fontSize * 1.1) : item.height;
        const maxWidth = Math.max(1, boxWidth * 0.985);
        const fit = fitPdfBlockText({
            text: item.translation,
            width: maxWidth,
            height: boxHeight,
            fontSize: item.block.fontSize,
            lineHeight: item.block.lineCount <= 1 ? item.block.fontSize : item.block.lineHeight,
            minFontSize: blockMinFontSize(item.block),
            weight: item.block.fontWeight,
            minScaleX: 0.84,
        }, (text, size) => measure(text, size));
        let lines = fit.lines.map(line => line.replace(/\t/gu, ' '));
        const scaleX = fit.scaleX ?? 1;
        if (fit.overflow) {
            const visibleLines = Math.max(1, Math.floor((boxHeight + fit.lineHeight * 0.25) / fit.lineHeight));
            lines = lines.slice(0, visibleLines);
            const characters = Array.from(lines.at(-1)!);
            let low = 0, high = characters.length;
            while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                if (measure(characters.slice(0, mid).join('') + '…', fit.fontSize) * scaleX <= maxWidth) low = mid;
                else high = mid - 1;
            }
            lines[lines.length - 1] = characters.slice(0, low).join('') + '…';
        }
        measuredLayouts.push({overlayIndex, item, fontSize: fit.fontSize, lineHeight: fit.lineHeight, lines, maxWidth, scaleX, vertical});
        await yieldIfNeeded();
    }

    // 全部块校验及微图生成成功后才向 outputPdf 注册 Form XObject 与图片，确保失败回退零孤儿。
    const stripped = sourceEmbedder.commitStrippedPage(preparedStrip);
    const embeddedFigures = [];
    for (const fig of activeFigures) {
        embeddedFigures.push({fig, image: await embedFigurePdfImage(outputPdf, fig, signal)});
    }
    const rasterPatches: Array<{item: (typeof overlays)[number]; image: PDFImage}> = [];
    for (const pending of pendingRasterPatches) {
        rasterPatches.push({item: pending.item, image: await embedImage!(pending.data, pending.format)});
    }
    const originalSource = mode === 'bilingual' ? getOriginalSource() : undefined;
    const page = outputPdf.addPage([offsetX ? pageData.width * 2 + gap : pageData.width, pageData.height]);
    if (originalSource && mode === 'bilingual') {
        drawFormXObject(page, originalSource.ref, originalSource.box, pageData, 0);
    }
    drawFormXObject(page, stripped.ref!, stripped.box, pageData, offsetX);

    page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...rotationContentMatrix(rotation, pageData.width, pageData.height, offsetX)),
    );

    // 将已翻译的嵌入光栅插图绘制在原图精确位置，随后再绘制背景修复/遮罩与矢量文字层。
    for (const {fig, image} of embeddedFigures) {
        page.drawImage(image, {
            x: fig.rect.x,
            y: contentHeight - fig.rect.y - fig.rect.height,
            width: fig.rect.width,
            height: fig.rect.height,
        });
    }

    if (repairedPatches && embedImage) {
        for (const patch of repairedPatches) {
            signal?.throwIfAborted();
            const image = await embedImage(patch.data, patch.format);
            page.drawImage(image, {
                x: patch.x,
                y: contentHeight - patch.y - patch.height,
                width: patch.width,
                height: patch.height,
            });
        }
    } else {
        // 仅对内容流中未剔除矢量文字的块（如扫描图、3 Tr OCR 层或轮廓化文字）绘制背景遮罩，数字原页底色与渐变保持完整。
        for (const overlayIndex of unstrippedIndices) {
            const item = overlays[overlayIndex];
            const sample = sampledColors?.get(overlayIndex);
            const bg = sample ? normalizeSampleRgb(sample.background) : DEFAULT_BACKGROUND;
            const erase = blockEraseRectangles(item.block, item.x, item.y, contentWidth, contentHeight, 1.2);
            if (!erase.length) continue;
            page.pushOperators(pushGraphicsState(), setFillingRgbColor(bg[0], bg[1], bg[2]));
            for (const rect of erase) {
                page.pushOperators(rectangle(rect.x, contentHeight - rect.y - rect.height, rect.width, rect.height), fill());
            }
            page.pushOperators(popGraphicsState());
        }
    }

    for (const {item, image} of rasterPatches) {
        page.drawImage(image, {
            x: item.x,
            y: contentHeight - item.y - item.height,
            width: item.width,
            height: item.height,
        });
    }

    for (const {overlayIndex, item, fontSize, lineHeight, lines, maxWidth, scaleX, vertical} of measuredLayouts) {
        signal?.throwIfAborted();
        const sample = sampledColors?.get(overlayIndex);
        const fg = strippedResult.blockColors.get(overlayIndex)
            ?? (sample ? normalizeSampleRgb(sample.foreground) : DEFAULT_FOREGROUND);
        const color = rgb(fg[0], fg[1], fg[2]);
        const bold = item.block.fontWeight >= 600;
        const ascent = embedded!.ascentAtSize(fontSize);
        const descent = embedded!.descentAtSize(fontSize);

        if (vertical) {
            const line = lines.join(' ').trim();
            const rawWidth = measure(line, fontSize);
            const effectiveScale = Math.min(scaleX, maxWidth / Math.max(0.01, rawWidth));
            const drawWidth = rawWidth * effectiveScale;
            const centerX = item.x + item.width / 2;
            const centerY = contentHeight - (item.y + item.height / 2);
            const neg90 = item.block.textAngle === -90;
            const tx = neg90 ? centerX + ascent / 2 : centerX - ascent / 2;
            const ty = neg90 ? centerY - drawWidth / 2 : centerY + drawWidth / 2;
            page.pushOperators(
                pushGraphicsState(),
                concatTransformationMatrix(0, neg90 ? effectiveScale : -effectiveScale, neg90 ? -1 : 1, 0, tx, ty),
            );
            embedded!.drawText(page, line, {size: fontSize, x: 0, y: 0, color});
            page.pushOperators(popGraphicsState());
            await yieldIfNeeded();
            continue;
        }

        const boundary = item.block.cellBounds ?? item.block.panelBounds;
        const maxBottom = boundary ? Math.min(contentHeight, boundary.y + boundary.height - 0.5) : contentHeight;
        // 为紧凑单行与末行降部保留有界下沿余量，避免 CJK 底缘或 g/p/q/y 降部被裁切盒切掉；紧凑单行表格单元按全字高垂直居中并保留降部余量。
        const cell = item.block.cellBounds;
        const fullGlyphHeight = embedded!.font.heightAtSize(fontSize);
        const tightSingleLineCell = item.block.kind === 'table' && lines.length === 1 && cell && cell.height <= item.block.fontSize * 1.45;
        const clipTop = tightSingleLineCell ? Math.max(0, cell.y - 0.5) : item.y;
        const clipBottom = Math.min(maxBottom, item.y + item.height + Math.max(descent, fontSize * 0.25));
        const clipHeight = tightSingleLineCell
            ? Math.min(contentHeight - clipTop, Math.max(cell.height + 1.5, fullGlyphHeight + 1.5))
            : Math.max(item.height, clipBottom - item.y);
        page.pushOperators(
            pushGraphicsState(),
            rectangle(item.x, contentHeight - clipTop - clipHeight, item.width, clipHeight),
            clip(),
            endPath(),
        );
        if (bold) {
            page.pushOperators(
                setTextRenderingMode(TextRenderingMode.FillAndOutline),
                setLineWidth(Math.max(0.15, fontSize * 0.025)),
                setStrokingRgbColor(fg[0], fg[1], fg[2]),
            );
        }
        const totalTextHeight = lines.length * lineHeight;
        let textY = tightSingleLineCell ? cell.y + (cell.height - fullGlyphHeight) / 2 : item.y;
        if (!tightSingleLineCell && cell && item.block.kind === 'table' && totalTextHeight < cell.height - 2 && item.y + totalTextHeight > cell.y + cell.height - 0.5) {
            textY = Math.max(cell.y + 0.8, cell.y + cell.height - totalTextHeight - 0.8);
        }
        for (const line of lines) {
            if (line) {
                const measuredWidth = measure(line, fontSize);
                const effectiveScale = Math.min(scaleX, maxWidth / Math.max(0.01, measuredWidth));
                const drawWidth = measuredWidth * effectiveScale;
                const lineX = item.block.textAlign === 'center'
                    ? item.x + (item.width - drawWidth) / 2
                    : item.block.textAlign === 'right'
                        ? item.x + item.width - drawWidth
                        : item.x;
                const baselineY = contentHeight - textY - ascent;
                if (effectiveScale < 0.999) {
                    page.pushOperators(
                        pushGraphicsState(),
                        concatTransformationMatrix(effectiveScale, 0, 0, 1, lineX * (1 - effectiveScale), 0),
                    );
                    embedded!.drawText(page, line, {size: fontSize, x: lineX, y: baselineY, color});
                    page.pushOperators(popGraphicsState());
                } else {
                    embedded!.drawText(page, line, {size: fontSize, x: lineX, y: baselineY, color});
                }
            }
            textY += lineHeight;
        }
        page.pushOperators(popGraphicsState());
        await yieldIfNeeded();
    }

    page.pushOperators(popGraphicsState());
    return {
        ok: true,
        page,
        ...(patchTextItems.length ? {patchTextItems} : {}),
    };
}

export interface VectorReadingPagesRequest {
    outputPdf: PDFDocument;
    pageData: PdfDocumentPage;
    plan: PdfReadingPlan;
    sourceEmbedder: SourceEmbedder;
    canSupportText: (text: string) => Promise<boolean>;
    prepareFont: () => Promise<PdfReadingEmbeddedFont>;
    embedImage: (data: Uint8Array, format?: 'png' | 'jpeg') => Promise<PDFImage>;
    figureImages?: readonly PdfTranslatedFigureImage[];
    blockRasterizer?: PdfBlockRasterizer;
    qualityPreset?: PdfExportQualityPreset;
    drawSelectableLayout: (target: PDFPage, pageData: PdfDocumentPage, painted: PdfRasterTextItem[], offsetX: number) => Promise<void>;
    onReadingPage: (page: PDFPage, textItems: Array<{segmentIndex: number; x: number; y: number}>) => void;
    signal?: AbortSignal;
    yieldIfNeeded: () => Promise<void>;
}

export async function tryRenderVectorReadingPages(request: VectorReadingPagesRequest): Promise<boolean> {
    const {
        outputPdf, pageData, plan, sourceEmbedder, canSupportText, prepareFont,
        embedImage, figureImages = [], blockRasterizer, qualityPreset, drawSelectableLayout,
        onReadingPage, signal, yieldIfNeeded,
    } = request;
    signal?.throwIfAborted();
    const regionRotation = pageData.rotation ? 0 : (pageData.sourceRotation ?? 0);
    const activeFigures = figureImages.filter(fig => !fig.unchanged && fig.bytes.length > 0);
    const preparedRegions = new Map<object, PreparedCroppedRegion>();
    const rectKey = (rect: {x: number; y: number; width: number; height: number}) => `${rect.x},${rect.y},${rect.width},${rect.height}`;
    const precheckedRegions = new Map<string, PreparedCroppedRegion>();

    try {
        // 先校验字符集、原图矢量裁切与缺字微图，不向 outputPdf 写入任何间接对象；任一步失败即零孤儿回退。
        const supportedTexts: string[] = [];
        const unsupportedEntryIds = new Set<string>();
        for (const entry of plan.entries) {
            if (entry.kind !== 'text') continue;
            signal?.throwIfAborted();
            if (await canSupportText(entry.text)) {
                supportedTexts.push(entry.text);
            } else {
                if (!blockRasterizer) return false;
                unsupportedEntryIds.add(entry.id);
            }
        }

        for (const entry of plan.entries) {
            if (entry.kind !== 'region') continue;
            signal?.throwIfAborted();
            const rect = entry.sourceRect;
            const splitsAcrossPages = rect.width > 0 && rect.height * Math.min(1.5, READING_AVAILABLE_WIDTH / rect.width) > READING_AVAILABLE_HEIGHT;
            if (splitsAcrossPages) {
                // 超高区域将被拆分为多张互不相交条带；先校验上下两半即可在嵌入字体前发现任何跨条带裁切失败，保持零孤儿。
                const half = rect.height / 2;
                if (!sourceEmbedder.prepareCroppedRegion(pageData.pageNumber, pageData, {...rect, height: half}).ok
                    || !sourceEmbedder.prepareCroppedRegion(pageData.pageNumber, pageData, {...rect, y: rect.y + half, height: rect.height - half}).ok) {
                    return false;
                }
            } else {
                const prepared = sourceEmbedder.prepareCroppedRegion(pageData.pageNumber, pageData, rect);
                if (!prepared.ok) return false;
                precheckedRegions.set(rectKey(rect), prepared);
            }
        }

        type PendingReadingPatch = {
            text: string;
            data: Uint8Array;
            format: 'png' | 'jpeg';
            textItems: PdfRasterTextItem[];
        };
        const pendingPatches = new Map<string, PendingReadingPatch>();
        let nextPatchId = 0;
        const paginationEntries = [];
        for (const entry of plan.entries) {
            if (entry.kind !== 'text' || !unsupportedEntryIds.has(entry.id)) {
                paginationEntries.push(entry);
                continue;
            }
            const font = pdfReadingFont(entry.role);
            const wrapped = wrapPdfReadingText(
                entry.text,
                READING_AVAILABLE_WIDTH,
                font,
                (text, currentFont) => estimateReadingTextWidth(text, currentFont.size),
            );
            const placeholders: string[] = [];
            for (const line of wrapped) {
                signal?.throwIfAborted();
                if (!line) {
                    placeholders.push('');
                    continue;
                }
                try {
                    const patch = await awaitDocumentRead(blockRasterizer!({
                        text: line,
                        width: READING_AVAILABLE_WIDTH,
                        height: font.lineHeight,
                        fontSize: font.size,
                        lineHeight: font.lineHeight,
                        fontWeight: font.weight,
                        fontFamily: 'sans',
                        textAlign: 'left',
                        foreground: READING_TEXT_COLOR,
                        qualityPreset,
                        signal,
                    }), signal);
                    const token = `\uE000${nextPatchId++}\uE001`;
                    pendingPatches.set(token, {text: line, data: patch.data, format: patch.format, textItems: patch.textItems});
                    placeholders.push(token);
                } catch {
                    signal?.throwIfAborted();
                    return false;
                }
                await yieldIfNeeded();
            }
            paginationEntries.push({...entry, text: placeholders.join('\n')});
        }

        // 仅在存在矢量可绘制文字时才嵌入子集字体；纯图或纯微图重排不产生孤儿字体对象。
        let embedded: PdfReadingEmbeddedFont | undefined;
        if (supportedTexts.length) {
            embedded = await prepareFont();
            for (const text of supportedTexts) {
                signal?.throwIfAborted();
                await embedded.prepareText(text);
            }
        }

        const pages = paginatePdfReadingPlan(
            {...plan, entries: paginationEntries},
            (text, font) => pendingPatches.has(text)
                ? READING_AVAILABLE_WIDTH
                : embedded!.measureText(text.replace(/\t/gu, ' '), font.size),
        );

        for (const rendered of pages) {
            for (const item of rendered.items) {
                if (item.kind !== 'region') continue;
                signal?.throwIfAborted();
                const prepared = precheckedRegions.get(rectKey(item.sourceRect))
                    ?? sourceEmbedder.prepareCroppedRegion(pageData.pageNumber, pageData, item.sourceRect);
                preparedRegions.set(item, prepared);
            }
        }

        const embeddedFigureMap = new Map<PdfTranslatedFigureImage, Awaited<ReturnType<typeof embedFigurePdfImage>>>();
        for (const fig of activeFigures) {
            embeddedFigureMap.set(fig, await embedFigurePdfImage(outputPdf, fig, signal));
        }

        for (const rendered of pages) {
            signal?.throwIfAborted();
            const page = outputPdf.addPage([rendered.width, rendered.height]);
            onReadingPage(page, rendered.items.filter(item => item.kind === 'text'));
            const patchTextItems: PdfRasterTextItem[] = [];
            for (const item of rendered.items) {
                signal?.throwIfAborted();
                if (item.kind === 'region') {
                    const committed = sourceEmbedder.commitCroppedRegion(preparedRegions.get(item)!);
                    drawCroppedRegionXObject(page, committed.ref!, committed, item, rendered.height, regionRotation);
                    if (!regionRotation && activeFigures.length && item.sourceRect.width > 0 && item.sourceRect.height > 0) {
                        const scaleX = item.width / item.sourceRect.width;
                        const scaleY = item.height / item.sourceRect.height;
                        for (const fig of activeFigures) {
                            const overlapX = Math.min(item.sourceRect.x + item.sourceRect.width, fig.rect.x + fig.rect.width) - Math.max(item.sourceRect.x, fig.rect.x);
                            const overlapY = Math.min(item.sourceRect.y + item.sourceRect.height, fig.rect.y + fig.rect.height) - Math.max(item.sourceRect.y, fig.rect.y);
                            if (overlapX < fig.rect.width * 0.7 || overlapY < fig.rect.height * 0.7) continue;
                            const drawX = item.x + (fig.rect.x - item.sourceRect.x) * scaleX;
                            const drawYTop = item.y + (fig.rect.y - item.sourceRect.y) * scaleY;
                            const drawW = fig.rect.width * scaleX;
                            const drawH = fig.rect.height * scaleY;
                            page.drawImage(embeddedFigureMap.get(fig)!, {
                                x: drawX,
                                y: rendered.height - drawYTop - drawH,
                                width: drawW,
                                height: drawH,
                            });
                        }
                    }
                    continue;
                }
                const pending = pendingPatches.get(item.text);
                if (pending) {
                    const image = await embedImage(pending.data, pending.format);
                    page.drawImage(image, {
                        x: item.x,
                        y: rendered.height - item.y - item.font.lineHeight,
                        width: item.width,
                        height: item.font.lineHeight,
                    });
                    const fallbackItems = pending.textItems.length
                        ? pending.textItems
                        : [{segmentIndex: item.segmentIndex, text: pending.text, x: 0, y: 0, width: item.width, fontSize: item.font.size}];
                    for (const textItem of fallbackItems) {
                        patchTextItems.push({
                            ...textItem,
                            segmentIndex: item.segmentIndex,
                            x: item.x + textItem.x,
                            y: item.y + textItem.y,
                        });
                    }
                    continue;
                }
                const bold = item.font.weight >= 600;
                if (bold) {
                    page.pushOperators(
                        pushGraphicsState(),
                        setTextRenderingMode(TextRenderingMode.FillAndOutline),
                        setLineWidth(Math.max(0.18, item.font.size * 0.025)),
                        setStrokingRgbColor(...READING_TEXT_COLOR),
                    );
                }
                embedded!.drawText(page, item.text.replace(/\t/gu, ' '), {
                    size: item.font.size,
                    x: item.x,
                    y: rendered.height - item.y - embedded!.ascentAtSize(item.font.size),
                    color: rgb(...READING_TEXT_COLOR),
                });
                if (bold) page.pushOperators(popGraphicsState());
            }
            if (patchTextItems.length) {
                await drawSelectableLayout(page, {...pageData, rotation: 0, width: rendered.width, height: rendered.height, blocks: []}, patchTextItems, 0);
            }
            await yieldIfNeeded();
        }
        return true;
    } finally {
        sourceEmbedder.releasePageDecodeCache(pageData.pageNumber);
    }
}
