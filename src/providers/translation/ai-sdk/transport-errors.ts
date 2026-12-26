/**
 * @file src/providers/translation/ai-sdk/transport-errors.ts
 * 文件职责：为翻译 provider 保留共享 LLM transport 错误类与归一化函数的兼容重导出入口。
 * 主要内容：直接重导出 src/services/llm/transportErrors.ts 中的 LlmTransportError、normalizeLlmTransportError 及相关类型，确保跨层 instanceof 一致。
 * 模块边界：本文件仅为 provider 适配层重导出门面，不包含独立实现或配置 store 依赖。
 */
export {
    LlmTransportError,
    normalizeLlmTransportError,
    type LlmHttpFailure,
    type LlmTransportErrorOptions,
} from '@/src/services/llm/transportErrors';
