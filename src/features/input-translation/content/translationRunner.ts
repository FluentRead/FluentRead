/**
 * @file src/features/input-translation/content/translationRunner.ts
 * 文件职责：编排输入框单次翻译请求的原文/选区提取、超时判定、远端取消联动、安全写回、失焦预览应用、双语/原文恢复以及分类错误重试流程。
 * 主要内容：导出 classifyInputTranslationErrorKey 与 runInputBoxTranslation；把原本集中于 index.ts 的长翻译流程拆解为输入提取、会话一致性守卫、应用/预览回退与恢复事务等小粒度步骤函数。
 * 模块边界：依赖 InputTranslationSessionState 管理请求代次与提示条，不直接监听键盘或输入法事件；后台翻译调用委托 ./configKey，富文本局部恢复委托 ./editableHost。
 */
import {normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {defaultOption, options, services as translationServices} from '@/src/core/config/catalog';
import {getMultilingualTargetLanguageLabel} from '@/src/core/config/catalog/targetLanguageLabels';
import {
    isInputBoxTranslationAIService,
    normalizeInputBoxTranslationOutputMode,
    parseInputBoxPartialTranslation,
    type InputBoxTranslationOutputMode,
} from '@/src/core/config/inputTranslation';
import {normalizeUiLanguage} from '@/src/core/i18n';
import {normalizeLanguageCode} from '@/src/core/language/codes';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {TRANSLATION_CANCEL_MESSAGE_TYPE} from '@/src/services/translation/types';
import {
    INPUT_MACHINE_PROVIDER_TIMEOUT_MS,
    INPUT_TRANSLATION_RESPONSE_GRACE_MS,
    INPUT_TRANSLATION_TIMEOUT_MS,
    formatFormControlOutput,
    translateInputBox,
} from './configKey';
import {replaceEditableText} from './editableHost';
import {
    canCommitInputBoxTranslation,
    getDeepActiveElement,
    getInputBoxSelection,
    getInputBoxText,
    getInputBoxValueSnapshot,
    isFormControl,
    isInputElement,
    resolveInputTarget,
    type InputBoxSelection,
} from './inputBox';
import type {InputTranslationSessionState} from './sessionState';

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

interface ActiveRunContext {
    session: InputTranslationSessionState;
    element: HTMLElement;
    signal: AbortSignal;
    requestId: number;
    requestSignal: AbortSignal;
    configGeneration: number;
    inputSnapshot: string;
    editGeneration: number;
    originalText: string;
    restoreText: string;
    fullOriginalText: string;
    selectionRange: InputBoxSelection | undefined;
    partialDelimiter: boolean;
    editableReplaceTail: string | undefined;
    outputMode: InputBoxTranslationOutputMode;
    bilingual: boolean;
    targetLanguage: string;
    targetLanguageDetail: string;
    isSessionUnchanged: () => boolean;
    canWriteDirectly: () => boolean;
    clearOwnedVisuals: () => void;
}

interface ResolvedTranslationInput {
    originalText: string;
    restoreText: string;
    fullOriginalText: string;
    selectionRange?: InputBoxSelection;
    partialDelimiter: boolean;
    editableReplaceTail?: string;
    targetLanguageOverride?: string;
}

function resolveTranslationInput(
    element: HTMLElement,
    config: InputTranslationSessionState['deps']['config'],
    sourceTextOverride?: string,
): ResolvedTranslationInput {
    const formControl = isFormControl(element);
    if (sourceTextOverride === undefined && formControl) {
        const sel = getInputBoxSelection(element);
        const selected = sel && sel.end > sel.start ? element.value.slice(sel.start, sel.end) : '';
        if (sel && sel.end > sel.start && selected.trim()) {
            return {
                originalText: selected,
                restoreText: selected,
                fullOriginalText: element.value,
                selectionRange: sel,
                partialDelimiter: false,
            };
        }
    }
    const fullText = sourceTextOverride ?? (formControl ? element.value : getInputBoxText(element));
    const parsed = parseInputBoxPartialTranslation(fullText, {
        enabled: config.inputBoxTranslationDelimiterEnabled,
        delimiter: config.inputBoxTranslationDelimiter,
        trigger: config.inputBoxTranslationTrigger,
    });
    if (parsed.matched) {
        const rawTail = `${parsed.delimiterRaw}${parsed.sourceText}`;
        return {
            originalText: parsed.sourceText,
            restoreText: rawTail,
            fullOriginalText: fullText,
            selectionRange: formControl ? {start: parsed.segmentStart, end: parsed.segmentEnd} : undefined,
            partialDelimiter: true,
            editableReplaceTail: formControl ? undefined : rawTail,
            targetLanguageOverride: parsed.targetLanguageOverride,
        };
    }
    return {
        originalText: fullText,
        restoreText: fullText,
        fullOriginalText: fullText,
        partialDelimiter: false,
    };
}

function formatEditablePartialOutput(
    sourceText: string,
    translatedText: string,
    outputMode: InputBoxTranslationOutputMode,
): string {
    if (outputMode === 'append') return `${sourceText}\n${translatedText}`;
    if (outputMode === 'prepend') return `${translatedText}\n${sourceText}`;
    return translatedText;
}

function buildRunGuards(
    session: InputTranslationSessionState,
    element: HTMLElement,
    signal: AbortSignal,
    requestId: number,
    requestSignal: AbortSignal,
    configGeneration: number,
    inputSnapshot: string,
    editGeneration: number,
): Pick<ActiveRunContext, 'isSessionUnchanged' | 'canWriteDirectly' | 'clearOwnedVisuals'> {
    const {deps, tooltip} = session;
    const isSessionUnchanged = () => requestId === session.activeRequestId
        && isInputElement(element)
        && element.isConnected !== false
        && canCommitInputBoxTranslation({
            signal: {aborted: signal.aborted || requestSignal.aborted} as AbortSignal,
            expectedValue: inputSnapshot,
            currentValue: getInputBoxValueSnapshot(element),
            expectedConfigGeneration: configGeneration,
            currentConfigGeneration: deps.readConfigGeneration(),
            isEnabled: session.isEnabled(),
            isSiteDisabled: deps.isSiteDisabled(),
            expectedEditGeneration: editGeneration,
            currentEditGeneration: session.readEditGeneration(element),
        });
    const canWriteDirectly = () => isSessionUnchanged()
        && (isFormControl(element) || resolveInputTarget(getDeepActiveElement(deps.document)) === element);
    const clearOwnedVisuals = () => {
        if (requestId !== session.activeRequestId) return;
        session.clearElementAnimation(element);
        session.activeElement = null;
        tooltip.remove(requestId);
    };
    return {isSessionUnchanged, canWriteDirectly, clearOwnedVisuals};
}

async function finishAppliedTranslation(ctx: ActiveRunContext, translatedText: string): Promise<void> {
    const {
        session, element, signal, requestId, requestSignal, configGeneration,
        originalText, restoreText, fullOriginalText, selectionRange, partialDelimiter, editableReplaceTail,
        outputMode, bilingual, targetLanguage, targetLanguageDetail,
    } = ctx;
    const {deps, tooltip} = session;
    const translatedSnapshot = getInputBoxValueSnapshot(element);
    if (bilingual && !selectionRange && !partialDelimiter) {
        session.bilingualOutputs.set(element, {text: getInputBoxText(element), targetLanguage, outputMode});
    }
    session.observedInputValues.set(element, translatedSnapshot);
    const translatedEditGeneration = session.readEditGeneration(element);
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
    const editablePartialWritten = editableReplaceTail !== undefined
        ? formatEditablePartialOutput(originalText, translatedText, outputMode)
        : '';
    const insertedEditableText = outputMode === 'append' ? `\n${translatedText}` : `${translatedText}\n`;
    const canRestore = () => !signal.aborted
        && !requestSignal.aborted
        && requestId === session.activeRequestId
        && isInputElement(element)
        && element.isConnected !== false
        && deps.readConfigGeneration() === configGeneration
        && session.readEditGeneration(element) === translatedEditGeneration
        && getInputBoxValueSnapshot(element) === translatedSnapshot
        && session.isEnabled()
        && !deps.isSiteDisabled();

    session.addInputBoxAnimation(element, 'success');
    await tooltip.show(element, 'inputWriting.input.tooltipTranslated', 'success', requestId, requestSignal, {
        labelKey: 'inputWriting.input.tooltipRestore',
        action: 'restore',
        onAction: async () => {
            // 选区同步或宿主提交等待中重复点击，只保留一次恢复写入。
            if (session.activeController) return;
            if (!canRestore()) return;
            let restored = false;
            if (!isFormControl(element) && editableReplaceTail !== undefined) {
                const partialResult = await session.withOwnedWrite(element, (writeSignal) => replaceEditableText(
                    element,
                    editableReplaceTail,
                    canRestore,
                    'suffix',
                    editablePartialWritten,
                    writeSignal,
                ));
                if (partialResult === 'replaced') restored = true;
                else if (partialResult === 'unsupported') {
                    restored = await session.writeOwnedText(element, fullOriginalText, canRestore);
                }
            } else if (!isFormControl(element) && bilingual) {
                const partialResult = await session.withOwnedWrite(element, (writeSignal) => replaceEditableText(
                    element,
                    '',
                    canRestore,
                    outputMode === 'prepend' ? 'prefix' : 'suffix',
                    insertedEditableText,
                    writeSignal,
                ));
                if (partialResult === 'replaced') restored = true;
                else if (partialResult === 'unsupported') {
                    restored = await session.writeOwnedText(element, originalText, canRestore);
                }
            } else {
                restored = await session.writeOwnedText(element, restoreText, canRestore, 'replace', restoreSelectionRange);
            }
            if (!restored) return;
            session.bilingualOutputs.delete(element);
            session.observedInputValues.set(element, getInputBoxValueSnapshot(element));
            tooltip.remove(requestId);
        },
    }, undefined, targetLanguageDetail);
    tooltip.dismissLater(requestId);
}

async function showUnfocusedReadyPreview(ctx: ActiveRunContext, translatedText: string): Promise<void> {
    const {session, element, requestId, requestSignal, targetLanguageDetail, isSessionUnchanged} = ctx;
    session.clearElementAnimation(element);
    // 富文本失焦期间完成翻译：绝不抢夺焦点，保留译文预览并提供一键应用与复制。
    await session.tooltip.show(element, 'inputWriting.input.tooltipReadyUnfocused', 'success', requestId, requestSignal, [
        {
            labelKey: 'inputWriting.input.tooltipApply',
            action: 'apply',
            onAction: async () => {
                if (session.activeController || !isSessionUnchanged()) return;
                element.focus?.();
                await applyTranslationText(ctx, translatedText);
            },
        },
        {
            labelKey: 'inputWriting.input.tooltipClose',
            action: 'close',
            onAction: async () => session.tooltip.remove(requestId),
        },
    ], translatedText, targetLanguageDetail);
}

async function applyTranslationText(ctx: ActiveRunContext, translatedText: string): Promise<void> {
    const {
        session, element, requestId, requestSignal, configGeneration,
        originalText, outputMode, selectionRange, partialDelimiter, editableReplaceTail,
        isSessionUnchanged, canWriteDirectly, clearOwnedVisuals,
    } = ctx;
    // 步骤 4：原生控件支持局部选区/分隔符区间与单行空格双语拼接；富文本分隔符走尾部 Range 替换，失败降级预览卡。
    let written: boolean;
    if (editableReplaceTail !== undefined) {
        const replacement = formatEditablePartialOutput(originalText, translatedText, outputMode);
        const partialResult = await session.withOwnedWrite(element, (writeSignal) => replaceEditableText(
            element,
            replacement,
            canWriteDirectly,
            'suffix',
            editableReplaceTail,
            writeSignal,
        ));
        written = partialResult === 'replaced';
    } else if (partialDelimiter && selectionRange) {
        const replacement = formatFormControlOutput(
            originalText,
            translatedText,
            outputMode,
            element.tagName.toLowerCase() === 'input',
        );
        written = await session.writeOwnedText(element, replacement, canWriteDirectly, 'replace', selectionRange);
    } else {
        written = await session.writeOwnedText(element, translatedText, canWriteDirectly, outputMode, selectionRange);
    }
    if (requestId !== session.activeRequestId
        || session.deps.readConfigGeneration() !== configGeneration || !session.isEnabled() || session.deps.isSiteDisabled()
        || !isInputElement(element) || element.isConnected === false
        || (!written && !isSessionUnchanged())) {
        clearOwnedVisuals();
        return;
    }
    session.clearElementAnimation(element);
    if (!written) {
        if (!canWriteDirectly()) {
            await showUnfocusedReadyPreview(ctx, translatedText);
            return;
        }
        session.addInputBoxAnimation(element, 'error');
        // 宿主拒绝自动写入时保留可一键复制的译文预览区，避免强行写 DOM 或丢弃结果。
        await session.tooltip.show(element, 'inputWriting.input.tooltipPreviewTitle', 'error', requestId, requestSignal, {
            labelKey: 'inputWriting.input.tooltipClose',
            action: 'close',
            onAction: async () => session.tooltip.remove(requestId),
        }, translatedText);
        return;
    }
    await finishAppliedTranslation(ctx, translatedText);
}

function resolveRequestTimeouts(session: InputTranslationSessionState): {requestTimeoutMs: number; responseTimeoutMs: number} {
    const {config} = session.deps;
    const service = config.inputBoxTranslationService || config.service || translationServices.freeTranslation;
    const isAI = isInputBoxTranslationAIService(
        service,
        config.compositeTranslationProviders,
        config.disabledTranslationServices,
    );
    const requestTimeoutMs = isAI ? normalizeAiRequestTimeoutMs(config.aiRequestTimeoutMs) : INPUT_MACHINE_PROVIDER_TIMEOUT_MS;
    const responseTimeoutMs = isAI ? requestTimeoutMs + INPUT_TRANSLATION_RESPONSE_GRACE_MS : INPUT_TRANSLATION_TIMEOUT_MS;
    return {requestTimeoutMs, responseTimeoutMs};
}

async function executeTranslationRequest(
    ctx: ActiveRunContext,
    clientRequestId: string,
    cancelRemote: () => void,
    requestTimeoutMs: number,
    responseTimeoutMs: number,
    sourceTextOverride?: string,
): Promise<void> {
    const {
        session, element, signal, requestId, requestSignal,
        originalText, targetLanguage, targetLanguageDetail,
        isSessionUnchanged, canWriteDirectly, clearOwnedVisuals,
    } = ctx;
    const {deps, tooltip} = session;
    try {
        // 步骤 1：固定输入快照和配置 generation；空内容给出温和提示且不发请求。
        if (!isSessionUnchanged()) return;
        if (!originalText.trim()) {
            await tooltip.show(element, 'inputWriting.input.tooltipEmpty', 'info', requestId, requestSignal);
            tooltip.dismissLater(requestId, 3500);
            return;
        }
        // 步骤 2：只让当前请求拥有输入框动画和 tooltip，旧请求不能清理新提示。
        session.addInputBoxAnimation(element, 'translating');
        void tooltip.show(element, 'inputWriting.input.tooltipTranslating', 'translating', requestId, requestSignal, {
            labelKey: 'inputWriting.input.tooltipCancel',
            action: 'cancel',
            onAction: async () => { if (requestId === session.activeRequestId) session.invalidate(); },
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
            if (!canWriteDirectly()) await showUnfocusedReadyPreview(ctx, translatedText);
            else await applyTranslationText(ctx, translatedText);
        } else {
            session.clearElementAnimation(element);
            await tooltip.show(element, 'inputWriting.input.tooltipNoChange', 'info', requestId, requestSignal);
            tooltip.dismissLater(requestId);
        }
    } catch (translationError) {
        if (!isSessionUnchanged()) {
            clearOwnedVisuals();
            return;
        }
        session.clearElementAnimation(element);
        session.addInputBoxAnimation(element, 'error');
        await tooltip.show(element, classifyInputTranslationErrorKey(translationError), 'error', requestId, requestSignal, {
            labelKey: 'inputWriting.input.tooltipRetry',
            action: 'retry',
            onAction: async () => {
                if (isSessionUnchanged()) await runInputBoxTranslation(session, element, signal, sourceTextOverride);
            },
        });
        deps.logger.error('输入框翻译失败:', translationError);
        tooltip.dismissLater(requestId);
    }
}

function resolveInputBoxTargetLanguage(
    configuredTarget: string,
    targetLanguageOverride: string | undefined,
    rootDocument: Document,
): string {
    if (targetLanguageOverride) return targetLanguageOverride;
    if (configuredTarget !== 'auto') return configuredTarget;
    const pageLanguage = normalizeLanguageCode(rootDocument.documentElement?.lang);
    return options.to.some(({value}) => value === pageLanguage)
        ? pageLanguage
        : defaultOption.inputBoxTranslationTarget;
}

/** 执行单次输入框翻译生命周期：防重入、冻结快照、并行显示状态条、翻译并安全落地或回退预览。 */
export async function runInputBoxTranslation(
    session: InputTranslationSessionState,
    element: HTMLElement,
    signal: AbortSignal,
    sourceTextOverride?: string,
): Promise<void> {
    const {deps} = session;
    const resolvedInput = resolveTranslationInput(element, deps.config, sourceTextOverride);
    const {
        originalText, restoreText, fullOriginalText, selectionRange, partialDelimiter, editableReplaceTail, targetLanguageOverride,
    } = resolvedInput;
    const outputMode = normalizeInputBoxTranslationOutputMode(deps.config.inputBoxTranslationOutputMode);
    const bilingual = outputMode !== 'replace';
    const targetLanguage = resolveInputBoxTargetLanguage(
        deps.config.inputBoxTranslationTarget,
        targetLanguageOverride,
        deps.document,
    );
    const targetLanguageDetail = getMultilingualTargetLanguageLabel(
        targetLanguage,
        targetLanguage,
        normalizeUiLanguage(deps.config.uiLanguage),
    ).split(' / ')[0];
    const previousBilingual = session.bilingualOutputs.get(element);
    if (bilingual && !selectionRange && !partialDelimiter && previousBilingual
        && previousBilingual.text === originalText
        && previousBilingual.targetLanguage === targetLanguage
        && previousBilingual.outputMode === outputMode) return;
    if (session.activeController && session.activeElement === element
        && session.activeSnapshot === getInputBoxValueSnapshot(element)) return;

    session.cancelActiveSession();
    session.sessionDirty = true;
    const requestId = session.activeRequestId;
    const requestController = new AbortController();
    session.activeController = requestController;
    const requestSignal = requestController.signal;
    session.activeElement = element;
    const configGeneration = deps.readConfigGeneration();
    const inputSnapshot = getInputBoxValueSnapshot(element);
    session.activeSnapshot = inputSnapshot;
    const clientRequestId = `${session.requestPrefix}:${requestId}`;
    const editGeneration = session.readEditGeneration(element);
    session.observedInputValues.set(element, inputSnapshot);
    const {requestTimeoutMs, responseTimeoutMs} = resolveRequestTimeouts(session);
    const guards = buildRunGuards(session, element, signal, requestId, requestSignal, configGeneration, inputSnapshot, editGeneration);
    const ctx: ActiveRunContext = {
        session, element, signal, requestId, requestSignal, configGeneration, inputSnapshot, editGeneration,
        originalText, restoreText, fullOriginalText, selectionRange, partialDelimiter, editableReplaceTail,
        outputMode, bilingual, targetLanguage, targetLanguageDetail, ...guards,
    };

    const handleAbort = () => guards.clearOwnedVisuals();
    const cancelRemote = () => {
        try {
            void Promise.resolve(deps.sendMessage({type: TRANSLATION_CANCEL_MESSAGE_TYPE, clientRequestId})).catch(() => undefined);
        } catch { /* 卸载期间取消通知只能尽力发送，页面仍立即释放请求。 */ }
    };
    requestSignal.addEventListener('abort', cancelRemote, {once: true});
    signal.addEventListener('abort', handleAbort, {once: true});
    requestSignal.addEventListener('abort', handleAbort, {once: true});

    try {
        await executeTranslationRequest(
            ctx, clientRequestId, cancelRemote, requestTimeoutMs, responseTimeoutMs, sourceTextOverride,
        );
    } finally {
        signal.removeEventListener('abort', handleAbort);
        requestSignal.removeEventListener('abort', handleAbort);
        requestSignal.removeEventListener('abort', cancelRemote);
        if (session.activeController === requestController) {
            session.activeController = null;
            session.activeSnapshot = null;
        }
    }
}
