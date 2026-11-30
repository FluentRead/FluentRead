/**
 * @file src/providers/translation/tongyi.ts
 * 字幕参考：将后台规范化的相邻 cue 标记交给共用提示模板，供应商协议与返回结构保持原契约。
 *
 * 文件职责：适配阿里云通义千问 OpenAI 兼容接口，并根据模型选择常规或 token-plan 计费端点。
 * 主要内容：从配置快照解析服务、模型、proxy 和 token，使用 tongyiMsgTemplate 生成 payload，通过 runtimeFetch 请求，旁路上报 OpenAI-compatible 用量并读取 choices 译文。 可核对的公开符号包括 default:tongyi。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {currentModelIds, resolveConfiguredModel, services} from "@/src/core/config/catalog";
import {method, tongyiTokenPlanUrl, urls} from "@/src/core/config/constants";
import {tongyiMsgTemplate} from '@/src/services/translation/templates';
import {appendOptionalBearer} from './auth';
import {createHttpStatusError, createImageInputHttpError, readJsonResponse} from '@/src/platform/http/errors';
import {abortErrorFromSignal, cancelUnreadResponseBody, createRuntimeAbortContext, runtimeFetch} from '@/src/platform/http/runtime';
import {normalizeAiRequestTimeoutMs} from '@/src/core/config/aiRequestTimeout';
import {
    requireTranslationProviderConfig,
    observeTranslationHttpResponse,
    reportTranslationModelUsage,
    reportTranslationModelUsageFailure,
    getTranslationImageInput,
} from '@/src/services/translation/requestSnapshot';
import {TRANSLATION_COMPACT_BATCH, type TranslationProviderRequest} from '@/src/services/translation/types';
import {normalizeOpenAICompatibleUsage} from './usage';

// 文档：https://help.aliyun.com/zh/dashscope/developer-reference/tongyi-thousand-questions-metering-and-billing
async function tongyi(message: TranslationProviderRequest<string>) {
    const current = requireTranslationProviderConfig(message);
    const service = message.serviceOverride || services.tongyi;
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    // 构建请求头
    let headers = new Headers();
    headers.append('Content-Type', 'application/json');
    appendOptionalBearer(headers, current.token[service]);

    // 判断是否使用代理
    const selectedModel = message.modelOverride || current.model[service];
    const configuredModel = resolveConfiguredModel(selectedModel, current.customModel[service]);
    const officialUrl = configuredModel === currentModelIds.tongyiTokenPlan
        ? tongyiTokenPlanUrl
        : urls[services.tongyi];
    const url: string = current.proxy[service]?.trim() || officialUrl;

    const body = tongyiMsgTemplate({
        origin: message.origin,
        context: message.pageContext,
        subtitleContext: message.subtitleContext,
        prompt: message.summaryPrompt,
        systemPrompt: message.summarySystemPrompt,
        serviceOverride: service,
        targetLanguage: message.targetLanguage,
        modelOverride: message.modelOverride,
        current,
        thinkingOverride: message.thinkingOverride,
        sourceLanguage: message.sourceLanguage,
        imageInput: getTranslationImageInput(message),
    });
    // broker 数值是扣除排队/摘要后的预算；直接 provider 调用才使用冻结配置默认值。
    const timeoutMs = typeof message.requestTimeoutMs === 'number' && Number.isFinite(message.requestTimeoutMs)
        ? Math.max(1, Math.floor(message.requestTimeoutMs)) : normalizeAiRequestTimeoutMs(current.aiRequestTimeoutMs);
    const abortContext = createRuntimeAbortContext(timeoutMs, message.abortSignal);
    const startedAt = Date.now();
    let attemptReported = false;
    try {
        const resp = await runtimeFetch(url, {
            method: method.POST,
            headers: headers,
            body,
            signal: abortContext.signal,
        });
        observeTranslationHttpResponse(message, resp);
        if (!resp.ok) {
            reportTranslationModelUsageFailure(message, undefined, startedAt, configuredModel, resp.status);
            attemptReported = true;
            const error = getTranslationImageInput(message) ? await createImageInputHttpError(resp, '翻译失败') : createHttpStatusError(resp, '翻译失败');
            cancelUnreadResponseBody(resp);
            throw error;
        }
        const result = await readJsonResponse<any>(resp, '通义千问返回的不是有效 JSON', abortContext.signal);
        if (abortContext.signal.aborted) throw abortErrorFromSignal(abortContext.signal);
        const actualModel = typeof result?.model === 'string' && result.model.trim()
            ? result.model
            : configuredModel;
        const choice = result?.choices?.[0];
        if (current[TRANSLATION_COMPACT_BATCH] === true && choice?.finish_reason === 'length') {
            const error = Object.assign(new Error('批量翻译返回格式异常'), {
                kind: 'response', retryable: false, code: 'AI_MULTI_SEGMENT_RESPONSE_INVALID', statusCode: resp.status,
            });
            attemptReported = true;
            reportTranslationModelUsage(message, {
                ...normalizeOpenAICompatibleUsage(result?.usage, actualModel),
                startedAt,
                durationMs: Math.max(0, Date.now() - startedAt),
                outcome: 'error',
                statusCode: resp.status,
            });
            throw error;
        }
        const translatedText = choice?.message?.content;
        if (typeof translatedText !== 'string' || !translatedText.trim()) {
            throw new Error('通义千问返回数据格式异常：缺少文本内容');
        }
        reportTranslationModelUsage(message, {
            ...normalizeOpenAICompatibleUsage(result?.usage, actualModel),
            startedAt,
            durationMs: Math.max(0, Date.now() - startedAt),
            outcome: 'success',
            statusCode: resp.status,
        });
        attemptReported = true;
        return translatedText;
    } catch (error) {
        const failure = abortContext.didTimeout()
            ? Object.assign(new Error('当前翻译服务请求超时，请稍后重试。'), {name: 'TimeoutError', kind: 'timeout', retryable: true})
            : error;
        if (!attemptReported) {
            reportTranslationModelUsageFailure(message, failure, startedAt, configuredModel);
        }
        throw failure;
    } finally {
        abortContext.cleanup();
    }
}

export default tongyi;


//
