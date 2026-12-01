/**
 * @file src/core/translation/complexityClassifier.ts
 * 文件职责：为智能分级路由提供亚毫秒级、完全确定性的翻译文本复杂度分类算法。
 * 主要内容：导出 classifyTranslationComplexity，综合中日韩字符归一化有效长度、多句与从句结构、技术代码/数学公式/学术引用密度、术语表命中数与篇章上下文信号计算 0-100 复杂度分数并划分 simple/standard/complex 三档，对批量数组采用最大池化策略确保高复杂度段落不被平均稀释。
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

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const SENTENCE_TERMINATOR_RE = /[.!?。！？]+/gu;
const CLAUSE_PUNCTUATION_RE = /[;:；：()（）—–]/gu;
const SUBORDINATE_MARKER_RE = /\b(?:although|whereas|however|nevertheless|furthermore|consequently|notwithstanding|provided\s+that|inasmuch)\b|虽然|尽管|然而|因此|不仅|而且|除非/giu;
const TECHNICAL_CODE_RE = /[`{}[\]]|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z]+_[a-z0-9_]+\b|--[a-z0-9-]+/gu;
const MATH_SYMBOL_OR_COMMAND_RE = /[∑∏∫√∞≈≠≤≥±∂∇λμσΔΩ]|\\[a-zA-Z]+/gu;
const INLINE_DOLLAR_SPAN_RE = /(?<!\\)\$(?!\s)([^$\n]{1,120}?)(?<!\s)\$(?!\d)/gu;
const INLINE_MATH_SIGNAL_RE = /[\\^_=+\-*/<>]/u;
const CURRENCY_PROSE_RE = /^\d+(?:[.,]\d+)?\s+[a-z]/iu;
const ACADEMIC_CITATION_RE = /\[\d+(?:[-,]\s*\d+)*\]|\([A-Z][A-Za-z-]+\s+et\s+al\.?,?\s*\d{4}\)|\b(?:doi:|arXiv:|RFC\s*\d+|Fig\.\s*\d+)\b/giu;

const TIER_RANK: Readonly<Record<SmartRoutingTier, number>> = {
    simple: 0,
    standard: 1,
    complex: 2,
};

function countMatches(text: string, pattern: RegExp): number {
    return text.match(pattern)?.length ?? 0;
}

function countMathNotation(text: string): number {
    let hits = countMatches(text, MATH_SYMBOL_OR_COMMAND_RE);
    for (const match of text.matchAll(INLINE_DOLLAR_SPAN_RE)) {
        const inner = match[1]!;
        if (INLINE_MATH_SIGNAL_RE.test(inner) && !CURRENCY_PROSE_RE.test(inner)) {
            hits += 1;
        }
    }
    return hits;
}

/** 计算经中日韩字符加权（2x）归一化后的有效文本长度，使中英日韩共用同一字符阈值尺度。 */
export function computeEffectiveComplexityChars(text: string): number {
    const collapsed = text.trim().replace(/\s+/gu, ' ');
    if (!collapsed) return 0;
    const cjkCount = countMatches(collapsed, CJK_SCRIPT_RE);
    return collapsed.length + cjkCount;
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

    const effectiveChars = computeEffectiveComplexityChars(normalized);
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
    const sentences = countMatches(normalized, SENTENCE_TERMINATOR_RE);
    if (sentences >= 3) {
        score += 12;
        reasons.push('multi-sentence');
    } else if (sentences === 2) {
        score += 5;
    }
    const clauseSignals = countMatches(normalized, CLAUSE_PUNCTUATION_RE) + countMatches(normalized, SUBORDINATE_MARKER_RE);
    if (clauseSignals >= 2) {
        score += 8;
        reasons.push('complex-clauses');
    }

    // 步骤 3：技术代码、数学符号与学术引用密度分（0–25）。
    let domainScore = 0;
    const technicalHits = countMatches(normalized, TECHNICAL_CODE_RE);
    if (technicalHits >= 2) {
        domainScore += 12;
        reasons.push('technical-code');
    } else if (technicalHits === 1) {
        domainScore += 6;
        reasons.push('technical-code');
    }
    if (countMathNotation(normalized) > 0) {
        domainScore += 10;
        reasons.push('math-notation');
    }
    if (countMatches(normalized, ACADEMIC_CITATION_RE) > 0) {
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
