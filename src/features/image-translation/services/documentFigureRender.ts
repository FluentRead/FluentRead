/**
 * @file src/features/image-translation/services/documentFigureRender.ts
 * 文件职责：为文档翻译（PDF 内嵌架构图/流程图/插图）提供原位图文重绘能力，复用图片翻译的 PaddleOCR、不透明控件保边修补与原位排版绘制管线。
 * 主要内容：检测相邻 OCR 行间的深色框线与背景色跃变以阻止跨节点误合段，对保留符号施加像素保护，用 inpaintTextRegions 无损清除源文字并保留圆角框与箭头，按同级字号协调与居中对齐绘制高清晰译文并输出 PNG 字节与结构化图文行。
 * 模块边界：归属 image-translation feature，供 app 层 document-translation runtime 组装调用；不直接调用翻译网络接口、不访问 PDF.js 或扩展配置。
 */

import {hasDistinctTranslation} from '@/src/core/translation/result';
import type {OcrLine} from '@/src/shared/image/types';
import type {ImageTextRegion} from '../paragraphs';
import {recognizeImage} from './ocrRuntime';
import {inpaintTextRegions} from './inpainting';
import {observeImageSourceAppearances} from './sourceAppearance';
import {
    drawTranslatedImageText,
    getImageSourceTextStyle,
    getImageTextBackgroundColor,
    harmonizeImageSiblingFontSizes,
} from './rendering';
import {IMAGE_TEXT_FONT, mightNeedRareImageFont, prepareRareImageFont} from './imageTextFont';
import {detectImageSingleLineAlignment} from './sourceAlignment';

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

function loadBitmap(image: string, signal?: AbortSignal): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const element = new Image();
        const cleanup = () => {
            element.onload = null;
            element.onerror = null;
            signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            cleanup();
            element.src = '';
            reject(signal!.reason);
        };
        signal?.addEventListener('abort', onAbort, {once: true});
        element.onload = () => {cleanup(); resolve(element);};
        element.onerror = () => {cleanup(); element.src = ''; reject(new Error('无法解码 PDF 插图图像'));};
        element.src = image;
    });
}

function encodeCanvasPng(canvas: HTMLCanvasElement, signal?: AbortSignal): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (signal?.aborted) {reject(signal.reason); return;}
            if (!blob) {reject(new Error('无法编码翻译后的插图图像')); return;}
            void blob.arrayBuffer().then(buffer => resolve(new Uint8Array(buffer)), reject);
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

/**
 * 检测两条相邻 OCR 行之间是否存在架构图方框边框或明显背景色切换（如紫色框与绿色框之间），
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

    const left = Math.max(0, Math.floor(Math.max(upper.bbox.x0, lower.bbox.x0)));
    const right = Math.min(width - 1, Math.ceil(Math.min(upper.bbox.x1, lower.bbox.x1)));
    const top = Math.max(0, Math.floor(upper.bbox.y1));
    const bottom = Math.min(height - 1, Math.ceil(lower.bbox.y0));
    if (right - left < 6 || bottom - top < 2) return false;

    const span = right - left + 1;
    const meanBg = [(bgA[0] + bgB[0]) / 2, (bgA[1] + bgB[1]) / 2, (bgA[2] + bgB[2]) / 2];
    for (let y = top; y <= bottom; y += 1) {
        let darkOrBorderCount = 0;
        for (let x = left; x <= right; x += 1) {
            const offset = (y * width + x) * 4;
            const diff = Math.abs(pixels[offset] - meanBg[0])
                + Math.abs(pixels[offset + 1] - meanBg[1])
                + Math.abs(pixels[offset + 2] - meanBg[2]);
            if (diff >= 90) darkOrBorderCount += 1;
        }
        if (darkOrBorderCount >= span * 0.55) return true;
    }
    return false;
}

/** 扫描图框内部同底色安全横向扩展范围，使中文译文在圆角方框内居中排布而不撞边框。 */
function expandDiagramDrawBox(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    bbox: OcrLine['bbox'],
    bg: readonly [number, number, number],
    protectedBoxes: readonly OcrLine['bbox'][],
): OcrLine['bbox'] {
    const midY = Math.max(0, Math.min(height - 1, Math.round((bbox.y0 + bbox.y1) / 2)));
    const topY = Math.max(0, Math.min(height - 1, Math.round(bbox.y0 + (bbox.y1 - bbox.y0) * 0.25)));
    const botY = Math.max(0, Math.min(height - 1, Math.round(bbox.y1 - (bbox.y1 - bbox.y0) * 0.25)));
    const isInterior = (x: number): boolean => {
        for (const y of [topY, midY, botY]) {
            const offset = (y * width + x) * 4;
            const diff = Math.abs(pixels[offset] - bg[0]) + Math.abs(pixels[offset + 1] - bg[1]) + Math.abs(pixels[offset + 2] - bg[2]);
            if (diff >= 42) return false;
        }
        return true;
    };
    const maxExpand = Math.max(8, Math.round((bbox.x1 - bbox.x0) * 0.5));
    let x0 = Math.max(0, Math.floor(bbox.x0));
    let x1 = Math.min(width, Math.ceil(bbox.x1));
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
    return {x0: nextX0, y0: bbox.y0, x1: nextX1, y1: bbox.y1};
}

/** 仅向同底色内部适度扩展清字框以覆盖 p/g/y 与括号降部，在碰到框线（≥35% 像素偏离底色）前留出 4px 安全缓冲以防修补采样吸进黑边。 */
function expandSourceBoxForInpaint(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    bbox: OcrLine['bbox'],
    bg: readonly [number, number, number],
): OcrLine['bbox'] {
    const h = Math.max(1, bbox.y1 - bbox.y0);
    const maxTop = Math.max(2, Math.round(h * 0.12));
    const maxBottom = Math.max(3, Math.round(h * 0.24));
    const maxX = Math.max(2, Math.round(h * 0.08));
    const borderGuard = 4;
    const left = Math.max(0, Math.floor(bbox.x0));
    const right = Math.min(width - 1, Math.ceil(bbox.x1));
    const top = Math.max(0, Math.floor(bbox.y0));
    const bottom = Math.min(height - 1, Math.ceil(bbox.y1));

    const isBorderRow = (y: number): boolean => {
        const span = Math.max(1, right - left + 1);
        let hits = 0;
        for (let x = left; x <= right; x += 1) {
            const offset = (y * width + x) * 4;
            const diff = Math.abs(pixels[offset] - bg[0]) + Math.abs(pixels[offset + 1] - bg[1]) + Math.abs(pixels[offset + 2] - bg[2]);
            if (diff >= 55) hits += 1;
        }
        return hits >= span * 0.35;
    };
    const isBorderCol = (x: number): boolean => {
        const span = Math.max(1, bottom - top + 1);
        let hits = 0;
        for (let y = top; y <= bottom; y += 1) {
            const offset = (y * width + x) * 4;
            const diff = Math.abs(pixels[offset] - bg[0]) + Math.abs(pixels[offset + 1] - bg[1]) + Math.abs(pixels[offset + 2] - bg[2]);
            if (diff >= 55) hits += 1;
        }
        return hits >= span * 0.35;
    };

    let safeTop = 0;
    for (let step = 1; step <= maxTop + borderGuard && top - step >= 0; step += 1) {
        if (isBorderRow(top - step)) break;
        safeTop = step;
    }
    let safeBottom = 0;
    for (let step = 1; step <= maxBottom + borderGuard && bottom + step < height; step += 1) {
        if (isBorderRow(bottom + step)) break;
        safeBottom = step;
    }
    let safeLeft = 0;
    for (let step = 1; step <= maxX + borderGuard && left - step >= 0; step += 1) {
        if (isBorderCol(left - step)) break;
        safeLeft = step;
    }
    let safeRight = 0;
    for (let step = 1; step <= maxX + borderGuard && right + step < width; step += 1) {
        if (isBorderCol(right + step)) break;
        safeRight = step;
    }
    const y0 = top - Math.max(0, safeTop - borderGuard);
    const y1 = bottom + Math.max(0, safeBottom - borderGuard);
    const x0 = left - Math.max(0, safeLeft - borderGuard);
    const x1 = right + Math.max(0, safeRight - borderGuard);
    return {x0, y0, x1: Math.max(x0 + 1, x1), y1: Math.max(y0 + 1, y1)};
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
    const inpaintRegions: ImageTextRegion[] = [];
    for (const entry of regionsToPaint) {
        const bg = sampleMedianBorderColor(sourcePixels.data, width, height, entry.original.bbox);
        const otherBoxes = [
            ...protectedBoxes,
            ...regionsToPaint.filter(other => other !== entry).map(other => other.original.bbox),
        ];
        expandedBounds.set(entry.original, expandDiagramDrawBox(sourcePixels.data, width, height, entry.original.bbox, bg, otherBoxes));
        inpaintRegions.push({
            ...entry.translated,
            sourceBoxes: entry.original.sourceBoxes!.map(box => expandSourceBoxForInpaint(sourcePixels.data, width, height, box, bg)),
        });
    }

    const appearances = observeImageSourceAppearances(
        sourcePixels.data,
        width,
        height,
        regionsToPaint.map(entry => entry.original),
        line => expandedBounds.get(line)!,
    );
    const fontStyles = new Map(regionsToPaint.map(entry => [
        entry.translated,
        getImageSourceTextStyle(context, entry.original, appearances.get(entry.original)?.inkBoxes),
    ]));

    if (regionsToPaint.length >= 2) {
        const siblingCandidates = regionsToPaint.map(entry => {
            const style = fontStyles.get(entry.translated)!;
            const bounds = expandedBounds.get(entry.original)!;
            const eligible = !entry.original.vertical && !entry.original.quarterTurn && entry.original.sourceBoxes!.length === 1;
            let effectiveFontSize = style.fontSize;
            if (eligible && Number.isFinite(style.fontSize) && style.fontSize > 0) {
                const contentWidth = Math.max(1, bounds.x1 - bounds.x0 - 4);
                context.save();
                try {
                    context.font = `400 ${style.fontSize}px ${IMAGE_TEXT_FONT}`;
                    const measured = context.measureText(entry.translated.text).width;
                    if (Number.isFinite(measured) && measured > contentWidth) {
                        effectiveFontSize = style.fontSize * (contentWidth / measured);
                    }
                } finally {
                    context.restore();
                }
            }
            return {bbox: entry.original.bbox, fontSize: style.fontSize, effectiveFontSize, eligible};
        });
        const harmonized = harmonizeImageSiblingFontSizes(siblingCandidates);
        regionsToPaint.forEach((entry, idx) => {
            const style = fontStyles.get(entry.translated)!;
            if (harmonized[idx] < style.fontSize) {
                fontStyles.set(entry.translated, {...style, fontSize: harmonized[idx]});
            }
        });
    }

    const detectedAlignments = new Map(regionsToPaint.map(entry => [
        entry.original,
        !entry.original.vertical && !entry.original.quarterTurn && entry.original.sourceBoxes!.length === 1 && !entry.original.textAlign
            ? detectImageSingleLineAlignment(sourcePixels.data, width, height, entry.original.bbox)
            : undefined,
    ]));

    const pixels = inpaintTextRegions(
        sourcePixels.data,
        width,
        height,
        inpaintRegions,
    );
    sourcePixels.data.set(pixels);
    context.putImageData(sourcePixels, 0, 0);

    const bgSampling = {pixels, width, height, remaining: 8192};
    for (const entry of regionsToPaint) {
        signal?.throwIfAborted();
        const bounds = expandedBounds.get(entry.original)!;
        const appearance = appearances.get(entry.original);
        const style = fontStyles.get(entry.translated)!;
        const bgColor = appearance?.background
            ? `rgb(${appearance.background.slice(0, 3).join(',')})`
            : getImageTextBackgroundColor(pixels, width, height, entry.original.bbox);
        const align = entry.original.vertical
            ? 'center'
            : (entry.original.textAlign ?? detectedAlignments.get(entry.original) ?? 'center');
        drawTranslatedImageText(
            context,
            entry.translated.text,
            bounds.x0,
            bounds.y0,
            bounds.x1 - bounds.x0,
            bounds.y1 - bounds.y0,
            bgColor,
            style.fontSize,
            align,
            undefined,
            appearance?.foreground,
            appearance?.outline,
            style.inkBounds,
            style.orientation,
            appearance?.background ? undefined : bgSampling,
        );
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

        const recognized = await recognizeImage(input.image, input.sourceLanguage, input.signal, {
            profile: 'image',
            decodedImage: bitmap,
            dimensions: {width, height},
        });
        input.signal?.throwIfAborted();

        const rawLines: DocumentFigureOcrLine[] = recognized
            .filter(line => !line.guardOnly && Boolean(line.text.trim()))
            .map(line => ({
                text: line.text,
                bbox: {...line.bbox},
                vertical: line.vertical,
            }));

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
                })),
                unchanged: true,
            };
        }

        const sourceTexts = translatableIndexes.map(index => grouped[index].text);
        const translatedTexts = await input.translateTexts(sourceTexts, input.signal);
        input.signal?.throwIfAborted();

        const regionsToPaint: PaintFigureRegionEntry[] = [];
        const protectedBoxes: OcrLine['bbox'][] = [];
        const resultLines: DocumentFigureRenderedLine[] = grouped.map(region => ({
            sourceText: region.text,
            translatedText: region.text,
            bbox: {...region.bbox},
            skipped: true,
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
            const translatedText = line.translatedText.trim();
            if (line.skipped || !hasDistinctTranslation(line.sourceText, translatedText)) {
                protectedBoxes.push(bbox);
                resultLines.push({
                    sourceText: line.sourceText,
                    translatedText: line.skipped ? line.translatedText : line.sourceText,
                    bbox,
                    skipped: true,
                });
                continue;
            }
            const fontSize = Math.max(8, bbox.y1 - bbox.y0);
            const baseRegion: ImageTextRegion = {
                text: line.sourceText,
                bbox,
                sourceBoxes: [bbox],
                fontSize,
                textAlign: 'center',
            };
            regionsToPaint.push({
                original: baseRegion,
                translated: {...baseRegion, text: translatedText},
            });
            resultLines.push({
                sourceText: line.sourceText,
                translatedText,
                bbox,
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
