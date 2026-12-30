/**
 * @file src/features/document-translation/core/pdfLayoutAnalysis.ts
 * 文件职责：编排 PDF 页面级版面分析管线，从原始字形与绘图算子推导段落块、三线表/并排子表单元格、矢量图表可译标注、阅读顺序及必须保留的公式、表格与插图区域。
 * 主要内容：转发 pdfLayoutGeometry 与 pdfLineGrouping 的公开导出，并将 analyzePdfPageLayout 拆分为表线与三线表列缝识别、矢量图内粘连标签拆分与分类、参考文献悬挂缩进防交错合并、列表与目录引导符清洗、保留区域归集及多栏阅读排序等独立阶段函数。
 * 模块边界：纯几何版面编排模块，不加载 PDF.js、不访问 Canvas、网络或 DOM，不修改来源文字或文件。
 */

import type {PdfDocumentBlock, PdfPreservedRegion} from './document';
import {findBorderlessTables} from './pdfBorderlessTable';
import {
    affiliationLine,
    bottom,
    byline,
    cjkGlyph,
    cjkLine,
    contactLine,
    coversLine,
    extractPdfGraphicsShapes,
    isPageWrapper,
    joinPdfSourceLines,
    joinRuns,
    largeOperator,
    median,
    overlaps,
    PdfYIntervalIndex,
    readable,
    right,
    sectionTitle,
    spacedSectionTitle,
    textUnits,
    union,
    uniqueEdges,
    type LayoutLine,
    type PdfGraphicsShape,
    type PdfLayoutAtom,
    type PdfLayoutBlock,
    type Rectangle,
} from './pdfLayoutGeometry';
import {pdfLayoutLines} from './pdfLineGrouping';
import {
    groupPdfLayoutLinesWithStrategies,
    multiColumnRtlReadingOrder,
    PdfSpatialGrid,
    verticalRtlReadingOrder,
} from './pdfLayoutPipeline';
import {
    captionedTableGeometry,
    findTextPanels,
    formulaLine,
    isolatedMathLabels,
    mergedFigures,
    piecewiseFormulaBounds,
    shadedTableRegions,
    tableRegions,
    type TextPanel,
} from './pdfRegionsAndMath';
import {
    detectRuleTableRegions,
    inferBooktabsColumnDividers,
    sideBySideTableDividers,
} from './pdfTableStructure';
import {
    findStructuredFigureLabelIndexes,
    hasAdjacentLegendSwatch,
    hasFigureBarrierBetween,
    isFigureTickOrCode,
    isTranslatableFigureText,
    isVectorFigureRegion,
    splitVectorFigureLine,
} from './pdfFigureText';

export {
    extractPdfGraphicsShapes,
    joinPdfSourceLines,
    pdfLayoutLines,
    type PdfGraphicsShape,
    type PdfLayoutAtom,
    type PdfLayoutBlock,
};

interface PageLayoutInput {
    atoms: readonly PdfLayoutAtom[];
    graphics: readonly PdfGraphicsShape[];
    width: number;
    height: number;
}

interface DraftBlock {
    lines: LayoutLine[];
    kind: NonNullable<PdfDocumentBlock['kind']>;
    region?: PdfPreservedRegion;
    bounds: Rectangle;
    panel?: TextPanel;
}

const BOLD_FONT_FAMILY = /(?:bold|black|heavy|semibold|demibold|extrabold|ultrabold|cmbx\d*|[-_](?:bd|bx|tb|tbi|med)$|(?:tb|tbi|bx|rb)(?:,|$))/iu;
const MULTI_AFFILIATION_LINE = /\b(?:University|College|Academy|Institute|School|Faculty|Department|Laborator(?:y|ies))\b|大学|学院|研究所|研究院|实验室/iu;

function clusterRectangles(rects: readonly Rectangle[], padding = 2): Rectangle[] {
    const clusters: Rectangle[] = [];
    for (const rect of rects) {
        let merged: Rectangle = {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
        let changed = true;
        while (changed) {
            changed = false;
            for (let i = clusters.length - 1; i >= 0; i -= 1) {
                if (!overlaps(merged, clusters[i], padding)) continue;
                merged = union(merged, clusters[i]);
                clusters.splice(i, 1);
                changed = true;
            }
        }
        clusters.push(merged);
    }
    return clusters;
}

/** 混合矢量图内常散落小图标；仅保留真正占面积的光栅子图作为 imageRect，避免把空白矢量区及相邻标注吞入遮罩抑制范围。 */
function resolveFigureImageRect(box: Rectangle, rasterShapes: readonly PdfGraphicsShape[]): Rectangle | undefined {
    if (!rasterShapes.length) return undefined;
    const largeRasters = rasterShapes.filter(shape => (shape.width >= 24 || shape.height >= 24) && shape.width * shape.height >= 400);
    if (!largeRasters.length) {
        const whole = rasterShapes.reduce<Rectangle>((acc, shape) => union(acc, shape), {
            x: rasterShapes[0].x,
            y: rasterShapes[0].y,
            width: rasterShapes[0].width,
            height: rasterShapes[0].height,
        });
        return rasterShapes.length === 1 || whole.width * whole.height >= box.width * box.height * 0.5 ? whole : undefined;
    }
    const clusters = clusterRectangles(largeRasters, 2);
    if (clusters.length === 1) return clusters[0];
    const whole = clusters.reduce<Rectangle>((acc, shape) => union(acc, shape), clusters[0]);
    const clusterAreaSum = clusters.reduce((sum, shape) => sum + shape.width * shape.height, 0);
    if (clusterAreaSum >= whole.width * whole.height * 0.8) return whole;
    return clusters.reduce((best, item) => item.width * item.height > best.width * best.height ? item : best);
}

function isPredominantlyBoldDraft(draft: DraftBlock): boolean {
    let total = 0;
    let bold = 0;
    for (const line of draft.lines) {
        for (const run of line.runs) {
            const length = run.text.replace(/\s+/gu, '').length;
            if (!length) continue;
            total += length;
            if (BOLD_FONT_FAMILY.test(run.fontFamily)) bold += length;
        }
    }
    return total > 0 && bold >= total * 0.6;
}

const CAPTION_START = /^(?:(?:[Ff]igure|FIGURE|[Tt]able|TABLE|[Ff]ig\.|FIG\.|[Ll]isting|LISTING|[Aa]lgorithm|ALGORITHM|[Cc]hart|CHART|[Pp]late|PLATE|[Ss]cheme|SCHEME|[Dd]iagram|DIAGRAM|Abb\.|Tab\.|Tableau|Рис\.|Табл\.)\s+\d+[.:]?|TABLE\s+[IVXLC]+$|[图表圖図]\s*\d+(?:[-.．]\d+)*[\s:：.．]|(?:그림|표)\s*\d+(?:[-.．]\d+)*[\s:：.．])/u;

function lowerBoundBaseline(sorted: readonly LayoutLine[], minBaseline: number): number {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (sorted[mid].baseline < minBaseline) low = mid + 1;
        else high = mid;
    }
    return low;
}

function baselineWindow(sorted: readonly LayoutLine[], minBaseline: number, maxBaseline: number): LayoutLine[] {
    const result: LayoutLine[] = [];
    for (let i = lowerBoundBaseline(sorted, minBaseline); i < sorted.length && sorted[i].baseline <= maxBaseline; i += 1) {
        result.push(sorted[i]);
    }
    return result;
}

interface PartitionedPageGraphics {
    readonly allPaths: PdfGraphicsShape[];
    readonly images: PdfGraphicsShape[];
    readonly wrappers: PdfGraphicsShape[];
    readonly roughFigures: PdfGraphicsShape[];
    readonly verticalDividerCandidates: PdfGraphicsShape[];
    readonly horizontalRules: PdfGraphicsShape[];
    readonly largeFigureCandidates: PdfGraphicsShape[];
}

function partitionPageGraphics(
    graphics: readonly PdfGraphicsShape[],
    width: number,
    height: number,
): PartitionedPageGraphics {
    const allPaths: PdfGraphicsShape[] = [];
    const images: PdfGraphicsShape[] = [];
    const wrappers: PdfGraphicsShape[] = [];
    const roughFigures: PdfGraphicsShape[] = [];
    const verticalDividerCandidates: PdfGraphicsShape[] = [];
    const horizontalRules: PdfGraphicsShape[] = [];
    const largeFigureCandidates: PdfGraphicsShape[] = [];
    const maxFigureArea = width * height * .94;
    for (let i = 0; i < graphics.length; i += 1) {
        const shape = graphics[i];
        const area = shape.width * shape.height;
        const largeBox = shape.width >= 24 && shape.height >= 24 && area < maxFigureArea;
        if (shape.kind === 'path') {
            allPaths.push(shape);
            if (shape.width <= 2 && shape.height >= 4) verticalDividerCandidates.push(shape);
            if (shape.height <= 2) horizontalRules.push(shape);
            if (largeBox && area >= 900) largeFigureCandidates.push(shape);
        } else {
            if (shape.kind === 'image') {
                images.push(shape);
                roughFigures.push(shape);
            } else if (isPageWrapper(shape, width, height)) {
                wrappers.push(shape);
            } else {
                roughFigures.push(shape);
            }
            if (largeBox) largeFigureCandidates.push(shape);
        }
    }
    return {
        allPaths,
        images,
        wrappers,
        roughFigures,
        verticalDividerCandidates,
        horizontalRules,
        largeFigureCandidates,
    };
}

function resolveCellDividers(
    input: PageLayoutInput,
    tableDividers: readonly Rectangle[],
    partitioned: PartitionedPageGraphics,
): {
    verticalDividers: Rectangle[];
    horizontalCellDividers: Rectangle[];
} {
    const dividerCandidates = partitioned.verticalDividerCandidates;
    // 只索引细笔画的连接端点；无关路径或重复描边不参与逐项全表扫描。
    const pathEnds = new Map<string, Rectangle[]>();
    const pathStarts = new Map<string, Rectangle[]>();
    const seenPaths = new Set<string>();
    for (const shape of dividerCandidates.some(shape => shape.width > 0) ? partitioned.allPaths : []) {
        const {x, y, width, height} = shape;
        const index = height <= 1 ? pathStarts : width > 0 && width <= 5 && height >= 4 ? pathEnds : undefined;
        if (!index) continue;
        const key = `${x}:${y}:${width}:${height}`;
        if (seenPaths.has(key)) continue;
        seenPaths.add(key);
        const bucketKey = `${Math.floor(x)}:${Math.floor(index === pathStarts ? y : y + height)}`;
        const bucket = index.get(bucketKey);
        const value = {x, y, width, height};
        if (bucket) bucket.push(value);
        else index.set(bucketKey, [value]);
    }
    const nearPaths = (index: Map<string, Rectangle[]>, x: number, y: number) => {
        const nearby: Rectangle[] = [];
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) nearby.push(...index.get(`${Math.floor(x) + dx}:${Math.floor(y) + dy}`) ?? []);
        }
        return nearby;
    };
    const verticalDividers = [
        ...dividerCandidates.filter(shape =>
            // 长根号也会有超过一字号的竖笔；相接的上升斜笔与上横线共同确认它，不借单条短边猜测。
            !(shape.width > 0 && nearPaths(pathEnds, right(shape), bottom(shape)).some(diagonal => diagonal.width >= shape.width * 1.4 && diagonal.width <= shape.width * 2.5
                && diagonal.height >= shape.height * 1.2 && diagonal.height <= shape.height * 1.6
                && Math.abs(diagonal.x - right(shape)) <= .5 && Math.abs(bottom(diagonal) - bottom(shape)) <= .5
                && nearPaths(pathStarts, right(diagonal), diagonal.y).some(top => top.width >= diagonal.width * 2
                    && Math.abs(top.x - right(diagonal)) <= .5 && Math.abs(top.y - diagonal.y) <= .5)))),
        ...tableDividers.filter(divider => divider.width <= 2),
    ];
    // 只有两端均有跨线竖边支撑的横线才限制单元格行；孤立分数线、根号横笔与装饰线不能成为行边界。
    let horizontalCellDividers: Rectangle[] = [];
    if (input.atoms.some(atom => largeOperator.test(atom.text))) {
        const starts = new Map<number, Rectangle[]>();
        const ends = new Map<number, Rectangle[]>();
        const addEdge = (index: Map<number, Rectangle[]>, x: number, edge: Rectangle) => {
            const key = Math.floor(x);
            const bucket = index.get(key);
            if (bucket) bucket.push(edge);
            else index.set(key, [edge]);
        };
        for (const edge of verticalDividers) {addEdge(starts, edge.x, edge); addEdge(ends, right(edge), edge);}
        const supported = (index: Map<number, Rectangle[]>, x: number, rule: Rectangle, end: boolean) => {
            const column = Math.floor(x);
            for (let offset = -2; offset <= 2; offset++) for (const edge of index.get(column + offset) ?? []) {
                const at = end ? right(edge) : edge.x;
                if (Math.abs(at - x) <= 2 && edge.y < rule.y - 2 && bottom(edge) > bottom(rule) + 2) return true;
            }
            return false;
        };
        horizontalCellDividers = partitioned.horizontalRules.filter(shape => shape.width >= 6
            && supported(starts, shape.x, shape, false) && supported(ends, right(shape), shape, true));
    }
    return {verticalDividers, horizontalCellDividers};
}

function normalizeBulletsAndLeaders(
    rawLines: LayoutLine[],
    panelLines: Map<LayoutLine, TextPanel>,
): {
    lines: LayoutLine[];
    bulleted: Set<LayoutLine>;
    listMarkers: Map<LayoutLine, {text: string; run: PdfLayoutAtom}>;
    tocEntries: Set<LayoutLine>;
} {
    const bulletGlyph = (line: LayoutLine) => line.runs.length > 1 ? line.runs[0].text.trim() : '';
    const letterBullet = (line: LayoutLine) => {
        const [mark, next] = line.runs;
        return line.runs.length > 1 && /^[nlupqvw]$/u.test(mark.text.trim()) && next.x - right(mark) >= mark.fontSize * .15
            && Math.abs(mark.baseline - next.baseline) <= mark.fontSize * .2 && next.fontSize >= mark.fontSize * .85
            && !/^\s*\p{Ll}/u.test(next.text);
    };
    const letterBullets = new Map<string, number>();
    for (const line of rawLines) {
        const glyph = bulletGlyph(line);
        if (letterBullet(line)) letterBullets.set(glyph, (letterBullets.get(glyph) ?? 0) + 1);
    }
    const bulleted = new Set<LayoutLine>();
    const listMarkers = new Map<LayoutLine, {text: string; run: PdfLayoutAtom}>();
    // 目录行“标题……页码”里的引导点和页码留在原页上：这一行只算到标题文字为止，译文不会带着一串点，页码也不会被盖掉。
    const glyphWeight = (text: string) => Array.from(text).reduce((sum, character) =>
        sum + (/[.．·…‥\s]/u.test(character) ? 0.55 : cjkGlyph.test(character) || /[\uFF00-\uFFEF《》（）]/u.test(character) ? 2 : 1), 0);
    // 每个目录条目自成一段，不与上下条目合并。
    const tocEntries = new Set<LayoutLine>();
    const withoutLeader = (line: LayoutLine): LayoutLine => {
        const title = line.text.match(/^(.*?[^\s.．·…‥])\s*(?:[.．·…‥]\s?){6,}\s*\d{0,4}$/u)?.[1];
        if (!title) return line;
        let remaining = title.replace(/\s/gu, '').length;
        let end = line.x;
        const runs: PdfLayoutAtom[] = [];
        for (const run of line.runs) {
            const length = run.text.replace(/\s/gu, '').length;
            if (!remaining) break;
            runs.push(run);
            if (length <= remaining) {end = right(run); remaining -= length; continue;}
            const kept = Array.from(run.text.replace(/\s/gu, '')).slice(0, remaining).join('');
            end = run.x + run.width * Math.min(1, glyphWeight(kept) / glyphWeight(run.text)) + line.fontSize * 0.3;
            remaining = 0;
        }
        const entry = {...line, text: title, width: Math.max(1, Math.min(right(line), end) - line.x), runs};
        tocEntries.add(entry);
        if (bulleted.has(line)) bulleted.add(entry);
        if (listMarkers.has(line)) listMarkers.set(entry, listMarkers.get(line)!);
        return entry;
    };
    const lines = rawLines.map(line => {
        const glyph = bulletGlyph(line);
        if (!(/^[•◦▪■□◆◇●○▶►➢➤❖·§Ø\uE000-\uF8FF]$/u.test(glyph) || (letterBullet(line) && (letterBullets.get(glyph)! >= 2 || cjkLine(line.runs[1].text))))) return line;
        const runs = line.runs.slice(1);
        const x = runs[0].x;
        const stripped = {...line, x, width: right(line) - x, runs, text: joinRuns(runs as PdfLayoutAtom[])};
        bulleted.add(stripped);
        listMarkers.set(stripped, {text: /^[•◦▪■□◆◇●○▶►➢➤❖·]$/u.test(glyph) ? glyph : '•', run: line.runs[0]});
        return stripped;
    }).map((line, index) => {
        const normalized = withoutLeader(line);
        const original = rawLines[index];
        const panel = panelLines.get(original);
        if (panel && normalized !== original) {panelLines.delete(original); panelLines.set(normalized, panel);}
        return normalized;
    });
    return {lines, bulleted, listMarkers, tocEntries};
}

function hasSameRuleFigureMask(
    horizontalRules: readonly PdfGraphicsShape[],
    roughFigures: readonly Rectangle[],
    figures: readonly Rectangle[],
): boolean {
    if (roughFigures.length === figures.length && roughFigures.every((rect, index) => {
        const other = figures[index];
        return rect.x === other.x && rect.y === other.y && rect.width === other.width && rect.height === other.height;
    })) {
        return true;
    }
    if (!horizontalRules.length) return true;
    const roughIndex = new PdfYIntervalIndex(roughFigures);
    const figureIndex = new PdfYIntervalIndex(figures);
    for (const rule of horizontalRules) {
        if (rule.width < 6) continue;
        const ruleBottom = bottom(rule);
        const hitRough = roughIndex.hasOverlapY(rule.y, ruleBottom, figure => overlaps(rule, figure));
        const hitFigure = figureIndex.hasOverlapY(rule.y, ruleBottom, figure => overlaps(rule, figure));
        if (hitRough !== hitFigure) return false;
    }
    return true;
}

function detectRegionsAndMath(
    input: PageLayoutInput,
    lines: readonly LayoutLine[],
    font: number,
    wrappers: readonly PdfGraphicsShape[],
    panelBackgrounds: ReadonlySet<PdfGraphicsShape>,
    panelLines: ReadonlyMap<LayoutLine, TextPanel>,
    bulleted: ReadonlySet<LayoutLine>,
    captionedTables: ReadonlyArray<{bounds: Rectangle; dividers: Rectangle[]}>,
    partitioned: PartitionedPageGraphics,
    preliminaryRuleTables: readonly Rectangle[],
    rasterImageIndex: PdfYIntervalIndex<PdfGraphicsShape>,
): {
    regions: PdfPreservedRegion[];
    shadedTables: Rectangle[];
    inRegion: (region: PdfPreservedRegion, line: LayoutLine) => boolean;
    ordinary: LayoutLine[];
    mathLabels: Set<LayoutLine>;
    sentenceLine: (line: LayoutLine) => boolean;
    attachedFigureLabels: Set<LayoutLine>;
    regionGrid: PdfSpatialGrid<PdfPreservedRegion>;
    regionOrder: Map<PdfPreservedRegion, number>;
} {
    // 空间索引加速图形容器与图内行查询，避免大图元页面退化为 O(G*L)。
    const lineGrid = new PdfSpatialGrid<LayoutLine>(Math.max(24, font * 4));
    const lineOrder = new Map<LayoutLine, number>();
    let maxLineFont = font;
    let maxLineHeight = font;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        lineGrid.insert(line);
        lineOrder.set(line, i);
        if (line.fontSize > maxLineFont) maxLineFont = line.fontSize;
        if (line.height > maxLineHeight) maxLineHeight = line.height;
    }
    const linesByBaseline = [...lines].sort((a, b) => a.baseline - b.baseline);
    // 幻灯片的内容框、笔记的段落底色和标题色带都是“装文字的容器”而不是插图：成句的文字占去框内三成以上面积，
    // 或者框占页面三分之一以上且框内多半是成句的行、或字号明显大于图内标注时，框内文字按正文处理。
    const container = (box: Rectangle) => {
        const inside = lineGrid.query(box, 2).filter(line => coversLine(box, line) && readable(line.text));
        if (!inside.length) return false;
        const area = box.width * box.height;
        // 插图的包围盒也会圈入旁边的正文；图内若有成批小于正文字号的短标注，它仍是插图。
        const labels = inside.filter(line => line.fontSize < Math.min(font * 0.9, 11) && textUnits(line.text) < 4).length;
        if (labels > Math.max(3, inside.length * 0.15)) return false;
        if (inside.some(line => textUnits(line.text) >= 4) && inside.reduce((sum, line) => sum + line.width * line.height, 0) >= area * 0.3) return true;
        // 摘要/提示的浅底框常保留较大内边距，文字面积不足三成，但框内仍有接近整行的完整句子。
        if (box.width >= input.width * 0.45 && box.height <= font * 7
            && inside.some(line => textUnits(line.text) >= 12 && line.width >= box.width * 0.6)) return true;
        // 教材的学习目标列表可有大片留白；宽框、正文项目和框顶大标题共同证明这是文字容器。
        const listLines = inside.filter(line => bulleted.has(line) && line.fontSize >= font * .85 && textUnits(line.text) >= 4);
        if (box.width >= input.width * .45 && listLines.length >= 2
            && inside.filter(line => textUnits(line.text) >= 4).length >= inside.length * .6
            && inside.some(line => !bulleted.has(line) && line.fontSize >= font * 1.2 && line.y <= box.y + font * 2.5
                && listLines.every(item => item.y >= bottom(line)))) return true;
        // 单个大字号标签不足以把整张图变成文字容器（嵌入图有时仍带被裁掉的标题文字层）。
        return area >= input.width * input.height * 0.35 && (inside.length >= 3 && median(inside.map(line => line.fontSize)) >= 12 || inside.filter(line => textUnits(line.text) >= 6).length >= inside.length / 2);
    };
    const shadedTables = shadedTableRegions(input.graphics, lines, input.width, font);
    const tableBackgrounds = [...shadedTables, ...captionedTables.map(table => table.bounds)];
    const figureShapes = partitioned.largeFigureCandidates.filter(shape => !panelBackgrounds.has(shape)
        && !(shape.kind !== 'image' && wrappers.some(frame => Math.abs(frame.x - shape.x) <= 1
            && Math.abs(right(frame) - right(shape)) <= 1 && Math.abs(frame.y - shape.y) <= 1 && Math.abs(bottom(frame) - bottom(shape)) <= 1))
        && !tableBackgrounds.some(table => shape.kind === 'path' && shape.x >= table.x - 1
            && right(shape) <= right(table) + 1 && shape.y >= table.y - 1 && bottom(shape) <= bottom(table) + 1)
        && !container(shape));
    const figures = mergedFigures(figureShapes, container);
    // 图形对象的包围盒常把题注一并圈入，上下相邻的两张图还会连同中间的题注并成一个区域；题注是需要翻译的正文，图形在题注处断开。
    const attachedFigureLabels = new Set<LayoutLine>();
    for (let index = 0; index < figures.length; index += 1) {
        const figure = figures[index];
        const inside = lineGrid.query(figure, 2).sort((a, b) => lineOrder.get(a)! - lineOrder.get(b)!);
        const start = inside.find(line => CAPTION_START.test(line.text) && line.y > figure.y + 12 && bottom(line) <= bottom(figure) + 2
            && line.x >= figure.x - 2 && right(line) <= right(figure) + 2 && line.width >= figure.width * 0.4);
        if (!start) continue;
        let end = bottom(start);
        let baseline = start.baseline;
        for (let i = lowerBoundBaseline(linesByBaseline, baseline); i < linesByBaseline.length; i += 1) {
            const line = linesByBaseline[i];
            if (line.baseline - baseline > start.fontSize * 1.5) break;
            if (line.baseline <= baseline || Math.abs(line.fontSize - start.fontSize) > 0.6 || line.x < start.x - 2 || right(line) > right(start) + start.fontSize * 2) continue;
            baseline = line.baseline;
            end = bottom(line);
        }
        const below = bottom(figure) - end - 2;
        figure.height = Math.max(1, start.y - 2 - figure.y);
        // 题注下方剩余的部分是另一张图，继续按同样的规则检查它自己的题注。
        if (below >= 24) figures.splice(index + 1, 0, {x: figure.x, y: end + 2, width: figure.width, height: below});
    }
    // 插图上方的短居中标签属于图形本身；保留它们能让左右子图在裁剪后仍有完整标题，但作者署名、机构与邮箱绝不并入插图。
    const labelSearchTop = maxLineFont * 2.5 + maxLineHeight;
    for (let index = 0; index < figures.length; index += 1) {
        const figure = figures[index];
        const nearby = lineGrid.query({
            x: figure.x - font * 2,
            y: figure.y - labelSearchTop,
            width: figure.width + font * 4,
            height: labelSearchTop,
        }, 2);
        const labels = nearby.filter(line => bottom(line) <= figure.y && figure.y - line.baseline <= Math.max(font, line.fontSize) * 2.5
            && (Math.abs(line.x + line.width / 2 - figure.x - figure.width / 2) <= font * 2 || Math.abs(line.x - figure.x) <= font * 0.25)
            && line.height <= Math.max(font, line.fontSize) * 1.7 && line.width < input.width * .45 && line.text.length <= 80
            && !/^(?:\d+(?:\.\d+)*\.?|[IVXLC]+\.|[A-Z]\.)\s+(?:[|｜]\s*)?\p{Lu}/u.test(line.text)
            && !CAPTION_START.test(line.text) && !/[.!?。！？]$/u.test(line.text) && !/[=∑∫√∈]/u.test(line.text)
            && !line.text.includes('@') && !contactLine.test(line.text) && !affiliationLine.test(line.text) && !byline.test(line.text));
        labels.sort((a, b) => b.baseline - a.baseline);
        if (labels.length) {figures[index] = union(figure, labels[0]); attachedFigureLabels.add(labels[0]);}
    }
    const ruleTables = hasSameRuleFigureMask(partitioned.horizontalRules, partitioned.roughFigures, figures)
        ? preliminaryRuleTables
        : tableRegions(input.graphics, input.width, figures);
    const tables = [...ruleTables, ...shadedTables, ...captionedTables.map(table => table.bounds)];
    const regions: PdfPreservedRegion[] = [
        ...figures.map((box, index) => {
            const rasterShapes = rasterImageIndex.queryY(box.y - 1, bottom(box) + 1).filter(shape => overlaps(box, shape, 1));
            const imageRect = resolveFigureImageRect(box, rasterShapes);
            return {
                ...box,
                id: `figure-${index + 1}`,
                kind: 'figure' as const,
                ...(imageRect ? {hasRasterImage: true, imageRect} : {}),
            };
        }),
        ...tables.map((box, index) => ({...box, id: `table-${index + 1}`, kind: 'table' as const})),
    ];
    // 图形包围盒可能跨栏并圈入下方的正文：图内只有小字短标签属于图形，题注、成句的行、紧随成句行的续行以及幻灯片这类大字号页面上 12 磅以上的图内文字（流程图里的文字）仍是正文；论文页眉图里的期刊名等大字仍属于图。
    const directFigureLines = new Set<LayoutLine>();
    if (wrappers.length) {
        const figureShapeGrid = new PdfSpatialGrid<PdfGraphicsShape>(Math.max(24, font * 4));
        for (const shape of figureShapes) figureShapeGrid.insert(shape);
        for (const line of lines) {
            if (attachedFigureLabels.has(line) || figureShapeGrid.query(line, 2).some(shape => coversLine(shape, line))) {
                directFigureLines.add(line);
            }
        }
    }
    const sentenceLine = (line: LayoutLine) => textUnits(line.text) >= 7
        && (!directFigureLines.has(line) || /[,.!?;:，。！？；：]/u.test(line.text));
    const sentenceSet = new Set<LayoutLine>();
    for (const line of lines) if (sentenceLine(line)) sentenceSet.add(line);
    const prose = new Set<LayoutLine>(panelLines.keys());
    for (let i = 0; i < linesByBaseline.length; i += 1) {
        const line = linesByBaseline[i];
        if (CAPTION_START.test(line.text) || sentenceSet.has(line)) {
            prose.add(line);
            continue;
        }
        const maxGap = (line.fontSize + 0.6) * 1.5;
        for (let j = i - 1; j >= 0; j -= 1) {
            const near = linesByBaseline[j];
            if (line.baseline - near.baseline > maxGap) break;
            if (near.baseline < line.baseline && line.baseline - near.baseline <= near.fontSize * 1.5
                && Math.abs(near.fontSize - line.fontSize) <= 0.6 && line.x >= near.x - 1
                && line.x - near.x <= font * 2.2 && right(line) <= right(near) + 2 && sentenceSet.has(near)) {
                prose.add(line);
                break;
            }
        }
    }
    const inRegion = (region: PdfPreservedRegion, line: LayoutLine) => coversLine(region, line)
        && !(region.kind === 'figure' && (
            prose.has(line) && (wrappers.length > 0 || font >= 14 || line.fontSize > font * 0.65)
            || wrappers.length > 0 && !directFigureLines.has(line)
            || (font >= 14 && line.fontSize >= 12 && readable(line.text))));
    const regionGrid = new PdfSpatialGrid<PdfPreservedRegion>(Math.max(24, font * 4));
    const regionOrder = new Map<PdfPreservedRegion, number>();
    for (let i = 0; i < regions.length; i += 1) {
        regionGrid.insert(regions[i]);
        regionOrder.set(regions[i], i);
    }
    const ordinary = lines.filter(line => !regionGrid.query(line, 2).some(region => inRegion(region, line)));
    const ordinarySet = new Set(ordinary);
    const ordinaryByBaseline = linesByBaseline.filter(line => ordinarySet.has(line));
    const mathLabels = isolatedMathLabels(ordinary, input.graphics, font, input.width, input.height);
    // 行内分式的分子/分母可能是可读单位或多字母变量；真实横分数线、上下两侧字形及紧邻数学符号共同确认它们。
    const fractionFragments = new Set<LayoutLine>();
    interface IndexedFractionAtom extends Rectangle {
        run: PdfLayoutAtom;
        line: LayoutLine;
    }
    const fractionAtomGrid = new PdfSpatialGrid<IndexedFractionAtom>(Math.max(16, font * 3));
    const thinHorizontalRules: PdfGraphicsShape[] = [];
    for (const shape of partitioned.horizontalRules) {
        if (shape.height <= 1 && shape.width >= font * .5) thinHorizontalRules.push(shape);
    }
    if (thinHorizontalRules.length > 0) {
        for (const line of ordinary) {
            for (const run of line.runs) {
                fractionAtomGrid.insert({x: run.x, y: run.baseline, width: run.width, height: 0, run, line});
            }
        }
    }
    const fractionRuns = new Set<PdfLayoutAtom>();
    for (const rule of thinHorizontalRules) {
        if (rule.width > font * 12) continue;
        const local = fractionAtomGrid.query({
            x: rule.x - 1,
            y: rule.y - font * 1.4,
            width: rule.width + 2,
            height: font * 2.8,
        }, 1).filter(entry => entry.run.x + entry.run.width / 2 >= rule.x - 1 && entry.run.x + entry.run.width / 2 <= right(rule) + 1
            && Math.abs(entry.run.baseline - rule.y) <= font * 1.4);
        if (!local.some(entry => entry.run.baseline < rule.y - .5) || !local.some(entry => entry.run.baseline > rule.y + .5)) continue;
        const math = local.some(entry => /[\d\p{Script=Greek}\p{Sm}·]|\p{Ll}\p{Lu}/u.test(entry.run.text))
            || fractionAtomGrid.query({
                x: rule.x - font * 2,
                y: rule.y - font,
                width: rule.width + font * 4,
                height: font * 2,
            }, 1).some(entry => /[=∑∫√]/u.test(entry.run.text) && Math.abs(entry.run.baseline - rule.y) <= font
                && Math.max(entry.run.x - right(rule), rule.x - right(entry.run)) <= font * 2);
        if (!math) continue;
        const localLines = new Set<LayoutLine>();
        for (const entry of local) {
            fractionRuns.add(entry.run);
            localLines.add(entry.line);
        }
        for (const line of localLines) {
            if (line.text.length <= 45 && textUnits(line.text) <= 5
                && line.x >= rule.x - font && right(line) <= right(rule) + font) {
                fractionFragments.add(line);
            }
        }
    }
    // 相邻的多个分母可能共用一条提取行；括号组件留在分式周围，不能把它们当成新的可读段落。
    if (fractionRuns.size > 0) {
        for (const line of ordinary) if (line.text.length <= 45 && textUnits(line.text) <= 5 && line.runs.some(run => fractionRuns.has(run))
            && line.runs.every(run => fractionRuns.has(run) || /^[()[\]{}⎛⎜⎝⎞⎟⎠⎡⎢⎣⎤⎥⎦⎧⎨⎩⎫⎬⎭\s]+$/u.test(run.text))) fractionFragments.add(line);
    }
    const formulas = ordinary.filter(line => fractionFragments.has(line)
        || formulaLine(line, input.width, baselineWindow(ordinaryByBaseline, line.baseline - font * 1.6, line.baseline + font * 1.6), font));
    if (formulas.length > 0) {
        const fractionRuleGrid = new PdfSpatialGrid<PdfGraphicsShape>(Math.max(16, font * 3));
        for (const rule of thinHorizontalRules) fractionRuleGrid.insert(rule);
        let formulaCount = 0;
        for (const line of formulas) {
            const piecewiseCandidates = baselineWindow(ordinaryByBaseline, line.baseline - font * 3, line.baseline + font * 3);
            let bounds: Rectangle = piecewiseFormulaBounds(line, piecewiseCandidates, font) ?? line;
            const fractionRules = fractionRuleGrid.query({
                x: line.x - font,
                y: line.baseline - font,
                width: line.width + font * 2,
                height: font * 2,
            }, 1).filter(rule => rule.x <= right(line) + font && right(rule) >= line.x - font && Math.abs(rule.y - line.baseline) <= font);
            // 独立公式的小上下标、分式和式号与公式一起保留；不能把下一行正文并入遮盖区域。
            const nearbyOrdinary = baselineWindow(ordinaryByBaseline, line.baseline - font * 1.65, line.baseline + font * 1.65);
            for (const near of nearbyOrdinary) {
                if (near === line || near.text.length > 45 || near.width > input.width * 0.5) continue;
                // 教材的短提问紧接着上一题的答案公式；独立列表条目和成句文字不是该公式的上下标。
                if (bulleted.has(near) || readable(near.text) && textUnits(near.text) >= 4
                    && !/(?:(?:^|\s)(?:if|when|for)\b.*\p{Sm}|^otherwise\b)/iu.test(near.text)
                    // 单位换算分式常包含多个可读词；只有横分数线两侧有对齐字形，才允许按公式保留。
                    && !fractionRules.some(rule => Math.abs(near.baseline - rule.y) <= font * 1.2
                        && near.runs.some(run => run.x + run.width / 2 >= rule.x && run.x + run.width / 2 <= right(rule))
                        && baselineWindow(ordinaryByBaseline, rule.y - font * 1.2, rule.y + font * 1.2).some(peer =>
                            (peer.baseline - rule.y) * (near.baseline - rule.y) < 0 && Math.abs(peer.baseline - rule.y) <= font * 1.2
                            && peer.runs.some(run => run.x + run.width / 2 >= rule.x && run.x + run.width / 2 <= right(rule))))) continue;
                if (overlaps({...line, x: line.x - font, width: line.width + font * 2, y: line.y - font, height: line.height + font * 2}, near) || /^\(\d+\)$/u.test(near.text)) bounds = union(bounds, near);
            }
            let existing: PdfPreservedRegion | undefined;
            let bestFormulaOrder = Infinity;
            for (const region of regionGrid.query(bounds, 0)) {
                if (region.kind !== 'formula') continue;
                const order = regionOrder.get(region)!;
                if (order < bestFormulaOrder && overlaps(region, bounds)) {
                    existing = region;
                    bestFormulaOrder = order;
                }
            }
            if (existing) {
                Object.assign(existing, union(existing, bounds));
                regionGrid.insert(existing);
            } else {
                const created: PdfPreservedRegion = {...bounds, id: `formula-${++formulaCount}`, kind: 'formula'};
                regionOrder.set(created, regions.length);
                regions.push(created);
                regionGrid.insert(created);
            }
        }
    }
    // 记录原区域字形，阅读排版仍使用原页像素，不根据扁平字符串重建公式或表格。
    regions.forEach(region => {
        const matched = lineGrid.query(region, 2).filter(line => inRegion(region, line));
        matched.sort((a, b) => lineOrder.get(a)! - lineOrder.get(b)!);
        region.source = matched.map(line => line.text).join(' ');
    });
    return {regions, shadedTables, inRegion, ordinary, mathLabels, sentenceLine, attachedFigureLabels, regionGrid, regionOrder};
}

function orderReadingBlocksAndRegions(
    blocks: PdfLayoutBlock[],
    blockTables: ReadonlyMap<PdfLayoutBlock, PdfPreservedRegion>,
    borderlessTables: ReturnType<typeof findBorderlessTables>,
    borderlessCaptions: ReadonlySet<LayoutLine>,
    inferredColumnTables: ReadonlySet<PdfPreservedRegion>,
    regions: PdfPreservedRegion[],
    pageWidth: number,
    font: number,
): {blocks: PdfLayoutBlock[]; preservedRegions: PdfPreservedRegion[]} {
    // 表格以完整区域参与分栏；内部按物理单元格行列展开，不能把较宽的描述列提前当成通栏正文。
    const tableGroups = new Map<PdfPreservedRegion, PdfLayoutBlock[]>();
    for (const block of blocks) {
        const table = blockTables.get(block);
        if (table) {const cells = tableGroups.get(table) ?? []; cells.push(block); tableGroups.set(table, cells);}
    }
    const tableUnits = new Map<PdfLayoutBlock, PdfLayoutBlock[]>();
    const tableCaptions = new Map<PdfLayoutBlock, PdfLayoutBlock>();
    const readingBlocks = blocks.filter(block => !blockTables.has(block));
    for (const [region, cells] of tableGroups) {
        const unit: PdfLayoutBlock = {...cells[0], ...region, source: '', kind: 'table'};
        const title = readingBlocks.find(block => block.lines!.some(line => borderlessCaptions.has(line as LayoutLine))
            && borderlessTables.some(table => table.bounds.x === region.x && table.bounds.y === region.y && table.caption.text === block.source));
        if (title) {
            readingBlocks.splice(readingBlocks.indexOf(title), 1);
            unit.y = Math.min(title.y, region.y);
            unit.height = bottom(region) - unit.y;
            tableCaptions.set(unit, title);
        }
        tableUnits.set(unit, cells);
        readingBlocks.push(unit);
    }
    let readingOrder = 0;
    const ordered: PdfLayoutBlock[] = [];
    const useVerticalRtl = verticalRtlReadingOrder.supports({blocks: readingBlocks, pageWidth, bodyFont: font});
    const useHorizontalRtl = !useVerticalRtl && multiColumnRtlReadingOrder.supports({blocks: readingBlocks, pageWidth, bodyFont: font});
    const rtlDirectional = useVerticalRtl || useHorizontalRtl;
    if (useVerticalRtl) {
        ordered.push(...verticalRtlReadingOrder.order({blocks: readingBlocks, pageWidth, bodyFont: font}));
    } else if (useHorizontalRtl) {
        ordered.push(...multiColumnRtlReadingOrder.order({blocks: readingBlocks, pageWidth, bodyFont: font}));
    } else {
        // 每个连续排版带先读左列再读右列；通栏标题/正文充当列带之间的分隔。
        let band: PdfLayoutBlock[] = [];
        const flush = () => {
            const columns: Array<{start: number; end: number}> = [];
            // 并排的两栏在水平方向互不重叠；同一栏里缩进不同的块（收窄的摘要、居中的小标题、悬挂缩进）彼此重叠，仍按上下顺序阅读。
            // 先由多行的正文段落与题注确定各栏，再安放标题、单行文字和表格单元格（多行的单元格很窄，不能用来定栏）；每一组里从窄到宽，横跨两栏的块（居中的题注、跨栏的小标题）归入它碰到的最左一栏，但不把两栏连成一栏。
            const seed = (block: PdfLayoutBlock) => Number(!(block.lineCount > 1 && (block.kind === 'text' || block.kind === 'caption')));
            for (const block of [...band].sort((a, b) => seed(a) - seed(b) || a.width - b.width || a.x - b.x || a.y - b.y)) {
                const touched = columns.flatMap((range, index) => Math.min(right(block), range.end) - Math.max(block.x, range.start) > Math.min(block.width, range.end - range.start) * 0.5 ? [index] : []);
                if (!touched.length) {block.column = columns.length; columns.push({start: block.x, end: right(block)}); continue;}
                const target = touched.reduce((leftmost, index) => columns[index].start < columns[leftmost].start ? index : leftmost);
                block.column = target;
                // 正文段落完全盖住的几个窄栏（图旁的两行小标注、缩进的短段）其实都在这一栏里，并入同一栏。
                const absorbed = touched.length > 1 && !seed(block) && touched.every(index => columns[index].start >= block.x - 2 && columns[index].end <= right(block) + 2);
                if (absorbed) for (const index of touched) if (index !== target) {band.forEach(other => {if (other.column === index) other.column = target;}); columns[index] = {start: Infinity, end: -Infinity};}
                if (touched.length === 1 || absorbed) columns[target] = {start: Math.min(columns[target].start, block.x), end: Math.max(columns[target].end, right(block))};
            }
            // 栏号按从左到右重排。
            const rank = columns.map((_, index) => index).sort((a, b) => columns[a].start - columns[b].start);
            band.forEach(block => {block.column = rank.indexOf(block.column!);});
            // 真正的分栏是左右并排的；水平方向错开但一上一下的块（居中的题目与其下靠左的小标题）只是同一栏里的先后两块。
            const extent = (index: number) => band.filter(block => block.column === index).reduce((range, block) => ({top: Math.min(range.top, block.y), bottom: Math.max(range.bottom, bottom(block))}), {top: Infinity, bottom: -Infinity});
            const extents = columns.map((_, index) => extent(index)).filter(range => range.top < range.bottom);
            if (!extents.some((one, index) => extents.some((other, otherIndex) => otherIndex > index && Math.min(one.bottom, other.bottom) - Math.max(one.top, other.top) > font * 0.5))) band.forEach(block => {block.column = 0;});
            ordered.push(...band.sort((a, b) => a.kind === 'metadata' && b.kind === 'metadata' ? a.y - b.y || a.x - b.x : a.column! - b.column! || a.y - b.y));
            band = [];
        };
        for (const block of readingBlocks.sort((a, b) => a.y - b.y || a.x - b.x)) {
            if (block.width > pageWidth * 0.58 || (block.kind === 'heading' && block.textAlign === 'center') || block.kind === 'footer') {flush(); block.column = 0; ordered.push(block);}
            else band.push(block);
        }
        flush();
    }
    const reading = ordered.flatMap(block => {
        const cells = tableUnits.get(block);
        if (!cells) return [block];
        // 这些单元格均由 table 草稿创建，cellBounds 在登记 blockTables 前已经生成。
        const rows = uniqueEdges(cells.map(cell => cell.cellBounds!.y));
        const rowOf = new Map(cells.map(cell => [cell, rows.findIndex(y => Math.abs(y - cell.cellBounds!.y) < .6)]));
        const region = blockTables.get(cells[0])!;
        const rowMajor = inferredColumnTables.has(region);
        const sorted = cells.sort((a, b) => {
            const bandDiff = rowOf.get(a)! - rowOf.get(b)!;
            if (bandDiff !== 0) return bandDiff;
            // 无显式竖线的三线表体共享同一 cellBounds.y；按视觉行优先、再按列保持行主序阅读。
            if (rowMajor && Math.abs(a.y - b.y) > Math.max(2, Math.min(a.fontSize, b.fontSize) * 0.5)) return a.y - b.y;
            return (rtlDirectional ? b.cellBounds!.x - a.cellBounds!.x : a.cellBounds!.x - b.cellBounds!.x) || a.y - b.y;
        }).map(cell => {cell.column = block.column; return cell;});
        const title = tableCaptions.get(block);
        return title ? [title, ...sorted] : sorted;
    });
    reading.forEach(block => {block.readingOrder = readingOrder++;});
    // 同一图带中的左右子图可能顶边不齐，按重叠高度识别同带后从左向右阅读。
    const regionBands: PdfPreservedRegion[][] = [];
    for (const region of regions.sort((a, b) => a.y - b.y || a.x - b.x)) {
        const currentBand = regionBands.at(-1);
        if (region.kind === 'figure' && currentBand?.every(previous => previous.kind === 'figure')
            && currentBand.some(previous => Math.min(bottom(region), bottom(previous)) - Math.max(region.y, previous.y) > Math.min(region.height, previous.height) * .5)) {
            currentBand.push(region);
        } else regionBands.push([region]);
    }
    return {blocks: reading, preservedRegions: regionBands.flatMap(currentBand => currentBand.sort((a, b) => a.x - b.x))};
}

export function analyzePdfPageLayout(input: PageLayoutInput): {blocks: PdfLayoutBlock[]; preservedRegions: PdfPreservedRegion[]} {
    const borderlessTables = findBorderlessTables(input.atoms, input.graphics, input.width);
    const captionedTables = [...captionedTableGeometry(input.atoms, input.graphics, input.width), ...borderlessTables];
    const partitionedGraphics = partitionPageGraphics(input.graphics, input.width, input.height);
    const roughFigures = partitionedGraphics.roughFigures;
    const preliminaryRuleTables = detectRuleTableRegions(input.graphics, input.width, roughFigures);
    const graphicsIndex = new PdfYIntervalIndex(input.graphics);
    const allPathsIndex = new PdfYIntervalIndex(partitionedGraphics.allPaths);
    const rasterImageIndex = new PdfYIntervalIndex(partitionedGraphics.images);
    const inferredTableDividers = [
        ...sideBySideTableDividers(preliminaryRuleTables),
        ...inferBooktabsColumnDividers(preliminaryRuleTables, input.atoms, input.graphics),
    ];
    const tableDividers = [...captionedTables.flatMap(table => table.dividers), ...inferredTableDividers];
    const {verticalDividers, horizontalCellDividers} = resolveCellDividers(input, tableDividers, partitionedGraphics);

    // 正文字号按字符数加权取中位数，标题、脚注和页眉不主导版面基准。
    const sized = input.atoms.filter(atom => atom.fontSize >= 6).sort((a, b) => a.fontSize - b.fontSize);
    let remaining = sized.reduce((sum, atom) => sum + atom.text.length, 0) / 2;
    const font = sized.find(atom => (remaining -= atom.text.length) <= 0)?.fontSize ?? 10;
    const wrappers = partitionedGraphics.wrappers;
    const panelCandidates = wrappers.length ? findTextPanels(input, font) : [];
    const panelAtoms = new Set<PdfLayoutAtom>();
    const panelLines = new Map<LayoutLine, TextPanel>();
    for (const panel of panelCandidates) {
        if (panel.atoms.some(atom => panelAtoms.has(atom))) continue;
        for (const atom of panel.atoms) panelAtoms.add(atom);
        for (const line of panel.lines) panelLines.set(line, panel);
    }
    const panelBackgrounds = new Set(panelCandidates.filter(panel => panel.atoms.every(atom => panelAtoms.has(atom))).map(panel => panel.box));
    const rawLines = groupPdfLayoutLinesWithStrategies({
        atoms: panelAtoms.size ? input.atoms.filter(atom => !panelAtoms.has(atom)) : input.atoms,
        verticalDividers,
        horizontalCellDividers,
    });
    if (panelLines.size) {
        rawLines.push(...panelLines.keys());
        rawLines.sort((a, b) => a.baseline - b.baseline || a.x - b.x);
    }

    const {lines, bulleted, listMarkers, tocEntries} = normalizeBulletsAndLeaders(rawLines, panelLines);
    // 正文行距：同栏、正文字号的上下相邻两行之间最常见的基线距离。文字处理软件导出的文档常用 1.5 到 2 倍行距，
    // 段落合并与标题折行的间距上限随它放宽；常见的单倍行距（不超过字号的 1.25 倍）保持原有上限。
    const bodyGaps: number[] = [];
    lines.forEach((line, index) => {
        if (Math.abs(line.fontSize - font) > 0.6) return;
        for (let next = index + 1; next < lines.length && lines[next].baseline - line.baseline <= font * 2.8; next += 1) {
            const below = lines[next];
            const gap = below.baseline - line.baseline;
            if (gap > font * 0.9 && Math.abs(below.fontSize - font) <= 0.6 && Math.min(right(line), right(below)) - Math.max(line.x, below.x) >= Math.min(line.width, below.width) * 0.5) {
                bodyGaps.push(gap);
                break;
            }
        }
    });
    const loose = bodyGaps.length >= 3 ? Math.max(1, median(bodyGaps) / (font * 1.25)) : 1;
    const borderlessCaptions = new Set(lines.filter(line => borderlessTables.some(table => line.text === table.caption.text
        && Math.abs(line.x - table.caption.x) <= 1 && Math.abs(line.y - table.caption.y) <= 1)));

    const {regions, shadedTables, inRegion, ordinary, mathLabels, sentenceLine, attachedFigureLabels, regionGrid, regionOrder} = detectRegionsAndMath(
        input, lines, font, wrappers, panelBackgrounds, panelLines, bulleted, captionedTables, partitionedGraphics, preliminaryRuleTables, rasterImageIndex,
    );
    const linesByBaseline = [...lines].sort((a, b) => a.baseline - b.baseline);
    const vectorFigures = new Set(regions.filter(region =>
        region.kind === 'figure' && isVectorFigureRegion(region, graphicsIndex.queryY(region.y - 1, bottom(region) + 1))));
    // 拆分矢量图表内部粘连在一起的相邻刻度、图例与流程图节点，避免图内文字相互折叠。
    const refinedLines = vectorFigures.size
        ? lines.flatMap(line => {
            let fig: PdfPreservedRegion | undefined;
            let bestOrder = Infinity;
            for (const region of regionGrid.query(line, 2)) {
                if (region.kind !== 'figure' || !vectorFigures.has(region)) continue;
                const order = regionOrder.get(region)!;
                if (order < bestOrder && inRegion(region, line)) {
                    fig = region;
                    bestOrder = order;
                }
            }
            if (!fig) return [line];
            return splitVectorFigureLine(line, graphicsIndex.queryY(line.y - 1, bottom(line) + 1));
        }).sort((a, b) => a.baseline - b.baseline || a.x - b.x)
        : lines;

    const authorRows = ordinary.filter(line => line.y < input.height * 0.45 && line.width < input.width * 0.35);
    const authorBuckets = new Map<number, LayoutLine[]>();
    for (const line of authorRows) {
        const key = Math.round(line.baseline / 2);
        const bucket = authorBuckets.get(key) || [];
        bucket.push(line);
        authorBuckets.set(key, bucket);
    }
    const nameLike = (line: LayoutLine) => /^[\p{Lu}][\p{L}.'’-]*(?:\s+[\p{Lu}][\p{L}.'’-]*){0,3}$/u.test(line.text);
    const gridRows = [...authorBuckets.values()].filter(bucket => bucket.length >= 3);
    const namedRows = gridRows.filter(bucket => bucket.every(nameLike) && lines.some(above => above.baseline < bucket[0].baseline && above.fontSize > bucket[0].fontSize * 1.3));
    const authorGrid = ordinary.some(line => line.text.includes('@')) ? gridRows.flat() : namedRows.length >= 2 ? namedRows.flat() : [];
    const authorStart = authorGrid.reduce((start, line) => Math.min(start, line.y), Infinity);
    const authorEnd = authorGrid.reduce((end, line) => Math.max(end, bottom(line)), -Infinity) + font * 4.5;

    const footnotes = new Set<LayoutLine>();
    const footnoteList: LayoutLine[] = [];
    const separators = partitionedGraphics.horizontalRules.filter(shape => shape.y >= input.height * .55
        && shape.width >= font * 2.4 && shape.width <= input.width * .5);
    for (const line of lines) {
        if (line.fontSize > font * .9 || !readable(line.text)) continue;
        const afterRule = separators.some(rule => line.y >= bottom(rule) - 1 && line.y - bottom(rule) <= font * 2.5
            && Math.abs(line.x - rule.x) <= font * 2 && right(line) >= right(rule) - font);
        const continuation = !afterRule && footnoteList.some(previous => line.baseline > previous.baseline && line.baseline - previous.baseline <= line.fontSize * 1.8
            && Math.abs(line.fontSize - previous.fontSize) <= .6 && Math.abs(line.x - previous.x) <= font * 2
            && Math.min(right(line), right(previous)) > Math.max(line.x, previous.x));
        if (afterRule || continuation) {
            footnotes.add(line);
            footnoteList.push(line);
        }
    }
    const authorDetails = new Set<LayoutLine>();
    for (const [index, line] of ordinary.entries()) {
        if (line.y >= input.height * 0.45 || CAPTION_START.test(line.text) || bulleted.has(line) || tocEntries.has(line)) continue;
        const nameText = line.text.replace(/(?<=\p{L})\s*[´¨]\s*(?=\p{Ll})/gu, '');
        if (byline.test(nameText) && lines.some(above => above.baseline < line.baseline && above.fontSize > line.fontSize * 1.1)) {
            authorDetails.add(line);
            continue;
        }
        const previous = ordinary[index - 1];
        if (previous && authorDetails.has(previous) && line.text.length < 120
            && (contactLine.test(line.text) || !sentenceLine(line) && (affiliationLine.test(line.text) || MULTI_AFFILIATION_LINE.test(line.text)))
            && line.baseline > previous.baseline && line.baseline - previous.baseline <= previous.fontSize * 2.5
            && line.fontSize <= previous.fontSize * 1.05 && (Math.abs(line.x - previous.x) <= font
                || Math.abs(line.x + line.width / 2 - previous.x - previous.width / 2) <= font)) authorDetails.add(line);
    }

    const classify = (line: LayoutLine): DraftBlock['kind'] => {
        if (footnotes.has(line)) return 'text';
        if (line.y > input.height * 0.92 && /^\d{1,4}$/u.test(line.text.trim())) return 'footer';
        const header = bottom(line) < input.height * 0.065;
        const trailer = line.y > input.height * 0.945;
        if ((header || trailer) && line.fontSize <= font * 1.05 && line.text.length < 120
            && !lines.some(near => header ? near.y >= bottom(line) - 1 && near.y - bottom(line) < font * 1.2 : bottom(near) <= line.y + 1 && line.y - bottom(near) < font * 1.2)) return 'footer';
        if (CAPTION_START.test(line.text) || borderlessCaptions.has(line)) return 'caption';
        if (authorDetails.has(line)) return 'metadata';
        if (spacedSectionTitle(line) && !mathLabels.has(line) && !authorGrid.includes(line) && !regions.some(region => coversLine(region, line))
            && lines.some(near => near.baseline - line.baseline >= line.fontSize * .8 && near.baseline - line.baseline <= line.fontSize * 3.5
                && near.fontSize >= line.fontSize * .65 && near.fontSize <= line.fontSize * 1.15
                && near.x <= line.x + line.width / 2 && right(near) >= line.x + line.width / 2 && readable(near.text) && textUnits(near.text) >= 5)) return 'heading';
        if (mathLabels.has(line) || !readable(line.text)) return 'formula';
        const numbered = line.fontSize >= font * 0.95 && line.text.length < 120;
        const listItem = () => baselineWindow(linesByBaseline, line.baseline, line.baseline + line.fontSize * 1.45 * loose)
            .some(near => near.baseline > line.baseline
                && (near.x > line.x + 2 ? near.x - line.x <= font * 4 : Math.abs(near.x - line.x) <= 1 && near.width >= line.width * 0.9));
        const midParagraph = () => baselineWindow(linesByBaseline, line.baseline - line.fontSize * 1.45 * loose, line.baseline)
            .some(near => near.baseline < line.baseline
                && Math.abs(near.fontSize - line.fontSize) <= 0.6 && near.x <= line.x + 1 && right(near) >= right(line) - 2 && near.width >= line.width * 0.9 && !/[.!?:。！？：]$/u.test(near.text));
        if ((numbered && !/[-‐‑]$/u.test(line.text) && !midParagraph() && ((/^\d{1,2}(?:\.\d{1,2})*\s+[A-Z]/u.test(line.text) && !(line.text.split(/\s+/u).length > 6 && listItem())) || (/^\d{1,2}(?:\.\d{1,2})*\.\s+[A-Z]/u.test(line.text) && line.text.split(/\s+/u).length <= 9 && !/[.,;:]$/u.test(line.text) && !listItem())))
            || (line.text.length < 80 && sectionTitle.test(line.text))
            || (numbered && /^(?:[IVXLC]+|[A-Z])\.\s+[A-Z]/u.test(line.text) && line.text.split(/\s+/u).length <= 10 && !/[.,;:]$/u.test(line.text) && !/\s[A-Z]\.\s/u.test(line.text) && !midParagraph() && !listItem()) || (line.fontSize >= font * 1.32 && line.text.length < 100)) return 'heading';
        if ((line.text.includes('@') && (line.y < input.height * 0.45 || /^(?:[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}(?:[\s,;]+|$))+$/u.test(line.text.trim())))
            || (line.y >= authorStart && line.y <= authorEnd && line.width < input.width * 0.35 && line.text.length < 100)) return 'metadata';
        return 'text';
    };

    const columnEdges = new Map<string, number>();
    const columnRight = (line: LayoutLine) => {
        const key = `${Math.round(line.x)}:${Math.round(line.fontSize * 2)}`;
        if (!columnEdges.has(key)) columnEdges.set(key, lines.reduce((edge, other) => Math.abs(other.x - line.x) <= font * 3 && Math.abs(other.fontSize - line.fontSize) <= 0.6 ? Math.max(edge, right(other)) : edge, 0));
        return columnEdges.get(key)!;
    };
    interface TableEdgeCache {
        xs: number[];
        ys: number[];
        verticalRules: Rectangle[];
        horizontalRules: Rectangle[];
        shortVerticalRules: Rectangle[];
        regionGraphics: PdfGraphicsShape[];
        shaded: boolean;
        baselineSlack: number;
        numericLines: LayoutLine[];
        rowEdgesByColumn: Map<string, number[]>;
    }
    const tableEdges = new Map<PdfPreservedRegion, TableEdgeCache>();
    const isNumericTableLine = (other: LayoutLine): boolean => !readable(other.text)
        && ((/\d/u.test(other.text)
            && (!/\p{L}/u.test(other.text.replace(/(\d)[eE]([+\-−]?\d)/gu, '$1$2'))
                || /^[+\-−]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[eE][+\-−]?\d+)?\s*°?\p{L}+\p{N}*(?:[\/·⋅*]°?\p{L}+\p{N}*)*$/u.test(other.text.trim())))
            || /^[OΩΘo]\s*\(/u.test(other.text.trim()));
    const getTableEdges = (region: PdfPreservedRegion): TableEdgeCache => {
        const cached = tableEdges.get(region);
        if (cached) return cached;
        const regionGraphics = allPathsIndex.queryY(region.y - 2, bottom(region) + 2).filter(shape => shape.x >= region.x - 2 && right(shape) <= right(region) + 2
            && shape.y >= region.y - 2 && bottom(shape) <= bottom(region) + 2);
        const regionDividers = tableDividers.filter(divider => divider.x >= region.x - 2 && right(divider) <= right(region) + 2
            && divider.y >= region.y - 2 && bottom(divider) <= bottom(region) + 2);
        const rules: Rectangle[] = [...regionGraphics, ...regionDividers];
        const verticalRules = rules.filter(shape => shape.width <= 2 && shape.height >= 4);
        const horizontalRules = rules.filter(shape => shape.height <= 2 && shape.width >= 6);
        const shortVerticalRules = verticalRules.filter(shape => shape.height <= font * 1.5);
        const shaded = shadedTables.some(table => Math.abs(table.y - region.y) < 1 && Math.abs(table.x - region.x) < 1);
        let xs = uniqueEdges([region.x, ...verticalRules.map(shape => shape.x), right(region)]);
        if (!verticalRules.length && shaded) {
            const anchors = uniqueEdges(lines.filter(line => coversLine(region, line)).map(line => line.x));
            const padding = Math.max(2, Math.min(font, anchors[0] - region.x));
            xs = [region.x, ...anchors.slice(1).map(x => x - padding), right(region)];
        }
        const ys = uniqueEdges(rules.flatMap(shape => shape.width >= region.width * 0.7
            || shape.width <= 2 && shape.height <= font * 1.5 ? [shape.y, bottom(shape)] : []));
        const baselineSlack = captionedTables.some(table => Math.abs(table.bounds.x - region.x) < 1 && Math.abs(table.bounds.y - region.y) < 1) ? font * .35 : 1;
        const numericLines = linesByBaseline.filter(other => coversLine(region, other) && isNumericTableLine(other));
        const entry: TableEdgeCache = {
            xs,
            ys: ys.length >= 2 ? ys : [region.y, bottom(region)],
            verticalRules,
            horizontalRules,
            shortVerticalRules,
            regionGraphics,
            shaded,
            baselineSlack,
            numericLines,
            rowEdgesByColumn: new Map(),
        };
        tableEdges.set(region, entry);
        return entry;
    };
    const findEdgeLe = (edges: readonly number[], target: number, fallback: number): number => {
        for (let i = edges.length - 1; i >= 0; i -= 1) if (edges[i] <= target) return edges[i];
        return fallback;
    };
    const findEdgeLt = (edges: readonly number[], target: number, fallback: number): number => {
        for (let i = edges.length - 1; i >= 0; i -= 1) if (edges[i] < target) return edges[i];
        return fallback;
    };
    const findEdgeGt = (edges: readonly number[], target: number, fallback: number): number => {
        for (let i = 0; i < edges.length; i += 1) if (edges[i] > target) return edges[i];
        return fallback;
    };
    const cellBounds = (draft: DraftBlock): Rectangle | undefined => {
        if (draft.region?.kind !== 'table') return;
        const region = draft.region;
        const edges = getTableEdges(region);
        const center = draft.bounds.x + draft.bounds.width / 2;
        const first = draft.lines[0];
        const last = draft.lines.at(-1)!;
        const hasVerticalRules = edges.verticalRules.length > 0;
        const rowXs = hasVerticalRules
            ? uniqueEdges([
                region.x,
                ...edges.verticalRules
                    .filter(shape => shape.y <= last.baseline + 2 && bottom(shape) >= first.baseline - 2)
                    .map(shape => shape.x),
                right(region),
            ])
            : edges.xs;
        const x = findEdgeLe(rowXs, center, region.x);
        const endX = findEdgeGt(rowXs, center, right(region));
        const colKey = `${x}:${endX}`;
        let rowEdges = edges.rowEdgesByColumn.get(colKey);
        if (!rowEdges) {
            const localRows = uniqueEdges(edges.horizontalRules
                .filter(shape => shape.x <= x + 2 && right(shape) >= endX - 2)
                .flatMap(shape => [shape.y, bottom(shape)]));
            const shortEdges = edges.shortVerticalRules
                .filter(shape => Math.abs(shape.x - x) <= 1 || Math.abs(shape.x - endX) <= 1)
                .flatMap(shape => [shape.y, bottom(shape)]);
            rowEdges = localRows.length >= 2 ? uniqueEdges([...localRows, ...shortEdges]) : edges.ys;
            edges.rowEdgesByColumn.set(colKey, rowEdges);
        }
        const y = findEdgeLt(rowEdges, first.baseline, region.y);
        const endY = findEdgeGt(rowEdges, last.baseline, bottom(region));
        return {x, y, width: Math.max(1, endX - x), height: Math.max(1, endY - y)};
    };
    let singleLineCells: Map<PdfPreservedRegion, Map<LayoutLine, Rectangle | undefined>> | undefined;
    const singleLineCellBounds = (line: LayoutLine, region: PdfPreservedRegion): Rectangle | undefined => {
        const regionCells = singleLineCells ??= new Map();
        let cells = regionCells.get(region);
        if (!cells) {cells = new Map(); regionCells.set(region, cells);}
        if (!cells.has(line)) cells.set(line, cellBounds({lines: [line], kind: 'table', region, bounds: line}));
        return cells.get(line);
    };
    const sameGridCell = (last: LayoutLine, line: LayoutLine, region: PdfPreservedRegion) => {
        const first = singleLineCellBounds(last, region);
        const next = singleLineCellBounds(line, region);
        return !!first && !!next && getTableEdges(region).verticalRules.length > 0
            && first.x === next.x && first.y === next.y && first.width === next.width && first.height === next.height;
    };
    const newTableRow = (last: LayoutLine, line: LayoutLine, region: PdfPreservedRegion) => {
        const edges = getTableEdges(region);
        const minY = last.baseline + 1;
        const maxY = line.baseline - 1;
        // 局部跨列横线（如 LaTeX \cmidrule）分隔多级表头的上下两层，优先级高于相邻列短横线豁免。
        const minRuleWidth = Math.max(12, Math.min(last.width, line.width) * 0.6);
        const hasLocalHorizontalRule = edges.regionGraphics.some(shape => shape.height <= 2
            && shape.width >= minRuleWidth
            && shape.x <= right(last) + 2 && right(shape) >= last.x - 2
            && ((shape.y > minY && shape.y < maxY) || (bottom(shape) > minY && bottom(shape) < maxY)));
        if (hasLocalHorizontalRule) return true;
        if (sameGridCell(last, line, region)) {
            const cell = singleLineCellBounds(last, region)!;
            if (edges.horizontalRules.some(shape => shape.y > cell.y + 1 && bottom(shape) < bottom(cell) - 1
                && (shape.x >= right(cell) - 2 || right(shape) <= cell.x + 2))) return false;
        }
        if (edges.regionGraphics.some(shape => (shape.width >= region.width * 0.7 && (shape.height <= 2 || edges.shaded)
            || shape.width <= 2 && shape.height <= line.fontSize * 1.5)
            && ((shape.y > minY && shape.y < maxY) || (bottom(shape) > minY && bottom(shape) < maxY)))) return true;
        const minBaseline = line.baseline - edges.baselineSlack;
        const maxBaseline = line.baseline + edges.baselineSlack;
        const startIdx = lowerBoundBaseline(edges.numericLines, minBaseline);
        return startIdx < edges.numericLines.length && edges.numericLines[startIdx].baseline <= maxBaseline;
    };

    const drafts: DraftBlock[] = [];
    const lineCount = refinedLines.length;
    const lineDraftByIndex: Array<DraftBlock | undefined> = new Array(lineCount);
    const panelDrafts = new Map<TextPanel, DraftBlock>();
    let active: DraftBlock[] = [];
    const lineIndexes = new Map(refinedLines.map((line, index) => [line, index]));
    // 预计算同行左右相邻栏边界，将活跃草稿循环内的同行邻居扫描降为 O(1) 比较。
    const lineRightPeerLeft = new Float64Array(lineCount);
    const lineLeftPeerRight = new Float64Array(lineCount);
    lineRightPeerLeft.fill(Infinity);
    lineLeftPeerRight.fill(-Infinity);
    let peerWindowStart = 0;
    for (let index = 0; index < lineCount; index += 1) {
        const line = refinedLines[index];
        const lineLeftBound = line.x - font;
        const lineRightBound = right(line) + font;
        while (peerWindowStart < index && line.baseline - refinedLines[peerWindowStart].baseline > 1) {
            peerWindowStart += 1;
        }
        for (let peerIndex = peerWindowStart; peerIndex < lineCount; peerIndex += 1) {
            if (peerIndex === index) continue;
            const peer = refinedLines[peerIndex];
            if (peer.baseline - line.baseline > 1) break;
            if (peer.x >= lineRightBound && peer.x < lineRightPeerLeft[index]) {
                lineRightPeerLeft[index] = peer.x;
            }
            const peerRight = right(peer);
            if (peerRight <= lineLeftBound && peerRight > lineLeftPeerRight[index]) {
                lineLeftPeerRight[index] = peerRight;
            }
        }
    }
    const crossesColumnPeer = (index: number, bounds: Rectangle): boolean => {
        const line = refinedLines[index];
        const boundsRight = right(bounds);
        if (bounds.x >= line.x - font && boundsRight <= right(line) + font) return false;
        return lineRightPeerLeft[index] < boundsRight - font || lineLeftPeerRight[index] > bounds.x + font;
    };
    const unfinished = (draft: DraftBlock) => draft.kind === 'text' && !draft.region
        && !bulleted.has(draft.lines[0]) && !tocEntries.has(draft.lines[0])
        && !/^(?:[•●◦▪▫‣⁃]|\d+[.)])\s/u.test(draft.lines[0].text)
        && !/[.!?:;。！？：；]["')\]}]*$/u.test(draft.lines.at(-1)!.text);
    const bibliographyTail = (text: string) =>
        /^(?:\(\d{4}\)|\d+(?:\s*,\s*\d+)*\s*\(\d{4}\)|\d+\s*\(\d+\)\s*:\s*\d+[–\-—]\d+(?:,\s*\d{4})?|\d+[–\-—]\d+|\d+|\[[\d,\s–\-—]+\])\.?$/u.test(text.trim());
    const hasInterveningDraft = (draft: DraftBlock, line: LayoutLine, lineMaxPeerEnd: number): boolean => {
        const lastBaseline = draft.lines.at(-1)!.baseline;
        const minPeerBaseline = lastBaseline + 0.5;
        const span = union(draft.bounds, line);
        const minPeerWidth = Math.min(draft.bounds.width, line.width) * 0.45;
        const fontLimit = Math.max(0.6, line.fontSize * 0.2);
        for (let idx = lowerBoundBaseline(refinedLines, minPeerBaseline); idx < lineMaxPeerEnd; idx += 1) {
            const peer = refinedLines[idx];
            const other = peer.baseline > minPeerBaseline ? lineDraftByIndex[idx] : undefined;
            if (!other || other === draft || other.region !== draft.region) continue;
            if (Math.abs(peer.fontSize - line.fontSize) <= fontLimit
                && peer.width >= minPeerWidth
                && Math.min(right(peer), right(span)) - Math.max(peer.x, span.x) > Math.min(peer.width, span.width) * 0.25) {
                return true;
            }
        }
        return false;
    };

    for (const [lineIndex, line] of refinedLines.entries()) {
        active = active.filter(draft => {
            const last = draft.lines.at(-1)!;
            return line.baseline - last.baseline <= Math.max(Math.max(font, last.fontSize) * 1.7 * loose, unfinished(draft) ? last.fontSize * 2.4 : 0);
        });
        let region: PdfPreservedRegion | undefined;
        let bestRegionOrder = Infinity;
        for (const item of regionGrid.query(line, 2)) {
            const order = regionOrder.get(item)!;
            if (order < bestRegionOrder && inRegion(item, line)) {
                region = item;
                bestRegionOrder = order;
            }
        }
        const panel = panelLines.get(line);
        if (panel && !region) {
            const draft = panelDrafts.get(panel);
            if (draft) {draft.lines.push(line); draft.bounds = union(draft.bounds, line); lineDraftByIndex[lineIndex] = draft;}
            else {
                const next: DraftBlock = {lines: [line], kind: 'text', bounds: line, panel};
                panelDrafts.set(panel, next);
                drafts.push(next);
                lineDraftByIndex[lineIndex] = next;
            }
            continue;
        }
        const kind = region ? region.kind === 'figure' ? 'figure-label' : region.kind : classify(line);
        const vectorFigure = Boolean(region?.kind === 'figure' && vectorFigures.has(region));
        const isBibTail = !region && kind === 'formula' && bibliographyTail(line.text);
        const numberedMatch = line.text.match(/^\((\d+)\)\s/u);
        const numberedValue = numberedMatch ? Number(numberedMatch[1]) : 0;
        let selected: DraftBlock | undefined;
        let lineMaxPeerEnd = -1;
        if (kind !== 'footer' && !bulleted.has(line) && !tocEntries.has(line)) {
            for (const draft of active) {
                const last = draft.lines.at(-1)!;
                if (tocEntries.has(last)) continue;
                const gap = line.baseline - last.baseline;
                if (gap <= 0) continue;
                if (numberedMatch) {
                    // 仅当上一段以冒号引出“(1)”，或段内已出现前一个行内编号“(n-1) ”时合并续行，保留独立列表与语言学例句分离。
                    const previousMarker = numberedValue > 1 ? `(${numberedValue - 1})` : '';
                    const inlineContinuation = !region && draft.kind === 'text' && kind === 'text'
                        && Math.abs(line.x - last.x) <= font * 0.8
                        && gap <= Math.max(font, last.fontSize) * 1.45 * loose
                        && ((numberedValue === 1 && /[:：]$/u.test(last.text.trim()))
                            || (previousMarker !== '' && draft.lines.some(peer => peer.text.includes(`${previousMarker} `))));
                    if (!inlineContinuation) continue;
                }
                if (vectorFigure) {
                    if (draft.region !== region) continue;
                    // 矢量图表内不合并同基线左右相邻标签、数值刻度与可读文字、跨图例色块或水平图元边界，按图内字号控制行距。
                    if (gap < last.fontSize * 0.5 || gap > last.fontSize * 1.45 || Math.abs(line.fontSize - last.fontSize) > 0.35) continue;
                    if (isFigureTickOrCode(last.text) !== isFigureTickOrCode(line.text)) continue;
                    const lineMidY = line.y + line.height / 2;
                    const lastMidY = last.y + last.height / 2;
                    const lineHasSwatch = hasAdjacentLegendSwatch(line, graphicsIndex.queryY(lineMidY - line.fontSize * 1.85, lineMidY + line.fontSize * 1.85));
                    const lastHasSwatch = hasAdjacentLegendSwatch(last, graphicsIndex.queryY(lastMidY - last.fontSize * 1.85, lastMidY + last.fontSize * 1.85));
                    // 真实多条图例每条左侧都有色块；若仅首行左侧紧邻头像/角标框而次行无色块且同处气泡外框内，则允许续行合并。
                    const insideSameCalloutBox = lastHasSwatch && !lineHasSwatch
                        && graphicsIndex.queryY(Math.min(last.y, line.y) - 4, Math.max(bottom(last), bottom(line)) + 4)
                            .some(shape => shape.kind === 'path'
                                && shape.width >= Math.max(last.width, line.width) && shape.width < region!.width * 0.45
                                && shape.height >= bottom(line) - last.y && shape.height <= line.fontSize * 9
                                && shape.x <= Math.min(last.x, line.x) + 1 && right(shape) >= Math.max(right(last), right(line)) - 1
                                && shape.y <= last.y + 1 && bottom(shape) >= bottom(line) - 1);
                    if (lineHasSwatch || (lastHasSwatch && !insideSameCalloutBox)) continue;
                    if (hasFigureBarrierBetween(last, line, graphicsIndex.queryY(last.baseline, line.y + 1))) continue;
                } else {
                    if (gap > Math.max(font, last.fontSize) * 1.7 * loose && !(unfinished(draft) && kind === 'text'
                        && Math.abs(line.x - last.x) <= 1 && line.width < last.width * .8 && last.width >= last.fontSize * 20
                        && /^\p{Ll}/u.test(line.text) && gap <= last.fontSize * 2.4)) continue;
                    const tightHeading = kind === 'heading' && Math.abs(line.fontSize - last.fontSize) <= 0.2
                        && Math.abs(line.x - last.x) <= 1 && gap <= last.fontSize * 1.05;
                    const wrappedHeading = draft.kind === 'heading' && (kind === 'text' || kind === 'heading') && (draft.lines.length < 3 || tightHeading) && gap <= last.fontSize * 1.45 * loose
                        && (tightHeading || (Math.abs(line.x - last.x) <= 1 && line.width < last.width * 0.9) || (kind === 'heading' && Math.abs(line.fontSize - last.fontSize) <= 0.2 && Math.abs(line.x + line.width / 2 - last.x - last.width / 2) <= 2))
                        && !/[.!?。！？]$/u.test(last.text) && !/^\d+(?:\.\d+)*\.?\s/u.test(line.text);
                    const attachedBibTail = isBibTail && draft.kind === 'text' && gap <= last.fontSize * 1.5;
                    const attachedInlineTail = !region && kind === 'formula' && draft.kind === 'text' && unfinished(draft)
                        && gap <= last.fontSize * 1.6 && Math.abs(line.fontSize - last.fontSize) <= 0.6
                        && line.x >= last.x - font * 0.5 && line.x <= last.x + font * 3 && line.width < input.width * 0.5;
                    if (draft.region !== region || (kind === 'heading' ? !wrappedHeading : draft.kind !== kind && !(draft.kind === 'caption' && kind === 'text') && !wrappedHeading && !attachedBibTail && !attachedInlineTail)) continue;
                    if (draft.lines.length >= 2 && line.x < last.x - font * 0.8) continue;
                    if (region?.kind === 'table' && (newTableRow(last, line, region) || !(/[-‐‑]$/u.test(last.text) || /^[\p{Ll}(]/u.test(line.text) || sameGridCell(last, line, region)))) continue;
                    if (Math.abs(line.fontSize - last.fontSize) > Math.max(0.6, last.fontSize * 0.18)) continue;
                }
                const overlap = Math.min(right(line), right(last)) - Math.max(line.x, last.x);
                const hangingIndent = !region && draft.kind === 'text' && draft.lines.length === 1
                    && line.x > last.x && line.x - last.x <= font * 3
                    && right(last) >= right(line) - 2 && gap <= font * 1.4 * loose;
                const sameColumn = Math.abs(line.x - last.x) <= font * 2.2
                    || hangingIndent
                    || (overlap >= Math.min(line.width, last.width) * 0.72 && Math.abs(line.x + line.width / 2 - last.x - last.width / 2) <= font * 2);
                if (!sameColumn) continue;
                if (!region && (crossesColumnPeer(lineIndex, draft.bounds) || crossesColumnPeer(lineIndexes.get(last)!, line))) continue;
                if (!region) {
                    if (lineMaxPeerEnd < 0) lineMaxPeerEnd = lowerBoundBaseline(refinedLines, line.baseline - 0.5);
                    if (hasInterveningDraft(draft, line, lineMaxPeerEnd)) continue;
                }
                const hangingContinuation = draft.lines.length === 1 && right(last) >= right(line) - 2 && line.x - last.x <= font * 3 && gap <= font * 1.32 * loose;
                if (/[.!?。！？]["')\]}]*$/u.test(last.text) && !hangingContinuation && (line.x - last.x > font * 0.8 || gap > font * 1.32 * loose)) continue;
                if ((cjkLine(last.text) || /[.!?。！？]$/u.test(last.text)) && !(hangingContinuation && line.x > last.x + 1) && right(last) < Math.max(right(line), columnRight(last)) - font * 2) continue;
                if (!selected || selected.lines.at(-1)!.baseline < last.baseline) selected = draft;
            }
        }
        if (selected) {selected.lines.push(line); selected.bounds = union(selected.bounds, line); lineDraftByIndex[lineIndex] = selected;}
        else {const draft = {lines: [line], kind, region, bounds: line}; drafts.push(draft); active.push(draft); lineDraftByIndex[lineIndex] = draft;}
    }

    interface IndexedDraft extends Rectangle {
        readonly draft: DraftBlock;
    }
    const draftGrid = new PdfSpatialGrid<IndexedDraft>(Math.max(32, font * 4));
    const removedDrafts = new Set<DraftBlock>();
    const indexDraft = (draft: DraftBlock) => {
        draftGrid.insert({
            x: draft.bounds.x,
            y: draft.bounds.y,
            width: draft.bounds.width,
            height: draft.bounds.height,
            draft,
        });
    };
    for (const draft of drafts) indexDraft(draft);

    for (let index = drafts.length - 1; index >= 0; index -= 1) {
        const draft = drafts[index];
        if (draft.region?.kind !== 'table' || draft.lines.length < 2) continue;
        const hasOverlap = draftGrid.query(draft.bounds, -1).some(item => !removedDrafts.has(item.draft) && item.draft !== draft);
        if (!hasOverlap) continue;
        removedDrafts.add(draft);
        const splitDrafts = draft.lines.map(line => ({...draft, lines: [line], bounds: line as Rectangle}));
        for (const split of splitDrafts) indexDraft(split);
        drafts.splice(index, 1, ...splitDrafts);
    }

    const multiLineGrid = new PdfSpatialGrid<IndexedDraft>(Math.max(32, font * 4));
    for (const draft of drafts) {
        if (draft.lines.length > 1 && (draft.kind === 'text' || draft.kind === 'caption')) {
            multiLineGrid.insert({
                x: draft.bounds.x,
                y: draft.bounds.y,
                width: draft.bounds.width,
                height: draft.bounds.height,
                draft,
            });
        }
    }
    for (const draft of drafts) {
        const line = draft.lines[0];
        if (draft.kind !== 'text' || draft.lines.length > 1 || textUnits(line.text) >= 4) continue;
        const centerX = line.x + line.width / 2;
        const centerY = line.y + line.height / 2;
        const loweredOperator = line.runs.find(run => /^[\p{L}\p{N}]$/u.test(run.text) && run.fontSize >= line.fontSize * 0.85
            && run.baseline - run.y <= line.fontSize * 0.25 && bottom(run) - run.baseline >= line.fontSize * 0.65);
        const candidates = multiLineGrid.query({x: centerX, y: centerY, width: 0, height: 0}, 0);
        if (candidates.some(({draft: other}) => other !== draft
            && (line.fontSize <= other.lines[0].fontSize * 0.85 || loweredOperator && other.lines.some(peer => peer.runs.some(run => /[=∑∫∏]/u.test(run.text)
                && loweredOperator.x >= right(run) && loweredOperator.x - right(run) <= run.fontSize * 1.5
                && Math.abs(run.y - loweredOperator.y) <= run.fontSize * 0.35)))
            && centerX >= other.bounds.x && centerX <= right(other.bounds) && centerY >= other.bounds.y && centerY <= bottom(other.bounds))) draft.kind = 'formula';
    }

    const isPreservedTableCell = (draft: DraftBlock, text: string): boolean => {
        const trimmed = text.trim();
        if (!readable(trimmed)) return true;
        // 纯大写缩写指标/语言对（如 BLEU、EN-DE、EN-FR、PPL、WSJ 23 F1）保持原样，避免被误译成“蓝色”等词。
        if (/^(?:[A-Z]{2,6}(?:[-/][A-Z]{2,6})?|(?:[A-Z]{2,5}\s+){1,2}\d+\s+[A-Z]\d?)$/u.test(trimmed)) return true;
        // 表头纯数学变量符号列（如 N dmodel dff h dk dv Pdrop ϵls）保持原样。
        const tokens = trimmed.split(/\s+/u).filter(Boolean);
        if (tokens.length >= 2 && tokens.every(token => /^(?:[A-Za-z\p{Script=Greek}](?:[a-z]{1,6})?|[A-Za-z]\d+)$/u.test(token))
            && tokens.some(token => /^[A-Za-z\p{Script=Greek}]$/u.test(token))) {
            return true;
        }
        // 单枚带上下标小字号修饰的数学变量表头（如 d_model、d_ff、P_drop、ϵ_ls）保持原样。
        if (tokens.length === 1 && draft.lines.length === 1 && draft.lines[0].runs.length >= 2) {
            const [head, ...rest] = draft.lines[0].runs;
            if (/^[A-Za-z\p{Script=Greek}]$/u.test(head.text.trim())
                && rest.every(run => run.fontSize <= head.fontSize * 0.82 && Math.abs(run.baseline - head.baseline) >= head.fontSize * 0.1)) {
                return true;
            }
        }
        return false;
    };

    const blockTables = new Map<PdfLayoutBlock, PdfPreservedRegion>();
    const blocks: PdfLayoutBlock[] = drafts.map(draft => {
        const first = draft.lines[0];
        const source = joinPdfSourceLines(draft.lines, draft.kind);
        const leading = draft.lines.slice(1).map((line, index) => line.baseline - draft.lines[index].baseline);
        const center = draft.bounds.x + draft.bounds.width / 2;
        const cell = cellBounds(draft);
        const centeredTableCell = Boolean(draft.region?.kind === 'table' && cell
            && cell.width - draft.bounds.width >= 6
            && Math.abs(center - (cell.x + cell.width / 2)) <= Math.max(3, cell.width * 0.06));
        const attachedTitle = draft.region?.kind === 'figure' && draft.lines.every(line => attachedFigureLabels.has(line));
        const centeredAttachedTitle = Boolean(attachedTitle && draft.region
            && Math.abs(center - (draft.region.x + draft.region.width / 2)) <= font * 2);
        const outsideRasterImage = Boolean(draft.region?.kind === 'figure' && draft.region.imageRect
            && !overlaps(draft.bounds, draft.region.imageRect, 0));
        const centered = Boolean(draft.panel?.centered
            || centeredTableCell
            || centeredAttachedTitle
            || (draft.kind === 'heading' || draft.kind === 'metadata' || draft.kind === 'footer') && Math.abs(center - input.width / 2) <= input.width * 0.045);
        const panel = draft.panel?.box;
        const marker = listMarkers.get(first);
        const blockFontSize = median(draft.lines.map(line => line.fontSize));
        const translatableFigureText = Boolean(draft.region?.kind === 'figure'
            && (vectorFigures.has(draft.region) || attachedTitle || outsideRasterImage)
            && isTranslatableFigureText(source, blockFontSize));
        const finalKind = translatableFigureText ? 'figure-text' : draft.kind;
        const blockDir = first.dir;
        const textAlign: PdfLayoutBlock['textAlign'] = centered ? 'center' : blockDir === 'rtl' ? 'right' : 'left';
        const block: PdfLayoutBlock = {
            ...draft.bounds,
            source,
            ...(marker ? {listMarker: marker.text, listMarkerRun: {...marker.run, text: marker.text}} : {}),
            ...(cell ? {cellBounds: cell} : {}),
            fontSize: blockFontSize,
            lineHeight: leading.length ? median(leading) : first.fontSize,
            lineCount: draft.lines.length,
            fontFamily: first.fontFamily,
            fontWeight: draft.kind === 'heading' ? 700 : isPredominantlyBoldDraft(draft) ? 600 : 400,
            textAlign,
            ...(blockDir ? {dir: blockDir} : {}),
            ...(first.rotationDeg ? {rotationDeg: first.rotationDeg} : {}),
            kind: finalKind,
            preserveSource: translatableFigureText
                ? false
                : (draft.region ? draft.region.kind !== 'table' || isPreservedTableCell(draft, source) : false) || draft.kind === 'metadata' || draft.kind === 'footer' || draft.kind === 'formula',
            lines: draft.lines,
        };
        if (panel) block.panelBounds = union(panel, {x: block.x - 1.5, y: block.y - 1.5, width: block.width + 3, height: block.height + 4});
        if (draft.region?.kind === 'table') blockTables.set(block, draft.region);
        return block;
    });

    const structuredFigureIndexes = findStructuredFigureLabelIndexes(
        blocks.map((block, index) => {
            const draft = drafts[index];
            const eligible = Boolean(draft.region?.kind === 'figure'
                && (vectorFigures.has(draft.region)
                    || draft.lines.every(line => attachedFigureLabels.has(line))
                    || Boolean(draft.region.imageRect && !overlaps(draft.bounds, draft.region.imageRect, 0))));
            return {
                x: block.x,
                y: block.y,
                width: block.width,
                height: block.height,
                source: block.source,
                fontSize: block.fontSize,
                region: eligible ? draft.region : undefined,
                translatable: block.kind === 'figure-text',
            };
        }),
        input.graphics,
    );
    for (const index of structuredFigureIndexes) {
        blocks[index].kind = 'figure-text';
        blocks[index].preserveSource = false;
    }

    const inferredColumnTables = new Set(regions.filter(region => region.kind === 'table'
        && inferredTableDividers.some(divider => divider.x > region.x + 2 && divider.x < right(region) - 2
            && divider.y <= bottom(region) && bottom(divider) >= region.y)));
    return orderReadingBlocksAndRegions(blocks, blockTables, borderlessTables, borderlessCaptions, inferredColumnTables, regions, input.width, font);
}
