/**
 * @file src/features/image-translation/inpainting/imageDenoisingRepair.ts
 * 文件职责：为普通图片与漫画提供面向真实 JPEG/WebP 压缩噪点、外沿残墨噪点及扩散接缝的确定性去噪修补算法。
 * 主要内容：提供容忍孤立压缩振铃与边缘残点的近纯色不透明修补（含内沿保边羽化）以及最小二乘拟合的压缩平滑渐变修补。
 * 模块边界：无 DOM、无网络、无模型副作用；严格仅在不透明区域内工作，不修改任何清字蒙版之外的像素，半透明与透明保护路径由调用方继续走原算法。
 */
import type {OcrLine} from '@/src/shared/image/types';

export interface NearFlatRepairOptions {
    /** 最小框宽/高，避免把极小测试盒误判为压缩背景。 */
    readonly minWidth?: number;
    readonly minHeight?: number;
    /** 允许的孤立离群外沿比例上限（0..1），默认 0.08。 */
    readonly maxOutlierRatio?: number;
    /** 允许的连续离群像素最大长度，防止吞掉真实边框或图形。 */
    readonly maxOutlierRun?: number;
    /** 同组相邻兄弟清字框；落在兄弟框内部的环像素不计入离群与羽化，避免多行气泡互相否决。 */
    readonly siblingBoxes?: ReadonlyArray<OcrLine['bbox']>;
    /** 在外部已执行过严格纯色字形验证时，跳过零噪声且无离群/无排除的纯平框。 */
    readonly skipPureFlat?: boolean;
    /** 启用框外 1..2px 有界残墨清理（仅针对完全被背景包围的孤立小连通残墨点，不触及边框或长笔画）。 */
    readonly cleanClippedHalo?: boolean;
}

export interface MangaBubbleBackgroundContext {
    readonly bgR: number;
    readonly bgG: number;
    readonly bgB: number;
    readonly bgLum: number;
}

export interface MangaMaskClampResult {
    readonly box: OcrLine['bbox'];
    readonly clamped: boolean;
    readonly context?: MangaBubbleBackgroundContext;
}

function detectLightBubbleBackground(
    pixels: Uint8ClampedArray,
    width: number,
    box: OcrLine['bbox'],
): MangaBubbleBackgroundContext | undefined {
    const w = box.x1 - box.x0, h = box.y1 - box.y0;
    if (w < 4 || h < 4) return undefined;
    const cols = Math.min(8, w), rows = Math.min(6, h), total = cols * rows;
    let maxSum = 0;
    for (let ry = 0; ry < rows; ry++) {
        const y = box.y0 + Math.floor(((ry + 0.5) * h) / rows);
        const row = y * width;
        for (let cx = 0; cx < cols; cx++) {
            const o = (row + box.x0 + Math.floor(((cx + 0.5) * w) / cols)) * 4;
            if (pixels[o + 3] !== 255) return undefined;
            const s = pixels[o] + pixels[o + 1] + pixels[o + 2];
            if (s > maxSum) maxSum = s;
        }
    }
    if (maxSum < 450) return undefined;
    let sumR = 0, sumG = 0, sumB = 0, bright = 0;
    for (let ry = 0; ry < rows; ry++) {
        const y = box.y0 + Math.floor(((ry + 0.5) * h) / rows);
        const row = y * width;
        for (let cx = 0; cx < cols; cx++) {
            const o = (row + box.x0 + Math.floor(((cx + 0.5) * w) / cols)) * 4;
            if (pixels[o] + pixels[o + 1] + pixels[o + 2] >= maxSum - 45) {
                sumR += pixels[o]; sumG += pixels[o + 1]; sumB += pixels[o + 2]; bright++;
            }
        }
    }
    if (bright < total * 0.35) return undefined;
    const bgR = sumR / bright, bgG = sumG / bright, bgB = sumB / bright;
    let matched = 0;
    for (let ry = 0; ry < rows; ry++) {
        const y = box.y0 + Math.floor(((ry + 0.5) * h) / rows);
        const row = y * width;
        for (let cx = 0; cx < cols; cx++) {
            const o = (row + box.x0 + Math.floor(((cx + 0.5) * w) / cols)) * 4;
            if (Math.abs(pixels[o] - bgR) <= 18 && Math.abs(pixels[o + 1] - bgG) <= 18 && Math.abs(pixels[o + 2] - bgB) <= 18) {
                matched++;
            }
        }
    }
    if (matched < total * 0.35) return undefined;
    return {bgR, bgG, bgB, bgLum: 0.299 * bgR + 0.587 * bgG + 0.114 * bgB};
}

function isBubbleBgPixel(pixels: Uint8ClampedArray, width: number, x: number, y: number, ctx: MangaBubbleBackgroundContext): boolean {
    const o = (y * width + x) * 4;
    return pixels[o + 3] === 255
        && Math.abs(pixels[o] - ctx.bgR) <= 22
        && Math.abs(pixels[o + 1] - ctx.bgG) <= 22
        && Math.abs(pixels[o + 2] - ctx.bgB) <= 22;
}

function isDarkBarrierPixel(pixels: Uint8ClampedArray, width: number, x: number, y: number, ctx: MangaBubbleBackgroundContext): boolean {
    const o = (y * width + x) * 4;
    if (pixels[o + 3] !== 255) return false;
    const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
    return ctx.bgLum - (0.299 * r + 0.587 * g + 0.114 * b) >= 85 && Math.max(r, g, b) <= 145;
}

const BARRIER_BFS_LIMIT = 48;
const BARRIER_VIS_SIZE = 128;
const BARRIER_VIS_MASK = BARRIER_VIS_SIZE - 1;
const barrierQx = new Int32Array(BARRIER_BFS_LIMIT);
const barrierQy = new Int32Array(BARRIER_BFS_LIMIT);
const barrierVisKey = new Int32Array(BARRIER_VIS_SIZE);
const barrierVisUsed = new Uint8Array(BARRIER_VIS_SIZE);

const nearFlatHistR = new Uint32Array(256);
const nearFlatHistG = new Uint32Array(256);
const nearFlatHistB = new Uint32Array(256);
let nearFlatRingCap = 0;
let nearFlatRingR = new Uint8Array(0);
let nearFlatRingG = new Uint8Array(0);
let nearFlatRingB = new Uint8Array(0);
let nearFlatRingX = new Int32Array(0);
let nearFlatRingY = new Int32Array(0);
let nearFlatRingExcluded = new Uint8Array(0);
let nearFlatInlierMask = new Uint8Array(0);

function ensureNearFlatRingScratch(ringCount: number): void {
    if (nearFlatRingCap >= ringCount) return;
    nearFlatRingCap = ringCount;
    nearFlatRingR = new Uint8Array(ringCount);
    nearFlatRingG = new Uint8Array(ringCount);
    nearFlatRingB = new Uint8Array(ringCount);
    nearFlatRingX = new Int32Array(ringCount);
    nearFlatRingY = new Int32Array(ringCount);
    nearFlatRingExcluded = new Uint8Array(ringCount);
    nearFlatInlierMask = new Uint8Array(ringCount);
}

/** 验证暗像素属于连续的外部气泡边线/分格边框（8 邻域连通 >= 6 像素且延伸至 source 框外 > 2px），不误判孤立噪点或框内字形。 */
function isExternalDarkBarrier(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    sx: number,
    sy: number,
    ctx: MangaBubbleBackgroundContext,
    source: OcrLine['bbox'],
    nonBarrierCache: Set<number>,
): boolean {
    const startKey = sy * width + sx;
    if (nonBarrierCache.has(startKey)) return false;
    const outX0 = source.x0 - 2;
    const outX1 = source.x1 + 2;
    const outY0 = source.y0 - 2;
    const outY1 = source.y1 + 2;
    let reachesOutside = sx < outX0 || sx >= outX1 || sy < outY0 || sy >= outY1;

    barrierVisUsed.fill(0);
    const startSlot = (sx * 31 + sy * 17) & BARRIER_VIS_MASK;
    barrierVisUsed[startSlot] = 1;
    barrierVisKey[startSlot] = startKey;
    barrierQx[0] = sx;
    barrierQy[0] = sy;
    let tail = 1;

    for (let head = 0; head < tail; head++) {
        const cx = barrierQx[head], cy = barrierQy[head];
        for (let dy = -1; dy <= 1; dy++) {
            const ny = cy + dy;
            if (ny < 0 || ny >= height) continue;
            const nRow = ny * width;
            for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                const nx = cx + dx;
                if (nx < 0 || nx >= width || !isDarkBarrierPixel(pixels, width, nx, ny, ctx)) continue;
                const key = nRow + nx;
                let slot = (nx * 31 + ny * 17) & BARRIER_VIS_MASK;
                let seen = false;
                while (barrierVisUsed[slot] !== 0) {
                    if (barrierVisKey[slot] === key) { seen = true; break; }
                    slot = (slot + 1) & BARRIER_VIS_MASK;
                }
                if (seen) continue;
                barrierVisUsed[slot] = 1;
                barrierVisKey[slot] = key;
                barrierQx[tail] = nx;
                barrierQy[tail] = ny;
                tail++;
                if (!reachesOutside && (nx < outX0 || nx >= outX1 || ny < outY0 || ny >= outY1)) reachesOutside = true;
                if (tail >= 6 && reachesOutside) return true;
                if (tail >= BARRIER_BFS_LIMIT) return false;
            }
        }
    }
    for (let i = 0; i < tail; i++) {
        nonBarrierCache.add(barrierQy[i] * width + barrierQx[i]);
    }
    return false;
}

/**
 * 在 mangaMaskBoxes 内侧按像素级气泡边线/分格边框安全夹紧清字框：
 * - 仅在确认亮底不透明气泡内激活，纯色/渐变/随机/半透明输入完全不变；
 * - 外扩时在连续暗边框前停下并尽可能保留 1px 干净内部缓冲；
 * - 仅当原始 sourceBox 边缘直接落在连续暗边框上时做有界内缩。
 */
export function clampMangaMaskBox(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    maskBox: OcrLine['bbox'],
    sourceBox: OcrLine['bbox'],
): MangaMaskClampResult {
    const origX0 = Math.max(maskBox.x0, Math.min(maskBox.x1, Math.floor(sourceBox.x0)));
    const origY0 = Math.max(maskBox.y0, Math.min(maskBox.y1, Math.floor(sourceBox.y0)));
    const origX1 = Math.max(origX0, Math.min(maskBox.x1, Math.ceil(sourceBox.x1)));
    const origY1 = Math.max(origY0, Math.min(maskBox.y1, Math.ceil(sourceBox.y1)));
    const base = {x0: origX0, y0: origY0, x1: origX1, y1: origY1};
    const ctx = detectLightBubbleBackground(pixels, width, base);
    if (!ctx) return {box: maskBox, clamped: false};

    let bx0 = origX0, by0 = origY0, bx1 = origX1, by1 = origY1;
    let clamped = false;
    const nonBarrierCache = new Set<number>();

    const isEdgeOnDarkBorder = (horizontal: boolean, pos: number, inwardPos: number, start: number, end: number): boolean => {
        const span = end - start;
        let run = 0, bestRun = 0, inwardDark = 0, hasExternal = false;
        for (let p = start; p < end; p++) {
            const x = horizontal ? p : pos, y = horizontal ? pos : p;
            const inX = horizontal ? p : inwardPos, inY = horizontal ? inwardPos : p;
            if (isDarkBarrierPixel(pixels, width, inX, inY, ctx)) inwardDark++;
            if (isDarkBarrierPixel(pixels, width, x, y, ctx)) {
                run++;
                if (run > bestRun) bestRun = run;
                if (!hasExternal && isExternalDarkBarrier(pixels, width, height, x, y, ctx, base, nonBarrierCache)) hasExternal = true;
            } else {
                run = 0;
            }
        }
        return bestRun >= Math.max(6, Math.ceil(span * 0.6)) && hasExternal && inwardDark <= Math.floor(span * 0.25);
    };

    const maxTrimY = Math.min(3, Math.floor((origY1 - origY0) * 0.25));
    const maxTrimX = Math.min(3, Math.floor((origX1 - origX0) * 0.25));
    for (let t = 0; t < maxTrimY && by1 - by0 > 4 && isEdgeOnDarkBorder(true, by0, by0 + 1, bx0, bx1); t++) { by0++; clamped = true; }
    for (let t = 0; t < maxTrimY && by1 - by0 > 4 && isEdgeOnDarkBorder(true, by1 - 1, by1 - 2, bx0, bx1); t++) { by1--; clamped = true; }
    for (let t = 0; t < maxTrimX && bx1 - bx0 > 4 && isEdgeOnDarkBorder(false, bx0, bx0 + 1, by0, by1); t++) { bx0++; clamped = true; }
    for (let t = 0; t < maxTrimX && bx1 - bx0 > 4 && isEdgeOnDarkBorder(false, bx1 - 1, bx1 - 2, by0, by1); t++) { bx1--; clamped = true; }

    const expandAxis = (horizontal: boolean, baseEdge: number, limitEdge: number, step: -1 | 1, spanStart: number, spanEnd: number): number => {
        let edge = baseEdge;
        let prevClean = false;
        for (let pos = step < 0 ? baseEdge - 1 : baseEdge; step < 0 ? pos >= limitEdge : pos < limitEdge; pos += step) {
            let rowHasDark = false;
            let hitBarrier = false;
            for (let p = spanStart; p < spanEnd; p++) {
                const x = horizontal ? p : pos, y = horizontal ? pos : p;
                if (!isDarkBarrierPixel(pixels, width, x, y, ctx)) continue;
                rowHasDark = true;
                const inX = horizontal ? p : pos - step, inY = horizontal ? pos - step : p;
                if (isBubbleBgPixel(pixels, width, inX, inY, ctx) && isExternalDarkBarrier(pixels, width, height, x, y, ctx, base, nonBarrierCache)) {
                    hitBarrier = true;
                    break;
                }
            }
            if (hitBarrier) {
                clamped = true;
                if (prevClean) edge -= step;
                break;
            }
            edge = step < 0 ? pos : pos + 1;
            prevClean = !rowHasDark;
        }
        return edge;
    };

    const top = expandAxis(true, by0, maskBox.y0, -1, bx0, bx1);
    const bottom = expandAxis(true, by1, maskBox.y1, 1, bx0, bx1);
    const left = expandAxis(false, bx0, maskBox.x0, -1, top, bottom);
    const right = expandAxis(false, bx1, maskBox.x1, 1, top, bottom);

    return {
        box: clamped ? {x0: left, y0: top, x1: right, y1: bottom} : maskBox,
        clamped,
        context: ctx,
    };
}

/** 逐行收集严格位于弯曲暗色气泡边线内侧的水平区段 [rx0, rx1, ...]；无弯角边线侵入时返回 undefined。 */
export function collectMangaInteriorSpans(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    box: OcrLine['bbox'],
    sourceBox: OcrLine['bbox'],
    ctx: MangaBubbleBackgroundContext,
): number[] | undefined {
    const spans: number[] = [];
    let trimmed = false;
    const mid = (box.x0 + box.x1) >> 1;
    const nonBarrierCache = new Set<number>();
    for (let y = box.y0; y < box.y1; y++) {
        let rx0 = box.x0, rx1 = box.x1;
        for (let x = box.x0; x < mid; x++) {
            if (!isDarkBarrierPixel(pixels, width, x, y, ctx)) continue;
            if (isExternalDarkBarrier(pixels, width, height, x, y, ctx, sourceBox, nonBarrierCache)) {
                while (x < rx1 && isDarkBarrierPixel(pixels, width, x, y, ctx)) x++;
                if (x < rx1 && isBubbleBgPixel(pixels, width, x, y, ctx)) x++;
                rx0 = x;
            }
            break;
        }
        for (let x = box.x1 - 1; x >= Math.max(mid, rx0); x--) {
            if (!isDarkBarrierPixel(pixels, width, x, y, ctx)) continue;
            if (isExternalDarkBarrier(pixels, width, height, x, y, ctx, sourceBox, nonBarrierCache)) {
                while (x >= rx0 && isDarkBarrierPixel(pixels, width, x, y, ctx)) x--;
                if (x >= rx0 && isBubbleBgPixel(pixels, width, x, y, ctx)) x--;
                rx1 = x + 1;
            }
            break;
        }
        if (rx0 !== box.x0 || rx1 !== box.x1) trimmed = true;
        spans.push(rx0, rx1);
    }
    return trimmed ? spans : undefined;
}

/** 为均匀气泡清字生成严格停在弯曲暗边线内侧的合并矩形列表；无边线侵入时直接返回原框。 */
export function mangaUniformEraseRects(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    maskBox: OcrLine['bbox'],
    sourceBox: OcrLine['bbox'],
): OcrLine['bbox'][] {
    const {box, context} = clampMangaMaskBox(pixels, width, height, maskBox, sourceBox);
    if (!context) return [box];
    const spans = collectMangaInteriorSpans(pixels, width, height, box, sourceBox, context);
    if (!spans) return [box];
    const rects: OcrLine['bbox'][] = [];
    for (let row = 0; row < box.y1 - box.y0; row++) {
        const rx0 = spans[row * 2], rx1 = spans[row * 2 + 1];
        if (rx0 >= rx1) continue;
        const y = box.y0 + row;
        const prev = rects[rects.length - 1];
        if (prev && prev.x0 === rx0 && prev.x1 === rx1 && prev.y1 === y) {
            prev.y1 = y + 1;
        } else {
            rects.push({x0: rx0, y0: y, x1: rx1, y1: y + 1});
        }
    }
    return rects;
}

function histogramMedian(hist: Uint32Array, total: number): number {
    const target = total >>> 1;
    let acc = 0;
    for (let v = 0; v < 255; v++) {
        acc += hist[v];
        if (acc > target) return v;
    }
    return 255;
}

/**
 * 容忍轻微 JPEG/WebP 压缩噪声与少量孤立振铃/残墨点的近纯色不透明背景修补。
 * 要求完整不透明外周内点占比达标、无连续长离群段、内点极差在 0..14 且方差 <= 16、对边无梯度且内部含真实墨迹；
 * 支持多行兄弟框外周排除以及可选的框外 1..2px 孤立残墨点清理。
 */
export function planNearFlatOpaqueRepair(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    box: OcrLine['bbox'],
    budget: {remaining: number},
    options: NearFlatRepairOptions = {},
): ((target: Uint8ClampedArray) => void) | undefined {
    const x0 = box.x0, y0 = box.y0, x1 = box.x1, y1 = box.y1;
    const minW = options.minWidth ?? 12, minH = options.minHeight ?? 12;
    if (!Number.isSafeInteger(imageWidth) || !Number.isSafeInteger(imageHeight)
        || imageWidth <= 0 || imageHeight <= 0
        || pixels.length < imageWidth * imageHeight * 4
        || !Number.isSafeInteger(x0) || !Number.isSafeInteger(y0)
        || !Number.isSafeInteger(x1) || !Number.isSafeInteger(y1)
        || !Number.isSafeInteger(budget.remaining)) return undefined;
    const w = x1 - x0, h = y1 - y0;
    const area = (w + 2) * (h + 2);
    if (x0 < 1 || y0 < 1 || x1 >= imageWidth || y1 >= imageHeight || w < minW || h < minH
        || area > 262_144 || budget.remaining < area) return undefined;
    budget.remaining -= area;

    // 复用模块级暂存缓冲前先快速核验首角不透明，避免透明图浪费清理与分配开销。
    if (pixels[((y0 - 1) * imageWidth + x0 - 1) * 4 + 3] !== 255) return undefined;

    const siblings = options.siblingBoxes?.length ? options.siblingBoxes.filter(s => s !== box) : undefined;
    const inSibling = (px: number, py: number): boolean =>
        !!siblings?.some(s => px >= s.x0 && px < s.x1 && py >= s.y0 && py < s.y1);

    const ringCount = 2 * w + 2 * h + 4;
    ensureNearFlatRingScratch(ringCount);
    const ringR = nearFlatRingR;
    const ringG = nearFlatRingG;
    const ringB = nearFlatRingB;
    const ringX = nearFlatRingX;
    const ringY = nearFlatRingY;
    const ringExcluded = nearFlatRingExcluded;
    const histR = nearFlatHistR;
    const histG = nearFlatHistG;
    const histB = nearFlatHistB;
    histR.fill(0);
    histG.fill(0);
    histB.fill(0);

    // 按顺时针连续顺序采集外周，便于同时检测连续离群段长度并跳过同组兄弟框内部像素。
    let cursor = 0, activeCount = 0;
    const push = (x: number, y: number): boolean => {
        const o = (y * imageWidth + x) * 4;
        if (pixels[o + 3] !== 255) return false;
        const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
        ringR[cursor] = r; ringG[cursor] = g; ringB[cursor] = b;
        ringX[cursor] = x; ringY[cursor] = y;
        if (inSibling(x, y)) {
            ringExcluded[cursor] = 1;
        } else {
            ringExcluded[cursor] = 0;
            histR[r]++; histG[g]++; histB[b]++;
            activeCount++;
        }
        cursor++;
        return true;
    };
    // top (含左上与右上角): [0 .. w+1]
    for (let x = x0 - 1; x <= x1; x++) if (!push(x, y0 - 1)) return undefined;
    // right: [w+2 .. w+h+1]
    for (let y = y0; y < y1; y++) if (!push(x1, y)) return undefined;
    // bottom (从右到左含两下角): [w+h+2 .. 2w+h+3]
    for (let x = x1; x >= x0 - 1; x--) if (!push(x, y1)) return undefined;
    // left (从下到上): [2w+h+4 .. 2w+2h+3]
    for (let y = y1 - 1; y >= y0; y--) if (!push(x0 - 1, y)) return undefined;

    if (activeCount < 8) return undefined;

    const medR = histogramMedian(histR, activeCount);
    const medG = histogramMedian(histG, activeCount);
    const medB = histogramMedian(histB, activeCount);
    const maxOutlierRatio = options.maxOutlierRatio ?? 0.08;
    const maxOutlierRun = options.maxOutlierRun ?? 3;

    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    let sumR = 0, sumG = 0, sumB = 0, sqR = 0, sqG = 0, sqB = 0;
    let inliers = 0, outliers = 0, run = 0, firstRun = 0, leading = true;
    const inlierMask = nearFlatInlierMask;

    for (let i = 0; i < ringCount; i++) {
        if (ringExcluded[i]) {
            inlierMask[i] = 0;
            run = 0;
            leading = false;
            continue;
        }
        const r = ringR[i], g = ringG[i], b = ringB[i];
        const dev = Math.max(Math.abs(r - medR), Math.abs(g - medG), Math.abs(b - medB));
        if (dev <= 10) {
            inlierMask[i] = 1;
            inliers++;
            minR = Math.min(minR, r); maxR = Math.max(maxR, r);
            minG = Math.min(minG, g); maxG = Math.max(maxG, g);
            minB = Math.min(minB, b); maxB = Math.max(maxB, b);
            sumR += r; sumG += g; sumB += b;
            sqR += r * r; sqG += g * g; sqB += b * b;
            run = 0;
            leading = false;
        } else {
            inlierMask[i] = 0;
            outliers++;
            run++;
            if (leading) firstRun++;
            if (run > maxOutlierRun) return undefined;
        }
    }
    if (inliers === 0 || firstRun + run > maxOutlierRun || outliers > activeCount * maxOutlierRatio) return undefined;

    const spread = Math.max(maxR - minR, maxG - minG, maxB - minB);
    if (spread > 14) return undefined;
    if (options.skipPureFlat && spread === 0 && outliers === 0 && activeCount === ringCount) return undefined;
    const meanR = sumR / inliers, meanG = sumG / inliers, meanB = sumB / inliers;
    if (Math.max(sqR / inliers - meanR * meanR, sqG / inliers - meanG * meanG, sqB / inliers - meanB * meanB) > 16) return undefined;

    // 按四边内点均值检查是否存在单向梯度；被兄弟框覆盖的边跳过对边比较，其余边有效内点过少则拒绝。
    const sideStats = (start: number, len: number): [number, number, number] | null | undefined => {
        let sr = 0, sg = 0, sb = 0, cnt = 0, active = 0;
        for (let i = start; i < start + len; i++) {
            if (ringExcluded[i]) continue;
            active++;
            if (!inlierMask[i]) continue;
            sr += ringR[i]; sg += ringG[i]; sb += ringB[i]; cnt++;
        }
        if (active < Math.max(3, Math.floor(len * 0.25))) return active === len ? undefined : null;
        if (cnt < Math.max(3, Math.floor(active * 0.6))) return undefined;
        return [sr / cnt, sg / cnt, sb / cnt];
    };
    const topMean = sideStats(1, w);
    const rightMean = sideStats(w + 2, h);
    const bottomMean = sideStats(w + h + 3, w);
    const leftMean = sideStats(2 * w + h + 4, h);
    if (topMean === undefined || rightMean === undefined || bottomMean === undefined || leftMean === undefined) return undefined;
    const activeSides = Number(topMean !== null) + Number(rightMean !== null) + Number(bottomMean !== null) + Number(leftMean !== null);
    if (activeSides < 2) return undefined;
    for (let c = 0; c < 3; c++) {
        if ((topMean && bottomMean && Math.abs(topMean[c] - bottomMean[c]) > 6)
            || (leftMean && rightMean && Math.abs(leftMean[c] - rightMean[c]) > 6)) return undefined;
    }

    let hasInk = false;
    for (let y = y0; y < y1; y++) {
        const row = y * imageWidth;
        for (let x = x0; x < x1; x++) {
            const o = (row + x) * 4;
            if (pixels[o + 3] !== 255) return undefined;
            if (Math.max(Math.abs(pixels[o] - meanR), Math.abs(pixels[o + 1] - meanG), Math.abs(pixels[o + 2] - meanB)) >= 24) {
                hasInk = true;
            }
        }
    }
    if (!hasInk) return undefined;

    const mr = Math.round(meanR), mg = Math.round(meanG), mb = Math.round(meanB);
    // 可选框外 1..2px 有界残墨清理：仅清除完全被干净背景包围且不触及 3px 边界的小连通离群块，避免留下下伸笔画暗点。
    const haloOffsets: number[] = [];
    if (options.cleanClippedHalo && outliers > 0) {
        const hx0 = Math.max(0, x0 - 3), hy0 = Math.max(0, y0 - 3);
        const hx1 = Math.min(imageWidth, x1 + 3), hy1 = Math.min(imageHeight, y1 + 3);
        const hw = hx1 - hx0, hh = hy1 - hy0;
        const visited = new Uint8Array(hw * hh);
        const inCluster = (px: number, py: number) =>
            (px >= x0 && px < x1 && py >= y0 && py < y1) || inSibling(px, py);
        for (let i = 0; i < ringCount; i++) {
            if (inlierMask[i] || ringExcluded[i]) continue;
            const sx = ringX[i], sy = ringY[i];
            const sIdx = (sy - hy0) * hw + (sx - hx0);
            if (visited[sIdx]) continue;
            visited[sIdx] = 1;
            const qx = [sx], qy = [sy];
            let safe = true;
            for (let head = 0; head < qx.length; head++) {
                const cx = qx[head], cy = qy[head];
                if (cx === hx0 || cx === hx1 - 1 || cy === hy0 || cy === hy1 - 1) safe = false;
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (dx === 0 && dy === 0) continue;
                        const nx = cx + dx, ny = cy + dy;
                        if (nx < hx0 || nx >= hx1 || ny < hy0 || ny >= hy1 || inCluster(nx, ny)) continue;
                        const no = (ny * imageWidth + nx) * 4;
                        if (pixels[no + 3] !== 255) { safe = false; continue; }
                        const dev = Math.max(Math.abs(pixels[no] - meanR), Math.abs(pixels[no + 1] - meanG), Math.abs(pixels[no + 2] - meanB));
                        if (dev <= 10) continue;
                        const nIdx = (ny - hy0) * hw + (nx - hx0);
                        const nState = visited[nIdx];
                        if (nState !== 0) {
                            if (nState === 2) safe = false;
                            continue;
                        }
                        if (qx.length >= 9) {
                            safe = false;
                            visited[nIdx] = 2;
                            continue;
                        }
                        visited[nIdx] = 1;
                        qx.push(nx); qy.push(ny);
                    }
                }
            }
            if (safe) {
                for (let k = 0; k < qx.length; k++) haloOffsets.push((qy[k] * imageWidth + qx[k]) * 4);
            } else {
                for (let k = 0; k < qx.length; k++) visited[(qy[k] - hy0) * hw + (qx[k] - hx0)] = 2;
            }
        }
    }

    // 仅冻结有效内点外周色供 1px 内沿羽化，离群振铃点以干净均值替代，防止暗点反渗。
    const topStrip = new Uint8Array(w * 3), bottomStrip = new Uint8Array(w * 3);
    const leftStrip = new Uint8Array(h * 3), rightStrip = new Uint8Array(h * 3);
    for (let x = 0; x < w; x++) {
        const ti = 1 + x, bi = w + h + 2 + (w - x);
        const dst = x * 3;
        if (inlierMask[ti]) { topStrip[dst] = ringR[ti]; topStrip[dst + 1] = ringG[ti]; topStrip[dst + 2] = ringB[ti]; }
        else { topStrip[dst] = mr; topStrip[dst + 1] = mg; topStrip[dst + 2] = mb; }
        if (inlierMask[bi]) { bottomStrip[dst] = ringR[bi]; bottomStrip[dst + 1] = ringG[bi]; bottomStrip[dst + 2] = ringB[bi]; }
        else { bottomStrip[dst] = mr; bottomStrip[dst + 1] = mg; bottomStrip[dst + 2] = mb; }
    }
    for (let y = 0; y < h; y++) {
        const ri = w + 2 + y, li = 2 * w + h + 4 + (h - 1 - y);
        const dst = y * 3;
        if (inlierMask[ri]) { rightStrip[dst] = ringR[ri]; rightStrip[dst + 1] = ringG[ri]; rightStrip[dst + 2] = ringB[ri]; }
        else { rightStrip[dst] = mr; rightStrip[dst + 1] = mg; rightStrip[dst + 2] = mb; }
        if (inlierMask[li]) { leftStrip[dst] = ringR[li]; leftStrip[dst + 1] = ringG[li]; leftStrip[dst + 2] = ringB[li]; }
        else { leftStrip[dst] = mr; leftStrip[dst + 1] = mg; leftStrip[dst + 2] = mb; }
    }

    return target => {
        for (let y = y0; y < y1; y++) {
            const onTop = y === y0, onBottom = y === y1 - 1;
            const row = y * imageWidth;
            for (let x = x0; x < x1; x++) {
                const o = (row + x) * 4;
                const onLeft = x === x0, onRight = x === x1 - 1;
                if (onTop || onBottom || onLeft || onRight) {
                    let br = 0, bg = 0, bb = 0, hits = 0;
                    if (onTop) { const i = (x - x0) * 3; br += topStrip[i]; bg += topStrip[i + 1]; bb += topStrip[i + 2]; hits++; }
                    if (onBottom) { const i = (x - x0) * 3; br += bottomStrip[i]; bg += bottomStrip[i + 1]; bb += bottomStrip[i + 2]; hits++; }
                    if (onLeft) { const i = (y - y0) * 3; br += leftStrip[i]; bg += leftStrip[i + 1]; bb += leftStrip[i + 2]; hits++; }
                    if (onRight) { const i = (y - y0) * 3; br += rightStrip[i]; bg += rightStrip[i + 1]; bb += rightStrip[i + 2]; hits++; }
                    target[o] = Math.round(mr * 0.65 + (br / hits) * 0.35);
                    target[o + 1] = Math.round(mg * 0.65 + (bg / hits) * 0.35);
                    target[o + 2] = Math.round(mb * 0.65 + (bb / hits) * 0.35);
                } else {
                    target[o] = mr; target[o + 1] = mg; target[o + 2] = mb;
                }
                target[o + 3] = 255;
            }
        }
        for (let i = 0; i < haloOffsets.length; i++) {
            const o = haloOffsets[i];
            target[o] = mr; target[o + 1] = mg; target[o + 2] = mb; target[o + 3] = 255;
        }
    };
}

/** 最小二乘拟合一行 0..n-1 的线性两端点 [start, end]，抑制 JPEG 角点噪声。 */
function fitEdgeLine(
    pixels: Uint8ClampedArray,
    startOffset: number,
    step: number,
    count: number,
    channel: number,
): [number, number] {
    const n = count;
    const meanT = (n - 1) * 0.5;
    let sumY = 0, sumTY = 0;
    for (let i = 0; i < n; i++) {
        const y = pixels[startOffset + i * step + channel];
        sumY += y;
        sumTY += i * y;
    }
    const meanY = sumY / n;
    const varT = (n * n - 1) / 12;
    const slope = (sumTY / n - meanT * meanY) / varT;
    const v0 = meanY - slope * meanT;
    return [v0, v0 + slope * (n - 1)];
}

export interface NoisyGradientRepairOptions {
    /** 为 true 时要求框内至少存在明显偏离拟合渐变的真实文字墨迹（用于漫画快路径）。 */
    readonly requireInk?: boolean;
}

/**
 * 面向 JPEG/WebP 压缩平滑渐变的双线性背景修补。
 * 通过四边最小二乘联合拟合四角平滑端点并核验四角一致性、残差与步长连续性，消除有损渐变扩散条纹。
 */
export function planNoisyGradientRepair(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    left: number,
    top: number,
    width: number,
    height: number,
    budget: {remaining: number},
    options: NoisyGradientRepairOptions = {},
): ((target: Uint8ClampedArray) => void) | undefined {
    if (!Number.isSafeInteger(imageWidth) || imageWidth <= 0
        || !Number.isSafeInteger(left) || !Number.isSafeInteger(top)
        || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
        || !Number.isSafeInteger(budget.remaining)
        || left < 0 || top < 0 || width < 18 || height < 14
        || left + width > imageWidth
        || (top + height) * imageWidth * 4 > pixels.length) return undefined;
    const area = width * height;
    if (area > 262_144 || budget.remaining < area) return undefined;
    budget.remaining -= area;

    const stride = imageWidth * 4;
    const origin = (top * imageWidth + left) * 4;
    const bottomRow = origin + (height - 1) * stride;
    const rightCol = (width - 1) * 4;

    // 先验证四边不透明，再拟合渐变；复杂背景可在首条边快速退出，无需扫描整块内部。
    for (let x = 0; x < width; x++) {
        if (pixels[origin + x * 4 + 3] !== 255 || pixels[bottomRow + x * 4 + 3] !== 255) return undefined;
    }
    for (let y = 1; y < height - 1; y++) {
        const row = origin + y * stride;
        if (pixels[row + 3] !== 255 || pixels[row + rightCol + 3] !== 255) return undefined;
    }

    const c00 = [0, 0, 0], c10 = [0, 0, 0], c01 = [0, 0, 0], c11 = [0, 0, 0];
    let maxSpan = 0;
    for (let c = 0; c < 3; c++) {
        const [t0, t1] = fitEdgeLine(pixels, origin, 4, width, c);
        const [b0, b1] = fitEdgeLine(pixels, bottomRow, 4, width, c);
        const [l0, l1] = fitEdgeLine(pixels, origin, stride, height, c);
        const [r0, r1] = fitEdgeLine(pixels, origin + rightCol, stride, height, c);
        // 要求水平边与垂直边在四角连续收敛，拒绝带阶跃边框或拼色边墙的非渐变区域。
        if (Math.abs(l0 - t0) > 3.5 || Math.abs(l1 - b0) > 3.5
            || Math.abs(r0 - t1) > 3.5 || Math.abs(r1 - b1) > 3.5) return undefined;
        const v00 = (t0 + l0) * 0.5, v10 = (t1 + r0) * 0.5;
        const v01 = (b0 + l1) * 0.5, v11 = (b1 + r1) * 0.5;
        c00[c] = v00; c10[c] = v10; c01[c] = v01; c11[c] = v11;
        const span = Math.max(v00, v10, v01, v11) - Math.min(v00, v10, v01, v11);
        maxSpan = Math.max(maxSpan, span);
    }
    // 纯色/近纯色由近纯色修补处理，这里只负责有真实跨度的压缩渐变。
    if (maxSpan < 4) return undefined;

    const invW = 1 / (width - 1), invH = 1 / (height - 1);
    let sqErr = 0, edgePixels = 0, badPixels = 0;
    const checkPixel = (offset: number, u: number, v: number): boolean => {
        const mu = 1 - u, mv = 1 - v;
        const w00 = mu * mv, w10 = u * mv, w01 = mu * v, w11 = u * v;
        let maxDelta = 0;
        for (let c = 0; c < 3; c++) {
            const pred = c00[c] * w00 + c10[c] * w10 + c01[c] * w01 + c11[c] * w11;
            const d = Math.abs(pixels[offset + c] - pred);
            sqErr += d * d;
            maxDelta = Math.max(maxDelta, d);
        }
        edgePixels++;
        if (maxDelta > 16) return false;
        if (maxDelta > 8) badPixels++;
        return true;
    };
    for (let x = 0; x < width; x++) {
        const u = x * invW;
        if (!checkPixel(origin + x * 4, u, 0) || !checkPixel(bottomRow + x * 4, u, 1)) return undefined;
    }
    for (let y = 1; y < height - 1; y++) {
        const v = y * invH, row = origin + y * stride;
        if (!checkPixel(row, 0, v) || !checkPixel(row + rightCol, 1, v)) return undefined;
    }
    if (badPixels > edgePixels * 0.08 || sqErr / (edgePixels * 3) > 20.25) return undefined;

    // 确认四边局部连续，拒绝含阶跃硬边的斜向或分块图案。
    let stepJumps = 0, stepCount = 0;
    const checkStep = (a: number, b: number) => {
        stepCount++;
        if (Math.max(Math.abs(pixels[a] - pixels[b]), Math.abs(pixels[a + 1] - pixels[b + 1]),
            Math.abs(pixels[a + 2] - pixels[b + 2])) > 20) stepJumps++;
    };
    for (let x = 1; x < width; x++) {
        checkStep(origin + (x - 1) * 4, origin + x * 4);
        checkStep(bottomRow + (x - 1) * 4, bottomRow + x * 4);
    }
    for (let y = 1; y < height; y++) {
        checkStep(origin + (y - 1) * stride, origin + y * stride);
        checkStep(origin + (y - 1) * stride + rightCol, origin + y * stride + rightCol);
    }
    if (stepJumps > stepCount * 0.04) return undefined;

    const r00 = c00[0], r10 = c10[0], r01 = c01[0], r11 = c11[0];
    const g00 = c00[1], g10 = c10[1], g01 = c01[1], g11 = c11[1];
    const b00 = c00[2], b10 = c10[2], b01 = c01[2], b11 = c11[2];

    // 四边确认通过后再核验内部全不透明（漫画路径同时核验存在真实墨迹）。
    const requireInk = options.requireInk === true;
    let hasInk = !requireInk;
    for (let y = 1; y < height - 1; y++) {
        const row = origin + y * stride;
        const v = y * invH, mv = 1 - v;
        const lr = r00 * mv + r01 * v, rr = r10 * mv + r11 * v;
        const lg = g00 * mv + g01 * v, rg = g10 * mv + g11 * v;
        const lb = b00 * mv + b01 * v, rb = b10 * mv + b11 * v;
        const dr = (rr - lr) * invW, dg = (rg - lg) * invW, db = (rb - lb) * invW;
        let cr = lr + dr, cg = lg + dg, cb = lb + db;
        for (let x = 1; x < width - 1; x++) {
            const o = row + x * 4;
            if (pixels[o + 3] !== 255) return undefined;
            if (!hasInk && Math.max(Math.abs(pixels[o] - cr), Math.abs(pixels[o + 1] - cg), Math.abs(pixels[o + 2] - cb)) >= 24) {
                hasInk = true;
            }
            cr += dr; cg += dg; cb += db;
        }
    }
    if (!hasInk) return undefined;

    return target => {
        for (let y = 1; y < height - 1; y++) {
            const v = y * invH, mv = 1 - v;
            const lr = r00 * mv + r01 * v, rr = r10 * mv + r11 * v;
            const lg = g00 * mv + g01 * v, rg = g10 * mv + g11 * v;
            const lb = b00 * mv + b01 * v, rb = b10 * mv + b11 * v;
            const dr = (rr - lr) * invW, dg = (rg - lg) * invW, db = (rb - lb) * invW;
            let cr = lr + dr, cg = lg + dg, cb = lb + db;
            const row = origin + y * stride;
            for (let x = 1; x < width - 1; x++) {
                const o = row + x * 4;
                target[o] = Math.round(cr);
                target[o + 1] = Math.round(cg);
                target[o + 2] = Math.round(cb);
                target[o + 3] = 255;
                cr += dr; cg += dg; cb += db;
            }
        }
    };
}

