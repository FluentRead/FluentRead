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
import {buildAiTemplateInput, createCompactBatchTruncatedError, executeAiJsonRequest, readSseEvents, resolveTranslationStreamObserver} from './aiHttp';
import {normalizeClaudeUsage} from './usage';

function parseClaudeMessagesResult(result: any, status: number, compactBatch: boolean): string {
    // 旧兼容端点可省略 stop_reason；显式截断、工具交接、拒绝或错误不得作为完整译文。
    const incompleteMessage = result?.type === 'error'
        || result?.error != null
        || (result?.stop_reason !== undefined
            && result.stop_reason !== 'end_turn' && result.stop_reason !== 'stop_sequence')
        || (Array.isArray(result?.content) && result.content.some((item: any) =>
            item?.type === 'refusal' || item?.type === 'error' || item?.type === 'tool_use'));
    if (incompleteMessage) {
        if (compactBatch && result?.stop_reason === 'max_tokens') {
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
}

async function parseClaudeSse(
    response: Response,
    signal: AbortSignal,
    onTextDelta: (delta: string) => void,
    configuredModel: string,
    compactBatch: boolean,
) {
    const textParts: string[] = [];
    let actualModel = configuredModel;
    let stopReason: unknown;
    let usage: Record<string, unknown> = {};
    let sawError = false;
    let sawInvalidBlock = false;
    await readSseEvents(response, signal, (payload, eventName) => {
        let parsed: any;
        try { parsed = JSON.parse(payload); } catch { return; }
        const kind = parsed?.type || eventName;
        if (kind === 'error' || parsed?.error != null) {
            sawError = true;
            return;
        }
        if (kind === 'message_start') {
            if (typeof parsed.message?.model === 'string' && parsed.message.model.trim()) actualModel = parsed.message.model;
            if (parsed.message?.usage && typeof parsed.message.usage === 'object') {
                usage = {...usage, ...parsed.message.usage};
            }
            return;
        }
        if (kind === 'content_block_start') {
            const blockType = parsed.content_block?.type;
            if (blockType === 'refusal' || blockType === 'error' || blockType === 'tool_use') sawInvalidBlock = true;
            return;
        }
        if (kind === 'content_block_delta' && parsed.delta?.type === 'text_delta' && typeof parsed.delta.text === 'string' && parsed.delta.text) {
            textParts.push(parsed.delta.text);
            onTextDelta(parsed.delta.text);
            return;
        }
        if (kind === 'message_delta') {
            if (parsed.delta?.stop_reason !== undefined) stopReason = parsed.delta.stop_reason;
            if (parsed.usage && typeof parsed.usage === 'object') {
                for (const [key, value] of Object.entries(parsed.usage)) {
                    if (value != null) usage[key] = value;
                }
            }
        }
    });
    const assembled = {
        type: sawError ? 'error' : 'message',
        stop_reason: stopReason,
        content: [
            ...(sawInvalidBlock ? [{type: 'tool_use'}] : []),
            {type: 'text', text: textParts.join('')},
        ],
    };
    const text = parseClaudeMessagesResult(assembled, response.status, compactBatch);
    return {text, usage: normalizeClaudeUsage(usage, actualModel)};
}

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
    const compactBatch = current[TRANSLATION_COMPACT_BATCH] === true;
    const stream = Boolean(resolveTranslationStreamObserver(message, current));
    const body = claudeMsgTemplate({
        ...buildAiTemplateInput(message, message.origin, service, current),
        enablePromptCache: isOfficialAnthropicEndpoint(url),
        stream,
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
        parseResult: (result, status) => parseClaudeMessagesResult(result, status, compactBatch),
        parseSse: (resp, signal, onTextDelta) => parseClaudeSse(resp, signal, onTextDelta, configuredModel, compactBatch),
    });
}

export default claude;
