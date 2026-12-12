/**
 * @file src/features/document-translation/core/pdfFigureText.ts
 * 文件职责：识别矢量图表与架构图内可安全原位翻译的标注文字（含横排图例/节点/子图标题与竖排 ±90° 坐标轴标题），并拆分容易在图内折叠粘连的相邻标签。
 * 主要内容：区分矢量插图与光栅位图，按语义过滤纯数值刻度、查询编号、代码语句与图标字形，为矢量图内的行按图元间距与数值边界拆分，检测图例色块避免多条图例误合并，并从原始 PDF 文本项提取矢量图表中的竖排坐标轴标题。
 * 模块边界：无浏览器、DOM 或 PDF.js 运行时依赖的纯几何与文本判定模块，不修改原页像素或执行翻译请求。
 */

import {
    bottom,
    joinRuns,
    median,
    overlaps,
    readable,
    right,
    union,
    type LayoutLine,
    type PdfGraphicsShape,
    type PdfLayoutAtom,
    type PdfLayoutBlock,
    type Rectangle,
} from './pdfLayoutGeometry';

export interface VerticalTextSourceItem {
    str: string;
    width: number;
    height: number;
    transform: readonly unknown[];
    fontName: string;
}

export interface VerticalTextSourceStyle {
    fontFamily?: string;
    ascent?: number;
    descent?: number;
}

export interface VerticalFigureRegion extends Rectangle {
    hasRasterImage?: boolean;
    imageRect?: Rectangle;
}

const PURE_METRIC = /^[<>≤≥~±+\-−]?\d[\d.,\s/×x^]*[a-zA-Z%]*$/u;
const SHORT_CODE_ID = /^[A-Z]\d+[a-z]?$/u;
const SQL_STATEMENT = /\b(?:SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|CREATE|JOIN|GROUP\s+BY)\b/u;
const ALL_CAPS_TOKEN = /^[A-Z0-9_\-/().]+$/u;
const CAMEL_CASE_BRAND = /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/u;
const QUOTED_LITERAL = /^["“'‘][^"”'’]+["”'’]$/u;
const NON_TRANSLATABLE_TICK = /^(?:[<>≤≥~±+\-−]?\d[\d.,\s/×x^]*[a-zA-Z%]*|[A-Z]\d+[a-z]?|\(\d[\d.,]*\s*[a-zA-Z%]+\)|[a-zA-Z]\d+(?:-[a-z]+)?)$/u;

/** 判断一条文本是否为纯坐标刻度、数值标签或编号（绝不应与相邻图注/轴标题合并或送译）。 */
export function isFigureTickOrCode(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return true;
    return NON_TRANSLATABLE_TICK.test(trimmed) || !readable(trimmed);
}

/**
 * 判断矢量图表/架构图内的某条标注是否适合原位翻译：
 * 保留纯数字、单位、查询编号、图标字形、SQL 语句、单枚全大写缩写与独立驼峰专名，
 * 放行有意义的图例描述、坐标轴标题、子图标题、流程图节点和气泡说明。
 */
export function isTranslatableFigureText(text: string, fontSize: number): boolean {
    const trimmed = text.trim();
    if (!trimmed || fontSize < 3.8 || !readable(trimmed)) return false;
    if (PURE_METRIC.test(trimmed) || SHORT_CODE_ID.test(trimmed) || SQL_STATEMENT.test(trimmed) || QUOTED_LITERAL.test(trimmed)) {
        return false;
    }
    // 包含带引号赋值表达式（如 “school” = “UW-Madison”）视为代码/查询片段保留原样。
    if (/["“'‘][^"”'’]+["”'’]\s*[=≠<>]/u.test(trimmed)) return false;
    // 含中日韩文字的图内标注直接放行；拉丁图内标注要求至少两个词（如坐标轴标题、图例说明、子图标题、节点短语），
    // 避免把单枚专名、产品名、变量名或示意框单词（如 Parquet/Latency/Parse/Grafana）误当作可译句段。
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(trimmed)) return true;
    const words = trimmed.split(/\s+/u).filter(Boolean);
    if (words.length < 2) return false;
    const naturalWords = words.filter(word => {
        const clean = word.replace(/^[([{"“'‘+]+|[)\]}"”'’,.;:!?]+$/gu, '');
        if (!clean || PURE_METRIC.test(clean) || SHORT_CODE_ID.test(clean)) return false;
        if (/^[A-Z]\d+[-_]/u.test(clean)) return false;
        if (ALL_CAPS_TOKEN.test(clean) && clean.length <= 4) return false;
        return /^[a-zA-Z][a-zA-Z-]{2,}$/u.test(clean);
    });
    return naturalWords.length >= 1 && words.some(word => {
        const clean = word.replace(/^[([{"“'‘+]+|[)\]}"”'’,.;:!?]+$/gu, '');
        return !ALL_CAPS_TOKEN.test(clean) && !CAMEL_CASE_BRAND.test(clean) && /^[a-zA-Z]{2,}$/u.test(clean);
    });
}

/**
 * 判断图形区域是否为矢量图表/架构图（非照片或光栅插图）：
 * 矢量图在原版导出中可无损剔除文字算子并完整保留柱状条、网格与箭头，不会像光栅位图那样被实色遮罩破坏背景。
 */
export function isVectorFigureRegion(region: Rectangle, graphics: readonly PdfGraphicsShape[]): boolean {
    const regionArea = Math.max(1, region.width * region.height);
    let hasVector = false;
    for (const shape of graphics) {
        if (!overlaps(region, shape, 1)) continue;
        if (shape.kind === 'image') {
            const ix = Math.min(right(region), right(shape)) - Math.max(region.x, shape.x);
            const iy = Math.min(bottom(region), bottom(shape)) - Math.max(region.y, shape.y);
            if (ix > 0 && iy > 0 && (ix * iy) / regionArea >= 0.2) return false;
        } else {
            hasVector = true;
        }
    }
    return hasVector;
}

/** 检查一行图内文字左侧是否存在紧邻的小型图例色块/线条，用于防止垂直排列的多条图例合并成同一段。 */
export function hasAdjacentLegendSwatch(line: LayoutLine, graphics: readonly PdfGraphicsShape[]): boolean {
    const midY = line.y + line.height / 2;
    const maxGap = Math.max(3, line.fontSize * 2.5);
    return graphics.some(shape => shape.kind === 'path'
        && shape.width >= 2 && shape.width <= line.fontSize * 4
        && shape.height <= line.fontSize * 2
        && right(shape) <= line.x + 1 && line.x - right(shape) <= maxGap
        && Math.abs(shape.y + shape.height / 2 - midY) <= line.fontSize * 0.85);
}

/** 检查两条相邻图内行之间是否被水平图元边界（轴线、框线、柱顶）隔开。 */
export function hasFigureBarrierBetween(upper: LayoutLine, lower: LayoutLine, graphics: readonly PdfGraphicsShape[]): boolean {
    const leftX = Math.min(upper.x, lower.x);
    const rightX = Math.max(right(upper), right(lower));
    return graphics.some(shape => shape.kind === 'path'
        && shape.height <= 2 && shape.width >= Math.max(8, Math.min(upper.width, lower.width) * 0.5)
        && shape.x <= rightX && right(shape) >= leftX
        && shape.y > upper.baseline + 0.5 && bottom(shape) < lower.y + 1);
}

/**
 * 拆分矢量图内被通用正文成行算法误连在一起的相邻标签（如横排 X 轴刻度、图例横向排布、流程图并排节点）。
 */
export function splitVectorFigureLine(line: LayoutLine, graphics: readonly PdfGraphicsShape[]): LayoutLine[] {
    if (line.runs.length <= 1) return [line];
    const ordered = [...line.runs].sort((a, b) => a.x - b.x);
    const groups: PdfLayoutAtom[][] = [[ordered[0]]];
    for (let index = 1; index < ordered.length; index += 1) {
        const current = ordered[index];
        const prevGroup = groups.at(-1)!;
        const prev = prevGroup.at(-1)!;
        const font = Math.max(1, Math.min(prev.fontSize, current.fontSize));
        const gap = current.x - right(prev);
        const prevText = joinRuns(prevGroup);
        const curText = current.text.trim();
        // 图内独立标签常见特征：横向间距明显大于词距、图元位于间隔中、或数值刻度与文字标签紧邻。
        const hasPathInGap = gap >= 1.5 && graphics.some(shape => shape.kind === 'path'
            && shape.x >= right(prev) - 0.5 && right(shape) <= current.x + 0.5
            && shape.y <= Math.max(bottom(prev), bottom(current)) + 1
            && bottom(shape) >= Math.min(prev.y, current.y) - 1);
        const colonMetricBoundary = prevText.endsWith(':') && isFigureTickOrCode(curText) && gap >= font * 0.15;
        const tickBoundary = gap >= font * 0.9 && (isFigureTickOrCode(prevText) !== isFigureTickOrCode(curText));
        const largeFigureGap = gap >= Math.max(3.5, font * 0.95);
        const repeatedWordGap = gap >= Math.max(2.5, font * 0.6) && prev.text.trim() === curText;
        if (hasPathInGap || colonMetricBoundary || tickBoundary || largeFigureGap || repeatedWordGap) {
            groups.push([current]);
        } else {
            prevGroup.push(current);
        }
    }
    if (groups.length === 1) return [line];
    return groups.map(runs => {
        const bounds = runs.reduce<Rectangle>((box, run) => union(box, run), runs[0]);
        const dominant = [...runs].sort((a, b) => b.width - a.width)[0];
        const fontSize = median(runs.map(run => run.layoutFontSize ?? run.fontSize));
        return {
            ...bounds,
            text: joinRuns(runs),
            baseline: median(runs.map(run => run.baseline)),
            fontSize,
            fontFamily: dominant.fontFamily,
            runs,
        };
    });
}

interface VerticalAtom {
    text: string;
    x: number;
    y: number;
    width: number;
    height: number;
    axisX: number;
    alongStart: number;
    alongEnd: number;
    fontSize: number;
    fontFamily: string;
    angle: -90 | 90;
}

/**
 * 从原始 PDF 文本项中提取位于矢量插图内部/外侧边距（以及混合热力图/图表光栅区域之外）的 ±90° 竖排坐标轴标题，
 * 仅在常规正立页面调用，不干扰旋转扫描页与正文提取。
 */
export function extractVerticalFigureLabels(
    items: readonly VerticalTextSourceItem[],
    styles: Record<string, VerticalTextSourceStyle>,
    viewport: {width: number; height: number; transform: number[]},
    figures: readonly VerticalFigureRegion[],
    graphics: readonly PdfGraphicsShape[],
    bodyBlocks?: readonly Rectangle[],
): PdfLayoutBlock[] {
    const figureCandidates = figures.flatMap(region => {
        const vector = isVectorFigureRegion(region, graphics);
        const rasterBoxes: Rectangle[] = [];
        for (const shape of graphics) {
            if (shape.kind === 'image' && overlaps(region, shape, 1)) rasterBoxes.push(shape);
        }
        if (region.imageRect) rasterBoxes.push(region.imageRect);
        if (!vector && !rasterBoxes.length) return [];
        return [{region, vector, rasterBoxes}];
    });
    if (!figureCandidates.length) return [];

    const verticalAtoms: VerticalAtom[] = [];
    const a = viewport.transform;
    for (const item of items) {
        const text = item.str.replace(/\u0000/gu, '').replace(/[\t\u00a0 ]+/gu, ' ').trim();
        if (!text) continue;
        const rawTransform = item.transform;
        if (rawTransform.length < 6) continue;
        const b = rawTransform as readonly number[];
        const t = [
            a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
            a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
            a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
        ];
        const rad = Math.atan2(t[1], t[0]);
        const isNeg90 = Math.abs(rad + Math.PI / 2) <= 0.08;
        const isPos90 = Math.abs(rad - Math.PI / 2) <= 0.08;
        if (!isNeg90 && !isPos90) continue;

        const fontSize = Math.max(1, Math.hypot(t[2], t[3]) || item.height);
        const advance = Math.max(fontSize * 0.2, Math.abs(item.width));
        const style = styles[item.fontName] || {};
        const ascent = typeof style.ascent === 'number' && Number.isFinite(style.ascent) && style.ascent > 0 ? style.ascent : 0.8;
        const descent = typeof style.descent === 'number' && Number.isFinite(style.descent) && style.descent < 0 ? -style.descent : 0.2;
        const thickness = fontSize * Math.max(1, ascent + descent);

        // -90°（从下往上读，典型 Y 轴标题）：字形顶边在基线左侧（x 减小），文字沿 y 减小方向前进。
        // +90°（从上往下读）：字形顶边在基线右侧（x 增大），文字沿 y 增大方向前进。
        const boxX = isNeg90 ? t[4] - fontSize * ascent : t[4] - fontSize * descent;
        const boxY = isNeg90 ? t[5] - advance : t[5];
        const box: Rectangle = {x: boxX, y: boxY, width: thickness, height: advance};
        if (box.x < 0 || box.y < 0 || right(box) > viewport.width || bottom(box) > viewport.height) continue;

        const cx = box.x + box.width / 2;
        const horizMargin = Math.max(18, fontSize * 3.5);
        const matchesFigure = figureCandidates.some(({region, vector, rasterBoxes}) => {
            if (cx < region.x - horizMargin || cx > right(region) + horizMargin) return false;
            const vertOverlap = Math.min(bottom(box), bottom(region)) - Math.max(box.y, region.y);
            if (vertOverlap < Math.min(box.height * 0.5, region.height * 0.5)) return false;
            const insideRegion = cx >= region.x - 2 && cx <= right(region) + 2;
            if (!insideRegion && bodyBlocks?.some(block => overlaps(box, block, 1))) return false;
            if (!vector && rasterBoxes.some(img => overlaps(box, img, 0))) return false;
            return true;
        });
        if (!matchesFigure) {
            continue;
        }
        verticalAtoms.push({
            text,
            ...box,
            axisX: t[4],
            alongStart: isNeg90 ? -t[5] : t[5],
            alongEnd: isNeg90 ? -(t[5] - advance) : t[5] + advance,
            fontSize,
            fontFamily: style.fontFamily || 'sans-serif',
            angle: isNeg90 ? -90 : 90,
        });
    }
    if (!verticalAtoms.length) return [];

    // 将同一竖轴、同方向且相邻的碎片拼合成完整坐标轴标题。
    verticalAtoms.sort((u, v) => u.angle - v.angle || u.axisX - v.axisX || u.alongStart - v.alongStart);
    const groups: VerticalAtom[][] = [];
    for (const atom of verticalAtoms) {
        const group = groups.find(entry => {
            const last = entry.at(-1)!;
            return last.angle === atom.angle
                && Math.abs(last.axisX - atom.axisX) <= Math.max(1.5, last.fontSize * 0.5)
                && Math.abs(last.fontSize - atom.fontSize) <= Math.max(0.6, last.fontSize * 0.2)
                && atom.alongStart - last.alongEnd >= -last.fontSize * 0.5
                && atom.alongStart - last.alongEnd <= last.fontSize * 1.6;
        });
        if (group) group.push(atom);
        else groups.push([atom]);
    }

    const blocks: PdfLayoutBlock[] = [];
    for (const group of groups) {
        let source = '';
        let prevEnd = -Infinity;
        for (const atom of group) {
            const gap = atom.alongStart - prevEnd;
            if (source && gap > Math.max(1, atom.fontSize * 0.1) && !/[\s\-–—/]$/u.test(source) && !/^[,.;:!?)\]}]/u.test(atom.text)) {
                source += ' ';
            }
            source += atom.text;
            prevEnd = Math.max(prevEnd, atom.alongEnd);
        }
        source = source.replace(/\s+/gu, ' ').trim();
        const fontSize = median(group.map(atom => atom.fontSize));
        if (!isTranslatableFigureText(source, fontSize)) continue;
        const bounds = group.reduce<Rectangle>((acc, atom) => union(acc, atom), group[0]);
        blocks.push({
            ...bounds,
            source,
            fontSize,
            lineHeight: fontSize,
            lineCount: 1,
            fontFamily: group[0].fontFamily,
            fontWeight: 400,
            textAlign: 'center',
            kind: 'figure-text',
            textAngle: group[0].angle,
            preserveSource: false,
            lines: [{...bounds, text: source, fontSize}],
        });
    }
    return blocks;
}
