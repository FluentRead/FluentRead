/**
 * @file src/features/bilingual-archive/public.ts
 * 文件职责：暴露双语离线归档 feature 的唯一稳定公共入口，供文档工作台与后台安全代理按单向架构边界消费。
 * 主要内容：聚合导出核心归档清单与 HTML 编解码纯函数、文档工作台无损导出/回导适配器，以及后台 SSRF 安全的公网资源抓取器。
 * 模块边界：纯出口聚合模块，不持有运行态状态，不直接操作浏览器 UI、存储或 DOM。
 */

export {
    BILINGUAL_ARCHIVE_MANIFEST_ID,
    BILINGUAL_ARCHIVE_MANIFEST_MIME,
    BILINGUAL_ARCHIVE_MANIFEST_VERSION,
    DEFAULT_BILINGUAL_ARCHIVE_BUDGET,
    parseArchiveManifestJson,
    sanitizeArchiveSourceUrl,
    serializeArchiveManifestJson,
    type ArchiveHighlightItem,
    type ArchiveSegmentRecord,
    type ArchiveSkipReason,
    type ArchiveSkippedAssetRecord,
    type ArchiveSourceKind,
    type ArchiveViewMode,
    type BilingualArchiveBudget,
    type BilingualArchiveManifestV1,
    type BilingualArchiveStats,
} from '@/src/core/archive/manifest';
export {
    DEFAULT_ARCHIVE_LABELS,
    buildBilingualArchiveHtml,
    buildZeroScriptArchiveCss,
    parseBilingualArchiveHtml,
    stripActiveArchiveHtml,
    type BilingualArchiveLabels,
    type BuildBilingualArchiveInput,
    type BuildBilingualArchiveResult,
    type ParsedBilingualArchive,
} from '@/src/core/archive/bilingualHtmlArchiver';
export {
    fetchArchiveAssets,
    validateArchiveAssetUrl,
    type ArchiveAssetUrlValidation,
    type FetchArchiveAssetsOptions,
    type FetchArchiveAssetsResult,
} from './background/assetFetcher';
export {
    exportDocumentBilingualArchive,
    restoreDocumentFromBilingualArchive,
    type ExportDocumentBilingualArchiveInput,
    type RestoredBilingualArchiveDocument,
} from './services/documentArchive';
