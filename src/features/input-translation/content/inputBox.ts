/**
 * @file src/features/input-translation/content/inputBox.ts
 * 文件职责：提供输入框快捷翻译使用的纯 DOM 判定、邮件签名/引用边界裁剪与光标位置判断、断连片段块级文本序列化、三连触发上下文护栏与提交守卫，统一处理非敏感 input、textarea、contenteditable/designMode 编辑宿主（含富文本编辑器）、Shadow DOM 与同源 iframe 深层焦点。
 * 主要内容：定义三连空格/等号/减号触发类型与半角/全角符号集，复用 deepActiveElement 并安全穿透同源 iframe，拦截敏感输入（密码、OTP、信用卡、数字键盘、CSS 掩码、inert）及跨 Shadow 边界的代码编辑器与扩展自身 UI，解析真实编辑宿主（尊重 contenteditable="false" 孤岛），在读取正文前裁剪 Gmail/Outlook 签名与引用回复区并通过 serializeEditableFragmentText 保留块级换行同时过滤 style/script/隐藏节点，判定光标是否落入签名/引用区，并校验空行缩进、行首分隔符与未闭合代码块围栏以防三连误触发。
 * 模块边界：该模块不注册事件、不发送翻译请求也不改变控件值；编辑宿主的光标度量与原生编辑写回位于 editableHost.ts，content/index.ts 负责生命周期与写回编排，后台 handler 负责翻译，函数保持可单测且不持有全局状态。
 */
import {deepActiveElement} from '@/src/shared/dom/editingTarget';

const TEXT_INPUT_TYPES = new Set(['text', 'search']);
const EDITABLE_HOST_VALUES = new Set(['', 'true', 'plaintext-only']);
const SENSITIVE_INPUT_MODES = new Set(['numeric', 'decimal', 'tel']);
// 代码编辑器常用连续空格缩进，整段替换还会破坏语法树与光标映射，保持由宿主自行处理（含 Monaco/Ace/CM5 隐藏 textarea）。
const CODE_EDITOR_SELECTOR = '.cm-content, .cm-editor, .monaco-editor, .ace_editor, .CodeMirror';
// 扩展自身浮层 UI（如写作助手面板与语言选择器）内的输入控件不能被输入框翻译劫持。
const FLUENT_READ_UI_SELECTOR = '[data-fluent-read-ui]';
// Gmail 与 Outlook 网页邮件编写框中的签名与引用回复链，翻译正文时应在其之前截断以完整保留。
export const EMAIL_COMPOSE_BOUNDARY_SELECTOR = '.gmail_signature, [data-smartmail="gmail_signature"], .gmail_signature_prefix, .gmail_quote, .gmail_extra, #Signature, [data-testid="Signature"], #appendonsend, #divRplyFwdMsg';
// Slate 在空块内渲染可见占位文本；仅剥离占位节点后再判断是否为空，避免误判已有正文的多块编辑器。
const SLATE_PLACEHOLDER_SELECTOR = '[data-slate-placeholder]';
const EMPTY_PLACEHOLDER_SELECTOR = '.ck-placeholder, [data-placeholder]';
const IGNORED_EDITABLE_CHARACTERS = /[\u200B\uFEFF]/g;
const TRIGGER_SYMBOLS: Readonly<Record<InputBoxTrigger, readonly string[]>> = {
    triple_space: [' ', '\u3000'],
    triple_equal: ['=', '＝'],
    triple_dash: ['-', '－'],
};

export {
    normalizeInputBoxTranslationInterval,
} from '@/src/core/config/inputTranslation';

export type InputBoxTrigger = 'triple_space' | 'triple_equal' | 'triple_dash';

export interface InputBoxSelection {
    start: number;
    end: number;
}

/** 找到 Shadow DOM 及同源 iframe 内真正获得焦点的元素。 */
export function getDeepActiveElement(rootDocument: Document = document): Element | null {
    let currentDoc: Document | null = rootDocument;
    let activeElement: Element | null = null;
    const visited = new Set<Document>();

    while (currentDoc && !visited.has(currentDoc)) {
        visited.add(currentDoc);
        activeElement = deepActiveElement(currentDoc);
        if (!activeElement || activeElement.tagName?.toLowerCase() !== 'iframe') break;
        try {
            const frameDocument = (activeElement as HTMLIFrameElement).contentDocument;
            if (!frameDocument) break;
            currentDoc = frameDocument;
        } catch {
            break;
        }
    }

    return activeElement;
}

/** 判断元素是否是原生 input/textarea 控件。 */
export function isFormControl(element: Element): element is HTMLInputElement | HTMLTextAreaElement {
    const tagName = element.tagName.toLowerCase();
    return tagName === 'input' || tagName === 'textarea';
}

function getShadowHost(element: Element): Element | null {
    const root = element.getRootNode?.();
    return root && 'host' in root ? (root as ShadowRoot).host : null;
}

/** 沿 DOM 与开放 ShadowRoot 宿主链检查自身或祖先是否匹配选择器。 */
function hasAncestorMatching(element: Element, selector: string): boolean {
    let current: Element | null = element;
    while (current) {
        if (current.closest?.(selector)) return true;
        current = getShadowHost(current);
    }
    return false;
}

/** ARIA 禁用也约束可聚焦后代；跨开放 ShadowRoot 时继续检查宿主及其祖先。 */
function isAriaDisabled(element: Element): boolean {
    let current: Element | null = element;
    while (current) {
        if (current.getAttribute('aria-disabled')?.toLowerCase() === 'true'
            || current.closest?.('[aria-disabled="true" i]')) return true;
        current = getShadowHost(current);
    }
    return false;
}

/** inert 区域内所有后代不可交互，跨开放 ShadowRoot 检查宿主及其祖先。 */
function isInert(element: Element): boolean {
    let current: Element | null = element;
    while (current) {
        if (current.getAttribute('inert') !== null || current.closest?.('[inert]')) return true;
        current = getShadowHost(current);
    }
    return false;
}

/** 拦截验证码、密码、信用卡号与账号等敏感 autocomplete 输入框。 */
function isSensitiveAutocomplete(element: Element): boolean {
    const autocomplete = element.getAttribute('autocomplete');
    if (!autocomplete) return false;
    return autocomplete.trim().toLowerCase().split(/\s+/).some(token =>
        token === 'one-time-code'
        || token === 'username'
        || token.includes('password')
        || token.startsWith('cc-'),
    );
}

/** 拦截纯数字/小数/电话键盘模式输入框（常用于验证码、金额与手机号）。 */
function isSensitiveInputMode(element: Element): boolean {
    const mode = element.getAttribute('inputmode');
    return Boolean(mode && SENSITIVE_INPUT_MODES.has(mode.trim().toLowerCase()));
}

/** 拦截单字符 OTP 格子输入框。 */
function isSingleCharOtpInput(element: HTMLInputElement): boolean {
    return element.getAttribute('maxlength')?.trim() === '1' || element.maxLength === 1;
}

/** 拦截通过 CSS -webkit-text-security 伪装为密码框的 text 输入框。 */
function hasTextSecurityMask(element: HTMLInputElement): boolean {
    if (element.type.toLowerCase() !== 'text') return false;
    const view = element.ownerDocument?.defaultView;
    if (!view || typeof view.getComputedStyle !== 'function') return false;
    try {
        const style = view.getComputedStyle(element);
        const value = style.getPropertyValue?.('-webkit-text-security')
            || (style as unknown as Record<string, string | undefined>).webkitTextSecurity
            || '';
        const normalized = value.trim().toLowerCase();
        return normalized !== '' && normalized !== 'none';
    } catch {
        return false;
    }
}

function isDesignModeDocument(doc: Document | null | undefined): boolean {
    return doc?.designMode?.toLowerCase() === 'on';
}

function isValidEditableHost(element: Element): element is HTMLElement {
    if (isInert(element) || hasAncestorMatching(element, FLUENT_READ_UI_SELECTOR)) return false;
    if (element.getAttribute('aria-readonly')?.toLowerCase() === 'true' || isAriaDisabled(element)) return false;
    if (isSensitiveAutocomplete(element) || isSensitiveInputMode(element)) return false;
    return !hasAncestorMatching(element, CODE_EDITOR_SELECTOR);
}

/**
 * 判断元素是否是可参与翻译的 contenteditable 或 designMode 编辑宿主，包括富文本编辑器。
 * 富文本写回不直接改写 innerText/innerHTML，而是交给 editableHost.ts 的原生编辑路径，
 * 由编辑器自己更新模型；只读声明、inert、敏感标记和代码编辑器保持不参与。
 */
export function isEditableHost(element: Element): element is HTMLElement {
    const value = element.getAttribute('contenteditable');
    if (value !== null) {
        return EDITABLE_HOST_VALUES.has(value.toLowerCase()) && isValidEditableHost(element);
    }
    const doc = element.ownerDocument;
    if (isDesignModeDocument(doc)
        && (element === doc.body || element === doc.documentElement)
        && !element.closest?.('[contenteditable="false" i]')) {
        return isValidEditableHost(element);
    }
    return false;
}

/**
 * 从任意焦点或事件节点解析真正可参与翻译的输入目标或编辑宿主；
 * 遇到 contenteditable="false" 孤岛时停止向上传播，不误判为外层可编辑宿主。
 */
export function resolveInputTarget(element: Element | null): HTMLElement | null {
    if (!element) return null;
    if (isFormControl(element)) return isInputElement(element) ? element : null;

    let outermostHost: HTMLElement | null = null;
    let current: Element | null = element;
    while (current) {
        const attr = current.getAttribute('contenteditable');
        if (attr !== null) {
            const lower = attr.toLowerCase();
            if (lower === 'false') {
                if (outermostHost) break;
                return null;
            }
            if (EDITABLE_HOST_VALUES.has(lower)) {
                outermostHost = current as HTMLElement;
            }
        }
        current = current.parentElement;
    }

    if (outermostHost) return isValidEditableHost(outermostHost) ? outermostHost : null;

    const doc = element.ownerDocument;
    if (isDesignModeDocument(doc)) {
        const host = doc.body || (element as HTMLElement);
        return isValidEditableHost(host) ? host : null;
    }
    return null;
}

/** 判断元素是否是可翻译的文本输入目标。 */
export function isInputElement(element: Element | null): element is HTMLElement {
    if (!element) return false;
    if ('disabled' in element && Boolean((element as HTMLInputElement).disabled)) return false;
    if ('readOnly' in element && Boolean((element as HTMLInputElement | HTMLTextAreaElement).readOnly)) return false;
    if (isInert(element)) return false;

    const tagName = element.tagName.toLowerCase();
    if (tagName === 'input' || tagName === 'textarea') {
        if (hasAncestorMatching(element, FLUENT_READ_UI_SELECTOR)) return false;
        if (element.getAttribute('aria-readonly')?.toLowerCase() === 'true' || isAriaDisabled(element)) return false;
        // disabled 属性不包含 fieldset 的继承状态；浏览器的伪类同时保留首个 legend 的可编辑例外。
        if (element.matches?.(':disabled')) return false;
        if (isSensitiveAutocomplete(element) || isSensitiveInputMode(element)) return false;
        if (tagName === 'input') {
            const input = element as HTMLInputElement;
            return TEXT_INPUT_TYPES.has(input.type.toLowerCase())
                && !isSingleCharOtpInput(input)
                && !hasTextSecurityMask(input);
        }
        return !hasAncestorMatching(element, CODE_EDITOR_SELECTOR);
    }

    return isEditableHost(element);
}

const SERIALIZE_SKIP_TAGS = new Set(['style', 'script', 'noscript', 'template']);
const SERIALIZE_BLOCK_TAGS = new Set([
    'div', 'p', 'li', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'tr',
]);

/** 查找邮件编写框内首个签名或引用回复边界节点，便于正文读写止步于签名之前。 */
export function findEmailComposeBoundary(element: HTMLElement): Element | null {
    return element.querySelector?.(EMAIL_COMPOSE_BOUNDARY_SELECTOR) ?? null;
}

/** 判断折叠光标是否落在邮件编写框的签名/引用回复区内部或其之后，避免在签名区触发正文翻译。 */
export function isCaretInOrAfterEmailBoundary(
    element: HTMLElement,
    focusNode: Node,
    focusOffset: number,
): boolean {
    const boundary = findEmailComposeBoundary(element);
    if (!boundary) return false;
    if (boundary === focusNode || boundary.contains?.(focusNode)) return true;

    const childTowardBoundary = new Map<Node, Node>();
    let current: Node = boundary;
    while (current !== element) {
        const parent = current.parentNode!;
        childTowardBoundary.set(parent, current);
        current = parent;
    }

    const directChild = childTowardBoundary.get(focusNode);
    if (directChild) {
        const boundaryIndex = Array.from(focusNode.childNodes).indexOf(directChild as ChildNode);
        return focusOffset > boundaryIndex;
    }

    let focusBranch: Node = focusNode;
    while (!childTowardBoundary.has(focusBranch.parentNode!)) {
        focusBranch = focusBranch.parentNode!;
    }
    const lca = focusBranch.parentNode!;
    const children = Array.from(lca.childNodes);
    return children.indexOf(focusBranch as ChildNode) > children.indexOf(childTowardBoundary.get(lca)! as ChildNode);
}

/** 仅保留克隆树中位于边界节点之前的文档内容，移除边界节点自身及其后续兄弟。 */
function truncateCloneAtBoundary(clone: HTMLElement, boundary: Element): void {
    let current: Node = boundary;
    while (current !== clone) {
        const parent = current.parentNode!;
        while (current.nextSibling) parent.removeChild(current.nextSibling);
        if (current === boundary) parent.removeChild(current);
        current = parent;
    }
}

function isHiddenSerializedElement(el: Element): boolean {
    const tag = el.tagName.toLowerCase();
    if (SERIALIZE_SKIP_TAGS.has(tag)) return true;
    if (el.getAttribute('hidden') !== null) return true;
    if (el.getAttribute('aria-hidden')?.toLowerCase() === 'true') return true;
    const styleAttr = el.getAttribute('style');
    return Boolean(styleAttr && /(?:^|;)\s*display\s*:\s*none\b/i.test(styleAttr));
}

/**
 * 把已截断或克隆的编辑宿主片段按块级换行口径序列化为纯文本，
 * 避免断连克隆节点上 innerText 退化为 textContent 而丢失段落换行或混入 style/script/隐藏节点文本。
 */
export function serializeEditableFragmentText(root: Node): string {
    let out = '';
    let pendingLineBreak = false;

    const flushLineBreak = (): void => {
        out += '\n';
        pendingLineBreak = false;
    };

    const visit = (node: Node, isRoot: boolean): void => {
        if (node.nodeType === 3) {
            const text = normalizeEditableText(node.textContent || '');
            if (!text) return;
            if (pendingLineBreak) flushLineBreak();
            out += text;
            return;
        }
        if (node.nodeType !== 1 && node.nodeType !== 11) return;
        if (!isRoot && node.nodeType === 1) {
            const el = node as Element;
            if (isHiddenSerializedElement(el)) return;
            const tag = el.tagName.toLowerCase();
            if (tag === 'br') {
                if (pendingLineBreak) flushLineBreak();
                out += '\n';
                return;
            }
            const isBlock = SERIALIZE_BLOCK_TAGS.has(tag);
            if (isBlock && out.length > 0 && !out.endsWith('\n')) flushLineBreak();
            for (const child of Array.from(el.childNodes)) visit(child, false);
            if (isBlock && out.length > 0 && !out.endsWith('\n')) pendingLineBreak = true;
            return;
        }
        for (const child of Array.from(node.childNodes)) visit(child, false);
    };

    visit(root, true);
    return out;
}

/** 统一编辑器内部的零宽占位与不换行空格，避免宿主表示差异进入原文或打断三连判定。 */
export function normalizeEditableText(text: string): string {
    return text.replace(IGNORED_EDITABLE_CHARACTERS, '').replace(/\u00A0/g, ' ');
}

/** 获取输入目标中的纯文本；编辑宿主按可见换行读取，裁剪 Gmail/Outlook 签名与引用并剔除空占位提示。 */
export function getInputBoxText(element: HTMLElement): string {
    if (isFormControl(element)) return element.value;

    const boundary = findEmailComposeBoundary(element);
    const hasSlatePlaceholder = Boolean(element.querySelector?.(SLATE_PLACEHOLDER_SELECTOR));
    if (boundary || hasSlatePlaceholder) {
        if (typeof element.cloneNode !== 'function') return '';
        const clone = element.cloneNode(true) as HTMLElement;
        if (boundary) {
            truncateCloneAtBoundary(clone, clone.querySelector(EMAIL_COMPOSE_BOUNDARY_SELECTOR)!);
        }
        if (hasSlatePlaceholder) {
            for (const node of Array.from(clone.querySelectorAll(SLATE_PLACEHOLDER_SELECTOR))) {
                node.remove();
            }
        }
        const stripped = serializeEditableFragmentText(clone);
        return stripped.trim() ? stripped : '';
    }

    const text = normalizeEditableText(element.innerText || element.textContent || '');
    if (!text.trim() && (element.getAttribute?.('data-placeholder') !== null
        || element.classList?.contains?.('ck-placeholder')
        || Boolean(element.querySelector?.(EMPTY_PLACEHOLDER_SELECTOR)))) {
        return '';
    }
    return text;
}

/**
 * 校验三连触发键是否位于可翻译正文上下文：
 * 空原文、当前行首仅含缩进空白（如空行按 3 空格缩进或输入 Markdown `---`/`===`）以及未闭合的代码块围栏内均跳过触发且不吞键。
 */
export function shouldAllowTripleTriggerContext(sourceText: string, textBeforeFirstTrigger: string): boolean {
    if (!sourceText.trim()) return false;
    const lastLineBreak = Math.max(textBeforeFirstTrigger.lastIndexOf('\n'), textBeforeFirstTrigger.lastIndexOf('\r'));
    const currentLinePrefix = textBeforeFirstTrigger.slice(lastLineBreak + 1);
    if (/^[ \t\u3000]*$/u.test(currentLinePrefix)) return false;
    const fenceMatches = textBeforeFirstTrigger.match(/^[ \t]*```[^`]*$/gmu);
    return !(fenceMatches && fenceMatches.length % 2 === 1);
}

/** 读取原生输入控件当前选区；编辑宿主的光标由 editableHost.ts 按文本度量读取。 */
export function getInputBoxSelection(element: HTMLElement): InputBoxSelection | null {
    if (!isFormControl(element)) return null;
    const valueLength = element.value.length;
    if (element.selectionStart === null || element.selectionEnd === null) return null;
    const start = typeof element.selectionStart === 'number'
        ? element.selectionStart
        : valueLength;
    const end = typeof element.selectionEnd === 'number'
        ? element.selectionEnd
        : start;
    return {start, end};
}

/** 计算一次触发键默认插入后，输入框将拥有的值和选区。 */
export function getInputBoxValueAfterInsertion(
    value: string,
    selection: InputBoxSelection,
    symbol: string,
): {value: string; selection: InputBoxSelection} {
    const start = Math.max(0, Math.min(selection.start, value.length));
    const end = Math.max(start, Math.min(selection.end, value.length));
    return {
        value: `${value.slice(0, start)}${symbol}${value.slice(end)}`,
        selection: {start: start + symbol.length, end: start + symbol.length},
    };
}

/** 只移除本次触发实际插入的字符区间，兼容半角与全角触发符并保留用户原有的同类符号。 */
export function removeInsertedTriggerSymbols(
    value: string,
    trigger: string,
    start: number,
    count = 2,
): string {
    const symbols = Object.hasOwn(TRIGGER_SYMBOLS, trigger)
        ? TRIGGER_SYMBOLS[trigger as InputBoxTrigger]
        : null;
    if (!symbols || count <= 0) return value;
    const safeStart = Math.max(0, Math.min(start, value.length));
    const end = safeStart + count;
    const inserted = value.slice(safeStart, end);
    if (inserted.length !== count || ![...inserted].every(char => symbols.includes(char))) return value;
    return `${value.slice(0, safeStart)}${value.slice(end)}`;
}

/**
 * 获取输入目标的提交快照。原生控件保留原始值；编辑宿主统一按归一化纯文本比较，
 * 避免拼写检查、Grammarly、光标标记或框架属性抖动误判为用户编辑并导致在途译文或恢复原文失效。
 */
export function getInputBoxValueSnapshot(element: HTMLElement): string {
    if (isFormControl(element)) return element.value;
    return getInputBoxText(element);
}

export interface InputBoxTranslationCommitState {
    signal: AbortSignal;
    expectedValue: string;
    currentValue: string;
    expectedConfigGeneration: number;
    currentConfigGeneration: number;
    isEnabled: boolean;
    isSiteDisabled: boolean;
    expectedEditGeneration?: number;
    currentEditGeneration?: number;
}

/** 判断一个异步输入框翻译结果是否仍可安全写回页面。 */
export function canCommitInputBoxTranslation(state: InputBoxTranslationCommitState): boolean {
    return !state.signal.aborted
        && state.isEnabled
        && !state.isSiteDisabled
        && state.currentConfigGeneration === state.expectedConfigGeneration
        && (state.expectedEditGeneration === undefined
            || state.currentEditGeneration === state.expectedEditGeneration)
        && state.currentValue === state.expectedValue;
}

/** 判断键盘事件是否经过 IME 过程键管线（如 Windows/Linux 中文输入法下的 Process/229）。 */
export function isImeProcessedKeyEvent(event: Pick<KeyboardEvent, 'key' | 'keyCode'>): boolean {
    return event.keyCode === 229 || event.key === 'Process' || event.key === 'Unidentified';
}

/** 为直接非 IME 按键确定预期插入的触发符号，保留全角等号/减号/空格。 */
export function resolveInputBoxTriggerSymbol(event: Pick<KeyboardEvent, 'key'>, trigger: InputBoxTrigger): string {
    const symbols = TRIGGER_SYMBOLS[trigger];
    return symbols.includes(event.key) ? event.key : symbols[0];
}

/** 校验原生控件在 IME 提交后是否恰好在原选区插入了单个有效触发符。 */
export function matchInsertedControlTriggerSymbol(
    beforeValue: string,
    beforeSelection: InputBoxSelection,
    afterValue: string,
    afterSelection: InputBoxSelection | null,
    trigger: InputBoxTrigger,
): string | null {
    if (!afterSelection) return null;
    for (const symbol of TRIGGER_SYMBOLS[trigger]) {
        const expected = getInputBoxValueAfterInsertion(beforeValue, beforeSelection, symbol);
        if (afterValue === expected.value
            && afterSelection.start === expected.selection.start
            && afterSelection.end === expected.selection.end) {
            return symbol;
        }
    }
    return null;
}

/** 校验编辑宿主在 IME 提交后是否恰好在原折叠光标处插入了单个有效触发符。 */
export function matchInsertedEditableTriggerSymbol(
    before: {text: string; caret: number},
    after: {text: string; caret: number} | null,
    trigger: InputBoxTrigger,
): string | null {
    if (!after) return null;
    for (const symbol of TRIGGER_SYMBOLS[trigger]) {
        const expectedText = `${before.text.slice(0, before.caret)}${symbol}${before.text.slice(before.caret)}`;
        if (after.text === expectedText && after.caret === before.caret + symbol.length) {
            return symbol;
        }
    }
    return null;
}

/** 判断一次键盘事件是否匹配当前的三连击触发方式（兼容全角符号与数字小键盘）。 */
export function matchesInputBoxTrigger(event: KeyboardEvent, trigger: InputBoxTrigger): boolean {
    switch (trigger) {
        case 'triple_space':
            return event.key === ' ' || event.key === '\u3000' || event.code === 'Space';
        case 'triple_equal':
            return event.key === '=' || event.key === '＝'
                || ((event.code === 'Equal' || event.code === 'NumpadEqual') && !event.shiftKey);
        case 'triple_dash':
            return event.key === '-' || event.key === '－'
                || ((event.code === 'Minus' || event.code === 'NumpadSubtract') && !event.shiftKey);
        default:
            return false;
    }
}
