import {describe, expect, it, vi} from 'vitest';
import {createGlossaryLibrary} from '@/src/core/glossary';
import type {DocumentSegment} from '@/src/features/document-translation/core/document';
import {
    applyObsidianGlossaryPostPass,
    detectObsidianGlossaryFormat,
    exportObsidianGlossary,
    importObsidianGlossary,
    prepareObsidianGlossarySegments,
} from '../integrations/obsidian/glossaryTbx';
import {buildObsidianPdfPageLink, renderBilingualPdfNote} from '../integrations/obsidian/output';
import {
    buildObsidianPdfCacheKey,
    createMemoryPdfPageCacheStore,
    groupPdfSegmentsByPage,
    translatePdfSegmentsWithPageCache,
} from '../integrations/obsidian/pdf';

describe('Obsidian TBX/CSV glossary import, export, and pre/post application', () => {
    it('detects supported glossary file formats and imports TBX, CSV, TSV, JSON, or content-sniffed files', () => {
        expect(detectObsidianGlossaryFormat('terms.tbx')).toBe('tbx');
        expect(detectObsidianGlossaryFormat('TERMS.XML')).toBe('tbx');
        expect(detectObsidianGlossaryFormat('terms.csv')).toBe('csv');
        expect(detectObsidianGlossaryFormat('terms.tsv')).toBe('tsv');
        expect(detectObsidianGlossaryFormat('terms.json')).toBe('json');
        expect(detectObsidianGlossaryFormat('notes.md')).toBeNull();

        const lib = createGlossaryLibrary([]);
        lib.name = 'Obsidian NLP';
        lib.sourceLanguage = 'en';
        lib.targetLanguage = 'zh-Hans';
        lib.entries = [
            {id: '1', source: 'Transformer', target: '变换器', caseSensitive: true},
            {id: '2', source: 'attention', target: '注意力', caseSensitive: false},
        ];

        const tbx = exportObsidianGlossary(lib);
        expect(tbx).toContain('<tbx');
        const fromTbxFormat = importObsidianGlossary(tbx, 'tbx');
        expect(fromTbxFormat.errors).toEqual([]);
        expect(fromTbxFormat.acceptedEntries).toBe(2);

        const fromXmlFile = importObsidianGlossary(tbx, 'vault/nlp.xml');
        expect(fromXmlFile.acceptedEntries).toBe(2);

        const fromSniffedXml = importObsidianGlossary(tbx, 'vault/glossary.dat');
        expect(fromSniffedXml.acceptedEntries).toBe(2);

        const csv = exportObsidianGlossary(lib, 'csv');
        const fromSniffedCsv = importObsidianGlossary(csv, 'vault/glossary.txt');
        expect(fromSniffedCsv.acceptedEntries).toBe(2);
    });

    it('applies post-pass replacements safely with ASCII boundaries and CJK terms', () => {
        const entries = [
            {source: 'API', target: '接口', caseSensitive: true},
            {source: 'attention', target: '注意力', caseSensitive: false},
            {source: '神经网络', target: 'Neural Net', caseSensitive: false},
            {source: 'Keep', target: '', caseSensitive: false},
            {source: 'Same', target: 'Same', caseSensitive: false},
            {source: 'Absent', target: '缺失', caseSensitive: false},
        ];
        const source = 'Use API for RAPID Attention with 神经网络 Keep Same';
        const rawTranslated = '使用 API 实现 RAPID Attention 和 神经网络 Keep Same';
        const fixed = applyObsidianGlossaryPostPass(source, rawTranslated, entries);
        expect(fixed).toBe('使用 接口 实现 RAPID 注意力 和 Neural Net Keep Same');
    });

    it('protects terms before translation and restores cleanly or recovers via post-pass when tokens are mangled', () => {
        const lib = createGlossaryLibrary([]);
        lib.enabled = true;
        lib.sourceLanguage = 'en';
        lib.targetLanguage = 'zh-Hans';
        lib.entries = [
            {id: '1', source: 'Transformer', target: '变换器', caseSensitive: true},
            {id: '2', source: 'attention', target: '注意力', caseSensitive: false},
        ];

        const segments: DocumentSegment[] = [
            {id: 0, source: 'Transformer uses attention.'},
            {id: 1, source: 'Plain sentence without terms.'},
        ];

        // Empty libraries pass straight through
        const passthrough = prepareObsidianGlossarySegments(segments, [], {sourceLanguage: 'en', targetLanguage: 'zh-Hans'});
        expect(passthrough.matchedCount).toBe(0);
        expect(passthrough.restore(['甲', '乙'])).toEqual(['甲', '乙']);

        // Matched segments protect terms with placeholders and restore verbatim
        const batch = prepareObsidianGlossarySegments(segments, [lib], {sourceLanguage: 'en', targetLanguage: 'zh-Hans'});
        expect(batch.matchedCount).toBe(2);
        expect(batch.segments[0].source).not.toContain('Transformer');
        expect(batch.segments[1].source).toBe('Plain sentence without terms.');

        const cleanRestored = batch.restore([
            batch.segments[0].source.replace('uses', '使用'),
            '普通句子。',
        ]);
        expect(cleanRestored).toEqual(['变换器 使用 注意力.', '普通句子。']);

        // When MT drops a placeholder and echoes raw term, restore recovers without leaking tokens
        const firstToken = batch.segments[0].source.match(/__FRTERM_[a-z0-9_]+__/u)![0];
        const mangledRestored = batch.restore([
            `${firstToken} 使用 attention.`,
            undefined as unknown as string,
        ]);
        expect(mangledRestored[0]).toBe('变换器 使用 注意力.');
        expect(mangledRestored[0]).not.toContain('__FRTERM_');
        expect(mangledRestored[1]).toBe('Plain sentence without terms.');
    });
});

describe('Obsidian native PDF page deep links and collapsible bilingual Callouts', () => {
    it('builds clamped native PDF page deep links and renders collapsible bilingual callouts', () => {
        expect(buildObsidianPdfPageLink('papers/attention.pdf', 3)).toBe('[[papers/attention.pdf#page=3]]');
        expect(buildObsidianPdfPageLink('paper.pdf', 0)).toBe('[[paper.pdf#page=1]]');

        const segments: DocumentSegment[] = [
            {id: 0, source: 'First page intro', contextLabel: '第 1 页'},
            {id: 1, source: 'Missing translation line'},
            {id: 2, source: 'Second page note', contextLabel: '第 2 页'},
        ];
        const defaultNote = renderBilingualPdfNote('papers/attention.pdf', segments, ['第一页简介']);
        expect(defaultNote).toContain('原 PDF：[[papers/attention.pdf]]');
        expect(defaultNote).toContain('## 第 1 页 · [[papers/attention.pdf#page=1]]');
        expect(defaultNote).toContain('## 第 2 页 · [[papers/attention.pdf#page=2]]');
        expect(defaultNote).toContain('> [!quote]- 原文 · [[papers/attention.pdf#page=1]]');
        expect(defaultNote).toContain('> [!note]+ 译文\n> 第一页简介');
        expect(defaultNote).toContain('> Missing translation line');

        const customNote = renderBilingualPdfNote('paper.pdf', segments, ['一', '二', '三'], {
            collapseSource: false,
            collapseTranslation: true,
            includePageDeepLinks: false,
        });
        expect(customNote).toContain('## 第 1 页\n');
        expect(customNote).not.toContain('#page=');
        expect(customNote).toContain('> [!quote]+ 原文\n');
        expect(customNote).toContain('> [!note]- 译文\n');

        const trailingSlash = renderBilingualPdfNote('papers/', [{id: 0, source: 'Fallback title'}], ['标题']);
        expect(trailingSlash).toContain('# papers/ · 双语翻译');
    });
});

describe('Obsidian PDF per-page cache and checkpoint resume', () => {
    it('generates versioned cache keys, groups segments by page, and enforces bounded LRU store', async () => {
        const keyA = buildObsidianPdfCacheKey({
            sourcePath: 'papers/a.pdf',
            mtime: 100,
            size: 2048,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        });
        const keyB = buildObsidianPdfCacheKey({
            sourcePath: 'papers/a.pdf',
            mtime: 100,
            size: 2048,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
            glossaryRevision: 'rev-1',
        });
        expect(keyA).not.toBe(keyB);

        const grouped = groupPdfSegmentsByPage([
            {id: 0, source: 'Implicit page 1'},
            {id: 1, source: 'Page 2 start', contextLabel: '第 2 页'},
            {id: 2, source: 'Page 2 cont'},
        ]);
        expect(grouped.map(g => [g.pageNumber, g.segments.length])).toEqual([[1, 1], [2, 2]]);

        const store = createMemoryPdfPageCacheStore(2);
        expect(await store.get('missing')).toBeNull();
        await store.set({version: 1, cacheKey: 'k1', totalPages: 1, pages: {1: {0: '甲'}}, updatedAt: 1});
        await store.set({version: 1, cacheKey: 'k2', totalPages: 1, pages: {1: {0: '乙'}}, updatedAt: 2});
        // Touch k1 and ensure returned copy is isolated
        const hit = await store.get('k1');
        hit!.pages[1][0] = 'mutated';
        expect((await store.get('k1'))?.pages[1][0]).toBe('甲');
        // Insert k3 -> evicts k2 (oldest)
        await store.set({version: 1, cacheKey: 'k3', totalPages: 1, pages: {1: {0: '丙'}}, updatedAt: 3});
        expect(await store.get('k2')).toBeNull();
        await store.delete('k3');
        expect(await store.get('k3')).toBeNull();
    });

    it('saves per-page checkpoints, resumes interrupted translations from cached pages, and respects abort signals', async () => {
        const segments: DocumentSegment[] = [
            {id: 0, source: 'P1 A', contextLabel: '第 1 页'},
            {id: 1, source: 'P1 B'},
            {id: 2, source: 'P2 A', contextLabel: '第 2 页'},
            {id: 3, source: 'P3 A', contextLabel: '第 3 页'},
        ];
        const store = createMemoryPdfPageCacheStore();
        const cacheKey = buildObsidianPdfCacheKey({
            sourcePath: 'papers/resume.pdf',
            mtime: 42,
            size: 512,
            sourceLanguage: 'en',
            targetLanguage: 'zh-Hans',
        });

        // Pre-aborted signal throws AbortError immediately
        const preAbort = new AbortController();
        preAbort.abort();
        await expect(translatePdfSegmentsWithPageCache(segments, {
            cacheKey,
            store,
            signal: preAbort.signal,
            translatePage: vi.fn(),
        })).rejects.toMatchObject({name: 'AbortError'});

        // First run finishes page 1, then fails on page 2 -> page 1 checkpoint stays saved
        const firstTranslate = vi.fn(async (pageSegments: readonly DocumentSegment[], pageNumber: number) => {
            if (pageNumber === 2) throw new Error('Network interrupted on page 2');
            return pageSegments.map(s => `译:${s.source}`);
        });
        await expect(translatePdfSegmentsWithPageCache(segments, {
            cacheKey,
            store,
            translatePage: firstTranslate,
        })).rejects.toThrow('Network interrupted on page 2');
        expect(firstTranslate).toHaveBeenCalledTimes(2);

        // Second run resumes: page 1 comes from cache (0 calls), pages 2 and 3 get translated
        const progressEvents: Array<{pageNumber: number; resumedFromCache: boolean}> = [];
        const resumeTranslate = vi.fn(async (pageSegments: readonly DocumentSegment[], pageNumber: number) => {
            // Return missing slot on page 3 intentionally to verify source fallback
            if (pageNumber === 3) return [];
            return pageSegments.map(s => `续:${s.source}`);
        });
        const resumed = await translatePdfSegmentsWithPageCache(segments, {
            cacheKey,
            store,
            translatePage: resumeTranslate,
            onProgress: (info) => progressEvents.push({pageNumber: info.pageNumber, resumedFromCache: info.resumedFromCache}),
        });
        expect(resumed.cachedPages).toBe(1);
        expect(resumed.translatedPages).toBe(2);
        expect(resumed.totalPages).toBe(3);
        expect(resumeTranslate).toHaveBeenCalledTimes(2);
        expect(resumed.translations).toEqual(['译:P1 A', '译:P1 B', '续:P2 A', 'P3 A']);
        expect(progressEvents).toEqual([
            {pageNumber: 1, resumedFromCache: true},
            {pageNumber: 2, resumedFromCache: false},
            {pageNumber: 3, resumedFromCache: false},
        ]);

        // Abort during translatePage AND abort right before next page both throw AbortError
        const midAbort = new AbortController();
        await expect(translatePdfSegmentsWithPageCache(segments, {
            cacheKey: `${cacheKey}:abort-mid`,
            store,
            signal: midAbort.signal,
            translatePage: async () => {
                midAbort.abort();
                return ['ignored'];
            },
        })).rejects.toMatchObject({name: 'AbortError'});

        const loopAbort = new AbortController();
        await expect(translatePdfSegmentsWithPageCache(segments, {
            cacheKey,
            store,
            signal: loopAbort.signal,
            translatePage: vi.fn(),
            onProgress: () => loopAbort.abort(),
        })).rejects.toMatchObject({name: 'AbortError'});
    });
});
