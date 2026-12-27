import {afterEach, describe, expect, it, vi} from 'vitest';
import type {ImageBox, LayoutParagraph, PageLayoutIR} from '../src/features/image-translation/core/sceneIr';
import {
    BODY_COMFORTABLE_LEADING_DEFAULT,
    BODY_COMFORTABLE_LEADING_MAX,
    BODY_COMFORTABLE_LEADING_MIN,
    COMPACT_LEADING_FLOOR,
    formatRgbColor,
    getRgbContrastRatio,
    getRgbRelativeLuminance,
    harmonizeParagraphFontSizes,
    harmonizeParagraphFontWeights,
    normalizeImageFontWeight,
    resolveComfortableLineHeight,
    resolveImageFontFamily,
    selectContrastingTextColor,
    shouldDrawBackgroundStroke,
    type HarmonizationCandidate,
} from '../src/features/image-translation/rendering/harmonization';
import {
    bytesToBase64,
    bytesToDataUrl,
    createBitmapFromSource,
    encodeDirtyRectPatchPng,
    encodeVisionUploadJpeg,
    PATCH_OUTPUT_MIME_TYPE,
    VISION_UPLOAD_JPEG_QUALITY,
    VISION_UPLOAD_MAX_SIDE,
    type ImageCanvasLike,
    type ImageIoPorts,
} from '../src/features/image-translation/rendering/imageIo';
import {
    buildImageRenderPlan,
    synthesizeCompositeCanvas,
} from '../src/features/image-translation/rendering/renderPlan';
import {
    drawRenderTextBlocks,
    drawSingleRenderTextBlock,
} from '../src/features/image-translation/rendering/textBlockDraw';
import {
    computeTextBlockLayout,
    createMeasureTelemetry,
    layoutImageTextSecant,
    MAX_IMAGE_LAYOUT_TEXT_LENGTH,
    normalizeCjkLatinOpticalSpacing,
    tokenizeForImageWrap,
} from '../src/features/image-translation/rendering/typography';
import {
    computeHorizontalLineBalanceStats,
    MIN_LEGIBLE_FONT_SIZE,
} from '../src/features/image-translation/rendering/typographyCore';

function createMockMeasureContext(options?: {
    charWidthFactor?: number;
    spaceWidthFactor?: number;
    inkWidthScale?: number;
    ascentFactor?: number;
    descentFactor?: number;
    omitInkMetrics?: boolean;
}) {
    const charWidthFactor = options?.charWidthFactor ?? 0.56;
    const spaceWidthFactor = options?.spaceWidthFactor ?? 0.28;
    const inkWidthScale = options?.inkWidthScale ?? 1;
    const ascentFactor = options?.ascentFactor ?? 0.78;
    const descentFactor = options?.descentFactor ?? 0.22;
    const omitInkMetrics = options?.omitInkMetrics ?? false;

    let currentFont = '400 16px sans-serif';
    let fontSets = 0;
    let measureCalls = 0;
    const drawOps: Array<{op: string; args: unknown[]}> = [];

    const parseFontSize = (): number => {
        const match = currentFont.match(/(\d+(?:\.\d+)?)px/);
        return match ? Number(match[1]) : 16;
    };

    const measureText = (text: string): TextMetrics => {
        measureCalls += 1;
        const fontSize = parseFontSize();
        let width = 0;
        for (const ch of text) {
            if (ch === ' ') width += fontSize * spaceWidthFactor;
            else if (/[\u2e80-\u9fff\u3000-\u30ff\uff00-\uffef]/u.test(ch)) width += fontSize;
            else width += fontSize * charWidthFactor;
        }
        if (omitInkMetrics) {
            return {
                width,
                actualBoundingBoxLeft: NaN,
                actualBoundingBoxRight: NaN,
                actualBoundingBoxAscent: NaN,
                actualBoundingBoxDescent: NaN,
            } as TextMetrics;
        }
        return {
            width,
            actualBoundingBoxLeft: 0,
            actualBoundingBoxRight: width * inkWidthScale,
            actualBoundingBoxAscent: fontSize * ascentFactor,
            actualBoundingBoxDescent: fontSize * descentFactor,
        } as TextMetrics;
    };

    const ctx = {
        textAlign: 'left',
        textBaseline: 'alphabetic',
        direction: 'ltr',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineJoin: 'miter',
        get font() {
            return currentFont;
        },
        set font(value: string) {
            fontSets += 1;
            currentFont = value;
        },
        measureText,
        save: vi.fn(() => drawOps.push({op: 'save', args: []})),
        restore: vi.fn(() => drawOps.push({op: 'restore', args: []})),
        beginPath: vi.fn(() => drawOps.push({op: 'beginPath', args: []})),
        rect: vi.fn((...args: unknown[]) => drawOps.push({op: 'rect', args})),
        clip: vi.fn(() => drawOps.push({op: 'clip', args: []})),
        fillRect: vi.fn((...args: unknown[]) => drawOps.push({op: 'fillRect', args})),
        drawImage: vi.fn((...args: unknown[]) => drawOps.push({op: 'drawImage', args})),
        strokeText: vi.fn((...args: unknown[]) => drawOps.push({op: 'strokeText', args})),
        fillText: vi.fn((...args: unknown[]) => drawOps.push({op: 'fillText', args})),
    };

    return {
        ctx: ctx as unknown as CanvasRenderingContext2D,
        drawOps,
        getFontSets: () => fontSets,
        getMeasureCalls: () => measureCalls,
        resetCounters: () => {
            fontSets = 0;
            measureCalls = 0;
        },
    };
}

function makeParagraph(overrides: Partial<LayoutParagraph> & {id: number; text: string; bbox: ImageBox}): LayoutParagraph {
    return {
        rawBox: overrides.bbox,
        lineIds: [overrides.id],
        sourceBoxes: [overrides.bbox],
        primaryBg: [255, 255, 255],
        inkColor: [17, 24, 39],
        xHeight: 16,
        capHeight: 22,
        baselinePitch: 38,
        fontWeight: 400,
        fontStyle: 'sans',
        align: 'left',
        columnId: 0,
        ...overrides,
    };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('harmonization', () => {
    it('maps sans, serif, and mono font styles with CJK and rare ideograph fallbacks', () => {
        const sans = resolveImageFontFamily('sans');
        const serif = resolveImageFontFamily('serif');
        const mono = resolveImageFontFamily('mono');

        expect(sans).toContain('sans-serif');
        expect(sans).toContain('Noto Sans CJK SC');
        expect(serif).toContain('Georgia');
        expect(serif).toContain('Noto Serif CJK SC');
        expect(serif).toContain('serif');
        expect(mono).toContain('ui-monospace');
        expect(mono).toContain('monospace');
        expect(serif).toContain('FluentRead Rare Ideographs');

        expect(normalizeImageFontWeight(400)).toBe(400);
        expect(normalizeImageFontWeight(600)).toBe(600);
        expect(normalizeImageFontWeight(700)).toBe(700);
        expect(normalizeImageFontWeight(500)).toBe(400);
        expect(normalizeImageFontWeight(undefined)).toBe(400);
    });

    it('computes sRGB luminance, contrast, and text color selection accurately', () => {
        expect(getRgbRelativeLuminance([0, 0, 0])).toBe(0);
        expect(getRgbRelativeLuminance([255, 255, 255])).toBeCloseTo(1, 5);
        expect(getRgbRelativeLuminance([12.5, 128.4, 250.2])).toBeGreaterThan(0);
        expect(getRgbRelativeLuminance([5.5, 128.4, 250.2])).toBeGreaterThan(0);
        expect(getRgbContrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 1);
        expect(formatRgbColor([12.4, 200.6, 30])).toBe('rgb(12,201,30)');

        expect(selectContrastingTextColor([255, 255, 255], [20, 20, 20])).toBe('rgb(20,20,20)');
        expect(selectContrastingTextColor([255, 255, 255], [240, 240, 240])).toBe('#111827');
        expect(selectContrastingTextColor([15, 23, 42])).toBe('#ffffff');
        // Saturated vivid button keeps light text even when dark contrast is slightly higher.
        expect(selectContrastingTextColor([255, 110, 0])).toBe('#ffffff');
        expect(selectContrastingTextColor([20, 120, 220])).toBe('#ffffff');
        expect(selectContrastingTextColor([240, 190, 140])).toBe('#111827');
    });

    it('suppresses background stroke on high-contrast solid and highlight backgrounds', () => {
        expect(shouldDrawBackgroundStroke({
            backgroundKind: 'solid',
            inkRgb: [17, 24, 39],
            backgroundRgb: [255, 255, 255],
        })).toBe(false);

        // Pair 2 blue highlight & Pair 3 yellow highlight with black ink must NOT draw white halo.
        expect(shouldDrawBackgroundStroke({
            backgroundKind: 'highlight-segments',
            inkRgb: [17, 24, 39],
            backgroundRgb: [255, 255, 255],
            secondaryBackgroundRgb: [198, 216, 243],
        })).toBe(false);
        expect(shouldDrawBackgroundStroke({
            backgroundKind: 'highlight-segments',
            inkRgb: [17, 24, 39],
            backgroundRgb: [255, 255, 255],
            secondaryBackgroundRgb: [255, 245, 48],
        })).toBe(false);

        // Low-contrast text on highlight or solid background enables stroke.
        expect(shouldDrawBackgroundStroke({
            backgroundKind: 'highlight-segments',
            inkRgb: [210, 210, 210],
            backgroundRgb: [255, 255, 255],
            secondaryBackgroundRgb: [220, 220, 220],
        })).toBe(true);
        expect(shouldDrawBackgroundStroke({
            backgroundKind: 'solid',
            inkRgb: [140, 140, 140],
            backgroundRgb: [180, 180, 180],
        })).toBe(true);

        // Textured always strokes; omitted colors default false for solid/highlight and true for gradient.
        expect(shouldDrawBackgroundStroke({backgroundKind: 'textured'})).toBe(true);
        expect(shouldDrawBackgroundStroke({backgroundKind: 'solid'})).toBe(false);
        expect(shouldDrawBackgroundStroke({backgroundKind: 'highlight-segments'})).toBe(false);
        expect(shouldDrawBackgroundStroke({backgroundKind: 'gradient'})).toBe(true);
    });

    it('resolves comfortable body leading within 1.28-1.35x and compacts smoothly under tight budgets', () => {
        expect(resolveComfortableLineHeight({fontSize: 0, lineCount: 2, boxHeight: 100, isBodyText: true})).toBe(0);
        expect(resolveComfortableLineHeight({fontSize: 20, lineCount: 1, boxHeight: 50, isBodyText: true}))
            .toBeCloseTo(20 * BODY_COMFORTABLE_LEADING_MIN, 4);
        expect(resolveComfortableLineHeight({fontSize: 20, lineCount: 1, boxHeight: 50, isBodyText: false}))
            .toBeCloseTo(20 * 1.18, 4);

        const defaultBody = resolveComfortableLineHeight({fontSize: 20, lineCount: 4, boxHeight: 200, isBodyText: true});
        expect(defaultBody).toBeCloseTo(20 * BODY_COMFORTABLE_LEADING_DEFAULT, 4);

        const pitchedBody = resolveComfortableLineHeight({
            fontSize: 20,
            lineCount: 4,
            boxHeight: 200,
            isBodyText: true,
            sourceLinePitch: 27,
        });
        expect(pitchedBody / 20).toBeCloseTo(BODY_COMFORTABLE_LEADING_MAX, 4);

        const nonBodyDefault = resolveComfortableLineHeight({
            fontSize: 20,
            lineCount: 2,
            boxHeight: Infinity,
            isBodyText: false,
        });
        expect(nonBodyDefault).toBeCloseTo(20 * 1.18, 4);

        const nonBodyPitched = resolveComfortableLineHeight({
            fontSize: 20,
            lineCount: 2,
            boxHeight: 100,
            isBodyText: false,
            sourceLinePitch: 26,
        });
        expect(nonBodyPitched / 20).toBeCloseTo(1.3, 4);

        const tightBody = resolveComfortableLineHeight({fontSize: 20, lineCount: 4, boxHeight: 96, isBodyText: true});
        expect(tightBody / 20).toBeCloseTo(1.2, 4);

        const crushedBody = resolveComfortableLineHeight({fontSize: 20, lineCount: 4, boxHeight: 80, isBodyText: true});
        expect(crushedBody / 20).toBeCloseTo(COMPACT_LEADING_FLOOR, 4);
    });

    it('harmonizes <4-row sibling paragraphs to eliminate the 17% Pair 3 P1/P5 jump while preserving headings and styles', () => {
        const candidates: HarmonizationCandidate[] = [
            {id: 1, bbox: {x0: 60, y0: 100, x1: 1400, y1: 180}, columnId: 0, rowCount: 2, xHeight: 16, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 38.07},
            {id: 2, bbox: {x0: 60, y0: 220, x1: 1400, y1: 450}, columnId: 0, rowCount: 6, xHeight: 16, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 32.64},
            {id: 3, bbox: {x0: 60, y0: 480, x1: 1400, y1: 640}, columnId: 0, rowCount: 4, xHeight: 16, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 32.64},
            {id: 4, bbox: {x0: 60, y0: 680, x1: 1400, y1: 1040}, columnId: 1, rowCount: 9, xHeight: 16, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 32.64},
            {id: 5, bbox: {x0: 60, y0: 1080, x1: 1400, y1: 1160}, columnId: 1, rowCount: 2, xHeight: 16, baselinePitch: 44, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 37.90},
            {id: 6, bbox: {x0: 60, y0: 20, x1: 1400, y1: 80}, columnId: 0, rowCount: 1, xHeight: 32, fontStyle: 'serif', fontWeight: 700, estimatedFontSize: 56, isHeading: true},
            {id: 7, bbox: {x0: 60, y0: 1200, x1: 1400, y1: 1260}, columnId: 0, rowCount: 1, xHeight: 16, fontStyle: 'mono', fontWeight: 400, estimatedFontSize: 40},
            {id: 8, bbox: {x0: 60, y0: 1300, x1: 1400, y1: 1360}, columnId: 0, rowCount: 1, xHeight: 16, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 38, preserveSource: true},
            {id: 9, bbox: {x0: 60, y0: 1400, x1: 1400, y1: 1480}, columnId: 0, rowCount: 2, xHeight: 28, fontStyle: 'serif', fontWeight: 700, estimatedFontSize: 48},
        ];
        const harmonized = harmonizeParagraphFontSizes(candidates);

        // P1 and P5 (<4 rows) are capped to 32.64 * 1.05 = 34.272 (<=5% delta vs 17% before).
        expect(harmonized.get(1)!).toBeCloseTo(32.64 * 1.05, 3);
        expect(harmonized.get(5)!).toBeCloseTo(32.64 * 1.05, 3);
        expect(harmonized.get(2)).toBe(32.64);
        expect(harmonized.get(3)).toBe(32.64);
        expect(harmonized.get(4)).toBe(32.64);
        expect(harmonized.get(6)).toBe(56);
        expect(harmonized.get(7)).toBe(40);
        expect(harmonized.get(8)).toBe(38);
        expect(harmonized.get(9)).toBe(48);

        // Short-only sibling pair (all <4 rows) and fallback xHeight <= 0 still harmonize.
        const shortOnly = harmonizeParagraphFontSizes([
            {id: 10, bbox: {x0: 0, y0: 0, x1: 500, y1: 64}, columnId: 0, rowCount: 2, xHeight: 0, fontStyle: 'sans', fontWeight: 400, estimatedFontSize: 32},
            {id: 11, bbox: {x0: 0, y0: 80, x1: 500, y1: 144}, columnId: 0, rowCount: 2, xHeight: 0, fontStyle: 'sans', fontWeight: 400, estimatedFontSize: 39},
        ]);
        expect(shortOnly.get(10)).toBe(32);
        expect(shortOnly.get(11)!).toBeCloseTo(32 * 1.05, 3);

        // Single candidate early return and baselinePitch cap.
        const single = harmonizeParagraphFontSizes([
            {id: 20, bbox: {x0: 0, y0: 0, x1: 500, y1: 100}, columnId: 0, rowCount: 2, xHeight: 16, baselinePitch: 30, fontStyle: 'sans', fontWeight: 400, estimatedFontSize: 40},
        ]);
        expect(single.get(20)).toBeCloseTo(28.8, 3);
    });
});

describe('typography', () => {
    it('segments CJK words upfront without line-count caps and fixes " 。Next" line-start punctuation', () => {
        expect(tokenizeForImageWrap('')).toEqual([]);
        const cjk = tokenizeForImageWrap('开源模型和生物学框架用于人形机器人，以便于部署。');
        expect(cjk).toContain('模型');
        expect(cjk).toContain('用于');
        expect(cjk).toContain('人形');
        expect(cjk).toContain('框架');
        expect(cjk).toContain('以便');
        expect(cjk).toContain('部署。');
        expect(cjk.some(tok => tok.startsWith('。') || tok.startsWith('，'))).toBe(false);

        const leadingSpacePeriod = tokenizeForImageWrap('Hello 。Next world');
        expect(leadingSpacePeriod).toEqual(['Hello 。', 'Next', ' ', 'world']);

        const leadingMixedPeriod = tokenizeForImageWrap('Alpha 。)Next beta');
        expect(leadingMixedPeriod).toEqual(['Alpha 。)', 'Next', ' ', 'beta']);

        const latinPunct = tokenizeForImageWrap('Version (v2.0) and 「你好」!');
        expect(latinPunct.some(tok => tok === '(v2.0)')).toBe(true);
        expect(latinPunct.some(tok => tok === '「你好」!')).toBe(true);

        const trailingOpening = tokenizeForImageWrap('foo( bar');
        expect(trailingOpening).toEqual(['foo', '( bar']);

        const danglingOpening = tokenizeForImageWrap('word (');
        expect(danglingOpening).toEqual(['word', ' ', '(']);

        const leadingStandalone = tokenizeForImageWrap('。Start');
        expect(leadingStandalone).toEqual(['。', 'Start']);

        const combiningWord = tokenizeForImageWrap('e\u0301clair 。\u0301Next');
        expect(combiningWord.length).toBeGreaterThanOrEqual(2);

        const surrogateEnd = tokenizeForImageWrap('end😀 next');
        expect(surrogateEnd.length).toBe(3);

        const mixedOpenClose = tokenizeForImageWrap('(foo) ( )');
        expect(mixedOpenClose.length).toBeGreaterThan(0);

        const openBeforeSpace = tokenizeForImageWrap('a ( b');
        expect(openBeforeSpace).toEqual(['a', ' ', '( b']);

        const leadingSpaceOnly = tokenizeForImageWrap('   。');
        expect(leadingSpaceOnly).toEqual([' ', '。']);

        const noMatches = tokenizeForImageWrap('   ');
        expect(noMatches).toEqual([' ']);

        const mixedInSingleToken = tokenizeForImageWrap('a () b');
        expect(mixedInSingleToken).toEqual(['a', ' ', '()', ' ', 'b']);
    });

    it('preserves >4-line CJK words and never starts a line with "。" during wrapping', () => {
        const {ctx} = createMockMeasureContext();
        const text = '开源模型和生物学框架用于人形机器人，以便于部署。开源模型和生物学框架用于人形机器人，以便于部署。开源模型用于人形机器人。';
        const res = layoutImageTextSecant(ctx, {
            text,
            width: 140,
            height: 400,
            maxFontSize: 22,
            fontFamily: resolveImageFontFamily('sans'),
            isBodyText: true,
        });
        expect(res.lines.length).toBeGreaterThan(4);
        for (const line of res.lines) {
            expect(line.startsWith('。')).toBe(false);
            expect(line.startsWith('，')).toBe(false);
        }
        // Intact 2-char words must never be broken across line boundaries.
        for (let i = 0; i < res.lines.length - 1; i += 1) {
            const pair = `${res.lines[i].slice(-1)}${res.lines[i + 1].slice(0, 1)}`;
            expect(['模型', '用于', '人形', '以便', '部署']).not.toContain(pair);
        }

        const guarded = layoutImageTextSecant(ctx, {
            text: 'Alpha Beta 。Next Gamma Delta 。End',
            width: 120,
            height: 200,
            maxFontSize: 24,
            fontFamily: resolveImageFontFamily('sans'),
        });
        expect(guarded.lines.every(line => !line.trimStart().startsWith('。'))).toBe(true);

        const monoCtx = createMockMeasureContext({charWidthFactor: 0.6, spaceWidthFactor: 0.6}).ctx;
        for (const sample of ['Hello 。Next sentence', 'Hello。Next', 'Alpha 。)Next']) {
            const wrapped = layoutImageTextSecant(monoCtx, {
                text: sample,
                width: 40,
                height: 80,
                maxFontSize: 12,
                fontFamily: 'sans-serif',
            });
            expect(wrapped.lines.every(line => !/^[。，！？)]/u.test(line.trimStart()))).toBe(true);
        }
    });

    it('keeps 4K dense 8-paragraph CJK layout under 350 measureText calls using single Han probe + secant steps', () => {
        const {ctx, getMeasureCalls, resetCounters} = createMockMeasureContext();
        const paragraph = '本协议明确说明了高分辨率文档翻译引擎在开源模型与多栏法律文本中的渲染策略，涵盖字体匹配、行距控制、局部背景擦除、描边抑制与高速排版。我们通过单一汉字参考宽度探针与纯算术二分搜索，显著降低浏览器测量调用次数，同时完整保留中文词界与标点规则。'
            + '本协议明确说明了高分辨率文档翻译引擎在开源模型与多栏法律文本中的渲染策略，涵盖字体匹配、行距控制、局部背景擦除、描边抑制与高速排版。我们通过单一汉字参考宽度探针与纯算术二分搜索，显著降低浏览器测量调用次数，同时完整保留中文词界与标点规则。'
            + '本协议明确说明了高分辨率文档翻译引擎在开源模型与多栏法律文本中的渲染策略，涵盖字体匹配与高速排版。';
        const telemetry = createMeasureTelemetry();
        resetCounters();

        for (let i = 0; i < 8; i += 1) {
            const result = computeTextBlockLayout(ctx, {
                text: paragraph,
                width: 720,
                height: 260,
                maxFontSize: 28,
                fontStyle: 'serif',
                fontWeight: 400,
                isBodyText: true,
                telemetry,
            });
            expect(result.lines.length).toBeGreaterThan(0);
            expect(result.fontSize).toBeGreaterThan(4);
            expect(result.secantSteps).toBeLessThanOrEqual(2);
        }

        expect(telemetry.hanProbeShared).toBe(true);
        expect(telemetry.measureCalls).toBe(getMeasureCalls());
        expect(getMeasureCalls()).toBeLessThan(350);
    });

    it('handles empty input, long unbreakable tokens, explicit newlines, secant correction, and missing ink metrics', () => {
        const {ctx} = createMockMeasureContext();
        expect(layoutImageTextSecant(ctx, {
            text: '   ',
            width: 100,
            height: 50,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
        })).toEqual({lines: [], fontSize: 0, lineHeight: 0, secantSteps: 0, totalHeight: 0});

        const oversized = createMockMeasureContext();
        expect(layoutImageTextSecant(oversized.ctx, {
            text: 'X'.repeat(MAX_IMAGE_LAYOUT_TEXT_LENGTH + 1),
            width: 100,
            height: 50,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
        })).toEqual({lines: [], fontSize: 0, lineHeight: 0, secantSteps: 0, totalHeight: 0});
        expect(layoutImageTextSecant(oversized.ctx, {
            text: 'X'.repeat(4_194_305),
            width: 100,
            height: 50,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
        })).toEqual({lines: [], fontSize: 0, lineHeight: 0, secantSteps: 0, totalHeight: 0});
        expect(oversized.getMeasureCalls()).toBe(0);

        // Unbreakable long word splits by grapheme and caches grapheme widths across searches.
        const longRes = layoutImageTextSecant(ctx, {
            text: 'supercalifragilisticexpialidocious\nsecond line',
            width: 80,
            height: 200,
            maxFontSize: 24,
            fontFamily: 'sans-serif',
            lineSpacing: 1.2,
        });
        expect(longRes.lines.length).toBeGreaterThan(2);

        // Single-line wide unbreakable char triggers arithmetic shrink.
        const singleWide = layoutImageTextSecant(ctx, {
            text: 'W',
            width: 12,
            height: 80,
            maxFontSize: 40,
            fontFamily: 'sans-serif',
        });
        expect(singleWide.fontSize).toBeLessThan(40);

        // Trigger secant correction step when ink width exceeds advance width on exact verify pass.
        const wideInk = createMockMeasureContext({inkWidthScale: 1.45});
        const secantRes = computeTextBlockLayout(wideInk.ctx, {
            text: 'Short Title',
            width: 180,
            height: 40,
            maxFontSize: 24,
        });
        expect(secantRes.secantSteps).toBeGreaterThanOrEqual(1);
        expect(secantRes.secantSteps).toBeLessThanOrEqual(2);

        // Trigger secant loop hitting minSize boundary & height clamp.
        const hugeInk = createMockMeasureContext({inkWidthScale: 3.0, ascentFactor: 1.4, descentFactor: 0.6});
        const minRes = layoutImageTextSecant(hugeInk.ctx, {
            text: 'Line One\nLine Two',
            width: 40,
            height: 16,
            maxFontSize: 24,
            minFontSize: 6,
            fontFamily: 'sans-serif',
        });
        expect(minRes.fontSize).toBe(6);

        // Handle contexts that omit actualBoundingBox* metrics cleanly.
        const noInk = createMockMeasureContext({omitInkMetrics: true});
        const noInkRes = layoutImageTextSecant(noInk.ctx, {
            text: 'Fallback metrics test\nSecond row',
            width: 240,
            height: 120,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
        });
        expect(noInkRes.lines).toHaveLength(2);
        expect(noInkRes.totalHeight).toBeGreaterThan(0);

        // Single-line with omitted ink metrics covers i===0 and i===lines.length-1 fallback and 32px font reuse.
        const noInkSingle = layoutImageTextSecant(noInk.ctx, {
            text: 'Only',
            width: 240,
            height: 60,
            maxFontSize: 32,
            fontFamily: 'sans-serif',
        });
        expect(noInkSingle.lines).toHaveLength(1);
        expect(noInkSingle.fontSize).toBe(32);
    });
});

describe('imageIo', () => {
    it('encodes large byte arrays to base64 and DataURL safely without stack overflow', () => {
        const sample = new Uint8Array([70, 108, 117, 101, 110, 116]);
        expect(bytesToBase64(sample)).toBe('Rmx1ZW50');
        expect(bytesToDataUrl(sample, 'image/png')).toBe('data:image/png;base64,Rmx1ZW50');

        const large = new Uint8Array(40_000).fill(65);
        expect(bytesToBase64(large).length).toBeGreaterThan(50_000);
    });

    it('encodes dirty-rect patches strictly as PNG using OffscreenCanvas or HTMLCanvasElement fallback', async () => {
        const recordedMime: Array<{type: string; quality?: number}> = [];
        const offscreenCanvas = {
            width: 0,
            height: 0,
            getContext: () => ({drawImage: vi.fn()}),
            convertToBlob: vi.fn(async (opts: {type: string; quality?: number}) => {
                recordedMime.push(opts);
                return new Blob([new Uint8Array([137, 80, 78, 71])], {type: opts.type});
            }),
        } as unknown as ImageCanvasLike;

        const ports: ImageIoPorts = {
            createCanvas: (width, height) => {
                offscreenCanvas.width = width;
                offscreenCanvas.height = height;
                return offscreenCanvas;
            },
        };
        const patch = await encodeDirtyRectPatchPng({} as ImageBitmap, {x0: 10.2, y0: 20.8, x1: 50.1, y1: 60.4}, ports);
        expect(patch.mimeType).toBe(PATCH_OUTPUT_MIME_TYPE);
        expect(patch.mimeType).toBe('image/png');
        expect(patch).toMatchObject({x: 10, y: 20, width: 41, height: 41});
        expect(patch.dataBase64).toBe(bytesToBase64(new Uint8Array([137, 80, 78, 71])));
        expect(recordedMime).toEqual([{type: 'image/png'}]);
        expect(offscreenCanvas.width).toBe(0);
        expect(offscreenCanvas.height).toBe(0);

        // HTMLCanvasElement.toBlob branch.
        const htmlCanvas = {
            width: 0,
            height: 0,
            getContext: () => ({drawImage: vi.fn()}),
            toBlob: vi.fn((cb: BlobCallback, type: string) => {
                cb(new Blob([new Uint8Array([1, 2, 3])], {type}));
            }),
        } as unknown as ImageCanvasLike;
        const htmlPatch = await encodeDirtyRectPatchPng(
            {} as ImageBitmap,
            {x0: 0, y0: 0, x1: 10, y1: 10},
            {createCanvas: () => htmlCanvas},
        );
        expect(htmlPatch.mimeType).toBe('image/png');

        // Null blob rejection and missing 2D context rejection.
        const nullBlobCanvas = {
            width: 0,
            height: 0,
            getContext: () => ({drawImage: vi.fn()}),
            toBlob: (cb: BlobCallback) => cb(null),
        } as unknown as ImageCanvasLike;
        await expect(encodeDirtyRectPatchPng({} as ImageBitmap, {x0: 0, y0: 0, x1: 5, y1: 5}, {
            createCanvas: () => nullBlobCanvas,
        })).rejects.toThrow('画布编码返回空数据');

        const noCtxCanvas = {
            width: 0,
            height: 0,
            getContext: () => null,
        } as unknown as ImageCanvasLike;
        await expect(encodeDirtyRectPatchPng({} as ImageBitmap, {x0: 0, y0: 0, x1: 5, y1: 5}, {
            createCanvas: () => noCtxCanvas,
        })).rejects.toThrow('无法创建 2D 画布上下文');
    });

    it('downscales Cloud Vision JPEG uploads to maxSide=1536, quality=0.85 without upscaling smaller inputs', async () => {
        const calls: Array<{width: number; height: number; opts: {type: string; quality?: number}}> = [];
        const drawOps: Array<{op: string; args: unknown[]}> = [];
        const makePorts = (): ImageIoPorts => ({
            createCanvas: (width, height) => ({
                width,
                height,
                getContext: () => ({
                    fillStyle: '',
                    fillRect: (...args: unknown[]) => drawOps.push({op: 'fillRect', args}),
                    drawImage: (...args: unknown[]) => drawOps.push({op: 'drawImage', args}),
                }),
                convertToBlob: async (opts: {type: string; quality?: number}) => {
                    calls.push({width, height, opts});
                    return new Blob([new Uint8Array([255, 216, 255])], {type: opts.type});
                },
            }) as unknown as ImageCanvasLike,
        });

        const large = await encodeVisionUploadJpeg({} as ImageBitmap, 3840, 2160, {ports: makePorts()});
        expect(large.mimeType).toBe('image/jpeg');
        expect(large.width).toBe(VISION_UPLOAD_MAX_SIDE);
        expect(large.height).toBe(Math.round(2160 * (1536 / 3840)));
        expect(large.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
        expect(calls[0].opts).toEqual({type: 'image/jpeg', quality: VISION_UPLOAD_JPEG_QUALITY});
        expect(drawOps[0]).toEqual({op: 'fillRect', args: [0, 0, large.width, large.height]});
        expect(drawOps[1]?.op).toBe('drawImage');

        const small = await encodeVisionUploadJpeg({} as ImageBitmap, 800, 600, {ports: makePorts()});
        expect(small.width).toBe(800);
        expect(small.height).toBe(600);

        // HTMLCanvasElement.toBlob JPEG branch & missing context.
        const htmlCanvas = {
            width: 0,
            height: 0,
            getContext: () => ({fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn()}),
            toBlob: vi.fn((cb: BlobCallback, type: string, quality?: number) => {
                expect(type).toBe('image/jpeg');
                expect(quality).toBe(0.75);
                cb(new Blob([new Uint8Array([255, 216])], {type}));
            }),
        } as unknown as ImageCanvasLike;
        const custom = await encodeVisionUploadJpeg({} as ImageBitmap, 400, 200, {
            quality: 0.75,
            ports: {createCanvas: () => htmlCanvas},
        });
        expect(custom.mimeType).toBe('image/jpeg');

        await expect(encodeVisionUploadJpeg({} as ImageBitmap, 100, 100, {
            ports: {createCanvas: () => ({width: 0, height: 0, getContext: () => null}) as unknown as ImageCanvasLike},
        })).rejects.toThrow('无法创建 2D 画布上下文');
    });

    it('creates canvas via OffscreenCanvas or document fallback and decodes via createBitmapFromSource', async () => {
        const mockBitmap = {width: 10, height: 10, close: vi.fn()} as unknown as ImageBitmap;
        expect(await createBitmapFromSource(new Blob(['x']), {
            createImageBitmap: async () => mockBitmap,
        })).toBe(mockBitmap);

        vi.stubGlobal('createImageBitmap', vi.fn(async () => mockBitmap));
        expect(await createBitmapFromSource(new Blob(['x']))).toBe(mockBitmap);

        vi.stubGlobal('createImageBitmap', undefined);
        await expect(createBitmapFromSource(new Blob(['x']))).rejects.toThrow('当前环境不支持 createImageBitmap');

        // Default OffscreenCanvas path.
        class FakeOffscreenCanvas {
            width: number;
            height: number;
            constructor(width: number, height: number) {
                this.width = width;
                this.height = height;
            }
            getContext() {
                return {drawImage: vi.fn()};
            }
            async convertToBlob(opts: {type: string}) {
                return new Blob([new Uint8Array([9])], {type: opts.type});
            }
        }
        vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
        const offPatch = await encodeDirtyRectPatchPng({} as ImageBitmap, {x0: 0, y0: 0, x1: 4, y1: 4});
        expect(offPatch.mimeType).toBe('image/png');

        // document.createElement('canvas') fallback when OffscreenCanvas is absent.
        vi.stubGlobal('OffscreenCanvas', undefined);
        vi.stubGlobal('document', {
            createElement: () => ({
                width: 0,
                height: 0,
                getContext: () => ({drawImage: vi.fn()}),
                toBlob: (cb: BlobCallback, type: string) => cb(new Blob([new Uint8Array([7])], {type})),
            }),
        });
        const docPatch = await encodeDirtyRectPatchPng({} as ImageBitmap, {x0: 0, y0: 0, x1: 4, y1: 4});
        expect(docPatch.mimeType).toBe('image/png');
    });
});

describe('renderPlan', () => {
    it('builds zero-pixel vector-overlay plan for solid and highlight regions with harmonized serif text and suppressed strokes', async () => {
        const p1 = makeParagraph({
            id: 1,
            text: 'First short clause',
            bbox: {x0: 40, y0: 40, x1: 900, y1: 120},
            sourceBoxes: [{x0: 40, y0: 40, x1: 900, y1: 76}, {x0: 40, y0: 84, x1: 900, y1: 120}],
            baselinePitch: 46,
            fontStyle: 'serif',
        });
        const p2 = makeParagraph({
            id: 2,
            text: 'Highlighted paragraph',
            bbox: {x0: 40, y0: 150, x1: 900, y1: 350},
            sourceBoxes: Array.from({length: 5}, (_, idx) => ({x0: 40, y0: 150 + idx * 40, x1: 900, y1: 186 + idx * 40})),
            baselinePitch: 40,
            fontStyle: 'serif',
            secondaryBg: [255, 245, 48],
        });
        const preserved = makeParagraph({
            id: 3,
            text: 'LOGO',
            bbox: {x0: 40, y0: 380, x1: 180, y1: 420},
            preserveSource: true,
        });
        const emptyTranslated = makeParagraph({
            id: 4,
            text: 'Skip me',
            bbox: {x0: 200, y0: 380, x1: 400, y1: 420},
            baselinePitch: 0,
            capHeight: 20,
        });
        const layout: PageLayoutIR = {
            width: 1000,
            height: 500,
            isOpaquePage: true,
            lines: [],
            paragraphs: [p1, p2, preserved, emptyTranslated],
            columns: [],
        };

        const {ctx} = createMockMeasureContext();
        const plan = await buildImageRenderPlan({
            layout,
            repair: {
                vectorEraseRects: [{x: 40, y: 40, width: 860, height: 80, fill: [255, 255, 255]}],
                highlightEraseSpans: [{x: 40, y: 150, width: 600, height: 40, background: [255, 255, 255], highlight: [255, 245, 48]}],
            },
            translations: ['第一条简短条款', '高亮段落译文内容较长用于测试排版与描边抑制规则', 'LOGO', '   '],
            measureCtx: ctx,
        });

        expect(plan.mode).toBe('vector-overlay');
        expect(plan.texturePatches).toEqual([]);
        expect(plan.vectorErases).toHaveLength(1);
        expect(plan.highlightErases).toHaveLength(1);
        expect(plan.textBlocks).toHaveLength(2);
        expect(plan.textBlocks[0].sourceText).toBe('First short clause');
        expect(plan.textBlocks[0].fontFamily).toContain('Georgia');
        expect(plan.textBlocks[0].drawStroke).toBe(false);
        expect(plan.textBlocks[0].strokeColor).toBeUndefined();
        expect(plan.textBlocks[1].preserveHighlight).toBe(true);
        expect(plan.textBlocks[1].drawStroke).toBe(false);
        expect(plan.textBlocks[1].strokeColor).toBeUndefined();
        expect(plan.textBlocks[0].fontSize).toBeLessThanOrEqual(plan.textBlocks[1].fontSize * 1.06);
    });

    it('encodes only textured boxes into PNG dirty patches, supports record translations, and covers fallback estimation paths', async () => {
        const textured = makeParagraph({
            id: 10,
            text: 'Hero caption',
            bbox: {x0: 20, y0: 20, x1: 300, y1: 80},
            baselinePitch: 0,
            capHeight: 0,
            xHeight: 14,
            primaryBg: [20, 24, 32],
            inkColor: [255, 255, 255],
            fontWeight: 700,
        });
        const explicitLowContrast = makeParagraph({
            id: 11,
            text: 'Badge',
            bbox: {x0: 20, y0: 100, x1: 200, y1: 140},
            baselinePitch: 0,
            capHeight: 20,
            primaryBg: [240, 240, 240],
            inkColor: [180, 180, 180],
        });
        const boxOnlyFallback = makeParagraph({
            id: 12,
            text: 'Box only',
            bbox: {x0: 20, y0: 160, x1: 200, y1: 200},
            baselinePitch: 0,
            capHeight: 0,
            xHeight: 0,
            align: 'right',
        });
        const layout: PageLayoutIR = {
            width: 400,
            height: 300,
            isOpaquePage: false,
            lines: [],
            paragraphs: [textured, explicitLowContrast, boxOnlyFallback],
            columns: [],
        };

        const ports: ImageIoPorts = {
            createCanvas: (width, height) => ({
                width,
                height,
                getContext: () => ({drawImage: vi.fn()}),
                convertToBlob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], {type: 'image/png'}),
            }) as unknown as ImageCanvasLike,
        };

        const plan = await buildImageRenderPlan({
            layout,
            repair: {
                texturedBoxes: [{x0: 20, y0: 20, x1: 300, y1: 80}],
                paragraphBackgroundKinds: {11: 'solid'},
            },
            translations: {10: '主图说明', 11: '角标', 12: '右对齐'},
            repairedSource: {} as ImageBitmap,
            ioPorts: ports,
        });

        expect(plan.mode).toBe('dirty-patches');
        expect(plan.texturePatches).toHaveLength(1);
        expect(plan.texturePatches[0].mimeType).toBe('image/png');
        expect(plan.textBlocks[0].drawStroke).toBe(true);
        expect(plan.textBlocks[0].strokeColor).toBe('#111827');
        expect(plan.textBlocks[1].drawStroke).toBe(true);
        expect(plan.textBlocks[1].strokeColor).toBe('#ffffff');
        expect(plan.textBlocks[2].align).toBe('right');
        expect(plan.textBlocks[2].drawStroke).toBe(false);

        // Missing translation entry in record is ignored cleanly.
        const omitted = await buildImageRenderPlan({
            layout,
            repair: {},
            translations: {},
        });
        expect(omitted.textBlocks).toEqual([]);
    });

    it('synthesizes composite canvas in draw order and respects conditional stroke rendering', async () => {
        const mock = createMockMeasureContext();
        const plan = await buildImageRenderPlan({
            layout: {
                width: 500,
                height: 300,
                isOpaquePage: true,
                lines: [],
                paragraphs: [
                    makeParagraph({id: 1, text: 'Left', bbox: {x0: 10, y0: 10, x1: 200, y1: 60}, align: 'left'}),
                    makeParagraph({id: 2, text: 'Center', bbox: {x0: 10, y0: 70, x1: 200, y1: 120}, align: 'center', primaryBg: [20, 20, 20], inkColor: [255, 255, 255]}),
                    makeParagraph({id: 3, text: 'Right', bbox: {x0: 10, y0: 130, x1: 200, y1: 180}, align: 'right'}),
                ],
                columns: [],
            },
            repair: {
                vectorEraseRects: [{x: 10, y: 10, width: 190, height: 50, fill: [255, 255, 255]}],
                highlightEraseSpans: [{x: 10, y: 70, width: 190, height: 50, background: [255, 255, 255], highlight: [255, 245, 48]}],
                texturedBoxes: [{x0: 10, y0: 130, x1: 200, y1: 180}, {x0: 210, y0: 130, x1: 260, y1: 180}],
            },
            translations: ['左对齐', '居中纹理', '右对齐'],
            repairedSource: {} as ImageBitmap,
            ioPorts: {
                createCanvas: (width, height) => ({
                    width,
                    height,
                    getContext: () => ({drawImage: vi.fn()}),
                    convertToBlob: async () => new Blob([new Uint8Array([1, 2])], {type: 'image/png'}),
                }) as unknown as ImageCanvasLike,
            },
        });

        const patchBitmap = {id: 'patch'} as unknown as ImageBitmap;
        // Include one plain RenderTextBlock without drawStroke to verify backward-compatible stroke handling.
        const compositePlan = {
            ...plan,
            textBlocks: [
                ...plan.textBlocks,
                {
                    id: 99,
                    text: 'Plain stroked',
                    bbox: {x0: 220, y0: 20, x1: 420, y1: 70},
                    align: 'center' as const,
                    fontSize: 20,
                    lineHeight: 24,
                    fontWeight: 700 as const,
                    fontStyle: 'sans' as const,
                    color: '#111827',
                    strokeColor: '#ffffff',
                },
            ],
        };

        synthesizeCompositeCanvas(mock.ctx, 500, 300, {id: 'src'} as unknown as ImageBitmap, compositePlan, [patchBitmap]);
        const opNames = mock.drawOps.map(entry => entry.op);
        expect(opNames[0]).toBe('save');
        expect(opNames[1]).toBe('drawImage');
        expect(opNames.indexOf('fillRect')).toBeLessThan(opNames.indexOf('fillText'));
        expect(mock.drawOps.filter(entry => entry.op === 'fillRect')).toHaveLength(2);
        // Only textured block (id 2) and plain block with strokeColor (id 99) stroke text.
        expect(mock.drawOps.filter(entry => entry.op === 'strokeText')).toHaveLength(2);
        expect(mock.drawOps.filter(entry => entry.op === 'fillText')).toHaveLength(4);
    });

    it('smoothly nudges muted ink against primary/secondary backgrounds and harmonizes sibling body font weights', () => {
        // Pair 1 source [119,119,119] and Pair 2 date [124,124,124] smoothly darken just past 4.5:1 instead of snapping to #111827.
        const sourceColor = selectContrastingTextColor([255, 255, 255], [119, 119, 119]);
        const dateColor = selectContrastingTextColor([255, 255, 255], [124, 124, 124]);
        expect(sourceColor).toMatch(/^rgb\(11\d,11\d,11\d\)$/);
        expect(dateColor).toMatch(/^rgb\(11\d,11\d,11\d\)$/);
        const parseRgb = (css: string) => {
            const m = css.match(/rgb\((\d+),(\d+),(\d+)\)/)!;
            return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
        };
        expect(getRgbContrastRatio(parseRgb(sourceColor), [255, 255, 255])).toBeGreaterThanOrEqual(4.5);

        // Secondary background constrains worst contrast.
        const dualBg = selectContrastingTextColor([255, 255, 255], [110, 110, 110], [210, 210, 210]);
        expect(dualBg.startsWith('rgb(')).toBe(true);
        expect(getRgbContrastRatio(parseRgb(dualBg), [210, 210, 210])).toBeGreaterThanOrEqual(4.5);

        // Muted ink on dark background smoothly lightens instead of snapping to #ffffff.
        const darkMuted = selectContrastingTextColor([15, 23, 42], [110, 110, 110]);
        expect(darkMuted.startsWith('rgb(')).toBe(true);
        expect(getRgbContrastRatio(parseRgb(darkMuted), [15, 23, 42])).toBeGreaterThanOrEqual(4.5);

        // Conflicting white+black backgrounds make no single ink hit 4.5:1 on both -> fall back cleanly.
        expect(selectContrastingTextColor([255, 255, 255], [120, 120, 120], [10, 10, 10])).toBe('#111827');

        // Near-white ink on bright saturated pill button stays crisp white; darker ink nudges dark; white secondary bg defeats white-on-green.
        expect(selectContrastingTextColor([0, 174, 66], [255, 255, 255])).toBe('#ffffff');
        expect(selectContrastingTextColor([0, 174, 66], [235, 235, 235])).toBe('#ffffff');
        const darkOnGreen = selectContrastingTextColor([0, 174, 66], [100, 100, 100]);
        expect(darkOnGreen).toMatch(/^rgb\(/);
        expect(getRgbContrastRatio(parseRgb(darkOnGreen), [0, 174, 66])).toBeGreaterThanOrEqual(4.5);
        expect(selectContrastingTextColor([0, 174, 66], [255, 255, 255], [255, 255, 255])).toBe('#111827');
        expect(selectContrastingTextColor([240, 190, 140], [250, 250, 250])).toBe('#111827');

        // Sibling body font weight harmonization favors long-anchor row-weighted majority and lighter ties.
        const weights = harmonizeParagraphFontWeights([
            {id: 1, bbox: {x0: 0, y0: 0, x1: 400, y1: 60}, columnId: 0, rowCount: 2, xHeight: 16, fontStyle: 'serif', fontWeight: 700, estimatedFontSize: 28},
            {id: 2, bbox: {x0: 0, y0: 80, x1: 400, y1: 240}, columnId: 0, rowCount: 5, xHeight: 16, fontStyle: 'serif', fontWeight: 600, estimatedFontSize: 28},
            {id: 3, bbox: {x0: 0, y0: 260, x1: 400, y1: 420}, columnId: 0, rowCount: 4, xHeight: 16, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 28},
            {id: 4, bbox: {x0: 0, y0: 440, x1: 400, y1: 720}, columnId: 0, rowCount: 9, xHeight: 16, fontStyle: 'serif', fontWeight: 400, estimatedFontSize: 28},
            {id: 5, bbox: {x0: 0, y0: 740, x1: 400, y1: 780}, columnId: 0, rowCount: 1, xHeight: 28, fontStyle: 'serif', fontWeight: 700, estimatedFontSize: 42, isHeading: true},
        ]);
        expect(weights.get(1)).toBe(400);
        expect(weights.get(2)).toBe(400);
        expect(weights.get(3)).toBe(400);
        expect(weights.get(4)).toBe(400);
        expect(weights.get(5)).toBe(700);

        const shortTie = harmonizeParagraphFontWeights([
            {id: 10, bbox: {x0: 0, y0: 0, x1: 300, y1: 50}, columnId: 0, rowCount: 2, xHeight: 16, fontStyle: 'sans', fontWeight: 400, estimatedFontSize: 24},
            {id: 11, bbox: {x0: 0, y0: 60, x1: 300, y1: 110}, columnId: 0, rowCount: 2, xHeight: 16, fontStyle: 'sans', fontWeight: 700, estimatedFontSize: 24},
        ]);
        expect(shortTie.get(10)).toBe(400);
        expect(shortTie.get(11)).toBe(400);
    });

    it('keeps MIN_LEGIBLE_FONT_SIZE when vertical space fits, falls back down to 4px on vertical overflow, and balances short 2-line and 3-line paragraphs', () => {
        const {ctx, getMeasureCalls, resetCounters} = createMockMeasureContext();
        const fitsVertically = layoutImageTextSecant(ctx, {
            text: 'W',
            width: 4,
            height: 80,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
        });
        expect(fitsVertically.fontSize).toBe(MIN_LEGIBLE_FONT_SIZE);

        const tiny = layoutImageTextSecant(ctx, {
            text: 'Line One\nLine Two',
            width: 30,
            height: 12,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
        });
        expect(tiny.fontSize).toBeGreaterThanOrEqual(4);
        expect(tiny.fontSize).toBeLessThan(MIN_LEGIBLE_FONT_SIZE);

        const fullTextClip = layoutImageTextSecant(ctx, {
            text: 'FULL TEXT',
            width: 17,
            height: 15,
            maxFontSize: 16,
            fontFamily: 'sans-serif',
        });
        expect(fullTextClip.fontSize).toBeGreaterThanOrEqual(4);
        expect(fullTextClip.fontSize).toBeLessThan(MIN_LEGIBLE_FONT_SIZE);

        const extreme = layoutImageTextSecant(ctx, {
            text: 'Line One\nLine Two\nLine Three',
            width: 16,
            height: 6,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
        });
        expect(extreme.fontSize).toBe(4);

        // 2-line widow elimination (greedy wraps long line + short widow; balanced improves score).
        const twoLineText = 'alpha beta gamma delta epsilon zeta eta theta';
        resetCounters();
        const twoLine = layoutImageTextSecant(ctx, {
            text: twoLineText,
            width: 240,
            height: 120,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
        });
        expect(twoLine.lines).toHaveLength(2);
        const w2 = twoLine.lines.map(l => l.length);
        expect(computeHorizontalLineBalanceStats(w2).spread).toBeLessThan(15);

        // 3-line rag balancing with spaces.
        const threeLineText = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen';
        const threeLine = layoutImageTextSecant(ctx, {
            text: threeLineText,
            width: 340,
            height: 180,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
        });
        expect(threeLine.lines).toHaveLength(3);
        const w3 = threeLine.lines.map(l => l.length);
        expect(computeHorizontalLineBalanceStats(w3).spread).toBeLessThan(18);
        expect(getMeasureCalls()).toBeGreaterThan(0);

        // 2-line CJK paragraph without spaces (hasLeadingSpace === false) still balances cleanly.
        const cjkTwo = layoutImageTextSecant(ctx, {
            text: '开源模型用于部署测试协议并确保用户遵守条款以及承担合同义务。',
            width: 320,
            height: 100,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
        });
        expect(cjkTwo.lines).toHaveLength(2);
        expect(cjkTwo.lines[1].length).toBeGreaterThan(8);

        // >80 tokens inside 2-line paragraph bypasses balancing; unbreakable wide token inside 2-line paragraph bypasses balancing.
        const manyTokens = Array.from({length: 85}, (_, i) => `a${i % 9}`).join(' ');
        expect(layoutImageTextSecant(ctx, {
            text: manyTokens,
            width: 1100,
            height: 120,
            maxFontSize: 16,
            fontFamily: 'sans-serif',
        }).lines.length).toBe(2);

        expect(layoutImageTextSecant(ctx, {
            text: 'short supercalifragilisticexpialidociouslongword',
            width: 140,
            height: 180,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
        }).lines.length).toBeGreaterThanOrEqual(2);

        // Already-balanced 2-line text keeps greedy split cleanly (bestSplit === null).
        const alreadyEven = layoutImageTextSecant(ctx, {
            text: 'aaaa bbbb\ncccc dddd',
            width: 240,
            height: 120,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
        });
        expect(alreadyEven.lines).toEqual(['aaaa bbbb', 'cccc dddd']);

        // 2-line where greedy already achieves minimum score (second word is tiny vs first).
        const cjkThree = layoutImageTextSecant(ctx, {
            text: '本协议明确说明条款并且确保全部平台功能运行可靠，以便于各方顺利履约。',
            width: 260,
            height: 160,
            maxFontSize: 18,
            fontFamily: 'sans-serif',
        });
        expect(cjkThree.lines).toHaveLength(3);

        const tight3 = layoutImageTextSecant(ctx, {
            text: '123456 123456 12345678 12345678 12345678 12345678 12345678',
            width: 190,
            height: 200,
            maxFontSize: 14,
            fontFamily: 'sans-serif',
        });
        expect(tight3.lines).toHaveLength(3);

        // maxFontSize < MIN_LEGIBLE_FONT_SIZE must not invert binary search bounds
        const tinyCap = layoutImageTextSecant(ctx, {
            text: 'WideSingleLineText',
            width: 30,
            height: 40,
            maxFontSize: 7,
            fontFamily: 'sans-serif',
        });
        expect(tinyCap.fontSize).toBeLessThanOrEqual(7);
        expect(tinyCap.fontSize).toBeGreaterThan(0);

        const zeroCap = layoutImageTextSecant(ctx, {
            text: 'Zero',
            width: 30,
            height: 40,
            maxFontSize: 0,
            fontFamily: 'sans-serif',
        });
        expect(zeroCap.lines).toEqual([]);
        expect(zeroCap.fontSize).toBe(0);
    });

    it('draws text blocks via textBlockDraw with top-aligned preserveHighlight, fallback font/lineHeight, and custom strokeWidth', () => {
        const mock = createMockMeasureContext();
        drawSingleRenderTextBlock(mock.ctx, {
            id: 0,
            text: '',
            bbox: {x0: 0, y0: 0, x1: 100, y1: 40},
            align: 'left',
            fontSize: 16,
            lineHeight: 20,
            fontWeight: 400,
            fontStyle: 'sans',
            color: '#111827',
        });
        drawSingleRenderTextBlock(mock.ctx, {
            id: 0,
            text: 'Should not draw empty lines',
            lines: [],
            bbox: {x0: 0, y0: 0, x1: 100, y1: 40},
            align: 'left',
            fontSize: 16,
            lineHeight: 20,
            fontWeight: 400,
            fontStyle: 'sans',
            color: '#111827',
        });
        drawSingleRenderTextBlock(mock.ctx, {
            id: 0,
            text: 'Zero font size',
            bbox: {x0: 0, y0: 0, x1: 100, y1: 40},
            align: 'left',
            fontSize: 0,
            lineHeight: 0,
            fontWeight: 400,
            fontStyle: 'sans',
            color: '#111827',
        });
        expect(mock.drawOps).toHaveLength(0);

        const directions: string[] = [];
        let currentDir = 'ltr';
        const prevDirDescriptor = Object.getOwnPropertyDescriptor(mock.ctx, 'direction');
        Object.defineProperty(mock.ctx, 'direction', {
            get: () => currentDir,
            set: (v: string) => { currentDir = v; directions.push(v); },
            configurable: true,
        });
        try {
            drawSingleRenderTextBlock(mock.ctx, {
                id: 3,
                text: 'مرحبا بالعالم',
                bbox: {x0: 0, y0: 0, x1: 200, y1: 40},
                align: 'right',
                fontSize: 16,
                lineHeight: 20,
                fontWeight: 400,
                fontStyle: 'sans',
                color: '#111827',
            });
            drawSingleRenderTextBlock(mock.ctx, {
                id: 4,
                text: 'Hello LTR',
                bbox: {x0: 0, y0: 40, x1: 200, y1: 80},
                align: 'left',
                fontSize: 16,
                lineHeight: 20,
                fontWeight: 400,
                fontStyle: 'sans',
                color: '#111827',
            });
        } finally {
            if (prevDirDescriptor) Object.defineProperty(mock.ctx, 'direction', prevDirDescriptor);
            else delete (mock.ctx as {direction?: string}).direction;
        }
        expect(directions).toEqual(['rtl', 'ltr']);
        mock.drawOps.length = 0;

        // Multi-line preserveHighlight top-aligns line 1 to bbox.y0 + lineHeight * 0.5.
        drawRenderTextBlocks(mock.ctx, [
            {
                id: 1,
                text: 'Ignored because lines given',
                lines: ['Line 1 on yellow', 'Line 2 below'],
                bbox: {x0: 20, y0: 100, x1: 400, y1: 300},
                align: 'left',
                fontSize: 20,
                lineHeight: 0,
                fontWeight: 400,
                fontStyle: 'serif',
                color: '#111827',
                preserveHighlight: true,
                drawStroke: false,
                strokeColor: '#ffffff',
            },
            {
                id: 2,
                text: 'Custom stroked',
                bbox: {x0: 20, y0: 320, x1: 220, y1: 380},
                align: 'right',
                fontSize: 18,
                lineHeight: 22,
                fontWeight: 700,
                fontStyle: 'sans',
                fontFamily: 'Custom Font',
                color: '#ffffff',
                strokeColor: '#000000',
                strokeWidth: 2.5,
            },
        ]);

        const fillCalls = mock.drawOps.filter(op => op.op === 'fillText');
        expect(fillCalls[0].args).toEqual(['Line 1 on yellow', 20, 112.5]);
        expect(fillCalls[1].args).toEqual(['Line 2 below', 20, 137.5]);
        expect(fillCalls[2].args).toEqual(['Custom stroked', 220, 350]);
        const strokeCalls = mock.drawOps.filter(op => op.op === 'strokeText');
        expect(strokeCalls).toHaveLength(1);
    });

    it('expands single-line ALL-CAPS solid boxes vertically clamped by neighbors and encodes dirty patches concurrently', async () => {
        const mock = createMockMeasureContext();
        let inFlight = 0;
        let maxInFlight = 0;
        const ports: ImageIoPorts = {
            createCanvas: (width, height) => ({
                width,
                height,
                getContext: () => ({drawImage: vi.fn()}),
                convertToBlob: async () => {
                    inFlight += 1;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    await new Promise(resolve => setTimeout(resolve, 10));
                    inFlight -= 1;
                    return new Blob([new Uint8Array([137, 80, 78, 71])], {type: 'image/png'});
                },
            }) as unknown as ImageCanvasLike,
        };

        const layout: PageLayoutIR = {
            width: 900,
            height: 400,
            isOpaquePage: true,
            lines: [],
            paragraphs: [
                makeParagraph({id: 1, text: 'TERMS OF USE', bbox: {x0: 300, y0: 40, x1: 560, y1: 64}, capHeight: 24, baselinePitch: 0}),
                makeParagraph({id: 2, text: 'Above', bbox: {x0: 300, y0: 20, x1: 420, y1: 38}, capHeight: 16, baselinePitch: 0}),
                makeParagraph({id: 3, text: 'Below', bbox: {x0: 300, y0: 67, x1: 420, y1: 85}, capHeight: 16, baselinePitch: 0}),
                makeParagraph({id: 4, text: 'Aside', bbox: {x0: 600, y0: 40, x1: 700, y1: 64}, capHeight: 16, baselinePitch: 0}),
                makeParagraph({id: 5, text: 'TINY CAPS', bbox: {x0: 20, y0: 200, x1: 140, y1: 202}, capHeight: 2, baselinePitch: 0}),
                makeParagraph({id: 6, text: 'NO CAPH', bbox: {x0: 20, y0: 240, x1: 140, y1: 264}, capHeight: 0, baselinePitch: 0}),
                makeParagraph({id: 7, text: 'FLUSH CAPS', bbox: {x0: 600, y0: 200, x1: 760, y1: 224}, capHeight: 24, baselinePitch: 0}),
                makeParagraph({id: 8, text: 'TopFlush', bbox: {x0: 600, y0: 180, x1: 760, y1: 199}, capHeight: 16, baselinePitch: 0}),
                makeParagraph({id: 9, text: 'BotFlush', bbox: {x0: 600, y0: 225, x1: 760, y1: 244}, capHeight: 16, baselinePitch: 0}),
                makeParagraph({id: 10, text: 'Overlap', bbox: {x0: 620, y0: 204, x1: 740, y1: 220}, capHeight: 16, baselinePitch: 0}),
                makeParagraph({id: 11, text: '1234', bbox: {x0: 20, y0: 350, x1: 140, y1: 370}, capHeight: 20, baselinePitch: 0}),
                makeParagraph({id: 12, text: 'Mixed', bbox: {x0: 200, y0: 200, x1: 300, y1: 224}, capHeight: 24, baselinePitch: 0}),
                makeParagraph({id: 13, text: 'ALREADY PADDED', bbox: {x0: 200, y0: 260, x1: 420, y1: 292}, capHeight: 24, baselinePitch: 0}),
            ],
            columns: [],
        };

        const boxes = Array.from({length: 6}, (_, idx) => ({x0: idx * 20, y0: 100, x1: idx * 20 + 18, y1: 118}));
        const plan = await buildImageRenderPlan({
            layout,
            repair: {texturedBoxes: boxes},
            translations: ['使用条款', '上方', '下方', '旁侧', '小', '无高', '紧贴', '上贴', '下贴', '重叠', '数字', '混合', '已留白'],
            repairedSource: {} as ImageBitmap,
            measureCtx: mock.ctx,
            ioPorts: ports,
        });

        expect(maxInFlight).toBeGreaterThan(1);
        expect(maxInFlight).toBeLessThanOrEqual(4);
        expect(plan.texturePatches.map(p => p.x)).toEqual([0, 20, 40, 60, 80, 100]);

        // id 1 expanded to [39, 66] clamped by Above(y1=38+1=39) and Below(y0=67-1=66).
        expect(plan.textBlocks.find(b => b.id === 1)?.bbox).toEqual({x0: 300, y0: 39, x1: 560, y1: 66});
        // id 5 (capHeight=2 -> pad=0) stays unchanged; id 6 (capHeight=0 -> uses boxHeight=24 -> pad=4) expands to [236, 268].
        expect(plan.textBlocks.find(b => b.id === 5)?.bbox).toEqual({x0: 20, y0: 200, x1: 140, y1: 202});
        expect(plan.textBlocks.find(b => b.id === 6)?.bbox).toEqual({x0: 20, y0: 236, x1: 140, y1: 268});
        // id 7 flush between TopFlush(y1=199) and BotFlush(y0=225) stays unchanged.
        expect(plan.textBlocks.find(b => b.id === 7)?.bbox).toEqual({x0: 600, y0: 200, x1: 760, y1: 224});
        // id 13 already has height 32 >= capHeight(24) + 2*pad(4) -> not double-expanded.
        expect(plan.textBlocks.find(b => b.id === 13)?.bbox).toEqual({x0: 200, y0: 260, x1: 420, y1: 292});
    });

    it('normalizes CJK-Latin optical spacing, expands verified flat margins below 9px, and fails fast on patch encoding errors', async () => {
        expect(normalizeCjkLatinOpticalSpacing('')).toBe('');
        expect(normalizeCjkLatinOpticalSpacing('Pure Latin 123')).toBe('Pure Latin 123');
        expect(normalizeCjkLatinOpticalSpacing('中文API接口')).toBe('中文 API 接口');
        expect(normalizeCjkLatinOpticalSpacing('2026年版本v2.0发布')).toBe('2026 年版本 v2.0 发布');
        expect(normalizeCjkLatinOpticalSpacing('中文  API  接口 2026  年')).toBe('中文 API 接口 2026 年');
        expect(normalizeCjkLatinOpticalSpacing('Hello 。Next')).toBe('Hello 。Next');

        const mock = createMockMeasureContext();
        // Solid block shrunk below MIN_LEGIBLE_FONT_SIZE=9 inside a flat matching vectorEraseRect expands safely within sibling bounds.
        const expandablePlan = await buildImageRenderPlan({
            layout: {
                width: 400,
                height: 200,
                isOpaquePage: true,
                lines: [],
                paragraphs: [
                    makeParagraph({id: 1, text: 'Compact note', bbox: {x0: 60, y0: 60, x1: 110, y1: 72}, baselinePitch: 0, capHeight: 10}),
                    makeParagraph({id: 2, text: 'Top', bbox: {x0: 60, y0: 30, x1: 110, y1: 49}, baselinePitch: 0, capHeight: 10}),
                    makeParagraph({id: 3, text: 'Bottom', bbox: {x0: 60, y0: 85, x1: 110, y1: 104}, baselinePitch: 0, capHeight: 10}),
                    makeParagraph({id: 4, text: 'Left', bbox: {x0: 10, y0: 60, x1: 49, y1: 72}, baselinePitch: 0, capHeight: 10}),
                    makeParagraph({id: 5, text: 'Right', bbox: {x0: 121, y0: 60, x1: 170, y1: 72}, baselinePitch: 0, capHeight: 10}),
                    makeParagraph({id: 10, text: 'Overlap', bbox: {x0: 70, y0: 62, x1: 90, y1: 70}, baselinePitch: 0, capHeight: 8}),
                    makeParagraph({id: 6, text: 'NoFlatRect', bbox: {x0: 250, y0: 60, x1: 280, y1: 70}, baselinePitch: 0, capHeight: 8}),
                    makeParagraph({id: 7, text: 'TightFlat', bbox: {x0: 320, y0: 60, x1: 340, y1: 70}, baselinePitch: 0, capHeight: 8}),
                    makeParagraph({id: 8, text: 'StillTiny', bbox: {x0: 250, y0: 130, x1: 270, y1: 140}, baselinePitch: 0, capHeight: 8}),
                    makeParagraph({id: 9, text: 'WrongBg', bbox: {x0: 60, y0: 130, x1: 90, y1: 140}, baselinePitch: 0, capHeight: 8, primaryBg: [20, 20, 20], inkColor: [255, 255, 255]}),
                ],
                columns: [],
            },
            repair: {
                vectorEraseRects: [
                    {x: 20, y: 40, width: 140, height: 56, fill: [255, 255, 255]},
                    {x: 320, y: 60, width: 20, height: 10, fill: [255, 255, 255]},
                    {x: 249, y: 129, width: 22, height: 12, fill: [255, 255, 255]},
                    {x: 40, y: 120, width: 90, height: 40, fill: [255, 255, 255]},
                ],
                texturedBoxes: [],
            },
            translations: [
                '使用API接口说明文档内容很长需要扩展',
                '上', '下', '左', '右', '重叠',
                '没有平坦底色的超长译文内容',
                '没有余量的超长译文内容',
                '依然过小无法达到九像素的超长译文内容',
                '背景色不匹配的超长译文内容',
            ],
            measureCtx: mock.ctx,
        });
        expect(expandablePlan.mode).toBe('vector-overlay');
        expect(expandablePlan.texturePatches).toEqual([]);
        const expanded = expandablePlan.textBlocks.find(b => b.id === 1)!;
        expect(expanded.text).toBe('使用 API 接口说明文档内容很长需要扩展');
        expect(expanded.bbox).toEqual({x0: 50, y0: 50, x1: 120, y1: 84});
        expect(expanded.fontSize).toBeGreaterThanOrEqual(4);
        // No flat rect, exact-size flat rect, and wrong-bg rect keep their original bbox.
        expect(expandablePlan.textBlocks.find(b => b.id === 6)?.bbox).toEqual({x0: 250, y0: 60, x1: 280, y1: 70});
        expect(expandablePlan.textBlocks.find(b => b.id === 7)?.bbox).toEqual({x0: 320, y0: 60, x1: 340, y1: 70});
        expect(expandablePlan.textBlocks.find(b => b.id === 9)?.bbox).toEqual({x0: 60, y0: 130, x1: 90, y1: 140});

        // Unexpanded vs expanded that cannot grow fontSize keeps original box.
        const noGain = await buildImageRenderPlan({
            layout: {
                width: 200,
                height: 200,
                isOpaquePage: true,
                lines: [],
                paragraphs: [makeParagraph({id: 1, text: 'Tiny', bbox: {x0: 20, y0: 20, x1: 24, y1: 26}, baselinePitch: 0, capHeight: 6})],
                columns: [],
            },
            repair: {vectorEraseRects: [{x: 19, y: 19, width: 6, height: 8, fill: [255, 255, 255]}]},
            translations: ['字字字字字字字字字字字字字字字字字字字字'],
            measureCtx: mock.ctx,
        });
        expect(noGain.textBlocks[0].bbox).toEqual({x0: 20, y0: 20, x1: 24, y1: 26});
        expect(noGain.textBlocks[0].fontSize).toBe(4);

        // Parallel encoder fails fast: rejection prevents queuing later patches beyond the in-flight concurrency window.
        let started = 0;
        const failPorts: ImageIoPorts = {
            createCanvas: (width, height) => {
                started += 1;
                const callIdx = started;
                return {
                    width,
                    height,
                    getContext: () => ({drawImage: vi.fn()}),
                    convertToBlob: async () => {
                        if (callIdx === 1) throw new Error('patch boom');
                        await new Promise(resolve => setTimeout(resolve, 15));
                        return new Blob([new Uint8Array([1])], {type: 'image/png'});
                    },
                } as unknown as ImageCanvasLike;
            },
        };
        const manyBoxes = Array.from({length: 12}, (_, i) => ({x0: i * 10, y0: 0, x1: i * 10 + 8, y1: 8}));
        await expect(buildImageRenderPlan({
            layout: {width: 200, height: 100, isOpaquePage: true, lines: [], paragraphs: [], columns: []},
            repair: {texturedBoxes: manyBoxes},
            translations: [],
            repairedSource: {} as ImageBitmap,
            ioPorts: failPorts,
        })).rejects.toThrow('patch boom');
        expect(started).toBeLessThan(manyBoxes.length);
    });
});
