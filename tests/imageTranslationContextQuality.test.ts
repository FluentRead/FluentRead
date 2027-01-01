/**
 * @file tests/imageTranslationContextQuality.test.ts
 * 验证图片翻译的编号标签放行、整图源语言固定、AI 有界多段与标题上下文、非原生并发池、免费池单线路整图一致性以及 Google 界面对话框标签分组协议。
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    createImageTranslationBackgroundHandlers,
    IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
    type ImageTranslationBackgroundDependencies,
} from '@/src/features/image-translation/background/handlers';
import {normalizeMangaLocalSoftBreaks} from '@/src/features/image-translation/background/imageTextTranslator';
import {getAlignedImageLabelSlots} from '@/src/features/image-translation/labelContext';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';
import {createGoogleImageContext, parseGoogleImageContext} from '@/src/providers/translation/googleImageContext';
import {Config} from '@/src/core/config/model';
import {customModelString, resolveConfiguredModel, servicesType} from '@/src/core/config/catalog';
import {createTranslationBroker} from '@/src/services/translation/broker';
import {
    attachTranslationGlossaryContext,
    getImageLabelSlots,
    isImageTextBatch,
} from '@/src/services/translation/requestSnapshot';
import type {TranslationProvider, TranslationProviderRequest, TranslationRequestMessage} from '@/src/services/translation/types';
import {providerConfigFixture} from './helpers/providerSnapshot';

const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
    return {promise, resolve, reject};
};

function setupHandlers(extra: Partial<ImageTranslationBackgroundDependencies> = {}) {
    const translateTexts = vi.fn(async (request: {origin: string | string[]}) =>
        Array.isArray(request.origin) ? request.origin.map(text => `译:${text}`) : `译:${request.origin}`);
    const dependencies: ImageTranslationBackgroundDependencies = {
        assertLanguagesDownloaded: vi.fn(async () => undefined),
        translateImage: vi.fn(async () => ({image: 'data:image/png,x', lines: []})),
        fetchImage: vi.fn(async () => 'data:image/png;base64,x'),
        getTranslationService: () => 'google',
        supportsBatchTranslation: () => false,
        translateTexts,
        downloadLanguages: vi.fn(async () => undefined),
        markLanguagesDownloaded: vi.fn(async () => []),
        ...extra,
    };
    const handlers = createImageTranslationBackgroundHandlers(dependencies);
    const textHandler = handlers.find(handler => handler.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!;
    return {dependencies, translateTexts: dependencies.translateTexts as ReturnType<typeof vi.fn>, textHandler};
}

function createBrokerFixture(service: string, provider: TranslationProvider, extraConfig: Partial<Config> = {}) {
    const current = Object.assign(new Config(), {
        service, from: 'auto', to: 'zh-Hans', useCache: false, enableAIContext: false, ...extraConfig,
    });
    const broker = createTranslationBroker({
        ready: Promise.resolve(),
        getConfig: () => current,
        providers: {[service]: provider},
        cache: {get: async () => null, set: async () => true, clear: async () => {}, cleanup: async () => {}},
        serviceTypes: servicesType,
        endpointResolver: {resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://fixture.invalid/v1'}), aiSdkTransportProfile: 'fixture'},
        promptBuilder: {buildPageSummaryPrompt: text => text, buildPageSummarySystemPrompt: () => ''},
        getMissingCredentialMessage: () => null,
        getTranslationLanguages: override => ({
            sourceLanguage: override?.sourceLanguage ?? current.from,
            targetLanguage: override?.targetLanguage ?? current.to,
        }),
        resolveConfiguredModel,
        buildTranslationCacheKey: identity => JSON.stringify(identity),
        logger: {warn: vi.fn()},
    });
    return {config: current, broker};
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
});

describe('1. 编号界面标签放行与技术标识过滤', () => {
    it('放行首字母大写常用界面序号标签，同时保留技术版本号、网址和硬件型号过滤', async () => {
        const {textHandler, translateTexts} = setupHandlers({
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        const texts = [
            'Layer 2', 'Plate 1', 'Step 2', 'Page 3', 'Option 1', 'Item 4', 'Tab 1', 'Nozzle 1', 'Room 101',
            'GPT-4', 'TLS 1.3', 'v2.1', 'USB3', 'X1C', 'H2D', 'SGLang 0.5.21', 'https://example.com', '22%', 'Claude 3.5 Sonnet',
        ];
        const response = await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts}) as {
            success: boolean; translations: string[];
        };
        expect(response.success).toBe(true);
        const sent = translateTexts.mock.calls[0]![0].origin as string[];
        expect(sent).toEqual(['Layer 2', 'Plate 1', 'Step 2', 'Page 3', 'Option 1', 'Item 4', 'Tab 1', 'Nozzle 1', 'Room 101']);
        expect(response.translations.slice(0, 9)).toEqual(sent.map(text => `译:${text}`));
        expect(response.translations.slice(9)).toEqual(texts.slice(9));
    });
});

describe('2. auto 源语下的整图语言固定', () => {
    const plateSettingsDialog = [
        'Plate Settings', 'Plate type', 'Same as Global Plate Type', 'Print sequence',
        'Same as Global Print Sequence', 'Spiral vase', 'Same as Global',
        'First layer filament sequence', 'Auto', 'Other layer filament sequence',
        'Customize', 'Layer', 'to', 'End', 'OK', 'Cancel',
    ];
    const slicingResultTable = [
        'Filament', 'Model', 'Flush', 'Tower', 'Total', 'Weight', 'Cost',
        'Print time', 'Model printing time', 'Total time', 'Estimated cost',
    ];

    it.each(['google', 'microsoft', 'freeTranslation', 'openai', 'bilibili'] as const)(
        '真实 16 项 Plate Settings 对话框（无人工 prose 句）在 from=auto 时为 %s 固定 sourceLanguage=en',
        async service => {
            const {textHandler, translateTexts} = setupHandlers({
                getTranslationService: () => service,
                supportsNativeBatch: id => id === 'google' || id === 'microsoft' || id === 'freeTranslation',
                supportsAIMultiSegment: id => id === 'openai',
                getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
            });
            await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: plateSettingsDialog});
            expect(translateTexts).toHaveBeenCalled();
            for (const [request] of translateTexts.mock.calls) {
                expect(request.sourceLanguage).toBe('en');
            }
        },
    );

    it('真实 Slicing Result 表格固定 en；德/法/西语界面、含重音字符或非英文功能词绝不误固定为 en', async () => {
        const {textHandler, translateTexts} = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: slicingResultTable});
        expect(translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'en'});

        translateTexts.mockClear();
        await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: [...slicingResultTable, 'with', 'von']});
        expect(translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'en'});

        const nonEnglishGuardrails = [
            ['Einstellungen', 'Drucken', 'Schicht', 'Automatisch', 'Abbrechen'],
            ['Paramètres', 'Séquence', 'Annuler'],
            ['Configuración', 'Secuencia', 'Cancelar'],
            // 含非 ASCII 拉丁变音字母即使统计猜英文也不走英文兜底
            [...slicingResultTable, 'Café'],
            // 词数足但 ASCII 字母少于 20（franc 猜 en 但字母总量不足 20）
            ['Print', 'Type', 'Weight', 'Ok'],
            // 含德语功能词压过英文功能词
            [...slicingResultTable, 'mit', 'von'],
        ];
        for (const texts of nonEnglishGuardrails) {
            translateTexts.mockClear();
            await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts});
            expect(translateTexts.mock.calls[0]![0].sourceLanguage).not.toBe('en');
        }

        // 目标语言就是 en 时不固定 sourceLanguage=en
        const toEnglish = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'en'}),
        });
        await toEnglish.textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: slicingResultTable});
        expect(toEnglish.translateTexts.mock.calls[0]![0]).not.toHaveProperty('sourceLanguage');
    });

    it('兼容日文 Han+Kana、韩文 Hangul+Han 与英文单字母希腊单位符号，仍拒绝真正混合文字体系', async () => {
        // 日文漫画（Han + Kana）固定 ja 且为 localTranslation 提供同图检测上下文
        const jaLocal = setupHandlers({
            getTranslationService: () => 'localTranslation',
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        const jaTexts = ['こんにちは世界', '次のページへ進みましょう。', '右'];
        await jaLocal.textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: jaTexts});
        const jaRequests = jaLocal.translateTexts.mock.calls.map(([req]) => req);
        expect(jaRequests.every(req => req.sourceLanguage === 'ja')).toBe(true);
        expect(jaRequests.find(req => req.origin === '右')?.sourceLanguageDetectionText).toBe(jaTexts.join('\n'));

        // 韩文含汉字（Hangul + Han）固定 ko
        const koBatch = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        await koBatch.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['韓國語 설정 안내입니다.', '확인'],
        });
        expect(koBatch.translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'ko'});

        // 英文带单字母希腊单位（μ、Ω）仍固定 en
        const greekUnit = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        await greekUnit.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Layer height 200 μm', 'Resistance 10 Ω', 'Select the plate type for this print job.', 'Auto'],
        });
        expect(greekUnit.translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'en'});

        // 真正混合文字（假名 + 谚文、英文 + 多字母希腊词、单独单字母希腊符号）不固定
        const mixedCases = [
            ['こんにちは世界', '안녕하세요'],
            ['Plate Settings', 'Ρυθμίσεις'],
            ['Ω'],
        ];
        for (const texts of mixedCases) {
            greekUnit.translateTexts.mockClear();
            await greekUnit.textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts});
            expect(greekUnit.translateTexts.mock.calls[0]![0]).not.toHaveProperty('sourceLanguage');
        }
    });

    it('受信术语上下文携带 sourceLanguage=auto 时同样固定为整图语言，显式源语、混合文字或与目标同语不覆盖', async () => {
        const {textHandler, translateTexts} = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-CN'}),
        });

        // 受信上下文 sourceLanguage=auto -> 固定 en
        const autoMessage = attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: plateSettingsDialog,
            sourceLanguage: 'auto',
            glossaryRevision: 'rev-1',
        }, {context: 'page', pageUrl: 'https://example.test'});
        await textHandler.handle(autoMessage);
        expect(translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'en', glossaryRevision: 'rev-1'});

        // 受信上下文显式 sourceLanguage=fr -> 不覆盖
        translateTexts.mockClear();
        const explicitMessage = attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: plateSettingsDialog,
            sourceLanguage: 'fr',
            glossaryRevision: 'rev-1',
        }, {context: 'page'});
        await textHandler.handle(explicitMessage);
        expect(translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'fr'});

        // 混合脚本（拉丁 + 西里尔） -> 不固定
        translateTexts.mockClear();
        await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Plate Settings', 'Настройки печати для этого документа'],
        });
        expect(translateTexts.mock.calls[0]![0]).not.toHaveProperty('sourceLanguage');

        // 单独无法识别短词 -> 不固定
        translateTexts.mockClear();
        await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Auto']});
        expect(translateTexts.mock.calls[0]![0]).not.toHaveProperty('sourceLanguage');

        // 显式非 auto 的 glossaryConfig.from -> 不覆盖
        const explicitFrom = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'de', to: 'zh-Hans'}),
        });
        await explicitFrom.textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: plateSettingsDialog});
        expect(explicitFrom.translateTexts.mock.calls[0]![0]).not.toHaveProperty('sourceLanguage');

        // 无目标语言且 glossaryConfig.from=auto -> 仍可固定
        const noTarget = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: ''}),
        });
        await noTarget.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Select the plate type for this print job.', 'Auto'],
        });
        expect(noTarget.translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'en'});

        const sameTarget = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'en'}),
        });
        const sameTargetMsg = attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Select the plate type for this print job.', 'Auto'],
            sourceLanguage: 'auto',
            glossaryRevision: 'rev-mismatch',
        }, {context: 'page'});
        await sameTarget.textHandler.handle(sameTargetMsg);
        expect(sameTarget.translateTexts.mock.calls[0]![0]).toMatchObject({sourceLanguage: 'auto'});
    });
});

describe('3. 提示词 AI 有界多段、标题上下文、协议回退与非原生并发池', () => {
    it('12 项对话框在单次 aiMultiSegment 调用中完成：开启 AI 上下文附带 <=240 字符 pageContext，关闭开关时不泄露标题且不强开 enableAIContext', async () => {
        const provider = vi.fn(async (request: TranslationProviderRequest) => {
            const parsed = JSON.parse(String(request.origin)) as [number, string][];
            return JSON.stringify(parsed.map(([index, text]) => [index, `中:${text}`]));
        });
        const {config, broker} = createBrokerFixture('openai', provider, {enableAIContext: true});
        const {textHandler} = setupHandlers({
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => true,
            supportsNativeBatch: () => false,
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => config.enableAIContext,
            getGlossaryConfig: () => config,
            translateTexts: request => broker.translateWithCache(request as TranslationRequestMessage),
        });
        const labels = [
            'Plate Settings', 'Select the plate type for this print job.', 'Print sequence', 'Spiral vase',
            'First layer filament sequence', 'Auto', 'Customize', 'Layer 2',
            'Plate 1', 'OK', 'Cancel', 'Auto',
        ];
        const result = await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: labels,
            title: '  3D Slicer\n\tSettings   Dialog  ',
        }) as {success: boolean; translations: string[]};
        expect(result.success).toBe(true);
        expect(result.translations).toEqual(labels.map(label => `中:${label}`));
        expect(provider).toHaveBeenCalledOnce();
        const providerRequest = provider.mock.calls[0]![0];
        expect(providerRequest.pageContext).toContain('Page title: 3D Slicer Settings Dialog');
        expect(providerRequest.pageContext).toContain('<discourse_evidence>');
        expect(providerRequest.pageContext).toContain('same image UI dialog');
        expect(providerRequest.sourceLanguage).toBe('en');

        // 用户关闭 enableAIContext 时仍走单次 aiMultiSegment，但不得附带宿主页面标题、UI 语境或强开 enableAIContext
        provider.mockClear();
        config.enableAIContext = false;
        const optOut = setupHandlers({
            getTranslationService: () => 'openai',
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => false,
        });
        await optOut.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Plate Settings', 'Plate type', 'Auto', 'OK', 'Cancel'],
            title: 'Private Host Page Title',
        });
        expect(optOut.translateTexts.mock.calls[0]![0]).toMatchObject({aiMultiSegment: true, pageContext: ''});
        expect(optOut.translateTexts.mock.calls[0]![0]).not.toHaveProperty('enableAIContext');
        expect(optOut.translateTexts.mock.calls[0]![0]).not.toHaveProperty('discourseContext');

        // 奇数段短 UI 对话框附带一致性提示；长段正文与漫画不附带 UI 对话框提示
        const uiCheck = setupHandlers({
            getTranslationService: () => 'openai',
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => true,
        });
        await uiCheck.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Plate Settings', 'Auto', 'Cancel'],
            title: '',
        });
        expect(String(uiCheck.translateTexts.mock.calls[0]![0].discourseContext)).toContain('same image UI dialog');

        uiCheck.translateTexts.mockClear();
        await uiCheck.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: [
                'This is a long explanatory paragraph describing slicing workflow details.',
                'Another long explanatory paragraph describing dual nozzle filament grouping.',
                'Third long explanatory paragraph describing printer calibration procedures.',
            ],
            title: '',
        });
        expect(String(uiCheck.translateTexts.mock.calls[0]![0].discourseContext)).not.toContain('same image UI dialog');
        expect(String(uiCheck.translateTexts.mock.calls[0]![0].discourseContext)).toContain('split lines or fragments');

        uiCheck.translateTexts.mockClear();
        const mangaUiMessage = attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Go!', 'Wait!', 'Stop!'],
            sourceLanguage: 'en',
            glossaryRevision: 'rev-m',
            manga: true,
        }, {context: 'page'});
        await uiCheck.textHandler.handle(mangaUiMessage);
        expect(uiCheck.translateTexts.mock.calls[0]![0]).toMatchObject({mangaContext: true});
        expect(String(uiCheck.translateTexts.mock.calls[0]![0].discourseContext)).not.toContain('same image UI dialog');
        expect(String(uiCheck.translateTexts.mock.calls[0]![0].discourseContext)).toContain('comic/manga text');
    });

    it('超长标题按 Unicode 码点截断至 240 字符且不拆断代理对，空标题不附加 pageContext', async () => {
        const {textHandler, translateTexts} = setupHandlers({
            getTranslationService: () => 'openai',
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => true,
        });
        const emojiTitle = 'A'.repeat(227) + '😀' + 'Z';
        await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Hello'], title: emojiTitle});
        const pageContext = translateTexts.mock.calls[0]![0].pageContext as string;
        expect(pageContext.length).toBeLessThanOrEqual(240);
        expect(pageContext).toBe('Page title: ' + 'A'.repeat(227));
        expect(/[\uD800-\uDBFF]$/u.test(pageContext)).toBe(false);

        translateTexts.mockClear();
        await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Hello'], title: '   \n\t  '});
        expect(translateTexts.mock.calls[0]![0]).toMatchObject({pageContext: '', aiMultiSegment: true, enableAIContext: true});
    });

    it('超过 24 段或 3500 字符时自动分块调用 aiMultiSegment 并按原序回填', async () => {
        const {textHandler, translateTexts} = setupHandlers({
            getTranslationService: () => 'openai',
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => true,
        });
        const manyLabels = ['OpenAI API', ...Array.from({length: 25}, (_, index) => `Option label ${index + 1}`)];
        const resCount = await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: manyLabels,
            title: 'Docs',
            pageContext: {alt: 'API diagram', figcaption: 'Fig 2', surroundingContext: 'Context text'},
            forceRetranslate: true,
        }) as {
            translations: string[];
        };
        expect(translateTexts).toHaveBeenCalledTimes(2);
        expect(translateTexts.mock.calls[0]![0].origin).toHaveLength(24);
        expect(translateTexts.mock.calls[1]![0].origin).toHaveLength(2);
        expect(translateTexts.mock.calls[0]![0]).toMatchObject({aiMultiSegment: true, enableAIContext: true, useCache: false});
        expect(String(translateTexts.mock.calls[0]![0].pageContext)).toContain('Image alt text: API diagram');
        expect(String(translateTexts.mock.calls[1]![0].discourseContext)).toContain('Keep terminology consistent');
        expect(String(translateTexts.mock.calls[1]![0].discourseContext)).toContain('OpenAI API');
        expect(resCount.translations).toEqual(manyLabels.map(label => `译:${label}`));

        translateTexts.mockClear();
        const longTexts = ['A'.repeat(2000) + '.', 'B'.repeat(2000) + '.'];
        await textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: longTexts});
        expect(translateTexts).toHaveBeenCalledTimes(2);
        expect(translateTexts.mock.calls[0]![0].origin).toEqual([longTexts[0]]);
        expect(translateTexts.mock.calls[1]![0].origin).toEqual([longTexts[1]]);

        // 覆盖结构化 pageContext 的超长截断、空字段、无 supportsAIMultiSegment 时携带 extra metadata 以及 manga/non-string worker 分支
        const extraMeta = setupHandlers({
            getTranslationService: () => 'openai',
            isTextContextEnabled: () => true,
        });
        await extraMeta.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['One', 'Two'],
            title: 'Fallback Title',
            pageContext: {title: '   ', alt: 'A'.repeat(200), figcaption: 'F'.repeat(120), surroundingContext: 'S'.repeat(120)},
            bypassTranslationCache: true,
        });
        expect(String(extraMeta.translateTexts.mock.calls[0]![0].pageContext).length).toBeLessThanOrEqual(240);
        expect(extraMeta.translateTexts.mock.calls[0]![0].useCache).toBe(false);
        extraMeta.translateTexts.mockClear();
        await extraMeta.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['One'],
            title: '',
            pageContext: {alt: 'Alt only'},
        });
        expect(String(extraMeta.translateTexts.mock.calls[0]![0].pageContext)).toContain('Alt only');
        extraMeta.translateTexts.mockClear();
        await extraMeta.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['One'],
            title: '',
            pageContext: {},
        });
        expect(extraMeta.translateTexts.mock.calls[0]![0].pageContext).toBe('');

        const mangaFallback = setupHandlers({
            getTranslationService: () => 'openai',
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => true,
            translateTexts: vi.fn(async (req: {aiMultiSegment?: boolean}) => {
                if (req.aiMultiSegment) throw Object.assign(new Error('bad'), {name: 'AIMultiSegmentResponseError'});
                return '漫画译文';
            }),
        });
        await mangaFallback.textHandler.handle(attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Hi', 'Bye'],
            sourceLanguage: 'en',
            glossaryRevision: 'rev-1',
            manga: true,
        }, {context: 'page'}));
        const nonStringWorker = setupHandlers({
            getTranslationService: () => 'openai',
            isTextContextEnabled: () => true,
            translateTexts: vi.fn(async () => ['not-a-string']),
        });
        await expect(nonStringWorker.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Single line'],
        })).rejects.toThrow('provider 未返回字符串译文');
    });

    it('aiMultiSegment 遇到协议/槽位错误或畸形返回时优雅回退至并行逐段池，并遵守 AI 上下文开关；非协议错误直接失败', async () => {
        const fallbackErrors: unknown[] = [
            Object.assign(new Error('bad protocol'), {name: 'AIMultiSegmentResponseError'}),
            Object.assign(new Error('repair failed'), {code: 'AI_MULTI_SEGMENT_REPAIR_FAILED'}),
            Object.assign(new Error('slot invalid'), {code: 'TRANSLATION_SLOT_RESPONSE_INVALID'}),
            'malformed-response',
        ];
        for (const failure of fallbackErrors) {
            const translateTexts = vi.fn(async (request: {origin: string | string[]; aiMultiSegment?: boolean; discourseContext?: string}) => {
                if (request.aiMultiSegment) {
                    if (failure === 'malformed-response') return [' '];
                    throw failure;
                }
                return `回退:${request.origin}`;
            });
            const {textHandler} = setupHandlers({
                getTranslationService: () => 'openai',
                supportsAIMultiSegment: () => true,
                isTextContextEnabled: () => true,
                translateTexts,
            });
            const res = await textHandler.handle({
                type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
                texts: ['Plate type', 'Auto'],
                title: 'Slicer Settings',
            }) as {success: boolean; translations: string[]};
            expect(res).toEqual({success: true, translations: ['回退:Plate type', '回退:Auto']});
            expect(translateTexts).toHaveBeenCalledTimes(3);
            const fallbackRequest = translateTexts.mock.calls[1]![0];
            expect(fallbackRequest).toMatchObject({
                pageContext: 'Page title: Slicer Settings',
                enableAIContext: true,
            });
            expect(JSON.parse(String(fallbackRequest.discourseContext))).toMatchObject({
                version: 1,
                section: 'image-ocr',
                evidence: [expect.objectContaining({kind: 'nearby', source: 'Auto'})],
            });
        }

        // 关闭 AI 上下文时，aiMultiSegment 回退逐段池也不得强开 enableAIContext 或携带宿主标题/邻文
        const optOutTranslate = vi.fn(async (request: {origin: string | string[]; aiMultiSegment?: boolean}) => {
            if (request.aiMultiSegment) throw Object.assign(new Error('bad protocol'), {name: 'AIMultiSegmentResponseError'});
            return `回退:${request.origin}`;
        });
        const optOutFallback = setupHandlers({
            getTranslationService: () => 'openai',
            supportsAIMultiSegment: () => true,
            isTextContextEnabled: () => false,
            translateTexts: optOutTranslate,
        });
        await expect(optOutFallback.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Plate type', 'Auto'],
            title: 'Private Page Title',
        })).resolves.toEqual({success: true, translations: ['回退:Plate type', '回退:Auto']});
        expect(optOutTranslate.mock.calls[1]![0]).toMatchObject({pageContext: ''});
        expect(optOutTranslate.mock.calls[1]![0]).not.toHaveProperty('enableAIContext');
        expect(optOutTranslate.mock.calls[1]![0]).not.toHaveProperty('discourseContext');

        // 非协议错误（HTTP 500 或非对象错误）不得静默回退
        for (const hardError of [new Error('HTTP 500'), 'network down']) {
            const translateTexts = vi.fn(async () => { throw hardError; });
            const {textHandler} = setupHandlers({
                getTranslationService: () => 'openai',
                supportsAIMultiSegment: () => true,
                translateTexts,
            });
            await expect(textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Plate type', 'Auto']}))
                .rejects.toThrow('图片文字批量翻译失败');
            expect(translateTexts).toHaveBeenCalledOnce();
        }
    });

    it('非原生非 AI 服务（如 bilibili）走 6 并发逐段池而非串行数组循环，组合 AI 成员携带页面标题上下文', async () => {
        const waits = new Map<string, ReturnType<typeof deferred<string>>>();
        const translateTexts = vi.fn((request: {origin: string | string[]}) => {
            expect(Array.isArray(request.origin)).toBe(false);
            const gate = deferred<string>();
            waits.set(request.origin as string, gate);
            return gate.promise;
        });
        const {textHandler} = setupHandlers({
            getTranslationService: () => 'bilibili',
            supportsBatchTranslation: () => true,
            supportsNativeBatch: () => false,
            supportsAIMultiSegment: () => false,
            translateTexts,
        });
        const items = Array.from({length: 8}, (_, index) => `Button item ${index + 1}`);
        const pending = textHandler.handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: items});
        await vi.waitFor(() => expect(waits.size).toBe(6));
        for (const [key, gate] of waits) gate.resolve(`译:${key}`);
        await vi.waitFor(() => expect(waits.size).toBe(8));
        waits.get(items[6]!)!.resolve(`译:${items[6]}`);
        waits.get(items[7]!)!.resolve(`译:${items[7]}`);
        await expect(pending).resolves.toEqual({success: true, translations: items.map(item => `译:${item}`)});

        // 组合服务含 AI 成员时（supportsAIMultiSegment 返回 false 但 isTextContextEnabled 返回 true）附带标题与邻文
        const compositeCalls: Array<Record<string, unknown>> = [];
        const composite = setupHandlers({
            getTranslationService: () => 'composite:images',
            supportsNativeBatch: () => false,
            supportsAIMultiSegment: () => false,
            isTextContextEnabled: () => true,
            translateTexts: vi.fn(async request => {
                compositeCalls.push(request as unknown as Record<string, unknown>);
                return `译:${request.origin}`;
            }),
        });
        await composite.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Plate type', 'Auto'],
            title: 'Printer Settings',
        });
        expect(compositeCalls[0]).toMatchObject({
            pageContext: 'Page title: Printer Settings',
            enableAIContext: true,
        });
        expect(JSON.parse(String(compositeCalls[0]!.discourseContext))).toMatchObject({
            version: 1,
            section: 'image-ocr',
            evidence: [expect.objectContaining({kind: 'nearby', source: 'Auto'})],
        });
    });

    it('freeTranslation 批次经 handler 预先去重并重映射 imageLabelSlots，Google 批次折叠重复独立 pre 槽位同时保留标签与句序', async () => {
        const {textHandler, translateTexts} = setupHandlers({
            getTranslationService: () => 'freeTranslation',
            supportsNativeBatch: service => service === 'freeTranslation',
            supportsAIMultiSegment: () => false,
        });
        const freeRes = await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Plate Settings', 'Auto', 'Auto', 'Cancel'],
            imageLabelSlots: [0, 1, 2, 3],
        }) as {translations: string[]};
        expect(translateTexts).toHaveBeenCalledOnce();
        const request = translateTexts.mock.calls[0]![0];
        expect(request.origin).toEqual(['Plate Settings', 'Auto', 'Cancel']);
        expect(isImageTextBatch(request)).toBe(true);
        expect(getImageLabelSlots(request)).toEqual([0, 1, 2]);
        expect(freeRes.translations).toEqual(['译:Plate Settings', '译:Auto', '译:Auto', '译:Cancel']);

        translateTexts.mockClear();
        await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Auto', 'Auto'],
        });
        const plainRequest = translateTexts.mock.calls[0]![0];
        expect(plainRequest.origin).toEqual(['Auto']);
        expect(isImageTextBatch(plainRequest)).toBe(true);
        expect(getImageLabelSlots(plainRequest)).toBeUndefined();

        // Google 密集截图（>32 段）：重复的独立 <pre>（如 PLA Basic）折叠为单次请求并回填全部位置；标签槽（Auto）与完整句（Right.）保留各自顺序
        const google = setupHandlers({
            getTranslationService: () => 'google',
            supportsNativeBatch: () => true,
            supportsAIMultiSegment: () => false,
        });
        const filler = Array.from({length: 28}, (_, i) => `Setting row ${i + 1}`);
        const denseTexts = ['PLA Basic', ...filler, 'Plate Settings', 'Auto', 'Auto', 'PLA Basic', 'Right.', 'Turn.', 'Right.'];
        const googleRes = await google.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: denseTexts,
            imageLabelSlots: [29, 30, 31],
        }) as {translations: string[]};
        const googleReq = google.translateTexts.mock.calls[0]![0];
        expect(googleReq.origin).toEqual([
            'PLA Basic', ...filler, 'Plate Settings', 'Auto', 'Auto', 'Right.', 'Turn.', 'Right.',
        ]);
        expect(getImageLabelSlots(googleReq)).toEqual([29, 30, 31]);
        expect(googleRes.translations).toEqual(denseTexts.map(text => `译:${text}`));

        // Google 密集截图无 imageLabelSlots 时同样折叠重复独立 <pre> 且不附带 imageLabelSlots
        google.translateTexts.mockClear();
        const denseNoSlots = ['PLA Basic', ...filler, 'PLA Basic', 'PLA Basic', 'Right.', 'Right.'];
        const noSlotRes = await google.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: denseNoSlots,
        }) as {translations: string[]};
        const noSlotReq = google.translateTexts.mock.calls[0]![0];
        expect(noSlotReq.origin).toEqual(['PLA Basic', ...filler, 'Right.', 'Right.']);
        expect(getImageLabelSlots(noSlotReq)).toBeUndefined();
        expect(noSlotRes.translations).toEqual(denseNoSlots.map(text => `译:${text}`));
    });

    it('清理孤立单位括号幻觉与无币种成本数字的美元幻觉，同时保留真实币种和普通译文', async () => {
        const map: Record<string, string> = {
            'Filament change times: 350 Cost: 6.20': '耗材更换次数：350次 成本：6.20美元',
            'Cost: $6.20': '成本：6.20美元',
            'Cost: six': '成本：6美元',
            mm: '（毫米）',
            cm: '厘米',
            kg: '（ ）',
            '(mm)': '（毫米）',
        };
        const {textHandler} = setupHandlers({
            getTranslationService: () => 'google',
            supportsNativeBatch: () => true,
            translateTexts: vi.fn(async (req: {origin: string | string[]}) => (
                Array.isArray(req.origin) ? req.origin.map(item => map[item] ?? item) : (map[req.origin] ?? req.origin)
            )),
        });
        const ordered = await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: Object.keys(map),
        }) as {translations: string[]};
        expect(ordered.translations).toEqual([
            '耗材更换次数：350次 成本：6.20',
            '成本：6.20美元',
            '成本：6美元',
            '毫米',
            '厘米',
            '（ ）',
            '（毫米）',
        ]);

        // 非有序批译路径（microsoft）同样执行清理
        const ms = setupHandlers({
            getTranslationService: () => 'microsoft',
            supportsNativeBatch: () => true,
            translateTexts: vi.fn(async (req: {origin: string | string[]}) => (
                Array.isArray(req.origin) ? req.origin.map(item => map[item] ?? item) : (map[req.origin] ?? req.origin)
            )),
        });
        const deduped = await ms.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Filament change times: 350 Cost: 6.20', 'mm'],
        }) as {translations: string[]};
        expect(deduped.translations).toEqual(['耗材更换次数：350次 成本：6.20', '毫米']);
    });

    it('在 3D 打印界面保留纯 PLA 耗材标识不译为解放军，并在弹窗语境修正 Auto/Custom/OK 及喷嘴误译（含繁中、无 Cancel 边界与术语优先）', async () => {
        const badMap = new Map<string, string>([
            ['Filament grouping', '耗材分组'],
            ['Auto', '汽车'],
            ['Custom', '风俗'],
            ['OK', '好的'],
            ['Cancel', '取消'],
            ['Left Nozzle', '离开喷嘴'],
            ['Right Nozzle', '正确的喷嘴'],
        ]);
        const makeDialogHandler = (to: string, extra: Partial<ImageTranslationBackgroundDependencies> = {}) => setupHandlers({
            getTranslationService: () => 'google',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'en', to}),
            translateTexts: vi.fn(async (req: {origin: string | string[]}) => (
                Array.isArray(req.origin) ? req.origin.map(item => badMap.get(item) ?? `译:${item}`) : (badMap.get(req.origin) ?? `译:${req.origin}`)
            )),
            ...extra,
        });

        // 简体中文：保留 PLA/PLA PLA，修正 Auto/Custom/OK 及 Left/Right Nozzle 误译，同时原型键（Constructor/toString）不崩溃
        const zhHans = makeDialogHandler('zh-Hans');
        const dialogTexts = [
            'Filament grouping', 'PLA PLA PLA PLA', 'PLA PLA', 'Auto', 'Custom', 'OK', 'Cancel',
            'Left Nozzle', 'Right Nozzle', 'Constructor', 'toString',
        ];
        const hansRes = await zhHans.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: dialogTexts,
            imageLabelSlots: [0, 3, 4, 5, 6, 7, 8],
        }) as {translations: string[]};
        expect(zhHans.translateTexts.mock.calls[0]![0].origin).toEqual([
            'Filament grouping', 'Auto', 'Custom', 'OK', 'Cancel', 'Left Nozzle', 'Right Nozzle', 'Constructor', 'toString',
        ]);
        expect(hansRes.translations).toEqual([
            '耗材分组', 'PLA PLA PLA PLA', 'PLA PLA', '自动', '自定义', '确定', '取消',
            '左侧喷嘴', '右侧喷嘴', '译:Constructor', '译:toString',
        ]);

        // 繁体中文（无 imageLabelSlots，仅靠 >=2 个弹窗控件触发 hasUiDialog，且非弹窗孤立喷嘴标签同样修正）
        const zhHant = makeDialogHandler('zh-Hant');
        const hantRes = await zhHant.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Auto', 'Custom', 'OK', 'Cancel', 'Left Nozzle', 'Right Nozzle'],
        }) as {translations: string[]};
        expect(hantRes.translations).toEqual(['自動', '自訂', '確定', '取消', '左側噴嘴', '右側噴嘴']);

        const isolatedNozzle = makeDialogHandler('zh-Hans');
        const nozzleRes = await isolatedNozzle.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Left Nozzle', 'Right Nozzle'],
        }) as {translations: string[]};
        expect(nozzleRes.translations).toEqual(['左侧喷嘴', '右侧喷嘴']);

        // 无 Cancel 按钮时，OK -> 好的 不被改写；孤立单个 Auto（非弹窗）不被改写；非中文目标不被改写
        const noCancel = makeDialogHandler('zh-Hans');
        const noCancelRes = await noCancel.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Auto', 'OK'],
        }) as {translations: string[]};
        expect(noCancelRes.translations).toEqual(['自动', '好的']);

        const singleAuto = makeDialogHandler('zh-Hans');
        const singleRes = await singleAuto.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Auto'],
        }) as {translations: string[]};
        expect(singleRes.translations).toEqual(['汽车']);

        const toJa = makeDialogHandler('ja');
        const jaRes = await toJa.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Auto', 'Custom', 'OK', 'Cancel'],
        }) as {translations: string[]};
        expect(jaRes.translations).toEqual(['汽车', '风俗', '好的', '取消']);

        // 用户术语表显式命中时，始终以用户术语为准（不被 UI 误译修正覆盖）
        const withGlossary = makeDialogHandler('zh-Hans', {
            getGlossaryConfig: () => ({
                glossaryEnabled: true,
                glossaryLibraries: [{
                    id: 'lib-1',
                    name: 'Custom Terms',
                    enabled: true,
                    sourceLanguage: 'en',
                    targetLanguage: 'zh-Hans',
                    domains: [],
                    entries: [{id: 'e1', source: 'Auto', target: '汽车', enabled: true, caseSensitive: false}],
                    createdAt: 0,
                    updatedAt: 0,
                }],
                from: 'en',
                to: 'zh-Hans',
            }),
        });
        const glossaryRes = await withGlossary.textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Auto', 'Cancel'],
        }) as {translations: string[]};
        expect(glossaryRes.translations).toEqual(['汽车', '取消']);
    });
});

describe('3b. imageTranslationRuntime 依赖装配（supportsNativeBatch / supportsAIMultiSegment）', () => {
    it('正确区分原生批译、免费池、非原生数组服务与提示词型 AI 服务', async () => {
        vi.resetModules();
        const runtimeConfig = {
            enableAIContext: false,
            service: 'google',
            imageTranslationService: '',
            imageTranslationOcrEngine: 'paddle' as const,
            imageTranslationInferenceBackend: 'auto' as const,
            model: {} as Record<string, string>,
            customModel: {} as Record<string, string>,
            compositeTranslationProviders: [{id: 'composite:mix', name: 'Mix', strategy: 'sequential' as const, services: ['google', 'openai'], timeoutMs: 12000}],
            disabledTranslationServices: [] as string[],
        };
        const captured: ImageTranslationBackgroundDependencies[] = [];
        vi.doMock('@/src/services/config/store', () => ({config: runtimeConfig}));
        vi.doMock('@/src/app/translation/runtime', () => ({translateWithCache: vi.fn()}));
        vi.doMock('@/src/app/background/handlers/imageTranslation', () => ({
            createImageTranslationBackgroundHandlers: (deps: ImageTranslationBackgroundDependencies) => { captured.push(deps); return []; },
        }));
        vi.doMock('@/src/features/image-translation/background', async importOriginal => ({
            ...await importOriginal<typeof import('@/src/features/image-translation/background')>(),
            imageTranslationOffscreenAdapter: {translateImage: vi.fn(), fetchImage: vi.fn()},
            imageTranslationSourceTransport: {fetchImage: vi.fn(), assertImageSource: vi.fn()},
            imageTranslationProgressTransport: {sendProgress: vi.fn()},
        }));
        const {createImageTranslationRuntime} = await import('@/src/app/background/imageTranslationRuntime');
        createImageTranslationRuntime({
            assertDownloaded: vi.fn(async () => undefined),
            getDownloaded: vi.fn(async () => []),
            markDownloaded: vi.fn(async () => []),
            markRemoved: vi.fn(async () => []),
        });
        const deps = captured[0]!;
        expect(deps.supportsNativeBatch!('google')).toBe(true);
        expect(deps.supportsNativeBatch!('microsoft')).toBe(true);
        expect(deps.supportsNativeBatch!('freeTranslation')).toBe(true);
        expect(deps.supportsNativeBatch!('localTranslation')).toBe(true);
        expect(deps.supportsNativeBatch!('bilibili')).toBe(false);
        expect(deps.supportsNativeBatch!('openai')).toBe(false);

        expect(deps.supportsAIMultiSegment!('openai')).toBe(true);
        expect(deps.supportsAIMultiSegment!('google')).toBe(false);
        expect(deps.supportsAIMultiSegment!('bilibili')).toBe(false);
        runtimeConfig.model = {tongyi: customModelString};
        runtimeConfig.customModel = {tongyi: 'qwen-mt-plus'};
        expect(deps.supportsAIMultiSegment!('tongyi')).toBe(false);
        runtimeConfig.customModel.tongyi = 'qwen-plus';
        expect(deps.supportsAIMultiSegment!('tongyi')).toBe(true);

        expect(deps.isTextContextEnabled!('openai')).toBe(false);
        runtimeConfig.enableAIContext = true;
        expect(deps.isTextContextEnabled!('openai')).toBe(true);
        expect(deps.isTextContextEnabled!('composite:mix')).toBe(true);
        expect(deps.getTranslationService()).toBe('google');
        runtimeConfig.imageTranslationService = 'openai';
        expect(deps.getTranslationService()).toBe('openai');
        expect(deps.getGlossaryConfig!()).toBe(runtimeConfig);
        expect(deps.getImageOcrEngine!()).toBe('paddle');
        expect(deps.getImageInferenceBackend!()).toBe('auto');
        vi.doUnmock('@/src/services/config/store');
        vi.doUnmock('@/src/app/translation/runtime');
        vi.doUnmock('@/src/app/background/handlers/imageTranslation');
        vi.doUnmock('@/src/features/image-translation/background');
    });
});

describe('4. 免费翻译同图批次单线路一致性与整组换线', () => {
    let microsoftMock: ReturnType<typeof vi.fn>;
    let googleMock: ReturnType<typeof vi.fn>;
    let googleOwnerMock: ReturnType<typeof vi.fn>;
    let googleTextsMock: ReturnType<typeof vi.fn>;
    let officialMock: ReturnType<typeof vi.fn>;
    let freeTranslation: typeof import('@/src/providers/translation/free-translation').default;
    let attachSnapshot: typeof import('@/src/services/translation/requestSnapshot').attachTranslationProviderConfig;
    let createSnapshot: typeof import('@/src/services/translation/requestSnapshot').createTranslationProviderConfigSnapshot;
    let markImageBatch: typeof import('@/src/services/translation/requestSnapshot').markImageTextBatch;
    let mockConfig: Record<string, unknown>;

    beforeEach(async () => {
        vi.resetModules();
        vi.spyOn(Math, 'random').mockReturnValue(0);
        microsoftMock = vi.fn();
        googleMock = vi.fn();
        googleOwnerMock = vi.fn();
        googleTextsMock = vi.fn();
        officialMock = vi.fn();
        mockConfig = {
            service: 'freeTranslation',
            from: 'en',
            to: 'zh-Hans',
            freeTranslationTimeoutMs: 2_000,
            freeTranslationCooldownMs: 1_000,
            freeTranslationMode: 'balanced',
            freeTranslationOrder: ['microsoft', 'alibabaFree', 'google'],
            nativeBatchTranslationEnabled: {},
        };
        vi.doMock('@/src/platform/storage/freeTranslationHealthStorage', () => ({
            freeTranslationHealthStorage: {load: async () => null, save: async () => undefined},
        }));
        vi.doMock('@/src/platform/storage/freeTranslationStrategyStorage', () => ({
            freeTranslationStrategyStorage: {load: async () => null, save: async () => undefined},
        }));
        vi.doMock('@/src/providers/translation/microsoft', () => ({translateMicrosoftTexts: microsoftMock}));
        vi.doMock('@/src/providers/translation/google', () => ({
            translateGoogleText: googleMock,
            translateGoogleOwnerTexts: googleOwnerMock,
            translateGoogleTexts: googleTextsMock,
        }));
        vi.doMock('@/src/providers/translation/free-official-web', () => ({translateOfficialFreeWebProvider: officialMock}));
        ({default: freeTranslation} = await import('@/src/providers/translation/free-translation'));
        ({
            attachTranslationProviderConfig: attachSnapshot,
            createTranslationProviderConfigSnapshot: createSnapshot,
            markImageTextBatch: markImageBatch,
        } = await import('@/src/services/translation/requestSnapshot'));
    });

    afterEach(() => {
        vi.doUnmock('@/src/platform/storage/freeTranslationHealthStorage');
        vi.doUnmock('@/src/platform/storage/freeTranslationStrategyStorage');
        vi.doUnmock('@/src/providers/translation/microsoft');
        vi.doUnmock('@/src/providers/translation/google');
        vi.doUnmock('@/src/providers/translation/free-official-web');
    });

    function createImageFreeRequest(origin: string[], extra: Record<string, unknown> = {}, labelSlots?: readonly number[]) {
        const snapshot = createSnapshot(providerConfigFixture({...mockConfig, ...extra}));
        const message = markImageBatch({origin, sourceLanguage: 'en', targetLanguage: 'zh-Hans', ...extra}, labelSlots);
        return attachSnapshot(message, snapshot);
    }

    it('原生免费线路以有界块在单一服务上完成全部图片标签，不跨服务混译', async () => {
        mockConfig.freeTranslationOrder = ['microsoft', 'alibabaFree'];
        microsoftMock.mockImplementation(async (texts: string[]) => texts.map(text => `微软:${text}`));
        const labels = Array.from({length: 10}, (_, index) => `Plate setting ${index + 1}`);
        const result = await freeTranslation(createImageFreeRequest(labels));
        expect(result).toEqual(labels.map(label => `微软:${label}`));
        expect(microsoftMock).toHaveBeenCalledTimes(2);
        expect(microsoftMock.mock.calls[0]![0]).toHaveLength(8);
        expect(microsoftMock.mock.calls[1]![0]).toHaveLength(2);
        expect(officialMock).not.toHaveBeenCalled();
        expect(googleOwnerMock).not.toHaveBeenCalled();
    });

    it('首条线路失败或返回空值时整图切换至下一健康线路，保持整图术语统一并保留空白槽', async () => {
        microsoftMock.mockRejectedValue(Object.assign(new Error('upstream 503'), {statusCode: 503}));
        officialMock.mockImplementationOnce(async () => '   ');
        googleOwnerMock.mockImplementation(async (texts: string[]) => texts.map(text => `谷歌:${text}`));
        mockConfig.freeTranslationMode = 'sequential';

        const result = await freeTranslation(createImageFreeRequest(['Plate Settings', '   ', 'Plate type', 'Auto']));
        expect(result).toEqual(['谷歌:Plate Settings', '   ', '谷歌:Plate type', '谷歌:Auto']);
        expect(microsoftMock).toHaveBeenCalledOnce();
        expect(officialMock).toHaveBeenCalledOnce();
        expect(googleOwnerMock).toHaveBeenCalledOnce();
    });

    it('单文本免费线路优先按换行组装多句合批，取消时立即中止，纯空白图片批次本地返回', async () => {
        mockConfig.freeTranslationMode = 'sequential';
        mockConfig.freeTranslationOrder = ['alibabaFree', 'microsoft'];
        officialMock.mockImplementation(async (_id: string, req: {origin: string}, options?: {splitLines?: boolean}) => {
            expect(options).toEqual({splitLines: false});
            return req.origin.split('\n').map(line => `阿里:${line}`).join('\n');
        });
        const labels = ['Plate Settings', 'Plate type', 'Print sequence'];
        await expect(freeTranslation(createImageFreeRequest(labels))).resolves.toEqual(labels.map(label => `阿里:${label}`));
        expect(officialMock).toHaveBeenCalledOnce();
        expect(microsoftMock).not.toHaveBeenCalled();

        // 纯空白图片批次直接返回不发请求
        officialMock.mockClear();
        await expect(freeTranslation(createImageFreeRequest([' ', '\t']))).resolves.toEqual([' ', '\t']);
        expect(officialMock).not.toHaveBeenCalled();

        // 打包多块中途取消：首块探测后取消，不再发起后续块
        const packedAbort = new AbortController();
        officialMock.mockReset().mockImplementationOnce(async (_id: string, req: {origin: string}) => {
            packedAbort.abort(new Error('stop packed'));
            return req.origin.split('\n').map(line => `阿里:${line}`).join('\n');
        });
        const tenPackedLabels = Array.from({length: 10}, (_, index) => `Packed label ${index + 1}`);
        await expect(freeTranslation(createImageFreeRequest(tenPackedLabels, {abortSignal: packedAbort.signal})))
            .rejects.toThrow();
        expect(officialMock).toHaveBeenCalledOnce();

        // 原生分块中途取消
        mockConfig.freeTranslationOrder = ['microsoft'];
        const nativeAbort = new AbortController();
        microsoftMock.mockImplementationOnce(async (texts: string[]) => {
            nativeAbort.abort(new Error('stop native'));
            return texts.map(text => `微软:${text}`);
        });
        const tenLabels = Array.from({length: 10}, (_, index) => `Label ${index + 1}`);
        await expect(freeTranslation(createImageFreeRequest(tenLabels, {abortSignal: nativeAbort.signal})))
            .rejects.toThrow();
    });

    it('单文本免费线路返回错行合并时优先换线并本地记住降级策略，单线路跳过无效探测并在 TTL 到期后自动重置恢复', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
        mockConfig.freeTranslationMode = 'sequential';
        mockConfig.freeTranslationOrder = ['alibabaFree', 'google'];
        // 多线路池：首路把 3 行合并成 1 行 -> 首块失败后立即换线并本地记住 disabled
        officialMock.mockResolvedValueOnce('合并成单行的错位译文');
        googleOwnerMock.mockImplementation(async (texts: string[]) => texts.map(text => `谷歌:${text}`));
        const labels = ['Plate Settings', 'Plate type', 'Print sequence'];
        await expect(freeTranslation(createImageFreeRequest(labels))).resolves.toEqual(labels.map(label => `谷歌:${label}`));
        expect(officialMock).toHaveBeenCalledOnce();
        expect(googleOwnerMock).toHaveBeenCalledOnce();

        // 单线路池：因前一次已记住 disabled，本次直接跳过打包探测走逐段（3 次调用，不浪费打包请求）
        vi.advanceTimersByTime(500);
        mockConfig.freeTranslationOrder = ['alibabaFree'];
        officialMock.mockReset().mockImplementation(async (_id: string, req: {origin: string}, options?: {splitLines?: boolean}) => {
            if (options?.splitLines === false) return req.origin.split('\n').map(line => `阿里合批:${line}`).join('\n');
            return `阿里单段:${req.origin}`;
        });
        await expect(freeTranslation(createImageFreeRequest(labels))).resolves.toEqual(labels.map(label => `阿里单段:${label}`));
        expect(officialMock).toHaveBeenCalledTimes(3);

        // 超过 6 小时重置窗口后自动单探测恢复为合批模式，仅需 1 次请求
        vi.advanceTimersByTime(6 * 3_600_000 + 1);
        officialMock.mockClear();
        await expect(freeTranslation(createImageFreeRequest(labels))).resolves.toEqual(labels.map(label => `阿里合批:${label}`));
        expect(officialMock).toHaveBeenCalledOnce();
    });

    it('首层单线路中途失败时保留已完成分块，二层按小组跨池仅补齐缺失槽位，且超时后记住缩块策略', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-05T01:00:00Z'));
        mockConfig.freeTranslationMode = 'sequential';
        mockConfig.freeTranslationOrder = ['microsoft', 'alibabaFree'];
        mockConfig.freeTranslationTimeoutMs = 2_000;
        const labels = Array.from({length: 12}, (_, index) => `Dialog row ${index + 1}`);
        // 首层：microsoft 完成块 0（0..7），块 1（8..11）返回 503；alibabaFree 在 8 句大块上挂起触发尝试超时
        let msCalls = 0;
        microsoftMock.mockImplementation(async (texts: string[]) => {
            msCalls += 1;
            if (msCalls === 1) return texts.map(text => `微软:${text}`);
            throw Object.assign(new Error('ms chunk 2 failed'), {statusCode: 503});
        });
        const aliBatchSizes: number[] = [];
        officialMock.mockImplementation((_id: string, req: {origin: string; abortSignal?: AbortSignal}) => {
            const lines = req.origin.split('\n');
            aliBatchSizes.push(lines.length);
            if (lines.length > 4) {
                return new Promise((_resolve, reject) => {
                    req.abortSignal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})), {once: true});
                });
            }
            return Promise.resolve(lines.map(line => `阿里兜底:${line}`).join('\n'));
        });

        const pending = freeTranslation(createImageFreeRequest(labels, {requestTimeoutMs: 40_000}));
        // 推进 4s 触发 alibabaFree 首层超时（2000ms * 2 = 4000ms）进入二层兜底，再推进短冷却窗口 2.5s 让阿里小组补齐剩余 4 条
        await vi.advanceTimersByTimeAsync(6_500);
        const result = await pending;
        expect(result.slice(0, 8)).toEqual(labels.slice(0, 8).map(label => `微软:${label}`));
        expect(result.slice(8)).toEqual(labels.slice(8).map(label => `阿里兜底:${label}`));
        // 确认二层只发送了缺失的 4 条，没有重译已完成的 0..7
        expect(aliBatchSizes).toEqual([8, 4]);

        // 下一张 8 行图片进入 alibabaFree 时，记住的 reduced 策略自动把块大小从 8 缩减为 4+4
        mockConfig.freeTranslationOrder = ['alibabaFree'];
        aliBatchSizes.length = 0;
        vi.advanceTimersByTime(500);
        const eightLabels = Array.from({length: 8}, (_, index) => `Compact item ${index + 1}`);
        const secondPending = freeTranslation(createImageFreeRequest(eightLabels));
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(secondPending).resolves.toEqual(eightLabels.map(label => `阿里兜底:${label}`));
        expect(aliBatchSizes).toEqual([4, 4]);
    });

    it('覆盖各单文本家族合批分发、多行段混排、高间隔单并发、原生降级、策略快照重置及三层逐句兜底边界', async () => {
        vi.resetModules();
        const webMock = vi.fn(async (_id: string, text: string) => text.split('\n').map(line => `网:${line}`).join('\n'));
        const cnMock = vi.fn(async (_id: string, text: string) => text.split('\n').map(line => `中:${line}`).join('\n'));
        const pubMock = vi.fn(async (_id: string, text: {origin: string}) => text.origin.split('\n').map(line => `公:${line}`).join('\n'));
        const extMock = vi.fn(async (_id: string, text: {origin: string}) => text.origin.split('\n').map(line => `扩:${line}`).join('\n'));
        const biliMock = vi.fn(async (req: {origin: string}) => req.origin.split('\n').map(line => `B:${line}`).join('\n'));
        const memMock = vi.fn(async (req: {origin: string}) => `记:${req.origin}`);
        const msMock = vi.fn(async (texts: string[]) => texts.map(t => `微:${t}`));
        const googleBatchMock = vi.fn(async (texts: string[]) => texts.map(t => `谷:${t}`));
        const offMock = vi.fn(async (_id: string, req: {origin: string}) => req.origin.split('\n').map(line => `官:${line}`).join('\n'));
        vi.doMock('@/src/platform/storage/freeTranslationHealthStorage', () => ({
            freeTranslationHealthStorage: {load: async () => null, save: async () => undefined},
        }));
        vi.doMock('@/src/platform/storage/freeTranslationStrategyStorage', () => ({
            freeTranslationStrategyStorage: {load: async () => null, save: async () => undefined},
        }));
        vi.doMock('@/src/providers/translation/microsoft', () => ({translateMicrosoftTexts: msMock}));
        vi.doMock('@/src/providers/translation/google', () => ({translateGoogleText: vi.fn(), translateGoogleOwnerTexts: googleBatchMock}));
        vi.doMock('@/src/providers/translation/free-web', () => ({translateFreeWebText: webMock}));
        vi.doMock('@/src/providers/translation/free-chinese-web', () => ({translateFreeChineseWebText: cnMock}));
        vi.doMock('@/src/providers/translation/free-official-web', () => ({translateOfficialFreeWebProvider: offMock}));
        vi.doMock('@/src/providers/translation/free-public-web', () => ({translatePublicFreeWebProvider: pubMock}));
        vi.doMock('@/src/providers/translation/free-extended-web', () => ({
            isKnownUnsupportedIflyrecDirection: () => false,
            isKnownUnsupportedLindatDirection: () => false,
            isKnownUnsupportedMiraiDirection: () => false,
            isKnownUnsupportedTartuNlpDirection: () => false,
            translateExtendedFreeWebProvider: extMock,
            translateIflyrecBatch: vi.fn(),
            translateVivaldiBatch: vi.fn(),
        }));
        vi.doMock('@/src/providers/translation/bilibili-free', () => ({translateBilibiliFree: biliMock}));
        vi.doMock('@/src/providers/translation/mymemory', () => ({default: memMock}));

        try {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-12-05T02:00:00Z'));
            const runWithClock = async <T>(promise: Promise<T>, stepMs = 15_000): Promise<T> => {
                let settled = false;
                let value!: T;
                let failure: unknown;
                let failed = false;
                void promise.then(v => { settled = true; value = v; }, e => { settled = true; failed = true; failure = e; });
                await vi.advanceTimersByTimeAsync(stepMs);
                expect(settled).toBe(true);
                if (failed) throw failure;
                return value;
            };
            const mod = await import('@/src/providers/translation/free-translation');
            const snap = await import('@/src/services/translation/requestSnapshot');
            const makeReq = (origin: string[], order: string[], extra: Record<string, unknown> = {}) => {
                const cfg = snap.createTranslationProviderConfigSnapshot(providerConfigFixture({
                    service: 'freeTranslation',
                    from: 'en',
                    to: 'zh-Hans',
                    freeTranslationTimeoutMs: 2_000,
                    freeTranslationCooldownMs: 1_000,
                    freeTranslationMode: 'sequential',
                    freeTranslationOrder: order,
                    nativeBatchTranslationEnabled: {},
                    ...extra,
                }));
                return snap.attachTranslationProviderConfig(
                    snap.markImageTextBatch({origin, sourceLanguage: 'en', targetLanguage: 'zh-Hans', ...extra}),
                    cfg,
                );
            };

            // 1. 各单文本家族合批分发 + 高间隔线路（laraFree）+ 多行段混排（!chunk.packed）+ myMemory 降权
            for (const [id, prefix] of [
                ['bilibiliFree', 'B'],
                ['volcengineFree', '网'],
                ['youdaoFree', '中'],
                ['laraFree', '官'],
                ['so360Free', '公'],
                ['glosbeFree', '扩'],
            ] as const) {
                const res = await runWithClock(mod.default(makeReq(['Alpha', 'Beta', 'Multi\nLine'], [id])), 1_500);
                expect(res).toEqual([`${prefix}:Alpha`, `${prefix}:Beta`, `${prefix}:Multi\n${prefix}:Line`]);
            }
            // myMemory 大图（>3 行）降权且直走单句
            await expect(runWithClock(mod.default(makeReq(['One', 'Two', 'Three', 'Four'], ['myMemory'], {freeTranslationMode: 'balanced'})), 2_000))
                .resolves.toEqual(['记:One', '记:Two', '记:Three', '记:Four']);

            // 2. userscript 下策略快照/重置无副作用；扩展下可读可清空
            vi.stubEnv('BROWSER', 'userscript');
            expect(await mod.getFreeTranslationStrategySnapshot()).toEqual([]);
            await mod.resetFreeTranslationStrategy();
            vi.unstubAllEnvs();

            // 3. 原生线路协议错位 + 原生线路超时触发 reduced 缩块（4+4）
            msMock.mockResolvedValueOnce(['缺槽']);
            await expect(runWithClock(mod.default(makeReq(['A1', 'A2'], ['microsoft', 'bilibiliFree'])), 2_000))
                .resolves.toEqual(['B:A1', 'B:A2']);
            expect((await mod.getFreeTranslationStrategySnapshot()).some(e => e.providerId === 'microsoft' && e.mode === 'disabled')).toBe(true);
            await mod.resetFreeTranslationStrategy('microsoft');
            expect(await mod.getFreeTranslationStrategySnapshot()).toEqual([]);

            // 原生线路显式 504 超时 -> 记录 reduced -> 下次 8 条按 4+4 缩块
            vi.advanceTimersByTime(1_000);
            msMock.mockRejectedValueOnce(Object.assign(new Error('gateway timeout'), {statusCode: 504}));
            await expect(runWithClock(mod.default(makeReq(['T1', 'T2'], ['microsoft', 'bilibiliFree'])), 2_000))
                .resolves.toEqual(['B:T1', 'B:T2']);
            expect((await mod.getFreeTranslationStrategySnapshot()).find(e => e.providerId === 'microsoft')?.mode).toBe('reduced');
            const msSizes: number[] = [];
            msMock.mockImplementation(async (texts: string[]) => {
                msSizes.push(texts.length);
                return texts.map(t => `微:${t}`);
            });
            vi.advanceTimersByTime(5_000);
            await expect(runWithClock(mod.default(makeReq(Array.from({length: 8}, (_, i) => `R${i}`), ['microsoft'])), 2_000))
                .resolves.toEqual(Array.from({length: 8}, (_, i) => `微:R${i}`));
            expect(msSizes).toEqual([4, 4]);
            await mod.resetFreeTranslationStrategy();

            // 4. 二层小组失败触发三层逐句兜底（含单元素组 group.sources.length === 1 与多元素组部分保留）
            vi.advanceTimersByTime(10_000);
            await mod.resetFreeTranslationStrategy();
            msMock.mockReset().mockImplementation(async (texts: string[]) => {
                if (texts.length === 8) return texts.map(t => `微:${t}`); // 0..7 成功
                throw Object.assign(new Error('ms fail tail'), {statusCode: 503});
            });
            // 9 条：ms 完成 0..7（salvaged 8 条），仅剩 1 条（index 8）-> 二层走 group.sources.length === 1
            biliMock.mockReset().mockImplementationOnce(async () => { throw Object.assign(new Error('bili 503'), {statusCode: 503}); })
                .mockImplementation(async (req: {origin: string}) => `B单:${req.origin}`);
            const nine = Array.from({length: 9}, (_, i) => `N${i}`);
            const resSingle = await runWithClock(mod.default(makeReq(nine, ['microsoft', 'bilibiliFree'], {requestTimeoutMs: 40_000})), 5_000);
            expect(resSingle.slice(0, 8)).toEqual(nine.slice(0, 8).map(t => `微:${t}`));
            expect(resSingle[8]).toBe('B单:N8');

            // 5. 二层小组仍失败 -> 降级三层逐句（含小组内部分保留）
            vi.advanceTimersByTime(10_000);
            await mod.resetFreeTranslationStrategy();
            msMock.mockReset().mockImplementation(async (texts: string[]) => {
                if (texts.length === 8) return texts.map(t => `微:${t}`);
                throw Object.assign(new Error('ms 503'), {statusCode: 503});
            });
            let offScalarCount = 0;
            offMock.mockReset().mockImplementation(async (_id: string, req: {origin: string}, opts?: {splitLines?: boolean}) => {
                if (opts?.splitLines === false) return '错行';
                offScalarCount += 1;
                if (offScalarCount === 1) return `官保:${req.origin}`;
                return '   '; // 触发 InvalidFreeGroupResultError（空白单句）
            });
            biliMock.mockReset().mockImplementation(async (req: {origin: string}, opts?: {strictLines?: boolean}) => {
                if (opts?.strictLines) return '单行错位';
                if (req.origin === 'E8') return '   ';
                return `B三层:${req.origin}`;
            });
            const eleven = Array.from({length: 11}, (_, i) => `E${i}`);
            const resTier3 = await runWithClock(mod.default(makeReq(eleven, ['microsoft', 'alibabaFree', 'bilibiliFree'], {requestTimeoutMs: 40_000})), 10_000);
            expect(resTier3.slice(0, 8)).toEqual(eleven.slice(0, 8).map(t => `微:${t}`));
            expect(resTier3.slice(8)).toEqual(['官保:E8', 'B三层:E9', 'B三层:E10']);

            // 6. 全池 503 且长冷却（>5s）时二层不等待并保留首层真实 503 错误；以及短冷却等待中被用户取消
            vi.advanceTimersByTime(10_000);
            await mod.resetFreeTranslationStrategy();
            msMock.mockReset().mockRejectedValue(Object.assign(new Error('hard 503'), {statusCode: 503}));
            await expect(runWithClock(mod.default(makeReq(['F1', 'F2'], ['microsoft'], {freeTranslationCooldownMs: 60_000})), 2_000))
                .rejects.toThrow('HTTP 503');

            vi.advanceTimersByTime(70_000);
            const abortCtrl = new AbortController();
            googleBatchMock.mockReset().mockRejectedValue(Object.assign(new Error('transient 503'), {statusCode: 503}));
            const pAbortWait = mod.default(makeReq(['W1', 'W2'], ['google'], {
                freeTranslationCooldownMs: 3_000,
                requestTimeoutMs: 40_000,
                abortSignal: abortCtrl.signal,
            }));
            const abortExpect = expect(pAbortWait).rejects.toThrow('cancel cooldown wait');
            await vi.advanceTimersByTimeAsync(200);
            abortCtrl.abort(new Error('cancel cooldown wait'));
            await abortExpect;

            // 7. 预算到期直接返回首层错误（Date.now() >= backupDeadline）
            vi.advanceTimersByTime(3_600_000);
            msMock.mockReset().mockImplementation((_texts: string[], _from?: string, _to?: string, signal?: AbortSignal) => new Promise((_, reject) => {
                signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {once: true});
            }));
            await expect(runWithClock(mod.default(makeReq(['B1', 'B2'], ['microsoft'], {requestTimeoutMs: 1_000})), 1_500))
                .rejects.toThrow('超时');

            // 8. 无打包块时（全部为多行段）不调用 recordSuccess
            vi.advanceTimersByTime(10_000);
            await mod.resetFreeTranslationStrategy();
            offMock.mockReset().mockImplementation(async (_id: string, req: {origin: string}) => `官多:${req.origin}`);
            await expect(runWithClock(mod.default(makeReq(['M1\nL2', 'M2\nL2'], ['alibabaFree'])), 2_000))
                .resolves.toEqual(['官多:M1\nL2', '官多:M2\nL2']);

            // 9. 补充剩余边界：非对象异常、原生块中途取消、首层跨路互补已全齐、短冷却超预算、非冷却错误传播、二层在途取消
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            // 9a. 原生线路抛出非对象字符串错误，切换到 google 完成
            msMock.mockReset().mockRejectedValueOnce('raw non-object failure');
            googleBatchMock.mockReset().mockImplementation(async (texts: string[]) => texts.map(t => `谷:${t}`));
            await expect(runWithClock(mod.default(makeReq(['X1', 'X2'], ['microsoft', 'google'])), 2_000))
                .resolves.toEqual(['谷:X1', '谷:X2']);

            // 9b. 原生线路执行中途被调用方取消
            vi.advanceTimersByTime(3_600_000);
            const nativeAbort = new AbortController();
            msMock.mockReset().mockImplementation((_texts: string[], _from?: string, _to?: string, signal?: AbortSignal) => new Promise((_, reject) => {
                signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {once: true});
            }));
            const pNativeAbort = mod.default(makeReq(['C1', 'C2'], ['microsoft'], {abortSignal: nativeAbort.signal}));
            const nativeAbortExpect = expect(pNativeAbort).rejects.toThrow();
            await vi.advanceTimersByTimeAsync(100);
            nativeAbort.abort(new Error('cancel native'));
            await nativeAbortExpect;

            // 9c. 首层两条候选分别在并发分块中补齐不同区间，全部槽位已齐（missingOrdinals.length === 0）直接收口
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            msMock.mockReset().mockImplementation(async (texts: string[]) => {
                if (texts[0] === 'P0') return texts.map(t => `微0:${t}`);
                if (texts[0] === 'P16') return texts.map(t => `微2:${t}`);
                await new Promise(resolve => setTimeout(resolve, 20));
                throw Object.assign(new Error('ms chunk1 503'), {statusCode: 503});
            });
            googleBatchMock.mockReset().mockImplementation(async (texts: string[]) => {
                if (texts[0] === 'P0' || texts[0] === 'P8') return texts.map(t => `谷:${t}`);
                throw Object.assign(new Error('google chunk2 503'), {statusCode: 503});
            });
            const twentyFour = Array.from({length: 24}, (_, i) => `P${i}`);
            const mergedTier1 = await runWithClock(mod.default(makeReq(twentyFour, ['microsoft', 'google'])), 5_000);
            expect(mergedTier1.slice(0, 8)).toEqual(twentyFour.slice(0, 8).map(t => `谷:${t}`));
            expect(mergedTier1.slice(8, 16)).toEqual(twentyFour.slice(8, 16).map(t => `谷:${t}`));
            expect(mergedTier1.slice(16, 24)).toEqual(twentyFour.slice(16, 24).map(t => `微2:${t}`));

            // 9d. 短冷却（3s）超过剩余兜底预算（<3.5s）时不等待，直接透传首层错误
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            cnMock.mockReset().mockRejectedValue(Object.assign(new Error('short 503'), {statusCode: 503}));
            await expect(runWithClock(mod.default(makeReq(['D1', 'D2'], ['icibaFree'], {
                freeTranslationCooldownMs: 3_000,
                requestTimeoutMs: 2_500,
            })), 4_000)).rejects.toThrow('HTTP 503');

            // 9e. 非冷却错误（无 code）导致二/三层失败时，直接抛出 tier2Error
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            offMock.mockReset().mockResolvedValue('   ');
            await expect(runWithClock(mod.default(makeReq(['K1', 'K2'], ['alibabaFree'], {requestTimeoutMs: 40_000})), 5_000))
                .rejects.toThrow('未返回有效译文');

            // 9f. 二层小组在途请求执行中被调用方取消（命中 !controller.signal.aborted 假分支）
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            const tier2Abort = new AbortController();
            let offCalls = 0;
            offMock.mockReset().mockImplementation(async (_id: string, req: {origin: string; abortSignal?: AbortSignal}) => {
                offCalls += 1;
                if (offCalls === 1) return '单行错位'; // 首层快速失败进入二层
                return new Promise<string>((_, reject) => {
                    req.abortSignal?.addEventListener('abort', () => reject(req.abortSignal?.reason ?? new Error('tier2 aborted')), {once: true});
                });
            });
            const pTier2Abort = mod.default(makeReq(['Q1', 'Q2'], ['alibabaFree'], {
                requestTimeoutMs: 40_000,
                abortSignal: tier2Abort.signal,
            }));
            const tier2AbortExpect = expect(pTier2Abort).rejects.toThrow();
            await vi.advanceTimersByTimeAsync(100);
            tier2Abort.abort(new Error('abort tier2 inflight'));
            await tier2AbortExpect;

            // 10. 二/三层局部挽回保留：部分槽位已译出时，个别顽固槽位失败/冷却/超预算不再丢弃已译槽位
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            msMock.mockReset().mockImplementation(async (texts: string[]) => {
                if (texts.length === 8) return texts.map(t => `微:${t}`);
                throw Object.assign(new Error('ms tail fail'), {statusCode: 503});
            });
            biliMock.mockReset().mockImplementation(async (req: {origin: string}, opts?: {strictLines?: boolean}) => {
                if (opts?.strictLines) return '单行错位';
                if (req.origin === 'S9') return '   ';
                return `B挽回:${req.origin}`;
            });
            const ten = Array.from({length: 10}, (_, i) => `S${i}`);
            const partialFailedSlots: Array<{index: number; error: string}> = [];
            const salvagedPartial = await runWithClock(mod.default(snap.attachTranslationBatchFailedSlotObserver(
                makeReq(ten, ['microsoft', 'bilibiliFree'], {requestTimeoutMs: 40_000}),
                slot => partialFailedSlots.push(slot),
            )), 10_000);
            expect(salvagedPartial.slice(0, 8)).toEqual(ten.slice(0, 8).map(t => `微:${t}`));
            expect(salvagedPartial[8]).toBe('B挽回:S8');
            expect(salvagedPartial[9]).toBe('S9');
            expect(partialFailedSlots).toEqual([{index: 9, error: expect.any(String)}]);

            // 首层已挽回部分槽位但兜底总预算已到期 -> 直接返回已挽回译文 + 剩余原文并上报失败槽位
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            msMock.mockReset().mockImplementation(async (texts: string[], _from?: string, _to?: string, signal?: AbortSignal) => {
                if (texts.length === 8) return texts.map(t => `微:${t}`);
                return new Promise((_, reject) => {
                    signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('timeout')), {once: true});
                });
            });
            const deadlineFailedSlots: Array<{index: number; error: string}> = [];
            const salvagedAtDeadline = await runWithClock(mod.default(snap.attachTranslationBatchFailedSlotObserver(
                makeReq(ten, ['microsoft'], {requestTimeoutMs: 1_000}),
                slot => deadlineFailedSlots.push(slot),
            )), 2_000);
            expect(salvagedAtDeadline.slice(0, 8)).toEqual(ten.slice(0, 8).map(t => `微:${t}`));
            expect(salvagedAtDeadline.slice(8)).toEqual(ten.slice(8));
            expect(deadlineFailedSlots).toEqual([
                {index: 8, error: expect.any(String)},
                {index: 9, error: expect.any(String)},
            ]);

            // 二层单槽执行期间总预算耗尽（命中 translateSingleSlot 超时抛错与 tier2Error 挽回保留并上报失败槽位）
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            let slowBackupCall = 0;
            msMock.mockReset().mockImplementation(async (texts: string[]) => {
                if (texts.length === 8) return texts.map(t => `微:${t}`);
                throw Object.assign(new Error('ms tail 503'), {statusCode: 503});
            });
            offMock.mockReset().mockImplementation(async (_id: string, req: {origin: string; abortSignal?: AbortSignal}) => {
                slowBackupCall += 1;
                if (slowBackupCall === 1) return '单行错位'; // 首层快速协议不兼容（不冷却线路），立即进入二层
                return new Promise<string>((_, reject) => {
                    req.abortSignal?.addEventListener('abort', () => reject(new Error('backup timeout')), {once: true});
                });
            });
            const tier2TimeoutFailedSlots: Array<{index: number; error: string}> = [];
            const salvagedOnTier2Timeout = await runWithClock(
                mod.default(snap.attachTranslationBatchFailedSlotObserver(
                    makeReq(nine, ['microsoft', 'alibabaFree'], {
                        freeTranslationCooldownMs: 60_000,
                        freeTranslationTimeoutMs: 3_000,
                        requestTimeoutMs: 2_500,
                    }),
                    slot => tier2TimeoutFailedSlots.push(slot),
                )),
                5_000,
            );
            expect(salvagedOnTier2Timeout.slice(0, 8)).toEqual(nine.slice(0, 8).map(t => `微:${t}`));
            expect(salvagedOnTier2Timeout.slice(8)).toEqual(nine.slice(8));
            expect(tier2TimeoutFailedSlots).toEqual([{index: 8, error: expect.any(String)}]);

            // 非 Error 异常 reason（如租约抛出字符串）也应安全格式化后上报，避免 (reason as Error).message 返回 undefined
            vi.advanceTimersByTime(3_600_000);
            await mod.resetFreeTranslationStrategy();
            let holdCalls = 0;
            msMock.mockReset().mockImplementation(async (texts: string[]) => {
                if (texts.length === 8) return texts.map(t => `微:${t}`);
                throw Object.assign(new Error('ms tail fail'), {statusCode: 503});
            });
            biliMock.mockReset().mockResolvedValue('不应该到达');
            const nonErrorFailedSlots: Array<{index: number; error: string}> = [];
            const fakeScheduler = {
                acquire: async () => ({
                    isCurrent: () => true,
                    finish: () => undefined,
                    holdUntil: () => undefined,
                }),
            };
            const lease = {
                holdUntil: () => {
                    holdCalls += 1;
                    if (holdCalls >= 2) throw 'raw non-error tail failure';
                },
            };
            const nonErrorReq = snap.attachTranslationRequestScheduler(
                snap.attachTranslationBatchFailedSlotObserver(
                    makeReq(ten, ['microsoft', 'bilibiliFree'], {requestTimeoutMs: 40_000}),
                    slot => nonErrorFailedSlots.push(slot),
                ),
                fakeScheduler as never,
                {quotaScope: 'test-non-error-reason'},
                lease as never,
            );
            const salvagedNonError = await runWithClock(mod.default(nonErrorReq), 2_000);
            expect(salvagedNonError.slice(0, 8)).toEqual(ten.slice(0, 8).map(t => `微:${t}`));
            expect(salvagedNonError.slice(8)).toEqual(ten.slice(8));
            expect(nonErrorFailedSlots).toEqual([
                {index: 8, error: 'raw non-error tail failure'},
                {index: 9, error: 'raw non-error tail failure'},
            ]);
        } finally {
            vi.unstubAllEnvs();
            vi.useRealTimers();
            vi.doUnmock('@/src/platform/storage/freeTranslationHealthStorage');
            vi.doUnmock('@/src/platform/storage/freeTranslationStrategyStorage');
            vi.doUnmock('@/src/providers/translation/microsoft');
            vi.doUnmock('@/src/providers/translation/google');
            vi.doUnmock('@/src/providers/translation/free-web');
            vi.doUnmock('@/src/providers/translation/free-chinese-web');
            vi.doUnmock('@/src/providers/translation/free-official-web');
            vi.doUnmock('@/src/providers/translation/free-public-web');
            vi.doUnmock('@/src/providers/translation/free-extended-web');
            vi.doUnmock('@/src/providers/translation/bilibili-free');
            vi.doUnmock('@/src/providers/translation/mymemory');
        }
    });

    it('多块图片合批先探测首块再并发执行余块，大幅减少串行往返且保持原顺序', async () => {
        mockConfig.freeTranslationMode = 'sequential';
        mockConfig.freeTranslationOrder = ['alibabaFree'];
        let inFlight = 0;
        let maxInFlight = 0;
        const callSizes: number[] = [];
        officialMock.mockImplementation(async (_id: string, req: {origin: string}) => {
            const lines = req.origin.split('\n');
            callSizes.push(lines.length);
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise(resolve => setTimeout(resolve, 15));
            inFlight -= 1;
            return lines.map(line => `阿里:${line}`).join('\n');
        });
        // 24 行拆为 3 块（8 + 8 + 8）：块 0 先探测，随后块 1 与块 2 并发（concurrency = 2）
        const labels = Array.from({length: 24}, (_, index) => `Region label ${index + 1}`);
        const result = await freeTranslation(createImageFreeRequest(labels));
        expect(result).toEqual(labels.map(label => `阿里:${label}`));
        expect(callSizes).toEqual([8, 8, 8]);
        expect(maxInFlight).toBe(2);
    });

    it('同图多行单线路超时上限封顶 10s（总预算一半），首路挂起后仍为第二路保留充足换线窗口', async () => {
        vi.useFakeTimers();
        mockConfig.freeTranslationMode = 'sequential';
        mockConfig.freeTranslationOrder = ['microsoft', 'google'];
        mockConfig.freeTranslationTimeoutMs = 8_000;
        microsoftMock.mockImplementation(() => new Promise(() => {}));
        googleOwnerMock.mockImplementation(async (texts: string[]) => texts.map(text => `谷歌:${text}`));

        const labels = Array.from({length: 14}, (_, index) => `Dialog label ${index + 1}`);
        const pending = freeTranslation(createImageFreeRequest(labels));
        // 单路封顶 10_000ms，不能吃掉全部 20_000ms 导致候选 2 饿死
        await vi.advanceTimersByTimeAsync(10_500);
        await expect(pending).resolves.toEqual(labels.map(label => `谷歌:${label}`));
        expect(microsoftMock).toHaveBeenCalledOnce();
        expect(googleOwnerMock).toHaveBeenCalledTimes(2);
    });

    it('freeTranslation 路由到 google 时向 translateGoogleTexts 透传 imageLabelSlots（含空白槽重映射、32 槽合批、缓存切片恢复、无标签分块回退与二层兜底）', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-05T03:00:00Z'));
        mockConfig.freeTranslationMode = 'sequential';
        mockConfig.freeTranslationOrder = ['google'];
        googleTextsMock.mockImplementation(async (texts: string[]) => texts.map(text => `谷语境:${text}`));
        googleOwnerMock.mockImplementation(async (texts: string[]) => texts.map(text => `谷普:${text}`));

        // 13 项弹窗 + 1 个空白槽：保持在 1 次 32 槽 Google 请求内并重映射槽位
        const dialog = [
            'Plate Settings', '   ', 'Plate type', 'Same as Global Plate Type', 'Print sequence',
            'Same as Global Print Sequence', 'Spiral vase', 'Same as Global',
            'First layer filament sequence', 'Auto', 'Other layer filament sequence', 'Auto', 'OK', 'Cancel',
        ];
        const slots = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
        const p1 = freeTranslation(createImageFreeRequest(dialog, {}, slots));
        await vi.advanceTimersByTimeAsync(500);
        const res = await p1 as string[];
        expect(res[1]).toBe('   ');
        expect(res.filter((_, index) => index !== 1)).toEqual(dialog.filter(t => t.trim()).map(t => `谷语境:${t}`));
        expect(googleTextsMock).toHaveBeenCalledOnce();
        expect(googleTextsMock.mock.calls[0]![7]).toEqual(Array.from({length: 13}, (_, index) => index));
        expect(googleOwnerMock).not.toHaveBeenCalled();

        // 超过 32 项且后段无标签槽时：前 32 项一次走 translateGoogleTexts，后段无标签走 translateGoogleOwnerTexts
        googleTextsMock.mockClear();
        googleOwnerMock.mockClear();
        vi.advanceTimersByTime(1_000);
        const mixed = [
            ...Array.from({length: 32}, (_, index) => `Label ${index + 1}`),
            'Plain tail sentence one.',
            'Plain tail sentence two.',
        ];
        const mixedSlots = [0, 1, 2];
        const p2 = freeTranslation(createImageFreeRequest(mixed, {}, mixedSlots));
        await vi.advanceTimersByTimeAsync(1_000);
        const mixedRes = await p2;
        expect(mixedRes.slice(0, 32)).toEqual(mixed.slice(0, 32).map(t => `谷语境:${t}`));
        expect(mixedRes.slice(32)).toEqual(mixed.slice(32).map(t => `谷普:${t}`));
        expect(googleTextsMock).toHaveBeenCalledOnce();
        expect(googleTextsMock.mock.calls[0]![7]).toEqual([0, 1, 2]);
        expect(googleOwnerMock).toHaveBeenCalledOnce();

        // 仅空白槽落在标签位时（sourceLabelSlots 为空）回退普通 translateGoogleOwnerTexts
        googleTextsMock.mockClear();
        googleOwnerMock.mockClear();
        vi.advanceTimersByTime(1_000);
        const pBlankLabel = freeTranslation(createImageFreeRequest(['   ', 'Alpha', 'Beta'], {}, [0]));
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pBlankLabel).resolves.toEqual(['   ', '谷普:Alpha', '谷普:Beta']);
        expect(googleTextsMock).not.toHaveBeenCalled();
        expect(googleOwnerMock).toHaveBeenCalledOnce();

        // 默认 balanced 模式下缓存部分命中导致 imageLabelSlots 失效（未附带槽位）时，从连续短标签保守恢复并优先路由 google
        vi.advanceTimersByTime(5_000);
        mockConfig.freeTranslationMode = 'balanced';
        mockConfig.freeTranslationOrder = ['microsoft', 'alibabaFree', 'google'];
        microsoftMock.mockReset().mockImplementation(async (texts: string[]) => texts.map(t => `微:${t}`));
        googleTextsMock.mockReset().mockImplementation(async (texts: string[]) => texts.map(t => `谷恢复:${t}`));
        const partialCacheSlice = [
            'Filam ent grouping',
            'Custom',
            'We will slice according to this grouping method:',
            'Left Nozzle',
            'Right Nozzle',
            'Tips: You can drag the filaments to reassign them to different nozzles.',
        ];
        const pInferred = freeTranslation(createImageFreeRequest(partialCacheSlice));
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pInferred).resolves.toEqual(partialCacheSlice.map(t => `谷恢复:${t}`));
        expect(googleTextsMock).toHaveBeenCalledOnce();
        expect(googleTextsMock.mock.calls[0]![7]).toEqual([0, 1, 3, 4]);
        expect(microsoftMock).not.toHaveBeenCalled();

        // balanced 模式下若无连续短界面标签（如纯完整句子），不强选 google，仍按原权重池路由 microsoft
        vi.advanceTimersByTime(5_000);
        googleTextsMock.mockClear();
        microsoftMock.mockClear();
        const plainSentences = ['First complete sentence.', 'Second complete sentence.'];
        const pPlainBalanced = freeTranslation(createImageFreeRequest(plainSentences));
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pPlainBalanced).resolves.toEqual(plainSentences.map(t => `微:${t}`));
        expect(microsoftMock).toHaveBeenCalledOnce();
        expect(googleTextsMock).not.toHaveBeenCalled();

        // 默认 balanced 模式下带显式 imageLabelSlots 时优先路由 google（即使 microsoft 在列表前位且权重更高）
        vi.advanceTimersByTime(5_000);
        mockConfig.freeTranslationMode = 'balanced';
        mockConfig.freeTranslationOrder = ['microsoft', 'alibabaFree', 'google'];
        microsoftMock.mockReset().mockImplementation(async (texts: string[]) => texts.map(t => `微:${t}`));
        googleTextsMock.mockReset().mockImplementation(async (texts: string[]) => texts.map(t => `谷优先:${t}`));
        const pPrefer = freeTranslation(createImageFreeRequest(['Plate Settings', 'Plate type', 'Auto', 'Cancel'], {}, [0, 1, 2, 3]));
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pPrefer).resolves.toEqual(['谷优先:Plate Settings', '谷优先:Plate type', '谷优先:Auto', '谷优先:Cancel']);
        expect(googleTextsMock).toHaveBeenCalledOnce();
        expect(microsoftMock).not.toHaveBeenCalled();

        // google 协议异常触发本地 disabled 策略记忆后，后续带标签批次不再强选 google，直接回退到 microsoft
        vi.advanceTimersByTime(5_000);
        googleTextsMock.mockReset().mockResolvedValueOnce(['缺槽']);
        const pFallback = freeTranslation(createImageFreeRequest(['Plate Settings', 'Auto'], {}, [0, 1]));
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pFallback).resolves.toEqual(['微:Plate Settings', '微:Auto']);
        expect(googleTextsMock).toHaveBeenCalledOnce();
        expect(microsoftMock).toHaveBeenCalledOnce();

        vi.advanceTimersByTime(5_000);
        googleTextsMock.mockClear();
        microsoftMock.mockClear();
        const pDisabledGoogle = freeTranslation(createImageFreeRequest(['Plate Settings', 'Auto'], {}, [0, 1]));
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(pDisabledGoogle).resolves.toEqual(['微:Plate Settings', '微:Auto']);
        expect(googleTextsMock).not.toHaveBeenCalled();
        expect(microsoftMock).toHaveBeenCalledOnce();

        // 重置策略后验证二层兜底路由到 google 时同样透传剩余槽位的 imageLabelSlots（含纯非标签兜底组）
        const {resetFreeTranslationStrategy} = await import('@/src/providers/translation/free-translation');
        await resetFreeTranslationStrategy();
        vi.advanceTimersByTime(5_000);
        mockConfig.freeTranslationMode = 'sequential';
        mockConfig.freeTranslationOrder = ['microsoft', 'google'];
        mockConfig.freeTranslationTimeoutMs = 2_000;
        let msCall = 0;
        microsoftMock.mockReset().mockImplementation(async (texts: string[]) => {
            msCall += 1;
            if (msCall === 1) return texts.map(t => `微:${t}`);
            throw Object.assign(new Error('ms chunk 2 503'), {statusCode: 503});
        });
        let googleFailFirst = true;
        googleTextsMock.mockReset().mockImplementation(async (texts: string[]) => {
            if (googleFailFirst) {
                googleFailFirst = false;
                throw Object.assign(new Error('google tier1 503'), {statusCode: 503});
            }
            return texts.map(t => `谷二层:${t}`);
        });
        googleOwnerMock.mockReset().mockImplementation(async (texts: string[]) => texts.map(t => `谷无标:${t}`));

        // 16 项：首层 google 503 -> 回退 microsoft 完成 0..7 并在 8..15 失败 -> 二层拆为 [8..11]（带标签走 google）和 [12..15]（无标签）
        const sixteen = Array.from({length: 16}, (_, index) => `Row item ${index + 1}`);
        const tier2Pending = freeTranslation(createImageFreeRequest(
            sixteen,
            {requestTimeoutMs: 40_000, freeTranslationCooldownMs: 1_000},
            [0, 1, 8, 9, 10, 11],
        ));
        await vi.advanceTimersByTimeAsync(5_000);
        const tier2Res = await tier2Pending;
        expect(tier2Res.slice(0, 8)).toEqual(sixteen.slice(0, 8).map(t => `微:${t}`));
        expect(tier2Res.slice(8, 12)).toEqual(sixteen.slice(8, 12).map(t => `谷二层:${t}`));
        expect(tier2Res.slice(12)).toEqual(sixteen.slice(12).map(t => `谷无标:${t}`));
        expect(googleTextsMock.mock.calls.at(-1)?.[7]).toEqual([0, 1, 2, 3]);
    });
});

describe('5. Google 界面对话框短标签分组协议（labelContext + googleImageContext + handlers 重映射）', () => {
    const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const decode = (text: string) => text.replace(/&(amp|lt|gt);/gu, (_, key: string) => ({amp: '&', lt: '<', gt: '>'})[key]!);
    const slot = (id: number, text: string) => `<span data-fr-slot="${id}">${text}</span>`;
    const region = (text: string, x0: number, y0: number, x1: number, y1: number, index: number, extra: Partial<ImageTextRegion> = {}) => ({
        line: {text, bbox: {x0, y0, x1, y1}, ...extra} as ImageTextRegion,
        index,
    });

    it('labelContext 识别宽双栏弹窗、弹窗标题、末尾冒号/序号/连字符、跨过滤数字单元格的同列标签，排除孤立单位与非法几何', () => {
        // 真实 02_image-9.png 宽双栏 Plate Settings 弹窗（含标题左移、右列宽距、Row 5 Auto 在左列前、底部 OK/Cancel）
        const plateDialog = [
            region('Plate Settings', 10, 9, 127, 30, 0),
            region('Plate type', 36, 86, 125, 108, 1),
            region('Same as Global Plate Type', 480, 88, 720, 108, 2),
            region('Print sequence', 37, 134, 162, 154, 3),
            region('Same as Global Print Sequence', 480, 135, 758, 154, 4),
            region('Spiral vase', 37, 181, 128, 201, 5),
            region('Same as Global', 480, 182, 628, 200, 6),
            region('First layer filament sequence', 38, 229, 276, 248, 7),
            region('Auto', 478, 229, 545, 250, 8),
            region('Auto', 477, 275, 546, 298, 9),
            region('Other layer filament sequence', 37, 276, 288, 295, 10),
            region('OK', 629, 334, 668, 358, 11),
            region('Cancel', 702, 335, 764, 357, 12),
        ];
        expect(getAlignedImageLabelSlots(plateDialog)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

        // 真实 15_image-2.png 对话框：标题 + Auto/Custom + 连字符模式卡
        const groupingDialog = [
            region('Filament grouping', 51, 261, 183, 277, 1),
            region('Auto', 258, 325, 303, 346, 2),
            region('Custom', 432, 326, 499, 344, 3),
            region('Filament-Saving Mode', 146, 429, 365, 450, 4),
            region('Convenience Mode', 450, 429, 612, 449, 5),
        ];
        expect(getAlignedImageLabelSlots(groupingDialog)).toEqual([0, 1, 2, 3, 4]);

        // 真实 16_image-1.png 分段对话框：长冒号说明句（8 词）不混入标签组，避免 Google HTML 槽位越界回退
        const segmentedModal = [
            region('Filament grouping', 7, 8, 107, 24, 0),
            region('Auto', 175, 61, 217, 79, 1),
            region('Custom', 320, 61, 376, 77, 2),
            region('We will slice according to this grouping method:', 16, 113, 350, 129, 3),
            region('Left Nozzle', 51, 144, 121, 158, 4),
            region('Right Nozzle', 303, 144, 382, 159, 5),
            region('Tips: You can drag the filaments to reassign them to different nozzles.', 16, 247, 498, 262, 6),
            region('OK', 442, 284, 468, 304, 7),
            region('Cancel', 498, 285, 543, 302, 8),
        ];
        expect(getAlignedImageLabelSlots(segmentedModal)).toEqual([0, 1, 2, 4, 5, 7, 8]);

        // 真实 04_image-10.png 表格：末尾冒号 + 序号标签 + 跨被保护数字单元格的同列索引（index 跳号）
        const tableWithNumericGaps = [
            region('Time Estimation', 459, 358, 588, 375, 46),
            region('Prepare time:', 459, 384, 562, 401, 49),
            region('Model printing time:', 458, 406, 610, 423, 51),
            region('Total time:', 458, 427, 552, 444, 53),
            region('Layer 2', 458, 450, 520, 467, 55),
        ];
        expect(getAlignedImageLabelSlots(tableWithNumericGaps)).toEqual([0, 1, 2, 3, 4]);

        // 超宽双栏同行（gapX = 600，size = 18，33.3x <= 45x）
        const wideTwoCol = [
            region('Plate type', 20, 10, 110, 28, 0),
            region('Same as Global Plate Type', 710, 10, 920, 28, 1),
        ];
        expect(getAlignedImageLabelSlots(wideTwoCol)).toEqual([0, 1]);

        // 右对齐堆叠列
        const rightAligned = [
            region('Default', 210, 10, 280, 26, 0),
            region('Auto', 240, 42, 280, 58, 1),
        ];
        expect(getAlignedImageLabelSlots(rightAligned)).toEqual([0, 1]);

        // 孤立度量单位 mm 不参与短标签语境分组，避免翻译为"（毫米）"
        const unitRow = [
            region('Top Z distance', 35, 502, 188, 525, 0),
            region('mm', 496, 505, 548, 530, 1),
        ];
        expect(getAlignedImageLabelSlots(unitRow)).toEqual([]);

        // 各类负样本：非递增 index、字高差异过大、垂直间隙过大/重叠、水平过远(>45x)/重叠、非法框、含句号/URL/代码、竖排、弹窗标题几何越界
        const negatives = [
            [region('Plate type', 20, 10, 110, 26, 2), region('Auto', 20, 40, 110, 56, 2)],
            [region('Plate type', 20, 10, 110, 26, 0), region('Auto', 20, 40, 110, 80, 1)],
            [region('Plate type', 20, 10, 110, 26, 0), region('Auto', 20, 100, 110, 116, 1)],
            [region('Plate type', 20, 10, 110, 26, 0), region('Auto', 20, 20, 110, 36, 1)],
            [region('Plate type', 20, 10, 110, 26, 0), region('Auto', 900, 10, 940, 26, 1)],
            [region('Plate type', 20, 10, 110, 26, 0), region('Auto', 80, 10, 140, 26, 1)],
            [region('Plate type', 20, 10, 20, 26, 0), region('Auto', 20, 40, 110, 56, 1)],
            [region('Plate type', NaN, 10, 110, 26, 0), region('Auto', 20, 40, 110, 56, 1)],
            [region('Plate type', 20, 10, 110, 26, 0), region('Auto', 20, 40, 110, 40, 1)],
            [region('Plate type', 20, 10, 110, 26, 0), region('Print sequence', 300, 42, 420, 58, 1)],
            [region('Plate type.', 20, 10, 110, 26, 0), region('Auto', 20, 40, 110, 56, 1)],
            [region('https://example.com', 20, 10, 160, 26, 0), region('Auto', 20, 40, 110, 56, 1)],
            [region('GPT-4', 20, 10, 90, 26, 0), region('Auto', 20, 40, 110, 56, 1)],
            [region('Plate type', 20, 10, 110, 26, 0, {vertical: true}), region('Auto', 20, 40, 110, 56, 1)],
        ];
        for (const rows of negatives) {
            expect(getAlignedImageLabelSlots(rows)).toEqual([]);
        }

        // 弹窗标题几何负样本：字高不兼容、标题在行下方(gapY<0)、过远(gapY>4x)、水平偏左(>16x)、水平偏右(>rowRight)
        const badHeaders = [
            [region('Title', 10, 10, 90, 60, 0), region('Auto', 200, 80, 240, 96, 1), region('Custom', 300, 80, 360, 96, 2)],
            [region('Title', 10, 120, 90, 136, 0), region('Auto', 200, 80, 240, 96, 1), region('Custom', 300, 80, 360, 96, 2)],
            [region('Title', 10, 10, 90, 26, 0), region('Auto', 200, 120, 240, 136, 1), region('Custom', 300, 120, 360, 136, 2)],
            [region('Title', 10, 10, 90, 26, 0), region('Auto', 300, 50, 340, 66, 1), region('Custom', 400, 50, 460, 66, 2)],
            [region('Title', 500, 10, 580, 26, 0), region('Auto', 200, 50, 240, 66, 1), region('Custom', 300, 50, 360, 66, 2)],
        ];
        for (const rows of badHeaders) {
            // 仅后两项同行配对 [1, 2]，标题 0 不被误并入
            expect(getAlignedImageLabelSlots(rows)).toEqual([1, 2]);
        }
    });

    it('googleImageContext 将连续界面短标签按上限 8 项/1200 字符合并成语境段落并严格一对一还原', () => {
        const labels = [
            'Plate Settings', 'Plate type', 'Print sequence', 'Spiral vase',
            'First layer filament sequence', 'Auto', 'Customize', 'OK', 'Cancel', 'Reset',
        ];
        const plan = createGoogleImageContext(labels, escape, labels.map((_, index) => index));
        expect(plan.documents).toHaveLength(2);
        expect(plan.documents[0]).toBe(`<p>${labels.slice(0, 8).map((text, idx) => slot(idx, `${text}.`)).join(' ')}</p>`);
        expect(plan.documents[1]).toBe(`<p>${labels.slice(8).map((text, idx) => slot(idx + 8, `${text}.`)).join(' ')}</p>`);
        expect([...plan.labelSlots]).toEqual(labels.map((_, index) => index));

        const zh = ['打印板设置', '打印板类型', '打印顺序', '螺旋花瓶', '首层耗材顺序', '自动', '自定义', '确定', '取消', '重置'];
        const response = [
            `<p>${zh.slice(0, 8).map((text, idx) => slot(idx, `${text}。`)).join(' ')}</p>`,
            `<p>${zh.slice(8).map((text, idx) => slot(idx + 8, `${text}。`)).join(' ')}</p>`,
        ];
        expect(parseGoogleImageContext(response, labels, decode, plan.labelSlots)).toEqual(zh);

        // 超出 1200 字符预算或遇到非纯字母项时断开分组，单项保持 pre
        const oversized = ['A'.repeat(700), 'B'.repeat(700)];
        const overPlan = createGoogleImageContext(oversized, escape, [0, 1]);
        expect(overPlan.labelSlots.size).toBe(0);
        expect(overPlan.documents).toEqual([`<pre>${slot(0, oversized[0])}</pre>`, `<pre>${slot(1, oversized[1])}</pre>`]);

        const mixed = ['Intro.', 'Plate type', 'Auto', 'Step (1)', 'Cancel'];
        const mixedPlan = createGoogleImageContext(mixed, escape, [1, 2, 3, 4]);
        expect([...mixedPlan.labelSlots]).toEqual([1, 2]);
        expect(mixedPlan.documents).toEqual([
            `<p>${slot(0, 'Intro.')}</p>`,
            `<p>${slot(1, 'Plate type.')} ${slot(2, 'Auto.')}</p>`,
            `<pre>${slot(3, 'Step (1)')}</pre>`,
            `<pre>${slot(4, 'Cancel')}</pre>`,
        ]);

        // 9 项和 17 项连续标签自动拆为 7+2 和 8+7+2，避免 (8k+1) 尾项孤立退化为 pre
        const nine = Array.from({length: 9}, (_, idx) => `Label ${String.fromCharCode(65 + idx)}`);
        const ninePlan = createGoogleImageContext(nine, escape, nine.map((_, idx) => idx));
        expect(ninePlan.documents).toEqual([
            `<p>${nine.slice(0, 7).map((text, idx) => slot(idx, `${text}.`)).join(' ')}</p>`,
            `<p>${nine.slice(7).map((text, idx) => slot(idx + 7, `${text}.`)).join(' ')}</p>`,
        ]);
        expect([...ninePlan.labelSlots]).toEqual(nine.map((_, idx) => idx));

        const seventeen = Array.from({length: 17}, (_, idx) => `Item ${String.fromCharCode(65 + idx)}`);
        const seventeenPlan = createGoogleImageContext(seventeen, escape, seventeen.map((_, idx) => idx));
        expect(seventeenPlan.documents).toHaveLength(3);
        expect(seventeenPlan.documents[0]).toContain('data-fr-slot="7"');
        expect(seventeenPlan.documents[1]).toContain('data-fr-slot="14"');
        expect(seventeenPlan.documents[2]).toBe(`<p>${slot(15, 'Item P.')} ${slot(16, 'Item Q.')}</p>`);
        expect([...seventeenPlan.labelSlots]).toEqual(seventeen.map((_, idx) => idx));

        // 若第 8、9 项合起来超 1200 字符，则保持 8+pre 不做无效拆分
        const heavyTail = [...Array.from({length: 7}, () => 'A'), 'B'.repeat(700), 'C'.repeat(700)];
        const heavyPlan = createGoogleImageContext(heavyTail, escape, heavyTail.map((_, idx) => idx));
        expect(heavyPlan.documents).toEqual([
            `<p>${heavyTail.slice(0, 8).map((text, idx) => slot(idx, `${text}.`)).join(' ')}</p>`,
            `<pre>${slot(8, heavyTail[8])}</pre>`,
        ]);
        expect([...heavyPlan.labelSlots]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it('handlers 为 Google 正确重映射弹窗相邻标签槽位（跳过纯数字单元格不断组，跳过目标语段落仍断组）', async () => {
        const {textHandler, translateTexts} = setupHandlers({
            getTranslationService: () => 'google',
            supportsNativeBatch: () => true,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'en', to: 'zh-Hans'}),
        });
        await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['123', 'Plate Settings', 'Plate type', 'Auto', '22%', 'Cancel'],
            imageLabelSlots: [1, 2, 3, 5],
        });
        const request = translateTexts.mock.calls[0]![0];
        expect(request.origin).toEqual(['Plate Settings', 'Plate type', 'Auto', 'Cancel']);
        // 原始 4 为非可译纯数字/百分比 '22%'，原始 5（Cancel）仍与 3（Auto）连续成组
        expect(getImageLabelSlots(request)).toEqual([0, 1, 2, 3]);

        // 若中间跳过的是目标语正文（可译文本），不得跨越它桥接孤立尾标签
        translateTexts.mockClear();
        await textHandler.handle({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['Plate Settings', 'Plate type', '中文说明段落', 'Cancel'],
            imageLabelSlots: [0, 1, 3],
        });
        const splitRequest = translateTexts.mock.calls[0]![0];
        expect(splitRequest.origin).toEqual(['Plate Settings', 'Plate type', 'Cancel']);
        expect(getImageLabelSlots(splitRequest)).toEqual([0, 1]);
    });

    it('covers parseImagePromptPageContext title/imgAlt fields and fallback workerConcurrency (4 for manga+context, 3 otherwise)', async () => {
        const measureConcurrency = async (manga: boolean) => {
            let active = 0;
            let peak = 0;
            const release: Array<() => void> = [];
            const {textHandler} = setupHandlers({
                getTranslationService: () => 'custom-seq',
                isTextContextEnabled: () => true,
                supportsBatchTranslation: () => false,
                getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'en', to: 'zh-Hans'}),
                translateTexts: async (request) => {
                    active += 1;
                    peak = Math.max(peak, active);
                    await new Promise<void>(resolve => {
                        release.push(resolve);
                        if (active >= (manga ? 4 : 3)) {
                            const pending = release.splice(0);
                            pending.forEach(fn => fn());
                        } else {
                            setTimeout(() => {
                                const idx = release.indexOf(resolve);
                                if (idx >= 0) {
                                    release.splice(idx, 1);
                                    resolve();
                                }
                            }, 20);
                        }
                    });
                    active -= 1;
                    return Array.isArray(request.origin) ? request.origin.map(item => `译:${item}`) : `译:${request.origin}`;
                },
            });
            const message = attachTranslationGlossaryContext({
                type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
                texts: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'],
                sourceLanguage: 'en',
                glossaryRevision: 'rev-c',
                title: 'Fallback title',
                manga,
                pageContext: {
                    title: manga ? 'Explicit page title' : '   ',
                    imgAlt: 'Diagram alt text',
                    figcaption: 'Figure 1',
                },
            }, {context: 'page'});
            const res = await textHandler.handle(message) as {translations: string[]};
            expect(res.translations).toEqual(['译:One', '译:Two', '译:Three', '译:Four', '译:Five', '译:Six']);
            return peak;
        };

        expect(await measureConcurrency(true)).toBe(4);
        expect(await measureConcurrency(false)).toBe(3);
    });

    it('漫画 + localTranslation 合并气泡内 CJK 软换行并保留拉丁空格、空行与结构行，非漫画和非本地服务保持原样', async () => {
        expect(normalizeMangaLocalSoftBreaks('単一行テキスト')).toBe('単一行テキスト');
        expect(normalizeMangaLocalSoftBreaks('それは\n本当ですか？')).toBe('それは本当ですか？');
        expect(normalizeMangaLocalSoftBreaks('今日は\r\nいい天気\r\nだね')).toBe('今日はいい天気だね');
        expect(normalizeMangaLocalSoftBreaks('今日は\nOK\nだよ')).toBe('今日は OK だよ');
        expect(normalizeMangaLocalSoftBreaks('今日は\nPixivで\n見たよ')).toBe('今日は Pixivで見たよ');
        expect(normalizeMangaLocalSoftBreaks('今日は\n晴れだ\n\n明日も\n晴れだ')).toBe('今日は晴れだ\n\n明日も晴れだ');
        expect(normalizeMangaLocalSoftBreaks('Hello\n  world')).toBe('Hello\n  world');
        expect(normalizeMangaLocalSoftBreaks('- 項目1\n- 項目2')).toBe('- 項目1\n- 項目2');
        expect(normalizeMangaLocalSoftBreaks('1. まず\n2. 次に')).toBe('1. まず\n2. 次に');
        expect(normalizeMangaLocalSoftBreaks('・項目\n次')).toBe('・項目\n次');
        expect(normalizeMangaLocalSoftBreaks('これは\n```js\nconst a = 1;\n```')).toBe('これは\n```js\nconst a = 1;\n```');
        expect(normalizeMangaLocalSoftBreaks('項目：\n---')).toBe('項目：\n---');
        expect(normalizeMangaLocalSoftBreaks('表 |\n次行')).toBe('表 |\n次行');

        const mangaTexts = [
            'それは\n本当ですか？',
            '今日は\nPixivで\n見たよ',
            '- 項目1\n- 項目2',
            '単一行',
        ];
        const mangaLocal = setupHandlers({
            getTranslationService: () => 'localTranslation',
            supportsNativeBatch: service => service === 'localTranslation',
            supportsAIMultiSegment: () => false,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        const mangaRes = await mangaLocal.textHandler.handle(attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: mangaTexts,
            sourceLanguage: 'ja',
            glossaryRevision: 'rev-manga-local',
            manga: true,
        }, {context: 'page'})) as {translations: string[]};
        expect(mangaLocal.translateTexts).toHaveBeenCalledOnce();
        expect(mangaLocal.translateTexts.mock.calls[0]![0].origin).toEqual([
            'それは本当ですか？',
            '今日は Pixivで見たよ',
            '- 項目1\n- 項目2',
            '単一行',
        ]);
        expect(mangaRes.translations).toEqual([
            '译:それは本当ですか？',
            '译:今日は Pixivで見たよ',
            '译:- 項目1\n- 項目2',
            '译:単一行',
        ]);

        // 部分失败回退保留原始 OCR 行与真实 sourceIndex
        const partialLocal = setupHandlers({
            getTranslationService: () => 'localTranslation',
            supportsNativeBatch: service => service === 'localTranslation',
            supportsAIMultiSegment: () => false,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
            translateTexts: vi.fn(async request => {
                if (Array.isArray(request.origin)) throw new Error('batch exploded');
                if (request.origin === 'それは本当ですか？') throw new Error('bubble failed');
                return `译:${request.origin}`;
            }),
        });
        const partialRes = await partialLocal.textHandler.handle(attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['それは\n本当ですか？', '次の\nセリフ'],
            sourceLanguage: 'ja',
            glossaryRevision: 'rev-manga-partial',
            manga: true,
            allowPartialFailure: true,
        }, {context: 'page'})) as {translations: string[]; failedRegions?: Array<{index: number; error: string}>};
        expect(partialRes.translations).toEqual(['それは\n本当ですか？', '译:次のセリフ']);
        expect(partialRes.failedRegions).toEqual([{index: 0, error: 'bubble failed'}]);

        // 非漫画 + localTranslation 保持 \n 原样
        const nonMangaLocal = setupHandlers({
            getTranslationService: () => 'localTranslation',
            supportsNativeBatch: service => service === 'localTranslation',
            supportsAIMultiSegment: () => false,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        await nonMangaLocal.textHandler.handle(attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['それは\n本当ですか？'],
            sourceLanguage: 'ja',
            glossaryRevision: 'rev-non-manga',
            manga: false,
        }, {context: 'page'}));
        expect(nonMangaLocal.translateTexts.mock.calls[0]![0].origin).toEqual(['それは\n本当ですか？']);

        // 漫画 + 非 localTranslation（如 google）保持 \n 原样
        const mangaGoogle = setupHandlers({
            getTranslationService: () => 'google',
            supportsNativeBatch: () => true,
            supportsAIMultiSegment: () => false,
            getGlossaryConfig: () => ({glossaryEnabled: false, glossaryLibraries: [], from: 'auto', to: 'zh-Hans'}),
        });
        await mangaGoogle.textHandler.handle(attachTranslationGlossaryContext({
            type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
            texts: ['それは\n本当ですか？'],
            sourceLanguage: 'ja',
            glossaryRevision: 'rev-manga-google',
            manga: true,
        }, {context: 'page'}));
        expect(mangaGoogle.translateTexts.mock.calls[0]![0].origin).toEqual(['それは\n本当ですか？']);
    });
});
