/**
 * @file src/features/document-translation/core/pdfLayoutPipeline.ts
 * 文件职责：提供可组合、可插拔的 PDF 页面版面分析管线与空间网格索引，支持按书写方向和文档类型替换成行、区域检测、块分类与阅读排序策略。
 * 主要内容：导出均匀网格空间索引 PdfSpatialGrid，定义 PdfLineGrouperStrategy、PdfRegionDetector、PdfBlockClassifier、PdfReadingOrderStrategy 与 PdfLayoutStage 静态契约，内置横向 LTR、横向 RTL、竖排 CJK TTB 成行与阅读排序策略以及管线装配器 createPdfLayoutPipeline。
 * 模块边界：无浏览器或 PDF.js 依赖的纯几何编排模块，不访问 DOM、Canvas 或网络；具体学术版面分析默认管线与 pdfLayoutAnalysis 协作。
 */
import type {PdfDocumentBlock, PdfPreservedRegion} from './document';
import {
    bottom,
    joinRuns,
    median,
    overlaps,
    right,
    union,
    type LayoutLine,
    type PdfGraphicsShape,
    type PdfLayoutAtom,
    type PdfLayoutBlock,
    type Rectangle,
} from './pdfLayoutGeometry';
import {pdfLayoutLines} from './pdfLineGrouping';

/** 均匀网格空间索引，用于替代全量 O(N²) 邻域扫描。 */
export class PdfSpatialGrid<T extends Rectangle> {
    private readonly cellSize: number;
    private readonly cells = new Map<string, T[]>();

    constructor(cellSize = 64) {
        this.cellSize = Math.max(4, Number.isFinite(cellSize) ? cellSize : 64);
    }

    insert(item: T): void {
        if (![item.x, item.y, item.width, item.height].every(Number.isFinite)) return;
        const minCol = Math.floor(item.x / this.cellSize);
        const maxCol = Math.floor((item.x + Math.max(0, item.width)) / this.cellSize);
        const minRow = Math.floor(item.y / this.cellSize);
        const maxRow = Math.floor((item.y + Math.max(0, item.height)) / this.cellSize);
        // 避免超宽或异常坐标生成过多桶；跨度超过 64 格时只写入外框四个角及中心仍需兜底，常规页面绝不会触及。
        if (maxCol - minCol > 64 || maxRow - minRow > 64) {
            const bucket = this.cells.get('__overflow__');
            if (bucket) bucket.push(item);
            else this.cells.set('__overflow__', [item]);
            return;
        }
        for (let col = minCol; col <= maxCol; col += 1) {
            for (let row = minRow; row <= maxRow; row += 1) {
                const key = `${col}:${row}`;
                const bucket = this.cells.get(key);
                if (bucket) bucket.push(item);
                else this.cells.set(key, [item]);
            }
        }
    }

    query(rect: Rectangle, padding = 0): T[] {
        if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return [];
        const minCol = Math.floor((rect.x - padding) / this.cellSize);
        const maxCol = Math.floor((rect.x + Math.max(0, rect.width) + padding) / this.cellSize);
        const minRow = Math.floor((rect.y - padding) / this.cellSize);
        const maxRow = Math.floor((rect.y + Math.max(0, rect.height) + padding) / this.cellSize);
        const seen = new Set<T>();
        const result: T[] = [];
        const collect = (bucket: readonly T[] | undefined) => {
            if (!bucket) return;
            for (const item of bucket) {
                if (seen.has(item)) continue;
                if (overlaps(rect, item, padding)) {
                    seen.add(item);
                    result.push(item);
                }
            }
        };
        collect(this.cells.get('__overflow__'));
        if (maxCol - minCol <= 64 && maxRow - minRow <= 64) {
            for (let col = minCol; col <= maxCol; col += 1) {
                for (let row = minRow; row <= maxRow; row += 1) {
                    collect(this.cells.get(`${col}:${row}`));
                }
            }
        } else {
            for (const [key, bucket] of this.cells) {
                if (key !== '__overflow__') collect(bucket);
            }
        }
        return result;
    }
}

export interface PdfLineGroupingContext {
    atoms: readonly PdfLayoutAtom[];
    verticalDividers: readonly Rectangle[];
    horizontalCellDividers: readonly Rectangle[];
}

export interface PdfLineGrouperStrategy {
    readonly id: string;
    supports(context: PdfLineGroupingContext): boolean;
    group(context: PdfLineGroupingContext): LayoutLine[];
}

export interface PdfRegionDetectionContext {
    atoms: readonly PdfLayoutAtom[];
    lines: readonly LayoutLine[];
    graphics: readonly PdfGraphicsShape[];
    width: number;
    height: number;
    bodyFont: number;
}

export interface PdfRegionDetector {
    readonly id: string;
    detect(context: PdfRegionDetectionContext): PdfPreservedRegion[];
}

export interface PdfBlockClassificationContext {
    lines: readonly LayoutLine[];
    width: number;
    height: number;
    bodyFont: number;
}

export interface PdfBlockClassifier {
    readonly id: string;
    classify(line: LayoutLine, context: PdfBlockClassificationContext): PdfDocumentBlock['kind'] | undefined;
}

export interface PdfReadingOrderContext {
    blocks: PdfLayoutBlock[];
    pageWidth: number;
    bodyFont: number;
}

export interface PdfReadingOrderStrategy {
    readonly id: string;
    supports(context: PdfReadingOrderContext): boolean;
    order(context: PdfReadingOrderContext): PdfLayoutBlock[];
}

export interface PdfLayoutPipelineInput {
    atoms: readonly PdfLayoutAtom[];
    graphics: readonly PdfGraphicsShape[];
    width: number;
    height: number;
}

export interface PdfLayoutPipelineResult {
    blocks: PdfLayoutBlock[];
    preservedRegions: PdfPreservedRegion[];
}

export interface PdfLayoutPipelineState {
    readonly input: PdfLayoutPipelineInput;
    lines: LayoutLine[];
    blocks: PdfLayoutBlock[];
    preservedRegions: PdfPreservedRegion[];
}

export interface PdfLayoutStage {
    readonly id: string;
    run(state: PdfLayoutPipelineState): void;
}

/** 竖排东亚文字成行策略（dir === 'ttb'）：按列中心聚列，列内自上而下，列间自右向左。 */
export const verticalTtbLineGrouper: PdfLineGrouperStrategy = {
    id: 'vertical-ttb',
    supports(context) {
        if (!context.atoms.length) return false;
        const verticalCount = context.atoms.filter(atom => atom.dir === 'ttb').length;
        return verticalCount > 0 && verticalCount >= context.atoms.length * 0.5;
    },
    group(context) {
        const ttbAtoms = context.atoms.filter(atom => atom.dir === 'ttb');
        const otherAtoms = context.atoms.filter(atom => atom.dir !== 'ttb');
        const columns: Array<{centerX: number; font: number; runs: PdfLayoutAtom[]}> = [];
        for (const atom of [...ttbAtoms].sort((a, b) => (b.x + b.width / 2) - (a.x + a.width / 2) || a.y - b.y)) {
            const centerX = atom.x + atom.width / 2;
            const target = columns.find(column => Math.abs(column.centerX - centerX) <= Math.max(column.font, atom.fontSize) * 0.65);
            if (target) {
                target.runs.push(atom);
                target.centerX = target.runs.reduce((sum, run) => sum + run.x + run.width / 2, 0) / target.runs.length;
                target.font = Math.max(target.font, atom.fontSize);
            } else {
                columns.push({centerX, font: atom.fontSize, runs: [atom]});
            }
        }
        const verticalLines: LayoutLine[] = columns
            .sort((a, b) => b.centerX - a.centerX)
            .map(column => {
                const runs = [...column.runs].sort((a, b) => a.y - b.y);
                const bounds = runs.reduce<Rectangle>((box, run) => union(box, run), runs[0]);
                const fontSize = median(runs.map(run => run.fontSize));
                const text = runs.map(run => run.text.trim()).filter(Boolean).join('');
                return {
                    ...bounds,
                    text,
                    baseline: runs[0].baseline,
                    fontSize,
                    fontFamily: runs[0].fontFamily,
                    dir: 'ttb',
                    runs: runs.map(run => ({...run})),
                };
            });
        const horizontalLines = otherAtoms.length
            ? pdfLayoutLines(otherAtoms, context.verticalDividers, context.horizontalCellDividers)
            : [];
        return [...verticalLines, ...horizontalLines];
    },
};

/** 从右向左文字成行策略（dir === 'rtl'）：复用基线成行并在行内保持 RTL 语义顺序与方向标注。 */
export const horizontalRtlLineGrouper: PdfLineGrouperStrategy = {
    id: 'horizontal-rtl',
    supports(context) {
        if (!context.atoms.length) return false;
        const rtlCount = context.atoms.filter(atom => atom.dir === 'rtl').length;
        return rtlCount > 0 && rtlCount >= context.atoms.length * 0.5;
    },
    group(context) {
        const baseLines = pdfLayoutLines(context.atoms, context.verticalDividers, context.horizontalCellDividers);
        return baseLines.map(line => {
            const rtlRuns = line.runs.filter(run => run.dir === 'rtl').length;
            if (rtlRuns * 2 < line.runs.length) return line;
            const visualRtl = [...line.runs].sort((a, b) => b.x - a.x);
            return {
                ...line,
                dir: 'rtl',
                text: joinRuns(visualRtl, 'rtl'),
                runs: visualRtl,
            };
        });
    },
};

/** 标准横向 LTR 成行策略，委托既有 pdfLayoutLines 几何基线分组。 */
export const horizontalLtrLineGrouper: PdfLineGrouperStrategy = {
    id: 'horizontal-ltr',
    supports() {
        return true;
    },
    group(context) {
        return pdfLayoutLines(context.atoms, context.verticalDividers, context.horizontalCellDividers);
    },
};

export const DEFAULT_LINE_GROUPER_STRATEGIES: readonly PdfLineGrouperStrategy[] = Object.freeze([
    verticalTtbLineGrouper,
    horizontalRtlLineGrouper,
    horizontalLtrLineGrouper,
]);

/** 选择首个匹配的成行策略执行字形分组。 */
export function groupPdfLayoutLinesWithStrategies(
    context: PdfLineGroupingContext,
    strategies: readonly PdfLineGrouperStrategy[] = DEFAULT_LINE_GROUPER_STRATEGIES,
): LayoutLine[] {
    for (const strategy of strategies) {
        if (strategy.supports(context)) return strategy.group(context);
    }
    return pdfLayoutLines(context.atoms, context.verticalDividers, context.horizontalCellDividers);
}

/** 竖排阅读排序策略：按列自右向左、列内自上而下排布。 */
export const verticalRtlReadingOrder: PdfReadingOrderStrategy = {
    id: 'vertical-rtl',
    supports(context) {
        const ttbBlocks = context.blocks.filter(block => block.dir === 'ttb').length;
        return ttbBlocks > 0 && ttbBlocks >= context.blocks.length * 0.5;
    },
    order(context) {
        const sorted = [...context.blocks].sort((a, b) => {
            const aRight = right(a);
            const bRight = right(b);
            if (Math.abs(aRight - bRight) > context.bodyFont * 0.75) return bRight - aRight;
            return a.y - b.y;
        });
        sorted.forEach((block, index) => {
            block.column = index;
            block.readingOrder = index;
        });
        return sorted;
    },
};

/** RTL 多栏阅读排序策略：同一水平带内按栏从右向左、栏内自上而下排布。 */
export const multiColumnRtlReadingOrder: PdfReadingOrderStrategy = {
    id: 'multi-column-rtl',
    supports(context) {
        const rtlBlocks = context.blocks.filter(block => block.dir === 'rtl').length;
        return rtlBlocks > 0 && rtlBlocks >= context.blocks.length * 0.5;
    },
    order(context) {
        const ordered: PdfLayoutBlock[] = [];
        let band: PdfLayoutBlock[] = [];
        const flush = () => {
            if (!band.length) return;
            const columns: Array<{start: number; end: number}> = [];
            for (const block of [...band].sort((a, b) => a.width - b.width || b.x - a.x || a.y - b.y)) {
                const touched = columns.flatMap((range, index) =>
                    Math.min(right(block), range.end) - Math.max(block.x, range.start) > Math.min(block.width, range.end - range.start) * 0.5 ? [index] : []);
                if (!touched.length) {
                    block.column = columns.length;
                    columns.push({start: block.x, end: right(block)});
                } else {
                    const target = touched.reduce((rightmost, index) => columns[index].end > columns[rightmost].end ? index : rightmost);
                    block.column = target;
                    if (touched.length === 1) {
                        columns[target] = {start: Math.min(columns[target].start, block.x), end: Math.max(columns[target].end, right(block))};
                    }
                }
            }
            const rank = columns.map((_, index) => index).sort((a, b) => columns[b].end - columns[a].end);
            band.forEach(block => {block.column = rank.indexOf(block.column!);});
            ordered.push(...band.sort((a, b) => a.column! - b.column! || a.y - b.y));
            band = [];
        };
        for (const block of [...context.blocks].sort((a, b) => a.y - b.y || b.x - a.x)) {
            if (block.width > context.pageWidth * 0.58 || block.kind === 'footer') {
                flush();
                block.column = 0;
                ordered.push(block);
            } else {
                band.push(block);
            }
        }
        flush();
        ordered.forEach((block, index) => {block.readingOrder = index;});
        return ordered;
    },
};

export interface PdfLayoutPipelineOptions {
    stages: readonly PdfLayoutStage[];
}

/** 构造静态阶段注册表驱动的 PDF 版面分析管线，各阶段按注册顺序消费并更新同一页面状态。 */
export function createPdfLayoutPipeline(options: PdfLayoutPipelineOptions) {
    const stages = [...options.stages];
    return (input: PdfLayoutPipelineInput): PdfLayoutPipelineResult => {
        const state: PdfLayoutPipelineState = {
            input,
            lines: [],
            blocks: [],
            preservedRegions: [],
        };
        for (const stage of stages) {
            stage.run(state);
        }
        return {
            blocks: state.blocks,
            preservedRegions: state.preservedRegions,
        };
    };
}

/** 判断两个矩形在水平方向上的有效重叠长度（供扩展策略复用）。 */
export function horizontalOverlap(a: Rectangle, b: Rectangle): number {
    return Math.max(0, Math.min(right(a), right(b)) - Math.max(a.x, b.x));
}

/** 判断两个矩形在垂直方向上的有效重叠长度（供扩展策略复用）。 */
export function verticalOverlap(a: Rectangle, b: Rectangle): number {
    return Math.max(0, Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y));
}
