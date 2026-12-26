/**
 * @file src/app/document-translation/model/documentStructuredView.ts
 * 文件职责：为 DOCX 内联 run、分隔符表格单元格、JSON 初始展开路径与字幕富文本显示行提供纯数据转换函数。
 * 主要内容：导出 docxRunClasses、delimitedCellCoord、buildInitialJsonExpandedPaths 与 buildSubtitleDisplayRows。
 * 模块边界：零副作用纯函数模块，不持有 Vue 响应式状态或操作 DOM，仅供 DocumentApp 结构化阅读视图复用。
 */
import {
  formatSubtitleDuration,
  hasDistinctTranslation,
  parseSubtitleRichText,
  type DelimitedGridCell,
  type DocxInlineRun,
  type DocumentRenderMode,
  type ParsedDocument,
} from '@/src/app/document-translation';

export function docxRunClasses(run: DocxInlineRun): Record<string, boolean> {
  return {
    'docx-run-bold': Boolean(run.bold),
    'docx-run-italic': Boolean(run.italic),
    'docx-run-underline': Boolean(run.underline),
    'docx-run-strike': Boolean(run.strike),
    'docx-run-code': Boolean(run.code),
  };
}

export function delimitedCellCoord(cell: DelimitedGridCell): string {
  return `R${cell.row + 1}C${cell.column + 1}`;
}

export function buildInitialJsonExpandedPaths(document: ParsedDocument | null): Set<string> {
  const expanded = new Set<string>(['$']);
  if (document?.format !== 'json' || document.jsonValue === undefined) return expanded;
  if (document.jsonValue && typeof document.jsonValue === 'object' && !Array.isArray(document.jsonValue)) {
    for (const key of Object.keys(document.jsonValue as Record<string, unknown>).slice(0, 10)) {
      expanded.add(/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? `$.${key}` : `$[${JSON.stringify(key)}]`);
    }
  }
  return expanded;
}

export interface SubtitleSourceRow {
  index: number;
  source: string;
  translation: string;
  timeStart?: string;
  timeEnd?: string;
  [key: string]: unknown;
}

export function buildSubtitleDisplayRows<T extends SubtitleSourceRow>(
  rows: readonly T[],
  format: ParsedDocument['format'] | undefined,
  cues: ReadonlyMap<number, {actor?: string; style?: string}> | undefined,
  effectivePreviewMode: 'source' | DocumentRenderMode,
  readerText: (value: string) => string,
) {
  return rows.map(row => {
    const plainSource = readerText(row.source);
    const plainTranslation = row.translation ? readerText(row.translation) : '';
    const distinct = Boolean(plainTranslation) && hasDistinctTranslation(plainSource, plainTranslation);
    const showSource = effectivePreviewMode !== 'translated' || (Boolean(plainTranslation) && !distinct);
    const showTranslation = effectivePreviewMode !== 'source' && (!plainTranslation || distinct);
    const metrics = formatSubtitleDuration(row.timeStart, row.timeEnd, plainSource);
    const sourceRich = parseSubtitleRichText(format, row.source);
    const translationRich = distinct ? parseSubtitleRichText(format, row.translation) : {runs: []};
    const cueMeta = cues?.get(row.index);
    return {
      ...row,
      showSource,
      showTranslation,
      durationLabel: metrics.durationLabel,
      speaker: cueMeta?.actor || sourceRich.speaker || '',
      style: cueMeta?.style || '',
      sourceRuns: sourceRich.runs.length ? sourceRich.runs : [{text: plainSource}],
      translationRuns: translationRich.runs.length ? translationRich.runs : (distinct ? [{text: plainTranslation}] : []),
    };
  });
}
