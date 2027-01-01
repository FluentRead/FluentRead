import {describe, expect, it, vi} from 'vitest';
import type {LayoutParagraph, PageLayoutIR} from '@/src/features/image-translation/core/sceneIr';
import {analyzePageGlyphs, decomposeLineGlyphs} from '@/src/features/image-translation/layout/pageGlyphDecomposition';
import {analyzePageLayoutIR} from '@/src/features/image-translation/layout/pageLayoutTree';
import {inferPageAlignments} from '@/src/features/image-translation/layout/pageAlignment';
import {inferNormalImageAlignments} from '@/src/features/image-translation/layout/sourceAlignment';
import {produceImageParagraphGapProofs} from '@/src/features/image-translation/layout/imageParagraphGapEvidence';
import {buildImageRenderPlan} from '@/src/features/image-translation/rendering/renderPlan';
import {createMeasureTelemetry, createTokenRefMeasureCache, layoutImageTextSecant} from '@/src/features/image-translation/rendering/typography';
import {layoutVerticalCjkText} from '@/src/features/image-translation/rendering/typographyCore';
import {drawMangaTranslations, mangaRegionBackground, sampleMangaBackgrounds} from '@/src/features/image-translation/rendering/mangaRendering';
import {
    addSparseColorSample,
    mergeColorBuckets,
    mergeSparseColorHistogram,
    observeImageSourceInk,
} from '@/src/features/image-translation/rendering/sourceInk';
import {observeImageSourceAppearances} from '@/src/features/image-translation/rendering/sourceAppearance';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';
import type {MangaRegion} from '@/src/features/image-translation/core/mangaRegions';

function fillRgba(
    width: number,
    height: number,
    r: number,
    g: number,
    b: number,
    a = 255,
): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = r;
        pixels[i + 1] = g;
        pixels[i + 2] = b;
        pixels[i + 3] = a;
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
    r: number,
    g: number,
    b: number,
    a = 255,
): void {
    for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
            const o = (y * width + x) * 4;
            pixels[o] = r;
            pixels[o + 1] = g;
            pixels[o + 2] = b;
            pixels[o + 3] = a;
        }
    }
}

function makeMockCtx() {
    let font = '400 16px sans-serif';
    const fontSets: string[] = [];
    const measureCalls: Array<{font: string; text: string}> = [];
    const ctx = {
        get font() { return font; },
        set font(value: string) {
            font = value;
            fontSets.push(value);
        },
        textAlign: 'left',
        textBaseline: 'alphabetic',
        direction: 'ltr',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineJoin: 'miter',
        miterLimit: 10,
        canvas: {lang: 'zh-CN'},
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        transform: vi.fn(),
        fillRect: vi.fn(),
        fillText: vi.fn(),
        strokeText: vi.fn(),
        measureText: vi.fn((text: string) => {
            measureCalls.push({font, text});
            const match = /(\d+(?:\.\d+)?)px/u.exec(font);
            const size = match ? Number(match[1]) : 16;
            const width = Array.from(text).reduce((sum, ch) => sum + (/[\u4e00-\u9fff]/u.test(ch) ? size : size * 0.55), 0);
            return {
                width,
                actualBoundingBoxLeft: 0,
                actualBoundingBoxRight: width,
                actualBoundingBoxAscent: size * 0.8,
                actualBoundingBoxDescent: size * 0.2,
            };
        }),
    } as unknown as CanvasRenderingContext2D;
    return {ctx, fontSets, measureCalls};
}

function makeParagraph(overrides: Partial<LayoutParagraph> = {}): LayoutParagraph {
    return {
        id: 1,
        text: 'Sample text',
        bbox: {x0: 20, y0: 20, x1: 220, y1: 60},
        rawBox: {x0: 20, y0: 20, x1: 220, y1: 60},
        lineIds: [0],
        sourceBoxes: [{x0: 20, y0: 20, x1: 220, y1: 60}],
        primaryBg: [255, 255, 255],
        inkColor: [20, 20, 20],
        xHeight: 14,
        capHeight: 18,
        baselinePitch: 24,
        fontWeight: 400,
        fontStyle: 'sans',
        align: 'left',
        columnId: 0,
        ...overrides,
    };
}

describe('layout & rendering audit fixes and optimizations', () => {
    it('prevents NaN primaryBg on translucent-only ROIs and rejects NaN bboxes in glyph decomposition', () => {
        const width = 60;
        const height = 40;
        const translucent = fillRgba(width, height, 100, 120, 140, 80);

        const decomposed = decomposeLineGlyphs(translucent, width, height, {
            text: 'Translucent',
            bbox: {x0: 10, y0: 10, x1: 50, y1: 30},
        });
        expect(decomposed.primaryBg.every(Number.isFinite)).toBe(true);
        expect(decomposed.inkColor.every(Number.isFinite)).toBe(true);

        const nanSingle = decomposeLineGlyphs(translucent, width, height, {
            text: 'Bad',
            bbox: {x0: Number.NaN, y0: 10, x1: 40, y1: 25},
        });
        expect(nanSingle.tightBox).toEqual({x0: 0, y0: 0, x1: 0, y1: 0});
        expect(nanSingle.primaryBg).toEqual([255, 255, 255]);

        const allInvalidPage = analyzePageGlyphs(translucent, width, height, [
            {text: 'NaN1', bbox: {x0: 0, y0: Number.NaN, x1: 20, y1: 20}},
            {text: 'Inf1', bbox: {x0: 0, y0: 0, x1: Number.POSITIVE_INFINITY, y1: 20}},
        ]);
        expect(allInvalidPage.lines).toHaveLength(2);
        expect(allInvalidPage.isOpaquePage).toBe(true);

        // Overlapping valid boxes exercise both backward and forward horizontal-overlap neighbor checks.
        const opaque = fillRgba(120, 80, 255, 255, 255, 255);
        paintRect(opaque, 120, 12, 14, 58, 28, 20, 20, 20);
        paintRect(opaque, 120, 32, 18, 86, 34, 20, 20, 20);
        const page = analyzePageGlyphs(opaque, 120, 80, [
            {text: 'One', bbox: {x0: 10, y0: 12, x1: 60, y1: 30}},
            {text: 'Two', bbox: {x0: 30, y0: 16, x1: 88, y1: 36}},
            {text: 'NaN', bbox: {x0: 10, y0: 10, x1: Number.NaN, y1: 30}},
        ]);
        expect(page.lines[0].tightBox.x1).toBeGreaterThan(page.lines[0].tightBox.x0);
        expect(page.lines[1].tightBox.x1).toBeGreaterThan(page.lines[1].tightBox.x0);
        expect(page.lines[2].tightBox).toEqual({x0: 0, y0: 0, x1: 0, y1: 0});
    });

    it('stitches 3 horizontal words via fixed-point closure even when middle word has 1px baseline jitter', () => {
        const width = 220;
        const height = 70;
        const pixels = fillRgba(width, height, 255, 255, 255, 255);
        // Word A (y:20..36, baselineY=36), Word C (y:20..36, baselineY=36), Word B (y:21..37, baselineY=37).
        paintRect(pixels, width, 10, 20, 60, 36, 18, 18, 18);
        paintRect(pixels, width, 68, 21, 110, 37, 18, 18, 18);
        paintRect(pixels, width, 118, 20, 170, 36, 18, 18, 18);

        const ir = analyzePageLayoutIR(pixels, width, height, [
            {text: 'Alpha', bbox: {x0: 10, y0: 20, x1: 60, y1: 36}},
            {text: 'Gamma', bbox: {x0: 118, y0: 20, x1: 170, y1: 36}},
            {text: 'Beta', bbox: {x0: 68, y0: 21, x1: 110, y1: 37}},
        ]);
        expect(ir.paragraphs).toHaveLength(1);
        expect(ir.paragraphs[0].text).toBe('Alpha Beta Gamma');
    });

    it('does not treat degenerate zero-width or zero-height boxes as overlapping in inferPageAlignments', () => {
        const centered = makeParagraph({
            id: 1,
            bbox: {x0: 150, y0: 40, x1: 250, y1: 60},
            sourceBoxes: [{x0: 150, y0: 40, x1: 250, y1: 60}],
        });
        const zeroHeight = makeParagraph({
            id: 2,
            bbox: {x0: 10, y0: 50, x1: 50, y1: 50},
            sourceBoxes: [{x0: 10, y0: 50, x1: 50, y1: 50}],
        });
        const zeroWidth = makeParagraph({
            id: 3,
            bbox: {x0: 200, y0: 80, x1: 200, y1: 100},
            sourceBoxes: [{x0: 200, y0: 80, x1: 200, y1: 100}],
        });
        const peer = makeParagraph({
            id: 4,
            bbox: {x0: 300, y0: 80, x1: 360, y1: 100},
            sourceBoxes: [{x0: 300, y0: 80, x1: 360, y1: 100}],
        });
        const alignments = inferPageAlignments({
            width: 400,
            height: 200,
            lines: [],
            paragraphs: [centered, zeroHeight, zeroWidth, peer],
            columns: [],
        });
        expect(alignments.get(1)).toBe('center');
        expect(alignments.get(3)).toBe('left');
    });

    it('guards Signal E lineHeight against NaN and non-positive fontSize in sourceAlignment', () => {
        const anchor: ImageTextRegion = {
            text: 'Title',
            bbox: {x0: 150, y0: 20, x1: 250, y1: 40},
            fontSize: Number.NaN,
            textAlign: 'center',
        };
        const farBelow: ImageTextRegion = {
            text: 'Unrelated distant line',
            bbox: {x0: 120, y0: 180, x1: 300, y1: 200},
            fontSize: 0,
        };
        const alignments = inferNormalImageAlignments([anchor, farBelow], 400, 300);
        expect(alignments.get(farBelow)).toBeUndefined();
    });

    it('guards isSharpRectangularBubble against 1px-wide bubbles without OOB pixel reads', () => {
        const width = 200;
        const height = 100;
        const pixels = fillRgba(width, height, 248, 248, 248, 255);
        // Paint text ink inside two left-column lines and a widget divider on right peers.
        paintRect(pixels, width, 24, 18, 76, 26, 20, 20, 20);
        paintRect(pixels, width, 24, 42, 76, 50, 20, 20, 20);
        paintRect(pixels, width, 120, 18, 170, 26, 20, 20, 20);
        paintRect(pixels, width, 120, 42, 170, 50, 20, 20, 20);
        // Break exact matte observation on lineA's left outer border so it falls through to flat-owner.
        paintRect(pixels, width, 12, 16, 14, 24, 100, 100, 100);
        // Horizontal separator between right peers so peersHaveWidgetOrRowBoundary would return true if sharp.
        paintRect(pixels, width, 120, 33, 170, 34, 100, 100, 100);

        const lineA = {text: 'First clause', confidence: 0.95, box: {x: 20, y: 16, width: 60, height: 12}};
        const lineB = {text: 'second clause', confidence: 0.95, box: {x: 20, y: 40, width: 60, height: 12}};
        const peerA = {text: 'Value A', confidence: 0.95, box: {x: 116, y: 16, width: 60, height: 12}};
        const peerB = {text: 'Value B', confidence: 0.95, box: {x: 116, y: 40, width: 60, height: 12}};

        // 1px-wide bubble containing the exact X center (50) of lineA and lineB -> bw = 1 < 2.
        const proofs = produceImageParagraphGapProofs({
            results: [lineA, lineB, peerA, peerB],
            layoutBubbles: [{bbox: {x0: 50, y0: 10, x1: 50.5, y1: 60}}],
        }, width, height, pixels);
        expect(proofs.some(p => p.mode === 'flat-owner' && p.previous === lineA && p.next === lineB)).toBe(true);
    });

    it('uses dark stroke on lightened ink over dark textured background and clamps multi-line highlight lineHeight', async () => {
        const {ctx, measureCalls, fontSets} = makeMockCtx();
        const darkTextured = makeParagraph({
            id: 1,
            text: 'Muted caption',
            bbox: {x0: 20, y0: 20, x1: 220, y1: 60},
            primaryBg: [70, 74, 80],
            inkColor: [160, 164, 170],
        });
        const highlightMulti = makeParagraph({
            id: 2,
            text: 'Highlighted line one and highlighted line two',
            bbox: {x0: 20, y0: 80, x1: 110, y1: 106},
            sourceBoxes: [
                {x0: 20, y0: 80, x1: 110, y1: 92},
                {x0: 20, y0: 94, x1: 110, y1: 106},
            ],
            baselinePitch: 20,
            primaryBg: [255, 255, 255],
            secondaryBg: [255, 245, 48],
            inkColor: [20, 20, 20],
        });
        const repeatBody = makeParagraph({
            id: 3,
            text: 'Muted caption repeated',
            bbox: {x0: 20, y0: 130, x1: 220, y1: 170},
            primaryBg: [255, 255, 255],
            inkColor: [20, 20, 20],
        });
        const layout: PageLayoutIR = {
            width: 300,
            height: 220,
            isOpaquePage: true,
            lines: [],
            paragraphs: [darkTextured, highlightMulti, repeatBody],
            columns: [],
        };
        const telemetry = createMeasureTelemetry();
        const plan = await buildImageRenderPlan({
            layout,
            repair: {
                paragraphBackgroundKinds: {1: 'textured', 2: 'highlight-segments', 3: 'solid'},
            },
            translations: {
                1: '浅灰暗底测试',
                2: '第一行高亮文字和足够长的第二行高亮文字',
                3: '浅灰暗底测试',
            },
            measureCtx: ctx,
            telemetry,
        });

        // 1. Lightened ink over dark textured background must receive dark stroke, never white stroke.
        expect(plan.textBlocks[0].drawStroke).toBe(true);
        expect(plan.textBlocks[0].strokeColor).toBe('#111827');

        // 2. Multi-line highlight block clamps finalLineHeight so lines * lineHeight <= boxH.
        const hlBlock = plan.textBlocks[1];
        expect(hlBlock.preserveHighlight).toBe(true);
        expect(hlBlock.lines!.length).toBeGreaterThanOrEqual(2);
        expect(hlBlock.lineHeight * hlBlock.lines!.length).toBeLessThanOrEqual((hlBlock.bbox.y1 - hlBlock.bbox.y0) + 1e-6);

        // 3. Page-scoped TokenRefMeasureCache shares the 32px Han probe across paragraphs.
        expect(telemetry.hanProbeShared).toBe(true);
        expect(measureCalls.length).toBeGreaterThan(0);
        expect(fontSets.filter(f => f.includes('32px')).length).toBe(1);
    });

    it('enforces the 4096-entry cache cap and lazy 32px font in layoutImageTextSecant', () => {
        const {ctx, fontSets} = makeMockCtx();
        const cache = createTokenRefMeasureCache();
        // Warm cache with space + Han probe and verify lazy font skips 32px on cache hit.
        cache.tokenWidthRef.set(' ', 16);
        cache.hanUnitRef = 32;
        const hitTelemetry = createMeasureTelemetry();
        const hitResult = layoutImageTextSecant(ctx, {
            text: '汉字测试',
            width: 200,
            height: 40,
            maxFontSize: 20,
            fontFamily: 'sans-serif',
            telemetry: hitTelemetry,
            measureCache: cache,
        });
        expect(hitResult.lines).toEqual(['汉字测试']);
        expect(hitTelemetry.hanProbeShared).toBe(true);
        expect(fontSets.some(f => f.includes('32px'))).toBe(false);

        // Fill both caches to 4096 entries so new tokens & grapheme pieces hit the cap guard.
        for (let i = 0; cache.tokenWidthRef.size < 4096; i += 1) {
            cache.tokenWidthRef.set(`tok_${i}`, 40);
        }
        for (let i = 0; cache.graphemeCache.size < 4096; i += 1) {
            cache.graphemeCache.set(`grp_${i}`, [{text: 'a', widthRef: 16}]);
        }
        const capped = layoutImageTextSecant(ctx, {
            text: 'Supercalifragilisticexpialidocious',
            width: 50,
            height: 120,
            maxFontSize: 16,
            fontFamily: 'sans-serif',
            measureCache: cache,
        });
        expect(capped.lines.length).toBeGreaterThan(1);
        expect(cache.tokenWidthRef.size).toBe(4096);
        expect(cache.graphemeCache.size).toBe(4096);
    });

    it('shrinks overflowing vertical CJK text below minFontSize=6 instead of clipping columns', () => {
        const longText = '中文竖排溢出测试内容需要自动缩小字号以防止首尾两列被裁切掉完整显示全部文字内容';
        const layout = layoutVerticalCjkText(longText, 24, 80, 18, 6);
        expect(layout.fits).toBe(true);
        expect(layout.fontSize).toBeLessThan(6);
        expect(layout.fontSize).toBeGreaterThanOrEqual(1);
        expect(layout.columns.length * layout.columnPitch).toBeLessThanOrEqual(24.5);

        const multiParagraph = layoutVerticalCjkText('甲乙\n丙丁\n戊己\n庚辛\n壬癸', 24, 80, 18, 6);
        expect(multiParagraph.fits).toBe(true);
        expect(multiParagraph.columns.length).toBe(5);
        expect(multiParagraph.columns.length * multiParagraph.columnPitch).toBeLessThanOrEqual(24.5);
    });

    it('clamps OOB boxes in mangaRegionBackground, caches quarterTurn measurements, and samples context typography', () => {
        const width = 120;
        const height = 100;
        const pixels = fillRgba(width, height, 250, 250, 250, 255);

        const emptyOob = mangaRegionBackground(pixels, width, height, {x0: -20, y0: -20, x1: -5, y1: -5});
        expect(emptyOob.uniform).toBe(false);

        const partialOob = mangaRegionBackground(pixels, width, height, {x0: -5, y0: 10, x1: 130, y1: 40});
        expect(partialOob.uniform).toBe(true);

        // Quarter-turn caching check: repeated identical (text, size) hits page-level cache.
        const {ctx, measureCalls} = makeMockCtx();
        const rotated: MangaRegion = {
            text: 'LABEL',
            fontSize: 16,
            quarterTurn: 1,
            bbox: {x0: 10, y0: 10, x1: 36, y1: 90},
            sourceBoxes: [{x0: 10, y0: 10, x1: 36, y1: 90}],
        };
        drawMangaTranslations(ctx, pixels, width, height, [rotated, {...rotated}], true, [
            {color: 'rgb(250,250,250)', uniform: true},
            {color: 'rgb(250,250,250)', uniform: true},
        ]);
        const keys = measureCalls.map(c => `${c.font}|${c.text}`);
        expect(new Set(keys).size).toBe(keys.length);

        // sampleMangaBackgrounds with context exercises both sourceFontSize (ink box) and tilted fallback.
        const flatWithInk = fillRgba(160, 120, 255, 255, 255, 255);
        paintRect(flatWithInk, 160, 28, 30, 116, 46, 10, 10, 10);
        const r1: MangaRegion = {
            text: 'HelloWorld',
            fontSize: 16,
            bbox: {x0: 26, y0: 28, x1: 118, y1: 48},
            sourceBoxes: [{x0: 26, y0: 28, x1: 118, y1: 48}],
        };
        const r2: MangaRegion = {
            text: 'Empty',
            fontSize: 16,
            bbox: {x0: 28, y0: 70, x1: 102, y1: 90},
            sourceBoxes: [{x0: 28, y0: 70, x1: 102, y1: 90}],
        };
        const sampled = sampleMangaBackgrounds(flatWithInk, 160, 120, [r1, r2], ctx);
        expect(sampled[0].sourceFontSize).toBeGreaterThan(0);
        expect(sampled[1].sourceTypography).toBeUndefined();
    });

    it('guards zero-weight buckets in mergeColorBuckets/sparse histogram, translucent perimeter in sourceInk, and buffer growth in sourceAppearance', () => {
        // Empty sparse histogram returns [0,0,0,0].
        expect(mergeSparseColorHistogram()).toEqual([0, 0, 0, 0]);

        // mergeColorBuckets skips zero-weight center & neighbor buckets and matches sparse histogram.
        const buckets = new Map<number, [number, number, number, number]>([
            [((240 & 0xf0) << 4) | (240 & 0xf0) | (240 >>> 4), [0, 0, 0, 0]],
            [((240 & 0xf0) << 4) | (240 & 0xf0) | (224 >>> 4), [240 * 10, 240 * 10, 232 * 10, 10]],
            [((224 & 0xf0) << 4) | (240 & 0xf0) | (224 >>> 4), [234 * 5, 240 * 5, 232 * 5, 5]],
            [((16 & 0xf0) << 4) | (16 & 0xf0) | (16 >>> 4), [20 * 3, 20 * 3, 20 * 3, 3]],
            // Out-of-tolerance neighbor (diff > 12) in adjacent bin:
            [((240 & 0xf0) << 4) | (240 & 0xf0) | (208 >>> 4), [240 * 2, 240 * 2, 210 * 2, 2]],
        ]);
        expect(mergeColorBuckets(buckets)).toEqual([238, 240, 232, 15]);
        expect(mergeColorBuckets(new Map([[0, [0, 0, 0, 0]]]))).toEqual([0, 0, 0, 0]);

        addSparseColorSample(240, 240, 232, 10);
        addSparseColorSample(234, 240, 232, 5);
        addSparseColorSample(20, 20, 20, 3);
        expect(mergeSparseColorHistogram()).toEqual([238, 240, 232, 15]);

        // Translucent perimeter pixel triggers alpha guard in observeFullHorizon.matches.
        const img = fillRgba(80, 60, 255, 255, 255, 255);
        paintRect(img, 80, 20, 20, 60, 36, 15, 15, 15);
        // Put alpha=200 on top perimeter of the 8px-padded observation ROI (x=30, y=12).
        img[(12 * 80 + 30) * 4 + 3] = 200;
        expect(observeImageSourceInk(img, 80, 60, {x0: 20, y0: 20, x1: 60, y1: 36}, [{x0: 20, y0: 20, x1: 60, y1: 36}])).toBeUndefined();

        // Near-flat JPEG text with >256 candidate ink pixels exercises growNearFlatCandBuffers.
        const bigW = 200;
        const bigH = 80;
        const jpeg = fillRgba(bigW, bigH, 248, 248, 248, 255);
        // Add subtle JPEG jitter on the outer ring.
        for (let x = 10; x < 180; x += 2) {
            const o = (18 * bigW + x) * 4;
            jpeg[o] = 246;
            jpeg[o + 1] = 249;
            jpeg[o + 2] = 247;
        }
        // Paint >400 ink pixels inside the box to grow near-flat candidate buffers past 256.
        paintRect(jpeg, bigW, 25, 24, 155, 36, 22, 26, 34);
        const region: ImageTextRegion = {
            text: 'Wide near flat text',
            bbox: {x0: 20, y0: 20, x1: 165, y1: 42},
            sourceBoxes: [{x0: 20, y0: 20, x1: 165, y1: 42}],
        };
        const appearances = observeImageSourceAppearances(jpeg, bigW, bigH, [region], r => r.bbox, {includeNearFlatMetrics: true});
        const appearance = appearances.get(region);
        expect(appearance?.foreground).toBe('rgb(22,26,34)');
        expect(appearance?.inkBoxes).toHaveLength(1);
    });
});
