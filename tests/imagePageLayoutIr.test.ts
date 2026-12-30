import {describe, expect, it} from 'vitest';
import type {ImageBox, ImageRgb, LayoutColumn, LayoutParagraph, LineGlyphMetrics} from '../src/features/image-translation/core/sceneIr';
import {
    analyzePageGlyphs,
    decomposeLineGlyphs,
    distanceToBackgroundModel,
    distToBgSegment,
    getRgbContrast,
    getRgbLuminance,
    maxRgbDiff,
} from '../src/features/image-translation/layout/pageGlyphDecomposition';
import {
    analyzePageLayoutIR,
    snapNormalizedBoxesToInk,
    splitMultiLineParagraphBox,
} from '../src/features/image-translation/layout/pageLayoutTree';
import {inferPageAlignments} from '../src/features/image-translation/layout/pageAlignment';

interface Canvas {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8ClampedArray;
}

const WHITE: ImageRgb = [255, 255, 255];
const BLACK: ImageRgb = [15, 18, 24];
const BLUE_HL: ImageRgb = [196, 216, 246];
const BLUE_AA: ImageRgb = [238, 247, 254];
const YELLOW_HL: ImageRgb = [252, 252, 8];
const YELLOW_AA: ImageRgb = [254, 254, 180];

function makeCanvas(width: number, height: number, bg: ImageRgb = WHITE, alpha = 255): Canvas {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
        const o = i * 4;
        data[o] = bg[0];
        data[o + 1] = bg[1];
        data[o + 2] = bg[2];
        data[o + 3] = alpha;
    }
    return {width, height, data};
}

function setPx(canvas: Canvas, x: number, y: number, rgb: ImageRgb, alpha = 255): void {
    if (x < 0 || x >= canvas.width || y < 0 || y >= canvas.height) return;
    const o = (y * canvas.width + x) * 4;
    canvas.data[o] = rgb[0];
    canvas.data[o + 1] = rgb[1];
    canvas.data[o + 2] = rgb[2];
    canvas.data[o + 3] = alpha;
}

function fillRect(canvas: Canvas, x0: number, y0: number, x1: number, y1: number, rgb: ImageRgb, alpha = 255): void {
    for (let y = Math.max(0, y0); y < Math.min(canvas.height, y1); y += 1) {
        for (let x = Math.max(0, x0); x < Math.min(canvas.width, x1); x += 1) {
            setPx(canvas, x, y, rgb, alpha);
        }
    }
}

/** 在给定区域绘制等间距竖向笔画，模拟可调节粗细/衬线/等宽特征的合成文字行。 */
function drawSyntheticLine(
    canvas: Canvas,
    x0: number,
    y0: number,
    count: number,
    options: {
        height?: number;
        stemW?: number;
        pitch?: number;
        color?: ImageRgb;
        serif?: boolean;
        variableGap?: boolean;
        descenderAt?: number[];
        descenderDepth?: number;
    } = {},
): void {
    const h = options.height ?? 20;
    const sw = options.stemW ?? 2;
    const pitch = options.pitch ?? 10;
    const color = options.color ?? BLACK;
    const xY0 = y0;
    const xY1 = y0 + h;
    let x = x0;
    for (let i = 0; i < count; i += 1) {
        fillRect(canvas, x, xY0, x + sw, xY1, color);
        if (options.serif) {
            fillRect(canvas, x - 1, xY1 - 2, x + sw + 1, xY1, color);
        }
        if (options.descenderAt?.includes(i)) {
            fillRect(canvas, x, xY1, x + sw, xY1 + (options.descenderDepth ?? 6), color);
        }
        const extra = options.variableGap && i % 2 === 1 ? 5 : 0;
        x += pitch + extra;
    }
}

function makeBox(x0: number, y0: number, x1: number, y1: number): ImageBox {
    return {x0, y0, x1, y1};
}

function makeParagraph(id: number, bbox: ImageBox, overrides: Partial<LayoutParagraph> = {}): LayoutParagraph {
    return {
        id,
        text: `p${id}`,
        bbox,
        rawBox: bbox,
        lineIds: [id],
        sourceBoxes: [bbox],
        primaryBg: WHITE,
        inkColor: BLACK,
        xHeight: 16,
        capHeight: 20,
        baselinePitch: 0,
        fontWeight: 400,
        fontStyle: 'sans',
        align: 'left',
        columnId: 0,
        ...overrides,
    };
}

function makeLineMetric(id: number, tightBox: ImageBox, overrides: Partial<LineGlyphMetrics> = {}): LineGlyphMetrics {
    return {
        id,
        text: `l${id}`,
        rawBox: tightBox,
        tightBox,
        xHeight: 16,
        capBand: [tightBox.y0, tightBox.y1],
        baselineY: tightBox.y1,
        primaryBg: WHITE,
        inkColor: BLACK,
        fontWeight: 400,
        fontStyle: 'sans',
        strokeMaskBox: tightBox,
        ...overrides,
    };
}

describe('pageGlyphDecomposition color and background primitives', () => {
    it('computes luminance, contrast, maxRgbDiff, and segment distance across all channel branches', () => {
        expect(getRgbLuminance(-10, 0, 5)).toBeCloseTo(getRgbLuminance(0, 0, 5), 8);
        expect(getRgbLuminance(300, 128, 255)).toBeCloseTo(getRgbLuminance(255, 128, 255), 8);
        expect(getRgbLuminance(10, 10, 10)).toBeLessThan(getRgbLuminance(200, 200, 200));

        expect(getRgbContrast([255, 255, 255], [0, 0, 0])).toBeCloseTo(21, 1);
        expect(getRgbContrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 1);

        expect(maxRgbDiff([90, 10, 10], [10, 20, 30])).toBe(80);
        expect(maxRgbDiff([10, 90, 10], [20, 10, 30])).toBe(80);
        expect(maxRgbDiff([10, 10, 90], [20, 30, 10])).toBe(80);
        expect(maxRgbDiff([10, 20, 30], [100, 20, 30])).toBe(90);
        expect(maxRgbDiff([20, 10, 30], [20, 100, 30])).toBe(90);
        expect(maxRgbDiff([20, 30, 10], [20, 30, 100])).toBe(90);

        const dr = BLUE_HL[0] - WHITE[0];
        const dg = BLUE_HL[1] - WHITE[1];
        const db = BLUE_HL[2] - WHITE[2];
        const invLenSq = 1 / (dr * dr + dg * dg + db * db);
        // t 夹紧在 0、中间及 1 三个区间，覆盖正负误差与三通道最大值分支。
        expect(distToBgSegment(255, 255, 255, 255, 255, 255, dr, dg, db, invLenSq)).toBe(0);
        expect(distToBgSegment(BLUE_AA[0], BLUE_AA[1], BLUE_AA[2], 255, 255, 255, dr, dg, db, invLenSq)).toBeLessThan(12);
        expect(distToBgSegment(0, 255, 255, 255, 255, 255, dr, dg, db, invLenSq)).toBeGreaterThan(100);
        expect(distToBgSegment(255, 100, 255, 255, 255, 255, dr, dg, db, invLenSq)).toBeGreaterThan(100);
        expect(distToBgSegment(255, 255, 100, 255, 255, 255, dr, dg, db, invLenSq)).toBeGreaterThan(100);
        expect(distToBgSegment(255, 255, 255, 200, 200, 200, -50, -50, -50, 1 / 7500)).toBe(55);
        expect(distToBgSegment(100, 100, 100, 200, 200, 200, -50, -50, -50, 1 / 7500)).toBe(50);

        expect(distanceToBackgroundModel(250, 200, 200, [200, 200, 200])).toBe(50);
        expect(distanceToBackgroundModel(150, 200, 200, [200, 200, 200])).toBe(50);
        expect(distanceToBackgroundModel(200, 240, 200, [200, 200, 200])).toBe(40);
        expect(distanceToBackgroundModel(200, 160, 200, [200, 200, 200])).toBe(40);
        expect(distanceToBackgroundModel(200, 200, 230, [200, 200, 200])).toBe(30);
        expect(distanceToBackgroundModel(200, 200, 170, [200, 200, 200])).toBe(30);
        expect(distanceToBackgroundModel(200, 200, 200, [200, 200, 200], [200, 200, 200])).toBe(0);
        expect(distanceToBackgroundModel(225, 235, 250, WHITE, BLUE_HL)).toBeLessThan(12);
    });

    it('handles empty input, transparency, large ROIs, bin-boundary clustering, and blank boxes', () => {
        const emptyCanvas = makeCanvas(64, 64);
        expect(analyzePageGlyphs(emptyCanvas.data, 64, 64, [])).toEqual({lines: [], isOpaquePage: true});
        expect(analyzePageGlyphs(emptyCanvas.data, 64, 64, [], {isOpaquePage: false}).isOpaquePage).toBe(false);

        const transCanvas = makeCanvas(64, 40, WHITE, 0);
        const transResult = analyzePageGlyphs(transCanvas.data, 64, 40, [{text: '', bbox: makeBox(8, 8, 56, 32)}]);
        expect(transResult.isOpaquePage).toBe(false);
        expect(transResult.lines[0].primaryBg).toEqual(WHITE);
        expect(transResult.lines[0].inkColor).toEqual([0, 0, 0]);
        expect(transResult.lines[0].strokeMask).toBeInstanceOf(Uint8Array);

        // 混合半透明与完全透明像素，且显式覆写 isOpaquePage。
        const mixCanvas = makeCanvas(80, 48, [239, 239, 239], 255);
        fillRect(mixCanvas, 0, 0, 20, 48, [240, 240, 240], 255);
        fillRect(mixCanvas, 20, 0, 24, 48, [255, 0, 0], 100);
        // 加入色差超过 12 的邻桶噪声，验证 mergeBinCluster 过滤不相似邻桶。
        fillRect(mixCanvas, 24, 0, 28, 48, [224, 224, 224], 255);
        drawSyntheticLine(mixCanvas, 32, 12, 4, {height: 18, color: [160, 160, 160]});
        const mixed = analyzePageGlyphs(
            mixCanvas.data,
            80,
            48,
            [{
                text: 'gray',
                bbox: makeBox(30, 10, 74, 34),
                preserveSource: true,
                vertical: true,
                quarterTurn: true,
                guardOnly: true,
                numericUncertain: true,
            }],
            {isOpaquePage: true, includeStrokeMasks: false},
        );
        expect(mixed.isOpaquePage).toBe(true);
        const line = mixed.lines[0];
        expect(line.strokeMask).toBeUndefined();
        expect(line.preserveSource).toBe(true);
        expect(line.vertical).toBe(true);
        expect(line.quarterTurn).toBe(true);
        expect(line.guardOnly).toBe(true);
        expect(line.numericUncertain).toBe(true);
        expect(line.inkColor[0]).toBeLessThan(200);

        // 大尺寸 ROI（> 65,536 px）不得被静默跳过；同时覆盖 stepX=4/stepY=2 与全 0/255 桶边界。
        const bigCanvas = makeCanvas(400, 200, [0, 0, 0]);
        drawSyntheticLine(bigCanvas, 20, 40, 25, {height: 44, stemW: 3, pitch: 14, color: [255, 255, 255]});
        const big = decomposeLineGlyphs(bigCanvas.data, 400, 200, {
            text: 'big',
            bbox: makeBox(16, 36, 390, 180),
        });
        expect(big.primaryBg).toEqual([0, 0, 0]);
        expect(big.inkColor).toEqual([255, 255, 255]);
        expect(big.tightBox.y1 - big.tightBox.y0).toBeLessThan(80);
    });

    it('expands tightBox along 8-connected ink in all four directions and stops on gaps', () => {
        const canvas = makeCanvas(160, 100, WHITE);
        drawSyntheticLine(canvas, 30, 30, 8, {height: 24, stemW: 2, pitch: 10, descenderAt: [2, 5], descenderDepth: 7});
        // 顶部斜向 8 邻接伸出像素与左侧/右侧斜向伸出像素。
        setPx(canvas, 29, 34, BLACK);
        setPx(canvas, 28, 33, BLACK);
        setPx(canvas, 29, 35, BLACK);
        setPx(canvas, 102, 40, BLACK);
        setPx(canvas, 103, 41, BLACK);
        setPx(canvas, 104, 40, BLACK);
        setPx(canvas, 31, 33, BLACK);
        setPx(canvas, 32, 32, BLACK);
        setPx(canvas, 31, 31, BLACK);
        // 与原框不连通的孤立噪点不得被横向吸入 tightBox。
        setPx(canvas, 24, 42, BLACK);
        setPx(canvas, 110, 42, BLACK);
        // 下方不连通墨迹不得被纵向扩张吸入。
        fillRect(canvas, 40, 68, 60, 72, BLACK);

        const metrics = decomposeLineGlyphs(canvas.data, 160, 100, {
            text: 'clipped',
            bbox: makeBox(30, 35, 102, 54),
        });
        expect(metrics.tightBox.y0).toBeLessThanOrEqual(31);
        expect(metrics.tightBox.y1).toBe(61);
        expect(metrics.tightBox.x0).toBe(28);
        expect(metrics.tightBox.x1).toBeGreaterThanOrEqual(105);
        expect(metrics.tightBox.x0).toBeGreaterThan(24);
        expect(metrics.tightBox.x1).toBeLessThan(110);
        expect(metrics.strokeMask!.length).toBe(
            (metrics.strokeMaskBox.x1 - metrics.strokeMaskBox.x0) * (metrics.strokeMaskBox.y1 - metrics.strokeMaskBox.y0),
        );

        // 仅触发左侧/右侧垂直中线连接（不走斜向）与顶部/底部直接连接。
        const diagCanvas = makeCanvas(120, 80, WHITE);
        fillRect(diagCanvas, 30, 20, 70, 40, BLACK);
        // 上缘仅斜向右连接，下缘仅斜向左连接，验证 8 邻域全分支。
        fillRect(diagCanvas, 20, 10, 90, 50, WHITE);
        fillRect(diagCanvas, 32, 22, 68, 38, BLACK);
        setPx(diagCanvas, 31, 21, BLACK);
        setPx(diagCanvas, 68, 38, BLACK);
        const diag = decomposeLineGlyphs(diagCanvas.data, 120, 80, {
            text: 'diag',
            bbox: makeBox(32, 22, 68, 38),
        });
        expect(diag.tightBox.y0).toBe(21);
        expect(diag.tightBox.y1).toBe(39);

        // 上缘右侧斜连 + 左缘上斜连 + 右缘上斜连 + 下缘无连接停止。
        const diag2 = makeCanvas(120, 80, WHITE);
        fillRect(diag2, 40, 25, 60, 35, BLACK);
        setPx(diag2, 40, 25, WHITE);
        setPx(diag2, 59, 34, WHITE);
        setPx(diag2, 40, 24, BLACK);
        setPx(diag2, 39, 26, BLACK);
        setPx(diag2, 60, 26, BLACK);
        setPx(diag2, 40, 36, BLACK);
        setPx(diag2, 40, 37, WHITE);
        const resDiag2 = decomposeLineGlyphs(diag2.data, 120, 80, {
            text: 'diag2',
            bbox: makeBox(40, 25, 60, 35),
        });
        expect(resDiag2.tightBox.y0).toBeLessThanOrEqual(24);
        expect(resDiag2.tightBox.x0).toBeLessThanOrEqual(39);
        expect(resDiag2.tightBox.x1).toBeGreaterThanOrEqual(61);
        expect(resDiag2.tightBox.y1).toBe(35);

        // 零墨迹框触发 tx1 <= tx0 / capY1 <= capY0 回退路径。
        const blank = decomposeLineGlyphs(makeCanvas(60, 40).data, 60, 40, {
            text: '',
            bbox: makeBox(10, 10, 50, 30),
        });
        expect(blank.tightBox).toEqual(makeBox(10, 10, 50, 30));
        expect(blank.inkColor).toEqual([0, 0, 0]);
        expect(blank.fontWeight).toBe(400);
        expect(blank.fontStyle).toBe('sans');

        // 仅有 1px 单点墨迹使 rowInk < 2，但触发上下邻接边界退出。
        const dotCanvas = makeCanvas(60, 40, WHITE);
        setPx(dotCanvas, 20, 20, BLACK);
        setPx(dotCanvas, 20, 21, BLACK);
        const dot = decomposeLineGlyphs(dotCanvas.data, 60, 40, {
            text: '.',
            bbox: makeBox(18, 18, 24, 24),
        });
        expect(dot.tightBox.x1).toBeGreaterThan(dot.tightBox.x0);
    });

    it('covers left/right/up/down neighbor clamping in analyzePageGlyphs', () => {
        const canvas = makeCanvas(240, 140, WHITE);
        drawSyntheticLine(canvas, 80, 10, 6, {height: 18});
        drawSyntheticLine(canvas, 80, 45, 6, {height: 18});
        drawSyntheticLine(canvas, 10, 45, 4, {height: 18});
        drawSyntheticLine(canvas, 165, 45, 4, {height: 18});
        drawSyntheticLine(canvas, 80, 82, 6, {height: 18});
        drawSyntheticLine(canvas, 180, 110, 3, {height: 16});

        const res = analyzePageGlyphs(canvas.data, 240, 140, [
            {text: 'top', bbox: makeBox(80, 10, 140, 28)},
            {text: 'mid', bbox: makeBox(80, 45, 140, 63)},
            {text: 'left', bbox: makeBox(10, 45, 50, 63)},
            {text: 'right', bbox: makeBox(165, 45, 210, 63)},
            {text: 'bot', bbox: makeBox(80, 82, 140, 100)},
            {text: 'far', bbox: makeBox(180, 110, 215, 126)},
        ]);
        expect(res.lines).toHaveLength(6);
        expect(res.lines.map(l => l.id)).toEqual([0, 1, 2, 3, 4, 5]);
    });

    it('clamps partially out-of-bounds bboxes and returns safe empty fallback for fully out-of-bounds or degenerate bboxes', () => {
        const canvas = makeCanvas(100, 60, WHITE);
        drawSyntheticLine(canvas, 4, 8, 5, {height: 16});

        const farRight = decomposeLineGlyphs(canvas.data, 100, 60, {
            text: 'oob-right',
            bbox: makeBox(500, 10, 600, 30),
        });
        expect(farRight.rawBox).toEqual(makeBox(500, 10, 600, 30));
        expect(farRight.tightBox).toEqual(makeBox(100, 10, 100, 30));
        expect(farRight.xHeight).toBe(0);
        expect(farRight.strokeMask).toBeInstanceOf(Uint8Array);
        expect(farRight.strokeMask?.length).toBe(0);

        const farNeg = decomposeLineGlyphs(
            canvas.data,
            100,
            60,
            {text: 'oob-left', bbox: makeBox(-80, -20, -10, -5), preserveSource: true},
            {includeStrokeMasks: false},
            3,
        );
        expect(farNeg.id).toBe(3);
        expect(farNeg.preserveSource).toBe(true);
        expect(farNeg.strokeMask).toBeUndefined();
        expect(farNeg.tightBox).toEqual(makeBox(0, 0, 0, 0));

        const inverted = decomposeLineGlyphs(canvas.data, 100, 60, {
            text: 'inv',
            bbox: makeBox(40, 10, 20, 30),
        });
        expect(inverted.xHeight).toBe(0);

        const emptyDim = decomposeLineGlyphs(canvas.data, 0, 0, {
            text: 'empty-canvas',
            bbox: makeBox(0, 0, 10, 10),
        });
        expect(emptyDim.tightBox).toEqual(makeBox(0, 0, 0, 0));

        const partial = decomposeLineGlyphs(canvas.data, 100, 60, {
            text: 'partial',
            bbox: makeBox(-12, -4, 60, 28),
        });
        expect(partial.tightBox.x0).toBeGreaterThanOrEqual(0);
        expect(partial.tightBox.y0).toBeGreaterThanOrEqual(0);
        expect(partial.xHeight).toBeGreaterThan(0);

        const page = analyzePageGlyphs(canvas.data, 100, 60, [
            {text: 'valid', bbox: makeBox(-6, 6, 56, 26)},
            {text: 'oob', bbox: makeBox(120, 6, 180, 26)},
        ]);
        expect(page.lines).toHaveLength(2);
        expect(page.lines[0].xHeight).toBeGreaterThan(0);
        expect(page.lines[1].xHeight).toBe(0);
        expect(page.lines[1].strokeMask?.length).toBe(0);
    });

    it('classifies fontWeight (400/600/700) and fontStyle (mono/serif/sans) purely from diffBuf', () => {
        // 1. Regular 400 (thin stems) + trailing run touching right edge + mono uniform pitch.
        const monoCanvas = makeCanvas(260, 80, WHITE);
        drawSyntheticLine(monoCanvas, 20, 16, 10, {height: 32, stemW: 2, pitch: 18, color: BLACK});
        // 拉宽一个空格制造 > 1.45 * medianPitch 过滤分支。
        drawSyntheticLine(monoCanvas, 222, 16, 1, {height: 32, stemW: 2, pitch: 18, color: BLACK});
        const mono = decomposeLineGlyphs(monoCanvas.data, 260, 80, {
            text: 'monospace',
            bbox: makeBox(20, 16, 224, 48),
        });
        expect(mono.fontWeight).toBe(400);
        expect(mono.fontStyle).toBe('mono');

        // 2. Semibold 600 (ratio ~ 0.13) with variable spacing -> sans.
        const semiCanvas = makeCanvas(300, 80, WHITE);
        drawSyntheticLine(semiCanvas, 20, 16, 10, {height: 38, stemW: 5, pitch: 16, variableGap: true});
        const semi = decomposeLineGlyphs(semiCanvas.data, 300, 80, {
            text: 'semibold',
            bbox: makeBox(20, 16, 240, 54),
        });
        expect(semi.fontWeight).toBe(600);
        expect(semi.fontStyle).toBe('sans');

        // 3. Bold 700 (ratio >= 0.152) with bilateral baseline serifs -> serif.
        const boldSerifCanvas = makeCanvas(320, 90, WHITE);
        drawSyntheticLine(boldSerifCanvas, 20, 16, 10, {height: 38, stemW: 6, pitch: 20, serif: true, variableGap: true});
        const boldSerif = decomposeLineGlyphs(boldSerifCanvas.data, 320, 90, {
            text: 'serifbold',
            bbox: makeBox(20, 16, 280, 54),
        });
        expect(boldSerif.fontWeight).toBe(700);
        expect(boldSerif.fontStyle).toBe('serif');

        // 4. Short height (< 12) skips serif and weight (< 16) -> 400 sans.
        const tinyCanvas = makeCanvas(120, 40, WHITE);
        drawSyntheticLine(tinyCanvas, 10, 12, 8, {height: 10, stemW: 1, pitch: 8, variableGap: true});
        const tiny = decomposeLineGlyphs(tinyCanvas.data, 120, 40, {
            text: 'tiny',
            bbox: makeBox(10, 12, 90, 22),
        });
        expect(tiny.fontWeight).toBe(400);
        expect(tiny.fontStyle).toBe('sans');

        // 5. Few runs (< 24) and overly thick solid block (p50 > capH * 0.35) fall back to 400.
        const solidCanvas = makeCanvas(160, 80, WHITE);
        fillRect(solidCanvas, 20, 20, 120, 52, BLACK);
        const solid = decomposeLineGlyphs(solidCanvas.data, 160, 80, {
            text: 'block',
            bbox: makeBox(20, 20, 120, 52),
        });
        expect(solid.fontWeight).toBe(400);

        const thickRunsCanvas = makeCanvas(240, 80, WHITE);
        for (let i = 0; i < 4; i += 1) {
            fillRect(thickRunsCanvas, 20 + i * 48, 20, 20 + i * 48 + 20, 52, BLACK);
        }
        const thick = decomposeLineGlyphs(thickRunsCanvas.data, 240, 80, {
            text: 'thick',
            bbox: makeBox(20, 20, 220, 52),
        });
        expect(thick.fontWeight).toBe(400);

        // 6. High-pitch slot list with < 5 filtered pitches stays sans.
        const sparseSlotCanvas = makeCanvas(260, 60, WHITE);
        let sx = 10;
        for (const step of [12, 12, 12, 30, 40, 50]) {
            fillRect(sparseSlotCanvas, sx, 16, sx + 3, 40, BLACK);
            sx += step;
        }
        const sparse = decomposeLineGlyphs(sparseSlotCanvas.data, 260, 60, {
            text: 'sparse',
            bbox: makeBox(10, 16, 200, 40),
        });
        expect(sparse.fontStyle).toBe('sans');

        // 7. Vertical stems touching tx0/tx1 edge without bilateral flare stay sans.
        const edgeStemCanvas = makeCanvas(160, 60, WHITE);
        drawSyntheticLine(edgeStemCanvas, 20, 16, 4, {height: 22, stemW: 2, pitch: 18, variableGap: true});
        const edgeStem = decomposeLineGlyphs(edgeStemCanvas.data, 160, 60, {
            text: 'sans',
            bbox: makeBox(20, 16, 110, 38),
        });
        expect(edgeStem.fontStyle).toBe('sans');
    });

    it('separates hollow chromatic leading logo (BINANCE-style) and wide-gap solid badges without false splits', () => {
        const YELLOW_BRAND: ImageRgb = [240, 185, 11];
        const canvas = makeCanvas(400, 120, WHITE);
        // 空心黄色菱形图标 (x=20..80, y=10..70, h=60, w=60, fill < 0.45)。
        for (let dy = -30; dy <= 30; dy += 1) {
            const half = 30 - Math.abs(dy);
            const y = 40 + dy;
            for (let t = 0; t < 4; t += 1) {
                setPx(canvas, 50 - half + t, y, YELLOW_BRAND);
                setPx(canvas, 50 + half - t, y, YELLOW_BRAND);
            }
        }
        // 12px 空白后绘制同样高饱和黄色的正文 (h=36, 绝不依赖正文无彩色！)。
        drawSyntheticLine(canvas, 92, 22, 10, {height: 36, stemW: 4, pitch: 18, color: YELLOW_BRAND, variableGap: true});
        const logo = decomposeLineGlyphs(canvas.data, 400, 120, {
            text: 'BINANCE',
            bbox: makeBox(18, 8, 300, 74),
        });
        expect(logo.isLogoOrIcon).toBe(true);
        expect(logo.iconSplitBox).toBeDefined();
        expect(logo.textStartX).toBeGreaterThanOrEqual(90);
        expect(logo.tightBox.x0).toBe(logo.textStartX);
        expect(logo.xHeight).toBe(36);

        // 同高实心徽标 + 宽间隙触发 wideGapBadge 分离。
        const badgeCanvas = makeCanvas(280, 80, WHITE);
        fillRect(badgeCanvas, 20, 20, 44, 44, [20, 100, 220]);
        drawSyntheticLine(badgeCanvas, 66, 20, 8, {height: 24, stemW: 2, pitch: 12});
        const badge = decomposeLineGlyphs(badgeCanvas.data, 280, 80, {
            text: 'Label',
            bbox: makeBox(20, 20, 180, 44),
        });
        expect(badge.isLogoOrIcon).toBe(true);
        expect(badge.iconSplitBox).toEqual(makeBox(20, 20, 44, 44));

        // 窄框、单组件、窄竖字母 I、短正文与正常间距方字母 O 均不应误拆。
        expect(decomposeLineGlyphs(makeCanvas(40, 40).data, 40, 40, {text: 'x', bbox: makeBox(5, 5, 17, 25)}).isLogoOrIcon).toBeUndefined();

        const singleComp = makeCanvas(100, 50, WHITE);
        fillRect(singleComp, 10, 10, 60, 34, BLACK);
        expect(decomposeLineGlyphs(singleComp.data, 100, 50, {text: 'A', bbox: makeBox(10, 10, 60, 34)}).isLogoOrIcon).toBeUndefined();

        const narrowI = makeCanvas(160, 60, WHITE);
        fillRect(narrowI, 10, 14, 14, 38, BLACK);
        drawSyntheticLine(narrowI, 30, 14, 6, {height: 24, pitch: 12});
        expect(decomposeLineGlyphs(narrowI.data, 160, 60, {text: 'I am', bbox: makeBox(10, 14, 110, 38)}).isLogoOrIcon).toBeUndefined();

        const shortBody = makeCanvas(120, 60, WHITE);
        fillRect(shortBody, 10, 10, 30, 30, BLACK);
        fillRect(shortBody, 45, 22, 65, 28, BLACK);
        expect(decomposeLineGlyphs(shortBody.data, 120, 60, {text: 'short', bbox: makeBox(10, 10, 70, 30)}).isLogoOrIcon).toBeUndefined();

        const squareLetter = makeCanvas(200, 60, WHITE);
        fillRect(squareLetter, 10, 14, 30, 34, BLACK);
        drawSyntheticLine(squareLetter, 35, 14, 6, {height: 20, pitch: 12});
        expect(decomposeLineGlyphs(squareLetter.data, 200, 60, {text: 'O word', bbox: makeBox(10, 14, 120, 34)}).isLogoOrIcon).toBeUndefined();
    });
});

describe('pageLayoutTree stitching, dividers, XY-Cut, grouping, and perturbation invariance', () => {
    it('handles empty page and empty normalized snap input', () => {
        const canvas = makeCanvas(100, 100);
        expect(analyzePageLayoutIR(canvas.data, 100, 100, [])).toEqual({
            width: 100,
            height: 100,
            isOpaquePage: true,
            lines: [],
            paragraphs: [],
            columns: [],
            articleLayout: {
                isArticle: false,
                dominantColumnId: -1,
                columnLeftX: 0,
                columnRightX: 0,
                bodyParagraphIds: [],
                bodyXHeight: 0,
                bodyBaselinePitch: 0,
            },
        });
        expect(snapNormalizedBoxesToInk(canvas.data, 100, 100, [])).toEqual([]);
    });

    it('stitches AI + Model despite 1px AA stem at x=120, splits on real vertical rule, and ignores noisy/edge gaps', () => {
        const canvas = makeCanvas(420, 120, WHITE);
        // 左侧 "AI" (x=20..60, y=30..62)
        drawSyntheticLine(canvas, 20, 30, 4, {height: 32, stemW: 3, pitch: 10});
        // 右侧 "Model" (x=80..220, y=30..62)，在 x=79 绘制 1px 抗锯齿边缘模拟粗体 M。
        fillRect(canvas, 79, 30, 80, 62, [232, 232, 232]);
        drawSyntheticLine(canvas, 80, 30, 10, {height: 32, stemW: 3, pitch: 12});

        const stitchedIr = analyzePageLayoutIR(canvas.data, 420, 120, [
            {text: 'AI', bbox: makeBox(20, 30, 60, 62)},
            {text: 'Model Company', bbox: makeBox(80, 30, 210, 62)},
            {text: 'Keep', bbox: makeBox(220, 30, 260, 62), preserveSource: true},
            {text: 'Vert', bbox: makeBox(270, 30, 310, 62), vertical: true},
            {text: 'Guard', bbox: makeBox(320, 30, 360, 62), guardOnly: true},
        ]);
        const stitchedPara = stitchedIr.paragraphs.find(p => p.text.includes('AI'));
        expect(stitchedPara?.text).toBe('AI Model Company');
        expect(stitchedPara?.lineIds).toEqual([0, 1]);

        // 紧窄间隙 (<5px) 跳过竖线扫描直接拼接。
        const tightGap = makeCanvas(240, 80, WHITE);
        drawSyntheticLine(tightGap, 20, 20, 4, {height: 24, stemW: 2, pitch: 10});
        drawSyntheticLine(tightGap, 56, 20, 6, {height: 24, stemW: 2, pitch: 10});
        const tightGapIr = analyzePageLayoutIR(tightGap.data, 240, 80, [
            {text: 'One', bbox: makeBox(20, 20, 52, 44)},
            {text: 'Two', bbox: makeBox(56, 20, 118, 44)},
        ]);
        expect(tightGapIr.paragraphs[0].text).toBe('One Two');

        // 真实竖向分隔线（距两侧墨迹净空 >=2px，纵跨 >1.3× 行高，颜色一致）必须阻断拼接。
        const ruleCanvas = makeCanvas(280, 120, WHITE);
        drawSyntheticLine(ruleCanvas, 20, 40, 4, {height: 24, stemW: 2, pitch: 10});
        drawSyntheticLine(ruleCanvas, 74, 40, 6, {height: 24, stemW: 2, pitch: 10});
        fillRect(ruleCanvas, 62, 20, 64, 84, [120, 120, 120]);
        const ruleIr = analyzePageLayoutIR(ruleCanvas.data, 280, 120, [
            {text: 'Left', bbox: makeBox(20, 40, 56, 64)},
            {text: 'Right', bbox: makeBox(74, 40, 136, 64)},
        ]);
        expect(ruleIr.paragraphs.filter(p => p.text === 'Left' || p.text === 'Right')).toHaveLength(2);

        // 间隙存在不一致噪点（红/蓝交替）不视为分隔线，允许正常拼接。
        const noiseCanvas = makeCanvas(260, 100, WHITE);
        drawSyntheticLine(noiseCanvas, 20, 30, 4, {height: 24, stemW: 2, pitch: 10});
        drawSyntheticLine(noiseCanvas, 72, 30, 6, {height: 24, stemW: 2, pitch: 10});
        for (let y = 12; y < 74; y += 1) {
            setPx(noiseCanvas, 60, y, y % 2 === 0 ? [200, 30, 30] : [30, 30, 200]);
        }
        const noiseIr = analyzePageLayoutIR(noiseCanvas.data, 260, 100, [
            {text: 'A', bbox: makeBox(20, 30, 54, 54)},
            {text: 'B', bbox: makeBox(72, 30, 134, 54)},
        ]);
        expect(noiseIr.paragraphs[0].text).toBe('A B');

        // 贴近图像上下边缘（可用纵跨 <= 1.3× 行高）跳过竖线判定。
        const edgeCanvas = makeCanvas(240, 26, WHITE);
        drawSyntheticLine(edgeCanvas, 20, 2, 4, {height: 22, stemW: 2, pitch: 10});
        drawSyntheticLine(edgeCanvas, 72, 2, 6, {height: 22, stemW: 2, pitch: 10});
        fillRect(edgeCanvas, 62, 0, 64, 26, [100, 100, 100]);
        const edgeIr = analyzePageLayoutIR(edgeCanvas.data, 240, 26, [
            {text: 'E1', bbox: makeBox(20, 2, 54, 24)},
            {text: 'E2', bbox: makeBox(72, 2, 134, 24)},
        ]);
        expect(edgeIr.paragraphs[0].text).toBe('E1 E2');
    });

    it('is invariant to OCR shrink perturbations across blue/yellow highlight AA fringes, Services height delta, and p4_5->p4_6 dead zone', () => {
        const builds = [-2, 0, 2].map(shrink => {
            const canvas = makeCanvas(600, 420, WHITE);
            // Pair 2 风格蓝色高亮 + AA 顶边 [238,247,254]。
            fillRect(canvas, 20, 16, 400, 48, BLUE_HL);
            fillRect(canvas, 20, 15, 400, 16, BLUE_AA);
            fillRect(canvas, 20, 48, 400, 49, BLUE_AA);
            drawSyntheticLine(canvas, 30, 20, 26, {height: 20, stemW: 2, pitch: 12, descenderAt: [4, 10], descenderDepth: 5});
            fillRect(canvas, 20, 58, 300, 90, BLUE_HL);
            fillRect(canvas, 20, 57, 300, 58, BLUE_AA);
            drawSyntheticLine(canvas, 30, 62, 28, {height: 20, stemW: 2, pitch: 12});

            // Pair 3 风格黄色高亮 + 右侧白底 + Services 短末行。
            fillRect(canvas, 20, 138, 420, 174, YELLOW_HL);
            fillRect(canvas, 20, 137, 420, 138, YELLOW_AA);
            fillRect(canvas, 20, 174, 420, 175, YELLOW_AA);
            drawSyntheticLine(canvas, 30, 144, 34, {height: 20, stemW: 2, pitch: 12, descenderAt: [3, 9, 15], descenderDepth: 6});
            drawSyntheticLine(canvas, 30, 186, 34, {height: 20, stemW: 2, pitch: 12});
            drawSyntheticLine(canvas, 30, 228, 12, {height: 15, stemW: 2, pitch: 10}); // 无下伸短行，模拟 Services.

            // Pair 3 p4_5 -> p4_6 死区悖论：间隙顶部 1 个 AA 灰点 + 纯白内部走廊。
            drawSyntheticLine(canvas, 30, 290, 34, {height: 20, stemW: 2, pitch: 12});
            setPx(canvas, 120, 311, [243, 243, 243]);
            drawSyntheticLine(canvas, 30, 332, 34, {height: 20, stemW: 2, pitch: 12});

            const lines = [
                {text: 'Blue line one', bbox: makeBox(28, 20 + shrink, 440, 46 - shrink)},
                {text: 'Blue line two', bbox: makeBox(28, 62 + shrink, 440, 88 - shrink)},
                {text: 'Yellow highlighted intro', bbox: makeBox(28, 144 + shrink, 520, 171 - shrink)},
                {text: 'Following body line', bbox: makeBox(28, 186 + shrink, 520, 212 - shrink)},
                {text: 'Services.', bbox: makeBox(28, 228 + shrink, 160, 248 - shrink)},
                {text: 'Dead zone line A', bbox: makeBox(28, 290 + shrink, 520, 316 - shrink)},
                {text: 'Dead zone line B', bbox: makeBox(28, 332 + shrink, 520, 358 - shrink)},
            ];
            return analyzePageLayoutIR(canvas.data, 600, 420, lines);
        });

        const [loose, mid, tight] = builds;
        expect(loose.columns).toHaveLength(1);
        expect(loose.paragraphs).toHaveLength(3);
        expect(loose.paragraphs.map(p => p.lineIds)).toEqual([
            [0, 1],
            [2, 3, 4],
            [5, 6],
        ]);
        expect(loose.paragraphs[0].secondaryBg).toBeDefined();
        expect(loose.paragraphs[1].secondaryBg).toBeDefined();
        expect(mid.paragraphs.map(p => p.lineIds)).toEqual(loose.paragraphs.map(p => p.lineIds));
        expect(tight.paragraphs.map(p => p.lineIds)).toEqual(loose.paragraphs.map(p => p.lineIds));
        expect(tight.paragraphs.map(p => p.bbox)).toEqual(loose.paragraphs.map(p => p.bbox));
    });

    it('partitions stacked header plus 3-column grid without mis-splitting non-overlapping headings', () => {
        const canvas = makeCanvas(640, 320, WHITE);
        // 上下错位但无纵向交叠的标题行，必须保持在同一栏并按 Y 顺序排列。
        drawSyntheticLine(canvas, 240, 20, 10, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 30, 70, 10, {height: 20, pitch: 12});
        // 下方 3 列卡片（存在真实纵向交叠与 X 沟谷）。
        drawSyntheticLine(canvas, 30, 160, 8, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 240, 160, 8, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 450, 160, 8, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 30, 210, 8, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 240, 210, 8, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 450, 210, 8, {height: 20, pitch: 12});

        const ir = analyzePageLayoutIR(canvas.data, 640, 320, [
            {text: 'TERMS OF USE', bbox: makeBox(240, 20, 370, 44)},
            {text: 'Effective Date', bbox: makeBox(30, 70, 160, 94)},
            {text: 'Col 1A', bbox: makeBox(30, 160, 130, 184)},
            {text: 'Col 2A', bbox: makeBox(240, 160, 340, 184)},
            {text: 'Col 3A', bbox: makeBox(450, 160, 550, 184)},
            {text: 'Col 1B', bbox: makeBox(30, 210, 130, 234)},
            {text: 'Col 2B', bbox: makeBox(240, 210, 340, 234)},
            {text: 'Col 3B', bbox: makeBox(450, 210, 550, 234)},
        ]);
        expect(ir.columns.length).toBe(4);
        expect(ir.columns[0].paragraphIds.length).toBeGreaterThanOrEqual(2);
        expect(ir.paragraphs[0].text).toBe('TERMS OF USE');
        expect(ir.paragraphs[1].text).toBe('Effective Date');

        // 2 项纵向排列不触发 Y-cut；真实单栏 3 行无 X-gutter 也保持单栏。
        const single = makeCanvas(300, 180, WHITE);
        drawSyntheticLine(single, 30, 20, 10, {height: 20, pitch: 12});
        drawSyntheticLine(single, 30, 60, 10, {height: 20, pitch: 12});
        drawSyntheticLine(single, 30, 100, 10, {height: 20, pitch: 12});
        const singleIr = analyzePageLayoutIR(single.data, 300, 180, [
            {text: 'L1', bbox: makeBox(30, 20, 160, 44)},
            {text: 'L2', bbox: makeBox(30, 60, 160, 84)},
            {text: 'L3', bbox: makeBox(30, 100, 160, 124)},
        ]);
        expect(singleIr.columns).toHaveLength(1);
    });

    it('splits on real horizontal rules, respects paragraph vetoes, preserves style majority, and snaps Cloud Vision boxes', () => {
        const canvas = makeCanvas(400, 440, WHITE);
        // 1. 水平分隔线（一致深灰横线）阻断合并。
        drawSyntheticLine(canvas, 30, 20, 18, {height: 20, pitch: 12});
        fillRect(canvas, 30, 48, 260, 50, [110, 110, 110]);
        drawSyntheticLine(canvas, 30, 58, 18, {height: 20, pitch: 12});

        // 2. 不一致横噪线不阻断合并。
        drawSyntheticLine(canvas, 30, 132, 18, {height: 20, pitch: 12});
        for (let x = 30; x < 240; x += 1) {
            setPx(canvas, x, 160, x % 2 === 0 ? [220, 20, 20] : [20, 20, 220]);
        }
        drawSyntheticLine(canvas, 30, 170, 18, {height: 20, pitch: 12});

        // 3. 句末短行不与下一长行合并。
        drawSyntheticLine(canvas, 30, 244, 8, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 30, 276, 20, {height: 20, pitch: 12});

        // 4. 窄横交叠 / 对齐超差 / 中间遮挡 / 保留源行 / 衬线风格多数票。
        drawSyntheticLine(canvas, 200, 344, 6, {height: 20, pitch: 12});
        drawSyntheticLine(canvas, 30, 382, 10, {height: 20, pitch: 12, serif: true, variableGap: true});
        drawSyntheticLine(canvas, 30, 408, 10, {height: 20, pitch: 12, serif: true, variableGap: true});

        const ir = analyzePageLayoutIR(canvas.data, 400, 440, [
            {text: 'Above rule', bbox: makeBox(30, 20, 260, 44)},
            {text: 'Below rule', bbox: makeBox(30, 58, 260, 82)},
            {text: 'Noisy top', bbox: makeBox(30, 132, 260, 156)},
            {text: 'Noisy bot', bbox: makeBox(30, 170, 260, 194)},
            {text: 'Short end.', bbox: makeBox(30, 244, 130, 268)},
            {text: 'Next full paragraph line', bbox: makeBox(30, 276, 280, 300)},
            {text: 'Offset', bbox: makeBox(200, 344, 280, 368)},
            {text: 'Serif A', bbox: makeBox(30, 382, 160, 404)},
            {text: 'Serif B', bbox: makeBox(30, 408, 160, 430)},
        ]);
        expect(ir.paragraphs.find(p => p.text === 'Above rule')).toBeDefined();
        expect(ir.paragraphs.find(p => p.text === 'Below rule')).toBeDefined();
        expect(ir.paragraphs.find(p => p.text === 'Noisy top Noisy bot')).toBeDefined();
        expect(ir.paragraphs.find(p => p.text === 'Short end.')).toBeDefined();
        expect(ir.paragraphs.find(p => p.text === 'Serif A Serif B')?.fontStyle).toBe('serif');

        // 窄水平条 (<12px) 与大负重叠 / 对齐不匹配 / 遮挡 / 保留源行分支。
        const edge = makeCanvas(300, 240, WHITE);
        fillRect(edge, 20, 10, 30, 26, BLACK);
        fillRect(edge, 20, 36, 30, 52, BLACK);
        fillRect(edge, 210, 44, 240, 60, BLACK);
        fillRect(edge, 210, 52, 240, 68, BLACK);
        drawSyntheticLine(edge, 20, 90, 12, {height: 20, pitch: 12});
        drawSyntheticLine(edge, 100, 122, 12, {height: 20, pitch: 12});
        drawSyntheticLine(edge, 20, 160, 12, {height: 20, pitch: 12});
        drawSyntheticLine(edge, 20, 192, 12, {height: 20, pitch: 12});
        fillRect(edge, 100, 182, 140, 190, BLACK);

        const edgeIr = analyzePageLayoutIR(edge.data, 300, 240, [
            {text: 'n1', bbox: makeBox(20, 10, 30, 26)},
            {text: 'n2', bbox: makeBox(20, 36, 30, 52)},
            {text: 'negA', bbox: makeBox(210, 44, 240, 60)},
            {text: 'negB', bbox: makeBox(210, 52, 240, 68)},
            {text: 'keep', bbox: makeBox(100, 10, 150, 26), preserveSource: true},
            {text: 'misA', bbox: makeBox(20, 90, 170, 114)},
            {text: 'misB', bbox: makeBox(100, 122, 250, 146)},
            {text: 'occA', bbox: makeBox(20, 160, 160, 180)},
            {text: 'occMid', bbox: makeBox(100, 182, 140, 190)},
            {text: 'occB', bbox: makeBox(20, 192, 160, 212)},
        ]);
        expect(edgeIr.paragraphs.find(p => p.text === 'n1 n2')).toBeDefined();
        expect(edgeIr.paragraphs.find(p => p.text === 'misA')).toBeDefined();
        expect(edgeIr.paragraphs.find(p => p.text === 'occA')).toBeDefined();
        expect(edgeIr.paragraphs.find(p => p.text === 'keep')?.preserveSource).toBe(true);

        // 风格不一致（色差大）且位于同栏的上下行不应合并；不同行且中间有不同背景亦不应合并。
        const diffCanvas = makeCanvas(240, 120, WHITE);
        drawSyntheticLine(diffCanvas, 20, 10, 12, {height: 20, pitch: 12, color: BLACK});
        drawSyntheticLine(diffCanvas, 20, 38, 12, {height: 20, pitch: 12, color: [200, 20, 20]});
        const diffIr = analyzePageLayoutIR(diffCanvas.data, 240, 120, [
            {text: 'black', bbox: makeBox(20, 10, 180, 34)},
            {text: 'red', bbox: makeBox(20, 38, 180, 62)},
        ]);
        expect(diffIr.paragraphs).toHaveLength(2);

        // Cloud Vision [0..1000] 归一化框贴合真实墨迹。
        const snapped = snapNormalizedBoxesToInk(canvas.data, 400, 440, [makeBox(65, 40, 660, 105)]);
        expect(snapped).toHaveLength(1);
        expect(snapped[0].y0).toBeGreaterThanOrEqual(20);
        expect(snapped[0].y1).toBeLessThanOrEqual(44);
    });
});

describe('pageAlignment zero-pixel-scan alignment inference', () => {
    it('infers internal multi-line alignment, column axis voting, conflict cancellation, icon span centering, page symmetry, and propagation', () => {
        expect(inferPageAlignments({width: 600, height: 800, lines: [], paragraphs: [], columns: []}).size).toBe(0);

        const col: LayoutColumn = {id: 0, bbox: makeBox(0, 0, 600, 800), paragraphIds: [], depth: 0, splitAxis: 'leaf'};
        const paragraphs: LayoutParagraph[] = [
            // 1. 多行内部明确居中 / 右对齐 / 左对齐 / 等宽模糊（留给后续规则）。
            makeParagraph(0, makeBox(150, 20, 450, 70), {sourceBoxes: [makeBox(200, 20, 400, 40), makeBox(150, 50, 450, 70)]}),
            makeParagraph(1, makeBox(300, 90, 560, 140), {sourceBoxes: [makeBox(400, 90, 560, 110), makeBox(300, 120, 560, 140)]}),
            makeParagraph(2, makeBox(40, 160, 300, 210), {sourceBoxes: [makeBox(40, 160, 200, 180), makeBox(40, 190, 300, 210)]}),
            makeParagraph(3, makeBox(200, 240, 400, 290), {sourceBoxes: [makeBox(200, 240, 400, 260), makeBox(201, 270, 399, 290)]}),
            // 2. 右侧列轴线投票（peer 右对齐）及宽差过小/高度比过大/间隔过大/低 X 交叠/遮挡分支。
            makeParagraph(4, makeBox(480, 320, 560, 340)),
            makeParagraph(5, makeBox(400, 360, 560, 380)),
            // 3. 冲突投票抵消（与 6 左对齐、与 8 右对齐）。
            makeParagraph(6, makeBox(40, 420, 240, 440)),
            makeParagraph(7, makeBox(40, 460, 160, 480)),
            makeParagraph(8, makeBox(80, 500, 160, 520)),
            // 4. 独立行首图标联合居中投影（纯文本偏右，拼入 iconSplitBox 后相对 600px 页中对称）。
            makeParagraph(9, makeBox(260, 560, 460, 590), {lineIds: [9]}),
            // 5. 同行同伴阻断页中对称判定（置于右侧避免被 12 的中心轴传播影响）。
            makeParagraph(10, makeBox(200, 620, 400, 640)),
            makeParagraph(11, makeBox(480, 620, 560, 640)),
            // 6. 竖向居中传播：12 为居中宽块，13 为等宽同中心轴邻块（中心 190 与 10 的 300 分离）。
            makeParagraph(12, makeBox(90, 680, 290, 720), {sourceBoxes: [makeBox(120, 680, 260, 696), makeBox(90, 704, 290, 720)]}),
            makeParagraph(13, makeBox(130, 740, 250, 760)),
            // 7. 边缘过近/偏离页中/高度比 > 3.8 / 中间遮挡的单独块。
            makeParagraph(14, makeBox(5, 770, 595, 790)),
            makeParagraph(15, makeBox(50, 770, 100, 790), {xHeight: 4}),
            makeParagraph(16, makeBox(240, 765, 360, 780)),
        ];
        const lines = [makeLineMetric(9, makeBox(260, 560, 460, 590), {isLogoOrIcon: true, iconSplitBox: makeBox(140, 550, 220, 600)})];

        const aligns = inferPageAlignments({width: 600, height: 800, lines, paragraphs, columns: [col]});
        expect(aligns.get(0)).toBe('center');
        expect(aligns.get(1)).toBe('right');
        expect(aligns.get(2)).toBe('left');
        expect(aligns.get(3)).toBe('center');
        expect(aligns.get(4)).toBe('right');
        expect(aligns.get(5)).toBe('right');
        expect(aligns.get(6)).toBe('left');
        expect(aligns.get(7)).toBe('left');
        expect(aligns.get(8)).toBe('right');
        expect(aligns.get(9)).toBe('center');
        expect(aligns.get(10)).toBe('left');
        expect(aligns.get(11)).toBe('left');
        expect(aligns.get(12)).toBe('center');
        expect(aligns.get(13)).toBe('center');
        expect(aligns.get(14)).toBe('left');
    });

    it('skips blocked envelopes, conflicting center propagation, and equal-width off-center pairs cleanly', () => {
        const col: LayoutColumn = {id: 0, bbox: makeBox(0, 0, 500, 500), paragraphIds: [], depth: 0, splitAxis: 'leaf'};
        const paragraphs: LayoutParagraph[] = [
            // 中间存在遮挡块 1，阻止 0 和 2 之间轴线投票及居中传播。
            makeParagraph(0, makeBox(150, 20, 350, 40)),
            makeParagraph(1, makeBox(180, 50, 320, 70)),
            makeParagraph(2, makeBox(100, 80, 400, 100)),
            // 左对齐同伴 4 与居中锚点 3 邻接时保持左对齐（axisVote==='left' 阻断传播）。
            makeParagraph(3, makeBox(100, 160, 400, 190), {sourceBoxes: [makeBox(150, 160, 350, 172), makeBox(100, 178, 400, 190)]}),
            makeParagraph(4, makeBox(40, 210, 200, 230)),
            makeParagraph(5, makeBox(40, 240, 120, 260)),
            // 等宽非对称、巨大垂直间隙与低 X 重叠均回退左对齐。
            makeParagraph(6, makeBox(100, 310, 200, 330)),
            makeParagraph(7, makeBox(101, 340, 202, 360)),
            makeParagraph(8, makeBox(380, 340, 480, 360)),
            // 居中锚点直接竖直相邻且无冲突票的等宽行 -> 传播居中；另一偏移中心行 -> 不传播。
            makeParagraph(9, makeBox(180, 400, 320, 420), {sourceBoxes: [makeBox(180, 400, 320, 418)]}),
            makeParagraph(10, makeBox(150, 425, 350, 445)),
            makeParagraph(11, makeBox(150, 450, 350, 470)),
            makeParagraph(12, makeBox(200, 475, 420, 495)),
        ];
        const aligns = inferPageAlignments({width: 500, height: 500, lines: [], paragraphs, columns: [col]});
        expect(aligns.get(3)).toBe('center');
        expect(aligns.get(4)).toBe('left');
        expect(aligns.get(6)).toBe('left');
        expect(aligns.get(8)).toBe('left');
        expect(aligns.get(9)).toBe('center');
        expect(aligns.get(10)).toBe('center');
        expect(aligns.get(11)).toBe('center');
        expect(aligns.get(12)).toBe('left');
    });

    it('propagates center across equal-width unaligned siblings and skips blocked propagation envelopes', () => {
        const col: LayoutColumn = {id: 0, bbox: makeBox(0, 0, 500, 400), paragraphIds: [], depth: 0, splitAxis: 'leaf'};
        const paragraphs: LayoutParagraph[] = [
            makeParagraph(0, makeBox(80, 20, 280, 60), {sourceBoxes: [makeBox(110, 20, 250, 36), makeBox(80, 44, 280, 60)]}),
            // 1 与 0 等宽同中心轴 -> 未被 Pass 2 解析，由 Pass 4 传播居中。
            makeParagraph(1, makeBox(80, 80, 280, 100)),
            // 2 与 1 等宽同中心轴但被偏心阻断块 3（无中心投票）隔离，不得被 1 传播居中。
            makeParagraph(2, makeBox(80, 160, 280, 180)),
            makeParagraph(3, makeBox(85, 120, 200, 140), {xHeight: 4}),
            makeParagraph(4, makeBox(380, 160, 470, 180)),
        ];
        const aligns = inferPageAlignments({width: 500, height: 400, lines: [], paragraphs, columns: [col]});
        expect(aligns.get(0)).toBe('center');
        expect(aligns.get(1)).toBe('center');
        expect(aligns.get(2)).toBe('left');
    });
});

describe('remaining edge-branch coverage for glyph decomposition and layout tree', () => {
    it('covers rgb clamping, blue-dominant diff, transparent highlight pixels, disconnected rows, diagonal bottom expansion, and hollow wide-gap badge', () => {
        expect(getRgbLuminance(-5, -5, -5)).toBe(0);
        expect(getRgbLuminance(300, 300, 300)).toBe(1);
        expect(distanceToBackgroundModel(250, 200, 260, [200, 200, 200])).toBe(60);

        // 含二次高亮色且带半透明像素的 ROI -> 覆盖 alpha<255/alpha<128 分支（含 secondaryBg 分支）。
        const hlTrans = makeCanvas(120, 60, WHITE, 255);
        fillRect(hlTrans, 0, 0, 40, 60, BLUE_HL, 255);
        fillRect(hlTrans, 40, 0, 46, 60, BLUE_HL, 100);
        drawSyntheticLine(hlTrans, 10, 16, 8, {height: 22, pitch: 12, color: [10, 0, 150]});
        const hlRes = analyzePageGlyphs(hlTrans.data, 120, 60, [{text: 'hl', bbox: makeBox(8, 16, 110, 40)}]);
        expect(hlRes.isOpaquePage).toBe(false);
        expect(hlRes.lines[0].secondaryBg).toBeDefined();

        // 单背景蓝色主导像素（er > eg 且 eb > er）：黑底上绘制 [40, 0, 200]。
        const blueDom = makeCanvas(80, 40, [0, 0, 0]);
        drawSyntheticLine(blueDom, 10, 10, 5, {height: 18, pitch: 12, color: [40, 0, 200]});
        expect(decomposeLineGlyphs(blueDom.data, 80, 40, {text: 'b', bbox: makeBox(10, 10, 70, 28)}).inkColor[2]).toBe(200);

        // 顶部/底部相邻行存在与主体横向断开的 1px 杂点（位于 ROI 内但超出 scanX0..scanX1）-> 触发 !connected break。
        const disc = makeCanvas(100, 60, WHITE);
        fillRect(disc, 30, 20, 50, 40, BLACK);
        setPx(disc, 26, 19, BLACK);
        setPx(disc, 26, 40, BLACK);
        const discRes = decomposeLineGlyphs(disc.data, 100, 60, {text: 'd', bbox: makeBox(30, 20, 50, 40)});
        expect(discRes.tightBox.y0).toBe(20);
        expect(discRes.tightBox.y1).toBe(40);

        // 下缘纯左斜向连接与纯右斜向连接（lx+1 < rw）。
        const rDiagOnly = makeCanvas(80, 60, WHITE);
        fillRect(rDiagOnly, 30, 20, 45, 38, BLACK);
        setPx(rDiagOnly, 30, 38, BLACK);
        setPx(rDiagOnly, 31, 38, BLACK);
        setPx(rDiagOnly, 32, 37, BLACK);
        setPx(rDiagOnly, 32, 38, WHITE);
        setPx(rDiagOnly, 31, 39, BLACK);
        const rDiagRes = decomposeLineGlyphs(rDiagOnly.data, 80, 60, {text: 'r', bbox: makeBox(30, 20, 45, 38)});
        expect(rDiagRes.tightBox.y1).toBe(40);

        const rightOnly = makeCanvas(80, 60, WHITE);
        setPx(rightOnly, 30, 29, BLACK);
        setPx(rightOnly, 31, 29, BLACK);
        setPx(rightOnly, 29, 30, BLACK);
        const rightOnlyRes = decomposeLineGlyphs(rightOnly.data, 80, 60, {text: 'ro', bbox: makeBox(25, 25, 35, 30)});
        expect(rightOnlyRes.tightBox.y1).toBe(31);

        // 同高空心徽标（fillRatio <= 0.48）+ 宽间隙触发 wideGapBadge 空心分支。
        const hollowBadge = makeCanvas(280, 80, WHITE);
        for (let i = 0; i < 24; i += 1) {
            setPx(hollowBadge, 20 + i, 20, BLACK);
            setPx(hollowBadge, 20 + i, 43, BLACK);
            setPx(hollowBadge, 20, 20 + i, BLACK);
            setPx(hollowBadge, 43, 20 + i, BLACK);
        }
        drawSyntheticLine(hollowBadge, 66, 20, 8, {height: 24, stemW: 2, pitch: 12});
        const hb = decomposeLineGlyphs(hollowBadge.data, 280, 80, {text: 'Hollow', bbox: makeBox(20, 20, 180, 44)});
        expect(hb.isLogoOrIcon).toBe(true);
    });

    it('covers tight vertical/horizontal divider bypass, stitched secondaryBg/logo propagation, style majority switch, margin mismatch, and equal baseline', () => {
        const canvas = makeCanvas(500, 380, WHITE);
        // 1. 行首带空心徽标的段 + 右侧紧邻普通段（传递 isLogoOrIcon 与 secondaryBg）。
        fillRect(canvas, 18, 18, 110, 50, BLUE_HL);
        for (let i = 0; i < 24; i += 1) {
            setPx(canvas, 22 + i, 22, BLACK);
            setPx(canvas, 22 + i, 45, BLACK);
            setPx(canvas, 22, 22 + i, BLACK);
            setPx(canvas, 45, 22 + i, BLACK);
        }
        drawSyntheticLine(canvas, 68, 22, 4, {height: 24, stemW: 2, pitch: 10});
        drawSyntheticLine(canvas, 114, 22, 6, {height: 24, stemW: 2, pitch: 10});

        // 2. 垂直间隙 < 4px（startY > endY）跳过水平分隔线检测。
        drawSyntheticLine(canvas, 20, 80, 10, {height: 22, stemW: 2, pitch: 12});
        drawSyntheticLine(canvas, 20, 105, 10, {height: 22, stemW: 2, pitch: 12});

        // 3. 3 行段落其中首行为 sans，后两行为 serif -> 切换 dominantFontStyle 为 serif。
        drawSyntheticLine(canvas, 20, 190, 10, {height: 22, stemW: 2, pitch: 12, variableGap: true});
        drawSyntheticLine(canvas, 20, 218, 10, {height: 22, stemW: 2, pitch: 12, serif: true, variableGap: true});
        drawSyntheticLine(canvas, 20, 246, 10, {height: 22, stemW: 2, pitch: 12, serif: true, variableGap: true});

        // 4. 明显阶梯错位（左/右/中心全超 smallH*0.85），仍保持 >50% 横交叠但触发 margin veto。
        drawSyntheticLine(canvas, 20, 310, 12, {height: 16, stemW: 2, pitch: 10});
        drawSyntheticLine(canvas, 55, 330, 12, {height: 16, stemW: 2, pitch: 10});

        const ir = analyzePageLayoutIR(canvas.data, 500, 380, [
            {text: 'Logo', bbox: makeBox(20, 20, 108, 48)},
            {text: 'Tail', bbox: makeBox(112, 20, 175, 48)},
            {text: 'G1', bbox: makeBox(20, 80, 140, 102)},
            {text: 'G2', bbox: makeBox(20, 105, 140, 127)},
            {text: 'SansHead', bbox: makeBox(20, 190, 160, 212)},
            {text: 'Serif1', bbox: makeBox(20, 218, 160, 240)},
            {text: 'Serif2', bbox: makeBox(20, 246, 160, 268)},
            {text: 'Stair1', bbox: makeBox(20, 310, 140, 326)},
            {text: 'Stair2', bbox: makeBox(55, 330, 175, 346)},
        ]);
        const logoPara = ir.paragraphs.find(p => p.text.includes('Logo'));
        expect(logoPara?.text).toBe('Logo Tail');
        expect(logoPara?.isLogoOrIcon).toBe(true);
        expect(logoPara?.secondaryBg).toBeDefined();
        expect(ir.paragraphs.find(p => p.text === 'G1 G2')).toBeDefined();
        expect(ir.paragraphs.find(p => p.text === 'SansHead Serif1 Serif2')?.fontStyle).toBe('serif');
        expect(ir.paragraphs.find(p => p.text === 'Stair1')).toBeDefined();

        // 额外覆盖：紧邻 3px 间隙 (startX > endX)、右侧携带 secondaryBg 的拼接、used[j] 跳过与 delta<=0 同基线合并。
        const extra = makeCanvas(320, 180, WHITE);
        // 3px 水平间隙且仅右侧 R 同时覆盖 WHITE 与 BLUE_HL。
        fillRect(extra, 61, 18, 92, 44, BLUE_HL);
        drawSyntheticLine(extra, 20, 20, 4, {height: 20, pitch: 10});
        drawSyntheticLine(extra, 55, 20, 6, {height: 20, pitch: 10});
        // L1 黑 -> L2 红（x=104..116，不触发 X-cut，不与 L1 合并）-> L3 黑（与 L1 合并，使 L2 循环时命中 used[j]）
        drawSyntheticLine(extra, 20, 80, 7, {height: 16, stemW: 2, pitch: 12, color: BLACK});
        drawSyntheticLine(extra, 104, 84, 2, {height: 8, stemW: 2, pitch: 6, color: [200, 20, 20]});
        drawSyntheticLine(extra, 20, 100, 7, {height: 16, stemW: 2, pitch: 12, color: BLACK});
        // 同基线 delta === 0 的双行：像素零重叠但 tightBox 横向交叠 24px（dL=16<=tol=17），基线均为 150。
        fillRect(extra, 20, 130, 34, 150, BLACK);
        fillRect(extra, 58, 130, 60, 144, BLACK);
        fillRect(extra, 36, 146, 76, 150, BLACK);
        fillRect(extra, 74, 150, 76, 166, BLACK);
        const extraIr = analyzePageLayoutIR(extra.data, 320, 180, [
            {text: 'L', bbox: makeBox(20, 20, 52, 40)},
            {text: 'R', bbox: makeBox(55, 20, 115, 40)},
            {text: 'B1', bbox: makeBox(20, 80, 100, 96)},
            {text: 'MidRed', bbox: makeBox(104, 84, 116, 92)},
            {text: 'B2', bbox: makeBox(20, 100, 100, 116)},
            {text: 'Eq1', bbox: makeBox(20, 130, 60, 150)},
            {text: 'Eq2', bbox: makeBox(36, 146, 76, 166)},
        ]);
        const lr = extraIr.paragraphs.find(p => p.text === 'L R');
        expect(lr?.secondaryBg).toBeDefined();
        expect(extraIr.paragraphs.find(p => p.text === 'B1 B2')).toBeDefined();
        expect(extraIr.paragraphs.find(p => p.text === 'MidRed')).toBeDefined();
        expect(extraIr.paragraphs.find(p => p.text === 'Eq1 Eq2')?.baselinePitch).toBe(0);
    });

    it('detects opaque glyphs on transparent [0,0,0,0] backgrounds via alpha and blocks merges across guardOnly rawBoxes', () => {
        // 透明黑底 [0,0,0,0] + 不透明白色字形与半透明抗锯齿边缘 -> 白字、深色对比底、紧框收缩。
        const whiteOnTrans = makeCanvas(128, 80, [0, 0, 0], 0);
        fillRect(whiteOnTrans, 40, 40, 44, 48, [255, 255, 255], 255);
        fillRect(whiteOnTrans, 54, 40, 58, 48, [255, 255, 255], 255);
        setPx(whiteOnTrans, 39, 40, [255, 255, 255], 1);
        setPx(whiteOnTrans, 39, 41, [255, 255, 255], 32);
        setPx(whiteOnTrans, 39, 42, [255, 255, 255], 95);
        setPx(whiteOnTrans, 39, 43, [255, 255, 255], 127);
        setPx(whiteOnTrans, 39, 44, [255, 255, 255], 254);
        setPx(whiteOnTrans, 39, 45, [255, 255, 255], 255);
        const whiteRes = analyzePageGlyphs(whiteOnTrans.data, 128, 80, [{text: 'SOURCE', bbox: makeBox(28, 24, 100, 52)}]);
        expect(whiteRes.isOpaquePage).toBe(false);
        expect(whiteRes.lines[0].primaryBg).toEqual([0, 0, 0]);
        expect(whiteRes.lines[0].inkColor).toEqual([255, 255, 255]);
        expect(whiteRes.lines[0].tightBox).toEqual(makeBox(39, 40, 58, 48));

        // 透明黑底 [0,0,0,0] + 不透明黑色字形 -> 黑字、白色对比底、紧框收缩。
        const darkOnTrans = makeCanvas(128, 80, [0, 0, 0], 0);
        fillRect(darkOnTrans, 40, 40, 44, 48, [0, 0, 0], 255);
        fillRect(darkOnTrans, 54, 40, 58, 48, [0, 0, 0], 255);
        const darkRes = analyzePageGlyphs(darkOnTrans.data, 128, 80, [{text: 'DARK', bbox: makeBox(28, 24, 100, 52)}]);
        expect(darkRes.isOpaquePage).toBe(false);
        expect(darkRes.lines[0].primaryBg).toEqual([255, 255, 255]);
        expect(darkRes.lines[0].inkColor).toEqual([0, 0, 0]);
        expect(darkRes.lines[0].tightBox).toEqual(makeBox(40, 40, 58, 48));

        // 透明背景同时含半透明噪声（alpha < 32 与 32..127）且紧跟常规不透明调用，直方图桶不得泄漏。
        const noisyTrans = makeCanvas(64, 40, [0, 0, 0], 0);
        setPx(noisyTrans, 20, 20, [255, 0, 0], 100);
        fillRect(noisyTrans, 24, 16, 26, 24, [10, 20, 30], 255);
        analyzePageGlyphs(noisyTrans.data, 64, 40, [{text: 'N', bbox: makeBox(8, 8, 56, 32)}]);
        const opaqueAfter = makeCanvas(64, 40, [240, 240, 240], 255);
        setPx(opaqueAfter, 10, 12, [200, 100, 50], 100);
        drawSyntheticLine(opaqueAfter, 12, 12, 4, {height: 16, stemW: 2, pitch: 10, color: BLACK});
        expect(decomposeLineGlyphs(opaqueAfter.data, 64, 40, {text: 'OK', bbox: makeBox(8, 8, 56, 32)}).primaryBg).toEqual([240, 240, 240]);

        // 不透明白底内部挖出大块透明孔洞（外周仍不透明）时，不误判为透明底并保持原框尺寸。
        const cutout = makeCanvas(120, 60, WHITE, 255);
        fillRect(cutout, 16, 12, 106, 54, [0, 0, 0], 0);
        const cutoutRes = analyzePageGlyphs(cutout.data, 120, 60, [{text: 'HOLE', bbox: makeBox(10, 10, 110, 50)}]);
        expect(cutoutRes.isOpaquePage).toBe(false);
        expect(cutoutRes.lines[0].primaryBg).toEqual(WHITE);
        expect(cutoutRes.lines[0].tightBox).toEqual(makeBox(10, 10, 110, 50));

        // 少数透明像素（未占多数）同样保持不透明主色模型。
        const minorHole = makeCanvas(64, 40, [240, 240, 240], 255);
        fillRect(minorHole, 8, 8, 12, 12, [0, 0, 0], 0);
        expect(decomposeLineGlyphs(minorHole.data, 64, 40, {text: 'OK', bbox: makeBox(8, 8, 56, 32)}).primaryBg).toEqual([240, 240, 240]);

        // guardOnly 位于上下行 rawBox 并集内但不在 tightBox 水平范围时，仍阻断纵合并且不输出 guard 段落。
        const vCanvas = makeCanvas(128, 160, WHITE);
        for (const dy of [0, 60]) {
            fillRect(vCanvas, 40, 28 + dy, 44, 48 + dy, BLACK);
            fillRect(vCanvas, 54, 28 + dy, 58, 48 + dy, BLACK);
        }
        const vBlocked = analyzePageLayoutIR(vCanvas.data, 128, 160, [
            {text: 'FIRST', bbox: makeBox(28, 24, 100, 52)},
            {text: 'SECOND', bbox: makeBox(28, 84, 100, 112)},
            {text: '', bbox: makeBox(62, 64, 70, 70), guardOnly: true},
        ]);
        expect(vBlocked.paragraphs.map(p => p.text)).toEqual(['FIRST', 'SECOND']);
        expect(vBlocked.columns).toHaveLength(1);
        expect(vBlocked.lines).toHaveLength(3);

        // guardOnly 位于同行左右两块 rawBox 并集之间时，阻断同行拼接；同时覆盖 quarterTurn 行透传。
        const hCanvas = makeCanvas(240, 80, WHITE);
        drawSyntheticLine(hCanvas, 20, 24, 3, {height: 20, stemW: 2, pitch: 8, color: BLACK});
        drawSyntheticLine(hCanvas, 70, 24, 3, {height: 20, stemW: 2, pitch: 8, color: BLACK});
        const hBlocked = analyzePageLayoutIR(hCanvas.data, 240, 80, [
            {text: 'LEFT', bbox: makeBox(20, 24, 46, 44)},
            {text: 'RIGHT', bbox: makeBox(70, 24, 96, 44)},
            {text: '', bbox: makeBox(54, 28, 60, 40), guardOnly: true},
            {text: 'Q', bbox: makeBox(150, 24, 162, 44), quarterTurn: true},
        ]);
        expect(hBlocked.paragraphs.map(p => p.text)).toEqual(['LEFT', 'RIGHT', 'Q']);
    });

    it('skips mono for CJK/all-caps/digits, detects antialiased fgThr serifs, and guards tightBox on RGB sinusoidal textures', () => {
        // Uniform-pitch CJK, all-caps, digit-dominant, empty, and punctuation-only lines.
        const uniform = makeCanvas(320, 70, WHITE);
        drawSyntheticLine(uniform, 20, 16, 10, {height: 32, stemW: 2, pitch: 22, color: BLACK});
        expect(decomposeLineGlyphs(uniform.data, 320, 70, {text: '中文方块字测试文本', bbox: makeBox(18, 14, 260, 50)}).fontStyle).toBe('sans');
        expect(decomposeLineGlyphs(uniform.data, 320, 70, {text: 'TERMS OF USE', bbox: makeBox(18, 14, 260, 50)}).fontStyle).toBe('sans');
        expect(decomposeLineGlyphs(uniform.data, 320, 70, {text: '2026122599', bbox: makeBox(18, 14, 260, 50)}).fontStyle).toBe('sans');
        expect(decomposeLineGlyphs(uniform.data, 320, 70, {text: '---', bbox: makeBox(18, 14, 260, 50)}).fontStyle).toBe('mono');
        expect(decomposeLineGlyphs(uniform.data, 320, 70, {text: '', bbox: makeBox(18, 14, 260, 50)}).fontStyle).toBe('mono');
        expect(decomposeLineGlyphs(uniform.data, 320, 70, {text: 'monospace', bbox: makeBox(18, 14, 260, 50)}).fontStyle).toBe('mono');

        // Antialiased serif foot flares (~125 diff: above fgThr=107, below coreThr=183) must still classify as serif.
        const aaSerif = makeCanvas(320, 80, WHITE);
        let x = 20;
        for (let i = 0; i < 10; i += 1) {
            fillRect(aaSerif, x, 16, x + 3, 50, BLACK);
            if (i < 4) {
                fillRect(aaSerif, x - 1, 48, x, 50, [130, 130, 130]);
                fillRect(aaSerif, x + 3, 48, x + 4, 50, [130, 130, 130]);
            }
            x += i % 2 === 0 ? 18 : 24;
        }
        expect(decomposeLineGlyphs(aaSerif.data, 320, 80, {text: 'SerifAA', bbox: makeBox(18, 14, 260, 54)}).fontStyle).toBe('serif');

        // High-variance rotating RGB sinusoidal texture must keep tightBox clamped to origBox instead of bloating outward.
        const sinW = 400;
        const sinH = 80;
        const sinCanvas = makeCanvas(sinW, sinH, WHITE);
        for (let y = 0; y < sinH; y += 1) {
            for (let sx = 0; sx < sinW; sx += 1) {
                const o = (y * sinW + sx) * 4;
                sinCanvas.data[o] = Math.max(0, Math.min(255, Math.round(180 + 40 * Math.sin(sx * 0.17 + y * 0.09))));
                sinCanvas.data[o + 1] = Math.max(0, Math.min(255, Math.round(180 + 40 * Math.sin(sx * 0.17 + y * 0.09 + 2.1))));
                sinCanvas.data[o + 2] = Math.max(0, Math.min(255, Math.round(180 + 40 * Math.sin(sx * 0.17 + y * 0.09 + 4.2))));
                sinCanvas.data[o + 3] = 255;
            }
        }
        drawSyntheticLine(sinCanvas, 44, 26, 16, {height: 28, stemW: 3, pitch: 18, color: [15, 15, 15]});
        const sinMetric = decomposeLineGlyphs(sinCanvas.data, sinW, sinH, {text: 'Textured', bbox: makeBox(40, 24, 360, 56)});
        expect(sinMetric.tightBox).toEqual(makeBox(40, 24, 360, 56));
    });

    it('uses width-weighted lower median font weight and guards every centered-card continuation veto branch', () => {
        // 1. Even-length equal-width [400, 600] -> 400; short thin (400) + wide bold (700) -> 700.
        const wCanvas = makeCanvas(480, 340, WHITE);
        // Pair A: 2 lines, thin (400) + medium (600), exact same tightBox width (20..175 -> 155px) -> lower median 400.
        drawSyntheticLine(wCanvas, 20, 20, 10, {height: 32, stemW: 2, pitch: 14, variableGap: true});
        drawSyntheticLine(wCanvas, 20, 62, 10, {height: 32, stemW: 4, pitch: 14, variableGap: true});
        fillRect(wCanvas, 173, 20, 175, 52, BLACK);
        // Pair B (separated by >2*refSize gap): short thin (400) + wide bold (700) -> 700.
        drawSyntheticLine(wCanvas, 20, 220, 5, {height: 34, stemW: 2, pitch: 12, variableGap: true});
        drawSyntheticLine(wCanvas, 20, 264, 14, {height: 34, stemW: 6, pitch: 18, variableGap: true});
        const wIr = analyzePageLayoutIR(wCanvas.data, 480, 340, [
            {text: 'Thin', bbox: makeBox(18, 18, 190, 54)},
            {text: 'Semi', bbox: makeBox(18, 60, 190, 96)},
            {text: 'Short', bbox: makeBox(18, 218, 100, 254)},
            {text: 'WideBoldLine', bbox: makeBox(18, 262, 290, 298)},
        ]);
        expect(wIr.paragraphs[0].fontWeight).toBe(400);
        expect(wIr.paragraphs[1].fontWeight).toBe(700);

        // 2. Centered-card continuation accept + veto cases (wide, low xOv, dC>4, chromatic, light-on-dark, inkDiff>72, gap>0.65*h).
        const makeCardPair = (
            width: number,
            x0a: number,
            x1a: number,
            y0a: number,
            x0b: number,
            x1b: number,
            y0b: number,
            bg: ImageRgb,
            inkA: ImageRgb,
            inkB: ImageRgb,
        ) => {
            const c = makeCanvas(width, 120, bg);
            // Striped stems keep background as majority inside tight ROI while matching exact tightBox bounds.
            for (let x = x0a; x < x1a; x += 6) fillRect(c, x, y0a, Math.min(x1a, x + 2), y0a + 20, inkA);
            fillRect(c, x1a - 2, y0a, x1a, y0a + 20, inkA);
            for (let x = x0b; x < x1b; x += 6) fillRect(c, x, y0b, Math.min(x1b, x + 2), y0b + 20, inkB);
            fillRect(c, x1b - 2, y0b, x1b, y0b + 20, inkB);
            return analyzePageLayoutIR(c.data, width, 120, [
                {text: 'Top', bbox: makeBox(x0a, y0a, x1a, y0a + 20)},
                {text: 'Bot', bbox: makeBox(x0b, y0b, x1b, y0b + 20)},
            ]).paragraphs.length;
        };

        // Accepted: narrow (<35% of 600=210), gap=8 <= 13, dC=0, xOv>=0.7, achromatic dark-on-light, inkDiff=61, contrast~2.5.
        expect(makeCardPair(600, 220, 380, 20, 224, 376, 48, WHITE, [47, 47, 47], [108, 108, 108])).toBe(1);
        // Veto: gap > smallH * 0.65
        expect(makeCardPair(600, 220, 380, 20, 224, 376, 56, WHITE, [47, 47, 47], [108, 108, 108])).toBe(2);
        // Veto: wide >= 35% of pageWidth
        expect(makeCardPair(600, 100, 420, 20, 104, 416, 48, WHITE, [47, 47, 47], [108, 108, 108])).toBe(2);
        // Veto: xOv < 0.7 * min(prevW, candW) (prevW=100, candW=100, xOv=60)
        expect(makeCardPair(600, 200, 300, 20, 240, 340, 48, WHITE, [47, 47, 47], [108, 108, 108])).toBe(2);
        // Veto: dC > 4 (center shift = 10px, xOv=100 >= 0.7*100)
        expect(makeCardPair(600, 200, 300, 20, 210, 330, 48, WHITE, [47, 47, 47], [108, 108, 108])).toBe(2);
        // Veto: chromatic ink (chroma >= 25)
        expect(makeCardPair(600, 220, 380, 20, 224, 376, 48, WHITE, [40, 75, 40], [108, 108, 108])).toBe(2);
        // Veto: light-on-dark polarity
        expect(makeCardPair(600, 220, 380, 20, 224, 376, 48, [18, 18, 18], [220, 220, 220], [150, 150, 150])).toBe(2);
        // Veto: inkDiff > 72
        expect(makeCardPair(600, 220, 380, 20, 224, 376, 48, WHITE, [20, 20, 20], [120, 120, 120])).toBe(2);
        // Veto: height mismatch (xRatio > 1.35 && tightRatio > 1.35)
        const hMismatch = makeCanvas(600, 120, WHITE);
        for (let x = 220; x < 380; x += 6) fillRect(hMismatch, x, 10, Math.min(380, x + 2), 40, [47, 47, 47]);
        fillRect(hMismatch, 378, 10, 380, 40, [47, 47, 47]);
        for (let x = 224; x < 376; x += 6) fillRect(hMismatch, x, 48, Math.min(376, x + 2), 68, [108, 108, 108]);
        fillRect(hMismatch, 374, 48, 376, 68, [108, 108, 108]);
        expect(analyzePageLayoutIR(hMismatch.data, 600, 120, [
            {text: 'Tall', bbox: makeBox(220, 10, 380, 40)},
            {text: 'Short', bbox: makeBox(224, 48, 376, 68)},
        ]).paragraphs.length).toBe(2);
    });

    it('covers splitMultiLineParagraphBox degenerate, short, single-band, dot-merging, transparency, and trailing band paths', () => {
        const blank = makeCanvas(120, 80, WHITE);
        expect(splitMultiLineParagraphBox(blank.data, 120, 80, makeBox(50, 10, 40, 30))).toEqual([]);
        expect(splitMultiLineParagraphBox(blank.data, 120, 80, makeBox(10, 10, 100, 20))).toEqual([makeBox(10, 10, 100, 20)]);
        expect(splitMultiLineParagraphBox(blank.data, 120, 80, makeBox(10, 10, 13, 50))).toEqual([makeBox(10, 10, 13, 50)]);
        expect(splitMultiLineParagraphBox(blank.data, 120, 80, makeBox(10, 10, 100, 60))).toEqual([makeBox(10, 10, 100, 60)]);

        // Trailing active band touching bottom edge (bandStart >= 0 after loop) + tiny dot band merging into single band.
        const dotAndLine = makeCanvas(160, 40, WHITE);
        for (let i = 0; i < 4; i += 1) {
            fillRect(dotAndLine, 12 + i * 24, 8, 16 + i * 24, 10, BLACK);
            fillRect(dotAndLine, 12 + i * 24, 13, 16 + i * 24, 40, BLACK);
        }
        expect(splitMultiLineParagraphBox(dotAndLine.data, 160, 40, makeBox(0, 0, 160, 40))).toEqual([makeBox(0, 0, 160, 40)]);

        // Transparent [0,0,0,0] canvas with opaque white strokes ignores transparent-to-transparent pairs and merges dot/trailing thin bands.
        const multiTrans = makeCanvas(180, 90, [0, 0, 0], 0);
        for (let i = 0; i < 5; i += 1) {
            fillRect(multiTrans, 16 + i * 26, 8, 22 + i * 26, 11, WHITE, 255);
            fillRect(multiTrans, 16 + i * 26, 14, 22 + i * 26, 30, WHITE, 255);
            fillRect(multiTrans, 16 + i * 26, 54, 22 + i * 26, 72, WHITE, 255);
            fillRect(multiTrans, 16 + i * 26, 75, 22 + i * 26, 78, WHITE, 255);
        }
        const split = splitMultiLineParagraphBox(multiTrans.data, 180, 90, makeBox(0, 0, 180, 90));
        expect(split).toEqual([
            makeBox(0, 8, 180, 30),
            makeBox(0, 54, 180, 78),
        ]);
    });
});
