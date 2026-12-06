/**
 * @file src/core/personal-corrections/public.ts
 * 文件职责：公开个人校订的纯类型、校验、跨载体材料摘要与精确匹配合同。
 * 主要内容：导出网页/文档/视频材料摘要生成、规范视频身份提取、单条与有界批量严格精确查询、可审阅近似候选及容量边界。
 * 模块边界：不加载持久化、消息运行时或用户界面；调用方通过独立服务保存经读者确认的记录，不得把近似候选当作已确认译法。
 */
export * from './model';
export * from './store';
export {
    PERSONAL_CORRECTION_LOOKUP_BATCH_LIMIT,
    canonicalVideoIdentityFromUrl,
    createDocumentMaterialId,
    createMaterialId,
    createVideoMaterialId,
    lookupPersonalCorrection,
    lookupPersonalCorrectionBatch,
} from './matching';
