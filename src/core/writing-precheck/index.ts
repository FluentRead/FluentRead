/**
 * @file src/core/writing-precheck/index.ts
 * 文件职责：作为本地写作预检核心领域层的纯重导出门面，对外提供统一的类型、规则引擎与修复辅助函数。
 * 主要内容：转发 engine.ts 中的 WritingPrecheckIssue、WritingPrecheckBackend、createWritingPrecheckEngine、createBuiltinWritingPrecheckBackend、applyPrecheckFix、extractSentenceContext 与 formatPrecheckHints 等全部公开符号。
 * 模块边界：仅包含纯 re-export 语句，无任何运行时副作用或浏览器依赖。
 */

export {
    WRITING_PRECHECK_MAX_LENGTH,
    WRITING_PRECHECK_MAX_HINTS,
    WRITING_PRECHECK_HINT_MAX_LENGTH,
    createBuiltinWritingPrecheckBackend,
    createWritingPrecheckEngine,
    applyPrecheckFix,
    extractSentenceContext,
    formatPrecheckHints,
    type WritingPrecheckCategory,
    type WritingPrecheckSeverity,
    type WritingPrecheckSuggestion,
    type WritingPrecheckIssue,
    type WritingPrecheckOptions,
    type WritingPrecheckResult,
    type WritingPrecheckBackend,
    type WritingPrecheckEngineOptions,
    type WritingPrecheckEngine,
} from './engine';
