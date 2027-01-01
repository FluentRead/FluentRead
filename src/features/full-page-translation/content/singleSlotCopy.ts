/**
 * @file src/features/full-page-translation/content/singleSlotCopy.ts
 * 文件职责：修复仅译文闭合 ShadowRoot 文本槽在 Chromium/Edge 下跨槽复制截断或返回空串的问题。
 * 主要内容：按宿主与所属文档弱登记仅译文闭合根及外层开放 ShadowRoot，在文档 copy 事件上按需使用 getComposedRanges 遍历平坦树提取纯文本并写入剪贴板；页面恢复或指定文档卸载时清理监听与弱引用。
 * 模块边界：零外部依赖，同时服务扩展与油猴脚本；仅在选区实际命中已登记仅译文槽且提取出非空文本时接管 copy，不修改 DOM、不改变闭合根属性、不干预纯原文或纯双语复制。
 */

const SINGLE_SLOT_SELECTOR = '.fluent-read-single-slot[data-fr-translation-owned="true"]';
const SKIPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TITLE']);
const BLOCK_TAGS = new Set([
    'P', 'DIV', 'LI', 'DT', 'DD', 'BLOCKQUOTE',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'PRE',
    'SECTION', 'ARTICLE', 'ASIDE', 'HEADER', 'FOOTER', 'MAIN', 'NAV',
    'FIGURE', 'FIGCAPTION',
]);
const BLOCK_DISPLAYS = new Set(['block', 'list-item', 'table-row', 'flex', 'grid']);

const slotRoots = new WeakMap<Element, ShadowRoot>();
const docClosedRoots = new WeakMap<Document, Set<WeakRef<ShadowRoot>>>();
const docKnownClosedRoots = new WeakMap<Document, WeakSet<ShadowRoot>>();
const docOpenHostRoots = new WeakMap<Document, Set<WeakRef<ShadowRoot>>>();
const docKnownOpenRoots = new WeakMap<Document, WeakSet<ShadowRoot>>();
const listeners = new WeakMap<Document, {controller: AbortController; listener: EventListener}>();
const trackedDocuments = new Set<WeakRef<Document>>();
let registrations = 0;

function isShadowRootNode(node: Node): node is ShadowRoot {
    return node.nodeType === 11 && 'host' in node;
}

function isTextInput(target: EventTarget | null): boolean {
    if (!target || typeof (target as Element).tagName !== 'string') return false;
    const tag = (target as Element).tagName.toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA';
}

function getFlatParent(node: Node): Node | null {
    const assignedSlot = (node as Text | Element).assignedSlot;
    if (assignedSlot) return assignedSlot;
    if (node.parentNode) return node.parentNode;
    if (isShadowRootNode(node)) return node.host;
    return null;
}

function findFlatCommonAncestor(start: Node, end: Node): Node | null {
    const ancestors = new Set<Node>();
    let current: Node | null = start;
    while (current) {
        ancestors.add(current);
        current = getFlatParent(current);
    }
    current = end;
    while (current) {
        if (ancestors.has(current)) return current;
        current = getFlatParent(current);
    }
    return null;
}

function isInsideRegisteredSlotShadow(node: Node): boolean {
    let current: Node | null = node;
    while (current) {
        if (isShadowRootNode(current) && slotRoots.get(current.host) === current) return true;
        current = getFlatParent(current);
    }
    return false;
}

function getElementStyle(el: Element, doc: Document): CSSStyleDeclaration | null {
    const getter = doc.defaultView?.getComputedStyle;
    return typeof getter === 'function' ? getter.call(doc.defaultView, el) : null;
}

function isSkippedElement(el: Element, style: CSSStyleDeclaration | null): boolean {
    if (SKIPPED_TAGS.has(el.tagName.toUpperCase())) return true;
    if (!style) return false;
    return style.display === 'none' || style.visibility === 'hidden' || style.userSelect === 'none';
}

function isBlockElement(el: Element, style: CSSStyleDeclaration | null): boolean {
    if (BLOCK_TAGS.has(el.tagName.toUpperCase())) return true;
    if (el.classList?.contains('fluent-read-bilingual-content')) return true;
    return Boolean(style && BLOCK_DISPLAYS.has(style.display));
}

function getInheritedWhiteSpace(node: Node, doc: Document): string {
    let current: Node | null = node.nodeType === 1 ? node : getFlatParent(node);
    while (current) {
        if (current.nodeType === 1) {
            const ws = getElementStyle(current as Element, doc)?.whiteSpace;
            if (ws) return ws;
        }
        current = getFlatParent(current);
    }
    return 'normal';
}

function isPreserveWhiteSpace(whiteSpace: string): boolean {
    return whiteSpace === 'pre' || whiteSpace === 'pre-wrap' || whiteSpace === 'break-spaces';
}

function formatTextChunk(raw: string, whiteSpace: string): string {
    if (isPreserveWhiteSpace(whiteSpace)) return raw;
    if (whiteSpace === 'pre-line') return raw.replace(/[ \t]+/g, ' ');
    return raw.replace(/[\r\n\t ]+/g, ' ');
}

function getFlatChildren(node: Node): readonly Node[] | NodeListOf<ChildNode> {
    if (node.nodeType === 1) {
        const el = node as Element;
        const registered = slotRoots.get(el);
        if (registered) return [registered];
        if (el.shadowRoot) return [el.shadowRoot];
        if (el.localName === 'slot' && typeof (el as HTMLSlotElement).assignedNodes === 'function') {
            const assigned = (el as HTMLSlotElement).assignedNodes({flatten: true});
            if (assigned.length > 0) return assigned;
        }
    }
    return node.childNodes;
}

function ancestorReachesOpenRoot(ancestor: Node, root: ShadowRoot): boolean {
    if (ancestor === root || root.contains(ancestor)) return true;
    let host: Node = root.host;
    while (true) {
        if (ancestor.contains(host)) return true;
        const hostRoot = host.getRootNode();
        if (!isShadowRootNode(hostRoot)) return false;
        if (ancestor === hostRoot || hostRoot.contains(ancestor)) return true;
        host = hostRoot.host;
    }
}

function rangeTouchesRegisteredSlot(doc: Document, ancestor: Node, event: ClipboardEvent): boolean {
    let current: Node | null = ancestor;
    while (current) {
        if (current.nodeType === 1 && slotRoots.has(current as Element)) return true;
        current = current.parentNode ?? (isShadowRootNode(current) ? current.host : null);
    }
    if (typeof (ancestor as ParentNode).querySelectorAll === 'function') {
        for (const el of (ancestor as ParentNode).querySelectorAll(SINGLE_SLOT_SELECTOR)) {
            if (slotRoots.has(el)) return true;
        }
    }
    if (typeof event.composedPath === 'function') {
        for (const item of event.composedPath()) {
            const node = item as Node;
            if (node.nodeType === 1 && slotRoots.has(node as Element)) return true;
        }
    }
    const openRoots = docOpenHostRoots.get(doc);
    if (openRoots) {
        const knownOpen = docKnownOpenRoots.get(doc);
        for (const ref of openRoots) {
            const root = ref.deref();
            if (!root || !root.host.isConnected) {
                openRoots.delete(ref);
                if (root) knownOpen!.delete(root);
                continue;
            }
            if (ancestorReachesOpenRoot(ancestor, root)) {
                for (const el of root.querySelectorAll(SINGLE_SLOT_SELECTOR)) {
                    if (slotRoots.has(el)) return true;
                }
            }
        }
    }
    return false;
}

function collectLiveClosedRoots(doc: Document): ShadowRoot[] {
    const refs = docClosedRoots.get(doc)!;
    const known = docKnownClosedRoots.get(doc);
    const roots: ShadowRoot[] = [];
    for (const ref of refs) {
        const root = ref.deref();
        if (!root || !root.host.isConnected) {
            refs.delete(ref);
            if (root) known!.delete(root);
            continue;
        }
        roots.push(root);
    }
    return roots;
}

function extractFlatRangeText(doc: Document, composed: StaticRange): {text: string; touchedSingleSlot: boolean} {
    const {startContainer, startOffset, endContainer, endOffset} = composed;
    const root = findFlatCommonAncestor(startContainer, endContainer);
    if (!root) return {text: '', touchedSingleSlot: false};

    let started = false;
    let ended = false;
    let touchedSingleSlot = false;
    let text = '';
    let pendingBreak = false;
    let atLineStart = true;
    let lastPreserve = false;

    const appendNewline = (): void => {
        if (!text) return;
        text = text.replace(/[ \t]+$/, '') + '\n';
        pendingBreak = false;
        atLineStart = true;
    };

    const appendText = (raw: string, whiteSpace: string): void => {
        const formatted = formatTextChunk(raw, whiteSpace);
        const preserve = isPreserveWhiteSpace(whiteSpace);
        if (!preserve && (pendingBreak || atLineStart) && /^[ \t\n]+$/.test(formatted)) return;
        if (pendingBreak) appendNewline();
        const chunk = !preserve && atLineStart ? formatted.replace(/^[ \t]+/, '') : formatted;
        text += chunk;
        atLineStart = chunk.endsWith('\n');
        lastPreserve = preserve;
    };

    const visit = (node: Node, whiteSpace: string, inSingleSlot: boolean): void => {
        if (node.nodeType === 3) {
            const value = node.nodeValue ?? '';
            let from = 0;
            let to = value.length;
            if (node === startContainer) {
                from = startOffset;
                started = true;
            }
            if (node === endContainer) {
                to = endOffset;
                ended = true;
            }
            if (!started || from >= to) return;
            if (inSingleSlot) touchedSingleSlot = true;
            appendText(value.slice(from, to), whiteSpace);
            return;
        }

        let nextWhiteSpace = whiteSpace;
        let nextInSingleSlot = inSingleSlot;
        let block = false;
        if (node.nodeType === 1) {
            const el = node as Element;
            const style = getElementStyle(el, doc);
            if (isSkippedElement(el, style)) return;
            if (el.tagName.toUpperCase() === 'BR') {
                if (started) appendNewline();
                return;
            }
            if (style?.whiteSpace) nextWhiteSpace = style.whiteSpace;
            block = isBlockElement(el, style);
            if (block && started && text && !atLineStart) pendingBreak = true;
            if (slotRoots.has(el)) nextInSingleSlot = true;
        }

        const children = getFlatChildren(node);
        for (let i = 0; i < children.length; i += 1) {
            if (node === startContainer && startOffset === i) started = true;
            if (node === endContainer && endOffset === i) {
                ended = true;
                return;
            }
            visit(children[i]!, nextWhiteSpace, nextInSingleSlot);
            if (ended) return;
        }
        if (node === startContainer && startOffset === children.length) started = true;
        if (node === endContainer && endOffset === children.length) {
            ended = true;
            return;
        }
        if (block && started && text && !atLineStart) pendingBreak = true;
    };

    visit(root, getInheritedWhiteSpace(root, doc), isInsideRegisteredSlotShadow(root));
    const cleaned = (lastPreserve ? text : text.trimEnd()).replace(/^\n+|\n+$/g, '');
    return {text: cleaned, touchedSingleSlot};
}

function handleCopy(doc: Document, event: ClipboardEvent): void {
    if (event.defaultPrevented || !event.clipboardData) return;
    if (isTextInput(event.target) || isTextInput(doc.activeElement)) return;
    const selection = doc.defaultView?.getSelection?.();
    if (!selection || selection.rangeCount === 0 || typeof selection.getComposedRanges !== 'function') return;
    const range = selection.getRangeAt(0);
    if (!rangeTouchesRegisteredSlot(doc, range.commonAncestorContainer, event)) return;
    const shadowRoots = collectLiveClosedRoots(doc);
    if (shadowRoots.length === 0) return;
    let composedRanges: StaticRange[];
    try {
        composedRanges = selection.getComposedRanges({shadowRoots});
    } catch {
        return;
    }
    const composed = Array.isArray(composedRanges) ? composedRanges[0] : undefined;
    if (!composed || composed.collapsed) return;
    const {text, touchedSingleSlot} = extractFlatRangeText(doc, composed);
    if (!touchedSingleSlot || !text) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
}

function trackClosedRoot(doc: Document, shadow: ShadowRoot): void {
    let known = docKnownClosedRoots.get(doc);
    let refs = docClosedRoots.get(doc);
    if (!known || !refs) {
        known = new WeakSet();
        refs = new Set();
        docKnownClosedRoots.set(doc, known);
        docClosedRoots.set(doc, refs);
    }
    if (!known.has(shadow)) {
        known.add(shadow);
        refs.add(new WeakRef(shadow));
    }
}

function trackOpenAncestorRoots(host: HTMLElement, doc: Document): void {
    let current: Node = host.getRootNode();
    while (isShadowRootNode(current)) {
        if (current.host.shadowRoot !== current) break;
        let known = docKnownOpenRoots.get(doc);
        let refs = docOpenHostRoots.get(doc);
        if (!known || !refs) {
            known = new WeakSet();
            refs = new Set();
            docKnownOpenRoots.set(doc, known);
            docOpenHostRoots.set(doc, refs);
        }
        if (!known.has(current)) {
            known.add(current);
            refs.add(new WeakRef(current));
        }
        current = current.host.getRootNode();
    }
}

function ensureCopyListener(doc: Document): void {
    if (listeners.has(doc)) return;
    const controller = new AbortController();
    const listener: EventListener = (event) => handleCopy(doc, event as ClipboardEvent);
    listeners.set(doc, {controller, listener});
    trackedDocuments.add(new WeakRef(doc));
    doc.addEventListener('copy', listener, {signal: controller.signal});
}

function detachDocument(doc: Document): void {
    const entry = listeners.get(doc);
    if (entry) {
        entry.controller.abort();
        doc.removeEventListener('copy', entry.listener);
        listeners.delete(doc);
    }
    docClosedRoots.delete(doc);
    docKnownClosedRoots.delete(doc);
    docOpenHostRoots.delete(doc);
    docKnownOpenRoots.delete(doc);
}

function pruneDeadDocuments(): void {
    for (const ref of trackedDocuments) {
        if (!ref.deref()) trackedDocuments.delete(ref);
    }
}

/** 登记仅译文槽及其闭合 ShadowRoot，并在所属文档按需挂载 copy 监听。 */
export function registerSingleSlotCopyRoot(host: HTMLElement, shadow: ShadowRoot): void {
    slotRoots.set(host, shadow);
    const doc = host.ownerDocument;
    trackClosedRoot(doc, shadow);
    trackOpenAncestorRoots(host, doc);
    ensureCopyListener(doc);
    if (++registrations % 64 === 0) pruneDeadDocuments();
}

/** 卸载指定文档或全部文档的 copy 监听与根登记缓存。 */
export function cleanupSingleSlotCopy(doc?: Document): void {
    if (doc) {
        detachDocument(doc);
        for (const ref of trackedDocuments) {
            const live = ref.deref();
            if (!live || live === doc) trackedDocuments.delete(ref);
        }
        return;
    }
    for (const ref of trackedDocuments) {
        const live = ref.deref();
        trackedDocuments.delete(ref);
        if (live) detachDocument(live);
    }
}
