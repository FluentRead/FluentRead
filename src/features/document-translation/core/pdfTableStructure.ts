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

/**
 * 识别由水平表线构成的表格区域，支持常规宽表以及学术论文常见的并排窄子表（如双子表并置布局）。
 */
export function detectRuleTableRegions(
    shapes: readonly PdfGraphicsShape[],
    width: number,
    figures: readonly Rectangle[],
): Rectangle[] {
    // Word/LaTeX 可能将同一横边按单元格分段绘制；先连接同基线相接片段，再判断整条表线宽度。
    const rows: Rectangle[] = [];
    for (const shape of shapes.filter(shape => shape.kind === 'path' && shape.width >= 6 && shape.height <= 2
        && !figures.some(figure => overlaps(shape, figure)))) {
        let row: Rectangle = shape;
        for (let index = rows.length - 1; index >= 0; index -= 1) {
            const previous = rows[index];
            if (Math.abs(previous.y - row.y) <= 1.5 && previous.x <= right(row) + 1.5 && right(previous) + 1.5 >= row.x) {
                row = union(row, previous);
                rows.splice(index, 1);
            }
        }
        rows.push(row);
    }

    const minNarrowWidth = Math.max(48, width * 0.1);
    const wideThreshold = width * 0.2;
    const candidateRows = rows.filter(row => row.width >= minNarrowWidth).sort((a, b) => a.y - b.y || a.x - b.x);
    const groups: Rectangle[][] = [];
    let verticalEdges: readonly PdfGraphicsShape[] | undefined;

    for (const row of candidateRows) {
        const group = groups.find(entry => {
            const last = entry.at(-1)!;
            const maxGap = Math.max(row.width, last.width) < wideThreshold ? 48 : 150;
            if (row.y - last.y > maxGap
                || Math.min(right(row), right(last)) - Math.max(row.x, last.x) < Math.min(row.width, last.width) * 0.7) {
                return false;
            }
            if (Math.min(row.width, last.width) >= Math.max(row.width, last.width) * 0.7) return true;
            // 不等宽的章节分隔线不能仅靠重叠并成表格；真正跨列的表头须有两条竖边连接上下横线。
            verticalEdges ??= shapes.filter(shape => shape.kind === 'path' && shape.width <= 2 && shape.height >= 4);
            let leftEdge = Infinity;
            let farRight = -Infinity;
            for (const edge of verticalEdges) {
                if (edge.y > bottom(last) + 2 || bottom(edge) < row.y - 2
                    || edge.x < Math.max(row.x, last.x) - 2 || right(edge) > Math.min(right(row), right(last)) + 2) continue;
                leftEdge = Math.min(leftEdge, edge.x);
                farRight = Math.max(farRight, edge.x);
                if (farRight - leftEdge >= 6) return true;
            }
            return false;
        });
        if (group) group.push(row);
        else groups.push([row]);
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

    return accepted.map(group => {
        const box = group.reduce(union);
        // 有些网格省略最后一行的底横线；两条分列竖边在同一高度结束，仍能确定完整末行。
        const endings = shapes.filter(shape => shape.kind === 'path' && shape.width <= 2 && shape.height >= 4
            && shape.x >= box.x - 2 && right(shape) <= right(box) + 2 && shape.y <= group.at(-2)!.y + 2
            && bottom(shape) > bottom(box) + 2 && bottom(shape) <= bottom(box) + 150);
        let end = bottom(box);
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
