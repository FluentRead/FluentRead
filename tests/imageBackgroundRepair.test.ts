import {describe, expect, it} from 'vitest';
import {repairNearFlatImageCluster, type RepairMaskRect} from '@/src/features/image-translation/services/imageBackgroundRepair';

function createCanvas(width: number, height: number, fill: readonly [number, number, number, number] = [254, 254, 254, 255]) {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        pixels[i * 4] = fill[0];
        pixels[i * 4 + 1] = fill[1];
        pixels[i * 4 + 2] = fill[2];
        pixels[i * 4 + 3] = fill[3];
    }
    return pixels;
}

function setPx(pixels: Uint8ClampedArray, width: number, x: number, y: number, rgba: readonly [number, number, number, number]) {
    const o = (y * width + x) * 4;
    pixels[o] = rgba[0];
    pixels[o + 1] = rgba[1];
    pixels[o + 2] = rgba[2];
    pixels[o + 3] = rgba[3];
}

function fillRect(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rgba: readonly [number, number, number, number],
) {
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) setPx(pixels, width, x, y, rgba);
    }
}

function buildMask(
    left: number,
    top: number,
    width: number,
    height: number,
    rects: readonly RepairMaskRect[],
) {
    const mask = new Uint8Array(width * height);
    for (const r of rects) {
        for (let y = r.top; y < r.bottom; y++) {
            for (let x = r.left; x < r.right; x++) {
                mask[(y - top) * width + (x - left)] = 1;
            }
        }
    }
    return mask;
}

describe('imageBackgroundRepair', () => {
    it('拒绝空矩形、越界窗口、过小尺寸、预算不足、非法蒙版或缺少外周/墨迹的簇', () => {
        const pixels = createCanvas(40, 30);
        const rect: RepairMaskRect = {left: 6, top: 6, right: 20, bottom: 16};
        const mask = buildMask(5, 5, 16, 12, [rect]);

        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 5, 5, 16, 12, [])).toBeUndefined();
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, -1, 5, 16, 12, [rect])).toBeUndefined();
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 5, -1, 16, 12, [rect])).toBeUndefined();
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 5, 5, 2, 12, [rect])).toBeUndefined();
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 5, 5, 16, 2, [rect])).toBeUndefined();
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 30, 5, 16, 12, [rect])).toBeUndefined();
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 5, 25, 16, 12, [rect])).toBeUndefined();
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 5, 5, 16, 12, [rect], {budget: {remaining: 10}})).toBeUndefined();

        // 空蒙版与含保护标记 (m=2) 的蒙版均返回 undefined。
        expect(repairNearFlatImageCluster(pixels, 40, 30, new Uint8Array(16 * 12), 5, 5, 16, 12, [rect])).toBeUndefined();
        const protectedMask = mask.slice();
        protectedMask[0] = 2;
        expect(repairNearFlatImageCluster(pixels, 40, 30, protectedMask, 5, 5, 16, 12, [rect])).toBeUndefined();

        // 蒙版内无真实墨迹（全纯底色）时拒绝。
        expect(repairNearFlatImageCluster(pixels, 40, 30, mask, 5, 5, 16, 12, [rect])).toBeUndefined();

        // 蒙版内含透明像素或外周含透明像素时拒绝。
        fillRect(pixels, 40, 8, 8, 16, 14, [20, 20, 20, 255]);
        const alphaInside = pixels.slice();
        setPx(alphaInside, 40, 10, 10, [20, 20, 20, 200]);
        expect(repairNearFlatImageCluster(alphaInside, 40, 30, mask, 5, 5, 16, 12, [rect])).toBeUndefined();

        const alphaRing1 = pixels.slice();
        setPx(alphaRing1, 40, 5, 8, [254, 254, 254, 180]);
        expect(repairNearFlatImageCluster(alphaRing1, 40, 30, mask, 5, 5, 16, 12, [rect])).toBeUndefined();

        // ring1 像素不足 8 个（例如几乎填满窗口的 3x3 小块）时拒绝。
        const tinyPixels = createCanvas(10, 10);
        fillRect(tinyPixels, 10, 2, 2, 5, 5, [10, 10, 10, 255]);
        const tinyMask = new Uint8Array(9);
        tinyMask.fill(1);
        tinyMask[0] = 0;
        expect(repairNearFlatImageCluster(tinyPixels, 10, 10, tinyMask, 2, 2, 3, 3, [{left: 2, top: 2, right: 5, bottom: 5}])).toBeUndefined();
    });

    it('重建带 JPEG 抖动的近纯色背景，羽化可信内点边缘，并扫除上下伸出的裁切残墨与振铃晕', () => {
        const w = 80, h = 50;
        const pixels = createCanvas(w, h, [253, 252, 254, 255]);
        // 添加典型 JPEG ±3 轻微底色抖动（覆盖 dr/dg/db 全部大小比较分支）。
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const mod = (x + y) % 4;
                setPx(pixels, w, x, y, mod === 0 ? [250, 252, 252, 255] : mod === 1 ? [252, 250, 252, 255] : mod === 2 ? [252, 251, 249, 255] : [252, 252, 250, 255]);
            }
        }
        const rect: RepairMaskRect = {left: 12, top: 14, right: 64, bottom: 30};
        const mask = buildMask(11, 13, 54, 18, [rect]);
        // 蒙版内正文墨迹（深灰黑），包含触及上下边沿的笔画。
        fillRect(pixels, w, 12, 14, 64, 30, [28, 30, 32, 255]);
        // 左下角向左外探的斜向残墨 + 轻度振铃晕（扩展 dirtyX0）
        setPx(pixels, w, 12, 30, [35, 36, 38, 255]);
        setPx(pixels, w, 11, 31, [35, 36, 38, 255]);
        setPx(pixels, w, 10, 31, [242, 242, 242, 255]);
        // 右下角向右外探的斜向残墨 + 轻度振铃晕（扩展 dirtyX1）
        setPx(pixels, w, 63, 30, [35, 36, 38, 255]);
        setPx(pixels, w, 64, 31, [35, 36, 38, 255]);
        setPx(pixels, w, 65, 31, [242, 242, 242, 255]);
        // 从下边沿向下伸出的中等灰度轻残墨（diff=20 介于 SWEEP_INK_DIFF=18 与 MIN_INK_DIFF=24 之间）
        fillRect(pixels, w, 24, 30, 28, 33, [35, 36, 38, 255]);
        setPx(pixels, w, 34, 30, [231, 231, 231, 255]);
        setPx(pixels, w, 23, 31, [242, 242, 242, 255]); // 10 像素差轻振铃晕
        setPx(pixels, w, 25, 33, [242, 242, 242, 255]); // 最底端下缘轻振铃晕（扩展 dirtyY1）
        setPx(pixels, w, 28, 32, [243, 243, 243, 255]);
        // 从上边沿向上伸出的 ascender 残墨（y=12..13）。
        fillRect(pixels, w, 40, 12, 43, 14, [40, 40, 40, 255]);
        setPx(pixels, w, 40, 11, [242, 242, 242, 255]);
        // 右侧紧邻的无关暗色 UI 图标（仅靠右侧，不应被扫除）。
        fillRect(pixels, w, 64, 20, 67, 24, [45, 45, 45, 255]);

        const result = repairNearFlatImageCluster(pixels, w, h, mask, 11, 13, 54, 18, [rect]);
        expect(result).toBeDefined();
        expect(result!.dirtyBox.y0).toBeLessThanOrEqual(11);
        expect(result!.dirtyBox.y1).toBeGreaterThanOrEqual(33);
        expect(result!.dirtyBox.x0).toBeLessThanOrEqual(10);
        expect(result!.dirtyBox.x1).toBeGreaterThanOrEqual(66);

        // 蒙版内部与上下残墨均已恢复为近白色。
        for (const [x, y] of [[25, 20], [25, 31], [26, 32], [23, 31], [41, 13], [40, 11]] as const) {
            const o = (y * w + x) * 4;
            expect(pixels[o]).toBeGreaterThanOrEqual(248);
            expect(pixels[o + 1]).toBeGreaterThanOrEqual(248);
            expect(pixels[o + 2]).toBeGreaterThanOrEqual(248);
        }
        // 右侧 UI 图标完好保留。
        const iconOffset = (22 * w + 65) * 4;
        expect(pixels[iconOffset]).toBe(45);
    });

    it('拒绝外周内点不足、内点方差过大、对边梯度渐变以及外扩 2px 纹理/透明背景', () => {
        const w = 60, h = 40;
        const rect: RepairMaskRect = {left: 10, top: 10, right: 44, bottom: 24};
        const mask = buildMask(9, 9, 36, 16, [rect]);

        // 1. 外周内点不足 80%
        const noisyRing = createCanvas(w, h, [250, 250, 250, 255]);
        fillRect(noisyRing, w, 14, 13, 40, 21, [20, 20, 20, 255]);
        fillRect(noisyRing, w, 9, 9, 35, 10, [100, 100, 100, 255]);
        expect(repairNearFlatImageCluster(noisyRing, w, h, mask, 9, 9, 36, 16, [rect])).toBeUndefined();

        // 2. 内点通道方差超标（全部落入同一 0xF0 色桶，100% 为内点，但 241 与 255 交替方差 49 > 25）
        const highVar = createCanvas(w, h, [248, 248, 248, 255]);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const v = (x + y) % 2 === 0 ? 241 : 255;
                setPx(highVar, w, x, y, [v, v, v, 255]);
            }
        }
        fillRect(highVar, w, 14, 13, 40, 21, [20, 20, 20, 255]);
        expect(repairNearFlatImageCluster(highVar, w, h, mask, 9, 9, 36, 16, [rect])).toBeUndefined();

        // 3. 对边均值差超标（平滑线性渐变：上 252 → 下 242，差 10 > 8 且内点方差 <= 25；左右渐变同理）
        const vGrad = createCanvas(w, h, [247, 247, 247, 255]);
        for (let y = 9; y <= 24; y++) {
            const v = Math.round(252 - ((y - 9) / 15) * 10);
            for (let x = 0; x < w; x++) setPx(vGrad, w, x, y, [v, v, v, 255]);
        }
        fillRect(vGrad, w, 14, 13, 40, 21, [20, 20, 20, 255]);
        expect(repairNearFlatImageCluster(vGrad, w, h, mask, 9, 9, 36, 16, [rect])).toBeUndefined();

        const hGrad = createCanvas(w, h, [247, 247, 247, 255]);
        for (let x = 9; x <= 44; x++) {
            const v = Math.round(252 - ((x - 9) / 35) * 10);
            for (let y = 0; y < h; y++) setPx(hGrad, w, x, y, [v, v, v, 255]);
        }
        fillRect(hGrad, w, 14, 13, 40, 21, [20, 20, 20, 255]);
        expect(repairNearFlatImageCluster(hGrad, w, h, mask, 9, 9, 36, 16, [rect])).toBeUndefined();

        // 4. 外扩 2px 核验环发现纹理或透明像素时拒绝
        const ring2Textured = createCanvas(w, h, [252, 252, 252, 255]);
        fillRect(ring2Textured, w, 14, 13, 40, 21, [20, 20, 20, 255]);
        fillRect(ring2Textured, w, 8, 8, 46, 9, [180, 180, 180, 255]);
        expect(repairNearFlatImageCluster(ring2Textured, w, h, mask, 9, 9, 36, 16, [rect])).toBeUndefined();

        const ring2AlphaTop = createCanvas(w, h, [252, 252, 252, 255]);
        fillRect(ring2AlphaTop, w, 14, 13, 40, 21, [20, 20, 20, 255]);
        setPx(ring2AlphaTop, w, 20, 8, [252, 252, 252, 128]);
        expect(repairNearFlatImageCluster(ring2AlphaTop, w, h, mask, 9, 9, 36, 16, [rect])).toBeUndefined();

        const ring2AlphaSide = createCanvas(w, h, [252, 252, 252, 255]);
        fillRect(ring2AlphaSide, w, 14, 13, 40, 21, [20, 20, 20, 255]);
        setPx(ring2AlphaSide, w, 8, 16, [252, 252, 252, 128]);
        expect(repairNearFlatImageCluster(ring2AlphaSide, w, h, mask, 9, 9, 36, 16, [rect])).toBeUndefined();
    });

    it('深底浅字反极性、禁止矩形保护、彩色徽章保护、窗口触边放弃与尺寸/像素超限保护均生效', () => {
        const w = 90, h = 60;
        // 1. 深底浅字（inkIsDarker === false，含轻微 ±1 JPEG 抖动以启用框外残墨扫除），同时测试禁止矩形、彩色徽章、反极性点与触及窗口边界的长线条
        const pixels = createCanvas(w, h, [18, 22, 28, 255]);
        setPx(pixels, w, 12, 14, [19, 22, 28, 255]);
        const rect: RepairMaskRect = {left: 10, top: 16, right: 76, bottom: 30};
        const mask = buildMask(9, 15, 68, 16, [rect]);
        // 浅灰白正文墨迹（触及下沿）
        fillRect(pixels, w, 12, 16, 74, 30, [238, 240, 242, 255]);
        // (a) 正常向下伸出的浅色残墨（会被清除）
        fillRect(pixels, w, 16, 30, 19, 32, [230, 232, 234, 255]);
        // (b) 触及 forbiddenBox 的残墨（必须保留）
        fillRect(pixels, w, 26, 30, 29, 32, [230, 232, 234, 255]);
        // (c) 高饱和粉红认证徽章样式残墨（textIsAchromatic && compChromaMax >= 54，必须保留）
        fillRect(pixels, w, 36, 30, 39, 32, [245, 70, 140, 255]);
        // (d) 触及扩展搜索窗口底缘和顶缘的竖线（invalid，必须保留）
        fillRect(pixels, w, 46, 30, 48, 38, [230, 232, 234, 255]);
        fillRect(pixels, w, 46, 8, 48, 16, [230, 232, 234, 255]);
        // (e) 触及透明像素的外伸点（invalid，必须保留）
        fillRect(pixels, w, 52, 30, 54, 32, [230, 232, 234, 255]);
        setPx(pixels, w, 53, 32, [18, 22, 28, 0]);
        // (f) 宽度超标但未触及窗口外缘的横向长条（maxCompWidth 超限，放在顶部 y=13 与 (d)/(e) 完全隔离）
        setPx(pixels, w, 30, 15, [230, 232, 234, 255]);
        setPx(pixels, w, 30, 14, [230, 232, 234, 255]);
        fillRect(pixels, w, 14, 13, 41, 14, [230, 232, 234, 255]);

        const res = repairNearFlatImageCluster(pixels, w, h, mask, 9, 15, 68, 16, [rect], {
            forbiddenBoxes: [{x0: 25, y0: 31, x1: 31, y1: 35}],
            clamp: {x0: 0, y0: 0, x1: w, y1: h},
        });
        expect(res).toBeDefined();
        // (a) 正常浅色残墨被清回深底
        expect(pixels[(31 * w + 17) * 4]).toBeLessThan(30);
        // (b) 禁区内残墨保留
        expect(pixels[(31 * w + 27) * 4]).toBe(230);
        // (c) 彩色徽章保留
        expect(pixels[(31 * w + 37) * 4]).toBe(245);
        // (d) 触及窗口外缘的长线保留
        expect(pixels[(31 * w + 47) * 4]).toBe(230);
        // (e) 邻接透明像素保留
        expect(pixels[(31 * w + 53) * 4]).toBe(230);
    });

    it('处理贴边簇、反极性外伸点、空夹紧窗口、像素数超限与细微色差种子', () => {
        // 1. 贴图像顶边 (top=0) 且少于 4 像素对边采样（checkOpposite 走 a[3]<4 || b[3]<4）+ 图像边界内扫除（nx/ny 越界跳过）
        const w = 44, h = 24;
        const edgePixels = createCanvas(w, h, [252, 252, 252, 255]);
        setPx(edgePixels, w, 10, 12, [251, 252, 252, 255]);
        const edgeRect: RepairMaskRect = {left: 0, top: 0, right: 36, bottom: 12};
        const edgeMask = buildMask(0, 0, 38, 14, [edgeRect]);
        fillRect(edgePixels, w, 2, 2, 34, 12, [20, 20, 20, 255]);
        // 在 x=0..2, y=11..13 放贴左边的残墨（触发 nx < winX0 跳过与贴边不判 invalid）
        fillRect(edgePixels, w, 0, 11, 3, 14, [25, 25, 25, 255]);
        // 在顶边 x=10, y=0 处测试 ny < winY0 跳过，底边 y=h-1 处测试 ny >= winY1 跳过
        const topReachPixels = createCanvas(w, h, [252, 252, 252, 255]);
        setPx(topReachPixels, w, 20, 1, [251, 252, 252, 255]);
        const topReachRect: RepairMaskRect = {left: 4, top: 2, right: 40, bottom: 14};
        const topReachMask = buildMask(3, 1, 38, 14, [topReachRect]);
        fillRect(topReachPixels, w, 6, 2, 38, 12, [20, 20, 20, 255]);
        fillRect(topReachPixels, w, 12, 0, 14, 2, [25, 25, 25, 255]);
        const bottomEdgePixels = createCanvas(w, h, [252, 252, 252, 255]);
        setPx(bottomEdgePixels, w, 10, 9, [251, 252, 252, 255]);
        const bottomRect: RepairMaskRect = {left: 4, top: 10, right: 44, bottom: 24};
        const bottomMask = buildMask(2, 8, 42, 16, [bottomRect]);
        fillRect(bottomEdgePixels, w, 6, 10, 42, 22, [20, 20, 20, 255]);
        fillRect(bottomEdgePixels, w, 41, 8, 44, 10, [25, 25, 25, 255]);

        const resEdge = repairNearFlatImageCluster(edgePixels, w, h, edgeMask, 0, 0, 38, 14, [edgeRect]);
        expect(resEdge).toBeDefined();
        expect(edgePixels[(12 * w + 0) * 4]).toBeGreaterThan(240);
        expect(repairNearFlatImageCluster(topReachPixels, w, h, topReachMask, 3, 1, 38, 14, [topReachRect])).toBeDefined();
        expect(topReachPixels[(0 * w + 12) * 4]).toBeGreaterThan(240);
        const resBottom = repairNearFlatImageCluster(bottomEdgePixels, w, h, bottomMask, 2, 8, 42, 16, [bottomRect]);
        expect(resBottom).toBeDefined();
        expect(bottomEdgePixels[(8 * w + 43) * 4]).toBeGreaterThan(240);

        // 零噪无损纯色 PNG 满足极性/尺寸/连通守卫时也扫除紧邻上下沿的裁切残墨，并保留未与蒙版连通的外部像素
        const exactPng = createCanvas(w, h, [225, 225, 225, 255]);
        fillRect(exactPng, w, 6, 2, 38, 12, [25, 25, 25, 255]);
        fillRect(exactPng, w, 12, 0, 14, 2, [25, 25, 25, 255]);
        setPx(exactPng, w, 30, 0, [25, 25, 25, 255]); // 未与蒙版内墨迹连通，必须保留
        expect(repairNearFlatImageCluster(exactPng, w, h, topReachMask, 3, 1, 38, 14, [topReachRect])).toBeDefined();
        expect(exactPng[(0 * w + 12) * 4]).toBe(225);
        expect(exactPng[(0 * w + 30) * 4]).toBe(25);

        // 2. 中灰背景 + 深色正文墨迹 + 更亮的反极性外伸点（被极性校验保留）+ 非墨迹种子跳过
        const midPixels = createCanvas(70, 44, [130, 130, 130, 255]);
        setPx(midPixels, 70, 12, 11, [129, 130, 130, 255]);
        const midRect: RepairMaskRect = {left: 10, top: 12, right: 56, bottom: 26};
        const midMask = buildMask(9, 11, 48, 16, [midRect]);
        fillRect(midPixels, 70, 12, 12, 54, 26, [25, 25, 25, 255]);
        // 强亮反极性斑点（>130+24），应因极性相反被保留
        fillRect(midPixels, 70, 20, 26, 23, 28, [220, 220, 220, 255]);
        // 仅差 15 的轻度离群种子（进入 outlierSeeds，因 refined diff < 18 被跳过）
        setPx(midPixels, 70, 35, 26, [115, 115, 115, 255]);
        // 超大面积连通外伸团（触发 tail >= maxCompPixels）+ 阶梯状两矩形（覆盖 diagAdj 四个角与高度排序比较器）
        const bigBlob = createCanvas(100, 41, [252, 252, 252, 255]);
        setPx(bigBlob, 100, 12, 9, [251, 252, 252, 255]);
        const stepRects: RepairMaskRect[] = [
            {left: 10, top: 10, right: 44, bottom: 22},
            {left: 25, top: 22, right: 86, bottom: 36},
        ];
        const stepMask = buildMask(9, 9, 78, 28, stepRects);
        fillRect(bigBlob, 100, 12, 11, 42, 22, [20, 20, 20, 255]);
        fillRect(bigBlob, 100, 26, 22, 84, 36, [20, 20, 20, 255]);
        // winY1 === imageHeight(41) 不触发窗口外缘中止；仅 1px 宽颈部穿过 ring2(y=37)，下方 23x3=69 像素超过 maxCompPixels(67)
        setPx(bigBlob, 100, 50, 36, [30, 30, 30, 255]);
        setPx(bigBlob, 100, 50, 37, [30, 30, 30, 255]);
        fillRect(bigBlob, 100, 39, 38, 62, 41, [30, 30, 30, 255]);

        expect(repairNearFlatImageCluster(midPixels, 70, 44, midMask, 9, 11, 48, 16, [midRect])).toBeDefined();
        expect(midPixels[(27 * 70 + 21) * 4]).toBe(220);

        expect(repairNearFlatImageCluster(bigBlob, 100, 41, stepMask, 9, 9, 78, 28, stepRects)).toBeDefined();
        expect(bigBlob[(39 * 100 + 50) * 4]).toBe(30);

        // 3. clamp 排除部分种子 & clamp 为空窗口时仍正常完成填色
        const clamped = createCanvas(60, 40, [252, 252, 252, 255]);
        setPx(clamped, 60, 12, 9, [251, 252, 252, 255]);
        const cRect: RepairMaskRect = {left: 10, top: 10, right: 48, bottom: 22};
        const cMask = buildMask(9, 9, 40, 14, [cRect]);
        fillRect(clamped, 60, 12, 10, 46, 22, [20, 20, 20, 255]);
        fillRect(clamped, 60, 14, 22, 17, 24, [25, 25, 25, 255]);
        expect(repairNearFlatImageCluster(clamped, 60, 40, cMask, 9, 9, 40, 14, [cRect], {
            clamp: {x0: 25, y0: 9, x1: 48, y1: 26},
        })).toBeDefined();
        expect(clamped[(23 * 60 + 15) * 4]).toBe(25);

        const emptyClamp = createCanvas(60, 40, [252, 252, 252, 255]);
        setPx(emptyClamp, 60, 12, 9, [251, 252, 252, 255]);
        fillRect(emptyClamp, 60, 12, 10, 46, 22, [20, 20, 20, 255]);
        fillRect(emptyClamp, 60, 14, 22, 17, 24, [25, 25, 25, 255]);
        expect(repairNearFlatImageCluster(emptyClamp, 60, 40, cMask, 9, 9, 40, 14, [cRect], {
            clamp: {x0: 30, y0: 10, x1: 30, y1: 20},
        })).toBeDefined();

        // 4. 3×3×3 邻桶归并：底色横跨 0xEF(239)/0xF0(241) 量化边界时仍稳定聚合成近纯色底色，不混入差异 >12 的近邻桶
        const splitBins = createCanvas(60, 40, [239, 239, 239, 255]);
        for (let y = 0; y < 40; y++) {
            for (let x = 0; x < 60; x++) {
                const v = (x + y) % 2 === 0 ? 239 : 241;
                setPx(splitBins, 60, x, y, [v, v, v, 255]);
            }
        }
        fillRect(splitBins, 60, 14, 12, 44, 20, [25, 25, 25, 255]);
        setPx(splitBins, 60, 20, 9, [224, 224, 224, 255]); // 相邻 0xE0 桶但均值差 16 > 12，验证不混入
        const splitRes = repairNearFlatImageCluster(splitBins, 60, 40, cMask, 9, 9, 40, 14, [cRect]);
        expect(splitRes).toBeDefined();
        expect(splitBins[(16 * 60 + 25) * 4]).toBeGreaterThanOrEqual(239);
        expect(splitBins[(16 * 60 + 25) * 4]).toBeLessThanOrEqual(241);
    });

    it('3D 透视网格与多条向外延伸的细线纹理拒绝近纯色平铺，不抹平背景网格', () => {
        const w = 140, h = 80;
        const grid = createCanvas(w, h, [72, 72, 72, 255]);
        // 绘出横纵及略带透视倾斜的 1px 浅灰 3D 网格线（间隔 ~22px，外周内点仍 >90% 但多条线持续向外延伸）
        for (const baseX of [28, 52, 76, 100]) {
            for (let y = 0; y < h; y++) {
                const x = Math.min(w - 1, Math.max(0, baseX + Math.round((y - 40) * 0.25)));
                setPx(grid, w, x, y, [130, 130, 130, 255]);
            }
        }
        const rect: RepairMaskRect = {left: 20, top: 24, right: 112, bottom: 48};
        const mask = buildMask(19, 23, 94, 26, [rect]);
        fillRect(grid, w, 32, 30, 96, 42, [242, 242, 242, 255]);
        const before = grid.slice();

        expect(repairNearFlatImageCluster(grid, w, h, mask, 19, 23, 94, 26, [rect])).toBeUndefined();
        expect(grid).toEqual(before);

        // 仅水平延伸的 3 条网格线穿过左右侧（覆盖 scanSide 的左右两翼与出界短路）
        const hGrid = createCanvas(w, h, [72, 72, 72, 255]);
        for (const gy of [26, 36, 46]) {
            for (let x = 0; x < w; x++) setPx(hGrid, w, x, gy, [130, 130, 130, 255]);
        }
        fillRect(hGrid, w, 32, 30, 96, 42, [242, 242, 242, 255]);
        expect(repairNearFlatImageCluster(hGrid, w, h, mask, 19, 23, 94, 26, [rect])).toBeUndefined();
    });
});
