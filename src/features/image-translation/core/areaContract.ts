/**
 * @file src/features/image-translation/core/areaContract.ts
 * 文件职责：承载图片翻译与圈选翻译共享的选区裁剪几何、本地识别结果契约及纯几何 OCR 行组装算法，彻底消除 image-translation 对 area-translation 的反向依赖。
 * 主要内容：定义 AreaRect、ImageCropRect、AreaTranslationSelection、AreaRecognitionResult、AreaOcrLine、AreaOcrParagraphRegion 与 AssembleAreaOcrOptions 类型；导出 areaRectToImageCrop（将 CSS 视口坐标安全映射到截图实际像素坐标）与 assembleAreaOcrLines（过滤空白/非法框、高重叠包含去重、接缝拼接、视觉行带合并及可选注入式段落重组）。
 * 模块边界：本文件保持纯函数与纯类型，仅复用 shared/image 的 OcrLine 坐标类型；不访问 DOM、Canvas、配置、网络或 ONNX 运行时，不导入 app 或 area-translation；area-translation 通过单向协议 re-export 复用这些契约。
 */
import type {OcrLine} from '@/src/shared/image/types';

export interface AreaRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface AreaTranslationSelection extends AreaRect {
    viewportWidth: number;
    viewportHeight: number;
}

export interface ImageCropRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface AreaRecognitionResult {
    image: string;
    lines: OcrLine[];
    sourceText?: string;
    recognitionMethod?: 'ocr' | 'vision';
    recognitionFallback?: 'unsupported' | 'unknown';
}

function finiteOrZero(value: number): number {
    return Number.isFinite(value) ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** 将 CSS 视口坐标映射到 captureVisibleTab 返回的像素坐标。 */
export function areaRectToImageCrop(
    selection: AreaTranslationSelection,
    imageWidth: number,
    imageHeight: number,
): ImageCropRect {
    const sourceWidth = Math.max(1, Math.floor(imageWidth));
    const sourceHeight = Math.max(1, Math.floor(imageHeight));
    const viewportWidth = Math.max(1, finiteOrZero(selection.viewportWidth));
    const viewportHeight = Math.max(1, finiteOrZero(selection.viewportHeight));
    const scaleX = sourceWidth / viewportWidth;
    const scaleY = sourceHeight / viewportHeight;
    const left = clamp(Math.floor(selection.left * scaleX), 0, sourceWidth - 1);
    const top = clamp(Math.floor(selection.top * scaleY), 0, sourceHeight - 1);
    const right = clamp(Math.ceil((selection.left + selection.width) * scaleX), left + 1, sourceWidth);
    const bottom = clamp(Math.ceil((selection.top + selection.height) * scaleY), top + 1, sourceHeight);

    return {
        left,
        top,
        width: Math.max(1, right - left),
        height: Math.max(1, bottom - top),
    };
}

export interface AreaOcrLine extends OcrLine {
    confidence?: number;
}

export interface AreaOcrParagraphRegion extends OcrLine {
    sourceBoxes?: OcrLine['bbox'][];
    fontSize?: number;
    textAlign?: 'left' | 'center' | 'right';
}

export interface AssembleAreaOcrOptions {
    groupParagraphs?: (input: AreaOcrParagraphRegion[]) => AreaOcrParagraphRegion[];
}

const ENDS_EAST_ASIAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const STARTS_EAST_ASIAN = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ATTACH_NEXT_PUNCT = /^[,.;:!?%。，、！？：；)\]}）］｝（［｛’”》」』】]/u;
const ATTACH_PREV_PUNCT = /[([{（［｛：，、。；！？‘“《「『【]$/u;

function boxWidth(box: OcrLine['bbox']): number {
    return box.x1 - box.x0;
}

function boxHeight(box: OcrLine['bbox']): number {
    return box.y1 - box.y0;
}

function unionBox(a: OcrLine['bbox'], b: OcrLine['bbox']): OcrLine['bbox'] {
    return {
        x0: Math.min(a.x0, b.x0),
        y0: Math.min(a.y0, b.y0),
        x1: Math.max(a.x1, b.x1),
        y1: Math.max(a.y1, b.y1),
    };
}

function verticalOverlap(a: OcrLine['bbox'], b: OcrLine['bbox']): number {
    return Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
}

function horizontalOverlap(a: OcrLine['bbox'], b: OcrLine['bbox']): number {
    return Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
}

function mergeConfidence(a?: number, b?: number): number | undefined {
    if (a !== undefined && b !== undefined) return (a + b) / 2;
    return a ?? b;
}

function withConfidence(line: OcrLine, confidence?: number): AreaOcrLine {
    return confidence !== undefined ? {...line, confidence} : line;
}

function joinInlineText(left: string, right: string): string {
    const noSpace = (ENDS_EAST_ASIAN.test(left) && STARTS_EAST_ASIAN.test(right))
        || ATTACH_NEXT_PUNCT.test(right)
        || ATTACH_PREV_PUNCT.test(left);
    return left + (noSpace ? '' : ' ') + right;
}

/** 检测左侧末尾与右侧开头的重叠接缝长度，避免把单拉丁字母巧合误判为重复。 */
function findTextSeamOverlap(left: string, right: string): number {
    const leftLower = left.toLowerCase();
    const rightLower = right.toLowerCase();
    const leftLen = leftLower.length;
    const maxLen = Math.min(leftLen, rightLower.length);
    const firstChar = rightLower[0]!;
    const minStart = leftLen - maxLen;
    for (let start = leftLower.indexOf(firstChar, minStart); start >= 0; start = leftLower.indexOf(firstChar, start + 1)) {
        const len = leftLen - start;
        let match = true;
        for (let offset = 1; offset < len; offset += 1) {
            if (leftLower.charCodeAt(start + offset) !== rightLower.charCodeAt(offset)) {
                match = false;
                break;
            }
        }
        if (!match) continue;
        if (len >= 2 || ENDS_EAST_ASIAN.test(left[leftLen - 1]!)) return len;
    }
    return 0;
}

function stitchSeamPair(left: AreaOcrLine, right: AreaOcrLine, seamLen: number): AreaOcrLine {
    return withConfidence({
        text: left.text + right.text.slice(seamLen),
        bbox: unionBox(left.bbox, right.bbox),
    }, mergeConfidence(left.confidence, right.confidence));
}

function isSameRowVertical(a: OcrLine['bbox'], b: OcrLine['bbox']): boolean {
    return verticalOverlap(a, b) >= 0.5 * Math.min(boxHeight(a), boxHeight(b));
}

function compactLowerText(text: string): string {
    return text.replace(/\s+/gu, '').toLowerCase();
}

function matchesCompactContainedText(compactCandidate: string, compactExisting: string): boolean {
    if (compactExisting.includes(compactCandidate)) return true;
    if (compactCandidate.length < 3) return false;
    let matched = 0;
    let searchFrom = 0;
    for (const char of compactCandidate) {
        const found = compactExisting.indexOf(char, searchFrom);
        if (found >= 0) {
            matched += 1;
            searchFrom = found + 1;
        }
    }
    return matched / compactCandidate.length >= 0.8;
}

function findValidSeamOverlap(left: AreaOcrLine, right: AreaOcrLine): number {
    if (right.bbox.x1 <= left.bbox.x1) return 0;
    const overlapX = horizontalOverlap(left.bbox, right.bbox);
    if (overlapX < 0.35 * Math.min(boxHeight(left.bbox), boxHeight(right.bbox))) return 0;
    const seam = findTextSeamOverlap(left.text, right.text);
    if (seam <= 0 || seam >= right.text.length) return 0;
    const leftCharWidth = boxWidth(left.bbox) / left.text.length;
    const rightCharWidth = boxWidth(right.bbox) / right.text.length;
    const minOverlapX = Math.min(leftCharWidth, rightCharWidth) * Math.max(0.5, seam * 0.5);
    return overlapX >= minOverlapX ? seam : 0;
}

interface IndexedOcrLine {
    line: AreaOcrLine;
    height: number;
    area: number;
    compact: string | undefined;
}

function getCompact(entry: IndexedOcrLine): string {
    return (entry.compact ??= compactLowerText(entry.line.text));
}

function deduplicateHorizontalLines(lines: AreaOcrLine[]): AreaOcrLine[] {
    const byCompleteness: IndexedOcrLine[] = lines.map(line => {
        const height = boxHeight(line.bbox);
        return {line, height, area: boxWidth(line.bbox) * height, compact: undefined};
    }).sort((a, b) =>
        b.line.text.length - a.line.text.length
        || b.area - a.area
        || (b.line.confidence ?? -1) - (a.line.confidence ?? -1));
    const kept: IndexedOcrLine[] = [];
    for (const candidate of byCompleteness) {
        const candBox = candidate.line.bbox;
        const candHeight = candidate.height;
        const candArea = candidate.area;
        let matchIndex = -1;
        for (let index = 0; index < kept.length; index += 1) {
            const existing = kept[index]!;
            const existBox = existing.line.bbox;
            const vOverlap = Math.min(existBox.y1, candBox.y1) - Math.max(existBox.y0, candBox.y0);
            if (vOverlap <= 0) continue;
            const minHeight = existing.height < candHeight ? existing.height : candHeight;
            if (vOverlap < 0.5 * minHeight) continue;
            const maxHeight = existing.height > candHeight ? existing.height : candHeight;
            if (maxHeight > minHeight * 1.8) continue;
            const hOverlap = Math.min(existBox.x1, candBox.x1) - Math.max(existBox.x0, candBox.x0);
            if (hOverlap <= 0) continue;
            const minArea = existing.area < candArea ? existing.area : candArea;
            const intersection = vOverlap * hOverlap;
            if (intersection < 0.65 * minArea) continue;
            if (intersection >= 0.85 * minArea || matchesCompactContainedText(getCompact(candidate), getCompact(existing))) {
                matchIndex = index;
                break;
            }
        }
        if (matchIndex < 0) {
            kept.push(candidate);
            continue;
        }
        const existingEntry = kept[matchIndex]!;
        const existing = existingEntry.line;
        const [left, right] = existing.bbox.x0 <= candBox.x0 ? [existing, candidate.line] : [candidate.line, existing];
        if (right.bbox.x1 > left.bbox.x1) {
            const seam = findTextSeamOverlap(left.text, right.text);
            if (seam > 0 && seam < right.text.length) {
                const stitched = stitchSeamPair(left, right, seam);
                const height = boxHeight(stitched.bbox);
                kept[matchIndex] = {line: stitched, height, area: boxWidth(stitched.bbox) * height, compact: undefined};
            }
        }
    }
    const ordered = kept.map(entry => entry.line).sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    const merged: AreaOcrLine[] = [];
    // ordered 按 y0 升序，y1 在当前行 y0 之前的旧行已无法与后续任何行在垂直方向重叠。
    let activeStart = 0;
    for (const candidate of ordered) {
        const candY0 = candidate.bbox.y0;
        while (activeStart < merged.length && merged[activeStart]!.bbox.y1 <= candY0) activeStart += 1;
        let matchedIndex = -1;
        let matchedSeam = 0;
        let matchedPair: [AreaOcrLine, AreaOcrLine] | undefined;
        for (let index = activeStart; index < merged.length; index += 1) {
            const existing = merged[index]!;
            if (!isSameRowVertical(existing.bbox, candidate.bbox)) continue;
            const pair: [AreaOcrLine, AreaOcrLine] = existing.bbox.x0 <= candidate.bbox.x0
                ? [existing, candidate]
                : [candidate, existing];
            const seam = findValidSeamOverlap(pair[0], pair[1]);
            if (seam > 0) {
                matchedIndex = index;
                matchedSeam = seam;
                matchedPair = pair;
                break;
            }
        }
        if (matchedIndex < 0) {
            merged.push(candidate);
            continue;
        }
        merged[matchedIndex] = stitchSeamPair(matchedPair![0], matchedPair![1], matchedSeam);
    }
    return merged;
}

interface RowBand {
    members: AreaOcrLine[];
    y0: number;
    y1: number;
}

function mergeSameRowLines(lines: AreaOcrLine[]): AreaOcrLine[] {
    const byCenterY = [...lines].sort((a, b) =>
        (a.bbox.y0 + a.bbox.y1) / 2 - (b.bbox.y0 + b.bbox.y1) / 2
        || a.bbox.x0 - b.bbox.x0);
    const bands: RowBand[] = [];
    for (const line of byCenterY) {
        const lineHeight = boxHeight(line.bbox);
        const lineCenterY = (line.bbox.y0 + line.bbox.y1) / 2;
        let band: RowBand | undefined;
        for (let index = 0; index < bands.length; index += 1) {
            const candidate = bands[index]!;
            const bandHeight = candidate.y1 - candidate.y0;
            const minHeight = bandHeight < lineHeight ? bandHeight : lineHeight;
            const overlap = Math.min(candidate.y1, line.bbox.y1) - Math.max(candidate.y0, line.bbox.y0);
            if (overlap >= 0.5 * minHeight
                || Math.abs((candidate.y0 + candidate.y1) / 2 - lineCenterY) < 0.45 * minHeight) {
                band = candidate;
                break;
            }
        }
        if (!band) {
            bands.push({members: [line], y0: line.bbox.y0, y1: line.bbox.y1});
            continue;
        }
        band.members.push(line);
        const count = band.members.length;
        band.y0 = (band.y0 * (count - 1) + line.bbox.y0) / count;
        band.y1 = (band.y1 * (count - 1) + line.bbox.y1) / count;
    }
    const result: AreaOcrLine[] = [];
    for (const band of bands) {
        band.members.sort((a, b) => a.bbox.x0 - b.bbox.x0 || a.bbox.y0 - b.bbox.y0);
        let current = band.members[0]!;
        for (let index = 1; index < band.members.length; index += 1) {
            const next = band.members[index]!;
            const avgHeight = (boxHeight(current.bbox) + boxHeight(next.bbox)) / 2;
            const gap = next.bbox.x0 - current.bbox.x1;
            if (gap <= 1.5 * avgHeight) {
                current = withConfidence({
                    text: joinInlineText(current.text, next.text),
                    bbox: unionBox(current.bbox, next.bbox),
                }, mergeConfidence(current.confidence, next.confidence));
            } else {
                result.push(current);
                current = next;
            }
        }
        result.push(current);
    }
    return result;
}

/** 清理重叠碎片、按视觉行带合并同行片段，并在提供段落分组器时重组连续段落。 */
export function assembleAreaOcrLines(
    lines: readonly AreaOcrLine[],
    _sourceLanguage?: string,
    options?: AssembleAreaOcrOptions,
): AreaOcrLine[] {
    const cleaned: AreaOcrLine[] = [];
    for (const line of lines) {
        const text = line.text.trim();
        const {x0, y0, x1, y1} = line.bbox;
        if (!text || ![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) continue;
        const confidence = typeof line.confidence === 'number' && Number.isFinite(line.confidence) ? line.confidence : undefined;
        cleaned.push(withConfidence({
            text,
            bbox: {x0, y0, x1, y1},
            ...(line.vertical ? {vertical: true as const} : {}),
        }, confidence));
    }
    if (cleaned.length <= 1) return cleaned;

    const verticalLines = cleaned.filter(line => line.vertical === true);
    const horizontalLines = cleaned.filter(line => line.vertical !== true);
    const dedupedHorizontal = horizontalLines.length > 1 ? deduplicateHorizontalLines(horizontalLines) : horizontalLines;
    const mergedHorizontal = dedupedHorizontal.length > 1 ? mergeSameRowLines(dedupedHorizontal) : dedupedHorizontal;
    const combined = [...mergedHorizontal, ...verticalLines]
        .sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    if (!options?.groupParagraphs) return combined;

    const byRegion = new Map<AreaOcrParagraphRegion, AreaOcrLine>();
    const paragraphInputs: AreaOcrParagraphRegion[] = combined.map(line => {
        const region: AreaOcrParagraphRegion = {
            text: line.text,
            bbox: {...line.bbox},
            ...(line.vertical ? {vertical: true as const} : {}),
        };
        byRegion.set(region, line);
        return region;
    });
    return options.groupParagraphs(paragraphInputs).map(region => {
        const original = byRegion.get(region);
        if (original) return original;
        const confidences = combined
            .filter(member => member.confidence !== undefined
                && member.bbox.x0 >= region.bbox.x0
                && member.bbox.y0 >= region.bbox.y0
                && member.bbox.x1 <= region.bbox.x1
                && member.bbox.y1 <= region.bbox.y1)
            .map(member => member.confidence!);
        const confidence = confidences.length > 0
            ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length
            : undefined;
        return withConfidence({
            text: region.text,
            bbox: {...region.bbox},
            ...(region.vertical ? {vertical: true as const} : {}),
        }, confidence);
    });
}
