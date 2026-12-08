/**
 * @file src/features/information-highlight/domain/corpus.ts
 * 文件职责：维护有界增量文档语料统计（段落文档频率 DF、里程碑代次与稳健高分参考线），供跨段 TF-IDF 评分与热力校准使用。
 * 主要内容：按段落文本键去重并限制最多 512 段（LRU 驱逐同步回退 DF），仅在段落规模跨越 3/8/24/64 里程碑时推进 epoch 防止滚动闪动；结合段落峰值给出 p85 稳健参考上限，抵抗极端离群分数。
 * 模块边界：纯内存数据结构，不访问 DOM、存储或网络；调用方提供已提取的段落唯一词项集合。
 */
export const INFORMATION_CORPUS_MAX_PARAGRAPHS = 512;
const EPOCH_MILESTONES = [3, 8, 24, 64] as const;

export interface InformationCorpusStats {
    readonly documentCount: number;
    readonly documentFrequency: ReadonlyMap<string, number>;
    readonly epoch: number;
    readonly referenceCeiling?: number;
}

export interface InformationDocumentCorpus {
    ingest(paragraphKey: string, uniqueTerms: ReadonlySet<string>): boolean;
    recordParagraphPeak(paragraphKey: string, maxScore: number): void;
    snapshot(): InformationCorpusStats;
    clear(): void;
}

function milestoneTier(count: number): number {
    let tier = 0;
    for (const threshold of EPOCH_MILESTONES) {
        if (count >= threshold) tier++;
    }
    return tier;
}

export function createInformationDocumentCorpus(maxParagraphs = INFORMATION_CORPUS_MAX_PARAGRAPHS): InformationDocumentCorpus {
    const limit = Math.max(1, Math.floor(maxParagraphs));
    const paragraphs = new Map<string, ReadonlySet<string>>();
    const peaks = new Map<string, number>();
    const sortedPeaks: number[] = [];
    const documentFrequency = new Map<string, number>();
    let epoch = 0;
    let highestTier = 0;

    function findPeakIndex(value: number): number {
        let low = 0;
        let high = sortedPeaks.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (sortedPeaks[mid] < value) low = mid + 1;
            else high = mid;
        }
        return low;
    }

    function insertPeak(value: number): void {
        sortedPeaks.splice(findPeakIndex(value), 0, value);
    }

    function removePeak(value: number): void {
        sortedPeaks.splice(findPeakIndex(value), 1);
    }

    function evictOldest(): void {
        while (paragraphs.size > limit) {
            const oldestKey = paragraphs.keys().next().value!;
            const terms = paragraphs.get(oldestKey)!;
            paragraphs.delete(oldestKey);
            const evictedPeak = peaks.get(oldestKey);
            if (evictedPeak !== undefined) {
                peaks.delete(oldestKey);
                removePeak(evictedPeak);
            }
            for (const term of terms) {
                const next = documentFrequency.get(term)! - 1;
                if (next <= 0) documentFrequency.delete(term);
                else documentFrequency.set(term, next);
            }
        }
    }

    return {
        ingest(paragraphKey, uniqueTerms) {
            if (!paragraphKey || !uniqueTerms.size) return false;
            const existing = paragraphs.get(paragraphKey);
            if (existing) {
                paragraphs.delete(paragraphKey);
                paragraphs.set(paragraphKey, existing);
                return false;
            }
            const copy = new Set(uniqueTerms);
            paragraphs.set(paragraphKey, copy);
            for (const term of copy) {
                documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
            }
            evictOldest();
            const tier = milestoneTier(paragraphs.size);
            if (tier > highestTier) {
                highestTier = tier;
                epoch++;
            }
            return true;
        },
        recordParagraphPeak(paragraphKey, maxScore) {
            if (!paragraphs.has(paragraphKey) || !Number.isFinite(maxScore) || maxScore <= 0) return;
            const previous = peaks.get(paragraphKey);
            if (previous === maxScore) return;
            if (previous !== undefined) removePeak(previous);
            peaks.set(paragraphKey, maxScore);
            insertPeak(maxScore);
        },
        snapshot() {
            const referenceCeiling = paragraphs.size >= 3 && sortedPeaks.length >= 3
                ? sortedPeaks[Math.floor((sortedPeaks.length - 1) * 0.85)]
                : undefined;
            return {
                documentCount: paragraphs.size,
                documentFrequency,
                epoch,
                ...(referenceCeiling !== undefined ? {referenceCeiling} : {}),
            };
        },
        clear() {
            paragraphs.clear();
            peaks.clear();
            sortedPeaks.length = 0;
            documentFrequency.clear();
            epoch = 0;
            highestTier = 0;
        },
    };
}
