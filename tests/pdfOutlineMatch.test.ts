import {describe, expect, it} from 'vitest';
import {
    extractPdfOutlinePrefix,
    matchPdfOutlineCandidate,
    normalizePdfOutlineText,
    resolvePdfOutlineTranslation,
    type PdfOutlineMatchCandidate,
} from '@/src/features/document-translation/core/pdfOutlineMatch';

describe('pdfOutlineMatch', () => {
    it('normalizes ligatures, dashes, quotes, whitespace, and casing', () => {
        expect(normalizePdfOutlineText('  Efﬁcient “Self–Attention” — Model’s  Overview  '))
            .toBe('efficient "self-attention" - model\'s overview');
    });

    it('extracts common chapter, numeric, roman, appendix, and CJK numbering prefixes without stripping years or technical tokens', () => {
        expect(extractPdfOutlinePrefix('1 Introduction')).toEqual({prefix: '1 ', numbering: '1', rest: 'Introduction'});
        expect(extractPdfOutlinePrefix('3.2.1 Scaled Dot-Product Attention')).toEqual({
            prefix: '3.2.1 ', numbering: '3.2.1', rest: 'Scaled Dot-Product Attention',
        });
        expect(extractPdfOutlinePrefix('3.2.1缩放点积注意力')).toEqual({
            prefix: '3.2.1', numbering: '3.2.1', rest: '缩放点积注意力',
        });
        expect(extractPdfOutlinePrefix('1.引言')).toEqual({prefix: '1.', numbering: '1', rest: '引言'});
        expect(extractPdfOutlinePrefix('Chapter 2: Model Architecture')).toEqual({
            prefix: 'Chapter 2: ', numbering: 'Chapter 2', rest: 'Model Architecture',
        });
        expect(extractPdfOutlinePrefix('Appendix A.1 Proofs')).toEqual({
            prefix: 'Appendix A.1 ', numbering: 'Appendix A.1', rest: 'Proofs',
        });
        expect(extractPdfOutlinePrefix('第一章：引言')).toEqual({prefix: '第一章：', numbering: '第一章', rest: '引言'});
        expect(extractPdfOutlinePrefix('(1) Background')).toEqual({prefix: '(1) ', numbering: '(1)', rest: 'Background'});
        expect(extractPdfOutlinePrefix('I. Related Work')).toEqual({prefix: 'I. ', numbering: 'I', rest: 'Related Work'});
        expect(extractPdfOutlinePrefix('A Proofs')).toEqual({prefix: 'A ', numbering: 'A', rest: 'Proofs'});
        expect(extractPdfOutlinePrefix('1   ')).toBeUndefined();
        expect(extractPdfOutlinePrefix('2024 Annual Report')).toBeUndefined();
        expect(extractPdfOutlinePrefix('3D Vision')).toBeUndefined();
        expect(extractPdfOutlinePrefix('3-SAT Complexity')).toBeUndefined();
        expect(extractPdfOutlinePrefix('Introduction')).toBeUndefined();
    });

    it('matches unnumbered native bookmarks to numbered headings and handles punctuation/hyphenation variations', () => {
        const candidates: PdfOutlineMatchCandidate[] = [
            {segmentIndex: 0, source: '   ', isHeading: true, y: 20},
            {segmentIndex: 1, source: '1 Introduction', isHeading: true, y: 60},
            {segmentIndex: 2, source: '3.2.1 Scaled Dot-Product Attention', isHeading: true, y: 180},
            {segmentIndex: 3, source: '3.3 Position- wise Feed- Forward Networks*', isHeading: true, y: 260},
            {segmentIndex: 4, source: '4 Why Self-Attention:', isHeading: false, y: 340},
            {segmentIndex: 5, source: '5 Training', isHeading: false, y: 420},
            {segmentIndex: 6, source: 'Exact Non-Heading', isHeading: false, y: 500},
        ];

        expect(matchPdfOutlineCandidate('   ', candidates)).toBeUndefined();
        expect(matchPdfOutlineCandidate('---', candidates)).toBeUndefined();
        expect(matchPdfOutlineCandidate('Unmatched Custom Bookmark', candidates)).toBeUndefined();
        expect(matchPdfOutlineCandidate('Introduction', candidates)?.segmentIndex).toBe(1);
        expect(matchPdfOutlineCandidate('1. Introduction', candidates)?.segmentIndex).toBe(1);
        expect(matchPdfOutlineCandidate('Scaled Dot-Product Attention', candidates)?.segmentIndex).toBe(2);
        expect(matchPdfOutlineCandidate('Position-wise Feed-Forward Networks', candidates)?.segmentIndex).toBe(3);
        expect(matchPdfOutlineCandidate('Why Self-Attention', candidates)?.segmentIndex).toBe(4);
        expect(matchPdfOutlineCandidate('Training', candidates)?.segmentIndex).toBe(5);
        expect(matchPdfOutlineCandidate('Exact Non-Heading', candidates)?.segmentIndex).toBe(6);
    });

    it('prioritizes headings over body blocks, disambiguates by y coordinate, and respects rejectAmbiguous', () => {
        const mixed: PdfOutlineMatchCandidate[] = [
            {segmentIndex: 10, source: 'Attention', isHeading: false, y: 400},
            {segmentIndex: 11, source: 'Attention', isHeading: true, y: 120},
            {segmentIndex: 12, source: '3.2 Attention', isHeading: true, y: 200},
        ];
        expect(matchPdfOutlineCandidate('Attention', mixed)?.segmentIndex).toBe(11);

        const repeated: PdfOutlineMatchCandidate[] = [
            {segmentIndex: 20, source: '1 Introduction', isHeading: true},
            {segmentIndex: 21, source: '1 Introduction', isHeading: true, y: 320},
            {segmentIndex: 22, source: '1 Introduction', isHeading: true},
            {segmentIndex: 23, source: '1 Introduction', isHeading: true, y: 620},
        ];
        expect(matchPdfOutlineCandidate('1 Introduction', repeated, {rejectAmbiguous: true})).toBeUndefined();
        expect(matchPdfOutlineCandidate('1 Introduction', repeated)?.segmentIndex).toBe(20);
        expect(matchPdfOutlineCandidate('1 Introduction', repeated, {targetY: 310})?.segmentIndex).toBe(21);
        expect(matchPdfOutlineCandidate('1 Introduction', repeated, {targetY: 10})?.segmentIndex).toBe(20);
    });

    it('aligns matched segment translations to bookmark numbering and rejects untranslated echoes', () => {
        expect(resolvePdfOutlineTranslation('Introduction', '1 Introduction', undefined)).toBeUndefined();
        expect(resolvePdfOutlineTranslation('Introduction', '1 Introduction', '   ')).toBeUndefined();
        // 原样回显的正文片段不能误判为已译书签。
        expect(resolvePdfOutlineTranslation('Introduction', '1 Introduction', '1 Introduction')).toBeUndefined();
        expect(resolvePdfOutlineTranslation('Introduction', '1 Introduction', '1. Introduction')).toBeUndefined();
        expect(resolvePdfOutlineTranslation('Introduction', '1 Introduction', '1 引言')).toBe('引言');
        expect(resolvePdfOutlineTranslation('Scaled Dot-Product Attention', '3.2.1 Scaled Dot-Product Attention', '3.2.1缩放点积注意力'))
            .toBe('缩放点积注意力');
        expect(resolvePdfOutlineTranslation('Introduction', '1 Introduction', '第一章 引言')).toBe('第一章 引言');
        expect(resolvePdfOutlineTranslation('Introduction', '1 Introduction', '引言')).toBe('引言');
        expect(resolvePdfOutlineTranslation('1. Introduction', 'Introduction', '引言')).toBe('1. 引言');
        expect(resolvePdfOutlineTranslation('1. Introduction', 'Introduction', '1 引言')).toBe('1 引言');
        expect(resolvePdfOutlineTranslation('1. Introduction', '1 Introduction', '1 引言')).toBe('1 引言');
        expect(resolvePdfOutlineTranslation('Conclusion', '', '结论 ')).toBe('结论 ');
    });
});
