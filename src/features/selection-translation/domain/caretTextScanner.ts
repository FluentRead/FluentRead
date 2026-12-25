/**
 * @file src/features/selection-translation/domain/caretTextScanner.ts
 * 文件职责：把视口坐标解析为页面上被指向的单词 Range，为“不移动鼠标按下修饰键”的即时取词提供无选区依赖的 DOM 扫描。
 * 主要内容：导出 collectOpenShadowRoots、computeZoomScale 与 scanTextAtPoint；优先使用 caretPositionFromPoint({shadowRoots}) 递归穿透开放 Shadow DOM，回退 caretRangeFromPoint；在 try/finally 内临时让透明遮罩层 pointer-events:none 并始终还原行内样式；跳过 ruby 注音 <rt>，按 CSS zoom 归一化后用 Range.getClientRects() 校验命中，并按空格分隔文字的词边界或 CJK 分词边界扩展。
 * 模块边界：只读取 DOM 几何与文本、不创建选区、不发消息、不访问配置；唯一的 DOM 写入是被临时穿透的遮罩元素的行内样式，且无论成功失败都在返回前还原。
 */

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const MAX_SHADOW_ROOTS = 64;
const MAX_SCAN_ELEMENTS = 2000;
const MAX_PIERCED_LAYERS = 8;
const MAX_CJK_RUN = 40;

let cachedSegmenterCtor: typeof Intl.Segmenter | undefined;
let cachedWordSegmenter: Intl.Segmenter | null = null;

function getWordSegmenter(): Intl.Segmenter | null {
    const ctor = typeof Intl.Segmenter === 'function' ? Intl.Segmenter : undefined;
    if (!ctor) return null;
    if (cachedSegmenterCtor !== ctor) {
        cachedSegmenterCtor = ctor;
        cachedWordSegmenter = new ctor(undefined, {granularity: 'word'});
    }
    return cachedWordSegmenter;
}

const NON_PROSE_ANCESTORS = 'rt, rp, script, style, textarea, input, select';
const WORD_CHARACTER = /^[\p{L}\p{M}\p{N}]$/u;
const WORD_JOINER = /^['’‐‑-]$/u;
const CJK_CHARACTER = /^[\u1100-\u11ff\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2fa1f}]$/u;
const WHITESPACE = /^\s$/u;
const TRANSPARENT_COLOR = /^(?:transparent|(?:rgba|hsla)\(.*,\s*0(?:\.0*)?\s*\)|(?:rgb|hsl)\(.*\/\s*0(?:\.0*)?%?\s*\))$/iu;

interface CaretPositionLike {
    offsetNode: Node | null;
    offset: number;
}

interface CaretDocument {
    caretPositionFromPoint?: (x: number, y: number, options?: {shadowRoots?: ShadowRoot[]}) => CaretPositionLike | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
}

export interface PointTextScan {
    /** 被指向的单词所在文本节点内的 Range（尚未加入页面选区）。 */
    range: Range;
    word: string;
    /** space：以空格/标点分词的文字；cjk：由分词器或单字确定的边界。 */
    script: 'space' | 'cjk';
}

/** 递归收集元素子树内全部开放 ShadowRoot，数量与遍历元素数均封顶，供 caretPositionFromPoint({shadowRoots}) 使用。 */
export function collectOpenShadowRoots(root: Element | ShadowRoot, limit = MAX_SHADOW_ROOTS): ShadowRoot[] {
    const found: ShadowRoot[] = [];
    const pending: Array<Element | ShadowRoot> = [root];
    let scanned = 0;
    const visit = (element: Element): boolean => {
        scanned += 1;
        const shadowRoot = element.shadowRoot;
        if (shadowRoot) {
            if (found.length >= limit) return false;
            found.push(shadowRoot);
            pending.push(shadowRoot);
        }
        return scanned < MAX_SCAN_ELEMENTS;
    };
    for (let head = 0; head < pending.length; head += 1) {
        const current = pending[head]!;
        if (current.nodeType === ELEMENT_NODE && !visit(current as Element)) return found;
        const ownerDoc = current.ownerDocument;
        if (ownerDoc && typeof ownerDoc.createTreeWalker === 'function') {
            const walker = ownerDoc.createTreeWalker(current, ELEMENT_NODE);
            let node = walker.nextNode();
            while (node) {
                if (!visit(node as Element)) return found;
                node = walker.nextNode();
            }
        } else {
            for (const element of current.querySelectorAll('*')) {
                if (!visit(element)) return found;
            }
        }
    }
    return found;
}

function readCaretPosition(doc: Document, x: number, y: number): Range | null {
    const caretDoc = doc as unknown as CaretDocument;
    try {
        const first = caretDoc.caretPositionFromPoint!(x, y);
        const hit = first?.offsetNode ?? null;
        const shadowRoots = hit?.nodeType === ELEMENT_NODE ? collectOpenShadowRoots(hit as Element) : [];
        const position = shadowRoots.length > 0 ? caretDoc.caretPositionFromPoint!(x, y, {shadowRoots}) : first;
        const node = position?.offsetNode;
        if (!node) return null;
        const offset = node.nodeType === TEXT_NODE ? position!.offset : 0;
        const range = doc.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset);
        return range;
    } catch {
        // Firefox 对 ShadowRoot 内节点建 Range 可能抛安全异常；视为本次没有命中并交给回退 API。
        return null;
    }
}

function caretRangeAtPoint(doc: Document, x: number, y: number): Range | null {
    const caretDoc = doc as unknown as CaretDocument;
    if (typeof caretDoc.caretPositionFromPoint === 'function') {
        const range = readCaretPosition(doc, x, y);
        if (range) return range;
    }
    if (typeof caretDoc.caretRangeFromPoint === 'function') {
        try {
            return caretDoc.caretRangeFromPoint(x, y);
        } catch {
            return null;
        }
    }
    return null;
}

function elementsAtPoint(doc: Document, x: number, y: number): Element[] {
    try {
        return typeof doc.elementsFromPoint === 'function' ? Array.from(new Set(doc.elementsFromPoint(x, y))) : [];
    } catch {
        return [];
    }
}

function hasOwnText(element: Element): boolean {
    for (let child = element.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === TEXT_NODE && (child.nodeValue ?? '').trim().length > 0) return true;
    }
    return false;
}

function isTransparentCover(element: Element, doc: Document): boolean {
    if (element === doc.body || element === doc.documentElement) return false;
    const style = doc.defaultView?.getComputedStyle(element);
    if (!style) return false;
    return Number.parseFloat(style.opacity) <= 0
        || style.visibility === 'hidden'
        || (style.backgroundImage === 'none' && TRANSPARENT_COLOR.test(style.backgroundColor) && !hasOwnText(element));
}

/**
 * 先直接尝试 attempt（常见情形零额外开销）；失败后才枚举坐标处元素，逐层让最上层的一个透明遮罩 pointer-events:none 再试，
 * 最多穿透 MAX_PIERCED_LAYERS 层。无论成功、失败或抛错，finally 都会把被改动元素的 style 属性还原到穿透前的原值。
 */
function withPiercedOverlays<T>(doc: Document, x: number, y: number, attempt: () => T | null): T | null {
    const direct = attempt();
    if (direct !== null) return direct;
    const elements = elementsAtPoint(doc, x, y);
    if (elements.length === 0) return null;
    const previousPointerEvents = new Map<HTMLElement, {value: string; priority: string; hadStyle: boolean}>();
    try {
        let next = 0;
        for (let layer = 0; layer < MAX_PIERCED_LAYERS; layer += 1) {
            let pierced = false;
            while (!pierced && next < elements.length) {
                const element = elements[next] as HTMLElement;
                next += 1;
                if (typeof element.style?.setProperty !== 'function' || !isTransparentCover(element, doc)) continue;
                previousPointerEvents.set(element, {
                    value: element.style.getPropertyValue('pointer-events'),
                    priority: typeof element.style.getPropertyPriority === 'function'
                        ? element.style.getPropertyPriority('pointer-events')
                        : '',
                    hadStyle: element.hasAttribute('style'),
                });
                element.style.setProperty('pointer-events', 'none', 'important');
                pierced = true;
            }
            if (!pierced) return null;
            const result = attempt();
            if (result !== null) return result;
        }
        return null;
    } finally {
        for (const [element, prev] of previousPointerEvents) {
            if (prev.value) {
                element.style.setProperty('pointer-events', prev.value, prev.priority);
            } else {
                element.style.removeProperty('pointer-events');
                if (!prev.hadStyle && !element.style.cssText) element.removeAttribute('style');
            }
        }
    }
}

/** 累乘祖先链（含跨 ShadowRoot）的 CSS zoom，供把视口坐标换算到 Range 矩形所在坐标系；不支持 zoom 的浏览器恒为 1。 */
export function computeZoomScale(start: Node, doc: Document): number {
    const view = doc.defaultView;
    const root = doc.documentElement;
    if (!view || !root?.style || !('zoom' in root.style)) return 1;
    let scale = 1;
    for (let node: Node | null = start; node && node !== root; node = node.parentNode ?? (node as ShadowRoot).host ?? null) {
        if (node.nodeType !== ELEMENT_NODE) continue;
        const zoom = Number.parseFloat(view.getComputedStyle(node as Element).getPropertyValue('zoom'));
        if (Number.isFinite(zoom) && zoom !== 0) scale *= zoom;
    }
    return scale;
}

function isPointInRects(x: number, y: number, rects: ArrayLike<DOMRect>): boolean {
    for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i]!;
        if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) return true;
    }
    return false;
}

function codePointStart(data: string, index: number): number {
    const unit = data.charCodeAt(index);
    const previous = index > 0 ? data.charCodeAt(index - 1) : 0;
    return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? index - 1 : index;
}

/** 在 caret 附近的前后两个字符中，返回真正位于坐标下方的非空白字符的 UTF-16 起始下标；没有则返回 -1。 */
function findHitCharacter(doc: Document, text: Text, caretOffset: number, x: number, y: number): number {
    const data = text.data;
    const scale = computeZoomScale(text, doc);
    for (const candidate of [caretOffset, caretOffset - 1]) {
        if (candidate < 0 || candidate >= data.length) continue;
        const start = codePointStart(data, candidate);
        const end = start + String.fromCodePoint(data.codePointAt(start)!).length;
        if (WHITESPACE.test(data.slice(start, end))) continue;
        const probe = doc.createRange();
        probe.setStart(text, start);
        probe.setEnd(text, end);
        if (isPointInRects(x / scale, y / scale, probe.getClientRects())) return start;
    }
    return -1;
}

interface CodePoints {
    chars: string[];
    /** chars[i] 在原字符串中的 UTF-16 起始下标，末尾追加总长度。 */
    offsets: number[];
}

function toCodePoints(data: string): CodePoints {
    const chars = Array.from(data);
    const offsets: number[] = [];
    let offset = 0;
    for (const char of chars) {
        offsets.push(offset);
        offset += char.length;
    }
    offsets.push(offset);
    return {chars, offsets};
}

function isLatinLetter(char: string | undefined): boolean {
    return char !== undefined && WORD_CHARACTER.test(char) && !CJK_CHARACTER.test(char);
}

function isWordAt(chars: readonly string[], index: number): boolean {
    const char = chars[index];
    if (isLatinLetter(char)) return true;
    return char !== undefined && WORD_JOINER.test(char) && isLatinLetter(chars[index - 1]) && isLatinLetter(chars[index + 1]);
}

/** 用 Intl.Segmenter 取 CJK 连续片段中包含命中字符的词；运行环境缺少分词器时退化为单字。 */
function segmentCjkWord(chars: readonly string[], offsets: readonly number[], hit: number): [number, number] {
    let start = hit;
    let end = hit + 1;
    while (start > 0 && hit - start < MAX_CJK_RUN && CJK_CHARACTER.test(chars[start - 1]!)) start -= 1;
    while (end < chars.length && end - hit < MAX_CJK_RUN && CJK_CHARACTER.test(chars[end]!)) end += 1;
    const segmenter = getWordSegmenter();
    if (!segmenter) return [hit, hit + 1];
    const run = chars.slice(start, end).join('');
    const piece = segmenter.segment(run).containing(offsets[hit]! - offsets[start]!);
    if (!piece?.isWordLike) return [hit, hit + 1];
    const wordStart = offsets[start]! + piece.index;
    const first = offsets.indexOf(wordStart);
    const last = offsets.indexOf(wordStart + piece.segment.length);
    return [first, last];
}

function expandWord(data: string, hitOffset: number): {start: number; end: number; script: 'space' | 'cjk'} | null {
    const {chars, offsets} = toCodePoints(data);
    const hit = offsets.indexOf(hitOffset);
    if (CJK_CHARACTER.test(chars[hit]!)) {
        const [first, last] = segmentCjkWord(chars, offsets, hit);
        return {start: offsets[first]!, end: offsets[last]!, script: 'cjk'};
    }
    if (!isWordAt(chars, hit)) return null;
    let first = hit;
    let last = hit + 1;
    while (isWordAt(chars, first - 1)) first -= 1;
    while (isWordAt(chars, last)) last += 1;
    return {start: offsets[first]!, end: offsets[last]!, script: 'space'};
}

function scanCaretRange(doc: Document, x: number, y: number): PointTextScan | null {
    const caret = caretRangeAtPoint(doc, x, y);
    if (!caret || caret.startContainer.nodeType !== TEXT_NODE) return null;
    const node = caret.startContainer as Text;
    const parent = node.parentElement;
    if (parent?.closest(NON_PROSE_ANCESTORS) || parent?.isContentEditable) return null;
    const hitOffset = findHitCharacter(doc, node, caret.startOffset, x, y);
    if (hitOffset < 0) return null;
    const word = expandWord(node.data, hitOffset);
    if (!word) return null;
    const range = doc.createRange();
    range.setStart(node, word.start);
    range.setEnd(node, word.end);
    return {range, word: node.data.slice(word.start, word.end), script: word.script};
}

/**
 * 解析视口坐标下的单词。命中必须落在文本字符的真实矩形内（CSS zoom 已归一化），
 * 因而空白、边距与被注音 <rt>、脚本/样式或表单控件覆盖的区域不会误取词。
 */
export function scanTextAtPoint(doc: Document, x: number, y: number): PointTextScan | null {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return withPiercedOverlays(doc, x, y, () => scanCaretRange(doc, x, y));
}
