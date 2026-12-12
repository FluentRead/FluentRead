/**
 * @file src/features/image-translation/services/imageDenoisingRepair.ts
 * 文件职责：为普通图片与漫画提供面向真实 JPEG/WebP 压缩噪点、外沿残墨噪点及扩散接缝的确定性去噪修补算法。
 * 主要内容：提供容忍孤立压缩振铃与边缘残点的近纯色不透明修补（含内沿保边羽化）、最小二乘拟合的压缩平滑渐变修补，以及不透明复杂背景的浮点四边离群种子去噪与对称 Jacobi 调和平滑扩散。
 * 模块边界：无 DOM、无网络、无模型副作用；严格仅在不透明区域内工作，不修改任何清字蒙版之外的像素，半透明与透明保护路径由调用方继续走原算法。
 */
import type {OcrLine} from '@/src/shared/image/types';

export const IMAGE_DENOISING_REPAIR_BUDGET = 2_097_152;

export interface BoundarySampleRowsView {
    readonly top?: Uint8ClampedArray;
    readonly bottom?: Uint8ClampedArray;
}

export interface NearFlatRepairOptions {
    /** 最小框宽/高，避免把极小测试盒误判为压缩背景。 */
    readonly minWidth?: number;
    readonly minHeight?: number;
    /** 允许的孤立离群外沿比例上限（0..1），默认 0.08。 */
    readonly maxOutlierRatio?: number;
    /** 允许的连续离群像素最大长度，防止吞掉真实边框或图形。 */
    readonly maxOutlierRun?: number;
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
 * 要求完整不透明外周内点占比达标、无连续长离群段、内点极差在 1..14 且方差 <= 16、对边无梯度且内部含真实墨迹。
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
    const w = x1 - x0, h = y1 - y0;
    const minW = options.minWidth ?? 12, minH = options.minHeight ?? 12;
    const area = (w + 2) * (h + 2);
    if (x0 < 1 || y0 < 1 || x1 >= imageWidth || y1 >= imageHeight || w < minW || h < minH
        || area > 262_144 || budget.remaining < area) return undefined;
    budget.remaining -= area;

    const ringCount = 2 * w + 2 * h + 4;
    const ringR = new Uint8Array(ringCount);
    const ringG = new Uint8Array(ringCount);
    const ringB = new Uint8Array(ringCount);
    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);

    // 按顺时针连续顺序采集外周，便于同时检测连续离群段长度。
    let cursor = 0;
    const push = (x: number, y: number): boolean => {
        const o = (y * imageWidth + x) * 4;
        if (pixels[o + 3] !== 255) return false;
        const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
        ringR[cursor] = r; ringG[cursor] = g; ringB[cursor] = b;
        histR[r]++; histG[g]++; histB[b]++;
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

    const medR = histogramMedian(histR, ringCount);
    const medG = histogramMedian(histG, ringCount);
    const medB = histogramMedian(histB, ringCount);
    const maxOutlierRatio = options.maxOutlierRatio ?? 0.08;
    const maxOutlierRun = options.maxOutlierRun ?? 3;

    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    let sumR = 0, sumG = 0, sumB = 0, sqR = 0, sqG = 0, sqB = 0;
    let inliers = 0, outliers = 0, run = 0, firstRun = 0, leading = true;
    const inlierMask = new Uint8Array(ringCount);

    for (let i = 0; i < ringCount; i++) {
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
            outliers++;
            run++;
            if (leading) firstRun++;
            if (run > maxOutlierRun) return undefined;
        }
    }
    if (firstRun + run > maxOutlierRun || outliers > ringCount * maxOutlierRatio) return undefined;

    const spread = Math.max(maxR - minR, maxG - minG, maxB - minB);
    if (spread < 1 || spread > 14) return undefined;
    const meanR = sumR / inliers, meanG = sumG / inliers, meanB = sumB / inliers;
    if (Math.max(sqR / inliers - meanR * meanR, sqG / inliers - meanG * meanG, sqB / inliers - meanB * meanB) > 16) return undefined;

    // 按四边内点均值检查是否存在单向梯度；任一边有效内点过少则拒绝。
    const sideStats = (start: number, len: number): [number, number, number] | undefined => {
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (let i = start; i < start + len; i++) {
            if (!inlierMask[i]) continue;
            sr += ringR[i]; sg += ringG[i]; sb += ringB[i]; cnt++;
        }
        if (cnt < Math.max(3, Math.floor(len * 0.6))) return undefined;
        return [sr / cnt, sg / cnt, sb / cnt];
    };
    const topMean = sideStats(1, w);
    const rightMean = sideStats(w + 2, h);
    const bottomMean = sideStats(w + h + 3, w);
    const leftMean = sideStats(2 * w + h + 4, h);
    if (!topMean || !rightMean || !bottomMean || !leftMean) return undefined;
    for (let c = 0; c < 3; c++) {
        if (Math.abs(topMean[c] - bottomMean[c]) > 6 || Math.abs(leftMean[c] - rightMean[c]) > 6) return undefined;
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
    const area = width * height;
    if (width < 18 || height < 14 || area > 262_144 || budget.remaining < area) return undefined;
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

function stripL1(buf: Float32Array, a: number, b: number): number {
    return Math.abs(buf[a] - buf[b]) + Math.abs(buf[a + 1] - buf[b + 1]) + Math.abs(buf[a + 2] - buf[b + 2]);
}

function denoiseBorderStrip(strip: Float32Array, length: number): void {
    const snap = strip.slice();
    // 第一遍：抑制 1px 孤立残墨/压缩振铃点。
    for (let i = 1; i < length - 1; i++) {
        const a = (i - 1) * 3, c = i * 3, b = (i + 1) * 3;
        if (stripL1(snap, a, b) > 36) continue;
        if (stripL1(snap, c, a) < 60 || stripL1(snap, c, b) < 60) continue;
        const r = (snap[a] + snap[b]) * 0.5, g = (snap[a + 1] + snap[b + 1]) * 0.5, bl = (snap[a + 2] + snap[b + 2]) * 0.5;
        strip[c] = snap[c] = r;
        strip[c + 1] = snap[c + 1] = g;
        strip[c + 2] = snap[c + 2] = bl;
    }
    // 第二遍：抑制 2px 连续孤立残墨/振铃斑（如被 OCR 框切到的粗笔画端头）。
    for (let i = 1; i < length - 2; i++) {
        const a = (i - 1) * 3, c1 = i * 3, c2 = (i + 1) * 3, b = (i + 2) * 3;
        if (stripL1(snap, a, b) > 36) continue;
        if (stripL1(snap, c1, a) < 60 || stripL1(snap, c1, b) < 60
            || stripL1(snap, c2, a) < 60 || stripL1(snap, c2, b) < 60) continue;
        strip[c1] = (2 * snap[a] + snap[b]) / 3;
        strip[c1 + 1] = (2 * snap[a + 1] + snap[b + 1]) / 3;
        strip[c1 + 2] = (2 * snap[a + 2] + snap[b + 2]) / 3;
        strip[c2] = (snap[a] + 2 * snap[b]) / 3;
        strip[c2 + 1] = (snap[a + 1] + 2 * snap[b + 1]) / 3;
        strip[c2 + 2] = (snap[a + 2] + 2 * snap[b + 2]) / 3;
        i++;
    }
}

/**
 * 单矩形完整外周不透明区域的超快无接缝插值修补：
 * 复制四条 1D 边界并抑制 1~2px 孤立残墨噪点，以紧支集 2D Poisson 超限插值初始化，
 * 再对中等尺寸框执行 2 轮无分支对称 Jacobi 调和抛光（仅 2px 传播半径，不渗漏远端图标），完全消除中轴与角部折痕。
 */
export function repairOpaqueRectTransfinite(
    result: Uint8ClampedArray,
    imageWidth: number,
    left: number,
    top: number,
    width: number,
    height: number,
    boundaryRows?: BoundarySampleRowsView,
): void {
    const stride = imageWidth * 4;
    const baseOffset = (top * imageWidth + left) * 4;
    const bottomRowOffset = baseOffset + (height - 1) * stride;
    const rightCol = (width - 1) * 4;

    const topStrip = new Float32Array(width * 3);
    const bottomStrip = new Float32Array(width * 3);
    const leftStrip = new Float32Array(height * 3);
    const rightStrip = new Float32Array(height * 3);

    const topSrc = boundaryRows?.top ?? result;
    const topStart = boundaryRows?.top ? 0 : baseOffset;
    const bottomSrc = boundaryRows?.bottom ?? result;
    const bottomStart = boundaryRows?.bottom ? 0 : bottomRowOffset;

    for (let x = 0; x < width; x++) {
        const tp = topStart + x * 4, bp = bottomStart + x * 4, d = x * 3;
        topStrip[d] = topSrc[tp]; topStrip[d + 1] = topSrc[tp + 1]; topStrip[d + 2] = topSrc[tp + 2];
        bottomStrip[d] = bottomSrc[bp]; bottomStrip[d + 1] = bottomSrc[bp + 1]; bottomStrip[d + 2] = bottomSrc[bp + 2];
    }
    for (let y = 0; y < height; y++) {
        const lp = baseOffset + y * stride, rp = lp + rightCol, d = y * 3;
        leftStrip[d] = result[lp]; leftStrip[d + 1] = result[lp + 1]; leftStrip[d + 2] = result[lp + 2];
        rightStrip[d] = result[rp]; rightStrip[d + 1] = result[rp + 1]; rightStrip[d + 2] = result[rp + 2];
    }

    if (width >= 18 && height >= 18) {
        denoiseBorderStrip(topStrip, width);
        denoiseBorderStrip(bottomStrip, width);
        denoiseBorderStrip(leftStrip, height);
        denoiseBorderStrip(rightStrip, height);
    }

    const innerW = width - 2, innerH = height - 2;
    const usePolish = innerW >= 4 && innerH >= 4 && innerW * innerH <= 65_536;
    const bufA = usePolish ? new Float32Array(width * height * 3) : undefined;
    const stride3 = width * 3;

    if (bufA) {
        bufA.set(topStrip, 0);
        bufA.set(bottomStrip, (height - 1) * stride3);
        for (let y = 1; y < height - 1; y++) {
            const ly3 = y * 3, row3 = y * stride3, end3 = row3 + (width - 1) * 3;
            bufA[row3] = leftStrip[ly3]; bufA[row3 + 1] = leftStrip[ly3 + 1]; bufA[row3 + 2] = leftStrip[ly3 + 2];
            bufA[end3] = rightStrip[ly3]; bufA[end3 + 1] = rightStrip[ly3 + 1]; bufA[end3 + 2] = rightStrip[ly3 + 2];
        }
    }

    for (let yi = 0; yi < innerH; yi++) {
        const dt = yi + 1, db = innerH - yi;
        const dMinY = Math.min(dt, db);
        const invDt2 = 1 / (dt * dt), invDb2 = 1 / (db * db);
        const ly3 = dt * 3;
        const lr = leftStrip[ly3], lg = leftStrip[ly3 + 1], lb = leftStrip[ly3 + 2];
        const rr = rightStrip[ly3], rg = rightStrip[ly3 + 1], rb = rightStrip[ly3 + 2];
        const rowOut = baseOffset + dt * stride + 4;
        const bufRow = dt * stride3 + 3;
        for (let xi = 0; xi < innerW; xi++) {
            const dl = xi + 1, dr = innerW - xi;
            const invCutoff = 0.5 / Math.min(dl, dr, dMinY);
            const qt = Math.max(0, 1 - dt * invCutoff);
            const qb = Math.max(0, 1 - db * invCutoff);
            const ql = Math.max(0, 1 - dl * invCutoff);
            const qr = Math.max(0, 1 - dr * invCutoff);
            const wt = qt * qt * invDt2;
            const wb = qb * qb * invDb2;
            const wl = (ql * ql) / (dl * dl);
            const wr = (qr * qr) / (dr * dr);
            const invTotal = 1 / (wt + wb + wl + wr);
            const x3 = dl * 3;
            const r = (wt * topStrip[x3] + wb * bottomStrip[x3] + wl * lr + wr * rr) * invTotal;
            const g = (wt * topStrip[x3 + 1] + wb * bottomStrip[x3 + 1] + wl * lg + wr * rg) * invTotal;
            const b = (wt * topStrip[x3 + 2] + wb * bottomStrip[x3 + 2] + wl * lb + wr * rb) * invTotal;
            if (bufA) {
                const dst = bufRow + xi * 3;
                bufA[dst] = r; bufA[dst + 1] = g; bufA[dst + 2] = b;
            } else {
                const out = rowOut + xi * 4;
                result[out] = Math.round(r);
                result[out + 1] = Math.round(g);
                result[out + 2] = Math.round(b);
                result[out + 3] = 255;
            }
        }
    }

    if (!bufA) return;
    // 2 轮对称 Jacobi 调和抛光：第 1 轮写入 bufB，第 2 轮直接融合取整回写 result，零多余遍历与内部拷贝。
    const bufB = new Float32Array(width * height * 3);
    bufB.set(topStrip, 0);
    bufB.set(bottomStrip, (height - 1) * stride3);
    for (let y = 1; y <= innerH; y++) {
        const ly3 = y * 3, row = y * stride3, end3 = row + (width - 1) * 3;
        bufB[row] = leftStrip[ly3]; bufB[row + 1] = leftStrip[ly3 + 1]; bufB[row + 2] = leftStrip[ly3 + 2];
        bufB[end3] = rightStrip[ly3]; bufB[end3 + 1] = rightStrip[ly3 + 1]; bufB[end3 + 2] = rightStrip[ly3 + 2];
        for (let x = 1; x <= innerW; x++) {
            const c = row + x * 3;
            const l = c - 3, r = c + 3, u = c - stride3, d = c + stride3;
            bufB[c] = (bufA[l] + bufA[r] + bufA[u] + bufA[d]) * 0.25;
            bufB[c + 1] = (bufA[l + 1] + bufA[r + 1] + bufA[u + 1] + bufA[d + 1]) * 0.25;
            bufB[c + 2] = (bufA[l + 2] + bufA[r + 2] + bufA[u + 2] + bufA[d + 2]) * 0.25;
        }
    }
    for (let y = 1; y <= innerH; y++) {
        const row = y * stride3;
        const outRow = baseOffset + y * stride;
        for (let x = 1; x <= innerW; x++) {
            const c = row + x * 3, out = outRow + x * 4;
            const l = c - 3, r = c + 3, u = c - stride3, d = c + stride3;
            result[out] = Math.round((bufB[l] + bufB[r] + bufB[u] + bufB[d]) * 0.25);
            result[out + 1] = Math.round((bufB[l + 1] + bufB[r + 1] + bufB[u + 1] + bufB[d + 1]) * 0.25);
            result[out + 2] = Math.round((bufB[l + 2] + bufB[r + 2] + bufB[u + 2] + bufB[d + 2]) * 0.25);
            result[out + 3] = 255;
        }
    }
}

/**
 * 不透明复杂背景簇的去噪扩散修补：
 * 1. 对已知 1px 外沿执行虚拟离群噪点抑制（不修改任何蒙版外真实像素）；
 * 2. 在 Float32 局部缓冲内执行无整数量化漂移的分层扩散初始化；
 * 3. 在蒙版像素上执行对称 Jacobi 调和平滑（默认 6 轮），消除中轴 X 接缝、条纹与孤立噪点。
 */
export function repairOpaqueClusterDenoised(
    result: Uint8ClampedArray,
    imageWidth: number,
    left: number,
    top: number,
    width: number,
    height: number,
    mask: Uint8Array,
    queue: Uint32Array,
    initialTail: number,
    boundaryRows?: BoundarySampleRowsView,
): void {
    const area = width * height;
    const bufA = new Float32Array(area * 3);
    const stride = imageWidth * 4;
    const baseOffset = (top * imageWidth + left) * 4;

    // 仅复制已知边界 (mask === 0) 的 RGB 到本地工作缓冲；外沿候选行覆盖仅影响读取。
    for (let y = 0; y < height; y++) {
        const overrideRow = boundaryRows && (y === 0 ? boundaryRows.top : y === height - 1 ? boundaryRows.bottom : undefined);
        const srcRow = baseOffset + y * stride;
        const localRow = y * width;
        for (let x = 0; x < width; x++) {
            const idx = localRow + x;
            if (mask[idx] !== 0) continue;
            const p = overrideRow ? x * 4 : srcRow + x * 4;
            const colors = overrideRow ?? result;
            const dst = idx * 3;
            bufA[dst] = colors[p];
            bufA[dst + 1] = colors[p + 1];
            bufA[dst + 2] = colors[p + 2];
        }
    }

    // 尺寸足够大的不透明簇：在虚拟工作缓冲中抑制四边 1~2px 孤立残墨/振铃离群种子，不改动 result 框外像素。
    if (width >= 18 && height >= 18) {
        const cleanEdgeSeed = (idx: number, prevIdx: number, nextIdx: number): boolean => {
            if (mask[idx] !== 0 || mask[prevIdx] !== 0 || mask[nextIdx] !== 0) return false;
            const a = prevIdx * 3, b = nextIdx * 3, c = idx * 3;
            const neighborDiff = Math.abs(bufA[a] - bufA[b]) + Math.abs(bufA[a + 1] - bufA[b + 1]) + Math.abs(bufA[a + 2] - bufA[b + 2]);
            if (neighborDiff > 36) return false;
            const diffA = Math.abs(bufA[c] - bufA[a]) + Math.abs(bufA[c + 1] - bufA[a + 1]) + Math.abs(bufA[c + 2] - bufA[a + 2]);
            const diffB = Math.abs(bufA[c] - bufA[b]) + Math.abs(bufA[c + 1] - bufA[b + 1]) + Math.abs(bufA[c + 2] - bufA[b + 2]);
            if (diffA < 60 || diffB < 60) return false;
            bufA[c] = (bufA[a] + bufA[b]) * 0.5;
            bufA[c + 1] = (bufA[a + 1] + bufA[b + 1]) * 0.5;
            bufA[c + 2] = (bufA[a + 2] + bufA[b + 2]) * 0.5;
            return true;
        };
        const topRow = 0, bottomRow = (height - 1) * width;
        for (let x = 1; x < width - 1; x++) {
            cleanEdgeSeed(topRow + x, topRow + x - 1, topRow + x + 1);
            cleanEdgeSeed(bottomRow + x, bottomRow + x - 1, bottomRow + x + 1);
        }
        for (let y = 1; y < height - 1; y++) {
            const row = y * width;
            cleanEdgeSeed(row, row - width, row + width);
            cleanEdgeSeed(row + width - 1, row - width + width - 1, row + width + width - 1);
        }
    }

    // 阶段 1：浮点分层八邻域扩散初始化，无整数量化累积误差。
    let head = 0, tail = initialTail;
    const maxX = width - 1, maxY = height - 1;
    const stride3 = width * 3;
    while (head < tail) {
        const layerEnd = tail;
        for (let pos = head; pos < layerEnd; pos++) {
            const idx = queue[pos];
            const y = (idx / width) | 0;
            const x = idx - y * width;
            let r = 0, g = 0, b = 0, wSum = 0;
            if (x > 0 && x < maxX && y > 0 && y < maxY) {
                const up = idx - width, dn = idx + width;
                let n3: number;
                if (mask[up - 1] === 0) { n3 = (up - 1) * 3; r += bufA[n3]; g += bufA[n3 + 1]; b += bufA[n3 + 2]; wSum += 1; }
                if (mask[up] === 0) { n3 = up * 3; r += bufA[n3] * 2; g += bufA[n3 + 1] * 2; b += bufA[n3 + 2] * 2; wSum += 2; }
                if (mask[up + 1] === 0) { n3 = (up + 1) * 3; r += bufA[n3]; g += bufA[n3 + 1]; b += bufA[n3 + 2]; wSum += 1; }
                if (mask[idx - 1] === 0) { n3 = (idx - 1) * 3; r += bufA[n3] * 2; g += bufA[n3 + 1] * 2; b += bufA[n3 + 2] * 2; wSum += 2; }
                if (mask[idx + 1] === 0) { n3 = (idx + 1) * 3; r += bufA[n3] * 2; g += bufA[n3 + 1] * 2; b += bufA[n3 + 2] * 2; wSum += 2; }
                if (mask[dn - 1] === 0) { n3 = (dn - 1) * 3; r += bufA[n3]; g += bufA[n3 + 1]; b += bufA[n3 + 2]; wSum += 1; }
                if (mask[dn] === 0) { n3 = dn * 3; r += bufA[n3] * 2; g += bufA[n3 + 1] * 2; b += bufA[n3 + 2] * 2; wSum += 2; }
                if (mask[dn + 1] === 0) { n3 = (dn + 1) * 3; r += bufA[n3]; g += bufA[n3 + 1]; b += bufA[n3 + 2]; wSum += 1; }
            } else {
                const ny0 = Math.max(0, y - 1), ny1 = Math.min(maxY, y + 1);
                const nx0 = Math.max(0, x - 1), nx1 = Math.min(maxX, x + 1);
                for (let ny = ny0; ny <= ny1; ny++) {
                    const nRow = ny * width;
                    const sameY = ny === y;
                    for (let nx = nx0; nx <= nx1; nx++) {
                        const nIdx = nRow + nx;
                        if (mask[nIdx] !== 0) continue;
                        const weight = sameY || nx === x ? 2 : 1;
                        const n3 = nIdx * 3;
                        r += bufA[n3] * weight;
                        g += bufA[n3 + 1] * weight;
                        b += bufA[n3 + 2] * weight;
                        wSum += weight;
                    }
                }
            }
            const dst = idx * 3;
            const inv = 1 / wSum;
            bufA[dst] = r * inv;
            bufA[dst + 1] = g * inv;
            bufA[dst + 2] = b * inv;
        }
        for (let pos = head; pos < layerEnd; pos++) mask[queue[pos]] = 0;
        for (; head < layerEnd; head++) {
            const idx = queue[head];
            const y = (idx / width) | 0;
            const x = idx - y * width;
            if (x > 0 && x < maxX && y > 0 && y < maxY) {
                const up = idx - width, dn = idx + width;
                if (mask[up - 1] === 1) { mask[up - 1] = 2; queue[tail++] = up - 1; }
                if (mask[up] === 1) { mask[up] = 2; queue[tail++] = up; }
                if (mask[up + 1] === 1) { mask[up + 1] = 2; queue[tail++] = up + 1; }
                if (mask[idx - 1] === 1) { mask[idx - 1] = 2; queue[tail++] = idx - 1; }
                if (mask[idx + 1] === 1) { mask[idx + 1] = 2; queue[tail++] = idx + 1; }
                if (mask[dn - 1] === 1) { mask[dn - 1] = 2; queue[tail++] = dn - 1; }
                if (mask[dn] === 1) { mask[dn] = 2; queue[tail++] = dn; }
                if (mask[dn + 1] === 1) { mask[dn + 1] = 2; queue[tail++] = dn + 1; }
            } else {
                const ny0 = Math.max(0, y - 1), ny1 = Math.min(maxY, y + 1);
                const nx0 = Math.max(0, x - 1), nx1 = Math.min(maxX, x + 1);
                for (let ny = ny0; ny <= ny1; ny++) {
                    const nRow = ny * width;
                    for (let nx = nx0; nx <= nx1; nx++) {
                        const nIdx = nRow + nx;
                        if (mask[nIdx] !== 1) continue;
                        mask[nIdx] = 2;
                        queue[tail++] = nIdx;
                    }
                }
            }
        }
    }

    // 阶段 2：对称 Jacobi 调和平滑（仅对蒙版像素迭代，严格保持左右/上下对称并消除中轴折痕）。
    let srcBuf = bufA;
    const bufB = new Float32Array(bufA);
    let dstBuf = bufB;
    const iterations = tail <= 32_768 ? 6 : 3;
    for (let iter = 0; iter < iterations; iter++) {
        for (let pos = 0; pos < tail; pos++) {
            const idx = queue[pos];
            const y = (idx / width) | 0;
            const x = idx - y * width;
            const dst = idx * 3;
            if (x > 0 && x < maxX && y > 0 && y < maxY) {
                const l = dst - 3, r = dst + 3, u = dst - stride3, d = dst + stride3;
                dstBuf[dst] = (srcBuf[l] + srcBuf[r] + srcBuf[u] + srcBuf[d]) * 0.25;
                dstBuf[dst + 1] = (srcBuf[l + 1] + srcBuf[r + 1] + srcBuf[u + 1] + srcBuf[d + 1]) * 0.25;
                dstBuf[dst + 2] = (srcBuf[l + 2] + srcBuf[r + 2] + srcBuf[u + 2] + srcBuf[d + 2]) * 0.25;
            } else {
                let r = 0, g = 0, b = 0, wSum = 0;
                if (x > 0) { const n = dst - 3; r += srcBuf[n]; g += srcBuf[n + 1]; b += srcBuf[n + 2]; wSum++; }
                if (x < maxX) { const n = dst + 3; r += srcBuf[n]; g += srcBuf[n + 1]; b += srcBuf[n + 2]; wSum++; }
                if (y > 0) { const n = dst - stride3; r += srcBuf[n]; g += srcBuf[n + 1]; b += srcBuf[n + 2]; wSum++; }
                if (y < maxY) { const n = dst + stride3; r += srcBuf[n]; g += srcBuf[n + 1]; b += srcBuf[n + 2]; wSum++; }
                const inv = 1 / wSum;
                dstBuf[dst] = r * inv;
                dstBuf[dst + 1] = g * inv;
                dstBuf[dst + 2] = b * inv;
            }
        }
        const tmp = srcBuf; srcBuf = dstBuf; dstBuf = tmp;
    }

    // 一次性取整回写蒙版内像素，不触碰任何框外像素。
    for (let pos = 0; pos < tail; pos++) {
        const idx = queue[pos];
        const y = (idx / width) | 0;
        const x = idx - y * width;
        const out = baseOffset + y * stride + x * 4;
        const s = idx * 3;
        result[out] = Math.round(srcBuf[s]);
        result[out + 1] = Math.round(srcBuf[s + 1]);
        result[out + 2] = Math.round(srcBuf[s + 2]);
        result[out + 3] = 255;
    }
}
