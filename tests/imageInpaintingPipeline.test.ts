import {performance} from 'node:perf_hooks';
import {describe, expect, it, vi} from 'vitest';
import type {ImageBox} from '@/src/features/image-translation/core/sceneIr';
import {
    AlphaProtectionError,
    clearAlphaProtectedRects,
    isAlphaProtected,
    isTrustedAlphaRectangles,
    planAlphaProtection,
    regionTouchesAlphaProtection,
} from '@/src/features/image-translation/inpainting/alphaProtection';
import {
    applyNeuralCropOutput,
    buildNeuralCropMapping,
    createNeuralLamaPort,
    type NeuralFallbackReason,
} from '@/src/features/image-translation/inpainting/neuralLama';
import {
    fillPendingStrokeMaskBfs,
    runStrokeRepair,
    type StrokeRepairRegion,
} from '@/src/features/image-translation/inpainting/strokeRepair';
import {
    runUnifiedBackgroundRepair,
    runUnifiedBackgroundRepairSync,
} from '@/src/features/image-translation/inpainting/pipeline';

function createCanvas(width: number, height: number, r = 255, g = 255, b = 255, a = 255): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) {
        pixels[i] = r;
        pixels[i + 1] = g;
        pixels[i + 2] = b;
        pixels[i + 3] = a;
    }
    return pixels;
}

function setPx(
    pixels: Uint8ClampedArray,
    width: number,
    x: number,
    y: number,
    r: number,
    g: number,
    b: number,
    a = 255,
): void {
    const o = (y * width + x) * 4;
    pixels[o] = r;
    pixels[o + 1] = g;
    pixels[o + 2] = b;
    pixels[o + 3] = a;
}

function fillRect(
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
            setPx(pixels, width, x, y, r, g, b, a);
        }
    }
}

function drawGlyphRow(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    height: number,
    r: number,
    g: number,
    b: number,
    stemWidth = 3,
    pitch = 16,
): void {
    for (let gx = x0; gx < x1 - stemWidth; gx += pitch) {
        fillRect(pixels, width, gx, y0, gx + stemWidth, y0 + height, r, g, b);
        fillRect(pixels, width, gx, y0, gx + Math.min(8, x1 - gx), y0 + 2, r, g, b);
        fillRect(pixels, width, gx, y0 + height - 2, gx + Math.min(8, x1 - gx), y0 + height, r, g, b);
    }
}

function colorRetention(
    before: Uint8ClampedArray,
    after: Uint8ClampedArray,
    width: number,
    box: ImageBox,
    match: (r: number, g: number, b: number) => boolean,
    tolerance = 14,
): number {
    let total = 0;
    let kept = 0;
    for (let y = box.y0; y < box.y1; y += 1) {
        for (let x = box.x0; x < box.x1; x += 1) {
            const o = (y * width + x) * 4;
            if (!match(before[o], before[o + 1], before[o + 2])) continue;
            total += 1;
            const diff = Math.max(
                Math.abs(after[o] - before[o]),
                Math.abs(after[o + 1] - before[o + 1]),
                Math.abs(after[o + 2] - before[o + 2]),
            );
            if (diff <= tolerance) kept += 1;
        }
    }
    return total === 0 ? 1 : kept / total;
}

function countDarkInk(pixels: Uint8ClampedArray, width: number, box: ImageBox, threshold = 160): number {
    let count = 0;
    for (let y = box.y0; y < box.y1; y += 1) {
        for (let x = box.x0; x < box.x1; x += 1) {
            const o = (y * width + x) * 4;
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            if (Math.min(r, g, b) < threshold && !(r > 220 && g > 220 && b < 160)) {
                count += 1;
            }
        }
    }
    return count;
}

describe('inpainting/alphaProtection', () => {
    it('skips alpha scanning entirely when isOpaquePage is true', () => {
        const pixels = createCanvas(32, 32, 255, 255, 255, 0);
        const result = planAlphaProtection(pixels, 32, 32, [{bbox: {x0: 4, y0: 4, x1: 20, y1: 20}}], {
            isOpaquePage: true,
            requireConfirmedTransparency: true,
        });
        expect(result).toBeUndefined();
    });

    it('handles invalid buffer dimensions gracefully and strictly', () => {
        const short = new Uint8ClampedArray(16);
        expect(planAlphaProtection(short, 0, 10, [])).toBeUndefined();
        expect(planAlphaProtection(short, 10, 10, [])).toBeUndefined();
        expect(() => planAlphaProtection(short, 10, 10, [], {requireConfirmedTransparency: true}))
            .toThrow(AlphaProtectionError);
        expect(() => planAlphaProtection(short, 9000, 1, [], {requireConfirmedTransparency: true}))
            .toThrow(AlphaProtectionError);
    });

    it('freezes low-alpha spans, caches repeated boxes, merges vertical rectangles, and verifies trust', () => {
        const width = 40;
        const height = 40;
        const pixels = createCanvas(width, height, 255, 255, 255, 200);
        // Inner low-alpha hole across two separate horizontal spans
        fillRect(pixels, width, 6, 8, 10, 12, 10, 20, 30, 50);
        fillRect(pixels, width, 14, 8, 18, 12, 10, 20, 30, 50);
        // Non-uniform outer alpha on second region
        fillRect(pixels, width, 24, 24, 34, 34, 255, 255, 255, 255);
        setPx(pixels, width, 23, 24, 255, 255, 255, 128);
        // Region with alpha=0 outer ring (threshold 0 => ignored)
        const zeroBox: ImageBox = {x0: 25, y0: 5, x1: 32, y1: 12};
        fillRect(pixels, width, 24, 4, 33, 13, 0, 0, 0, 0);
        // Touching edge + conflicting multi-box alphas
        const conflictBox: ImageBox = {x0: 2, y0: 24, x1: 10, y1: 30};
        fillRect(pixels, width, 1, 23, 11, 31, 255, 255, 255, 240);
        // Region with alpha=200 touching bottom edge & non-matching right border
        const boxA: ImageBox = {x0: 4, y0: 6, x1: 20, y1: 14};
        const boxB: ImageBox = {x0: 24, y0: 24, x1: 34, y1: 34};

        const protection = planAlphaProtection(pixels, width, height, [
            {bbox: boxA, sourceBoxes: [boxA, boxA]},
            {bbox: boxA, sourceBoxes: [boxA, conflictBox]},
            {bbox: boxB},
            {bbox: zeroBox},
            {bbox: {x0: 0, y0: 0, x1: 4, y1: 4}},
            {bbox: boxA, sourceBoxes: []},
        ]);
        expect(protection).toBeDefined();
        expect(protection!.rectangles).toHaveLength(2);
        expect(isTrustedAlphaRectangles(protection!.rectangles)).toBe(true);
        expect(isTrustedAlphaRectangles([...protection!.rectangles])).toBe(false);
        expect(isAlphaProtected(protection, 7, 9)).toBe(true);
        expect(isAlphaProtected(protection, 15, 9)).toBe(true);
        expect(isAlphaProtected(protection, 11, 9)).toBe(false);
        expect(isAlphaProtected(protection, 2, 9)).toBe(false);
        expect(isAlphaProtected(protection, 30, 9)).toBe(false);
        expect(isAlphaProtected(protection, 7, -1)).toBe(false);
        expect(isAlphaProtected(protection, 7, 999)).toBe(false);
        expect(isAlphaProtected(undefined, 7, 9)).toBe(false);

        expect(regionTouchesAlphaProtection(undefined, [boxA])).toBe(false);
        expect(regionTouchesAlphaProtection(protection, [{x0: 25, y0: 25, x1: 35, y1: 35}])).toBe(false);
        expect(regionTouchesAlphaProtection(protection, [{x0: 5, y0: 7, x1: 9, y1: 10}], 1)).toBe(true);

        // Non-uniform top/bottom border and right border checks
        const borderTest = createCanvas(20, 20, 255, 255, 255, 200);
        setPx(borderTest, 20, 10, 15, 255, 255, 255, 100);
        setPx(borderTest, 20, 15, 10, 255, 255, 255, 100);
        expect(planAlphaProtection(borderTest, 20, 20, [{bbox: {x0: 5, y0: 5, x1: 15, y1: 15}}])).toBeUndefined();
    });

    it('handles overlapping sweep-line thresholds and strict transparency mode', () => {
        const width = 32;
        const height = 32;
        const pixels = createCanvas(width, height, 255, 255, 255, 255);
        // Box 1 outer alpha = 150, Box 2 outer alpha = 220 overlapping partially
        const outer1: ImageBox = {x0: 4, y0: 4, x1: 16, y1: 16};
        const outer2: ImageBox = {x0: 10, y0: 8, x1: 24, y1: 20};
        fillRect(pixels, width, 3, 3, 17, 17, 255, 255, 255, 150);
        fillRect(pixels, width, 9, 7, 25, 21, 255, 255, 255, 220);
        // Overlap pixel alpha 180 should be protected by higher threshold 220
        setPx(pixels, width, 12, 12, 10, 10, 10, 180);
        const prot = planAlphaProtection(pixels, width, height, [
            {bbox: outer1},
            {bbox: outer2},
        ]);
        expect(isAlphaProtected(prot, 12, 12)).toBe(true);

        // Two completely disjoint horizontal boxes in the same band trigger span.x0 !== end flush
        const gapPx = createCanvas(32, 16, 255, 255, 255, 255);
        setPx(gapPx, 32, 7, 4, 0, 0, 0, 100);
        setPx(gapPx, 32, 20, 4, 0, 0, 0, 100);
        const gapProt = planAlphaProtection(gapPx, 32, 16, [
            {bbox: {x0: 2, y0: 2, x1: 8, y1: 8}},
            {bbox: {x0: 18, y0: 2, x1: 24, y1: 8}},
        ]);
        expect(gapProt?.rectangles).toHaveLength(2);

        // All opaque pixels => returns undefined
        const opaque = createCanvas(16, 16, 255, 255, 255, 255);
        expect(planAlphaProtection(opaque, 16, 16, [{bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}], {
            requireConfirmedTransparency: true,
        })).toBeUndefined();

        // Strict mode throws on invalid box and on non-255 pixel in unconfirmed region
        expect(() => planAlphaProtection(opaque, 16, 16, [{bbox: {x0: -1, y0: 0, x1: 4, y1: 4}}], {
            requireConfirmedTransparency: true,
        })).toThrow(AlphaProtectionError);
        const leaky = createCanvas(16, 16, 255, 255, 255, 255);
        setPx(leaky, 16, 2, 2, 0, 0, 0, 200);
        expect(() => planAlphaProtection(leaky, 16, 16, [{bbox: {x0: 0, y0: 0, x1: 6, y1: 6}}], {
            requireConfirmedTransparency: true,
        })).toThrow(AlphaProtectionError);

        // Non-empty alpha map where no pixels are below threshold
        expect(planAlphaProtection(opaque, 16, 16, [{bbox: {x0: 2, y0: 2, x1: 12, y1: 12}}])).toBeUndefined();
    });

    it('enforces box, footprint, work, run, rectangle, and clear-rect budgets', () => {
        const tiny = createCanvas(16, 16, 255, 255, 255, 255);
        const manyRegions = Array.from({length: 8193}, () => ({bbox: {x0: 1, y0: 1, x1: 4, y1: 4}}));
        expect(() => planAlphaProtection(tiny, 16, 16, manyRegions)).toThrow(AlphaProtectionError);

        // Footprint count overflow in strict mode
        expect(() => planAlphaProtection(
            tiny,
            16,
            16,
            [{bbox: {x0: 1, y0: 1, x1: 2, y1: 2}}],
            {
                requireConfirmedTransparency: true,
                resolveBoxes: () => Array.from({length: 8193}, () => ({x0: 1, y0: 1, x1: 2, y1: 2})),
            },
        )).toThrow(AlphaProtectionError);

        // MAX_WORK overflow during perimeter check (520 distinct boxes)
        const big = new Uint8ClampedArray(4096 * 4096 * 4);
        const workBoxes = Array.from({length: 520}, (_, idx) => ({
            bbox: {x0: 1 + (idx % 20), y0: 1 + Math.floor(idx / 20), x1: 4095, y1: 4094 - (idx % 10)},
        }));
        expect(() => planAlphaProtection(big, 4096, 4096, workBoxes)).toThrow(AlphaProtectionError);

        // MAX_WORK overflow during sweep-line band check (perimeter ~5M < 8.38M, sweep-line ~10M > 8.38M)
        const bandPx = createCanvas(16, 4096, 255, 255, 255, 255);
        const bandRegions = Array.from({length: 2500}, (_, idx) => ({
            bbox: {x0: 1 + (idx % 10), y0: 1 + idx, x1: 2 + (idx % 10), y1: 1001 + idx},
        }));
        expect(() => planAlphaProtection(bandPx, 16, 4096, bandRegions)).toThrow(AlphaProtectionError);

        // MAX_RUNS overflow (> 65_536 runs)
        const runsW = 520;
        const runsH = 270;
        const runsPx = createCanvas(runsW, runsH, 255, 255, 255, 255);
        for (let y = 2; y < 268; y += 1) {
            for (let x = 2; x < 516; x += 2) {
                setPx(runsPx, runsW, x, y, 0, 0, 0, 100);
            }
        }
        expect(() => planAlphaProtection(runsPx, runsW, runsH, [{bbox: {x0: 1, y0: 1, x1: runsW - 1, y1: runsH - 1}}]))
            .toThrow(AlphaProtectionError);

        // MAX_RECTS overflow (> 4096 distinct rectangles)
        const rectsW = 200;
        const rectsH = 200;
        const rectsPx = createCanvas(rectsW, rectsH, 255, 255, 255, 255);
        for (let y = 2; y < 198; y += 2) {
            for (let x = 2; x < 198; x += 2) {
                setPx(rectsPx, rectsW, x, y, 0, 0, 0, 100);
            }
        }
        expect(() => planAlphaProtection(rectsPx, rectsW, rectsH, [{bbox: {x0: 1, y0: 1, x1: rectsW - 1, y1: rectsH - 1}}]))
            .toThrow(AlphaProtectionError);
    });

    it('splits clear rectangles around protected holes and enforces layout budgets', () => {
        const box: ImageBox = {x0: 0, y0: 0, x1: 100, y1: 100};
        const cleared = clearAlphaProtectedRects({
            rectangles: [
                {x0: 120, y0: 0, x1: 140, y1: 20},
                {x0: 40, y0: 40, x1: 60, y1: 60},
                {x0: 20, y0: 10, x1: 30, y1: 20},
            ],
        }, box);
        expect(cleared.length).toBeGreaterThan(0);
        for (const rect of cleared) {
            expect(rect.x1).toBeGreaterThan(rect.x0);
            expect(rect.y1).toBeGreaterThan(rect.y0);
        }

        // Duplicate/containment removal across candidate splits
        const containCleared = clearAlphaProtectedRects({
            rectangles: [
                {x0: 10, y0: 10, x1: 20, y1: 20},
                {x0: 10, y0: 20, x1: 20, y1: 30},
            ],
        }, {x0: 0, y0: 0, x1: 40, y1: 40});
        expect(containCleared.length).toBeGreaterThan(0);

        // Budget exhausted at each branch: hole loop, candidate loop, contains existing, contains splice
        expect(() => clearAlphaProtectedRects({rectangles: [{x0: 0, y0: 0, x1: 5, y1: 5}]}, box, {remaining: 0}))
            .toThrow(AlphaProtectionError);
        expect(() => clearAlphaProtectedRects({rectangles: [{x0: 10, y0: 10, x1: 20, y1: 20}]}, box, {remaining: 1}))
            .toThrow(AlphaProtectionError);
        expect(() => clearAlphaProtectedRects({rectangles: [{x0: 10, y0: 10, x1: 20, y1: 20}]}, box, {remaining: 2}))
            .toThrow(AlphaProtectionError);
        expect(() => clearAlphaProtectedRects({rectangles: [{x0: 10, y0: 10, x1: 20, y1: 20}]}, box, {remaining: 4}))
            .toThrow(AlphaProtectionError);
        // Trigger splice budget: 2nd candidate strictly larger than 1st candidate (y0 < y1 full width after narrow strip)
        expect(() => clearAlphaProtectedRects({
            rectangles: [
                {x0: 10, y0: 10, x1: 20, y1: 20},
                {x0: 30, y0: 30, x1: 40, y1: 40},
            ],
        }, box, {remaining: 18})).toThrow(AlphaProtectionError);

        // MAX_LAYOUT_RECTS (> 64) exhaustion with 18 diagonal holes (18 * 4 = 72 > 64)
        const holes = Array.from({length: 18}, (_, i) => ({
            x0: 10 + i * 10,
            y0: 10 + i * 10,
            x1: 14 + i * 10,
            y1: 14 + i * 10,
        }));
        expect(() => clearAlphaProtectedRects({rectangles: holes}, {x0: 0, y0: 0, x1: 220, y1: 220}))
            .toThrow(AlphaProtectionError);
    });

    it('splices out dominated candidate rectangles cleanly', () => {
        const res = clearAlphaProtectedRects({
            rectangles: [
                {x0: 10, y0: 0, x1: 20, y1: 10},
                {x0: 0, y0: 20, x1: 10, y1: 30},
            ],
        }, {x0: 0, y0: 0, x1: 40, y1: 40});
        // Full-width top strip [0..40,0..10] dominates smaller candidates
        expect(res.some(r => r.x0 === 0 && r.y0 === 10 && r.x1 === 40 && r.y1 === 20)).toBe(true);
    });

    it('covers splice inside add when a new rectangle supersedes an older rectangle', () => {
        // After hole1 removes [20..80, 0..100] leaving left [0..20,0..100] and right [80..100,0..100],
        // hole2 at [10..30, 10..20] creates partial rects; even simpler: hole1 cuts middle-right, hole2 cuts middle-left
        const res = clearAlphaProtectedRects({
            rectangles: [
                {x0: 40, y0: 0, x1: 50, y1: 20},
                {x0: 10, y0: 20, x1: 40, y1: 100},
            ],
        }, {x0: 0, y0: 0, x1: 100, y1: 100});
        expect(res.length).toBeGreaterThan(0);
    });
});

describe('inpainting/neuralLama', () => {
    it('builds 64-aligned identity crop mapping with mirrored RGB padding and zero padded mask', () => {
        const width = 100;
        const height = 80;
        const pixels = createCanvas(width, height, 100, 150, 200, 255);
        expect(buildNeuralCropMapping(pixels, width, height, {x0: 50, y0: 50, x1: 50, y1: 60})).toBeUndefined();

        const mapping = buildNeuralCropMapping(pixels, width, height, {x0: 30, y0: 20, x1: 50, y1: 40}, {padding: 10});
        expect(mapping).toBeDefined();
        expect(mapping!.sourceWidth).toBe(40);
        expect(mapping!.sourceHeight).toBe(40);
        expect(mapping!.contentWidth).toBe(40);
        expect(mapping!.contentHeight).toBe(40);
        expect(mapping!.patch.width).toBe(128);
        expect(mapping!.patch.height).toBe(128);
        // Mirrored pad pixel matches valid border RGB, mask stays 0
        expect(mapping!.patch.image[45]).toBeCloseTo(100 / 255, 5);
        expect(mapping!.patch.mask[45]).toBe(0);
        expect(mapping!.patch.mask[50 * 128 + 50]).toBe(0);
        // Target center pixel masked as 1
        expect(mapping!.patch.mask[20 * 128 + 20]).toBe(1);
    });

    it('supports area-weighted downscaling <= 512 and custom stroke masks', () => {
        const width = 700;
        const height = 600;
        const pixels = createCanvas(width, height, 120, 140, 160, 255);
        const mask = new Uint8Array(10 * 10);
        mask[5 * 10 + 5] = 1;
        const mapping = buildNeuralCropMapping(pixels, width, height, {x0: 50, y0: 50, x1: 650, y1: 550}, {
            padding: 16,
            maxSide: 512,
            align: 64,
            resolveStrokeMask: () => ({mask, maskBox: {x0: 100, y0: 100, x1: 110, y1: 110}}),
        });
        expect(mapping).toBeDefined();
        expect(mapping!.patch.width).toBeLessThanOrEqual(512);
        expect(mapping!.patch.height).toBeLessThanOrEqual(512);

        // Cover snapLamaBucket 256 / 384 / 512 and custom non-64 align branch
        const big = createCanvas(450, 320, 120, 140, 160, 255);
        expect(buildNeuralCropMapping(big, 450, 320, {x0: 10, y0: 10, x1: 160, y1: 220}, {padding: 0})!.patch).toMatchObject({width: 256, height: 256});
        expect(buildNeuralCropMapping(big, 450, 320, {x0: 10, y0: 10, x1: 300, y1: 270}, {padding: 0})!.patch).toMatchObject({width: 384, height: 384});
        expect(buildNeuralCropMapping(big, 450, 320, {x0: 10, y0: 10, x1: 420, y1: 310}, {padding: 0})!.patch).toMatchObject({width: 512, height: 384});
        expect(buildNeuralCropMapping(big, 450, 320, {x0: 10, y0: 10, x1: 60, y1: 50}, {padding: 0, align: 32})!.patch).toMatchObject({width: 64, height: 64});
        expect(mapping!.patch.width % 64).toBe(0);
        expect(mapping!.patch.height % 64).toBe(0);

        // Mismatched stroke mask length leaves mask untouched without crashing
        const badMask = buildNeuralCropMapping(pixels, width, height, {x0: 10, y0: 10, x1: 20, y1: 20}, {
            padding: 4,
            resolveStrokeMask: () => ({mask: new Uint8Array(3), maskBox: {x0: 10, y0: 10, x1: 20, y1: 20}}),
        });
        expect(badMask).toBeDefined();
        expect(badMask!.patch.mask.every(v => v === 0)).toBe(true);
    });

    it('applies identity and downscaled outputs with seam feathering, hard-edge guard, and alpha protection', () => {
        const width = 40;
        const height = 40;
        const pixels = createCanvas(width, height, 200, 200, 200, 255);
        fillRect(pixels, width, 10, 10, 20, 20, 20, 20, 20, 255);
        // Protect one pixel inside box AND one pixel on the adjacent left border (9,12) via enclosing region
        setPx(pixels, width, 15, 15, 11, 22, 33, 50);
        setPx(pixels, width, 9, 12, 0, 0, 0, 50);
        const prot = planAlphaProtection(pixels, width, height, [
            {bbox: {x0: 6, y0: 6, x1: 24, y1: 24}},
        ]);
        expect(isAlphaProtected(prot, 15, 15)).toBe(true);
        expect(isAlphaProtected(prot, 9, 12)).toBe(true);
        const mapping = buildNeuralCropMapping(pixels, width, height, {x0: 10, y0: 10, x1: 20, y1: 20}, {padding: 10})!;

        // Wrong length and non-finite outputs fail without mutating pixels
        const snapshot = new Uint8ClampedArray(pixels);
        expect(applyNeuralCropOutput(pixels, width, height, mapping, new Float32Array(12))).toBe(false);
        const nanOut = new Float32Array(mapping.patch.width * mapping.patch.height * 3);
        nanOut[0] = Number.NaN;
        expect(applyNeuralCropOutput(pixels, width, height, mapping, nanOut)).toBe(false);
        expect(pixels).toEqual(snapshot);

        // Mild seam (diff 10 <= 48) feathers; clampByte covers <= 0 and >= 255
        const out = new Float32Array(mapping.patch.width * mapping.patch.height * 3);
        out.fill(210 / 255);
        out[10 * mapping.patch.width + 10] = -0.2;
        out[mapping.patch.width * mapping.patch.height + 10 * mapping.patch.width + 10] = 1.4;
        // Transparent unprotected border pixel at (9,13)
        setPx(pixels, width, 9, 13, 0, 0, 0, 0);
        expect(applyNeuralCropOutput(pixels, width, height, mapping, out, {
            featherBorder: 2,
            featherMaxDiff: 48,
            protection: prot,
        })).toBe(true);
        // Protected pixel (15,15) keeps original RGB
        const po = (15 * width + 15) * 4;
        expect([pixels[po], pixels[po + 1], pixels[po + 2]]).toEqual([11, 22, 33]);
        // Interior feathered border pixel blends toward 200
        const bo = (10 * width + 15) * 4;
        expect(pixels[bo]).toBeGreaterThanOrEqual(200);
        expect(pixels[bo]).toBeLessThan(210);

        // Hard edge (> featherMaxDiff) does not bleed border color; featherBorder=0 skips probe
        const hardPx = createCanvas(40, 40, 0, 0, 0, 255);
        const hardMap = buildNeuralCropMapping(hardPx, 40, 40, {x0: 10, y0: 10, x1: 20, y1: 20}, {padding: 4})!;
        const hardOut = new Float32Array(hardMap.patch.width * hardMap.patch.height * 3).fill(1);
        applyNeuralCropOutput(hardPx, 40, 40, hardMap, hardOut, {featherBorder: 2, featherMaxDiff: 48});
        expect(hardPx[(10 * 40 + 15) * 4]).toBe(255);
        applyNeuralCropOutput(hardPx, 40, 40, hardMap, hardOut, {featherBorder: 0});

        // Out-of-bounds border probe (box touching image edge)
        const edgePx = createCanvas(16, 16, 100, 100, 100, 255);
        const edgeMap = buildNeuralCropMapping(edgePx, 16, 16, {x0: 0, y0: 0, x1: 16, y1: 16}, {padding: 0})!;
        const edgeOut = new Float32Array(edgeMap.patch.width * edgeMap.patch.height * 3).fill(120 / 255);
        expect(applyNeuralCropOutput(edgePx, 16, 16, edgeMap, edgeOut, {featherBorder: 2})).toBe(true);

        // Downscaled bilinear write-back
        const bigPx = createCanvas(200, 160, 100, 120, 140, 255);
        const bigMap = buildNeuralCropMapping(bigPx, 200, 160, {x0: 20, y0: 20, x1: 180, y1: 140}, {
            padding: 10,
            maxSide: 64,
            align: 64,
        })!;
        const bigOut = new Float32Array(bigMap.patch.width * bigMap.patch.height * 3).fill(0.5);
        expect(applyNeuralCropOutput(bigPx, 200, 160, bigMap, bigOut)).toBe(true);
        expect(bigPx[(80 * 200 + 80) * 4]).toBe(128);
    });

    it('gracefully falls back on unavailable, aborted, empty, invalid, and throwing runners', async () => {
        const reasons: NeuralFallbackReason[] = [];
        const onFallback = (reason: NeuralFallbackReason) => { reasons.push(reason); };
        const pixels = createCanvas(32, 32, 100, 100, 100, 255);
        const box: ImageBox = {x0: 8, y0: 8, x1: 20, y1: 20};

        // Unavailable
        const missing = createNeuralLamaPort(undefined, {onFallback});
        expect(await missing(pixels, 32, 32, box)).toBe(false);

        // Pre-aborted
        const controller = new AbortController();
        controller.abort();
        const aborted = createNeuralLamaPort(async () => undefined, {onFallback});
        expect(await aborted(pixels, 32, 32, box, controller.signal)).toBe(false);

        // Empty box
        expect(await aborted(pixels, 32, 32, {x0: 5, y0: 5, x1: 5, y1: 10})).toBe(false);

        // Undefined / invalid output
        const undefPort = createNeuralLamaPort(async () => undefined, {onFallback});
        expect(await undefPort(pixels, 32, 32, box)).toBe(false);

        // Aborted mid-run
        const midAbort = new AbortController();
        const midPort = createNeuralLamaPort(async (patch) => {
            midAbort.abort();
            return new Float32Array(patch.width * patch.height * 3).fill(0.5);
        }, {onFallback});
        expect(await midPort(pixels, 32, 32, box, midAbort.signal)).toBe(false);

        // Throwing while not aborted vs while aborted
        const throwPort = createNeuralLamaPort(async () => {
            throw new Error('gpu-lost');
        }, {onFallback});
        expect(await throwPort(pixels, 32, 32, box)).toBe(false);
        const throwAbortedCtrl = new AbortController();
        const throwAbortedPort = createNeuralLamaPort(async () => {
            throwAbortedCtrl.abort();
            throw new Error('cancelled');
        }, {onFallback});
        expect(await throwAbortedPort(pixels, 32, 32, box, throwAbortedCtrl.signal)).toBe(false);

        // Success
        const okPort = createNeuralLamaPort(async (patch) => new Float32Array(patch.width * patch.height * 3).fill(0.75));
        expect(await okPort(pixels, 32, 32, box)).toBe(true);
        expect(pixels[(14 * 32 + 14) * 4]).toBe(191);

        expect(reasons).toEqual([
            'unavailable',
            'aborted',
            'invalid-output',
            'aborted',
            'error',
            'aborted',
        ]);
    });
});

describe('inpainting/strokeRepair', () => {
    it('fast-fills exact uniform flat boxes while rejecting interior highlights and edge/alpha violations', () => {
        const width = 120;
        const height = 80;
        const pixels = createCanvas(width, height, 250, 250, 250, 255);
        // Box 1: pure uniform perimeter with dark ink inside => O(perim) fast path
        drawGlyphRow(pixels, width, 16, 16, 80, 18, 20, 20, 20);
        // Box 2: pure uniform white perimeter but yellow highlight completely inside => MUST NOT wipe highlight!
        fillRect(pixels, width, 14, 46, 86, 66, 255, 252, 20, 255);
        drawGlyphRow(pixels, width, 20, 48, 80, 16, 20, 20, 20);
        // Box 3: transparent interior pixel inside pure uniform perimeter => falls out of fast path
        const alphaInsideBox: ImageBox = {x0: 94, y0: 14, x1: 112, y1: 36};
        setPx(pixels, width, 102, 25, 250, 250, 250, 120);
        // Box 4: touching edge => skips fast path
        drawGlyphRow(pixels, width, 0, 50, 10, 16, 20, 20, 20);

        const res = runStrokeRepair(pixels, width, height, [
            {bbox: {x0: 10, y0: 12, x1: 86, y1: 38}},
            {bbox: {x0: 10, y0: 42, x1: 90, y1: 70}},
            {bbox: alphaInsideBox},
            {bbox: {x0: 0, y0: 48, x1: 12, y1: 68}},
            {bbox: {x0: 10, y0: 10, x1: 10, y1: 20}},
            {bbox: {x0: 10, y0: 10, x1: 40, y1: 30}, preserveSource: true},
        ]);

        expect(res.stats.uniformFastPathBoxes).toBe(1);
        expect(res.vectorEraseRects.some(r => r.x <= 10 && r.y <= 12 && r.x + r.width >= 86 && r.y + r.height >= 38)).toBe(true);
        // Yellow highlight inside box 2 preserved >= 99.5%
        const hlBefore = createCanvas(width, height, 250, 250, 250, 255);
        fillRect(hlBefore, width, 14, 46, 86, 66, 255, 252, 20, 255);
        drawGlyphRow(hlBefore, width, 20, 48, 80, 16, 20, 20, 20);
        expect(colorRetention(hlBefore, pixels, width, {x0: 14, y0: 46, x1: 86, y1: 66}, (r, g, b) => r > 240 && g > 240 && b < 100)).toBeGreaterThanOrEqual(0.995);
        // Non-uniform left/right border check
        const sidePx = createCanvas(40, 40, 255, 255, 255, 255);
        setPx(sidePx, 40, 4, 15, 200, 200, 200, 255);
        setPx(sidePx, 40, 20, 15, 255, 255, 255, 255);
        const sideRes = runStrokeRepair(sidePx, 40, 40, [{bbox: {x0: 5, y0: 10, x1: 20, y1: 25}}]);
        expect(sideRes.stats.uniformFastPathBoxes).toBe(0);
    });

    it('preserves Pair 2 blue highlight >= 99.5% and Pair 3 yellow+white split with 0 dark ink', () => {
        // Pair 2 synthetic blue highlight + white split + clipped descender
        const p2W = 300;
        const p2H = 80;
        const p2Src = createCanvas(p2W, p2H, 252, 252, 252, 255);
        fillRect(p2Src, p2W, 20, 18, 190, 52, 198, 216, 246, 255);
        drawGlyphRow(p2Src, p2W, 28, 24, 270, 22, 20, 24, 30, 3, 18);
        // Add clipped descender extending 6px below y1=48
        fillRect(p2Src, p2W, 64, 46, 67, 54, 20, 24, 30);
        // Add slight JPEG noise outside highlight so O(perim) uniform fast path doesn't trigger
        setPx(p2Src, p2W, 19, 18, 250, 250, 250);
        const p2Work = new Uint8ClampedArray(p2Src);
        const p2Res = runStrokeRepair(p2Work, p2W, p2H, [{bbox: {x0: 20, y0: 22, x1: 276, y1: 48}}]);
        const blueKeep = colorRetention(p2Src, p2Work, p2W, {x0: 20, y0: 22, x1: 190, y1: 48}, (r, _g, b) => b - r >= 25 && b >= 200);
        expect(blueKeep).toBeGreaterThanOrEqual(0.995);
        expect(countDarkInk(p2Work, p2W, {x0: 20, y0: 22, x1: 276, y1: 56}, 160)).toBe(0);
        expect(p2Res.stats.descenderPixelsErased).toBeGreaterThan(0);
        expect(p2Res.classifications[0].kind).toBe('highlight-segments');
        expect(p2Res.highlightEraseSpans.length).toBeGreaterThanOrEqual(1);

        // Pair 3 synthetic yellow highlight + white right split + bold cap-stem guard
        const p3W = 320;
        const p3H = 80;
        const p3Src = createCanvas(p3W, p3H, 255, 255, 255, 255);
        fillRect(p3Src, p3W, 20, 16, 220, 56, 255, 252, 10, 255);
        // Bold wide vertical stems like "TERMS OF USE" (8px wide!)
        drawGlyphRow(p3Src, p3W, 28, 24, 300, 22, 18, 18, 22, 8, 20);
        // Add tiny 1px noise at border so per-column path executes
        setPx(p3Src, p3W, 19, 16, 253, 253, 253);
        const p3Work = new Uint8ClampedArray(p3Src);
        const p3Res = runStrokeRepair(p3Work, p3W, p3H, [{bbox: {x0: 20, y0: 20, x1: 304, y1: 50}}]);
        const yellowKeep = colorRetention(p3Src, p3Work, p3W, {x0: 20, y0: 20, x1: 220, y1: 50}, (r, g, b) => r > 220 && g > 220 && b < 160);
        expect(yellowKeep).toBeGreaterThanOrEqual(0.995);
        expect(countDarkInk(p3Work, p3W, {x0: 20, y0: 20, x1: 304, y1: 50}, 160)).toBe(0);
        expect(p3Res.classifications[0].kind).toBe('highlight-segments');
    });

    it('handles light-on-dark polarity, solid-ink fallback, strokeMask reuse, and JPEG de-ringing', () => {
        // Light ink on dark background with light descender
        const darkW = 120;
        const darkH = 60;
        const darkPx = createCanvas(darkW, darkH, 24, 28, 36, 255);
        setPx(darkPx, darkW, 9, 12, 26, 30, 38);
        drawGlyphRow(darkPx, darkW, 16, 16, 100, 18, 240, 240, 245, 3, 16);
        fillRect(darkPx, darkW, 48, 33, 50, 38, 240, 240, 245);
        const darkRes = runStrokeRepair(darkPx, darkW, darkH, [{bbox: {x0: 12, y0: 14, x1: 104, y1: 35}}]);
        expect(darkRes.classifications[0].kind).toBe('solid');
        expect(darkRes.stats.descenderPixelsErased).toBeGreaterThan(0);

        // Solid dark box (no valid background column => fallbackLum path)
        const solidDark = createCanvas(30, 30, 10, 10, 10, 255);
        setPx(solidDark, 30, 4, 4, 15, 15, 15);
        runStrokeRepair(solidDark, 30, 30, [{bbox: {x0: 5, y0: 5, x1: 20, y1: 20}}]);

        // StrokeMask reuse (valid mask + mismatched length fallback + out-of-window rows/cols)
        const maskW = 80;
        const maskH = 40;
        const maskPx = createCanvas(maskW, maskH, 250, 250, 250, 255);
        setPx(maskPx, maskW, 11, 11, 248, 248, 248);
        const strokeBox: ImageBox = {x0: 12, y0: 12, x1: 32, y1: 28};
        const strokeMask = new Uint8Array(20 * 16);
        for (let y = 0; y < 16; y += 1) {
            for (let x = 2; x < 5; x += 1) {
                strokeMask[y * 20 + x] = 1;
                setPx(maskPx, maskW, 12 + x, 12 + y, 15, 15, 15);
            }
        }
        const reused = runStrokeRepair(maskPx, maskW, maskH, [{
            bbox: strokeBox,
            strokeMask,
            strokeMaskBox: strokeBox,
        }]);
        expect(reused.stats.strokeMaskReusedBoxes).toBe(1);
        expect(countDarkInk(maskPx, maskW, strokeBox, 160)).toBe(0);

        // Out-of-bounds maskBox coordinates skipped cleanly + invalid length falls back
        const partialPx = createCanvas(40, 40, 250, 250, 250, 255);
        setPx(partialPx, 40, 11, 11, 249, 249, 249);
        const mismatched = runStrokeRepair(partialPx, 40, 40, [{
            bbox: {x0: 12, y0: 12, x1: 28, y1: 28},
            strokeMask: new Uint8Array(4),
            strokeMaskBox: {x0: 12, y0: 12, x1: 28, y1: 28},
        }]);
        expect(mismatched.stats.strokeMaskReusedBoxes).toBe(0);

        // 3px flat-zone JPEG DCT mosquito ringing cleanup (ΔRGB 6 near erased stroke)
        const ringW = 100;
        const ringH = 60;
        const ringPx = createCanvas(ringW, ringH, 252, 252, 252, 255);
        setPx(ringPx, ringW, 11, 11, 250, 250, 250);
        // Stroke bar at x=30..33
        fillRect(ringPx, ringW, 30, 18, 33, 38, 20, 20, 20);
        // Ringing pixel at x=36 (3px outside 1px dilation) with ΔRGB = 6
        setPx(ringPx, ringW, 36, 26, 246, 246, 246);
        const ringOff = new Uint8ClampedArray(ringPx);
        const resOn = runStrokeRepair(ringPx, ringW, ringH, [{bbox: {x0: 12, y0: 12, x1: 80, y1: 42}}], {enableDeringing: true});
        const resOff = runStrokeRepair(ringOff, ringW, ringH, [{bbox: {x0: 12, y0: 12, x1: 80, y1: 42}}], {enableDeringing: false});
        expect(resOn.stats.deringedPixels).toBeGreaterThan(0);
        expect(ringPx[(26 * ringW + 36) * 4]).toBe(252);
        expect(resOff.stats.deringedPixels).toBe(0);
        expect(ringOff[(26 * ringW + 36) * 4]).toBe(246);

        // Tiny 2x2 box and zero-ink box
        const tiny = createCanvas(20, 20, 250, 250, 250, 255);
        setPx(tiny, 20, 9, 9, 248, 248, 248);
        runStrokeRepair(tiny, 20, 20, [{bbox: {x0: 10, y0: 10, x1: 12, y1: 12}}]);
    });

    it('preserves horizontal ruled lines, rejects oversized/edge descenders, merges AA slivers, and detects textured/striped bg', () => {
        // Horizontal ruled line extending across left & right margins with vertical glyph crossing it
        const ruleW = 120;
        const ruleH = 60;
        const rulePx = createCanvas(ruleW, ruleH, 255, 255, 255, 255);
        fillRect(rulePx, ruleW, 0, 30, ruleW, 31, 140, 170, 210);
        fillRect(rulePx, ruleW, 40, 16, 43, 40, 20, 20, 20);
        fillRect(rulePx, ruleW, 60, 16, 63, 40, 20, 20, 20);
        runStrokeRepair(rulePx, ruleW, ruleH, [{bbox: {x0: 20, y0: 14, x1: 100, y1: 42}}]);
        // Ruled line left & right margins untouched
        expect(rulePx[(30 * ruleW + 25) * 4 + 2]).toBe(210);
        expect(rulePx[(30 * ruleW + 85) * 4 + 2]).toBe(210);

        // Component touching outer window edge is NOT erased as descender
        const edgeDesc = createCanvas(100, 60, 250, 250, 250, 255);
        setPx(edgeDesc, 100, 9, 10, 248, 248, 248);
        fillRect(edgeDesc, 100, 40, 18, 43, 60, 20, 20, 20);
        runStrokeRepair(edgeDesc, 100, 60, [{bbox: {x0: 20, y0: 16, x1: 80, y1: 36}}]);
        expect(edgeDesc[(58 * 100 + 41) * 4]).toBe(20);

        // Large external component (>= 220 px) rejected by descender cap
        const bigComp = createCanvas(120, 120, 250, 250, 250, 255);
        setPx(bigComp, 120, 19, 19, 248, 248, 248);
        fillRect(bigComp, 120, 40, 38, 62, 56, 20, 20, 20); // 22x18 = 396px > 220
        // Keep inside window (reachY=18 -> y1=56? make box tall so reachY=18 reaches y=68)
        fillRect(bigComp, 120, 40, 58, 65, 68, 20, 20, 20); // 250px inside [58..68]
        fillRect(bigComp, 120, 42, 48, 44, 60, 20, 20, 20);
        const bigCompRes = runStrokeRepair(bigComp, 120, 120, [{bbox: {x0: 20, y0: 20, x1: 90, y1: 58}}]);
        expect(bigCompRes.stats.descenderPixelsErased).toBe(0);

        // AA sliver (< 3px) at start and middle of highlight segments merges cleanly
        const slvW = 120;
        const slvH = 50;
        const slvPx = createCanvas(slvW, slvH, 255, 255, 255, 255);
        fillRect(slvPx, slvW, 18, 12, 20, 38, 160, 200, 245); // 2px leading sliver inside box x0=18
        fillRect(slvPx, slvW, 20, 12, 70, 38, 255, 250, 100);
        fillRect(slvPx, slvW, 70, 12, 72, 38, 200, 200, 200); // 2px middle sliver
        fillRect(slvPx, slvW, 72, 12, 108, 38, 198, 216, 246);
        drawGlyphRow(slvPx, slvW, 24, 18, 100, 16, 20, 20, 20);
        const slvRes = runStrokeRepair(slvPx, slvW, slvH, [{bbox: {x0: 18, y0: 14, x1: 106, y1: 36}}]);
        expect(slvRes.classifications[0].kind).toBe('highlight-segments');
        expect(slvRes.classifications[0].segments).toHaveLength(2);

        // > 6 vertical stripe segments classified as textured
        const stripeW = 120;
        const stripeH = 50;
        const stripePx = createCanvas(stripeW, stripeH, 255, 255, 255, 255);
        for (let s = 0; s < 8; s += 1) {
            const c = s % 2 === 0 ? 255 : 210;
            fillRect(stripePx, stripeW, 10 + s * 10, 10, 20 + s * 10, 40, c, c, c === 255 ? 255 : 230);
        }
        drawGlyphRow(stripePx, stripeW, 14, 18, 86, 14, 20, 20, 20);
        const stripeRes = runStrokeRepair(stripePx, stripeW, stripeH, [{bbox: {x0: 10, y0: 14, x1: 90, y1: 36}}]);
        expect(stripeRes.classifications[0].kind).toBe('textured');
        expect(stripeRes.texturedBoxes).toHaveLength(1);

        // Sinusoidal gradient/texture with alpha protection & deferred BFS
        const texW = 100;
        const texH = 60;
        const texPx = createCanvas(texW, texH, 200, 200, 200, 255);
        for (let y = 0; y < texH; y += 1) {
            for (let x = 0; x < texW; x += 1) {
                const v = Math.round(200 + 25 * Math.sin(y * 0.25) + 15 * Math.cos(x * 0.15));
                setPx(texPx, texW, x, y, v, v, v, 255);
            }
        }
        drawGlyphRow(texPx, texW, 18, 20, 82, 18, 15, 15, 15);
        // Add a transparent hole inside box so MASK_PROTECTED is exercised in both column scan and BFS
        setPx(texPx, texW, 50, 28, 255, 0, 0, 40);
        const prot = planAlphaProtection(texPx, texW, texH, [{bbox: {x0: 14, y0: 16, x1: 86, y1: 42}}]);
        const texRes = runStrokeRepair(texPx, texW, texH, [{bbox: {x0: 14, y0: 16, x1: 86, y1: 42}}], {
            protection: prot,
            deferTexturedFill: true,
        });
        expect(texRes.classifications[0].kind).toBe('textured');
        expect(texRes.pendingMasks).toHaveLength(1);
        const filled = fillPendingStrokeMaskBfs(texPx, texW, texRes.pendingMasks[0]);
        expect(filled.filledPixels).toBeGreaterThan(0);
        expect(filled.layers).toBeGreaterThanOrEqual(1);
        // Protected pixel intact
        expect(texPx[(28 * texW + 50) * 4]).toBe(255);
        expect(texPx[(28 * texW + 50) * 4 + 3]).toBe(40);
    });

    it('handles multi-layer thin-stroke BFS and 1px border mask clipped out of bounds', () => {
        // Explicit multi-layer BFS test covering all 4 expansion directions and isolated center pixel
        const w = 16;
        const h = 16;
        const px = createCanvas(w, h, 200, 200, 200, 255);
        const mask = new Uint8Array(w * h);
        for (let y = 4; y < 12; y += 1) {
            for (let x = 4; x < 12; x += 1) {
                mask[y * w + x] = 1;
                setPx(px, w, x, y, 10, 10, 10);
            }
        }
        // Mark border ring as protected so one side has zero background neighbors
        mask[4 * w + 4] = 4;
        const bfs = fillPendingStrokeMaskBfs(px, w, {
            box: {x0: 4, y0: 4, x1: 12, y1: 12},
            winX0: 0,
            winY0: 0,
            winW: w,
            winH: h,
            mask,
        });
        expect(bfs.layers).toBe(4);
        expect(bfs.filledPixels).toBe(63);

        // Run merge after sliver removal (250 + 2px 200 sliver + 242 within L∞<=14)
        const mergeSlv = createCanvas(60, 40, 250, 250, 250, 255);
        fillRect(mergeSlv, 60, 25, 10, 27, 30, 200, 200, 200);
        fillRect(mergeSlv, 60, 27, 10, 50, 30, 242, 242, 242);
        const mergeRes = runStrokeRepair(mergeSlv, 60, 40, [{bbox: {x0: 10, y0: 12, x1: 48, y1: 28}}]);
        expect(mergeRes.classifications[0].kind).toBe('solid');

        // Fully alpha-protected window => anyValid === false fallbackLum branch (both dark & light ink)
        const allProtDark = createCanvas(30, 30, 255, 255, 255, 255);
        fillRect(allProtDark, 30, 1, 1, 29, 29, 200, 200, 200, 80);
        const allProt = planAlphaProtection(allProtDark, 30, 30, [{bbox: {x0: 1, y0: 1, x1: 29, y1: 29}}]);
        // Wait: uniform ring outside [1..29) is alpha=255 so inner 80 < 255 is protected!
        runStrokeRepair(allProtDark, 30, 30, [{bbox: {x0: 6, y0: 6, x1: 24, y1: 24}}], {protection: allProt});

        const allProtLight = createCanvas(30, 30, 20, 20, 20, 255);
        fillRect(allProtLight, 30, 1, 1, 29, 29, 20, 20, 20, 80);
        // Make bright pixels ~30% so lumP50=20, lumP90=240 => inkIsDark=false!
        fillRect(allProtLight, 30, 8, 8, 18, 18, 240, 240, 240, 80);
        const allProtL = planAlphaProtection(allProtLight, 30, 30, [{bbox: {x0: 1, y0: 1, x1: 29, y1: 29}}]);
        runStrokeRepair(allProtLight, 30, 30, [{bbox: {x0: 6, y0: 6, x1: 24, y1: 24}}], {protection: allProtL});

        // Transparent seed pixel on uniform perimeter check (line 123)
        const seedAlpha = createCanvas(30, 30, 255, 255, 255, 255);
        setPx(seedAlpha, 30, 4, 4, 255, 255, 255, 100);
        runStrokeRepair(seedAlpha, 30, 30, [{bbox: {x0: 5, y0: 5, x1: 20, y1: 20}}]);

        // Vertical gradient inside <=14 spread (rgbSpread <= 14, stableHalves === false)
        const gentleGrad = createCanvas(60, 40, 240, 240, 240, 255);
        for (let y = 10; y < 30; y += 1) {
            const v = 236 + Math.floor((y - 10) * 0.65);
            fillRect(gentleGrad, 60, 0, y, 60, y + 1, v, v, v);
        }
        drawGlyphRow(gentleGrad, 60, 12, 12, 48, 14, 20, 20, 20);
        runStrokeRepair(gentleGrad, 60, 40, [{bbox: {x0: 10, y0: 10, x1: 50, y1: 30}}]);

        // Light-on-dark with blue-channel spread > 14 and stable halves (line 594 cond-expr#1)
        const lightRing = createCanvas(60, 40, 20, 24, 30, 255);
        for (let y = 10; y < 30; y += 1) {
            const b = y % 2 === 0 ? 10 : 32;
            fillRect(lightRing, 60, 0, y, 60, y + 1, 20, 24, b);
        }
        drawGlyphRow(lightRing, 60, 12, 14, 48, 12, 245, 245, 245);
        runStrokeRepair(lightRing, 60, 40, [{bbox: {x0: 10, y0: 10, x1: 50, y1: 30}}]);

        // StrokeMask clipped on all 4 sides + protected pixel inside mask + edge seed + invalid empty maskBox
        const mPx = createCanvas(60, 60, 240, 240, 240, 255);
        setPx(mPx, 60, 19, 19, 238, 238, 238);
        setPx(mPx, 60, 22, 22, 20, 20, 20, 60);
        setPx(mPx, 60, 24, 22, 20, 20, 20);
        const mProt = planAlphaProtection(mPx, 60, 60, [{bbox: {x0: 18, y0: 18, x1: 38, y1: 34}}]);
        const outMask = new Uint8Array(60 * 60);
        outMask[0] = 1;
        outMask[59 * 60 + 59] = 1;
        outMask[24 * 60 + 0] = 1; // valid y, lx < 0
        outMask[24 * 60 + 59] = 1; // valid y, lx >= winW
        outMask[19 * 60 + 24] = 1; // onEdgeY seed pixel
        outMask[22 * 60 + 22] = 1; // MASK_PROTECTED
        outMask[22 * 60 + 24] = 1; // interior stroke
        const r = runStrokeRepair(mPx, 60, 60, [{
            bbox: {x0: 20, y0: 20, x1: 34, y1: 28},
            strokeMask: outMask,
            strokeMaskBox: {x0: 0, y0: 0, x1: 60, y1: 60},
        }], {protection: mProt});
        expect(r.stats.strokeMaskReusedBoxes).toBe(1);
        runStrokeRepair(mPx, 60, 60, [{
            bbox: {x0: 20, y0: 20, x1: 34, y1: 28},
            strokeMask: new Uint8Array(0),
            strokeMaskBox: {x0: 20, y0: 20, x1: 20, y1: 20},
        }]);

        // Box touching top/bottom image edge with ink seed at y=0 (covers nly < 0 / >= winH)
        const edgeSeed = createCanvas(40, 20, 240, 240, 240, 255);
        fillRect(edgeSeed, 40, 10, 0, 13, 20, 20, 20, 20);
        runStrokeRepair(edgeSeed, 40, 20, [{bbox: {x0: 5, y0: 0, x1: 35, y1: 20}}]);

        // Ruled row adjacent to non-rule stroke + non-rule neighbor color (covers ruledRow >20 & <=20 dilation)
        const ruleMix = createCanvas(80, 40, 250, 250, 250, 255);
        fillRect(ruleMix, 80, 0, 20, 80, 21, 140, 170, 210);
        fillRect(ruleMix, 80, 30, 12, 33, 28, 20, 20, 20);
        fillRect(ruleMix, 80, 44, 12, 47, 28, 20, 20, 20);
        setPx(ruleMix, 80, 33, 20, 250, 240, 240);
        setPx(ruleMix, 80, 14, 14, 248, 248, 248);
        setPx(ruleMix, 80, 36, 18, 245, 245, 245);
        runStrokeRepair(ruleMix, 80, 40, [{bbox: {x0: 15, y0: 10, x1: 65, y1: 30}}]);

        // BFS corner pixels touching window boundary (lx=0, ly=0, lx=winW-1, ly=winH-1) + decreasing maxBfsLayers
        const cornerPx = createCanvas(10, 10, 200, 200, 200, 255);
        const cornerMask = new Uint8Array(10 * 10);
        cornerMask[0] = 1;
        cornerMask[9 * 10 + 9] = 1;
        fillPendingStrokeMaskBfs(cornerPx, 10, {
            box: {x0: 0, y0: 0, x1: 10, y1: 10},
            winX0: 0,
            winY0: 0,
            winW: 10,
            winH: 10,
            mask: cornerMask,
        });

        const gradPair = createCanvas(140, 80, 200, 200, 200, 255);
        for (let y = 0; y < 80; y += 1) {
            const v = 140 + y;
            fillRect(gradPair, 140, 0, y, 140, y + 1, v, v, v);
        }
        fillRect(gradPair, 140, 18, 16, 34, 34, 15, 15, 15); // 16x18 thick block -> many BFS layers
        setPx(gradPair, 140, 95, 24, 15, 15, 15); // 1px dot -> fewer BFS layers
        runStrokeRepair(gradPair, 140, 80, [
            {bbox: {x0: 10, y0: 12, x1: 50, y1: 42}},
            {bbox: {x0: 80, y0: 12, x1: 115, y1: 42}},
        ]);
    });
});

describe('inpainting/pipeline', () => {
    it('fast-returns on empty regions or invalid buffers for both sync and async APIs', async () => {
        const px = createCanvas(16, 16);
        const syncEmpty = runUnifiedBackgroundRepairSync(px, 16, 16, [], {isOpaquePage: true});
        expect(syncEmpty.modifiedBoxes).toEqual([]);
        expect(syncEmpty.stats.alphaProtectionSkipped).toBe(true);
        const syncBad = runUnifiedBackgroundRepairSync(new Uint8ClampedArray(4), 16, 16, [{bbox: {x0: 0, y0: 0, x1: 4, y1: 4}}]);
        expect(syncBad.modifiedBoxes).toEqual([]);
        const asyncEmpty = await runUnifiedBackgroundRepair(px, 16, 16, []);
        expect(asyncEmpty.modifiedBoxes).toEqual([]);
        const asyncBad = await runUnifiedBackgroundRepair(px, 0, 16, [{bbox: {x0: 0, y0: 0, x1: 4, y1: 4}}]);
        expect(asyncBad.modifiedBoxes).toEqual([]);
    });

    it('runs sync unified repair with copy/inPlace, opaque skip, and pre-built protection reuse', () => {
        const width = 80;
        const height = 60;
        const src = createCanvas(width, height, 255, 255, 255, 255);
        drawGlyphRow(src, width, 16, 16, 64, 18, 20, 20, 20);
        const copied = runUnifiedBackgroundRepairSync(src, width, height, [{bbox: {x0: 10, y0: 10, x1: 70, y1: 40}}], {
            isOpaquePage: true,
        });
        expect(copied.stats.alphaProtectionSkipped).toBe(true);
        expect(src[(18 * width + 16) * 4]).toBe(20);
        expect(copied.pixels[(18 * width + 16) * 4]).toBe(255);

        const inPlaceBuf = new Uint8ClampedArray(src);
        setPx(inPlaceBuf, width, 25, 25, 0, 0, 0, 80);
        const prot = planAlphaProtection(inPlaceBuf, width, height, [{bbox: {x0: 10, y0: 10, x1: 70, y1: 40}}]);
        expect(prot).toBeDefined();
        const reused = runUnifiedBackgroundRepairSync(inPlaceBuf, width, height, [{bbox: {x0: 10, y0: 10, x1: 70, y1: 40}}], {
            inPlace: true,
            protection: prot,
        });
        expect(reused.pixels).toBe(inPlaceBuf);
        expect(reused.stats.alphaProtectionSkipped).toBe(false);
        expect(inPlaceBuf[(25 * width + 25) * 4 + 3]).toBe(80);
    });

    it('invokes neuralInpaint only on textured regions and falls back cleanly on false or abort', async () => {
        const width = 160;
        const height = 100;
        const src = createCanvas(width, height, 255, 255, 255, 255);
        // Solid region
        drawGlyphRow(src, width, 16, 12, 80, 14, 20, 20, 20);
        // Textured vertical gradient region
        for (let y = 40; y < 95; y += 1) {
            for (let x = 10; x < 150; x += 1) {
                const v = Math.round(165 + (y - 40) * 1.4 + 12 * Math.sin(x * 0.2));
                setPx(src, width, x, y, v, v, v);
            }
        }
        drawGlyphRow(src, width, 20, 56, 130, 16, 15, 15, 15);
        const regions: StrokeRepairRegion[] = [
            {bbox: {x0: 10, y0: 8, x1: 86, y1: 30}},
            {bbox: {x0: 16, y0: 50, x1: 136, y1: 78}},
        ];

        // Neural success
        const calls: ImageBox[] = [];
        const okRes = await runUnifiedBackgroundRepair(src, width, height, regions, {
            isOpaquePage: true,
            neuralInpaint: async (pixels, w, _h, box) => {
                calls.push(box);
                fillRect(pixels, w, box.x0, box.y0, box.x1, box.y1, 180, 190, 200);
                return true;
            },
        });
        expect(calls).toHaveLength(1);
        expect(calls[0].y0).toBe(50);
        expect(okRes.stats.neuralRegions).toBe(1);
        expect(okRes.stats.neuralFallbackRegions).toBe(0);
        expect(okRes.pixels[(60 * width + 60) * 4]).toBe(180);

        // Async inPlace without neuralInpaint
        const inPlaceAsync = new Uint8ClampedArray(src);
        const noNeural = await runUnifiedBackgroundRepair(inPlaceAsync, width, height, regions, {
            inPlace: true,
            isOpaquePage: true,
        });
        expect(noNeural.pixels).toBe(inPlaceAsync);
        expect(noNeural.stats.neuralRegions).toBe(0);

        // Neural returns false -> BFS fallback
        const failRes = await runUnifiedBackgroundRepair(src, width, height, regions, {
            inPlace: false,
            neuralInpaint: async () => false,
        });
        expect(failRes.stats.neuralRegions).toBe(0);
        expect(failRes.stats.neuralFallbackRegions).toBe(1);
        expect(failRes.stats.bfsFallbackPixels).toBeGreaterThan(0);

        // Aborted signal skips neural call and executes BFS fallback
        const ctrl = new AbortController();
        ctrl.abort();
        const spy = vi.fn(async () => true);
        const abortRes = await runUnifiedBackgroundRepair(src, width, height, regions, {
            isOpaquePage: true,
            signal: ctrl.signal,
            neuralInpaint: spy,
        });
        expect(spy).not.toHaveBeenCalled();
        expect(abortRes.stats.neuralFallbackRegions).toBe(1);
        expect(abortRes.stats.bfsFallbackPixels).toBeGreaterThan(0);

        // Multi-textured region where 1st fallback is thick (more layers) and 2nd is 1px dot (fewer layers)
        const pairSrc = createCanvas(140, 80, 200, 200, 200, 255);
        for (let y = 0; y < 80; y += 1) {
            for (let x = 0; x < 140; x += 1) {
                const v = ((y + x) % 2 === 0) ? 200 : 182;
                setPx(pairSrc, 140, x, y, v, v, v);
            }
        }
        fillRect(pairSrc, 140, 18, 16, 36, 34, 15, 15, 15);
        setPx(pairSrc, 140, 95, 24, 15, 15, 15);
        const pairRes = await runUnifiedBackgroundRepair(pairSrc, 140, 80, [
            {bbox: {x0: 10, y0: 10, x1: 50, y1: 42}},
            {bbox: {x0: 80, y0: 10, x1: 120, y1: 42}},
        ], {
            isOpaquePage: true,
            neuralInpaint: async () => false,
        });
        expect(pairRes.stats.neuralFallbackRegions).toBe(2);
    });

    it('keeps 4K clean flat 40-line PNG on the O(perim) uniform fast path without BFS', () => {
        const width = 3840;
        const height = 2160;
        const pixels = createCanvas(width, height, 255, 255, 255, 255);
        const regions: StrokeRepairRegion[] = [];
        for (let p = 0; p < 8; p += 1) {
            const sourceBoxes: ImageBox[] = [];
            for (let l = 0; l < 5; l += 1) {
                const y0 = 80 + p * 260 + l * 48;
                const y1 = y0 + 34;
                const x0 = 180;
                const x1 = l === 4 ? 2200 : 3660;
                drawGlyphRow(pixels, width, x0 + 6, y0 + 4, x1 - 12, 26, 22, 24, 28, 3, 18);
                sourceBoxes.push({x0, y0, x1, y1});
            }
            regions.push({bbox: {x0: 180, y0: sourceBoxes[0].y0, x1: 3660, y1: sourceBoxes[4].y1}, sourceBoxes});
        }
        const t0 = performance.now();
        const result = runUnifiedBackgroundRepairSync(pixels, width, height, regions, {
            inPlace: true,
            isOpaquePage: true,
        });
        const elapsed = performance.now() - t0;
        expect(result.stats.uniformFastPathBoxes).toBe(40);
        expect(result.vectorEraseRects).toHaveLength(40);
        expect(result.stats.maxBfsLayers).toBe(0);
        expect(elapsed).toBeGreaterThanOrEqual(0);
    });

    it('falls back to Date.now when globalThis.performance is unavailable', () => {
        const original = globalThis.performance;
        Object.defineProperty(globalThis, 'performance', {value: undefined, configurable: true});
        try {
            const px = createCanvas(16, 16);
            const res = runUnifiedBackgroundRepairSync(px, 16, 16, [], {isOpaquePage: true});
            expect(res.stats.elapsedMs).toBeGreaterThanOrEqual(0);
        } finally {
            Object.defineProperty(globalThis, 'performance', {value: original, configurable: true});
        }
    });

    it('preserves semi-transparent source alpha across uniform fast path, flat snap, deringing, and BFS fallback', () => {
        // 1. Uniform semi-transparent matte (alpha=208) with dark ink skips fast path and keeps alpha 208
        const width = 128;
        const height = 80;
        const matte = createCanvas(width, height, 210, 224, 232, 208);
        fillRect(matte, width, 40, 34, 44, 48, 20, 24, 28, 255);
        fillRect(matte, width, 54, 34, 58, 48, 20, 24, 28, 255);
        // Subtle JPEG-like ringing inside box for deringing pass
        setPx(matte, width, 45, 38, 215, 229, 237, 208);
        const matteBox: ImageBox = {x0: 28, y0: 24, x1: 100, y1: 52};
        const matteResult = runStrokeRepair(matte, width, height, [{bbox: matteBox}]);
        expect(matteResult.stats.uniformFastPathBoxes).toBe(0);
        for (let y = matteBox.y0; y < matteBox.y1; y += 1) {
            for (let x = matteBox.x0; x < matteBox.x1; x += 1) {
                expect(matte[(y * width + x) * 4 + 3]).toBe(208);
            }
        }

        // 2. Opaque perimeter (alpha=255) with an unprobed semi-transparent interior pixel preserves that pixel's alpha
        const opaqueEdge = createCanvas(80, 60, 255, 255, 255, 255);
        setPx(opaqueEdge, 80, 20, 12, 255, 255, 255, 208);
        const fastBox: ImageBox = {x0: 10, y0: 10, x1: 70, y1: 50};
        const fastResult = runStrokeRepair(opaqueEdge, 80, 60, [{bbox: fastBox}]);
        expect(fastResult.stats.uniformFastPathBoxes).toBe(1);
        expect(opaqueEdge[(12 * 80 + 20) * 4 + 3]).toBe(208);

        // 3. Ruled row on semi-transparent matte (alpha=208) preserves alpha 208 when erasing intersecting ink
        const ruledMatte = createCanvas(120, 80, 210, 224, 232, 208);
        fillRect(ruledMatte, 120, 0, 40, 120, 41, 150, 164, 172, 208);
        fillRect(ruledMatte, 120, 44, 30, 48, 50, 20, 24, 28, 255);
        runStrokeRepair(ruledMatte, 120, 80, [{bbox: {x0: 24, y0: 20, x1: 96, y1: 60}}]);
        expect(ruledMatte[(40 * 120 + 46) * 4 + 3]).toBe(208);

        // 4. Direct BFS fill preserves neighbor matte alpha 208
        const bfsPx = createCanvas(12, 12, 48, 104, 124, 208);
        setPx(bfsPx, 12, 5, 5, 255, 255, 255, 255);
        const mask = new Uint8Array(12 * 12);
        mask[5 * 12 + 5] = 1;
        const bfsRes = fillPendingStrokeMaskBfs(bfsPx, 12, {
            box: {x0: 4, y0: 4, x1: 7, y1: 7},
            winX0: 0,
            winY0: 0,
            winW: 12,
            winH: 12,
            mask,
        });
        expect(bfsRes.filledPixels).toBe(1);
        expect(bfsPx[(5 * 12 + 5) * 4 + 3]).toBe(208);
    });

    it('merges luma+hue-compatible JPEG chroma ringing, rejects narrow stem fringes, and emits non-overlapping primary vectorRects', () => {
        // 1. Yellow JPEG 4:2:0 blue-channel ringing (B: 16..93, |ΔY|<=12) + white right segment => clean 2 segments + primary vectorRect
        const yW = 240;
        const yH = 50;
        const yPx = createCanvas(yW, yH, 255, 255, 255, 255);
        const yBands: Array<[number, number, number]> = [
            [239, 243, 93],
            [243, 246, 74],
            [243, 246, 46],
            [246, 248, 33],
            [249, 249, 20],
            [252, 251, 16],
        ];
        for (let b = 0; b < 6; b += 1) {
            const [r, g, bl] = yBands[b];
            fillRect(yPx, yW, 20 + b * 24, 10, 44 + b * 24, 40, r, g, bl, 255);
        }
        drawGlyphRow(yPx, yW, 26, 16, 220, 18, 20, 20, 20, 3, 18);
        setPx(yPx, yW, 19, 10, 253, 253, 253);
        const yRes = runStrokeRepair(yPx, yW, yH, [{bbox: {x0: 20, y0: 14, x1: 224, y1: 36}}]);
        expect(yRes.classifications[0].kind).toBe('highlight-segments');
        expect(yRes.classifications[0].segments).toHaveLength(2);
        expect(yRes.vectorEraseRects.length).toBe(1);
        expect(yRes.highlightEraseSpans.length).toBe(1);
        // Primary vectorRect and highlightSpan do not overlap horizontally
        const vr = yRes.vectorEraseRects[0];
        const hs = yRes.highlightEraseSpans[0];
        expect(vr.x + vr.width <= hs.x || hs.x + hs.width <= vr.x).toBe(true);

        // 2. Leading + middle + trailing hue checks (red wraparound, green-max, same-luma pink vs blue rejected)
        const hueW = 140;
        const hueH = 40;
        const huePx = createCanvas(hueW, hueH, 245, 245, 245, 255);
        fillRect(huePx, hueW, 10, 8, 35, 32, 250, 175, 190); // red-wrap hue ~348°
        fillRect(huePx, hueW, 35, 8, 60, 32, 250, 188, 175); // red-wrap hue ~8° (within 30°, |ΔY|<=12)
        fillRect(huePx, hueW, 60, 8, 85, 32, 198, 216, 246); // blue hue ~217° (must NOT merge)
        fillRect(huePx, hueW, 85, 8, 110, 32, 215, 215, 215); // achromatic grey (must NOT merge)
        fillRect(huePx, hueW, 110, 8, 130, 32, 180, 232, 190); // green-max hue
        setPx(huePx, hueW, 9, 8, 240, 240, 240);
        const hueRes = runStrokeRepair(huePx, hueW, hueH, [{bbox: {x0: 10, y0: 10, x1: 130, y1: 30}}]);
        expect(hueRes.classifications[0].kind).toBe('highlight-segments');
        expect(hueRes.classifications[0].segments!.length).toBe(4);

        // 3. Narrow (< max(6, bh*0.3)) achromatic stem fringes (leading and middle) rejected on both dark & light ink
        const frW = 140;
        const frH = 50;
        const frPx = createCanvas(frW, frH, 252, 252, 252, 255);
        fillRect(frPx, frW, 20, 12, 24, 38, 205, 205, 205); // 4px leading grey fringe
        fillRect(frPx, frW, 56, 12, 60, 38, 200, 200, 200); // 4px middle grey fringe
        fillRect(frPx, frW, 92, 12, 96, 38, 210, 210, 210); // 4px middle grey fringe
        const frRes = runStrokeRepair(frPx, frW, frH, [{bbox: {x0: 20, y0: 14, x1: 120, y1: 36}}]);
        expect(frRes.classifications[0].kind).toBe('solid');
        expect(frRes.highlightEraseSpans).toHaveLength(0);

        // Light-on-dark narrow lighter grey stem fringe
        const lfrPx = createCanvas(120, 50, 25, 25, 25, 255);
        fillRect(lfrPx, 120, 40, 12, 44, 38, 68, 68, 68);
        fillRect(lfrPx, 120, 70, 12, 74, 38, 68, 68, 68);
        fillRect(lfrPx, 120, 26, 16, 29, 34, 245, 245, 245);
        const lfrRes = runStrokeRepair(lfrPx, 120, 50, [{bbox: {x0: 20, y0: 14, x1: 100, y1: 36}}]);
        expect(lfrRes.classifications[0].kind).toBe('solid');

        // 4. All-fringe box edge case (no primary? dominant RGB still keeps widest) + middle primary between two highlights
        const midW = 180;
        const midPx = createCanvas(midW, 50, 255, 255, 255, 255);
        fillRect(midPx, midW, 10, 10, 45, 40, 198, 216, 246);
        fillRect(midPx, midW, 45, 10, 130, 40, 252, 252, 252);
        fillRect(midPx, midW, 130, 10, 165, 40, 198, 216, 246);
        setPx(midPx, midW, 9, 10, 250, 250, 250);
        const midRes = runStrokeRepair(midPx, midW, 50, [{bbox: {x0: 10, y0: 14, x1: 165, y1: 36}}]);
        expect(midRes.classifications[0].kind).toBe('highlight-segments');
        expect(midRes.vectorEraseRects).toHaveLength(1);
        expect(midRes.highlightEraseSpans).toHaveLength(2);
    });

    it('pads vectorEraseRects with halo bridging while clamping at neighbors, borders, and alpha protection', () => {
        const w = 120;
        const h = 80;
        const px = createCanvas(w, h, 255, 255, 255, 255);
        drawGlyphRow(px, w, 24, 24, 70, 16, 20, 20, 20);
        // Single isolated halo pixel 1px below box followed by clean flat row at d=2..4
        setPx(px, w, 40, 42, 160, 160, 160);
        // Neighbor preserveSource box 2px to the right
        const nbBox: ImageBox = {x0: 76, y0: 20, x1: 100, y1: 44};
        // Non-flat horizontal dark border 2px above box
        fillRect(px, w, 10, 18, 80, 19, 40, 40, 40);
        // Alpha-protected pixel 2px to the left
        setPx(px, w, 18, 30, 255, 255, 255, 80);
        const prot = planAlphaProtection(px, w, h, [{bbox: {x0: 10, y0: 10, x1: 110, y1: 70}}]);
        const res = runStrokeRepair(px, w, h, [
            {bbox: {x0: 20, y0: 22, x1: 74, y1: 42}},
            {bbox: nbBox, preserveSource: true},
        ], {protection: prot});
        const vr = res.vectorEraseRects[0];
        expect(vr.y).toBe(19); // stopped before border at y=18
        expect(vr.y + vr.height).toBe(46); // bridged halo at y=42 up to y=46
        expect(vr.x).toBe(19); // stopped before alpha pixel at x=18
        expect(vr.x + vr.width).toBe(76); // clamped at neighbor x0=76
    });

    it('supports skipPixelMutationForVectorBoxes while still repairing textured and alpha-protected boxes', async () => {
        const w = 160;
        const h = 110;
        const px = createCanvas(w, h, 255, 255, 255, 255);
        // Uniform solid box
        drawGlyphRow(px, w, 16, 12, 80, 12, 20, 20, 20);
        // Highlight-segments box (noisy border skips uniform fast path)
        fillRect(px, w, 12, 34, 90, 56, 255, 252, 10);
        drawGlyphRow(px, w, 16, 38, 130, 14, 20, 20, 20);
        setPx(px, w, 11, 34, 253, 253, 253);
        // Textured box
        for (let y = 66; y < 102; y += 1) {
            for (let x = 10; x < 145; x += 1) {
                const v = Math.round(180 + 30 * Math.sin(x * 0.25) + 15 * Math.cos(y * 0.25));
                setPx(px, w, x, y, v, v, v);
            }
        }
        drawGlyphRow(px, w, 16, 74, 130, 16, 15, 15, 15);
        const before = new Uint8ClampedArray(px);
        const res = await runUnifiedBackgroundRepair(px, w, h, [
            {bbox: {x0: 12, y0: 10, x1: 86, y1: 26}},
            {bbox: {x0: 12, y0: 36, x1: 140, y1: 54}},
            {bbox: {x0: 12, y0: 70, x1: 140, y1: 96}},
        ], {inPlace: true, isOpaquePage: true, skipPixelMutationForVectorBoxes: true});
        // Solid and highlight boxes left untouched; textured box repaired
        expect(px[(16 * w + 16) * 4]).toBe(before[(16 * w + 16) * 4]);
        expect(px[(42 * w + 16) * 4]).toBe(before[(42 * w + 16) * 4]);
        expect(res.modifiedBoxes).toHaveLength(1);
        expect(res.texturedBoxes).toHaveLength(1);
        expect(res.vectorEraseRects.length).toBeGreaterThanOrEqual(2);
        expect(res.highlightEraseSpans.length).toBeGreaterThanOrEqual(1);
    });

    it('guards strokeMask reuse on textured and >55% density masks, rescues outlier highlight columns, and handles unaligned/tall buffers', () => {
        // 1. Dense (>55%) strokeMask rejected and rolled back while preserving MASK_PROTECTED
        const dW = 80;
        const dH = 40;
        const dPx = createCanvas(dW, dH, 250, 250, 250, 255);
        setPx(dPx, dW, 11, 11, 248, 248, 248);
        setPx(dPx, dW, 16, 16, 20, 20, 20, 60);
        const dBox: ImageBox = {x0: 12, y0: 12, x1: 32, y1: 28};
        const denseMask = new Uint8Array(20 * 16).fill(1);
        const dProt = planAlphaProtection(dPx, dW, dH, [{bbox: {x0: 10, y0: 10, x1: 34, y1: 30}}]);
        const dRes = runStrokeRepair(dPx, dW, dH, [{bbox: dBox, strokeMask: denseMask, strokeMaskBox: dBox}], {protection: dProt});
        expect(dRes.stats.strokeMaskReusedBoxes).toBe(0);
        expect(dPx[(16 * dW + 16) * 4 + 3]).toBe(60);

        // 2. Outlier white rows (2px at bottom) above/below yellow highlight trigger rescueInvalidColumns
        const rW = 100;
        const rH = 50;
        const rPx = createCanvas(rW, rH, 252, 252, 252, 255);
        fillRect(rPx, rW, 10, 10, 60, 32, 255, 252, 10);
        drawGlyphRow(rPx, rW, 14, 14, 90, 16, 20, 20, 20, 2, 14);
        // Box extends 2px into white below yellow (y=32..34) while y=10..32 is yellow
        const rRes = runStrokeRepair(rPx, rW, rH, [{bbox: {x0: 10, y0: 10, x1: 92, y1: 34}}]);
        expect(rRes.classifications[0].kind).toBe('highlight-segments');
        expect(rRes.highlightEraseSpans.length).toBeGreaterThanOrEqual(1);

        // Light-on-dark outlier rescue (2 dark rows inside bright-blue column on dark page)
        const lrPx = createCanvas(100, 50, 15, 15, 15, 255);
        fillRect(lrPx, 100, 10, 10, 60, 32, 40, 80, 140);
        fillRect(lrPx, 100, 10, 32, 60, 34, 10, 10, 10);
        drawGlyphRow(lrPx, 100, 14, 14, 90, 16, 240, 240, 240, 2, 14);
        runStrokeRepair(lrPx, 100, 50, [{bbox: {x0: 10, y0: 10, x1: 92, y1: 34}}]);

        // 3. Packed path with |Δc|>7 vertical variation (triggers finalizeColumnDetail computeSpread=true)
        const sW = 100;
        const sH = 50;
        const sPx = createCanvas(sW, sH, 240, 240, 240, 255);
        for (let y = 10; y < 34; y += 1) {
            const b = y % 2 === 0 ? 18 : 68;
            fillRect(sPx, sW, 10, y, 60, y + 1, 250, 250, b);
            const g = 232 + (y & 7);
            fillRect(sPx, sW, 60, y, 90, y + 1, g, g, g);
        }
        // Dark-ink column spread <= 14 after |Δc|>7 check + light-on-dark packed path
        const sRes = runStrokeRepair(sPx, sW, sH, [{bbox: {x0: 10, y0: 10, x1: 90, y1: 34}}]);
        expect(sRes.classifications[0].kind).toBe('highlight-segments');
        const darkPacked = createCanvas(100, 50, 20, 22, 26, 255);
        setPx(darkPacked, 100, 9, 9, 25, 25, 25);
        drawGlyphRow(darkPacked, 100, 14, 14, 86, 16, 245, 245, 245, 2, 14);
        const dpRes = runStrokeRepair(darkPacked, 100, 50, [{bbox: {x0: 10, y0: 12, x1: 90, y1: 34}}]);
        expect(dpRes.classifications[0].kind).toBe('solid');

        // 4. Tall box (sampleH > 255) exercises estimateColumnsGeneral without protection
        const tW = 40;
        const tH = 270;
        const tPx = createCanvas(tW, tH, 250, 250, 250, 255);
        setPx(tPx, tW, 3, 3, 248, 248, 248);
        fillRect(tPx, tW, 12, 20, 15, 250, 20, 20, 20);
        const tRes = runStrokeRepair(tPx, tW, tH, [{bbox: {x0: 4, y0: 4, x1: 36, y1: 266}}]);
        expect(tRes.classifications[0].kind).toBe('solid');

        // 5. Unaligned Uint8ClampedArray (byteOffset % 4 === 1) covers byte-write fallback across fast path, 6b, 7, 8, and BFS
        const uW = 90;
        const uH = 50;
        const rawBuf = new ArrayBuffer(uW * uH * 4 + 2);
        const uPx = new Uint8ClampedArray(rawBuf, 1, uW * uH * 4);
        for (let i = 0; i < uPx.length; i += 4) {
            uPx[i] = 252;
            uPx[i + 1] = 252;
            uPx[i + 2] = 252;
            uPx[i + 3] = 255;
        }
        // Uniform box
        fillRect(uPx, uW, 14, 10, 17, 20, 20, 20, 20);
        // Non-uniform box with ruled row + ringing pixel + gradient BFS
        fillRect(uPx, uW, 0, 34, uW, 35, 140, 170, 210);
        fillRect(uPx, uW, 32, 26, 35, 42, 20, 20, 20);
        setPx(uPx, uW, 38, 30, 246, 246, 246);
        setPx(uPx, uW, 29, 25, 250, 250, 250);
        const uRes = runStrokeRepair(uPx, uW, uH, [
            {bbox: {x0: 10, y0: 8, x1: 24, y1: 22}},
            {bbox: {x0: 30, y0: 25, x1: 70, y1: 44}},
        ]);
        expect(uRes.stats.uniformFastPathBoxes).toBe(1);
        expect(uRes.stats.deringedPixels).toBeGreaterThan(0);
        expect(uPx[(34 * uW + 33) * 4 + 2]).toBe(210);
    });

    it('covers remaining edge cases for chromatic fringes, padding clamps, rollback clipping, ascenders, deringing skip, and unaligned BFS', () => {
        // 1. Narrow chromatic fringe (red-wrap + yellow) next to wide same-hue background + different-hue rejected
        const cW = 160;
        const cH = 44;
        const cPx = createCanvas(cW, cH, 250, 175, 190, 255); // wide red-wrap ~348° (Y=197)
        fillRect(cPx, cW, 20, 8, 24, 36, 240, 160, 145); // narrow 4px red-wrap ~9° darker fringe (dh wrap > 180, Y=182)
        fillRect(cPx, cW, 80, 8, 84, 36, 170, 205, 240); // narrow 4px blue (different hue, must NOT absorb)
        fillRect(cPx, cW, 110, 8, 156, 36, 250, 250, 25); // wide yellow extending to right edge
        fillRect(cPx, cW, 122, 8, 126, 36, 215, 215, 45); // narrow 4px darker yellow fringe (same hue, absorbed)
        drawGlyphRow(cPx, cW, 16, 14, 144, 14, 15, 15, 15, 2, 14);
        setPx(cPx, cW, 9, 8, 240, 170, 185);
        const cRes = runStrokeRepair(cPx, cW, cH, [{bbox: {x0: 10, y0: 10, x1: 150, y1: 34}}]);
        expect(cRes.classifications[0].kind).toBe('highlight-segments');

        // 2. Unaligned uniform side mismatch + unaligned finalizeColumnDetail with protection + unaligned BFS
        const uW = 80;
        const uH = 60;
        const uBuf = new ArrayBuffer(uW * uH * 4 + 2);
        const uPx = new Uint8ClampedArray(uBuf, 1, uW * uH * 4);
        for (let y = 0; y < uH; y += 1) {
            for (let x = 0; x < uW; x += 1) {
                const o = (y * uW + x) * 4;
                const v = (x === 9 && y === 20) ? 200 : 240;
                uPx[o] = v; uPx[o + 1] = v; uPx[o + 2] = v; uPx[o + 3] = 255;
            }
        }
        // Unaligned side border mismatch skips uniform fast path
        const sideMiss = runStrokeRepair(uPx, uW, uH, [{bbox: {x0: 10, y0: 10, x1: 40, y1: 30}}]);
        expect(sideMiss.stats.uniformFastPathBoxes).toBe(0);

        // Unaligned buffer with |Δc|>7 vertical variation + protected pixel + non-flat column triggering BFS
        for (let y = 10; y < 40; y += 1) {
            fillRect(uPx, uW, 12, y, 52, y + 1, 250, 250, y % 2 === 0 ? 18 : 68);
        }
        fillRect(uPx, uW, 20, 18, 23, 30, 15, 15, 15);
        setPx(uPx, uW, 40, 25, 250, 250, 40, 60);
        // Unprotected semi-transparent pixel just outside box for inspectStrip pixels path
        setPx(uPx, uW, 11, 25, 240, 240, 240, 180);
        const uProt = planAlphaProtection(uPx, uW, uH, [{bbox: {x0: 12, y0: 10, x1: 52, y1: 40}}]);
        const uBfs = runStrokeRepair(uPx, uW, uH, [{bbox: {x0: 12, y0: 12, x1: 52, y1: 38}}], {protection: uProt});
        expect(uBfs.stats.bfsFallbackPixels).toBeGreaterThan(0);

        // 3. Light-on-dark estimateColumnsGeneral with protection + rescueInvalidColumns (flat & cnt < minColSamples)
        const ldPx = createCanvas(100, 60, 15, 15, 15, 255);
        fillRect(ldPx, 100, 12, 12, 50, 32, 30, 70, 130); // brighter blue on dark bg
        fillRect(ldPx, 100, 12, 32, 50, 35, 10, 10, 10); // dark outlier rows at bottom
        fillRect(ldPx, 100, 50, 12, 70, 35, 10, 10, 10); // pure dark column with altExt failing minColSamples
        setPx(ldPx, 100, 55, 20, 240, 240, 240);
        setPx(ldPx, 100, 30, 20, 30, 70, 130, 50); // protected pixel forcing estimateColumnsGeneral
        const ldProt = planAlphaProtection(ldPx, 100, 60, [{bbox: {x0: 10, y0: 10, x1: 80, y1: 40}}]);
        runStrokeRepair(ldPx, 100, 60, [{bbox: {x0: 12, y0: 12, x1: 76, y1: 35}}], {protection: ldProt});

        // 4. padVectorEraseRect clamping on left, top, and bottom neighbors within 4px
        const pPx = createCanvas(100, 80, 255, 255, 255, 255);
        const center: ImageBox = {x0: 30, y0: 30, x1: 70, y1: 50};
        drawGlyphRow(pPx, 100, 34, 34, 66, 12, 20, 20, 20);
        const leftNb: ImageBox = {x0: 10, y0: 32, x1: 28, y1: 48};
        const topNb: ImageBox = {x0: 34, y0: 10, x1: 66, y1: 28};
        const botNb: ImageBox = {x0: 34, y0: 52, x1: 66, y1: 70};
        const pRes = runStrokeRepair(pPx, 100, 80, [
            {bbox: center},
            {bbox: leftNb, preserveSource: true},
            {bbox: topNb, preserveSource: true},
            {bbox: botNb, preserveSource: true},
        ]);
        const cvr = pRes.vectorEraseRects[0];
        expect(cvr.x).toBe(28);
        expect(cvr.y).toBe(28);
        expect(cvr.y + cvr.height).toBe(52);

        // 5. Dense strokeMask rollback clipping when strokeMaskBox extends outside winY0..winY1
        const rbPx = createCanvas(100, 100, 250, 250, 250, 255);
        setPx(rbPx, 100, 19, 19, 248, 248, 248);
        const fullMask = new Uint8Array(80 * 100).fill(1);
        const rbRes = runStrokeRepair(rbPx, 100, 100, [{
            bbox: {x0: 20, y0: 20, x1: 80, y1: 80},
            strokeMask: fullMask,
            strokeMaskBox: {x0: 10, y0: 0, x1: 90, y1: 100},
        }]);
        expect(rbRes.stats.strokeMaskReusedBoxes).toBe(0);

        // 6. Ascender extending above bLy0 + clipped left/right side strokes + stroke at bLx0 dilating left
        const ascPx = createCanvas(120, 80, 252, 252, 252, 255);
        setPx(ascPx, 120, 19, 19, 250, 250, 250);
        // Tall ascender above y0=30 up to y=26
        fillRect(ascPx, 120, 40, 26, 43, 36, 20, 20, 20);
        // Side stroke sticking left of x0=20 (to x=17) and right of x1=90 (to x=93)
        fillRect(ascPx, 120, 17, 36, 24, 39, 20, 20, 20);
        fillRect(ascPx, 120, 86, 36, 93, 39, 20, 20, 20);
        // Dark pixel 2px left of box edge to trigger 6b left dirty expand
        setPx(ascPx, 120, 17, 45, 220, 220, 220);
        fillRect(ascPx, 120, 20, 44, 22, 47, 20, 20, 20);
        const ascRes = runStrokeRepair(ascPx, 120, 80, [{bbox: {x0: 20, y0: 30, x1: 90, y1: 50}}]);
        expect(ascRes.stats.descenderPixelsErased).toBeGreaterThan(0);

        // 7. deringStage8 early return when every column differs from its neighbor by > 3
        const noSafePx = createCanvas(60, 40, 250, 250, 250, 255);
        for (let x = 0; x < 60; x += 1) {
            const v = x % 2 === 0 ? 250 : 242;
            fillRect(noSafePx, 60, x, 0, x + 1, 40, v, v, v);
        }
        fillRect(noSafePx, 60, 20, 14, 23, 26, 20, 20, 20);
        const nsRes = runStrokeRepair(noSafePx, 60, 40, [{bbox: {x0: 10, y0: 10, x1: 50, y1: 30}}]);
        expect(nsRes.stats.deringedPixels).toBe(0);

        // 8. Nearest-valid column fill when invalid columns exist strictly on the left and right edges
        const edgeInvPx = createCanvas(60, 40, 250, 250, 250, 255);
        fillRect(edgeInvPx, 60, 0, 8, 18, 32, 20, 20, 20); // left invalid block (l < 0)
        fillRect(edgeInvPx, 60, 42, 8, 60, 32, 20, 20, 20); // right invalid block (nextValid < 0)
        runStrokeRepair(edgeInvPx, 60, 40, [{bbox: {x0: 10, y0: 10, x1: 50, y1: 30}}]);

        // 9. Scratch buffer growth (small box -> wide box) + stableHalves=false with spread<=14 (both fast-packed & general)
        const growPx = createCanvas(200, 50, 252, 252, 252, 255);
        // Box 2 has row 0 = 245, top half = 238, bottom half = 252 => colDiffFlag=0 (|Δc|<=7 from 245) & topMean/botMean diff > 10
        fillRect(growPx, 200, 70, 10, 170, 11, 245, 245, 245);
        fillRect(growPx, 200, 70, 11, 170, 22, 238, 238, 238);
        fillRect(growPx, 200, 70, 22, 170, 34, 252, 252, 252);
        fillRect(growPx, 200, 10, 12, 14, 24, 20, 20, 20);
        setPx(growPx, 200, 9, 10, 250, 250, 250);
        setPx(growPx, 200, 69, 10, 244, 244, 244);
        runStrokeRepair(growPx, 200, 50, [
            {bbox: {x0: 10, y0: 10, x1: 30, y1: 28}},
            {bbox: {x0: 70, y0: 10, x1: 170, y1: 34}},
        ]);
        // Same unstable halves on unaligned buffer -> estimateColumnsGeneral line 684 false branch
        const ugBuf = new ArrayBuffer(120 * 50 * 4 + 2);
        const ugPx = new Uint8ClampedArray(ugBuf, 1, 120 * 50 * 4);
        ugPx.fill(255);
        fillRect(ugPx, 120, 20, 10, 80, 22, 238, 238, 238);
        fillRect(ugPx, 120, 20, 22, 80, 34, 252, 252, 252);
        setPx(ugPx, 120, 19, 10, 240, 240, 240);
        runStrokeRepair(ugPx, 120, 50, [{bbox: {x0: 20, y0: 10, x1: 80, y1: 34}}]);

        // 10. finalizeColumnDetail hitting protected pixel (line 728) + inspectStrip unprotected non-255 pixel (line 1029)
        const protDetPx = createCanvas(80, 50, 250, 250, 250, 255);
        for (let y = 10; y < 34; y += 1) {
            fillRect(protDetPx, 80, 20, y, 60, y + 1, 250, 250, y % 2 === 0 ? 18 : 68);
        }
        setPx(protDetPx, 80, 30, 20, 250, 250, 18, 60); // protected pixel inside box (line 728)
        const detProt = planAlphaProtection(protDetPx, 80, 50, [{bbox: {x0: 18, y0: 8, x1: 62, y1: 36}}]);
        setPx(protDetPx, 80, 19, 10, 250, 250, 250, 180); // unprotected alpha=180 at top row of left strip (line 1029)
        runStrokeRepair(protDetPx, 80, 50, [{bbox: {x0: 20, y0: 10, x1: 60, y1: 34}}], {protection: detProt});

        // 11. rescueInvalidColumns: altExt low count (< minColSamples), rescued flat stableHalves=true, rescued flat stableHalves=false
        const rescPx = createCanvas(120, 60, 255, 255, 255, 255);
        setPx(rescPx, 120, 19, 10, 252, 252, 252); // defeat O(perim) uniform fast path
        // Col 20..30: 2 white rows (255), 3 bright-grey rows (230 -> altExt=230), 25 black rows => cnt=3 < minColSamples=8
        fillRect(rescPx, 120, 20, 10, 30, 12, 255, 255, 255);
        fillRect(rescPx, 120, 20, 12, 30, 15, 230, 230, 230);
        fillRect(rescPx, 120, 20, 15, 30, 40, 20, 20, 20);
        // Col 30..45: 2 white rows (255), 28 uniform grey rows (230) => spread=0<=14, stableHalves=true
        fillRect(rescPx, 120, 30, 10, 45, 12, 255, 255, 255);
        fillRect(rescPx, 120, 30, 12, 45, 40, 230, 230, 230);
        // Col 45..60: 2 white rows (255), top 14 rows 218, bot 14 rows 232 => spread=14<=14, stableHalves=false
        fillRect(rescPx, 120, 45, 10, 60, 12, 255, 255, 255);
        fillRect(rescPx, 120, 45, 12, 60, 26, 218, 218, 218);
        fillRect(rescPx, 120, 45, 26, 60, 40, 232, 232, 232);
        // Col 60..66: 2 white rows + alternating yellow (spread=42>14, stableHalves=true)
        fillRect(rescPx, 120, 60, 10, 66, 12, 255, 255, 255);
        for (let y = 12; y < 40; y += 1) {
            fillRect(rescPx, 120, 60, y, 66, y + 1, 250, 250, y % 2 === 0 ? 18 : 60);
        }
        // Col 66..72: 2 white rows + top 212 / bot 232 (spread=20>14, stableHalves=false)
        fillRect(rescPx, 120, 66, 10, 72, 12, 255, 255, 255);
        fillRect(rescPx, 120, 66, 12, 72, 26, 212, 212, 212);
        fillRect(rescPx, 120, 66, 26, 72, 40, 232, 232, 232);
        // Col 72..76: 2 white rows + 28 achromatic grey AA rows (205 >= bgLumFloor 199, |altExt-origExt|=50>40 => rejected)
        fillRect(rescPx, 120, 72, 10, 76, 12, 255, 255, 255);
        fillRect(rescPx, 120, 72, 12, 76, 40, 205, 205, 205);
        // Col 76..100: normal white background with dark strokes so lumP85=255, bgLumFloor=200
        drawGlyphRow(rescPx, 120, 78, 16, 98, 18, 20, 20, 20, 2, 16);
        runStrokeRepair(rescPx, 120, 60, [{bbox: {x0: 20, y0: 10, x1: 100, y1: 40}}]);

        // 12. dilateStage6a ruled-row expanding left (< bLx0) and right (> bLx1-1) + dilateFrontierStage6b expanding left (bLx0 - 2)
        const dilPx = createCanvas(100, 60, 252, 252, 252, 255);
        fillRect(dilPx, 100, 0, 24, 100, 27, 140, 170, 210); // 3px ruled band covering y=24..26
        setPx(dilPx, 100, 19, 25, 20, 20, 20);
        setPx(dilPx, 100, 70, 25, 20, 20, 20);
        // Non-rule pixels on ruled rows at x=18 (< bLx0) and x=71 (> bLx1-1)
        fillRect(dilPx, 100, 18, 24, 19, 27, 252, 252, 252);
        fillRect(dilPx, 100, 71, 24, 72, 27, 252, 252, 252);
        setPx(dilPx, 100, 17, 25, 230, 230, 230);
        runStrokeRepair(dilPx, 100, 60, [{bbox: {x0: 20, y0: 16, x1: 70, y1: 36}}]);
    });

    it('infers ink polarity from outer border luminance for 100%-solid contrasting tight boxes', () => {
        // 1. White solid tight box on dark gradient -> inkIsDark=false, erases cleanly to dark gradient
        const w = 120, h = 100;
        const whiteOnDark = createCanvas(w, h, 40, 46, 70, 255);
        for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
                setPx(whiteOnDark, w, x, y, 30 + Math.round(x * 0.2), 40 + Math.round(y * 0.1), 70, 255);
            }
        }
        fillRect(whiteOnDark, w, 45, 30, 60, 70, 245, 245, 250);
        const whiteRes = runStrokeRepair(whiteOnDark, w, h, [{bbox: {x0: 45, y0: 30, x1: 60, y1: 70}}]);
        expect(whiteRes.modifiedBoxes).toHaveLength(1);
        expect(whiteOnDark[(50 * w + 52) * 4]).toBeLessThan(100);

        // 2. Dark solid tight box on bright gradient -> inkIsDark=true, erases cleanly to bright gradient
        const darkOnLight = createCanvas(w, h, 240, 240, 240, 255);
        for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
                const v = 225 + Math.round((x + y) * 0.1);
                setPx(darkOnLight, w, x, y, v, v, v, 255);
            }
        }
        fillRect(darkOnLight, w, 45, 30, 60, 70, 20, 20, 25);
        const darkRes = runStrokeRepair(darkOnLight, w, h, [{bbox: {x0: 45, y0: 30, x1: 60, y1: 70}}]);
        expect(darkRes.modifiedBoxes).toHaveLength(1);
        expect(darkOnLight[(50 * w + 52) * 4]).toBeGreaterThan(180);

        // 3. Solid box covering the full canvas (no outer border pixels) -> outerLum=undefined, no crash
        const fullSolid = createCanvas(24, 24, 200, 200, 200, 255);
        const fullRes = runStrokeRepair(fullSolid, 24, 24, [{bbox: {x0: 0, y0: 0, x1: 24, y1: 24}}]);
        expect(fullRes.modifiedBoxes).toHaveLength(0);

        // 4. Solid box touching alpha-protected outer border skips protected border pixels safely
        const protSolid = createCanvas(40, 40, 240, 240, 240, 255);
        fillRect(protSolid, 40, 12, 12, 28, 28, 30, 30, 30);
        setPx(protSolid, 40, 11, 15, 240, 240, 240, 40);
        const prot = planAlphaProtection(protSolid, 40, 40, [{bbox: {x0: 10, y0: 10, x1: 30, y1: 30}}]);
        const protRes = runStrokeRepair(protSolid, 40, 40, [{bbox: {x0: 12, y0: 12, x1: 28, y1: 28}}], {protection: prot});
        expect(protRes.modifiedBoxes).toHaveLength(1);

        // 5. Uniform region matching outer border luminance (|lumP50 - outerLum| <= 12) stays untouched
        const calmGrad = createCanvas(60, 60, 200, 200, 200, 255);
        setPx(calmGrad, 60, 19, 19, 196, 196, 196);
        const calmRes = runStrokeRepair(calmGrad, 60, 60, [{bbox: {x0: 20, y0: 20, x1: 40, y1: 40}}]);
        expect(calmRes.modifiedBoxes).toHaveLength(0);

        // 6. Period-2 1px dark vertical ink stripes on near-flat jittered light card do not alias polarity (#141)
        const cardW = 64, cardH = 40;
        const cardPx = createCanvas(cardW, cardH, 242, 244, 240, 255);
        for (let y = 0; y < cardH; y += 1) {
            for (let x = 0; x < cardW; x += 1) {
                const j = ((x * 5 + y * 3) % 5) - 2;
                setPx(cardPx, cardW, x, y, 242 + j, 244 + j, 240 + j, 255);
            }
        }
        for (let x = 14; x <= 48; x += 2) fillRect(cardPx, cardW, x, 14, x + 1, 26, 24, 26, 28);
        const cardRes = runStrokeRepair(cardPx, cardW, cardH, [{bbox: {x0: 12, y0: 12, x1: 52, y1: 28}}]);
        expect(cardRes.classifications[0].kind).toBe('solid');
        expect(cardRes.classifications[0].rgb?.[0]).toBeGreaterThan(220);
        expect(cardPx[(20 * cardW + 30) * 4]).toBeGreaterThan(220);
    });

    it('preserves low-contrast 1px input borders, AA rounded pill contours, and overhanging 3px vertical colored frames', () => {
        // 1. 1px light-gray (#F2F2F2) bordered input box overhanging 3 sides -> exact white interior & intact border
        const iw = 120, ih = 60;
        const inputPx = createCanvas(iw, ih, 255, 255, 255, 255);
        for (let x = 20; x < 100; x += 1) {
            setPx(inputPx, iw, x, 16, 242, 242, 242);
            setPx(inputPx, iw, x, 41, 242, 242, 242);
        }
        for (let y = 16; y < 42; y += 1) {
            setPx(inputPx, iw, 20, y, 242, 242, 242);
            setPx(inputPx, iw, 99, y, 242, 242, 242);
        }
        drawGlyphRow(inputPx, iw, 26, 23, 62, 12, 40, 40, 40, 3, 10);
        runStrokeRepair(inputPx, iw, ih, [{bbox: {x0: 20, y0: 16, x1: 68, y1: 42}}]);
        expect(inputPx[(29 * iw + 20) * 4]).toBe(242);
        expect(inputPx[(16 * iw + 40) * 4]).toBe(242);
        expect(inputPx[(41 * iw + 40) * 4]).toBe(242);
        expect(inputPx[(29 * iw + 40) * 4]).toBe(255);

        // 2. AA rounded gray pill with tight box clipping corners -> intact border & exact 255 interior (incl. AA fringe columns)
        const pw = 160, ph = 80;
        const pillPx = createCanvas(pw, ph, 255, 255, 255, 255);
        const px0 = 32, py0 = 24, px1 = 128, py1 = 54, rad = 15, thick = 1.5;
        const cL = px0 + rad, cR = px1 - rad, cY = (py0 + py1) / 2;
        const borderSamples: Array<[number, number, number]> = [];
        for (let y = py0 - 2; y <= py1 + 2; y += 1) {
            for (let x = px0 - 2; x <= px1 + 2; x += 1) {
                const dx = x < cL ? cL - x : x > cR ? x - cR : 0;
                const dBorder = Math.abs(Math.hypot(dx, Math.abs(y - cY)) - (rad - thick * 0.5));
                const cov = Math.max(0, Math.min(1, thick * 0.5 + 0.5 - dBorder));
                if (cov <= 0) continue;
                const v = Math.round(255 + (96 - 255) * cov);
                setPx(pillPx, pw, x, y, v, v, v);
                if (cov >= 0.4) borderSamples.push([x, y, v]);
            }
        }
        for (let lx = 44; lx < 114; lx += 10) fillRect(pillPx, pw, lx, 33, lx + 5, 45, 40, 40, 40);
        runStrokeRepair(pillPx, pw, ph, [{bbox: {x0: 37, y0: 25, x1: 123, y1: 53}}]);
        for (const [bx, by, v] of borderSamples) {
            expect(Math.abs(pillPx[(by * pw + bx) * 4] - v)).toBeLessThanOrEqual(4);
        }
        expect(pillPx[(39 * pw + 46) * 4]).toBe(255);

        // 3. Overhanging 3px yellow vertical border frame across dual gray background -> all borders preserved, white ink erased
        const vw = 160, vh = 120;
        const vPx = createCanvas(vw, vh, 118, 118, 118, 255);
        fillRect(vPx, vw, 110, 0, vw, vh, 72, 72, 72);
        for (let t = 0; t < 3; t += 1) {
            for (let x = 50 + t; x < 110 - t; x += 1) {
                setPx(vPx, vw, x, 14 + t, 245, 198, 74);
                setPx(vPx, vw, x, 105 - t, 245, 198, 74);
            }
            for (let y = 14 + t; y < 106 - t; y += 1) {
                setPx(vPx, vw, 50 + t, y, 245, 198, 74);
                setPx(vPx, vw, 109 - t, y, 245, 198, 74);
            }
        }
        for (let ly = 32; ly < 92; ly += 10) fillRect(vPx, vw, 70, ly, 90, ly + 5, 235, 235, 235);
        runStrokeRepair(vPx, vw, vh, [{bbox: {x0: 50, y0: 22, x1: 120, y1: 104}}]);
        expect([vPx[(60 * vw + 51) * 4], vPx[(60 * vw + 51) * 4 + 1], vPx[(60 * vw + 51) * 4 + 2]]).toEqual([245, 198, 74]);
        expect([vPx[(60 * vw + 108) * 4], vPx[(60 * vw + 108) * 4 + 1], vPx[(60 * vw + 108) * 4 + 2]]).toEqual([245, 198, 74]);
        expect([vPx[(104 * vw + 80) * 4], vPx[(104 * vw + 80) * 4 + 1], vPx[(104 * vw + 80) * 4 + 2]]).toEqual([245, 198, 74]);
        expect([vPx[(60 * vw + 114) * 4], vPx[(60 * vw + 114) * 4 + 1], vPx[(60 * vw + 114) * 4 + 2]]).toEqual([72, 72, 72]);
        expect([vPx[(60 * vw + 80) * 4], vPx[(60 * vw + 80) * 4 + 1], vPx[(60 * vw + 80) * 4 + 2]]).toEqual([118, 118, 118]);
    });

    it('absorbs wide bold glyph stem edges while preserving colored and multi-word gray highlights', () => {
        // 1. 15px gray ink-contaminated edge (like TERMS OF USE "E") absorbed into wider white segment
        const bw = 200, bh = 56;
        const stemPx = createCanvas(bw, bh, 252, 252, 252, 255);
        // Box height = 26 -> fringeMaxWidth = max(18, round(26 * 0.9)) = 23
        fillRect(stemPx, bw, 155, 14, 170, 42, 200, 200, 200); // 15px trailing gray edge
        drawGlyphRow(stemPx, bw, 24, 18, 150, 18, 20, 20, 20, 3, 18);
        setPx(stemPx, bw, 19, 14, 249, 249, 249);
        const stemRes = runStrokeRepair(stemPx, bw, bh, [{bbox: {x0: 20, y0: 15, x1: 170, y1: 41}}]);
        expect(stemRes.classifications[0].kind).toBe('solid');
        expect(stemRes.highlightEraseSpans).toHaveLength(0);

        // 2. 15px colored highlights (yellow and blue) NOT absorbed into wider white segment
        const colPx = createCanvas(bw, bh, 255, 255, 255, 255);
        fillRect(colPx, bw, 20, 12, 35, 44, 255, 250, 20); // 15px yellow
        fillRect(colPx, bw, 155, 12, 170, 44, 198, 216, 246); // 15px blue
        setPx(colPx, bw, 19, 12, 252, 252, 252);
        const colRes = runStrokeRepair(colPx, bw, bh, [{bbox: {x0: 20, y0: 15, x1: 170, y1: 41}}]);
        expect(colRes.classifications[0].kind).toBe('highlight-segments');
        expect(colRes.highlightEraseSpans).toHaveLength(2);

        // 3. Multi-word gray highlight (40px > fringeMaxWidth=23) preserved
        const grayHlPx = createCanvas(bw, bh, 255, 255, 255, 255);
        fillRect(grayHlPx, bw, 130, 12, 170, 44, 215, 215, 215); // 40px gray highlight
        setPx(grayHlPx, bw, 19, 12, 252, 252, 252);
        const grayHlRes = runStrokeRepair(grayHlPx, bw, bh, [{bbox: {x0: 20, y0: 15, x1: 170, y1: 41}}]);
        expect(grayHlRes.classifications[0].kind).toBe('highlight-segments');
        expect(grayHlRes.highlightEraseSpans).toHaveLength(1);
    });

    it('erases finite 1-2px clipped stubs, blocks extending UI borders, and snaps flat vector fills to outer background', () => {
        // 1. Finite clipped vertical stub (80% height) + finite horizontal stub (30% width) bridged cleanly,
        //    plus AA-darkened [252,252,252] interior snapped to exact [255,255,255] outer page background.
        const w = 120, h = 80;
        const stubPx = createCanvas(w, h, 255, 255, 255, 255);
        fillRect(stubPx, w, 20, 20, 70, 42, 252, 252, 252);
        drawGlyphRow(stubPx, w, 24, 23, 66, 16, 20, 20, 20, 3, 14);
        // 1px clipped vertical stub right outside x1=70 (spanning y=22..40, not extending to y=19 or y=42)
        fillRect(stubPx, w, 70, 22, 71, 40, 30, 30, 30);
        // 1px clipped horizontal stub right below y1=42 (15px wide = ~30% of 50px, not extending past x0-1 or x1)
        fillRect(stubPx, w, 30, 42, 45, 43, 30, 30, 30);
        // 1px vertical UI border 1px left of x0=20 extending past y0=20 (to y=19)
        fillRect(stubPx, w, 19, 19, 20, 36, 30, 30, 30);
        const stubRes = runStrokeRepair(stubPx, w, h, [{bbox: {x0: 20, y0: 20, x1: 70, y1: 42}}]);
        const vr = stubRes.vectorEraseRects[0];
        expect(vr.x).toBe(20); // left blocked by extending vertical border
        expect(vr.x + vr.width).toBe(74); // right bridged across 1px clipped glyph stub to d=4
        expect(vr.y + vr.height).toBe(46); // bottom bridged across finite horizontal stub to d=4
        expect(vr.fill).toEqual([255, 255, 255]); // snapped from 252 to outer white 255

        // 2. Vertical border extending below y1, horizontal borders extending left/right, and continuous horizontal border >55%
        const blkPx = createCanvas(w, h, 255, 255, 255, 255);
        fillRect(blkPx, w, 20, 20, 70, 40, 255, 255, 255);
        drawGlyphRow(blkPx, w, 24, 22, 66, 14, 20, 20, 20, 3, 14);
        // Right vertical border extending below y1=40 (at y=40)
        fillRect(blkPx, w, 70, 24, 71, 41, 30, 30, 30);
        // Top horizontal border extending 1px left of fx0=16 (left pad expanded by 4px)
        fillRect(blkPx, w, 15, 19, 26, 20, 30, 30, 30);
        // Bottom continuous horizontal border (>55% of width, fully inside [x0, x1))
        fillRect(blkPx, w, 22, 40, 66, 41, 30, 30, 30);
        const blkRes = runStrokeRepair(blkPx, w, h, [{bbox: {x0: 20, y0: 20, x1: 70, y1: 40}}]);
        const bvr = blkRes.vectorEraseRects[0];
        expect(bvr.x + bvr.width).toBe(70);
        expect(bvr.y).toBe(20);
        expect(bvr.y + bvr.height).toBe(40);

        // 3. Horizontal border extending past x1=fx1 + outer-flat fill delta > 12 preserved (240 vs 254 = 14)
        const tintPx = createCanvas(w, h, 254, 254, 254, 255);
        fillRect(tintPx, w, 20, 20, 70, 40, 240, 240, 240);
        drawGlyphRow(tintPx, w, 24, 22, 66, 14, 20, 20, 20, 3, 14);
        // Top stub extending past fx1 (right pad = 4 -> fx1 = 74)
        fillRect(tintPx, w, 65, 19, 75, 20, 30, 30, 30);
        const tintRes = runStrokeRepair(tintPx, w, h, [{bbox: {x0: 20, y0: 20, x1: 70, y1: 40}}]);
        const tvr = tintRes.vectorEraseRects[0];
        expect(tvr.y).toBe(20); // blocked by extension at x=fx1
        expect(tvr.y + tvr.height).toBe(44);
        expect(tvr.fill).toEqual([240, 240, 240]); // delta 14 > 12 preserved

        // 4. Image-edge stubs (y0=0, y1=height, x0=0, x1=width) + alpha-protected & semi-transparent extension checks
        const edgePx = createCanvas(60, 24, 255, 255, 255, 255);
        drawGlyphRow(edgePx, 60, 14, 4, 36, 16, 20, 20, 20, 3, 12);
        // Box touching top=0 and bottom=24 with a 1px stub at x=40
        fillRect(edgePx, 60, 40, 4, 41, 20, 30, 30, 30);
        const edgeRes = runStrokeRepair(edgePx, 60, 24, [{bbox: {x0: 10, y0: 0, x1: 40, y1: 24}}]);
        expect(edgeRes.vectorEraseRects[0].x + edgeRes.vectorEraseRects[0].width).toBe(44);

        const edgeHPx = createCanvas(40, 40, 255, 255, 255, 255);
        // Box touching left=0 and right=40 with a finite horizontal stub at y=30
        fillRect(edgeHPx, 40, 10, 30, 18, 31, 30, 30, 30);
        const edgeHRes = runStrokeRepair(edgeHPx, 40, 40, [{bbox: {x0: 0, y0: 10, x1: 40, y1: 30}}]);
        expect(edgeHRes.vectorEraseRects[0].y + edgeHRes.vectorEraseRects[0].height).toBe(34);

        // Alpha-protected pixel at (19, 19) immediately above non-flat vertical strip at x=19
        const apPx = createCanvas(80, 60, 255, 255, 255, 255);
        fillRect(apPx, 80, 19, 24, 20, 34, 30, 30, 30);
        setPx(apPx, 80, 19, 19, 255, 255, 255, 80); // protected extension at y0 - 1
        // Unprotected semi-transparent pixel at (70, 40) immediately below non-flat vertical strip at x=70
        fillRect(apPx, 80, 70, 24, 71, 34, 30, 30, 30);
        const prot = planAlphaProtection(apPx, 80, 60, [{bbox: {x0: 10, y0: 10, x1: 50, y1: 50}}]);
        setPx(apPx, 80, 70, 40, 255, 255, 255, 180); // unprotected semi-transparent extension at y1
        const apRes = runStrokeRepair(apPx, 80, 60, [{bbox: {x0: 20, y0: 20, x1: 70, y1: 40}}], {protection: prot});
        expect(apRes.vectorEraseRects[0].x).toBe(20);
        expect(apRes.vectorEraseRects[0].x + apRes.vectorEraseRects[0].width).toBe(70);
    });

    it('covers markOuterBorderProtection pigeonhole probe fast-reject, image-edge vertical skip, and wide odd-stride lumHist', () => {
        // 1. Box touching top edge (boxLy0 === 0) and bottom edge (boxLy1 === winH) skip vertical loop cleanly
        const edgePx = createCanvas(120, 30, 250, 250, 250, 255);
        setPx(edgePx, 120, 10, 0, 246, 246, 246);
        drawGlyphRow(edgePx, 120, 16, 4, 104, 20, 20, 20, 20, 3, 14);
        const topRes = runStrokeRepair(edgePx, 120, 30, [{bbox: {x0: 12, y0: 0, x1: 108, y1: 24}}]);
        expect(topRes.classifications[0].kind).toBe('solid');
        const botRes = runStrokeRepair(edgePx, 120, 30, [{bbox: {x0: 12, y0: 6, x1: 108, y1: 30}}]);
        expect(botRes.classifications[0].kind).toBe('solid');

        // 2. Column with dark pixel at top endpoint (boxLy0 - 1) but clean bg at bottom endpoint (boxLy1) fast-skips vertical scan
        const endPx = createCanvas(120, 80, 255, 255, 255, 255);
        setPx(endPx, 120, 19, 19, 250, 250, 250);
        fillRect(endPx, 120, 40, 16, 41, 24, 20, 20, 20); // hits topO at y=19, misses botO at y=44
        // Odd-stride wide box (bw = 80 > 64) with period-2 1px dark vertical stripes stays light solid bg
        for (let x = 22; x < 98; x += 2) fillRect(endPx, 120, x, 24, x + 1, 40, 20, 22, 24);
        const endRes = runStrokeRepair(endPx, 120, 80, [{bbox: {x0: 20, y0: 20, x1: 100, y1: 44}}]);
        expect(endRes.classifications[0].kind).toBe('solid');
        expect(endRes.classifications[0].rgb?.[0]).toBeGreaterThan(220);
    });
});

