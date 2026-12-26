/**
 * @file src/providers/translation/usage.ts
 * 文件职责：为翻译 provider 保留大模型 token 用量归一化函数的兼容重导出入口。
 * 主要内容：直接重导出 src/services/llm/usage.ts 中的 OpenAI、Claude、Gemini、DeepSeek Responses 与混元用量解析函数。
 * 模块边界：本文件仅为 provider 适配层重导出门面，不读取配置、不发送网络请求、不接触统计仓库。
 */
export {
    normalizeClaudeUsage,
    normalizeDeepSeekResponsesUsage,
    normalizeGeminiUsage,
    normalizeHunyuanUsage,
    normalizeOpenAICompatibleUsage,
} from '@/src/services/llm/usage';
