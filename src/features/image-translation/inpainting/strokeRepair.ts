/**
 * @file src/features/image-translation/inpainting/strokeRepair.ts
 * 文件职责：实现笔画级混合背景修补引擎，在零高亮串色、零粗体竖画误判与无近纯色预算悬崖的前提下，统一处理纯色、JPEG 振铃、高亮分段、渐变与横线底纹区域。
 * 主要内容：拆分全流程为小型单态阶段函数（利于 V8 TurboFan 编译零去优化）：`detectExactUniformFlatBg`、`estimateColumnsFastPacked`/`estimateColumnsGeneral`/`finalizeColumnDetail`/`rescueInvalidColumns`、`classifyBoxBackground`（luma+hue 容差、同色系窄边 AA 伪段吸收与无重叠主色段 `vectorRect` 产出）、`padVectorEraseRect`（最多 4px 已验证平区外扩并受邻框/边缘/透明保护截断）、`skipPixelMutationForVectorBoxes` 纯矢量跳过、以及 `buildMaskStage4`、`traceDescendersStage5`、`dilateStage6a`、`dilateFrontierStage6b`、`hybridFillStage7`、`deringStage8`、`runBfsFromQueue`。
 * 模块边界：仅依赖 `core/sceneIr` 与同目录 `alphaProtection`，无 DOM/Canvas/网络副作用，不导入旧 `services/*` 模块，也不引入 2MP 近纯色预算截断。
 */
import type {HighlightEraseSpan, ImageBox, ImageRgb, VectorEraseRect} from '../core/sceneIr';
import {isAlphaProtected, regionTouchesAlphaProtection, type AlphaProtection} from './alphaProtection';

/** 单区域背景分类标签。 */
export type RegionBackgroundKind = 'solid' | 'highlight-segments' | 'textured';

/** 高亮分段中的连续水平单色区间。 */
export interface HighlightColorSegment {
    readonly x0: number;
    readonly x1: number;
    readonly rgb: ImageRgb;
}

/** 单框背景分类结果。 */
export interface RegionBackgroundClassification {
    readonly box: ImageBox;
    readonly kind: RegionBackgroundKind;
    readonly rgb?: ImageRgb;
    readonly segments?: readonly HighlightColorSegment[];
}

/** 笔画级修补接收的区域输入结构，兼容 `LayoutParagraph`、`LineGlyphMetrics`、`ImageTextRegion` 与独立矩形框。 */
export interface StrokeRepairRegion {
    readonly bbox: ImageBox;
    readonly sourceBoxes?: readonly ImageBox[];
    readonly strokeMask?: Uint8Array;
    readonly strokeMaskBox?: ImageBox;
    readonly preserveSource?: boolean;
}

/** 等待神经 LaMa 或回退薄笔画 BFS 填充的局部纹理掩码。 */
export interface PendingStrokeMask {
    readonly box: ImageBox;
    readonly winX0: number;
    readonly winY0: number;
    readonly winW: number;
    readonly winH: number;
    readonly mask: Uint8Array;
}

/** 笔画级修补执行选项。 */
export interface StrokeRepairOptions {
    /** 已冻结的透明保护区；为 `undefined` 时跳过像素级保护检查。 */
    readonly protection?: AlphaProtection;
    /** 是否启用已验证平区的 3px JPEG 振铃清理 pass；默认开启。 */
    readonly enableDeringing?: boolean;
    /** 当上层配置了异步神经修补端口时，暂缓纹理区的 BFS 填充以保留原始上下文。 */
    readonly deferTexturedFill?: boolean;
    /** 在混合矢量覆盖模式下，跳过可被 `vectorEraseRects` + `highlightEraseSpans` 完整覆盖的非透明保护框像素突变阶段。 */
    readonly skipPixelMutationForVectorBoxes?: boolean;
}

/** 笔画级修补统计指标。 */
export interface StrokeRepairStats {
    readonly uniformFastPathBoxes: number;
    readonly strokeMaskReusedBoxes: number;
    readonly fastSnapColumns: number;
    readonly bfsColumns: number;
    readonly maxBfsLayers: number;
    readonly descenderPixelsErased: number;
    readonly deringedPixels: number;
    readonly bfsFallbackPixels: number;
}

/** 笔画级修补输出摘要。 */
export interface StrokeRepairResult {
    readonly modifiedBoxes: ImageBox[];
    readonly vectorEraseRects: VectorEraseRect[];
    readonly highlightEraseSpans: HighlightEraseSpan[];
    readonly texturedBoxes: ImageBox[];
    readonly classifications: RegionBackgroundClassification[];
    readonly pendingMasks: PendingStrokeMask[];
    readonly stats: StrokeRepairStats;
}

const MASK_BG = 0;
const MASK_STROKE = 1;
const MASK_DILATE1 = 2;
const MASK_DILATE2 = 3;
const MASK_PROTECTED = 4;
const MASK_SNAPPED = 5;
const MASK_DERINGED = 6;

const MAX_VECTOR_PAD = 4;
const MAX_STROKE_MASK_DENSITY = 0.55;
const SHIFT_PROBE = new Uint8Array(new Uint32Array([0x01020304]).buffer);
const R_SHIFT = SHIFT_PROBE.indexOf(4) * 8;
const G_SHIFT = SHIFT_PROBE.indexOf(3) * 8;
const B_SHIFT = SHIFT_PROBE.indexOf(2) * 8;
const A_SHIFT = SHIFT_PROBE.indexOf(1) * 8;
const ALPHA_KEEP_MASK = (0xff << A_SHIFT) >>> 0;

// 8 邻域权重：上下=3、左右=2、对角=1，总权重上限为 14。
const INV_W_LUT = new Float64Array(15);
for (let w = 1; w <= 14; w += 1) INV_W_LUT[w] = 1 / w;

function packRgba(r: number, g: number, b: number, a: number): number {
    return ((r << R_SHIFT) | (g << G_SHIFT) | (b << B_SHIFT) | (a << A_SHIFT)) >>> 0;
}

function packRgbOnly(r: number, g: number, b: number): number {
    return ((r << R_SHIFT) | (g << G_SHIFT) | (b << B_SHIFT)) >>> 0;
}

function getAlignedUint32View(pixels: Uint8ClampedArray): Uint32Array | undefined {
    if ((pixels.byteOffset & 3) !== 0 || (pixels.length & 3) !== 0) return undefined;
    return new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length >>> 2);
}

function clampIntBox(box: ImageBox, width: number, height: number): ImageBox | undefined {
    if (
        !Number.isFinite(box.x0) || !Number.isFinite(box.y0)
        || !Number.isFinite(box.x1) || !Number.isFinite(box.y1)
    ) return undefined;
    const x0 = Math.max(0, Math.floor(box.x0));
    const y0 = Math.max(0, Math.floor(box.y0));
    const x1 = Math.min(width, Math.ceil(box.x1));
    const y1 = Math.min(height, Math.ceil(box.y1));
    if (!(x1 > x0 && y1 > y0)) return undefined;
    return {x0, y0, x1, y1};
}

function lumaAt(pixels: Uint8ClampedArray, offset: number): number {
    return (pixels[offset] * 77 + pixels[offset + 1] * 150 + pixels[offset + 2] * 29) >> 8;
}

function lumaRgb(r: number, g: number, b: number): number {
    return (r * 77 + g * 150 + b * 29) >> 8;
}

function maxRgbDelta(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
    const dr = r1 > r2 ? r1 - r2 : r2 - r1;
    const dg = g1 > g2 ? g1 - g2 : g2 - g1;
    const db = b1 > b2 ? b1 - b2 : b2 - b1;
    return dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
}

function hueDeg(r: number, g: number, b: number, max: number, chroma: number): number {
    let h: number;
    if (max === r) h = ((g - b) / chroma) % 6;
    else if (max === g) h = (b - r) / chroma + 2;
    else h = (r - g) / chroma + 4;
    h *= 60;
    return h < 0 ? h + 360 : h;
}

function colorsCompatible(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): boolean {
    if (maxRgbDelta(r1, g1, b1, r2, g2, b2) <= 14) return true;
    if (Math.abs(lumaRgb(r1, g1, b1) - lumaRgb(r2, g2, b2)) > 12) return false;
    const max1 = Math.max(r1, g1, b1);
    const min1 = Math.min(r1, g1, b1);
    const max2 = Math.max(r2, g2, b2);
    const min2 = Math.min(r2, g2, b2);
    const c1 = max1 - min1;
    const c2 = max2 - min2;
    if (c1 < 20 || c2 < 20 || c1 < max1 * 0.12 || c2 < max2 * 0.12) return false;
    let dh = Math.abs(hueDeg(r1, g1, b1, max1, c1) - hueDeg(r2, g2, b2, max2, c2));
    if (dh > 180) dh = 360 - dh;
    return dh <= 30;
}

function sameChromaticFamily(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): boolean {
    const max1 = Math.max(r1, g1, b1);
    const min1 = Math.min(r1, g1, b1);
    const max2 = Math.max(r2, g2, b2);
    const min2 = Math.min(r2, g2, b2);
    const c1 = max1 - min1;
    const c2 = max2 - min2;
    if (c1 <= 14 && c2 <= 14) return true;
    if (c1 < 20 || c2 < 20) return false;
    let dh = Math.abs(hueDeg(r1, g1, b1, max1, c1) - hueDeg(r2, g2, b2, max2, c2));
    if (dh > 180) dh = 360 - dh;
    return dh <= 30;
}

function isBgMask(state: number): boolean {
    return state === MASK_BG || state === MASK_SNAPPED || state === MASK_DERINGED;
}

function nextCap(cur: number, needed: number): number {
    let cap = cur > 0 ? cur : 64;
    while (cap < needed) cap *= 2;
    return cap;
}

interface StrokeRepairScratch {
    colCap: number;
    rowCap: number;
    areaCap: number;
    seedCap: number;
    nearHCap: number;
    extGen: number;
    lumHist: Uint32Array;
    compBuf: Int32Array;
    colStat: Uint32Array;
    colSeed: Uint32Array;
    colDiffFlag: Uint8Array;
    colBgR: Uint8Array;
    colBgG: Uint8Array;
    colBgB: Uint8Array;
    colBgA: Uint8Array;
    colBgLum: Uint8Array;
    colBgU32: Uint32Array;
    colValid: Uint8Array;
    colFlat: Uint8Array;
    colClassFlat: Uint8Array;
    colDeringSafe: Uint8Array;
    colExtLum: Uint8Array;
    colSR: Uint32Array;
    colSG: Uint32Array;
    colSB: Uint32Array;
    colSA: Uint32Array;
    colLumSum: Uint32Array;
    colCnt: Uint16Array;
    colMinR: Uint8Array;
    colMaxR: Uint8Array;
    colMinG: Uint8Array;
    colMaxG: Uint8Array;
    colMinB: Uint8Array;
    colMaxB: Uint8Array;
    colTopLumSum: Uint32Array;
    colTopCnt: Uint16Array;
    colBotLumSum: Uint32Array;
    colBotCnt: Uint16Array;
    colNeedDetail: Uint8Array;
    colInliers: Uint16Array;
    outerBgLum: Uint8Array;
    leftIdx: Int32Array;
    distRow: Uint8Array;
    hPrev: Uint8Array;
    hCur: Uint8Array;
    hNext: Uint8Array;
    ruledRow: Uint8Array;
    ruledR: Uint8Array;
    ruledG: Uint8Array;
    ruledB: Uint8Array;
    ruledA: Uint8Array;
    ruledU32: Uint32Array;
    rowHasSnapped: Uint8Array;
    mask: Uint8Array;
    nearH: Uint8Array;
    extVisited: Uint32Array;
    queue: Uint32Array;
    pendingList: Uint32Array;
    seedQueue: Uint32Array;
}

function createScratch(): StrokeRepairScratch {
    return {
        colCap: 0, rowCap: 0, areaCap: 0, seedCap: 0, nearHCap: 0, extGen: 0,
        lumHist: new Uint32Array(256), compBuf: new Int32Array(220),
        colStat: new Uint32Array(0), colSeed: new Uint32Array(0), colDiffFlag: new Uint8Array(0),
        colBgR: new Uint8Array(0), colBgG: new Uint8Array(0), colBgB: new Uint8Array(0), colBgA: new Uint8Array(0),
        colBgLum: new Uint8Array(0), colBgU32: new Uint32Array(0),
        colValid: new Uint8Array(0), colFlat: new Uint8Array(0), colClassFlat: new Uint8Array(0),
        colDeringSafe: new Uint8Array(0), colExtLum: new Uint8Array(0),
        colSR: new Uint32Array(0), colSG: new Uint32Array(0), colSB: new Uint32Array(0), colSA: new Uint32Array(0),
        colLumSum: new Uint32Array(0), colCnt: new Uint16Array(0),
        colMinR: new Uint8Array(0), colMaxR: new Uint8Array(0),
        colMinG: new Uint8Array(0), colMaxG: new Uint8Array(0),
        colMinB: new Uint8Array(0), colMaxB: new Uint8Array(0),
        colTopLumSum: new Uint32Array(0), colTopCnt: new Uint16Array(0),
        colBotLumSum: new Uint32Array(0), colBotCnt: new Uint16Array(0),
        colNeedDetail: new Uint8Array(0), colInliers: new Uint16Array(0),
        outerBgLum: new Uint8Array(0), leftIdx: new Int32Array(0), distRow: new Uint8Array(0),
        hPrev: new Uint8Array(0), hCur: new Uint8Array(0), hNext: new Uint8Array(0),
        ruledRow: new Uint8Array(0), ruledR: new Uint8Array(0), ruledG: new Uint8Array(0),
        ruledB: new Uint8Array(0), ruledA: new Uint8Array(0), ruledU32: new Uint32Array(0),
        rowHasSnapped: new Uint8Array(0),
        mask: new Uint8Array(0), nearH: new Uint8Array(0), extVisited: new Uint32Array(0),
        queue: new Uint32Array(0), pendingList: new Uint32Array(0), seedQueue: new Uint32Array(0),
    };
}

function ensureColBuffers(s: StrokeRepairScratch, winW: number): void {
    if (s.colCap >= winW) return;
    const cap = nextCap(s.colCap, winW);
    s.colCap = cap;
    s.colStat = new Uint32Array(cap * 4);
    s.colSeed = new Uint32Array(cap);
    s.colDiffFlag = new Uint8Array(cap);
    s.colBgR = new Uint8Array(cap);
    s.colBgG = new Uint8Array(cap);
    s.colBgB = new Uint8Array(cap);
    s.colBgA = new Uint8Array(cap);
    s.colBgLum = new Uint8Array(cap);
    s.colBgU32 = new Uint32Array(cap);
    s.colValid = new Uint8Array(cap);
    s.colFlat = new Uint8Array(cap);
    s.colClassFlat = new Uint8Array(cap);
    s.colDeringSafe = new Uint8Array(cap);
    s.colExtLum = new Uint8Array(cap);
    s.colSR = new Uint32Array(cap);
    s.colSG = new Uint32Array(cap);
    s.colSB = new Uint32Array(cap);
    s.colSA = new Uint32Array(cap);
    s.colLumSum = new Uint32Array(cap);
    s.colCnt = new Uint16Array(cap);
    s.colMinR = new Uint8Array(cap);
    s.colMaxR = new Uint8Array(cap);
    s.colMinG = new Uint8Array(cap);
    s.colMaxG = new Uint8Array(cap);
    s.colMinB = new Uint8Array(cap);
    s.colMaxB = new Uint8Array(cap);
    s.colTopLumSum = new Uint32Array(cap);
    s.colTopCnt = new Uint16Array(cap);
    s.colBotLumSum = new Uint32Array(cap);
    s.colBotCnt = new Uint16Array(cap);
    s.colNeedDetail = new Uint8Array(cap);
    s.colInliers = new Uint16Array(cap);
    s.outerBgLum = new Uint8Array(cap);
    s.leftIdx = new Int32Array(cap);
    s.distRow = new Uint8Array(cap);
    s.hPrev = new Uint8Array(cap);
    s.hCur = new Uint8Array(cap);
    s.hNext = new Uint8Array(cap);
}

function ensureRowBuffers(s: StrokeRepairScratch, winH: number): void {
    if (s.rowCap >= winH) return;
    const cap = nextCap(s.rowCap, winH);
    s.rowCap = cap;
    s.ruledRow = new Uint8Array(cap);
    s.ruledR = new Uint8Array(cap);
    s.ruledG = new Uint8Array(cap);
    s.ruledB = new Uint8Array(cap);
    s.ruledA = new Uint8Array(cap);
    s.ruledU32 = new Uint32Array(cap);
    s.rowHasSnapped = new Uint8Array(cap);
}

function ensureAreaBuffers(s: StrokeRepairScratch, area: number): void {
    if (s.areaCap >= area) return;
    const cap = nextCap(s.areaCap, area);
    s.areaCap = cap;
    s.mask = new Uint8Array(cap);
    s.extVisited = new Uint32Array(cap);
    s.queue = new Uint32Array(cap);
    s.pendingList = new Uint32Array(cap);
    s.extGen = 0;
}

function ensureNearHBuffer(s: StrokeRepairScratch, needed: number): void {
    if (s.nearHCap >= needed) return;
    s.nearHCap = nextCap(s.nearHCap, needed);
    s.nearH = new Uint8Array(s.nearHCap);
}

function ensureSeedBuffer(s: StrokeRepairScratch, needed: number): void {
    if (s.seedCap >= needed) return;
    s.seedCap = nextCap(s.seedCap, needed);
    s.seedQueue = new Uint32Array(s.seedCap);
}

type UniformFlatCheck =
    | {readonly kind: 'uniform'; readonly rgb: ImageRgb}
    | {readonly kind: 'interior-highlight'}
    | {readonly kind: 'none'};

/** `O(perim)` 精确纯色外周检测，附内部采样高亮探针避免误抹框内高亮色块。 */
function detectExactUniformFlatBg(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    height: number,
    box: ImageBox,
): UniformFlatCheck {
    if (box.x0 <= 0 || box.y0 <= 0 || box.x1 >= width || box.y1 >= height) return {kind: 'none'};
    const seedOff = ((box.y0 - 1) * width + box.x0 - 1) * 4;
    if (pixels[seedOff + 3] !== 255) return {kind: 'none'};
    const pR = pixels[seedOff];
    const pG = pixels[seedOff + 1];
    const pB = pixels[seedOff + 2];

    if (pixels32) {
        const expected = packRgba(pR, pG, pB, 255);
        const topRow = (box.y0 - 1) * width;
        const botRow = box.y1 * width;
        for (let x = box.x0 - 1; x <= box.x1; x += 1) {
            if (pixels32[topRow + x] !== expected || pixels32[botRow + x] !== expected) return {kind: 'none'};
        }
        for (let y = box.y0; y < box.y1; y += 1) {
            const row = y * width;
            if (pixels32[row + box.x0 - 1] !== expected || pixels32[row + box.x1] !== expected) return {kind: 'none'};
        }
    } else {
        const topRow = (box.y0 - 1) * width * 4;
        const botRow = box.y1 * width * 4;
        for (let x = box.x0 - 1; x <= box.x1; x += 1) {
            const to = topRow + x * 4;
            const bo = botRow + x * 4;
            if (
                pixels[to + 3] !== 255 || pixels[to] !== pR || pixels[to + 1] !== pG || pixels[to + 2] !== pB
                || pixels[bo + 3] !== 255 || pixels[bo] !== pR || pixels[bo + 1] !== pG || pixels[bo + 2] !== pB
            ) {
                return {kind: 'none'};
            }
        }
        for (let y = box.y0; y < box.y1; y += 1) {
            const lo = (y * width + box.x0 - 1) * 4;
            const ro = (y * width + box.x1) * 4;
            if (
                pixels[lo + 3] !== 255 || pixels[lo] !== pR || pixels[lo + 1] !== pG || pixels[lo + 2] !== pB
                || pixels[ro + 3] !== 255 || pixels[ro] !== pR || pixels[ro + 1] !== pG || pixels[ro + 2] !== pB
            ) {
                return {kind: 'none'};
            }
        }
    }

    const bw = box.x1 - box.x0;
    const bh = box.y1 - box.y0;
    const stepX = Math.max(1, Math.min(8, bw >> 4));
    const pLum = lumaRgb(pR, pG, pB);
    const probeRows = [
        box.y0 + Math.floor(bh * 0.2),
        box.y0 + Math.floor(bh * 0.5),
        box.y0 + Math.floor(bh * 0.8),
    ];
    let secondHits = 0;
    let totalSamples = 0;
    for (const py of probeRows) {
        const rowOff = py * width * 4;
        for (let x = box.x0; x < box.x1; x += stepX) {
            const o = rowOff + x * 4;
            if (pixels[o + 3] !== 255) return {kind: 'none'};
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            totalSamples += 1;
            const diff = maxRgbDelta(r, g, b, pR, pG, pB);
            if (diff >= 16 && Math.abs(lumaRgb(r, g, b) - pLum) <= 90) secondHits += 1;
        }
    }
    if (secondHits >= Math.max(4, Math.ceil(totalSamples * 0.08))) return {kind: 'interior-highlight'};
    return {kind: 'uniform', rgb: [pR, pG, pB]};
}

function estimateColumnsFastPacked(
    pixels32: Uint32Array,
    width: number,
    winX0: number,
    winW: number,
    sampleY0: number,
    sampleY1: number,
    inkIsDark: boolean,
    bgLumFloor: number,
    bgLumCeil: number,
    minColSamples: number,
    scratch: StrokeRepairScratch,
): {validCount: number; needDetail: boolean} {
    const colExtLum = scratch.colExtLum;
    const colStat = scratch.colStat;
    const colSeed = scratch.colSeed;
    const colDiffFlag = scratch.colDiffFlag;
    const colValid = scratch.colValid;
    const colFlat = scratch.colFlat;
    const colClassFlat = scratch.colClassFlat;
    const colNeedDetail = scratch.colNeedDetail;
    const halfSampleY = sampleY0 + ((sampleY1 - sampleY0) >> 1);

    colExtLum.fill(inkIsDark ? 0 : 255, 0, winW);
    colStat.fill(0, 0, winW * 4);
    colDiffFlag.fill(0, 0, winW);
    colValid.fill(0, 0, winW);
    colFlat.fill(0, 0, winW);
    colClassFlat.fill(0, 0, winW);
    colNeedDetail.fill(0, 0, winW);

    for (let gy = sampleY0; gy < sampleY1; gy += 1) {
        let p = gy * width + winX0;
        if (inkIsDark) {
            for (let lx = 0; lx < winW; lx += 1, p += 1) {
                const v = pixels32[p];
                const lum = (((v >>> R_SHIFT) & 255) * 77 + ((v >>> G_SHIFT) & 255) * 150 + ((v >>> B_SHIFT) & 255) * 29) >> 8;
                if (lum > colExtLum[lx]) colExtLum[lx] = lum;
            }
        } else {
            for (let lx = 0; lx < winW; lx += 1, p += 1) {
                const v = pixels32[p];
                const lum = (((v >>> R_SHIFT) & 255) * 77 + ((v >>> G_SHIFT) & 255) * 150 + ((v >>> B_SHIFT) & 255) * 29) >> 8;
                if (lum < colExtLum[lx]) colExtLum[lx] = lum;
            }
        }
    }

    if (inkIsDark) {
        for (let gy = sampleY0; gy < sampleY1; gy += 1) {
            let p = gy * width + winX0;
            const tbOff = gy < halfSampleY ? 2 : 3;
            for (let lx = 0; lx < winW; lx += 1, p += 1) {
                const extLum = colExtLum[lx];
                if (extLum < bgLumFloor) continue;
                const v = pixels32[p];
                const r = (v >>> R_SHIFT) & 255;
                const g = (v >>> G_SHIFT) & 255;
                const b = (v >>> B_SHIFT) & 255;
                const lum = (r * 77 + g * 150 + b * 29) >> 8;
                if (extLum - lum > 20) continue;
                const si = lx << 2;
                colStat[si] += (r << 16) | g;
                colStat[si + 1] += (b << 16) | ((v >>> A_SHIFT) & 255);
                colStat[si + tbOff] += (lum << 10) | 1;
                const flag = colDiffFlag[lx];
                if (flag === 0) {
                    colSeed[lx] = v;
                    colDiffFlag[lx] = 1;
                } else if (flag === 1) {
                    const seed = colSeed[lx];
                    const dr = r - ((seed >>> R_SHIFT) & 255);
                    const dg = g - ((seed >>> G_SHIFT) & 255);
                    const db = b - ((seed >>> B_SHIFT) & 255);
                    if (dr > 7 || dr < -7 || dg > 7 || dg < -7 || db > 7 || db < -7) colDiffFlag[lx] = 2;
                }
            }
        }
    } else {
        for (let gy = sampleY0; gy < sampleY1; gy += 1) {
            let p = gy * width + winX0;
            const tbOff = gy < halfSampleY ? 2 : 3;
            for (let lx = 0; lx < winW; lx += 1, p += 1) {
                const extLum = colExtLum[lx];
                if (extLum > bgLumCeil) continue;
                const v = pixels32[p];
                const r = (v >>> R_SHIFT) & 255;
                const g = (v >>> G_SHIFT) & 255;
                const b = (v >>> B_SHIFT) & 255;
                const lum = (r * 77 + g * 150 + b * 29) >> 8;
                if (lum - extLum > 20) continue;
                const si = lx << 2;
                colStat[si] += (r << 16) | g;
                colStat[si + 1] += (b << 16) | ((v >>> A_SHIFT) & 255);
                colStat[si + tbOff] += (lum << 10) | 1;
                const flag = colDiffFlag[lx];
                if (flag === 0) {
                    colSeed[lx] = v;
                    colDiffFlag[lx] = 1;
                } else if (flag === 1) {
                    const seed = colSeed[lx];
                    const dr = r - ((seed >>> R_SHIFT) & 255);
                    const dg = g - ((seed >>> G_SHIFT) & 255);
                    const db = b - ((seed >>> B_SHIFT) & 255);
                    if (dr > 7 || dr < -7 || dg > 7 || dg < -7 || db > 7 || db < -7) colDiffFlag[lx] = 2;
                }
            }
        }
    }

    let validCount = 0;
    let needDetail = false;
    for (let lx = 0; lx < winW; lx += 1) {
        const si = lx << 2;
        const topPack = colStat[si + 2];
        const botPack = colStat[si + 3];
        const topCnt = topPack & 0x3ff;
        const botCnt = botPack & 0x3ff;
        const cnt = topCnt + botCnt;
        if (cnt < minColSamples) continue;
        const rg = colStat[si];
        const ba = colStat[si + 1];
        scratch.colBgR[lx] = Math.round((rg >>> 16) / cnt);
        scratch.colBgG[lx] = Math.round((rg & 0xffff) / cnt);
        scratch.colBgB[lx] = Math.round((ba >>> 16) / cnt);
        scratch.colBgA[lx] = Math.round((ba & 0xffff) / cnt);
        colValid[lx] = 1;
        validCount += 1;
        const topLum = topPack >>> 10;
        const botLum = botPack >>> 10;
        const stableHalves = topCnt === 0 || botCnt === 0
            || Math.abs(topLum / topCnt - botLum / botCnt) <= 10;
        if (colDiffFlag[lx] !== 2) {
            colFlat[lx] = 1;
            if (stableHalves) colClassFlat[lx] = 1;
        } else {
            scratch.colCnt[lx] = cnt;
            scratch.colLumSum[lx] = topLum + botLum;
            colNeedDetail[lx] = stableHalves ? 2 : 1;
            needDetail = true;
        }
    }
    return {validCount, needDetail};
}

function estimateColumnsGeneral(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winW: number,
    sampleY0: number,
    sampleY1: number,
    inkIsDark: boolean,
    bgLumFloor: number,
    bgLumCeil: number,
    minColSamples: number,
    protection: AlphaProtection | undefined,
    scratch: StrokeRepairScratch,
): {validCount: number; needInlier: boolean} {
    const rowStride = width * 4;
    const halfSampleY = sampleY0 + ((sampleY1 - sampleY0) >> 1);
    const {
        colExtLum, colSR, colSG, colSB, colSA, colLumSum, colCnt,
        colMinR, colMaxR, colMinG, colMaxG, colMinB, colMaxB,
        colTopLumSum, colTopCnt, colBotLumSum, colBotCnt,
        colValid, colFlat, colClassFlat, colNeedDetail,
    } = scratch;

    colExtLum.fill(inkIsDark ? 0 : 255, 0, winW);
    colSR.fill(0, 0, winW);
    colSG.fill(0, 0, winW);
    colSB.fill(0, 0, winW);
    colSA.fill(0, 0, winW);
    colLumSum.fill(0, 0, winW);
    colCnt.fill(0, 0, winW);
    colMinR.fill(255, 0, winW);
    colMaxR.fill(0, 0, winW);
    colMinG.fill(255, 0, winW);
    colMaxG.fill(0, 0, winW);
    colMinB.fill(255, 0, winW);
    colMaxB.fill(0, 0, winW);
    colTopLumSum.fill(0, 0, winW);
    colTopCnt.fill(0, 0, winW);
    colBotLumSum.fill(0, 0, winW);
    colBotCnt.fill(0, 0, winW);
    colValid.fill(0, 0, winW);
    colFlat.fill(0, 0, winW);
    colClassFlat.fill(0, 0, winW);
    colNeedDetail.fill(0, 0, winW);

    for (let gy = sampleY0; gy < sampleY1; gy += 1) {
        let o = gy * rowStride + winX0 * 4;
        for (let lx = 0; lx < winW; lx += 1, o += 4) {
            if (protection && isAlphaProtected(protection, winX0 + lx, gy)) continue;
            const lum = lumaAt(pixels, o);
            const cur = colExtLum[lx];
            if (inkIsDark ? lum > cur : lum < cur) colExtLum[lx] = lum;
        }
    }

    for (let gy = sampleY0; gy < sampleY1; gy += 1) {
        const isTop = gy < halfSampleY;
        let o = gy * rowStride + winX0 * 4;
        for (let lx = 0; lx < winW; lx += 1, o += 4) {
            const extLum = colExtLum[lx];
            if (extLum < bgLumFloor || extLum > bgLumCeil) continue;
            if (protection && isAlphaProtected(protection, winX0 + lx, gy)) continue;
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            const lum = lumaRgb(r, g, b);
            if (inkIsDark ? extLum - lum > 20 : lum - extLum > 20) continue;
            colSR[lx] += r;
            colSG[lx] += g;
            colSB[lx] += b;
            colSA[lx] += pixels[o + 3];
            colLumSum[lx] += lum;
            colCnt[lx] += 1;
            if (r < colMinR[lx]) colMinR[lx] = r;
            if (r > colMaxR[lx]) colMaxR[lx] = r;
            if (g < colMinG[lx]) colMinG[lx] = g;
            if (g > colMaxG[lx]) colMaxG[lx] = g;
            if (b < colMinB[lx]) colMinB[lx] = b;
            if (b > colMaxB[lx]) colMaxB[lx] = b;
            if (isTop) { colTopLumSum[lx] += lum; colTopCnt[lx] += 1; }
            else { colBotLumSum[lx] += lum; colBotCnt[lx] += 1; }
        }
    }

    let validCount = 0;
    let needInlier = false;
    for (let lx = 0; lx < winW; lx += 1) {
        const cnt = colCnt[lx];
        if (cnt < minColSamples) continue;
        scratch.colBgR[lx] = Math.round(colSR[lx] / cnt);
        scratch.colBgG[lx] = Math.round(colSG[lx] / cnt);
        scratch.colBgB[lx] = Math.round(colSB[lx] / cnt);
        scratch.colBgA[lx] = Math.round(colSA[lx] / cnt);
        colValid[lx] = 1;
        validCount += 1;
        const topCnt = colTopCnt[lx];
        const botCnt = colBotCnt[lx];
        const stableHalves = topCnt === 0 || botCnt === 0
            || Math.abs(colTopLumSum[lx] / topCnt - colBotLumSum[lx] / botCnt) <= 10;
        if (Math.max(colMaxR[lx] - colMinR[lx], colMaxG[lx] - colMinG[lx], colMaxB[lx] - colMinB[lx]) <= 14) {
            colFlat[lx] = 1;
            if (stableHalves) colClassFlat[lx] = 1;
        } else if (stableHalves) {
            colNeedDetail[lx] = 2;
            needInlier = true;
        }
    }
    return {validCount, needInlier};
}

function finalizeColumnDetail(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    winX0: number,
    winW: number,
    sampleY0: number,
    sampleY1: number,
    inkIsDark: boolean,
    protection: AlphaProtection | undefined,
    computeSpread: boolean,
    scratch: StrokeRepairScratch,
): void {
    const rowStride = width * 4;
    const {
        colNeedDetail, colExtLum, colCnt, colLumSum, colInliers,
        colMinR, colMaxR, colMinG, colMaxG, colMinB, colMaxB,
    } = scratch;

    if (computeSpread) {
        colMinR.fill(255, 0, winW);
        colMaxR.fill(0, 0, winW);
        colMinG.fill(255, 0, winW);
        colMaxG.fill(0, 0, winW);
        colMinB.fill(255, 0, winW);
        colMaxB.fill(0, 0, winW);
    }
    colInliers.fill(0, 0, winW);

    for (let gy = sampleY0; gy < sampleY1; gy += 1) {
        let p = gy * width + winX0;
        let o = gy * rowStride + winX0 * 4;
        for (let lx = 0; lx < winW; lx += 1, p += 1, o += 4) {
            const flag = colNeedDetail[lx];
            if (flag === 0) continue;
            if (protection && isAlphaProtected(protection, winX0 + lx, gy)) continue;
            let r: number;
            let g: number;
            let b: number;
            if (pixels32) {
                const v = pixels32[p];
                r = (v >>> R_SHIFT) & 255;
                g = (v >>> G_SHIFT) & 255;
                b = (v >>> B_SHIFT) & 255;
            } else {
                r = pixels[o];
                g = pixels[o + 1];
                b = pixels[o + 2];
            }
            const lum = lumaRgb(r, g, b);
            const extLum = colExtLum[lx];
            if (inkIsDark ? extLum - lum > 20 : lum - extLum > 20) continue;
            if (computeSpread) {
                if (r < colMinR[lx]) colMinR[lx] = r;
                if (r > colMaxR[lx]) colMaxR[lx] = r;
                if (g < colMinG[lx]) colMinG[lx] = g;
                if (g > colMaxG[lx]) colMaxG[lx] = g;
                if (b < colMinB[lx]) colMinB[lx] = b;
                if (b > colMaxB[lx]) colMaxB[lx] = b;
            }
            if (flag === 2 && Math.abs(lum * colCnt[lx] - colLumSum[lx]) <= 8 * colCnt[lx]) colInliers[lx] += 1;
        }
    }

    for (let lx = 0; lx < winW; lx += 1) {
        const flag = colNeedDetail[lx];
        if (flag === 0) continue;
        if (computeSpread && Math.max(colMaxR[lx] - colMinR[lx], colMaxG[lx] - colMinG[lx], colMaxB[lx] - colMinB[lx]) <= 14) {
            scratch.colFlat[lx] = 1;
            if (flag === 2) scratch.colClassFlat[lx] = 1;
            continue;
        }
        if (flag === 2 && colInliers[lx] >= Math.ceil(colCnt[lx] * 0.75)) scratch.colClassFlat[lx] = 1;
    }
}

function rescueInvalidColumns(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winW: number,
    boxY0: number,
    boxY1: number,
    inkIsDark: boolean,
    bgLumFloor: number,
    bgLumCeil: number,
    minColSamples: number,
    protection: AlphaProtection | undefined,
    scratch: StrokeRepairScratch,
): number {
    const colValid = scratch.colValid;
    const colExtLum = scratch.colExtLum;
    const rowStride = width * 4;
    const halfY = boxY0 + ((boxY1 - boxY0) >> 1);
    let rescued = 0;

    for (let lx = 0; lx < winW; lx += 1) {
        if (colValid[lx]) continue;
        const origExt = colExtLum[lx];
        if (origExt < bgLumFloor || origExt > bgLumCeil) continue;
        const gx = winX0 + lx;
        let altExt = inkIsDark ? 0 : 255;
        for (let gy = boxY0; gy < boxY1; gy += 1) {
            if (protection && isAlphaProtected(protection, gx, gy)) continue;
            const lum = lumaAt(pixels, gy * rowStride + gx * 4);
            if (inkIsDark ? origExt - lum <= 20 : lum - origExt <= 20) continue;
            if (inkIsDark ? lum > altExt : lum < altExt) altExt = lum;
        }
        if (altExt < bgLumFloor || altExt > bgLumCeil) continue;
        let sR = 0, sG = 0, sB = 0, sA = 0, cnt = 0;
        let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
        let topLum = 0, topCnt = 0, botLum = 0, botCnt = 0;
        for (let gy = boxY0; gy < boxY1; gy += 1) {
            if (protection && isAlphaProtected(protection, gx, gy)) continue;
            const o = gy * rowStride + gx * 4;
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            const lum = lumaRgb(r, g, b);
            if (inkIsDark ? (origExt - lum <= 20 || altExt - lum > 20) : (lum - origExt <= 20 || lum - altExt > 20)) continue;
            sR += r; sG += g; sB += b; sA += pixels[o + 3]; cnt += 1;
            if (r < minR) minR = r;
            if (r > maxR) maxR = r;
            if (g < minG) minG = g;
            if (g > maxG) maxG = g;
            if (b < minB) minB = b;
            if (b > maxB) maxB = b;
            if (gy < halfY) { topLum += lum; topCnt += 1; }
            else { botLum += lum; botCnt += 1; }
        }
        if (cnt < minColSamples) continue;
        const rMean = Math.round(sR / cnt);
        const gMean = Math.round(sG / cnt);
        const bMean = Math.round(sB / cnt);
        const chroma = Math.max(rMean, gMean, bMean) - Math.min(rMean, gMean, bMean);
        if (chroma < 20 && Math.abs(altExt - origExt) > 40) continue;
        scratch.colBgR[lx] = rMean;
        scratch.colBgG[lx] = gMean;
        scratch.colBgB[lx] = bMean;
        scratch.colBgA[lx] = Math.round(sA / cnt);
        colValid[lx] = 1;
        rescued += 1;
        const stableHalves = topCnt === 0 || botCnt === 0
            || Math.abs(topLum / topCnt - botLum / botCnt) <= 10;
        if (Math.max(maxR - minR, maxG - minG, maxB - minB) <= 14) {
            scratch.colFlat[lx] = 1;
            if (stableHalves) scratch.colClassFlat[lx] = 1;
        } else if (stableHalves) {
            scratch.colClassFlat[lx] = 1;
        }
    }
    return rescued;
}

function mergeCompatibleSegments(segments: readonly HighlightColorSegment[]): HighlightColorSegment[] {
    const out: HighlightColorSegment[] = [];
    for (const seg of segments) {
        const prev = out[out.length - 1];
        if (prev && colorsCompatible(seg.rgb[0], seg.rgb[1], seg.rgb[2], prev.rgb[0], prev.rgb[1], prev.rgb[2])) {
            out[out.length - 1] = {x0: prev.x0, x1: seg.x1, rgb: prev.rgb};
        } else {
            out.push(seg);
        }
    }
    return out;
}

function selectDominantRgb(segments: readonly HighlightColorSegment[]): ImageRgb {
    let bestRgb = segments[0].rgb;
    let bestWeight = -1;
    for (let i = 0; i < segments.length; i += 1) {
        const candidate = segments[i].rgb;
        let weight = 0;
        for (let j = 0; j < segments.length; j += 1) {
            const seg = segments[j];
            if (colorsCompatible(seg.rgb[0], seg.rgb[1], seg.rgb[2], candidate[0], candidate[1], candidate[2])) {
                weight += seg.x1 - seg.x0;
            }
        }
        if (weight > bestWeight) {
            bestWeight = weight;
            bestRgb = candidate;
        }
    }
    return bestRgb;
}

function classifyBoxBackground(
    box: ImageBox,
    bLx0: number,
    bLx1: number,
    colBgR: Uint8Array,
    colBgG: Uint8Array,
    colBgB: Uint8Array,
    colFlat: Uint8Array,
    inkIsDark: boolean,
): {
    classification: RegionBackgroundClassification;
    vectorRects: VectorEraseRect[];
    highlightSpans: HighlightEraseSpan[];
} {
    const bw = box.x1 - box.x0;
    const bh = box.y1 - box.y0;
    let flatCount = 0;
    for (let lx = bLx0; lx < bLx1; lx += 1) {
        if (colFlat[lx]) flatCount += 1;
    }
    if (flatCount < bw * 0.85) {
        return {classification: {box, kind: 'textured'}, vectorRects: [], highlightSpans: []};
    }

    const rawRuns: Array<{x0: number; x1: number; sR: number; sG: number; sB: number; count: number; r0: number; g0: number; b0: number}> = [];
    for (let i = 0; i < bw; i += 1) {
        const lx = bLx0 + i;
        const r = colBgR[lx];
        const g = colBgG[lx];
        const b = colBgB[lx];
        const last = rawRuns[rawRuns.length - 1];
        if (last && colorsCompatible(r, g, b, last.r0, last.g0, last.b0)) {
            last.x1 = box.x0 + i + 1;
            last.sR += r;
            last.sG += g;
            last.sB += b;
            last.count += 1;
        } else {
            rawRuns.push({x0: box.x0 + i, x1: box.x0 + i + 1, sR: r, sG: g, sB: b, count: 1, r0: r, g0: g, b0: b});
        }
    }

    let merged: HighlightColorSegment[] = [];
    for (const run of rawRuns) {
        const rgb: ImageRgb = [Math.round(run.sR / run.count), Math.round(run.sG / run.count), Math.round(run.sB / run.count)];
        const prev = merged[merged.length - 1];
        if (run.count < 3 && prev) {
            merged[merged.length - 1] = {x0: prev.x0, x1: run.x1, rgb: prev.rgb};
            continue;
        }
        if (prev && colorsCompatible(rgb[0], rgb[1], rgb[2], prev.rgb[0], prev.rgb[1], prev.rgb[2])) {
            merged[merged.length - 1] = {x0: prev.x0, x1: run.x1, rgb: prev.rgb};
        } else {
            merged.push({x0: run.x0, x1: run.x1, rgb});
        }
    }
    if (merged.length > 1 && merged[0].x1 - merged[0].x0 < 3) {
        merged[1] = {x0: merged[0].x0, x1: merged[1].x1, rgb: merged[1].rgb};
        merged.shift();
    }

    if (merged.length > 1) {
        const fringeMaxWidth = Math.max(18, Math.round(bh * 0.9));
        const filtered: HighlightColorSegment[] = [];
        let pendingLeftWidth = 0;
        const matchesAdj = (seg: HighlightColorSegment, adj: HighlightColorSegment | undefined): boolean => {
            if (!adj || adj.x1 - adj.x0 <= seg.x1 - seg.x0) return false;
            if (!sameChromaticFamily(seg.rgb[0], seg.rgb[1], seg.rgb[2], adj.rgb[0], adj.rgb[1], adj.rgb[2])) return false;
            const segLum = lumaRgb(seg.rgb[0], seg.rgb[1], seg.rgb[2]);
            const adjLum = lumaRgb(adj.rgb[0], adj.rgb[1], adj.rgb[2]);
            return inkIsDark ? segLum < adjLum : segLum > adjLum;
        };
        for (let i = 0; i < merged.length; i += 1) {
            const seg = merged[i];
            const segW = seg.x1 - seg.x0;
            const prev = filtered[filtered.length - 1];
            const isFringe = segW < fringeMaxWidth && (matchesAdj(seg, prev) || matchesAdj(seg, merged[i + 1]));
            if (isFringe) {
                if (prev) filtered[filtered.length - 1] = {x0: prev.x0, x1: seg.x1, rgb: prev.rgb};
                else pendingLeftWidth += segW;
                continue;
            }
            filtered.push(pendingLeftWidth > 0 ? {x0: seg.x0 - pendingLeftWidth, x1: seg.x1, rgb: seg.rgb} : seg);
            pendingLeftWidth = 0;
        }
        merged = mergeCompatibleSegments(filtered);
    }

    if (merged.length === 1) {
        const rgb = merged[0].rgb;
        return {
            classification: {box, kind: 'solid', rgb},
            vectorRects: [{x: box.x0, y: box.y0, width: bw, height: bh, fill: rgb}],
            highlightSpans: [],
        };
    }
    if (merged.length > 6) {
        return {classification: {box, kind: 'textured'}, vectorRects: [], highlightSpans: []};
    }

    const primaryRgb = selectDominantRgb(merged);
    const vectorRects: VectorEraseRect[] = [];
    const highlightSpans: HighlightEraseSpan[] = [];
    for (const seg of merged) {
        if (maxRgbDelta(seg.rgb[0], seg.rgb[1], seg.rgb[2], primaryRgb[0], primaryRgb[1], primaryRgb[2]) >= 15) {
            highlightSpans.push({x: seg.x0, y: box.y0, width: seg.x1 - seg.x0, height: bh, background: primaryRgb, highlight: seg.rgb});
        } else {
            vectorRects.push({x: seg.x0, y: box.y0, width: seg.x1 - seg.x0, height: bh, fill: primaryRgb});
        }
    }
    return {classification: {box, kind: 'highlight-segments', segments: merged}, vectorRects, highlightSpans};
}

function spanCoversBox(box: ImageBox, vectorRects: readonly VectorEraseRect[], highlightSpans: readonly HighlightEraseSpan[]): boolean {
    let covered = 0;
    for (const rect of vectorRects) covered += rect.width;
    for (const span of highlightSpans) covered += span.width;
    return covered >= box.x1 - box.x0;
}

function inspectStrip(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    height: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    fill: ImageRgb,
    expectedU32: number,
    protection: AlphaProtection | undefined,
): 'flat' | 'halo' | 'blocked' {
    let nonFlat = 0;
    if (pixels32 && !protection) {
        for (let y = y0; y < y1; y += 1) {
            let p = y * width + x0;
            for (let x = x0; x < x1; x += 1, p += 1) {
                const v = pixels32[p];
                if (v === expectedU32) continue;
                if (((v >>> A_SHIFT) & 255) !== 255) return 'blocked';
                if (maxRgbDelta((v >>> R_SHIFT) & 255, (v >>> G_SHIFT) & 255, (v >>> B_SHIFT) & 255, fill[0], fill[1], fill[2]) > 14) {
                    nonFlat += 1;
                }
            }
        }
    } else {
        for (let y = y0; y < y1; y += 1) {
            const row = y * width;
            for (let x = x0; x < x1; x += 1) {
                if (protection && isAlphaProtected(protection, x, y)) return 'blocked';
                const o = (row + x) * 4;
                if (pixels[o + 3] !== 255) return 'blocked';
                if (maxRgbDelta(pixels[o], pixels[o + 1], pixels[o + 2], fill[0], fill[1], fill[2]) > 14) {
                    nonFlat += 1;
                }
            }
        }
    }
    if (nonFlat === 0) return 'flat';
    const isNonFlat = (x: number, y: number): boolean => {
        if (protection && isAlphaProtected(protection, x, y)) return true;
        const o = (y * width + x) * 4;
        return pixels[o + 3] !== 255
            || maxRgbDelta(pixels[o], pixels[o + 1], pixels[o + 2], fill[0], fill[1], fill[2]) > 14;
    };
    if (x1 - x0 === 1) {
        if ((y0 > 0 && isNonFlat(x0, y0 - 1)) || (y1 < height && isNonFlat(x0, y1))) return 'blocked';
        return 'halo';
    }
    const len = x1 - x0;
    if ((x0 > 0 && isNonFlat(x0 - 1, y0)) || (x1 < width && isNonFlat(x1, y0)) || nonFlat > Math.max(4, Math.floor(len * 0.55))) {
        return 'blocked';
    }
    return 'halo';
}

function probeSafePad(maxDist: number, checkStrip: (d: number) => 'flat' | 'halo' | 'blocked'): number {
    let safe = 0;
    for (let d = 1; d <= maxDist; d += 1) {
        const state = checkStrip(d);
        if (state === 'blocked') break;
        if (state === 'flat') safe = d;
    }
    return safe;
}

function padVectorEraseRect(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    height: number,
    rect: VectorEraseRect,
    sourceBox: ImageBox,
    neighborBoxes: readonly ImageBox[],
    neighborPrefixMaxY1: Int32Array,
    protection: AlphaProtection | undefined,
    clampLeftToRect: boolean,
    clampRightToRect: boolean,
): VectorEraseRect {
    const rx0 = rect.x;
    const ry0 = rect.y;
    const rx1 = rect.x + rect.width;
    const ry1 = rect.y + rect.height;

    let minX = clampLeftToRect ? rx0 : Math.max(0, rx0 - MAX_VECTOR_PAD);
    let maxX = clampRightToRect ? rx1 : Math.min(width, rx1 + MAX_VECTOR_PAD);
    let minY = Math.max(0, ry0 - MAX_VECTOR_PAD);
    let maxY = Math.min(height, ry1 + MAX_VECTOR_PAD);

    let lo = 0;
    let hi = neighborBoxes.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (neighborPrefixMaxY1[mid] <= minY) lo = mid + 1;
        else hi = mid;
    }
    for (let i = lo; i < neighborBoxes.length; i += 1) {
        const nb = neighborBoxes[i];
        if (nb.y0 >= maxY) break;
        if (nb.x0 === sourceBox.x0 && nb.y0 === sourceBox.y0 && nb.x1 === sourceBox.x1 && nb.y1 === sourceBox.y1) continue;
        if (nb.y1 > ry0 && nb.y0 < ry1) {
            if (nb.x1 <= rx0 && nb.x1 > minX) minX = nb.x1;
            if (nb.x0 >= rx1 && nb.x0 < maxX) maxX = nb.x0;
        }
        if (nb.x1 > rx0 && nb.x0 < rx1) {
            if (nb.y1 <= ry0 && nb.y1 > minY) minY = nb.y1;
            if (nb.y0 >= ry1 && nb.y0 < maxY) maxY = nb.y0;
        }
    }

    const padProt = regionTouchesAlphaProtection(protection, [{x0: minX, y0: minY, x1: maxX, y1: maxY}], 1)
        ? protection
        : undefined;
    const fill = rect.fill;
    const expected = packRgba(fill[0], fill[1], fill[2], 255);
    const padL = probeSafePad(rx0 - minX, d => inspectStrip(pixels, pixels32, width, height, rx0 - d, ry0, rx0 - d + 1, ry1, fill, expected, padProt));
    const padR = probeSafePad(maxX - rx1, d => inspectStrip(pixels, pixels32, width, height, rx1 + d - 1, ry0, rx1 + d, ry1, fill, expected, padProt));
    const fx0 = rx0 - padL;
    const fx1 = rx1 + padR;
    const padT = probeSafePad(ry0 - minY, d => inspectStrip(pixels, pixels32, width, height, fx0, ry0 - d, fx1, ry0 - d + 1, fill, expected, padProt));
    const padB = probeSafePad(maxY - ry1, d => inspectStrip(pixels, pixels32, width, height, fx0, ry1 + d - 1, fx1, ry1 + d, fill, expected, padProt));
    const fy0 = ry0 - padT;
    const fy1 = ry1 + padB;

    let outFill = fill;
    if (padL > 0 || padR > 0 || padT > 0 || padB > 0) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let cnt = 0;
        const addPx = (x: number, y: number): void => {
            const o = (y * width + x) * 4;
            sr += pixels[o];
            sg += pixels[o + 1];
            sb += pixels[o + 2];
            cnt += 1;
        };
        if (padL > 0) {
            for (let y = ry0; y < ry1; y += 1) addPx(fx0, y);
        }
        if (padR > 0) {
            for (let y = ry0; y < ry1; y += 1) addPx(fx1 - 1, y);
        }
        if (padT > 0) {
            for (let x = fx0; x < fx1; x += 1) addPx(x, fy0);
        }
        if (padB > 0) {
            for (let x = fx0; x < fx1; x += 1) addPx(x, fy1 - 1);
        }
        const mr = Math.round(sr / cnt);
        const mg = Math.round(sg / cnt);
        const mb = Math.round(sb / cnt);
        if (maxRgbDelta(mr, mg, mb, fill[0], fill[1], fill[2]) <= 12) {
            outFill = [mr, mg, mb];
        }
    }

    return {x: fx0, y: fy0, width: fx1 - fx0, height: fy1 - fy0, fill: outFill};
}

function buildMaskStage4(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    height: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    bLx0: number,
    bLy0: number,
    bLx1: number,
    bLy1: number,
    mask: Uint8Array,
    region: StrokeRepairRegion,
    canReuseStrokeMask: boolean,
    isTextured: boolean,
    inkIsDark: boolean,
    anyRuledRow: boolean,
    hasMaskProtection: boolean,
    scratch: StrokeRepairScratch,
): {boxInk: number; qTail: number; reused: boolean} {
    const rowStride = width * 4;
    const seedQueue = scratch.seedQueue;
    let qTail = 0;
    let boxInk = 0;

    if (canReuseStrokeMask && !isTextured) {
        const mBox = clampIntBox(region.strokeMaskBox!, width, height);
        const sMask = region.strokeMask!;
        if (mBox) {
            const mw = mBox.x1 - mBox.x0;
            const mh = mBox.y1 - mBox.y0;
            if (sMask.length === mw * mh) {
                const maxAllowedInk = Math.floor(sMask.length * MAX_STROKE_MASK_DENSITY);
                let mInk = 0;
                let exceeded = false;
                for (let sy = 0; sy < mh; sy += 1) {
                    const ly = mBox.y0 + sy - winY0;
                    if (ly < 0 || ly >= winH) continue;
                    const sRow = sy * mw;
                    const mRow = ly * winW;
                    const onEdgeY = ly === bLy0 || ly === bLy1 - 1;
                    for (let sx = 0; sx < mw; sx += 1) {
                        if (sMask[sRow + sx] === 0) continue;
                        const lx = mBox.x0 + sx - winX0;
                        if (lx < 0 || lx >= winW) continue;
                        const idx = mRow + lx;
                        if (mask[idx] === MASK_PROTECTED) continue;
                        mInk += 1;
                        if (mInk > maxAllowedInk) { exceeded = true; break; }
                        mask[idx] = MASK_STROKE;
                        if (
                            lx >= bLx0 && lx < bLx1 && ly >= bLy0 && ly < bLy1
                            && (onEdgeY || lx === bLx0 || lx === bLx1 - 1)
                        ) {
                            seedQueue[qTail++] = (ly << 16) | lx;
                        }
                    }
                    if (exceeded) break;
                }
                if (!exceeded) return {boxInk: mInk, qTail, reused: true};
                for (let sy = 0; sy < mh; sy += 1) {
                    const ly = mBox.y0 + sy - winY0;
                    if (ly < 0 || ly >= winH) continue;
                    const mRow = ly * winW;
                    for (let sx = 0; sx < mw; sx += 1) {
                        const lx = mBox.x0 + sx - winX0;
                        if (lx >= 0 && lx < winW && mask[mRow + lx] === MASK_STROKE) mask[mRow + lx] = MASK_BG;
                    }
                }
                qTail = 0;
            }
        }
    }

    const {colBgR, colBgG, colBgB, colBgLum, ruledRow, ruledR, ruledG, ruledB} = scratch;
    if (pixels32 && !hasMaskProtection && !anyRuledRow) {
        const basePx = winY0 * width + winX0;
        for (let ly = bLy0; ly < bLy1; ly += 1) {
            const mRow = ly * winW;
            const pxRow = basePx + ly * width;
            const onEdgeY = ly === bLy0 || ly === bLy1 - 1;
            for (let lx = bLx0; lx < bLx1; lx += 1) {
                const v = pixels32[pxRow + lx];
                const r = (v >>> R_SHIFT) & 255;
                const g = (v >>> G_SHIFT) & 255;
                const b = (v >>> B_SHIFT) & 255;
                if (maxRgbDelta(r, g, b, colBgR[lx], colBgG[lx], colBgB[lx]) < 22) continue;
                const lum = lumaRgb(r, g, b);
                if (inkIsDark ? lum > colBgLum[lx] - 10 : lum < colBgLum[lx] + 10) continue;
                mask[mRow + lx] = MASK_STROKE;
                boxInk += 1;
                if (onEdgeY || lx === bLx0 || lx === bLx1 - 1) seedQueue[qTail++] = (ly << 16) | lx;
            }
        }
    } else {
        for (let ly = bLy0; ly < bLy1; ly += 1) {
            const mRow = ly * winW;
            const pRow = (winY0 + ly) * rowStride;
            const onEdgeY = ly === bLy0 || ly === bLy1 - 1;
            const isRule = anyRuledRow && ruledRow[ly] === 1;
            const rr = ruledR[ly], rg = ruledG[ly], rb = ruledB[ly];
            for (let lx = bLx0; lx < bLx1; lx += 1) {
                const idx = mRow + lx;
                if (mask[idx] === MASK_PROTECTED) continue;
                const o = pRow + (winX0 + lx) * 4;
                const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
                if (isRule && maxRgbDelta(r, g, b, rr, rg, rb) <= 20) continue;
                if (maxRgbDelta(r, g, b, colBgR[lx], colBgG[lx], colBgB[lx]) < 22) continue;
                const lum = lumaRgb(r, g, b);
                if (inkIsDark ? lum > colBgLum[lx] - 10 : lum < colBgLum[lx] + 10) continue;
                mask[idx] = MASK_STROKE;
                boxInk += 1;
                if (onEdgeY || lx === bLx0 || lx === bLx1 - 1) seedQueue[qTail++] = (ly << 16) | lx;
            }
        }
    }
    return {boxInk, qTail, reused: false};
}

function traceDescendersStage5(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    winY1: number,
    bLx0: number,
    bLy0: number,
    bLx1: number,
    bLy1: number,
    mask: Uint8Array,
    qTail: number,
    inkIsDark: boolean,
    scratch: StrokeRepairScratch,
): {erased: number; minMaskY: number; maxMaskY: number; minDirtyX: number; maxDirtyX: number} {
    const outerBgLum = scratch.outerBgLum;
    for (let lx = 0; lx < winW; lx += 1) {
        const gx = winX0 + lx;
        const lTop = lumaAt(pixels, (winY0 * width + gx) * 4);
        const lBot = lumaAt(pixels, ((winY1 - 1) * width + gx) * 4);
        outerBgLum[lx] = inkIsDark ? Math.max(lTop, lBot) : Math.min(lTop, lBot);
    }
    scratch.extGen += 1;
    const gen = scratch.extGen;
    const extVisited = scratch.extVisited;
    const compBuf = scratch.compBuf;
    const seedQueue = scratch.seedQueue;
    const colBgLum = scratch.colBgLum;
    let erased = 0;
    let minMaskY = bLy0;
    let maxMaskY = bLy1 - 1;
    let minDirtyX = bLx0;
    let maxDirtyX = bLx1 - 1;

    for (let s = 0; s < qTail; s += 1) {
        const packed = seedQueue[s];
        const sly = packed >>> 16;
        const slx = packed & 0xffff;
        for (let dy = -1; dy <= 1; dy += 1) {
            const nly = sly + dy;
            if (nly < 0 || nly >= winH) continue;
            for (let dx = -1; dx <= 1; dx += 1) {
                const nlx = slx + dx;
                if (nlx < 0 || nlx >= winW || (nlx >= bLx0 && nlx < bLx1 && nly >= bLy0 && nly < bLy1)) continue;
                const nIdx = nly * winW + nlx;
                if (mask[nIdx] !== MASK_BG || extVisited[nIdx] === gen) continue;
                const lum = lumaAt(pixels, ((winY0 + nly) * width + winX0 + nlx) * 4);
                const ref = inkIsDark ? Math.min(colBgLum[nlx], outerBgLum[nlx]) : Math.max(colBgLum[nlx], outerBgLum[nlx]);
                if (inkIsDark ? ref - lum < 32 : lum - ref < 32) continue;

                let cH = 0, cT = 0, ok = true;
                extVisited[nIdx] = gen;
                compBuf[cT++] = (nly << 16) | nlx;
                while (cH < cT) {
                    const cur = compBuf[cH++];
                    const cly = cur >>> 16;
                    const clx = cur & 0xffff;
                    if (clx === 0 || clx === winW - 1 || cly === 0 || cly === winH - 1) { ok = false; break; }
                    for (let ddy = -1; ddy <= 1; ddy += 1) {
                        const yy = cly + ddy;
                        for (let ddx = -1; ddx <= 1; ddx += 1) {
                            if (ddx === 0 && ddy === 0) continue;
                            const xx = clx + ddx;
                            if (xx >= bLx0 && xx < bLx1 && yy >= bLy0 && yy < bLy1) continue;
                            const ni = yy * winW + xx;
                            if (mask[ni] !== MASK_BG || extVisited[ni] === gen) continue;
                            const nlum = lumaAt(pixels, ((winY0 + yy) * width + winX0 + xx) * 4);
                            const nRef = inkIsDark ? Math.min(colBgLum[xx], outerBgLum[xx]) : Math.max(colBgLum[xx], outerBgLum[xx]);
                            if (inkIsDark ? nRef - nlum < 24 : nlum - nRef < 24) continue;
                            extVisited[ni] = gen;
                            if (cT >= 220) { ok = false; break; }
                            compBuf[cT++] = (yy << 16) | xx;
                        }
                        if (!ok) break;
                    }
                    if (!ok) break;
                }
                if (ok) {
                    for (let k = 0; k < cT; k += 1) {
                        const cp = compBuf[k];
                        const cy = cp >>> 16;
                        const cx = cp & 0xffff;
                        mask[cy * winW + cx] = MASK_STROKE;
                        if (cy < minMaskY) minMaskY = cy;
                        if (cy > maxMaskY) maxMaskY = cy;
                        if (cx < minDirtyX) minDirtyX = cx;
                        if (cx > maxDirtyX) maxDirtyX = cx;
                        erased += 1;
                    }
                }
            }
        }
    }
    return {erased, minMaskY, maxMaskY, minDirtyX, maxDirtyX};
}

function fillHRow(mask: Uint8Array, rowY: number, winW: number, winH: number, out: Uint8Array): void {
    out.fill(0, 0, winW);
    if (rowY <= 0 || rowY >= winH - 1) return;
    const mRow = rowY * winW;
    for (let lx = 1; lx < winW - 1; lx += 1) {
        if (mask[mRow + lx] === MASK_STROKE) { out[lx - 1] = 1; out[lx] = 1; out[lx + 1] = 1; }
    }
}

function dilateStage6a(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    minMaskY: number,
    maxMaskY: number,
    minDirtyXIn: number,
    maxDirtyXIn: number,
    mask: Uint8Array,
    anyRuledRow: boolean,
    scratch: StrokeRepairScratch,
): {fTail: number; dY0: number; dY1: number; minDirtyX: number; maxDirtyX: number} {
    const rowStride = width * 4;
    const dY0 = Math.max(0, minMaskY - 1);
    const dY1 = Math.min(winH, maxMaskY + 2);
    let {hPrev, hCur, hNext} = scratch;
    const {ruledRow, ruledR, ruledG, ruledB} = scratch;
    const frontier = scratch.queue;
    let fTail = 0;
    let minDirtyX = minDirtyXIn;
    let maxDirtyX = maxDirtyXIn;

    fillHRow(mask, dY0 - 1, winW, winH, hPrev);
    fillHRow(mask, dY0, winW, winH, hCur);
    for (let ly = dY0; ly < dY1; ly += 1) {
        fillHRow(mask, ly + 1, winW, winH, hNext);
        const mRow = ly * winW;
        if (anyRuledRow && ruledRow[ly] === 1) {
            const pRow = (winY0 + ly) * rowStride;
            const rr = ruledR[ly], rg = ruledG[ly], rb = ruledB[ly];
            for (let lx = 0; lx < winW; lx += 1) {
                if ((hPrev[lx] | hCur[lx] | hNext[lx]) === 0) continue;
                const idx = mRow + lx;
                if (mask[idx] !== MASK_BG) continue;
                const o = pRow + (winX0 + lx) * 4;
                if (maxRgbDelta(pixels[o], pixels[o + 1], pixels[o + 2], rr, rg, rb) <= 20) continue;
                mask[idx] = MASK_DILATE1;
                frontier[fTail++] = (ly << 16) | lx;
                if (lx < minDirtyX) minDirtyX = lx;
                if (lx > maxDirtyX) maxDirtyX = lx;
            }
        } else {
            for (let lx = 0; lx < winW; lx += 1) {
                if ((hPrev[lx] | hCur[lx] | hNext[lx]) === 0) continue;
                const idx = mRow + lx;
                if (mask[idx] !== MASK_BG) continue;
                mask[idx] = MASK_DILATE1;
                frontier[fTail++] = (ly << 16) | lx;
                if (lx < minDirtyX) minDirtyX = lx;
                if (lx > maxDirtyX) maxDirtyX = lx;
            }
        }
        const tmp = hPrev; hPrev = hCur; hCur = hNext; hNext = tmp;
    }
    return {fTail, dY0, dY1, minDirtyX, maxDirtyX};
}

function tryDilate2Px(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    basePx: number,
    baseOff: number,
    rowStride: number,
    nlx: number,
    nly: number,
    ni: number,
    mask: Uint8Array,
    anyRuledRow: boolean,
    scratch: StrokeRepairScratch,
): boolean {
    if (mask[ni] !== MASK_BG) return false;
    let r: number, g: number, b: number;
    if (pixels32) {
        const v = pixels32[basePx + nly * width + nlx];
        r = (v >>> R_SHIFT) & 255;
        g = (v >>> G_SHIFT) & 255;
        b = (v >>> B_SHIFT) & 255;
    } else {
        const o = baseOff + nly * rowStride + nlx * 4;
        r = pixels[o]; g = pixels[o + 1]; b = pixels[o + 2];
    }
    if (anyRuledRow && scratch.ruledRow[nly] === 1 && maxRgbDelta(r, g, b, scratch.ruledR[nly], scratch.ruledG[nly], scratch.ruledB[nly]) <= 20) {
        return false;
    }
    if (maxRgbDelta(r, g, b, scratch.colBgR[nlx], scratch.colBgG[nlx], scratch.colBgB[nlx]) < 8) return false;
    mask[ni] = MASK_DILATE2;
    return true;
}

function dilateFrontierStage6b(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    fTail: number,
    minDirtyXIn: number,
    maxDirtyXIn: number,
    mask: Uint8Array,
    anyRuledRow: boolean,
    scratch: StrokeRepairScratch,
): {minDirtyX: number; maxDirtyX: number} {
    const rowStride = width * 4;
    const baseOff = (winY0 * width + winX0) * 4;
    const basePx = winY0 * width + winX0;
    const frontier = scratch.queue;
    const dXMax = winW - 1;
    const dYMax = winH - 1;
    let minDirtyX = minDirtyXIn;
    let maxDirtyX = maxDirtyXIn;

    for (let k = 0; k < fTail; k += 1) {
        const packed = frontier[k];
        const ly = packed >>> 16;
        const lx = packed & 0xffff;
        const idx = ly * winW + lx;
        if (ly > 0 && ly < dYMax) {
            if (lx > 1 && tryDilate2Px(pixels, pixels32, width, basePx, baseOff, rowStride, lx - 1, ly, idx - 1, mask, anyRuledRow, scratch)) {
                if (lx - 1 < minDirtyX) minDirtyX = lx - 1;
            }
            if (lx + 1 < dXMax && tryDilate2Px(pixels, pixels32, width, basePx, baseOff, rowStride, lx + 1, ly, idx + 1, mask, anyRuledRow, scratch)) {
                if (lx + 1 > maxDirtyX) maxDirtyX = lx + 1;
            }
        }
        if (lx > 0 && lx < dXMax) {
            if (ly > 1) tryDilate2Px(pixels, pixels32, width, basePx, baseOff, rowStride, lx, ly - 1, idx - winW, mask, anyRuledRow, scratch);
            if (ly + 1 < dYMax) tryDilate2Px(pixels, pixels32, width, basePx, baseOff, rowStride, lx, ly + 1, idx + winW, mask, anyRuledRow, scratch);
        }
    }
    return {minDirtyX, maxDirtyX};
}

function hybridFillStage7(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    bLy0: number,
    bLy1: number,
    dY0: number,
    dY1: number,
    minDirtyX: number,
    maxDirtyX: number,
    mask: Uint8Array,
    anyRuledRow: boolean,
    deferThisBox: boolean,
    scratch: StrokeRepairScratch,
): {pendingCount: number; anySnapped: boolean} {
    const rowStride = width * 4;
    const baseOff = (winY0 * width + winX0) * 4;
    const basePx = winY0 * width + winX0;
    const {pendingList, rowHasSnapped, ruledRow, ruledR, ruledG, ruledB, ruledA, ruledU32, colFlat, colBgR, colBgG, colBgB, colBgA, colBgU32} = scratch;
    rowHasSnapped.fill(0, bLy0, bLy1);
    let pendingCount = 0;
    let anySnapped = false;
    const fillY0 = Math.max(0, dY0 - 1);
    const fillY1 = Math.min(winH, dY1 + 1);
    const fillX0 = Math.max(0, minDirtyX);
    const fillX1 = Math.min(winW, maxDirtyX + 1);

    if (deferThisBox) {
        for (let ly = fillY0; ly < fillY1; ly += 1) {
            const mRow = ly * winW;
            for (let lx = fillX0; lx < fillX1; lx += 1) {
                const idx = mRow + lx;
                const state = mask[idx];
                if (state === MASK_BG || state === MASK_PROTECTED) continue;
                mask[idx] = MASK_STROKE;
                pendingList[pendingCount++] = (ly << 16) | lx;
            }
        }
        return {pendingCount, anySnapped: false};
    }

    for (let ly = fillY0; ly < fillY1; ly += 1) {
        const mRow = ly * winW;
        const pRow = baseOff + ly * rowStride;
        const pxRow = basePx + ly * width;
        if (anyRuledRow && ruledRow[ly] === 1) {
            const ruleU32 = ruledU32[ly];
            for (let lx = fillX0; lx < fillX1; lx += 1) {
                const idx = mRow + lx;
                const state = mask[idx];
                if (state === MASK_BG || state === MASK_PROTECTED) continue;
                if (pixels32) pixels32[pxRow + lx] = ruleU32;
                else {
                    const o = pRow + lx * 4;
                    pixels[o] = ruledR[ly]; pixels[o + 1] = ruledG[ly]; pixels[o + 2] = ruledB[ly]; pixels[o + 3] = ruledA[ly];
                }
                mask[idx] = MASK_BG;
            }
        } else if (ly >= bLy0 && ly < bLy1) {
            let rowSnapped = 0;
            for (let lx = fillX0; lx < fillX1; lx += 1) {
                const idx = mRow + lx;
                const state = mask[idx];
                if (state === MASK_BG || state === MASK_PROTECTED) continue;
                if (colFlat[lx]) {
                    if (pixels32) pixels32[pxRow + lx] = colBgU32[lx];
                    else {
                        const o = pRow + lx * 4;
                        pixels[o] = colBgR[lx]; pixels[o + 1] = colBgG[lx]; pixels[o + 2] = colBgB[lx]; pixels[o + 3] = colBgA[lx];
                    }
                    mask[idx] = MASK_SNAPPED;
                    rowSnapped = 1;
                } else {
                    mask[idx] = MASK_STROKE;
                    pendingList[pendingCount++] = (ly << 16) | lx;
                }
            }
            if (rowSnapped) { rowHasSnapped[ly] = 1; anySnapped = true; }
        } else {
            for (let lx = fillX0; lx < fillX1; lx += 1) {
                const idx = mRow + lx;
                const state = mask[idx];
                if (state === MASK_BG || state === MASK_PROTECTED) continue;
                mask[idx] = MASK_STROKE;
                pendingList[pendingCount++] = (ly << 16) | lx;
            }
        }
    }
    return {pendingCount, anySnapped};
}

function deringStage8(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    bLy0: number,
    bLy1: number,
    boxLx0: number,
    boxLx1: number,
    bw: number,
    mask: Uint8Array,
    anyRuledRow: boolean,
    scratch: StrokeRepairScratch,
): number {
    const {colFlat, colBgR, colBgG, colBgB, colBgA, colBgU32, colDeringSafe, rowHasSnapped, ruledRow, distRow} = scratch;
    let anySafeCol = false;
    for (let lx = boxLx0; lx < boxLx1; lx += 1) {
        const safe = colFlat[lx] === 1
            && (lx === 0 || maxRgbDelta(colBgR[lx], colBgG[lx], colBgB[lx], colBgR[lx - 1], colBgG[lx - 1], colBgB[lx - 1]) <= 3)
            && (lx + 1 >= winW || maxRgbDelta(colBgR[lx], colBgG[lx], colBgB[lx], colBgR[lx + 1], colBgG[lx + 1], colBgB[lx + 1]) <= 3);
        colDeringSafe[lx] = safe ? 1 : 0;
        if (safe) anySafeCol = true;
    }
    if (!anySafeCol) return 0;

    ensureNearHBuffer(scratch, (bLy1 - bLy0) * bw);
    const nearH = scratch.nearH;
    const hX0 = Math.max(0, boxLx0 - 3);
    const hX1 = Math.min(winW, boxLx1 + 3);
    distRow.fill(4, boxLx0, boxLx1);
    for (let ly = bLy0; ly < bLy1; ly += 1) {
        const mRow = ly * winW;
        const nhRow = (ly - bLy0) * bw;
        if (rowHasSnapped[ly]) {
            let hDist = 4;
            for (let lx = hX0; lx < hX1; lx += 1) {
                if (mask[mRow + lx] === MASK_SNAPPED) hDist = 0;
                else if (hDist < 4) hDist += 1;
                if (lx >= boxLx0 && lx < boxLx1) nearH[nhRow + lx - boxLx0] = hDist <= 3 ? 0x10 : 0;
            }
            hDist = 4;
            for (let lx = hX1 - 1; lx >= hX0; lx -= 1) {
                if (mask[mRow + lx] === MASK_SNAPPED) hDist = 0;
                else if (hDist < 4) hDist += 1;
                if (lx >= boxLx0 && lx < boxLx1) {
                    const col = lx - boxLx0;
                    const isH = hDist <= 3 || (nearH[nhRow + col] & 0x10) !== 0;
                    const dTop = isH ? 0 : (distRow[lx] < 4 ? distRow[lx] + 1 : 4);
                    distRow[lx] = dTop;
                    nearH[nhRow + col] = (isH ? 0x10 : 0) | dTop;
                }
            }
        } else {
            for (let lx = boxLx0; lx < boxLx1; lx += 1) {
                const dTop = distRow[lx] < 4 ? distRow[lx] + 1 : 4;
                distRow[lx] = dTop;
                nearH[nhRow + lx - boxLx0] = dTop;
            }
        }
    }

    const rowStride = width * 4;
    const baseOff = (winY0 * width + winX0) * 4;
    const basePx = winY0 * width + winX0;
    let deringed = 0;
    distRow.fill(4, boxLx0, boxLx1);
    for (let ly = bLy1 - 1; ly >= bLy0; ly -= 1) {
        const nhRow = (ly - bLy0) * bw;
        const skipRow = anyRuledRow && ruledRow[ly] === 1;
        const mRow = ly * winW;
        if (pixels32) {
            const pxRow = basePx + ly * width;
            for (let lx = boxLx0; lx < boxLx1; lx += 1) {
                const packed = nearH[nhRow + lx - boxLx0];
                const dBot = (packed & 0x10) !== 0 ? 0 : (distRow[lx] < 4 ? distRow[lx] + 1 : 4);
                distRow[lx] = dBot;
                if (skipRow || ((packed & 0x0f) > 3 && dBot > 3) || colDeringSafe[lx] === 0) continue;
                const idx = mRow + lx;
                if (mask[idx] !== MASK_BG) continue;
                const v = pixels32[pxRow + lx];
                const diff = maxRgbDelta((v >>> R_SHIFT) & 255, (v >>> G_SHIFT) & 255, (v >>> B_SHIFT) & 255, colBgR[lx], colBgG[lx], colBgB[lx]);
                if (diff < 3 || diff > 10) continue;
                pixels32[pxRow + lx] = colBgU32[lx];
                mask[idx] = MASK_DERINGED;
                deringed += 1;
            }
        } else {
            const pRow = baseOff + ly * rowStride;
            for (let lx = boxLx0; lx < boxLx1; lx += 1) {
                const packed = nearH[nhRow + lx - boxLx0];
                const dBot = (packed & 0x10) !== 0 ? 0 : (distRow[lx] < 4 ? distRow[lx] + 1 : 4);
                distRow[lx] = dBot;
                if (skipRow || ((packed & 0x0f) > 3 && dBot > 3) || colDeringSafe[lx] === 0) continue;
                const idx = mRow + lx;
                if (mask[idx] !== MASK_BG) continue;
                const o = pRow + lx * 4;
                const diff = maxRgbDelta(pixels[o], pixels[o + 1], pixels[o + 2], colBgR[lx], colBgG[lx], colBgB[lx]);
                if (diff < 3 || diff > 10) continue;
                pixels[o] = colBgR[lx]; pixels[o + 1] = colBgG[lx]; pixels[o + 2] = colBgB[lx]; pixels[o + 3] = colBgA[lx];
                mask[idx] = MASK_DERINGED;
                deringed += 1;
            }
        }
    }
    return deringed;
}

function runBfsFromQueue(
    pixels: Uint8ClampedArray,
    pixels32: Uint32Array | undefined,
    imageWidth: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    mask: Uint8Array,
    queue: Uint32Array,
    initialTail: number,
): {filledPixels: number; layers: number} {
    const rowStride = imageWidth * 4;
    const baseOff = (winY0 * imageWidth + winX0) * 4;
    const basePx = winY0 * imageWidth + winX0;
    let qHead = 0, qTail = initialTail, layers = 0, filledPixels = 0;

    while (qHead < qTail) {
        layers += 1;
        const layerEnd = qTail;
        for (let pos = qHead; pos < layerEnd; pos += 1) {
            const packed = queue[pos];
            const ly = packed >>> 16;
            const lx = packed & 0xffff;
            let sr = 0, sg = 0, sb = 0, sa = 0, sw = 0;
            const ny0 = ly > 0 ? ly - 1 : 0;
            const ny1 = ly + 1 < winH ? ly + 1 : winH - 1;
            const nx0 = lx > 0 ? lx - 1 : 0;
            const nx1 = lx + 1 < winW ? lx + 1 : winW - 1;
            if (pixels32) {
                for (let ny = ny0; ny <= ny1; ny += 1) {
                    const nRowM = ny * winW;
                    const nRowPx = basePx + ny * imageWidth;
                    const wy = ny === ly ? 2 : 1;
                    for (let nx = nx0; nx <= nx1; nx += 1) {
                        if (!isBgMask(mask[nRowM + nx])) continue;
                        const weight = nx === lx ? 3 : wy;
                        const v = pixels32[nRowPx + nx];
                        sr += ((v >>> R_SHIFT) & 255) * weight;
                        sg += ((v >>> G_SHIFT) & 255) * weight;
                        sb += ((v >>> B_SHIFT) & 255) * weight;
                        sa += ((v >>> A_SHIFT) & 255) * weight;
                        sw += weight;
                    }
                }
                const invW = INV_W_LUT[sw];
                pixels32[basePx + ly * imageWidth + lx] = packRgba(
                    (sr * invW + 0.5) | 0,
                    (sg * invW + 0.5) | 0,
                    (sb * invW + 0.5) | 0,
                    (sa * invW + 0.5) | 0,
                );
            } else {
                for (let ny = ny0; ny <= ny1; ny += 1) {
                    const nRowM = ny * winW;
                    const nRowP = baseOff + ny * rowStride;
                    const wy = ny === ly ? 2 : 1;
                    for (let nx = nx0; nx <= nx1; nx += 1) {
                        if (!isBgMask(mask[nRowM + nx])) continue;
                        const weight = nx === lx ? 3 : wy;
                        const no = nRowP + nx * 4;
                        sr += pixels[no] * weight;
                        sg += pixels[no + 1] * weight;
                        sb += pixels[no + 2] * weight;
                        sa += pixels[no + 3] * weight;
                        sw += weight;
                    }
                }
                const invW = INV_W_LUT[sw];
                const co = baseOff + ly * rowStride + lx * 4;
                pixels[co] = (sr * invW + 0.5) | 0;
                pixels[co + 1] = (sg * invW + 0.5) | 0;
                pixels[co + 2] = (sb * invW + 0.5) | 0;
                pixels[co + 3] = (sa * invW + 0.5) | 0;
            }
            filledPixels += 1;
        }
        for (; qHead < layerEnd; qHead += 1) {
            const packed = queue[qHead];
            const ly = packed >>> 16;
            const lx = packed & 0xffff;
            const idx = ly * winW + lx;
            mask[idx] = MASK_BG;
            if (lx > 0 && mask[idx - 1] === MASK_STROKE) { mask[idx - 1] = MASK_DILATE1; queue[qTail++] = (ly << 16) | (lx - 1); }
            if (lx + 1 < winW && mask[idx + 1] === MASK_STROKE) { mask[idx + 1] = MASK_DILATE1; queue[qTail++] = (ly << 16) | (lx + 1); }
            if (ly > 0 && mask[idx - winW] === MASK_STROKE) { mask[idx - winW] = MASK_DILATE1; queue[qTail++] = ((ly - 1) << 16) | lx; }
            if (ly + 1 < winH && mask[idx + winW] === MASK_STROKE) { mask[idx + winW] = MASK_DILATE1; queue[qTail++] = ((ly + 1) << 16) | lx; }
        }
    }
    return {filledPixels, layers};
}

/** 紧致薄笔画加权 BFS 回填：仅填补 `MASK_STROKE` 像素，绝不推平完好背景或采样透明保护区。 */
export function fillPendingStrokeMaskBfs(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    pending: PendingStrokeMask,
): {filledPixels: number; layers: number} {
    const {winX0, winY0, winW, winH, mask} = pending;
    const queue = new Uint32Array(winW * winH);
    let qTail = 0;
    for (let ly = 0; ly < winH; ly += 1) {
        const mRow = ly * winW;
        for (let lx = 0; lx < winW; lx += 1) {
            const idx = mRow + lx;
            if (mask[idx] !== MASK_STROKE) continue;
            const touchBg = (lx > 0 && isBgMask(mask[idx - 1]))
                || (lx + 1 < winW && isBgMask(mask[idx + 1]))
                || (ly > 0 && isBgMask(mask[idx - winW]))
                || (ly + 1 < winH && isBgMask(mask[idx + winW]));
            if (touchBg) { mask[idx] = MASK_DILATE1; queue[qTail++] = (ly << 16) | lx; }
        }
    }
    return runBfsFromQueue(pixels, getAlignedUint32View(pixels), imageWidth, winX0, winY0, winW, winH, mask, queue, qTail);
}

/** 神经修补成功覆盖 `pending.box` 后，仅对其外部残留的追踪下伸笔画/膨胀掩码执行紧凑 BFS 补齐。 */
export function fillPendingExternalStrokeMaskBfs(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    pending: PendingStrokeMask,
): {filledPixels: number; layers: number} {
    const {box, winX0, winY0, winW, winH, mask} = pending;
    let hasExternal = false;
    for (let ly = 0; ly < winH; ly += 1) {
        const gy = winY0 + ly;
        const inY = gy >= box.y0 && gy < box.y1;
        const mRow = ly * winW;
        for (let lx = 0; lx < winW; lx += 1) {
            const idx = mRow + lx;
            if (mask[idx] !== MASK_STROKE) continue;
            const gx = winX0 + lx;
            if (inY && gx >= box.x0 && gx < box.x1) {
                mask[idx] = MASK_BG;
            } else {
                hasExternal = true;
            }
        }
    }
    if (!hasExternal) return {filledPixels: 0, layers: 0};
    return fillPendingStrokeMaskBfs(pixels, imageWidth, pending);
}

function sampleOuterBorderMeanLum(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    box: ImageBox,
    protection: AlphaProtection | undefined,
): number | undefined {
    let sum = 0;
    let count = 0;
    const addPixel = (gx: number, gy: number): void => {
        if (protection && isAlphaProtected(protection, gx, gy)) return;
        sum += lumaAt(pixels, (gy * width + gx) * 4);
        count += 1;
    };
    const topY = box.y0 - 1;
    const botY = box.y1;
    const xStart = Math.max(0, box.x0 - 1);
    const xEnd = Math.min(width - 1, box.x1);
    if (topY >= 0) {
        for (let gx = xStart; gx <= xEnd; gx += 1) addPixel(gx, topY);
    }
    if (botY < height) {
        for (let gx = xStart; gx <= xEnd; gx += 1) addPixel(gx, botY);
    }
    const leftX = box.x0 - 1;
    const rightX = box.x1;
    if (leftX >= 0) {
        for (let gy = box.y0; gy < box.y1; gy += 1) addPixel(leftX, gy);
    }
    if (rightX < width) {
        for (let gy = box.y0; gy < box.y1; gy += 1) addPixel(rightX, gy);
    }
    return count > 0 ? Math.round(sum / count) : undefined;
}

function trimBorderSampleBounds(
    pixels: Uint8ClampedArray,
    width: number,
    box: ImageBox,
    bgLum: number,
): {sampleY0: number; sampleY1: number} {
    const bw = box.x1 - box.x0;
    const bh = box.y1 - box.y0;
    let sampleY0 = box.y0;
    let sampleY1 = box.y1;
    if (bh < 10 || bw < 2) return {sampleY0, sampleY1};
    const need = Math.ceil(bw * 0.8);
    const rowStride = width * 4;
    const isBorderRow = (borderY: number, innerY: number): boolean => {
        const bOff0 = borderY * rowStride + box.x0 * 4;
        const bR = pixels[bOff0 + 4];
        const bG = pixels[bOff0 + 5];
        const bB = pixels[bOff0 + 6];
        const bLum = lumaRgb(bR, bG, bB);
        const lumGap = Math.abs(bLum - bgLum);
        if (lumGap < 8 || lumGap > 24) return false;
        let bHits = 0;
        let iHits = 0;
        const bRow = borderY * rowStride;
        const iRow = innerY * rowStride;
        for (let gx = box.x0; gx < box.x1; gx += 1) {
            const bo = bRow + gx * 4;
            if (maxRgbDelta(pixels[bo], pixels[bo + 1], pixels[bo + 2], bR, bG, bB) <= 4) bHits += 1;
            const io = iRow + gx * 4;
            const iLum = lumaAt(pixels, io);
            if (Math.abs(iLum - bgLum) <= 6 && maxRgbDelta(pixels[io], pixels[io + 1], pixels[io + 2], bR, bG, bB) >= 8) iHits += 1;
        }
        return bHits >= need && iHits >= need;
    };
    if (isBorderRow(box.y0, box.y0 + 1)) sampleY0 += 1;
    if (sampleY1 - sampleY0 >= 9 && isBorderRow(box.y1 - 1, box.y1 - 2)) sampleY1 -= 1;
    return {sampleY0, sampleY1};
}

function isThinPerpSpan(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    lx: number,
    ly: number,
    delta: number,
    isHorizontal: boolean,
    colBgR: Uint8Array,
    colBgG: Uint8Array,
    colBgB: Uint8Array,
): boolean {
    const isCloseBg = (nx: number, ny: number): boolean => {
        if (nx < 0 || nx >= winW || ny < 0 || ny >= winH) return true;
        const o = ((winY0 + ny) * width + winX0 + nx) * 4;
        const nDiff = maxRgbDelta(pixels[o], pixels[o + 1], pixels[o + 2], colBgR[nx], colBgG[nx], colBgB[nx]);
        return nDiff <= 24 && nDiff < delta;
    };
    let dNeg = 0;
    let dPos = 0;
    for (let d = 1; d <= 4; d += 1) {
        if (dNeg === 0 && isCloseBg(isHorizontal ? lx : lx - d, isHorizontal ? ly - d : ly)) dNeg = d;
        if (dPos === 0 && isCloseBg(isHorizontal ? lx : lx + d, isHorizontal ? ly + d : ly)) dPos = d;
        if (dNeg > 0 && dPos > 0) return dNeg + dPos - 1 <= 4;
    }
    return false;
}

function floodBorderContour(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    boxLx0: number,
    boxLy0: number,
    boxLx1: number,
    boxLy1: number,
    seedR: number,
    seedG: number,
    seedB: number,
    seedBgR: number,
    seedBgG: number,
    seedBgB: number,
    mask: Uint8Array,
    queue: Uint32Array,
    initialTail: number,
    colBgR: Uint8Array,
    colBgG: Uint8Array,
    colBgB: Uint8Array,
): void {
    const rowStride = width * 4;
    let qHead = 0;
    let qTail = initialTail;
    while (qHead < qTail) {
        const packed = queue[qHead++];
        const ly = packed >>> 16;
        const lx = packed & 0xffff;
        const po = (winY0 + ly) * rowStride + (winX0 + lx) * 4;
        const pr = pixels[po];
        const pg = pixels[po + 1];
        const pb = pixels[po + 2];
        const ny0 = ly > 0 ? ly - 1 : 0;
        const ny1 = ly + 1 < winH ? ly + 1 : winH - 1;
        const nx0 = lx > 0 ? lx - 1 : 0;
        const nx1 = lx + 1 < winW ? lx + 1 : winW - 1;
        for (let ny = ny0; ny <= ny1; ny += 1) {
            const mRow = ny * winW;
            const pRow = (winY0 + ny) * rowStride;
            for (let nx = nx0; nx <= nx1; nx += 1) {
                const ni = mRow + nx;
                if (mask[ni] !== MASK_BG) continue;
                const inBox = nx >= boxLx0 && nx < boxLx1 && ny >= boxLy0 && ny < boxLy1;
                if (inBox && Math.min(nx - boxLx0, boxLx1 - 1 - nx, ny - boxLy0, boxLy1 - 1 - ny) > 3) continue;
                const no = pRow + (winX0 + nx) * 4;
                const nr = pixels[no];
                const ng = pixels[no + 1];
                const nb = pixels[no + 2];
                if (maxRgbDelta(nr, ng, nb, pr, pg, pb) > 120) continue;
                if (!sameChromaticFamily(nr, ng, nb, seedR, seedG, seedB)) continue;
                const localDiff = maxRgbDelta(nr, ng, nb, colBgR[nx], colBgG[nx], colBgB[nx]);
                const matchesSeed = maxRgbDelta(nr, ng, nb, seedR, seedG, seedB) <= 6;
                if (localDiff < 8 && !(matchesSeed && maxRgbDelta(nr, ng, nb, seedBgR, seedBgG, seedBgB) >= 8)) continue;
                mask[ni] = MASK_PROTECTED;
                queue[qTail++] = (ny << 16) | nx;
            }
        }
    }
}

function markOuterBorderProtection(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    bLy0: number,
    bLy1: number,
    boxLx0: number,
    boxLy0: number,
    boxLx1: number,
    boxLy1: number,
    bw: number,
    bh: number,
    mask: Uint8Array,
    scratch: StrokeRepairScratch,
): boolean {
    const {colBgR, colBgG, colBgB, queue} = scratch;
    const rowStride = width * 4;
    const minHLen = Math.max(16, Math.floor(bw * 0.55));
    const hy0 = Math.max(0, bLy0 - 4);
    const hy1 = Math.min(winH, bLy1 + 4);
    let anyProtected = false;

    const markAndFloodRun = (
        isHorizontal: boolean,
        fixed: number,
        start: number,
        end: number,
        seedR: number,
        seedG: number,
        seedB: number,
        seedBgX: number,
    ): void => {
        let qTail = 0;
        for (let k = start; k < end; k += 1) {
            const lx = isHorizontal ? k : fixed;
            const ly = isHorizontal ? fixed : k;
            const idx = ly * winW + lx;
            if (mask[idx] === MASK_BG) {
                mask[idx] = MASK_PROTECTED;
                queue[qTail++] = (ly << 16) | lx;
            }
        }
        if (qTail === 0) return;
        anyProtected = true;
        floodBorderContour(
            pixels, width, winX0, winY0, winW, winH, boxLx0, boxLy0, boxLx1, boxLy1,
            seedR, seedG, seedB, colBgR[seedBgX], colBgG[seedBgX], colBgB[seedBgX],
            mask, queue, qTail, colBgR, colBgG, colBgB,
        );
    };

    for (let ly = hy0; ly < hy1; ly += 1) {
        const pRow = (winY0 + ly) * rowStride;
        let hasCandidate = false;
        for (let px = minHLen - 1; px < winW; px += minHLen) {
            const po = pRow + (winX0 + px) * 4;
            if (maxRgbDelta(pixels[po], pixels[po + 1], pixels[po + 2], colBgR[px], colBgG[px], colBgB[px]) >= 8) {
                hasCandidate = true;
                break;
            }
        }
        if (!hasCandidate) continue;
        let lx = 0;
        while (lx < winW) {
            const o = pRow + (winX0 + lx) * 4;
            const r0 = pixels[o], g0 = pixels[o + 1], b0 = pixels[o + 2];
            if (maxRgbDelta(r0, g0, b0, colBgR[lx], colBgG[lx], colBgB[lx]) < 8) { lx += 1; continue; }
            let end = lx + 1;
            while (end < winW) {
                const eo = pRow + (winX0 + end) * 4;
                const er = pixels[eo], eg = pixels[eo + 1], eb = pixels[eo + 2];
                if (
                    maxRgbDelta(er, eg, eb, colBgR[end], colBgG[end], colBgB[end]) < 8
                    || maxRgbDelta(er, eg, eb, r0, g0, b0) > 18
                    || !sameChromaticFamily(er, eg, eb, r0, g0, b0)
                ) break;
                end += 1;
            }
            const len = end - lx;
            if (len >= minHLen) {
                let thinCount = 0;
                let bestBgX = lx;
                let bestBgDiff = -1;
                for (let x = lx; x < end; x += 1) {
                    const xo = pRow + (winX0 + x) * 4;
                    const diff = maxRgbDelta(pixels[xo], pixels[xo + 1], pixels[xo + 2], colBgR[x], colBgG[x], colBgB[x]);
                    if (isThinPerpSpan(pixels, width, winX0, winY0, winW, winH, x, ly, diff, true, colBgR, colBgG, colBgB)) {
                        thinCount += 1;
                        if (diff > bestBgDiff) { bestBgDiff = diff; bestBgX = x; }
                    }
                }
                if (thinCount >= Math.ceil(len * 0.7)) {
                    markAndFloodRun(true, ly, lx, end, r0, g0, b0, bestBgX);
                }
            }
            lx = end;
        }
    }

    if (boxLy0 > 0 && boxLy1 < winH) {
        for (let lx = 0; lx < winW; lx += 1) {
            const bgR = colBgR[lx], bgG = colBgG[lx], bgB = colBgB[lx];
            const topO = (winY0 + boxLy0 - 1) * rowStride + (winX0 + lx) * 4;
            if (maxRgbDelta(pixels[topO], pixels[topO + 1], pixels[topO + 2], bgR, bgG, bgB) < 22) continue;
            const botO = (winY0 + boxLy1) * rowStride + (winX0 + lx) * 4;
            if (maxRgbDelta(pixels[botO], pixels[botO + 1], pixels[botO + 2], bgR, bgG, bgB) < 22) continue;
            let ly = 0;
            while (ly < winH) {
                const o = (winY0 + ly) * rowStride + (winX0 + lx) * 4;
                const r0 = pixels[o], g0 = pixels[o + 1], b0 = pixels[o + 2];
                if (maxRgbDelta(r0, g0, b0, bgR, bgG, bgB) < 22) { ly += 1; continue; }
                let end = ly + 1;
                while (end < winH) {
                    const eo = (winY0 + end) * rowStride + (winX0 + lx) * 4;
                    const er = pixels[eo], eg = pixels[eo + 1], eb = pixels[eo + 2];
                    if (maxRgbDelta(er, eg, eb, bgR, bgG, bgB) < 22 || maxRgbDelta(er, eg, eb, r0, g0, b0) > 18) break;
                    end += 1;
                }
                const len = end - ly;
                if (len >= bh && ly < boxLy0 && end > boxLy1) {
                    let thinCount = 0;
                    for (let y = ly; y < end; y += 1) {
                        const yo = (winY0 + y) * rowStride + (winX0 + lx) * 4;
                        const diff = maxRgbDelta(pixels[yo], pixels[yo + 1], pixels[yo + 2], bgR, bgG, bgB);
                        if (isThinPerpSpan(pixels, width, winX0, winY0, winW, winH, lx, y, diff, false, colBgR, colBgG, colBgB)) {
                            thinCount += 1;
                        }
                    }
                    if (thinCount >= Math.ceil(len * 0.7)) {
                        markAndFloodRun(false, lx, ly, end, r0, g0, b0, lx);
                    }
                }
                ly = end;
            }
        }
    }

    return anyProtected;
}

function refineBorderAdjacentColumns(
    pixels: Uint8ClampedArray,
    width: number,
    winX0: number,
    winY0: number,
    winW: number,
    winH: number,
    boxLx0: number,
    boxLx1: number,
    sampleY0: number,
    sampleY1: number,
    inkIsDark: boolean,
    mask: Uint8Array,
    scratch: StrokeRepairScratch,
): void {
    const {colBgR, colBgG, colBgB, colBgA, colBgLum, colBgU32, colExtLum} = scratch;
    const rowStride = width * 4;
    const sLy0 = Math.max(0, sampleY0 - winY0);
    const sLy1 = Math.min(winH, sampleY1 - winY0);
    const isNearProtected = (lx: number, ly: number): boolean => {
        const idx = ly * winW + lx;
        return mask[idx] === MASK_PROTECTED
            || (ly > 0 && mask[idx - winW] === MASK_PROTECTED)
            || (ly + 1 < winH && mask[idx + winW] === MASK_PROTECTED);
    };
    for (let lx = boxLx0; lx < boxLx1; lx += 1) {
        let touches = false;
        for (let ly = sLy0; ly < sLy1; ly += 1) {
            if (isNearProtected(lx, ly)) { touches = true; break; }
        }
        if (!touches) continue;
        const extLum = colExtLum[lx];
        let sR = 0, sG = 0, sB = 0, sA = 0, cnt = 0;
        for (let ly = sLy0; ly < sLy1; ly += 1) {
            if (isNearProtected(lx, ly)) continue;
            const o = (winY0 + ly) * rowStride + (winX0 + lx) * 4;
            const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
            const lum = lumaRgb(r, g, b);
            if (inkIsDark ? extLum - lum > 20 : lum - extLum > 20) continue;
            sR += r; sG += g; sB += b; sA += pixels[o + 3]; cnt += 1;
        }
        if (cnt < 3) continue;
        const mr = Math.round(sR / cnt);
        const mg = Math.round(sG / cnt);
        const mb = Math.round(sB / cnt);
        const ma = Math.round(sA / cnt);
        colBgR[lx] = mr; colBgG[lx] = mg; colBgB[lx] = mb; colBgA[lx] = ma;
        colBgLum[lx] = lumaRgb(mr, mg, mb);
        colBgU32[lx] = packRgba(mr, mg, mb, ma);
    }
}

/** 原地执行笔画级混合背景修补（无 2MP 近纯色预算限制）。 */
export function runStrokeRepair(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    regions: readonly StrokeRepairRegion[],
    options: StrokeRepairOptions = {},
): StrokeRepairResult {
    const protection = options.protection;
    const enableDeringing = options.enableDeringing !== false;
    const deferTexturedFill = options.deferTexturedFill === true;
    const skipPixelMutationForVectorBoxes = options.skipPixelMutationForVectorBoxes === true;
    const rowStride = width * 4;
    const pixels32 = getAlignedUint32View(pixels);
    const scratch = createScratch();

    const neighborBoxes: ImageBox[] = [];
    for (const region of regions) {
        for (const rawBox of (region.sourceBoxes ?? [region.bbox])) {
            const clamped = clampIntBox(rawBox, width, height);
            if (clamped) neighborBoxes.push(clamped);
        }
    }
    neighborBoxes.sort((a, b) => a.y0 - b.y0);
    const neighborPrefixMaxY1 = new Int32Array(neighborBoxes.length);
    let runningMaxY1 = 0;
    for (let i = 0; i < neighborBoxes.length; i += 1) {
        if (neighborBoxes[i].y1 > runningMaxY1) runningMaxY1 = neighborBoxes[i].y1;
        neighborPrefixMaxY1[i] = runningMaxY1;
    }

    const modifiedBoxes: ImageBox[] = [];
    const vectorEraseRects: VectorEraseRect[] = [];
    const highlightEraseSpans: HighlightEraseSpan[] = [];
    const texturedBoxes: ImageBox[] = [];
    const classifications: RegionBackgroundClassification[] = [];
    const pendingMasks: PendingStrokeMask[] = [];

    let uniformFastPathBoxes = 0;
    let strokeMaskReusedBoxes = 0;
    let fastSnapColumns = 0;
    let bfsColumns = 0;
    let maxBfsLayers = 0;
    let descenderPixelsErased = 0;
    let deringedPixels = 0;
    let bfsFallbackPixels = 0;

    for (const region of regions) {
        if (region.preserveSource) continue;
        const sourceBoxes = region.sourceBoxes ?? [region.bbox];
        const canReuseStrokeMask = sourceBoxes.length === 1 && region.strokeMask !== undefined && region.strokeMaskBox !== undefined;

        for (const rawBox of sourceBoxes) {
            const box = clampIntBox(rawBox, width, height);
            if (!box) continue;
            const bw = box.x1 - box.x0;
            const bh = box.y1 - box.y0;

            let interiorHighlight = false;
            if (!regionTouchesAlphaProtection(protection, [box], 1)) {
                const uniformCheck = detectExactUniformFlatBg(pixels, pixels32, width, height, box);
                if (uniformCheck.kind === 'uniform') {
                    const [uR, uG, uB] = uniformCheck.rgb;
                    if (!skipPixelMutationForVectorBoxes) {
                        if (pixels32) {
                            const rgbBits = packRgbOnly(uR, uG, uB);
                            for (let y = box.y0; y < box.y1; y += 1) {
                                let p = y * width + box.x0;
                                for (let x = 0; x < bw; x += 1, p += 1) pixels32[p] = (pixels32[p] & ALPHA_KEEP_MASK) | rgbBits;
                            }
                        } else {
                            for (let y = box.y0; y < box.y1; y += 1) {
                                let o = (y * width + box.x0) * 4;
                                for (let x = 0; x < bw; x += 1, o += 4) { pixels[o] = uR; pixels[o + 1] = uG; pixels[o + 2] = uB; }
                            }
                        }
                        modifiedBoxes.push(box);
                    }
                    uniformFastPathBoxes += 1;
                    vectorEraseRects.push(padVectorEraseRect(pixels, pixels32, width, height, {x: box.x0, y: box.y0, width: bw, height: bh, fill: uniformCheck.rgb}, box, neighborBoxes, neighborPrefixMaxY1, protection, false, false));
                    classifications.push({box, kind: 'solid', rgb: uniformCheck.rgb});
                    continue;
                }
                interiorHighlight = uniformCheck.kind === 'interior-highlight';
            }

            const reachY = Math.min(18, Math.max(5, Math.round(bh * 0.32)));
            const reachX = Math.min(10, Math.max(4, Math.round(bh * 0.18)));
            const winX0 = Math.max(0, box.x0 - reachX);
            const winY0 = Math.max(0, box.y0 - reachY);
            const winX1 = Math.min(width, box.x1 + reachX);
            const winY1 = Math.min(height, box.y1 + reachY);
            const winW = winX1 - winX0;
            const winH = winY1 - winY0;
            const area = winW * winH;
            const winProt = regionTouchesAlphaProtection(protection, [{x0: winX0, y0: winY0, x1: winX1, y1: winY1}], 0)
                ? protection
                : undefined;

            ensureColBuffers(scratch, winW);
            ensureRowBuffers(scratch, winH);

            const lumHist = scratch.lumHist;
            lumHist.fill(0);
            let histTotal = 0;
            const stepY = bh > 2 ? 2 : 1;
            const stepX = bw > 64 ? 3 : 1;
            const strideX = stepX * 4;
            let lumMin = 255;
            let lumMax = 0;
            for (let y = box.y0; y < box.y1; y += stepY) {
                let o = (y * width + box.x0) * 4;
                for (let x = box.x0; x < box.x1; x += stepX, o += strideX) {
                    const lum = lumaAt(pixels, o);
                    lumHist[lum] += 1;
                    histTotal += 1;
                    if (lum < lumMin) lumMin = lum;
                    if (lum > lumMax) lumMax = lum;
                }
            }
            const pct = (ratio: number): number => {
                const target = Math.floor(histTotal * ratio);
                let acc = 0;
                for (let i = 0; i < 255; i += 1) { acc += lumHist[i]; if (acc >= target) return i; }
                return 255;
            };
            const lumP10 = pct(0.10), lumP15 = pct(0.15), lumP50 = pct(0.50), lumP85 = pct(0.85), lumP90 = pct(0.90);
            let inkIsDark = (lumP90 - lumP50) <= (lumP50 - lumP10);
            let solidContrastingOuterLum: number | undefined;
            if (lumP90 - lumP10 <= 12) {
                const outerLum = sampleOuterBorderMeanLum(pixels, width, height, box, winProt);
                if (outerLum !== undefined && Math.abs(lumP50 - outerLum) >= 40) {
                    inkIsDark = lumP50 < outerLum;
                    solidContrastingOuterLum = outerLum;
                }
            }
            if (solidContrastingOuterLum === undefined && lumP90 - lumP10 <= 20) {
                inkIsDark = (lumMax - lumP50) <= (lumP50 - lumMin);
            }
            const bgLumFloor = inkIsDark ? Math.max(0, (solidContrastingOuterLum ?? lumP85) - 55) : 0;
            const bgLumCeil = inkIsDark ? 255 : Math.min(255, (solidContrastingOuterLum ?? lumP15) + 55);

            const trimmedBounds = solidContrastingOuterLum === undefined && !interiorHighlight
                ? trimBorderSampleBounds(pixels, width, box, inkIsDark ? lumP85 : lumP15)
                : {sampleY0: box.y0, sampleY1: box.y1};
            const sampleY0 = solidContrastingOuterLum !== undefined
                ? winY0
                : (interiorHighlight && bh >= 8 ? box.y0 + Math.floor(bh * 0.25) : trimmedBounds.sampleY0);
            const sampleY1 = solidContrastingOuterLum !== undefined
                ? winY1
                : (interiorHighlight && bh >= 8 ? box.y1 - Math.floor(bh * 0.25) : trimmedBounds.sampleY1);
            const sampleH = sampleY1 - sampleY0;
            const bgSpanH = solidContrastingOuterLum !== undefined ? Math.max(1, sampleH - bh) : sampleH;
            const minColSamples = Math.min(bgSpanH, Math.max(3, Math.ceil(bgSpanH * 0.25)));

            let validCount = 0;
            if (pixels32 && !winProt && sampleH <= 255) {
                const fast = estimateColumnsFastPacked(pixels32, width, winX0, winW, sampleY0, sampleY1, inkIsDark, bgLumFloor, bgLumCeil, minColSamples, scratch);
                validCount = fast.validCount;
                if (fast.needDetail) finalizeColumnDetail(pixels, pixels32, width, winX0, winW, sampleY0, sampleY1, inkIsDark, undefined, true, scratch);
            } else {
                const gen = estimateColumnsGeneral(pixels, width, winX0, winW, sampleY0, sampleY1, inkIsDark, bgLumFloor, bgLumCeil, minColSamples, winProt, scratch);
                validCount = gen.validCount;
                if (gen.needInlier) finalizeColumnDetail(pixels, pixels32, width, winX0, winW, sampleY0, sampleY1, inkIsDark, winProt, false, scratch);
            }
            if (validCount < winW) {
                validCount += rescueInvalidColumns(pixels, width, winX0, winW, sampleY0, sampleY1, inkIsDark, bgLumFloor, bgLumCeil, minColSamples, winProt, scratch);
            }

            const {colBgR, colBgG, colBgB, colBgA, colBgLum, colBgU32, colValid, colFlat, colClassFlat} = scratch;
            if (validCount > 0 && validCount < winW) {
                const leftIdx = scratch.leftIdx;
                let lastValid = -1;
                for (let lx = 0; lx < winW; lx += 1) { if (colValid[lx]) lastValid = lx; leftIdx[lx] = lastValid; }
                let nextValid = -1;
                for (let lx = winW - 1; lx >= 0; lx -= 1) {
                    if (colValid[lx]) { nextValid = lx; continue; }
                    const l = leftIdx[lx];
                    const src = l < 0 ? nextValid : nextValid < 0 ? l : (lx - l <= nextValid - lx ? l : nextValid);
                    colBgR[lx] = colBgR[src]; colBgG[lx] = colBgG[src]; colBgB[lx] = colBgB[src]; colBgA[lx] = colBgA[src];
                    colFlat[lx] = colFlat[src]; colClassFlat[lx] = colClassFlat[src]; colValid[lx] = 1;
                }
            } else if (validCount === 0) {
                const fallbackLum = inkIsDark ? lumP85 : lumP15;
                colBgR.fill(fallbackLum, 0, winW); colBgG.fill(fallbackLum, 0, winW); colBgB.fill(fallbackLum, 0, winW); colBgA.fill(255, 0, winW);
            }
            for (let lx = 0; lx < winW; lx += 1) {
                colBgLum[lx] = lumaRgb(colBgR[lx], colBgG[lx], colBgB[lx]);
                colBgU32[lx] = packRgba(colBgR[lx], colBgG[lx], colBgB[lx], colBgA[lx]);
            }

            const bLx0 = Math.max(0, box.x0 - 1 - winX0);
            const bLy0 = Math.max(0, box.y0 - 1 - winY0);
            const bLx1 = Math.min(winW, box.x1 + 1 - winX0);
            const bLy1 = Math.min(winH, box.y1 + 1 - winY0);
            const boxLx0 = box.x0 - winX0;
            const boxLy0 = box.y0 - winY0;
            const boxLx1 = box.x1 - winX0;
            const boxLy1 = box.y1 - winY0;

            const classInfo = classifyBoxBackground(box, boxLx0, boxLx1, colBgR, colBgG, colBgB, colClassFlat, inkIsDark);
            classifications.push(classInfo.classification);
            const isHighlight = classInfo.classification.kind === 'highlight-segments';
            for (const vr of classInfo.vectorRects) {
                vectorEraseRects.push(padVectorEraseRect(pixels, pixels32, width, height, vr, box, neighborBoxes, neighborPrefixMaxY1, protection, isHighlight && vr.x > box.x0, isHighlight && vr.x + vr.width < box.x1));
            }
            highlightEraseSpans.push(...classInfo.highlightSpans);
            const isTextured = classInfo.classification.kind === 'textured';
            if (isTextured) texturedBoxes.push(box);

            if (skipPixelMutationForVectorBoxes && !isTextured && spanCoversBox(box, classInfo.vectorRects, classInfo.highlightSpans) && !regionTouchesAlphaProtection(winProt, [box], 0)) {
                continue;
            }

            const {ruledRow, ruledR, ruledG, ruledB, ruledA, ruledU32} = scratch;
            ruledRow.fill(0, 0, winH);
            let anyRuledRow = false;
            if (boxLx0 >= 2 && winW - boxLx1 >= 2) {
                for (let ly = bLy0; ly < bLy1; ly += 1) {
                    const pRow = (winY0 + ly) * rowStride;
                    const lo = pRow + winX0 * 4;
                    const ro = pRow + (winX1 - 1) * 4;
                    const lDiff = maxRgbDelta(pixels[lo], pixels[lo + 1], pixels[lo + 2], colBgR[0], colBgG[0], colBgB[0]);
                    const rDiff = maxRgbDelta(pixels[ro], pixels[ro + 1], pixels[ro + 2], colBgR[winW - 1], colBgG[winW - 1], colBgB[winW - 1]);
                    if (lDiff >= 22 && rDiff >= 22 && maxRgbDelta(pixels[lo], pixels[lo + 1], pixels[lo + 2], pixels[ro], pixels[ro + 1], pixels[ro + 2]) <= 16) {
                        const rr = Math.round((pixels[lo] + pixels[ro]) * 0.5);
                        const rg = Math.round((pixels[lo + 1] + pixels[ro + 1]) * 0.5);
                        const rb = Math.round((pixels[lo + 2] + pixels[ro + 2]) * 0.5);
                        const ra = Math.round((pixels[lo + 3] + pixels[ro + 3]) * 0.5);
                        ruledRow[ly] = 1; ruledR[ly] = rr; ruledG[ly] = rg; ruledB[ly] = rb; ruledA[ly] = ra; ruledU32[ly] = packRgba(rr, rg, rb, ra);
                        anyRuledRow = true;
                    }
                }
            }

            ensureAreaBuffers(scratch, area);
            ensureSeedBuffer(scratch, 2 * (winW + winH) + 16);
            const deferThisBox = deferTexturedFill && isTextured;
            const mask = deferThisBox ? new Uint8Array(area) : scratch.mask;
            if (!deferThisBox) mask.fill(0, 0, area);
            if (winProt) {
                const {runs, rowStarts} = winProt;
                const lyEnd = Math.min(winH, rowStarts.length - 1 - winY0);
                for (let ly = 0; ly < lyEnd; ly += 1) {
                    const gy = winY0 + ly;
                    const start = rowStarts[gy];
                    const end = rowStarts[gy + 1];
                    const mRow = ly * winW;
                    for (let r = start; r < end; r += 1) {
                        const rx0 = runs[r * 3 + 1];
                        if (rx0 >= winX1) break;
                        const rx1 = runs[r * 3 + 2];
                        if (rx1 <= winX0) continue;
                        mask.fill(MASK_PROTECTED, mRow + Math.max(0, rx0 - winX0), mRow + Math.min(winW, rx1 - winX0));
                    }
                }
            }
            const borderProtected = markOuterBorderProtection(
                pixels, width, winX0, winY0, winW, winH, bLy0, bLy1,
                boxLx0, boxLy0, boxLx1, boxLy1, bw, bh, mask, scratch,
            );
            if (borderProtected) {
                refineBorderAdjacentColumns(pixels, width, winX0, winY0, winW, winH, boxLx0, boxLx1, sampleY0, sampleY1, inkIsDark, mask, scratch);
            }

            const s4 = buildMaskStage4(pixels, pixels32, width, height, winX0, winY0, winW, winH, bLx0, bLy0, bLx1, bLy1, mask, region, canReuseStrokeMask, isTextured, inkIsDark, anyRuledRow, Boolean(winProt) || borderProtected, scratch);
            if (s4.reused) strokeMaskReusedBoxes += 1;
            for (let lx = 0; lx < winW; lx += 1) { if (colFlat[lx]) fastSnapColumns += 1; else bfsColumns += 1; }
            if (s4.boxInk === 0) continue;

            let minMaskY = bLy0, maxMaskY = bLy1 - 1, minDirtyX = bLx0, maxDirtyX = bLx1 - 1;
            if (s4.qTail > 0) {
                const s5 = traceDescendersStage5(pixels, width, winX0, winY0, winW, winH, winY1, bLx0, bLy0, bLx1, bLy1, mask, s4.qTail, inkIsDark, scratch);
                descenderPixelsErased += s5.erased;
                minMaskY = s5.minMaskY; maxMaskY = s5.maxMaskY; minDirtyX = s5.minDirtyX; maxDirtyX = s5.maxDirtyX;
            }

            const s6a = dilateStage6a(pixels, width, winX0, winY0, winW, winH, minMaskY, maxMaskY, minDirtyX, maxDirtyX, mask, anyRuledRow, scratch);
            const s6b = dilateFrontierStage6b(pixels, pixels32, width, winX0, winY0, winW, winH, s6a.fTail, s6a.minDirtyX, s6a.maxDirtyX, mask, anyRuledRow, scratch);
            const s7 = hybridFillStage7(pixels, pixels32, width, winX0, winY0, winW, winH, bLy0, bLy1, s6a.dY0, s6a.dY1, s6b.minDirtyX, s6b.maxDirtyX, mask, anyRuledRow, deferThisBox, scratch);

            if (enableDeringing && s7.anySnapped && !isTextured) {
                deringedPixels += deringStage8(pixels, pixels32, width, winX0, winY0, winW, bLy0, bLy1, boxLx0, boxLx1, bw, mask, anyRuledRow, scratch);
            }

            if (s7.pendingCount > 0) {
                if (deferThisBox) {
                    pendingMasks.push({box, winX0, winY0, winW, winH, mask});
                } else {
                    const bfsQueue = scratch.queue;
                    const pendingList = scratch.pendingList;
                    let initTail = 0;
                    for (let i = 0; i < s7.pendingCount; i += 1) {
                        const packed = pendingList[i];
                        const ly = packed >>> 16;
                        const lx = packed & 0xffff;
                        const idx = ly * winW + lx;
                        if (
                            (lx > 0 && isBgMask(mask[idx - 1]))
                            || (lx + 1 < winW && isBgMask(mask[idx + 1]))
                            || (ly > 0 && isBgMask(mask[idx - winW]))
                            || (ly + 1 < winH && isBgMask(mask[idx + winW]))
                        ) {
                            mask[idx] = MASK_DILATE1;
                            bfsQueue[initTail++] = packed;
                        }
                    }
                    const bfs = runBfsFromQueue(pixels, pixels32, width, winX0, winY0, winW, winH, mask, bfsQueue, initTail);
                    bfsFallbackPixels += bfs.filledPixels;
                    if (bfs.layers > maxBfsLayers) maxBfsLayers = bfs.layers;
                }
            }
            modifiedBoxes.push(box);
        }
    }

    return {
        modifiedBoxes, vectorEraseRects, highlightEraseSpans, texturedBoxes, classifications, pendingMasks,
        stats: {uniformFastPathBoxes, strokeMaskReusedBoxes, fastSnapColumns, bfsColumns, maxBfsLayers, descenderPixelsErased, deringedPixels, bfsFallbackPixels},
    };
}
