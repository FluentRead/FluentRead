import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    evictOffscreenActiveBitmaps,
    isFluentReadUiMutationRecord,
    releaseTranslatedSurfaceResources,
} from '@/src/features/image-translation/content/imageMemoryCache';
import {translateImageTexts} from '@/src/features/image-translation/background/imageTextTranslator';
import {translateImageTextsInExtension} from '@/src/features/image-translation/runtime/offscreen/offscreenImageIo';
import {compressMangaPage} from '@/src/features/image-translation/mangaPatchResult';
import {IMAGE_OCR_I18N_MESSAGES, translateImageOcrMessage} from '@/src/core/i18n/messages/image-ocr';
import {createImageRoutes} from '@/src/app/offscreen/routes/imageRoutes';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {
    allowUnchangedTranslationResult,
    attachTranslationBatchFailedSlotObserver,
    createTranslationProviderConfigSnapshot,
    getTranslationBatchFailedSlotObserver,
    markImageTextBatch,
    reportTranslationBatchFailedSlot,
} from '@/src/services/translation/requestSnapshot';
import type {TranslationCachePort, TranslationConfigSource, TranslationProviderRequest} from '@/src/services/translation/types';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('imageMemoryCache 位图释放、离屏预算淘汰与自有 UI 变更过滤', () => {
    it('释放孤立 Canvas 与 HTMLImageElement（含 blob URL 撤销），跳过仍在引用的表面', () => {
        releaseTranslatedSurfaceResources(null);
        releaseTranslatedSurfaceResources(undefined);

        const canvas = {tagName: 'CANVAS', width: 800, height: 600} as unknown as HTMLCanvasElement;
        releaseTranslatedSurfaceResources(canvas, {stillReferenced: true});
        expect(canvas.width).toBe(800);

        releaseTranslatedSurfaceResources(canvas);
        expect(canvas.width).toBe(0);
        expect(canvas.height).toBe(0);

        const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        const removeAttribute = vi.fn();
        const blobImg = {tagName: 'IMG', src: 'blob:https://example.com/123', removeAttribute} as unknown as HTMLImageElement;
        releaseTranslatedSurfaceResources(blobImg);
        expect(revokeSpy).toHaveBeenCalledWith('blob:https://example.com/123');
        expect(removeAttribute).toHaveBeenCalledWith('src');

        const plainImg = {tagName: 'IMG', src: 'data:image/png;base64,abc'} as unknown as HTMLImageElement;
        releaseTranslatedSurfaceResources(plainImg);
        expect(plainImg.src).toBe('');

        const emptyImg = {tagName: 'IMG', src: 123} as unknown as HTMLImageElement;
        releaseTranslatedSurfaceResources(emptyImg);
        expect(emptyImg.src).toBe('');

        const bareImg = {tagName: 'IMG'} as unknown as HTMLImageElement;
        releaseTranslatedSurfaceResources(bareImg);
        expect('src' in bareImg).toBe(false);
    });

    it('在总像素超预算时仅按 FIFO 淘汰离屏（visible === false）译图', () => {
        const makeSurface = (px: number) => ({tagName: 'CANVAS', width: px, height: 1}) as unknown as HTMLCanvasElement;
        const evicted: string[] = [];
        const entries = [
            {id: 'empty', translatedImage: null, visible: false},
            {id: 'visible-1', translatedImage: makeSurface(600), visible: true},
            {id: 'offscreen-1', translatedImage: makeSurface(500), visible: false},
            {id: 'offscreen-2', translatedImage: makeSurface(500), visible: false},
        ];

        // 预算充足时不淘汰
        expect(evictOffscreenActiveBitmaps(entries, s => (s as HTMLCanvasElement).width, e => evicted.push(e.id), 2000)).toBe(0);
        // 预算不足时先淘汰 offscreen-1，达到预算后停止，不淘汰 visible-1 或 offscreen-2
        expect(evictOffscreenActiveBitmaps(entries, s => (s as HTMLCanvasElement).width, e => evicted.push(e.id), 1200)).toBe(1);
        expect(evicted).toEqual(['offscreen-1']);
        // 非法预算自动回落默认 24MP 上限
        expect(evictOffscreenActiveBitmaps(entries, s => (s as HTMLCanvasElement).width, () => undefined, -1)).toBe(0);
    });

    it('准确识别扩展自有 UI 节点内的 DOM 变更并在宿主篡改 DOM 方法时保守返回 false', () => {
        expect(isFluentReadUiMutationRecord({target: {nodeType: 3}} as unknown as MutationRecord)).toBe(false);
        expect(isFluentReadUiMutationRecord({target: {nodeType: 1, dataset: {fluentReadUi: 'overlay'}}} as unknown as MutationRecord)).toBe(true);
        expect(isFluentReadUiMutationRecord({target: {nodeType: 1, dataset: {}, closest: () => ({})}} as unknown as MutationRecord)).toBe(true);
        expect(isFluentReadUiMutationRecord({target: {nodeType: 1, dataset: {}, closest: () => null}} as unknown as MutationRecord)).toBe(false);
        expect(isFluentReadUiMutationRecord({
            target: {nodeType: 1, dataset: {}, closest: () => { throw new Error('tampered'); }},
        } as unknown as MutationRecord)).toBe(false);

        const uiEl = {nodeType: 1, dataset: {fluentReadUi: 'hybrid-image-compositor'}};
        const hostEl = {nodeType: 1, dataset: {}};
        const textNode = {nodeType: 3};
        const tamperedChild = {nodeType: 1, get dataset() { throw new Error('tampered-child'); }};
        const childTarget = {nodeType: 1, dataset: {}, closest: () => null};
        expect(isFluentReadUiMutationRecord({type: 'childList', target: childTarget, addedNodes: [uiEl], removedNodes: []} as unknown as MutationRecord)).toBe(true);
        expect(isFluentReadUiMutationRecord({type: 'childList', target: childTarget, addedNodes: [], removedNodes: [uiEl]} as unknown as MutationRecord)).toBe(true);
        expect(isFluentReadUiMutationRecord({type: 'childList', target: childTarget, addedNodes: [uiEl, hostEl], removedNodes: []} as unknown as MutationRecord)).toBe(false);
        expect(isFluentReadUiMutationRecord({type: 'childList', target: childTarget, addedNodes: [uiEl], removedNodes: [hostEl]} as unknown as MutationRecord)).toBe(false);
        expect(isFluentReadUiMutationRecord({type: 'childList', target: childTarget, addedNodes: [], removedNodes: []} as unknown as MutationRecord)).toBe(false);
        expect(isFluentReadUiMutationRecord({type: 'childList', target: childTarget, addedNodes: [textNode], removedNodes: []} as unknown as MutationRecord)).toBe(false);
        expect(isFluentReadUiMutationRecord({type: 'childList', target: childTarget, addedNodes: [tamperedChild], removedNodes: []} as unknown as MutationRecord)).toBe(false);
        expect(isFluentReadUiMutationRecord({type: 'childList', target: {nodeType: 3}} as unknown as MutationRecord)).toBe(false);
    });
});

describe('imageTextTranslator 单段部分失败隔离（allowPartialFailure）', () => {
    it('开启 allowPartialFailure 时保留成功段与失败段原文并汇报 failedRegions', async () => {
        const controller = new AbortController();
        const result = await translateImageTexts(
            ['First line text', 'Second line text', 'Third line text'],
            'Test Page',
            {
                getTranslationService: () => 'custom',
                supportsBatchTranslation: () => false,
                translateTexts: async req => {
                    if (req.origin === 'Second line text') throw new Error('rate limit');
                    return `译:${req.origin}`;
                },
            },
            {requestId: 'req-partial', timeoutMs: 30_000, signal: controller.signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );

        expect(result.translations).toEqual(['译:First line text', 'Second line text', '译:Third line text']);
        expect(result.failedRegions).toEqual([{index: 1, error: 'rate limit'}]);
    });

    it('开启 allowPartialFailure 但所有区域均失败时仍抛出首个区域错误', async () => {
        const controller = new AbortController();
        await expect(translateImageTexts(
            ['Line one text', 'Line two text'],
            'Test Page',
            {
                getTranslationService: () => 'custom',
                supportsBatchTranslation: () => false,
                translateTexts: async () => { throw new Error('provider down'); },
            },
            {requestId: 'req-all-fail', timeoutMs: 30_000, signal: controller.signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        )).rejects.toThrow('图片第 1 段文字翻译失败：provider down');
    });

    it('offscreenImageIo 多段图片文字请求自动携带 allowPartialFailure，单段省略，并校验去重解析 failedRegions', async () => {
        const sent: unknown[] = [];
        vi.stubGlobal('chrome', {
            runtime: {
                lastError: undefined,
                sendMessage: (message: unknown, callback: (response: unknown) => void) => {
                    sent.push(message);
                    const texts = (message as {texts: string[]}).texts;
                    if ((message as {requestId?: string}).requestId === 'req-partial-parse') {
                        callback({
                            success: true,
                            translations: texts.map((t, i) => (i === 1 ? t : `译:${t}`)),
                            failedRegions: [
                                {index: 1, error: 'rate limit'},
                                {index: 1, error: 'dup'},
                                {index: -1, error: 'neg'},
                                {index: 99, error: 'oob'},
                                {index: 'bad'},
                                null,
                            ],
                        });
                        return;
                    }
                    if ((message as {requestId?: string}).requestId === 'req-empty-failed') {
                        callback({
                            success: true,
                            translations: texts.map(t => `译:${t}`),
                            failedRegions: [{index: -1}, null],
                        });
                        return;
                    }
                    callback({success: true, translations: texts.map(t => `译:${t}`)});
                },
            },
        });
        try {
            await translateImageTextsInExtension(['Solo line'], 'Page', 'req-solo');
            await translateImageTextsInExtension(['Line one', 'Line two'], 'Page', 'req-multi');
            expect(sent[0]).not.toHaveProperty('allowPartialFailure');
            expect(sent[1]).toMatchObject({allowPartialFailure: true});

            const parsed = await translateImageTextsInExtension(['Line one', 'Line two', 'Line three'], 'Page', 'req-partial-parse');
            expect(parsed).toEqual({
                translations: ['译:Line one', 'Line two', '译:Line three'],
                targetLanguage: undefined,
                failedRegionIndexes: [1],
            });

            const emptyFailed = await translateImageTextsInExtension(['Line one', 'Line two'], 'Page', 'req-empty-failed');
            expect(emptyFailed).toEqual({
                translations: ['译:Line one', '译:Line two'],
                targetLanguage: undefined,
            });
            expect('failedRegionIndexes' in emptyFailed).toBe(false);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('单段可恢复错误在预算充足时退避重试一次（支持单段与多段），致命错误/低预算/取消跳过重试并覆盖重复原文映射', async () => {
        vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
        try {
            // 1. 多段单次瞬态失败 -> 350ms 后重试成功，不记录 failedRegions
            let multiAttempts = 0;
            const multiPromise = translateImageTexts(
                ['First line text', 'Flaky line text'],
                'Page',
                {
                    getTranslationService: () => 'custom',
                    supportsBatchTranslation: () => false,
                    translateTexts: async req => {
                        if (req.origin === 'Flaky line text' && ++multiAttempts === 1) throw new Error('temporary 503');
                        return `译:${req.origin}`;
                    },
                },
                {requestId: 'req-retry-multi-ok', timeoutMs: 30_000, signal: new AbortController().signal},
                {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
            );
            await vi.advanceTimersByTimeAsync(350);
            await expect(multiPromise).resolves.toEqual({
                translations: ['译:First line text', '译:Flaky line text'],
            });
            expect(multiAttempts).toBe(2);

            // 2. 单段调用瞬态失败 -> 350ms 后重试成功；重试仍失败则抛错
            let soloAttempts = 0;
            const soloOkPromise = translateImageTexts(
                ['Only line text'],
                'Page',
                {
                    getTranslationService: () => 'custom',
                    supportsBatchTranslation: () => false,
                    translateTexts: async req => {
                        if (++soloAttempts === 1) throw new Error('transient glitch');
                        return `译:${req.origin}`;
                    },
                },
                {requestId: 'req-retry-solo-ok', timeoutMs: 30_000, signal: new AbortController().signal},
                {type: 'fluentReadImageTranslateTexts'},
            );
            await vi.advanceTimersByTimeAsync(350);
            await expect(soloOkPromise).resolves.toEqual({translations: ['译:Only line text']});
            expect(soloAttempts).toBe(2);

            let soloFailAttempts = 0;
            const soloFailPromise = translateImageTexts(
                ['Only failing line'],
                'Page',
                {
                    getTranslationService: () => 'custom',
                    supportsBatchTranslation: () => false,
                    translateTexts: async () => {
                        soloFailAttempts += 1;
                        throw new Error('still down');
                    },
                },
                {requestId: 'req-retry-solo-fail', timeoutMs: 30_000, signal: new AbortController().signal},
                {type: 'fluentReadImageTranslateTexts'},
            );
            const soloFailAssertion = expect(soloFailPromise).rejects.toThrow('图片第 1 段文字翻译失败：still down');
            await vi.advanceTimersByTimeAsync(350);
            await soloFailAssertion;
            expect(soloFailAttempts).toBe(2);

            // 3. 致命状态码（403）与 retryable: false 不重试；非有序模式重复原文两处均记入 failedRegions
            const noRetryCalls: string[] = [];
            const noRetryResult = await translateImageTexts(
                ['Repeated failure', 'Good segment', 'Repeated failure', 'Non retryable segment'],
                'Page',
                {
                    getTranslationService: () => 'custom',
                    supportsBatchTranslation: () => false,
                    translateTexts: async req => {
                        noRetryCalls.push(String(req.origin));
                        if (req.origin === 'Repeated failure') throw Object.assign(new Error('forbidden'), {statusCode: 403});
                        if (req.origin === 'Non retryable segment') throw Object.assign(new Error('non-retryable'), {retryable: false});
                        return `译:${req.origin}`;
                    },
                },
                {requestId: 'req-no-retry-fatal', timeoutMs: 30_000, signal: new AbortController().signal},
                {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
            );
            expect(noRetryCalls).toHaveLength(3);
            expect(noRetryResult.translations).toEqual([
                'Repeated failure', '译:Good segment', 'Repeated failure', 'Non retryable segment',
            ]);
            expect(noRetryResult.failedRegions).toEqual([
                {index: 0, error: 'forbidden'},
                {index: 2, error: 'forbidden'},
                {index: 3, error: 'non-retryable'},
            ]);

            // 4. 剩余预算 <= 350 + 500ms 时跳过重试
            const lowBudgetTranslate = vi.fn(async () => { throw new Error('slow upstream'); });
            await expect(translateImageTexts(
                ['Low budget line'],
                'Page',
                {
                    getTranslationService: () => 'custom',
                    supportsBatchTranslation: () => false,
                    now: () => 0,
                    translateTexts: lowBudgetTranslate,
                },
                {requestId: 'req-low-budget', timeoutMs: 850, signal: new AbortController().signal},
                {type: 'fluentReadImageTranslateTexts'},
            )).rejects.toThrow('图片第 1 段文字翻译失败：slow upstream');
            expect(lowBudgetTranslate).toHaveBeenCalledOnce();

            // 5. 退避等待期间收到取消立即终止且不留残留计时器
            const abortCtrl = new AbortController();
            const abortTranslate = vi.fn(async () => { throw new Error('transient'); });
            const abortPromise = translateImageTexts(
                ['Abort during backoff'],
                'Page',
                {
                    getTranslationService: () => 'custom',
                    supportsBatchTranslation: () => false,
                    translateTexts: abortTranslate,
                },
                {requestId: 'req-backoff-abort', timeoutMs: 30_000, signal: abortCtrl.signal},
                {type: 'fluentReadImageTranslateTexts'},
            );
            const abortAssertion = expect(abortPromise).rejects.toMatchObject({name: 'AbortError'});
            await Promise.resolve();
            await Promise.resolve();
            abortCtrl.abort();
            await abortAssertion;
            expect(abortTranslate).toHaveBeenCalledOnce();
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('freeTranslation 失败回退槽经 broker 上报 imageTextTranslator 且不污染持久缓存（含 userscript 门控与共享 pending）', async () => {
        // 1. requestSnapshot userscript 门控验证
        const observedDirect: Array<{index: number; error: string}> = [];
        const probeMsg = attachTranslationBatchFailedSlotObserver({}, slot => observedDirect.push(slot));
        expect(getTranslationBatchFailedSlotObserver(probeMsg)).toBeTypeOf('function');
        reportTranslationBatchFailedSlot(probeMsg, {index: 0, error: 'chrome-err'});
        expect(observedDirect).toEqual([{index: 0, error: 'chrome-err'}]);
        reportTranslationBatchFailedSlot({}, {index: 1, error: 'ignored'});
        vi.stubEnv('BROWSER', 'userscript');
        try {
            expect(getTranslationBatchFailedSlotObserver(probeMsg)).toBeUndefined();
            reportTranslationBatchFailedSlot(probeMsg, {index: 2, error: 'userscript-ignored'});
            expect(observedDirect).toEqual([{index: 0, error: 'chrome-err'}]);
        } finally {
            vi.unstubAllEnvs();
        }

        // 2. 真实 broker + freeTranslation 模拟：部分缓存命中 + 失败回退槽不入缓存 + 重复原文回传全部索引
        const store = new Map<string, string>();
        const cache: TranslationCachePort = {
            get: vi.fn(async (key: string) => store.get(key) ?? null),
            getMany: vi.fn(async (keys: readonly string[]) => keys.map(k => store.get(k) ?? null)),
            set: vi.fn(async (key: string, value: string) => { store.set(key, value); return true; }),
            setMany: vi.fn(async (entries: readonly {key: string; value: string}[]) => {
                entries.forEach(({key, value}) => store.set(key, value));
                return entries.length;
            }),
            clear: vi.fn(async () => { store.clear(); }),
            cleanup: vi.fn(async () => undefined),
        };
        const config: TranslationConfigSource = {
            service: 'freeTranslation',
            from: 'en',
            to: 'zh-Hans',
            useCache: true,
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
        };
        let failSecondSlot = true;
        const providerCalls: string[][] = [];
        const freeProvider = vi.fn(async (req: TranslationProviderRequest) => {
            const batch = req.origin as string[];
            providerCalls.push([...batch]);
            return batch.map((text, index) => {
                if (failSecondSlot && (text === 'Broken slot text' || text === 'Fresh broken text')) {
                    reportTranslationBatchFailedSlot(req, {index, error: 'free pool exhausted'});
                    return text;
                }
                return `译:${text}`;
            });
        });
        const broker = createTranslationBroker({
            ready: Promise.resolve(),
            getConfig: () => createTranslationProviderConfigSnapshot(config),
            providers: {freeTranslation: freeProvider},
            cache,
            serviceTypes: {
                machine: new Set(['freeTranslation']),
                isAI: () => false,
                isAiSdk: () => false,
                isUseAIContext: () => false,
            },
            endpointResolver: {
                resolveOpenAICompatibleEndpoint: () => ({endpoint: ''}),
                aiSdkTransportProfile: 'test',
            },
            promptBuilder: {
                buildPageSummaryPrompt: s => s,
                buildPageSummarySystemPrompt: () => '',
            },
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: () => ({sourceLanguage: 'en', targetLanguage: 'zh-Hans'}),
            resolveConfiguredModel: () => '',
            buildTranslationCacheKey: identity => JSON.stringify(identity),
            logger: {warn: vi.fn()},
        });

        // 预热第 0 项缓存
        await broker.translateWithCache(allowUnchangedTranslationResult(markImageTextBatch({
            origin: ['Cached slot text'],
            serviceOverride: 'freeTranslation',
            useCache: true,
        })));
        providerCalls.length = 0;

        // 首次翻译：Cached 命中缓存，Healthy 成功并写入缓存，Broken（出现两次）失败且不写缓存
        const first = await translateImageTexts(
            ['Cached slot text', 'Healthy slot text', 'Broken slot text', 'Broken slot text'],
            'Page',
            {
                getTranslationService: () => 'freeTranslation',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: request => broker.translateWithCache(request),
            },
            {requestId: 'req-free-broker-1', timeoutMs: 30_000, signal: new AbortController().signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(first.translations).toEqual([
            '译:Cached slot text',
            '译:Healthy slot text',
            'Broken slot text',
            'Broken slot text',
        ]);
        expect(first.failedRegions).toEqual([
            {index: 2, error: 'free pool exhausted'},
            {index: 3, error: 'free pool exhausted'},
        ]);
        expect(providerCalls).toEqual([['Healthy slot text', 'Broken slot text']]);
        expect([...store.values()]).toEqual(['译:Cached slot text', '译:Healthy slot text']);

        // 再次翻译：Cached 和 Healthy 均命中缓存，仅 Broken 重新请求上游并成功
        failSecondSlot = false;
        providerCalls.length = 0;
        const second = await translateImageTexts(
            ['Cached slot text', 'Healthy slot text', 'Broken slot text'],
            'Page',
            {
                getTranslationService: () => 'freeTranslation',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: request => broker.translateWithCache(request),
            },
            {requestId: 'req-free-broker-2', timeoutMs: 30_000, signal: new AbortController().signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(second.translations).toEqual([
            '译:Cached slot text',
            '译:Healthy slot text',
            '译:Broken slot text',
        ]);
        expect(second.failedRegions).toBeUndefined();
        expect(providerCalls).toEqual([['Broken slot text']]);

        // useCache: false 路径（覆盖 recoveryPipeline 空行与重复行映射 + 全成功分支）
        failSecondSlot = true;
        const noCacheFailed: Array<{index: number; error: string}> = [];
        const noCacheResult = await broker.translateWithCache(
            attachTranslationBatchFailedSlotObserver(
                allowUnchangedTranslationResult(markImageTextBatch({
                    origin: ['', 'Healthy no-cache', 'Broken slot text', 'Broken slot text'],
                    serviceOverride: 'freeTranslation',
                    useCache: false,
                })),
                slot => noCacheFailed.push(slot),
            ),
        );
        expect(noCacheResult).toEqual(['', '译:Healthy no-cache', 'Broken slot text', 'Broken slot text']);
        expect(noCacheFailed).toEqual([
            {index: 2, error: 'free pool exhausted'},
            {index: 3, error: 'free pool exhausted'},
        ]);

        // 无观察器调用 + useCache: true 仍不缓存失败槽；全成功无缓存路径不写 failedBatchSlots
        const storeCountBefore = store.size;
        const unobserved = await broker.translateWithCache(allowUnchangedTranslationResult(markImageTextBatch({
            origin: ['Fresh ok text', 'Fresh broken text'],
            serviceOverride: 'freeTranslation',
            useCache: true,
        })));
        expect(unobserved).toEqual(['译:Fresh ok text', 'Fresh broken text']);
        expect(store.size).toBe(storeCountBefore + 1);

        failSecondSlot = false;
        const noCacheAllOk: Array<{index: number; error: string}> = [];
        await expect(broker.translateWithCache(
            attachTranslationBatchFailedSlotObserver(
                allowUnchangedTranslationResult(markImageTextBatch({
                    origin: ['All ok one', 'All ok two'],
                    serviceOverride: 'freeTranslation',
                    useCache: false,
                })),
                slot => noCacheAllOk.push(slot),
            ),
        )).resolves.toEqual(['译:All ok one', '译:All ok two']);
        expect(noCacheAllOk).toEqual([]);

        // 并发共享 pendingBatches 时两个等待者的失败槽观察器均收到通知
        let releaseShared!: () => void;
        const sharedGate = new Promise<void>(resolve => { releaseShared = resolve; });
        freeProvider.mockImplementationOnce(async (req: TranslationProviderRequest) => {
            await sharedGate;
            const batch = req.origin as string[];
            reportTranslationBatchFailedSlot(req, {index: 1, error: 'shared failure'});
            return [`译:${batch[0]}`, batch[1]!];
        });
        const sharedObservedA: Array<{index: number; error: string}> = [];
        const sharedObservedB: Array<{index: number; error: string}> = [];
        const sharedReqA = broker.translateWithCache(
            attachTranslationBatchFailedSlotObserver(
                allowUnchangedTranslationResult(markImageTextBatch({
                    origin: ['Shared ok', 'Shared fail'],
                    serviceOverride: 'freeTranslation',
                    useCache: true,
                })),
                slot => sharedObservedA.push(slot),
            ),
        );
        const sharedReqB = broker.translateWithCache(
            attachTranslationBatchFailedSlotObserver(
                allowUnchangedTranslationResult(markImageTextBatch({
                    origin: ['Shared ok', 'Shared fail'],
                    serviceOverride: 'freeTranslation',
                    useCache: true,
                })),
                slot => sharedObservedB.push(slot),
            ),
        );
        releaseShared();
        await expect(Promise.all([sharedReqA, sharedReqB])).resolves.toEqual([
            ['译:Shared ok', 'Shared fail'],
            ['译:Shared ok', 'Shared fail'],
        ]);
        expect(sharedObservedA).toEqual([{index: 1, error: 'shared failure'}]);
        expect(sharedObservedB).toEqual([{index: 1, error: 'shared failure'}]);

        // compressMangaPage 保留 line.translationFailed 标记
        const compressed = compressMangaPage(
            {width: 100, height: 100, patches: []},
            [{
                text: 'Broken bubble',
                sourceText: 'Broken bubble',
                bbox: {x0: 0, y0: 0, x1: 20, y1: 20},
                backgroundColor: 'transparent',
                translationFailed: true,
            }],
        );
        expect(compressed.lines[0]?.translationFailed).toBe(true);
    });

    it('Google 密集截图（>32 段）折叠重复独立槽位后失败恢复仍将全部原位置映射回 failedRegions', async () => {
        const texts = Array.from({length: 34}, (_, index) => (
            index === 1 || index === 33 ? 'Duplicate badge label' : `Unique caption ${index + 1}`
        ));
        const result = await translateImageTexts(
            texts,
            'Dense Screenshot',
            {
                getTranslationService: () => 'google',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin)) {
                        if (req.origin.length > 8) throw Object.assign(new Error('transient 503'), {statusCode: 503});
                        if (req.origin.includes('Duplicate badge label')) throw Object.assign(new Error('subchunk 503'), {statusCode: 503});
                        return req.origin.map(item => `译:${item}`);
                    }
                    if (req.origin === 'Duplicate badge label') throw Object.assign(new Error('forbidden label'), {statusCode: 403});
                    return `单:${req.origin}`;
                },
            },
            {requestId: 'req-google-compact-fail', timeoutMs: 30_000, signal: new AbortController().signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(result.translations[0]).toBe('单:Unique caption 1');
        expect(result.translations[1]).toBe('Duplicate badge label');
        expect(result.translations[33]).toBe('Duplicate badge label');
        expect(result.translations[32]).toBe('译:Unique caption 33');
        expect(result.failedRegions).toEqual([
            {index: 1, error: 'forbidden label'},
            {index: 33, error: 'forbidden label'},
        ]);
    });

    it('原生批量翻译（微软等）小批失败时回退单段隔离并保留成功段，全败仍抛出首错', async () => {
        const controller = new AbortController();
        const result = await translateImageTexts(
            ['Alpha text', 'Beta text', 'Gamma text'],
            'Test Page',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin)) throw Object.assign(new Error('HTTP 503'), {statusCode: 503});
                    if (req.origin === 'Beta text') throw new Error('single glitch');
                    return `译:${req.origin}`;
                },
            },
            {requestId: 'req-ms-small', timeoutMs: 30_000, signal: controller.signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(result.translations).toEqual(['译:Alpha text', 'Beta text', '译:Gamma text']);
        expect(result.failedRegions).toEqual([{index: 1, error: 'single glitch'}]);

        await expect(translateImageTexts(
            ['Alpha text', 'Beta text'],
            'Test Page',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async () => { throw new Error('ms down'); },
            },
            {requestId: 'req-ms-small-fail', timeoutMs: 30_000, signal: controller.signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        )).rejects.toThrow('图片文字批量翻译失败：ms down');
    });

    it('原生批量翻译大批（>8段）失败时拆小子批并仅对失败子批隔离单段，支持 Google 标签槽切片与早停', async () => {
        const texts = Array.from({length: 18}, (_, index) => `Segment number ${index + 1} text`);
        const controller = new AbortController();
        const batchCalls: number[] = [];
        const result = await translateImageTexts(
            texts,
            'Benchmark',
            {
                getTranslationService: () => 'google',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin)) {
                        batchCalls.push(req.origin.length);
                        if (req.origin.length === 18) throw Object.assign(new Error('transient 503'), {statusCode: 503});
                        if (req.origin[0] === 'Segment number 9 text') return ['bad-shape'];
                        return req.origin.map(item => `译:${item}`);
                    }
                    if (req.origin === 'Segment number 10 text') throw new Error('poisoned line');
                    return `单:${req.origin}`;
                },
            },
            {requestId: 'req-large-native', timeoutMs: 30_000, signal: controller.signal},
            {type: 'fluentReadImageTranslateTexts', imageLabelSlots: [0, 1, 9, 10], allowPartialFailure: true},
        );
        expect(batchCalls).toEqual([18, 8, 8, 2]);
        expect(result.translations[0]).toBe('译:Segment number 1 text');
        expect(result.translations[8]).toBe('单:Segment number 9 text');
        expect(result.translations[9]).toBe('Segment number 10 text');
        expect(result.translations[17]).toBe('译:Segment number 18 text');
        expect(result.failedRegions).toEqual([{index: 9, error: 'poisoned line'}]);

        // 首子批与单段均全败时立刻早停，不再继续请求第 2、3 子批
        const deadBatchCalls: number[] = [];
        await expect(translateImageTexts(
            texts,
            'Benchmark',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin)) deadBatchCalls.push(req.origin.length);
                    throw new Error('service unreachable');
                },
            },
            {requestId: 'req-large-dead', timeoutMs: 30_000, signal: controller.signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        )).rejects.toThrow('图片文字批量翻译失败：service unreachable');
        expect(deadBatchCalls).toEqual([18, 8]);
    });

    it('原生批量翻译恢复遵守致命状态码、预算耗尽与取消边界', async () => {
        const texts = Array.from({length: 10}, (_, index) => `Item line ${index + 1} text`);
        const signal = new AbortController().signal;

        // 401/403 或本地模型错误属于致命错误，不触发拆分重试
        for (const fatal of [
            Object.assign(new Error('unauthorized'), {statusCode: 401}),
            Object.assign(new Error('forbidden'), {status: 403}),
            Object.assign(new Error('model missing'), {errorCode: 'notDownloaded'}),
        ]) {
            const translateTexts = vi.fn(async () => { throw fatal; });
            await expect(translateImageTexts(
                texts, 'Page',
                {getTranslationService: () => 'microsoft', supportsBatchTranslation: () => true, supportsNativeBatch: () => true, translateTexts},
                {requestId: 'req-fatal', timeoutMs: 30_000, signal},
                {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
            )).rejects.toThrow(fatal.message);
            expect(translateTexts).toHaveBeenCalledOnce();
        }

        // 子批 1 遇致命错误且无成功 -> 抛错；子批 1 成功后子批 2 遇致命错误 -> 保留子批 1 并回退子批 2 原文
        await expect(translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin) && req.origin.length === 10) throw new Error('transient');
                    throw Object.assign(new Error('forbidden sub'), {status: 403});
                },
            },
            {requestId: 'req-sub-fatal-0', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        )).rejects.toThrow('图片文字批量翻译失败：forbidden sub');

        const partialFatal = await translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin) && req.origin.length === 10) throw new Error('transient');
                    if (Array.isArray(req.origin) && req.origin.length === 8) return req.origin.map(item => `译:${item}`);
                    throw Object.assign(new Error('forbidden tail'), {statusCode: 403});
                },
            },
            {requestId: 'req-sub-fatal-keep', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(partialFatal.translations.slice(0, 8)).toEqual(texts.slice(0, 8).map(item => `译:${item}`));
        expect(partialFatal.translations.slice(8)).toEqual(texts.slice(8));
        expect(partialFatal.failedRegions).toHaveLength(2);

        // 预算耗尽：无成功抛错，已有成功保留已译子批并回退余项原文
        let nowTick = 0;
        await expect(translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                now: () => (nowTick++ < 2 ? 0 : 30_000),
                translateTexts: async () => { throw new Error('transient'); },
            },
            {requestId: 'req-sub-budget-0', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        )).rejects.toThrow('图片文字批量翻译失败：图片文字翻译总时间已耗尽');

        nowTick = 0;
        const partialBudget = await translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                now: () => (nowTick++ < 3 ? 0 : 30_000),
                translateTexts: async req => {
                    if (Array.isArray(req.origin) && req.origin.length === 10) throw new Error('transient');
                    return (req.origin as string[]).map(item => `译:${item}`);
                },
            },
            {requestId: 'req-sub-budget-keep', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(partialBudget.translations.slice(0, 8)).toEqual(texts.slice(0, 8).map(item => `译:${item}`));
        expect(partialBudget.translations.slice(8)).toEqual(texts.slice(8));

        // 恢复期间取消立即传播 AbortError
        const abortCtrl = new AbortController();
        await expect(translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'microsoft',
                supportsBatchTranslation: () => true,
                supportsNativeBatch: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin) && req.origin.length === 10) throw new Error('transient');
                    abortCtrl.abort();
                    throw new Error('aborted during sub');
                },
            },
            {requestId: 'req-sub-abort', timeoutMs: 30_000, signal: abortCtrl.signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        )).rejects.toMatchObject({name: 'AbortError'});
    });

    it('AI 多段翻译在 allowPartialFailure 下按批恢复并保留已译批次，首批全败早停', async () => {
        const texts = Array.from({length: 26}, (_, index) => `AI paragraph ${index + 1} text`);
        const signal = new AbortController().signal;

        // 第 1 批（24 段）成功，第 2 批（2 段）临时 503 -> 单段恢复 1 成功 1 失败
        const recovered = await translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'openai',
                supportsBatchTranslation: () => false,
                supportsAIMultiSegment: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin)) {
                        if (req.origin.length === 24) return req.origin.map(item => `译:${item}`);
                        throw Object.assign(new Error('HTTP 503'), {statusCode: 503});
                    }
                    if (req.origin === 'AI paragraph 26 text') throw new Error('rate limit');
                    return `单:${req.origin}`;
                },
            },
            {requestId: 'req-ai-partial', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(recovered.translations[0]).toBe('译:AI paragraph 1 text');
        expect(recovered.translations[24]).toBe('单:AI paragraph 25 text');
        expect(recovered.translations[25]).toBe('AI paragraph 26 text');
        expect(recovered.failedRegions).toEqual([{index: 25, error: 'rate limit'}]);

        // 第 1 批成功后第 2 批遇致命错误（401） -> 保留第 1 批译文并把第 2 批回退原文
        const keptAfterFatal = await translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'openai',
                supportsBatchTranslation: () => false,
                supportsAIMultiSegment: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin) && req.origin.length === 24) return req.origin.map(item => `译:${item}`);
                    throw Object.assign(new Error('quota exhausted'), {statusCode: 401});
                },
            },
            {requestId: 'req-ai-keep-fatal', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(keptAfterFatal.translations.slice(0, 24)).toEqual(texts.slice(0, 24).map(item => `译:${item}`));
        expect(keptAfterFatal.translations.slice(24)).toEqual(texts.slice(24));
        expect(keptAfterFatal.failedRegions).toHaveLength(2);

        // 第 1 批回退单段恢复且某段失败时，失败原文不得混入第 2 批 carry-over 术语表
        const chunkTexts = Array.from({length: 26}, (_, index) => index === 0 ? 'Settings Menu' : `AI paragraph ${index + 1} text`);
        const chunk2Discourses: string[] = [];
        const excluded = await translateImageTexts(
            chunkTexts, 'Page',
            {
                getTranslationService: () => 'openai',
                supportsBatchTranslation: () => false,
                supportsAIMultiSegment: () => true,
                isTextContextEnabled: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin)) {
                        if (req.origin.length === 24) throw Object.assign(new Error('HTTP 503'), {statusCode: 503});
                        chunk2Discourses.push(req.discourseContext ?? '');
                        return req.origin.map(item => `译:${item}`);
                    }
                    if (req.origin === 'Settings Menu') throw new Error('rate limit');
                    return `单:${req.origin}`;
                },
            },
            {requestId: 'req-ai-no-failed-carryover', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        );
        expect(excluded.translations[0]).toBe('Settings Menu');
        expect(excluded.failedRegions).toEqual([{index: 0, error: 'rate limit'}]);
        expect(chunk2Discourses[0] ?? '').not.toContain('Settings Menu');

        // 第 1 批与单段恢复均全败时早停，不再请求第 2 批
        const aiChunkSizes: number[] = [];
        await expect(translateImageTexts(
            texts, 'Page',
            {
                getTranslationService: () => 'openai',
                supportsBatchTranslation: () => false,
                supportsAIMultiSegment: () => true,
                translateTexts: async req => {
                    if (Array.isArray(req.origin)) aiChunkSizes.push(req.origin.length);
                    throw new Error('upstream down');
                },
            },
            {requestId: 'req-ai-all-fail', timeoutMs: 30_000, signal},
            {type: 'fluentReadImageTranslateTexts', allowPartialFailure: true},
        )).rejects.toThrow('图片文字批量翻译失败：upstream down');
        expect(aiChunkSizes).toEqual([24]);
    });
});

describe('模块化 image-ocr i18n 与 imageRoutes ocrEngine 路由契约', () => {
    it('全部 8 种官方语言包含一致且非空的键值，未知语言安全回退简体中文', () => {
        const locales = Object.keys(IMAGE_OCR_I18N_MESSAGES) as Array<keyof typeof IMAGE_OCR_I18N_MESSAGES>;
        expect(locales).toEqual(['zh-CN', 'zh-TW', 'en-US', 'es-ES', 'fr-FR', 'ja-JP', 'ko-KR', 'ru-RU']);
        const baseKeys = Object.keys(IMAGE_OCR_I18N_MESSAGES['zh-CN']).sort();
        for (const locale of locales) {
            expect(Object.keys(IMAGE_OCR_I18N_MESSAGES[locale]).sort()).toEqual(baseKeys);
            for (const key of baseKeys) {
                expect(translateImageOcrMessage(locale, key as keyof typeof IMAGE_OCR_I18N_MESSAGES['zh-CN']).trim().length).toBeGreaterThan(0);
            }
        }
        expect(translateImageOcrMessage(undefined, 'visionLlmBadge')).toBe(IMAGE_OCR_I18N_MESSAGES['zh-CN'].visionLlmBadge);
        expect(translateImageOcrMessage('unknown-locale', 'visionLlmBadge')).toBe(IMAGE_OCR_I18N_MESSAGES['zh-CN'].visionLlmBadge);
    });

    it('imageRoutes 接受 paddle/hybrid/vision 或省略 ocrEngine 并拒绝非法或过时枚举', async () => {
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,ok', lines: []}));
        const routes = createImageRoutes({
            fetchImage: vi.fn(),
            translateImage,
            translateArea: vi.fn(),
            downloadOcrLanguages: vi.fn(),
        } as never);

        const responses: unknown[] = [];
        for (const engine of ['paddle', 'hybrid', 'vision', undefined, 'auto', 'tesseract', 'invalid-engine']) {
            await new Promise<void>(resolve => {
                routes.FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN(
                    {image: 'data:image/png;base64,a', sourceLanguage: 'en', ...(engine === undefined ? {} : {ocrEngine: engine})},
                    {} as never,
                    response => { responses.push(response); resolve(); },
                );
            });
        }
        for (const accepted of responses.slice(0, 4)) {
            expect(accepted).toMatchObject({success: true});
        }
        for (const rejected of responses.slice(4)) {
            expect(rejected).toMatchObject({success: false, error: '图片识别方式无效'});
        }
    });
});
