/**
 * @file src/features/image-translation/rendering/typography.ts
 * 文件职责：实现高速低调用次数的图片文本分词、断行标点保护、参考字号单遍测宽、短块平衡断行与两步割线精校排版引擎。
 * 主要内容：对所有包含中日韩文字的段落前置执行无行数限制的 Intl.Segmenter 词边界切分，消除超四行段落的词中截断；修复空白后紧跟行首禁排标点（如 " 。Next"）时的回绑缺陷；仅在 32px 参考字号下测量唯一词块并共享单一汉字宽探针，复用 typographyCore 最小可读字号下限与短块（2–3 行）行宽平衡评分消除末行孤字，以纯算术二分与最多两步割线验证输出 measureText 调用遥测。
 * 模块边界：仅依赖 harmonization、typographyCore、linePunctuationData、graphemeSpaceData 与 textBoundary 的纯辅助能力，通过调用方传入的 CanvasRenderingContext2D 执行测量；不直接绘制像素、不管理缓存生命周期或读写配置。
 */
import type {ImageFontStyle, ImageFontWeight, ImageTextAlign} from '../core/sceneIr';
import {isSpaceGraphemeExtension, isSpaceGraphemePrepend} from '../graphemeSpaceData';
import {imageLinePunctuationKind} from '../linePunctuationData';
import {getImageTextDirection} from '../textBoundary';
import {
    BODY_COMFORTABLE_LEADING_MIN,
    normalizeImageFontWeight,
    resolveComfortableLineHeight,
    resolveImageFontFamily,
} from './harmonization';
import {
    computeHorizontalLineBalanceStats,
    MIN_LEGIBLE_FONT_SIZE,
} from './typographyCore';

const REFERENCE_FONT_SIZE = 32;
const HARD_MIN_FONT_SIZE = 4;
const MAX_BALANCE_TOKENS = 80;
const MAX_REF_CACHE_ENTRIES = 4096;
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_CHAR_CLASS = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]';
const CJK_TO_LATIN_RE = new RegExp(`(${CJK_CHAR_CLASS})(?=[A-Za-z0-9])`, 'gu');
const LATIN_TO_CJK_RE = new RegExp(`([A-Za-z0-9])(?=${CJK_CHAR_CLASS})`, 'gu');
const CJK_LATIN_MULTI_SPACE_RE = new RegExp(`(${CJK_CHAR_CLASS})[ \\t]{2,}([A-Za-z0-9])|([A-Za-z0-9])[ \\t]{2,}(${CJK_CHAR_CLASS})`, 'gu');

/** 统一中日韩文字与拉丁字母/数字之间的光学间距，消除粘连与多余水平空白。 */
export function normalizeCjkLatinOpticalSpacing(text: string): string {
    if (!text || !CJK_SCRIPT_RE.test(text)) return text;
    return text
        .replace(CJK_LATIN_MULTI_SPACE_RE, (_, c1?: string, l1?: string, l2?: string, c2?: string) => (
            c1 ? `${c1} ${l1}` : `${l2} ${c2}`
        ))
        .replace(CJK_TO_LATIN_RE, '$1 ')
        .replace(LATIN_TO_CJK_RE, '$1 ');
}
const PURE_HAN_RE = /^[\u4e00-\u9fff]+$/u;
const WHITESPACE_RE = /^\s+$/u;
const FALLBACK_TOKENS_RE = /\s+|[\uFF66-\uFF9D][\uFF9E\uFF9F](?:\p{Mark}|[\u200c\u200d])*|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uff66-\uff9d\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af](?:\p{Mark}|[\u200c\u200d])*|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uff66-\uff9d\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af]+/gu;

const wordSegmenter = new Intl.Segmenter(undefined, {granularity: 'word'});
const graphemeSegmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

const isDecorationCodePoint = (point: number): boolean =>
    isSpaceGraphemeExtension(point) || isSpaceGraphemePrepend(point);

function getPunctuationTokenKind(token: string): 0 | 1 | 2 {
    let result: 0 | 1 | 2 = 0;
    for (const ch of token) {
        const point = ch.codePointAt(0)!;
        if (isDecorationCodePoint(point)) continue;
        const kind = imageLinePunctuationKind(point);
        if (!kind || (result && result !== kind)) return 0;
        result = kind;
    }
    return result;
}

function lastCodePoint(token: string): number {
    const last = token.charCodeAt(token.length - 1);
    const before = token.charCodeAt(token.length - 2);
    if (last >= 0xdc00 && last <= 0xdfff && before >= 0xd800 && before <= 0xdbff) {
        return token.codePointAt(token.length - 2)!;
    }
    return last;
}

function splitGraphemes(text: string): string[] {
    return Array.from(graphemeSegmenter.segment(text), seg => seg.segment);
}

/** 绑定开闭与行首禁排标点；即使前驱是空白（如 " 。Next"）也必须将禁排标点回绑至前一非空词。 */
function bindPunctuationTokens(rawTokens: ReadonlyArray<string | null>): string[] {
    const result: string[] = [];
    let pendingOpening = '';

    const append = (token: string | null): void => {
        if (token === null) {
            if (pendingOpening) pendingOpening += ' ';
            else result.push(' ');
            return;
        }
        const kind = getPunctuationTokenKind(token);
        if (kind === 1) {
            pendingOpening += token;
            return;
        }
        if (kind === 2 && !pendingOpening) {
            let prev = result.length - 1;
            while (prev >= 0 && result[prev] === ' ') prev -= 1;
            if (prev >= 0) {
                result[prev] += prev < result.length - 1 ? ` ${token}` : token;
                result.length = prev + 1;
                return;
            }
        }
        result.push(pendingOpening + token);
        pendingOpening = '';
    };

    for (let index = 0; index < rawTokens.length; index += 1) {
        const token = rawTokens[index];
        if (token === null || getPunctuationTokenKind(token)) {
            append(token);
            continue;
        }
        const first = token.codePointAt(0)!;
        const last = lastCodePoint(token);
        // 关键修复：不再要求 rawTokens[index - 1] !== null，防止 " 。Next" 在空白后另起一行以句号开头。
        const hasLeadingForbidden = index > 0 && (imageLinePunctuationKind(first) === 2 || isDecorationCodePoint(first));
        const hasTrailingOpening = index + 1 < rawTokens.length && (imageLinePunctuationKind(last) === 1 || isDecorationCodePoint(last));
        if (!hasLeadingForbidden && !hasTrailingOpening) {
            append(token);
            continue;
        }
        const parts = splitGraphemes(token);
        let left = 0;
        let right = parts.length;
        if (hasLeadingForbidden) {
            while (left < right - 1 && getPunctuationTokenKind(parts[left]) === 2) {
                append(parts[left]);
                left += 1;
            }
        }
        if (hasTrailingOpening) {
            while (right > left + 1 && getPunctuationTokenKind(parts[right - 1]) === 1) {
                right -= 1;
            }
        }
        append(parts.slice(left, right).join(''));
        for (let pos = right; pos < parts.length; pos += 1) {
            append(parts[pos]);
        }
    }

    if (pendingOpening) result.push(pendingOpening);
    return result;
}

/** 将超长含斜杠的 URL 或文件路径按 `/` 边界切分为可断行片段，且不插入多余空格。 */
function splitLongSlashToken(token: string): string[] {
    if (token.length <= 20 || !token.includes('/')) return [token];
    const parts: string[] = [];
    let start = 0;
    let cursor = 0;
    while (cursor < token.length) {
        if (token[cursor] === '/') {
            if (cursor === start) {
                cursor += 1;
                continue;
            }
            while (cursor + 1 < token.length && token[cursor + 1] === '/') cursor += 1;
            parts.push(token.slice(start, cursor + 1));
            start = cursor + 1;
        }
        cursor += 1;
    }
    if (start < token.length) parts.push(token.slice(start));
    return parts;
}

/** 对单个显式段落执行分词与标点回绑；所有 CJK 段落不论行数一律前置词级切分。 */
export function tokenizeForImageWrap(paragraph: string): string[] {
    if (!paragraph) return [];
    const rawSegments = CJK_SCRIPT_RE.test(paragraph)
        ? Array.from(wordSegmenter.segment(paragraph), seg => (WHITESPACE_RE.test(seg.segment) ? null : seg.segment))
        : paragraph.match(FALLBACK_TOKENS_RE)!.map(tok => (WHITESPACE_RE.test(tok) ? null : tok));
    return bindPunctuationTokens(rawSegments).flatMap(tok => (
        tok === ' ' || CJK_SCRIPT_RE.test(tok) ? [tok] : splitLongSlashToken(tok)
    ));
}

/** 排版测量调用统计结构，供回归测试与性能棘轮校验。 */
export interface MeasureTelemetry {
    measureCalls: number;
    fontSets: number;
    uniqueTokensMeasured: number;
    hanProbeShared: boolean;
    secantSteps: number;
}

/** 创建清零的排版测量遥测对象。 */
export function createMeasureTelemetry(): MeasureTelemetry {
    return {
        measureCalls: 0,
        fontSets: 0,
        uniqueTokensMeasured: 0,
        hanProbeShared: false,
        secantSteps: 0,
    };
}

export interface TokenRefMeasureCache {
    readonly tokenWidthRef: Map<string, number>;
    readonly graphemeCache: Map<string, Array<{text: string; widthRef: number}>>;
    hanUnitRef: number;
}

/** 创建单段落内跨排版重试复用的 32px 参考字号 token 宽度缓存。 */
export function createTokenRefMeasureCache(): TokenRefMeasureCache {
    return {tokenWidthRef: new Map(), graphemeCache: new Map(), hanUnitRef: -1};
}

export interface SecantLayoutOptions {
    readonly text: string;
    readonly width: number;
    readonly height: number;
    readonly maxFontSize: number;
    readonly minFontSize?: number;
    readonly fontFamily: string;
    readonly fontWeight?: ImageFontWeight;
    readonly align?: ImageTextAlign;
    readonly balanceLines?: boolean;
    readonly isBodyText?: boolean;
    readonly sourceLinePitch?: number;
    readonly lineSpacing?: number;
    readonly telemetry?: MeasureTelemetry;
    readonly measureCache?: TokenRefMeasureCache;
}

export interface ImageTextLayoutResult {
    readonly lines: readonly string[];
    readonly fontSize: number;
    readonly lineHeight: number;
    readonly secantSteps: number;
    readonly totalHeight: number;
}

/** 单块文本允许进入快速割线排版的 UTF-16 字符预算上限，与离屏单块字符预算保持一致。 */
export const MAX_IMAGE_LAYOUT_TEXT_LENGTH = 262_144;

/**
 * 基于参考字号唯一词宽表（共享单一汉字探针）+ 纯算术二分 + 最多两步割线精校的高速排版函数。
 */
export function layoutImageTextSecant(
    ctx: CanvasRenderingContext2D,
    options: SecantLayoutOptions,
): ImageTextLayoutResult {
    if (
        options.text.length > MAX_IMAGE_LAYOUT_TEXT_LENGTH
        || !Number.isFinite(options.width)
        || !Number.isFinite(options.height)
        || !Number.isFinite(options.maxFontSize)
        || options.width <= 0
        || options.height <= 0
        || options.maxFontSize <= 0
    ) {
        return {lines: [], fontSize: 0, lineHeight: 0, secantSteps: 0, totalHeight: 0};
    }
    const normalized = normalizeCjkLatinOpticalSpacing(options.text.replace(/\r\n?/g, '\n').trim());
    if (!normalized) {
        return {lines: [], fontSize: 0, lineHeight: 0, secantSteps: 0, totalHeight: 0};
    }

    const weight = normalizeImageFontWeight(options.fontWeight);
    const isBodyText = options.isBodyText ?? false;
    const shouldBalanceLines = options.balanceLines ?? (!isBodyText || options.align === 'center');
    const baseSpacing = options.lineSpacing ?? (isBodyText ? BODY_COMFORTABLE_LEADING_MIN : 1.18);
    const effectiveMax = options.maxFontSize;
    const minSize = Math.min(options.minFontSize ?? MIN_LEGIBLE_FONT_SIZE, effectiveMax);
    const hardFloor = Math.min(options.minFontSize === undefined ? HARD_MIN_FONT_SIZE : minSize, minSize);
    const telemetry = options.telemetry;

    const paragraphs = normalized.split('\n').map(line => line.trim());
    const tokenized = paragraphs.map(tokenizeForImageWrap);

    let currentFont = '';
    const applyFont = (size: number): void => {
        const nextFont = `${weight} ${size}px ${options.fontFamily}`;
        if (nextFont !== currentFont) {
            ctx.font = nextFont;
            currentFont = nextFont;
            if (telemetry) telemetry.fontSets += 1;
        }
    };
    const measureRaw = (value: string): TextMetrics => {
        if (telemetry) telemetry.measureCalls += 1;
        return ctx.measureText(value);
    };

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.direction = getImageTextDirection(normalized);

    const refCache = options.measureCache ?? createTokenRefMeasureCache();
    const {tokenWidthRef, graphemeCache} = refCache;

    const getRefWidth = (token: string): number => {
        if (PURE_HAN_RE.test(token)) {
            if (refCache.hanUnitRef < 0) {
                applyFont(REFERENCE_FONT_SIZE);
                refCache.hanUnitRef = measureRaw(token[0]).width;
                if (telemetry) telemetry.uniqueTokensMeasured += 1;
            }
            if (telemetry) telemetry.hanProbeShared = true;
            return refCache.hanUnitRef * token.length;
        }
        const cached = tokenWidthRef.get(token);
        if (cached !== undefined) return cached;
        applyFont(REFERENCE_FONT_SIZE);
        const measured = measureRaw(token).width;
        if (tokenWidthRef.size < MAX_REF_CACHE_ENTRIES) tokenWidthRef.set(token, measured);
        if (telemetry) telemetry.uniqueTokensMeasured += 1;
        return measured;
    };

    const spaceRef = getRefWidth(' ');
    const tokenRefWidths = tokenized.map(tokens => tokens.map(tok => (tok === ' ' ? spaceRef : getRefWidth(tok))));

    const getGraphemePieces = (token: string): Array<{text: string; widthRef: number}> => {
        let cached = graphemeCache.get(token);
        if (!cached) {
            const segs = splitGraphemes(token);
            const pieces: Array<{text: string; widthRef: number}> = [];
            for (let i = 0; i < segs.length; i += 1) {
                if (pieces.length > 0) {
                    let next = i;
                    while (next < segs.length && WHITESPACE_RE.test(segs[next])) next += 1;
                    if (next < segs.length && getPunctuationTokenKind(segs[next]) === 2) {
                        const prev = pieces[pieces.length - 1];
                        for (let k = i; k <= next; k += 1) {
                            prev.text += segs[k];
                            prev.widthRef += getRefWidth(segs[k]);
                        }
                        i = next;
                        continue;
                    }
                }
                pieces.push({text: segs[i], widthRef: getRefWidth(segs[i])});
            }
            cached = pieces;
            if (graphemeCache.size < MAX_REF_CACHE_ENTRIES) graphemeCache.set(token, cached);
        }
        return cached;
    };

    const balanceShortParagraphLines = (
        tokens: readonly string[],
        widths: readonly number[],
        scale: number,
        effWidth: number,
        greedyLines: string[],
    ): string[] => {
        const lineCount = greedyLines.length;
        if (lineCount !== 2 && lineCount !== 3) return greedyLines;
        const items: Array<{text: string; width: number; hasLeadingSpace: boolean}> = [];
        let pendingSpace = false;
        const spaceW = spaceRef * scale;
        for (let i = 0; i < tokens.length; i += 1) {
            if (tokens[i] === ' ') {
                pendingSpace = true;
                continue;
            }
            const w = widths[i] * scale;
            if (w > effWidth) return greedyLines;
            items.push({text: tokens[i], width: w, hasLeadingSpace: pendingSpace && items.length > 0});
            pendingSpace = false;
        }
        const m = items.length;
        if (m < lineCount || m > MAX_BALANCE_TOKENS) return greedyLines;

        const prefixTotal = new Float64Array(m + 1);
        for (let idx = 0; idx < m; idx += 1) {
            prefixTotal[idx + 1] = prefixTotal[idx] + items[idx].width + (items[idx].hasLeadingSpace ? spaceW : 0);
        }
        const rangeWidth = (start: number, end: number): number =>
            prefixTotal[end] - prefixTotal[start] - (items[start].hasLeadingSpace ? spaceW : 0);
        const joinRange = (start: number, end: number): string => {
            let out = '';
            for (let idx = start; idx < end; idx += 1) {
                if (idx > start && items[idx].hasLeadingSpace) out += ' ';
                out += items[idx].text;
            }
            return out;
        };

        // 计算贪心方案对应的行宽评分作为必须严格优于的基线。
        const greedyWidths: number[] = [];
        let cursor = 0;
        for (const greedyLine of greedyLines) {
            let end = cursor;
            let built = '';
            while (end < m && built !== greedyLine) {
                if (end > cursor && items[end].hasLeadingSpace) built += ' ';
                built += items[end].text;
                end += 1;
            }
            greedyWidths.push(rangeWidth(cursor, end));
            cursor = end;
        }
        let bestScore = computeHorizontalLineBalanceStats(greedyWidths).score;
        let bestSplit: readonly number[] | null = null;

        if (lineCount === 2) {
            for (let i = 1; i < m; i += 1) {
                const w0 = rangeWidth(0, i);
                if (w0 > effWidth) break;
                const w1 = rangeWidth(i, m);
                if (w1 > effWidth) continue;
                const score = computeHorizontalLineBalanceStats([w0, w1]).score;
                if (score < bestScore) {
                    bestScore = score;
                    bestSplit = [i];
                }
            }
        } else {
            for (let i = 1; i < m - 1; i += 1) {
                const w0 = rangeWidth(0, i);
                if (w0 > effWidth) break;
                for (let j = i + 1; j < m; j += 1) {
                    const w1 = rangeWidth(i, j);
                    if (w1 > effWidth) break;
                    const w2 = rangeWidth(j, m);
                    if (w2 > effWidth) continue;
                    const score = computeHorizontalLineBalanceStats([w0, w1, w2]).score;
                    if (score < bestScore) {
                        bestScore = score;
                        bestSplit = [i, j];
                    }
                }
            }
        }

        if (!bestSplit) return greedyLines;
        if (bestSplit.length === 1) {
            return [joinRange(0, bestSplit[0]), joinRange(bestSplit[0], m)];
        }
        return [
            joinRange(0, bestSplit[0]),
            joinRange(bestSplit[0], bestSplit[1]),
            joinRange(bestSplit[1], m),
        ];
    };

    const wrapAtSize = (size: number, balance = false): string[] => {
        const scale = size / REFERENCE_FONT_SIZE;
        const bleed = Math.max(0.35, size * 0.06);
        const effWidth = Math.max(1, options.width - bleed);
        const lines: string[] = [];

        for (let pi = 0; pi < tokenized.length; pi += 1) {
            const tokens = tokenized[pi];
            const widths = tokenRefWidths[pi];
            const paraLines: string[] = [];
            let current = '';
            let currentWidth = 0;
            let pendingSpace = false;

            for (let i = 0; i < tokens.length; i += 1) {
                const token = tokens[i];
                if (token === ' ') {
                    pendingSpace = true;
                    continue;
                }
                const tokenWidth = widths[i] * scale;
                const addWidth = (pendingSpace ? spaceRef * scale : 0) + tokenWidth;
                if (current && currentWidth + addWidth <= effWidth) {
                    current += (pendingSpace ? ' ' : '') + token;
                    currentWidth += addWidth;
                    pendingSpace = false;
                    continue;
                }
                if (current) {
                    paraLines.push(current);
                    current = '';
                    currentWidth = 0;
                }
                pendingSpace = false;
                if (tokenWidth <= effWidth) {
                    current = token;
                    currentWidth = tokenWidth;
                    continue;
                }
                const pieces = getGraphemePieces(token);
                for (const piece of pieces) {
                    const pieceWidth = piece.widthRef * scale;
                    if (current && currentWidth + pieceWidth > effWidth) {
                        paraLines.push(current);
                        current = piece.text;
                        currentWidth = pieceWidth;
                    } else {
                        current += piece.text;
                        currentWidth += pieceWidth;
                    }
                }
            }
            paraLines.push(current);
            if (balance) {
                lines.push(...balanceShortParagraphLines(tokens, widths, scale, effWidth, paraLines));
            } else {
                lines.push(...paraLines);
            }
        }
        return lines;
    };

    const doesOverflowVertically = (lineCount: number, size: number): boolean => {
        const lineHeight = resolveComfortableLineHeight({
            fontSize: size,
            lineCount,
            boxHeight: options.height,
            isBodyText,
            sourceLinePitch: options.sourceLinePitch,
        });
        return lineCount * lineHeight > options.height * 1.02;
    };

    const fitsArithmetic = (size: number): boolean => {
        const lines = wrapAtSize(size);
        if (doesOverflowVertically(lines.length, size)) return false;
        if (lines.length === 1) {
            const scale = size / REFERENCE_FONT_SIZE;
            const bleed = Math.max(0.35, size * 0.06);
            const estWidth = tokenRefWidths[0].reduce((sum, w) => sum + w * scale, 0);
            return estWidth <= options.width - bleed;
        }
        return true;
    };

    let activeMinSize = minSize;
    const upper = Math.min(effectiveMax, Math.max(minSize, (options.height / baseSpacing) * 1.15));
    let estSize = upper;
    if (!fitsArithmetic(upper)) {
        let low = minSize;
        let high = upper;
        if (hardFloor < minSize && doesOverflowVertically(wrapAtSize(minSize).length, minSize)) {
            low = hardFloor;
            high = Math.min(upper, minSize);
            activeMinSize = hardFloor;
        }
        for (let iter = 0; iter < 12; iter += 1) {
            const mid = (low + high) * 0.5;
            if (fitsArithmetic(mid)) low = mid;
            else high = mid;
        }
        estSize = low;
    }

    let size = estSize;
    let lines = wrapAtSize(size, shouldBalanceLines);
    let secantSteps = 0;
    let lineHeight = resolveComfortableLineHeight({
        fontSize: size,
        lineCount: lines.length,
        boxHeight: options.height,
        isBodyText,
        sourceLinePitch: options.sourceLinePitch,
    });
    let totalHeight = lines.length * lineHeight;

    for (let step = 0; step < 3; step += 1) {
        applyFont(size);
        const bleed = Math.max(0.35, size * 0.06);
        let maxLineW = 0;
        let maxLineInkH = size * baseSpacing;
        let firstAscent = 0;
        let lastDescent = 0;

        for (let i = 0; i < lines.length; i += 1) {
            const metrics = measureRaw(lines[i]);
            const inkW = metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight;
            const lineWidth = Math.max(metrics.width, Number.isFinite(inkW) ? inkW : 0) + bleed;
            if (lineWidth > maxLineW) maxLineW = lineWidth;
            const rawInkH = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
            const inkH = Number.isFinite(rawInkH) && rawInkH > 0 ? rawInkH + bleed : size * baseSpacing;
            if (inkH > maxLineInkH) maxLineInkH = inkH;
            if (i === 0) {
                firstAscent = Number.isFinite(metrics.actualBoundingBoxAscent)
                    ? metrics.actualBoundingBoxAscent + bleed * 0.5
                    : size * 0.8;
            }
            if (i === lines.length - 1) {
                lastDescent = Number.isFinite(metrics.actualBoundingBoxDescent)
                    ? metrics.actualBoundingBoxDescent + bleed * 0.5
                    : size * 0.2;
            }
        }

        const comfortableLineHeight = resolveComfortableLineHeight({
            fontSize: size,
            lineCount: lines.length,
            boxHeight: options.height,
            isBodyText,
            sourceLinePitch: options.sourceLinePitch,
        });
        lineHeight = Math.max(comfortableLineHeight, maxLineInkH);
        totalHeight = lines.length > 1
            ? (lines.length - 1) * lineHeight + firstAscent + lastDescent
            : firstAscent + lastDescent;

        const wRatio = maxLineW > options.width ? options.width / maxLineW : 1;
        const hRatio = totalHeight > options.height ? options.height / totalHeight : 1;
        const ratio = Math.min(wRatio, hRatio);
        const stepMin = hRatio < 0.998 ? hardFloor : activeMinSize;
        if (ratio >= 0.998 || step === 2 || size <= stepMin) break;
        size = Math.max(stepMin, size * ratio * 0.99);
        lines = wrapAtSize(size, shouldBalanceLines);
        secantSteps += 1;
    }

    if (telemetry) telemetry.secantSteps += secantSteps;
    return {lines, fontSize: size, lineHeight, secantSteps, totalHeight};
}

export interface TextBlockLayoutInput {
    readonly text: string;
    readonly width: number;
    readonly height: number;
    readonly maxFontSize: number;
    readonly minFontSize?: number;
    readonly fontStyle?: ImageFontStyle;
    readonly fontFamily?: string;
    readonly fontWeight?: ImageFontWeight;
    readonly align?: ImageTextAlign;
    readonly balanceLines?: boolean;
    readonly isBodyText?: boolean;
    readonly sourceLinePitch?: number;
    readonly telemetry?: MeasureTelemetry;
    readonly measureCache?: TokenRefMeasureCache;
}

/** 结合字体风格映射的高层文本块排版入口。 */
export function computeTextBlockLayout(
    ctx: CanvasRenderingContext2D,
    input: TextBlockLayoutInput,
): ImageTextLayoutResult {
    return layoutImageTextSecant(ctx, {
        text: input.text,
        width: input.width,
        height: input.height,
        maxFontSize: input.maxFontSize,
        minFontSize: input.minFontSize,
        fontFamily: input.fontFamily ?? resolveImageFontFamily(input.fontStyle ?? 'sans'),
        fontWeight: input.fontWeight,
        align: input.align,
        balanceLines: input.balanceLines,
        isBodyText: input.isBodyText,
        sourceLinePitch: input.sourceLinePitch,
        telemetry: input.telemetry,
        measureCache: input.measureCache,
    });
}
