/**
 * @file src/providers/translation/gemini.ts
 * 字幕参考：将后台规范化的相邻 cue 标记交给共用提示模板，供应商协议与返回结构保持原契约。
 *
 * 文件职责：适配 Google Gemini generateContent 协议，支持官方 endpoint、代理、自定义模型与 API Key 头部差异。
 * 主要内容：从配置快照选取模型和 URL，使用 geminiMsgTemplate 构造 systemInstruction 与 contents，把调用方取消与显式剩余预算或 AI 配置默认截止合并后通过 runtimeFetch 请求，校验并拼接 candidates 的最终文本、忽略思考块，再旁路归一 usageMetadata。 可核对的公开符号包括 default:gemini。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {method} from "@/src/core/config/constants";
import {geminiMsgTemplate} from '@/src/services/translation/templates';
import {resolveConfiguredModel} from "@/src/core/config/catalog";
import {appendOptionalHeader, resolveGeminiEndpoint} from './auth';
import {abortErrorFromSignal, runtimeFetch} from '@/src/platform/http/runtime';
import {requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {TRANSLATION_COMPACT_BATCH, type TranslationProviderRequest} from '@/src/services/translation/types';
import {buildAiTemplateInput, createCompactBatchTruncatedError, executeAiJsonRequest, readSseEvents, resolveTranslationStreamObserver} from './aiHttp';
import {normalizeGeminiUsage} from './usage';

function extractGeminiCandidateText(candidate: any): string {
    const parts = candidate?.content?.parts;
    return Array.isArray(parts)
        ? parts.filter((part: unknown): part is {text: string} => Boolean(
            part && typeof part === 'object' && typeof (part as {text?: unknown}).text === 'string'
                && (part as {thought?: unknown}).thought !== true,
        )).map((part: {text: string}) => part.text).join('')
        : '';
}

async function parseGeminiSse(
    response: Response,
    signal: AbortSignal,
    onTextDelta: (delta: string) => void,
    configuredModel: string,
    compactBatch: boolean,
) {
    const textParts: string[] = [];
    let actualModel = configuredModel;
    let usageMetadata: unknown;
    let finishReason: unknown;
    await readSseEvents(response, signal, (payload) => {
        let parsed: any;
        try { parsed = JSON.parse(payload); } catch { return; }
        if (typeof parsed?.modelVersion === 'string' && parsed.modelVersion.trim()) actualModel = parsed.modelVersion;
        if (parsed?.usageMetadata != null) usageMetadata = parsed.usageMetadata;
        const candidate = parsed?.candidates?.[0];
        if (!candidate) return;
        if (candidate.finishReason !== undefined) finishReason = candidate.finishReason;
        const delta = extractGeminiCandidateText(candidate);
        if (delta) {
            textParts.push(delta);
            onTextDelta(delta);
        }
    });
    if (compactBatch && finishReason === 'MAX_TOKENS') {
        throw createCompactBatchTruncatedError(response.status, 'MAX_TOKENS');
    }
    const text = textParts.join('');
    if (!text.trim()) throw new Error('Gemini 返回数据格式异常：缺少文本内容');
    return {text, usage: normalizeGeminiUsage(usageMetadata, actualModel)};
}

async function gemini(message: TranslationProviderRequest<string>) {
    const current = requireTranslationProviderConfig(message);
    const service = message.serviceOverride || current.service;
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);

    const model = resolveConfiguredModel(
        message.modelOverride || current.model[service],
        current.customModel[service],
    );
    const compactBatch = current[TRANSLATION_COMPACT_BATCH] === true;
    const stream = Boolean(resolveTranslationStreamObserver(message, current));
    const {url, usesOfficialEndpoint} = resolveGeminiEndpoint({
        rawProxy: current.proxy[service],
        officialUrl: stream
            ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
            : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        model,
        apiKey: current.token[service] || '',
    });

    const headers = new Headers({'Content-Type': 'application/json'});
    // 官方 Gemini REST 请求使用 x-goog-api-key；代理不自动追加该头部，
    // 需要 URL 凭据的代理由用户通过 {key} 占位符显式配置。
    if (usesOfficialEndpoint) {
        appendOptionalHeader(headers, 'x-goog-api-key', current.token[service]);
    }

    const body = geminiMsgTemplate(buildAiTemplateInput(message, message.origin, service, current));

    return executeAiJsonRequest({
        message,
        current,
        configuredModel: model,
        httpErrorLabel: '翻译失败',
        invalidJsonMessage: 'Gemini 返回的不是有效 JSON',
        fetch: (abortSignal) => runtimeFetch(url, {
            method: method.POST,
            headers,
            body,
            signal: abortSignal,
        }),
        resolveActualModel: (result, fallback) => (
            typeof result?.modelVersion === 'string' && result.modelVersion.trim()
                ? result.modelVersion
                : fallback
        ),
        resolveUsage: (result, actualModel) => normalizeGeminiUsage(result?.usageMetadata, actualModel),
        parseResult: (result, status) => {
            const candidate = result?.candidates?.[0];
            if (compactBatch && candidate?.finishReason === 'MAX_TOKENS') {
                throw createCompactBatchTruncatedError(status, 'MAX_TOKENS');
            }
            const translatedText = extractGeminiCandidateText(candidate);
            if (!translatedText.trim()) throw new Error('Gemini 返回数据格式异常：缺少文本内容');
            return translatedText;
        },
        parseSse: (resp, signal, onTextDelta) => parseGeminiSse(resp, signal, onTextDelta, model, compactBatch),
    });
}

export default gemini;
