import {describe, expect, it} from 'vitest';
import {
    clampMangaMaskBox,
    collectMangaInteriorSpans,
    mangaUniformEraseRects,
    planNearFlatOpaqueRepair,
    planNoisyGradientRepair,
} from '@/src/features/image-translation/inpainting/imageDenoisingRepair';

const TEST_DENOISING_BUDGET = 2_097_152;
import {runUnifiedBackgroundRepairSync} from '@/src/features/image-translation/inpainting/pipeline';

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
            const budget = {remaining: TEST_DENOISING_BUDGET};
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
            const apply = planNearFlatOpaqueRepair(pixels, 64, 40, box, {remaining: TEST_DENOISING_BUDGET});
            expect(apply).toBeTypeOf('function');
            apply!(pixels);
            expect(getPixel(pixels, 64, 20, 20)).toEqual([255, 255, 255, 255]);
        });

        it('拒绝越界、尺寸过小、面积超限、预算不足以及任一边含透明像素的框', () => {
            const pixels = makeJpegCard();
            const budget = () => ({remaining: TEST_DENOISING_BUDGET});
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
            const budget = () => ({remaining: TEST_DENOISING_BUDGET});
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

        it('拒绝 skipPureFlat 纯平零离群、宽色差、高方差、单边有效内点不足、对边梯度、内部透明与无墨迹区域', () => {
            const budget = () => ({remaining: TEST_DENOISING_BUDGET});
            // 无损 PNG 纯色 spread === 0：默认允许确定性修补；仅在 skipPureFlat=true 且无离群/无兄弟框排除时跳过
            const pure = fillSolid(64, 40, [240, 240, 240, 255]);
            setPixel(pure, 64, 20, 20, [10, 10, 10, 255]);
            expect(planNearFlatOpaqueRepair(pure, 64, 40, box, budget(), {skipPureFlat: true})).toBeUndefined();
            const pureRepair = planNearFlatOpaqueRepair(pure, 64, 40, box, budget());
            expect(pureRepair).toBeTypeOf('function');
            const pureCopy = pure.slice();
            pureRepair!(pureCopy);
            expect(getPixel(pureCopy, 64, 20, 20)).toEqual([240, 240, 240, 255]);

            // 无损 PNG 纯色底带 1..2px 框外残墨离群点：即使 skipPureFlat=true 也命中确定性修补，开启 cleanClippedHalo 时安全清掉 1..2px 残墨
            const haloPng = fillSolid(64, 40, [245, 245, 245, 255]);
            for (let x = 14; x < 48; x += 2) setPixel(haloPng, 64, x, 20, [15, 15, 15, 255]);
            // 1) 安全可清的 2px 下伸残墨点（离 box.y0=8 仅 1..2px，不触及 3px 边界）
            setPixel(haloPng, 64, 20, 7, [20, 20, 20, 255]);
            setPixel(haloPng, 64, 20, 6, [25, 25, 25, 255]);
            // 2) 延伸到 3px 边界的长笔画（触及 y=5 === hy0，不得清理）
            setPixel(haloPng, 64, 30, 7, [20, 20, 20, 255]);
            setPixel(haloPng, 64, 30, 6, [20, 20, 20, 255]);
            setPixel(haloPng, 64, 30, 5, [20, 20, 20, 255]);
            // 3) 邻接透明像素的离群点（不得清理）
            setPixel(haloPng, 64, 40, 7, [20, 20, 20, 255]);
            setPixel(haloPng, 64, 40, 6, [245, 245, 245, 128]);
            // 4) 面积 > 9 像素的连通块（不得清理）
            setPixel(haloPng, 64, 24, 32, [20, 20, 20, 255]);
            for (let x = 22; x < 27; x++) {
                setPixel(haloPng, 64, x, 33, [20, 20, 20, 255]);
                setPixel(haloPng, 64, x, 34, [20, 20, 20, 255]);
            }
            // 5) 在顶边相邻再放 1px（同组件重复访问分支）
            setPixel(haloPng, 64, 21, 7, [20, 20, 20, 255]);
            const haloApply = planNearFlatOpaqueRepair(haloPng, 64, 40, box, budget(), {
                skipPureFlat: true, cleanClippedHalo: true,
            });
            expect(haloApply).toBeTypeOf('function');
            haloApply!(haloPng);
            // 安全 2px 残墨被清理
            expect(getPixel(haloPng, 64, 20, 7)).toEqual([245, 245, 245, 255]);
            expect(getPixel(haloPng, 64, 20, 6)).toEqual([245, 245, 245, 255]);
            expect(getPixel(haloPng, 64, 21, 7)).toEqual([245, 245, 245, 255]);
            // 延伸至 3px、邻接透明、大连通块全部保留原样
            expect(getPixel(haloPng, 64, 30, 7)).toEqual([20, 20, 20, 255]);
            expect(getPixel(haloPng, 64, 40, 7)).toEqual([20, 20, 20, 255]);
            expect(getPixel(haloPng, 64, 24, 32)).toEqual([20, 20, 20, 255]);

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

        it('多行相邻气泡共享兄弟框排除：相邻行不互相否决，被三面完全包围或有效外周过少则保守拒绝', () => {
            const budget = () => ({remaining: TEST_DENOISING_BUDGET});
            const px = fillSolid(80, 64, [248, 248, 248, 255]);
            const line1 = {x0: 12, y0: 10, x1: 68, y1: 26};
            const line2 = {x0: 12, y0: 26, x1: 68, y1: 42};
            // 两行紧贴边缘均含深色墨迹，单框检测会被对方行墨迹打断外周
            for (let x = 16; x < 64; x += 2) {
                setPixel(px, 80, x, 25, [15, 15, 15, 255]);
                setPixel(px, 80, x, 26, [15, 15, 15, 255]);
                setPixel(px, 80, x, 34, [15, 15, 15, 255]);
                setPixel(px, 80, x, 18, [15, 15, 15, 255]);
            }
            expect(planNearFlatOpaqueRepair(px, 80, 64, line1, budget())).toBeUndefined();
            const siblings = [line1, line2];
            const r1 = planNearFlatOpaqueRepair(px, 80, 64, line1, budget(), {siblingBoxes: siblings, skipPureFlat: true});
            const r2 = planNearFlatOpaqueRepair(px, 80, 64, line2, budget(), {siblingBoxes: siblings, skipPureFlat: true});
            expect(r1).toBeTypeOf('function');
            expect(r2).toBeTypeOf('function');
            const out = px.slice();
            r1!(out); r2!(out);
            expect(getPixel(out, 80, 20, 25)).toEqual([248, 248, 248, 255]);
            expect(getPixel(out, 80, 20, 26)).toEqual([248, 248, 248, 255]);

            // 被三面兄弟框完全覆盖（有效边 < 2）及几乎全覆盖（activeCount < 8）均保守拒绝
            const cleanPx = fillSolid(80, 64, [248, 248, 248, 255]);
            setPixel(cleanPx, 80, 25, 25, [15, 15, 15, 255]);
            const tiny = {x0: 20, y0: 20, x1: 30, y1: 30};
            const surround3 = [
                tiny,
                {x0: 10, y0: 10, x1: 40, y1: 20},
                {x0: 10, y0: 30, x1: 40, y1: 40},
                {x0: 10, y0: 20, x1: 20, y1: 30},
            ];
            expect(planNearFlatOpaqueRepair(cleanPx, 80, 64, tiny, budget(), {minWidth: 1, minHeight: 1, siblingBoxes: surround3})).toBeUndefined();
            const surround4 = [...surround3, {x0: 30, y0: 20, x1: 40, y1: 30}];
            expect(planNearFlatOpaqueRepair(cleanPx, 80, 64, tiny, budget(), {minWidth: 1, minHeight: 1, siblingBoxes: surround4})).toBeUndefined();
            // 极小 2x2 框无兄弟框时 active === len < 3 -> undefined
            expect(planNearFlatOpaqueRepair(px, 80, 64, {x0: 20, y0: 20, x1: 22, y1: 22}, budget(), {minWidth: 1, minHeight: 1})).toBeUndefined();
        });
    });

    describe('clampMangaMaskBox / mangaUniformEraseRects 像素级气泡边线夹紧', () => {
        it('在弯曲黑边对白气泡中停在暗边线内侧并保留 1px 缓冲，同时按行裁剪弯角不打穿气泡墙', () => {
            const w = 128, h = 96;
            const px = fillSolid(w, h, [252, 252, 252, 255]);
            // 绘制中心 (64, 48)、半轴 (44, 24) 的 2px 黑色椭圆气泡墙
            const cx = 64, cy = 48, rx = 44, ry = 24;
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
                    if (d >= 0.94 && d <= 1.04) setPixel(px, w, x, y, [12, 12, 12, 255]);
                }
            }
            // 在气泡内部放文字墨迹
            for (let y = 40; y < 56; y++) {
                for (let x = 40; x < 88; x += 3) setPixel(px, w, x, y, [20, 20, 20, 255]);
            }
            const sourceBox = {x0: 28, y0: 30, x1: 100, y1: 66};
            const maskBox = {x0: 16, y0: 18, x1: 112, y1: 78};
            const clamped = clampMangaMaskBox(px, w, h, maskBox, sourceBox);
            expect(clamped.clamped).toBe(true);
            expect(clamped.box.x0).toBeGreaterThanOrEqual(maskBox.x0);
            expect(clamped.box.y0).toBeGreaterThanOrEqual(maskBox.y0);
            expect(clamped.box.x1).toBeLessThanOrEqual(maskBox.x1);
            expect(clamped.box.y1).toBeLessThanOrEqual(maskBox.y1);

            const rects = mangaUniformEraseRects(px, w, h, maskBox, sourceBox);
            expect(rects.length).toBeGreaterThan(1);
            // 任何生成的清字矩形都不得覆盖黑色椭圆气泡墙
            for (const r of rects) {
                for (let y = r.y0; y < r.y1; y++) {
                    for (let x = r.x0; x < r.x1; x++) {
                        const d = Math.hypot((x - cx) / rx, (y - cy) / ry);
                        expect(d).toBeLessThan(0.94);
                    }
                }
            }
        });

        it('sourceBox 边缘直接落在连续暗边框时有界内缩，同时忽略孤立噪点、框内长笔画与非亮底/透明/随机图', () => {
            const w = 96, h = 80;
            const px = fillSolid(w, h, [250, 250, 250, 255]);
            // 四周画贯穿整张图的 1px 黑色分格框，紧贴 sourceBox 四边
            const sourceBox = {x0: 20, y0: 20, x1: 76, y1: 60};
            const maskBox = {x0: 12, y0: 12, x1: 84, y1: 68};
            for (let x = 5; x < 91; x++) {
                setPixel(px, w, x, 20, [10, 10, 10, 255]);
                setPixel(px, w, x, 59, [10, 10, 10, 255]);
            }
            for (let y = 5; y < 75; y++) {
                setPixel(px, w, 20, y, [10, 10, 10, 255]);
                setPixel(px, w, 75, y, [10, 10, 10, 255]);
            }
            const trimmed = clampMangaMaskBox(px, w, h, maskBox, sourceBox);
            expect(trimmed.clamped).toBe(true);
            expect(trimmed.box).toEqual({x0: 21, y0: 21, x1: 75, y1: 59});

            // 框内大块黑色文字（>= 48 像素但不超出 sourceBox ± 2）不应被误判为外部边框
            const glyphPx = fillSolid(w, h, [250, 250, 250, 255]);
            for (let y = 24; y < 34; y++) for (let x = 24; x < 34; x++) setPixel(glyphPx, w, x, y, [10, 10, 10, 255]);
            // 框外 2px 放 1 个孤立黑点（非连续）
            setPixel(glyphPx, w, 40, 18, [10, 10, 10, 255]);
            const glyphRes = clampMangaMaskBox(glyphPx, w, h, maskBox, sourceBox);
            expect(glyphRes.clamped).toBe(false);
            expect(glyphRes.box).toEqual(maskBox);
            expect(collectMangaInteriorSpans(glyphPx, w, h, maskBox, sourceBox, glyphRes.context!)).toBeUndefined();

            // 极小框、透明图、暗底图、高对比随机噪声图、低一致亮像素图均原样返回 maskBox
            expect(clampMangaMaskBox(glyphPx, w, h, {x0: 0, y0: 0, x1: 3, y1: 3}, {x0: 0, y0: 0, x1: 3, y1: 3}).clamped).toBe(false);
            const trans = fillSolid(w, h, [250, 250, 250, 200]);
            expect(mangaUniformEraseRects(trans, w, h, maskBox, sourceBox)).toEqual([maskBox]);
            const dark = fillSolid(w, h, [40, 40, 40, 255]);
            expect(clampMangaMaskBox(dark, w, h, maskBox, sourceBox).clamped).toBe(false);
            // 大量暗墨占满框内导致亮像素 < 35%
            const mostlyDark = fillSolid(w, h, [20, 20, 20, 255]);
            setPixel(mostlyDark, w, 24, 24, [250, 250, 250, 255]);
            expect(clampMangaMaskBox(mostlyDark, w, h, maskBox, sourceBox).clamped).toBe(false);
            // 亮度接近但色相分散（红绿蓝混合）导致 matched < 35%
            const rainbow = new Uint8ClampedArray(w * h * 4);
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const mode = (x + y) % 3;
                    setPixel(rainbow, w, x, y, mode === 0 ? [255, 160, 160, 255] : mode === 1 ? [160, 255, 160, 255] : [160, 160, 255, 255]);
                }
            }
            expect(clampMangaMaskBox(rainbow, w, h, maskBox, sourceBox).clamped).toBe(false);

            // 中间行被横向暗墙贯通（rx0 >= rx1）、右墙紧贴中线非背景像素及贴图顶/底缘的暗墙（ny < 0 || ny >= height）
            const walled = fillSolid(w, h, [250, 250, 250, 255]);
            for (let x = 0; x < w; x++) setPixel(walled, w, x, 24, [10, 10, 10, 255]);
            // 右侧弯曲暗墙延伸至框外，内侧紧贴一个灰墨点（非背景色），覆盖右扫描非背景分支
            for (let x = 35; x < w; x++) setPixel(walled, w, x, 26, [10, 10, 10, 255]);
            setPixel(walled, w, 34, 26, [150, 150, 150, 255]);
            // 贴图顶缘 y=0 与底缘 y=h-1 的垂直暗线（触发 ny < 0 与 ny >= height 边界跳过）
            for (let y = 0; y < 8; y++) setPixel(walled, w, 9, y, [10, 10, 10, 255]);
            for (let y = h - 8; y < h; y++) setPixel(walled, w, 9, y, [10, 10, 10, 255]);
            expect(clampMangaMaskBox(walled, w, h, {x0: 6, y0: 0, x1: 40, y1: 12}, {x0: 12, y0: 2, x1: 36, y1: 10}).clamped).toBe(true);
            expect(clampMangaMaskBox(walled, w, h, {x0: 6, y0: h - 12, x1: 40, y1: h}, {x0: 12, y0: h - 10, x1: 36, y1: h - 2}).clamped).toBe(true);
            const eraseRects = mangaUniformEraseRects(walled, w, h, {x0: 20, y0: 20, x1: 40, y1: 30}, {x0: 20, y0: 20, x1: 40, y1: 30});
            expect(eraseRects.every(r => !(24 >= r.y0 && 24 < r.y1))).toBe(true);
            expect(eraseRects.some(r => r.y0 === 26 && r.x1 === 35)).toBe(true);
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
            const apply = planNoisyGradientRepair(pixels, 80, 8, 6, 64, 28, {remaining: TEST_DENOISING_BUDGET});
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
            const budget = () => ({remaining: TEST_DENOISING_BUDGET});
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


    it('runUnifiedBackgroundRepairSync 端到端对 JPEG 近纯色卡片与压缩渐变横幅消除扩散条纹', () => {
        const card = makeJpegCard();
        const out = runUnifiedBackgroundRepairSync(card, 64, 40, [{bbox: {x0: 12, y0: 12, x1: 52, y1: 28}}]).pixels;
        expect(getPixel(out, 64, 30, 20)[0]).toBeGreaterThanOrEqual(238);
        expect(getPixel(out, 64, 30, 20)[3]).toBe(255);

        // 端到端验证含 JPEG 抖动的二维渐变横幅修复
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
        const bannerOut = runUnifiedBackgroundRepairSync(banner, gw, gh, [{bbox: {x0: 24, y0: 20, x1: 96, y1: 40}}]).pixels;
        expect(Math.abs(getPixel(bannerOut, gw, 60, 30)[0] - (30 + (60 / 119) * 180))).toBeLessThanOrEqual(4);
    });

});
