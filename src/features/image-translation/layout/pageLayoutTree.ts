/**
 * @file src/features/image-translation/layout/pageLayoutTree.ts
 * 文件职责：基于单遍字形分解结果构建层次化阅读顺序版面树，完成同行拼接、分栏切分、段落聚合、对齐推导、多行框切分与归一化框贴合。
 * 主要内容：在紧致墨迹框、共享双背景模型与字体风格上执行同行拼接（竖向分隔线校验强制 >=2px 墨迹净空且纵跨 >1.3× 行高，消除粗体 M 边缘抗锯齿误判）；使用递归 XY-Cut 分离多栏/卡片区域；按 xHeight、baselinePitch、宽度加权下中位字重与背景线段距离聚合段落（含窄居中无彩卡片续行规则），并导出 splitMultiLineParagraphBox 与 snapNormalizedBoxesToInk 适配 Cloud Vision 多行与归一化框。
 * 模块边界：仅依赖 sceneIr、pageGlyphDecomposition 与 pageAlignment，无 DOM/网络/服务层依赖，不修改输入像素，也不导入 app 或 area-translation。
 */
import type {
    ImageBox,
    ImageFontStyle,
    ImageFontWeight,
    ImageRgb,
    LayoutColumn,
    LayoutParagraph,
    LineGlyphMetrics,
    PageLayoutIR,
} from '../core/sceneIr';
import {
    analyzePageGlyphs,
    detectFilledBadgeContainer,
    distanceToBackgroundModel,
    getRgbContrast,
    getRgbLuminance,
    maxRgbDiff,
    type GlyphDecompositionOptions,
    type LayoutLineInput,
} from './pageGlyphDecomposition';
import {inferPageAlignments} from './pageAlignment';
import {analyzeArticleLayout} from './articleLayout';

interface StitchedLine {
    readonly text: string;
    readonly tightBox: ImageBox;
    readonly rawBox: ImageBox;
    readonly lineIds: readonly number[];
    readonly sourceBoxes: readonly ImageBox[];
    readonly xHeight: number;
    readonly capHeight: number;
    readonly baselineY: number;
    readonly primaryBg: ImageRgb;
    readonly secondaryBg?: ImageRgb;
    readonly inkColor: ImageRgb;
    readonly fontWeight: ImageFontWeight;
    readonly fontStyle: ImageFontStyle;
    readonly containerBox?: ImageBox;
    readonly isBadgeContainer?: boolean;
    readonly preserveSource?: boolean;
    readonly isLogoOrIcon?: boolean;
    readonly vertical?: boolean;
    readonly quarterTurn?: boolean;
    readonly guardOnly?: boolean;
}

const METADATA_HANDLE_PREFIX_RE = /^(?:r\/|u\/|@)\S/iu;
const METADATA_RELATIVE_TIME_SEP_RE = /[•·|]\s*\d+\s*(?:[smhdwy]|(?:min|hr|day|wk|mo|yr)s?)\s*ago\b/iu;
const METADATA_TRAILING_HANDLE_OR_TIME_RE = /(?:(?:r\/|u\/|@)[\w.-]+|\d+\s*(?:[smhdwy]|(?:min|hr|day|wk|mo|yr)s?)\s*ago)$/iu;

function sharesSameContainer(a: ImageBox | undefined, b: ImageBox | undefined): boolean {
    return Boolean(a && b && a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0);
}

function isMetadataRowText(text: string): boolean {
    const trimmed = text.trim();
    return METADATA_HANDLE_PREFIX_RE.test(trimmed) || METADATA_RELATIVE_TIME_SEP_RE.test(trimmed);
}

function isMetadataRowBoundary(prev: StitchedLine, cand: StitchedLine, columnWidth: number): boolean {
    if (isMetadataRowText(prev.text) || isMetadataRowText(cand.text)) return true;
    const prevW = prev.tightBox.x1 - prev.tightBox.x0;
    return prevW < columnWidth * 0.55 && METADATA_TRAILING_HANDLE_OR_TIME_RE.test(prev.text.trim());
}

const isNonMergeable = (line: StitchedLine): boolean =>
    Boolean(line.preserveSource || line.vertical || line.quarterTurn || line.guardOnly);

const unionBox = (a: ImageBox, b: ImageBox): ImageBox => ({
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
});

function medianNumber(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[sorted.length >> 1];
}

/** 按行宽加权的下中位字重，防止偶数行段落因上中位数取值而整体过粗。 */
function weightedMedianFontWeight(members: readonly StitchedLine[]): ImageFontWeight {
    const weighted = members
        .map(member => ({
            weight: member.fontWeight,
            span: Math.max(1, member.tightBox.x1 - member.tightBox.x0),
        }))
        .sort((a, b) => a.weight - b.weight);
    let total = 0;
    for (const item of weighted) total += item.span;
    let cumulative = 0;
    for (let i = 0; i < weighted.length - 1; i += 1) {
        cumulative += weighted[i].span;
        if (cumulative * 2 >= total) return weighted[i].weight;
    }
    return weighted[weighted.length - 1].weight;
}

function rgbChroma(rgb: ImageRgb): number {
    return Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);
}

function sharesBackground(a: StitchedLine, b: StitchedLine): boolean {
    const bgsA = a.secondaryBg ? [a.primaryBg, a.secondaryBg] : [a.primaryBg];
    const bgsB = b.secondaryBg ? [b.primaryBg, b.secondaryBg] : [b.primaryBg];
    return bgsA.some(ca => bgsB.some(cb => maxRgbDiff(ca, cb) <= 22));
}

function sameTextStyle(a: StitchedLine, b: StitchedLine): boolean {
    const inkDiff = maxRgbDiff(a.inkColor, b.inkColor);
    const contrast = getRgbContrast(a.inkColor, b.inkColor);
    const xRatio = Math.max(a.xHeight, b.xHeight) / Math.max(1, Math.min(a.xHeight, b.xHeight));
    const hA = a.tightBox.y1 - a.tightBox.y0;
    const hB = b.tightBox.y1 - b.tightBox.y0;
    const tightRatio = Math.max(hA, hB) / Math.max(1, Math.min(hA, hB));
    return inkDiff < 48 && contrast < 1.65 && (xRatio <= 1.35 || tightRatio <= 1.35);
}

/** 窄居中无彩浅底深字卡片的紧邻续行规则（如主标题深灰 + 副注中灰），不放宽全局 sameTextStyle。 */
function isTightCenteredCardContinuation(
    prev: StitchedLine,
    cand: StitchedLine,
    pageWidth: number,
    gap: number,
    smallH: number,
): boolean {
    if (gap > smallH * 0.65) return false;
    const prevW = prev.tightBox.x1 - prev.tightBox.x0;
    const candW = cand.tightBox.x1 - cand.tightBox.x0;
    if (Math.max(prevW, candW) >= pageWidth * 0.35) return false;
    const xOv = Math.min(prev.tightBox.x1, cand.tightBox.x1) - Math.max(prev.tightBox.x0, cand.tightBox.x0);
    if (xOv < Math.min(prevW, candW) * 0.7) return false;
    const dC = Math.abs((prev.tightBox.x0 + prev.tightBox.x1 - cand.tightBox.x0 - cand.tightBox.x1) * 0.5);
    if (dC > 4) return false;
    if (
        rgbChroma(prev.inkColor) >= 25
        || rgbChroma(cand.inkColor) >= 25
        || rgbChroma(prev.primaryBg) >= 25
        || rgbChroma(cand.primaryBg) >= 25
    ) {
        return false;
    }
    const prevDarkOnLight = getRgbLuminance(prev.inkColor[0], prev.inkColor[1], prev.inkColor[2])
        < getRgbLuminance(prev.primaryBg[0], prev.primaryBg[1], prev.primaryBg[2]);
    const candDarkOnLight = getRgbLuminance(cand.inkColor[0], cand.inkColor[1], cand.inkColor[2])
        < getRgbLuminance(cand.primaryBg[0], cand.primaryBg[1], cand.primaryBg[2]);
    if (!prevDarkOnLight || !candDarkOnLight) return false;
    const inkDiff = maxRgbDiff(prev.inkColor, cand.inkColor);
    const contrast = getRgbContrast(prev.inkColor, cand.inkColor);
    const xRatio = Math.max(prev.xHeight, cand.xHeight) / Math.max(1, Math.min(prev.xHeight, cand.xHeight));
    const hA = prev.tightBox.y1 - prev.tightBox.y0;
    const hB = cand.tightBox.y1 - cand.tightBox.y0;
    const tightRatio = Math.max(hA, hB) / Math.max(1, Math.min(hA, hB));
    return inkDiff <= 72 && contrast <= 2.8 && (xRatio <= 1.35 || tightRatio <= 1.35);
}

/**
 * 检查两段水平相邻文本间是否存在真实竖向分隔线：
 * 要求距紧致墨迹边缘至少 2px 净空，且在超过 1.3× 行高的纵跨上保持高一致性异色像素。
 */
function hasVerticalDividerBetween(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    left: StitchedLine,
    right: StitchedLine,
): boolean {
    const startX = Math.ceil(left.tightBox.x1) + 2;
    const endX = Math.floor(right.tightBox.x0) - 2;
    if (startX > endX) return false;

    const minH = Math.min(left.tightBox.y1 - left.tightBox.y0, right.tightBox.y1 - right.tightBox.y0);
    const spanH = Math.ceil(minH * 1.35);
    const midY = (Math.max(left.tightBox.y0, right.tightBox.y0) + Math.min(left.tightBox.y1, right.tightBox.y1)) / 2;
    const y0 = Math.max(0, Math.floor(midY - spanH / 2));
    const y1 = Math.min(height, Math.ceil(midY + spanH / 2));
    const rows = y1 - y0;
    if (rows <= minH * 1.3) return false;

    const bg1 = left.primaryBg;
    const bg2 = left.secondaryBg ?? right.secondaryBg;
    for (let x = startX; x <= endX; x += 1) {
        let nonBg = 0;
        let refR = 0;
        let refG = 0;
        let refB = 0;
        let hasRef = false;
        let consistent = 0;
        for (let y = y0; y < y1; y += 1) {
            const o = (y * width + x) * 4;
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            if (distanceToBackgroundModel(r, g, b, bg1, bg2) >= 20) {
                nonBg += 1;
                if (!hasRef) {
                    refR = r;
                    refG = g;
                    refB = b;
                    hasRef = true;
                    consistent += 1;
                } else if (Math.max(Math.abs(r - refR), Math.abs(g - refG), Math.abs(b - refB)) <= 16) {
                    consistent += 1;
                }
            }
        }
        if (nonBg >= rows * 0.8 && consistent >= rows * 0.8) return true;
    }
    return false;
}

/**
 * 检查上下相邻行间是否存在真实水平分隔线：
 * 要求距紧致墨迹上下缘至少 2px 净空，使用背景线段距离避免高亮抗锯齿边误判。
 */
function hasHorizontalDividerBetween(
    pixels: Uint8ClampedArray,
    width: number,
    _height: number,
    upper: StitchedLine,
    lower: StitchedLine,
): boolean {
    const startY = Math.ceil(upper.tightBox.y1) + 2;
    const endY = Math.floor(lower.tightBox.y0) - 2;
    if (startY > endY) return false;

    const x0 = Math.max(0, Math.floor(Math.max(upper.tightBox.x0, lower.tightBox.x0)));
    const x1 = Math.min(width, Math.ceil(Math.min(upper.tightBox.x1, lower.tightBox.x1)));
    const spanW = x1 - x0;
    if (spanW < 12) return false;

    const bg1 = upper.primaryBg;
    const bg2 = upper.secondaryBg ?? lower.secondaryBg;
    for (let y = startY; y <= endY; y += 1) {
        let nonBg = 0;
        let refR = 0;
        let refG = 0;
        let refB = 0;
        let hasRef = false;
        let consistent = 0;
        const rowOff = y * width * 4;
        for (let x = x0; x < x1; x += 1) {
            const o = rowOff + x * 4;
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            if (distanceToBackgroundModel(r, g, b, bg1, bg2) >= 20) {
                nonBg += 1;
                if (!hasRef) {
                    refR = r;
                    refG = g;
                    refB = b;
                    hasRef = true;
                    consistent += 1;
                } else if (Math.max(Math.abs(r - refR), Math.abs(g - refG), Math.abs(b - refB)) <= 16) {
                    consistent += 1;
                }
            }
        }
        if (nonBg >= spanW * 0.8 && consistent >= spanW * 0.8) return true;
    }
    return false;
}

/** 按基线顺序与紧致墨迹间距执行同行拼接。 */
function stitchHorizontalLines(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    glyphLines: readonly LineGlyphMetrics[],
): StitchedLine[] {
    const ordered = glyphLines.map<StitchedLine>(g => ({
        text: g.text,
        tightBox: {...g.tightBox},
        rawBox: {...g.rawBox},
        lineIds: [g.id],
        sourceBoxes: [{...g.tightBox}],
        xHeight: g.xHeight,
        capHeight: Math.max(1, g.capBand[1] - g.capBand[0]),
        baselineY: g.baselineY,
        primaryBg: g.primaryBg,
        ...(g.secondaryBg ? {secondaryBg: g.secondaryBg} : {}),
        inkColor: g.inkColor,
        fontWeight: g.fontWeight,
        fontStyle: g.fontStyle,
        ...(g.containerBox ? {containerBox: {...g.containerBox}} : {}),
        ...(g.isBadgeContainer ? {isBadgeContainer: true} : {}),
        ...(g.preserveSource ? {preserveSource: true} : {}),
        ...(g.isLogoOrIcon ? {isLogoOrIcon: true} : {}),
        ...(g.vertical ? {vertical: true} : {}),
        ...(g.quarterTurn ? {quarterTurn: true} : {}),
        ...(g.guardOnly ? {guardOnly: true} : {}),
    })).sort((a, b) => a.baselineY - b.baselineY || a.tightBox.x0 - b.tightBox.x0);

    const used = new Uint8Array(ordered.length);
    const suffixMinY0 = new Float64Array(ordered.length);
    if (ordered.length > 0) {
        suffixMinY0[ordered.length - 1] = ordered[ordered.length - 1].tightBox.y0;
        for (let k = ordered.length - 2; k >= 0; k -= 1) {
            suffixMinY0[k] = Math.min(ordered[k].tightBox.y0, suffixMinY0[k + 1]);
        }
    }
    const guardLines = ordered.filter(line => line.guardOnly);
    const stitched: StitchedLine[] = [];

    for (let i = 0; i < ordered.length; i += 1) {
        if (used[i]) continue;
        used[i] = 1;
        let merged = ordered[i];
        if (!isNonMergeable(merged)) {
            let mergedAny = true;
            while (mergedAny) {
                mergedAny = false;
                for (let j = i + 1; j < ordered.length; j += 1) {
                    if (suffixMinY0[j] > merged.tightBox.y1) break;
                    if (used[j]) continue;
                    const nxt = ordered[j];
                    if (isNonMergeable(nxt)) continue;
                    if (
                        (merged.isBadgeContainer || nxt.isBadgeContainer)
                        && !(merged.isBadgeContainer && nxt.isBadgeContainer && sharesSameContainer(merged.containerBox, nxt.containerBox))
                    ) {
                        continue;
                    }
                    const minH = Math.min(merged.tightBox.y1 - merged.tightBox.y0, nxt.tightBox.y1 - nxt.tightBox.y0);
                    const vOv = Math.min(merged.tightBox.y1, nxt.tightBox.y1) - Math.max(merged.tightBox.y0, nxt.tightBox.y0);
                    const [left, right] = merged.tightBox.x0 <= nxt.tightBox.x0 ? [merged, nxt] : [nxt, merged];
                    const gapX = right.tightBox.x0 - left.tightBox.x1;
                    const unionRaw = unionBox(left.rawBox, right.rawBox);
                    const blockedByGuard = guardLines.some(guard =>
                        guard.rawBox.x0 < unionRaw.x1
                        && guard.rawBox.x1 > unionRaw.x0
                        && guard.rawBox.y0 < unionRaw.y1
                        && guard.rawBox.y1 > unionRaw.y0,
                    );
                    if (
                        vOv >= minH * 0.55
                        && gapX >= -minH * 0.15
                        && gapX <= minH * 1.1
                        && !blockedByGuard
                        && sharesBackground(merged, nxt)
                        && sameTextStyle(merged, nxt)
                        && !hasVerticalDividerBetween(pixels, width, height, left, right)
                    ) {
                        used[j] = 1;
                        mergedAny = true;
                        merged = {
                            ...left,
                            text: `${left.text} ${right.text}`,
                            tightBox: unionBox(left.tightBox, right.tightBox),
                            rawBox: unionBox(left.rawBox, right.rawBox),
                            lineIds: [...left.lineIds, ...right.lineIds],
                            sourceBoxes: [...left.sourceBoxes, ...right.sourceBoxes],
                            xHeight: Math.round((left.xHeight + right.xHeight) / 2),
                            capHeight: Math.round((left.capHeight + right.capHeight) / 2),
                            baselineY: Math.round((left.baselineY + right.baselineY) / 2),
                            ...(left.secondaryBg || right.secondaryBg ? {secondaryBg: left.secondaryBg ?? right.secondaryBg} : {}),
                            ...(merged.isBadgeContainer && nxt.isBadgeContainer && merged.containerBox && nxt.containerBox
                                ? {containerBox: unionBox(merged.containerBox, nxt.containerBox), isBadgeContainer: true}
                                : {}),
                            ...(left.isLogoOrIcon || right.isLogoOrIcon ? {isLogoOrIcon: true} : {}),
                        };
                    }
                }
            }
        }
        if (!merged.isBadgeContainer && merged.lineIds.length > 1 && !isNonMergeable(merged)) {
            const containerBox = detectFilledBadgeContainer(
                pixels,
                width,
                height,
                merged.tightBox,
                merged.primaryBg,
                merged.secondaryBg,
            );
            if (containerBox) {
                merged = {...merged, containerBox, isBadgeContainer: true};
            }
        }
        stitched.push(merged);
    }
    return stitched;
}

interface CutLeaf {
    readonly items: readonly StitchedLine[];
    readonly bbox: ImageBox;
    readonly depth: number;
    readonly splitAxis: 'x' | 'y' | 'leaf';
}

function itemsBounds(items: readonly StitchedLine[]): ImageBox {
    let box = items[0].tightBox;
    for (let i = 1; i < items.length; i += 1) box = unionBox(box, items[i].tightBox);
    return {...box};
}

/** 在给定条目集合内查找最宽的垂直空白沟谷，并要求左右两侧存在纵向交叠，避免误拆上下堆叠标题。 */
function findBestXGutter(items: readonly StitchedLine[]): number | undefined {
    const n = items.length;
    if (n < 2) return undefined;
    const medianH = medianNumber(items.map(item => Math.max(1, item.tightBox.y1 - item.tightBox.y0)));
    const minGap = Math.max(16, medianH * 1.1);
    const sorted = [...items].sort((a, b) => a.tightBox.x0 - b.tightBox.x0);
    const suffixY0 = new Float64Array(n);
    const suffixY1 = new Float64Array(n);
    suffixY0[n - 1] = sorted[n - 1].tightBox.y0;
    suffixY1[n - 1] = sorted[n - 1].tightBox.y1;
    for (let i = n - 2; i >= 0; i -= 1) {
        const box = sorted[i].tightBox;
        suffixY0[i] = Math.min(box.y0, suffixY0[i + 1]);
        suffixY1[i] = Math.max(box.y1, suffixY1[i + 1]);
    }
    let endX = sorted[0].tightBox.x1;
    let leftY0 = sorted[0].tightBox.y0;
    let leftY1 = sorted[0].tightBox.y1;
    let bestGap = 0;
    let bestSplit: number | undefined;
    for (let i = 1; i < n; i += 1) {
        const curBox = sorted[i].tightBox;
        const gap = curBox.x0 - endX;
        if (gap >= minGap && gap > bestGap && Math.min(leftY1, suffixY1[i]) > Math.max(leftY0, suffixY0[i])) {
            bestGap = gap;
            bestSplit = (endX + curBox.x0) / 2;
        }
        if (curBox.x1 > endX) endX = curBox.x1;
        leftY0 = Math.min(leftY0, curBox.y0);
        leftY1 = Math.max(leftY1, curBox.y1);
    }
    return bestSplit;
}

/** 递归 XY-Cut：先尝试隔离单栏标题/页脚带与多栏正文带，再切分真实并排栏，避免标题随列错位。 */
function partitionColumns(items: readonly StitchedLine[], depth: number, splitAxis: 'x' | 'y' | 'leaf'): CutLeaf[] {
    if (items.length === 0) return [];
    if (items.length >= 3) {
        const medianH = medianNumber(items.map(item => Math.max(1, item.tightBox.y1 - item.tightBox.y0)));
        const minYGap = Math.max(10, medianH * 0.5);
        const sortedY = [...items].sort((a, b) => a.tightBox.y0 - b.tightBox.y0);
        let endY = sortedY[0].tightBox.y1;
        let bestSplitY: number | undefined;
        let bestScore = 0;
        for (let i = 1; i < sortedY.length; i += 1) {
            const gap = sortedY[i].tightBox.y0 - endY;
            if (gap >= minYGap) {
                const top = sortedY.slice(0, i);
                const bottom = sortedY.slice(i);
                const topSplit = findBestXGutter(top) !== undefined;
                const bottomSplit = findBestXGutter(bottom) !== undefined;
                if (topSplit !== bottomSplit && gap > bestScore) {
                    bestScore = gap;
                    bestSplitY = (endY + sortedY[i].tightBox.y0) / 2;
                }
            }
            if (sortedY[i].tightBox.y1 > endY) endY = sortedY[i].tightBox.y1;
        }
        if (bestSplitY !== undefined) {
            const top = items.filter(item => item.tightBox.y1 <= bestSplitY);
            const bottom = items.filter(item => item.tightBox.y0 >= bestSplitY);
            return [
                ...partitionColumns(top, depth + 1, 'y'),
                ...partitionColumns(bottom, depth + 1, 'y'),
            ];
        }
    }

    const xSplit = findBestXGutter(items);
    if (xSplit !== undefined) {
        const left = items.filter(item => item.tightBox.x1 <= xSplit);
        const right = items.filter(item => item.tightBox.x0 >= xSplit);
        return [
            ...partitionColumns(left, depth + 1, 'x'),
            ...partitionColumns(right, depth + 1, 'x'),
        ];
    }

    return [{items, bbox: itemsBounds(items), depth, splitAxis}];
}

function dominantFontStyle(members: readonly StitchedLine[]): ImageFontStyle {
    const counts: Record<ImageFontStyle, number> = {sans: 0, serif: 0, mono: 0};
    for (const member of members) counts[member.fontStyle] += 1;
    let best: ImageFontStyle = members[0].fontStyle;
    let bestCount = counts[best];
    for (const style of ['sans', 'serif', 'mono'] as const) {
        if (counts[style] > bestCount) {
            best = style;
            bestCount = counts[style];
        }
    }
    return best;
}

/** 在单个栏叶子内执行基于 tightBox、xHeight 与 baselinePitch 的纵向段落聚合。 */
function groupColumnParagraphs(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    items: readonly StitchedLine[],
    columnId: number,
    startParagraphId: number,
    guardItems: readonly StitchedLine[],
): LayoutParagraph[] {
    const ordered = [...items].sort((a, b) => a.tightBox.y0 - b.tightBox.y0 || a.tightBox.x0 - b.tightBox.x0);
    const colBounds = itemsBounds(ordered);
    const columnWidth = colBounds.x1 - colBounds.x0;
    const used = new Uint8Array(ordered.length);
    const paragraphs: LayoutParagraph[] = [];
    let nextId = startParagraphId;

    for (let i = 0; i < ordered.length; i += 1) {
        if (used[i]) continue;
        used[i] = 1;
        const first = ordered[i];
        const members: StitchedLine[] = [first];
        const memberSet = new Set<StitchedLine>([first]);
        let bbox = {...first.tightBox};
        let rawBox = {...first.rawBox};
        let minL = first.tightBox.x0;
        let maxL = first.tightBox.x0;
        let minR = first.tightBox.x1;
        let maxR = first.tightBox.x1;
        let minC = (first.tightBox.x0 + first.tightBox.x1) / 2;
        let maxC = minC;

        if (!isNonMergeable(first) && !first.isBadgeContainer) {
            for (let j = i + 1; j < ordered.length; j += 1) {
                if (used[j]) continue;
                const prev = members[members.length - 1];
                const cand = ordered[j];
                if (isNonMergeable(cand) || cand.isBadgeContainer) continue;
                if (isMetadataRowBoundary(prev, cand, columnWidth)) continue;

                const prevH = prev.tightBox.y1 - prev.tightBox.y0;
                const candH = cand.tightBox.y1 - cand.tightBox.y0;
                const smallH = Math.min(prevH, candH);
                const refH = Math.max(prevH, candH);
                const gap = cand.tightBox.y0 - prev.tightBox.y1;
                const pitch = cand.baselineY - prev.baselineY;
                const refSize = Math.max(prev.xHeight, cand.xHeight);

                if (gap > Math.max(refH * 1.35, refSize * 2.0)) break;
                if (gap < -smallH * 0.2 || pitch > Math.max(refH * 2.35, refSize * 3.1)) continue;
                const styleCompatible = sameTextStyle(prev, cand)
                    || isTightCenteredCardContinuation(prev, cand, width, gap, smallH);
                if (!styleCompatible || !sharesBackground(prev, cand)) continue;

                const prevW = prev.tightBox.x1 - prev.tightBox.x0;
                const candW = cand.tightBox.x1 - cand.tightBox.x0;
                const xOv = Math.min(prev.tightBox.x1, cand.tightBox.x1) - Math.max(prev.tightBox.x0, cand.tightBox.x0);
                if (xOv < Math.min(prevW, candW) * 0.5) continue;

                const cL = Math.min(minL, cand.tightBox.x0);
                const cMaxL = Math.max(maxL, cand.tightBox.x0);
                const cR = Math.min(minR, cand.tightBox.x1);
                const cMaxR = Math.max(maxR, cand.tightBox.x1);
                const cx = (cand.tightBox.x0 + cand.tightBox.x1) / 2;
                const cC = Math.min(minC, cx);
                const cMaxC = Math.max(maxC, cx);
                const tol = smallH * 0.85;
                if (cMaxL - cL > tol && cMaxR - cR > tol && cMaxC - cC > tol) continue;
                if (/[.!?。！？]$/u.test(prev.text.trim()) && prevW < candW * 0.72) continue;

                const nextBox = unionBox(bbox, cand.tightBox);
                const nextRawBox = unionBox(rawBox, cand.rawBox);
                let obstructed = false;
                for (let k = 0; k < ordered.length; k += 1) {
                    const other = ordered[k];
                    if (other.tightBox.y0 >= nextBox.y1) break;
                    if (
                        k !== j
                        && !memberSet.has(other)
                        && other.tightBox.x0 < nextBox.x1
                        && other.tightBox.x1 > nextBox.x0
                        && other.tightBox.y1 > nextBox.y0
                    ) {
                        obstructed = true;
                        break;
                    }
                }
                if (!obstructed) {
                    obstructed = guardItems.some(guard =>
                        guard.rawBox.x0 < nextRawBox.x1
                        && guard.rawBox.x1 > nextRawBox.x0
                        && guard.rawBox.y0 < nextRawBox.y1
                        && guard.rawBox.y1 > nextRawBox.y0,
                    );
                }
                if (obstructed) continue;
                if (hasHorizontalDividerBetween(pixels, width, height, prev, cand)) continue;

                used[j] = 1;
                members.push(cand);
                memberSet.add(cand);
                bbox = nextBox;
                rawBox = nextRawBox;
                minL = cL;
                maxL = cMaxL;
                minR = cR;
                maxR = cMaxR;
                minC = cC;
                maxC = cMaxC;
            }
        }

        const positivePitches: number[] = [];
        for (let m = 1; m < members.length; m += 1) {
            const delta = members[m].baselineY - members[m - 1].baselineY;
            if (delta > 0) positivePitches.push(delta);
        }
        const secondaryBg = members.find(m => m.secondaryBg)?.secondaryBg;
        paragraphs.push({
            id: nextId++,
            text: members.map(m => m.text).join(' '),
            bbox,
            rawBox,
            lineIds: members.flatMap(m => m.lineIds),
            sourceBoxes: members.flatMap(m => m.sourceBoxes),
            primaryBg: members[0].primaryBg,
            ...(secondaryBg ? {secondaryBg} : {}),
            inkColor: members[0].inkColor,
            xHeight: medianNumber(members.map(m => m.xHeight)),
            capHeight: medianNumber(members.map(m => m.capHeight)),
            baselinePitch: positivePitches.length > 0 ? medianNumber(positivePitches) : 0,
            fontWeight: weightedMedianFontWeight(members),
            fontStyle: dominantFontStyle(members),
            align: 'left',
            columnId,
            ...(members.length === 1 && members[0].containerBox ? {containerBox: {...members[0].containerBox}} : {}),
            ...(members.length === 1 && members[0].isBadgeContainer ? {isBadgeContainer: true} : {}),
            ...(members.some(m => m.preserveSource) ? {preserveSource: true} : {}),
            ...(members.some(m => m.isLogoOrIcon) ? {isLogoOrIcon: true} : {}),
        });
    }
    return paragraphs;
}

/**
 * 基于水平像素跳变投影将 Cloud Vision 多行段落框切分为单行框，
 * 天然免疫纯色、深色模式与高亮背景色带（单色横带与左右边界仅有 <=2 次跳变）。
 */
export function splitMultiLineParagraphBox(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    box: ImageBox,
): ImageBox[] {
    const x0 = Math.max(0, Math.min(width, Math.floor(box.x0)));
    const y0 = Math.max(0, Math.min(height, Math.floor(box.y0)));
    const x1 = Math.max(0, Math.min(width, Math.ceil(box.x1)));
    const y1 = Math.max(0, Math.min(height, Math.ceil(box.y1)));
    if (x1 <= x0 || y1 <= y0) return [];
    const clamped: ImageBox = {x0, y0, x1, y1};
    if (y1 - y0 < 12 || x1 - x0 < 4) return [clamped];

    const bands: Array<{y0: number; y1: number}> = [];
    let bandStart = -1;
    for (let y = y0; y < y1; y += 1) {
        const rowOff = y * width * 4;
        let transitions = 0;
        let prevIdx = rowOff + x0 * 4;
        for (let x = x0 + 1; x < x1; x += 1) {
            const curIdx = rowOff + x * 4;
            if (pixels[curIdx + 3] >= 32 || pixels[prevIdx + 3] >= 32) {
                const diff = Math.max(
                    Math.abs(pixels[prevIdx] - pixels[curIdx]),
                    Math.abs(pixels[prevIdx + 1] - pixels[curIdx + 1]),
                    Math.abs(pixels[prevIdx + 2] - pixels[curIdx + 2]),
                );
                if (diff >= 40) transitions += 1;
            }
            prevIdx = curIdx;
            if (transitions >= 3) break;
        }
        if (transitions >= 3) {
            if (bandStart < 0) bandStart = y;
        } else if (bandStart >= 0) {
            bands.push({y0: bandStart, y1: y});
            bandStart = -1;
        }
    }
    if (bandStart >= 0) bands.push({y0: bandStart, y1});
    if (bands.length <= 1) return [clamped];

    // 将与邻近行间距 <=4px 的极矮片段（如 i/j 顶部圆点或标点）并回相邻行。
    const merged: Array<{y0: number; y1: number}> = [bands[0]];
    for (let i = 1; i < bands.length; i += 1) {
        const prev = merged[merged.length - 1];
        const curr = bands[i];
        const prevH = prev.y1 - prev.y0;
        const currH = curr.y1 - curr.y0;
        const gap = curr.y0 - prev.y1;
        if (gap <= 4 && (prevH <= 5 || currH <= 5)) {
            prev.y1 = curr.y1;
        } else {
            merged.push(curr);
        }
    }
    if (merged.length <= 1) return [clamped];
    return merged.map(band => ({x0, y0: band.y0, x1, y1: band.y1}));
}

/** 将 Cloud Vision [0..1000] 归一化边界框转换为原图像素坐标并贴合真实墨迹紧框。 */
export function snapNormalizedBoxesToInk(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    normalizedBoxes: readonly ImageBox[],
): ImageBox[] {
    if (normalizedBoxes.length === 0) return [];
    const lines: LayoutLineInput[] = normalizedBoxes.map(box => {
        const x0 = Math.max(0, Math.min(1000, box.x0)) * width / 1000;
        const y0 = Math.max(0, Math.min(1000, box.y0)) * height / 1000;
        const x1 = Math.max(x0 + 1, Math.min(1000, box.x1) * width / 1000);
        const y1 = Math.max(y0 + 1, Math.min(1000, box.y1) * height / 1000);
        return {
            text: '',
            bbox: {
                x0: Math.min(width - 1, Math.floor(x0)),
                y0: Math.min(height - 1, Math.floor(y0)),
                x1: Math.min(width, Math.ceil(x1)),
                y1: Math.min(height, Math.ceil(y1)),
            },
        };
    });
    return analyzePageGlyphs(pixels, width, height, lines, {includeStrokeMasks: false})
        .lines
        .map(line => line.tightBox);
}

/** 整页版面分析主入口：执行单遍字形分解、同行拼接、递归分栏、段落聚合及零扫描对齐推导。 */
export function analyzePageLayoutIR(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    lines: readonly LayoutLineInput[],
    options: GlyphDecompositionOptions = {},
): PageLayoutIR {
    const glyphs = analyzePageGlyphs(pixels, width, height, lines, options);
    const stitched = stitchHorizontalLines(pixels, width, height, glyphs.lines);
    const guardItems = stitched.filter(item => item.guardOnly);
    const contentItems = stitched.filter(item => !item.guardOnly);
    const leaves = partitionColumns(contentItems, 0, 'leaf');

    const columns: LayoutColumn[] = [];
    const rawParagraphs: LayoutParagraph[] = [];
    for (let colIdx = 0; colIdx < leaves.length; colIdx += 1) {
        const leaf = leaves[colIdx];
        const colParagraphs = groupColumnParagraphs(pixels, width, height, leaf.items, colIdx, rawParagraphs.length, guardItems);
        rawParagraphs.push(...colParagraphs);
        columns.push({
            id: colIdx,
            bbox: leaf.bbox,
            paragraphIds: colParagraphs.map(p => p.id),
            depth: leaf.depth,
            splitAxis: leaf.splitAxis,
        });
    }

    const withInlineSiblings = rawParagraphs.map(para => {
        if (para.sourceBoxes.length !== 1 || para.isBadgeContainer) return para;
        const paraH = Math.max(1, para.bbox.y1 - para.bbox.y0);
        const maxGap = Math.max(paraH * 4, 80);
        const ownIds = new Set(para.lineIds);
        const hasLeft = glyphs.lines.some(other => {
            if (ownIds.has(other.id)) return false;
            const otherBox = other.tightBox;
            const minH = Math.min(paraH, Math.max(1, otherBox.y1 - otherBox.y0));
            const vOv = Math.min(para.bbox.y1, otherBox.y1) - Math.max(para.bbox.y0, otherBox.y0);
            const gapX = para.bbox.x0 - otherBox.x1;
            return vOv >= minH * 0.5 && gapX >= -4 && gapX <= maxGap;
        });
        return hasLeft ? {...para, hasLeftInlineSibling: true} : para;
    });

    const alignments = inferPageAlignments({
        width,
        height,
        lines: glyphs.lines,
        paragraphs: withInlineSiblings,
        columns,
    });
    const paragraphs = withInlineSiblings.map(para => ({
        ...para,
        align: alignments.get(para.id)!,
    }));

    return analyzeArticleLayout({
        width,
        height,
        isOpaquePage: glyphs.isOpaquePage,
        lines: glyphs.lines,
        paragraphs,
        columns,
    });
}
