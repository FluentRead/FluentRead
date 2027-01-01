/**
 * @file src/features/image-translation/inpainting/neuralLama.ts
 * 文件职责：为统一背景修复管线提供与 `pipeline.ts` 兼容的纯 TypeScript 神经 LaMa 修补端口及 64 对齐裁剪适配器。
 * 主要内容：定义 `AsyncNeuralInpaintPort` 与 `NeuralModelRunner` 契约；实现 `buildNeuralCropMapping` 完成不超过 512×512 的等比面积缩采样、64 倍数对齐与边缘镜像补齐（保持补齐区掩码为 0）；实现 `applyNeuralCropOutput` 校验输出有限性、按像素中心双线性回写蒙版区并执行保边接缝羽化；封装 `createNeuralLamaPort` 在模型缺失、任务取消、输出异常或推理抛错时优雅回退返回 `false`。
 * 模块边界：仅依赖 `core/sceneIr` 与同目录 `alphaProtection`，零 ONNX 运行时、零 Worker 或 DOM 绑定，调用方按需注入实际推理执行器。
 */
import type {ImageBox} from '../core/sceneIr';
import {isAlphaProtected, type AlphaProtection} from './alphaProtection';

/** 与 `inpainting/pipeline.ts` 保持结构兼容的异步神经修补端口。 */
export interface AsyncNeuralInpaintPort {
    (
        pixels: Uint8ClampedArray,
        width: number,
        height: number,
        box: ImageBox,
        signal?: AbortSignal,
    ): Promise<boolean>;
}

/** 供 LaMa 类模型消费的 CHW RGB + HW 掩码张量。 */
export interface NeuralCropTensor {
    readonly image: Float32Array;
    readonly mask: Float32Array;
    readonly width: number;
    readonly height: number;
}

/** 裁剪窗口、缩放尺寸与回写目标框的完整映射。 */
export interface NeuralCropMapping {
    readonly patch: NeuralCropTensor;
    readonly box: ImageBox;
    readonly left: number;
    readonly top: number;
    readonly sourceWidth: number;
    readonly sourceHeight: number;
    readonly contentWidth: number;
    readonly contentHeight: number;
    readonly strokeEntry?: NeuralStrokeMaskEntry;
}

/** 纯推理后端执行函数：返回与 `patch` 同尺寸的 CHW Float32Array，或在不可用时返回 `undefined`。 */
export interface NeuralModelRunner {
    (patch: NeuralCropTensor, signal?: AbortSignal): Promise<Float32Array | undefined>;
}

/** 神经修补回退原因。 */
export type NeuralFallbackReason = 'unavailable' | 'aborted' | 'invalid-output' | 'error';

/** 局部笔画掩码解析结果，用于在回写时只覆盖真实前景笔画而非整个矩形。 */
export interface NeuralStrokeMaskEntry {
    readonly mask: Uint8Array;
    readonly maskBox: ImageBox;
}

/** 神经 LaMa 适配器配置项。 */
export interface NeuralLamaAdapterOptions {
    /** 目标框四周的上下文外扩像素，默认 24。 */
    readonly padding?: number;
    /** 裁剪内容最长边上限，默认 512。 */
    readonly maxSide?: number;
    /** 模型张量宽高对齐粒度，默认 64。 */
    readonly align?: number;
    /** 内边界保边羽化宽度（像素），默认 2。 */
    readonly featherBorder?: number;
    /** 仅在接缝色差不超过该阈值时羽化，避免硬边渗色，默认 48。 */
    readonly featherMaxDiff?: number;
    /** 可选透明保护区，回写与边界采样均跳过受保护像素。 */
    readonly protection?: AlphaProtection;
    /** 可选局部笔画掩码提供器。 */
    readonly resolveStrokeMask?: (box: ImageBox) => NeuralStrokeMaskEntry | undefined;
    /** 发生优雅回退时的诊断回调。 */
    readonly onFallback?: (reason: NeuralFallbackReason, box: ImageBox, error?: unknown) => void;
}

const DEFAULT_PADDING = 24;
const DEFAULT_MAX_SIDE = 512;
const DEFAULT_ALIGN = 64;
const DEFAULT_FEATHER_BORDER = 2;
const DEFAULT_FEATHER_MAX_DIFF = 48;

function mirrorIndex(position: number, size: number): number {
    const period = size * 2;
    const value = position % period;
    return Math.min(value, period - 1 - value);
}

function clampByte(value: number): number {
    if (value <= 0) return 0;
    if (value >= 255) return 255;
    return value;
}

function clampBoxToImage(box: ImageBox, width: number, height: number): ImageBox | undefined {
    if (
        !Number.isFinite(box.x0) || !Number.isFinite(box.y0)
        || !Number.isFinite(box.x1) || !Number.isFinite(box.y1)
        || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
        || width <= 0 || height <= 0
    ) return undefined;
    const x0 = Math.max(0, Math.floor(box.x0));
    const y0 = Math.max(0, Math.floor(box.y0));
    const x1 = Math.min(width, Math.ceil(box.x1));
    const y1 = Math.min(height, Math.ceil(box.y1));
    if (!(x1 > x0 && y1 > y0)) return undefined;
    return {x0, y0, x1, y1};
}

/**
 * 构建 `<= 512×512`（或自定义上限）且按 64 像素对齐的模型输入裁剪补丁。
 * 右侧和底侧补齐条仅镜像 RGB 上下文，mask 保持 0 以抑制边缘幻觉。
 */
export function buildNeuralCropMapping(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    box: ImageBox,
    options: Pick<NeuralLamaAdapterOptions, 'padding' | 'maxSide' | 'align' | 'resolveStrokeMask'> = {},
): NeuralCropMapping | undefined {
    const clampedBox = clampBoxToImage(box, width, height);
    if (!clampedBox) return undefined;

    const padding = options.padding ?? DEFAULT_PADDING;
    const maxSide = options.maxSide ?? DEFAULT_MAX_SIDE;
    const align = options.align ?? DEFAULT_ALIGN;

    const left = Math.max(0, clampedBox.x0 - padding);
    const top = Math.max(0, clampedBox.y0 - padding);
    const right = Math.min(width, clampedBox.x1 + padding);
    const bottom = Math.min(height, clampedBox.y1 + padding);
    const sourceWidth = right - left;
    const sourceHeight = bottom - top;

    const scale = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight));
    const contentWidth = Math.max(1, Math.round(sourceWidth * scale));
    const contentHeight = Math.max(1, Math.round(sourceHeight * scale));
    const snapLamaBucket = (side: number): number =>
        side <= 128 ? 128 : side <= 256 ? 256 : side <= 384 ? 384 : side <= 512 ? 512 : Math.ceil(side / DEFAULT_ALIGN) * DEFAULT_ALIGN;
    const patchWidth = align === DEFAULT_ALIGN ? snapLamaBucket(contentWidth) : Math.ceil(contentWidth / align) * align;
    const patchHeight = align === DEFAULT_ALIGN ? snapLamaBucket(contentHeight) : Math.ceil(contentHeight / align) * align;

    const count = patchWidth * patchHeight;
    const count2 = count * 2;
    const image = new Float32Array(count * 3);
    const mask = new Float32Array(count);
    const inv255 = 1 / 255;

    if (scale === 1) {
        for (let y = 0; y < contentHeight; y += 1) {
            let input = ((top + y) * width + left) * 4;
            let output = y * patchWidth;
            for (let x = 0; x < contentWidth; x += 1) {
                image[output] = pixels[input] * inv255;
                image[count + output] = pixels[input + 1] * inv255;
                image[count2 + output] = pixels[input + 2] * inv255;
                input += 4;
                output += 1;
            }
        }
    } else {
        const yStep = sourceHeight / contentHeight;
        const xStep = sourceWidth / contentWidth;
        const yWeights = new Float64Array(Math.ceil(yStep) + 2);
        const rowIns = new Int32Array(Math.ceil(yStep) + 2);
        const xWeights = new Float64Array(Math.ceil(xStep) + 2);
        for (let y = 0; y < contentHeight; y += 1) {
            const y0 = y * yStep;
            const y1 = (y + 1) * yStep;
            const sy0 = Math.floor(y0);
            const sy1 = Math.ceil(y1);
            const syCount = sy1 - sy0;
            for (let i = 0; i < syCount; i += 1) {
                const sy = sy0 + i;
                yWeights[i] = Math.min(sy + 1, y1) - Math.max(sy, y0);
                rowIns[i] = ((top + sy) * width + left) * 4;
            }
            const ySpan = y1 - y0;
            const rowOut = y * patchWidth;
            for (let x = 0; x < contentWidth; x += 1) {
                const x0 = x * xStep;
                const x1 = (x + 1) * xStep;
                const sx0 = Math.floor(x0);
                const sx1 = Math.ceil(x1);
                const sxCount = sx1 - sx0;
                for (let j = 0; j < sxCount; j += 1) {
                    const sx = sx0 + j;
                    xWeights[j] = Math.min(sx + 1, x1) - Math.max(sx, x0);
                }
                let red = 0;
                let green = 0;
                let blue = 0;
                for (let i = 0; i < syCount; i += 1) {
                    const yWeight = yWeights[i];
                    const rowIn = rowIns[i];
                    for (let j = 0; j < sxCount; j += 1) {
                        const weight = yWeight * xWeights[j];
                        const input = rowIn + (sx0 + j) * 4;
                        red += pixels[input] * weight;
                        green += pixels[input + 1] * weight;
                        blue += pixels[input + 2] * weight;
                    }
                }
                const invDiv = inv255 / ((x1 - x0) * ySpan);
                const output = rowOut + x;
                image[output] = red * invDiv;
                image[count + output] = green * invDiv;
                image[count2 + output] = blue * invDiv;
            }
        }
    }

    const strokeEntry = options.resolveStrokeMask?.(clampedBox);
    let validStrokeEntry: NeuralStrokeMaskEntry | undefined;
    if (strokeEntry) {
        const {mask: strokeMask, maskBox} = strokeEntry;
        const smX0 = Math.floor(maskBox.x0);
        const smY0 = Math.floor(maskBox.y0);
        const smX1 = Math.floor(maskBox.x1);
        const smY1 = Math.floor(maskBox.y1);
        const mw = smX1 - smX0;
        const mh = smY1 - smY0;
        if (
            Number.isFinite(maskBox.x0) && Number.isFinite(maskBox.y0)
            && Number.isFinite(maskBox.x1) && Number.isFinite(maskBox.y1)
            && mw > 0 && mh > 0 && strokeMask.length === mw * mh
        ) {
            validStrokeEntry = {mask: strokeMask, maskBox: {x0: smX0, y0: smY0, x1: smX1, y1: smY1}};
            const scaleX = contentWidth / sourceWidth;
            const scaleY = contentHeight / sourceHeight;
            for (let sy = 0; sy < mh; sy += 1) {
                const gy = smY0 + sy;
                const py0 = Math.min(contentHeight, Math.max(0, Math.floor((gy - top) * scaleY)));
                const py1 = Math.min(contentHeight, Math.max(0, Math.ceil((gy + 1 - top) * scaleY)));
                const sRow = sy * mw;
                for (let sx = 0; sx < mw; sx += 1) {
                    if (strokeMask[sRow + sx] === 0) continue;
                    const gx = smX0 + sx;
                    const px0 = Math.min(contentWidth, Math.max(0, Math.floor((gx - left) * scaleX)));
                    const px1 = Math.min(contentWidth, Math.max(0, Math.ceil((gx + 1 - left) * scaleX)));
                    for (let py = py0; py < py1; py += 1) {
                        mask.fill(1, py * patchWidth + px0, py * patchWidth + px1);
                    }
                }
            }
        }
    } else {
        const mx0 = Math.min(contentWidth, Math.max(0, Math.floor((clampedBox.x0 - left) * contentWidth / sourceWidth)));
        const mx1 = Math.min(contentWidth, Math.max(0, Math.ceil((clampedBox.x1 - left) * contentWidth / sourceWidth)));
        const my0 = Math.min(contentHeight, Math.max(0, Math.floor((clampedBox.y0 - top) * contentHeight / sourceHeight)));
        const my1 = Math.min(contentHeight, Math.max(0, Math.ceil((clampedBox.y1 - top) * contentHeight / sourceHeight)));
        for (let py = my0; py < my1; py += 1) {
            mask.fill(1, py * patchWidth + mx0, py * patchWidth + mx1);
        }
    }

    // 仅镜像 RGB 上下文填满右侧与底侧 64 对齐补齐条，mask 保持 0。
    for (let y = 0; y < contentHeight; y += 1) {
        const row = y * patchWidth;
        for (let x = contentWidth; x < patchWidth; x += 1) {
            const input = row + mirrorIndex(x, contentWidth);
            const output = row + x;
            image[output] = image[input];
            image[count + output] = image[count + input];
            image[count2 + output] = image[count2 + input];
        }
    }
    for (let y = contentHeight; y < patchHeight; y += 1) {
        const srcRow = mirrorIndex(y, contentHeight) * patchWidth;
        const dstRow = y * patchWidth;
        for (let x = 0; x < patchWidth; x += 1) {
            const input = srcRow + (x < contentWidth ? x : mirrorIndex(x, contentWidth));
            const output = dstRow + x;
            image[output] = image[input];
            image[count + output] = image[count + input];
            image[count2 + output] = image[count2 + input];
        }
    }

    return {
        patch: {image, mask, width: patchWidth, height: patchHeight},
        box: clampedBox,
        left,
        top,
        sourceWidth,
        sourceHeight,
        contentWidth,
        contentHeight,
        ...(validStrokeEntry ? {strokeEntry: validStrokeEntry} : {}),
    };
}

/**
 * 将模型输出张量回写到目标 RGBA 缓冲，包含有限性校验、双线性重采样与保边接缝羽化。
 * 输出尺寸不符或含 NaN/Infinity 时不修改 `pixels` 并返回 `false`。
 */
export function applyNeuralCropOutput(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    mapping: NeuralCropMapping,
    output: Float32Array,
    options: Pick<NeuralLamaAdapterOptions, 'featherBorder' | 'featherMaxDiff' | 'protection'> = {},
): boolean {
    const {patch, box, left, top, sourceWidth, sourceHeight, contentWidth, contentHeight, strokeEntry} = mapping;
    const count = patch.width * patch.height;
    const count2 = count * 2;
    if (output.length !== count * 3) return false;

    let finiteSum = 0;
    for (let i = 0; i < output.length; i += 1) {
        finiteSum += output[i];
    }
    if (!Number.isFinite(finiteSum)) return false;

    const featherBorder = options.featherBorder ?? DEFAULT_FEATHER_BORDER;
    const featherMaxDiff = options.featherMaxDiff ?? DEFAULT_FEATHER_MAX_DIFF;
    const protection = options.protection;
    const identityScale = contentWidth === sourceWidth && contentHeight === sourceHeight;
    const scaleX = contentWidth / sourceWidth;
    const scaleY = contentHeight / sourceHeight;
    const maxCX = contentWidth - 1;
    const maxCY = contentHeight - 1;

    const smMask = strokeEntry?.mask;
    const smX0 = strokeEntry ? strokeEntry.maskBox.x0 : 0;
    const smY0 = strokeEntry ? strokeEntry.maskBox.y0 : 0;
    const smX1 = strokeEntry ? strokeEntry.maskBox.x1 : 0;
    const smY1 = strokeEntry ? strokeEntry.maskBox.y1 : 0;
    const smW = smX1 - smX0;

    const yStart = strokeEntry ? Math.max(box.y0, smY0) : box.y0;
    const yEnd = strokeEntry ? Math.min(box.y1, smY1) : box.y1;
    const xStart = strokeEntry ? Math.max(box.x0, smX0) : box.x0;
    const xEnd = strokeEntry ? Math.min(box.x1, smX1) : box.x1;
    if (xEnd <= xStart || yEnd <= yStart) return true;

    let colX0: Int32Array | undefined;
    let colX1: Int32Array | undefined;
    let colTx: Float32Array | undefined;
    if (!identityScale) {
        const spanW = xEnd - xStart;
        colX0 = new Int32Array(spanW);
        colX1 = new Int32Array(spanW);
        colTx = new Float32Array(spanW);
        for (let i = 0; i < spanW; i += 1) {
            const px = Math.max(0, Math.min(maxCX, (xStart + i - left + 0.5) * scaleX - 0.5));
            const x0 = Math.floor(px);
            colX0[i] = x0;
            colX1[i] = Math.min(maxCX, x0 + 1);
            colTx[i] = px - x0;
        }
    }

    const validBorderOffset = (px: number, py: number): number => {
        if (px < 0 || px >= width || py < 0 || py >= height) return -1;
        if (smMask && px >= xStart && px < xEnd && py >= yStart && py < yEnd && smMask[(py - smY0) * smW + (px - smX0)] !== 0) {
            return -1;
        }
        if (isAlphaProtected(protection, px, py)) return -1;
        const offset = (py * width + px) * 4;
        return pixels[offset + 3] === 0 ? -1 : offset;
    };

    let bestDist = 0;
    let borderR = 0;
    let borderG = 0;
    let borderB = 0;
    let hits = 0;
    const probe = (bx: number, by: number, dist: number): void => {
        if (dist > bestDist) return;
        const offset = validBorderOffset(bx, by);
        if (offset < 0) return;
        if (dist < bestDist) {
            bestDist = dist;
            borderR = 0;
            borderG = 0;
            borderB = 0;
            hits = 0;
        }
        borderR += pixels[offset];
        borderG += pixels[offset + 1];
        borderB += pixels[offset + 2];
        hits += 1;
    };

    for (let y = yStart; y < yEnd; y += 1) {
        const dTop = y - box.y0;
        const dBottom = box.y1 - 1 - y;
        const nearY = dTop < featherBorder || dBottom < featherBorder;
        const rowDest = y * width * 4;
        const smRow = smMask ? (y - smY0) * smW : 0;
        const py = identityScale ? y - top : Math.max(0, Math.min(maxCY, (y - top + 0.5) * scaleY - 0.5));
        const y0 = Math.floor(py);
        const y1 = Math.min(maxCY, y0 + 1);
        const ty = py - y0;
        const mty = 1 - ty;
        const patchRow0 = y0 * patch.width;
        const patchRow1 = y1 * patch.width;

        for (let x = xStart; x < xEnd; x += 1) {
            if (smMask && smMask[smRow + (x - smX0)] === 0) continue;
            if (isAlphaProtected(protection, x, y)) continue;
            let red: number;
            let green: number;
            let blue: number;
            if (identityScale) {
                const idx = patchRow0 + (x - left);
                red = clampByte(output[idx] * 255);
                green = clampByte(output[count + idx] * 255);
                blue = clampByte(output[count2 + idx] * 255);
            } else {
                const ci = x - xStart;
                const x0 = colX0![ci];
                const x1 = colX1![ci];
                const tx = colTx![ci];
                const mtx = 1 - tx;
                const w00 = mtx * mty;
                const w10 = tx * mty;
                const w01 = mtx * ty;
                const w11 = tx * ty;
                const i00 = patchRow0 + x0;
                const i10 = patchRow0 + x1;
                const i01 = patchRow1 + x0;
                const i11 = patchRow1 + x1;
                red = clampByte((output[i00] * w00 + output[i10] * w10 + output[i01] * w01 + output[i11] * w11) * 255);
                green = clampByte((output[count + i00] * w00 + output[count + i10] * w10 + output[count + i01] * w01 + output[count + i11] * w11) * 255);
                blue = clampByte((output[count2 + i00] * w00 + output[count2 + i10] * w10 + output[count2 + i01] * w01 + output[count2 + i11] * w11) * 255);
            }

            if (featherBorder > 0) {
                bestDist = featherBorder + 1;
                borderR = 0;
                borderG = 0;
                borderB = 0;
                hits = 0;
                if (smMask) {
                    for (let d = 1; d <= featherBorder && d <= bestDist; d += 1) {
                        probe(x - d, y, d);
                        probe(x + d, y, d);
                        probe(x, y - d, d);
                        probe(x, y + d, d);
                    }
                } else {
                    const dLeft = x - box.x0;
                    const dRight = box.x1 - 1 - x;
                    if (nearY || dLeft < featherBorder || dRight < featherBorder) {
                        if (dLeft < featherBorder) probe(box.x0 - 1, y, dLeft + 1);
                        if (dRight < featherBorder) probe(box.x1, y, dRight + 1);
                        if (dTop < featherBorder) probe(x, box.y0 - 1, dTop + 1);
                        if (dBottom < featherBorder) probe(x, box.y1, dBottom + 1);
                    }
                }
                if (hits > 0) {
                    borderR /= hits;
                    borderG /= hits;
                    borderB /= hits;
                    const maxDiff = Math.max(Math.abs(red - borderR), Math.abs(green - borderG), Math.abs(blue - borderB));
                    if (maxDiff <= featherMaxDiff) {
                        const weight = bestDist === 1 ? 0.65 : 0.85;
                        red = red * weight + borderR * (1 - weight);
                        green = green * weight + borderG * (1 - weight);
                        blue = blue * weight + borderB * (1 - weight);
                    }
                }
            }

            const dest = rowDest + x * 4;
            pixels[dest] = Math.round(red);
            pixels[dest + 1] = Math.round(green);
            pixels[dest + 2] = Math.round(blue);
        }
    }
    return true;
}

/**
 * 将纯推理函数封装为兼容 `AsyncNeuralInpaintPort` 的适配器。
 * 在模型未加载、信号取消、输出无效或推理失败时优雅返回 `false`，交由统一管线执行薄笔画 BFS 回退。
 */
export function createNeuralLamaPort(
    runner: NeuralModelRunner | undefined,
    options: NeuralLamaAdapterOptions = {},
): AsyncNeuralInpaintPort {
    return async (pixels, width, height, box, signal) => {
        if (!runner) {
            options.onFallback?.('unavailable', box);
            return false;
        }
        if (signal?.aborted) {
            options.onFallback?.('aborted', box);
            return false;
        }
        const mapping = buildNeuralCropMapping(pixels, width, height, box, options);
        if (!mapping) return false;
        try {
            const output = await runner(mapping.patch, signal);
            if (signal?.aborted) {
                options.onFallback?.('aborted', box);
                return false;
            }
            if (!output || !applyNeuralCropOutput(pixels, width, height, mapping, output, options)) {
                options.onFallback?.('invalid-output', box);
                return false;
            }
            return true;
        } catch (error) {
            const reason: NeuralFallbackReason = signal?.aborted ? 'aborted' : 'error';
            options.onFallback?.(reason, box, error);
            return false;
        }
    };
}
