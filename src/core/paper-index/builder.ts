/**
 * @file src/core/paper-index/builder.ts
 * 文件职责：提供学术论文实体索引的同步构建器与按页分帧增量索引器，在单帧时间片和实体上限预算内生成不可变索引快照。
 * 主要内容：两阶段执行参考文献、缩写与数学符号的定义抽取及正文/PDF内部链接出现点映射；支持优先队列调度可见页、懒合并单页 PDF 链接注释、按默认 8ms 帧预算让出主线程，并在触达数量上限时诚实标记 truncated。
 * 模块边界：纯 TypeScript 编排模块，仅依赖同目录 types/citations/acronyms/symbols，严禁访问 window、document、Vue 或任何网络与存储接口。
 */

import {extractAcronymDefinitions, findAcronymOccurrences} from './acronyms';
import {extractInlineCitations, isReferencesHeading, matchLinkToBibliography, parseBibliographyBlock} from './citations';
import {createSymbolOccurrenceMatcher, extractSymbolDefinitions, normalizeSymbolKey, type SymbolOccurrenceMatcher} from './symbols';
import type {
    IncrementalPaperIndexer,
    IncrementalPaperIndexerOptions,
    PaperAnchor,
    PaperAnchorHit,
    PaperCitationEntry,
    PaperDefinitionCandidate,
    PaperDocumentInput,
    PaperEntityIndex,
    PaperIndexLimits,
    PaperLinkInput,
    PaperPageInput,
    PaperSymbolDefinition,
    PaperAcronymDefinition,
} from './types';

export const DEFAULT_PAPER_INDEX_LIMITS: PaperIndexLimits = Object.freeze({
    maxSymbols: 500,
    maxAcronyms: 300,
    maxCitations: 600,
    maxOccurrences: 8_000,
    maxSentenceChars: 480,
    maxReferenceChars: 1_200,
    frameBudgetMs: 8,
});

function positiveInt(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

export function normalizePaperIndexLimits(limits?: Partial<PaperIndexLimits>): PaperIndexLimits {
    if (!limits) return DEFAULT_PAPER_INDEX_LIMITS;
    return {
        maxSymbols: positiveInt(limits.maxSymbols, DEFAULT_PAPER_INDEX_LIMITS.maxSymbols),
        maxAcronyms: positiveInt(limits.maxAcronyms, DEFAULT_PAPER_INDEX_LIMITS.maxAcronyms),
        maxCitations: positiveInt(limits.maxCitations, DEFAULT_PAPER_INDEX_LIMITS.maxCitations),
        maxOccurrences: positiveInt(limits.maxOccurrences, DEFAULT_PAPER_INDEX_LIMITS.maxOccurrences),
        maxSentenceChars: positiveInt(limits.maxSentenceChars, DEFAULT_PAPER_INDEX_LIMITS.maxSentenceChars),
        maxReferenceChars: positiveInt(limits.maxReferenceChars, DEFAULT_PAPER_INDEX_LIMITS.maxReferenceChars),
        frameBudgetMs: typeof limits.frameBudgetMs === 'number' && Number.isFinite(limits.frameBudgetMs) && limits.frameBudgetMs > 0
            ? limits.frameBudgetMs
            : DEFAULT_PAPER_INDEX_LIMITS.frameBudgetMs,
    };
}

interface MutableSymbol {
    readonly id: string;
    readonly kind: 'symbol';
    readonly canonicalKey: string;
    displayLatex?: string;
    readonly displayText: string;
    readonly baseSymbol: string;
    readonly parts: readonly string[];
    readonly definitions: PaperDefinitionCandidate[];
    readonly occurrences: PaperAnchor[];
}

interface MutableAcronym {
    readonly id: string;
    readonly kind: 'acronym';
    readonly acronym: string;
    readonly expansion: string;
    readonly definitions: PaperDefinitionCandidate[];
    readonly occurrences: PaperAnchor[];
}

interface MutableCitation {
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
    readonly occurrences: PaperAnchor[];
}

function makeOrderKey(pageNumber: number, blockIndex: number, charOffset = 0): number {
    return pageNumber * 1_000_000 + blockIndex * 1_000 + Math.min(999, Math.max(0, charOffset));
}

function defaultClock(): number {
    return globalThis.performance.now();
}

function defaultScheduleFrame(callback: () => void): ReturnType<typeof setTimeout> {
    return setTimeout(callback, 0);
}

function defaultCancelFrame(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/** 创建按页分帧的增量学术实体索引器；默认每帧最多占用 8ms，并允许动态提升可见页优先级。 */
export function createIncrementalPaperIndexer(
    input: PaperDocumentInput,
    options: IncrementalPaperIndexerOptions = {},
): IncrementalPaperIndexer {
    const limits = normalizePaperIndexLimits(options.limits);
    const now = options.now ?? defaultClock;
    const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
    const cancelFrame = options.cancelFrame ?? defaultCancelFrame;

    const symbols = new Map<string, MutableSymbol>();
    const symbolsByKey = new Map<string, MutableSymbol>();
    const acronyms = new Map<string, MutableAcronym>();
    const acronymsByCode = new Map<string, MutableAcronym>();
    const citations = new Map<string, MutableCitation>();
    const citationsByNum = new Map<number, MutableCitation>();
    const citationsByAuthorYear = new Map<string, MutableCitation>();
    const occurrencesByPage = new Map<number, PaperAnchorHit[]>();
    const seenHitKeys = new Set<string>();

    let occurrenceCount = 0;
    let truncated = false;
    let inReferencesSection = false;
    let definitionCursor = 0;
    let occurrenceQueue: number[] = [];
    const scannedOccurrencePages = new Set<number>();
    const pagesByNumber = new Map<number, PaperPageInput>();
    let cancelled = false;
    let pendingFrame: unknown;
    let done = false;
    let cachedAcronymSet: Set<string> | undefined;
    let cachedSymbolMatcher: SymbolOccurrenceMatcher | undefined;

    const pages = input.pages;
    for (const page of pages) pagesByNumber.set(page.pageNumber, page);

    const registerCitation = (entry: Omit<PaperCitationEntry, 'occurrences'>): void => {
        if (citations.has(entry.id)) return;
        if (citations.size >= limits.maxCitations) {
            truncated = true;
            return;
        }
        const record: MutableCitation = {...entry, occurrences: []};
        citations.set(record.id, record);
        for (const num of record.numericKeys) {
            if (!citationsByNum.has(num)) citationsByNum.set(num, record);
        }
        for (const key of record.authorYearKeys) {
            if (!citationsByAuthorYear.has(key)) citationsByAuthorYear.set(key, record);
        }
    };

    for (const preset of input.citations ?? []) registerCitation(preset);

    const registerSymbolDefinition = (
        symbol: {canonicalKey: string; displayText: string; displayLatex?: string; baseSymbol: string; parts: readonly string[]},
        definition: PaperDefinitionCandidate,
    ): void => {
        let existing = symbolsByKey.get(symbol.canonicalKey);
        if (!existing) {
            if (symbols.size >= limits.maxSymbols) {
                truncated = true;
                return;
            }
            existing = {
                id: `sym:${symbol.canonicalKey}`,
                kind: 'symbol',
                canonicalKey: symbol.canonicalKey,
                displayLatex: symbol.displayLatex,
                displayText: symbol.displayText,
                baseSymbol: symbol.baseSymbol,
                parts: symbol.parts,
                definitions: [],
                occurrences: [],
            };
            symbols.set(existing.id, existing);
            symbolsByKey.set(symbol.canonicalKey, existing);
        } else if (!existing.displayLatex && symbol.displayLatex) {
            existing.displayLatex = symbol.displayLatex;
        }
        existing.definitions.push(definition);
    };

    const registerAcronymDefinition = (acronym: string, expansion: string, definition: PaperDefinitionCandidate): void => {
        let existing = acronymsByCode.get(acronym);
        if (!existing) {
            if (acronyms.size >= limits.maxAcronyms) {
                truncated = true;
                return;
            }
            existing = {
                id: `acr:${acronym}`,
                kind: 'acronym',
                acronym,
                expansion,
                definitions: [],
                occurrences: [],
            };
            acronyms.set(existing.id, existing);
            acronymsByCode.set(acronym, existing);
        }
        existing.definitions.push(definition);
    };

    const addOccurrenceHit = (
        pageNumber: number,
        entity: MutableSymbol | MutableAcronym | MutableCitation,
        label: string,
        anchor: PaperAnchor,
        orderKey: number,
    ): void => {
        if (occurrenceCount >= limits.maxOccurrences) {
            truncated = true;
            return;
        }
        const rectKey = anchor.rect
            ? `${Math.round(anchor.rect.x * 1000)},${Math.round(anchor.rect.y * 1000)},${Math.round(anchor.rect.width * 1000)},${Math.round(anchor.rect.height * 1000)}`
            : `${anchor.segmentIndex ?? ''}:${anchor.domAnchorId ?? ''}:${anchor.charStart}`;
        const dedupeKey = `${pageNumber}|${entity.id}|${rectKey}`;
        if (seenHitKeys.has(dedupeKey)) return;
        seenHitKeys.add(dedupeKey);

        entity.occurrences.push(anchor);
        let bucket = occurrencesByPage.get(pageNumber);
        if (!bucket) {
            bucket = [];
            occurrencesByPage.set(pageNumber, bucket);
        }
        bucket.push({entityId: entity.id, kind: entity.kind, label, anchor, orderKey});
        occurrenceCount += 1;
    };

    const scanDefinitionsForPage = (page: PaperPageInput): void => {
        const surface = page.surface ?? 'pdf-layout';
        for (let blockIndex = 0; blockIndex < page.blocks.length; blockIndex += 1) {
            const block = page.blocks[blockIndex];
            const text = block.text.trim();
            if (!text) continue;
            const orderKey = makeOrderKey(page.pageNumber, blockIndex);
            const anchor: PaperAnchor = {
                surface,
                pageNumber: page.pageNumber,
                rect: block.rect,
                segmentIndex: block.segmentIndex,
                domAnchorId: block.domAnchorId,
                orderKey,
            };

            if (block.kind === 'heading' && isReferencesHeading(text)) {
                inReferencesSection = true;
                continue;
            }
            if (block.kind === 'bibliography' || inReferencesSection) {
                for (const item of parseBibliographyBlock(text, anchor, limits.maxReferenceChars)) {
                    registerCitation(item);
                }
                continue;
            }

            for (const found of extractAcronymDefinitions(text, anchor, orderKey, limits.maxSentenceChars, block.translatedText)) {
                registerAcronymDefinition(found.acronym, found.expansion, found.definition);
            }
            for (const found of extractSymbolDefinitions(text, anchor, orderKey, limits.maxSentenceChars, block.translatedText)) {
                registerSymbolDefinition(found.symbol, found.definition);
            }
            for (const token of block.latexTokens ?? []) {
                const normalized = normalizeSymbolKey(token);
                if (!normalized) continue;
                const existing = symbolsByKey.get(normalized.canonicalKey);
                if (!existing) {
                    registerSymbolDefinition(normalized, {
                        anchor,
                        sentence: text.slice(0, limits.maxSentenceChars),
                        translatedSentence: block.translatedText,
                        confidence: 'heuristic',
                        orderKey,
                    });
                } else if (normalized.displayLatex && (!existing.displayLatex || (!existing.displayLatex.includes('\\') && normalized.displayLatex.includes('\\')))) {
                    existing.displayLatex = normalized.displayLatex;
                }
            }
        }
    };

    const applyPageLinks = (pageNumber: number, links: readonly PaperLinkInput[]): void => {
        if (!links.length || !citations.size) return;
        const allCitations = [...citations.values()];
        for (let index = 0; index < links.length; index += 1) {
            const link = links[index];
            const matched = matchLinkToBibliography(link, allCitations);
            if (!matched) continue;
            const record = citations.get(matched.id)!;
            const orderKey = makeOrderKey(pageNumber, index);
            addOccurrenceHit(pageNumber, record, link.label ?? record.citeKey, {
                surface: 'pdf-layout',
                pageNumber,
                rect: link.rect,
                orderKey,
            }, orderKey);
        }
    };

    const scanOccurrencesForPage = (page: PaperPageInput): void => {
        const surface = page.surface ?? 'pdf-layout';
        const knownAcronymSet = cachedAcronymSet ??= new Set(acronymsByCode.keys());
        const matchSymbols = cachedSymbolMatcher ??= createSymbolOccurrenceMatcher(symbolsByKey);

        if (page.links?.length) applyPageLinks(page.pageNumber, page.links);

        for (let blockIndex = 0; blockIndex < page.blocks.length; blockIndex += 1) {
            const block = page.blocks[blockIndex];
            if (block.kind === 'bibliography') continue;
            const text = block.text;
            if (!text.trim()) continue;
            const baseOrder = makeOrderKey(page.pageNumber, blockIndex);

            if (citations.size) {
                for (const cite of extractInlineCitations(text)) {
                    const matched = new Set<MutableCitation>();
                    for (const num of cite.numericKeys) {
                        const hit = citationsByNum.get(num);
                        if (hit) matched.add(hit);
                    }
                    for (const key of cite.authorYearKeys) {
                        const hit = citationsByAuthorYear.get(key);
                        if (hit) matched.add(hit);
                    }
                    for (const entry of matched) {
                        const orderKey = baseOrder + Math.min(999, cite.start);
                        addOccurrenceHit(page.pageNumber, entry, cite.label, {
                            surface,
                            pageNumber: page.pageNumber,
                            rect: block.rect,
                            segmentIndex: block.segmentIndex,
                            domAnchorId: block.domAnchorId,
                            charStart: cite.start,
                            charEnd: cite.end,
                            orderKey,
                        }, orderKey);
                    }
                }
            }

            if (knownAcronymSet.size) {
                for (const span of findAcronymOccurrences(text, knownAcronymSet)) {
                    const entry = acronymsByCode.get(span.acronym)!;
                    const orderKey = baseOrder + Math.min(999, span.start);
                    addOccurrenceHit(page.pageNumber, entry, span.acronym, {
                        surface,
                        pageNumber: page.pageNumber,
                        rect: block.rect,
                        segmentIndex: block.segmentIndex,
                        domAnchorId: block.domAnchorId,
                        charStart: span.start,
                        charEnd: span.end,
                        orderKey,
                    }, orderKey);
                }
            }

            if (symbolsByKey.size) {
                for (const span of matchSymbols(text)) {
                    const entry = symbolsByKey.get(span.canonicalKey)!;
                    const orderKey = baseOrder + Math.min(999, span.start);
                    addOccurrenceHit(page.pageNumber, entry, entry.displayText, {
                        surface,
                        pageNumber: page.pageNumber,
                        rect: block.rect,
                        segmentIndex: block.segmentIndex,
                        domAnchorId: block.domAnchorId,
                        charStart: span.start,
                        charEnd: span.end,
                        orderKey,
                    }, orderKey);
                }
            }
        }
    };

    const initializeOccurrenceQueue = (): void => {
        if (occurrenceQueue.length || scannedOccurrencePages.size) return;
        occurrenceQueue = pages.map(page => page.pageNumber);
    };

    const snapshot = (): PaperEntityIndex => {
        const frozenSymbols = new Map<string, PaperSymbolDefinition>();
        for (const [id, item] of symbols) {
            frozenSymbols.set(id, {
                ...item,
                definitions: [...item.definitions].sort((a, b) => a.orderKey - b.orderKey),
                occurrences: [...item.occurrences],
            });
        }
        const frozenAcronyms = new Map<string, PaperAcronymDefinition>();
        for (const [id, item] of acronyms) {
            frozenAcronyms.set(id, {
                ...item,
                definitions: [...item.definitions].sort((a, b) => a.orderKey - b.orderKey),
                occurrences: [...item.occurrences],
            });
        }
        const frozenCitations = new Map<string, PaperCitationEntry>();
        for (const [id, item] of citations) {
            frozenCitations.set(id, {
                ...item,
                occurrences: [...item.occurrences],
            });
        }
        const frozenPages = new Map<number, readonly PaperAnchorHit[]>();
        for (const [pageNumber, hits] of occurrencesByPage) {
            frozenPages.set(pageNumber, [...hits]);
        }
        return {
            version: 1,
            documentId: input.documentId,
            symbols: frozenSymbols,
            acronyms: frozenAcronyms,
            citations: frozenCitations,
            occurrencesByPage: frozenPages,
            truncated,
            stats: {
                symbolCount: frozenSymbols.size,
                acronymCount: frozenAcronyms.size,
                citationCount: frozenCitations.size,
                occurrenceCount,
                pagesIndexed: scannedOccurrencePages.size,
                totalPages: pages.length,
            },
        };
    };

    const step = (budgetMs = limits.frameBudgetMs): {readonly done: boolean; readonly index: PaperEntityIndex} => {
        if (done || cancelled) return {done, index: snapshot()};
        const started = now();

        while (definitionCursor < pages.length) {
            scanDefinitionsForPage(pages[definitionCursor]!);
            definitionCursor += 1;
            if (now() - started >= budgetMs) {
                const snap = snapshot();
                options.onProgress?.(snap, false);
                return {done: false, index: snap};
            }
        }

        initializeOccurrenceQueue();

        while (occurrenceQueue.length > 0) {
            const pageNumber = occurrenceQueue.shift()!;
            scanOccurrencesForPage(pagesByNumber.get(pageNumber)!);
            scannedOccurrencePages.add(pageNumber);
            if (occurrenceQueue.length > 0 && now() - started >= budgetMs) {
                const snap = snapshot();
                options.onProgress?.(snap, false);
                return {done: false, index: snap};
            }
        }

        done = true;
        const snap = snapshot();
        options.onProgress?.(snap, true);
        return {done: true, index: snap};
    };

    const prioritizePages = (pageNumbers: readonly number[]): void => {
        if (done || cancelled || !pageNumbers.length) return;
        initializeOccurrenceQueue();
        const priority = pageNumbers.filter(num => pagesByNumber.has(num) && !scannedOccurrencePages.has(num));
        if (!priority.length) return;
        const prioritySet = new Set(priority);
        occurrenceQueue = [...priority, ...occurrenceQueue.filter(num => !prioritySet.has(num))];
    };

    const mergeLinks = (pageNumber: number, links: readonly PaperLinkInput[]): PaperEntityIndex => {
        applyPageLinks(pageNumber, links);
        return snapshot();
    };

    const cancel = (): void => {
        cancelled = true;
        if (pendingFrame !== undefined) {
            cancelFrame(pendingFrame);
            pendingFrame = undefined;
        }
    };

    const run = (): Promise<PaperEntityIndex> => new Promise(resolve => {
        const tick = (): void => {
            pendingFrame = undefined;
            if (cancelled) {
                resolve(snapshot());
                return;
            }
            const result = step(limits.frameBudgetMs);
            if (result.done) {
                resolve(result.index);
                return;
            }
            pendingFrame = scheduleFrame(tick);
        };
        tick();
    });

    return {
        prioritizePages,
        mergeLinks,
        step,
        run,
        cancel,
        snapshot,
        isDone: () => done,
    };
}

/** 同步一次性构建学术实体索引（适合单元测试与小型 ArXiv HTML 页面）。 */
export function buildPaperEntityIndex(
    input: PaperDocumentInput,
    limits?: Partial<PaperIndexLimits>,
): PaperEntityIndex {
    return createIncrementalPaperIndexer(input, {limits}).step(Number.POSITIVE_INFINITY).index;
}
