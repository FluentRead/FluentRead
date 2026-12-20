/**
 * @file src/providers/translation/customScript.ts
 *
 * 文件职责：适配用户自建的脚本翻译服务，把统一翻译请求交给 QuickJS 沙箱的请求构造脚本，经受控 fetch 发出，再由响应解析脚本得到译文。
 * 主要内容：从冻结配置快照解析 `custom-script:` profile，复用沙箱桥的公网 HTTPS/SSRF 与受限请求头守卫；真实请求禁用重定向与 Cookie、遵守 caller 取消和 profile 超时预算、限制响应体大小，非 2xx 只暴露状态码，不回显响应正文；传输失败保留原始取消、超时与 HTTP 状态语义。
 * 模块边界：本文件位于 provider 适配层，只负责协议转换；脚本源码与端点由配置层归一化，API Key 来自 Config.token[serviceId] 并只传给用户脚本，缓存、去重、重试与总超时预算由 translation broker 统一协调。
 */

import {getCustomScriptProvider} from '@/src/core/config/customScriptProvider';
import {
    CustomProviderBridgeError,
    executeCustomProviderSingle,
    type CustomProviderHttpRequest,
    type CustomProviderHttpResponse,
    type CustomProviderTransport,
} from '@/src/core/sandbox/customProviderBridge';
import {createHttpStatusError, readBoundedStreamText} from '@/src/platform/http/errors';
import {
    abortErrorFromSignal,
    cancelUnreadResponseBody,
    createRuntimeAbortContext,
    runtimeFetch,
    type RuntimeAbortContext,
} from '@/src/platform/http/runtime';
import {getTranslationProviderLanguages, requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderRequest} from '@/src/services/translation/types';

/** 与沙箱 256 KiB 输入上限配套：解析脚本会同时收到 body 与 json 两份。 */
export const CUSTOM_SCRIPT_MAX_RESPONSE_CHARS = 100_000;
const CUSTOM_SCRIPT_MAX_RESPONSE_BYTES = CUSTOM_SCRIPT_MAX_RESPONSE_CHARS * 4;
const RESPONSE_TOO_LARGE_MESSAGE = '脚本翻译服务响应过大';

interface TransportFailure {
    error?: unknown;
}

function createTransport(signal: AbortSignal, timeoutMs: number, failure: TransportFailure): CustomProviderTransport {
    return async (request: CustomProviderHttpRequest): Promise<CustomProviderHttpResponse> => {
        try {
            const response = await runtimeFetch(request.url, {
                method: request.method,
                headers: request.headers,
                ...(request.body === undefined ? {} : {body: request.body}),
                signal,
                // 阻止公网地址 30x 跳转到内网/回环目标，绕过请求 URL 的 SSRF 校验。
                redirect: 'error',
                credentials: 'omit',
                cache: 'no-store',
                referrerPolicy: 'no-referrer',
            });
            if (!response.ok) {
                cancelUnreadResponseBody(response);
                throw createHttpStatusError(response, '脚本翻译服务请求失败');
            }
            if (Number(response.headers.get('content-length')) > CUSTOM_SCRIPT_MAX_RESPONSE_CHARS) {
                cancelUnreadResponseBody(response);
                throw new Error(RESPONSE_TOO_LARGE_MESSAGE);
            }
            const body = response.body
                ? await readBoundedStreamText(response.body, CUSTOM_SCRIPT_MAX_RESPONSE_BYTES, timeoutMs, signal)
                : await response.text();
            if (signal.aborted) {
                throw abortErrorFromSignal(signal);
            } else if (body === undefined || body.length > CUSTOM_SCRIPT_MAX_RESPONSE_CHARS) {
                throw new Error(RESPONSE_TOO_LARGE_MESSAGE);
            }
            const headers: Record<string, string> = {};
            response.headers.forEach((value, name) => { headers[name] = value; });
            return {status: response.status, headers, body};
        } catch (error) {
            failure.error = error;
            throw error;
        }
    };
}

/** 桥层把传输失败包成 TRANSPORT_ERROR；这里还原取消、超时与 HTTP 状态，以便 broker 正确分类重试。 */
function classifyFailure(
    error: unknown,
    failure: TransportFailure,
    callerSignal: AbortSignal | undefined,
    abortContext: RuntimeAbortContext,
    timeoutMs: number,
): unknown {
    if (callerSignal?.aborted) return abortErrorFromSignal(callerSignal);
    if (abortContext.didTimeout()) return new Error(`请求超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`);
    if (error instanceof CustomProviderBridgeError && error.code === 'TRANSPORT_ERROR') {
        return failure.error instanceof Error ? failure.error : new Error('脚本翻译服务请求失败');
    }
    return error;
}

async function customScript(message: TranslationProviderRequest<string>): Promise<string> {
    if (message.abortSignal?.aborted) throw abortErrorFromSignal(message.abortSignal);
    const current = requireTranslationProviderConfig(message);
    const serviceId = message.serviceOverride || current.service;
    const provider = getCustomScriptProvider(current.customScriptProviders, serviceId);
    if (!provider) throw new Error('脚本翻译服务不存在或已被删除，请重新选择');

    const {sourceLanguage, targetLanguage} = getTranslationProviderLanguages(message);
    const apiKey = current.token[serviceId]?.trim();
    const budget = message.requestTimeoutMs;
    const timeoutMs = typeof budget === 'number' && budget > 0 ? Math.min(provider.timeoutMs, budget) : provider.timeoutMs;
    const abortContext = createRuntimeAbortContext(timeoutMs, message.abortSignal);
    const failure: TransportFailure = {};
    try {
        return await executeCustomProviderSingle(
            {buildRequestScript: provider.buildRequestScript, parseResponseScript: provider.parseResponseScript},
            {
                text: message.origin,
                from: sourceLanguage,
                to: targetLanguage,
                endpoint: provider.endpoint,
                ...(apiKey ? {apiKey} : {}),
            },
            createTransport(abortContext.signal, timeoutMs, failure),
        );
    } catch (error) {
        throw classifyFailure(error, failure, message.abortSignal, abortContext, timeoutMs);
    } finally {
        abortContext.cleanup();
    }
}

export default customScript;
