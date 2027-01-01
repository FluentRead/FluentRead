/**
 * @file tests/imageTranslationBackendAudit.test.ts
 * 回归验证图片翻译后台、云端视觉、文本编排、Referrer/Offscreen 适配与段落横向拼合的正确性与性能修复。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    createImageOperationRegistry,
    createImageTranslationBackgroundHandlers,
    IMAGE_CANCEL_MESSAGE_TYPE,
    IMAGE_OCR_DOWNLOAD_MESSAGE_TYPE,
    IMAGE_TRANSLATE_MESSAGE_TYPE,
    IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
    type ImageTranslationBackgroundDependencies,
} from '@/src/features/image-translation/background/handlers';
import {
    createImageMirrorStateSync,
    createImageTranslationOffscreenAdapter,
} from '@/src/features/image-translation/background/offscreenAdapter';
import {
    withFallbackImageReferrer,
    withImageReferrer,
    withPixivImageReferrer,
} from '@/src/features/image-translation/background/pixivImageReferrer';
import {createIndexedDbVisionCache} from '@/src/features/image-translation/background/visionOcrBridge';
import {
    buildVisionCacheKey,
    createUnifiedVisionEngine,
    DEFAULT_VISION_TIMEOUT_MS,
} from '@/src/features/image-translation/cloud/visionEngine';
import {
    extractVisionJsonPayload,
    parseVisionResponse,
} from '@/src/features/image-translation/cloud/visionParser';
import {
    buildVisionTranslatePrompt,
    normalizeAnchorBoxTo1000,
} from '@/src/features/image-translation/cloud/visionPrompt';
import {
    createStableTermTracker,
    extractStableTerms,
    truncateAtomicPromptText,
} from '@/src/features/image-translation/translation/imagePrompting';
import {groupImageParagraphs, type ImageTextRegion} from '@/src/features/image-translation/paragraphs';
import {EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY} from '@/src/core/edge-ai/types';
import type {GlossaryLibrary} from '@/src/core/glossary';
import type {OffscreenClient} from '@/src/platform/offscreen/client';
import {getTranslationGlossaryContext} from '@/src/services/translation/requestSnapshot';
import type {TranslationConfigSource, TranslationRequestMessage} from '@/src/services/translation/types';

function createVisionConfig(overrides: Partial<TranslationConfigSource> = {}): TranslationConfigSource {
    return {
        service: 'openai',
        from: 'auto',
        to: 'zh-Hans',
        useCache: true,
        enableAIContext: true,
        model: {openai: 'gpt-4.1-mini'},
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
        system_role: {openai: 'base'},
        user_role: {openai: 'base {{origin}}'},
        deepseekApiType: '',
        deepseekThinkingMode: '',
        privacyProtection: {enabled: false, mode: 'block', categories: []},
        privacyProtectionSecretTerms: [],
        ...overrides,
    };
}

function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('P0-1 & P1-5: Hybrid 防重复调用 Vision、同目标语不升级与回退超时预算', () => {
    it('Hybrid 初始 Vision 失败或空结果回退本地后不再二次调用 Vision，且同目标语 40+ 行不升级 hybrid-b', async () => {
        const translateWithVision = vi.fn<NonNullable<ImageTranslationBackgroundDependencies['translateWithVision']>>(async () => ({
            mode: 'translate' as const,
            service: 'openai',
            model: 'gpt-4.1-mini',
            cacheKey: 'k',
            cached: false,
            regions: [],
            droppedCount: 0,
        }));
        const denseLines = Array.from({length: 45}, (_, idx) => ({
            text: `行 ${idx}`,
            bbox: {x0: 10, y0: idx * 20, x1: 200, y1: idx * 20 + 16},
        }));
        const translateImage = vi.fn(async () => ({
            image: 'data:image/png;base64,local',
            lines: denseLines,
        }));
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            getWasmThreads: () => 1,
            isCrossOriginIsolated: () => false,
            translateWithVision,
            renderPreRecognizedImage: vi.fn(),
        });
        const translate = handlers.find(h => h.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!;

        // 1. 线程受限初始选 vision，空结果回退本地得到 45 行后不得二次调用 Vision
        const res = await translate.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: 'data:image/png;base64,abc',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
            timeoutMs: 180_000,
        });
        expect(res).toMatchObject({success: true, image: 'data:image/png;base64,local'});
        expect(translateWithVision).toHaveBeenCalledTimes(1);
        // Hybrid 可回退本地时，Vision 超时封顶为 DEFAULT_VISION_TIMEOUT_MS
        expect(translateWithVision.mock.calls[0]?.[1]).toMatchObject({
            timeoutMs: DEFAULT_VISION_TIMEOUT_MS,
        });

        // 2. 本地返回 same-target-language 的 45 行时，不触发 post-local hybrid-b 升级
        translateWithVision.mockClear();
        const coiHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(async () => ({
                image: '',
                imageUnchanged: true,
                unchangedReason: 'same-target-language',
                lines: denseLines,
            })),
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            getWasmThreads: () => 4,
            isCrossOriginIsolated: () => true,
            translateWithVision,
            renderPreRecognizedImage: vi.fn(),
        });
        const sameTargetRes = await coiHandlers.find(h => h.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: 'data:image/png;base64,zh',
            sourceLanguage: 'auto',
            ocrEngine: 'hybrid',
        });
        expect(sameTargetRes).toMatchObject({success: true, imageUnchanged: true, unchangedReason: 'same-target-language'});
        expect(translateWithVision).not.toHaveBeenCalled();

        // 3. 显式 vision 模式或本地不支持脚本（韩语）保留外层完整剩余预算，不强行截断为 30s
        translateWithVision.mockClear();
        await coiHandlers.find(h => h.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: 'data:image/png;base64,explicit',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
            timeoutMs: 90_000,
        });
        expect(translateWithVision.mock.calls[0]?.[1]).toMatchObject({timeoutMs: 90_000});

        translateWithVision.mockClear();
        await expect(coiHandlers.find(h => h.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: 'data:image/png;base64,ko',
            sourceLanguage: 'ko',
            ocrEngine: 'hybrid',
            timeoutMs: 95_000,
        })).rejects.toThrow('AI 视觉识图未返回可用区域');
        // 4. Pixiv 本地预取后，高线程 COI 环境下 post-local 低置信度触发 hybrid-b 时复用已缓存 fetchedImage，不重复 fetch
        const pixivFetch = vi.fn(async () => 'data:image/png;base64,pixiv-cached');
        const pixivVision = vi.fn(async () => ({
            mode: 'translate' as const,
            service: 'openai',
            model: 'gpt-4.1-mini',
            cacheKey: 'k-pixiv',
            cached: false,
            regions: [{bbox: [0, 0, 100, 50] as [number, number, number, number], source: 'Hi', translation: '嗨', role: 'body' as const, align: 'left' as const, skipRender: false}],
            droppedCount: 0,
        }));
        const pixivHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(async () => ({
                image: 'data:image/png;base64,local-low',
                ocrConfidence: 0.4,
                lines: [{text: 'Hi', bbox: {x0: 0, y0: 0, x1: 100, y1: 50}}],
            })),
            fetchImage: pixivFetch,
            assertImageSource: vi.fn(async () => undefined),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            getWasmThreads: () => 4,
            isCrossOriginIsolated: () => true,
            translateWithVision: pixivVision,
            renderPreRecognizedImage: vi.fn(async () => ({image: 'data:image/png;base64,vision-ok', lines: [{text: '嗨'}]})),
        });
        await expect(pixivHandlers.find(h => h.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: '',
            srcUrl: 'https://i.pximg.net/img-original/123_p0.jpg',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
        }, {sender: {tab: {id: 1}, frameId: 0, url: 'https://www.pixiv.net/artworks/123'}})).resolves.toMatchObject({
            success: true,
            ocrProvider: 'vision-llm',
            routingTier: 'hybrid-b',
        });
        expect(pixivFetch).toHaveBeenCalledTimes(1);
    });
});

describe('P0-2: operationRegistry recentlySettled 与重试清理 textOperationRegistry 预取消', () => {
    it('已结束任务的迟到取消不会污染同 ID 重试，并遵守 512 上限淘汰', async () => {
        const registry = createImageOperationRegistry('test');
        await expect(registry.run({requestId: 'r-settled'}, async () => 'ok-1')).resolves.toBe('ok-1');
        // 迟到取消命中 recentlySettled，不写入 cancelledBeforeStart
        expect(registry.cancel('r-settled')).toEqual({success: true, cancelled: false, requestId: 'r-settled'});
        await expect(registry.run({requestId: 'r-settled'}, async () => 'ok-2')).resolves.toBe('ok-2');

        // clearCancellation 可清除显式预取消
        registry.cancel('r-clear');
        registry.clearCancellation('r-clear');
        await expect(registry.run({requestId: 'r-clear'}, async () => 'cleared')).resolves.toBe('cleared');

        // 超过 512 个已结束 ID 时按 FIFO 淘汰旧记录
        for (let i = 0; i < 514; i++) {
            await registry.run({requestId: `settled-${i}`}, async () => i);
        }
        // 最早的 settled-0 已被淘汰，再次预取消将生效
        registry.cancel('settled-0');
        await expect(registry.run({requestId: 'settled-0'}, async () => 'never')).rejects.toMatchObject({name: 'AbortError'});
    });

    it('取消 OCR 阶段任务后以同 requestId 重试，不再被残留的 textOperationRegistry 预取消误杀', async () => {
        const firstGate = createDeferred<unknown>();
        let call = 0;
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(async (_img, _lang, _title, opts) => {
                call += 1;
                if (call === 1) return firstGate.promise;
                const textRes = await textHandler.handle({
                    type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
                    texts: ['Hello world'],
                    requestId: opts.requestId,
                });
                expect(textRes).toMatchObject({success: true, translations: ['译:Hello world']});
                return {image: 'data:image/png;base64,ok', lines: []};
            }),
            fetchImage: vi.fn(),
            translateTexts: vi.fn(async req => (Array.isArray(req.origin) ? req.origin.map((s: string) => `译:${s}`) : `译:${req.origin}`)),
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const translate = handlers.find(h => h.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!;
        const textHandler = handlers.find(h => h.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!;
        const cancelHandler = handlers.find(h => h.type === IMAGE_CANCEL_MESSAGE_TYPE)!;

        const first = translate.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'paddle',
            requestId: 'retry-same-id',
        });
        await Promise.resolve();
        await cancelHandler.handle({type: IMAGE_CANCEL_MESSAGE_TYPE, requestId: 'retry-same-id'});
        await expect(first).rejects.toMatchObject({name: 'AbortError'});
        firstGate.resolve({image: 'late', lines: []});

        await expect(translate.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'paddle',
            requestId: 'retry-same-id',
        })).resolves.toMatchObject({success: true, image: 'data:image/png;base64,ok'});
    });
});

describe('P0-3 & PERF-2: visionParser 优先提取真实 regions 并规避空数组误命中与 O(N^2)', () => {
    it('忽略说明文字中的裸 [] 与无关数组，优先提取后续真实 regions JSON', () => {
        const withEmptyArrayInProse =
            'Note: empty lists use [] and metadata [{"note":1}].\n{"regions":[{"bbox":[10,20,200,80],"source":"Hello","translation":"你好","role":"body","align":"left"}]}';
        expect(extractVisionJsonPayload(withEmptyArrayInProse)).toBe(
            '{"regions":[{"bbox":[10,20,200,80],"source":"Hello","translation":"你好","role":"body","align":"left"}]}',
        );
        const parsed = parseVisionResponse(withEmptyArrayInProse);
        expect(parsed.regions).toHaveLength(1);
        expect(parsed.regions[0]?.translation).toBe('你好');

        // 仅有裸 [] 时仍正常返回空区域
        expect(parseVisionResponse('[]')).toEqual({regions: [], droppedCount: 0});
        // 无关对象数组兜底时正常过滤
        expect(parseVisionResponse('[{"note":1}]')).toEqual({regions: [], droppedCount: 1});
        // 含未闭合前缀与嵌套伪花括号的响应仍可快速提取且不进入 O(N^2)
        const withNestedNoise = 'prefix [bad [1,2]] {"note":"no regions"} {"regions":[{"bbox":[0,0,100,50],"source":"A","translation":"甲"}]}';
        expect(parseVisionResponse(withNestedNoise).regions).toHaveLength(1);
        // 含 "regions" 字符串的非 regions 对象后紧跟真实 regions
        const withRegionsMention = '{"hint":"use \\"regions\\" key"} {"regions":[{"bbox":[0,0,50,50],"source":"B","translation":"乙"}]}';
        expect(parseVisionResponse(withRegionsMention).regions[0]?.source).toBe('B');
        // 截断未闭合的大输入不会卡死
        const truncated = '{"regions":[' + '{"bbox":[0,0,10,10],"source":"x","translation":"y"},'.repeat(200);
        expect(extractVisionJsonPayload(truncated)).toBe('{"bbox":[0,0,10,10],"source":"x","translation":"y"}');
        // 纯未闭合无嵌套直接返回 undefined
        expect(extractVisionJsonPayload('{unclosed without nested')).toBeUndefined();
        // 含嵌套无效块（hasNestedOpener=true）后跟真实 regions
        expect(parseVisionResponse('{"bad": {"inner": 1} broken} {"regions":[]}').regions).toEqual([]);
        // 含非区域对象与 null 元素的数组（以 [{ 开头）仍识别为区域数组并丢弃无效项
        expect(parseVisionResponse('[{"note":1}, null, {"bbox":[0,0,50,50],"source":"C","translation":"丙"}]')).toEqual({
            regions: [{bbox: [0, 0, 50, 50], source: 'C', translation: '丙', role: 'body', align: 'left', skipRender: false}],
            droppedCount: 2,
        });
    });
});

describe('P0-4 & P1-6: Cloud Vision 术语透传、无痕模式禁写持久缓存、贴边锚定框与 writingMode 缓存键', () => {
    it('handlers 过滤符合范围的用户术语（含去重、空源跳过、空目标回退与 24 条上限）并透传无痕 privateContext', async () => {
        const makeLib = (id: string, overrides: Partial<GlossaryLibrary> = {}): GlossaryLibrary => ({
            id,
            name: id,
            enabled: true,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            domains: [],
            entries: [],
            ...overrides,
        });
        const manyEntries = Array.from({length: 30}, (_, i) => ({
            id: `e-${i}`,
            source: `Term${i}`,
            target: i === 0 ? '' : `译${i}`,
            caseSensitive: false,
        }));
        const libraries: GlossaryLibrary[] = [
            makeLib('wrong-domain', {domains: ['other.example'], entries: [{id: 'w1', source: 'Skip', target: '跳过', caseSensitive: false}]}),
            makeLib('eligible-1', {
                domains: ['docs.example.com'],
                entries: [
                    {id: 'blank', source: '   ', target: 'ignored', caseSensitive: false},
                    {id: 'dup1', source: 'Term0', target: '覆盖0', caseSensitive: false},
                    {id: 'dup2', source: 'term0', target: '重复忽略', caseSensitive: false},
                    ...manyEntries,
                ],
            }),
        ];
        const translateWithVision = vi.fn<NonNullable<ImageTranslationBackgroundDependencies['translateWithVision']>>(async () => ({
            mode: 'translate' as const,
            service: 'openai',
            model: 'gpt-4.1-mini',
            cacheKey: 'k',
            cached: false,
            regions: [{bbox: [0, 0, 100, 50] as [number, number, number, number], source: 'Term0', translation: '覆盖0', role: 'body' as const, align: 'left' as const, skipRender: false}],
            droppedCount: 0,
        }));
        let glossaryEnabled = true;
        let currentLibraries = libraries;
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            getGlossaryConfig: () => ({glossaryEnabled, glossaryLibraries: currentLibraries, from: 'en', to: 'zh-Hans'}),
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            translateWithVision,
            renderPreRecognizedImage: vi.fn(async () => ({image: 'data:image/png;base64,ok', lines: []})),
        });
        const translate = handlers.find(h => h.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!;

        await translate.handle(
            {type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'vision'},
            {sender: {tab: {id: 1, incognito: true}, url: 'https://docs.example.com/guide'}},
        );
        const callOpts = translateWithVision.mock.calls[0]?.[1];
        expect(callOpts?.privateContext).toBe(true);
        expect(callOpts?.glossary).toHaveLength(24);
        expect(callOpts?.glossary?.[0]).toEqual({source: 'Term0', target: '覆盖0'});

        // 少于 24 条且含空目标时回退 source；仅空条目时省略 glossary
        currentLibraries = [makeLib('small', {entries: [{id: 's1', source: 'Acme', target: '  ', caseSensitive: false}]})];
        await translate.handle(
            {type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png;base64,b', sourceLanguage: 'en', ocrEngine: 'vision'},
            {sender: {tab: {id: 1, incognito: false}, url: 'https://docs.example.com/guide'}},
        );
        expect(translateWithVision.mock.calls[1]?.[1]?.glossary).toEqual([{source: 'Acme', target: 'Acme'}]);
        expect(translateWithVision.mock.calls[1]?.[1]?.privateContext).toBeUndefined();

        currentLibraries = [makeLib('blank-only', {entries: [{id: 'b1', source: '  ', target: 'x', caseSensitive: false}]})];
        await translate.handle({type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png;base64,c', sourceLanguage: 'en', ocrEngine: 'vision'});
        expect(translateWithVision.mock.calls[2]?.[1]?.glossary).toBeUndefined();

        glossaryEnabled = false;
        await translate.handle({type: IMAGE_TRANSLATE_MESSAGE_TYPE, image: 'data:image/png;base64,d', sourceLanguage: 'en', ocrEngine: 'vision'});
        expect(translateWithVision.mock.calls[3]?.[1]?.glossary).toBeUndefined();
    });

    it('visionEngine 无痕模式跳过缓存读写并透传 privateContext，贴边锚定框不退化，writingMode 隔离缓存键', async () => {
        expect(normalizeAnchorBoxTo1000({x0: 999.6, y0: 999.7, x1: 1000, y1: 1000}, 1000, 1000))
            .toEqual([999, 999, 1000, 1000]);
        expect(normalizeAnchorBoxTo1000({x0: 100, y0: 200, x1: 100.1, y1: 200.1}, 1000, 1000))
            .toEqual([100, 200, 101, 201]);

        const edgePrompt = buildVisionTranslatePrompt({
            sourceLanguage: 'ja',
            targetLanguage: 'zh-Hans',
            anchorBoxes: [{x0: 999.8, y0: 999.8, x1: 1000, y1: 1000}],
            imageWidth: 1000,
            imageHeight: 1000,
        });
        expect(edgePrompt.origin).toContain('#0: [999,999,1000,1000]');

        const kVert = buildVisionCacheKey({imageHash: 'h', targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', writingMode: 'vertical'});
        const kHoriz = buildVisionCacheKey({imageHash: 'h', targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini', writingMode: 'horizontal'});
        const kDefault = buildVisionCacheKey({imageHash: 'h', targetLang: 'zh-Hans', service: 'openai', model: 'gpt-4.1-mini'});
        expect(kVert).not.toBe(kHoriz);
        expect(kVert).not.toBe(kDefault);

        const cache = {get: vi.fn(), set: vi.fn()};
        let capturedRequest: TranslationRequestMessage | undefined;
        const engine = createUnifiedVisionEngine({
            getConfig: () => createVisionConfig(),
            cache,
            translateWithImage: vi.fn(async (req: TranslationRequestMessage) => {
                capturedRequest = req;
                return JSON.stringify({
                    regions: [{anchorIndex: 0, source: '端', translation: '边缘', role: 'body', align: 'left'}],
                });
            }),
        });

        const res = await engine.translate('data:image/jpeg;base64,/9j/4AAQ', {
            sourceLanguage: 'ja',
            targetLanguage: 'zh-Hans',
            writingMode: 'vertical',
            privateContext: true,
            anchorBoxes: [
                {x0: 999.6, y0: 999.6, x1: 1000, y1: 1000},
                {x0: 10, y0: 10, x1: 200, y1: 120},
            ],
            requestId: 'priv-edge',
        });
        expect(cache.get).not.toHaveBeenCalled();
        expect(cache.set).not.toHaveBeenCalled();
        expect(getTranslationGlossaryContext(capturedRequest!)).toMatchObject({privateContext: true});
        expect(res.regions).toHaveLength(1);
        expect(res.regions[0]?.bbox).toEqual([999, 999, 1000, 1000]);
        expect(res.cacheKey).toContain('wm%3Dvertical');
    });
});

describe('P1-7 & PERF-4: createIndexedDbVisionCache 只读未命中、连接关闭重建与 InvalidStateError 恢复', () => {
    it('miss 仅开 readonly 事务，onversionchange/onclose/InvalidStateError 自动重置连接重开', async () => {
        const rows = new Map<string, {key: string; entry: unknown; updatedAt: number}>();
        const txModes: string[] = [];
        let openCount = 0;
        let throwInvalidStateOnce = false;
        let lastDb!: {
            close: ReturnType<typeof vi.fn>;
            onversionchange: (() => void) | null;
            onclose: (() => void) | null;
        };

        const factory = {
            open: vi.fn(() => {
                openCount += 1;
                const openReq = {
                    result: undefined as unknown as IDBDatabase,
                    transaction: {objectStore: () => ({indexNames: {contains: () => true}, createIndex: vi.fn()})},
                    error: null,
                    onupgradeneeded: null as (() => void) | null,
                    onsuccess: null as (() => void) | null,
                    onerror: null as (() => void) | null,
                };
                const db = {
                    close: vi.fn(),
                    onversionchange: null as (() => void) | null,
                    onclose: null as (() => void) | null,
                    objectStoreNames: {contains: () => true},
                    transaction: (_name: string, mode: string) => {
                        txModes.push(mode);
                        if (throwInvalidStateOnce) {
                            throwInvalidStateOnce = false;
                            throw Object.assign(new Error('db closed'), {name: 'InvalidStateError'});
                        }
                        const tx = {
                            error: null,
                            oncomplete: null as (() => void) | null,
                            onerror: null as (() => void) | null,
                            onabort: null as (() => void) | null,
                            objectStore: () => ({
                                get: (key: string) => {
                                    const req = {result: rows.get(key), error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null};
                                    queueMicrotask(() => req.onsuccess?.());
                                    return req;
                                },
                                put: (record: {key: string; entry: unknown; updatedAt: number}) => {
                                    rows.set(record.key, record);
                                    setTimeout(() => tx.oncomplete?.(), 0);
                                },
                                delete: (key: string) => {
                                    rows.delete(key);
                                    setTimeout(() => tx.oncomplete?.(), 0);
                                },
                                count: () => {
                                    const req = {result: rows.size, error: null, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null};
                                    queueMicrotask(() => req.onsuccess?.());
                                    return req;
                                },
                            }),
                        };
                        return tx as unknown as IDBTransaction;
                    },
                };
                lastDb = db;
                openReq.result = db as unknown as IDBDatabase;
                queueMicrotask(() => openReq.onsuccess?.());
                return openReq as unknown as IDBOpenDBRequest;
            }),
        } as unknown as IDBFactory;

        let now = 5_000;
        const cache = createIndexedDbVisionCache({indexedDB: factory, now: () => now});
        const entry = {regions: [], droppedCount: 0};

        // miss 仅用 readonly 事务
        expect(await cache.get('miss')).toBeUndefined();
        expect(txModes).toEqual(['readonly']);

        // 同毫秒命中跳过多余的 readwrite 刷新
        await cache.set('k1', entry);
        txModes.length = 0;
        expect(await cache.get('k1')).toEqual(entry);
        expect(txModes).toEqual(['readonly']);

        // onversionchange 关闭旧连接并重置，下次自动重新 open；旧 DB 迟到的 onclose 不影响新连接
        const firstDb = lastDb;
        firstDb.onversionchange?.();
        expect(firstDb.close).toHaveBeenCalledOnce();
        expect(await cache.get('k1')).toEqual(entry);
        expect(openCount).toBe(2);
        firstDb.onclose?.();
        expect(await cache.get('k1')).toEqual(entry);
        expect(openCount).toBe(2);

        // 当前活跃 DB onclose 重置连接
        lastDb.onclose?.();
        expect(await cache.get('k1')).toEqual(entry);
        expect(openCount).toBe(3);

        // InvalidStateError 触发重置并安全回退内存，下一次请求自动重开 DB
        throwInvalidStateOnce = true;
        await cache.set('k2', entry);
        expect(await cache.get('k1')).toEqual(entry);
        expect(openCount).toBe(4);
        throwInvalidStateOnce = true;
        expect(await cache.get('k2')).toEqual(entry);
        expect(await cache.get('k1')).toEqual(entry);
        expect(openCount).toBe(5);
    });
});

describe('P1-8 & PERF-3: imageTextTranslator 币种保留、失败段免改写、致命错早停、原子截断与全图单次术语预检', () => {
    it('源文含中文币种词时不误删译文 USD，且失败回退段保持原文不变', async () => {
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            getTranslationService: () => 'microsoft',
            supportsBatchTranslation: () => false,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'zh-Hans', to: 'en'}),
            translateTexts: vi.fn(async req => {
                if (req.origin === '总价 350美元') return 'Total 350 USD';
                throw Object.assign(new Error('rate limited'), {retryable: false});
            }),
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const textHandler = handlers.find(h => h.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!;

        const nonOrdered = await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['总价 350美元', 'mm'],
            allowPartialFailure: true,
        }) as {translations: string[]; failedRegions?: Array<{index: number}>};
        expect(nonOrdered.translations).toEqual(['Total 350 USD', 'mm']);
        expect(nonOrdered.failedRegions).toEqual([{index: 1, error: 'rate limited'}]);

        // orderedRegions 路径失败段同样跳过 finalizeTranslatedRegion
        const orderedHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => false,
            isTextContextEnabled: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'zh-Hans', to: 'en'}),
            translateTexts: vi.fn(async req => {
                if (req.origin === '总价 350美元') return 'Total 350 USD';
                throw Object.assign(new Error('blocked'), {retryable: false});
            }),
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const orderedRes = await orderedHandlers.find(h => h.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['总价 350美元', '价格 99美元'],
            allowPartialFailure: true,
        }) as {translations: string[]; failedRegions?: Array<{index: number}>};
        expect(orderedRes.translations).toEqual(['Total 350 USD', '价格 99美元']);
        expect(orderedRes.failedRegions).toEqual([{index: 1, error: 'blocked'}]);
    });

    it('aiMultiSegment 与 recoverNativeBatch 遇致命 401 时回退全部剩余块并立即中止，不继续空打后续块', async () => {
        const aiTexts = Array.from({length: 50}, (_, i) => `Section paragraph number ${i + 1}`);
        const aiTranslate = vi.fn(async (req: {origin: string | string[]}) => {
            if (aiTranslate.mock.calls.length === 1) {
                return (req.origin as string[]).map(s => `译:${s}`);
            }
            throw Object.assign(new Error('Unauthorized'), {statusCode: 401});
        });
        const aiHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => true,
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => true,
            translateTexts: aiTranslate,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const aiRes = await aiHandlers.find(h => h.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: aiTexts,
            allowPartialFailure: true,
        }) as {translations: string[]; failedRegions?: Array<{index: number}>};
        // 50 段分 3 块（24+24+2），第 2 块 401 后不得再调用第 3 块
        expect(aiTranslate).toHaveBeenCalledTimes(2);
        expect(aiRes.translations.slice(0, 24)).toEqual(aiTexts.slice(0, 24).map(s => `译:${s}`));
        expect(aiRes.translations.slice(24)).toEqual(aiTexts.slice(24));
        expect(aiRes.failedRegions).toHaveLength(26);

        // recoverNativeBatch：20 段分 3 子块（8+8+4），初始批失败，子块 0 成功，子块 1 报 401 后不再请求子块 2
        const nativeTexts = Array.from({length: 20}, (_, i) => `Item row ${i + 1}`);
        const nativeTranslate = vi.fn(async (req: {origin: string | string[]}) => {
            const callIndex = nativeTranslate.mock.calls.length;
            if (callIndex === 1) throw new Error('transient batch failure');
            if (callIndex === 2) return (req.origin as string[]).map(s => `译:${s}`);
            throw Object.assign(new Error('Forbidden'), {statusCode: 403});
        });
        const nativeHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            getTranslationService: () => 'microsoft',
            supportsBatchTranslation: () => true,
            supportsNativeBatch: () => true,
            translateTexts: nativeTranslate,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const nativeRes = await nativeHandlers.find(h => h.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: nativeTexts,
            allowPartialFailure: true,
        }) as {translations: string[]; failedRegions?: Array<{index: number}>};
        expect(nativeTranslate).toHaveBeenCalledTimes(3);
        expect(nativeRes.translations.slice(0, 8)).toEqual(nativeTexts.slice(0, 8).map(s => `译:${s}`));
        expect(nativeRes.translations.slice(8)).toEqual(nativeTexts.slice(8));
        expect(nativeRes.failedRegions).toHaveLength(12);
    });

    it('truncateAtomicPromptText 与增量 StableTermTracker 不切半转义/代理对并正确匹配整词边界', () => {
        expect(truncateAtomicPromptText('', 10)).toBe('');
        expect(truncateAtomicPromptText('abc', 0)).toBe('');
        expect(truncateAtomicPromptText('short', 10)).toBe('short');
        expect(truncateAtomicPromptText('ab&lt;cd', 4)).toBe('ab');
        expect(truncateAtomicPromptText('ab😀cd', 3)).toBe('ab');

        const tracker = createStableTermTracker();
        expect(tracker.getTerms(0)).toEqual([]);
        expect(tracker.getTerms()).toEqual([]);
        // 首次出现被字母粘连的 APIS，后半句出现独立 API -> 应继续查找并命中完整词 API
        tracker.addPairs([
            {source: 'API documentation', target: 'APIS 与 API 文档'},
            {source: 'ZeroX1 chip', target: '9ZeroX1 与 ZeroX1 芯片'},
        ]);
        const terms = tracker.getTerms();
        expect(terms).toEqual(expect.arrayContaining([
            {source: 'API', target: 'API'},
            {source: 'ZeroX1', target: 'ZeroX1'},
        ]));
        expect(extractStableTerms([
            {source: 'API docs', target: 'myAPI99 文档'},
            {source: 'SDK guide', target: 'mySDK'},
        ])).not.toEqual(
            expect.arrayContaining([{source: 'API', target: 'API'}]),
        );
    });

    it('整图术语预检在无命中与部分命中时与逐行判定语义完全一致', async () => {
        const libraries: GlossaryLibrary[] = [{
            id: 'lib-1',
            name: 'Tech',
            enabled: true,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            domains: [],
            entries: [{id: 'e1', source: 'WidgetX', target: '小部件X', caseSensitive: false}],
        }];
        const translateTexts = vi.fn(async (req: {origin: string | string[]}) =>
            Array.isArray(req.origin) ? req.origin.map(s => `译:${s}`) : `译:${req.origin}`,
        );
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            getTranslationService: () => 'microsoft',
            supportsBatchTranslation: () => true,
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: true, glossaryLibraries: libraries, from: 'en', to: 'zh-Hans'}),
            translateTexts,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const textHandler = handlers.find(h => h.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!;

        // 包含命中术语行、纯英文行和已是中文行：只有命中术语行与英文行被送译
        const res = await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['WidgetX', '这是中文标题', 'Open settings'],
        }) as {translations: string[]};
        expect(translateTexts.mock.calls[0]?.[0].origin).toEqual(['WidgetX', 'Open settings']);
        expect(res.translations).toEqual(['译:WidgetX', '这是中文标题', '译:Open settings']);

        // 全图无任何术语命中时跳过逐行匹配，行为不变
        translateTexts.mockClear();
        await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Open settings', 'Close window'],
        });
        expect(translateTexts.mock.calls[0]?.[0].origin).toEqual(['Open settings', 'Close window']);
    });
});

describe('P1-9 & PERF-4: OCR 删除保留排队下载状态、Referrer 取消/清理保护、Offscreen 适配器与镜像同步', () => {
    it('remove 结束时若存在新排队的 download，保留 queued 状态而非清空，且被取代的失败不覆写状态', async () => {
        const dl1 = createDeferred<void>();
        const removeGate = createDeferred<void>();
        const dl2 = createDeferred<void>();
        let dlCalls = 0;
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            getDownloadedLanguages: vi.fn(async () => []),
            downloadLanguages: vi.fn(async () => {
                dlCalls += 1;
                if (dlCalls === 1) return dl1.promise;
                return dl2.promise;
            }),
            markLanguagesDownloaded: vi.fn(async langs => langs),
            removeLanguages: vi.fn(async () => removeGate.promise),
            markLanguagesRemoved: vi.fn(async () => []),
        });
        const download = handlers.find(h => h.type === IMAGE_OCR_DOWNLOAD_MESSAGE_TYPE)!;
        const remove = handlers.find(h => h.type === 'fluentReadImageOcrRemove')!;
        const status = handlers.find(h => h.type === 'fluentReadImageOcrStatus')!;

        const first = download.handle({type: IMAGE_OCR_DOWNLOAD_MESSAGE_TYPE, languages: ['eng']});
        await Promise.resolve();
        const removal = remove.handle({type: 'fluentReadImageOcrRemove', languages: ['eng']});
        const second = download.handle({type: IMAGE_OCR_DOWNLOAD_MESSAGE_TYPE, languages: ['eng']});

        // 第一次下载失败已被取代，不应把状态改成 error
        dl1.reject(new Error('superseded failure'));
        await expect(first).rejects.toThrow('superseded failure');
        // remove 完成后，新排队的 second 应保留 queued（直至 second 进入 downloading）
        removeGate.resolve();
        await removal;
        const midStatus = await status.handle({type: 'fluentReadImageOcrStatus'}) as {states: Record<string, {phase: string}>};
        expect(['queued', 'downloading']).toContain(midStatus.states.eng?.phase);
        dl2.resolve();
        await second;
        expect(await status.handle({type: 'fluentReadImageOcrStatus'})).toMatchObject({states: {}});
        // 单独移除（无后续排队下载）时直接清除 removing 状态
        await remove.handle({type: 'fluentReadImageOcrRemove', languages: ['eng']});
        expect(await status.handle({type: 'fluentReadImageOcrStatus'})).toMatchObject({states: {}});
    });

    it('pixivImageReferrer 支持排队前/排队中/加规则后取消，且规则移除异常不掩盖结果或原错', async () => {
        const api = {updateSessionRules: vi.fn().mockResolvedValue(undefined)};
        const source = 'https://i.pximg.net/img-original/999_p0.jpg';
        const page = 'https://www.pixiv.net/artworks/999';

        // 1. 预取消不调用 DNR
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(withPixivImageReferrer(source, page, vi.fn(), api, 'ext', preAborted.signal))
            .rejects.toMatchObject({name: 'AbortError'});
        expect(api.updateSessionRules).not.toHaveBeenCalled();

        // 2. 排队期间取消跳过 DNR 安装
        const firstGate = createDeferred<string>();
        const queuedAbort = new AbortController();
        const first = withImageReferrer(source, page, () => firstGate.promise, api, 'ext');
        const second = withImageReferrer(source, page, vi.fn(), api, 'ext', queuedAbort.signal);
        queuedAbort.abort();
        firstGate.resolve('ok-first');
        await expect(first).resolves.toBe('ok-first');
        await expect(second).rejects.toMatchObject({name: 'AbortError'});
        expect(api.updateSessionRules).toHaveBeenCalledTimes(2);

        // 3. 安装规则完成瞬间取消，不执行 operation 但仍移除规则
        api.updateSessionRules.mockClear();
        const midAbort = new AbortController();
        api.updateSessionRules.mockImplementationOnce(async () => { midAbort.abort(); });
        const op = vi.fn();
        await expect(withFallbackImageReferrer('https://cdn.example.net/a.png', 'https://reader.example.org/1', op, api, 'ext', midAbort.signal))
            .rejects.toMatchObject({name: 'AbortError'});
        expect(op).not.toHaveBeenCalled();
        expect(api.updateSessionRules).toHaveBeenCalledTimes(2);

        // 4. finally 移除规则抛错不掩盖成功结果
        api.updateSessionRules
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('cleanup failed'));
        await expect(withPixivImageReferrer(source, page, async () => 'image-ok', api, 'ext'))
            .resolves.toBe('image-ok');
    });

    it('offscreenAdapter 保留有限 ocrConfidence、拒绝非法 renderPlan、同步后取消不发消息、并缓存/合并镜像同步', async () => {
        const send = vi.fn();
        const client = {
            getDocumentEpoch: () => 1,
            hasDocument: vi.fn(async () => true),
            ensureDocument: vi.fn(async () => undefined),
            send,
            sendIfPresent: vi.fn(),
        } as unknown as OffscreenClient;
        const adapter = createImageTranslationOffscreenAdapter(client);

        // 保留有限 ocrConfidence，忽略非有限值
        send.mockResolvedValueOnce({success: true, image: 'data:image/png,x', lines: [], ocrConfidence: 0.61});
        await expect(adapter.translateImage('data:image/png,in', 'en', '')).resolves.toMatchObject({ocrConfidence: 0.61});
        send.mockResolvedValueOnce({success: true, image: 'data:image/png,x', lines: [], ocrConfidence: Number.NaN});
        const nanRes = await adapter.translateImage('data:image/png,in', 'en', '');
        expect(nanRes).not.toHaveProperty('ocrConfidence');

        // 拒绝数组 renderPlan 及 imageUnchanged 与 renderPlan 共存
        send.mockResolvedValueOnce({success: true, image: '', renderPlan: [], lines: []});
        await expect(adapter.translateImage('data:image/png,in', 'en', '')).rejects.toThrow('图片翻译失败');
        send.mockResolvedValueOnce({success: true, image: '', imageUnchanged: true, renderPlan: {width: 10, height: 10}, lines: []});
        await expect(adapter.translateImage('data:image/png,in', 'en', '')).rejects.toThrow('图片翻译失败');

        // syncMirrorState 期间取消后不发送 translate 消息
        send.mockClear();
        const abortedDuringSync = new AbortController();
        const syncAdapter = createImageTranslationOffscreenAdapter(client, {
            syncMirrorState: async () => { abortedDuringSync.abort(); },
        });
        await expect(syncAdapter.translateImage('data:image/png,in', 'en', '', {
            requestId: 'abort-after-sync',
            signal: abortedDuringSync.signal,
            timeoutMs: 5_000,
        })).rejects.toMatchObject({name: 'AbortError'});
        expect(send).not.toHaveBeenCalled();

        // createImageMirrorStateSync：使用 storage.onChanged 缓存偏好、变更后失效、并合并并发在途同步
        const listeners: Array<(changes: Record<string, unknown>, areaName: string) => void> = [];
        let storedPref: unknown = {preference: 'mirror', customMirrorUrl: ''};
        const storageGet = vi.fn(async () => ({[EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY]: storedPref}));
        vi.stubGlobal('browser', {
            storage: {
                local: {get: storageGet},
                onChanged: {addListener: vi.fn((fn: (changes: Record<string, unknown>, areaName: string) => void) => listeners.push(fn))},
            },
        });
        const gate = createDeferred<{success: boolean}>();
        send.mockImplementationOnce(() => gate.promise);
        const mirrorSync = createImageMirrorStateSync(client);
        const p1 = mirrorSync();
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        const p2 = mirrorSync();
        await Promise.resolve();
        expect(send).toHaveBeenCalledTimes(1);
        gate.resolve({success: true});
        await Promise.all([p1, p2]);
        // 第二轮命中缓存：不再读 storage
        const readsAfterFirst = storageGet.mock.calls.length;
        await mirrorSync();
        expect(storageGet).toHaveBeenCalledTimes(readsAfterFirst);
        // 无关 area 或 key 变更不失效缓存
        listeners[0]?.({[EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY]: {}}, 'sync');
        listeners[0]?.({otherKey: {}}, 'local');
        await mirrorSync();
        expect(storageGet).toHaveBeenCalledTimes(readsAfterFirst);
        // 目标 key 变更后重新读取并同步
        storedPref = {preference: 'official', customMirrorUrl: ''};
        listeners[0]?.({[EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY]: {}}, 'local');
        send.mockResolvedValueOnce({success: true});
        await mirrorSync();
        expect(storageGet).toHaveBeenCalledTimes(readsAfterFirst + 1);
        expect(send).toHaveBeenCalledTimes(2);

        // 并发合并中首个调用者失败/取消时，等待中的第二个调用者接力重试同步
        send.mockClear();
        const failGate = createDeferred<{success: boolean}>();
        const c1 = new AbortController();
        send.mockImplementationOnce(() => failGate.promise).mockResolvedValueOnce({success: true});
        const freshSync = createImageMirrorStateSync(client, async () => ({preference: 'mirror', customMirrorUrl: ''}));
        const firstTry = freshSync(c1.signal);
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        const secondTry = freshSync();
        await Promise.resolve();
        c1.abort();
        failGate.resolve({success: false});
        await Promise.all([firstTry, secondTry]);
        expect(send).toHaveBeenCalledTimes(2);

        // 在途同步被新 epoch 覆盖时，旧同步 finally 不清空新同步句柄
        let mutableEpoch = 10;
        const slowGate1 = createDeferred<{success: boolean}>();
        const slowGate2 = createDeferred<{success: boolean}>();
        const epochSend = vi.fn()
            .mockImplementationOnce(() => slowGate1.promise)
            .mockImplementationOnce(() => slowGate2.promise);
        const epochClient = {
            getDocumentEpoch: () => mutableEpoch,
            hasDocument: vi.fn(async () => true),
            ensureDocument: vi.fn(async () => undefined),
            send: epochSend,
            sendIfPresent: vi.fn(),
        } as unknown as OffscreenClient;
        const epochMirrorSync = createImageMirrorStateSync(epochClient, async () => ({preference: 'mirror', customMirrorUrl: ''}));
        const s1 = epochMirrorSync();
        await vi.waitFor(() => expect(epochSend).toHaveBeenCalledTimes(1));
        mutableEpoch = 11;
        const s2 = epochMirrorSync();
        await vi.waitFor(() => expect(epochSend).toHaveBeenCalledTimes(2));
        slowGate1.resolve({success: true});
        await s1;
        slowGate2.resolve({success: true});
        await s2;
    });
});

describe('PERF-1: paragraphs 横向拼合空间索引等价性与边界覆盖', () => {
    it('精确保留多栏左同行否决（含高跨行左邻与右先于左）与 gap 遮挡检测', () => {
        const makeRegion = (text: string, x0: number, y0: number, x1: number, y1: number, extra: Partial<ImageTextRegion> = {}): ImageTextRegion => ({
            text,
            bbox: {x0, y0, x1, y1},
            ...extra,
        });
        const regions: ImageTextRegion[] = [
            // 竖排区域应被跳过
            makeRegion('縦', 5, 0, 20, 40, {vertical: true}),
            // 高跨行左列（先出现）与右侧多行值，使右侧两词在同列有左同行 -> 禁止拼合
            makeRegion('TallLabel', 20, 50, 90, 120),
            makeRegion('Alpha', 100, 60, 150, 76),
            makeRegion('Beta', 158, 60, 205, 76),
            makeRegion('Gamma', 100, 100, 150, 116),
            makeRegion('Delta', 158, 100, 205, 116),
            // 另一行：右侧先于左侧（略低 y0）仍应识别左同行
            makeRegion('ColRight', 360, 180, 420, 196),
            makeRegion('ColLeft', 280, 182, 340, 198),
            // 正常可拼合行，但中间存在遮挡项
            makeRegion('Hello', 20, 260, 70, 276),
            makeRegion('!', 74, 262, 78, 274, {guardOnly: true}),
            makeRegion('World', 80, 260, 130, 276),
            // 正常无遮挡无列邻 -> 允许横向拼合
            makeRegion('Quick', 500, 320, 550, 336),
            makeRegion('Fox', 556, 320, 590, 336),
        ];
        const grouped = groupImageParagraphs(regions, {
            successor: () => undefined,
            permits: () => false,
            permitsHorizontal: () => true,
        });
        const texts = grouped.map(r => r.text);
        expect(texts).toContain('Quick Fox');
        expect(texts).not.toContain('Hello World');
        expect(texts).not.toContain('Alpha Beta');
        expect(texts).not.toContain('Gamma Delta');
    });
});
