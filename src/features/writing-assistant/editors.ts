/**
 * @file src/features/writing-assistant/editors.ts
 * 文件职责：识别一等写作平台与通用网页的可编辑区域，支持穿透 Shadow DOM 发现编辑框与上下文，保护邮件签名/引用回复边界并按模式安全写回草稿或回退复制。
 * 主要内容：复用十八类协作平台配置与通用网页编辑模式；提供有界 Shadow DOM 深度查询、Gmail/Outlook 签名与引用边界隔离读写、规范化文本签名与 SPA 同路径放行、支持替换/追加/替换选区的原生撤销优先写回与同步/异步托管富文本合成粘贴校验、选区恢复、基于文档位置的前置上下文采集及去重样式检查。
 * 模块边界：只处理显式传入的 DOM，不监听页面、不联网、不发送表单；当框架托管富文本不接受合成粘贴或在替换模式下含富媒体结构时统一回退复制粘贴。
 */
import {isWritingEligibleUrl, isWritingPage, type WritingIntent} from '@/src/core/config/writing';
import {getWritingSiteProfile, isPlainTextWritingSite, matchFirstClassWritingSite, type WritingSite, type WritingSiteProfile} from './siteProfiles';

export type {WritingSite} from './siteProfiles';
export {isPlainTextWritingSite, isCompactEntrySite} from './siteProfiles';
export type WritingApplyMode = 'replace' | 'append' | 'replace-selection';

const DRAFT_MAX_LENGTH = 12000;
const SHADOW_MAX_DEPTH = 6;
const MANAGED_PASTE_SETTLE_MS = 80;
const excludedUi = '[data-fluent-read-ui], .read-frog-react-shadow-host, .immersive-translate-ai-writing-container, template';
const hiddenContent = '[hidden], [inert], [aria-hidden="true"], [style*="display:none" i], [style*="display: none" i], [style*="visibility:hidden" i], [style*="visibility: hidden" i]';
const richMediaSelector = 'a, img, video, audio, table, [contenteditable="false"]';
export const EMAIL_COMPOSE_BOUNDARY_SELECTOR = [
    '.gmail_signature',
    '[data-smartmail="gmail_signature"]',
    '.gmail_signature_prefix',
    '.gmail_quote',
    '.gmail_extra',
    '#Signature',
    '[data-testid="Signature"]',
    '#appendonsend',
    '#divRplyFwdMsg',
].join(', ');
const managedRichEditorSelector = [
    '[data-slate-editor="true"]',
    '.ProseMirror',
    '[data-lexical-editor="true"]',
    '.public-DraftEditor-content',
    '.ql-editor',
    '[data-content-editable-root]',
    '.ck-editor__editable',
    '#tinymce',
    '.cm-content',
    '.monaco-editor',
    '[data-rooster-editor]',
    '.zone-container',
    '.ace-line',
    '#editable-message-text',
    '.input-message-input',
].join(', ');
const githubReviewThread = '[data-testid="review-thread"], .js-resolvable-timeline-thread-container, .js-inline-comments-container';
const githubOriginalPost = '[data-testid="issue-body"], [data-testid="issue-body-viewer"], .js-issue';
const genericChromeSelector = 'footer, nav, [role="contentinfo"], [role="navigation"]';
const contextExcluded = `input, textarea, button, [role="button"], select, script, style, noscript, svg, [contenteditable], ${hiddenContent}, ${excludedUi}, .immersive-translate-target-wrapper, .fluent-read-bilingual-content, [data-fr-translation-owned="true"]:not(.fluent-read-single-slot)`;

function shadowHostOf(node: Node): Element | null {
    const root = node.getRootNode?.();
    if (root && root !== node && 'host' in root) {
        const host = (root as ShadowRoot).host;
        if (host?.nodeType === 1) return host;
    }
    return null;
}

/** 穿透开放 Shadow DOM 向上查找最近匹配祖先，限定深度防止环路。 */
export function closestDeep(element: Element | null, selector: string): HTMLElement | null {
    let current: Element | null = element;
    const visited = new Set<Element>();
    for (let depth = 0; current && depth <= SHADOW_MAX_DEPTH; depth++) {
        const found = current.closest<HTMLElement>(selector);
        if (found) return found;
        const host = shadowHostOf(current);
        if (!host || visited.has(host)) return null;
        visited.add(host);
        current = host;
    }
    return null;
}

/** 有界穿透开放 Shadow DOM 查询匹配节点，自动跳过扩展自身 UI 与隐藏宿主。 */
export function querySelectorAllDeep<T extends Element = HTMLElement>(
    root: ParentNode,
    selector: string,
    maxDepth = SHADOW_MAX_DEPTH,
): T[] {
    const results = new Set<T>();
    const visitedRoots = new Set<ParentNode>();
    const queue: Array<{node: ParentNode; depth: number}> = [{node: root, depth: 0}];
    const rootShadow = (root as Element & {shadowRoot?: ShadowRoot | null}).shadowRoot;
    if (rootShadow && typeof rootShadow.querySelectorAll === 'function' && maxDepth > 0) {
        queue.push({node: rootShadow, depth: 1});
    }
    while (queue.length > 0) {
        const {node, depth} = queue.shift()!;
        visitedRoots.add(node);
        for (const match of Array.from(node.querySelectorAll<T>(selector))) {
            results.add(match);
        }
        if (depth >= maxDepth) continue;
        for (const el of Array.from(node.querySelectorAll('*'))) {
            const sr = (el as Element & {shadowRoot?: ShadowRoot | null}).shadowRoot;
            if (!sr || typeof sr.querySelectorAll !== 'function' || visitedRoots.has(sr)) continue;
            if (el.matches(`${excludedUi}, ${hiddenContent}`)) continue;
            queue.push({node: sr, depth: depth + 1});
        }
    }
    return [...results];
}

export function writingSite(url: string): WritingSite {
    return matchFirstClassWritingSite(url);
}

/** 仅对真正的一等写作页面路由或按需呼出的 X/Twitter 返回对应平台；其余常规 HTTP/HTTPS 页面回落为通用编辑模式。 */
export function resolveWritingSite(url: string): WritingSite {
    if (isWritingPage(url)) return matchFirstClassWritingSite(url);
    const matched = matchFirstClassWritingSite(url);
    if (matched === 'x') return 'x';
    return isWritingEligibleUrl(url) ? 'generic' : null;
}

export function isWritingEditor(element: Element | null, site: WritingSite): element is HTMLElement {
    if (!element || closestDeep(element, `${excludedUi}, ${hiddenContent}, fieldset[disabled], fieldset[aria-disabled="true"]`)) return false;
    if (element.matches('textarea, input[type="text"], input:not([type])')) {
        const input = element as HTMLInputElement;
        return !input.disabled && !input.readOnly;
    }
    if (element.getAttribute('aria-disabled') === 'true' || element.getAttribute('aria-readonly') === 'true') return false;
    const editable = element.getAttribute('contenteditable')?.toLowerCase();
    if (editable === 'plaintext-only') return true;
    if (site === 'generic') return editable === 'true' || editable === '';
    const profile = getWritingSiteProfile(site);
    if (!profile || !profile.richEditorSelector) return false;
    return (editable === 'true' || editable === '' || element.matches('[role="textbox"][data-slate-editor="true"]'))
        && element.matches(profile.richEditorSelector);
}

/** 从焦点节点向上解析实际可编辑宿主，兼容富文本内部子节点、排除扩展 UI 与防止 Shadow DOM 环路。 */
export function deepActiveElement(doc: Document): Element | null {
    let active: Element | null = doc.activeElement;
    const visited = new Set<Element>();
    for (let depth = 0; active && depth < 16; depth++) {
        if (active.closest(excludedUi)) return null;
        visited.add(active);
        const next = active.shadowRoot?.activeElement;
        if (!next || visited.has(next)) return active;
        active = next;
    }
    return null;
}

export function resolveEditableTarget(element: Element | null, site: WritingSite): HTMLElement | null {
    if (!element) return null;
    if (isWritingEditor(element, site)) return element;
    if (element.matches('input, textarea, select, button, [role="button"]')) return null;
    const nearest = element.closest('[contenteditable], [role="textbox"][data-slate-editor="true"]');
    if (!nearest || nearest.getAttribute('contenteditable')?.toLowerCase() === 'false') return null;
    return isWritingEditor(nearest, site) ? nearest : null;
}

export function findEmailComposeBoundary(element: HTMLElement): Element | null {
    return element.querySelector(EMAIL_COMPOSE_BOUNDARY_SELECTOR);
}

export function hasManagedRichEditor(element: HTMLElement): boolean {
    return Boolean(closestDeep(element, managedRichEditorSelector));
}

export function hasRichMediaContent(element: HTMLElement): boolean {
    const boundary = findEmailComposeBoundary(element);
    if (!boundary) return element.querySelector(richMediaSelector) !== null;
    for (const media of Array.from(element.querySelectorAll(richMediaSelector))) {
        if (media === boundary || boundary.contains(media)) continue;
        // DOCUMENT_POSITION_FOLLOWING (4): 仅当富媒体位于签名/引用边界之前时才视为正文富媒体。
        if ((media.compareDocumentPosition(boundary) & 4) !== 0) return true;
    }
    return false;
}

export function hasComplexRichEditorStructure(element: HTMLElement): boolean {
    return hasRichMediaContent(element) || hasManagedRichEditor(element);
}

export function findReplyEditors(doc: Document, site: WritingSite, _url: string = doc.URL): HTMLElement[] {
    const profile = getWritingSiteProfile(site);
    if (!profile) return [];
    return querySelectorAllDeep<HTMLElement>(doc, profile.editorSelector)
        .filter(element => isWritingEditor(element, site))
        .slice(0, 12);
}

function actionIsVisible(element: HTMLElement): boolean {
    if (closestDeep(element, `${excludedUi}, ${hiddenContent}`)) return false;
    const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
    return typeof element.getClientRects !== 'function' || element.getClientRects().length > 0;
}

/** 返回当前编辑框所属操作区的原生发送/评论按钮；空稿禁用状态仍可定位。 */
export function findReplyActionAnchor(editor: HTMLElement, site: WritingSite): HTMLElement | null {
    const profile = getWritingSiteProfile(site);
    if (!profile || !isWritingEditor(editor, site)) return null;
    let scope = closestDeep(editor, profile.composerScopeSelector)
        ?? (site === 'github' ? closestDeep(editor, 'fieldset') : null);
    while (scope) {
        const useFieldsetOwner = site === 'github' && scope.matches('fieldset');
        const candidates = querySelectorAllDeep<HTMLElement>(scope, profile.actionSelector).filter(candidate => {
            if (!actionIsVisible(candidate)) return false;
            const owner = useFieldsetOwner
                ? closestDeep(candidate, 'fieldset')
                : closestDeep(candidate, profile.composerScopeSelector);
            return owner === scope;
        });
        if (candidates.length > 0) {
            const matched = candidates[0];
            return matched.matches('button, [role="button"]')
                ? matched
                : matched.closest<HTMLElement>('button, [role="button"]') ?? matched;
        }
        if (useFieldsetOwner) break;
        const nextScope = closestDeep(scope.parentElement ?? shadowHostOf(scope), profile.composerScopeSelector);
        if (!nextScope) break;
        const hasOtherEditor = querySelectorAllDeep<HTMLElement>(nextScope, profile.editorSelector)
            .some(other => other !== editor && isWritingEditor(other, site));
        if (hasOtherEditor) break;
        scope = nextScope;
    }
    return null;
}

const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

function textBeforeBoundary(element: HTMLElement, boundary: Element): string {
    const parts: string[] = [];
    let stopped = false;
    let pendingBreak = false;
    const visit = (node: Node) => {
        if (node === boundary) { stopped = true; return; }
        if (node.nodeType === 3) {
            const data = (node as Text).data;
            if (pendingBreak && data) {
                parts.push('\n');
                pendingBreak = false;
            }
            parts.push(data);
            return;
        }
        if (node.nodeType === 1) {
            const el = node as Element;
            if (el.tagName === 'BR') {
                parts.push('\n');
                pendingBreak = false;
                return;
            }
            const isBlock = el !== element && BLOCK_TAGS.has(el.tagName);
            if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
                pendingBreak = true;
            }
            for (const child of Array.from(el.childNodes)) {
                visit(child);
                if (stopped) return;
            }
        }
    };
    visit(element);
    return parts.join('');
}

export function editorText(element: HTMLElement): string {
    if (element.matches('input, textarea')) return (element as HTMLInputElement).value;
    const boundary = findEmailComposeBoundary(element);
    if (boundary) return textBeforeBoundary(element, boundary);
    return typeof element.innerText === 'string' ? element.innerText : element.textContent ?? '';
}

const normalizedSignature = (element: HTMLElement): string => editorText(element).replace(/\r\n?/gu, '\n').trim();

function samePageRoute(leftUrl: string, rightUrl: string): boolean {
    if (leftUrl === rightUrl) return true;
    try {
        const left = new URL(leftUrl);
        const right = new URL(rightUrl);
        return left.origin === right.origin && left.pathname === right.pathname;
    } catch {
        return false;
    }
}

function getEditorSelection(element: HTMLElement): Selection | null {
    const root = element.getRootNode?.();
    if (root && 'getSelection' in root && typeof (root as ShadowRoot & {getSelection?: () => Selection | null}).getSelection === 'function') {
        return (root as ShadowRoot & {getSelection: () => Selection | null}).getSelection();
    }
    return element.ownerDocument.getSelection?.() ?? null;
}

function collectTextNodes(root: Node): Text[] {
    const nodes: Text[] = [];
    const stack: Node[] = [];
    for (let i = root.childNodes.length - 1; i >= 0; i--) stack.push(root.childNodes[i]);
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.nodeType === 3) {
            nodes.push(current as Text);
        } else if (current.nodeType === 1) {
            for (let i = current.childNodes.length - 1; i >= 0; i--) stack.push(current.childNodes[i]);
        }
    }
    return nodes;
}

function resolveNodeTextOffset(element: HTMLElement, targetNode: Node, targetOffset: number): number | null {
    let total = 0;
    if (targetNode.nodeType === 3) {
        for (const textNode of collectTextNodes(element)) {
            if (textNode === targetNode) return total + Math.min(targetOffset, textNode.data.length);
            total += textNode.data.length;
        }
        return null;
    }
    const stopNode = targetNode.childNodes[targetOffset] ?? null;
    const stack: Node[] = [];
    for (let i = element.childNodes.length - 1; i >= 0; i--) stack.push(element.childNodes[i]);
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current === stopNode) break;
        if (current.nodeType === 3) {
            total += (current as Text).data.length;
        } else if (current.nodeType === 1) {
            for (let i = current.childNodes.length - 1; i >= 0; i--) stack.push(current.childNodes[i]);
        }
    }
    return total;
}

function createTextOffsetRange(element: HTMLElement, start: number, end: number): Range | null {
    const doc = element.ownerDocument;
    const textNodes = collectTextNodes(element);
    if (!textNodes.length || typeof doc.createRange !== 'function') return null;
    const range = doc.createRange();
    if (typeof range.setStart !== 'function' || typeof range.setEnd !== 'function') return null;
    let total = 0;
    let startSet = false;
    for (const textNode of textNodes) {
        const len = textNode.data.length;
        if (!startSet && start <= total + len) {
            range.setStart(textNode, Math.max(0, start - total));
            startSet = true;
        }
        if (end <= total + len) {
            range.setEnd(textNode, Math.max(0, end - total));
            return range;
        }
        total += len;
    }
    const last = textNodes[textNodes.length - 1];
    if (!startSet) range.setStart(last, last.data.length);
    range.setEnd(last, last.data.length);
    return range;
}

export interface EditorSnapshot {
    element: HTMLElement;
    signature: string;
    url: string;
    site: WritingSite;
    selectionStart?: number | null;
    selectionEnd?: number | null;
    selectedText?: string;
    truncated?: boolean;
}

function isRangePointAtOrAfterBoundary(container: Node, offset: number, boundary: Element, isEnd: boolean): boolean {
    if (container === boundary || boundary.contains(container)) return true;
    if ((boundary.compareDocumentPosition(container) & 4) !== 0) return true;
    if (container.nodeType === 1 && container.contains(boundary)) {
        const child = container.childNodes[offset];
        if (!child) return true;
        if (child === boundary) return !isEnd;
        return boundary.contains(child) || (boundary.compareDocumentPosition(child) & 4) !== 0;
    }
    return false;
}

export function captureEditor(element: HTMLElement, url: string, site: WritingSite = resolveWritingSite(url)): EditorSnapshot {
    const rawText = editorText(element);
    const truncated = rawText.length > DRAFT_MAX_LENGTH;
    if (element.matches('input, textarea')) {
        const input = element as HTMLInputElement | HTMLTextAreaElement;
        const selectionStart = typeof input.selectionStart === 'number' ? input.selectionStart : null;
        const selectionEnd = typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
        const selectedText = selectionStart !== null && selectionEnd !== null && selectionEnd > selectionStart
            ? input.value.slice(selectionStart, selectionEnd)
            : '';
        return {element, signature: normalizedSignature(element), url, site, selectionStart, selectionEnd, selectedText, truncated};
    }
    let selectionStart: number | null = null;
    let selectionEnd: number | null = null;
    let selectedText = '';
    const selection = getEditorSelection(element);
    if (selection && selection.rangeCount > 0 && typeof selection.getRangeAt === 'function') {
        const range = selection.getRangeAt(0);
        if (range && range.startContainer && range.endContainer && element.contains(range.startContainer) && element.contains(range.endContainer)) {
            const boundary = findEmailComposeBoundary(element);
            const crossesBoundary = Boolean(boundary && (
                isRangePointAtOrAfterBoundary(range.startContainer, range.startOffset, boundary, false)
                || isRangePointAtOrAfterBoundary(range.endContainer, range.endOffset, boundary, true)
            ));
            if (!crossesBoundary) {
                selectionStart = resolveNodeTextOffset(element, range.startContainer, range.startOffset);
                selectionEnd = resolveNodeTextOffset(element, range.endContainer, range.endOffset);
                selectedText = range.toString();
            }
        }
    }
    return {element, signature: normalizedSignature(element), url, site, selectionStart, selectionEnd, selectedText, truncated};
}

/** 关闭写作面板时恢复原编辑框焦点与先前光标/选区位置。 */
export function restoreEditorSelection(snapshot: EditorSnapshot): void {
    const element = snapshot.element;
    if (!element.isConnected) return;
    try {
        element.focus({preventScroll: true});
    } catch {
        element.focus();
    }
    if (element.matches('input, textarea')) {
        const input = element as HTMLInputElement | HTMLTextAreaElement;
        if (typeof snapshot.selectionStart === 'number' && typeof snapshot.selectionEnd === 'number' && typeof input.setSelectionRange === 'function') {
            const max = input.value.length;
            const start = Math.max(0, Math.min(snapshot.selectionStart, max));
            const end = Math.max(start, Math.min(snapshot.selectionEnd, max));
            input.setSelectionRange(start, end);
        }
        return;
    }
    if (typeof snapshot.selectionStart === 'number' && typeof snapshot.selectionEnd === 'number') {
        const range = createTextOffsetRange(element, snapshot.selectionStart, snapshot.selectionEnd);
        const selection = getEditorSelection(element);
        if (range && selection) {
            selection.removeAllRanges();
            selection.addRange(range);
        }
    }
}

function replyContextRoot(doc: Document, site: WritingSite, profile: WritingSiteProfile, editor?: HTMLElement): ParentNode | null {
    if (!editor) return doc;
    if (editor.ownerDocument !== doc || !editor.isConnected || !isWritingEditor(editor, site)) return null;
    if (site === 'github') {
        return closestDeep(editor, githubReviewThread)
            ?? closestDeep(editor, '.js-inline-comment-form') ?? closestDeep(editor, 'main');
    }
    return closestDeep(editor, profile.contextRootSelector);
}

function isCssHidden(element: Element): boolean {
    const style = element.ownerDocument.defaultView?.getComputedStyle?.(element);
    return style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse';
}

function visibleContextElements(root: ParentNode, selector: string): HTMLElement[] {
    const candidates = querySelectorAllDeep<HTMLElement>(root, selector)
        .filter(element => !closestDeep(element, `${hiddenContent}, [contenteditable], ${excludedUi}`) && element.getClientRects().length > 0 && !isCssHidden(element));
    const candidateSet = new Set(candidates);
    // 嵌套的匹配节点只保留外层；沿祖先与 Shadow 宿主链查询避免评论数增长时逐对比较。
    return candidates.filter(element => {
        let parent: Element | null = element.parentElement ?? shadowHostOf(element);
        while (parent) {
            if (candidateSet.has(parent as HTMLElement)) return false;
            parent = parent.parentElement ?? shadowHostOf(parent);
        }
        return true;
    });
}

function contextText(element: HTMLElement, limit: number): string {
    const fragments: string[] = [];
    let length = 0;
    let node: Node | null = element.firstChild;
    // 不克隆原帖，也不在行内子节点上调用 getComputedStyle 触发布局回流；仅按属性与已知排除规则遍历可见文本。
    while (node && length < limit) {
        if (node.nodeType === 3) {
            const value = node.textContent!;
            const text = (length ? value : value.trimStart()).slice(0, limit - length);
            fragments.push(text); length += text.length;
        } else if (node.nodeType === 1) {
            const child = node as Element;
            if (!child.matches(contextExcluded) && child.firstChild) {
                node = child.firstChild;
                continue;
            }
        }
        while (node && node !== element && !node.nextSibling) node = node.parentNode;
        if (!node || node === element) break;
        node = node.nextSibling;
    }
    return fragments.join('').trim();
}

function firstContextText(root: ParentNode, selector: string, limit: number, subjectInputSelector = ''): string {
    if (!selector) return '';
    for (const element of visibleContextElements(root, selector)) {
        // 仅显式命名的当前撰写窗口主题/标题字段可以读取 value，其余上下文只读取可见正文。
        const text = subjectInputSelector && element.matches(subjectInputSelector)
            ? (element as HTMLInputElement).value.trim()
            : contextText(element, limit);
        if (text) return text.slice(0, limit);
    }
    return '';
}

function githubPageIdentity(url: string): string {
    try {
        const parsed = new URL(url);
        const match = /^\/([\w.-]{1,100})\/([\w.-]{1,100})\/(issues|pull|discussions)\/(\d{1,12})(?:\/|$)/.exec(parsed.pathname);
        if (parsed.origin !== 'https://github.com' || !match) return '';
        const [, owner, repo, kind, number] = match;
        const kindLabel = kind === 'issues' ? 'Issue' : kind === 'pull' ? 'Pull Request' : 'Discussion';
        return `当前项目：${owner}/${repo}\n帖子类型：${kindLabel} #${number}\n页面地址：https://github.com/${owner}/${repo}/${kind}/${number}`;
    } catch { return ''; }
}

function githubNewIssueIdentity(url: string): string {
    try {
        const parsed = new URL(url);
        const match = /^\/([\w.-]{1,100})\/([\w.-]{1,100})\/(issues\/new|discussions\/new|compare)(?:\/|$)/.exec(parsed.pathname);
        if (parsed.origin !== 'https://github.com' || !match) return '';
        const [, owner, repo, kind] = match;
        const label = kind === 'issues/new' ? '新建 Issue' : kind === 'discussions/new' ? '新建 Discussion' : '新建 Pull Request';
        return `当前项目：${owner}/${repo}\n帖子类型：${label}`;
    } catch { return ''; }
}

function recentContextText(snippets: HTMLElement[], budget: number, authorContainerSelector: string, authorSelector: string): string {
    let remaining = budget;
    const texts: string[] = [];
    for (const element of snippets.slice(-12).reverse()) {
        const separatorLength = texts.length ? 2 : 0;
        if (remaining <= separatorLength) break;
        const body = contextText(element, remaining - separatorLength);
        if (!body) continue;
        const container = authorContainerSelector ? closestDeep(element, authorContainerSelector) : null;
        const author = container && authorSelector ? firstContextText(container, authorSelector, 100) : '';
        const text = `${author ? `回复作者：${author}\n` : ''}${body}`.slice(0, remaining - separatorLength);
        remaining -= text.length + separatorLength;
        texts.unshift(text);
    }
    return texts.join('\n\n');
}

function escapeCssIdentifier(value: string): string {
    return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(value)
        : value.replace(/["\\\n\r\f]/gu, '\\$&');
}

function genericEditorLabel(doc: Document, editor: HTMLElement): string {
    const aria = editor.getAttribute('aria-label')?.trim();
    if (aria) return aria.slice(0, 200);
    const id = editor.getAttribute('id')?.trim();
    let explicitLabel: HTMLLabelElement | null = null;
    if (id) {
        const labelSelector = `label[for="${escapeCssIdentifier(id)}"]`;
        const root = editor.getRootNode?.();
        if (root && root !== doc && 'querySelector' in root) {
            explicitLabel = (root as ShadowRoot).querySelector<HTMLLabelElement>(labelSelector);
        }
        explicitLabel ??= doc.querySelector<HTMLLabelElement>(labelSelector);
    }
    const label = explicitLabel ?? closestDeep(editor, 'label');
    if (label && !closestDeep(label, `${hiddenContent}, ${excludedUi}`) && !isCssHidden(label)) {
        const labelText = contextText(label, 200);
        if (labelText) return labelText;
    }
    return (editor.getAttribute('placeholder') ?? '').trim().slice(0, 200);
}

function selectGenericSnippets(scope: ParentNode, editor?: HTMLElement): HTMLElement[] {
    const editorInChrome = Boolean(editor && closestDeep(editor, genericChromeSelector));
    const candidates = visibleContextElements(scope, 'h1, h2, h3, p, blockquote, li')
        .filter(el => editorInChrome || !closestDeep(el, genericChromeSelector));
    if (!editor) return candidates.slice(0, 12);
    const preceding: HTMLElement[] = [];
    for (const el of candidates) {
        const position = editor.compareDocumentPosition(el);
        // 仅取编辑框之前且不包含编辑框自身的前置标题与段落，避免误采页脚或 Cookie 横幅。
        if ((position & 2) !== 0 && (position & 8) === 0) {
            preceding.push(el);
        }
    }
    return preceding.length > 0 ? preceding.slice(-12) : candidates.slice(0, 6);
}

function collectGenericContext(doc: Document, editor?: HTMLElement): string {
    if (editor && (editor.ownerDocument !== doc || !editor.isConnected || !isWritingEditor(editor, 'generic'))) return '';
    const title = (doc.title || '').trim().slice(0, 300);
    const label = editor ? genericEditorLabel(doc, editor) : '';
    const header = [
        title ? `页面标题：${title}` : '',
        label ? `输入提示：${label}` : '',
    ].filter(Boolean).join('\n');
    const scope = (editor ? closestDeep(editor, 'article, main, section, [role="main"], [role="dialog"], form') : null) ?? doc.body;
    const snippets = scope ? selectGenericSnippets(scope, editor) : [];
    const sections = header ? [header] : [];
    const remaining = Math.min(4000, DRAFT_MAX_LENGTH - header.length - (sections.length ? 2 : 0) - '页面参考：'.length);
    if (snippets.length && remaining > 0) {
        const text = recentContextText(snippets, remaining, '', '');
        if (text) sections.push(`页面参考：${text}`);
    }
    return sections.join('\n\n');
}

export function collectReplyContext(doc: Document, site: WritingSite, editor?: HTMLElement, url: string = doc.URL): string {
    if (site === 'generic') return collectGenericContext(doc, editor);
    const profile = getWritingSiteProfile(site);
    if (!profile) return '';
    const root = replyContextRoot(doc, site, profile, editor);
    if (!root) return '';
    const snippets = visibleContextElements(root, profile.snippetSelector);
    const inline = site === 'github' && Boolean(editor && closestDeep(editor, `${githubReviewThread}, .js-inline-comment-form`));
    const titleRoot = (site === 'github' || site === 'reddit') && editor ? closestDeep(editor, 'main') ?? root : root;
    const newIssue = site === 'github' && editor ? githubNewIssueIdentity(url) : '';
    const titleInput = newIssue
        ? closestDeep(editor!, '[data-testid="create-issue-form"], [data-testid="issue-create-pane"], form')
            ?.querySelector<HTMLInputElement>('input[name="issue[title]"], input#issue_title, input[name="discussion[title]"], input#discussion_title, input[name="pull_request[title]"], input#pull_request_title, input[data-testid="issue-title-input"], input[aria-label="Title"]')
        : null;
    const title = newIssue
        ? titleInput && !closestDeep(titleInput, `${hiddenContent}, ${excludedUi}`) && titleInput.getClientRects().length && !isCssHidden(titleInput) ? titleInput.value.trim().slice(0, 1000) : ''
        : firstContextText(titleRoot, profile.titleSelector, 1000, profile.subjectInputSelector);
    const original = site === 'github' && !inline ? snippets.find(element => element.closest(githubOriginalPost)) ?? snippets[0] : undefined;
    const starter = site === 'github' ? firstContextText(titleRoot, 'main [data-testid="issue-body"] [data-testid="issue-body-header-author"], main .js-issue .timeline-comment-header .author', 100) : '';
    const state = site === 'github' ? firstContextText(titleRoot, 'main [data-testid="header-state"], main .gh-header-meta .State', 100) : '';
    const header = [
        site === 'github' ? githubPageIdentity(url) || newIssue : '',
        title && profile.titleLabel ? `${profile.titleLabel}：${title}` : '',
        state ? `帖子状态：${state}` : '',
        starter ? `发起人：${starter}` : '',
    ].filter(Boolean).join('\n');
    const sections = header ? [header] : [];
    let remaining = DRAFT_MAX_LENGTH - header.length;
    const comments = snippets.filter(element => element !== original);
    const originalLimit = remaining - (sections.length ? 2 : 0) - '原帖：'.length;
    const originalText = original ? contextText(original, comments.length ? Math.min(4000, originalLimit) : originalLimit) : '';
    if (originalText) {
        const prefixLength = (sections.length ? 2 : 0) + '原帖：'.length;
        // 有回复时为原帖保留最多 4000 字；其余预算从最近回复向前分配，标题永远不参与裁剪。
        const body = originalText.slice(0, comments.length ? Math.min(4000, remaining - prefixLength) : remaining - prefixLength);
        sections.push(`原帖：${body}`); remaining -= prefixLength + body.length;
    }
    if (comments.length) {
        const text = recentContextText(
            comments,
            remaining - (sections.length ? 2 : 0) - profile.sectionLabel.length - 1,
            profile.authorContainerSelector,
            profile.authorSelector,
        );
        if (text) sections.push(`${profile.sectionLabel}：${text}`);
    }
    return sections.join('\n\n');
}

export function resolveInitialWritingIntent(site: WritingSite, url: string, draft: string, context: string): WritingIntent {
    if (draft.trim()) return 'polish';
    if (!site || site === 'generic' || site === 'notion') return 'draft';
    if (site === 'gmail' || site === 'outlook') return /(?:^|\n\n)当前邮件：/.test(context) ? 'reply' : 'draft';
    if (site === 'github') return !githubNewIssueIdentity(url) && Boolean(context.trim()) ? 'reply' : 'draft';
    return Boolean(context.trim()) ? 'reply' : 'draft';
}

function selectEditableTargetRange(element: HTMLElement, snapshot: EditorSnapshot, mode: WritingApplyMode): Range | null {
    const doc = element.ownerDocument;
    if (typeof doc.createRange !== 'function') return null;
    if (mode === 'replace-selection' && typeof snapshot.selectionStart === 'number' && typeof snapshot.selectionEnd === 'number' && snapshot.selectionEnd > snapshot.selectionStart) {
        const range = createTextOffsetRange(element, snapshot.selectionStart, snapshot.selectionEnd);
        if (range) return range;
    }
    const range = doc.createRange();
    const boundary = findEmailComposeBoundary(element);
    if (boundary && typeof range.setStart === 'function' && typeof range.setEndBefore === 'function') {
        range.setStart(element, 0);
        const prev = boundary.previousSibling;
        if (prev && prev.nodeType === 1 && prev.childNodes.length > 0 && typeof range.setEnd === 'function') {
            range.setEnd(prev, prev.childNodes.length);
        } else {
            range.setEndBefore(boundary);
        }
    } else {
        range.selectNodeContents(element);
    }
    if (mode === 'append' && typeof range.collapse === 'function') {
        range.collapse(false);
    }
    return range;
}

function buildCleanParagraphNodes(doc: Document, text: string): Node[] {
    if (!text) return [];
    const lines = text.split('\n');
    const nodes: Node[] = [];
    for (let i = 0; i < lines.length; i++) {
        if (i > 0) nodes.push(doc.createElement('br'));
        if (lines[i]) nodes.push(doc.createTextNode(lines[i]));
    }
    return nodes;
}

function boundaryTopLevelChild(element: HTMLElement, boundary: Element): ChildNode {
    let anchor: Node = boundary;
    while (anchor.parentNode && anchor.parentNode !== element) {
        anchor = anchor.parentNode;
    }
    return anchor as ChildNode;
}

function writePlainEditableFallback(
    element: HTMLElement,
    snapshot: EditorSnapshot,
    text: string,
    existing: string,
    mode: WritingApplyMode,
    boundary: Element | null,
): void {
    const doc = element.ownerDocument;
    const anchor = boundary ? boundaryTopLevelChild(element, boundary) : null;
    if (mode === 'append') {
        if (!text) return;
        const appendText = existing.trim() ? `\n\n${text}` : text;
        const nodes = buildCleanParagraphNodes(doc, appendText);
        if (anchor) {
            for (const node of nodes) element.insertBefore(node, anchor);
            element.insertBefore(doc.createElement('br'), anchor);
        } else {
            element.append(...nodes);
        }
        return;
    }
    if (
        mode === 'replace-selection'
        && typeof snapshot.selectionStart === 'number'
        && typeof snapshot.selectionEnd === 'number'
        && snapshot.selectionEnd > snapshot.selectionStart
    ) {
        const range = createTextOffsetRange(element, snapshot.selectionStart, snapshot.selectionEnd);
        if (range && typeof range.deleteContents === 'function' && typeof range.insertNode === 'function') {
            range.deleteContents();
            const fragment = doc.createDocumentFragment();
            for (const node of buildCleanParagraphNodes(doc, text)) fragment.appendChild(node);
            range.insertNode(fragment);
            return;
        }
    }
    const nodes = buildCleanParagraphNodes(doc, text);
    if (anchor) {
        while (element.firstChild && element.firstChild !== anchor) {
            element.firstChild.remove();
        }
        for (const node of nodes) element.insertBefore(node, anchor);
        if (text) element.insertBefore(doc.createElement('br'), anchor);
    } else {
        element.replaceChildren(...nodes);
    }
}

type DomWindow = Window & typeof globalThis;

const compactWhitespace = (value: string): string => value.replace(/\s+/gu, ' ').trim();

function dispatchInputEvent(element: HTMLElement, win: DomWindow, data: string): void {
    element.dispatchEvent(new win.InputEvent('input', {bubbles: true, composed: true, data, inputType: 'insertText'}));
}

function applyToTextControl(
    element: HTMLInputElement | HTMLTextAreaElement,
    snapshot: EditorSnapshot,
    text: string,
    mode: WritingApplyMode,
    win: DomWindow,
): void {
    const current = element.value;
    let start = 0;
    let end = current.length;
    let insertedText = text;
    if (mode === 'append') {
        const separator = current.trim() ? (element.tagName.toLowerCase() === 'input' ? ' ' : '\n\n') : '';
        start = current.length;
        end = current.length;
        insertedText = `${separator}${text}`;
    } else if (
        mode === 'replace-selection'
        && typeof snapshot.selectionStart === 'number'
        && typeof snapshot.selectionEnd === 'number'
        && snapshot.selectionEnd > snapshot.selectionStart
    ) {
        start = Math.max(0, Math.min(snapshot.selectionStart, current.length));
        end = Math.max(start, Math.min(snapshot.selectionEnd, current.length));
    }
    const fullText = `${current.slice(0, start)}${insertedText}${current.slice(end)}`;
    const caretPos = start + insertedText.length;

    let applied = false;
    element.focus();
    if (typeof element.setSelectionRange === 'function') {
        element.setSelectionRange(start, end);
        if (typeof element.ownerDocument.execCommand === 'function') {
            const ok = element.ownerDocument.execCommand('insertText', false, insertedText);
            if (ok && element.value === fullText) applied = true;
        }
    }
    if (!applied) {
        const prototype = element.tagName.toLowerCase() === 'textarea' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, fullText);
        dispatchInputEvent(element, win, insertedText);
    }
    if (typeof element.setSelectionRange === 'function') {
        element.setSelectionRange(caretPos, caretPos);
    }
    element.dispatchEvent(new win.Event('change', {bubbles: true}));
    snapshot.signature = normalizedSignature(element);
    snapshot.selectionStart = caretPos;
    snapshot.selectionEnd = caretPos;
    snapshot.selectedText = '';
}

function stripMarkdownForVerification(value: string): string {
    return compactWhitespace(
        value
            .replace(/^\s*```[^\n]*$/gmu, '')
            .replace(/^\s*(?:#{1,6}\s+|>\s?|(?:[-*+]|\d+\.)\s+)/gmu, '')
            .replace(/!?\[([^\]\n]+)\]\([^)\n]+\)/gu, '$1')
            .replace(/[*_~`]+/gu, ''),
    );
}

function isManagedPasteVerified(element: HTMLElement, before: string, expected: string, plainExpected: string): boolean {
    const after = normalizedSignature(element);
    if (after === before) return false;
    if (!expected) return true;
    const compactAfter = compactWhitespace(after);
    if (compactAfter.includes(expected)) return true;
    return Boolean(plainExpected) && compactAfter.includes(plainExpected);
}

function dispatchManagedPaste(
    element: HTMLElement,
    snapshot: EditorSnapshot,
    text: string,
    mode: WritingApplyMode,
    win: DomWindow,
): {dispatched: boolean; matched: boolean; before: string; expected: string; plainExpected: string} {
    const before = normalizedSignature(element);
    const expected = compactWhitespace(text);
    const plainExpected = isPlainTextWritingSite(snapshot.site) ? '' : stripMarkdownForVerification(text);
    const pasteText = mode === 'append' && before ? `\n\n${text}` : text;
    const ClipboardEventCtor = (win as unknown as {ClipboardEvent?: typeof ClipboardEvent}).ClipboardEvent;
    const DataTransferCtor = (win as unknown as {DataTransfer?: typeof DataTransfer}).DataTransfer;
    if (typeof ClipboardEventCtor !== 'function' || typeof DataTransferCtor !== 'function') {
        return {dispatched: false, matched: false, before, expected, plainExpected};
    }
    element.focus();
    const selection = getEditorSelection(element);
    const range = selectEditableTargetRange(element, snapshot, mode);
    if (range && selection) {
        selection.removeAllRanges();
        selection.addRange(range);
    }
    const dt = new DataTransferCtor();
    dt.setData('text/plain', pasteText);
    const pasteEvent = new ClipboardEventCtor('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dt,
    });
    element.dispatchEvent(pasteEvent);
    return {
        dispatched: true,
        matched: isManagedPasteVerified(element, before, expected, plainExpected),
        before,
        expected,
        plainExpected,
    };
}

function waitForManagedPasteSettle(
    element: HTMLElement,
    before: string,
    expected: string,
    plainExpected: string,
    win: DomWindow,
    timeoutMs = MANAGED_PASTE_SETTLE_MS,
): Promise<boolean> {
    return new Promise(resolve => {
        let done = false;
        let observer: MutationObserver | undefined;
        const finish = (matched: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            observer?.disconnect();
            resolve(matched);
        };
        const check = () => {
            if (isManagedPasteVerified(element, before, expected, plainExpected)) finish(true);
        };
        const ObserverCtor = win.MutationObserver ?? globalThis.MutationObserver;
        if (typeof ObserverCtor === 'function') {
            observer = new ObserverCtor(check);
            observer.observe(element, {childList: true, subtree: true, characterData: true});
        }
        const timer = setTimeout(() => {
            finish(isManagedPasteVerified(element, before, expected, plainExpected));
        }, timeoutMs);
        queueMicrotask(check);
    });
}

function validateDraftTarget(snapshot: EditorSnapshot, url: string, mode: WritingApplyMode): {win: DomWindow} | {error: string} {
    const element = snapshot.element;
    const win = element.ownerDocument.defaultView as DomWindow | null;
    if (!win || !samePageRoute(url, snapshot.url) || !element.isConnected || !isWritingEditor(element, snapshot.site)) {
        return {error: '原编辑框已关闭或页面已变化，请复制正文后自行粘贴。'};
    }
    if (normalizedSignature(element) !== snapshot.signature) {
        return {error: '原草稿已被修改。为保留你的新内容，请复制正文后自行粘贴。'};
    }
    if (!element.matches('input, textarea') && mode !== 'append' && hasRichMediaContent(element)) {
        return {error: '原草稿包含链接、附件或复杂格式，请复制正文后自行粘贴。'};
    }
    return {win};
}

function applyToPlainContentEditable(
    element: HTMLElement,
    snapshot: EditorSnapshot,
    text: string,
    mode: WritingApplyMode,
    win: DomWindow,
): void {
    const doc = element.ownerDocument;
    const boundary = findEmailComposeBoundary(element);
    const existing = editorText(element);
    const before = normalizedSignature(element);
    const insertedText = mode === 'append' && existing.trim() ? `\n\n${text}` : text;
    const expectedCompact = compactWhitespace(insertedText);
    element.focus();
    const selection = getEditorSelection(element);
    const range = selectEditableTargetRange(element, snapshot, mode);
    if (range && selection) {
        selection.removeAllRanges();
        selection.addRange(range);
    }
    const cmdOk = typeof doc.execCommand === 'function'
        && (insertedText ? doc.execCommand('insertText', false, insertedText) : doc.execCommand('delete', false));
    const afterCmd = normalizedSignature(element);
    const domUpdated = cmdOk && (
        insertedText
            ? (afterCmd !== before || compactWhitespace(afterCmd) === expectedCompact)
                && (!expectedCompact || compactWhitespace(afterCmd).includes(expectedCompact))
            : afterCmd === ''
    );
    if (!domUpdated) {
        writePlainEditableFallback(element, snapshot, text, existing, mode, boundary);
        dispatchInputEvent(element, win, insertedText);
    }
    element.dispatchEvent(new win.Event('change', {bubbles: true}));
    snapshot.signature = normalizedSignature(element);
    snapshot.selectedText = '';
}

export function applyWritingDraft(
    snapshot: EditorSnapshot,
    text: string,
    url: string,
    mode: WritingApplyMode = 'replace',
): string | undefined {
    const validated = validateDraftTarget(snapshot, url, mode);
    if ('error' in validated) return validated.error;
    const element = snapshot.element;
    if (element.matches('input, textarea')) {
        applyToTextControl(element as HTMLInputElement | HTMLTextAreaElement, snapshot, text, mode, validated.win);
        return undefined;
    }
    if (hasManagedRichEditor(element)) {
        const pasted = dispatchManagedPaste(element, snapshot, text, mode, validated.win);
        if (pasted.matched) {
            snapshot.signature = normalizedSignature(element);
            snapshot.selectedText = '';
            return undefined;
        }
        return '当前富文本编辑器由页面框架托管，请复制正文后自行粘贴。';
    }
    applyToPlainContentEditable(element, snapshot, text, mode, validated.win);
    return undefined;
}

/** 异步安全写回：针对微任务或下一帧异步提交粘贴的 ProseMirror/Lexical/Slate 编辑器提供最长 80ms 结算等待。 */
export async function applyWritingDraftAsync(
    snapshot: EditorSnapshot,
    text: string,
    url: string,
    mode: WritingApplyMode = 'replace',
): Promise<string | undefined> {
    const validated = validateDraftTarget(snapshot, url, mode);
    if ('error' in validated) return validated.error;
    const element = snapshot.element;
    if (element.matches('input, textarea') || !hasManagedRichEditor(element)) {
        return applyWritingDraft(snapshot, text, url, mode);
    }
    const pasted = dispatchManagedPaste(element, snapshot, text, mode, validated.win);
    if (!pasted.dispatched) {
        return '当前富文本编辑器由页面框架托管，请复制正文后自行粘贴。';
    }
    if (pasted.matched) {
        snapshot.signature = normalizedSignature(element);
        snapshot.selectedText = '';
        return undefined;
    }
    const settled = await waitForManagedPasteSettle(element, pasted.before, pasted.expected, pasted.plainExpected, validated.win);
    if (settled) {
        snapshot.signature = normalizedSignature(element);
        snapshot.selectedText = '';
        return undefined;
    }
    return '当前富文本编辑器由页面框架托管，请复制正文后自行粘贴。';
}
