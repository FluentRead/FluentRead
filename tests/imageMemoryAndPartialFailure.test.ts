import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    evictOffscreenActiveBitmaps,
    isFluentReadUiMutationRecord,
    releaseTranslatedSurfaceResources,
} from '@/src/features/image-translation/content/imageMemoryCache';
import {translateImageTexts} from '@/src/features/image-translation/background/imageTextTranslator';
import {IMAGE_OCR_I18N_MESSAGES, translateImageOcrMessage} from '@/src/core/i18n/messages/image-ocr';
import {createImageRoutes} from '@/src/app/offscreen/routes/imageRoutes';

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

    it('imageRoutes 只接受 paddle 或省略 ocrEngine 并拒绝非法或非离屏枚举', async () => {
        const translateImage = vi.fn(async () => ({image: 'data:image/png;base64,ok', lines: []}));
        const routes = createImageRoutes({
            fetchImage: vi.fn(),
            translateImage,
            translateArea: vi.fn(),
            downloadOcrLanguages: vi.fn(),
        } as never);

        const responses: unknown[] = [];
        for (const engine of ['paddle', undefined, 'auto', 'vision', 'tesseract', 'invalid-engine']) {
            await new Promise<void>(resolve => {
                routes.FLUENT_READ_IMAGE_TRANSLATE_OFFSCREEN(
                    {image: 'data:image/png;base64,a', sourceLanguage: 'en', ...(engine === undefined ? {} : {ocrEngine: engine})},
                    {} as never,
                    response => { responses.push(response); resolve(); },
                );
            });
        }
        expect(responses[0]).toMatchObject({success: true});
        expect(responses[1]).toMatchObject({success: true});
        for (const rejected of responses.slice(2)) {
            expect(rejected).toMatchObject({success: false, error: '图片识别方式无效'});
        }
    });
});
