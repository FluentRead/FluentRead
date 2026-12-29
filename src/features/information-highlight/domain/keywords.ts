/**
 * @file src/features/information-highlight/domain/keywords.ts
 * 文件职责：以可解释的纯本地跨段 TF-IDF 与词项形态规则生成信息高亮候选，不依赖语言模型、词典下载或网络服务。
 * 主要内容：缓存标准词分段器并提供有界后备分词，单遍提取段落词项统计，结合跨段平滑收缩 TF-IDF、常用字/英文词频稀缺度（含拉丁重音折算）、数字/缩写/驼峰技术词/引号与括号强调、句中专名、段首句倾向与段内重复降权生成评分；提供多段协同评分 scoreInformationDocument 与预对齐快速选区路径。
 * 模块边界：纯文本算法，不读取 DOM、不写配置、不导入浏览器平台；调用方负责文本规模、页面所有权和原生 Range 绘制。
 */
import type {InformationHighlightDensity} from '@/src/core/config/informationHighlight';
import type {InformationHighlightResult, InformationHighlightSpan} from '../protocol';
import {createInformationDocumentCorpus, type InformationCorpusStats} from './corpus';
import {COMMON_ENGLISH_WORDS, COMMON_HAN_CHARACTERS, TRADITIONAL_SIMPLIFIED_PAIRS} from './frequencyData';
import {informationGraphemeBoundaries} from './textBoundaries';

const stopWords = new Set(('a an and are as at be been but by can could did do does for from had has have he her here him his how i if in into is it its me more most my no nor not of on one or our out she so some than that the their them then there these they this those to too up us was we were what when where which who will with would you your ' +
    'about after all also any because before being between both down each even just like many may much must only other over same should such through under very well while without ' +
    '的 地 得 了 着 过 是 在 和 与 及 或 而 但 为 于 对 从 到 把 被 让 给 有 无 不 也 都 就 很 更 最 一 个 这 那 这些 那些 我 我们 你 你们 他 她 它 他们 什么 怎么 因为 所以 可以 可能 ' +
    '一个 一种 一样 没有 这个 那个 这样 那样 这种 时候 已经 还是 就是 但是 而且 以及 或者 如果 通过 进行 其它 其他 自己 非常 比较 应该 需要 对于 关于 并且 然后 现在 之间 之后 之前 以后 以前 其中 由于 因此 甚至 特别 几乎 越 ' +
    'こと もの ため よう これ それ あれ から まで について による として ている した する ある いる なる できる ない ます です ' +
    '있는 하는 되는 그리고 하지만 때문에 통해 대한 위한 에서 으로 입니다 습니다').split(/\s+/u));

const ENCLOSING_PAIRS: Readonly<Record<string, string>> = {
    '“': '”',
    '「': '」',
    '『': '』',
    '《': '》',
    '"': '"',
    '(': ')',
    '（': '）',
};

const IDEOGRAPHIC = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL = /^\p{Script=Hangul}/u;
const LATIN_WORD = /^\p{Script=Latin}+$/u;
const HIRAGANA_RE = /\p{Script=Hiragana}/u;
const HAN_RE = /\p{Script=Han}/u;
const SINGLE_HAN_RE = /^\p{Script=Han}$/u;
const COMBINING_MARKS_RE = /\p{M}/gu;
const ENGLISH_IES_IED_RE = /(?:ies|ied)$/u;
const ENGLISH_SUFFIX_RE = /(?:ing|ed|es|ly|s|d)$/u;
const ENGLISH_ING_ED_RE = /(?:ing|ed)$/u;
const LEAD_BREAK_RE = /[.!?。！？\n]/u;
const DIGIT_RE = /\p{N}/u;
const UPPER_ACRONYM_RE = /^\p{Lu}[\p{Lu}\p{N}]+$/u;
const CAMEL_CASE_RE = /\p{Ll}\p{Lu}|\p{Lu}{2,}\p{Ll}/u;
const UPPER_START_RE = /^\p{Lu}/u;
const MID_SENTENCE_PREV_RE = /[^\s.!?。！？:：\n]\s+$/u;

// 常用字表只用来估计“这个词是否由常见字组成”，不是词典，也不表示词义的重要性；查表和查虚词表前先把繁体折算为简体，首次评分时惰性构建。
let cachedHanRank: Map<string, number> | undefined;
let cachedSimplified: Map<string, string> | undefined;
let cachedEnglishRank: Map<string, number> | undefined;

function getHanRank(): Map<string, number> {
    if (!cachedHanRank) {
        cachedHanRank = new Map();
        [...COMMON_HAN_CHARACTERS].forEach((character, index) => cachedHanRank!.set(character, index));
    }
    return cachedHanRank;
}

function getSimplifiedMap(): Map<string, string> {
    if (!cachedSimplified) {
        cachedSimplified = new Map();
        for (let index = 0; index < TRADITIONAL_SIMPLIFIED_PAIRS.length; index += 2) {
            cachedSimplified.set(TRADITIONAL_SIMPLIFIED_PAIRS[index], TRADITIONAL_SIMPLIFIED_PAIRS[index + 1]);
        }
    }
    return cachedSimplified;
}

function getEnglishRank(): Map<string, number> {
    if (!cachedEnglishRank) {
        cachedEnglishRank = new Map(COMMON_ENGLISH_WORDS.split(' ').map((word, index) => [word, index]));
    }
    return cachedEnglishRank;
}

function isAsciiString(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) >= 128) return false;
    return true;
}

const NON_ASCII_WHITESPACE_RE = /\s/u;

/** 零拷贝统计非空白 UTF-16 字符数，避免 selectInformationSpans 为整段分配正则替换副本。 */
function nonWhitespaceLength(text: string): number {
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code === 32 || (code >= 9 && code <= 13)) continue;
        if (code >= 0x00a0 && NON_ASCII_WHITESPACE_RE.test(text[i]!)) continue;
        count += 1;
    }
    return count;
}

/** 快速词项小写化：纯 CJK/假名/韩文或无大写 ASCII 零分配直返，避免 locale 查找开销。 */
function fastLowerKey(segment: string): string {
    let hasUpper = false;
    for (let i = 0; i < segment.length; i += 1) {
        const code = segment.charCodeAt(i);
        if (code >= 65 && code <= 90) {
            hasUpper = true;
        } else if (code >= 128 && (code < 0x3000 || code > 0xd7af)) {
            return segment.toLowerCase();
        }
    }
    return hasUpper ? segment.toLowerCase() : segment;
}

function codePointLength(value: string): number {
    if (isAsciiString(value)) return value.length;
    let count = 0;
    for (const _ of value) count += 1;
    return count;
}

function fold(key: string): string {
    const simplified = getSimplifiedMap();
    let changed = false;
    for (const character of key) {
        if (simplified.has(character)) { changed = true; break; }
    }
    if (!changed) return key;
    let out = '';
    for (const character of key) out += simplified.get(character) ?? character;
    return out;
}

/** 用字越少见数值越高（0–1.1）：常用字按字表位次开方，平假名多为虚词和词尾，片假名多为外来语，字表以外的汉字最少见。 */
function characterRarity(key: string): number {
    const hanRank = getHanRank();
    let sum = 0, count = 0;
    for (const character of key) {
        const rank = hanRank.get(character);
        sum += rank !== undefined ? Math.sqrt(rank / hanRank.size) : HIRAGANA_RE.test(character) ? 0.1 : HAN_RE.test(character) ? 1.1 : 0.8;
        count++;
    }
    return sum / count;
}

/** 英文/拉丁词越少见数值越高（0–1）：先剥离重音组合符再查原形及常见词尾；词表以外的词最少见。 */
function englishRarity(key: string): number {
    const englishRank = getEnglishRank();
    const ascii = isAsciiString(key) ? key : key.normalize('NFD').replace(COMBINING_MARKS_RE, '');
    let rank = englishRank.get(ascii);
    if (rank === undefined && (ascii.endsWith('ies') || ascii.endsWith('ied'))) rank = englishRank.get(ascii.replace(ENGLISH_IES_IED_RE, 'y'));
    if (rank === undefined) rank = englishRank.get(ascii.replace(ENGLISH_SUFFIX_RE, ''));
    if (rank === undefined && (ascii.endsWith('ing') || ascii.endsWith('ed'))) rank = englishRank.get(ascii.replace(ENGLISH_ING_ED_RE, 'e'));
    return rank === undefined ? 1 : Math.sqrt(rank / englishRank.size) * 0.8;
}

let cachedWordSegmenterCtor: typeof Intl.Segmenter | undefined;
let cachedWordSegmenter: Intl.Segmenter | undefined;

function getWordSegmenter(): Intl.Segmenter | undefined {
    const Segmenter = Intl.Segmenter;
    if (typeof Segmenter !== 'function') return undefined;
    if (cachedWordSegmenterCtor !== Segmenter) {
        cachedWordSegmenterCtor = Segmenter;
        cachedWordSegmenter = new Segmenter(undefined, {granularity: 'word'});
    }
    return cachedWordSegmenter;
}

export interface InformationWordSpan {start: number; end: number; key: string}

export interface ExtractedInformationParagraph {
    readonly candidates: readonly InformationWordSpan[];
    readonly counts: ReadonlyMap<string, number>;
    readonly uniqueTerms: ReadonlySet<string>;
}

/** 返回原文的标准词项坐标，供规则评分、热力绘制和设置预览共同分词。 */
export function informationWordSpans(text: string): InformationWordSpan[] {
    const candidates: InformationWordSpan[] = [];
    const segmenter = getWordSegmenter();
    if (segmenter) {
        for (const part of segmenter.segment(text)) {
            if (part.isWordLike) candidates.push({start: part.index, end: part.index + part.segment.length, key: fastLowerKey(part.segment)});
        }
    } else {
        // 后备只按原文匹配；连续汉字拆成双字单位，避免把整句误作一个词或更改原文。
        for (const match of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’_-][\p{L}\p{N}\p{M}]+)*/gu)) {
            const start = match.index!;
            if (/^[\p{Script=Han}]+$/u.test(match[0])) {
                let offset = 0;
                const characters = [...match[0]];
                for (let i = 0; i < characters.length; i += 2) {
                    const key = characters.slice(i, i + 2).join('');
                    candidates.push({start: start + offset, end: start + offset + key.length, key}); offset += key.length;
                }
            } else candidates.push({start, end: start + match[0].length, key: fastLowerKey(match[0])});
        }
    }
    return candidates;
}

/** 单遍分词并提取规范化候选词、段内词频及去重词集，供语料 DF 统计与跨段评分复用。 */
export function extractParagraphTerms(text: string): ExtractedInformationParagraph {
    const candidates: InformationWordSpan[] = [];
    const counts = new Map<string, number>();
    const uniqueTerms = new Set<string>();
    for (const raw of informationWordSpans(text)) {
        const firstCode = raw.key.charCodeAt(0);
        const key = firstCode >= 0x3000 && IDEOGRAPHIC.test(raw.key) ? fold(raw.key) : raw.key;
        if (stopWords.has(key)) continue;
        if (codePointLength(key) < 2 && !(firstCode >= 0x3000 && SINGLE_HAN_RE.test(key) && characterRarity(key) >= 0.6)) continue;
        candidates.push({start: raw.start, end: raw.end, key});
        counts.set(key, (counts.get(key) ?? 0) + 1);
        uniqueTerms.add(key);
    }
    return {candidates, counts, uniqueTerms};
}

/** 基于已提取的段落词项和可选跨段语料统计计算纯本地 TF-IDF + 词形/位置评分。 */
export function scoreExtractedInformationKeywords(
    text: string,
    extracted: ExtractedInformationParagraph,
    corpus?: InformationCorpusStats,
): InformationHighlightResult {
    const hasCorpus = Boolean(corpus && corpus.documentCount >= 2);
    const docCount = hasCorpus ? corpus!.documentCount : 1;
    const alpha = hasCorpus ? Math.min(1, Math.log(docCount) / Math.log(12)) : 0;
    const invLogDocPlus1 = hasCorpus ? 1 / Math.log(docCount + 1) : 0;
    const leadBreak = text.length >= 80 ? text.search(LEAD_BREAK_RE) : -1;
    const leadEnd = text.length >= 80 ? Math.min(leadBreak === -1 ? text.length : leadBreak, Math.floor(text.length * 0.3)) : 0;
    const seen = new Set<string>();
    const termMemo = new Map<string, {firstScore: number; repeatScore: number}>();

    return {
        engine: 'local-tfidf-v6',
        spans: extracted.candidates.map(word => {
            const original = text.slice(word.start, word.end);
            const repeated = seen.has(word.key);
            seen.add(word.key);
            let memo = termMemo.get(word.key);
            if (!memo) {
                const asciiKey = isAsciiString(word.key);
                const length = asciiKey ? word.key.length : codePointLength(word.key);
                const tf = extracted.counts.get(word.key)!;
                const df = hasCorpus ? Math.min(docCount, corpus!.documentFrequency.get(word.key) ?? 1) : 1;
                const idfNorm = hasCorpus ? Math.log((docCount + 1) / (df + 0.5)) * invLogDocPlus1 : 0;
                const idfSignal = alpha * (2.2 * idfNorm - 0.9);
                const tfLog = Math.log2(tf);

                // 表意文字的单字信息量高于字母：韩文按约 2.5 个字母折算；中日文按 1.5 折算，主要由用字常见程度和跨段 IDF 拉开层次。
                const isIdeographic = !asciiKey && IDEOGRAPHIC.test(word.key);
                const weight = isIdeographic ? length * 1.5 : (!asciiKey && HANGUL.test(word.key)) ? length * 2.5 : length;
                const base = Math.log2(2 + Math.min(weight, 12))
                    + (isIdeographic ? characterRarity(word.key) * 2.2 : LATIN_WORD.test(word.key) ? englishRarity(word.key) * 1.35 : 0)
                    + (DIGIT_RE.test(word.key) ? 1.35 : 0);
                memo = {
                    firstScore: base + idfSignal + Math.max(0, idfSignal) * 0.25 * tfLog + tfLog * 0.25,
                    repeatScore: base + idfSignal - 0.65,
                };
                termMemo.set(word.key, memo);
            }
            let score = repeated ? memo.repeatScore : memo.firstScore;

            if (UPPER_ACRONYM_RE.test(original)) score += 0.75;
            else if (CAMEL_CASE_RE.test(original)) score += 0.55;
            // 句中首字母大写多为专名；句首大写不提供信息。
            else if (UPPER_START_RE.test(original) && MID_SENTENCE_PREV_RE.test(text.slice(Math.max(0, word.start - 3), word.start))) score += 0.5;

            const closing = word.start > 0 ? ENCLOSING_PAIRS[text[word.start - 1]] : undefined;
            if (closing !== undefined && closing === text[word.end]) score += 0.4;
            if (word.start < leadEnd) score += 0.18;

            return {start: word.start, end: word.end, score};
        }),
    };
}

/**
 * 轻量纯本地 TF-IDF + 词形评分：词越稀缺（跨段低 DF + 少见字/词）、结构线索越明显（数字、缩写、驼峰、引号/括号、专名），分数越高；
 * 同一词在段内再次出现时降权，避免整段视觉过载。
 */
export function scoreInformationKeywords(text: string, corpus?: InformationCorpusStats): InformationHighlightResult {
    return scoreExtractedInformationKeywords(text, extractParagraphTerms(text), corpus);
}

/** 联合分析多段正文，自动建立跨段 DF 语料并计算稳健高分参考上限，供预览与批量文档共用。 */
export function scoreInformationDocument(texts: readonly string[]): {results: InformationHighlightResult[]; referenceCeiling?: number} {
    const corpus = createInformationDocumentCorpus();
    const extracted = texts.map(text => extractParagraphTerms(text));
    for (let index = 0; index < texts.length; index++) {
        corpus.ingest(texts[index], extracted[index].uniqueTerms);
    }
    const stats = corpus.snapshot();
    const results = texts.map((text, index) => {
        const result = scoreExtractedInformationKeywords(text, extracted[index], stats);
        let peak = 0;
        for (const span of result.spans) if (span.score > peak) peak = span.score;
        corpus.recordParagraphPeak(text, peak);
        return result;
    });
    const {referenceCeiling} = corpus.snapshot();
    return referenceCeiling !== undefined ? {results, referenceCeiling} : {results};
}

/** 过滤不可信分数及坐标，把任意片段贡献聚合到原文完整词项；不改写原始评分。 */
export function alignInformationWordSpans(text: string, spans: readonly InformationHighlightSpan[]): InformationHighlightSpan[] {
    const boundaries = informationGraphemeBoundaries(text);
    const validPieces = spans.filter(span => Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end)
        && span.start >= 0 && span.end <= text.length && span.end > span.start && Number.isFinite(span.score)
        && boundaries.has(span.start) && boundaries.has(span.end));
    validPieces.sort((a, b) => a.start - b.start);
    let cursor = 0;
    const valid: InformationHighlightSpan[] = [];
    for (const word of informationWordSpans(text)) {
        if (!boundaries.has(word.start) || !boundaries.has(word.end)) continue;
        while (cursor < validPieces.length && validPieces[cursor].end <= word.start) cursor++;
        let score = 0, matches = 0;
        for (let i = cursor; i < validPieces.length && validPieces[i].start < word.end; i++) {
            if (validPieces[i].end > word.start) {score += validPieces[i].score; matches++;}
        }
        if (matches && Number.isFinite(score)) valid.push({start: word.start, end: word.end, score});
    }
    return valid;
}

/** 按字符预算挑选高分候选，并合并相邻重叠坐标；本地已对齐词项可走 prealigned 快速路径跳过重复分词。 */
export function selectInformationSpans(
    text: string,
    spans: readonly InformationHighlightSpan[],
    density: InformationHighlightDensity,
    prealigned = false,
): InformationHighlightSpan[] {
    const valid = prealigned ? spans : alignInformationWordSpans(text, spans);
    const budget = Math.max(1, Math.ceil(nonWhitespaceLength(text) * ({low: 0.12, medium: 0.22, high: 0.35}[density])));
    const selected: InformationHighlightSpan[] = [];
    let used = 0;
    for (const span of [...valid].sort((a, b) => b.score - a.score || a.start - b.start)) {
        if (selected.length >= 48 || (selected.length > 0 && used + span.end - span.start > budget)) continue;
        selected.push({...span}); used += span.end - span.start;
    }
    selected.sort((a, b) => a.start - b.start);
    const merged: InformationHighlightSpan[] = [];
    for (const span of selected) {
        const previous = merged.at(-1);
        if (previous && previous.end === span.start) {previous.end = span.end; previous.score = Math.max(previous.score, span.score);}
        else merged.push(span);
    }
    return merged;
}
