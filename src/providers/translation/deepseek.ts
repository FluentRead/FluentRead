/**
 * @file src/providers/translation/deepseek.ts
 * 字幕参考：将后台规范化的相邻 cue 标记交给共用提示模板，供应商协议与返回结构保持原契约。
 *
 * 文件职责：适配 DeepSeek 官方或代理端点，并根据配置选择 Chat Completions 或 Responses 协议进行翻译。
 * 主要内容：从快照解析 thinking/API 模式和 endpoint，将受信选区图片传给 Chat/Responses 多模态模板，执行 Bearer 请求、HTTP/JSON 校验、上报协议对应的 token 用量并清理模型推理标记；路由改写与 Responses 输出读取复用 responses-api 共享模块。 可核对的公开符号包括 buildDeepSeekEndpoint、default:deepseek。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import { method, urls } from "@/src/core/config/constants";
import {
    deepseekMsgTemplate,
    deepseekResponsesMsgTemplate,
    getCurrentModel,
} from '@/src/services/translation/templates';
import {stripTranslationReasoning as contentPostHandler} from '@/src/core/translation/prompts';
import { appendOptionalBearer } from './auth';
import {abortErrorFromSignal, runtimeFetch} from '@/src/platform/http/runtime';
import {requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {TRANSLATION_COMPACT_BATCH, type TranslationProviderRequest, type TranslationProviderConfigSnapshot} from '@/src/services/translation/types';
import {attachSseErrorUsage, buildAiTemplateInput, createCompactBatchTruncatedError, executeAiJsonRequest, isSseErrorEvent, parseOpenAiChatSse, readSseEvents, resolveTranslationStreamObserver} from './aiHttp';
import {normalizeDeepSeekResponsesUsage, normalizeOpenAICompatibleUsage} from './usage';
import {buildOpenAIApiEndpoint, isIncompleteResponsesApiPayload, readResponsesApiText} from './responses-api';

// 官方已支持 Chat Completion 和 Responses；保留用户所选协议，auto 继续使用 Chat。
function useResponsesApi(current: TranslationProviderConfigSnapshot) {
    const apiType = current.deepseekApiType;
    if (apiType === 'responses') return true;
    return false;
}

async function parseDeepSeekResponsesSse(
    response: Response,
    signal: AbortSignal,
    onTextDelta: (delta: string) => void,
    configuredModel: string,
    compactBatch: boolean,
) {
    const textParts: string[] = [];
    let actualModel = configuredModel;
    let finalResponse: any;
    try {
        await readSseEvents(response, signal, (payload, eventName) => {
            let parsed: any;
            try { parsed = JSON.parse(payload); } catch {
                if (eventName.toLowerCase() === 'error') {
                    throw Object.assign(new Error('DeepSeek 流式翻译响应返回错误'), {
                        kind: 'response', retryable: false, statusCode: response.status,
                    });
                }
                return;
            }
            const kind = parsed?.type || eventName;
            if (isSseErrorEvent(parsed, eventName)) {
                throw Object.assign(new Error('DeepSeek 流式翻译响应返回错误'), {
                    kind: 'response', retryable: false, statusCode: response.status,
                });
            }
            if (kind === 'response.output_text.delta' && typeof parsed.delta === 'string' && parsed.delta) {
                textParts.push(parsed.delta);
                onTextDelta(parsed.delta);
                return;
            }
            if (kind === 'response.failed' && !parsed.response) {
                throw Object.assign(new Error('DeepSeek Responses 未完整完成，已拒绝部分输出'), {
                    kind: 'response', retryable: false, statusCode: response.status,
                });
            }
            if ((kind === 'response.completed' || kind === 'response.incomplete' || kind === 'response.failed') && parsed.response) {
                finalResponse = parsed.response;
                if (typeof finalResponse.model === 'string' && finalResponse.model.trim()) actualModel = finalResponse.model;
            }
        });
        if (finalResponse && isIncompleteResponsesApiPayload(finalResponse)) {
            const maxOutputTokens = finalResponse.incomplete_details?.reason === 'max_output_tokens';
            if (compactBatch && maxOutputTokens) {
                throw createCompactBatchTruncatedError(response.status, 'max_output_tokens');
            }
            throw Object.assign(new Error('DeepSeek Responses 未完整完成，已拒绝部分输出'), {
                kind: 'response', retryable: false, statusCode: response.status,
                ...(maxOutputTokens ? {outputLengthExceeded: true, finishReason: 'max_output_tokens'} : {}),
            });
        }
        const rawText = textParts.length > 0 ? textParts.join('') : readResponsesApiText(finalResponse);
        const text = compactBatch ? rawText : contentPostHandler(rawText);
        if (!text.trim()) throw new Error('DeepSeek 返回数据格式异常：缺少 Responses API 输出文本');
        return {text, usage: normalizeDeepSeekResponsesUsage(finalResponse?.usage, actualModel)};
    } catch (error) {
        if (error instanceof Error && (finalResponse?.usage != null || actualModel !== configuredModel)) {
            attachSseErrorUsage(error, normalizeDeepSeekResponsesUsage(finalResponse?.usage, actualModel));
        }
        throw error;
    }
}

async function deepseek(message: TranslationProviderRequest<string>) {
    const current = requireTranslationProviderConfig(message);
    const service = message.serviceOverride || current.service;
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    const headers = new Headers({'Content-Type': 'application/json'});
    appendOptionalBearer(headers, current.token[service]);

    const endpoint = current.proxy[service]?.trim() || urls[service];
    const isResponses = useResponsesApi(current);
    const url = buildDeepSeekEndpoint(endpoint, isResponses);
    const configuredModel = getCurrentModel({serviceOverride: service, modelOverride: message.modelOverride, current});
    const compactBatch = current[TRANSLATION_COMPACT_BATCH] === true;
    const stream = Boolean(resolveTranslationStreamObserver(message, current));
    const templateParams = {...buildAiTemplateInput(message, message.origin, service, current), stream};
    const body = isResponses
        ? deepseekResponsesMsgTemplate(templateParams)
        : deepseekMsgTemplate(templateParams);

    return executeAiJsonRequest({
        message,
        current,
        configuredModel,
        httpErrorLabel: '翻译失败',
        invalidJsonMessage: 'DeepSeek 返回的不是有效 JSON',
        fetch: (abortSignal) => runtimeFetch(url, {
            method: method.POST,
            headers,
            body,
            signal: abortSignal,
        }),
        resolveUsage: (result, actualModel) => (
            isResponses
                ? normalizeDeepSeekResponsesUsage(result?.usage, actualModel)
                : normalizeOpenAICompatibleUsage(result?.usage, actualModel)
        ),
        parseResult: (result, status) => {
            // 兼容省略 status 的旧代理；显式非完成状态或错误不能作为部分译文成功返回。
            if (isResponses && isIncompleteResponsesApiPayload(result)) {
                const maxOutputTokens = result?.incomplete_details?.reason === 'max_output_tokens';
                if (compactBatch && maxOutputTokens) {
                    throw createCompactBatchTruncatedError(status, 'max_output_tokens');
                }
                throw Object.assign(new Error('DeepSeek Responses 未完整完成，已拒绝部分输出'), {
                    kind: 'response', retryable: false, statusCode: status,
                    ...(maxOutputTokens ? {outputLengthExceeded: true, finishReason: 'max_output_tokens'} : {}),
                });
            }

            if (!isResponses && compactBatch && result?.choices?.[0]?.finish_reason === 'length') {
                throw createCompactBatchTruncatedError(status, 'length');
            }
            return isResponses
                ? extractResponsesContent(result, compactBatch)
                : extractChatContent(result, compactBatch);
        },
        parseSse: async (resp, signal, onTextDelta) => {
            if (isResponses) {
                return parseDeepSeekResponsesSse(resp, signal, onTextDelta, configuredModel, compactBatch);
            }
            const parsed = await parseOpenAiChatSse(
                resp,
                signal,
                onTextDelta,
                configuredModel,
                normalizeOpenAICompatibleUsage,
                'DeepSeek 返回数据格式异常：缺少 choices[0].message.content',
                compactBatch,
            );
            if (compactBatch) return parsed;
            const text = contentPostHandler(parsed.text);
            if (!text) {
                throw attachSseErrorUsage(new Error('DeepSeek 返回数据格式异常：缺少有效文本内容'), parsed.usage);
            }
            return {text, usage: parsed.usage};
        },
    });
}

function extractChatContent(result: any, compactBatch = false): string {
    const content = result?.choices?.[0]?.message?.content;

    if (typeof content !== 'string') {
        throw new Error('DeepSeek 返回数据格式异常：缺少 choices[0].message.content');
    }

    if (compactBatch) return content;
    // 页面只渲染最终的 message.content；reasoning_content 等 DeepSeek 思考字段会被
    // 主动忽略，绝不能进入页面。
    const text = contentPostHandler(content);
    if (!text) throw new Error('DeepSeek 返回数据格式异常：缺少有效文本内容');
    return text;
}

function extractResponsesContent(result: any, compactBatch = false): string {
    const text = readResponsesApiText(result);
    if (compactBatch) return text;

    const translated = contentPostHandler(text);
    if (!translated) {
        throw new Error('DeepSeek 返回数据格式异常：缺少 Responses API 输出文本');
    }

    return translated;
}

export function buildDeepSeekEndpoint(endpoint: string, isResponses: boolean): string {
    return buildOpenAIApiEndpoint(endpoint, isResponses ? 'responses' : 'chat');
}

export default deepseek;
