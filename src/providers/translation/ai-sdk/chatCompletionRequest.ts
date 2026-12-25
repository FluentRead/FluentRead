/**
 * @file src/providers/translation/ai-sdk/chatCompletionRequest.ts
 * 文件职责：为翻译 provider 保留 Chat Completions 请求规范化函数的兼容重导出入口。
 * 主要内容：直接重导出 src/services/llm/chatCompletionRequest.ts 中的 normalizeChatCompletionRequest，确保翻译与 Harness 共享同一实现。
 * 模块边界：本文件仅为 provider 适配层重导出门面，不包含独立实现或配置 store 依赖。
 */
export {normalizeChatCompletionRequest} from '@/src/services/llm/chatCompletionRequest';
