/**
 * @file tests/vocabularyViewModel.test.ts
 * 文件职责：验证学习中心收藏列表纯视图模型投影、统计汇总、复习计划、有界搜索索引、筛选排序与结构化内容比较。
 * 主要内容：覆盖全部状态色阶、到期时间区间格式化、来源域名解析、有界字符缓存淘汰、多维度筛选排序及深层上下文/译文差异检测。
 * 模块边界：仅测试纯 TypeScript 投影模块，不挂载 Vue 组件，不访问浏览器或 IndexedDB 存储。
 */
import {describe, expect, it} from 'vitest';
import type {VocabularyEntry} from '@/src/features/vocabulary/learningModel';
import {
    buildEntrySearchText,
    buildVocabularyReviewPlan,
    buildVocabularyRowViewModels,
    createVocabularySearchIndex,
    describeVocabularyDue,
    filterAndSortVocabulary,
    formatVocabularyDueDefault,
    hasVocabularyEntryContentChanged,
    normalizeVocabularyTargetLanguageKey,
    resolveEntryTranslation,
    summarizeVocabulary,
} from '@/src/features/vocabulary/model/vocabularyViewModel';

function makeEntry(overrides: Partial<VocabularyEntry> = {}): VocabularyEntry {
    const id = overrides.id ?? 'entry-1';
    const term = overrides.term ?? 'ephemeral';
    return {
        id,
        identityKey: `en:${term.toLowerCase()}`,
        sourceLanguage: 'en',
        term,
        kind: 'expression',
        normalizedTerm: term.toLowerCase(),
        translations: {'zh-cn': {text: '短暂的', updatedAt: 100}},
        phonetic: '/ɪˈfem.ər.əl/',
        partOfSpeech: 'adj.',
        contexts: [
            {
                text: 'Fame is ephemeral in modern media.',
                sourceUrl: 'https://example.org/essays/fame?utm=1',
                pageTitle: 'Essays on Fame',
                capturedAt: 200,
            },
        ],
        createdAt: 100,
        updatedAt: 200,
        lastSeenAt: 200,
        encounterCount: 1,
        masteryLevel: 0,
        status: 'new',
        nextReviewAt: 1000,
        lastReviewedAt: null,
        reviewCount: 0,
        lapseCount: 0,
        schemaVersion: 1,
        ...overrides,
    };
}

describe('vocabularyViewModel', () => {
    it('normalizes target language keys and resolves preferred or latest translations in one pass', () => {
        expect(normalizeVocabularyTargetLanguageKey(' zh_CN ')).toBe('zh-cn');
        expect(normalizeVocabularyTargetLanguageKey('invalid lang!')).toBe('');
        expect(normalizeVocabularyTargetLanguageKey(null)).toBe('');

        const multi = makeEntry({
            translations: {
                ja: {text: '儚い', updatedAt: 10},
                'zh-cn': {text: '短暂的', updatedAt: 50},
                fr: {text: 'éphémère', updatedAt: 30},
            },
        });
        expect(resolveEntryTranslation(multi, 'ja')).toBe('儚い');
        expect(resolveEntryTranslation(multi, 'ko')).toBe('短暂的');
        expect(resolveEntryTranslation(multi)).toBe('短暂的');
        expect(resolveEntryTranslation(makeEntry({translations: {en: {text: '', updatedAt: 5}, ja: {text: '儚い', updatedAt: 10}}}), 'en')).toBe('儚い');
        expect(resolveEntryTranslation(makeEntry({translations: {}}))).toBe('');
    });

    it('describes and formats every due time range', () => {
        const now = 1_000_000;
        expect(describeVocabularyDue(null, now)).toEqual({kind: 'unscheduled'});
        expect(describeVocabularyDue(now, now)).toEqual({kind: 'due'});
        expect(describeVocabularyDue(now - 500, now)).toEqual({kind: 'due'});
        expect(describeVocabularyDue(now + 10_000, now)).toEqual({kind: 'minutes', value: 1});
        expect(describeVocabularyDue(now + 15 * 60_000, now)).toEqual({kind: 'minutes', value: 15});
        expect(describeVocabularyDue(now + 2 * 3_600_000, now)).toEqual({kind: 'hours', value: 2});
        expect(describeVocabularyDue(now + 3 * 86_400_000, now)).toEqual({kind: 'days', value: 3});

        expect(formatVocabularyDueDefault({kind: 'unscheduled'})).toBe('未安排复习');
        expect(formatVocabularyDueDefault({kind: 'due'})).toBe('现在可以复习');
        expect(formatVocabularyDueDefault({kind: 'minutes', value: 5})).toBe('5 分钟后');
        expect(formatVocabularyDueDefault({kind: 'hours', value: 2})).toBe('2 小时后');
        expect(formatVocabularyDueDefault({kind: 'days', value: 4})).toBe('4 天后');
    });

    it('projects entries into row view models with status tones, source hosts, notes and sentence previews', () => {
        const now = 5_000;
        const entries = [
            makeEntry({
                id: 'new-item',
                status: 'new',
                nextReviewAt: now - 10,
                note: 'Remember root ephemeros.',
            }),
            makeEntry({
                id: 'due-learning',
                term: 'ubiquitous',
                status: 'learning',
                nextReviewAt: now,
                translations: {'zh-cn': {text: '**无处不在的** # 常见形容词', updatedAt: 10}},
                contexts: [{text: 'ctx', sourceUrl: 'not-a-valid-url', capturedAt: 1}],
            }),
            makeEntry({
                id: 'future-familiar',
                term: 'Attention is scarce in modern design.',
                kind: 'sentence',
                status: 'familiar',
                nextReviewAt: now + 3_600_000,
                translations: {'zh-cn': {text: '现代设计中注意力稀缺。', updatedAt: 10}},
                contexts: [{text: 'ctx', sourceUrl: 'ftp://example.org/file', capturedAt: 1}],
            }),
            makeEntry({
                id: 'mastered-same-text',
                term: 'API',
                status: 'mastered',
                nextReviewAt: null,
                translations: {'zh-cn': {text: 'API', updatedAt: 10}},
                contexts: [{text: 'ctx', capturedAt: 1}],
            }),
            makeEntry({
                id: 'video-source-no-host',
                status: 'learning',
                nextReviewAt: now + 5000,
                contexts: [{text: 'ctx', capturedAt: 1, video: {platform: 'youtube', startMs: 1000, endMs: 2000}}],
            }),
        ];

        const models = buildVocabularyRowViewModels(entries, now, {targetLanguageKey: 'zh_CN'});
        expect(models[0]).toMatchObject({
            id: 'new-item',
            isSentence: false,
            displayTranslation: '短暂的',
            hasDistinctTranslation: true,
            preview: '短暂的',
            statusTone: 'new',
            isDue: true,
            dueLabel: '现在可以复习',
            sourceHost: 'example.org',
            hasSource: true,
            hasNote: true,
            hasExplanation: true,
        });
        expect(models[1]).toMatchObject({
            id: 'due-learning',
            statusTone: 'due',
            preview: '无处不在的 常见形容词',
            sourceHost: '',
            hasSource: false,
            hasNote: false,
        });
        expect(models[2]).toMatchObject({
            id: 'future-familiar',
            isSentence: true,
            statusTone: 'learning',
            preview: '现代设计中注意力稀缺。',
            sourceHost: '',
            hasSource: false,
        });
        expect(models[3]).toMatchObject({
            id: 'mastered-same-text',
            statusTone: 'mastered',
            hasDistinctTranslation: false,
            preview: '',
            dueLabel: '未安排复习',
        });
        expect(models[4]).toMatchObject({
            id: 'video-source-no-host',
            sourceHost: '',
            hasSource: true,
        });

        const customFormatted = buildVocabularyRowViewModels([entries[0]], now, {
            formatDue: (d) => `custom:${d.kind}`,
        });
        expect(customFormatted[0].dueLabel).toBe('custom:due');
    });

    it('summarizes entries and builds scheduled-first review plans in single passes', () => {
        const now = 10_000;
        const entries = [
            makeEntry({id: 'n1', status: 'new', nextReviewAt: now - 100, kind: 'expression'}),
            makeEntry({id: 'n2', status: 'new', nextReviewAt: now - 50, kind: 'sentence', term: 'Hello world.'}),
            makeEntry({id: 'l1', status: 'learning', nextReviewAt: now - 200}),
            makeEntry({id: 'f1', status: 'familiar', nextReviewAt: now + 5000}),
            makeEntry({id: 'm1', status: 'mastered', nextReviewAt: null}),
            makeEntry({id: 'l2', status: 'learning', nextReviewAt: now - 300}),
        ];
        expect(summarizeVocabulary(entries, now)).toEqual({
            total: 6,
            due: 4,
            learning: 2,
            familiar: 1,
            mastered: 1,
            newCount: 2,
            words: 5,
            sentences: 1,
        });

        expect(buildVocabularyReviewPlan(entries, now).map((e) => e.id)).toEqual(['l2', 'l1', 'n1', 'n2']);
        expect(buildVocabularyReviewPlan(entries, now, 2, 10).map((e) => e.id)).toEqual(['l2', 'l1']);
        expect(buildVocabularyReviewPlan(entries, now, 3, 1).map((e) => e.id)).toEqual(['l2', 'l1', 'n1']);
        expect(buildVocabularyReviewPlan(entries, now, 0)).toEqual([]);
        expect(buildVocabularyReviewPlan([makeEntry({id: 'null-due', status: 'learning', nextReviewAt: 0})], 0)).toHaveLength(1);
    });

    it('indexes search text within character budget and filters/sorts view models cleanly', () => {
        const now = 5_000;
        const entries = [
            makeEntry({id: 'a', term: 'zebra', normalizedTerm: 'zebra', lastSeenAt: 100, createdAt: 10, nextReviewAt: 4_000, status: 'learning', note: 'striped animal'}),
            makeEntry({id: 'b', term: 'apple', normalizedTerm: 'apple', lastSeenAt: 300, createdAt: 20, nextReviewAt: null, status: 'mastered'}),
            makeEntry({id: 'c', term: 'The quick brown fox.', normalizedTerm: 'the quick brown fox.', kind: 'sentence', lastSeenAt: 200, createdAt: 5, nextReviewAt: 4_000, status: 'new', contexts: [{text: 'fox jumped', capturedAt: 1}]}),
        ];
        const models = buildVocabularyRowViewModels(entries, now);

        const smallIndex = createVocabularySearchIndex(buildEntrySearchText(entries[0]).length);
        expect(smallIndex.getSearchText(entries[0])).toContain('striped animal');
        expect(smallIndex.size).toBe(1);
        expect(smallIndex.cachedCharacters).toBe(buildEntrySearchText(entries[0]).length);
        // Cache hit on entry 0, over-budget bypass on entry 1
        expect(smallIndex.getSearchText(entries[0])).toContain('zebra');
        expect(smallIndex.getSearchText(entries[1])).toContain('apple');
        expect(smallIndex.size).toBe(1);
        smallIndex.clear();
        expect(smallIndex.size).toBe(0);
        expect(smallIndex.cachedCharacters).toBe(0);

        const defaultIndex = createVocabularySearchIndex();
        expect(filterAndSortVocabulary(models).map((r) => r.id)).toEqual(['b', 'c', 'a']);
        expect(filterAndSortVocabulary(models, {sort: 'term'}).map((r) => r.id)).toEqual(['b', 'c', 'a']);
        expect(filterAndSortVocabulary(models, {sort: 'due'}).map((r) => r.id)).toEqual(['c', 'a', 'b']);
        expect(filterAndSortVocabulary(models, {kind: 'sentence'}).map((r) => r.id)).toEqual(['c']);
        expect(filterAndSortVocabulary(models, {kind: 'expression'}).map((r) => r.id)).toEqual(['b', 'a']);
        expect(filterAndSortVocabulary(models, {status: 'mastered'}).map((r) => r.id)).toEqual(['b']);
        expect(filterAndSortVocabulary(models, {status: 'due'}).map((r) => r.id)).toEqual(['c', 'a']);
        expect(filterAndSortVocabulary(models, {status: 'due', now: 3_000}).map((r) => r.id)).toEqual([]);
        expect(filterAndSortVocabulary(models, {query: 'STRIPED', searchIndex: defaultIndex}).map((r) => r.id)).toEqual(['a']);
        expect(filterAndSortVocabulary(models, {query: 'jumped'}).map((r) => r.id)).toEqual(['c']);
        expect(filterAndSortVocabulary(models, {query: 'nonexistent'}).map((r) => r.id)).toEqual([]);
    });

    it('detects structural vocabulary entry content changes without JSON.stringify', () => {
        const base = makeEntry({
            contexts: [
                {
                    text: 'Line 1',
                    sourceUrl: 'https://example.org/a',
                    pageTitle: 'A',
                    capturedAt: 10,
                    video: {platform: 'youtube', startMs: 1000, endMs: 2000},
                },
            ],
        });
        expect(hasVocabularyEntryContentChanged(base, base)).toBe(false);
        expect(hasVocabularyEntryContentChanged(base, structuredClone(base))).toBe(false);
        // Same context reference inside cloned outer entry
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [base.contexts[0]]})).toBe(false);
        // Irrelevant review metadata changes do not trigger reset
        const updatedMetadata: VocabularyEntry = {...structuredClone(base), reviewCount: 99, note: 'changed'};
        expect(hasVocabularyEntryContentChanged(base, updatedMetadata)).toBe(false);

        expect(hasVocabularyEntryContentChanged(base, {...base, id: 'other'})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, term: 'other'})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, kind: 'sentence'})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: []})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [{...base.contexts[0], text: 'Line 2'}]})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [{...base.contexts[0], sourceUrl: 'https://other.test'}]})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [{...base.contexts[0], pageTitle: 'B'}]})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [{...base.contexts[0], capturedAt: 99}]})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [{...base.contexts[0], video: {platform: 'x', startMs: 1000, endMs: 2000}}]})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [{...base.contexts[0], video: {platform: 'youtube', startMs: 1500, endMs: 2000}}]})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, contexts: [{...base.contexts[0], video: {platform: 'youtube', startMs: 1000, endMs: 2500}}]})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, translations: {}})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, translations: {en: {text: 'brief', updatedAt: 100}}})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, translations: {'zh-cn': {text: '瞬息万变', updatedAt: 100}}})).toBe(true);
        expect(hasVocabularyEntryContentChanged(base, {...base, translations: {'zh-cn': {text: '短暂的', updatedAt: 999}}})).toBe(true);
    });
});
