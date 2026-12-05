/**
 * @file src/features/document-translation/ui/readers/delimitedReader.ts
 *
 * 文件职责：为 CSV 与 TSV 文档构建二维电子表格视图模型，支持列字母标注、数值/公式识别、可译列筛选与按行分页。
 * 主要内容：基于 WeakMap 缓存单次解析的原始二维矩阵、单元格静态分类与行列片段索引，提供 delimitedColumnLetter、buildDelimitedGrid 与支持按页增量叠加译文的 paginateDelimitedRows，避免流式翻译期间反复重建整表。
 * 模块边界：纯函数数据转换层，依赖 core/delimited 与 core/document 的解析结果，不操作 DOM 或修改输入文档对象。
 */

import {hasDistinctTranslation} from '@/src/core/translation/result';
import {isSpreadsheetFormula, isTranslatableDelimitedCell, readDelimitedCells} from '../../core/delimited';
import {
    renderDocument,
    type DocumentSegment,
    type ParsedDocument,
} from '../../core/document';
import {clampPositiveInt} from './shared';

export interface DelimitedGridColumn {
    index: number;
    letter: string;
    label: string;
    translatable: boolean;
    selected: boolean;
    segmentCount: number;
}

export interface DelimitedGridCell {
    row: number;
    column: number;
    raw: string;
    translation: string;
    segmentId?: number;
    translatable: boolean;
    selected: boolean;
    isNumeric: boolean;
    isFormula: boolean;
}

export interface DelimitedGridRow {
    rowIndex: number;
    isHeader: boolean;
    cells: DelimitedGridCell[];
}

export interface DelimitedGrid {
    delimiter: ',' | '\t';
    columns: DelimitedGridColumn[];
    headerRow: DelimitedGridRow | null;
    rows: DelimitedGridRow[];
    allRows: DelimitedGridRow[];
    hasHeader: boolean;
    totalRows: number;
    totalColumns: number;
}

export interface BuildDelimitedGridOptions {
    selectedColumns?: readonly number[];
    hasHeader?: boolean;
}

export interface PaginatedDelimitedRows {
    page: number;
    pageSize: number;
    totalPages: number;
    totalRows: number;
    startRow: number;
    endRow: number;
    rows: DelimitedGridRow[];
    headerRow?: DelimitedGridRow | null;
}

const NUMERIC_CELL_PATTERN = /^(?:[$€£¥]\s*)?[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/u;

function isNumericCell(value: string): boolean {
    const trimmed = value.trim();
    return Boolean(trimmed) && NUMERIC_CELL_PATTERN.test(trimmed);
}

/** 把零基列索引转换成电子表格列字母（0 → A，25 → Z，26 → AA）。 */
export function delimitedColumnLetter(index: number): string {
    let current = Math.max(0, Math.floor(index));
    let label = '';
    for (;;) {
        label = String.fromCharCode(65 + (current % 26)) + label;
        current = Math.floor(current / 26) - 1;
        if (current < 0) return label;
    }
}

interface DelimitedStaticCell {
    row: number;
    column: number;
    raw: string;
    segment?: DocumentSegment;
    translatable: boolean;
    isNumeric: boolean;
    isFormula: boolean;
}

interface DelimitedGridStructure {
    parts: ParsedDocument['parts'];
    segments: ParsedDocument['segments'];
    delimiter: ',' | '\t';
    rawRows: string[][];
    staticRows: DelimitedStaticCell[][];
    totalColumns: number;
    columnSegmentCounts: Map<number, number>;
    autoHasHeader: boolean;
}

const delimitedStructureCache = new WeakMap<ParsedDocument, DelimitedGridStructure>();
const delimitedGridMeta = new WeakMap<DelimitedGrid, {
    structure: DelimitedGridStructure;
    selectedByColumn: boolean[];
    hasHeader: boolean;
}>();

function getDelimitedGridStructure(document: ParsedDocument): DelimitedGridStructure {
    const cached = delimitedStructureCache.get(document);
    if (cached && cached.parts === document.parts && cached.segments === document.segments) {
        return cached;
    }
    const delimiter: ',' | '\t' = document.format === 'tsv' ? '\t' : ',';
    const rawSource = renderDocument(document, [], 'translated');
    const segmentByCell = new Map<string, DocumentSegment>();
    const columnSegmentCounts = new Map<number, number>();
    for (const segment of document.segments) {
        if (!segment.delimitedCell) continue;
        const {row, column} = segment.delimitedCell;
        segmentByCell.set(`${row}:${column}`, segment);
        columnSegmentCounts.set(column, (columnSegmentCounts.get(column) ?? 0) + 1);
    }

    const rawRows: string[][] = [];
    let totalColumns = 0;
    for (const cell of readDelimitedCells(rawSource, delimiter)) {
        const row = (rawRows[cell.row] ??= []);
        row[cell.column] = cell.value;
        if (cell.column + 1 > totalColumns) totalColumns = cell.column + 1;
    }

    const autoHasHeader = rawRows.length > 1
        && rawRows[0].some((value) => Boolean(value?.trim()) && !isNumericCell(value));

    const staticRows: DelimitedStaticCell[][] = rawRows.map((rowValues, rowIndex) =>
        Array.from({length: totalColumns}, (_, columnIndex) => {
            const raw = rowValues[columnIndex] ?? '';
            const segment = segmentByCell.get(`${rowIndex}:${columnIndex}`);
            const numeric = isNumericCell(raw);
            return {
                row: rowIndex,
                column: columnIndex,
                raw,
                ...(segment ? {segment} : {}),
                translatable: Boolean(segment) || isTranslatableDelimitedCell(raw.trim()),
                isNumeric: numeric,
                isFormula: !numeric && isSpreadsheetFormula(raw),
            };
        }),
    );

    const structure: DelimitedGridStructure = {
        parts: document.parts,
        segments: document.segments,
        delimiter,
        rawRows,
        staticRows,
        totalColumns,
        columnSegmentCounts,
        autoHasHeader,
    };
    delimitedStructureCache.set(document, structure);
    return structure;
}

function materializeDelimitedRow(
    staticCells: readonly DelimitedStaticCell[],
    rowIndex: number,
    isHeader: boolean,
    selectedByColumn: readonly boolean[],
    translations: readonly string[],
): DelimitedGridRow {
    return {
        rowIndex,
        isHeader,
        cells: staticCells.map((cell, columnIndex) => {
            const selected = selectedByColumn[columnIndex];
            const segment = cell.segment;
            const rawTranslation = segment && selected ? translations[segment.id] : undefined;
            const translation = segment && hasDistinctTranslation(segment.source, rawTranslation) ? rawTranslation! : '';
            return {
                row: cell.row,
                column: cell.column,
                raw: cell.raw,
                translation,
                ...(segment ? {segmentId: segment.id} : {}),
                translatable: cell.translatable,
                selected,
                isNumeric: cell.isNumeric,
                isFormula: cell.isFormula,
            };
        }),
    };
}

export function buildDelimitedGrid(
    document: ParsedDocument,
    translations: readonly string[],
    options?: BuildDelimitedGridOptions,
): DelimitedGrid {
    const structure = getDelimitedGridStructure(document);
    const {delimiter, rawRows, staticRows, totalColumns, columnSegmentCounts, autoHasHeader} = structure;
    const selectedSet = options?.selectedColumns?.length ? new Set(options.selectedColumns) : null;
    const hasHeader = rawRows.length > 0 && (options?.hasHeader !== undefined ? options.hasHeader : autoHasHeader);

    const columns: DelimitedGridColumn[] = Array.from({length: totalColumns}, (_, columnIndex) => {
        const letter = delimitedColumnLetter(columnIndex);
        const headerText = hasHeader ? (rawRows[0][columnIndex] ?? '').replace(/\s+/gu, ' ').trim() : '';
        const segmentCount = columnSegmentCounts.get(columnIndex) ?? 0;
        const translatable = segmentCount > 0;
        return {
            index: columnIndex,
            letter,
            label: headerText || `Col ${letter}`,
            translatable,
            selected: translatable && (!selectedSet || selectedSet.has(columnIndex)),
            segmentCount,
        };
    });
    const selectedByColumn = columns.map((column) => column.selected);

    const allRows: DelimitedGridRow[] = staticRows.map((staticCells, rowIndex) =>
        materializeDelimitedRow(staticCells, rowIndex, hasHeader && rowIndex === 0, selectedByColumn, translations),
    );

    const headerRow = hasHeader ? allRows[0] : null;
    const rows = hasHeader ? allRows.slice(1) : allRows;
    const grid: DelimitedGrid = {
        delimiter,
        columns,
        headerRow,
        rows,
        allRows,
        hasHeader,
        totalRows: rows.length,
        totalColumns,
    };
    delimitedGridMeta.set(grid, {structure, selectedByColumn, hasHeader});
    return grid;
}

/** 按页切片表格行；传入实时译文数组时仅对当前页及表头叠加译文，避免大表格每批翻译全量重建。 */
export function paginateDelimitedRows(
    grid: DelimitedGrid,
    page: number,
    pageSize: number,
    translations?: readonly string[],
): PaginatedDelimitedRows {
    const safeSize = clampPositiveInt(pageSize, 50);
    const totalRows = grid.rows.length;
    const totalPages = Math.max(1, Math.ceil(totalRows / safeSize));
    const clampedPage = Math.min(totalPages, clampPositiveInt(page, 1));
    const startRow = (clampedPage - 1) * safeSize;
    const meta = translations ? delimitedGridMeta.get(grid) : undefined;
    let rows: DelimitedGridRow[];
    let headerRow: DelimitedGridRow | null | undefined;
    if (meta && translations) {
        const rowOffset = meta.hasHeader ? 1 : 0;
        const endExclusive = Math.min(totalRows, startRow + safeSize);
        rows = [];
        for (let index = startRow; index < endExclusive; index += 1) {
            const rawRowIndex = index + rowOffset;
            rows.push(materializeDelimitedRow(meta.structure.staticRows[rawRowIndex], rawRowIndex, false, meta.selectedByColumn, translations));
        }
        if (meta.hasHeader && clampedPage === 1) {
            headerRow = materializeDelimitedRow(meta.structure.staticRows[0], 0, true, meta.selectedByColumn, translations);
        }
    } else {
        rows = grid.rows.slice(startRow, startRow + safeSize);
    }
    return {
        page: clampedPage,
        pageSize: safeSize,
        totalPages,
        totalRows,
        startRow,
        endRow: startRow + rows.length,
        rows,
        ...(headerRow !== undefined ? {headerRow} : {}),
    };
}
