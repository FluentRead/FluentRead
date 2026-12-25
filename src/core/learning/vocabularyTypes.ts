/**
 * @file src/core/learning/vocabularyTypes.ts
 * 文件职责：集中定义单词本导出与同步所需的纯数据领域类型及格式常量，供 vocabulary feature 与云同步服务同源消费。
 * 主要内容：声明词书状态、掌握度、复习评级、语境、词条、复习日志、导出选项以及 VocabularyBookExport 结构与版本常量，消除 services/config 对 features/vocabulary 的反向类型依赖。
 * 模块边界：位于 src/core 纯类型与常量层，零运行时副作用，不包含复习调度算法、IndexedDB 存储或消息协议实现。
 */

export const VOCABULARY_BOOK_EXPORT_FORMAT = 'fluentread-vocabulary-book' as const;
export const VOCABULARY_BOOK_EXPORT_VERSION = 1 as const;
export const VOCABULARY_ENTRY_SCHEMA_VERSION = 1 as const;

export type VocabularyStatus = 'new' | 'learning' | 'familiar' | 'mastered';
export type VocabularyReviewRating = 'again' | 'good' | 'manual-mastered' | 'relearn';
export type VocabularyMasteryLevel = 0 | 1 | 2 | 3 | 4 | 5;

/** 原始媒体时间轴中的片段，不使用译文顺序推算位置；来源地址沿用语境 sourceUrl。 */
export interface VocabularyVideoSource {
    platform: 'youtube' | 'x' | 'bilibili' | 'web';
    startMs: number;
    endMs: number;
}

/** 扩展文档/PDF 阅读器中的来源位置，使用内容指纹与可选页码、章节定位。 */
export interface VocabularyDocumentSource {
    fingerprint: string;
    page?: number;
    section?: string;
}

export interface VocabularyExportOptions {
    includePrivateContext?: boolean;
    now?: number;
}

export interface VocabularyTranslationSnapshot {
    text: string;
    updatedAt: number;
}

export type VocabularyTranslations = Record<string, VocabularyTranslationSnapshot>;

export interface VocabularyContext {
    text: string;
    sourceUrl?: string;
    pageTitle?: string;
    capturedAt: number;
    video?: VocabularyVideoSource;
    document?: VocabularyDocumentSource;
}

export interface VocabularyEntry {
    id: string;
    identityKey: string;
    sourceLanguage: string;
    term: string;
    /** 新收藏显式记录句子身份；旧收藏按文字识别，不改写历史。 */
    kind?: 'sentence' | 'expression';
    /** 简短解释与译文分别保存，可由用户清空。 */
    note?: string;
    noteUpdatedAt?: number;
    normalizedTerm: string;
    translations: VocabularyTranslations;
    phonetic: string;
    partOfSpeech: string;
    contexts: VocabularyContext[];
    createdAt: number;
    updatedAt: number;
    lastSeenAt: number;
    encounterCount: number;
    masteryLevel: VocabularyMasteryLevel;
    status: VocabularyStatus;
    nextReviewAt: number | null;
    lastReviewedAt: number | null;
    reviewCount: number;
    lapseCount: number;
    schemaVersion: typeof VOCABULARY_ENTRY_SCHEMA_VERSION;
}

export interface VocabularyReviewLog {
    id: string;
    entryId: string;
    rating: VocabularyReviewRating;
    reviewedAt: number;
    beforeLevel: VocabularyMasteryLevel;
    afterLevel: VocabularyMasteryLevel;
    nextReviewAt: number | null;
}

/**
 * 导出中的上下文字段可选：隐私安全导出默认省略页面内容和位置，只保留采集时间。
 */
export interface VocabularyExportContext {
    capturedAt: number;
    text?: string;
    sourceUrl?: string;
    pageTitle?: string;
    video?: VocabularyVideoSource;
    document?: VocabularyDocumentSource;
}

export type VocabularyExportEntry = Omit<VocabularyEntry, 'contexts'> & {
    contexts: VocabularyExportContext[];
};

export interface VocabularyBookExport {
    format: typeof VOCABULARY_BOOK_EXPORT_FORMAT;
    version: typeof VOCABULARY_BOOK_EXPORT_VERSION;
    exportedAt: number;
    includesPrivateContext: boolean;
    entries: VocabularyExportEntry[];
    reviewLogs: VocabularyReviewLog[];
}
