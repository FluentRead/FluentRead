/**
 * @file src/features/image-translation/runtime/offscreen/offscreenRuntime.ts
 * 后台选择的本地后端在加载图片前交给已有推理客户端，在串行任务边界生效。
 * 文件职责：在隔离 Offscreen 文档中编排图片重绘翻译、漫画局部修补及圈选文本识别主入口。
 * 主要内容：组合基础图像 I/O、单遍 PageLayoutIR 版面分析与对齐推导、不透明快跳过/Alpha 保护、OCR 缓存透明标记保留、翻译 RTT 并发投机修补、按需神经 LaMa 端口接线、统一笔画级背景修补与轻量化混合渲染计划（ImageRenderPlan），并保留漫画局部修补及圈选文本识别主入口；导出 `renderPreRecognizedImageInOffscreen` 支撑 Cloud Vision 1-RTT 多行拆框、透明保护、竖排与漫画图块重绘；普通图片 OCR 复用 `ocrRuntime` 完成缓存并在像素抓取后立即释放原图句柄；漫画背景清除模型失败时仍回退本地确定性修补。
 * 模块边界：该运行时只在具备 Canvas/DOM 的 Offscreen 环境执行，不直接接收 browser.runtime 事件；图像加载/裁剪/消息 I/O 归 offscreenImageIo，版面/修补/神经适配/排版/文本块绘制分别复用 layout、inpainting、rendering 统一模块，透明救援渲染归 alphaMatteRenderer。
 */
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {selectChangedTranslations, type OcrLine} from '@/src/features/image-translation/core';
import type {ImageViewport} from '@/src/shared/image/types';
import {areaRectToImageCrop, assembleAreaOcrLines, type AreaTranslationSelection, type AreaRecognitionResult} from '../../core/areaContract';
import type {
    HighlightEraseSpan,
    ImageBox,
    LayoutColumn,
    LayoutParagraph,
    LineGlyphMetrics,
    PageLayoutIR,
    VectorEraseRect,
} from '../../core/sceneIr';
import {analyzePageGlyphs, type LayoutLineInput} from '../../layout/pageGlyphDecomposition';
import {analyzePageLayoutIR, splitMultiLineParagraphBox} from '../../layout/pageLayoutTree';
import {inferPageAlignments} from '../../layout/pageAlignment';
import {
    AlphaProtectionError,
    clearAlphaProtectedRects,
    planAlphaProtection,
    regionTouchesAlphaProtection,
    type AlphaProtection,
} from '../../inpainting/alphaProtection';
import {
    createNeuralLamaPort,
    type AsyncNeuralInpaintPort,
    type NeuralModelRunner,
    type NeuralStrokeMaskEntry,
} from '../../inpainting/neuralLama';
import {runUnifiedBackgroundRepair, runUnifiedBackgroundRepairSync} from '../../inpainting/pipeline';
import type {RegionBackgroundClassification, StrokeRepairRegion} from '../../inpainting/strokeRepair';
import {formatRgbColor, type RegionBackgroundKind} from '../../rendering/harmonization';
import {
    buildImageRenderPlan,
    type HybridImageRenderPlan,
    type RepairClassification,
} from '../../rendering/renderPlan';
import {drawRenderTextBlocks} from '../../rendering/textBlockDraw';
import {imageMaskBoxIntersects} from '../../core/imageMaskBox';
import {mangaInferenceClient} from './mangaInferenceClient';
import {isMangaInpaintAssetCached, MangaModelAssetError} from './mangaOcrAssets';
import {hashOcrImageKey} from '../../ocr/ocrPreprocess';
import {lookupCachedImageRecognition, recognizeImage, storeCachedImageRecognition} from '../../ocr/ocrRuntime';
import {
    drawTranslatedImageText,
    canDrawTranslatedImageText,
    getImageSourceTextStyle,
    getImageSourceTypographyStyle,
    type ImageSourceTextStyle,
} from '../../rendering/rendering';
import {observeImageSourceTypographyGeometry} from '../../layout/sourceTypographyGeometry';
import {mightNeedRareImageFont, prepareRareImageFont} from '../../rendering/imageTextFont';
import {groupImageParagraphs, groupSourceBoxesIntoRows, type ImageTextRegion} from '../../paragraphs';
import {getAlignedImageLabelSlots} from '../../labelContext';
import {mangaOcrRuntime} from '../../ocr/mangaOcr';
import {
    createMangaBlankLayoutBudget,
    drawMangaTranslations,
    planMangaBlankTranslation,
    sampleMangaBackgrounds,
} from '../../rendering/mangaRendering';
import {getMangaBubblePlacement} from '../../ocr/mangaBubblePlacement';
import {findMangaBlankSpaces} from '../../layout/mangaBlankSpaces';
import {
    ImageAlphaProtectionUnavailableError,
    MangaAlphaProtectionLimitError,
    planMangaAlphaProtection,
} from '../../inpainting/mangaAlphaProtection';
import type {MangaRegion} from '../../core/mangaRegions';
import {numericProtection} from '../../core/mangaNumeric';
import {mangaInpaintingRuntime} from '../../inpainting/mangaInpainting';
import {encodeImageCanvas} from '../../core/imageEncoding';
import {mangaMaskBoxes, mangaMaskBoxIntersects, createMangaMaskFontResolver, mangaPatchRects, setMangaMaskClamp} from '../../mangaPatchResult';
import {
    checkImageCancellation,
    configureImageOffscreenBackgroundRuntime,
    cropAreaInOffscreen,
    cropImageWithDimensions,
    loadImage,
    reportProgress,
    throwIfImageOperationAborted,
    translateImageTextsInExtension,
    type ImageOffscreenBackgroundRuntime,
} from './offscreenImageIo';
import {
    boxesIntersect,
    clampBoxAwayFromProtected,
    encodeMangaPatches,
    imageAlphaSamplingAndWriteBoxes,
    imageAlphaUnchanged,
    imageDrawBounds,
    isRegionOutsideViewport,
    isValidBox,
    mangaPlacementBounds,
    prepareImageAlphaTextLayout,
    type OffscreenImageTranslationLine,
    type OffscreenImageTranslationResult,
} from './alphaMatteRenderer';

export {configureImageOffscreenBackgroundRuntime, cropAreaInOffscreen, translateImageTextsInExtension};
export type {ImageOffscreenBackgroundRuntime, OffscreenImageTranslationLine, OffscreenImageTranslationResult};

export interface PreRecognizedImageRegionInput {
    bbox: [number, number, number, number];
    source: string;
    translation: string;
    role?: string;
    align?: 'left' | 'center' | 'right';
    skipRender?: boolean;
    writingMode?: 'horizontal' | 'vertical';
}

export interface RenderPreRecognizedImageInput {
    image: string;
    regions: PreRecognizedImageRegionInput[];
    sourceLanguage: string;
    title?: string;
    signal?: AbortSignal;
    requestId?: string;
    preferRenderPlan?: boolean;
    manga?: boolean;
    mangaViewport?: ImageViewport;
}

export interface TranslateImageOffscreenOptions {
    preferRenderPlan?: boolean;
    useCache?: boolean;
}

export type OffscreenImageTranslationResultWithPlan = OffscreenImageTranslationResult & {
    renderPlan?: HybridImageRenderPlan;
    renderSkipped?: false;
};

function getParagraphLinePitch(region: ImageTextRegion): number | undefined {
    const sources = region.sourceBoxes;
    if (!sources || sources.length < 2 || region.vertical || region.quarterTurn) return undefined;
    const rows = groupSourceBoxesIntoRows(sources);
    if (rows.length < 2) return undefined;
    const pitches: number[] = [];
    for (let i = 1; i < rows.length; i++) {
        const delta = rows[i].y0 - rows[i - 1].y0;
        if (Number.isFinite(delta) && delta > 0) pitches.push(delta);
    }
    pitches.sort((a, b) => a - b);
    return pitches[pitches.length >> 1];
}

function estimateLayoutParagraphFontSize(paragraph: LayoutParagraph): number {
    const boxHeight = Math.max(1, paragraph.bbox.y1 - paragraph.bbox.y0);
    const rowCount = Math.max(1, paragraph.sourceBoxes.length);
    const raw = paragraph.baselinePitch > 0
        ? paragraph.baselinePitch / 1.24
        : paragraph.capHeight > 0
            ? paragraph.capHeight / 0.72
            : paragraph.xHeight > 0
                ? paragraph.xHeight / 0.52
                : boxHeight / rowCount;
    return Math.max(8, Math.min(boxHeight * 1.15, raw));
}

function clampBoxToLimit(box: ImageBox, limit: ImageBox | undefined): ImageBox {
    if (!limit) return box;
    return {
        x0: Math.max(box.x0, limit.x0),
        y0: Math.max(box.y0, limit.y0),
        x1: Math.min(box.x1, limit.x1),
        y1: Math.min(box.y1, limit.y1),
    };
}

function expandRepairedBox(box: ImageBox, minX: number, minY: number, maxX: number, maxY: number): ImageBox {
    const bh = Math.max(1, box.y1 - box.y0);
    const reachX = Math.min(10, Math.max(4, Math.round(bh * 0.18)));
    const reachY = Math.min(18, Math.max(5, Math.round(bh * 0.32)));
    return {
        x0: Math.max(minX, Math.floor(box.x0) - reachX),
        y0: Math.max(minY, Math.floor(box.y0) - reachY),
        x1: Math.min(maxX, Math.ceil(box.x1) + reachX),
        y1: Math.min(maxY, Math.ceil(box.y1) + reachY),
    };
}

function uploadRepairedDirtyBoxes(
    context: CanvasRenderingContext2D,
    sourcePixels: ImageData,
    width: number,
    height: number,
    modifiedBoxes: readonly ImageBox[],
): void {
    if (!modifiedBoxes.length) return;
    const expanded: ImageBox[] = [];
    let area = 0;
    for (const box of modifiedBoxes) {
        const next = expandRepairedBox(box, 0, 0, width, height);
        expanded.push(next);
        area += (next.x1 - next.x0) * (next.y1 - next.y0);
    }
    if (expanded.length && area < width * height * 0.5) {
        for (const box of expanded) {
            context.putImageData(sourcePixels, 0, 0, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
        }
    } else {
        context.putImageData(sourcePixels, 0, 0);
    }
}

function medianNumber(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[sorted.length >> 1];
}

interface CachedOcrMeta {
    readonly isOpaque?: boolean;
    readonly ocrConfidence?: number;
}

const MAX_CACHED_OPAQUE_FLAGS = 16;
const cachedOcrMeta = new Map<string, CachedOcrMeta>();

function buildOpaqueCacheKey(image: string, sourceLanguage: string): string {
    return `image\0${sourceLanguage}\0${hashOcrImageKey(image)}`;
}

function lookupCachedOcrMeta(key: string): CachedOcrMeta | undefined {
    const hit = cachedOcrMeta.get(key);
    if (hit === undefined) return undefined;
    cachedOcrMeta.delete(key);
    cachedOcrMeta.set(key, hit);
    return hit;
}

function storeCachedOcrMeta(key: string, value: CachedOcrMeta): void {
    cachedOcrMeta.delete(key);
    cachedOcrMeta.set(key, value);
    if (cachedOcrMeta.size > MAX_CACHED_OPAQUE_FLAGS) {
        const oldestKey = cachedOcrMeta.keys().next().value!;
        cachedOcrMeta.delete(oldestKey);
    }
}

function readRecognizedOcrConfidence(value: unknown): number | undefined {
    const raw = (value as {ocrConfidence?: unknown}).ocrConfidence;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : undefined;
}

function withOcrConfidence<T extends OffscreenImageTranslationResult>(result: T, ocrConfidence: number | undefined): T {
    return ocrConfidence === undefined ? result : {...result, ocrConfidence};
}

function strokeMaskKey(box: ImageBox): string {
    return `${Math.floor(box.x0)},${Math.floor(box.y0)},${Math.ceil(box.x1)},${Math.ceil(box.y1)}`;
}

/** 仅在本地 LaMa 模型权重已缓存且任务未取消时，惰性构造基于 `mangaInferenceClient` 的神经修补端口。 */
async function resolveOptionalNeuralLamaPort(
    repairRegions: readonly StrokeRepairRegion[],
    protection: AlphaProtection | undefined,
    signal?: AbortSignal,
): Promise<AsyncNeuralInpaintPort | undefined> {
    const ready = await isMangaInpaintAssetCached().catch(() => false);
    if (!ready || signal?.aborted) return undefined;
    const strokeMaskMap = new Map<string, NeuralStrokeMaskEntry>();
    for (const region of repairRegions) {
        if (region.strokeMask !== undefined && region.strokeMaskBox !== undefined) {
            strokeMaskMap.set(strokeMaskKey(region.bbox), {
                mask: region.strokeMask,
                maskBox: region.strokeMaskBox,
            });
        }
    }
    let unavailable = false;
    const runner: NeuralModelRunner = async (patch, runSignal) => {
        if (unavailable || runSignal?.aborted) return undefined;
        try {
            return await mangaInpaintingRuntime.inpaintPatch(patch, runSignal);
        } catch (error) {
            unavailable = true;
            throw error;
        }
    };
    return createNeuralLamaPort(runner, {
        protection,
        ...(strokeMaskMap.size ? {resolveStrokeMask: box => strokeMaskMap.get(strokeMaskKey(box))} : {}),
    });
}

const SPEC_PAD_X = 12;
const SPEC_PAD_Y = 20;

interface SpeculativeRegionEntry {
    readonly cropX0: number;
    readonly cropY0: number;
    readonly cropW: number;
    readonly cropH: number;
    readonly pixels: Uint8ClampedArray;
    readonly modifiedBoxes: ImageBox[];
    readonly vectorEraseRects: VectorEraseRect[];
    readonly highlightEraseSpans: HighlightEraseSpan[];
    readonly texturedBoxes: ImageBox[];
    readonly classifications: RegionBackgroundClassification[];
}

interface SpeculativeRepairPlan {
    readonly skipVectorMutation: boolean;
    readonly entries: Map<ImageTextRegion, SpeculativeRegionEntry>;
}

function shiftBox(box: ImageBox, dx: number, dy: number): ImageBox {
    return {x0: box.x0 + dx, y0: box.y0 + dy, x1: box.x1 + dx, y1: box.y1 + dy};
}

interface SpeculativeCancelState {
    cancelled: boolean;
    wake?: () => void;
}

function yieldSpeculativeStart(cancelState: SpeculativeCancelState): Promise<void> {
    return new Promise<void>(resolve => {
        const done = () => {
            clearTimeout(timer);
            cancelState.wake = undefined;
            resolve();
        };
        const timer = setTimeout(done, 0);
        cancelState.wake = done;
    });
}

/** 在等待翻译 RTT 期间按单区域裁剪并协作让出微任务，避免阻塞取消与进度回调，且绝不污染原像素缓冲。 */
async function runSpeculativeWebRepair(
    webContext: NormalWebPageContext,
    translatable: ReadonlyArray<{readonly line: ImageTextRegion}>,
    guards: readonly ImageTextRegion[],
    skipVectorMutation: boolean,
    cancelState: SpeculativeCancelState,
    signal?: AbortSignal,
): Promise<SpeculativeRepairPlan> {
    const {sourcePixels} = webContext.captured;
    const {width, height} = webContext.layoutIr;
    const allRegions = Array.from(webContext.paragraphByRegion.keys());
    const entries = new Map<ImageTextRegion, SpeculativeRegionEntry>();
    await yieldSpeculativeStart(cancelState);
    for (const {line} of translatable) {
        if (cancelState.cancelled || signal?.aborted) break;
        const glyphs = webContext.glyphsByRegion.get(line);
        if (!glyphs?.length) continue;
        let ux0 = Infinity;
        let uy0 = Infinity;
        let ux1 = -Infinity;
        let uy1 = -Infinity;
        for (const glyph of glyphs) {
            ux0 = Math.min(ux0, glyph.tightBox.x0);
            uy0 = Math.min(uy0, glyph.tightBox.y0);
            ux1 = Math.max(ux1, glyph.tightBox.x1);
            uy1 = Math.max(uy1, glyph.tightBox.y1);
        }
        const cropX0 = Math.max(0, Math.floor(ux0) - SPEC_PAD_X);
        const cropY0 = Math.max(0, Math.floor(uy0) - SPEC_PAD_Y);
        const cropX1 = Math.min(width, Math.ceil(ux1) + SPEC_PAD_X);
        const cropY1 = Math.min(height, Math.ceil(uy1) + SPEC_PAD_Y);
        const cropW = cropX1 - cropX0;
        const cropH = cropY1 - cropY0;
        const cropPixels = new Uint8ClampedArray(cropW * cropH * 4);
        const rowBytes = cropW * 4;
        for (let y = 0; y < cropH; y += 1) {
            const srcOff = ((cropY0 + y) * width + cropX0) * 4;
            cropPixels.set(sourcePixels.data.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
        }
        const cropRect: ImageBox = {x0: cropX0, y0: cropY0, x1: cropX1, y1: cropY1};
        const repairRegions: StrokeRepairRegion[] = glyphs.map(glyph => {
            const shifted = shiftBox(glyph.tightBox, -cropX0, -cropY0);
            return {
                bbox: shifted,
                sourceBoxes: [shifted],
                ...(glyph.strokeMask !== undefined && glyph.strokeMaskBox !== undefined
                    ? {strokeMask: glyph.strokeMask, strokeMaskBox: shiftBox(glyph.strokeMaskBox, -cropX0, -cropY0)}
                    : {}),
            };
        });
        for (const other of allRegions) {
            if (other === line) continue;
            const otherBoxes = webContext.glyphsByRegion.get(other)!.map(g => g.tightBox);
            for (const box of otherBoxes) {
                if (!boxesIntersect(box, cropRect)) continue;
                const shifted = shiftBox(box, -cropX0, -cropY0);
                repairRegions.push({bbox: shifted, sourceBoxes: [shifted], preserveSource: true});
            }
        }
        for (const guard of guards) {
            if (!boxesIntersect(guard.bbox, cropRect)) continue;
            const shifted = shiftBox(guard.bbox, -cropX0, -cropY0);
            repairRegions.push({bbox: shifted, sourceBoxes: [shifted], preserveSource: true});
        }
        const repaired = runUnifiedBackgroundRepairSync(cropPixels, cropW, cropH, repairRegions, {
            inPlace: true,
            isOpaquePage: true,
            skipPixelMutationForVectorBoxes: skipVectorMutation,
        });
        entries.set(line, {
            cropX0,
            cropY0,
            cropW,
            cropH,
            pixels: cropPixels,
            modifiedBoxes: repaired.modifiedBoxes.map(box => shiftBox(box, cropX0, cropY0)),
            vectorEraseRects: repaired.vectorEraseRects.map(rect => ({...rect, x: rect.x + cropX0, y: rect.y + cropY0})),
            highlightEraseSpans: repaired.highlightEraseSpans.map(span => ({...span, x: span.x + cropX0, y: span.y + cropY0})),
            texturedBoxes: repaired.texturedBoxes.map(box => shiftBox(box, cropX0, cropY0)),
            classifications: repaired.classifications.map(item => ({...item, box: shiftBox(item.box, cropX0, cropY0)})),
        });
        await Promise.resolve();
    }
    return {skipVectorMutation, entries};
}

function tryConsumeSpeculativeRepair(
    speculativePlan: SpeculativeRepairPlan,
    selected: readonly CandidateEntry[],
    hasNeuralLama: boolean,
    sourcePixels: ImageData,
    width: number,
    height: number,
): {
    modifiedBoxes: ImageBox[];
    vectorEraseRects: VectorEraseRect[];
    highlightEraseSpans: HighlightEraseSpan[];
    texturedBoxes: ImageBox[];
    classifications: RegionBackgroundClassification[];
    deferredOriginals: Set<ImageTextRegion>;
} | undefined {
    const modifiedBoxes: ImageBox[] = [];
    const claimedWriteBoxes: ImageBox[] = [];
    const vectorEraseRects: VectorEraseRect[] = [];
    const highlightEraseSpans: HighlightEraseSpan[] = [];
    const texturedBoxes: ImageBox[] = [];
    const classifications: RegionBackgroundClassification[] = [];
    const entriesToApply: Array<{entry: SpeculativeRegionEntry; writeBoxes: ImageBox[]}> = [];
    const deferredOriginals = new Set<ImageTextRegion>();
    for (const candidate of selected) {
        const entry = speculativePlan.entries.get(candidate.original)!;
        const cropX1 = entry.cropX0 + entry.cropW;
        const cropY1 = entry.cropY0 + entry.cropH;
        const claimBoxes = entry.modifiedBoxes.map(box => expandRepairedBox(box, 0, 0, width, height));
        const writeBoxes = entry.modifiedBoxes.map(box => expandRepairedBox(box, entry.cropX0, entry.cropY0, cropX1, cropY1));
        if (hasNeuralLama && entry.texturedBoxes.length > 0) {
            const deferredFootprints = entry.classifications.map(item =>
                expandRepairedBox(item.box, 0, 0, width, height),
            );
            if (deferredFootprints.some(box => claimedWriteBoxes.some(existing => boxesIntersect(existing, box)))) {
                return undefined;
            }
            claimedWriteBoxes.push(...deferredFootprints);
            deferredOriginals.add(candidate.original);
            continue;
        }
        if (claimBoxes.some(box => claimedWriteBoxes.some(existing => boxesIntersect(existing, box)))) {
            return undefined;
        }
        claimedWriteBoxes.push(...claimBoxes);
        modifiedBoxes.push(...entry.modifiedBoxes);
        vectorEraseRects.push(...entry.vectorEraseRects);
        highlightEraseSpans.push(...entry.highlightEraseSpans);
        texturedBoxes.push(...entry.texturedBoxes);
        classifications.push(...entry.classifications);
        entriesToApply.push({entry, writeBoxes});
    }
    if (entriesToApply.length === 0) return undefined;
    for (const {entry, writeBoxes} of entriesToApply) {
        for (const box of writeBoxes) {
            const byteLen = (box.x1 - box.x0) * 4;
            for (let y = box.y0; y < box.y1; y += 1) {
                const srcOff = ((y - entry.cropY0) * entry.cropW + (box.x0 - entry.cropX0)) * 4;
                const dstOff = (y * width + box.x0) * 4;
                sourcePixels.data.set(entry.pixels.subarray(srcOff, srcOff + byteLen), dstOff);
            }
        }
    }
    return {modifiedBoxes, vectorEraseRects, highlightEraseSpans, texturedBoxes, classifications, deferredOriginals};
}

function buildSafeRepairClassification(
    repaired: {
        readonly vectorEraseRects: readonly {x: number; y: number; width: number; height: number; fill: readonly [number, number, number]}[];
        readonly highlightEraseSpans: readonly {x: number; y: number; width: number; height: number; background: readonly [number, number, number]; highlight: readonly [number, number, number]}[];
        readonly texturedBoxes: readonly ImageBox[];
        readonly classifications: readonly RegionBackgroundClassification[];
    },
    protection: AlphaProtection | undefined,
    activeParagraphs: readonly LayoutParagraph[],
): RepairClassification & {readonly texturedBoxes: readonly ImageBox[]} {
    const safeVectorErases: Array<{x: number; y: number; width: number; height: number; fill: readonly [number, number, number]}> = [];
    const safeHighlightErases: Array<{x: number; y: number; width: number; height: number; background: readonly [number, number, number]; highlight: readonly [number, number, number]}> = [];
    const texturedBoxes: ImageBox[] = [...repaired.texturedBoxes];

    for (const rect of repaired.vectorEraseRects) {
        const box: ImageBox = {x0: rect.x, y0: rect.y, x1: rect.x + rect.width, y1: rect.y + rect.height};
        if (regionTouchesAlphaProtection(protection, [box], 0)) texturedBoxes.push(box);
        else safeVectorErases.push(rect);
    }
    for (const span of repaired.highlightEraseSpans) {
        const box: ImageBox = {x0: span.x, y0: span.y, x1: span.x + span.width, y1: span.y + span.height};
        if (regionTouchesAlphaProtection(protection, [box], 0)) texturedBoxes.push(box);
        else safeHighlightErases.push(span);
    }

    const paragraphBackgroundKinds: Record<number, RegionBackgroundKind> = {};
    for (const para of activeParagraphs) {
        let kind: RegionBackgroundKind = para.secondaryBg ? 'highlight-segments' : 'solid';
        for (const item of repaired.classifications) {
            const hits = para.sourceBoxes.some(box => boxesIntersect(item.box, box)) || boxesIntersect(item.box, para.bbox);
            if (!hits) continue;
            if (item.kind === 'textured') { kind = 'textured'; break; }
            if (item.kind === 'highlight-segments') kind = 'highlight-segments';
        }
        if (regionTouchesAlphaProtection(protection, [para.bbox], 0)) kind = 'textured';
        paragraphBackgroundKinds[para.id] = kind;
    }

    return {
        vectorEraseRects: safeVectorErases,
        highlightEraseSpans: safeHighlightErases,
        texturedBoxes,
        paragraphBackgroundKinds,
    };
}

function buildStrokeRepairRegions(
    activeItems: ReadonlyArray<{
        readonly region: ImageTextRegion;
        readonly translated: ImageTextRegion;
        readonly glyphs: readonly LineGlyphMetrics[];
    }>,
    maskClamps: Map<ImageTextRegion, OcrLine['bbox']>,
): StrokeRepairRegion[] {
    const repairRegions: StrokeRepairRegion[] = [];
    for (const item of activeItems) {
        const clamp = maskClamps.get(item.translated);
        if (item.glyphs.length > 0 && !clamp) {
            for (const glyph of item.glyphs) {
                repairRegions.push({
                    bbox: glyph.tightBox,
                    sourceBoxes: [glyph.tightBox],
                    ...(glyph.strokeMask !== undefined ? {strokeMask: glyph.strokeMask, strokeMaskBox: glyph.strokeMaskBox} : {}),
                });
            }
            continue;
        }
        const rawSources = item.region.sourceBoxes?.length ? item.region.sourceBoxes : [item.region.bbox];
        repairRegions.push({
            bbox: clampBoxToLimit(item.region.bbox, clamp),
            sourceBoxes: rawSources.map(box => clampBoxToLimit(box, clamp)),
        });
    }
    return repairRegions;
}

interface CandidateEntry {
    index: number;
    original: ImageTextRegion;
    translated: ImageTextRegion;
    maskFont?: ReturnType<typeof createMangaMaskFontResolver>;
}

interface CandidateProtectionResult {
    candidates: CandidateEntry[];
    skipped: Set<number>;
    protectionExhausted: boolean;
    clampedDrawBounds: Map<ImageTextRegion, OcrLine['bbox']>;
    maskClamps: Map<ImageTextRegion, OcrLine['bbox']>;
}

async function resolveProtectedCandidates(
    lines: ImageTextRegion[],
    translations: string[],
    width: number,
    height: number,
    manga: boolean,
    targetLanguage: string | undefined,
    signal?: AbortSignal,
    failedLineIndexes?: ReadonlySet<number>,
): Promise<CandidateProtectionResult> {
    const skipped = new Set<number>();
    let protectionExhausted = false;
    const candidates: CandidateEntry[] = [];
    const originals: ImageTextRegion[] = [];
    lines.forEach((line, index) => {
        const changed = line.guardOnly || numericProtection(line.text) || failedLineIndexes?.has(index)
            ? []
            : selectChangedTranslations([line], [translations[index]]);
        if (changed.length) candidates.push({index, original: line, translated: changed[0]});
        if (!changed.length) {
            originals.push(line);
        }
    });
    const rotated = candidates.filter(candidate => candidate.original.quarterTurn && !skipped.has(candidate.index));
    if (rotated.length) {
        if (rotated.some(({translated}) => mightNeedRareImageFont(translated.text))) await prepareRareImageFont(signal);
        throwIfImageOperationAborted(signal);
        const scratch = document.createElement('canvas');
        try {
            scratch.width = scratch.height = 1;
            if (targetLanguage) scratch.lang = targetLanguage;
            const context = scratch.getContext('2d');
            if (!context) throw new Error('浏览器不支持图片处理');
            const budget = {remaining: 2048, characters: 262_144};
            for (const {index, original, translated} of rotated) {
                const b = original.bbox, {fontSize, orientation} = getImageSourceTextStyle(context, original);
                if (canDrawTranslatedImageText(budget, context, translated.text, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0, '#000',
                    fontSize, 'center', undefined, undefined, undefined, undefined, orientation)) continue;
                skipped.add(index);
                originals.push(original);
            }
        } finally { scratch.width = scratch.height = 0; }
    }
    const clampedDrawBounds = new Map<ImageTextRegion, OcrLine['bbox']>();
    const maskClamps = new Map<ImageTextRegion, OcrLine['bbox']>();
    if (candidates.length && originals.length) {
        // 所有保留原文（含碰撞后未绘制的译文）都必须避开后续修补和排版。
        const protectedBoxes: Array<{box: OcrLine['bbox']; rawBox: OcrLine['bbox']; clampEligible: boolean}> = [];
        const seen = new Map<string, {box: OcrLine['bbox']; rawBox: OcrLine['bbox']; clampEligible: boolean}>();
        let work = 0, exhausted = false;
        const consumeWork = async (delta = 1): Promise<boolean> => {
            const prevBucket = work >> 15;
            work += delta;
            if (work > 1_000_000) { exhausted = true; return false; }
            if ((work >> 15) !== prevBucket) await checkImageCancellation(signal);
            return true;
        };
        const validateBox = async (box: OcrLine['bbox']): Promise<boolean> => {
            if (!isValidBox(box)) { exhausted = true; return false; }
            return consumeWork();
        };
        const protect = async (line: ImageTextRegion) => {
            const sources = line.sourceBoxes ?? [];
            const isClampEligible = line.guardOnly === true || numericProtection(line.text);
            for (let index = -1; index < sources.length; index++) {
                const box = index < 0 ? line.bbox : sources[index];
                if (!await validateBox(box)) return;
                const rawRect = {
                    x0: Math.max(0, Math.floor(box.x0)),
                    y0: Math.max(0, Math.floor(box.y0)),
                    x1: Math.min(width, Math.ceil(box.x1)),
                    y1: Math.min(height, Math.ceil(box.y1)),
                };
                const rect = {
                    x0: Math.max(0, rawRect.x0 - 2),
                    y0: Math.max(0, rawRect.y0 - 2),
                    x1: Math.min(width, rawRect.x1 + 2),
                    y1: Math.min(height, rawRect.y1 + 2),
                };
                if (rect.x1 <= rect.x0 || rect.y1 <= rect.y0) continue;
                const key = `${rect.x0},${rect.y0},${rect.x1},${rect.y1}`;
                const existing = seen.get(key);
                if (!existing) {
                    if (protectedBoxes.length >= 8192) { exhausted = true; return; }
                    const entry = {box: rect, rawBox: rawRect, clampEligible: isClampEligible};
                    seen.set(key, entry);
                    protectedBoxes.push(entry);
                } else {
                    existing.rawBox = {
                        x0: Math.min(existing.rawBox.x0, rawRect.x0),
                        y0: Math.min(existing.rawBox.y0, rawRect.y0),
                        x1: Math.max(existing.rawBox.x1, rawRect.x1),
                        y1: Math.max(existing.rawBox.y1, rawRect.y1),
                    };
                    if (!isClampEligible) existing.clampEligible = false;
                }
            }
        };
        for (const line of originals) { await protect(line); if (exhausted) break; }
        // 预先校验候选框并构建 64px 空间哈希网格，将碰撞检测降至局部邻域，同时保留等价的 1,000,000 逻辑复杂度预算防 DoS。
        const CELL_SHIFT = 6;
        const candidateGrid = new Map<number, number[]>();
        const overflowCandidates: number[] = [];
        const candidateActiveCost = new Int32Array(candidates.length);
        let activeSourceCost = 0;
        for (let ci = 0; ci < candidates.length && !exhausted; ci++) {
            const candidate = candidates[ci]!;
            if (skipped.has(candidate.index)) continue;
            const region = candidate.translated, box = region.bbox;
            if (!await validateBox(box) || ((manga || region.fontSize !== undefined) && !Number.isFinite(region.fontSize))) {
                exhausted = true;
                break;
            }
            const drawBox = manga ? box : imageDrawBounds(region, width, height);
            let envX0 = Math.min(box.x0, drawBox.x0);
            let envY0 = Math.min(box.y0, drawBox.y0);
            let envX1 = Math.max(box.x1, drawBox.x1);
            let envY1 = Math.max(box.y1, drawBox.y1);
            const sources = region.sourceBoxes;
            const sourceCount = sources?.length ?? 1;
            const maxPad = manga
                ? Math.max(8, Math.ceil((region.fontSize as number) * 0.5) + 8)
                : 24;
            for (let si = 0; si < sourceCount; si++) {
                const source = sources ? sources[si] : box;
                if (!await validateBox(source)) break;
                envX0 = Math.min(envX0, source.x0 - maxPad);
                envY0 = Math.min(envY0, source.y0 - maxPad);
                envX1 = Math.max(envX1, source.x1 + maxPad);
                envY1 = Math.max(envY1, source.y1 + maxPad);
            }
            if (exhausted) break;
            const cost = 1 + sourceCount;
            candidateActiveCost[ci] = cost;
            activeSourceCost += cost;
            const cMinX = Math.max(0, Math.floor(envX0)) >> CELL_SHIFT;
            const cMaxX = Math.min(width, Math.ceil(envX1)) >> CELL_SHIFT;
            const cMinY = Math.max(0, Math.floor(envY0)) >> CELL_SHIFT;
            const cMaxY = Math.min(height, Math.ceil(envY1)) >> CELL_SHIFT;
            if ((cMaxX - cMinX + 1) * (cMaxY - cMinY + 1) > 256) {
                overflowCandidates.push(ci);
            } else {
                for (let cy = cMinY; cy <= cMaxY; cy++) {
                    const rowKey = cy * 65536;
                    for (let cx = cMinX; cx <= cMaxX; cx++) {
                        const key = rowKey + cx;
                        const bucket = candidateGrid.get(key);
                        if (bucket) bucket.push(ci);
                        else candidateGrid.set(key, [ci]);
                    }
                }
            }
        }
        const candidateStamp = new Int32Array(candidates.length).fill(-1);
        const queryBuffer: number[] = [];
        // 对新保留的原文继续传播；只对空间邻域内尚未跳过的候选比较，达到预算时不绘制任何候选。
        for (let cursor = 0; cursor < protectedBoxes.length && !exhausted && skipped.size < candidates.length; cursor++) {
            const {box: protectedBox, rawBox, clampEligible} = protectedBoxes[cursor];
            if (!await consumeWork(candidates.length + activeSourceCost)) break;
            queryBuffer.length = 0;
            for (let oi = 0; oi < overflowCandidates.length; oi++) {
                const ci = overflowCandidates[oi]!;
                candidateStamp[ci] = cursor;
                queryBuffer.push(ci);
            }
            const pMinX = Math.max(0, Math.floor(protectedBox.x0)) >> CELL_SHIFT;
            const pMaxX = Math.min(width, Math.ceil(protectedBox.x1)) >> CELL_SHIFT;
            const pMinY = Math.max(0, Math.floor(protectedBox.y0)) >> CELL_SHIFT;
            const pMaxY = Math.min(height, Math.ceil(protectedBox.y1)) >> CELL_SHIFT;
            for (let cy = pMinY; cy <= pMaxY; cy++) {
                const rowKey = cy * 65536;
                for (let cx = pMinX; cx <= pMaxX; cx++) {
                    const bucket = candidateGrid.get(rowKey + cx);
                    if (!bucket) continue;
                    for (let bi = 0; bi < bucket.length; bi++) {
                        const ci = bucket[bi]!;
                        if (candidateStamp[ci] !== cursor) {
                            candidateStamp[ci] = cursor;
                            queryBuffer.push(ci);
                        }
                    }
                }
            }
            for (let qi = 0; qi < queryBuffer.length; qi++) {
                const ci = queryBuffer[qi]!;
                const candidate = candidates[ci]!;
                if (skipped.has(candidate.index)) continue;
                const region = candidate.translated, box = region.bbox;
                const drawBox = manga ? box : clampedDrawBounds.get(candidate.original) ?? imageDrawBounds(region, width, height);
                let hit = boxesIntersect(drawBox, protectedBox);
                const sources = region.sourceBoxes;
                const currentMaskClamp = maskClamps.get(region);
                for (let index = 0; !hit && index < (sources?.length ?? 1); index++) {
                    const source = sources ? sources[index] : box;
                    if (manga) {
                        hit = mangaMaskBoxIntersects(source, (candidate.maskFont ??= createMangaMaskFontResolver(region as MangaRegion))(source), width, height, protectedBox, currentMaskClamp);
                    } else {
                        hit = imageMaskBoxIntersects(source, width, height, protectedBox, currentMaskClamp);
                    }
                }
                if (hit && clampEligible) {
                    let rawUnion = box;
                    if (sources) {
                        for (const source of sources) {
                            rawUnion = {
                                x0: Math.min(rawUnion.x0, source.x0), y0: Math.min(rawUnion.y0, source.y0),
                                x1: Math.max(rawUnion.x1, source.x1), y1: Math.max(rawUnion.y1, source.y1),
                            };
                        }
                    }
                    const minRequired = manga
                        ? {x0: rawUnion.x0 - 2, y0: rawUnion.y0 - 2, x1: rawUnion.x1 + 2, y1: rawUnion.y1 + 2}
                        : rawUnion;
                    const clampTarget = !boxesIntersect(minRequired, protectedBox)
                        ? protectedBox
                        : !manga && (rawUnion.y1 <= rawBox.y0 || rawUnion.y0 >= rawBox.y1)
                            ? rawBox
                            : undefined;
                    if (clampTarget) {
                        if (!manga) clampedDrawBounds.set(candidate.original, clampBoxAwayFromProtected(drawBox, box, clampTarget));
                        const baseMask = currentMaskClamp ?? {x0: 0, y0: 0, x1: width, y1: height};
                        const nextMask = clampBoxAwayFromProtected(baseMask, rawUnion, clampTarget);
                        maskClamps.set(region, nextMask);
                        if (manga) setMangaMaskClamp(region as MangaRegion, nextMask);
                        hit = false;
                    }
                }
                if (hit) {
                    skipped.add(candidate.index);
                    activeSourceCost -= candidateActiveCost[ci]!;
                    await protect(candidate.original);
                }
                if (exhausted) break;
            }
        }
        if (exhausted) {
            protectionExhausted = true;
            for (const candidate of candidates) skipped.add(candidate.index);
        }
    }
    return {candidates, skipped, protectionExhausted, clampedDrawBounds, maskClamps};
}

async function renderMangaTranslatedCanvas(
    context: CanvasRenderingContext2D,
    canvas: HTMLCanvasElement,
    sourcePixels: ImageData,
    lines: ImageTextRegion[],
    selected: CandidateEntry[],
    translatedLines: ImageTextRegion[],
    blankCandidates: Array<{candidate: CandidateEntry; owner: NonNullable<ReturnType<typeof getMangaBubblePlacement>>}>,
    readingLines: OffscreenImageTranslationLine[],
    placementImage: string | undefined,
    placementBounds: OcrLine['bbox'] | null | undefined,
    targetLanguage: string | undefined,
    requestId: string | undefined,
    maskClamps: Map<ImageTextRegion, OcrLine['bbox']>,
    signal?: AbortSignal,
): Promise<OffscreenImageTranslationResult> {
    const width = canvas.width, height = canvas.height;
    const backgrounds = translatedLines.length ? sampleMangaBackgrounds(sourcePixels.data, width, height, selected.map(candidate => candidate.original as MangaRegion), context) : [];
    if (targetLanguage) canvas.lang = targetLanguage;
    const placed: Array<{index: number; region: MangaRegion}> = [];
    if (blankCandidates.length) {
        const obstacles: OcrLine['bbox'][] = [], seen = new Set<string>();
        let valid = true;
        const add = (box: OcrLine['bbox'], margin = 0) => {
            // 原框已由未耗尽的保护阶段核对；清字框再次夹紧，完全位于图外的范围不参与补绘。
            const b = {
                x0: Math.max(0, Math.floor(box.x0) - margin), y0: Math.max(0, Math.floor(box.y0) - margin),
                x1: Math.min(width, Math.ceil(box.x1) + margin), y1: Math.min(height, Math.ceil(box.y1) + margin),
            };
            if (b.x1 <= b.x0 || b.y1 <= b.y0) return;
            const key = [b.x0, b.y0, b.x1, b.y1].join(',');
            if (seen.has(key)) return;
            if (obstacles.length >= 8192) { valid = false; return; }
            seen.add(key);
            obstacles.push(b);
        };
        if (placementBounds) {
            if (placementBounds.x0 > 0) add({x0: 0, y0: 0, x1: placementBounds.x0, y1: height});
            if (placementBounds.y0 > 0) add({x0: 0, y0: 0, x1: width, y1: placementBounds.y0});
            if (placementBounds.x1 < width) add({x0: placementBounds.x1, y0: 0, x1: width, y1: height});
            if (placementBounds.y1 < height) add({x0: 0, y0: placementBounds.y1, x1: width, y1: height});
        }
        // 保留所有源段、数值、源行清字余量与正常译文的范围；不能只排除这一次碰撞框。
        for (const line of lines) {
            add(line.bbox, 2);
            if (line.fontSize !== undefined) {
                if (!Number.isFinite(line.fontSize) || line.fontSize <= 0) { valid = false; break; }
                for (const box of mangaMaskBoxes(line as MangaRegion, width, height)) add(box);
            }
            if (!valid) break;
        }
        const budget = {remainingPixels: 2_000_000};
        const layoutBudget = createMangaBlankLayoutBudget();
        if (valid) for (const {candidate, owner} of blankCandidates) {
            await checkImageCancellation(signal);
            if (!getMangaBubblePlacement(candidate.original as MangaRegion, placementImage!, width, height)) continue;
            const spaces = findMangaBlankSpaces(sourcePixels.data, width, height, owner, obstacles, budget, () => throwIfImageOperationAborted(signal));
            const region = planMangaBlankTranslation(context, candidate.translated as MangaRegion, width, height, spaces, layoutBudget);
            if (!region) continue;
            // 下一个补绘仍须避开此处，原 skipped 集合和原文传播保持有效。
            placed.push({index: candidate.index, region});
            add(region.bbox, 2);
            if (!valid) break;
        }
    }
    const protection = translatedLines.length ? planMangaAlphaProtection(sourcePixels.data, width, height, translatedLines as MangaRegion[]) : undefined;
    let pixels: Uint8ClampedArray = sourcePixels.data;
    if (translatedLines.length) {
        try {
            pixels = await mangaInpaintingRuntime.repair(sourcePixels.data, width, height, translatedLines as MangaRegion[], signal,
                (percent, initializing) => reportProgress(requestId, initializing ? 'initializing' : 'preparing', percent),
                (done, total) => reportProgress(requestId, 'cleaning', Math.floor(done * 100 / total)), backgrounds, {
                    reuseUniformPixels: true, reuseResultPixels: true, protection,
                    ...(translatedLines.some(line => line.quarterTurn) ? {onRotatedLabelRestored: (index: number) => {
                        backgrounds[index] = {...backgrounds[index], uniform: false};
                    }} : {}),
                });
        } catch (error) {
            if (!(error instanceof MangaModelAssetError) || signal?.aborted) throw error;
            // 背景文字清除模型下载失败或超时时，回退本地确定性修补，不中断漫画翻译且保留 GPU OCR 会话。
            const complex = translatedLines.filter((_, index) => !backgrounds[index]?.uniform);
            if (complex.length) {
                const clampedComplex = complex.map(line => {
                    const clamp = maskClamps.get(line);
                    if (!clamp) return line;
                    const rawSources = line.sourceBoxes?.length ? line.sourceBoxes : [line.bbox];
                    return {
                        bbox: clampBoxToLimit(line.bbox, clamp),
                        sourceBoxes: rawSources.map(box => clampBoxToLimit(box, clamp)),
                    };
                });
                pixels = runUnifiedBackgroundRepairSync(sourcePixels.data, width, height, clampedComplex, {
                    inPlace: true,
                    protection,
                }).pixels;
            }
        }
    }
    let uploadData = sourcePixels;
    let drawPixels = pixels;
    if (pixels !== sourcePixels.data) {
        if (typeof ImageData === 'function') {
            uploadData = new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, width, height);
        } else {
            sourcePixels.data.set(pixels);
            drawPixels = sourcePixels.data;
        }
    }
    if (translatedLines.length) {
        const dirtyRegions = translatedLines.filter((_, index) => !backgrounds[index]?.uniform);
        for (const rect of mangaPatchRects(dirtyRegions as MangaRegion[], width, height)) {
            context.putImageData(uploadData, 0, 0, rect.x, rect.y, rect.width, rect.height);
        }
    }
    reportProgress(requestId, 'rendering');
    if (translatedLines.length) drawMangaTranslations(context, drawPixels, width, height, translatedLines as MangaRegion[], true, backgrounds, protection);
    if (placed.length) {
        // 已逐像素证明的原纯白区域不需要修补模型，也不清除任何原文。
        drawMangaTranslations(context, drawPixels, width, height, placed.map(item => item.region), true,
            placed.map(() => ({color: 'rgb(255,255,255)', uniform: true})));
        const visible = new Set(placed.map(item => item.index));
        let readingIndex = 0;
        for (const [index, line] of lines.entries()) if (!line.guardOnly) {
            if (visible.has(index)) delete readingLines[readingIndex].renderSkipped;
            readingIndex++;
        }
    }
    await checkImageCancellation(signal);
    const patches = await encodeMangaPatches(
        canvas,
        mangaPatchRects([...translatedLines as MangaRegion[], ...placed.map(item => item.region)], width, height),
        signal,
    );
    return {image: '', mangaPatches: {width, height, patches}, lines: readingLines};
}

interface CapturedWebPage {
    canvas: HTMLCanvasElement;
    context: CanvasRenderingContext2D;
    sourcePixels: ImageData;
}

interface NormalWebPageContext {
    captured: CapturedWebPage;
    layoutIr: PageLayoutIR;
    fullPageOpaque: boolean;
    paragraphByRegion: Map<ImageTextRegion, LayoutParagraph>;
    glyphsByRegion: Map<ImageTextRegion, LineGlyphMetrics[]>;
}

function captureImageCanvas(
    source: HTMLImageElement,
    width: number,
    height: number,
): CapturedWebPage {
    const canvas = document.createElement('canvas');
    try {
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', {willReadFrequently: true});
        if (!context) throw new Error('浏览器不支持图片处理');
        context.drawImage(source, 0, 0, width, height);
        const sourcePixels = context.getImageData(0, 0, width, height);
        return {canvas, context, sourcePixels};
    } catch (error) {
        canvas.width = 0;
        canvas.height = 0;
        throw error;
    }
}

function releaseCapturedCanvas(captured: CapturedWebPage | undefined): void {
    if (!captured) return;
    captured.canvas.width = 0;
    captured.canvas.height = 0;
}

function isCenteredInFilledContainer(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    para: LayoutParagraph,
): boolean {
    if (para.sourceBoxes.length !== 1 || para.isLogoOrIcon || para.preserveSource) return false;
    const midY = Math.min(height - 1, Math.max(0, Math.floor((para.bbox.y0 + para.bbox.y1) * 0.5)));
    const [bgR, bgG, bgB] = para.primaryBg;
    const isBg = (x: number) => {
        const o = (midY * width + x) * 4;
        return Math.max(Math.abs(pixels[o] - bgR), Math.abs(pixels[o + 1] - bgG), Math.abs(pixels[o + 2] - bgB)) <= 18;
    };
    const maxSpan = Math.min(width, Math.max(48, Math.round((para.bbox.x1 - para.bbox.x0) * 3)));
    let leftDist = 0;
    for (let x = Math.floor(para.bbox.x0) - 1; x >= 0 && leftDist <= maxSpan; x -= 1) {
        if (!isBg(x)) break;
        leftDist += 1;
    }
    let rightDist = 0;
    for (let x = Math.ceil(para.bbox.x1); x < width && rightDist <= maxSpan; x += 1) {
        if (!isBg(x)) break;
        rightDist += 1;
    }
    return leftDist >= 4 && rightDist >= 4 && leftDist <= maxSpan && rightDist <= maxSpan
        && Math.abs(leftDist - rightDist) <= 4;
}

function buildRegionsFromLayoutIr(
    eligible: readonly ImageTextRegion[],
    layoutIr: PageLayoutIR,
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
): {
    regions: ImageTextRegion[];
    paragraphByRegion: Map<ImageTextRegion, LayoutParagraph>;
    glyphsByRegion: Map<ImageTextRegion, LineGlyphMetrics[]>;
} {
    const glyphById = new Map(layoutIr.lines.map(line => [line.id, line]));
    const regions: ImageTextRegion[] = [];
    const paragraphByRegion = new Map<ImageTextRegion, LayoutParagraph>();
    const glyphsByRegion = new Map<ImageTextRegion, LineGlyphMetrics[]>();

    for (const para of layoutIr.paragraphs) {
        const memberLines = para.lineIds.map(id => eligible[id]!).filter(Boolean);
        const memberGlyphs = para.lineIds.map(id => glyphById.get(id)!).filter(Boolean);
        const quarterTurn = memberLines.find(line => line.quarterTurn)?.quarterTurn;
        const numericUncertain = memberLines.some(line => line.numericUncertain);
        const preserveSource = Boolean(para.preserveSource || memberLines.some(line => line.preserveSource || numericProtection(line.text)));
        const explicitAlign = memberLines.find(line => line.textAlign)?.textAlign;
        const inferredAlign = para.isBadgeContainer
            ? 'center' as const
            : para.hasLeftInlineSibling
                ? 'left' as const
                : para.align === 'left' && !quarterTurn && isCenteredInFilledContainer(pixels, width, height, para)
                    ? 'center' as const
                    : para.align;
        const singleOrig = memberLines.length === 1 ? memberLines[0] : undefined;
        const singleOrigFontSize = singleOrig && typeof singleOrig.fontSize === 'number' && Number.isFinite(singleOrig.fontSize) && singleOrig.fontSize > 0
            ? singleOrig.fontSize
            : undefined;
        const sourceBoxes = singleOrig?.sourceBoxes
            ? singleOrig.sourceBoxes
            : memberLines.some(line => line.sourceBoxes?.length)
                ? memberLines.flatMap((line, idx) => (line.sourceBoxes?.length ? line.sourceBoxes : [{...memberGlyphs[idx].tightBox}]))
                : para.sourceBoxes.map(box => ({...box}));
        const region: ImageTextRegion = {
            text: para.text,
            bbox: {...para.bbox},
            sourceBoxes,
            fontSize: singleOrigFontSize ?? estimateLayoutParagraphFontSize(para),
            textAlign: explicitAlign ?? inferredAlign,
            ...(preserveSource ? {preserveSource: true} : {}),
            ...(quarterTurn ? {quarterTurn} : {}),
            ...(numericUncertain ? {numericUncertain: true} : {}),
        };
        regions.push(region);
        paragraphByRegion.set(region, para);
        glyphsByRegion.set(region, memberGlyphs);
    }

    return {regions, paragraphByRegion, glyphsByRegion};
}

function buildSingleColumnLayout(paragraphs: readonly LayoutParagraph[], width: number, height: number): LayoutColumn[] {
    if (!paragraphs.length) return [];
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const para of paragraphs) {
        x0 = Math.min(x0, para.bbox.x0);
        y0 = Math.min(y0, para.bbox.y0);
        x1 = Math.max(x1, para.bbox.x1);
        y1 = Math.max(y1, para.bbox.y1);
    }
    return [{
        id: 0,
        bbox: {x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(width, x1), y1: Math.min(height, y1)},
        paragraphIds: paragraphs.map(p => p.id),
        depth: 0,
        splitAxis: 'leaf',
    }];
}

interface FinalizeWebRenderInput {
    readonly width: number;
    readonly height: number;
    readonly canvas: HTMLCanvasElement;
    readonly context: CanvasRenderingContext2D;
    readonly sourcePixels: ImageData;
    readonly isOpaquePage: boolean;
    readonly lines: readonly LineGlyphMetrics[];
    readonly articleLayout?: PageLayoutIR['articleLayout'];
    readonly protection: AlphaProtection | undefined;
    readonly preferRenderPlan: boolean;
    readonly activeParagraphs: LayoutParagraph[];
    readonly activeTranslations: string[];
    readonly repairRegions: StrokeRepairRegion[];
    readonly readingLines: OffscreenImageTranslationLine[];
    readonly drawSpecialItems: () => void;
    readonly hasSpecial: boolean;
    readonly signal?: AbortSignal;
    readonly speculativePlan?: SpeculativeRepairPlan;
    readonly selectedForSpec?: readonly CandidateEntry[];
    readonly clampedDrawBounds?: Map<ImageTextRegion, OcrLine['bbox']>;
    readonly maskClamps?: Map<ImageTextRegion, OcrLine['bbox']>;
}

async function finalizeNormalWebRender(input: FinalizeWebRenderInput): Promise<OffscreenImageTranslationResultWithPlan> {
    const {
        width,
        height,
        canvas,
        context,
        sourcePixels,
        isOpaquePage,
        lines,
        articleLayout,
        protection,
        preferRenderPlan,
        activeParagraphs,
        activeTranslations,
        repairRegions,
        readingLines,
        drawSpecialItems,
        hasSpecial,
        signal,
        speculativePlan,
        selectedForSpec,
        clampedDrawBounds,
        maskClamps,
    } = input;
    const canUseRenderPlan = !protection && !hasSpecial;
    const skipVectorMutation = preferRenderPlan && canUseRenderPlan;
    const canSpecCoverAll = Boolean(
        speculativePlan
        && selectedForSpec
        && clampedDrawBounds
        && maskClamps
        && speculativePlan.skipVectorMutation === skipVectorMutation
        && !protection
        && selectedForSpec.every(
            c => !clampedDrawBounds.has(c.original)
                && !maskClamps.has(c.translated)
                && speculativePlan.entries.has(c.original),
        ),
    );
    const hasTexturedSpec = Boolean(
        canSpecCoverAll
        && selectedForSpec!.some(c => speculativePlan!.entries.get(c.original)!.texturedBoxes.length > 0),
    );
    const neuralInpaint = !canSpecCoverAll || hasTexturedSpec
        ? await resolveOptionalNeuralLamaPort(repairRegions, protection, signal)
        : undefined;
    const specConsumed = canSpecCoverAll
        ? tryConsumeSpeculativeRepair(
            speculativePlan!,
            selectedForSpec!,
            Boolean(neuralInpaint),
            sourcePixels,
            width,
            height,
        )
        : undefined;
    let repaired: {
        modifiedBoxes: readonly ImageBox[];
        vectorEraseRects: readonly VectorEraseRect[];
        highlightEraseSpans: readonly HighlightEraseSpan[];
        texturedBoxes: readonly ImageBox[];
        classifications: readonly RegionBackgroundClassification[];
    };
    if (specConsumed && specConsumed.deferredOriginals.size === 0) {
        repaired = specConsumed;
    } else if (specConsumed && specConsumed.deferredOriginals.size > 0) {
        const deferredBoxes: ImageBox[] = [];
        const deferredExpandedBoxes: ImageBox[] = [];
        for (const orig of specConsumed.deferredOriginals) {
            for (const item of speculativePlan!.entries.get(orig)!.classifications) {
                deferredBoxes.push(item.box);
                deferredExpandedBoxes.push(expandRepairedBox(item.box, 0, 0, width, height));
            }
        }
        const deferredRepairRegions = repairRegions.filter(region =>
            region.preserveSource
                ? deferredExpandedBoxes.some(box => boxesIntersect(region.bbox, box))
                : deferredBoxes.some(box => boxesIntersect(region.bbox, box)),
        );
        const tailRepaired = await runUnifiedBackgroundRepair(
            sourcePixels.data,
            width,
            height,
            deferredRepairRegions,
            {
                inPlace: true,
                isOpaquePage,
                protection,
                skipPixelMutationForVectorBoxes: skipVectorMutation,
                neuralInpaint,
                signal,
            },
        );
        repaired = {
            modifiedBoxes: [...specConsumed.modifiedBoxes, ...tailRepaired.modifiedBoxes],
            vectorEraseRects: [...specConsumed.vectorEraseRects, ...tailRepaired.vectorEraseRects],
            highlightEraseSpans: [...specConsumed.highlightEraseSpans, ...tailRepaired.highlightEraseSpans],
            texturedBoxes: [...specConsumed.texturedBoxes, ...tailRepaired.texturedBoxes],
            classifications: [...specConsumed.classifications, ...tailRepaired.classifications],
        };
    } else {
        repaired = await runUnifiedBackgroundRepair(
            sourcePixels.data,
            width,
            height,
            repairRegions,
            {
                inPlace: true,
                isOpaquePage,
                protection,
                skipPixelMutationForVectorBoxes: skipVectorMutation,
                neuralInpaint,
                signal,
            },
        );
    }
    await checkImageCancellation(signal);
    const safeRepair = buildSafeRepairClassification(repaired, protection, activeParagraphs);
    if (!(skipVectorMutation && safeRepair.texturedBoxes.length === 0)) {
        uploadRepairedDirtyBoxes(context, sourcePixels, width, height, repaired.modifiedBoxes);
    }

    const activeLayout: PageLayoutIR = {
        width,
        height,
        isOpaquePage,
        lines,
        paragraphs: activeParagraphs,
        columns: buildSingleColumnLayout(activeParagraphs, width, height),
        ...(articleLayout ? {articleLayout} : {}),
    };
    const shouldBuildRenderPlan = !protection && (canUseRenderPlan || activeParagraphs.length > 0);
    const renderPlan = shouldBuildRenderPlan
        ? await buildImageRenderPlan({
            layout: activeLayout,
            repair: safeRepair,
            translations: activeTranslations,
            repairedSource: safeRepair.texturedBoxes.length ? canvas : undefined,
            measureCtx: context,
        })
        : undefined;

    if (skipVectorMutation && renderPlan) {
        throwIfImageOperationAborted(signal);
        return {image: '', renderPlan, lines: readingLines, renderSkipped: false};
    }

    if (renderPlan?.textBlocks.length) {
        drawRenderTextBlocks(context, renderPlan.textBlocks);
    }
    drawSpecialItems();

    await checkImageCancellation(signal);
    const encodedImage = await encodeImageCanvas(canvas, signal);
    throwIfImageOperationAborted(signal);
    return {
        image: encodedImage,
        ...(canUseRenderPlan ? {renderPlan} : {}),
        lines: readingLines,
        renderSkipped: false,
    };
}

function isAlphaProtectionFailure(error: unknown): boolean {
    return error instanceof AlphaProtectionError
        || error instanceof MangaAlphaProtectionLimitError
        || error instanceof ImageAlphaProtectionUnavailableError;
}

function resolveRegionFontSize(original: ImageTextRegion, para: LayoutParagraph): number {
    return typeof original.fontSize === 'number' && Number.isFinite(original.fontSize) && original.fontSize > 0
        ? original.fontSize
        : estimateLayoutParagraphFontSize(para);
}

function resolveRegionAlign(original: ImageTextRegion, fallback: 'left' | 'center' | 'right'): 'left' | 'center' | 'right' {
    return original.vertical ? 'center' : (original.textAlign ?? fallback);
}

async function prepareNormalWebTranslatedImage(
    width: number,
    height: number,
    lines: ImageTextRegion[],
    translations: string[],
    webContext: NormalWebPageContext,
    signal?: AbortSignal,
    targetLanguage?: string,
    unchangedReason?: OffscreenImageTranslationResult['unchangedReason'],
    preferRenderPlan = false,
    speculativePlan?: SpeculativeRepairPlan,
    failedLineIndexes?: ReadonlySet<number>,
): Promise<OffscreenImageTranslationResultWithPlan> {
    await checkImageCancellation(signal);
    const {candidates, skipped, clampedDrawBounds, maskClamps} = await resolveProtectedCandidates(
        lines, translations, width, height, false, targetLanguage, signal, failedLineIndexes,
    );
    throwIfImageOperationAborted(signal);
    const selected = candidates.filter(candidate => !skipped.has(candidate.index));
    const translatedLines = selected.map(candidate => candidate.translated);
    const {paragraphByRegion} = webContext;
    const readingLines: OffscreenImageTranslationLine[] = lines.flatMap((line, index) => {
        if (line.guardOnly) return [];
        const role = paragraphByRegion.get(line)?.semanticRole;
        return [{
            ...line,
            sourceText: line.text,
            text: translations[index]?.trim() || line.text,
            backgroundColor: 'transparent',
            ...(role ? {role} : {}),
            ...(skipped.has(index) ? {renderSkipped: true as const} : {}),
            ...(failedLineIndexes?.has(index) ? {translationFailed: true as const} : {}),
        }];
    });

    if (translatedLines.length === 0) {
        return {
            image: '',
            imageUnchanged: true,
            lines: readingLines,
            ...(unchangedReason ? {unchangedReason} : {}),
        };
    }

    if (translatedLines.some(line => mightNeedRareImageFont(line.text))) {
        await prepareRareImageFont(signal);
        throwIfImageOperationAborted(signal);
    }

    const {canvas, context, sourcePixels} = webContext.captured;
    const {layoutIr, glyphsByRegion} = webContext;
    try {
        const translatedToOriginal = new Map(selected.map(c => [c.translated, c.original]));
        const protection = planAlphaProtection(sourcePixels.data, width, height, translatedLines, {
            isOpaquePage: webContext.fullPageOpaque,
            requireConfirmedTransparency: true,
            resolveBoxes: (line, w, h) => imageAlphaSamplingAndWriteBoxes(
                line, w, h, clampedDrawBounds.get(translatedToOriginal.get(line)!), maskClamps.get(line),
            ),
        });
        if (targetLanguage) canvas.lang = targetLanguage;

        const baseBounds = new Map<ImageTextRegion, ImageBox>();
        const preparedLayouts = new Map<ImageTextRegion, ReturnType<typeof prepareImageAlphaTextLayout>>();
        const activeParagraphs: LayoutParagraph[] = [];
        const activeTranslations: string[] = [];
        const activeSpecialItems: Array<{
            original: ImageTextRegion;
            translated: ImageTextRegion;
            bounds: ImageBox;
            para: LayoutParagraph;
            style?: ImageSourceTextStyle;
        }> = [];

        const orientationCandidates = selected
            .map(c => c.original)
            .filter(orig => !orig.vertical && !orig.quarterTurn);
        const orientations = orientationCandidates.length
            ? observeImageSourceTypographyGeometry(sourcePixels.data, width, height, orientationCandidates)
            : new Map();
        const typographyStyles = new Map<ImageTextRegion, ImageSourceTextStyle>();
        for (const orig of orientationCandidates) {
            const style = getImageSourceTypographyStyle(context, orig, orientations.get(orig));
            if (style?.orientation) typographyStyles.set(orig, style);
        }

        const alphaBudget = {remaining: 1_048_576};
        for (const candidate of selected) {
            throwIfImageOperationAborted(signal);
            const original = candidate.original;
            const para = paragraphByRegion.get(original)!;
            const effectiveAlign = resolveRegionAlign(original, para.align);
            let bounds = clampedDrawBounds.get(original) ?? imageDrawBounds(original, width, height);
            if (para.isBadgeContainer && para.containerBox && !clampedDrawBounds.has(original)) {
                bounds = {
                    x0: Math.min(bounds.x0, para.containerBox.x0),
                    y0: Math.min(bounds.y0, para.containerBox.y0),
                    x1: Math.max(bounds.x1, para.containerBox.x1),
                    y1: Math.max(bounds.y1, para.containerBox.y1),
                };
            }
            let prepared: ReturnType<typeof prepareImageAlphaTextLayout>;
            if (protection) {
                const available = clearAlphaProtectedRects(protection, bounds, alphaBudget)
                    .sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
                if (!available.length) throw new AlphaProtectionError('写入范围完全位于透明保护区内，已保留原图');
                const maxFontSize = resolveRegionFontSize(original, para);
                let chosen: ImageBox | undefined;
                for (const rect of available) {
                    const changed = rect.x0 !== bounds.x0 || rect.y0 !== bounds.y0 || rect.x1 !== bounds.x1 || rect.y1 !== bounds.y1;
                    if (!changed) { chosen = rect; prepared = undefined; break; }
                    if (candidate.translated.quarterTurn) continue;
                    const layout = prepareImageAlphaTextLayout(context, candidate.translated.text, rect, maxFontSize, effectiveAlign);
                    if (layout) { chosen = rect; prepared = layout; break; }
                }
                if (!chosen) throw new AlphaProtectionError('译文无法完整放入透明保护区外的矩形内，已保留原图');
                bounds = chosen;
                preparedLayouts.set(candidate.translated, prepared);
            }
            baseBounds.set(original, bounds);
            const skewedStyle = typographyStyles.get(original);
            const isSpecial = Boolean(original.vertical || original.quarterTurn || skewedStyle?.orientation);
            if (isSpecial) {
                activeSpecialItems.push({
                    original,
                    translated: candidate.translated,
                    bounds,
                    para: {...para, align: effectiveAlign},
                    ...(skewedStyle ? {style: skewedStyle} : {}),
                });
            } else if (!protection) {
                activeParagraphs.push({...para, bbox: bounds, align: effectiveAlign});
                activeTranslations.push(candidate.translated.text);
            }
        }

        const selectedOriginals = new Set(selected.map(candidate => candidate.original));
        const preservedRegions: StrokeRepairRegion[] = lines
            .filter(line => !selectedOriginals.has(line))
            .map(line => ({
                bbox: line.bbox,
                sourceBoxes: line.sourceBoxes?.length ? line.sourceBoxes : [line.bbox],
                preserveSource: true,
            }));
        const repairRegions = [
            ...buildStrokeRepairRegions(
                selected.map(candidate => ({
                    region: candidate.original,
                    translated: candidate.translated,
                    glyphs: glyphsByRegion.get(candidate.original)!,
                })),
                maskClamps,
            ),
            ...preservedRegions,
        ];
        const drawSpecialItems = () => {
            if (protection) {
                for (const candidate of selected) {
                    throwIfImageOperationAborted(signal);
                    const original = candidate.original;
                    const para = paragraphByRegion.get(original)!;
                    const bounds = baseBounds.get(original)!;
                    const skewedStyle = typographyStyles.get(original);
                    const style = skewedStyle ?? getImageSourceTextStyle(context, original);
                    const prepared = preparedLayouts.get(candidate.translated);
                    const align = resolveRegionAlign(original, para.align);
                    const preferredLineHeight = !style.orientation ? getParagraphLinePitch(original) : undefined;
                    const extraArgs: [preferredLineHeight?: number, vertical?: boolean, fontWeight?: 400 | 600 | 700] = para.fontWeight !== 400
                        ? [preferredLineHeight, original.vertical, para.fontWeight]
                        : [preferredLineHeight, original.vertical];
                    drawTranslatedImageText(
                        context,
                        candidate.translated.text,
                        bounds.x0,
                        bounds.y0,
                        bounds.x1 - bounds.x0,
                        bounds.y1 - bounds.y0,
                        formatRgbColor(para.primaryBg),
                        skewedStyle ? skewedStyle.fontSize : resolveRegionFontSize(original, para),
                        align,
                        prepared,
                        formatRgbColor(para.inkColor),
                        undefined,
                        style.inkBounds,
                        style.orientation,
                        undefined,
                        ...extraArgs,
                    );
                }
                return;
            }
            for (const item of activeSpecialItems) {
                throwIfImageOperationAborted(signal);
                const style = item.style ?? getImageSourceTextStyle(context, item.original);
                const preferredLineHeight = !style.orientation ? getParagraphLinePitch(item.original) : undefined;
                const extraArgs: [preferredLineHeight?: number, vertical?: boolean, fontWeight?: 400 | 600 | 700] = item.para.fontWeight !== 400
                    ? [preferredLineHeight, item.original.vertical, item.para.fontWeight]
                    : [preferredLineHeight, item.original.vertical];
                drawTranslatedImageText(
                    context,
                    item.translated.text,
                    item.bounds.x0,
                    item.bounds.y0,
                    item.bounds.x1 - item.bounds.x0,
                    item.bounds.y1 - item.bounds.y0,
                    formatRgbColor(item.para.primaryBg),
                    style.fontSize,
                    resolveRegionAlign(item.original, item.para.align),
                    undefined,
                    formatRgbColor(item.para.inkColor),
                    undefined,
                    style.inkBounds,
                    style.orientation,
                    undefined,
                    ...extraArgs,
                );
            }
        };

        return await finalizeNormalWebRender({
            width,
            height,
            canvas,
            context,
            sourcePixels,
            isOpaquePage: layoutIr.isOpaquePage,
            lines: layoutIr.lines,
            articleLayout: layoutIr.articleLayout,
            protection,
            preferRenderPlan,
            activeParagraphs,
            activeTranslations,
            repairRegions,
            readingLines,
            drawSpecialItems,
            hasSpecial: activeSpecialItems.length > 0,
            signal,
            speculativePlan,
            selectedForSpec: selected,
            clampedDrawBounds,
            maskClamps,
        });
    } catch (error) {
        if (!isAlphaProtectionFailure(error)) throw error;
        await checkImageCancellation(signal);
        return imageAlphaUnchanged(readingLines);
    }
}

async function prepareMangaTranslatedImage(
    source: HTMLImageElement,
    width: number,
    height: number,
    lines: ImageTextRegion[],
    translations: string[],
    signal?: AbortSignal,
    requestId?: string,
    placementImage?: string,
    placementBounds?: OcrLine['bbox'] | null,
    targetLanguage?: string,
    unchangedReason?: OffscreenImageTranslationResult['unchangedReason'],
    capturedInput?: CapturedWebPage,
    failedLineIndexes?: ReadonlySet<number>,
): Promise<OffscreenImageTranslationResult> {
    await checkImageCancellation(signal);
    const {candidates, skipped, protectionExhausted, maskClamps} = await resolveProtectedCandidates(
        lines, translations, width, height, true, targetLanguage, signal, failedLineIndexes,
    );
    throwIfImageOperationAborted(signal);
    const selected = candidates.filter(candidate => !skipped.has(candidate.index));
    const translatedLines = selected.map(candidate => candidate.translated);
    // 不撤回原文保护。只有实际局部气泡、同源对象和尺寸仍有效的横排候选可尝试在空白处另画完整译文。
    const blankCandidates = placementImage && !protectionExhausted && placementBounds !== null ? candidates.flatMap(candidate => {
        if (!skipped.has(candidate.index) || candidate.original.vertical || candidate.original.quarterTurn || candidate.original.preserveSource) return [];
        const owner = getMangaBubblePlacement(candidate.original as MangaRegion, placementImage, width, height);
        if (!owner) return [];
        if (placementBounds) {
            const within = (box: OcrLine['bbox']) => box.x0 >= placementBounds.x0 && box.y0 >= placementBounds.y0
                && box.x1 <= placementBounds.x1 && box.y1 <= placementBounds.y1;
            // padding 中的全文不能搬进邻段；跨可见边界的源段仍保留原有未绘制状态。
            if (!within(candidate.original.bbox) || candidate.original.sourceBoxes?.some(box => !within(box))) return [];
        }
        return [{candidate, owner}];
    }).slice(0, 32) : [];
    const readingLines = lines.flatMap((line, index) => line.guardOnly ? [] : [{
        ...line,
        sourceText: line.text,
        text: translations[index]?.trim() || line.text,
        backgroundColor: 'transparent',
        ...(skipped.has(index) ? {renderSkipped: true as const} : {}),
        ...(failedLineIndexes?.has(index) ? {translationFailed: true as const} : {}),
    }]);
    if (translatedLines.length === 0 && !blankCandidates.length) {
        return {image: '', mangaPatches: {width, height, patches: []}, lines: readingLines, ...(unchangedReason ? {unchangedReason} : {})};
    }
    if (translatedLines.some(line => mightNeedRareImageFont(line.text))
        || blankCandidates.some(({candidate}) => mightNeedRareImageFont(candidate.translated.text))) {
        await prepareRareImageFont(signal);
        throwIfImageOperationAborted(signal);
    }
    const captured = capturedInput ?? captureImageCanvas(source, width, height);
    try {
        throwIfImageOperationAborted(signal);
        return await renderMangaTranslatedCanvas(
            captured.context, captured.canvas, captured.sourcePixels, lines, selected, translatedLines, blankCandidates,
            readingLines, placementImage, placementBounds, targetLanguage, requestId, maskClamps, signal,
        );
    } finally {
        if (!capturedInput) releaseCapturedCanvas(captured);
    }
}

export async function translateImageInOffscreen(
    image: string,
    sourceLanguage: string,
    title: string,
    signal?: AbortSignal,
    requestId?: string,
    manga = false,
    _ocrEngine: 'tesseract' | 'paddle' | 'hybrid' | 'vision' = 'paddle',
    mangaViewport?: ImageViewport,
    inferenceBackend?: 'auto' | 'cpu',
    options?: TranslateImageOffscreenOptions,
): Promise<OffscreenImageTranslationResultWithPlan> {
    if (inferenceBackend !== undefined) mangaInferenceClient.setBackend(inferenceBackend);
    // 提前验证输出预算，避免巨大输入完成 OCR 和付费翻译后才在生成译图时失败。
    const source = await loadImage(image, signal);
    let sourceReleased = false;
    const releaseSource = () => {
        if (sourceReleased) return;
        sourceReleased = true;
        source.src = '';
    };
    let capturedWeb: CapturedWebPage | undefined;
    try {
        throwIfImageOperationAborted(signal);
        const width = source.naturalWidth || source.width, height = source.naturalHeight || source.height;
        const useCache = !manga && options?.useCache !== false;
        const opaqueCacheKey = useCache ? buildOpaqueCacheKey(image, sourceLanguage) : '';
        let recognized = useCache
            ? lookupCachedImageRecognition(image, sourceLanguage, {profile: 'image', includeMangaNumericConfidence: true})
            : undefined;
        let knownOpaque: boolean | undefined;
        let knownOcrConfidence: number | undefined;
        if (recognized) {
            const cachedMeta = lookupCachedOcrMeta(opaqueCacheKey);
            const cachedFlag = (recognized as {isOpaque?: boolean}).isOpaque;
            knownOpaque = typeof cachedFlag === 'boolean' ? cachedFlag : cachedMeta?.isOpaque;
            knownOcrConfidence = readRecognizedOcrConfidence(recognized) ?? cachedMeta?.ocrConfidence;
        } else {
            recognized = await mangaOcrRuntime.recognize(
                image, sourceLanguage, width, height, signal,
                (stage, percent) => { if (!signal?.aborted) reportProgress(requestId, stage, percent); },
                source, manga ? 'manga' : 'image',
            );
            throwIfImageOperationAborted(signal);
            const isOpaqueProp = (recognized as {isOpaque?: boolean}).isOpaque;
            if (typeof isOpaqueProp === 'boolean') knownOpaque = isOpaqueProp;
            knownOcrConfidence = readRecognizedOcrConfidence(recognized);
            if (useCache) {
                storeCachedImageRecognition(image, sourceLanguage, recognized, {profile: 'image'});
                if (knownOpaque !== undefined || knownOcrConfidence !== undefined) {
                    storeCachedOcrMeta(opaqueCacheKey, {
                        ...(knownOpaque !== undefined ? {isOpaque: knownOpaque} : {}),
                        ...(knownOcrConfidence !== undefined ? {ocrConfidence: knownOcrConfidence} : {}),
                    });
                } else {
                    cachedOcrMeta.delete(opaqueCacheKey);
                }
            }
        }
        throwIfImageOperationAborted(signal);
        const guards: ImageTextRegion[] = [], guardKeys = new Set<string>();
        const eligible: ImageTextRegion[] = recognized.filter(line => {
            if (!line.guardOnly) return true;
            const b = line.bbox;
            if (!b || ![b.x0, b.y0, b.x1, b.y1].every(Number.isFinite) || b.x1 <= b.x0 || b.y1 <= b.y0)
                throw new Error('图片数字保护位置无效，已保留原图');
            const bbox = {x0: Math.max(0, b.x0), y0: Math.max(0, b.y0), x1: Math.min(width, b.x1), y1: Math.min(height, b.y1)};
            if (bbox.x1 <= bbox.x0 || bbox.y1 <= bbox.y0) return false;
            const key = [bbox.x0, bbox.y0, bbox.x1, bbox.y1].join(',');
            if (guardKeys.has(key)) return false;
            if (guards.length >= 4096) throw new Error('图片数字保护区域过于复杂，已保留原图');
            guardKeys.add(key);
            guards.push({text: '', bbox, guardOnly: true});
            return false;
        });

        if (eligible.length === 0) {
            if (manga) return withOcrConfidence({image, lines: []}, knownOcrConfidence);
            if (recognized.length === 0) return withOcrConfidence({image: '', imageUnchanged: true, lines: []}, knownOcrConfidence);
            throw new Error('没有识别到图片文字');
        }

        let readable: ImageTextRegion[];
        let webContext: NormalWebPageContext | undefined;
        if (manga || !eligible.some(line => !numericProtection(line.text) && !line.preserveSource)) {
            readable = eligible;
        } else {
            capturedWeb = captureImageCanvas(source, width, height);
            releaseSource();
            const safeAnalysisBox = (box: OcrLine['bbox']): ImageBox => {
                if (!isValidBox(box)) return {x0: 0, y0: 0, x1: 1, y1: 1};
                const x0 = Math.max(0, Math.min(width - 1, box.x0));
                const y0 = Math.max(0, Math.min(height - 1, box.y0));
                const x1 = Math.max(x0 + 1, Math.min(width, box.x1));
                const y1 = Math.max(y0 + 1, Math.min(height, box.y1));
                return {x0, y0, x1, y1};
            };
            const isBoxInBounds = (box: OcrLine['bbox']): boolean =>
                isValidBox(box) && box.x0 >= 0 && box.y0 >= 0 && box.x1 <= width && box.y1 <= height;
            if (eligible.some(line => line.vertical || line.ruby?.length)) {
                const grouped = groupImageParagraphs(eligible);
                const glyphAnalysis = analyzePageGlyphs(
                    capturedWeb.sourcePixels.data,
                    width,
                    height,
                    grouped.map(region => ({
                        text: region.text,
                        bbox: safeAnalysisBox(region.bbox),
                        ...(region.preserveSource || numericProtection(region.text) ? {preserveSource: true} : {}),
                        ...(region.vertical ? {vertical: true} : {}),
                        ...(region.quarterTurn ? {quarterTurn: true} : {}),
                        ...(region.numericUncertain ? {numericUncertain: true} : {}),
                    })),
                    {includeStrokeMasks: true, ...(knownOpaque === true ? {isOpaquePage: true} : {})},
                );
                const rawParagraphs: LayoutParagraph[] = grouped.map((region, idx) => {
                    const glyph = glyphAnalysis.lines[idx];
                    return {
                        id: idx,
                        text: region.text,
                        bbox: region.bbox,
                        rawBox: region.bbox,
                        lineIds: [glyph.id],
                        sourceBoxes: region.sourceBoxes ?? [region.bbox],
                        primaryBg: glyph.primaryBg,
                        ...(glyph.secondaryBg ? {secondaryBg: glyph.secondaryBg} : {}),
                        inkColor: glyph.inkColor,
                        xHeight: glyph.xHeight,
                        capHeight: Math.max(1, glyph.capBand[1] - glyph.capBand[0]),
                        baselinePitch: getParagraphLinePitch(region) ?? 0,
                        fontWeight: glyph.fontWeight,
                        fontStyle: glyph.fontStyle,
                        align: region.textAlign ?? 'left',
                        columnId: 0,
                        ...(region.preserveSource || numericProtection(region.text) ? {preserveSource: true} : {}),
                    };
                });
                const columns = buildSingleColumnLayout(rawParagraphs, width, height);
                const alignments = inferPageAlignments({width, height, lines: glyphAnalysis.lines, paragraphs: rawParagraphs, columns});
                const paragraphs = rawParagraphs.map(para => ({...para, align: alignments.get(para.id) ?? para.align}));
                const paragraphByRegion = new Map<ImageTextRegion, LayoutParagraph>();
                const glyphsByRegion = new Map<ImageTextRegion, LineGlyphMetrics[]>();
                grouped.forEach((region, idx) => {
                    paragraphByRegion.set(region, paragraphs[idx]);
                    glyphsByRegion.set(region, [glyphAnalysis.lines[idx]]);
                });
                readable = grouped;
                webContext = {
                    captured: capturedWeb,
                    layoutIr: {width, height, isOpaquePage: glyphAnalysis.isOpaquePage, lines: glyphAnalysis.lines, paragraphs, columns},
                    fullPageOpaque: knownOpaque === true,
                    paragraphByRegion,
                    glyphsByRegion,
                };
            } else {
                // 将 guardOnly 作为隐藏阻断框传入版面分析；analyzePageLayoutIR 会阻断跨框合段且不输出 guard 段落。
                const combined = [...eligible, ...guards];
                const layoutInputs: LayoutLineInput[] = combined.map(line => ({
                    text: line.text,
                    bbox: safeAnalysisBox(line.bbox),
                    ...(line.guardOnly ? {guardOnly: true} : {}),
                    ...(line.preserveSource || numericProtection(line.text) || !isBoxInBounds(line.bbox) ? {preserveSource: true} : {}),
                    ...(line.quarterTurn ? {quarterTurn: true} : {}),
                    ...(line.numericUncertain ? {numericUncertain: true} : {}),
                }));
                const layoutIr = analyzePageLayoutIR(capturedWeb.sourcePixels.data, width, height, layoutInputs, {
                    includeStrokeMasks: true,
                    ...(knownOpaque === true ? {isOpaquePage: true} : {}),
                });
                const built = buildRegionsFromLayoutIr(eligible, layoutIr, capturedWeb.sourcePixels.data, width, height);
                built.regions.forEach(region => {
                    const para = built.paragraphByRegion.get(region)!;
                    if (para.lineIds.length === 1) {
                        const orig = eligible[para.lineIds[0]];
                        if (orig && !isBoxInBounds(orig.bbox)) {
                            region.bbox = orig.bbox;
                            delete region.preserveSource;
                        }
                        if (orig?.fontSize !== undefined && !Number.isFinite(orig.fontSize)) {
                            region.fontSize = orig.fontSize;
                        }
                    }
                });
                readable = built.regions;
                webContext = {
                    captured: capturedWeb,
                    layoutIr,
                    fullPageOpaque: knownOpaque === true,
                    paragraphByRegion: built.paragraphByRegion,
                    glyphsByRegion: built.glyphsByRegion,
                };
            }
        }

        const placementBounds = manga ? mangaPlacementBounds(mangaViewport, width, height) : undefined;
        const scopedReadable = placementBounds
            ? readable.filter(line => !isRegionOutsideViewport(line, placementBounds))
            : readable;
        const lines: ImageTextRegion[] = [...scopedReadable, ...guards];
        const translatable = lines.map((line, index) => ({line, index})).filter(({line}) => !line.guardOnly && !numericProtection(line.text) && !line.preserveSource);
        const translations = lines.map(line => line.text);
        const failedLineIndexes = new Set<number>();
        let targetLanguage: string | undefined;
        let unchangedReason: OffscreenImageTranslationResult['unchangedReason'];
        let speculativePlan: SpeculativeRepairPlan | undefined;
        if (translatable.length) {
            reportProgress(requestId, 'translating');
            const labels = manga ? undefined : getAlignedImageLabelSlots(translatable);
            if (manga) void mangaInpaintingRuntime.prewarm(signal);
            const specCancel: SpeculativeCancelState = {cancelled: false};
            const specPromise = webContext
                && webContext.layoutIr.isOpaquePage
                && !translatable.some(({line}) => line.vertical || line.quarterTurn)
                ? runSpeculativeWebRepair(webContext, translatable, guards, options?.preferRenderPlan === true, specCancel, signal)
                : undefined;
            // 立即挂接观察者，避免翻译仍在进行或随后抛错时投机任务先一步 reject 触发 unhandledRejection；
            // 原 specPromise 本身在翻译成功后仍会被 await，不会吞掉真实异常。
            specPromise?.catch(() => undefined);
            try {
                const result = await translateImageTextsInExtension(translatable.map(({line}) => line.text), title, requestId, signal, labels);
                targetLanguage = result.targetLanguage;
                unchangedReason = result.unchangedReason;
                result.failedRegionIndexes?.forEach(position => {
                    failedLineIndexes.add(translatable[position]!.index);
                });
                translatable.forEach(({index}, position) => {
                    translations[index] = failedLineIndexes.has(index)
                        ? lines[index].text
                        : (result.translations[position] ?? lines[index].text);
                });
            } finally {
                specCancel.cancelled = true;
                specCancel.wake?.();
            }
            if (specPromise) speculativePlan = await specPromise;
        }
        throwIfImageOperationAborted(signal);
        reportProgress(requestId, manga ? 'cleaning' : 'rendering');
        const activeFailedLineIndexes = failedLineIndexes.size ? failedLineIndexes : undefined;
        if (manga) {
            return withOcrConfidence(await prepareMangaTranslatedImage(
                source, width, height, lines, translations, signal, requestId,
                image, placementBounds, targetLanguage, unchangedReason, undefined, activeFailedLineIndexes,
            ), knownOcrConfidence);
        }
        if (!webContext) {
            return withOcrConfidence({
                image: '',
                imageUnchanged: true,
                lines: readable.map(line => ({
                    ...line,
                    sourceText: line.text,
                    text: line.text.trim() || line.text,
                    backgroundColor: 'transparent',
                })),
            }, knownOcrConfidence);
        }
        return withOcrConfidence(await prepareNormalWebTranslatedImage(
            width, height, lines, translations, webContext, signal,
            targetLanguage, unchangedReason, options?.preferRenderPlan === true, speculativePlan, activeFailedLineIndexes,
        ), knownOcrConfidence);
    } finally {
        releaseSource();
        releaseCapturedCanvas(capturedWeb);
    }
}

function clipBoxOutsideGuards(box: ImageBox, guards: readonly ImageBox[]): ImageBox | null {
    let current = box;
    for (const guard of guards) {
        if (!boxesIntersect(current, guard)) continue;
        const candidates: ImageBox[] = [];
        if (guard.x0 > current.x0) candidates.push({x0: current.x0, y0: current.y0, x1: guard.x0, y1: current.y1});
        if (guard.x1 < current.x1) candidates.push({x0: guard.x1, y0: current.y0, x1: current.x1, y1: current.y1});
        if (guard.y0 > current.y0) candidates.push({x0: current.x0, y0: current.y0, x1: current.x1, y1: guard.y0});
        if (guard.y1 < current.y1) candidates.push({x0: current.x0, y0: guard.y1, x1: current.x1, y1: current.y1});
        if (candidates.length === 0) return null;
        let best = candidates[0];
        let bestArea = (best.x1 - best.x0) * (best.y1 - best.y0);
        for (let i = 1; i < candidates.length; i += 1) {
            const area = (candidates[i].x1 - candidates[i].x0) * (candidates[i].y1 - candidates[i].y0);
            if (area > bestArea) {
                best = candidates[i];
                bestArea = area;
            }
        }
        if (best.x1 - best.x0 < 2 || best.y1 - best.y0 < 2) return null;
        current = best;
    }
    return current;
}

function estimateMangaBubbleFontSize(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    box: ImageBox,
    text: string,
    vertical: boolean,
): number {
    const bw = Math.max(1, box.x1 - box.x0);
    const bh = Math.max(1, box.y1 - box.y0);
    if (!vertical) {
        const rows = splitMultiLineParagraphBox(pixels, width, height, box);
        if (rows.length > 1) {
            const rowHeights = rows.map(row => Math.max(1, row.y1 - row.y0)).sort((a, b) => a - b);
            return Math.max(8, Math.round(rowHeights[rowHeights.length >> 1]));
        }
    }
    const charCount = Math.max(1, text.replace(/\s+/gu, '').length);
    if (vertical) {
        const colCapacity = Math.max(1, Math.min(charCount, Math.ceil(bh / Math.max(8, bw * 0.45))));
        return Math.max(8, Math.min(bw, Math.round(bh / colCapacity)));
    }
    const aspectLines = Math.round(bh / Math.max(12, bw * 0.45));
    const textLines = Math.ceil(Math.sqrt(charCount * (bh / bw)));
    const estLines = Math.max(1, aspectLines, textLines);
    return Math.max(8, Math.min(bh, Math.round(bh / estLines)));
}

/** 接收云端视觉结构化 1-RTT 译文，执行多行拆框、单遍像素贴合、透明保护、统一笔画修补、竖排/漫画图块与混合渲染计划生成。 */
export async function renderPreRecognizedImageInOffscreen(
    input: RenderPreRecognizedImageInput,
): Promise<OffscreenImageTranslationResultWithPlan> {
    throwIfImageOperationAborted(input.signal);
    const source = await loadImage(input.image, input.signal);
    let sourceReleased = false;
    const releaseSource = () => {
        if (sourceReleased) return;
        sourceReleased = true;
        source.src = '';
    };
    let captured: CapturedWebPage | undefined;
    try {
        throwIfImageOperationAborted(input.signal);
        const width = source.naturalWidth || source.width;
        const height = source.naturalHeight || source.height;
        captured = captureImageCanvas(source, width, height);
        releaseSource();
        const {canvas, context, sourcePixels} = captured;

        const validRegions: Array<{
            input: PreRecognizedImageRegionInput;
            pixelBox: ImageBox;
            active: boolean;
            vertical: boolean;
        }> = [];
        for (const region of input.regions) {
            if (!Array.isArray(region.bbox) || region.bbox.length !== 4) continue;
            const [rx0, ry0, rx1, ry1] = region.bbox;
            if (![rx0, ry0, rx1, ry1].every(Number.isFinite)) continue;
            const nx0 = Math.max(0, Math.min(1000, rx0));
            const ny0 = Math.max(0, Math.min(1000, ry0));
            const nx1 = Math.max(0, Math.min(1000, rx1));
            const ny1 = Math.max(0, Math.min(1000, ry1));
            if (nx1 <= nx0 || ny1 <= ny0) continue;
            const pixelBox: ImageBox = {
                x0: Math.max(0, Math.floor((nx0 * width) / 1000)),
                y0: Math.max(0, Math.floor((ny0 * height) / 1000)),
                x1: Math.min(width, Math.ceil((nx1 * width) / 1000)),
                y1: Math.min(height, Math.ceil((ny1 * height) / 1000)),
            };
            const sourceText = region.source.trim();
            const translatedText = region.translation.trim();
            const isLogo = region.role === 'logo';
            const active = !region.skipRender && !isLogo && Boolean(translatedText) && hasDistinctTranslation(sourceText, translatedText);
            validRegions.push({input: region, pixelBox, active, vertical: region.writingMode === 'vertical'});
        }

        const activeEntries = validRegions.filter(entry => entry.active);
        const readingLines: OffscreenImageTranslationLine[] = validRegions.map(entry => ({
            text: entry.input.translation.trim() || entry.input.source,
            sourceText: entry.input.source,
            bbox: entry.pixelBox,
            backgroundColor: 'transparent',
            ...(entry.input.align ? {textAlign: entry.input.align} : {}),
            ...(entry.vertical ? {vertical: true as const} : {}),
            ...(!entry.active ? {renderSkipped: true as const} : {}),
        }));

        if (activeEntries.length === 0) {
            return input.manga
                ? {image: '', mangaPatches: {width, height, patches: []}, lines: readingLines, renderSkipped: false}
                : {image: '', imageUnchanged: true, lines: readingLines, renderSkipped: false};
        }

        if (input.manga) {
            const placementBounds = mangaPlacementBounds(input.mangaViewport, width, height);
            const mangaPairs = validRegions.map(entry => ({
                entry,
                line: {
                    text: entry.input.source,
                    bbox: entry.pixelBox,
                    sourceBoxes: [entry.pixelBox],
                    fontSize: estimateMangaBubbleFontSize(
                        sourcePixels.data,
                        width,
                        height,
                        entry.pixelBox,
                        entry.input.source,
                        entry.vertical,
                    ),
                    ...(entry.input.align ? {textAlign: entry.input.align} : {}),
                    ...(entry.vertical ? {vertical: true as const} : {}),
                    ...(!entry.active ? {preserveSource: true as const} : {}),
                } satisfies ImageTextRegion,
            }));
            const scopedPairs = placementBounds
                ? mangaPairs.filter(({line}) => !isRegionOutsideViewport(line, placementBounds))
                : mangaPairs;
            reportProgress(input.requestId, 'cleaning');
            return await prepareMangaTranslatedImage(
                source, width, height,
                scopedPairs.map(pair => pair.line),
                scopedPairs.map(({entry}) => (entry.active ? entry.input.translation.trim() : entry.input.source)),
                input.signal, input.requestId, input.image, placementBounds, undefined, undefined, captured,
            );
        }

        const inactiveEntries = validRegions.filter(entry => !entry.active);
        const inactiveGuardBoxes = inactiveEntries.map(entry => entry.pixelBox);
        const guardedEntries: typeof activeEntries = [];
        const guardedReadingIndices: number[] = [];
        for (const entry of activeEntries) {
            const readingIndex = validRegions.indexOf(entry);
            const clipped = clipBoxOutsideGuards(entry.pixelBox, inactiveGuardBoxes);
            if (!clipped) {
                readingLines[readingIndex].renderSkipped = true;
                continue;
            }
            guardedEntries.push(clipped === entry.pixelBox ? entry : {...entry, pixelBox: clipped});
            guardedReadingIndices.push(readingIndex);
        }
        if (guardedEntries.length === 0) {
            return {image: '', imageUnchanged: true, lines: readingLines, renderSkipped: false};
        }

        if (guardedEntries.some(entry => mightNeedRareImageFont(entry.input.translation))) {
            await prepareRareImageFont(input.signal);
            throwIfImageOperationAborted(input.signal);
        }

        reportProgress(input.requestId, 'rendering');
        const glyphInputs: LayoutLineInput[] = [];
        const entrySlices: Array<{start: number; count: number}> = [];
        const guardedActiveEntries: typeof activeEntries = [];
        for (let idx = 0; idx < guardedEntries.length; idx += 1) {
            const entry = guardedEntries[idx];
            const start = glyphInputs.length;
            const rowBoxes = entry.vertical
                ? [entry.pixelBox]
                : splitMultiLineParagraphBox(sourcePixels.data, width, height, entry.pixelBox);
            if (rowBoxes.length === 0) {
                readingLines[guardedReadingIndices[idx]].renderSkipped = true;
                continue;
            }
            for (const box of rowBoxes) {
                glyphInputs.push({
                    text: entry.input.source,
                    bbox: box,
                    ...(entry.vertical ? {vertical: true} : {}),
                });
            }
            guardedActiveEntries.push(entry);
            entrySlices.push({start, count: rowBoxes.length});
        }
        if (guardedActiveEntries.length === 0) {
            return {image: '', imageUnchanged: true, lines: readingLines, renderSkipped: false};
        }

        const glyphAnalysis = analyzePageGlyphs(
            sourcePixels.data,
            width,
            height,
            glyphInputs,
            {includeStrokeMasks: true},
        );

        const rawParagraphs: LayoutParagraph[] = guardedActiveEntries.map((entry, idx) => {
            const {start, count} = entrySlices[idx];
            const rowGlyphs = glyphAnalysis.lines.slice(start, start + count);
            const sourceBoxes = rowGlyphs.map(glyph => glyph.tightBox);
            let ux0 = Infinity;
            let uy0 = Infinity;
            let ux1 = -Infinity;
            let uy1 = -Infinity;
            for (const box of sourceBoxes) {
                ux0 = Math.min(ux0, box.x0);
                uy0 = Math.min(uy0, box.y0);
                ux1 = Math.max(ux1, box.x1);
                uy1 = Math.max(uy1, box.y1);
            }
            const positivePitches: number[] = [];
            for (let rowIdx = 1; rowIdx < rowGlyphs.length; rowIdx += 1) {
                const delta = rowGlyphs[rowIdx].baselineY - rowGlyphs[rowIdx - 1].baselineY;
                if (delta > 0) positivePitches.push(delta);
            }
            const secondaryBg = rowGlyphs.find(glyph => glyph.secondaryBg)?.secondaryBg;
            return {
                id: idx,
                text: entry.input.source,
                bbox: {x0: ux0, y0: uy0, x1: ux1, y1: uy1},
                rawBox: entry.pixelBox,
                lineIds: rowGlyphs.map(glyph => glyph.id),
                sourceBoxes,
                primaryBg: rowGlyphs[0].primaryBg,
                ...(secondaryBg ? {secondaryBg} : {}),
                inkColor: rowGlyphs[0].inkColor,
                xHeight: medianNumber(rowGlyphs.map(glyph => glyph.xHeight)),
                capHeight: medianNumber(rowGlyphs.map(glyph => Math.max(1, glyph.capBand[1] - glyph.capBand[0]))),
                baselinePitch: positivePitches.length > 0 ? medianNumber(positivePitches) : 0,
                fontWeight: rowGlyphs[0].fontWeight,
                fontStyle: rowGlyphs[0].fontStyle,
                align: entry.vertical ? 'center' : (entry.input.align ?? 'left'),
                columnId: 0,
            };
        });

        const columns = buildSingleColumnLayout(rawParagraphs, width, height);
        const inferredAlignments = inferPageAlignments({
            width,
            height,
            lines: glyphAnalysis.lines,
            paragraphs: rawParagraphs,
            columns,
        });
        const paragraphs: LayoutParagraph[] = rawParagraphs.map((para, idx) => ({
            ...para,
            align: guardedActiveEntries[idx].vertical
                ? 'center'
                : (guardedActiveEntries[idx].input.align ?? inferredAlignments.get(para.id) ?? 'left'),
        }));

        const activeRegions: ImageTextRegion[] = guardedActiveEntries.map((entry, idx) => ({
            text: guardedActiveEntries[idx].input.translation.trim(),
            bbox: paragraphs[idx].bbox,
            sourceBoxes: [...paragraphs[idx].sourceBoxes],
            fontSize: estimateLayoutParagraphFontSize(paragraphs[idx]),
            textAlign: paragraphs[idx].align,
            ...(entry.vertical ? {vertical: true as const} : {}),
        }));

        try {
            const protection = planAlphaProtection(sourcePixels.data, width, height, activeRegions, {
                isOpaquePage: glyphAnalysis.isOpaquePage,
                requireConfirmedTransparency: true,
                resolveBoxes: (line, w, h) => imageAlphaSamplingAndWriteBoxes(line, w, h),
            });
            const alphaBudget = {remaining: 1_048_576};
            const preparedLayouts: Array<ReturnType<typeof prepareImageAlphaTextLayout>> = [];
            const activeBounds: ImageBox[] = [];
            const activeParagraphs: LayoutParagraph[] = [];
            const activeTranslations: string[] = [];
            const verticalIndices: number[] = [];

            for (let idx = 0; idx < guardedActiveEntries.length; idx += 1) {
                throwIfImageOperationAborted(input.signal);
                const entry = guardedActiveEntries[idx];
                const para = paragraphs[idx];
                const region = activeRegions[idx];
                let bounds = para.bbox;
                let prepared: ReturnType<typeof prepareImageAlphaTextLayout>;
                if (protection) {
                    const available = clearAlphaProtectedRects(protection, bounds, alphaBudget)
                        .sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
                    if (!available.length) throw new AlphaProtectionError('写入范围完全位于透明保护区内，已保留原图');
                    const maxFontSize = estimateLayoutParagraphFontSize(para);
                    let chosen: ImageBox | undefined;
                    for (const rect of available) {
                        const changed = rect.x0 !== bounds.x0 || rect.y0 !== bounds.y0 || rect.x1 !== bounds.x1 || rect.y1 !== bounds.y1;
                        if (!changed) { chosen = rect; prepared = undefined; break; }
                        const layout = prepareImageAlphaTextLayout(context, region.text, rect, maxFontSize, para.align);
                        if (layout) { chosen = rect; prepared = layout; break; }
                    }
                    if (!chosen) throw new AlphaProtectionError('译文无法完整放入透明保护区外的矩形内，已保留原图');
                    bounds = chosen;
                }
                activeBounds.push(bounds);
                preparedLayouts.push(prepared);
                if (entry.vertical) {
                    verticalIndices.push(idx);
                } else if (!protection) {
                    activeParagraphs.push({...para, bbox: bounds});
                    activeTranslations.push(region.text);
                }
            }

            const repairRegions: StrokeRepairRegion[] = [
                ...glyphAnalysis.lines.map(glyph => ({
                    bbox: glyph.tightBox,
                    sourceBoxes: [glyph.tightBox],
                    ...(glyph.strokeMask !== undefined ? {strokeMask: glyph.strokeMask, strokeMaskBox: glyph.strokeMaskBox} : {}),
                })),
                ...inactiveEntries.map(entry => ({
                    bbox: entry.pixelBox,
                    sourceBoxes: [entry.pixelBox],
                    preserveSource: true,
                })),
            ];

            const drawSpecialItems = () => {
                const indices = protection ? guardedActiveEntries.map((_, idx) => idx) : verticalIndices;
                for (const idx of indices) {
                    throwIfImageOperationAborted(input.signal);
                    const entry = guardedActiveEntries[idx];
                    const para = paragraphs[idx];
                    const bounds = activeBounds[idx];
                    const region = activeRegions[idx];
                    const style = getImageSourceTextStyle(context, {...region, text: entry.input.source, bbox: bounds});
                    const extraArgs: [preferredLineHeight?: number, vertical?: boolean, fontWeight?: 400 | 600 | 700] = para.fontWeight !== 400
                        ? [undefined, entry.vertical || undefined, para.fontWeight]
                        : [undefined, entry.vertical || undefined];
                    drawTranslatedImageText(
                        context,
                        region.text,
                        bounds.x0,
                        bounds.y0,
                        bounds.x1 - bounds.x0,
                        bounds.y1 - bounds.y0,
                        formatRgbColor(para.primaryBg),
                        entry.vertical ? style.fontSize : estimateLayoutParagraphFontSize(para),
                        para.align,
                        preparedLayouts[idx],
                        formatRgbColor(para.inkColor),
                        undefined,
                        style.inkBounds,
                        style.orientation,
                        undefined,
                        ...extraArgs,
                    );
                }
            };

            return await finalizeNormalWebRender({
                width,
                height,
                canvas,
                context,
                sourcePixels,
                isOpaquePage: glyphAnalysis.isOpaquePage,
                lines: glyphAnalysis.lines,
                protection,
                preferRenderPlan: input.preferRenderPlan === true,
                activeParagraphs,
                activeTranslations,
                repairRegions,
                readingLines,
                drawSpecialItems,
                hasSpecial: verticalIndices.length > 0,
                signal: input.signal,
            });
        } catch (error) {
            if (!isAlphaProtectionFailure(error)) throw error;
            await checkImageCancellation(input.signal);
            return {...imageAlphaUnchanged(readingLines), renderSkipped: false};
        }
    } finally {
        releaseSource();
        releaseCapturedCanvas(captured);
    }
}

export async function translateAreaInOffscreen(
    image: string,
    sourceLanguage: string,
    _title: string,
    selection: AreaTranslationSelection,
    signal?: AbortSignal,
    _requestId?: string,
    inferenceBackend?: 'auto' | 'cpu',
): Promise<AreaRecognitionResult> {
    if (inferenceBackend !== undefined) mangaInferenceClient.setBackend(inferenceBackend);
    // 优先在内存中直接裁剪画布并异步并行 PNG 编码，避免 OCR 先等待整图 PNG 编码再二次解码。
    if (typeof document !== 'undefined' && typeof HTMLImageElement !== 'undefined') {
        const source = await loadImage(image, signal);
        let canvas: HTMLCanvasElement | undefined;
        try {
            throwIfImageOperationAborted(signal);
            const imageWidth = source.naturalWidth || source.width;
            const imageHeight = source.naturalHeight || source.height;
            const crop = areaRectToImageCrop(selection, imageWidth, imageHeight);
            canvas = document.createElement('canvas');
            canvas.width = crop.width;
            canvas.height = crop.height;
            const context = canvas.getContext('2d');
            if (!context) throw new Error('浏览器不支持区域截图处理');
            context.drawImage(source, crop.left, crop.top, crop.width, crop.height, 0, 0, crop.width, crop.height);
            throwIfImageOperationAborted(signal);
            source.src = '';
            const recognitionSource = typeof createImageBitmap === 'function'
                ? await createImageBitmap(canvas)
                : canvas;
            try {
                throwIfImageOperationAborted(signal);
                const encodedPromise = encodeImageCanvas(canvas, signal);
                const [recognized, encodedImage] = await Promise.all([
                    recognizeImage('', sourceLanguage, signal, {
                        profile: 'area',
                        useCache: false,
                        decodedImage: recognitionSource as unknown as HTMLImageElement,
                        dimensions: {width: crop.width, height: crop.height},
                    }),
                    encodedPromise,
                ]);
                throwIfImageOperationAborted(signal);
                const lines = assembleAreaOcrLines(recognized, sourceLanguage, {groupParagraphs: groupImageParagraphs});
                if (lines.length === 0) throw new Error('没有识别到圈选区域文字');
                return {image: encodedImage, lines};
            } finally {
                if (typeof ImageBitmap !== 'undefined' && recognitionSource instanceof ImageBitmap) {
                    recognitionSource.close();
                }
            }
        } finally {
            if (canvas) { canvas.width = 0; canvas.height = 0; }
            source.src = '';
        }
    }
    const cropped = await cropImageWithDimensions(image, selection, signal);
    throwIfImageOperationAborted(signal);
    const recognized = await recognizeImage(cropped.image, sourceLanguage, signal, {
        profile: 'area',
        dimensions: {width: cropped.width, height: cropped.height},
    });
    throwIfImageOperationAborted(signal);
    const lines = assembleAreaOcrLines(recognized, sourceLanguage, {groupParagraphs: groupImageParagraphs});
    if (lines.length === 0) throw new Error('没有识别到圈选区域文字');
    return {image: cropped.image, lines};
}
