/**
 * @file src/features/full-page-translation/content/sentenceHighlight.ts
 * 文件职责：在双语段落中定位鼠标下的句子，并同步绘制原文和译文的文字范围。
 * 主要内容：分帧收集文字和不可拆分的行内公式，保留原始偏移；以真实范围和公式位置定位原译句子，较长段落沿用光标索引；离开、选择、滚动、节点变化和卸载时释放范围和公式绘制标记。
 * 模块边界：仅消费 state 登记、renderer 创建的双语容器，不拆分宿主文本或公式、不更改排版、不调用 provider；旧浏览器缺少绘制能力时安全停用。
 */
import {findTextPointAtPoint} from '@/src/core/translation/dom';
import {alignBilingualSentences, type SentenceSpan} from '@/src/core/translation/sentenceAlignment';
import {allMutationNodesMatch} from './mutationObservation';
import {getTranslationState, hasActiveTranslations} from './state';

export const BILINGUAL_HIGHLIGHT_NAME = 'fluentread-bilingual-sentence';
const formulaAttribute = 'data-fr-bilingual-sentence-formula';
const wrapperSelector = '.fluent-read-bilingual-content[data-fr-translation-owned="true"]';
const formulaSelector = 'math, mjx-container, .katex';
const excludedSelector = 'script, style, textarea, input, select, button, svg, math[display="block" i], mjx-container[display="true" i], .katex-display, [hidden], [aria-hidden="true"], [translate="no" i]:not(html, body), [contenteditable]:not([contenteditable="false"]), [data-fr-translation-owned="true"]';
// 文字范围较少时直接检查矩形，省去建立索引和额外的浏览器光标查询。
const minRangesForCaretLookup = 16;
interface TextRun {node: Text | Element; start: number; end: number}
interface TextMap {text: string; runs: TextRun[]}
interface Pair {source: Range[]; translation: Range[]; formulas: Element[]}
interface IndexedRange {range: Range; pair: Pair}
type HighlightView = Window & typeof globalThis & {
    Highlight?: new (...ranges: Range[]) => Set<Range>;
    CSS?: {highlights?: Map<string, Set<Range>>};
};

function textCollector(root: Element, maxLength: number): () => TextMap | null | undefined {
    const chunks: string[] = [];
    const runs: TextRun[] = [];
    const siblings: Node[] = [];
    const preservesLineBreaks = new WeakSet<Element>();
    let length = 0;
    let next: Node | undefined = root;
    return () => {
        const started = performance.now();
        // 深层和稀疏段落仍完整收集；每帧限制节点数与时间，不能仅靠末尾字符检查。
        for (let steps = 0; next && steps < 16_384; steps++) {
            if (steps && steps % 64 === 0 && performance.now() - started >= 4) break;
            const node: Node = next;
            if (node !== root && node.nextSibling) siblings.push(node.nextSibling);
            next = siblings.pop();
            let text = '';
            let run: Text | Element | undefined;
            if (node.nodeType === 3) {
                run = node as Text;
                text = run.data;
                // 折叠的源码换行不构成句界；等长替换保证分句偏移仍对应原始 DOM Range。
                if (!preservesLineBreaks.has(node.parentElement!)) text = text.replace(/[\r\n]/gu, ' ');
            } else if (node.nodeType === 1) {
                const element = node as Element;
                if (element !== root && element.matches(excludedSelector)) continue;
                const style = root.ownerDocument.defaultView!.getComputedStyle(element);
                if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue;
                if (element.matches(formulaSelector)) {
                    if (/^block(?:\s|$)/u.test(style.display)) continue;
                    // 公式占一个逻辑字符。内部标点和隐藏的渲染副本不参与分句。
                    text = '\uFFFC';
                    run = element;
                } else if (element.tagName === 'BR') text = '\n';
                else if (element.firstChild) {
                    const collapse = style.whiteSpaceCollapse;
                    if (collapse ? /^(?:preserve|preserve-breaks|break-spaces)$/u.test(collapse)
                        : /^(?:pre|pre-wrap|pre-line|break-spaces)$/u.test(style.whiteSpace)) {
                        preservesLineBreaks.add(element);
                    }
                    if (next) siblings.push(next);
                    next = element.firstChild;
                }
            }
            if (!text) continue;
            if (text.length > maxLength - length) return null;
            if (run) runs.push({node: run, start: length, end: length + text.length});
            chunks.push(text);
            length += text.length;
        }
        return next ? undefined : {text: chunks.join(''), runs};
    };
}

function rangesFor(map: TextMap, span: SentenceSpan, formulas: Element[]): Range[] {
    const ranges: Range[] = [];
    let first = 0;
    let last = map.runs.length;
    while (first < last) {
        const middle = (first + last) >>> 1;
        if (map.runs[middle].end <= span.start) first = middle + 1;
        else last = middle;
    }
    for (let index = first; index < map.runs.length && map.runs[index].start < span.end; index++) {
        const run = map.runs[index];
        if (run.node.nodeType === 1) {
            formulas.push(run.node as Element);
            continue;
        }
        const start = Math.max(span.start, run.start);
        const end = Math.min(span.end, run.end);
        const range = run.node.ownerDocument.createRange();
        range.setStart(run.node, start - run.start);
        range.setEnd(run.node, end - run.start);
        ranges.push(range);
    }
    return ranges;
}

/** 同一 Text 节点内的范围按句序递增，可用光标偏移二分定位。 */
function indexRanges(pairs: Pair[]): Map<Node, IndexedRange[]> {
    const index = new Map<Node, IndexedRange[]>();
    for (const pair of pairs) {
        for (const range of [...pair.source, ...pair.translation]) {
            const node = range.startContainer;
            const entries = index.get(node);
            if (entries) entries.push({range, pair});
            else index.set(node, [{range, pair}]);
        }
    }
    return index;
}

function containsPoint(subject: Range | Element, x: number, y: number): boolean {
    for (const rect of subject.getClientRects()) {
        if (rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.right &&
            y >= rect.top && y <= rect.bottom) return true;
    }
    return false;
}

/**
 * 多行换行的句子在上下行字形盒之间存在 CSS line-height 留白；仅当指针位于同一侧
 * （原文或译文）两行真实文字盒之间且水平落在某行文字范围内时，归属到垂直距离最近的一行，
 * 避免跨行移动时闪烁，同时绝不越界高亮行外空白或原译文块之间的间距。
 */
function pairInInterLineGap(pairs: readonly Pair[], inTranslation: boolean, x: number, y: number): Pair | undefined {
    let hasLineAbove = false;
    let hasLineBelow = false;
    let nearestPair: Pair | undefined;
    let nearestDistance = Infinity;
    for (const pair of pairs) {
        const ranges = inTranslation ? pair.translation : pair.source;
        for (const range of ranges) {
            for (const rect of range.getClientRects()) {
                if (rect.width <= 0 || rect.height <= 0) continue;
                if (rect.bottom <= y) hasLineAbove = true;
                if (rect.top >= y) hasLineBelow = true;
                if (x < rect.left || x > rect.right) continue;
                const distance = y < rect.top ? rect.top - y : y - rect.bottom;
                if (distance <= rect.height && distance < nearestDistance) {
                    nearestDistance = distance;
                    nearestPair = pair;
                }
            }
        }
    }
    return hasLineAbove && hasLineBelow ? nearestPair : undefined;
}

/** MathJax/KaTeX 的可视子树和无障碍副本命中同一外层公式。 */
function formulaForHit(target: Element): Element | null {
    let formula = target.closest(formulaSelector);
    while (formula) {
        const outer = formula.parentElement?.closest(formulaSelector);
        if (!outer) break;
        formula = outer;
    }
    return formula;
}

function pairAtCaret(index: ReadonlyMap<Node, IndexedRange[]>, hit: Element, x: number, y: number): Pair | undefined {
    const point = findTextPointAtPoint(hit.getRootNode() as Document | ShadowRoot, x, y);
    if (!point || !hit.contains(point.node)) return;
    const entries = index.get(point.node);
    if (!entries) return;
    let first = 0;
    let last = entries.length;
    while (first < last) {
        const middle = (first + last) >>> 1;
        if (entries[middle].range.endOffset < point.offset) first = middle + 1;
        else last = middle;
    }
    for (let i = first; i < entries.length && entries[i].range.startOffset <= point.offset; i++) {
        const {range, pair} = entries[i];
        // 光标会吸附到字符边缘或行尾，仍以当前绘制矩形为准。
        if (containsPoint(range, x, y)) return pair;
    }
}

/** 只认真实状态持有的直属工件；DOM 上复制的公开标记不能建立翻译所有权。 */
function ownedBilingualContent(owner: Element): HTMLElement | undefined {
    const state = getTranslationState(owner as HTMLElement);
    if (!state || state.phase !== 'translated' || state.mode !== 'bilingual' || state.kind !== 'content') return;
    const wrapper = state.bilingualContent;
    return wrapper?.parentElement === owner && wrapper.matches(wrapperSelector) ? wrapper : undefined;
}

function ownerFor(target: Element): {owner: Element; wrapper: HTMLElement} | null {
    const translation = target.closest(wrapperSelector);
    if (translation) {
        const owner = translation.parentElement;
        if (!owner || ownedBilingualContent(owner) !== translation) return null;
        return {owner, wrapper: translation as HTMLElement};
    }
    if (target.closest(excludedSelector)) return null;
    for (let owner: Element | null = target; owner; owner = owner.parentElement) {
        const wrapper = ownedBilingualContent(owner);
        if (wrapper) return {owner, wrapper};
    }
    return null;
}

function isOwnUiOverlayNode(node: Node): boolean {
    return node.nodeType === 1 &&
        (node as Element).getAttribute('data-fluent-read-ui') === 'true' &&
        (node as Element).getAttribute('data-fr-translation-owned') === 'true';
}

export function installBilingualSentenceHighlight(document: Document): () => void {
    const view = document.defaultView as HighlightView | null;
    const registry = view?.CSS?.highlights;
    if (!view?.Highlight || !registry) return () => undefined;
    const paint = new view.Highlight();
    let owner: Element | null = null;
    let ownerWrapper: HTMLElement | null = null;
    let installed = true;
    let pairs: Pair[] = [];
    let indexedRanges: Map<Node, IndexedRange[]> | undefined;
    let indexedFormulas: Map<Element, Pair> | undefined;
    let collecting: {wrapper: Element; source: () => TextMap | null | undefined; sourceMap?: TextMap;
        translation?: () => TextMap | null | undefined} | undefined;
    let active: Pair | undefined;
    let pending: {event: PointerEvent; target: Element | null} | null = null;
    let frame: number | null = null;
    const ownerAncestors = new Set<Node>();
    const shouldClearForMutation = (record: MutationRecord): boolean => {
        if (record.attributeName === formulaAttribute) return false;
        if (record.type === 'childList' && allMutationNodesMatch(record, isOwnUiOverlayNode)) return false;
        if (owner!.contains(record.target)) return true;
        if (!ownerAncestors.has(record.target)) return false;
        if (record.type === 'attributes') return true;
        for (const node of record.removedNodes) {
            if (ownerAncestors.has(node)) return true;
        }
        return false;
    };
    const observer = new view.MutationObserver(records => {
        if (owner && (!owner.isConnected || records.some(shouldClearForMutation))) clear();
    });
    function unpaint(): void {
        paint.clear();
        for (const formula of active?.formulas ?? []) formula.removeAttribute(formulaAttribute);
        active = undefined;
    }
    function clear(): void {
        observer.disconnect();
        unpaint();
        owner = null;
        ownerWrapper = null;
        ownerAncestors.clear();
        pairs = [];
        indexedRanges = undefined;
        indexedFormulas = undefined;
        collecting = undefined;
        pending = null;
        if (frame !== null) view!.cancelAnimationFrame(frame);
        frame = null;
    }
    const flush = (): void => {
        frame = null;
        const point = pending;
        if (!point || point.event.buttons || document.getSelection()?.isCollapsed === false) return clear();
        const {event, target: hit} = point;
        const formula = hit && formulaForHit(hit);
        const next = hit && ownerFor(formula ?? hit);
        if (!hit || !next?.owner.isConnected) return clear();
        if (next.owner !== owner || next.wrapper !== ownerWrapper) {
            clear();
            owner = next.owner;
            ownerWrapper = next.wrapper;
            const wrappers = Array.from(owner.children).filter(child => child.matches(wrapperSelector));
            if (wrappers.length !== 1) return clear();
            collecting = {wrapper: ownerWrapper, source: textCollector(owner, 100_000)};
            pending = point;
            // 仅观察当前段落子树（带属性过滤）与祖先链自身结构/显隐属性，避免整文档无过滤 subtree 唤醒。
            const ownerOptions: MutationObserverInit = {
                subtree: true, childList: true, characterData: true, attributes: true,
                attributeFilter: ['style', 'class', 'hidden', 'inert', 'aria-hidden', 'translate', 'contenteditable', 'data-fr-translation-owned'],
            };
            const ancestorOptions: MutationObserverInit = {
                childList: true, attributes: true,
                attributeFilter: ['style', 'class', 'hidden', 'inert', 'aria-hidden', 'translate'],
            };
            ownerAncestors.add(owner);
            observer.observe(owner, ownerOptions);
            let ancestor: Node | null = owner.parentNode;
            while (ancestor) {
                ownerAncestors.add(ancestor);
                observer.observe(ancestor, ancestor.nodeType === 1 ? ancestorOptions : {childList: true});
                ancestor = ancestor.parentNode ?? (ancestor.nodeType === 11 ? (ancestor as ShadowRoot).host : null);
            }
        }
        if (collecting) {
            const source = collecting.sourceMap ?? collecting.source();
            if (source === undefined) {frame = view.requestAnimationFrame(flush); return;}
            if (source) {
                collecting.sourceMap = source;
                collecting.translation ??= textCollector(collecting.wrapper, 100_000 - source.text.length);
                const translation = collecting.translation();
                if (translation === undefined) {frame = view.requestAnimationFrame(flush); return;}
                if (translation) {
                    pairs = alignBilingualSentences(source.text, translation.text).map(({source: sourceSpan, translation: translationSpan}) => {
                        const formulas: Element[] = [];
                        const pair = {source: rangesFor(source, sourceSpan, formulas), translation: rangesFor(translation, translationSpan, formulas), formulas};
                        for (const element of formulas) (indexedFormulas ??= new Map()).set(element, pair);
                        return pair;
                    });
                    const rangeCount = pairs.reduce((total, pair) => total + pair.source.length + pair.translation.length, 0);
                    if (rangeCount >= minRangesForCaretLookup) indexedRanges = indexRanges(pairs);
                }
            }
            // 超限时保留当前所有者和观察器，等内容或所有者变化后再尝试。
            collecting = undefined;
        }
        pending = null;
        const {clientX, clientY} = event;
        const hitsPoint = (range: Range) => containsPoint(range, clientX, clientY);
        // 公式命中只能使用它自身的句对，不能借用相邻文字范围。
        const pair = formula
            ? (containsPoint(formula, clientX, clientY) ? indexedFormulas?.get(formula) : undefined)
            : (indexedRanges && pairAtCaret(indexedRanges, hit, clientX, clientY))
                ?? pairs.find(({source, translation}) => source.some(hitsPoint) || translation.some(hitsPoint))
                ?? pairInInterLineGap(pairs, ownerWrapper!.contains(hit), clientX, clientY);
        if (pair !== active) {
            unpaint();
            active = pair;
            if (pair) {
                for (const range of [...pair.source, ...pair.translation]) paint.add(range);
                for (const element of pair.formulas) element.setAttribute(formulaAttribute, 'true');
                registry.set(BILINGUAL_HIGHLIGHT_NAME, paint);
            }
        }
    };
    const move = (event: PointerEvent): void => {
        if (!owner && !hasActiveTranslations()) return;
        // composedPath 在事件派发后会清空，必须在当前事件内保留真实目标。
        const target = event.composedPath().find(node => node instanceof view.Element) as Element | undefined;
        pending = {event, target: target ?? null};
        if (frame === null) frame = view.requestAnimationFrame(flush);
    };
    const leave = (event: PointerEvent): void => {if (!event.relatedTarget) clear();};
    const scroll = (event: Event): void => {
        const target = event.target;
        if (target === document || target === document.documentElement || target === document.body
            || ownerAncestors.has(target as Node)) clear();
    };
    document.addEventListener('pointermove', move, {passive: true, capture: true});
    document.addEventListener('pointerout', leave, true);
    document.addEventListener('scroll', scroll, {passive: true, capture: true});
    document.addEventListener('selectionchange', clear);
    view.addEventListener('blur', clear);
    view.addEventListener('resize', clear);
    view.addEventListener('pagehide', clear);
    return () => {
        if (!installed) return;
        installed = false;
        clear();
        document.removeEventListener('pointermove', move, true);
        document.removeEventListener('pointerout', leave, true);
        document.removeEventListener('scroll', scroll, true);
        document.removeEventListener('selectionchange', clear);
        view.removeEventListener('blur', clear);
        view.removeEventListener('resize', clear);
        view.removeEventListener('pagehide', clear);
        if (registry.get(BILINGUAL_HIGHLIGHT_NAME) === paint) registry.delete(BILINGUAL_HIGHLIGHT_NAME);
    };
}
