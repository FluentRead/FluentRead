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
import {appendOptionalBearer, resolveHttpProxyUrl} from './auth';
import {abortErrorFromSignal, runtimeFetch} from '@/src/platform/http/runtime';
import {requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {TRANSLATION_COMPACT_BATCH, type TranslationProviderRequest} from '@/src/services/translation/types';
import {buildAiTemplateInput, createCompactBatchTruncatedError, executeAiJsonRequest, parseOpenAiChatSse, resolveTranslationStreamObserver} from './aiHttp';
import {normalizeOpenAICompatibleUsage} from './usage';

// 文档：https://help.aliyun.com/zh/dashscope/developer-reference/tongyi-thousand-questions-metering-and-billing
async function tongyi(message: TranslationProviderRequest<string>) {
    const current = requireTranslationProviderConfig(message);
    const service = message.serviceOverride || services.tongyi;
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    // 构建请求头
    const headers = new Headers();
    headers.append('Content-Type', 'application/json');
    appendOptionalBearer(headers, current.token[service]);

    // 判断是否使用代理
    const selectedModel = message.modelOverride || current.model[service];
    const configuredModel = resolveConfiguredModel(selectedModel, current.customModel[service]);
    const officialUrl = configuredModel === currentModelIds.tongyiTokenPlan
        ? tongyiTokenPlanUrl
        : urls[services.tongyi];
    const url = resolveHttpProxyUrl(current.proxy[service], officialUrl, '通义千问代理地址');

    const compactBatch = current[TRANSLATION_COMPACT_BATCH] === true;
    const stream = !configuredModel.startsWith('qwen-mt') && Boolean(resolveTranslationStreamObserver(message, current));
    const body = tongyiMsgTemplate({
        ...buildAiTemplateInput(message, message.origin, service, current),
        sourceLanguage: message.sourceLanguage,
        stream,
    });

    return executeAiJsonRequest({
        message,
        current,
        configuredModel,
        httpErrorLabel: '翻译失败',
        invalidJsonMessage: '通义千问返回的不是有效 JSON',
        fetch: (abortSignal) => runtimeFetch(url, {
            method: method.POST,
            headers,
            body,
            signal: abortSignal,
        }),
        resolveUsage: (result, actualModel) => normalizeOpenAICompatibleUsage(result?.usage, actualModel),
        parseResult: (result, status) => {
            const choice = result?.choices?.[0];
            if (compactBatch && choice?.finish_reason === 'length') {
                throw createCompactBatchTruncatedError(status);
            }
            const translatedText = choice?.message?.content;
            if (typeof translatedText !== 'string' || !translatedText.trim()) {
                throw new Error('通义千问返回数据格式异常：缺少文本内容');
            }
            return translatedText;
        },
        parseSse: (resp, signal, onTextDelta) => parseOpenAiChatSse(
            resp, signal, onTextDelta, configuredModel, normalizeOpenAICompatibleUsage, '通义千问返回数据格式异常：缺少文本内容', compactBatch,
        ),
    });
}

export default tongyi;
