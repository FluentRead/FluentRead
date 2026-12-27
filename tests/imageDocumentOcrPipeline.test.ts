import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    collectDocumentOcrLines,
    estimateDocumentLineMetrics,
    normalizeDocumentOcrText,
} from '@/src/features/image-translation/ocr/documentOcrPostProcess';
import {collectMangaRegions} from '@/src/features/image-translation/ocr/mangaBubbles';
import {
    hashOcrImageKey,
    planOcrPreprocess,
    preparePreprocessedOcrInput,
    restorePreprocessedOcrLines,
} from '@/src/features/image-translation/ocr/ocrPreprocess';
import {
    buildVisionOcrPrompt,
    createPaddleOcrProvider,
    createRegionGroupingRegistry,
    createTextRecognitionRegistry,
    createVisionLlmOcrProvider,
    parseVisionOcrResponse,
} from '@/src/features/image-translation/ocr/recognitionPipeline';

afterEach(() => {
    vi.restoreAllMocks();
});

describe('documentOcrPostProcess 高保真文档后处理', () => {
    it('按脚本与下伸笔画特征估计基线和字号', () => {
        const vertical = estimateDocumentLineMetrics('縦書', {x0: 10, y0: 20, x1: 30, y1: 120}, true);
        expect(vertical).toEqual({baseline: 20, fontSize: 17.6});

        const cjk = estimateDocumentLineMetrics('中文标题', {x0: 0, y0: 10, x1: 100, y1: 30}, false);
        expect(cjk.baseline).toBeCloseTo(27.2, 5);
        expect(cjk.fontSize).toBeCloseTo(17.6, 5);

        const descender = estimateDocumentLineMetrics('page qty', {x0: 0, y0: 10, x1: 100, y1: 30}, false);
        expect(descender.baseline).toBeCloseTo(25.2, 5);
        expect(descender.fontSize).toBeCloseTo(16.4, 5);

        const plain = estimateDocumentLineMetrics('HELLO 2026', {x0: 0, y0: 10, x1: 100, y1: 30}, false);
        expect(plain.baseline).toBeCloseTo(26.4, 5);
        expect(plain.fontSize).toBeCloseTo(17.2, 5);
    });

    it('保留数字和空白清理，仅对非纯数值正文应用脚本规范化', () => {
        expect(normalizeDocumentOcrText('   \t\r\n  ', 'en')).toBe('');
        expect(normalizeDocumentOcrText(' 12.4%  ', 'en')).toBe('12.4%');
        expect(normalizeDocumentOcrText('●   First item', 'en')).toBe('• First item');
        expect(normalizeDocumentOcrText('人 工 智 能', 'zh-CN')).toBe('人工智能');
    });

    it('保留低置信数字、单字符标识符、英文中的中文及短拉丁缩写，并对低置信与重叠冲突标记 documentReview', () => {
        expect(collectDocumentOcrLines([], {language: 'en', width: 400, height: 600})).toEqual([]);
        expect(collectDocumentOcrLines([{text: 'hi', confidence: 0.9, box: {x: 0, y: 0, width: 10, height: 10}}], {language: 'en', width: 0, height: 600})).toEqual([]);

        const items = [
            // 无效几何/置信度与空白
            {text: 'bad', confidence: 1.5, box: {x: 0, y: 0, width: 20, height: 10}},
            {text: '   ', confidence: 0.9, box: {x: 0, y: 0, width: 20, height: 10}},
            {text: 'out', confidence: 0.9, box: {x: 500, y: 0, width: 20, height: 10}},
            // 纯标点在 auto 中被过滤
            {text: '---', confidence: 0.9, box: {x: 10, y: 10, width: 20, height: 10}},
            // 低置信非数字在 auto 中被过滤
            {text: 'noise', confidence: 0.2, box: {x: 10, y: 20, width: 40, height: 12}},
            // <0.90 的数字必须保留并标记 documentReview
            {text: '12.4%', confidence: 0.72, box: {x: 10, y: 30, width: 50, height: 14}},
            // 极低置信度数字仍保留
            {text: '2026', confidence: 0.2, box: {x: 80, y: 30, width: 40, height: 14}},
            // 单字符与 <4 字母缩写保留
            {text: 'A', confidence: 0.5, box: {x: 10, y: 60, width: 12, height: 14}},
            {text: 'CPU', confidence: 0.92, box: {x: 40, y: 60, width: 32, height: 14}},
            // 英文文档中嵌入中文保留
            {text: '模型参数', confidence: 0.91, box: {x: 100, y: 60, width: 80, height: 16}},
            // 同位置高/低置信重叠冲突读数 -> 去重并标 documentReview
            {text: 'Total 100', confidence: 0.95, box: {x: 10, y: 100, width: 100, height: 18}},
            {text: 'Total 108', confidence: 0.88, box: {x: 12, y: 101, width: 96, height: 16}},
            // 同位置相同读数不标冲突，相同置信度按面积排序
            {text: 'Exact', confidence: 0.96, box: {x: 10, y: 140, width: 60, height: 18}},
            {text: 'Exact', confidence: 0.96, box: {x: 10, y: 140, width: 58, height: 18}},
            {text: 'SameYRight', confidence: 0.96, box: {x: 120, y: 140, width: 40, height: 18}},
        ];

        const lines = collectDocumentOcrLines(items, {language: 'en', width: 400, height: 600});
        const byText = new Map(lines.map(line => [line.text, line]));

        expect(byText.get('12.4%')).toMatchObject({documentReview: true});
        expect(byText.get('2026')).toMatchObject({documentReview: true});
        expect(byText.get('A')).toMatchObject({documentReview: true});
        expect(byText.get('CPU')?.documentReview).toBeUndefined();
        expect(byText.get('模型参数')?.documentReview).toBeUndefined();
        expect(byText.get('Total 100')).toMatchObject({documentReview: true});
        expect(byText.has('Total 108')).toBe(false);
        expect(byText.get('Exact')?.documentReview).toBeUndefined();
        expect(byText.has('---')).toBe(false);
        expect(byText.has('noise')).toBe(false);

        const rotated = collectDocumentOcrLines([
            {text: 'arXiv:1706.03762', confidence: 0.92, box: {x: 10, y: 200, width: 20, height: 160}, quarterTurn: -1},
            {text: 'SIDEWAYSLABEL', confidence: 0.9, box: {x: 40, y: 200, width: 20, height: 160}},
        ], {language: 'en', width: 400, height: 600});
        expect(rotated).toHaveLength(2);
        expect(rotated[0].fontSize).toBeCloseTo(20 * 0.88, 2);
        expect(rotated[0].vertical).toBeUndefined();
        expect(rotated[1].fontSize).toBeCloseTo(20 * 0.88, 2);
    });

    it('sparse 布局放宽标点与低置信保留，并支持日文竖排及 collectMangaRegions 路由', () => {
        const sparse = collectDocumentOcrLines(
            [
                {text: '—', confidence: 0.3, box: {x: 10, y: 10, width: 15, height: 10}},
                {text: '縦書き', confidence: 0.9, box: {x: 50, y: 10, width: 20, height: 100}},
            ],
            {language: 'ja', width: 200, height: 200, layout: 'sparse'},
        );
        expect(sparse).toHaveLength(2);
        expect(sparse[0]).toMatchObject({text: '—', documentReview: true});
        expect(sparse[1]).toMatchObject({text: '縦書き', vertical: true});

        const routed = collectMangaRegions(
            {
                results: [{text: '99.5%', confidence: 0.7, box: {x: 5, y: 5, width: 40, height: 14}}],
                bubbles: [{bbox: {x0: 0, y0: 25, x1: 120, y1: 60}, results: [{text: 'Cell A', confidence: 0.9, box: {x: 10, y: 30, width: 60, height: 14}}]}],
            },
            'en',
            200,
            100,
            'document',
            undefined,
            'sparse',
        );
        expect(routed).toHaveLength(2);
        expect(routed[0]).toMatchObject({text: '99.5%', documentReview: true});
        expect(routed[1]).toMatchObject({text: 'Cell A'});

        const routedNoBubbles = collectMangaRegions(
            {results: [{text: 'Plain doc', confidence: 0.9, box: {x: 5, y: 5, width: 60, height: 14}}]},
            'en',
            200,
            100,
            'document',
        );
        expect(routedNoBubbles).toHaveLength(1);
    });
});

describe('ocrPreprocess 预处理规划、坐标还原与紧凑哈希', () => {
    it('按场景规划缩放与白边，并对非法尺寸抛错', () => {
        expect(() => planOcrPreprocess(0, 100)).toThrow('图片尺寸无效');
        expect(() => planOcrPreprocess(100, Number.NaN)).toThrow('图片尺寸无效');

        expect(planOcrPreprocess(200, 100, 'area')).toEqual({
            width: 400, height: 200, padding: 10, scale: 2, needsTransform: true,
        });
        expect(planOcrPreprocess(1200, 800, 'area')).toMatchObject({
            width: 1200, height: 800, padding: 10, scale: 1, needsTransform: true,
        });
        expect(planOcrPreprocess(200, 80, 'document', 'sparse')).toEqual({
            width: 400, height: 160, padding: 8, scale: 2, needsTransform: true,
        });
        expect(planOcrPreprocess(1200, 800, 'document', 'sparse')).toMatchObject({
            needsTransform: false, scale: 1, padding: 0,
        });
        expect(planOcrPreprocess(400, 300, 'image')).toEqual({
            width: 400, height: 300, padding: 0, scale: 1, needsTransform: false,
        });
    });

    it('将预处理坐标（含 sourceBoxes/ruby/baseline/fontSize/vertical）准确还原到原图', () => {
        const plan = planOcrPreprocess(100, 50, 'area');
        expect(restorePreprocessedOcrLines([{text: 'raw', bbox: {x0: 1, y0: 2, x1: 10, y1: 12}}], 100, 50, {
            width: 100, height: 50, padding: 0, scale: 1, needsTransform: false,
        })).toEqual([{text: 'raw', bbox: {x0: 1, y0: 2, x1: 10, y1: 12}}]);

        const restored = restorePreprocessedOcrLines([
            {
                text: 'hello',
                bbox: {x0: 30, y0: 20, x1: 110, y1: 50},
                sourceBoxes: [{x0: 30, y0: 20, x1: 110, y1: 50}],
                ruby: [
                    {text: 'r', bbox: {x0: 30, y0: 12, x1: 50, y1: 20}, fontSize: 12},
                    {text: 'oob', bbox: {x0: 0, y0: 0, x1: 4, y1: 4}},
                    {text: 'plain', bbox: {x0: 60, y0: 12, x1: 80, y1: 20}},
                ],
                baseline: 46,
                fontSize: 24,
            },
            {
                text: '縦',
                bbox: {x0: 120, y0: 14, x1: 150, y1: 90},
                vertical: true,
                baseline: 135,
                fontSize: 20,
            },
            {
                text: 'minimal',
                bbox: {x0: 20, y0: 60, x1: 80, y1: 80},
            },
            // 位于白边之外的无效框应过滤
            {text: 'pad-only', bbox: {x0: 0, y0: 0, x1: 8, y1: 8}},
            // sourceBoxes 全部无效也应过滤
            {text: 'bad-sources', bbox: {x0: 30, y0: 20, x1: 50, y1: 40}, sourceBoxes: [{x0: 0, y0: 0, x1: 5, y1: 5}]},
        ], 100, 50, plan);

        expect(restored).toHaveLength(3);
        expect(restored[0]).toMatchObject({
            text: 'hello',
            bbox: {x0: 10, y0: 5, x1: 50, y1: 20},
            sourceBoxes: [{x0: 10, y0: 5, x1: 50, y1: 20}],
            baseline: 18,
            fontSize: 12,
        });
        expect(restored[0].ruby).toEqual([
            {text: 'r', bbox: {x0: 10, y0: 1, x1: 20, y1: 5}, fontSize: 6},
            {text: 'plain', bbox: {x0: 25, y0: 1, x1: 35, y1: 5}},
        ]);
        expect(restored[1]).toMatchObject({
            text: '縦',
            bbox: {x0: 55, y0: 2, x1: 70, y1: 40},
            baseline: 62.5,
            fontSize: 10,
        });
    });

    it('在 Canvas 可用/不可用/编码异常时安全预处理并正确释放画布', () => {
        const fakeSource = {} as HTMLImageElement;
        const passthrough = preparePreprocessedOcrInput('data:image/png;base64,a', fakeSource, 100, 50, 'image');
        expect(passthrough.image).toBe('data:image/png;base64,a');
        expect(passthrough.plan.needsTransform).toBe(false);
        passthrough.dispose();

        const fillRect = vi.fn();
        const drawImage = vi.fn();
        const fakeCanvas = {
            width: 0,
            height: 0,
            getContext: vi.fn(() => ({fillStyle: '', imageSmoothingEnabled: false, imageSmoothingQuality: '', fillRect, drawImage})),
            toDataURL: vi.fn(() => 'data:image/png;base64,upscaled'),
        };
        // Node 环境下无 document 时先验证安全回退
        const noDom = preparePreprocessedOcrInput('no-dom', fakeSource, 100, 50, 'area');
        expect(noDom.image).toBe('no-dom');
        noDom.dispose();
        vi.stubGlobal('document', {createElement: vi.fn(() => fakeCanvas)});

        const ok = preparePreprocessedOcrInput('data:image/png;base64,orig', fakeSource, 100, 50, 'area');
        expect(ok.image).toBe('data:image/png;base64,upscaled');
        expect(ok.width).toBe(220);
        expect(ok.height).toBe(120);
        expect(fillRect).toHaveBeenCalledWith(0, 0, 220, 120);
        expect(drawImage).toHaveBeenCalledWith(fakeSource, 0, 0, 100, 50, 10, 10, 200, 100);
        ok.dispose();
        expect(fakeCanvas.width).toBe(0);
        expect(fakeCanvas.height).toBe(0);

        // getContext 返回 null 或抛错时安全回退
        fakeCanvas.getContext.mockReturnValueOnce(null as never);
        const nullCtx = preparePreprocessedOcrInput('orig', fakeSource, 100, 50, 'area');
        expect(nullCtx.image).toBe('orig');
        nullCtx.dispose();

        fakeCanvas.getContext.mockImplementationOnce(() => { throw new Error('no canvas'); });
        const throwCtx = preparePreprocessedOcrInput('orig', fakeSource, 100, 50, 'area');
        expect(throwCtx.image).toBe('orig');
        throwCtx.dispose();

        // toDataURL 抛错时安全回退并清零尺寸
        fakeCanvas.toDataURL.mockImplementationOnce(() => { throw new Error('tainted'); });
        const throwEncode = preparePreprocessedOcrInput('orig', fakeSource, 100, 50, 'area');
        expect(throwEncode.image).toBe('orig');
        throwEncode.dispose();
        expect(fakeCanvas.width).toBe(0);

        vi.unstubAllGlobals();
    });

    it('生成紧凑稳定的双通道图像哈希（覆盖短串与超长采样串）', () => {
        const shortA = hashOcrImageKey('data:image/png;base64,abc');
        const shortB = hashOcrImageKey('data:image/png;base64,abd');
        expect(shortA).toBe(hashOcrImageKey('data:image/png;base64,abc'));
        expect(shortA).not.toBe(shortB);

        const largeA = 'A'.repeat(20_000) + 'TAIL1';
        const largeB = 'A'.repeat(20_000) + 'TAIL2';
        expect(hashOcrImageKey(largeA)).not.toBe(hashOcrImageKey(largeB));
        expect(hashOcrImageKey(largeA).length).toBeLessThan(40);
    });
});

describe('recognitionPipeline 可插拔识别与分组管线', () => {
    it('按场景构造视觉提示词并解析 JSON 与纯文本回退', () => {
        expect(buildVisionOcrPrompt('document', 'ru')).toContain('Primary source language: ru.');
        expect(buildVisionOcrPrompt('document-sparse', 'auto')).toContain('Detect the source language automatically.');
        expect(buildVisionOcrPrompt('manga', 'ja')).toContain('speech bubbles');
        expect(buildVisionOcrPrompt('image', 'en')).toContain('Transcribe every visible text line');

        expect(parseVisionOcrResponse('hello', 0, 100, 'image')).toEqual([]);
        expect(parseVisionOcrResponse('   ', 200, 100, 'image')).toEqual([]);

        const fencedJson = '```json\n'
            + JSON.stringify([
                null,
                {text: 123},
                {text: '   '},
                {text: 'Привет мир', bbox: [100, 200, 900, 300], vertical: false},
                {text: '縦', bbox: [800, 100, 900, 700], vertical: true},
                {text: 'invalid box', bbox: [500, 500, 100, 100]},
                {text: 'pixel box', bbox: [100, 100, 1400, 1200]},
                {text: 'no box'},
            ])
            + '\n```';
        const parsed = parseVisionOcrResponse(fencedJson, 1600, 1400, 'document');
        expect(parsed).toHaveLength(5);
        expect(parsed[0]).toMatchObject({text: 'Привет мир', bbox: {x0: 160, y0: 280, x1: 1440, y1: 420}});
        expect(parsed[0].baseline).toBeGreaterThan(280);
        expect(parsed[0].fontSize).toBeGreaterThan(0);
        expect(parsed[1]).toMatchObject({text: '縦', vertical: true});
        expect(parsed[2].bbox).toEqual({x0: 0, y0: 0, x1: 1600, y1: 1400});
        expect(parsed[3].bbox).toEqual({x0: 100, y0: 100, x1: 1400, y1: 1200});
        expect(parsed[4].bbox).toEqual({x0: 0, y0: 0, x1: 1600, y1: 1400});

        // 非数组 JSON / 畸形 JSON / 非文档模式纯文本回退
        expect(parseVisionOcrResponse('[invalid json', 200, 100, 'image')).toHaveLength(1);
        expect(parseVisionOcrResponse('{"not":"array"}', 200, 100, 'image')).toHaveLength(1);
        expect(parseVisionOcrResponse('[{"text":"ok","bbox":[0,0,500,500]}]', 200, 100, 'image')[0].baseline).toBeUndefined();
        const plain = parseVisionOcrResponse('Line 1\n\nLine 2', 200, 100, 'document');
        expect(plain).toHaveLength(2);
        expect(plain[0]).toMatchObject({text: 'Line 1', bbox: {x0: 0, y0: 0, x1: 200, y1: 50}});
        expect(plain[1]).toMatchObject({text: 'Line 2', bbox: {x0: 0, y0: 50, x1: 200, y1: 100}});
    });

    it('自动路由 PaddleOCR 与 Vision LLM，并支持韩/俄/阿/希伯来语回落与注册表管理', async () => {
        const paddlePort = vi.fn(async () => [{text: 'local', bbox: {x0: 0, y0: 0, x1: 20, y1: 10}}]);
        const visionPort = vi.fn(async () => JSON.stringify([{text: '한국어', bbox: [10, 10, 500, 200]}]));

        const paddle = createPaddleOcrProvider(paddlePort);
        const vision = createVisionLlmOcrProvider(visionPort, {isConfigured: () => true});
        const registry = createTextRecognitionRegistry([paddle, vision]);

        expect(registry.list().map(p => p.id)).toEqual(['paddle-local', 'vision-llm']);

        // 英文/中文/area/document/document-sparse 走本地 PaddleOCR
        const enRes = await registry.recognize('img', {sourceLanguage: 'en', profile: 'image', width: 200, height: 100});
        expect(enRes.providerId).toBe('paddle-local');
        expect(paddlePort).toHaveBeenLastCalledWith('img', 'en', undefined, {useCache: undefined, profile: 'image', onProgress: undefined});

        await registry.recognize('img', {sourceLanguage: 'en', profile: 'area', width: 200, height: 100});
        expect(paddlePort).toHaveBeenLastCalledWith('img', 'en', undefined, {useCache: undefined, profile: 'area', onProgress: undefined});

        await registry.recognize('img', {sourceLanguage: 'en', profile: 'document', width: 200, height: 100});
        expect(paddlePort).toHaveBeenLastCalledWith('img', 'en', undefined, {useCache: undefined, profile: 'document', documentLayout: 'auto', onProgress: undefined});

        await registry.recognize('img', {sourceLanguage: 'en', profile: 'document-sparse', width: 200, height: 100});
        expect(paddlePort).toHaveBeenLastCalledWith('img', 'en', undefined, {useCache: undefined, profile: 'document', documentLayout: 'sparse', onProgress: undefined});

        // 韩语自动回落到 Vision LLM
        const koRes = await registry.recognize('img', {sourceLanguage: 'ko', profile: 'image', width: 200, height: 100});
        expect(koRes.providerId).toBe('vision-llm');
        expect(koRes.kind).toBe('vision-llm');
        expect(koRes.lines[0].text).toBe('한국어');

        // preferVision 优先选择 Vision LLM
        const prefRes = await registry.recognize('img', {sourceLanguage: 'en', profile: 'image', width: 200, height: 100, preferVision: true});
        expect(prefRes.providerId).toBe('vision-llm');

        // 替换、新增与注销供应商
        const customVision = createVisionLlmOcrProvider(visionPort);
        expect(customVision.supports({sourceLanguage: 'ko', profile: 'image', width: 100, height: 100})).toBe(true);
        registry.register(customVision);
        expect(registry.list()).toHaveLength(2);
        registry.register({id: 'extra-ocr', kind: 'local-ocr', supports: () => false, recognize: async () => []});
        expect(registry.list()).toHaveLength(3);
        expect(registry.unregister('extra-ocr')).toBe(true);
        const disabledVision = createVisionLlmOcrProvider(visionPort, {isConfigured: () => false});
        expect(disabledVision.supports({sourceLanguage: 'ko', profile: 'image', width: 100, height: 100})).toBe(false);
        expect(registry.unregister('missing')).toBe(false);
        expect(registry.unregister('vision-llm')).toBe(true);

        await expect(registry.recognize('img', {sourceLanguage: 'ru', profile: 'image', width: 200, height: 100}))
            .rejects.toThrow('当前本地 PaddleOCR 暂不支持俄语文字识别');

        expect(registry.unregister('paddle-local')).toBe(true);
        await expect(registry.recognize('img', {sourceLanguage: 'en', profile: 'image', width: 200, height: 100}))
            .rejects.toThrow('没有可用的图片文字识别引擎');
    });

    it('支持可插拔区域分组策略注册、覆盖与默认回退', () => {
        const grouping = createRegionGroupingRegistry();
        const docLines = [
            {text: 'B', bbox: {x0: 10, y0: 40, x1: 50, y1: 55}},
            {text: 'A2', bbox: {x0: 80, y0: 10, x1: 120, y1: 25}},
            {text: 'A1', bbox: {x0: 10, y0: 10, x1: 50, y1: 25}},
        ];
        expect(grouping.group('document', docLines).map(l => l.text)).toEqual(['A1', 'A2', 'B']);
        expect(grouping.group('image', docLines)).toHaveLength(3);
        expect(grouping.group('manga', docLines).map(l => l.text)).toEqual(['B', 'A2', 'A1']);

        grouping.register({
            id: 'custom-manga',
            supports: profile => profile === 'manga',
            group: lines => [...lines].reverse(),
        });
        expect(grouping.group('manga', docLines).map(l => l.text)).toEqual(['A1', 'A2', 'B']);

        // 同 id 覆盖
        grouping.register({
            id: 'custom-manga',
            supports: profile => profile === 'manga',
            group: lines => lines.slice(0, 1),
        });
        expect(grouping.group('manga', docLines).map(l => l.text)).toEqual(['B']);
    });
});
