/**
 * @file src/providers/translation/zhipu.ts
 * 字幕参考：将后台规范化的相邻 cue 标记交给共用提示模板，供应商协议与返回结构保持原契约。
 *
 * 文件职责：适配智谱 BigModel 聊天接口，支持代理地址、多 Key 独立短期 JWT 缓存、轻量 JSON 批次截断识别与推理标签清理。
 * 主要内容：按服务与 Key 隔离缓存派生 JWT，使用 commonMsgTemplate 生成消息，从配置快照选择模型、代理与超时预算，通过 runtimeFetch 归一用量、拒绝截断批次并清洗推理内容后返回译文。 可核对的公开符号包括 default:zhipu。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {method, urls} from "@/src/core/config/constants";
import {resolveConfiguredModel, services} from "@/src/core/config/catalog";
import {commonMsgTemplate} from '@/src/services/translation/templates';
import {stripTranslationReasoning as contentPostHandler} from '@/src/core/translation/prompts';
import {isApiKeyRequired} from "@/src/core/config/validation";
import {abortErrorFromSignal, runtimeFetch} from '@/src/platform/http/runtime';
import {requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {TRANSLATION_COMPACT_BATCH, type TranslationProviderRequest} from '@/src/services/translation/types';
import {resolveHttpProxyUrl, signZhipuJwt} from './auth';
import {attachSseErrorUsage, buildAiTemplateInput, createCompactBatchTruncatedError, executeAiJsonRequest, parseOpenAiChatSse, resolveTranslationStreamObserver} from './aiHttp';
import {normalizeOpenAICompatibleUsage} from './usage';

// 文档参考：https://open.bigmodel.cn/dev/api#nosdk
async function zhipu(message: TranslationProviderRequest<string>) {
    const current = requireTranslationProviderConfig(message);
    const service = message.serviceOverride || services.zhipu;
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    const configuredModel = resolveConfiguredModel(
        message.modelOverride || current.model[service],
        current.customModel[service],
    );
    const token = current.token[service];
    const secret = !token?.trim() && !isApiKeyRequired(service, current)
        ? undefined
        : signZhipuJwt(token, service);

    // 构建请求头
    const headers = new Headers();
    headers.append('Content-Type', 'application/json');
    if (secret) headers.append('Authorization', `Bearer ${secret}`);

    const url = resolveHttpProxyUrl(current.proxy?.[service], urls[services.zhipu], '智谱代理地址');
    const compactBatch = current[TRANSLATION_COMPACT_BATCH] === true;
    const stream = Boolean(resolveTranslationStreamObserver(message, current));
    const body = commonMsgTemplate({
        ...buildAiTemplateInput(message, message.origin, service, current),
        stream,
    });

    return executeAiJsonRequest({
        message,
        current,
        configuredModel,
        httpErrorLabel: '翻译失败',
        invalidJsonMessage: '智谱返回的不是有效 JSON',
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
                throw createCompactBatchTruncatedError(status, 'length');
            }
            const rawText = choice?.message?.content;
            const translatedText = typeof rawText === 'string'
                ? (!compactBatch && /<think>/i.test(rawText) ? contentPostHandler(rawText) : rawText)
                : '';
            if (!translatedText.trim()) {
                throw new Error('智谱返回数据格式异常：缺少文本内容');
            }
            return translatedText;
        },
        parseSse: async (resp, signal, onTextDelta) => {
            const parsed = await parseOpenAiChatSse(
                resp, signal, onTextDelta, configuredModel, normalizeOpenAICompatibleUsage, '智谱返回数据格式异常：缺少文本内容', compactBatch,
            );
            if (compactBatch) return parsed;
            const text = /<think>/i.test(parsed.text) ? contentPostHandler(parsed.text) : parsed.text;
            if (!text.trim()) {
                throw attachSseErrorUsage(new Error('智谱返回数据格式异常：缺少文本内容'), parsed.usage);
            }
            return {text, usage: parsed.usage};
        },
    });
}

export default zhipu;
