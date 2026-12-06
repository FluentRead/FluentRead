/**
 * @file src/features/writing-assistant/precheck/session.ts
 * 文件职责：编排写作助手「本地毫秒级预检 → 就地一键修复 / AI 深度润色整句」两段式会话状态与写回协调。
 * 主要内容：封装 createWritingPrecheckSession，整合 createWritingPrecheckController、applyPrecheckFix、extractSentenceContext 与 formatPrecheckHints；支持聚焦编辑框自动挂载、一键采纳后调用受控写回端口并刷新预检、忽略此次与忽略此词、以及生成有界 precheckHints 供 WritingPanel AI 深度润色无缝衔接。
 * 模块边界：不直接发起网络请求或直接修改持久设置，写回执行与 AI 面板打开均通过外部注入回调完成。
 */

import {
    applyPrecheckFix,
    extractSentenceContext,
    formatPrecheckHints,
    type WritingPrecheckIssue,
} from '@/src/core/writing-precheck';
import {
    createWritingPrecheckController,
    type PrecheckRect,
    type WritingPrecheckController,
    type WritingPrecheckControllerOptions,
    type WritingPrecheckState,
} from './controller';

export interface AiPolishEscalationPayload {
    readonly editor: HTMLElement;
    readonly sentence: string;
    readonly hints: readonly string[];
    readonly issue: WritingPrecheckIssue;
}

export interface WritingPrecheckSessionSnapshot {
    readonly visible: boolean;
    readonly issues: readonly WritingPrecheckIssue[];
    readonly activeIndex: number;
    readonly anchorRect: PrecheckRect | null;
    readonly elapsedMs: number;
    readonly composing: boolean;
    readonly highlightMode: 'css-highlights' | 'none';
}

export interface WritingPrecheckSessionOptions {
    readonly controllerOptions?: Omit<WritingPrecheckControllerOptions, 'onChange'>;
    readonly applyText: (editor: HTMLElement, nextText: string, issue: WritingPrecheckIssue) => Promise<boolean> | boolean;
    readonly readText?: (editor: HTMLElement) => string;
    readonly onEscalateAiPolish?: (payload: AiPolishEscalationPayload) => void;
    readonly onSnapshot?: (snapshot: WritingPrecheckSessionSnapshot) => void;
}

export interface WritingPrecheckSession {
    attachEditor(editor: HTMLElement): void;
    detachEditor(): void;
    openCardAtOffset(offset: number): boolean;
    closeCard(): void;
    navigate(nextIndex: number): void;
    acceptSuggestion(issue: WritingPrecheckIssue, replacement: string): Promise<boolean>;
    ignoreOnce(issue: WritingPrecheckIssue): Promise<void>;
    ignoreWord(word: string): Promise<void>;
    escalateToAiPolish(issue: WritingPrecheckIssue): AiPolishEscalationPayload | null;
    runNow(): Promise<WritingPrecheckSessionSnapshot>;
    getSnapshot(): WritingPrecheckSessionSnapshot;
    destroy(): void;
}

function defaultReadText(editor: HTMLElement): string {
    const tag = editor.tagName.toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
        return (editor as HTMLInputElement | HTMLTextAreaElement).value;
    }
    return editor.textContent || '';
}

/** 创建两段式写作预检会话控制器，负责问题卡片显隐、局部替换与升级 AI 深度润色。 */
export function createWritingPrecheckSession(
    options: WritingPrecheckSessionOptions,
): WritingPrecheckSession {
    const readText = options.readText ?? defaultReadText;
    let currentEditor: HTMLElement | null = null;
    let cardOpen = false;
    let destroyed = false;

    const controller: WritingPrecheckController = createWritingPrecheckController({
        ...options.controllerOptions,
        readEditorText: readText,
        onChange(state: WritingPrecheckState) {
            if (state.issues.length === 0 || state.composing) {
                cardOpen = false;
            }
            notify();
        },
    });

    function buildSnapshot(): WritingPrecheckSessionSnapshot {
        const state = controller.getState();
        const visible = cardOpen && !state.composing && state.issues.length > 0 && state.activeIssueIndex >= 0;
        return {
            visible,
            issues: state.issues,
            activeIndex: state.activeIssueIndex,
            anchorRect: visible ? controller.getActiveIssueRect() : null,
            elapsedMs: state.elapsedMs,
            composing: state.composing,
            highlightMode: state.highlightMode,
        };
    }

    function notify(): void {
        options.onSnapshot?.(buildSnapshot());
    }

    function attachEditor(editor: HTMLElement): void {
        if (destroyed) return;
        currentEditor = editor;
        cardOpen = false;
        controller.attach(editor);
    }

    function detachEditor(): void {
        currentEditor = null;
        cardOpen = false;
        controller.detach();
    }

    function openCardAtOffset(offset: number): boolean {
        const state = controller.getState();
        if (state.composing || state.issues.length === 0) return false;
        const matchedIndex = controller.findIssueAtOffset(offset);
        if (matchedIndex < 0) return false;
        controller.setActiveIssueIndex(matchedIndex);
        cardOpen = true;
        notify();
        return true;
    }

    function closeCard(): void {
        if (!cardOpen) return;
        cardOpen = false;
        notify();
    }

    function navigate(nextIndex: number): void {
        controller.setActiveIssueIndex(nextIndex);
    }

    async function acceptSuggestion(issue: WritingPrecheckIssue, replacement: string): Promise<boolean> {
        if (destroyed || !currentEditor) return false;
        const beforeText = readText(currentEditor);
        const nextText = applyPrecheckFix(beforeText, issue, replacement);
        const applied = await options.applyText(currentEditor, nextText, issue);
        if (!applied || destroyed) return false;
        await controller.runNow();
        if (controller.getState().issues.length === 0) {
            cardOpen = false;
            notify();
        }
        return true;
    }

    async function ignoreOnce(issue: WritingPrecheckIssue): Promise<void> {
        if (destroyed) return;
        await controller.ignoreIssue(issue.id);
    }

    async function ignoreWord(word: string): Promise<void> {
        if (destroyed) return;
        await controller.ignoreWord(word);
    }

    function escalateToAiPolish(issue: WritingPrecheckIssue): AiPolishEscalationPayload | null {
        if (destroyed || !currentEditor) return null;
        const fullText = readText(currentEditor);
        const sentence = extractSentenceContext(fullText, issue.start, issue.end);
        const hints = formatPrecheckHints(controller.getState().issues);
        const payload: AiPolishEscalationPayload = {
            editor: currentEditor,
            sentence: sentence || fullText,
            hints,
            issue,
        };
        cardOpen = false;
        notify();
        options.onEscalateAiPolish?.(payload);
        return payload;
    }

    async function runNow(): Promise<WritingPrecheckSessionSnapshot> {
        await controller.runNow();
        return buildSnapshot();
    }

    function destroy(): void {
        if (destroyed) return;
        destroyed = true;
        currentEditor = null;
        cardOpen = false;
        controller.destroy();
    }

    return {
        attachEditor,
        detachEditor,
        openCardAtOffset,
        closeCard,
        navigate,
        acceptSuggestion,
        ignoreOnce,
        ignoreWord,
        escalateToAiPolish,
        runNow,
        getSnapshot: buildSnapshot,
        destroy,
    };
}
