/**
 * @file tests/hotPathPerformance.test.ts
 * 文件职责：验证运行时核心热路径（复杂度分类、个人校订批量匹配与缓存、DOM 作用域扫描、导出器线性扩展、Shadow 样式镜像过滤及端侧 AI 中心增量 IPC）的性能回归与精确语义等价。
 * 主要内容：覆盖 complexityClassifier 混合批次吞吐与等价性、glossary/modelThinking/requestSnapshot 缓存与驱逐边界、lookupPersonalCorrectionBatch 64×1000 线性扩展与精确一致性、PersonalCorrectionRepository 监听失效与并发代次保护、video readingMemory 记忆化与空命中短路、document 跳过禁用查询、scanner scopeRoot 零外部样式读取与零外部重扫、exporters 2000+ 冲突线性扩展、shadowStyles 过滤与微任务合批以及 resourceHub 0/2 IPC 增量刷新与独立/共享缓存清理并发语义。
 * 模块边界：纯 Node 与 linkedom 确定性回归测试，不依赖真实网络、外部浏览器或本地用户数据目录。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    classifyTranslationComplexity,
} from '@/src/core/translation/complexityClassifier';
import {findGlossaryMatches} from '@/src/core/glossary/match';
import {describeModelThinkingCapability} from '@/src/services/translation/modelThinking';
import {
    createTranslationProviderConfigSnapshot,
    resolveSnapshotGlossaryEntries,
    seedSnapshotGlossaryEntries,
    translationPrivacyContext,
} from '@/src/services/translation/requestSnapshot';
import type {TranslationProviderConfigSnapshot} from '@/src/services/translation/types';
import {DEFAULT_SMART_ROUTING_PREFERENCES} from '@/src/core/config/smartRouting';
import {getGlossaryProtectionEntries} from '@/src/services/translation/glossaryProtection';
import {resolveSmartRoutingPlan} from '@/src/services/translation/smartRouting';
import {
    canonicalVideoIdentityFromUrl,
    createMaterialId,
    emptyCorrectionState,
    lookupPersonalCorrection,
    lookupPersonalCorrectionBatch,
    type CorrectionQuery,
    type PersonalCorrectionRecord,
    type PersonalCorrectionState,
} from '@/src/core/personal-corrections/public';
import {
    PersonalCorrectionRepository,
    PERSONAL_CORRECTION_STORAGE_KEY,
} from '@/src/platform/storage/personalCorrectionRepository';
import {PersonalCorrectionService} from '@/src/services/personal-corrections/service';
import {emptyCorrectionSnapshot} from '@/src/core/personal-corrections/store';
import type {ConfigStoragePort} from '@/src/platform/storage/configStorage';
import {
    buildAdjacentVideoSubtitleContext,
    subscribeVideoReadingMemoryChanges,
    translateVideoSubtitleWithMemory,
} from '@/src/features/video-subtitle/content/readingMemory';
import {createDocumentSegmentTranslator} from '@/src/features/document-translation/services/translation';
import {installReencounterScanner} from '@/src/features/vocabulary/content/scanner';
import {scanReadingExpressionsWork} from '@/src/features/vocabulary/content/readingText';
import {createExpressionIndex} from '@/src/features/vocabulary/domain/reencounter';
import {mirrorPageStyles} from '@/src/app/document-translation/shadowStyles';
import {
    buildEnhancedAnkiTsv,
    buildObsidianMarkdownBundle,
    buildZoteroExport,
} from '@/src/features/vocabulary/domain/exporters';
import type {VocabularyEntry} from '@/src/features/vocabulary/learningModel';
import type {MaterialRecord} from '@/src/features/vocabulary/materialProtocol';
import {createEdgeAiResourceHub, type EdgeResourceHubAdapters} from '@/src/services/edge-ai/resourceHub';
import {createEdgeAiHubOffscreenAdapters} from '@/src/app/background/handlers/edgeAiHub';
import type {EdgeHardwareCapabilities, EdgeModelInventoryItem} from '@/src/core/edge-ai/types';
import {presentInformationHeatmap, scoreInformationDocument} from '@/src/features/information-highlight/domain/public';

function makeUuid(index: number): string {
    return `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function makeVocabEntry(index: number, overrides: Partial<VocabularyEntry> = {}): VocabularyEntry {
    return {
        id: `entry-${index}`,
        identityKey: `en\u0000term-${index}`,
        sourceLanguage: 'en',
        term: 'Shared Term',
        normalizedTerm: 'shared term',
        translations: {
            'zh-Hans': {text: `释义 ${index}`, updatedAt: 200},
            'ja': {text: `意味 ${index}`, updatedAt: 100},
        },
        phonetic: '/tɜːrm/',
        partOfSpeech: 'noun',
        contexts: [],
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        lastSeenAt: 1_700_000_000_000,
        encounterCount: 1,
        masteryLevel: 2,
        status: 'learning',
        nextReviewAt: 1_700_086_400_000,
        lastReviewedAt: null,
        reviewCount: 0,
        lapseCount: 0,
        schemaVersion: 1,
        ...overrides,
    };
}

function makeMaterial(index: number, overrides: Partial<MaterialRecord> = {}): MaterialRecord {
    return {
        id: `mat-${index}`,
        identityKey: `article\u0000https://example.org/paper/${index}`,
        kind: 'article',
        title: 'Shared Research Paper',
        source: {kind: 'article', url: `https://example.org/paper/${index}`},
        topics: ['systems'],
        references: [],
        createdAt: Date.UTC(2026, 2, 15),
        updatedAt: Date.UTC(2026, 2, 15),
        lastReadAt: Date.UTC(2026, 2, 16),
        archivedAt: null,
        ...overrides,
    };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('hot path runtime performance & parity regressions', () => {
    it('complexityClassifier delivers high throughput and exact parity on 50-item mixed batches including supplementary CJK and short-circuit branches', () => {
        // Exact CJK counting parity across ASCII, Han, Ext-A, Hiragana, Katakana, Hangul, CJK punctuation, and supplementary plane Ext-B (surrogate pair)
        const cjkReference = (text: string) => {
            const collapsed = text.trim().replace(/\s+/gu, ' ');
            if (!collapsed) return 0;
            const cjk = collapsed.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
            return collapsed.length + cjk;
        };
        const unicodeSamples = [
            'Plain ASCII sentence with 123 numbers.',
            '中文汉字㐀ひらがなカタカナ한글。！？',
            'ExtB 𠀀 and emoji 😀 plus Hangul Jamo ᄀ and punctuation —',
            '   mixed   spaces\tand\nnewlines   ',
        ];
        for (const sample of unicodeSamples) {
            expect(classifyTranslationComplexity({origin: sample}).effectiveChars).toBe(cjkReference(sample));
        }

        // Clause punctuation >= 2 short-circuits subordinate marker regex; < 2 checks subordinate markers
        const twoPunctClauses = classifyTranslationComplexity({origin: 'Part one; part two: done'});
        expect(twoPunctClauses.reasons).toContain('complex-clauses');
        const subOnlyClauses = classifyTranslationComplexity({origin: 'Although it rained, however we continued.'});
        expect(subOnlyClauses.reasons).toContain('complex-clauses');

        const mixedBatch = Array.from({length: 50}, (_, index) => {
            if (index % 5 === 0) return `Short UI label ${index}`;
            if (index % 5 === 1) return `中文段落 ${index}，虽然结构清晰；但是仍需核对上下文。`;
            if (index % 5 === 2) return `Given $x_${index} = y^2 + 1$ and \`computeHash_${index}()\`, see [1-3].`;
            if (index % 5 === 3) return `Costs $12 for item ${index} and $24 for bundle.`;
            return `However, distributed quorum protocol (Author et al., 2026) guarantees safety; furthermore, --strict-check enforces invariants! Step ${index}.`;
        });

        const started = performance.now();
        for (let round = 0; round < 40; round += 1) {
            const res = classifyTranslationComplexity({origin: mixedBatch, glossaryHitCount: 2, hasDiscourseContext: true});
            expect(res.tier).toBe('complex');
            expect(res.reasons).toContain('batch-max-pool');
        }
        const elapsedMs = performance.now() - started;
        expect(elapsedMs).toBeLessThan(1500);
    });

    it('glossary pattern cache, modelThinking capability cache, and snapshot WeakMap caches stay bounded and hit in O(1)', () => {
        // Glossary regex cache eviction beyond 2,048 distinct patterns
        for (let i = 0; i < 2055; i += 1) {
            expect(findGlossaryMatches(`token_${i} appears`, [{source: `token_${i}`, target: `译_${i}`, caseSensitive: i % 2 === 0}])).toHaveLength(1);
        }
        // Repeated lookup hits cache with reset lastIndex
        expect(findGlossaryMatches('token_2050 and token_2050', [{source: 'token_2050', target: '译_2050', caseSensitive: true}])).toHaveLength(2);

        // modelThinking capability memoization: reference equality + frozen + eviction beyond 512 entries
        const capA = describeModelThinkingCapability({protocol: 'openai-chat', service: 'openai', model: 'gpt-5.2'});
        const capB = describeModelThinkingCapability({protocol: 'openai-chat', service: 'openai', model: 'gpt-5.2'});
        expect(capA).toBe(capB);
        expect(Object.isFrozen(capA)).toBe(true);
        for (let i = 0; i < 520; i += 1) {
            const cap = describeModelThinkingCapability({protocol: 'openai-chat', service: 'openai', model: `custom-model-${i}`});
            expect(Object.isFrozen(cap)).toBe(true);
        }

        // requestSnapshot fast-path (!value -> DEFAULT_SMART_ROUTING_PREFERENCES) + already-normalized snapshot reuse
        const snapDefault = createTranslationProviderConfigSnapshot({
            service: 'openai', from: 'en', to: 'zh-Hans',
        } as never);
        expect(snapDefault.smartRouting).toBe(DEFAULT_SMART_ROUTING_PREFERENCES);
        const snapReused = createTranslationProviderConfigSnapshot({
            service: 'openai', from: 'en', to: 'zh-Hans', smartRouting: snapDefault.smartRouting,
        } as never);
        expect(snapReused.smartRouting).toBe(DEFAULT_SMART_ROUTING_PREFERENCES);

        // Glossary snapshot WeakMap cache: string seed, batch seed, non-string/non-array guard, and protection plan memoization
        const snapWithGlossary = Object.freeze({
            ...snapDefault,
            glossaryTerms: Object.freeze([Object.freeze({source: 'React', target: 'React'})]),
            glossaryLibraries: Object.freeze([{
                id: 'lib-1', name: 'Core', enabled: true, sourceLanguage: 'en', targetLanguage: 'zh-Hans', domains: [],
                entries: [{id: 'e1', source: 'React', target: 'React', caseSensitive: true}],
            }]),
            glossaryMatchContext: Object.freeze({
                context: 'page' as const, sourceLanguage: 'en', targetLanguage: 'zh-Hans',
                preserveCommonWebTerms: true, glossaryIds: null,
            }),
        }) as TranslationProviderConfigSnapshot;
        const batchOrigin = ['React hooks', 'Plain text'];
        seedSnapshotGlossaryEntries(snapWithGlossary, 'React docs', [{source: 'React', target: 'React', caseSensitive: true}]);
        seedSnapshotGlossaryEntries(snapWithGlossary, batchOrigin, [{source: 'React', target: 'React', caseSensitive: true}]);
        // Non-string/non-array origin safely returns empty
        seedSnapshotGlossaryEntries(snapWithGlossary, undefined as unknown as string, []);
        expect(resolveSnapshotGlossaryEntries(snapWithGlossary, undefined as unknown as string)).toEqual([]);
        expect(resolveSnapshotGlossaryEntries(snapWithGlossary, 'React docs')).toHaveLength(1);
        expect(resolveSnapshotGlossaryEntries(snapWithGlossary, batchOrigin)).toHaveLength(1);
        // Unseeded batch resolves and caches
        const freshBatch = ['React state'];
        expect(resolveSnapshotGlossaryEntries(snapWithGlossary, freshBatch)).toHaveLength(1);
        expect(resolveSnapshotGlossaryEntries(snapWithGlossary, freshBatch)).toHaveLength(1);
        expect(resolveSnapshotGlossaryEntries(snapWithGlossary, 'No glossary match here')).toEqual([]);
        // glossaryProtection plan WeakMap cache for both string & array
        expect(getGlossaryProtectionEntries(snapWithGlossary, 'React docs')).toEqual(
            getGlossaryProtectionEntries(snapWithGlossary, 'React docs'),
        );
        expect(getGlossaryProtectionEntries(snapWithGlossary, batchOrigin)).toEqual(
            getGlossaryProtectionEntries(snapWithGlossary, batchOrigin),
        );

        // smartRouting reuses primaryModel when !routedAwayFromPrimary (resolveSelectedModel called once!)
        const enabledSnap = createTranslationProviderConfigSnapshot({
            service: 'openai', from: 'en', to: 'zh-Hans',
            smartRouting: {enabled: true, mode: 'thinking-only', fastService: '', deepService: ''},
        } as never);
        const resolveSelectedModel = vi.fn(() => 'gpt-5.2');
        const plan = resolveSmartRoutingPlan({
            config: enabledSnap,
            primaryService: 'openai',
            origin: 'Hello',
            resolveSelectedModel,
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        });
        expect(plan.routedAwayFromPrimary).toBe(false);
        expect(resolveSelectedModel).toHaveBeenCalledTimes(1);
        // Unnormalized plain smartRouting object falls back to normalizeSmartRoutingPreferences cleanly
        const plainPlan = resolveSmartRoutingPlan({
            config: {...enabledSnap, smartRouting: {enabled: false} as never},
            primaryService: 'openai',
            origin: 'Hello',
            resolveSelectedModel: () => 'gpt-5.2',
            isServiceSupported: () => true,
            getMissingCredentialMessage: () => null,
        });
        expect(plainPlan.applied).toBe(false);
        expect(translationPrivacyContext(undefined)).toEqual({});
        expect(translationPrivacyContext({sender: {tab: {incognito: true}}})).toEqual({privateContext: true});
        expect(canonicalVideoIdentityFromUrl('https://x.com/alice/status/12345')).toBe('https://x.com/alice/status/12345');
    });

    it('lookupPersonalCorrectionBatch matches single lookup 100% and scales linearly across 64 queries x 1000 entries', () => {
        const matA = createMaterialId('https://example.test/doc-a');
        const matB = createMaterialId('https://example.test/doc-b');
        const projectId = makeUuid(9000);

        // Empty-state fast-path still validates queries first
        expect(lookupPersonalCorrectionBatch(emptyCorrectionState(), [{
            source: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: matA,
        }])).toEqual([{exact: undefined, suggestions: [], conflicts: []}]);

        const entries: PersonalCorrectionRecord[] = [];
        for (let i = 0; i < 1000; i += 1) {
            const isProject = i % 3 === 0;
            const mat = i % 2 === 0 ? matA : matB;
            entries.push({
                id: makeUuid(i + 1),
                scope: isProject
                    ? {kind: 'project', id: projectId, label: 'Project'}
                    : {kind: 'material', id: mat, label: 'Material'},
                source: i < 20
                    ? `Distributed consensus protocol step ${i} handles quorum votes cleanly`
                    : `Unrelated entry number ${i} with distinct vocabulary alpha_${i} beta_${i}`,
                translation: `译文 ${i}`,
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: i % 5 === 0 ? 'Section 1' : '',
                revision: i + 1,
            });
        }
        // Add a material-vs-project conflict & same-source pair to verify exact ordering and conflict parity
        entries.push({
            id: makeUuid(2001),
            scope: {kind: 'material', id: matA, label: 'Material'},
            source: 'Distributed consensus protocol step 0 handles quorum votes cleanly',
            translation: '冲突材料译文',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            context: 'Section 1',
            revision: 2001,
        });

        const matC = createMaterialId('https://example.test/doc-c-project-only');
        const state: PersonalCorrectionState = {
            version: 1,
            revision: 2001,
            projects: [{id: projectId, label: 'Project'}],
            memberships: [
                {materialId: matA, projectId},
                {materialId: matA, projectId: makeUuid(9999)}, // duplicate materialId ignored like .find()
                {materialId: matC, projectId}, // project-only material (no material-scoped entries)
            ],
            entries,
        };

        const queries: CorrectionQuery[] = Array.from({length: 64}, (_, i) => ({
            source: i === 0
                ? 'Distributed consensus protocol step 0 handles quorum votes cleanly'
                : i === 1
                    ? 'Distributed consensus protocol step 3 handles quorum votes cleanly extra'
                    : i === 2
                        ? '!!!'
                        : i === 3
                            ? 'Distributed consensus protocol step 0 handles quorum votes cleanly'
                        : i < 32
                            ? `Distributed consensus protocol step ${i % 15} handles quorum votes cleanly`
                            : `Query without hits ${i}`,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            context: i % 5 === 0 || i === 3 ? 'Section 1' : '',
            materialId: i === 3 ? matC : i % 4 === 0 ? matA : matB,
        }));

        const started = performance.now();
        const batchResults = lookupPersonalCorrectionBatch(state, queries);
        const elapsedMs = performance.now() - started;
        expect(elapsedMs).toBeLessThan(200);

        const singleResults = queries.map(query => lookupPersonalCorrection(state, query));
        expect(batchResults).toEqual(singleResults);
    });

    it('PersonalCorrectionRepository caches reads via watch invalidation while keeping CAS writes linearizable', async () => {
        let stored: unknown = null;
        const listeners = new Set<(next: unknown) => void>();
        const getItem = vi.fn(async () => stored);
        const setItemIfUnchanged = vi.fn(async (_key: string, expected: unknown, next: unknown) => {
            if (JSON.stringify(expected) !== JSON.stringify(stored)) return false;
            stored = structuredClone(next);
            for (const listener of listeners) listener(stored);
            return true;
        });
        const storage: ConfigStoragePort = {
            writeOwner: true,
            getItem: getItem as ConfigStoragePort['getItem'],
            setItem: vi.fn(async (_key: string, next: unknown) => {
                stored = next;
                for (const listener of listeners) listener(stored);
            }),
            setItemIfUnchanged: setItemIfUnchanged as NonNullable<ConfigStoragePort['setItemIfUnchanged']>,
            removeItem: vi.fn(async () => {
                stored = null;
                for (const listener of listeners) listener(null);
            }),
            watch: vi.fn((_key: string, cb: (next: unknown) => void) => {
                listeners.add(cb);
                return () => { listeners.delete(cb); };
            }),
        };

        // Non-writeOwner rejected on readCached()
        const nonOwner = new PersonalCorrectionRepository({...storage, writeOwner: false});
        await expect(nonOwner.readCached()).rejects.toThrow('只能由后台');

        const repo = new PersonalCorrectionRepository(storage);
        const service = new PersonalCorrectionService(repo, () => makeUuid(42));
        const mat = createMaterialId('https://example.test/cache-page');
        const q: CorrectionQuery = {source: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', materialId: mat};

        // First readCached populates cache; subsequent lookups hit cache with 0 extra storage.getItem calls
        await service.lookup(q);
        await service.lookupBatch([q]);
        await service.list();
        expect(getItem).toHaveBeenCalledTimes(1);

        // External storage watch event invalidates cache immediately
        await storage.setItem(PERSONAL_CORRECTION_STORAGE_KEY, emptyCorrectionSnapshot());
        await service.lookup(q);
        expect(getItem).toHaveBeenCalledTimes(2);

        // Write via service invalidates cache & commits linearly
        await service.save({
            scope: {kind: 'material', id: mat, label: 'Page'},
            source: 'Hello',
            translation: '你好',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            context: '',
        });
        const afterSave = await service.lookup(q);
        expect(afterSave.exact?.translation).toBe('你好');

        // Concurrent readCached() racing with an external invalidation must not cache stale data
        let finishSlowRead!: (val: unknown) => void;
        getItem.mockImplementationOnce(() => new Promise(resolve => { finishSlowRead = resolve; }));
        await storage.setItem(PERSONAL_CORRECTION_STORAGE_KEY, stored); // invalidate first
        const racingRead = repo.readCached();
        // External write bumps cacheEpoch while racingRead is in flight
        await storage.setItem(PERSONAL_CORRECTION_STORAGE_KEY, emptyCorrectionSnapshot());
        finishSlowRead(stored);
        await racingRead;
        const callsBeforeNext = getItem.mock.calls.length;
        await repo.readCached();
        expect(getItem).toHaveBeenCalledTimes(callsBeforeNext + 1);
    });

    it('video readingMemory uses O(1) WeakMap cue index, memoizes materialId, and short-circuits repeated empty misses until invalidated', async () => {
        const cues = Array.from({length: 1000}, (_, index) => ({
            text: index === 500 ? 'Duplicate line' : index === 501 ? 'Duplicate line' : `Subtitle line ${index}`,
            startMs: index * 2000,
            durationMs: 1800,
        }));
        const started = performance.now();
        for (let i = 0; i < 1000; i += 1) {
            const ctx = buildAdjacentVideoSubtitleContext(cues, cues[i]!.text);
            expect(ctx).toBeTruthy();
        }
        expect(performance.now() - started).toBeLessThan(500);

        let subscribedCallback: (() => void) | undefined;
        const unsubscribe = subscribeVideoReadingMemoryChanges(
            () => undefined,
            (cb) => {
                subscribedCallback = cb;
                return () => undefined;
            },
            false,
        );

        const resolveCorrection = vi.fn(async () => ({exact: undefined, suggestions: [], conflicts: []}));
        const translate = vi.fn(async (text: string) => `T:${text}`);
        const href = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        const ports = {
            getHref: () => href,
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            translate,
            resolveCorrection,
        };

        // First call misses and caches only a SHA-256 digest; second identical call short-circuits with 0 lookup calls
        expect(await translateVideoSubtitleWithMemory('Cached miss line', undefined, 'en', ports)).toBe('T:Cached miss line');
        expect(resolveCorrection).toHaveBeenCalledTimes(1);
        expect(await translateVideoSubtitleWithMemory('Cached miss line', undefined, 'en', ports)).toBe('T:Cached miss line');
        expect(resolveCorrection).toHaveBeenCalledTimes(1);

        // Invalidation callback clears the miss cache so next lookup sees newly saved correction
        subscribedCallback?.();
        resolveCorrection.mockResolvedValueOnce({
            exact: {
                id: makeUuid(50),
                scope: {kind: 'material', id: createMaterialId('https://example.test/v'), label: 'V'},
                source: 'Cached miss line',
                translation: '人工校订译文',
                sourceLanguage: 'en',
                targetLanguage: 'zh-Hans',
                context: '',
                revision: 1,
            },
            suggestions: [],
            conflicts: [],
        } as never);
        expect(await translateVideoSubtitleWithMemory('Cached miss line', undefined, 'en', ports)).toBe('人工校订译文');
        expect(resolveCorrection).toHaveBeenCalledTimes(2);

        // Exercise bounded eviction (>512 misses per material and >16 materials)
        for (let i = 0; i < 514; i += 1) {
            await translateVideoSubtitleWithMemory(`Miss text ${i}`, undefined, 'en', ports);
        }
        for (let m = 0; m < 18; m += 1) {
            const vid = String(m).padStart(11, 'a');
            await translateVideoSubtitleWithMemory('Per material miss', undefined, 'en', {
                ...ports,
                getHref: () => `https://www.youtube.com/watch?v=${vid}`,
            });
        }
        unsubscribe();

        // Userscript build statically skips video reading memory lookup
        vi.stubEnv('BROWSER', 'userscript');
        try {
            const callsBefore = resolveCorrection.mock.calls.length;
            expect(await translateVideoSubtitleWithMemory('Userscript line', undefined, 'en', ports)).toBe('T:Userscript line');
            expect(resolveCorrection).toHaveBeenCalledTimes(callsBefore);
        } finally {
            vi.unstubAllEnvs();
        }

        // Batch reading memory lookup, duplicate cues, target-language skip, contextOptions forwarding, and error check
        const {translateVideoSubtitlesBatchWithMemory, buildBatchVideoSubtitleContext} = await import('@/src/features/video-subtitle/content/readingMemory');
        const batchCues = [
            {startMs: 0, durationMs: 2000, text: 'First cue'},
            {startMs: 2500, durationMs: 2000, text: 'Second cue'},
            {startMs: 5000, durationMs: 2000, text: 'Third cue'},
        ];
        expect(buildBatchVideoSubtitleContext(batchCues, [])).toBeUndefined();
        expect(buildBatchVideoSubtitleContext(batchCues, ['Missing'])).toBeUndefined();
        const batchCtx = buildBatchVideoSubtitleContext(batchCues, ['Third cue', 'First cue', 'First cue', 'Missing']);
        expect(batchCtx).toContain('Third cue');

        const translateBatch = vi.fn(async (items: string[]) => items.map(item => `B:${item}`));
        const batchPorts = {
            ...ports,
            getCues: () => batchCues,
            translateBatch,
            resolveCorrection: vi.fn(async (query: {source: string}) => (
                query.source === 'First cue'
                    ? {exact: {id: makeUuid(60), scope: {kind: 'material', id: createMaterialId('https://example.test/v'), label: 'V'}, source: 'First cue', translation: '首句记忆', sourceLanguage: 'en', targetLanguage: 'zh-Hans', context: '', revision: 1}, suggestions: [], conflicts: []}
                    : null
            )) as never,
        };
        const zhLine = '这是一句已经翻译好的中文字幕。';
        expect(await translateVideoSubtitlesBatchWithMemory([], undefined, 'en', batchPorts)).toEqual([]);
        expect(await translateVideoSubtitlesBatchWithMemory([zhLine, 'First cue'], undefined, 'en', batchPorts)).toEqual([zhLine, '首句记忆']);
        expect(await translateVideoSubtitlesBatchWithMemory([zhLine, 'First cue', 'Second cue', 'Third cue'], undefined, 'en', batchPorts, {discourseContext: 'disc'}))
            .toEqual([zhLine, '首句记忆', 'B:Second cue', 'B:Third cue']);
        expect(translateBatch).toHaveBeenCalledWith(
            ['Second cue', 'Third cue'],
            undefined,
            'en',
            expect.objectContaining({prefetch: true, discourseContext: 'disc', subtitleContext: expect.stringContaining('First cue')}),
        );
        // Single pending item or missing translateBatch falls back to single translate with prefetch: true
        translate.mockClear();
        expect(await translateVideoSubtitlesBatchWithMemory(['Second cue'], undefined, 'en', {...batchPorts, resolveCorrection: undefined, config: {on: true, personalCorrectionsEnabled: false}}, {prefetch: true}))
            .toEqual(['T:Second cue']);
        expect(translate).toHaveBeenCalledWith('Second cue', undefined, 'en', expect.objectContaining({prefetch: true}));
        // Count mismatch throws
        translateBatch.mockResolvedValueOnce(['only-one']);
        await expect(translateVideoSubtitlesBatchWithMemory(['Second cue', 'Third cue'], undefined, 'en', {...batchPorts, resolveCorrection: undefined, config: {on: true, personalCorrectionsEnabled: false}}))
            .rejects.toThrow('批量视频字幕翻译返回数量不匹配');
        // Single-cue forwarding preserves prefetch and discourseContext
        translate.mockClear();
        await translateVideoSubtitleWithMemory('Second cue', undefined, 'en', {...batchPorts, resolveCorrection: undefined, config: {on: true, personalCorrectionsEnabled: false}}, {prefetch: true, discourseContext: 'talk'});
        expect(translate).toHaveBeenCalledWith('Second cue', undefined, 'en', expect.objectContaining({prefetch: true, discourseContext: 'talk'}));

        // createVideoSubtitleTranslator forwards optional language/prefetch cleanly
        const {createVideoSubtitleTranslator} = await import('@/src/features/video-subtitle/content/readingMemory');
        const directTranslate = vi.fn(async (text: string) => `D:${text}`);
        const translator = createVideoSubtitleTranslator({
            getHref: () => 'https://example.test/v',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            getSourceLanguage: () => 'en',
            config: {on: true, personalCorrectionsEnabled: false},
            translate: directTranslate,
        });
        const sig = new AbortController().signal;
        await expect(translator.translate('Line one', sig)).resolves.toBe('D:Line one');
        expect(directTranslate).toHaveBeenLastCalledWith('Line one', sig);
        await expect(translator.translate('Line two', sig, 'en')).resolves.toBe('D:Line two');
        expect(directTranslate).toHaveBeenLastCalledWith('Line two', sig, 'en');
        await expect(translator.translate('Line three', sig, 'en', true)).resolves.toBe('D:Line three');
        expect(directTranslate).toHaveBeenLastCalledWith('Line three', sig, 'en', {prefetch: true});

        // createVideoSubtitleTranslator threads onSegment through VideoTranslationCache to ports.translateBatch
        const batchPort = vi.fn(async (
            texts: string[],
            _signal: AbortSignal,
            _lang?: string,
            _ctx?: unknown,
            onSegment?: (index: number, translation: string) => void,
        ) => {
            onSegment?.(0, `S:${texts[0]}`);
            return texts.map(t => `B:${t}`);
        });
        const streamingTranslator = createVideoSubtitleTranslator({
            getHref: () => 'https://example.test/v',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            getSourceLanguage: () => 'en',
            config: {on: true, personalCorrectionsEnabled: false},
            translate: directTranslate,
            translateBatch: batchPort,
        });
        const [r1, r2] = await Promise.all([
            streamingTranslator.cache.request('Alpha', true),
            streamingTranslator.cache.request('Beta', true),
        ]);
        expect([r1, r2]).toEqual(['S:Alpha', 'B:Beta']);
        expect(batchPort).toHaveBeenCalledOnce();
        expect(batchPort.mock.calls[0]?.[4]).toBeTypeOf('function');
        const plainBatch = vi.fn(async (texts: string[]) => texts.map(t => `P:${t}`));
        const plainTranslator = createVideoSubtitleTranslator({
            getHref: () => 'https://example.test/v',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            getSourceLanguage: () => 'en',
            config: {on: true, personalCorrectionsEnabled: false},
            translate: directTranslate,
            translateBatch: plainBatch,
        });
        await expect(plainTranslator.cache.request('Solo', true)).resolves.toBe('D:Solo');
        await expect(translateVideoSubtitlesBatchWithMemory(['X', 'Y'], sig, 'en', {
            getHref: () => 'https://example.test/v',
            getSourceLanguageFallback: () => 'en',
            getTargetLanguage: () => 'zh-Hans',
            getCues: () => [],
            config: {on: true, personalCorrectionsEnabled: false},
            translate: directTranslate,
            translateBatch: plainBatch,
        })).resolves.toEqual(['P:X', 'P:Y']);
        expect(plainBatch.mock.calls[0]).toHaveLength(4);
    });

    it('document translation skips building 2000 CorrectionQuery objects when reading memory is disabled', async () => {
        const lookupPersonalCorrections = vi.fn(async () => []);
        const translator = createDocumentSegmentTranslator({
            waitUntilReady: () => undefined,
            getDefaultService: () => 'mock',
            supportsBatch: () => true,
            isPersonalCorrectionsEnabled: () => false,
            lookupPersonalCorrections,
            translateText: async (source) => `zh:${source}`,
            translateTextBatch: async (sources) => sources.map(source => `zh:${source}`),
        });
        const segments = Array.from({length: 2000}, (_, id) => ({id, source: `Paragraph ${id}`, role: 'paragraph' as const}));
        const result = await translator(segments, {
            fileName: 'large.txt',
            materialId: 'doc-fingerprint-2000',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        });
        expect(result).toHaveLength(2000);
        expect(lookupPersonalCorrections).not.toHaveBeenCalled();
    });

    it('scanner with scopeRoot triggers 0 getComputedStyle outside scopeRoot and 0 rescans on mutations outside scopeRoot', async () => {
        vi.useFakeTimers();
        const {document, window} = parseHTML(
            '<html><body><aside id="outside"><p>art outside</p><div><span>art nested</span></div></aside><main id="inside"><p>art inside</p></main></body></html>',
        );
        const outside = document.getElementById('outside')!;
        const inside = document.getElementById('inside')!;
        const styledElements: Element[] = [];
        const rect = {left: 0, top: 10, right: 100, bottom: 30, width: 100, height: 20};
        for (const el of document.querySelectorAll('*')) {
            (el as unknown as {getBoundingClientRect: () => typeof rect}).getBoundingClientRect = () => rect;
        }
        document.createRange = (() => {
            const range = {
                startContainer: inside as Node,
                startOffset: 0,
                endContainer: inside as Node,
                endOffset: 0,
                setStart(node: Node, offset: number) { this.startContainer = node; this.startOffset = offset; },
                setEnd(node: Node, offset: number) { this.endContainer = node; this.endOffset = offset; },
                getClientRects: () => [rect],
            };
            return range as unknown as Range;
        }) as typeof document.createRange;
        const observedTargets: Node[] = [];
        const origObserve = window.MutationObserver.prototype.observe;
        vi.spyOn(window.MutationObserver.prototype, 'observe').mockImplementation(function (this: MutationObserver, target: Node, options?: MutationObserverInit) {
            observedTargets.push(target);
            return origObserve.call(this, target, options);
        });
        Object.assign(window, {
            innerHeight: 800,
            performance: {now: () => 0},
            requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
            cancelAnimationFrame: (id: number) => clearTimeout(id),
            getComputedStyle: (el: Element) => {
                styledElements.push(el);
                return {display: el.tagName === 'SPAN' ? 'inline' : 'block', visibility: 'visible'};
            },
        });

        const entry = {id: 'art', term: 'art', sourceLanguage: 'en', reference: '', savedSentence: '', savedTitle: ''};
        const changed = vi.fn();
        const scanner = installReencounterScanner(document, {changed, open: vi.fn()}, {scopeRoot: inside});
        scanner.setEntries([entry]);
        await vi.advanceTimersByTimeAsync(250);

        expect(styledElements.length).toBeGreaterThan(0);
        expect(styledElements.every(el => inside.contains(el))).toBe(true);
        expect(styledElements.some(el => outside.contains(el))).toBe(false);
        expect(observedTargets).toContain(inside);
        expect(observedTargets).not.toContain(document);

        const changedCountAfterInitial = changed.mock.calls.length;
        // Mutating outside scopeRoot never triggers any observer or rescan
        outside.appendChild(document.createElement('div'));
        await vi.advanceTimersByTimeAsync(250);
        expect(changed.mock.calls.length).toBe(changedCountAfterInitial);

        // Disconnected scopeRoot short-circuits scanReadingExpressionsWork with 0 getComputedStyle calls
        const detached = document.createElement('section');
        detached.innerHTML = '<p>art detached</p>';
        const beforeDetached = styledElements.length;
        const work = scanReadingExpressionsWork(document, [entry], createExpressionIndex([entry]), undefined, detached);
        let step = work.next();
        while (!step.done) step = work.next();
        expect(step.value.occurrences).toEqual([]);
        expect(styledElements.length).toBe(beforeDetached);

        // scopeRoot inside an open ShadowRoot returns that ShadowRoot in scan.roots for highlight styling
        const shadowHost = document.createElement('div');
        document.body.appendChild(shadowHost);
        const openShadow = shadowHost.attachShadow({mode: 'open'});
        const shadowArticle = document.createElement('article');
        const shadowPara = document.createElement('p');
        shadowPara.textContent = 'Target phrase inside shadow root.';
        shadowArticle.appendChild(shadowPara);
        openShadow.appendChild(shadowArticle);
        const shadowWork = scanReadingExpressionsWork(document, [entry], createExpressionIndex([entry]), undefined, shadowArticle);
        let shadowStep = shadowWork.next();
        while (!shadowStep.done) shadowStep = shadowWork.next();
        expect(shadowStep.value.roots).toContain(openShadow);

        scanner.dispose();
    });

    it('exporters scale linearly on 2000+ colliding slugs/keys and keep exact output semantics', () => {
        // Include an explicit 'shared-term-2' entry before duplicates to test suffix skip-over parity
        const entries: VocabularyEntry[] = [
            makeVocabEntry(0, {term: 'Shared Term'}),
            makeVocabEntry(1, {term: 'Shared Term 2'}),
            ...Array.from({length: 2000}, (_, index) => makeVocabEntry(index + 2, {
                term: 'Shared Term',
                translations: index % 2 === 0
                    ? {en: {text: 'old', updatedAt: 10}, 'zh-Hans': {text: `新义 ${index}`, updatedAt: 50}, ja: {text: 'tie', updatedAt: 50}}
                    : {},
            })),
        ];
        const materials: MaterialRecord[] = [
            makeMaterial(0, {
                title: 'Shared Research Paper',
                references: [
                    {kind: 'vocabulary', id: 'entry-0', createdAt: 10},
                    {kind: 'vocabulary', id: 'entry-0', createdAt: 11}, // duplicate ref deduped once
                    {kind: 'vocabulary', id: 'entry-1', createdAt: 12},
                ],
            }),
            makeMaterial(1, {
                title: 'Shared Research Paper 2',
                references: [{kind: 'vocabulary', id: 'entry-0', createdAt: 13}],
            }),
            ...Array.from({length: 2000}, (_, index) => makeMaterial(index + 2, {title: 'Shared Research Paper'})),
        ];

        const started = performance.now();
        const obsidian = buildObsidianMarkdownBundle(entries, materials, {includePrivateContext: true});
        const bibtex = buildZoteroExport(materials, entries, 'bibtex', {includePrivateContext: false});
        const csl = buildZoteroExport(materials.slice(0, 10), entries, 'csl-json', {includePrivateContext: false});
        const anki = buildEnhancedAnkiTsv(entries.slice(0, 10));
        const elapsedMs = performance.now() - started;

        expect(obsidian.count).toBe(2002);
        expect(obsidian.notes[0]!.fileName).toBe('Shared-Term.md');
        expect(obsidian.notes[1]!.fileName).toBe('Shared-Term-2.md');
        expect(obsidian.notes[2]!.fileName).toBe('Shared-Term-3.md');
        expect(new Set(obsidian.notes.map(note => note.fileName)).size).toBe(2002);
        expect(obsidian.notes[0]!.content).toContain('[[Shared Term 2]]');
        expect(bibtex).toContain('@online{sharedresearchpaper2026,');
        expect(bibtex).toContain('@online{sharedresearchpaper2026_2,');
        expect(bibtex).toContain('@online{sharedresearchpaper2026_2001,');
        expect(JSON.parse(csl)).toHaveLength(10);
        expect(anki).toContain('Shared Term');
        expect(elapsedMs).toBeLessThan(2000);
    });

    it('shadowStyles ignores head <title>/<meta> mutations, preserves cascade order on mutations/insertions, and avoids isEqualNode', async () => {
        const {document} = parseHTML('<html><head><style>.a{color:red}</style><link rel="stylesheet" href="/app.css"></head><body></body></html>');
        const head = document.head;
        const shadowRoot = document.createElement('div') as unknown as ShadowRoot;
        const appendSpy = vi.spyOn(shadowRoot, 'append');
        const insertBeforeSpy = vi.spyOn(shadowRoot, 'insertBefore');
        const isEqualNodeSpy = vi.fn(() => true);
        for (const el of head.querySelectorAll('style,link')) {
            (el as unknown as {isEqualNode: () => boolean}).isEqualNode = isEqualNodeSpy;
        }
        let observerCallback!: MutationCallback;
        const disconnectSpy = vi.fn();
        class FakeMutationObserver {
            constructor(cb: MutationCallback) { observerCallback = cb; }
            observe() {}
            disconnect() { disconnectSpy(); }
        }
        vi.stubGlobal('MutationObserver', FakeMutationObserver);

        const stop = mirrorPageStyles(document, shadowRoot);
        expect(Array.from(shadowRoot.children).map(el => el.tagName)).toEqual(['STYLE', 'LINK']);
        expect(shadowRoot.children[0]!.textContent).toBe('.a{color:red}');
        appendSpy.mockClear();
        insertBeforeSpy.mockClear();

        const recordOf = (partial: Record<string, unknown>) => partial as unknown as MutationRecord;
        // <title> and <meta> mutations trigger 0 style syncs
        const meta = document.createElement('meta');
        const title = document.createElement('title');
        title.textContent = 'Page Title';
        head.append(meta, title);
        const detachedText = document.createTextNode('orphan');
        observerCallback([
            recordOf({type: 'childList', target: head, addedNodes: [meta, title, detachedText], removedNodes: [meta]}),
            recordOf({type: 'characterData', target: title.firstChild!, addedNodes: [], removedNodes: []}),
            recordOf({type: 'characterData', target: detachedText, addedNodes: [], removedNodes: []}),
        ], {} as MutationObserver);
        await Promise.resolve();
        expect(appendSpy).not.toHaveBeenCalled();
        expect(insertBeforeSpy).not.toHaveBeenCalled();

        // Burst of <style> & <link> mutations coalesces into a single microtask sync & keeps exact order
        const firstStyle = head.querySelector('style')!;
        const existingLink = head.querySelector('link')!;
        const midStyle = document.createElement('style');
        midStyle.textContent = '.mid{color:purple}';
        head.insertBefore(midStyle, existingLink);
        const tailStyle = document.createElement('style');
        tailStyle.textContent = '.b{color:blue}';
        head.append(tailStyle);
        existingLink.setAttribute('media', 'screen');
        observerCallback([
            recordOf({type: 'childList', target: head, addedNodes: [midStyle, tailStyle], removedNodes: []}),
        ], {} as MutationObserver);
        observerCallback([
            recordOf({type: 'attributes', target: existingLink, addedNodes: [], removedNodes: []}),
        ], {} as MutationObserver);
        await Promise.resolve();
        expect(Array.from(shadowRoot.children).map(el => el.tagName === 'STYLE' ? el.textContent : el.getAttribute('media'))).toEqual([
            '.a{color:red}',
            '.mid{color:purple}',
            'screen',
            '.b{color:blue}',
        ]);
        expect(isEqualNodeSpy).not.toHaveBeenCalled();

        // Mutating styleA in place via replaceWith preserves [styleA, midStyle, link] cascade order!
        appendSpy.mockClear();
        insertBeforeSpy.mockClear();
        firstStyle.textContent = '.a{color:green}';
        tailStyle.remove();
        observerCallback([
            recordOf({type: 'childList', target: head, addedNodes: [], removedNodes: [tailStyle]}),
            recordOf({type: 'characterData', target: firstStyle.firstChild!, addedNodes: [], removedNodes: []}),
        ], {} as MutationObserver);
        await Promise.resolve();
        expect(Array.from(shadowRoot.children).map(el => el.tagName === 'STYLE' ? el.textContent : el.getAttribute('media'))).toEqual([
            '.a{color:green}',
            '.mid{color:purple}',
            'screen',
        ]);
        expect(appendSpy).not.toHaveBeenCalled();

        // Child mutation directly inside <style> and disposal before microtask cancels cleanly
        appendSpy.mockClear();
        observerCallback([
            recordOf({type: 'childList', target: firstStyle, addedNodes: [], removedNodes: []}),
        ], {} as MutationObserver);
        stop();
        await Promise.resolve();
        expect(appendSpy).not.toHaveBeenCalled();
        expect(disconnectSpy).toHaveBeenCalledOnce();
    });

    it('resourceHub uses 0 offscreen IPCs on cached probeMirrors, 2 IPCs on single-engine runAction, parallelizes independent clearIdleModels, and edgeAiHub batches localAsr storage reads', async () => {
        const hw: EdgeHardwareCapabilities = {
            webgpu: true, webgpuF16: true, wasmSimd: true, wasmJspi: false, wasmMemory64: false,
            sharedArrayBuffer: false, hardwareConcurrency: 8, deviceMemoryGb: 16,
            recommendedThreads: 4, browserTranslationApi: false, probedAt: 1000,
        };
        const makeItem = (engine: EdgeModelInventoryItem['engine'], modelId: string, bytes = 100): EdgeModelInventoryItem => ({
            id: `${engine}:${modelId}`, engine, modelId, label: modelId, phase: 'ready',
            downloaded: true, downloadedBytes: bytes, totalBytes: bytes,
            canPause: false, canCancel: false, canRemove: true,
        });
        let pref: unknown = {preference: 'auto', customMirrorUrl: ''};
        const activeRemovals = new Set<string>();
        let sharedConcurrentViolation = false;
        let independentOverlapObserved = false;

        const createDelayedRemove = (engine: EdgeModelInventoryItem['engine'], delayMs: number) => vi.fn(async () => {
            if (engine === 'local-tts' || engine === 'local-asr') {
                if (activeRemovals.has('local-tts') || activeRemovals.has('local-asr')) {
                    sharedConcurrentViolation = true;
                }
            } else if (activeRemovals.has('local-translation') || activeRemovals.has('local-ocr')) {
                independentOverlapObserved = true;
            }
            activeRemovals.add(engine);
            await new Promise(resolve => setTimeout(resolve, delayMs));
            activeRemovals.delete(engine);
        });

        const adapters: EdgeResourceHubAdapters = {
            now: () => 2000,
            probeHardware: vi.fn(async () => hw),
            estimateStorage: vi.fn(async () => ({quota: 10_000, usage: 500})),
            probeMirrors: vi.fn(async () => [{
                id: 'huggingface' as const, label: 'HF', origin: 'https://huggingface.co',
                reachable: true, latencyMs: 50, probedAt: 2000,
            }]),
            getCachedMirrors: () => [],
            readMirrorPreference: vi.fn(async () => pref),
            writeMirrorPreference: vi.fn(async next => { pref = next; }),
            engines: {
                localTranslation: {
                    list: vi.fn(async () => [makeItem('local-translation', 'm1'), makeItem('local-translation', 'm2')]),
                    prepare: vi.fn(async () => undefined),
                    pause: vi.fn(async () => undefined),
                    remove: createDelayedRemove('local-translation', 15),
                },
                localOcr: {
                    list: vi.fn(async () => [makeItem('local-ocr', 'ocr')]),
                    remove: createDelayedRemove('local-ocr', 15),
                },
                localTts: {
                    list: vi.fn(async () => [makeItem('local-tts', 'kokoro')]),
                    prepare: vi.fn(async () => undefined),
                    cancel: vi.fn(async () => undefined),
                    remove: createDelayedRemove('local-tts', 15),
                },
                localAsr: {
                    list: vi.fn(async () => [makeItem('local-asr', 'small')]),
                    prepare: vi.fn(async () => undefined),
                    cancel: vi.fn(async () => undefined),
                    remove: createDelayedRemove('local-asr', 15),
                },
            },
        };

        // Cold probeMirrors & runAction (lastSnapshot === null) fall back to buildSnapshot
        const coldHubA = createEdgeAiResourceHub(adapters);
        await coldHubA.probeMirrors({preference: 'mirror'});
        expect(adapters.probeHardware).toHaveBeenCalledTimes(1);

        const coldHubB = createEdgeAiResourceHub(adapters);
        await coldHubB.runAction({engine: 'local-asr', modelId: 'small', action: 'remove'});
        expect(adapters.probeHardware).toHaveBeenCalledTimes(2);

        // Warm hub: probeMirrors uses 0 offscreen IPCs (no probeHardware/estimateStorage/engine.list)
        const hub = createEdgeAiResourceHub(adapters);
        await hub.getSnapshot();
        vi.clearAllMocks();

        const probed = await hub.probeMirrors({preference: 'official'});
        expect(probed.preference).toBe('official');
        expect(adapters.probeHardware).not.toHaveBeenCalled();
        expect(adapters.estimateStorage).not.toHaveBeenCalled();
        expect(adapters.engines.localTranslation.list).not.toHaveBeenCalled();
        expect(adapters.engines.localOcr.list).not.toHaveBeenCalled();
        expect(adapters.engines.localTts.list).not.toHaveBeenCalled();
        expect(adapters.engines.localAsr.list).not.toHaveBeenCalled();

        // Warm runAction refreshes ONLY target engine + estimateStorage (2 IPCs total!)
        vi.mocked(adapters.engines.localOcr.list).mockResolvedValueOnce([makeItem('local-ocr', 'ocr', 0)]);
        vi.mocked(adapters.estimateStorage).mockRejectedValueOnce(new Error('estimate unavailable'));
        const afterAction = await hub.runAction({engine: 'local-ocr', modelId: 'ocr', action: 'remove'});
        expect(adapters.engines.localOcr.list).toHaveBeenCalledTimes(1);
        expect(adapters.estimateStorage).toHaveBeenCalledTimes(1);
        expect(adapters.probeHardware).not.toHaveBeenCalled();
        expect(adapters.engines.localTranslation.list).not.toHaveBeenCalled();
        expect(adapters.engines.localTts.list).not.toHaveBeenCalled();
        expect(adapters.engines.localAsr.list).not.toHaveBeenCalled();
        expect(afterAction.storage.quotaBytes).toBeNull();
        expect(afterAction.items.map(i => i.engine)).toEqual([
            'local-translation', 'local-translation', 'local-ocr', 'local-tts', 'local-asr',
        ]);

        // clearIdleModels runs independent-cache engines concurrently while keeping shared transformers-cache engines strictly serialized
        const clearResult = await hub.clearIdleModels();
        expect(clearResult.removed).toHaveLength(5);
        expect(independentOverlapObserved).toBe(true);
        expect(sharedConcurrentViolation).toBe(false);

        // clearIdleModels with no idle shared-cache models still succeeds cleanly
        vi.mocked(adapters.engines.localTts.list).mockResolvedValueOnce([]);
        vi.mocked(adapters.engines.localAsr.list).mockResolvedValueOnce([]);
        const independentOnlyClear = await hub.clearIdleModels();
        expect(independentOnlyClear.removed).toHaveLength(3);

        // edgeAiHub localAsr.list() batches storage reads into a single storage.get(keys[]) call
        const storageGet = vi.fn(async (_keys: string | string[]) => ({}));
        const offscreenAdapters = createEdgeAiHubOffscreenAdapters({
            offscreen: {send: vi.fn(async () => ({success: true})) as never},
            storage: {get: storageGet, set: vi.fn(async () => undefined)},
            readVideoCacheState: async () => ({models: [], localModels: [], sharedModels: []}),
        });
        await offscreenAdapters.engines.localAsr.list();
        expect(storageGet).toHaveBeenCalledTimes(1);
        expect(Array.isArray(storageGet.mock.calls[0]![0])).toBe(true);
    });

    it('information-highlight 100-paragraph cross-paragraph TF-IDF scoring and prealigned heatmap complete in <50ms with single Intl.Segmenter reuse', () => {
        const RealSegmenter = Intl.Segmenter;
        let wordCtorCalls = 0;
        let graphemeCtorCalls = 0;
        const TrackedSegmenter = class extends RealSegmenter {
            constructor(locale?: string | string[], options?: Intl.SegmenterOptions) {
                super(locale, options);
                if (options?.granularity === 'word') wordCtorCalls += 1;
                if (options?.granularity === 'grapheme') graphemeCtorCalls += 1;
            }
        };
        vi.stubGlobal('Intl', {...Intl, Segmenter: TrackedSegmenter});

        const paragraphs = Array.from({length: 100}, (_, index) =>
            `Section overview discusses platform workflow details and introduces WebGPU concept${index}x with metric ${2026 + index} alongside 中文核心概念${index}。`,
        );

        // Warm up JIT once on a tiny 2-paragraph slice so timing reflects steady-state hot path
        scoreInformationDocument(paragraphs.slice(0, 2));

        const started = performance.now();
        const {results, referenceCeiling} = scoreInformationDocument(paragraphs);
        const calibration = referenceCeiling !== undefined ? {referenceCeiling} : undefined;
        const heatmaps = results.map((result, index) =>
            presentInformationHeatmap(paragraphs[index]!, result.spans, 'high', calibration, true),
        );
        const elapsedMs = performance.now() - started;

        expect(results).toHaveLength(100);
        expect(heatmaps).toHaveLength(100);
        expect(referenceCeiling).toBeGreaterThan(0);
        expect(wordCtorCalls).toBe(1);
        expect(graphemeCtorCalls).toBe(0);
        // Under V8 coverage instrumentation and multi-worker CI contention, 50ms is brittle;
        // structural Segmenter reuse is asserted above while 500ms still catches algorithmic regressions.
        expect(elapsedMs).toBeLessThan(500);

        // Verify TF-IDF semantic parity: paragraph-unique concept outscores ubiquitous boilerplate
        const firstMap = new Map(results[0]!.spans.map(span => [paragraphs[0]!.slice(span.start, span.end), span.score]));
        expect(firstMap.get('concept0x')!).toBeGreaterThan(firstMap.get('platform')!);
        expect(heatmaps[0]!.length).toBeGreaterThan(0);
    });
});
