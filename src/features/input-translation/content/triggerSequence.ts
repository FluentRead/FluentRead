/**
 * @file src/features/input-translation/content/triggerSequence.ts
 * 文件职责：维护输入框翻译的三连触发符与中文 IME 过程键状态机，协调连续符号推进、触发符回溯清理以及输入/组合/选区/剪贴板事件响应。
 * 主要内容：导出 InputTriggerSequenceController；组合 triggerImeHelpers 中的匹配与 IME 状态计算，管理定时器重置、三连符号清理以及 DOM 事件处理方法，供 content/index.ts 装配监听。
 * 模块边界：仅负责触发序列运行态控制与事件路由，不直接渲染提示 UI 或发送后台翻译消息；会话状态由 sessionState.ts 提供，IME 纯判定逻辑归属 triggerImeHelpers.ts。
 */
import {
    insertIntoEditableCaretState,
    isSameEditableCaretState,
    readEditableCaretState,
    replaceEditableText,
} from './editableHost';
import {
    getDeepActiveElement,
    getInputBoxSelection,
    getInputBoxText,
    getInputBoxValueAfterInsertion,
    getInputBoxValueSnapshot,
    isFormControl,
    isInputElement,
    matchInsertedControlTriggerSymbol,
    matchInsertedEditableTriggerSymbol,
    normalizeInputBoxTranslationInterval,
    removeInsertedTriggerSymbols,
    resolveInputTarget,
    shouldAllowTripleTriggerContext,
    type InputBoxTrigger,
} from './inputBox';
import type {InputTranslationSessionState} from './sessionState';
import {
    advancePendingImeStep,
    buildPendingImeTrigger,
    isPendingImeStillValid,
    isTriggerSequenceMatched,
    resolveEditablePrefixBeforeTrigger,
    selectionMatches,
    type PendingImeConsumeResult,
    type PendingImeTrigger,
    type TriggerSequence,
} from './triggerImeHelpers';

export class InputTriggerSequenceController {
    private readonly session: InputTranslationSessionState;
    private readonly signal: AbortSignal;
    private readonly onTriggerTranslation: (element: HTMLElement, sourceText: string) => Promise<void>;

    keyPressCount = 0;
    private keyPressTimer: ReturnType<typeof setTimeout> | null = null;
    triggerSequence: TriggerSequence | null = null;
    pendingImeTrigger: PendingImeTrigger | null = null;
    composingElement: HTMLElement | null = null;

    constructor(
        session: InputTranslationSessionState,
        signal: AbortSignal,
        onTriggerTranslation: (element: HTMLElement, sourceText: string) => Promise<void>,
    ) {
        this.session = session;
        this.signal = signal;
        this.onTriggerTranslation = onTriggerTranslation;
    }

    resetKeyPresses = (): void => {
        this.keyPressCount = 0;
        this.triggerSequence = null;
        this.pendingImeTrigger = null;
        if (this.keyPressTimer) {
            clearTimeout(this.keyPressTimer);
            this.keyPressTimer = null;
        }
    };

    clearInputSequence = (): void => {
        this.composingElement = null;
        this.resetKeyPresses();
    };

    scheduleKeyPressReset(): void {
        if (this.keyPressTimer) clearTimeout(this.keyPressTimer);
        this.keyPressTimer = setTimeout(
            this.resetKeyPresses,
            normalizeInputBoxTranslationInterval(this.session.deps.config.inputBoxTranslationInterval),
        );
    }

    activeEventElement(event: Event): HTMLElement | null {
        const composedPath = event.composedPath?.();
        if (composedPath) {
            for (const item of composedPath) {
                if (typeof (item as Element)?.tagName === 'string') {
                    const resolved = resolveInputTarget(item as Element);
                    if (resolved) return resolved;
                }
            }
        }
        const target = event.target;
        if (target && typeof (target as Element).tagName === 'string') {
            const resolved = resolveInputTarget(target as Element);
            if (resolved) return resolved;
        }
        return resolveInputTarget(getDeepActiveElement(this.session.deps.document));
    }

    async triggerTripleTranslation(
        element: HTMLElement,
        sourceText: string,
        insertedSymbols: string,
    ): Promise<void> {
        const {session, signal} = this;
        const {deps} = session;
        const controlCleanupRange = isFormControl(element)
            && this.triggerSequence?.kind === 'control'
            && this.triggerSequence.element === element
            ? {start: this.triggerSequence.insertedStart, end: this.triggerSequence.insertedStart + insertedSymbols.length}
            : undefined;
        this.resetKeyPresses();
        if (signal.aborted || !isInputElement(element) || element.isConnected === false) return;
        session.cancelActiveSession();
        const generation = deps.readConfigGeneration();
        const cleanupRequestId = session.activeRequestId;
        if (isFormControl(element)) {
            const isCleanupCurrent = () => !signal.aborted
                && cleanupRequestId === session.activeRequestId
                && generation === deps.readConfigGeneration()
                && session.isEnabled()
                && !deps.isSiteDisabled();
            const cleaned = controlCleanupRange
                ? await session.writeOwnedText(element, '', isCleanupCurrent, 'replace', controlCleanupRange)
                : await session.writeOwnedText(element, sourceText, isCleanupCurrent);
            if (!cleaned || cleanupRequestId !== session.activeRequestId
                || generation !== deps.readConfigGeneration() || !session.isEnabled()) return;
            await this.onTriggerTranslation(element, sourceText);
            return;
        }
        const snapshot = getInputBoxValueSnapshot(element);
        const editGeneration = session.readEditGeneration(element);
        const cleanupController = new AbortController();
        session.sessionDirty = true;
        session.activeController = cleanupController;
        session.activeElement = element;
        const token = Symbol('trigger-cleanup');
        session.internalWriteToken = token;
        session.internalWriteElement = element;
        const cleanupSymbol = insertedSymbols.length === 2 && insertedSymbols[0] === insertedSymbols[1]
            ? insertedSymbols[0]
            : insertedSymbols;
        try {
            const cleaned = await replaceEditableText(element, '', () => !signal.aborted && !cleanupController.signal.aborted
                && cleanupRequestId === session.activeRequestId
                && resolveInputTarget(getDeepActiveElement(deps.document)) === element
                && session.isEnabled() && !deps.isSiteDisabled() && isInputElement(element) && element.isConnected !== false
                && session.readEditGeneration(element) === editGeneration
                && deps.readConfigGeneration() === generation
                && getInputBoxValueSnapshot(element) === snapshot, 'trigger', cleanupSymbol, cleanupController.signal);
            if (cleaned !== 'replaced') return;
        } finally {
            if (session.internalWriteToken === token) {
                session.internalWriteElement = null;
                session.internalWriteToken = null;
            }
            if (session.activeController === cleanupController) {
                session.activeController = null;
                session.activeElement = null;
            }
        }
        if (cleanupRequestId !== session.activeRequestId
            || generation !== deps.readConfigGeneration() || !session.isEnabled()) return;
        await this.onTriggerTranslation(element, sourceText);
    }

    consumePendingImeTriggerSync(pending: PendingImeTrigger, fromCompositionEnd = false): PendingImeConsumeResult {
        const element = pending.element;
        if (this.session.deps.isSiteDisabled() || !this.session.isEnabled()) {
            this.resetKeyPresses();
            return {status: 'none'};
        }
        const matchedSymbol = pending.kind === 'control'
            ? matchInsertedControlTriggerSymbol(
                pending.beforeValue, pending.beforeSelection,
                getInputBoxValueSnapshot(element), getInputBoxSelection(element), pending.trigger,
            )
            : matchInsertedEditableTriggerSymbol(pending.beforeCaret, readEditableCaretState(element), pending.trigger);
        if (!matchedSymbol) {
            // Firefox 等浏览器可能在 compositionend 后才派发 insertFromComposition input；
            // 若内容尚未落地则保留 pending 等待紧随的 input，否则说明 IME 未插入触发符。
            if (fromCompositionEnd && (pending.kind === 'control'
                ? getInputBoxValueSnapshot(element) === pending.beforeValue
                    && selectionMatches(element, pending.beforeSelection)
                : isSameEditableCaretState(readEditableCaretState(element), pending.beforeCaret))) {
                pending.sawComposition = false;
                return {status: 'none'};
            }
            this.resetKeyPresses();
            return {status: 'none'};
        }
        this.pendingImeTrigger = null;
        const currentSnapshot = getInputBoxValueSnapshot(element);
        this.session.observedInputValues.set(element, currentSnapshot);
        const next = advancePendingImeStep(
            pending, matchedSymbol, currentSnapshot, this.triggerSequence, this.keyPressCount,
        );
        this.keyPressCount = next.keyPressCount;
        this.triggerSequence = next.triggerSequence;
        if (this.keyPressCount === 3) {
            if (!shouldAllowTripleTriggerContext(next.sourceText, next.prefixBeforeTrigger)) {
                this.resetKeyPresses();
                return {status: 'none'};
            }
            return {status: 'triggered', element, sourceText: next.sourceText, insertedSymbols: next.insertedSymbols};
        }
        this.scheduleKeyPressReset();
        return {status: 'advanced'};
    }

    armPendingImeTrigger(element: HTMLElement, trigger: InputBoxTrigger): void {
        if (this.triggerSequence && (this.triggerSequence.element !== element
            || this.triggerSequence.trigger !== trigger
            || !isTriggerSequenceMatched(this.triggerSequence))) {
            this.resetKeyPresses();
        }
        const pending = buildPendingImeTrigger(element, trigger, this.triggerSequence);
        if (!pending) {
            this.resetKeyPresses();
            return;
        }
        this.pendingImeTrigger = pending;
        this.scheduleKeyPressReset();
    }

    /** 推进原生控件的三连序列，返回清理本次插入符号后的原文、首键前文本与已插入符号串；选区不可用时返回 null。 */
    advanceControlSequence(
        element: HTMLInputElement | HTMLTextAreaElement,
        trigger: InputBoxTrigger,
        symbol: string,
    ): {sourceText: string; insertedSymbols: string; prefixBeforeTrigger: string} | null {
        const currentValue = getInputBoxValueSnapshot(element);
        const currentSelection = getInputBoxSelection(element);
        if (!currentSelection) return null;
        const afterInsertion = getInputBoxValueAfterInsertion(currentValue, currentSelection, symbol);
        if (this.triggerSequence?.kind === 'control'
            && this.triggerSequence.element === element
            && this.triggerSequence.trigger === trigger
            && isTriggerSequenceMatched(this.triggerSequence)) {
            const insertedSymbols = this.triggerSequence.insertedSymbols;
            this.keyPressCount += 1;
            this.triggerSequence.insertedSymbols += symbol;
            this.triggerSequence.expectedValue = afterInsertion.value;
            this.triggerSequence.expectedSelection = afterInsertion.selection;
            const sourceText = removeInsertedTriggerSymbols(
                currentValue, trigger, this.triggerSequence.insertedStart, insertedSymbols.length,
            );
            return {sourceText, insertedSymbols, prefixBeforeTrigger: sourceText.slice(0, this.triggerSequence.insertedStart)};
        }
        this.keyPressCount = 1;
        this.triggerSequence = {
            kind: 'control',
            element,
            trigger,
            insertedStart: currentSelection.start,
            insertedSymbols: symbol,
            expectedValue: afterInsertion.value,
            expectedSelection: afterInsertion.selection,
        };
        return {sourceText: currentValue, insertedSymbols: '', prefixBeforeTrigger: currentValue.slice(0, currentSelection.start)};
    }

    /** 推进编辑宿主的三连序列，返回第一次插入前冻结的可见原文、首键前文本与已插入符号串；光标不可用时返回 null。 */
    advanceEditableSequence(
        element: HTMLElement,
        trigger: InputBoxTrigger,
        symbol: string,
    ): {sourceText: string; insertedSymbols: string; prefixBeforeTrigger: string} | null {
        const caret = readEditableCaretState(element);
        if (!caret) return null;
        const expectedCaret = insertIntoEditableCaretState(caret, symbol);
        if (this.triggerSequence?.kind === 'editable'
            && this.triggerSequence.element === element
            && this.triggerSequence.trigger === trigger
            && isSameEditableCaretState(caret, this.triggerSequence.expectedCaret)) {
            const insertedSymbols = this.triggerSequence.insertedSymbols;
            this.keyPressCount += 1;
            this.triggerSequence.insertedSymbols += symbol;
            this.triggerSequence.expectedCaret = expectedCaret;
            return {
                sourceText: this.triggerSequence.sourceText,
                insertedSymbols,
                prefixBeforeTrigger: this.triggerSequence.prefixBeforeTrigger,
            };
        }
        this.keyPressCount = 1;
        // 块级换行只能从渲染后的可见文本读取，而插入后的触发符无法精确映射回 innerText，
        // 因此在第一次插入前冻结原文与光标前文本前缀。
        const sourceText = getInputBoxText(element);
        const prefixBeforeTrigger = resolveEditablePrefixBeforeTrigger(element, sourceText, caret);
        this.triggerSequence = {
            kind: 'editable',
            element,
            trigger,
            insertedSymbols: symbol,
            sourceText,
            prefixBeforeTrigger,
            expectedCaret,
        };
        return {sourceText, insertedSymbols: '', prefixBeforeTrigger};
    }

    handleMutation = (event: Event): Promise<void> | void => {
        const {session} = this;
        if (!session.activeElement && !this.triggerSequence && !this.pendingImeTrigger) return;
        const element = this.activeEventElement(event);
        if (!element || !isInputElement(element)) return;
        if (element !== session.activeElement
            && element !== this.triggerSequence?.element
            && element !== this.pendingImeTrigger?.element) return;
        const currentValue = getInputBoxValueSnapshot(element);
        const valueChanged = session.observedInputValues.get(element) !== currentValue;
        if (valueChanged) {
            // 扩展自身写回引发的中间 DOM 变更不计入用户编辑代次，确保多步编辑器宽限期可顺利落稳。
            if (session.internalWriteElement !== element) session.recordEdit(element);
            session.observedInputValues.set(element, currentValue);
        }
        if (valueChanged && session.internalWriteElement !== element && session.activeElement === element) {
            if (session.activeController) session.cancelActiveSession();
            else session.tooltip.remove();
        }
        if (this.pendingImeTrigger?.element === element) {
            if (this.pendingImeTrigger.sawComposition) return;
            const outcome = this.consumePendingImeTriggerSync(this.pendingImeTrigger);
            if (outcome.status === 'triggered') {
                return this.triggerTripleTranslation(outcome.element, outcome.sourceText, outcome.insertedSymbols);
            }
            return;
        }
        if (!this.triggerSequence || this.triggerSequence.element !== element) return;
        if (!isTriggerSequenceMatched(this.triggerSequence)) this.resetKeyPresses();
    };

    handleSelectionChange = (): void => {
        if (this.pendingImeTrigger) {
            if (!isPendingImeStillValid(this.pendingImeTrigger)) this.resetKeyPresses();
            return;
        }
        if (this.triggerSequence && !isTriggerSequenceMatched(this.triggerSequence)) this.resetKeyPresses();
    };

    handleCompositionStart = (event: Event): void => {
        const {session} = this;
        const activeRequestElement = session.activeElement;
        const element = this.activeEventElement(event);
        if (this.pendingImeTrigger && element && this.pendingImeTrigger.element === element) {
            this.pendingImeTrigger.sawComposition = true;
        } else {
            this.composingElement = element;
            this.resetKeyPresses();
        }
        this.handleMutation(event);
        // 仅当用户在当前正在翻译的输入框中开始 IME 组字时才取消，不打断其它输入框的在途翻译。
        if (activeRequestElement && session.activeController && element === activeRequestElement) {
            session.cancelActiveSession();
        }
    };

    handleCompositionEnd = (event: Event): Promise<void> | void => {
        this.composingElement = null;
        const element = this.activeEventElement(event);
        if (this.pendingImeTrigger && element && this.pendingImeTrigger.element === element) {
            const outcome = this.consumePendingImeTriggerSync(this.pendingImeTrigger, true);
            if (outcome.status === 'triggered') {
                return this.triggerTripleTranslation(outcome.element, outcome.sourceText, outcome.insertedSymbols);
            }
            return;
        }
        this.resetKeyPresses();
    };

    handleClipboardEdit = (event: Event): void => {
        const {session} = this;
        if (event.isTrusted && session.activeController && session.internalWriteElement
            && this.activeEventElement(event) === session.internalWriteElement) {
            session.invalidate();
        }
    };
}
