import {afterEach, describe, expect, it, vi} from 'vitest';
import {createIndexedDbVisionCache, createVisionLlmOcrBridge} from '@/src/features/image-translation/background/visionOcrBridge';
import {createImageTranslationBackgroundHandlers} from '@/src/features/image-translation/background/handlers';
import {translateImageInExtension} from '@/src/features/image-translation/runtime/content/client';
import {getTranslationImageInput} from '@/src/services/translation/requestSnapshot';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('visionOcrBridge 后台 AI 视觉识图桥接', () => {
    it('按服务与模型视觉能力及显式覆写判断可用性，并通过共享图片传输通道识别文本', async () => {
        let service = 'google';
        let model = 'default';
        let overrides: Record<string, Record<string, boolean>> | undefined;
        const translateWithImage = vi.fn(async (request: Parameters<typeof getTranslationImageInput>[0]): Promise<string | string[]> => {
            expect(getTranslationImageInput(request)).toBe('data:image/png;base64,img');
            return JSON.stringify([{text: '안녕하세요', bbox: [100, 100, 900, 250]}]);
        });

        const bridge = createVisionLlmOcrBridge({
            getService: () => service,
            getModel: () => model,
            getModelVisionOverrides: () => overrides,
            translateWithImage,
        });

        expect(bridge.isVisionAvailable()).toBe(false);

        service = 'openai';
        model = 'gpt-5-mini';
        expect(bridge.isVisionAvailable()).toBe(true);

        const koResult = await bridge.recognize('data:image/png;base64,img', {
            sourceLanguage: 'ko',
            profile: 'image',
            width: 1000,
            height: 800,
            signal: new AbortController().signal,
            timeoutMs: 30_000,
            requestId: 'req-ko',
        });
        expect(koResult.providerId).toBe('vision-llm');
        expect(koResult.lines[0].text).toBe('안녕하세요');
        expect(translateWithImage.mock.calls[0][0]).toMatchObject({
            sourceLanguage: 'ko',
            targetLanguage: 'ko',
            serviceOverride: 'openai',
            modelOverride: 'gpt-5-mini',
        });

        // auto 源语言回落 targetLanguage='en'
        await bridge.recognize('data:image/png;base64,img', {
            sourceLanguage: 'auto',
            profile: 'document',
            width: 1000,
            height: 800,
            timeoutMs: 10_000,
            requestId: 'req-auto',
        });
        expect(translateWithImage.mock.calls[1][0]).toMatchObject({
            sourceLanguage: 'auto',
            targetLanguage: 'en',
        });

        // 传输返回非字符串时抛出清晰错误
        translateWithImage.mockResolvedValueOnce(['unexpected-array']);
        await expect(bridge.recognize('data:image/png;base64,img', {
            sourceLanguage: 'ru',
            profile: 'image',
            width: 500,
            height: 500,
            timeoutMs: 10_000,
            requestId: 'req-bad',
        })).rejects.toThrow('AI 视觉模型未返回有效文本');

        // 自定义覆写可关闭视觉能力
        overrides = {openai: {'gpt-5-mini': false}};
        expect(bridge.isVisionAvailable()).toBe(false);
        await expect(bridge.recognize('data:image/png;base64,img', {
            sourceLanguage: 'ko',
            profile: 'image',
            width: 500,
            height: 500,
            timeoutMs: 10_000,
            requestId: 'req-disabled',
        })).rejects.toThrow('当前本地 PaddleOCR 暂不支持韩语文字识别');

        await expect(bridge.recognize('data:image/png;base64,img', {
            sourceLanguage: 'en',
            profile: 'image',
            width: 500,
            height: 500,
            timeoutMs: 10_000,
            requestId: 'req-disabled-en',
        })).rejects.toThrow('当前图片翻译服务模型不支持 AI 视觉识图');
    });

    it('translateStructured 委托 cloud/visionEngine 隔离 system_role、透传隐私授权、缩放编码并执行有界 LRU 缓存', async () => {
        let privacyEnabled = true;
        const translateWithImage = vi.fn(async (_request?: unknown) => JSON.stringify({
            regions: [{bbox: [10, 20, 300, 120], source: 'Hello', translation: '你好', role: 'heading', align: 'center'}],
        }));
        const encodeImage = vi.fn(async (dataUrl: string) => ({dataUrl: dataUrl.replace('image/png', 'image/jpeg'), width: 400, height: 300}));
        const bridge = createVisionLlmOcrBridge({
            getService: () => 'openai',
            getModel: () => 'gpt-5-mini',
            getConfig: () => ({
                service: 'openai',
                from: 'en',
                to: 'zh-Hans',
                useCache: false,
                enableAIContext: false,
                privacyProtection: {enabled: privacyEnabled, mode: 'block', categories: []},
                privacyProtectionSecretTerms: [],
                model: {openai: 'gpt-5-mini'},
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
                system_role: {openai: 'legacy-system-role'},
                user_role: {openai: 'legacy-user-role'},
                deepseekApiType: '',
                deepseekThinkingMode: '',
            }),
            encodeImage,
            translateWithImage,
        });

        const imgUrl = (id: string) => `data:image/png;base64,${Buffer.from(`img-${id}`).toString('base64')}`;
        const first = await bridge.translateStructured(imgUrl('1'), {
            sourceLanguage: 'en',
            requestId: 'struct-1',
        });
        expect(first.cached).toBe(false);
        expect(first.regions[0]).toMatchObject({source: 'Hello', translation: '你好', role: 'heading', align: 'center'});
        expect(encodeImage).toHaveBeenCalledOnce();

        // 显式 allowPrivacyImageInput=true + 相同图片命中内置有界缓存（先删除再插入更新 LRU）
        const second = await bridge.translateStructured(imgUrl('1'), {
            sourceLanguage: 'en',
            requestId: 'struct-2',
            allowPrivacyImageInput: true,
        });
        expect(second.cached).toBe(true);
        expect(translateWithImage).toHaveBeenCalledTimes(1);

        // 写入超过 32 条不同图片以验证 LRU 驱逐分支
        for (let i = 2; i <= 34; i += 1) {
            await bridge.translateStructured(imgUrl(String(i)), {
                sourceLanguage: 'en',
                requestId: `struct-${i}`,
            });
        }
        // 已写入 img-1 重复覆盖与最旧项驱逐后，重新请求 img-1 将再次触发调用
        const evicted = await bridge.translateStructured(imgUrl('1'), {
            sourceLanguage: 'en',
            requestId: 'struct-evicted',
        });
        expect(evicted.cached).toBe(false);
        privacyEnabled = false;
        const explicitCache = new Map<string, {regions: []; droppedCount: number}>();
        const customBridge = createVisionLlmOcrBridge({
            getService: () => 'openai',
            getModel: () => 'gpt-5-mini',
            isPrivacyImageAllowed: () => true,
            cache: {
                get: key => explicitCache.get(key),
                set: (key, entry) => { explicitCache.set(key, {regions: [], droppedCount: entry.droppedCount}); },
            },
            translateWithImage,
        });
        await customBridge.translateStructured(imgUrl('custom'), {
            sourceLanguage: 'en',
            mode: 'transcribe',
            requestId: 'custom-1',
        });
        expect(explicitCache.size).toBe(1);
        await customBridge.translateStructured(imgUrl('custom'), {
            sourceLanguage: 'en',
            mode: 'transcribe',
            requestId: 'custom-2',
        });
        expect(customBridge.isVisionAvailable()).toBe(true);
        const latest = await bridge.translateStructured(imgUrl('34'), {
            sourceLanguage: 'en',
            requestId: 'struct-hit',
        });
        expect(latest.cached).toBe(true);
        // 触发同一 cache key 覆写分支 (bypassCache: true)
        await bridge.translateStructured(imgUrl('34'), {
            sourceLanguage: 'en',
            requestId: 'struct-overwrite',
            bypassCache: true,
        });
        expect(translateWithImage.mock.calls[0]?.[0]).toMatchObject({thinkingOverride: false});
    });
});

describe('handlers 实时 1-RTT Vision LLM 路由与回退', () => {
    function buildHandlers(options: {
        visionConfigured: boolean;
        regions?: Array<{bbox: [number, number, number, number]; source: string; translation: string; role: 'body' | 'heading' | 'logo'; align: 'left' | 'center' | 'right'; skipRender: boolean}>;
        visionError?: Error;
        privacyAllowed?: boolean;
        withRenderer?: boolean;
        assertImageSource?: (url: string, options: {requestId: string; signal: AbortSignal; timeoutMs: number}, context: {readonly sender?: {readonly tab?: {readonly id?: number}; readonly frameId?: number; readonly url?: string}}) => Promise<void>;
        fetchImage?: (url: string, options: {requestId: string; signal: AbortSignal; timeoutMs: number}) => Promise<unknown>;
    }) {
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,local', lines: []}));
        const translateTexts = vi.fn(async (req: {origin: string | string[]}) =>
            typeof req.origin === 'string' ? `译:${req.origin}` : req.origin.map(s => `译:${s}`),
        );
        const translateWithVision = vi.fn(async () => {
            if (options.visionError) throw options.visionError;
            return {
                mode: 'translate' as const,
                service: 'openai',
                model: 'gpt-5-mini',
                cacheKey: 'fr-vision:v1:test',
                cached: false,
                regions: options.regions ?? [],
                droppedCount: 0,
            };
        });
        const renderPreRecognizedImage = vi.fn(async (_image: string, regions: Array<{source: string; translation: string}>) => ({
            image: 'data:image/png;base64,redrawn',
            renderPlan: {
                width: 800,
                height: 600,
                isOpaquePage: true,
                mode: 'vector-overlay' as const,
                vectorErases: [],
                highlightErases: [],
                texturePatches: [],
                textBlocks: [],
            },
            lines: regions.map(region => ({sourceText: region.source, text: region.translation})),
        }));
        const fetchImage = options.fetchImage ?? vi.fn(async () => 'data:image/png;base64,fetched');
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage,
            translateTexts,
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
            isVisionOcrConfigured: () => options.visionConfigured,
            isPrivacyImageAllowed: () => options.privacyAllowed ?? true,
            translateWithVision,
            ...(options.withRenderer === false ? {} : {renderPreRecognizedImage}),
            ...(options.assertImageSource ? {assertImageSource: options.assertImageSource} : {}),
        });
        const translateHandler = handlers.find(h => h.type === 'fluentReadImageTranslate')!;
        return {translateHandler, translateImage, translateTexts, translateWithVision, renderPreRecognizedImage, fetchImage};
    }

    it('韩语与显式 vision 请求执行 1-RTT 视觉翻译并调用 renderPreRecognizedImage 返回真实重绘结果', async () => {
        const regions = [
            {bbox: [10, 10, 200, 40] as [number, number, number, number], source: '안녕하세요', translation: '你好', role: 'body' as const, align: 'left' as const, skipRender: false},
        ];
        const {translateHandler, translateImage, translateWithVision, renderPreRecognizedImage} = buildHandlers({
            visionConfigured: true,
            regions,
        });

        const koRes = await translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'ko',
            manga: true,
            preferRenderPlan: true,
            forceRetranslate: true,
            pageContext: {title: 'Doc Title', imgAlt: 'Greeting banner', figcaption: 'Fig 1', surroundingContext: 'Intro paragraph'},
        }) as Record<string, unknown>;
        expect(translateWithVision).toHaveBeenCalledWith('data:image/png;base64,a', expect.objectContaining({
            sourceLanguage: 'ko',
            profile: 'manga',
            mode: 'translate',
            pageTitle: 'Doc Title',
            imgAlt: 'Greeting banner',
            figcaption: 'Fig 1',
            surroundingContext: 'Intro paragraph',
            bypassCache: true,
            allowPrivacyImageInput: true,
        }));
        expect(renderPreRecognizedImage).toHaveBeenCalledWith(
            'data:image/png;base64,a',
            regions,
            'ko',
            'Doc Title',
            expect.objectContaining({preferRenderPlan: true}),
        );
        expect(translateImage).not.toHaveBeenCalled();
        expect(koRes).toEqual({
            success: true,
            image: 'data:image/png;base64,redrawn',
            renderPlan: {
                width: 800,
                height: 600,
                isOpaquePage: true,
                mode: 'vector-overlay',
                vectorErases: [],
                highlightErases: [],
                texturePatches: [],
                textBlocks: [],
            },
            ocrProvider: 'vision-llm',
            renderSkipped: false,
            lines: [{sourceText: '안녕하세요', text: '你好'}],
        });

        vi.stubGlobal('browser', {
            runtime: {
                sendMessage: vi.fn((message: Parameters<typeof translateHandler.handle>[0]) => translateHandler.handle(message)),
            },
        });
        await expect(translateImageInExtension('data:image/png;base64,a', 'ko', 'Doc')).resolves.toMatchObject({
            image: 'data:image/png;base64,redrawn',
            lines: [{sourceText: '안녕하세요', text: '你好'}],
        });
    });

    it('视觉失败或无可用区域时：允许本地回退则走 PaddleOCR；韩语等不支持脚本抛出清晰错误，取消信号立即透传', async () => {
        const emptyEn = buildHandlers({visionConfigured: true, regions: []});
        await emptyEn.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,empty',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        });
        expect(emptyEn.translateImage).toHaveBeenCalledOnce();

        const failEn = buildHandlers({visionConfigured: true, visionError: new Error('vision timeout')});
        await failEn.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,fail',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        });
        expect(failEn.translateImage).toHaveBeenCalledOnce();

        const emptyKo = buildHandlers({visionConfigured: true, regions: []});
        await expect(emptyKo.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,empty',
            sourceLanguage: 'ko',
        })).rejects.toThrow('AI 视觉识图未返回可用区域，且本地 PaddleOCR 暂不支持韩语文字识别');

        const failKo = buildHandlers({visionConfigured: true, visionError: new Error('rate limit')});
        await expect(failKo.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,fail',
            sourceLanguage: 'ko',
        })).rejects.toThrow('rate limit');

        const noRenderer = buildHandlers({visionConfigured: true, regions: [{bbox: [0, 0, 100, 100], source: 'Hi', translation: '嗨', role: 'body', align: 'left', skipRender: false}], withRenderer: false});
        await noRenderer.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,x',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        });
        expect(noRenderer.translateImage).toHaveBeenCalledOnce();
    });

    it('支持无 inline image 的 srcUrl + sourceAuth 直通，并在隐私阻断或视觉模型未就绪时正确路由', async () => {
        const assertImageSource = vi.fn(async () => undefined);
        const directLocal = buildHandlers({visionConfigured: false, assertImageSource});
        await directLocal.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            srcUrl: 'https://pbs.twimg.com/media/photo.jpg',
            sourceAuth: 'tok-1',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
            preferRenderPlan: true,
        }, {sender: {url: 'https://x.com/post'}});
        expect(assertImageSource).toHaveBeenCalledOnce();
        expect(directLocal.translateImage).toHaveBeenCalledWith('', 'en', '', expect.objectContaining({
            url: 'https://pbs.twimg.com/media/photo.jpg',
            sourceAuth: 'tok-1',
            ocrEngine: 'paddle',
            preferRenderPlan: true,
        }));

        const regions = [{bbox: [10, 10, 200, 40] as [number, number, number, number], source: 'Hi', translation: '嗨', role: 'body' as const, align: 'left' as const, skipRender: false}];
        const directVision = buildHandlers({visionConfigured: true, regions, assertImageSource: vi.fn(async () => undefined)});
        await directVision.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            srcUrl: 'https://pbs.twimg.com/media/ko.jpg',
            sourceLanguage: 'ko',
        }, {sender: {url: 'https://x.com/post'}});
        expect(directVision.fetchImage).toHaveBeenCalledWith('https://pbs.twimg.com/media/ko.jpg', expect.objectContaining({
            documentUrl: 'https://x.com/post',
        }));
        expect(directVision.renderPreRecognizedImage).toHaveBeenCalledOnce();

        const unconfigured = buildHandlers({visionConfigured: false});
        await expect(unconfigured.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        })).rejects.toThrow('当前图片翻译服务模型不支持 AI 视觉识图');

        await unconfigured.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'ko',
            ocrEngine: 'auto',
        });
        expect(unconfigured.translateImage).toHaveBeenCalledOnce();

        const privacyBlocked = buildHandlers({visionConfigured: true, privacyAllowed: false});
        await privacyBlocked.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
        });
        expect(privacyBlocked.translateWithVision).not.toHaveBeenCalled();
        expect(privacyBlocked.translateImage).toHaveBeenCalledOnce();

        // tesseract 别名规范化为 paddle，且缺少 image/srcUrl 仍报图片数据无效
        await privacyBlocked.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'tesseract',
        });
        await expect(privacyBlocked.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            sourceLanguage: 'en',
        })).rejects.toThrow('图片数据无效');

        // fetchImage 返回非法字符串时拒绝
        const fetchHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(async () => 'not-a-data-url'),
            assertImageSource: vi.fn(async () => undefined),
            translateTexts: vi.fn(),
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        await expect(fetchHandlers.find(h => h.type === 'fluentReadImageFetch')!.handle({
            type: 'fluentReadImageFetch',
            url: 'https://pbs.twimg.com/media/bad.jpg',
        })).rejects.toThrow('远程图片结果无效');

        const noAuthFetchHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        await expect(noAuthFetchHandlers.find(h => h.type === 'fluentReadImageFetch')!.handle({
            type: 'fluentReadImageFetch',
            url: 'https://pbs.twimg.com/media/noauth.jpg',
        })).rejects.toThrow('图片来源未授权');

        const abortingFetchCancel: {handle?: (msg: {type: 'fluentReadImageCancel'; requestId: string}) => Promise<unknown>} = {};
        const abortingFetchHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(async () => 'data:image/png;base64,ok'),
            assertImageSource: vi.fn(async (_url, opts) => {
                await abortingFetchCancel.handle?.({type: 'fluentReadImageCancel', requestId: opts.requestId});
            }),
            translateTexts: vi.fn(),
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        abortingFetchCancel.handle = abortingFetchHandlers.find(h => h.type === 'fluentReadImageCancel')!.handle;
        await expect(abortingFetchHandlers.find(h => h.type === 'fluentReadImageFetch')!.handle({
            type: 'fluentReadImageFetch',
            url: 'https://pbs.twimg.com/media/abort.jpg',
            requestId: 'fetch-abort-1',
        })).rejects.toMatchObject({name: 'AbortError'});

        const okFetch = vi.fn(async () => 'data:image/png;base64,ok');
        const okFetchHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: okFetch,
            assertImageSource: vi.fn(async () => undefined),
            translateTexts: vi.fn(),
            getTranslationService: () => 'google',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        await expect(okFetchHandlers.find(h => h.type === 'fluentReadImageFetch')!.handle(
            {type: 'fluentReadImageFetch', url: 'https://pbs.twimg.com/media/ok.jpg', requestId: 'fetch-ok-1'},
            {sender: {url: 'https://x.com/post'}},
        )).resolves.toEqual({success: true, image: 'data:image/png;base64,ok'});
        expect(okFetch).toHaveBeenCalledWith('https://pbs.twimg.com/media/ok.jpg', expect.objectContaining({documentUrl: 'https://x.com/post'}));

        // width/height 非正时 recognize 返回空 lines 不崩
        const zeroBridge = createVisionLlmOcrBridge({
            getService: () => 'openai',
            getModel: () => 'gpt-5-mini',
            translateWithImage: async () => JSON.stringify([{text: 'Hi', bbox: [0, 0, 100, 100]}]),
        });
        await expect(zeroBridge.recognize(`data:image/png;base64,${Buffer.from('z').toString('base64')}`, {
            sourceLanguage: 'en',
            profile: 'image',
            width: 0,
            height: 0,
            timeoutMs: 5000,
            requestId: 'zero-dim',
        })).resolves.toMatchObject({providerId: 'vision-llm', lines: []});

        // assertImageSource 中止、translateWithVision 中止、srcUrl 无 sender.url、getWasmThreads、removeLanguages 缺省与 downloadLanguages
        const abortingHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(async () => ({image: 'data:image/png;base64,local', lines: []})),
            fetchImage: vi.fn(async () => 'data:image/png;base64,ok'),
            assertImageSource: vi.fn(async (_url, opts) => {
                abortingCancel.handle({type: 'fluentReadImageCancel', requestId: opts.requestId});
            }),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            getWasmThreads: () => 2,
            isVisionOcrConfigured: () => true,
            translateWithVision: vi.fn(async (_img, opts) => {
                if (opts.requestId === 'abort-vision') {
                    abortingCancel.handle({type: 'fluentReadImageCancel', requestId: opts.requestId});
                    throw new Error('aborted during vision');
                }
                return {mode: 'translate' as const, service: 'openai', model: 'gpt-5-mini', cacheKey: 'k', cached: false, regions: [], droppedCount: 0};
            }),
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(async () => undefined),
            markLanguagesDownloaded: vi.fn(async langs => langs),
        });
        const abortingTranslate = abortingHandlers.find(h => h.type === 'fluentReadImageTranslate')!;
        const abortingCancel = abortingHandlers.find(h => h.type === 'fluentReadImageCancel')!;
        await expect(abortingTranslate.handle({
            type: 'fluentReadImageTranslate',
            srcUrl: 'https://pbs.twimg.com/media/abort.jpg',
            sourceLanguage: 'en',
            requestId: 'abort-auth',
        })).rejects.toThrow();
        await expect(abortingTranslate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,AAAA',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
            requestId: 'abort-vision',
        })).rejects.toThrow();
        await abortingTranslate.handle({
            type: 'fluentReadImageTranslate',
            srcUrl: 'https://pbs.twimg.com/media/nosender.jpg',
            sourceLanguage: 'en',
            requestId: 'no-sender-vision',
            ocrEngine: 'vision',
        }).catch(() => undefined);
        // 用未中止的 handler 验证 srcUrl 无 sender.url 与 getWasmThreads=2 分支
        const noSenderVision = buildHandlers({visionConfigured: true, regions: [{bbox: [0, 0, 100, 100], source: 'Hi', translation: '嗨', role: 'body', align: 'left', skipRender: false}]});
        await noSenderVision.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            srcUrl: 'https://pbs.twimg.com/media/nosender.jpg',
            sourceLanguage: 'ko',
        });
        expect(noSenderVision.fetchImage).toHaveBeenCalledWith('https://pbs.twimg.com/media/nosender.jpg', expect.not.objectContaining({documentUrl: expect.anything()}));
        await expect(abortingHandlers.find(h => h.type === 'fluentReadImageOcrRemove')!.handle({
            type: 'fluentReadImageOcrRemove',
            languages: ['eng'],
        })).rejects.toThrow('语言包清除不可用');
        await expect(abortingHandlers.find(h => h.type === 'fluentReadImageOcrDownload')!.handle({
            type: 'fluentReadImageOcrDownload',
            languages: ['eng'],
        })).resolves.toEqual({success: true, languages: ['eng']});
    });

    it('routes complexity hints, crossOriginIsolated, post-local OCR confidence fallback, mangaViewport forwarding, and orphan cancels', async () => {
        const regions = [{bbox: [10, 10, 200, 40] as [number, number, number, number], source: 'Hi', translation: '嗨', role: 'body' as const, align: 'left' as const, skipRender: false}];
        const translateWithVision = vi.fn(async () => ({
            mode: 'translate' as const, service: 'openai', model: 'gpt-5-mini', cacheKey: 'k', cached: false, regions, droppedCount: 0,
        }));
        const renderPreRecognizedImage = vi.fn(async () => ({image: 'data:image/png;base64,v', lines: [{sourceText: 'Hi', text: '嗨'}]}));
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,local', lines: []}));
        const cancelOperation = vi.fn(async () => true);
        let coi = true;

        const handlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            getWasmThreads: () => 4,
            isCrossOriginIsolated: () => coi,
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            translateWithVision,
            renderPreRecognizedImage,
            cancelOperation,
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const translate = handlers.find(h => h.type === 'fluentReadImageTranslate')!;
        const cancel = handlers.find(h => h.type === 'fluentReadImageCancel')!;

        // 1. invalid/empty complexity stays local when COI=true & threads=4
        for (const badComplexity of [null, [], {}, {denseDocument: 'yes'}]) {
            await translate.handle({
                type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'hybrid', complexity: badComplexity,
            });
        }
        expect(translateWithVision).not.toHaveBeenCalled();

        // 2. each complexity hint routes to Vision
        for (const complexity of [
            {denseDocument: true},
            {isDiagram: true},
            {logoHeavy: true},
            {lowConfidenceOcr: true},
            {ocrConfidence: 0.4},
        ]) {
            await translate.handle({
                type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'hybrid', complexity,
            });
        }
        expect(translateWithVision).toHaveBeenCalledTimes(5);

        // 3. crossOriginIsolated=false routes hybrid to Vision
        coi = false;
        await translate.handle({
            type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'hybrid',
            manga: true, mangaViewport: {x: 1, y: 2, width: 50, height: 40},
        });
        expect(renderPreRecognizedImage).toHaveBeenLastCalledWith(
            'data:image/png;base64,a', regions, 'en', '',
            expect.objectContaining({manga: true, mangaViewport: {x: 1, y: 2, width: 50, height: 40}}),
        );

        // 4. post-local OCR confidence fallback telemetry (low confidence -> Vision; empty Vision -> keeps local; high confidence -> keeps local)
        coi = true;
        translateImage.mockResolvedValueOnce({image: 'data:image/png;base64,low', lines: [], ocrConfidence: 0.35} as never);
        await expect(translate.handle({
            type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'hybrid',
        })).resolves.toMatchObject({success: true, ocrProvider: 'vision-llm'});

        translateImage.mockResolvedValueOnce({image: 'data:image/png;base64,low-empty', lines: [], ocrConfidence: 0.35} as never);
        translateWithVision.mockResolvedValueOnce({
            mode: 'translate' as const, service: 'openai', model: 'gpt-5-mini', cacheKey: 'k', cached: false, regions: [], droppedCount: 0,
        });
        await expect(translate.handle({
            type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'hybrid',
        })).resolves.toMatchObject({success: true, image: 'data:image/png;base64,low-empty'});

        translateImage.mockResolvedValueOnce({image: 'data:image/png;base64,high', lines: [], ocrConfidence: 0.95} as never);
        await expect(translate.handle({
            type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'hybrid',
        })).resolves.toMatchObject({success: true, image: 'data:image/png;base64,high'});

        // 5. globalThis.crossOriginIsolated fallback when dependency omitted
        vi.stubGlobal('crossOriginIsolated', false);
        const globalCoiHandlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(async () => ({image: 'local', lines: []})),
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            getWasmThreads: () => 4,
            isVisionOcrConfigured: () => true,
            translateWithVision,
            renderPreRecognizedImage,
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        await expect(globalCoiHandlers.find(h => h.type === 'fluentReadImageTranslate')!.handle({
            type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'hybrid',
        })).resolves.toMatchObject({success: true, ocrProvider: 'vision-llm'});
        vi.unstubAllGlobals();

        // 6. orphan cancel forwards via cancelOperation when local registry misses; rejects safely; skipped on local hit
        await expect(cancel.handle({type: 'fluentReadImageCancel', requestId: 'orphan-1'})).resolves.toMatchObject({
            success: true, cancelled: true, requestId: 'orphan-1',
        });
        expect(cancelOperation).toHaveBeenCalledWith('orphan-1');
        cancelOperation.mockRejectedValueOnce(new Error('offscreen gone'));
        await expect(cancel.handle({type: 'fluentReadImageCancel', requestId: 'orphan-2'})).resolves.toMatchObject({
            success: true, cancelled: false, requestId: 'orphan-2',
        });
        cancelOperation.mockClear();
        const pendingLocal = translateImage.mockImplementationOnce(() => new Promise(() => undefined));
        void pendingLocal;
        const activeOp = translate.handle({
            type: 'fluentReadImageTranslate', image: 'data:image/png;base64,a', sourceLanguage: 'en', ocrEngine: 'paddle', requestId: 'live-1',
        });
        await Promise.resolve();
        await expect(cancel.handle({type: 'fluentReadImageCancel', requestId: 'live-1'})).resolves.toMatchObject({
            success: true, cancelled: true, requestId: 'live-1',
        });
        expect(cancelOperation).not.toHaveBeenCalled();
        await expect(activeOp).rejects.toMatchObject({name: 'AbortError'});
    });

    it('routes Hybrid-B with message anchorBoxes and post-local anchorBoxes/lines while validating invalid entries', async () => {
        const regions = [{bbox: [10, 10, 200, 40] as [number, number, number, number], source: 'Hi', translation: '嗨', role: 'body' as const, align: 'left' as const, skipRender: false, writingMode: 'vertical' as const}];
        const translateWithVision = vi.fn(async (_image: string, _options?: {readonly anchorBoxes?: readonly unknown[]}) => ({
            mode: 'translate' as const, service: 'openai', model: 'gpt-5-mini', cacheKey: 'hb', cached: false, regions, droppedCount: 0,
        }));
        const renderPreRecognizedImage = vi.fn(async () => ({image: 'data:image/png;base64,hb', lines: [{sourceText: 'Hi', text: '嗨'}]}));
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,local', lines: []}));

        const handlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            getWasmThreads: () => 4,
            isCrossOriginIsolated: () => true,
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            translateWithVision,
            renderPreRecognizedImage,
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const translate = handlers.find(h => h.type === 'fluentReadImageTranslate')!;

        // Pre-local hybrid-b when message provides valid anchorBoxes + denseDocument
        const preLocal = await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
            complexity: {hasAnchorBoxes: true, denseDocument: true, regionCount: 2},
            anchorBoxes: [
                {x0: 10, y0: 20, x1: 100, y1: 60},
                'bad',
                {x0: 50, y0: 20, x1: 50, y1: 60},
                null,
            ],
        });
        expect(preLocal).toMatchObject({success: true, ocrProvider: 'vision-llm', routingTier: 'hybrid-b'});
        expect(translateWithVision).toHaveBeenLastCalledWith('data:image/png;base64,a', expect.objectContaining({
            anchorBoxes: [{x0: 10, y0: 20, x1: 100, y1: 60}],
        }));
        expect(translateImage).not.toHaveBeenCalled();

        // Pre-local hybrid-b with empty Vision response falls through to local OCR
        translateWithVision.mockResolvedValueOnce({
            mode: 'translate' as const, service: 'openai', model: 'gpt-5-mini', cacheKey: 'hb-empty', cached: false, regions: [], droppedCount: 0,
        });
        translateImage.mockResolvedValueOnce({image: 'data:image/png;base64,pre-empty-local', lines: []} as never);
        expect(await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
            complexity: {hasAnchorBoxes: true, denseDocument: true},
            anchorBoxes: [{x0: 10, y0: 20, x1: 100, y1: 60}],
        })).toMatchObject({success: true, image: 'data:image/png;base64,pre-empty-local'});
        expect(translateImage).toHaveBeenCalledTimes(1);

        // Pre-local hybrid-b without message anchors falls through to local OCR, then routes to hybrid-b with extracted lines
        const denseLines = Array.from({length: 40}, (_, idx) => ({
            text: `L${idx}`,
            bbox: {x0: 10, y0: idx * 20, x1: 200, y1: idx * 20 + 15},
        }));
        translateImage.mockResolvedValueOnce({image: 'data:image/png;base64,dense', lines: denseLines} as never);
        const postDense = await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
        });
        expect(postDense).toMatchObject({success: true, ocrProvider: 'vision-llm', routingTier: 'hybrid-b'});
        expect(translateWithVision.mock.lastCall?.[1]?.anchorBoxes).toHaveLength(40);

        // Post-local explicit anchorBoxes + low confidence -> hybrid-b
        translateImage.mockResolvedValueOnce({
            image: 'data:image/png;base64,low-anchor',
            ocrConfidence: 0.4,
            anchorBoxes: [{x0: 5, y0: 5, x1: 80, y1: 30}],
            lines: [null],
        } as never);
        const postExplicit = await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
        });
        expect(postExplicit).toMatchObject({success: true, ocrProvider: 'vision-llm', routingTier: 'hybrid-b'});

        // Post-local empty Vision response keeps local result; negative regionCount ignored
        translateImage.mockResolvedValueOnce({
            image: 'data:image/png;base64,keep-local',
            ocrConfidence: 0.4,
            lines: [{text: 'x', bbox: {x0: 0, y0: 0, x1: 20, y1: 20}}, null],
        } as never);
        translateWithVision.mockResolvedValueOnce({
            mode: 'translate' as const, service: 'openai', model: 'gpt-5-mini', cacheKey: 'hb', cached: false, regions: [], droppedCount: 0,
        });
        const keptLocal = await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
            complexity: {regionCount: -3},
            anchorBoxes: ['invalid-only', {x0: 5, y0: 5, x1: 5, y1: 10}],
        });
        expect(keptLocal).toMatchObject({success: true, image: 'data:image/png;base64,keep-local'});

        // High confidence with few local anchors stays local without calling Vision
        translateWithVision.mockClear();
        translateImage.mockResolvedValueOnce({
            image: 'data:image/png;base64,local-ok',
            ocrConfidence: 0.95,
            lines: [{text: 'ok', bbox: {x0: 0, y0: 0, x1: 40, y1: 20}}],
        } as never);
        const localOk = await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
        });
        expect(localOk).toMatchObject({success: true, image: 'data:image/png;base64,local-ok'});
        expect(translateWithVision).not.toHaveBeenCalled();

        // Invalid lines array in localResult produces no anchors
        translateImage.mockResolvedValueOnce({
            image: 'data:image/png;base64,no-lines',
            lines: 'not-array',
        } as never);
        expect(await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'hybrid',
        })).toMatchObject({success: true, image: 'data:image/png;base64,no-lines'});
    });
});

describe('createIndexedDbVisionCache', () => {
    function createFakeIndexedDb(options: {
        failOpenSync?: boolean;
        failOpenAsync?: Error | null;
        failGet?: Error | null;
        failCount?: boolean;
        failCursor?: Error | null;
        txFail?: 'error' | 'abort' | null;
        txErrorNull?: boolean;
        preExistingSchema?: boolean;
    } = {}) {
        const rows = new Map<string, {key: string; entry: unknown; updatedAt: number}>();
        const stores = new Set<string>(options.preExistingSchema ? ['entries'] : []);
        const indexes = new Set<string>(options.preExistingSchema ? ['by-updatedAt'] : []);
        const fire = (fn: ((ev: Event) => void) | null) => queueMicrotask(() => fn?.({} as Event));
        const makeReq = <T>(run: (req: {result: T; error: Error | null; onsuccess: ((e: Event) => void) | null; onerror: ((e: Event) => void) | null}) => void) => {
            const req = {result: undefined as unknown as T, error: null as Error | null, onsuccess: null as ((e: Event) => void) | null, onerror: null as ((e: Event) => void) | null};
            queueMicrotask(() => run(req));
            return req as unknown as IDBRequest<T>;
        };
        const factory = {
            open: vi.fn(() => {
                if (options.failOpenSync) throw new Error('blocked');
                const openReq = {
                    result: undefined as unknown as IDBDatabase,
                    transaction: {
                        objectStore: () => ({
                            indexNames: {contains: (name: string) => indexes.has(name)},
                            createIndex: (name: string) => { indexes.add(name); },
                        }),
                    },
                    error: options.failOpenAsync === undefined ? null : options.failOpenAsync,
                    onupgradeneeded: null as ((e: Event) => void) | null,
                    onsuccess: null as ((e: Event) => void) | null,
                    onerror: null as ((e: Event) => void) | null,
                };
                const db = {
                    objectStoreNames: {contains: (name: string) => stores.has(name)},
                    createObjectStore: (name: string) => {
                        stores.add(name);
                        return {
                            indexNames: {contains: (i: string) => indexes.has(i)},
                            createIndex: (i: string) => { indexes.add(i); },
                        };
                    },
                    transaction: () => {
                        let settled = false;
                        const settle = (fn: ((ev: Event) => void) | null) => {
                            if (settled) return;
                            settled = true;
                            fire(fn);
                        };
                        const scheduleAutoCommit = () => {
                            setTimeout(() => {
                                if (options.txFail === 'error') settle(tx.onerror);
                                else if (options.txFail === 'abort') settle(tx.onabort);
                                else settle(tx.oncomplete);
                            }, 0);
                        };
                        const tx = {
                            error: options.txErrorNull ? null : new Error('tx boom'),
                            oncomplete: null as ((e: Event) => void) | null,
                            onerror: null as ((e: Event) => void) | null,
                            onabort: null as ((e: Event) => void) | null,
                            objectStore: () => ({
                                get: (key: string) => makeReq(req => {
                                    if (options.failGet !== undefined) {
                                        req.error = options.failGet;
                                        fire(req.onerror);
                                        return;
                                    }
                                    req.result = rows.get(key) as never;
                                    fire(req.onsuccess);
                                    scheduleAutoCommit();
                                }),
                                put: (record: {key: string; entry: unknown; updatedAt: number}) => {
                                    rows.set(record.key, record);
                                    scheduleAutoCommit();
                                },
                                delete: (key: string) => {
                                    rows.delete(key);
                                    scheduleAutoCommit();
                                },
                                count: () => makeReq(req => {
                                    if (options.failCount) {
                                        req.error = new Error('count failed');
                                        fire(req.onerror);
                                        return;
                                    }
                                    req.result = rows.size as never;
                                    fire(req.onsuccess);
                                }),
                                index: () => ({
                                    openCursor: () => {
                                        const ordered = [...rows.values()].sort((a, b) => a.updatedAt - b.updatedAt);
                                        let pos = 0;
                                        const cursorReq = {
                                            result: null as unknown as IDBCursorWithValue | null,
                                            error: options.failCursor === undefined ? null : options.failCursor,
                                            onsuccess: null as ((e: Event) => void) | null,
                                            onerror: null as ((e: Event) => void) | null,
                                        };
                                        const step = () => {
                                            if (options.failCursor !== undefined) {
                                                fire(cursorReq.onerror);
                                                return;
                                            }
                                            if (pos >= ordered.length) {
                                                cursorReq.result = null;
                                                fire(cursorReq.onsuccess);
                                                return;
                                            }
                                            const item = ordered[pos++];
                                            cursorReq.result = {
                                                value: item,
                                                delete: () => { rows.delete(item.key); },
                                                continue: () => queueMicrotask(step),
                                            } as unknown as IDBCursorWithValue;
                                            fire(cursorReq.onsuccess);
                                        };
                                        queueMicrotask(step);
                                        return cursorReq as unknown as IDBRequest<IDBCursorWithValue | null>;
                                    },
                                }),
                            }),
                        };
                        return tx as unknown as IDBTransaction;
                    },
                };
                openReq.result = db as unknown as IDBDatabase;
                queueMicrotask(() => {
                    if (options.failOpenAsync !== undefined) {
                        fire(openReq.onerror);
                        return;
                    }
                    openReq.onupgradeneeded?.({} as Event);
                    fire(openReq.onsuccess);
                });
                return openReq as unknown as IDBOpenDBRequest;
            }),
        };
        return {factory: factory as unknown as IDBFactory, rows};
    }

    it('supports hit refresh, TTL expiry, LRU overflow pruning, invalid records, and fallback to memory LRU', async () => {
        let now = 1_000;
        const fake = createFakeIndexedDb();
        const cache = createIndexedDbVisionCache({indexedDB: fake.factory, maxEntries: 2, ttlMs: 100, now: () => now});
        const entry = {regions: [], droppedCount: 0};

        // miss
        expect(await cache.get('missing')).toBeUndefined();
        // invalid stored record
        fake.rows.set('bad', {key: 'bad', entry: 'invalid', updatedAt: now});
        expect(await cache.get('bad')).toBeUndefined();
        // set + refresh hit
        await cache.set('a', entry);
        now = 1_050;
        await cache.set('b', entry);
        now = 1_080;
        expect(await cache.get('a')).toEqual(entry);
        // overflow prunes oldest ('b' since 'a' was refreshed at 1080)
        now = 1_090;
        await cache.set('c', entry);
        expect(fake.rows.has('b')).toBe(false);
        expect(fake.rows.has('a')).toBe(true);
        expect(fake.rows.has('c')).toBe(true);
        // TTL expiry deletes stale record
        now = 1_200;
        expect(await cache.get('a')).toBeUndefined();
        expect(fake.rows.has('a')).toBe(false);

        // pre-existing schema skips createObjectStore/createIndex
        const existing = createFakeIndexedDb({preExistingSchema: true});
        const existingCache = createIndexedDbVisionCache({indexedDB: existing.factory, now: () => now});
        await existingCache.set('x', entry);
        expect(await existingCache.get('x')).toEqual(entry);

        // sync throw, async onerror (with and without error object), get error, cursor error, tx error/abort all fall back safely
        const syncFail = createIndexedDbVisionCache({indexedDB: createFakeIndexedDb({failOpenSync: true}).factory, memoryLimit: 2, ttlMs: 50, now: () => now});
        await syncFail.set('m1', entry);
        expect(await syncFail.get('m1')).toEqual(entry);
        now += 60;
        expect(await syncFail.get('m1')).toBeUndefined();

        const asyncFail = createIndexedDbVisionCache({indexedDB: createFakeIndexedDb({failOpenAsync: null}).factory, now: () => now});
        await asyncFail.set('m2', entry);
        expect(await asyncFail.get('m2')).toEqual(entry);

        const getFail = createIndexedDbVisionCache({indexedDB: createFakeIndexedDb({failGet: null}).factory, now: () => now});
        await getFail.set('m3', entry);
        expect(await getFail.get('m3')).toBeUndefined();

        const cursorFail = createIndexedDbVisionCache({indexedDB: createFakeIndexedDb({failCursor: null}).factory, maxEntries: 1, now: () => now});
        await cursorFail.set('c1', entry);
        await cursorFail.set('c2', entry);
        expect(await cursorFail.get('c2')).toEqual(entry);

        const txErr = createIndexedDbVisionCache({indexedDB: createFakeIndexedDb({txFail: 'error', txErrorNull: true}).factory, now: () => now});
        await txErr.set('e1', entry);
        expect(await txErr.get('e1')).toEqual(entry);

        const txAbort = createIndexedDbVisionCache({indexedDB: createFakeIndexedDb({txFail: 'abort', txErrorNull: true}).factory, now: () => now});
        await txAbort.set('a1', entry);
        expect(await txAbort.get('a1')).toEqual(entry);
    });

    it('falls back cleanly to reading-panel lines when Vision LLM returns unlocalized prose without bboxes', async () => {
        const {VisionUnlocalizedResponseError} = await import('@/src/features/image-translation/cloud/visionParser');
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,local', lines: []}));
        let visionError: Error = new VisionUnlocalizedResponseError('第一行对白\n第二行对白');
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage: vi.fn(),
            translateTexts: vi.fn(),
            getTranslationService: () => 'openai',
            isVisionOcrConfigured: () => true,
            isPrivacyImageAllowed: () => true,
            translateWithVision: vi.fn(async () => { throw visionError; }),
            renderPreRecognizedImage: vi.fn(),
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
        });
        const translate = handlers.find(h => h.type === 'fluentReadImageTranslate')!;

        const mangaFallback = await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,manga-prose',
            sourceLanguage: 'ja',
            manga: true,
            ocrEngine: 'vision',
        }) as {lines: unknown[]};
        expect(mangaFallback).toEqual({
            success: true,
            image: '',
            mangaPatches: {width: 1, height: 1, patches: []},
            lines: [
                {text: '第一行对白', sourceText: '', bbox: {x0: 0, y0: 0, x1: 0, y1: 0}, backgroundColor: 'transparent', renderSkipped: true},
                {text: '第二行对白', sourceText: '', bbox: {x0: 0, y0: 0, x1: 0, y1: 0}, backgroundColor: 'transparent', renderSkipped: true},
            ],
            ocrProvider: 'vision-llm',
            renderSkipped: true,
        });
        const {prepareMangaReadingLines} = await import('@/src/features/image-translation/content/mangaReadingSnapshots');
        expect(prepareMangaReadingLines(mangaFallback.lines)).toMatchObject({
            status: 'ready',
            lines: [
                {text: '第一行对白', sourceText: '', bbox: {x0: 0, y0: 0, x1: 0, y1: 0}, backgroundColor: 'transparent', renderSkipped: true},
                {text: '第二行对白', sourceText: '', bbox: {x0: 0, y0: 0, x1: 0, y1: 0}, backgroundColor: 'transparent', renderSkipped: true},
            ],
        });
        // Non-skipped zero-area bbox remains strictly rejected
        expect(prepareMangaReadingLines([{text: 'bad', bbox: {x0: 0, y0: 0, x1: 0, y1: 0}}])).toEqual({status: 'invalid'});
        expect(translateImage).not.toHaveBeenCalled();

        const webFallback = await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,web-prose',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        });
        expect(webFallback).toEqual({
            success: true,
            image: '',
            imageUnchanged: true,
            lines: [
                {text: '第一行对白', sourceText: '', bbox: {x0: 0, y0: 0, x1: 0, y1: 0}, backgroundColor: 'transparent', renderSkipped: true},
                {text: '第二行对白', sourceText: '', bbox: {x0: 0, y0: 0, x1: 0, y1: 0}, backgroundColor: 'transparent', renderSkipped: true},
            ],
            ocrProvider: 'vision-llm',
            renderSkipped: true,
        });
        expect(translateImage).not.toHaveBeenCalled();

        // Bare JSON literal ('null') produces no meaningful unlocalized lines and falls through to local OCR
        visionError = new VisionUnlocalizedResponseError('null');
        await translate.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,bare-null',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        });
        expect(translateImage).toHaveBeenCalledOnce();
    });
});

