/**
 * @file src/features/image-translation/layout/pageGlyphDecomposition.ts
 * 文件职责：对 OCR 行候选执行单遍像素前景/背景分解，统一产出紧致墨迹框、双背景色模型、字形排版指标、字体风格与可复用笔画掩码。
 * 主要内容：复用零分配 12 位 Uint32Array 稀疏直方图提取主色与高亮次色（消除 64Ki 像素静默丢弃），以 RGB 线段距离抑制高亮抗锯齿边缘误检；在单次 RGBA 读取中生成紧凑距离图 diffBuf，基于此完成八邻域自适应紧框扩张与收缩、抗大小写偏移的 xHeight 与基线定位、水平行程字重估计、衬线端脚与等宽节距风格判定、行首独立图标/空心徽标剥离及紧凑 strokeMask 输出。
 * 模块边界：仅依赖 sceneIr 纯类型，无 DOM/Canvas/网络副作用，不修改输入像素数组，也不导入 app、area-translation 或 rendering 等高层模块。
 */
import type {
    ImageBox,
    ImageFontStyle,
    ImageFontWeight,
    ImageRgb,
    LineGlyphMetrics,
} from '../core/sceneIr';

/** 单行字形分解所需的最小输入契约，结构兼容 shared/image/types 的 OcrLine。 */
export interface LayoutLineInput {
    readonly text: string;
    readonly bbox: ImageBox;
    readonly preserveSource?: boolean;
    readonly vertical?: boolean;
    readonly quarterTurn?: boolean;
    readonly guardOnly?: boolean;
    readonly numericUncertain?: boolean;
}

/** 单遍字形分解可选参数。 */
export interface GlyphDecompositionOptions {
    /** 是否附带紧凑前景笔画掩码供后续笔画级修补复用；默认开启。 */
    readonly includeStrokeMasks?: boolean;
    /** 已知整页是否完全不透明；省略时按本次扫描像素的 alpha 通道推导。 */
    readonly isOpaquePage?: boolean;
    /** 纵向自适应扩张像素上限。 */
    readonly maxVerticalExpand?: number;
    /** 横向自适应扩张像素上限。 */
    readonly maxHorizontalExpand?: number;
}

/** 整页字形分解结果。 */
export interface PageGlyphAnalysis {
    readonly lines: readonly LineGlyphMetrics[];
    readonly isOpaquePage: boolean;
}

const SRGB_LINEAR_LUT = new Float64Array(256);
for (let i = 0; i < 256; i += 1) {
    const value = i / 255;
    SRGB_LINEAR_LUT[i] = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

// 模块级零分配 12 位量化直方图缓冲，每次采样后仅按 touchedCount 清零，避免 GC 与 64Ki 预算丢弃。
const HIST_SIZE = 4096;
const histCounts = new Uint32Array(HIST_SIZE);
const histSumR = new Uint32Array(HIST_SIZE);
const histSumG = new Uint32Array(HIST_SIZE);
const histSumB = new Uint32Array(HIST_SIZE);
const touchedBins = new Uint16Array(HIST_SIZE);

/** 计算不透明 sRGB 标量像素的相对亮度（LUT 查表）。 */
export function getRgbLuminance(red: number, green: number, blue: number): number {
    const r = red < 0 ? 0 : red > 255 ? 255 : Math.round(red);
    const g = green < 0 ? 0 : green > 255 ? 255 : Math.round(green);
    const b = blue < 0 ? 0 : blue > 255 ? 255 : Math.round(blue);
    return SRGB_LINEAR_LUT[r] * 0.2126 + SRGB_LINEAR_LUT[g] * 0.7152 + SRGB_LINEAR_LUT[b] * 0.0722;
}

/** 计算两个不透明 RGB 颜色之间的 WCAG 相对亮度对比度。 */
export function getRgbContrast(a: ImageRgb, b: ImageRgb): number {
    const la = getRgbLuminance(a[0], a[1], a[2]);
    const lb = getRgbLuminance(b[0], b[1], b[2]);
    return la >= lb ? (la + 0.05) / (lb + 0.05) : (lb + 0.05) / (la + 0.05);
}

/** 计算两个 RGB 颜色的最大通道差（L∞ 范数）。 */
export function maxRgbDiff(a: ImageRgb, b: ImageRgb): number {
    const dr = a[0] > b[0] ? a[0] - b[0] : b[0] - a[0];
    const dg = a[1] > b[1] ? a[1] - b[1] : b[1] - a[1];
    const db = a[2] > b[2] ? a[2] - b[2] : b[2] - a[2];
    return dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
}

/** 计算 RGB 像素到背景线段 [bg1, bg2] 的 L∞ 距离，使高亮抗锯齿过渡像素接近 0。 */
export function distToBgSegment(
    r: number,
    g: number,
    b: number,
    r1: number,
    g1: number,
    b1: number,
    dr: number,
    dg: number,
    db: number,
    invLenSq: number,
): number {
    let t = ((r - r1) * dr + (g - g1) * dg + (b - b1) * db) * invLenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const er = r - (r1 + dr * t);
    const eg = g - (g1 + dg * t);
    const eb = b - (b1 + db * t);
    const ar = er < 0 ? -er : er;
    const ag = eg < 0 ? -eg : eg;
    const ab = eb < 0 ? -eb : eb;
    return ar > ag ? (ar > ab ? ar : ab) : (ag > ab ? ag : ab);
}

/** 计算单个 RGB 像素到主/次背景模型（无次色时退化为主色 L∞）的距离。 */
export function distanceToBackgroundModel(
    r: number,
    g: number,
    b: number,
    primaryBg: ImageRgb,
    secondaryBg?: ImageRgb,
): number {
    if (!secondaryBg) {
        const er = r > primaryBg[0] ? r - primaryBg[0] : primaryBg[0] - r;
        const eg = g > primaryBg[1] ? g - primaryBg[1] : primaryBg[1] - g;
        const eb = b > primaryBg[2] ? b - primaryBg[2] : primaryBg[2] - b;
        return er > eg ? (er > eb ? er : eb) : (eg > eb ? eg : eb);
    }
    const dr = secondaryBg[0] - primaryBg[0];
    const dg = secondaryBg[1] - primaryBg[1];
    const db = secondaryBg[2] - primaryBg[2];
    const lenSq = dr * dr + dg * dg + db * db;
    if (lenSq === 0) return distanceToBackgroundModel(r, g, b, primaryBg);
    return distToBgSegment(r, g, b, primaryBg[0], primaryBg[1], primaryBg[2], dr, dg, db, 1 / lenSq);
}

interface BackgroundModel {
    readonly primaryBg: ImageRgb;
    readonly secondaryBg?: ImageRgb;
    readonly dr: number;
    readonly dg: number;
    readonly db: number;
    readonly invLenSq: number;
}

/** 合并 12 位色桶的 3×3×3 近邻（桶均值差 <= 12），消除 16 阶量化边界分裂。 */
function mergeBinCluster(centerKey: number): ImageRgb {
    const cr = histSumR[centerKey] / histCounts[centerKey];
    const cg = histSumG[centerKey] / histCounts[centerKey];
    const cb = histSumB[centerKey] / histCounts[centerKey];
    const rb = centerKey >>> 8;
    const gb = (centerKey >>> 4) & 15;
    const bb = centerKey & 15;
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let cnt = 0;
    for (let xr = -1; xr <= 1; xr += 1) {
        const nr = rb + xr;
        if ((nr & ~15) !== 0) continue;
        for (let xg = -1; xg <= 1; xg += 1) {
            const ng = gb + xg;
            if ((ng & ~15) !== 0) continue;
            for (let xb = -1; xb <= 1; xb += 1) {
                const nb = bb + xb;
                if ((nb & ~15) !== 0) continue;
                const key = (nr << 8) | (ng << 4) | nb;
                const c = histCounts[key];
                if (c === 0) continue;
                const mr = histSumR[key] / c;
                const mg = histSumG[key] / c;
                const mb = histSumB[key] / c;
                if (Math.abs(mr - cr) <= 12 && Math.abs(mg - cg) <= 12 && Math.abs(mb - cb) <= 12) {
                    sr += histSumR[key];
                    sg += histSumG[key];
                    sb += histSumB[key];
                    cnt += c;
                }
            }
        }
    }
    return [Math.round(sr / cnt), Math.round(sg / cnt), Math.round(sb / cnt)];
}

/** 采样 ROI 12 位稀疏直方图并识别主背景色及可选高亮次背景色。 */
function sampleBackgroundModel(
    pixels: Uint8ClampedArray,
    width: number,
    rx0: number,
    ry0: number,
    rx1: number,
    ry1: number,
): {model: BackgroundModel; sawTransparent: boolean; isTransparentBg: boolean} {
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;
    const stepX = rw > 256 ? 4 : 2;
    const stepY = rh > 40 ? 2 : 1;
    let touchedCount = 0;
    let total = 0;
    let transparentCount = 0;
    let sawTransparent = false;

    for (let y = ry0; y < ry1; y += stepY) {
        const rowOff = y * width * 4;
        for (let x = rx0; x < rx1; x += stepX) {
            const o = rowOff + x * 4;
            const alpha = pixels[o + 3];
            if (alpha < 255) sawTransparent = true;
            if (alpha < 32) {
                transparentCount += 1;
                continue;
            }
            if (alpha < 128) continue;
            const r = pixels[o];
            const g = pixels[o + 1];
            const b = pixels[o + 2];
            const key = ((r & 0xf0) << 4) | (g & 0xf0) | (b >>> 4);
            if (histCounts[key] === 0) touchedBins[touchedCount++] = key;
            histCounts[key] += 1;
            histSumR[key] += r;
            histSumG[key] += g;
            histSumB[key] += b;
            total += 1;
        }
    }

    let isTransparentBg = total === 0;
    if (!isTransparentBg && transparentCount > total) {
        // 仅当 ROI 外周也以透明像素为主时才视作透明底文字，避免把不透明白底上的大块透明挖空误判为透明底。
        let perimTotal = 0;
        let perimTransparent = 0;
        for (let x = rx0; x < rx1; x += stepX) {
            perimTotal += 2;
            if (pixels[(ry0 * width + x) * 4 + 3] < 32) perimTransparent += 1;
            if (pixels[((ry1 - 1) * width + x) * 4 + 3] < 32) perimTransparent += 1;
        }
        for (let y = ry0; y < ry1; y += stepY) {
            perimTotal += 2;
            if (pixels[(y * width + rx0) * 4 + 3] < 32) perimTransparent += 1;
            if (pixels[(y * width + rx1 - 1) * 4 + 3] < 32) perimTransparent += 1;
        }
        isTransparentBg = perimTransparent * 2 > perimTotal;
    }
    if (isTransparentBg) {
        for (let k = 0; k < touchedCount; k += 1) {
            const key = touchedBins[k];
            histCounts[key] = 0;
            histSumR[key] = 0;
            histSumG[key] = 0;
            histSumB[key] = 0;
        }
        return {
            model: {primaryBg: [255, 255, 255], dr: 0, dg: 0, db: 0, invLenSq: 0},
            sawTransparent,
            isTransparentBg: true,
        };
    }

    let bestKey = touchedBins[0];
    let bestCnt = 0;
    for (let k = 0; k < touchedCount; k += 1) {
        const key = touchedBins[k];
        if (histCounts[key] > bestCnt) {
            bestCnt = histCounts[key];
            bestKey = key;
        }
    }
    const primaryBg = mergeBinCluster(bestKey);
    const pLum = 0.2126 * primaryBg[0] + 0.7152 * primaryBg[1] + 0.0722 * primaryBg[2];

    let secKey = -1;
    let secCnt = 0;
    const minMass = total * 0.10;
    for (let k = 0; k < touchedCount; k += 1) {
        const key = touchedBins[k];
        const c = histCounts[key];
        if (c < minMass || c <= secCnt) continue;
        const meanR = Math.round(histSumR[key] / c);
        const meanG = Math.round(histSumG[key] / c);
        const meanB = Math.round(histSumB[key] / c);
        const diff = Math.max(Math.abs(meanR - primaryBg[0]), Math.abs(meanG - primaryBg[1]), Math.abs(meanB - primaryBg[2]));
        const lum = 0.2126 * meanR + 0.7152 * meanG + 0.0722 * meanB;
        if (diff >= 20 && Math.abs(lum - pLum) < 85) {
            secCnt = c;
            secKey = key;
        }
    }

    let secondaryBg: ImageRgb | undefined;
    let dr = 0;
    let dg = 0;
    let db = 0;
    let invLenSq = 0;
    if (secKey >= 0) {
        secondaryBg = mergeBinCluster(secKey);
        dr = secondaryBg[0] - primaryBg[0];
        dg = secondaryBg[1] - primaryBg[1];
        db = secondaryBg[2] - primaryBg[2];
        invLenSq = 1 / (dr * dr + dg * dg + db * db);
    }

    for (let k = 0; k < touchedCount; k += 1) {
        const key = touchedBins[k];
        histCounts[key] = 0;
        histSumR[key] = 0;
        histSumG[key] = 0;
        histSumB[key] = 0;
    }

    return {
        model: {primaryBg, secondaryBg, dr, dg, db, invLenSq},
        sawTransparent,
        isTransparentBg: false,
    };
}

/** 仅在紧凑 diffBuf 上执行 8 邻域上下/左右连接扩张，避免重读 RGBA 像素；高方差纹理背景跳过扩张以防框体膨胀。 */
function expandTightBounds(
    diffBuf: Uint8Array,
    rw: number,
    rh: number,
    origX0: number,
    origY0: number,
    origX1: number,
    origY1: number,
    rowInk: Uint16Array,
    fgThr: number,
    highBgVariance: boolean,
): [number, number, number, number] {
    if (highBgVariance) return [origX0, origY0, origX1, origY1];
    let ty0 = origY0;
    let ty1 = origY1;
    while (ty0 < ty1 && rowInk[ty0] < 2) ty0 += 1;
    while (ty1 > ty0 && rowInk[ty1 - 1] < 2) ty1 -= 1;

    const scanX0 = Math.max(0, origX0 - 2);
    const scanX1 = Math.min(rw, origX1 + 2);
    while (ty0 > 0 && rowInk[ty0 - 1] >= 1) {
        const prevRow = (ty0 - 1) * rw;
        const curRow = ty0 * rw;
        let connected = false;
        for (let lx = scanX0; lx < scanX1; lx += 1) {
            if (
                diffBuf[prevRow + lx] >= fgThr
                && (
                    diffBuf[curRow + lx] >= fgThr
                    || (lx > 0 && diffBuf[curRow + lx - 1] >= fgThr)
                    || (lx + 1 < rw && diffBuf[curRow + lx + 1] >= fgThr)
                )
            ) {
                connected = true;
                break;
            }
        }
        if (!connected) break;
        ty0 -= 1;
    }
    while (ty1 < rh && rowInk[ty1] >= 1) {
        const nextRow = ty1 * rw;
        const curRow = (ty1 - 1) * rw;
        let connected = false;
        for (let lx = scanX0; lx < scanX1; lx += 1) {
            if (
                diffBuf[nextRow + lx] >= fgThr
                && (
                    diffBuf[curRow + lx] >= fgThr
                    || (lx > 0 && diffBuf[curRow + lx - 1] >= fgThr)
                    || (lx + 1 < rw && diffBuf[curRow + lx + 1] >= fgThr)
                )
            ) {
                connected = true;
                break;
            }
        }
        if (!connected) break;
        ty1 += 1;
    }

    // 在紧致纵界内先计算原框内墨迹横界，仅当边缘列存在墨迹时沿 8 邻域连通笔画向外扩张。
    let tx0 = rw;
    let tx1 = 0;
    for (let ly = ty0; ly < ty1; ly += 1) {
        const rowOff = ly * rw;
        for (let lx = origX0; lx < origX1; lx += 1) {
            if (diffBuf[rowOff + lx] >= fgThr) {
                if (lx < tx0) tx0 = lx;
                if (lx + 1 > tx1) tx1 = lx + 1;
            }
        }
    }
    if (tx1 <= tx0) return [origX0, origY0, origX1, origY1];

    while (tx0 > 0) {
        let connected = false;
        for (let ly = ty0; ly < ty1; ly += 1) {
            const rowOff = ly * rw;
            if (
                diffBuf[rowOff + tx0 - 1] >= fgThr
                && (
                    diffBuf[rowOff + tx0] >= fgThr
                    || (ly > ty0 && diffBuf[(ly - 1) * rw + tx0] >= fgThr)
                    || (ly + 1 < ty1 && diffBuf[(ly + 1) * rw + tx0] >= fgThr)
                )
            ) {
                connected = true;
                break;
            }
        }
        if (!connected) break;
        tx0 -= 1;
    }
    while (tx1 < rw) {
        let connected = false;
        for (let ly = ty0; ly < ty1; ly += 1) {
            const rowOff = ly * rw;
            if (
                diffBuf[rowOff + tx1] >= fgThr
                && (
                    diffBuf[rowOff + tx1 - 1] >= fgThr
                    || (ly > ty0 && diffBuf[(ly - 1) * rw + tx1 - 1] >= fgThr)
                    || (ly + 1 < ty1 && diffBuf[(ly + 1) * rw + tx1 - 1] >= fgThr)
                )
            ) {
                connected = true;
                break;
            }
        }
        if (!connected) break;
        tx1 += 1;
    }
    return [tx0, ty0, tx1, ty1];
}

/** 测量水平核心行程并映射为 400 / 600 / 700 字重。 */
function estimateFontWeight(
    diffBuf: Uint8Array,
    rw: number,
    tx0: number,
    tx1: number,
    capY0: number,
    capY1: number,
    coreThr: number,
): ImageFontWeight {
    const capH = capY1 - capY0;
    if (capH < 16) return 400;
    const my0 = capY0 + (capH >> 2);
    const my1 = capY1 - (capH >> 2);
    const runs: number[] = [];
    for (let ly = my0; ly < my1; ly += 1) {
        const rowOff = ly * rw;
        let runLen = 0;
        for (let lx = tx0; lx < tx1; lx += 1) {
            if (diffBuf[rowOff + lx] >= coreThr) {
                runLen += 1;
            } else if (runLen > 0) {
                runs.push(runLen);
                runLen = 0;
            }
        }
        if (runLen > 0) runs.push(runLen);
    }
    if (runs.length < 24) return 400;
    runs.sort((a, b) => a - b);
    const p40 = runs[Math.floor(runs.length * 0.4)];
    const p50 = runs[Math.floor(runs.length * 0.5)];
    if (p50 > capH * 0.35 || p40 < 3) return 400;
    const ratio = p40 / capH;
    if (ratio >= 0.152) return 700;
    if (ratio >= 0.118) return 600;
    return 400;
}

/** 统计单列垂直投影，供等宽节距判定与行首独立图标剥离复用。 */
function computeColumnInk(
    diffBuf: Uint8Array,
    rw: number,
    tx0: number,
    ty0: number,
    tx1: number,
    ty1: number,
    fgThr: number,
): Uint16Array {
    const spanW = tx1 - tx0;
    const colInk = new Uint16Array(spanW);
    for (let ly = ty0; ly < ty1; ly += 1) {
        const rowOff = ly * rw;
        for (let i = 0; i < spanW; i += 1) {
            if (diffBuf[rowOff + tx0 + i] >= fgThr) colInk[i] += 1;
        }
    }
    return colInk;
}

const CJK_MONO_SKIP_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** 中日韩方块字、纯大写标题与数字主导行天然呈等宽节距，跳过 mono 误判。 */
function shouldSkipMonoClassification(text: string): boolean {
    const compact = text.replace(/\s+/gu, '');
    if (!compact) return false;
    let cjk = 0;
    let digits = 0;
    let upper = 0;
    let lower = 0;
    for (const ch of compact) {
        if (CJK_MONO_SKIP_RE.test(ch)) cjk += 1;
        else if (ch >= '0' && ch <= '9') digits += 1;
        else if (ch >= 'A' && ch <= 'Z') upper += 1;
        else if (ch >= 'a' && ch <= 'z') lower += 1;
    }
    const total = cjk + digits + upper + lower;
    if (total === 0) return false;
    if (cjk * 2 >= total || digits * 2 >= total) return true;
    return upper >= 2 && lower === 0;
}

/** 基于 diffBuf 上的列节距规律性与基线竖笔端脚外扩比分类 sans / serif / mono。 */
function estimateFontStyle(
    diffBuf: Uint8Array,
    rw: number,
    tx0: number,
    tx1: number,
    capY0: number,
    capY1: number,
    xY1: number,
    colInk: Uint16Array,
    fgThr: number,
    coreThr: number,
    text: string,
): ImageFontStyle {
    // 1. 等宽判定：排除 CJK/全大写/数字主导行后，低变异系数视为 mono。
    if (!shouldSkipMonoClassification(text)) {
        const slotStarts: number[] = [];
        let inSlot = false;
        for (let i = 0; i < colInk.length; i += 1) {
            if (colInk[i] > 0) {
                if (!inSlot) {
                    slotStarts.push(i);
                    inSlot = true;
                }
            } else {
                inSlot = false;
            }
        }
        if (slotStarts.length >= 6) {
            const pitches: number[] = [];
            for (let i = 1; i < slotStarts.length; i += 1) {
                pitches.push(slotStarts[i] - slotStarts[i - 1]);
            }
            const sortedPitches = [...pitches].sort((a, b) => a - b);
            const medianPitch = sortedPitches[sortedPitches.length >> 1];
            const filtered = pitches.filter(p => p <= medianPitch * 1.45);
            if (filtered.length >= 5) {
                let sum = 0;
                for (const p of filtered) sum += p;
                const mean = sum / filtered.length;
                let sq = 0;
                for (const p of filtered) sq += (p - mean) * (p - mean);
                const cv = Math.sqrt(sq / filtered.length) / mean;
                if (cv < 0.08) return 'mono';
            }
        }
    }

    // 2. 衬线判定：使用 fgThr 探测基线正上方竖直笔画在基线行处的抗锯齿左右端脚外扩。
    const capH = capY1 - capY0;
    const stemY = xY1 - 4;
    const footY = xY1 - 1;
    if (capH >= 12 && stemY > capY0) {
        const stemOff = stemY * rw;
        const footOff = footY * rw;
        let stemCount = 0;
        let serifCount = 0;
        let lx = tx0;
        while (lx < tx1) {
            if (diffBuf[stemOff + lx] < coreThr) {
                lx += 1;
                continue;
            }
            const s0 = lx;
            while (lx < tx1 && diffBuf[stemOff + lx] >= coreThr) lx += 1;
            const s1 = lx;
            const sw = s1 - s0;
            if (sw >= 1 && sw <= Math.max(4, Math.floor(capH * 0.25))) {
                stemCount += 1;
                const leftFlare = s0 > tx0 && diffBuf[footOff + s0 - 1] >= fgThr;
                const rightFlare = s1 < tx1 && diffBuf[footOff + s1] >= fgThr;
                if (leftFlare && rightFlare) serifCount += 1;
            }
        }
        if (stemCount >= 4 && serifCount / stemCount >= 0.20) return 'serif';
    }

    return 'sans';
}

interface IconSplitResult {
    readonly iconLocalBox: readonly [number, number, number, number];
    readonly textLocalX0: number;
}

/** 识别行首独立的方形/空心徽标图标与右侧正文（不要求正文无彩色，兼容 BINANCE 黄钻+黄字）。 */
function detectLeadingIconSplit(
    diffBuf: Uint8Array,
    rw: number,
    tx0: number,
    ty0: number,
    _tx1: number,
    ty1: number,
    colInk: Uint16Array,
    fgThr: number,
): IconSplitResult | undefined {
    const spanW = colInk.length;
    if (spanW < 16) return undefined;

    // 查找首个连通列组件 [c0, c1) 与紧随其后的低墨迹沟谷 [c1, nextStart)。
    let c0 = 0;
    while (c0 < spanW && colInk[c0] === 0) c0 += 1;
    let c1 = c0;
    while (c1 < spanW && colInk[c1] > 0) c1 += 1;
    let nextStart = c1;
    while (nextStart < spanW && colInk[nextStart] === 0) nextStart += 1;
    if (nextStart >= spanW) return undefined;

    const compW = c1 - c0;
    const gap = nextStart - c1;
    const bodyW = spanW - nextStart;

    let compY0 = ty1;
    let compY1 = ty0;
    let compInk = 0;
    for (let ly = ty0; ly < ty1; ly += 1) {
        const rowOff = ly * rw;
        for (let i = c0; i < c1; i += 1) {
            if (diffBuf[rowOff + tx0 + i] >= fgThr) {
                if (ly < compY0) compY0 = ly;
                compY1 = ly + 1;
                compInk += 1;
            }
        }
    }
    const compH = compY1 - compY0;

    let bodyY0 = ty1;
    let bodyY1 = ty0;
    for (let ly = ty0; ly < ty1; ly += 1) {
        const rowOff = ly * rw;
        for (let i = nextStart; i < spanW; i += 1) {
            if (diffBuf[rowOff + tx0 + i] >= fgThr) {
                if (ly < bodyY0) bodyY0 = ly;
                bodyY1 = ly + 1;
            }
        }
    }
    const bodyH = bodyY1 - bodyY0;
    if (bodyH < 10 || bodyW < bodyH * 1.2 || compH < 10) return undefined;

    const isSquareish = compW >= compH * 0.65 && compW <= compH * 1.45;
    if (!isSquareish) return undefined;

    const fillRatio = compInk / (compW * compH);
    const oversizedIcon = compH >= bodyH * 1.28 && gap >= Math.max(3, Math.round(bodyH * 0.12));
    const wideGapBadge = gap >= Math.max(8, Math.round(bodyH * 0.5)) && (fillRatio >= 0.72 || fillRatio <= 0.48);
    if (!oversizedIcon && !wideGapBadge) return undefined;

    return {
        iconLocalBox: [tx0 + c0, compY0, tx0 + c1, compY1],
        textLocalX0: tx0 + nextStart,
    };
}

/** 从 diffBuf 提取紧致矩形内的二进制前景笔画掩码（0/1）。 */
function extractStrokeMask(
    diffBuf: Uint8Array,
    rw: number,
    tx0: number,
    ty0: number,
    tx1: number,
    ty1: number,
    fgThr: number,
): Uint8Array {
    const tw = tx1 - tx0;
    const th = ty1 - ty0;
    const mask = new Uint8Array(tw * th);
    for (let sy = 0; sy < th; sy += 1) {
        const srcRow = (ty0 + sy) * rw + tx0;
        const dstRow = sy * tw;
        for (let sx = 0; sx < tw; sx += 1) {
            if (diffBuf[srcRow + sx] >= fgThr) mask[dstRow + sx] = 1;
        }
    }
    return mask;
}

interface ExpandedRoi {
    readonly rx0: number;
    readonly ry0: number;
    readonly rx1: number;
    readonly ry1: number;
}

function pixelMaxRgbDiff(pixels: Uint8ClampedArray, width: number, x: number, y: number, target: ImageRgb): number {
    const o = (y * width + x) * 4;
    return Math.max(
        Math.abs(pixels[o] - target[0]),
        Math.abs(pixels[o + 1] - target[1]),
        Math.abs(pixels[o + 2] - target[2]),
    );
}

function hasContrastingOuterSide(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    primaryBg: ImageRgb,
    isHorizontal: boolean,
    fixedCoord: number,
    start: number,
    end: number,
    stepDir: -1 | 1,
): boolean {
    const span = end - start;
    const samples = Math.min(5, span);
    let contrasting = 0;
    for (let i = 0; i < samples; i += 1) {
        const pos = start + Math.floor((i * (span - 1)) / (samples - 1));
        const x = isHorizontal ? pos : fixedCoord;
        const y = isHorizontal ? fixedCoord : pos;
        let sideOk = pixelMaxRgbDiff(pixels, width, x, y, primaryBg) >= 14;
        if (sideOk) {
            const beyondX = isHorizontal ? x : x + stepDir;
            const beyondY = isHorizontal ? y + stepDir : y;
            if (beyondX >= 0 && beyondX < width && beyondY >= 0 && beyondY < height) {
                // 确认 1px 边界外仍保持背景色差，避免将白底 1px 线框矩形误判为实底胶囊。
                sideOk = pixelMaxRgbDiff(pixels, width, beyondX, beyondY, primaryBg) >= 14;
            }
        }
        if (sideOk) contrasting += 1;
    }
    return contrasting * 5 >= samples * 4;
}

function probeBadgeEdge(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    primaryBg: ImageRgb,
    fillTol: number,
    isHorizontal: boolean,
    fixedCoord: number,
    startCoord: number,
    dir: -1 | 1,
    maxSpan: number,
): number | undefined {
    const limit = isHorizontal ? width : height;
    let pos = startCoord;
    let steps = 0;
    let latched = false;
    let nonFillRun = 0;
    // 允许跳过紧贴紧致墨迹框外缘 0..2px 的抗锯齿/JPEG 振铃像素，再锁定真实胶囊填充与外边界。
    while (pos >= 0 && pos < limit && steps <= maxSpan) {
        const diff = isHorizontal
            ? pixelMaxRgbDiff(pixels, width, pos, fixedCoord, primaryBg)
            : pixelMaxRgbDiff(pixels, width, fixedCoord, pos, primaryBg);
        if (!latched) {
            if (diff <= fillTol) {
                latched = true;
                nonFillRun = 0;
            } else if (steps >= 2) {
                return undefined;
            }
        } else if (diff > fillTol) {
            nonFillRun += 1;
            if (nonFillRun >= 2) return pos - dir;
        } else {
            nonFillRun = 0;
        }
        pos += dir;
        steps += 1;
    }
    return latched && nonFillRun === 1 ? pos - dir : undefined;
}

/** 探测紧凑单行文字是否位于四面闭合且对比鲜明的实底胶囊/徽标容器内。 */
export function detectFilledBadgeContainer(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    tightBox: ImageBox,
    primaryBg: ImageRgb,
    secondaryBg?: ImageRgb,
): ImageBox | undefined {
    const x0 = Math.max(0, Math.floor(tightBox.x0));
    const y0 = Math.max(0, Math.floor(tightBox.y0));
    const x1 = Math.min(width, Math.ceil(tightBox.x1));
    const y1 = Math.min(height, Math.ceil(tightBox.y1));
    const lineW = x1 - x0;
    const lineH = y1 - y0;
    if (lineW <= 0 || lineH < 6 || lineW >= width * 0.5) return undefined;

    // 拒绝文字框内部混有次背景色的高亮条带（如白底多词行内的局部黄色高亮）。
    if (secondaryBg) {
        const stepX = Math.max(1, Math.floor(lineW / 16));
        const stepY = Math.max(1, Math.floor(lineH / 6));
        let sampled = 0;
        let secondaryHits = 0;
        for (let y = y0; y < y1; y += stepY) {
            for (let x = x0; x < x1; x += stepX) {
                sampled += 1;
                const dSec = pixelMaxRgbDiff(pixels, width, x, y, secondaryBg);
                if (dSec <= 18 && dSec < pixelMaxRgbDiff(pixels, width, x, y, primaryBg)) secondaryHits += 1;
            }
        }
        if (secondaryHits * 100 >= sampled * 6) return undefined;
    }

    const bgChroma = Math.max(primaryBg[0], primaryBg[1], primaryBg[2])
        - Math.min(primaryBg[0], primaryBg[1], primaryBg[2]);
    // 饱和彩底胶囊允许更高 JPEG 色度振铃容差，灰/白低饱和底保持 18 以准确识别浅灰胶囊。
    const fillTol = bgChroma >= 40 ? 34 : 18;
    const maxSpanX = Math.min(width, Math.max(48, Math.round(lineW * 2.5)));
    const maxSpanY = Math.min(height, Math.max(16, Math.round(lineH * 1.4)));
    const midX = (x0 + x1) >> 1;
    const midY = (y0 + y1) >> 1;

    const rawLeft = probeBadgeEdge(pixels, width, height, primaryBg, fillTol, true, midY, x0 - 1, -1, maxSpanX);
    if (rawLeft === undefined) return undefined;
    const rawRight = probeBadgeEdge(pixels, width, height, primaryBg, fillTol, true, midY, x1, 1, maxSpanX);
    if (rawRight === undefined) return undefined;
    const rawTop = probeBadgeEdge(pixels, width, height, primaryBg, fillTol, false, midX, y0 - 1, -1, maxSpanY);
    if (rawTop === undefined) return undefined;
    const rawBottom = probeBadgeEdge(pixels, width, height, primaryBg, fillTol, false, midX, y1, 1, maxSpanY);
    if (rawBottom === undefined) return undefined;

    const containerX0 = rawLeft + 1;
    const containerX1 = rawRight;
    const containerY0 = rawTop + 1;
    const containerY1 = rawBottom;
    const leftPad = x0 - containerX0;
    const rightPad = containerX1 - x1;
    const topPad = y0 - containerY0;
    const bottomPad = containerY1 - y1;
    const containerW = containerX1 - containerX0;
    const containerH = containerY1 - containerY0;
    if (
        leftPad < 2
        || rightPad < 2
        || topPad < 1
        || bottomPad < 1
        || containerW >= width * 0.5
        || containerH > lineH * 2.6
    ) {
        return undefined;
    }

    const horizMargin = Math.min(4, Math.floor(containerW * 0.15));
    const vertMargin = Math.min(2, Math.floor(containerH * 0.2));
    if (
        !hasContrastingOuterSide(pixels, width, height, primaryBg, false, rawLeft, containerY0 + vertMargin, containerY1 - vertMargin, -1)
        || !hasContrastingOuterSide(pixels, width, height, primaryBg, false, rawRight, containerY0 + vertMargin, containerY1 - vertMargin, 1)
        || !hasContrastingOuterSide(pixels, width, height, primaryBg, true, rawTop, containerX0 + horizMargin, containerX1 - horizMargin, -1)
        || !hasContrastingOuterSide(pixels, width, height, primaryBg, true, rawBottom, containerX0 + horizMargin, containerX1 - horizMargin, 1)
    ) {
        return undefined;
    }

    const insetX = Math.min(3, Math.max(2, Math.floor(Math.min(leftPad, rightPad) * 0.5)));
    return {
        x0: Math.min(x0, containerX0 + insetX),
        y0: containerY0,
        x1: Math.max(x1, containerX1 - insetX),
        y1: containerY1,
    };
}

/** 在指定 ROI 内对单行执行单遍字形与背景分解。 */
function decomposeLineInRoi(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    id: number,
    line: LayoutLineInput,
    roi: ExpandedRoi,
    includeStrokeMasks: boolean,
): {metrics: LineGlyphMetrics; sawTransparent: boolean} {
    const {rx0, ry0, rx1, ry1} = roi;
    const rw = rx1 - rx0;
    const rh = ry1 - ry0;

    const {model, sawTransparent: histTransparent, isTransparentBg} = sampleBackgroundModel(pixels, width, rx0, ry0, rx1, ry1);
    const {primaryBg, secondaryBg, dr, dg, db, invLenSq} = model;
    const pR = primaryBg[0];
    const pG = primaryBg[1];
    const pB = primaryBg[2];

    const diffBuf = new Uint8Array(rw * rh);
    const origX0 = Math.max(0, Math.floor(line.bbox.x0) - rx0);
    const origY0 = Math.max(0, Math.floor(line.bbox.y0) - ry0);
    const origX1 = Math.min(rw, Math.ceil(line.bbox.x1) - rx0);
    const origY1 = Math.min(rh, Math.ceil(line.bbox.y1) - ry0);

    let maxDiff = 0;
    let inkSr = 0;
    let inkSg = 0;
    let inkSb = 0;
    let inkStrongCnt = 0;
    let sawTransparent = histTransparent;

    if (isTransparentBg) {
        // 透明底（如 RGBA PNG 的 [0,0,0,0]）按 alpha 通道提取前景墨迹，避免把透明黑底误判为黑色文字。
        for (let ly = 0; ly < rh; ly += 1) {
            const rowOff = (ry0 + ly) * width * 4 + rx0 * 4;
            const dstRow = ly * rw;
            const inOrigY = ly >= origY0 && ly < origY1;
            for (let lx = 0; lx < rw; lx += 1) {
                const o = rowOff + lx * 4;
                const alpha = pixels[o + 3];
                if (alpha < 255) sawTransparent = true;
                if (alpha < 32) continue;
                diffBuf[dstRow + lx] = alpha;
                if (inOrigY && lx >= origX0 && lx < origX1 && alpha >= 64) {
                    if (alpha > maxDiff) maxDiff = alpha;
                    inkSr += pixels[o];
                    inkSg += pixels[o + 1];
                    inkSb += pixels[o + 2];
                    inkStrongCnt += 1;
                }
            }
        }
    } else if (secondaryBg) {
        for (let ly = 0; ly < rh; ly += 1) {
            const rowOff = (ry0 + ly) * width * 4 + rx0 * 4;
            const dstRow = ly * rw;
            const inOrigY = ly >= origY0 && ly < origY1;
            for (let lx = 0; lx < rw; lx += 1) {
                const o = rowOff + lx * 4;
                const alpha = pixels[o + 3];
                if (alpha < 255) sawTransparent = true;
                if (alpha < 128) continue;
                const r = pixels[o];
                const g = pixels[o + 1];
                const b = pixels[o + 2];
                const d = distToBgSegment(r, g, b, pR, pG, pB, dr, dg, db, invLenSq);
                const di = (d + 0.5) | 0;
                diffBuf[dstRow + lx] = di;
                if (inOrigY && lx >= origX0 && lx < origX1) {
                    if (di > maxDiff) maxDiff = di;
                    if (di >= 110) {
                        inkSr += r;
                        inkSg += g;
                        inkSb += b;
                        inkStrongCnt += 1;
                    }
                }
            }
        }
    } else {
        for (let ly = 0; ly < rh; ly += 1) {
            const rowOff = (ry0 + ly) * width * 4 + rx0 * 4;
            const dstRow = ly * rw;
            const inOrigY = ly >= origY0 && ly < origY1;
            for (let lx = 0; lx < rw; lx += 1) {
                const o = rowOff + lx * 4;
                const alpha = pixels[o + 3];
                if (alpha < 255) sawTransparent = true;
                if (alpha < 128) continue;
                const r = pixels[o];
                const g = pixels[o + 1];
                const b = pixels[o + 2];
                const er = r > pR ? r - pR : pR - r;
                const eg = g > pG ? g - pG : pG - g;
                const eb = b > pB ? b - pB : pB - b;
                const di = er > eg ? (er > eb ? er : eb) : (eg > eb ? eg : eb);
                diffBuf[dstRow + lx] = di;
                if (inOrigY && lx >= origX0 && lx < origX1) {
                    if (di > maxDiff) maxDiff = di;
                    if (di >= 110) {
                        inkSr += r;
                        inkSg += g;
                        inkSb += b;
                        inkStrongCnt += 1;
                    }
                }
            }
        }
    }

    const fgThr = Math.max(36, Math.round(maxDiff * 0.42));
    const coreThr = Math.max(48, Math.round(maxDiff * 0.72));
    const rowInk = new Uint16Array(rh);
    let borderTotal = 0;
    let borderElevated = 0;
    for (let ly = 0; ly < rh; ly += 1) {
        const dstRow = ly * rw;
        const inOrigY = ly >= origY0 && ly < origY1;
        let cnt = 0;
        for (let lx = 0; lx < rw; lx += 1) {
            const di = diffBuf[dstRow + lx];
            if (di >= fgThr) cnt += 1;
            if (!inOrigY || lx < origX0 || lx >= origX1) {
                borderTotal += 1;
                if (di >= 20) borderElevated += 1;
            }
        }
        rowInk[ly] = cnt;
    }

    const highBgVariance = borderTotal > 0 && borderElevated * 100 >= borderTotal * 28;
    const [rawTx0, ty0, tx1, rawTy1] = expandTightBounds(diffBuf, rw, rh, origX0, origY0, origX1, origY1, rowInk, fgThr, highBgVariance);
    const ty1 = Math.max(ty0 + 1, rawTy1);
    const fullColInk = computeColumnInk(diffBuf, rw, rawTx0, ty0, tx1, ty1, fgThr);
    const iconSplit = line.vertical ? undefined : detectLeadingIconSplit(diffBuf, rw, rawTx0, ty0, tx1, ty1, fullColInk, fgThr);
    const tx0 = iconSplit ? iconSplit.textLocalX0 : rawTx0;
    const textColInk = iconSplit ? fullColInk.subarray(iconSplit.textLocalX0 - rawTx0) : fullColInk;

    // 基于正文列重新计算行墨迹峰值，防止被剥离的巨型徽标污染 xHeight 与 capBand。
    let textTy0 = ty0;
    let textTy1 = ty1;
    let maxRowInk = 0;
    const textRowInk = new Uint16Array(ty1 - ty0);
    if (iconSplit) {
        textTy0 = ty1;
        textTy1 = ty0;
        for (let ly = ty0; ly < ty1; ly += 1) {
            const rowOff = ly * rw;
            let cnt = 0;
            for (let lx = tx0; lx < tx1; lx += 1) {
                if (diffBuf[rowOff + lx] >= fgThr) cnt += 1;
            }
            textRowInk[ly - ty0] = cnt;
            if (cnt > 0) {
                if (ly < textTy0) textTy0 = ly;
                textTy1 = ly + 1;
            }
            if (cnt > maxRowInk) maxRowInk = cnt;
        }
    } else {
        for (let ly = ty0; ly < ty1; ly += 1) {
            const cnt = rowInk[ly];
            textRowInk[ly - ty0] = cnt;
            if (cnt > maxRowInk) maxRowInk = cnt;
        }
    }

    const capThr = Math.max(2, maxRowInk * 0.15);
    const xThr = Math.max(2, maxRowInk * 0.45);
    let capY0 = textTy1;
    let capY1 = textTy0;
    let xY0 = textTy1;
    let xY1 = textTy0;
    for (let ly = textTy0; ly < textTy1; ly += 1) {
        const cnt = textRowInk[ly - ty0];
        if (cnt >= capThr) {
            if (ly < capY0) capY0 = ly;
            capY1 = ly + 1;
        }
        if (cnt >= xThr) {
            if (ly < xY0) xY0 = ly;
            xY1 = ly + 1;
        }
    }
    if (capY1 <= capY0) {
        capY0 = textTy0;
        capY1 = textTy1;
        xY0 = textTy0;
        xY1 = textTy1;
    }
    const xHeight = Math.max(1, xY1 - xY0);
    const baselineY = ry0 + xY1;

    const fontWeight = estimateFontWeight(diffBuf, rw, tx0, tx1, capY0, capY1, coreThr);
    const fontStyle = estimateFontStyle(diffBuf, rw, tx0, tx1, capY0, capY1, xY1, textColInk, fgThr, coreThr, line.text);

    if (inkStrongCnt === 0) {
        for (let ly = capY0; ly < capY1; ly += 1) {
            const dstRow = ly * rw;
            const rowOff = (ry0 + ly) * width * 4 + rx0 * 4;
            for (let lx = tx0; lx < tx1; lx += 1) {
                if (diffBuf[dstRow + lx] >= coreThr) {
                    const o = rowOff + lx * 4;
                    inkSr += pixels[o];
                    inkSg += pixels[o + 1];
                    inkSb += pixels[o + 2];
                    inkStrongCnt += 1;
                }
            }
        }
    }
    const inkColor: ImageRgb = inkStrongCnt > 0
        ? [Math.round(inkSr / inkStrongCnt), Math.round(inkSg / inkStrongCnt), Math.round(inkSb / inkStrongCnt)]
        : [0, 0, 0];
    const resolvedPrimaryBg: ImageRgb = isTransparentBg && inkStrongCnt > 0
        ? (getRgbLuminance(inkColor[0], inkColor[1], inkColor[2]) >= 0.45 ? [0, 0, 0] : [255, 255, 255])
        : primaryBg;

    const strokeMaskBox: ImageBox = {
        x0: rx0 + tx0,
        y0: ry0 + textTy0,
        x1: rx0 + tx1,
        y1: ry0 + textTy1,
    };
    const containerBox = !isTransparentBg && !line.vertical && !line.quarterTurn && !line.guardOnly && !iconSplit
        ? detectFilledBadgeContainer(pixels, width, height, strokeMaskBox, resolvedPrimaryBg, secondaryBg)
        : undefined;

    const metrics: LineGlyphMetrics = {
        id,
        text: line.text,
        rawBox: {x0: line.bbox.x0, y0: line.bbox.y0, x1: line.bbox.x1, y1: line.bbox.y1},
        tightBox: {...strokeMaskBox},
        xHeight,
        capBand: [ry0 + capY0, ry0 + capY1],
        baselineY,
        primaryBg: resolvedPrimaryBg,
        ...(secondaryBg ? {secondaryBg} : {}),
        inkColor,
        fontWeight,
        fontStyle,
        ...(includeStrokeMasks ? {strokeMask: extractStrokeMask(diffBuf, rw, tx0, textTy0, tx1, textTy1, fgThr)} : {}),
        strokeMaskBox,
        ...(containerBox ? {containerBox, isBadgeContainer: true} : {}),
        ...(iconSplit
            ? {
                isLogoOrIcon: true,
                iconSplitBox: {
                    x0: rx0 + iconSplit.iconLocalBox[0],
                    y0: ry0 + iconSplit.iconLocalBox[1],
                    x1: rx0 + iconSplit.iconLocalBox[2],
                    y1: ry0 + iconSplit.iconLocalBox[3],
                },
                textStartX: rx0 + iconSplit.textLocalX0,
            }
            : {}),
        ...buildLineFlags(line),
    };
    return {metrics, sawTransparent};
}

function buildLineFlags(
    line: LayoutLineInput,
): Pick<LineGlyphMetrics, 'preserveSource' | 'vertical' | 'quarterTurn' | 'guardOnly' | 'numericUncertain'> {
    return {
        ...(line.preserveSource ? {preserveSource: true} : {}),
        ...(line.vertical ? {vertical: true} : {}),
        ...(line.quarterTurn ? {quarterTurn: true} : {}),
        ...(line.guardOnly ? {guardOnly: true} : {}),
        ...(line.numericUncertain ? {numericUncertain: true} : {}),
    };
}

function clampBoxToBounds(bbox: ImageBox, width: number, height: number): ImageBox {
    if (!Number.isFinite(bbox.x0 + bbox.y0 + bbox.x1 + bbox.y1)) {
        return {x0: 0, y0: 0, x1: 0, y1: 0};
    }
    const safeW = Math.max(0, width);
    const safeH = Math.max(0, height);
    const x0 = Math.min(safeW, Math.max(0, Math.floor(bbox.x0)));
    const y0 = Math.min(safeH, Math.max(0, Math.floor(bbox.y0)));
    const x1 = Math.min(safeW, Math.max(0, Math.ceil(bbox.x1)));
    const y1 = Math.min(safeH, Math.max(0, Math.ceil(bbox.y1)));
    return {x0, y0, x1: Math.max(x0, x1), y1: Math.max(y0, y1)};
}

function emptyLineGlyphMetrics(
    id: number,
    line: LayoutLineInput,
    clampedBox: ImageBox,
    includeStrokeMasks: boolean,
): LineGlyphMetrics {
    return {
        id,
        text: line.text,
        rawBox: {x0: line.bbox.x0, y0: line.bbox.y0, x1: line.bbox.x1, y1: line.bbox.y1},
        tightBox: {...clampedBox},
        xHeight: 0,
        capBand: [clampedBox.y0, clampedBox.y1],
        baselineY: clampedBox.y1,
        primaryBg: [255, 255, 255],
        inkColor: [0, 0, 0],
        fontWeight: 400,
        fontStyle: 'sans',
        ...(includeStrokeMasks ? {strokeMask: new Uint8Array(0)} : {}),
        strokeMaskBox: {...clampedBox},
        ...buildLineFlags(line),
    };
}

/** 单行独立分解入口，按指定像素边距扩展后执行一次 RGBA 读取。 */
export function decomposeLineGlyphs(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    line: LayoutLineInput,
    options: GlyphDecompositionOptions = {},
    id = 0,
): LineGlyphMetrics {
    const includeStrokeMasks = options.includeStrokeMasks !== false;
    const clamped = clampBoxToBounds(line.bbox, width, height);
    if (!(clamped.x1 > clamped.x0 && clamped.y1 > clamped.y0)) {
        return emptyLineGlyphMetrics(id, line, clamped, includeStrokeMasks);
    }
    const padX = options.maxHorizontalExpand ?? 6;
    const bh = Math.max(1, clamped.y1 - clamped.y0);
    const padY = Math.min(options.maxVerticalExpand ?? 18, Math.round(bh * 0.35));
    const rx0 = Math.max(0, clamped.x0 - padX);
    const ry0 = Math.max(0, clamped.y0 - padY);
    const rx1 = Math.min(width, clamped.x1 + padX);
    const ry1 = Math.min(height, clamped.y1 + padY);
    return decomposeLineInRoi(pixels, width, height, id, line, {rx0, ry0, rx1, ry1}, includeStrokeMasks).metrics;
}

/** 整页单遍字形分解入口：先计算邻居钳制的安全扩张边界，再逐行输出紧致度量与透明度标记。 */
export function analyzePageGlyphs(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    lines: readonly LayoutLineInput[],
    options: GlyphDecompositionOptions = {},
): PageGlyphAnalysis {
    const includeStrokeMasks = options.includeStrokeMasks !== false;
    const maxV = options.maxVerticalExpand ?? 18;
    const maxH = options.maxHorizontalExpand ?? 6;
    const n = lines.length;
    if (n === 0) {
        return {lines: [], isOpaquePage: options.isOpaquePage ?? true};
    }

    const clampedBoxes = lines.map(line => clampBoxToBounds(line.bbox, width, height));
    const result = new Array<LineGlyphMetrics>(n);
    const validOrder: number[] = [];
    for (let idx = 0; idx < n; idx += 1) {
        const clamped = clampedBoxes[idx];
        if (clamped.x1 > clamped.x0 && clamped.y1 > clamped.y0) {
            validOrder.push(idx);
        } else {
            result[idx] = emptyLineGlyphMetrics(idx, lines[idx], clamped, includeStrokeMasks);
        }
    }
    const vn = validOrder.length;
    if (vn === 0) {
        return {lines: result, isOpaquePage: options.isOpaquePage ?? true};
    }
    validOrder.sort((a, b) => clampedBoxes[a].y0 - clampedBoxes[b].y0 || clampedBoxes[a].x0 - clampedBoxes[b].x0);
    const prefixMaxY1 = new Float64Array(vn);
    prefixMaxY1[0] = clampedBoxes[validOrder[0]].y1;
    for (let i = 1; i < vn; i += 1) {
        prefixMaxY1[i] = Math.max(prefixMaxY1[i - 1], clampedBoxes[validOrder[i]].y1);
    }
    const maxUp = new Int16Array(vn);
    const maxDown = new Int16Array(vn);
    const maxLeft = new Int16Array(vn);
    const maxRight = new Int16Array(vn);

    for (let i = 0; i < vn; i += 1) {
        const s = clampedBoxes[validOrder[i]];
        const bh = Math.max(1, s.y1 - s.y0);
        let up = Math.min(maxV, Math.round(bh * 0.35));
        let down = Math.min(maxV, Math.round(bh * 0.35));
        let left = maxH;
        let right = maxH;

        for (let j = i - 1; j >= 0; j -= 1) {
            if (s.y0 - prefixMaxY1[j] >= up * 2 + 2) break;
            const o = clampedBoxes[validOrder[j]];
            if (o.y1 <= s.y0) {
                if (Math.min(s.x1, o.x1) > Math.max(s.x0, o.x0)) {
                    up = Math.min(up, Math.max(0, Math.floor((s.y0 - o.y1) * 0.5) - 1));
                }
            } else if (o.x1 <= s.x0) {
                left = Math.min(left, Math.max(0, Math.floor((s.x0 - o.x1) * 0.5) - 1));
            } else if (o.x0 >= s.x1) {
                right = Math.min(right, Math.max(0, Math.floor((o.x0 - s.x1) * 0.5) - 1));
            }
        }
        for (let j = i + 1; j < vn; j += 1) {
            const o = clampedBoxes[validOrder[j]];
            if (o.y0 - s.y1 >= down * 2 + 2) break;
            if (o.y0 >= s.y1) {
                if (Math.min(s.x1, o.x1) > Math.max(s.x0, o.x0)) {
                    down = Math.min(down, Math.max(0, Math.floor((o.y0 - s.y1) * 0.5) - 1));
                }
            } else if (o.x1 <= s.x0) {
                left = Math.min(left, Math.max(0, Math.floor((s.x0 - o.x1) * 0.5) - 1));
            } else if (o.x0 >= s.x1) {
                right = Math.min(right, Math.max(0, Math.floor((o.x0 - s.x1) * 0.5) - 1));
            }
        }
        maxUp[i] = up;
        maxDown[i] = down;
        maxLeft[i] = left;
        maxRight[i] = right;
    }

    let sawTransparent = false;
    for (let i = 0; i < vn; i += 1) {
        const origIdx = validOrder[i];
        const line = lines[origIdx];
        const clamped = clampedBoxes[origIdx];
        const rx0 = Math.max(0, clamped.x0 - maxLeft[i]);
        const ry0 = Math.max(0, clamped.y0 - maxUp[i]);
        const rx1 = Math.min(width, clamped.x1 + maxRight[i]);
        const ry1 = Math.min(height, clamped.y1 + maxDown[i]);
        const decomposed = decomposeLineInRoi(pixels, width, height, origIdx, line, {rx0, ry0, rx1, ry1}, includeStrokeMasks);
        result[origIdx] = decomposed.metrics;
        if (decomposed.sawTransparent) sawTransparent = true;
    }

    return {
        lines: result,
        isOpaquePage: options.isOpaquePage ?? !sawTransparent,
    };
}
