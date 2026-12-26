import {describe, expect, it, vi} from 'vitest';
import {
    clampLegibleFontSize,
    computeHorizontalLineBalanceStats,
    drawVerticalCjkText,
    isPredominantlyEastAsian,
    layoutVerticalCjkText,
    mapVerticalGlyph,
    MIN_LEGIBLE_FONT_SIZE,
    positionVerticalCjkGlyphs,
    shouldRenderVerticalCjk,
} from '@/src/features/image-translation/rendering/typographyCore';
import {drawTranslatedImageText} from '@/src/features/image-translation/rendering/rendering';
import {drawMangaTranslations} from '@/src/features/image-translation/rendering/mangaRendering';

function createRecordingContext() {
    const ops: Array<{type: string; text?: string; x?: number; y?: number; angle?: number}> = [];
    const context = {
        canvas: {lang: 'zh-CN'},
        font: '',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 0,
        lineJoin: '',
        miterLimit: 0,
        textAlign: 'left',
        textBaseline: 'alphabetic',
        direction: 'ltr',
        save: vi.fn(() => { ops.push({type: 'save'}); }),
        restore: vi.fn(() => { ops.push({type: 'restore'}); }),
        beginPath: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        fillRect: vi.fn(),
        translate: vi.fn(),
        rotate: vi.fn((angle: number) => { ops.push({type: 'rotate', angle}); }),
        transform: vi.fn(),
        measureText: vi.fn((text: string) => {
            const match = /(\d+(?:\.\d+)?)px/.exec(context.font);
            const size = match ? Number(match[1]) : 16;
            const width = Array.from(text).reduce((sum, ch) => sum + (/[\x20-\x7e]/u.test(ch) ? size * 0.6 : size), 0);
            return {
                width,
                actualBoundingBoxAscent: size * 0.8,
                actualBoundingBoxDescent: size * 0.2,
                actualBoundingBoxLeft: 0,
                actualBoundingBoxRight: width,
            };
        }),
        strokeText: vi.fn((text: string, x: number, y: number) => { ops.push({type: 'stroke', text, x, y}); }),
        fillText: vi.fn((text: string, x: number, y: number) => { ops.push({type: 'fill', text, x, y}); }),
    };
    return {context: context as unknown as CanvasRenderingContext2D, ops};
}

describe('typographyCore 共享排版与东亚竖排（vertical-rl）', () => {
    it('计算水平行宽离散度、孤字惩罚与最小可读字号夹紧', () => {
        expect(computeHorizontalLineBalanceStats([])).toEqual({max: 0, spread: 0, score: 0});
        expect(computeHorizontalLineBalanceStats([50, 100, 80])).toEqual({max: 100, spread: 50, score: 50});
        expect(computeHorizontalLineBalanceStats([100, 95])).toEqual({max: 100, spread: 5, score: 5});
        const widow = computeHorizontalLineBalanceStats([100, 20]);
        expect(widow.spread).toBe(80);
        expect(widow.score).toBeGreaterThan(80);

        expect(clampLegibleFontSize(0, 20)).toBe(0);
        expect(clampLegibleFontSize(12, 0)).toBe(12);
        expect(clampLegibleFontSize(5, 24)).toBe(MIN_LEGIBLE_FONT_SIZE);
        expect(clampLegibleFontSize(30, 18)).toBe(18);
        expect(clampLegibleFontSize(4, 7)).toBe(7);
    });

    it('判定东亚文字占比、竖排准入条件与标点旋转映射', () => {
        expect(isPredominantlyEastAsian('   ')).toBe(false);
        expect(isPredominantlyEastAsian('今天天气真好！')).toBe(true);
        expect(isPredominantlyEastAsian('Hello world 2026')).toBe(false);

        expect(shouldRenderVerticalCjk('今天天气真好', 40, 160, false)).toBe(false);
        expect(shouldRenderVerticalCjk('今天天气真好', 0, 160, true)).toBe(false);
        expect(shouldRenderVerticalCjk('今天天气真好', 160, 40, true)).toBe(false);
        expect(shouldRenderVerticalCjk('Hello world', 40, 160, true)).toBe(false);
        expect(shouldRenderVerticalCjk('今天天气真好', 40, 160, true)).toBe(true);

        expect(mapVerticalGlyph('「')).toEqual({glyph: '﹁', rotated: false});
        expect(mapVerticalGlyph('ー')).toEqual({glyph: 'ー', rotated: true});
        expect(mapVerticalGlyph('中')).toEqual({glyph: '中', rotated: false});
    });

    it('按从右到左分列布局竖排文本、遵守列首禁则并两遍先描边再填充绘制', () => {
        expect(layoutVerticalCjkText('', 40, 160)).toMatchObject({columns: [], fontSize: 0, fits: false});
        expect(layoutVerticalCjkText('中文', 40, 160, 0)).toMatchObject({columns: [], fontSize: 0, fits: false});
        expect(positionVerticalCjkGlyphs({columns: [], fontSize: 0, columnPitch: 0, charPitch: 0, fits: false}, {left: 0, top: 0, width: 40, height: 160})).toEqual([]);

        // 短文本直接命中最大字号快路径，连续标点触发列首禁则溢出分列
        const shortLayout = layoutVerticalCjkText('你好', 60, 120, 20);
        expect(shortLayout.fits).toBe(true);
        expect(shortLayout.fontSize).toBe(20);
        const punctOverflow = layoutVerticalCjkText('测。。！试', 60, 44, 16);
        expect(punctOverflow.columns.length).toBeGreaterThanOrEqual(2);

        // 长文本触发二分搜索和多列右向左排布，且避开行首标点
        const layout = layoutVerticalCjkText('「今天天气真好。」\n\n我们ー起去公园吧！', 60, 110, 24);
        expect(layout.fits).toBe(true);
        expect(layout.columns.length).toBeGreaterThanOrEqual(2);
        expect(layout.fontSize).toBeGreaterThan(8);

        const placements = positionVerticalCjkGlyphs(layout, {left: 10, top: 20, width: 60, height: 110});
        // 第一列 X 坐标大于第二列 X 坐标（vertical-rl）
        const firstColX = placements[0].x;
        const lastColX = placements[placements.length - 1].x;
        expect(firstColX).toBeGreaterThan(lastColX);

        const {context, ops} = createRecordingContext();
        drawVerticalCjkText(context, {columns: [], fontSize: 0, columnPitch: 0, charPitch: 0, fits: false}, {left: 10, top: 20, width: 60, height: 110}, {
            fontFamily: 'sans-serif', fontWeight: 600, fill: '#111', stroke: '#fff', lineWidth: 2,
        });
        expect(ops).toHaveLength(0);

        drawVerticalCjkText(context, layout, {left: 10, top: 20, width: 60, height: 110}, {
            fontFamily: 'sans-serif', fontWeight: 600, fill: '#111', stroke: '#fff', lineWidth: 2,
        });
        const strokeIndices = ops.map((op, i) => op.type === 'stroke' ? i : -1).filter(i => i >= 0);
        const fillIndices = ops.map((op, i) => op.type === 'fill' ? i : -1).filter(i => i >= 0);
        expect(strokeIndices.length).toBe(placements.length);
        expect(fillIndices.length).toBe(placements.length);
        // 所有 strokeText 必须严格先于所有 fillText
        expect(Math.max(...strokeIndices)).toBeLessThan(Math.min(...fillIndices));
        expect(ops.some(op => op.type === 'rotate' && op.angle === Math.PI / 2)).toBe(true);

        // 无描边模式仅绘制 fillText
        const noStrokeRec = createRecordingContext();
        drawVerticalCjkText(noStrokeRec.context, shortLayout, {left: 0, top: 0, width: 60, height: 120}, {
            fontFamily: 'sans-serif', fontWeight: 400, fill: '#000',
        });
        expect(noStrokeRec.ops.filter(op => op.type === 'stroke')).toHaveLength(0);
        expect(noStrokeRec.ops.filter(op => op.type === 'fill')).toHaveLength(2);
    });
});

describe('rendering 与 mangaRendering 的两遍绘制及竖排集成', () => {
    it('普通图多行横排采用先全描边、再全填充两遍绘制，竖排 CJK 委托 vertical-rl', () => {
        const {context, ops} = createRecordingContext();
        drawTranslatedImageText(context, '第一行内容很长需要折行到第二行显示', 10, 10, 90, 80, 'rgb(255,255,255)', 18, 'left');
        const strokes = ops.map((op, i) => op.type === 'stroke' ? i : -1).filter(i => i >= 0);
        const fills = ops.map((op, i) => op.type === 'fill' ? i : -1).filter(i => i >= 0);
        expect(strokes.length).toBeGreaterThanOrEqual(2);
        expect(fills.length).toBe(strokes.length);
        expect(Math.max(...strokes)).toBeLessThan(Math.min(...fills));

        // 竖排东亚文本（显式前景/描边 + 缺省前景/描边）
        const verticalRec = createRecordingContext();
        drawTranslatedImageText(verticalRec.context, '欢迎来到东京站', 20, 10, 42, 160, 'rgb(255,255,255)', 22, 'center', undefined, '#111111', '#ffffff', undefined, undefined, undefined, undefined, true);
        const vFills = verticalRec.ops.filter(op => op.type === 'fill');
        expect(vFills.map(op => op.text).join('')).toBe('欢迎来到东京站');
        // 单字逐字排布，Y 坐标自上而下递增
        expect(vFills[1].y!).toBeGreaterThan(vFills[0].y!);

        const defaultVertRec = createRecordingContext();
        drawTranslatedImageText(defaultVertRec.context, '默认配色竖排', 20, 10, 42, 160, 'rgb(20,20,20)', 20, 'center', undefined, undefined, undefined, undefined, undefined, undefined, undefined, true);
        expect(defaultVertRec.ops.filter(op => op.type === 'fill').map(op => op.text).join('')).toBe('默认配色竖排');
    });

    it('漫画竖排东亚对白框直接以 vertical-rl 从右到左绘制而非强行横排碎字', () => {
        const width = 120;
        const height = 220;
        const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
        const {context, ops} = createRecordingContext();
        drawMangaTranslations(context, pixels, width, height, [{
            text: '快逃吧，雨要来了！',
            bbox: {x0: 20, y0: 20, x1: 80, y1: 190},
            fontSize: 20,
            vertical: true,
        }], true, [{color: 'rgb(255,255,255)', uniform: true}]);

        const fills = ops.filter(op => op.type === 'fill');
        expect(fills.length).toBe(Array.from('快逃吧，雨要来了！').length);
        expect(fills[0].x!).toBeGreaterThanOrEqual(fills[fills.length - 1].x!);
        expect(fills[1].y!).toBeGreaterThan(fills[0].y!);

        // 竖排框内译文为英文时回退横排绘制（不强行拆分拉丁字母）
        const latinRec = createRecordingContext();
        drawMangaTranslations(latinRec.context, pixels, width, height, [{
            text: 'Run away now!',
            bbox: {x0: 20, y0: 20, x1: 80, y1: 190},
            fontSize: 16,
            vertical: true,
        }], true, [{color: 'rgb(255,255,255)', uniform: true}]);
        expect(latinRec.ops.filter(op => op.type === 'fill').length).toBeGreaterThanOrEqual(1);
    });
});
