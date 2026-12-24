import {afterEach, describe, expect, it, vi} from 'vitest';
import {createVisionLlmOcrBridge} from '@/src/features/image-translation/background/visionOcrBridge';
import {createImageTranslationBackgroundHandlers} from '@/src/features/image-translation/background/handlers';
import {translateImageInExtension} from '@/src/features/image-translation/services/client';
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
    });
});

describe('handlers 实时 Vision LLM 路由与回退', () => {
    function buildHandlers(visionConfigured: boolean, lines: Array<{text: string; bbox: {x0: number; y0: number; x1: number; y1: number}}>) {
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,local', lines: []}));
        const translateTexts = vi.fn(async (req: {origin: string | string[]}) =>
            typeof req.origin === 'string' ? `译:${req.origin}` : req.origin.map(s => `译:${s}`),
        );
        const recognizeWithVision = vi.fn(async () => ({
            providerId: 'vision-llm',
            kind: 'vision-llm' as const,
            lines,
        }));
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage,
            fetchImage: vi.fn(),
            translateTexts,
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
            isVisionOcrConfigured: () => visionConfigured,
            recognizeWithVision,
        });
        const translateHandler = handlers.find(h => h.type === 'fluentReadImageTranslate')!;
        return {translateHandler, translateImage, translateTexts, recognizeWithVision};
    }

    it('韩语与显式 vision 请求在视觉模型就绪时端到端识别并翻译行文本，漫画模式透传 manga profile', async () => {
        const {translateHandler, translateImage, recognizeWithVision} = buildHandlers(true, [
            {text: '안녕하세요', bbox: {x0: 10, y0: 10, x1: 200, y1: 40}},
            {text: '123', bbox: {x0: 10, y0: 50, x1: 80, y1: 80}},
        ]);

        const koRes = await translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'ko',
            manga: true,
        }) as Record<string, unknown>;
        expect(recognizeWithVision).toHaveBeenCalledWith('data:image/png;base64,a', expect.objectContaining({
            sourceLanguage: 'ko',
            profile: 'manga',
        }));
        expect(translateImage).not.toHaveBeenCalled();
        expect(koRes).toEqual({
            success: true,
            image: '',
            mangaPatches: {width: 1, height: 1, patches: []},
            ocrProvider: 'vision-llm',
            lines: [
                {text: '译:안녕하세요', sourceText: '안녕하세요', bbox: {x0: 10, y0: 10, x1: 200, y1: 40}, backgroundColor: 'transparent', renderSkipped: true},
                {text: '123', sourceText: '123', bbox: {x0: 10, y0: 50, x1: 80, y1: 80}, backgroundColor: 'transparent', renderSkipped: true},
            ],
        });

        // 漫画模式经由 client.ts 往返校验，不抛「图片翻译服务不可用」
        vi.stubGlobal('browser', {
            runtime: {
                sendMessage: vi.fn((message: Parameters<typeof translateHandler.handle>[0]) => translateHandler.handle(message)),
            },
        });
        await expect(translateImageInExtension('data:image/png;base64,a', 'ko', '', {manga: true})).resolves.toMatchObject({
            image: '',
            mangaPatches: {width: 1, height: 1, patches: []},
            lines: [
                {text: '译:안녕하세요', sourceText: '안녕하세요', renderSkipped: true},
                {text: '123', sourceText: '123', renderSkipped: true},
            ],
        });

        // 视觉识别返回空列表时直接返回空结果，不调用文本翻译（普通图保持 imageUnchanged，漫画返回空 mangaPatches）
        const empty = buildHandlers(true, []);
        const emptyRes = await empty.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,empty',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        }) as Record<string, unknown>;
        expect(emptyRes).toEqual({success: true, image: '', imageUnchanged: true, ocrProvider: 'vision-llm', lines: []});
        const emptyMangaRes = await empty.translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,empty',
            sourceLanguage: 'ko',
            manga: true,
        }) as Record<string, unknown>;
        expect(emptyMangaRes).toEqual({success: true, image: '', mangaPatches: {width: 1, height: 1, patches: []}, ocrProvider: 'vision-llm', lines: []});
        expect(empty.translateTexts).not.toHaveBeenCalled();

        // 普通模式（非漫画）仍返回 imageUnchanged: true 并通过 client.ts 校验
        const normalRes = await translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'ko',
        }) as Record<string, unknown>;
        expect(normalRes).toMatchObject({success: true, image: '', imageUnchanged: true, ocrProvider: 'vision-llm'});
    });

    it('视觉模型未就绪时：显式 vision 报错引导，非显式韩语回退本地路径报告明确提示', async () => {
        const {translateHandler, translateImage} = buildHandlers(false, []);
        await expect(translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'en',
            ocrEngine: 'vision',
        })).rejects.toThrow('当前图片翻译服务模型不支持 AI 视觉识图');

        await translateHandler.handle({
            type: 'fluentReadImageTranslate',
            image: 'data:image/png;base64,a',
            sourceLanguage: 'ko',
            ocrEngine: 'auto',
        });
        expect(translateImage).toHaveBeenCalledOnce();
    });

    it('Vision OCR 部分翻译失败时仅在失败行标记 translationFailed 并经 client.ts 端到端透传', async () => {
        const lines = [
            {text: 'First Korean sentence', bbox: {x0: 10, y0: 10, x1: 200, y1: 40}},
            {text: 'Second failing sentence', bbox: {x0: 10, y0: 50, x1: 200, y1: 80}},
        ];
        const translateTexts = vi.fn(async (req: {origin: string | string[]}) => {
            if (req.origin === 'Second failing sentence') throw Object.assign(new Error('quota hit'), {statusCode: 403});
            return `译:${req.origin}`;
        });
        const handlers = createImageTranslationBackgroundHandlers({
            translateImage: vi.fn(),
            fetchImage: vi.fn(),
            translateTexts,
            getTranslationService: () => 'openai',
            supportsBatchTranslation: () => false,
            downloadLanguages: vi.fn(),
            markLanguagesDownloaded: vi.fn(),
            isVisionOcrConfigured: () => true,
            recognizeWithVision: vi.fn(async () => ({providerId: 'vision-llm', kind: 'vision-llm' as const, lines})),
        });
        const translateHandler = handlers.find(h => h.type === 'fluentReadImageTranslate')!;
        vi.stubGlobal('browser', {
            runtime: {
                sendMessage: vi.fn((message: Parameters<typeof translateHandler.handle>[0]) => translateHandler.handle(message)),
            },
        });
        const result = await translateImageInExtension('data:image/png;base64,a', 'ko', 'Page');
        expect(result.imageUnchanged).toBe(true);
        expect(result.lines).toEqual([
            {
                text: '译:First Korean sentence',
                sourceText: 'First Korean sentence',
                bbox: {x0: 10, y0: 10, x1: 200, y1: 40},
                backgroundColor: 'transparent',
                renderSkipped: true,
            },
            {
                text: 'Second failing sentence',
                sourceText: 'Second failing sentence',
                bbox: {x0: 10, y0: 50, x1: 200, y1: 80},
                backgroundColor: 'transparent',
                renderSkipped: true,
                translationFailed: true,
            },
        ]);
    });
});
