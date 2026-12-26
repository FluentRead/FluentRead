/**
 * @file src/core/translation/subtitleContext.ts
 * 文件职责：为字幕翻译生成有界、按原时间顺序排列的相邻 cue 参考。
 * 主要内容：识别带时间轴的片段，单条与非连续批次保留前后六条与1200字符上限；连续多条批次压缩连续锚点范围并收紧至两端各两条邻句与600字符上限（单条参考最多160字符），消除批内已包含对白的重复提示词开销，同时拦截超量锚点请求。
 * 模块边界：只读取结构化原文与位置，不合并、修改字幕或时间戳，不调用模型、缓存、文件解析或浏览器 API。
 */
export const SUBTITLE_CONTEXT_LIMIT = 1_200;
const CONSECUTIVE_SUBTITLE_CONTEXT_LIMIT = 600;
const SINGLE_NEIGHBOR_RADIUS = 6;
const CONSECUTIVE_NEIGHBOR_RADIUS = 2;
const SUBTITLE_REFERENCE_TEXT_LIMIT = 160;
const ANCHOR_HEADER_PREFIX = 'Context anchor cue positions: ';

export interface SubtitleContextCue {
    id: number;
    source: string;
    timeStart?: string;
    timeEnd?: string;
}

export function isTimedSubtitleCue(cue: SubtitleContextCue): boolean {
    return Boolean(cue.timeStart && cue.timeEnd);
}

function formatAnchorPositions(sortedIndexes: readonly number[]): string {
    const ranges: string[] = [];
    let start = sortedIndexes[0]!;
    let end = start;
    const flush = () => {
        if (end - start >= 2) ranges.push(`${start + 1}-${end + 1}`);
        else if (start === end) ranges.push(String(start + 1));
        else ranges.push(`${start + 1}, ${end + 1}`);
    };
    for (let i = 1; i < sortedIndexes.length; i += 1) {
        const current = sortedIndexes[i]!;
        if (current === end + 1) {
            end = current;
            continue;
        }
        flush();
        start = current;
        end = current;
    }
    flush();
    return ranges.join(', ');
}

export function buildSubtitleContext(
    segments: readonly SubtitleContextCue[],
    batch: readonly SubtitleContextCue[],
    positions: ReadonlyMap<number, number>,
): string | undefined {
    if (!batch.length || batch.some(cue => !isTimedSubtitleCue(cue))) return undefined;
    const indexes = batch.map(cue => positions.get(cue.id)).filter((index): index is number => index !== undefined);
    if (indexes.length !== batch.length) return undefined;
    const rawHeaderLength = ANCHOR_HEADER_PREFIX.length + 1
        + indexes.reduce((sum, index, i) => sum + String(index + 1).length + (i > 0 ? 2 : 0), 0);
    if (rawHeaderLength >= SUBTITLE_CONTEXT_LIMIT) return undefined;
    const uniqueSorted = [...new Set(indexes)].sort((left, right) => left - right);
    const first = uniqueSorted[0]!;
    const last = uniqueSorted[uniqueSorted.length - 1]!;
    const requested = new Set(uniqueSorted);
    const isConsecutiveBatch = uniqueSorted.length >= 2 && last - first === uniqueSorted.length - 1;
    const contextLimit = isConsecutiveBatch ? CONSECUTIVE_SUBTITLE_CONTEXT_LIMIT : SUBTITLE_CONTEXT_LIMIT;
    const neighborRadius = isConsecutiveBatch ? CONSECUTIVE_NEIGHBOR_RADIUS : SINGLE_NEIGHBOR_RADIUS;
    const header = `${ANCHOR_HEADER_PREFIX}${formatAnchorPositions(uniqueSorted)}\n`;
    const candidates = [first, last];
    const anchors = isConsecutiveBatch ? [first, last] : uniqueSorted;
    for (let distance = 1; distance <= neighborRadius; distance += 1) {
        for (const index of anchors) for (const neighbor of [index - distance, index + distance]) {
            if (!requested.has(neighbor)) candidates.push(neighbor);
        }
    }
    const selected: Array<{index: number; text: string}> = [];
    const seen = new Set<number>();
    let length = header.length;
    for (const index of candidates) {
        if (seen.has(index)) continue;
        seen.add(index);
        const cue = segments[index];
        if (!cue || !isTimedSubtitleCue(cue) || !cue.source.trim()) continue;
        const prefix = `[cue ${index + 1} | ${cue.timeStart} --> ${cue.timeEnd}]\n`;
        const available = contextLimit - length - prefix.length - 2;
        if (available <= 0) continue;
        const text = prefix + cue.source.trim().slice(0, Math.min(available, SUBTITLE_REFERENCE_TEXT_LIMIT));
        selected.push({index, text});
        length += text.length + 2;
    }
    if (!selected.length) return undefined;
    return header + selected.sort((left, right) => left.index - right.index).map(item => item.text).join('\n\n');
}
