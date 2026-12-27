/**
 * @file src/features/document-translation/core/pdfBlockFit.ts
 * 文件职责：为“原版排版”阅读与导出把一段译文放回原文段落所占的矩形，决定哪些段落可以原位替换、可用空白、字号收缩及轻度横向压缩。
 * 主要内容：筛选可原位替换的正文、含词表格单元格与矢量图表标注，排除受保护公式、非可译图内标签、数字单元格与页眉页脚；按同栏右边界与相邻内容量出可用宽高度；从原字号开始按面积比例收缩并尊重原文紧凑行距，在接近下限时支持轻度横向压缩以减少不必要截断。
 * 题注边界：靠近图表上下沿的题注只在原宽度或所属图表宽度内扩展，避免两栏题注在不同基线上相互占位；右栏短题注与右栏单行标题均可使用本栏可用宽度。
 * 模块边界：纯几何与文字分行，不创建 DOM 或 Canvas、不读取像素、不调用翻译；表格、图文卡片与矢量图表标注保留自身边界，字宽测量由调用方注入，页面旋转由展示层处理。
 */
import type {PdfDocumentBlock, PdfDocumentPage} from './document';
import {pdfContentDimensions} from './pdfCoordinates';
import {isBlockCoveredByFigureRect} from './pdfFigureImages';
import {wrapPdfReadingText} from './pdfTextLayout';

export interface PdfOverlayBlock {
    block: PdfDocumentBlock;
    /** 段落下方可以借用的空白（PDF 点），不含与相邻内容之间保留的一点间隙。 */
    spaceBelow: number;
    /** 单行标题或条目右侧到相邻内容、本栏右沿或对称页边距之间的空白（PDF 点）。 */
    spaceRight: number;
}
export interface PdfBlockFitInput {
    text: string;
    width: number;
    height: number;
    fontSize: number;
    /** 原文行距；单行块没有行距时传入字号即可。 */
    lineHeight: number;
    minFontSize: number;
    weight: 400 | 600 | 700;
    /** 可选的最小横向缩放比（如 0.84），仅在调用方支持横向变换且缩至最小字号仍差一点时启用；默认 1 不压缩。 */
    minScaleX?: number;
}
export interface PdfBlockFit {
    fontSize: number;
    lineHeight: number;
    lines: string[];
    overflow: boolean;
    /** 仅在接近最小字号且轻度横向压缩（0.84~1）即可完整放下时提供，默认省略（等价于 1）。 */
    scaleX?: number;
}
export type PdfBlockMeasure = (text: string, fontSize: number, weight: 400 | 600 | 700) => number;

const PROTECTED_KINDS = new Set(['formula', 'figure-label', 'metadata', 'footer']);
const HAN_SCRIPT_RE = /\p{Script=Han}/u;
const right = (box: {x: number; width: number}) => box.x + box.width;
const bottom = (box: {y: number; height: number}) => box.y + box.height;

interface PdfBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

function lowerBoundByX<T extends PdfBox>(items: readonly T[], target: number): number {
    let low = 0;
    let high = items.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (items[mid].x < target) low = mid + 1;
        else high = mid;
    }
    return low;
}

function lowerBoundByY<T extends PdfBox>(items: readonly T[], target: number): number {
    let low = 0;
    let high = items.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (items[mid].y < target) low = mid + 1;
        else high = mid;
    }
    return low;
}

/** 与导出时的原位绘制使用同一取舍：受保护内容保留原页像素，正文、含词表格单元格与矢量图表可译标注才会被译文替换。 */
export function pdfOverlayBlocks(page: PdfDocumentPage): PdfOverlayBlock[] {
    // 图内非可译标签、公式与数字单元格已由版面分析标记；图形包围盒常比可见图形大，不再按重叠面积排除正文。
    const regions = page.preservedRegions ?? [];
    const figureRegions = regions.filter(region => region.kind === 'figure');
    const rasterImageRects = figureRegions.flatMap(region => region.hasRasterImage && region.imageRect ? [region.imageRect] : []);
    const neighbours: readonly PdfBox[] = [...page.blocks, ...regions, ...(page.layoutBoundaries ?? [])];
    const neighboursByX = [...neighbours].sort((a, b) => a.x - b.x);
    const neighboursByY = [...neighbours].sort((a, b) => a.y - b.y);
    let blocksByX: PdfDocumentBlock[] | undefined;
    let blocksByY: PdfDocumentBlock[] | undefined;
    const {width: contentWidth, height: contentHeight} = pdfContentDimensions(page);
    const columnMargin = page.blocks.reduce((min, candidate) =>
        candidate.x > 0 && candidate.width > 0 ? Math.min(min, candidate.x) : min, contentWidth * 0.08);
    const maxContentRight = Math.max(contentWidth * 0.5, contentWidth - Math.min(columnMargin, contentWidth * 0.25));
    const protectedByX = page.blocks
        .filter(candidate => candidate.preserveSource || PROTECTED_KINDS.has(candidate.kind ?? ''))
        .sort((a, b) => a.x - b.x);
    const multiLineByX = page.blocks
        .filter(candidate => candidate.lineCount >= 2 && right(candidate) <= maxContentRight + 4)
        .sort((a, b) => a.x - b.x);
    const result: PdfOverlayBlock[] = [];
    for (const sourceBlock of page.blocks) {
        if (sourceBlock.preserveSource || PROTECTED_KINDS.has(sourceBlock.kind ?? '') || !(sourceBlock.width > 0) || !(sourceBlock.height > 0)) continue;
        // 光栅插图内部（imageRect）禁止叠放不透明擦除遮罩；图注与外部正文位于 imageRect 之外，矢量图仍保留原有 figure-text 路径。
        if (rasterImageRects.some(rect => isBlockCoveredByFigureRect(sourceBlock, rect))) continue;
        const isFigureText = sourceBlock.kind === 'figure-text';
        const centerX = sourceBlock.x + sourceBlock.width / 2;
        const centerY = sourceBlock.y + sourceBlock.height / 2;
        const figureRegion = isFigureText
            ? figureRegions.find(region =>
                centerX >= region.x - 2 && centerX <= right(region) + 2
                && centerY >= region.y - 2 && centerY <= bottom(region) + 2)
            : undefined;
        // 竖排坐标轴标题保持原位框尺寸，避免向横向/纵向借用空白覆盖邻近刻度。
        if (sourceBlock.textAngle) {
            result.push({block: sourceBlock, spaceBelow: 0, spaceRight: 0});
            continue;
        }
        const sourceRight = right(sourceBlock);
        const sourceBottom = bottom(sourceBlock);
        const boundary = sourceBlock.cellBounds ?? sourceBlock.panelBounds ?? figureRegion;
        let captionRegion: (typeof regions)[number] | undefined;
        if (sourceBlock.kind === 'caption') {
            let bestGap = sourceBlock.fontSize * 3;
            for (const region of regions) {
                if (centerX < region.x - 1 || centerX > right(region) + 1) continue;
                const regionBottom = bottom(region);
                const gap = region.y >= sourceBottom - 1 ? Math.max(0, region.y - sourceBottom)
                    : sourceBlock.y >= regionBottom - 1 ? Math.max(0, sourceBlock.y - regionBottom) : Infinity;
                if (gap <= bestGap && (!captionRegion || gap < bestGap)) {
                    bestGap = gap;
                    captionRegion = region;
                }
            }
        }
        const rightLimit = boundary ? right(boundary) - 0.5 : captionRegion ? Math.max(sourceRight, right(captionRegion)) : Infinity;
        const bottomLimit = boundary ? bottom(boundary) - 0.5 : contentHeight;
        // 段落末行旁的 QED/式号可能落在该段的外接矩形里；让出右侧这一小条，不能将译文排到保留符号上。
        let rightInset = Math.min(sourceRight, rightLimit);
        if (protectedByX.length > 0) {
            const minProtectedX = sourceBlock.x + sourceBlock.width * 0.75;
            const minProtectedRight = sourceRight - sourceBlock.fontSize * 2;
            for (let i = lowerBoundByX(protectedByX, minProtectedX); i < protectedByX.length; i += 1) {
                const other = protectedByX[i];
                if (other.x >= sourceRight || other.x - 1.5 >= rightInset) break;
                if (other.x > minProtectedX && other.y < sourceBottom && bottom(other) > sourceBlock.y && right(other) >= minProtectedRight) {
                    rightInset = other.x - 1.5;
                    break;
                }
            }
        }
        const clippedHeight = Math.max(1, Math.min(sourceBlock.height, bottomLimit - sourceBlock.y));
        // 居中表格单元格使用单元格内部对称宽度，避免译文以原文左沿为锚向右冲出并撞上右竖线。
        const centeredTableCell = sourceBlock.kind === 'table' && sourceBlock.textAlign === 'center' && sourceBlock.cellBounds
            && sourceBlock.cellBounds.width > sourceBlock.width + 4;
        const block = centeredTableCell
            ? {
                ...sourceBlock,
                x: sourceBlock.cellBounds!.x + 2,
                width: Math.max(sourceBlock.width, sourceBlock.cellBounds!.width - 4),
                height: clippedHeight,
            }
            : rightInset < sourceRight || clippedHeight < sourceBlock.height
                ? {...sourceBlock, width: Math.max(1, rightInset - sourceBlock.x), height: clippedHeight}
                : sourceBlock;
        const blockRight = right(block);
        const blockBottom = bottom(block);
        let limit = Math.min(contentHeight, bottomLimit);
        // 双栏右栏单行标题/短条目沿用同栏多行段落的右边界，不再被 contentWidth - block.x 误截为 0。
        let sameColumnRight = 0;
        if (!boundary && !captionRegion && block.lineCount <= 1 && block.textAlign === 'left' && multiLineByX.length > 0) {
            const tolerance = Math.max(18, block.fontSize * 3);
            const maxColX = block.x + tolerance;
            for (let i = lowerBoundByX(multiLineByX, block.x - tolerance); i < multiLineByX.length; i += 1) {
                const other = multiLineByX[i];
                if (other.x > maxColX) break;
                const otherRight = right(other);
                if (otherRight > sameColumnRight) sameColumnRight = otherRight;
            }
        }
        // 左栏单行标题在右侧存在其他多行栏时收口到本栏右沿，避免跨栏缝侵入右栏；无右栏时保留对称页边距。
        const hasRightColumn = sameColumnRight > 0 && multiLineByX[multiLineByX.length - 1].x >= sameColumnRight - 2;
        let edge = boundary || captionRegion
            ? contentWidth
            : hasRightColumn
                ? Math.max(blockRight, sameColumnRight + 6)
                : Math.max(blockRight, contentWidth - Math.max(0, block.x), sameColumnRight ? sameColumnRight + 6 : 0);
        let byX: readonly PdfBox[];
        let byY: readonly PdfBox[];
        if (isFigureText) {
            blocksByX ??= [...page.blocks].sort((a, b) => a.x - b.x);
            blocksByY ??= [...page.blocks].sort((a, b) => a.y - b.y);
            byX = blocksByX;
            byY = blocksByY;
        } else {
            byX = neighboursByX;
            byY = neighboursByY;
        }
        // 同时拦截起点落在当前块内部但向右越过 blockRight 的半重叠图形/表格，防止译文穿透邻近保留区。
        for (let i = lowerBoundByX(byX, block.x + 1); i < byX.length; i += 1) {
            const other = byX[i];
            if (other.x >= edge) break;
            if (other !== sourceBlock && (other.x >= blockRight - 1 || right(other) > blockRight)
                && other.y < blockBottom && bottom(other) > block.y) {
                edge = other.x;
                break;
            }
        }
        // 居中/右对齐文字扩宽会移动它的对齐锚点；延长一行的右边界也不能侵入下方错开的另一栏。
        // 单元格、图文卡片和矢量图内标注采用自己的右边界，同时为相邻文字和实际页边留出间隙。
        const rightPad = isFigureText ? 2 : 6;
        const usableEdge = Math.min(rightLimit - (isFigureText ? 1 : 2), edge - rightPad);
        const maxFigureRight = isFigureText ? Math.max(block.width * 0.45, block.fontSize * 3) : Infinity;
        const spaceRight = block.lineCount <= 1 && block.textAlign === 'left'
            ? Math.min(maxFigureRight, Math.max(0, usableEdge - blockRight))
            : 0;
        const extendedRight = blockRight + spaceRight;
        for (let i = lowerBoundByY(byY, blockBottom - 1); i < byY.length; i += 1) {
            const other = byY[i];
            if (other.y >= limit) break;
            if (other !== sourceBlock && other.x < extendedRight && right(other) > block.x) {
                limit = other.y;
                break;
            }
        }
        const maxFigureBelow = isFigureText ? Math.max(2, block.fontSize * 0.8) : Infinity;
        const spaceBelow = Math.min(maxFigureBelow, Math.max(0, limit - blockBottom - 1.5));
        result.push({block, spaceBelow, spaceRight});
    }
    return result;
}

/**
 * 字号只在放不下时收缩；每一步按“需要高度 / 可用高度”的平方根估计，通常两三步收敛。
 * 多行紧凑原文沿用其原始行距比例（下限 1.12），单行起点保持 1.25；字号缩到原来的四分之三以下后进一步收紧行距，
 * 到达最小字号仍差一点时尝试轻度横向压缩（最低 0.84），尽量在原位完整呈现译文而不截断。
 */
export function fitPdfBlockText(input: PdfBlockFitInput, measure: PdfBlockMeasure): PdfBlockFit {
    const positive = (value: number, fallback: number) => Number.isFinite(value) ? Math.max(1, value) : fallback;
    const width = positive(input.width, 1);
    const height = Number.isFinite(input.height) ? Math.max(0, input.height) : 0;
    const start = positive(input.fontSize, 12);
    const floor = Math.min(start, positive(input.minFontSize, 6));
    const explicitLeading = Number.isFinite(input.lineHeight) && input.lineHeight > start * 1.01;
    const hasCjk = HAN_SCRIPT_RE.test(input.text);
    const minBaseRatio = explicitLeading ? (hasCjk ? 1.24 : 1.12) : 1.25;
    const shrunkLeadingFloor = hasCjk ? 1.18 : 1.12;
    const squeezedLeadingFloor = hasCjk ? 1.14 : 1.08;
    const ratio = Math.min(1.6, Math.max(minBaseRatio, positive(input.lineHeight, start) / start));

    const evaluate = (fontSize: number, leadingRatio: number, scaleX = 1): PdfBlockFit & {needed: number; widest: number} => {
        const lineHeight = fontSize * leadingRatio;
        const effectiveWidth = width / scaleX;
        const lines = wrapPdfReadingText(input.text, effectiveWidth, {size: fontSize, weight: input.weight, lineHeight}, (text, font) => measure(text, font.size, font.weight));
        const needed = lines.length * lineHeight;
        const widest = lines.reduce((max, line) => {
            const measured = measure(line, fontSize, input.weight);
            return Math.max(max, Number.isFinite(measured) ? measured * scaleX : Infinity);
        }, 0);
        // 末行下方本就没有行间空白，允许末行行距尾差落在高度容差内。
        const fits = needed <= height + lineHeight * 0.25 && widest <= width;
        return {fontSize, lineHeight, lines, overflow: !fits, ...(scaleX < 1 ? {scaleX} : {}), needed, widest};
    };

    let fontSize = start;
    let overflowPreview: PdfBlockFit | undefined;
    for (let step = 0; ; step += 1) {
        // 字号已经明显缩小时收紧行距：原本一行高的位置可以排下两行小字，译文比原文长一倍的单行条目不必被截断。
        const leadingRatio = fontSize < start * 0.75 ? Math.min(ratio, shrunkLeadingFloor) : ratio;
        const current = evaluate(fontSize, leadingRatio);
        const layout: PdfBlockFit = {fontSize: current.fontSize, lineHeight: current.lineHeight, lines: current.lines, overflow: current.overflow};
        // 保存首个能显示完整一行的布局；只有全文最终仍放不下时才使用，普通适配和表格边界不变。
        if (!overflowPreview && current.lineHeight <= height + current.lineHeight * 0.25 && current.widest <= width) overflowPreview = layout;
        if (!current.overflow) return layout;
        if (fontSize <= floor || step >= 12) {
            // 到达最小字号仍略有溢出时，仅在调用方允许横向压缩且文本可完整容纳的前提下尝试轻度压缩。
            const minScale = typeof input.minScaleX === 'number' && Number.isFinite(input.minScaleX)
                ? Math.max(0.75, Math.min(1, input.minScaleX))
                : 1;
            if (minScale < 1 && fontSize <= floor && Number.isFinite(current.widest) && current.widest > 0 && height >= floor * 0.8) {
                const midScale = Number(((1 + minScale) / 2).toFixed(2));
                for (const squeeze of [midScale, minScale]) {
                    const squeezed = evaluate(floor, Math.min(leadingRatio, squeezedLeadingFloor), squeeze);
                    if (!squeezed.overflow) {
                        return {fontSize: squeezed.fontSize, lineHeight: squeezed.lineHeight, lines: squeezed.lines, overflow: false, scaleX: squeeze};
                    }
                }
            }
            return overflowPreview ?? layout;
        }
        fontSize = Math.max(floor, fontSize * Math.min(0.97, Math.max(0.8, Math.min(Math.sqrt(height / current.needed), width / current.widest))));
    }
}
