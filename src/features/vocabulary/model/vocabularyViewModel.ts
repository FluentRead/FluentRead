/**
 * @file src/features/vocabulary/model/vocabularyViewModel.ts
 * 文件职责：为学习中心收藏列表提供纯函数的只读视图模型投影、单趟统计汇总、有界搜索索引、筛选排序以及词条内容结构比较。
 * 主要内容：预计算每条收藏的展示译文、摘要、状态色阶、到期描述与来源域名，避免模板渲染期重复排序与正则匹配；提供单趟统计与复习计划生成，并以结构化比较替代学习详情页的 JSON.stringify 监听。
 * 模块边界：本模块保持纯算法与零副作用，不导入 Vue、DOM、浏览器 API 或 Dexie 存储；国际化文案由调用方通过格式化回调或描述对象映射。
 */
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {
    isVocabularySentence,
    vocabularyReferencePreview,
    type VocabularyContext,
    type VocabularyEntry,
    type VocabularyStatus,
    type VocabularyTranslations,
} from '../learningModel';
import {vocabularySourceContext} from '../source';

export type VocabularyStatusTone = 'new' | 'learning' | 'due' | 'mastered';
export type VocabularyKindFilter = 'all' | 'sentence' | 'expression';
export type VocabularyStatusFilter = 'all' | 'due' | VocabularyStatus;
export type VocabularySortOrder = 'due' | 'recent' | 'term';

export type VocabularyDueDescriptor =
    | {kind: 'unscheduled'}
    | {kind: 'due'}
    | {kind: 'minutes'; value: number}
    | {kind: 'hours'; value: number}
    | {kind: 'days'; value: number};

export interface VocabularyRowViewModel {
    readonly entry: VocabularyEntry;
    readonly id: string;
    readonly isSentence: boolean;
    readonly displayTranslation: string;
    readonly hasDistinctTranslation: boolean;
    readonly preview: string;
    readonly status: VocabularyStatus;
    readonly statusTone: VocabularyStatusTone;
    readonly isDue: boolean;
    readonly dueDescriptor: VocabularyDueDescriptor;
    readonly dueLabel: string;
    readonly sourceHost: string;
    readonly hasSource: boolean;
    readonly hasNote: boolean;
    readonly hasExplanation: boolean;
}

export interface VocabularySummary {
    readonly total: number;
    readonly due: number;
    readonly learning: number;
    readonly familiar: number;
    readonly mastered: number;
    readonly newCount: number;
    readonly words: number;
    readonly sentences: number;
}

export interface VocabularyViewModelOptions {
    readonly targetLanguageKey?: string;
    readonly formatDue?: (descriptor: VocabularyDueDescriptor) => string;
}

export interface VocabularyFilterOptions {
    readonly query?: string;
    readonly kind?: VocabularyKindFilter;
    readonly status?: VocabularyStatusFilter;
    readonly sort?: VocabularySortOrder;
    readonly now?: number;
    readonly searchIndex?: VocabularySearchIndex;
}

export interface VocabularySearchIndex {
    getSearchText(entry: VocabularyEntry): string;
    clear(): void;
    readonly cachedCharacters: number;
    readonly size: number;
}

export const VOCABULARY_SEARCH_INDEX_CHARACTER_LIMIT = 4 * 1024 * 1024;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 将目标语言键归一化为存储译文映射使用的小写连字符格式。 */
export function normalizeVocabularyTargetLanguageKey(value: unknown): string {
    const normalized = String(value ?? '').trim().replaceAll('_', '-').toLowerCase();
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(normalized) ? normalized : '';
}

/** 单趟选取目标语言或最新更新的译文文本，避免渲染期对译文表构造并排序数组。 */
export function resolveEntryTranslation(
    entry: Pick<VocabularyEntry, 'translations'>,
    targetLanguageKey = '',
): string {
    if (targetLanguageKey) {
        const preferred = entry.translations[targetLanguageKey];
        if (preferred?.text) return preferred.text;
    }
    let latestText = '';
    let latestUpdatedAt = Number.NEGATIVE_INFINITY;
    for (const snapshot of Object.values(entry.translations)) {
        if (snapshot.updatedAt > latestUpdatedAt) {
            latestUpdatedAt = snapshot.updatedAt;
            latestText = snapshot.text;
        }
    }
    return latestText;
}

/** 计算结构化的复习到期状态，便于 UI 按当前界面语言格式化。 */
export function describeVocabularyDue(
    nextReviewAt: number | null,
    now: number,
): VocabularyDueDescriptor {
    if (nextReviewAt === null) return {kind: 'unscheduled'};
    const delta = nextReviewAt - now;
    if (delta <= 0) return {kind: 'due'};
    if (delta < HOUR_MS) return {kind: 'minutes', value: Math.max(1, Math.ceil(delta / MINUTE_MS))};
    if (delta < DAY_MS) return {kind: 'hours', value: Math.ceil(delta / HOUR_MS)};
    return {kind: 'days', value: Math.ceil(delta / DAY_MS)};
}

/** 默认中文到期文案格式化器。 */
export function formatVocabularyDueDefault(descriptor: VocabularyDueDescriptor): string {
    switch (descriptor.kind) {
        case 'unscheduled':
            return '未安排复习';
        case 'due':
            return '现在可以复习';
        case 'minutes':
            return `${descriptor.value} 分钟后`;
        case 'hours':
            return `${descriptor.value} 小时后`;
        case 'days':
            return `${descriptor.value} 天后`;
    }
}

function extractSourceHost(sourceUrl: string | undefined): string {
    if (!sourceUrl) return '';
    try {
        const url = new URL(sourceUrl);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : '';
    } catch {
        return '';
    }
}

function resolveStatusTone(status: VocabularyStatus, isDue: boolean): VocabularyStatusTone {
    if (status === 'mastered') return 'mastered';
    if (isDue && status !== 'new') return 'due';
    if (status === 'new') return 'new';
    return 'learning';
}

/** 将收藏词条投影为轻量只读视图模型，集中完成译文、摘要、来源域名与到期计算。 */
export function buildVocabularyRowViewModels(
    entries: readonly VocabularyEntry[],
    now: number,
    options: VocabularyViewModelOptions = {},
): VocabularyRowViewModel[] {
    const targetLanguageKey = normalizeVocabularyTargetLanguageKey(options.targetLanguageKey);
    const formatDue = options.formatDue ?? formatVocabularyDueDefault;
    return entries.map((entry) => {
        const isSentence = isVocabularySentence(entry);
        const displayTranslation = resolveEntryTranslation(entry, targetLanguageKey);
        const distinct = hasDistinctTranslation(entry.term, displayTranslation);
        const preview = distinct
            ? (isSentence ? displayTranslation : vocabularyReferencePreview(displayTranslation))
            : '';
        const isDue = entry.nextReviewAt !== null && entry.nextReviewAt <= now;
        const dueDescriptor = describeVocabularyDue(entry.nextReviewAt, now);
        const sourceContext = vocabularySourceContext(entry);
        const sourceHost = extractSourceHost(sourceContext?.sourceUrl);
        const hasSource = Boolean(sourceContext && (sourceContext.video || sourceHost));
        const hasNote = Boolean(entry.note?.trim());
        return {
            entry,
            id: entry.id,
            isSentence,
            displayTranslation,
            hasDistinctTranslation: distinct,
            preview,
            status: entry.status,
            statusTone: resolveStatusTone(entry.status, isDue),
            isDue,
            dueDescriptor,
            dueLabel: formatDue(dueDescriptor),
            sourceHost,
            hasSource,
            hasNote,
            hasExplanation: hasNote,
        };
    });
}

/** 单趟统计收藏总数、待复习数、各掌握状态与词句分布。 */
export function summarizeVocabulary(
    entries: readonly VocabularyEntry[],
    now: number,
): VocabularySummary {
    let due = 0;
    let learning = 0;
    let familiar = 0;
    let mastered = 0;
    let newCount = 0;
    let sentences = 0;
    let words = 0;
    for (const entry of entries) {
        if (entry.nextReviewAt !== null && entry.nextReviewAt <= now) due += 1;
        if (entry.status === 'new') newCount += 1;
        else if (entry.status === 'learning') learning += 1;
        else if (entry.status === 'familiar') familiar += 1;
        else mastered += 1;
        if (isVocabularySentence(entry)) sentences += 1;
        else words += 1;
    }
    return {
        total: entries.length,
        due,
        learning,
        familiar,
        mastered,
        newCount,
        words,
        sentences,
    };
}

/** 单趟筛选到期词条并按既有复习策略组建批次（已学到期优先，余量补充新收藏）。 */
export function buildVocabularyReviewPlan(
    entries: readonly VocabularyEntry[],
    now: number,
    batchSize = 20,
    maxFresh = 10,
): VocabularyEntry[] {
    if (batchSize <= 0) return [];
    const scheduled: VocabularyEntry[] = [];
    const fresh: VocabularyEntry[] = [];
    for (const entry of entries) {
        if (entry.nextReviewAt === null || entry.nextReviewAt > now) continue;
        if (entry.status === 'new') fresh.push(entry);
        else scheduled.push(entry);
    }
    const byDue = (left: VocabularyEntry, right: VocabularyEntry) => left.nextReviewAt! - right.nextReviewAt!;
    scheduled.sort(byDue);
    const chosenScheduled = scheduled.slice(0, batchSize);
    const remaining = Math.min(maxFresh, batchSize - chosenScheduled.length);
    if (remaining <= 0) return chosenScheduled;
    fresh.sort(byDue);
    return [...chosenScheduled, ...fresh.slice(0, remaining)];
}

/** 构造单条收藏的可搜索小写全文，保留原有跨字段匹配范围。 */
export function buildEntrySearchText(entry: VocabularyEntry): string {
    const parts = [entry.term, entry.normalizedTerm, entry.note || ''];
    for (const translation of Object.values(entry.translations)) parts.push(translation.text);
    for (const context of entry.contexts) parts.push(`${context.text} ${context.pageTitle || ''}`);
    return parts.join(' ').toLocaleLowerCase();
}

/** 创建有界字符预算的懒加载搜索文本缓存；超预算条目仍即时计算以保证匹配完整。 */
export function createVocabularySearchIndex(
    characterLimit = VOCABULARY_SEARCH_INDEX_CHARACTER_LIMIT,
): VocabularySearchIndex {
    const budget = Math.max(0, characterLimit);
    const cache = new Map<VocabularyEntry, string>();
    let cachedCharacters = 0;
    return {
        getSearchText(entry) {
            const existing = cache.get(entry);
            if (existing !== undefined) return existing;
            const text = buildEntrySearchText(entry);
            if (cachedCharacters + text.length <= budget) {
                cache.set(entry, text);
                cachedCharacters += text.length;
            }
            return text;
        },
        clear() {
            cache.clear();
            cachedCharacters = 0;
        },
        get cachedCharacters() {
            return cachedCharacters;
        },
        get size() {
            return cache.size;
        },
    };
}

/** 对预投影视图模型执行类型、状态、关键词筛选与稳定排序。 */
export function filterAndSortVocabulary(
    viewModels: readonly VocabularyRowViewModel[],
    options: VocabularyFilterOptions = {},
): VocabularyRowViewModel[] {
    const kind = options.kind ?? 'all';
    const status = options.status ?? 'all';
    const sort = options.sort ?? 'recent';
    const keyword = (options.query ?? '').trim().toLocaleLowerCase();
    const hasNow = options.now !== undefined;
    const now = options.now ?? 0;

    const filtered: VocabularyRowViewModel[] = [];
    for (const row of viewModels) {
        if (kind === 'sentence' && !row.isSentence) continue;
        if (kind === 'expression' && row.isSentence) continue;
        if (status === 'due') {
            const isDue = hasNow ? (row.entry.nextReviewAt !== null && row.entry.nextReviewAt <= now) : row.isDue;
            if (!isDue) continue;
        } else if (status !== 'all' && row.status !== status) {
            continue;
        }
        if (keyword) {
            const searchText = options.searchIndex
                ? options.searchIndex.getSearchText(row.entry)
                : buildEntrySearchText(row.entry);
            if (!searchText.includes(keyword)) continue;
        }
        filtered.push(row);
    }

    return filtered.sort((left, right) => {
        if (sort === 'term') return left.entry.normalizedTerm.localeCompare(right.entry.normalizedTerm);
        if (sort === 'recent') return right.entry.lastSeenAt - left.entry.lastSeenAt;
        return (left.entry.nextReviewAt ?? Number.MAX_SAFE_INTEGER) - (right.entry.nextReviewAt ?? Number.MAX_SAFE_INTEGER)
            || left.entry.createdAt - right.entry.createdAt;
    });
}

function contextsEqual(left: readonly VocabularyContext[], right: readonly VocabularyContext[]): boolean {
    if (left === right) return true;
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        const a = left[index];
        const b = right[index];
        if (a === b) continue;
        if (
            a.text !== b.text
            || a.sourceUrl !== b.sourceUrl
            || a.pageTitle !== b.pageTitle
            || a.capturedAt !== b.capturedAt
            || a.video?.platform !== b.video?.platform
            || a.video?.startMs !== b.video?.startMs
            || a.video?.endMs !== b.video?.endMs
        ) {
            return false;
        }
    }
    return true;
}

function translationsEqual(left: VocabularyTranslations, right: VocabularyTranslations): boolean {
    if (left === right) return true;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        const a = left[key];
        const b = right[key];
        if (!b || a.text !== b.text || a.updatedAt !== b.updatedAt) return false;
    }
    return true;
}

/** 比较学习详情页关心的词条核心内容是否变化，替代高开销的 JSON.stringify 监听。 */
export function hasVocabularyEntryContentChanged(
    previous: Pick<VocabularyEntry, 'id' | 'term' | 'kind' | 'contexts' | 'translations'>,
    next: Pick<VocabularyEntry, 'id' | 'term' | 'kind' | 'contexts' | 'translations'>,
): boolean {
    if (previous === next) return false;
    return previous.id !== next.id
        || previous.term !== next.term
        || previous.kind !== next.kind
        || !contextsEqual(previous.contexts, next.contexts)
        || !translationsEqual(previous.translations, next.translations);
}
