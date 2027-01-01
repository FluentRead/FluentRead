import {describe, expect, it, vi} from 'vitest';
import {
    clearAlphaProtectedRects,
    planAlphaProtection,
    regionTouchesAlphaProtection,
    type AlphaProtection,
} from '@/src/features/image-translation/inpainting/alphaProtection';
import {
    mangaAlphaClearRects,
    planMangaAlphaProtection,
    type MangaAlphaProtection,
} from '@/src/features/image-translation/inpainting/mangaAlphaProtection';
import {
    mangaUniformEraseRects,
    planNearFlatOpaqueRepair,
    planNoisyGradientRepair,
} from '@/src/features/image-translation/inpainting/imageDenoisingRepair';
import {
    observeImageMatteGeometry,
    observeImageMattePalette,
    planImageMatteCandidate,
} from '@/src/features/image-translation/inpainting/imageMatteRepair';
import {
    applyMangaPatch,
    createMangaInpaintingRuntime,
    createMangaPatch,
} from '@/src/features/image-translation/inpainting/mangaInpainting';
import {
    applyNeuralCropOutput,
    buildNeuralCropMapping,
} from '@/src/features/image-translation/inpainting/neuralLama';
import {
    runUnifiedBackgroundRepair,
    runUnifiedBackgroundRepairSync,
} from '@/src/features/image-translation/inpainting/pipeline';
import {
    fillPendingExternalStrokeMaskBfs,
    runStrokeRepair,
} from '@/src/features/image-translation/inpainting/strokeRepair';
import {setMangaMaskClamp} from '@/src/features/image-translation/mangaPatchResult';
import type {MangaRegion} from '@/src/features/image-translation/core/mangaRegions';
import type {ImageBox} from '@/src/features/image-translation/core/sceneIr';

function makeCanvas(w: number, h: number, r = 255, g = 255, b = 255, a = 255): Uint8ClampedArray {
    const out = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < out.length; i += 4) {
        out[i] = r;
        out[i + 1] = g;
        out[i + 2] = b;
        out[i + 3] = a;
    }
    return out;
}

function setPx(buf: Uint8ClampedArray, w: number, x: number, y: number, r: number, g: number, b: number, a = 255): void {
    const o = (y * w + x) * 4;
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = a;
}

function fillRect(
    buf: Uint8ClampedArray,
    w: number,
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
            setPx(buf, w, x, y, r, g, b, a);
        }
    }
}

function makeTexturedCanvas(w: number, h: number): Uint8ClampedArray {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
            setPx(buf, w, x, y, (x * 37 + y * 13) & 255, (x * 19 + y * 43) & 255, (x * 53 + y * 7) & 255, 255);
        }
    }
    return buf;
}

describe('inpainting audit bug fixes & optimizations', () => {
    describe('Bug #2 & Perf #2/#3/#5: mangaInpainting coalescing, isolation & alpha protection', () => {
        it('disallows coalescing regions with mangaMaskClamps, ruby, differing margins, differing translucent alpha, or area budget overflow', async () => {
            const w = 512, h = 512;
            const px = makeTexturedCanvas(w, h);
            const run = vi.fn(async (patch: {width: number; height: number}) => new Float32Array(patch.width * patch.height * 3).fill(0.5));
            const runtime = createMangaInpaintingRuntime(async () => ({run, release: vi.fn(async () => undefined)}));
            try {
                // 1) Region with mangaMaskClamp stays separate and respects clamp
                const rClamped: MangaRegion = {text: 'Num', fontSize: 16, bbox: {x0: 20, y0: 20, x1: 60, y1: 50}};
                setMangaMaskClamp(rClamped, {x0: 20, y0: 20, x1: 50, y1: 50});
                const rNeighbor: MangaRegion = {text: 'Next', fontSize: 16, bbox: {x0: 70, y0: 20, x1: 110, y1: 50}};
                const clampedOut = await runtime.repair(px, w, h, [rClamped, rNeighbor]);
                expect(run).toHaveBeenCalledTimes(2);
                // Pixels right of clamp.x1 (50..60) inside rClamped must NOT be overwritten
                expect(clampedOut[(35 * w + 55) * 4]).toBe(px[(35 * w + 55) * 4]);

                // 2) Region with ruby stays separate (also when 1st group is non-coalescable and 2nd is coalescable)
                run.mockClear();
                const rRuby: MangaRegion = {
                    text: '漢字',
                    fontSize: 16,
                    bbox: {x0: 20, y0: 20, x1: 60, y1: 50},
                    sourceBoxes: [{x0: 20, y0: 20, x1: 60, y1: 50}],
                    ruby: [{text: 'かんじ', bbox: {x0: 20, y0: 14, x1: 40, y1: 20}, fontSize: 8}],
                };
                await runtime.repair(px, w, h, [rRuby, rNeighbor]);
                expect(run).toHaveBeenCalledTimes(2);

                // 3) Differing mask margin (fontSize 10 -> margin 2 vs fontSize 40 -> margin 8) stays separate
                run.mockClear();
                const rSmall: MangaRegion = {text: 'S', fontSize: 10, bbox: {x0: 20, y0: 20, x1: 60, y1: 50}};
                const rBig: MangaRegion = {text: 'B', fontSize: 40, bbox: {x0: 70, y0: 20, x1: 110, y1: 50}};
                await runtime.repair(px, w, h, [rSmall, rBig]);
                expect(run).toHaveBeenCalledTimes(2);

                // 4) Differing translucent perimeter alpha (alpha 180 vs 255) stays separate and preserves alpha clamp
                run.mockClear();
                const alphaPx = makeTexturedCanvas(256, 256);
                fillRect(alphaPx, 256, 10, 10, 70, 60, 120, 130, 140, 180);
                // Put textured variation inside the translucent region so it stays pending
                for (let y = 14; y < 56; y += 1) {
                    for (let x = 14; x < 66; x += 1) {
                        setPx(alphaPx, 256, x, y, (x * 29 + y * 11) & 255, (x * 7 + y * 31) & 255, 100, 180);
                    }
                }
                const rTrans: MangaRegion = {text: 'T', fontSize: 16, bbox: {x0: 20, y0: 20, x1: 56, y1: 46}};
                const rOpaque: MangaRegion = {text: 'O', fontSize: 16, bbox: {x0: 80, y0: 20, x1: 116, y1: 46}};
                await runtime.repair(alphaPx, 256, 256, [rTrans, rOpaque]);
                expect(run).toHaveBeenCalledTimes(2);

                // 5) Area-budgeted coalescing rejects merging distant small bubbles (2x 128x128 -> 512x512 = 8x FLOPS)
                run.mockClear();
                const rCorner1: MangaRegion = {text: 'C1', fontSize: 16, bbox: {x0: 20, y0: 20, x1: 50, y1: 50}};
                const rCorner2: MangaRegion = {text: 'C2', fontSize: 16, bbox: {x0: 420, y0: 420, x1: 450, y1: 450}};
                await runtime.repair(px, w, h, [rCorner1, rCorner2]);
                expect(run).toHaveBeenCalledTimes(2);
                expect(run.mock.calls[0][0].width).toBe(128);
                expect(run.mock.calls[1][0].width).toBe(128);

                // 6) Coalescing a group where one region touches alpha protection (no precomputed clamp) and another has precomputed clamp
                run.mockClear();
                const protPx = makeTexturedCanvas(256, 256);
                // Put a low-alpha hole inside rP1 so it hits regionTouchesProtection -> skips precomputedClampedMap
                setPx(protPx, 256, 30, 30, 0, 0, 0, 50);
                const rP1: MangaRegion = {text: 'P1', fontSize: 16, bbox: {x0: 20, y0: 20, x1: 50, y1: 50}};
                const rP2: MangaRegion = {text: 'P2', fontSize: 16, bbox: {x0: 60, y0: 20, x1: 90, y1: 50}};
                const prot = planMangaAlphaProtection(protPx, 256, 256, [rP1, rP2])!;
                expect(prot).toBeDefined();
                await runtime.repair(protPx, 256, 256, [rP1, rP2], undefined, undefined, undefined, undefined, {protection: prot});
                expect(run).toHaveBeenCalledTimes(1);

                // Also when BOTH regions in a coalesced group touch alpha protection (hasPrecomputed === false)
                run.mockClear();
                setPx(protPx, 256, 75, 30, 0, 0, 0, 50);
                const protBoth = planMangaAlphaProtection(protPx, 256, 256, [rP1, rP2])!;
                await runtime.repair(protPx, 256, 256, [rP1, rP2], undefined, undefined, undefined, undefined, {protection: protBoth});
                expect(run).toHaveBeenCalledTimes(1);
            } finally {
                await runtime.dispose();
            }
        });

        it('coalesces BEFORE canReuseComplexPixels so straddling simple region or overlapping coalesced groups force safe copy', async () => {
            const w = 400, h = 400;
            const makeScene = () => {
                const buf = makeTexturedCanvas(w, h);
                // Simple gradient region S in the horizontal middle between A and B? Wait:
                // Place A at left [20..40, 30..50], S in middle [100..120, 30..50] with clean gradient,
                // B at right [180..200, 30..50].
                // Footprints (pad=24):
                // A: [0..64, 6..74] (64x68 -> 128x128 = 16k)
                // S: [76..144, 6..74] (disjoint from A & B!)
                // B: [156..224, 6..74] (68x68 -> 128x128 = 16k)
                // Coalesced AB: [0..224, 6..74] (224x68 -> 256x128 = 32k <= 16k + 16k!)
                // AB ENCLOSES S!!
                for (let y = 20; y <= 60; y += 1) {
                    for (let x = 90; x <= 130; x += 1) {
                        setPx(buf, w, x, y, 40 + (x - 90) * 3, 60 + (y - 20) * 3, 120, 255);
                    }
                }
                return buf;
            };
            const rA: MangaRegion = {text: 'A', fontSize: 16, bbox: {x0: 20, y0: 30, x1: 40, y1: 50}};
            const rS: MangaRegion = {text: 'S', fontSize: 10, bbox: {x0: 100, y0: 30, x1: 120, y1: 50}};
            const rB: MangaRegion = {text: 'B', fontSize: 16, bbox: {x0: 180, y0: 30, x1: 200, y1: 50}};
            const seenPatches: Float32Array[] = [];
            const runtime = createMangaInpaintingRuntime(async () => ({
                run: async patch => {
                    seenPatches.push(patch.image.slice());
                    return new Float32Array(patch.width * patch.height * 3).fill(0.5);
                },
                release: async () => undefined,
            }));
            try {
                const owned = makeScene();
                const snapshot = owned.slice();
                const out = await runtime.repair(owned, w, h, [rA, rS, rB], undefined, undefined, undefined, undefined, {reuseResultPixels: true});
                // Must NOT reuse owned buffer in-place because coalesced AB encloses simple-repaired S!
                expect(out).not.toBe(owned);
                expect(owned).toEqual(snapshot);

                // Also test two coalesced groups whose individual regions are pairwise disjoint,
                // yet coalesced group 1 overlaps coalesced group 2!
                // Group 1 (fontSize 16, margin 4): A1=[20..30, 30..40] (fp [0..54, 6..64]) + B1=[130..140, 30..40] (fp [106..164, 6..64])
                //   -> coalesced G1 fp=[0..164, 6..64] (164x58 -> 256x128 <= 32k)
                // Group 2 (fontSize 36, margin 8, different margin so doesn't join G1):
                //   C2=[80..85, 80..85] (fp [44..121, 44..121]) — wait, overlaps vertically with G1!
                //   Put A1=[20..30, 20..30] fp [0..54, 0..54], B1=[170..180, 20..30] fp [146..204, 0..54] -> G1 [0..204, 0..54] (204x54 -> 256x128)
                //   Put C2=[90..100, 20..30] fontSize=10 (margin 2, pad 24) fp [66..124, 0..54] (disjoint from A1 [0..54] & B1 [146..204]!)
                //   G1 ([0..204, 0..54]) overlaps C2 ([66..124, 0..54])!
                const rA1: MangaRegion = {text: 'A1', fontSize: 16, bbox: {x0: 20, y0: 20, x1: 30, y1: 30}};
                const rB1: MangaRegion = {text: 'B1', fontSize: 16, bbox: {x0: 170, y0: 20, x1: 180, y1: 30}};
                const rC2: MangaRegion = {text: 'C2', fontSize: 10, bbox: {x0: 90, y0: 20, x1: 100, y1: 30}};
                const owned2 = makeTexturedCanvas(w, h);
                const snap2 = owned2.slice();
                const out2 = await runtime.repair(owned2, w, h, [rA1, rB1, rC2], undefined, undefined, undefined, undefined, {reuseResultPixels: true});
                expect(out2).not.toBe(owned2);
                expect(owned2).toEqual(snap2);
            } finally {
                await runtime.dispose();
            }
        });

        it('early-breaks on sorted trusted protection and safely scans untrusted protection in regionTouchesProtection', async () => {
            const w = 128, h = 128;
            const px = makeCanvas(w, h, 240, 240, 240, 255);
            // Put low-alpha hole far below the top region (y=100)
            setPx(px, w, 50, 100, 0, 0, 0, 50);
            const topRegion: MangaRegion = {text: 'Top', fontSize: 10, bbox: {x0: 20, y0: 10, x1: 60, y1: 30}};
            const botRegion: MangaRegion = {text: 'Bot', fontSize: 10, bbox: {x0: 20, y0: 85, x1: 80, y1: 115}};
            const trustedProt = planMangaAlphaProtection(px, w, h, [topRegion, botRegion])!;
            expect(trustedProt).toBeDefined();

            const runtime = createMangaInpaintingRuntime(async () => ({
                run: async patch => new Float32Array(patch.width * patch.height * 3).fill(0.5),
                release: async () => undefined,
            }));
            try {
                // Trusted sorted protection: hole at y=100 >= topRegion.y1 + 1 triggers sorted early-break
                await runtime.repair(px, w, h, [topRegion], undefined, undefined, undefined, [{uniform: false, color: '#fff'}], {protection: trustedProt});
                // Untrusted protection with unsorted rectangles: hole at y=100 first, hole at y=20 second -> hits !sorted continue
                const untrustedProt: MangaAlphaProtection = {
                    runs: trustedProt.runs,
                    rowStarts: trustedProt.rowStarts,
                    rectangles: [{x0: 50, y0: 100, x1: 55, y1: 105}, {x0: 30, y0: 20, x1: 35, y1: 25}],
                };
                await runtime.repair(px, w, h, [topRegion], undefined, undefined, undefined, [{uniform: false, color: '#fff'}], {protection: untrustedProt});
            } finally {
                await runtime.dispose();
            }
        });
    });

    describe('Bug #8: mangaInpainting inverted maskBoxes & sourceBoxes outside bbox ± padding', () => {
        it('handles inverted/OOB maskBoxes without RangeError and unions distant sourceBoxes into patch window', () => {
            const w = 128, h = 128;
            const px = makeTexturedCanvas(w, h);

            // 1) Completely OOB region -> sourceWidth <= 0 returns safe empty zeroed patch without NaN, applyMangaPatch is a no-op
            const oobRegion: MangaRegion = {text: 'OOB', fontSize: 10, bbox: {x0: 500, y0: 500, x1: 540, y1: 540}};
            const oobMap = createMangaPatch(px, w, h, oobRegion);
            expect(oobMap.sourceWidth).toBe(0);
            expect(oobMap.patch.image.every(Number.isFinite)).toBe(true);
            const beforeOob = px.slice();
            applyMangaPatch(px, w, oobRegion, oobMap, new Float32Array(oobMap.patch.width * oobMap.patch.height * 3).fill(0.5));
            expect(px).toEqual(beforeOob);

            // 2) Clamped region with a sourceBox outside clamp -> produces inverted maskBox (x1 <= x0)
            //    must skip inverted box in both createMangaPatch and applyMangaPatch (even when !identityScale)
            const clampedRegion: MangaRegion = {
                text: 'Clamped',
                fontSize: 12,
                bbox: {x0: 10, y0: 10, x1: 40, y1: 40},
                sourceBoxes: [
                    {x0: 10, y0: 10, x1: 30, y1: 30},
                    {x0: 90, y0: 90, x1: 110, y1: 110}, // outside clamp [0..50, 0..50] -> inverted!
                ],
            };
            setMangaMaskClamp(clampedRegion, {x0: 0, y0: 0, x1: 50, y1: 50});
            const cMap = createMangaPatch(px, w, h, clampedRegion);
            expect(cMap.maskedBoxes).toHaveLength(1);
            // Also call applyMangaPatch with maskedBoxes omitted so it reads raw maskBoxes() containing the inverted box!
            const rawMap = {...cMap, maskedBoxes: undefined, maskedSpans: undefined};
            expect(() => applyMangaPatch(px.slice(), w, clampedRegion, rawMap, new Float32Array(cMap.patch.width * cMap.patch.height * 3).fill(0.5))).not.toThrow();

            // 3) All maskBoxes inverted in applyMangaPatch -> returns early cleanly (boxes.length === 0)
            const allInverted: MangaRegion = {
                text: 'Inv',
                fontSize: 10,
                bbox: {x0: 10, y0: 10, x1: 30, y1: 30},
                sourceBoxes: [{x0: 90, y0: 90, x1: 110, y1: 110}],
            };
            setMangaMaskClamp(allInverted, {x0: 0, y0: 0, x1: 40, y1: 40});
            const invMap = createMangaPatch(px, w, h, allInverted);
            const invPx = px.slice();
            applyMangaPatch(invPx, w, allInverted, {...invMap, maskedBoxes: undefined}, new Float32Array(invMap.patch.width * invMap.patch.height * 3).fill(0.5));
            expect(invPx).toEqual(px);

            // 4) sourceBox extending outside region.bbox ± padding (e.g. left/top/right/bottom beyond bbox±24)
            const wideSrcRegion: MangaRegion = {
                text: 'WideSrc',
                fontSize: 10,
                bbox: {x0: 50, y0: 50, x1: 70, y1: 70},
                sourceBoxes: [{x0: 5, y0: 5, x1: 120, y1: 120}],
            };
            const wideMap = createMangaPatch(px, w, h, wideSrcRegion);
            expect(wideMap.left).toBeLessThanOrEqual(3);
            expect(wideMap.top).toBeLessThanOrEqual(3);
            expect(wideMap.left + wideMap.sourceWidth).toBeGreaterThanOrEqual(122);
            expect(wideMap.top + wideMap.sourceHeight).toBeGreaterThanOrEqual(122);
            const outPx = px.slice();
            const fullOne = new Float32Array(wideMap.patch.width * wideMap.patch.height * 3).fill(1);
            applyMangaPatch(outPx, w, wideSrcRegion, wideMap, fullOne);
            // Pixel at (5, 5) must be cleanly written to bright white (NOT 0 black from negative index!)
            expect(outPx[(5 * w + 5) * 4]).toBeGreaterThan(100);
        });
    });

    describe('Bug #3: strokeRepair colSeed white #FFFFFF sentinel collision', () => {
        it('detects top-white #FFFFFF to bottom-tinted/gray transition instead of smearing flat', () => {
            const w = 80, h = 60;
            const px = makeCanvas(w, h, 255, 255, 255, 255);
            // Top half pure opaque white #FFFFFF (packed === 0xffffffff), bottom half tinted #FFFFBE (ΔB=65, |Δlum|<=10)
            fillRect(px, w, 0, 30, w, h, 255, 255, 190, 255);
            // Draw dark ink across both halves
            fillRect(px, w, 20, 14, 60, 17, 20, 20, 20, 255);
            fillRect(px, w, 20, 42, 60, 45, 20, 20, 20, 255);

            const res = runStrokeRepair(px, w, h, [{bbox: {x0: 10, y0: 10, x1: 70, y1: 50}}]);
            // Top white ink should recover pure white (~255,255,255), bottom tinted ink should recover warm yellow (~255,255,190)!
            // With the old 0xffffffff sentinel bug, colFlat was forced to 1 and smeared both halves into one averaged color!
            expect(px[(15 * w + 30) * 4 + 2]).toBeGreaterThanOrEqual(245);
            expect(px[(43 * w + 30) * 4 + 2]).toBeLessThanOrEqual(205);
            expect(res.stats.bfsColumns).toBeGreaterThan(0);
            expect(res.stats.fastSnapColumns).toBe(0);

            // Also test light-ink path (!inkIsDark) where dark-to-less-dark or white-leading column shouldn't collide
            const lightPx = makeCanvas(w, h, 255, 255, 255, 255);
            // Make box mostly dark (so inkIsDark=false? Wait: light ink on dark bg has inkIsDark=false;
            // make a light-ink scenario where top background is #FFFFFF? No, bgLumCeil allows lum<=255 when solidContrastingOuterLum is high,
            // or dark bg #101010 with #282828 gradient where first pixel hits colDiffFlag=0->1->2)
            fillRect(lightPx, w, 0, 0, w, 30, 30, 30, 30, 255);
            fillRect(lightPx, w, 0, 30, w, h, 30, 30, 50, 255);
            for (let gx = 20; gx < 60; gx += 6) {
                fillRect(lightPx, w, gx, 18, gx + 3, 22, 240, 240, 240, 255);
                fillRect(lightPx, w, gx, 38, gx + 3, 42, 240, 240, 240, 255);
            }
            runStrokeRepair(lightPx, w, h, [{bbox: {x0: 10, y0: 10, x1: 70, y1: 50}}]);
            expect(lightPx[(20 * w + 21) * 4 + 2]).toBeLessThanOrEqual(36);
            expect(lightPx[(40 * w + 21) * 4 + 2]).toBeGreaterThanOrEqual(45);
        });
    });

    describe('Bug #4: deferred neural textured path (zero pre-LaMa mutation, strokeMask gating, external descender BFS)', () => {
        it('does NOT mutate colFlat columns or ruledRow rows pre-LaMa when deferTexturedFill is enabled', async () => {
            const w = 120, h = 80;
            const px = makeCanvas(w, h, 240, 240, 240, 255);
            // Left columns (x=20..39) are flat (colFlat=1), right columns (x=40..119) have a vertical 18-luma split
            // (both halves within 20 of extLum, |topMean - botMean| = 18 > 10 -> colClassFlat=0 -> box classified 'textured'),
            // plus a ruled horizontal line across row y=35
            fillRect(px, w, 40, 0, w, 37, 190, 190, 190, 255);
            fillRect(px, w, 40, 37, w, h, 208, 208, 208, 255);
            // Ruled line across entire width at y=35
            fillRect(px, w, 0, 35, w, 36, 120, 150, 200, 255);
            // Draw segmented dark glyphs in both flat left columns and textured right columns
            for (let gx = 24; gx < 96; gx += 8) {
                fillRect(px, w, gx, 26, gx + 3, 44, 15, 15, 15, 255);
            }
            const original = px.slice();

            let preLamaSnapshot: Uint8ClampedArray | undefined;
            const res = await runUnifiedBackgroundRepair(px, w, h, [{bbox: {x0: 20, y0: 20, x1: 100, y1: 55}}], {
                isOpaquePage: true,
                neuralInpaint: async (curPixels) => {
                    preLamaSnapshot = curPixels.slice();
                    return false; // also verify fallback BFS fills everything cleanly
                },
            });
            expect(preLamaSnapshot).toBeDefined();
            // Before LaMa runs, NOT A SINGLE PIXEL (even on colFlat columns or ruledRow) was mutated!
            expect(preLamaSnapshot).toEqual(original);
            expect(res.stats.neuralFallbackRegions).toBe(1);
            expect(res.pixels[(32 * w + 25) * 4]).toBeGreaterThan(200);
        });

        it('gates applyNeuralCropOutput write-back & feathering strictly to resolveStrokeMask pixels', () => {
            const w = 64, h = 64;
            const px = makeTexturedCanvas(w, h);
            // Set a smooth 180 background patch around the stroke mask so seam feathering is deterministic
            fillRect(px, w, 20, 20, 36, 36, 180, 180, 180, 255);
            const original = px.slice();
            // Crisp unmasked texture everywhere; 6x6 stroke mask at [24..30, 24..30] inside box [16..48, 16..48]
            const smW = 14, smH = 14;
            const strokeMask = new Uint8Array(smW * smH);
            for (let y = 4; y < 10; y += 1) {
                for (let x = 4; x < 10; x += 1) strokeMask[y * smW + x] = 1;
            }
            const maskBox: ImageBox = {x0: 20, y0: 20, x1: 34, y1: 34};
            const mapping = buildNeuralCropMapping(px, w, h, {x0: 16, y0: 16, x1: 48, y1: 48}, {
                padding: 8,
                resolveStrokeMask: () => ({mask: strokeMask, maskBox}),
            })!;
            expect(mapping.strokeEntry).toBeDefined();

            // Model outputs solid [200, 200, 200]
            const out = new Float32Array(mapping.patch.width * mapping.patch.height * 3).fill(200 / 255);
            expect(applyNeuralCropOutput(px, w, h, mapping, out, {featherBorder: 2, featherMaxDiff: 48})).toBe(true);

            // Unmasked pixels inside box [16..48, 16..48] MUST stay bit-exact untouched!
            expect(px[(18 * w + 18) * 4]).toBe(original[(18 * w + 18) * 4]);
            expect(px[(21 * w + 21) * 4]).toBe(original[(21 * w + 21) * 4]);
            expect(px[(40 * w + 40) * 4]).toBe(original[(40 * w + 40) * 4]);
            // Deep masked interior pixel (27, 27) (>2px from unmasked seam) IS exact 200
            expect(px[(27 * w + 27) * 4]).toBe(200);
            // Edge masked pixel (24, 27) (1px from unmasked 180) IS feathered smoothly (0.65*200 + 0.35*180 = 193)
            expect(px[(27 * w + 24) * 4]).toBe(193);

            // Disjoint strokeEntry.maskBox returns true without touching pixels
            const disjointPx = original.slice();
            const disjointMap = buildNeuralCropMapping(disjointPx, w, h, {x0: 10, y0: 10, x1: 20, y1: 20}, {
                padding: 4,
                resolveStrokeMask: () => ({mask: new Uint8Array(4).fill(1), maskBox: {x0: 40, y0: 40, x1: 42, y1: 42}}),
            })!;
            expect(applyNeuralCropOutput(disjointPx, w, h, disjointMap, new Float32Array(disjointMap.patch.width * disjointMap.patch.height * 3).fill(0.5))).toBe(true);
            expect(disjointPx).toEqual(original);

            // Downscaled neural output + strokeEntry + non-finite maskBox rejection
            const bigPx = makeTexturedCanvas(128, 128);
            const smSmall = new Uint8Array(8 * 8).fill(1);
            const bigMap = buildNeuralCropMapping(bigPx, 128, 128, {x0: 10, y0: 10, x1: 118, y1: 118}, {
                padding: 4,
                maxSide: 64,
                align: 64,
                resolveStrokeMask: () => ({mask: smSmall, maskBox: {x0: 50, y0: 50, x1: 58, y1: 58}}),
            })!;
            expect(applyNeuralCropOutput(bigPx, 128, 128, bigMap, new Float32Array(bigMap.patch.width * bigMap.patch.height * 3).fill(0.5))).toBe(true);
            expect(bigPx[(54 * 128 + 54) * 4]).toBe(128);

            // Non-finite maskBox coords safely ignored
            const nanMaskMap = buildNeuralCropMapping(px, w, h, {x0: 10, y0: 10, x1: 20, y1: 20}, {
                resolveStrokeMask: () => ({mask: new Uint8Array(4), maskBox: {x0: Number.NaN, y0: 10, x1: 12, y1: 12}}),
            })!;
            expect(nanMaskMap.strokeEntry).toBeUndefined();
        });

        it('BFS-fills external traced descenders outside pending.box after neuralInpaint succeeds', async () => {
            const w = 140, h = 90;
            const px = makeCanvas(w, h, 200, 200, 200, 255);
            for (let y = 0; y < h; y += 1) {
                const v = 150 + Math.round((y / h) * 80);
                fillRect(px, w, 0, y, w, y + 1, v, v, v, 255);
            }
            // Box [20..120, 20..50]; draw dark ink touching bottom edge AND protruding 5px below box.y1 (y=50..55)!
            fillRect(px, w, 50, 30, 54, 55, 10, 10, 10, 255);
            const res = await runUnifiedBackgroundRepair(px, w, h, [{bbox: {x0: 20, y0: 20, x1: 120, y1: 50}}], {
                isOpaquePage: true,
                neuralInpaint: async (buf, width, _height, box) => {
                    // Simulate LaMa only repairing inside pending.box [20..120, 20..50]
                    fillRect(buf, width, box.x0, box.y0, box.x1, box.y1, 185, 185, 185, 255);
                    return true;
                },
            });
            expect(res.stats.neuralRegions).toBe(1);
            expect(res.stats.neuralFallbackRegions).toBe(0);
            expect(res.stats.descenderPixelsErased).toBeGreaterThan(0);
            expect(res.stats.bfsFallbackPixels).toBeGreaterThan(0);
            // External descender pixel at (52, 53) MUST be erased (not left dark 10)!
            expect(res.pixels[(53 * w + 52) * 4]).toBeGreaterThan(150);

            // Direct unit test of fillPendingExternalStrokeMaskBfs with zero external pixels vs external pixels
            const smallPx = makeCanvas(16, 16, 200, 200, 200, 255);
            const onlyInsideMask = new Uint8Array(16 * 16);
            onlyInsideMask[5 * 16 + 5] = 1;
            expect(fillPendingExternalStrokeMaskBfs(smallPx, 16, {
                box: {x0: 4, y0: 4, x1: 10, y1: 10},
                winX0: 0, winY0: 0, winW: 16, winH: 16, mask: onlyInsideMask,
            })).toEqual({filledPixels: 0, layers: 0});
        });
    });

    describe('Bug #5, #6, #7 & Perf #1/#5: strokeRepair & neuralLama guards and alpha-run fast path', () => {
        it('rejects NaN/Infinity coordinates in strokeRepair & neuralLama and supports maxSide > 512 in snapLamaBucket', () => {
            const px = makeCanvas(32, 32, 240, 240, 240, 255);
            const res = runStrokeRepair(px, 32, 32, [
                {bbox: {x0: Number.NaN, y0: 2, x1: 10, y1: 10}},
                {bbox: {x0: 2, y0: Number.POSITIVE_INFINITY, x1: 10, y1: 10}},
                {bbox: {x0: Number.NEGATIVE_INFINITY, y0: 2, x1: 10, y1: 10}},
            ]);
            expect(res.modifiedBoxes).toEqual([]);

            expect(buildNeuralCropMapping(px, 32, 32, {x0: Number.NaN, y0: 0, x1: 10, y1: 10})).toBeUndefined();
            expect(buildNeuralCropMapping(px, 32, 32, {x0: 0, y0: 0, x1: Number.POSITIVE_INFINITY, y1: 10})).toBeUndefined();
            expect(buildNeuralCropMapping(px, 0, 32, {x0: 0, y0: 0, x1: 10, y1: 10})).toBeUndefined();

            // maxSide > 512 with align=64 snaps up to multiple of 64 (never overflows 512!)
            const wide = makeCanvas(600, 128, 120, 140, 160, 255);
            const bigMap = buildNeuralCropMapping(wide, 600, 128, {x0: 10, y0: 10, x1: 590, y1: 110}, {
                padding: 0,
                maxSide: 640,
                align: 64,
            })!;
            expect(bigMap.contentWidth).toBe(580);
            expect(bigMap.patch.width).toBe(640);
            expect(bigMap.patch.height).toBe(128);
        });

        it('Bug #6: 1px-wide tall box at right/bottom image edge does not read OOB in trimBorderSampleBounds', () => {
            const w = 16, h = 24;
            const px = makeCanvas(w, h, 240, 240, 240, 255);
            // Draw dark ink in the 1px-wide rightmost column touching bottom edge
            for (let y = 10; y < 18; y += 1) setPx(px, w, 15, y, 20, 20, 20, 255);
            const res = runStrokeRepair(px, w, h, [{bbox: {x0: 15, y0: 4, x1: 16, y1: 24}}]);
            expect(res.modifiedBoxes).toHaveLength(1);
            expect(px[(14 * w + 15) * 4]).toBeGreaterThan(200);
        });

        it('Bug #7: reusing a strokeMask larger than box never overflows seedQueue', () => {
            const w = 80, h = 60;
            const px = makeCanvas(w, h, 245, 245, 245, 255);
            // Slight gradient/noise so it skips uniform fast path
            setPx(px, w, 29, 19, 242, 242, 242, 255);
            const maskBox: ImageBox = {x0: 10, y0: 6, x1: 70, y1: 54};
            const mw = maskBox.x1 - maskBox.x0;
            const mh = maskBox.y1 - maskBox.y0;
            const sMask = new Uint8Array(mw * mh);
            // Fill sparse ink across the full strokeMaskBox (including along bLy0/bLx0 OUTSIDE box [30..40, 20..30]!)
            for (let y = 0; y < mh; y += 2) {
                for (let x = 0; x < mw; x += 2) {
                    sMask[y * mw + x] = 1;
                    setPx(px, w, maskBox.x0 + x, maskBox.y0 + y, 20, 20, 20, 255);
                }
            }
            const res = runStrokeRepair(px, w, h, [{
                bbox: {x0: 30, y0: 20, x1: 40, y1: 30},
                strokeMask: sMask,
                strokeMaskBox: maskBox,
            }]);
            expect(res.stats.strokeMaskReusedBoxes).toBe(1);
        });

        it('Perf #1: per-box winProt short-circuits unaffected boxes and fills runs with left/inside/right clips', () => {
            const w = 140, h = 60;
            const px = makeCanvas(w, h, 250, 250, 250, 255);
            // Three protected low-alpha runs on row y=25: left of box2 (x=8..12), inside box2 (x=55..58), right of box2 (x=125..130)
            fillRect(px, w, 8, 25, 12, 27, 10, 20, 30, 50);
            fillRect(px, w, 55, 25, 58, 27, 10, 20, 30, 50);
            fillRect(px, w, 125, 25, 130, 27, 10, 20, 30, 50);
            // Segmented glyph strokes in box2 [40..80, 15..35] and unaffected box3 [90..115, 40..52]
            for (let gx = 46; gx < 74; gx += 7) fillRect(px, w, gx, 18, gx + 3, 24, 20, 20, 20, 255);
            for (let gx = 94; gx < 112; gx += 6) fillRect(px, w, gx, 43, gx + 3, 49, 20, 20, 20, 255);
            const prot = planAlphaProtection(px, w, h, [
                {bbox: {x0: 4, y0: 10, x1: 135, y1: 38}},
            ])!;
            expect(prot).toBeDefined();

            const res = runStrokeRepair(px, w, h, [
                {bbox: {x0: 40, y0: 15, x1: 80, y1: 35}},
                {bbox: {x0: 90, y0: 40, x1: 115, y1: 52}},
            ], {protection: prot});
            expect(res.modifiedBoxes).toHaveLength(2);
            // Protected pixel inside box2 stays untouched
            expect(px[(25 * w + 56) * 4 + 3]).toBe(50);
            // Unaffected box3 ink cleanly repaired
            expect(px[(46 * w + 100) * 4]).toBe(250);
        });
    });

    describe('Bug #10 & Perf #3: imageDenoisingRepair cleanClippedHalo unsafe wall, NaN budget, & empty span row', () => {
        it('does not erase tail of >9px or boundary-touching component via second ring seed', () => {
            const w = 64, h = 48;
            const px = makeCanvas(w, h, 245, 245, 245, 255);
            const box: ImageBox = {x0: 8, y0: 8, x1: 56, y1: 40};
            // Ink inside box
            for (let x = 14; x < 50; x += 2) setPx(px, w, x, 24, 20, 20, 20, 255);
            // Construct an 11-pixel L/U-shaped dark component strictly within 2px outside top edge (y=6..7)
            // that touches the ring at TWO separated seeds: x=20 (y=7) and x=28 (y=7), bridged along y=6 (x=20..28):
            // Total 11 pixels > 9. Old code marked first 9 pixels visited=1, blocking seed at x=28 from seeing >9px -> erased x=28!
            setPx(px, w, 20, 7, 20, 20, 20, 255);
            setPx(px, w, 28, 7, 20, 20, 20, 255);
            for (let x = 20; x <= 28; x += 1) setPx(px, w, x, 6, 20, 20, 20, 255);

            const apply = planNearFlatOpaqueRepair(px, w, h, box, {remaining: 1_000_000}, {
                skipPureFlat: true,
                cleanClippedHalo: true,
            });
            expect(apply).toBeTypeOf('function');
            apply!(px);
            // BOTH ring seeds (20,7) AND (28,7) MUST be preserved!
            expect(px[(7 * w + 20) * 4]).toBe(20);
            expect(px[(7 * w + 28) * 4]).toBe(20);
        });

        it('validates NaN/invalid inputs without poisoning shared budget and guards inliers === 0', () => {
            const px = makeCanvas(64, 48, 240, 240, 240, 255);
            const budget = {remaining: 10_000};

            expect(planNearFlatOpaqueRepair(px, 64, 48, {x0: Number.NaN, y0: 8, x1: 50, y1: 30}, budget)).toBeUndefined();
            expect(planNearFlatOpaqueRepair(px, 64, 48, {x0: 8, y0: 8, x1: 50, y1: 30}, {remaining: Number.NaN})).toBeUndefined();
            expect(planNearFlatOpaqueRepair(new Uint8ClampedArray(16), 64, 48, {x0: 8, y0: 8, x1: 50, y1: 30}, budget)).toBeUndefined();
            expect(planNoisyGradientRepair(px, 64, Number.NaN, 0, 20, 16, budget)).toBeUndefined();
            expect(planNoisyGradientRepair(px, 64, 0, 0, 20, 16, {remaining: Number.NaN})).toBeUndefined();
            expect(planNoisyGradientRepair(px, 64, 0, 40, 20, 16, budget)).toBeUndefined();
            expect(planNoisyGradientRepair(px, 64, -1, 0, 20, 16, budget)).toBeUndefined();
            // Shared budget must remain intact (10_000, NOT NaN!)
            expect(budget.remaining).toBe(10_000);

            // Trigger inliers === 0 with 3-color ring (red/green/blue -> median [0,0,0], every pixel dev=255 > 10)
            const rgbRing = makeCanvas(40, 40, 0, 0, 0, 255);
            const colors: Array<[number, number, number]> = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
            let idx = 0;
            for (let x = 7; x <= 32; x += 1) {
                const c1 = colors[idx++ % 3];
                const c2 = colors[idx++ % 3];
                setPx(rgbRing, 40, x, 7, c1[0], c1[1], c1[2]);
                setPx(rgbRing, 40, x, 32, c2[0], c2[1], c2[2]);
            }
            for (let y = 8; y < 32; y += 1) {
                const c1 = colors[idx++ % 3];
                const c2 = colors[idx++ % 3];
                setPx(rgbRing, 40, 7, y, c1[0], c1[1], c1[2]);
                setPx(rgbRing, 40, 32, y, c2[0], c2[1], c2[2]);
            }
            expect(planNearFlatOpaqueRepair(rgbRing, 40, 40, {x0: 8, y0: 8, x1: 32, y1: 32}, {remaining: 100_000}, {
                maxOutlierRatio: 1,
                maxOutlierRun: 1000,
            })).toBeUndefined();
        });

        it('skips empty interior span rows (rx0 >= rx1) and returns [box] when no barrier intrudes in mangaUniformEraseRects', () => {
            const w = 128, h = 96;
            const cleanPx = makeCanvas(w, h, 252, 252, 252, 255);
            const cleanBox: ImageBox = {x0: 28, y0: 36, x1: 96, y1: 56};
            expect(mangaUniformEraseRects(cleanPx, w, h, cleanBox, {x0: 32, y0: 38, x1: 92, y1: 54})).toEqual([cleanBox]);

            const px = makeCanvas(w, h, 252, 252, 252, 255);
            // Draw an external dark horizontal bar spanning across row y=46 (outside sourceBox on the right)
            fillRect(px, w, 28, 46, 120, 47, 10, 10, 10, 255);
            const rects = mangaUniformEraseRects(px, w, h, cleanBox, {x0: 32, y0: 38, x1: 92, y1: 54});
            expect(rects.length).toBeGreaterThan(0);
            expect(rects.every(r => !(r.y0 <= 46 && r.y1 > 46))).toBe(true);
        });
    });

    describe('Bug #11 & Perf #5: pipeline fractional OCR alpha protection & alphaProtection early-break', () => {
        it('protects transparent holes inside fractional OCR boxes and 1..2px dilation zones in non-strict mode', () => {
            const w = 80, h = 60;
            const px = makeCanvas(w, h, 245, 245, 245, 255);
            // Dark ink inside fractional box [12.3..64.7, 14.4..34.8]
            fillRect(px, w, 16, 18, 60, 30, 20, 20, 20, 255);
            // Transparent hole INSIDE box AND 1px outside box (dilation zone)
            setPx(px, w, 30, 22, 11, 22, 33, 60);
            setPx(px, w, 11, 22, 44, 55, 66, 60);

            const res = runUnifiedBackgroundRepairSync(px, w, h, [
                {bbox: {x0: 12.3, y0: 14.4, x1: 64.7, y1: 34.8}},
                // Also include non-finite, empty, and edge-touching boxes to exercise resolveProtectionBoxes guards
                {bbox: {x0: Number.NaN, y0: 0, x1: 10, y1: 10}},
                {bbox: {x0: 10, y0: 10, x1: 10, y1: 20}},
                {bbox: {x0: 0, y0: 0, x1: w, y1: h}},
            ]);
            expect(res.pixels[(22 * w + 30) * 4 + 3]).toBe(60);
            expect(res.pixels[(22 * w + 11) * 4 + 3]).toBe(60);

            // Strict mode (pad === 0) with opaque canvas passes cleanly
            const opaque = makeCanvas(40, 40, 250, 250, 250, 255);
            fillRect(opaque, 40, 12, 12, 28, 24, 20, 20, 20, 255);
            const strictRes = runUnifiedBackgroundRepairSync(opaque, 40, 40, [
                {bbox: {x0: 10.2, y0: 10.4, x1: 30.6, y1: 28.8}},
            ], {requireConfirmedTransparency: true});
            expect(strictRes.modifiedBoxes).toHaveLength(1);
        });

        it('early-breaks on sorted trusted rectangles and still scans unsorted untrusted rectangles', () => {
            const w = 64, h = 64;
            const px = makeCanvas(w, h, 255, 255, 255, 255);
            setPx(px, w, 20, 50, 0, 0, 0, 40);
            const prot = planAlphaProtection(px, w, h, [{bbox: {x0: 10, y0: 40, x1: 40, y1: 60}}])!;
            expect(prot).toBeDefined();
            // Trusted sorted early-break when hole.y0 (50) >= box.y1 + border (20)
            expect(regionTouchesAlphaProtection(prot, [{x0: 10, y0: 5, x1: 30, y1: 20}], 0)).toBe(false);
            expect(clearAlphaProtectedRects(prot, {x0: 10, y0: 5, x1: 30, y1: 20})).toEqual([{x0: 10, y0: 5, x1: 30, y1: 20}]);

            // Untrusted unsorted rectangles: hole at y=50 comes before hole at y=10 -> must NOT break early
            const untrusted: AlphaProtection = {
                runs: prot.runs,
                rowStarts: prot.rowStarts,
                rectangles: [{x0: 20, y0: 50, x1: 25, y1: 55}, {x0: 15, y0: 10, x1: 20, y1: 15}],
            };
            expect(regionTouchesAlphaProtection(untrusted, [{x0: 10, y0: 5, x1: 30, y1: 20}], 0)).toBe(true);
            expect(clearAlphaProtectedRects(untrusted, {x0: 10, y0: 5, x1: 30, y1: 20}).length).toBeGreaterThan(1);

            // Same for mangaAlphaClearRects with trusted sorted plan vs untrusted unsorted plan
            const mProt = planMangaAlphaProtection(px, w, h, [{text: 'x', fontSize: 10, bbox: {x0: 12, y0: 42, x1: 38, y1: 58}}])!;
            expect(mangaAlphaClearRects(mProt, {x0: 10, y0: 5, x1: 30, y1: 20})).toEqual([{x0: 10, y0: 5, x1: 30, y1: 20}]);
            expect(mangaAlphaClearRects(untrusted, {x0: 10, y0: 5, x1: 30, y1: 20}).length).toBeGreaterThan(1);
        });
    });

    describe('Perf #6: imageMatteRepair zero-alloc 4-ray prefilter & observeImageMattePalette', () => {
        it('rejects cleanly on each of the 4 rays, handles multi-candidate scratchLabels reuse, and covers observeImageMattePalette', () => {
            const w = 48, h = 48;
            // 1) Left ray empty (box at x0=0) -> rejects on ray 1
            const base = makeCanvas(w, h, 240, 240, 240, 255);
            expect(observeImageMatteGeometry(base, w, h, {x0: 0, y0: 10, x1: 20, y1: 20})).toBeUndefined();

            // 2) Reject on right ray (left ray white 240, right ray red)
            const r2 = makeCanvas(w, h, 240, 240, 240, 255);
            fillRect(r2, w, 30, 0, w, h, 200, 10, 10, 255);
            expect(observeImageMatteGeometry(r2, w, h, {x0: 10, y0: 14, x1: 30, y1: 26})).toBeUndefined();

            // 3) Reject on top ray (left & right white 240, top ray blue)
            const r3 = makeCanvas(w, h, 240, 240, 240, 255);
            fillRect(r3, w, 0, 0, w, 14, 10, 10, 200, 255);
            expect(observeImageMatteGeometry(r3, w, h, {x0: 12, y0: 14, x1: 32, y1: 26})).toBeUndefined();

            // 4) Reject on bottom ray (left, right, top white 240, bottom ray green)
            const r4 = makeCanvas(w, h, 240, 240, 240, 255);
            fillRect(r4, w, 0, 26, w, h, 10, 200, 10, 255);
            expect(observeImageMatteGeometry(r4, w, h, {x0: 12, y0: 14, x1: 32, y1: 26})).toBeUndefined();

            // 5) Two candidate colors appear on all 4 rays: first candidate fails observeMoat (only outside box),
            //    second candidate succeeds -> exercises scratchLabels reuse!
            const twoCand = makeCanvas(w, h, 240, 240, 240, 255);
            // Draw outer border ring of color [180, 180, 180] at distance 5 from box [14..34, 14..34]
            fillRect(twoCand, w, 0, 0, w, 10, 180, 180, 180, 255);
            fillRect(twoCand, w, 0, 38, w, h, 180, 180, 180, 255);
            fillRect(twoCand, w, 0, 0, 10, h, 180, 180, 180, 255);
            fillRect(twoCand, w, 38, 0, w, h, 180, 180, 180, 255);
            // Put dark ink inside box so candidate [240,240,240] succeeds
            fillRect(twoCand, w, 18, 18, 30, 30, 20, 20, 20, 255);
            // Make pixel immediately left of box (13, 23) gray [180,180,180]? Wait: put [180,180,180] at outer edge of all 4 rays
            // and reverse order so [180,180,180] is tested first? No, ray 1 scans from x0-1 outward:
            // x0-1 is 13 (color 240), x0-5 is 9 (color 180). So 240 is candidate 0 (succeeds) and 180 is candidate 1 (fails).
            // To make candidate 0 FAIL and candidate 1 SUCCEED, put a 1px stray gray pixel? No, simpler: make candidate 0 fail AND candidate 1 fail,
            // so scratchLabels is created on candidate 0 and reused on candidate 1!
            const bothFail = twoCand.slice();
            fillRect(bothFail, w, 14, 14, 34, 34, 20, 20, 20, 255); // no background pixel inside box -> both fail!
            expect(observeImageMatteGeometry(bothFail, w, h, {x0: 14, y0: 14, x1: 34, y1: 34})).toBeUndefined();

            // 6) observeImageMattePalette: invalid budget, non-opaque bg, missing observation, and valid opaque palette
            const validMatte = makeCanvas(w, h, 240, 240, 240, 255);
            fillRect(validMatte, w, 18, 18, 30, 30, 20, 30, 40, 255);
            const box: ImageBox = {x0: 14, y0: 14, x1: 34, y1: 34};
            expect(observeImageMattePalette(validMatte, w, h, box, {remaining: -1})).toBeUndefined();
            expect(observeImageMattePalette(validMatte, w, h, box, {remaining: Number.NaN})).toBeUndefined();
            expect(observeImageMattePalette(validMatte, w, h, box, null as unknown as {remaining: number})).toBeUndefined();
            expect(observeImageMattePalette(bothFail, w, h, box, {remaining: 1000})).toBeUndefined();
            const semiMatte = makeCanvas(w, h, 240, 240, 240, 180);
            fillRect(semiMatte, w, 18, 18, 30, 30, 20, 30, 40, 255);
            expect(observeImageMattePalette(semiMatte, w, h, box, {remaining: 1000})).toBeUndefined();
            const palette = observeImageMattePalette(validMatte, w, h, box, {remaining: 10_000});
            expect(palette).toBeDefined();
            expect(palette!.background).toEqual([240, 240, 240, 255]);
            expect(palette!.ink).toEqual([20, 30, 40, 255]);
            expect(planImageMatteCandidate(validMatte, w, h, box, {remaining: 10_000})).toBeDefined();

            // Transparent background (alpha=0) with hidden non-zero RGB exercises channelCandidates when observed > high=0
            const hiddenRgbMatte = makeCanvas(w, h, 100, 120, 140, 0);
            fillRect(hiddenRgbMatte, w, 18, 18, 30, 30, 20, 30, 40, 255);
            expect(planImageMatteCandidate(hiddenRgbMatte, w, h, box, {remaining: 10_000})).toBeDefined();
        });
    });
});
