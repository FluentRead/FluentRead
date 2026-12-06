/**
 * @file src/features/writing-assistant/precheck/controller.ts
 * 文件职责：在网页编辑框中编排本地毫秒级写作预检的防抖调度、输入法 IME 组合态保护、原生 CSS.highlights 零 DOM 污染高亮与视口防遮挡定位。
 * 主要内容：监听输入与组合事件（180ms 防抖，IME 组合期间绝不打断或修改节点）；针对 contenteditable 优先注册仅含细腻波浪下划线的 fluentread-precheck-error / fluentread-precheck-style 与仅作用于当前激活项柔和微弱高亮的 fluentread-precheck-active 原生自定义高亮，保留撤销栈与宿主框架虚拟文档；单次遍历缓存 Range 避免布局抖动与重复 DOM 扫描，支持点击/光标聚焦定位命中问题、一键忽略此次/忽略此词与彻底卸载清理。
 * 模块边界：只管理编辑框预检状态、原生高亮注册表与纯几何定位计算，不发起网络请求或直接修改持久配置，写回操作由调用方复用既有编辑框写回管线执行。
 */

import {
    createWritingPrecheckEngine,
    type WritingPrecheckEngine,
    type WritingPrecheckIssue,
    type WritingPrecheckOptions,
} from '@/src/core/writing-precheck';

export const WRITING_PRECHECK_DEBOUNCE_MS = 180;
export const PRECHECK_HIGHLIGHT_ERROR_NAME = 'fluentread-precheck-error';
export const PRECHECK_HIGHLIGHT_STYLE_NAME = 'fluentread-precheck-style';
export const PRECHECK_HIGHLIGHT_ACTIVE_NAME = 'fluentread-precheck-active';
export const PRECHECK_HIGHLIGHT_STYLE_ID = 'fluentread-precheck-highlight-style';

export const PRECHECK_HIGHLIGHT_STYLE_CSS = [
    `::highlight(${PRECHECK_HIGHLIGHT_ERROR_NAME}){text-decoration:underline wavy var(--fr-danger,rgb(180 35 72));text-decoration-thickness:1.5px;text-underline-offset:3px;text-decoration-skip-ink:none}`,
    `::highlight(${PRECHECK_HIGHLIGHT_STYLE_NAME}){text-decoration:underline wavy var(--fr-info,rgb(37 99 166));text-decoration-thickness:1.25px;text-underline-offset:3px;text-decoration-skip-ink:none}`,
    `::highlight(${PRECHECK_HIGHLIGHT_ACTIVE_NAME}){background-color:color-mix(in srgb,var(--fr-color-brand,rgb(239 71 118)) 12%,transparent)}`,
].join('');

export interface PrecheckRect {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly width: number;
    readonly height: number;
}

export interface PrecheckViewport {
    readonly offsetLeft: number;
    readonly offsetTop: number;
    readonly width: number;
    readonly height: number;
}

export interface PrecheckCardPlacement {
    readonly left: number;
    readonly top: number;
    readonly placement: 'above' | 'below';
}

export interface HighlightRegistryLike {
    set(key: string, value: unknown): void;
    delete(key: string): boolean;
}

export interface WritingPrecheckState {
    readonly issues: readonly WritingPrecheckIssue[];
    readonly activeIssueIndex: number;
    readonly composing: boolean;
    readonly elapsedMs: number;
    readonly backendId: string;
    readonly highlightMode: 'css-highlights' | 'none';
}

export interface WritingPrecheckControllerOptions {
    readonly engine?: WritingPrecheckEngine;
    readonly debounceMs?: number;
    readonly checkOptions?: WritingPrecheckOptions;
    readonly onChange?: (state: WritingPrecheckState) => void;
    readonly highlightRegistry?: HighlightRegistryLike | null;
    readonly createHighlight?: (...ranges: AbstractRange[]) => unknown;
    readonly readEditorText?: (editor: HTMLElement) => string;
}

export interface WritingPrecheckController {
    attach(editor: HTMLElement): void;
    detach(): void;
    runNow(): Promise<WritingPrecheckState>;
    findIssueAtOffset(offset: number): number;
    setActiveIssueIndex(index: number): void;
    ignoreIssue(issueId: string): Promise<WritingPrecheckState>;
    ignoreWord(word: string): Promise<WritingPrecheckState>;
    getState(): WritingPrecheckState;
    getActiveIssueRect(): PrecheckRect | null;
    destroy(): void;
}

/** 计算就地修正浮卡的视口安全坐标，留出清晰呼吸间隙并在空间不足时自动上下翻转。 */
export function computePrecheckCardPosition(
    anchorRect: PrecheckRect,
    cardSize: {readonly width: number; readonly height: number},
    viewport: PrecheckViewport,
    margin = 12,
    gap = 12,
): PrecheckCardPlacement {
    const minLeft = viewport.offsetLeft + margin;
    const maxLeft = Math.max(minLeft, viewport.offsetLeft + viewport.width - cardSize.width - margin);
    const minTop = viewport.offsetTop + margin;
    const maxTop = Math.max(minTop, viewport.offsetTop + viewport.height - cardSize.height - margin);

    const belowTop = anchorRect.bottom + gap;
    const aboveTop = anchorRect.top - cardSize.height - gap;
    const fitsBelow = belowTop + cardSize.height <= viewport.offsetTop + viewport.height - margin;
    const fitsAbove = aboveTop >= minTop;
    const spaceBelow = viewport.offsetTop + viewport.height - margin - anchorRect.bottom;
    const spaceAbove = anchorRect.top - minTop;

    const placement: 'above' | 'below' = fitsBelow
        ? 'below'
        : fitsAbove || spaceAbove > spaceBelow
            ? 'above'
            : 'below';

    const rawTop = placement === 'below' ? belowTop : aboveTop;
    const left = Math.round(Math.max(minLeft, Math.min(anchorRect.left, maxLeft)));
    const top = Math.round(Math.max(minTop, Math.min(rawTop, maxTop)));
    return {left, top, placement};
}

function isInputOrTextarea(editor: HTMLElement): editor is HTMLInputElement | HTMLTextAreaElement {
    const tag = editor.tagName.toUpperCase();
    return tag === 'TEXTAREA' || tag === 'INPUT';
}

function defaultReadEditorText(editor: HTMLElement): string {
    if (isInputOrTextarea(editor)) return editor.value;
    return editor.textContent || '';
}

function collectEditorTextNodes(root: HTMLElement): Text[] {
    const nodes: Text[] = [];
    const stack: Node[] = [];
    for (let i = root.childNodes.length - 1; i >= 0; i--) {
        stack.push(root.childNodes[i]!);
    }
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.nodeType === 3) {
            nodes.push(current as Text);
        } else if (current.nodeType === 1) {
            for (let i = current.childNodes.length - 1; i >= 0; i--) {
                stack.push(current.childNodes[i]!);
            }
        }
    }
    return nodes;
}

function createTextNodeRangeBuilder(
    doc: Document | null | undefined,
    textNodes: readonly Text[],
): ((start: number, end: number) => Range | null) | null {
    if (typeof doc?.createRange !== 'function' || textNodes.length === 0) return null;
    const probe = doc.createRange();
    if (typeof probe?.setStart !== 'function' || typeof probe?.setEnd !== 'function') return null;
    let nodeIndex = 0;
    let nodeOffset = 0;
    let pendingProbe: Range | null = probe;
    return (start: number, end: number): Range | null => {
        if (start < nodeOffset) {
            nodeIndex = 0;
            nodeOffset = 0;
        }
        while (nodeIndex < textNodes.length && nodeOffset + textNodes[nodeIndex]!.data.length < start) {
            nodeOffset += textNodes[nodeIndex]!.data.length;
            nodeIndex += 1;
        }
        if (nodeIndex >= textNodes.length) return null;
        let endIndex = nodeIndex;
        let endOffset = nodeOffset;
        while (endIndex < textNodes.length && end > endOffset + textNodes[endIndex]!.data.length) {
            endOffset += textNodes[endIndex]!.data.length;
            endIndex += 1;
        }
        if (endIndex >= textNodes.length) return null;
        const range = pendingProbe ?? doc.createRange();
        pendingProbe = null;
        range.setStart(textNodes[nodeIndex]!, Math.max(0, start - nodeOffset));
        range.setEnd(textNodes[endIndex]!, Math.max(0, end - endOffset));
        return range;
    };
}

/** 将 UTF-16 字符偏移映射为 contenteditable 内的原生 DOM Range，绝不修改原 DOM 结构。 */
export function buildPrecheckTextRange(editor: HTMLElement, start: number, end: number): Range | null {
    if (isInputOrTextarea(editor)) return null;
    const textNodes = collectEditorTextNodes(editor);
    const buildRange = createTextNodeRangeBuilder(editor.ownerDocument, textNodes);
    return buildRange ? buildRange(start, end) : null;
}

function resolveDefaultHighlightRegistry(): HighlightRegistryLike | null {
    const cssApi = (globalThis as {CSS?: {highlights?: HighlightRegistryLike}}).CSS;
    return cssApi?.highlights ?? null;
}

function resolveDefaultCreateHighlight(): ((...ranges: AbstractRange[]) => unknown) | null {
    const HighlightCtor = (globalThis as {Highlight?: new (...ranges: AbstractRange[]) => unknown}).Highlight;
    return typeof HighlightCtor === 'function' ? (...ranges: AbstractRange[]) => new HighlightCtor(...ranges) : null;
}

function ensureHighlightStyle(doc: Document): void {
    if (!doc.head || doc.getElementById(PRECHECK_HIGHLIGHT_STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = PRECHECK_HIGHLIGHT_STYLE_ID;
    style.textContent = PRECHECK_HIGHLIGHT_STYLE_CSS;
    doc.head.appendChild(style);
}

function removeHighlightStyle(doc: Document | null | undefined): void {
    const existing = doc?.getElementById?.(PRECHECK_HIGHLIGHT_STYLE_ID);
    existing?.remove();
}

/** 创建绑定编辑框生命周期的本地预检控制器（180ms 防抖 + IME 保护 + CSS.highlights 渲染）。 */
export function createWritingPrecheckController(
    options: WritingPrecheckControllerOptions = {},
): WritingPrecheckController {
    const engine = options.engine ?? createWritingPrecheckEngine();
    const debounceMs = options.debounceMs ?? WRITING_PRECHECK_DEBOUNCE_MS;
    const readText = options.readEditorText ?? defaultReadEditorText;

    const ignoredIssueIds = new Set<string>(options.checkOptions?.ignoredIssueIds ?? []);
    const ignoredWords = new Set<string>(options.checkOptions?.ignoredWords ?? []);

    let editor: HTMLElement | null = null;
    let editorAbort: AbortController | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    let runToken = 0;
    let issueRanges: Array<Range | null> = [];

    let state: WritingPrecheckState = {
        issues: [],
        activeIssueIndex: -1,
        composing: false,
        elapsedMs: 0,
        backendId: engine.getBackendId(),
        highlightMode: 'none',
    };

    function getRegistry(): HighlightRegistryLike | null {
        return options.highlightRegistry !== undefined ? options.highlightRegistry : resolveDefaultHighlightRegistry();
    }

    function getCreateHighlight(): ((...ranges: AbstractRange[]) => unknown) | null {
        return options.createHighlight !== undefined ? options.createHighlight : resolveDefaultCreateHighlight();
    }

    function clearDebounce(): void {
        if (debounceTimer !== undefined) {
            clearTimeout(debounceTimer);
            debounceTimer = undefined;
        }
    }

    function clearHighlights(doc: Document | null | undefined): void {
        issueRanges = [];
        const registry = getRegistry();
        if (registry) {
            registry.delete(PRECHECK_HIGHLIGHT_ERROR_NAME);
            registry.delete(PRECHECK_HIGHLIGHT_STYLE_NAME);
            registry.delete(PRECHECK_HIGHLIGHT_ACTIVE_NAME);
        }
        removeHighlightStyle(doc);
    }

    function syncActiveHighlight(index: number): void {
        const registry = getRegistry();
        const createHighlight = getCreateHighlight();
        if (!registry || !createHighlight) return;
        const activeRange = index >= 0 ? issueRanges[index] ?? null : null;
        if (activeRange) registry.set(PRECHECK_HIGHLIGHT_ACTIVE_NAME, createHighlight(activeRange));
        else registry.delete(PRECHECK_HIGHLIGHT_ACTIVE_NAME);
    }

    function syncHighlights(
        targetEditor: HTMLElement,
        issues: readonly WritingPrecheckIssue[],
        activeIndex: number,
    ): 'css-highlights' | 'none' {
        const registry = getRegistry();
        const createHighlight = getCreateHighlight();
        if (!registry || !createHighlight || isInputOrTextarea(targetEditor)) {
            clearHighlights(targetEditor.ownerDocument);
            return 'none';
        }

        const doc = targetEditor.ownerDocument;
        const textNodes = issues.length > 0 ? collectEditorTextNodes(targetEditor) : [];
        const buildRange = createTextNodeRangeBuilder(doc, textNodes);
        const errorRanges: Range[] = [];
        const styleRanges: Range[] = [];
        issueRanges = buildRange
            ? issues.map(issue => {
                const range = buildRange(issue.start, issue.end);
                if (range) {
                    if (issue.severity === 'error') errorRanges.push(range);
                    else styleRanges.push(range);
                }
                return range;
            })
            : issues.map(() => null);

        if (errorRanges.length > 0 || styleRanges.length > 0) {
            ensureHighlightStyle(doc);
        } else {
            removeHighlightStyle(doc);
        }

        if (errorRanges.length > 0) registry.set(PRECHECK_HIGHLIGHT_ERROR_NAME, createHighlight(...errorRanges));
        else registry.delete(PRECHECK_HIGHLIGHT_ERROR_NAME);

        if (styleRanges.length > 0) registry.set(PRECHECK_HIGHLIGHT_STYLE_NAME, createHighlight(...styleRanges));
        else registry.delete(PRECHECK_HIGHLIGHT_STYLE_NAME);

        syncActiveHighlight(activeIndex);
        return 'css-highlights';
    }

    function emitState(next: WritingPrecheckState): WritingPrecheckState {
        state = next;
        options.onChange?.(state);
        return state;
    }

    async function runNow(): Promise<WritingPrecheckState> {
        clearDebounce();
        if (destroyed || !editor || !editor.isConnected || state.composing) {
            return state;
        }
        const currentEditor = editor;
        const token = ++runToken;
        const text = readText(currentEditor);
        const result = await engine.check(text, {
            ...options.checkOptions,
            ignoredIssueIds: [...ignoredIssueIds],
            ignoredWords: [...ignoredWords],
        });
        if (destroyed || token !== runToken || editor !== currentEditor || !currentEditor.isConnected || state.composing) {
            return state;
        }

        const nextIndex = result.issues.length === 0
            ? -1
            : state.activeIssueIndex >= 0 && state.activeIssueIndex < result.issues.length
                ? state.activeIssueIndex
                : 0;
        const highlightMode = syncHighlights(currentEditor, result.issues, nextIndex);

        return emitState({
            issues: result.issues,
            activeIssueIndex: nextIndex,
            composing: false,
            elapsedMs: result.elapsedMs,
            backendId: result.backendId,
            highlightMode,
        });
    }

    function scheduleCheck(): void {
        clearDebounce();
        debounceTimer = setTimeout(() => {
            debounceTimer = undefined;
            void runNow();
        }, debounceMs);
    }

    function detach(): void {
        const previousDoc = editor?.ownerDocument;
        runToken++;
        clearDebounce();
        editorAbort?.abort();
        editorAbort = null;
        editor = null;
        clearHighlights(previousDoc);
        emitState({
            issues: [],
            activeIssueIndex: -1,
            composing: false,
            elapsedMs: 0,
            backendId: engine.getBackendId(),
            highlightMode: 'none',
        });
    }

    function attach(target: HTMLElement): void {
        if (destroyed) return;
        if (editor === target) return;
        detach();
        editor = target;
        editorAbort = new AbortController();
        const {signal} = editorAbort;

        target.addEventListener('compositionstart', () => {
            runToken++;
            clearDebounce();
            emitState({...state, composing: true});
        }, {signal});

        target.addEventListener('compositionend', () => {
            emitState({...state, composing: false});
            scheduleCheck();
        }, {signal});

        target.addEventListener('input', event => {
            if ((event as InputEvent).isComposing || state.composing) return;
            scheduleCheck();
        }, {signal});

        scheduleCheck();
    }

    function findIssueAtOffset(offset: number): number {
        return state.issues.findIndex(issue => offset >= issue.start && offset <= issue.end);
    }

    function setActiveIssueIndex(index: number): void {
        if (index < -1 || index >= state.issues.length) return;
        syncActiveHighlight(index);
        emitState({...state, activeIssueIndex: index});
    }

    async function ignoreIssue(issueIdValue: string): Promise<WritingPrecheckState> {
        ignoredIssueIds.add(issueIdValue);
        return runNow();
    }

    async function ignoreWord(word: string): Promise<WritingPrecheckState> {
        const normalized = word.trim().toLowerCase();
        if (normalized) ignoredWords.add(normalized);
        return runNow();
    }

    function getActiveIssueRect(): PrecheckRect | null {
        if (!editor || !editor.isConnected) return null;
        const issue = state.issues[state.activeIssueIndex];
        if (!issue) return null;
        const range = issueRanges[state.activeIssueIndex] ?? buildPrecheckTextRange(editor, issue.start, issue.end);
        const rawRect = range?.getBoundingClientRect?.() ?? editor.getBoundingClientRect?.();
        if (!rawRect) return null;
        return {
            left: rawRect.left,
            top: rawRect.top,
            right: rawRect.right,
            bottom: rawRect.bottom,
            width: rawRect.width,
            height: rawRect.height,
        };
    }

    function destroy(): void {
        if (destroyed) return;
        detach();
        destroyed = true;
    }

    return {
        attach,
        detach,
        runNow,
        findIssueAtOffset,
        setActiveIssueIndex,
        ignoreIssue,
        ignoreWord,
        getState: () => state,
        getActiveIssueRect,
        destroy,
    };
}
