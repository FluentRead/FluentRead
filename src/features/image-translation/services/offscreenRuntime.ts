/**
 * @file src/features/image-translation/services/offscreenRuntime.ts
 * 后台选择的本地后端在加载图片前交给已有推理客户端，在串行任务边界生效。
 * 文件职责：在隔离 Offscreen 文档中编排图片重绘翻译、漫画局部修补及圈选文本识别主入口。
 * 主要内容：组合基础图像 I/O、Alpha 保护与全页救援渲染以及 OCR/修补运行时；将候选原文保护传播（含普通图片与漫画清字蒙版对数字保护框的安全夹紧避让）、漫画空白气泡补绘及普通图排版修补拆分为清晰阶段，保持原子回退与画布全量释放；漫画背景清除模型因网络或存储资源失败时自动回退本地确定性修补并保留现有 GPU OCR 会话。
 * 模块边界：该运行时只在具备 Canvas/DOM 的 Offscreen 环境执行，不直接接收 browser.runtime 事件；图像加载/裁剪/消息 I/O 归 offscreenImageIo，透明保护几何与救援渲染归 alphaMatteRenderer。
 */
import {selectChangedTranslations, type OcrLine} from '@/src/features/image-translation/core';
import type {ImageViewport} from '@/src/shared/image/types';
import {assembleAreaOcrLines, type AreaTranslationSelection, type AreaRecognitionResult} from '@/src/features/area-translation/protocol';
import {consumeInpaintExtraDirtyRects, getInpaintDirtyRects, imageMaskBoxIntersects, inpaintTextRegions} from './inpainting';
import {
    proposeImageMattePage,
    getImageMatteProposalDrawings,
    authorizeImageMatteProposal,
    authorizeImageMatteDecorationFringe,
    authorizeImageMatteWithinExistingMasks,
    discardImageMatteProposal,
    applyImageMattePage,
} from './imageMattePage';
import {getImageDetectionEvidence, type ImageDetectionSupport} from './imageDetectionEvidence';
import {getImageParagraphGapEvidence} from './imageParagraphGapEvidence';
import {isSingleFrameImageData} from './imageDetectionSnapshot';
import type {ImageTextSegmentationSupport} from './imageTextSegmentation';
import {mangaInferenceClient} from './mangaInferenceClient';
import {MangaModelAssetError} from './mangaOcrAssets';
import {recognizeImage} from './ocrRuntime';
import {
    getImageTextBackgroundColor,
    drawTranslatedImageText,
    canDrawTranslatedImageText,
    getImageSourceTextStyle,
    getImageSourceTypographyStyle,
    getImageSingleLineHeight,
    getImageSingleLineWidth,
    harmonizeImageSiblingFontSizes,
    type ImageTranslationTextLayout,
    type ImageTextMeasureBudget,
} from './rendering';
import {IMAGE_TEXT_FONT, mightNeedRareImageFont, prepareRareImageFont} from './imageTextFont';
import {observeImageSourceTypographyGeometry, type ImageSourceTypographyGeometry} from './sourceTypographyGeometry';
import {observeImageSourceAppearances, expandImageTextBounds, expandImageTextBoundsRight} from './sourceAppearance';
import {detectImageSingleLineAlignment} from './sourceAlignment';
import {hasUncoveredImageInk} from './imageEraseCoverage';
import {observeImageMatteDecoration, type ImageMatteDecoration} from './imageMatteDecoration';
import {groupImageParagraphs, type ImageTextRegion} from '../paragraphs';
import {getAlignedImageLabelSlots} from '../labelContext';
import {mangaOcrRuntime} from './mangaOcr';
import {
    createMangaBlankLayoutBudget,
    drawMangaTranslations,
    planMangaBlankTranslation,
    sampleMangaBackgrounds,
} from './mangaRendering';
import {getMangaBubblePlacement} from './mangaBubblePlacement';
import {findMangaBlankSpaces} from './mangaBlankSpaces';
import {
    ImageAlphaProtectionUnavailableError,
    MangaAlphaProtectionLimitError,
    mangaAlphaClearRects,
    planMangaAlphaProtection,
    planMaskAlphaProtection,
} from './mangaAlphaProtection';
import type {MangaRegion} from './mangaRegions';
import {numericProtection} from './mangaNumeric';
import {mangaInpaintingRuntime} from './mangaInpainting';
import {encodeImageCanvas} from './imageEncoding';
import {mangaMaskBoxes, mangaMaskBoxIntersects, createMangaMaskFontResolver, mangaPatchRects, setMangaMaskClamp} from '../mangaPatchResult';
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
    clampDrawBoundsToHorizontalBorders,
    encodeMangaPatches,
    imageAlphaSamplingAndWriteBoxes,
    imageAlphaUnchanged,
    imageDrawBounds,
    isRegionOutsideViewport,
    isValidBox,
    mangaPlacementBounds,
    prepareImageAlphaTextLayout,
    renderImageMatteRescue,
    segmentImageMatte,
    type OffscreenImageTranslationLine,
    type OffscreenImageTranslationResult,
} from './alphaMatteRenderer';

export {configureImageOffscreenBackgroundRuntime, cropAreaInOffscreen, translateImageTextsInExtension};
export type {ImageOffscreenBackgroundRuntime, OffscreenImageTranslationLine, OffscreenImageTranslationResult};

function getParagraphLinePitch(region: ImageTextRegion): number | undefined {
    const sources = region.sourceBoxes;
    if (!sources || sources.length < 2 || region.vertical || region.quarterTurn) return undefined;
    const sorted = [...sources].sort((a, b) => a.y0 - b.y0);
    const pitches: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
        const delta = sorted[i].y0 - sorted[i - 1].y0;
        if (Number.isFinite(delta) && delta > 0) pitches.push(delta);
    }
    if (!pitches.length) return undefined;
    pitches.sort((a, b) => a - b);
    return pitches[pitches.length >> 1];
}

function getParagraphFontCap(region: ImageTextRegion, style: ReturnType<typeof getImageSourceTextStyle>): number {
    const sources = region.sourceBoxes;
    if (style.inkBounds || style.orientation || !sources || sources.length < 4 || region.vertical || region.quarterTurn) {
        return style.fontSize;
    }
    const heights = sources.map(b => b.y1 - b.y0).filter(h => Number.isFinite(h) && h > 0).sort((a, b) => a - b);
    if (!heights.length) return style.fontSize;
    const medianHeight = heights[heights.length >> 1];
    return Math.min(style.fontSize, medianHeight * 1.02);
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
        if (!changed.length || line.preserveSource) {
            originals.push(line);
            if (changed.length) skipped.add(index);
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
            if (!isValidBox(drawBox)) { exhausted = true; break; }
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
                    } else if (currentMaskClamp) {
                        const probe = {...region, sourceBoxes: [source]};
                        const clampedBoxes = getInpaintDirtyRects([probe], width, height, new Map([[probe, currentMaskClamp]]));
                        hit = clampedBoxes.some(clamped => boxesIntersect(clamped, protectedBox));
                    } else {
                        hit = imageMaskBoxIntersects(source, width, height, protectedBox);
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
            if (complex.length) pixels = inpaintTextRegions(sourcePixels.data, width, height, complex, true, protection, maskClamps);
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

interface PreloadedImagePrep {
    canvas: HTMLCanvasElement;
    context: CanvasRenderingContext2D;
    sourcePixels: ImageData;
    appearances: ReturnType<typeof observeImageSourceAppearances>;
    baseStyles: Map<ImageTextRegion, ReturnType<typeof getImageSourceTextStyle>>;
    orientations: ReturnType<typeof observeImageSourceTypographyGeometry>;
    detectedAlignments: Map<ImageTextRegion, 'left' | 'center' | 'right' | undefined>;
}

function computeBaseTextStyle(
    context: CanvasRenderingContext2D,
    region: ImageTextRegion,
    appearance?: ReturnType<typeof observeImageSourceAppearances> extends Map<ImageTextRegion, infer V> ? V : never,
): ReturnType<typeof getImageSourceTextStyle> {
    const style = getImageSourceTextStyle(context, region, appearance?.inkBoxes);
    const fontSize = getParagraphFontCap(region, style);
    return fontSize < style.fontSize ? {...style, fontSize} : style;
}

function shouldObserveOrientation(
    region: ImageTextRegion,
    style: ReturnType<typeof getImageSourceTextStyle>,
): boolean {
    return !region.quarterTurn && !style.inkBounds;
}

function detectSingleLineAlign(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    region: ImageTextRegion,
): 'left' | 'center' | 'right' | undefined {
    return !region.vertical && !region.quarterTurn && region.textAlign === undefined
        && (!region.sourceBoxes || region.sourceBoxes.length === 1)
        ? detectImageSingleLineAlignment(pixels, width, height, region.bbox)
        : undefined;
}

function preloadImageSourcePrep(
    source: HTMLImageElement,
    width: number,
    height: number,
    regions: ImageTextRegion[],
): PreloadedImagePrep {
    const canvas = document.createElement('canvas');
    try {
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d', {willReadFrequently: true});
        if (!context) throw new Error('浏览器不支持图片处理');
        context.drawImage(source, 0, 0, width, height);
        const sourcePixels = context.getImageData(0, 0, width, height);
        const appearances = observeImageSourceAppearances(
            sourcePixels.data, width, height, regions,
            line => imageDrawBounds(line, width, height),
            {includeNearFlatMetrics: true},
        );
        const baseStyles = new Map(regions.map(region => [region, computeBaseTextStyle(context, region, appearances.get(region))]));
        const orientations = observeImageSourceTypographyGeometry(
            sourcePixels.data, width, height,
            regions.filter(region => shouldObserveOrientation(region, baseStyles.get(region)!)),
        );
        const detectedAlignments = new Map(regions.map(region => [region, detectSingleLineAlign(sourcePixels.data, width, height, region)]));
        return {canvas, context, sourcePixels, appearances, baseStyles, orientations, detectedAlignments};
    } catch (error) {
        canvas.width = 0;
        canvas.height = 0;
        throw error;
    }
}

async function prepareTranslatedImage(
    source: HTMLImageElement,
    lines: ImageTextRegion[],
    translations: string[],
    signal?: AbortSignal,
    manga = false,
    requestId?: string,
    support?: ImageDetectionSupport,
    placementImage?: string,
    placementBounds?: OcrLine['bbox'] | null,
    targetLanguage?: string,
    unchangedReason?: OffscreenImageTranslationResult['unchangedReason'],
    preloaded?: PreloadedImagePrep,
    preloadFailure?: {error: unknown},
    failedLineIndexes?: ReadonlySet<number>,
): Promise<OffscreenImageTranslationResult> {
    await checkImageCancellation(signal);
    const width = source.naturalWidth || source.width, height = source.naturalHeight || source.height;
    const {candidates, skipped, protectionExhausted, clampedDrawBounds, maskClamps} = await resolveProtectedCandidates(
        lines, translations, width, height, manga, targetLanguage, signal, failedLineIndexes,
    );
    throwIfImageOperationAborted(signal);
    const selected = candidates.filter(candidate => !skipped.has(candidate.index));
    const translatedLines = selected.map(candidate => candidate.translated);
    // 不撤回原文保护。只有实际局部气泡、同源对象和尺寸仍有效的横排候选可尝试在空白处另画完整译文。
    const blankCandidates = manga && placementImage && !protectionExhausted && placementBounds !== null ? candidates.flatMap(candidate => {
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
    // 品牌名或已经是目标语言的文字仍可阅读/复制，不应把识别成功显示为错误。
    if (translatedLines.length === 0 && !blankCandidates.length) {
        const reasonField = unchangedReason ? {unchangedReason} : {};
        return manga
            ? {image: '', mangaPatches: {width, height, patches: []}, lines: readingLines, ...reasonField}
            : {image: '', imageUnchanged: true, lines: readingLines, ...reasonField};
    }
    if (translatedLines.some(line => mightNeedRareImageFont(line.text))
        || blankCandidates.some(({candidate}) => mightNeedRareImageFont(candidate.translated.text))) {
        await prepareRareImageFont(signal);
        throwIfImageOperationAborted(signal);
    }
    if (preloadFailure) throw preloadFailure.error;
    const canvas = preloaded ? preloaded.canvas : document.createElement('canvas');
    try {
        let context: CanvasRenderingContext2D;
        let sourcePixels: ImageData;
        if (preloaded) {
            context = preloaded.context;
            sourcePixels = preloaded.sourcePixels;
        } else {
            canvas.width = width;
            canvas.height = height;
            const created = canvas.getContext('2d', {willReadFrequently: true});
            if (!created) throw new Error('浏览器不支持图片处理');
            created.drawImage(source, 0, 0, canvas.width, canvas.height);
            context = created;
            sourcePixels = context.getImageData(0, 0, canvas.width, canvas.height);
        }
        throwIfImageOperationAborted(signal);
        if (manga) {
            return await renderMangaTranslatedCanvas(
                context, canvas, sourcePixels, lines, selected, translatedLines, blankCandidates,
                readingLines, placementImage, placementBounds, targetLanguage, requestId, maskClamps, signal,
            );
        }
        let sourceUnchanged = true;
        try {
            // 先在原图上准入整个擦字/绘字足迹。undefined在严格模式下仅表示已确认无需保护。
            const translatedToOriginal = new Map(selected.map(c => [c.translated, c.original]));
            const protection = planMaskAlphaProtection(sourcePixels.data, canvas.width, canvas.height, translatedLines,
                (line, w, h) => imageAlphaSamplingAndWriteBoxes(line, w, h, clampedDrawBounds.get(translatedToOriginal.get(line)!), maskClamps.get(line)),
                {requireConfirmedTransparency: true});
            const baseBounds = new Map(lines.map(line => [line, clampedDrawBounds.get(line) ?? imageDrawBounds(line, canvas.width, canvas.height)]));
            let appearances: ReturnType<typeof observeImageSourceAppearances>;
            let fontStyles: Map<ImageTextRegion, ReturnType<typeof getImageSourceTextStyle>>;
            let orientations: ReturnType<typeof observeImageSourceTypographyGeometry>;
            if (preloaded) {
                appearances = preloaded.appearances;
                const reclampTargets = selected.map(c => c.original).filter(line => clampedDrawBounds.has(line));
                if (reclampTargets.length) {
                    const reclamped = observeImageSourceAppearances(
                        sourcePixels.data, canvas.width, canvas.height, reclampTargets,
                        line => baseBounds.get(line)!,
                        {includeNearFlatMetrics: true},
                    );
                    for (const line of reclampTargets) appearances.delete(line);
                    for (const [line, appearance] of reclamped) appearances.set(line, appearance);
                }
                fontStyles = new Map(selected.map(candidate => [
                    candidate.translated,
                    clampedDrawBounds.has(candidate.original)
                        ? computeBaseTextStyle(context, candidate.original, appearances.get(candidate.original))
                        : preloaded.baseStyles.get(candidate.original)!,
                ]));
                orientations = preloaded.orientations;
            } else {
                appearances = observeImageSourceAppearances(sourcePixels.data, canvas.width, canvas.height, selected.map(c => c.original), line => baseBounds.get(line)!, {includeNearFlatMetrics: true});
                await checkImageCancellation(signal);
                fontStyles = new Map(selected.map(candidate => [candidate.translated, computeBaseTextStyle(context, candidate.original, appearances.get(candidate.original))]));
                orientations = observeImageSourceTypographyGeometry(sourcePixels.data, canvas.width, canvas.height,
                    selected.filter(candidate => shouldObserveOrientation(candidate.original, fontStyles.get(candidate.translated)!)).map(candidate => candidate.original));
                await checkImageCancellation(signal);
            }
            for (const candidate of selected) {
                const style = getImageSourceTypographyStyle(context, candidate.original, orientations.get(candidate.original));
                if (style) fontStyles.set(candidate.translated, style);
            }
            if (targetLanguage) canvas.lang = targetLanguage;
            const expansionBudget = {remaining: 262_144};
            function* otherTextBoxes(owner: ImageTextRegion) {
                for (const line of lines) if (line !== owner) {
                    yield baseBounds.get(line)!;
                    for (let index = -1; index < (line.sourceBoxes?.length ?? 0); index++) {
                        const box = index < 0 ? line.bbox : line.sourceBoxes![index];
                        yield {
                            x0: Math.max(0, Math.floor(box.x0) - 2), y0: Math.max(0, Math.floor(box.y0) - 2),
                            x1: Math.min(canvas.width, Math.ceil(box.x1) + 2), y1: Math.min(canvas.height, Math.ceil(box.y1) + 2),
                        };
                    }
                }
            }
            const alignments = new Map<ImageTextRegion, 'left' | 'center' | 'right'>();
            for (const candidate of selected) {
                const original = candidate.original, appearance = appearances.get(original), style = fontStyles.get(candidate.translated)!;
                const detectedAlign = preloaded
                    ? preloaded.detectedAlignments.get(original)
                    : detectSingleLineAlign(sourcePixels.data, canvas.width, canvas.height, original);
                const alignment = candidate.translated.vertical ? 'center' : candidate.translated.textAlign ?? detectedAlign ?? 'left';
                alignments.set(original, alignment);
                if (!style.orientation && alignment === 'left' && appearance?.background && !original.vertical && !original.quarterTurn
                    && !original.ruby?.length && (!original.sourceBoxes || original.sourceBoxes.length === 1)
                    && style.fontSize !== (original.fontSize ?? original.bbox.y1 - original.bbox.y0) * 1.2) {
                    const bounds = baseBounds.get(original)!;
                    const requiredWidth = getImageSingleLineWidth(context, candidate.translated.text, style.fontSize);
                    if (requiredWidth !== undefined && requiredWidth > bounds.x1 - bounds.x0) {
                        baseBounds.set(original, expandImageTextBoundsRight(sourcePixels.data, canvas.width, canvas.height, bounds, requiredWidth, appearance, otherTextBoxes(original), expansionBudget));
                    }
                }
            }
            if (selected.length >= 2) {
                const siblingCandidates = selected.map(candidate => {
                    const original = candidate.original, style = fontStyles.get(candidate.translated)!, bounds = baseBounds.get(original)!;
                    const eligible = !original.vertical && !original.quarterTurn && !style.orientation && (!original.sourceBoxes || original.sourceBoxes.length === 1);
                    let effectiveFontSize = style.fontSize;
                    if (eligible && Number.isFinite(style.fontSize) && style.fontSize > 0) {
                        const contentWidth = bounds.x1 - bounds.x0 - Math.min(2, (bounds.x1 - bounds.x0) * .03) * 2;
                        context.save();
                        try {
                            context.font = `400 ${style.fontSize}px ${IMAGE_TEXT_FONT}`;
                            const measured = context.measureText(candidate.translated.text).width;
                            if (Number.isFinite(measured) && measured > contentWidth) effectiveFontSize = style.fontSize * (contentWidth / measured);
                        } finally { context.restore(); }
                    }
                    const inkBoxes = appearances.get(original)?.inkBoxes;
                    const inkHeight = inkBoxes?.length === 1 ? inkBoxes[0].y1 - inkBoxes[0].y0 : undefined;
                    return {bbox: original.bbox, fontSize: style.fontSize, effectiveFontSize, ...(inkHeight !== undefined ? {inkHeight} : {}), eligible};
                });
                const harmonized = harmonizeImageSiblingFontSizes(siblingCandidates);
                selected.forEach((candidate, idx) => {
                    const style = fontStyles.get(candidate.translated)!;
                    if (harmonized[idx] < style.fontSize) fontStyles.set(candidate.translated, {...style, fontSize: harmonized[idx]});
                });
            }
            const drawing = new Map<ImageTextRegion, {bounds: OcrLine['bbox']; alignment: 'left' | 'center' | 'right'; prepared?: ImageTranslationTextLayout; foreground?: string; background?: string; outline?: string; sourceInkBounds?: OcrLine['bbox']; orientation?: ImageSourceTypographyGeometry; preferredLineHeight?: number}>();
            for (const candidate of selected) {
                const original = candidate.original, appearance = appearances.get(original), style = fontStyles.get(candidate.translated)!, limit = style.fontSize;
                let bounds = baseBounds.get(original)!;
                if (appearance?.background && !original.vertical && !original.quarterTurn && (!original.sourceBoxes || original.sourceBoxes.length === 1)) {
                    bounds = clampDrawBoundsToHorizontalBorders(bounds, original.bbox, sourcePixels.data, canvas.width, canvas.height, appearance.background);
                }
                if (!style.orientation && appearance?.background && !original.vertical && !original.ruby?.length && (!original.sourceBoxes || original.sourceBoxes.length === 1)
                    && limit !== (original.fontSize ?? original.bbox.y1 - original.bbox.y0) * 1.2) {
                    const required = getImageSingleLineHeight(context, candidate.translated.text, bounds.x1 - bounds.x0, limit);
                    if (required !== undefined && required > bounds.y1 - bounds.y0) bounds = expandImageTextBounds(sourcePixels.data, canvas.width, canvas.height, bounds, required, appearance,
                        otherTextBoxes(original), expansionBudget);
                }
                const alignment = alignments.get(original)!;
                baseBounds.set(original, bounds);
                const preferredLineHeight = !style.orientation ? getParagraphLinePitch(original) : undefined;
                drawing.set(candidate.translated, {
                    bounds, alignment, sourceInkBounds: style.inkBounds, orientation: style.orientation,
                    ...(preferredLineHeight !== undefined ? {preferredLineHeight} : {}),
                    ...(appearance?.background ? {background: `rgb(${appearance.background.slice(0, 3).join(',')})`} : {}),
                    ...(appearance?.foreground ? {foreground: appearance.foreground} : {}),
                    ...(appearance?.outline ? {outline: appearance.outline} : {}),
                });
            }
            if (protection) {
                const budget = {remaining: 1_048_576};
                for (const line of translatedLines) {
                    throwIfImageOperationAborted(signal);
                    const plan = drawing.get(line)!, original = plan.bounds, available = mangaAlphaClearRects(protection, original, budget);
                    let bounds: OcrLine['bbox'] | undefined, area = 0;
                    for (const candidate of available) { const size = (candidate.x1 - candidate.x0) * (candidate.y1 - candidate.y0); if (size > area) { bounds = candidate; area = size; } }
                    if (!bounds) throw new ImageAlphaProtectionUnavailableError();
                    const changed = bounds.x0 !== original.x0 || bounds.y0 !== original.y0 || bounds.x1 !== original.x1 || bounds.y1 !== original.y1;
                    if (changed && line.quarterTurn) throw new ImageAlphaProtectionUnavailableError();
                    const maxFontSize = fontStyles.get(line)!.fontSize;
                    const prepared = changed ? prepareImageAlphaTextLayout(context, line.text, bounds, maxFontSize, plan.alignment) : undefined;
                    if (changed && !prepared) throw new ImageAlphaProtectionUnavailableError();
                    drawing.set(line, {...plan, bounds, prepared});
                }
            }
            // 单行边饰先借静区几何提出候选，完整复核后在旧擦除框内保留其原像素。
            const single = selected.length === 1 && lines.length === 1 ? selected[0].original : undefined;
            let decoration = !protection && single && !single.vertical && !single.quarterTurn
                ? observeImageMatteDecoration(sourcePixels.data, canvas.width, single.text, appearances.get(single)) : undefined;
            const uncovered = !protection && hasUncoveredImageInk(sourcePixels.data, canvas.width, canvas.height, appearances);
            repairClippedInk: if ((decoration || uncovered) && isSingleFrameImageData(source.currentSrc || source.src)) {
                const owners = new Set(selected.map(candidate => candidate.original));
                const retained = lines.filter(line => !owners.has(line));
                const propose = (hint?: ImageMatteDecoration) => proposeImageMattePage(sourcePixels.data, canvas.width, canvas.height, translatedLines,
                    retained, line => {
                        const bounds = drawing.get(line)!.bounds;
                        if (!hint) return bounds;
                        return hint.side === 'left' ? {...bounds, x0: Math.max(bounds.x0, hint.gap + 1)} : {...bounds, x1: Math.min(bounds.x1, hint.gap)};
                    }, hint, Boolean(!hint && support && single));
                let proposal = decoration && propose(decoration);
                if (!proposal && uncovered) { decoration = undefined; proposal = propose(); }
                if (proposal) try {
                    const retainSource = async () => { await checkImageCancellation(signal); return imageAlphaUnchanged(readingLines); };
                    const view = getImageMatteProposalDrawings(proposal)!;
                    // 旧范围内没有保护孔，不代表其他段落或新墨迹范围的底色全不透明。
                    if (view.drawings.some(item => item.background[3] !== 255)) break repairClippedInk;
                    const args: Array<Parameters<typeof drawTranslatedImageText>> = [];
                    let overlapsArt = false;
                    for (const item of view.drawings) {
                        const plan = drawing.get(item.line)!, b = item.bounds;
                        // 至多128个绘字框与4096个图案矩形；保留原排版，不以裁字或移动译文绕过保护。
                        if (view.rectangles.some(art => b.x0 < art.x1 && art.x0 < b.x1 && b.y0 < art.y1 && art.y0 < b.y1)) {
                            overlapsArt = true;
                            break;
                        }
                        args.push([context, item.line.text, b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0,
                            `rgb(${item.background.slice(0, 3).join(',')})`, fontStyles.get(item.line)!.fontSize,
                            plan.alignment, plan.prepared, plan.foreground, plan.outline, plan.sourceInkBounds, plan.orientation]);
                    }
                    // 同页两轮预检共用度量预算，不因模型等待而重置；水平预检排版结果供同步绘字直接复用。
                    const budget: ImageTextMeasureBudget = {remaining: 8192, characters: 4_194_304};
                    let preflightLayouts: Array<ImageTranslationTextLayout | undefined> = [];
                    const preflight = () => {
                        const layouts: Array<ImageTranslationTextLayout | undefined> = [];
                        for (const item of args) {
                            budget.layout = undefined;
                            if (!canDrawTranslatedImageText(budget, ...item)) return false;
                            layouts.push(budget.layout);
                        }
                        preflightLayouts = layouts;
                        return true;
                    };
                    if (overlapsArt || !preflight()) {
                        if (view.requiresGlyphProof) break repairClippedInk;
                        return await retainSource();
                    }
                    await checkImageCancellation(signal);
                    let retryWhenSegmentationReady = false;
                    let plan = !decoration && support
                        ? authorizeImageMatteProposal(proposal, support, new Map(selected.map(item => [item.translated, item.original.text]))) : undefined;
                    if (!plan) {
                        if (view.requiresGlyphProof) break repairClippedInk;
                        if (!decoration || view.hasDecorationFringe) {
                            let segmentation: ImageTextSegmentationSupport | undefined;
                            try {
                                segmentation = await segmentImageMatte(sourcePixels, canvas.width, canvas.height, signal);
                                retryWhenSegmentationReady = !segmentation;
                            } catch (error) {
                                throwIfImageOperationAborted(signal);
                                if (!decoration || (error instanceof Error && error.name === 'AbortError')) throw error;
                                // 边饰已具备旧框内的修补证明，可选模型失败时仍交付该结果。
                            }
                            if (segmentation) {
                                try { plan = decoration ? authorizeImageMatteDecorationFringe(proposal, segmentation) : authorizeImageMatteProposal(proposal, segmentation); }
                                finally { segmentation.dispose(); }
                            }
                        }
                        if (!plan && (decoration || retryWhenSegmentationReady)) plan = authorizeImageMatteWithinExistingMasks(proposal);
                        if (!plan) return await retainSource();
                    }
                    await checkImageCancellation(signal);
                    // 等待模型期间字体可能就绪；在同一同步段重新预检、应用并绘制，失败不发布局部译图。
                    if (!preflight()) {
                        if (view.requiresGlyphProof) break repairClippedInk;
                        return await retainSource();
                    }
                    sourceUnchanged = false;
                    applyImageMattePage(sourcePixels.data, canvas.width, canvas.height, plan);
                    for (const box of plan.uploads) context.putImageData(sourcePixels, 0, 0, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
                    for (let idx = 0; idx < args.length; idx++) {
                        const item = args[idx];
                        item[9] = preflightLayouts[idx];
                        drawTranslatedImageText(...item);
                    }
                    await checkImageCancellation(signal);
                    const image = await encodeImageCanvas(canvas, signal);
                    throwIfImageOperationAborted(signal);
                    return {image, lines: readingLines, ...(retryWhenSegmentationReady ? {retryWhenSegmentationReady: true as const} : {})};
                } finally { discardImageMatteProposal(proposal); }
            }
            // 全文布局先全部通过才擦除；保护点不可写也不可当作已知背景，无法完整修补时撤回。
            sourceUnchanged = false;
            const activeClamps = maskClamps.size ? maskClamps : undefined;
            const pixels = activeClamps ? inpaintTextRegions(sourcePixels.data, canvas.width, canvas.height, translatedLines, true, protection, activeClamps)
                : protection ? inpaintTextRegions(sourcePixels.data, canvas.width, canvas.height, translatedLines, true, protection)
                : inpaintTextRegions(sourcePixels.data, canvas.width, canvas.height, translatedLines, true);
            await checkImageCancellation(signal);
            const extraDirty = consumeInpaintExtraDirtyRects(pixels);
            const dirtyRects = [...getInpaintDirtyRects(translatedLines, canvas.width, canvas.height, activeClamps), ...extraDirty];
            const dirtyArea = dirtyRects.reduce((sum, box) => sum + (box.x1 - box.x0) * (box.y1 - box.y0), 0);
            if (dirtyRects.length && dirtyArea < canvas.width * canvas.height * .5) {
                for (const box of dirtyRects) context.putImageData(sourcePixels, 0, 0, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0);
            } else {
                context.putImageData(sourcePixels, 0, 0);
            }

            const background = protection ? undefined : {pixels, width: canvas.width, height: canvas.height, remaining: 8192};
            for (const line of translatedLines) {
                throwIfImageOperationAborted(signal);
                const plan = drawing.get(line)!, bounds = plan.bounds;
                const color = plan.background ?? getImageTextBackgroundColor(pixels, canvas.width, canvas.height, line.bbox);
                const extraArgs: [preferredLineHeight?: number, vertical?: boolean] = line.vertical
                    ? [plan.preferredLineHeight, true]
                    : plan.preferredLineHeight !== undefined ? [plan.preferredLineHeight] : [];
                drawTranslatedImageText(context, line.text, bounds.x0, bounds.y0, bounds.x1 - bounds.x0, bounds.y1 - bounds.y0,
                    color, fontStyles.get(line)!.fontSize, plan.alignment, plan.prepared, plan.foreground, plan.outline, plan.sourceInkBounds, plan.orientation,
                    plan.background ? undefined : background,
                    ...extraArgs);
            }
            await checkImageCancellation(signal);
            const image = await encodeImageCanvas(canvas, signal);
            throwIfImageOperationAborted(signal);
            return {image, lines: readingLines};
        } catch (error) {
            if (!(error instanceof MangaAlphaProtectionLimitError) && !(error instanceof ImageAlphaProtectionUnavailableError)) throw error;
            if (sourceUnchanged && error instanceof ImageAlphaProtectionUnavailableError && support && isSingleFrameImageData(source.currentSrc || source.src)) {
                if (targetLanguage) canvas.lang = targetLanguage;
                const selectedOriginals = new Set(candidates.filter(candidate => !skipped.has(candidate.index)).map(candidate => candidate.original));
                const rescued = await renderImageMatteRescue(context, canvas, sourcePixels, translatedLines, lines.filter(line => !selectedOriginals.has(line)), readingLines, support, signal);
                if (rescued) return rescued;
            }
            await checkImageCancellation(signal);
            return imageAlphaUnchanged(readingLines);
        }
    } finally {
        canvas.width = 0;
        canvas.height = 0;
    }
}

export async function translateImageInOffscreen(
    image: string,
    sourceLanguage: string,
    title: string,
    signal?: AbortSignal,
    requestId?: string,
    manga = false,
    _ocrEngine: 'tesseract' | 'paddle' = 'paddle',
    mangaViewport?: ImageViewport,
    inferenceBackend?: 'auto' | 'cpu',
): Promise<OffscreenImageTranslationResult> {
    if (inferenceBackend !== undefined) mangaInferenceClient.setBackend(inferenceBackend);
    // 提前验证输出预算，避免巨大输入完成 OCR 和付费翻译后才在生成译图时失败。
    const source = await loadImage(image, signal);
    try {
        throwIfImageOperationAborted(signal);
        const width = source.naturalWidth || source.width, height = source.naturalHeight || source.height;
        const recognized = await mangaOcrRuntime.recognize(
            image, sourceLanguage, width, height, signal,
            (stage, percent) => { if (!signal?.aborted) reportProgress(requestId, stage, percent); },
            source, manga ? 'manga' : 'image',
        );
        throwIfImageOperationAborted(signal);
        const guards: ImageTextRegion[] = [], guardKeys = new Set<string>();
        const detectionSupport = manga ? undefined : getImageDetectionEvidence(recognized, image, width, height);
        const eligible = recognized.filter(line => {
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
        const readable: ImageTextRegion[] = manga ? eligible
            : groupImageParagraphs(
                eligible.map(line => numericProtection(line.text) ? {...line, sourceBoxes: [line.bbox]} : line),
                getImageParagraphGapEvidence(recognized, image, width, height),
            );
        if (readable.length === 0) {
            if (manga) return {image, lines: []};
            if (recognized.length === 0) return {image: '', imageUnchanged: true, lines: []};
            throw new Error('没有识别到图片文字');
        }
        const placementBounds = manga ? mangaPlacementBounds(mangaViewport, width, height) : undefined;
        const scopedReadable = placementBounds
            ? readable.filter(line => !isRegionOutsideViewport(line, placementBounds))
            : readable;
        const lines: ImageTextRegion[] = [...scopedReadable, ...guards];
        const translatable = lines.map((line, index) => ({line, index})).filter(({line}) => !line.guardOnly && !numericProtection(line.text));
        const translations = lines.map(line => line.text);
        const failedLineIndexes = new Set<number>();
        let targetLanguage: string | undefined;
        let unchangedReason: OffscreenImageTranslationResult['unchangedReason'];
        let preloaded: PreloadedImagePrep | undefined;
        let preloadFailure: {error: unknown} | undefined;
        try {
            if (translatable.length) {
                reportProgress(requestId, 'translating');
                const labels = manga ? undefined : getAlignedImageLabelSlots(translatable);
                if (manga) void mangaInpaintingRuntime.prewarm(signal);
                let preloadTimer: ReturnType<typeof setTimeout> | undefined;
                try {
                    const translationPromise = translateImageTextsInExtension(translatable.map(({line}) => line.text), title, requestId, signal, labels);
                    if (!manga) {
                        preloadTimer = setTimeout(() => {
                            preloadTimer = undefined;
                            try {
                                preloaded = preloadImageSourcePrep(source, width, height, translatable.map(({line}) => line));
                            } catch (error) {
                                preloadFailure = {error};
                            }
                        }, 0);
                    }
                    const result = await translationPromise;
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
                    if (preloadTimer !== undefined) clearTimeout(preloadTimer);
                }
            }
            throwIfImageOperationAborted(signal);
            reportProgress(requestId, manga ? 'cleaning' : 'rendering');
            return await prepareTranslatedImage(
                source, lines, translations, signal, manga, requestId, detectionSupport,
                manga ? image : undefined, placementBounds, targetLanguage, unchangedReason, preloaded, preloadFailure,
                failedLineIndexes.size ? failedLineIndexes : undefined,
            );
        } finally {
            if (preloaded) {
                preloaded.canvas.width = 0;
                preloaded.canvas.height = 0;
            }
        }
    } finally {
        source.src = '';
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
