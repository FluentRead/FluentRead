/**
 * @file src/features/image-translation/inpainting/pipeline.ts
 * 文件职责：封装面向 Web、漫画、PDF 图表与扫描件导出四条管线的统一背景修复入口，串联透明跳过/保护、纯色快路径、笔画级修复、可选神经 LaMa 与薄笔画 BFS 回退。
 * 主要内容：导出同步入口 `runUnifiedBackgroundRepairSync` 与支持异步 `AsyncNeuralInpaintPort` 的 `runUnifiedBackgroundRepair`；已确认 `isOpaquePage` 时跳过全量透明扫描；将 `deferTexturedFill` 仅在注入神经端口时开启，使 LaMa 看到完整原始纹理上下文，失败或取消时自动回落至紧凑薄笔画 BFS；统一返回 `modifiedBoxes`、`vectorEraseRects`、`highlightEraseSpans`、`texturedBoxes`、`classifications` 与 `stats`。
 * 模块边界：仅编排同目录 `alphaProtection`、`neuralLama`、`strokeRepair` 及 `core/sceneIr` 类型，无 DOM/网络/ONNX 依赖，也不修改旧 `services/*` 模块。
 */
import type {HighlightEraseSpan, ImageBox, VectorEraseRect} from '../core/sceneIr';
import {planAlphaProtection, type AlphaProtection} from './alphaProtection';
import type {AsyncNeuralInpaintPort} from './neuralLama';
import {
    fillPendingExternalStrokeMaskBfs,
    fillPendingStrokeMaskBfs,
    runStrokeRepair,
    type RegionBackgroundClassification,
    type StrokeRepairRegion,
    type StrokeRepairStats,
} from './strokeRepair';

/** 统一背景修复管线的执行参数。 */
export interface UnifiedBackgroundRepairOptions {
    /** 是否直接原地写入输入 RGBA 缓冲；默认返回副本。 */
    readonly inPlace?: boolean;
    /** 上游版面分析确认整页不透明时跳过透明保护扫描。 */
    readonly isOpaquePage?: boolean;
    /** 严格模式：对未确认外周的写入范围要求全不透明像素。 */
    readonly requireConfirmedTransparency?: boolean;
    /** 外部已冻结的透明保护区；提供后不再重复扫描。 */
    readonly protection?: AlphaProtection;
    /** 可选异步神经修补端口（如 LaMa），仅作用于 `'textured'` 区域。 */
    readonly neuralInpaint?: AsyncNeuralInpaintPort;
    /** 异步取消信号。 */
    readonly signal?: AbortSignal;
    /** 是否开启 3px 平区去振铃 pass；默认开启。 */
    readonly enableDeringing?: boolean;
    /** 在混合矢量覆盖模式下，跳过可被 `vectorEraseRects` + `highlightEraseSpans` 完整覆盖的非透明保护框像素突变。 */
    readonly skipPixelMutationForVectorBoxes?: boolean;
}

/** 统一背景修复管线的耗时与路径统计。 */
export interface UnifiedBackgroundRepairStats extends StrokeRepairStats {
    readonly elapsedMs: number;
    readonly alphaProtectionSkipped: boolean;
    readonly neuralRegions: number;
    readonly neuralFallbackRegions: number;
}

/** 统一背景修复管线的输出结果。 */
export interface UnifiedBackgroundRepairResult {
    readonly pixels: Uint8ClampedArray;
    readonly modifiedBoxes: readonly ImageBox[];
    readonly vectorEraseRects: readonly VectorEraseRect[];
    readonly highlightEraseSpans: readonly HighlightEraseSpan[];
    readonly texturedBoxes: readonly ImageBox[];
    readonly classifications: readonly RegionBackgroundClassification[];
    readonly stats: UnifiedBackgroundRepairStats;
}

function nowMs(): number {
    return globalThis.performance?.now() ?? Date.now();
}

function hasValidBuffer(pixels: Uint8ClampedArray, width: number, height: number): boolean {
    return Number.isSafeInteger(width)
        && Number.isSafeInteger(height)
        && width > 0
        && height > 0
        && pixels.length >= width * height * 4;
}

function emptyResult(pixels: Uint8ClampedArray, startMs: number, alphaProtectionSkipped: boolean): UnifiedBackgroundRepairResult {
    return {
        pixels,
        modifiedBoxes: [],
        vectorEraseRects: [],
        highlightEraseSpans: [],
        texturedBoxes: [],
        classifications: [],
        stats: {
            elapsedMs: nowMs() - startMs,
            alphaProtectionSkipped,
            uniformFastPathBoxes: 0,
            strokeMaskReusedBoxes: 0,
            fastSnapColumns: 0,
            bfsColumns: 0,
            maxBfsLayers: 0,
            descenderPixelsErased: 0,
            deringedPixels: 0,
            neuralRegions: 0,
            neuralFallbackRegions: 0,
            bfsFallbackPixels: 0,
        },
    };
}

function resolveProtectionBoxes(
    region: StrokeRepairRegion,
    width: number,
    height: number,
    pad: number,
): ImageBox[] {
    const out: ImageBox[] = [];
    for (const raw of (region.sourceBoxes ?? [region.bbox])) {
        if (
            !Number.isFinite(raw.x0) || !Number.isFinite(raw.y0)
            || !Number.isFinite(raw.x1) || !Number.isFinite(raw.y1)
        ) continue;
        const x0 = Math.max(0, Math.floor(raw.x0));
        const y0 = Math.max(0, Math.floor(raw.y0));
        const x1 = Math.min(width, Math.ceil(raw.x1));
        const y1 = Math.min(height, Math.ceil(raw.y1));
        if (!(x1 > x0 && y1 > y0)) continue;
        if (pad > 0) {
            out.push({
                x0: Math.max(x0 > 0 ? 1 : 0, x0 - pad),
                y0: Math.max(y0 > 0 ? 1 : 0, y0 - pad),
                x1: Math.min(x1 < width ? width - 1 : width, x1 + pad),
                y1: Math.min(y1 < height ? height - 1 : height, y1 + pad),
            });
        } else {
            out.push({x0, y0, x1, y1});
        }
    }
    return out;
}

function resolveProtection(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    regions: readonly StrokeRepairRegion[],
    options: UnifiedBackgroundRepairOptions,
): {protection: AlphaProtection | undefined; skipped: boolean} {
    if (options.protection) return {protection: options.protection, skipped: false};
    if (options.isOpaquePage === true) return {protection: undefined, skipped: true};
    const activeRegions = regions.filter(region => !region.preserveSource);
    const pad = options.requireConfirmedTransparency ? 0 : 2;
    const protection = planAlphaProtection(pixels, width, height, activeRegions, {
        requireConfirmedTransparency: options.requireConfirmedTransparency,
        resolveBoxes: (region, w, h) => resolveProtectionBoxes(region, w, h, pad),
    });
    return {protection, skipped: false};
}

/**
 * 同步统一背景修复入口（适用于无神经模型的扫描件 PDF 导出与纯确定性修补路径）。
 */
export function runUnifiedBackgroundRepairSync(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    regions: readonly StrokeRepairRegion[],
    options: Omit<UnifiedBackgroundRepairOptions, 'neuralInpaint' | 'signal'> = {},
): UnifiedBackgroundRepairResult {
    const startMs = nowMs();
    const out = options.inPlace ? pixels : new Uint8ClampedArray(pixels);
    if (!hasValidBuffer(out, width, height) || regions.length === 0) {
        return emptyResult(out, startMs, options.isOpaquePage === true);
    }

    const {protection, skipped} = resolveProtection(out, width, height, regions, options);
    const repaired = runStrokeRepair(out, width, height, regions, {
        protection,
        enableDeringing: options.enableDeringing,
        deferTexturedFill: false,
        skipPixelMutationForVectorBoxes: options.skipPixelMutationForVectorBoxes,
    });

    return {
        pixels: out,
        modifiedBoxes: repaired.modifiedBoxes,
        vectorEraseRects: repaired.vectorEraseRects,
        highlightEraseSpans: repaired.highlightEraseSpans,
        texturedBoxes: repaired.texturedBoxes,
        classifications: repaired.classifications,
        stats: {
            elapsedMs: nowMs() - startMs,
            alphaProtectionSkipped: skipped,
            ...repaired.stats,
            neuralRegions: 0,
            neuralFallbackRegions: 0,
        },
    };
}

/**
 * 统一背景修复主管线：
 * 1) 不透明页跳过 alpha 扫描；否则冻结低透明度保护区
 * 2) `O(perim)` 纯色外周快速通道
 * 3) 笔画级局部背景修补（纯色/振铃/高亮分段/渐变/横线）
 * 4) 仅对 `'textured'` 区域调用可选异步 `neuralInpaint`
 * 5) 未处理或神经回退区域执行紧凑薄笔画 BFS 填充
 */
export async function runUnifiedBackgroundRepair(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    regions: readonly StrokeRepairRegion[],
    options: UnifiedBackgroundRepairOptions = {},
): Promise<UnifiedBackgroundRepairResult> {
    const startMs = nowMs();
    const out = options.inPlace ? pixels : new Uint8ClampedArray(pixels);
    if (!hasValidBuffer(out, width, height) || regions.length === 0) {
        return emptyResult(out, startMs, options.isOpaquePage === true);
    }

    const {protection, skipped} = resolveProtection(out, width, height, regions, options);
    const neuralInpaint = options.neuralInpaint;
    const repaired = runStrokeRepair(out, width, height, regions, {
        protection,
        enableDeringing: options.enableDeringing,
        deferTexturedFill: Boolean(neuralInpaint),
        skipPixelMutationForVectorBoxes: options.skipPixelMutationForVectorBoxes,
    });

    let neuralRegions = 0;
    let neuralFallbackRegions = 0;
    let bfsFallbackPixels = repaired.stats.bfsFallbackPixels;
    let maxBfsLayers = repaired.stats.maxBfsLayers;

    if (neuralInpaint) {
        for (const pending of repaired.pendingMasks) {
            const applied = !options.signal?.aborted
                && await neuralInpaint(out, width, height, pending.box, options.signal);
            if (applied) {
                neuralRegions += 1;
                const ext = fillPendingExternalStrokeMaskBfs(out, width, pending);
                bfsFallbackPixels += ext.filledPixels;
                if (ext.layers > maxBfsLayers) maxBfsLayers = ext.layers;
                continue;
            }
            neuralFallbackRegions += 1;
            const fallback = fillPendingStrokeMaskBfs(out, width, pending);
            bfsFallbackPixels += fallback.filledPixels;
            if (fallback.layers > maxBfsLayers) maxBfsLayers = fallback.layers;
        }
    }

    return {
        pixels: out,
        modifiedBoxes: repaired.modifiedBoxes,
        vectorEraseRects: repaired.vectorEraseRects,
        highlightEraseSpans: repaired.highlightEraseSpans,
        texturedBoxes: repaired.texturedBoxes,
        classifications: repaired.classifications,
        stats: {
            elapsedMs: nowMs() - startMs,
            alphaProtectionSkipped: skipped,
            ...repaired.stats,
            maxBfsLayers,
            bfsFallbackPixels,
            neuralRegions,
            neuralFallbackRegions,
        },
    };
}
