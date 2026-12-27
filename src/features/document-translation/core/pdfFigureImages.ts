/**
 * @file src/features/document-translation/core/pdfFigureImages.ts
 * 文件职责：定义 PDF 内嵌光栅插图/架构图的识别目标收集、图表标签可译性过滤、按图框边界分组及按阅读页码排序的纯领域算法。
 * 主要内容：提供稳定的插图键值与目标区域提取（自动剔除微小图标与整页底图），精准区分架构图节点词（如 MatMul、SoftMax、Scale、Mask (opt.)、Add & Norm）与应保留的单字母数学变量（Q、K、V、h、N×、纯数字刻度），并支持基于视觉分隔线的多行图框标签归组。
 * 模块边界：纯数据与几何逻辑模块，不访问 DOM、Canvas、PDF.js、OCR 运行时或翻译网络服务。
 */

import type {ParsedDocument, PdfDocumentPage, PdfPreservedRegion} from './document';
import type {Rectangle} from './pdfLayoutGeometry';

export interface PdfFigureImageTarget {
    key: string;
    pageNumber: number;
    regionId: string;
    /** 未旋转内容坐标系（rotation = 0）中的光栅插图精确包围盒。 */
    rect: Rectangle;
}

export interface PdfTranslatedFigureLine {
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

export interface PdfTranslatedFigureImage {
    key: string;
    pageNumber: number;
    regionId: string;
    /** 未旋转内容坐标系中的绘制矩形，与 PdfFigureImageTarget.rect 一致。 */
    rect: Rectangle;
    bytes: Uint8Array;
    format: 'png' | 'jpeg';
    width: number;
    height: number;
    lines: PdfTranslatedFigureLine[];
    /** OCR 未检测到任何需要替换的可译文字时标记为 true，避免覆盖原图或反复重试。 */
    unchanged?: boolean;
}

export interface PdfFigureOcrBox {
    text: string;
    bbox: {x0: number; y0: number; x1: number; y1: number};
    confidence?: number;
    vertical?: boolean;
    quarterTurn?: 1 | -1;
}

export interface PdfFigureGroupedBox {
    text: string;
    bbox: {x0: number; y0: number; x1: number; y1: number};
    sourceBoxes: Array<{x0: number; y0: number; x1: number; y1: number}>;
    translatable: boolean;
    vertical?: boolean;
    quarterTurn?: 1 | -1;
    textAlign?: 'left' | 'center' | 'right';
    fontSize: number;
}

const MIN_FIGURE_WIDTH = 36;
const MIN_FIGURE_HEIGHT = 24;
const MAX_PAGE_COVERAGE = 0.92;

const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const PURE_NUMBER_OR_UNIT = /^[<>≤≥~±+\-−]?\d[\d.,\s/×x^eE+\-−]*[a-zA-Z%]*$/u;
const MULTIPLIER_SYMBOL = /^[A-Za-z]\s*[x×]$/u;
const ANGLE_TOKEN = /^<[A-Za-z0-9_\-/]+>$/u;
const URL_TOKEN = /^(?:https?:\/\/|www\.)\S+$/iu;
const SHORT_SYMBOL_OR_UNIT = /^(?:d[a-z]|x\d|y\d|z\d|h\d|q\d|k\d|v\d|w\d|b\d|dx|dy|dt|ln|pi|eq|vs|ms|us|ns|px|pt|em|hz|kb|mb|gb|tb|cm|mm|km|kg|id|ok)$/iu;
const NUMBER_ABBREV = /^no\.$/iu;
const CODE_INDEX = /^[A-Z]\d+[a-z]?$/u;

export function pdfFigureImageKey(pageNumber: number, regionId: string): string {
    return `${pageNumber}:${regionId}`;
}

function pageContentSize(page: PdfDocumentPage): {width: number; height: number} {
    const quarterTurn = page.rotation === 90 || page.rotation === 270;
    return {
        width: quarterTurn ? page.height : page.width,
        height: quarterTurn ? page.width : page.height,
    };
}

function clampRegionRect(region: PdfPreservedRegion, pageWidth: number, pageHeight: number): Rectangle | undefined {
    const raw = region.imageRect ?? region;
    if (![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite)) return undefined;
    const x = Math.max(0, raw.x);
    const y = Math.max(0, raw.y);
    const r = Math.min(pageWidth, raw.x + raw.width);
    const b = Math.min(pageHeight, raw.y + raw.height);
    const width = r - x;
    const height = b - y;
    if (width < MIN_FIGURE_WIDTH || height < MIN_FIGURE_HEIGHT) return undefined;
    const pageArea = Math.max(1, pageWidth * pageHeight);
    if ((width * height) / pageArea >= MAX_PAGE_COVERAGE) return undefined;
    return {x, y, width, height};
}

/** 判断文本块中心是否落在插图矩形内（避免将透明遮罩或译文叠加到光栅插图或已译插图之上）。 */
export function isBlockCoveredByFigureRect(block: Rectangle, rect: Rectangle, tolerance = 1): boolean {
    if (!(block.width > 0) || !(block.height > 0) || !(rect.width > 0) || !(rect.height > 0)) return false;
    const cx = block.x + block.width / 2;
    const cy = block.y + block.height / 2;
    return cx >= rect.x - tolerance
        && cx <= rect.x + rect.width + tolerance
        && cy >= rect.y - tolerance
        && cy <= rect.y + rect.height + tolerance;
}

/** 判断候选 OCR 区域是否大部分已被光栅插图目标覆盖（避免混合页重复 OCR 同一张插图）。 */
export function isRegionCoveredByFigureRect(region: Rectangle, rect: Rectangle, minOverlapRatio = 0.7): boolean {
    if (!(region.width > 0) || !(region.height > 0) || !(rect.width > 0) || !(rect.height > 0)) return false;
    const ox = Math.min(region.x + region.width, rect.x + rect.width) - Math.max(region.x, rect.x);
    const oy = Math.min(region.y + region.height, rect.y + rect.height) - Math.max(region.y, rect.y);
    return ox >= region.width * minOverlapRatio && oy >= region.height * minOverlapRatio;
}

/** 收集数字 PDF 中包含嵌入光栅位图的插图目标（跳过整页扫描页、微小装饰图标及全页背景水印）。 */
export function collectPdfFigureImageTargets(document: ParsedDocument | null | undefined): PdfFigureImageTarget[] {
    if (document?.binary?.kind !== 'pdf') return [];
    const targets: PdfFigureImageTarget[] = [];
    for (const page of document.binary.pages) {
        if (page.scanned) continue;
        const {width, height} = pageContentSize(page);
        for (const region of page.preservedRegions ?? []) {
            if (region.kind !== 'figure' || !region.hasRasterImage) continue;
            const rect = clampRegionRect(region, width, height);
            if (!rect) continue;
            targets.push({
                key: pdfFigureImageKey(page.pageNumber, region.id),
                pageNumber: page.pageNumber,
                regionId: region.id,
                rect,
            });
        }
    }
    return targets;
}

/** 按当前阅读页优先、后续页顺延、前序页殿后的顺序排列待译插图目标。 */
export function prioritizePdfFigureTargets(
    targets: readonly PdfFigureImageTarget[],
    currentPage: number,
): PdfFigureImageTarget[] {
    if (targets.length <= 1) return [...targets];
    const safePage = Number.isFinite(currentPage) && currentPage >= 1 ? Math.floor(currentPage) : 1;
    const forward = targets.filter(target => target.pageNumber >= safePage);
    const earlier = targets.filter(target => target.pageNumber < safePage);
    return [...forward, ...earlier];
}

/** 从同页版面块中检索紧邻目标插图（下方优先、上方次之）的图注文本，供插图标签翻译消歧。 */
export function extractFigureContextCaption(
    page: PdfDocumentPage,
    targetRect: Rectangle,
): string | undefined {
    if (!page.blocks.length
        || ![targetRect.x, targetRect.y, targetRect.width, targetRect.height].every(Number.isFinite)
        || targetRect.width <= 0
        || targetRect.height <= 0) {
        return undefined;
    }
    const tx0 = targetRect.x;
    const ty0 = targetRect.y;
    const tx1 = targetRect.x + targetRect.width;
    const ty1 = targetRect.y + targetRect.height;
    const tMidX = (tx0 + tx1) / 2;
    const maxVerticalGap = Math.max(80, page.height * 0.14);

    let bestText: string | undefined;
    let bestScore = Infinity;
    for (const block of page.blocks) {
        if (block.kind !== 'caption') continue;
        const text = (block.source ?? block.lines?.map(line => line.text).join(' ') ?? '').replace(/\s+/gu, ' ').trim();
        if (!text) continue;
        const bx0 = block.x;
        const by0 = block.y;
        const bx1 = block.x + block.width;
        const by1 = block.y + block.height;
        const overlapX = Math.min(tx1, bx1) - Math.max(tx0, bx0);
        const minW = Math.max(1, Math.min(targetRect.width, block.width));
        if (overlapX < Math.min(12, minW * 0.25)) continue;

        const belowGap = by0 >= ty1 - 12 ? Math.max(0, by0 - ty1) : Infinity;
        const aboveGap = by1 <= ty0 + 12 ? Math.max(0, ty0 - by1) : Infinity;
        const verticalGap = Math.min(belowGap, aboveGap);
        if (verticalGap > maxVerticalGap) continue;

        const bMidX = (bx0 + bx1) / 2;
        const score = verticalGap + Math.abs(tMidX - bMidX) * 0.1 + (belowGap <= aboveGap ? 0 : 4);
        if (score < bestScore) {
            bestScore = score;
            bestText = text;
        }
    }
    return bestText;
}

function isTranslatableWordToken(word: string): boolean {
    const wrapped = word.replace(/^[([{"“'‘+]+|[)\]}"”'’,;:!?]+$/gu, '');
    if (NUMBER_ABBREV.test(wrapped)) return false;
    const clean = wrapped.replace(/\.+$/gu, '');
    return clean.length >= 2
        && !PURE_NUMBER_OR_UNIT.test(clean)
        && !MULTIPLIER_SYMBOL.test(clean)
        && !SHORT_SYMBOL_OR_UNIT.test(clean)
        && !CODE_INDEX.test(clean)
        && /[A-Za-z]{2,}/u.test(clean);
}

/**
 * 判断架构图/流程图/信息图中的 OCR 文本是否应翻译：
 * 保留单字母数学变量（Q、K、V、h、N）、乘数记号（N×/Nx）、纯数字刻度与特殊令牌（<EOS>、<pad>），
 * 放行有意义的英文词条与节点短语（如 MatMul、SoftMax、Scale、Linear、Concat、Mask (opt.)、Add & Norm、Feed Forward、Yes/No）及中日韩文字。
 */
export function isTranslatableDiagramImageText(text: string): boolean {
    const trimmed = text.replace(/\s+/gu, ' ').trim();
    if (!trimmed) return false;
    if (CJK_SCRIPT.test(trimmed)) return true;
    if (PURE_NUMBER_OR_UNIT.test(trimmed) || MULTIPLIER_SYMBOL.test(trimmed) || ANGLE_TOKEN.test(trimmed)
        || URL_TOKEN.test(trimmed) || CODE_INDEX.test(trimmed)) {
        return false;
    }
    return trimmed.split(/\s+/u).filter(Boolean).some(isTranslatableWordToken);
}

function boxWidth(bbox: {x0: number; x1: number}): number {
    return Math.max(0, bbox.x1 - bbox.x0);
}

function boxHeight(bbox: {y0: number; y1: number}): number {
    return Math.max(0, bbox.y1 - bbox.y0);
}

function unionBbox(
    a: {x0: number; y0: number; x1: number; y1: number},
    b: {x0: number; y0: number; x1: number; y1: number},
): {x0: number; y0: number; x1: number; y1: number} {
    return {
        x0: Math.min(a.x0, b.x0),
        y0: Math.min(a.y0, b.y0),
        x1: Math.max(a.x1, b.x1),
        y1: Math.max(a.y1, b.y1),
    };
}

interface WorkingDiagramLine extends PdfFigureOcrBox {
    sourceBoxes: Array<{x0: number; y0: number; x1: number; y1: number}>;
}

function joinDiagramText(acc: string, next: string): string {
    if (!acc) return next;
    if (CJK_SCRIPT.test(acc.slice(-1)) && CJK_SCRIPT.test(next[0])) return acc + next;
    if (/\p{L}-$/u.test(acc) && /^\p{L}/u.test(next)) return acc + next;
    if (/^[,.;:!?)\]}]/u.test(next) || /[([{]$/u.test(acc)) return acc + next;
    return `${acc} ${next}`;
}

/**
 * 将同一图框内同行相邻碎片（如 Add + & Norm、Time + (s)）及折行排布的多行标签（如 Scaled Dot-Product / Attention、Feed / Forward）
 * 归并成单个语义短语以便整句翻译，同时通过可选视觉分隔线检测阻止跨方框或跨箭头误合并。
 */
export function groupDiagramOcrLines(
    lines: readonly PdfFigureOcrBox[],
    hasBarrierBetween?: (upper: PdfFigureOcrBox, lower: PdfFigureOcrBox) => boolean,
): PdfFigureGroupedBox[] {
    const cleaned = lines
        .filter(line => {
            const text = line.text.replace(/\s+/gu, ' ').trim();
            const b = line.bbox;
            return Boolean(text)
                && [b.x0, b.y0, b.x1, b.y1].every(Number.isFinite)
                && b.x1 > b.x0 && b.y1 > b.y0;
        })
        .map(line => ({...line, text: line.text.replace(/\s+/gu, ' ').trim()}));

    // 先安全合并同行紧邻的水平碎片（保留各自原始物理源框，受视觉分隔线与紧距上限约束）。
    const horizSorted = [...cleaned].sort((a, b) => a.bbox.x0 - b.bbox.x0 || a.bbox.y0 - b.bbox.y0);
    const horizUsed = new Set<number>();
    const mergedHorizontal: WorkingDiagramLine[] = [];

    for (let i = 0; i < horizSorted.length; i += 1) {
        if (horizUsed.has(i)) continue;
        const seed = horizSorted[i];
        horizUsed.add(i);
        const parts: PdfFigureOcrBox[] = [seed];
        let bounds = {...seed.bbox};
        let current = seed;
        let combinedText = seed.text;

        if (!seed.vertical && !seed.quarterTurn && !PURE_NUMBER_OR_UNIT.test(seed.text)) {
            for (let j = i + 1; j < horizSorted.length; j += 1) {
                if (horizUsed.has(j)) continue;
                const candidate = horizSorted[j];
                if (candidate.vertical || candidate.quarterTurn || PURE_NUMBER_OR_UNIT.test(candidate.text)) continue;
                const curH = boxHeight(current.bbox);
                const candH = boxHeight(candidate.bbox);
                const minH = Math.max(1, Math.min(curH, candH));
                const gap = candidate.bbox.x0 - current.bbox.x1;
                if (gap > curH * 0.85) break;
                if (gap < -minH * 0.15) continue;
                if (Math.max(curH, candH) / minH > 1.35) continue;
                const vertOverlap = Math.min(current.bbox.y1, candidate.bbox.y1) - Math.max(current.bbox.y0, candidate.bbox.y0);
                const curMidY = (current.bbox.y0 + current.bbox.y1) / 2;
                const candMidY = (candidate.bbox.y0 + candidate.bbox.y1) / 2;
                if (vertOverlap < minH * 0.55 || Math.abs(curMidY - candMidY) > minH * 0.35) continue;
                if (!isTranslatableDiagramImageText(combinedText) && !isTranslatableDiagramImageText(candidate.text)) continue;
                if (hasBarrierBetween?.(current, candidate)) continue;

                horizUsed.add(j);
                parts.push(candidate);
                bounds = unionBbox(bounds, candidate.bbox);
                combinedText = joinDiagramText(combinedText, candidate.text);
                current = candidate;
            }
        }

        mergedHorizontal.push({
            ...seed,
            text: combinedText,
            bbox: bounds,
            sourceBoxes: parts.map(part => ({...part.bbox})),
        });
    }

    const valid = mergedHorizontal.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    const used = new Set<number>();
    const groups: PdfFigureGroupedBox[] = [];

    for (let index = 0; index < valid.length; index += 1) {
        if (used.has(index)) continue;
        const seed = valid[index];
        used.add(index);
        const seedTranslatable = isTranslatableDiagramImageText(seed.text);
        const members: WorkingDiagramLine[] = [seed];
        let bounds = {...seed.bbox};

        if (seedTranslatable && !seed.vertical && !seed.quarterTurn) {
            let current = seed;
            const seedH = boxHeight(seed.bbox);
            for (let nextIndex = index + 1; nextIndex < valid.length; nextIndex += 1) {
                if (used.has(nextIndex)) continue;
                const candidate = valid[nextIndex];
                if (candidate.vertical || candidate.quarterTurn) continue;
                const gap = candidate.bbox.y0 - current.bbox.y1;
                if (gap > Math.max(seedH, boxHeight(current.bbox)) * 1.05) {
                    if (candidate.bbox.y0 - bounds.y1 > seedH * 2.2) break;
                    continue;
                }
                if (gap < -Math.min(seedH, boxHeight(candidate.bbox)) * 0.25) continue;
                const candH = boxHeight(candidate.bbox);
                const ratio = Math.max(seedH, candH) / Math.max(1, Math.min(seedH, candH));
                if (ratio > 1.38) continue;
                if (!isTranslatableDiagramImageText(candidate.text)) continue;

                const curCenter = (current.bbox.x0 + current.bbox.x1) / 2;
                const candCenter = (candidate.bbox.x0 + candidate.bbox.x1) / 2;
                const horizOverlap = Math.min(bounds.x1, candidate.bbox.x1) - Math.max(bounds.x0, candidate.bbox.x0);
                const minW = Math.max(1, Math.min(boxWidth(bounds), boxWidth(candidate.bbox)));
                const centerAligned = Math.abs(curCenter - candCenter) <= Math.max(seedH * 1.4, minW * 0.35);
                const leftAligned = Math.abs(current.bbox.x0 - candidate.bbox.x0) <= seedH * 0.85;
                if (horizOverlap < minW * (centerAligned ? 0.25 : 0.35) || (!centerAligned && !leftAligned)) continue;
                if (hasBarrierBetween?.(current, candidate)) continue;

                used.add(nextIndex);
                members.push(candidate);
                bounds = unionBbox(bounds, candidate.bbox);
                current = candidate;
            }
        }

        const joinedText = members.reduce((acc, item) => joinDiagramText(acc, item.text), '');
        const allSourceBoxes = members.flatMap(item => item.sourceBoxes.map(box => ({...box})));
        const heights = allSourceBoxes.map(boxHeight).sort((a, b) => a - b);
        const fontSize = heights[Math.floor(heights.length / 2)];
        const translatable = isTranslatableDiagramImageText(joinedText);

        let textAlign: 'left' | 'center' | 'right' = 'center';
        if (members.length > 1) {
            const centers = members.map(m => (m.bbox.x0 + m.bbox.x1) / 2);
            const lefts = members.map(m => m.bbox.x0);
            const centerSpread = Math.max(...centers) - Math.min(...centers);
            const leftSpread = Math.max(...lefts) - Math.min(...lefts);
            textAlign = leftSpread + fontSize * 0.25 < centerSpread ? 'left' : 'center';
        }

        groups.push({
            text: joinedText,
            bbox: bounds,
            sourceBoxes: allSourceBoxes,
            translatable,
            ...(seed.vertical ? {vertical: true} : {}),
            ...(seed.quarterTurn ? {quarterTurn: seed.quarterTurn} : {}),
            textAlign,
            fontSize,
        });
    }

    return groups;
}
