/**
 * @file src/core/paper-index/types.ts
 * 文件职责：定义学术论文实体索引核心领域模型，涵盖文献引用、缩写展开、数学符号定义、页面热区命中与阅读位置返回栈契约。
 * 主要内容：声明 PDF 原版坐标、重排段落与 ArXiv HTML 网页三类统一锚点结构，实体条目与增量索引配置限额，以及位置敏感查询结果类型。
 * 模块边界：纯 TypeScript 类型定义文件，零运行时语句与浏览器副作用，不依赖 Vue、WXT、DOM、PDF.js 或任何 feature 模块。
 */

export type PaperEntityKind = 'symbol' | 'acronym' | 'citation';

export type PaperAnchorSurface = 'pdf-layout' | 'pdf-reflow' | 'web-html';

export type PaperDefinitionConfidence = 'explicit' | 'heuristic';

export interface NormalizedPageRect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface PaperAnchor {
    readonly surface: PaperAnchorSurface;
    readonly pageNumber?: number;
    readonly rect?: NormalizedPageRect;
    readonly segmentIndex?: number;
    readonly domAnchorId?: string;
    readonly charStart?: number;
    readonly charEnd?: number;
    readonly orderKey?: number;
}

export interface PaperDefinitionCandidate {
    readonly anchor: PaperAnchor;
    readonly sentence: string;
    readonly translatedSentence?: string;
    readonly expansion?: string;
    readonly confidence: PaperDefinitionConfidence;
    readonly orderKey: number;
}

export interface PaperSymbolDefinition {
    readonly id: string;
    readonly kind: 'symbol';
    readonly canonicalKey: string;
    readonly displayLatex?: string;
    readonly displayText: string;
    readonly baseSymbol: string;
    readonly parts: readonly string[];
    readonly definitions: readonly PaperDefinitionCandidate[];
    readonly occurrences: readonly PaperAnchor[];
}

export type PaperSymbolEntry = PaperSymbolDefinition;

export interface PaperAcronymDefinition {
    readonly id: string;
    readonly kind: 'acronym';
    readonly acronym: string;
    readonly expansion: string;
    readonly definitions: readonly PaperDefinitionCandidate[];
    readonly occurrences: readonly PaperAnchor[];
}

export type PaperAcronymEntry = PaperAcronymDefinition;

export interface PaperCitationEntry {
    readonly id: string;
    readonly kind: 'citation';
    readonly citeKey: string;
    readonly numericKeys: readonly number[];
    readonly authorYearKeys: readonly string[];
    readonly rawReference: string;
    readonly title?: string;
    readonly authors?: string;
    readonly year?: string;
    readonly targetAnchor?: PaperAnchor;
    readonly occurrences: readonly PaperAnchor[];
}

export type PaperEntityEntry = PaperSymbolDefinition | PaperAcronymDefinition | PaperCitationEntry;

export interface PaperAnchorHit {
    readonly entityId: string;
    readonly kind: PaperEntityKind;
    readonly label: string;
    readonly anchor: PaperAnchor;
    readonly orderKey: number;
}

export interface PaperIndexLimits {
    readonly maxSymbols: number;
    readonly maxAcronyms: number;
    readonly maxCitations: number;
    readonly maxOccurrences: number;
    readonly maxSentenceChars: number;
    readonly maxReferenceChars: number;
    readonly frameBudgetMs: number;
}

export interface PaperBlockInput {
    readonly text: string;
    readonly translatedText?: string;
    readonly segmentIndex?: number;
    readonly kind?: 'heading' | 'text' | 'formula' | 'caption' | 'bibliography' | 'other';
    readonly rect?: NormalizedPageRect;
    readonly domAnchorId?: string;
    readonly latexTokens?: readonly string[];
}

export interface PaperLinkInput {
    readonly pageNumber: number;
    readonly rect: NormalizedPageRect;
    readonly targetPageNumber: number;
    readonly targetNormY?: number;
    readonly label?: string;
}

export interface PaperPageInput {
    readonly pageNumber: number;
    readonly surface?: PaperAnchorSurface;
    readonly blocks: readonly PaperBlockInput[];
    readonly links?: readonly PaperLinkInput[];
}

export interface PaperDocumentInput {
    readonly documentId: string;
    readonly pages: readonly PaperPageInput[];
    readonly citations?: readonly Omit<PaperCitationEntry, 'occurrences'>[];
}

export interface PaperIndexStats {
    readonly symbolCount: number;
    readonly acronymCount: number;
    readonly citationCount: number;
    readonly occurrenceCount: number;
    readonly pagesIndexed: number;
    readonly totalPages: number;
}

export interface PaperEntityIndex {
    readonly version: 1;
    readonly documentId: string;
    readonly symbols: ReadonlyMap<string, PaperSymbolDefinition>;
    readonly acronyms: ReadonlyMap<string, PaperAcronymDefinition>;
    readonly citations: ReadonlyMap<string, PaperCitationEntry>;
    readonly occurrencesByPage: ReadonlyMap<number, readonly PaperAnchorHit[]>;
    readonly truncated: boolean;
    readonly stats: PaperIndexStats;
}

export interface ResolvedPaperDefinition {
    readonly primary: PaperDefinitionCandidate;
    readonly definedLater: boolean;
    readonly otherDefinitions: readonly PaperDefinitionCandidate[];
}

export interface PaperReadingPosition {
    readonly pageNumber: number;
    readonly scrollTop: number;
    readonly anchorId?: string;
    readonly segmentIndex?: number;
    readonly label?: string;
}

export interface PaperReadingPositionStack {
    push(position: PaperReadingPosition): void;
    pop(): PaperReadingPosition | undefined;
    peek(): PaperReadingPosition | undefined;
    clear(): void;
    size(): number;
    canGoBack(): boolean;
    entries(): readonly PaperReadingPosition[];
}

export interface IncrementalPaperIndexerOptions {
    readonly limits?: Partial<PaperIndexLimits>;
    readonly now?: () => number;
    readonly scheduleFrame?: (callback: () => void) => unknown;
    readonly cancelFrame?: (handle: unknown) => void;
    readonly onProgress?: (index: PaperEntityIndex, done: boolean) => void;
}

export interface IncrementalPaperIndexer {
    prioritizePages(pageNumbers: readonly number[]): void;
    mergeLinks(pageNumber: number, links: readonly PaperLinkInput[]): PaperEntityIndex;
    step(budgetMs?: number): {readonly done: boolean; readonly index: PaperEntityIndex};
    run(): Promise<PaperEntityIndex>;
    cancel(): void;
    snapshot(): PaperEntityIndex;
    isDone(): boolean;
}
