/**
 * @file tests/mangaDetectionHorizontalSplit.test.ts
 * 文件职责：验证水平 DBNet 检测框的 UI 边框拆分、背景阶跃拆分、宽死谷分栏拆分与前导下拉箭头裁切算法。
 * 主要内容：覆盖竖向边框延展、1px/2px 边框、无边框色阶、宽表列间距、多列连续拆分、缩放偏移映射，以及英文词距、I/l/| 字形、渐变背景和各类前导图标反例。
 * 模块边界：只测纯算法与像素只读不变量，不依赖 DOM、Canvas 或 ONNX 模型。
 */
import {describe, expect, it} from 'vitest';
import {
    splitHorizontalDetectionBox,
    splitHorizontalDetectionBoxWithBounds,
    type DetectionBBox,
    type HorizontalSplitPixels,
} from '@/src/features/image-translation/services/mangaDetectionHorizontalSplit';

function makeCanvas(width: number, height: number, fill: readonly [number, number, number] = [255, 255, 255]) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = fill[0];
        data[i + 1] = fill[1];
        data[i + 2] = fill[2];
        data[i + 3] = 255;
    }
    const paintRect = (x0: number, y0: number, x1: number, y1: number, color: readonly [number, number, number]) => {
        for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
            for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) {
                const offset = (y * width + x) * 4;
                data[offset] = color[0];
                data[offset + 1] = color[1];
                data[offset + 2] = color[2];
                data[offset + 3] = 255;
            }
        }
    };
    const pixels: HorizontalSplitPixels = {data, width, height};
    return {data, pixels, paintRect};
}

function makeProbMap(width: number, height: number, box: DetectionBBox, profile: (dx: number) => number): Float32Array {
    const probabilities = new Float32Array(width * height);
    for (let y = box.y0; y < box.y1; y++) {
        for (let x = box.x0; x < box.x1; x++) {
            probabilities[y * width + x] = profile(x - box.x0);
        }
    }
    return probabilities;
}

describe('水平检测框的 UI 边框与分栏拆分', () => {
    it('竖向 UI 边框拆开控件内外文本，并在右侧存在居中下拉箭头时裁去前导箭头', () => {
        const {data, pixels, paintRect} = makeCanvas(160, 60, [230, 230, 230]);
        // 右侧输入控件内部白底与 1px 灰色边框（上下延展超过文字框 >= 2px）
        paintRect(41, 12, 140, 44, [255, 255, 255]);
        paintRect(40, 12, 41, 44, [150, 150, 150]);
        // 左侧 "to" 笔画
        paintRect(14, 24, 28, 34, [30, 30, 30]);
        // 边框内紧邻居中下拉箭头 v（宽 6px，高 6px <= 0.55*16=9 且 <= 0.75*12=9，中心与框高中心一致）
        paintRect(45, 25, 51, 31, [90, 90, 90]);
        // >= max(4, round(16*0.28))=4px 空白后绘制正文 "End"（字符间内隙 2px，5 > 2*1.35）
        paintRect(56, 22, 66, 34, [25, 25, 25]);
        paintRect(68, 22, 78, 34, [25, 25, 25]);
        paintRect(80, 22, 95, 34, [25, 25, 25]);

        const box: DetectionBBox = {x0: 10, y0: 20, x1: 110, y1: 36};
        // DBNet 弱尾迹在边框处保持 0.28（< 0.35），箭头处为 0.55
        const probabilities = makeProbMap(160, 60, box, dx => {
            const x = box.x0 + dx;
            if (x >= 12 && x < 30) return 0.85;
            if (x >= 30 && x < 45) return 0.28;
            if (x >= 45 && x < 51) return 0.55;
            if (x >= 51 && x < 56) return 0.2;
            if (x >= 56 && x < 98) return 0.9;
            return 0.05;
        });
        const snapshot = data.slice();
        const withBounds = splitHorizontalDetectionBoxWithBounds(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels});
        expect(withBounds).toEqual([
            {bbox: {x0: 10, y0: 20, x1: 30, y1: 36}, hardBounds: {right: 40}},
            {bbox: {x0: 56, y0: 20, x1: 110, y1: 36}, hardBounds: {left: 52}},
        ]);
        const parts = splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels});
        expect(parts).toEqual([
            {x0: 10, y0: 20, x1: 30, y1: 36},
            {x0: 56, y0: 20, x1: 110, y1: 36},
        ]);
        expect(data).toEqual(snapshot);
    });

    it('2x Retina 控件内首字/首数字（| 14.75 g、| Infill、| 2 items）绝不被误裁为下拉箭头，真 2x 箭头与多边框硬边界正确保留', () => {
        const runRetina = (drawInside: (paint: ReturnType<typeof makeCanvas>['paintRect']) => void) => {
            const c = makeCanvas(280, 90, [230, 230, 230]);
            c.paintRect(61, 10, 260, 74, [255, 255, 255]);
            c.paintRect(60, 10, 61, 74, [140, 140, 140]);
            c.paintRect(16, 26, 46, 54, [25, 25, 25]);
            drawInside(c.paintRect);
            const box: DetectionBBox = {x0: 12, y0: 24, x1: 250, y1: 56}; // ph = 32
            const probs = makeProbMap(280, 90, box, dx => {
                const x = box.x0 + dx;
                return x < 48 || x >= 68 ? 0.9 : 0.25;
            });
            return splitHorizontalDetectionBoxWithBounds(box, {probabilities: probs, mapWidth: 280, mapHeight: 90, pixels: c.pixels});
        };

        // 2x Retina "| 14.75 g"：首字 '1' 高 22px（与后续数字同高），字距 4px -> 绝不裁去 '1'
        const numParts = runRetina(p => {
            p(68, 29, 76, 51, [20, 20, 20]); // '1'
            p(80, 29, 92, 51, [20, 20, 20]); // '4' (gap=4)
            p(96, 46, 100, 51, [20, 20, 20]); // '.' (gap=4)
            p(104, 29, 116, 51, [20, 20, 20]); // '7'
            p(120, 29, 132, 51, [20, 20, 20]); // '5'
        });
        expect(numParts[1]).toEqual({bbox: {x0: 68, y0: 24, x1: 250, y1: 56}, hardBounds: {left: 61}});

        // 2x Retina "| Infill"：首字 'I' 高 22px，字距 4px -> 绝不裁去 'I'
        const infillParts = runRetina(p => {
            p(68, 29, 73, 51, [20, 20, 20]); // 'I'
            p(77, 34, 90, 51, [20, 20, 20]); // 'n' (gap=4)
            p(93, 29, 102, 51, [20, 20, 20]); // 'f' (gap=3)
            p(105, 29, 110, 51, [20, 20, 20]); // 'i' (gap=3)
        });
        expect(infillParts[1]).toEqual({bbox: {x0: 68, y0: 24, x1: 250, y1: 56}, hardBounds: {left: 61}});

        // "| 2 items"：单个领先数字高 18px（即使后接 12px 大空格），高度与正文同高 -> 绝不裁去 '2'
        const twoItemsParts = runRetina(p => {
            p(68, 30, 80, 48, [20, 20, 20]); // '2' (h=18, > 0.55*32=18? 18<=18, but textInkHeight=18 -> 18 > 13.5!)
            p(92, 30, 100, 48, [20, 20, 20]); // 'i' (gap=12)
            p(103, 30, 114, 48, [20, 20, 20]); // 't' (gap=3)
        });
        expect(twoItemsParts[1]).toEqual({bbox: {x0: 68, y0: 24, x1: 250, y1: 56}, hardBounds: {left: 61}});

        // 小字号且等高首字（iconHeight=10 <= 0.55*32=18，但等于 textInkHeight=10 -> 10 > 7.5）绝不误裁
        const sameSmallHeight = runRetina(p => {
            p(68, 35, 76, 45, [20, 20, 20]);
            p(88, 35, 98, 45, [20, 20, 20]);
            p(101, 35, 112, 45, [20, 20, 20]);
        });
        expect(sameSmallHeight[1].bbox.x0).toBe(68);

        // 宽字距文本（gap=10 >= 9，但正文内隙中位数为 8px，10 <= 8*1.35=10.8）绝不误裁
        const wideTracked = runRetina(p => {
            p(68, 35, 76, 45, [20, 20, 20]); // h=10
            p(86, 28, 96, 52, [20, 20, 20]); // gap=10, textH=24
            p(104, 28, 114, 52, [20, 20, 20]); // inner gap=8
            p(122, 28, 132, 52, [20, 20, 20]); // inner gap=8
        });
        expect(wideTracked[1].bbox.x0).toBe(68);

        // 真 2x Retina 下拉箭头 "| v   End"：箭头居中且高 10px (<=18 且 <=22*0.75)，间距 10px (>=9 且 > 3*1.35) -> 精准裁切并带硬边界
        const retinaChevron = runRetina(p => {
            p(68, 35, 78, 45, [90, 90, 90]); // chevron v (w=10, h=10, center=39.5)
            p(88, 29, 102, 51, [20, 20, 20]); // 'E' (gap=10, h=22)
            p(105, 34, 118, 51, [20, 20, 20]); // 'n' (inner gap=3)
            p(121, 29, 134, 51, [20, 20, 20]); // 'd' (inner gap=3)
        });
        expect(retinaChevron).toEqual([
            {bbox: {x0: 12, y0: 24, x1: 48, y1: 56}, hardBounds: {right: 60}},
            {bbox: {x0: 88, y0: 24, x1: 250, y1: 56}, hardBounds: {left: 79}},
        ]);

        // 三段双边框 "A | B | C"：中间段同时携带左右硬边界
        const multi = makeCanvas(220, 60, [255, 255, 255]);
        multi.paintRect(60, 10, 61, 46, [120, 120, 120]);
        multi.paintRect(130, 10, 131, 46, [120, 120, 120]);
        const multiBox: DetectionBBox = {x0: 10, y0: 20, x1: 200, y1: 36};
        const multiProbs = makeProbMap(220, 60, multiBox, dx => {
            const x = multiBox.x0 + dx;
            if ((x >= 52 && x < 68) || (x >= 122 && x < 138)) return 0.25;
            return 0.9;
        });
        expect(splitHorizontalDetectionBoxWithBounds(multiBox, {probabilities: multiProbs, mapWidth: 220, mapHeight: 60, pixels: multi.pixels})).toEqual([
            {bbox: {x0: 10, y0: 20, x1: 52, y1: 36}, hardBounds: {right: 60}},
            {bbox: {x0: 68, y0: 20, x1: 122, y1: 36}, hardBounds: {left: 61, right: 130}},
            {bbox: {x0: 138, y0: 20, x1: 200, y1: 36}, hardBounds: {left: 131}},
        ]);
    });

    it('支持 2px 边框、单向向下或向上延展，以及无箭头时紧贴正文起点', () => {
        for (const direction of ['above', 'below'] as const) {
            const {pixels, paintRect} = makeCanvas(160, 60, [255, 255, 255]);
            const top = direction === 'above' ? 14 : 20;
            const bottom = direction === 'below' ? 42 : 36;
            paintRect(50, top, 52, bottom, [100, 100, 100]);
            paintRect(14, 22, 42, 34, [20, 20, 20]);
            paintRect(58, 22, 102, 34, [20, 20, 20]);
            const box: DetectionBBox = {x0: 10, y0: 20, x1: 110, y1: 36};
            const probabilities = makeProbMap(160, 60, box, dx => {
                const x = box.x0 + dx;
                return x < 44 || x >= 58 ? 0.88 : 0.22;
            });
            expect(splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels})).toEqual([
                {x0: 10, y0: 20, x1: 44, y1: 36},
                {x0: 58, y0: 20, x1: 110, y1: 36},
            ]);
        }
    });

    it('无边框的背景色阶跃（含直接阶跃与 1px 抗锯齿过渡）可拆分，平滑渐变和微小色差不拆分', () => {
        const box: DetectionBBox = {x0: 10, y0: 20, x1: 110, y1: 36};
        const probabilities = makeProbMap(160, 60, box, dx => {
            const x = box.x0 + dx;
            return x < 45 || x >= 55 ? 0.9 : 0.28;
        });
        // 纯无边框直接阶跃（灰 -> 白，无中间边框列，走背景阶跃路径）
        const directStep = makeCanvas(160, 60, [224, 224, 224]);
        directStep.paintRect(50, 0, 160, 60, [255, 255, 255]);
        expect(splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels: directStep.pixels})).toEqual([
            {x0: 10, y0: 20, x1: 45, y1: 36},
            {x0: 55, y0: 20, x1: 110, y1: 36},
        ]);

        // 含 1px 抗锯齿过渡列的背景阶跃
        const step = makeCanvas(160, 60, [224, 224, 224]);
        step.paintRect(50, 0, 160, 60, [255, 255, 255]);
        step.paintRect(49, 0, 50, 60, [240, 240, 240]); // 1px AA 过渡
        const split = splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels: step.pixels});
        expect(split).toEqual([
            {x0: 10, y0: 20, x1: 45, y1: 36},
            {x0: 55, y0: 20, x1: 110, y1: 36},
        ]);

        // 平滑线性渐变（每列变化 2，总体跨谷差 > 24 但无突变阶跃）不拆分
        const gradient = makeCanvas(160, 60, [200, 200, 200]);
        for (let x = 40; x < 65; x++) {
            const v = 200 + (x - 40) * 2;
            gradient.paintRect(x, 0, x + 1, 60, [v, v, v]);
        }
        gradient.paintRect(65, 0, 160, 60, [250, 250, 250]);
        expect(splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels: gradient.pixels})).toEqual([box]);

        // 框紧贴图像顶边 (y0=0) 与底边 (y1=height) 时，条带背景采样跳过越界行且正确拆分背景阶跃
        const edgeStep = makeCanvas(160, 16, [224, 224, 224]);
        edgeStep.paintRect(50, 0, 160, 16, [255, 255, 255]);
        const edgeBox: DetectionBBox = {x0: 10, y0: 0, x1: 110, y1: 16};
        const edgeProbs = makeProbMap(160, 16, edgeBox, dx => (edgeBox.x0 + dx < 45 || edgeBox.x0 + dx >= 55 ? 0.9 : 0.25));
        expect(splitHorizontalDetectionBox(edgeBox, {probabilities: edgeProbs, mapWidth: 160, mapHeight: 16, pixels: edgeStep.pixels})).toEqual([
            {x0: 10, y0: 0, x1: 45, y1: 16},
            {x0: 55, y0: 0, x1: 110, y1: 16},
        ]);

        // 背景色差不足 L1 < 24 不拆分
        const tiny = makeCanvas(160, 60, [250, 250, 250]);
        tiny.paintRect(50, 0, 160, 60, [255, 255, 255]);
        expect(splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels: tiny.pixels})).toEqual([box]);
    });

    it('宽 DBNet 死谷拆开多列表格栏，但绝不拆开正常英文词距', () => {
        // h = 16 -> minDeadWidth = max(5, round(16 * 0.65)) = 10
        const box: DetectionBBox = {x0: 10, y0: 20, x1: 190, y1: 36};
        // 三列：Flushed (10..50) | 18px 死谷 | Tower (68..110) | 16px 死谷 | Total (126..180)
        const tableProbs = makeProbMap(200, 60, box, dx => {
            const x = box.x0 + dx;
            if (x < 50 || (x >= 68 && x < 110) || x >= 126) return 0.92;
            return 0.05;
        });
        expect(splitHorizontalDetectionBox(box, {probabilities: tableProbs, mapWidth: 200, mapHeight: 60})).toEqual([
            {x0: 10, y0: 20, x1: 50, y1: 36},
            {x0: 68, y0: 20, x1: 110, y1: 36},
            {x0: 126, y0: 20, x1: 190, y1: 36},
        ]);

        // 正常英文词距（宽 6px < 10px，且无边框/背景阶跃）保持整行不拆
        const normalSpace = makeProbMap(200, 60, box, dx => {
            const x = box.x0 + dx;
            if (x >= 50 && x < 56) return 0.08;
            return 0.9;
        });
        expect(splitHorizontalDetectionBox(box, {probabilities: normalSpace, mapWidth: 200, mapHeight: 60})).toEqual([box]);

        // 弱谷但始终 >= 0.15 不满足死谷条件；多段 <0.15 子段中取最长段
        const shallowValley = makeProbMap(200, 60, box, dx => {
            const x = box.x0 + dx;
            if (x >= 50 && x < 80) return 0.2;
            return 0.9;
        });
        expect(splitHorizontalDetectionBox(box, {probabilities: shallowValley, mapWidth: 200, mapHeight: 60})).toEqual([box]);

        const twoSubDeadRuns = makeProbMap(200, 60, box, dx => {
            const x = box.x0 + dx;
            if (x >= 50 && x < 62) return 0.05; // 12px dead run (longest)
            if (x >= 62 && x < 65) return 0.2;  // bump inside valley
            if (x >= 65 && x < 70) return 0.05; // 5px dead run (shorter)
            return 0.9;
        });
        expect(splitHorizontalDetectionBox(box, {probabilities: twoSubDeadRuns, mapWidth: 200, mapHeight: 60})).toEqual([
            {x0: 10, y0: 20, x1: 50, y1: 36},
            {x0: 62, y0: 20, x1: 190, y1: 36},
        ]);
    });

    it('绝不把 I/l/| 等竖直字形或断裂伪竖线误判为 UI 边框', () => {
        const box: DetectionBBox = {x0: 10, y0: 20, x1: 110, y1: 36};
        const probabilities = makeProbMap(160, 60, box, dx => {
            const x = box.x0 + dx;
            return x < 46 || x >= 54 ? 0.9 : 0.2;
        });
        // 竖线仅在 [y0, y1) 内，不向上下延展 >= 2px（对应 I/l/| 字形）
        const glyphPipe = makeCanvas(160, 60, [255, 255, 255]);
        glyphPipe.paintRect(50, 20, 51, 36, [20, 20, 20]);
        expect(splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels: glyphPipe.pixels})).toEqual([box]);

        // 断裂竖线（框内连续覆盖不足 90%）不触发边框拆分
        const brokenLine = makeCanvas(160, 60, [255, 255, 255]);
        brokenLine.paintRect(50, 14, 51, 26, [20, 20, 20]);
        brokenLine.paintRect(50, 30, 51, 42, [20, 20, 20]);
        expect(splitHorizontalDetectionBox(box, {probabilities, mapWidth: 160, mapHeight: 60, pixels: brokenLine.pixels})).toEqual([box]);
    });

    it('前导图标裁切仅接受紧邻边框、居中、紧凑、与正文隔离 >= 3px 且保留强峰的图标', () => {
        const box: DetectionBBox = {x0: 10, y0: 20, x1: 110, y1: 36};
        const baseProbs = makeProbMap(160, 60, box, dx => {
            const x = box.x0 + dx;
            return x < 30 || x >= 45 ? 0.9 : 0.25;
        });
        const setup = (drawRight: (paint: ReturnType<typeof makeCanvas>['paintRect']) => void, probs = baseProbs) => {
            const c = makeCanvas(160, 60, [230, 230, 230]);
            c.paintRect(41, 12, 150, 44, [255, 255, 255]);
            c.paintRect(40, 12, 41, 44, [140, 140, 140]);
            c.paintRect(14, 24, 28, 34, [20, 20, 20]);
            drawRight(c.paintRect);
            return splitHorizontalDetectionBox(box, {probabilities: probs, mapWidth: 160, mapHeight: 60, pixels: c.pixels});
        };

        // 1px 噪点 (iconWidth < 2) 不裁
        expect(setup(p => { p(45, 26, 46, 30, [20, 20, 20]); p(55, 22, 90, 34, [20, 20, 20]); })[1].x0).toBe(45);
        // 离边框过远 (iconStart > max(8, ph*0.6)=10) 不裁
        expect(setup(p => { p(55, 26, 60, 30, [20, 20, 20]); p(68, 22, 95, 34, [20, 20, 20]); })[1].x0).toBe(45);
        // 全高字母 I (iconHeight > ph*0.75) 不裁
        expect(setup(p => { p(45, 21, 48, 35, [20, 20, 20]); p(55, 22, 90, 34, [20, 20, 20]); })[1].x0).toBe(45);
        // 偏离垂直中心（底部污点）不裁
        expect(setup(p => { p(45, 32, 50, 35, [20, 20, 20]); p(56, 22, 90, 34, [20, 20, 20]); })[1].x0).toBe(45);
        // 与正文间距 < 3px（正常字距）不裁
        expect(setup(p => { p(45, 26, 50, 30, [20, 20, 20]); p(52, 22, 90, 34, [20, 20, 20]); })[1].x0).toBe(45);
        // 仅有孤立图标无后续正文不裁
        expect(setup(p => { p(45, 26, 50, 30, [20, 20, 20]); })[1].x0).toBe(45);
        // 裁后无 >= 0.3 强峰不裁
        const weakTailProbs = makeProbMap(160, 60, box, dx => {
            const x = box.x0 + dx;
            if (x < 30 || (x >= 45 && x < 51)) return 0.9;
            return 0.2;
        });
        expect(setup(p => { p(45, 26, 50, 30, [20, 20, 20]); p(56, 22, 90, 34, [20, 20, 20]); }, weakTailProbs)[1].x0).toBe(45);
        // 右侧剩余宽度不足 8px 不进入图标裁切
        const shortRightBox: DetectionBBox = {x0: 10, y0: 20, x1: 47, y1: 36};
        const shortProbs = makeProbMap(160, 60, shortRightBox, dx => {
            const x = shortRightBox.x0 + dx;
            return x < 30 || x >= 44 ? 0.9 : 0.25;
        });
        const shortCanvas = makeCanvas(160, 60, [230, 230, 230]);
        shortCanvas.paintRect(41, 12, 150, 44, [255, 255, 255]);
        shortCanvas.paintRect(40, 12, 41, 44, [140, 140, 140]);
        expect(splitHorizontalDetectionBox(shortRightBox, {probabilities: shortProbs, mapWidth: 160, mapHeight: 60, pixels: shortCanvas.pixels})).toEqual([
            {x0: 10, y0: 20, x1: 30, y1: 36},
            {x0: 44, y0: 20, x1: 47, y1: 36},
        ]);
    });

    it('支持瓦片偏移与缩放像素映射，并安全忽略非法、非水平或单侧无峰输入', () => {
        // offset + scale 映射
        const scaled = makeCanvas(300, 120, [230, 230, 230]);
        scaled.paintRect(101, 20, 280, 100, [255, 255, 255]);
        scaled.paintRect(100, 20, 101, 100, [120, 120, 120]);
        const box: DetectionBBox = {x0: 10, y0: 20, x1: 110, y1: 36};
        const probs = makeProbMap(160, 60, box, dx => {
            const x = box.x0 + dx;
            return x < 35 || x >= 48 ? 0.9 : 0.25;
        });
        const scaledPixels: HorizontalSplitPixels = {
            data: scaled.data, width: 300, height: 120, offsetX: 20, offsetY: 10, scale: 2,
        };
        expect(splitHorizontalDetectionBox(box, {probabilities: probs, mapWidth: 160, mapHeight: 60, pixels: scaledPixels})).toEqual([
            {x0: 10, y0: 20, x1: 35, y1: 36},
            {x0: 48, y0: 20, x1: 110, y1: 36},
        ]);

        // 无效参数、竖框、细框、越界框、无双侧强峰、无效像素缓冲及贴边谷
        expect(splitHorizontalDetectionBox(box, {probabilities: new Float32Array(1), mapWidth: 160, mapHeight: 60})).toEqual([box]);
        expect(splitHorizontalDetectionBox(box, {probabilities: probs, mapWidth: 0, mapHeight: 60})).toEqual([box]);
        expect(splitHorizontalDetectionBox({x0: -1, y0: 20, x1: 50, y1: 36}, {probabilities: probs, mapWidth: 160, mapHeight: 60})).toEqual([{x0: -1, y0: 20, x1: 50, y1: 36}]);
        expect(splitHorizontalDetectionBox({x0: 10, y0: 20, x1: 30, y1: 36}, {probabilities: probs, mapWidth: 160, mapHeight: 60})).toEqual([{x0: 10, y0: 20, x1: 30, y1: 36}]);
        expect(splitHorizontalDetectionBox({x0: 10, y0: 20, x1: 50, y1: 23}, {probabilities: probs, mapWidth: 160, mapHeight: 60})).toEqual([{x0: 10, y0: 20, x1: 50, y1: 23}]);

        // 单侧无强峰不拆
        const oneSideProbs = makeProbMap(160, 60, box, dx => (dx < 20 ? 0.9 : 0.05));
        expect(splitHorizontalDetectionBox(box, {probabilities: oneSideProbs, mapWidth: 160, mapHeight: 60})).toEqual([box]);
        const rightOnlyProbs = makeProbMap(160, 60, box, dx => (dx > 60 ? 0.9 : 0.05));
        expect(splitHorizontalDetectionBox(box, {probabilities: rightOnlyProbs, mapWidth: 160, mapHeight: 60})).toEqual([box]);

        // 非法 pixels 回退为仅概率模式（不崩）
        expect(splitHorizontalDetectionBox(box, {
            probabilities: probs, mapWidth: 160, mapHeight: 60,
            pixels: {data: new Uint8ClampedArray(4), width: 10, height: 10},
        })).toEqual([box]);

        // 像素缩放后高度 < 4 或侧翼贴边跳过像素判定
        expect(splitHorizontalDetectionBox(box, {
            probabilities: probs, mapWidth: 160, mapHeight: 60,
            pixels: {data: scaled.data, width: 300, height: 120, offsetY: 118, scale: 1},
        })).toEqual([box]);
        expect(splitHorizontalDetectionBox(box, {
            probabilities: probs, mapWidth: 160, mapHeight: 60,
            pixels: {data: scaled.data, width: 300, height: 120, offsetX: -40, scale: 1},
        })).toEqual([box]);
        expect(splitHorizontalDetectionBox(box, {
            probabilities: probs, mapWidth: 160, mapHeight: 60,
            pixels: {data: scaled.data, width: 300, height: 120, offsetX: 260, scale: 1},
        })).toEqual([box]);
    });

    it('裁去无彩正文右侧紧邻的独立高饱和彩色认证徽章及附带徽章，同时不误裁彩色正文或过紧/过窄片段', () => {
        // 1. 典型用户名 + 粉红认证徽章 + 附带深色徽章：裁去两个尾部徽章并保留右硬边界
        const c = makeCanvas(220, 60, [255, 255, 255]);
        // 无彩正文 "Donald J. Trump"（多个暗灰列段）
        c.paintRect(16, 20, 32, 36, [25, 25, 25]);
        c.paintRect(36, 20, 56, 36, [25, 25, 25]);
        c.paintRect(62, 20, 96, 36, [25, 25, 25]);
        // 粉红认证标（gap=6px，w=14px，高饱和）
        c.paintRect(102, 21, 116, 35, [235, 58, 128]);
        // 紧随其后的深色 "+" 附带徽章（w=12px）
        c.paintRect(122, 21, 134, 35, [28, 30, 34]);
        const box: DetectionBBox = {x0: 12, y0: 18, x1: 140, y1: 38};
        const probs = makeProbMap(220, 60, box, () => 0.9);
        const trimmed = splitHorizontalDetectionBoxWithBounds(box, {probabilities: probs, mapWidth: 220, mapHeight: 60, pixels: c.pixels});
        expect(trimmed).toHaveLength(1);
        expect(trimmed[0].bbox).toEqual({x0: 12, y0: 18, x1: 96, y1: 38});
        expect(trimmed[0].hardBounds).toEqual({right: 101});

        // 2. 多段竖边框拆分后，前段已自带 hardBounds.right，裁徽章后取较小右硬边界
        const splitC = makeCanvas(260, 60, [255, 255, 255]);
        splitC.paintRect(16, 20, 34, 36, [25, 25, 25]);
        splitC.paintRect(38, 20, 66, 36, [25, 25, 25]);
        splitC.paintRect(72, 21, 86, 35, [30, 144, 255]); // 蓝标
        splitC.paintRect(110, 10, 111, 50, [120, 120, 120]); // 竖边框
        splitC.paintRect(130, 20, 220, 36, [25, 25, 25]);
        const splitBox: DetectionBBox = {x0: 12, y0: 18, x1: 230, y1: 38};
        const splitProbs = makeProbMap(260, 60, splitBox, dx => {
            const x = splitBox.x0 + dx;
            return x >= 102 && x < 118 ? 0.2 : 0.9;
        });
        const splitParts = splitHorizontalDetectionBoxWithBounds(splitBox, {probabilities: splitProbs, mapWidth: 260, mapHeight: 60, pixels: splitC.pixels});
        expect(splitParts[0].bbox.x1).toBe(66);
        expect(splitParts[0].hardBounds?.right).toBe(71);

        // 3. 边界守护：高饱和彩色正文不误裁、过小/过宽/过窄/过紧/墨迹不足/仅剩过短正文均保持原框
        const coloredBody = makeCanvas(200, 60, [255, 255, 255]);
        coloredBody.paintRect(16, 20, 42, 36, [220, 40, 60]);
        coloredBody.paintRect(48, 20, 76, 36, [220, 40, 60]);
        coloredBody.paintRect(84, 21, 96, 35, [30, 144, 255]);
        const coloredBox: DetectionBBox = {x0: 12, y0: 18, x1: 110, y1: 38};
        const coloredProbs = makeProbMap(200, 60, coloredBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(coloredBox, {probabilities: coloredProbs, mapWidth: 200, mapHeight: 60, pixels: coloredBody.pixels}))
            .toEqual([{bbox: coloredBox}]);

        // 细间距(gap=1)、墨迹过少(total<12)、窄段(runW<4)、宽段(runW>maxBadgeW) 均不触发裁剪
        const edgeCases = makeCanvas(260, 60, [255, 255, 255]);
        edgeCases.paintRect(16, 20, 44, 36, [25, 25, 25]);
        edgeCases.paintRect(50, 20, 113, 36, [25, 25, 25]);
        edgeCases.paintRect(114, 21, 126, 35, [235, 58, 128]); // gap=1 (<2) 且 run.start=102 >= minTailX=99
        edgeCases.paintRect(131, 21, 137, 22, [235, 58, 128]); // total=6 (<12)
        edgeCases.paintRect(143, 21, 145, 35, [235, 58, 128]); // runW=2 (<4)
        edgeCases.paintRect(151, 21, 205, 35, [235, 58, 128]); // runW=54 (> maxBadgeW=48)
        const edgeBox: DetectionBBox = {x0: 12, y0: 18, x1: 210, y1: 38};
        const edgeProbs = makeProbMap(260, 60, edgeBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(edgeBox, {probabilities: edgeProbs, mapWidth: 260, mapHeight: 60, pixels: edgeCases.pixels}))
            .toEqual([{bbox: edgeBox}]);

        // 正文过短（newX1 <= box.x0 + h）或正文像素不足（bodyTotal < 20）不裁剪
        const shortBody = makeCanvas(160, 60, [255, 255, 255]);
        shortBody.paintRect(14, 20, 18, 24, [25, 25, 25]);
        shortBody.paintRect(21, 20, 25, 24, [25, 25, 25]);
        shortBody.paintRect(66, 21, 78, 35, [235, 58, 128]);
        const shortBox: DetectionBBox = {x0: 12, y0: 18, x1: 86, y1: 38};
        const shortProbs = makeProbMap(160, 60, shortBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(shortBox, {probabilities: shortProbs, mapWidth: 160, mapHeight: 60, pixels: shortBody.pixels}))
            .toEqual([{bbox: shortBox}]);

        const shortX1Body = makeCanvas(160, 60, [255, 255, 255]);
        shortX1Body.paintRect(14, 20, 20, 36, [25, 25, 25]);
        shortX1Body.paintRect(22, 20, 28, 36, [25, 25, 25]);
        shortX1Body.paintRect(66, 21, 78, 35, [235, 58, 128]);
        expect(splitHorizontalDetectionBoxWithBounds(shortBox, {probabilities: shortProbs, mapWidth: 160, mapHeight: 60, pixels: shortX1Body.pixels}))
            .toEqual([{bbox: shortBox}]);
    });

    it('裁去正文左侧彩色色块图例、实心方块、超大线框图标与独立下拉箭头，并写入左硬边界', () => {
        // 1. 深色面板左侧彩色图例方块（■ Travel）+ 白色实心方块（■ Seams）
        const dark = makeCanvas(220, 60, [48, 48, 48]);
        dark.paintRect(14, 21, 26, 33, [40, 110, 235]); // 蓝色色块 12x12
        dark.paintRect(33, 21, 47, 35, [235, 235, 235]); // 'T'
        dark.paintRect(50, 23, 66, 35, [235, 235, 235]); // 'ra'
        dark.paintRect(69, 21, 90, 35, [235, 235, 235]); // 'vel'
        const darkBox: DetectionBBox = {x0: 12, y0: 18, x1: 96, y1: 38};
        const darkProbs = makeProbMap(220, 60, darkBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(darkBox, {probabilities: darkProbs, mapWidth: 220, mapHeight: 60, pixels: dark.pixels})).toEqual([
            {bbox: {x0: 33, y0: 18, x1: 96, y1: 38}, hardBounds: {left: 27}},
        ]);

        // 无彩实心白方块（■ Seams），单正文段覆盖 innerGaps.length === 0 与有内隙两种分支
        const whiteSwatch = makeCanvas(220, 60, [48, 48, 48]);
        whiteSwatch.paintRect(14, 22, 24, 32, [240, 240, 240]); // 10x10 实心白方块
        whiteSwatch.paintRect(32, 21, 52, 35, [235, 235, 235]); // 'Se'
        whiteSwatch.paintRect(55, 21, 86, 35, [235, 235, 235]); // 'ams' (innerGap=3, gap=8 > 3*1.35)
        expect(splitHorizontalDetectionBoxWithBounds(darkBox, {probabilities: darkProbs, mapWidth: 220, mapHeight: 60, pixels: whiteSwatch.pixels})).toEqual([
            {bbox: {x0: 32, y0: 18, x1: 96, y1: 38}, hardBounds: {left: 25}},
        ]);

        const singleBodySwatch = makeCanvas(220, 60, [48, 48, 48]);
        singleBodySwatch.paintRect(14, 22, 24, 32, [240, 240, 240]);
        singleBodySwatch.paintRect(32, 21, 86, 35, [235, 235, 235]); // innerGaps.length === 0
        expect(splitHorizontalDetectionBoxWithBounds(darkBox, {probabilities: darkProbs, mapWidth: 220, mapHeight: 60, pixels: singleBodySwatch.pixels})).toEqual([
            {bbox: {x0: 32, y0: 18, x1: 96, y1: 38}, hardBounds: {left: 25}},
        ]);

        // 2. 左侧超大空心单选圆图标（( ) Convenient Mode）：高度 18px >= ceil(12*1.15)=14，宽度 14px >= round(12*0.85)=10
        const radio = makeCanvas(240, 60, [255, 255, 255]);
        radio.paintRect(14, 19, 28, 21, [140, 140, 140]);
        radio.paintRect(14, 35, 28, 37, [140, 140, 140]);
        radio.paintRect(14, 19, 16, 37, [140, 140, 140]);
        radio.paintRect(26, 19, 28, 37, [140, 140, 140]);
        radio.paintRect(36, 22, 60, 34, [30, 30, 30]); // text h=12
        radio.paintRect(63, 22, 110, 34, [30, 30, 30]); // innerGap=3, gap=8 > 3*1.4
        const radioBox: DetectionBBox = {x0: 12, y0: 18, x1: 120, y1: 38};
        const radioProbs = makeProbMap(240, 60, radioBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(radioBox, {probabilities: radioProbs, mapWidth: 240, mapHeight: 60, pixels: radio.pixels})).toEqual([
            {bbox: {x0: 36, y0: 18, x1: 120, y1: 38}, hardBounds: {left: 29}},
        ]);

        // 3. 独立未拆分的下拉框前导 V 形箭头（[ v Auto ]，空心 V 笔画非实心方块）
        const dropdown = makeCanvas(200, 60, [255, 255, 255]);
        dropdown.paintRect(16, 25, 18, 27, [120, 120, 120]); // V 左臂
        dropdown.paintRect(18, 28, 20, 31, [120, 120, 120]); // V 尖端
        dropdown.paintRect(20, 25, 22, 27, [120, 120, 120]); // V 右臂
        dropdown.paintRect(30, 21, 44, 35, [30, 30, 30]);
        dropdown.paintRect(47, 21, 74, 35, [30, 30, 30]);
        const dropBox: DetectionBBox = {x0: 12, y0: 18, x1: 84, y1: 38};
        const dropProbs = makeProbMap(200, 60, dropBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(dropBox, {probabilities: dropProbs, mapWidth: 200, mapHeight: 60, pixels: dropdown.pixels})).toEqual([
            {bbox: {x0: 30, y0: 18, x1: 84, y1: 38}, hardBounds: {left: 23}},
        ]);

        // 4. 竖边框拆分后右侧仍紧跟彩色方块（■ 1），合并已有 hardBounds.left 取较大值
        const splitSwatch = makeCanvas(240, 60, [48, 48, 48]);
        splitSwatch.paintRect(14, 21, 40, 35, [235, 235, 235]);
        splitSwatch.paintRect(50, 10, 51, 48, [120, 120, 120]); // 竖边框
        splitSwatch.paintRect(58, 21, 70, 33, [30, 190, 60]); // 绿色方块
        splitSwatch.paintRect(78, 21, 130, 35, [235, 235, 235]);
        const splitBox: DetectionBBox = {x0: 10, y0: 18, x1: 140, y1: 38};
        const splitProbs = makeProbMap(240, 60, splitBox, dx => {
            const x = splitBox.x0 + dx;
            return x >= 44 && x < 56 ? 0.2 : 0.9;
        });
        const splitParts = splitHorizontalDetectionBoxWithBounds(splitBox, {probabilities: splitProbs, mapWidth: 240, mapHeight: 60, pixels: splitSwatch.pixels});
        expect(splitParts[1]).toEqual({bbox: {x0: 78, y0: 18, x1: 140, y1: 38}, hardBounds: {left: 71}});

        // 5. 前导色块裁切后右半无强峰或剩余过窄时不误裁
        const weakBodyProbs = makeProbMap(220, 60, darkBox, dx => (darkBox.x0 + dx < 28 ? 0.9 : 0.1));
        expect(splitHorizontalDetectionBoxWithBounds(darkBox, {probabilities: weakBodyProbs, mapWidth: 220, mapHeight: 60, pixels: dark.pixels})).toEqual([
            {bbox: darkBox},
        ]);
    });

    it('裁去正文右侧独立下拉箭头 v 或超大尾部堆叠图标，同时保护右硬边界与反例不误裁', () => {
        // 1. 右侧下拉箭头 v（[ Default   v ]）
        const trailingChevron = makeCanvas(220, 60, [255, 255, 255]);
        trailingChevron.paintRect(16, 21, 40, 35, [30, 30, 30]);
        trailingChevron.paintRect(43, 21, 74, 35, [30, 30, 30]);
        trailingChevron.paintRect(86, 25, 92, 31, [120, 120, 120]); // 居中 6x6 chevron, gap=12
        const box: DetectionBBox = {x0: 12, y0: 18, x1: 96, y1: 38};
        const probs = makeProbMap(220, 60, box, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(box, {probabilities: probs, mapWidth: 220, mapHeight: 60, pixels: trailingChevron.pixels})).toEqual([
            {bbox: {x0: 12, y0: 18, x1: 74, y1: 38}, hardBounds: {right: 85}},
        ]);

        // 2. 右侧超大三层堆叠图标（Custom Mode [stack]），单段正文覆盖 innerGaps.length === 0
        const trailingStack = makeCanvas(240, 60, [255, 255, 255]);
        trailingStack.paintRect(16, 22, 82, 34, [30, 30, 30]); // text h=12
        trailingStack.paintRect(92, 19, 106, 21, [110, 110, 110]); // stack top
        trailingStack.paintRect(92, 27, 106, 29, [110, 110, 110]); // stack mid
        trailingStack.paintRect(92, 35, 106, 37, [110, 110, 110]); // stack bot (h=18 >= ceil(12*1.15)=14)
        const stackBox: DetectionBBox = {x0: 12, y0: 18, x1: 110, y1: 38};
        const stackProbs = makeProbMap(240, 60, stackBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(stackBox, {probabilities: stackProbs, mapWidth: 240, mapHeight: 60, pixels: trailingStack.pixels})).toEqual([
            {bbox: {x0: 12, y0: 18, x1: 82, y1: 38}, hardBounds: {right: 91}},
        ]);

        // 3. 竖边框拆分后左段已带 hardBounds.right，尾部箭头裁切时取较小右硬边界
        const splitRight = makeCanvas(240, 60, [255, 255, 255]);
        splitRight.paintRect(16, 21, 66, 35, [30, 30, 30]);
        splitRight.paintRect(76, 25, 82, 31, [120, 120, 120]); // 尾部 chevron
        splitRight.paintRect(104, 10, 105, 48, [120, 120, 120]); // 竖边框
        splitRight.paintRect(120, 21, 200, 35, [30, 30, 30]);
        const srBox: DetectionBBox = {x0: 12, y0: 18, x1: 210, y1: 38};
        const srProbs = makeProbMap(240, 60, srBox, dx => {
            const x = srBox.x0 + dx;
            return x >= 94 && x < 112 ? 0.2 : 0.9;
        });
        const srParts = splitHorizontalDetectionBoxWithBounds(srBox, {probabilities: srProbs, mapWidth: 240, mapHeight: 60, pixels: splitRight.pixels});
        expect(srParts[0]).toEqual({bbox: {x0: 12, y0: 18, x1: 66, y1: 38}, hardBounds: {right: 75}});

        // 4. 边界守护：左侧正文无强峰、或尾部图标远离右缘、或左侧正文过短时不误裁
        const weakLeftProbs = makeProbMap(220, 60, box, dx => (box.x0 + dx >= 84 ? 0.9 : 0.1));
        expect(splitHorizontalDetectionBoxWithBounds(box, {probabilities: weakLeftProbs, mapWidth: 220, mapHeight: 60, pixels: trailingChevron.pixels})).toEqual([
            {bbox: box},
        ]);

        const farFromRightBox: DetectionBBox = {x0: 12, y0: 18, x1: 120, y1: 38}; // pw - last.end = 28 > 12
        const farProbs = makeProbMap(220, 60, farFromRightBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(farFromRightBox, {probabilities: farProbs, mapWidth: 220, mapHeight: 60, pixels: trailingChevron.pixels})).toEqual([
            {bbox: farFromRightBox},
        ]);

        const tinyLeftBody = makeCanvas(220, 60, [255, 255, 255]);
        tinyLeftBody.paintRect(16, 21, 24, 24, [30, 30, 30]); // total < 20 & span < 18
        tinyLeftBody.paintRect(86, 25, 92, 31, [120, 120, 120]);
        expect(splitHorizontalDetectionBoxWithBounds(box, {probabilities: probs, mapWidth: 220, mapHeight: 60, pixels: tinyLeftBody.pixels})).toEqual([
            {bbox: box},
        ]);
    });

    it('紧邻留白区外的下拉箭头、单选圆、多弧线轴与尾部堆叠图标写入硬边界，且框内多弧线轴图标正确裁切', () => {
        // 1. 02/03 紧框外的左侧下拉箭头 v（x=40..50）与紧框右侧堆叠图标（x=166..182），紧框本身为 x0=56..160
        const adj = makeCanvas(240, 60, [255, 255, 255]);
        // 左侧下拉箭头 v（高 6px 居中，距 x0=56 间隔 6px）
        adj.paintRect(40, 25, 50, 31, [150, 150, 150]);
        // 正文文字 "Same as Global"
        adj.paintRect(58, 21, 158, 35, [25, 25, 25]);
        // 右侧三层堆叠图标（16x16，距 x1=160 间隔 6px）
        adj.paintRect(166, 20, 182, 36, [110, 110, 110]);
        const tightBox: DetectionBBox = {x0: 56, y0: 18, x1: 160, y1: 38};
        const tightProbs = makeProbMap(240, 60, tightBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: tightProbs, mapWidth: 240, mapHeight: 60, pixels: adj.pixels})).toEqual([
            {bbox: tightBox, hardBounds: {left: 51, right: 165}},
        ]);

        // 2. 左右首尾各有 1px 笔画探出紧框时跳过笔画探出，再向左合并多弧线轴图标（((())) 3 细弧）与向右合并绿色彩色单选圆
        const overhang = makeCanvas(260, 60, [255, 255, 255]);
        overhang.paintRect(20, 18, 22, 38, [100, 100, 100]); // 过远孤立弧（internalGap > 3 触发 break）
        overhang.paintRect(32, 18, 34, 38, [100, 100, 100]); // 线轴左弧
        overhang.paintRect(36, 18, 38, 38, [100, 100, 100]); // 线轴中弧
        overhang.paintRect(40, 18, 42, 38, [100, 100, 100]); // 线轴右弧（合并宽 10 -> 14，加上第 4 弧达到 >=11px）
        overhang.paintRect(44, 18, 46, 38, [100, 100, 100]);
        overhang.paintRect(55, 21, 56, 35, [25, 25, 25]); // 左侧 1px 探出笔画贴紧 x0=56
        overhang.paintRect(56, 21, 158, 35, [25, 25, 25]);
        overhang.paintRect(160, 21, 161, 35, [25, 25, 25]); // 右侧 1px 探出笔画贴紧 x1=160
        overhang.paintRect(168, 21, 176, 35, [0, 174, 66]); // 右侧绿色彩色徽标
        overhang.paintRect(178, 21, 184, 35, [0, 174, 66]); // 同簇右半
        overhang.paintRect(210, 21, 220, 35, [0, 174, 66]); // 过宽合并终止
        const ohProbs = makeProbMap(260, 60, tightBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: ohProbs, mapWidth: 260, mapHeight: 60, pixels: overhang.pixels})).toEqual([
            {bbox: tightBox, hardBounds: {left: 47, right: 167}},
        ]);

        // 3. 框内多弧线轴图标（09 ((())) Filament for Supports）经 mergeRunCluster 合并为超大前导图标并裁切
        const insideSpool = makeCanvas(240, 60, [255, 255, 255]);
        insideSpool.paintRect(14, 18, 16, 38, [95, 95, 95]);
        insideSpool.paintRect(18, 18, 20, 38, [95, 95, 95]);
        insideSpool.paintRect(22, 18, 24, 38, [95, 95, 95]);
        insideSpool.paintRect(26, 18, 28, 38, [95, 95, 95]); // 宽 14px，高 20px > 14*1.15=17
        insideSpool.paintRect(36, 21, 56, 34, [25, 25, 25]); // 正文 "Filament"
        insideSpool.paintRect(60, 21, 90, 34, [25, 25, 25]);
        insideSpool.paintRect(94, 21, 136, 34, [25, 25, 25]);
        const spoolBox: DetectionBBox = {x0: 12, y0: 18, x1: 142, y1: 38};
        const spoolProbs = makeProbMap(240, 60, spoolBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(spoolBox, {probabilities: spoolProbs, mapWidth: 240, mapHeight: 60, pixels: insideSpool.pixels})).toEqual([
            {bbox: {x0: 36, y0: 18, x1: 142, y1: 38}, hardBounds: {left: 29}},
        ]);

        // 4. 边界守护：框外窄字母（非图标/非彩色/非箭头）、高 < 6px、贴图边缘（px0===0 / px1===width）均不误写硬边界
        const narrowNeighbor = makeCanvas(120, 40, [255, 255, 255]);
        narrowNeighbor.paintRect(20, 10, 24, 26, [25, 25, 25]); // 窄字母 'I'（rw=4, rh=17）
        narrowNeighbor.paintRect(32, 10, 88, 26, [25, 25, 25]);
        narrowNeighbor.paintRect(96, 10, 100, 26, [25, 25, 25]); // 右侧窄字母
        const midBox: DetectionBBox = {x0: 30, y0: 8, x1: 90, y1: 28};
        const midProbs = makeProbMap(120, 40, midBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(midBox, {probabilities: midProbs, mapWidth: 120, mapHeight: 40, pixels: narrowNeighbor.pixels})).toEqual([
            {bbox: midBox},
        ]);

        const edgeFull = makeCanvas(80, 30, [255, 255, 255]);
        edgeFull.paintRect(0, 10, 80, 15, [25, 25, 25]);
        const tinyHBox: DetectionBBox = {x0: 0, y0: 10, x1: 80, y1: 15}; // ph = 5 < 6
        const tinyHProbs = makeProbMap(80, 30, tinyHBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(tinyHBox, {probabilities: tinyHProbs, mapWidth: 80, mapHeight: 30, pixels: edgeFull.pixels})).toEqual([
            {bbox: tinyHBox},
        ]);

        const fullWidthBox: DetectionBBox = {x0: 0, y0: 8, x1: 80, y1: 24}; // px0===0 && px1===width
        const fullWProbs = makeProbMap(80, 30, fullWidthBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(fullWidthBox, {probabilities: fullWProbs, mapWidth: 80, mapHeight: 30, pixels: edgeFull.pixels})).toEqual([
            {bbox: fullWidthBox},
        ]);

        // 单侧硬边界（仅左箭头 / 仅右堆叠图标 / 右侧仅有 1px 探出无后续图标）
        const leftOnly = makeCanvas(240, 60, [255, 255, 255]);
        leftOnly.paintRect(40, 25, 50, 31, [150, 150, 150]);
        leftOnly.paintRect(58, 21, 158, 35, [25, 25, 25]);
        leftOnly.paintRect(160, 21, 161, 35, [25, 25, 25]); // 右侧仅 1px 探出，idx===runs.length
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: tightProbs, mapWidth: 240, mapHeight: 60, pixels: leftOnly.pixels})).toEqual([
            {bbox: tightBox, hardBounds: {left: 51}},
        ]);

        const rightOnly = makeCanvas(240, 60, [255, 255, 255]);
        rightOnly.paintRect(55, 21, 56, 35, [25, 25, 25]); // 左侧仅 1px 探出，idx === -1
        rightOnly.paintRect(58, 21, 158, 35, [25, 25, 25]);
        rightOnly.paintRect(166, 20, 182, 36, [110, 110, 110]);
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: tightProbs, mapWidth: 240, mapHeight: 60, pixels: rightOnly.pixels})).toEqual([
            {bbox: tightBox, hardBounds: {right: 165}},
        ]);

        // 5. ClearType 红蓝亚像素彩边黑字（06/17 绿色单选圆 + ClearType 正文）与满框高降部正文旁的空心单选圆/堆叠标均正确裁切
        const ctRadio = makeCanvas(220, 50, [255, 255, 255]);
        ctRadio.paintRect(14, 16, 28, 30, [0, 174, 66]); // 绿色单选圆（meanChroma=174）
        // ClearType 平衡红/青彩边 + 黑字主体（整体 meanChroma ~ 0，但逐像素 chromatic > 20%）
        ctRadio.paintRect(36, 17, 37, 29, [160, 40, 40]);
        ctRadio.paintRect(37, 17, 50, 29, [25, 25, 25]);
        ctRadio.paintRect(50, 17, 51, 29, [40, 160, 160]);
        ctRadio.paintRect(54, 17, 55, 29, [160, 40, 40]);
        ctRadio.paintRect(55, 17, 92, 29, [25, 25, 25]);
        ctRadio.paintRect(92, 17, 93, 29, [40, 160, 160]);
        const ctBox: DetectionBBox = {x0: 12, y0: 16, x1: 110, y1: 30};
        const ctProbs = makeProbMap(220, 50, ctBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(ctBox, {probabilities: ctProbs, mapWidth: 220, mapHeight: 50, pixels: ctRadio.pixels})).toEqual([
            {bbox: {x0: 36, y0: 16, x1: 110, y1: 30}, hardBounds: {left: 29}},
        ]);

        // 满框高正文（含 'g' 降部，textInkHeight === ph === 14）左侧满框高空心单选圆（13x14）经 fullBoxSquareIcon 裁切
        const descIcon = makeCanvas(220, 50, [255, 255, 255]);
        descIcon.paintRect(14, 16, 27, 30, [130, 130, 130]); // 满框高 13x14 图标
        descIcon.paintRect(16, 18, 25, 28, [255, 255, 255]); // 空心内腔
        descIcon.paintRect(34, 16, 56, 30, [25, 25, 25]); // 含降部满框高正文
        descIcon.paintRect(59, 16, 98, 30, [25, 25, 25]); // innerGap=3, icon gap=7 > 3*1.5
        expect(splitHorizontalDetectionBoxWithBounds(ctBox, {probabilities: ctProbs, mapWidth: 220, mapHeight: 50, pixels: descIcon.pixels})).toEqual([
            {bbox: {x0: 34, y0: 16, x1: 110, y1: 30}, hardBounds: {left: 28}},
        ]);

        // 紧框边缘紧贴宽下拉箭头（左侧 touchesEdge && rw > 3）与宽堆叠标（右侧 touchesEdge && rw > 3）时不误判为字母探出，锁住框缘
        const edgeTouch = makeCanvas(240, 60, [255, 255, 255]);
        edgeTouch.paintRect(46, 25, 56, 31, [145, 145, 145]); // 10px 下拉箭头紧贴 x0=56
        edgeTouch.paintRect(62, 21, 152, 35, [25, 25, 25]);
        edgeTouch.paintRect(160, 20, 174, 36, [110, 110, 110]); // 14px 堆叠图标紧贴 x1=160
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: tightProbs, mapWidth: 240, mapHeight: 60, pixels: edgeTouch.pixels})).toEqual([
            {bbox: tightBox, hardBounds: {left: 56, right: 160}},
        ]);

        // 6. 12/15 尾部英文短词（to / for）与彩色正文紧贴边缘的续词字母（ode / l）绝不被当作下拉箭头或彩色徽标裁切/夹紧
        const trailingWord = makeCanvas(240, 60, [255, 255, 255]);
        trailingWord.paintRect(16, 20, 64, 36, [45, 45, 45]); // "principles" (h=16)
        trailingWord.paintRect(69, 20, 116, 36, [45, 45, 45]); // "minimize" (word gap=5)
        trailingWord.paintRect(121, 20, 152, 36, [45, 45, 45]); // "waste" (word gap=5)
        trailingWord.paintRect(157, 24, 167, 32, [45, 45, 45]); // 尾部短词 "to" (gap=5 <= maxInnerGap*1.5, h=8)
        const twBox: DetectionBBox = {x0: 12, y0: 18, x1: 170, y1: 38};
        const twProbs = makeProbMap(240, 60, twBox, () => 0.9);
        expect(splitHorizontalDetectionBoxWithBounds(twBox, {probabilities: twProbs, mapWidth: 240, mapHeight: 60, pixels: trailingWord.pixels})).toEqual([
            {bbox: twBox},
        ]);

        // 绿色正文（bodyIsChromatic=true）左右墨迹紧贴框缘且框外紧邻绿色续词字母（"Filament-Saving Mod|ode"）不误写硬边界；
        // 右侧远距下拉箭头（gap >= max(8, 0.5*ph)）仍正常写入右硬边界。
        const greenClipped = makeCanvas(240, 60, [255, 255, 255]);
        greenClipped.paintRect(44, 21, 56, 35, [0, 174, 66]); // 左侧紧贴 x0=56 且框内左侧非空
        greenClipped.paintRect(56, 21, 160, 35, [0, 174, 66]); // 绿色正文填满框缘
        greenClipped.paintRect(160, 21, 176, 35, [0, 174, 66]); // 右侧紧贴 x1=160 的绿色续词 "ode"
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: tightProbs, mapWidth: 240, mapHeight: 60, pixels: greenClipped.pixels})).toEqual([
            {bbox: tightBox},
        ]);

        // 右侧 4px 处短词 "for" 不被 clampPaddingToAdjacentUiChrome 当作 chevron 夹紧，而 12px 处居中 chevron 仍正常夹紧
        const rightGapCheck = makeCanvas(240, 60, [255, 255, 255]);
        rightGapCheck.paintRect(58, 20, 156, 36, [45, 45, 45]);
        rightGapCheck.paintRect(164, 25, 172, 31, [45, 45, 45]); // gap=4 < 10 -> 短词 "for" 不夹紧
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: tightProbs, mapWidth: 240, mapHeight: 60, pixels: rightGapCheck.pixels})).toEqual([
            {bbox: tightBox},
        ]);

        const rightWideChevron = makeCanvas(240, 60, [255, 255, 255]);
        rightWideChevron.paintRect(58, 20, 156, 36, [45, 45, 45]);
        rightWideChevron.paintRect(172, 25, 180, 31, [120, 120, 120]); // gap=12 >= 10 -> 下拉箭头正常夹紧
        expect(splitHorizontalDetectionBoxWithBounds(tightBox, {probabilities: tightProbs, mapWidth: 240, mapHeight: 60, pixels: rightWideChevron.pixels})).toEqual([
            {bbox: tightBox, hardBounds: {right: 171}},
        ]);
    });
});
