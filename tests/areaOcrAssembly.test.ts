import {describe, expect, it, vi} from 'vitest';
import {normalizeConfig} from '@/src/core/config/model';
import {prepareAreaVisionRecognition, prepareAreaVisionRecognitionWithEngine} from '@/src/features/area-translation/services/textTranslation';
import {areaRectToImageCrop, assembleAreaOcrLines, type AreaOcrLine} from '@/src/features/image-translation/core/areaContract';
import {groupImageParagraphs} from '@/src/features/image-translation/paragraphs';

const line = (
    text: string,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    extra: Partial<AreaOcrLine> = {},
): AreaOcrLine => ({text, bbox: {x0, y0, x1, y1}, ...extra});

describe('圈选本地 OCR 文本组装（去重、同行拼接与段落重组）', () => {
    it('过滤空白和非法几何框，单行或空输入直接返回且不修改原数组', () => {
        expect(assembleAreaOcrLines([])).toEqual([]);
        const input: AreaOcrLine[] = [
            line('   ', 0, 0, 100, 20),
            line('bad-nan', NaN, 0, 100, 20),
            line('bad-width', 50, 0, 50, 20),
            line('bad-height', 0, 20, 50, 10),
            line('  Valid line  ', 10, 20, 110, 40, {confidence: 0.92}),
        ];
        const snapshot = JSON.stringify(input);
        const result = assembleAreaOcrLines(input, 'en');
        expect(result).toEqual([line('Valid line', 10, 20, 110, 40, {confidence: 0.92})]);
        expect(JSON.stringify(input)).toBe(snapshot);

        // 非有限置信度会被剥离，不污染输出契约
        expect(assembleAreaOcrLines([line('NoConf', 0, 0, 40, 20, {confidence: Number.NaN})])).toEqual([
            line('NoConf', 0, 0, 40, 20),
        ]);
    });

    it('Stage 1a：清除高重叠包含碎片并按文本完整性、面积与置信度保留最佳框', () => {
        const result = assembleAreaOcrLines([
            line('world', 80, 10, 140, 30, {confidence: 0.99}),
            line('Hello world today', 10, 10, 220, 30, {confidence: 0.85}),
            line('Hello world today', 12, 10, 218, 30, {confidence: 0.96}),
        ], 'en');
        expect(result).toEqual([line('Hello world today', 10, 10, 220, 30, {confidence: 0.85})]);

        // 同长度同面积时保留更高置信度
        const sameBox = assembleAreaOcrLines([
            line('Hel1o', 10, 10, 90, 30, {confidence: 0.72}),
            line('Hello', 10, 10, 90, 30, {confidence: 0.98}),
        ], 'en');
        expect(sameBox).toEqual([line('Hello', 10, 10, 90, 30, {confidence: 0.98})]);

        // 高重叠且右侧略微突出但无重合接缝文本时直接丢弃碎片，不误拼接
        const highOverlapNoSeam = assembleAreaOcrLines([
            line('Complete title line', 10, 10, 210, 30),
            line('xyz', 140, 10, 215, 30),
        ], 'en');
        expect(highOverlapNoSeam).toEqual([line('Complete title line', 10, 10, 210, 30)]);

        // Stage 1a 厚度/高度不兼容（heightRatio > 1.8）时不误删独立小字或角标
        const heightMismatch = assembleAreaOcrLines([
            line('Large Banner Heading', 10, 10, 260, 60),
            line('PRO', 20, 22, 60, 40),
        ], 'en');
        expect(heightMismatch).toHaveLength(1);
        expect(heightMismatch[0].text).toBe('Large Banner Heading PRO');

        // Stage 1a 65%~84% 重叠但文本无关的短前缀/序号不被误吞，保留给 Stage 2 拼接
        const shortBulletPrefix = assembleAreaOcrLines([
            line('1.', 10, 10, 30, 30),
            line('First setting item', 16, 10, 220, 30),
        ], 'en');
        expect(shortBulletPrefix).toEqual([line('1. First setting item', 10, 10, 220, 30)]);

        const shortWordPrefix = assembleAreaOcrLines([
            line('New', 10, 10, 40, 30),
            line('Feature list', 19, 10, 180, 30),
        ], 'en');
        expect(shortWordPrefix).toEqual([line('New Feature list', 10, 10, 180, 30)]);

        // Stage 1a 65%~84% 重叠且文本被包含或高度近似（单字 OCR 误差）时按重复碎片清除
        const containedInBand = assembleAreaOcrLines([
            line('Hello world today', 10, 10, 220, 30),
            line('world', 175, 10, 235, 30),
        ], 'en');
        expect(containedInBand).toEqual([line('Hello world today', 10, 10, 220, 30)]);

        const similarTypoInBand = assembleAreaOcrLines([
            line('Hello world today', 10, 10, 220, 30),
            line('wor1d', 175, 10, 235, 30),
        ], 'en');
        expect(similarTypoInBand).toEqual([line('Hello world today', 10, 10, 220, 30)]);
    });

    it('Stage 1a/1b：同行水平重叠且存在首尾重合文本时拼接去重，单拉丁字母巧合与 1px 擦边相邻片段不误吞', () => {
        // 高重叠（>=65% 较小框面积）但右侧延伸出新词，按左右顺序拼接而不丢失后缀
        const highOverlapRightExt = assembleAreaOcrLines([
            line('Hello world', 10, 10, 210, 30, {confidence: 0.9}),
            line('world today', 50, 10, 230, 30, {confidence: 0.8}),
        ], 'en');
        expect(highOverlapRightExt).toEqual([{
            text: 'Hello world today',
            bbox: {x0: 10, y0: 10, x1: 230, y1: 30},
            confidence: expect.closeTo(0.85, 6),
        }]);

        // 反向（右侧更长先入列，左侧延伸且 >=85% 面积包围）命中 Stage 1a 左侧延伸拼接
        const highOverlapLeftExtStage1a = assembleAreaOcrLines([
            line('world today is sunny', 50, 10, 260, 30, {confidence: 0.95}),
            line('Hello world', 40, 10, 200, 30, {confidence: 0.85}),
        ], 'en');
        expect(highOverlapLeftExtStage1a).toEqual([{
            text: 'Hello world today is sunny',
            bbox: {x0: 40, y0: 10, x1: 260, y1: 30},
            confidence: expect.closeTo(0.9, 6),
        }]);

        // 反向（右侧更长先入列，左侧延伸且重叠 65%~84%）进入 Stage 1b 也能正确拼接
        const highOverlapLeftExt = assembleAreaOcrLines([
            line('world today is sunny', 50, 10, 260, 30, {confidence: 0.95}),
            line('Hello world', 10, 10, 200, 30, {confidence: 0.85}),
        ], 'en');
        expect(highOverlapLeftExt).toEqual([{
            text: 'Hello world today is sunny',
            bbox: {x0: 10, y0: 10, x1: 260, y1: 30},
            confidence: expect.closeTo(0.9, 6),
        }]);

        // 部分水平重叠（<65% 面积）在 Stage 1b 去重拼接，支持大小写无关与中文单字接缝
        const partialLatin = assembleAreaOcrLines([
            line('The quick BROWN', 10, 10, 210, 30),
            line('brown fox jumps', 160, 10, 360, 30),
        ], 'en');
        expect(partialLatin).toEqual([line('The quick BROWN fox jumps', 10, 10, 360, 30)]);

        // Stage 1b 中已有框位于右侧（因 y0 略小排在前面）时同样按 x0 排列左右接缝
        const partialReversedOrder = assembleAreaOcrLines([
            line('brown fox jumps', 160, 9, 360, 29),
            line('The quick brown', 10, 11, 210, 31),
        ], 'en');
        expect(partialReversedOrder).toEqual([line('The quick brown fox jumps', 10, 9, 360, 31)]);

        const partialCjk = assembleAreaOcrLines([
            line('今天天气', 10, 10, 110, 30),
            line('气真不错', 90, 10, 190, 30),
        ], 'zh-Hans');
        expect(partialCjk).toEqual([line('今天天气真不错', 10, 10, 190, 30)]);

        // 1px 擦边相邻片段绝不吞字（中文单字与英文双字母巧合均完整保留）
        const touchingCjk = assembleAreaOcrLines([
            line('支持', 10, 10, 50, 30),
            line('持续优化', 49, 10, 129, 30),
        ], 'zh-Hans');
        expect(touchingCjk).toEqual([line('支持持续优化', 10, 10, 129, 30)]);

        const touchingLatin = assembleAreaOcrLines([
            line('button', 10, 10, 70, 30),
            line('on click', 69, 10, 149, 30),
        ], 'en');
        expect(touchingLatin).toEqual([line('button on click', 10, 10, 149, 30)]);

        // 水平重叠达到行高下限（>= 0.35*minHeight）但不足接缝比例宽度时仍不误吞接缝字符
        const insufficientSeamOverlap = assembleAreaOcrLines([
            line('alpha beta', 10, 10, 210, 30),
            line('beta gamma', 200, 10, 400, 30),
        ], 'en');
        expect(insufficientSeamOverlap).toEqual([line('alpha beta beta gamma', 10, 10, 400, 30)]);

        // Stage 1b 拒绝右框未向右延伸或右框完全被接缝消耗的情况
        const fullyConsumedRightSeam = assembleAreaOcrLines([
            line('hello world', 10, 10, 160, 30),
            line('world', 140, 10, 220, 30),
        ], 'en');
        expect(fullyConsumedRightSeam).toEqual([line('hello world world', 10, 10, 220, 30)]);

        // 仅单拉丁字母巧合重叠（'o'，即便水平重叠超过行高下限）仍不拼成 'hellopen'，交由 Stage 2 正常空格合并
        const singleLatinCoincidence = assembleAreaOcrLines([
            line('hello', 10, 10, 90, 30),
            line('open', 78, 10, 150, 30),
        ], 'en');
        expect(singleLatinCoincidence).toEqual([line('hello open', 10, 10, 150, 30)]);

        // 首字符匹配但后续字符不匹配（partial seam mismatch），以及垂直轻微重叠（<50% minHeight）与较小已有框均保留不误并
        const seamMismatchAndVerticalEdge = assembleAreaOcrLines([
            line('abc abx', 10, 10, 110, 30),
            line('abz end', 95, 10, 195, 30),
        ], 'en');
        expect(seamMismatchAndVerticalEdge).toEqual([line('abc abx abz end', 10, 10, 195, 30)]);

        const slightVerticalOverlap = assembleAreaOcrLines([
            line('longer text top', 10, 10, 110, 26),
            line('short bot', 10, 22, 160, 44),
        ], 'en');
        expect(slightVerticalOverlap.map(item => item.text)).toEqual(['longer text top', 'short bot']);

        // 字符更长但包围盒面积更小的已有行覆盖 existing.area < candArea 分支
        const denserSmallerExisting = assembleAreaOcrLines([
            line('dense longer text', 10, 10, 80, 28),
            line('dense', 10, 10, 160, 30),
        ], 'en');
        expect(denserSmallerExisting.map(item => item.text)).toEqual(['dense longer text']);
    });

    it('Stage 2：按视觉行带聚类并合并同行邻近片段，遵守中英文与标点间距且保留多栏分隔', () => {
        // 同行中文片段无多余空格，标点紧贴，英文单词间保留单空格
        const inline = assembleAreaOcrLines([
            line('翻译质量', 90, 10, 170, 30, {confidence: 0.9}),
            line('提升', 10, 11, 80, 31),
            line('。', 175, 10, 190, 30, {confidence: 0.8}),
        ], 'zh-Hans');
        expect(inline).toEqual([{
            text: '提升翻译质量。',
            bbox: {x0: 10, y0: 10, x1: 190, y1: 31},
            confidence: expect.closeTo(0.85, 6),
        }]);

        // 全角中英文混合括号与中文标点前后不插入多余空格
        const mixedCjkEnglishPunct = assembleAreaOcrLines([
            line('本地 OCR（', 10, 10, 110, 30),
            line('PaddleOCR ONNX', 114, 10, 260, 30),
            line('）', 262, 10, 280, 30),
        ], 'zh-Hans');
        expect(mixedCjkEnglishPunct).toEqual([line('本地 OCR（PaddleOCR ONNX）', 10, 10, 280, 30)]);

        const splitBeforeFullwidthParen = assembleAreaOcrLines([
            line('本地 OCR', 10, 10, 95, 30),
            line('（PaddleOCR ONNX）', 98, 10, 280, 30),
        ], 'zh-Hans');
        expect(splitBeforeFullwidthParen).toEqual([line('本地 OCR（PaddleOCR ONNX）', 10, 10, 280, 30)]);

        const colonAndFullwidth = assembleAreaOcrLines([
            line('新增：', 10, 10, 60, 30),
            line('支持', 64, 10, 104, 30),
            line('［ONNX］', 108, 10, 180, 30),
        ], 'zh-Hans');
        expect(colonAndFullwidth).toEqual([line('新增：支持［ONNX］', 10, 10, 180, 30)]);

        // 左括号后不加额外空格，普通拉丁词之间加单空格；仅单侧有置信度时保留该置信度
        const punctAndLatin = assembleAreaOcrLines([
            line('See (', 10, 10, 60, 30, {confidence: 0.94}),
            line('Section', 64, 12, 130, 32),
            line('2)', 136, 10, 160, 30),
        ], 'en');
        expect(punctAndLatin).toEqual([line('See (Section 2)', 10, 10, 160, 32, {confidence: 0.94})]);

        // 通过中心 Y 偏差（< 0.45 * minH）聚类同一行中的小字号下标/标签，同时保留宽多栏与双栏设置行间距（> 1.5 * avgHeight）
        const multiCol = assembleAreaOcrLines([
            line('Left', 10, 10, 60, 30),
            line('item', 70, 14, 110, 26),
            line('Right column', 300, 10, 440, 30),
        ], 'en');
        expect(multiCol.map(item => item.text)).toEqual(['Left item', 'Right column']);

        const twoColumnSettingsRow = assembleAreaOcrLines([
            line('Translation Service', 10, 10, 160, 30),
            line('OpenAI', 196, 10, 260, 30),
        ], 'en');
        expect(twoColumnSettingsRow.map(item => item.text)).toEqual(['Translation Service', 'OpenAI']);

        // 同一行带内起点 x0 相同且未达高重叠阈值时按 y0 稳定排序后再合并
        const sameX0Band = assembleAreaOcrLines([
            line('sub', 10, 14, 20, 24),
            line('Main', 10, 10, 110, 20),
        ], 'en');
        expect(sameX0Band).toEqual([line('Main sub', 10, 10, 110, 24)]);
    });

    it('Stage 3：注入 groupImageParagraphs 时重组连续段落并保留标题、列表、多栏与竖排，不注入时仅输出行级结果', () => {
        const wrappedInput: AreaOcrLine[] = [
            line('Article Heading', 20, 10, 260, 46, {confidence: 0.98}),
            line('First line of the body paragraph', 20, 66, 320, 86, {confidence: 0.9}),
            line('continues smoothly on the second line.', 20, 92, 310, 112, {confidence: 0.8}),
            line('- First bullet item', 20, 120, 220, 140, {confidence: 0.95}),
            line('- Second bullet item', 20, 146, 230, 166, {confidence: 0.93}),
            line('Sidebar note', 460, 66, 600, 86, {confidence: 0.91}),
        ];

        // 省略 groupParagraphs 时停在 Stage 2
        const withoutGrouping = assembleAreaOcrLines(wrappedInput, 'en');
        expect(withoutGrouping.map(item => item.text)).toEqual([
            'Article Heading',
            'First line of the body paragraph',
            'Sidebar note',
            'continues smoothly on the second line.',
            '- First bullet item',
            '- Second bullet item',
        ]);

        // 注入 groupImageParagraphs 后连续正文合段并平均置信度，标题、列表与右侧栏各自独立
        const withGrouping = assembleAreaOcrLines(wrappedInput, 'en', {groupParagraphs: groupImageParagraphs});
        expect(withGrouping.map(item => item.text)).toEqual([
            'Article Heading',
            'First line of the body paragraph continues smoothly on the second line.',
            'Sidebar note',
            '- First bullet item',
            '- Second bullet item',
        ]);
        expect(withGrouping[1].confidence).toBeCloseTo(0.85, 5);
        expect(withGrouping[1].bbox).toEqual({x0: 20, y0: 66, x1: 320, y1: 112});

        // 无置信度输入合段后仍不附带 confidence 字段；竖排连续列在回调中保留 vertical 标记
        const verticalAndNoConf = assembleAreaOcrLines([
            line('縦書きの一列目', 120, 20, 144, 220, {vertical: true}),
            line('縦書きの二列目', 90, 20, 114, 220, {vertical: true}),
        ], 'ja', {groupParagraphs: groupImageParagraphs});
        expect(verticalAndNoConf).toEqual([
            {
                text: '縦書きの一列目縦書きの二列目',
                bbox: {x0: 90, y0: 20, x1: 144, y1: 220},
                vertical: true,
            },
        ]);
        expect('confidence' in verticalAndNoConf[0]).toBe(false);
    });

    it('areaRectToImageCrop 正确映射有限视口并将非有限视口尺寸回退为最小合法裁剪区间', () => {
        expect(areaRectToImageCrop({
            left: 10,
            top: 20,
            width: 30,
            height: 20,
            viewportWidth: 100,
            viewportHeight: 50,
        }, 200, 100)).toEqual({
            left: 20,
            top: 40,
            width: 60,
            height: 40,
        });
        expect(areaRectToImageCrop({
            left: 10,
            top: 20,
            width: 30,
            height: 40,
            viewportWidth: Number.NaN,
            viewportHeight: Number.POSITIVE_INFINITY,
        }, 200, 100)).toEqual({
            left: 199,
            top: 99,
            width: 1,
            height: 1,
        });
    });
});

describe('圈选视觉识别统一 visionEngine 端口', () => {
    const selection = {left: 0, top: 0, width: 20, height: 10, viewportWidth: 40, viewportHeight: 20};
    const makeConfig = () => normalizeConfig({
        service: 'openai',
        areaTranslationService: 'openai',
        areaTranslationMode: 'standard',
        areaRecognitionMode: 'prefer-vision',
        model: {openai: 'gpt-4o'},
        to: 'zh-Hans',
    });

    it('delegates to injected visionEngine with profile=area, transcribe mode, privacy opt-in, and remaining budget', async () => {
        let now = 0;
        const crop = vi.fn(async () => {
            now = 300;
            return {image: 'data:image/png;base64,CROP', lines: []};
        });
        const visionEngine = {
            translate: vi.fn(async () => ({
                regions: [
                    {source: '  Line 1 \r\n Line 2 ', translation: ''},
                    {source: '   ', translation: ''},
                    {source: 'Line 3', translation: ''},
                ],
            })),
        };
        const run = prepareAreaVisionRecognition(
            makeConfig(),
            'en',
            'Title',
            crop,
            vi.fn(),
            () => now,
            {},
            visionEngine,
        );
        const signal = new AbortController().signal;
        const result = await run('data:image/png;base64,FULL', selection, {requestId: 'req-1', signal, timeoutMs: 5_000});
        expect(visionEngine.translate).toHaveBeenCalledWith('data:image/png;base64,CROP', {
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            profile: 'area',
            mode: 'transcribe',
            allowPrivacyImageInput: true,
            signal,
            timeoutMs: 4_700,
            requestId: 'area:req-1:vision',
        });
        expect(result).toEqual({
            image: 'data:image/png;base64,CROP',
            lines: [],
            sourceText: 'Line 1 \n Line 2\nLine 3',
            recognitionMethod: 'vision',
        });
    });

    it('validates budget exhaustion, empty/placeholder/oversized text, and default clock', async () => {
        let now = 0;
        const crop = vi.fn(async () => ({image: 'data:image/png;base64,CROP', lines: []}));
        const visionEngine = {translate: vi.fn(async () => ({regions: [{source: '[无可识别文字]', translation: ''}]}))};
        const run = prepareAreaVisionRecognitionWithEngine(makeConfig(), 'en', crop, visionEngine, () => now);

        await expect(run('img', selection, {requestId: 'r1', signal: new AbortController().signal, timeoutMs: 5_000}))
            .rejects.toThrow('未返回有效文字');
        visionEngine.translate.mockResolvedValueOnce({regions: [{source: 'x'.repeat(12_001), translation: ''}]});
        await expect(run('img', selection, {requestId: 'r2', signal: new AbortController().signal, timeoutMs: 5_000}))
            .rejects.toThrow('文字过多');

        // Timeout after crop
        const slowCrop = vi.fn(async () => {
            now = 2_000;
            return {image: 'data:image/png;base64,CROP', lines: []};
        });
        const slowRun = prepareAreaVisionRecognitionWithEngine(makeConfig(), 'en', slowCrop, visionEngine, () => now);
        await expect(slowRun('img', selection, {requestId: 'r3', signal: new AbortController().signal, timeoutMs: 1_000}))
            .rejects.toThrow('总时间已耗尽');

        // Timeout before crop
        now = 5_000;
        await expect(slowRun('img', selection, {requestId: 'r4', signal: new AbortController().signal, timeoutMs: 1_000}))
            .rejects.toThrow('总时间已耗尽');

        // Default clock path
        const defaultClockRun = prepareAreaVisionRecognitionWithEngine(makeConfig(), 'en', crop, {
            translate: async () => ({regions: [{source: 'OK', translation: ''}]}),
        });
        await expect(defaultClockRun('img', selection, {requestId: 'r5', signal: new AbortController().signal, timeoutMs: 5_000}))
            .resolves.toMatchObject({sourceText: 'OK', recognitionMethod: 'vision'});
    });
});
