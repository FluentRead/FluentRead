/**
 * @file src/providers/translation/ai-sdk/endpoints.ts
 * 文件职责：为翻译 provider 保留 OpenAI 兼容端点解析与官方 MiMo 模型迁移的兼容重导出入口。
 * 主要内容：直接重导出 src/services/llm/endpoints.ts 中的端点解析函数、常量与类型定义，保持 provider 既有导入路径不变。
 * 模块边界：本文件仅为 provider 适配层重导出门面，不包含独立实现、网络请求或配置 store 依赖。
 */
export {
    AI_SDK_COMMON_SERVICE_IDS,
    AI_SDK_SERVICE_IDS,
    AI_SDK_TRANSPORT_PROFILE,
    getAiSdkEndpointRoute,
    normalizeNewApiEndpoint,
    parseChatCompletionsEndpoint,
    resolveOfficialMimoModel,
    resolveOpenAICompatibleEndpoint,
    type AiSdkEndpointConfig,
    type AiSdkEndpointRoute,
    type OpenAICompatibleEndpointResolution,
    type ResolvedOpenAICompatibleEndpoint,
} from '@/src/services/llm/endpoints';
