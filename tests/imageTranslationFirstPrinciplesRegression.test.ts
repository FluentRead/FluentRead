import {afterEach, describe, expect, it, vi} from 'vitest';
import {analyzePageLayoutIR} from '@/src/features/image-translation/layout/pageLayoutTree';
import {runUnifiedBackgroundRepairSync} from '@/src/features/image-translation/inpainting/pipeline';
import {buildImageRenderPlan, synthesizeCompositeCanvas} from '@/src/features/image-translation/rendering/renderPlan';
import {layoutImageTextSecant, tokenizeForImageWrap} from '@/src/features/image-translation/rendering/typography';
import {splitHorizontalDetectionBoxWithBounds} from '@/src/features/image-translation/ocr/mangaDetectionHorizontalSplit';
import {buildDirectRecognitionBatches} from '@/src/features/image-translation/ocr/mangaRecognitionInput';
import {
    createMangaRecognitionWhitespace,
    MANGA_RECOGNITION_WHITESPACE_LIMITS,
} from '@/src/features/image-translation/ocr/mangaRecognitionWhitespace';
import type {MangaOcrItem} from '@/src/features/image-translation/core/mangaRegions';

type Rgba = readonly [number, number, number, number];
type Box = {x0: number; y0: number; x1: number; y1: number};

const WHITE: Rgba = [255, 255, 255, 255];
const NEAR_WHITE_254: Rgba = [254, 254, 254, 255];
const NEAR_WHITE_252: Rgba = [252, 252, 252, 255];
const DARK_INK: Rgba = [18, 20, 24, 255];
const PAIR3_YELLOW: Rgba = [250, 251, 87, 255];
const PAIR2_BLUE_A: Rgba = [198, 216, 243, 255];
const PAIR2_BLUE_B: Rgba = [198, 217, 247, 255];
const PAIR2_BLUE_FRINGE: Rgba = [238, 247, 254, 255];
const BINANCE_GOLD: Rgba = [240, 185, 11, 255];

function createSolidCanvas(width: number, height: number, fill: Rgba = WHITE): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = fill[0];
        pixels[i + 1] = fill[1];
        pixels[i + 2] = fill[2];
        pixels[i + 3] = fill[3];
    }
    return pixels;
}

function paintRect(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: Rgba,
): void {
    const height = pixels.length / (width * 4);
    const sx0 = Math.max(0, Math.floor(x0));
    const sy0 = Math.max(0, Math.floor(y0));
    const sx1 = Math.min(width, Math.ceil(x1));
    const sy1 = Math.min(height, Math.ceil(y1));
    for (let y = sy0; y < sy1; y++) {
        let o = (y * width + sx0) * 4;
        for (let x = sx0; x < sx1; x++, o += 4) {
            pixels[o] = color[0];
            pixels[o + 1] = color[1];
            pixels[o + 2] = color[2];
            pixels[o + 3] = color[3];
        }
    }
}

/** Deterministic subtle JPEG-like ±amp luminance jitter matching screenshot backgrounds. */
function applyJpegJitter(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    amp = 2,
): void {
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const delta = ((x * 37 + y * 17) % (amp * 2 + 1)) - amp;
            const o = (y * width + x) * 4;
            pixels[o] = Math.max(0, Math.min(255, pixels[o] + delta));
            pixels[o + 1] = Math.max(0, Math.min(255, pixels[o + 1] + delta));
            pixels[o + 2] = Math.max(0, Math.min(255, pixels[o + 2] + delta));
        }
    }
}

/** Draw synthetic vertical glyph stems + crossbars inside a line bbox. */
function paintSyntheticGlyphs(
    pixels: Uint8ClampedArray,
    width: number,
    box: Box,
    color: Rgba = DARK_INK,
    stemStep = 14,
    stemWidth = 3,
): void {
    const h = Math.max(4, Math.floor(box.y1 - box.y0));
    const insetY = Math.max(2, Math.floor(h * 0.12));
    const top = Math.floor(box.y0) + insetY;
    const bot = Math.max(top + 2, Math.ceil(box.y1) - insetY);
    const mid = (top + bot) >> 1;
    for (let x = Math.floor(box.x0) + 3; x < Math.ceil(box.x1) - 6; x += stemStep) {
        paintRect(pixels, width, x, top, x + stemWidth, bot, color);
        paintRect(pixels, width, x, top, x + Math.min(8, stemStep - 4), top + 2, color);
        paintRect(pixels, width, x, mid, x + Math.min(7, stemStep - 5), mid + 2, color);
    }
}

function paintHollowDiamond(
    pixels: Uint8ClampedArray,
    width: number,
    cx: number,
    cy: number,
    halfSize: number,
    strokeWidth: number,
    color: Rgba,
): void {
    for (let y = Math.floor(cy - halfSize); y <= Math.ceil(cy + halfSize); y++) {
        for (let x = Math.floor(cx - halfSize); x <= Math.ceil(cx + halfSize); x++) {
            const dist = Math.abs(x - cx) + Math.abs(y - cy);
            if (dist >= halfSize - strokeWidth && dist <= halfSize) {
                const o = (y * width + x) * 4;
                pixels[o] = color[0];
                pixels[o + 1] = color[1];
                pixels[o + 2] = color[2];
                pixels[o + 3] = color[3];
            }
        }
    }
}

function makeOcrItem(text: string, x0: number, y0: number, x1: number, y1: number, confidence = 0.99): MangaOcrItem {
    return {text, confidence, box: {x: x0, y: y0, width: x1 - x0, height: y1 - y0}};
}

function runLayoutPipeline(
    items: MangaOcrItem[],
    width: number,
    height: number,
    pixels: Uint8ClampedArray,
) {
    return analyzePageLayoutIR(
        pixels,
        width,
        height,
        items.map(item => ({
            text: item.text,
            bbox: {
                x0: item.box.x,
                y0: item.box.y,
                x1: item.box.x + item.box.width,
                y1: item.box.y + item.box.height,
            },
        })),
        {includeStrokeMasks: true},
    );
}

function createMonospaceMeasureCtx(charWidthFactor = 1.0): CanvasRenderingContext2D {
    const ctx = {
        font: '400 16px sans-serif',
        direction: 'ltr',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        measureText: vi.fn((text: string) => {
            const m = /(\d+(?:\.\d+)?)px/u.exec(ctx.font);
            const size = m ? Number(m[1]) : 16;
            const w = Array.from(text).length * size * charWidthFactor;
            return {
                width: w,
                actualBoundingBoxLeft: 0,
                actualBoundingBoxRight: w,
                actualBoundingBoxAscent: size * 0.72,
                actualBoundingBoxDescent: size * 0.2,
            };
        }),
    };
    return ctx as unknown as CanvasRenderingContext2D;
}

function countDarkResidual(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    threshold = 180,
    ignoreYellow = true,
): number {
    let count = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const o = (y * width + x) * 4;
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            if (ignoreYellow && r > 220 && g > 220 && b < 160) continue;
            if (Math.min(r, g, b) < threshold) count++;
        }
    }
    return count;
}

function countYellowPixels(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
): number {
    let count = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const o = (y * width + x) * 4;
            if (pixels[o] > 220 && pixels[o + 1] > 220 && pixels[o + 2] < 160) count++;
        }
    }
    return count;
}

function isBlueHighlight(r: number, g: number, b: number): boolean {
    return b >= 225 && b - r >= 25 && g >= 200;
}

function buildTextCrop48(
    glyphCentersX: readonly number[],
    glyphWidths: readonly number[],
    bg: Rgba = [254, 254, 254, 255],
    fg: Rgba = [16, 18, 22, 255],
): {width: number; data: Uint8ClampedArray} {
    const lastEnd = glyphCentersX[glyphCentersX.length - 1] + glyphWidths[glyphWidths.length - 1];
    const width = Math.max(128, Math.ceil(lastEnd + 16));
    const data = createSolidCanvas(width, 48, bg);
    for (let i = 0; i < glyphCentersX.length; i++) {
        paintRect(data, width, glyphCentersX[i], 8, glyphCentersX[i] + glyphWidths[i], 40, fg);
    }
    return {width, data};
}

function runWhitespaceSpuriousSpaceCase(
    rawText: string,
    charTimeline: ReadonlyArray<{ch: string; t: number}>,
    cropWidth: number,
    cropData: Uint8ClampedArray,
    spacePeaks: readonly {t: number; prob: number}[],
): string {
    const classes = MANGA_RECOGNITION_WHITESPACE_LIMITS.classes;
    const dictionary = Array.from({length: classes}, (_, i) => (i === 0 || i === classes - 1 ? '' : String.fromCharCode(65 + (i % 26))));
    const charToClass = new Map<string, number>();
    let nextClass = 1;
    for (const entry of charTimeline) {
        if (!charToClass.has(entry.ch)) {
            dictionary[nextClass] = entry.ch;
            charToClass.set(entry.ch, nextClass);
            nextClass++;
        }
    }

    const paddedWidth = Math.ceil(cropWidth / 64) * 64;
    const T = Math.ceil(paddedWidth / 8);
    const logits = new Float32Array(T * classes);
    for (let t = 0; t < T; t++) logits[t * classes] = 0.9; // blank default
    for (const entry of charTimeline) {
        const cls = charToClass.get(entry.ch)!;
        logits[entry.t * classes] = 0.01;
        logits[entry.t * classes + cls] = 0.95;
    }
    for (const peak of spacePeaks) {
        if (peak.t >= 0 && peak.t < T) {
            logits[peak.t * classes + classes - 1] = peak.prob;
            if (peak.prob > 0.5) logits[peak.t * classes] = 0.05;
        }
    }

    const box = {width: cropWidth, height: 48};
    const inputToken = {};
    const ws = createMangaRecognitionWhitespace();
    ws.beginPage();
    ws.beginRun({
        boxes: [box],
        batchSize: 1,
        dictionary,
        supportedPerBox: true,
        sourceRatioOne: true,
    });
    ws.observeBorrowedRead(0, cropWidth, 48, cropData);
    ws.bindInput(inputToken, {readIndices: [0], resizedWidths: [cropWidth], paddedWidth, height: 48});
    ws.observeOutput(inputToken, {dims: [1, T, classes], data: logits});
    const out = ws.applyToSdkResults([{text: rawText, box}]);
    return out[0].text;
}

describe('Image translation first-principles regression harness (Pair 1/2/3)', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    describe('Pair 2 — clipped AI/MCJ headline, descenders & blue highlight fringe', () => {
        it('stitches clipped "AI" (y1=167) with "Model Company, Jensen" despite 1px AA vertical stem at x=120', () => {
            const width = 940;
            const height = 220;
            const pixels = createSolidCanvas(width, height, NEAR_WHITE_254);

            // Clipped "AI" with dark bottom edge rows at y=166..167 (poisoning altBg to ~[98,98,98] in close ring).
            paintSyntheticGlyphs(pixels, width, {x0: 28, y0: 118, x1: 95, y1: 169}, [9, 9, 9, 255], 18, 8);
            paintRect(pixels, width, 32, 166, 92, 168, [98, 98, 98, 255]);

            // 1px AA vertical stem of bold "M" right outside h2b x0=121 at x=120 (46/53 rows, RGB 235 vs 254).
            paintRect(pixels, width, 120, 118, 121, 164, [235, 235, 235, 255]);
            paintSyntheticGlyphs(pixels, width, {x0: 121, y0: 115, x1: 911, y1: 168}, [9, 9, 9, 255], 24, 6);

            const items = [
                makeOcrItem('AI', 28, 118, 95, 167),
                makeOcrItem('Model Company, Jensen', 121, 115, 911, 168),
            ];
            const layout = runLayoutPipeline(items, width, height, pixels);
            expect(layout.paragraphs).toHaveLength(1);
            expect(layout.paragraphs[0].text).toBe('AI Model Company, Jensen');
        });

        it('erases clipped MCJ descenders (p, y, ,) extending 13px below OCR y1', () => {
            const width = 420;
            const height = 220;
            const pixels = createSolidCanvas(width, height, NEAR_WHITE_254);
            const lineBox: Box = {x0: 40, y0: 115, x1: 360, y1: 168};
            paintSyntheticGlyphs(pixels, width, lineBox, [12, 12, 12, 255], 22, 6);
            // Connected descender tails (`p`, `y`, `,`) running 13px below y1=168 to y=181.
            paintRect(pixels, width, 110, 164, 115, 181, [12, 12, 12, 255]); // p stem
            paintRect(pixels, width, 210, 164, 215, 180, [12, 12, 12, 255]); // y tail
            paintRect(pixels, width, 206, 177, 212, 181, [12, 12, 12, 255]); // y curve
            paintRect(pixels, width, 290, 165, 294, 178, [12, 12, 12, 255]); // comma

            const out = runUnifiedBackgroundRepairSync(pixels, width, height, [{bbox: lineBox, sourceBoxes: [lineBox]}]);
            const remaining = countDarkResidual(out.pixels, width, 40, 169, 360, 183, 200, false);
            expect(remaining).toBe(0);
        });

        it('does not emit barrier-veto on Pair 2 blue highlight AA top fringe [238,247,254] vs [252,252,252]', () => {
            const width = 1036;
            const height = 580;
            const pixels = createSolidCanvas(width, height, NEAR_WHITE_252);
            // Two stacked lines where blue highlight spans across most of b1 and b2.
            paintRect(pixels, width, 30, 474, 914, 502, PAIR2_BLUE_A);
            paintRect(pixels, width, 29, 513, 993, 543, PAIR2_BLUE_B);
            // 1px AA fringe along top edge of b2 highlight at y=512 (matches real pair2 diagnostic).
            paintRect(pixels, width, 29, 512, 993, 513, PAIR2_BLUE_FRINGE);
            paintSyntheticGlyphs(pixels, width, {x0: 30, y0: 474, x1: 914, y1: 501}, [24, 29, 36, 255], 16, 3);
            paintSyntheticGlyphs(pixels, width, {x0: 29, y0: 515, x1: 993, y1: 542}, [22, 29, 41, 255], 16, 3);

            const items = [
                makeOcrItem('NVIDIA CEO Jensen Huang said the company will become a frontier AI model', 30, 474, 914, 501),
                makeOcrItem('company during an interview on the No Priors podcast. According to PANews, citing', 29, 515, 993, 542),
            ];
            const layout = runLayoutPipeline(items, width, height, pixels);
            expect(layout.paragraphs).toHaveLength(1);
            expect(layout.paragraphs[0].sourceBoxes).toHaveLength(2);
        });

        it('inpaints text on blue highlight + AA fringe without hollow blue frame or 45-degree diffusion bleed', () => {
            const width = 420;
            const height = 100;
            const pixels = createSolidCanvas(width, height, NEAR_WHITE_252);
            // Blue highlight spans x=20..300, y=30..62; white occupies x=300..400.
            paintRect(pixels, width, 20, 31, 300, 62, PAIR2_BLUE_B);
            paintRect(pixels, width, 20, 30, 300, 31, PAIR2_BLUE_FRINGE);
            paintSyntheticGlyphs(pixels, width, {x0: 24, y0: 32, x1: 380, y1: 59}, [22, 29, 41, 255], 14, 3);
            applyJpegJitter(pixels, width, 0, 0, width, height, 2);

            const lineBox: Box = {x0: 24, y0: 32, x1: 380, y1: 59};
            const out = runUnifiedBackgroundRepairSync(pixels, width, height, [{bbox: lineBox, sourceBoxes: [lineBox]}]);

            // Zero dark ink left in text row.
            expect(countDarkResidual(out.pixels, width, 24, 32, 380, 59, 180, false)).toBe(0);
            // Entire blue highlight interior (excluding 1px AA border) stays blue (no hollow frame / diagonal white triangle).
            let blueCount = 0;
            let total = 0;
            for (let y = 33; y < 60; y++) {
                for (let x = 24; x < 296; x++) {
                    const o = (y * width + x) * 4;
                    total++;
                    if (isBlueHighlight(out.pixels[o], out.pixels[o + 1], out.pixels[o + 2])) blueCount++;
                }
            }
            expect(blueCount / total).toBeGreaterThanOrEqual(0.995);
            // White right side must not turn blue across the split edge.
            let leakedBlue = 0;
            for (let y = 33; y < 60; y++) {
                for (let x = 304; x < 380; x++) {
                    const o = (y * width + x) * 4;
                    if (isBlueHighlight(out.pixels[o], out.pixels[o + 1], out.pixels[o + 2])) leakedBlue++;
                }
            }
            expect(leakedBlue).toBe(0);
        });
    });

    describe('Pair 3 — yellow highlight split, dead-zone gap, height perturbation & BINANCE logo', () => {
        it('preserves >= 99.5% of yellow highlight and leaves zero black streaks on tight white-right split with clipped descenders', () => {
            const width = 480;
            const height = 100;
            const pixels = createSolidCanvas(width, height, WHITE);
            // Yellow highlight covers x=20..360, y=28..67; white right split covers x=360..460.
            paintRect(pixels, width, 20, 28, 360, 67, PAIR3_YELLOW);
            const tightBox: Box = {x0: 24, y0: 34, x1: 440, y1: 61};
            paintSyntheticGlyphs(pixels, width, tightBox, [25, 25, 20, 255], 14, 3);
            // Clipped descenders (p, y, g) protruding below tight OCR y1=61 to y=66.
            paintRect(pixels, width, 90, 58, 93, 66, [25, 25, 20, 255]);
            paintRect(pixels, width, 180, 58, 183, 66, [25, 25, 20, 255]);
            paintRect(pixels, width, 260, 58, 263, 66, [25, 25, 20, 255]);
            paintRect(pixels, width, 390, 58, 393, 66, [25, 25, 20, 255]); // descender on white side
            applyJpegJitter(pixels, width, 0, 0, width, height, 2);

            const out = runUnifiedBackgroundRepairSync(pixels, width, height, [{bbox: tightBox, sourceBoxes: [tightBox]}]);

            const darkYellow = countDarkResidual(out.pixels, width, 20, 28, 360, 67, 180, true);
            const darkWhite = countDarkResidual(out.pixels, width, 360, 28, 445, 67, 180, false);
            expect(darkYellow).toBe(0);
            expect(darkWhite).toBe(0);

            const yellowTotal = (358 - 22) * (65 - 30);
            const yellowKept = countYellowPixels(out.pixels, width, 22, 30, 358, 65);
            expect(yellowKept / yellowTotal).toBeGreaterThanOrEqual(0.995);
        });

        it('merges p4_5 -> p4_6 despite 1 AA row on gap top and pure-white inner corridor (dead-zone paradox)', () => {
            const width = 1000;
            const height = 200;
            const pixels = createSolidCanvas(width, height, WHITE);
            const p45: Box = {x0: 40, y0: 40, x1: 960, y1: 66};
            const p46: Box = {x0: 40, y0: 86, x1: 960, y1: 112};
            paintSyntheticGlyphs(pixels, width, p45, [20, 20, 20, 255], 16, 3);
            paintSyntheticGlyphs(pixels, width, p46, [20, 20, 20, 255], 16, 3);
            // clearance = max(2, min(5, floor((86 - 66 - 2) / 2))) = 5 -> gap window y=71..81
            // Exact Pair 3 AA tail at top of gap window while inner corridor (y=73..79) stays pure [255,255,255].
            paintRect(pixels, width, 300, 71, 302, 72, [243, 243, 243, 255]);
            paintRect(pixels, width, 420, 72, 422, 73, [246, 246, 246, 255]);

            const items = [
                makeOcrItem('agent, intermediary or delegate as we in our sole and absolute discretion deem fit', 40, 40, 960, 66),
                makeOcrItem('the provision of any Binance Services. Where any additional terms apply to your use', 40, 86, 960, 112),
            ];
            const layout = runLayoutPipeline(items, width, height, pixels);
            expect(layout.paragraphs).toHaveLength(1);
        });

        it('keeps "Services." (p3_4) grouped with p3_3 across shrink perturbation in [-4..+4]', () => {
            const width = 900;
            const height = 200;
            for (const shrink of [-4, -3, -2, -1, 0, 1, 2, 3, 4]) {
                const pixels = createSolidCanvas(width, height, WHITE);
                // Realistic fixed ink pixels: body line p3_3 has x-height + descender (y=40..72),
                // short final line "Services." has cap/x-height with no descender (y=86..111).
                paintSyntheticGlyphs(pixels, width, {x0: 40, y0: 40, x1: 860, y1: 65}, [20, 20, 20, 255], 16, 3);
                paintRect(pixels, width, 120, 65, 123, 72, [20, 20, 20, 255]); // descender on p3_3
                paintSyntheticGlyphs(pixels, width, {x0: 41, y0: 86, x1: 163, y1: 111}, [20, 20, 20, 255], 16, 3);

                const items = [
                    makeOcrItem('Terms or as otherwise required by or agreed with Binance Bhutan in connection with', 40, 40 + shrink, 860, 72 - shrink),
                    makeOcrItem('Services.', 41, 86 + shrink, 163, 111 - shrink),
                ];
                const layout = runLayoutPipeline(items, width, height, pixels);
                expect(layout.paragraphs, `expected 1 paragraph at shrink=${shrink}`).toHaveLength(1);
            }
        });

        // Baseline failure: `trimLeadingUiChrome` requires achromatic body (`meanRunChroma(body) <= 24`),
        // so the chromatic gold hollow BINANCE diamond next to chromatic gold "BINANCE" word is never separated.
        it('separates BINANCE hollow chromatic diamond from chromatic text word', () => {
            const width = 620;
            const height = 160;
            const pixels = createSolidCanvas(width, height, WHITE);
            const box: Box = {x0: 40, y0: 20, x1: 576, y1: 128};

            // Hollow chromatic gold diamond (108x108) on left x=40..148, 15px gap x=149..163.
            paintHollowDiamond(pixels, width, 94, 74, 52, 12, BINANCE_GOLD);
            // Chromatic gold letters "BINANCE" across x=164..575.
            const letterStarts = [164, 224, 260, 326, 392, 458, 520];
            for (const lx of letterStarts) {
                paintRect(pixels, width, lx, 44, lx + 12, 104, BINANCE_GOLD);
                paintRect(pixels, width, lx, 44, lx + 38, 56, BINANCE_GOLD);
                paintRect(pixels, width, lx, 70, lx + 34, 80, BINANCE_GOLD);
                paintRect(pixels, width, lx, 92, lx + 38, 104, BINANCE_GOLD);
            }

            const probabilities = new Float32Array(width * height);
            for (let y = box.y0; y < box.y1; y++) {
                for (let x = box.x0; x < box.x1; x++) {
                    // Typical DBNet bridge probability (0.40) across 15px gap next to 108px logo.
                    probabilities[y * width + x] = x >= 149 && x < 164 ? 0.40 : 0.78;
                }
            }

            const parts = splitHorizontalDetectionBoxWithBounds(box, {
                probabilities,
                mapWidth: width,
                mapHeight: height,
                pixels: {data: pixels, width, height},
            });

            const textPart = parts[parts.length - 1];
            expect(textPart.bbox.x0).toBeGreaterThanOrEqual(160);
            expect(textPart.hardBounds?.left).toBeDefined();
            expect(textPart.hardBounds!.left!).toBeGreaterThanOrEqual(148);
        });
    });

    describe('Pair 3 — ultra-wide recognition pre-split & spurious space pruning', () => {
        // Baseline failure: `buildDirectRecognitionBatches` scales a 1412x32 (aspect 44.1x) line directly
        // to resizedWidth=2118 (paddedWidth=2176) without pre-splitting to resizedWidth <= 960.
        it('pre-splits ultra-wide aspect 44x line so every recognition crop has resizedWidth <= 960', () => {
            const width = 1530;
            const height = 80;
            const pixels = createSolidCanvas(width, height, WHITE);
            paintSyntheticGlyphs(pixels, width, {x0: 60, y0: 24, x1: 1472, y1: 56}, DARK_INK, 12, 3);

            const batches = buildDirectRecognitionBatches(
                pixels,
                width,
                height,
                [{x: 60, y: 24, width: 1412, height: 32}],
                {batchSize: 16, widthBucket: 64, order: 'bgr'},
            );

            expect(batches.length).toBeGreaterThanOrEqual(1);
            for (const batch of batches) {
                for (const resizedWidth of batch.receipt.resizedWidths) {
                    expect(resizedWidth).toBeLessThanOrEqual(960);
                }
            }
        });

        // Baseline failure: `pruneSpuriousInjectedSpaces` checks `/^[A-Za-z]$/u && /^[a-z]$/u`,
        // refusing uppercase-uppercase ("N VIDIA") and uppercase-digit ("A 0178104K") spurious gaps.
        it('prunes spurious injected space inside uppercase brand token "N VIDIA"', () => {
            // Synthetic crop with narrow 2px gap between N and V, wide 10px word gaps between words.
            // Characters: N(10) _2 V(10) _2 I(4) _2 D(10) _2 I(4) _2 A(10) _10 C(10) _2 E(10) _2 O(10) _10 O(10) _2 K(10)
            const xs = [10, 22, 34, 40, 52, 58, 78, 90, 102, 122, 134];
            const ws = [10, 10, 4, 10, 4, 10, 10, 10, 10, 10, 10];
            const {width, data} = buildTextCrop48(xs, ws);
            const timeline = [
                {ch: 'N', t: 1},
                {ch: 'V', t: 3},
                {ch: 'I', t: 4},
                {ch: 'D', t: 5},
                {ch: 'I', t: 7},
                {ch: 'A', t: 8},
                {ch: 'C', t: 10},
                {ch: 'E', t: 12},
                {ch: 'O', t: 13},
                {ch: 'O', t: 16},
                {ch: 'K', t: 18},
            ];
            const result = runWhitespaceSpuriousSpaceCase(
                'N VIDIA CEO OK',
                timeline,
                width,
                data,
                [
                    {t: 2, prob: 0.001}, // spurious N|V gap (zero space probability)
                    {t: 9, prob: 0.92},  // real word gap before CEO
                    {t: 15, prob: 0.92}, // real word gap before OK
                ],
            );
            expect(result).toBe('NVIDIA CEO OK');
        });

        it('prunes spurious injected space inside alphanumeric ID "A 0178104K"', () => {
            const xs = [10, 22, 32, 42, 52, 62, 72, 82, 92, 112, 124, 136, 156, 168];
            const ws = [10, 8, 8, 8, 8, 8, 8, 8, 8, 10, 10, 10, 10, 10];
            const {width, data} = buildTextCrop48(xs, ws);
            const timeline = [
                {ch: 'A', t: 1},
                {ch: '0', t: 3},
                {ch: '1', t: 4},
                {ch: '7', t: 5},
                {ch: '8', t: 7},
                {ch: '1', t: 8},
                {ch: '0', t: 9},
                {ch: '4', t: 10},
                {ch: 'K', t: 12},
                {ch: 'i', t: 14},
                {ch: 'd', t: 16},
                {ch: 's', t: 17},
                {ch: 'o', t: 20},
                {ch: 'k', t: 21},
            ];
            const result = runWhitespaceSpuriousSpaceCase(
                'A 0178104K ids ok',
                timeline,
                width,
                data,
                [
                    {t: 2, prob: 0.001}, // spurious A|0 gap
                    {t: 13, prob: 0.92}, // real gap after K
                    {t: 19, prob: 0.92}, // real gap before ok
                ],
            );
            expect(result).toBe('A0178104K ids ok');
        });
    });

    describe('Typography — CJK wrapping, punctuation guard, unified font scale & highlight stroke', () => {
        it('avoids mid-word CJK splits on paragraphs longer than 4 lines', () => {
            const text = '人工智能模型开发公司表示将继续优化自然语言处理和计算机视觉系统，并在全球范围内推动深度学习技术与产品落地应用。';
            const forbiddenSplits = [
                '人|工', '智|能', '模|型', '开|发', '公|司', '表|示', '继|续',
                '自|然', '语|言', '处|理', '计|算', '视|觉', '系|统',
                '全|球', '范|围', '推|动', '深|度', '学|习', '技|术', '产|品', '落|地', '应|用',
            ];
            const wordSegmenter = new Intl.Segmenter('zh-CN', {granularity: 'word'});
            const wordBoundaries = new Set<number>();
            let cursor = 0;
            for (const part of wordSegmenter.segment(text)) {
                cursor += part.segment.length;
                wordBoundaries.add(cursor);
            }
            const ctx = createMonospaceMeasureCtx(1.0);
            const layout = layoutImageTextSecant(ctx, {
                text,
                width: 100,
                height: 120,
                maxFontSize: 11,
                fontFamily: 'sans-serif',
            });

            expect(layout.lines.length).toBeGreaterThan(4);
            let offset = 0;
            for (let i = 0; i + 1 < layout.lines.length; i++) {
                offset += layout.lines[i].length;
                expect(wordBoundaries.has(offset), `non-word-boundary break at offset ${offset}: ${layout.lines[i]}|${layout.lines[i + 1]}`).toBe(true);
                const seam = `${layout.lines[i].slice(-2)}|${layout.lines[i + 1].slice(0, 2)}`;
                const endsAndStarts = forbiddenSplits.filter(pair => {
                    const [left, right] = pair.split('|');
                    return layout.lines[i].endsWith(left) && layout.lines[i + 1].startsWith(right);
                });
                expect(endsAndStarts, `mid-word CJK split at seam ${seam}`).toHaveLength(0);
            }
        });

        it('never leaves leading fullwidth period "。" at line start for " 。Next" inputs', () => {
            const leadingTokens = tokenizeForImageWrap(' 。Next');
            expect(leadingTokens.some(token => /^。+\S/u.test(token))).toBe(false);
            const bound = tokenizeForImageWrap('Hello 。Next sentence');
            expect(bound.some(token => token.startsWith('。'))).toBe(false);
            const ctx = createMonospaceMeasureCtx(0.6);
            const layout = layoutImageTextSecant(ctx, {
                text: 'Hello 。Next sentence',
                width: 40,
                height: 80,
                maxFontSize: 12,
                fontFamily: 'sans-serif',
            });
            for (const line of layout.lines) {
                expect(line.trimStart().startsWith('。'), `line "${line}" starts with 。`).toBe(false);
            }
        });

        it('uses a unified font-size cap across <4-line and >=4-line paragraphs of identical line height', async () => {
            vi.doMock('@/src/features/image-translation/runtime/offscreen/mangaInferenceClient', () => ({
                mangaInferenceClient: {
                    prepareTextSegmentation: vi.fn(async () => false),
                    segmentText: vi.fn(),
                    setBackend: vi.fn(),
                },
            }));
            vi.doMock('@/src/features/image-translation/ocr/mangaOcr', () => ({
                mangaOcrRuntime: {
                    recognize: vi.fn(async () => {
                        const items = [
                            // 3-line paragraph (line height 32)
                            {text: 'Alpha one text line', bbox: {x0: 20, y0: 20, x1: 300, y1: 52}, fontSize: 32},
                            {text: 'Beta two text line', bbox: {x0: 20, y0: 62, x1: 300, y1: 94}, fontSize: 32},
                            {text: 'Gamma three line.', bbox: {x0: 20, y0: 104, x1: 220, y1: 136}, fontSize: 32},
                            // 4-line paragraph (identical line height 32)
                            {text: 'Delta four text line', bbox: {x0: 20, y0: 220, x1: 300, y1: 252}, fontSize: 32},
                            {text: 'Epsilon five text line', bbox: {x0: 20, y0: 262, x1: 300, y1: 294}, fontSize: 32},
                            {text: 'Zeta six text line', bbox: {x0: 20, y0: 304, x1: 300, y1: 336}, fontSize: 32},
                            {text: 'Eta seven line.', bbox: {x0: 20, y0: 346, x1: 220, y1: 378}, fontSize: 32},
                        ];
                        return Object.assign(items, {isOpaque: true});
                    }),
                },
            }));
            vi.doMock('@/src/features/image-translation/inpainting/mangaInpainting', () => ({
                mangaInpaintingRuntime: {repair: vi.fn(), prewarm: vi.fn()},
            }));
            vi.doMock('@/src/features/image-translation/rendering/imageTextFont', async importOriginal => ({
                ...(await importOriginal<typeof import('@/src/features/image-translation/rendering/imageTextFont')>()),
                prepareRareImageFont: vi.fn(async () => undefined),
            }));
            vi.doMock('@/src/features/image-translation/ocr/ocrRuntime', async importOriginal => ({
                ...(await importOriginal<typeof import('@/src/features/image-translation/ocr/ocrRuntime')>()),
                recognizeImage: vi.fn(),
            }));
            vi.doMock('@/src/features/image-translation/core/imageEncoding', () => ({
                encodeImageCanvas: vi.fn(async () => 'data:image/png;base64,ok'),
            }));

            const width = 400;
            const height = 420;
            const pixels = createSolidCanvas(width, height, WHITE);
            const boxes: Box[] = [
                {x0: 20, y0: 20, x1: 300, y1: 52},
                {x0: 20, y0: 62, x1: 300, y1: 94},
                {x0: 20, y0: 104, x1: 220, y1: 136},
                {x0: 20, y0: 220, x1: 300, y1: 252},
                {x0: 20, y0: 262, x1: 300, y1: 294},
                {x0: 20, y0: 304, x1: 300, y1: 336},
                {x0: 20, y0: 346, x1: 220, y1: 378},
            ];
            for (const box of boxes) paintSyntheticGlyphs(pixels, width, box, DARK_INK, 14, 3);
            const canvas = {
                width: 0,
                height: 0,
                lang: '',
                context: {
                    font: '',
                    direction: 'ltr',
                    textAlign: 'left',
                    textBaseline: 'alphabetic',
                    fillStyle: '',
                    strokeStyle: '',
                    lineWidth: 0,
                    lineJoin: 'round',
                    save: vi.fn(),
                    restore: vi.fn(),
                    beginPath: vi.fn(),
                    rect: vi.fn(),
                    clip: vi.fn(),
                    fillText: vi.fn(),
                    strokeText: vi.fn(),
                    drawImage: vi.fn(),
                    getImageData: vi.fn(() => ({data: pixels})),
                    putImageData: vi.fn(),
                    measureText: vi.fn((text: string) => {
                        const m = /(\d+(?:\.\d+)?)px/u.exec(canvas.context.font);
                        const size = m ? Number(m[1]) : 16;
                        return {
                            width: text.length * size * 0.5,
                            actualBoundingBoxLeft: 0,
                            actualBoundingBoxRight: text.length * size * 0.5,
                            actualBoundingBoxAscent: size * 0.72,
                            actualBoundingBoxDescent: size * 0.2,
                        };
                    }),
                },
                getContext: vi.fn(() => canvas.context),
                toDataURL: vi.fn(() => 'data:image/png;base64,ok'),
            };
            class MockImage {
                width = width;
                height = height;
                naturalWidth = width;
                naturalHeight = height;
                onload: (() => void) | null = null;
                onerror: (() => void) | null = null;
                private _src = '';
                get src() { return this._src; }
                set src(v: string) {
                    this._src = v;
                    if (v) queueMicrotask(() => this.onload?.());
                }
            }
            vi.stubGlobal('Image', MockImage);
            vi.stubGlobal('document', {createElement: vi.fn(() => canvas)});

            const {
                configureImageOffscreenBackgroundRuntime,
                translateImageInOffscreen,
            } = await import('@/src/features/image-translation/runtime/offscreen/offscreenRuntime');
            configureImageOffscreenBackgroundRuntime({
                sendMessage(message, callback) {
                    const msg = message as {type?: string; texts?: string[]};
                    if (msg.type === 'fluentReadImageTranslateTexts' && Array.isArray(msg.texts)) {
                        callback({
                            success: true,
                            translations: msg.texts.map(() => 'Short ok.'),
                            targetLanguage: 'zh-CN',
                        });
                        return;
                    }
                    callback({success: true});
                },
            });

            const result = await translateImageInOffscreen('data:image/png;base64,src', 'en', 'fixture');

            const blocks = result.renderPlan?.textBlocks ?? [];
            expect(blocks).toHaveLength(2);
            const [shortPara, longPara] = blocks;
            expect(Math.abs(shortPara.fontSize - longPara.fontSize)).toBeLessThanOrEqual(0.5);
        });

        it('suppresses white halo strokeText when dark ink already has high contrast over yellow highlight', async () => {
            const width = 200;
            const height = 40;
            const strokeText = vi.fn();
            const fillText = vi.fn();
            const ctx = {
                font: '',
                direction: 'ltr',
                textAlign: 'left',
                textBaseline: 'alphabetic',
                fillStyle: '',
                strokeStyle: '',
                lineWidth: 0,
                lineJoin: 'round',
                save: vi.fn(),
                restore: vi.fn(),
                beginPath: vi.fn(),
                rect: vi.fn(),
                clip: vi.fn(),
                drawImage: vi.fn(),
                fillRect: vi.fn(),
                strokeText,
                fillText,
                measureText: vi.fn((text: string) => {
                    const m = /(\d+(?:\.\d+)?)px/u.exec(ctx.font);
                    const size = m ? Number(m[1]) : 16;
                    const w = text.length * size * 0.55;
                    return {
                        width: w,
                        actualBoundingBoxLeft: 0,
                        actualBoundingBoxRight: w,
                        actualBoundingBoxAscent: size * 0.72,
                        actualBoundingBoxDescent: size * 0.2,
                    };
                }),
            } as unknown as CanvasRenderingContext2D;

            const plan = await buildImageRenderPlan({
                layout: {
                    width,
                    height,
                    isOpaquePage: true,
                    lines: [],
                    columns: [],
                    paragraphs: [{
                        id: 0,
                        text: 'Binance Asia',
                        bbox: {x0: 10, y0: 6, x1: 190, y1: 34},
                        rawBox: {x0: 10, y0: 6, x1: 190, y1: 34},
                        lineIds: [],
                        sourceBoxes: [{x0: 10, y0: 6, x1: 190, y1: 34}],
                        primaryBg: [PAIR3_YELLOW[0], PAIR3_YELLOW[1], PAIR3_YELLOW[2]],
                        inkColor: [DARK_INK[0], DARK_INK[1], DARK_INK[2]],
                        xHeight: 12,
                        capHeight: 16,
                        baselinePitch: 0,
                        fontWeight: 400,
                        fontStyle: 'sans',
                        align: 'left',
                        columnId: 0,
                    }],
                },
                repair: {
                    paragraphBackgroundKinds: {0: 'highlight-segments'},
                },
                translations: ['Binance Asia'],
                measureCtx: ctx,
            });

            expect(plan.textBlocks).toHaveLength(1);
            expect(plan.textBlocks[0].drawStroke).toBe(false);
            expect(plan.textBlocks[0].strokeColor).toBeUndefined();

            synthesizeCompositeCanvas(ctx, width, height, {} as HTMLCanvasElement, plan);

            expect(fillText).toHaveBeenCalled();
            expect(strokeText).not.toHaveBeenCalled();
        });
    });
});
