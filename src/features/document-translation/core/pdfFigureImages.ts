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
const SHORT_SYMBOL_OR_UNIT = /^(?:d[a-z]|x\d|y\d|z\d|h\d|q\d|k\d|v\d|w\d|b\d|dx|dy|dt|ln|pi|eq|vs|ms|us|ns|px|pt|em|hz|kb|mb|gb|tb|cm|mm|km|kg|id|no|ok)$/iu;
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

/**
 * 判断架构图/流程图/信息图中的 OCR 文本是否应翻译：
 * 保留单字母数学变量（Q、K、V、h、N）、乘数记号（N×/Nx）、纯数字刻度与特殊令牌（<EOS>、<pad>），
 * 放行有意义的英文词条与节点短语（如 MatMul、SoftMax、Scale、Linear、Concat、Mask (opt.)、Add & Norm、Feed Forward）及中日韩文字。
 */
export function isTranslatableDiagramImageText(text: string): boolean {
    const trimmed = text.replace(/\s+/gu, ' ').trim();
    if (!trimmed) return false;
    if (CJK_SCRIPT.test(trimmed)) return true;
    if (PURE_NUMBER_OR_UNIT.test(trimmed) || MULTIPLIER_SYMBOL.test(trimmed) || ANGLE_TOKEN.test(trimmed)
        || URL_TOKEN.test(trimmed) || CODE_INDEX.test(trimmed)) {
        return false;
    }
    const words = trimmed.split(/\s+/u).filter(Boolean);
    if (words.length === 1) {
        const clean = words[0].replace(/^[([{"“'‘+]+|[)\]}"”'’,.;:!?]+$/gu, '');
        if (!clean || clean.length < 2) return false;
        if (PURE_NUMBER_OR_UNIT.test(clean) || MULTIPLIER_SYMBOL.test(clean) || SHORT_SYMBOL_OR_UNIT.test(clean) || CODE_INDEX.test(clean)) {
            return false;
        }
        // 至少包含两个连续字母（支持 MatMul、SoftMax、Linear、Scale、Concat 等架构图单节点标签）。
        return /[A-Za-z]{2,}/u.test(clean);
    }
    return words.some(word => {
        const clean = word.replace(/^[([{"“'‘+]+|[)\]}"”'’,.;:!?]+$/gu, '');
        return clean.length >= 2
            && !PURE_NUMBER_OR_UNIT.test(clean)
            && !MULTIPLIER_SYMBOL.test(clean)
            && !SHORT_SYMBOL_OR_UNIT.test(clean)
            && !CODE_INDEX.test(clean)
            && /[A-Za-z]{2,}/u.test(clean);
    });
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

/**
 * 将同一图框内折行排布的多行标签（如 Scaled Dot-Product / Attention、Feed / Forward、Masked / Multi-Head / Attention）
 * 归并成单个语义短语以便整句翻译，同时通过可选视觉分隔线检测阻止跨方框或跨箭头误合并。
 */
export function groupDiagramOcrLines(
    lines: readonly PdfFigureOcrBox[],
    hasBarrierBetween?: (upper: PdfFigureOcrBox, lower: PdfFigureOcrBox) => boolean,
): PdfFigureGroupedBox[] {
    const valid = lines
        .filter(line => {
            const text = line.text.replace(/\s+/gu, ' ').trim();
            const b = line.bbox;
            return Boolean(text)
                && [b.x0, b.y0, b.x1, b.y1].every(Number.isFinite)
                && b.x1 > b.x0 && b.y1 > b.y0;
        })
        .map(line => ({...line, text: line.text.replace(/\s+/gu, ' ').trim()}))
        .sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);

    const used = new Set<number>();
    const groups: PdfFigureGroupedBox[] = [];

    for (let index = 0; index < valid.length; index += 1) {
        if (used.has(index)) continue;
        const seed = valid[index];
        used.add(index);
        const seedTranslatable = isTranslatableDiagramImageText(seed.text);
        const members: PdfFigureOcrBox[] = [seed];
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

        const joinedText = members.reduce((acc, item) => {
            if (!acc) return item.text;
            if (CJK_SCRIPT.test(acc.slice(-1)) && CJK_SCRIPT.test(item.text[0])) return acc + item.text;
            if (/\p{L}-$/u.test(acc) && /^\p{L}/u.test(item.text)) return acc + item.text;
            return `${acc} ${item.text}`;
        }, '');
        const heights = members.map(item => boxHeight(item.bbox)).sort((a, b) => a - b);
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
            sourceBoxes: members.map(item => ({...item.bbox})),
            translatable,
            ...(seed.vertical ? {vertical: true} : {}),
            ...(seed.quarterTurn ? {quarterTurn: seed.quarterTurn} : {}),
            textAlign,
            fontSize,
        });
    }

    return groups;
}
