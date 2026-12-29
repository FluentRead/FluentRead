/**
 * @file src/features/information-highlight/content/runtime.ts
 * 文件职责：拥有单个阅读页面的纯本地信息高亮会话，协调只读分帧扫描、跨段 TF-IDF 语料、词项缓存与原生 CSS Highlight 绘制。
 * 主要内容：按视口优先分帧扫描和绘制，滚动与双语译文挂载复用未变更段落零闪烁；基于有界增量语料（支持 PDF 全文预注入）实时计算跨段 TF-IDF 与热力上限校准，词项提取独立于语料代次缓存；点击查词优先 O(1) 光标节点定位并辅以 1.5px 容差；支持现代 color(srgb) 深浅主题识别及无重扫 refreshTheme；关闭或释放彻底清理绘制、观察器与监听。
 * 模块边界：不访问配置存储、后台或扩展消息、不改变宿主原文、class 和布局；翻译根、可选全文种子、点击查词与状态通知由应用组合根注入，无原生绘制支持时诚实返回 unsupported。
 */
import type {InformationHighlightPreferences} from '@/src/core/config/informationHighlight';
import type {InformationHighlightResult, InformationHighlightSpan, InformationHighlightState} from '../protocol';
import {createInformationDocumentCorpus, INFORMATION_CORPUS_MAX_PARAGRAPHS} from '../domain/corpus';
import {extractParagraphTerms, scoreExtractedInformationKeywords, selectInformationSpans, type ExtractedInformationParagraph} from '../domain/keywords';
import {INFORMATION_HIGHLIGHT_LEVELS, INFORMATION_HIGHLIGHT_PALETTES, informationHighlightOpacity, presentInformationHeatmap} from '../domain/presentation';
import {collectInformationParagraphs, informationRangeFragments, isInformationParagraphCurrent, isInformationMutationExcluded, type InformationReadingScan, type InformationParagraph} from './readingText';
export const INFORMATION_HIGHLIGHT_NAME = 'fluentread-information-highlight';
const CLICK_EXCLUDED_SELECTOR = [
    'a', 'button', 'summary', 'label', 'input', 'textarea', 'select', 'video', 'audio',
    '[role="button"]', '[role="link"]', '[role="textbox"]', '[role="searchbox"]',
    '[role="combobox"]', '[role="spinbutton"]', '[role="tab"]', '[role="checkbox"]',
    '[role="menuitem"]', '[role="option"]', '[role="switch"]', '[role="treeitem"]',
    '[contenteditable]:not([contenteditable="false"])',
    '[data-fluent-read-ui]', '[id^="fluent-read-"]',
].join(', ');
const CLICK_DRAG_CANCEL_PX = 6;
type PaintWindow = Window & typeof globalThis & {Highlight?: new (...ranges: Range[]) => Set<Range>; CSS?: {highlights?: Map<string, Set<Range>>}};
type CaretDocument = Document & {
    caretPositionFromPoint?(x: number, y: number): {offsetNode: Node} | null;
    caretRangeFromPoint?(x: number, y: number): Range | null;
};
interface CachedParagraph {
    extracted: ExtractedInformationParagraph;
    epoch: number;
    result?: InformationHighlightResult;
    selection?: {key: string; spans: Array<InformationHighlightSpan & {level?: number}>};
}
interface PaintedRange {paint: Set<Range>; range: Range; span: InformationHighlightSpan; startContainer: Node; startOffset: number; endContainer: Node; endOffset: number}
interface PaintedParagraph {paragraph: InformationParagraph; signature: string; epoch: number; quantizedCeiling: number | undefined; spans: number; ranges: PaintedRange[]; indexedElements: Element[]}
export interface InformationHighlightController {
    getState(): InformationHighlightState;
    setEnabled(enabled: boolean): InformationHighlightState;
    retry(): InformationHighlightState;
    updatePreferences(preferences: InformationHighlightPreferences): void;
    refresh(): void;
    refreshTheme(): void;
    dispose(): void;
}
export interface InformationHighlightPorts {
    translateRange?(range: Range): void;
    isCurrent?(): boolean;
    readTranslationRoot?(host: Element): ShadowRoot | undefined;
    seedTexts?(): Iterable<string>;
    changed?(state: InformationHighlightState): void;
    scope?: HTMLElement;
}

function caretNodeAtPoint(document: Document, x: number, y: number): Node | null {
    const caretDoc = document as CaretDocument;
    if (typeof caretDoc.caretPositionFromPoint === 'function') return caretDoc.caretPositionFromPoint(x, y)?.offsetNode ?? null;
    if (typeof caretDoc.caretRangeFromPoint === 'function') return caretDoc.caretRangeFromPoint(x, y)?.startContainer ?? null;
    return null;
}

/** 每个安装实例仅拥有自己的 registry 对象和样式节点，绝不删除同名的后来拥有者。 */
export function installInformationHighlight(document: Document, initial: InformationHighlightPreferences, ports: InformationHighlightPorts): InformationHighlightController {
    const view = document.defaultView as PaintWindow, registry = view.CSS?.highlights as Map<string, Set<Range>> | undefined;
    const supported = Boolean(view.Highlight && registry);
    // 细线与底色使用基础名称；热力每档强度一个原生 Highlight，按需创建和注册。
    const paints = new Map<string, Set<Range>>();
    const painted = new Map<Text, Map<number, PaintedParagraph>>(), seen = new Set<PaintedParagraph>();
    const runOwners = new Map<Text, Set<PaintedParagraph>>();
    const elementOwners = new Map<Element, Set<PaintedParagraph>>();
    const corpus = createInformationDocumentCorpus();
    let seeded = false;
    let paintedRanges = 0;
    let preferences = {...initial}, disposed = false, enabled = false, generation = 0, session = 0;
    let timer: number | undefined, frame: number | undefined, wake: (() => void) | undefined;
    let work: Generator<InformationParagraph | undefined, InformationReadingScan> | undefined;
    let pending: InformationParagraph[] = [];
    // active：正在收集或评分的扫描代次；wanted：其间又有滚动或页面变化；since：尚未开始扫描的最早一次请求。
    let active = -1, wanted = false, since = 0;
    // touched：本轮扫描是否改动过绘制；quiet：连续多少轮什么都没改。动画、轮播等只改样式的页面据此放慢重扫。
    let touched = false, quiet = 0;
    // 正文文字是浅色即视为深色页面（比背景色可靠：很多深色页面的 body 背景是透明的）。
    let dark = false;
    const readDark = () => {
        const target = ports.scope ?? document.body ?? document.documentElement;
        if (!target) return false;
        const color = String(view.getComputedStyle(target).color);
        const srgb = /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/u.exec(color);
        if (srgb) return 0.2126 * Number(srgb[1]) + 0.7152 * Number(srgb[2]) + 0.0722 * Number(srgb[3]) > 0.6;
        const channels = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/u.exec(color);
        return Boolean(channels) && (0.2126 * Number(channels![1]) + 0.7152 * Number(channels![2]) + 0.0722 * Number(channels![3])) / 255 > 0.6;
    };
    const styles = new Map<Document | ShadowRoot, HTMLStyleElement>(), observers = new Map<Document | ShadowRoot, MutationObserver>();
    const cache = new Map<string, CachedParagraph>();
    let cachedCharacters = 0;
    let state: InformationHighlightState = {enabled: false, phase: 'idle', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: preferences.mode};
    const current = () => !disposed && enabled && (ports.isCurrent?.() ?? true);
    const rangeIsCurrent = ({range, startContainer, startOffset, endContainer, endOffset}: PaintedRange) =>
        range.startContainer === startContainer && range.startOffset === startOffset
        && range.endContainer === endContainer && range.endOffset === endOffset;
    const classifyHitRect = (range: Range, x: number, y: number, pad: number): 0 | 1 | 2 => {
        // 0 = 未命中，1 = 1.5px 容差命中，2 = 精确命中；单次读取 getClientRects() 消除双遍强制回流。
        let near = false;
        for (const rect of range.getClientRects()) {
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) return 2;
            if (x >= rect.left - pad && x < rect.right + pad && y >= rect.top - pad && y < rect.bottom + pad) near = true;
        }
        return near ? 1 : 0;
    };
    const paragraphMayContainPoint = (paragraph: InformationParagraph, x: number, y: number, pad: number): boolean => {
        const first = paragraph.runs[0]!;
        const last = paragraph.runs.at(-1)!;
        const paraRange = document.createRange();
        paraRange.setStart(first.node, first.offset);
        paraRange.setEnd(last.node, last.offset + last.end - last.start);
        const rect = paraRange.getBoundingClientRect();
        if (rect && rect.bottom > rect.top && (y < rect.top - pad || y >= rect.bottom + pad)) return false;
        if (rect && rect.right > rect.left && (x < rect.left - pad || x >= rect.right + pad)) return false;
        return true;
    };
    const indexOwners = (entry: PaintedParagraph) => {
        const elements = new Set<Element>();
        for (const run of entry.paragraph.runs) {
            let set = runOwners.get(run.node);
            if (!set) {set = new Set(); runOwners.set(run.node, set);}
            set.add(entry);
            let current = run.node.parentElement;
            while (current && !elements.has(current)) {
                elements.add(current);
                current = current.parentElement;
            }
        }
        entry.indexedElements = [...elements];
        for (const element of entry.indexedElements) {
            let set = elementOwners.get(element);
            if (!set) {set = new Set(); elementOwners.set(element, set);}
            set.add(entry);
        }
    };
    const unindexOwners = (entry: PaintedParagraph) => {
        for (const run of entry.paragraph.runs) {
            const set = runOwners.get(run.node)!;
            set.delete(entry); if (!set.size) runOwners.delete(run.node);
        }
        for (const element of entry.indexedElements) {
            const set = elementOwners.get(element)!;
            set.delete(entry);
            if (!set.size) elementOwners.delete(element);
        }
        entry.indexedElements = [];
    };
    let lastClickPointerDown: {x: number; y: number} | undefined;
    const rememberClickPointerDown = (event: PointerEvent) => {
        lastClickPointerDown = event.isTrusted && event.button === 0
            ? {x: event.clientX, y: event.clientY}
            : undefined;
    };
    const translateClickedHighlight = (event: MouseEvent) => {
        const down = lastClickPointerDown;
        lastClickPointerDown = undefined;
        if (!current() || !preferences.clickToTranslate || !event.isTrusted || event.defaultPrevented
            || event.button !== 0 || event.detail !== 1 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
            || (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_DRAG_CANCEL_PX)
            || document.getSelection?.()?.isCollapsed === false) return;
        const target = event.composedPath().find(node => node instanceof view.Element) as Element | undefined;
        if (!target || target.closest(CLICK_EXCLUDED_SELECTOR)) return;
        // 无高亮后代的元素 O(1) 短路，普通点击不再全页双遍扫描最多 4096 个高亮 Range。
        const scoped = elementOwners.get(target);
        if (!scoped) return;
        const findHit = (paragraphs: Iterable<PaintedParagraph>) => {
            let nearMatch: {paragraph: InformationParagraph; entry: PaintedRange; ranges: PaintedRange[]} | undefined;
            for (const {paragraph, ranges} of paragraphs) {
                if (ranges.length > 1 && !paragraphMayContainPoint(paragraph, event.clientX, event.clientY, 1.5)) continue;
                for (const entry of ranges) {
                    if (!target.contains(entry.startContainer) || !rangeIsCurrent(entry)) continue;
                    const hit = classifyHitRect(entry.range, event.clientX, event.clientY, 1.5);
                    if (hit === 2) return {paragraph, entry, ranges};
                    if (hit === 1 && !nearMatch) nearMatch = {paragraph, entry, ranges};
                }
            }
            return nearMatch;
        };
        const caretNode = caretNodeAtPoint(document, event.clientX, event.clientY);
        const fast = caretNode?.nodeType === 3 ? runOwners.get(caretNode as Text) : undefined;
        const match = (fast && findHit(fast)) ?? findHit(scoped);
        if (!match || !isInformationParagraphCurrent(match.paragraph)) return;
        const fragments = match.ranges.filter(fragment => fragment.span === match.entry.span);
        const first = fragments[0]!, last = fragments.at(-1)!;
        if (!rangeIsCurrent(first) || !rangeIsCurrent(last)) return;
        const range = first === last ? first.range : document.createRange();
        if (first !== last) {
            range.setStart(first.startContainer, first.startOffset);
            range.setEnd(last.endContainer, last.endOffset);
        }
        // DOM Range 可能跨过扫描未纳入的节点，送翻前确认只包含已分析文字。
        if (range.toString() === match.paragraph.text.slice(match.entry.span.start, match.entry.span.end)) ports.translateRange!(range);
    };
    const snapshot = () => ({...state});
    const notify = (patch: Partial<InformationHighlightState>) => {
        const next = {...state, ...patch, enabled, mode: preferences.mode};
        // Vue 的状态订阅会重绘模板；相同快照无需触发另一轮界面更新。
        if (Object.keys(next).every(key => next[key as keyof InformationHighlightState] === state[key as keyof InformationHighlightState])) return;
        state = next;
        try {ports.changed?.(snapshot());} catch { /* 界面订阅失败不影响资源归属与清理。 */ }
    };
    const bucket = (name: string) => {
        let paint = paints.get(name);
        if (!paint) {paint = new view.Highlight!() as unknown as Set<Range>; paints.set(name, paint);}
        // 原生 Highlight.add 已触发重绘；同一对象不必为每段重复注册。
        if (registry!.get(name) !== paint) registry!.set(name, paint);
        return paint;
    };
    const erase = (entry: PaintedParagraph) => {
        for (const {paint, range} of entry.ranges) paint.delete(range);
        unindexOwners(entry);
        paintedRanges -= entry.ranges.length;
    };
    const clearPaint = () => {
        for (const paint of paints.values()) paint.clear();
        painted.clear(); runOwners.clear(); elementOwners.clear(); seen.clear(); paintedRanges = 0; notify({highlightedSpans: 0});
    };
    /** 回收本轮扫描未再遇到的段落；仍在阅读区域内的绘制对象保持不动。 */
    const sweep = () => {
        for (const [node, entries] of painted) {
            for (const [offset, entry] of entries) if (!seen.has(entry)) {erase(entry); entries.delete(offset); touched = true;}
            if (!entries.size) painted.delete(node);
        }
    };
    const cancel = () => {
        generation++;
        if (timer !== undefined) view.clearTimeout(timer);
        if (frame !== undefined) view.cancelAnimationFrame(frame);
        timer = frame = undefined; wanted = false;
        wake?.(); wake = undefined;
        work?.return({roots: [document]}); work = undefined; pending = [];
    };
    const css = () => {
        const color = INFORMATION_HIGHLIGHT_PALETTES[preferences.color].rgb, style = preferences.style;
        if (style === 'heatmap') return Array.from({length: INFORMATION_HIGHLIGHT_LEVELS}, (_, level) =>
            `::highlight(${INFORMATION_HIGHLIGHT_NAME}-${level}) { background-color: rgb(${color} / ${informationHighlightOpacity(style, level, preferences.intensity, dark)}); }`).join('\n');
        return `::highlight(${INFORMATION_HIGHLIGHT_NAME}) { ${style === 'underline'
            ? `text-decoration-line: underline; text-decoration-color: rgb(${color} / ${informationHighlightOpacity(style, undefined, preferences.intensity, dark)}); text-decoration-thickness: 2px;`
            : `background-color: rgb(${color} / ${informationHighlightOpacity(style, undefined, preferences.intensity, dark)});`} }`;
    };
    const ownStyle = (node: Node) => {
        for (const style of styles.values()) {
            if (node === style || style.contains(node)) return true;
        }
        return false;
    };
    const irrelevant = (node: Node) => ownStyle(node) || Boolean((node.nodeType === 1 ? node as Element : node.parentElement)?.closest('[data-fluent-read-ui],[data-fluentread-pdf-decoration],[id^="fluent-read-"]'));
    function observe(root: Document | ShadowRoot): void {
        if (observers.has(root)) return;
        const observer = new view.MutationObserver(records => {
            // Vue patchStyle 会重复写入相同 CSS 变量。排除实际值未变的属性记录，避免状态通知与观察器互相触发。
            if (records.every(record => (record.type === 'attributes' && record.oldValue === (record.target as Element).getAttribute(record.attributeName!)) || isInformationMutationExcluded(record) || irrelevant(record.target) || (record.type === 'childList'
                && [...record.addedNodes, ...record.removedNodes].every(irrelevant)))) return;
            rescan();
        });
        observer.observe(root === document && ports.scope ? ports.scope : root, {subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true,
            attributeFilter: ['hidden', 'aria-hidden', 'contenteditable', 'translate', 'class', 'style', 'inert']});
        observers.set(root, observer);
    }
    function styleRoot(root: Document | ShadowRoot, nextCss = css()): void {
        const owner = styles.get(root);
        if (root !== document && !(root as ShadowRoot).host.isConnected) {
            owner?.remove();
            styles.delete(root);
            return;
        }
        if (owner?.isConnected) {if (owner.textContent !== nextCss) owner.textContent = nextCss; return;}
        owner?.remove();
        const style = document.createElement('style'); style.setAttribute('data-fr-information-highlight-style', 'true'); style.textContent = nextCss;
        const container = root === document ? document.head ?? document.documentElement : root;
        if (!container) return;
        container.appendChild(style); styles.set(root, style);
    }
    function reconcileRoots(roots: Array<Document | ShadowRoot>, nextCss: string): void {
        const live = new Set(roots);
        for (const [root, observer] of observers) if (!live.has(root)) {observer.disconnect(); observers.delete(root);}
        for (const [root, style] of styles) if (!live.has(root)) {style.remove(); styles.delete(root);}
        for (const root of roots) {observe(root); styleRoot(root, nextCss);}
    }
    function getCachedParagraph(text: string): CachedParagraph {
        const existing = cache.get(text);
        if (existing) {
            cache.delete(text);
            cache.set(text, existing);
            return existing;
        }
        // 缓存只保存纯文本提取结果与最新一份选区；最多 128 段 / 160k 字符，永不持有网页节点和 Range。
        const entry: CachedParagraph = {extracted: extractParagraphTerms(text), epoch: -1};
        cache.set(text, entry); cachedCharacters += text.length;
        while (cache.size > 128 || cachedCharacters > 160_000) {
            const oldest = cache.keys().next().value!; cachedCharacters -= oldest.length; cache.delete(oldest);
        }
        return entry;
    }
    async function yieldFrame(): Promise<void> {
        await new Promise<void>(resolve => {
            wake = resolve;
            frame = view.requestAnimationFrame(() => {frame = undefined; wake = undefined; resolve();});
        });
    }
    function repaintLiveParagraphs(): boolean {
        if (!current() || !supported || painted.size === 0) return false;
        const liveEntries: PaintedParagraph[] = [];
        for (const entries of painted.values()) {
            for (const entry of entries.values()) liveEntries.push(entry);
        }
        for (const entry of liveEntries) {
            if (!isInformationParagraphCurrent(entry.paragraph)) return false;
        }
        clearPaint();
        const stats = corpus.snapshot();
        const quantizedCeiling = stats.referenceCeiling !== undefined ? Math.round(stats.referenceCeiling * 100) / 100 : undefined;
        const calibration = quantizedCeiling !== undefined ? {referenceCeiling: quantizedCeiling} : undefined;
        const heat = preferences.style === 'heatmap';
        const signature = `${heat ? 'heatmap' : 'flat'}:${preferences.density}`;
        const selectionKey = heat ? `${signature}:${quantizedCeiling ?? ''}` : signature;
        let totalSpans = 0;
        for (const previous of liveEntries) {
            const paragraph = previous.paragraph;
            const cached = getCachedParagraph(paragraph.text);
            const result = cached.result ?? (cached.epoch = stats.epoch, cached.result = scoreExtractedInformationKeywords(paragraph.text, cached.extracted, stats));
            let spans = cached.selection?.key === selectionKey ? cached.selection.spans : undefined;
            if (!spans) {
                spans = heat ? presentInformationHeatmap(paragraph.text, result.spans, preferences.density, calibration, true)
                    : selectInformationSpans(paragraph.text, result.spans, preferences.density, true);
                cached.selection = {key: selectionKey, spans};
            }
            const ranges = informationRangeFragments(document, paragraph, spans);
            if (paintedRanges + ranges.length > 4096) {
                notify({phase: 'error', processedParagraphs: liveEntries.length, queuedParagraphs: 0, highlightedSpans: totalSpans, errorCode: 'INFORMATION_HIGHLIGHT_PAGE_LIMIT'});
                return true;
            }
            const entry: PaintedParagraph = {paragraph, signature, epoch: stats.epoch, quantizedCeiling, spans: spans.length, indexedElements: [],
                ranges: ranges.map(({span, range}) => {
                    const paint = bucket(heat ? `${INFORMATION_HIGHLIGHT_NAME}-${span.level}` : INFORMATION_HIGHLIGHT_NAME);
                    paint.add(range);
                    return {paint, span, range, startContainer: range.startContainer, startOffset: range.startOffset,
                        endContainer: range.endContainer, endOffset: range.endOffset};
                })};
            indexOwners(entry);
            paintedRanges += ranges.length; seen.add(entry);
            const first = paragraph.runs[0]!;
            let entries = painted.get(first.node);
            if (!entries) {entries = new Map(); painted.set(first.node, entries);}
            entries.set(first.offset, entry);
            totalSpans += spans.length;
        }
        notify({phase: 'active', processedParagraphs: liveEntries.length, queuedParagraphs: 0, highlightedSpans: totalSpans, errorCode: undefined});
        return true;
    }
    async function ensureSeeded(version: number, budgetStarted: number): Promise<number> {
        let count = 0;
        let startedAt = budgetStarted;
        for (const text of ports.seedTexts!()) {
            const trimmed = text.trim();
            if (!trimmed) continue;
            // 种子语料不写入 128 条视口缓存，避免长文/PDF 预热驱逐当前阅读段落。
            const extracted = cache.get(trimmed)?.extracted ?? extractParagraphTerms(trimmed);
            corpus.ingest(trimmed, extracted.uniqueTerms);
            if (++count >= INFORMATION_CORPUS_MAX_PARAGRAPHS) break;
            if (view.performance.now() - startedAt >= 4) {
                if (!current() || version !== generation) return startedAt;
                await yieldFrame();
                if (!current() || version !== generation) return startedAt;
                startedAt = view.performance.now();
            }
        }
        seeded = true;
        return startedAt;
    }
    async function analyze(paragraphs: InformationParagraph[], version: number, started: number, completed: InformationReadingScan): Promise<void> {
        let budgetStarted = started;
        const nextCss = css();
        for (const paragraph of paragraphs) {observe(paragraph.root); styleRoot(paragraph.root, nextCss);}
        notify({phase: paragraphs.length ? 'analyzing' : 'active', queuedParagraphs: paragraphs.length, errorCode: undefined});
        if (!seeded && ports.seedTexts) {
            budgetStarted = await ensureSeeded(version, budgetStarted);
            if (!current() || version !== generation) return;
        }
        // 先将本轮收集的所有段落并入文档语料并预计算段落峰值，两轮循环均受 4ms 帧预算协作让出保护。
        for (const paragraph of paragraphs) {
            corpus.ingest(paragraph.text, getCachedParagraph(paragraph.text).extracted.uniqueTerms);
            if (view.performance.now() - budgetStarted >= 4) {
                await yieldFrame();
                if (!current() || version !== generation) return;
                budgetStarted = view.performance.now();
            }
        }
        const initialStats = corpus.snapshot();
        for (const paragraph of paragraphs) {
            const cached = getCachedParagraph(paragraph.text);
            if (cached.epoch !== initialStats.epoch || !cached.result) {
                cached.result = scoreExtractedInformationKeywords(paragraph.text, cached.extracted, initialStats);
                cached.epoch = initialStats.epoch;
                cached.selection = undefined;
            }
            let peak = 0;
            for (const span of cached.result.spans) if (span.score > peak) peak = span.score;
            corpus.recordParagraphPeak(paragraph.text, peak);
            if (view.performance.now() - budgetStarted >= 4) {
                await yieldFrame();
                if (!current() || version !== generation) return;
                budgetStarted = view.performance.now();
            }
        }
        const stats = corpus.snapshot();
        const quantizedCeiling = stats.referenceCeiling !== undefined ? Math.round(stats.referenceCeiling * 100) / 100 : undefined;
        const calibration = quantizedCeiling !== undefined ? {referenceCeiling: quantizedCeiling} : undefined;
        let processed = 0, queued = paragraphs.length, totalSpans = 0;
        // 整轮段落按离视口的距离排序：可见正文最先绘制，同距离保持文档顺序。
        for (const paragraph of paragraphs.sort((a, b) => a.distance - b.distance)) {
            if (!current() || version !== generation) return;
            const heat = preferences.style === 'heatmap';
            const signature = `${heat ? 'heatmap' : 'flat'}:${preferences.density}`;
            const first = paragraph.runs[0], previous = painted.get(first.node)?.get(first.offset);
            let count: number;
            // Text.data 同值重写也会移动 live Range 端点；正文相同不能单独证明旧绘制仍有效。
            if (previous && previous.paragraph.text === paragraph.text && previous.signature === signature
                && previous.epoch === stats.epoch && previous.quantizedCeiling === quantizedCeiling
                && previous.paragraph.runs.length === paragraph.runs.length
                && paragraph.runs.every((run, index) => {const before = previous.paragraph.runs[index]; return run.node === before.node && run.data === before.data
                    && run.offset === before.offset && run.start === before.start && run.end === before.end;})
                && previous.ranges.every(rangeIsCurrent)
                && isInformationParagraphCurrent(paragraph)) {
                seen.add(previous); count = previous.spans;
            } else {
                if (!isInformationParagraphCurrent(paragraph)) {schedule(); return;}
                const cached = getCachedParagraph(paragraph.text);
                const result = cached.result ?? (cached.epoch = stats.epoch, cached.result = scoreExtractedInformationKeywords(paragraph.text, cached.extracted, stats));
                const selectionKey = heat ? `${signature}:${quantizedCeiling ?? ''}` : signature;
                let spans = cached.selection?.key === selectionKey ? cached.selection.spans : undefined;
                if (!spans) {
                    spans = heat ? presentInformationHeatmap(paragraph.text, result.spans, preferences.density, calibration, true)
                        : selectInformationSpans(paragraph.text, result.spans, preferences.density, true);
                    cached.selection = {key: selectionKey, spans};
                }
                const ranges = informationRangeFragments(document, paragraph, spans);
                // 清除起点落在本段正文内的旧绘制：既替换同一位置的旧段，也避免分段变化后新旧范围叠色。
                for (const run of paragraph.runs) {
                    const entries = painted.get(run.node);
                    if (entries) for (const [offset, entry] of entries) if (!seen.has(entry) && offset >= run.offset && offset < run.offset + run.end - run.start) {erase(entry); entries.delete(offset);}
                }
                if (paintedRanges + ranges.length > 4096) sweep();
                if (paintedRanges + ranges.length > 4096) {
                    active = -1;
                    notify({phase: 'error', processedParagraphs: processed, queuedParagraphs: queued, highlightedSpans: totalSpans, errorCode: 'INFORMATION_HIGHLIGHT_PAGE_LIMIT'});
                    return;
                }
                const entry: PaintedParagraph = {paragraph, signature, epoch: stats.epoch, quantizedCeiling, spans: spans.length, indexedElements: [],
                    ranges: ranges.map(({span, range}) => {
                        const paint = bucket(heat ? `${INFORMATION_HIGHLIGHT_NAME}-${span.level}` : INFORMATION_HIGHLIGHT_NAME);
                        paint.add(range);
                        return {paint, span, range, startContainer: range.startContainer, startOffset: range.startOffset,
                            endContainer: range.endContainer, endOffset: range.endOffset};
                    })};
                indexOwners(entry);
                paintedRanges += ranges.length; seen.add(entry); touched = true;
                let entries = painted.get(first.node);
                if (!entries) {entries = new Map(); painted.set(first.node, entries);}
                entries.set(first.offset, entry); count = spans.length;
            }
            processed++; queued--; totalSpans += count;
            // 扫描与选区共享 4ms 帧预算；每帧最多通知一次状态，避免高频触发上层界面重绘。
            if (view.performance.now() - budgetStarted >= 4) {
                notify({phase: 'analyzing', processedParagraphs: processed, queuedParagraphs: queued, highlightedSpans: totalSpans});
                if (!current() || version !== generation) return;
                await yieldFrame();
                budgetStarted = view.performance.now();
            }
        }
        if (current() && version === generation) {
            sweep(); reconcileRoots(completed.roots, nextCss);
            notify({phase: 'active', processedParagraphs: processed, queuedParagraphs: 0, highlightedSpans: totalSpans});
            const again = wanted; active = -1; quiet = touched ? 0 : Math.min(quiet + 1, 3);
            if (again) schedule(false, 180 << quiet);
        }
    }
    function step(version: number): void {
        frame = undefined;
        if (!current() || version !== generation || !work) return;
        const started = view.performance.now(); let count = 0;
        while (count++ < 8192) {
            const result = work.next();
            if (result.done) {work = undefined; const batch = pending; pending = []; void analyze(batch, version, started, result.value); return;}
            if (result.value) pending.push(result.value);
            if (view.performance.now() - started >= 4) break;
        }
        frame = view.requestAnimationFrame(() => step(version));
    }
    function schedule(invalidate = false, settle = 180): void {
        if (!current() || !supported) return;
        // 持续滚动或不断变化的页面不会无限推迟：从最早一次请求起最迟 600ms 开始扫描。
        const now = view.performance.now(); if (timer === undefined) since = now;
        cancel(); if (invalidate) clearPaint();
        notify({phase: 'paused', queuedParagraphs: 0, errorCode: undefined});
        const version = generation;
        timer = view.setTimeout(() => {
            timer = undefined;
            if (!current() || version !== generation) return;
            active = version; touched = false; dark = readDark(); seen.clear(); work = collectInformationParagraphs(document, ports.readTranslationRoot, ports.scope);
            notify({phase: 'analyzing', processedParagraphs: 0, highlightedSpans: 0});
            frame = view.requestAnimationFrame(() => step(version));
        }, Math.max(0, Math.min(settle, since + (600 << quiet) - now)));
    }
    /** 滚动、尺寸、双语译文挂载与页面变化：保留现有绘制，零闪烁增量重扫。 */
    function rescan(): void {if (active === generation) wanted = true; else schedule(false, 180 << quiet);}
    // 读者自己在滚动：恢复最快的响应。
    const scroll = () => {quiet = 0; rescan();};
    const refresh = () => {if (disposed) return; seeded = false; corpus.clear(); schedule(true);};
    const teardown = () => {
        cancel(); clearPaint();
        corpus.clear(); seeded = false;
        for (const observer of observers.values()) observer.disconnect(); observers.clear();
        // 仅保留主文档样式表以避免反复开关触发整页样式重算；ShadowRoot 样式即时移除并释放强引用。
        for (const [root, style] of styles) {
            if (root === document) continue;
            style.remove();
            styles.delete(root);
        }
        for (const [name, paint] of paints) if (registry!.get(name) === paint) registry!.delete(name);
        paints.clear();
        lastClickPointerDown = undefined;
        document.removeEventListener('scroll', scroll, true); view.removeEventListener('resize', scroll);
        document.removeEventListener('pointerdown', rememberClickPointerDown, true);
        document.removeEventListener('click', translateClickedHighlight);
        for (const event of ['fluentread-shadow-root-attached', 'fluentread-translation-started', 'fluentread-translation-ended']) document.removeEventListener(event, rescan);
    };
    return {
        getState: snapshot,
        setEnabled(value) {
            if (disposed || (value && !(ports.isCurrent?.() ?? true))) return snapshot();
            if (enabled === value) return snapshot();
            enabled = value; session++; notify({sessionId: String(session), processedParagraphs: 0, queuedParagraphs: 0, errorCode: undefined});
            if (!enabled) {teardown(); notify({phase: 'idle'}); return snapshot();}
            if (!supported) {notify({phase: 'unsupported', errorCode: 'INFORMATION_HIGHLIGHT_NATIVE_UNSUPPORTED'}); return snapshot();}
            observe(document);
            document.addEventListener('scroll', scroll, true); view.addEventListener('resize', scroll);
            if (ports.translateRange) {
                document.addEventListener('pointerdown', rememberClickPointerDown, {capture: true, passive: true});
                document.addEventListener('click', translateClickedHighlight);
            }
            for (const event of ['fluentread-shadow-root-attached', 'fluentread-translation-started', 'fluentread-translation-ended']) document.addEventListener(event, rescan);
            // 用户刚按下开关：页面已稳定，不必再等稳定窗口。
            schedule(false, 0); return snapshot();
        },
        retry() {schedule(true, 0); return snapshot();},
        updatePreferences(next) {
            if (disposed) return;
            const rescore = preferences.density !== next.density || (preferences.style === 'heatmap') !== (next.style === 'heatmap');
            preferences = {...next}; notify({});
            const nextCss = css();
            for (const root of styles.keys()) styleRoot(root, nextCss);
            if (rescore && !repaintLiveParagraphs()) schedule(true, 0);
        },
        refresh,
        refreshTheme() {
            if (disposed) return;
            const nextDark = readDark();
            if (nextDark === dark) return;
            dark = nextDark;
            const nextCss = css();
            for (const root of styles.keys()) styleRoot(root, nextCss);
        },
        dispose() {if (disposed) return; enabled = false; disposed = true; teardown(); for (const style of styles.values()) style.remove(); styles.clear(); cache.clear(); cachedCharacters = 0; notify({phase: 'idle', queuedParagraphs: 0});},
    };
}
