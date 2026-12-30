/**
 * @file src/features/image-translation/rendering/harmonization.ts
 * 文件职责：为图片翻译新版统一渲染引擎提供字号与字重协调、舒适行距计算、字体族风格映射以及基于局部背景对比度的平滑字色调整与描边抑制策略。
 * 主要内容：实现涵盖少于四行段落的整页与同级段落字号上限与字重多数票协调，消除短段落字号跳变与偶数列过粗现象；按正文舒适度与垂直预算计算 1.28–1.35 倍行距并在空间受限时平滑降至紧凑下限；将 sans、serif、mono 风格映射为含中英回退与罕见汉字包的字体栈；提供 sRGB 亮度、对比度与针对主/次背景平滑提亮或压暗字色的策略，仅在纹理或低对比度背景启用描边以消除高亮带白边光晕。
 * 模块边界：纯无状态排版策略与颜色度量模块，仅通过 import type 依赖 sceneIr 类型定义；不操作 DOM 或 Canvas，不请求网络或读取用户配置。
 */
import type {ImageBox, ImageFontStyle, ImageFontWeight, ImageRgb} from '../core/sceneIr';

const RARE_IDEOGRAPH_FONT = 'FluentRead Rare Ideographs';

const FONT_FAMILIES: Readonly<Record<ImageFontStyle, string>> = {
    sans: `system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "Noto Sans CJK SC", "Noto Sans CJK TC", "Noto Sans CJK JP", "Noto Sans CJK KR", sans-serif, "${RARE_IDEOGRAPH_FONT}"`,
    serif: `"Georgia", "Cambria", "Times New Roman", "Noto Serif", "Noto Serif CJK SC", "Noto Serif CJK TC", "Noto Serif CJK JP", "Noto Serif CJK KR", "Source Han Serif SC", serif, "${RARE_IDEOGRAPH_FONT}"`,
    mono: `ui-monospace, "SFMono-Regular", "Menlo", "Consolas", "Liberation Mono", "Noto Sans Mono", "Noto Sans CJK SC", "Noto Sans CJK TC", "Noto Sans CJK JP", "Noto Sans CJK KR", monospace, "${RARE_IDEOGRAPH_FONT}"`,
};

export const BODY_COMFORTABLE_LEADING_MIN = 1.28;
export const BODY_COMFORTABLE_LEADING_DEFAULT = 1.32;
export const BODY_COMFORTABLE_LEADING_MAX = 1.35;
export const COMPACT_LEADING_FLOOR = 1.16;
export const MAX_LEADING_RATIO = 1.62;
const DEFAULT_STROKE_CONTRAST_THRESHOLD = 3.0;
const SIBLING_FONT_CAP_FACTOR = 1.05;
const SIBLING_X_HEIGHT_RATIO_LIMIT = 1.25;

const DARK_TEXT_HEX = '#111827';
const LIGHT_TEXT_HEX = '#ffffff';
const SRGB_LINEAR_LUT = new Float64Array(256);
for (let channel = 0; channel < 256; channel += 1) {
    const value = channel / 255;
    SRGB_LINEAR_LUT[channel] = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

const DARK_TEXT_LUM = computeChannelLuminance(17, 24, 39);

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

function srgbToLinear(channel: number): number {
    const clamped = clamp(channel, 0, 255);
    const rounded = Math.round(clamped);
    if (clamped === rounded) return SRGB_LINEAR_LUT[rounded];
    const value = clamped / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function computeChannelLuminance(red: number, green: number, blue: number): number {
    return srgbToLinear(red) * 0.2126 + srgbToLinear(green) * 0.7152 + srgbToLinear(blue) * 0.0722;
}

/** 计算不透明 sRGB 三元组的相对亮度（0..1）。 */
export function getRgbRelativeLuminance(rgb: ImageRgb): number {
    return computeChannelLuminance(rgb[0], rgb[1], rgb[2]);
}

/** 计算两种不透明 sRGB 颜色之间的 WCAG 对比度比值。 */
export function getRgbContrastRatio(foreground: ImageRgb, background: ImageRgb): number {
    const lumA = getRgbRelativeLuminance(foreground);
    const lumB = getRgbRelativeLuminance(background);
    return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

/** 将 RGB 三元组格式化为紧凑的 CSS rgb() 字符串。 */
export function formatRgbColor(rgb: ImageRgb): string {
    return `rgb(${Math.round(rgb[0])},${Math.round(rgb[1])},${Math.round(rgb[2])})`;
}

const TARGET_TEXT_CONTRAST = 4.5;
const MIN_PRESERVABLE_CONTRAST = 2.0;
const DARK_INK_RGB: ImageRgb = [17, 24, 39];
const LIGHT_INK_RGB: ImageRgb = [255, 255, 255];

function worstContrastAgainst(ink: ImageRgb, background: ImageRgb, secondaryBg?: ImageRgb): number {
    const primary = getRgbContrastRatio(ink, background);
    return secondaryBg ? Math.min(primary, getRgbContrastRatio(ink, secondaryBg)) : primary;
}

function nudgeInkTowardTarget(
    preferredInk: ImageRgb,
    target: ImageRgb,
    background: ImageRgb,
    secondaryBg?: ImageRgb,
): ImageRgb | undefined {
    if (worstContrastAgainst(target, background, secondaryBg) < TARGET_TEXT_CONTRAST) {
        return undefined;
    }
    let low = 0;
    let high = 1;
    let best: ImageRgb = target;
    for (let step = 0; step < 10; step += 1) {
        const mid = (low + high) * 0.5;
        const candidate: ImageRgb = [
            Math.round(preferredInk[0] + (target[0] - preferredInk[0]) * mid),
            Math.round(preferredInk[1] + (target[1] - preferredInk[1]) * mid),
            Math.round(preferredInk[2] + (target[2] - preferredInk[2]) * mid),
        ];
        if (worstContrastAgainst(candidate, background, secondaryBg) >= TARGET_TEXT_CONTRAST) {
            best = candidate;
            high = mid;
        } else {
            low = mid;
        }
    }
    return best;
}

const NEAR_WHITE_INK_LUM = 0.7;

function prefersWhiteOnSaturatedBackground(background: ImageRgb, secondaryBg?: ImageRgb): boolean {
    const chroma = Math.max(background[0], background[1], background[2])
        - Math.min(background[0], background[1], background[2]);
    if (chroma < 80) return false;
    const threshold = chroma >= 120 ? 1.65 : 2.8;
    return worstContrastAgainst(LIGHT_INK_RGB, background, secondaryBg) >= threshold;
}

/** 选择在主/次背景上可读性高的文字色；高饱和彩底上的近白字保持纯白，柔和次级字色若已具备基础辨识度则平滑压暗/提亮至 4.5:1。 */
export function selectContrastingTextColor(
    background: ImageRgb,
    preferredInk?: ImageRgb,
    secondaryBg?: ImageRgb,
): string {
    if (preferredInk) {
        const initialWorst = worstContrastAgainst(preferredInk, background, secondaryBg);
        if (initialWorst >= TARGET_TEXT_CONTRAST) {
            return formatRgbColor(preferredInk);
        }
        if (initialWorst >= MIN_PRESERVABLE_CONTRAST) {
            if (
                getRgbRelativeLuminance(preferredInk) >= NEAR_WHITE_INK_LUM
                && prefersWhiteOnSaturatedBackground(background, secondaryBg)
            ) {
                return LIGHT_TEXT_HEX;
            }
            const darkWorst = worstContrastAgainst(DARK_INK_RGB, background, secondaryBg);
            const lightWorst = worstContrastAgainst(LIGHT_INK_RGB, background, secondaryBg);
            const target = darkWorst >= lightWorst ? DARK_INK_RGB : LIGHT_INK_RGB;
            const adjusted = nudgeInkTowardTarget(preferredInk, target, background, secondaryBg);
            if (adjusted) return formatRgbColor(adjusted);
        }
    }
    const bgLum = getRgbRelativeLuminance(background);
    const darkContrast = (Math.max(bgLum, DARK_TEXT_LUM) + 0.05) / (Math.min(bgLum, DARK_TEXT_LUM) + 0.05);
    const lightContrast = 1.05 / (bgLum + 0.05);
    if (prefersWhiteOnSaturatedBackground(background, secondaryBg)) return LIGHT_TEXT_HEX;
    return darkContrast >= lightContrast ? DARK_TEXT_HEX : LIGHT_TEXT_HEX;
}

/** 归一化字重等级至 400 / 600 / 700。 */
export function normalizeImageFontWeight(weight?: number): ImageFontWeight {
    return weight === 600 || weight === 700 ? weight : 400;
}

/** 根据源字体风格解析带中英与罕见字回退的字体族字符串。 */
export function resolveImageFontFamily(fontStyle: ImageFontStyle): string {
    return FONT_FAMILIES[fontStyle];
}

export type RegionBackgroundKind = 'solid' | 'highlight-segments' | 'gradient' | 'textured';

export interface StrokeDecisionInput {
    readonly backgroundKind: RegionBackgroundKind;
    readonly inkRgb?: ImageRgb;
    readonly backgroundRgb?: ImageRgb;
    readonly secondaryBackgroundRgb?: ImageRgb;
    readonly minContrast?: number;
}

/** 仅在纹理背景或局部对比度不足时启用描边，纯色与高亮色带默认关闭白边光晕。 */
export function shouldDrawBackgroundStroke(region: StrokeDecisionInput): boolean {
    if (region.backgroundKind === 'textured') return true;
    const threshold = region.minContrast ?? DEFAULT_STROKE_CONTRAST_THRESHOLD;
    if (region.inkRgb && region.backgroundRgb) {
        let worstContrast = getRgbContrastRatio(region.inkRgb, region.backgroundRgb);
        if (region.secondaryBackgroundRgb) {
            worstContrast = Math.min(
                worstContrast,
                getRgbContrastRatio(region.inkRgb, region.secondaryBackgroundRgb),
            );
        }
        return worstContrast < threshold;
    }
    return region.backgroundKind === 'gradient';
}

export interface LeadingOptions {
    readonly fontSize: number;
    readonly lineCount: number;
    readonly boxHeight: number;
    readonly isBodyText: boolean;
    readonly sourceLinePitch?: number;
}

/** 计算兼顾正文舒适度（1.28–1.35×）与垂直预算约束的行高。 */
export function resolveComfortableLineHeight(options: LeadingOptions): number {
    const {fontSize, lineCount, boxHeight, isBodyText, sourceLinePitch} = options;
    if (!Number.isFinite(fontSize) || fontSize <= 0) return 0;
    const hasPitch = sourceLinePitch !== undefined && Number.isFinite(sourceLinePitch) && sourceLinePitch > 0;
    const preferredRatio = isBodyText
        ? (hasPitch
            ? clamp(sourceLinePitch / fontSize, BODY_COMFORTABLE_LEADING_MIN, MAX_LEADING_RATIO)
            : BODY_COMFORTABLE_LEADING_DEFAULT)
        : (hasPitch
            ? clamp(sourceLinePitch / fontSize, COMPACT_LEADING_FLOOR, BODY_COMFORTABLE_LEADING_MAX)
            : 1.18);
    if (lineCount <= 1) {
        return fontSize * (isBodyText ? BODY_COMFORTABLE_LEADING_MIN : 1.18);
    }
    const availableRatio = Number.isFinite(boxHeight) && boxHeight > 0
        ? boxHeight / (fontSize * lineCount)
        : preferredRatio;
    const resolvedRatio = availableRatio >= preferredRatio
        ? preferredRatio
        : Math.max(COMPACT_LEADING_FLOOR, availableRatio);
    return fontSize * resolvedRatio;
}

export interface HarmonizationCandidate {
    readonly id: number;
    readonly bbox: ImageBox;
    readonly columnId: number;
    readonly rowCount: number;
    readonly xHeight: number;
    readonly capHeight?: number;
    readonly baselinePitch?: number;
    readonly fontStyle: ImageFontStyle;
    readonly fontWeight: ImageFontWeight;
    readonly estimatedFontSize: number;
    readonly isHeading?: boolean;
    readonly preserveSource?: boolean;
    readonly isLogoOrIcon?: boolean;
}

function effectiveMetricHeight(candidate: HarmonizationCandidate): number {
    if (Number.isFinite(candidate.xHeight) && candidate.xHeight > 0) return candidate.xHeight;
    const boxHeight = candidate.bbox.y1 - candidate.bbox.y0;
    return Math.max(1, boxHeight / Math.max(1, candidate.rowCount));
}

function groupSiblingBodyCandidates(
    candidates: readonly HarmonizationCandidate[],
): HarmonizationCandidate[][] {
    const eligible: Array<{candidate: HarmonizationCandidate; metricH: number}> = [];
    for (const candidate of candidates) {
        if (
            candidate.preserveSource
            || candidate.isLogoOrIcon
            || candidate.isHeading
            || !Number.isFinite(candidate.estimatedFontSize)
            || candidate.estimatedFontSize <= 0
        ) {
            continue;
        }
        eligible.push({candidate, metricH: effectiveMetricHeight(candidate)});
    }
    if (eligible.length < 2) return [];

    // 并查集按同字体风格与相近 xHeight 聚类（不再跳过 <4 行的短段落）。
    const parent = eligible.map((_, idx) => idx);
    const find = (x: number): number => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };

    for (let i = 0; i < eligible.length; i += 1) {
        const a = eligible[i];
        for (let j = i + 1; j < eligible.length; j += 1) {
            const b = eligible[j];
            if (a.candidate.fontStyle !== b.candidate.fontStyle) continue;
            const minH = Math.min(a.metricH, b.metricH);
            const maxH = Math.max(a.metricH, b.metricH);
            if (maxH > minH * SIBLING_X_HEIGHT_RATIO_LIMIT) continue;
            const rootA = find(i);
            const rootB = find(j);
            if (rootA !== rootB) parent[rootB] = rootA;
        }
    }

    const groups = new Map<number, HarmonizationCandidate[]>();
    for (let i = 0; i < eligible.length; i += 1) {
        const root = find(i);
        let group = groups.get(root);
        if (!group) {
            group = [];
            groups.set(root, group);
        }
        group.push(eligible[i].candidate);
    }
    return [...groups.values()].filter(members => members.length >= 2);
}

/** 对整页同级段落（含少于 4 行的短段落）协调字号上限，保留标题层级并消除短段落突兀放大。 */
export function harmonizeParagraphFontSizes(
    candidates: readonly HarmonizationCandidate[],
): Map<number, number> {
    const result = new Map<number, number>();
    for (const candidate of candidates) {
        let initial = candidate.estimatedFontSize;
        if (
            !candidate.preserveSource
            && !candidate.isLogoOrIcon
            && candidate.rowCount >= 2
            && candidate.baselinePitch !== undefined
            && candidate.baselinePitch > 0
        ) {
            initial = Math.min(initial, candidate.baselinePitch * 0.96);
        }
        result.set(candidate.id, initial);
    }

    for (const members of groupSiblingBodyCandidates(candidates)) {
        // 若组内存在 >=4 行长段落，优先以长段落中位数作为稳健锚点；否则取全体下四分位。
        const longAnchors = members
            .filter(member => member.rowCount >= 4)
            .map(member => result.get(member.id)!)
            .sort((a, b) => a - b);
        const anchorPool = longAnchors.length > 0
            ? longAnchors
            : members.map(member => result.get(member.id)!).sort((a, b) => a - b);
        const anchor = longAnchors.length > 0
            ? anchorPool[anchorPool.length >> 1]
            : anchorPool[Math.floor((anchorPool.length - 1) * 0.25)];
        const cap = anchor * SIBLING_FONT_CAP_FACTOR;
        for (const member of members) {
            const current = result.get(member.id)!;
            if (current > cap) result.set(member.id, cap);
        }
    }

    return result;
}

/** 对整页同级正文段落协调字重，优先以 >=4 行长段落的行数加权众数为锚点，平票时偏向更轻字重。 */
export function harmonizeParagraphFontWeights(
    candidates: readonly HarmonizationCandidate[],
): Map<number, ImageFontWeight> {
    const result = new Map<number, ImageFontWeight>();
    for (const candidate of candidates) {
        result.set(candidate.id, normalizeImageFontWeight(candidate.fontWeight));
    }

    for (const members of groupSiblingBodyCandidates(candidates)) {
        const longAnchors = members.filter(member => member.rowCount >= 4);
        const pool = longAnchors.length > 0 ? longAnchors : members;
        const votes = new Map<ImageFontWeight, number>([[400, 0], [600, 0], [700, 0]]);
        for (const member of pool) {
            const weight = normalizeImageFontWeight(member.fontWeight);
            votes.set(weight, votes.get(weight)! + Math.max(1, member.rowCount));
        }
        let dominant: ImageFontWeight = 400;
        let bestVotes = -1;
        for (const weight of [400, 600, 700] as const) {
            const count = votes.get(weight)!;
            if (count > bestVotes) {
                bestVotes = count;
                dominant = weight;
            }
        }
        for (const member of members) {
            result.set(member.id, dominant);
        }
    }

    return result;
}

export const ARTICLE_BODY_LEADING_MIN = 1.34;
export const ARTICLE_BODY_LEADING_DEFAULT = 1.38;
export const ARTICLE_BODY_LEADING_MAX = 1.42;
const BODY_INK_UNIFY_MAX_DIFF = 28;

export interface RenderedBodyBlockMetrics {
    readonly id: number;
    readonly fontSize: number;
    readonly lineHeight: number;
    readonly inkColor: ImageRgb;
    readonly rowCount: number;
    readonly lineCount: number;
    readonly boxHeight: number;
}

export interface HarmonizedBodyTypography {
    readonly fontSize: number;
    readonly lineHeight: number;
    readonly inkColor?: ImageRgb;
}

function rgbMaxChannelDiff(a: ImageRgb, b: ImageRgb): number {
    return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/** 在同组文章正文块内统一最终渲染字号、舒适行距（1.34–1.42×）及相近墨迹色，排除异常窄框对整篇的拖拽。 */
export function harmonizeRenderedBodyTypography(
    blocks: readonly RenderedBodyBlockMetrics[],
    minFontSize = 10,
): HarmonizedBodyTypography | undefined {
    const valid = blocks.filter(block => Number.isFinite(block.fontSize) && block.fontSize > 0);
    if (valid.length === 0) return undefined;

    const multiLine = valid.filter(block => block.rowCount >= 2 || block.lineCount >= 2);
    const poolSource = multiLine.length > 0 ? multiLine : valid;
    const sortedSizes = poolSource.map(block => block.fontSize).sort((a, b) => a - b);
    const medianSize = sortedSizes[sortedSizes.length >> 1];
    // 剔除显著偏小的异常受限框（< 中位数 80%），防止个别拥挤段落拉低整篇正文字号。
    const robustSizes = sortedSizes.filter(size => size >= medianSize * 0.8);
    const lowerQuartile = robustSizes[Math.floor((robustSizes.length - 1) * 0.25)];
    const anchorSize = robustSizes.length >= 3 ? Math.min(medianSize, lowerQuartile * 1.05) : robustSizes[0];
    const fontSize = Math.max(minFontSize, anchorSize);

    const pitchRatios = multiLine
        .filter(block => block.lineHeight > 0)
        .map(block => clamp(block.lineHeight / fontSize, ARTICLE_BODY_LEADING_MIN, ARTICLE_BODY_LEADING_MAX))
        .sort((a, b) => a - b);
    let targetRatio = pitchRatios.length > 0
        ? pitchRatios[pitchRatios.length >> 1]
        : ARTICLE_BODY_LEADING_DEFAULT;
    for (const block of multiLine) {
        if (block.boxHeight > 0 && block.lineCount > 0) {
            const avail = block.boxHeight / (fontSize * block.lineCount);
            if (avail < targetRatio) targetRatio = Math.max(ARTICLE_BODY_LEADING_MIN, avail);
        }
    }
    const lineHeight = fontSize * targetRatio;

    const refInk = valid[0].inkColor;
    const inksConsistent = valid.every(block => rgbMaxChannelDiff(block.inkColor, refInk) <= BODY_INK_UNIFY_MAX_DIFF);
    let inkColor: ImageRgb | undefined;
    if (inksConsistent) {
        const mid = valid.length >> 1;
        const rs = valid.map(block => block.inkColor[0]).sort((a, b) => a - b);
        const gs = valid.map(block => block.inkColor[1]).sort((a, b) => a - b);
        const bs = valid.map(block => block.inkColor[2]).sort((a, b) => a - b);
        inkColor = [rs[mid], gs[mid], bs[mid]];
    }

    return {
        fontSize,
        lineHeight,
        ...(inkColor ? {inkColor} : {}),
    };
}
