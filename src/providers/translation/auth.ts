/**
 * @file src/providers/translation/auth.ts
 * 文件职责：为翻译 provider 保留共享鉴权头、代理 URL 校验、Gemini 端点策略及智谱 JWT 签名的兼容重导出入口。
 * 主要内容：直接重导出 src/services/llm/auth.ts 中的全部鉴权与签名函数及类型定义，消除 services 对 providers 的反向依赖。
 * 模块边界：本文件仅为 provider 适配层重导出门面，不访问网络、DOM 或配置 store。
 */
export {
    appendOptionalBearer,
    appendOptionalHeader,
    appendVendorSessionHeaders,
    clearZhipuJwtCache,
    resolveGeminiEndpoint,
    resolveHttpProxyUrl,
    signZhipuJwt,
    type GeminiEndpointOptions,
    type ResolvedGeminiEndpoint,
} from '@/src/services/llm/auth';
