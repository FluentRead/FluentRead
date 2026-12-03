/**
 * @file src/features/input-translation/content/index.ts
 * 文件职责：实现网页输入框翻译 feature 的可注入生命周期，协调三连触发符（含中文输入法下的过程键、全角符号提交以及空行缩进/代码块护栏）与快捷键识别、局部选区翻译、冻结请求所有权、调用后台并把译文安全提交回原控件或富文本编辑器。
 * 主要内容：转发 configKey 的契约与写回工具，通过 tooltipUi 复用单一 closed Shadow 状态提示并附带本地化目标语言标签，维护按元素隔离的动画类/计时器、按 (targetLanguage, outputMode) 索引的双语去重表、编辑代次、三连击与中文 IME 状态机、分类错误文案映射、富文本失焦期间保留在途请求并在译文就绪后不抢夺焦点地提供一键应用/复制预览，以及安全取消/恢复原文事务（富文本双语优先局部区间移除以保留格式）。
 * 模块边界：本文件拥有内容页事件与请求编排，不直接调用 provider 或全局 browser API；配置键与底层写回由 configKey.ts 负责，Shadow 提示渲染由 tooltipUi.ts 负责，输入纯算法与上下文护栏来自 inputBox.ts，编辑宿主度量与写回来自 editableHost.ts。
 */

import {normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {services as translationServices} from '@/src/core/config/catalog';
import {getMultilingualTargetLanguageLabel} from '@/src/core/config/catalog/targetLanguageLabels';
import {
    isInputBoxTranslationAIService,
    matchesCustomInputBoxTranslationHotkey,
    normalizeInputBoxTranslationOutputMode,
    type InputBoxTranslationOutputMode,
} from '@/src/core/config/inputTranslation';
import {normalizeUiLanguage} from '@/src/core/i18n';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {TRANSLATION_CANCEL_MESSAGE_TYPE} from '@/src/services/translation/types';
import {
    INPUT_MACHINE_PROVIDER_TIMEOUT_MS,
    INPUT_TRANSLATION_RESPONSE_GRACE_MS,
    INPUT_TRANSLATION_TIMEOUT_MS,
    formatFormControlOutput,
    inputBoxTranslationConfigKey,
    isInputBoxTranslationEnabled,
    setInputBoxText,
    translateInputBox,
    type InputTranslationContentConfig,
    type InputTranslationContentDependencies,
    type InputTranslationContentFeature,
} from './configKey';
import {
    insertIntoEditableCaretState,
    isSameEditableCaretState,
    readEditableCaretState,
    readEditablePrefixBeforeCaret,
    replaceEditableText,
    type EditableCaretState,
} from './editableHost';
import {
    canCommitInputBoxTranslation,
    getDeepActiveElement,
    getInputBoxSelection,
    getInputBoxText,
    getInputBoxValueAfterInsertion,
    getInputBoxValueSnapshot,
    isFormControl,
    isImeProcessedKeyEvent,
    isInputElement,
    matchesInputBoxTrigger,
    matchInsertedControlTriggerSymbol,
    matchInsertedEditableTriggerSymbol,
    normalizeInputBoxTranslationInterval,
    removeInsertedTriggerSymbols,
    resolveInputBoxTriggerSymbol,
    resolveInputTarget,
    shouldAllowTripleTriggerContext,
    type InputBoxSelection,
    type InputBoxTrigger,
} from './inputBox';
import {createInputTranslationTooltipController} from './tooltipUi';

export {
    INPUT_TRANSLATION_TIMEOUT_MS,
    inputBoxTranslationConfigKey,
    isInputBoxTranslationEnabled,
    setInputBoxText,
    type InputTranslationContentConfig,
    type InputTranslationContentDependencies,
    type InputTranslationContentFeature,
};

let featureSequence = 0;

interface BilingualOutputEntry {
    text: string;
    targetLanguage: string;
    outputMode: InputBoxTranslationOutputMode;
}

/** 计算富文本编辑宿主中位于首个触发键之前的文本前缀，优先通过 DOM Range 克隆保留块级与 <br> 换行。 */
function resolveEditablePrefixBeforeTrigger(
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

/** 将后台/网络/超时/凭据/限流等错误映射为明确且可操作的国际化文案键。 */
export function classifyInputTranslationErrorKey(error: unknown): string {
    if (error && typeof error === 'object' && (error as {name?: unknown}).name === 'TimeoutError') {
        return 'inputWriting.input.errorTimeout';
    }
    const message = error instanceof Error ? error.message : String(error ?? '');
    const lower = message.toLowerCase();
    if (/timeout|timed out|etimedout|超时/u.test(lower)) {
        return 'inputWriting.input.errorTimeout';
    }
    if (/api[\s_-]?key|token|unauthorized|forbidden|401|403|secret|credential|密钥|未配置|鉴权|认证/u.test(lower)) {
        return 'inputWriting.input.errorCredential';
    }
    if (/rate[\s_-]?limit|too many requests|429|quota|限流|频率|过于频繁/u.test(lower)) {
        return 'inputWriting.input.errorRateLimit';
    }
    if (/network|failed to fetch|net::|econnrefused|enotfound|offline|dns|网络/u.test(lower)) {
        return 'inputWriting.input.errorNetwork';
    }
    return 'inputWriting.input.errorGeneric';
}

export function createInputTranslationContentFeature(
    deps: InputTranslationContentDependencies,
): InputTranslationContentFeature {
    const rootDocument = deps.document;
    const logger = deps.logger;
    let activeInputTranslationRequestId = 0;
    let activeInputTranslationElement: HTMLElement | null = null;
    let activeRequestController: AbortController | null = null;
    let activeRequestSnapshot: string | null = null;
    let sessionDirty = false;
    // 取消 ID 由 sender scope 隔离；时间、实例序号与 nonce 保持唯一，普通 HTTP 页面也能创建 feature。
    const requestPrefix = `input:${Date.now().toString(36)}:${++featureSequence}:${Math.random().toString(36).slice(2)}`;
    let internalWriteElement: HTMLElement | null = null;
    let internalWriteToken: symbol | null = null;
    const editGenerations = new WeakMap<HTMLElement, number>();
    const observedInputValues = new WeakMap<HTMLElement, string>();
    let bilingualOutputs = new WeakMap<HTMLElement, BilingualOutputEntry>();
    const visualTimers = new Set<ReturnType<typeof setTimeout>>();
    const elementAnimationTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

    const later = (callback: () => void, delay: number): void => {
        const timer = setTimeout(() => { visualTimers.delete(timer); callback(); }, delay);
        visualTimers.add(timer);
    };

    const clearElementAnimation = (element: HTMLElement): void => {
        const timer = elementAnimationTimers.get(element);
        if (timer !== undefined) {
            clearTimeout(timer);
            elementAnimationTimers.delete(element);
        }
        element.classList.remove('fluent-input-translating', 'fluent-input-success', 'fluent-input-error');
    };

    const clearAllElementAnimations = (): void => {
        const elements = [...elementAnimationTimers.entries()];
        elementAnimationTimers.clear();
        for (const [element, timer] of elements) {
            clearTimeout(timer);
            element.classList.remove('fluent-input-translating', 'fluent-input-success', 'fluent-input-error');
        }
    };

    const isEnabled = () => isInputBoxTranslationEnabled(deps.config, deps.isSiteDisabled());
    const tooltip = createInputTranslationTooltipController({
        deps,
        later,
        isEnabled,
        getActiveRequestId: () => activeInputTranslationRequestId,
        onTooltipDetached: () => {
            if (activeRequestController === null) activeInputTranslationElement = null;
        },
    });

    /** 仅终止当前请求、定时器和提示条，保留双语输出去重缓存供三连触发和后续重复触发复用。 */
    const cancelActiveSession = (): void => {
        // abort 的同步监听会释放活动宿主，先冻结引用以完整移除成功/错误样式。
        const element = activeInputTranslationElement;
        sessionDirty = false;
        activeRequestController?.abort();
        visualTimers.forEach(clearTimeout);
        visualTimers.clear();
        clearAllElementAnimations();
        tooltip.clearFading();
        activeRequestController = null;
        activeRequestSnapshot = null;
        activeInputTranslationRequestId += 1;
        element?.classList.remove('fluent-input-translating', 'fluent-input-success', 'fluent-input-error');
        activeInputTranslationElement = null;
        tooltip.remove(undefined, true);
    };

    const invalidate = (): void => {
        bilingualOutputs = new WeakMap();
        if (!sessionDirty) return;
        cancelActiveSession();
    };

    const readEditGeneration = (element: HTMLElement): number => editGenerations.get(element) || 0;
    const recordEdit = (element: HTMLElement): void => {
        editGenerations.set(element, readEditGeneration(element) + 1);
    };

    /** 写回期间把宿主事件标记为扩展自身编辑，避免把自己的 input 当作用户编辑而取消请求。 */
    const withOwnedWrite = async <T>(
        element: HTMLElement,
        operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
        const token = Symbol('input-write');
        internalWriteToken = token;
        internalWriteElement = element;
        const ownsController = activeRequestController === null;
        const controller = activeRequestController || new AbortController();
        if (ownsController) {
            sessionDirty = true;
            activeRequestController = controller;
            activeInputTranslationElement = element;
        }
        try {
            return await operation(controller.signal);
        } finally {
            if (ownsController && activeRequestController === controller) activeRequestController = null;
            if (internalWriteToken === token) {
                internalWriteElement = null;
                internalWriteToken = null;
            }
        }
    };

    const writeOwnedText = async (
        element: HTMLElement,
        text: string,
        isCurrent: () => boolean,
        outputMode: InputBoxTranslationOutputMode = 'replace',
        selectionRange?: InputBoxSelection,
    ): Promise<boolean> => withOwnedWrite(
        element,
        (writeSignal) => setInputBoxText(element, text, isCurrent, outputMode, writeSignal, selectionRange),
    );

    const addInputBoxAnimation = (
        element: HTMLElement,
        animationType: 'translating' | 'success' | 'error',
    ): void => {
        if (!deps.config.animations) return;

        clearElementAnimation(element);
        element.classList.add(`fluent-input-${animationType}`);

        if (animationType !== 'translating') {
            const timer = setTimeout(() => {
                elementAnimationTimers.delete(element);
                element.classList.remove(`fluent-input-${animationType}`);
            }, animationType === 'success' ? 1000 : 600);
            elementAnimationTimers.set(element, timer);
        }
    };

    const handleInputBoxTranslation = async (
        element: HTMLElement,
        signal: AbortSignal,
        sourceTextOverride?: string,
    ): Promise<void> => {
        let selectionRange: InputBoxSelection | undefined;
        let originalText: string;
        if (sourceTextOverride !== undefined) {
            originalText = sourceTextOverride;
        } else if (isFormControl(element)) {
            const sel = getInputBoxSelection(element);
            const selected = sel && sel.end > sel.start ? element.value.slice(sel.start, sel.end) : '';
            if (sel && sel.end > sel.start && selected.trim()) {
                selectionRange = sel;
                originalText = selected;
            } else {
                originalText = element.value;
            }
        } else {
            originalText = getInputBoxText(element);
        }

        const outputMode = normalizeInputBoxTranslationOutputMode(deps.config.inputBoxTranslationOutputMode);
        const bilingual = outputMode !== 'replace';
        const targetLanguage = deps.config.inputBoxTranslationTarget;
        const targetLanguageDetail = getMultilingualTargetLanguageLabel(
            targetLanguage,
            targetLanguage,
            normalizeUiLanguage(deps.config.uiLanguage),
        ).split(' / ')[0];
        const previousBilingual = bilingualOutputs.get(element);
        if (bilingual
            && !selectionRange
            && previousBilingual
            && previousBilingual.text === originalText
            && previousBilingual.targetLanguage === targetLanguage
            && previousBilingual.outputMode === outputMode) return;
        if (activeRequestController && activeInputTranslationElement === element
            && activeRequestSnapshot === getInputBoxValueSnapshot(element)) return;

        cancelActiveSession();
        sessionDirty = true;
        const requestId = activeInputTranslationRequestId;
        const requestController = new AbortController();
        activeRequestController = requestController;
        const requestSignal = requestController.signal;
        activeInputTranslationElement = element;
        const configGeneration = deps.readConfigGeneration();
        const inputSnapshot = getInputBoxValueSnapshot(element);
        activeRequestSnapshot = inputSnapshot;
        const clientRequestId = `${requestPrefix}:${requestId}`;
        const editGeneration = readEditGeneration(element);
        observedInputValues.set(element, inputSnapshot);
        const service = deps.config.inputBoxTranslationService || deps.config.service || translationServices.freeTranslation;
        const isAI = isInputBoxTranslationAIService(
            service,
            deps.config.compositeTranslationProviders,
            deps.config.disabledTranslationServices,
        );
        const requestTimeoutMs = isAI ? normalizeAiRequestTimeoutMs(deps.config.aiRequestTimeoutMs) : INPUT_MACHINE_PROVIDER_TIMEOUT_MS;
        const responseTimeoutMs = isAI ? requestTimeoutMs + INPUT_TRANSLATION_RESPONSE_GRACE_MS : INPUT_TRANSLATION_TIMEOUT_MS;

        const isSessionUnchanged = () => requestId === activeInputTranslationRequestId
            && isInputElement(element)
            && element.isConnected !== false
            && canCommitInputBoxTranslation({
                signal: {aborted: signal.aborted || requestSignal.aborted} as AbortSignal,
                expectedValue: inputSnapshot,
                currentValue: getInputBoxValueSnapshot(element),
                expectedConfigGeneration: configGeneration,
                currentConfigGeneration: deps.readConfigGeneration(),
                isEnabled: isEnabled(),
                isSiteDisabled: deps.isSiteDisabled(),
                expectedEditGeneration: editGeneration,
                currentEditGeneration: readEditGeneration(element),
            });
        const canWriteDirectly = () => isSessionUnchanged()
            && (isFormControl(element) || resolveInputTarget(getDeepActiveElement(rootDocument)) === element);
        const clearOwnedVisuals = () => {
            if (requestId !== activeInputTranslationRequestId) return;
            clearElementAnimation(element);
            activeInputTranslationElement = null;
            tooltip.remove(requestId);
        };
        const showPreviewFallback = async (translatedText: string): Promise<void> => {
            addInputBoxAnimation(element, 'error');
            // 宿主拒绝自动写入时保留可一键复制的译文预览区，避免强行写 DOM 或丢弃结果。
            await tooltip.show(element, 'inputWriting.input.tooltipPreviewTitle', 'error', requestId, requestSignal, {
                labelKey: 'inputWriting.input.tooltipClose',
                action: 'close',
                onAction: async () => tooltip.remove(requestId),
            }, translatedText);
        };
        const finishAppliedTranslation = async (translatedText: string): Promise<void> => {
            const translatedSnapshot = getInputBoxValueSnapshot(element);
            if (bilingual && !selectionRange) {
                bilingualOutputs.set(element, {text: getInputBoxText(element), targetLanguage, outputMode});
            }
            observedInputValues.set(element, translatedSnapshot);
            const translatedEditGeneration = readEditGeneration(element);
            const restoreSelectionRange: InputBoxSelection | undefined = selectionRange
                ? {
                    start: selectionRange.start,
                    end: selectionRange.start + formatFormControlOutput(
                        originalText,
                        translatedText,
                        outputMode,
                        element.tagName.toLowerCase() === 'input',
                    ).length,
                }
                : undefined;
            const insertedEditableText = outputMode === 'append' ? `\n${translatedText}` : `${translatedText}\n`;
            const canRestore = () => !signal.aborted
                && !requestSignal.aborted
                && requestId === activeInputTranslationRequestId
                && isInputElement(element)
                && element.isConnected !== false
                && deps.readConfigGeneration() === configGeneration
                && readEditGeneration(element) === translatedEditGeneration
                && getInputBoxValueSnapshot(element) === translatedSnapshot
                && isEnabled()
                && !deps.isSiteDisabled();
            addInputBoxAnimation(element, 'success');
            await tooltip.show(element, 'inputWriting.input.tooltipTranslated', 'success', requestId, requestSignal, {
                labelKey: 'inputWriting.input.tooltipRestore',
                action: 'restore',
                onAction: async () => {
                    // 选区同步或宿主提交等待中重复点击，只保留一次恢复写入。
                    if (activeRequestController) return;
                    if (!canRestore()) return;
                    let restored = false;
                    if (!isFormControl(element) && bilingual) {
                        const partialResult = await withOwnedWrite(element, (writeSignal) => replaceEditableText(
                            element,
                            '',
                            canRestore,
                            outputMode === 'prepend' ? 'prefix' : 'suffix',
                            insertedEditableText,
                            writeSignal,
                        ));
                        if (partialResult === 'replaced') restored = true;
                        else if (partialResult === 'unsupported') {
                            restored = await writeOwnedText(element, originalText, canRestore);
                        }
                    } else {
                        restored = await writeOwnedText(element, originalText, canRestore, 'replace', restoreSelectionRange);
                    }
                    if (!restored) return;
                    bilingualOutputs.delete(element);
                    observedInputValues.set(element, getInputBoxValueSnapshot(element));
                    tooltip.remove(requestId);
                },
            }, undefined, targetLanguageDetail);
            tooltip.dismissLater(requestId);
        };
        const showUnfocusedReadyPreview = async (translatedText: string): Promise<void> => {
            clearElementAnimation(element);
            // 富文本失焦期间完成翻译：绝不抢夺焦点，保留译文预览并提供一键应用与复制。
            await tooltip.show(element, 'inputWriting.input.tooltipReadyUnfocused', 'success', requestId, requestSignal, [
                {
                    labelKey: 'inputWriting.input.tooltipApply',
                    action: 'apply',
                    onAction: async () => {
                        if (activeRequestController || !isSessionUnchanged()) return;
                        element.focus?.();
                        await applyTranslationText(translatedText);
                    },
                },
                {
                    labelKey: 'inputWriting.input.tooltipClose',
                    action: 'close',
                    onAction: async () => tooltip.remove(requestId),
                },
            ], translatedText, targetLanguageDetail);
        };
        const applyTranslationText = async (translatedText: string): Promise<void> => {
            // 步骤 4：原生控件支持局部选区与单行空格双语拼接；富文本在首尾插入保留原文 DOM 与格式。
            const written = await writeOwnedText(element, translatedText, canWriteDirectly, outputMode, selectionRange);
            if (requestId !== activeInputTranslationRequestId
                || deps.readConfigGeneration() !== configGeneration || !isEnabled() || deps.isSiteDisabled()
                || !isInputElement(element) || element.isConnected === false
                || (!written && !isSessionUnchanged())) {
                clearOwnedVisuals();
                return;
            }
            clearElementAnimation(element);
            if (!written) {
                if (!canWriteDirectly()) {
                    await showUnfocusedReadyPreview(translatedText);
                    return;
                }
                await showPreviewFallback(translatedText);
                return;
            }
            await finishAppliedTranslation(translatedText);
        };
        const handleAbort = () => clearOwnedVisuals();
        const cancelRemote = () => {
            try {
                void Promise.resolve(deps.sendMessage({type: TRANSLATION_CANCEL_MESSAGE_TYPE, clientRequestId})).catch(() => undefined);
            } catch { /* 卸载期间取消通知只能尽力发送，页面仍立即释放请求。 */ }
        };
        requestSignal.addEventListener('abort', cancelRemote, {once: true});
        signal.addEventListener('abort', handleAbort, {once: true});
        requestSignal.addEventListener('abort', handleAbort, {once: true});

        try {
            // 步骤 1：固定输入快照和配置 generation；空内容给出温和提示且不发请求。
            if (!isSessionUnchanged()) return;
            if (!originalText.trim()) {
                await tooltip.show(element, 'inputWriting.input.tooltipEmpty', 'info', requestId, requestSignal);
                tooltip.dismissLater(requestId, 3500);
                return;
            }

            // 步骤 2：只让当前请求拥有输入框动画和 tooltip，旧请求不能清理新提示。
            addInputBoxAnimation(element, 'translating');
            void tooltip.show(element, 'inputWriting.input.tooltipTranslating', 'translating', requestId, requestSignal, {
                labelKey: 'inputWriting.input.tooltipCancel',
                action: 'cancel',
                onAction: async () => { if (requestId === activeInputTranslationRequestId) invalidate(); },
            }, undefined, targetLanguageDetail);

            // 步骤 3：请求与提示并行启动；取消向共享 broker 传递，落地前再次校验快照。
            const translatedText = await translateInputBox(
                deps.sendMessage, originalText, targetLanguage, clientRequestId,
                requestSignal, cancelRemote, requestTimeoutMs, responseTimeoutMs,
            );
            if (!isSessionUnchanged()) {
                clearOwnedVisuals();
                return;
            }

            if (hasDistinctTranslation(originalText, translatedText)) {
                if (!canWriteDirectly()) {
                    await showUnfocusedReadyPreview(translatedText);
                    return;
                }
                await applyTranslationText(translatedText);
            } else {
                clearElementAnimation(element);
                await tooltip.show(element, 'inputWriting.input.tooltipNoChange', 'info', requestId, requestSignal);
                tooltip.dismissLater(requestId);
            }
        } catch (translationError) {
            if (!isSessionUnchanged()) {
                clearOwnedVisuals();
                return;
            }
            clearElementAnimation(element);
            addInputBoxAnimation(element, 'error');
            const errorKey = classifyInputTranslationErrorKey(translationError);
            await tooltip.show(element, errorKey, 'error', requestId, requestSignal, {
                labelKey: 'inputWriting.input.tooltipRetry',
                action: 'retry',
                onAction: async () => {
                    if (isSessionUnchanged()) await handleInputBoxTranslation(element, signal, sourceTextOverride);
                },
            });
            logger.error('输入框翻译失败:', translationError);
            tooltip.dismissLater(requestId);
        } finally {
            signal.removeEventListener('abort', handleAbort);
            requestSignal.removeEventListener('abort', handleAbort);
            requestSignal.removeEventListener('abort', cancelRemote);
            if (activeRequestController === requestController) {
                activeRequestController = null;
                activeRequestSnapshot = null;
            }
        }
    };

    const mount = (signal: AbortSignal): void => {
        let keyPressCount = 0;
        let keyPressTimer: ReturnType<typeof setTimeout> | null = null;
        // 原生控件按 value/选区区间校验连续插入；编辑宿主的块级 DOM 无法映射为 value 区间，
        // 改用 textContent 口径的文本与折叠光标偏移校验，并在第一次插入前冻结可见原文。
        type TriggerSequence = {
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
        type PendingImeTrigger = {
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
        let triggerSequence: TriggerSequence | null = null;
        let pendingImeTrigger: PendingImeTrigger | null = null;
        let composingElement: HTMLElement | null = null;

        const resetKeyPresses = () => {
            keyPressCount = 0;
            triggerSequence = null;
            pendingImeTrigger = null;
            if (keyPressTimer) {
                clearTimeout(keyPressTimer);
                keyPressTimer = null;
            }
        };

        const clearInputSequence = () => {
            composingElement = null;
            resetKeyPresses();
        };

        const scheduleKeyPressReset = () => {
            if (keyPressTimer) clearTimeout(keyPressTimer);
            keyPressTimer = setTimeout(
                resetKeyPresses,
                normalizeInputBoxTranslationInterval(deps.config.inputBoxTranslationInterval),
            );
        };

        const activeEventElement = (event: Event): HTMLElement | null => {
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
            return resolveInputTarget(getDeepActiveElement(rootDocument));
        };

        const selectionMatches = (element: HTMLElement, expected: InputBoxSelection): boolean => {
            const current = getInputBoxSelection(element);
            return current !== null
                && current.start === expected.start
                && current.end === expected.end;
        };

        const sequenceStillMatches = (sequence: TriggerSequence): boolean => (sequence.kind === 'control'
            ? getInputBoxValueSnapshot(sequence.element) === sequence.expectedValue
                && selectionMatches(sequence.element, sequence.expectedSelection)
            : isSameEditableCaretState(readEditableCaretState(sequence.element), sequence.expectedCaret));

        const pendingImeStillValid = (pending: PendingImeTrigger): boolean => {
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
        };

        const triggerTripleTranslation = async (
            element: HTMLElement,
            sourceText: string,
            insertedSymbols: string,
        ): Promise<void> => {
            resetKeyPresses();
            if (signal.aborted || !isInputElement(element) || element.isConnected === false) return;
            cancelActiveSession();
            const generation = deps.readConfigGeneration();
            const cleanupRequestId = activeInputTranslationRequestId;
            if (isFormControl(element)) {
                const cleaned = await writeOwnedText(element, sourceText, () => !signal.aborted
                    && cleanupRequestId === activeInputTranslationRequestId
                    && generation === deps.readConfigGeneration()
                    && isEnabled()
                    && !deps.isSiteDisabled());
                if (!cleaned
                    || cleanupRequestId !== activeInputTranslationRequestId
                    || generation !== deps.readConfigGeneration()
                    || !isEnabled()) return;
                await handleInputBoxTranslation(element, signal, sourceText);
                return;
            }
            const snapshot = getInputBoxValueSnapshot(element);
            const editGeneration = readEditGeneration(element);
            const cleanupController = new AbortController();
            sessionDirty = true;
            activeRequestController = cleanupController;
            activeInputTranslationElement = element;
            const token = Symbol('trigger-cleanup');
            internalWriteToken = token;
            internalWriteElement = element;
            const cleanupSymbol = insertedSymbols.length === 2 && insertedSymbols[0] === insertedSymbols[1]
                ? insertedSymbols[0]
                : insertedSymbols;
            try {
                const cleaned = await replaceEditableText(element, '', () => !signal.aborted && !cleanupController.signal.aborted
                    && cleanupRequestId === activeInputTranslationRequestId
                    && resolveInputTarget(getDeepActiveElement(rootDocument)) === element
                    && isEnabled() && !deps.isSiteDisabled() && isInputElement(element) && element.isConnected !== false
                    && readEditGeneration(element) === editGeneration
                    && deps.readConfigGeneration() === generation
                    && getInputBoxValueSnapshot(element) === snapshot, 'trigger', cleanupSymbol, cleanupController.signal);
                if (cleaned !== 'replaced') return;
            } finally {
                if (internalWriteToken === token) {
                    internalWriteElement = null;
                    internalWriteToken = null;
                }
                if (activeRequestController === cleanupController) {
                    activeRequestController = null;
                    activeInputTranslationElement = null;
                }
            }
            if (cleanupRequestId !== activeInputTranslationRequestId
                || generation !== deps.readConfigGeneration() || !isEnabled()) return;
            await handleInputBoxTranslation(element, signal, sourceText);
        };

        type PendingImeConsumeResult =
            | {status: 'none' | 'advanced'}
            | {status: 'triggered'; element: HTMLElement; sourceText: string; insertedSymbols: string};

        const consumePendingImeTriggerSync = (
            pending: PendingImeTrigger,
            fromCompositionEnd = false,
        ): PendingImeConsumeResult => {
            const element = pending.element;
            if (deps.isSiteDisabled() || !isEnabled()) {
                resetKeyPresses();
                return {status: 'none'};
            }
            const matchedSymbol = pending.kind === 'control'
                ? matchInsertedControlTriggerSymbol(
                    pending.beforeValue,
                    pending.beforeSelection,
                    getInputBoxValueSnapshot(element),
                    getInputBoxSelection(element),
                    pending.trigger,
                )
                : matchInsertedEditableTriggerSymbol(
                    pending.beforeCaret,
                    readEditableCaretState(element),
                    pending.trigger,
                );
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
                resetKeyPresses();
                return {status: 'none'};
            }

            pendingImeTrigger = null;
            const currentSnapshot = getInputBoxValueSnapshot(element);
            observedInputValues.set(element, currentSnapshot);

            let sourceText: string;
            let insertedSymbols: string;
            let prefixBeforeTrigger: string;
            if (pending.kind === 'control') {
                const currentSelection = getInputBoxSelection(element)!;
                if (triggerSequence?.kind === 'control') {
                    keyPressCount += 1;
                    triggerSequence.insertedSymbols += matchedSymbol;
                    triggerSequence.expectedValue = currentSnapshot;
                    triggerSequence.expectedSelection = currentSelection;
                    insertedSymbols = triggerSequence.insertedSymbols;
                    sourceText = removeInsertedTriggerSymbols(
                        currentSnapshot,
                        pending.trigger,
                        triggerSequence.insertedStart,
                        insertedSymbols.length,
                    );
                    prefixBeforeTrigger = sourceText.slice(0, triggerSequence.insertedStart);
                } else {
                    keyPressCount = 1;
                    insertedSymbols = matchedSymbol;
                    triggerSequence = {
                        kind: 'control',
                        element,
                        trigger: pending.trigger,
                        insertedStart: pending.beforeSelection.start,
                        insertedSymbols,
                        expectedValue: currentSnapshot,
                        expectedSelection: currentSelection,
                    };
                    sourceText = pending.beforeValue;
                    prefixBeforeTrigger = sourceText.slice(0, pending.beforeSelection.start);
                }
            } else {
                const currentCaret = readEditableCaretState(element)!;
                if (triggerSequence?.kind === 'editable') {
                    keyPressCount += 1;
                    triggerSequence.insertedSymbols += matchedSymbol;
                    triggerSequence.expectedCaret = currentCaret;
                    insertedSymbols = triggerSequence.insertedSymbols;
                    sourceText = triggerSequence.sourceText;
                    prefixBeforeTrigger = triggerSequence.prefixBeforeTrigger;
                } else {
                    keyPressCount = 1;
                    insertedSymbols = matchedSymbol;
                    triggerSequence = {
                        kind: 'editable',
                        element,
                        trigger: pending.trigger,
                        insertedSymbols,
                        sourceText: pending.sourceText,
                        prefixBeforeTrigger: pending.prefixBeforeTrigger,
                        expectedCaret: currentCaret,
                    };
                    sourceText = pending.sourceText;
                    prefixBeforeTrigger = pending.prefixBeforeTrigger;
                }
            }

            if (keyPressCount === 3) {
                if (!shouldAllowTripleTriggerContext(sourceText, prefixBeforeTrigger)) {
                    resetKeyPresses();
                    return {status: 'none'};
                }
                return {status: 'triggered', element, sourceText, insertedSymbols};
            }
            scheduleKeyPressReset();
            return {status: 'advanced'};
        };

        const handleMutation = (event: Event): Promise<void> | void => {
            if (!activeInputTranslationElement && !triggerSequence && !pendingImeTrigger) return;
            const element = activeEventElement(event);
            if (!element || !isInputElement(element)) return;
            if (element !== activeInputTranslationElement
                && element !== triggerSequence?.element
                && element !== pendingImeTrigger?.element) return;
            const currentValue = getInputBoxValueSnapshot(element);
            const valueChanged = observedInputValues.get(element) !== currentValue;
            if (valueChanged) {
                // 扩展自身写回引发的中间 DOM 变更不计入用户编辑代次，确保多步编辑器宽限期可顺利落稳。
                if (internalWriteElement !== element) recordEdit(element);
                observedInputValues.set(element, currentValue);
            }
            if (valueChanged
                && internalWriteElement !== element
                && activeInputTranslationElement === element) {
                if (activeRequestController) cancelActiveSession();
                else tooltip.remove();
            }
            if (pendingImeTrigger?.element === element) {
                if (pendingImeTrigger.sawComposition) return;
                const outcome = consumePendingImeTriggerSync(pendingImeTrigger);
                if (outcome.status === 'triggered') {
                    return triggerTripleTranslation(outcome.element, outcome.sourceText, outcome.insertedSymbols);
                }
                return;
            }
            if (!triggerSequence || triggerSequence.element !== element) return;
            if (!sequenceStillMatches(triggerSequence)) resetKeyPresses();
        };

        const handleSelectionChange = () => {
            if (pendingImeTrigger) {
                if (!pendingImeStillValid(pendingImeTrigger)) resetKeyPresses();
                return;
            }
            if (triggerSequence && !sequenceStillMatches(triggerSequence)) resetKeyPresses();
        };

        const handleCompositionStart = (event: Event) => {
            const activeRequestElement = activeInputTranslationElement;
            const element = activeEventElement(event);
            if (pendingImeTrigger && element && pendingImeTrigger.element === element) {
                pendingImeTrigger.sawComposition = true;
            } else {
                composingElement = element;
                resetKeyPresses();
            }
            handleMutation(event);
            // 仅当用户在当前正在翻译的输入框中开始 IME 组字时才取消，不打断其它输入框的在途翻译。
            if (activeRequestElement && activeRequestController && element === activeRequestElement) cancelActiveSession();
        };

        const handleCompositionEnd = (event: Event): Promise<void> | void => {
            composingElement = null;
            const element = activeEventElement(event);
            if (pendingImeTrigger && element && pendingImeTrigger.element === element) {
                const outcome = consumePendingImeTriggerSync(pendingImeTrigger, true);
                if (outcome.status === 'triggered') {
                    return triggerTripleTranslation(outcome.element, outcome.sourceText, outcome.insertedSymbols);
                }
                return;
            }
            resetKeyPresses();
        };

        const handleClipboardEdit = (event: Event) => {
            if (event.isTrusted && activeRequestController && internalWriteElement
                && activeEventElement(event) === internalWriteElement) invalidate();
        };

        const armPendingImeTrigger = (element: HTMLElement, trigger: InputBoxTrigger): void => {
            if (triggerSequence && (triggerSequence.element !== element
                || triggerSequence.trigger !== trigger
                || !sequenceStillMatches(triggerSequence))) {
                resetKeyPresses();
            }
            if (isFormControl(element)) {
                const beforeSelection = getInputBoxSelection(element);
                if (!beforeSelection) {
                    resetKeyPresses();
                    return;
                }
                pendingImeTrigger = {
                    kind: 'control',
                    element,
                    trigger,
                    sawComposition: false,
                    beforeValue: getInputBoxValueSnapshot(element),
                    beforeSelection,
                };
            } else {
                const beforeCaret = readEditableCaretState(element);
                if (!beforeCaret) {
                    resetKeyPresses();
                    return;
                }
                const sourceText = triggerSequence?.kind === 'editable'
                    ? triggerSequence.sourceText
                    : getInputBoxText(element);
                const prefixBeforeTrigger = triggerSequence?.kind === 'editable'
                    ? triggerSequence.prefixBeforeTrigger
                    : resolveEditablePrefixBeforeTrigger(element, sourceText, beforeCaret);
                pendingImeTrigger = {
                    kind: 'editable',
                    element,
                    trigger,
                    sawComposition: false,
                    sourceText,
                    prefixBeforeTrigger,
                    beforeCaret,
                };
            }
            scheduleKeyPressReset();
        };

        /** 推进原生控件的三连序列，返回清理本次插入符号后的原文、首键前文本与已插入符号串；选区不可用时返回 null。 */
        const advanceControlSequence = (
            element: HTMLInputElement | HTMLTextAreaElement,
            trigger: InputBoxTrigger,
            symbol: string,
        ): {sourceText: string; insertedSymbols: string; prefixBeforeTrigger: string} | null => {
            const currentValue = getInputBoxValueSnapshot(element);
            const currentSelection = getInputBoxSelection(element);
            if (!currentSelection) return null;
            const afterInsertion = getInputBoxValueAfterInsertion(currentValue, currentSelection, symbol);
            if (triggerSequence?.kind === 'control'
                && triggerSequence.element === element
                && triggerSequence.trigger === trigger
                && sequenceStillMatches(triggerSequence)) {
                const insertedSymbols = triggerSequence.insertedSymbols;
                keyPressCount += 1;
                triggerSequence.insertedSymbols += symbol;
                triggerSequence.expectedValue = afterInsertion.value;
                triggerSequence.expectedSelection = afterInsertion.selection;
                const sourceText = removeInsertedTriggerSymbols(
                    currentValue,
                    trigger,
                    triggerSequence.insertedStart,
                    insertedSymbols.length,
                );
                return {
                    sourceText,
                    insertedSymbols,
                    prefixBeforeTrigger: sourceText.slice(0, triggerSequence.insertedStart),
                };
            }
            keyPressCount = 1;
            triggerSequence = {
                kind: 'control',
                element,
                trigger,
                insertedStart: currentSelection.start,
                insertedSymbols: symbol,
                expectedValue: afterInsertion.value,
                expectedSelection: afterInsertion.selection,
            };
            return {
                sourceText: currentValue,
                insertedSymbols: '',
                prefixBeforeTrigger: currentValue.slice(0, currentSelection.start),
            };
        };

        /** 推进编辑宿主的三连序列，返回第一次插入前冻结的可见原文、首键前文本与已插入符号串；光标不可用时返回 null。 */
        const advanceEditableSequence = (
            element: HTMLElement,
            trigger: InputBoxTrigger,
            symbol: string,
        ): {sourceText: string; insertedSymbols: string; prefixBeforeTrigger: string} | null => {
            const caret = readEditableCaretState(element);
            if (!caret) return null;
            const expectedCaret = insertIntoEditableCaretState(caret, symbol);
            if (triggerSequence?.kind === 'editable'
                && triggerSequence.element === element
                && triggerSequence.trigger === trigger
                && isSameEditableCaretState(caret, triggerSequence.expectedCaret)) {
                const insertedSymbols = triggerSequence.insertedSymbols;
                keyPressCount += 1;
                triggerSequence.insertedSymbols += symbol;
                triggerSequence.expectedCaret = expectedCaret;
                return {
                    sourceText: triggerSequence.sourceText,
                    insertedSymbols,
                    prefixBeforeTrigger: triggerSequence.prefixBeforeTrigger,
                };
            }
            keyPressCount = 1;
            // 块级换行只能从渲染后的可见文本读取，而插入后的触发符无法精确映射回 innerText，
            // 因此在第一次插入前冻结原文与光标前文本前缀。
            const sourceText = getInputBoxText(element);
            const prefixBeforeTrigger = resolveEditablePrefixBeforeTrigger(element, sourceText, caret);
            triggerSequence = {
                kind: 'editable',
                element,
                trigger,
                insertedSymbols: symbol,
                sourceText,
                prefixBeforeTrigger,
                expectedCaret,
            };
            return {sourceText, insertedSymbols: '', prefixBeforeTrigger};
        };

        const handleKeyDown = async (event: KeyboardEvent) => {
            if (!event.isTrusted) return;
            if (deps.isSiteDisabled()) return;
            if (!isEnabled()) {
                resetKeyPresses();
                return;
            }
            const triggerType = deps.config.inputBoxTranslationTrigger;
            const isDirectTrigger = triggerType === 'custom'
                ? matchesCustomInputBoxTranslationHotkey(event, deps.config.customInputBoxTranslationHotkey)
                : triggerType === 'ctrl_enter'
                    && Boolean(event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.key === 'Enter');
            // 编辑器同步模型选区时可能临时选中全文；先取消并同步还原旧光标，
            // 再把用户的新按键交给宿主，避免默认输入直接覆盖整篇草稿。
            if (internalWriteElement === activeInputTranslationElement && activeRequestController
                && !['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)
                && !isDirectTrigger
                && event.key !== 'Escape') cancelActiveSession();
            if (event.key === 'Escape' && !isDirectTrigger) {
                const rawActive = getDeepActiveElement(rootDocument);
                const resolvedActive = resolveInputTarget(rawActive);
                const isOwnInput = resolvedActive === activeInputTranslationElement;
                if (activeRequestController && isOwnInput) {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelActiveSession();
                } else if (tooltip.isVisible() && (isOwnInput || rawActive === tooltip.getHost() || !resolvedActive)) {
                    event.preventDefault();
                    event.stopPropagation();
                    tooltip.remove(undefined, true);
                }
                resetKeyPresses();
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
                    if (pendingImeTrigger?.sawComposition) composingElement = pendingImeTrigger.element;
                    if (keyPressCount > 0 || triggerSequence || pendingImeTrigger) resetKeyPresses();
                    return;
                }
            }

            const rawActive = getDeepActiveElement(rootDocument);
            // 快速通道：仅跳过非可编辑且非 designMode 的文档根节点，不误伤 <body contenteditable="true"> 或同源 iframe designMode。
            if (!rawActive
                || ((rawActive.tagName === 'BODY' || rawActive.tagName === 'HTML')
                    && !(rawActive as HTMLElement).isContentEditable
                    && rawActive.getAttribute('contenteditable') === null
                    && (rawActive.ownerDocument ?? rootDocument).designMode?.toLowerCase() !== 'on')) {
                resetKeyPresses();
                return;
            }
            const activeElement = resolveInputTarget(rawActive);
            // IME 选词/翻页中的组合会话和长按属于宿主编辑会话；不能吞键或把此前的三连计数
            // 带到组合输入结束后。
            if (event.isComposing || (composingElement !== null && composingElement === activeElement) || event.repeat) {
                resetKeyPresses();
                return;
            }

            if (!activeElement) {
                resetKeyPresses();
                return;
            }

            const imeProcessed = isImeProcessedKeyEvent(event);
            if (isDirectTrigger) {
                if (imeProcessed) {
                    resetKeyPresses();
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                await handleInputBoxTranslation(activeElement, signal);
                return;
            }

            const trigger = triggerType as InputBoxTrigger;
            if (pendingImeTrigger) {
                if (pendingImeTrigger.sawComposition) {
                    composingElement = pendingImeTrigger.element;
                    resetKeyPresses();
                    return;
                }
                if (pendingImeTrigger.element === activeElement) {
                    // 同步消费已落地的上一次 IME 触发符，避免任何 await 延迟导致第三次按键 preventDefault 失效。
                    const outcome = consumePendingImeTriggerSync(pendingImeTrigger);
                    if (outcome.status === 'triggered') {
                        event.preventDefault();
                        event.stopPropagation();
                        await triggerTripleTranslation(outcome.element, outcome.sourceText, outcome.insertedSymbols);
                        return;
                    }
                } else {
                    resetKeyPresses();
                }
            }
            if (imeProcessed) {
                armPendingImeTrigger(activeElement, trigger);
                return;
            }

            const symbol = resolveInputBoxTriggerSymbol(event, trigger);
            // 步骤 2：按控件类型推进连续序列；无法可靠读取选区或光标时保留宿主输入。
            const step = isFormControl(activeElement)
                ? advanceControlSequence(activeElement, trigger, symbol)
                : advanceEditableSequence(activeElement, trigger, symbol);
            if (step === null) {
                resetKeyPresses();
                return;
            }

            // 步骤 3：仅在有效正文上下文中同步阻止第三个触发符进入页面，避免吞掉空行缩进、分隔符或代码块内的输入。
            if (keyPressCount === 3) {
                if (!shouldAllowTripleTriggerContext(step.sourceText, step.prefixBeforeTrigger)) {
                    resetKeyPresses();
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                await triggerTripleTranslation(activeElement, step.sourceText, step.insertedSymbols);
                return;
            }

            scheduleKeyPressReset();
        };

        rootDocument.addEventListener('keydown', handleKeyDown, {capture: true, signal});
        rootDocument.addEventListener('input', handleMutation, {capture: true, signal});
        rootDocument.addEventListener('change', handleMutation, {capture: true, signal});
        rootDocument.addEventListener('compositionstart', handleCompositionStart, {capture: true, signal});
        rootDocument.addEventListener('paste', handleClipboardEdit, {capture: true, signal});
        rootDocument.addEventListener('cut', handleClipboardEdit, {capture: true, signal});
        rootDocument.addEventListener('compositionend', handleCompositionEnd, {capture: true, signal});
        rootDocument.addEventListener('focusin', clearInputSequence, {capture: true, signal});
        rootDocument.addEventListener('focusout', clearInputSequence, {capture: true, signal});
        rootDocument.addEventListener('selectionchange', handleSelectionChange, {capture: true, signal});
        signal.addEventListener('abort', () => {
            clearInputSequence();
            invalidate();
        }, {once: true});
    };

    return {mount, invalidate};
}
