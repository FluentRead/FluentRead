/**
 * @file src/app/document-translation/model/documentOutlineBuilder.ts
 * 文件职责：将 ePub 嵌套目录、Markdown/HTML/DOCX 标题、JSON 命名空间与长字幕时间轴分段统一映射为侧栏目录行数据。
 * 主要内容：导出 DocumentOutlineRow 接口与 buildDocumentOutlineRows 纯函数，按格式计算缩进层级、翻译完成度徽标与当前激活状态。
 * 模块边界：零副作用纯数据转换模块，不操作 DOM 或 Vue 响应式状态，仅供 DocumentApp 侧栏目录计算复用。
 */
import {
  countCompletedTranslations,
  type EpubTocItem,
  type ParsedDocument,
  type RichOutlineItem,
} from '@/src/app/document-translation';

export interface DocumentOutlineRow {
  key: string;
  level: number;
  label: string;
  title: string;
  item?: RichOutlineItem;
  chapter?: number;
  fragment?: string;
  isChapter?: boolean;
  page?: number;
  segmentId?: number;
  coverage?: {completed: number; total: number};
  current: boolean;
}

export interface BuildDocumentOutlineRowsInput {
  isJsonDocument: boolean;
  isSubtitleDocument: boolean;
  isEpubDocument: boolean;
  isDocxDocument: boolean;
  translating: boolean;
  readerPage: number;
  epubChapterIndex: number;
  activeRichHeadingIndex: number;
  richOutlineLanguage: 'source' | 'translated';
  documentOutline: readonly RichOutlineItem[];
  jsonOutlineEntries: ReadonlyArray<{path: string; key: string; page: number; startSegmentIndex: number; completed: number; total: number}>;
  subtitleTimelineBuckets: ReadonlyArray<{id: string; label: string; page: number; firstSegmentId: number; completed: number; total: number}>;
  epubChapters: ReadonlyArray<{title: string; segmentOffset: number; segmentCount: number}>;
  epubNestedToc: readonly EpubTocItem[];
  parsedDocument: ParsedDocument | null;
  settledTranslations: readonly string[];
}

export function buildDocumentOutlineRows(input: BuildDocumentOutlineRowsInput): DocumentOutlineRow[] {
  const label = (item: RichOutlineItem) => input.richOutlineLanguage === 'translated' && item.translation ? item.translation : item.source;
  const headings = (offset: number): DocumentOutlineRow[] => input.documentOutline.map(item => ({
    key: `h${item.index}`,
    level: item.level + offset,
    label: label(item),
    title: item.source,
    item,
    current: !input.isDocxDocument && input.activeRichHeadingIndex === item.index,
  }));
  if (input.isJsonDocument) {
    return input.jsonOutlineEntries.map((entry, idx) => ({
      key: `j${idx}-${entry.path}`,
      level: 1,
      label: entry.key,
      title: entry.path,
      page: entry.page,
      segmentId: entry.startSegmentIndex,
      coverage: !input.translating ? {completed: entry.completed, total: entry.total} : undefined,
      current: input.readerPage === entry.page && idx === input.jsonOutlineEntries.findIndex(item => item.page === input.readerPage),
    }));
  }
  if (input.isSubtitleDocument) {
    if (input.subtitleTimelineBuckets.length <= 1) return [];
    const activeIdx = input.subtitleTimelineBuckets.findIndex(item => item.page === input.readerPage);
    return input.subtitleTimelineBuckets.map((bucket, idx) => ({
      key: bucket.id,
      level: 1,
      label: bucket.label,
      title: bucket.label,
      page: bucket.page,
      segmentId: bucket.firstSegmentId,
      coverage: !input.translating ? {completed: bucket.completed, total: bucket.total} : undefined,
      current: idx === activeIdx,
    }));
  }
  if (!input.isEpubDocument || !input.parsedDocument) return headings(0);
  const segments = input.parsedDocument.segments;
  const wanted = input.richOutlineLanguage === 'translated';
  const tocByChapter = new Map<number, EpubTocItem[]>();
  for (const tocItem of input.epubNestedToc) {
    if (tocItem.chapterIndex < 0) continue;
    const list = tocByChapter.get(tocItem.chapterIndex) ?? [];
    list.push(tocItem);
    tocByChapter.set(tocItem.chapterIndex, list);
  }
  return input.epubChapters.flatMap((chapter, index) => {
    const current = index === input.epubChapterIndex;
    const tocEntries = tocByChapter.get(index) ?? [];
    const primaryToc = tocEntries[0];
    const displayTitle = primaryToc?.title || chapter.title;
    const name = displayTitle.toLocaleLowerCase();
    const heading = segments
      .slice(chapter.segmentOffset, chapter.segmentOffset + Math.min(3, chapter.segmentCount))
      .find(segment => segment.source.toLocaleLowerCase().includes(name));
    const chapterSegments = segments.slice(chapter.segmentOffset, chapter.segmentOffset + chapter.segmentCount);
    const coverage = !input.translating && chapter.segmentCount > 0
      ? {completed: countCompletedTranslations(input.settledTranslations, chapterSegments), total: chapter.segmentCount}
      : undefined;
    const baseLevel = Math.max(1, primaryToc?.level ?? 1);
    const row: DocumentOutlineRow = {
      key: `c${index}`,
      level: baseLevel,
      label: (wanted && heading && input.settledTranslations[heading.id]) || displayTitle,
      title: displayTitle,
      chapter: index,
      fragment: primaryToc?.fragment || undefined,
      isChapter: true,
      coverage,
      current,
    };
    const subTocRows: DocumentOutlineRow[] = tocEntries.slice(1).map((sub, subIdx) => ({
      key: `c${index}-t${subIdx}`,
      level: Math.max(baseLevel + 1, sub.level ?? baseLevel + 1),
      label: sub.title,
      title: sub.title,
      chapter: index,
      fragment: sub.fragment || undefined,
      isChapter: false,
      current: false,
    }));
    const currentHeadings = current && !subTocRows.length
      ? headings(baseLevel).filter(entry => entry.title !== row.title && entry.title !== heading?.source)
      : [];
    return [row, ...subTocRows, ...currentHeadings];
  });
}
