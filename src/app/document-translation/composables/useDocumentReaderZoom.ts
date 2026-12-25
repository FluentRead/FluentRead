/**
 * @file src/app/document-translation/composables/useDocumentReaderZoom.ts
 * 文件职责：管理非 PDF 文档阅读器（富文本 iframe 与原生表格/DOCX/字幕）的缩放倍率、指针锚点保持、手势绑定与聚焦。
 * 主要内容：导出 useDocumentReaderZoom composable，提供 applyRichReaderZoom、clearReaderZoomGestures、setReaderScale、resetReaderZoom、stepReaderZoom、bindReaderZoomGestures 与 focusNativeReader。
 * 模块边界：不直接解析文档或改变翻译状态，仅读写传入的 readerScale ref 及当前阅读视口 DOM/手势监听器。
 */
import {nextTick, type Ref} from 'vue';
import {installDocumentZoomGestures, type ParsedDocument} from '@/src/app/document-translation';

type ReaderZoomPoint = {clientX: number; clientY: number};
type ReaderZoomSurface = {
  content: HTMLElement;
  viewport: HTMLElement;
  xScroller: HTMLElement;
  yScroller: HTMLElement;
  document: Document;
  frame: boolean;
};

export interface UseDocumentReaderZoomOptions {
  parsedDocument: Ref<ParsedDocument | null>;
  isPdfDocument: Ref<boolean>;
  isRichDocument: Ref<boolean>;
  readerTab: Ref<'read' | 'edit'>;
  readerScale: Ref<number>;
  readingContent: Ref<HTMLElement | null>;
  richFrame: Ref<HTMLIFrameElement | null>;
  getLoadedRichDocument: () => Document | null;
}

export function useDocumentReaderZoom(options: UseDocumentReaderZoomOptions) {
  let readerZoomDisposer: (() => void) | undefined;
  let readerZoomRevision = 0;

  function applyRichReaderZoom(): void {
    options.richFrame.value?.contentDocument?.body?.style.setProperty('zoom', String(options.readerScale.value));
  }

  function nativeReaderScroller(content: HTMLElement, axis: 'x' | 'y'): HTMLElement {
    const viewport = options.readingContent.value!;
    for (let element = content.parentElement; element && viewport.contains(element); element = element.parentElement) {
      const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
      const overflow = axis === 'x' ? style?.overflowX : style?.overflowY;
      const overflows = axis === 'x'
        ? element.scrollWidth > element.clientWidth + 1
        : element.scrollHeight > element.clientHeight + 1;
      if (overflows && (element === viewport || overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay')) return element;
      if (element === viewport) break;
    }
    return viewport;
  }

  function readerZoomSurface(): ReaderZoomSurface | null {
    if (options.isRichDocument.value) {
      const doc = options.richFrame.value?.contentDocument;
      const scroller = doc?.scrollingElement as HTMLElement | null;
      return doc?.body && scroller ? {content: doc.body, viewport: scroller, xScroller: scroller, yScroller: scroller, document: doc, frame: true} : null;
    }
    const viewport = options.readingContent.value;
    const content = viewport?.querySelector?.<HTMLElement>('.docx-page,[data-native-zoom-content]');
    if (!viewport || !content) return null;
    return {
      content,
      viewport,
      xScroller: nativeReaderScroller(content, 'x'),
      yScroller: nativeReaderScroller(content, 'y'),
      document: content.ownerDocument,
      frame: false,
    };
  }

  function clearReaderZoomGestures(): void {
    readerZoomRevision += 1;
    readerZoomDisposer?.();
    readerZoomDisposer = undefined;
  }

  function setReaderScale(value: number, point?: ReaderZoomPoint): void {
    if (!options.parsedDocument.value || options.isPdfDocument.value || options.readerTab.value !== 'read' || !Number.isFinite(value)) return;
    const next = Math.round(Math.min(3, Math.max(0.5, value)) * 10000) / 10000;
    if (next === options.readerScale.value) return;
    const surface = readerZoomSurface();
    let anchor: {element: Element; x: number; y: number; point: ReaderZoomPoint} | undefined;
    if (surface && typeof surface.content.getBoundingClientRect === 'function') {
      const viewport = surface.frame
        ? {left: 0, top: 0, width: surface.viewport.clientWidth, height: surface.viewport.clientHeight}
        : surface.viewport.getBoundingClientRect();
      const position = point || {clientX: viewport.left + viewport.width / 2, clientY: viewport.top + viewport.height / 2};
      const hit = surface.document.elementFromPoint?.(position.clientX, position.clientY);
      const unit = hit?.closest('p,h1,h2,h3,h4,h5,h6,img,pre,td,th,[data-reader-unit],.json-table-row,.docx-paragraph') || surface.content;
      const element = surface.content.contains(unit) ? unit : surface.content;
      const rect = element.getBoundingClientRect();
      if (rect.width && rect.height) {
        anchor = {element, point: position, x: (position.clientX - rect.left) / rect.width, y: (position.clientY - rect.top) / rect.height};
      }
    }
    options.readerScale.value = next;
    applyRichReaderZoom();
    const revision = ++readerZoomRevision;
    void nextTick().then(() => {
      if (revision !== readerZoomRevision || !surface || !anchor || !anchor.element.isConnected || options.readerTab.value !== 'read') return;
      const rect = anchor.element.getBoundingClientRect();
      const xScroller = surface.frame ? surface.xScroller : nativeReaderScroller(surface.content, 'x');
      const yScroller = surface.frame ? surface.yScroller : nativeReaderScroller(surface.content, 'y');
      xScroller.scrollLeft += rect.left + rect.width * anchor.x - anchor.point.clientX;
      yScroller.scrollTop += rect.top + rect.height * anchor.y - anchor.point.clientY;
    });
  }

  function resetReaderZoom(): void {
    bindReaderZoomGestures();
    setReaderScale(1);
  }

  function stepReaderZoom(direction: 1 | -1): void {
    const steps = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
    const next = direction > 0
      ? steps.find(value => value > options.readerScale.value + 0.001)
      : steps.reverse().find(value => value < options.readerScale.value - 0.001);
    if (next !== undefined) {
      bindReaderZoomGestures();
      setReaderScale(next);
    }
  }

  function bindReaderZoomGestures(): void {
    clearReaderZoomGestures();
    if (!options.parsedDocument.value || options.isPdfDocument.value || options.readerTab.value !== 'read') return;
    const loadedRichDocument = options.getLoadedRichDocument();
    const target = options.isRichDocument.value
      ? (loadedRichDocument === options.richFrame.value?.contentDocument ? loadedRichDocument?.documentElement : null)
      : options.readingContent.value;
    if (!target?.ownerDocument) return;
    readerZoomDisposer = installDocumentZoomGestures(target, {
      getScale: () => options.readerScale.value,
      setScale: setReaderScale,
      minScale: 0.5,
      maxScale: 3,
      reset: resetReaderZoom,
    });
  }

  function focusNativeReader(event: PointerEvent): void {
    if (options.isRichDocument.value || options.isPdfDocument.value || options.readerTab.value !== 'read') return;
    const target = event.composedPath().find(node => (node as Node)?.nodeType === 1) as Element | undefined;
    if (target?.closest('button,a,input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[data-fluent-read-ui]')) return;
    options.readingContent.value?.focus?.({preventScroll: true});
  }

  return {
    applyRichReaderZoom,
    clearReaderZoomGestures,
    setReaderScale,
    resetReaderZoom,
    stepReaderZoom,
    bindReaderZoomGestures,
    focusNativeReader,
  };
}
