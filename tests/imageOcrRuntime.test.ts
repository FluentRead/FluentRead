import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {NumericEvidenceOcrLine} from '@/src/features/image-translation/core';
import {
    assertLocalOcrLanguageSupported,
    getImageOcrModelLanguages,
    getRequiredImageOcrLanguages,
    getUnsupportedLocalOcrLanguageLabel,
    normalizeImageOcrLanguageCodes,
} from '@/src/features/image-translation/ocrLanguages';
import {createSharedOcrTasks} from '@/src/features/image-translation/ocr/sharedOcrTasks';

const mocks = vi.hoisted(() => ({
    mangaRecognize: vi.fn(),
    mangaDispose: vi.fn(),
    loadMangaOcrAssets: vi.fn(),
    removeOcrModelFiles: vi.fn(),
}));

vi.mock('@/src/features/image-translation/ocr/mangaOcr', () => ({
    mangaOcrRuntime: {
        recognize: mocks.mangaRecognize,
        dispose: mocks.mangaDispose,
    },
}));

vi.mock('@/src/features/image-translation/runtime/offscreen/mangaOcrAssets', () => ({
    loadMangaOcrAssets: mocks.loadMangaOcrAssets,
    MANGA_OCR_MODEL_BYTES: 100_000,
}));

vi.mock('@/src/features/image-translation/ocr/ocrModelCache', () => ({
    removeOcrModelFiles: mocks.removeOcrModelFiles,
}));

import {
    clearImageRecognitionCache,
    createDefaultOcrPipeline,
    disposeImageOcrWorker,
    downloadImageOcrLanguages,
    lookupCachedImageRecognition,
    recognizeImage,
    removeImageOcrLanguages,
    storeCachedImageRecognition,
} from '@/src/features/image-translation/ocr/ocrRuntime';

interface ImageSpec {
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    mode?: 'load' | 'error' | 'pending';
}

const imageSpecs: ImageSpec[] = [];
const createdImages: MockImage[] = [];

class MockImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    width: number;
    height: number;
    naturalWidth: number;
    naturalHeight: number;
    private value = '';
    private readonly spec: ImageSpec;

    constructor() {
        this.spec = imageSpecs.shift() ?? {};
        this.width = this.spec.width ?? 120;
        this.height = this.spec.height ?? 60;
        this.naturalWidth = this.spec.naturalWidth ?? this.width;
        this.naturalHeight = this.spec.naturalHeight ?? this.height;
        createdImages.push(this);
    }

    get src() {
        return this.value;
    }

    set src(value: string) {
        this.value = value;
        if (!value || this.spec.mode === 'pending') return;
        queueMicrotask(() => {
            if (this.spec.mode === 'error') this.onerror?.();
            else this.onload?.();
        });
    }
}

const sampleLine = (text = 'Hello', extra: Partial<NumericEvidenceOcrLine> = {}): NumericEvidenceOcrLine => ({
    text,
    bbox: {x0: 10, y0: 12, x1: 90, y1: 32},
    ruby: [{text: 'r', bbox: {x0: 10, y0: 4, x1: 20, y1: 12}}],
    ...extra,
});

beforeEach(() => {
    vi.resetAllMocks();
    imageSpecs.length = 0;
    createdImages.length = 0;
    mocks.mangaDispose.mockResolvedValue(undefined);
    mocks.loadMangaOcrAssets.mockResolvedValue(undefined);
    mocks.removeOcrModelFiles.mockResolvedValue(undefined);
    mocks.mangaRecognize.mockResolvedValue([sampleLine()]);
    vi.stubGlobal('Image', MockImage);
    disposeImageOcrWorker();
    mocks.mangaDispose.mockClear();
});

afterEach(() => {
    disposeImageOcrWorker();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('ocrLanguages 统一 PaddleOCR 引擎路由', () => {
    it('规范化 OCR 语言包、模型列表并对本地暂未覆盖的语系给出中文引导提示', () => {
        expect(getImageOcrModelLanguages(['jpn', 'eng', 'jpn'])).toEqual(['jpn', 'jpn_vert', 'eng']);
        expect(getRequiredImageOcrLanguages('zh_CN')).toEqual(['chi_sim', 'eng']);
        expect(getRequiredImageOcrLanguages('zh-TW')).toEqual(['chi_tra', 'eng']);
        expect(getRequiredImageOcrLanguages('en-US')).toEqual(['eng']);
        expect(getRequiredImageOcrLanguages('ja-JP')).toEqual(['jpn', 'eng']);
        expect(getRequiredImageOcrLanguages('auto')).toEqual(['chi_sim', 'chi_tra', 'eng', 'jpn']);
        expect(normalizeImageOcrLanguageCodes('not-array')).toEqual([]);
        expect(normalizeImageOcrLanguageCodes(['eng', 'invalid', 123, 'jpn', 'eng'])).toEqual(['eng', 'jpn']);

        // 显式指定内置 PaddleOCR 暂未覆盖的语系时给出中文引导提示；受支持语系全部放行。
        for (const [lang, expectedLabel] of [
            ['ko', '韩语'],
            ['ko-KR', '韩语'],
            ['ru', '俄语'],
            ['ru_RU', '俄语'],
            ['ar', '阿拉伯语'],
            ['ar-SA', '阿拉伯语'],
            ['he', '希伯来语'],
            ['he-IL', '希伯来语'],
            ['iw', '希伯来语'],
        ] as const) {
            expect(getUnsupportedLocalOcrLanguageLabel(lang)).toBe(expectedLabel);
            expect(() => assertLocalOcrLanguageSupported(lang))
                .toThrow(`当前本地 PaddleOCR 暂不支持${expectedLabel}文字识别，请切换为 AI 视觉识图翻译`);
        }
        for (const supported of ['auto', 'zh', 'zh-Hans', 'zh-Hant', 'en', 'en-US', 'ja', 'ja-JP', 'fr', 'de', 'es']) {
            expect(getUnsupportedLocalOcrLanguageLabel(supported)).toBeUndefined();
            expect(() => assertLocalOcrLanguageSupported(supported)).not.toThrow();
        }
    });
});

describe('基于共享 ONNX PaddleOCR 的统一 OCR 运行时', () => {
    it('解码图片并委托 mangaOcrRuntime 识别，完成后释放自有 Image 并在缓存命中时深拷贝隔离', async () => {
        const sourceBox = {x0: 10, y0: 12, x1: 50, y1: 32};
        const progress = vi.fn();
        mocks.mangaRecognize.mockImplementationOnce(async (_img, _lang, width, height, _signal, onProgress, source, profile) => {
            expect([width, height, profile]).toEqual([120, 60, 'image']);
            expect(source).toBe(createdImages[0]);
            onProgress('preparing', undefined);
            onProgress('recognizing', 42);
            return [sampleLine('Hello', {sourceBoxes: [sourceBox]})];
        });

        const first = await recognizeImage('data:image/png;base64,img1', 'en', undefined, {onProgress: progress});
        expect(first).toEqual([sampleLine('Hello', {sourceBoxes: [sourceBox]})]);
        expect(progress).toHaveBeenCalledExactlyOnceWith(42);
        expect(createdImages).toHaveLength(1);
        expect(createdImages[0].src).toBe('');

        // 修改首次返回值不能污染后续缓存命中
        first[0].bbox.x0 = 999;
        first[0].sourceBoxes![0].x1 = 888;
        const cachedProgress = vi.fn();
        const second = await recognizeImage('data:image/png;base64,img1', 'en', undefined, {onProgress: cachedProgress});
        expect(mocks.mangaRecognize).toHaveBeenCalledOnce();
        expect(second[0].bbox.x0).toBe(10);
        expect(second[0].sourceBoxes![0].x1).toBe(50);
        expect(cachedProgress).not.toHaveBeenCalled();
    });

    it('借用调用方已解码图片时不重复解码也不在结束后清空其 src，支持 naturalWidth 回退到 width', async () => {
        const borrowed = new MockImage();
        borrowed.naturalWidth = 0;
        borrowed.naturalHeight = 0;
        borrowed.width = 200;
        borrowed.height = 100;
        borrowed.src = 'data:image/png;base64,borrowed';
        const beforeCount = createdImages.length;

        await recognizeImage('data:image/png;base64,borrowed', 'ja', undefined, {decodedImage: borrowed as unknown as HTMLImageElement});
        expect(createdImages).toHaveLength(beforeCount);
        expect(mocks.mangaRecognize).toHaveBeenCalledWith(
            'data:image/png;base64,borrowed',
            'ja',
            200,
            100,
            expect.any(AbortSignal),
            expect.any(Function),
            borrowed,
            'image',
        );
        expect(borrowed.src).toBe('data:image/png;base64,borrowed');
    });

    it('区分 ordinary 与 manga 视图：默认过滤 guardOnly，includeMangaNumericConfidence 返回完整列表且共用缓存', async () => {
        const guard: NumericEvidenceOcrLine = {text: '', bbox: {x0: 1, y0: 1, x1: 10, y1: 10}, guardOnly: true};
        mocks.mangaRecognize.mockResolvedValueOnce([sampleLine('Label'), guard]);

        const ordinary = await recognizeImage('guard-img', 'en');
        expect(ordinary).toEqual([sampleLine('Label')]);

        const mangaView = await recognizeImage('guard-img', 'en', undefined, {includeMangaNumericConfidence: true});
        expect(mangaView).toEqual([sampleLine('Label'), guard]);
        expect(mocks.mangaRecognize).toHaveBeenCalledOnce();

        // 首次直接请求 manga 视图也能从在途返回完整列表
        mocks.mangaRecognize.mockResolvedValueOnce([sampleLine('Fresh'), guard]);
        const directManga = await recognizeImage('guard-img-2', 'en', undefined, {includeMangaNumericConfidence: true});
        expect(directManga).toEqual([sampleLine('Fresh'), guard]);
    });

    it('按 profile（image/area/document）与 documentLayout（auto/sparse）隔离缓存，useCache=false 强制跳过缓存与在途合并', async () => {
        mocks.mangaRecognize.mockResolvedValue([sampleLine('Text')]);

        await recognizeImage('same-img', 'en', undefined, {profile: 'image'});
        await recognizeImage('same-img', 'en', undefined, {profile: 'area'});
        await recognizeImage('same-img', 'en', undefined, {profile: 'document'});
        await recognizeImage('same-img', 'en', undefined, {profile: 'document', documentLayout: 'sparse'});
        // 再次调用相同 document 默认 auto 命中缓存
        await recognizeImage('same-img', 'en', undefined, {profile: 'document', documentLayout: 'auto'});
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(4);

        // useCache=false 跳过完成缓存且不覆盖原缓存
        mocks.mangaRecognize.mockResolvedValueOnce([sampleLine('FreshText')]);
        const fresh = await recognizeImage('same-img', 'en', undefined, {profile: 'area', useCache: false});
        expect(fresh[0].text).toBe('FreshText');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(5);
        const stillCached = await recognizeImage('same-img', 'en', undefined, {profile: 'area'});
        expect(stillCached[0].text).toBe('Text');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(5);
    });

    it('空结果或纯空白结果不写入负缓存，重试会重新识别', async () => {
        mocks.mangaRecognize.mockResolvedValueOnce([]);
        expect(await recognizeImage('empty-img', 'en')).toEqual([]);

        mocks.mangaRecognize.mockResolvedValueOnce([sampleLine('   ')]);
        expect(await recognizeImage('empty-img', 'en')).toEqual([sampleLine('   ')]);

        mocks.mangaRecognize.mockResolvedValueOnce([sampleLine('Recovered')]);
        expect(await recognizeImage('empty-img', 'en')).toEqual([sampleLine('Recovered')]);
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(3);
    });

    it('完成缓存遵守最大条目数（3）与字节上限（12 MiB），命中会刷新 LRU 顺序，超大单条不入缓存', async () => {
        mocks.mangaRecognize.mockResolvedValue([sampleLine('A')]);
        await recognizeImage('img-1', 'en');
        await recognizeImage('img-2', 'en');
        await recognizeImage('img-3', 'en');
        // 刷新 img-1 的 LRU 位置，写入 img-4 应淘汰 img-2 而保留 img-1
        await recognizeImage('img-1', 'en');
        await recognizeImage('img-4', 'en');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(4);

        await recognizeImage('img-1', 'en');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(4);
        await recognizeImage('img-2', 'en');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(5);

        // 单条超过 12 MiB 不缓存
        const hugeKey = 'h'.repeat(7 * 1024 * 1024);
        await recognizeImage(hugeKey, 'en');
        await recognizeImage(hugeKey, 'en');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(7);

        // 两条各约 7 MiB 累加超出 12 MiB 时淘汰较旧条目
        disposeImageOcrWorker();
        const mediumA = 'a'.repeat(3_600_000);
        const mediumB = 'b'.repeat(3_600_000);
        await recognizeImage(mediumA, 'en');
        await recognizeImage(mediumB, 'en');
        await recognizeImage(mediumA, 'en');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(10);
    });

    it('处理预取消、解码错误、解码超时、解码中取消、非法尺寸及识别后取消', async () => {
        // 1. 预取消直接拒绝，不创建 Image
        const preAbort = new AbortController();
        preAbort.abort();
        await expect(recognizeImage('pre', 'en', preAbort.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(createdImages).toHaveLength(0);

        // 2. 解码错误
        imageSpecs.push({mode: 'error'});
        await expect(recognizeImage('broken', 'en')).rejects.toThrow('图片数据无法解码');
        expect(createdImages.at(-1)!.src).toBe('');

        // 3. 解码超时
        vi.useFakeTimers();
        imageSpecs.push({mode: 'pending'});
        const timeoutTask = recognizeImage('slow', 'en');
        const timeoutAssert = expect(timeoutTask).rejects.toThrow('图片解码超时');
        await vi.advanceTimersByTimeAsync(15_000);
        await timeoutAssert;
        expect(createdImages.at(-1)!.src).toBe('');
        vi.useRealTimers();

        // 4. 解码中取消
        imageSpecs.push({mode: 'pending'});
        const midDecodeAbort = new AbortController();
        const pendingDecode = recognizeImage('pending', 'en', midDecodeAbort.signal);
        midDecodeAbort.abort();
        await expect(pendingDecode).rejects.toMatchObject({name: 'AbortError'});
        expect(createdImages.at(-1)!.src).toBe('');

        // 5. 非法尺寸（含 0 与 NaN）
        for (const [width, height] of [[0, 10], [10, 0], [NaN, 10], [10, NaN]]) {
            imageSpecs.push({width, height, naturalWidth: width, naturalHeight: height});
            await expect(recognizeImage(`bad-${width}-${height}`, 'en')).rejects.toThrow('图片尺寸无效');
            expect(createdImages.at(-1)!.src).toBe('');
        }

        // 6. 解码完成瞬间任务已取消（借用已解码图片但模拟异步取消后检查）
        const postDecodeAbort = new AbortController();
        const fakeDecoded = new MockImage();
        // 利用自定义 signal 在 loadOcrImage resolve 之后变为 aborted，覆盖解码后 taskSignal.aborted 分支
        imageSpecs.push({mode: 'pending'});
        const abortAfterLoad = new AbortController();
        const afterLoadPromise = recognizeImage('after-load', 'en', abortAfterLoad.signal);
        const img = createdImages.at(-1)!;
        // 触发 onload 后紧接在下一个微任务前 abort
        img.onload!();
        abortAfterLoad.abort();
        await expect(afterLoadPromise).rejects.toMatchObject({name: 'AbortError'});

        // 7. 识别完成但期间取消不缓存且抛出 AbortError
        const duringRecAbort = new AbortController();
        mocks.mangaRecognize.mockImplementationOnce(async (_img, _lang, _w, _h, taskSignal) => {
            duringRecAbort.abort();
            expect(taskSignal.aborted).toBe(true);
            return [sampleLine('Late')];
        });
        await expect(recognizeImage('late-abort', 'en', duringRecAbort.signal, {decodedImage: fakeDecoded as unknown as HTMLImageElement})).rejects.toMatchObject({name: 'AbortError'});
        expect(postDecodeAbort.signal.aborted).toBe(false);
    });

    it('loadOcrImage 在 signal 已经 aborted 时立即失败且不触发识别', async () => {
        // 通过两个订阅者共享同一个 operation，在解码开始前全部取消，覆盖 loadOcrImage 内 signal?.aborted 保护
        const controller = new AbortController();
        let startCount = 0;
        const OrigImage = MockImage;
        vi.stubGlobal('Image', class extends OrigImage {
            constructor() {
                super();
                startCount += 1;
                controller.abort();
            }
        });
        await expect(recognizeImage('abort-in-ctor', 'en', controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(startCount).toBe(1);
        expect(mocks.mangaRecognize).not.toHaveBeenCalled();
    });

    it('downloadImageOcrLanguages 预加载 PaddleOCR 资源并按字节映射进度，支持预取消', async () => {
        const aborted = new AbortController();
        aborted.abort();
        await expect(downloadImageOcrLanguages(['eng'], aborted.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(mocks.loadMangaOcrAssets).not.toHaveBeenCalled();

        const onProgress = vi.fn();
        mocks.loadMangaOcrAssets.mockImplementationOnce(async (_signal, report) => {
            report(25);
            report(100);
        });
        await downloadImageOcrLanguages(['eng', 'jpn'], undefined, onProgress);
        expect(onProgress).toHaveBeenNthCalledWith(1, {loaded: 25_000, total: 100_000});
        expect(onProgress).toHaveBeenNthCalledWith(2, {loaded: 100_000, total: 100_000});

        // 无进度回调也能安全执行
        mocks.loadMangaOcrAssets.mockImplementationOnce(async (_signal, report) => {
            report(50);
        });
        await expect(downloadImageOcrLanguages(['chi_sim'])).resolves.toBeUndefined();
    });

    it('removeImageOcrLanguages 清理历史 IndexedDB 缓存键并清空内存完成缓存', async () => {
        await recognizeImage('cached-before-remove', 'ja');
        expect(mocks.mangaRecognize).toHaveBeenCalledOnce();

        await removeImageOcrLanguages(['jpn', 'eng']);
        expect(mocks.removeOcrModelFiles).toHaveBeenCalledExactlyOnceWith(['jpn', 'jpn_vert', 'eng']);

        await recognizeImage('cached-before-remove', 'ja');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(2);
    });

    it('disposeImageOcrWorker 释放底层会话（吞掉释放异常）并清空内存缓存', async () => {
        await recognizeImage('cached-before-dispose', 'en');
        mocks.mangaDispose.mockRejectedValueOnce(new Error('already disposed'));
        disposeImageOcrWorker();
        await Promise.resolve();
        expect(mocks.mangaDispose).toHaveBeenCalledOnce();

        await recognizeImage('cached-before-dispose', 'en');
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(2);
    });

    it('显式选择韩语/俄语/阿拉伯语/希伯来语时在解码和推理前直接抛出明确引导错误', async () => {
        for (const [lang, label] of [['ko', '韩语'], ['ru', '俄语'], ['ar', '阿拉伯语'], ['he', '希伯来语']] as const) {
            await expect(recognizeImage('data:image/png;base64,img', lang))
                .rejects.toThrow(`当前本地 PaddleOCR 暂不支持${label}文字识别，请切换为 AI 视觉识图翻译`);
        }
        expect(createdImages).toHaveLength(0);
        expect(mocks.mangaRecognize).not.toHaveBeenCalled();
    });

    it('area 与 document 识别默认跳过图片检测与段落间距侧车，document 走高保真文档 profile 且单图显式关闭时保留侧车', async () => {
        await recognizeImage('area-img', 'en', undefined, {profile: 'area'});
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'area-img', 'en', 120, 60, expect.any(AbortSignal), expect.any(Function), expect.anything(), 'image', {skipImageEvidence: true},
        );
        await recognizeImage('doc-img', 'en', undefined, {profile: 'document'});
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'doc-img', 'en', 120, 60, expect.any(AbortSignal), expect.any(Function), expect.anything(), 'document', {skipImageEvidence: true, documentLayout: 'auto'},
        );
        const {recognizeDocumentImage} = await import('@/src/features/image-translation/ocr/ocrRuntime');
        await recognizeDocumentImage('doc-default-img', 'en');
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'doc-default-img', 'en', 120, 60, expect.any(AbortSignal), expect.any(Function), expect.anything(), 'document', {skipImageEvidence: true, documentLayout: 'auto'},
        );
        await recognizeDocumentImage('doc-sparse-img', 'en', undefined, {documentLayout: 'sparse'});
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'doc-sparse-img', 'en', 120, 60, expect.any(AbortSignal), expect.any(Function), expect.anything(), 'document', {skipImageEvidence: true, documentLayout: 'sparse'},
        );
        // 有 Canvas 2D 时，area 预处理将 2x+pad 图像交给识别器并把结果坐标映回原图
        const fakeCanvas = {
            width: 0, height: 0,
            getContext: () => ({fillStyle: '', imageSmoothingEnabled: false, imageSmoothingQuality: '', fillRect: vi.fn(), drawImage: vi.fn()}),
            toDataURL: () => 'data:image/png;base64,area-2x',
        };
        vi.stubGlobal('document', {createElement: () => fakeCanvas});
        mocks.mangaRecognize.mockResolvedValueOnce([{text: 'hi', bbox: {x0: 30, y0: 20, x1: 110, y1: 50}}]);
        const restoredArea = await recognizeImage('area-upscale', 'en', undefined, {profile: 'area'});
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'data:image/png;base64,area-2x', 'en', 260, 140, expect.any(AbortSignal), expect.any(Function), undefined, 'image', {skipImageEvidence: true},
        );
        expect(restoredArea).toEqual([{text: 'hi', bbox: {x0: 10, y0: 5, x1: 50, y1: 20}}]);

        // createImageBitmap 可用时：非 SVG 走零编码 ImageBitmap（不调用 toDataURL），结束后 close()；SVG 保持 PNG data URL 回退
        const mockBitmap = {width: 260, height: 140, close: vi.fn()} as unknown as ImageBitmap;
        const createImageBitmapSpy = vi.fn(async () => mockBitmap);
        const toDataURLSpy = vi.fn(() => 'data:image/png;base64,svg-2x');
        vi.stubGlobal('createImageBitmap', createImageBitmapSpy);
        vi.stubGlobal('document', {
            createElement: () => ({
                width: 0, height: 0,
                getContext: () => ({fillStyle: '', imageSmoothingEnabled: false, imageSmoothingQuality: '', fillRect: vi.fn(), drawImage: vi.fn()}),
                toDataURL: toDataURLSpy,
            }),
        });
        mocks.mangaRecognize.mockResolvedValueOnce([{text: 'bm', bbox: {x0: 30, y0: 20, x1: 110, y1: 50}}]);
        const bitmapArea = await recognizeImage('area-bitmap', 'en', undefined, {profile: 'area'});
        expect(createImageBitmapSpy).toHaveBeenCalledOnce();
        expect(toDataURLSpy).not.toHaveBeenCalled();
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'area-bitmap', 'en', 260, 140, expect.any(AbortSignal), expect.any(Function), mockBitmap, 'image', {skipImageEvidence: true},
        );
        expect(mockBitmap.close).toHaveBeenCalledOnce();
        expect(bitmapArea).toEqual([{text: 'bm', bbox: {x0: 10, y0: 5, x1: 50, y1: 20}}]);

        // SVG 即使存在 createImageBitmap 也必须走同步 PNG 栅格化路径
        mocks.mangaRecognize.mockResolvedValueOnce([{text: 'svg', bbox: {x0: 30, y0: 20, x1: 110, y1: 50}}]);
        await recognizeImage('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'en', undefined, {profile: 'area'});
        expect(createImageBitmapSpy).toHaveBeenCalledOnce();
        expect(toDataURLSpy).toHaveBeenCalledOnce();
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'data:image/png;base64,svg-2x', 'en', 260, 140, expect.any(AbortSignal), expect.any(Function), undefined, 'image', {skipImageEvidence: true},
        );

        // createImageBitmap 异步等待期间取消仍会抛 AbortError 并关闭新建位图
        const abortBitmap = {width: 260, height: 140, close: vi.fn()} as unknown as ImageBitmap;
        const bitmapAbortController = new AbortController();
        createImageBitmapSpy.mockImplementationOnce(async () => {
            bitmapAbortController.abort();
            return abortBitmap;
        });
        await expect(recognizeImage('area-bitmap-abort', 'en', bitmapAbortController.signal, {profile: 'area'}))
            .rejects.toMatchObject({name: 'AbortError'});
        expect(abortBitmap.close).toHaveBeenCalledOnce();

        vi.stubGlobal('createImageBitmap', undefined);
        vi.stubGlobal('document', undefined);
        await recognizeImage('area-with-evidence', 'en', undefined, {profile: 'area', skipImageEvidence: false});
        expect(mocks.mangaRecognize.mock.calls.at(-1)).toHaveLength(8);
    });

    it('已知非 SVG 普通图片尺寸时跳过重复 DOM Image 解码，area 预处理、SVG 与非法 dimensions 仍安全校验', async () => {
        const result = await recognizeImage('data:image/png;base64,known-size', 'en', undefined, {
            profile: 'image',
            dimensions: {width: 320, height: 180},
        });
        expect(result).toEqual([sampleLine()]);
        expect(createdImages).toHaveLength(0);
        expect(mocks.mangaRecognize).toHaveBeenLastCalledWith(
            'data:image/png;base64,known-size',
            'en',
            320,
            180,
            expect.any(AbortSignal),
            expect.any(Function),
            undefined,
            'image',
        );

        // area 需要 2× + 10px 留白预处理，即使传入 dimensions 也必须解码以执行预处理
        await recognizeImage('data:image/png;base64,area-size', 'en', undefined, {
            profile: 'area',
            dimensions: {width: 320, height: 180},
        });
        expect(createdImages).toHaveLength(1);
        expect(createdImages[0].src).toBe('');

        // SVG 必须继续解码出 HTMLImageElement 供 Worker 栅格化，即使传入了 dimensions
        await recognizeImage('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', 'en', undefined, {
            profile: 'image',
            dimensions: {width: 120, height: 60},
        });
        expect(createdImages).toHaveLength(2);
        expect(createdImages[1].src).toBe('');

        // 非法 dimensions 直接报错且不触发解码或推理
        const callCount = mocks.mangaRecognize.mock.calls.length;
        for (const bad of [{width: 0, height: 10}, {width: 10, height: Number.NaN}]) {
            await expect(recognizeImage('data:image/png;base64,bad-dim', 'en', undefined, {
                profile: 'area',
                dimensions: bad,
            })).rejects.toThrow('图片尺寸无效');
        }
        expect(createdImages).toHaveLength(2);
        expect(mocks.mangaRecognize).toHaveBeenCalledTimes(callCount);
    });

    it('storeCachedImageRecognition 重复写入同键时正确扣除旧字节，避免 OCR LRU 容量饥饿至 0', () => {
        const bigImage = `data:image/png;base64,${'A'.repeat(4_000_000)}`;
        const otherImage = `data:image/png;base64,${'B'.repeat(1_000_000)}`;
        const line = [sampleLine()];
        storeCachedImageRecognition(bigImage, 'en', line);
        storeCachedImageRecognition(bigImage, 'en', line);
        storeCachedImageRecognition(otherImage, 'en', line);
        expect(lookupCachedImageRecognition(otherImage, 'en')).toEqual(line);
        expect(lookupCachedImageRecognition(bigImage, 'en')).toEqual(line);
    });
});

describe('同图在途识别的订阅和取消', () => {
    it('完成后迟到的自定义取消回调不重复结算，也不影响下一次同图任务', async () => {
        const tasks = createSharedOcrTasks<string>(); let cancel!: () => void;
        const signal = {aborted: false, addEventListener: (_type: string, callback: () => void) => {cancel = callback;}, removeEventListener: vi.fn()} as unknown as AbortSignal;
        await expect(tasks.run('same', async () => 'done', signal)).resolves.toBe('done');
        let complete!: (value: string) => void;
        const next = tasks.run('same', () => new Promise(resolve => {complete = resolve;}));
        cancel(); complete('next');
        await expect(next).resolves.toBe('next');
        expect(signal.removeEventListener).toHaveBeenCalledOnce();
    });
    it('共享真实进度，后加入者收到最近进度，展示回调异常不影响其他调用方', async () => {
        const tasks = createSharedOcrTasks<string>();
        let complete!: (value: string) => void; let notify!: (value: number) => void;
        const operation = vi.fn((_signal, progress) => {
            notify = progress; return new Promise<string>(resolve => {complete = resolve;});
        });
        const first = tasks.run('same', operation, undefined, () => {throw new Error('detached');});
        notify(30); const progress = vi.fn();
        const second = tasks.run('same', operation, undefined, progress);
        expect(progress).toHaveBeenCalledWith(30);
        notify(40); complete('done');
        expect(await Promise.all([first, second])).toEqual(['done', 'done']);
        expect(operation).toHaveBeenCalledOnce();
        expect(progress).toHaveBeenLastCalledWith(40);
    });

    it('最后一个订阅取消才终止任务，重试不会被旧进度和迟到结果清掉', async () => {
        const tasks = createSharedOcrTasks<string>();
        const controllers = [new AbortController(), new AbortController()];
        let sharedSignal!: AbortSignal; let complete!: (value: string) => void; let notify!: (value: number) => void;
        const firstOperation = vi.fn((signal, progress) => {
            sharedSignal = signal; notify = progress; return new Promise<string>(resolve => {complete = resolve;});
        });
        const progress = vi.fn();
        const first = tasks.run('same', firstOperation, controllers[0].signal, progress);
        const second = tasks.run('same', firstOperation, controllers[1].signal);
        const firstRejected = expect(first).rejects.toMatchObject({name: 'AbortError'});
        const secondRejected = expect(second).rejects.toMatchObject({name: 'AbortError'});
        controllers[0].abort(); await firstRejected; expect(sharedSignal.aborted).toBe(false);
        controllers[1].abort(); await secondRejected; expect(sharedSignal.aborted).toBe(true);
        notify(99); expect(progress).not.toHaveBeenCalled();
        let retryComplete!: (value: string) => void;
        const retryOperation = vi.fn(() => new Promise<string>(resolve => {retryComplete = resolve;}));
        const retry = tasks.run('same', retryOperation);
        complete('stale'); await Promise.resolve(); await Promise.resolve();
        const joined = tasks.run('same', retryOperation);
        retryComplete('fresh');
        expect(await Promise.all([retry, joined])).toEqual(['fresh', 'fresh']);
        expect(retryOperation).toHaveBeenCalledOnce();
    });

    it('预取消不执行，失败向所有订阅传播并允许重试，包括 undefined 拒绝原因', async () => {
        const tasks = createSharedOcrTasks<string>(); const controller = new AbortController(); controller.abort();
        const operation = vi.fn(async () => 'unexpected');
        await expect(tasks.run('cancelled', operation, controller.signal)).rejects.toMatchObject({name: 'AbortError'});
        expect(operation).not.toHaveBeenCalled();
        const fail = () => Promise.reject(undefined);
        const first = tasks.run('failed', fail); const second = tasks.run('failed', fail);
        expect(await Promise.allSettled([first, second])).toEqual([
            {status: 'rejected', reason: undefined}, {status: 'rejected', reason: undefined},
        ]);
        await expect(tasks.run('failed', async () => 'retry')).resolves.toBe('retry');
    });
});

describe('共享完成缓存与默认识别管线装配', () => {
    it('支持外部读写共享 LRU 缓存并跳过空结果与 guardOnly-only 写入，且默认管线串联 Paddle 与可选 Vision', async () => {
        const key = 'data:image/png;base64,shared-cache-entry';
        expect(lookupCachedImageRecognition(key, 'en')).toBeUndefined();

        // 空文本与仅 guardOnly 项不进入完成缓存
        storeCachedImageRecognition(key, 'en', [{text: '   ', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}]);
        storeCachedImageRecognition(key, 'en', [{text: '42', guardOnly: true, bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}]);
        expect(lookupCachedImageRecognition(key, 'en')).toBeUndefined();

        // 写入含 guardOnly 与正文的结果后，ordinary 视图过滤 guardOnly，manga 视图保留全部且隔离拷贝
        const regions = [
            sampleLine('Shared'),
            sampleLine('99', {guardOnly: true}),
        ];
        storeCachedImageRecognition(key, 'en', regions);
        const ordinary = lookupCachedImageRecognition(key, 'en')!;
        expect(ordinary).toHaveLength(1);
        expect(ordinary[0].text).toBe('Shared');
        ordinary[0].text = 'mutated';
        expect(lookupCachedImageRecognition(key, 'en')![0].text).toBe('Shared');
        expect(lookupCachedImageRecognition(key, 'en', {includeMangaNumericConfidence: true})).toHaveLength(2);

        clearImageRecognitionCache();
        expect(lookupCachedImageRecognition(key, 'en')).toBeUndefined();

        // 默认管线串联 createPaddleOcrProvider 与 createRegionGroupingRegistry
        const defaultPipeline = createDefaultOcrPipeline();
        expect(defaultPipeline.recognition.list().map(provider => provider.id)).toEqual(['paddle-local']);
        expect(defaultPipeline.grouping.group('document', [
            {text: 'B', bbox: {x0: 0, y0: 20, x1: 10, y1: 30}},
            {text: 'A', bbox: {x0: 0, y0: 5, x1: 10, y1: 15}},
        ]).map(line => line.text)).toEqual(['A', 'B']);

        const visionProvider = {
            id: 'custom-vision',
            kind: 'vision-llm' as const,
            supports: () => true,
            recognize: vi.fn(async () => [sampleLine('한국어')]),
        };
        const hybridPipeline = createDefaultOcrPipeline({
            recognizeLocal: vi.fn(async () => [sampleLine('Local')]),
            visionProvider,
        });
        expect(hybridPipeline.recognition.list().map(provider => provider.id)).toEqual(['paddle-local', 'custom-vision']);
        const localRes = await hybridPipeline.recognition.recognize(key, {sourceLanguage: 'en', profile: 'image', width: 100, height: 50});
        expect(localRes.providerId).toBe('paddle-local');
        const visionRes = await hybridPipeline.recognition.recognize(key, {sourceLanguage: 'ko', profile: 'image', width: 100, height: 50});
        expect(visionRes.providerId).toBe('custom-vision');
    });
});
