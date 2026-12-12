/**
 * @file src/features/input-translation/content/configKey.ts
 *
 * 文件职责：定义网页输入框翻译的配置/依赖契约、连接指纹计算、启用判定、保留原生撤销栈的安全写回以及带超时的后台翻译请求封装。
 * 主要内容：导出 InputTranslationContentConfig、InputTranslationContentDependencies、InputTranslationContentFeature、inputBoxTranslationConfigKey、isInputBoxTranslationEnabled、setInputBoxText、INPUT_TRANSLATION_TIMEOUT_MS 与 translateInputBox；原生表单控件优先经 execCommand('insertText') 写入以保留浏览器原生撤销栈，失败时回退原生 value setter + InputEvent('input')（支持局部选区与单行空格双语拼接且不派发多余 change 事件）。
 * 模块边界：无 UI/监听器副作用，不持有输入框翻译会话状态，供 content/index.ts 与相关测试复用。
 */

import type {ContentScriptContext} from 'wxt/utils/content-script-context';
import type {ShadowRootContentScriptUi} from 'wxt/utils/content-script-ui/shadow-root';
import {normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {services as translationServices, servicesType} from '@/src/core/config/catalog';
import {getCompositeTranslationConfigFingerprint, type CompositeTranslationProvider} from '@/src/core/config/compositeTranslation';
import {
    DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL,
    isInputBoxTranslationAIService,
    isInputBoxTranslationConfiguredEnabled,
    normalizeCustomInputBoxTranslationHotkey,
    normalizeInputBoxTranslationDelimiter,
    normalizeInputBoxTranslationDelimiterEnabled,
    normalizeInputBoxTranslationOutputMode,
    type InputBoxTranslationOutputMode,
} from '@/src/core/config/inputTranslation';
import {parseApiKeyRequirementKey} from '@/src/core/config/validation';
import {replaceEditableText} from './editableHost';
import {getDeepActiveElement, isFormControl, isInputElement, type InputBoxSelection} from './inputBox';

export interface InputTranslationContentConfig {
    on?: boolean;
    uiLanguage?: string;
    theme?: string;
    service?: string;
    aiRequestTimeoutMs?: number;
    compositeTranslationProviders?: readonly CompositeTranslationProvider[];
    disabledTranslationServices?: readonly string[];
    inputBoxTranslationTrigger: string;
    customInputBoxTranslationHotkey?: string;
    inputBoxTranslationTarget: string;
    inputBoxTranslationOutputMode?: string;
    inputBoxTranslationInterval?: number;
    inputBoxTranslationService?: string;
    inputBoxTranslationModel?: string;
    inputBoxTranslationPrompt?: string;
    inputBoxTranslationSystemPrompt?: string;
    inputBoxTranslationDelimiterEnabled?: boolean;
    inputBoxTranslationDelimiter?: string;
    animations?: boolean;
}

export interface InputTranslationContentDependencies {
    context: ContentScriptContext;
    config: InputTranslationContentConfig;
    isSiteDisabled: () => boolean;
    readConfigGeneration: () => number;
    sendMessage: (message: unknown) => Promise<unknown>;
    document: Document;
    createUi: <T extends HTMLElement>(
        context: ContentScriptContext,
        options: {
            name: string;
            position: 'overlay';
            alignment: 'top-left';
            zIndex: number;
            mode: 'closed';
            inheritStyles: false;
            css: string;
            onMount: (container: HTMLElement) => T;
        },
    ) => Promise<ShadowRootContentScriptUi<T>>;
    logger: Pick<Console, 'error'>;
}

export interface InputTranslationContentFeature {
    mount: (signal: AbortSignal) => void;
    invalidate: () => void;
}

function hashConfigValue(value: unknown): string {
    const serialized = JSON.stringify(value)!;
    let hash = 2166136261;
    for (let index = 0; index < serialized.length; index += 1) {
        hash ^= serialized.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
}

/** 仅提取输入翻译实际服务（独立或继承）会读取的连接/模型配置，避免无关网页翻译设置作废请求。 */
function inputBoxTranslationConnectionKey(value: InputTranslationContentConfig): string {
    const source = value as unknown as Record<string, unknown>;
    const service = value.inputBoxTranslationService || value.service || translationServices.freeTranslation;
    const compositeFingerprint = getCompositeTranslationConfigFingerprint(value, service);
    if (compositeFingerprint) {
        return isInputBoxTranslationAIService(
            service,
            value.compositeTranslationProviders,
            value.disabledTranslationServices,
        )
            ? `${compositeFingerprint}:aiTimeout:${normalizeAiRequestTimeoutMs(value.aiRequestTimeoutMs)}`
            : compositeFingerprint;
    }
    const serviceValue = (key: string): unknown => {
        const candidate = source[key];
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
            return (candidate as Record<string, unknown>)[service];
        }
        return candidate;
    };
    const customProvider = Array.isArray(source.customOpenAIProviders)
        ? source.customOpenAIProviders.find((item) => (
            item && typeof item === 'object' && (item as {id?: unknown}).id === service
        ))
        : undefined;
    const selectedRequireApiKey = Object.fromEntries(
        Object.entries((source.requireApiKey && typeof source.requireApiKey === 'object')
            ? source.requireApiKey as Record<string, unknown>
            : {}).filter(([key]) => key === service
                || key.startsWith(`${service}:`)
                || parseApiKeyRequirementKey(key)?.[0] === service),
    );
    const selected = {
        service,
        aiRequestTimeoutMs: servicesType.isAI(service) ? normalizeAiRequestTimeoutMs(value.aiRequestTimeoutMs) : undefined,
        model: serviceValue('model'),
        customModel: serviceValue('customModel'),
        serviceRegion: serviceValue('serviceRegion'),
        modelThinking: serviceValue('modelThinking'),
        requireApiKey: Object.keys(selectedRequireApiKey).length ? selectedRequireApiKey : undefined,
        proxy: serviceValue('proxy'),
        token: serviceValue('token'),
        apiKeys: serviceValue('apiKeys'),
        apiKeyRotationEnabled: serviceValue('apiKeyRotationEnabled'),
        secret: serviceValue('secret'),
        customHeaders: serviceValue('customHeaders'),
        customBody: serviceValue('customBody'),
        customProvider,
        endpoint: service === translationServices.custom ? source.custom : undefined,
        newApiUrl: service === translationServices.newapi ? source.newApiUrl : undefined,
        azureOpenaiEndpoint: service === translationServices.azureOpenai ? source.azureOpenaiEndpoint : undefined,
        deeplx: service === translationServices.deeplx ? source.deeplx : undefined,
        myMemoryEmail: service === translationServices.myMemory ? source.myMemoryEmail : undefined,
        youdaoCredentials: service === translationServices.youdao
            ? [source.youdaoAppKey, source.youdaoAppSecret]
            : undefined,
        tencentCredentials: [
            translationServices.tencent,
            translationServices.huanYuan,
            translationServices.huanYuanTranslation,
        ].includes(service)
            ? [source.tencentSecretId, source.tencentSecretKey]
            : undefined,
        deeplPlan: service === translationServices.deepL ? source.deeplApiPlan : undefined,
        freeTranslationOrder: service === translationServices.freeTranslation ? source.freeTranslationOrder : undefined,
        freeTranslationMode: service === translationServices.freeTranslation ? source.freeTranslationMode : undefined,
        minimaxPlan: service === translationServices.minimax ? source.minimaxBillingPlan : undefined,
        minimaxRegion: service === translationServices.minimax ? source.minimaxRegion : undefined,
        mimoPlan: service === translationServices.mimo ? source.mimoBillingPlan : undefined,
        mimoRegion: service === translationServices.mimo ? source.mimoRegion : undefined,
        deepseekApiType: service === translationServices.deepseek ? source.deepseekApiType : undefined,
    };
    const hasSelectedValue = Object.entries(selected).some(([key, item]) => key !== 'service' && item !== undefined);
    return hasSelectedValue ? hashConfigValue(selected) : '';
}

export function inputBoxTranslationConfigKey(value: InputTranslationContentConfig): string {
    const key = [
        value.on,
        value.inputBoxTranslationTrigger,
        value.inputBoxTranslationTarget,
        normalizeInputBoxTranslationOutputMode(value.inputBoxTranslationOutputMode),
        value.inputBoxTranslationInterval ?? DEFAULT_INPUT_BOX_TRANSLATION_INTERVAL,
        value.inputBoxTranslationService || value.service || translationServices.freeTranslation,
        value.inputBoxTranslationModel ?? '',
        value.inputBoxTranslationPrompt ?? '',
        value.inputBoxTranslationSystemPrompt ?? '',
    ];
    const customHotkey = value.inputBoxTranslationTrigger === 'custom'
        ? normalizeCustomInputBoxTranslationHotkey(value.customInputBoxTranslationHotkey)
        : '';
    if (customHotkey) key.push(`hotkey:${customHotkey}`);
    if (normalizeInputBoxTranslationDelimiterEnabled(value.inputBoxTranslationDelimiterEnabled)) {
        key.push(`delimiter:${normalizeInputBoxTranslationDelimiter(value.inputBoxTranslationDelimiter, value.inputBoxTranslationTrigger)}`);
    }
    const connectionKey = inputBoxTranslationConnectionKey(value);
    if (connectionKey) key.push(connectionKey);
    return JSON.stringify(key);
}

export function isInputBoxTranslationEnabled(
    config: Pick<InputTranslationContentConfig, 'on' | 'inputBoxTranslationTrigger' | 'customInputBoxTranslationHotkey'>,
    isSiteDisabled = false,
): boolean {
    return !isSiteDisabled
        && config.on !== false
        && isInputBoxTranslationConfiguredEnabled(
            config.inputBoxTranslationTrigger,
            config.customInputBoxTranslationHotkey,
        );
}

/** 格式化表单控件的写回文本：单行 input 将换行归一为单空格，双语模式单行用空格、多行用换行拼接。 */
export function formatFormControlOutput(
    source: string,
    translated: string,
    outputMode: InputBoxTranslationOutputMode,
    isSingleLineInput: boolean,
): string {
    const normalized = isSingleLineInput ? translated.replace(/[\r\n]+/g, ' ') : translated;
    if (outputMode === 'replace') return normalized;
    const separator = isSingleLineInput ? ' ' : '\n';
    return outputMode === 'append' ? `${source}${separator}${normalized}` : `${normalized}${separator}${source}`;
}

/**
 * 把文本写回输入目标，返回是否已写入。
 * 已聚焦的原生控件优先尝试 execCommand('insertText') 以保留浏览器原生撤销栈，失焦控件直接走非聚焦的原生 value setter + InputEvent('input')
 * 以避免抢夺用户当前焦点；支持局部选区写回且不派发多余 change 事件；编辑宿主经 editableHost.ts 的原生编辑路径异步写入。
 */
export async function setInputBoxText(
    element: HTMLElement,
    text: string,
    isCurrent: () => boolean = () => true,
    outputMode: InputBoxTranslationOutputMode = 'replace',
    signal?: AbortSignal,
    selectionRange?: InputBoxSelection,
): Promise<boolean> {
    // 写回本身也是安全边界：异步期间页面可能把普通输入框改成 password 或只读，
    // 直接调用者也不能绕过资格判定。
    if (!isInputElement(element)) return false;

    if (isFormControl(element)) {
        if (!isCurrent()) return false;
        const currentValue = element.value;
        const isSingleLineInput = element.tagName.toLowerCase() === 'input';
        const start = selectionRange ? Math.max(0, Math.min(selectionRange.start, currentValue.length)) : 0;
        const end = selectionRange ? Math.max(start, Math.min(selectionRange.end, currentValue.length)) : currentValue.length;
        const targetText = currentValue.slice(start, end);
        const replacement = formatFormControlOutput(targetText, text, outputMode, isSingleLineInput);
        const expectedValue = `${currentValue.slice(0, start)}${replacement}${currentValue.slice(end)}`;
        const caretAfter = start + replacement.length;

        const ownerDoc = element.ownerDocument;
        const isFocused = Boolean(ownerDoc && getDeepActiveElement(ownerDoc) === element);
        if (isFocused
            && typeof ownerDoc!.execCommand === 'function'
            && typeof element.setSelectionRange === 'function') {
            try {
                element.setSelectionRange(start, end);
                if (ownerDoc!.execCommand('insertText', false, replacement) && element.value === expectedValue) {
                    element.setSelectionRange(caretAfter, caretAfter);
                    return true;
                }
            } catch {
                // 受限环境上 execCommand 异常时回退到受控 setter 路径。
            }
        }

        // React/Vue 等受控输入框通过自身 tracker 观察原生 setter；直接赋值可能被宿主回滚。
        const valueSetter = Object.getOwnPropertyDescriptor(
            Object.getPrototypeOf(element),
            'value',
        )?.set;
        if (valueSetter) valueSetter.call(element, expectedValue);
        else element.value = expectedValue;
        // 仅在控件未归属他处焦点时更新选区，避免 Safari 等浏览器因 setSelectionRange 抢回焦点。
        if ((!ownerDoc || isFocused) && typeof element.setSelectionRange === 'function') {
            try {
                element.setSelectionRange(caretAfter, caretAfter);
            } catch { /* 非支持选区的模拟或特殊输入控件跳过光标定位。 */ }
        }
        const InputEventCtor = ownerDoc?.defaultView?.InputEvent;
        const inputEvent = typeof InputEventCtor === 'function'
            ? new InputEventCtor('input', {
                bubbles: true,
                inputType: 'insertReplacementText',
                data: replacement,
            })
            : new Event('input', {bubbles: true});
        element.dispatchEvent(inputEvent);
        return true;
    }

    // 富文本编辑器由自身模型渲染 DOM；直接改写 innerText 会被回滚或删除链接、mention 等结构。
    const value = outputMode === 'append' ? `\n${text}` : outputMode === 'prepend' ? `${text}\n` : text;
    const selectionMode = outputMode === 'append' ? 'end' : outputMode === 'prepend' ? 'start' : 'all';
    return await replaceEditableText(element, value, isCurrent, selectionMode, '', signal) === 'replaced';
}

/** 包含后台唤醒与配置水合的页面等待上限，避免消息故障让编辑器永久停留在翻译中。 */
export const INPUT_TRANSLATION_TIMEOUT_MS = 60_000;
export const INPUT_MACHINE_PROVIDER_TIMEOUT_MS = 45_000;
export const INPUT_TRANSLATION_RESPONSE_GRACE_MS = 1_000;

export async function translateInputBox(
    sendMessage: (message: unknown) => Promise<unknown>,
    text: string,
    targetLang: string,
    clientRequestId: string,
    signal: AbortSignal,
    cancelRemote: () => void,
    requestTimeoutMs: number,
    responseTimeoutMs: number,
): Promise<string> {
    const result = await new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
        };
        const abort = () => { cleanup(); reject(new DOMException('输入框翻译已取消', 'AbortError')); };
        if (signal.aborted) { abort(); return; }
        signal.addEventListener('abort', abort, {once: true});
        timer = setTimeout(() => {
            cleanup();
            cancelRemote();
            reject(new DOMException('输入框翻译等待超时', 'TimeoutError'));
        }, responseTimeoutMs);
        Promise.resolve().then(() => {
            if (signal.aborted) throw new DOMException('输入框翻译已取消', 'AbortError');
            return sendMessage({type: 'inputBoxTranslation', text, targetLang, clientRequestId, requestTimeoutMs});
        }).then(resolve, reject).finally(cleanup);
    }) as {success?: boolean; translatedText?: string; error?: string} | undefined;

    if (result?.success === true && typeof result.translatedText === 'string' && result.translatedText.trim()) {
        return result.translatedText;
    }
    throw new Error(result?.error || '翻译失败');
}
