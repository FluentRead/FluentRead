import {readFileSync} from 'node:fs';
import {describe, expect, it, vi} from 'vitest';
import {
    createBackgroundRepairPipeline,
    planHorizontalRuledLineRepair,
    planNoiseTolerantGradientRepair,
    repairScannedDocumentRegion,
} from '@/src/features/image-translation/services/backgroundRepairPipeline';
import {inpaintTextRegions} from '@/src/features/image-translation/services/inpainting';
import {observeImageSourceAppearances} from '@/src/features/image-translation/services/sourceAppearance';

function fillSolid(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = a;
    }
    return data;
}

function makeNoisyGradient(width: number, height: number, jitterAmp = 3): {clean: Uint8ClampedArray; noisy: Uint8ClampedArray} {
    const clean = new Uint8ClampedArray(width * height * 4);
    const noisy = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const u = x / Math.max(1, width - 1);
            const v = y / Math.max(1, height - 1);
            const r = Math.round(180 + u * 60 - v * 20);
            const g = Math.round(190 + u * 30 - v * 30);
            const b = Math.round(210 - u * 40 + v * 20);
            const jitter = ((x * 7 + y * 13) % (jitterAmp * 2 + 1)) - jitterAmp;
            const o = (y * width + x) * 4;
            clean[o] = r; clean[o + 1] = g; clean[o + 2] = b; clean[o + 3] = 255;
            noisy[o] = Math.max(0, Math.min(255, r + jitter));
            noisy[o + 1] = Math.max(0, Math.min(255, g - jitter));
            noisy[o + 2] = Math.max(0, Math.min(255, b + jitter));
            noisy[o + 3] = 255;
        }
    }
    return {clean, noisy};
}

function computePsnr(a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, box: {x0: number; y0: number; x1: number; y1: number}): number {
    let mse = 0;
    let count = 0;
    for (let y = box.y0; y < box.y1; y++) {
        for (let x = box.x0; x < box.x1; x++) {
            const o = (y * width + x) * 4;
            for (let c = 0; c < 3; c++) {
                const d = a[o + c] - b[o + c];
                mse += d * d;
                count++;
            }
        }
    }
    if (mse === 0) return 99;
    return 10 * Math.log10((255 * 255) / (mse / count));
}

describe('planNoiseTolerantGradientRepair 抗噪双线性渐变修复', () => {
    it('验证非法参数、纯色、透明像素、高噪纹理均安全拒绝', () => {
        const flat = fillSolid(30, 30, 200, 200, 200);
        expect(planNoiseTolerantGradientRepair(flat, 30, 30, -1, 0, 10, 10)).toBeUndefined();
        expect(planNoiseTolerantGradientRepair(flat, 30, 30, 0, 0, 4, 10)).toBeUndefined();
        expect(planNoiseTolerantGradientRepair(flat, 30, 30, 2, 2, 10, 10)).toBeUndefined(); // maxSpan < 4

        // 透明角落拒绝
        const {noisy} = makeNoisyGradient(30, 30, 2);
        const transCorner = new Uint8ClampedArray(noisy);
        transCorner[(2 * 30 + 2) * 4 + 3] = 128;
        expect(planNoiseTolerantGradientRepair(transCorner, 30, 30, 2, 2, 16, 12)).toBeUndefined();

        // 透明外周边拒绝（非四角中点）
        const transEdge = new Uint8ClampedArray(noisy);
        transEdge[(2 * 30 + 10) * 4 + 3] = 0;
        expect(planNoiseTolerantGradientRepair(transEdge, 30, 30, 2, 2, 16, 12)).toBeUndefined();

        const transSide = new Uint8ClampedArray(noisy);
        transSide[(8 * 30 + 2) * 4 + 3] = 0;
        expect(planNoiseTolerantGradientRepair(transSide, 30, 30, 2, 2, 16, 12)).toBeUndefined();

        // 透明内部像素拒绝
        const transInner = new Uint8ClampedArray(noisy);
        transInner[(8 * 30 + 8) * 4 + 3] = 200;
        expect(planNoiseTolerantGradientRepair(transInner, 30, 30, 2, 2, 16, 12)).toBeUndefined();

        // 强纹理边界拒绝
        const textured = new Uint8ClampedArray(noisy);
        for (let x = 2; x < 18; x++) {
            const o = (2 * 30 + x) * 4;
            textured[o] = x % 2 === 0 ? 10 : 240;
            textured[o + 1] = x % 2 === 0 ? 240 : 10;
        }
        expect(planNoiseTolerantGradientRepair(textured, 30, 30, 2, 2, 16, 12)).toBeUndefined();
    });

    it('重建带 JPEG 抖动的双线性渐变并保持框外零改写且目标缓冲校验生效', () => {
        const width = 80;
        const height = 40;
        const {clean, noisy} = makeNoisyGradient(width, height, 3);
        const withInk = new Uint8ClampedArray(noisy);
        const box = {x0: 15, y0: 10, x1: 65, y1: 28};
        // 写入深色文字墨迹
        for (let y = box.y0 + 3; y < box.y1 - 3; y++) {
            for (let x = box.x0 + 4; x < box.x1 - 4; x += 2) {
                const o = (y * width + x) * 4;
                withInk[o] = 20; withInk[o + 1] = 20; withInk[o + 2] = 20;
            }
        }
        const plan = planNoiseTolerantGradientRepair(withInk, width, height, box.x0 - 1, box.y0 - 1, box.x1 - box.x0 + 2, box.y1 - box.y0 + 2);
        expect(plan).toBeDefined();
        expect(() => plan!(new Uint8ClampedArray(4))).toThrow(RangeError);

        const repaired = new Uint8ClampedArray(withInk);
        plan!(repaired);
        expect(computePsnr(clean, repaired, width, box)).toBeGreaterThan(42);

        // 验证框外像素完全一致
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                if (x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1) continue;
                const o = (y * width + x) * 4;
                expect(repaired.subarray(o, o + 4)).toEqual(withInk.subarray(o, o + 4));
            }
        }

        // 蒙版内角点像素（left+1, top+1）即使含深色字迹也不应污染四角中位数估计
        const cornerInk = new Uint8ClampedArray(withInk);
        for (const [cx, cy] of [[box.x0, box.y0], [box.x1 - 1, box.y0], [box.x0, box.y1 - 1], [box.x1 - 1, box.y1 - 1]] as const) {
            cornerInk.set([5, 5, 5, 255], (cy * width + cx) * 4);
        }
        const cornerPlan = planNoiseTolerantGradientRepair(cornerInk, width, height, box.x0 - 1, box.y0 - 1, box.x1 - box.x0 + 2, box.y1 - box.y0 + 2);
        expect(cornerPlan).toBeDefined();
        const cornerOut = new Uint8ClampedArray(cornerInk);
        cornerPlan!(cornerOut);
        expect(computePsnr(clean, cornerOut, width, box)).toBeGreaterThan(42);

        // 同时验证贴图像四边 (0,0)-(width,height) 的四角中位数边界裁剪与 inpaintTextRegions 主链路集成
        const edgePlan = planNoiseTolerantGradientRepair(noisy, width, height, 0, 0, width, height);
        expect(edgePlan).toBeDefined();
        const viaInpaint = inpaintTextRegions(withInk, width, height, [{text: 'TITLE', bbox: {x0: 18, y0: 13, x1: 60, y1: 24}}]);
        expect(computePsnr(clean, viaInpaint, width, {x0: 18, y0: 13, x1: 60, y1: 24})).toBeGreaterThan(40);

        // 紧凑竖向控件贴边（上下外边一致、左右外边颜色不同以跳过 lr 并进入 tb，且右内列混有深墨）覆盖 compactInteriorFill tb L283 分支
        const cw = 60, ch = 40;
        const compact = fillSolid(cw, ch, 240, 240, 240);
        // 让左侧外边框贴在 baseLeft-1=17 (=40)、右侧外边框贴在 baseRight=34 (=100)，保证 clamp 后仍紧贴边界并进入 tb
        for (let y = 0; y < ch; y++) {
            for (let x = 0; x < cw; x++) {
                if (x < 18) compact.set([40, 40, 40, 255], (y * cw + x) * 4);
                else if (x >= 34) compact.set([100, 100, 100, 255], (y * cw + x) * 4);
            }
        }
        // 在按钮右侧内列 (x = 33) 放 1px 暗色墨迹，使 rightInner 命中 <=12 与 >12 两分支
        compact.set([20, 20, 20, 255], (18 * cw + 33) * 4);
        compact.set([20, 20, 20, 255], (18 * cw + 25) * 4);
        const compactRepaired = inpaintTextRegions(compact, cw, ch, [{text: 'OK', bbox: {x0: 18, y0: 12, x1: 34, y1: 24}}]);
        expect(compactRepaired[(18 * cw + 25) * 4]).toBeGreaterThan(220);
    });
});

describe('backgroundRepairPipeline 与扫描 PDF 公开契约 repairScannedDocumentRegion', () => {
    it('按策略顺序修复纯色、抗噪近纯色、抗噪渐变、细线、斜向、异步神经与扩散回退', async () => {
        const ocrEntry = readFileSync(new URL('../src/features/image-translation/ocr.ts', import.meta.url), 'utf8');
        expect(ocrEntry).toContain('repairScannedDocumentRegion');
        expect(ocrEntry).toContain('recognizeDocumentImage');
        const publicEntry = readFileSync(new URL('../src/features/image-translation/public.ts', import.meta.url), 'utf8');
        expect(publicEntry).not.toContain('./services/ocrRuntime');
        expect(publicEntry).not.toContain('./services/backgroundRepairPipeline');

        const empty = repairScannedDocumentRegion(new Uint8ClampedArray(16), 2, 2, []);
        expect(empty.repairedBoxes).toBe(0);
        expect(empty.strategies).toEqual([]);

        const invalidBox = repairScannedDocumentRegion(fillSolid(20, 20, 250, 250, 250), 20, 20, [
            {x: 0, y: 0, width: -1, height: 5},
            {x: 100, y: 100, width: 10, height: 10},
        ]);
        expect(invalidBox.repairedBoxes).toBe(0);

        // 1. 纯白纸张 + 两个中空字形组件命中 exact-flat
        const paper = fillSolid(80, 50, 250, 248, 240);
        const drawHollowO = (ox: number, oy: number) => {
            for (let y = oy; y < oy + 12; y++) {
                for (let x = ox; x < ox + 10; x++) {
                    if (y === oy || y === oy + 11 || x === ox || x === ox + 9) {
                        const o = (y * 80 + x) * 4;
                        paper[o] = 20; paper[o + 1] = 20; paper[o + 2] = 20;
                    }
                }
            }
        };
        drawHollowO(18, 16);
        drawHollowO(34, 16);
        const paperRes = repairScannedDocumentRegion(paper, 80, 50, [{x: 12, y: 12, width: 40, height: 20}]);
        expect(paperRes.repairedBoxes).toBe(1);
        expect(paperRes.strategies[0]).toBe('exact-flat');
        expect(paperRes.pixels[(16 * 80 + 18) * 4]).toBe(250);

        // 2. 抗噪渐变扫描页（inPlace: true）
        const {noisy} = makeNoisyGradient(80, 40, 3);
        for (let y = 14; y < 22; y++) {
            for (let x = 18; x < 60; x += 2) {
                const o = (y * 80 + x) * 4;
                noisy[o] = 15; noisy[o + 1] = 15; noisy[o + 2] = 15;
            }
        }
        const gradRes = repairScannedDocumentRegion(noisy, 80, 40, [{x: 15, y: 10, width: 50, height: 18}], {inPlace: true});
        expect(gradRes.pixels).toBe(noisy);
        expect(gradRes.strategies[0]).toBe('noise-tolerant-gradient');

        // 3. 精确无噪渐变
        const {clean} = makeNoisyGradient(80, 40, 0);
        const exactGradPixels = new Uint8ClampedArray(clean);
        for (let x = 20; x < 55; x++) {
            const o = (18 * 80 + x) * 4;
            exactGradPixels[o] = 10; exactGradPixels[o + 1] = 10; exactGradPixels[o + 2] = 10;
        }
        const exactGradRes = repairScannedDocumentRegion(exactGradPixels, 80, 40, [{x: 15, y: 10, width: 50, height: 18}]);
        expect(exactGradRes.strategies[0]).toBe('exact-gradient');

        // 4. 复杂棋盘纹理触发同步与异步扩散回退与异步 LaMa
        const checker = new Uint8ClampedArray(40 * 40 * 4);
        for (let y = 0; y < 40; y++) {
            for (let x = 0; x < 40; x++) {
                const o = (y * 40 + x) * 4;
                const v = ((x >> 1) + (y >> 1)) % 2 === 0 ? 40 : 210;
                checker[o] = v; checker[o + 1] = v; checker[o + 2] = v; checker[o + 3] = 255;
            }
        }
        const syncFallback = repairScannedDocumentRegion(checker, 40, 40, [{x: 10, y: 10, width: 20, height: 15}]);
        expect(syncFallback.strategies).toEqual(['diffusion-fallback']);
        // 验证 fallbackDiffuse 透传 clamps，绝不改写调用方目标框外的任何像素
        for (let y = 0; y < 40; y++) {
            for (let x = 0; x < 40; x++) {
                if (x >= 10 && x < 30 && y >= 10 && y < 25) continue;
                const o = (y * 40 + x) * 4;
                expect(syncFallback.pixels.subarray(o, o + 4)).toEqual(checker.subarray(o, o + 4));
            }
        }
        expect(syncFallback.dirtyRects).toEqual([{x0: 10, y0: 10, x1: 30, y1: 25}]);

        // 5. 细线横格纸命中 ruled-paper（带抗锯齿细线与深色文字笔画）
        const rW = 256;
        const rH = 128;
        const ruled = new Uint8ClampedArray(rW * rH * 4);
        for (let y = 0; y < rH; y++) {
            for (let x = 0; x < rW; x++) {
                let value = 0;
                for (const center of [24, 64, 104]) {
                    const d = Math.abs(y - center);
                    value = Math.max(value, d < 0.5 ? 1 : d < 1.5 ? 0.5 : 0);
                }
                const o = (y * rW + x) * 4;
                ruled[o] = Math.round(245 - 37 * value);
                ruled[o + 1] = Math.round(240 - 26 * value);
                ruled[o + 2] = Math.round(221 - 18 * value);
                ruled[o + 3] = 255;
            }
        }
        for (const inkLeft of [40, 80, 140]) {
            for (let y = 48; y < 82; y++) {
                for (let x = inkLeft; x < inkLeft + 15; x++) {
                    const o = (y * rW + x) * 4;
                    ruled[o] = 30; ruled[o + 1] = 36; ruled[o + 2] = 34;
                }
            }
        }
        const ruledRes = repairScannedDocumentRegion(ruled, rW, rH, [{x: 4, y: 4, width: rW - 8, height: rH - 8}]);
        expect(ruledRes.repairedBoxes).toBe(1);
        expect(ruledRes.strategies[0]).toBe('ruled-paper');
        // 核验文字位置处的横格线被准确重建而非抹平
        expect(ruledRes.pixels[(64 * rW + 45) * 4]).toBeLessThan(225);

        // 存在少量未覆盖跨度（横线左端之外的墨迹点）时，ruled-paper 保守退出并交由后续策略处理
        const partialRuled = new Uint8ClampedArray(ruled);
        for (let y = 62; y <= 66; y++) {
            for (let x = 0; x < 14; x++) {
                const o = (y * rW + x) * 4;
                partialRuled[o] = 245; partialRuled[o + 1] = 240; partialRuled[o + 2] = 221;
            }
        }
        for (let y = 63; y <= 65; y++) {
            for (let x = 5; x < 10; x++) {
                const o = (y * rW + x) * 4;
                partialRuled[o] = 30; partialRuled[o + 1] = 36; partialRuled[o + 2] = 34;
            }
        }
        const partialRuledRes = repairScannedDocumentRegion(partialRuled, rW, rH, [{x: 4, y: 4, width: rW - 8, height: rH - 8}]);
        expect(partialRuledRes.strategies[0]).not.toBe('ruled-paper');

        // 5b. 薄横格线（每 16px 一条 1px 蓝色横线）通过 planHorizontalRuledLineRepair 精确无损重建
        const thinW = 160;
        const thinH = 80;
        const thinRuled = new Uint8ClampedArray(thinW * thinH * 4);
        for (let y = 0; y < thinH; y++) {
            const [r, g, b] = y % 16 === 0 ? [185, 205, 232] : [252, 250, 244];
            for (let x = 0; x < thinW; x++) {
                thinRuled.set([r, g, b, 255], (y * thinW + x) * 4);
            }
        }
        const thinWithInk = new Uint8ClampedArray(thinRuled);
        for (let y = 27; y < 51; y++) {
            for (let x = 28; x < 132; x += 4) {
                thinWithInk.set([24, 24, 28, 255], (y * thinW + x) * 4);
            }
        }
        const thinRes = repairScannedDocumentRegion(thinWithInk, thinW, thinH, [{x: 24, y: 24, width: 112, height: 30}]);
        expect(thinRes.strategies[0]).toBe('ruled-paper');
        expect(computePsnr(thinRuled, thinRes.pixels, thinW, {x0: 24, y0: 24, x1: 136, y1: 54})).toBe(99);

        // planHorizontalRuledLineRepair 边界拒绝分支验证
        expect(planHorizontalRuledLineRepair(thinWithInk, thinW, thinH, 2, 20, 40, 20)).toBeUndefined(); // left < 4
        const transTop = new Uint8ClampedArray(thinWithInk);
        transTop[(23 * thinW + 23) * 4 + 3] = 0;
        expect(planHorizontalRuledLineRepair(transTop, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const transTopMid = new Uint8ClampedArray(thinWithInk);
        transTopMid[(23 * thinW + 40) * 4 + 3] = 0;
        expect(planHorizontalRuledLineRepair(transTopMid, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const noisyTop = new Uint8ClampedArray(thinWithInk);
        noisyTop[(23 * thinW + 40) * 4] = 100;
        expect(planHorizontalRuledLineRepair(noisyTop, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const transSide = new Uint8ClampedArray(thinWithInk);
        transSide[(32 * thinW + 23) * 4 + 3] = 0;
        expect(planHorizontalRuledLineRepair(transSide, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const weakEdge = new Uint8ClampedArray(thinWithInk);
        weakEdge[(32 * thinW + 23) * 4] = 240; weakEdge[(32 * thinW + 23) * 4 + 1] = 240; weakEdge[(32 * thinW + 23) * 4 + 2] = 240;
        expect(planHorizontalRuledLineRepair(weakEdge, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const mismatchSides = new Uint8ClampedArray(thinWithInk);
        mismatchSides[(32 * thinW + 23) * 4] = 150;
        expect(planHorizontalRuledLineRepair(mismatchSides, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const transExt = new Uint8ClampedArray(thinWithInk);
        transExt[(32 * thinW + 21) * 4 + 3] = 0;
        expect(planHorizontalRuledLineRepair(transExt, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const brokenExt = new Uint8ClampedArray(thinWithInk);
        brokenExt[(32 * thinW + 21) * 4] = 252;
        expect(planHorizontalRuledLineRepair(brokenExt, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const transInner = new Uint8ClampedArray(thinWithInk);
        transInner[(30 * thinW + 50) * 4 + 3] = 0;
        expect(planHorizontalRuledLineRepair(transInner, thinW, thinH, 23, 23, 114, 32)).toBeUndefined();
        const validPlan = planHorizontalRuledLineRepair(thinWithInk, thinW, thinH, 23, 23, 114, 32);
        expect(validPlan).toBeDefined();
        expect(() => validPlan!(new Uint8ClampedArray(4))).toThrow(RangeError);
        // 纯色无横线返回 undefined
        expect(planHorizontalRuledLineRepair(fillSolid(60, 40, 250, 250, 250), 60, 40, 10, 5, 30, 20)).toBeUndefined();

        // 斜向分界背景命中 directional（width >= 48 且 width >= height * 2）
        const diagW = 120;
        const diagH = 50;
        const striped = new Uint8ClampedArray(diagW * diagH * 4);
        for (let y = 0; y < diagH; y++) {
            for (let x = 0; x < diagW; x++) {
                const o = (y * diagW + x) * 4;
                const v = (x - y) < 42 ? 220 : 90;
                striped[o] = v; striped[o + 1] = v; striped[o + 2] = v; striped[o + 3] = 255;
            }
        }
        for (let y = 18; y < 28; y++) {
            for (let x = 22; x < 78; x += 4) {
                const o = (y * diagW + x) * 4;
                striped[o] = 15; striped[o + 1] = 15; striped[o + 2] = 15;
            }
        }
        const directionalRes = repairScannedDocumentRegion(striped, diagW, diagH, [{x: 16, y: 14, width: 64, height: 18}]);
        expect(directionalRes.strategies[0]).toBe('directional');

        // 近纯色 JPEG 抖动纸面命中 near-flat-sweep
        const nearFlatPaper = fillSolid(60, 40, 245, 245, 245);
        for (let y = 0; y < 40; y++) {
            for (let x = 0; x < 60; x++) {
                const o = (y * 60 + x) * 4;
                const j = ((x * 3 + y * 5) % 5) - 2;
                nearFlatPaper[o] += j; nearFlatPaper[o + 1] += j; nearFlatPaper[o + 2] += j;
            }
        }
        for (let x = 20; x < 42; x++) {
            const o = (20 * 60 + x) * 4;
            nearFlatPaper[o] = 20; nearFlatPaper[o + 1] = 20; nearFlatPaper[o + 2] = 20;
        }
        const nearFlatRes = repairScannedDocumentRegion(nearFlatPaper, 60, 40, [{x: 15, y: 14, width: 30, height: 12}]);
        expect(nearFlatRes.strategies[0]).toBe('near-flat-sweep');

        // 带透明保护时默认策略均跳过，走 diffusion-fallback
        const defaultPipe = createBackgroundRepairPipeline();
        const emptyProtection = {
            width: 40, height: 40, runs: new Uint16Array(0), rowStarts: new Uint32Array(41), rectangles: [],
        };
        const protectedSync = defaultPipe.repairRegions(checker, 40, 40, [{x0: 10, y0: 10, x1: 25, y1: 20}], {protection: emptyProtection});
        expect(protectedSync.strategies).toEqual(['diffusion-fallback']);

        const neuralInpaint = vi.fn(async () => true);
        const asyncPipeline = createBackgroundRepairPipeline({neuralInpaint});
        expect(asyncPipeline.listStrategies()).toContain('noise-tolerant-gradient');

        const neuralRes = await asyncPipeline.repairRegionsAsync(checker, 40, 40, [{x0: 10, y0: 10, x1: 30, y1: 25}]);
        expect(neuralInpaint).toHaveBeenCalledOnce();
        expect(neuralRes.strategies).toEqual(['neural-lama']);

        // 神经端口返回 false 时退化到 diffusion-fallback
        neuralInpaint.mockResolvedValueOnce(false);
        const fallbackRes = await asyncPipeline.repairRegionsAsync(checker, 40, 40, [{x0: 10, y0: 10, x1: 30, y1: 25}]);
        expect(fallbackRes.strategies).toEqual(['diffusion-fallback']);

        // 自定义策略注册、排序替换与无 box/取消边界
        const customPipeline = createBackgroundRepairPipeline({strategies: []});
        customPipeline.registerStrategy({
            id: 'skip-me',
            supports: () => false,
            repair: () => ({}),
        }, 0);
        customPipeline.registerStrategy({
            id: 'custom',
            supports: () => true,
            repair: ctx => ({dirtyBox: ctx.box}),
        }, 1);
        const asyncDirty = await customPipeline.repairRegionsAsync(checker, 40, 40, [{x0: 5, y0: 5, x1: 20, y1: 20}]);
        expect(asyncDirty.dirtyRects).toHaveLength(1);
        customPipeline.registerStrategy({
            id: 'custom',
            supports: () => true,
            repair: () => ({}),
        });
        expect(customPipeline.listStrategies()).toEqual(['skip-me', 'custom']);
        const customSync = customPipeline.repairRegions(checker, 40, 40, [{x0: 5, y0: 5, x1: 20, y1: 20}, {x0: 50, y0: 50, x1: 60, y1: 60}]);
        expect(customSync.strategies).toEqual(['custom']);
        const customAsync = await customPipeline.repairRegionsAsync(checker, 40, 40, [{x0: 5, y0: 5, x1: 20, y1: 20}, {x0: 50, y0: 50, x1: 60, y1: 60}], {inPlace: true});
        expect(customAsync.strategies).toEqual(['custom']);
        const emptyAsync = await customPipeline.repairRegionsAsync(checker, 40, 40, []);
        expect(emptyAsync.repairedBoxes).toBe(0);

        const controller = new AbortController();
        controller.abort();
        await expect(customPipeline.repairRegionsAsync(checker, 40, 40, [{x0: 5, y0: 5, x1: 20, y1: 20}], {signal: controller.signal}))
            .rejects.toThrow();
    });
});

describe('sourceAppearance includeNearFlatMetrics 选项', () => {
    it('默认保持仅返回 foreground，显式开启 includeNearFlatMetrics 时同时返回 background 与 inkBoxes', () => {
        const width = 120;
        const height = 50;
        const pixels = new Uint8ClampedArray(width * height * 4);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const o = (y * width + x) * 4;
                const jitter = (x + y) % 3 - 1;
                pixels[o] = 242 + jitter;
                pixels[o + 1] = 244 + jitter;
                pixels[o + 2] = 246 + jitter;
                pixels[o + 3] = 255;
            }
        }
        // 在行框内部画深灰文字墨迹
        for (let y = 16; y < 30; y++) {
            for (let x = 22; x < 90; x++) {
                if ((x % 6) < 2 || y === 22) {
                    const o = (y * width + x) * 4;
                    pixels[o] = 32; pixels[o + 1] = 36; pixels[o + 2] = 42;
                }
            }
        }
        const region = {text: 'HELLO WORLD', bbox: {x0: 18, y0: 14, x1: 96, y1: 34}, sourceBoxes: [{x0: 18, y0: 14, x1: 96, y1: 34}]};
        const defaultResult = observeImageSourceAppearances(pixels, width, height, [region]).get(region);
        expect(defaultResult).toEqual({foreground: 'rgb(32,36,42)'});

        const enriched = observeImageSourceAppearances(pixels, width, height, [region], undefined, {includeNearFlatMetrics: true}).get(region);
        expect(enriched?.foreground).toBe('rgb(32,36,42)');
        expect(enriched?.background).toBeDefined();
        expect(enriched?.inkBoxes).toHaveLength(1);
    });
});
