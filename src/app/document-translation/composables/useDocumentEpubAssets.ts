/**
 * @file src/app/document-translation/composables/useDocumentEpubAssets.ts
 * 文件职责：管理 ePub 章节列表、嵌套目录加载、章节资源（图片/CSS）Blob URL 解析与释放以及跨章节定位锚点暂存。
 * 主要内容：导出 useDocumentEpubAssets composable，提供 epubChapters、currentEpubChapter、epubNestedToc、epubResolvedHtml、revokeEpubAssets、stepEpubChapter 与待跳转片段/段落状态。
 * 模块边界：不持有 iframe DOM 引用或朗读控制器，通过回调通知上层滚动定位或停止朗读高亮。
 */
import {computed, ref, watch, type Ref} from 'vue';
import {
  loadEpubNestedToc,
  resolveEpubChapterAssets,
  type EpubTocItem,
  type ParsedDocument,
} from '@/src/app/document-translation';

export interface UseDocumentEpubAssetsOptions {
  parsedDocument: Ref<ParsedDocument | null>;
  epubChapterIndex: Ref<number>;
  isDisposed: () => boolean;
  onChapterChangedStopReadAlong: () => void;
  scrollRichFragment: (fragment: string) => void;
  scrollRichSegment: (segmentId: number) => void;
}

export function useDocumentEpubAssets(options: UseDocumentEpubAssetsOptions) {
  const epubChapters = computed(() => options.parsedDocument.value?.binary?.kind === 'epub'
    ? options.parsedDocument.value.binary.chapters
    : []);
  const currentEpubChapter = computed(() => epubChapters.value[options.epubChapterIndex.value]);
  const epubNestedToc = ref<EpubTocItem[]>([]);
  const epubResolvedHtml = ref<string | null>(null);
  let epubAssetsRevoke: (() => void) | null = null;
  let epubAssetRevision = 0;
  let epubAssetPending = false;
  let epubTocRevision = 0;
  let pendingEpubFragment = '';
  let pendingRichLocateSegmentId: number | null = null;

  function revokeEpubAssets(): void {
    epubAssetRevision += 1;
    epubAssetPending = false;
    epubAssetsRevoke?.();
    epubAssetsRevoke = null;
    epubResolvedHtml.value = null;
  }

  function stepEpubChapter(delta: -1 | 1): void {
    const next = options.epubChapterIndex.value + delta;
    if (next >= 0 && next < epubChapters.value.length) {
      options.onChapterChangedStopReadAlong();
      options.epubChapterIndex.value = next;
    }
  }

  function flushPendingTargets(): void {
    if (pendingEpubFragment) {
      const fragment = pendingEpubFragment;
      pendingEpubFragment = '';
      options.scrollRichFragment(fragment);
    }
    if (pendingRichLocateSegmentId !== null) {
      const targetId = pendingRichLocateSegmentId;
      pendingRichLocateSegmentId = null;
      options.scrollRichSegment(targetId);
    }
  }

  watch(options.parsedDocument, document => {
    epubTocRevision += 1;
    epubNestedToc.value = [];
    pendingEpubFragment = '';
    pendingRichLocateSegmentId = null;
    revokeEpubAssets();
    if (document?.binary?.kind !== 'epub' || !document.binary.bytes?.byteLength) return;
    const revision = epubTocRevision;
    const {bytes, chapters} = document.binary;
    void loadEpubNestedToc(bytes, chapters).then(items => {
      if (!options.isDisposed() && revision === epubTocRevision && options.parsedDocument.value === document) {
        epubNestedToc.value = items;
      }
    }).catch(() => undefined);
  }, {immediate: true});

  watch([options.parsedDocument, currentEpubChapter], ([document, chapter]) => {
    revokeEpubAssets();
    if (document?.binary?.kind !== 'epub' || !chapter || !document.binary.bytes?.byteLength) return;
    const revision = epubAssetRevision;
    epubAssetPending = true;
    void resolveEpubChapterAssets(document.binary.bytes, chapter.path, chapter.source).then(resolved => {
      if (options.isDisposed() || revision !== epubAssetRevision || options.parsedDocument.value !== document || currentEpubChapter.value !== chapter) {
        resolved.revoke();
        return;
      }
      epubAssetPending = false;
      epubAssetsRevoke = resolved.revoke;
      if (resolved.blobUrls.length || resolved.inlineCss) {
        epubResolvedHtml.value = resolved.html;
      } else {
        flushPendingTargets();
      }
    }).catch(() => {
      if (revision === epubAssetRevision) {
        epubAssetPending = false;
        flushPendingTargets();
      }
    });
  }, {immediate: true});

  return {
    epubChapters,
    currentEpubChapter,
    epubNestedToc,
    epubResolvedHtml,
    isEpubAssetPending: () => epubAssetPending,
    getPendingEpubFragment: () => pendingEpubFragment,
    setPendingEpubFragment: (fragment: string) => {pendingEpubFragment = fragment;},
    clearPendingEpubFragment: () => {pendingEpubFragment = '';},
    getPendingRichLocateSegmentId: () => pendingRichLocateSegmentId,
    setPendingRichLocateSegmentId: (segmentId: number) => {pendingRichLocateSegmentId = segmentId;},
    clearPendingRichLocateSegmentId: () => {pendingRichLocateSegmentId = null;},
    revokeEpubAssets,
    stepEpubChapter,
  };
}
