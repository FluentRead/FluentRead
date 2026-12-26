/** @file tests/imageUiRenderingRegression.test.ts 真实 UI 截图场景回归：彩色按钮白字保色与无缺口修补、细边框按钮无灰晕居中、兄弟 UI 字号协调、相邻 guardOnly 夹紧保留与脏矩形上传。 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    getImageSourceInkFontSize,
    getImageTextColor,
    harmonizeImageSiblingFontSizes,
    isAcceptableImageSourceInk,
} from '@/src/features/image-translation/rendering/rendering';
import {observeImageSourceInk} from '@/src/features/image-translation/rendering/sourceInk';
import {observeImageSourceAppearances} from '@/src/features/image-translation/rendering/sourceAppearance';
import {getInpaintDirtyRects} from '@/src/features/image-translation/core/imageMaskBox';
import {runUnifiedBackgroundRepairSync} from '@/src/features/image-translation/inpainting/pipeline';
import {detectImageSingleLineAlignment} from '@/src/features/image-translation/layout/sourceAlignment';
import type {ImageTextRegion} from '@/src/features/image-translation/paragraphs';
const inpaintTextRegions = (pixels: Uint8ClampedArray, width: number, height: number, regions: ReadonlyArray<ImageTextRegion>) =>
    runUnifiedBackgroundRepairSync(pixels, width, height, regions).pixels;

const mocks = vi.hoisted(() => ({
    recognize: vi.fn(),
    mangaRecognize: vi.fn(),
    encode: vi.fn(),
    draw: vi.fn(),
    setBackend: vi.fn(),
}));

vi.mock('@/src/features/image-translation/ocr/ocrRuntime', async importOriginal => ({
    ...await importOriginal<typeof import('@/src/features/image-translation/ocr/ocrRuntime')>(),
    recognizeImage: mocks.recognize,
}));
import {clearImageRecognitionCache} from '@/src/features/image-translation/ocr/ocrRuntime';
vi.mock('@/src/features/image-translation/ocr/mangaOcr', () => ({mangaOcrRuntime: {recognize: mocks.mangaRecognize}}));
vi.mock('@/src/features/image-translation/core/imageEncoding', () => ({encodeImageCanvas: mocks.encode}));
vi.mock('@/src/features/image-translation/runtime/offscreen/mangaInferenceClient', () => ({
    mangaInferenceClient: {prepareTextSegmentation: vi.fn(async () => false), segmentText: vi.fn(), setBackend: mocks.setBackend},
}));
vi.mock('@/src/features/image-translation/rendering/rendering', async importOriginal => ({
    ...await importOriginal<typeof import('@/src/features/image-translation/rendering/rendering')>(),
    drawTranslatedImageText: mocks.draw,
}));

import {translateImageInOffscreen} from '@/src/features/image-translation/runtime/offscreen/offscreenRuntime';

function makeImage(width: number, height: number, fill: readonly [number, number, number, number] = [255, 255, 255, 255]): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set(fill, i);
    return pixels;
}

function fillRect(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: readonly [number, number, number, number],
): void {
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) pixels.set(color, (y * width + x) * 4);
    }
}

function strokeBorder(
    pixels: Uint8ClampedArray,
    width: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: readonly [number, number, number, number],
): void {
    for (let x = x0; x < x1; x++) {
        pixels.set(color, (y0 * width + x) * 4);
        pixels.set(color, ((y1 - 1) * width + x) * 4);
    }
    for (let y = y0; y < y1; y++) {
        pixels.set(color, (y * width + x0) * 4);
        pixels.set(color, (y * width + (x1 - 1)) * 4);
    }
}

function pixelAt(pixels: Uint8ClampedArray, width: number, x: number, y: number): number[] {
    const p = (y * width + x) * 4;
    return [pixels[p], pixels[p + 1], pixels[p + 2], pixels[p + 3]];
}

describe('UI 截图视觉渲染、修补、对齐与字号协调回归', () => {
    it('绿色 #00AE42 胶囊按钮保留白字、无白缺口修补并自动居中', () => {
        const width = 200, height = 100;
        const green: readonly [number, number, number, number] = [0, 174, 66, 255];
        const white: readonly [number, number, number, number] = [255, 255, 255, 255];
        const pixels = makeImage(width, height, white);
        // 绿色胶囊按钮 [60..140, 36..62)
        fillRect(pixels, width, 60, 36, 140, 62, green);
        // 居中白色文字 "OK" 墨迹 [88..112, 43..55)
        fillRect(pixels, width, 88, 43, 98, 55, white);
        fillRect(pixels, width, 102, 43, 112, 55, white);

        const okBox = {x0: 87, y0: 41, x1: 113, y1: 57};
        const region: ImageTextRegion = {text: 'OK', bbox: okBox, fontSize: 16};

        // 1. 源色与对照规则：#00AE42 上白字保留，浅粉绿/纯荧光绿回退深字
        expect(isAcceptableImageSourceInk([255, 255, 255], [0, 174, 66])).toBe(true);
        expect(isAcceptableImageSourceInk([255, 255, 255], [200, 245, 215])).toBe(false);
        expect(isAcceptableImageSourceInk([255, 255, 255], [0, 255, 0])).toBe(false);
        expect(getImageTextColor('rgb(0,174,66)')).toBe('#ffffff');
        expect(getImageTextColor('rgb(200,245,215)')).toBe('#111827');

        // 2. 外扩跨越紧凑胶囊时仍保留白色前景与绿色背景
        const appearances = observeImageSourceAppearances(pixels, width, height, [region], () => ({x0: 85, y0: 34, x1: 115, y1: 64}));
        expect(appearances.get(region)).toMatchObject({
            foreground: 'rgb(255,255,255)',
            background: [0, 174, 66, 255],
        });
        expect(observeImageSourceInk(pixels, width, height, {x0: 85, y0: 34, x1: 115, y1: 64}, [okBox])).toMatchObject({
            foreground: 'rgb(255,255,255)',
            background: [0, 174, 66, 255],
        });

        // 3. 紧贴胶囊上下沿的 OCR 框修补后整个按钮内部仍为纯 #00AE42，零白色缺口且不破坏外部白底
        const tightOk: ImageTextRegion = {text: 'OK', bbox: {x0: 87, y0: 36, x1: 113, y1: 62}};
        const repaired = inpaintTextRegions(pixels, width, height, [tightOk]);
        for (let y = 36; y < 62; y++) {
            for (let x = 60; x < 140; x++) {
                expect(pixelAt(repaired, width, x, y)).toEqual([0, 174, 66, 255]);
            }
        }
        expect(pixelAt(repaired, width, 100, 35)).toEqual([255, 255, 255, 255]);
        expect(pixelAt(repaired, width, 100, 62)).toEqual([255, 255, 255, 255]);

        // 4. 自动检测为胶囊居中对齐
        expect(detectImageSingleLineAlignment(pixels, width, height, okBox)).toBe('center');
    });

    it('一像素细灰边框白色 Cancel 按钮修补无灰晕、边框完整且自动居中', () => {
        const width = 220, height = 100;
        const white: readonly [number, number, number, number] = [255, 255, 255, 255];
        const border: readonly [number, number, number, number] = [200, 200, 200, 255];
        const dark: readonly [number, number, number, number] = [50, 50, 50, 255];
        const pixels = makeImage(width, height, white);
        // 按钮外框 [60..160, 36..62)，1px 灰色边框
        strokeBorder(pixels, width, 60, 36, 160, 62, border);
        // 居中文字 "Cancel" 墨迹 [86..134, 43..55)
        fillRect(pixels, width, 86, 43, 134, 55, dark);

        // 即使 OCR 框贴到内沿（y0=37, y1=61），扩边被夹紧在 1px 边框内，修补内部全白无灰晕
        const cancelBox = {x0: 84, y0: 37, x1: 136, y1: 61};
        const repaired = inpaintTextRegions(pixels, width, height, [{text: 'Cancel', bbox: cancelBox}]);

        // 1px 灰边框逐像素完整保留
        for (let x = 60; x < 160; x++) {
            expect(pixelAt(repaired, width, x, 36)).toEqual([200, 200, 200, 255]);
            expect(pixelAt(repaired, width, x, 61)).toEqual([200, 200, 200, 255]);
        }
        // 按钮内部全纯白，无灰边渗入或弧形污迹
        for (let y = 37; y < 61; y++) {
            for (let x = 61; x < 159; x++) {
                expect(pixelAt(repaired, width, x, y)).toEqual([255, 255, 255, 255]);
            }
        }
        expect(detectImageSingleLineAlignment(pixels, width, height, {x0: 86, y0: 42, x1: 134, y1: 56})).toBe('center');
    });

    it('下拉框右侧相邻 chevron 图标在存在干净背景缝隙时不被修补掩码截断', () => {
        const width = 180, height = 60;
        const white: readonly [number, number, number, number] = [255, 255, 255, 255];
        const dark: readonly [number, number, number, number] = [40, 40, 40, 255];
        const pixels = makeImage(width, height, white);
        // 下拉文字 [20..80, 20..36)
        fillRect(pixels, width, 24, 24, 76, 32, dark);
        // 右侧留 1px 白缝 (x=80)，x=81..82 画暗色下拉箭头 v
        fillRect(pixels, width, 81, 24, 83, 32, dark);

        const repaired = inpaintTextRegions(pixels, width, height, [{text: 'Auto', bbox: {x0: 20, y0: 20, x1: 80, y1: 36}}]);
        expect(pixelAt(repaired, width, 50, 28)).toEqual([255, 255, 255, 255]);
        expect(pixelAt(repaired, width, 81, 28)).toEqual([40, 40, 40, 255]);
        expect(pixelAt(repaired, width, 82, 28)).toEqual([40, 40, 40, 255]);
    });

    it('一像素细笔画下拉箭头 v（每列仅 1~2 墨迹像素）与 1x 窄双字胶囊 OK 均完整保形无缺口', () => {
        // 1. 1px 细笔画 7×4px 下拉箭头 v（每列仅 1px 暗色）紧邻白缝右侧，左侧放 1px 细箭头 <
        const width = 160, height = 60;
        const white: readonly [number, number, number, number] = [255, 255, 255, 255];
        const dark: readonly [number, number, number, number] = [40, 40, 40, 255];
        const pixels = makeImage(width, height, white);
        fillRect(pixels, width, 34, 24, 76, 32, dark);
        // 右侧 x=80 为干净 1px 白缝；x=81..87 为 1px 细笔画 v（每列仅 1 像素）
        const rightChevron: Array<[number, number]> = [[81, 26], [82, 27], [83, 28], [84, 29], [85, 28], [86, 27], [87, 26]];
        for (const [cx, cy] of rightChevron) pixels.set(dark, (cy * width + cx) * 4);
        // 左侧 x=29 为干净 1px 白缝；x=28 为单像素细笔画
        pixels.set(dark, (28 * width + 28) * 4);

        const repaired = inpaintTextRegions(pixels, width, height, [{text: 'Auto', bbox: {x0: 30, y0: 20, x1: 80, y1: 36}}]);
        expect(pixelAt(repaired, width, 55, 28)).toEqual([255, 255, 255, 255]);
        for (const [cx, cy] of rightChevron) expect(pixelAt(repaired, width, cx, cy)).toEqual([40, 40, 40, 255]);
        expect(pixelAt(repaired, width, 28, 28)).toEqual([40, 40, 40, 255]);

        // 2. 1x 窄双字绿色胶囊按钮（宽 10px < 16px）贴边修补零白缺口
        const pillW = 80, pillH = 50;
        const green: readonly [number, number, number, number] = [0, 174, 66, 255];
        const narrow = makeImage(pillW, pillH, white);
        fillRect(narrow, pillW, 24, 18, 56, 30, green);
        fillRect(narrow, pillW, 36, 21, 44, 27, white);
        const narrowRepaired = inpaintTextRegions(narrow, pillW, pillH, [{text: 'OK', bbox: {x0: 35, y0: 18, x1: 45, y1: 30}}]);
        for (let y = 18; y < 30; y++) {
            for (let x = 24; x < 56; x++) expect(pixelAt(narrowRepaired, pillW, x, y)).toEqual([0, 174, 66, 255]);
        }
    });

    it('兄弟字号协调禁止传递高度链漂移压扁大标题，并对大页有界提前退出', () => {
        // 传递链 20px -> 17px -> 14.5px -> 12.2px：相邻比均 <= 1.2，但首尾 20/12.2 = 1.64 > 1.2，大标题不得被拖进小字组
        const chain = harmonizeImageSiblingFontSizes([
            {bbox: {x0: 20, y0: 10, x1: 140, y1: 30}, fontSize: 20, effectiveFontSize: 20},
            {bbox: {x0: 20, y0: 36, x1: 140, y1: 53}, fontSize: 17, effectiveFontSize: 17},
            {bbox: {x0: 20, y0: 59, x1: 140, y1: 73.5}, fontSize: 14.5, effectiveFontSize: 14.5},
            {bbox: {x0: 20, y0: 79, x1: 140, y1: 91.2}, fontSize: 12.2, effectiveFontSize: 12.2},
        ]);
        expect(chain[0]).toBeGreaterThanOrEqual(17);

        // 超出 512 项上限与超出 65536 次比较上限均安全返回原字号
        const tooMany = Array.from({length: 513}, (_, i) => ({
            bbox: {x0: 10, y0: i * 20, x1: 80, y1: i * 20 + 16}, fontSize: i === 0 ? 12 : 20,
        }));
        expect(harmonizeImageSiblingFontSizes(tooMany)).toEqual(tooMany.map(item => item.fontSize));

        const capCompare = Array.from({length: 400}, (_, i) => ({
            bbox: {x0: 10 + (i % 20) * 60, y0: Math.floor(i / 20) * 30, x1: 50 + (i % 20) * 60, y1: Math.floor(i / 20) * 30 + 16},
            fontSize: i === 0 ? 12 : 20,
        }));
        expect(harmonizeImageSiblingFontSizes(capCompare)).toEqual(capCompare.map(item => item.fontSize));
    });

    it('单行非 Arial UI 字体宽比落在 1.12..1.28 时采用实测墨高，兄弟 UI 标签协调字号并保留大标题', () => {
        const ctx = {
            font: '', textAlign: 'left', textBaseline: 'alphabetic', direction: 'ltr',
            save: vi.fn(), restore: vi.fn(),
            measureText: vi.fn(() => ({
                width: 400, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 400,
                actualBoundingBoxAscent: 75, actualBoundingBoxDescent: 0,
            })),
        };
        // 实测墨迹 92×15：byWidth = 92/400*100 = 23, byHeight = 15/75*100 = 20 -> ratio = 1.15 (在 1.12..1.28 之间)
        const line: ImageTextRegion = {text: 'Auto', fontSize: 28, bbox: {x0: 10, y0: 10, x1: 120, y1: 38}};
        expect(getImageSourceInkFontSize(ctx as never, line, [{x0: 16, y0: 16, x1: 108, y1: 31}])).toBeCloseTo(20, 6);

        // 兄弟行协调：Auto / Customize 向同栏 Same as Global Plate Type 对齐，标题 Plate Settings 高度 > 1.28x 保持原字号
        const harmonized = harmonizeImageSiblingFontSizes([
            {bbox: {x0: 20, y0: 10, x1: 180, y1: 38}, fontSize: 24, effectiveFontSize: 24}, // Plate Settings (h=28)
            {bbox: {x0: 200, y0: 60, x1: 380, y1: 78}, fontSize: 21.6, effectiveFontSize: 13.5}, // Same as Global Plate Type (h=18)
            {bbox: {x0: 200, y0: 95, x1: 270, y1: 113}, fontSize: 21.6, effectiveFontSize: 21.6}, // Auto (h=18)
            {bbox: {x0: 200, y0: 130, x1: 295, y1: 148}, fontSize: 21.6, effectiveFontSize: 21.6}, // Customize (h=18)
        ]);
        expect(harmonized[0]).toBe(24);
        expect(harmonized[1]).toBeCloseTo(13.5 * 1.12, 4);
        expect(harmonized[2]).toBeCloseTo(13.5 * 1.12, 4);
        expect(harmonized[3]).toBeCloseTo(13.5 * 1.12, 4);
    });

    it('drawTranslatedImageText 在饱和绿底无显式前景时仍选白字且局部采样不翻黑', async () => {
        const {drawTranslatedImageText: realDraw} = await vi.importActual<typeof import('@/src/features/image-translation/rendering/rendering')>(
            '@/src/features/image-translation/rendering/rendering',
        );
        const width = 120, height = 50;
        const pixels = makeImage(width, height, [0, 174, 66, 255]);
        const fillStyles: string[] = [];
        const ctx: Record<string, unknown> = {
            font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, lineJoin: 'round',
            textAlign: 'left', textBaseline: 'alphabetic', direction: 'ltr',
            save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), transform: vi.fn(),
            measureText: vi.fn(() => ({
                width: 28, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 28,
                actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2,
            })),
            strokeText: vi.fn(),
            fillText: vi.fn(() => fillStyles.push(ctx.fillStyle as string)),
        };
        realDraw(
            ctx as unknown as CanvasRenderingContext2D,
            '确定', 30, 10, 60, 30, 'rgb(0,174,66)', 14, 'center',
            {lines: ['确定'], fontSize: 14, lineHeight: 16},
            undefined, undefined, undefined, undefined,
            {pixels, width, height, remaining: 8192},
        );
        expect(fillStyles).toEqual(['#ffffff']);
    });

    it('真实截图圆角抗锯齿绿色 OK 胶囊（含贴边/1px 越界框与 JPEG 抖动）零白色 X 缺口并保白字', () => {
        const drawRoundedPill = (
            pixels: Uint8ClampedArray,
            w: number,
            x0: number,
            y0: number,
            x1: number,
            y1: number,
            radius: number,
            fill: readonly [number, number, number],
            bg: readonly [number, number, number],
            jitter = 0,
        ) => {
            const cxL = x0 + radius, cxR = x1 - 1 - radius, cy = (y0 + y1 - 1) / 2;
            for (let y = y0 - 1; y <= y1; y++) {
                for (let x = x0 - 1; x <= x1; x++) {
                    const dx = x < cxL ? cxL - x : x > cxR ? x - cxR : 0;
                    const dy = Math.abs(y - cy);
                    const dist = Math.hypot(dx, dy) - radius;
                    const cov = Math.max(0, Math.min(1, 0.5 - dist));
                    if (cov <= 0) continue;
                    const j = jitter && cov >= 0.99 ? (((x * 3 + y * 5) % (jitter * 2 + 1)) - jitter) : 0;
                    const r = Math.max(0, Math.min(255, Math.round(bg[0] + (fill[0] - bg[0]) * cov) + j));
                    const g = Math.max(0, Math.min(255, Math.round(bg[1] + (fill[1] - bg[1]) * cov) + j));
                    const b = Math.max(0, Math.min(255, Math.round(bg[2] + (fill[2] - bg[2]) * cov) + j));
                    pixels.set([r, g, b, 255], (y * w + x) * 4);
                }
            }
        };

        const width = 200, height = 100;
        const green: readonly [number, number, number] = [0, 174, 66];
        const white: readonly [number, number, number] = [255, 255, 255];

        // 1. 无损圆角抗锯齿绿色胶囊 + 1px 上下越界 OCR 框
        const aaPill = makeImage(width, height, [255, 255, 255, 255]);
        drawRoundedPill(aaPill, width, 60, 36, 140, 62, 12.5, green, white);
        // 绘制白色 "OK" 笔画
        fillRect(aaPill, width, 89, 43, 92, 55, [255, 255, 255, 255]);
        fillRect(aaPill, width, 96, 43, 99, 55, [255, 255, 255, 255]);
        fillRect(aaPill, width, 92, 43, 96, 45, [255, 255, 255, 255]);
        fillRect(aaPill, width, 92, 53, 96, 55, [255, 255, 255, 255]);
        fillRect(aaPill, width, 103, 43, 106, 55, [255, 255, 255, 255]);
        fillRect(aaPill, width, 106, 47, 111, 50, [255, 255, 255, 255]);

        const overhangBox = {x0: 86, y0: 35, x1: 114, y1: 63};
        const repairedAa = inpaintTextRegions(aaPill, width, height, [{text: 'OK', bbox: overhangBox}]);
        for (let y = 38; y < 60; y++) {
            for (let x = 80; x < 120; x++) {
                const [r, g, b] = pixelAt(repairedAa, width, x, y);
                expect(r).toBeLessThanOrEqual(4);
                expect(Math.abs(g - 174)).toBeLessThanOrEqual(4);
                expect(Math.abs(b - 66)).toBeLessThanOrEqual(4);
            }
        }
        // 外部白底完整无渗绿
        expect(pixelAt(repairedAa, width, 100, 34)).toEqual([255, 255, 255, 255]);
        expect(pixelAt(repairedAa, width, 100, 63)).toEqual([255, 255, 255, 255]);

        // 源色观察在圆角胶囊（含贴边与 1px 越界框）下保留白字，绝不翻黑 #111827
        const tightRoundedRegion: ImageTextRegion = {text: 'OK', bbox: overhangBox, fontSize: 16};
        expect(observeImageSourceInk(aaPill, width, height, {x0: 84, y0: 33, x1: 116, y1: 65}, [overhangBox])).toMatchObject({
            foreground: 'rgb(255,255,255)',
            background: [0, 174, 66, 255],
        });
        expect(observeImageSourceAppearances(aaPill, width, height, [tightRoundedRegion]).get(tightRoundedRegion)).toMatchObject({
            foreground: 'rgb(255,255,255)',
        });

        // 2. 带 ±2 JPEG 抖动的圆角绿色胶囊同样零白色缺口且保留白字
        const jpegPill = makeImage(width, height, [255, 255, 255, 255]);
        drawRoundedPill(jpegPill, width, 60, 36, 140, 62, 12.5, green, white, 2);
        fillRect(jpegPill, width, 89, 43, 93, 55, [253, 254, 252, 255]);
        fillRect(jpegPill, width, 103, 43, 107, 55, [254, 252, 255, 255]);
        const repairedJpeg = inpaintTextRegions(jpegPill, width, height, [{text: 'OK', bbox: overhangBox}]);
        for (let y = 39; y < 59; y++) {
            for (let x = 86; x < 114; x++) {
                const [r, g, b] = pixelAt(repairedJpeg, width, x, y);
                expect(r).toBeLessThanOrEqual(8);
                expect(Math.abs(g - 174)).toBeLessThanOrEqual(8);
                expect(Math.abs(b - 66)).toBeLessThanOrEqual(8);
            }
        }
        const jpegRegion: ImageTextRegion = {text: 'OK', bbox: overhangBox, fontSize: 16};
        const jpegApp = observeImageSourceAppearances(jpegPill, width, height, [jpegRegion], r => r.bbox, {includeNearFlatMetrics: true}).get(jpegRegion);
        expect(jpegApp?.foreground).toMatch(/^rgb\(25[0-5],25[0-5],25[0-5]\)$/);

        // 3. 窄圆角绿色胶囊（左右弧边距源框 < 8px，命中 isRounded 分支）及局部透明拒绝分支
        const narrowRounded = makeImage(width, height, [255, 255, 255, 255]);
        drawRoundedPill(narrowRounded, width, 68, 36, 132, 62, 12.5, green, white);
        fillRect(narrowRounded, width, 86, 43, 92, 55, [255, 255, 255, 255]);
        fillRect(narrowRounded, width, 102, 43, 108, 55, [255, 255, 255, 255]);
        const narrowBox = {x0: 76, y0: 38, x1: 124, y1: 60};
        expect(observeImageSourceInk(narrowRounded, width, height, {x0: 74, y0: 34, x1: 126, y1: 64}, [narrowBox])).toMatchObject({
            foreground: 'rgb(255,255,255)',
            background: [0, 174, 66, 255],
        });
        // 源框内左右沿透明、外侧上下探边透明、以及 ROI 内源框外透明均安全返回 undefined
        const alphaOnEdge = narrowRounded.slice();
        alphaOnEdge[(48 * width + 76) * 4 + 3] = 200;
        expect(observeImageSourceInk(alphaOnEdge, width, height, {x0: 74, y0: 34, x1: 126, y1: 64}, [narrowBox])).toBeUndefined();
        const alphaOnBorderProbe = makeImage(width, height, [255, 255, 255, 255]);
        fillRect(alphaOnBorderProbe, width, 60, 36, 140, 62, [0, 174, 66, 255]);
        fillRect(alphaOnBorderProbe, width, 86, 43, 110, 55, [255, 255, 255, 255]);
        alphaOnBorderProbe[(35 * width + 79) * 4 + 3] = 200;
        expect(observeImageSourceInk(alphaOnBorderProbe, width, height, {x0: 78, y0: 34, x1: 118, y1: 64}, [{x0: 80, y0: 40, x1: 116, y1: 56}])).toBeUndefined();
        const alphaInRoiOutsideSrc = makeImage(width, height, [255, 255, 255, 255]);
        fillRect(alphaInRoiOutsideSrc, width, 60, 36, 140, 62, [0, 174, 66, 255]);
        fillRect(alphaInRoiOutsideSrc, width, 86, 43, 110, 55, [255, 255, 255, 255]);
        alphaInRoiOutsideSrc[(48 * width + 75) * 4 + 3] = 200;
        expect(observeImageSourceInk(alphaInRoiOutsideSrc, width, height, {x0: 78, y0: 34, x1: 118, y1: 64}, [{x0: 80, y0: 40, x1: 116, y1: 56}])).toBeUndefined();
    });

    it('圆角深灰边框白色 Cancel 胶囊（跨满宽度触及弧形四边）零斜向灰条纹且边框完整', () => {
        const width = 220, height = 100;
        const pixels = makeImage(width, height, [255, 255, 255, 255]);
        // 绘制 2px 弯曲深灰边框圆角胶囊 [50..150, 34..60)
        const x0 = 50, y0 = 34, x1 = 150, y1 = 60, rOut = 12.5, rIn = 10.5;
        const cxL = x0 + rOut, cxR = x1 - 1 - rOut, cy = (y0 + y1 - 1) / 2;
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                const dx = x < cxL ? cxL - x : x > cxR ? x - cxR : 0;
                const d = Math.hypot(dx, Math.abs(y - cy));
                if (d <= rOut && d >= rIn) pixels.set([150, 150, 150, 255], (y * width + x) * 4);
            }
        }
        // "Cancel" 几乎占满宽度 [64..136, 42..52)
        for (let lx = 64; lx < 134; lx += 10) fillRect(pixels, width, lx, 42, lx + 5, 52, [45, 45, 45, 255]);

        // OCR 框紧贴上下内沿并贴近两侧弧形灰边（含四边全贴框场景）
        const tightCancel = {x0: 61, y0: 36, x1: 139, y1: 58};
        const repaired = inpaintTextRegions(pixels, width, height, [{text: 'Cancel', bbox: tightCancel}]);
        for (let y = 37; y < 57; y++) {
            for (let x = 62; x < 138; x++) {
                expect(pixelAt(repaired, width, x, y)).toEqual([255, 255, 255, 255]);
            }
        }
        // 顶部与底部灰边框完整无擦损
        expect(pixelAt(repaired, width, 100, 34)).toEqual([150, 150, 150, 255]);
        expect(pixelAt(repaired, width, 100, 59)).toEqual([150, 150, 150, 255]);

        // 真实截图比例：1.5px 抗锯齿深灰边框圆角胶囊 [240..336, 132..162]（半径 15），宽紧贴框与轻微越界框进入左右弧区
        const sw = 380, sh = 200;
        const makeCancelScene = () => {
            const p = makeImage(sw, sh, [255, 255, 255, 255]);
            const px0 = 240, py0 = 132, px1 = 336, py1 = 162, rad = 15, thick = 1.5;
            const cL = px0 + rad, cR = px1 - rad, cY = (py0 + py1) / 2;
            const borderPixels: Array<[number, number, number, number, number]> = [];
            for (let y = py0 - 2; y <= py1 + 2; y++) {
                for (let x = px0 - 2; x <= px1 + 2; x++) {
                    const dx = x < cL ? cL - x : x > cR ? x - cR : 0;
                    const dist = Math.hypot(dx, Math.abs(y - cY));
                    const dBorder = Math.abs(dist - (rad - thick * 0.5));
                    const cov = Math.max(0, Math.min(1, thick * 0.5 + 0.5 - dBorder));
                    if (cov <= 0) continue;
                    const v = Math.round(255 + (96 - 255) * cov);
                    p.set([v, v, v, 255], (y * sw + x) * 4);
                    if (cov >= 0.4) borderPixels.push([x, y, v, v, v]);
                }
            }
            for (let lx = 252; lx < 322; lx += 10) fillRect(p, sw, lx, 141, lx + 5, 153, [40, 40, 40, 255]);
            return {pixels: p, borderPixels};
        };

        for (const cancelBbox of [
            {x0: 245, y0: 133, x1: 331, y1: 161}, // 紧贴/轻微压边进入弧区
            {x0: 245, y0: 134, x1: 331, y1: 160}, // 框在边框内 1px、外扩触及弧形顶底边框
        ]) {
            const {pixels: scene, borderPixels} = makeCancelScene();
            const out = inpaintTextRegions(scene, sw, sh, [{text: 'Cancel', bbox: cancelBbox}]);
            // 全部顶底直边与四角弧边深灰像素零破损
            let brokenBorder = 0;
            for (const [bx, by, r, g, b] of borderPixels) {
                const [or, og, ob] = pixelAt(out, sw, bx, by);
                if (Math.abs(or - r) > 4 || Math.abs(og - g) > 4 || Math.abs(ob - b) > 4) brokenBorder++;
            }
            expect(brokenBorder).toBe(0);
            // 内部文字区全纯白，无灰条纹残留
            for (let y = 140; y <= 154; y++) {
                for (let x = 252; x <= 322; x++) {
                    expect(pixelAt(out, sw, x, y)).toEqual([255, 255, 255, 255]);
                }
            }
        }
    });

    it('1px 浅灰边框输入框（#DCDCDC/#EBEBEB/#F2F2F2）左/右对齐 Auto 触及三边与越界时零灰晕且边框完整', () => {
        const width = 220, height = 80;
        for (const borderColor of [[220, 220, 220, 255], [235, 235, 235, 255], [242, 242, 242, 255]] as const) {
            const makeInput = () => {
                const p = makeImage(width, height, [255, 255, 255, 255]);
                strokeBorder(p, width, 20, 20, 180, 46, borderColor);
                // 左对齐 "Auto" 紧贴左侧/上下浅灰边框
                for (let lx = 24; lx < 56; lx += 8) fillRect(p, width, lx, 27, lx + 4, 39, [40, 40, 40, 255]);
                return p;
            };
            // 1) 框在边框内 1px：外扩留 1px 干净白底缓冲，边框与内部全无污染
            const outBuffered = inpaintTextRegions(makeInput(), width, height, [{text: 'Auto', bbox: {x0: 22, y0: 22, x1: 60, y1: 44}}]);
            // 2) 框紧贴左/上/下三侧浅灰边框：非对称 3 边边框控制填平，零灰晕
            const outTouching = inpaintTextRegions(makeInput(), width, height, [{text: 'Auto', bbox: {x0: 21, y0: 21, x1: 60, y1: 45}}]);
            // 3) 框越界压在左/上/下 1px 浅灰边框上：有界向内裁切保护边框完整
            const outOverhang = inpaintTextRegions(makeInput(), width, height, [{text: 'Auto', bbox: {x0: 20, y0: 20, x1: 60, y1: 46}}]);

            for (const repaired of [outBuffered, outTouching, outOverhang]) {
                // 左/上/下 1px 浅灰边框完好保留
                expect(pixelAt(repaired, width, 20, 33)).toEqual([...borderColor]);
                expect(pixelAt(repaired, width, 40, 20)).toEqual([...borderColor]);
                expect(pixelAt(repaired, width, 40, 45)).toEqual([...borderColor]);
                // 内部文字区全纯白，无灰色拖尾
                for (let y = 21; y < 45; y++) {
                    for (let x = 21; x < 60; x++) {
                        expect(pixelAt(repaired, width, x, y)).toEqual([255, 255, 255, 255]);
                    }
                }
            }
        }
        // 右对齐输入框越界压在右侧/上下 1px 浅灰边框上，验证右侧向内裁切与左侧干净边填平
        const rightInput = makeImage(width, height, [255, 255, 255, 255]);
        strokeBorder(rightInput, width, 20, 20, 180, 46, [242, 242, 242, 255]);
        for (let lx = 144; lx < 176; lx += 8) fillRect(rightInput, width, lx, 27, lx + 4, 39, [40, 40, 40, 255]);
        const rightOut = inpaintTextRegions(rightInput, width, height, [{text: 'Auto', bbox: {x0: 140, y0: 20, x1: 180, y1: 46}}]);
        expect(pixelAt(rightOut, width, 179, 33)).toEqual([242, 242, 242, 255]);
        expect(pixelAt(rightOut, width, 160, 33)).toEqual([255, 255, 255, 255]);
    });

    it('真实 Plate Settings Cancel 胶囊（815×393 四角切入端弧与越界外底）零边框破损、零灰色斜条纹', () => {
        const w = 200, h = 90;
        const makePlateCancel = () => {
            const p = makeImage(w, h, [255, 255, 255, 255]);
            // 对齐 02_image-9.png 中 Cancel 胶囊真实尺寸：宽 72px、高 29px、半圆端弧 r=14.5、1.5px 深灰抗锯齿边框
            const px0 = 60, py0 = 31, px1 = 132, py1 = 60, rad = 14.5, thick = 1.5;
            const cL = px0 + rad, cR = px1 - rad, cY = (py0 + py1) / 2;
            const borderPixels: Array<[number, number, number]> = [];
            for (let y = py0 - 2; y <= py1 + 2; y++) {
                for (let x = px0 - 2; x <= px1 + 2; x++) {
                    const dx = x < cL ? cL - x : x > cR ? x - cR : 0;
                    const dist = Math.hypot(dx, Math.abs(y - cY));
                    const dBorder = Math.abs(dist - (rad - thick * 0.5));
                    const cov = Math.max(0, Math.min(1, thick * 0.5 + 0.5 - dBorder));
                    if (cov <= 0) continue;
                    const v = Math.round(255 + (68 - 255) * cov);
                    p.set([v, v, v, 255], (y * w + x) * 4);
                    if (cov >= 0.4) borderPixels.push([x, y, v]);
                }
            }
            for (let lx = 72; lx < 120; lx += 8) fillRect(p, w, lx, 40, lx + 4, 51, [35, 35, 35, 255]);
            return {pixels: p, borderPixels};
        };

        for (const cancelBbox of [
            // 真实 OCR 框 {702,335,764,357} 相对位移：上下留白 2~4px，左右 62px 宽，四角外扩直接切入半圆端弧
            {x0: 64, y0: 35, x1: 126, y1: 57},
            // 上下轻微越界到白底外围（顶底直边进入蒙版），左右仍连接半圆端弧
            {x0: 68, y0: 30, x1: 124, y1: 61},
        ]) {
            const {pixels: scene, borderPixels} = makePlateCancel();
            const out = inpaintTextRegions(scene, w, h, [{text: 'Cancel', bbox: cancelBbox}]);
            let brokenBorder = 0;
            for (const [bx, by, v] of borderPixels) {
                const [or, og, ob] = pixelAt(out, w, bx, by);
                if (Math.abs(or - v) > 4 || Math.abs(og - v) > 4 || Math.abs(ob - v) > 4) brokenBorder++;
            }
            expect(brokenBorder).toBe(0);
            for (let y = 39; y <= 52; y++) {
                for (let x = 72; x <= 120; x++) {
                    expect(pixelAt(out, w, x, y)).toEqual([255, 255, 255, 255]);
                }
            }
        }
    });

    it('深色 UI 红色/蓝色高亮标注框与 1px 细分割线（含 JPEG 噪点）完整保边且零彩色渗染', () => {
        // 1. 04_image-10.png: 深灰面板 (#363636) 上的珊瑚红高亮框 + 下方 1px 浅灰分割线
        const w = 180, h = 90;
        const dark = makeImage(w, h, [54, 54, 54, 255]);
        // 3px 珊瑚红高亮框包裹 Flushed 列 [40..124, 16..80]
        for (let t = 0; t < 3; t++) {
            strokeBorder(dark, w, 40 + t, 16 + t, 124 - t, 80 - t, [235, 95, 95, 255]);
        }
        // 1px 深色 UI 水平分割线 y=42 贯通整行
        for (let x = 8; x < 172; x++) {
            if (x >= 40 && x < 43 || x >= 121 && x < 124) continue;
            dark.set([84, 84, 84, 255], (42 * w + x) * 4);
        }
        // "Flushed" 白字 [52..112, 23..37)
        for (let lx = 54; lx < 110; lx += 8) fillRect(dark, w, lx, 24, lx + 4, 36, [240, 240, 240, 255]);
        const darkOut = inpaintTextRegions(dark, w, h, [{text: 'Flushed', bbox: {x0: 44, y0: 20, x1: 120, y1: 41}}]);
        // 珊瑚红上边与 1px 水平分割线完整无损，正文区纯净回填深灰且无红晕
        expect(pixelAt(darkOut, w, 80, 18)).toEqual([235, 95, 95, 255]);
        expect(pixelAt(darkOut, w, 80, 42)).toEqual([84, 84, 84, 255]);
        for (let y = 24; y < 36; y++) {
            for (let x = 54; x < 110; x++) {
                expect(pixelAt(darkOut, w, x, y)).toEqual([54, 54, 54, 255]);
            }
        }

        // 2. 10_en-quality-mode.jpg: 亮蓝高亮框包裹 JPEG 浅灰标题栏 Left nozzle
        const bw = 180, bh = 80;
        const blueScene = makeImage(bw, bh, [232, 232, 232, 255]);
        // 标题栏浅灰底 [12..168, 16..42] 叠 ±2 JPEG 抖动
        for (let y = 16; y < 42; y++) {
            for (let x = 12; x < 168; x++) {
                const j = ((x + y) % 3) - 1;
                blueScene.set([210 + j, 210 + j, 210 + j, 255], (y * bw + x) * 4);
            }
        }
        for (let t = 0; t < 3; t++) {
            strokeBorder(blueScene, bw, 12 + t, 14 + t, 168 - t, 70 - t, [20, 100, 235, 255]);
        }
        for (let lx = 20; lx < 104; lx += 8) fillRect(blueScene, bw, lx, 22, lx + 4, 34, [32, 32, 32, 255]);
        const blueOut = inpaintTextRegions(blueScene, bw, bh, [{text: 'Left nozzle', bbox: {x0: 16, y0: 18, x1: 110, y1: 38}}]);
        // 蓝框左/上边完整保留，标题栏内部无蓝晕且干净擦除黑字
        expect(pixelAt(blueOut, bw, 60, 16)).toEqual([20, 100, 235, 255]);
        expect(pixelAt(blueOut, bw, 14, 28)).toEqual([20, 100, 235, 255]);
        for (let y = 22; y < 34; y++) {
            for (let x = 22; x < 102; x++) {
                const [r, g, b] = pixelAt(blueOut, bw, x, y);
                expect(Math.abs(r - 210)).toBeLessThanOrEqual(4);
                expect(Math.abs(g - 210)).toBeLessThanOrEqual(4);
                expect(Math.abs(b - 210)).toBeLessThanOrEqual(4);
            }
        }
    });

    it('05_image-6.png 90° 竖排黄框标注（左侧越界右框+深灰网格、右侧顶边紧贴黄框）四边黄框完整且零锯齿与黄三角渗染', () => {
        // 1. 左侧 90°-CCW 竖排黄框（Left nozzle only area）：左外为同色浅灰，右外为深灰主构建板，含 1px 横向网格线
        const lw = 220, lh = 360;
        const makeLeftBox = () => {
            const p = makeImage(lw, lh, [118, 118, 118, 255]);
            // x>=150 为深灰主构建板（对齐 05_image-6.png 右黄边紧邻深灰底板的真实几何）
            fillRect(p, lw, 150, 0, lw, lh, [72, 72, 72, 255]);
            // 1px 横向网格线每隔 24px 贯通全图
            for (let gy = 20; gy < lh; gy += 24) {
                for (let x = 0; x < lw; x++) {
                    const v = x < 150 ? 138 : 100;
                    p.set([v, v, v, 255], (gy * lw + x) * 4);
                }
            }
            // 3px 亮黄圆角框 [90..150, 20..330]
            for (let t = 0; t < 3; t++) {
                strokeBorder(p, lw, 90 + t, 20 + t, 150 - t, 330 - t, [245, 198, 74, 255]);
            }
            // 竖排白色正文墨迹 [108..132, 42..310]
            for (let ly = 44; ly < 306; ly += 10) fillRect(p, lw, 110, ly, 130, ly + 5, [235, 235, 235, 255]);
            return p;
        };

        // Case A: 真实 OCR 框 {x0:90, y0:28, x1:160, y1:328}（压在左黄框、越界右黄框 10px 到深灰构建板、下扩触及底黄框）
        // Case B: 左右均外探 2px 到框外（左探浅灰外沿、右探深灰构建板）
        for (const bbox of [
            {x0: 90, y0: 28, x1: 160, y1: 328},
            {x0: 88, y0: 28, x1: 152, y1: 328},
        ]) {
            const scene = makeLeftBox();
            const out = inpaintTextRegions(scene, lw, lh, [{text: 'Left nozzle only area', bbox, quarterTurn: 1}]);
            // 左/右/顶/底四边亮黄边框 100% 完好
            expect(pixelAt(out, lw, 91, 180)).toEqual([245, 198, 74, 255]);
            expect(pixelAt(out, lw, 148, 180)).toEqual([245, 198, 74, 255]);
            expect(pixelAt(out, lw, 120, 21)).toEqual([245, 198, 74, 255]);
            expect(pixelAt(out, lw, 120, 328)).toEqual([245, 198, 74, 255]);
            // 右侧深灰主构建板（x=154）未被浅灰/锯齿污染
            expect(pixelAt(out, lw, 154, 180)).toEqual([72, 72, 72, 255]);
            // 框内白字被干净擦回浅灰 [118,118,118]，无黄晕
            expect(pixelAt(out, lw, 120, 180)).toEqual([118, 118, 118, 255]);
        }

        // 2. 右侧 90°-CW 竖排黄框（Right nozzle only area）：顶边外扩紧贴亮黄上边框，验证顶部无黄色倒三角渗染
        const rw = 180, rh = 360;
        const rightScene = makeImage(rw, rh, [118, 118, 118, 255]);
        for (let gy = 20; gy < rh; gy += 24) {
            for (let x = 0; x < rw; x++) rightScene.set([138, 138, 138, 255], (gy * rw + x) * 4);
        }
        for (let t = 0; t < 3; t++) {
            strokeBorder(rightScene, rw, 60 + t, 20 + t, 118 - t, 332 - t, [245, 198, 74, 255]);
        }
        for (let ly = 44; ly < 312; ly += 10) fillRect(rightScene, rw, 78, ly, 100, ly + 5, [235, 235, 235, 255]);
        for (const rBbox of [
            {x0: 68, y0: 24, x1: 111, y1: 328},
            {x0: 68, y0: 24, x1: 120, y1: 328}, // 右侧越界 2px 到同色浅灰外沿，验证右侧向内跨过黄框裁切
        ]) {
            const rightOut = inpaintTextRegions(rightScene, rw, rh, [{
                text: 'Right nozzle only area',
                bbox: rBbox,
                quarterTurn: -1,
            }]);
            // 顶边与右边亮黄边框完好，且顶部内侧无任何黄色倒三角渗染
            expect(pixelAt(rightOut, rw, 89, 21)).toEqual([245, 198, 74, 255]);
            expect(pixelAt(rightOut, rw, 116, 180)).toEqual([245, 198, 74, 255]);
            for (let y = 24; y < 56; y++) {
                for (let x = 70; x < 108; x++) {
                    const [r, g, b] = pixelAt(rightOut, rw, x, y);
                    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(4);
                }
            }
        }
    });
});

describe('Offscreen 端到端 UI 截图编排：guardOnly 夹紧、胶囊居中、兄弟字号与脏矩形上传', () => {
    const sendMessage = vi.fn();
    let activePixels: Uint8ClampedArray;
    let activeWidth = 400;
    let activeHeight = 300;
    let lastCanvas: {
        width: number;
        height: number;
        lang: string;
        getContext: ReturnType<typeof vi.fn>;
        toBlob?: ReturnType<typeof vi.fn>;
        context: {
            font: string;
            textAlign: string;
            textBaseline: string;
            save: ReturnType<typeof vi.fn>;
            restore: ReturnType<typeof vi.fn>;
            measureText: ReturnType<typeof vi.fn>;
            drawImage: ReturnType<typeof vi.fn>;
            getImageData: ReturnType<typeof vi.fn>;
            putImageData: ReturnType<typeof vi.fn>;
        };
    };

    class MockImage {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        width = activeWidth;
        height = activeHeight;
        naturalWidth = activeWidth;
        naturalHeight = activeHeight;
        private _src = '';
        get src() { return this._src; }
        set src(value: string) {
            this._src = value;
            if (value) queueMicrotask(() => this.onload?.());
        }
    }

    beforeEach(() => {
        vi.resetAllMocks();
        clearImageRecognitionCache();
        mocks.encode.mockResolvedValue('data:image/png;base64,ui');
        vi.stubGlobal('Image', MockImage);
        vi.stubGlobal('chrome', {runtime: {sendMessage}});
        vi.stubGlobal('document', {
            createElement: vi.fn(() => {
                const context = {
                    font: '', direction: 'ltr', textAlign: 'left', textBaseline: 'alphabetic',
                    fillStyle: '', strokeStyle: '', lineWidth: 0, lineJoin: 'round',
                    save: vi.fn(), restore: vi.fn(),
                    beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
                    fillRect: vi.fn(), fillText: vi.fn(), strokeText: vi.fn(),
                    measureText: vi.fn((text: string) => {
                        const size = Number(/(?:400|600|700) ([\d.e+-]+)px/u.exec(context.font)?.[1] ?? 12);
                        const w = text.length * size * 0.85;
                        const middle = context.textBaseline === 'middle';
                        return {
                            width: w, actualBoundingBoxLeft: 0, actualBoundingBoxRight: w,
                            actualBoundingBoxAscent: size * (middle ? 0.45 : 0.75),
                            actualBoundingBoxDescent: size * (middle ? 0.45 : 0.15),
                        };
                    }),
                    drawImage: vi.fn(),
                    getImageData: vi.fn(() => ({data: activePixels})),
                    putImageData: vi.fn(),
                };
                lastCanvas = {
                    width: 0, height: 0, lang: '',
                    getContext: vi.fn(() => context),
                    toBlob: vi.fn((cb: (blob: Blob | null) => void) => cb(new Blob([new Uint8Array([137, 80, 78, 71])], {type: 'image/png'}))),
                    context,
                };
                return lastCanvas;
            }),
        });
    });

    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    it('Layer 紧邻 guardOnly("2") 时仅夹紧扩边而不丢弃，同时绿色 OK 居中保白、Auto 字号协调且走局部脏矩形上传', async () => {
        activeWidth = 420;
        activeHeight = 280;
        const white: readonly [number, number, number, number] = [255, 255, 255, 255];
        const green: readonly [number, number, number, number] = [0, 174, 66, 255];
        const dark: readonly [number, number, number, number] = [30, 30, 30, 255];
        activePixels = makeImage(activeWidth, activeHeight, white);

        // 绿色 OK 按钮 [300..380, 220..248)，白字 OK 在 [328..352, 227..241)
        fillRect(activePixels, activeWidth, 300, 220, 380, 248, green);
        fillRect(activePixels, activeWidth, 330, 229, 350, 239, white);

        // Layer [20..54, 40..56) 与 guardOnly("2") [57..68, 40..56)：原框分离（54 < 55），仅扩边碰撞
        fillRect(activePixels, activeWidth, 24, 43, 50, 53, dark);
        fillRect(activePixels, activeWidth, 58, 43, 66, 53, [20, 20, 20, 255]);

        // 同栏 UI 兄弟标签：Same as Global Plate Type 与 Auto
        fillRect(activePixels, activeWidth, 184, 83, 330, 93, dark);
        fillRect(activePixels, activeWidth, 184, 118, 220, 128, dark);

        const recognized: ImageTextRegion[] = [
            {text: 'Layer', bbox: {x0: 20, y0: 40, x1: 54, y1: 56}, fontSize: 16},
            {text: '', bbox: {x0: 57, y0: 40, x1: 68, y1: 56}, guardOnly: true},
            {text: 'Same as Global Plate Type', bbox: {x0: 180, y0: 80, x1: 340, y1: 98}, fontSize: 18},
            {text: 'Auto', bbox: {x0: 180, y0: 115, x1: 235, y1: 133}, fontSize: 18},
            {text: 'OK', bbox: {x0: 328, y0: 227, x1: 352, y1: 241}, fontSize: 14},
        ];
        mocks.mangaRecognize.mockResolvedValueOnce(recognized);
        sendMessage.mockImplementation((message, callback) => callback(
            message.type === 'fluentReadImageTranslateTexts'
                ? {success: true, translations: ['图层', '与全局打印板类型完全相同', '自动', '确定']}
                : undefined,
        ));

        const result = await translateImageInOffscreen('ui-dialog', 'en', 'Dialog', undefined, 'ui-dialog', false, 'paddle');

        // 1. Layer 未被丢弃，且 "2" 的像素完好无损
        const layerLine = result.lines.find(line => line.sourceText === 'Layer');
        expect(layerLine).toMatchObject({text: '图层'});
        expect(layerLine?.renderSkipped).toBeUndefined();
        expect(pixelAt(activePixels, activeWidth, 60, 48)).toEqual([20, 20, 20, 255]);

        // Layer 绘制框右边界被夹紧在 protectedBox.x0 (55) 之前，绝不覆盖 "2"
        const layerBlock = result.renderPlan!.textBlocks.find(block => block.text === '图层')!;
        expect(layerBlock.bbox.x1).toBeLessThanOrEqual(54);

        // 2. 绿色 OK 按钮保留白字且自动居中
        const okBlock = result.renderPlan!.textBlocks.find(block => block.text === '确定')!;
        expect(okBlock.align).toBe('center');
        expect(okBlock.color).toBe('#ffffff');
        expect(pixelAt(activePixels, activeWidth, 340, 234)).toEqual([0, 174, 66, 255]);

        // 3. Auto 字号被同栏兄弟 Same as Global Plate Type 协调下压，不再按 21.6px 放大
        const autoBlock = result.renderPlan!.textBlocks.find(block => block.text === '自动')!;
        expect(autoBlock.fontSize).toBeLessThan(18);

        // 4. willReadFrequently 开启，且稀疏 UI 图使用 7 参数局部脏矩形 putImageData 上传
        expect(lastCanvas.getContext).toHaveBeenCalledWith('2d', {willReadFrequently: true});
        expect(lastCanvas.context.putImageData.mock.calls.length).toBeGreaterThanOrEqual(3);
        for (const call of lastCanvas.context.putImageData.mock.calls) {
            expect(call).toHaveLength(7);
        }
        expect(getInpaintDirtyRects(recognized.filter(r => !r.guardOnly), activeWidth, activeHeight).length).toBeGreaterThanOrEqual(3);
    });

    it('半透明保护图同时启用 maskClamps 保护相邻数字，且紧凑表格表头紧邻 SI 数值（4.87 m）时夹紧而不丢弃', async () => {
        activeWidth = 320;
        activeHeight = 160;
        const darkBg: readonly [number, number, number, number] = [34, 38, 46, 255];
        const lightInk: readonly [number, number, number, number] = [235, 238, 245, 255];
        const siInk: readonly [number, number, number, number] = [200, 220, 240, 255];
        activePixels = makeImage(activeWidth, activeHeight, darkBg);

        // 1. 紧凑表格表头 Model [20..76, 20..34) 位于高置信 SI 数值 "4.87 m" [20..76, 38..52) 上方 4px（仅扩边碰撞，原框不相交）
        fillRect(activePixels, activeWidth, 24, 23, 72, 31, lightInk);
        fillRect(activePixels, activeWidth, 24, 41, 72, 49, siInk);

        // 2. 带透明孔的区域 Layer [140..210, 40..64) 紧邻 guardOnly("2") [213..228, 40..64)
        fillRect(activePixels, activeWidth, 144, 46, 172, 58, lightInk);
        fillRect(activePixels, activeWidth, 215, 46, 226, 58, siInk);
        // 在 Layer 绘字范围内放置低 alpha 孔，激活 alpha protection 路径同时验证相邻 "2" 不被擦碰
        activePixels.set([17, 53, 191, 96], (52 * activeWidth + 158) * 4);

        const recognized: ImageTextRegion[] = [
            {text: 'Model', bbox: {x0: 20, y0: 20, x1: 76, y1: 34}, fontSize: 14},
            {text: '4.87 m', bbox: {x0: 20, y0: 38, x1: 76, y1: 52}, fontSize: 14},
            {text: 'Layer', bbox: {x0: 140, y0: 40, x1: 210, y1: 64}, fontSize: 14},
            {text: '', bbox: {x0: 213, y0: 40, x1: 228, y1: 64}, guardOnly: true},
        ];
        mocks.mangaRecognize.mockResolvedValueOnce(recognized);
        sendMessage.mockImplementation((message, callback) => callback(
            message.type === 'fluentReadImageTranslateTexts'
                ? {success: true, translations: ['模型', '层']}
                : undefined,
        ));

        const result = await translateImageInOffscreen('si-and-alpha-clamp', 'en', 'Slicing', undefined, 'si-and-alpha-clamp', false, 'paddle');

        // 紧致墨迹缩框后 Layer 的 1px 透明孔居中劈开仅 28×12 的紧致字框时，严格 alpha 保护原子保留原图并完整返回译文
        expect(result.imageUnchanged).toBe(true);
        expect(result.lines.map(line => line.text)).toEqual(['模型', '4.87 m', '层']);
        expect(pixelAt(activePixels, activeWidth, 40, 45)).toEqual([200, 220, 240, 255]);
        expect(pixelAt(activePixels, activeWidth, 158, 52)).toEqual([17, 53, 191, 96]);
        expect(pixelAt(activePixels, activeWidth, 218, 52)).toEqual([200, 220, 240, 255]);
    });
});
