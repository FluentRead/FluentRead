/**
 * @file src/core/learning/materialTypes.ts
 * 文件职责：为文档定位、材料仓库与云同步服务提供共享的可序列化学习材料基础类型契约。
 * 主要内容：定义 DocumentSourceLocator、DocumentMaterialReference、MaterialKind、MaterialSource、MaterialLocator、MaterialReference、MaterialRecord、MaterialCaptureInput、MaterialSelection 与 MaterialBackup，避免 services 与 harness 反向依赖 features。
 * 模块边界：位于 src/core 纯契约层，不包含浏览器 API、数据库访问、文件解析或消息通信逻辑。
 */

export interface DocumentSourceLocator {
    version: 1;
    /** 原文必须精确相等；不进行断词、大小写或 Unicode 归一化。 */
    source: string;
    /** 原生位置的稳定范围，展示文本 contextLabel 不参与身份。 */
    scope?: string;
    position?: string;
    /** EPUB 规范 CFI 1.1 精确位置，缺省时无缝兼容旧版记录。 */
    cfi?: string;
    before?: string;
    after?: string;
}

export interface DocumentMaterialReference {
    version: 1;
    /** 与 documentHistoryId 一致的本地文件内容摘要；不使用文件名或来源 URL。 */
    materialId: string;
    locator: DocumentSourceLocator;
    /** 创建时共享原文、范围与原生位置的候选数；旧引用缺失时按精确原生位置或上下文保守恢复。 */
    locatorOccurrences?: number;
}

export type MaterialKind = 'article' | 'document' | 'video';

export interface MaterialSource {
    kind: MaterialKind;
    url?: string;
    title?: string;
    fingerprint?: string;
}

export interface MaterialLocator {
    kind: 'text' | 'document' | 'video';
    quote?: string;
    prefix?: string;
    suffix?: string;
    paragraphId?: string;
    page?: number;
    section?: string;
    startMs?: number;
    endMs?: number;
    fingerprint?: string;
    /** 原样保存的精确文档位置；quote 只作展示/搜索，不得代替此引用。 */
    documentReference?: DocumentMaterialReference;
}

export interface MaterialReference {
    kind: 'vocabulary' | 'session' | 'memory' | 'note';
    id: string;
    excerpt?: string;
    note?: string;
    createdAt?: number;
    updatedAt?: number;
}

export interface MaterialRecord {
    id: string;
    identityKey: string;
    aliases?: string[];
    kind: MaterialKind;
    title: string;
    source: MaterialSource;
    locator?: MaterialLocator;
    topics: string[];
    references: MaterialReference[];
    createdAt: number;
    updatedAt: number;
    lastReadAt: number;
    archivedAt: number | null;
}

export interface MaterialCaptureInput {
    source: MaterialSource;
    locator?: MaterialLocator;
    reference?: MaterialReference;
    /** 自动阅读位置更新不会复活归档材料，且不能覆盖显式的新位置。 */
    positionOnly?: boolean;
    /** 编辑旧引用时只更新现存项，迟到保存不得复活其他标签页已删除的笔记。 */
    referenceMode?: 'update-existing';
    generation?: number;
    capturedAt?: number;
}

export type MaterialSelection = Pick<MaterialCaptureInput, 'source' | 'locator'>;

export interface MaterialBackup {
    format: 'fluentread-learning-materials';
    version: 1;
    exportedAt: number;
    materials: MaterialRecord[];
}
