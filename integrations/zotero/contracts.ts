/**
 * @file integrations/zotero/contracts.ts
 * 文件职责：定义 Zotero 原生端口、任务快照、阅读辅助配置、关联附件和后台队列桥接契约。
 * 主要内容：以附件身份与内容摘要约束恢复和写回；任务不包含服务密钥，凭据只由设置端口提供；新增阅读辅助开关、双向原文/译文切换和共享后台队列接口。
 * 模块边界：不依赖 Zotero 全局、浏览器扩展或 UI，供原生适配、后台引擎、侧栏、偏好页与测试共同使用。
 */
import type {ParsedDocument} from '../../src/features/document-translation/core/document';
import type {ZoteroFontCacheOptions} from './fontCache';
import type {ZoteroServiceId} from './serviceCatalog';

export type {ZoteroServiceId};
export type ThinkingEffort = 'auto' | 'off' | 'low' | 'medium' | 'high';
export type PdfPresentationMode = 'layout' | 'readable';
export type PdfQualityPreset = 'compact' | 'balanced' | 'high-fidelity';
export type TranslationStyle = 'academic' | 'faithful' | 'fluent';
export type ZoteroConcurrencyMode = 'auto' | 2 | 3 | 5;
export type ReadingHighlightDensity = 'low' | 'medium' | 'high';
export type ReadingHighlightColor = 'rose' | 'amber' | 'mint' | 'blue' | 'violet' | 'slate';
export type ReadingHighlightStyle = 'heatmap' | 'background' | 'underline';

export interface PdfPageRange {
    start: number;
    end: number;
}

export interface ConnectionTestResult {
    ok: boolean;
    sample?: string;
    latencyMs: number;
    error?: string;
}

export interface ZoteroServiceProfile {
    endpoint?: string;
    model?: string;
    thinkingEffort?: ThinkingEffort;
}

export interface ZoteroFontStorage {
    read(maxBytes: number): Promise<Uint8Array | undefined>;
    write(bytes: Uint8Array): Promise<void>;
    remove(): Promise<boolean>;
}

export interface TranslationSettings {
    sourceLanguage: string;
    targetLanguage: string;
    service: ZoteroServiceId;
    endpoint: string;
    model: string;
    apiKey: string;
    glossary: string;
    output: 'bilingual' | 'translated';
    autoOpen: boolean;
    thinkingEffort?: ThinkingEffort;
    pdfPresentation?: PdfPresentationMode;
    pdfQualityPreset?: PdfQualityPreset;
    translationStyle?: TranslationStyle;
    customPrompt?: string;
    enableDiscourseContext?: boolean;
    concurrency?: ZoteroConcurrencyMode;
    serviceProfiles?: Record<string, ZoteroServiceProfile>;
    autoTranslateSelection?: boolean;
    hoverSentenceHighlight?: boolean;
    informationHighlight?: boolean;
    informationHighlightDensity?: ReadingHighlightDensity;
    informationHighlightColor?: ReadingHighlightColor;
    informationHighlightStyle?: ReadingHighlightStyle;
    readingRuler?: boolean;
}
export type TaskSettings = Omit<
    TranslationSettings,
    | 'apiKey'
    | 'autoOpen'
    | 'serviceProfiles'
    | 'autoTranslateSelection'
    | 'hoverSentenceHighlight'
    | 'informationHighlight'
    | 'informationHighlightDensity'
    | 'informationHighlightColor'
    | 'informationHighlightStyle'
    | 'readingRuler'
> & {
    /** 可选按任务生效的 PDF 页码范围（1 基闭区间），不固化到全局设置。 */
    pageRange?: PdfPageRange;
};

export type TaskEnqueueOverrides = Partial<TranslationSettings> & {pageRange?: PdfPageRange};
export type EngineTranslationSettings = TranslationSettings & {pageRange?: PdfPageRange};
export type TaskState = 'queued' | 'running' | 'paused' | 'failed' | 'completed' | 'canceled';
export interface TranslationTask {
    id: string;
    attachmentID: number;
    libraryID: number;
    attachmentKey: string;
    title: string;
    state: TaskState;
    phase: string;
    createdAt: number;
    updatedAt: number;
    settings: TaskSettings;
    fingerprint?: string;
    translations: string[];
    total: number;
    completed: number;
    outputAttachmentID?: number;
    noteID?: number;
    error?: string;
    warnings?: string[];
}
export interface AttachmentSource {
    id: number;
    libraryID: number;
    key: string;
    title: string;
    fileName: string;
    bytes: Uint8Array;
    fingerprint: string;
    sourceURI?: string;
}
export type AttachmentMeta = Pick<AttachmentSource, 'id' | 'libraryID' | 'key' | 'title' | 'fileName' | 'sourceURI'>;
export type AttachmentRef = Pick<AttachmentSource, 'id' | 'libraryID' | 'key' | 'title'>;

export interface AttachmentRelation {
    isGenerated: boolean;
    outputAttachmentID?: number;
    sourceAttachmentID?: number;
}

export interface ItemSummaryMetadata {
    id: number;
    title: string;
    abstractNote: string;
    attachmentIDs: number[];
}

export interface ZoteroHost {
    locale?: string;
    loadSettings(): Promise<TranslationSettings>;
    saveSettings(settings: TranslationSettings): Promise<void>;
    loadServiceKey?(service: ZoteroServiceId, endpoint?: string): Promise<string>;
    subscribeSettings?(listener: (settings: TranslationSettings) => void): () => void;
    loadTasks(): Promise<unknown>;
    saveTasks(tasks: readonly TranslationTask[]): Promise<void>;
    loadTranslationCache?(): Promise<unknown>;
    saveTranslationCache?(entries: unknown): Promise<void>;
    clearTranslationCache?(): Promise<boolean>;
    fontCache?: ZoteroFontCacheOptions;
    fontCacheStatus?(): Promise<{cached: boolean; bytes?: number}>;
    clearFontCache?(): Promise<boolean>;
    selectedAttachments(pane?: unknown): Promise<AttachmentRef[]>;
    findRelatedAttachment?(id: number): Promise<AttachmentRelation>;
    getItemSummary?(itemID: number): Promise<ItemSummaryMetadata | undefined>;
    readAttachmentMeta?(id: number, signal: AbortSignal): Promise<AttachmentMeta>;
    readAttachment(id: number, signal: AbortSignal, purpose?: 'pdf' | 'selection' | 'note'): Promise<AttachmentSource>;
    saveOutput(source: AttachmentSource, task: TranslationTask, bytes: Uint8Array, signal: AbortSignal): Promise<number>;
    saveNote(source: AttachmentSource, task: TranslationTask, html: string, signal: AbortSignal): Promise<number>;
    saveItemNote?(itemID: number, html: string, tag?: string): Promise<number>;
    openAttachment(id: number): Promise<void>;
    openSource(id: number, page?: number): Promise<void>;
    openPreferences?(): Promise<void>;
    notify(message: string): void;
}

export interface SelectionTranslateOptions {
    sourceLanguage?: string;
    targetLanguage?: string;
    bypassCache?: boolean;
}

export interface LiveQueueBridge {
    readonly tasks: readonly TranslationTask[];
    subscribe(listener: () => void): () => void;
    enqueue(attachments?: AttachmentRef[], settingsOverride?: TaskEnqueueOverrides): Promise<number>;
    pause(id: string): Promise<void>;
    pauseAll(): Promise<number>;
    resume(id: string): Promise<void>;
    resumeAll(): Promise<number>;
    retryFailed(): Promise<number>;
    retryWithCurrentSettings(id: string): Promise<boolean>;
    cancel(id: string): Promise<void>;
    removeTask(id: string): Promise<boolean>;
    clearFinished(): Promise<void>;
    saveBilingualNote(id: string): Promise<void>;
    isSavingNote(id: string): boolean;
    getTaskForAttachment(attachmentID: number): TranslationTask | undefined;
    peekTranslation?(text: string, options?: Pick<SelectionTranslateOptions, 'sourceLanguage' | 'targetLanguage'>): string | undefined;
    translateSelection?(text: string, signal?: AbortSignal, options?: SelectionTranslateOptions): Promise<string>;
    testConnection?(settings: TranslationSettings, signal?: AbortSignal): Promise<ConnectionTestResult>;
    getCacheStats?(): {entries: number};
    clearTranslationCache?(): Promise<boolean>;
}

export interface EngineProgress {phase: string; completed?: number; total?: number}
export interface ZoteroEngine {
    parse(source: AttachmentSource, signal: AbortSignal, progress: (value: EngineProgress) => void): Promise<ParsedDocument>;
    translate(document: ParsedDocument, settings: EngineTranslationSettings, signal: AbortSignal,
        initial: readonly string[], segment: (id: number, text: string) => void,
        progress: (value: EngineProgress) => void): Promise<string[]>;
    export(document: ParsedDocument, translations: readonly string[], settings: EngineTranslationSettings,
        signal: AbortSignal, progress: (value: EngineProgress) => void): Promise<Uint8Array>;
    selection(text: string, settings: TranslationSettings, signal: AbortSignal): Promise<string>;
    release(document: ParsedDocument): void;
}
