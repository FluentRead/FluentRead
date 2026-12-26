/**
 * @file src/app/document-translation/composables/useDocumentRichPreview.ts
 * 文件职责：管理富文本 iframe（HTML/Markdown/TXT/TeX/ePub）预览 HTML 构建、暗色主题注入、章节链接拦截、原位译文补丁与目录滚动联动。
 * 主要内容：导出 useDocumentRichPreview composable，统一维护 pendingRichSegmentIds、节流刷新定时器、iframe 事件监听器以及网页文章阅读进度追踪清理。
 * 模块边界：不持有翻译队列或导出逻辑，通过选项注入文档、译文、外观偏好、缩放与朗读伴读联动回调。
 */
import {computed, ref, toRaw, watch, type Ref} from 'vue';
import browser from 'webextension-polyfill';
import {
  collectRichOutline,
  createDocumentPreviewHtml,
  findActiveRichOutlineIndex,
  markRichPreviewBusy,
  normalizeWebArticleUrl,
  parseDocument,
  patchRichPreviewSegments,
  renderInlineMarkdownPreviewHtml,
  richPreviewInterval,
  syncRichPreview,
  trackWebArticleReading,
  type DocumentBilingualLayout,
  type DocumentQueueItem,
  type DocumentReadingFontFamily,
  type DocumentReadingTheme,
  type DocumentRenderMode,
  type ParsedDocument,
  type RichOutlineItem,
} from '../workspaceApi';

export const RICH_PREVIEW_PAGINATION_THRESHOLD = 400;
export const RICH_PREVIEW_PAGE_SIZE = 200;

function resolveEpubRelativeHref(basePath: string, href: string): {path: string; fragment: string} | null {
  const trimmed = href.trim();
  if (!trimmed || /^\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(trimmed)) return null;
  try {
    const base = `https://epub.invalid/${basePath.split('/').map(encodeURIComponent).join('/')}`;
    const url = new URL(trimmed, base);
    return {path: decodeURIComponent(url.pathname.slice(1)), fragment: decodeURIComponent(url.hash.slice(1))};
  } catch {
    return null;
  }
}

export interface UseDocumentRichPreviewOptions {
  parsedDocument: Ref<ParsedDocument | null>;
  activeTask: Ref<DocumentQueueItem | null>;
  translatedSegments: Ref<readonly string[]>;
  settledTranslations: Ref<readonly string[]>;
  translating: Ref<boolean>;
  isRichDocument: Ref<boolean>;
  isEpubDocument: Ref<boolean>;
  currentEpubChapter: Ref<{path: string; segmentOffset: number; segmentCount: number; source: string} | undefined>;
  epubChapters: Ref<ReadonlyArray<{path: string}>>;
  epubChapterIndex: Ref<number>;
  epubResolvedHtml: Ref<string | null>;
  isEpubAssetPending: () => boolean;
  getPendingEpubFragment: () => string;
  clearPendingEpubFragment: () => void;
  setPendingEpubFragment: (fragment: string) => void;
  getPendingRichLocateSegmentId: () => number | null;
  clearPendingRichLocateSegmentId: () => void;
  readerPage: Ref<number>;
  effectivePreviewMode: Ref<'source' | DocumentRenderMode>;
  richBilingualLayout: Ref<DocumentBilingualLayout>;
  richReadingTheme: Ref<DocumentReadingTheme>;
  richFontFamily: Ref<DocumentReadingFontFamily>;
  isDark: Ref<boolean>;
  articleSourceUrl: Ref<string | null | undefined>;
  richOutline: Ref<RichOutlineItem[]>;
  downloadNotice: Ref<string>;
  history: Parameters<typeof trackWebArticleReading>[2];
  applyRichReaderZoom: () => void;
  bindReaderZoomGestures: () => void;
  syncRichReadAlongSafePadding: (frameDoc: Document | null) => void;
  onFrameAttachReadAlong: (frameDoc: Document | null) => void;
  translateLegacy: (text: string) => string;
}

export function useDocumentRichPreview(options: UseDocumentRichPreviewOptions) {
  const richFrame = ref<HTMLIFrameElement | null>(null);
  const richFrameHtml = ref('');
  const activeRichHeadingIndex = ref(-1);
  let loadedRichDocument: Document | null = null;
  let stopArticleReading: (() => void) | undefined;
  let stopRichFrameListeners: (() => void) | undefined;
  let richPreviewTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingRichSegmentIds = new Set<number>();

  const richPreviewDocument = computed<ParsedDocument | null>(() => {
    const document = options.parsedDocument.value;
    if (!document) return null;
    if (document.binary?.kind === 'epub') {
      const chapter = options.currentEpubChapter.value;
      return chapter ? parseDocument('chapter.html', options.epubResolvedHtml.value ?? chapter.source) : null;
    }
    return ['html', 'markdown', 'txt', 'tex'].includes(document.format) ? document : null;
  });

  const richPaginated = computed(() =>
    options.isRichDocument.value
    && !options.isEpubDocument.value
    && (options.parsedDocument.value?.segments.length ?? 0) > RICH_PREVIEW_PAGINATION_THRESHOLD,
  );

  const richSegmentRange = computed(() => {
    if (!richPaginated.value) return undefined;
    const start = (options.readerPage.value - 1) * RICH_PREVIEW_PAGE_SIZE;
    return {start, end: start + RICH_PREVIEW_PAGE_SIZE};
  });

  function buildRichPreview(): string {
    const document = richPreviewDocument.value;
    if (!document) return '';
    const chapter = options.currentEpubChapter.value;
    const translations = toRaw(options.translatedSegments.value);
    const html = createDocumentPreviewHtml(
      document,
      chapter ? translations.slice(chapter.segmentOffset, chapter.segmentOffset + chapter.segmentCount) : translations,
      options.effectivePreviewMode.value,
      {
        bilingualLayout: options.richBilingualLayout.value,
        readingTheme: options.richReadingTheme.value,
        fontFamily: options.richFontFamily.value,
        ...(options.articleSourceUrl.value ? {allowRemoteImages: true} : {}),
        ...(richSegmentRange.value ? {segmentRange: richSegmentRange.value} : {}),
      },
    );
    return options.richReadingTheme.value === 'auto' && options.isDark.value ? html.replace(/<\/head\s*>/iu, `<style>
    :root { color-scheme: dark; --reader-bg: #202632; --reader-ink: #e8edf7; --reader-source: #c3cede; --reader-muted: #9aa7bd; --reader-surface: #272f3d; --reader-code-bg: #1a202b; --reader-border: #364154; --reader-accent: #ff8bad; --reader-pending: #2f3848; color: var(--reader-ink); background: var(--reader-bg); }
    html, body { background: var(--reader-bg); color: var(--reader-ink); }
    h1,h2,h3,h4,h5,h6,.reader-source,.reader-translation,.fluentread-translation,[data-fluent-read-document-translation="true"] { color: var(--reader-ink); }
    blockquote { color: var(--reader-muted); } a,.reader-link { color: var(--reader-accent); }
    pre,code,.document-security-note { color: var(--reader-ink); background: var(--reader-surface); border-color: var(--reader-border); }
    td,th { border-color: var(--reader-border); }
    body[data-translating] article[data-reader-mode="bilingual"] .reader-unit.is-pending::after { background: var(--reader-pending); }
  </style></head>`) : html;
  }

  function scrollRichFragment(fragment: string): void {
    const doc = richFrame.value?.contentDocument;
    if (!doc || !fragment) return;
    const target = doc.getElementById?.(fragment) ?? doc.getElementsByName?.(fragment)?.[0];
    target?.scrollIntoView?.({block: 'start', behavior: 'smooth'});
  }

  function scrollRichSegment(segmentId: number): void {
    const doc = richFrame.value?.contentDocument;
    if (!doc) return;
    const chapter = options.currentEpubChapter.value;
    const localId = chapter ? segmentId - chapter.segmentOffset : segmentId;
    doc.querySelector?.(`[data-segment-id="${localId}"]`)?.scrollIntoView?.({block: 'center', behavior: 'smooth'});
  }

  let lastSyncedFrameDoc: Document | null = null;
  let lastSyncedHtml = '';

  function refreshRichPreview(forceFull = false): void {
    clearTimeout(richPreviewTimer);
    richPreviewTimer = undefined;
    const doc = richPreviewDocument.value;
    if (!doc) return;
    if (!forceFull && pendingRichSegmentIds.size > 0) {
      const chapter = options.currentEpubChapter.value;
      const range = richSegmentRange.value;
      const rawTranslations = toRaw(options.translatedSegments.value);
      const updates: Array<{id: number; source?: string; translation: string}> = [];
      for (const globalId of pendingRichSegmentIds) {
        if (chapter) {
          if (globalId < chapter.segmentOffset || globalId >= chapter.segmentOffset + chapter.segmentCount) continue;
          const localId = globalId - chapter.segmentOffset;
          updates.push({id: localId, source: doc.segments[localId]?.source, translation: rawTranslations[globalId] || ''});
        } else {
          if (range && (globalId < range.start || globalId >= range.end)) continue;
          updates.push({id: globalId, source: doc.segments[globalId]?.source, translation: rawTranslations[globalId] || ''});
        }
      }
      pendingRichSegmentIds.clear();
      const format = options.parsedDocument.value?.format;
      if (updates.length === 0) {
        markRichPreviewBusy(richFrame.value, options.translating.value);
        return;
      }
      if (patchRichPreviewSegments(richFrame.value, updates, {
        mode: options.effectivePreviewMode.value,
        format: format === 'markdown' || format === 'txt' || format === 'html' || format === 'epub' ? format : undefined,
        ...(format === 'markdown' ? {renderInlineMarkdown: renderInlineMarkdownPreviewHtml} : {}),
      })) {
        markRichPreviewBusy(richFrame.value, options.translating.value);
        return;
      }
    }
    pendingRichSegmentIds.clear();
    const html = buildRichPreview();
    if (!syncRichPreview(richFrame.value, html)) {
      richFrameHtml.value = html;
      return;
    }
    lastSyncedFrameDoc = richFrame.value!.contentDocument;
    lastSyncedHtml = html;
    options.applyRichReaderZoom();
    markRichPreviewBusy(richFrame.value, options.translating.value);
    options.richOutline.value = collectRichOutline(richFrame.value);
    activeRichHeadingIndex.value = findActiveRichOutlineIndex(richFrame.value);
  }

  function scheduleRichPreview(): void {
    if (richPreviewTimer !== undefined || !richPreviewDocument.value) return;
    const delay = pendingRichSegmentIds.size > 0
      ? 100
      : Math.min(250, richPreviewInterval(richPreviewDocument.value.segments.length));
    richPreviewTimer = setTimeout(() => refreshRichPreview(false), delay);
  }

  function handleRichFrameLoad(): void {
    stopArticleReading?.();
    stopArticleReading = undefined;
    stopRichFrameListeners?.();
    stopRichFrameListeners = undefined;
    const frameDoc = richFrame.value?.contentDocument || null;
    loadedRichDocument = frameDoc;
    options.syncRichReadAlongSafePadding(frameDoc);
    options.onFrameAttachReadAlong(frameDoc);
    if (frameDoc && frameDoc === lastSyncedFrameDoc && lastSyncedHtml === richFrameHtml.value) {
      options.applyRichReaderZoom();
      markRichPreviewBusy(richFrame.value, options.translating.value);
      options.richOutline.value = collectRichOutline(richFrame.value);
      activeRichHeadingIndex.value = findActiveRichOutlineIndex(richFrame.value);
    } else {
      refreshRichPreview(true);
    }
    options.bindReaderZoomGestures();
    const frameWindow = richFrame.value?.contentWindow;
    const cleanups: Array<() => void> = [];
    if (frameWindow && typeof frameWindow.addEventListener === 'function') {
      let active = true;
      let scrollRaf = 0;
      let scrollTimer: ReturnType<typeof setTimeout> | undefined;
      const updateActiveHeading = () => {
        scrollRaf = 0;
        scrollTimer = undefined;
        if (!active) return;
        activeRichHeadingIndex.value = findActiveRichOutlineIndex(richFrame.value);
      };
      const onScroll = () => {
        if (scrollRaf || scrollTimer !== undefined) return;
        if (typeof requestAnimationFrame === 'function') scrollRaf = requestAnimationFrame(updateActiveHeading);
        else scrollTimer = setTimeout(updateActiveHeading, 16);
      };
      frameWindow.addEventListener('scroll', onScroll, {passive: true});
      cleanups.push(() => {
        active = false;
        frameWindow.removeEventListener('scroll', onScroll);
        if (scrollRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollRaf);
        if (scrollTimer !== undefined) clearTimeout(scrollTimer);
      });
    }
    if (options.isEpubDocument.value && frameDoc && typeof frameDoc.addEventListener === 'function') {
      const onEpubLinkClick = (event: Event) => {
        const target = (event.target as Element | null)?.closest?.('a[href]');
        if (!target) return;
        const href = target.getAttribute('href') || '';
        if (!href) return;
        if (href.startsWith('#')) {
          event.preventDefault();
          let decoded = href.slice(1);
          try {decoded = decodeURIComponent(decoded);} catch { /* 保留原始锚点片段。 */ }
          scrollRichFragment(decoded);
          return;
        }
        const chapter = options.currentEpubChapter.value;
        if (!chapter) return;
        const resolved = resolveEpubRelativeHref(chapter.path, href);
        if (!resolved) return;
        event.preventDefault();
        const targetIndex = options.epubChapters.value.findIndex(item => item.path === resolved.path || item.path.toLowerCase() === resolved.path.toLowerCase());
        if (targetIndex < 0) return;
        if (targetIndex === options.epubChapterIndex.value) {
          if (resolved.fragment) scrollRichFragment(resolved.fragment);
        } else {
          options.setPendingEpubFragment(resolved.fragment);
          options.epubChapterIndex.value = targetIndex;
        }
      };
      frameDoc.addEventListener('click', onEpubLinkClick);
      cleanups.push(() => frameDoc.removeEventListener('click', onEpubLinkClick));
    } else if (!options.isEpubDocument.value && !(options.articleSourceUrl.value && options.activeTask.value?.historyId) && frameDoc && typeof frameDoc.addEventListener === 'function') {
      const onRichLinkClick = (event: Event) => {
        const target = (event.target as Element | null)?.closest?.('a[href]');
        if (!target) return;
        const href = target.getAttribute('href') || '';
        if (!href) return;
        event.preventDefault();
        if (href.startsWith('#')) {
          let decoded = href.slice(1);
          try {decoded = decodeURIComponent(decoded);} catch { /* 保留原始锚点片段。 */ }
          scrollRichFragment(decoded);
          return;
        }
        const externalUrl = normalizeWebArticleUrl(href);
        if (externalUrl) {
          void browser.tabs.create({url: externalUrl}).catch(() => {options.downloadNotice.value = options.translateLegacy('无法打开原网页');});
        }
      };
      frameDoc.addEventListener('click', onRichLinkClick);
      cleanups.push(() => frameDoc.removeEventListener('click', onRichLinkClick));
    }
    if (cleanups.length) stopRichFrameListeners = () => cleanups.forEach(fn => fn());
    const pendingFragment = options.getPendingEpubFragment();
    if (pendingFragment) {
      if (!options.isEpubAssetPending()) options.clearPendingEpubFragment();
      scrollRichFragment(pendingFragment);
    }
    const locateId = options.getPendingRichLocateSegmentId();
    if (locateId !== null) {
      if (!options.isEpubAssetPending()) options.clearPendingRichLocateSegmentId();
      scrollRichSegment(locateId);
    }
    const id = options.activeTask.value?.historyId;
    if (options.articleSourceUrl.value && id && frameDoc) {
      stopArticleReading = trackWebArticleReading(frameDoc, id, options.history, url => {
        void browser.tabs.create({url}).catch(() => {options.downloadNotice.value = options.translateLegacy('无法打开原网页');});
      });
    }
  }

  function resetRichFrameState(): void {
    loadedRichDocument = null;
    stopArticleReading?.();
    stopArticleReading = undefined;
    stopRichFrameListeners?.();
    stopRichFrameListeners = undefined;
    activeRichHeadingIndex.value = -1;
  }

  function dispose(): void {
    resetRichFrameState();
    clearTimeout(richPreviewTimer);
    richPreviewTimer = undefined;
  }

  let richPreviewInitialized = false;
  watch([richPreviewDocument, richSegmentRange, options.isDark, options.richBilingualLayout, options.richReadingTheme, options.richFontFamily], () => {
    const nextHtml = buildRichPreview();
    if (richPreviewInitialized && nextHtml === richFrameHtml.value) return;
    richPreviewInitialized = true;
    clearTimeout(richPreviewTimer);
    richPreviewTimer = undefined;
    stopRichFrameListeners?.();
    stopRichFrameListeners = undefined;
    pendingRichSegmentIds.clear();
    options.richOutline.value = [];
    activeRichHeadingIndex.value = -1;
    richFrameHtml.value = nextHtml;
  }, {immediate: true});

  watch([options.effectivePreviewMode, options.translating], () => refreshRichPreview(true));
  watch(options.settledTranslations, () => {
    if (!options.translating.value) refreshRichPreview(true);
  });

  return {
    richFrame,
    richFrameHtml,
    activeRichHeadingIndex,
    richPreviewDocument,
    richPaginated,
    richSegmentRange,
    pendingRichSegmentIds,
    getLoadedRichDocument: () => loadedRichDocument,
    buildRichPreview,
    scrollRichFragment,
    scrollRichSegment,
    refreshRichPreview,
    scheduleRichPreview,
    handleRichFrameLoad,
    resetRichFrameState,
    dispose,
  };
}
