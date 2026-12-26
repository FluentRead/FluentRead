/**
 * @file src/app/document-translation/composables/useDocumentReadingPriority.ts
 * 文件职责：计算文档翻译待译队列的阅读位置优先级快照与 O(N) 队列重排，确保当前阅读视口后的段落优先翻译。
 * 主要内容：导出 ReadingPrioritySnapshot 接口与 useDocumentReadingPriority composable，支持 PDF 页码映射、ePub 章节、DOCX/XLSX/表格分页与富文本滚动锚点。
 * 模块边界：纯调度辅助模块，不修改翻译结果或 DOM，仅通过回调读取当前页码与滚动进度。
 */
import {computed, type Ref} from 'vue';
import {richPreviewPosition, type ParsedDocument} from '@/src/app/document-translation';

export interface ReadingPrioritySnapshot {
  readonly pages: {map: Map<number, number>; count: number} | null;
  readonly total: number;
  readonly start: number;
}

export interface UseDocumentReadingPriorityOptions {
  readerPageSize: number;
  parsedDocument: Ref<ParsedDocument | null>;
  pdfPage: Ref<number>;
  readerPage: Ref<number>;
  isRichDocument: Ref<boolean>;
  richFrame: Ref<HTMLIFrameElement | null>;
  getCurrentEpubChapter: () => {segmentOffset: number; segmentCount: number} | undefined;
  getCurrentDocxPart: () => {paragraphSegments: Array<{segmentIndex: number}>} | undefined;
  getCurrentXlsxSheet: () => {cellSegments: Array<{segmentIndex: number}>} | undefined;
  getActiveSegments: () => ReadonlyArray<{id: number}>;
}

export function useDocumentReadingPriority(options: UseDocumentReadingPriorityOptions) {
  let previousReadingPriority: ReadingPrioritySnapshot | undefined;

  const pdfSegmentPages = computed(() => {
    const binary = options.parsedDocument.value?.binary;
    if (binary?.kind !== 'pdf') return null;
    const map = new Map<number, number>();
    binary.pages.forEach((page, index) => page.segmentIndexes.forEach(segment => {
      if (!map.has(segment)) map.set(segment, index);
    }));
    return {map, count: binary.pages.length};
  });

  function readingPriorityKey(): ReadingPrioritySnapshot {
    const pages = pdfSegmentPages.value;
    const total = options.parsedDocument.value?.segments.length || 1;
    let start: number;
    if (pages) start = options.pdfPage.value - 1;
    else {
      const offset = (options.readerPage.value - 1) * options.readerPageSize;
      const chapter = options.getCurrentEpubChapter();
      const docxPart = options.getCurrentDocxPart();
      const xlsxSheet = options.getCurrentXlsxSheet();
      const anchor = chapter?.segmentOffset
        ?? (docxPart ? docxPart.paragraphSegments[offset]?.segmentIndex ?? 0
          : xlsxSheet ? xlsxSheet.cellSegments[offset]?.segmentIndex ?? 0
            : options.isRichDocument.value ? 0 : options.getActiveSegments()[offset]?.id ?? 0);
      const scrolled = options.isRichDocument.value
        ? Math.floor(richPreviewPosition(options.richFrame.value) * (chapter ? chapter.segmentCount : total))
        : 0;
      start = anchor + scrolled;
    }
    if (previousReadingPriority?.pages === pages && previousReadingPriority.total === total && previousReadingPriority.start === start) {
      return previousReadingPriority;
    }
    return previousReadingPriority = {pages, total, start};
  }

  function prioritizeReadingPosition<T extends {id: number}>(pending: readonly T[]): T[] {
    const {pages, total, start} = readingPriorityKey();
    if (pages) {
      const rank = (segment: T) => ((pages.map.get(segment.id) ?? 0) - start + pages.count) % pages.count;
      return [...pending].sort((left, right) => rank(left) - rank(right) || left.id - right.id);
    }
    if (!start) return [...pending];
    let ascending = true;
    for (let i = 1; i < pending.length; i += 1) {
      if (pending[i].id < pending[i - 1].id) {
        ascending = false;
        break;
      }
    }
    if (ascending) {
      const tail: T[] = [];
      const head: T[] = [];
      for (let i = 0; i < pending.length; i += 1) {
        const item = pending[i];
        if (item.id >= start) tail.push(item);
        else head.push(item);
      }
      return [...tail, ...head];
    }
    const rank = (segment: T) => (segment.id - start + total) % total;
    return [...pending].sort((left, right) => rank(left) - rank(right));
  }

  return {pdfSegmentPages, readingPriorityKey, prioritizeReadingPosition};
}
