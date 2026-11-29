/**
 * @file src/features/input-translation/content/editableHost.ts
 * 文件职责：为输入框翻译提供 contenteditable 编辑宿主（含 Lexical、ProseMirror、Draft.js、Slate、Quill 及 Gmail/Outlook 邮件编写框）的光标度量、光标前块级前缀提取与原生编辑写回。
 * 主要内容：按 textContent 口径读取编辑宿主文本与折叠光标偏移（光标落入邮件签名/引用区时拒绝三连度量），通过克隆 Range 配合 serializeEditableFragmentText 保留块级与 <br> 换行前缀，在邮件编写框存在签名或引用回复边界时自动把全文替换、末尾双语追加及双语恢复范围收束于边界之前，校验选区时按 Range.toString() 与起止偏移比较以避免真实浏览器 Selection.toString() 块换行失配，支持弯引号归一化双语局部恢复与单行 beforeinput 回退 paste。
 * 模块边界：不注册长期监听、不发送翻译请求，也不直接改写 innerText/innerHTML；资格判定、邮件边界查找、断连片段序列化与文本归一化来自 inputBox.ts，
 * 请求所有权、快照校验和提示 UI 由 content/index.ts 通过 isCurrent 回调提供。
 */
import {
    findEmailComposeBoundary,
    getDeepActiveElement,
    isCaretInOrAfterEmailBoundary,
    normalizeEditableText,
    serializeEditableFragmentText,
} from './inputBox';

export interface EditableCaretState {
    /** 归一化后的 textContent，只用于连续性比较，不作为翻译原文。 */
    text: string;
    /** 折叠光标之前的归一化字符数。 */
    caret: number;
}

export type EditableReplacementResult = 'replaced' | 'stale' | 'unsupported';
export type EditableSelectionMode = 'all' | 'start' | 'end' | 'trigger' | 'prefix' | 'suffix';

/** 选中全文后最多等待 selectionchange 的时间；未触发时仍继续校验选区。 */
export const EDITABLE_SELECTION_SYNC_TIMEOUT_MS = 120;
/** selectionchange 之后留给编辑器防抖同步模型选区的时间（Slate 使用 0ms 防抖）。 */
export const EDITABLE_SELECTION_SETTLE_MS = 16;
/** 合成粘贴被接管后检查请求状态的间隔、多步变更宽限窗口与 DOM 同步上限。 */
export const EDITABLE_PASTE_POLL_MS = 20;
export const EDITABLE_MUTATION_SETTLE_MS = 60;
export const EDITABLE_PASTE_SETTLE_LIMIT_MS = 300;

type SelectionRoot = Node & {getSelection?: () => Selection | null};
interface TextSegment {
    node: Text;
    endOffset: number;
}

function readEditableText(element: HTMLElement): string {
    return normalizeEditableText(element.textContent || '');
}

/** 读取编辑宿主所在树的选区；Chromium 的开放 Shadow DOM 通过 shadowRoot.getSelection 暴露真实光标。 */
function getEditableSelection(element: HTMLElement): Selection | null {
    const root = element.getRootNode?.() as SelectionRoot | undefined;
    if (root && root !== element.ownerDocument && typeof root.getSelection === 'function') {
        const rootSelection = root.getSelection();
        if (rootSelection) return rootSelection;
    }
    return element.ownerDocument?.getSelection?.() ?? null;
}

/** 以宿主 textContent 的归一化字符口径度量任意 Range 边界，允许编辑器改写节点表示。 */
function readEditableBoundaryOffset(element: HTMLElement, node: Node, offset: number): number {
    const prefix = element.ownerDocument.createRange();
    prefix.selectNodeContents(element);
    prefix.setEnd(node, offset);
    return normalizeEditableText(prefix.toString()).length;
}

/** 读取编辑宿主文本与折叠光标位置；选区不在宿主内、非折叠或落入邮件签名/引用区时返回 null。 */
export function readEditableCaretState(element: HTMLElement): EditableCaretState | null {
    const selection = getEditableSelection(element);
    const focusNode = selection?.focusNode;
    if (!selection || !selection.isCollapsed || !focusNode || !element.contains(focusNode)) return null;
    if (isCaretInOrAfterEmailBoundary(element, focusNode, selection.focusOffset)) return null;

    return {
        text: readEditableText(element),
        caret: readEditableBoundaryOffset(element, focusNode, selection.focusOffset),
    };
}

/**
 * 通过克隆宿主起点到当前折叠光标的 DOM Range 并序列化块级换行，提取光标前的真实可见前缀文本；
 * 保留段落与 <br> 换行（即使光标后仍有正文或邮件签名），供三连触发护栏精准识别空行与代码块。
 */
export function readEditablePrefixBeforeCaret(element: HTMLElement): string | null {
    const selection = getEditableSelection(element);
    const focusNode = selection?.focusNode;
    if (!selection || !selection.isCollapsed || !focusNode || !element.contains(focusNode)) return null;
    const range = element.ownerDocument.createRange();
    if (typeof range.setStart !== 'function'
        || typeof range.setEnd !== 'function'
        || typeof range.cloneContents !== 'function') {
        return null;
    }
    range.setStart(element, 0);
    range.setEnd(focusNode, selection.focusOffset);
    return serializeEditableFragmentText(range.cloneContents());
}

/** 推算宿主按默认行为在光标处插入一个触发符号后的状态。 */
export function insertIntoEditableCaretState(state: EditableCaretState, symbol: string): EditableCaretState {
    return {
        text: `${state.text.slice(0, state.caret)}${symbol}${state.text.slice(state.caret)}`,
        caret: state.caret + symbol.length,
    };
}

export function isSameEditableCaretState(
    current: EditableCaretState | null,
    expected: EditableCaretState,
): boolean {
    return current !== null && current.text === expected.text && current.caret === expected.caret;
}

/** 收集宿主内文档顺序文本节点片段；传入边界节点时在光标位置截断，用于跨节点定位触发符或首尾双语区间。 */
function collectTextSegments(
    root: Node,
    stopNode?: Node,
    stopOffset = 0,
): TextSegment[] {
    const segments: TextSegment[] = [];
    let stopped = false;
    const visit = (node: Node): void => {
        if (node === stopNode) {
            if (node.nodeType === 3) {
                segments.push({node: node as Text, endOffset: stopOffset});
            } else {
                const limit = Math.min(stopOffset, node.childNodes.length);
                for (let index = 0; index < limit; index += 1) visit(node.childNodes[index]!);
            }
            stopped = true;
            return;
        }
        if (node.nodeType === 3) {
            segments.push({node: node as Text, endOffset: (node.textContent || '').length});
            return;
        }
        for (let index = 0; index < node.childNodes.length; index += 1) {
            visit(node.childNodes[index]!);
            if (stopped) return;
        }
    };
    visit(root);
    return segments;
}

/** 统一富文本自动转换的弯引号与直引号，保持逐字符等长以用于双语局部恢复边界定位。 */
function normalizeEditableQuotes(text: string): string {
    return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

/** 从片段末尾按归一化字符回溯匹配目标文本，跳过零宽占位并兼容弯引号与跨分裂文本节点。 */
function findBackwardBoundary(segments: readonly TextSegment[], target: string): {node: Text; offset: number} | null {
    let collected = '';
    for (let index = segments.length - 1; index >= 0; index -= 1) {
        const {node, endOffset} = segments[index]!;
        const raw = node.textContent || '';
        const limit = Math.min(endOffset, raw.length);
        for (let pos = limit - 1; pos >= 0; pos -= 1) {
            const ch = normalizeEditableQuotes(normalizeEditableText(raw[pos]!));
            if (!ch) continue;
            collected = ch + collected;
            if (collected.length === target.length) {
                return collected === target ? {node, offset: pos} : null;
            }
        }
    }
    return null;
}

/** 从片段起点按归一化字符前向匹配目标文本，跳过零宽占位并兼容弯引号与跨分裂文本节点。 */
function findForwardBoundary(segments: readonly TextSegment[], target: string): {node: Text; offset: number} | null {
    let collected = '';
    for (let index = 0; index < segments.length; index += 1) {
        const {node, endOffset} = segments[index]!;
        const raw = node.textContent || '';
        const limit = Math.min(endOffset, raw.length);
        for (let pos = 0; pos < limit; pos += 1) {
            const ch = normalizeEditableQuotes(normalizeEditableText(raw[pos]!));
            if (!ch) continue;
            collected += ch;
            if (collected.length === target.length) {
                return collected === target ? {node, offset: pos + 1} : null;
            }
        }
    }
    return null;
}

/** 生成用于前缀/后缀匹配的候选串：统一弯引号，先尝试保留换行的原文本，再尝试块级渲染去换行形式。 */
function boundaryCandidates(raw: string): string[] {
    const normalized = normalizeEditableQuotes(normalizeEditableText(raw));
    if (!normalized) return [];
    const compact = normalized.replace(/[\r\n]/g, '');
    return compact && compact !== normalized ? [normalized, compact] : [normalized];
}

/** 把选区终点收束在邮件签名/引用边界之前；若前驱为非空正文块容器则落入该容器末尾，防止 Chromium execCommand 合并拆掉签名块。 */
function setRangeEndBeforeEmailBoundary(range: Range, boundary: Element): void {
    const prev = boundary.previousSibling;
    if (prev && prev.nodeType === 1 && prev.childNodes.length > 0) {
        range.setEnd(prev, prev.childNodes.length);
        return;
    }
    range.setEndBefore(boundary);
}

/** 按选区模式初始化范围；邮件编写框存在签名或引用回复边界时，把全文与末尾锚点收束在边界之前。 */
function selectEditableContent(
    element: HTMLElement,
    range: Range,
    selectionMode: EditableSelectionMode,
    boundary: Element | null,
): void {
    range.selectNodeContents(element);
    if (boundary && (selectionMode === 'all' || selectionMode === 'end')) {
        setRangeEndBeforeEmailBoundary(range, boundary);
    }
    if (selectionMode === 'end') range.collapse(false);
    if (selectionMode === 'start') range.collapse(true);
}

/** 等待编辑器处理本次选区变化；同时监听文档与开放 ShadowRoot 的 selectionchange，避免在 Shadow DOM 内空等超时。 */
function waitForSelectionSync(document: Document, root: Node, signal?: AbortSignal): Promise<boolean> {
    const extraTarget = root !== document && typeof (root as EventTarget).addEventListener === 'function'
        ? (root as EventTarget)
        : null;
    return new Promise((resolve) => {
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        const removeListeners = () => {
            document.removeEventListener('selectionchange', finish);
            extraTarget?.removeEventListener('selectionchange', finish);
        };
        const complete = (synced: boolean) => {
            clearTimeout(timer);
            clearTimeout(settleTimer);
            removeListeners();
            signal?.removeEventListener('abort', abort);
            resolve(synced);
        };
        const finish = () => {
            clearTimeout(timer);
            removeListeners();
            settleTimer = setTimeout(() => complete(true), EDITABLE_SELECTION_SETTLE_MS);
        };
        const abort = () => complete(false);
        const timer = setTimeout(finish, EDITABLE_SELECTION_SYNC_TIMEOUT_MS);
        document.addEventListener('selectionchange', finish);
        extraTarget?.addEventListener('selectionchange', finish);
        signal?.addEventListener('abort', abort, {once: true});
    });
}

/** beforeinput 让编辑器在提交前同步模型选区；execCommand 在 Chromium 中可能只派发 input，使模型与 DOM 分离。 */
function dispatchEditableBeforeInput(element: HTMLElement, range: Range, text: string): boolean {
    const view = element.ownerDocument.defaultView;
    if (!view || typeof view.InputEvent !== 'function') return false;
    // 部分编辑器会延后提交折叠光标处的单字符 insertText；此时再 paste 会在下一次输入重放该字符。
    // 单个非换行字符使用明确的替换意图，其他文本保留 insertText 的原始换行口径。
    const replaceCharacter = range.collapsed && text.length === 1 && !/[\r\n]/.test(text);
    let dataTransfer: DataTransfer | null = null;
    if (replaceCharacter) {
        if (typeof view.DataTransfer !== 'function') return false;
        dataTransfer = new view.DataTransfer();
        dataTransfer.setData('text/plain', text);
    }
    const targetRanges = typeof view.StaticRange === 'function' ? [new view.StaticRange({
        startContainer: range.startContainer,
        startOffset: range.startOffset,
        endContainer: range.endContainer,
        endOffset: range.endOffset,
    })] : [];
    const event = new view.InputEvent('beforeinput', {
        inputType: text === '' ? 'deleteContentBackward' : replaceCharacter ? 'insertReplacementText' : 'insertText',
        data: text === '' || replaceCharacter ? null : text,
        dataTransfer,
        targetRanges,
        bubbles: true,
        cancelable: true,
        composed: true,
    });
    element.dispatchEvent(event);
    return event.defaultPrevented;
}

/** 合成剪贴板事件只使用内存中的纯文本 DataTransfer，返回页面是否接管；cut 不访问系统剪贴板。 */
function dispatchEditableClipboard(element: HTMLElement, type: 'paste' | 'cut', text: string): boolean {
    const view = element.ownerDocument.defaultView;
    if (!view || typeof view.DataTransfer !== 'function' || typeof view.ClipboardEvent !== 'function') return false;
    const clipboardData = new view.DataTransfer();
    clipboardData.setData('text/plain', text);
    const event = new view.ClipboardEvent(type, {
        clipboardData,
        bubbles: true,
        cancelable: true,
        composed: true,
    });
    element.dispatchEvent(event);
    return event.defaultPrevented;
}

/** 编辑器可能把换行渲染成块节点、折叠多余空白或转换弯引号；确认写入时容忍这类无害表示差异。 */
function comparableEditableText(text: string): string {
    return normalizeEditableQuotes(normalizeEditableText(text))
        .replace(/[\r\n]/g, '')
        .replace(/[ \t]{2,}/g, ' ');
}

/** 等待被接管的模型写入落到 DOM；精确命中立即确认，中间删除/改写态给予短宽限窗口以兼容多步提交编辑器。 */
function waitForEditableChange(
    element: HTMLElement,
    before: string,
    expected: string,
    isCurrent: () => boolean,
    signal?: AbortSignal,
): Promise<EditableReplacementResult> {
    const comparableExpected = comparableEditableText(expected);
    return new Promise((resolve) => {
        let observer: MutationObserver | undefined;
        let checkTimer: ReturnType<typeof setTimeout> | undefined;
        let mismatchTimer: ReturnType<typeof setTimeout> | undefined;
        let limitTimer: ReturnType<typeof setTimeout> | undefined;
        const complete = (result: EditableReplacementResult) => {
            clearTimeout(checkTimer);
            clearTimeout(mismatchTimer);
            clearTimeout(limitTimer);
            observer?.disconnect();
            signal?.removeEventListener('abort', abort);
            resolve(result);
        };
        const check = (): boolean => {
            if (signal?.aborted) {
                complete('stale');
                return true;
            }
            const current = readEditableText(element);
            if (current !== before) {
                if (comparableEditableText(current) === comparableExpected) {
                    complete('replaced');
                    return true;
                }
                // 中间态（如富文本编辑器先删空选区再插入新内容）期间选区/快照会短暂失配，
                // 留出 60ms 宽限期等待第二步落稳；仅外部 signal 取消时立即退出。
                if (mismatchTimer === undefined) {
                    mismatchTimer = setTimeout(() => complete('stale'), EDITABLE_MUTATION_SETTLE_MS);
                }
                return false;
            }
            if (mismatchTimer !== undefined) {
                clearTimeout(mismatchTimer);
                mismatchTimer = undefined;
            }
            if (!isCurrent()) {
                complete('stale');
                return true;
            }
            return false;
        };
        const abort = () => complete('stale');
        if (check()) return;
        signal?.addEventListener('abort', abort, {once: true});
        const Observer = element.ownerDocument.defaultView?.MutationObserver;
        if (Observer) {
            observer = new Observer(() => { check(); });
            observer.observe(element, {childList: true, characterData: true, subtree: true});
        }
        const poll = () => {
            if (!check()) checkTimer = setTimeout(poll, EDITABLE_PASTE_POLL_MS);
        };
        checkTimer = setTimeout(poll, EDITABLE_PASTE_POLL_MS);
        limitTimer = setTimeout(() => complete('unsupported'), EDITABLE_PASTE_SETTLE_LIMIT_MS);
    });
}

/**
 * 用编辑器自己的编辑路径把选定范围替换为 text；首尾的空选区实现双语插入并保留原文结构，
 * prefix/suffix 模式仅删除双语恢复时的首尾译文区间，尽量完整保留原文富文本格式。
 * 步骤：聚焦并选定范围 → 等待编辑器同步选区 → 多行优先 paste，单行/删除优先 beforeinput（空文本再 cut）→ 未被接管时退回原生编辑命令。
 * isCurrent 在聚焦、选区改变与任何写入前重新校验；signal 能立即中断选区同步与 DOM 等待，并同步恢复仍由本次写回占用的选区。
 */
export async function replaceEditableText(
    element: HTMLElement,
    text: string,
    isCurrent: () => boolean,
    selectionMode: EditableSelectionMode = 'all',
    triggerSymbol = '',
    signal?: AbortSignal,
): Promise<EditableReplacementResult> {
    if (signal?.aborted || !isCurrent()) return 'stale';
    const document = element.ownerDocument;
    const selection = getEditableSelection(element);
    if (!selection) return 'unsupported';

    const boundary = findEmailComposeBoundary(element);
    const before = readEditableText(element);
    const range = document.createRange();
    selectEditableContent(element, range, selectionMode, boundary);
    const contentEnd = boundary
        ? (() => {
            const prefix = document.createRange();
            prefix.selectNodeContents(element);
            prefix.setEndBefore(boundary);
            return normalizeEditableText(prefix.toString()).length;
        })()
        : before.length;
    let expectedRangeStart = selectionMode === 'end' ? contentEnd : 0;
    let expectedRangeEnd = selectionMode === 'start' ? 0 : contentEnd;

    if (selectionMode === 'trigger') {
        // 连按的前两次（或 IME 已提交的三次）符号已经进入宿主，沿文本节点回溯精准选中并删除，不重写原文格式。
        const expectedTrigger = triggerSymbol.length === 1 ? triggerSymbol.repeat(2) : triggerSymbol;
        const focusNode = selection.focusNode;
        const focusOffset = selection.focusOffset;
        if (!selection.isCollapsed || !focusNode || !element.contains(focusNode) || !expectedTrigger) {
            return 'unsupported';
        }
        const segments = collectTextSegments(element, focusNode, focusOffset);
        const start = findBackwardBoundary(segments, expectedTrigger);
        if (!start) return 'unsupported';
        const triggerCaret = readEditableCaretState(element)!.caret;
        range.setStart(start.node, start.offset);
        range.setEnd(focusNode, focusOffset);
        expectedRangeStart = triggerCaret - expectedTrigger.length;
        expectedRangeEnd = triggerCaret;
    }
    if (selectionMode === 'prefix') {
        const segments = collectTextSegments(element);
        let matched: {node: Text; offset: number; length: number} | null = null;
        for (const candidate of boundaryCandidates(triggerSymbol)) {
            const end = findForwardBoundary(segments, candidate);
            if (end) {
                matched = {...end, length: candidate.length};
                break;
            }
        }
        if (!matched) return 'unsupported';
        range.setStart(element, 0);
        range.setEnd(matched.node, matched.offset);
        expectedRangeStart = 0;
        expectedRangeEnd = matched.length;
    }
    if (selectionMode === 'suffix') {
        const segments = boundary
            ? collectTextSegments(
                element,
                boundary.parentNode!,
                Array.from(boundary.parentNode!.childNodes).indexOf(boundary as ChildNode),
            )
            : collectTextSegments(element);
        let matched: {node: Text; offset: number; length: number} | null = null;
        for (const candidate of boundaryCandidates(triggerSymbol)) {
            const start = findBackwardBoundary(segments, candidate);
            if (start) {
                matched = {...start, length: candidate.length};
                break;
            }
        }
        if (!matched) return 'unsupported';
        range.setStart(matched.node, matched.offset);
        if (boundary) setRangeEndBeforeEmailBoundary(range, boundary);
        else range.setEnd(element, element.childNodes.length);
        expectedRangeStart = contentEnd - matched.length;
        expectedRangeEnd = contentEnd;
    }

    const selectedText = normalizeEditableText(range.toString());
    const expected = `${before.slice(0, expectedRangeStart)}${text}${before.slice(expectedRangeEnd)}`;
    const selectionMatches = () => {
        if (selectionMode === 'end' || selectionMode === 'start') {
            const caret = readEditableCaretState(element);
            return caret !== null && caret.caret === (selectionMode === 'start' ? 0 : contentEnd);
        }
        if (selection.rangeCount !== 1) return false;
        const currentRange = selection.getRangeAt(0);
        // 真实浏览器中 Selection.toString() 会在块元素间插入换行而 Range.toString() 不会；
        // 统一按 Range.toString() 与起点偏移校验，避免多段落 contenteditable 误判为 stale。
        return element.contains(currentRange.startContainer)
            && element.contains(currentRange.endContainer)
            && normalizeEditableText(currentRange.toString()) === selectedText
            && readEditableBoundaryOffset(element, currentRange.startContainer, currentRange.startOffset) === expectedRangeStart;
    };

    const beforeMarkup = element.innerHTML;
    const previousRanges = Array.from({length: selection.rangeCount}, (_, index) => {
        const previous = selection.getRangeAt(index);
        // Range 是 live 对象，节点移除会重定位端点；保留原节点引用才能识别模型重渲染。
        return {range: previous.cloneRange(), start: previous.startContainer, end: previous.endContainer};
    });
    const restoreOwnedSelection = () => {
        // 用户已移动光标、内容已改变或编辑器重新创建了原节点时，尊重当前编辑状态。
        if (!previousRanges.length || getDeepActiveElement(document) !== element
            || readEditableText(element) !== before || element.innerHTML !== beforeMarkup || !selectionMatches()
            || !previousRanges.every(previous => element.contains(previous.start) && element.contains(previous.end))) return;
        selection.removeAllRanges();
        previousRanges.forEach(previous => selection.addRange(previous.range));
    };
    // abort 回调必须同步还原，保证下一次用户键盘/IME 的默认编辑继续发生在原光标。
    signal?.addEventListener('abort', restoreOwnedSelection, {once: true});
    let result: EditableReplacementResult = 'unsupported';
    try {
        result = await (async (): Promise<EditableReplacementResult> => {
            // 步骤 1：先注册等待再改选区，确保捕获本次 selectionchange（兼容 ShadowRoot）。
            element.focus({preventScroll: true});
            if (signal?.aborted || !isCurrent()) return 'stale';
            const synced = waitForSelectionSync(document, element.getRootNode(), signal);
            selection.removeAllRanges();
            selection.addRange(range);
            if (!await synced || signal?.aborted || !isCurrent() || !selectionMatches()) return 'stale';

            const tryModelStep = async (dispatch: () => boolean): Promise<EditableReplacementResult | null> => {
                const handled = dispatch();
                if (handled || readEditableText(element) !== before) {
                    return await waitForEditableChange(element, before, expected, () => isCurrent() && selectionMatches(), signal);
                }
                if (signal?.aborted || !isCurrent() || !selectionMatches()) return 'stale';
                return null;
            };

            const isMultiline = text.includes('\n');
            if (isMultiline) {
                // 多行译文优先经 paste 交付编辑器模型，避免 insertText 把换行压平或拆成异常空块。
                const pasted = await tryModelStep(() => dispatchEditableClipboard(element, 'paste', text));
                if (pasted !== null) return pasted;
                const input = await tryModelStep(() => dispatchEditableBeforeInput(element, selection.getRangeAt(0), text));
                if (input !== null) return input;
            } else {
                // Slate 等编辑器会在 beforeinput 中同步刷新防抖/节流的模型选区；粘贴事件本身未必会同步。
                const input = await tryModelStep(() => dispatchEditableBeforeInput(element, selection.getRangeAt(0), text));
                if (input === 'replaced' || input === 'stale' || (input === 'unsupported' && text === '')) return input;
                if (input === 'unsupported') {
                    // Lexical/Slate/飞书等富文本可能拦截合成 beforeinput 却未提交；回退尝试 paste，但不退回 execCommand。
                    if (signal?.aborted || !isCurrent() || !selectionMatches()) return 'stale';
                    const pasted = await tryModelStep(() => dispatchEditableClipboard(element, 'paste', text));
                    return pasted ?? 'unsupported';
                }

                if (text === '') {
                    // 空粘贴在部分编辑器中是被接管的无操作；beforeinput/cut 明确表达删除意图。
                    const cut = await tryModelStep(() => dispatchEditableClipboard(element, 'cut', ''));
                    if (cut !== null) return cut;
                }

                // 步骤 2：富文本编辑器通常在 paste 中 preventDefault 并按自身模型插入文本。
                const pasted = await tryModelStep(() => dispatchEditableClipboard(element, 'paste', text));
                if (pasted !== null) return pasted;
            }

            // 步骤 3：普通 contenteditable 不处理模型事件，使用进入浏览器撤销栈的原生编辑命令。
            if (typeof document.execCommand !== 'function'
                || !document.execCommand(text === '' ? 'delete' : 'insertText', false, text)) return 'unsupported';
            if (signal?.aborted) return 'stale';
            return comparableEditableText(readEditableText(element)) === comparableEditableText(expected) ? 'replaced' : 'unsupported';
        })();
        return result;
    } finally {
        signal?.removeEventListener('abort', restoreOwnedSelection);
        if (result !== 'replaced') restoreOwnedSelection();
    }
}
