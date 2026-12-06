/**
 * @file src/features/input-translation/content/index.ts
 * 文件职责：实现网页输入框翻译 feature 的可注入生命周期入口，装配键盘事件路由、三连触发/中文 IME 状态机、会话运行态与翻译执行器。
 * 主要内容：转发 configKey 的契约与写回工具及 translationRunner 的错误分类函数，通过 createInputTranslationContentFeature 组合 sessionState、triggerSequence 与 translationRunner，注册并随 AbortSignal 自动释放内容页捕获级监听。
 * 模块边界：本文件仅作为输入框翻译内容页的生命周期入口与键盘预过滤路由；会话状态与定时器归属 sessionState.ts，单次翻译/写回/恢复事务归属 translationRunner.ts，三连与 IME 状态机归属 triggerSequence.ts，Shadow 提示 UI 归属 tooltipUi.ts。
 */

import {matchesCustomInputBoxTranslationHotkey} from '@/src/core/config/inputTranslation';
import {
    INPUT_TRANSLATION_TIMEOUT_MS,
    inputBoxTranslationConfigKey,
    isInputBoxTranslationEnabled,
    setInputBoxText,
    type InputTranslationContentConfig,
    type InputTranslationContentDependencies,
    type InputTranslationContentFeature,
} from './configKey';
import {
    getDeepActiveElement,
    isFormControl,
    isImeProcessedKeyEvent,
    matchesInputBoxTrigger,
    resolveInputBoxTriggerSymbol,
    resolveInputTarget,
    shouldAllowTripleTriggerContext,
    type InputBoxTrigger,
} from './inputBox';
import {InputTranslationSessionState} from './sessionState';
import {classifyInputTranslationErrorKey, runInputBoxTranslation} from './translationRunner';
import {InputTriggerSequenceController} from './triggerSequence';

export {
    INPUT_TRANSLATION_TIMEOUT_MS,
    classifyInputTranslationErrorKey,
    inputBoxTranslationConfigKey,
    isInputBoxTranslationEnabled,
    setInputBoxText,
    type InputTranslationContentConfig,
    type InputTranslationContentDependencies,
    type InputTranslationContentFeature,
};

function handleEscapeKey(
    event: KeyboardEvent,
    session: InputTranslationSessionState,
    sequence: InputTriggerSequenceController,
): void {
    const rawActive = getDeepActiveElement(session.deps.document);
    const resolvedActive = resolveInputTarget(rawActive);
    const isOwnInput = resolvedActive === session.activeElement;
    if (session.activeController && isOwnInput) {
        event.preventDefault();
        event.stopPropagation();
        session.cancelActiveSession();
    } else if (session.tooltip.isVisible() && (isOwnInput || rawActive === session.tooltip.getHost() || !resolvedActive)) {
        event.preventDefault();
        event.stopPropagation();
        session.tooltip.remove(undefined, true);
    }
    sequence.resetKeyPresses();
}

function resolveFocusedEditableTarget(
    event: KeyboardEvent,
    rootDocument: Document,
    sequence: InputTriggerSequenceController,
): HTMLElement | null {
    const rawActive = getDeepActiveElement(rootDocument);
    // 快速通道：仅跳过非可编辑且非 designMode 的文档根节点，不误伤 <body contenteditable="true"> 或同源 iframe designMode。
    if (!rawActive
        || ((rawActive.tagName === 'BODY' || rawActive.tagName === 'HTML')
            && !(rawActive as HTMLElement).isContentEditable
            && rawActive.getAttribute('contenteditable') === null
            && (rawActive.ownerDocument ?? rootDocument).designMode?.toLowerCase() !== 'on')) {
        sequence.resetKeyPresses();
        return null;
    }
    const activeElement = resolveInputTarget(rawActive);
    // IME 选词/翻页中的组合会话和长按属于宿主编辑会话；不能吞键或把此前的三连计数
    // 带到组合输入结束后。
    if (event.isComposing || (sequence.composingElement !== null && sequence.composingElement === activeElement) || event.repeat) {
        sequence.resetKeyPresses();
        return null;
    }
    if (!activeElement) {
        sequence.resetKeyPresses();
        return null;
    }
    return activeElement;
}

async function handleTripleTriggerKey(
    event: KeyboardEvent,
    activeElement: HTMLElement,
    trigger: InputBoxTrigger,
    imeProcessed: boolean,
    sequence: InputTriggerSequenceController,
): Promise<void> {
    if (sequence.pendingImeTrigger) {
        if (sequence.pendingImeTrigger.sawComposition) {
            sequence.composingElement = sequence.pendingImeTrigger.element;
            sequence.resetKeyPresses();
            return;
        }
        if (sequence.pendingImeTrigger.element === activeElement) {
            // 同步消费已落地的上一次 IME 触发符，避免任何 await 延迟导致第三次按键 preventDefault 失效。
            const outcome = sequence.consumePendingImeTriggerSync(sequence.pendingImeTrigger);
            if (outcome.status === 'triggered') {
                event.preventDefault();
                event.stopPropagation();
                await sequence.triggerTripleTranslation(outcome.element, outcome.sourceText, outcome.insertedSymbols);
                return;
            }
        } else {
            sequence.resetKeyPresses();
        }
    }
    if (imeProcessed) {
        sequence.armPendingImeTrigger(activeElement, trigger);
        return;
    }

    const symbol = resolveInputBoxTriggerSymbol(event, trigger);
    // 步骤 2：按控件类型推进连续序列；无法可靠读取选区或光标时保留宿主输入。
    const step = isFormControl(activeElement)
        ? sequence.advanceControlSequence(activeElement, trigger, symbol)
        : sequence.advanceEditableSequence(activeElement, trigger, symbol);
    if (step === null) {
        sequence.resetKeyPresses();
        return;
    }

    // 步骤 3：仅在有效正文上下文中同步阻止第三个触发符进入页面，避免吞掉空行缩进、分隔符或代码块内的输入。
    if (sequence.keyPressCount === 3) {
        if (!shouldAllowTripleTriggerContext(step.sourceText, step.prefixBeforeTrigger)) {
            sequence.resetKeyPresses();
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        await sequence.triggerTripleTranslation(activeElement, step.sourceText, step.insertedSymbols);
        return;
    }
    sequence.scheduleKeyPressReset();
}

function createKeyDownHandler(
    session: InputTranslationSessionState,
    sequence: InputTriggerSequenceController,
    signal: AbortSignal,
): (event: KeyboardEvent) => Promise<void> {
    const {deps} = session;
    return async (event: KeyboardEvent) => {
        if (!event.isTrusted) return;
        if (deps.isSiteDisabled()) return;
        if (!session.isEnabled()) {
            sequence.resetKeyPresses();
            return;
        }
        const triggerType = deps.config.inputBoxTranslationTrigger;
        const isDirectTrigger = triggerType === 'custom'
            ? matchesCustomInputBoxTranslationHotkey(event, deps.config.customInputBoxTranslationHotkey)
            : triggerType === 'ctrl_enter'
                && Boolean(event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key === 'Enter');
        // 编辑器同步模型选区时可能临时选中全文；先取消并同步还原旧光标，
        // 再把用户的新按键交给宿主，避免默认输入直接覆盖整篇草稿。
        if (session.internalWriteElement === session.activeElement && session.activeController
            && !['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)
            && !isDirectTrigger
            && event.key !== 'Escape') session.cancelActiveSession();
        if (event.key === 'Escape' && !isDirectTrigger) {
            handleEscapeKey(event, session, sequence);
            return;
        }

        // 热路径预过滤：在调用 resolveInputTarget（含 getComputedStyle 敏感输入检测）之前先剔除非触发键。
        const isTripleTrigger = triggerType === 'triple_space'
            || triggerType === 'triple_equal'
            || triggerType === 'triple_dash';
        if (!isDirectTrigger) {
            if (!isTripleTrigger) return;
            const trigger = triggerType as InputBoxTrigger;
            const isOpaqueImeKey = (event.key === 'Process' || event.key === 'Unidentified') && !event.code;
            const matchesTriggerKey = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
                && (matchesInputBoxTrigger(event, trigger) || isOpaqueImeKey);
            if (!matchesTriggerKey) {
                if (sequence.pendingImeTrigger?.sawComposition) sequence.composingElement = sequence.pendingImeTrigger.element;
                if (sequence.keyPressCount > 0 || sequence.triggerSequence || sequence.pendingImeTrigger) sequence.resetKeyPresses();
                return;
            }
        }

        const activeElement = resolveFocusedEditableTarget(event, deps.document, sequence);
        if (!activeElement) return;
        const imeProcessed = isImeProcessedKeyEvent(event);
        if (isDirectTrigger) {
            if (imeProcessed) {
                sequence.resetKeyPresses();
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            await runInputBoxTranslation(session, activeElement, signal);
            return;
        }
        await handleTripleTriggerKey(event, activeElement, triggerType as InputBoxTrigger, imeProcessed, sequence);
    };
}

export function createInputTranslationContentFeature(
    deps: InputTranslationContentDependencies,
): InputTranslationContentFeature {
    const session = new InputTranslationSessionState(deps);
    const rootDocument = deps.document;

    const mount = (signal: AbortSignal): void => {
        const sequence = new InputTriggerSequenceController(
            session,
            signal,
            (element, sourceText) => runInputBoxTranslation(session, element, signal, sourceText),
        );
        const handleKeyDown = createKeyDownHandler(session, sequence, signal);
        rootDocument.addEventListener('keydown', handleKeyDown, {capture: true, signal});
        rootDocument.addEventListener('input', sequence.handleMutation, {capture: true, signal});
        rootDocument.addEventListener('change', sequence.handleMutation, {capture: true, signal});
        rootDocument.addEventListener('compositionstart', sequence.handleCompositionStart, {capture: true, signal});
        rootDocument.addEventListener('paste', sequence.handleClipboardEdit, {capture: true, signal});
        rootDocument.addEventListener('cut', sequence.handleClipboardEdit, {capture: true, signal});
        rootDocument.addEventListener('compositionend', sequence.handleCompositionEnd, {capture: true, signal});
        rootDocument.addEventListener('focusin', sequence.clearInputSequence, {capture: true, signal});
        rootDocument.addEventListener('focusout', sequence.clearInputSequence, {capture: true, signal});
        rootDocument.addEventListener('selectionchange', sequence.handleSelectionChange, {capture: true, signal});
        signal.addEventListener('abort', () => {
            sequence.clearInputSequence();
            session.invalidate();
        }, {once: true});
    };

    return {mount, invalidate: () => session.invalidate()};
}
