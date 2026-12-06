/**
 * @file src/features/input-translation/content/triggerImeHelpers.ts
 * 文件职责：提供输入框三连触发序列与中文 IME 过程键状态机的共享类型定义、选区/光标连续性匹配以及 IME 暂存状态推进算法。
 * 主要内容：导出 TriggerSequence、PendingImeTrigger、PendingImeConsumeResult、resolveEditablePrefixBeforeTrigger、selectionMatches、isTriggerSequenceMatched、isPendingImeStillValid、buildPendingImeTrigger 与 advancePendingImeStep。
 * 模块边界：仅负责三连与 IME 触发状态的纯判定与结构构建，不持有定时器、不修改 DOM 也不注册事件监听；调用方为 ./triggerSequence.ts。
 */
import {
    isSameEditableCaretState,
    readEditableCaretState,
    readEditablePrefixBeforeCaret,
    type EditableCaretState,
} from './editableHost';
import {
    getInputBoxSelection,
    getInputBoxText,
    getInputBoxValueSnapshot,
    isFormControl,
    matchInsertedControlTriggerSymbol,
    matchInsertedEditableTriggerSymbol,
    removeInsertedTriggerSymbols,
    type InputBoxSelection,
    type InputBoxTrigger,
} from './inputBox';

// 原生控件按 value/选区区间校验连续插入；编辑宿主的块级 DOM 无法映射为 value 区间，
// 改用 textContent 口径的文本与折叠光标偏移校验，并在第一次插入前冻结可见原文。
export type TriggerSequence = {
    element: HTMLElement;
    trigger: InputBoxTrigger;
    insertedSymbols: string;
} & ({
    kind: 'control';
    insertedStart: number;
    expectedValue: string;
    expectedSelection: InputBoxSelection;
} | {
    kind: 'editable';
    sourceText: string;
    prefixBeforeTrigger: string;
    expectedCaret: EditableCaretState;
});

// 中文输入法空闲时按 = / - 常触发 Process(229)，keydown 阶段既无法阻止默认插入也未知最终全/半角符号；
// 改为记录按键前快照，待 input 或 compositionend 确认恰好插入单个触发符后再推进序列。
export type PendingImeTrigger = {
    element: HTMLElement;
    trigger: InputBoxTrigger;
    sawComposition: boolean;
} & ({
    kind: 'control';
    beforeValue: string;
    beforeSelection: InputBoxSelection;
} | {
    kind: 'editable';
    sourceText: string;
    prefixBeforeTrigger: string;
    beforeCaret: EditableCaretState;
});

export type PendingImeConsumeResult =
    | {status: 'none' | 'advanced'}
    | {status: 'triggered'; element: HTMLElement; sourceText: string; insertedSymbols: string};

/** 计算富文本编辑宿主中位于首个触发键之前的文本前缀，优先通过 DOM Range 克隆保留块级与 <br> 换行。 */
export function resolveEditablePrefixBeforeTrigger(
    element: HTMLElement,
    sourceText: string,
    caret: EditableCaretState,
): string {
    const domPrefix = readEditablePrefixBeforeCaret(element);
    if (domPrefix !== null) return domPrefix;
    const caretPrefix = caret.text.slice(0, caret.caret);
    if (caret.caret < caret.text.length) return caretPrefix;
    // Chromium 块级元素的 innerText 常带单个末尾换行；非空行末尾触发时不把它误判为新空行。
    return sourceText.endsWith('\n') && !sourceText.endsWith('\n\n') && !caretPrefix.endsWith('\n')
        ? sourceText.slice(0, -1)
        : sourceText;
}

export function selectionMatches(element: HTMLElement, expected: InputBoxSelection): boolean {
    const current = getInputBoxSelection(element);
    return current !== null
        && current.start === expected.start
        && current.end === expected.end;
}

export function isTriggerSequenceMatched(sequence: TriggerSequence): boolean {
    return sequence.kind === 'control'
        ? getInputBoxValueSnapshot(sequence.element) === sequence.expectedValue
            && selectionMatches(sequence.element, sequence.expectedSelection)
        : isSameEditableCaretState(readEditableCaretState(sequence.element), sequence.expectedCaret);
}

export function isPendingImeStillValid(pending: PendingImeTrigger): boolean {
    if (pending.sawComposition) return true;
    if (pending.kind === 'control') {
        const currentValue = getInputBoxValueSnapshot(pending.element);
        return (currentValue === pending.beforeValue && selectionMatches(pending.element, pending.beforeSelection))
            || matchInsertedControlTriggerSymbol(
                pending.beforeValue,
                pending.beforeSelection,
                currentValue,
                getInputBoxSelection(pending.element),
                pending.trigger,
            ) !== null;
    }
    const currentCaret = readEditableCaretState(pending.element);
    return isSameEditableCaretState(currentCaret, pending.beforeCaret)
        || matchInsertedEditableTriggerSymbol(pending.beforeCaret, currentCaret, pending.trigger) !== null;
}

export function buildPendingImeTrigger(
    element: HTMLElement,
    trigger: InputBoxTrigger,
    existingSequence: TriggerSequence | null,
): PendingImeTrigger | null {
    if (isFormControl(element)) {
        const beforeSelection = getInputBoxSelection(element);
        if (!beforeSelection) return null;
        return {
            kind: 'control',
            element,
            trigger,
            sawComposition: false,
            beforeValue: getInputBoxValueSnapshot(element),
            beforeSelection,
        };
    }
    const beforeCaret = readEditableCaretState(element);
    if (!beforeCaret) return null;
    const sourceText = existingSequence?.kind === 'editable'
        ? existingSequence.sourceText
        : getInputBoxText(element);
    const prefixBeforeTrigger = existingSequence?.kind === 'editable'
        ? existingSequence.prefixBeforeTrigger
        : resolveEditablePrefixBeforeTrigger(element, sourceText, beforeCaret);
    return {
        kind: 'editable',
        element,
        trigger,
        sawComposition: false,
        sourceText,
        prefixBeforeTrigger,
        beforeCaret,
    };
}

export interface PendingImeStepOutcome {
    keyPressCount: number;
    triggerSequence: TriggerSequence;
    sourceText: string;
    insertedSymbols: string;
    prefixBeforeTrigger: string;
}

export function advancePendingImeStep(
    pending: PendingImeTrigger,
    matchedSymbol: string,
    currentSnapshot: string,
    currentSequence: TriggerSequence | null,
    currentKeyPressCount: number,
): PendingImeStepOutcome {
    const element = pending.element;
    if (pending.kind === 'control') {
        const currentSelection = getInputBoxSelection(element)!;
        if (currentSequence?.kind === 'control') {
            currentSequence.insertedSymbols += matchedSymbol;
            currentSequence.expectedValue = currentSnapshot;
            currentSequence.expectedSelection = currentSelection;
            const insertedSymbols = currentSequence.insertedSymbols;
            const sourceText = removeInsertedTriggerSymbols(
                currentSnapshot, pending.trigger, currentSequence.insertedStart, insertedSymbols.length,
            );
            return {
                keyPressCount: currentKeyPressCount + 1,
                triggerSequence: currentSequence,
                sourceText,
                insertedSymbols,
                prefixBeforeTrigger: sourceText.slice(0, currentSequence.insertedStart),
            };
        }
        return {
            keyPressCount: 1,
            triggerSequence: {
                kind: 'control',
                element,
                trigger: pending.trigger,
                insertedStart: pending.beforeSelection.start,
                insertedSymbols: matchedSymbol,
                expectedValue: currentSnapshot,
                expectedSelection: currentSelection,
            },
            sourceText: pending.beforeValue,
            insertedSymbols: matchedSymbol,
            prefixBeforeTrigger: pending.beforeValue.slice(0, pending.beforeSelection.start),
        };
    }
    const currentCaret = readEditableCaretState(element)!;
    if (currentSequence?.kind === 'editable') {
        currentSequence.insertedSymbols += matchedSymbol;
        currentSequence.expectedCaret = currentCaret;
        return {
            keyPressCount: currentKeyPressCount + 1,
            triggerSequence: currentSequence,
            sourceText: currentSequence.sourceText,
            insertedSymbols: currentSequence.insertedSymbols,
            prefixBeforeTrigger: currentSequence.prefixBeforeTrigger,
        };
    }
    return {
        keyPressCount: 1,
        triggerSequence: {
            kind: 'editable',
            element,
            trigger: pending.trigger,
            insertedSymbols: matchedSymbol,
            sourceText: pending.sourceText,
            prefixBeforeTrigger: pending.prefixBeforeTrigger,
            expectedCaret: currentCaret,
        },
        sourceText: pending.sourceText,
        insertedSymbols: matchedSymbol,
        prefixBeforeTrigger: pending.prefixBeforeTrigger,
    };
}
