/**
 * @file src/app/document-translation/importRuntime.ts
 * 文件职责：为文档首页外壳 DocumentApp 的懒加载导入流程提供最小具名导出入口，避免 `import('./workspaceApi')` 强制保留完整 `export *` 命名空间并关闭 tree-shaking。
 * 主要内容：仅具名转发文档解析、在线 PDF 抓取、URL 片段读取、阅读器文章构造与学习材料读取 6 个函数。
 * 模块边界：严格通过 feature `public.ts` 边界导出；不得使用 `export *`，确保跨浏览器包体（含 Firefox MV2）可充分裁剪未引用代码。
 */
export {
    createReaderArticleFile,
    fetchOnlinePdf,
    normalizeReaderArticlePayload,
    parseDocumentFile,
    readPdfSourceFragment,
    releasePdfDocument,
} from '@/src/features/document-translation/public';
export {classifyPdfImportError} from '@/src/features/document-translation/ui/pdfWorkspaceModel';
export {materialGet} from '@/src/features/vocabulary/material/public';
