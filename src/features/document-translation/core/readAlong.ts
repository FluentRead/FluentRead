/**
 * @file src/features/document-translation/core/readAlong.ts
 * 文件职责：定义文档与电子书听读同步（Read-Along）的纯领域句段队列构建器、轨道筛选规则、语言推断及倍速规范化算法。
 * 主要内容：将已解析文档片段与译文按「原文 / 译文 / 原译交替」轨道切分为确定性的句级 ReadAlongUtterance 序列，优先复用原生 Intl.Segmenter 分句并附纯正则回退；为 EPUB 章节自动附带规范 EPUB CFI 定位与页码/章节归属，提供上下句索引步进与会话快照辅助函数。
 * 模块边界：本文件属于无副作用的纯算法层，不操作 DOM、不创建 AudioContext 或 browser.runtime.Port；跨文档高亮与播放桥接由 ui/readAlongHighlight.ts 与 app 层运行时负责。
 */

import {buildEpubCfiFromSpineSegment} from '@/src/core/epub/cfi';
import type {SpeechProgress} from '@/src/core/tts/speechProgress';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import type {ParsedDocument} from './document';

export type ReadAlongTrack = 'source' | 'translated' | 'bilingual-alternating';
export type ReadAlongPhase = 'idle' | 'preparing' | 'buffering' | 'playing' | 'paused' | 'error';
export type ReadAlongBackendLabel = 'kokoro-webgpu' | 'kokoro-wasm' | 'web-speech';

export const READ_ALONG_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export interface ReadAlongUtterance {
    readonly utteranceId: string;
    readonly segmentIndex: number;
    readonly chapterIndex?: number;
    readonly pageNumber?: number;
    readonly cfi?: string;
    readonly role: 'source' | 'translated';
    readonly text: string;
    readonly language: string;
    readonly charOffsetInSegment: number;
}

export interface ReadAlongStateSnapshot {
    readonly phase: ReadAlongPhase;
    readonly track: ReadAlongTrack;
    readonly rate: number;
    readonly followViewport: boolean;
    readonly activeIndex: number;
    readonly totalCount: number;
    readonly activeUtterance?: ReadAlongUtterance;
    readonly progress?: SpeechProgress;
    readonly backendLabel?: ReadAlongBackendLabel;
    readonly errorMessage?: string;
}

export interface BuildReadAlongQueueOptions {
    readonly track: ReadAlongTrack;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly chapterIndex?: number;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const READABLE_LETTER_RE = /\p{L}/u;
const SENTENCE_FALLBACK_RE = /[^.!?。！？\n]+(?:[.!?。！？]+["”’)\]]*|\n|$)/gu;

/** 规范化听读倍速并钳制在 0.75x–2.0x 合法区间内。 */
export function normalizeReadAlongRate(rate: unknown): number {
    if (typeof rate !== 'number' || !Number.isFinite(rate)) return 1;
    const clamped = Math.min(2, Math.max(0.75, rate));
    return Math.round(clamped * 100) / 100;
}

/** 根据显式语言设置与文本字符脚本推断用于朗读的语言标识（中/英自动识别）。 */
export function resolveReadAlongLanguage(configured: string | undefined, text: string): string {
    const normalized = typeof configured === 'string' ? configured.trim().toLowerCase() : '';
    if (normalized && normalized !== 'auto') return normalized;
    return CJK_CHAR_RE.test(text) ? 'zh-CN' : 'en-US';
}

interface SplitSentenceSlice {
    readonly text: string;
    readonly offset: number;
}

/** 合并仅含序号或标点的孤立分片（如 `1.`、`2.1.`），避免朗读队列与预览条出现无意义断片。 */
function mergeNonReadableSentenceFragments(slices: readonly SplitSentenceSlice[], sourceText: string): SplitSentenceSlice[] {
    if (slices.length <= 1) return [...slices];
    const merged: SplitSentenceSlice[] = [];
    let pending: SplitSentenceSlice | null = null;
    for (const slice of slices) {
        if (!READABLE_LETTER_RE.test(slice.text)) {
            pending = pending
                ? {text: sourceText.slice(pending.offset, slice.offset + slice.text.length).trim(), offset: pending.offset}
                : slice;
            continue;
        }
        if (pending) {
            merged.push({
                text: sourceText.slice(pending.offset, slice.offset + slice.text.length).trim(),
                offset: pending.offset,
            });
            pending = null;
        } else {
            merged.push(slice);
        }
    }
    if (pending) {
        if (merged.length > 0) {
            const last = merged[merged.length - 1]!;
            merged[merged.length - 1] = {
                text: sourceText.slice(last.offset, pending.offset + pending.text.length).trim(),
                offset: last.offset,
            };
        } else {
            merged.push(pending);
        }
    }
    return merged;
}

/** 优先使用原生 Intl.Segmenter 分句，低环境自动退回标点正则分句；保留精确段内字符偏移并合并孤立序号分片。 */
export function splitTextIntoReadAlongSentences(text: string, language: string): SplitSentenceSlice[] {
    if (!text.trim()) return [];
    const results: SplitSentenceSlice[] = [];
    const segmenterCtor = (globalThis as {Intl?: {Segmenter?: typeof Intl.Segmenter}}).Intl?.Segmenter;
    if (typeof segmenterCtor === 'function') {
        try {
            const segmenter = new segmenterCtor(language || 'en', {granularity: 'sentence'});
            for (const item of segmenter.segment(text)) {
                const raw = item.segment;
                const trimmed = raw.trim();
                if (!trimmed) continue;
                const leading = raw.indexOf(trimmed);
                results.push({text: trimmed, offset: item.index + leading});
            }
            if (results.length > 0) return mergeNonReadableSentenceFragments(results, text);
        } catch {
            // 非法 locale 时退回正则分句。
        }
    }
    for (const match of text.matchAll(SENTENCE_FALLBACK_RE)) {
        const raw = match[0];
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const leading = raw.indexOf(trimmed);
        results.push({text: trimmed, offset: match.index + leading});
    }
    return mergeNonReadableSentenceFragments(results, text);
}

function stripReadableMarkers(text: string): string {
    return text.replace(/<\/?g\d+\/?>/gu, '').replace(/<[^>]+>/gu, '').replace(/\s+/gu, ' ').trim();
}

/** 根据文档结构、译文数组与听读轨道构建确定性的句级朗读队列。 */
export function buildReadAlongQueue(
    document: ParsedDocument,
    translations: readonly string[],
    options: BuildReadAlongQueueOptions,
): ReadAlongUtterance[] {
    let startSegment = 0;
    let endSegment = document.segments.length;
    const epubChapter = document.binary?.kind === 'epub' && options.chapterIndex !== undefined
        ? document.binary.chapters[options.chapterIndex]
        : undefined;
    if (epubChapter) {
        startSegment = Math.max(0, epubChapter.segmentOffset);
        endSegment = Math.min(document.segments.length, epubChapter.segmentOffset + epubChapter.segmentCount);
    }

    const pageBySegment = new Map<number, number>();
    if (document.binary?.kind === 'pdf') {
        for (const page of document.binary.pages) {
            for (const segmentIndex of page.segmentIndexes) {
                pageBySegment.set(segmentIndex, page.pageNumber);
            }
        }
    }

    const queue: ReadAlongUtterance[] = [];
    for (let index = startSegment; index < endSegment; index += 1) {
        const segment = document.segments[index];
        if (!segment) continue;
        const sourceClean = stripReadableMarkers(segment.source);
        const rawTranslation = translations[segment.id] ?? '';
        const translationClean = stripReadableMarkers(rawTranslation);
        const hasTranslation = translationClean.length > 0 && hasDistinctTranslation(sourceClean, translationClean);
        const chapterIndex = epubChapter ? options.chapterIndex : undefined;
        const pageNumber = pageBySegment.get(segment.id);
        const cfi = epubChapter
            ? buildEpubCfiFromSpineSegment(options.chapterIndex!, index - epubChapter.segmentOffset)
            : undefined;

        const pushRole = (role: 'source' | 'translated', content: string, langPref: string) => {
            if (!content) return;
            const language = resolveReadAlongLanguage(langPref, content);
            const sentences = splitTextIntoReadAlongSentences(content, language);
            sentences.forEach((sentence, sentenceIdx) => {
                queue.push({
                    utteranceId: `${segment.id}:${sentenceIdx}:${role}`,
                    segmentIndex: segment.id,
                    ...(chapterIndex !== undefined ? {chapterIndex} : {}),
                    ...(pageNumber !== undefined ? {pageNumber} : {}),
                    ...(cfi !== undefined ? {cfi} : {}),
                    role,
                    text: sentence.text,
                    language,
                    charOffsetInSegment: sentence.offset,
                });
            });
        };

        if (options.track === 'source') {
            pushRole('source', sourceClean, options.sourceLanguage);
        } else if (options.track === 'translated') {
            pushRole(hasTranslation ? 'translated' : 'source', hasTranslation ? translationClean : sourceClean, hasTranslation ? options.targetLanguage : options.sourceLanguage);
        } else {
            pushRole('source', sourceClean, options.sourceLanguage);
            if (hasTranslation) pushRole('translated', translationClean, options.targetLanguage);
        }
    }
    return queue;
}

/** 计算上下句合法步进索引，确保始终处于 `[0, totalCount - 1]` 范围内。 */
export function stepReadAlongIndex(currentIndex: number, delta: -1 | 1, totalCount: number): number {
    if (totalCount <= 0) return -1;
    const base = currentIndex < 0 ? 0 : currentIndex;
    return Math.max(0, Math.min(totalCount - 1, base + delta));
}
