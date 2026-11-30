/**
 * @file src/features/input-translation/background/handler.ts
 * 文件职责：定义输入框快捷翻译的后台消息处理器，在调用共享翻译 broker 前校验原文和目标语言，并统一返回成功译文结构。
 * 主要内容：包含 inputBoxTranslation 消息常量、请求/响应与依赖接口、非空字符串、可选请求标识和有界超时解析，按发送者注册可取消请求，在配置水合和共享翻译 broker 调用期间响应取消，冻结本地服务配置与超时快照（准确支持含 AI 成员的组合服务提示词与 AI 超时预算），并原样保留用户换行且保证同语言早退检测与请求原文一致。
 * 模块边界：此文件不监听键盘、不修改输入框也不绑定具体 provider；content feature 负责触发和提交，翻译实现与请求注册表由 composition root 注入，统一路由负责错误响应。网页消息只能携带纯文本、目标语言、取消标识和不超出配置的请求预算，服务、模型、提示词与凭据均从后台配置读取。
 */
import {servicesType, resolveConfiguredModel} from '@/src/core/config/catalog';
import {getCompositeTranslationProvider, isCompositeTranslationProviderId} from '@/src/core/config/compositeTranslation';
import {Config} from '@/src/core/config/model';
import {MAX_AI_REQUEST_TIMEOUT_MS, normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import {
    DEFAULT_INPUT_BOX_TRANSLATION_SYSTEM_PROMPT,
    completeInputBoxTranslationPrompt,
    isInputBoxTranslationAIService,
    normalizeInputBoxTranslationModel,
    normalizeInputBoxTranslationPrompt,
    normalizeInputBoxTranslationService,
    supportsInputBoxTranslationPrompt,
} from '@/src/core/config/inputTranslation';
import {
    attachTranslationGlossaryContext,
    translationPrivacyContext,
    attachTranslationProviderConfig,
    attachTranslationRequestControl,
    createTranslationProviderConfigSnapshot,
} from '@/src/services/translation/requestSnapshot';
import {selectPrivateTranslationRoute} from '@/src/services/translation/privateRouting';
import type {TranslationRequestControl, TranslationSingleRequestMessage} from '@/src/services/translation/types';
export const INPUT_BOX_TRANSLATION_MESSAGE_TYPE = 'inputBoxTranslation' as const;

export interface InputBoxTranslationMessage {
    type: typeof INPUT_BOX_TRANSLATION_MESSAGE_TYPE;
    text?: unknown;
    targetLang?: unknown;
    clientRequestId?: unknown;
    requestTimeoutMs?: unknown;
}

/** 仅约束 composition root 提供的发送者上下文，不依赖 app 的具体后台实现。 */
export interface InputBoxTranslationRequestContext {
    sender?: {
        id?: string;
        url?: string;
        frameId?: number;
        documentId?: string;
        tab?: {id?: number; incognito?: boolean};
    };
}

/** 复用共享取消注册表；feature 只消费 run，不拥有其它入口的请求。 */
export interface InputBoxTranslationRequestRegistry {
    run<T>(clientRequestId: string, context: InputBoxTranslationRequestContext, operation: (
        signal: AbortSignal,
        ownershipKey: string,
    ) => Promise<T>): Promise<T>;
}

export interface InputBoxTranslationResponse {
    success: true;
    translatedText: string;
}

export interface InputBoxTranslationDependencies {
    readonly ready: Promise<unknown>;
    readonly getConfig: () => Config;
    readonly translate: (message: TranslationSingleRequestMessage) => Promise<string | string[]>;
    readonly requestRegistry?: InputBoxTranslationRequestRegistry;
}

export interface InputBoxTranslationHandler {
    readonly type: typeof INPUT_BOX_TRANSLATION_MESSAGE_TYPE;
    handle(message: InputBoxTranslationMessage, context?: InputBoxTranslationRequestContext): Promise<InputBoxTranslationResponse>;
}

function parseRequiredString(value: unknown, field: string): string {
    if (typeof value !== 'string') throw new TypeError(`输入框翻译 ${field} 必须是字符串`);
    if (!value.trim()) throw new TypeError(`输入框翻译 ${field} 不能为空`);
    return field === 'targetLang' ? value.trim() : value;
}

function parseClientRequestId(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(value)) {
        throw new TypeError('输入框翻译 clientRequestId 格式无效');
    }
    return value;
}

function parseRequestTimeoutMs(value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > MAX_AI_REQUEST_TIMEOUT_MS) {
        throw new TypeError('输入框翻译 requestTimeoutMs 必须是有效的正数预算');
    }
    return Math.floor(value);
}

function createAbortError(): Error {
    const error = new Error('输入框翻译已取消');
    error.name = 'AbortError';
    return error;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw createAbortError();
}

/** 配置水合之前也响应取消，取消后不读取配置或启动 provider。 */
async function waitForReady(ready: Promise<unknown>, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (!signal) {
        await ready;
        return;
    }
    await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            signal.removeEventListener('abort', onAbort);
            reject(createAbortError());
        };
        signal.addEventListener('abort', onAbort, {once: true});
        ready.then(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
    throwIfAborted(signal);
}

/**
 * 从本地配置按独立选择或网页默认建立输入框翻译 provider snapshot。
 * 通用提示词型 AI 服务及组合中启用的该类 AI 成员接收输入框 prompt；机器翻译和原生 MT 模型沿用原配置，
 * 原文完整保留用户换行，不再改写段落断行。
 */
export function createInputBoxTranslationRequest(
    current: Config,
    text: string,
    targetLanguage: string,
    requestTimeoutMs?: number,
    privacyContext: ReturnType<typeof translationPrivacyContext> = {},
): TranslationSingleRequestMessage {
    // 提示词必须绑定最终服务，包括从普通机翻切换到无痕 AI 的情况。
    const route = selectPrivateTranslationRoute(current, privacyContext.privateContext);
    const service = route?.service || normalizeInputBoxTranslationService(
        current.inputBoxTranslationService,
        current.customOpenAIProviders,
        current.compositeTranslationProviders,
    ) || current.service;
    const model = route?.model || normalizeInputBoxTranslationModel(current.inputBoxTranslationModel);
    const configuredModel = resolveConfiguredModel(current.model[service], current.customModel[service]);
    const effectiveModel = model || configuredModel;
    const promptServices: string[] = [];
    if (isCompositeTranslationProviderId(service)) {
        const compositeProvider = getCompositeTranslationProvider(current.compositeTranslationProviders, service);
        for (const member of compositeProvider?.services ?? []) {
            if (isTranslationServiceDisabled(current.disabledTranslationServices, member)) continue;
            const memberModel = resolveConfiguredModel(current.model[member], current.customModel[member]);
            if (supportsInputBoxTranslationPrompt(member, memberModel)) {
                promptServices.push(member);
            }
        }
    } else if (supportsInputBoxTranslationPrompt(service, effectiveModel)) {
        promptServices.push(service);
    }
    const systemPrompt = normalizeInputBoxTranslationPrompt(current.inputBoxTranslationSystemPrompt).trim()
        || DEFAULT_INPUT_BOX_TRANSLATION_SYSTEM_PROMPT;
    const userPrompt = completeInputBoxTranslationPrompt(current.inputBoxTranslationPrompt);
    const snapshotSource = promptServices.length > 0
        ? {
            ...current,
            system_role: {
                ...current.system_role,
                ...Object.fromEntries(promptServices.map(target => [target, systemPrompt])),
            },
            user_role: {
                ...current.user_role,
                ...Object.fromEntries(promptServices.map(target => [target, userPrompt])),
            },
        }
        : current;
    const snapshot = createTranslationProviderConfigSnapshot(snapshotSource);
    const configuredTimeoutMs = isInputBoxTranslationAIService(
        service,
        current.compositeTranslationProviders,
        current.disabledTranslationServices,
    ) ? normalizeAiRequestTimeoutMs(snapshot.aiRequestTimeoutMs) : 45_000;
    return attachTranslationGlossaryContext(attachTranslationProviderConfig({
        origin: text,
        sourceLanguage: 'auto',
        targetLanguage,
        enableAIContext: false,
        glossaryIds: [],
        serviceOverride: service,
        ...(servicesType.isUseModel(service) && model ? {modelOverride: model} : {}),
        useCache: current.useCache,
        requestTimeoutMs: Math.min(configuredTimeoutMs, requestTimeoutMs ?? configuredTimeoutMs),
    }, snapshot), privacyContext);
}

/** 创建输入框翻译 handler；服务、模型、提示词和凭据均由后台配置快照决定。 */
export function createInputBoxTranslationHandler(
    dependencies: InputBoxTranslationDependencies,
): InputBoxTranslationHandler {
    return {
        type: INPUT_BOX_TRANSLATION_MESSAGE_TYPE,
        async handle(message, context = {}) {
            const privacyContext = translationPrivacyContext(context);
            // 步骤 1：页面消息先经过严格协议收窄，避免对象、HTML 或空值进入翻译 broker。
            const text = parseRequiredString(message.text, 'text');
            const targetLanguage = parseRequiredString(message.targetLang, 'targetLang');
            const clientRequestId = parseClientRequestId(message.clientRequestId);
            const requestTimeoutMs = parseRequestTimeoutMs(message.requestTimeoutMs);
            const translate = async (control?: TranslationRequestControl): Promise<InputBoxTranslationResponse> => {
                const signal = control?.signal;
                await waitForReady(dependencies.ready, signal);
                // 步骤 2：服务、模型、提示词和凭据均从配置读取，并在 provider await 前冻结。
                const request = createInputBoxTranslationRequest(dependencies.getConfig(), text, targetLanguage, requestTimeoutMs, privacyContext);
                if (control) attachTranslationRequestControl(request, control);
                if (shouldSkipTranslationForTarget(request.origin, targetLanguage)) {
                    throwIfAborted(signal);
                    return {success: true, translatedText: text};
                }
                const result = await dependencies.translate(request);
                throwIfAborted(signal);
                const translatedText = Array.isArray(result) ? result[0] : result;
                if (typeof translatedText !== 'string' || !translatedText.trim()) {
                    throw new Error('输入框翻译未返回有效译文');
                }
                return {success: true, translatedText};
            };
            if (!clientRequestId) return translate();
            if (!dependencies.requestRegistry) throw new Error('输入框翻译取消注册表未配置');
            return dependencies.requestRegistry.run(clientRequestId, context,
                (signal, ownershipKey) => translate({signal, ownershipKey}));
        },
    };
}
