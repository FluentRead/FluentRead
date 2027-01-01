/**
 * @file src/features/image-translation/ocr/mangaDetectionHorizontalSplit.ts
 * 文件职责：在 DBNet 检测框后处理阶段，结合概率谷值与同帧 RGBA 像素证据拆分被弱尾迹误合并的水平控件与分栏框。
 * 主要内容：对宽长水平原始框逐列计算检测概率峰谷，仅在两侧均有强检测峰且谷内具备竖向 UI 边框线、背景色阶跃或宽死谷证据时拆分；在竖向边框或背景阶跃拆分后，仅当右侧紧邻边框存在垂直居中、高度显著低于正文且与正文按比例宽距隔离的小型下拉箭头或图标时才裁去前导图标，并输出左右硬边界供留白阶段夹紧，防止回扩吞入边框或箭头；对尾部紧跟独立高饱和彩色认证徽章（如蓝标、粉标及紧随其后的附带徽章）的无彩正文框，裁去尾部徽章并设置右硬边界，避免擦字时抹掉认证标识。
 * 模块边界：纯几何与像素只读算法，不创建 Canvas、不调用模型、不改动输入概率或像素缓冲，不依赖站点特征或语言词表。
 */

export interface DetectionBBox {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
}

export interface HorizontalSplitHardBounds {
    left?: number;
    right?: number;
}

export interface HorizontalSplitPart {
    bbox: DetectionBBox;
    hardBounds?: HorizontalSplitHardBounds;
}

export interface HorizontalSplitPixels {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    offsetX?: number;
    offsetY?: number;
    scale?: number;
}

export interface HorizontalSplitContext {
    probabilities: Float32Array;
    mapWidth: number;
    mapHeight: number;
    pixels?: HorizontalSplitPixels;
}

interface ValleySplit {
    leftEnd: number;
    rightStart: number;
    tightStart: number;
    isUiBoundary: boolean;
    hardRight?: number;
    hardLeft?: number;
}

interface ChevronTrimResult {
    newRel: number;
    hardLeftRel: number;
}

type Rgb = readonly [number, number, number];

const HIST_R = new Uint32Array(256);
const HIST_G = new Uint32Array(256);
const HIST_B = new Uint32Array(256);

function histogramMedian(hist: Uint32Array, target: number): number {
    let acc = 0;
    for (let i = 0; i < 255; i++) {
        acc += hist[i];
        if (acc > target) return i;
    }
    return 255;
}

function medianChannel(values: number[]): number {
    values.sort((a, b) => a - b);
    return values[values.length >> 1];
}

function rgbL1(a: Rgb, b: Rgb): number {
    return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

function pixelRgbL1(data: Uint8ClampedArray, offset: number, color: Rgb): number {
    return Math.abs(data[offset] - color[0]) + Math.abs(data[offset + 1] - color[1]) + Math.abs(data[offset + 2] - color[2]);
}

function clampInt(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

function hasPeak(colMax: Float32Array, start: number, end: number): boolean {
    for (let i = start; i < end; i++) {
        if (colMax[i] >= 0.3) return true;
    }
    return false;
}

function columnMedianRgb(pixels: HorizontalSplitPixels, px: number, py0: number, py1: number): Rgb {
    HIST_R.fill(0);
    HIST_G.fill(0);
    HIST_B.fill(0);
    const {data, width} = pixels;
    for (let py = py0; py < py1; py++) {
        const offset = (py * width + px) * 4;
        HIST_R[data[offset]]++;
        HIST_G[data[offset + 1]]++;
        HIST_B[data[offset + 2]]++;
    }
    const target = (py1 - py0) >> 1;
    return [histogramMedian(HIST_R, target), histogramMedian(HIST_G, target), histogramMedian(HIST_B, target)];
}

function regionBackgroundRgb(pixels: HorizontalSplitPixels, pxStart: number, pxEnd: number, py0: number, py1: number): Rgb {
    HIST_R.fill(0);
    HIST_G.fill(0);
    HIST_B.fill(0);
    const {data, width, height} = pixels;
    let count = 0;
    // 优先采样字框上下边缘与框外 1-2px 条带，避免侧翼列中的正文笔画淹没真实底色中位数。
    const rows = [py0 - 2, py0 - 1, py0, py1 - 1, py1, py1 + 1];
    for (const py of rows) {
        if (py < 0 || py >= height) continue;
        const rowBase = py * width;
        for (let px = pxStart; px < pxEnd; px++) {
            const offset = (rowBase + px) * 4;
            HIST_R[data[offset]]++;
            HIST_G[data[offset + 1]]++;
            HIST_B[data[offset + 2]]++;
            count++;
        }
    }
    const target = count >> 1;
    return [histogramMedian(HIST_R, target), histogramMedian(HIST_G, target), histogramMedian(HIST_B, target)];
}

function isVerticalBorderColumn(
    pixels: HorizontalSplitPixels,
    px: number,
    py0: number,
    py1: number,
    leftBg: Rgb,
    rightBg: Rgb,
): boolean {
    const ph = py1 - py0;
    const stroke = columnMedianRgb(pixels, px, py0, py1);
    if (rgbL1(stroke, leftBg) < 24 || rgbL1(stroke, rightBg) < 24) return false;
    const nearLeft = columnMedianRgb(pixels, Math.max(0, px - 2), py0, py1);
    const nearRight = columnMedianRgb(pixels, Math.min(pixels.width - 1, px + 2), py0, py1);
    if (Math.max(rgbL1(stroke, nearLeft), rgbL1(stroke, nearRight)) < 24) return false;
    const {data, width, height} = pixels;
    const matches = (py: number) => pixelRgbL1(data, (py * width + px) * 4, stroke) <= 24;
    let bestRun = 0;
    let bestStart = py0;
    let bestEnd = py0;
    let runStart = -1;
    for (let py = py0; py < py1; py++) {
        if (matches(py)) {
            if (runStart < 0) runStart = py;
            const len = py - runStart + 1;
            if (len > bestRun) {
                bestRun = len;
                bestStart = runStart;
                bestEnd = py + 1;
            }
        } else {
            runStart = -1;
        }
    }
    if (bestRun < Math.ceil(ph * 0.9)) return false;
    const extendsAbove = bestStart === py0 && py0 >= 2 && matches(py0 - 1) && matches(py0 - 2);
    const extendsBelow = bestEnd === py1 && py1 + 2 <= height && matches(py1) && matches(py1 + 1);
    return extendsAbove || extendsBelow;
}

function findUiBoundaryInValley(
    box: DetectionBBox,
    vStart: number,
    vEnd: number,
    pixels: HorizontalSplitPixels,
): ValleySplit | undefined {
    const offsetX = pixels.offsetX ?? 0;
    const offsetY = pixels.offsetY ?? 0;
    const scale = pixels.scale ?? 1;
    const py0 = clampInt(offsetY + Math.round(box.y0 * scale), 0, pixels.height - 1);
    const py1 = clampInt(offsetY + Math.round(box.y1 * scale), py0 + 1, pixels.height);
    if (py1 - py0 < 4) return;
    const pxLeft = clampInt(offsetX + Math.round((box.x0 + vStart) * scale), 0, pixels.width - 1);
    const pxRight = clampInt(offsetX + Math.round((box.x0 + vEnd - 1) * scale), pxLeft, pixels.width - 1);
    const leftFlankStart = Math.max(0, pxLeft - 4);
    const rightFlankEnd = Math.min(pixels.width, pxRight + 5);
    if (leftFlankStart >= pxLeft || pxRight + 1 >= rightFlankEnd) return;
    const leftBg = regionBackgroundRgb(pixels, leftFlankStart, pxLeft, py0, py1);
    const rightBg = regionBackgroundRgb(pixels, pxRight + 1, rightFlankEnd, py0, py1);

    let borderFirst = -1;
    let borderLast = -1;
    for (let px = pxLeft; px <= pxRight; px++) {
        if (isVerticalBorderColumn(pixels, px, py0, py1, leftBg, rightBg)) {
            if (borderFirst < 0) borderFirst = px;
            borderLast = px;
        }
    }
    if (borderFirst >= 0) {
        const hardRight = clampInt(Math.floor((borderFirst - offsetX) / scale) - box.x0, vStart, box.x1 - box.x0);
        const rightStart = clampInt(Math.ceil((borderLast + 1 - offsetX) / scale) - box.x0, vStart, box.x1 - box.x0 - 1);
        return {
            leftEnd: vStart,
            rightStart,
            tightStart: Math.max(rightStart, vEnd),
            isUiBoundary: true,
            hardRight,
            hardLeft: rightStart,
        };
    }

    if (rgbL1(leftBg, rightBg) < 24) return;
    const scanStart = Math.max(0, pxLeft - 1);
    const scanEnd = Math.min(pixels.width - 1, pxRight + 1);
    const colBgs: Rgb[] = [];
    for (let px = scanStart; px <= scanEnd; px++) {
        colBgs.push(columnMedianRgb(pixels, px, py0, py1));
    }
    let maxJump = 0;
    let bestIndex = 0;
    for (let i = 0; i + 1 < colBgs.length; i++) {
        const next = Math.min(colBgs.length - 1, i + 2);
        const jump = rgbL1(colBgs[i], colBgs[next]);
        if (jump > maxJump) {
            maxJump = jump;
            bestIndex = i;
        }
    }
    if (maxJump < 24) return;
    const stepPx = scanStart + bestIndex + 1;
    const stepRel = clampInt(Math.round((stepPx - offsetX) / scale) - box.x0, vStart, vEnd);
    return {
        leftEnd: vStart,
        rightStart: stepRel,
        tightStart: Math.max(stepRel, vEnd),
        isUiBoundary: true,
        hardRight: stepRel,
        hardLeft: stepRel,
    };
}

function findWideDeadValley(colMax: Float32Array, h: number, vStart: number, vEnd: number): ValleySplit | undefined {
    const minDeadWidth = Math.max(5, Math.round(h * 0.65));
    let bestLen = 0;
    let bestStart = vStart;
    let bestEnd = vStart;
    let runStart = -1;
    for (let dx = vStart; dx < vEnd; dx++) {
        if (colMax[dx] < 0.15) {
            if (runStart < 0) runStart = dx;
            const len = dx - runStart + 1;
            if (len > bestLen) {
                bestLen = len;
                bestStart = runStart;
                bestEnd = dx + 1;
            }
        } else {
            runStart = -1;
        }
    }
    if (bestLen < minDeadWidth) return;
    return {leftEnd: bestStart, rightStart: bestEnd, tightStart: bestEnd, isUiBoundary: false};
}

function trimLeadingChevron(
    box: DetectionBBox,
    relStart: number,
    colMax: Float32Array,
    pixels: HorizontalSplitPixels,
): ChevronTrimResult | undefined {
    const offsetX = pixels.offsetX ?? 0;
    const offsetY = pixels.offsetY ?? 0;
    const scale = pixels.scale ?? 1;
    const sx0 = box.x0 + relStart;
    const px0 = clampInt(offsetX + Math.round(sx0 * scale), 0, pixels.width - 1);
    const px1 = clampInt(offsetX + Math.round(box.x1 * scale), px0 + 1, pixels.width);
    const py0 = clampInt(offsetY + Math.round(box.y0 * scale), 0, pixels.height - 1);
    const py1 = clampInt(offsetY + Math.round(box.y1 * scale), py0 + 1, pixels.height);
    const pw = px1 - px0;
    const ph = py1 - py0;
    if (pw < 8 || ph < 4) return;

    const {data, width} = pixels;
    HIST_R.fill(0);
    HIST_G.fill(0);
    HIST_B.fill(0);
    const topRow = py0 * width;
    const bottomRow = (py1 - 1) * width;
    for (let cx = 0; cx < pw; cx++) {
        const oTop = (topRow + px0 + cx) * 4;
        const oBot = (bottomRow + px0 + cx) * 4;
        HIST_R[data[oTop]]++;
        HIST_G[data[oTop + 1]]++;
        HIST_B[data[oTop + 2]]++;
        HIST_R[data[oBot]]++;
        HIST_G[data[oBot + 1]]++;
        HIST_B[data[oBot + 2]]++;
    }
    const bg: Rgb = [histogramMedian(HIST_R, pw), histogramMedian(HIST_G, pw), histogramMedian(HIST_B, pw)];

    const colHasInk = new Uint8Array(pw);
    const colMinY = new Int32Array(pw);
    const colMaxY = new Int32Array(pw);
    for (let cx = 0; cx < pw; cx++) {
        let minY = ph;
        let maxY = -1;
        for (let cy = 0; cy < ph; cy++) {
            const offset = ((py0 + cy) * width + px0 + cx) * 4;
            if (pixelRgbL1(data, offset, bg) >= 36) {
                if (cy < minY) minY = cy;
                maxY = cy;
            }
        }
        if (maxY >= 0) {
            colHasInk[cx] = 1;
            colMinY[cx] = minY;
            colMaxY[cx] = maxY;
        }
    }

    let cx = 0;
    while (cx < pw && !colHasInk[cx]) cx++;
    const iconStart = cx;
    if (iconStart >= pw || iconStart > Math.max(8, Math.round(ph * 0.6))) return;

    let iconMinY = ph;
    let iconMaxY = -1;
    while (cx < pw && colHasInk[cx]) {
        if (colMinY[cx] < iconMinY) iconMinY = colMinY[cx];
        if (colMaxY[cx] > iconMaxY) iconMaxY = colMaxY[cx];
        cx++;
    }
    const iconEnd = cx;
    const iconWidth = iconEnd - iconStart;
    const iconHeight = iconMaxY - iconMinY + 1;
    if (iconWidth < 2 || iconWidth > Math.max(12, Math.round(ph * 0.85))) return;
    if (iconHeight > Math.round(ph * 0.55)) return;
    const iconCenter = (iconMinY + iconMaxY) / 2;
    const boxCenter = (ph - 1) / 2;
    if (Math.abs(iconCenter - boxCenter) > ph * 0.25) return;

    while (cx < pw && !colHasInk[cx]) cx++;
    const textStart = cx;
    const gap = textStart - iconEnd;
    if (textStart >= pw || gap < Math.max(3, Math.round(ph * 0.16))) return;

    let textMinY = ph;
    let textMaxY = -1;
    const innerGaps: number[] = [];
    let cursor = textStart;
    while (cursor < pw) {
        while (cursor < pw && colHasInk[cursor]) {
            if (colMinY[cursor] < textMinY) textMinY = colMinY[cursor];
            if (colMaxY[cursor] > textMaxY) textMaxY = colMaxY[cursor];
            cursor++;
        }
        const gapStart = cursor;
        while (cursor < pw && !colHasInk[cursor]) cursor++;
        if (cursor < pw) innerGaps.push(cursor - gapStart);
    }
    const textInkHeight = textMaxY - textMinY + 1;
    if (iconHeight > textInkHeight * 0.75) return;
    if (innerGaps.length > 0 && gap <= medianChannel(innerGaps) * 1.35) return;

    const newRel = Math.floor((px0 + textStart - offsetX) / scale) - box.x0;
    const w = box.x1 - box.x0;
    if (newRel <= relStart || newRel >= w - 1 || !hasPeak(colMax, newRel, w)) return;
    const hardLeftRel = Math.min(newRel, Math.ceil((px0 + iconEnd + 1 - offsetX) / scale) - box.x0);
    return {newRel, hardLeftRel};
}

interface InkRun {
    start: number;
    end: number;
    minY: number;
    maxY: number;
    total: number;
    chromatic: number;
    sumR: number;
    sumG: number;
    sumB: number;
}

function meanRunChroma(sumR: number, sumG: number, sumB: number, total: number): number {
    const r = sumR / total, g = sumG / total, b = sumB / total;
    return Math.max(r, g, b) - Math.min(r, g, b);
}

function extractHorizontalInkRuns(
    pixels: HorizontalSplitPixels,
    px0: number,
    py0: number,
    pw: number,
    ph: number,
    bg: Rgb,
): InkRun[] {
    const {data, width} = pixels;
    const colHasInk = new Uint8Array(pw);
    const colMinY = new Int32Array(pw);
    const colMaxY = new Int32Array(pw);
    const colChromatic = new Uint16Array(pw);
    const colTotalInk = new Uint16Array(pw);
    const colSumR = new Uint32Array(pw);
    const colSumG = new Uint32Array(pw);
    const colSumB = new Uint32Array(pw);
    for (let cx = 0; cx < pw; cx++) {
        let minY = ph;
        let maxY = -1;
        for (let cy = 0; cy < ph; cy++) {
            const o = ((py0 + cy) * width + px0 + cx) * 4;
            if (pixelRgbL1(data, o, bg) < 42) continue;
            colHasInk[cx] = 1;
            colTotalInk[cx]++;
            if (cy < minY) minY = cy;
            maxY = cy;
            const r = data[o], g = data[o + 1], b = data[o + 2];
            colSumR[cx] += r;
            colSumG[cx] += g;
            colSumB[cx] += b;
            if (Math.max(r, g, b) - Math.min(r, g, b) >= 48) colChromatic[cx]++;
        }
        colMinY[cx] = minY;
        colMaxY[cx] = maxY;
    }
    const runs: InkRun[] = [];
    let cx = 0;
    while (cx < pw) {
        while (cx < pw && !colHasInk[cx]) cx++;
        if (cx >= pw) break;
        const start = cx;
        let minY = ph, maxY = -1, total = 0, chromatic = 0, sumR = 0, sumG = 0, sumB = 0;
        while (cx < pw && colHasInk[cx]) {
            if (colMinY[cx] < minY) minY = colMinY[cx];
            if (colMaxY[cx] > maxY) maxY = colMaxY[cx];
            total += colTotalInk[cx];
            chromatic += colChromatic[cx];
            sumR += colSumR[cx];
            sumG += colSumG[cx];
            sumB += colSumB[cx];
            cx++;
        }
        runs.push({start, end: cx, minY, maxY, total, chromatic, sumR, sumG, sumB});
    }
    return runs;
}

function summarizeRunRange(runs: readonly InkRun[], from: number, to: number) {
    let total = 0, chromatic = 0, sumR = 0, sumG = 0, sumB = 0, minY = Infinity, maxY = -1;
    const innerGaps: number[] = [];
    for (let i = from; i < to; i++) {
        const run = runs[i];
        total += run.total;
        chromatic += run.chromatic;
        sumR += run.sumR;
        sumG += run.sumG;
        sumB += run.sumB;
        if (run.minY < minY) minY = run.minY;
        if (run.maxY > maxY) maxY = run.maxY;
        if (i + 1 < to) innerGaps.push(runs[i + 1].start - run.end);
    }
    return {total, chromatic, sumR, sumG, sumB, inkHeight: maxY - minY + 1, innerGaps};
}

function isOversizedUiIcon(run: InkRun, gap: number, ph: number, textInkHeight: number, innerGaps: number[]): boolean {
    const runW = run.end - run.start;
    const runH = run.maxY - run.minY + 1;
    const tallerThanText = runW >= Math.round(textInkHeight * 0.85)
        && runH >= Math.ceil(textInkHeight * 1.15)
        && gap >= Math.max(4, Math.round(textInkHeight * 0.35))
        && (innerGaps.length === 0 || gap > medianChannel(innerGaps) * 1.4);
    // 紧框被降部（g/p）撑满时，框内满高宽图标（单选圆、堆叠标、齿轮、线轴）以满高近似方形形态区分单字母。
    const fullBoxSquareIcon = runW >= Math.round(ph * 0.85)
        && runH >= Math.ceil(ph * 0.88)
        && gap >= Math.max(4, Math.round(ph * 0.25))
        && (innerGaps.length === 0 || gap > medianChannel(innerGaps) * 1.5);
    return runW <= Math.round(ph * 1.5) && (tallerThanText || fullBoxSquareIcon);
}

function isCenteredChevronRun(run: InkRun, gap: number, ph: number, textInkHeight: number, innerGaps: number[]): boolean {
    const runW = run.end - run.start;
    const runH = run.maxY - run.minY + 1;
    const iconCenter = (run.minY + run.maxY) / 2;
    const boxCenter = (ph - 1) / 2;
    return runW >= 2 && runW <= Math.max(12, Math.round(ph * 0.85))
        && runH <= Math.round(ph * 0.55) && runH <= textInkHeight * 0.75
        && Math.abs(iconCenter - boxCenter) <= ph * 0.25
        && gap >= Math.max(8, Math.round(ph * 0.5))
        && (innerGaps.length === 0 || gap > Math.max(...innerGaps) * 1.5);
}

function projectPartPixels(partBox: DetectionBBox, pixels: HorizontalSplitPixels) {
    const w = partBox.x1 - partBox.x0;
    const h = partBox.y1 - partBox.y0;
    if (h < 8 || w < h * 2) return;
    const offsetX = pixels.offsetX ?? 0;
    const offsetY = pixels.offsetY ?? 0;
    const scale = pixels.scale ?? 1;
    const px0 = clampInt(offsetX + Math.round(partBox.x0 * scale), 0, pixels.width - 1);
    const px1 = clampInt(offsetX + Math.round(partBox.x1 * scale), px0 + 1, pixels.width);
    const py0 = clampInt(offsetY + Math.round(partBox.y0 * scale), 0, pixels.height - 1);
    const py1 = clampInt(offsetY + Math.round(partBox.y1 * scale), py0 + 1, pixels.height);
    const pw = px1 - px0;
    const ph = py1 - py0;
    if (pw < ph * 2 || ph < 8) return;
    return {w, h, offsetX, scale, px0, px1, py0, py1, pw, ph};
}

function mergeRunCluster(runs: readonly InkRun[], startIdx: number, direction: 1 | -1, maxInternalGap: number, maxWidth: number): {run: InkRun; endIdx: number} {
    const seed = runs[startIdx];
    let start = seed.start, end = seed.end, minY = seed.minY, maxY = seed.maxY;
    let total = seed.total, chromatic = seed.chromatic, sumR = seed.sumR, sumG = seed.sumG, sumB = seed.sumB;
    let idx = startIdx;
    while (idx + direction >= 0 && idx + direction < runs.length) {
        const next = runs[idx + direction];
        const internalGap = direction === 1 ? next.start - end : start - next.end;
        const nextStart = Math.min(start, next.start), nextEnd = Math.max(end, next.end);
        if (internalGap > maxInternalGap || nextEnd - nextStart > maxWidth) break;
        start = nextStart; end = nextEnd;
        minY = Math.min(minY, next.minY); maxY = Math.max(maxY, next.maxY);
        total += next.total; chromatic += next.chromatic;
        sumR += next.sumR; sumG += next.sumG; sumB += next.sumB;
        idx += direction;
    }
    return {run: {start, end, minY, maxY, total, chromatic, sumR, sumG, sumB}, endIdx: idx};
}

interface CachedPartAnalysis {
    readonly proj: NonNullable<ReturnType<typeof projectPartPixels>>;
    readonly bg: Rgb;
    readonly runs: InkRun[];
}

function inspectBoxEdgesAndChromaFromRuns(
    runs: readonly InkRun[],
    pw: number,
    minGap: number,
): {leftClear: boolean; rightClear: boolean; bodyIsChromatic: boolean} {
    let total = 0, sumR = 0, sumG = 0, sumB = 0;
    for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        total += run.total;
        sumR += run.sumR;
        sumG += run.sumG;
        sumB += run.sumB;
    }
    return {
        leftClear: runs.length === 0 || runs[0].start >= minGap,
        rightClear: runs.length === 0 || runs[runs.length - 1].end <= pw - minGap,
        bodyIsChromatic: total >= 12 && meanRunChroma(sumR, sumG, sumB, total) >= 36,
    };
}

function inspectBoxEdgesAndChroma(
    pixels: HorizontalSplitPixels,
    px0: number,
    px1: number,
    py0: number,
    py1: number,
    bg: Rgb,
    minGap: number,
): {leftClear: boolean; rightClear: boolean; bodyIsChromatic: boolean} {
    const {data, width} = pixels;
    const pw = px1 - px0;
    const ph = py1 - py0;
    let leftClear = true;
    let rightClear = true;
    let total = 0, sumR = 0, sumG = 0, sumB = 0;
    for (let cx = 0; cx < pw; cx++) {
        for (let cy = 0; cy < ph; cy++) {
            const o = ((py0 + cy) * width + px0 + cx) * 4;
            if (pixelRgbL1(data, o, bg) < 42) continue;
            if (cx < minGap) leftClear = false;
            if (cx >= pw - minGap) rightClear = false;
            total++;
            sumR += data[o];
            sumG += data[o + 1];
            sumB += data[o + 2];
        }
    }
    return {
        leftClear,
        rightClear,
        bodyIsChromatic: total >= 12 && meanRunChroma(sumR, sumG, sumB, total) >= 36,
    };
}

function isAdjacentUiChromeRun(run: InkRun, ph: number, bodyIsChromatic: boolean, allowChevron: boolean): boolean {
    const rw = run.end - run.start;
    const rh = run.maxY - run.minY + 1;
    const isChromatic = !bodyIsChromatic && run.total >= 10 && run.chromatic * 4 >= run.total;
    const isChevron = allowChevron && rw >= 2 && rw <= Math.max(14, Math.round(ph * 0.9))
        && rh <= Math.round(ph * 0.65)
        && Math.abs((run.minY + run.maxY) / 2 - (ph - 1) / 2) <= ph * 0.3;
    const isIcon = rw >= Math.round(ph * 0.55) && rw <= Math.round(ph * 1.8) && rh >= Math.round(ph * 0.65);
    return isChromatic || isChevron || isIcon;
}

/** 扫描检测框紧邻左右留白区内的 UI 控件（下拉箭头、单选圆、线轴/齿轮/堆叠图标、控件边线），写入硬边界防止 padMangaOcrDetectionBox 吞噬图标。 */
function clampPaddingToAdjacentUiChrome(
    part: HorizontalSplitPart,
    pixels: HorizontalSplitPixels,
    cached?: CachedPartAnalysis,
): HorizontalSplitPart {
    const partBox = part.bbox;
    let offsetX: number, scale: number, px0: number, px1: number, py0: number, py1: number, ph: number;
    let bg: Rgb;
    let edgesAndChroma: {leftClear: boolean; rightClear: boolean; bodyIsChromatic: boolean};
    if (cached) {
        ({offsetX, scale, px0, px1, py0, py1, ph} = cached.proj);
        bg = cached.bg;
        const minGap = Math.max(2, Math.round(ph * 0.14));
        edgesAndChroma = inspectBoxEdgesAndChromaFromRuns(cached.runs, cached.proj.pw, minGap);
    } else {
        offsetX = pixels.offsetX ?? 0;
        const offsetY = pixels.offsetY ?? 0;
        scale = pixels.scale ?? 1;
        px0 = clampInt(offsetX + Math.round(partBox.x0 * scale), 0, pixels.width - 1);
        px1 = clampInt(offsetX + Math.round(partBox.x1 * scale), px0 + 1, pixels.width);
        py0 = clampInt(offsetY + Math.round(partBox.y0 * scale), 0, pixels.height - 1);
        py1 = clampInt(offsetY + Math.round(partBox.y1 * scale), py0 + 1, pixels.height);
        ph = py1 - py0;
        if (ph < 6 || px1 - px0 < 6) return part;
        bg = regionBackgroundRgb(pixels, px0, px1, py0, py1);
        const minGap = Math.max(2, Math.round(ph * 0.14));
        edgesAndChroma = inspectBoxEdgesAndChroma(pixels, px0, px1, py0, py1, bg, minGap);
    }
    const minGap = Math.max(2, Math.round(ph * 0.14));
    const maxInternalGap = Math.max(3, Math.round(ph * 0.16));
    const maxIconW = Math.round(ph * 1.8);
    const {leftClear, rightClear, bodyIsChromatic} = edgesAndChroma;
    let hardLeft = part.hardBounds?.left;
    let hardRight = part.hardBounds?.right;

    if (hardLeft === undefined && px0 > 0) {
        const probeW = Math.min(px0, Math.max(12, Math.round(ph * 2.2)));
        const probeX0 = px0 - probeW;
        const runs = extractHorizontalInkRuns(pixels, probeX0, py0, probeW, ph, bg);
        if (runs.length) {
            let idx = runs.length - 1;
            let textEdge = probeW;
            const touchesEdge = runs[idx].end >= probeW - 1;
            if (touchesEdge && runs[idx].end - runs[idx].start <= 3) {
                textEdge = runs[idx].start;
                idx--;
            }
            if (idx >= 0 && (touchesEdge && textEdge === probeW && leftClear || textEdge - runs[idx].end >= minGap)) {
                const {run: merged} = mergeRunCluster(runs, idx, -1, maxInternalGap, maxIconW);
                if (merged.start > 0 && isAdjacentUiChromeRun(merged, ph, bodyIsChromatic, true)) {
                    hardLeft = Math.min(partBox.x0, Math.ceil((probeX0 + merged.end + 1 - offsetX) / scale));
                }
            }
        }
    }

    if (hardRight === undefined && px1 < pixels.width) {
        const probeW = Math.min(pixels.width - px1, Math.max(12, Math.round(ph * 2.2)));
        const runs = extractHorizontalInkRuns(pixels, px1, py0, probeW, ph, bg);
        if (runs.length) {
            let idx = 0;
            let textEdge = 0;
            const touchesEdge = runs[0].start <= 1;
            if (touchesEdge && runs[0].end - runs[0].start <= 3) {
                textEdge = runs[0].end;
                idx++;
            }
            if (idx < runs.length && (touchesEdge && textEdge === 0 && rightClear || runs[idx].start - textEdge >= minGap)) {
                const {run: merged} = mergeRunCluster(runs, idx, 1, maxInternalGap, maxIconW);
                const allowRightChevron = runs[idx].start - textEdge >= Math.max(8, Math.round(ph * 0.5));
                if (merged.end < probeW && isAdjacentUiChromeRun(merged, ph, bodyIsChromatic, allowRightChevron)) {
                    hardRight = Math.max(partBox.x1, Math.floor((px1 + merged.start - 1 - offsetX) / scale));
                }
            }
        }
    }

    if (hardLeft === part.hardBounds?.left && hardRight === part.hardBounds?.right) return part;
    return {
        bbox: partBox,
        hardBounds: {
            ...(hardLeft !== undefined ? {left: hardLeft} : {}),
            ...(hardRight !== undefined ? {right: hardRight} : {}),
        },
    };
}

/** 裁去正文左侧独立色块图例、彩色徽标/单选圆、实心方块、超大线框图标或孤立下拉箭头，并写入左硬边界保护 UI 控件。 */
function trimLeadingUiChrome(
    part: HorizontalSplitPart,
    box: DetectionBBox,
    colMax: Float32Array,
    pixels: HorizontalSplitPixels,
    cached: CachedPartAnalysis,
): HorizontalSplitPart {
    const partBox = part.bbox;
    const {h, offsetX, scale, px0, ph} = cached.proj;
    const runs = cached.runs;
    if (runs.length >= 2) {
        const first = runs[0];
        const second = runs[1];
        const runW = first.end - first.start;
        const runH = first.maxY - first.minY + 1;
        const gap = second.start - first.end;
        const body = summarizeRunRange(runs, 1, runs.length);
        const textSpanW = runs[runs.length - 1].end - second.start;
        const nearLeft = first.start <= Math.max(8, Math.round(ph * 0.6));
        const hasBody = body.total >= 20 && textSpanW >= Math.round(ph * 0.9);
        const chromaticSwatch = nearLeft && hasBody
            && runW >= 4 && runW <= Math.round(ph * 1.6)
            && gap >= Math.max(3, Math.round(ph * 0.16))
            && first.total >= 12 && first.chromatic * 4 >= first.total
            && meanRunChroma(first.sumR, first.sumG, first.sumB, first.total) >= 36
            && meanRunChroma(body.sumR, body.sumG, body.sumB, body.total) <= 24;
        const solidSquareSwatch = nearLeft && hasBody
            && runW >= 6 && runH >= 6 && runW <= Math.round(ph * 1.35)
            && runW * 4 >= runH * 3 && runH * 4 >= runW * 3
            && first.total * 100 >= runW * runH * 72
            && gap >= Math.max(4, Math.round(ph * 0.22))
            && (body.innerGaps.length === 0 || gap > medianChannel(body.innerGaps) * 1.35);
        const hollowChromaticIcon = nearLeft && hasBody
            && runW >= 6 && runH >= 6 && runW <= Math.round(ph * 1.6)
            && runW * 4 >= runH * 3 && runH * 4 >= runW * 3
            && first.total * 100 < runW * runH * 72
            && first.total >= 12 && first.chromatic * 4 >= first.total
            && meanRunChroma(first.sumR, first.sumG, first.sumB, first.total) >= 36
            && runH >= Math.ceil(body.inkHeight * 1.15)
            && gap >= Math.max(4, Math.round(ph * 0.12));
        let trimEnd = first.end;
        let nextStart = second.start;
        let oversizedIcon = nearLeft && hasBody && isOversizedUiIcon(first, gap, ph, body.inkHeight, body.innerGaps);
        if (!oversizedIcon && nearLeft && runs.length >= 3) {
            const cluster = mergeRunCluster(runs, 0, 1, Math.max(3, Math.round(ph * 0.16)), Math.round(ph * 1.5));
            if (cluster.endIdx > 0 && cluster.endIdx + 1 < runs.length) {
                const cNext = runs[cluster.endIdx + 1];
                const cBody = summarizeRunRange(runs, cluster.endIdx + 1, runs.length);
                const cSpanW = runs[runs.length - 1].end - cNext.start;
                if (cBody.total >= 20 && cSpanW >= Math.round(ph * 0.9)
                    && isOversizedUiIcon(cluster.run, cNext.start - cluster.run.end, ph, cBody.inkHeight, cBody.innerGaps)) {
                    oversizedIcon = true;
                    trimEnd = cluster.run.end;
                    nextStart = cNext.start;
                }
            }
        }
        if (chromaticSwatch || solidSquareSwatch || hollowChromaticIcon || oversizedIcon) {
            const newX0 = Math.floor((px0 + nextStart - offsetX) / scale);
            const hardLeft = Math.min(newX0, Math.ceil((px0 + trimEnd + 1 - offsetX) / scale));
            if (newX0 > partBox.x0 && newX0 < partBox.x1 - Math.max(4, Math.round(h * 0.5))
                && hasPeak(colMax, newX0 - box.x0, partBox.x1 - box.x0)) {
                return {
                    bbox: {...partBox, x0: newX0},
                    hardBounds: {...part.hardBounds, left: part.hardBounds?.left !== undefined ? Math.max(part.hardBounds.left, hardLeft) : hardLeft},
                };
            }
        }
    }

    if (part.hardBounds?.left !== undefined) return part;
    const partColMax = colMax.subarray(partBox.x0 - box.x0, partBox.x1 - box.x0);
    const trimmed = trimLeadingChevron(partBox, 0, partColMax, pixels);
    if (!trimmed) return part;
    return {
        bbox: {...partBox, x0: partBox.x0 + trimmed.newRel},
        hardBounds: {...part.hardBounds, left: partBox.x0 + trimmed.hardLeftRel},
    };
}

/** 识别并裁去正文右侧紧邻的独立高饱和彩色认证徽章、右侧下拉箭头或超大尾部图标，保护 UI 控件与认证标不被擦除。 */
function trimTrailingUiChrome(
    part: HorizontalSplitPart,
    box: DetectionBBox,
    colMax: Float32Array,
    cached: CachedPartAnalysis,
): HorizontalSplitPart {
    const partBox = part.bbox;
    const {w, h, offsetX, scale, px0, pw, ph} = cached.proj;
    const runs = cached.runs;
    if (runs.length < 2) return part;

    // 1. 高饱和彩色认证徽章及附带徽章（原有逻辑保持不变）。
    if (w >= h * 2.5 && pw >= ph * 2.5 && runs.length >= 3) {
        const maxBadgeW = Math.round(ph * 2.4);
        const minTailX = Math.floor(pw * 0.5);
        let cutIndex = -1;
        const minSearchIdx = Math.max(2, runs.length - 4);
        for (let i = runs.length - 1; i >= minSearchIdx; i--) {
            const run = runs[i];
            const runW = run.end - run.start;
            if (run.start < minTailX || runW < 4 || runW > maxBadgeW) continue;
            const prev = runs[i - 1];
            const gap = run.start - prev.end;
            if (gap < Math.max(2, Math.round(ph * 0.1))) continue;
            if (run.total >= 12 && run.chromatic * 4 >= run.total) {
                cutIndex = i;
            }
        }
        if (cutIndex >= 0) {
            const body = summarizeRunRange(runs, 0, cutIndex);
            if (body.total >= 20 && body.chromatic * 10 <= body.total) {
                const textEndPx = runs[cutIndex - 1].end;
                const badgeStartPx = runs[cutIndex].start;
                const newX1 = Math.ceil((px0 + textEndPx - offsetX) / scale);
                const hardRight = Math.max(newX1, Math.floor((px0 + badgeStartPx - 1 - offsetX) / scale));
                if (newX1 > partBox.x0 + h && newX1 < partBox.x1) {
                    return {
                        bbox: {...partBox, x1: newX1},
                        hardBounds: {...part.hardBounds, right: part.hardBounds?.right !== undefined ? Math.min(part.hardBounds.right, hardRight) : hardRight},
                    };
                }
            }
        }
    }

    // 2. 尾部下拉箭头 v 或超大尾部线框图标（如三层堆叠图标）。
    const last = runs[runs.length - 1];
    const prev = runs[runs.length - 2];
    const gap = last.start - prev.end;
    const nearRight = pw - last.end <= Math.max(8, Math.round(ph * 0.6));
    if (!nearRight || last.start < Math.floor(pw * 0.5)) return part;
    const body = summarizeRunRange(runs, 0, runs.length - 1);
    const textSpanW = prev.end - runs[0].start;
    if (body.total < 20 || textSpanW < Math.round(ph * 0.9)) return part;
    if (!isCenteredChevronRun(last, gap, ph, body.inkHeight, body.innerGaps)
        && !isOversizedUiIcon(last, gap, ph, body.inkHeight, body.innerGaps)) return part;

    const newX1 = Math.ceil((px0 + prev.end - offsetX) / scale);
    const hardRight = Math.max(newX1, Math.floor((px0 + last.start - 1 - offsetX) / scale));
    if (newX1 <= partBox.x0 + Math.max(4, Math.round(h * 0.5)) || newX1 >= partBox.x1
        || !hasPeak(colMax, partBox.x0 - box.x0, newX1 - box.x0)) return part;
    return {
        bbox: {...partBox, x1: newX1},
        hardBounds: {...part.hardBounds, right: part.hardBounds?.right !== undefined ? Math.min(part.hardBounds.right, hardRight) : hardRight},
    };
}

function validPixels(pixels: HorizontalSplitPixels | undefined): HorizontalSplitPixels | undefined {
    if (!pixels || pixels.width <= 0 || pixels.height <= 0 || pixels.data.length !== pixels.width * pixels.height * 4) return;
    return pixels;
}

/** 拆分过宽水平检测框并返回每段对应的硬边界（边框或被裁前导图标右侧），防止留白阶段回扩吞回控件边界。 */
export function splitHorizontalDetectionBoxWithBounds(box: DetectionBBox, context: HorizontalSplitContext): HorizontalSplitPart[] {
    const {probabilities, mapWidth, mapHeight} = context;
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    if (
        mapWidth <= 0 || mapHeight <= 0 || probabilities.length !== mapWidth * mapHeight
        || box.x0 < 0 || box.y0 < 0 || box.x1 > mapWidth || box.y1 > mapHeight
        || h < 4 || w <= h * 1.5
    ) {
        return [{bbox: box}];
    }

    const colMax = new Float32Array(w);
    for (let dx = 0; dx < w; dx++) {
        let maxP = 0;
        const x = box.x0 + dx;
        for (let y = box.y0; y < box.y1; y++) {
            const p = probabilities[y * mapWidth + x];
            if (p > maxP) maxP = p;
        }
        colMax[dx] = maxP;
    }

    const pixels = validPixels(context.pixels);
    const parts: HorizontalSplitPart[] = [];
    let segStart = 0;
    let segHardLeft: number | undefined;
    let dx = 0;
    while (dx < w) {
        if (colMax[dx] >= 0.35) {
            dx++;
            continue;
        }
        const vStart = dx;
        while (dx < w && colMax[dx] < 0.35) dx++;
        const vEnd = dx;
        if (!hasPeak(colMax, segStart, vStart) || !hasPeak(colMax, vEnd, w)) continue;

        const split = (pixels ? findUiBoundaryInValley(box, vStart, vEnd, pixels) : undefined)
            ?? findWideDeadValley(colMax, h, vStart, vEnd);
        if (!split) continue;

        const leftEnd = Math.max(segStart + 1, split.leftEnd);
        const hardBounds: HorizontalSplitHardBounds = {};
        if (segHardLeft !== undefined) hardBounds.left = box.x0 + segHardLeft;
        if (split.hardRight !== undefined) hardBounds.right = box.x0 + split.hardRight;
        parts.push({
            bbox: {x0: box.x0 + segStart, y0: box.y0, x1: box.x0 + leftEnd, y1: box.y1},
            ...(hardBounds.left !== undefined || hardBounds.right !== undefined ? {hardBounds} : {}),
        });

        const trimmed = split.isUiBoundary && pixels
            ? trimLeadingChevron(box, split.rightStart, colMax, pixels)
            : undefined;
        segStart = trimmed ? trimmed.newRel : Math.min(w - 1, Math.max(leftEnd, split.tightStart));
        segHardLeft = trimmed ? trimmed.hardLeftRel : split.hardLeft;
        dx = Math.max(dx, segStart);
    }

    const analyzePart = (partBox: DetectionBBox, validPix: HorizontalSplitPixels): CachedPartAnalysis | undefined => {
        const proj = projectPartPixels(partBox, validPix);
        if (!proj) return;
        const bg = regionBackgroundRgb(validPix, proj.px0, proj.px1, proj.py0, proj.py1);
        const runs = extractHorizontalInkRuns(validPix, proj.px0, proj.py0, proj.pw, proj.ph, bg);
        return {proj, bg, runs};
    };

    const finalize = (part: HorizontalSplitPart): HorizontalSplitPart => {
        if (!pixels) return part;
        let cached = analyzePart(part.bbox, pixels);
        const afterLead = cached ? trimLeadingUiChrome(part, box, colMax, pixels, cached) : part;
        if (afterLead.bbox !== part.bbox) cached = analyzePart(afterLead.bbox, pixels);
        const afterTrail = cached ? trimTrailingUiChrome(afterLead, box, colMax, cached) : afterLead;
        if (afterTrail.bbox !== afterLead.bbox) cached = undefined;
        return clampPaddingToAdjacentUiChrome(afterTrail, pixels, cached);
    };

    if (!parts.length) {
        return [finalize({bbox: box})];
    }
    parts.push({
        bbox: {x0: box.x0 + segStart, y0: box.y0, x1: box.x1, y1: box.y1},
        ...(segHardLeft !== undefined ? {hardBounds: {left: box.x0 + segHardLeft}} : {}),
    });
    return parts.map(finalize);
}

/** 仅在有明确 UI 边框、背景阶跃或宽概率死谷支撑时拆分过宽的水平检测框。 */
export function splitHorizontalDetectionBox(box: DetectionBBox, context: HorizontalSplitContext): DetectionBBox[] {
    return splitHorizontalDetectionBoxWithBounds(box, context).map(part => part.bbox);
}
