/**
 * @file src/features/image-translation/ocr/wideLineSplit.ts
 * 文件职责：在识别前将超过 20 倍宽高比或 H=48 后宽于 960px 的超宽文本行按墨迹谷底切分，并提供安全的重叠拼接与增强型伪空格抑制。
 * 主要内容：实现 `splitWideRecognitionLine` 对超宽裁图估算边框主背景色、计算列墨迹投影、优先在零墨或最宽低墨词间谷底切分并附加受上限约束的重叠边距，保证每段缩放后满足 `W <= 960, T <= 120`；实现 `stitchSplitLineTexts` 合并整词、词内字符与路径/标识符边界处的近似单错重叠；实现 `pruneEnhancedSpuriousSpaces` 收敛大写单字母拆分（如 `N VIDIA`）、长数字编号拆分（如 `A 0178104K`）以及技术标记伪空格，同时保留合法英文短语。
 * 模块边界：纯像素数组与字符串工具，不访问 Canvas、模型、DOM 或 `services/` 模块；仅在超宽行时扫描裁图列墨投影，正常宽度行零扫描直接原框返回。
 */
import {normalizeTechnicalTokenWhitespace} from '../core/technicalTokens';

export const WIDE_LINE_TARGET_HEIGHT = 48;
export const WIDE_LINE_MAX_SCALED_WIDTH = 960;
const WIDE_LINE_MIN_SCALED_WIDTH = 8;
const INK_DIFF_THRESHOLD = 36;
const MIN_SPLIT_PROGRESS_RATIO = 0.45;
const MAX_OVERLAP_BUDGET_RATIO = 0.1;

export interface WideLineBox {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface WideLineSegment extends WideLineBox {
    readonly overlapLeft: number;
    readonly overlapRight: number;
}

export interface WideLineSplitOptions {
    readonly targetHeight?: number;
    readonly maxScaledWidth?: number;
}

function estimateBorderBackgroundRgb(
    pixels: Uint8ClampedArray,
    sourceWidth: number,
    x0: number,
    y0: number,
    cw: number,
    ch: number,
): readonly [number, number, number] {
    const histogram = new Uint32Array(4096);
    const sumR = new Uint32Array(4096);
    const sumG = new Uint32Array(4096);
    const sumB = new Uint32Array(4096);
    let bestBucket = 0;
    let bestCount = 0;
    const record = (x: number, y: number) => {
        const offset = (y * sourceWidth + x) * 4;
        const r = pixels[offset];
        const g = pixels[offset + 1];
        const b = pixels[offset + 2];
        const bucket = ((r & 0xf0) << 4) | (g & 0xf0) | (b >>> 4);
        const nextCount = ++histogram[bucket];
        sumR[bucket] += r;
        sumG[bucket] += g;
        sumB[bucket] += b;
        if (nextCount > bestCount) {
            bestCount = nextCount;
            bestBucket = bucket;
        }
    };
    const bottomY = y0 + ch - 1;
    for (let dx = 0; dx < cw; dx++) {
        record(x0 + dx, y0);
        if (bottomY !== y0) record(x0 + dx, bottomY);
    }
    return [
        Math.round(sumR[bestBucket] / bestCount),
        Math.round(sumG[bestBucket] / bestCount),
        Math.round(sumB[bestBucket] / bestCount),
    ];
}

function findWidestInkValleyCut(
    colInk: Uint16Array,
    searchStart: number,
    searchEnd: number,
    preferredCut: number,
): number {
    let minInk = colInk[searchStart];
    for (let dx = searchStart + 1; dx <= searchEnd; dx++) {
        if (colInk[dx] < minInk) minInk = colInk[dx];
    }
    const valleyCeiling = minInk === 0 ? 0 : minInk + 1;
    let bestCenter = preferredCut;
    let bestWidth = -1;
    let bestDist = Infinity;
    for (let dx = searchStart; dx <= searchEnd;) {
        if (colInk[dx] > valleyCeiling) {
            dx++;
            continue;
        }
        const runStart = dx;
        while (dx <= searchEnd && colInk[dx] <= valleyCeiling) dx++;
        const runEnd = dx - 1;
        const width = runEnd - runStart + 1;
        const center = Math.floor((runStart + runEnd) / 2);
        const dist = Math.abs(center - preferredCut);
        if (width > bestWidth || (width === bestWidth && dist < bestDist)) {
            bestWidth = width;
            bestCenter = center;
            bestDist = dist;
        }
    }
    return bestCenter;
}

/** 将超过 `maxScaledWidth`（默认 960px，对应 H=48 下 20x 宽高比）的文本行按墨迹谷底切分为安全重叠段。 */
export function splitWideRecognitionLine(
    sourcePixels: Uint8ClampedArray,
    sourceWidth: number,
    sourceHeight: number,
    box: WideLineBox,
    options: WideLineSplitOptions = {},
): WideLineSegment[] {
    if (!Number.isSafeInteger(sourceWidth) || !Number.isSafeInteger(sourceHeight)
        || sourceWidth <= 0 || sourceHeight <= 0 || sourcePixels.length !== sourceWidth * sourceHeight * 4) {
        throw new Error('超宽行切分源像素无效');
    }
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) return [];
    const x0 = Math.max(0, Math.floor(box.x));
    const y0 = Math.max(0, Math.floor(box.y));
    const x1 = Math.min(sourceWidth, Math.ceil(box.x + box.width));
    const y1 = Math.min(sourceHeight, Math.ceil(box.y + box.height));
    const cw = x1 - x0;
    const ch = y1 - y0;
    if (!(cw > 0 && ch > 0)) return [];

    const targetHeight = Math.max(1, Math.floor(options.targetHeight ?? WIDE_LINE_TARGET_HEIGHT));
    const maxScaledWidth = Math.max(WIDE_LINE_MIN_SCALED_WIDTH, Math.floor(options.maxScaledWidth ?? WIDE_LINE_MAX_SCALED_WIDTH));
    const scaledWidth = Math.max(WIDE_LINE_MIN_SCALED_WIDTH, Math.round((targetHeight * cw) / ch));
    if (scaledWidth <= maxScaledWidth) {
        return [{x: x0, y: y0, width: cw, height: ch, overlapLeft: 0, overlapRight: 0}];
    }

    // 向下取整保证每段在 H=targetHeight 缩放后严格 <= maxScaledWidth（默认 960 -> T <= 120）。
    const maxSegWidth = Math.max(1, Math.floor((ch * maxScaledWidth) / targetHeight));
    const overlapPx = Math.min(
        Math.floor(maxSegWidth * MAX_OVERLAP_BUDGET_RATIO),
        Math.max(4, Math.round(ch * 0.25)),
    );
    const [bgR, bgG, bgB] = estimateBorderBackgroundRgb(sourcePixels, sourceWidth, x0, y0, cw, ch);
    const colInk = new Uint16Array(cw);
    for (let dy = 0; dy < ch; dy++) {
        const rowOffset = (y0 + dy) * sourceWidth;
        for (let dx = 0; dx < cw; dx++) {
            const p = (rowOffset + x0 + dx) * 4;
            const diff = Math.max(
                Math.abs(sourcePixels[p] - bgR),
                Math.abs(sourcePixels[p + 1] - bgG),
                Math.abs(sourcePixels[p + 2] - bgB),
            );
            if (diff >= INK_DIFF_THRESHOLD) colInk[dx]++;
        }
    }

    const segments: WideLineSegment[] = [];
    let segStart = 0;
    while (segStart < cw) {
        const remaining = cw - segStart;
        if (remaining <= maxSegWidth) {
            const overlapLeft = Math.min(overlapPx, segStart);
            segments.push({
                x: x0 + segStart,
                y: y0,
                width: remaining,
                height: ch,
                overlapLeft,
                overlapRight: 0,
            });
            break;
        }
        const searchStart = Math.min(cw - 1, segStart + Math.floor(maxSegWidth * MIN_SPLIT_PROGRESS_RATIO));
        const searchEnd = Math.min(cw - 1, Math.max(searchStart, segStart + maxSegWidth - overlapPx));
        const preferredCut = Math.floor((searchStart + searchEnd) / 2);
        const cutRel = findWidestInkValleyCut(colInk, searchStart, searchEnd, preferredCut);
        const segEnd = Math.min(cw, Math.max(segStart + 1, cutRel + overlapPx), segStart + maxSegWidth);
        const nextStart = Math.max(segStart + 1, cutRel - overlapPx);
        const actualOverlapLeft = segments.length > 0 ? Math.min(overlapPx, segStart) : 0;
        const actualOverlapRight = Math.max(0, segEnd - nextStart);
        segments.push({
            x: x0 + segStart,
            y: y0,
            width: segEnd - segStart,
            height: ch,
            overlapLeft: actualOverlapLeft,
            overlapRight: actualOverlapRight,
        });
        segStart = nextStart;
    }
    return segments;
}

function isTechnicalJoinToken(token: string): boolean {
    return token.includes('/') || token.includes('_') || /^[a-z0-9]{8,}$/u.test(token);
}

function shouldJoinWithoutSpace(left: string, right: string): boolean {
    const leftTail = left.slice(left.lastIndexOf(' ') + 1);
    const rightSpaceIndex = right.indexOf(' ');
    const rightHead = rightSpaceIndex >= 0 ? right.slice(0, rightSpaceIndex) : right;
    if ((leftTail.endsWith('/') || leftTail.endsWith('_')) && /^[A-Za-z0-9._@+-]/u.test(rightHead)) {
        return true;
    }
    if ((rightHead.startsWith('/') || rightHead.startsWith('_')) && /[A-Za-z0-9._@+-]$/u.test(leftTail)) {
        return true;
    }
    return /^\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)+$/u.test(leftTail)
        && /^[a-z][A-Za-z0-9._@+-]*\/[A-Za-z0-9._@+-]/u.test(rightHead)
        && rightHead.length >= 8;
}

function mergeOverlappingPair(left: string, right: string): string {
    const leftWords = left.split(/\s+/u);
    const rightWords = right.split(/\s+/u);
    const maxWordOverlap = Math.min(leftWords.length, rightWords.length, 8);
    for (let k = maxWordOverlap; k >= 1; k--) {
        let matched = true;
        for (let i = 0; i < k; i++) {
            if (leftWords[leftWords.length - k + i] !== rightWords[i]) {
                matched = false;
                break;
            }
        }
        if (matched) {
            const tail = rightWords.slice(k).join(' ');
            return tail ? `${left} ${tail}` : left;
        }
    }
    const maxCharOverlap = Math.min(left.length, right.length, 48);
    for (let len = maxCharOverlap; len >= 3; len--) {
        const prefix = right.slice(0, len);
        if (!prefix.includes(' ') && left.endsWith(prefix)) {
            return `${left}${right.slice(len)}`;
        }
    }
    const leftTail = left.slice(left.lastIndexOf(' ') + 1);
    const rightSpaceIndex = right.indexOf(' ');
    const rightHead = rightSpaceIndex >= 0 ? right.slice(0, rightSpaceIndex) : right;
    if (isTechnicalJoinToken(leftTail) || isTechnicalJoinToken(rightHead)) {
        const maxFuzzyOverlap = Math.min(leftTail.length, rightHead.length, 48);
        for (let len = maxFuzzyOverlap; len >= 5; len--) {
            let mismatches = 0;
            let mismatchIndex = -1;
            for (let i = 0; i < len; i++) {
                if (left[left.length - len + i] !== right[i]) {
                    mismatches++;
                    mismatchIndex = i;
                    if (mismatches > 1) break;
                }
            }
            if (mismatches === 1) {
                return mismatchIndex >= len / 2
                    ? `${left.slice(0, -len)}${right}`
                    : `${left}${right.slice(len)}`;
            }
        }
    }
    if (shouldJoinWithoutSpace(left, right)) {
        return `${left}${right}`;
    }
    return `${left} ${right}`;
}

/** 按整词重叠、词内精确/近似重叠与技术边界安全拼接切分后的识别文本。 */
export function stitchSplitLineTexts(parts: readonly string[]): string {
    let result = '';
    for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        result = result ? mergeOverlappingPair(result, trimmed) : trimmed;
    }
    return result;
}

const SPLIT_UPPER_PREFIX_PATTERN = /(?<![A-Za-z0-9])([B-HJ-Z]) ([A-Z]{2,})(?![A-Za-z0-9])/gu;
const SPLIT_CODE_PREFIX_PATTERN = /(?<![A-Za-z0-9])([A-Z]) (\d{5,}[A-Z0-9]*|\d{3,}[A-Z][A-Z0-9]*)(?![A-Za-z0-9])/gu;
const SPLIT_CODE_SUFFIX_PATTERN = /(?<![A-Za-z0-9])([A-Z]\d{4,}) ([A-Z])(?![A-Za-z0-9])/gu;

/** 收敛大写单字母拆分（如 `N VIDIA`）、长字母数字编号拆分（如 `A 0178104K`）与路径/句柄伪空格，保留 `AI Model` / `I am` 等合法短语。 */
export function pruneEnhancedSpuriousSpaces(text: string): string {
    if (text.length < 4 || !text.includes(' ')) return text;
    return normalizeTechnicalTokenWhitespace(
        text
            .replace(SPLIT_UPPER_PREFIX_PATTERN, '$1$2')
            .replace(SPLIT_CODE_PREFIX_PATTERN, '$1$2')
            .replace(SPLIT_CODE_SUFFIX_PATTERN, '$1$2'),
    );
}
