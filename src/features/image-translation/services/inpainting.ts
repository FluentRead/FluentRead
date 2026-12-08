/**
 * @file src/features/image-translation/services/inpainting.ts
 * 文件职责：依据有效 OCR 文本框在像素缓冲区中修复原文字，保留修复区域以外的图像内容。
 * 主要内容：按源行框及有界边缘修补，非透明保护路径先感知不透明按钮/输入框锐利边沿、一像素细边框与相邻图标缝隙，将扩边夹紧在控件内部，避免切坏胶囊边角或下拉箭头；提供与实际蒙版一致的碰撞判断和最小脏矩形归并，保留行间图案；相接簇用链表连接成员后一次展开，避免重复复制和参数展开；已确认低 alpha 行段既不可写也不可作为扩散背景，隔离无种子的原字岛时显式拒绝；纯色边界省去队列，紧凑控件在成对内边纯色且外边触及边框跳变时直接平滑填满内底色，消除彩色按钮缺口与白底按钮灰晕；独立不透明矩形在完整边界符合平滑渐变时重建渐变，避免扩散造成条纹；共享渐变规划只在完整外周匹配且内部不含透明像素时冻结颜色，失败不写入，供漫画按原清字框复用；默认保留输入，也可显式复用调用方独占的像素缓冲。
 * 模块边界：本模块是无 DOM、无网络的轻量像素算法，不进行 OCR 或译文绘制，也不宣称能够重建复杂纹理；输入和输出保持原图尺寸，无保护参数时保持原有无边界行为；保护路径失败由调用方在发布前撤回。
 * 细线背景：在原纯色与渐变规则之后，按单次修补共享的预付面积预算验证细线背景；只在完整不透明蒙版内采用源线条与横截面计划，保留已确认背景，少量跨度外像素仍走原扩散；透明保护路径保持原样。
 * 旋转短标签：独立物理字框可先验证书脊的逐列底色和真实墨迹，原清字蒙版与保护规则继续生效。
 * 斜向背景：独立窄横排框中的不透明背景经原图四边确认方向后沿斜边修补，整图共享独立工作预算。
 * 近纯色 JPEG 重建：常规精确纯色/渐变/细线/斜向规则未命中时，对不透明非保护簇调用 imageBackgroundRepair 验证单像素外周与二像素外环的近纯色统计，使用内点均值安全填平并对紧邻外周的孤立裁切残墨做有界连通清理；可选收集扩展脏矩形供 Canvas 局部上传。
 * 普通扩散：窄横排框外沿的突变色只在相邻三层底色一致、且突变未向框内连续延伸时用作替换采样候选。仅改变扩散读取的颜色，不写外沿，避免被识别框切到的描边在框内扩散成色带。
 */
import type {OcrLine} from '@/src/shared/image/types';
import type {ImageTextRegion} from '../paragraphs';
import {ImageAlphaProtectionUnavailableError,type MangaAlphaProtection} from './mangaAlphaProtection';
import {IMAGE_RULED_REPAIR_LIMITS,planImageRuledTextRepair} from './ruledTextRepair';
import {planImageFlatTextRepair} from './flatTextRepair';
import {IMAGE_DIRECTIONAL_REPAIR_BUDGET,repairDirectionalImageBackground} from './directionalTextRepair';
import {repairNearFlatImageCluster} from './imageBackgroundRepair';

interface MaskRectangle {
    left: number;
    top: number;
    right: number;
    bottom: number;
    rotatedSource?: OcrLine['bbox'];
    clamp?: OcrLine['bbox'];
}

interface BoundarySampleBudget {
    readonly rectangles: MaskRectangle[];
    pixels: number;
    comparisons: number;
}

interface BoundarySampleRows {
    top?: Uint8ClampedArray;
    bottom?: Uint8ClampedArray;
}

function rgbDistance(pixels: Uint8ClampedArray, a: number, b: number): number {
    return Math.abs(pixels[a] - pixels[b]) + Math.abs(pixels[a + 1] - pixels[b + 1])
        + Math.abs(pixels[a + 2] - pixels[b + 2]);
}

/** 外沿单点颜色不足以作证。只在同一侧有多处薄突变，且外侧颜色能互证时冻结采样行。 */
function sampleBoundaryRow(pixels: Uint8ClampedArray, start: number, width: number, step: number): Uint8ClampedArray | undefined {
    let samples: Uint8ClampedArray | undefined;
    let count = 0;
    for (let x = 0; x < width; x++) {
        const first = start + x * 4;
        const a = first + step, b = a + step, c = b + step;
        if (rgbDistance(pixels, a, b) > 36 || rgbDistance(pixels, b, c) > 36 || rgbDistance(pixels, a, c) > 36
            || rgbDistance(pixels, first, a) < 108 || rgbDistance(pixels, first, b) < 108 || rgbDistance(pixels, first, c) < 108
            || (rgbDistance(pixels, first, first - step) < 72 && rgbDistance(pixels, first, first - step * 2) < 72)) continue;
        // 两侧角点照读原图，便于扩散循环沿用局部横坐标。
        samples ??= pixels.slice(start - 4, start + (width + 1) * 4);
        for (let channel = 0; channel < 3; channel++) {
            const p = pixels[a + channel], q = pixels[b + channel], r = pixels[c + channel];
            samples[(x + 1) * 4 + channel] = p + q + r - Math.min(p, q, r) - Math.max(p, q, r);
        }
        count++;
    }
    return count >= 4 ? samples : undefined;
}

function planBoundarySampleRows(pixels: Uint8ClampedArray, imageWidth: number, imageHeight: number, box: MaskRectangle,
    budget: BoundarySampleBudget): BoundarySampleRows | undefined {
    const width = box.right - box.left, height = box.bottom - box.top;
    if (width < 16 || width > 1536 || height < 8 || height > 96 || width < height || width * height > 98_304) return;
    const left = box.left - 4, top = box.top - 4, right = box.right + 4, bottom = box.bottom + 4;
    const area = (right - left) * (bottom - top);
    if (left < 0 || top < 0 || right > imageWidth || bottom > imageHeight || area > budget.pixels) return;
    // 原位修补允许其他框已改变；所有外侧取样必须避开任何其他待擦除框。
    for (const other of budget.rectangles) {
        if (--budget.comparisons < 0) return;
        if (other !== box && other.left < right && other.right > left && other.top < bottom && other.bottom > top) return;
    }
    budget.pixels -= area;
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
        if (pixels[(y * imageWidth + x) * 4 + 3] !== 255) return;
    }
    const step = imageWidth * 4;
    const upper = sampleBoundaryRow(pixels, ((box.top - 1) * imageWidth + box.left) * 4, width, -step);
    const lower = sampleBoundaryRow(pixels, (box.bottom * imageWidth + box.left) * 4, width, step);
    return upper || lower ? {top: upper, bottom: lower} : undefined;
}

function union(a: MaskRectangle, b: MaskRectangle): MaskRectangle {
    return {left: Math.min(a.left, b.left), top: Math.min(a.top, b.top),
        right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom)};
}

function clusters(rectangles: MaskRectangle[]): MaskRectangle[][] {
    if (rectangles.length <= 1) return rectangles.length === 0 ? [] : [[rectangles[0]]];
    type Member = {rectangle: MaskRectangle; next?: Member};
    type ClusterGroup = {bounds: MaskRectangle; head: Member; tail: Member; order: number};
    // 沿左边界扫描线归并相接/重叠簇，链表挂接成员避免大簇反复复制，并在包围盒扩张时迭代收敛。
    let current: ClusterGroup[] = rectangles.map((rect, index) => {
        const node: Member = {rectangle: rect};
        return {bounds: rect, head: node, tail: node, order: index};
    });
    while (current.length > 1) {
        current.sort((a, b) => a.bounds.left - b.bounds.left || a.bounds.top - b.bounds.top);
        const active: ClusterGroup[] = [];
        const finished: ClusterGroup[] = [];
        let merged = false;
        for (const item of current) {
            let group = item;
            let bounds = group.bounds;
            for (let i = 0; i < active.length;) {
                const candidate = active[i];
                const b = candidate.bounds;
                if (b.right < bounds.left) {
                    finished.push(candidate);
                    const last = active.pop()!;
                    if (i < active.length) active[i] = last;
                    continue;
                }
                if (bounds.left > b.right || bounds.right < b.left || bounds.top > b.bottom || bounds.bottom < b.top) {
                    i += 1;
                    continue;
                }
                bounds = union(bounds, b);
                group.bounds = bounds;
                group.tail.next = candidate.head;
                group.tail = candidate.tail;
                if (candidate.order > group.order) group.order = candidate.order;
                const last = active.pop()!;
                if (i < active.length) active[i] = last;
                merged = true;
                i = 0;
            }
            active.push(group);
        }
        if (!merged) {
            current = finished.concat(active);
            break;
        }
        current = finished.concat(active);
    }
    current.sort((a, b) => a.order - b.order);
    return current.map(group => {
        const members: MaskRectangle[] = [];
        for (let member: Member | undefined = group.head; member; member = member.next) members.push(member.rectangle);
        return members;
    });
}

function getMaskRectangle(line: OcrLine, width: number, height: number): MaskRectangle | undefined {
    const { x0, y0, x1, y1 } = line.bbox;
    if (![x0, y0, x1, y1].every(Number.isFinite)
        || x1 <= x0 || y1 <= y0 || x1 <= 0 || y1 <= 0 || x0 >= width || y0 >= height) return;

    // 扩张仅用于清除字形的抗锯齿边缘，避免大字号把邻近图案和其他行一并抹掉。
    const padding = Math.max(2, Math.min(4, Math.round((y1 - y0) * 0.1)));
    return {
        left: Math.max(0, Math.floor(x0 - padding)),
        top: Math.max(0, Math.floor(y0 - padding)),
        right: Math.min(width, Math.ceil(x1 + padding)),
        bottom: Math.min(height, Math.ceil(y1 + padding)),
    };
}

function pixelL1(pixels: Uint8ClampedArray, offset: number, r: number, g: number, b: number): number {
    return Math.abs(pixels[offset] - r) + Math.abs(pixels[offset + 1] - g) + Math.abs(pixels[offset + 2] - b);
}

/** 采样原始 OCR 框内周不透明主底色；任意透明点或缺乏共识时返回 undefined。 */
function sampleInteriorBackground(pixels: Uint8ClampedArray, imageWidth: number,
    left: number, top: number, right: number, bottom: number): [number, number, number] | undefined {
    const buckets = new Map<number, [number, number, number, number]>();
    let total = 0;
    const add = (x: number, y: number): boolean => {
        const p = (y * imageWidth + x) * 4;
        if (pixels[p + 3] !== 255) return false;
        const r = pixels[p], g = pixels[p + 1], b = pixels[p + 2];
        const key = ((r & 0xf0) << 4) | (g & 0xf0) | (b >>> 4);
        let group = buckets.get(key);
        if (!group) { group = [0, 0, 0, 0]; buckets.set(key, group); }
        group[0] += r; group[1] += g; group[2] += b; group[3]++; total++;
        return true;
    };
    for (let x = left; x < right; x++) {
        if (!add(x, top) || !add(x, bottom - 1)) return;
    }
    for (let y = top + 1; y < bottom - 1; y++) {
        if (!add(left, y) || !add(right - 1, y)) return;
    }
    let best: [number, number, number, number] = [0, 0, 0, 0];
    for (const group of buckets.values()) if (group[3] > best[3]) best = group;
    if (best[3] < total * 0.45) return;
    return [Math.round(best[0] / best[3]), Math.round(best[1] / best[3]), Math.round(best[2] / best[3])];
}

/** 外扩前逐边检查不透明控件边框与独立图标缝隙，防止掩码切过按钮边沿或下拉箭头。 */
function clampMaskRectangleToInterior(pixels: Uint8ClampedArray, imageWidth: number, imageHeight: number,
    bbox: OcrLine['bbox'], expanded: MaskRectangle): MaskRectangle {
    const baseLeft = Math.max(0, Math.min(imageWidth, Math.floor(bbox.x0)));
    const baseTop = Math.max(0, Math.min(imageHeight, Math.floor(bbox.y0)));
    const baseRight = Math.max(baseLeft, Math.min(imageWidth, Math.ceil(bbox.x1)));
    const baseBottom = Math.max(baseTop, Math.min(imageHeight, Math.ceil(bbox.y1)));
    if (baseRight - baseLeft < 6 || baseBottom - baseTop < 6) return expanded;
    const bg = sampleInteriorBackground(pixels, imageWidth, baseLeft, baseTop, baseRight, baseBottom);
    if (!bg) return expanded;
    const [bgR, bgG, bgB] = bg;
    const isDiff = (x: number, y: number): boolean => {
        if (x < 0 || x >= imageWidth || y < 0 || y >= imageHeight) return false;
        const p = (y * imageWidth + x) * 4;
        return pixels[p + 3] === 255 && pixelL1(pixels, p, bgR, bgG, bgB) >= 45;
    };
    const rowDiffs = (y: number): number => {
        let count = 0;
        for (let x = baseLeft; x < baseRight; x++) if (isDiff(x, y)) count++;
        return count;
    };
    const colDiffs = (x: number): number => {
        let count = 0;
        for (let y = baseTop; y < baseBottom; y++) if (isDiff(x, y)) count++;
        return count;
    };
    const spanW = baseRight - baseLeft, spanH = baseBottom - baseTop;
    let top = baseTop;
    for (let y = baseTop - 1; y >= expanded.top; y--) {
        if (rowDiffs(y) >= spanW * 0.6 && ((y > 0 && rowDiffs(y - 1) >= spanW * 0.6)
            || isDiff(baseLeft - 2, y) || isDiff(baseRight + 1, y))) break;
        top = y;
    }
    let bottom = baseBottom;
    for (let y = baseBottom; y < expanded.bottom; y++) {
        if (rowDiffs(y) >= spanW * 0.6 && ((y + 1 < imageHeight && rowDiffs(y + 1) >= spanW * 0.6)
            || isDiff(baseLeft - 2, y) || isDiff(baseRight + 1, y))) break;
        bottom = y + 1;
    }
    let left = baseLeft, sawCleanLeft = false;
    for (let x = baseLeft - 1; x >= expanded.left; x--) {
        const diffs = colDiffs(x);
        if (diffs >= spanH * 0.6 && ((x > 0 && colDiffs(x - 1) >= spanH * 0.6)
            || isDiff(x, baseTop - 2) || isDiff(x, baseBottom + 1))) break;
        if (sawCleanLeft && diffs >= 1) break;
        if (diffs === 0) sawCleanLeft = true;
        left = x;
    }
    let right = baseRight, sawCleanRight = false;
    for (let x = baseRight; x < expanded.right; x++) {
        const diffs = colDiffs(x);
        if (diffs >= spanH * 0.6 && ((x + 1 < imageWidth && colDiffs(x + 1) >= spanH * 0.6)
            || isDiff(x, baseTop - 2) || isDiff(x, baseBottom + 1))) break;
        if (sawCleanRight && diffs >= 1) break;
        if (diffs === 0) sawCleanRight = true;
        right = x + 1;
    }
    return { ...expanded, left, top, right, bottom };
}

/** 紧凑按钮或输入框的蒙版贴边时，用成对均匀内侧边确认控件底色，防止外部底色或边框渗入形成缺口与灰晕。 */
function planCompactInteriorFill(pixels: Uint8ClampedArray, imageWidth: number,
    bounds: MaskRectangle): [number, number, number] | undefined {
    const w = bounds.right - bounds.left, h = bounds.bottom - bounds.top;
    if (w < 8 || w > 512 || h < 8 || h > 96 || w * h > 32_768) return;
    for (let x = bounds.left - 1; x <= bounds.right; x++) {
        if (pixels[((bounds.top - 1) * imageWidth + x) * 4 + 3] !== 255
            || pixels[(bounds.bottom * imageWidth + x) * 4 + 3] !== 255) return;
    }
    for (let y = bounds.top; y < bounds.bottom; y++) {
        if (pixels[(y * imageWidth + bounds.left - 1) * 4 + 3] !== 255
            || pixels[(y * imageWidth + bounds.right) * 4 + 3] !== 255) return;
    }
    const uniformPair = (horizontal: boolean): [number, number, number] | undefined => {
        const firstOffset = horizontal
            ? (bounds.top * imageWidth + bounds.left - 1) * 4
            : ((bounds.top - 1) * imageWidth + bounds.left) * 4;
        const r0 = pixels[firstOffset], g0 = pixels[firstOffset + 1], b0 = pixels[firstOffset + 2];
        let sumR = 0, sumG = 0, sumB = 0, count = 0;
        const check = (x: number, y: number): boolean => {
            const p = (y * imageWidth + x) * 4;
            if (pixelL1(pixels, p, r0, g0, b0) > 6) return false;
            sumR += pixels[p]; sumG += pixels[p + 1]; sumB += pixels[p + 2]; count++;
            return true;
        };
        if (horizontal) {
            for (let y = bounds.top; y < bounds.bottom; y++) {
                if (!check(bounds.left - 1, y) || !check(bounds.right, y)) return;
            }
        } else {
            for (let x = bounds.left; x < bounds.right; x++) {
                if (!check(x, bounds.top - 1) || !check(x, bounds.bottom)) return;
            }
        }
        return [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)];
    };
    const lr = uniformPair(true);
    if (lr) {
        const [r, g, b] = lr;
        let topInner = 0, bottomInner = 0, outerJumps = 0;
        for (let x = bounds.left; x < bounds.right; x++) {
            if (pixelL1(pixels, (bounds.top * imageWidth + x) * 4, r, g, b) <= 12) topInner++;
            if (pixelL1(pixels, ((bounds.bottom - 1) * imageWidth + x) * 4, r, g, b) <= 12) bottomInner++;
            if (pixelL1(pixels, ((bounds.top - 1) * imageWidth + x) * 4, r, g, b) >= 45
                || pixelL1(pixels, (bounds.bottom * imageWidth + x) * 4, r, g, b) >= 45) outerJumps++;
        }
        if (outerJumps >= w * 0.5 && topInner >= w * 0.5 && bottomInner >= w * 0.5) return lr;
    }
    const tb = uniformPair(false);
    if (tb) {
        const [r, g, b] = tb;
        let leftInner = 0, rightInner = 0, outerJumps = 0;
        for (let y = bounds.top; y < bounds.bottom; y++) {
            if (pixelL1(pixels, (y * imageWidth + bounds.left) * 4, r, g, b) <= 12) leftInner++;
            if (pixelL1(pixels, (y * imageWidth + bounds.right - 1) * 4, r, g, b) <= 12) rightInner++;
            if (pixelL1(pixels, (y * imageWidth + bounds.left - 1) * 4, r, g, b) >= 45
                || pixelL1(pixels, (y * imageWidth + bounds.right) * 4, r, g, b) >= 45) outerJumps++;
        }
        if (outerJumps >= h * 0.5 && leftInner >= h * 0.5 && rightInner >= h * 0.5) return tb;
    }
}

function applyMaskClamp(rectangle: MaskRectangle, clamp: OcrLine['bbox'] | undefined): MaskRectangle | undefined {
    if (!clamp) return rectangle;
    const left = Math.max(rectangle.left, Math.floor(clamp.x0));
    const top = Math.max(rectangle.top, Math.floor(clamp.y0));
    const right = Math.min(rectangle.right, Math.ceil(clamp.x1));
    const bottom = Math.min(rectangle.bottom, Math.ceil(clamp.y1));
    if (right <= left || bottom <= top) return;
    return { ...rectangle, left, top, right, bottom };
}

/** 仅导出普通图原有修补几何，供低 alpha 保护使用；不套用漫画字号描边余量。 */
export function imageMaskBoxes(line: ImageTextRegion, width: number, height: number): OcrLine['bbox'][] {
    return (line.sourceBoxes ?? [line.bbox]).flatMap(bbox => {
        const rectangle = getMaskRectangle({text: line.text, bbox}, width, height);
        return rectangle ? [{x0:rectangle.left,y0:rectangle.top,x1:rectangle.right,y1:rectangle.bottom}] : [];
    });
}

/** 归并待修补区域的最小脏矩形集合，供 Canvas 局部 putImageData 上传使用。 */
export function getInpaintDirtyRects(
    lines: readonly ImageTextRegion[],
    width: number,
    height: number,
    clamps?: ReadonlyMap<ImageTextRegion, OcrLine['bbox']>,
): OcrLine['bbox'][] {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || lines.length === 0) return [];
    const rectangles = lines.flatMap(line => {
        const clamp = clamps?.get(line);
        return (line.sourceBoxes ?? [line.bbox]).map(bbox => {
            const rectangle = getMaskRectangle({text: line.text, bbox}, width, height);
            return rectangle ? applyMaskClamp(rectangle, clamp) : undefined;
        });
    }).filter((rectangle): rectangle is MaskRectangle => rectangle !== undefined);
    return clusters(rectangles).map(group => {
        const bounds = group.reduce(union);
        return {x0: bounds.left, y0: bounds.top, x1: bounds.right, y1: bounds.bottom};
    });
}

/** 使用与实际修补相同的逐行扩边判断是否会碰到需要保留的原文。 */
export function imageMaskBoxIntersects(box: OcrLine['bbox'], width: number, height: number, target: OcrLine['bbox']): boolean {
    const rectangle = getMaskRectangle({text: '', bbox: box}, width, height);
    return !!rectangle && rectangle.left < target.x1 && target.x0 < rectangle.right
        && rectangle.top < target.y1 && target.y0 < rectangle.bottom;
}

const lastExtraDirtyRects = new WeakMap<Uint8ClampedArray, OcrLine['bbox'][]>();

/** 读取并清空最近一次近纯色残墨扫除扩展出的脏矩形集合，供 Canvas 局部上传补齐。 */
export function consumeInpaintExtraDirtyRects(pixels: Uint8ClampedArray): OcrLine['bbox'][] {
    const rects = lastExtraDirtyRects.get(pixels);
    if (rects) lastExtraDirtyRects.delete(pixels);
    return rects ?? [];
}

/** 使用八邻域边界扩散修复文字区域；默认不修改输入，inPlace 仅适用于调用方独占的缓冲。 */
export function inpaintTextRegions(
    source: Uint8ClampedArray,
    width: number,
    height: number,
    lines: ImageTextRegion[],
    inPlace = false,
    protection?: MangaAlphaProtection,
    clamps?: ReadonlyMap<ImageTextRegion, OcrLine['bbox']>,
): Uint8ClampedArray {
    const result = inPlace ? source : new Uint8ClampedArray(source);
    lastExtraDirtyRects.delete(result);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
        || width <= 0 || height <= 0 || source.length < width * height * 4 || lines.length === 0) return result;

    const rectangles = lines.flatMap(line => {
        const sources=line.sourceBoxes??[line.bbox];
        const clamp=clamps?.get(line);
        return sources.map(bbox=>{
            const expanded=getMaskRectangle({text:line.text,bbox},width,height);
            if(!expanded)return;
            let rectangle=protection?expanded:clampMaskRectangleToInterior(result,width,height,bbox,expanded);
            const clamped=applyMaskClamp(rectangle,clamp);
            if(!clamped)return;
            rectangle=clamped;
            if(clamp)rectangle.clamp=clamp;
            if(line.quarterTurn&&sources.length===1)rectangle.rotatedSource=bbox;
            return rectangle;
        });
    })
        .filter((rectangle): rectangle is MaskRectangle => rectangle !== undefined);
    if (rectangles.length === 0) return result;

    const ruleBudget={remaining:IMAGE_RULED_REPAIR_LIMITS.pagePixels};
    const directionBudget={remaining:IMAGE_DIRECTIONAL_REPAIR_BUDGET};
    const boundaryBudget: BoundarySampleBudget = {rectangles, pixels:262_144, comparisons:65_536};
    const nearFlatBudget = {remaining: 2_097_152};
    const collectedDirtyRects: OcrLine['bbox'][] = [];
    const grouped = clusters(rectangles);
    const groupBoxes = grouped.length > 1 ? grouped.map(group => {
        const b = group.reduce(union);
        return {x0: b.left, y0: b.top, x1: b.right, y1: b.bottom};
    }) : undefined;
    for (let groupIndex = 0; groupIndex < grouped.length; groupIndex++) {
        repairCluster(result, width, height, grouped[groupIndex], protection, ruleBudget, directionBudget, boundaryBudget, nearFlatBudget, groupBoxes, groupIndex, collectedDirtyRects);
    }
    if (collectedDirtyRects.length) lastExtraDirtyRects.set(result, collectedDirtyRects);
    return result;
}

function intersectClamps(rectangles: readonly MaskRectangle[]): OcrLine['bbox'] | undefined {
    let clamp: OcrLine['bbox'] | undefined;
    for (const rect of rectangles) {
        if (!rect.clamp) continue;
        clamp = clamp ? {
            x0: Math.max(clamp.x0, rect.clamp.x0),
            y0: Math.max(clamp.y0, rect.clamp.y0),
            x1: Math.min(clamp.x1, rect.clamp.x1),
            y1: Math.min(clamp.y1, rect.clamp.y1),
        } : {...rect.clamp};
    }
    return clamp;
}

function repairCluster(result: Uint8ClampedArray, imageWidth: number, imageHeight: number, rectangles: MaskRectangle[],
    protection: MangaAlphaProtection|undefined,ruleBudget:{remaining:number},directionBudget:{remaining:number},boundaryBudget:BoundarySampleBudget,
    nearFlatBudget:{remaining:number},allGroupBoxes?:readonly OcrLine['bbox'][],groupIndex?:number,extraDirtyRects?:OcrLine['bbox'][]): void {
    const bounds = rectangles.reduce(union);
    if(!protection&&rectangles.length===1&&bounds.rotatedSource){
        const source=bounds.rotatedSource,mask={x0:bounds.left,y0:bounds.top,x1:bounds.right,y1:bounds.bottom};
        const repair=planImageFlatTextRepair(result,imageWidth,imageHeight,{mask,source,fontSize:source.x1-source.x0,rotatedLabel:true},ruleBudget);
        if(repair){repair(result);return;}
    }
    // 一像素已知边界保留原八邻域；触图边时不引入不存在的外围像素。
    const left = Math.max(0, bounds.left - 1), top = Math.max(0, bounds.top - 1);
    const width = Math.min(imageWidth, bounds.right + 1) - left;
    const height = Math.min(imageHeight, bounds.bottom + 1) - top;

    // 0 = 已知背景，1 = 待修复，2 = 已进入队列但本层尚未完成，3 = 不可写且不可采样的保护点。
    const mask = new Uint8Array(width * height);
    let maskedCount = 0;
    for (const rectangle of rectangles) {
        for (let y = rectangle.top; y < rectangle.bottom; y += 1) {
            for (let x = rectangle.left; x < rectangle.right; x += 1) {
                const index = (y - top) * width + x - left;
                if (mask[index] === 0) {
                    mask[index] = 1;
                    maskedCount += 1;
                }
            }
        }
    }

    let dividesMask = false;
    if (protection) {
        const {runs,rowStarts} = protection;
        // 每行二分跳过左侧行段；仅访问局部蒙版及其一像素采样上下文相交的保护段。
        for (let y = top; y < top + height; y += 1) {
            let low = rowStarts[y], high = rowStarts[y + 1];
            const end = high;
            while (low < high) {
                const middle = (low + high) >>> 1;
                if (runs[middle * 3 + 2] <= left) low = middle + 1;
                else high = middle;
            }
            for (let run = low; run < end && runs[run * 3 + 1] < left + width; run += 1) {
                const start = Math.max(left,runs[run * 3 + 1]), stop = Math.min(left + width,runs[run * 3 + 2]);
                for (let x = start; x < stop; x += 1) {
                    const index = (y - top) * width + x - left;
                    if (mask[index] === 1) {maskedCount -= 1;dividesMask = true;}
                    mask[index] = 3;
                }
            }
        }
        if (maskedCount === 0) return;
    }

    // 仅接受完整的实际扩散边界；触图边或全透明边界继续原路，避免补造像素或改变隐藏 RGB 规范化。
    // 内部保护可能封死原字岛；此时先由队列证明可达，再使用已确认纯色，不能跨环填充。
    const uniform = bounds.left > 0 && bounds.top > 0 && bounds.right < imageWidth && bounds.bottom < imageHeight
        ? uniformKnownBoundary(result, imageWidth, mask, left, top, width, rectangles) : undefined;
    if (uniform !== undefined && !dividesMask) {
        // 只扫描去重后的局部蒙版一次；不扩张、不填行间孔洞，也不为纯色簇分配逐像素队列。
        const [r, g, b, a] = uniform;
        for (let y = 0; y < height; y += 1) {
            const maskRow = y * width;
            const pixelRow = ((y + top) * imageWidth + left) * 4;
            for (let x = 0; x < width; x += 1) {
                if (mask[maskRow + x] !== 1) continue;
                const offset = pixelRow + x * 4;
                result[offset] = r;
                result[offset + 1] = g;
                result[offset + 2] = b;
                result[offset + 3] = a;
            }
        }
        return;
    }

    // 只使用真实四边，且逐像素验证；边缘被裁切、透明孔、相接多框和纹理继续原来的扩散路径。
    const hasFullBorder = rectangles.length === 1 && bounds.left > 0 && bounds.top > 0
        && bounds.right < imageWidth && bounds.bottom < imageHeight;
    if (!protection && hasFullBorder) {
        const repair = planImageGradientRepair(result, imageWidth, left, top, width, height);
        if (repair) {repair(result); return;}
    }

    let boundaryRows: BoundarySampleRows | undefined;
    if(!protection){
        const ruled=planImageRuledTextRepair(result,imageWidth,imageHeight,{left,top,width,height,mask},ruleBudget);
        if(ruled){
            for(let index=0;index<mask.length;index++){
                if(mask[index]!==1||!ruled.kind[index])continue;
                if(ruled.kind[index]===2){
                    const offset=((Math.floor(index/width)+top)*imageWidth+index%width+left)*4;
                    for(let channel=0;channel<3;channel++)result[offset+channel]=ruled.colors[index*3+channel];
                }
                mask[index]=0;maskedCount--;
            }
            if(maskedCount===0)return;
        } else if (hasFullBorder && !bounds.rotatedSource) {
            const horizontalRules = planHorizontalRuledLineRepair(result, imageWidth, imageHeight, left, top, width, height);
            if (horizontalRules) {
                horizontalRules(result);
                return;
            }
            if (repairDirectionalImageBackground(result,imageWidth,left,top,width,height,directionBudget)) return;
            const compactFill = planCompactInteriorFill(result, imageWidth, bounds);
            if (compactFill) {
                for (let y = bounds.top; y < bounds.bottom; y++) {
                    for (let x = bounds.left; x < bounds.right; x++) {
                        const offset = (y * imageWidth + x) * 4;
                        result[offset] = compactFill[0];
                        result[offset + 1] = compactFill[1];
                        result[offset + 2] = compactFill[2];
                        result[offset + 3] = 255;
                    }
                }
                return;
            }
            const forbiddenBoxes = allGroupBoxes?.filter((_, idx) => idx !== groupIndex);
            const nearFlat = repairNearFlatImageCluster(result, imageWidth, imageHeight, mask, left, top, width, height, rectangles, {
                clamp: intersectClamps(rectangles),
                forbiddenBoxes,
                budget: nearFlatBudget,
            });
            if (nearFlat) {
                extraDirtyRects?.push(nearFlat.dirtyBox);
                return;
            }
            const noisyGradient = planNoiseTolerantGradientRepair(result, imageWidth, imageHeight, left, top, width, height);
            if (noisyGradient) {
                noisyGradient(result);
                return;
            }
            boundaryRows = planBoundarySampleRows(result,imageWidth,imageHeight,bounds,boundaryBudget);
        } else {
            const forbiddenBoxes = allGroupBoxes?.filter((_, idx) => idx !== groupIndex);
            const nearFlat = repairNearFlatImageCluster(result, imageWidth, imageHeight, mask, left, top, width, height, rectangles, {
                clamp: intersectClamps(rectangles),
                forbiddenBoxes,
                budget: nearFlatBudget,
            });
            if (nearFlat) {
                extraDirtyRects?.push(nearFlat.dirtyBox);
                return;
            }
        }
    }

    const queue = new Uint32Array(maskedCount);
    let tail = 0;
    for (const rectangle of rectangles) {
        for (let y = rectangle.top; y < rectangle.bottom; y += 1) {
            for (let x = rectangle.left; x < rectangle.right; x += 1) {
                const index = (y - top) * width + x - left;
                if (mask[index] !== 1) continue;
                let hasBoundary = false;
                for (let ny = Math.max(0, y - top - 1); ny <= Math.min(height - 1, y - top + 1) && !hasBoundary; ny += 1) {
                    for (let nx = Math.max(0, x - left - 1); nx <= Math.min(width - 1, x - left + 1); nx += 1) {
                        if (mask[ny * width + nx] === 0) {
                            hasBoundary = true;
                            break;
                        }
                    }
                }
                if (hasBoundary) {
                    mask[index] = 2;
                    queue[tail++] = index;
                }
            }
        }
    }

    if (uniform !== undefined) {
        // 透明纯色页只做连通性检查，不重复逐像素RGBA加权；未确认全部可达前不擦写。
        for (let head = 0; head < tail; head += 1) {
            const index = queue[head], x = index % width, y = Math.floor(index / width);
            for (let ny = Math.max(0,y-1); ny <= Math.min(height-1,y+1); ny += 1) {
                for (let nx = Math.max(0,x-1); nx <= Math.min(width-1,x+1); nx += 1) {
                    const neighbour = ny * width + nx;
                    if (mask[neighbour] !== 1) continue;
                    mask[neighbour] = 2;
                    queue[tail++] = neighbour;
                }
            }
        }
        if (tail !== maskedCount) throw new ImageAlphaProtectionUnavailableError('透明保护区隔离了无法修补的原文字，已保留原图');
        for (let position = 0; position < tail; position += 1) {
            const index = queue[position], offset = ((Math.floor(index / width)+top)*imageWidth+index%width+left)*4;
            for (let channel = 0; channel < 4; channel += 1) result[offset+channel] = uniform[channel];
        }
        return;
    }

    let head = 0;
    const stride = imageWidth * 4;
    const baseOffset = (top * imageWidth + left) * 4;
    const maxX = width - 1;
    const maxY = height - 1;
    while (head < tail) {
        const layerEnd = tail;
        for (let position = head; position < layerEnd; position += 1) {
            const index = queue[position];
            const y = (index / width) | 0;
            const x = index - y * width;
            const centerOffset = baseOffset + y * stride + x * 4;
            let red = 0;
            let green = 0;
            let blue = 0;
            let alpha = 0;
            let weightTotal = 0;
            if (x > 0 && x < maxX && y > 0 && y < maxY && (!boundaryRows || (y > 1 && y < maxY - 1))) {
                let n = index - width - 1;
                if (mask[n] === 0) {
                    const o = centerOffset - stride - 4;
                    const aw = result[o + 3];
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 1;
                }
                n += 1;
                if (mask[n] === 0) {
                    const o = centerOffset - stride;
                    const aw = result[o + 3] * 2;
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 2;
                }
                n += 1;
                if (mask[n] === 0) {
                    const o = centerOffset - stride + 4;
                    const aw = result[o + 3];
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 1;
                }
                n = index - 1;
                if (mask[n] === 0) {
                    const o = centerOffset - 4;
                    const aw = result[o + 3] * 2;
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 2;
                }
                n = index + 1;
                if (mask[n] === 0) {
                    const o = centerOffset + 4;
                    const aw = result[o + 3] * 2;
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 2;
                }
                n = index + width - 1;
                if (mask[n] === 0) {
                    const o = centerOffset + stride - 4;
                    const aw = result[o + 3];
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 1;
                }
                n += 1;
                if (mask[n] === 0) {
                    const o = centerOffset + stride;
                    const aw = result[o + 3] * 2;
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 2;
                }
                n += 1;
                if (mask[n] === 0) {
                    const o = centerOffset + stride + 4;
                    const aw = result[o + 3];
                    red += result[o] * aw; green += result[o + 1] * aw; blue += result[o + 2] * aw; alpha += aw; weightTotal += 1;
                }
            } else {
                const ny0 = y > 0 ? y - 1 : 0;
                const ny1 = y < maxY ? y + 1 : maxY;
                const nx0 = x > 0 ? x - 1 : 0;
                const nx1 = x < maxX ? x + 1 : maxX;
                for (let ny = ny0; ny <= ny1; ny += 1) {
                    const row = boundaryRows && (ny === 0 ? boundaryRows.top : ny === maxY ? boundaryRows.bottom : undefined);
                    const colors = row ?? result;
                    const rowOffset = baseOffset + ny * stride;
                    const colorStart = row ? 0 : rowOffset;
                    const maskRow = ny * width;
                    const sameY = ny === y;
                    for (let nx = nx0; nx <= nx1; nx += 1) {
                        if (mask[maskRow + nx] !== 0) continue;
                        const offset = rowOffset + nx * 4;
                        const weight = sameY || nx === x ? 2 : 1;
                        const alphaWeight = result[offset + 3] * weight;
                        const colorOffset = colorStart + nx * 4;
                        red += colors[colorOffset] * alphaWeight;
                        green += colors[colorOffset + 1] * alphaWeight;
                        blue += colors[colorOffset + 2] * alphaWeight;
                        alpha += alphaWeight;
                        weightTotal += weight;
                    }
                }
            }
            // 队列中的像素一定接壤上一层已知背景；透明边界也能清除原字形的不透明度。
            result[centerOffset] = alpha ? Math.round(red / alpha) : 0;
            result[centerOffset + 1] = alpha ? Math.round(green / alpha) : 0;
            result[centerOffset + 2] = alpha ? Math.round(blue / alpha) : 0;
            result[centerOffset + 3] = Math.round(alpha / weightTotal);
        }

        // 完成本层后才公开像素，防止从左到右的处理顺序造成颜色偏斜。
        for (let position = head; position < layerEnd; position += 1) mask[queue[position]] = 0;
        for (; head < layerEnd; head += 1) {
            const index = queue[head];
            const y = (index / width) | 0;
            const x = index - y * width;
            if (x > 0 && x < maxX && y > 0 && y < maxY) {
                let n = index - width - 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
                n += 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
                n += 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
                n = index - 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
                n = index + 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
                n = index + width - 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
                n += 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
                n += 1;
                if (mask[n] === 1) { mask[n] = 2; queue[tail++] = n; }
            } else {
                const ny0 = y > 0 ? y - 1 : 0;
                const ny1 = y < maxY ? y + 1 : maxY;
                const nx0 = x > 0 ? x - 1 : 0;
                const nx1 = x < maxX ? x + 1 : maxX;
                for (let ny = ny0; ny <= ny1; ny += 1) {
                    const maskRow = ny * width;
                    for (let nx = nx0; nx <= nx1; nx += 1) {
                        const neighbour = maskRow + nx;
                        if (mask[neighbour] !== 1) continue;
                        mask[neighbour] = 2;
                        queue[tail++] = neighbour;
                    }
                }
            }
        }
    }
    if (protection && tail !== maskedCount) throw new ImageAlphaProtectionUnavailableError('透明保护区隔离了无法修补的原文字，已保留原图');
}

/** 完整外周验证双线性背景后冻结颜色；只返回内部蒙版的写入计划，验证失败不修改像素。 */
export function planImageGradientRepair(pixels: Uint8ClampedArray, imageWidth: number,
    left: number, top: number, width: number, height: number, requireGradient = false): ((target: Uint8ClampedArray) => void) | undefined {
    if (![imageWidth,left,top,width,height].every(Number.isSafeInteger) || imageWidth <= 0 || left < 0 || top < 0
        || width < 3 || height < 3 || left + width > imageWidth || top + height > pixels.length / (imageWidth * 4)) return;
    const stride = imageWidth * 4;
    const origin = (top * imageWidth + left) * 4;
    const rightCol = (width - 1) * 4;
    const bottomRow = origin + (height - 1) * stride;
    const i00 = origin, i10 = origin + rightCol, i01 = bottomRow, i11 = bottomRow + rightCol;
    if (pixels[i00 + 3] !== 255 || pixels[i10 + 3] !== 255 || pixels[i01 + 3] !== 255 || pixels[i11 + 3] !== 255) return;
    const r00 = pixels[i00], g00 = pixels[i00 + 1], b00 = pixels[i00 + 2];
    const r10 = pixels[i10], g10 = pixels[i10 + 1], b10 = pixels[i10 + 2];
    const r01 = pixels[i01], g01 = pixels[i01 + 1], b01 = pixels[i01 + 2];
    const r11 = pixels[i11], g11 = pixels[i11 + 1], b11 = pixels[i11 + 2];
    // 漫画已判为复杂的区域不能只凭一圈同色边界重新降为纯色；这里只补充有实际变化的渐变。
    if (requireGradient
        && r10 === r00 && g10 === g00 && b10 === b00
        && r01 === r00 && g01 === g00 && b01 === b00
        && r11 === r00 && g11 === g00 && b11 === b00) return;
    const invW = 1 / (width - 1), invH = 1 / (height - 1);
    const drTop = (r10 - r00) * invW, dgTop = (g10 - g00) * invW, dbTop = (b10 - b00) * invW;
    const drBot = (r11 - r01) * invW, dgBot = (g11 - g01) * invW, dbBot = (b11 - b01) * invW;
    for (let x = 0; x < width; x++) {
        const oT = origin + x * 4;
        if (pixels[oT + 3] !== 255
            || Math.abs(pixels[oT] - (r00 + drTop * x)) > 1
            || Math.abs(pixels[oT + 1] - (g00 + dgTop * x)) > 1
            || Math.abs(pixels[oT + 2] - (b00 + dbTop * x)) > 1) return;
        const oB = bottomRow + x * 4;
        if (pixels[oB + 3] !== 255
            || Math.abs(pixels[oB] - (r01 + drBot * x)) > 1
            || Math.abs(pixels[oB + 1] - (g01 + dgBot * x)) > 1
            || Math.abs(pixels[oB + 2] - (b01 + dbBot * x)) > 1) return;
    }
    const drLeft = (r01 - r00) * invH, dgLeft = (g01 - g00) * invH, dbLeft = (b01 - b00) * invH;
    const drRight = (r11 - r10) * invH, dgRight = (g11 - g10) * invH, dbRight = (b11 - b10) * invH;
    for (let y = 1; y < height - 1; y++) {
        const oL = origin + y * stride;
        if (pixels[oL + 3] !== 255
            || Math.abs(pixels[oL] - (r00 + drLeft * y)) > 1
            || Math.abs(pixels[oL + 1] - (g00 + dgLeft * y)) > 1
            || Math.abs(pixels[oL + 2] - (b00 + dbLeft * y)) > 1) return;
        const oR = oL + rightCol;
        if (pixels[oR + 3] !== 255
            || Math.abs(pixels[oR] - (r10 + drRight * y)) > 1
            || Math.abs(pixels[oR + 1] - (g10 + dgRight * y)) > 1
            || Math.abs(pixels[oR + 2] - (b10 + dbRight * y)) > 1) return;
    }
    for (let y = 1; y < height - 1; y++) {
        const rowEnd = origin + y * stride + rightCol;
        for (let o = origin + y * stride + 4; o < rowEnd; o += 4) {
            if (pixels[o + 3] !== 255) return;
        }
    }
    const length = pixels.length;
    return target => {
        if (target.length !== length) throw new RangeError('背景修补缓冲尺寸不一致');
        for (let y = 1; y < height - 1; y++) {
            const v = y * invH, mv = 1 - v;
            const lr = r00 * mv + r01 * v, rr = r10 * mv + r11 * v;
            const lg = g00 * mv + g01 * v, rg = g10 * mv + g11 * v;
            const lb = b00 * mv + b01 * v, rb = b10 * mv + b11 * v;
            const dr = (rr - lr) * invW, dg = (rg - lg) * invW, db = (rb - lb) * invW;
            let cr = lr + dr, cg = lg + dg, cb = lb + db;
            let o = origin + y * stride + 4;
            const rowEnd = origin + y * stride + rightCol;
            for (; o < rowEnd; o += 4) {
                target[o] = Math.round(cr);
                target[o + 1] = Math.round(cg);
                target[o + 2] = Math.round(cb);
                target[o + 3] = 255;
                cr += dr; cg += dg; cb += db;
            }
        }
    };
}

function medianChannelValue(values: number[]): number {
    values.sort((a, b) => a - b);
    return values[values.length >> 1];
}

function sampleCornerMedianRgb(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    cx: number,
    cy: number,
): [number, number, number] | undefined {
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let dy = -1; dy <= 1; dy++) {
        const y = cy + dy;
        if (y < 0 || y >= imageHeight) continue;
        for (let dx = -1; dx <= 1; dx++) {
            const x = cx + dx;
            if (x < 0 || x >= imageWidth) continue;
            const offset = (y * imageWidth + x) * 4;
            if (pixels[offset + 3] !== 255) return undefined;
            rs.push(pixels[offset]);
            gs.push(pixels[offset + 1]);
            bs.push(pixels[offset + 2]);
        }
    }
    return [medianChannelValue(rs), medianChannelValue(gs), medianChannelValue(bs)];
}

/** 容忍 JPEG/扫描压缩抖动的双线性渐变重建：四角局部中位数拟合平面并校验外周 85% 内点占比与平均误差 <= 5。 */
export function planNoiseTolerantGradientRepair(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    left: number,
    top: number,
    width: number,
    height: number,
): ((target: Uint8ClampedArray) => void) | undefined {
    if (![imageWidth, imageHeight, left, top, width, height].every(Number.isSafeInteger)
        || imageWidth <= 0 || imageHeight <= 0 || left < 0 || top < 0
        || width < 5 || height < 5 || left + width > imageWidth || top + height > imageHeight
        || pixels.length < imageWidth * imageHeight * 4) {
        return undefined;
    }
    const c00 = sampleCornerMedianRgb(pixels, imageWidth, imageHeight, left, top);
    const c10 = sampleCornerMedianRgb(pixels, imageWidth, imageHeight, left + width - 1, top);
    const c01 = sampleCornerMedianRgb(pixels, imageWidth, imageHeight, left, top + height - 1);
    const c11 = sampleCornerMedianRgb(pixels, imageWidth, imageHeight, left + width - 1, top + height - 1);
    if (!c00 || !c10 || !c01 || !c11) return undefined;

    const r00 = c00[0], g00 = c00[1], b00 = c00[2];
    const r10 = c10[0], g10 = c10[1], b10 = c10[2];
    const r01 = c01[0], g01 = c01[1], b01 = c01[2];
    const r11 = c11[0], g11 = c11[1], b11 = c11[2];
    const maxSpan = Math.max(
        Math.max(r00, r10, r01, r11) - Math.min(r00, r10, r01, r11),
        Math.max(g00, g10, g01, g11) - Math.min(g00, g10, g01, g11),
        Math.max(b00, b10, b01, b11) - Math.min(b00, b10, b01, b11),
    );
    if (maxSpan < 4) return undefined;

    const stride = imageWidth * 4;
    const origin = (top * imageWidth + left) * 4;
    const rightCol = (width - 1) * 4;
    const bottomRow = origin + (height - 1) * stride;
    const invW = 1 / (width - 1);
    const invH = 1 / (height - 1);

    let perimeterTotal = 0;
    let perimeterInliers = 0;
    let totalError = 0;
    const checkBorderPixel = (offset: number, pr: number, pg: number, pb: number): boolean => {
        if (pixels[offset + 3] !== 255) return false;
        const err = Math.max(Math.abs(pixels[offset] - pr), Math.abs(pixels[offset + 1] - pg), Math.abs(pixels[offset + 2] - pb));
        perimeterTotal++;
        if (err <= 10) {
            perimeterInliers++;
            totalError += err;
        }
        return true;
    };

    const drTop = (r10 - r00) * invW, dgTop = (g10 - g00) * invW, dbTop = (b10 - b00) * invW;
    const drBot = (r11 - r01) * invW, dgBot = (g11 - g01) * invW, dbBot = (b11 - b01) * invW;
    for (let x = 0; x < width; x++) {
        if (!checkBorderPixel(origin + x * 4, r00 + drTop * x, g00 + dgTop * x, b00 + dbTop * x)
            || !checkBorderPixel(bottomRow + x * 4, r01 + drBot * x, g01 + dgBot * x, b01 + dbBot * x)) {
            return undefined;
        }
    }
    const drLeft = (r01 - r00) * invH, dgLeft = (g01 - g00) * invH, dbLeft = (b01 - b00) * invH;
    const drRight = (r11 - r10) * invH, dgRight = (g11 - g10) * invH, dbRight = (b11 - b10) * invH;
    for (let y = 1; y < height - 1; y++) {
        const row = origin + y * stride;
        if (!checkBorderPixel(row, r00 + drLeft * y, g00 + dgLeft * y, b00 + dbLeft * y)
            || !checkBorderPixel(row + rightCol, r10 + drRight * y, g10 + dgRight * y, b10 + dbRight * y)) {
            return undefined;
        }
    }
    if (perimeterInliers < perimeterTotal * 0.85 || totalError / perimeterInliers > 5.0) return undefined;

    for (let y = 1; y < height - 1; y++) {
        const rowEnd = origin + y * stride + rightCol;
        for (let o = origin + y * stride + 4; o < rowEnd; o += 4) {
            if (pixels[o + 3] !== 255) return undefined;
        }
    }

    const expectedLength = pixels.length;
    return target => {
        if (target.length !== expectedLength) throw new RangeError('抗噪渐变修补缓冲尺寸不一致');
        for (let y = 1; y < height - 1; y++) {
            const v = y * invH, mv = 1 - v;
            const lr = r00 * mv + r01 * v, rr = r10 * mv + r11 * v;
            const lg = g00 * mv + g01 * v, rg = g10 * mv + g11 * v;
            const lb = b00 * mv + b01 * v, rb = b10 * mv + b11 * v;
            const dr = (rr - lr) * invW, dg = (rg - lg) * invW, db = (rb - lb) * invW;
            let cr = lr + dr, cg = lg + dg, cb = lb + db;
            let o = origin + y * stride + 4;
            const rowEnd = origin + y * stride + rightCol;
            for (; o < rowEnd; o += 4) {
                target[o] = Math.round(cr);
                target[o + 1] = Math.round(cg);
                target[o + 2] = Math.round(cb);
                target[o + 3] = 255;
                cr += dr; cg += dg; cb += db;
            }
        }
    };
}

/** 核验单框左右外延至少 4px 连续延伸的薄横格线与均匀纸底，防止近纯色填充抹平笔记/表单横线。 */
export function planHorizontalRuledLineRepair(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    left: number,
    top: number,
    width: number,
    height: number,
): ((target: Uint8ClampedArray) => void) | undefined {
    const extension = 4;
    if (![imageWidth, imageHeight, left, top, width, height].every(Number.isSafeInteger)
        || imageWidth <= 0 || imageHeight <= 0 || left < extension || top < 0
        || width < 12 || height < 8 || left + width + extension > imageWidth || top + height > imageHeight
        || pixels.length < imageWidth * imageHeight * 4) {
        return undefined;
    }
    const rightX = left + width - 1;
    const bottomY = top + height - 1;
    // 用顶底两条水平边界验证均匀纸面底色。
    const firstOff = (top * imageWidth + left) * 4;
    if (pixels[firstOff + 3] !== 255) return undefined;
    const seedR = pixels[firstOff], seedG = pixels[firstOff + 1], seedB = pixels[firstOff + 2];
    let pSumR = 0, pSumG = 0, pSumB = 0, pCount = 0;
    for (let x = left; x <= rightX; x++) {
        for (const y of [top, bottomY]) {
            const o = (y * imageWidth + x) * 4;
            if (pixels[o + 3] !== 255) return undefined;
            if (Math.max(Math.abs(pixels[o] - seedR), Math.abs(pixels[o + 1] - seedG), Math.abs(pixels[o + 2] - seedB)) > 8) {
                return undefined;
            }
            pSumR += pixels[o]; pSumG += pixels[o + 1]; pSumB += pixels[o + 2]; pCount++;
        }
    }
    const paperR = Math.round(pSumR / pCount);
    const paperG = Math.round(pSumG / pCount);
    const paperB = Math.round(pSumB / pCount);

    const rowColors = new Map<number, [number, number, number]>();
    for (let y = top + 1; y < bottomY; y++) {
        const lo = (y * imageWidth + left) * 4;
        const ro = (y * imageWidth + rightX) * 4;
        if (pixels[lo + 3] !== 255 || pixels[ro + 3] !== 255) return undefined;
        const lDiff = Math.max(Math.abs(pixels[lo] - paperR), Math.abs(pixels[lo + 1] - paperG), Math.abs(pixels[lo + 2] - paperB));
        const rDiff = Math.max(Math.abs(pixels[ro] - paperR), Math.abs(pixels[ro + 1] - paperG), Math.abs(pixels[ro + 2] - paperB));
        if (lDiff <= 10 && rDiff <= 10) continue;
        if (lDiff < 16 || rDiff < 16) return undefined;
        if (Math.max(Math.abs(pixels[lo] - pixels[ro]), Math.abs(pixels[lo + 1] - pixels[ro + 1]), Math.abs(pixels[lo + 2] - pixels[ro + 2])) > 6) {
            return undefined;
        }
        const ruleR = Math.round((pixels[lo] + pixels[ro]) / 2);
        const ruleG = Math.round((pixels[lo + 1] + pixels[ro + 1]) / 2);
        const ruleB = Math.round((pixels[lo + 2] + pixels[ro + 2]) / 2);
        for (let step = 1; step <= extension; step++) {
            const extL = (y * imageWidth + left - step) * 4;
            const extR = (y * imageWidth + rightX + step) * 4;
            if (pixels[extL + 3] !== 255 || pixels[extR + 3] !== 255) return undefined;
            if (Math.max(Math.abs(pixels[extL] - ruleR), Math.abs(pixels[extL + 1] - ruleG), Math.abs(pixels[extL + 2] - ruleB)) > 6
                || Math.max(Math.abs(pixels[extR] - ruleR), Math.abs(pixels[extR + 1] - ruleG), Math.abs(pixels[extR + 2] - ruleB)) > 6) {
                return undefined;
            }
        }
        rowColors.set(y, [ruleR, ruleG, ruleB]);
    }
    const maxRuledRows = Math.max(2, Math.floor((height - 2) * 0.25));
    if (rowColors.size === 0 || rowColors.size > maxRuledRows) return undefined;

    for (let y = top + 1; y < bottomY; y++) {
        for (let x = left + 1; x < rightX; x++) {
            if (pixels[(y * imageWidth + x) * 4 + 3] !== 255) return undefined;
        }
    }

    const expectedLength = pixels.length;
    return target => {
        if (target.length !== expectedLength) throw new RangeError('横格线修补缓冲尺寸不一致');
        for (let y = top + 1; y < bottomY; y++) {
            const color = rowColors.get(y);
            const r = color ? color[0] : paperR;
            const g = color ? color[1] : paperG;
            const b = color ? color[2] : paperB;
            for (let x = left + 1; x < rightX; x++) {
                const offset = (y * imageWidth + x) * 4;
                target[offset] = r;
                target[offset + 1] = g;
                target[offset + 2] = b;
                target[offset + 3] = 255;
            }
        }
    };
}

/** 并集的八邻域边界等于成员矩形一像素外周扣除并集；跳过重叠周、保留内孔，仅按周长检查相同 RGBA。 */
function uniformKnownBoundary(result: Uint8ClampedArray, imageWidth: number, mask: Uint8Array,
    left: number, top: number, width: number, rectangles: MaskRectangle[]): [number, number, number, number] | undefined {
    let color: [number, number, number, number] | undefined;
    const matches = (x: number, y: number) => {
        if (mask[(y - top) * width + x - left] !== 0) return true;
        const offset = (y * imageWidth + x) * 4;
        if (color === undefined) {
            if (result[offset + 3] === 0) return false;
            color = [result[offset], result[offset + 1], result[offset + 2], result[offset + 3]];
        } else {
            for (let channel = 0; channel < 4; channel += 1) {
                if (result[offset + channel] !== color[channel]) return false;
            }
        }
        return true;
    };
    for (const rectangle of rectangles) {
        for (let x = rectangle.left - 1; x <= rectangle.right; x += 1) {
            if (!matches(x, rectangle.top - 1) || !matches(x, rectangle.bottom)) return;
        }
        for (let y = rectangle.top; y < rectangle.bottom; y += 1) {
            if (!matches(rectangle.left - 1, y) || !matches(rectangle.right, y)) return;
        }
    }
    return color;
}
