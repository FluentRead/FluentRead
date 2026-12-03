/**
 * @file src/features/document-translation/services/pdfVectorLayout.ts
 * 文件职责：在原版排版与阅读重排导出中直接以矢量 PDF 对象绘制译文与保留图表，避免整页光栅化导致的体积膨胀、模糊和性能瓶颈。
 * 主要内容：基于 pdfOverlayBlocks 与 fitPdfBlockText 在嵌入式子集字体上完成精确换行、轻度横向压缩、竖排坐标轴标题旋转绘制与安全降部裁切，对数字 PDF 剔除已替换原文算子并保留原版矢量图形与背景色，对扫描页按需调用低分辨率取色端口擦除像素后叠加矢量译文，并为阅读重排模式直接裁切矢量 Form XObject 区域。
 * 模块边界：属于 PDF 导出服务子模块，仅操作 pdf-lib 文档、字体端口与可选低分辨率取色端口，不直接访问 DOM、Canvas 或 PDF.js。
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
    type PDFPage,
} from 'pdf-lib';
import type {PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {fitPdfBlockText, pdfOverlayBlocks} from '../core/pdfBlockFit';
import type {PdfMat6, PdfRgbColor, PdfStripRect} from '../core/pdfContentStrip';
import type {PdfReadingPlan} from '../core/pdfReadingPlan';
import {paginatePdfReadingPlan} from '../core/pdfTextLayout';
import type {PdfReadingEmbeddedFont} from './pdfReadingFont';
import {
    awaitDocumentRead,
    type PdfBlockColorSample,
    type PdfBlockColorSampler,
} from './binaryShared';
import {
    drawCroppedRegionXObject,
    drawFormXObject,
    type EmbeddedSourceForm,
    type createPdfSourceEmbedder,
} from './pdfVectorEmbed';

type SourceEmbedder = ReturnType<typeof createPdfSourceEmbedder>;

const DEFAULT_FOREGROUND: PdfRgbColor = [17 / 255, 24 / 255, 39 / 255];
const DEFAULT_BACKGROUND: PdfRgbColor = [1, 1, 1];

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
    originalSource?: EmbeddedSourceForm;
    prepareFont: () => Promise<PdfReadingEmbeddedFont>;
    colorSampler?: PdfBlockColorSampler;
    signal?: AbortSignal;
    yieldIfNeeded: () => Promise<void>;
}

export interface VectorLayoutPageResult {
    ok: boolean;
    page?: PDFPage;
}

export async function tryRenderVectorLayoutPage(request: VectorLayoutPageRequest): Promise<VectorLayoutPageResult> {
    const {
        outputPdf, pageData, sourceBytes, visibleTranslations, mode, offsetX, gap,
        sourceEmbedder, originalSource, prepareFont, colorSampler, signal, yieldIfNeeded,
    } = request;
    signal?.throwIfAborted();
    const rotation = pageData.rotation ?? 0;
    const quarterTurn = rotation === 90 || rotation === 270;
    const contentWidth = quarterTurn ? pageData.height : pageData.width;
    const contentHeight = quarterTurn ? pageData.width : pageData.height;

    const overlays = pdfOverlayBlocks({...pageData, segmentIndexes: pageData.blocks.map(block => block.segmentIndex)})
        .flatMap(entry => {
            const {block} = entry;
            const translation = visibleTranslations[block.segmentIndex] || '';
            if (!translation.trim() || ![block.x, block.y, block.width, block.height, block.fontSize].every(Number.isFinite)) return [];
            const x = Math.max(0, Math.min(contentWidth - 1, block.x));
            const y = Math.max(0, Math.min(contentHeight - 1, block.y));
            const width = Math.max(1, Math.min(contentWidth - x, block.width + (block.lineCount <= 1 ? entry.spaceRight : 0)));
            const height = Math.max(1, Math.min(contentHeight - y, block.height + entry.spaceBelow));
            return [{block, translation, x, y, width, height}];
        });

    if (!overlays.length) {
        const page = outputPdf.addPage([offsetX ? pageData.width * 2 + gap : pageData.width, pageData.height]);
        if (originalSource) {
            if (mode === 'bilingual') drawFormXObject(page, originalSource.ref, originalSource.box, pageData, 0);
            drawFormXObject(page, originalSource.ref, originalSource.box, pageData, offsetX);
        }
        return {ok: true, page};
    }

    let embedded: PdfReadingEmbeddedFont;
    try {
        embedded = await prepareFont();
        for (const item of overlays) {
            signal?.throwIfAborted();
            await embedded.prepareText(item.translation);
        }
    } catch {
        signal?.throwIfAborted();
        return {ok: false};
    }

    // 按片段编号匹配已替换块：pdfOverlayBlocks 对贴近单元格边界的块会返回浅拷贝，不能仅靠对象引用排除。
    const overlaidBlocks = new Set(overlays.map(item => item.block));
    const overlaidSegments = new Set(overlays.map(item => item.block.segmentIndex).filter(index => index >= 0));
    const eraseRects: PdfStripRect[] = [];
    overlays.forEach((item, overlayIndex) => {
        for (const rect of blockEraseRectangles(item.block, item.x, item.y, contentWidth, contentHeight, 0.8)) {
            eraseRects.push({...rect, blockIndex: overlayIndex});
        }
    });
    // 只保护未替换的文本块（公式、非可译图内标签、页眉页脚等）；大范围图形/表格包围盒可能包含可译单元格或图注正文，不能屏蔽剔除。
    const preservedRects: PdfStripRect[] = pageData.blocks
        .filter(block => !overlaidBlocks.has(block) && !(block.segmentIndex >= 0 && overlaidSegments.has(block.segmentIndex))
            && block.width > 0 && block.height > 0)
        .map(block => ({x: block.x, y: block.y, width: block.width, height: block.height}));

    const stripped = sourceEmbedder.embedStrippedPage(pageData.pageNumber, pageData, eraseRects, preservedRects);
    if (!stripped || !stripped.ok || !stripped.ref || !stripped.result) {
        return {ok: false};
    }

    const strippedIndexes = stripped.result.strippedBlockIndexes;
    const unstrippedIndices: number[] = [];
    overlays.forEach((_item, index) => {if (!strippedIndexes.has(index)) unstrippedIndices.push(index);});

    let sampledColors: Map<number, PdfBlockColorSample> | undefined;
    if (unstrippedIndices.length && colorSampler) {
        try {
            const samples = await awaitDocumentRead(colorSampler({
                pageNumber: pageData.pageNumber,
                rotation: pageData.rotation,
                width: pageData.width,
                height: pageData.height,
                sourceBytes,
                signal,
                blocks: unstrippedIndices.map(index => {
                    const item = overlays[index];
                    return {x: item.x, y: item.y, width: item.block.width, height: item.block.height};
                }),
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

    const measure = (text: string, fontSize: number) => embedded.measureText(text.replace(/\t/gu, ' '), fontSize);
    const measuredLayouts = [];
    for (const [overlayIndex, item] of overlays.entries()) {
        signal?.throwIfAborted();
        const vertical = item.block.textAngle === -90 || item.block.textAngle === 90;
        // 竖排坐标轴标题的书写长度沿框高展开、行高受框宽约束，并留出少量上下延展余量避免短轴标题过度缩小。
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

    const page = outputPdf.addPage([offsetX ? pageData.width * 2 + gap : pageData.width, pageData.height]);
    if (originalSource && mode === 'bilingual') {
        drawFormXObject(page, originalSource.ref, originalSource.box, pageData, 0);
    }
    drawFormXObject(page, stripped.ref, stripped.box, pageData, offsetX);

    page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...rotationContentMatrix(rotation, pageData.width, pageData.height, offsetX)),
    );

    // 仅对内容流中未剔除矢量文字的块（如扫描图或轮廓化文字）绘制背景遮罩，数字原页底色与渐变保持完整。
    for (const {overlayIndex, item} of measuredLayouts) {
        if (strippedIndexes.has(overlayIndex)) continue;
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

    for (const {overlayIndex, item, fontSize, lineHeight, lines, maxWidth, scaleX, vertical} of measuredLayouts) {
        signal?.throwIfAborted();
        const sample = sampledColors?.get(overlayIndex);
        const fg = stripped.result.blockColors.get(overlayIndex)
            ?? (sample ? normalizeSampleRgb(sample.foreground) : DEFAULT_FOREGROUND);
        const color = rgb(fg[0], fg[1], fg[2]);
        const bold = item.block.fontWeight >= 600;
        const ascent = embedded.font.heightAtSize(fontSize, {descender: false});

        if (vertical) {
            const line = lines.join(' ').trim();
            const rawWidth = measure(line, fontSize);
            const effectiveScale = Math.min(scaleX, maxWidth / Math.max(0.01, rawWidth));
            const drawWidth = rawWidth * effectiveScale;
            const centerX = item.x + item.width / 2;
            const centerY = contentHeight - (item.y + item.height / 2);
            const neg90 = item.block.textAngle === -90;
            // -90°（自下而上）对应 PDF Y 轴向上坐标系下的逆时针 90° [0, 1, -1, 0]；+90° 对应顺时针 90° [0, -1, 1, 0]。
            const tx = neg90 ? centerX + ascent / 2 : centerX - ascent / 2;
            const ty = neg90 ? centerY - drawWidth / 2 : centerY + drawWidth / 2;
            page.pushOperators(
                pushGraphicsState(),
                concatTransformationMatrix(0, neg90 ? effectiveScale : -effectiveScale, neg90 ? -1 : 1, 0, tx, ty),
            );
            embedded.drawText(page, line, {size: fontSize, x: 0, y: 0, color});
            page.pushOperators(popGraphicsState());
            await yieldIfNeeded();
            continue;
        }

        // 底部留出少量降部呼吸边距，防止末行汉字下沿或拉丁降部被裁切盒切掉半截。
        const bottomPad = Math.min(1.8, fontSize * 0.22);
        const clipHeight = Math.min(contentHeight - item.y, item.height + bottomPad);
        page.pushOperators(
            pushGraphicsState(),
            rectangle(item.x, contentHeight - item.y - clipHeight, item.width, clipHeight),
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
        let textY = item.y;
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
                    embedded.drawText(page, line, {size: fontSize, x: lineX, y: baselineY, color});
                    page.pushOperators(popGraphicsState());
                } else {
                    embedded.drawText(page, line, {size: fontSize, x: lineX, y: baselineY, color});
                }
            }
            textY += lineHeight;
        }
        page.pushOperators(popGraphicsState());
        await yieldIfNeeded();
    }

    page.pushOperators(popGraphicsState());
    return {ok: true, page};
}

export interface VectorReadingPagesRequest {
    outputPdf: PDFDocument;
    pageData: PdfDocumentPage;
    plan: PdfReadingPlan;
    sourceEmbedder: SourceEmbedder;
    embedded: PdfReadingEmbeddedFont;
    onReadingPage: (page: PDFPage, textItems: Array<{segmentIndex: number; x: number; y: number}>) => void;
    signal?: AbortSignal;
    yieldIfNeeded: () => Promise<void>;
}

export async function tryRenderVectorReadingPages(request: VectorReadingPagesRequest): Promise<boolean> {
    const {outputPdf, pageData, plan, sourceEmbedder, embedded, onReadingPage, signal, yieldIfNeeded} = request;
    signal?.throwIfAborted();
    const pages = paginatePdfReadingPlan(plan, (text, font) => embedded.measureText(text.replace(/\t/gu, ' '), font.size));
    const regionRotation = pageData.rotation ? 0 : (pageData.sourceRotation ?? 0);
    const croppedRegions = new Map<object, {ref: NonNullable<ReturnType<SourceEmbedder['embedCroppedRegion']>['ref']>; width: number; height: number}>();

    // 先验证该页所有原图区域都能无损矢量裁切，再向输出文档添加页面，失败时无副作用回退到光栅渲染器。
    for (const rendered of pages) {
        for (const item of rendered.items) {
            if (item.kind !== 'region') continue;
            signal?.throwIfAborted();
            const cropped = sourceEmbedder.embedCroppedRegion(pageData.pageNumber, pageData, item.sourceRect);
            if (!cropped.ok || !cropped.ref) return false;
            croppedRegions.set(item, {ref: cropped.ref, width: cropped.width, height: cropped.height});
        }
    }

    for (const rendered of pages) {
        signal?.throwIfAborted();
        const page = outputPdf.addPage([rendered.width, rendered.height]);
        onReadingPage(page, rendered.items.filter(item => item.kind === 'text'));
        for (const item of rendered.items) {
            signal?.throwIfAborted();
            if (item.kind === 'region') {
                const cropped = croppedRegions.get(item)!;
                drawCroppedRegionXObject(page, cropped.ref, cropped, item, rendered.height, regionRotation);
            } else {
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
                    y: rendered.height - item.y - embedded.font.heightAtSize(item.font.size, {descender: false}),
                    color: rgb(0.094, 0.129, 0.184),
                });
                if (bold) page.pushOperators(popGraphicsState());
            }
        }
        await yieldIfNeeded();
    }
    return true;
}
