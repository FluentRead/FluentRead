/**
 * @file src/features/input-translation/content/editableHostRange.ts
 * 文件职责：封装 contenteditable 编辑宿主的文本节点扫描、光标前前缀序列化、邮件签名边界收束以及各替换模式的 DOM Range 定位逻辑。
 * 主要内容：导出 readEditableText、getEditableSelection、readEditableBoundaryOffset、readEditableCaretState、readEditablePrefixBeforeCaret、insertIntoEditableCaretState、isSameEditableCaretState、normalizeEditableQuotes 与 resolveEditableReplacementTarget，支持全文/首尾插入、触发符回溯删除以及双语首尾局部恢复的精确选区构建。
 * 模块边界：仅做只读 DOM 选区/文本度量与 Range 边界计算，不修改宿主 DOM、不派发合成事件也不注册浏览器监听；邮件边界识别与断连片段序列化复用 ./inputBox。
 */
import {
    findEmailComposeBoundary,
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

export type EditableSelectionMode = 'all' | 'start' | 'end' | 'trigger' | 'prefix' | 'suffix';

type SelectionRoot = Node & {getSelection?: () => Selection | null};

interface TextSegment {
    node: Text;
    endOffset: number;
}

export interface EditableReplacementTarget {
    range: Range;
    before: string;
    contentEnd: number;
    expectedRangeStart: number;
    expectedRangeEnd: number;
}

export function readEditableText(element: HTMLElement): string {
    return normalizeEditableText(element.textContent || '');
}

/** 读取编辑宿主所在树的选区；Chromium 的开放 Shadow DOM 通过 shadowRoot.getSelection 暴露真实光标。 */
export function getEditableSelection(element: HTMLElement): Selection | null {
    const root = element.getRootNode?.() as SelectionRoot | undefined;
    if (root && root !== element.ownerDocument && typeof root.getSelection === 'function') {
        const rootSelection = root.getSelection();
        if (rootSelection) return rootSelection;
    }
    return element.ownerDocument?.getSelection?.() ?? null;
}

/** 以宿主 textContent 的归一化字符口径度量任意 Range 边界，允许编辑器改写节点表示。 */
export function readEditableBoundaryOffset(element: HTMLElement, node: Node, offset: number): number {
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
export function normalizeEditableQuotes(text: string): string {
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

function applyTriggerRange(
    element: HTMLElement,
    selection: Selection,
    range: Range,
    triggerSymbol: string,
): {expectedRangeStart: number; expectedRangeEnd: number} | null {
    // 连按的前两次（或 IME 已提交的三次）符号已经进入宿主，沿文本节点回溯精准选中并删除，不重写原文格式。
    const expectedTrigger = triggerSymbol.length === 1 ? triggerSymbol.repeat(2) : triggerSymbol;
    const focusNode = selection.focusNode;
    const focusOffset = selection.focusOffset;
    if (!selection.isCollapsed || !focusNode || !element.contains(focusNode) || !expectedTrigger) {
        return null;
    }
    const segments = collectTextSegments(element, focusNode, focusOffset);
    const start = findBackwardBoundary(segments, expectedTrigger);
    if (!start) return null;
    const triggerCaret = readEditableCaretState(element)!.caret;
    range.setStart(start.node, start.offset);
    range.setEnd(focusNode, focusOffset);
    return {
        expectedRangeStart: triggerCaret - expectedTrigger.length,
        expectedRangeEnd: triggerCaret,
    };
}

function applyBilingualBoundaryRange(
    element: HTMLElement,
    range: Range,
    selectionMode: 'prefix' | 'suffix',
    triggerSymbol: string,
    boundary: Element | null,
    contentEnd: number,
): {expectedRangeStart: number; expectedRangeEnd: number} | null {
    const segments = selectionMode === 'suffix' && boundary
        ? collectTextSegments(
            element,
            boundary.parentNode!,
            Array.from(boundary.parentNode!.childNodes).indexOf(boundary as ChildNode),
        )
        : collectTextSegments(element);
    let matched: {node: Text; offset: number; length: number} | null = null;
    for (const candidate of boundaryCandidates(triggerSymbol)) {
        const found = selectionMode === 'prefix'
            ? findForwardBoundary(segments, candidate)
            : findBackwardBoundary(segments, candidate);
        if (found) {
            matched = {...found, length: candidate.length};
            break;
        }
    }
    if (!matched) return null;
    if (selectionMode === 'prefix') {
        range.setStart(element, 0);
        range.setEnd(matched.node, matched.offset);
        return {expectedRangeStart: 0, expectedRangeEnd: matched.length};
    }
    range.setStart(matched.node, matched.offset);
    if (boundary) setRangeEndBeforeEmailBoundary(range, boundary);
    else range.setEnd(element, element.childNodes.length);
    return {expectedRangeStart: contentEnd - matched.length, expectedRangeEnd: contentEnd};
}

/** 构造本次富文本写回或局部删除对应的 DOM Range 与归一化起止偏移，无法精确定位时返回 null。 */
export function resolveEditableReplacementTarget(
    element: HTMLElement,
    selection: Selection,
    selectionMode: EditableSelectionMode,
    triggerSymbol: string,
): EditableReplacementTarget | null {
    const document = element.ownerDocument;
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

    if (selectionMode === 'trigger') {
        const bounds = applyTriggerRange(element, selection, range, triggerSymbol);
        if (!bounds) return null;
        return {range, before, contentEnd, ...bounds};
    }
    if (selectionMode === 'prefix' || selectionMode === 'suffix') {
        const bounds = applyBilingualBoundaryRange(element, range, selectionMode, triggerSymbol, boundary, contentEnd);
        if (!bounds) return null;
        return {range, before, contentEnd, ...bounds};
    }
    return {
        range,
        before,
        contentEnd,
        expectedRangeStart: selectionMode === 'end' ? contentEnd : 0,
        expectedRangeEnd: selectionMode === 'start' ? 0 : contentEnd,
    };
}
