/**
 * @file src/features/image-translation/ocr/mangaOcrDetection.ts
 * 文件职责：封装漫画与普通图片本地 OCR 的检测框精修、DBNet 连通域提取、气泡/注音/水印过滤、旋转/竖列/斜行复识别恢复与视图词界证明辅助。
 * 主要内容：导出 padMangaOcrDetectionBox、insideMangaBubbleItems、shouldSkipMangaBubbleReOcr、isLowContrastOcrWatermark、sanitizeImageOcrItem、shouldRotateMangaOcrRetry、shouldRescanTallMangaLatin、rubyKana、planMangaRubyRescueCrops、extractDbnetRegionsFromProbabilityMap、hasVerticalTextTransitions、refineDetectedRegions、createOcrCanvas、getOcr2dContext、runDetectionFrameRecovery、runRotatedLabelRecovery、proveMangaWordBoundaryPairs、runMangaRetryAndDeskewPass、runBubbleReOcrPass、runRubyRescuePass 与 filterImageOcrResults。
 * 模块边界：仅依赖纯检测/几何/数字保护子模块与 assertMangaOcrActive，不反向依赖 mangaOcr.ts，不持有 ONNX 会话或宿主 DOM。
 */
import {assertMangaOcrActive} from '../runtime/offscreen/mangaOcrAssets';
import type {MangaOcrItem} from '../core/mangaRegions';
import type {MangaOcrPage} from './mangaBubbles';
import {numericProtection} from '../core/mangaNumeric';
import {MANGA_DESKEW_PIXEL_BUDGET, planMangaOcrDeskew, trimMangaOcrDeskew} from './mangaOcrDeskew';
import {createMangaViewWordBoundaryBudget, hasMangaViewWordBoundaryDifference, type MangaViewWordBoundaryProof} from './mangaViewWordBoundary';
import type {createMangaDetectionCore} from './mangaDetectionCore';
import {planMangaDetectionRecovery, recoverMangaDetectionRegions} from './mangaDetectionRecovery';
import {recoverMangaRotatedLabels, rotatedLabelPadding, type MangaLabelTurn} from './mangaRotatedLabel';
import {splitHorizontalDetectionBoxWithBounds, type HorizontalSplitHardBounds, type HorizontalSplitPixels} from './mangaDetectionHorizontalSplit';

// 先匹配 2D 重载，避免增量编译先解析 OffscreenCanvas 时选中宽泛的 RenderingContext。
export type OcrCanvas = {
    getContext(contextId: '2d', options?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
} & (HTMLCanvasElement | OffscreenCanvas);
export type OcrCanvas2dContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export function createOcrCanvas(): OcrCanvas {
    return typeof document === 'undefined' ? new OffscreenCanvas(0, 0) : document.createElement('canvas');
}

export function getOcr2dContext(
    canvas: OcrCanvas,
    options?: CanvasRenderingContext2DSettings,
): OcrCanvas2dContext | null {
    return options === undefined ? canvas.getContext('2d') : canvas.getContext('2d', options);
}

/** 检测平面先按字行厚度留白，再沿用 SDK 的裁边、舍入和缩放顺序；小字号行保底 2px 垂直留白，同行邻框水平留白不过中点且不越过拆分硬边界。 */
export function padMangaOcrDetectionBox(
    box: {x0: number; y0: number; x1: number; y1: number},
    width: number,
    height: number,
    padding?: {vertical?: number; horizontal?: number},
    scale = 1,
    neighbors?: ReadonlyArray<{x0: number; y0: number; x1: number; y1: number}>,
    hardBounds?: HorizontalSplitHardBounds,
) {
    let {x0, y0, x1, y1} = box;
    if (padding) {
        const boxHeight = y1 - y0, shortSide = Math.min(x1 - x0, boxHeight), thickness = shortSide >= 12 ? shortSide : boxHeight;
        const vFactor = padding.vertical ?? 0, hFactor = padding.horizontal ?? 0;
        const vertical = vFactor > 0 && boxHeight < 16 ? Math.max(2, Math.round(thickness * .15)) : Math.round(thickness * vFactor);
        const horizontal = Math.round(thickness * hFactor);
        x0 = Math.max(0, x0 - horizontal); y0 = Math.max(0, y0 - vertical);
        x1 = Math.min(width, x1 + horizontal); y1 = Math.min(height, y1 + vertical);
        if (neighbors && horizontal > 0) {
            for (const other of neighbors) {
                if (other === box) continue;
                const overlapY = Math.min(box.y1, other.y1) - Math.max(box.y0, other.y0);
                if (overlapY < Math.max(1, Math.min(boxHeight, other.y1 - other.y0) * .5)) continue;
                if (other.x1 <= box.x0) x0 = Math.max(x0, Math.ceil((other.x1 + box.x0) / 2));
                else if (other.x0 >= box.x1) x1 = Math.min(x1, Math.floor((box.x1 + other.x0) / 2));
            }
        }
        if (hardBounds?.left !== undefined) x0 = Math.max(x0, Math.min(box.x0, hardBounds.left));
        if (hardBounds?.right !== undefined) x1 = Math.min(x1, Math.max(box.x1, hardBounds.right));
    }
    if (scale !== 1) {
        x0 = Math.max(0, Math.round(x0 * scale));
        y0 = Math.max(0, Math.round(y0 * scale));
        x1 = Math.round(x1 * scale);
        y1 = Math.round(y1 * scale);
    }
    return {x0, y0, x1, y1};
}

export function insideMangaBubbleItems(
    bbox: {x0: number; y0: number; x1: number; y1: number},
    pageResults: readonly MangaOcrItem[],
): MangaOcrItem[] {
    const inside: MangaOcrItem[] = [];
    for (const item of pageResults) {
        const b = item.box;
        if (!b || b.width <= 0 || b.height <= 0) continue;
        const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
        if (cx >= bbox.x0 && cx < bbox.x1 && cy >= bbox.y0 && cy < bbox.y1) inside.push(item);
    }
    return inside;
}

/** 漫画气泡若整页已高置信识别足够大字行且内部无遗留未覆盖深色笔画，或空白区域内部几乎无深色笔画，则跳过冗余放大复识。 */
export function shouldSkipMangaBubbleReOcr(
    bbox: {x0: number; y0: number; x1: number; y1: number},
    pageResults: readonly MangaOcrItem[],
    pixels: Uint8ClampedArray,
    pageWidth: number,
    pageHeight: number,
): boolean {
    const inside = insideMangaBubbleItems(bbox, pageResults);
    if (inside.length && !inside.every(item => item.confidence >= .95 && Math.min(item.box.width, item.box.height) >= 24)) return false;
    const ix0 = Math.max(0, Math.floor(bbox.x0) + 2), iy0 = Math.max(0, Math.floor(bbox.y0) + 2);
    const ix1 = Math.min(pageWidth, Math.ceil(bbox.x1) - 2), iy1 = Math.min(pageHeight, Math.ceil(bbox.y1) - 2);
    const covered = inside.map(({box}) => ({x0: box.x - 4, y0: box.y - 4, x1: box.x + box.width + 4, y1: box.y + box.height + 4}));
    const rowCovered: Array<{x0: number; x1: number}> = [];
    const threshold = inside.length ? 12 : 6;
    let inkPixels = 0;
    for (let y = iy0; y < iy1; y++) {
        rowCovered.length = 0;
        for (let i = 0; i < covered.length; i++) {
            const box = covered[i];
            if (y >= box.y0 && y < box.y1) rowCovered.push(box);
        }
        const activeCount = rowCovered.length;
        const rowBase = y * pageWidth;
        for (let x = ix0; x < ix1; x++) {
            const offset = (rowBase + x) * 4;
            if (pixels[offset + 3] < 128 || Math.min(pixels[offset], pixels[offset + 1], pixels[offset + 2]) >= 180) continue;
            let isCovered = false;
            for (let i = 0; i < activeCount; i++) {
                const box = rowCovered[i];
                if (x >= box.x0 && x < box.x1) { isCovered = true; break; }
            }
            if (isCovered) continue;
            if (++inkPixels >= threshold) return false;
        }
    }
    return true;
}

const ICON_OCR_PREFIX_PATTERN = /^(?:(?:\(\s*\)|\([Il1|()[\]{}\s]{2,}\))\s*|[Il|()[\]{}]{3,}\s+)(?=[\p{L}\p{N}])/u;
const RADIO_OCR_PREFIX_PATTERN = /^[oO0○◯●◉◎]\s+(?=[A-Z][a-z]{2,})/u;
const SPACED_SINGLE_LETTER_NOISE = /^[a-z]\s+[a-z]$/u;
const PURE_LATIN_TALL_PATTERN = /\p{Script=Latin}/u;
const CJK_SCRIPT_PATTERN = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/u;

function isPureLatinVerticalText(text: string): boolean {
    return PURE_LATIN_TALL_PATTERN.test(text) && !CJK_SCRIPT_PATTERN.test(text);
}

/** 结合框外 1px 邻域底色与框内 90 分位欧氏色距过滤半透明水印与低对比背景噪点，保留合成纯色测试图与合法浅灰 UI 文本。 */
export function isLowContrastOcrWatermark(
    item: {text: string; confidence: number; box: {x: number; y: number; width: number; height: number}},
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
): boolean {
    if (numericProtection(item.text)) return false;
    const b = item.box;
    if (
        !b || pixels.length !== width * height * 4
        || ![b.x, b.y, b.width, b.height].every(Number.isFinite)
        || b.width < 4 || b.height < 4
    ) return false;
    const x0 = Math.max(0, Math.floor(b.x)), y0 = Math.max(0, Math.floor(b.y));
    const x1 = Math.min(width, Math.ceil(b.x + b.width)), y1 = Math.min(height, Math.ceil(b.y + b.height));
    const bw = x1 - x0, bh = y1 - y0;
    if (bw < 4 || bh < 4) return false;

    const rs: number[] = [], gs: number[] = [], bs: number[] = [];
    const sampleRing = (x: number, y: number) => {
        const o = (y * width + x) * 4;
        if (pixels[o + 3] < 128) return;
        rs.push(pixels[o]); gs.push(pixels[o + 1]); bs.push(pixels[o + 2]);
    };
    const rx0 = Math.max(0, x0 - 1), ry0 = Math.max(0, y0 - 1);
    const rx1 = Math.min(width - 1, x1), ry1 = Math.min(height - 1, y1);
    const stepX = Math.max(1, Math.ceil((rx1 - rx0 + 1) / 32));
    const stepY = Math.max(1, Math.ceil((ry1 - ry0 + 1) / 16));
    for (let x = rx0; x <= rx1; x += stepX) { sampleRing(x, ry0); sampleRing(x, ry1); }
    for (let y = ry0 + stepY; y < ry1; y += stepY) { sampleRing(rx0, y); sampleRing(rx1, y); }
    if (rs.length < 4) return false;
    rs.sort((a, c) => a - c); gs.sort((a, c) => a - c); bs.sort((a, c) => a - c);
    const mid = rs.length >> 1;
    const bgR = rs[mid], bgG = gs[mid], bgB = bs[mid];

    const bgLuma = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
    const ringLumas: number[] = [];
    let ringInliers = 0;
    for (let i = 0; i < rs.length; i++) {
        ringLumas.push(0.299 * rs[i] + 0.587 * gs[i] + 0.114 * bs[i]);
        if (Math.max(Math.abs(rs[i] - bgR), Math.abs(gs[i] - bgG), Math.abs(bs[i] - bgB)) <= 24) ringInliers++;
    }
    ringLumas.sort((a, c) => a - c);
    const ringInlierRatio = ringInliers / rs.length;
    const ringLumaIqr = ringLumas[Math.floor((ringLumas.length - 1) * 0.75)] - ringLumas[Math.floor((ringLumas.length - 1) * 0.25)];

    const inStepX = Math.max(1, Math.ceil(bw / 32));
    const inStepY = Math.max(1, Math.ceil(bh / 16));
    const sampledRows: Array<{samples: Array<{dSq: number; luma: number}>; isDivider: boolean}> = [];
    let dividerRowCount = 0;
    for (let y = y0; y < y1; y += inStepY) {
        const rowR: number[] = [], rowG: number[] = [], rowB: number[] = [];
        for (let x = x0; x < x1; x += inStepX) {
            const o = (y * width + x) * 4;
            if (pixels[o + 3] < 128) continue;
            rowR.push(pixels[o]); rowG.push(pixels[o + 1]); rowB.push(pixels[o + 2]);
        }
        if (!rowR.length) continue;
        let isDivider = false;
        if (rowR.length >= 6) {
            const sR = [...rowR].sort((a, c) => a - c), sG = [...rowG].sort((a, c) => a - c), sB = [...rowB].sort((a, c) => a - c);
            const rm = sR.length >> 1, mr = sR[rm], mg = sG[rm], mb = sB[rm];
            if (Math.max(Math.abs(mr - bgR), Math.abs(mg - bgG), Math.abs(mb - bgB)) >= 18) {
                let uniform = 0;
                for (let i = 0; i < rowR.length; i++) {
                    if (Math.max(Math.abs(rowR[i] - mr), Math.abs(rowG[i] - mg), Math.abs(rowB[i] - mb)) <= 16) uniform++;
                }
                const last = rowR.length - 1;
                const spansEdges = Math.max(Math.abs(rowR[0] - mr), Math.abs(rowG[0] - mg), Math.abs(rowB[0] - mb)) <= 16
                    && Math.max(Math.abs(rowR[last] - mr), Math.abs(rowG[last] - mg), Math.abs(rowB[last] - mb)) <= 16;
                if (spansEdges && uniform >= rowR.length * 0.9) { isDivider = true; dividerRowCount++; }
            }
        }
        const rowSamples: Array<{dSq: number; luma: number}> = [];
        for (let i = 0; i < rowR.length; i++) {
            const r = rowR[i], g = rowG[i], bl = rowB[i];
            const dr = r - bgR, dg = g - bgG, db = bl - bgB;
            rowSamples.push({dSq: dr * dr + dg * dg + db * db, luma: 0.299 * r + 0.587 * g + 0.114 * bl});
        }
        sampledRows.push({samples: rowSamples, isDivider});
    }
    // 仅跳过 1–2px 细水平 UI 分隔线（如 01/04 穿过半透明 Slice ok. 的浅灰横线），避免误跳整块实心区域。
    const skipThinDividers = dividerRowCount > 0 && dividerRowCount <= 2;
    const samples: Array<{dSq: number; luma: number}> = [];
    for (const row of sampledRows) {
        if (skipThinDividers && row.isDivider) continue;
        for (const s of row.samples) samples.push(s);
    }
    if (samples.length < 6) return false;
    samples.sort((a, c) => a.dSq - c.dSq);
    const p90Idx = Math.floor((samples.length - 1) * 0.9);
    const p90 = samples[p90Idx].dSq;
    if (p90 === 0) return false;
    let inkLumaSum = 0;
    for (let i = p90Idx; i < samples.length; i++) inkLumaSum += samples[i].luma;
    const inkLuma = inkLumaSum / (samples.length - p90Idx);
    if (
        p90 < 48 * 48
        || (p90 < 72 * 72 && item.confidence < 0.88)
        || (bgLuma < 110 && inkLuma < bgLuma && p90 < 115 * 115)
        || (bgLuma >= 160 && p90 < 78 * 78)
    ) return true;

    // 3D 模型遮挡膨胀框：贴边大框外环被完全不同材质截断（双峰高离群），或外缘被前景实体大面积截断且未遮挡列同侧 38% 带缺乏高对比正文。
    if (bh >= 44 && bw >= 160 && bw >= bh * 3) {
        if (x0 <= 2 && ringInlierRatio < 0.58 && ringLumaIqr >= 70) return true;
        const checkOccludedEdge = (edgeY: number, bandY0: number, bandY1: number): boolean => {
            const cleanXs: number[] = [];
            let totalCols = 0, protrudingCols = 0;
            for (let x = x0; x < x1; x += inStepX) {
                const eo = (edgeY * width + x) * 4;
                totalCols++;
                const diff = Math.max(Math.abs(pixels[eo] - bgR), Math.abs(pixels[eo + 1] - bgG), Math.abs(pixels[eo + 2] - bgB));
                if (diff >= 48) protrudingCols++;
                else if (diff < 24) cleanXs.push(x);
            }
            if (protrudingCols < totalCols * 0.2 || cleanXs.length < 4) return false;
            let bandSamples = 0, bandInk = 0;
            for (let y = bandY0; y < bandY1; y += inStepY) {
                for (const x of cleanXs) {
                    const o = (y * width + x) * 4;
                    bandSamples++;
                    if (Math.max(Math.abs(pixels[o] - bgR), Math.abs(pixels[o + 1] - bgG), Math.abs(pixels[o + 2] - bgB)) >= 48) bandInk++;
                }
            }
            return bandInk < bandSamples * 0.22;
        };
        const bandH = Math.max(4, Math.floor(bh * 0.38));
        if (checkOccludedEdge(ry1, y1 - bandH, y1) || checkOccludedEdge(ry0, y0, y0 + bandH)) return true;
    }
    return false;
}

/** 清理普通图片中图标误识前缀（如线轴 "(l(l )" 与单选圆 "O "）并剔除低置信孤立碎片。 */
export function sanitizeImageOcrItem<T extends {text: string; confidence: number}>(item: T): T | undefined {
    const trimmed = item.text.trim();
    if (!trimmed || numericProtection(trimmed)) return item;
    const cleaned = trimmed.replace(ICON_OCR_PREFIX_PATTERN, '').replace(RADIO_OCR_PREFIX_PATTERN, '').trim();
    if (item.confidence < 0.85 && SPACED_SINGLE_LETTER_NOISE.test(cleaned)) return;
    if (/^[Il1|()[\]{}\s]+$/u.test(cleaned) && cleaned.length >= 3) return;
    return cleaned === item.text ? item : {...item, text: cleaned};
}

export function filterImageOcrResults(
    results: readonly MangaOcrItem[],
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
): MangaOcrItem[] {
    return results.flatMap(item => {
        if (isLowContrastOcrWatermark(item, pixels, width, height)) return [];
        const cleaned = sanitizeImageOcrItem(item);
        return cleaned ? [cleaned] : [];
    });
}

/** 只给模型已读到拉丁字母且不混 CJK 的低置信竖框尝试反向；数字、注音和日文仍走原批次复识别。 */
export function shouldRotateMangaOcrRetry(
    item: {text: string; confidence: number; box: {x: number; y: number; width: number; height: number}},
    width: number,
    height: number,
): boolean {
    const box = item.box;
    return item.confidence < .9 && box.height > box.width * 1.8 && isPureLatinVerticalText(item.text)
        && [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.x >= 0 && box.y >= 0 && box.width >= 1
        && box.x + box.width <= width && box.y + box.height <= height;
}

/** Huge, extremely tall Latin boxes are rescanned after a quarter turn so a false full-page box cannot erase artwork. */
export function shouldRescanTallMangaLatin(
    item: {text: string; confidence: number; box: {x: number; y: number; width: number; height: number}},
    width: number,
    height: number,
): boolean {
    if (!item || typeof item.text !== 'string' || !item.box) return false;
    const box = item.box, compact = item.text.normalize('NFKC').replace(/[^A-Za-z0-9]/gu, '');
    return /^[A-Za-z0-9\s.,!?;:'’"()\-…]+$/u.test(item.text) && Number.isFinite(item.confidence) && item.confidence >= .65 && item.confidence < .9
        && compact.length >= 4 && compact.length <= 32
        && (compact.match(/[A-Za-z]/gu)?.length ?? 0) >= 4 && box.height >= Math.max(256, height * .55) && box.height >= box.width * 4
        && [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.x >= 0 && box.y >= 0 && box.width >= 1
        && box.x + box.width <= width && box.y + box.height <= height;
}

export interface MangaRubyRescueCrop {
    crop: {x0: number; y0: number; x1: number; y1: number};
    side: {x0: number; y0: number; x1: number; y1: number};
    fontSize: number;
    inkPixels: number;
}
export const rubyKana = /^[\p{Script=Hiragana}\p{Script=Katakana}ー]{2,8}$/u;
const MAX_MANGA_RUBY_CANDIDATES = 128;

/** Only high-contrast kana-like side gutters beside an existing vertical CJK line qualify for a bounded rescue OCR crop. */
export function planMangaRubyRescueCrops(
    page: MangaOcrPage,
    width: number,
    height: number,
    pixels: Uint8ClampedArray,
    knownItems: readonly MangaOcrItem[] = page.results,
    limit = 2,
    candidateItems: readonly MangaOcrItem[] = page.results,
): MangaRubyRescueCrop[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2 || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
        || width <= 0 || height <= 0 || pixels.length !== width * height * 4 || !Array.isArray(page.results) || page.results.length > 4096 || candidateItems.length > 4096) return [];
    const valid = (item: MangaOcrItem) => !!item && typeof item.text === 'string' && !!item.box
        && [item.box.x, item.box.y, item.box.width, item.box.height, item.confidence].every(Number.isFinite)
        && item.confidence >= .65 && item.confidence <= 1 && item.box.x >= 0 && item.box.y >= 0 && item.box.width > 0 && item.box.height > 0
        && item.box.x + item.box.width <= width && item.box.y + item.box.height <= height;
    const vertical: MangaOcrItem[] = [], seen = new Set<string>();
    for (const item of candidateItems) {
        if (!valid(item) || item.box.height < item.box.width * 1.8
            || !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(item.text)
            || Array.from(item.text.trim()).length < 3 || Array.from(item.text.trim()).length > 96) continue;
        const key = JSON.stringify([item.text, item.box.x, item.box.y, item.box.width, item.box.height]);
        if (seen.has(key)) continue;
        seen.add(key);
        vertical.push(item);
    }
    vertical.sort((a, b) => b.box.x - a.box.x || a.box.y - b.box.y);
    vertical.length = Math.min(vertical.length, MAX_MANGA_RUBY_CANDIDATES);
    const plans: MangaRubyRescueCrop[] = [];
    for (const main of vertical) {
        if (plans.length >= limit) break;
        const glyphs = Array.from(main.text.trim()).length, fontSize = Math.min(main.box.width, main.box.height / glyphs);
        if (!Number.isFinite(fontSize) || fontSize < 12 || fontSize > 128) continue;
        const y0 = Math.max(0, Math.floor(main.box.y) - 2), y1 = Math.min(height, Math.ceil(main.box.y + Math.min(main.box.height, fontSize * 3.5)));
        const x0 = Math.min(width, Math.ceil(main.box.x + main.box.width + 2));
        let x1 = Math.min(width, x0 + Math.ceil(fontSize * 1.8));
        for (const other of knownItems) {
            if (other === main || !valid(other)) continue;
            const b = other.box;
            if (b.x > x0 && b.x < x1 && b.y < y1 && b.y + b.height > y0) x1 = Math.min(x1, Math.floor(b.x) - 2);
        }
        const side = {x0, y0, x1, y1};
        if (x1 - x0 < Math.max(8, fontSize * .5) || y1 - y0 < fontSize * 1.5 || (x1 - x0) * (y1 - y0) > 32_768) continue;
        if (knownItems.some(item => valid(item) && rubyKana.test(item.text.trim())
            && Math.min(x1, item.box.x + item.box.width) > Math.max(x0, item.box.x)
            && Math.min(y1, item.box.y + item.box.height) > Math.max(y0, item.box.y))) continue;
        const signature = `${x0},${y0},${x1},${y1}`;
        if (plans.some(plan => {
            const overlap = Math.max(0, Math.min(plan.side.x1, x1) - Math.max(plan.side.x0, x0))
                * Math.max(0, Math.min(plan.side.y1, y1) - Math.max(plan.side.y0, y0));
            return signature === `${plan.side.x0},${plan.side.y0},${plan.side.x1},${plan.side.y1}`
                || overlap >= Math.min((plan.side.x1 - plan.side.x0) * (plan.side.y1 - plan.side.y0), (x1 - x0) * (y1 - y0)) * .6;
        })) continue;
        const samples = [[x0, y0], [Math.floor((x0 + x1 - 1) / 2), y0], [x1 - 1, y0], [x0, Math.floor((y0 + y1 - 1) / 2)],
            [x1 - 1, Math.floor((y0 + y1 - 1) / 2)], [x0, y1 - 1], [Math.floor((x0 + x1 - 1) / 2), y1 - 1], [x1 - 1, y1 - 1]];
        const colors = [[], [], []] as number[][];
        for (const [x, y] of samples) {
            const offset = (y * width + x) * 4;
            if (pixels[offset + 3] < 128) continue;
            for (let channel = 0; channel < 3; channel++) colors[channel].push(pixels[offset + channel]);
        }
        if (colors.some(channel => channel.length < 4)) continue;
        const median = (values: number[]) => { values.sort((a, b) => a - b); return values[Math.floor(values.length / 2)]; };
        const background = colors.map(median);
        let inkPixels = 0, left = x1, top = y1, right = x0, bottom = y0;
        for (let y = y0 + 1; y < y1 - 1; y++) for (let x = x0 + 1; x < x1 - 1; x++) {
            const offset = (y * width + x) * 4;
            if (pixels[offset + 3] < 128) continue;
            const difference = Math.abs(pixels[offset] - background[0]) + Math.abs(pixels[offset + 1] - background[1]) + Math.abs(pixels[offset + 2] - background[2]);
            if (difference < 120) continue;
            inkPixels++; left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
        }
        if (inkPixels < 14 || right - left < 3 || bottom - top < 6) continue;
        const crop = {...side};
        plans.push({crop, side, fontSize, inkPixels});
    }
    return plans.sort((a, b) => b.inkPixels - a.inkPixels).slice(0, limit);
}

const DBNET_MIN_PROB = 0.5 / 255;

/** 直接在 DBNet Float32 概率平面上做八邻域连通域提取，等价于 tensorToCanvas + threshold(0) + findRegions，省去 14MB RGBA 往返。 */
export function extractDbnetRegionsFromProbabilityMap(
    probabilities: Float32Array,
    width: number,
    height: number,
    minArea: number,
): Array<{bbox: {x0: number; y0: number; x1: number; y1: number}; area: number}> {
    const total = width * height;
    const visited = new Uint8Array(total);
    let stack = new Int32Array(Math.min(total, 16384));
    const regions: Array<{bbox: {x0: number; y0: number; x1: number; y1: number}; area: number}> = [];
    for (let start = 0; start < total; start++) {
        if (visited[start] || !(probabilities[start] >= DBNET_MIN_PROB)) continue;
        visited[start] = 1;
        let top = 0;
        stack[top++] = start;
        const minY = (start / width) | 0;
        let minX = start - minY * width, maxX = minX;
        let maxY = minY;
        let area = 0;
        while (top > 0) {
            const flat = stack[--top];
            area++;
            const y = (flat / width) | 0;
            const x = flat - y * width;
            if (x < minX) minX = x;
            else if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
            const ny0 = y > 0 ? y - 1 : 0, ny1 = y + 1 < height ? y + 1 : height - 1;
            const nx0 = x > 0 ? x - 1 : 0, nx1 = x + 1 < width ? x + 1 : width - 1;
            for (let ny = ny0; ny <= ny1; ny++) {
                const row = ny * width;
                for (let nx = nx0; nx <= nx1; nx++) {
                    const next = row + nx;
                    if (next === flat || visited[next] || !(probabilities[next] >= DBNET_MIN_PROB)) continue;
                    visited[next] = 1;
                    if (top === stack.length) {
                        const grown = new Int32Array(Math.min(total, stack.length * 2));
                        grown.set(stack);
                        stack = grown;
                    }
                    stack[top++] = next;
                }
            }
        }
        if (area >= minArea) regions.push({bbox: {x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1}, area});
    }
    return regions;
}

/** 轻量竖向亮度跃变预筛：过滤纯色滚动条/边框/空白窄条，放行含真实字符笔画的 90° 旋转竖排标签。 */
export function hasVerticalTextTransitions(
    data: Uint8ClampedArray,
    pageWidth: number,
    x0: number,
    y0: number,
    boxW: number,
    boxH: number,
): boolean {
    const cols = [x0 + ((boxW * 0.25) | 0), x0 + (boxW >> 1), x0 + ((boxW * 0.75) | 0)];
    let minLum = 255, maxLum = 0, transitions = 0;
    for (const cx of cols) {
        let prev = -1;
        for (let dy = 0; dy < boxH; dy++) {
            const o = ((y0 + dy) * pageWidth + cx) * 4;
            const lum = (77 * data[o] + 150 * data[o + 1] + 29 * data[o + 2]) >>> 8;
            if (lum < minLum) minLum = lum;
            if (lum > maxLum) maxLum = lum;
            if (prev >= 0 && Math.abs(lum - prev) >= 24) transitions++;
            prev = lum;
        }
    }
    return maxLum - minLum >= 36 && transitions >= 4;
}

export function refineDetectedRegions<T extends {bbox: {x0: number; y0: number; x1: number; y1: number}; area: number}>(
    detectionCore: ReturnType<typeof createMangaDetectionCore>,
    rawRegions: readonly T[],
    mapWidth: number,
    mapHeight: number,
    padding: {vertical?: number; horizontal?: number} | undefined,
    scale: number | undefined,
    ticket: object | undefined,
    detectionMap: {data: Float32Array; width: number; height: number} | undefined,
    detectionPixels: HorizontalSplitPixels | undefined,
): T[] {
    const splitEntries = detectionMap && detectionMap.width === mapWidth && detectionMap.height === mapHeight
        ? rawRegions.flatMap(region => {
            const parts = splitHorizontalDetectionBoxWithBounds(region.bbox, {
                probabilities: detectionMap.data,
                mapWidth: detectionMap.width,
                mapHeight: detectionMap.height,
                pixels: detectionPixels,
            });
            return parts.length === 1 && parts[0].bbox === region.bbox && !parts[0].hardBounds
                ? [{region, hardBounds: undefined as HorizontalSplitHardBounds | undefined}]
                : parts.map(part => ({
                    region: {...region, bbox: part.bbox, area: (part.bbox.x1 - part.bbox.x0) * (part.bbox.y1 - part.bbox.y0)},
                    hardBounds: part.hardBounds,
                }));
        })
        : rawRegions.map(region => ({region, hardBounds: undefined as HorizontalSplitHardBounds | undefined}));
    const rawBoxes = splitEntries.map(entry => entry.region.bbox);
    return splitEntries.map(({region, hardBounds}) => {
        const bbox = padMangaOcrDetectionBox(region.bbox, mapWidth, mapHeight, padding, scale, rawBoxes, hardBounds);
        detectionCore.observeRegion(ticket, mapWidth, mapHeight, region.bbox, bbox);
        return {...region, bbox};
    });
}

export interface MangaPageBudget {
    remainingRetries: number;
    remainingRubyRescues: number;
    remainingPreprocessingPixels: number;
}

export function createMangaPageBudget(): MangaPageBudget {
    return {
        remainingRetries: 4,
        remainingRubyRescues: 2,
        remainingPreprocessingPixels: MANGA_DESKEW_PIXEL_BUDGET,
    };
}

export async function runDetectionFrameRecovery(
    records: ReturnType<ReturnType<typeof createMangaDetectionCore>['takeRefinements']>,
    canvas: HTMLCanvasElement | OffscreenCanvas,
    pixels: Uint8ClampedArray,
    page: MangaOcrPage,
    bubbles: NonNullable<MangaOcrPage['bubbles']>,
    recognizeCrop: (crop: OcrCanvas, width: number, height: number) => Promise<MangaOcrItem[]>,
    activeSignal: AbortSignal | undefined,
): Promise<void> {
    if (!records.length) return;
    const protectedGroups = [page.numericEvidence ?? [], ...bubbles.flatMap(bubble => [bubble.results, bubble.numericEvidence ?? []])];
    const prepared = planMangaDetectionRecovery(pixels, canvas.width, canvas.height, records, page.results, protectedGroups);
    if (!prepared.plans.length) return;
    const recovered = await recoverMangaDetectionRegions(page.results, prepared, async bounds => {
        const crop = createOcrCanvas();
        try {
            crop.width = bounds.x1 - bounds.x0;
            crop.height = bounds.y1 - bounds.y0;
            const context = getOcr2dContext(crop, {willReadFrequently: true});
            if (!context) throw new Error('浏览器不支持图片处理');
            context.drawImage(canvas, bounds.x0, bounds.y0, crop.width, crop.height, 0, 0, crop.width, crop.height);
            return await recognizeCrop(crop, crop.width, crop.height);
        } finally {
            crop.width = 0;
            crop.height = 0;
        }
    }, () => assertMangaOcrActive(activeSignal));
    if (recovered.numericEvidence.length) {
        const numericEvidence = [...(page.numericEvidence ?? []), ...recovered.numericEvidence];
        if (numericEvidence.length > 4096) throw new Error('图片数字保护区域过于复杂，已保留原图');
        page.numericEvidence = numericEvidence;
    }
    page.results = recovered.results;
}

export async function runRotatedLabelRecovery(
    parents: readonly MangaOcrItem['box'][],
    canvas: HTMLCanvasElement | OffscreenCanvas,
    pixels: Uint8ClampedArray,
    page: MangaOcrPage,
    bubbles: NonNullable<MangaOcrPage['bubbles']>,
    budget: MangaPageBudget,
    recognizeRotated: (crop: OcrCanvas) => Promise<MangaOcrItem[]>,
    activeSignal: AbortSignal | undefined,
): Promise<void> {
    if (!parents.length) return;
    const checkActive = () => assertMangaOcrActive(activeSignal);
    const protectedItems = [...(page.numericEvidence ?? []), ...bubbles.flatMap(bubble => [...bubble.results, ...(bubble.numericEvidence ?? [])])];
    page.results = await recoverMangaRotatedLabels(pixels, canvas.width, canvas.height, parents, page.results, protectedItems, async parent => {
        const {x, y} = rotatedLabelPadding, width = parent.height + 2 * x, height = parent.width + 2 * y;
        const cost = 2 * width * height;
        if (cost > budget.remainingPreprocessingPixels) return [[], []];
        budget.remainingPreprocessingPixels -= cost;
        const recognize = async (turn: MangaLabelTurn) => {
            checkActive();
            const crop = createOcrCanvas();
            try {
                crop.width = width;
                crop.height = height;
                const context = getOcr2dContext(crop, {willReadFrequently: true});
                if (!context) throw new Error('浏览器不支持图片处理');
                context.fillStyle = '#d2d2d2';
                context.fillRect(0, 0, width, height);
                context.translate(turn === 1 ? x + parent.height : x, turn === 1 ? y : y + parent.width);
                context.rotate(turn * Math.PI / 2);
                context.drawImage(canvas, parent.x, parent.y, parent.width, parent.height, 0, 0, parent.width, parent.height);
                return await recognizeRotated(crop);
            } finally {
                crop.width = 0;
                crop.height = 0;
            }
        };
        return [await recognize(1), await recognize(-1)];
    }, checkActive);
}

/** 两个已有视图完成全页映射后才比较；一致行不读原图，也不占producer的64次尝试。 */
export function proveMangaWordBoundaryPairs(
    page: MangaOcrPage,
    bubbles: NonNullable<MangaOcrPage['bubbles']>,
    width: number,
    height: number,
    readRegion: (roi: {left: number; top: number; width: number; height: number}, max: number) => Uint8ClampedArray | undefined,
    activeSignal: AbortSignal | undefined,
): MangaViewWordBoundaryProof[] {
    if (!page.results.length || !bubbles.length) return [];
    type Item = MangaOcrPage['results'][number];
    const valid = (item: Item) => typeof item.text === 'string' && item.text.length >= 4 && item.text.length <= 128
        && Number.isFinite(item.confidence) && item.confidence >= .65 && item.confidence <= 1
        && !!item.box
        && [item.box.x, item.box.y, item.box.width, item.box.height].every(Number.isFinite)
        && item.box.x >= 0 && item.box.y >= 0 && item.box.width > 0 && item.box.height > 0
        && item.box.x + item.box.width <= width && item.box.y + item.box.height <= height && item.box.width >= item.box.height * 1.5;
    const indexed = new Map<string, Item[]>();
    let wholeCount = 0;
    for (const whole of page.results) {
        if (wholeCount++ >= 4096) break;
        if (!valid(whole)) continue;
        const key = whole.text.replaceAll(' ', '');
        if (key.length < 4 || key.length > 64) continue;
        const matches = indexed.get(key);
        if (matches) matches.push(whole);
        else indexed.set(key, [whole]);
    }
    const budget = createMangaViewWordBoundaryBudget({width, height, read: readRegion}, activeSignal);
    const proofs: MangaViewWordBoundaryProof[] = [];
    let bubbleCount = 0, localCount = 0, comparisons = 0, attempts = 0;
    pairs: for (const bubble of bubbles) {
        if (bubbleCount++ >= 256) break;
        for (const local of bubble.results) {
            if (localCount++ >= 4096) break pairs;
            if (!valid(local)) continue;
            const matches = indexed.get(local.text.replaceAll(' ', ''));
            if (!matches) continue;
            for (const whole of matches) {
                if (comparisons++ >= 16384) break pairs;
                if (!hasMangaViewWordBoundaryDifference(whole.text, local.text)) continue;
                const a = whole.box, b = local.box;
                const overlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
                    * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
                const left = Math.max(0, Math.floor(Math.min(a.x, b.x)) - 2), top = Math.max(0, Math.floor(Math.min(a.y, b.y)) - 2);
                const right = Math.min(width, Math.ceil(Math.max(a.x + a.width, b.x + b.width)) + 2), bottom = Math.min(height, Math.ceil(Math.max(a.y + a.height, b.y + b.height)) + 2);
                if (overlap < Math.max(a.width * a.height, b.width * b.height) * .5 || Math.max(a.height, b.height) > Math.min(a.height, b.height) * 1.8 || right - left > 512 || bottom - top > 128) continue;
                if (attempts++ >= 64) break pairs;
                const proof = budget.prove(whole, local, bubble);
                if (proof) proofs.push(proof);
            }
        }
    }
    return proofs;
}

export interface MangaRetryPassPorts {
    readonly canvas: HTMLCanvasElement | OffscreenCanvas;
    readonly page: MangaOcrPage;
    readonly detectedBoxes: readonly MangaOcrItem['box'][];
    readonly detectionCore: ReturnType<typeof createMangaDetectionCore> | undefined;
    readonly budget: MangaPageBudget;
    readonly activeSignal: AbortSignal | undefined;
    readonly activeProfile: 'manga' | 'image';
    readonly deskewSource?: {data: Uint8ClampedArray; width: number; height: number; offsetX: number; offsetY: number};
    readonly recognizeCanvas: (canvas: OcrCanvas) => Promise<MangaOcrPage>;
    readonly recognizeBoxes: (canvas: OcrCanvas, boxes: MangaOcrItem['box'][]) => Promise<MangaOcrItem[]>;
    readonly recognizeRotated180: (canvas: HTMLCanvasElement | OffscreenCanvas, box: MangaOcrItem['box']) => Promise<MangaOcrItem[]>;
    readonly checkInferenceFailure: () => void;
}

export async function runMangaRetryAndDeskewPass(ports: MangaRetryPassPorts): Promise<MangaOcrPage> {
    const {canvas, page, detectedBoxes, detectionCore, budget, activeSignal, activeProfile, deskewSource} = ports;
    // 替换、瓦片去重和局部候选之间可能丢失原始数值；仅保留物理证据，不增加推理。
    const numericEvidence: MangaOcrItem[] = [];
    const preserve = (item: MangaOcrItem) => {
        if (!numericProtection(item.text?.replace(/\s+/gu, ' ').trim() ?? '')) return;
        if (numericEvidence.length >= 4096) throw new Error('图片数字保护区域过于复杂，已保留原图');
        numericEvidence.push(item);
    };
    page.results.forEach(preserve);

    const rotatedLatin = page.results.filter(item => shouldRescanTallMangaLatin(item, canvas.width, canvas.height))
        .sort((a, b) => b.box.height / b.box.width - a.box.height / a.box.width).slice(0, 2);
    for (const item of rotatedLatin) {
        if (!budget.remainingRetries) break;
        const box = item.box, sourceWidth = Math.max(1, Math.round(box.width)), sourceHeight = Math.max(1, Math.round(box.height)), sourcePixels = sourceWidth * sourceHeight;
        if (sourcePixels > budget.remainingPreprocessingPixels) continue;
        budget.remainingRetries--;
        budget.remainingPreprocessingPixels -= sourcePixels;
        const rotated = createOcrCanvas();
        try {
            rotated.width = sourceHeight;
            rotated.height = sourceWidth;
            const ctx = getOcr2dContext(rotated, {willReadFrequently: true});
            if (!ctx) continue;
            ctx.translate(rotated.width, 0);
            ctx.rotate(Math.PI / 2);
            ctx.drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, sourceWidth, sourceHeight);
            assertMangaOcrActive(activeSignal);
            const rescanned = await ports.recognizeCanvas(rotated);
            assertMangaOcrActive(activeSignal);
            ports.checkInferenceFailure();
            const compact = (text: string) => text.normalize('NFKC').replace(/[^A-Za-z0-9]/gu, '').toUpperCase();
            const candidate = rescanned.results.filter(result => {
                if (detectionCore?.rejects(result.box)) return false;
                const text = result.text?.trim() ?? '', candidateCompact = compact(text), candidateBox = result.box;
                if (!/^[A-Za-z0-9\s.,!?;:'’"()\-…]+$/u.test(text) || !Number.isFinite(result.confidence)
                    || result.confidence < .9 || result.confidence < item.confidence + .15 || candidateCompact.length < 4 || candidateCompact.length > 32
                    || (candidateCompact.match(/[A-Za-z]/gu)?.length ?? 0) < 4
                    || !candidateBox || ![candidateBox.x, candidateBox.y, candidateBox.width, candidateBox.height].every(Number.isFinite)
                    || candidateBox.width <= candidateBox.height * 1.5 || candidateBox.x < 0 || candidateBox.y < 0
                    || candidateBox.x + candidateBox.width > rotated.width || candidateBox.y + candidateBox.height > rotated.height) return false;
                return candidateBox.width * candidateBox.height <= rotated.width * rotated.height * .4;
            }).sort((a, b) => b.confidence - a.confidence)[0];
            if (candidate) {
                const mapped = {
                    ...candidate,
                    box: {x: box.x + candidate.box.y, y: box.y + sourceHeight - candidate.box.x - candidate.box.width, width: candidate.box.height, height: candidate.box.width},
                };
                const index = page.results.indexOf(item);
                if (index >= 0) page.results[index] = mapped;
                preserve(mapped);
            }
        } finally {
            rotated.width = 0;
            rotated.height = 0;
        }
    }

    // 批量裁切会把不同宽度补齐；只对已有低置信竖列有界复识别，不再运行检测或新增框。
    const weak = page.results.filter(item => item.confidence < .9 && item.box.height > item.box.width * 1.8)
        .sort((a, b) => a.confidence - b.confidence).slice(0, budget.remainingRetries);
    const replacements = new Map<MangaOcrItem, MangaOcrItem | undefined>();
    const rotatedReplaced = new Set<MangaOcrItem>();
    if (weak.length) {
        assertMangaOcrActive(activeSignal);
        budget.remainingRetries -= weak.length;
        const rotating = weak.filter(item => {
            if (!shouldRotateMangaOcrRetry(item, canvas.width, canvas.height)) return false;
            const pixels = Math.round(item.box.width) * Math.round(item.box.height);
            if (pixels > budget.remainingPreprocessingPixels) return false;
            budget.remainingPreprocessingPixels -= pixels;
            return true;
        });
        const straight = weak.filter(item => !rotating.includes(item));
        const retried = straight.length ? await ports.recognizeBoxes(canvas, straight.map(item => item.box)) : [];
        assertMangaOcrActive(activeSignal);
        ports.checkInferenceFailure();
        // SDK 对高窄框只固定转一侧；另一侧拉丁边注复用原框的一次重试，不增加页预算。
        for (const item of rotating) retried.push(...await ports.recognizeRotated180(canvas, item.box));
        // 只接受映回本次待重试原框的证据；异常无关框不能阻挡其他文字。
        retried.forEach(candidate => {
            if (weak.some(item => candidate.box.x === item.box.x && candidate.box.y === item.box.y
                && candidate.box.width === item.box.width && candidate.box.height === item.box.height)) preserve(candidate);
        });
        for (const item of weak) {
            const found = retried.find(candidate =>
                candidate.box.x === item.box.x && candidate.box.y === item.box.y && candidate.box.width === item.box.width
                && candidate.box.height === item.box.height && candidate.confidence >= item.confidence + .05);
            replacements.set(item, found);
            if (found && rotating.includes(item)) rotatedReplaced.add(item);
        }
    }

    // 检测阶段已捕获但被 SDK 默认逆时针旋转丢弃（置信度不足）的 90° CCW 竖向拉丁标注，补跑 180° 翻转复识别。
    const recoveredTall: MangaOcrItem[] = [];
    if (budget.remainingRetries > 0 && detectedBoxes.length) {
        const missedTall = detectedBoxes.filter(box =>
            [box.x, box.y, box.width, box.height].every(Number.isFinite)
            && box.x >= 0 && box.y >= 0 && box.width >= 10 && box.height >= 40
            && box.height > box.width * 1.8
            && box.x + box.width <= canvas.width && box.y + box.height <= canvas.height
            && !detectionCore?.rejects(box)
            && !page.results.some(item => {
                const b = item.box;
                const inter = Math.max(0, Math.min(box.x + box.width, b.x + b.width) - Math.max(box.x, b.x))
                    * Math.max(0, Math.min(box.y + box.height, b.y + b.height) - Math.max(box.y, b.y));
                return inter >= Math.min(box.width * box.height, b.width * b.height) * .5;
            }),
        ).sort((a, b) => b.height / b.width - a.height / a.width);
        for (const box of missedTall) {
            if (!budget.remainingRetries) break;
            const boxW = Math.round(box.width), boxH = Math.round(box.height), boxPixels = boxW * boxH;
            if (boxPixels > budget.remainingPreprocessingPixels) continue;
            if (deskewSource && deskewSource.data.length === deskewSource.width * deskewSource.height * 4) {
                const rx = Math.min(Math.floor(box.x), canvas.width - boxW), ry = Math.min(Math.floor(box.y), canvas.height - boxH);
                if (!hasVerticalTextTransitions(deskewSource.data, deskewSource.width, deskewSource.offsetX + rx, deskewSource.offsetY + ry, boxW, boxH)) continue;
            }
            budget.remainingRetries--;
            budget.remainingPreprocessingPixels -= boxPixels;
            const candidates = await ports.recognizeRotated180(canvas, box);
            const best = candidates.find(candidate => candidate.confidence >= .8 && isPureLatinVerticalText(candidate.text));
            if (best) {
                const tagged: MangaOcrItem = activeProfile === 'image' ? {...best, quarterTurn: 1} : best;
                recoveredTall.push(tagged);
                preserve(tagged);
            }
        }
    }

    // 浅底长行的倾斜会把真实字高压到48px输入的一小部分；优先直读整图 RGBA 估角，仅在真正倾斜时分配旋转画布。
    for (const item of page.results.filter(item => item.confidence < .99).sort((a, b) => a.confidence - b.confidence)) {
        if (!budget.remainingRetries) break;
        const box = item.box, width = Math.round(box.width), height = Math.round(box.height), pixels = width * height;
        if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.x < 0 || box.y < 0
            || box.x + box.width > canvas.width || box.y + box.height > canvas.height || width < 120 || height < 20 || width / height < 2.5
            || pixels > budget.remainingPreprocessingPixels) continue;
        budget.remainingPreprocessingPixels -= pixels;
        assertMangaOcrActive(activeSignal);
        let plan: ReturnType<typeof planMangaOcrDeskew>;
        let crop: OcrCanvas | undefined;
        if (deskewSource && deskewSource.data.length === deskewSource.width * deskewSource.height * 4) {
            const rx = Math.min(Math.floor(box.x), canvas.width - width), ry = Math.min(Math.floor(box.y), canvas.height - height);
            plan = planMangaOcrDeskew(deskewSource.data, deskewSource.width, deskewSource.offsetX + rx, deskewSource.offsetY + ry, width, height);
            if (!plan) continue;
        } else {
            crop = createOcrCanvas();
            try {
                crop.width = width;
                crop.height = height;
                const ctx = getOcr2dContext(crop, {willReadFrequently: true});
                if (!ctx) throw new Error('浏览器不支持图片处理');
                ctx.fillStyle = 'white';
                ctx.fillRect(0, 0, width, height);
                ctx.drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, width, height);
                plan = planMangaOcrDeskew(ctx.getImageData(0, 0, width, height).data, width, height);
                if (!plan) { crop.width = 0; crop.height = 0; continue; }
            } catch (error) { crop.width = 0; crop.height = 0; throw error; }
        }
        const rotatedPixels = plan.width * plan.height;
        if (rotatedPixels > budget.remainingPreprocessingPixels) { if (crop) { crop.width = 0; crop.height = 0; } continue; }
        budget.remainingPreprocessingPixels -= rotatedPixels;
        const ownedCrop = crop ?? createOcrCanvas(), rotated = createOcrCanvas(), trimmed = createOcrCanvas();
        try {
            if (!crop) {
                ownedCrop.width = width;
                ownedCrop.height = height;
                const ctx = getOcr2dContext(ownedCrop, {willReadFrequently: true});
                if (!ctx) throw new Error('浏览器不支持图片处理');
                ctx.fillStyle = 'white';
                ctx.fillRect(0, 0, width, height);
                ctx.drawImage(canvas, box.x, box.y, box.width, box.height, 0, 0, width, height);
            }
            rotated.width = plan.width;
            rotated.height = plan.height;
            const rc = getOcr2dContext(rotated, {willReadFrequently: true});
            if (!rc) throw new Error('浏览器不支持图片处理');
            rc.fillStyle = 'white';
            rc.fillRect(0, 0, rotated.width, rotated.height);
            rc.translate(rotated.width / 2, rotated.height / 2);
            rc.rotate(-plan.radians);
            rc.drawImage(ownedCrop, -width / 2, -height / 2);
            const trim = trimMangaOcrDeskew(rc.getImageData(0, 0, rotated.width, rotated.height).data, rotated.width, rotated.height, height);
            if (!trim) continue;
            trimmed.width = trim.width;
            trimmed.height = trim.height;
            const tc = getOcr2dContext(trimmed, {willReadFrequently: true});
            if (!tc) throw new Error('浏览器不支持图片处理');
            tc.fillStyle = 'white';
            tc.fillRect(0, 0, trim.width, trim.height);
            tc.drawImage(rotated, trim.x, trim.y, trim.width, trim.height, 0, 0, trim.width, trim.height);
            assertMangaOcrActive(activeSignal);
            budget.remainingRetries--;
            const [candidate] = await ports.recognizeBoxes(trimmed, [{x: 0, y: 0, width: trim.width, height: trim.height}]);
            assertMangaOcrActive(activeSignal);
            ports.checkInferenceFailure();
            if (candidate && candidate.box.x === 0 && candidate.box.y === 0 && candidate.box.width === trim.width && candidate.box.height === trim.height)
                preserve({...candidate, box: item.box});
            if (candidate && candidate.box.x === 0 && candidate.box.y === 0 && candidate.box.width === trim.width && candidate.box.height === trim.height
                && ((candidate.confidence >= .99 && candidate.confidence >= item.confidence + .01)
                    || (candidate.confidence >= .94 && candidate.confidence >= item.confidence + .05))) {
                replacements.set(item, {...candidate, box: item.box});
            }
        } finally {
            ownedCrop.width = 0;
            ownedCrop.height = 0;
            rotated.width = 0;
            rotated.height = 0;
            trimmed.width = 0;
            trimmed.height = 0;
        }
    }

    const mergedResults: MangaOcrItem[] = [
        ...page.results.map(item => {
            const next: MangaOcrItem = replacements.get(item) ?? item;
            if (activeProfile === 'image' && !next.quarterTurn && next.box.height > next.box.width * 2.5
                && isPureLatinVerticalText(next.text) && next.text.replace(/[^A-Za-z]/gu, '').length >= 4) {
                return {...next, quarterTurn: (rotatedReplaced.has(item) ? 1 : -1) as 1 | -1};
            }
            return next;
        }),
        ...recoveredTall,
    ];
    return {...page, results: mergedResults.filter(item => !detectionCore?.rejects(item.box)), ...(numericEvidence.length ? {numericEvidence} : {})};
}

export async function runBubbleReOcrPass(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    pixels: Uint8ClampedArray,
    boxes: ReadonlyArray<{x0: number; y0: number; x1: number; y1: number}>,
    page: MangaOcrPage,
    recognizeManga: (bubbleCanvas: OcrCanvas) => Promise<MangaOcrPage>,
    signal: AbortSignal | undefined,
): Promise<NonNullable<MangaOcrPage['bubbles']>> {
    const bubbles: NonNullable<MangaOcrPage['bubbles']> = [];
    const pending: Array<{
        bbox: {x0: number; y0: number; x1: number; y1: number};
        width: number;
        height: number;
        scaledW: number;
        scaledH: number;
        results: MangaOcrItem[];
        numericEvidence: MangaOcrItem[];
    }> = [];
    for (const bbox of boxes) {
        assertMangaOcrActive(signal);
        const width = bbox.x1 - bbox.x0, height = bbox.y1 - bbox.y0;
        if (![bbox.x0, bbox.y0, bbox.x1, bbox.y1].every(Number.isFinite) || width <= 0 || height <= 0) continue;
        if (shouldSkipMangaBubbleReOcr(bbox, page.results, pixels, canvas.width, canvas.height)) {
            if (insideMangaBubbleItems(bbox, page.results).length) bubbles.push({bbox, results: []});
            continue;
        }
        const scale = Math.min(3, 1536 / Math.max(width, height));
        pending.push({
            bbox,
            width,
            height,
            scaledW: Math.max(1, Math.round(width * scale)),
            scaledH: Math.max(1, Math.round(height * scale)),
            results: [],
            numericEvidence: [],
        });
    }
    if (!pending.length) return bubbles;

    const ATLAS_MAX_SIDE = 2048;
    const ATLAS_GAP = 8;
    let atlasCanvas: OcrCanvas | undefined, atlasCtx: OcrCanvas2dContext | null = null;
    try {
        let index = 0;
        while (index < pending.length) {
            assertMangaOcrActive(signal);
            const packed: Array<{entry: typeof pending[number]; x: number; y: number}> = [];
            let curX = 0, curY = 0, rowH = 0, maxX = 0, maxY = 0;
            while (index < pending.length) {
                const entry = pending[index]!;
                let nextX = curX;
                let nextY = curY;
                let nextRowH = rowH;
                if (packed.length > 0 && nextX + entry.scaledW > ATLAS_MAX_SIDE) {
                    nextX = 0;
                    nextY += rowH + ATLAS_GAP;
                    nextRowH = 0;
                }
                if (packed.length > 0 && nextY + entry.scaledH > ATLAS_MAX_SIDE) break;
                packed.push({entry, x: nextX, y: nextY});
                curX = nextX + entry.scaledW + ATLAS_GAP;
                curY = nextY;
                rowH = Math.max(nextRowH, entry.scaledH);
                const right = nextX + entry.scaledW;
                const bottom = nextY + entry.scaledH;
                if (right > maxX) maxX = right;
                if (bottom > maxY) maxY = bottom;
                index++;
            }
            const atlasW = Math.max(1, maxX);
            const atlasH = Math.max(1, maxY);
            if (!atlasCanvas) {
                atlasCanvas = createOcrCanvas();
                atlasCtx = getOcr2dContext(atlasCanvas, {willReadFrequently: true});
                if (!atlasCtx) throw new Error('浏览器不支持图片处理');
            }
            atlasCanvas.width = atlasW;
            atlasCanvas.height = atlasH;
            if (packed.length > 1) {
                atlasCtx!.fillStyle = '#fff';
                atlasCtx!.fillRect(0, 0, atlasW, atlasH);
            }
            atlasCtx!.imageSmoothingEnabled = true;
            atlasCtx!.imageSmoothingQuality = 'high';
            for (const slot of packed) {
                atlasCtx!.drawImage(canvas, slot.entry.bbox.x0, slot.entry.bbox.y0, slot.entry.width, slot.entry.height, slot.x, slot.y, slot.entry.scaledW, slot.entry.scaledH);
            }
            const result = await recognizeManga(atlasCanvas);
            const assign = (item: MangaOcrItem, target: 'results' | 'numericEvidence') => {
                const cx = item.box.x + item.box.width / 2;
                const cy = item.box.y + item.box.height / 2;
                const slot = packed.find(s => cx >= s.x && cx < s.x + s.entry.scaledW && cy >= s.y && cy < s.y + s.entry.scaledH);
                if (!slot) return;
                const sx = slot.entry.scaledW / slot.entry.width;
                const sy = slot.entry.scaledH / slot.entry.height;
                const x0 = Math.max(slot.x, item.box.x);
                const y0 = Math.max(slot.y, item.box.y);
                const x1 = Math.min(slot.x + slot.entry.scaledW, item.box.x + item.box.width);
                const y1 = Math.min(slot.y + slot.entry.scaledH, item.box.y + item.box.height);
                slot.entry[target].push({
                    ...item,
                    box: {
                        x: slot.entry.bbox.x0 + (x0 - slot.x) / sx,
                        y: slot.entry.bbox.y0 + (y0 - slot.y) / sy,
                        width: Math.max(0, (x1 - x0) / sx),
                        height: Math.max(0, (y1 - y0) / sy),
                    },
                });
            };
            for (const item of result.results) assign(item, 'results');
            for (const item of result.numericEvidence ?? []) assign(item, 'numericEvidence');
            for (const slot of packed) {
                bubbles.push({
                    bbox: slot.entry.bbox,
                    results: slot.entry.results,
                    ...(slot.entry.numericEvidence.length ? {numericEvidence: slot.entry.numericEvidence} : {}),
                });
            }
        }
    } finally {
        if (atlasCanvas) {
            atlasCanvas.width = 0;
            atlasCanvas.height = 0;
        }
    }
    return bubbles;
}

export async function runRubyRescuePass(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    page: MangaOcrPage,
    bubbles: NonNullable<MangaOcrPage['bubbles']>,
    budget: MangaPageBudget,
    recognizeManga: (crop: OcrCanvas) => Promise<MangaOcrPage>,
    signal: AbortSignal | undefined,
    reserveRubyRescue: (sourcePixels: number) => boolean,
): Promise<void> {
    const knownItems = [...page.results, ...bubbles.flatMap(bubble => bubble.results)];
    const rubyRescues = planMangaRubyRescueCrops(page, width, height, pixels, knownItems, budget.remainingRubyRescues, knownItems);
    for (const rescue of rubyRescues) {
        assertMangaOcrActive(signal);
        const sourceWidth = rescue.crop.x1 - rescue.crop.x0, sourceHeight = rescue.crop.y1 - rescue.crop.y0, sourcePixels = sourceWidth * sourceHeight;
        if (!reserveRubyRescue(sourcePixels)) break;
        const crop = createOcrCanvas();
        try {
            const scale = Math.min(3, 1536 / Math.max(sourceWidth, sourceHeight));
            crop.width = Math.max(1, Math.round(sourceWidth * scale));
            crop.height = Math.max(1, Math.round(sourceHeight * scale));
            const ctx = getOcr2dContext(crop, {willReadFrequently: true});
            if (!ctx) continue;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(canvas, rescue.crop.x0, rescue.crop.y0, sourceWidth, sourceHeight, 0, 0, crop.width, crop.height);
            let recovered: MangaOcrPage;
            try {
                recovered = await recognizeManga(crop);
                assertMangaOcrActive(signal);
            } catch {
                assertMangaOcrActive(signal);
                continue;
            }
            const sx = crop.width / sourceWidth, sy = crop.height / sourceHeight;
            for (const candidate of recovered.results) {
                const text = candidate.text.trim();
                if (!rubyKana.test(text) || candidate.confidence < .8
                    || ![candidate.box.x, candidate.box.y, candidate.box.width, candidate.box.height].every(Number.isFinite)
                    || candidate.box.width <= 0 || candidate.box.height <= candidate.box.width * 1.2) continue;
                const box = {
                    x: rescue.crop.x0 + candidate.box.x / sx,
                    y: rescue.crop.y0 + candidate.box.y / sy,
                    width: candidate.box.width / sx,
                    height: candidate.box.height / sy,
                };
                if (box.x < rescue.side.x0 - 1 || box.y < rescue.side.y0 - 1 || box.x + box.width > rescue.side.x1 + 1
                    || box.y + box.height > rescue.side.y1 + 1 || box.width > rescue.fontSize * 1.05 || box.height > rescue.fontSize * 3.5) continue;
                const duplicate = knownItems.some(item => {
                    if (typeof item.text !== 'string' || !item.text.replace(/\s+/gu, '').includes(text)) return false;
                    const other = item.box;
                    if (!other || ![other.x, other.y, other.width, other.height].every(Number.isFinite) || other.width <= 0 || other.height <= 0) return false;
                    const intersection = Math.max(0, Math.min(box.x + box.width, other.x + other.width) - Math.max(box.x, other.x))
                        * Math.max(0, Math.min(box.y + box.height, other.y + other.height) - Math.max(box.y, other.y));
                    return intersection >= Math.min(box.width * box.height, other.width * other.height) * .4;
                });
                if (duplicate) continue;
                const restored = {...candidate, text, box};
                page.results.push(restored);
                knownItems.push(restored);
            }
        } finally {
            crop.width = 0;
            crop.height = 0;
        }
    }
}

export interface MangaOriginalSource {
    readonly image: ImageBitmap | HTMLImageElement;
    readonly width: number;
    readonly height: number;
    readonly identity?: {readonly src: string; readonly currentSrc: string};
}

/** 供本页私有质量规划共用原图/预算；不保留整页alpha副本，失败尝试也不返还已扣读回成本。 */
export function readOcrSourceRegion(
    source: MangaOriginalSource | undefined,
    region: {left: number; top: number; width: number; height: number},
    maxPixels: number,
    budget: MangaPageBudget,
    activeSignal: AbortSignal | undefined,
): Uint8ClampedArray | undefined {
    if (!source) return;
    const {left, top, width, height} = region, image = source.image;
    const actualWidth = 'naturalWidth' in image ? (image.naturalWidth || image.width) : image.width;
    const actualHeight = 'naturalHeight' in image ? (image.naturalHeight || image.height) : image.height;
    const sameIdentity = !source.identity || ('naturalWidth' in image && image.src === source.identity.src && image.currentSrc === source.identity.currentSrc);
    if (![left, top, width, height, maxPixels].every(Number.isSafeInteger) || left < 0 || top < 0 || width <= 0 || height <= 0 || maxPixels <= 0 || maxPixels > 131072
        || left + width > source.width || top + height > source.height || width * height > maxPixels || width * height > budget.remainingPreprocessingPixels
        || actualWidth !== source.width || actualHeight !== source.height || !sameIdentity) return;
    budget.remainingPreprocessingPixels -= width * height;
    assertMangaOcrActive(activeSignal);
    const crop = createOcrCanvas();
    try {
        crop.width = width;
        crop.height = height;
        const context = getOcr2dContext(crop, {willReadFrequently: true});
        if (!context) throw new Error('浏览器不支持图片处理');
        context.drawImage(image, left, top, width, height, 0, 0, width, height);
        assertMangaOcrActive(activeSignal);
        return context.getImageData(0, 0, width, height).data;
    } finally {
        crop.width = 0;
        crop.height = 0;
    }
}

/** 透明像素仅在识别画布与直读副本上按前景亮度合成对比底色，原像素保持未修改。 */
export function compositeOcrAlphaBackground(
    context: OcrCanvas2dContext,
    width: number,
    height: number,
    sourceData: Uint8ClampedArray,
    alphaBackground: number,
): Uint8ClampedArray {
    const previousComposite = context.globalCompositeOperation;
    try {
        context.globalCompositeOperation = 'destination-over';
        context.fillStyle = alphaBackground === 0 ? '#000' : '#fff';
        context.fillRect(0, 0, width, height);
    } finally {
        context.globalCompositeOperation = previousComposite;
    }
    const directRgba = new Uint8ClampedArray(sourceData);
    for (let i = 0; i < directRgba.length; i += 4) {
        const a = directRgba[i + 3];
        if (a === 255) continue;
        const o = a / 255, bg = alphaBackground * (1 - o);
        directRgba[i] = directRgba[i] * o + bg;
        directRgba[i + 1] = directRgba[i + 1] * o + bg;
        directRgba[i + 2] = directRgba[i + 2] * o + bg;
        directRgba[i + 3] = 255;
    }
    return directRgba;
}

