/**
 * @file src/services/reading-memory/public.ts
 * 文件职责：公开跨界面阅读记忆服务的稳定类型与编排入口，供网页全文、文档阅读器与视频字幕共同复用。
 * 主要内容：重导出单条/批量阅读记忆查询、术语库提升纯规划与执行函数、篇章确认注入及无痕/开关判定。
 * 模块边界：只做公共契约导出，不加载 Vue 组件、DOM 扫描器或底层加密存储实现。
 */
export {
    canPromoteToGlossary,
    isPrivateReadingContext,
    isReadingMemoryEnabled,
    planGlossaryPromotion,
    promoteTermToGlossary,
    resolvePersonalCorrection,
    resolvePersonalCorrectionBatch,
    seedConfirmedCorrectionsIntoDiscourse,
    type ConfirmedDiscourseSeed,
    type GlossaryPromotionConfigSnapshot,
    type GlossaryPromotionInput,
    type GlossaryPromotionPatch,
    type GlossaryPromotionPlan,
    type PromoteGlossaryOptions,
    type ReadingMemorySurface,
    type ResolveReadingMemoryOptions,
} from './readingMemory';
