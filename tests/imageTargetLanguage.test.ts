/**
 * @file tests/imageTargetLanguage.test.ts
 * 真实识别验证 OCR 普通文本的同目标过滤、单条与批量映射、冻结目标以及未知和混合文本的保留；
 * 真实事务 wrapper 与 broker 验证 OCR 等待期间词库变更仍拒绝旧版本，不被同目标早退吞掉。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    createImageTranslationBackgroundHandlers, IMAGE_TRANSLATE_MESSAGE_TYPE, IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE,
} from '@/src/features/image-translation/background/handlers';
import {Config} from '@/src/core/config/model';
import {resolveConfiguredModel, servicesType} from '@/src/core/config/catalog';
import {buildGlossaryRevision} from '@/src/core/glossary';
import {createImageGlossaryContext, type ImageGlossarySenderContext} from '@/src/app/background/imageGlossaryContext';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {createTranslationBroker, type TranslationRequestMessage} from '@/src/services/translation/broker';
import {getTranslationGlossaryContext, isImageTextBatch} from '@/src/services/translation/requestSnapshot';

vi.mock('@/src/platform/storage/configStorageRuntime', () => ({configStorage: {
    writeOwner: false, getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}),
    removeItem: vi.fn(async () => {}), watch: vi.fn(() => () => {}),
}}));

function setup(batch: boolean, target: string, service = 'microsoft') {
    const current = new Config();
    current.to = target;
    const translate = vi.fn(async (request: {origin: string | string[]; targetLanguage?: string}) =>
        Array.isArray(request.origin) ? request.origin.map(text => `T(${text})`) : `T(${request.origin})`);
    const handlers = createImageTranslationBackgroundHandlers({
        assertLanguagesDownloaded: async () => {}, translateImage: async () => ({}), fetchImage: async () => '',
        getTranslationService: () => service, getGlossaryConfig: () => current,
        supportsBatchTranslation: () => batch, translateTexts: translate,
        downloadLanguages: async () => {}, markLanguagesDownloaded: async () => [],
    });
    const call = (texts: string[]) => handlers.find(handler => handler.type === 'fluentReadImageTranslateTexts')!
        .handle({type: 'fluentReadImageTranslateTexts', texts});
    return {current, translate, call};
}

const samples = [
    ['zh-Hans', '这个页面说明软件的功能和设置。'],
    ['zh-Hant', '這個軟體讀取文件並翻譯這個頁面上的語言。'],
    ['en', 'Welcome to the settings page.'],
    ['de', 'Dieser deutsche Absatz beschreibt die verschiedenen Einstellungen der Anwendung und die automatische Übersetzung.'],
    ['ja', 'これは日本語の説明です。'],
    ['ko', '이 페이지는 소프트웨어의 기능과 설정을 설명합니다.'],
] as const;

describe('图片 OCR 同目标源头过滤', () => {
    it('Google 批译保留重复对白的独立位置，目标语言正文和标识仍不外发', async () => {
        const {call, translate} = setup(true, 'zh-Hans', 'google');
        translate.mockImplementation(async request => (request.origin as string[]).map((_, index) => `位置${index + 1}。`));
        await expect(call(['Right.', samples[0][1], 'Turn.', 'Right.', '123']))
            .resolves.toEqual({success: true, translations: ['位置1。', samples[0][1], '位置2。', '位置3。', '123'], targetLanguage:'zh-Hans'});
        expect(translate).toHaveBeenCalledOnce();
        expect(translate.mock.calls[0][0].origin).toEqual(['Right.', 'Turn.', 'Right.']);
        expect(isImageTextBatch(translate.mock.calls[0][0])).toBe(true);
    });
    it.each(samples)('%s 普通 OCR 行同目标零 broker 请求', async (target, source) => {
        const {call, translate} = setup(true, target);
        await expect(call([source, source, '123', 'https://example.test']))
            .resolves.toEqual({
                success: true,
                translations: [source, source, '123', 'https://example.test'],
                targetLanguage: target,
                unchangedReason: 'same-target-language',
            });
        expect(translate).not.toHaveBeenCalled();
    });

    it('纯数字与链接无同目标语种时不附带 same-target-language 标记', async () => {
        const {call, translate} = setup(true, 'en');
        await expect(call(['123', 'https://example.test']))
            .resolves.toEqual({success: true, translations: ['123', 'https://example.test'], targetLanguage: 'en'});
        expect(translate).not.toHaveBeenCalled();
    });

    it('短英文标题加英文正文横幅在目标为 en 时按整图合并识别拦截，避免英译英误重绘', async () => {
        const {call, translate} = setup(true, 'en');
        const banner = [
            'Modern Medical Report',
            'Artificial intelligence helps doctors detect early symptoms accurately.',
        ];
        await expect(call(banner)).resolves.toEqual({
            success: true,
            translations: banner,
            targetLanguage: 'en',
            unchangedReason: 'same-target-language',
        });
        expect(translate).not.toHaveBeenCalled();
    });

    it('整图合并识别保护混排图片：中英、中日、简繁、英法及混合行仍正常发送翻译', async () => {
        const cases: Array<{target: string; texts: string[]; expectedOrigin: string[]}> = [
            {
                target: 'en',
                texts: ['Welcome to the settings page.', '现代医学报告'],
                expectedOrigin: ['现代医学报告'],
            },
            {
                target: 'zh-Hans',
                texts: ['这个页面说明软件的功能和设置。', 'Modern Medical Report'],
                expectedOrigin: ['Modern Medical Report'],
            },
            {
                target: 'zh-Hans',
                texts: ['这个页面说明软件的功能和设置。', 'こんにちは'],
                expectedOrigin: ['こんにちは'],
            },
            {
                target: 'zh-Hans',
                texts: ['这个页面说明软件的功能和设置。', '軟體'],
                expectedOrigin: ['軟體'],
            },
            {
                target: 'en',
                texts: ['Welcome to the settings page.', 'Bonjour, ceci est une phrase française complète pour tester la détection.'],
                expectedOrigin: ['Bonjour, ceci est une phrase française complète pour tester la détection.'],
            },
            {
                target: 'en',
                texts: ['Welcome to the settings page.', 'Hello world, bonjour le monde et bienvenue aujourd hui'],
                expectedOrigin: ['Hello world, bonjour le monde et bienvenue aujourd hui'],
            },
        ];
        for (const item of cases) {
            const {call, translate} = setup(true, item.target);
            await call(item.texts);
            expect(translate).toHaveBeenCalledOnce();
            expect(translate.mock.calls[0]![0].origin).toEqual(item.expectedOrigin);
        }
    });

    it('整图同语种时若命中显式术语库词条仍送交 broker 校验替换', async () => {
        const current = Object.assign(new Config(), {
            to: 'en',
            glossaryEnabled: true,
            glossaryLibraries: [{
                id: 'lib',
                name: '术语库',
                enabled: true,
                sourceLanguage: '',
                targetLanguage: '',
                domains: [],
                entries: [{id: 'e1', source: 'Medical', target: 'Clinical', caseSensitive: false}],
            }],
        });
        const translate = vi.fn(async (request: {origin: string | string[]}) =>
            Array.isArray(request.origin) ? request.origin.map(text => `T(${text})`) : `T(${request.origin})`);
        const handlers = createImageTranslationBackgroundHandlers({
            assertLanguagesDownloaded: async () => {}, translateImage: async () => ({}), fetchImage: async () => '',
            getTranslationService: () => 'microsoft', getGlossaryConfig: () => current,
            supportsBatchTranslation: () => true, translateTexts: translate,
            downloadLanguages: async () => {}, markLanguagesDownloaded: async () => [],
        });
        const call = (texts: string[]) => handlers.find(handler => handler.type === 'fluentReadImageTranslateTexts')!
            .handle({type: 'fluentReadImageTranslateTexts', texts});
        await call(['Modern Medical Report', 'Welcome to the settings page.']);
        expect(translate).toHaveBeenCalledOnce();
        expect(translate.mock.calls[0]![0].origin).toEqual(['Modern Medical Report']);
    });

    it('非纯ASCII英文猜测、英法同文字混排与显式模型覆盖边界保持精确分流', async () => {
        // 1. 含非 ASCII 字母的英文统计猜测（bestGuess='en' 但不满足纯 ASCII 兜底）在 isConservativeEnglishUiFallback 处安全回退，不误跳
        const shortGuessRun = setup(true, 'en');
        await shortGuessRun.call(['Artificial intelligence helps doctors detect early naïve symptoms']);
        expect(shortGuessRun.translate).toHaveBeenCalledOnce();

        // 3. 英文占优（无句末标点的多词 OCR 行）但包含可信法语行时，逐行异语反证阻止整图跳过并照常翻译法语行
        const mixedLatin = setup(true, 'en');
        const englishLong = 'This is an important English announcement for all visitors and guests in the museum today and tomorrow';
        const frenchLine = 'Bonjour les amis dans la maison avec les enfants';
        await mixedLatin.call([englishLong, frenchLine]);
        expect(mixedLatin.translate).toHaveBeenCalledWith(expect.objectContaining({
            origin: [frenchLine],
            targetLanguage: 'en',
        }));

        // 4. getTranslationModel 返回显式模型名时透传 modelOverride
        const current = Object.assign(new Config(), {to: 'zh-Hans'});
        const translate = vi.fn(async (request: {origin: string | string[]}) =>
            Array.isArray(request.origin) ? request.origin.map(item => `T(${item})`) : `T(${request.origin})`);
        const handlers = createImageTranslationBackgroundHandlers({
            assertLanguagesDownloaded: async () => {}, translateImage: async () => ({}), fetchImage: async () => '',
            getTranslationService: () => 'openai', getTranslationModel: () => 'gpt-4o-mini',
            getGlossaryConfig: () => current, supportsBatchTranslation: () => true,
            translateTexts: translate, downloadLanguages: async () => {}, markLanguagesDownloaded: async () => [],
        });
        await handlers.find(h => h.type === IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE)!
            .handle({type: IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, texts: ['Good morning everyone']});
        expect(translate).toHaveBeenCalledWith(expect.objectContaining({modelOverride: 'gpt-4o-mini'}));
    });

    it('AI 视觉识图分支透传 unchangedReason=same-target-language', async () => {
        const current = Object.assign(new Config(), {to: 'en'});
        const handlers = createImageTranslationBackgroundHandlers({
            assertLanguagesDownloaded: async () => {},
            translateImage: async () => ({}),
            fetchImage: async () => '',
            getTranslationService: () => 'openai',
            getGlossaryConfig: () => current,
            getImageOcrEngine: () => 'vision',
            isVisionOcrConfigured: () => true,
            translateWithVision: async () => ({
                mode: 'translate' as const,
                service: 'openai',
                model: 'gpt-5-mini',
                cacheKey: 'fr-vision:v1:same-lang',
                cached: false,
                regions: [{
                    bbox: [0, 0, 100, 20] as [number, number, number, number],
                    source: 'Welcome to the settings page.',
                    translation: 'Welcome to the settings page.',
                    role: 'body' as const,
                    align: 'left' as const,
                    skipRender: false,
                }],
                droppedCount: 0,
            }),
            renderPreRecognizedImage: async () => ({
                image: '',
                imageUnchanged: true as const,
                unchangedReason: 'same-target-language' as const,
                lines: [{text: 'Welcome to the settings page.', sourceText: 'Welcome to the settings page.'}],
            }),
            supportsBatchTranslation: () => true,
            translateTexts: vi.fn(),
            downloadLanguages: async () => {},
            markLanguagesDownloaded: async () => [],
        });
        const translateHandler = handlers.find(handler => handler.type === IMAGE_TRANSLATE_MESSAGE_TYPE)!;
        const response = await translateHandler.handle({
            type: IMAGE_TRANSLATE_MESSAGE_TYPE,
            image: 'data:image/png;base64,AAAA',
            sourceLanguage: 'auto',
            requestId: 'vision-same-lang',
        });
        expect(response).toMatchObject({
            success: true,
            image: '',
            imageUnchanged: true,
            unchangedReason: 'same-target-language',
            ocrProvider: 'vision-llm',
            renderSkipped: false,
        });
    });

    it.each([true, false])('batch=%s 只提交外语行并还原重复行原索引', async batch => {
        const {call, translate} = setup(batch, 'zh-Hans');
        const chinese = samples[0][1];
        const foreign = samples[2][1];
        await expect(call([chinese, foreign, chinese, foreign, '123']))
            .resolves.toEqual({success: true, translations: [chinese, `T(${foreign})`, chinese, `T(${foreign})`, '123'], targetLanguage:'zh-Hans'});
        expect(translate).toHaveBeenCalledOnce();
        expect(translate).toHaveBeenCalledWith(expect.objectContaining({origin: batch ? [foreign] : foreign, targetLanguage: 'zh-Hans'}));
    });

    it('目标切换后中文行发出请求，显式冻结目标覆盖后续配置变化', async () => {
        const {call, translate, current} = setup(false, 'zh-Hans');
        await call([samples[0][1]]);
        current.to = 'en';
        translate.mockImplementationOnce(async request => {current.to = 'zh-Hans'; return `T(${request.origin})`;});
        await expect(call([samples[0][1]])).resolves.toEqual({
            success: true, translations: [`T(${samples[0][1]})`], targetLanguage:'en',
        });
        expect(translate).toHaveBeenCalledOnce();
        expect(translate).toHaveBeenCalledWith(expect.objectContaining({targetLanguage: 'en'}));
    });

    it('简繁转换、真实英文句子及歧义短词仍请求', async () => {
        const {call, translate} = setup(true, 'zh-Hans');
        const texts = [samples[1][1], `${samples[0][1]} ${samples[2][1]}`, 'Settings'];
        await call(texts);
        expect(translate).toHaveBeenCalledWith(expect.objectContaining({origin: texts}));
    });
});

describe('图片同目标过滤保留冻结的词库版本协议', () => {
    it.each(['disabled', 'deleted'] as const)('OCR期间词库%s时仍向真实broker转发旧版本并拒绝事务', async change => {
        const source = '这个页面说明文档翻译的功能和设置。';
        const current = Object.assign(new Config(), {service: 'openai', from: 'auto', to: 'zh-Hans', glossaryEnabled: true,
            glossaryLibraries: [{id: 'site', name: '页面库', enabled: true, sourceLanguage: '', targetLanguage: '',
                domains: ['docs.example.com'], entries: [{id: 'term', source: '文档', target: '文件', caseSensitive: false}]}],
        });
        const revision = buildGlossaryRevision(current.glossaryLibraries, current.glossaryEnabled);
        const provider = vi.fn(async () => '这个页面说明文件翻译的功能和设置。');
        const broker = createTranslationBroker({
            ready: Promise.resolve(), getConfig: () => current, providers: {openai: provider},
            cache: {get: async () => null, set: async () => true, clear: async () => {}, cleanup: async () => {}},
            serviceTypes: servicesType,
            endpointResolver: {resolveOpenAICompatibleEndpoint: () => ({endpoint: 'https://fixture.invalid/v1'}), aiSdkTransportProfile: 'fixture'},
            promptBuilder: {buildPageSummaryPrompt: text => text, buildPageSummarySystemPrompt: () => ''},
            getMissingCredentialMessage: () => null,
            getTranslationLanguages: request => ({sourceLanguage: request?.sourceLanguage ?? current.from,
                targetLanguage: request?.targetLanguage ?? current.to}),
            resolveConfiguredModel, buildTranslationCacheKey: identity => JSON.stringify(identity), logger: {warn: vi.fn()},
        });
        const translate = vi.fn((request: TranslationRequestMessage) => broker.translateWithCache(request));
        const offscreenUrl = 'chrome-extension://fixture/offscreen.html';
        let wrapped: BackgroundMessageHandler<ImageGlossarySenderContext>[];
        const call = (type: string, message: Record<string, unknown>, context: ImageGlossarySenderContext) =>
            wrapped.find(handler => handler.type === type)!.handle({type, ...message}, context);
        const handlers = createImageTranslationBackgroundHandlers({
            assertLanguagesDownloaded: async () => {}, fetchImage: async () => '',
            translateImage: async (_image, _language, _title, options) => {
                if (change === 'disabled') current.glossaryEnabled = false;
                else current.glossaryLibraries[0]!.entries = [];
                return call(IMAGE_TRANSLATE_TEXTS_MESSAGE_TYPE, {requestId: options.requestId, texts: [source]}, {sender: {url: offscreenUrl}});
            },
            getTranslationService: () => 'openai', getGlossaryConfig: () => current,
            supportsBatchTranslation: () => true, translateTexts: translate,
            downloadLanguages: async () => {}, markLanguagesDownloaded: async () => [],
        });
        wrapped = createImageGlossaryContext<ImageGlossarySenderContext>({
            ready: Promise.resolve(), offscreenUrl, getSourceLanguage: () => current.from,
            getGlossaryRevision: () => buildGlossaryRevision(current.glossaryLibraries, current.glossaryEnabled),
        }).wrap(handlers as BackgroundMessageHandler<ImageGlossarySenderContext>[]);
        await expect(call(IMAGE_TRANSLATE_MESSAGE_TYPE, {requestId: 'image-glossary-change', image: 'data:image/png;base64,source', sourceLanguage: 'auto'},
            {sender: {url: 'https://docs.example.com/article', tab: {id: 7}}})).rejects.toThrow('术语库已更新');
        expect(buildGlossaryRevision(current.glossaryLibraries, current.glossaryEnabled)).not.toBe(revision);
        expect(translate).toHaveBeenCalledOnce();
        expect(translate).toHaveBeenCalledWith(expect.objectContaining({origin: [source], targetLanguage: 'zh-Hans',
            sourceLanguage: 'auto', glossaryRevision: revision}));
        expect(getTranslationGlossaryContext(translate.mock.calls[0]![0])).toEqual({pageUrl: 'https://docs.example.com/article', context: 'page'});
        expect(provider).not.toHaveBeenCalled();
    });
});
