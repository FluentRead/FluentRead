/**
 * @file src/core/sandbox/index.ts
 * 文件职责：统一重导出 QuickJS 安全沙箱执行器、高层转换脚本入口与自定义翻译 Provider 桥接适配器。
 * 主要内容：暴露 `runQuickJsSandbox`、`SandboxError`、`runProviderTransformScript`、`runExportTemplateScript` 及自定义 Provider 管线全部类型与函数。
 * 模块边界：纯重导出门面文件，不包含运行时逻辑，方便各业务模块按单一公共契约依赖沙箱能力。
 */

export {
    DEFAULT_SANDBOX_LIMITS,
    runQuickJsSandbox,
    SandboxError,
    type QuickJsExecutionRequest,
    type QuickJsSandboxLimits,
    type SandboxErrorCode,
} from './quickjs';

export {
    runExportTemplateScript,
    runProviderTransformScript,
} from './transforms';

export {
    buildCustomProviderRequest,
    CustomProviderBridgeError,
    executeCustomProviderSingle,
    executeCustomProviderTranslation,
    parseCustomProviderResponse,
    sanitizeCustomProviderHeaders,
    validateCustomProviderUrl,
    type CustomProviderBridgeErrorCode,
    type CustomProviderHttpMethod,
    type CustomProviderHttpRequest,
    type CustomProviderHttpResponse,
    type CustomProviderScriptConfig,
    type CustomProviderTranslationInput,
    type CustomProviderTransport,
} from './customProviderBridge';
