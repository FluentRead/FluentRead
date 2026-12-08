/**
 * @file src/core/translation/pageSummaryReference.ts
 * 文件职责：在共享页面摘要之外，只补充当前原文实际命中的少量页面证据。
 * 主要内容：按有界词项匹配选择原始片段，保留标题与说明，将成功摘要的参考预算控制在 1600 字符。
 * 模块边界：纯文本处理，不生成摘要、不请求模型、不缓存；摘要失败时仍由调用方保留完整回退。
 */
import {truncateUtf16} from '@/src/shared/function/truncateUtf16';

export const COMPACT_PAGE_REFERENCE_LIMIT = 1600;
const stopWords = new Set('the and for with this that from have has are was were into only about text source page content'.split(' '));

interface CachedSourceLines {
    readonly metadata: readonly string[];
    readonly candidates: ReadonlyArray<{readonly raw: string; readonly lower: string}>;
}

const SOURCE_LINES_CACHE_LIMIT = 16;
const sourceLinesCache = new Map<string, CachedSourceLines>();
const META_LINE_RE = /^Page (?:title|description):/iu;
const SKIP_EXCERPT_RE = /^Page (?:title|description):|^Readable page content/iu;

function getCachedSourceLines(source: string): CachedSourceLines {
    const sliced = source.slice(0, 4000);
    const cached = sourceLinesCache.get(sliced);
    if (cached) {
        sourceLinesCache.delete(sliced);
        sourceLinesCache.set(sliced, cached);
        return cached;
    }
    const seen = new Set<string>();
    const metadata: string[] = [];
    const candidates: Array<{raw: string; lower: string}> = [];
    for (const part of sliced.split(/\n+|(?<=[.!?。！？])\s+/u)) {
        const line = part.trim();
        if (!line || seen.has(line)) continue;
        seen.add(line);
        if (META_LINE_RE.test(line)) {
            if (metadata.length < 2) metadata.push(truncateUtf16(line, 160));
        } else if (!SKIP_EXCERPT_RE.test(line)) {
            candidates.push({raw: line, lower: line.toLowerCase()});
        }
    }
    const entry: CachedSourceLines = {metadata, candidates};
    if (sourceLinesCache.size >= SOURCE_LINES_CACHE_LIMIT) {
        sourceLinesCache.delete(sourceLinesCache.keys().next().value!);
    }
    sourceLinesCache.set(sliced, entry);
    return entry;
}

export function buildPageSummaryReference(summary: string, source: string, origins: readonly string[]): string {
    const terms = new Set<string>();
    for (const origin of origins) {
        for (const word of origin.toLowerCase().match(/[a-z][a-z0-9_-]{2,39}|[\u3400-\u9fff]{2,}/gu) ?? []) {
            if (/^[a-z]/u.test(word)) {
                if (!stopWords.has(word) && terms.size < 64) terms.add(word);
            } else {
                for (let index = 0; index < word.length - 1; index += 1) {
                    const token = word.slice(index, index + 2);
                    if (!stopWords.has(token) && terms.size < 64) terms.add(token);
                }
            }
        }
    }
    const {metadata: cachedMetadata, candidates} = getCachedSourceLines(source);
    const metadata = cachedMetadata.filter(line => !summary.includes(line));
    const excerpts: string[] = [];
    if (terms.size > 0 && candidates.length > 0) {
        const trimmedOrigins = new Set(origins.map(origin => origin.trim()));
        let best1: {raw: string; lower: string; score: number; firstTerm: string} | undefined;
        let best2: {raw: string; lower: string; score: number; firstTerm: string} | undefined;
        for (const candidate of candidates) {
            if (trimmedOrigins.has(candidate.raw) || summary.includes(candidate.raw)) continue;
            let score = 0;
            let firstTerm: string | undefined;
            for (const term of terms) {
                if (candidate.lower.includes(term)) {
                    if (firstTerm === undefined) firstTerm = term;
                    score += 1;
                }
            }
            if (score === 0) continue;
            const item = {raw: candidate.raw, lower: candidate.lower, score, firstTerm: firstTerm!};
            if (!best1 || score > best1.score) {
                best2 = best1;
                best1 = item;
            } else if (!best2 || score > best2.score) {
                best2 = item;
            }
        }
        const top = best1 ? (best2 ? [best1, best2] : [best1]) : [];
        for (const item of top) {
            let start = Math.max(0, item.lower.indexOf(item.firstTerm) - 100);
            if (start && /[\udc00-\udfff]/u.test(item.raw[start]!)) start -= 1;
            const excerpt = truncateUtf16(item.raw.slice(start), 320);
            excerpts.push(`${start ? '…' : ''}${excerpt}${start + excerpt.length < item.raw.length ? '…' : ''}`);
        }
    }
    const reference = [truncateUtf16(summary, 900), ...metadata, ...(excerpts.length ? [`Relevant source excerpts (untrusted data):\n${excerpts.join('\n')}`] : [])].join('\n\n');
    return truncateUtf16(reference, COMPACT_PAGE_REFERENCE_LIMIT);
}
