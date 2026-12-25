/**
 * @file src/services/llm/chatCompletionRequest.ts
 * 文件职责：在最终 Chat Completions 请求边界统一输出 token 上限的协议兼容，供翻译 provider 与 Harness 共享。
 * 主要内容：官方 OpenAI 端点与已知 Azure 推理部署采用 max_completion_tokens 字段，其他兼容请求保留 max_tokens；显式新字段优先并清理冲突与空上限。
 * 模块边界：位于 src/services/llm 共享协议层，零 config/store 依赖；只转换请求字段，不选择模型、消息或流式模式。
 */

import {services} from '@/src/core/config/catalog';

export function normalizeChatCompletionRequest(
    endpoint: string,
    body: Record<string, unknown>,
    service?: string,
): Record<string, unknown> {
    const url = new URL(endpoint);
    const officialChat = url.origin === 'https://api.openai.com'
        && url.pathname.replace(/\/$/u, '') === '/v1/chat/completions';
    const result = {...body};
    const completionLimit = body.max_completion_tokens;
    const legacyLimit = body.max_tokens;
    // Azure 旧版路由由 URL 选择部署，v1 接口则使用请求体中的部署名称。
    const azureDeployment = service === services.azureOpenai
        ? url.pathname.match(/^\/openai\/deployments\/([^/]+)\/chat\/completions\/?$/u)?.[1] ?? body.model
        : undefined;
    const azureReasoning = typeof azureDeployment === 'string'
        && /^(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))/iu.test(azureDeployment);
    const modern = officialChat || azureReasoning || completionLimit != null;
    const limit = completionLimit ?? legacyLimit;
    delete result.max_tokens;
    delete result.max_completion_tokens;
    if (limit != null) result[modern ? 'max_completion_tokens' : 'max_tokens'] = limit;
    return result;
}
