/**
 * @file src/providers/translation/ai-sdk/errors.ts
 * 文件职责：为翻译 provider 保留 AI SDK 风格 HTTP/重试错误归一化函数的兼容重导出入口。
 * 主要内容：直接重导出 src/services/llm/errors.ts 中的 LlmTransportError 与 normalizeAiSdkError，保持翻译与 Harness 共享同一错误类身份。
 * 模块边界：本文件仅为 provider 适配层重导出门面，不包含独立实现或第三方 SDK 运行时依赖。
 */
export {LlmTransportError, normalizeAiSdkError} from '@/src/services/llm/errors';
