/**
 * @file src/features/input-translation/content/editableHost.ts
 * 文件职责：为输入框翻译提供 contenteditable 编辑宿主（含 Lexical、ProseMirror、Draft.js、Slate、Quill 及 Gmail/Outlook 邮件编写框）的选区同步、合成编辑事件派发与原生写回事务。
 * 主要内容：转发 editableHostRange 的光标与 Range 度量工具，协调 selectionchange 同步等待、beforeinput/paste/cut 模型写回与多步提交宽限观察，以及失败/中止时的原选区同步还原，最终导出 replaceEditableText。
 * 模块边界：不注册长期监听、不发送翻译请求，也不直接改写 innerText/innerHTML；选区/边界 Range 构建由 editableHostRange.ts 负责，资格判定与文本归一化来自 inputBox.ts，请求所有权和提示 UI 由 content/index.ts 通过 isCurrent 回调提供。
 */
import {getDeepActiveElement, normalizeEditableText} from './inputBox';
import {
    getEditableSelection,
    insertIntoEditableCaretState,
    isSameEditableCaretState,
    normalizeEditableQuotes,
    readEditableBoundaryOffset,
    readEditableCaretState,
    readEditablePrefixBeforeCaret,
    readEditableText,
    resolveEditableReplacementTarget,
    type EditableCaretState,
    type EditableSelectionMode,
} from './editableHostRange';

export {
    insertIntoEditableCaretState,
    isSameEditableCaretState,
    readEditableCaretState,
    readEditablePrefixBeforeCaret,
    type EditableCaretState,
    type EditableSelectionMode,
};

export type EditableReplacementResult = 'replaced' | 'stale' | 'unsupported';

/** 选中全文后最多等待 selectionchange 的时间；未触发时仍继续校验选区。 */
export const EDITABLE_SELECTION_SYNC_TIMEOUT_MS = 120;
/** selectionchange 之后留给编辑器防抖同步模型选区的时间（Slate 使用 0ms 防抖）。 */
export const EDITABLE_SELECTION_SETTLE_MS = 16;
/** 合成粘贴被接管后检查请求状态的间隔、多步变更宽限窗口与 DOM 同步上限。 */
export const EDITABLE_PASTE_POLL_MS = 20;
export const EDITABLE_MUTATION_SETTLE_MS = 60;
export const EDITABLE_PASTE_SETTLE_LIMIT_MS = 300;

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

function createSelectionMatcher(
    element: HTMLElement,
    selection: Selection,
    selectionMode: EditableSelectionMode,
    contentEnd: number,
    selectedText: string,
    expectedRangeStart: number,
): () => boolean {
    return () => {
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
}

interface EditableCommitParams {
    element: HTMLElement;
    selection: Selection;
    range: Range;
    before: string;
    expected: string;
    text: string;
    isCurrent: () => boolean;
    selectionMatches: () => boolean;
    signal?: AbortSignal;
}

async function runEditableCommitSteps(params: EditableCommitParams): Promise<EditableReplacementResult> {
    const {element, selection, range, before, expected, text, isCurrent, selectionMatches, signal} = params;
    const document = element.ownerDocument;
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

    if (text.includes('\n')) {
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

    const target = resolveEditableReplacementTarget(element, selection, selectionMode, triggerSymbol);
    if (!target) return 'unsupported';
    const {range, before, contentEnd, expectedRangeStart, expectedRangeEnd} = target;
    const selectedText = normalizeEditableText(range.toString());
    const expected = `${before.slice(0, expectedRangeStart)}${text}${before.slice(expectedRangeEnd)}`;
    const selectionMatches = createSelectionMatcher(
        element, selection, selectionMode, contentEnd, selectedText, expectedRangeStart,
    );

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
        result = await runEditableCommitSteps({
            element, selection, range, before, expected, text, isCurrent, selectionMatches, signal,
        });
        return result;
    } finally {
        signal?.removeEventListener('abort', restoreOwnedSelection);
        if (result !== 'replaced') restoreOwnedSelection();
    }
}
