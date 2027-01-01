/**
 * @file src/features/image-translation/runtime/offscreen/documentFigureRender.ts
 * 文件职责：为文档翻译（PDF 内嵌架构图/流程图/插图）提供原位图文重绘能力，复用图片翻译的 PaddleOCR、不透明控件保边修补与原位排版绘制管线。
 * 主要内容：检测相邻 OCR 行间的深色框线与背景色跃变以阻止跨节点误合段，对保留符号施加像素保护，复用 unified inpainting/pipeline 无损清除源文字并保留圆角框与箭头，复用 layout 字形分解/对齐与 rendering 字号协调、描边抑制及割线排版绘制高清晰译文并输出 PNG 字节与结构化图文行。
 * 模块边界：归属 image-translation feature，供 app 层 document-translation runtime 组装调用；不直接调用翻译网络接口、不访问 PDF.js 或扩展配置。
 */

import {hasDistinctTranslation} from '@/src/core/translation/result';
import type {OcrLine} from '@/src/shared/image/types';
import type {LayoutParagraph} from '../../core/sceneIr';
import {groupSourceBoxesIntoRows, type ImageTextRegion} from '../../paragraphs';
import {analyzePageGlyphs} from '../../layout/pageGlyphDecomposition';
import {inferPageAlignments} from '../../layout/pageAlignment';
import {runUnifiedBackgroundRepairSync} from '../../inpainting/pipeline';
import type {StrokeRepairRegion} from '../../inpainting/strokeRepair';
import {
    formatRgbColor,
    getRgbRelativeLuminance,
    harmonizeParagraphFontSizes,
    resolveImageFontFamily,
    selectContrastingTextColor,
    shouldDrawBackgroundStroke,
} from '../../rendering/harmonization';
import {layoutImageTextSecant} from '../../rendering/typography';
import {recognizeImage} from '../../ocr/ocrRuntime';
import {drawTranslatedImageText, getImageSourceTextStyle} from '../../rendering/rendering';
import {mightNeedRareImageFont, prepareRareImageFont} from '../../rendering/imageTextFont';

export interface DocumentFigureOcrLine {
    text: string;
    bbox: {x0: number; y0: number; x1: number; y1: number};
    confidence?: number;
    vertical?: boolean;
    quarterTurn?: 1 | -1;
}

export interface DocumentFigureGroupedRegion {
    text: string;
    bbox: {x0: number; y0: number; x1: number; y1: number};
    sourceBoxes: Array<{x0: number; y0: number; x1: number; y1: number}>;
    translatable: boolean;
    vertical?: boolean;
    quarterTurn?: 1 | -1;
    textAlign?: 'left' | 'center' | 'right';
    fontSize: number;
}

export interface DocumentFigureRenderedLine {
    sourceText: string;
    translatedText: string;
    bbox: {x0: number; y0: number; x1: number; y1: number};
    skipped?: boolean;
    sourceBoxes?: Array<{x0: number; y0: number; x1: number; y1: number}>;
    fontSize?: number;
    textAlign?: 'left' | 'center' | 'right';
    vertical?: boolean;
    quarterTurn?: 1 | -1;
}

export interface RenderDocumentFigureInput {
    image: string;
    width: number;
    height: number;
    sourceLanguage: string;
    targetLanguage: string;
    groupLines: (
        lines: readonly DocumentFigureOcrLine[],
        hasBarrierBetween: (upper: DocumentFigureOcrLine, lower: DocumentFigureOcrLine) => boolean,
    ) => DocumentFigureGroupedRegion[];
    translateTexts: (texts: readonly string[], signal?: AbortSignal) => Promise<readonly string[]>;
    signal?: AbortSignal;
}

export interface RenderDocumentFigureResult {
    bytes: Uint8Array;
    format: 'png';
    width: number;
    height: number;
    lines: DocumentFigureRenderedLine[];
    unchanged?: boolean;
}

export interface RerenderDocumentFigureInput {
    image: string;
    width: number;
    height: number;
    targetLanguage: string;
    lines: readonly DocumentFigureRenderedLine[];
    signal?: AbortSignal;
}

const FIGURE_IO_TIMEOUT_MS = 30_000;

function loadBitmap(image: string, signal?: AbortSignal): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const element = new Image();
        const cleanup = () => {
            clearTimeout(timeout);
            element.onload = null;
            element.onerror = null;
            signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            cleanup();
            element.src = '';
            reject(signal!.reason);
        };
        const timeout = setTimeout(() => {
            cleanup();
            element.src = '';
            reject(new Error('PDF 插图图像解码超时'));
        }, FIGURE_IO_TIMEOUT_MS);
        signal?.addEventListener('abort', onAbort, {once: true});
        element.onload = () => {cleanup(); resolve(element);};
        element.onerror = () => {cleanup(); element.src = ''; reject(new Error('无法解码 PDF 插图图像'));};
        element.src = image;
    });
}

function encodeCanvasPng(canvas: HTMLCanvasElement, signal?: AbortSignal): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const settle = (callback: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            signal?.removeEventListener('abort', onAbort);
            callback();
        };
        const onAbort = () => settle(() => reject(signal!.reason));
        const timeout = setTimeout(() => settle(() => reject(new Error('编码翻译后的插图图像超时'))), FIGURE_IO_TIMEOUT_MS);
        signal?.addEventListener('abort', onAbort, {once: true});
        canvas.toBlob((blob) => {
            if (settled) return;
            if (!blob) {settle(() => reject(new Error('无法编码翻译后的插图图像'))); return;}
            void blob.arrayBuffer().then(
                buffer => settle(() => resolve(new Uint8Array(buffer))),
                error => settle(() => reject(error)),
            );
        }, 'image/png');
    });
}

function sampleMedianBorderColor(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    bbox: {x0: number; y0: number; x1: number; y1: number},
): [number, number, number] {
    const x0 = Math.max(0, Math.min(width - 1, Math.floor(bbox.x0) - 1));
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(bbox.y0) - 1));
    const x1 = Math.max(x0, Math.min(width - 1, Math.ceil(bbox.x1) + 1));
    const y1 = Math.max(y0, Math.min(height - 1, Math.ceil(bbox.y1) + 1));
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    const push = (x: number, y: number) => {
        const offset = (y * width + x) * 4;
        if (pixels[offset + 3] < 200) return;
        rs.push(pixels[offset]);
        gs.push(pixels[offset + 1]);
        bs.push(pixels[offset + 2]);
    };
    const stepX = Math.max(1, Math.floor((x1 - x0) / 12));
    for (let x = x0; x <= x1; x += stepX) {push(x, y0); push(x, y1);}
    const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
    for (let y = y0; y <= y1; y += stepY) {push(x0, y); push(x1, y);}
    if (!rs.length) return [255, 255, 255];
    rs.sort((a, b) => a - b);
    gs.sort((a, b) => a - b);
    bs.sort((a, b) => a - b);
    const mid = Math.floor(rs.length / 2);
    return [rs[mid], gs[mid], bs[mid]];
}

const FIGURE_OCR_BORDER_PADDING = 10;

interface PaddedFigureOcrInput {
    image: string;
    decodedImage: HTMLImageElement;
    width: number;
    height: number;
    padding: number;
    dispose(): void;
}

/** 在送入 PaddleOCR 前为插图四周补白边，直接移交内存画布跳过主线程 PNG 编码与二次解码。 */
function preparePaddedFigureOcrInput(
    bitmap: HTMLImageElement,
    width: number,
    height: number,
    fallbackImage: string,
): PaddedFigureOcrInput {
    const pad = FIGURE_OCR_BORDER_PADDING;
    const padCanvas = document.createElement('canvas');
    const paddedWidth = width + pad * 2;
    const paddedHeight = height + pad * 2;
    padCanvas.width = paddedWidth;
    padCanvas.height = paddedHeight;
    const padCtx = padCanvas.getContext('2d');
    if (!padCtx) {
        padCanvas.width = 0;
        padCanvas.height = 0;
        return {image: fallbackImage, decodedImage: bitmap, width, height, padding: 0, dispose: () => undefined};
    }
    try {
        padCtx.fillStyle = '#ffffff';
        padCtx.fillRect(0, 0, paddedWidth, paddedHeight);
        padCtx.drawImage(bitmap, pad, pad, width, height);
        return {
            image: '',
            decodedImage: padCanvas as unknown as HTMLImageElement,
            width: paddedWidth,
            height: paddedHeight,
            padding: pad,
            dispose: () => {
                padCanvas.width = 0;
                padCanvas.height = 0;
            },
        };
    } catch {
        padCanvas.width = 0;
        padCanvas.height = 0;
        return {image: fallbackImage, decodedImage: bitmap, width, height, padding: 0, dispose: () => undefined};
    }
}

function restorePaddedBox(
    box: OcrLine['bbox'],
    width: number,
    height: number,
    padding: number,
): OcrLine['bbox'] | undefined {
    const x0 = Math.max(0, Math.min(width, box.x0 - padding));
    const y0 = Math.max(0, Math.min(height, box.y0 - padding));
    const x1 = Math.max(0, Math.min(width, box.x1 - padding));
    const y1 = Math.max(0, Math.min(height, box.y1 - padding));
    return x1 > x0 && y1 > y0 ? {x0, y0, x1, y1} : undefined;
}

/**
 * 检测两条相邻 OCR 行之间是否存在架构图方框边框（横向或纵向）或明显背景色切换（如紫色框与绿色框之间），
 * 存在时返回 true 以阻止将不同节点文字误合并为同一段。
 */
export function hasDiagramVisualBarrier(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    upper: DocumentFigureOcrLine,
    lower: DocumentFigureOcrLine,
): boolean {
    const bgA = sampleMedianBorderColor(pixels, width, height, upper.bbox);
    const bgB = sampleMedianBorderColor(pixels, width, height, lower.bbox);
    const colorDiff = Math.abs(bgA[0] - bgB[0]) + Math.abs(bgA[1] - bgB[1]) + Math.abs(bgA[2] - bgB[2]);
    if (colorDiff >= 48) return true;

    const meanBg = [(bgA[0] + bgB[0]) / 2, (bgA[1] + bgB[1]) / 2, (bgA[2] + bgB[2]) / 2];

    // 同行左右相邻：检测水平缝隙中的竖向边框线或箭头线。
    const yTop = Math.max(0, Math.floor(Math.max(upper.bbox.y0, lower.bbox.y0)));
    const yBot = Math.min(height - 1, Math.ceil(Math.min(upper.bbox.y1, lower.bbox.y1)));
    const [leftBox, rightBox] = upper.bbox.x0 <= lower.bbox.x0 ? [upper.bbox, lower.bbox] : [lower.bbox, upper.bbox];
    const gapLeft = Math.max(0, Math.floor(leftBox.x1));
    const gapRight = Math.min(width - 1, Math.ceil(rightBox.x0));
    if (yBot - yTop >= 6 && gapRight - gapLeft >= 2 && leftBox.x1 <= rightBox.x0) {
        const spanY = yBot - yTop + 1;
        for (let x = gapLeft; x <= gapRight; x += 1) {
            let darkOrBorderCount = 0;
            for (let y = yTop; y <= yBot; y += 1) {
                const offset = (y * width + x) * 4;
                const diff = Math.abs(pixels[offset] - meanBg[0])
                    + Math.abs(pixels[offset + 1] - meanBg[1])
                    + Math.abs(pixels[offset + 2] - meanBg[2]);
                if (diff >= 90) darkOrBorderCount += 1;
            }
            if (darkOrBorderCount >= spanY * 0.45) return true;
        }
        return false;
    }

    // 上下相邻：检测垂直缝隙中的横向实线或虚线边框。
    const left = Math.max(0, Math.floor(Math.max(upper.bbox.x0, lower.bbox.x0)));
    const right = Math.min(width - 1, Math.ceil(Math.min(upper.bbox.x1, lower.bbox.x1)));
    const top = Math.max(0, Math.floor(upper.bbox.y1));
    const bottom = Math.min(height - 1, Math.ceil(lower.bbox.y0));
    if (right - left < 6 || bottom - top < 2) return false;

    const span = right - left + 1;
    for (let y = top; y <= bottom; y += 1) {
        let darkOrBorderCount = 0;
        for (let x = left; x <= right; x += 1) {
            const offset = (y * width + x) * 4;
            const diff = Math.abs(pixels[offset] - meanBg[0])
                + Math.abs(pixels[offset + 1] - meanBg[1])
                + Math.abs(pixels[offset + 2] - meanBg[2]);
            if (diff >= 90) darkOrBorderCount += 1;
        }
        if (darkOrBorderCount >= span * 0.45) return true;
    }
    return false;
}

/** 扫描图框内部同底色安全横向扩展范围：采样 5 层 Y 高度避开圆角/菱形边角，并将同行兄弟扩展限制在中点之前以防译文重叠。 */
function expandDiagramDrawBox(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    bbox: OcrLine['bbox'],
    bg: readonly [number, number, number],
    protectedBoxes: readonly OcrLine['bbox'][],
    allEntries: readonly PaintFigureRegionEntry[],
    selfEntry: PaintFigureRegionEntry,
): OcrLine['bbox'] {
    const boxH = Math.max(1, bbox.y1 - bbox.y0);
    const clampY = (value: number) => Math.max(0, Math.min(height - 1, Math.round(value)));
    const sampleYs = [
        clampY(bbox.y0 + 1),
        clampY(bbox.y0 + boxH * 0.25),
        clampY(bbox.y0 + boxH * 0.5),
        clampY(bbox.y0 + boxH * 0.75),
        clampY(bbox.y1 - 1),
    ];
    const isInterior = (x: number): boolean => {
        for (const y of sampleYs) {
            const offset = (y * width + x) * 4;
            const diff = Math.abs(pixels[offset] - bg[0]) + Math.abs(pixels[offset + 1] - bg[1]) + Math.abs(pixels[offset + 2] - bg[2]);
            if (diff >= 42) return false;
        }
        return true;
    };
    const maxExpand = Math.max(8, Math.round((bbox.x1 - bbox.x0) * 0.5));
    const x0 = Math.max(0, Math.floor(bbox.x0));
    const x1 = Math.min(width, Math.ceil(bbox.x1));
    let leftRoom = 0;
    for (let x = x0 - 1; x >= Math.max(0, x0 - maxExpand); x -= 1) {
        if (!isInterior(x)) break;
        leftRoom += 1;
    }
    let rightRoom = 0;
    for (let x = x1; x < Math.min(width, x1 + maxExpand); x += 1) {
        if (!isInterior(x)) break;
        rightRoom += 1;
    }
    // 留出 3px 内边距，避免译文紧贴圆角边框线。
    const padLeft = Math.max(0, leftRoom - 3);
    const padRight = Math.max(0, rightRoom - 3);
    let nextX0 = x0 - padLeft;
    let nextX1 = x1 + padRight;
    for (const other of protectedBoxes) {
        if (other.y1 <= bbox.y0 - 2 || other.y0 >= bbox.y1 + 2) continue;
        if (other.x1 <= bbox.x0 && other.x1 + 3 > nextX0) nextX0 = Math.min(x0, other.x1 + 3);
        if (other.x0 >= bbox.x1 && other.x0 - 3 < nextX1) nextX1 = Math.max(x1, other.x0 - 3);
    }
    for (const other of allEntries) {
        if (other === selfEntry) continue;
        const sibling = other.original.bbox;
        if (sibling.y1 <= bbox.y0 - 2 || sibling.y0 >= bbox.y1 + 2) continue;
        if (sibling.x1 <= bbox.x0) {
            nextX0 = Math.max(nextX0, Math.min(x0, Math.ceil((sibling.x1 + bbox.x0) / 2) + 2));
        }
        if (sibling.x0 >= bbox.x1) {
            nextX1 = Math.min(nextX1, Math.max(x1, Math.floor((bbox.x1 + sibling.x0) / 2) - 2));
        }
    }
    return {x0: nextX0, y0: bbox.y0, x1: nextX1, y1: bbox.y1};
}

/** 为待擦除区域生成清字蒙版夹紧框，确保 inpaintTextRegions 的扩边不会侵蚀保留符号、数字刻度或邻近图框文字。 */
function buildRegionMaskClamp(
    sources: readonly OcrLine['bbox'][],
    width: number,
    height: number,
    protectedBoxes: readonly OcrLine['bbox'][],
    allEntries: readonly PaintFigureRegionEntry[],
    selfEntry: PaintFigureRegionEntry,
): OcrLine['bbox'] | undefined {
    const raw = sources.reduce<OcrLine['bbox']>((acc, box) => ({
        x0: Math.min(acc.x0, box.x0),
        y0: Math.min(acc.y0, box.y0),
        x1: Math.max(acc.x1, box.x1),
        y1: Math.max(acc.y1, box.y1),
    }), {...sources[0]});
    let x0 = 0;
    let y0 = 0;
    let x1 = width;
    let y1 = height;
    const clampAgainst = (obstacle: OcrLine['bbox'], useMidpoint: boolean) => {
        if (raw.y0 < obstacle.y1 + 4 && raw.y1 > obstacle.y0 - 4) {
            if (raw.x1 <= obstacle.x0) {
                const limit = useMidpoint ? Math.floor((raw.x1 + obstacle.x0) / 2) : Math.floor(obstacle.x0) - 2;
                x1 = Math.min(x1, Math.max(raw.x1, limit));
            }
            if (raw.x0 >= obstacle.x1) {
                const limit = useMidpoint ? Math.ceil((obstacle.x1 + raw.x0) / 2) : Math.ceil(obstacle.x1) + 2;
                x0 = Math.max(x0, Math.min(raw.x0, limit));
            }
        }
        if (raw.x0 < obstacle.x1 + 4 && raw.x1 > obstacle.x0 - 4) {
            if (raw.y1 <= obstacle.y0) {
                const limit = useMidpoint ? Math.floor((raw.y1 + obstacle.y0) / 2) : Math.floor(obstacle.y0) - 2;
                y1 = Math.min(y1, Math.max(raw.y1, limit));
            }
            if (raw.y0 >= obstacle.y1) {
                const limit = useMidpoint ? Math.ceil((obstacle.y1 + raw.y0) / 2) : Math.ceil(obstacle.y1) + 2;
                y0 = Math.max(y0, Math.min(raw.y0, limit));
            }
        }
    };
    for (const box of protectedBoxes) clampAgainst(box, false);
    for (const other of allEntries) {
        if (other === selfEntry) continue;
        for (const box of other.original.sourceBoxes!) clampAgainst(box, true);
    }
    return x0 > 0 || y0 > 0 || x1 < width || y1 < height ? {x0, y0, x1, y1} : undefined;
}

function getFigureLinePitch(region: ImageTextRegion): number | undefined {
    const sources = region.sourceBoxes;
    if (!sources || sources.length < 2 || region.vertical || region.quarterTurn) return undefined;
    const rows = groupSourceBoxesIntoRows(sources);
    if (rows.length < 2) return undefined;
    const pitches: number[] = [];
    for (let i = 1; i < rows.length; i += 1) {
        const delta = rows[i].y0 - rows[i - 1].y0;
        if (Number.isFinite(delta) && delta > 0) pitches.push(delta);
    }
    if (!pitches.length) return undefined;
    pitches.sort((a, b) => a - b);
    return pitches[pitches.length >> 1];
}

function buildLineMetadata(region: {
    sourceBoxes?: readonly OcrLine['bbox'][];
    fontSize?: number;
    textAlign?: 'left' | 'center' | 'right';
    vertical?: boolean;
    quarterTurn?: 1 | -1;
}): Pick<DocumentFigureRenderedLine, 'sourceBoxes' | 'fontSize' | 'textAlign' | 'vertical' | 'quarterTurn'> {
    return {
        ...(region.sourceBoxes?.length ? {sourceBoxes: region.sourceBoxes.map(box => ({...box}))} : {}),
        ...(typeof region.fontSize === 'number' && Number.isFinite(region.fontSize) && region.fontSize > 0 ? {fontSize: region.fontSize} : {}),
        ...(region.textAlign ? {textAlign: region.textAlign} : {}),
        ...(region.vertical ? {vertical: true} : {}),
        ...(region.quarterTurn ? {quarterTurn: region.quarterTurn} : {}),
    };
}

function clampBoxToLimit(box: OcrLine['bbox'], limit: OcrLine['bbox'] | undefined): OcrLine['bbox'] | undefined {
    if (!limit) return box;
    const x0 = Math.max(box.x0, limit.x0);
    const y0 = Math.max(box.y0, limit.y0);
    const x1 = Math.min(box.x1, limit.x1);
    const y1 = Math.min(box.y1, limit.y1);
    return x1 > x0 && y1 > y0 ? {x0, y0, x1, y1} : undefined;
}

interface PaintFigureRegionEntry {
    original: ImageTextRegion;
    translated: ImageTextRegion;
}

async function paintDocumentFigureRegions(
    canvas: HTMLCanvasElement,
    context: CanvasRenderingContext2D,
    sourcePixels: ImageData,
    width: number,
    height: number,
    regionsToPaint: readonly PaintFigureRegionEntry[],
    protectedBoxes: readonly OcrLine['bbox'][],
    resultLines: DocumentFigureRenderedLine[],
    signal?: AbortSignal,
): Promise<RenderDocumentFigureResult> {
    if (!regionsToPaint.length) {
        return {bytes: new Uint8Array(), format: 'png', width, height, lines: resultLines, unchanged: true};
    }

    if (regionsToPaint.some(entry => mightNeedRareImageFont(entry.translated.text))) {
        await prepareRareImageFont(signal);
        signal?.throwIfAborted();
    }

    const expandedBounds = new Map<ImageTextRegion, OcrLine['bbox']>();
    const maskClamps = new Map<ImageTextRegion, OcrLine['bbox']>();
    for (const entry of regionsToPaint) {
        if (entry.original.vertical || entry.original.quarterTurn) {
            expandedBounds.set(entry.original, {...entry.original.bbox});
        } else {
            const bg = sampleMedianBorderColor(sourcePixels.data, width, height, entry.original.bbox);
            expandedBounds.set(
                entry.original,
                expandDiagramDrawBox(sourcePixels.data, width, height, entry.original.bbox, bg, protectedBoxes, regionsToPaint, entry),
            );
        }
        const clamp = buildRegionMaskClamp(entry.original.sourceBoxes!, width, height, protectedBoxes, regionsToPaint, entry);
        if (clamp) maskClamps.set(entry.translated, clamp);
    }

    const glyphAnalysis = analyzePageGlyphs(
        sourcePixels.data,
        width,
        height,
        regionsToPaint.map(entry => ({
            text: entry.original.text,
            bbox: entry.original.bbox,
            ...(entry.original.vertical ? {vertical: true} : {}),
            ...(entry.original.quarterTurn ? {quarterTurn: true} : {}),
        })),
        {includeStrokeMasks: true},
    );

    const paragraphs: LayoutParagraph[] = regionsToPaint.map((entry, idx) => {
        const glyph = glyphAnalysis.lines[idx];
        const sourceBoxes = entry.original.sourceBoxes!;
        const pitch = getFigureLinePitch(entry.original) ?? 0;
        return {
            id: idx,
            text: entry.original.text,
            bbox: entry.original.bbox,
            rawBox: entry.original.bbox,
            lineIds: [glyph.id],
            sourceBoxes,
            primaryBg: glyph.primaryBg,
            ...(glyph.secondaryBg ? {secondaryBg: glyph.secondaryBg} : {}),
            inkColor: glyph.inkColor,
            xHeight: glyph.xHeight,
            capHeight: Math.max(1, glyph.capBand[1] - glyph.capBand[0]),
            baselinePitch: pitch,
            fontWeight: glyph.fontWeight,
            fontStyle: glyph.fontStyle,
            align: entry.original.textAlign ?? 'center',
            columnId: 0,
        };
    });

    const inferredAlignments = inferPageAlignments({
        width,
        height,
        lines: glyphAnalysis.lines,
        paragraphs,
        columns: [],
    });

    const fontSizes = harmonizeParagraphFontSizes(regionsToPaint.map((entry, idx) => {
        const glyph = glyphAnalysis.lines[idx];
        const style = getImageSourceTextStyle(context, entry.original);
        const bounds = expandedBounds.get(entry.original)!;
        const rowCount = Math.max(1, entry.original.sourceBoxes!.length);
        const eligible = !entry.original.vertical && !entry.original.quarterTurn && rowCount === 1;
        let effectiveFontSize = Number.isFinite(style.fontSize) && style.fontSize > 0
            ? style.fontSize
            : Math.max(8, entry.original.bbox.y1 - entry.original.bbox.y0);
        if (eligible) {
            const contentWidth = Math.max(1, bounds.x1 - bounds.x0 - 4);
            const fontFamily = resolveImageFontFamily(glyph.fontStyle);
            context.save();
            try {
                context.font = `${glyph.fontWeight} ${effectiveFontSize}px ${fontFamily}`;
                const measured = context.measureText(entry.translated.text).width;
                if (Number.isFinite(measured) && measured > contentWidth) {
                    effectiveFontSize = effectiveFontSize * (contentWidth / measured);
                }
            } finally {
                context.restore();
            }
        }
        const pitch = getFigureLinePitch(entry.original);
        return {
            id: idx,
            bbox: entry.original.bbox,
            columnId: 0,
            rowCount,
            xHeight: glyph.xHeight,
            baselinePitch: pitch,
            fontStyle: glyph.fontStyle,
            fontWeight: glyph.fontWeight,
            estimatedFontSize: effectiveFontSize,
            preserveSource: Boolean(entry.original.vertical || entry.original.quarterTurn),
        };
    }));

    const repairRegions: StrokeRepairRegion[] = [
        ...regionsToPaint.map((entry, idx) => {
            const clamp = maskClamps.get(entry.translated);
            const rawSources = entry.original.sourceBoxes!;
            const clampedSources = rawSources.flatMap(box => {
                const next = clampBoxToLimit(box, clamp);
                return next ? [next] : [];
            });
            const sources = clampedSources.length ? clampedSources : rawSources;
            const glyph = glyphAnalysis.lines[idx];
            const canReuseMask = !clamp && rawSources.length === 1 && glyph.strokeMask !== undefined;
            return {
                bbox: clampBoxToLimit(entry.original.bbox, clamp) ?? entry.original.bbox,
                sourceBoxes: sources,
                ...(canReuseMask ? {strokeMask: glyph.strokeMask, strokeMaskBox: glyph.strokeMaskBox} : {}),
            };
        }),
        ...protectedBoxes.map(box => ({
            bbox: box,
            sourceBoxes: [box],
            preserveSource: true,
        })),
    ];

    const repaired = runUnifiedBackgroundRepairSync(
        sourcePixels.data,
        width,
        height,
        repairRegions,
        {inPlace: true, isOpaquePage: glyphAnalysis.isOpaquePage},
    );
    if (repaired.modifiedBoxes.length) {
        let dx0 = width;
        let dy0 = height;
        let dx1 = 0;
        let dy1 = 0;
        for (const box of repaired.modifiedBoxes) {
            const bh = Math.max(1, box.y1 - box.y0);
            const reachX = Math.min(10, Math.max(4, Math.round(bh * 0.18)));
            const reachY = Math.min(18, Math.max(5, Math.round(bh * 0.32)));
            dx0 = Math.min(dx0, Math.max(0, Math.floor(box.x0) - reachX));
            dy0 = Math.min(dy0, Math.max(0, Math.floor(box.y0) - reachY));
            dx1 = Math.max(dx1, Math.min(width, Math.ceil(box.x1) + reachX));
            dy1 = Math.max(dy1, Math.min(height, Math.ceil(box.y1) + reachY));
        }
        if ((dx1 - dx0) * (dy1 - dy0) < width * height * 0.5) {
            context.putImageData(sourcePixels, 0, 0, dx0, dy0, dx1 - dx0, dy1 - dy0);
        } else {
            context.putImageData(sourcePixels, 0, 0);
        }
    } else {
        context.putImageData(sourcePixels, 0, 0);
    }

    const classifyRegion = (sources: readonly OcrLine['bbox'][], hasSecondaryBg: boolean): 'solid' | 'highlight-segments' | 'textured' => {
        let kind: 'solid' | 'highlight-segments' | 'textured' = hasSecondaryBg ? 'highlight-segments' : 'solid';
        for (const item of repaired.classifications) {
            const matches = sources.some(box =>
                item.box.x0 < box.x1 && item.box.x1 > box.x0 && item.box.y0 < box.y1 && item.box.y1 > box.y0);
            if (!matches) continue;
            if (item.kind === 'textured') return 'textured';
            if (item.kind === 'highlight-segments') kind = 'highlight-segments';
        }
        return kind;
    };

    for (let idx = 0; idx < regionsToPaint.length; idx += 1) {
        signal?.throwIfAborted();
        const entry = regionsToPaint[idx];
        const glyph = glyphAnalysis.lines[idx];
        const bounds = expandedBounds.get(entry.original)!;
        const boxWidth = Math.max(1, bounds.x1 - bounds.x0);
        const boxHeight = Math.max(1, bounds.y1 - bounds.y0);
        const maxFontSize = fontSizes.get(idx)!;
        const bgColor = formatRgbColor(glyph.primaryBg);
        const align = entry.original.vertical
            ? 'center'
            : entry.original.textAlign ?? inferredAlignments.get(idx)!;
        const backgroundKind = classifyRegion(entry.original.sourceBoxes!, Boolean(glyph.secondaryBg));
        const preferredLineHeight = getFigureLinePitch(entry.original);

        if (entry.original.vertical || entry.original.quarterTurn) {
            const style = getImageSourceTextStyle(context, entry.original);
            const extraArgs: [preferredLineHeight?: number, vertical?: boolean, fontWeight?: 400 | 600 | 700] = glyph.fontWeight !== 400
                ? [preferredLineHeight, entry.original.vertical, glyph.fontWeight]
                : [preferredLineHeight, entry.original.vertical];
            drawTranslatedImageText(
                context,
                entry.translated.text,
                bounds.x0,
                bounds.y0,
                boxWidth,
                boxHeight,
                bgColor,
                maxFontSize,
                align,
                undefined,
                selectContrastingTextColor(glyph.primaryBg, glyph.inkColor),
                undefined,
                style.inkBounds,
                style.orientation,
                undefined,
                ...extraArgs,
            );
            continue;
        }

        const fontFamily = resolveImageFontFamily(glyph.fontStyle);
        const isBodyText = entry.original.sourceBoxes!.length >= 2 || entry.translated.text.length >= 24;
        const layout = layoutImageTextSecant(context, {
            text: entry.translated.text,
            width: boxWidth,
            height: boxHeight,
            maxFontSize,
            fontFamily,
            fontWeight: glyph.fontWeight,
            isBodyText,
            sourceLinePitch: preferredLineHeight,
        });
        const {lines, fontSize, lineHeight} = layout;
        const color = selectContrastingTextColor(glyph.primaryBg, glyph.inkColor);
        const drawStroke = shouldDrawBackgroundStroke({
            backgroundKind,
            inkRgb: glyph.inkColor,
            backgroundRgb: glyph.primaryBg,
            secondaryBackgroundRgb: glyph.secondaryBg,
        });

        context.save();
        try {
            context.beginPath();
            context.rect(bounds.x0, bounds.y0, boxWidth, boxHeight);
            context.clip();
            context.font = `${glyph.fontWeight} ${fontSize}px ${fontFamily}`;
            context.textAlign = align;
            context.textBaseline = 'middle';
            const anchorX = align === 'left'
                ? bounds.x0
                : align === 'right'
                    ? bounds.x1
                    : bounds.x0 + boxWidth * 0.5;
            const startY = bounds.y0 + (boxHeight - lineHeight * lines.length) * 0.5 + lineHeight * 0.5;
            if (drawStroke) {
                const isLightText = color === '#ffffff'
                    || (color === formatRgbColor(glyph.inkColor) && getRgbRelativeLuminance(glyph.inkColor) > 0.45);
                context.strokeStyle = isLightText ? '#111827' : '#ffffff';
                context.lineWidth = Math.max(0.35, fontSize * 0.04);
                context.lineJoin = 'round';
                for (let i = 0; i < lines.length; i += 1) {
                    context.strokeText(lines[i], anchorX, startY + i * lineHeight);
                }
            }
            context.fillStyle = color;
            for (let i = 0; i < lines.length; i += 1) {
                context.fillText(lines[i], anchorX, startY + i * lineHeight);
            }
        } finally {
            context.restore();
        }
    }

    signal?.throwIfAborted();
    const bytes = await encodeCanvasPng(canvas, signal);
    return {bytes, format: 'png', width, height, lines: resultLines};
}

/** 识别 PDF 裁切插图、翻译其中的图表节点文字、原位擦除并高清重绘译文。 */
export async function renderTranslatedDocumentFigure(
    input: RenderDocumentFigureInput,
): Promise<RenderDocumentFigureResult> {
    input.signal?.throwIfAborted();
    const bitmap = await loadBitmap(input.image, input.signal);
    const canvas = document.createElement('canvas');
    try {
        const width = bitmap.naturalWidth || input.width;
        const height = bitmap.naturalHeight || input.height;
        canvas.width = width;
        canvas.height = height;
        if (input.targetLanguage) canvas.lang = input.targetLanguage;
        const context = canvas.getContext('2d', {willReadFrequently: true});
        if (!context) throw new Error('浏览器 Canvas 初始化失败');
        context.drawImage(bitmap, 0, 0, width, height);
        const sourcePixels = context.getImageData(0, 0, width, height);
        input.signal?.throwIfAborted();

        const padded = preparePaddedFigureOcrInput(bitmap, width, height, input.image);
        let recognized;
        try {
            recognized = await recognizeImage(padded.image, input.sourceLanguage, input.signal, {
                profile: 'image',
                useCache: false,
                decodedImage: padded.decodedImage,
                dimensions: {width: padded.width, height: padded.height},
                includeMangaNumericConfidence: true,
            });
        } finally {
            padded.dispose();
        }
        input.signal?.throwIfAborted();

        const guardProtectedBoxes: OcrLine['bbox'][] = [];
        const rawLines: DocumentFigureOcrLine[] = [];
        for (const line of recognized) {
            const bbox = restorePaddedBox(line.bbox, width, height, padded.padding);
            if (!bbox) continue;
            if (line.guardOnly) {
                const sources = line.sourceBoxes?.length
                    ? line.sourceBoxes
                        .map(box => restorePaddedBox(box, width, height, padded.padding))
                        .filter((box): box is OcrLine['bbox'] => box !== undefined)
                    : [bbox];
                guardProtectedBoxes.push(...(sources.length ? sources : [bbox]));
                continue;
            }
            if (!line.text.trim()) continue;
            const quarterTurn = (line as {quarterTurn?: 1 | -1}).quarterTurn;
            rawLines.push({
                text: line.text,
                bbox,
                ...(line.vertical ? {vertical: true} : {}),
                ...(quarterTurn ? {quarterTurn} : {}),
            });
        }

        if (!rawLines.length) {
            return {bytes: new Uint8Array(), format: 'png', width, height, lines: [], unchanged: true};
        }

        const grouped = input.groupLines(rawLines, (upper, lower) =>
            hasDiagramVisualBarrier(sourcePixels.data, width, height, upper, lower));
        const translatableIndexes = grouped
            .map((region, index) => (region.translatable ? index : -1))
            .filter(index => index >= 0);

        if (!translatableIndexes.length) {
            return {
                bytes: new Uint8Array(),
                format: 'png',
                width,
                height,
                lines: grouped.map(region => ({
                    sourceText: region.text,
                    translatedText: region.text,
                    bbox: {...region.bbox},
                    skipped: true,
                    ...buildLineMetadata(region),
                })),
                unchanged: true,
            };
        }

        const sourceTexts = translatableIndexes.map(index => grouped[index].text);
        const translatedTexts = await input.translateTexts(sourceTexts, input.signal);
        input.signal?.throwIfAborted();

        const regionsToPaint: PaintFigureRegionEntry[] = [];
        const protectedBoxes: OcrLine['bbox'][] = [...guardProtectedBoxes];
        const resultLines: DocumentFigureRenderedLine[] = grouped.map(region => ({
            sourceText: region.text,
            translatedText: region.text,
            bbox: {...region.bbox},
            skipped: true,
            ...buildLineMetadata(region),
        }));

        grouped.forEach((region) => {
            if (!region.translatable) {
                protectedBoxes.push(...region.sourceBoxes);
            }
        });

        translatableIndexes.forEach((groupIndex, pos) => {
            const region = grouped[groupIndex];
            const translatedText = (translatedTexts[pos] ?? '').trim();
            if (!hasDistinctTranslation(region.text, translatedText)) {
                protectedBoxes.push(...region.sourceBoxes);
                return;
            }
            const baseRegion: ImageTextRegion = {
                text: region.text,
                bbox: {...region.bbox},
                sourceBoxes: region.sourceBoxes.map(box => ({...box})),
                fontSize: region.fontSize,
                textAlign: region.textAlign,
                ...(region.vertical ? {vertical: true} : {}),
                ...(region.quarterTurn ? {quarterTurn: region.quarterTurn} : {}),
            };
            const translatedRegion: ImageTextRegion = {...baseRegion, text: translatedText};
            regionsToPaint.push({original: baseRegion, translated: translatedRegion});
            resultLines[groupIndex] = {
                sourceText: region.text,
                translatedText,
                bbox: {...region.bbox},
                ...buildLineMetadata(region),
            };
        });

        return await paintDocumentFigureRegions(
            canvas,
            context,
            sourcePixels,
            width,
            height,
            regionsToPaint,
            protectedBoxes,
            resultLines,
            input.signal,
        );
    } finally {
        bitmap.src = '';
        canvas.width = 0;
        canvas.height = 0;
    }
}

/** 跳过 OCR 与翻译请求，直接依据用户校订后的图文行从原始插图底图局部原位重绘高清译图。 */
export async function rerenderDocumentFigureLines(
    input: RerenderDocumentFigureInput,
): Promise<RenderDocumentFigureResult> {
    input.signal?.throwIfAborted();
    const bitmap = await loadBitmap(input.image, input.signal);
    const canvas = document.createElement('canvas');
    try {
        const width = bitmap.naturalWidth || input.width;
        const height = bitmap.naturalHeight || input.height;
        canvas.width = width;
        canvas.height = height;
        if (input.targetLanguage) canvas.lang = input.targetLanguage;
        const context = canvas.getContext('2d', {willReadFrequently: true});
        if (!context) throw new Error('浏览器 Canvas 初始化失败');
        context.drawImage(bitmap, 0, 0, width, height);
        const sourcePixels = context.getImageData(0, 0, width, height);
        input.signal?.throwIfAborted();

        const regionsToPaint: PaintFigureRegionEntry[] = [];
        const protectedBoxes: OcrLine['bbox'][] = [];
        const resultLines: DocumentFigureRenderedLine[] = [];

        for (const line of input.lines) {
            const bbox = {...line.bbox};
            const sourceBoxes = line.sourceBoxes?.length ? line.sourceBoxes.map(box => ({...box})) : [bbox];
            const metadata = buildLineMetadata(line);
            const translatedText = line.translatedText.trim();
            if (line.skipped || !hasDistinctTranslation(line.sourceText, translatedText)) {
                protectedBoxes.push(...sourceBoxes);
                resultLines.push({
                    sourceText: line.sourceText,
                    translatedText: line.skipped ? line.translatedText : line.sourceText,
                    bbox,
                    skipped: true,
                    ...metadata,
                });
                continue;
            }
            const fontSize = typeof line.fontSize === 'number' && Number.isFinite(line.fontSize) && line.fontSize > 0
                ? line.fontSize
                : Math.max(8, bbox.y1 - bbox.y0);
            const baseRegion: ImageTextRegion = {
                text: line.sourceText,
                bbox,
                sourceBoxes,
                fontSize,
                ...(line.textAlign ? {textAlign: line.textAlign} : {}),
                ...(line.vertical ? {vertical: true} : {}),
                ...(line.quarterTurn ? {quarterTurn: line.quarterTurn} : {}),
            };
            regionsToPaint.push({
                original: baseRegion,
                translated: {...baseRegion, text: translatedText},
            });
            resultLines.push({
                sourceText: line.sourceText,
                translatedText,
                bbox,
                ...metadata,
            });
        }

        return await paintDocumentFigureRegions(
            canvas,
            context,
            sourcePixels,
            width,
            height,
            regionsToPaint,
            protectedBoxes,
            resultLines,
            input.signal,
        );
    } finally {
        bitmap.src = '';
        canvas.width = 0;
        canvas.height = 0;
    }
}
