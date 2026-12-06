import {describe, expect, it, vi} from 'vitest';
import {
    buildPaperEntityIndex,
    createIncrementalPaperIndexer,
    createReadingPositionStack,
    createSymbolOccurrenceMatcher,
    DEFAULT_PAPER_INDEX_LIMITS,
    extractAcronymDefinitions,
    extractInlineCitations,
    extractSymbolDefinitions,
    findAcronymOccurrences,
    findPaperHitsAtPoint,
    findSymbolOccurrences,
    formatCitationCopyText,
    formatEntityCopyText,
    formatPaperSymbolDisplay,
    getPaperEntity,
    isReferencesHeading,
    matchLinkToBibliography,
    normalizeAuthorYearKey,
    normalizePaperIndexLimits,
    normalizeSymbolKey,
    parseBibliographyBlock,
    resolveNearestDefinition,
    type PaperCitationEntry,
    type PaperDefinitionCandidate,
    type PaperDocumentInput,
} from '@/src/core/paper-index/public';
import {paperIndexChineseMessages, paperIndexMessages} from '@/src/core/i18n/messages/paperIndex';
import type {UiLanguage} from '@/src/core/i18n';

describe('paper-index citations', () => {
    it('recognizes standard references headings across English and Chinese', () => {
        expect(isReferencesHeading('References')).toBe(true);
        expect(isReferencesHeading('7. Bibliography')).toBe(true);
        expect(isReferencesHeading('参考文献')).toBe(true);
        expect(isReferencesHeading('  ')).toBe(false);
        expect(isReferencesHeading('Introduction')).toBe(false);
        expect(isReferencesHeading('References '.repeat(12))).toBe(false);
    });

    it('normalizes author-year keys with diacritics and punctuation', () => {
        expect(normalizeAuthorYearKey('Müller', '2024a')).toBe('muller:2024a');
        expect(normalizeAuthorYearKey('O’Connor', '2019')).toBe('oconnor:2019');
        expect(normalizeAuthorYearKey('', '2024')).toBe('');
        expect(normalizeAuthorYearKey('Smith', '')).toBe('');
    });

    it('parses numbered, multi-entry, and author-year bibliography blocks with bounded clamping', () => {
        const anchor = {surface: 'pdf-layout' as const, pageNumber: 8, rect: {x: 0.1, y: 0.2, width: 0.8, height: 0.08}};
        expect(parseBibliographyBlock('short', anchor)).toEqual([]);

        const multi = parseBibliographyBlock(
            '[1] Ashish Vaswani, Noam Shazeer. (2017). "Attention Is All You Need". NeurIPS.\n[2] Devlin, J., & Chang, M. (2019). BERT: Pre-training of Deep Bidirectional Transformers. NAACL.',
            anchor,
        );
        expect(multi).toHaveLength(2);
        expect(multi[0]).toMatchObject({
            id: 'cit:1',
            kind: 'citation',
            citeKey: '[1]',
            numericKeys: [1],
            authorYearKeys: ['vaswani:2017'],
            title: 'Attention Is All You Need',
            year: '2017',
        });
        expect(multi[1]).toMatchObject({
            id: 'cit:2',
            kind: 'citation',
            citeKey: '[2]',
            numericKeys: [2],
            authorYearKeys: ['devlin:2019'],
            year: '2019',
        });

        const dotNumbered = parseBibliographyBlock(
            '1. Brown, T. et al. Language Models are Few-Shot Learners. NeurIPS.\n2. Short',
            anchor,
            60,
        );
        expect(dotNumbered).toHaveLength(1);
        expect(dotNumbered[0].numericKeys).toEqual([1]);
        expect(dotNumbered[0].rawReference.endsWith('…')).toBe(true);
        expect(dotNumbered[0].authors).toContain('Brown');

        // 无年份且无句号分隔的单句编号条目
        const noPeriod = parseBibliographyBlock('[8] Anonymous technical memorandum without period', anchor);
        expect(noPeriod).toHaveLength(1);
        expect(noPeriod[0].title).toBeUndefined();

        const authorYearOnly = parseBibliographyBlock(
            'Lewis, P., Perez, E. (2020). Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks. NeurIPS.',
            anchor,
        );
        expect(authorYearOnly).toHaveLength(1);
        expect(authorYearOnly[0]).toMatchObject({
            id: 'cit:lewis:2020',
            kind: 'citation',
            citeKey: 'Lewis et al., 2020',
            authorYearKeys: ['lewis:2020'],
        });

        // 无年份且无编号的普通段落不误建文献条目
        expect(parseBibliographyBlock('This paragraph contains no year and no bracketed number.', anchor)).toEqual([]);
        // 年份在开头且无作者前缀
        const bareYear = parseBibliographyBlock('[9] 2023 Anonymous Technical Report without author prefix.', anchor);
        expect(bareYear).toHaveLength(1);
        expect(bareYear[0].numericKeys).toEqual([9]);
        // 仅标点或仅 et al. 的作者前缀
        const punctuationOnlyAuthor = parseBibliographyBlock('[10] , (2022). Standalone title entry here.', anchor);
        expect(punctuationOnlyAuthor).toHaveLength(1);
        expect(punctuationOnlyAuthor[0].authorYearKeys).toEqual([]);
        const etAlOnly = parseBibliographyBlock('[11] et al. (2021). Minimal citation text here.', anchor);
        expect(etAlOnly).toHaveLength(1);
        expect(etAlOnly[0].authorYearKeys).toEqual([]);
        // 空分号前缀（beforeYear="; Smith" -> firstChunk=""）与无标题短尾
        const semicolonAuthor = parseBibliographyBlock('[12] ; Smith (2021). Semicolon prefix citation text.', anchor);
        expect(semicolonAuthor).toHaveLength(1);
        expect(semicolonAuthor[0].authorYearKeys).toEqual([]);
        const noTitleAfterYear = parseBibliographyBlock('[13] Smith, A. (2022).', anchor);
        expect(noTitleAfterYear).toHaveLength(1);
        expect(noTitleAfterYear[0].title).toBeUndefined();
    });

    it('extracts numeric ranges, comma lists, parenthetical and inline author-year citations', () => {
        const text = 'Prior work [1, 1, 1-2, 2], [2, 4-6], [0], [1-50] and (Vaswani et al., 2017; Vaswani et al., 2017; Smith & Jones, 2023) plus Brown et al., 2020 and (only 2024) and (no year here).';
        const hits = extractInlineCitations(text);
        expect(hits.map(hit => ({label: hit.label, nums: hit.numericKeys, authors: hit.authorYearKeys}))).toEqual([
            {label: '[1, 1, 1-2, 2]', nums: [1, 2], authors: []},
            {label: '[2, 4-6]', nums: [2, 4, 5, 6], authors: []},
            {label: '(Vaswani et al., 2017; Vaswani et al., 2017; Smith & Jones, 2023)', nums: [], authors: ['vaswani:2017', 'smith:2023']},
            {label: 'Brown et al., 2020', nums: [], authors: ['brown:2020']},
        ]);
        // 括号内已匹配的作者年份不被内联规则重复命中
        expect(extractInlineCitations('See (Vaswani et al., 2017).')).toHaveLength(1);
    });

    it('matches PDF internal link destinations to bibliography entries by label or Y coordinate', () => {
        const citations: PaperCitationEntry[] = [
            {
                id: 'cit:1',
                kind: 'citation',
                citeKey: '[1]',
                numericKeys: [1],
                authorYearKeys: ['vaswani:2017'],
                rawReference: '[1] Vaswani et al., 2017.',
                targetAnchor: {surface: 'pdf-layout', pageNumber: 10, rect: {x: 0.1, y: 0.15, width: 0.8, height: 0.05}},
                occurrences: [],
            },
            {
                id: 'cit:2',
                kind: 'citation',
                citeKey: '[2]',
                numericKeys: [2],
                authorYearKeys: ['devlin:2019'],
                rawReference: '[2] Devlin et al., 2019.',
                targetAnchor: {surface: 'pdf-layout', pageNumber: 10, rect: {x: 0.1, y: 0.4, width: 0.8, height: 0.05}},
                occurrences: [],
            },
            {
                id: 'cit:3',
                kind: 'citation',
                citeKey: '[3]',
                numericKeys: [3],
                authorYearKeys: [],
                rawReference: '[3] No rect entry.',
                targetAnchor: {surface: 'pdf-layout', pageNumber: 10},
                occurrences: [],
            },
        ];
        const baseRect = {x: 0.2, y: 0.3, width: 0.04, height: 0.02};
        expect(matchLinkToBibliography({pageNumber: 1, rect: baseRect, targetPageNumber: 99}, citations)).toBeUndefined();
        expect(matchLinkToBibliography({pageNumber: 1, rect: baseRect, targetPageNumber: 10, label: '[2]'}, citations)?.id).toBe('cit:2');
        expect(matchLinkToBibliography({pageNumber: 1, rect: baseRect, targetPageNumber: 10, label: 'Vaswani et al., 2017'}, citations)?.id).toBe('cit:1');
        expect(matchLinkToBibliography({pageNumber: 1, rect: baseRect, targetPageNumber: 10, label: '[99]'}, citations)?.id).toBe('cit:1');
        expect(matchLinkToBibliography({pageNumber: 1, rect: baseRect, targetPageNumber: 10, targetNormY: 0.17}, citations)?.id).toBe('cit:1');
        expect(matchLinkToBibliography({pageNumber: 1, rect: baseRect, targetPageNumber: 10, targetNormY: 0.36}, citations)?.id).toBe('cit:2');
        expect(matchLinkToBibliography({pageNumber: 1, rect: baseRect, targetPageNumber: 10, targetNormY: 0.9}, citations)).toBeUndefined();
    });
});

describe('paper-index acronyms & symbols', () => {
    it('extracts forward and reverse acronym definitions, ignores noise, and finds occurrences', () => {
        const anchor = {surface: 'pdf-layout' as const, pageNumber: 1};
        const text = [
            'We introduce Retrieval-Augmented Generation (RAG), Mixture of Experts (MoE), Retrieval of Information (RI) and Large Language Models (LLMs).',
            'Also NLP (Natural Language Processing) is used.',
            'Ignore Portable Document Format (PDF), non-matching phrase (XYZ), single (SS), lowercase (Ab), of Experts (OE), and (AB) without words.',
            'Reverse BAD (Wrong Words Here) and PDF (Portable Document Format) and Low (Lower Case) are ignored.',
            '   ',
        ].join('\n');
        const defs = extractAcronymDefinitions(text, anchor, 1_000_000, 120, '译文');
        expect(defs.map(d => [d.acronym, d.expansion])).toEqual([
            ['RAG', 'Retrieval-Augmented Generation'],
            ['MoE', 'Mixture of Experts'],
            ['RI', 'Retrieval of Information'],
            ['LLM', 'Large Language Models'],
            ['NLP', 'Natural Language Processing'],
        ]);
        expect(defs[0].definition.sentence.endsWith('…')).toBe(true);
        expect(defs[0].definition.translatedSentence).toBe('译文');

        expect(extractAcronymDefinitions('   ', anchor, 0)).toEqual([]);
        expect(extractAcronymDefinitions('!!! (ZZ)', anchor, 0)).toEqual([]);

        const known = new Set(['RAG', 'MoE', 'LLM']);
        expect(findAcronymOccurrences('RAG uses MoE and LLMs and OTHER systems.', known)).toEqual([
            {acronym: 'RAG', start: 0, end: 3},
            {acronym: 'MoE', start: 9, end: 12},
            {acronym: 'LLM', start: 17, end: 21},
        ]);
        expect(findAcronymOccurrences('', known)).toEqual([]);
        expect(findAcronymOccurrences('RAG', new Set())).toEqual([]);
    });

    it('normalizes LaTeX/Unicode symbols, extracts explicit & heuristic definitions, and locates occurrences', () => {
        expect(normalizeSymbolKey('$\\theta_t$')).toEqual({
            canonicalKey: 'θ_t',
            displayText: 'θ_t',
            displayLatex: '\\theta_t',
            baseSymbol: 'θ',
            parts: ['θ', 't'],
        });
        expect(normalizeSymbolKey('W_Q^{(l)}')).toEqual({
            canonicalKey: 'W_Q^(l)',
            displayText: 'W_Q^(l)',
            displayLatex: 'W_Q^{(l)}',
            baseSymbol: 'W',
            parts: ['W', 'Q', 'l'],
        });
        expect(normalizeSymbolKey('\\mathcal{L}_{\\text{CE}}')).toMatchObject({
            canonicalKey: 'L_CE',
            baseSymbol: 'L',
            parts: ['L', 'CE'],
        });
        expect(formatPaperSymbolDisplay('θ_t', '\\theta_t')).toBe('θₜ');
        expect(formatPaperSymbolDisplay('L_cal', '\\mathcal{L}_{\\text{cal}}')).toBe('ℒ_cal');
        expect(formatPaperSymbolDisplay('W_Q^(l)', 'W_Q^{(l)}')).toBe('W_Q⁽ˡ⁾');
        expect(formatPaperSymbolDisplay('R^d', '\\mathbb{R}^d')).toBe('ℝᵈ');
        expect(formatPaperSymbolDisplay('X', '\\mathbb{X}')).toBe('X');
        expect(formatPaperSymbolDisplay('x', '\\hat{x}')).toBe('x\u0302');
        expect(formatPaperSymbolDisplay('θ', '\\tilde{\\theta}')).toBe('θ\u0303');
        expect(formatPaperSymbolDisplay('v', '\\vec{v}')).toBe('v\u20D7');
        expect(formatPaperSymbolDisplay('l', '\\ell')).toBe('ℓ');
        expect(formatPaperSymbolDisplay('x', '$x_{i+1}^{T}$')).toBe('xᵢ₊₁ᵀ');
        expect(formatPaperSymbolDisplay('x', 'x_{12345}^{abcdefg}')).toBe('x_12345^abcdefg');
        expect(formatPaperSymbolDisplay('x', 'x_{  }^{@}')).toBe('x_^@');
        expect(formatPaperSymbolDisplay('θ_t')).toBe('θₜ');
        expect(formatPaperSymbolDisplay('α')).toBe('α');
        expect(formatPaperSymbolDisplay('   ', '   ')).toBe('');
        expect(normalizeSymbolKey('x_x')).toMatchObject({baseSymbol: 'x', parts: ['x']});
        expect(normalizeSymbolKey('')).toBeNull();
        expect(normalizeSymbolKey('$$')).toBeNull();
        expect(normalizeSymbolKey('\\text{ }')).toBeNull();
        expect(normalizeSymbolKey('a')).toBeNull();
        expect(normalizeSymbolKey('123')).toBeNull();
        expect(normalizeSymbolKey('word')).toBeNull();
        expect(normalizeSymbolKey('x'.repeat(60))).toBeNull();
        expect(normalizeSymbolKey('___')).toBeNull();

        const anchor = {surface: 'pdf-layout' as const, pageNumber: 2};
        const text = [
            'Let $\\theta_t$ be the state where $\\theta_t$ denotes the model parameters at step t.',
            'Where a denotes noise.',
            'Let $W_Q^{(l)}$ be the query projection matrix. We define $\\alpha$ as the learning rate. Where θ denotes base angle. Let $\\mathcal{L}_{\\text{cal}}$ denote the calibration loss.',
            '其中 $\\lambda$ 表示正则化权重。',
            'Also $Q_k \\in \\mathbb{R}^d$. Also $x \\in \\mathbb{R}$.',
            '   ',
        ].join('\n');
        const defs = extractSymbolDefinitions(text, anchor, 2_000_000, 50, '中文译文');
        expect(defs.map(d => [d.symbol.canonicalKey, d.definition.confidence])).toEqual([
            ['θ_t', 'explicit'],
            ['W_Q^(l)', 'explicit'],
            ['α', 'explicit'],
            ['θ', 'explicit'],
            ['L_cal', 'explicit'],
            ['λ', 'explicit'],
            ['Q_k', 'heuristic'],
        ]);
        expect(defs[0].definition.sentence.endsWith('…')).toBe(true);

        const built = buildPaperEntityIndex({
            documentId: 'sym-test',
            pages: [{pageNumber: 1, blocks: [{text}]}],
        });
        const symbolMap = new Map([...built.symbols.values()].map(item => [item.canonicalKey, item]));
        const occs = findSymbolOccurrences('Using Q_k, \\theta_t and θ_t with α and alpha_word.', symbolMap);
        expect(occs.map(o => o.canonicalKey)).toEqual(['Q_k', 'θ_t', 'θ_t', 'α']);
        expect(findSymbolOccurrences('', symbolMap)).toEqual([]);
        expect(findSymbolOccurrences('θ_t', new Map())).toEqual([]);

        // 预编译符号匹配器：空集合、空记号、空文本与重复调用结果一致，优先长记号并忽略重复登记
        const emptyMatcher = createSymbolOccurrenceMatcher(new Map());
        expect(emptyMatcher('θ_t')).toEqual([]);
        const blankTokenMatcher = createSymbolOccurrenceMatcher(new Map([['', {canonicalKey: '', displayLatex: ''}]])) ;
        expect(blankTokenMatcher('abc')).toEqual([]);
        const matcher = createSymbolOccurrenceMatcher(symbolMap);
        expect(matcher('')).toEqual([]);
        expect(matcher('Using Q_k, \\theta_t and θ_t with α and alpha_word.')).toEqual(occs);
        expect(matcher('\\theta_t + θ_t')).toEqual([
            {canonicalKey: 'θ_t', start: 0, end: 8},
            {canonicalKey: 'θ_t', start: 11, end: 14},
        ]);
    });
});

describe('paper-index incremental builder, limits, and query helpers', () => {
    const sampleDoc: PaperDocumentInput = {
        documentId: 'paper-1706',
        pages: [
            {
                pageNumber: 1,
                blocks: [
                    {
                        text: 'We introduce Retrieval-Augmented Generation (RAG) [1] and cite Vaswani et al., 2017 and Unknown et al., 2025. Also θ_t is used early.',
                        translatedText: '我们引入了检索增强生成（RAG）[1]。',
                        segmentIndex: 0,
                        rect: {x: 0.1, y: 0.2, width: 0.7, height: 0.08},
                        latexTokens: ['\\beta_0', 'θ', 'θ_t'],
                    },
                    {text: '   '},
                ],
                links: [{pageNumber: 1, rect: {x: 0.45, y: 0.21, width: 0.05, height: 0.02}, targetPageNumber: 3, targetNormY: 0.12, label: '[1]'}],
            },
            {
                pageNumber: 2,
                blocks: [
                    {
                        text: 'where $\\theta_t$ denotes the hidden state. Where $\\theta$ denotes base angle. Let L_cal denote loss. Let γ denote rate. Retrieval-Augmented Generation (RAG) retrieves documents [1].',
                        segmentIndex: 1,
                        rect: {x: 0.1, y: 0.3, width: 0.7, height: 0.08},
                        latexTokens: ['\\theta_t', '\\mathcal{L}_{\\text{cal}}', '\\gamma', '123'],
                    },
                ],
            },
            {
                pageNumber: 3,
                blocks: [
                    {text: 'References', kind: 'heading', rect: {x: 0.1, y: 0.05, width: 0.3, height: 0.04}},
                    {
                        text: '[1] Ashish Vaswani. (2017). "Attention Is All You Need". NeurIPS.',
                        kind: 'bibliography',
                        rect: {x: 0.1, y: 0.1, width: 0.8, height: 0.06},
                    },
                ],
            },
        ],
    };

    it('normalizes limits and builds full entity index with position-sensitive queries', () => {
        expect(normalizePaperIndexLimits()).toEqual(DEFAULT_PAPER_INDEX_LIMITS);
        expect(normalizePaperIndexLimits({maxSymbols: 10, maxAcronyms: 0, frameBudgetMs: -1})).toEqual({
            ...DEFAULT_PAPER_INDEX_LIMITS,
            maxSymbols: 10,
        });

        const index = buildPaperEntityIndex(sampleDoc);
        expect(index.truncated).toBe(false);
        expect(index.stats.citationCount).toBe(1);
        expect(index.stats.acronymCount).toBe(1);
        expect(index.stats.symbolCount).toBeGreaterThanOrEqual(2);
        expect(getPaperEntity(index, 'cit:1')?.kind).toBe('citation');
        expect(getPaperEntity(index, 'acr:RAG')?.kind).toBe('acronym');
        expect(getPaperEntity(index, 'sym:θ_t')?.kind).toBe('symbol');
        expect(index.symbols.get('sym:θ')?.displayLatex).toBe('\\theta');
        expect(index.symbols.get('sym:L_cal')?.displayLatex).toBe('\\mathcal{L}_{\\text{cal}}');
        expect(index.symbols.get('sym:γ')?.displayLatex).toBe('\\gamma');
        expect(getPaperEntity(index, 'missing')).toBeUndefined();

        // 热区面积更小的精确 PDF Link 应排在整块之前；同面积按 orderKey 排序
        const hits = findPaperHitsAtPoint(index, 1, 0.47, 0.22);
        expect(hits[0]?.entityId).toBe('cit:1');
        expect(hits.length).toBeGreaterThanOrEqual(2);
        expect(findPaperHitsAtPoint(index, 1, 0.99, 0.99)).toEqual([]);
        expect(findPaperHitsAtPoint(index, 99, 0.5, 0.5)).toEqual([]);

        // 位置敏感定义：第 1 页早于第 2 页显式定义，第 1 页仅 heuristic；在 orderKey=0 处早于所有定义 -> definedLater: true
        const theta = index.symbols.get('sym:θ_t')!;
        expect(theta.definitions.length).toBe(2);
        const beforeAll = resolveNearestDefinition(theta.definitions, 0);
        expect(beforeAll?.definedLater).toBe(true);
        const laterDef = resolveNearestDefinition(theta.definitions, 2_500_000);
        expect(laterDef?.definedLater).toBe(false);
        expect(resolveNearestDefinition([], 0)).toBeUndefined();

        // 显式与启发式混合排序
        const mixedDefs: PaperDefinitionCandidate[] = [
            {anchor: {surface: 'pdf-layout', pageNumber: 1}, sentence: 'h1', confidence: 'heuristic', orderKey: 100},
            {anchor: {surface: 'pdf-layout', pageNumber: 2}, sentence: 'e1', confidence: 'explicit', orderKey: 200},
            {anchor: {surface: 'pdf-layout', pageNumber: 3}, sentence: 'e2', confidence: 'explicit', orderKey: 300},
            {anchor: {surface: 'pdf-layout', pageNumber: 4}, sentence: 'e3', confidence: 'explicit', orderKey: 400},
        ];
        expect(resolveNearestDefinition(mixedDefs, 150)?.primary.sentence).toBe('h1');
        expect(resolveNearestDefinition(mixedDefs, 250)?.primary.sentence).toBe('e1');
        expect(resolveNearestDefinition(mixedDefs, 350)?.primary.sentence).toBe('e2');
        expect(resolveNearestDefinition(mixedDefs, 50)).toMatchObject({primary: {sentence: 'e1'}, definedLater: true});
        expect(resolveNearestDefinition([mixedDefs[0]], 50)).toMatchObject({primary: {sentence: 'h1'}, definedLater: true});

        // 复制格式化
        const cit = index.citations.get('cit:1')!;
        expect(formatCitationCopyText(cit)).toContain('Attention Is All You Need');
        expect(formatCitationCopyText({...cit, rawReference: '   '})).toBe('[1]');
        expect(formatEntityCopyText(cit)).toContain('Attention Is All You Need');
        const acr = index.acronyms.get('acr:RAG')!;
        expect(acr.definitions.length).toBe(2);
        expect(formatEntityCopyText(acr, acr.definitions[0])).toContain('RAG — Retrieval-Augmented Generation');
        expect(formatEntityCopyText(acr)).toBe('RAG — Retrieval-Augmented Generation');
        expect(formatEntityCopyText(theta, theta.definitions[1])).toContain('\\theta_t');
        expect(formatEntityCopyText({...theta, displayLatex: undefined})).toBe('θ_t');
    });

    it('slices work within frame budget, prioritizes visible pages, merges links, and supports cancel & truncation', async () => {
        let clock = 0;
        const frames: Array<() => void> = [];
        const cancelFrame = vi.fn();
        const progress = vi.fn();

        const indexer = createIncrementalPaperIndexer(sampleDoc, {
            limits: {frameBudgetMs: 4},
            now: () => {clock += 5; return clock;},
            scheduleFrame: cb => {frames.push(cb); return frames.length;},
            cancelFrame,
            onProgress: progress,
        });

        // 先走一步应仅扫描部分页并让出主线程
        const first = indexer.step();
        expect(first.done).toBe(false);
        expect(indexer.isDone()).toBe(false);

        // 动态提升第 2 页优先级（忽略无效页号与空数组）
        indexer.prioritizePages([2, 999]);
        indexer.prioritizePages([999]);
        indexer.prioritizePages([]);

        const runPromise = indexer.run();
        while (frames.length) frames.shift()!();
        const finished = await runPromise;
        expect(finished.stats.pagesIndexed).toBe(3);
        expect(indexer.isDone()).toBe(true);
        expect(indexer.step().done).toBe(true);
        indexer.prioritizePages([1]); // 已完成时忽略

        // 完成后懒合并额外 PDF Link（含空链接列表）
        indexer.mergeLinks(2, []);
        const merged = indexer.mergeLinks(2, [
            {pageNumber: 2, rect: {x: 0.6, y: 0.31, width: 0.04, height: 0.02}, targetPageNumber: 3, targetNormY: 0.11},
            {pageNumber: 2, rect: {x: 0.6, y: 0.31, width: 0.04, height: 0.02}, targetPageNumber: 3, targetNormY: 0.11},
            {pageNumber: 2, rect: {x: 0.7, y: 0.31, width: 0.04, height: 0.02}, targetPageNumber: 99},
        ]);
        expect(merged.occurrencesByPage.get(2)?.some(hit => hit.entityId === 'cit:1')).toBe(true);

        // 测试中途取消
        let cClock = 0;
        const cFrames: Array<() => void> = [];
        const cCancel = vi.fn();
        const cancellable = createIncrementalPaperIndexer(sampleDoc, {
            limits: {frameBudgetMs: 1},
            now: () => {cClock += 10; return cClock;},
            scheduleFrame: cb => {cFrames.push(cb); return 42;},
            cancelFrame: cCancel,
        });
        const pending = cancellable.run();
        expect(cFrames).toHaveLength(1);
        cancellable.cancel();
        expect(cCancel).toHaveBeenCalledWith(42);
        cFrames.shift()!();
        const partial = await pending;
        expect(partial.stats.pagesIndexed).toBeLessThan(3);

        // 测试默认调度器取消与 run()
        const defaultCanceller = createIncrementalPaperIndexer(sampleDoc, {limits: {frameBudgetMs: 0.0001}, now: () => {cClock += 10; return cClock;}});
        void defaultCanceller.run();
        defaultCanceller.cancel();
        const defaultRun = await createIncrementalPaperIndexer(sampleDoc).run();
        expect(defaultRun.stats.pagesIndexed).toBe(3);

        // 测试无文献时 mergeLinks 直接返回 & 硬上限截断诚实标记 truncated: true
        const emptyIdx = createIncrementalPaperIndexer({documentId: 'empty', pages: [{pageNumber: 1, blocks: [{text: 'Plain text [99].'}]}]});
        expect(emptyIdx.mergeLinks(1, [{pageNumber: 1, rect: {x: 0.1, y: 0.1, width: 0.1, height: 0.1}, targetPageNumber: 1}]).stats.citationCount).toBe(0);

        // 测试共享相同编号/作者键的不同文献 ID 覆盖去重索引分支
        const sharedKeys = buildPaperEntityIndex({
            documentId: 'shared-keys',
            pages: [],
            citations: [
                {id: 'cit:a', kind: 'citation', citeKey: '[1]', numericKeys: [1], authorYearKeys: ['vaswani:2017'], rawReference: '[1] Ref A.'},
                {id: 'cit:b', kind: 'citation', citeKey: '[1]', numericKeys: [1], authorYearKeys: ['vaswani:2017'], rawReference: '[1] Ref B.'},
            ],
        });
        expect(sharedKeys.stats.citationCount).toBe(2);

        const truncated = buildPaperEntityIndex({
            ...sampleDoc,
            citations: [
                {id: 'cit:1', kind: 'citation', citeKey: '[1]', numericKeys: [1], authorYearKeys: ['vaswani:2017'], rawReference: '[1] Ref A.'},
                {id: 'cit:1', kind: 'citation', citeKey: '[1]', numericKeys: [1], authorYearKeys: ['vaswani:2017'], rawReference: '[1] Dup.'},
                {id: 'cit:2', kind: 'citation', citeKey: '[2]', numericKeys: [2], authorYearKeys: [], rawReference: '[2] Ref B.'},
            ],
        }, {maxCitations: 1, maxAcronyms: 1, maxSymbols: 1, maxOccurrences: 1});
        expect(truncated.truncated).toBe(true);
        expect(truncated.stats.citationCount).toBe(1);
        expect(truncated.stats.occurrenceCount).toBe(1);

        const acronymCapped = buildPaperEntityIndex({
            documentId: 'acr-cap',
            pages: [{
                pageNumber: 1,
                blocks: [{text: 'Retrieval-Augmented Generation (RAG) and Natural Language Processing (NLP).'}],
            }],
        }, {maxAcronyms: 1});
        expect(acronymCapped.truncated).toBe(true);
        expect(acronymCapped.stats.acronymCount).toBe(1);
    });

    it('manages reading position stack with deduplication and bounded depth', () => {
        const stack = createReadingPositionStack(2);
        expect(stack.canGoBack()).toBe(false);
        expect(stack.size()).toBe(0);
        expect(stack.pop()).toBeUndefined();

        stack.push({pageNumber: 2, scrollTop: 400});
        stack.push({pageNumber: 2, scrollTop: 404});
        expect(stack.size()).toBe(1);

        stack.push({pageNumber: 5, scrollTop: 900});
        stack.push({pageNumber: 8, scrollTop: 1200});
        expect(stack.size()).toBe(2);
        expect(stack.entries().map(entry => entry.pageNumber)).toEqual([5, 8]);
        expect(stack.peek()?.pageNumber).toBe(8);
        expect(stack.pop()?.pageNumber).toBe(8);
        expect(stack.canGoBack()).toBe(true);
        stack.clear();
        expect(stack.canGoBack()).toBe(false);
    });

    it('provides complete 8-locale modular i18n messages for paper-index', () => {
        const locales: UiLanguage[] = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'];
        const zhKeys = Object.keys(paperIndexChineseMessages).sort();
        expect(zhKeys.length).toBeGreaterThanOrEqual(25);
        for (const locale of locales) {
            const catalog = paperIndexMessages[locale];
            expect(Object.keys(catalog).sort(), locale).toEqual(zhKeys);
            for (const [key, value] of Object.entries(catalog)) {
                expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
                expect(value, `${locale}:${key}`).not.toContain(`[${locale}]`);
            }
        }
    });
});
