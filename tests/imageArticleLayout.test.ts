import {describe, expect, it} from 'vitest';
import type {ImageBox, ImageRgb, LayoutParagraph, PageLayoutIR} from '@/src/features/image-translation/core/sceneIr';
import {analyzePageGlyphs} from '@/src/features/image-translation/layout/pageGlyphDecomposition';
import {analyzePageLayoutIR} from '@/src/features/image-translation/layout/pageLayoutTree';
import {inferPageAlignments} from '@/src/features/image-translation/layout/pageAlignment';
import {analyzeArticleLayout} from '@/src/features/image-translation/layout/articleLayout';

interface Canvas {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8ClampedArray;
}

const WHITE: ImageRgb = [255, 255, 255];
const BLACK: ImageRgb = [20, 22, 26];
const GREY_PILL: ImageRgb = [234, 237, 239];
const BLUE_PILL: ImageRgb = [37, 99, 235];
const YELLOW_HL: ImageRgb = [252, 252, 8];
const PURPLE_URL: ImageRgb = [108, 43, 217];
const BORDER_GREY: ImageRgb = [160, 165, 170];

function makeCanvas(width: number, height: number, bg: ImageRgb = WHITE): Canvas {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
        const o = i * 4;
        data[o] = bg[0];
        data[o + 1] = bg[1];
        data[o + 2] = bg[2];
        data[o + 3] = 255;
    }
    return {width, height, data};
}

function fillRect(canvas: Canvas, x0: number, y0: number, x1: number, y1: number, rgb: ImageRgb): void {
    for (let y = Math.max(0, y0); y < Math.min(canvas.height, y1); y += 1) {
        for (let x = Math.max(0, x0); x < Math.min(canvas.width, x1); x += 1) {
            const o = (y * canvas.width + x) * 4;
            canvas.data[o] = rgb[0];
            canvas.data[o + 1] = rgb[1];
            canvas.data[o + 2] = rgb[2];
            canvas.data[o + 3] = 255;
        }
    }
}

function drawRoundedBorder(canvas: Canvas, x0: number, y0: number, x1: number, y1: number, rgb: ImageRgb): void {
    fillRect(canvas, x0, y0, x1, y0 + 1, rgb);
    fillRect(canvas, x0, y1 - 1, x1, y1, rgb);
    fillRect(canvas, x0, y0, x0 + 1, y1, rgb);
    fillRect(canvas, x1 - 1, y0, x1, y1, rgb);
}

function drawTextStems(
    canvas: Canvas,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: ImageRgb,
    options: {stemW?: number; pitch?: number} = {},
): void {
    const stemW = options.stemW ?? 2;
    const pitch = options.pitch ?? 8;
    for (let x = x0; x + stemW <= x1; x += pitch) {
        fillRect(canvas, x, y0, x + stemW, y1, color);
    }
    // Ensure tight right edge matches x1.
    fillRect(canvas, Math.max(x0, x1 - stemW), y0, x1, y1, color);
}

function drawPill(
    canvas: Canvas,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    bg: ImageRgb,
    textColor: ImageRgb,
    padX = 8,
    padY = 4,
): ImageBox {
    fillRect(canvas, x0, y0, x1, y1, bg);
    const tx0 = x0 + padX;
    const ty0 = y0 + padY;
    const tx1 = x1 - padX;
    const ty1 = y1 - padY;
    drawTextStems(canvas, tx0, ty0, tx1, ty1, textColor, {stemW: 2, pitch: 6});
    return {x0: tx0, y0: ty0, x1: tx1, y1: ty1};
}

function makePara(id: number, bbox: ImageBox, overrides: Partial<LayoutParagraph> = {}): LayoutParagraph {
    return {
        id,
        text: `paragraph-${id}`,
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

function makeIr(width: number, height: number, paragraphs: readonly LayoutParagraph[]): PageLayoutIR {
    return {
        width,
        height,
        isOpaquePage: true,
        lines: [],
        paragraphs,
        columns: paragraphs.length > 0 ? [{
            id: 0,
            bbox: {x0: 0, y0: 0, x1: width, y1: height},
            paragraphIds: paragraphs.map(p => p.id),
            depth: 0,
            splitAxis: 'leaf',
        }] : [],
    };
}

describe('detectFilledBadgeContainer and badge isolation', () => {
    it('detects light-grey and solid-blue pills with safe rounded-corner horizontal inset', () => {
        const canvas = makeCanvas(500, 120, WHITE);
        const greyText = drawPill(canvas, 40, 20, 160, 44, GREY_PILL, BLACK, 8, 4);
        const blueText = drawPill(canvas, 200, 20, 300, 44, BLUE_PILL, WHITE, 8, 4);
        const narrowPadClean = drawPill(canvas, 40, 70, 100, 92, GREY_PILL, BLACK, 2, 2);
        // Pill flush at x=1 so rawLeft=0 and beyondX=-1 (tests image-edge boundary safety).
        const nearEdgePill = drawPill(canvas, 1, 96, 71, 118, BLUE_PILL, WHITE, 6, 4);

        const result = analyzePageGlyphs(canvas.data, canvas.width, canvas.height, [
            {text: 'Human Detected', bbox: greyText},
            {text: 'Discussion', bbox: blueText},
            {text: 'Tag', bbox: narrowPadClean},
            {text: 'EdgeOk', bbox: nearEdgePill},
        ]);

        expect(result.lines[0].isBadgeContainer).toBe(true);
        expect(result.lines[0].containerBox).toEqual({x0: 43, y0: 20, x1: 157, y1: 44});
        expect(result.lines[1].isBadgeContainer).toBe(true);
        expect(result.lines[1].containerBox).toEqual({x0: 203, y0: 20, x1: 297, y1: 44});
        expect(result.lines[2].isBadgeContainer).toBe(true);
        expect(result.lines[2].containerBox).toEqual({x0: 42, y0: 70, x1: 98, y1: 92});
        expect(result.lines[3].isBadgeContainer).toBe(true);
        expect(result.lines[3].containerBox).toEqual({x0: 4, y0: 96, x1: 68, y1: 118});

        // Real JPEG-like grey pill with 1px glyph AA right outside tightBox + 2-3px outer feathering.
        const jpegCanvas = makeCanvas(400, 120, WHITE);
        fillRect(jpegCanvas, 40, 20, 180, 50, [227, 227, 227]);
        drawTextStems(jpegCanvas, 56, 28, 164, 42, BLACK, {stemW: 2, pitch: 8});
        // Add 1px AA ring outside text box on left/right/top/bottom.
        fillRect(jpegCanvas, 55, 28, 56, 42, [178, 178, 178]);
        fillRect(jpegCanvas, 164, 28, 165, 42, [178, 178, 178]);
        // Outer 2-3px JPEG feathering on left and right edges.
        fillRect(jpegCanvas, 39, 20, 40, 50, [236, 238, 237]);
        fillRect(jpegCanvas, 38, 20, 39, 50, [247, 249, 248]);
        fillRect(jpegCanvas, 180, 20, 181, 50, [236, 238, 237]);
        fillRect(jpegCanvas, 181, 20, 182, 50, [247, 249, 248]);

        // Real JPEG-like blue pill with white-text AA + JPEG ringing + chroma variance.
        fillRect(jpegCanvas, 210, 20, 360, 50, [42, 119, 202]);
        fillRect(jpegCanvas, 216, 22, 226, 48, [23, 123, 208]);
        drawTextStems(jpegCanvas, 230, 28, 340, 42, WHITE, {stemW: 2, pitch: 8});
        fillRect(jpegCanvas, 229, 28, 230, 42, [130, 195, 225]);
        fillRect(jpegCanvas, 228, 28, 229, 42, [46, 124, 170]);
        fillRect(jpegCanvas, 209, 20, 210, 50, [80, 118, 163]);
        fillRect(jpegCanvas, 208, 20, 209, 50, [126, 151, 182]);
        fillRect(jpegCanvas, 360, 20, 361, 50, [80, 118, 163]);
        fillRect(jpegCanvas, 361, 20, 362, 50, [126, 151, 182]);

        // 3 consecutive non-fill pixels directly outside tightBox fails latch and returns undefined.
        fillRect(jpegCanvas, 40, 70, 160, 100, [227, 227, 227]);
        drawTextStems(jpegCanvas, 56, 78, 144, 92, BLACK, {stemW: 2, pitch: 8});
        fillRect(jpegCanvas, 53, 78, 56, 92, [150, 150, 150]);

        const jpegResult = analyzePageGlyphs(jpegCanvas.data, jpegCanvas.width, jpegCanvas.height, [
            {text: 'Human Detected', bbox: {x0: 56, y0: 28, x1: 164, y1: 42}},
            {text: 'Discussion', bbox: {x0: 230, y0: 28, x1: 340, y1: 42}},
            {text: 'NoLatch', bbox: {x0: 56, y0: 78, x1: 144, y1: 92}},
        ]);
        expect(jpegResult.lines[0].isBadgeContainer).toBe(true);
        expect(jpegResult.lines[1].isBadgeContainer).toBe(true);
        expect(jpegResult.lines[2].isBadgeContainer).toBeUndefined();
    });

    it('rejects yellow highlight strips, 1px hollow frames, wide banners, tiny padding, edge clipping, and partial contrast borders', () => {
        const canvas = makeCanvas(400, 280, WHITE);

        // 1. White multi-word line with yellow highlight strip across middle portion.
        fillRect(canvas, 70, 16, 170, 40, YELLOW_HL);
        drawTextStems(canvas, 20, 20, 220, 36, BLACK, {stemW: 2, pitch: 8});

        // 2. 1px hollow grey wireframe box on white (no filled contrasting interior).
        drawRoundedBorder(canvas, 20, 60, 140, 88, BORDER_GREY);
        drawTextStems(canvas, 30, 66, 130, 82, BLACK, {stemW: 2, pitch: 8});

        // 3. Wide banner (>= 50% of page width).
        const wideText = drawPill(canvas, 20, 100, 260, 128, BLUE_PILL, WHITE, 8, 4);

        // 4. Pill with insufficient horizontal padding (< 2px).
        const tightPadText = drawPill(canvas, 20, 140, 110, 164, GREY_PILL, BLACK, 1, 4);

        // 5. Pill too tall (> lineH * 2.6).
        const tallText = drawPill(canvas, 200, 140, 280, 196, GREY_PILL, BLACK, 8, 22);

        // 6. Pill touching left edge of image (rawLeft < 0).
        const edgeText = drawPill(canvas, 0, 210, 90, 234, BLUE_PILL, WHITE, 6, 4);

        // 7. Pill with one non-contrasting outer side (bottom matches pill fill on left/right samples outside midX).
        fillRect(canvas, 140, 210, 240, 234, GREY_PILL);
        fillRect(canvas, 140, 234, 184, 244, GREY_PILL);
        fillRect(canvas, 196, 234, 240, 244, GREY_PILL);
        drawTextStems(canvas, 148, 214, 232, 230, BLACK, {stemW: 2, pitch: 6});

        // 8. Very short line height (< 6px).
        fillRect(canvas, 280, 210, 340, 222, GREY_PILL);
        drawTextStems(canvas, 286, 214, 334, 218, BLACK, {stemW: 2, pitch: 6});

        // 9. Pill with horizontal span exceeding maxSpanX (right edge way past lineW * 2.5).
        fillRect(canvas, 260, 60, 398, 86, GREY_PILL);
        drawTextStems(canvas, 266, 66, 286, 80, BLACK, {stemW: 2, pitch: 5});

        const result = analyzePageGlyphs(canvas.data, canvas.width, canvas.height, [
            {text: 'normal highlighted words', bbox: {x0: 20, y0: 20, x1: 220, y1: 36}},
            {text: 'Wireframe', bbox: {x0: 30, y0: 66, x1: 130, y1: 82}},
            {text: 'Too Wide Banner', bbox: wideText},
            {text: 'TightPad', bbox: tightPadText},
            {text: 'Tall', bbox: tallText},
            {text: 'Edge', bbox: edgeText},
            {text: 'OpenSide', bbox: {x0: 148, y0: 214, x1: 232, y1: 230}},
            {text: 'Tiny', bbox: {x0: 286, y0: 214, x1: 334, y1: 218}},
            {text: 'Far', bbox: {x0: 266, y0: 66, x1: 286, y1: 80}},
        ]);

        for (const line of result.lines) {
            expect(line.isBadgeContainer, `${line.text}: ${JSON.stringify(line.containerBox)} bg=${JSON.stringify(line.primaryBg)} sec=${JSON.stringify(line.secondaryBg)}`).toBeUndefined();
            expect(line.containerBox, line.text).toBeUndefined();
        }
    });

    it('rejects top/bottom/right open spans, insufficient vertical padding, and container width >= 50% after padding', () => {
        const canvas = makeCanvas(300, 260, WHITE);

        // Box with top reaching image edge (rawTop < 0).
        fillRect(canvas, 20, 0, 100, 24, GREY_PILL);
        drawTextStems(canvas, 26, 6, 94, 20, BLACK, {stemW: 2, pitch: 6});

        // Box with bottom reaching image edge (rawBottom >= height).
        fillRect(canvas, 20, 236, 100, 260, GREY_PILL);
        drawTextStems(canvas, 26, 240, 94, 254, BLACK, {stemW: 2, pitch: 6});

        // Box with right reaching image edge (rawRight >= width).
        fillRect(canvas, 220, 40, 300, 64, GREY_PILL);
        drawTextStems(canvas, 226, 44, 294, 60, BLACK, {stemW: 2, pitch: 6});

        // Box with zero top/bottom padding (topPad < 1).
        fillRect(canvas, 20, 80, 100, 96, GREY_PILL);
        drawTextStems(canvas, 26, 80, 94, 96, BLACK, {stemW: 2, pitch: 6});

        // Box with text < 50% width (140 < 150) but container >= 50% width (160 >= 150).
        fillRect(canvas, 20, 120, 180, 148, BLUE_PILL);
        drawTextStems(canvas, 30, 126, 170, 142, WHITE, {stemW: 2, pitch: 8});

        // Box whose outer top edge has breaks outside midX so rawTop stops at y=79 while side samples fail contrast.
        fillRect(canvas, 120, 80, 200, 104, GREY_PILL);
        fillRect(canvas, 125, 78, 155, 80, GREY_PILL);
        fillRect(canvas, 165, 78, 195, 80, GREY_PILL);
        drawTextStems(canvas, 128, 84, 192, 100, BLACK, {stemW: 2, pitch: 6});

        // Pill flush against canvas bottom at y=260? No, check a valid 1-pixel contrast outside top edge at y=0 (in-bounds check false).
        // Already covered by top/bottom checks above; test single-pixel thick border where beyondY hits bounds is safe via standard valid pill.
        const result = analyzePageGlyphs(canvas.data, canvas.width, canvas.height, [
            {text: 'TopEdge', bbox: {x0: 26, y0: 6, x1: 94, y1: 20}},
            {text: 'BotEdge', bbox: {x0: 26, y0: 240, x1: 94, y1: 254}},
            {text: 'RightEdge', bbox: {x0: 226, y0: 44, x1: 294, y1: 60}},
            {text: 'NoVertPad', bbox: {x0: 26, y0: 80, x1: 94, y1: 96}},
            {text: 'WidePad', bbox: {x0: 30, y0: 126, x1: 170, y1: 142}},
            {text: 'BrokenTop', bbox: {x0: 128, y0: 84, x1: 192, y1: 100}},
        ]);

        for (const line of result.lines) {
            expect(line.isBadgeContainer, `${line.text}: ${JSON.stringify(line.containerBox)}`).toBeUndefined();
        }
    });

    it('rejects box whose non-white interior contains secondaryBg highlight pixels', () => {
        const canvas = makeCanvas(300, 100, WHITE);
        // White primaryBg, yellow secondaryBg covering half of text box -> rejected as highlight strip.
        fillRect(canvas, 60, 20, 160, 50, YELLOW_HL);
        drawTextStems(canvas, 30, 26, 190, 44, BLACK, {stemW: 2, pitch: 8});
        // Also craft a compact container that has matching luminance secondaryBg INSIDE tightBox (diff >= 20 from GREY_PILL).
        const lightTint: ImageRgb = [252, 252, 160];
        fillRect(canvas, 40, 62, 140, 88, GREY_PILL);
        fillRect(canvas, 48, 66, 95, 84, lightTint);
        drawTextStems(canvas, 48, 66, 132, 82, BLACK, {stemW: 2, pitch: 6});

        const result = analyzePageGlyphs(canvas.data, canvas.width, canvas.height, [
            {text: 'half highlighted text', bbox: {x0: 30, y0: 26, x1: 190, y1: 44}},
            {text: 'MixedFill', bbox: {x0: 48, y0: 66, x1: 132, y1: 82}},
        ]);

        expect(result.lines[0].isBadgeContainer).toBeUndefined();
        expect(result.lines[1].isBadgeContainer, `bg=${JSON.stringify(result.lines[1].primaryBg)} sec=${JSON.stringify(result.lines[1].secondaryBg)}`).toBeUndefined();
    });

    it('stitches split lines inside the same pill container while isolating separate pills and non-badge lines', () => {
        const canvas = makeCanvas(500, 200, WHITE);
        // Single grey pill containing two close OCR chunks.
        fillRect(canvas, 30, 20, 160, 46, GREY_PILL);
        drawTextStems(canvas, 38, 26, 82, 40, BLACK, {stemW: 2, pitch: 6});
        drawTextStems(canvas, 90, 26, 152, 40, BLACK, {stemW: 2, pitch: 6});

        // Adjacent separate grey pill.
        const secondPill = drawPill(canvas, 170, 20, 240, 46, GREY_PILL, BLACK, 8, 6);

        // Non-badge line right next to a pill and another below it.
        drawTextStems(canvas, 250, 26, 330, 40, BLACK, {stemW: 2, pitch: 6});
        drawTextStems(canvas, 38, 56, 152, 70, BLACK, {stemW: 2, pitch: 6});
        const belowPill = drawPill(canvas, 30, 82, 160, 108, BLUE_PILL, WHITE, 8, 6);

        const ir = analyzePageLayoutIR(canvas.data, canvas.width, canvas.height, [
            {text: 'Human', bbox: {x0: 38, y0: 26, x1: 82, y1: 40}},
            {text: 'Detected', bbox: {x0: 90, y0: 26, x1: 152, y1: 40}},
            {text: 'Badge2', bbox: secondPill},
            {text: 'PlainText', bbox: {x0: 250, y0: 26, x1: 330, y1: 40}},
            {text: 'BelowPlain', bbox: {x0: 38, y0: 56, x1: 152, y1: 70}},
            {text: 'LowerPill', bbox: belowPill},
        ]);

        const mergedPill = ir.paragraphs.find(p => p.text === 'Human Detected');
        expect(mergedPill).toBeDefined();
        expect(mergedPill?.isBadgeContainer).toBe(true);
        expect(mergedPill?.align).toBe('center');
        expect(mergedPill?.semanticRole).toBe('badge');

        expect(ir.paragraphs.find(p => p.text === 'Badge2')?.isBadgeContainer).toBe(true);
        expect(ir.paragraphs.find(p => p.text === 'PlainText')?.isBadgeContainer).toBeUndefined();
        expect(ir.paragraphs.find(p => p.text === 'BelowPlain')?.isBadgeContainer).toBeUndefined();
        expect(ir.paragraphs.find(p => p.text === 'LowerPill')?.isBadgeContainer).toBe(true);

        // Two chunks inside the same pill that both detect the exact same containerBox (gap open at midY).
        const samePillCanvas = makeCanvas(300, 80, WHITE);
        fillRect(samePillCanvas, 40, 20, 180, 48, GREY_PILL);
        // Left chunk: top & bottom horizontal bars (leaves midY open so right chunk sees x=40).
        fillRect(samePillCanvas, 50, 26, 90, 29, BLACK);
        fillRect(samePillCanvas, 50, 39, 90, 42, BLACK);
        // Right chunk: top & bottom horizontal bars (leaves midY open so left chunk sees x=180).
        fillRect(samePillCanvas, 98, 26, 168, 29, BLACK);
        fillRect(samePillCanvas, 98, 39, 168, 42, BLACK);
        const samePillIr = analyzePageLayoutIR(samePillCanvas.data, samePillCanvas.width, samePillCanvas.height, [
            {text: 'Tag', bbox: {x0: 50, y0: 26, x1: 90, y1: 42}},
            {text: 'One', bbox: {x0: 98, y0: 26, x1: 168, y1: 42}},
        ]);
        expect(samePillIr.lines[0].isBadgeContainer).toBe(true);
        expect(samePillIr.lines[1].isBadgeContainer).toBe(true);
        expect(samePillIr.paragraphs).toHaveLength(1);
        expect(samePillIr.paragraphs[0].text).toBe('Tag One');
        expect(samePillIr.paragraphs[0].isBadgeContainer).toBe(true);
        expect(samePillIr.paragraphs[0].containerBox).toEqual({x0: 43, y0: 20, x1: 177, y1: 48});
    });
});

describe('metadata separation, inline continuation alignment, and Reddit article layout', () => {
    it('classifies a full Reddit-style article fixture cleanly without cross-row/badge merging', () => {
        const width = 900;
        const height = 560;
        const canvas = makeCanvas(width, height, WHITE);

        // Header metadata row 1: r/ios • 2d ago
        drawTextStems(canvas, 60, 20, 190, 34, [110, 115, 122], {stemW: 2, pitch: 8});
        // Header metadata row 2: u/Familiar_Jaguar4489 + grey pill Human Detected
        drawTextStems(canvas, 60, 42, 238, 56, [110, 115, 122], {stemW: 2, pitch: 8});
        const humanPillText = drawPill(canvas, 248, 37, 366, 61, GREY_PILL, BLACK, 8, 5);

        // Bold large title (stemW=6, h=28 -> fontWeight=700, xHeight >> bodyXHeight)
        drawTextStems(canvas, 60, 76, 820, 104, BLACK, {stemW: 6, pitch: 18});

        // Blue pill: Discussion
        const discussionPillText = drawPill(canvas, 60, 122, 166, 148, BLUE_PILL, WHITE, 10, 6);

        // Multi-line body paragraph 1
        drawTextStems(canvas, 60, 170, 820, 186, BLACK, {stemW: 2, pitch: 10});
        drawTextStems(canvas, 60, 194, 780, 210, BLACK, {stemW: 2, pitch: 10});

        // Multi-line body paragraph 2
        drawTextStems(canvas, 60, 236, 820, 252, BLACK, {stemW: 2, pitch: 10});
        drawTextStems(canvas, 60, 260, 660, 276, BLACK, {stemW: 2, pitch: 10});

        // 1-line body lead-in sentence
        drawTextStems(canvas, 60, 304, 480, 320, BLACK, {stemW: 2, pitch: 10});

        // Purple URL line + wrapped token 'ml' + inline continuation right after 'ml'
        drawTextStems(canvas, 60, 328, 820, 344, PURPLE_URL, {stemW: 2, pitch: 10});
        drawTextStems(canvas, 60, 352, 86, 368, PURPLE_URL, {stemW: 2, pitch: 10});
        drawTextStems(canvas, 100, 352, 620, 368, BLACK, {stemW: 2, pitch: 10});

        // Bold section subheading clearly taller than body copy below
        drawTextStems(canvas, 60, 396, 280, 418, BLACK, {stemW: 4, pitch: 14});
        // Multi-line body paragraph 3
        drawTextStems(canvas, 60, 434, 820, 450, BLACK, {stemW: 2, pitch: 10});
        drawTextStems(canvas, 60, 458, 700, 474, BLACK, {stemW: 2, pitch: 10});

        const ir = analyzePageLayoutIR(canvas.data, width, height, [
            {text: 'r/ios • 2d ago', bbox: {x0: 60, y0: 20, x1: 190, y1: 34}},
            {text: 'u/Familiar_Jaguar4489', bbox: {x0: 60, y0: 42, x1: 238, y1: 56}},
            {text: 'Human Detected', bbox: humanPillText},
            {text: 'AirPods Pro 3 ate 12.81 GB of storage in 3 days', bbox: {x0: 60, y0: 76, x1: 820, y1: 104}},
            {text: 'Discussion', bbox: discussionPillText},
            {text: 'Got AirPods Pro 3 on Dec 24. By Dec 27 my iPhone had almost no storage left.', bbox: {x0: 60, y0: 170, x1: 820, y1: 186}},
            {text: 'Apps kept resetting like I had just installed them and the phone kept crashing.', bbox: {x0: 60, y0: 194, x1: 780, y1: 210}},
            {text: 'I pulled a filesystem snapshot instead of resetting and found the culprit.', bbox: {x0: 60, y0: 236, x1: 820, y1: 252}},
            {text: 'Over twelve gigabytes were created in just three days of normal use.', bbox: {x0: 60, y0: 260, x1: 660, y1: 276}},
            {text: "You can check the catalog yourself, it's public:", bbox: {x0: 60, y0: 304, x1: 480, y1: 320}},
            {text: 'https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064.x', bbox: {x0: 60, y0: 328, x1: 820, y1: 344}, preserveSource: true},
            {text: 'ml', bbox: {x0: 60, y0: 352, x1: 86, y1: 368}, preserveSource: true},
            {text: 'Still wrong as of today. The case catalog is fine, so it looks like one bad entry.', bbox: {x0: 100, y0: 352, x1: 620, y1: 368}},
            {text: 'Reported on forums', bbox: {x0: 60, y0: 396, x1: 280, y1: 418}},
            {text: 'This was reported on the Apple Developer Forums on Dec 20 by several owners.', bbox: {x0: 60, y0: 434, x1: 820, y1: 450}},
            {text: 'No response yet that I have seen and I filed my own feedback report too.', bbox: {x0: 60, y0: 458, x1: 700, y1: 474}},
        ]);

        expect(ir.articleLayout?.isArticle).toBe(true);
        expect(ir.articleLayout?.bodyXHeight).toBeGreaterThan(0);
        expect(ir.articleLayout?.bodyBaselinePitch).toBeGreaterThan(0);
        expect(ir.articleLayout!.columnRightX - ir.articleLayout!.columnLeftX).toBeGreaterThan(width * 0.4);

        const byText = (needle: string) => ir.paragraphs.find(p => p.text.includes(needle));
        const subMeta = byText('r/ios');
        const userMeta = byText('u/Familiar_Jaguar4489');
        const humanBadge = byText('Human Detected');
        const title = byText('AirPods Pro 3 ate');
        const discussionBadge = byText('Discussion');
        const leadIn = byText('check the catalog yourself');
        const inlineCont = byText('Still wrong as of today');
        const heading = byText('Reported on forums');

        expect(subMeta?.text).toBe('r/ios • 2d ago');
        expect(subMeta?.semanticRole).toBe('metadata');
        expect(userMeta?.text).toBe('u/Familiar_Jaguar4489');
        expect(userMeta?.semanticRole).toBe('metadata');
        expect(humanBadge?.isBadgeContainer).toBe(true);
        expect(humanBadge?.semanticRole).toBe('badge');
        expect(humanBadge?.align).toBe('center');
        expect(title?.semanticRole).toBe('title');
        expect(discussionBadge?.isBadgeContainer).toBe(true);
        expect(discussionBadge?.semanticRole).toBe('badge');
        expect(discussionBadge?.align).toBe('center');
        expect(leadIn?.semanticRole).toBe('body');
        expect(leadIn?.align).toBe('left');
        expect(inlineCont?.hasLeftInlineSibling).toBe(true);
        expect(inlineCont?.semanticRole).toBe('inline-continuation');
        expect(inlineCont?.align).toBe('left');
        expect(heading?.semanticRole, `heading xH=${heading?.xHeight} fw=${heading?.fontWeight} bodyXH=${ir.articleLayout?.bodyXHeight}`).toBe('heading');
    });

    it('keeps short trailing-timestamp metadata rows separate from continuation lines below', () => {
        const canvas = makeCanvas(600, 120, WHITE);
        drawTextStems(canvas, 40, 20, 150, 34, BLACK, {stemW: 2, pitch: 8});
        drawTextStems(canvas, 40, 42, 460, 56, BLACK, {stemW: 2, pitch: 8});

        const ir = analyzePageLayoutIR(canvas.data, canvas.width, canvas.height, [
            {text: 'posted 2d ago', bbox: {x0: 40, y0: 20, x1: 150, y1: 34}},
            {text: 'A much longer body sentence sitting directly below the short timestamp row', bbox: {x0: 40, y0: 42, x1: 460, y1: 56}},
        ]);

        expect(ir.paragraphs.map(p => p.text)).toHaveLength(2);
    });

    it('locks inline continuations left and badges center in inferPageAlignments without center leakage', () => {
        const paragraphs: LayoutParagraph[] = [
            makePara(0, {x0: 100, y0: 20, x1: 700, y1: 40}, {xHeight: 16}),
            makePara(1, {x0: 250, y0: 50, x1: 550, y1: 70}, {xHeight: 16, hasLeftInlineSibling: true}),
            makePara(2, {x0: 100, y0: 84, x1: 700, y1: 104}, {xHeight: 16}),
            makePara(3, {x0: 100, y0: 120, x1: 220, y1: 144}, {xHeight: 16, isBadgeContainer: true, containerBox: {x0: 94, y0: 116, x1: 226, y1: 148}}),
            makePara(4, {x0: 100, y0: 160, x1: 360, y1: 180}, {xHeight: 16}),
            makePara(5, {x0: 350, y0: 210, x1: 450, y1: 234}, {xHeight: 16, isBadgeContainer: true}),
            makePara(6, {x0: 350, y0: 248, x1: 450, y1: 268}, {xHeight: 16}),
        ];
        const aligned = inferPageAlignments({
            width: 800,
            height: 300,
            lines: [],
            paragraphs,
            columns: [],
        });

        expect(aligned.get(1)).toBe('left');
        expect(aligned.get(3)).toBe('center');
        expect(aligned.get(4)).toBe('left');
        expect(aligned.get(5)).toBe('center');
        // Centered badge #5 must not leak center alignment to #6 (which is page-centered only if it has no peer — here #6 IS page-centered, so test off-center pair separately).
        expect(aligned.get(6)).toBe('center');

        const offCenter = inferPageAlignments({
            width: 800,
            height: 300,
            lines: [],
            paragraphs: [
                makePara(10, {x0: 80, y0: 20, x1: 200, y1: 44}, {xHeight: 16, isBadgeContainer: true}),
                makePara(11, {x0: 80, y0: 56, x1: 200, y1: 76}, {xHeight: 16}),
            ],
            columns: [],
        });
        expect(offCenter.get(10)).toBe('center');
        expect(offCenter.get(11)).toBe('left');
    });

    it('handles empty pages, CJK articles, header metadata, titles/headings, and non-article rejections', () => {
        const empty = analyzeArticleLayout(makeIr(800, 600, []));
        expect(empty.articleLayout).toEqual({
            isArticle: false,
            dominantColumnId: -1,
            columnLeftX: 0,
            columnRightX: 0,
            bodyParagraphIds: [],
            bodyXHeight: 0,
            bodyBaselinePitch: 0,
        });

        // CJK article with >= 20 CJK chars (under 80 Latin chars), short plain header above title, and single-line body.
        const cjk = analyzeArticleLayout(makeIr(800, 600, [
            makePara(0, {x0: 60, y0: 16, x1: 180, y1: 30}, {text: '科技频道专栏', xHeight: 12, capHeight: 14, fontWeight: 400}),
            makePara(1, {x0: 60, y0: 44, x1: 600, y1: 76}, {text: '固件目录异常分析', xHeight: 24, capHeight: 30, fontWeight: 700}),
            makePara(2, {x0: 60, y0: 96, x1: 700, y1: 140}, {
                text: '这是一个关于固件目录版本号错误的详细调查报告，持续占用大量存储空间。',
                sourceBoxes: [{x0: 60, y0: 96, x1: 700, y1: 114}, {x0: 60, y0: 122, x1: 620, y1: 140}],
                baselinePitch: 26,
            }),
            makePara(3, {x0: 60, y0: 160, x1: 680, y1: 178}, {text: '你可以自己查看这个公开的目录文件。'}),
            makePara(4, {x0: 60, y0: 196, x1: 710, y1: 240}, {
                text: '目前仍未修复，每次连接都会重复触发清理失败并继续累积系统数据。',
                sourceBoxes: [{x0: 60, y0: 196, x1: 710, y1: 214}, {x0: 60, y0: 222, x1: 600, y1: 240}],
                baselinePitch: 26,
            }),
        ]));
        expect(cjk.articleLayout?.isArticle).toBe(true);
        expect(cjk.articleLayout?.bodyBaselinePitch).toBe(26);
        expect(cjk.paragraphs[0].semanticRole).toBe('metadata');
        expect(cjk.paragraphs[1].semanticRole).toBe('title');
        expect(cjk.paragraphs[2].semanticRole).toBe('body');
        expect(cjk.paragraphs[3].semanticRole).toBe('body');
        expect(cjk.paragraphs[4].semanticRole).toBe('body');

        // Non-article: short UI buttons and centered manga bubbles.
        const buttons = analyzeArticleLayout(makeIr(800, 600, [
            makePara(0, {x0: 40, y0: 40, x1: 140, y1: 64}, {text: 'Save', isBadgeContainer: true, align: 'center'}),
            makePara(1, {x0: 160, y0: 40, x1: 260, y1: 64}, {text: 'Cancel', isBadgeContainer: true, align: 'center'}),
            makePara(2, {x0: 300, y0: 200, x1: 500, y1: 260}, {text: 'Manga dialogue bubble', align: 'center'}),
        ]));
        expect(buttons.articleLayout?.isArticle).toBe(false);
        expect(buttons.paragraphs[0].semanticRole).toBe('badge');
        expect(buttons.paragraphs[2].semanticRole).toBeUndefined();

        // Non-article: inconsistent card background colors across prose-length paragraphs.
        const colorfulCards = analyzeArticleLayout(makeIr(800, 600, [
            makePara(0, {x0: 40, y0: 40, x1: 600, y1: 80}, {text: 'First card paragraph with plenty of characters to pass length checks.', primaryBg: [255, 220, 220]}),
            makePara(1, {x0: 40, y0: 100, x1: 600, y1: 140}, {text: 'Second card paragraph with completely different blue background color.', primaryBg: [200, 220, 255]}),
            makePara(2, {x0: 40, y0: 160, x1: 600, y1: 200}, {text: 'Third card paragraph with completely different green background color.', primaryBg: [200, 255, 200]}),
        ]));
        expect(colorfulCards.articleLayout?.isArticle).toBe(false);

        // Non-article with only bold title-like lines (no regular body pool) still computes roles without crashing.
        const boldOnly = analyzeArticleLayout(makeIr(800, 600, [
            makePara(0, {x0: 40, y0: 40, x1: 300, y1: 70}, {text: 'Alert One', fontWeight: 700, xHeight: 20, capHeight: 24}),
            makePara(1, {x0: 40, y0: 90, x1: 300, y1: 120}, {text: 'Alert Two', fontWeight: 700, xHeight: 20, capHeight: 24}),
        ]));
        expect(boldOnly.articleLayout?.isArticle).toBe(false);
        expect(boldOnly.articleLayout?.bodyBaselinePitch).toBe(0);

        // Regular-weight multi-line body slightly above 1.25x xHeight stays 'body' (not 'heading'),
        // and preserveSource lines never get assigned 'title' or 'heading'.
        const redditFix = analyzeArticleLayout(makeIr(800, 600, [
            makePara(0, {x0: 60, y0: 40, x1: 600, y1: 72}, {text: 'Bold title', xHeight: 28, capHeight: 34, fontWeight: 700}),
            makePara(1, {x0: 60, y0: 90, x1: 720, y1: 148}, {
                text: 'Got AirPods Pro 3 on Dec 24 and System Data exploded to forty five gigabytes.',
                xHeight: 24,
                capHeight: 28,
                fontWeight: 400,
                sourceBoxes: [{x0: 60, y0: 90, x1: 720, y1: 114}, {x0: 60, y0: 124, x1: 680, y1: 148}],
                baselinePitch: 34,
            }),
            makePara(2, {x0: 60, y0: 170, x1: 720, y1: 228}, {
                text: 'I pulled a filesystem snapshot instead of resetting and found the culprit directory.',
                xHeight: 19,
                capHeight: 23,
                fontWeight: 400,
                sourceBoxes: [{x0: 60, y0: 170, x1: 720, y1: 194}, {x0: 60, y0: 204, x1: 680, y1: 228}],
                baselinePitch: 34,
            }),
            makePara(3, {x0: 60, y0: 250, x1: 720, y1: 308}, {
                text: 'The cleanup process cannot keep up so it piles up as System Data every time.',
                xHeight: 19,
                capHeight: 23,
                fontWeight: 400,
                sourceBoxes: [{x0: 60, y0: 250, x1: 720, y1: 274}, {x0: 60, y0: 284, x1: 680, y1: 308}],
                baselinePitch: 34,
            }),
            makePara(4, {x0: 60, y0: 330, x1: 720, y1: 356}, {
                text: 'https://mesu.apple.com/assets/com_apple_MobileAsset_UARP_A3064.x',
                xHeight: 26,
                capHeight: 30,
                fontWeight: 700,
                preserveSource: true,
            }),
        ]));
        expect(redditFix.articleLayout?.isArticle).toBe(true);
        expect(redditFix.paragraphs[1].semanticRole).toBe('body');
        expect(redditFix.paragraphs[4].semanticRole).toBeUndefined();
    });
});
