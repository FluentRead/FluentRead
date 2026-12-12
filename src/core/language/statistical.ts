/**
 * @file src/core/language/statistical.ts
 *
 * 文件职责：对 Latin、Cyrillic、Arabic 与 Devanagari 等多语言共用文字执行统计识别，并只在多项独立证据一致时给出可信语言。
 * 主要内容：构建按书写体系延迟初始化的倒排功能词索引与正字法字符集，单遍完成 ASCII 快速规范化、字母计数与非 ASCII 字符收集，并在调用 franc-min 与功能词统计前通过规则表展开英语缩略词且限制 franc 输入长度为 2048 字符；对法/意/加泰罗尼亚语省音附着词展开功能词词干；以带浮点容差的功能词逆文档频率得分、正字法字母与外语功能词反证（含英语少量西欧外来词容忍）、正字法过滤后的有效领先/竞品得分与有效候选分差、专属正字法正向旁证共同评估可信度，支持目录外或正字法失效首位下的次位救援、近亲缺失模型语言的功能词救援以及免调用 franc-min 的快速功能词领先查询；franc 分数只作为排序与分差信号，阈值由可复现语料校准，不当作概率。可核对的公开符号包括 assessStatisticalLanguage、findFastFunctionWordLeader、FastFunctionWordLeader、StatisticalAssessment、StatisticalCandidate、FRANC_MIN_LANGUAGES、STATISTICAL_THRESHOLDS。
 * 模块边界：本文件属于 core 纯算法，只接收已切分的同一文字词段；技术标识符遮蔽、混合文字判断、中日韩文本和目标语言比较由 identify.ts 与 detect.ts 负责，不访问配置、浏览器或网络。
 */

import {francAll} from 'franc-min';
import {normalizeDetectedLanguageCode} from './codes';
import {
    ARABIC_FOREIGN_LETTERS,
    CYRILLIC_LETTERS,
    EXCLUSIVE_LETTERS,
    FUNCTION_WORDS,
    LATIN_EXTRA_LETTERS,
    STATISTICAL_SCRIPT_LANGUAGES,
    type StatisticalScript,
} from './lexicon';

const SCRIPT_SUBTAGS: Readonly<Record<StatisticalScript, string>> = {
    Latin: 'Latn', Cyrillic: 'Cyrl', Arabic: 'Arab', Devanagari: 'Deva',
};

const SCORE_EPSILON = 1e-9;
const FRANC_MAX_LENGTH = 2048;
const LETTER_OR_MARK = /[\p{L}\p{M}]/u;
const LOAN_DIACRITICS = new Set('àáâäçèéêëîïñôöùúûü');

const ENGLISH_CONTRACTIONS: ReadonlyMap<string, readonly [string, string]> = (() => {
    const map = new Map<string, readonly [string, string]>([
        ["won't", ['will', 'not']], ["can't", ['can', 'not']], ["shan't", ['shall', 'not']],
        ["let's", ['let', 'us']], ["ain't", ['is', 'not']],
    ]);
    for (const [suffix, expansion, stems] of [
        ["n't", 'not', 'do does did is are was were have has had would could should must need'],
        ["'m", 'am', 'i'],
        ["'re", 'are', 'you we they'],
        ["'ve", 'have', 'i you we they would could should might'],
        ["'ll", 'will', 'i you he she it we they that there'],
        ["'d", 'would', 'i you he she it we they'],
        ["'s", 'is', 'it that there here what who where when how he she'],
    ] as const) {
        for (const stem of stems.split(' ')) map.set(stem + suffix, [stem, expansion]);
    }
    return map;
})();

function expandEnglishContraction(word: string): readonly string[] | undefined {
    return ENGLISH_CONTRACTIONS.get(word);
}

const ELIDED_CLITICS: Readonly<Record<string, string>> = {
    l: 'le', d: 'de', j: 'je', n: 'ne', s: 'se', c: 'ce', m: 'me', t: 'te', qu: 'que',
    dell: 'della', all: 'alla', nell: 'nella', sull: 'sulla', dall: 'dal', un: 'una', quest: 'questa', anch: 'anche',
};

function expandLatinWord(lower: string): readonly string[] | undefined {
    const apos = lower.indexOf("'");
    if (apos < 0) return undefined;
    const expanded = expandEnglishContraction(lower);
    if (expanded) return expanded;
    const stem = ELIDED_CLITICS[lower.slice(0, apos)];
    return stem ? [stem, lower.slice(apos + 1)] : undefined;
}

/** franc-min 6.2.0 各文字包含的统计模型（ISO 639-3）；语料测试会与依赖数据逐项核对。 */
export const FRANC_MIN_LANGUAGES: Readonly<Record<StatisticalScript, readonly string[]>> = {
    Latin: ['spa', 'eng', 'por', 'ind', 'fra', 'deu', 'jav', 'vie', 'ita', 'tur', 'pol', 'swh', 'sun', 'ron', 'hau',
        'fuv', 'bos', 'hrv', 'nld', 'srp', 'ckb', 'yor', 'uzn', 'zlm', 'ibo', 'ceb', 'tgl', 'hun', 'azj', 'ces', 'run',
        'plt', 'qug', 'mad', 'nya', 'zyb', 'kin', 'zul', 'swe', 'lin', 'som', 'hms', 'hnj', 'ilo'],
    Cyrillic: ['rus', 'ukr', 'bos', 'srp', 'uzn', 'azj', 'koi', 'bel', 'bul', 'kaz'],
    Arabic: ['arb', 'urd', 'pes', 'zlm', 'skr', 'pbu'],
    Devanagari: ['hin', 'mar', 'mai', 'bho', 'npi', 'mag'],
};

/**
 * 由 tests/fixtures/language-identification-corpus.json 校准的保守阈值。分差是 franc 归一化距离之差，
 * 仅在同一文本内比较候选，且随文本变长被压缩，因此按字母数缩放；功能词得分是逆文档频率加权的不同功能词数量。
 */
export const STATISTICAL_THRESHOLDS = Object.freeze({
    minWords: 2,
    minLetters: 10,
    /** 分差阈值按 min(1, gapReferenceLetters / 字母数) 缩放。 */
    gapReferenceLetters: 50,
    supportedMinGap: 0.1,
    neutralMinGap: 0.15,
    neutralMinLetters: 15,
    nearTieMaxGap: 0.02,
    decisiveMinHits: 3,
    decisiveMinScore: 1.5,
    decisiveLeadRatio: 2,
    supportedMinHits: 2,
    supportedMinScore: 1,
    longLetters: 60,
    longMaxOrthographyViolationRatio: 0.01,
    lexicalOnlyMinWords: 3,
    lexicalOnlyMinLetters: 20,
    foreignSentenceMinHits: 2,
});

export interface StatisticalCandidate {
    language: string;
    score: number;
}

export interface StatisticalAssessment {
    /** 多项证据一致时的规范语言代码；undefined 表示应保留翻译机会。 */
    language?: string;
    /** 仅供需要“最佳猜测”的调用方使用，不代表可信。 */
    bestGuess?: string;
    /** 功能词证据最强且领先的语言，供整段内逐句判断是否夹带其他语言。 */
    functionWordLeader?: string;
    candidates: readonly StatisticalCandidate[];
    letters: number;
    words: number;
    functionWordScores: Readonly<Record<string, number>>;
    reason: 'too-short' | 'unsupported' | 'orthography' | 'function-words' | 'decisive' | 'supported' | 'neutral' | 'near-tie' | 'lexical-only';
}

export interface FastFunctionWordLeader {
    leader?: string;
    score: number;
    hits: number;
    otherScore: number;
}

interface InvertedEntry {
    weight: number;
    langIndices: readonly number[];
}

interface ScriptIndex {
    languages: readonly string[];
    languageIndex: ReadonlyMap<string, number>;
    words: ReadonlyMap<string, InvertedEntry>;
    francSupported: ReadonlySet<string>;
}

const canonicalCodeCache = new Map<string, string>();
const scriptIndices = new Map<StatisticalScript, ScriptIndex>();
const latinExtraSets = new Map<string, ReadonlySet<string>>();
const cyrillicLetterSets = new Map<string, ReadonlySet<string>>();
const arabicForeignSets = new Map<string, ReadonlySet<string>>();
const exclusiveLetterSets = new Map<string, ReadonlySet<string>>();

function canonicalFrancCode(code: string, script: StatisticalScript): string {
    const key = `${script}:${code}`;
    let canonical = canonicalCodeCache.get(key);
    if (canonical === undefined) {
        canonical = normalizeDetectedLanguageCode(`${code}-${SCRIPT_SUBTAGS[script]}`);
        canonicalCodeCache.set(key, canonical);
    }
    return canonical;
}

function scriptIndexFor(script: StatisticalScript): ScriptIndex {
    let index = scriptIndices.get(script);
    if (index) return index;
    const languages = STATISTICAL_SCRIPT_LANGUAGES[script];
    const languageIndex = new Map<string, number>();
    const postings = new Map<string, number[]>();
    const lexicons = FUNCTION_WORDS[script];
    for (let i = 0; i < languages.length; i += 1) {
        const language = languages[i]!;
        languageIndex.set(language, i);
        for (const word of lexicons[language]!) {
            let list = postings.get(word);
            if (!list) {
                list = [];
                postings.set(word, list);
            }
            list.push(i);
        }
    }
    const words = new Map<string, InvertedEntry>();
    for (const [word, langIndices] of postings) {
        words.set(word, {weight: 1 / langIndices.length, langIndices});
    }
    const francSupported = new Set(FRANC_MIN_LANGUAGES[script].map(code => canonicalFrancCode(code, script)));
    index = {languages, languageIndex, words, francSupported};
    scriptIndices.set(script, index);
    return index;
}

function cachedCharSet(cache: Map<string, ReadonlySet<string>>, key: string, source: string): ReadonlySet<string> {
    let set = cache.get(key);
    if (!set) {
        set = new Set(source);
        cache.set(key, set);
    }
    return set;
}

function buildFrancInput(script: StatisticalScript, lowered: readonly string[]): string {
    const isLatin = script === 'Latin';
    let text = '';
    for (let i = 0; i < lowered.length; i += 1) {
        const raw = lowered[i]!;
        const expanded = isLatin && raw.includes("'") ? expandEnglishContraction(raw) : undefined;
        const token = expanded ? `${expanded[0]} ${expanded[1]}` : raw;
        const piece = i === 0 ? token : ` ${token}`;
        if (text.length + piece.length > FRANC_MAX_LENGTH) {
            text += piece.slice(0, FRANC_MAX_LENGTH - text.length);
            break;
        }
        text += piece;
    }
    return text;
}

interface LexicalEvidence {
    index: ScriptIndex;
    lowered: readonly string[];
    letterCount: number;
    nonAsciiLetters: readonly string[];
    arabicDefiniteWords: number;
    scoreArr: Float64Array;
    hitArr: Uint16Array;
    wordHitArr: Uint16Array;
    top1Idx: number;
    top1Score: number;
    top1Hits: number;
    top2Idx: number;
    top2Score: number;
    lexicalLeader?: string;
    leader?: string;
    strongestOther: (langIdx: number) => number;
    consistentOrthography: (language: string) => boolean;
}

function analyzeLexicalEvidence(script: StatisticalScript, words: readonly string[]): LexicalEvidence {
    const thresholds = STATISTICAL_THRESHOLDS;
    const index = scriptIndexFor(script);
    const langCount = index.languages.length;
    const lowered: string[] = [];
    const tokens = new Set<string>();
    const nonAsciiLetters: string[] = [];
    const latinNonAsciiWords: Array<{word: string; chars: string[]}> = [];
    const scoreArr = new Float64Array(langCount);
    const hitArr = new Uint16Array(langCount);
    const wordHitArr = new Uint16Array(langCount);
    const seenLang = new Uint32Array(langCount);
    let letterCount = 0;
    let arabicDefiniteWords = 0;

    const recordToken = (token: string, stamp: number): void => {
        if (tokens.has(token)) return;
        tokens.add(token);
        if (script === 'Arabic' && token.length >= 4 && token.startsWith('ال')) arabicDefiniteWords += 1;
        const entry = index.words.get(token);
        if (!entry) return;
        for (const langIdx of entry.langIndices) {
            scoreArr[langIdx]! += entry.weight;
            hitArr[langIdx]! += 1;
            if (seenLang[langIdx] !== stamp) {
                seenLang[langIdx] = stamp;
                wordHitArr[langIdx]! += 1;
            }
        }
    };

    for (let i = 0; i < words.length; i += 1) {
        // 功能词词典使用 Unicode 默认大小写；不能让宿主的土耳其语区域设置把英文 I 改成 ı。
        let lower = words[i]!.toLowerCase();
        // 单遍扫描合并 ASCII 检测与字母计数，避免对常见纯 ASCII 词二次遍历。
        let asciiLetters = 0;
        let ascii = true;
        for (let j = 0; j < lower.length; j += 1) {
            const code = lower.charCodeAt(j);
            if (code >= 0x80) { ascii = false; break; }
            if (((code - 97) >>> 0) < 26) asciiLetters += 1;
        }
        if (ascii) {
            letterCount += asciiLetters;
        } else {
            lower = lower.replaceAll('\u0307', '').replaceAll('\u2019', "'");
            let wordNonAscii: string[] | undefined;
            // 印度诸文字的元音符号属于音节，与字母一起计数，避免 Devanagari 文本被低估长度。
            for (const ch of lower) {
                if (((ch.charCodeAt(0) - 97) >>> 0) < 26) {
                    letterCount += 1;
                } else if (LETTER_OR_MARK.test(ch)) {
                    letterCount += 1;
                    nonAsciiLetters.push(ch);
                    if (script === 'Latin') {
                        wordNonAscii ??= [];
                        wordNonAscii.push(ch);
                    }
                }
            }
            if (wordNonAscii) latinNonAsciiWords.push({word: lower, chars: wordNonAscii});
        }
        lowered.push(lower);
        const stamp = i + 1;
        const expanded = script === 'Latin' ? expandLatinWord(lower) : undefined;
        if (expanded) {
            for (let p = 0; p < expanded.length; p += 1) recordToken(expanded[p]!, stamp);
        } else {
            recordToken(lower, stamp);
        }
    }

    let rawTop1Idx = -1;
    let rawTop1Score = 0;
    let rawTop2Score = 0;
    for (let i = 0; i < langCount; i += 1) {
        const score = scoreArr[i]!;
        if (score > rawTop1Score) {
            rawTop2Score = rawTop1Score;
            rawTop1Score = score;
            rawTop1Idx = i;
        } else if (score > rawTop2Score) {
            rawTop2Score = score;
        }
    }
    const rawStrongestOther = (langIdx: number): number => (langIdx === rawTop1Idx ? rawTop2Score : rawTop1Score);

    const long = letterCount >= thresholds.longLetters;
    const maxViolations = long ? letterCount * thresholds.longMaxOrthographyViolationRatio : 0;
    const alwaysConsistent = (script === 'Latin' && latinNonAsciiWords.length === 0) || script === 'Devanagari';
    const orthoCache = alwaysConsistent ? undefined : new Map<string, boolean>();
    const consistentOrthography = (language: string): boolean => {
        if (alwaysConsistent) return true;
        const cached = orthoCache!.get(language);
        if (cached !== undefined) return cached;
        let result = true;
        if (script === 'Latin') {
            const extra = cachedCharSet(latinExtraSets, language, LATIN_EXTRA_LETTERS[language]!);
            const langIdx = index.languageIndex.get(language)!;
            let violations = 0;
            let violatingWords = 0;
            let loanOnly = true;
            let foreignFunctionViolation = false;
            for (const {word, chars} of latinNonAsciiWords) {
                let wordViolations = 0;
                for (const ch of chars) {
                    if (extra.has(ch)) continue;
                    wordViolations += 1;
                    if (!LOAN_DIACRITICS.has(ch)) loanOnly = false;
                }
                if (wordViolations > 0) {
                    violations += wordViolations;
                    violatingWords += 1;
                    if (word.length >= 2 && index.words.has(word)) foreignFunctionViolation = true;
                }
            }
            if (violations === 0) {
                result = true;
            } else if (language === 'en') {
                if (!loanOnly || foreignFunctionViolation) {
                    result = false;
                } else {
                    const score = scoreArr[langIdx]!;
                    const rawOther = rawStrongestOther(langIdx);
                    const twoLoan = violatingWords > 1 || violations > 2;
                    const [minLetters, minHits, minScore, minRatio] = twoLoan
                        ? [thresholds.longLetters, thresholds.decisiveMinHits, thresholds.decisiveMinScore, thresholds.decisiveLeadRatio]
                        : [25, 2, 1.25, 1.5];
                    result = violatingWords <= 2
                        && violations <= 3
                        && violations <= letterCount * 0.05
                        && letterCount >= minLetters
                        && hitArr[langIdx]! >= minHits
                        && score + SCORE_EPSILON >= minScore
                        && score + SCORE_EPSILON >= rawOther * minRatio;
                }
            } else {
                result = violations <= maxViolations && !foreignFunctionViolation;
            }
        } else if (script === 'Cyrillic') {
            const alphabet = cachedCharSet(cyrillicLetterSets, language, CYRILLIC_LETTERS[language]!);
            let violations = letterCount - nonAsciiLetters.length;
            for (const ch of nonAsciiLetters) {
                if (!alphabet.has(ch)) violations += 1;
            }
            result = violations <= maxViolations;
        } else {
            const foreign = cachedCharSet(arabicForeignSets, language, ARABIC_FOREIGN_LETTERS[language]!);
            let violations = 0;
            for (const ch of nonAsciiLetters) {
                if (foreign.has(ch)) violations += 1;
            }
            result = violations <= maxViolations;
        }
        orthoCache!.set(language, result);
        return result;
    };

    let top1Idx = -1;
    let top1Score = 0;
    let top2Idx = -1;
    let top2Score = 0;
    for (let i = 0; i < langCount; i += 1) {
        const score = scoreArr[i]!;
        if (score === 0 || !consistentOrthography(index.languages[i]!)) continue;
        if (score > top1Score) {
            top2Idx = top1Idx;
            top2Score = top1Score;
            top1Score = score;
            top1Idx = i;
        } else if (score > top2Score) {
            top2Idx = i;
            top2Score = score;
        }
    }
    const top1Hits = top1Idx >= 0 ? hitArr[top1Idx]! : 0;
    const lexicalLeader = top1Idx >= 0 ? index.languages[top1Idx]! : undefined;
    const strongestOther = (langIdx: number): number => (langIdx === top1Idx ? top2Score : top1Score);

    const leader = lexicalLeader
        && top1Hits >= thresholds.foreignSentenceMinHits
        && top1Score + SCORE_EPSILON >= 0.75
        && top1Score > top2Score + SCORE_EPSILON
        ? lexicalLeader
        : undefined;

    return {
        index,
        lowered,
        letterCount,
        nonAsciiLetters,
        arabicDefiniteWords,
        scoreArr,
        hitArr,
        wordHitArr,
        top1Idx,
        top1Score,
        top1Hits,
        top2Idx,
        top2Score,
        lexicalLeader,
        leader,
        strongestOther,
        consistentOrthography,
    };
}

/** 仅按功能词与正字法快速求领先语言，供逐句或滑窗异语反证免调用 franc-min 使用。 */
export function findFastFunctionWordLeader(script: StatisticalScript, words: readonly string[]): FastFunctionWordLeader {
    const {leader, top1Score, top1Hits, top2Score} = analyzeLexicalEvidence(script, words);
    return {leader, score: top1Score, hits: top1Hits, otherScore: top2Score};
}

function hasExclusiveLetter(language: string, nonAsciiLetters: readonly string[]): boolean {
    const source = EXCLUSIVE_LETTERS[language];
    if (!source) return false;
    const set = cachedCharSet(exclusiveLetterSets, language, source);
    for (const letter of nonAsciiLetters) {
        if (set.has(letter)) return true;
    }
    return false;
}

/**
 * 评估同一文字词段的语言，按证据强度依次尝试：
 * 1. franc 首位且功能词决定性领先（至少 3 个不同功能词、得分翻倍领先）；
 * 2. franc 首位、功能词严格领先且分差达标，或无竞品功能词时凭高分差单专属功能词/专属正字法达标；
 * 3. franc 首位、功能词不矛盾（与其他语言持平）但分差更大，适用于俄/保/乌等共享功能词的短句；
 * 4. franc 前两位几乎持平（或首位属目录外/正字法失效时前三位在 0.08 内）由决定性功能词语言打破平局；
 * 5. franc-min 没有统计模型的目录语言接受决定性功能词证据，或针对近亲共享词语言的高命中长文本证据。
 * 每条路径都要求目标语言字母表内无反证（Latin 长句可容忍单个常见西欧外来词）；所有分数只用于同一文本内比较。
 */
export function assessStatisticalLanguage(script: StatisticalScript, words: readonly string[]): StatisticalAssessment {
    const thresholds = STATISTICAL_THRESHOLDS;
    const {
        index,
        lowered,
        letterCount,
        nonAsciiLetters,
        arabicDefiniteWords,
        scoreArr,
        hitArr,
        wordHitArr,
        top1Idx,
        top1Score,
        top1Hits,
        top2Idx,
        top2Score,
        lexicalLeader,
        leader,
        strongestOther,
        consistentOrthography,
    } = analyzeLexicalEvidence(script, words);

    const scores: Record<string, number> = {};
    for (let i = 0; i < index.languages.length; i += 1) {
        scores[index.languages[i]!] = scoreArr[i]!;
    }

    if (words.length < thresholds.minWords || letterCount < thresholds.minLetters) {
        return {
            candidates: [],
            bestGuess: leader,
            functionWordLeader: leader,
            letters: letterCount,
            words: words.length,
            functionWordScores: scores,
            reason: 'too-short',
        };
    }

    const candidates: StatisticalCandidate[] = [];
    const seen = new Set<string>();
    for (const [code, score] of francAll(buildFrancInput(script, lowered), {minLength: 0})) {
        const language = code === 'und' ? '' : canonicalFrancCode(code, script);
        if (!language || seen.has(language)) continue;
        seen.add(language);
        candidates.push({language, score});
    }

    const isDecisiveIdx = (langIdx: number): boolean => hitArr[langIdx]! >= thresholds.decisiveMinHits
        && scoreArr[langIdx]! + SCORE_EPSILON >= thresholds.decisiveMinScore
        && scoreArr[langIdx]! + SCORE_EPSILON >= strongestOther(langIdx) * thresholds.decisiveLeadRatio;

    const base = {
        candidates,
        bestGuess: candidates[0]?.language,
        functionWordLeader: leader,
        letters: letterCount,
        words: words.length,
        functionWordScores: scores,
    };

    const gapScale = Math.min(1, thresholds.gapReferenceLetters / letterCount);
    const top = candidates[0];
    const topIdx = top ? index.languageIndex.get(top.language) : undefined;
    const topConsistent = topIdx !== undefined && consistentOrthography(top!.language);

    // 首位语言出现字母表反证或属目录外时不采信它，但仍允许后续平局/次位救援或功能词专用路径识别真实语言。
    if (top && topConsistent) {
        // 跳过正字法失效的目录竞品，但仍保留目录外 franc 模型作为分差竞品。
        let runnerScore = 0;
        for (let i = 1; i < candidates.length; i += 1) {
            const candidate = candidates[i]!;
            if (index.languageIndex.has(candidate.language) && !consistentOrthography(candidate.language)) continue;
            runnerScore = candidate.score;
            break;
        }
        const gap = top.score - runnerScore;
        const score = scoreArr[topIdx]!;
        const topWordHits = wordHitArr[topIdx]!;
        const other = strongestOther(topIdx);
        if (isDecisiveIdx(topIdx)) return {...base, language: top.language, reason: 'decisive'};
        if (score > other + SCORE_EPSILON && score + SCORE_EPSILON >= thresholds.supportedMinScore
            && topWordHits >= thresholds.supportedMinHits && gap >= thresholds.supportedMinGap * gapScale) {
            return {...base, language: top.language, reason: 'supported'};
        }
        if (other === 0 && words.length >= 3 && letterCount >= 15
            && ((gap >= 0.12 * gapScale
                    && ((top.language === 'ar' && arabicDefiniteWords >= 2)
                        || hasExclusiveLetter(top.language, nonAsciiLetters)))
                || (score + SCORE_EPSILON >= 1 && gap >= 0.2 * gapScale))) {
            return {...base, language: top.language, reason: 'supported'};
        }
        if (score + SCORE_EPSILON >= other && topWordHits >= thresholds.supportedMinHits
            && letterCount >= thresholds.neutralMinLetters && gap >= thresholds.neutralMinGap * gapScale) {
            return {...base, language: top.language, reason: 'neutral'};
        }
    }

    // franc 无法区分前两位（或首位属目录外/正字法失效且次位或第三位在 0.08 内）时，由决定性功能词语言打破平局。
    if (top && lexicalLeader && isDecisiveIdx(top1Idx)) {
        const maxRank = topConsistent ? 1 : 2;
        const maxGap = topConsistent ? thresholds.nearTieMaxGap : 0.08;
        for (let i = 1; i <= maxRank; i += 1) {
            const candidate = candidates[i]!;
            if (candidate.language === lexicalLeader && top.score - candidate.score <= maxGap) {
                return {...base, language: lexicalLeader, reason: 'near-tie'};
            }
        }
    }

    // 统计模型缺失的目录语言（如斯洛伐克语、丹麦语）只能依赖功能词与正字法，要求决定性证据或近亲缺失模型语言的高命中长文本证据。
    if (lexicalLeader && !index.francSupported.has(lexicalLeader)
        && ((words.length >= thresholds.lexicalOnlyMinWords && letterCount >= thresholds.lexicalOnlyMinLetters && isDecisiveIdx(top1Idx))
            || (words.length >= 10 && letterCount >= 60 && top1Hits >= 6
                && top1Score + SCORE_EPSILON >= 2.5
                && top1Score + SCORE_EPSILON >= top2Score * 1.5
                && (top2Idx < 0 || !index.francSupported.has(index.languages[top2Idx]!))))) {
        return {...base, language: lexicalLeader, reason: 'lexical-only'};
    }
    if (topIdx === undefined) return {...base, reason: 'unsupported'};
    return {...base, reason: topConsistent ? 'function-words' : 'orthography'};
}
