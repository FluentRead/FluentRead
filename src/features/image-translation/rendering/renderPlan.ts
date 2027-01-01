/**
 * @file src/features/image-translation/rendering/renderPlan.ts
 * 文件职责：将单遍版面 IR 与背景修补分类结果编译为轻量化、可序列化的 ImageRenderPlan，并提供按需整图合成绘制入口。
 * 主要内容：纯色与高亮区域仅产出矢量填充描述符实现零像素字节传输；仅对纹理区域按有限并发裁剪编码无损 PNG 脏矩形补丁；调用整页字号与字重协调、单行全大写标题垂直余量扩张、背景感知平滑字色与描边抑制、字体族匹配及带最小可读字号下限的快速割线排版生成结构化文本块，并保留 sourceText 供双语悬停与复制；synthesizeCompositeCanvas 按矢量擦除、高亮保留、纹理补丁顺序合成并委托 drawRenderTextBlocks 绘制文本。
 * 模块边界：协调 harmonization、typography、typographyCore、textBlockDraw 与 imageIo 模块，兼容 sceneIr 的 ImageRenderPlan 契约；不直接操作宿主页 DOM、不调用翻译接口或管理扩展消息。
 */
import type {
    HighlightEraseSpan,
    ImageBox,
    ImageRenderPlan,
    LayoutParagraph,
    PageLayoutIR,
    RenderTextBlock,
    TexturePatchDescriptor,
    VectorEraseRect,
} from '../core/sceneIr';
import {
    ARTICLE_BODY_LEADING_DEFAULT,
    formatRgbColor,
    getRgbRelativeLuminance,
    harmonizeParagraphFontSizes,
    harmonizeParagraphFontWeights,
    harmonizeRenderedBodyTypography,
    resolveComfortableLineHeight,
    resolveImageFontFamily,
    selectContrastingTextColor,
    shouldDrawBackgroundStroke,
    type HarmonizationCandidate,
    type RegionBackgroundKind,
} from './harmonization';
import {encodeDirtyRectPatchPng, type ImageIoPorts, type ImageSourceLike} from './imageIo';
import {drawRenderTextBlocks} from './textBlockDraw';
import {computeTextBlockLayout, createTokenRefMeasureCache, normalizeCjkLatinOpticalSpacing, type MeasureTelemetry, type TokenRefMeasureCache} from './typography';
import {MIN_LEGIBLE_FONT_SIZE} from './typographyCore';

const PATCH_ENCODE_CONCURRENCY = 4;

export interface HybridRenderTextBlock extends RenderTextBlock {
    readonly sourceText?: string;
    readonly drawStroke: boolean;
    readonly lines?: readonly string[];
    readonly fontFamily?: string;
    readonly strokeWidth?: number;
}

export interface HybridImageRenderPlan extends Omit<ImageRenderPlan, 'textBlocks'> {
    readonly textBlocks: readonly HybridRenderTextBlock[];
}

export interface RepairClassification {
    readonly vectorEraseRects?: readonly VectorEraseRect[];
    readonly highlightEraseSpans?: readonly HighlightEraseSpan[];
    readonly texturedBoxes?: readonly ImageBox[];
    readonly paragraphBackgroundKinds?: Readonly<Record<number, RegionBackgroundKind>>;
}

export interface BuildRenderPlanInput {
    readonly layout: PageLayoutIR;
    readonly repair: RepairClassification;
    readonly translations: readonly string[] | Readonly<Record<number, string>>;
    readonly repairedSource?: ImageSourceLike;
    readonly measureCtx?: CanvasRenderingContext2D;
    readonly ioPorts?: ImageIoPorts;
    readonly telemetry?: MeasureTelemetry;
}

function boxesIntersect(a: ImageBox, b: ImageBox): boolean {
    return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

function resolveTranslation(
    translations: BuildRenderPlanInput['translations'],
    paragraph: LayoutParagraph,
    index: number,
): string {
    const raw = Array.isArray(translations)
        ? translations[index]
        : (translations as Readonly<Record<number, string>>)[paragraph.id];
    return typeof raw === 'string' ? normalizeCjkLatinOpticalSpacing(raw.trim()) : '';
}

function isSingleLineAllCaps(text: string, rowCount: number): boolean {
    if (rowCount !== 1) return false;
    let upper = 0;
    for (const ch of text) {
        if (ch >= 'a' && ch <= 'z') return false;
        if (ch >= 'A' && ch <= 'Z') upper += 1;
    }
    return upper >= 2;
}

function expandAllCapsVerticalBox(
    paragraph: LayoutParagraph,
    allParagraphs: readonly LayoutParagraph[],
    pageHeight: number,
    backgroundKind: RegionBackgroundKind,
    rowCount: number,
): ImageBox {
    if (backgroundKind !== 'solid' || !isSingleLineAllCaps(paragraph.text, rowCount)) {
        return paragraph.bbox;
    }
    const base = paragraph.bbox;
    const baseH = Math.max(1, base.y1 - base.y0);
    const capH = paragraph.capHeight > 0 ? paragraph.capHeight : baseH;
    const pad = Math.round(capH * 0.18);
    if (pad <= 0 || baseH >= capH + pad * 2) return base;
    let y0 = Math.max(0, base.y0 - pad);
    let y1 = Math.min(pageHeight, base.y1 + pad);
    for (const other of allParagraphs) {
        if (other.id === paragraph.id) continue;
        if (other.bbox.x1 <= base.x0 || other.bbox.x0 >= base.x1) continue;
        if (other.bbox.y1 <= base.y0) y0 = Math.max(y0, other.bbox.y1 + 1);
        else if (other.bbox.y0 >= base.y1) y1 = Math.min(y1, other.bbox.y0 - 1);
    }
    return y0 === base.y0 && y1 === base.y1
        ? base
        : {x0: base.x0, y0: Math.min(y0, base.y0), x1: base.x1, y1: Math.max(y1, base.y1)};
}

function colorsMatchFlat(a: readonly [number, number, number], b: readonly [number, number, number]): boolean {
    return Math.abs(a[0] - b[0]) <= 4 && Math.abs(a[1] - b[1]) <= 4 && Math.abs(a[2] - b[2]) <= 4;
}

/** 仅在已验证平坦的同色矢量擦除矩形与邻近段落安全间隙内扩充过小字号文本框。 */
function expandBoxWithinFlatMargin(
    base: ImageBox,
    paragraphId: number,
    primaryBg: readonly [number, number, number],
    allParagraphs: readonly LayoutParagraph[],
    vectorErases: readonly VectorEraseRect[],
    pageWidth: number,
    pageHeight: number,
): ImageBox {
    const flatRect = vectorErases.find(rect =>
        colorsMatchFlat(rect.fill, primaryBg)
        && rect.x <= base.x0 + 1
        && rect.y <= base.y0 + 1
        && rect.x + rect.width >= base.x1 - 1
        && rect.y + rect.height >= base.y1 - 1,
    );
    if (!flatRect) return base;
    let x0 = Math.min(base.x0, Math.max(0, flatRect.x));
    let y0 = Math.min(base.y0, Math.max(0, flatRect.y));
    let x1 = Math.max(base.x1, Math.min(pageWidth, flatRect.x + flatRect.width));
    let y1 = Math.max(base.y1, Math.min(pageHeight, flatRect.y + flatRect.height));
    for (const other of allParagraphs) {
        if (other.id === paragraphId) continue;
        if (other.bbox.x1 > base.x0 && other.bbox.x0 < base.x1) {
            if (other.bbox.y1 <= base.y0) y0 = Math.max(y0, Math.min(base.y0, other.bbox.y1 + 1));
            else if (other.bbox.y0 >= base.y1) y1 = Math.min(y1, Math.max(base.y1, other.bbox.y0 - 1));
        }
    }
    for (const other of allParagraphs) {
        if (other.id === paragraphId) continue;
        if (other.bbox.y1 > y0 && other.bbox.y0 < y1) {
            if (other.bbox.x1 <= base.x0) x0 = Math.max(x0, Math.min(base.x0, other.bbox.x1 + 1));
            else if (other.bbox.x0 >= base.x1) x1 = Math.min(x1, Math.max(base.x1, other.bbox.x0 - 1));
        }
    }
    return x0 === base.x0 && y0 === base.y0 && x1 === base.x1 && y1 === base.y1
        ? base
        : {x0, y0, x1, y1};
}

function estimateInitialFontSize(paragraph: LayoutParagraph, bbox: ImageBox): number {
    const boxHeight = Math.max(1, bbox.y1 - bbox.y0);
    const rowCount = Math.max(1, paragraph.sourceBoxes.length);
    const raw = paragraph.baselinePitch > 0
        ? paragraph.baselinePitch / 1.24
        : paragraph.capHeight > 0
            ? paragraph.capHeight / 0.72
            : paragraph.xHeight > 0
                ? paragraph.xHeight / 0.52
                : boxHeight / rowCount;
    return Math.max(MIN_LEGIBLE_FONT_SIZE, Math.min(boxHeight * 1.15, raw));
}

async function encodeTexturePatches(
    texturedBoxes: readonly ImageBox[],
    repairedSource: ImageSourceLike,
    ioPorts?: ImageIoPorts,
): Promise<TexturePatchDescriptor[]> {
    const results = new Array<TexturePatchDescriptor>(texturedBoxes.length);
    let nextIndex = 0;
    let failed = false;
    const workerCount = Math.min(PATCH_ENCODE_CONCURRENCY, texturedBoxes.length);
    const workers = Array.from({length: workerCount}, async () => {
        while (!failed && nextIndex < texturedBoxes.length) {
            const current = nextIndex;
            nextIndex += 1;
            try {
                results[current] = await encodeDirtyRectPatchPng(repairedSource, texturedBoxes[current], ioPorts);
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    });
    await Promise.all(workers);
    return results;
}

function classifyParagraphBackground(
    paragraph: LayoutParagraph,
    repair: RepairClassification,
    texturedBoxes: readonly ImageBox[],
    highlightErases: readonly HighlightEraseSpan[],
): RegionBackgroundKind {
    const explicit = repair.paragraphBackgroundKinds?.[paragraph.id];
    if (explicit) return explicit;
    if (texturedBoxes.some(box => boxesIntersect(paragraph.bbox, box))) return 'textured';
    const hitsHighlight = highlightErases.some(span =>
        boxesIntersect(paragraph.bbox, {
            x0: span.x,
            y0: span.y,
            x1: span.x + span.width,
            y1: span.y + span.height,
        }),
    );
    if (hitsHighlight || paragraph.secondaryBg) return 'highlight-segments';
    return 'solid';
}

function computeBadgeInteriorBox(containerBox: ImageBox): ImageBox {
    const pillW = Math.max(1, containerBox.x1 - containerBox.x0);
    const pillH = Math.max(1, containerBox.y1 - containerBox.y0);
    const padX = Math.min(Math.floor((pillW - 1) * 0.5), Math.max(4, Math.round(pillH * 0.25)));
    const padY = Math.min(Math.floor((pillH - 1) * 0.5), 2);
    return {
        x0: containerBox.x0 + padX,
        y0: containerBox.y0 + padY,
        x1: containerBox.x1 - padX,
        y1: containerBox.y1 - padY,
    };
}

function clampVectorErasesToBadges(
    erases: VectorEraseRect[],
    paragraphs: readonly LayoutParagraph[],
): VectorEraseRect[] {
    const badges = paragraphs.filter(p => p.isBadgeContainer && p.containerBox);
    if (badges.length === 0) return erases;
    return erases.map(rect => {
        let {x, y} = rect;
        let x1 = x + rect.width;
        let y1 = y + rect.height;
        for (const badge of badges) {
            const cb = badge.containerBox!;
            if (!colorsMatchFlat(rect.fill, badge.primaryBg)) continue;
            if (x < cb.x1 && x1 > cb.x0 && y < cb.y1 && y1 > cb.y0) {
                x = Math.max(x, cb.x0);
                y = Math.max(y, cb.y0);
                x1 = Math.min(x1, cb.x1);
                y1 = Math.min(y1, cb.y1);
            }
        }
        return {x, y, width: Math.max(0, x1 - x), height: Math.max(0, y1 - y), fill: rect.fill};
    });
}

function paragraphObstacleBox(para: LayoutParagraph): ImageBox {
    return para.containerBox ?? para.bbox;
}

/** 在单行正文/行内续写的平坦纯色间隙内对称扩展垂直高度，避免单行译文被压缩成极小字号。 */
function expandBodySingleLineVerticalBox(
    base: ImageBox,
    paragraphId: number,
    backgroundKind: RegionBackgroundKind,
    rowCount: number,
    targetLineHeight: number,
    allParagraphs: readonly LayoutParagraph[],
    highlightErases: readonly HighlightEraseSpan[],
    texturedBoxes: readonly ImageBox[],
    pageHeight: number,
): ImageBox {
    if (backgroundKind !== 'solid' || rowCount !== 1) return base;
    const baseH = Math.max(1, base.y1 - base.y0);
    const targetH = Math.max(baseH, Math.ceil(targetLineHeight));
    if (targetH <= baseH) return base;
    const extra = targetH - baseH;
    let y0 = Math.max(0, base.y0 - Math.floor(extra / 2));
    let y1 = Math.min(pageHeight, base.y1 + Math.ceil(extra / 2));

    const clampAgainst = (obs: ImageBox): void => {
        if (obs.x1 <= base.x0 - 2 || obs.x0 >= base.x1 + 2) return;
        if (obs.y1 <= base.y0) y0 = Math.max(y0, Math.min(base.y0, obs.y1 + 2));
        else if (obs.y0 >= base.y1) y1 = Math.min(y1, Math.max(base.y1, obs.y0 - 2));
    };
    for (const other of allParagraphs) {
        if (other.id !== paragraphId) clampAgainst(paragraphObstacleBox(other));
    }
    for (const span of highlightErases) {
        clampAgainst({x0: span.x, y0: span.y, x1: span.x + span.width, y1: span.y + span.height});
    }
    for (const tex of texturedBoxes) clampAgainst(tex);
    return y0 === base.y0 && y1 === base.y1 ? base : {x0: base.x0, y0, x1: base.x1, y1};
}

interface ArticleColumnContext {
    readonly paragraphObstacles: readonly {readonly id: number; readonly box: ImageBox}[];
    readonly extraObstacles: readonly ImageBox[];
    readonly firstBodyY: number;
}

/** 将文章正文段落左边缘对齐到规范阅读列左界，并允许行内续写段向右安全延伸至列右界。 */
function alignArticleColumnBox(
    base: ImageBox,
    paragraph: LayoutParagraph,
    layout: PageLayoutIR,
    articleContext: ArticleColumnContext | undefined,
): ImageBox {
    const article = layout.articleLayout;
    if (!article?.isArticle || !articleContext) return base;
    let {x0, x1} = base;
    const {paragraphObstacles, extraObstacles, firstBodyY} = articleContext;
    if (paragraph.semanticRole === 'body' && !paragraph.hasLeftInlineSibling && Math.abs(x0 - article.columnLeftX) <= 6) {
        const targetX0 = Math.max(0, article.columnLeftX);
        const isBlockedBy = (obs: ImageBox): boolean =>
            obs.y1 > base.y0 && obs.y0 < base.y1 && obs.x1 > targetX0 - 2 && obs.x0 < x0;
        const blocked = targetX0 < x0 && (
            paragraphObstacles.some(obs => obs.id !== paragraph.id && isBlockedBy(obs.box))
            || extraObstacles.some(isBlockedBy)
        );
        if (!blocked) x0 = targetX0;
    } else if (paragraph.semanticRole === 'inline-continuation' && base.y0 >= firstBodyY && x1 < article.columnRightX) {
        let safeX1 = Math.min(layout.width, article.columnRightX);
        const clampRight = (obs: ImageBox): void => {
            if (obs.y1 > base.y0 && obs.y0 < base.y1 && obs.x0 >= x1) {
                safeX1 = Math.min(safeX1, Math.max(x1, obs.x0 - 2));
            }
        };
        for (const obs of paragraphObstacles) {
            if (obs.id !== paragraph.id) clampRight(obs.box);
        }
        for (const obs of extraObstacles) clampRight(obs);
        x1 = safeX1;
    }
    return x0 === base.x0 && x1 === base.x1 ? base : {x0, y0: base.y0, x1, y1: base.y1};
}

function isLightCssColor(color: string): boolean {
    if (color === '#ffffff') return true;
    const match = /^rgb\((\d+),(\d+),(\d+)\)$/u.exec(color);
    if (!match) return false;
    return getRgbRelativeLuminance([Number(match[1]), Number(match[2]), Number(match[3])]) > 0.45;
}

/** 将 PageLayoutIR、修补分类和译文编译为可序列化的混合渲染计划。 */
export async function buildImageRenderPlan(
    input: BuildRenderPlanInput,
): Promise<HybridImageRenderPlan> {
    const {layout, repair, translations, repairedSource, measureCtx, ioPorts, telemetry} = input;
    const vectorErases: VectorEraseRect[] = clampVectorErasesToBadges([...(repair.vectorEraseRects ?? [])], layout.paragraphs);
    const highlightErases: HighlightEraseSpan[] = [...(repair.highlightEraseSpans ?? [])];
    const texturedBoxes: readonly ImageBox[] = repair.texturedBoxes ?? [];

    const texturePatches: TexturePatchDescriptor[] = texturedBoxes.length > 0 && repairedSource
        ? await encodeTexturePatches(texturedBoxes, repairedSource, ioPorts)
        : [];

    const activeEntries: Array<{
        paragraph: LayoutParagraph;
        effectiveBox: ImageBox;
        translated: string;
        backgroundKind: RegionBackgroundKind;
        isBodyText: boolean;
        rowCount: number;
    }> = [];
    const candidates: HarmonizationCandidate[] = [];

    const articleContext: ArticleColumnContext | undefined = layout.articleLayout?.isArticle
        ? (() => {
            let firstBodyY = Infinity;
            const paragraphObstacles = layout.paragraphs.map(p => {
                if (p.semanticRole === 'body' && p.bbox.y0 < firstBodyY) firstBodyY = p.bbox.y0;
                return {id: p.id, box: paragraphObstacleBox(p)};
            });
            const extraObstacles: ImageBox[] = [
                ...highlightErases.map(span => ({x0: span.x, y0: span.y, x1: span.x + span.width, y1: span.y + span.height})),
                ...texturedBoxes,
            ];
            return {paragraphObstacles, extraObstacles, firstBodyY};
        })()
        : undefined;

    for (let index = 0; index < layout.paragraphs.length; index += 1) {
        const paragraph = layout.paragraphs[index];
        if (paragraph.preserveSource || paragraph.isLogoOrIcon) continue;
        const translated = resolveTranslation(translations, paragraph, index);
        if (!translated) continue;
        const rowCount = Math.max(1, paragraph.sourceBoxes.length);
        const isBadge = Boolean(paragraph.isBadgeContainer && paragraph.containerBox);
        const isArticleBodyRole = Boolean(
            layout.articleLayout?.isArticle
            && (paragraph.semanticRole === 'body' || paragraph.semanticRole === 'inline-continuation'),
        );
        const isBodyText = !isBadge && (isArticleBodyRole || rowCount >= 2 || translated.length >= 24);
        const backgroundKind = classifyParagraphBackground(paragraph, repair, texturedBoxes, highlightErases);
        const baseBox = isBadge
            ? computeBadgeInteriorBox(paragraph.containerBox!)
            : expandAllCapsVerticalBox(paragraph, layout.paragraphs, layout.height, backgroundKind, rowCount);
        const columnBox = isBadge
            ? baseBox
            : alignArticleColumnBox(baseBox, paragraph, layout, articleContext);
        const articleBodyPitch = layout.articleLayout?.isArticle ? layout.articleLayout.bodyBaselinePitch : 0;
        const estimatedBase = isArticleBodyRole && rowCount === 1 && paragraph.baselinePitch <= 0 && articleBodyPitch > 0
            ? Math.max(MIN_LEGIBLE_FONT_SIZE, articleBodyPitch / 1.24)
            : estimateInitialFontSize(paragraph, columnBox);
        const effectiveBox = isArticleBodyRole && rowCount === 1
            ? expandBodySingleLineVerticalBox(
                columnBox,
                paragraph.id,
                backgroundKind,
                rowCount,
                articleBodyPitch > 0 ? articleBodyPitch : estimatedBase * ARTICLE_BODY_LEADING_DEFAULT,
                layout.paragraphs,
                highlightErases,
                texturedBoxes,
                layout.height,
            )
            : columnBox;
        activeEntries.push({paragraph, effectiveBox, translated, backgroundKind, isBodyText, rowCount});
        candidates.push({
            id: paragraph.id,
            bbox: effectiveBox,
            columnId: paragraph.columnId,
            rowCount,
            xHeight: paragraph.xHeight,
            capHeight: paragraph.capHeight,
            baselinePitch: paragraph.baselinePitch > 0 ? paragraph.baselinePitch : undefined,
            fontStyle: paragraph.fontStyle,
            fontWeight: paragraph.fontWeight,
            estimatedFontSize: isArticleBodyRole && rowCount === 1 && paragraph.baselinePitch <= 0 && articleBodyPitch > 0
                ? Math.max(MIN_LEGIBLE_FONT_SIZE, Math.min((effectiveBox.y1 - effectiveBox.y0) * 1.15, articleBodyPitch / 1.24))
                : estimateInitialFontSize(paragraph, effectiveBox),
            isHeading: isBadge || (paragraph.fontWeight >= 600 && !isBodyText),
        });
    }

    const harmonizedSizes = harmonizeParagraphFontSizes(candidates);
    const harmonizedWeights = harmonizeParagraphFontWeights(candidates);

    interface LaidOutEntry {
        readonly paragraph: LayoutParagraph;
        readonly translated: string;
        readonly backgroundKind: RegionBackgroundKind;
        readonly isBodyText: boolean;
        readonly rowCount: number;
        readonly align: LayoutParagraph['align'];
        readonly fontFamily: string;
        readonly fontWeight: LayoutParagraph['fontWeight'];
        readonly sourceLinePitch?: number;
        readonly measureCache: ReturnType<typeof createTokenRefMeasureCache>;
        renderBox: ImageBox;
        fontSize: number;
        lineHeight: number;
        lines?: readonly string[];
    }

    const laidOutEntries: LaidOutEntry[] = [];
    const pageMeasureCaches = new Map<string, TokenRefMeasureCache>();
    for (const entry of activeEntries) {
        const {paragraph, effectiveBox, translated, backgroundKind, isBodyText, rowCount} = entry;
        const align: LayoutParagraph['align'] = paragraph.isBadgeContainer ? 'center' : paragraph.align;
        const fontFamily = resolveImageFontFamily(paragraph.fontStyle);
        const maxFontSize = harmonizedSizes.get(paragraph.id)!;
        const fontWeight = harmonizedWeights.get(paragraph.id)!;
        const sourceLinePitch = paragraph.baselinePitch > 0 ? paragraph.baselinePitch : undefined;
        const boxWidth = Math.max(1, effectiveBox.x1 - effectiveBox.x0);
        const boxHeight = Math.max(1, effectiveBox.y1 - effectiveBox.y0);
        const balanceLines = !isBodyText || align === 'center';

        let fontSize = maxFontSize;
        let lineHeight = resolveComfortableLineHeight({
            fontSize,
            lineCount: rowCount,
            boxHeight,
            isBodyText,
            sourceLinePitch,
        });
        let lines: readonly string[] | undefined;

        let renderBox = effectiveBox;
        const cacheKey = `${fontWeight}\0${fontFamily}`;
        let measureCache = pageMeasureCaches.get(cacheKey);
        if (!measureCache) {
            measureCache = createTokenRefMeasureCache();
            pageMeasureCaches.set(cacheKey, measureCache);
        }
        if (measureCtx) {
            let laidOut = computeTextBlockLayout(measureCtx, {
                text: translated,
                width: boxWidth,
                height: boxHeight,
                maxFontSize,
                fontFamily,
                fontWeight,
                align,
                balanceLines,
                isBodyText,
                sourceLinePitch,
                telemetry,
                measureCache,
            });
            if (backgroundKind === 'solid' && laidOut.fontSize > 0 && laidOut.fontSize < MIN_LEGIBLE_FONT_SIZE) {
                const expandedBox = expandBoxWithinFlatMargin(
                    effectiveBox,
                    paragraph.id,
                    paragraph.primaryBg,
                    layout.paragraphs,
                    vectorErases,
                    layout.width,
                    layout.height,
                );
                if (expandedBox !== effectiveBox) {
                    const expandedLayout = computeTextBlockLayout(measureCtx, {
                        text: translated,
                        width: Math.max(1, expandedBox.x1 - expandedBox.x0),
                        height: Math.max(1, expandedBox.y1 - expandedBox.y0),
                        maxFontSize,
                        fontFamily,
                        fontWeight,
                        align,
                        balanceLines,
                        isBodyText,
                        sourceLinePitch,
                        telemetry,
                        measureCache,
                    });
                    if (expandedLayout.fontSize > laidOut.fontSize) {
                        renderBox = expandedBox;
                        laidOut = expandedLayout;
                    }
                }
            }
            fontSize = laidOut.fontSize;
            lineHeight = laidOut.lineHeight;
            lines = laidOut.lines;
        }

        laidOutEntries.push({
            paragraph,
            translated,
            backgroundKind,
            isBodyText,
            rowCount,
            align,
            fontFamily,
            fontWeight,
            sourceLinePitch,
            measureCache,
            renderBox,
            fontSize,
            lineHeight,
            lines,
        });
    }

    // Pass 2: 对文章正文兄弟组（含单行导语和行内续写）统一最终字号、行高和相近墨迹色。
    const articleBodyGroup = layout.articleLayout?.isArticle
        ? laidOutEntries.filter(item =>
            item.paragraph.semanticRole === 'body' || item.paragraph.semanticRole === 'inline-continuation',
        )
        : [];
    const harmonizedBody = articleBodyGroup.length >= 2
        ? harmonizeRenderedBodyTypography(
            articleBodyGroup.map(item => ({
                id: item.paragraph.id,
                fontSize: item.fontSize,
                lineHeight: item.lineHeight,
                inkColor: item.paragraph.inkColor,
                rowCount: item.rowCount,
                lineCount: item.lines?.length ?? item.rowCount,
                boxHeight: Math.max(1, item.renderBox.y1 - item.renderBox.y0),
            })),
            MIN_LEGIBLE_FONT_SIZE,
        )
        : undefined;
    const harmonizedBodyIds = new Set(harmonizedBody ? articleBodyGroup.map(item => item.paragraph.id) : []);

    if (measureCtx && harmonizedBody) {
        for (const item of articleBodyGroup) {
            const needsRelayout = Math.abs(item.fontSize - harmonizedBody.fontSize) > 0.75
                || Math.abs(item.lineHeight - harmonizedBody.lineHeight) > 0.75;
            if (!needsRelayout) continue;
            // 允许已扩高但 Pass-1 受 capHeight 估算限制的单行正文与行内续写增长至统一正文字号。
            const relaid = computeTextBlockLayout(measureCtx, {
                text: item.translated,
                width: Math.max(1, item.renderBox.x1 - item.renderBox.x0),
                height: Math.max(1, item.renderBox.y1 - item.renderBox.y0),
                maxFontSize: harmonizedBody.fontSize,
                fontFamily: item.fontFamily,
                fontWeight: item.fontWeight,
                align: item.align,
                balanceLines: item.align === 'center',
                isBodyText: true,
                sourceLinePitch: harmonizedBody.lineHeight,
                telemetry,
                measureCache: item.measureCache,
            });
            item.fontSize = relaid.fontSize;
            item.lineHeight = relaid.lineHeight;
            item.lines = relaid.lines;
        }
    }

    const textBlocks: HybridRenderTextBlock[] = [];
    for (const item of laidOutEntries) {
        const {paragraph, translated, backgroundKind, rowCount, align, fontFamily, fontWeight, renderBox, fontSize, lineHeight, lines} = item;
        const effectiveInk = harmonizedBody?.inkColor && harmonizedBodyIds.has(paragraph.id)
            ? harmonizedBody.inkColor
            : paragraph.inkColor;
        const color = selectContrastingTextColor(paragraph.primaryBg, effectiveInk, paragraph.secondaryBg);
        const drawStroke = shouldDrawBackgroundStroke({
            backgroundKind,
            inkRgb: effectiveInk,
            backgroundRgb: paragraph.primaryBg,
            secondaryBackgroundRgb: paragraph.secondaryBg,
        });
        const strokeColor = drawStroke ? (isLightCssColor(color) ? '#111827' : '#ffffff') : undefined;
        const isTopAnchored = Boolean(
            layout.articleLayout?.isArticle
            && paragraph.semanticRole === 'body'
            && (rowCount >= 2 || (lines !== undefined && lines.length >= 2)),
        );
        const verticalAlign: 'top' | 'middle' = isTopAnchored ? 'top' : 'middle';
        const boxH = Math.max(1, renderBox.y1 - renderBox.y0);
        // 顶对齐多行正文与高亮保留多行段按框高夹紧行高，确保末行句号与下伸部始终落在裁切框内。
        const finalLineHeight = (isTopAnchored || backgroundKind === 'highlight-segments')
            && lines
            && lines.length >= 2
            && lineHeight * lines.length > boxH
            ? boxH / lines.length
            : lineHeight;

        textBlocks.push({
            id: paragraph.id,
            text: translated,
            sourceText: paragraph.text,
            bbox: renderBox,
            align,
            verticalAlign,
            fontSize,
            lineHeight: finalLineHeight,
            fontWeight,
            fontStyle: paragraph.fontStyle,
            fontFamily,
            color,
            backgroundColor: formatRgbColor(paragraph.primaryBg),
            drawStroke,
            ...(strokeColor ? {strokeColor} : {}),
            ...(lines ? {lines} : {}),
            ...(backgroundKind === 'highlight-segments' ? {preserveHighlight: true} : {}),
        });
    }

    return {
        width: layout.width,
        height: layout.height,
        isOpaquePage: layout.isOpaquePage,
        mode: texturePatches.length === 0 ? 'vector-overlay' : 'dirty-patches',
        vectorErases,
        highlightErases,
        texturePatches,
        textBlocks,
    };
}

/** 按原图、矢量擦除、高亮保留、纹理补丁与条件描边文本的顺序合成单张导出画布。 */
export function synthesizeCompositeCanvas(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    width: number,
    height: number,
    source: ImageSourceLike,
    plan: HybridImageRenderPlan | ImageRenderPlan,
    patchBitmaps: readonly ImageSourceLike[] = [],
): void {
    ctx.save();
    try {
        ctx.drawImage(source as CanvasImageSource, 0, 0, width, height);

        for (const rect of plan.vectorErases) {
            ctx.fillStyle = formatRgbColor(rect.fill);
            ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
        }

        for (const span of plan.highlightErases) {
            ctx.fillStyle = formatRgbColor(span.highlight);
            ctx.fillRect(span.x, span.y, span.width, span.height);
        }

        for (let index = 0; index < plan.texturePatches.length; index += 1) {
            const bitmap = patchBitmaps[index];
            if (!bitmap) continue;
            const patch = plan.texturePatches[index];
            ctx.drawImage(bitmap as CanvasImageSource, patch.x, patch.y, patch.width, patch.height);
        }

        drawRenderTextBlocks(ctx, plan.textBlocks);
    } finally {
        ctx.restore();
    }
}
