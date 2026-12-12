/**
 * @file src/features/vocabulary/content/readingText.ts
 * 文件职责：只读收集网页与开放 Shadow DOM 的可读正文，将收藏命中转为原生文字范围。
 * 主要内容：以可关闭的工作迭代器按可选 scopeRoot（默认 document.body，未挂载时立即短路）收集正文、外提视口高度并按需匹配，用二分定位相交文本段；保留块、换行、Shadow 与保护边界，空索引不读取页面，几何在首个有效矩形停止。
 * 模块边界：不包裹或替换原文，不注册监听、不调用模型、不持久化遇见；调用方拥有范围、绘制样式与观察器生命周期。
 */
import {iterateExpressionMatches, matchExpressions, reencounterSentence, type ExpressionIndex, type ExpressionMatch, type ReencounterEntry} from '../domain/reencounter';

interface TextRun {node: Text; start: number; end: number}
interface TextGroup {text: string; runs: TextRun[]; root: Document | ShadowRoot}
interface ReadingFrame {next: Node | null; assigned?: Node[]; offset: number; endGroup: boolean; root: Document | ShadowRoot}
export interface ReencounterOccurrence {entry: ReencounterEntry; sentence: string; ranges: Range[]; root: Document | ShadowRoot}
export interface ReadingScan {occurrences: ReencounterOccurrence[]; roots: Array<Document | ShadowRoot>}
const excluded = 'script,style,noscript,template,textarea,input,select,button,a,[role="button"],[role="link"],[role="textbox"],pre,code,kbd,svg,math,mjx-container,.katex,[hidden],[inert],[aria-hidden="true"],[translate="no"],[contenteditable]:not([contenteditable="false"]),[data-fr-translation-owned="true"],[data-fluent-read-ui],[id^="fluent-read-"]';
const blocks = /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BODY|DD|DETAILS|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|SECTION|TABLE|TD|TH|TR|UL)$/u;

function* collectReadingGroupsWork(document: Document, onRoot?: (root: ShadowRoot) => void, scopeRoot?: Element): Generator<undefined, {groups: TextGroup[]; roots: Array<Document | ShadowRoot>}> {
  const groups: TextGroup[] = [];
  if (scopeRoot && !scopeRoot.isConnected) return {groups, roots: [document]};
  const rawRoot = scopeRoot?.getRootNode();
  const initialRoot: Document | ShadowRoot = rawRoot?.nodeType === 11 ? rawRoot as ShadowRoot : document;
  const roots: Array<Document | ShadowRoot> = [initialRoot];
  const view = document.defaultView!;
  const height = view.innerHeight;
  const rootElement = scopeRoot ?? document.body;
  let current: TextGroup | undefined;
  // 每层只保留下一个兄弟游标，不复制整层 childNodes，也不使用 JS 调用栈。
  const stack: ReadingFrame[] = rootElement ? [{next: rootElement, offset: 0, endGroup: false, root: initialRoot}] : [];
  while (stack.length) {
    yield undefined;
    const frame = stack[stack.length - 1];
    const node = frame.next;
    if (!node) {
      stack.pop();
      if (frame.endGroup) current = undefined;
      continue;
    }
    frame.next = frame.assigned ? frame.assigned[++frame.offset] ?? null : stack.length === 1 ? null : node.nextSibling;
    if (node.nodeType === 3) {
      const text = (node as Text).data;
      if (!text) continue;
      const root = frame.assigned ? (node.getRootNode() as Document | ShadowRoot) : frame.root;
      if (current?.root !== root) current = undefined;
      if (!current) { current = {text: '', runs: [], root}; groups.push(current); }
      const start = current.text.length;
      current.text += text;
      current.runs.push({node: node as Text, start, end: current.text.length});
      continue;
    }
    if (node.nodeType !== 1) continue;
    const element = node as HTMLElement;
    if (element.matches(excluded)) { current = undefined; continue; }
    const blockTag = blocks.test(element.tagName);
    if (blockTag && element !== rootElement) {
      const box = element.getBoundingClientRect();
      if (box.bottom < -height || box.top > height * 2) { current = undefined; continue; }
    }
    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') { current = undefined; continue; }
    const block = blockTag || !['inline', 'contents', 'inline-block', 'inline-flex', 'inline-grid'].includes(style.display);
    if (block || element.tagName === 'BR') current = undefined;
    const shadow = element.shadowRoot;
    let next: Node | null = element.firstChild;
    let assigned: Node[] | undefined;
    const childRoot = shadow ?? (frame.assigned ? (element.getRootNode() as Document | ShadowRoot) : frame.root);
    if (shadow) {
      current = undefined; roots.push(shadow); next = shadow.firstChild;
      onRoot?.(shadow);
    } else if (element.tagName === 'SLOT' && (element as HTMLSlotElement).assignedNodes) {
      const projected = (element as HTMLSlotElement).assignedNodes({flatten: true});
      if (projected.length) {assigned = projected; next = assigned[0];}
    }
    stack.push({next, assigned, offset: 0, endGroup: block || Boolean(shadow), root: childRoot});
  }
  return {groups, roots};
}

const NON_ASCII_PATTERN = /[^\x00-\x7f]/;
const ASCII_SYNC_GROUP_LIMIT = 4096;

/** 每个检查点允许调用方让出执行权；结果全部完成后才交付，关闭迭代器会释放未绘制的分组与范围。 */
export function* scanReadingExpressionsWork(document: Document, entries: readonly ReencounterEntry[], index: ExpressionIndex, onRoot?: (root: ShadowRoot) => void, scopeRoot?: Element): Generator<undefined, ReadingScan> {
  if (!entries.length || index.nodes.length === 1) return {occurrences: [], roots: [document]};
  const {groups, roots} = yield* collectReadingGroupsWork(document, onRoot, scopeRoot);
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const occurrences: ReencounterOccurrence[] = [];
  const height = document.defaultView!.innerHeight;
  for (const group of groups) {
    // 纯 ASCII 段落（<=4 KiB）直接走无生成器、无正则的扁平环形缓冲快路径，避免逐字符对象分配与生成器调度开销。
    const source: Iterable<ExpressionMatch | undefined> = group.text.length <= ASCII_SYNC_GROUP_LIMIT && !NON_ASCII_PATTERN.test(group.text)
      ? matchExpressions(group.text, index, Infinity)
      : iterateExpressionMatches(group.text, index);
    yield undefined;
    for (const match of source) {
      yield undefined;
      if (!match) continue;
      const ranges: Range[] = [];
      let low = 0; let high = group.runs.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (group.runs[middle].end <= match.start) low = middle + 1; else high = middle;
      }
      for (let cursor = low; cursor < group.runs.length && group.runs[cursor].start < match.end; cursor += 1) {
        yield undefined;
        const run = group.runs[cursor];
        const start = Math.max(match.start, run.start);
        const end = Math.min(match.end, run.end);
        const range = document.createRange();
        range.setStart(run.node, start - run.start); range.setEnd(run.node, end - run.start);
        ranges.push(range);
      }
      let visible = false;
      for (const range of ranges) {
        for (const rect of range.getClientRects()) {
          yield undefined;
          if (rect.height > 0 && rect.width > 0 && rect.bottom >= -height && rect.top <= height * 2) {visible = true; break;}
        }
        if (visible) break;
      }
      if (!visible) continue;
      occurrences.push({entry: byId.get(match.entryId)!, sentence: reencounterSentence(group.text, match.start, match.end), ranges, root: group.root});
      if (occurrences.length >= 300) break;
    }
    if (occurrences.length >= 300) break;
  }
  return {occurrences, roots};
}
