/**
 * @file src/features/vocabulary/content/scanner.ts
 * 文件职责：在阅读期间绘制收藏表达并协调动态网页、滚动、点击与失效清理。
 * 主要内容：按约 4ms 或工作检查点预算分帧扫描并取消旧工作，支持将遍历和 MutationObserver 严格限定在可选 scopeRoot 内以隔绝外部界面变更，完成后替换绘制；词条身份、表达与顺序未变时复用匹配索引，每次仍复制最新记录并重扫；复用文档公共规则，仅为缺失规则及命中 Shadow 根装样式，完整释放资源并保留宿主点击。
 * 模块边界：不访问数据库、配置或模型，不截获链接、输入或选区，不记录掌握状态；生命周期和卡片展示由内容挂载器注入。
 */
import {retainShadowRootEvents} from '@/src/platform/shadow-ui/pageBridgeCore';
import {createExpressionIndex, type ReencounterEntry} from '../domain/reencounter';
import {scanReadingExpressionsWork, type ReadingScan, type ReencounterOccurrence} from './readingText';
import css from '@/src/ui/styles/vocabulary-reencounter.css?inline';

export const REENCOUNTER_HIGHLIGHT = 'fluentread-vocabulary-reencounter';
type PaintWindow = Window & typeof globalThis & {Highlight?: new (...ranges: Range[]) => Set<Range>; CSS?: {highlights?: Map<string, Set<Range>>}};
export interface ReencounterScanner {
  setEntries: (entries: readonly ReencounterEntry[]) => void;
  refresh: () => void;
  dispose: () => void;
}

export interface ReencounterScannerOptions {
  scopeRoot?: Element;
}

export function installReencounterScanner(document: Document, callbacks: {
  changed: (occurrences: ReencounterOccurrence[]) => void;
  open: (occurrence: ReencounterOccurrence) => void;
}, options?: ReencounterScannerOptions): ReencounterScanner {
  const view = document.defaultView as PaintWindow;
  const registry = view.CSS?.highlights;
  const paint = view.Highlight && registry ? new view.Highlight() : undefined;
  const styles = new Map<Document | ShadowRoot, HTMLStyleElement>();
  const observers = new Map<Node, MutationObserver>();
  const primaryObserveRoot: Node = options?.scopeRoot ?? document;
  let entries: readonly ReencounterEntry[] = [];
  let index = createExpressionIndex([]);
  // 交替保存 id、term 的标量；命中回调可拿到条目对象，不能用那些可变对象判断索引是否仍有效。
  let indexedTerms: readonly string[] = [];
  const empty: ReencounterOccurrence[] = [];
  let occurrences = empty;
  const occurrencesByElement = new Map<Element, ReencounterOccurrence[]>();
  const directRootOccurrences = new Map<Document | ShadowRoot, ReencounterOccurrence[]>();
  let notifying = false;
  let timer: number | undefined;
  let frame: number | undefined;
  let work: Generator<undefined, ReadingScan> | undefined;
  let generation = 0;
  let disposed = false;
  const owned = (node: Node): boolean => {
    const element = node.nodeType === 1 ? node as Element : node.parentElement;
    return Boolean(element?.closest('[data-fr-reencounter-style],[data-fluent-read-ui],[id^="fluent-read-"]'));
  };
  const irrelevant = (node: Node): boolean => owned(node) || (node.nodeType === 1 && (node as Element).matches('script,style,link,meta'));
  function notify(): void {
    if (notifying) return;
    notifying = true;
    const delivered = new Set<ReencounterOccurrence[]>();
    try {
      // 重入只交付新状态；同一个空状态不会向写入者反复回声。
      while (!delivered.has(occurrences)) {
        const next = occurrences; delivered.add(next);
        try {callbacks.changed([...next]);} catch { /* 可选卡片失败不能阻断扫描和资源清理。 */ }
      }
    } finally {notifying = false;}
  }
  function clear(): void {
    paint?.clear();
    occurrences = empty;
    occurrencesByElement.clear();
    directRootOccurrences.clear();
    notify();
  }
  function cancelWork(): void {
    generation += 1;
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    frame = undefined;
    const pending = work; work = undefined;
    pending?.return({occurrences: empty, roots: [document]});
  }
  function schedule(): void {
    if (disposed) return;
    cancelWork();
    if (timer !== undefined) return;
    timer = view.setTimeout(scan, 180);
  }
  function observe(root: Node): void {
    if (observers.has(root)) return;
    const observer = new view.MutationObserver(records => {
      const relevant = records.filter(record => !irrelevant(record.target) && (record.type !== 'childList'
        || [...record.addedNodes, ...record.removedNodes].some(node => !irrelevant(node))));
      if (!relevant.length) return;
      if (relevant.some(record => record.type !== 'attributes')) clear();
      schedule();
    });
    observer.observe(root, {childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ['hidden', 'aria-hidden', 'contenteditable', 'translate', 'inert']});
    observers.set(root, observer);
  }
  const nestedScrollBaselines = new WeakMap<Element, {x: number; y: number; width: number; height: number}>();
  let lastScanScrollX = Number.NaN;
  let lastScanScrollY = Number.NaN;
  let lastScanWidth = Number.NaN;
  let lastScanHeight = Number.NaN;
  function readViewport() {
    return {
      x: view.scrollX ?? 0,
      y: view.scrollY ?? 0,
      width: view.innerWidth ?? 0,
      height: view.innerHeight ?? 0,
    };
  }
  function recordViewportBaseline(): void {
    const vp = readViewport();
    lastScanScrollX = vp.x;
    lastScanScrollY = vp.y;
    lastScanWidth = vp.width;
    lastScanHeight = vp.height;
  }
  function scan(): void {
    timer = undefined;
    if (disposed) return;
    recordViewportBaseline();
    work = scanReadingExpressionsWork(document, entries, index, observe, options?.scopeRoot);
    advance(generation);
  }
  function advance(owner: number): void {
    if (disposed || owner !== generation || !work) return;
    frame = undefined;
    const started = view.performance.now();
    for (let steps = 0; steps < 16_384; steps += 1) {
      const step = work.next();
      if (step.done) {work = undefined; commit(step.value); return;}
      if ((steps & 63) === 63 && view.performance.now() - started >= 4) break;
    }
    frame = view.requestAnimationFrame(() => advance(owner));
  }
  function commit(result: ReadingScan): void {
    paint?.clear();
    occurrences = result.occurrences.length ? result.occurrences : empty;
    occurrencesByElement.clear();
    directRootOccurrences.clear();
    for (const occurrence of occurrences) {
      const elements = new Set<Element>();
      let hasDirectRootRange = false;
      for (const range of occurrence.ranges) {
        const parent = range.startContainer.parentElement;
        if (parent) elements.add(parent);
        else hasDirectRootRange = true;
      }
      for (const element of elements) {
        const list = occurrencesByElement.get(element);
        if (list) list.push(occurrence);
        else occurrencesByElement.set(element, [occurrence]);
      }
      if (hasDirectRootRange) {
        const list = directRootOccurrences.get(occurrence.root);
        if (list) list.push(occurrence);
        else directRootOccurrences.set(occurrence.root, [occurrence]);
      }
    }
    const roots = new Set(result.roots);
    const observedRoots = new Set<Node>();
    for (const root of roots) observedRoots.add(root === document ? primaryObserveRoot : root);
    // 核对实际规则内容，不能因宿主恰好使用相同 id 就跳过必要绘制。
    const sharedRules = document.getElementById('fluent-read-page-styles')?.textContent?.includes(css);
    const paintedRoots = new Set<Document | ShadowRoot>();
    for (const occurrence of occurrences) paintedRoots.add(occurrence.root);
    for (const [root, observer] of observers) if (!observedRoots.has(root)) { observer.disconnect(); observers.delete(root); }
    for (const [root, style] of styles) if (!paintedRoots.has(root) || (root === document && sharedRules)) { style.remove(); styles.delete(root); }
    for (const root of roots) {
      if (paint && paintedRoots.has(root) && !(root === document && sharedRules) && !styles.has(root)) {
        const style = document.createElement('style');
        style.setAttribute('data-fr-reencounter-style', 'true'); style.textContent = css;
        (root.nodeType === 9 ? document.documentElement : root).appendChild(style);
        styles.set(root, style);
      }
      observe(root === document ? primaryObserveRoot : root);
    }
    if (paint) {
      for (const occurrence of occurrences) for (const range of occurrence.ranges) paint.add(range);
      registry!.set(REENCOUNTER_HIGHLIGHT, paint);
    }
    notify();
  }
  function matchClickedOccurrence(
    list: readonly ReencounterOccurrence[] | undefined,
    root: Node,
    clientX: number,
    clientY: number,
  ): ReencounterOccurrence | undefined {
    if (!list) return undefined;
    return list.find(occurrence => occurrence.root === root && occurrence.ranges.some(range => {
      if (!range.startContainer.isConnected) return false;
      for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0
        && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) return true;
      return false;
    }));
  }
  const REENCOUNTER_CLICK_EXCLUDED_SELECTOR = [
    'a', 'button', 'summary', 'label', 'input', 'textarea', 'select', 'video', 'audio',
    '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="searchbox"]',
    '[role="combobox"]', '[role="spinbutton"]', '[role="tab"]', '[role="checkbox"]',
    '[role="menuitem"]', '[role="option"]', '[role="switch"]', '[role="treeitem"]',
    '[contenteditable]:not([contenteditable="false"])',
  ].join(',');
  function click(event: MouseEvent): void {
    if (event.defaultPrevented || event.button !== 0 || event.detail > 1
      || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
      || document.getSelection()?.isCollapsed === false) return;
    const target = event.composedPath().find(node => node instanceof view.Element) as Element | undefined;
    if (!target || owned(target) || target.closest(REENCOUNTER_CLICK_EXCLUDED_SELECTOR)) return;
    const root = target.getRootNode();
    // 优先按命中元素 O(1) 定位局部高亮，避免每次点击对整页至多 300 个 Range 触发同步 getClientRects 回流。
    const hit = matchClickedOccurrence(occurrencesByElement.get(target), root, event.clientX, event.clientY)
      ?? matchClickedOccurrence(directRootOccurrences.get(root as Document | ShadowRoot), root, event.clientX, event.clientY);
    if (hit) {try {callbacks.open(hit);} catch { /* 保留宿主点击交付。 */ }}
  }
  function onScroll(event: Event): void {
    if (!entries.length) return;
    const target = event.target;
    const isDocumentScroll = target === document || target === document.documentElement || target === document.body;
    if (target instanceof view.Element && !isDocumentScroll &&
      (owned(target) || target.matches('textarea,input,select,pre,code,[contenteditable]:not([contenteditable="false"])'))) {
      return;
    }
    if (isDocumentScroll && !work && timer === undefined && Number.isFinite(lastScanScrollY)) {
      const vp = readViewport();
      const thresholdY = Math.max(80, vp.height * 0.25);
      const thresholdX = Math.max(80, vp.width * 0.25);
      if (vp.width === lastScanWidth && vp.height === lastScanHeight
        && Math.abs(vp.y - lastScanScrollY) < thresholdY
        && Math.abs(vp.x - lastScanScrollX) < thresholdX) {
        return;
      }
    }
    if (target instanceof view.Element && !isDocumentScroll) {
      const current = {x: target.scrollLeft, y: target.scrollTop, width: target.clientWidth, height: target.clientHeight};
      const previous = nestedScrollBaselines.get(target);
      const thresholdY = Math.max(80, current.height * 0.25);
      const thresholdX = Math.max(80, current.width * 0.25);
      if (previous && previous.width === current.width && previous.height === current.height
        && Math.abs(current.y - previous.y) < thresholdY
        && Math.abs(current.x - previous.x) < thresholdX) {
        return;
      }
      nestedScrollBaselines.set(target, current);
    }
    schedule();
  }
  document.addEventListener('click', click);
  document.addEventListener('scroll', onScroll, {capture: true, passive: true});
  document.addEventListener('fluentread-route-change', schedule);
  const releaseShadowRootEvents = retainShadowRootEvents(document);
  document.addEventListener('fluentread-open-shadow-root', schedule, true);
  view.addEventListener('resize', schedule, {passive: true});
  // 无条目时也观察正文，随后收藏变更通过 setEntries 更新同一实例。
  observe(primaryObserveRoot);
  return {
    setEntries(next) {
      if (disposed) return;
      cancelWork();
      entries = next.map(entry => ({...entry}));
      const sameTerms = indexedTerms.length === entries.length * 2 && entries.every((entry, offset) =>
        indexedTerms[offset * 2] === entry.id && indexedTerms[offset * 2 + 1] === entry.term);
      if (!sameTerms) {
        index = createExpressionIndex(entries);
        const terms: string[] = [];
        for (const entry of entries) terms.push(entry.id, entry.term);
        indexedTerms = terms;
      }
      clear(); schedule();
    },
    refresh: schedule,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer !== undefined) view.clearTimeout(timer);
      timer = undefined;
      cancelWork();
      for (const observer of observers.values()) observer.disconnect();
      observers.clear();
      for (const style of styles.values()) style.remove();
      styles.clear();
      if (paint && registry?.get(REENCOUNTER_HIGHLIGHT) === paint) registry.delete(REENCOUNTER_HIGHLIGHT);
      document.removeEventListener('click', click);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('fluentread-route-change', schedule);
      document.removeEventListener('fluentread-open-shadow-root', schedule, true);
      releaseShadowRootEvents();
      view.removeEventListener('resize', schedule);
      entries = []; indexedTerms = []; index = createExpressionIndex([]);
      clear();
    },
  };
}
