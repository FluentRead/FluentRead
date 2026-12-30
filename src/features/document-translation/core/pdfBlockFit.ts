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
export interface PdfEraseRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}
export interface PdfBlockEraseInput {
    block: PdfDocumentBlock;
    /** 单元格 / 图文卡片 / 矢量图区域的约束框；缺省表示不额外按父框内缩。 */
    boundary?: PdfBox;
    /** 同页保留区（formula / figure / table）。 */
    preservedRegions?: readonly (PdfBox & {kind?: string})[];
    /** 同页水平分隔线 / 细边界，禁止擦除遮罩切断横线。 */
    layoutBoundaries?: readonly PdfBox[];
    /** 同页未翻译或受保护的兄弟块（如元数据邮件行、公式上标、figure-label）。 */
    siblingBlocks?: readonly PdfBox[];
    /** 擦除矩形外扩（PDF 点）；默认水平 1、上 1、下 2。 */
    padding?: {x?: number; top?: number; bottom?: number};
}

const PROTECTED_KINDS = new Set(['formula', 'figure-label', 'metadata', 'footer']);
const HAN_SCRIPT_RE = /\p{Script=Han}/u;
const HAN_SINGLE_OR_PUNCT_RE = /^\p{Script=Han}[，。！？；：、,.!?;:%）\]】》」』”’]*$/u;
const SERIF_FONT_RE = /(?:serif|roman|times|song|ming|linlibertine|libertine|nimbusrom|\bcm(?:r|bx|ti|csc)|lmroman|palatino|urwpalladio|x?charter|garamond|minion|stix|georgia|cambria|baskerville|bookman|century|utopia|sourceserif|notoserif)/iu;
const NON_SERIF_FONT_RE = /(?:sans|biolinum|helvetica|arial|verdana|calibri|tahoma|courier|consolas|mono|inconsolata|roboto|inter|lato|opensans|sourcesans|notosans)/iu;
const right = (box: {x: number; width: number}) => box.x + box.width;
const bottom = (box: {y: number; height: number}) => box.y + box.height;

/** 判断 PDF 字体名是否属于学术衬线族（覆盖 LinLibertine/NimbusRom/CM/Palatino/Charter/STIX 等，排除 sans 与 Biolinum）。 */
export function isAcademicSerifFont(fontFamily: string): boolean {
    if (!fontFamily) return false;
    return SERIF_FONT_RE.test(fontFamily) && !NON_SERIF_FONT_RE.test(fontFamily);
}

/** 仅允许调用方与版面分析共用同一保护块语义判定。 */
export function isProtectedPdfBlock(block: Pick<PdfDocumentBlock, 'preserveSource' | 'kind'>): boolean {
    return Boolean(block.preserveSource || PROTECTED_KINDS.has(block.kind ?? ''));
}

function clipEraseHorizontally(rect: PdfEraseRect, regions: readonly PdfBox[], unpaddedTop: number, unpaddedBottom: number): PdfEraseRect[] {
    let pieces: PdfEraseRect[] = [rect];
    const lineH = Math.max(0, unpaddedBottom - unpaddedTop);
    for (const region of regions) {
        const rLeft = region.x;
        const rTop = region.y;
        const rRight = right(region);
        const rBottom = bottom(region);
        const overlapY = Math.min(unpaddedBottom, rBottom) - Math.max(unpaddedTop, rTop);
        if (overlapY < Math.min(lineH, region.height) * 0.35) continue;
        const next: PdfEraseRect[] = [];
        for (const piece of pieces) {
            if (rRight <= piece.left || rLeft >= piece.right || rBottom <= piece.top || rTop >= piece.bottom) {
                next.push(piece);
                continue;
            }
            if (rLeft <= piece.left && rRight >= piece.right) continue;
            if (rLeft - piece.left > 1.5) next.push({left: piece.left, top: piece.top, right: rLeft, bottom: piece.bottom});
            if (piece.right - rRight > 1.5) next.push({left: rRight, top: piece.top, right: piece.right, bottom: piece.bottom});
        }
        pieces = next;
        if (!pieces.length) break;
    }
    return pieces;
}

function clampEraseVertically(
    base: PdfEraseRect,
    unpaddedTop: number,
    unpaddedBottom: number,
    obstacles: readonly PdfBox[],
    clearance: number,
): PdfEraseRect[] {
    let top = base.top;
    let bot = base.bottom;
    const lineCenterY = (unpaddedTop + unpaddedBottom) / 2;
    const lineH = Math.max(0, unpaddedBottom - unpaddedTop);
    const horizontalObs: PdfBox[] = [];
    for (const obs of obstacles) {
        const oLeft = obs.x;
        const oRight = right(obs);
        if (oRight <= base.left || oLeft >= base.right) continue;
        const oTop = obs.y;
        const oBottom = bottom(obs);
        if (oBottom <= top - clearance || oTop >= bot + clearance) continue;
        if (oBottom <= unpaddedTop + 0.5) {
            top = Math.max(top, oBottom + clearance);
        } else if (oTop >= unpaddedBottom - 0.5) {
            bot = Math.min(bot, oTop - clearance);
        } else {
            const overlapY = Math.min(unpaddedBottom, oBottom) - Math.max(unpaddedTop, oTop);
            if (overlapY >= Math.min(lineH, obs.height) * 0.35) {
                horizontalObs.push(obs);
            } else if ((oTop + oBottom) / 2 >= lineCenterY) {
                bot = Math.min(bot, oTop);
            } else {
                top = Math.max(top, oBottom);
            }
        }
    }
    if (bot <= top) return [];
    const clamped: PdfEraseRect = {left: base.left, top, right: base.right, bottom: bot};
    return horizontalObs.length ? clipEraseHorizontally(clamped, horizontalObs, unpaddedTop, unpaddedBottom) : [clamped];
}

function rectsHitAny(left: number, top: number, rightEdge: number, bottomEdge: number, boxes: readonly PdfBox[]): boolean {
    return boxes.some(box => left < right(box) && rightEdge > box.x && top < bottom(box) && bottomEdge > box.y);
}

/** 计算边界感知的页面坐标擦除矩形：避开保留公式/插图、水平分隔线与未翻译/受保护兄弟块，并桥接段内细缝。 */
export function buildBlockEraseRects(input: PdfBlockEraseInput): PdfEraseRect[] {
    const {block, boundary, preservedRegions = [], layoutBoundaries = [], siblingBlocks = [], padding} = input;
    const isFigureText = block.kind === 'figure-text';
    const isTableCell = block.kind === 'table';
    const cx = block.x + block.width / 2;
    const cy = block.y + block.height / 2;
    const clipRegions = isFigureText || isTableCell ? [] : preservedRegions.filter(region =>
        region.kind === 'formula' || (region.kind === 'figure' && !(cx >= region.x && cx <= right(region) && cy >= region.y && cy <= bottom(region))));
    const padX = padding?.x ?? 1;
    const padTop = padding?.top ?? (isFigureText ? 0.5 : 1);
    const padBottom = padding?.bottom ?? (isFigureText ? 1 : 2);
    const lines = block.lines?.length ? block.lines : [block];
    const minLeft = boundary ? boundary.x + 0.5 : -Infinity;
    const minTop = boundary ? boundary.y + 0.5 : -Infinity;
    const maxRight = boundary ? right(boundary) - 0.5 : Infinity;
    const maxBottom = boundary ? bottom(boundary) - 0.5 : Infinity;
    const activeRules = layoutBoundaries.filter(rule => right(rule) > block.x - padX && rule.x < right(block) + padX && bottom(rule) > block.y - padTop - 1 && rule.y < bottom(block) + padBottom + 1);
    const activeSiblings = siblingBlocks.filter(sib => sib !== block && right(sib) > block.x - padX && sib.x < right(block) + padX && bottom(sib) > block.y - padTop - 1 && sib.y < bottom(block) + padBottom + 1);
    const clipped: PdfEraseRect[] = [];
    for (const line of lines) {
        const lineRects = (isFigureText || isTableCell) && 'runs' in line && line.runs?.length ? line.runs : [line];
        for (const rect of lineRects) {
            const unpaddedTop = Math.max(rect.y, minTop);
            const unpaddedBottom = Math.min(bottom(rect), maxBottom);
            const base: PdfEraseRect = {
                left: Math.max(rect.x - padX, minLeft),
                top: Math.max(rect.y - padTop, minTop),
                right: Math.min(right(rect) + padX, maxRight),
                bottom: Math.min(bottom(rect) + padBottom, maxBottom),
            };
            if (base.right <= base.left || base.bottom <= base.top) continue;
            let pieces = clipRegions.length ? clipEraseHorizontally(base, clipRegions, unpaddedTop, unpaddedBottom) : [base];
            if (activeRules.length && pieces.length) {
                pieces = pieces.flatMap(piece => {
                    let top = piece.top;
                    let bot = piece.bottom;
                    for (const rule of activeRules) {
                        if (right(rule) <= piece.left || rule.x >= piece.right) continue;
                        const ruleTop = rule.y - 0.5;
                        const ruleBottom = bottom(rule) + 0.5;
                        if (ruleBottom <= unpaddedTop + 0.5) top = Math.max(top, ruleBottom);
                        else if (ruleTop >= unpaddedBottom - 0.5) bot = Math.min(bot, ruleTop);
                    }
                    return bot > top ? [{left: piece.left, top, right: piece.right, bottom: bot}] : [];
                });
            }
            if (activeSiblings.length && pieces.length) {
                pieces = pieces.flatMap(piece => clampEraseVertically(piece, unpaddedTop, unpaddedBottom, activeSiblings, 0.25));
            }
            clipped.push(...pieces);
        }
    }
    if (!isFigureText && !isTableCell && clipped.length > 1) {
        clipped.sort((a, b) => a.top - b.top || a.left - b.left);
        const merged: PdfEraseRect[] = [clipped[0]];
        for (let i = 1; i < clipped.length; i += 1) {
            const prev = merged[merged.length - 1];
            const curr = clipped[i];
            const nextLeft = Math.min(prev.left, curr.left);
            const nextRight = Math.max(prev.right, curr.right);
            const nextBottom = Math.max(prev.bottom, curr.bottom);
            const hitsBarrier = (clipRegions.length > 0 && rectsHitAny(nextLeft, prev.top, nextRight, nextBottom, clipRegions))
                || (activeRules.length > 0 && rectsHitAny(nextLeft, prev.top, nextRight, nextBottom, activeRules))
                || (activeSiblings.length > 0 && rectsHitAny(nextLeft, prev.top, nextRight, nextBottom, activeSiblings));
            if (!hitsBarrier && curr.top <= prev.bottom + 4 && Math.abs(curr.left - prev.left) <= 2 && Math.abs(curr.right - prev.right) <= 2) {
                prev.left = nextLeft;
                prev.right = nextRight;
                prev.bottom = nextBottom;
            } else {
                merged.push(curr);
            }
        }
        return merged;
    }
    return clipped;
}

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
    const layoutRules = page.layoutBoundaries ?? [];
    const neighbours: readonly PdfBox[] = [...page.blocks, ...regions, ...layoutRules];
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
        // 若水平分隔线擦过或略微压住块顶沿，仅微调渲染起点使其与横线保持间距（原 sourceBlock.lines 坐标不受影响）。
        let topClearedY = sourceBlock.y;
        if (!isFigureText && layoutRules.length > 0) {
            const maxTopShift = Math.min(sourceBlock.height * 0.4, sourceBlock.fontSize * 0.6);
            for (const rule of layoutRules) {
                if (right(rule) <= sourceBlock.x || rule.x >= rightInset) continue;
                const ruleBottom = bottom(rule);
                if (rule.y <= sourceBlock.y + maxTopShift && ruleBottom + 0.5 > topClearedY && ruleBottom + 0.5 < sourceBlock.y + maxTopShift) {
                    topClearedY = ruleBottom + 0.5;
                }
            }
        }
        const clearedHeight = Math.max(1, Math.min(clippedHeight, bottomLimit - topClearedY) - (topClearedY - sourceBlock.y));
        // 居中表格单元格使用单元格内部对称宽度，避免译文以原文左沿为锚向右冲出并撞上右竖线。
        const centeredTableCell = sourceBlock.kind === 'table' && sourceBlock.textAlign === 'center' && sourceBlock.cellBounds
            && sourceBlock.cellBounds.width > sourceBlock.width + 4;
        const block = centeredTableCell
            ? {
                ...sourceBlock,
                x: sourceBlock.cellBounds!.x + 2,
                y: topClearedY,
                width: Math.max(sourceBlock.width, sourceBlock.cellBounds!.width - 4),
                height: clearedHeight,
            }
            : rightInset < sourceRight || clearedHeight < sourceBlock.height || topClearedY !== sourceBlock.y
                ? {...sourceBlock, y: topClearedY, width: Math.max(1, rightInset - sourceBlock.x), height: clearedHeight}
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

function balanceCjkOrphanWrap(
    lines: string[],
    width: number,
    fontSize: number,
    weight: 400 | 600 | 700,
    measure: PdfBlockMeasure,
    hasCjk: boolean,
): string[] {
    if (!hasCjk || lines.length < 2) return lines;
    const last = lines[lines.length - 1];
    if (!HAN_SINGLE_OR_PUNCT_RE.test(last)) return lines;
    const prev = lines[lines.length - 2];
    const prevChars = Array.from(prev);
    if (prevChars.length < 3) return lines;
    const moved = prevChars[prevChars.length - 1];
    if (!HAN_SCRIPT_RE.test(moved)) return lines;
    const candidatePrev = prevChars.slice(0, -1).join('');
    const candidateLast = moved + last;
    if (measure(candidateLast, fontSize, weight) > width) return lines;
    const next = [...lines];
    next[next.length - 2] = candidatePrev;
    next[next.length - 1] = candidateLast;
    return next;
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
        const lines = balanceCjkOrphanWrap(
            wrapPdfReadingText(input.text, effectiveWidth, {size: fontSize, weight: input.weight, lineHeight}, (text, font) => measure(text, font.size, font.weight)),
            effectiveWidth,
            fontSize,
            input.weight,
            measure,
            hasCjk,
        );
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
