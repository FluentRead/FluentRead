/**
 * @file tests/complexityClassifier.test.ts
 * 文件职责：验证翻译文本复杂度分类器的 CJK 归一化长度、句法结构、代码/数学/引用密度、术语/上下文加权与批量最大池化算法。
 * 主要内容：覆盖 classifyTranslationComplexity 与 computeEffectiveComplexityChars 的所有评分分支、自定义阈值边界、空输入与多元素批量最大池化。
 * 模块边界：纯算法单测，零外部副作用或全局状态依赖。
 */

import {describe, expect, it} from 'vitest';
import {
    classifyTranslationComplexity,
    computeEffectiveComplexityChars,
} from '@/src/core/translation/complexityClassifier';

describe('translation complexity classifier', () => {
    it('computes CJK-weighted effective length and handles empty inputs', () => {
        expect(computeEffectiveComplexityChars('   ')).toBe(0);
        expect(computeEffectiveComplexityChars('Hello world')).toBe(11);
        expect(computeEffectiveComplexityChars('你好世界')).toBe(8);

        expect(classifyTranslationComplexity({origin: '   '})).toEqual({
            tier: 'simple',
            score: 0,
            effectiveChars: 0,
            reasons: ['empty'],
        });
        expect(classifyTranslationComplexity({origin: []})).toEqual({
            tier: 'simple',
            score: 0,
            effectiveChars: 0,
            reasons: ['empty'],
        });
    });

    it('classifies short phrases as simple, medium prose as standard, and dense/long technical prose as complex', () => {
        const simple = classifyTranslationComplexity({origin: 'Save changes'});
        expect(simple.tier).toBe('simple');
        expect(simple.score).toBeLessThan(25);
        expect(simple.reasons).toContain('short-text');

        const twoSentenceStandard = classifyTranslationComplexity({
            origin: 'This module handles configuration normalization. It keeps all defaults predictable and deterministic across restarts and sync.',
        });
        expect(twoSentenceStandard.tier).toBe('standard');
        expect(twoSentenceStandard.reasons).toContain('medium-text');

        const singleTechHit = classifyTranslationComplexity({
            origin: 'Call renderChart to display the updated metric for the current workspace view.',
            glossaryHitCount: 1,
        });
        expect(singleTechHit.reasons).toContain('technical-code');
        expect(singleTechHit.reasons).toContain('glossary-terms');

        const complex = classifyTranslationComplexity({
            origin: 'Although the distributed consensus protocol guarantees linearizability (Smith et al., 2024) [1-3]; however, under Byzantine faults where ∑_{i=1}^n x_i ≥ 2f+1 and `--strict-mode` invokes `verifyQuorumState(node_id)`, latency degrades! Furthermore, recovery requires deterministic snapshots. Finally, see RFC 9110 for details.',
            glossaryHitCount: 4,
            hasDiscourseContext: true,
        });
        expect(complex.tier).toBe('complex');
        expect(complex.score).toBeGreaterThanOrEqual(55);
        expect(complex.reasons).toEqual(expect.arrayContaining([
            'multi-sentence',
            'complex-clauses',
            'technical-code',
            'math-notation',
            'academic-citation',
            'glossary-terms',
            'discourse-context',
        ]));

        const longPlain = classifyTranslationComplexity({
            origin: 'A'.repeat(400),
            simpleMaxChars: 100,
            complexMinChars: 350,
        });
        expect(longPlain.tier).toBe('complex');
        expect(longPlain.reasons).toContain('long-text');

        // Currency amounts and plain dollar-wrapped text must NOT false-positive as LaTeX math notation
        const currencyProse = classifyTranslationComplexity({
            origin: 'Costs $10 for kids and $20 for adults, save $5-$10, tag $plain$ and $10 USD + tax$',
        });
        expect(currencyProse.reasons).not.toContain('math-notation');
        expect(currencyProse.tier).toBe('simple');

        const inlineLatex = classifyTranslationComplexity({
            origin: 'Given $x = 1$ and $y_i + z^2$, verify the bound.',
        });
        expect(inlineLatex.reasons).toContain('math-notation');
    });

    it('max-pools batches so complex items are never diluted by short neighbors', () => {
        const singleBatch = classifyTranslationComplexity({origin: ['OK']});
        expect(singleBatch.tier).toBe('simple');
        expect(singleBatch.reasons).not.toContain('batch-max-pool');

        const mixedBatch = classifyTranslationComplexity({
            origin: [
                'OK',
                'Cancel',
                'Although `computeTensorNorm(input_vec)` satisfies ∑ x_i ≤ 1 (Vaswani et al., 2017) [1], nevertheless multi-head attention requires careful scaling; therefore we normalize variance across heads. See Fig. 2.',
                'Done',
            ],
            glossaryHitCount: 3,
            hasDiscourseContext: true,
        });
        expect(mixedBatch.tier).toBe('complex');
        expect(mixedBatch.reasons).toContain('batch-max-pool');

        // Tie-breaking by higher score and then longer effectiveChars within same tier
        const tieBreak = classifyTranslationComplexity({
            origin: ['Hi', 'Hello there friend', 'Hello there friend!'],
            simpleMaxChars: 200,
            complexMinChars: 500,
        });
        expect(tieBreak.tier).toBe('simple');
        expect(tieBreak.effectiveChars).toBe(19);
    });
});
