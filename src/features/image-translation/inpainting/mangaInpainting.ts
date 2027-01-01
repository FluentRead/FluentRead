/**
 * @file src/features/image-translation/inpainting/mangaInpainting.ts
 * 文件职责：用按需加载的本地 LaMa 漫画模型修补复杂背景上的原字形，保留气泡之外和蒙版之外的原始像素。
 * 主要内容：共享本次原图背景分类，完整确认均匀的页面不等待其他页面的模型修补队列；默认返回独立像素副本，仅显式持有独占像素的调用方可在均匀页及纯确定性简单修补页复用原缓冲，复杂页始终保留原图与输出分离；按识别行及其有界描边余量建立局部蒙版，按面积相交投影为补丁行段，避免每个补丁像素遍历全部文字行；截取有上下文且最长边不超过 512 的有界补丁，归一化 ONNX 张量并仅回写蒙版区域；所有区域共同跳过原图阶段冻结的低 alpha 行段并保留其四通道，透明保护按区域检查以允许同页其他不透明区域继续使用确定性快路径；透明补丁仅在完整外周透明度一致时压低 source-over 字形增加的 alpha，不把 RGB 模型当作 alpha 预测器；融合 ONNX 执行图，兼容的硬件 GPU 加速修补、设备失效有界切换 CPU；独立 Worker 串行推理、70% 计算时间预算、滚动取消保留模型端口并由 owner 有界收尾，三分钟空闲释放约束资源。
 * 几何与采样：小补丁保留原像素网格，大补丁等比例面积缩小，随后仅镜像 RGB 上下文补齐 64 倍数模型尺寸并将补齐区蒙版置零，防止边缘幻觉；输出只从有效内容区按像素中心双线性回填，并在蒙版内侧 2 像素边界对色差温和的接缝做保边羽化，既消除模型块边缘接缝，又保持恒等往返零误差且不跨硬边渗色。
 * 渐变、纯色与近纯色气泡重建：在原始帧上完整验证每个物理清字框，按渐变重建、纯色字形重建及容忍 JPEG 轻微压缩噪声的近纯色气泡快路径（伴随 1 像素内边界羽化）依次判定；纯确定性修补页不等待模型队列或初始化模型，混合页仅将其余复杂区域交给 LaMa，现有透明保护路径保持。
 * 旋转短标签：先在原图上尝试逐列恢复。实际写入成功才告知绘制方保留这个修补结果，避免后续均匀填色覆盖书脊底纹。
 * 模块边界：不读取网页 DOM、不上传图像、不翻译文字；均匀气泡无需加载模型，最后的译文排版由 mangaRendering 处理，模型生成内容始终局限于检测文字蒙版。
 */
import {localCooperativePacerOptions, localHighThroughputWasmThreads, localInferenceLimits, paceLocalInference} from '@/src/shared/onnx/resources';
import {resolveWebGpuSessionOptions} from '../ocr/modelRouter';
import {localModelIdleMs} from '@/src/shared/onnx/modelResidency';
import {mangaInferenceClient, mangaExtensionUrl, type MangaPatch} from '../runtime/offscreen/mangaInferenceClient';
import {probeWebGpu} from '@/src/shared/onnx/webgpu';
import {protectMangaSession} from '../runtime/offscreen/mangaSessionFallback';
import {assertOnnxWasmRuntimeSupported, configureOnnxWasmBackend, resolveOnnxWasmAssetPaths} from '@/src/shared/onnx/wasmBinary';
import {assertMangaOcrActive, isMangaInpaintAssetCached, loadMangaInpaintAsset, MANGA_INPAINT_ASSET, withMangaModelAdmission} from '../runtime/offscreen/mangaOcrAssets';
import {mangaRegionBackground, type MangaBackground} from '../rendering/mangaRendering';
import type {MangaRegion} from '../core/mangaRegions';
import {mangaMaskBoxes as maskBoxes, createMangaMaskFontResolver, getMangaMaskClamp} from '../mangaPatchResult';
import {isMangaAlphaProtected, isTrustedMangaAlphaRectangles, type MangaAlphaProtection} from './mangaAlphaProtection';
import type {OcrLine} from '@/src/shared/image/types';
import {getImageRgbContrast} from '../core/colorMath';
import {
    clampMangaMaskBox,
    collectMangaInteriorSpans,
    planNearFlatOpaqueRepair,
    planNoisyGradientRepair,
    type MangaMaskClampResult,
} from './imageDenoisingRepair';

export type {MangaPatch} from '../runtime/offscreen/mangaInferenceClient';
interface PatchMapping {
    patch: MangaPatch;
    left: number;
    top: number;
    sourceWidth: number;
    sourceHeight: number;
    contentWidth: number;
    contentHeight: number;
    alpha?: number;
    protection?: MangaAlphaProtection;
    maskedBoxes?: ReturnType<typeof maskBoxes>;
    maskedSpans?: Array<number[] | undefined>;
}
interface InpaintPort {run(patch: MangaPatch, signal?:AbortSignal, progress?:(percent?:number,initializing?:boolean)=>void, rebuild?:()=>MangaPatch): Promise<Float32Array>; release(): Promise<void>}

/** 完整一像素外周包含并集的真实边界；重叠内周也要求一致，只会更保守，不读取图外像素。 */
function uniformMaskAlpha(pixels: Uint8ClampedArray, width: number, height: number, boxes: ReturnType<typeof maskBoxes>): number | undefined {
    let alpha: number | undefined;
    const matches = (x: number, y: number) => {
        const value = pixels[(y * width + x) * 4 + 3];
        if (alpha === undefined) alpha = value;
        return alpha === value;
    };
    for (const box of boxes) {
        if (box.x0 <= 0 || box.y0 <= 0 || box.x1 >= width || box.y1 >= height || box.x1 <= box.x0 || box.y1 <= box.y0) return;
        for (let x = box.x0 - 1; x <= box.x1; x += 1) {
            if (!matches(x, box.y0 - 1) || !matches(x, box.y1)) return;
        }
        for (let y = box.y0; y < box.y1; y += 1) {
            if (!matches(box.x0 - 1, y) || !matches(box.x1, y)) return;
        }
    }
    return alpha;
}

const snapLamaBucket = (side: number): number => side <= 128 ? 128 : side <= 256 ? 256 : side <= 384 ? 384 : 512;
const BORDER_DELTAS = [-2, -1, 1, 2] as const;
const maskMarginForFontSize = (fontSize: number): number => Math.max(2, Math.min(14, Math.ceil(fontSize * 0.2)));

/** 识别框已有字形留白，蒙版按原始行分别构造，避免把整个段落之间的画面也擦除。 */
export function createMangaPatch(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    region: MangaRegion,
    protection?: MangaAlphaProtection,
    precomputedClamped?: ReadonlyArray<MangaMaskClampResult | undefined>,
): PatchMapping {
    const rawBoxes = maskBoxes(region, width, height);
    const sources = region.sourceBoxes || [region.bbox];
    const validRawIndices: number[] = [];
    const box = region.bbox, padding = Math.max(24, Math.round(region.fontSize));
    let left = Math.max(0, Math.floor(box.x0) - padding), top = Math.max(0, Math.floor(box.y0) - padding);
    let right = Math.min(width, Math.ceil(box.x1) + padding), bottom = Math.min(height, Math.ceil(box.y1) + padding);
    let anyClamped = false;
    for (let i = 0; i < rawBoxes.length; i++) {
        const raw = rawBoxes[i];
        if (raw.x1 <= raw.x0 || raw.y1 <= raw.y0) {
            anyClamped = true;
            continue;
        }
        validRawIndices.push(i);
        if (raw.x0 < left) left = raw.x0;
        if (raw.y0 < top) top = raw.y0;
        if (raw.x1 > right) right = raw.x1;
        if (raw.y1 > bottom) bottom = raw.y1;
    }
    const sourceWidth = right - left;
    const sourceHeight = bottom - top;
    if (sourceWidth <= 0 || sourceHeight <= 0) {
        const patchWidth = 128, patchHeight = 128, count = patchWidth * patchHeight;
        return {
            patch: {image: new Float32Array(count * 3), mask: new Float32Array(count), width: patchWidth, height: patchHeight},
            left, top, sourceWidth: 0, sourceHeight: 0, contentWidth: 0, contentHeight: 0, protection,
            maskedBoxes: [], maskedSpans: [],
        };
    }
    const scale = Math.min(1, 512 / Math.max(sourceWidth, sourceHeight));
    const contentWidth = Math.max(1, Math.round(sourceWidth * scale)), contentHeight = Math.max(1, Math.round(sourceHeight * scale));
    const patchWidth = snapLamaBucket(contentWidth);
    const patchHeight = snapLamaBucket(contentHeight);
    const count = patchWidth * patchHeight;
    const image = new Float32Array(count * 3), mask = new Float32Array(count);
    const inv255 = 1 / 255, count2 = count * 2;
    let transparent = false;
    if (scale === 1) {
        for (let y = 0; y < contentHeight; y += 1) {
            let input = ((top + y) * width + left) * 4;
            let output = y * patchWidth;
            for (let x = 0; x < contentWidth; x += 1) {
                image[output] = pixels[input] * inv255;
                image[count + output] = pixels[input + 1] * inv255;
                image[count2 + output] = pixels[input + 2] * inv255;
                if (pixels[input + 3] !== 255) transparent = true;
                input += 4;
                output += 1;
            }
        }
    } else {
        const yStep = sourceHeight / contentHeight, xStep = sourceWidth / contentWidth;
        const yWeights = new Float64Array(Math.ceil(yStep) + 2);
        const rowIns = new Int32Array(Math.ceil(yStep) + 2);
        const xWeights = new Float64Array(Math.ceil(xStep) + 2);
        for (let y = 0; y < contentHeight; y += 1) {
            const y0 = y * yStep, y1 = (y + 1) * yStep;
            const sy0 = Math.floor(y0), sy1 = Math.ceil(y1);
            const syCount = sy1 - sy0;
            for (let i = 0; i < syCount; i++) {
                const sy = sy0 + i;
                yWeights[i] = Math.min(sy + 1, y1) - Math.max(sy, y0);
                rowIns[i] = ((top + sy) * width + left) * 4;
            }
            const rowOut = y * patchWidth;
            const ySpan = y1 - y0;
            for (let x = 0; x < contentWidth; x += 1) {
                const x0 = x * xStep, x1 = (x + 1) * xStep;
                const sx0 = Math.floor(x0), sx1 = Math.ceil(x1);
                const sxCount = sx1 - sx0;
                for (let j = 0; j < sxCount; j++) {
                    const sx = sx0 + j;
                    xWeights[j] = Math.min(sx + 1, x1) - Math.max(sx, x0);
                }
                let red = 0, green = 0, blue = 0;
                for (let i = 0; i < syCount; i++) {
                    const yWeight = yWeights[i];
                    const rowIn = rowIns[i];
                    for (let j = 0; j < sxCount; j++) {
                        const weight = yWeight * xWeights[j];
                        const input = rowIn + (sx0 + j) * 4;
                        red += pixels[input] * weight;
                        green += pixels[input + 1] * weight;
                        blue += pixels[input + 2] * weight;
                        if (pixels[input + 3] !== 255) transparent = true;
                    }
                }
                const output = rowOut + x;
                const invDiv = inv255 / ((x1 - x0) * ySpan);
                image[output] = red * invDiv;
                image[count + output] = green * invDiv;
                image[count2 + output] = blue * invDiv;
            }
        }
    }
    // 面积格只要与原字形框相交就进入蒙版；外扩区如遇已验证的连续暗色气泡边线/分格边框则安全夹紧，避免打穿边框。
    const boxes: ReturnType<typeof maskBoxes> = [];
    const spans: Array<number[] | undefined> = [];
    for (let k = 0; k < validRawIndices.length; k++) {
        const i = validRawIndices[k];
        const clamped = precomputedClamped?.[i] ?? clampMangaMaskBox(pixels, width, height, rawBoxes[i], sources[i]);
        const rowSpans = clamped.context
            ? collectMangaInteriorSpans(pixels, width, height, clamped.box, sources[i], clamped.context)
            : undefined;
        if (clamped.clamped || rowSpans) anyClamped = true;
        boxes.push(clamped.box);
        spans.push(rowSpans);
    }
    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        const rowSpans = spans[i];
        if (!rowSpans) {
            const x0 = Math.min(contentWidth, Math.max(0, Math.floor((box.x0 - left) * contentWidth / sourceWidth)));
            const x1 = Math.min(contentWidth, Math.max(0, Math.ceil((box.x1 - left) * contentWidth / sourceWidth)));
            const y0 = Math.min(contentHeight, Math.max(0, Math.floor((box.y0 - top) * contentHeight / sourceHeight)));
            const y1 = Math.min(contentHeight, Math.max(0, Math.ceil((box.y1 - top) * contentHeight / sourceHeight)));
            for (let y = y0; y < y1; y += 1) mask.fill(1, y * patchWidth + x0, y * patchWidth + x1);
        } else {
            for (let row = 0; row < box.y1 - box.y0; row++) {
                const rx0 = rowSpans[row * 2], rx1 = rowSpans[row * 2 + 1];
                if (rx0 >= rx1) continue;
                const sy = box.y0 + row;
                const x0 = Math.min(contentWidth, Math.max(0, Math.floor((rx0 - left) * contentWidth / sourceWidth)));
                const x1 = Math.min(contentWidth, Math.max(0, Math.ceil((rx1 - left) * contentWidth / sourceWidth)));
                const y0 = Math.min(contentHeight, Math.max(0, Math.floor((sy - top) * contentHeight / sourceHeight)));
                const y1 = Math.min(contentHeight, Math.max(0, Math.ceil((sy + 1 - top) * contentHeight / sourceHeight)));
                for (let y = y0; y < y1; y += 1) mask.fill(1, y * patchWidth + x0, y * patchWidth + x1);
            }
        }
    }
    const mirror = (position: number, size: number) => {const value = position % (size * 2); return Math.min(value, size * 2 - 1 - value);};
    // 补齐区仅镜像 RGB 上下文；mask 保持 0，避免把洞镜像进模型边缘造成幻觉。仅遍历右侧与底侧补齐条。
    for (let y = 0; y < contentHeight; y++) {
        const row = y * patchWidth;
        for (let x = contentWidth; x < patchWidth; x++) {
            const input = row + mirror(x, contentWidth), output = row + x;
            image[output] = image[input];
            image[count + output] = image[count + input];
            image[count2 + output] = image[count2 + input];
        }
    }
    for (let y = contentHeight; y < patchHeight; y++) {
        const srcRow = mirror(y, contentHeight) * patchWidth, dstRow = y * patchWidth;
        for (let x = 0; x < patchWidth; x++) {
            const input = srcRow + (x < contentWidth ? x : mirror(x, contentWidth)), output = dstRow + x;
            image[output] = image[input];
            image[count + output] = image[count + input];
            image[count2 + output] = image[count2 + input];
        }
    }
    // 不增加整页扫描或像素数组；采样已确认不透明的补丁沿用原路径。
    const alpha = transparent ? uniformMaskAlpha(pixels,width,height,boxes) : undefined;
    return {
        patch:{image,mask,width:patchWidth,height:patchHeight},
        left,top,sourceWidth,sourceHeight,contentWidth,contentHeight,alpha,protection,
        ...(anyClamped ? {maskedBoxes: boxes, maskedSpans: spans} : {}),
    };
}

/** 只回写字形及描边蒙版内的像素，蒙版以外始终使用原图；内侧 2 像素边界按色差门禁做保边羽化，并在单色语境抑制色噪与孤立脉冲噪点。 */
export function applyMangaPatch(pixels: Uint8ClampedArray, width: number, region: MangaRegion, mapping: PatchMapping, output: Float32Array): void {
    const {patch,left,top,sourceWidth,sourceHeight,contentWidth,contentHeight,alpha,protection} = mapping;
    const patchWidth = patch.width, count = patchWidth * patch.height, count2 = count * 2;
    if (output.length !== count * 3) throw new Error('漫画背景修补结果无效');
    // Float32 最大有限值约 3.4e38，即使千万级元素累加在 Float64（1.8e308）内也永不溢出；
    // 任意 NaN 或 ±Infinity（含正负无穷相抵产生 NaN）都会使总和变为非有限值，语义与逐项检查严格等价。
    let finiteSum = 0;
    for (let index = 0; index < output.length; index++) {
        finiteSum += output[index];
    }
    if (!Number.isFinite(finiteSum)) throw new Error('漫画背景修补结果无效');
    if (sourceWidth <= 0 || sourceHeight <= 0 || contentWidth <= 0 || contentHeight <= 0) return;
    const height = pixels.length / (width * 4);
    const rawApplyBoxes = mapping.maskedBoxes ?? maskBoxes(region, width, height);
    const rawApplySpans = mapping.maskedSpans;
    const boxes: ReturnType<typeof maskBoxes> = [];
    const spans: Array<number[] | undefined> | undefined = rawApplySpans ? [] : undefined;
    const seen = rawApplyBoxes.length > 1 ? new Set<string>() : undefined;
    for (let i = 0; i < rawApplyBoxes.length; i++) {
        const b = rawApplyBoxes[i];
        if (b.x1 <= b.x0 || b.y1 <= b.y0) continue;
        if (seen) {
            const key = `${b.x0},${b.y0},${b.x1},${b.y1}`;
            if (seen.has(key)) continue;
            seen.add(key);
        }
        boxes.push(b);
        if (spans) spans.push(rawApplySpans![i]);
    }
    if (boxes.length === 0) return;
    const multiBox = boxes.length > 1;
    const insideAny = (px: number, py: number) => {
        for (let i = 0; i < boxes.length; i++) {
            const b = boxes[i];
            if (py < b.y0 || py >= b.y1) continue;
            const rowSpans = spans?.[i];
            const rx0 = rowSpans ? rowSpans[(py - b.y0) * 2] : b.x0;
            const rx1 = rowSpans ? rowSpans[(py - b.y0) * 2 + 1] : b.x1;
            if (px >= rx0 && px < rx1) return true;
        }
        return false;
    };

    // 检查蒙版外 1px 语境是否单色（含偏暖/泛黄黑白扫描纸底）；单色语境且模型输出 95 分位色度偏低时投影至边界色偏以消除绿/品红色斑。
    let borderSamples = 0, lowChromaSamples = 0, tintR = 0, tintG = 0, tintB = 0, sqR = 0, sqG = 0, sqB = 0;
    const inspectBorder = (bx: number, by: number) => {
        if (bx < 0 || bx >= width || by < 0 || by >= height) return;
        if (multiBox && insideAny(bx, by)) return;
        if (protection && isMangaAlphaProtected(protection, bx, by)) return;
        const o = (by * width + bx) * 4;
        if (pixels[o + 3] !== 255) return;
        const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2];
        borderSamples++;
        if (Math.max(r, g, b) - Math.min(r, g, b) <= 32) {
            lowChromaSamples++;
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const dr = r - lum, dg = g - lum, db = b - lum;
            tintR += dr; tintG += dg; tintB += db;
            sqR += dr * dr; sqG += dg * dg; sqB += db * db;
        }
    };
    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        const x0 = Math.floor(box.x0), y0 = Math.floor(box.y0), x1 = box.x1, y1 = box.y1;
        for (let x = x0; x < x1; x++) { inspectBorder(x, y0 - 1); inspectBorder(x, y1); }
        for (let y = y0; y < y1; y++) { inspectBorder(x0 - 1, y); inspectBorder(x1, y); }
    }
    // 计算蒙版在补丁网格中的紧凑包围盒，后续单色扫描与脉冲去噪只访问实际蒙版区而非全尺寸 512×512 补齐背景。
    let maskX0 = contentWidth, maskX1 = 0, maskY0 = contentHeight, maskY1 = 0;
    for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        const x0 = Math.min(contentWidth, Math.max(0, Math.floor((box.x0 - left) * contentWidth / sourceWidth)));
        const x1 = Math.min(contentWidth, Math.max(0, Math.ceil((box.x1 - left) * contentWidth / sourceWidth)));
        const y0 = Math.min(contentHeight, Math.max(0, Math.floor((box.y0 - top) * contentHeight / sourceHeight)));
        const y1 = Math.min(contentHeight, Math.max(0, Math.ceil((box.y1 - top) * contentHeight / sourceHeight)));
        if (x0 < maskX0) maskX0 = x0;
        if (x1 > maskX1) maskX1 = x1;
        if (y0 < maskY0) maskY0 = y0;
        if (y1 > maskY1) maskY1 = y1;
    }

    let projectMonochrome = false;
    if (borderSamples >= 16 && lowChromaSamples >= borderSamples * 0.95) {
        const meanR = tintR / lowChromaSamples, meanG = tintG / lowChromaSamples, meanB = tintB / lowChromaSamples;
        const varTint = Math.max(
            sqR / lowChromaSamples - meanR * meanR,
            sqG / lowChromaSamples - meanG * meanG,
            sqB / lowChromaSamples - meanB * meanB,
        );
        if (varTint <= 36) {
            const chromaHist = new Uint32Array(256);
            let maskedPixels = 0, hasChroma = false;
            const mask = patch.mask;
            for (let py = maskY0; py < maskY1; py++) {
                const pRow = py * patchWidth;
                for (let px = maskX0; px < maskX1; px++) {
                    const idx = pRow + px;
                    if (mask[idx] === 0) continue;
                    const r = Math.max(0, Math.min(1, output[idx])) * 255;
                    const g = Math.max(0, Math.min(1, output[count + idx])) * 255;
                    const b = Math.max(0, Math.min(1, output[count2 + idx])) * 255;
                    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
                    if (chroma > 0) hasChroma = true;
                    chromaHist[Math.round(chroma)]++;
                    maskedPixels++;
                }
            }
            if (hasChroma) {
                const target = Math.ceil(maskedPixels * 0.95);
                let acc = 0, p95Chroma = 0;
                while (p95Chroma < 255) {
                    acc += chromaHist[p95Chroma];
                    if (acc >= target) break;
                    p95Chroma++;
                }
                if (p95Chroma <= 64) {
                    projectMonochrome = true;
                    tintR = meanR; tintG = meanG; tintB = meanB;
                }
            }
        }
    }

    // 在补丁网格空间执行选择性 4 邻域脉冲去噪：仅在四邻域平滑 (spread <= 28/255) 且中心显著跳出包络 (> 12/255) 时以截尾均值替换，
    // 懒拷贝避免污染调用方输入，同时兼顾 1px 蒙版边缘噪点且在双线性放大前消除脉冲，零影响恒等纹理与平滑渐变。
    let cleanOut = output;
    {
        const mask = patch.mask;
        const spreadLimit = 28 / 255, spikeLimit = 12 / 255;
        const yStart = Math.max(1, maskY0), yEnd = Math.min(contentHeight - 1, maskY1);
        const xStart = Math.max(1, maskX0), xEnd = Math.min(contentWidth - 1, maskX1);
        for (let py = yStart; py < yEnd; py++) {
            const pRow = py * patchWidth;
            for (let px = xStart; px < xEnd; px++) {
                const idx = pRow + px;
                if (mask[idx] === 0) continue;
                const iL = idx - 1, iR = idx + 1, iU = idx - patchWidth, iD = idx + patchWidth;
                const rL = output[iL], rR = output[iR], rU = output[iU], rD = output[iD];
                const rMin = Math.min(rL, rR, rU, rD), rMax = Math.max(rL, rR, rU, rD);
                if (rMax - rMin > spreadLimit) continue;
                const gL = output[count + iL], gR = output[count + iR], gU = output[count + iU], gD = output[count + iD];
                const gMin = Math.min(gL, gR, gU, gD), gMax = Math.max(gL, gR, gU, gD);
                if (gMax - gMin > spreadLimit) continue;
                const bL = output[count2 + iL], bR = output[count2 + iR], bU = output[count2 + iU], bD = output[count2 + iD];
                const bMin = Math.min(bL, bR, bU, bD), bMax = Math.max(bL, bR, bU, bD);
                if (bMax - bMin > spreadLimit) continue;
                const cr = output[idx], cg = output[count + idx], cb = output[count2 + idx];
                if (cr >= rMin - spikeLimit && cr <= rMax + spikeLimit
                    && cg >= gMin - spikeLimit && cg <= gMax + spikeLimit
                    && cb >= bMin - spikeLimit && cb <= bMax + spikeLimit) continue;
                if (cleanOut === output) cleanOut = output.slice();
                cleanOut[idx] = (rL + rR + rU + rD - rMin - rMax) * 0.5;
                cleanOut[count + idx] = (gL + gR + gU + gD - gMin - gMax) * 0.5;
                cleanOut[count2 + idx] = (bL + bR + bU + bD - bMin - bMax) * 0.5;
            }
        }
        // 第二遍：抑制水平/垂直 2px 脉冲对（6 邻域平滑且双像素同向跳出包络，不伤及边缘与网点）。
        const pairSpike = 14 / 255;
        const despecklePair = (a: number, b: number, n0: number, n1: number, n2: number, n3: number, n4: number, n5: number) => {
            const src = cleanOut;
            let triggered = false;
            let fillR = 0, fillG = 0, fillB = 0;
            for (let c = 0; c < 3; c++) {
                const base = c * count;
                const v0 = src[base + n0], v1 = src[base + n1], v2 = src[base + n2];
                const v3 = src[base + n3], v4 = src[base + n4], v5 = src[base + n5];
                const lo = Math.min(v0, v1, v2, v3, v4, v5);
                const hi = Math.max(v0, v1, v2, v3, v4, v5);
                if (hi - lo > spreadLimit) return;
                const va = src[base + a], vb = src[base + b];
                if ((va < lo - pairSpike && vb < lo - pairSpike) || (va > hi + pairSpike && vb > hi + pairSpike)) triggered = true;
                const mean = (v0 + v1 + v2 + v3 + v4 + v5 - lo - hi) * 0.25;
                if (c === 0) fillR = mean; else if (c === 1) fillG = mean; else fillB = mean;
            }
            if (!triggered) return;
            if (cleanOut === output) cleanOut = output.slice();
            cleanOut[a] = cleanOut[b] = fillR;
            cleanOut[count + a] = cleanOut[count + b] = fillG;
            cleanOut[count2 + a] = cleanOut[count2 + b] = fillB;
        };
        const hxEnd = Math.min(contentWidth - 2, maskX1 - 1);
        for (let py = yStart; py < yEnd; py++) {
            const pRow = py * patchWidth;
            for (let px = xStart; px < hxEnd; px++) {
                const a = pRow + px, b = a + 1;
                if (mask[a] !== 0 && mask[b] !== 0) {
                    despecklePair(a, b, a - 1, b + 1, a - patchWidth, b - patchWidth, a + patchWidth, b + patchWidth);
                }
            }
        }
        const vyEnd = Math.min(contentHeight - 2, maskY1 - 1);
        for (let py = yStart; py < vyEnd; py++) {
            const pRow = py * patchWidth;
            for (let px = xStart; px < xEnd; px++) {
                const a = pRow + px, b = a + patchWidth;
                if (mask[a] !== 0 && mask[b] !== 0) {
                    despecklePair(a, b, a - patchWidth, b + patchWidth, a - 1, a + 1, b - 1, b + 1);
                }
            }
        }
    }

    const identityScale = contentWidth === sourceWidth && contentHeight === sourceHeight;
    const scaleX = contentWidth / sourceWidth, scaleY = contentHeight / sourceHeight;
    const maxCX = contentWidth - 1, maxCY = contentHeight - 1;
    const clamp255 = (v: number) => Math.max(0, Math.min(255, v));

    const validBorderOffset = (px: number, py: number): number => {
        if (px < 0 || px >= width || py < 0 || py >= height) return -1;
        if (protection && isMangaAlphaProtected(protection, px, py)) return -1;
        if (multiBox && insideAny(px, py)) return -1;
        const o = (py * width + px) * 4;
        return pixels[o + 3] === 0 ? -1 : o;
    };

    let bestDist = 3, borderR = 0, borderG = 0, borderB = 0, hits = 0;
    const probeBorder = (bx: number, by: number, dist: number, alongX: boolean) => {
        if (dist > bestDist) return;
        const offset = validBorderOffset(bx, by);
        if (offset < 0) return;
        const pr = pixels[offset], pg = pixels[offset + 1], pb = pixels[offset + 2];
        // 沿边界切向核对局部中位值，隔离外沿残墨光晕与压缩振铃，防止暗点向内拉入 2px。
        const stepX = alongX ? 1 : 0, stepY = alongX ? 0 : 1;
        let n = 0, sR = 0, sG = 0, sB = 0;
        let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
        for (let di = 0; di < 4; di++) {
            const delta = BORDER_DELTAS[di];
            const no = validBorderOffset(bx + delta * stepX, by + delta * stepY);
            if (no < 0) continue;
            const nr = pixels[no], ng = pixels[no + 1], nb = pixels[no + 2];
            sR += nr; sG += ng; sB += nb;
            if (nr < minR) minR = nr; if (nr > maxR) maxR = nr;
            if (ng < minG) minG = ng; if (ng > maxG) maxG = ng;
            if (nb < minB) minB = nb; if (nb > maxB) maxB = nb;
            n++;
        }
        if (n >= 2) {
            const locR = n >= 3 ? (sR - minR - maxR) / (n - 2) : sR * 0.5;
            const locG = n >= 3 ? (sG - minG - maxG) / (n - 2) : sG * 0.5;
            const locB = n >= 3 ? (sB - minB - maxB) / (n - 2) : sB * 0.5;
            if (Math.max(Math.abs(pr - locR), Math.abs(pg - locG), Math.abs(pb - locB)) > 20) return;
        }
        if (dist < bestDist) { bestDist = dist; borderR = borderG = borderB = hits = 0; }
        borderR += pr; borderG += pg; borderB += pb; hits++;
    };

    for (let bi = 0; bi < boxes.length; bi++) {
        const box = boxes[bi];
        const rowSpans = spans?.[bi];
        const bx0 = Math.floor(box.x0), by0 = Math.floor(box.y0), bx1 = box.x1, by1 = box.y1;
        let colX0: Int32Array | undefined, colX1: Int32Array | undefined, colTx: Float32Array | undefined;
        if (!identityScale) {
            const bw = bx1 - bx0;
            colX0 = new Int32Array(bw);
            colX1 = new Int32Array(bw);
            colTx = new Float32Array(bw);
            for (let i = 0; i < bw; i++) {
                const px = Math.max(0, Math.min(maxCX, (bx0 + i - left + 0.5) * scaleX - 0.5));
                const x0 = Math.floor(px);
                colX0[i] = x0;
                colX1[i] = Math.min(maxCX, x0 + 1);
                colTx[i] = px - x0;
            }
        }
        for (let y = by0; y < by1; y += 1) {
            const rx0 = rowSpans ? rowSpans[(y - by0) * 2] : bx0;
            const rx1 = rowSpans ? rowSpans[(y - by0) * 2 + 1] : bx1;
            if (rx0 >= rx1) continue;
            const dTop = y - box.y0, dBottom = box.y1 - 1 - y;
            const nearY = dTop < 2 || dBottom < 2;
            const rowDest = y * width * 4;
            let ty = 0, mty = 1, patchRow0 = 0, patchRow1 = 0;
            if (identityScale) {
                patchRow0 = (y - top) * patchWidth;
            } else {
                const py = Math.max(0, Math.min(maxCY, (y - top + 0.5) * scaleY - 0.5));
                const y0 = Math.floor(py), y1 = Math.min(maxCY, y0 + 1);
                ty = py - y0; mty = 1 - ty;
                patchRow0 = y0 * patchWidth; patchRow1 = y1 * patchWidth;
            }
            for (let x = rx0; x < rx1; x += 1) {
                if (protection && isMangaAlphaProtected(protection, x, y)) continue;
                let red: number, green: number, blue: number;
                if (identityScale) {
                    const idx = patchRow0 + (x - left);
                    red = Math.max(0, Math.min(1, cleanOut[idx])) * 255;
                    green = Math.max(0, Math.min(1, cleanOut[count + idx])) * 255;
                    blue = Math.max(0, Math.min(1, cleanOut[count2 + idx])) * 255;
                } else {
                    const ci = x - bx0;
                    const x0 = colX0![ci], x1 = colX1![ci], tx = colTx![ci], mtx = 1 - tx;
                    const w00 = mtx * mty, w10 = tx * mty, w01 = mtx * ty, w11 = tx * ty;
                    const i00 = patchRow0 + x0, i10 = patchRow0 + x1, i01 = patchRow1 + x0, i11 = patchRow1 + x1;
                    const rv = cleanOut[i00] * w00 + cleanOut[i10] * w10 + cleanOut[i01] * w01 + cleanOut[i11] * w11;
                    const gv = cleanOut[count + i00] * w00 + cleanOut[count + i10] * w10 + cleanOut[count + i01] * w01 + cleanOut[count + i11] * w11;
                    const bv = cleanOut[count2 + i00] * w00 + cleanOut[count2 + i10] * w10 + cleanOut[count2 + i01] * w01 + cleanOut[count2 + i11] * w11;
                    red = Math.max(0, Math.min(1, rv)) * 255;
                    green = Math.max(0, Math.min(1, gv)) * 255;
                    blue = Math.max(0, Math.min(1, bv)) * 255;
                }
                if (projectMonochrome) {
                    const lum = 0.299 * red + 0.587 * green + 0.114 * blue;
                    red = clamp255(lum + tintR);
                    green = clamp255(lum + tintG);
                    blue = clamp255(lum + tintB);
                }
                const dLeft = x - rx0, dRight = rx1 - 1 - x;
                if (nearY || dLeft < 2 || dRight < 2) {
                    bestDist = 3; borderR = 0; borderG = 0; borderB = 0; hits = 0;
                    if (dLeft < 2) probeBorder(rx0 - 1, y, dLeft + 1, false);
                    if (dRight < 2) probeBorder(rx1, y, dRight + 1, false);
                    if (dTop < 2) probeBorder(x, box.y0 - 1, dTop + 1, true);
                    if (dBottom < 2) probeBorder(x, box.y1, dBottom + 1, true);
                    if (hits > 0) {
                        borderR /= hits; borderG /= hits; borderB /= hits;
                        // 仅对温和色差接缝羽化；硬边（如黑框/角色轮廓）不向内渗色，恒等往返保持零误差。
                        if (Math.max(Math.abs(red - borderR), Math.abs(green - borderG), Math.abs(blue - borderB)) <= 48) {
                            const weight = bestDist === 1 ? 0.65 : 0.85;
                            red = red * weight + borderR * (1 - weight);
                            green = green * weight + borderG * (1 - weight);
                            blue = blue * weight + borderB * (1 - weight);
                        }
                    }
                }
                const destination = rowDest + x * 4;
                pixels[destination] = Math.round(red);
                pixels[destination + 1] = Math.round(green);
                pixels[destination + 2] = Math.round(blue);
                if (alpha !== undefined) pixels[destination + 3] = Math.min(pixels[destination + 3], alpha);
            }
        }
    }
}

function regionTouchesProtection(protection: MangaAlphaProtection | undefined, boxes: ReturnType<typeof maskBoxes>, border: number): boolean {
    if (!protection) return false;
    const sorted = isTrustedMangaAlphaRectangles(protection.rectangles);
    for (const box of boxes) {
        const xMin = box.x0 - border, xMax = box.x1 + border;
        const yMin = box.y0 - border, yMax = box.y1 + border;
        for (const hole of protection.rectangles) {
            if (hole.y0 >= yMax) {
                if (sorted) break;
                continue;
            }
            if (hole.x0 < xMax && xMin < hole.x1 && yMin < hole.y1) return true;
        }
    }
    return false;
}

/** 容忍轻微 JPEG 压缩噪声与少量孤立振铃噪点的近纯色/压缩渐变快路径；先按气泡边线安全夹紧并共享多行兄弟框上下文。 */
function planNearFlatBubbleRepair(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    clamped: ReadonlyArray<MangaMaskClampResult>,
    budget: {remaining: number},
): ((target: Uint8ClampedArray) => void) | undefined {
    const clampedBoxes = clamped.map(entry => entry.box);
    const siblings = clampedBoxes.length > 1 ? clampedBoxes : undefined;
    const plans: Array<(target: Uint8ClampedArray) => void> = [];
    for (let index = 0; index < clampedBoxes.length; index++) {
        const box = clampedBoxes[index];
        const repair = planNearFlatOpaqueRepair(pixels, width, height, box, budget, {
            minWidth: 1, minHeight: 1, maxOutlierRatio: 0.06, maxOutlierRun: 3,
            siblingBoxes: siblings, skipPureFlat: !clamped[index].clamped, cleanClippedHalo: true,
        }) ?? (box.x0 >= 1 && box.y0 >= 1 && box.x1 < width && box.y1 < height
            ? planNoisyGradientRepair(pixels, width, box.x0 - 1, box.y0 - 1, box.x1 - box.x0 + 2, box.y1 - box.y0 + 2, budget, {requireInk: true})
            : undefined);
        if (!repair) return undefined;
        plans.push(repair);
    }
    return target => { for (const repair of plans) repair(target); };
}

function regionFootprint(region: MangaRegion, width: number, height: number) {
    const box = region.bbox, padding = Math.max(24, Math.round(region.fontSize));
    let x0 = Math.max(0, Math.floor(box.x0) - padding), y0 = Math.max(0, Math.floor(box.y0) - padding);
    let x1 = Math.min(width, Math.ceil(box.x1) + padding), y1 = Math.min(height, Math.ceil(box.y1) + padding);
    for (const mask of maskBoxes(region, width, height)) {
        x0 = Math.min(x0, mask.x0 - 2); y0 = Math.min(y0, mask.y0 - 2);
        x1 = Math.max(x1, mask.x1 + 2); y1 = Math.max(y1, mask.y1 + 2);
    }
    return {x0, y0, x1, y1};
}

interface PendingMangaEntry {
    region: MangaRegion;
    precomputed?: ReadonlyArray<MangaMaskClampResult | undefined>;
}

/** 将空间邻近、掩码余量与半透明外周一致且不放大 LaMa 桶面积预算的纹理区域合并为单次多掩码推理组。 */
function coalescePendingMangaRegions(
    pending: MangaRegion[],
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    precomputedMap: Map<MangaRegion, MangaMaskClampResult[]>,
): PendingMangaEntry[] {
    if (pending.length <= 1) {
        return pending.map(region => ({region, precomputed: precomputedMap.get(region)}));
    }
    interface CoalesceGroup {
        regions: MangaRegion[];
        union: OcrLine['bbox'];
        sumBucketArea: number;
        margin: number;
        translucentAlpha: number | undefined;
        coalescable: boolean;
    }
    const groups: CoalesceGroup[] = [];
    for (const region of pending) {
        const boxes = maskBoxes(region, width, height);
        const fp = regionFootprint(region, width, height);
        const bucketArea = snapLamaBucket(Math.max(1, fp.x1 - fp.x0)) * snapLamaBucket(Math.max(1, fp.y1 - fp.y0));
        const margin = maskMarginForFontSize(region.fontSize);
        const rawAlpha = uniformMaskAlpha(pixels, width, height, boxes);
        const translucentAlpha = rawAlpha !== undefined && rawAlpha < 255 ? rawAlpha : undefined;
        const coalescable = getMangaMaskClamp(region) === undefined && !(region.ruby && region.ruby.length > 0);
        const match = coalescable ? groups.find(group => {
            if (!group.coalescable || group.margin !== margin || group.translucentAlpha !== translucentAlpha) return false;
            const ux0 = Math.min(group.union.x0, fp.x0);
            const uy0 = Math.min(group.union.y0, fp.y0);
            const ux1 = Math.max(group.union.x1, fp.x1);
            const uy1 = Math.max(group.union.y1, fp.y1);
            const uw = ux1 - ux0, uh = uy1 - uy0;
            return uw <= 512 && uh <= 512
                && snapLamaBucket(uw) * snapLamaBucket(uh) <= group.sumBucketArea + bucketArea;
        }) : undefined;
        if (match) {
            match.regions.push(region);
            match.union = {
                x0: Math.min(match.union.x0, fp.x0),
                y0: Math.min(match.union.y0, fp.y0),
                x1: Math.max(match.union.x1, fp.x1),
                y1: Math.max(match.union.y1, fp.y1),
            };
            match.sumBucketArea += bucketArea;
        } else {
            groups.push({regions: [region], union: fp, sumBucketArea: bucketArea, margin, translucentAlpha, coalescable});
        }
    }
    return groups.map(group => {
        if (group.regions.length === 1) {
            const single = group.regions[0]!;
            return {region: single, precomputed: precomputedMap.get(single)};
        }
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        let maxFontSize = 0;
        const sourceBoxes: OcrLine['bbox'][] = [];
        const precomputed: Array<MangaMaskClampResult | undefined> = [];
        let hasPrecomputed = false;
        for (const r of group.regions) {
            x0 = Math.min(x0, r.bbox.x0);
            y0 = Math.min(y0, r.bbox.y0);
            x1 = Math.max(x1, r.bbox.x1);
            y1 = Math.max(y1, r.bbox.y1);
            if (r.fontSize > maxFontSize) maxFontSize = r.fontSize;
            const rSources = r.sourceBoxes ?? [r.bbox];
            sourceBoxes.push(...rSources);
            const cached = precomputedMap.get(r);
            if (cached) {
                hasPrecomputed = true;
                precomputed.push(...cached);
            } else {
                for (let k = 0; k < rSources.length; k++) precomputed.push(undefined);
            }
        }
        return {
            region: {
                text: group.regions.map(r => r.text).join(' '),
                bbox: {x0, y0, x1, y1},
                fontSize: maxFontSize,
                sourceBoxes,
            },
            ...(hasPrecomputed ? {precomputed} : {}),
        };
    });
}

function footprintsOverlap(a: OcrLine['bbox'], b: OcrLine['bbox']): boolean {
    return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function canReuseComplexPixels(
    regions: MangaRegion[],
    pending: MangaRegion[],
    coalescedPending: ReadonlyArray<PendingMangaEntry>,
    simpleRepairs: Array<((target: Uint8ClampedArray) => void) | null | undefined>,
    width: number,
    height: number,
): boolean {
    const pendingSet = new Set(pending);
    const active = regions.filter((region, index) => pendingSet.has(region) || Boolean(simpleRepairs[index]));
    if (active.length <= 1) return true;
    const rects = active.map(region => regionFootprint(region, width, height));
    for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
            if (footprintsOverlap(rects[i], rects[j])) return false;
        }
    }
    const simpleRects = regions
        .filter((_, index) => Boolean(simpleRepairs[index]))
        .map(region => regionFootprint(region, width, height));
    const coalescedRects = coalescedPending.map(entry => regionFootprint(entry.region, width, height));
    for (let i = 0; i < coalescedRects.length; i++) {
        const cr = coalescedRects[i];
        for (let j = 0; j < simpleRects.length; j++) {
            if (footprintsOverlap(cr, simpleRects[j])) return false;
        }
        for (let j = i + 1; j < coalescedRects.length; j++) {
            if (footprintsOverlap(cr, coalescedRects[j])) return false;
        }
    }
    return true;
}

const defaultCanPrewarm = () => localInferenceLimits().jobs >= 2 ? isMangaInpaintAssetCached() : Promise.resolve(false);

export function createMangaInpaintingRuntime(
    create: (signal?: AbortSignal,progress?:(percent?:number,initializing?:boolean)=>void) => Promise<InpaintPort>,
    canPrewarm: () => Promise<boolean> = defaultCanPrewarm,
) {
    let service: InpaintPort | undefined, idle: ReturnType<typeof setTimeout> | undefined;
    let tail: Promise<void> = Promise.resolve();
    let lastPreparing: [percent?: number, initializing?: boolean] | undefined;
    const preparingListeners = new Set<(percent?: number, initializing?: boolean) => void>();
    function emitPreparing(...args: [percent?: number, initializing?: boolean]) {
        lastPreparing = args;
        for (const listener of preparingListeners) listener(...args);
    }
    function queue<T>(operation:()=>Promise<T>) {const result=tail.then(operation);tail=result.then(()=>undefined,()=>undefined);return result;}
    function scheduleIdle() {
        clearTimeout(idle);
        const idleMs = localModelIdleMs((globalThis.navigator as {deviceMemory?: number} | undefined)?.deviceMemory ?? 8);
        idle = setTimeout(() => { void queue(release).catch(() => undefined); }, idleMs);
    }
    async function release() {clearTimeout(idle);idle=undefined;const current=service;service=undefined;await current?.release();}
    return {
        /** 仅在多任务预算充裕且 LaMa 模型已落盘缓存时，于文字翻译期间并行预热会话；预热路径吞掉失败，不阻断正式修补重试。 */
        async prewarm(signal?: AbortSignal): Promise<void> {
            if (service || signal?.aborted) return;
            if (!(await canPrewarm().catch(() => false))) return;
            await withMangaModelAdmission(() => queue(async () => {
                if (service || signal?.aborted) return;
                clearTimeout(idle);
                try {
                    emitPreparing();
                    try { service = await create(signal, emitPreparing); }
                    finally { lastPreparing = undefined; }
                } catch {
                    // 预热失败仅在预热路径忽略；正式修补仍会重建会话并按原契约上报错误。
                } finally {
                    if (service) scheduleIdle();
                }
            }));
        },
        repair(pixels:Uint8ClampedArray,width:number,height:number,regions:MangaRegion[],signal?:AbortSignal,onPreparing?:(percent?:number,initializing?:boolean)=>void,onRepair?:(done:number,total:number)=>void,backgrounds?:MangaBackground[],options?:{
            reuseUniformPixels?:boolean;reuseResultPixels?:boolean;protection?:MangaAlphaProtection;onRotatedLabelRestored?:(index:number)=>void;
        }) {
            return withMangaModelAdmission(() => {
                const flatBudget={remaining:2_097_152}, nearFlatBudget={remaining:2_097_152};
                const rotatedRepairs=regions.some(region=>region.quarterTurn)?regions.map((region,index)=>{
                    const sources=region.sourceBoxes??[region.bbox];
                    if(!region.quarterTurn||sources.length!==1)return;
                    const boxes=maskBoxes(region,width,height);
                    if(regionTouchesProtection(options?.protection,boxes,2))return;
                    const [mask]=boxes;
                    const repair=planImageFlatTextRepair(pixels,width,height,{mask,source:sources[0],fontSize:region.fontSize,rotatedLabel:true},flatBudget);
                    if(repair)return(target:Uint8ClampedArray)=>{repair(target);options?.onRotatedLabelRestored?.(index);};
                }):[];
                // 不同标签页的图片任务可以并发到达这里。已确认无需模型的页面
                // 默认复制像素；只有独占调用方显式选择时复用完整均匀页。
                // 不访问端口、队列和空闲计时；缺失分类仍按原流程采样。
                if (regions.every((_,index)=>backgrounds?.[index]?.uniform===true&&!rotatedRepairs[index])) {
                    return Promise.resolve().then(()=>{assertMangaOcrActive(signal);return options?.reuseUniformPixels===true ? pixels : new Uint8ClampedArray(pixels);});
                }
                // 先在未改变的原图上按区域验证透明保护与确定性修补；成功后才执行，不以已修补像素证明后续区域。
                const precomputedClampedMap = new Map<MangaRegion, MangaMaskClampResult[]>();
                const simpleRepairs = regions.map((region,index) => {
                    if (rotatedRepairs[index]) return rotatedRepairs[index];
                    if (backgrounds?.[index]?.uniform === true) return null;
                    const boxes = maskBoxes(region,width,height);
                    if (regionTouchesProtection(options?.protection, boxes, 1)) return undefined;
                    const sources=region.sourceBoxes??[region.bbox],sourceSize=createMangaMaskFontResolver(region);
                    const repairs = boxes.map((box,sourceIndex) => planMangaGradientRepair(pixels,width,
                        box.x0-1,box.y0-1,box.x1-box.x0+2,box.y1-box.y0+2)
                        ??planImageFlatTextRepair(pixels,width,height,{mask:box,source:sources[sourceIndex],fontSize:sourceSize(sources[sourceIndex]),vertical:region.vertical},flatBudget));
                    if (repairs.every(Boolean)) return (target:Uint8ClampedArray) => repairs.forEach(repair=>repair!(target));
                    const clamped = boxes.map((box, sourceIndex) => clampMangaMaskBox(pixels, width, height, box, sources[sourceIndex]));
                    const nearFlat = planNearFlatBubbleRepair(pixels, width, height, clamped, nearFlatBudget);
                    if (!nearFlat) precomputedClampedMap.set(region, clamped);
                    return nearFlat;
                });
                if (simpleRepairs.length === regions.length && simpleRepairs.every(repair => repair !== undefined)) {
                    return Promise.resolve().then(()=>{
                        assertMangaOcrActive(signal);
                        const result=options?.reuseUniformPixels===true ? pixels : new Uint8ClampedArray(pixels);
                        simpleRepairs.forEach(repair=>repair?.(result));return result;
                    });
                }
                const stopListening = onPreparing && !signal?.aborted ? (() => {
                    preparingListeners.add(onPreparing);
                    if (lastPreparing) onPreparing(...lastPreparing);
                    const remove = () => { preparingListeners.delete(onPreparing); };
                    signal?.addEventListener('abort', remove, {once: true});
                    return () => { remove(); signal?.removeEventListener('abort', remove); };
                })() : undefined;
                return queue(async()=>{
                clearTimeout(idle);
                try {
                    assertMangaOcrActive(signal);
                    return await (async () => {
                        const pending: MangaRegion[] = [];
                        const queuedSimple: Array<(target: Uint8ClampedArray) => void> = [];
                        for (let index = 0; index < regions.length; index++) {
                            const region = regions[index];
                            if (!rotatedRepairs[index] && (backgrounds?.[index] ?? mangaRegionBackground(pixels, width, height, region.bbox)).uniform) continue;
                            const repair = simpleRepairs[index];
                            if (repair) { queuedSimple.push(repair); continue; }
                            pending.push(region);
                        }
                        if (pending.length && !service) {
                            emitPreparing();
                            try { service = await create(signal, emitPreparing); }
                            finally { lastPreparing = undefined; }
                        }
                        stopListening?.();
                        assertMangaOcrActive(signal);
                        const coalescedPending = coalescePendingMangaRegions(pending, pixels, width, height, precomputedClampedMap);
                        const reuseComplex = options?.reuseResultPixels === true
                            && canReuseComplexPixels(regions, pending, coalescedPending, simpleRepairs, width, height);
                        const result = reuseComplex ? pixels : new Uint8ClampedArray(pixels);
                        for (const repair of queuedSimple) repair(result);
                        let completed = 0;
                        let nextMapping: PatchMapping | undefined;
                        for (let index = 0; index < coalescedPending.length; index++) {
                            assertMangaOcrActive(signal);
                            const entry = coalescedPending[index];
                            const region = entry.region;
                            const mapping = nextMapping ?? createMangaPatch(pixels, width, height, region, options?.protection, entry.precomputed);
                            nextMapping = undefined;
                            onRepair?.(completed, coalescedPending.length);
                            const running = service!.run(mapping.patch, signal, onPreparing,
                                () => createMangaPatch(pixels, width, height, region, options?.protection, entry.precomputed).patch);
                            if (index + 1 < coalescedPending.length && !signal?.aborted) {
                                // 在当前补丁由 Worker 推理的同时预构建下一区域的输入张量（最多提前 1 块）。
                                const nextEntry = coalescedPending[index + 1];
                                nextMapping = createMangaPatch(pixels, width, height, nextEntry.region, options?.protection, nextEntry.precomputed);
                            }
                            const output = await running;
                            assertMangaOcrActive(signal);
                            applyMangaPatch(result, width, region, mapping, output);
                            completed++;
                            onRepair?.(completed, coalescedPending.length);
                        }
                        return result;
                    })().catch(async error => {
                        if (signal?.aborted && (error as Error | undefined)?.name === 'AbortError') throw error;
                        const current=service;service=undefined;
                        await Promise.resolve().then(()=>current?.release()).catch(()=>undefined);
                        throw error;
                    });
                } finally {stopListening?.();if (service) scheduleIdle();}
                });
            });
        },
        /** 为普通网页纹理区域复用统一准入、串行队列与空闲释放生命周期执行单块 LaMa 修补。 */
        inpaintPatch(patch: MangaPatch, signal?: AbortSignal): Promise<Float32Array> {
            return withMangaModelAdmission(() => queue(async () => {
                assertMangaOcrActive(signal);
                clearTimeout(idle);
                try {
                    if (!service) {
                        emitPreparing();
                        try { service = await create(signal, emitPreparing); }
                        finally { lastPreparing = undefined; }
                    }
                    assertMangaOcrActive(signal);
                    const output = await service.run(patch, signal);
                    assertMangaOcrActive(signal);
                    return output;
                } catch (error) {
                    if (signal?.aborted && (error as Error | undefined)?.name === 'AbortError') throw error;
                    const current = service;
                    service = undefined;
                    await Promise.resolve().then(() => current?.release()).catch(() => undefined);
                    throw error;
                } finally {
                    if (service) scheduleIdle();
                }
            }));
        },
        dispose:()=>queue(release),
    };
}

export async function createBrowserMangaInpainter(signal?:AbortSignal,progress?:(percent?:number,initializing?:boolean)=>void,onBroken?:()=>void):Promise<InpaintPort> {
    assertOnnxWasmRuntimeSupported();
    let lastPercent = -1;
    const model=await loadMangaInpaintAsset(signal,bytes=>{
        const percent=Math.min(99,Math.floor(bytes*100/MANGA_INPAINT_ASSET.bytes));
        if(percent!==lastPercent){lastPercent=percent;progress?.(percent);}
    });assertMangaOcrActive(signal);progress?.(undefined,true);
    const ort=await import('onnxruntime-web/webgpu');ort.env.wasm.numThreads=localHighThroughputWasmThreads();
    configureOnnxWasmBackend(ort.env.wasm,resolveOnnxWasmAssetPaths(mangaExtensionUrl,{leadingSlash:true}));
    const gpu=await probeWebGpu();
    assertMangaOcrActive(signal);
    let activeSignal=signal;
    let usingGpu=gpu.available;
    const gpuSessionOptions=resolveWebGpuSessionOptions({adapterSupportsF16:Boolean((gpu as {f16?:boolean}).f16),webGpuAvailable:gpu.available});
    const cpuSessionOptions=resolveWebGpuSessionOptions({adapterSupportsF16:false,webGpuAvailable:false});
    const session=await ort.InferenceSession.create(model,usingGpu?gpuSessionOptions:cpuSessionOptions).catch(error=>{
        assertMangaOcrActive(signal);
        if(!usingGpu)throw error;
        usingGpu=false;
        return ort.InferenceSession.create(model,cpuSessionOptions);
    });
    if(usingGpu)protectMangaSession(session,async()=>{
        assertMangaOcrActive(activeSignal);
        const bytes=await loadMangaInpaintAsset(activeSignal);assertMangaOcrActive(activeSignal);
        const cpu=await ort.InferenceSession.create(bytes,cpuSessionOptions);
        try {assertMangaOcrActive(activeSignal);}catch(error){await Promise.resolve().then(()=>cpu.release()).catch(()=>undefined);throw error;}
        usingGpu=false;
        return cpu;
    },()=>activeSignal,onBroken);
    try {assertMangaOcrActive(signal);} catch(error) {await Promise.resolve().then(()=>session.release()).catch(()=>undefined);throw error;}
    const disposeTensor = (tensor: {dispose(): void} | undefined) => {
        if (!tensor) return;
        try { tensor.dispose(); } catch { /* 逐个安全释放张量，避免设备丢失掩盖主错误或泄漏其余张量 */ }
    };
    return {run:async (patch,runSignal)=>{
        activeSignal=runSignal;
        let image: InstanceType<typeof ort.Tensor> | undefined;
        let mask: InstanceType<typeof ort.Tensor> | undefined;
        let output:Awaited<ReturnType<typeof session.run>>|undefined;
        try {
            image=new ort.Tensor('float32',patch.image,[1,3,patch.height,patch.width]);
            mask=new ort.Tensor('float32',patch.mask,[1,1,patch.height,patch.width]);
            output=await paceLocalInference(()=>{assertMangaOcrActive(runSignal);return session.run({image:image!,mask:mask!});},localCooperativePacerOptions(usingGpu));
            return new Float32Array(output.inpainted.data as Float32Array);
        } finally {
            disposeTensor(image);
            disposeTensor(mask);
            if (output) {
                for (const tensor of Object.values(output)) disposeTensor(tensor);
            }
        }
    },release:()=>session.release()};
}

async function createWorkerMangaInpainter(signal?:AbortSignal, progress?:(percent?:number,initializing?:boolean)=>void):Promise<InpaintPort> {
    const notify = (stage: 'preparing' | 'initializing' | 'recognizing', percent?:number) => progress?.(percent,stage==='initializing');
    await mangaInferenceClient.prepare('inpaint',signal,notify);
    return {
        run:(patch,runSignal,onPreparing,rebuild)=>{
            const base={type:'inpaint' as const};
            const onStage=(stage: 'preparing' | 'initializing' | 'recognizing', percent?:number) => onPreparing?.(percent,stage==='initializing');
            if (!rebuild) {
                return mangaInferenceClient.request({...base, patch}, runSignal, onStage);
            }
            let initial:MangaPatch|undefined=patch;
            return mangaInferenceClient.request(base,runSignal,onStage,undefined,async()=>{
                const next=initial??rebuild();
                initial=undefined;
                return {...base,patch:next};
            });
        },
        release:()=>mangaInferenceClient.release('inpaint'),
    };
}

interface FlatTextRepairRequest {
    mask: OcrLine['bbox'];
    source: OcrLine['bbox'];
    fontSize: number;
    vertical?: boolean;
    rotatedLabel?: boolean;
}

/** 完整外周验证双线性渐变背景后冻结颜色；要求实际存在渐变变化，避免把复杂区域误降为纯色。 */
function planMangaGradientRepair(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    left: number,
    top: number,
    width: number,
    height: number,
): ((target: Uint8ClampedArray) => void) | undefined {
    if (![imageWidth, left, top, width, height].every(Number.isSafeInteger) || imageWidth <= 0 || left < 0 || top < 0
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
    if (r10 === r00 && g10 === g00 && b10 === b00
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
    return target => {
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

/** 验证纯色底或旋转短标签书脊上的单一高对比墨色字形；返回计划仅写独占目标缓冲。 */
export function planImageFlatTextRepair(
    pixels: Uint8ClampedArray,
    imageWidth: number,
    imageHeight: number,
    request: FlatTextRepairRequest,
    budget: {remaining: number},
): ((target: Uint8ClampedArray) => void) | undefined {
    const {mask, source, fontSize, vertical, rotatedLabel} = request;
    const {x0, y0, x1, y1} = mask;
    const border = rotatedLabel ? 2 : 1;
    if (![imageWidth, imageHeight, x0, y0, x1, y1].every(Number.isSafeInteger) || imageWidth <= 0 || imageHeight <= 0
        || pixels.length < imageWidth * imageHeight * 4 || x0 < 1 || y0 < border || x1 >= imageWidth || y1 + border > imageHeight || x1 <= x0 || y1 <= y0
        || ![source.x0, source.y0, source.x1, source.y1, fontSize].every(Number.isFinite)
        || source.x0 < x0 || source.y0 < y0 || source.x1 > x1 || source.y1 > y1 || source.x1 <= source.x0 || source.y1 <= source.y0 || fontSize < 2 || fontSize > 512) return;
    const width = x1 - x0, height = y1 - y0, area = (width + 2) * (height + 2 * border);
    if (area > 65_536 || !Number.isSafeInteger(budget.remaining) || budget.remaining < area) return;
    budget.remaining -= area;
    const at = (x: number, y: number) => (y * imageWidth + x) * 4;
    const backgrounds = Array.from({length: rotatedLabel ? width + 2 : 1}, (_, index) => {
        const p = at(x0 - 1 + index, y0 - 1);
        return [pixels[p], pixels[p + 1], pixels[p + 2]];
    });
    const column = (x: number) => rotatedLabel ? x - x0 + 1 : 0;
    const same = (x: number, y: number) => {
        const p = at(x, y);
        return pixels[p + 3] === 255 && backgrounds[column(x)].every((value, c) => pixels[p + c] === value);
    };
    for (let x = x0 - 1; x <= x1; x++) for (let row = 1; row <= border; row++) if (!same(x, y0 - row) || !same(x, y1 + row - 1)) return;
    for (let y = y0; y < y1; y++) if (!same(x0 - 1, y) || !same(x1, y)) return;
    const backgroundKeys = backgrounds.map(([r, g, b]) => r * 65_536 + g * 256 + b), colors = new Map<number, number>();
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const p = at(x, y); if (pixels[p + 3] !== 255) return;
        const key = pixels[p] * 65_536 + pixels[p + 1] * 256 + pixels[p + 2]; if (key === backgroundKeys[column(x)]) continue;
        colors.set(key, (colors.get(key) ?? 0) + 1); if (colors.size > 512) return;
    }
    let foreground: number[] | undefined, bestCount = 0;
    for (const [key, count] of colors) {
        const color = [key >>> 16, (key >>> 8) & 255, key & 255];
        if (count > bestCount && backgrounds.every(background => getImageRgbContrast(color, background) >= 4.5)) { foreground = color; bestCount = count; }
    }
    if (!foreground) return;
    const inkColor = foreground;
    const blends = backgrounds.map(background => {
        const difference = inkColor.map((value, c) => value - background[c]);
        const channel = difference.reduce((best, value, c) => Math.abs(value) > Math.abs(difference[best]) ? c : best, 0);
        return {background, difference, channel};
    });
    const ink = new Uint8Array(width * height); let count = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const left = x + x0, top = y + y0, {background, difference, channel} = blends[column(left)];
        const p = at(left, top), coverage = (pixels[p + channel] - background[channel]) / difference[channel];
        if (coverage < 0 || coverage > 1 || difference.some((delta, c) => Math.abs(pixels[p + c] - (background[c] + delta * coverage)) > 1)) return;
        if (coverage > 0) {
            const anchored = rotatedLabel && left + 0.5 >= source.x0 && left + 0.5 < source.x1 && top + 0.5 >= source.y0 && top + 0.5 < source.y1;
            ink[y * width + x] = coverage < 0.5 ? 1 : anchored ? 3 : 2;
            count++;
        }
    }
    if (count < width * height * 0.01 || count > width * height * 0.75) return;
    const pixelsToRepair = rotatedLabel ? ink.slice() : undefined;
    const queue = new Uint32Array(count); let components = 0, shaped = 0;
    for (let start = 0; start < ink.length; start++) {
        if (!ink[start]) continue;
        if (++components > 256) return;
        let head = 0, tail = 1, left = width, top = height, right = 0, bottom = 0, strength = ink[start];
        queue[0] = start; ink[start] = 0;
        while (head < tail) {
            const index = queue[head++], x = index % width, y = Math.floor(index / width);
            left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
            for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
                const next = ny * width + nx; if (!ink[next]) continue;
                strength = Math.max(strength, ink[next]); ink[next] = 0; queue[tail++] = next;
            }
        }
        const w = right - left + 1, h = bottom - top + 1, columnText = vertical || rotatedLabel;
        const cross = columnText ? w : h, along = columnText ? h : w;
        const glyph = tail < w * h * 0.85 && cross >= fontSize * 0.5 && along >= fontSize * 0.25;
        if (strength < (rotatedLabel ? 3 : 2) || cross > fontSize * 1.5 || along > fontSize * 3
            || (left === 0 || top === 0 || right === width - 1 || bottom === height - 1) && !glyph) return;
        if (glyph) shaped++;
    }
    if (shaped < 2) return;
    const length = pixels.length;
    return target => {
        if (target.length !== length) throw new RangeError('纯色文字修补缓冲尺寸不一致');
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
            if (pixelsToRepair && !pixelsToRepair[(y - y0) * width + x - x0]) continue;
            const p = at(x, y), background = backgrounds[column(x)];
            for (let c = 0; c < 3; c++) target[p + c] = background[c];
            target[p + 3] = 255;
        }
    };
}

export const mangaInpaintingRuntime=/* @__PURE__ */ createMangaInpaintingRuntime(createWorkerMangaInpainter);
