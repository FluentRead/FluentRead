/**
 * @file src/features/area-translation/core/ocrTextAssembly.ts
 * 文件职责：在圈选本地 OCR 返回最终原文前执行纯几何去重、同行拼接与可选段落重组，消除碎行、重叠回显与多栏串行。
 * 主要内容：提供 assembleAreaOcrLines 纯函数，依次过滤空白或非法坐标行、清除高重叠包含碎片并拼接同行重叠接缝文字、按视觉行带聚合并以东亚字界感知规则合并同行内邻近片段同时保留多栏间距，再在调用方注入段落分组器时复用共享段落策略重组连续正文并保留置信度契约。
 * 模块边界：本文件仅包含无副作用的纯文本与坐标算法，不访问 DOM、Canvas、配置或网络，也不跨 feature 导入图片翻译内部实现，段落策略通过可选回调在调用边界注入。
 */
import type {OcrLine} from '@/src/shared/image/types';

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

function boxArea(box: OcrLine['bbox']): number {
    return boxWidth(box) * boxHeight(box);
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
    const maxLen = Math.min(leftLower.length, rightLower.length);
    for (let len = maxLen; len >= 1; len -= 1) {
        if (leftLower.slice(leftLower.length - len) !== rightLower.slice(0, len)) continue;
        if (len >= 2 || ENDS_EAST_ASIAN.test(left.slice(left.length - 1))) return len;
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

function matchesContainedText(candidateText: string, existingText: string): boolean {
    const compactCandidate = candidateText.replace(/\s+/gu, '').toLowerCase();
    const compactExisting = existingText.replace(/\s+/gu, '').toLowerCase();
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

function deduplicateHorizontalLines(lines: AreaOcrLine[]): AreaOcrLine[] {
    const byCompleteness = [...lines].sort((a, b) =>
        b.text.length - a.text.length
        || boxArea(b.bbox) - boxArea(a.bbox)
        || (b.confidence ?? -1) - (a.confidence ?? -1));
    const kept: AreaOcrLine[] = [];
    for (const candidate of byCompleteness) {
        const matchIndex = kept.findIndex(existing => {
            if (!isSameRowVertical(existing.bbox, candidate.bbox)) return false;
            const existingHeight = boxHeight(existing.bbox);
            const candidateHeight = boxHeight(candidate.bbox);
            if (Math.max(existingHeight, candidateHeight) > Math.min(existingHeight, candidateHeight) * 1.8) return false;
            const minArea = Math.min(boxArea(existing.bbox), boxArea(candidate.bbox));
            const intersection = verticalOverlap(existing.bbox, candidate.bbox) * horizontalOverlap(existing.bbox, candidate.bbox);
            if (intersection < 0.65 * minArea) return false;
            return intersection >= 0.85 * minArea || matchesContainedText(candidate.text, existing.text);
        });
        if (matchIndex < 0) {
            kept.push(candidate);
            continue;
        }
        const existing = kept[matchIndex]!;
        const [left, right] = existing.bbox.x0 <= candidate.bbox.x0 ? [existing, candidate] : [candidate, existing];
        if (right.bbox.x1 > left.bbox.x1) {
            const seam = findTextSeamOverlap(left.text, right.text);
            if (seam > 0 && seam < right.text.length) {
                kept[matchIndex] = stitchSeamPair(left, right, seam);
            }
        }
    }
    const ordered = kept.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    const merged: AreaOcrLine[] = [];
    for (const candidate of ordered) {
        let matchedIndex = -1;
        let matchedSeam = 0;
        let matchedPair: [AreaOcrLine, AreaOcrLine] | undefined;
        for (let index = 0; index < merged.length; index += 1) {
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
        const band = bands.find(candidate => {
            const bandHeight = candidate.y1 - candidate.y0;
            const minHeight = Math.min(bandHeight, lineHeight);
            const overlap = Math.max(0, Math.min(candidate.y1, line.bbox.y1) - Math.max(candidate.y0, line.bbox.y0));
            const bandCenterY = (candidate.y0 + candidate.y1) / 2;
            return overlap >= 0.5 * minHeight || Math.abs(bandCenterY - lineCenterY) < 0.45 * minHeight;
        });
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
