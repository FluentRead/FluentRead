/**
 * @file src/app/document-translation/composables/useDocumentLocateSegment.ts
 * 文件职责：根据段落 ID 在 PDF、ePub、富文本分页、DOCX、XLSX、表格与 JSON 树视图之间切换页码或章节并平滑滚动定位。
 * 主要内容：导出 useDocumentLocateSegment composable，封装跨格式片段定位与从校订视图返回阅读器的协同跳转。
 * 模块边界：仅负责导航与滚动定位，不修改文档内容、译文或翻译状态；所有状态读写经 options 回调注入。
 */
import {nextTick, type Ref} from 'vue';
import {findDocxBlockPage, type ParsedDocument} from '@/src/app/document-translation';

export interface UseDocumentLocateSegmentOptions {
  readerPageSize: number;
  richPreviewPageSize: number;
  delimitedPageSize: number;
  parsedDocument: Ref<ParsedDocument | null>;
  readerTab: Ref<'read' | 'edit'>;
  readerPage: Ref<number>;
  isPdfDocument: Ref<boolean>;
  isEpubDocument: Ref<boolean>;
  isRichDocument: Ref<boolean>;
  isDocxDocument: Ref<boolean>;
  isXlsxDocument: Ref<boolean>;
  isJsonDocument: Ref<boolean>;
  richPaginated: Ref<boolean>;
  epubChapters: Ref<ReadonlyArray<{segmentOffset: number; segmentCount: number}>>;
  epubChapterIndex: Ref<number>;
  docxParts: Ref<ReadonlyArray<{paragraphSegments: Array<{segmentIndex: number}>}>>;
  docxPartIndex: Ref<number>;
  xlsxSheets: Ref<ReadonlyArray<{cellSegments: Array<{segmentIndex: number}>}>>;
  xlsxSheetIndex: Ref<number>;
  delimitedViewMode: Ref<'grid' | 'list'>;
  jsonViewMode: Ref<'table' | 'tree'>;
  getDelimitedGridRows: () => ReadonlyArray<{cells: ReadonlyArray<{segmentId?: number}>}> | undefined;
  getCurrentDocxAllBlocks: () => Parameters<typeof findDocxBlockPage>[0];
  getActiveSegments: () => ReadonlyArray<{id: number}>;
  resumePdfLocation: (segmentId: number) => Promise<boolean>;
  resumePdfPage: (pageNumber: number) => Promise<void>;
  scrollRichSegment: (segmentId: number) => void;
  setPendingRichLocateSegmentId: (segmentId: number) => void;
  expandJsonAncestorsForSegment: (segmentId: number) => void;
  clearEditorFocus: () => void;
}

export function useDocumentLocateSegment(options: UseDocumentLocateSegmentOptions) {
  return async function locateSegmentInReader(segmentId: number): Promise<void> {
    const doc = options.parsedDocument.value;
    if (!doc) return;
    options.readerTab.value = 'read';
    options.clearEditorFocus();
    await nextTick();
    if (options.isPdfDocument.value) {
      const pageEntry = doc.binary?.kind === 'pdf'
        ? doc.binary.pages.find(page => page.segmentIndexes.includes(segmentId))
        : undefined;
      if (await options.resumePdfLocation(segmentId)) return;
      if (pageEntry) await options.resumePdfPage(pageEntry.pageNumber);
      return;
    }
    if (options.isEpubDocument.value) {
      const targetChapter = options.epubChapters.value.findIndex(
        chapter => segmentId >= chapter.segmentOffset && segmentId < chapter.segmentOffset + chapter.segmentCount,
      );
      if (targetChapter < 0) return;
      if (targetChapter === options.epubChapterIndex.value) {
        options.scrollRichSegment(segmentId);
      } else {
        options.setPendingRichLocateSegmentId(segmentId);
        options.epubChapterIndex.value = targetChapter;
      }
      return;
    }
    if (options.isRichDocument.value) {
      if (options.richPaginated.value) {
        const targetPage = Math.floor(segmentId / options.richPreviewPageSize) + 1;
        if (targetPage !== options.readerPage.value) {
          options.setPendingRichLocateSegmentId(segmentId);
          options.readerPage.value = targetPage;
          return;
        }
      }
      options.scrollRichSegment(segmentId);
      return;
    }
    if (options.isDocxDocument.value) {
      const partIndex = options.docxParts.value.findIndex(part => part.paragraphSegments.some(item => item.segmentIndex === segmentId));
      if (partIndex >= 0) {
        options.docxPartIndex.value = partIndex;
        await nextTick();
        options.readerPage.value = findDocxBlockPage(options.getCurrentDocxAllBlocks(), segmentId, options.readerPageSize);
        await nextTick();
        window.document.querySelector?.(`.docx-paragraph[data-segment="${segmentId}"]`)?.scrollIntoView?.({block: 'center', behavior: 'smooth'});
      }
      return;
    }
    if (options.isXlsxDocument.value) {
      const sheetIndex = options.xlsxSheets.value.findIndex(sheet => sheet.cellSegments.some(item => item.segmentIndex === segmentId));
      if (sheetIndex >= 0) {
        options.xlsxSheetIndex.value = sheetIndex;
        await nextTick();
        const cellIdx = options.xlsxSheets.value[sheetIndex].cellSegments.findIndex(item => item.segmentIndex === segmentId);
        options.readerPage.value = cellIdx >= 0 ? Math.floor(cellIdx / options.readerPageSize) + 1 : 1;
        await nextTick();
        window.document.querySelector?.(`[data-segment="${segmentId}"]`)?.scrollIntoView?.({block: 'center', behavior: 'smooth'});
      }
      return;
    }
    const gridRows = options.getDelimitedGridRows();
    if (doc.delimitedColumns && options.delimitedViewMode.value === 'grid' && gridRows) {
      const rowIdx = gridRows.findIndex(row => row.cells.some(cell => cell.segmentId === segmentId));
      options.readerPage.value = rowIdx >= 0 ? Math.floor(rowIdx / options.delimitedPageSize) + 1 : 1;
      await nextTick();
      window.document.querySelector?.(`[data-segment="${segmentId}"]`)?.scrollIntoView?.({block: 'center', behavior: 'smooth'});
      return;
    }
    if (options.isJsonDocument.value && options.jsonViewMode.value === 'tree') {
      options.expandJsonAncestorsForSegment(segmentId);
      await nextTick();
      window.document.querySelector?.(`[data-segment="${segmentId}"]`)?.scrollIntoView?.({block: 'center', behavior: 'smooth'});
      return;
    }
    const activeIdx = options.getActiveSegments().findIndex(segment => segment.id === segmentId);
    if (activeIdx >= 0) {
      options.readerPage.value = Math.floor(activeIdx / options.readerPageSize) + 1;
      await nextTick();
      window.document.querySelector?.(`[data-segment="${segmentId}"]`)?.scrollIntoView?.({block: 'center', behavior: 'smooth'});
    }
  };
}
