import {describe, expect, it, vi} from 'vitest';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {createBrokerRecoveryPipeline} from '@/src/services/translation/broker/recoveryPipeline';
import {createDiscourseContext} from '@/src/services/translation/context/discourse';
import {isPriorityViewportBatch, takeTranslationBatch} from '@/src/features/document-translation/core/translationPolicies';
import {attachTranslationGlossaryContext, createTranslationProviderConfigSnapshot} from '@/src/services/translation/requestSnapshot';
import {NativeBatchResponseError} from '@/src/core/translation/nativeBatch';
import {PrivacyProtectionError} from '@/src/core/privacy/policy';
import type {TranslationBrokerDependencies, TranslationProviderRequest} from '@/src/services/translation/types';

function makeBrokerDeps(overrides: Partial<TranslationBrokerDependencies> = {}): TranslationBrokerDependencies {
    const config = createTranslationProviderConfigSnapshot({
        service: 'openai',
        from: 'en',
        to: 'zh-Hans',
        useCache: true,
        enableAIContext: true,
        model: {openai: 'gpt-4o-mini'},
        customModel: {},
        proxy: {},
        custom: '',
        deeplx: '',
        newApiUrl: '',
        minimaxBillingPlan: '',
        minimaxRegion: '',
        mimoBillingPlan: '',
        mimoRegion: '',
        azureOpenaiEndpoint: '',
        customBody: {},
        system_role: {},
        user_role: {},
        deepseekApiType: '',
        deepseekThinkingMode: '',
        token: {openai: 'sk-test'},
        secret: {},
        requireApiKey: {openai: true},
        youdaoAppKey: '',
        youdaoAppSecret: '',
        tencentSecretId: '',
        tencentSecretKey: '',
        serviceRequestLimits: {
            deepL: {enabled: true, limits: {maxConcurrentTranslations: 6, translationRequestsPerSecond: 100, translationRequestsPerMinute: 1000}},
        },
    });
    return {
        ready: Promise.resolve(),
        getConfig: () => config,
        providers: {openai: async () => '译文'},
        cache: {
            get: async () => null,
            getMany: async (keys) => keys.map(() => null),
            set: async () => true,
            setMany: async (entries) => entries.length,
            clear: async () => undefined,
            cleanup: async () => undefined,
        },
        serviceTypes: {
            machine: new Set(['deepL', 'google', 'microsoft']),
            isAI: (service) => service === 'openai',
            isAiSdk: (service) => service === 'openai',
            isUseAIContext: (service) => service === 'openai',
        },
        endpointResolver: {
            resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://api.example.com/v1/chat/completions'}),
            aiSdkTransportProfile: 'openai-v1',
        },
        promptBuilder: {
            buildPageSummaryPrompt: (ctx) => `Summarize: ${ctx}`,
            buildPageSummarySystemPrompt: () => 'Return concise summary.',
        },
        getMissingCredentialMessage: () => null,
        getTranslationLanguages: (override) => ({
            sourceLanguage: override?.sourceLanguage || 'en',
            targetLanguage: override?.targetLanguage || 'zh-Hans',
        }),
        resolveConfiguredModel: (selected, custom) => custom || selected || '',
        buildTranslationCacheKey: (identity) => JSON.stringify(identity),
        logger: {warn: vi.fn()},
        ...overrides,
    };
}

describe('Wave 1 streaming engine broker, recovery, discourse & policy invariants', () => {
    it('forwards explicit maxRetries through broker and warms documentBatch page summaries without blocking Batch 1', async () => {
        const seenRequests: TranslationProviderRequest[] = [];
        let resolveSummary!: (value: string) => void;
        let summaryCalls = 0;
        const warn = vi.fn();
        const broker = createTranslationBroker(makeBrokerDeps({
            logger: {warn},
            providers: {
                openai: async (request) => {
                    seenRequests.push(request);
                    if (request.summaryPrompt) {
                        summaryCalls += 1;
                        return new Promise<string>((resolve) => {
                            resolveSummary = resolve;
                        });
                    }
                    return Array.isArray(request.origin) ? ['第一段译文'] : '第一段译文';
                },
            },
        }));
        const longPageContext = `Document overview: ${'distributed consensus protocol '.repeat(16)}`;
        const makeDocRequest = (ctx = longPageContext) => attachTranslationGlossaryContext({
            origin: ['First paragraph text'],
            serviceOverride: 'openai',
            enableAIContext: true,
            documentBatch: true,
            pageContext: ctx,
            maxRetries: 0,
            useCache: false,
        }, {context: 'document'});

        // Batch 1 finishes immediately while summary promise is still pending
        await expect(broker.translateWithCache(makeDocRequest())).resolves.toEqual(['第一段译文']);
        expect(summaryCalls).toBe(1);
        const firstTranslate = seenRequests.find(req => !req.summaryPrompt)!;
        expect(firstTranslate.maxRetries).toBe(0);

        // Concurrent request while summary is pending does not spawn duplicate summary call
        await expect(broker.translateWithCache(makeDocRequest())).resolves.toEqual(['第一段译文']);
        expect(summaryCalls).toBe(1);

        // Resolve summary; subsequent batch reuses the cached summary immediately (0 extra summary calls)
        resolveSummary('Concise distributed systems overview.');
        await new Promise(resolve => setTimeout(resolve, 0));
        await expect(broker.translateWithCache(makeDocRequest())).resolves.toEqual(['第一段译文']);
        expect(summaryCalls).toBe(1);
        expect(seenRequests.at(-1)!.pageContext).toContain('Concise distributed systems overview.');

        // Eviction past 16 resolved entries + background rejection warning path
        let rejectNext!: (error: Error) => void;
        const warnBroker = createTranslationBroker(makeBrokerDeps({
            logger: {warn},
            providers: {
                openai: async (request) => {
                    if (request.summaryPrompt) {
                        if (request.summaryPrompt.includes('fail-ctx')) {
                            return new Promise<string>((_resolve, reject) => { rejectNext = reject; });
                        }
                        return `Summary for ${request.summaryPrompt.slice(-12)}`;
                    }
                    return Array.isArray(request.origin) ? ['译文'] : '译文';
                },
            },
        }));
        for (let i = 0; i < 17; i += 1) {
            await warnBroker.translateWithCache(makeDocRequest(`doc-${i} ${'overview '.repeat(40)}`));
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        await warnBroker.translateWithCache(makeDocRequest(`fail-ctx ${'privacy '.repeat(40)}`));
        rejectNext(new PrivacyProtectionError('PRIVACY_CONTENT_BLOCKED'));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(warn).toHaveBeenCalledWith('[FluentRead] background document summary failed:', expect.any(PrivacyProtectionError));

        // Cover useCache=true key branch + empty (unsummarized) summary branch
        const emptySummaryBroker = createTranslationBroker(makeBrokerDeps({
            logger: {warn},
            providers: {
                openai: async (request) => request.summaryPrompt ? '' : (Array.isArray(request.origin) ? ['译文'] : '译文'),
            },
        }));
        await emptySummaryBroker.translateWithCache({
            ...makeDocRequest(`empty-summary ${'context '.repeat(40)}`),
            useCache: true,
        });
        await new Promise(resolve => setTimeout(resolve, 0));
    });

    it('parallelizes native-batch structural fallback for documentBatch requests with concurrency capped at 4', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        const releases: Array<() => void> = [];
        const pipeline = createBrokerRecoveryPipeline({
            serviceTypes: {
                machine: new Set(['deepL']),
                isAI: () => false,
                isAiSdk: () => false,
                isUseAIContext: () => false,
            },
            now: () => 1_000,
            warn: vi.fn(),
            identity: {
                getEffectiveRequestModel: () => '',
                isPromptBasedAI: () => false,
                isAIContextEnabled: () => false,
            },
            quotaDigest: () => 'q',
            callProviderWithinDeadline: async (_exec, message) => {
                if (Array.isArray(message.origin)) throw new NativeBatchResponseError();
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                await new Promise<void>(resolve => releases.push(resolve));
                inFlight -= 1;
                return `译:${message.origin}`;
            },
        });
        const execution = {
            config: createTranslationProviderConfigSnapshot({
                service: 'deepL',
                from: 'en',
                to: 'zh-Hans',
                useCache: false,
                enableAIContext: false,
                model: {},
                customModel: {},
                proxy: {},
                custom: '',
                deeplx: '',
                newApiUrl: '',
                minimaxBillingPlan: '',
                minimaxRegion: '',
                mimoBillingPlan: '',
                mimoRegion: '',
                azureOpenaiEndpoint: '',
                customBody: {},
                system_role: {},
                user_role: {},
                deepseekApiType: '',
                deepseekThinkingMode: '',
                token: {},
                secret: {},
                requireApiKey: {},
                youdaoAppKey: '',
                youdaoAppSecret: '',
                tencentSecretId: '',
                tencentSecretKey: '',
                serviceRequestLimits: {
                    deepL: {enabled: true, limits: {maxConcurrentTranslations: 8, translationRequestsPerSecond: 100, translationRequestsPerMinute: 1000}},
                },
            }),
            service: 'deepL',
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            enableAIContext: false,
            nativeBatchEnabled: true,
            acceptUnchangedResult: false,
            subtitleContextEnabled: false,
            thinking: 'auto' as const,
            privateContext: undefined,
            trace: {cachedSegments: 0, shared: false, upstreamCalls: 0, upstreamMs: 0, routeAttempts: [], privacyActivityGeneration: 0},
        };
        const origins = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
        const promise = pipeline.callBatchProviderWithContextRecovery(
            execution,
            {origin: origins, documentBatch: true, requestTimeoutMs: 5_000},
            '',
            '',
            10_000,
        );
        await vi.waitFor(() => expect(releases).toHaveLength(4));
        expect(maxInFlight).toBe(4);
        releases.splice(0).forEach(release => release());
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        releases.splice(0).forEach(release => release());
        await expect(promise).resolves.toEqual(origins.map(o => `译:${o}`));

        // Also cover startWithoutPageContext=true branch on documentBatch fallback
        const noCtxPromise = pipeline.callBatchProviderWithContextRecovery(
            execution,
            {origin: ['Alpha', 'Beta'], documentBatch: true, requestTimeoutMs: 5_000},
            '',
            '',
            10_000,
            true,
        );
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        releases.splice(0).forEach(release => release());
        await expect(noCtxPromise).resolves.toEqual(['译:Alpha', '译:Beta']);
    });

    it('trims rolling discourse anchors to the last 2 sentences, orders confirmed terms deterministically, and exposes commitBlock', () => {
        const ctx = createDiscourseContext();
        const multiSentence = `First intro. Second detail. ${'Long filler context sentence. '.repeat(12)}Penultimate sentence. Final anchor sentence.`;
        const hugeLastSentence = `Intro. Middle. ${'x'.repeat(300)}.`;
        const blocks = [
            {id: '0', section: 'SecA', position: 'p0', source: 'Alpha means primary.'},
            {id: '1', section: 'SecA', position: 'p1', source: 'Beta means secondary.'},
            {id: '2', section: 'SecA', position: 'p2', source: multiSentence},
            {id: '3', section: 'SecA', position: 'p3', source: hugeLastSentence},
            {id: '4', section: 'SecA', position: 'p4', source: 'He checks Alpha and Beta.'},
        ];
        ctx.replace('mat', 'en:zh', blocks);
        expect(ctx.commitBlock('missing', 'src', 'dst')).toBe(false);
        expect(ctx.commitBlock('1', blocks[1]!.source, '贝塔表示次要。', true)).toBe(true);
        expect(ctx.commitBlock('0', blocks[0]!.source, '阿尔法表示主要。', true)).toBe(true);
        const ref = JSON.parse(ctx.prepare('4', [blocks[4]!.source]).context);
        // Stable confirmed entries sorted by block index (0 before 1), position moved to end
        expect(ref.evidence.slice(0, 2).map((item: {blockId: string}) => item.blockId)).toEqual(['0', '1']);
        expect(Object.keys(ref).at(-1)).toBe('position');
        const nearby2 = ref.evidence.find((item: {blockId: string}) => item.blockId === '2');
        expect(nearby2.source).toBe('Penultimate sentence. Final anchor sentence.');
        const nearby3 = ref.evidence.find((item: {blockId: string}) => item.blockId === '3');
        expect(nearby3.source.length).toBeLessThanOrEqual(240);

        // Exceed referenceCharacters with confirmed entries carrying translations + untranslated definitions
        const longCtx = createDiscourseContext();
        const longBlocks = Array.from({length: 5}, (_, index) => ({
            id: `c${index}`,
            section: 'LongSec',
            position: `p${index}`,
            source: `Term${index} ${'a'.repeat(470)}`,
        }));
        const defOnlyBlocks = Array.from({length: 3}, (_, index) => ({
            id: `d${index}`,
            section: 'LongSec',
            position: `dp${index}`,
            source: `Def${index} means ${'b'.repeat(470)}`,
        }));
        longBlocks.push(...defOnlyBlocks);
        longBlocks.push({id: 'target', section: 'LongSec', position: 'p5', source: 'Term0 Term1 Term2 Term3 Term4 Def0 Def1 Def2'});
        longCtx.replace('long-mat', 'en:zh', longBlocks);
        for (let i = 0; i < 5; i += 1) {
            expect(longCtx.commitBlock(`c${i}`, longBlocks[i]!.source, `译${i}${'汉'.repeat(470)}`, true)).toBe(true);
        }
        const longRef = JSON.parse(longCtx.prepare('target', [longBlocks.at(-1)!.source]).context);
        expect(longRef.evidence.length).toBeGreaterThan(0);

        // Untranslated-only definition overflow guarantees candidate.translation === undefined inside truncation loop
        const defCtx = createDiscourseContext();
        const defs = Array.from({length: 6}, (_, index) => ({
            id: `u${index}`,
            section: 'DefSec',
            position: `p${index}`,
            source: `Key${index} means ${'c'.repeat(460)}`,
        }));
        defs.push({id: 'use', section: 'DefSec', position: 'p6', source: 'Key0 Key1 Key2 Key3 Key4 Key5'});
        defCtx.replace('def-mat', 'en:zh', defs);
        const defRef = JSON.parse(defCtx.prepare('use', [defs.at(-1)!.source]).context);
        expect(defRef.evidence.every((item: {translation?: string}) => item.translation === undefined)).toBe(true);
        expect(defRef.evidence.length).toBeGreaterThan(0);
    });

    it('groups takeTranslationBatch by section and evaluates isPriorityViewportBatch for PDF and non-PDF snapshots', () => {
        const segs = [
            {id: 0, source: 'a', contextLabel: 'C1'},
            {id: 1, source: 'b', contextLabel: 'C1'},
            {id: 2, source: 'c', contextLabel: 'C2'},
        ];
        expect(takeTranslationBatch(segs, 0, 10, 1000, s => s.contextLabel!)).toEqual(segs.slice(0, 2));
        expect(takeTranslationBatch(segs, 0, 10, 1000)).toEqual(segs);
        const pageMap = new Map([[0, 0], [1, 1]]);
        expect(isPriorityViewportBatch(segs.slice(0, 1), null)).toBe(false);
        expect(isPriorityViewportBatch(segs.slice(0, 1), {start: NaN})).toBe(false);
        expect(isPriorityViewportBatch(segs.slice(0, 1), {pages: {map: pageMap}, start: 0})).toBe(true);
        expect(isPriorityViewportBatch(segs.slice(1, 2), {pages: {map: pageMap}, start: 0})).toBe(false);
        expect(isPriorityViewportBatch(segs.slice(0, 1), {pages: null, start: 0})).toBe(true);
        expect(isPriorityViewportBatch([{id: 20, source: 'z'}], {pages: null, start: 0})).toBe(false);
    });
});
