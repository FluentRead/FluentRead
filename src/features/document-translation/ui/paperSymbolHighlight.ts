/**
 * @file src/features/document-translation/ui/paperSymbolHighlight.ts
 * 文件职责：基于浏览器原生 CSS Custom Highlight API 注册 fluentread-paper-symbol，实现零 DOM 包裹与零布局重排的全文同符号高亮。
 * 主要内容：在给定作用域内扫描文本节点、构造有界数量的原生 Range 并注册到 CSS.highlights；通过语义 Token 注入 ::highlight(fluentread-paper-symbol) 样式；不支持 CSS.highlights 时优雅降级且不抛错，翻页、关闭或卸载时严格只清理自有高亮实例与样式表。
 * 模块边界：纯视图高亮控制器，不修改宿主 DOM 结构、不持久化状态、不依赖 Vue 响应式系统，供 PDF 阅读器与 ArXiv HTML 增强层共同复用。
 */

export const PAPER_SYMBOL_HIGHLIGHT_NAME = 'fluentread-paper-symbol';
const STYLE_ATTRIBUTE = 'data-fr-paper-symbol-highlight-style';
const DEFAULT_MAX_RANGES = 400;

interface HighlightRegistryWindow {
    Highlight?: new (...ranges: Range[]) => Set<Range>;
    CSS?: {highlights?: Map<string, Set<Range>>};
    NodeFilter?: {SHOW_TEXT: number};
}

export interface PaperSymbolHighlightResult {
    readonly supported: boolean;
    readonly count: number;
    readonly term: string;
}

export interface PaperSymbolHighlightController {
    isSupported(): boolean;
    highlight(term: string, variants?: readonly string[], elements?: readonly Element[]): PaperSymbolHighlightResult;
    getActiveTerm(): string | undefined;
    clear(): void;
    dispose(): void;
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function buildTermPattern(terms: readonly string[]): RegExp {
    const cleaned = [...new Set(terms.map(item => item.trim()).filter(Boolean))]
        .sort((a, b) => b.length - a.length);
    const parts = cleaned.map(term => {
        const escaped = escapeRegExp(term);
        return /^[A-Za-z0-9_]+$/u.test(term)
            ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`
            : escaped;
    });
    return new RegExp(parts.join('|'), 'gu');
}

const IGNORED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'ANNOTATION', 'ANNOTATION-XML']);
const IGNORED_ATTRIBUTES = ['data-fluent-read-ui', 'data-fluentread-pdf-decoration', 'data-fr-paper-popover'] as const;
const EMPTY_ELEMENTS: ReadonlySet<Element> = new Set();

function isOwnIgnoredElement(element: Element): boolean {
    if (IGNORED_TAGS.has(element.tagName.toUpperCase())) return true;
    for (const attr of IGNORED_ATTRIBUTES) {
        if (element.hasAttribute(attr)) return true;
    }
    return false;
}

function isElementExcluded(
    element: Element | null,
    coveredElements: ReadonlySet<Element>,
    cache: Map<Element, boolean>,
): boolean {
    let current = element;
    const chain: Element[] = [];
    let excluded = false;
    while (current) {
        const cached = cache.get(current);
        if (cached !== undefined) {
            excluded = cached;
            break;
        }
        chain.push(current);
        if (coveredElements.has(current) || isOwnIgnoredElement(current)) {
            excluded = true;
            break;
        }
        current = current.parentElement;
    }
    for (const node of chain) cache.set(node, excluded);
    return excluded;
}

function forEachTextNode(
    root: ParentNode,
    doc: Document,
    view: HighlightRegistryWindow,
    visit: (node: Text) => boolean,
): void {
    if (typeof doc.createTreeWalker === 'function') {
        const walker = doc.createTreeWalker(root, view.NodeFilter?.SHOW_TEXT ?? 4);
        let current = walker.nextNode();
        while (current) {
            if (current.nodeType === 3 && !visit(current as Text)) return;
            current = walker.nextNode();
        }
        return;
    }
    const walk = (node: Node): boolean => {
        if (node.nodeType === 3) return visit(node as Text);
        if (node.nodeType === 1 && isOwnIgnoredElement(node as Element)) return true;
        for (let child = node.firstChild; child; child = child.nextSibling) {
            if (!walk(child)) return false;
        }
        return true;
    };
    walk(root);
}

function highlightStylesheetText(): string {
    return [
        `::highlight(${PAPER_SYMBOL_HIGHLIGHT_NAME}) {`,
        '  background-color: color-mix(in srgb, var(--fr-color-brand, var(--brand, currentColor)) 22%, transparent);',
        '  text-decoration-line: underline;',
        '  text-decoration-color: color-mix(in srgb, var(--fr-color-brand-strong, var(--brand-strong, currentColor)) 78%, transparent);',
        '  text-decoration-thickness: 1.5px;',
        '  text-underline-offset: 2px;',
        '}',
    ].join('\n');
}

function canCreateLiveRange(doc: Document): boolean {
    try {
        const probe = doc.createRange?.();
        return typeof probe?.setStart === 'function' && typeof probe?.setEnd === 'function';
    } catch {
        return false;
    }
}

/** 创建作用域限定的同符号高亮控制器；无原生 CSS.highlights 或完整 Range 支持时安全降级并保持零异常。 */
export function createPaperSymbolHighlightController(
    doc: Document,
    resolveScope: () => ParentNode | null | undefined,
    maxRanges = DEFAULT_MAX_RANGES,
): PaperSymbolHighlightController {
    const view = (doc.defaultView ?? globalThis) as unknown as HighlightRegistryWindow;
    const registry = view.CSS?.highlights;
    const supported = Boolean(view.Highlight && registry && canCreateLiveRange(doc));
    let ownHighlight: Set<Range> | undefined;
    let styleElement: HTMLStyleElement | undefined;
    let activeTerm: string | undefined;
    let disposed = false;

    const ensureStyle = (): void => {
        if (styleElement?.isConnected) return;
        const style = doc.createElement('style');
        style.setAttribute(STYLE_ATTRIBUTE, 'true');
        style.textContent = highlightStylesheetText();
        (doc.head ?? doc.documentElement).appendChild(style);
        styleElement = style;
    };

    const clear = (): void => {
        activeTerm = undefined;
        if (ownHighlight) {
            ownHighlight.clear();
            if (registry?.get(PAPER_SYMBOL_HIGHLIGHT_NAME) === ownHighlight) {
                registry.delete(PAPER_SYMBOL_HIGHLIGHT_NAME);
            }
            ownHighlight = undefined;
        }
    };

    const highlight = (
        term: string,
        variants: readonly string[] = [],
        elements: readonly Element[] = [],
    ): PaperSymbolHighlightResult => {
        const trimmed = term.trim();
        if (disposed || !trimmed) {
            clear();
            return {supported, count: 0, term: trimmed};
        }
        if (!supported) {
            activeTerm = undefined;
            return {supported: false, count: 0, term: trimmed};
        }
        const scope = resolveScope();
        const pattern = buildTermPattern([trimmed, ...variants]);
        if (!scope) {
            clear();
            return {supported: true, count: 0, term: trimmed};
        }

        ensureStyle();
        const ranges: Range[] = [];
        const coveredElements = new Set<Element>();
        const cap = Math.max(1, maxRanges);
        const ignoredCache = new Map<Element, boolean>();

        for (const element of elements) {
            if (ranges.length >= cap) break;
            if (!element.isConnected || isElementExcluded(element, EMPTY_ELEMENTS, ignoredCache)) continue;
            let firstText: Text | undefined;
            let lastText: Text | undefined;
            forEachTextNode(element, doc, view, node => {
                if (node.data.trim() && !isElementExcluded(node.parentElement, EMPTY_ELEMENTS, ignoredCache)) {
                    firstText ??= node;
                    lastText = node;
                }
                return true;
            });
            if (!firstText) continue;
            const range = doc.createRange();
            range.setStart(firstText, 0);
            range.setEnd(lastText!, lastText!.data.length);
            ranges.push(range);
            coveredElements.add(element);
        }

        if (ranges.length < cap) {
            const scopeExcludedCache = new Map<Element, boolean>();
            forEachTextNode(scope, doc, view, node => {
                const text = node.data;
                pattern.lastIndex = 0;
                let match = pattern.exec(text);
                if (!match) return true;
                if (isElementExcluded(node.parentElement, coveredElements, scopeExcludedCache)) return true;
                while (match) {
                    const start = match.index;
                    const end = start + match[0].length;
                    const range = doc.createRange();
                    range.setStart(node, start);
                    range.setEnd(node, end);
                    ranges.push(range);
                    if (ranges.length >= cap) return false;
                    match = pattern.exec(text);
                }
                return true;
            });
        }

        if (!ranges.length) {
            clear();
            return {supported: true, count: 0, term: trimmed};
        }

        ownHighlight = new view.Highlight!(...ranges);
        registry!.set(PAPER_SYMBOL_HIGHLIGHT_NAME, ownHighlight);
        activeTerm = trimmed;
        return {supported: true, count: ranges.length, term: trimmed};
    };

    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        clear();
        styleElement?.remove();
        styleElement = undefined;
    };

    return {
        isSupported: () => supported,
        highlight,
        getActiveTerm: () => activeTerm,
        clear,
        dispose,
    };
}
