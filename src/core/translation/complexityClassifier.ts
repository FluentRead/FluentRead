/**
 * @file src/core/translation/complexityClassifier.ts
 * 文件职责：为智能分级路由提供亚毫秒级、完全确定性的翻译文本复杂度分类算法。
 * 主要内容：导出 classifyTranslationComplexity 与 computeEffectiveComplexityChars，单次归一化空白后通过零分配 charCodeAt/codePointAt 循环计算中日韩字符归一化有效长度，并以有界匹配计数与非全局正则快速检测多句与从句结构、技术代码/数学公式/学术引用密度、术语表命中数与篇章上下文信号，计算 0-100 复杂度分数并划分 simple/standard/complex 三档，对批量数组采用最大池化策略确保高复杂度段落不被平均稀释。
 * 模块边界：本文件属于 core 纯算法层，零外部 I/O、零正则回溯风险、零全局状态，不访问配置 store、翻译缓存或浏览器 API。
 */

import {
    DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS,
    DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS,
    MIN_SMART_ROUTING_TIER_GAP_CHARS,
    type SmartRoutingTier,
} from '@/src/core/config/smartRouting';

export interface ComplexityClassificationInput {
    readonly origin: string | readonly string[];
    readonly glossaryHitCount?: number;
    readonly hasDiscourseContext?: boolean;
    readonly simpleMaxChars?: number;
    readonly complexMinChars?: number;
}

export interface ComplexityClassificationResult {
    readonly tier: SmartRoutingTier;
    readonly score: number;
    readonly effectiveChars: number;
    readonly reasons: readonly string[];
}

const CJK_SINGLE_CHAR_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const SENTENCE_TERMINATOR_RE = /[.!?。！？]+/gu;
const CLAUSE_PUNCTUATION_RE = /[;:；：()（）—–]/gu;
const SUBORDINATE_MARKER_RE = /\b(?:although|whereas|however|nevertheless|furthermore|consequently|notwithstanding|provided\s+that|inasmuch)\b|虽然|尽管|然而|因此|不仅|而且|除非/giu;
const TECHNICAL_CODE_RE = /[`{}[\]]|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z]+_[a-z0-9_]+\b|--[a-z0-9-]+/gu;
const MATH_SYMBOL_OR_COMMAND_RE = /[∑∏∫√∞≈≠≤≥±∂∇λμσΔΩ]|\\[a-zA-Z]+/u;
const INLINE_DOLLAR_SPAN_RE = /(?<!\\)\$(?!\s)([^$\n]{1,120}?)(?<!\s)\$(?!\d)/gu;
const INLINE_MATH_SIGNAL_RE = /[\\^_=+\-*/<>]/u;
const CURRENCY_PROSE_RE = /^\d+(?:[.,]\d+)?\s+[a-z]/iu;
const ACADEMIC_CITATION_RE = /\[\d+(?:[-,]\s*\d+)*\]|\([A-Z][A-Za-z-]+\s+et\s+al\.?,?\s*\d{4}\)|\b(?:doi:|arXiv:|RFC\s*\d+|Fig\.\s*\d+)\b/iu;

const TIER_RANK: Readonly<Record<SmartRoutingTier, number>> = {
    simple: 0,
    standard: 1,
    complex: 2,
};

function countMatchesUpTo(text: string, pattern: RegExp, limit: number): number {
    pattern.lastIndex = 0;
    let count = 0;
    while (count < limit && pattern.exec(text) !== null) {
        count += 1;
    }
    return count;
}

function hasMathNotation(text: string): boolean {
    if (MATH_SYMBOL_OR_COMMAND_RE.test(text)) return true;
    if (!text.includes('$')) return false;
    INLINE_DOLLAR_SPAN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_DOLLAR_SPAN_RE.exec(text)) !== null) {
        const inner = match[1]!;
        if (INLINE_MATH_SIGNAL_RE.test(inner) && !CURRENCY_PROSE_RE.test(inner)) {
            return true;
        }
    }
    return false;
}

function countEffectiveCharsNormalized(normalized: string): number {
    let cjkCount = 0;
    for (let index = 0; index < normalized.length; index += 1) {
        const code = normalized.charCodeAt(index);
        if (code < 0x1100) continue;
        if ((code >= 0x4E00 && code <= 0x9FFF)
            || (code >= 0x3400 && code <= 0x4DBF)
            || (code >= 0x3041 && code <= 0x3096)
            || (code >= 0x30A1 && code <= 0x30FA)
            || (code >= 0xAC00 && code <= 0xD7A3)) {
            cjkCount += 1;
            continue;
        }
        const cp = normalized.codePointAt(index)!;
        const step = cp > 0xFFFF ? 2 : 1;
        if (CJK_SINGLE_CHAR_RE.test(step === 2 ? normalized.slice(index, index + 2) : normalized[index]!)) {
            cjkCount += 1;
        }
        if (step === 2) index += 1;
    }
    return normalized.length + cjkCount;
}

/** 计算经中日韩字符加权（2x）归一化后的有效文本长度，使中英日韩共用同一字符阈值尺度。 */
export function computeEffectiveComplexityChars(text: string): number {
    const collapsed = text.trim().replace(/\s+/gu, ' ');
    if (!collapsed) return 0;
    return countEffectiveCharsNormalized(collapsed);
}

function resolveThresholds(input: ComplexityClassificationInput): {simpleMaxChars: number; complexMinChars: number} {
    const simpleMaxChars = typeof input.simpleMaxChars === 'number' && Number.isFinite(input.simpleMaxChars) && input.simpleMaxChars > 0
        ? Math.round(input.simpleMaxChars)
        : DEFAULT_SMART_ROUTING_SIMPLE_MAX_CHARS;
    const rawComplex = typeof input.complexMinChars === 'number' && Number.isFinite(input.complexMinChars) && input.complexMinChars > 0
        ? Math.round(input.complexMinChars)
        : DEFAULT_SMART_ROUTING_COMPLEX_MIN_CHARS;
    const complexMinChars = Math.max(simpleMaxChars + MIN_SMART_ROUTING_TIER_GAP_CHARS, rawComplex);
    return {simpleMaxChars, complexMinChars};
}

function classifySingleText(
    rawText: string,
    simpleMaxChars: number,
    complexMinChars: number,
    glossaryHitCount: number,
    hasDiscourseContext: boolean,
): ComplexityClassificationResult {
    const normalized = rawText.trim().replace(/\s+/gu, ' ');
    if (!normalized) {
        return {tier: 'simple', score: 0, effectiveChars: 0, reasons: ['empty']};
    }

    const effectiveChars = countEffectiveCharsNormalized(normalized);
    const reasons: string[] = [];
    let score = 0;

    // 步骤 1：长度分（0–45），区分短句、中等段落与长难段。
    if (effectiveChars <= simpleMaxChars) {
        score += Math.round((effectiveChars / simpleMaxChars) * 20);
        reasons.push('short-text');
    } else if (effectiveChars < complexMinChars) {
        const progress = (effectiveChars - simpleMaxChars) / (complexMinChars - simpleMaxChars);
        score += 20 + Math.round(progress * 20);
        reasons.push('medium-text');
    } else {
        score += 45;
        reasons.push('long-text');
    }

    // 步骤 2：句法与从句复杂度分（0–20）。
    const sentences = countMatchesUpTo(normalized, SENTENCE_TERMINATOR_RE, 3);
    if (sentences >= 3) {
        score += 12;
        reasons.push('multi-sentence');
    } else if (sentences === 2) {
        score += 5;
    }
    const clauseHits = countMatchesUpTo(normalized, CLAUSE_PUNCTUATION_RE, 2);
    const clauseSignals = clauseHits >= 2
        ? clauseHits
        : clauseHits + countMatchesUpTo(normalized, SUBORDINATE_MARKER_RE, 2 - clauseHits);
    if (clauseSignals >= 2) {
        score += 8;
        reasons.push('complex-clauses');
    }

    // 步骤 3：技术代码、数学符号与学术引用密度分（0–25）。
    let domainScore = 0;
    const technicalHits = countMatchesUpTo(normalized, TECHNICAL_CODE_RE, 2);
    if (technicalHits >= 2) {
        domainScore += 12;
        reasons.push('technical-code');
    } else if (technicalHits === 1) {
        domainScore += 6;
        reasons.push('technical-code');
    }
    if (hasMathNotation(normalized)) {
        domainScore += 10;
        reasons.push('math-notation');
    }
    if (ACADEMIC_CITATION_RE.test(normalized)) {
        domainScore += 10;
        reasons.push('academic-citation');
    }
    score += Math.min(25, domainScore);

    // 步骤 4：术语命中与篇章上下文附加信号。
    if (glossaryHitCount >= 3) {
        score += 12;
        reasons.push('glossary-terms');
    } else if (glossaryHitCount >= 1) {
        score += 6;
        reasons.push('glossary-terms');
    }
    if (hasDiscourseContext) {
        score += 8;
        reasons.push('discourse-context');
    }

    const boundedScore = Math.min(100, score);
    let tier: SmartRoutingTier;
    if (boundedScore >= 55 || (effectiveChars >= complexMinChars && boundedScore >= 45)) {
        tier = 'complex';
    } else if (boundedScore >= 25 || effectiveChars > simpleMaxChars) {
        tier = 'standard';
    } else {
        tier = 'simple';
    }

    return {
        tier,
        score: boundedScore,
        effectiveChars,
        reasons,
    };
}

/** 确定性评估单条或批量翻译原文的复杂度等级；批量请求采用最大池化避免高复杂度段落被稀释。 */
export function classifyTranslationComplexity(
    input: ComplexityClassificationInput,
): ComplexityClassificationResult {
    const {simpleMaxChars, complexMinChars} = resolveThresholds(input);
    const glossaryHitCount = typeof input.glossaryHitCount === 'number' && Number.isFinite(input.glossaryHitCount) && input.glossaryHitCount > 0
        ? Math.floor(input.glossaryHitCount)
        : 0;
    const hasDiscourseContext = input.hasDiscourseContext === true;

    if (!Array.isArray(input.origin)) {
        return classifySingleText(input.origin as string, simpleMaxChars, complexMinChars, glossaryHitCount, hasDiscourseContext);
    }
    if (input.origin.length === 0) {
        return {tier: 'simple', score: 0, effectiveChars: 0, reasons: ['empty']};
    }

    let best = classifySingleText(input.origin[0]!, simpleMaxChars, complexMinChars, glossaryHitCount, hasDiscourseContext);
    for (let index = 1; index < input.origin.length; index += 1) {
        const candidate = classifySingleText(input.origin[index]!, simpleMaxChars, complexMinChars, glossaryHitCount, hasDiscourseContext);
        if (TIER_RANK[candidate.tier] > TIER_RANK[best.tier]
            || (TIER_RANK[candidate.tier] === TIER_RANK[best.tier]
                && (candidate.score > best.score || (candidate.score === best.score && candidate.effectiveChars > best.effectiveChars)))) {
            best = candidate;
        }
    }

    return input.origin.length > 1
        ? {...best, reasons: [...best.reasons, 'batch-max-pool']}
        : best;
}
