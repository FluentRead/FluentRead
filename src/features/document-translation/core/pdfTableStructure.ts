/**
 * @file src/features/document-translation/core/pdfTableStructure.ts
 * 文件职责：识别学术与工程 PDF 中的有线表、并排子表及三线表（booktabs）无竖线列结构，为行切分与单元格边界提供精确的逻辑分隔线。
 * 主要内容：扩展水平表线分组以识别并排窄子表（如双子表对照布局），在并排子表之间生成垂直隔离线，并通过多列行横向投影剖面为仅有横线的三线表推导列间距分隔线，同时避开跨列单行以避免误切单元格。
 * 模块边界：无浏览器或 PDF.js 依赖的纯几何结构分析模块，仅依赖 pdfLayoutGeometry 基础类型与函数，不执行段落合并或译文渲染。
 */

import {
    bottom,
    median,
    overlaps,
    right,
    union,
    type PdfGraphicsShape,
    type PdfLayoutAtom,
    type Rectangle,
} from './pdfLayoutGeometry';
import {PdfSpatialGrid} from './pdfLayoutPipeline';

/**
 * 识别由水平表线构成的表格区域，支持常规宽表以及学术论文常见的并排窄子表（如双子表并置布局）。
 */
export function detectRuleTableRegions(
    shapes: readonly PdfGraphicsShape[],
    width: number,
    figures: readonly Rectangle[],
): Rectangle[] {
    let figureGrid: PdfSpatialGrid<Rectangle> | undefined;
    if (figures.length >= 4) {
        figureGrid = new PdfSpatialGrid<Rectangle>(64);
        for (const figure of figures) figureGrid.insert(figure);
    }
    const overlapsAnyFigure = (shape: Rectangle): boolean => {
        if (figures.length === 0) return false;
        if (figureGrid) return figureGrid.query(shape, 0).length > 0;
        return figures.some(figure => overlaps(shape, figure));
    };

    // Word/LaTeX 可能将同一横边按单元格分段绘制；按 Y 桶索引连接同基线相接片段，避免大矢量页退化为 O(S²)。
    const rowBuckets = new Map<number, Set<Rectangle>>();
    const addRow = (entry: Rectangle) => {
        const key = Math.floor(entry.y / 2);
        let bucket = rowBuckets.get(key);
        if (!bucket) {
            bucket = new Set();
            rowBuckets.set(key, bucket);
        }
        bucket.add(entry);
    };
    const removeRow = (entry: Rectangle) => {
        rowBuckets.get(Math.floor(entry.y / 2))?.delete(entry);
    };
    for (const shape of shapes) {
        if (shape.kind !== 'path' || shape.width < 6 || shape.height > 2 || overlapsAnyFigure(shape)) continue;
        let row: Rectangle = shape;
        let merged = true;
        while (merged) {
            merged = false;
            const center = Math.floor(row.y / 2);
            for (let bucketKey = center - 1; bucketKey <= center + 1; bucketKey += 1) {
                const bucket = rowBuckets.get(bucketKey);
                if (!bucket) continue;
                for (const previous of bucket) {
                    if (Math.abs(previous.y - row.y) <= 1.5 && previous.x <= right(row) + 1.5 && right(previous) + 1.5 >= row.x) {
                        removeRow(previous);
                        row = union(row, previous);
                        merged = true;
                    }
                }
            }
        }
        addRow(row);
    }

    const minNarrowWidth = Math.max(48, width * 0.1);
    const wideThreshold = width * 0.2;
    const candidateRows: Rectangle[] = [];
    for (const bucket of rowBuckets.values()) {
        for (const row of bucket) {
            if (row.width >= minNarrowWidth) candidateRows.push(row);
        }
    }
    candidateRows.sort((a, b) => a.y - b.y || a.x - b.x);
    const groups: Rectangle[][] = [];
    const activeGroups: Rectangle[][] = [];
    let verticalEdgeGrid: PdfSpatialGrid<PdfGraphicsShape> | undefined;
    const getVerticalEdgeGrid = (): PdfSpatialGrid<PdfGraphicsShape> => {
        if (!verticalEdgeGrid) {
            verticalEdgeGrid = new PdfSpatialGrid<PdfGraphicsShape>(64);
            for (const shape of shapes) {
                if (shape.kind === 'path' && shape.width <= 2 && shape.height >= 4) {
                    verticalEdgeGrid.insert(shape);
                }
            }
        }
        return verticalEdgeGrid;
    };

    for (const row of candidateRows) {
        let matchedGroup: Rectangle[] | undefined;
        let write = 0;
        for (let i = 0; i < activeGroups.length; i += 1) {
            const entry = activeGroups[i];
            const last = entry[entry.length - 1];
            if (row.y - last.y > 150) continue;
            activeGroups[write++] = entry;
            if (matchedGroup) continue;
            const maxGap = Math.max(row.width, last.width) < wideThreshold ? 48 : 150;
            if (row.y - last.y > maxGap
                || Math.min(right(row), right(last)) - Math.max(row.x, last.x) < Math.min(row.width, last.width) * 0.7) {
                continue;
            }
            if (Math.min(row.width, last.width) >= Math.max(row.width, last.width) * 0.7) {
                matchedGroup = entry;
                continue;
            }
            // 不等宽的章节分隔线不能仅靠重叠并成表格；真正跨列的表头须有两条竖边连接上下横线。
            const overlapLeft = Math.max(row.x, last.x);
            const overlapRight = Math.min(right(row), right(last));
            const queryTop = Math.min(bottom(last), row.y);
            const queryBottom = Math.max(bottom(last), row.y);
            const nearbyVerticals = getVerticalEdgeGrid().query({
                x: overlapLeft - 2,
                y: queryTop,
                width: overlapRight - overlapLeft + 4,
                height: queryBottom - queryTop,
            }, 2);
            let leftEdge = Infinity;
            let farRight = -Infinity;
            for (const edge of nearbyVerticals) {
                if (edge.y > bottom(last) + 2 || bottom(edge) < row.y - 2
                    || edge.x < overlapLeft - 2 || right(edge) > overlapRight + 2) continue;
                leftEdge = Math.min(leftEdge, edge.x);
                farRight = Math.max(farRight, edge.x);
                if (farRight - leftEdge >= 6) {
                    matchedGroup = entry;
                    break;
                }
            }
        }
        activeGroups.length = write;
        if (matchedGroup) {
            matchedGroup.push(row);
        } else {
            const created = [row];
            groups.push(created);
            activeGroups.push(created);
        }
    }

    const wideGroups = groups.filter(group => group.length >= 2 && group.some(row => row.width >= wideThreshold));
    const accepted = groups.filter(group => {
        if (group.length < 2) return false;
        if (group.some(row => row.width >= wideThreshold)) return true;
        // 窄子表：至少三条等宽水平表线（典型三线表或多行窄表），或与同带另一表格在顶底表线精确对齐（并排双子表）。
        const alignedWidth = group.every(row => Math.abs(row.x - group[0].x) <= 2 && Math.abs(row.width - group[0].width) <= 2);
        if (!alignedWidth) return false;
        if (group.length >= 3) return true;
        const topY = group[0].y;
        const bottomY = group.at(-1)!.y;
        return wideGroups.some(peer => Math.abs(peer[0].y - topY) <= 3 && Math.abs(peer.at(-1)!.y - bottomY) <= 3
            && (right(group[0]) + 1.5 <= peer[0].x || right(peer[0]) + 1.5 <= group[0].x));
    });

    if (accepted.length === 0) return [];
    const vertGrid = getVerticalEdgeGrid();
    return accepted.map(group => {
        const box = group.reduce(union);
        // 有些网格省略最后一行的底横线；两条分列竖边在同一高度结束，仍能确定完整末行。
        const boxBottom = bottom(box);
        const queryRect: Rectangle = {
            x: box.x - 2,
            y: group.at(-2)!.y,
            width: box.width + 4,
            height: boxBottom + 150 - group.at(-2)!.y,
        };
        const endings = vertGrid.query(queryRect, 2).filter(shape =>
            shape.x >= box.x - 2 && right(shape) <= right(box) + 2 && shape.y <= group.at(-2)!.y + 2
            && bottom(shape) > boxBottom + 2 && bottom(shape) <= boxBottom + 150);
        let end = boxBottom;
        for (const edge of endings) {
            if (endings.some(other => Math.abs(other.x - edge.x) >= 6 && Math.abs(bottom(other) - bottom(edge)) <= 1.5)) {
                end = Math.max(end, bottom(edge));
            }
        }
        return {...box, y: Math.max(0, box.y - 1), height: end - box.y + 2};
    });
}

/**
 * 在水平并排的两个表格区域之间合成虚拟垂直隔离线，防止相邻子表的文字在成行阶段跨表粘连。
 */
export function sideBySideTableDividers(tables: readonly Rectangle[]): Rectangle[] {
    const dividers: Rectangle[] = [];
    const sorted = [...tables].sort((a, b) => a.x - b.x || a.y - b.y);
    for (let i = 0; i < sorted.length; i += 1) {
        const leftTable = sorted[i];
        for (let j = i + 1; j < sorted.length; j += 1) {
            const rightTable = sorted[j];
            const gap = rightTable.x - right(leftTable);
            if (gap < 1.5 || gap > 36) continue;
            const overlapTop = Math.max(leftTable.y, rightTable.y);
            const overlapBottom = Math.min(bottom(leftTable), bottom(rightTable));
            if (overlapBottom - overlapTop <= 4) continue;
            const top = Math.min(leftTable.y, rightTable.y);
            const end = Math.max(bottom(leftTable), bottom(rightTable));
            dividers.push({
                x: (right(leftTable) + rightTable.x) / 2,
                y: top,
                width: 0,
                height: end - top,
            });
        }
    }
    return dividers;
}

interface TableRowSpan {
    start: number;
    end: number;
}

interface TableRowGroup {
    top: number;
    bottom: number;
    baseline: number;
    font: number;
    spans: TableRowSpan[];
}

/**
 * 为缺乏显式竖线的三线表（booktabs）及含分组竖线的宽子带推导列间距分隔线：
 * 基于表内密集多列行的横向投影留白识别稳定列缝，并在遇到跨列单行或跨列多级表头时分段避让，避免把跨列单元格腰斩。
 */
export function inferBooktabsColumnDividers(
    tables: readonly Rectangle[],
    atoms: readonly PdfLayoutAtom[],
    graphics: readonly PdfGraphicsShape[],
): Rectangle[] {
    const dividers: Rectangle[] = [];
    for (const region of tables) {
        // 聚合共线的按行分段绘制竖线（如 LaTeX 表格的逐行竖边），识别贯穿多行的分组主竖线并切分为独立水平子带。
        const internalVerticals = graphics
            .filter(shape => shape.kind === 'path'
                && shape.width <= 2 && shape.height >= 4
                && shape.x > region.x + 4 && right(shape) < right(region) - 4
                && shape.y <= bottom(region) && bottom(shape) >= region.y)
            .sort((a, b) => a.x - b.x || a.y - b.y);
        const verticalColumns: Array<{x: number; span: number}> = [];
        for (const edge of internalVerticals) {
            const existing = verticalColumns.find(col => Math.abs(col.x - edge.x) <= 1.5);
            if (existing) existing.span += edge.height;
            else verticalColumns.push({x: edge.x, span: edge.height});
        }
        const fullVerticalXs = verticalColumns
            .filter(col => col.span >= region.height * 0.4)
            .map(col => col.x)
            .sort((a, b) => a - b);
        // 仅含零散短竖边（非分组主竖线）的网格表沿用真实竖线，不再重复推导虚拟列缝。
        if (internalVerticals.length && !fullVerticalXs.length) continue;

        const bandEdges = [region.x, ...fullVerticalXs, right(region)];
        for (let bandIndex = 0; bandIndex < bandEdges.length - 1; bandIndex += 1) {
            const bandLeft = bandEdges[bandIndex];
            const bandRight = bandEdges[bandIndex + 1];
            if (bandRight - bandLeft < 40) continue;

            const inside = atoms.filter(atom => {
                const cx = atom.x + atom.width / 2;
                return cx >= bandLeft - 1 && cx <= bandRight + 1
                    && atom.baseline >= region.y && atom.baseline <= bottom(region) + 2;
            });
            if (inside.length < 4 || inside.length > 512) continue;

            const tableFont = median(inside.map(atom => atom.layoutFontSize ?? atom.fontSize));
            const orderedAtoms = [...inside].sort((a, b) => a.baseline - b.baseline || a.x - b.x);
            const rawRows: PdfLayoutAtom[][] = [];
            for (const atom of orderedAtoms) {
                const current = rawRows.at(-1);
                if (current && Math.abs(atom.baseline - current[0].baseline) <= Math.max(2, tableFont * 0.5)) {
                    current.push(atom);
                } else {
                    rawRows.push([atom]);
                }
            }
            if (rawRows.length < 2) continue;

            const rows: TableRowGroup[] = rawRows.map(rowAtoms => {
                rowAtoms.sort((a, b) => a.x - b.x);
                const rowFont = median(rowAtoms.map(atom => atom.layoutFontSize ?? atom.fontSize));
                const mergeGap = Math.max(2.5, rowFont * 0.55);
                const spans: TableRowSpan[] = [];
                for (const atom of rowAtoms) {
                    const prev = spans.at(-1);
                    if (prev && atom.x - prev.end <= mergeGap) {
                        prev.end = Math.max(prev.end, right(atom));
                    } else {
                        spans.push({start: atom.x, end: right(atom)});
                    }
                }
                return {
                    top: Math.min(...rowAtoms.map(atom => atom.y)),
                    bottom: Math.max(...rowAtoms.map(bottom)),
                    baseline: median(rowAtoms.map(atom => atom.baseline)),
                    font: rowFont,
                    spans,
                };
            });

            const multiColumnRows = rows.filter(row => row.spans.length >= 2);
            if (multiColumnRows.length < 2) continue;

            // 多级表头或居中合并单元格跨度较少但会遮盖下方多列留白；优先从最满列数行提取列缝，再由 blockedRows 自动分段避让跨列行。
            const maxSpanCount = multiColumnRows.reduce((max, row) => Math.max(max, row.spans.length), 0);
            const fullRows = maxSpanCount >= 3
                ? multiColumnRows.filter(row => row.spans.length === maxSpanCount)
                : multiColumnRows;
            const denseRows = maxSpanCount >= 3
                ? multiColumnRows.filter(row => row.spans.length >= 3)
                : multiColumnRows;
            const projectionRows = fullRows.length >= 2 ? fullRows : denseRows.length >= 2 ? denseRows : multiColumnRows;

            // 合并稳定多列行的横向占用区间，投影出零穿透的列间留白带。
            const intervals = projectionRows.flatMap(row => row.spans).sort((a, b) => a.start - b.start || a.end - b.end);
            const occupied: TableRowSpan[] = [];
            for (const span of intervals) {
                const prev = occupied.at(-1);
                if (prev && span.start <= prev.end) {
                    prev.end = Math.max(prev.end, span.end);
                } else {
                    occupied.push({...span});
                }
            }

            const minGutterWidth = Math.max(4, tableFont * 0.55);
            for (let index = 0; index < occupied.length - 1; index += 1) {
                const gapStart = occupied[index].end;
                const gapEnd = occupied[index + 1].start;
                if (gapEnd - gapStart < minGutterWidth) continue;
                const gutterX = (gapStart + gapEnd) / 2;

                // 分段生成垂直分隔线：跳过被单跨度行或跨列分组表头横穿的行带，确保不误切跨列单元格。
                const blockedRows = rows.filter(row => row.spans.some(span => span.start < gutterX - 0.5 && span.end > gutterX + 0.5));
                if (!blockedRows.length) {
                    dividers.push({x: gutterX, y: region.y, width: 0, height: region.height});
                    continue;
                }
                let cursorY = region.y;
                for (const blocked of blockedRows) {
                    const segEnd = Math.max(cursorY, blocked.top - 1);
                    if (segEnd - cursorY >= tableFont * 0.8) {
                        dividers.push({x: gutterX, y: cursorY, width: 0, height: segEnd - cursorY});
                    }
                    cursorY = Math.max(cursorY, blocked.bottom + 1);
                }
                if (bottom(region) - cursorY >= tableFont * 0.8) {
                    dividers.push({x: gutterX, y: cursorY, width: 0, height: bottom(region) - cursorY});
                }
            }
        }
    }
    return dividers;
}
