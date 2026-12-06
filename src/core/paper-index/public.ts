/**
 * @file src/core/paper-index/public.ts
 * 文件职责：作为学术论文实体索引核心模块的唯一稳定公共出口，统一汇聚领域类型、解析算法、增量索引器与位置敏感查询能力。
 * 主要内容：重导出 types、citations、acronyms、symbols、builder 与 query 的公开接口，供 PDF 阅读器与 ArXiv HTML 增强层按需消费。
 * 模块边界：纯 barrel 重导出模块，不承载任何运行时状态或业务逻辑。
 */

export type {
    IncrementalPaperIndexer,
    IncrementalPaperIndexerOptions,
    NormalizedPageRect,
    PaperAcronymDefinition,
    PaperAcronymEntry,
    PaperAnchor,
    PaperAnchorHit,
    PaperAnchorSurface,
    PaperBlockInput,
    PaperCitationEntry,
    PaperDefinitionCandidate,
    PaperDefinitionConfidence,
    PaperDocumentInput,
    PaperEntityEntry,
    PaperEntityIndex,
    PaperEntityKind,
    PaperIndexLimits,
    PaperIndexStats,
    PaperLinkInput,
    PaperPageInput,
    PaperReadingPosition,
    PaperReadingPositionStack,
    PaperSymbolDefinition,
    PaperSymbolEntry,
    ResolvedPaperDefinition,
} from './types';
export {
    extractInlineCitations,
    isReferencesHeading,
    matchLinkToBibliography,
    normalizeAuthorYearKey,
    parseBibliographyBlock,
    type InlineCitationMatch,
    type ParsedBibliographyItem,
} from './citations';
export {
    extractAcronymDefinitions,
    findAcronymOccurrences,
    type AcronymOccurrenceSpan,
    type ExtractedAcronymDefinition,
} from './acronyms';
export {
    createSymbolOccurrenceMatcher,
    extractSymbolDefinitions,
    findSymbolOccurrences,
    formatPaperSymbolDisplay,
    normalizeSymbolKey,
    type ExtractedSymbolDefinition,
    type NormalizedPaperSymbol,
    type SymbolOccurrenceMatcher,
    type SymbolOccurrenceSpan,
} from './symbols';
export {
    buildPaperEntityIndex,
    createIncrementalPaperIndexer,
    DEFAULT_PAPER_INDEX_LIMITS,
    normalizePaperIndexLimits,
} from './builder';
export {
    createReadingPositionStack,
    findPaperHitsAtPoint,
    formatCitationCopyText,
    formatEntityCopyText,
    getPaperEntity,
    resolveNearestDefinition,
} from './query';
