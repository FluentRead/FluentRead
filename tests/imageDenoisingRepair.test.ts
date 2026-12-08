import {describe, expect, it} from 'vitest';
import {
    IMAGE_DENOISING_REPAIR_BUDGET,
    planNearFlatOpaqueRepair,
    planNoisyGradientRepair,
    repairOpaqueClusterDenoised,
    repairOpaqueRectTransfinite,
} from '@/src/features/image-translation/services/imageDenoisingRepair';
import {inpaintTextRegions} from '@/src/features/image-translation/services/inpainting';

function fillSolid(width: number, height: number, rgba: [number, number, number, number]): Uint8ClampedArray {
    const out = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < out.length; i += 4) out.set(rgba, i);
    return out;
}

function setPixel(pixels: Uint8ClampedArray, width: number, x: number, y: number, rgba: [number, number, number, number]): void {
    pixels.set(rgba, (y * width + x) * 4);
}

function getPixel(pixels: Uint8ClampedArray, width: number, x: number, y: number): [number, number, number, number] {
    const o = (y * width + x) * 4;
    return [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]];
}

function makeJpegCard(width = 64, height = 40, base: [number, number, number] = [242, 244, 240]): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const n = ((x * 5 + y * 3) % 5) - 2;
            setPixel(pixels, width, x, y, [
                Math.min(255, Math.max(0, base[0] + n)),
                Math.min(255, Math.max(0, base[1] + n)),
                Math.min(255, Math.max(0, base[2] + n)),
                255,
            ]);
        }
    }
    // 框内写深色文字墨迹
    for (let y = Math.min(14, height - 1); y < Math.min(26, height); y++) {
        for (let x = Math.min(14, width - 1); x < Math.min(50, width); x += 2) {
            setPixel(pixels, width, x, y, [24, 26, 28, 255]);
        }
    }
    return pixels;
}

describe('imageDenoisingRepair 去噪修补模块', () => {
    describe('planNearFlatOpaqueRepair 容忍孤立离群点的近纯色修补', () => {
        const box = {x0: 8, y0: 8, x1: 56, y1: 32};

        it('修复含四边孤立压缩振铃/残墨点的近纯色卡片，羽化时隔离离群点且不改框外像素', () => {
            const pixels = makeJpegCard();
            // 四边各放 1 个孤立暗色残墨点
            setPixel(pixels, 64, 20, 7, [20, 20, 20, 255]);  // top
            setPixel(pixels, 64, 22, 32, [20, 20, 20, 255]); // bottom
            setPixel(pixels, 64, 7, 18, [20, 20, 20, 255]);  // left
            setPixel(pixels, 64, 56, 19, [20, 20, 20, 255]); // right
            const before = pixels.slice();
            const budget = {remaining: IMAGE_DENOISING_REPAIR_BUDGET};
            const apply = planNearFlatOpaqueRepair(pixels, 64, 40, box, budget);
            expect(apply).toBeTypeOf('function');
            apply!(pixels);

            // 框内墨迹已被干净填平
            expect(getPixel(pixels, 64, 30, 20)[0]).toBeGreaterThanOrEqual(240);
            expect(getPixel(pixels, 64, 30, 20)[3]).toBe(255);
            // 离群暗点正内侧像素不会被拉暗
            expect(getPixel(pixels, 64, 20, 8)[0]).toBeGreaterThanOrEqual(238);
            expect(getPixel(pixels, 64, 22, 31)[0]).toBeGreaterThanOrEqual(238);
            expect(getPixel(pixels, 64, 8, 18)[0]).toBeGreaterThanOrEqual(238);
            expect(getPixel(pixels, 64, 55, 19)[0]).toBeGreaterThanOrEqual(238);
            // 框外像素原封不动
            expect(getPixel(pixels, 64, 20, 7)).toEqual(getPixel(before, 64, 20, 7));
            expect(getPixel(pixels, 64, 7, 18)).toEqual(getPixel(before, 64, 7, 18));
        });

        it('中位数等于 255（纯白通道夹少量微降噪点）时也能正常计算直方图中位数并修补', () => {
            const pixels = fillSolid(64, 40, [255, 255, 255, 255]);
            // 在外周加入少量 252 抖动使 spread >= 1 但中位数仍为 255
            setPixel(pixels, 64, 10, 7, [252, 252, 252, 255]);
            setPixel(pixels, 64, 15, 32, [253, 253, 253, 255]);
            for (let x = 14; x < 40; x++) setPixel(pixels, 64, x, 20, [10, 10, 10, 255]);
            const apply = planNearFlatOpaqueRepair(pixels, 64, 40, box, {remaining: IMAGE_DENOISING_REPAIR_BUDGET});
            expect(apply).toBeTypeOf('function');
            apply!(pixels);
            expect(getPixel(pixels, 64, 20, 20)).toEqual([255, 255, 255, 255]);
        });

        it('拒绝越界、尺寸过小、面积超限、预算不足以及任一边含透明像素的框', () => {
            const pixels = makeJpegCard();
            const budget = () => ({remaining: IMAGE_DENOISING_REPAIR_BUDGET});
            expect(planNearFlatOpaqueRepair(pixels, 64, 40, {x0: 0, y0: 8, x1: 56, y1: 32}, budget())).toBeUndefined();
            expect(planNearFlatOpaqueRepair(pixels, 64, 40, {x0: 8, y0: 0, x1: 56, y1: 32}, budget())).toBeUndefined();
            expect(planNearFlatOpaqueRepair(pixels, 64, 40, {x0: 8, y0: 8, x1: 64, y1: 32}, budget())).toBeUndefined();
            expect(planNearFlatOpaqueRepair(pixels, 64, 40, {x0: 8, y0: 8, x1: 56, y1: 40}, budget())).toBeUndefined();
            expect(planNearFlatOpaqueRepair(pixels, 64, 40, {x0: 8, y0: 8, x1: 14, y1: 32}, budget())).toBeUndefined();
            expect(planNearFlatOpaqueRepair(pixels, 64, 40, {x0: 8, y0: 8, x1: 56, y1: 14}, budget())).toBeUndefined();
            expect(planNearFlatOpaqueRepair(pixels, 600, 600, {x0: 1, y0: 1, x1: 550, y1: 550}, budget())).toBeUndefined();
            expect(planNearFlatOpaqueRepair(pixels, 64, 40, box, {remaining: 10})).toBeUndefined();

            // 四条外沿分别出现半透明像素
            for (const [tx, ty] of [[20, 7], [56, 15], [20, 32], [7, 15]] as const) {
                const copy = makeJpegCard();
                setPixel(copy, 64, tx, ty, [242, 244, 240, 200]);
                expect(planNearFlatOpaqueRepair(copy, 64, 40, box, budget())).toBeUndefined();
            }
        });

        it('拒绝连续离群段、跨左上角首尾拼接离群段以及离散离群占比超标', () => {
            const budget = () => ({remaining: IMAGE_DENOISING_REPAIR_BUDGET});
            // 连续 4 个离群像素超过 maxOutlierRun = 3
            const longRun = makeJpegCard();
            for (let x = 15; x < 19; x++) setPixel(longRun, 64, x, 7, [20, 20, 20, 255]);
            expect(planNearFlatOpaqueRepair(longRun, 64, 40, box, budget())).toBeUndefined();

            // 跨左上角首尾相接：top 开头 2 像素 + left 末尾 2 像素 = 4 > 3
            const wrapRun = makeJpegCard();
            setPixel(wrapRun, 64, 7, 7, [20, 20, 20, 255]);
            setPixel(wrapRun, 64, 8, 7, [20, 20, 20, 255]);
            setPixel(wrapRun, 64, 7, 8, [20, 20, 20, 255]);
            setPixel(wrapRun, 64, 7, 9, [20, 20, 20, 255]);
            expect(planNearFlatOpaqueRepair(wrapRun, 64, 40, box, budget())).toBeUndefined();

            // 离散单点离群占比超标（超过 8%）
            const scattered = makeJpegCard();
            for (let x = 8; x < 56; x += 3) setPixel(scattered, 64, x, 7, [20, 20, 20, 255]);
            expect(planNearFlatOpaqueRepair(scattered, 64, 40, box, budget())).toBeUndefined();
        });

        it('拒绝纯色零噪声、宽色差、高方差、单边有效内点不足、对边梯度、内部透明与无墨迹区域', () => {
            const budget = () => ({remaining: IMAGE_DENOISING_REPAIR_BUDGET});
            // 纯色 spread === 0
            const pure = fillSolid(64, 40, [240, 240, 240, 255]);
            setPixel(pure, 64, 20, 20, [10, 10, 10, 255]);
            expect(planNearFlatOpaqueRepair(pure, 64, 40, box, budget())).toBeUndefined();

            // 宽色差（两个内点均满足 dev <= 10，但 spread = 248 - 232 = 16 > 14）
            const wideSpread = makeJpegCard(64, 40, [240, 240, 240]);
            setPixel(wideSpread, 64, 10, 7, [248, 248, 248, 255]);
            setPixel(wideSpread, 64, 12, 7, [232, 232, 232, 255]);
            expect(planNearFlatOpaqueRepair(wideSpread, 64, 40, box, budget())).toBeUndefined();

            // 高方差（全部内点满足 dev <= 10 且 spread = 10 <= 14，但方差 = 25 > 16）
            const highVar = makeJpegCard(64, 40, [243, 243, 243]);
            for (let x = 7; x <= 56; x++) {
                const v = x % 2 === 0 ? 248 : 238;
                setPixel(highVar, 64, x, 7, [v, v, v, 255]);
                setPixel(highVar, 64, x, 32, [v, v, v, 255]);
            }
            for (let y = 8; y < 32; y++) {
                const v = y % 2 === 0 ? 248 : 238;
                setPixel(highVar, 64, 7, y, [v, v, v, 255]);
                setPixel(highVar, 64, 56, y, [v, v, v, 255]);
            }
            setPixel(highVar, 64, 7, 7, [243, 243, 243, 255]);
            expect(planNearFlatOpaqueRepair(highVar, 64, 40, box, budget())).toBeUndefined();

            // 短边有效内点不足（4 边各测一次）
            const wideThin = makeJpegCard(100, 20);
            setPixel(wideThin, 100, 90, 5, [20, 20, 20, 255]);
            setPixel(wideThin, 100, 90, 7, [20, 20, 20, 255]);
            expect(planNearFlatOpaqueRepair(wideThin, 100, 20, {x0: 10, y0: 5, x1: 90, y1: 9}, budget(), {minWidth: 1, minHeight: 1})).toBeUndefined();

            const wideThinLeft = makeJpegCard(100, 20);
            setPixel(wideThinLeft, 100, 9, 5, [20, 20, 20, 255]);
            setPixel(wideThinLeft, 100, 9, 7, [20, 20, 20, 255]);
            expect(planNearFlatOpaqueRepair(wideThinLeft, 100, 20, {x0: 10, y0: 5, x1: 90, y1: 9}, budget(), {minWidth: 1, minHeight: 1})).toBeUndefined();

            const tallThinTop = makeJpegCard(20, 100);
            setPixel(tallThinTop, 20, 5, 9, [20, 20, 20, 255]);
            setPixel(tallThinTop, 20, 7, 9, [20, 20, 20, 255]);
            expect(planNearFlatOpaqueRepair(tallThinTop, 20, 100, {x0: 5, y0: 10, x1: 9, y1: 90}, budget(), {minWidth: 1, minHeight: 1})).toBeUndefined();

            const tallThinBottom = makeJpegCard(20, 100);
            setPixel(tallThinBottom, 20, 5, 90, [20, 20, 20, 255]);
            setPixel(tallThinBottom, 20, 7, 90, [20, 20, 20, 255]);
            expect(planNearFlatOpaqueRepair(tallThinBottom, 20, 100, {x0: 5, y0: 10, x1: 9, y1: 90}, budget(), {minWidth: 1, minHeight: 1})).toBeUndefined();

            // 上下对边梯度 > 6 与左右对边梯度 > 6
            const gradTB = makeJpegCard();
            for (let x = 7; x <= 56; x++) {
                setPixel(gradTB, 64, x, 7, [238, 238, 238, 255]);
                setPixel(gradTB, 64, x, 32, [246, 246, 246, 255]);
            }
            expect(planNearFlatOpaqueRepair(gradTB, 64, 40, box, budget())).toBeUndefined();

            const gradLR = makeJpegCard();
            for (let y = 8; y < 32; y++) {
                setPixel(gradLR, 64, 7, y, [238, 238, 238, 255]);
                setPixel(gradLR, 64, 56, y, [246, 246, 246, 255]);
            }
            expect(planNearFlatOpaqueRepair(gradLR, 64, 40, box, budget())).toBeUndefined();

            // 内部透明像素
            const innerAlpha = makeJpegCard();
            setPixel(innerAlpha, 64, 20, 20, [242, 244, 240, 128]);
            expect(planNearFlatOpaqueRepair(innerAlpha, 64, 40, box, budget())).toBeUndefined();

            // 内部无真实墨迹
            const noInk = new Uint8ClampedArray(64 * 40 * 4);
            for (let y = 0; y < 40; y++) {
                for (let x = 0; x < 64; x++) {
                    const n = ((x + y) % 3) - 1;
                    setPixel(noInk, 64, x, y, [242 + n, 244 + n, 240 + n, 255]);
                }
            }
            expect(planNearFlatOpaqueRepair(noInk, 64, 40, box, budget())).toBeUndefined();
        });
    });

    describe('planNoisyGradientRepair 压缩平滑渐变修补', () => {
        function makeNoisyGradient(width = 80, height = 40): Uint8ClampedArray {
            const pixels = new Uint8ClampedArray(width * height * 4);
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const n = ((x * 7 + y * 5) % 5) - 2;
                    const r = Math.min(255, Math.max(0, Math.round(40 + (x / (width - 1)) * 160 + n)));
                    const g = Math.min(255, Math.max(0, Math.round(90 + (y / (height - 1)) * 90 - n)));
                    const b = Math.min(255, Math.max(0, Math.round(190 - (x / (width - 1)) * 80 + n)));
                    setPixel(pixels, width, x, y, [r, g, b, 255]);
                }
            }
            return pixels;
        }

        it('对 JPEG 压缩的二维平滑渐变拟合四角双线性曲面并干净擦除内部文字', () => {
            const pixels = makeNoisyGradient();
            for (let y = 10; y < 28; y++) {
                for (let x = 16; x < 64; x += 2) setPixel(pixels, 80, x, y, [255, 255, 255, 255]);
            }
            const apply = planNoisyGradientRepair(pixels, 80, 8, 6, 64, 28, {remaining: IMAGE_DENOISING_REPAIR_BUDGET});
            expect(apply).toBeTypeOf('function');
            apply!(pixels);
            // 验证中心点接近真实渐变值，无白色文字残留
            const [r, g, b, a] = getPixel(pixels, 80, 40, 20);
            expect(Math.abs(r - (40 + (40 / 79) * 160))).toBeLessThanOrEqual(3);
            expect(Math.abs(g - (90 + (20 / 39) * 90))).toBeLessThanOrEqual(3);
            expect(Math.abs(b - (190 - (40 / 79) * 80))).toBeLessThanOrEqual(3);
            expect(a).toBe(255);
        });

        it('拒绝小框、大面积、预算不足、四边或内部透明、纯色、大残差、坏点超标、高均方误差和边缘硬阶跃', () => {
            const budget = () => ({remaining: IMAGE_DENOISING_REPAIR_BUDGET});
            const base = makeNoisyGradient();
            expect(planNoisyGradientRepair(base, 80, 8, 6, 16, 28, budget())).toBeUndefined();
            expect(planNoisyGradientRepair(base, 80, 8, 6, 64, 12, budget())).toBeUndefined();
            expect(planNoisyGradientRepair(base, 600, 0, 0, 520, 520, budget())).toBeUndefined();
            expect(planNoisyGradientRepair(base, 80, 8, 6, 64, 28, {remaining: 10})).toBeUndefined();

            // 四边透明与内部透明
            for (const [tx, ty] of [[20, 6], [20, 33], [8, 16], [71, 16], [30, 18]] as const) {
                const copy = makeNoisyGradient();
                setPixel(copy, 80, tx, ty, [100, 100, 100, 128]);
                expect(planNoisyGradientRepair(copy, 80, 8, 6, 64, 28, budget())).toBeUndefined();
            }

            // 纯色 maxSpan < 4
            const flat = fillSolid(80, 40, [180, 180, 180, 255]);
            expect(planNoisyGradientRepair(flat, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            // 四边单点超 16 残差（使用零均值正负成对扰动，避免先被四角拟合一致性拒绝，确保直达逐像素残差门禁）
            for (const [bx1, by1, bx2, by2] of [
                [30, 6, 31, 6],
                [30, 33, 31, 33],
                [8, 18, 8, 19],
                [71, 18, 71, 19],
            ] as const) {
                const copy = makeNoisyGradient();
                const [r1, g1, b1] = getPixel(copy, 80, bx1, by1);
                const [r2, g2, b2] = getPixel(copy, 80, bx2, by2);
                setPixel(copy, 80, bx1, by1, [Math.min(255, r1 + 40), g1, b1, 255]);
                setPixel(copy, 80, bx2, by2, [Math.max(0, r2 - 40), g2, b2, 255]);
                expect(planNoisyGradientRepair(copy, 80, 8, 6, 64, 28, budget())).toBeUndefined();
            }

            // 坏点比例 > 8%（左右边各偏移 +11，不影响上下边拟合，偏差介于 8..16）
            const tooManyBad = makeNoisyGradient();
            for (let y = 8; y < 30; y++) {
                const [rl, gl, bl] = getPixel(tooManyBad, 80, 8, y);
                setPixel(tooManyBad, 80, 8, y, [Math.min(255, rl + 11), gl, bl, 255]);
                const [rr, gr, br] = getPixel(tooManyBad, 80, 71, y);
                setPixel(tooManyBad, 80, 71, y, [Math.min(255, rr + 11), gr, br, 255]);
            }
            expect(planNoisyGradientRepair(tooManyBad, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            // 整体均方误差 > 20.25（所有四边交替 ±7，badPixels = 0 但 MSE ≈ 49 > 20.25）
            const highMse = new Uint8ClampedArray(80 * 40 * 4);
            for (let y = 0; y < 40; y++) {
                for (let x = 0; x < 80; x++) {
                    const wave = (x + y) % 2 === 0 ? 7 : -7;
                    const r = Math.round(40 + (x / 79) * 160 + wave);
                    const g = Math.round(90 + (y / 39) * 90 + wave);
                    const b = Math.round(190 - (x / 79) * 80 + wave);
                    setPixel(highMse, 80, x, y, [r, g, b, 255]);
                }
            }
            expect(planNoisyGradientRepair(highMse, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            // 边缘高频锯齿（badPixels = 10 <= 8% 且 MSE ≈ 2.67 <= 20.25，但产生 9 处相邻跳变 > 20，超过 4% 步长门禁）
            const steppy = new Uint8ClampedArray(80 * 40 * 4);
            for (let y = 0; y < 40; y++) {
                for (let x = 0; x < 80; x++) {
                    const baseR = Math.round(40 + (x / 79) * 160);
                    const baseG = Math.round(90 + (y / 39) * 90);
                    const baseB = Math.round(190 - (x / 79) * 80);
                    const saw = y === 6 && x >= 12 && x < 22 ? (x % 2 === 0 ? 12 : -12) : 0;
                    setPixel(steppy, 80, x, y, [baseR + saw, baseG, baseB, 255]);
                }
            }
            expect(planNoisyGradientRepair(steppy, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            // 四角不收敛（顶/底与左/右拟合端点相差 > 3.5）：分别触发左上、左下、右上、右下四角拒绝
            const cornerL0 = makeNoisyGradient();
            for (let y = 6; y < 34; y++) setPixel(cornerL0, 80, 8, y, [180, 120, 120, 255]);
            expect(planNoisyGradientRepair(cornerL0, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            const cornerL1 = makeNoisyGradient();
            for (let y = 6; y < 34; y++) {
                const v = (y - 6) / 27;
                const [r, g, b] = getPixel(cornerL1, 80, 8, y);
                setPixel(cornerL1, 80, 8, y, [Math.min(255, Math.round(r + v * 20)), g, b, 255]);
            }
            expect(planNoisyGradientRepair(cornerL1, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            const cornerR0 = makeNoisyGradient();
            for (let y = 6; y < 34; y++) {
                const v = 1 - (y - 6) / 27;
                const [r, g, b] = getPixel(cornerR0, 80, 71, y);
                setPixel(cornerR0, 80, 71, y, [Math.max(0, Math.round(r - v * 20)), g, b, 255]);
            }
            expect(planNoisyGradientRepair(cornerR0, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            const cornerR1 = makeNoisyGradient();
            for (let y = 6; y < 34; y++) {
                const v = (y - 6) / 27;
                const [r, g, b] = getPixel(cornerR1, 80, 71, y);
                setPixel(cornerR1, 80, 71, y, [Math.max(0, Math.round(r - v * 20)), g, b, 255]);
            }
            expect(planNoisyGradientRepair(cornerR1, 80, 8, 6, 64, 28, budget())).toBeUndefined();

            // requireInk=true：空白渐变被拒绝，写入真实文字后放行
            const blankGrad = makeNoisyGradient();
            expect(planNoisyGradientRepair(blankGrad, 80, 8, 6, 64, 28, budget(), {requireInk: true})).toBeUndefined();
            setPixel(blankGrad, 80, 40, 20, [255, 255, 255, 255]);
            expect(planNoisyGradientRepair(blankGrad, 80, 8, 6, 64, 28, budget(), {requireInk: true})).toBeTypeOf('function');
        });
    });

    describe('repairOpaqueRectTransfinite 与 repairOpaqueClusterDenoised 复杂背景修补', () => {
        it('单矩形超限插值：严格左右/上下对称、抑制大框 1px 与 2px 孤立边噪、支持小/大框直写与替换边界行', () => {
            const width = 90, height = 50;
            const pixels = fillSolid(width, height, [255, 255, 255, 255]);
            // 右侧放一个深色下拉图标（远端）
            for (let y = 10; y < 40; y++) setPixel(pixels, width, 81, y, [40, 40, 40, 255]);
            // 顶部放 1px 孤立噪点 + 2px 连续孤立残墨斑 + 一段真实硬边（neighborDiff > 36）
            setPixel(pixels, width, 24, 10, [20, 20, 20, 255]);
            setPixel(pixels, width, 34, 10, [20, 20, 20, 255]);
            setPixel(pixels, width, 35, 10, [20, 20, 20, 255]);
            for (let x = 45; x < 55; x++) setPixel(pixels, width, x, 10, [100, 100, 100, 255]);
            // 框内写黑字
            for (let y = 16; y < 34; y++) {
                for (let x = 16; x < 76; x++) setPixel(pixels, width, x, y, [0, 0, 0, 255]);
            }
            repairOpaqueRectTransfinite(pixels, width, 10, 10, 72, 30);
            // 1px 与 2px 孤立噪点均已被 1D 边条抑制，正下方内像素接近纯白
            expect(getPixel(pixels, width, 24, 11)[0]).toBeGreaterThanOrEqual(245);
            expect(getPixel(pixels, width, 34, 11)[0]).toBeGreaterThanOrEqual(245);
            expect(getPixel(pixels, width, 35, 11)[0]).toBeGreaterThanOrEqual(245);
            // 紧支集权重 + 2 轮抛光阻止远端右侧图标向中心 (40, 25) 渗色
            expect(getPixel(pixels, width, 40, 25)).toEqual([255, 255, 255, 255]);

            // 支持 boundaryRows.top / bottom 覆盖与小尺寸 (<18) 跳过边条去噪
            const small = fillSolid(20, 16, [200, 180, 160, 255]);
            const topRow = new Uint8ClampedArray(12 * 4);
            const bottomRow = new Uint8ClampedArray(12 * 4);
            for (let i = 0; i < 12; i++) {
                topRow.set([100, 120, 140, 255], i * 4);
                bottomRow.set([100, 120, 140, 255], i * 4);
            }
            repairOpaqueRectTransfinite(small, 20, 4, 2, 12, 10, {top: topRow, bottom: bottomRow});
            expect(getPixel(small, 20, 10, 7)[0]).toBeLessThan(160);

            // 极窄内部（innerW < 4）直接回写分支（usePolish === false）
            const tiny = fillSolid(10, 10, [180, 190, 200, 255]);
            setPixel(tiny, 10, 4, 4, [0, 0, 0, 255]);
            repairOpaqueRectTransfinite(tiny, 10, 2, 2, 5, 6);
            expect(getPixel(tiny, 10, 4, 4)).toEqual([180, 190, 200, 255]);
        });

        it('多框/贴边不透明簇去噪扩散：覆盖四边贴边、外沿去噪、覆盖边界行与大簇 3 轮分支', () => {
            // 1. 22x22 贴左/顶/右/底边的多形状簇 + 孤立边噪 + 真实硬边 + boundaryRows
            const w = 22, h = 22;
            const pixels = fillSolid(w, h, [230, 230, 230, 255]);
            // 顶部：1px 孤立暗噪点 + 真实色变（neighborDiff > 36） + 温和抖动（diffA < 60）
            setPixel(pixels, w, 10, 0, [10, 10, 10, 255]);
            setPixel(pixels, w, 14, 0, [220, 220, 220, 255]);
            for (let x = 16; x < w; x++) setPixel(pixels, w, x, 0, [120, 120, 120, 255]);
            const mask = new Uint8Array(w * h);
            const queue = new Uint32Array(w * h);
            let tail = 0;
            // 标记内部区域及贴近四边的单个蒙版点，覆盖 x===0 / x===maxX / y===0 / y===maxY
            for (let y = 2; y < h - 2; y++) {
                for (let x = 2; x < w - 2; x++) mask[y * w + x] = 1;
            }
            mask[0 * w + 5] = 1;       // y === 0
            mask[(h - 1) * w + 5] = 1; // y === maxY
            mask[5 * w + 0] = 1;       // x === 0
            mask[5 * w + (w - 1)] = 1; // x === maxX
            // 初始化边界队列
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const idx = y * w + x;
                    if (mask[idx] !== 1) continue;
                    let touches = false;
                    for (let dy = -1; dy <= 1 && !touches; dy++) {
                        for (let dx = -1; dx <= 1 && !touches; dx++) {
                            const ny = y + dy, nx = x + dx;
                            if (ny >= 0 && ny < h && nx >= 0 && nx < w && mask[ny * w + nx] === 0) touches = true;
                        }
                    }
                    if (touches) { mask[idx] = 2; queue[tail++] = idx; }
                }
            }
            const bottomOverride = new Uint8ClampedArray(w * 4);
            for (let x = 0; x < w; x++) bottomOverride.set([230, 230, 230, 255], x * 4);
            repairOpaqueClusterDenoised(pixels, w, 0, 0, w, h, mask, queue, tail, {bottom: bottomOverride});
            expect(getPixel(pixels, w, 10, 2)[0]).toBeGreaterThanOrEqual(210);
            expect(getPixel(pixels, w, 10, 0)).toEqual([10, 10, 10, 255]); // 框外像素未被修改

            // 2. 小尺寸 (<18) + top 覆盖行
            const sw = 10, sh = 10;
            const smallPx = fillSolid(sw, sh, [210, 210, 210, 255]);
            const sMask = new Uint8Array(sw * sh);
            const sQueue = new Uint32Array(sw * sh);
            let sTail = 0;
            for (let y = 2; y < 8; y++) {
                for (let x = 2; x < 8; x++) {
                    const idx = y * sw + x;
                    sMask[idx] = (x === 2 || x === 7 || y === 2 || y === 7) ? 2 : 1;
                    if (sMask[idx] === 2) sQueue[sTail++] = idx;
                }
            }
            const topOverride = new Uint8ClampedArray(sw * 4);
            for (let x = 0; x < sw; x++) topOverride.set([210, 210, 210, 255], x * 4);
            repairOpaqueClusterDenoised(smallPx, sw, 0, 0, sw, sh, sMask, sQueue, sTail, {top: topOverride});
            expect(getPixel(smallPx, sw, 5, 5)).toEqual([210, 210, 210, 255]);

            // 3. 大簇（tail > 32_768 触发 3 轮快速调和迭代）
            const lw = 200, lh = 175;
            const largePx = fillSolid(lw, lh, [200, 200, 200, 255]);
            const lMask = new Uint8Array(lw * lh);
            const lQueue = new Uint32Array(lw * lh);
            let lTail = 0;
            for (let y = 1; y < lh - 1; y++) {
                for (let x = 1; x < lw - 1; x++) {
                    const idx = y * lw + x;
                    const edge = x === 1 || x === lw - 2 || y === 1 || y === lh - 2;
                    lMask[idx] = edge ? 2 : 1;
                    if (edge) lQueue[lTail++] = idx;
                }
            }
            repairOpaqueClusterDenoised(largePx, lw, 0, 0, lw, lh, lMask, lQueue, lTail);
            expect(getPixel(largePx, lw, 100, 88)).toEqual([200, 200, 200, 255]);
        });

        it('inpaintTextRegions 端到端对 JPEG 近纯色卡片与压缩渐变横幅消除扩散条纹', () => {
            const card = makeJpegCard();
            const out = inpaintTextRegions(card, 64, 40, [{text: 'HELLO', bbox: {x0: 12, y0: 12, x1: 52, y1: 28}}]);
            expect(getPixel(out, 64, 30, 20)[0]).toBeGreaterThanOrEqual(238);
            expect(getPixel(out, 64, 30, 20)[3]).toBe(255);

            // 端到端命中 planNoisyGradientRepair 分支（含 JPEG 抖动的二维渐变横幅）
            const gw = 120, gh = 60;
            const banner = new Uint8ClampedArray(gw * gh * 4);
            for (let y = 0; y < gh; y++) {
                for (let x = 0; x < gw; x++) {
                    const n = ((x * 7 + y * 5) % 5) - 2;
                    setPixel(banner, gw, x, y, [
                        Math.min(255, Math.max(0, Math.round(30 + (x / (gw - 1)) * 180 + n))),
                        Math.min(255, Math.max(0, Math.round(80 + (y / (gh - 1)) * 100 - n))),
                        Math.min(255, Math.max(0, Math.round(200 - (x / (gw - 1)) * 90 + n))),
                        255,
                    ]);
                }
            }
            for (let y = 20; y < 40; y++) {
                for (let x = 24; x < 96; x += 2) setPixel(banner, gw, x, y, [255, 255, 255, 255]);
            }
            const bannerOut = inpaintTextRegions(banner, gw, gh, [{text: 'PROMO', bbox: {x0: 24, y0: 20, x1: 96, y1: 40}}]);
            expect(Math.abs(getPixel(bannerOut, gw, 60, 30)[0] - (30 + (60 / 119) * 180))).toBeLessThanOrEqual(4);
        });

        it('贴边蒙版块在 BFS 阶段从边界像素向内部未扩散像素扩张', () => {
            const w = 10, h = 10;
            const px = fillSolid(w, h, [210, 210, 210, 255]);
            const mask = new Uint8Array(w * h);
            const queue = new Uint32Array(w * h);
            // 顶部 3x2 贴边区域：左边界 (0,0) 邻接已知像素 (0,2)，向右上方内部 (1,0)/(2,0) 扩张
            mask[0 * w + 1] = 2; // border seed at y === 0
            queue[0] = 0 * w + 1;
            mask[0 * w + 2] = 1; // border mask=1 neighbor expanded from border seed
            mask[1 * w + 2] = 1;
            repairOpaqueClusterDenoised(px, w, 0, 0, w, h, mask, queue, 1);
            expect(getPixel(px, w, 2, 0)).toEqual([210, 210, 210, 255]);

            // 中心单点种子向 8 邻域全方向扩张（覆盖全部 8 个内部邻接分支）
            const cMask = new Uint8Array(w * h);
            const cQueue = new Uint32Array(w * h);
            for (let y = 3; y <= 7; y++) for (let x = 3; x <= 7; x++) cMask[y * w + x] = 1;
            // (4,4) 与 (6,6) 留作已知背景，(5,5) 向其余 6 个方向扩张，(4,5) 随后向上/左上方扩张补全全部 8 方向
            cMask[4 * w + 4] = 0;
            cMask[5 * w + 5] = 2;
            cQueue[0] = 5 * w + 5;
            repairOpaqueClusterDenoised(px, w, 0, 0, w, h, cMask, cQueue, 1);
            expect(getPixel(px, w, 5, 5)).toEqual([210, 210, 210, 255]);
        });
    });
});
