/**
 * @file src/features/image-translation/services/imageBackgroundRepair.ts
 * 文件职责：为 JPEG 压缩及抗锯齿截图提供抗离群点近纯色背景重建与有界连通残墨清理，消除文字擦除后的黑条扩散与下伸笔画噪点。
 * 主要内容：对不透明非透明保护簇验证单像素外周与外扩二像素核验环的主导背景色、内点占比、通道方差与对边梯度，确认近纯色底色后用内点均值填平蒙版并仅向可信内点做一像素保边羽化；随后在受限垂直/水平伸展半径与保护夹紧边界内，沿外周离群点做八邻域有界连通扫描，仅清除完全被可信背景包围、尺寸受控且色相与正文墨迹一致的裁切下伸/上伸残墨（如 g/y/p/q/j 尾缘与 JPEG 振铃晕），绝不吞噬长边框、彩色徽章或相邻段落，并回报扩展后的脏矩形范围供 Canvas 局部上传。
 * 模块边界：无 DOM、无网络的纯像素算法，不执行 OCR、不修改保护蒙版或透明像素；无法满足近纯色核验时返回 undefined，由 inpainting.ts 继续原有渐变、细线或扩散流程。
 */
import type {OcrLine} from '@/src/shared/image/types';

export interface RepairMaskRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export interface NearFlatRepairResult {
    dirtyBox: OcrLine['bbox'];
}

export interface NearFlatRepairOptions {
    /** 允许扩展扫描的绝对硬边界（半开图像坐标），防止侵入受保护数字或保留原文。 */
    clamp?: OcrLine['bbox'];
    /** 同页其余矩形列表，连通残墨扫除不得触及相邻待修或无关矩形。 */
    forbiddenBoxes?: readonly OcrLine['bbox'][];
    /** 页级共享工作像素预算，防止超大图失控。 */
    budget?: {remaining: number};
}

const INLIER_CHANNEL_TOLERANCE = 14;
const RING1_MIN_INLIER_RATIO = 0.8;
const RING2_MIN_INLIER_RATIO = 0.88;
const MAX_INLIER_VARIANCE = 25;
const MAX_SIDE_MEAN_DIFF = 8;
const MIN_INK_DIFF = 24;
const MIN_INK_PIXELS = 4;
const SWEEP_INK_DIFF = 18;
const DEFAULT_PAGE_BUDGET = 2_097_152;
const LINE_SHIFTS = [0, -1, 1] as const;

function maxChannelDiff(
    pixels: Uint8ClampedArray,
    offset: number,
    r: number,
    g: number,
    b: number,
): number {
    return Math.max(
        Math.abs(pixels[offset] - r),
        Math.abs(pixels[offset + 1] - g),
        Math.abs(pixels[offset + 2] - b),
    );
}

function isOpaqueInlier(
    pixels: Uint8ClampedArray,
    offset: number,
    r: number,
    g: number,
    b: number,
    tolerance = INLIER_CHANNEL_TOLERANCE,
): boolean {
    return pixels[offset + 3] === 255 && maxChannelDiff(pixels, offset, r, g, b) <= tolerance;
}

function insideAnyBox(x: number, y: number, boxes: readonly OcrLine['bbox'][] | undefined): boolean {
    if (!boxes) return false;
    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        if (x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1) return true;
    }
    return false;
}

/** 合并 12 位量化色桶的 3×3×3 相邻色块（仅合并桶均值差 <= 12 的近邻），避免跨 16 阶边界拆散底色同时不混入低对比墨色。 */
export function mergeDominantColorBuckets(
    buckets: ReadonlyMap<number, readonly [number, number, number, number]>,
): [number, number, number, number] {
    if (buckets.size === 1) {
        const only = buckets.values().next().value!;
        return [Math.round(only[0] / only[3]), Math.round(only[1] / only[3]), Math.round(only[2] / only[3]), only[3]];
    }
    let bestR = 0, bestG = 0, bestB = 0, bestCount = 0;
    for (const [key, center] of buckets) {
        const rb = key >>> 8, gb = (key >>> 4) & 15, bb = key & 15;
        const cr = center[0] / center[3], cg = center[1] / center[3], cb = center[2] / center[3];
        let mr = 0, mg = 0, mb = 0, mc = 0;
        for (let dr = -1; dr <= 1; dr++) {
            for (let dg = -1; dg <= 1; dg++) {
                for (let db = -1; db <= 1; db++) {
                    const nr = rb + dr, ng = gb + dg, nb = bb + db;
                    if ((nr | ng | nb) & ~15) continue;
                    const entry = buckets.get((nr << 8) | (ng << 4) | nb);
                    if (!entry) continue;
                    if (Math.max(Math.abs(entry[0] / entry[3] - cr), Math.abs(entry[1] / entry[3] - cg), Math.abs(entry[2] / entry[3] - cb)) > 12) continue;
                    mr += entry[0]; mg += entry[1]; mb += entry[2]; mc += entry[3];
                }
            }
        }
        if (mc > bestCount) {
            bestR = mr; bestG = mg; bestB = mb; bestCount = mc;
        }
    }
    return [Math.round(bestR / bestCount), Math.round(bestG / bestCount), Math.round(bestB / bestCount), bestCount];
}

/** 采样 12 位量化色桶并做 3×3×3 邻桶归并，寻找近纯色簇的主导背景色初值。 */
function findDominantColor(
    pixels: Uint8ClampedArray,
    coords: ArrayLike<number>,
): [number, number, number] {
    const firstO = coords[0] * 4;
    const firstKey = ((pixels[firstO] & 0xf0) << 4) | (pixels[firstO + 1] & 0xf0) | (pixels[firstO + 2] >>> 4);
    let singleR = 0, singleG = 0, singleB = 0;
    let buckets: Map<number, [number, number, number, number]> | undefined;
    for (let i = 0; i < coords.length; i++) {
        const o = coords[i] * 4;
        const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
        const key = ((r & 0xf0) << 4) | (g & 0xf0) | (b >>> 4);
        if (!buckets) {
            if (key === firstKey) {
                singleR += r;
                singleG += g;
                singleB += b;
                continue;
            }
            buckets = new Map<number, [number, number, number, number]>([
                [firstKey, [singleR, singleG, singleB, i]],
            ]);
        }
        let entry = buckets.get(key);
        if (!entry) {
            entry = [0, 0, 0, 0];
            buckets.set(key, entry);
        }
        entry[0] += r;
        entry[1] += g;
        entry[2] += b;
        entry[3] += 1;
    }
    if (!buckets) {
        return [Math.round(singleR / coords.length), Math.round(singleG / coords.length), Math.round(singleB / coords.length)];
    }
    const [r, g, b] = mergeDominantColorBuckets(buckets);
    return [r, g, b];
}

/** 检测外扩核验环上是否有多条向外持续延伸的细线（如 3D 透视网格或线框纹理），避免近纯色重建把网格抹成纯色块。 */
function hasPersistentLineCrossings(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    r2Left: number,
    r2Top: number,
    r2Right: number,
    r2Bottom: number,
    bgR: number,
    bgG: number,
    bgB: number,
): boolean {
    const isLinePixel = (x: number, y: number): boolean => {
        if (x < 0 || x >= imageWidth || y < 0 || y >= imageHeight) return false;
        const o = (y * imageWidth + x) * 4;
        return pixels[o + 3] === 255 && maxChannelDiff(pixels, o, bgR, bgG, bgB) >= MIN_INK_DIFF;
    };
    const continuesOutward = (sx: number, sy: number, nx: number, ny: number): boolean => {
        let cx = sx, cy = sy;
        for (let step = 0; step < 3; step++) {
            const bx = cx + nx, by = cy + ny;
            let matched = false;
            for (const shift of LINE_SHIFTS) {
                const px = bx + (ny !== 0 ? shift : 0);
                const py = by + (nx !== 0 ? shift : 0);
                if (isLinePixel(px, py)) {
                    cx = px;
                    cy = py;
                    matched = true;
                    break;
                }
            }
            if (!matched) return false;
        }
        return true;
    };
    let crossings = 0;
    const scanSide = (x0: number, y0: number, dx: number, dy: number, len: number, nx: number, ny: number): boolean => {
        let inRun = false;
        let runMatched = false;
        for (let i = 0; i < len; i++) {
            const x = x0 + dx * i, y = y0 + dy * i;
            if (isLinePixel(x, y)) {
                if (!inRun) { inRun = true; runMatched = false; }
                if (!runMatched && continuesOutward(x, y, nx, ny)) {
                    runMatched = true;
                    if (++crossings >= 3) return true;
                }
            } else {
                inRun = false;
            }
        }
        return false;
    };
    const spanW = r2Right - r2Left + 1;
    const spanH = r2Bottom - r2Top - 1;
    return scanSide(r2Left, r2Top, 1, 0, spanW, 0, -1)
        || scanSide(r2Left, r2Bottom, 1, 0, spanW, 0, 1)
        || scanSide(r2Left, r2Top + 1, 0, 1, spanH, -1, 0)
        || scanSide(r2Right, r2Top + 1, 0, 1, spanH, 1, 0);
}

/**
 * 尝试对不透明、近纯色（兼容 JPEG 压缩噪点）的文字簇执行抗离群点填色及有界连通残墨扫除。
 * 失败返回 undefined，不改动任何像素。
 */
export function repairNearFlatImageCluster(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    mask: Uint8Array,
    left: number,
    top: number,
    width: number,
    height: number,
    rectangles: readonly RepairMaskRect[],
    options: NearFlatRepairOptions = {},
): NearFlatRepairResult | undefined {
    if (
        !rectangles.length
        || left < 0 || top < 0 || width < 3 || height < 3
        || left + width > imageWidth || top + height > imageHeight
    ) {
        return undefined;
    }
    const budget = options.budget ?? {remaining: DEFAULT_PAGE_BUDGET};
    const area = width * height;
    if (area > budget.remaining) return undefined;

    // 1. 收集 1px 外周（与 mask===1 八邻接的 mask===0 像素）及内部合法性校验；单实心矩形走 O(w+h) 外周快路径。
    let ring1: Int32Array | number[] = [];
    let ring1Side: Uint8Array | number[] = []; // bitmask: 1=top, 2=bottom, 4=left, 8=right
    let maskedPixels = 0;
    let usedSingleRectFastPath = false;
    if (
        rectangles.length === 1
        && rectangles[0].left === left + 1 && rectangles[0].top === top + 1
        && rectangles[0].right === left + width - 1 && rectangles[0].bottom === top + height - 1
    ) {
        let solid = true;
        for (let y = 1; y < height - 1 && solid; y++) {
            const mRow = y * width;
            const pRow = (top + y) * imageWidth + left;
            for (let x = 1; x < width - 1; x++) {
                if (mask[mRow + x] !== 1) { solid = false; break; }
                if (pixels[(pRow + x) * 4 + 3] !== 255) return undefined;
            }
        }
        if (solid) {
            const perimLen = 2 * (width + height) - 4;
            const fastRing = new Int32Array(perimLen);
            const fastSide = new Uint8Array(perimLen);
            let pos = 0;
            let status = 0; // 0=ok, 1=fallback, 2=non-opaque abort
            const pushPerim = (x: number, y: number, side: number): void => {
                if (mask[y * width + x] !== 0) { status = 1; return; }
                const pIdx = (top + y) * imageWidth + left + x;
                if (pixels[pIdx * 4 + 3] !== 255) { status = 2; return; }
                fastRing[pos] = pIdx;
                fastSide[pos] = side;
                pos++;
            };
            for (let x = 0; x < width && status === 0; x++) pushPerim(x, 0, x > 0 && x < width - 1 ? 1 : 0);
            for (let y = 1; y < height - 1 && status === 0; y++) {
                pushPerim(0, y, 4);
                if (status === 0) pushPerim(width - 1, y, 8);
            }
            for (let x = 0; x < width && status === 0; x++) pushPerim(x, height - 1, x > 0 && x < width - 1 ? 2 : 0);
            if (status === 2) return undefined;
            if (status === 0) {
                ring1 = fastRing;
                ring1Side = fastSide;
                maskedPixels = (width - 2) * (height - 2);
                usedSingleRectFastPath = true;
            }
        }
    }
    if (!usedSingleRectFastPath) {
        for (let y = 0; y < height; y++) {
            const imgY = top + y;
            for (let x = 0; x < width; x++) {
                const mIdx = y * width + x;
                const imgX = left + x;
                const pIdx = imgY * imageWidth + imgX;
                const o = pIdx * 4;
                const m = mask[mIdx];
                if (m === 1) {
                    if (pixels[o + 3] !== 255) return undefined;
                    maskedPixels++;
                    continue;
                }
                if (m !== 0) return undefined;
                // 判断是否与待修蒙版相邻。
                let adjSide = 0;
                if (y + 1 < height && mask[mIdx + width] === 1) adjSide |= 1;
                if (y > 0 && mask[mIdx - width] === 1) adjSide |= 2;
                if (x + 1 < width && mask[mIdx + 1] === 1) adjSide |= 4;
                if (x > 0 && mask[mIdx - 1] === 1) adjSide |= 8;
                let diagAdj = false;
                if (!adjSide) {
                    if ((y > 0 && x > 0 && mask[mIdx - width - 1] === 1)
                        || (y > 0 && x + 1 < width && mask[mIdx - width + 1] === 1)
                        || (y + 1 < height && x > 0 && mask[mIdx + width - 1] === 1)
                        || (y + 1 < height && x + 1 < width && mask[mIdx + width + 1] === 1)) {
                        diagAdj = true;
                    }
                }
                if (!adjSide && !diagAdj) continue;
                if (pixels[o + 3] !== 255) return undefined;
                (ring1 as number[]).push(pIdx);
                (ring1Side as number[]).push(adjSide);
            }
        }
    }
    if (maskedPixels === 0 || ring1.length < 8) return undefined;

    budget.remaining -= area;

    // 2. 从 1px 外周聚类主导背景色，并二次精炼为全部内点的真实均值。
    const coarse = findDominantColor(pixels, ring1);

    let inlierCount = 0;
    let inlierNoise = 0;
    let sumR = 0, sumG = 0, sumB = 0;
    let sqR = 0, sqG = 0, sqB = 0;
    const sideSums = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
    const outlierSeeds: number[] = [];

    const hasAdjacentInnerInk = (pIdx: number): boolean => {
        const gx = pIdx % imageWidth;
        const gy = (pIdx / imageWidth) | 0;
        for (let dy = -1; dy <= 1; dy++) {
            const ly = gy + dy - top;
            if (ly < 0 || ly >= height) continue;
            for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                const lx = gx + dx - left;
                if (lx < 0 || lx >= width || mask[ly * width + lx] !== 1) continue;
                const no = ((gy + dy) * imageWidth + gx + dx) * 4;
                if (maxChannelDiff(pixels, no, coarse[0], coarse[1], coarse[2]) >= SWEEP_INK_DIFF) return true;
            }
        }
        return false;
    };

    for (let i = 0; i < ring1.length; i++) {
        const pIdx = ring1[i];
        const o = pIdx * 4;
        const diff = maxChannelDiff(pixels, o, coarse[0], coarse[1], coarse[2]);
        if (diff <= INLIER_CHANNEL_TOLERANCE) {
            const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
            sumR += r; sumG += g; sumB += b;
            sqR += r * r; sqG += g * g; sqB += b * b;
            inlierCount++;
            if (diff > 0) inlierNoise++;
            const side = ring1Side[i];
            for (let s = 0; s < 4; s++) {
                if (side & (1 << s)) {
                    sideSums[s][0] += r;
                    sideSums[s][1] += g;
                    sideSums[s][2] += b;
                    sideSums[s][3] += 1;
                }
            }
        } else if ((ring1Side[i] & 3) !== 0 && hasAdjacentInnerInk(pIdx)) {
            // 仅从上下边沿且与蒙版内真实墨迹直接连通的离群点起扫，防止吞噬左右紧邻的 UI 箭头或徽章。
            outlierSeeds.push(pIdx);
        }
    }

    if (inlierCount < ring1.length * RING1_MIN_INLIER_RATIO) return undefined;

    const meanR = sumR / inlierCount;
    const meanG = sumG / inlierCount;
    const meanB = sumB / inlierCount;
    const varR = sqR / inlierCount - meanR * meanR;
    const varG = sqG / inlierCount - meanG * meanG;
    const varB = sqB / inlierCount - meanB * meanB;
    if (Math.max(varR, varG, varB) > MAX_INLIER_VARIANCE) return undefined;

    // 对边均值一致性检查：排除平滑线性渐变，避免覆盖梯度背景。
    const checkOpposite = (a: number[], b: number[]): boolean => {
        if (a[3] < 4 || b[3] < 4) return true;
        for (let c = 0; c < 3; c++) {
            if (Math.abs(a[c] / a[3] - b[c] / b[3]) > MAX_SIDE_MEAN_DIFF) return false;
        }
        return true;
    };
    if (!checkOpposite(sideSums[0], sideSums[1]) || !checkOpposite(sideSums[2], sideSums[3])) {
        return undefined;
    }

    const bgR = Math.round(meanR);
    const bgG = Math.round(meanG);
    const bgB = Math.round(meanB);

    // 3. 外扩 2px 核验环：剔除周期纹理/图案/照片背景，确认簇外部确实是稳定近纯色背景。
    let ring2Total = 0;
    let ring2Inliers = 0;
    const r2Left = Math.max(0, left - 1);
    const r2Top = Math.max(0, top - 1);
    const r2Right = Math.min(imageWidth - 1, left + width);
    const r2Bottom = Math.min(imageHeight - 1, top + height);
    const visitRing2 = (x: number, y: number): boolean => {
        const o = (y * imageWidth + x) * 4;
        if (pixels[o + 3] !== 255) return false;
        ring2Total++;
        const diff = maxChannelDiff(pixels, o, bgR, bgG, bgB);
        if (diff <= INLIER_CHANNEL_TOLERANCE) {
            ring2Inliers++;
            if (diff > 0) inlierNoise++;
        }
        return true;
    };
    for (let x = r2Left; x <= r2Right; x++) {
        if (!visitRing2(x, r2Top) || !visitRing2(x, r2Bottom)) return undefined;
    }
    for (let y = r2Top + 1; y < r2Bottom; y++) {
        if (!visitRing2(r2Left, y) || !visitRing2(r2Right, y)) return undefined;
    }
    if (ring2Inliers < ring2Total * RING2_MIN_INLIER_RATIO) return undefined;
    if (ring1.length - inlierCount >= 3
        && hasPersistentLineCrossings(pixels, imageWidth, imageHeight, r2Left, r2Top, r2Right, r2Bottom, bgR, bgG, bgB)) {
        return undefined;
    }

    // 4. 确认蒙版内存在真实正文墨迹，并统计正文墨迹极性与饱和度特征（供残墨扫除排除彩色徽章）。
    let inkCount = 0;
    let inkLumSum = 0;
    let inkChromaSum = 0;
    for (let y = 0; y < height; y++) {
        const imgY = top + y;
        for (let x = 0; x < width; x++) {
            if (mask[y * width + x] !== 1) continue;
            const o = (imgY * imageWidth + left + x) * 4;
            if (maxChannelDiff(pixels, o, bgR, bgG, bgB) >= MIN_INK_DIFF) {
                const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
                inkCount++;
                inkLumSum += r * 0.299 + g * 0.587 + b * 0.114;
                inkChromaSum += Math.max(r, g, b) - Math.min(r, g, b);
            }
        }
    }
    if (inkCount < MIN_INK_PIXELS) return undefined;

    const bgLum = bgR * 0.299 + bgG * 0.587 + bgB * 0.114;
    const inkMeanLum = inkLumSum / inkCount;
    const inkIsDarker = inkMeanLum < bgLum;
    const inkMeanChroma = inkChromaSum / inkCount;
    const textIsAchromatic = inkMeanChroma <= 32;

    // 5. 填平蒙版像素，对紧邻 1px 可信内点外周的边缘做温和保边羽化，绝不向离群黑点渗色。
    let dirtyX0 = imageWidth, dirtyY0 = imageHeight, dirtyX1 = 0, dirtyY1 = 0;
    const rowStride = imageWidth * 4;
    for (let y = 0; y < height; y++) {
        const imgY = top + y;
        const mRow = y * width;
        const pRow = (imgY * imageWidth + left) * 4;
        for (let x = 0; x < width; x++) {
            const mIdx = mRow + x;
            if (mask[mIdx] !== 1) continue;
            const imgX = left + x;
            const o = pRow + x * 4;
            let br = 0, bg = 0, bb = 0, hits = 0;
            if (x > 0 && mask[mIdx - 1] === 0 && isOpaqueInlier(pixels, o - 4, bgR, bgG, bgB)) {
                br += pixels[o - 4]; bg += pixels[o - 3]; bb += pixels[o - 2]; hits++;
            }
            if (x + 1 < width && mask[mIdx + 1] === 0 && isOpaqueInlier(pixels, o + 4, bgR, bgG, bgB)) {
                br += pixels[o + 4]; bg += pixels[o + 5]; bb += pixels[o + 6]; hits++;
            }
            if (y > 0 && mask[mIdx - width] === 0 && isOpaqueInlier(pixels, o - rowStride, bgR, bgG, bgB)) {
                br += pixels[o - rowStride]; bg += pixels[o - rowStride + 1]; bb += pixels[o - rowStride + 2]; hits++;
            }
            if (y + 1 < height && mask[mIdx + width] === 0 && isOpaqueInlier(pixels, o + rowStride, bgR, bgG, bgB)) {
                br += pixels[o + rowStride]; bg += pixels[o + rowStride + 1]; bb += pixels[o + rowStride + 2]; hits++;
            }
            if (hits > 0) {
                pixels[o] = Math.round(bgR * 0.65 + (br / hits) * 0.35);
                pixels[o + 1] = Math.round(bgG * 0.65 + (bg / hits) * 0.35);
                pixels[o + 2] = Math.round(bgB * 0.65 + (bb / hits) * 0.35);
            } else {
                pixels[o] = bgR;
                pixels[o + 1] = bgG;
                pixels[o + 2] = bgB;
            }
            pixels[o + 3] = 255;
            if (imgX < dirtyX0) dirtyX0 = imgX;
            if (imgY < dirtyY0) dirtyY0 = imgY;
            if (imgX + 1 > dirtyX1) dirtyX1 = imgX + 1;
            if (imgY + 1 > dirtyY1) dirtyY1 = imgY + 1;
        }
    }

    // 6. 有界连通残墨扫除：有噪 JPEG 允许 3~7px 伸展；零噪无损 PNG 仅限 <=2px 紧邻裁切尾缘，保留 >=3px 框外笔画给精确授权路径。
    if (outlierSeeds.length > 0 && budget.remaining > 0) {
        const heights = rectangles.map(r => r.bottom - r.top).sort((a, b) => a - b);
        const medianH = heights[heights.length >> 1];
        const reachY = inlierNoise > 0 ? Math.max(3, Math.min(7, Math.round(medianH * 0.3))) : 2;
        const reachX = inlierNoise > 0 ? Math.max(2, Math.min(5, Math.round(medianH * 0.2))) : 2;
        const clamp = options.clamp;
        const winX0 = Math.max(clamp ? Math.floor(clamp.x0) : 0, left - reachX);
        const winY0 = Math.max(clamp ? Math.floor(clamp.y0) : 0, top - reachY);
        const winX1 = Math.min(clamp ? Math.ceil(clamp.x1) : imageWidth, left + width + reachX);
        const winY1 = Math.min(clamp ? Math.ceil(clamp.y1) : imageHeight, top + height + reachY);
        const winW = winX1 - winX0;
        const winH = winY1 - winY0;
        if (winW > 0 && winH > 0 && winW * winH <= budget.remaining) {
            budget.remaining -= winW * winH;
            const localForbiddenBoxes = options.forbiddenBoxes?.filter(box =>
                box.x0 < winX1 && box.x1 > winX0 && box.y0 < winY1 && box.y1 > winY0);
            const activeForbidden = localForbiddenBoxes && localForbiddenBoxes.length > 0 ? localForbiddenBoxes : undefined;
            const visited = new Uint8Array(winW * winH);
            const maxCompWidth = Math.max(24, Math.round(medianH * 1.5));
            const maxCompHeight = reachY + 2;
            const maxCompPixels = Math.max(64, Math.round(medianH * reachY * 1.2));
            const queue = new Int32Array(Math.min(winW * winH, maxCompPixels + 16));

            const isMasked = (gx: number, gy: number): boolean => {
                const lx = gx - left, ly = gy - top;
                return lx >= 0 && lx < width && ly >= 0 && ly < height && mask[ly * width + lx] === 1;
            };

            for (let s = 0; s < outlierSeeds.length; s++) {
                const seedIdx = outlierSeeds[s];
                const sx = seedIdx % imageWidth;
                const sy = (seedIdx / imageWidth) | 0;
                if (sx < winX0 || sx >= winX1 || sy < winY0 || sy >= winY1) continue;
                const vStart = (sy - winY0) * winW + (sx - winX0);
                if (visited[vStart]) continue;
                const so = seedIdx * 4;
                if (maxChannelDiff(pixels, so, bgR, bgG, bgB) < SWEEP_INK_DIFF) continue;

                let head = 0, tail = 0;
                visited[vStart] = 1;
                queue[tail++] = seedIdx;
                let minX = sx, maxX = sx, minY = sy, maxY = sy;
                let invalid = false;
                let compChromaMax = 0;
                let compPolarCount = 0;
                let compStrongCount = 0;

                while (head < tail) {
                    const cur = queue[head++];
                    const cx = cur % imageWidth;
                    const cy = (cur / imageWidth) | 0;
                    const co = cur * 4;
                    if (insideAnyBox(cx, cy, activeForbidden)) {
                        invalid = true;
                        break;
                    }
                    // 触及扩展搜索窗口外缘（非图像自身边）说明连通外部边框、图案或另一行，立即放弃。
                    if (
                        (cx === winX0 && winX0 > 0)
                        || (cx === winX1 - 1 && winX1 < imageWidth)
                        || (cy === winY0 && winY0 > 0)
                        || (cy === winY1 - 1 && winY1 < imageHeight)
                    ) {
                        invalid = true;
                        break;
                    }
                    if (cx < minX) minX = cx;
                    if (cx > maxX) maxX = cx;
                    if (cy < minY) minY = cy;
                    if (cy > maxY) maxY = cy;
                    if (maxX - minX + 1 > maxCompWidth || maxY - minY + 1 > maxCompHeight) {
                        invalid = true;
                        break;
                    }
                    const r = pixels[co], g = pixels[co + 1], b = pixels[co + 2];
                    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
                    if (chroma > compChromaMax) compChromaMax = chroma;
                    if (maxChannelDiff(pixels, co, bgR, bgG, bgB) >= MIN_INK_DIFF) {
                        compStrongCount++;
                        const lum = r * 0.299 + g * 0.587 + b * 0.114;
                        if (inkIsDarker ? lum < bgLum : lum > bgLum) compPolarCount++;
                    }
                    for (let ny = cy - 1; ny <= cy + 1; ny++) {
                        if (ny < winY0 || ny >= winY1) continue;
                        for (let nx = cx - 1; nx <= cx + 1; nx++) {
                            if (nx < winX0 || nx >= winX1 || (nx === cx && ny === cy)) continue;
                            if (isMasked(nx, ny)) continue;
                            const vIdx = (ny - winY0) * winW + (nx - winX0);
                            if (visited[vIdx]) continue;
                            const no = (ny * imageWidth + nx) * 4;
                            if (pixels[no + 3] !== 255) {
                                invalid = true;
                                break;
                            }
                            if (maxChannelDiff(pixels, no, bgR, bgG, bgB) < SWEEP_INK_DIFF) continue;
                            visited[vIdx] = 1;
                            if (tail >= maxCompPixels) {
                                invalid = true;
                                break;
                            }
                            queue[tail++] = ny * imageWidth + nx;
                        }
                        if (invalid) break;
                    }
                    if (invalid) break;
                }
                if (invalid) continue;
                // 若正文为无彩墨迹而该外伸组件明显高饱和彩色（例如粉红/蓝色认证徽章），保留不擦除。
                if (textIsAchromatic && compChromaMax >= 54) continue;
                if (compStrongCount > 0 && compPolarCount * 2 < compStrongCount) continue;

                // 清除残墨像素及其紧邻 1px 抗锯齿/JPEG 轻度振铃晕。
                for (let i = 0; i < tail; i++) {
                    const pIdx = queue[i];
                    const px = pIdx % imageWidth;
                    const py = (pIdx / imageWidth) | 0;
                    const po = pIdx * 4;
                    pixels[po] = bgR;
                    pixels[po + 1] = bgG;
                    pixels[po + 2] = bgB;
                    pixels[po + 3] = 255;
                    if (px < dirtyX0) dirtyX0 = px;
                    if (py < dirtyY0) dirtyY0 = py;
                    if (px + 1 > dirtyX1) dirtyX1 = px + 1;
                    if (py + 1 > dirtyY1) dirtyY1 = py + 1;

                    for (let ny = Math.max(winY0, py - 1); ny <= Math.min(winY1 - 1, py + 1); ny++) {
                        for (let nx = Math.max(winX0, px - 1); nx <= Math.min(winX1 - 1, px + 1); nx++) {
                            if (isMasked(nx, ny) || insideAnyBox(nx, ny, options.forbiddenBoxes)) continue;
                            const no = (ny * imageWidth + nx) * 4;
                            const diff = maxChannelDiff(pixels, no, bgR, bgG, bgB);
                            if (pixels[no + 3] === 255 && diff > 4 && diff < SWEEP_INK_DIFF) {
                                pixels[no] = bgR;
                                pixels[no + 1] = bgG;
                                pixels[no + 2] = bgB;
                                if (nx < dirtyX0) dirtyX0 = nx;
                                if (ny < dirtyY0) dirtyY0 = ny;
                                if (nx + 1 > dirtyX1) dirtyX1 = nx + 1;
                                if (ny + 1 > dirtyY1) dirtyY1 = ny + 1;
                            }
                        }
                    }
                }
            }
        }
    }

    return {dirtyBox: {x0: dirtyX0, y0: dirtyY0, x1: dirtyX1, y1: dirtyY1}};
}
