/**
 * @file src/providers/translation/claude.ts
 * 字幕参考：将后台规范化的相邻 cue 标记交给共用提示模板，供应商协议与返回结构保持原契约。
 *
 * 文件职责：适配 Anthropic Claude Messages API，将 FluentRead 翻译消息转换为 Claude 请求并解析文本响应。
 * 主要内容：从配置快照选择模型、代理和 x-api-key，使用 claudeMsgTemplate 构建 body，把调用方取消与显式剩余预算或 AI 配置默认截止合并后通过 runtimeFetch 发起请求，统一处理 HTTP/JSON 数据并旁路上报 Claude token 用量。 可核对的公开符号包括 default:claude。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {resolveConfiguredModel, services} from "@/src/core/config/catalog";
import {method, urls} from "@/src/core/config/constants";
import {claudeMsgTemplate} from '@/src/services/translation/templates';
import {isOfficialAnthropicEndpoint} from '@/src/services/translation/promptBlocks';
import {appendOptionalHeader, resolveHttpProxyUrl} from './auth';
import {abortErrorFromSignal, runtimeFetch} from '@/src/platform/http/runtime';
import {requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {TRANSLATION_COMPACT_BATCH, type TranslationProviderRequest} from '@/src/services/translation/types';
import {buildAiTemplateInput, createCompactBatchTruncatedError, executeAiJsonRequest} from './aiHttp';
import {normalizeClaudeUsage} from './usage';

async function claude(message: TranslationProviderRequest<string>) {
    const current = requireTranslationProviderConfig(message);
    const service = message.serviceOverride || services.claude;
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    const configuredModel = resolveConfiguredModel(
        message.modelOverride || current.model[service],
        current.customModel[service],
    );
    // 构建请求头
    const headers = new Headers();
    headers.append('Content-Type', 'application/json');
    appendOptionalHeader(headers, 'x-api-key', current.token[service]);
    headers.append('anthropic-version', '2023-06-01');
    headers.append('anthropic-dangerous-direct-browser-access', 'true');

    const url = resolveHttpProxyUrl(current.proxy[service], urls[services.claude], 'Claude 代理地址');
    const body = claudeMsgTemplate({
        ...buildAiTemplateInput(message, message.origin, service, current),
        enablePromptCache: isOfficialAnthropicEndpoint(url),
    });

    return executeAiJsonRequest({
        message,
        current,
        configuredModel,
        httpErrorLabel: '请求失败',
        invalidJsonMessage: 'Claude 返回的不是有效 JSON',
        fetch: (abortSignal) => runtimeFetch(url, {
            method: method.POST,
            headers,
            body,
            signal: abortSignal,
        }),
        resolveUsage: (result, actualModel) => normalizeClaudeUsage(result?.usage, actualModel),
        parseResult: (result, status) => {
            // 旧兼容端点可省略 stop_reason；显式截断、工具交接、拒绝或错误不得作为完整译文。
            const incompleteMessage = result?.type === 'error'
                || result?.error != null
                || (result?.stop_reason !== undefined
                    && result.stop_reason !== 'end_turn' && result.stop_reason !== 'stop_sequence')
                || (Array.isArray(result?.content) && result.content.some((item: any) =>
                    item?.type === 'refusal' || item?.type === 'error' || item?.type === 'tool_use'));
            if (incompleteMessage) {
                if (current[TRANSLATION_COMPACT_BATCH] === true && result?.stop_reason === 'max_tokens') {
                    throw createCompactBatchTruncatedError(status, 'max_tokens');
                }
                throw Object.assign(new Error('Claude 响应未完整完成，已拒绝部分输出'), {
                    kind: 'response', retryable: false, statusCode: status,
                    ...(result?.stop_reason === 'max_tokens'
                        ? {outputLengthExceeded: true, finishReason: 'max_tokens'}
                        : {}),
                });
            }

            const translatedText = Array.isArray(result?.content)
                ? result.content
                    .filter((item: unknown): item is {type?: string; text: string} => Boolean(
                        item && typeof item === 'object' && typeof (item as {text?: unknown}).text === 'string'
                            && (!(item as {type?: unknown}).type || (item as {type?: unknown}).type === 'text'),
                    ))
                    .map((item: {text: string}) => item.text)
                    .join('')
                : '';
            if (!translatedText.trim()) throw new Error('Claude 返回数据格式异常：缺少文本内容');
            return translatedText;
        },
    });
}

export default claude;
