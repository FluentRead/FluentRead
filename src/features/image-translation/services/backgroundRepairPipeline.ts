/**
 * @file src/features/image-translation/services/backgroundRepairPipeline.ts
 * 文件职责：提供统一且可插拔的背景修复策略管线，串联纯色、抗噪近纯色与残墨清扫、抗噪双线性渐变、细线底纹、斜向背景、可选神经 LaMa 及扩散回退，并向扫描版 PDF 导出公开 `repairScannedDocumentRegion` 端口。
 * 主要内容：实现容忍 JPEG/扫描压缩抖动的双线性渐变重建 `planNoiseTolerantGradientRepair`；定义 `BackgroundRepairStrategy` 策略注册接口与有序管线 `createBackgroundRepairPipeline`（同步与支持可选异步 LaMa 的异步入口）；导出 `repairScannedDocumentRegion` 将 PDF 页面文字区域安全修复而不改动目标框外像素。
 * 模块边界：无 DOM、无网络、无配置读取的纯像素策略编排；神经模型推理仅通过可选注入端口接入，未注入时自动走确定性修复链。
 */
import type {OcrLine} from '@/src/shared/image/types';
import type {ImageTextRegion} from '../paragraphs';
import {repairNearFlatImageCluster} from './imageBackgroundRepair';
import {consumeInpaintExtraDirtyRects, getInpaintDirtyRects, inpaintTextRegions, planHorizontalRuledLineRepair, planImageGradientRepair, planNoiseTolerantGradientRepair} from './inpainting';
export {planHorizontalRuledLineRepair, planNoiseTolerantGradientRepair};
import {planImageFlatTextRepair} from './flatTextRepair';
import {IMAGE_RULED_REPAIR_LIMITS, planImageRuledTextRepair} from './ruledTextRepair';
import {IMAGE_DIRECTIONAL_REPAIR_BUDGET, repairDirectionalImageBackground} from './directionalTextRepair';
import type {MangaAlphaProtection} from './mangaAlphaProtection';

export interface ScannedDocumentRegionBox {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface ScannedDocumentRepairResult {
    readonly pixels: Uint8ClampedArray;
    readonly repairedBoxes: number;
    readonly strategies: readonly string[];
    readonly dirtyRects: readonly OcrLine['bbox'][];
}

export interface BackgroundRepairClusterContext {
    readonly pixels: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
    readonly box: OcrLine['bbox'];
    readonly mask: Uint8Array;
    readonly left: number;
    readonly top: number;
    readonly frameWidth: number;
    readonly frameHeight: number;
    readonly protection?: MangaAlphaProtection;
    readonly budgets: {
        flat: {remaining: number};
        nearFlat: {remaining: number};
        ruled: {remaining: number};
        directional: {remaining: number};
    };
}

export interface BackgroundRepairStrategyResult {
    readonly dirtyBox?: OcrLine['bbox'];
}

export interface BackgroundRepairStrategy {
    readonly id: string;
    supports(context: BackgroundRepairClusterContext): boolean;
    repair(context: BackgroundRepairClusterContext): BackgroundRepairStrategyResult | undefined;
}

export interface AsyncNeuralInpaintPort {
    (
        pixels: Uint8ClampedArray,
        width: number,
        height: number,
        box: OcrLine['bbox'],
        signal?: AbortSignal,
    ): Promise<boolean>;
}

export interface BackgroundRepairPipeline {
    registerStrategy(strategy: BackgroundRepairStrategy, index?: number): void;
    listStrategies(): readonly string[];
    repairRegions(
        source: Uint8ClampedArray,
        width: number,
        height: number,
        boxes: readonly OcrLine['bbox'][],
        options?: {readonly inPlace?: boolean; readonly protection?: MangaAlphaProtection},
    ): ScannedDocumentRepairResult;
    repairRegionsAsync(
        source: Uint8ClampedArray,
        width: number,
        height: number,
        boxes: readonly OcrLine['bbox'][],
        options?: {readonly inPlace?: boolean; readonly protection?: MangaAlphaProtection; readonly signal?: AbortSignal},
    ): Promise<ScannedDocumentRepairResult>;
}

function buildSingleBoxContext(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    box: OcrLine['bbox'],
    protection: MangaAlphaProtection | undefined,
    budgets: BackgroundRepairClusterContext['budgets'],
): BackgroundRepairClusterContext | undefined {
    const x0 = Math.max(0, Math.floor(box.x0));
    const y0 = Math.max(0, Math.floor(box.y0));
    const x1 = Math.min(width, Math.ceil(box.x1));
    const y1 = Math.min(height, Math.ceil(box.y1));
    if (x1 <= x0 || y1 <= y0) return undefined;
    const left = Math.max(0, x0 - 1);
    const top = Math.max(0, y0 - 1);
    const right = Math.min(width, x1 + 1);
    const bottom = Math.min(height, y1 + 1);
    const frameWidth = right - left;
    const frameHeight = bottom - top;
    const mask = new Uint8Array(frameWidth * frameHeight);
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            mask[(y - top) * frameWidth + (x - left)] = 1;
        }
    }
    return {
        pixels,
        width,
        height,
        box: {x0, y0, x1, y1},
        mask,
        left,
        top,
        frameWidth,
        frameHeight,
        protection,
        budgets,
    };
}

function createDefaultRepairStrategies(): BackgroundRepairStrategy[] {
    return [
        {
            id: 'exact-flat',
            supports: ctx => !ctx.protection,
            repair(ctx) {
                const repair = planImageFlatTextRepair(
                    ctx.pixels,
                    ctx.width,
                    ctx.height,
                    {mask: ctx.box, source: ctx.box, fontSize: Math.max(2, ctx.box.y1 - ctx.box.y0)},
                    ctx.budgets.flat,
                );
                if (!repair) return undefined;
                repair(ctx.pixels);
                return {dirtyBox: ctx.box};
            },
        },
        {
            id: 'exact-gradient',
            supports: ctx => !ctx.protection
                && ctx.box.x0 > 0 && ctx.box.y0 > 0 && ctx.box.x1 < ctx.width && ctx.box.y1 < ctx.height,
            repair(ctx) {
                const repair = planImageGradientRepair(ctx.pixels, ctx.width, ctx.left, ctx.top, ctx.frameWidth, ctx.frameHeight, true);
                if (!repair) return undefined;
                repair(ctx.pixels);
                return {dirtyBox: ctx.box};
            },
        },
        {
            id: 'ruled-paper',
            supports: ctx => !ctx.protection,
            repair(ctx) {
                const plan = planImageRuledTextRepair(
                    ctx.pixels,
                    ctx.width,
                    ctx.height,
                    {left: ctx.left, top: ctx.top, width: ctx.frameWidth, height: ctx.frameHeight, mask: ctx.mask},
                    ctx.budgets.ruled,
                );
                if (plan) {
                    let complete = true;
                    for (let index = 0; index < ctx.mask.length; index++) {
                        if (ctx.mask[index] === 1 && !plan.kind[index]) {
                            complete = false;
                            break;
                        }
                    }
                    if (complete) {
                        for (let index = 0; index < ctx.mask.length; index++) {
                            if (ctx.mask[index] === 1 && plan.kind[index] === 2) {
                                const offset = ((Math.floor(index / ctx.frameWidth) + ctx.top) * ctx.width + (index % ctx.frameWidth) + ctx.left) * 4;
                                ctx.pixels[offset] = plan.colors[index * 3];
                                ctx.pixels[offset + 1] = plan.colors[index * 3 + 1];
                                ctx.pixels[offset + 2] = plan.colors[index * 3 + 2];
                            }
                        }
                        return {dirtyBox: ctx.box};
                    }
                }
                const horizontalRules = planHorizontalRuledLineRepair(
                    ctx.pixels,
                    ctx.width,
                    ctx.height,
                    ctx.left,
                    ctx.top,
                    ctx.frameWidth,
                    ctx.frameHeight,
                );
                if (!horizontalRules) return undefined;
                horizontalRules(ctx.pixels);
                return {dirtyBox: ctx.box};
            },
        },
        {
            id: 'near-flat-sweep',
            supports: ctx => !ctx.protection,
            repair(ctx) {
                const rect = {left: ctx.box.x0, top: ctx.box.y0, right: ctx.box.x1, bottom: ctx.box.y1};
                const outcome = repairNearFlatImageCluster(
                    ctx.pixels,
                    ctx.width,
                    ctx.height,
                    ctx.mask,
                    ctx.left,
                    ctx.top,
                    ctx.frameWidth,
                    ctx.frameHeight,
                    [rect],
                    {budget: ctx.budgets.nearFlat},
                );
                return outcome ? {dirtyBox: outcome.dirtyBox} : undefined;
            },
        },
        {
            id: 'noise-tolerant-gradient',
            supports: ctx => !ctx.protection
                && ctx.box.x0 > 0 && ctx.box.y0 > 0 && ctx.box.x1 < ctx.width && ctx.box.y1 < ctx.height,
            repair(ctx) {
                const repair = planNoiseTolerantGradientRepair(
                    ctx.pixels,
                    ctx.width,
                    ctx.height,
                    ctx.left,
                    ctx.top,
                    ctx.frameWidth,
                    ctx.frameHeight,
                );
                if (!repair) return undefined;
                repair(ctx.pixels);
                return {dirtyBox: ctx.box};
            },
        },
        {
            id: 'directional',
            supports: ctx => !ctx.protection
                && ctx.box.x0 > 0 && ctx.box.y0 > 0 && ctx.box.x1 < ctx.width && ctx.box.y1 < ctx.height,
            repair(ctx) {
                const applied = repairDirectionalImageBackground(
                    ctx.pixels,
                    ctx.width,
                    ctx.left,
                    ctx.top,
                    ctx.frameWidth,
                    ctx.frameHeight,
                    ctx.budgets.directional,
                );
                return applied ? {dirtyBox: ctx.box} : undefined;
            },
        },
    ];
}

/** 创建有序可插拔背景修复管线，支持同步确定性修复与可选异步神经 LaMa 增强。 */
export function createBackgroundRepairPipeline(options: {
    readonly strategies?: readonly BackgroundRepairStrategy[];
    readonly neuralInpaint?: AsyncNeuralInpaintPort;
} = {}): BackgroundRepairPipeline {
    const strategies: BackgroundRepairStrategy[] = options.strategies
        ? [...options.strategies]
        : createDefaultRepairStrategies();

    const makeBudgets = (): BackgroundRepairClusterContext['budgets'] => ({
        flat: {remaining: 2_097_152},
        nearFlat: {remaining: 2_097_152},
        ruled: {remaining: IMAGE_RULED_REPAIR_LIMITS.pagePixels},
        directional: {remaining: IMAGE_DIRECTIONAL_REPAIR_BUDGET},
    });

    const fallbackDiffuse = (
        pixels: Uint8ClampedArray,
        width: number,
        height: number,
        box: OcrLine['bbox'],
        protection: MangaAlphaProtection | undefined,
    ): OcrLine['bbox'][] => {
        const region: ImageTextRegion = {text: '', bbox: box};
        const clamps = new Map([[region, box]]);
        inpaintTextRegions(pixels, width, height, [region], true, protection, clamps);
        const extra = consumeInpaintExtraDirtyRects(pixels);
        return [...getInpaintDirtyRects([region], width, height, clamps), ...extra];
    };

    const runSync = (
        source: Uint8ClampedArray,
        width: number,
        height: number,
        boxes: readonly OcrLine['bbox'][],
        runOptions: {readonly inPlace?: boolean; readonly protection?: MangaAlphaProtection} = {},
    ): ScannedDocumentRepairResult => {
        const pixels = runOptions.inPlace ? source : new Uint8ClampedArray(source);
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
            || width <= 0 || height <= 0 || pixels.length < width * height * 4 || boxes.length === 0) {
            return {pixels, repairedBoxes: 0, strategies: [], dirtyRects: []};
        }
        const budgets = makeBudgets();
        const usedStrategies: string[] = [];
        const dirtyRects: OcrLine['bbox'][] = [];
        let repairedBoxes = 0;

        for (const box of boxes) {
            const ctx = buildSingleBoxContext(pixels, width, height, box, runOptions.protection, budgets);
            if (!ctx) continue;
            let handled = false;
            for (const strategy of strategies) {
                if (!strategy.supports(ctx)) continue;
                const outcome = strategy.repair(ctx);
                if (outcome) {
                    usedStrategies.push(strategy.id);
                    if (outcome.dirtyBox) dirtyRects.push(outcome.dirtyBox);
                    repairedBoxes++;
                    handled = true;
                    break;
                }
            }
            if (!handled) {
                const rects = fallbackDiffuse(pixels, width, height, ctx.box, runOptions.protection);
                usedStrategies.push('diffusion-fallback');
                dirtyRects.push(...rects);
                repairedBoxes++;
            }
        }
        return {pixels, repairedBoxes, strategies: usedStrategies, dirtyRects};
    };

    return {
        registerStrategy(strategy, index) {
            const existing = strategies.findIndex(item => item.id === strategy.id);
            if (existing >= 0) strategies.splice(existing, 1);
            if (index !== undefined && index >= 0 && index <= strategies.length) {
                strategies.splice(index, 0, strategy);
            } else {
                strategies.push(strategy);
            }
        },
        listStrategies() {
            return strategies.map(strategy => strategy.id);
        },
        repairRegions: runSync,
        async repairRegionsAsync(source, width, height, boxes, runOptions = {}) {
            runOptions.signal?.throwIfAborted();
            const pixels = runOptions.inPlace ? source : new Uint8ClampedArray(source);
            if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
                || width <= 0 || height <= 0 || pixels.length < width * height * 4 || boxes.length === 0) {
                return {pixels, repairedBoxes: 0, strategies: [], dirtyRects: []};
            }
            const budgets = makeBudgets();
            const usedStrategies: string[] = [];
            const dirtyRects: OcrLine['bbox'][] = [];
            let repairedBoxes = 0;

            for (const box of boxes) {
                runOptions.signal?.throwIfAborted();
                const ctx = buildSingleBoxContext(pixels, width, height, box, runOptions.protection, budgets);
                if (!ctx) continue;
                let handled = false;
                for (const strategy of strategies) {
                    if (!strategy.supports(ctx)) continue;
                    const outcome = strategy.repair(ctx);
                    if (outcome) {
                        usedStrategies.push(strategy.id);
                        if (outcome.dirtyBox) dirtyRects.push(outcome.dirtyBox);
                        repairedBoxes++;
                        handled = true;
                        break;
                    }
                }
                if (!handled && options.neuralInpaint) {
                    const neuralApplied = await options.neuralInpaint(pixels, width, height, ctx.box, runOptions.signal);
                    if (neuralApplied) {
                        usedStrategies.push('neural-lama');
                        dirtyRects.push(ctx.box);
                        repairedBoxes++;
                        handled = true;
                    }
                }
                if (!handled) {
                    const rects = fallbackDiffuse(pixels, width, height, ctx.box, runOptions.protection);
                    usedStrategies.push('diffusion-fallback');
                    dirtyRects.push(...rects);
                    repairedBoxes++;
                }
            }
            return {pixels, repairedBoxes, strategies: usedStrategies, dirtyRects};
        },
    };
}

const defaultBackgroundRepairPipeline = createBackgroundRepairPipeline();

/**
 * 扫描版 PDF 公开背景修复端口（#12 跨模块契约）：
 * 按纯色 → 抗噪近纯色 → 抗噪渐变 → 细线纸面 → 斜向背景 → 扩散回退顺序清理扫描文字像素，
 * 替代生硬的纯色矩形遮罩，保留泛黄/阴影/横线纸张质感。
 */
export function repairScannedDocumentRegion(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    boxes: ReadonlyArray<ScannedDocumentRegionBox>,
    options: {readonly inPlace?: boolean} = {},
): ScannedDocumentRepairResult {
    const normalizedBoxes: OcrLine['bbox'][] = boxes.flatMap(box => {
        if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) {
            return [];
        }
        return [{x0: box.x, y0: box.y, x1: box.x + box.width, y1: box.y + box.height}];
    });
    return defaultBackgroundRepairPipeline.repairRegions(rgba, width, height, normalizedBoxes, options);
}
