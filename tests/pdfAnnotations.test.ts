import {parseHTML} from 'linkedom';
import {describe, expect, it, vi} from 'vitest';
import {PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, degrees} from 'pdf-lib';
import {normalizePdfAnnotations, PDF_ANNOTATION_COLORS, PDF_ANNOTATION_LIMIT, pdfHypothesisUrl, type PdfAnnotation} from '@/src/features/document-translation/core/pdfAnnotations';
import {
    captureHypothesisDomHighlights,
    convertHypothesisAnnotationsToPdfAnnotations,
    HYPOTHESIS_IMPORT_MAX_BYTES,
    mergePdfAnnotations,
    parseHypothesisJsonPayload,
    resolveHypothesisColorTag,
} from '@/src/features/document-translation/core/hypothesisExport';
import {exportPdfAnnotations} from '@/src/features/document-translation/services/pdfAnnotationExport';
import {restoreDocumentHistoryRevisions} from '@/src/features/document-translation/services/history';
import type {ParsedDocument, PdfDocumentPage} from '@/src/features/document-translation/core/document';

const mark = (changes: Partial<PdfAnnotation> = {}): PdfAnnotation => ({id: 'mark-1', page: 1, kind: 'highlight', color: 'yellow', quote: 'Selected words', note: '翻译备注', rects: [{x: .1, y: .2, width: .3, height: .04}], ...changes});

describe('PDF annotation history boundary', () => {
    it('clones valid annotations, clips rectangles, preserves reflow identity and bounds stored text', () => {
        const input = mark({quote: 'a'.repeat(5000), note: '中'.repeat(5000), sourceId: 'pdf-1-segment-0', rects: [{x: -.1, y: -.1, width: .4, height: .4}, {x: .8, y: .8, width: .5, height: .5}]});
        const output = normalizePdfAnnotations([input], 1);
        expect(output[0]).toMatchObject({sourceId: input.sourceId, quote: 'a'.repeat(4000), note: '中'.repeat(4000)});
        expect(output[0].rects[0]).toEqual({x: 0, y: 0, width: .30000000000000004, height: .30000000000000004});
        expect(output[0].rects[1].width).toBeCloseTo(.2);
        expect(output[0]).not.toBe(input); expect(output[0].rects).not.toBe(input.rects);
        expect(input.rects[0].x).toBe(-.1);
    });
    it('rejects malformed, duplicate, out-of-page, empty and oversized selections', () => {
        expect(normalizePdfAnnotations(null, 1)).toEqual([]);
        const invalid = [null, 1, {}, mark({id: ''}), mark({id: 'x'.repeat(101)}), mark({page: 0}), mark({page: 2}), mark({page: .5}), mark({kind: 'bad' as any}), mark({color: '__proto__' as any}), mark({quote: ''}), mark({quote: 3 as any}), mark({note: 1 as any}), mark({rects: undefined as any}), mark({rects: []}), mark({rects: Array(129).fill({x: 0, y: 0, width: 1, height: 1})}), mark({rects: [null as any, {x: NaN, y: 0, width: .1, height: .1}, {x: '0' as any, y: 0, width: .1, height: .1}, {x: 2, y: 0, width: 1, height: 1}, {x: 0, y: 0, width: 0, height: 1}]})];
        expect(normalizePdfAnnotations(invalid, 1)).toEqual([]);
        expect(normalizePdfAnnotations([mark(), mark({note: 'duplicate'})], 1)).toEqual([mark()]);
        expect(normalizePdfAnnotations([mark({sourceId: 'x'.repeat(101)})], 1)[0].sourceId).toBeUndefined();
        expect(normalizePdfAnnotations(Array.from({length: 1200}, (_, index) => mark({id: String(index)})), 1)).toHaveLength(PDF_ANNOTATION_LIMIT);
    });
    it('restores annotations with the same document history and ignores them on non-PDF documents', () => {
        const document: ParsedDocument = {fileName: 'test.pdf', format: 'pdf', label: 'PDF', parts: [], segments: [{id: 0, source: 'source'}], binary: {kind: 'pdf', bytes: new Uint8Array(), pages: [{pageNumber: 1, width: 100, height: 100, blocks: [], segmentIndexes: [0]}]}};
        const record = {total: 1, translations: ['target'], parsedVersion: 1, pdfAnnotations: [mark(), mark({page: 4})]};
        expect(restoreDocumentHistoryRevisions(record, document, 1).pdfAnnotations).toEqual([mark()]);
        expect(restoreDocumentHistoryRevisions(record, {...document, binary: undefined}, 1).pdfAnnotations).toBeUndefined();
        expect(restoreDocumentHistoryRevisions({...record, pdfAnnotations: undefined}, document, 1).pdfAnnotations).toBeUndefined();
    });
});

describe('explicit Hypothesis navigation', () => {
    it('uses the official proxy for a public source and removes only the fragment', () => {
        expect(pdfHypothesisUrl('https://arxiv.org/pdf/1706.03762#page=2')).toBe('https://via.hypothes.is/https://arxiv.org/pdf/1706.03762');
        expect(pdfHypothesisUrl('http://example.org/a.pdf')).toBe('https://via.hypothes.is/http://example.org/a.pdf');
    });
    it.each(['', 'not a URL', 'file:///private/paper.pdf', 'blob:https://example.org/id', 'javascript:alert(1)', 'chrome-extension://id/file.pdf', 'https://name:password@example.org/a.pdf', 'https://example.org/a.pdf?token=private', 'http://localhost/a.pdf', 'http://wiki.local/a.pdf', 'http://a.localhost/a.pdf', 'http://intranet/a.pdf', 'http://127.0.0.1/a.pdf', 'http://[::1]/a.pdf', 'https://via.hypothes.is/https://example.org/a.pdf'])('does not forward %s', url => {expect(pdfHypothesisUrl(url)).toBeUndefined();});
});

describe('native PDF annotation export', () => {
    it.each([0, 90, 180, 270, -90])('preserves the source and existing annotations and maps a cropped %i degree page', async angle => {
        const original = await PDFDocument.create();
        const page = original.addPage([600, 800]); page.setCropBox(30, 50, 500, 700); page.setRotation(degrees(angle));
        page.drawText('Original selectable text');
        const prior = original.context.register(original.context.obj({Type: 'Annot', Subtype: 'Text', Rect: [30, 50, 40, 60], Contents: PDFHexString.fromText('Existing note')}));
        page.node.addAnnot(prior);
        const bytes = await original.save(), before = bytes.slice();
        const loadSpy = vi.spyOn(PDFDocument, 'load');
        try {
            const output = await exportPdfAnnotations(bytes, [mark(), mark({id: 'underline', kind: 'underline', color: 'green', note: ''}), mark({page: 100})]);
            expect(loadSpy).toHaveBeenCalledWith(bytes);
            expect(loadSpy.mock.calls[0]?.[0]).toBe(bytes);
            expect(bytes).toEqual(before);
            const exported = await PDFDocument.load(output), restored = exported.getPages()[0];
        expect(restored.getCropBox()).toEqual(page.getCropBox()); expect(restored.getRotation()).toEqual(page.getRotation());
        expect(restored.node.Annots()!.size()).toBe(3);
        const annotation = restored.node.Annots()!.lookup(1, PDFDict);
        expect(annotation.lookup(PDFName.of('Subtype'), PDFName).toString()).toBe('/Highlight');
        expect(annotation.lookup(PDFName.of('Contents'), PDFHexString).decodeText()).toBe('Selected words\n\n翻译备注');
        const quads = annotation.lookup(PDFName.of('QuadPoints'), PDFArray).asArray().map(value => (value as PDFNumber).asNumber());
        const normalized = ((angle % 360) + 360) % 360;
        const point = normalized === 0 ? [80, 610] : normalized === 90 ? [130, 120] : normalized === 180 ? [480, 190] : [430, 680];
        expect(quads.slice(0, 2)).toEqual(point); expect(quads).toHaveLength(8);
        const appearance = annotation.lookup(PDFName.of('AP'), PDFDict); expect(appearance.has(PDFName.of('N'))).toBe(true);
        const underline = restored.node.Annots()!.lookup(2, PDFDict);
        expect(underline.lookup(PDFName.of('Subtype'), PDFName).toString()).toBe('/Underline');
        expect(underline.lookup(PDFName.of('Contents'), PDFHexString).decodeText()).toBe('Selected words');
        } finally {
            loadSpy.mockRestore();
        }
    });
    it('handles multiline marks, crop/media intersection and invalid crop fallbacks without dropping original pages', async () => {
        const original = await PDFDocument.create(); const a = original.addPage([100, 200]); a.setCropBox(-10, 20, 150, 150);
        const b = original.addPage([200, 100]); b.setCropBox(300, 300, 10, 10);
        const bytes = await original.save();
        const output = await exportPdfAnnotations(bytes, [mark({rects: [{x: 0, y: 0, width: .2, height: .1}, {x: .1, y: .5, width: .3, height: .1}]}), mark({id: 'two', page: 2, color: 'pink'})]);
        const saved = await PDFDocument.load(output); expect(saved.getPageCount()).toBe(2);
        const quad = (index: number) => saved.getPages()[index].node.Annots()!.lookup(0, PDFDict).lookup(PDFName.of('QuadPoints'), PDFArray).asArray().map(n => (n as PDFNumber).asNumber());
        expect(quad(0)).toHaveLength(16); expect(quad(0).slice(0, 2)).toEqual([0, 170]);
        expect(quad(1).slice(0, 2)).toEqual([20, 80]);
        const empty = await PDFDocument.load(await exportPdfAnnotations(bytes, [])); expect(empty.getPageCount()).toBe(2); expect(empty.getPages()[0].node.Annots()).toBeUndefined();
        await expect(exportPdfAnnotations(new Uint8Array([0, 1, 2]), [mark()])).rejects.toThrow();
    });
    it('supports expanded red and blue annotation colors in normalization and native PDF /C RGB export', async () => {
        expect(PDF_ANNOTATION_COLORS.red).toBe('#ef4444');
        expect(PDF_ANNOTATION_COLORS.blue).toBe('#60a5fa');
        const normalized = normalizePdfAnnotations([
            mark({id: 'r1', color: 'red'}),
            mark({id: 'b1', color: 'blue', kind: 'underline'}),
        ], 1);
        expect(normalized.map(item => item.color)).toEqual(['red', 'blue']);

        const original = await PDFDocument.create();
        original.addPage([200, 300]);
        const bytes = await original.save();
        const output = await exportPdfAnnotations(bytes, normalized);
        const saved = await PDFDocument.load(output);
        const annots = saved.getPages()[0].node.Annots()!;
        const rgbOf = (idx: number) => annots.lookup(idx, PDFDict)
            .lookup(PDFName.of('C'), PDFArray)
            .asArray()
            .map(n => (n as PDFNumber).asNumber());
        expect(rgbOf(0)).toEqual([0xef / 255, 0x44 / 255, 0x44 / 255]);
        expect(rgbOf(1)).toEqual([0x60 / 255, 0xa5 / 255, 0xfa / 255]);
    });
});

describe('Hypothesis offline JSON & DOM to native PDF annotation export (#1358)', () => {
    const samplePages = (): PdfDocumentPage[] => [
        {
            pageNumber: 1,
            width: 200,
            height: 400,
            rotation: 0,
            segmentIndexes: [0, 1],
            blocks: [
                {
                    segmentIndex: 0,
                    x: 20,
                    y: 40,
                    width: 160,
                    height: 60,
                    fontSize: 12,
                    lineHeight: 16,
                    lineCount: 2,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                    source: 'Attention is all you need for sequence modeling.',
                    lines: [
                        {x: 20, y: 40, width: 140, height: 16, text: 'Attention is all you need'},
                        {x: 20, y: 60, width: 150, height: 16, text: 'for sequence modeling.'},
                    ],
                },
                {
                    segmentIndex: 1,
                    x: 20,
                    y: 140,
                    width: 160,
                    height: 40,
                    fontSize: 12,
                    lineHeight: 16,
                    lineCount: 1,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                },
                {
                    segmentIndex: -1,
                    x: 20,
                    y: 220,
                    width: 120,
                    height: 20,
                    fontSize: 10,
                    lineHeight: 12,
                    lineCount: 1,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                    source: '   ',
                },
                {
                    segmentIndex: -1,
                    x: 20,
                    y: 240,
                    width: 120,
                    height: 20,
                    fontSize: 10,
                    lineHeight: 12,
                    lineCount: 1,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                },
                {
                    segmentIndex: -1,
                    x: 20,
                    y: 260,
                    width: 120,
                    height: 20,
                    fontSize: 10,
                    lineHeight: 12,
                    lineCount: 1,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                    source: 'Footer repeat token alpha',
                },
            ],
        },
        {
            pageNumber: 2,
            width: 200,
            height: 400,
            rotation: 90,
            segmentIndexes: [2],
            blocks: [
                {
                    segmentIndex: 2,
                    x: 20,
                    y: 40,
                    width: 80,
                    height: 30,
                    fontSize: 12,
                    lineHeight: 14,
                    lineCount: 1,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                    source: 'Rotated ninety repeat token beta',
                },
            ],
        },
        {
            pageNumber: 3,
            width: 200,
            height: 400,
            rotation: 180,
            segmentIndexes: [3],
            blocks: [
                {
                    segmentIndex: 3,
                    x: 20,
                    y: 40,
                    width: 80,
                    height: 30,
                    fontSize: 12,
                    lineHeight: 14,
                    lineCount: 1,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                    source: 'Rotated one-eighty text',
                },
            ],
        },
        {
            pageNumber: 4,
            width: 200,
            height: 400,
            rotation: 270,
            segmentIndexes: [4],
            blocks: [
                {
                    segmentIndex: 4,
                    x: 20,
                    y: 40,
                    width: 80,
                    height: 30,
                    fontSize: 12,
                    lineHeight: 14,
                    lineCount: 1,
                    fontFamily: 'sans',
                    fontWeight: 400,
                    textAlign: 'left',
                    source: 'Rotated two-seventy text',
                },
            ],
        },
    ];

    it('resolves color tags with case-insensitive matching, non-string tolerance and yellow fallback', () => {
        expect(HYPOTHESIS_IMPORT_MAX_BYTES).toBe(10 * 1024 * 1024);
        expect(resolveHypothesisColorTag(['color-red'])).toBe('red');
        expect(resolveHypothesisColorTag([' RED '])).toBe('red');
        expect(resolveHypothesisColorTag(['color-blue'])).toBe('blue');
        expect(resolveHypothesisColorTag(['blue'])).toBe('blue');
        expect(resolveHypothesisColorTag(['color-green'])).toBe('green');
        expect(resolveHypothesisColorTag(['green'])).toBe('green');
        expect(resolveHypothesisColorTag(['color-pink'])).toBe('pink');
        expect(resolveHypothesisColorTag(['pink'])).toBe('pink');
        expect(resolveHypothesisColorTag(['color-yellow'])).toBe('yellow');
        expect(resolveHypothesisColorTag(['yellow'])).toBe('yellow');
        expect(resolveHypothesisColorTag([42, null, 'other', 'color-blue', 'color-red'])).toBe('blue');
        expect(resolveHypothesisColorTag(['unrelated'])).toBe('yellow');
        expect(resolveHypothesisColorTag(undefined)).toBe('yellow');
    });

    it('parses Hypothesis API v1 payloads, arrays, single objects and rejects invalid JSON safely', () => {
        expect(parseHypothesisJsonPayload('{bad json')).toEqual([]);
        expect(parseHypothesisJsonPayload(JSON.stringify({rows: [{id: '1'}]}))).toEqual([{id: '1'}]);
        expect(parseHypothesisJsonPayload([{id: '2'}])).toEqual([{id: '2'}]);
        expect(parseHypothesisJsonPayload({target: []})).toEqual([{target: []}]);
        expect(parseHypothesisJsonPayload({quote: 'hi'})).toEqual([{quote: 'hi'}]);
        expect(parseHypothesisJsonPayload({text: 'note'})).toEqual([{text: 'note'}]);
        expect(parseHypothesisJsonPayload({unrelated: true})).toEqual([]);
        expect(parseHypothesisJsonPayload(123)).toEqual([]);
    });

    it('converts Hypothesis JSON with TextQuoteSelector, prefix/suffix disambiguation, page hints, rotations, direct rects and DOM highlights into native PDF annotations', async () => {
        const pages = [
            ...samplePages(),
            {pageNumber: 5, width: 0, height: 0, segmentIndexes: [], blocks: []},
        ];
        const segments = [
            {id: 0, source: 'Attention is all you need for sequence modeling.'},
            {id: 1, source: 'Intro repeat token gamma and suffix'},
        ];

        // Empty pages skips all items + dom highlights
        expect(convertHypothesisAnnotationsToPdfAnnotations([{quote: 'a'}], {
            pages: [],
            domHighlights: [{page: 1, quote: 'a', rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}]}],
        })).toEqual({annotations: [], skipped: 2});

        const payload = {
            rows: [
                null,
                {
                    id: 'h-red-line',
                    text: 'Key transformer finding',
                    tags: ['paper', 'color-red'],
                    target: [
                        null,
                        {},
                        {
                            selector: [
                                null,
                                {type: 'TextQuoteSelector', exact: 'Attention is all you need'},
                            ],
                        },
                    ],
                },
                {
                    // Fallback to full block when lines don't match normalized quote individually
                    id: 'h-multiline-block',
                    text: 'Cross-line quote',
                    tags: ['color-blue', 'underline'],
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'need for'}],
                    }],
                },
                {
                    // Prefix + suffix disambiguation across 3 matching blocks ("repeat token")
                    // Matches: p1 block 1 ("Intro repeat token gamma and suffix"), p1 block 3 ("Footer repeat token alpha"), p2 ("Rotated ninety repeat token beta")
                    id: 'h-disambig-exact',
                    text: 'Disambiguated by prefix+suffix',
                    tags: ['color-green'],
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'repeat token', prefix: 'Intro', suffix: 'gamma'}],
                    }],
                },
                {
                    // Prefix/suffix partial (non-adjacent) scoring path: "Rotated" is non-adjacent before "repeat token" in p2
                    id: 'h-disambig-partial',
                    tags: ['color-pink'],
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'repeat token', prefix: 'Rotated', suffix: 'beta'}],
                    }],
                },
                {
                    // Suffix-only non-adjacent disambiguation (empty prefix + non-adjacent suffix in p1 segment 1)
                    id: 'h-disambig-suffix-only',
                    tags: ['color-yellow'],
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'repeat token', suffix: 'suffix'}],
                    }],
                },
                {
                    // Multi-match with neither prefix nor suffix (picks first match)
                    id: 'h-disambig-none',
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'repeat token'}],
                    }],
                },
                {
                    // Page hint via selector.pageNumber + 90 deg rotation
                    id: 'h-rot90',
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'repeat token'}, {pageNumber: 2}],
                    }],
                },
                {
                    // 180 deg rotation + selector.page
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'Rotated one-eighty text'}, {page: 3}],
                    }],
                },
                {
                    // 270 deg rotation
                    id: 'h-rot270',
                    target: [{
                        selector: [{type: 'TextQuoteSelector', exact: 'Rotated two-seventy text'}],
                    }],
                },
                {
                    // Direct rects on selector + top-level page/quote
                    id: 'h-direct-selector-rects',
                    quote: 'Direct selector rect',
                    page: 1,
                    tags: ['kind-underline', 'blue'],
                    target: [{
                        selector: [{rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}]}],
                    }],
                },
                {
                    // Top-level direct rects that fail normalization (empty quote) -> skipped
                    id: 'h-bad-direct',
                    quote: '',
                    page: 1,
                    rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}],
                },
                {
                    // Unmatched quote -> skipped
                    id: 'h-unmatched',
                    target: [{selector: [{type: 'TextQuoteSelector', exact: 'nonexistent text'}]}],
                },
                {
                    // Empty quote -> skipped
                    id: 'h-empty-quote',
                    target: [{selector: [{type: 'TextQuoteSelector', exact: '   '}]}],
                },
                {
                    // Duplicate id of h-red-line -> deduped & counted in skipped
                    id: 'h-red-line',
                    quote: 'Duplicate',
                    page: 1,
                    rects: [{x: 0.2, y: 0.2, width: 0.2, height: 0.05}],
                },
            ],
        };

        const result = convertHypothesisAnnotationsToPdfAnnotations(payload, {
            pages,
            segments,
            domHighlights: [
                {
                    page: 1,
                    quote: 'DOM highlight',
                    note: '  from dom  ',
                    tags: ['color-red'],
                    rects: [{x: 0.1, y: 0.3, width: 0.4, height: 0.05}],
                },
                {
                    id: 'dom-bad',
                    page: 99,
                    quote: 'Out of range page',
                    rects: [{x: 0.1, y: 0.3, width: 0.4, height: 0.05}],
                },
            ],
        });

        expect(result.skipped).toBe(6);
        expect(result.annotations.map(item => item.id)).toEqual([
            'h-red-line',
            'h-multiline-block',
            'h-disambig-exact',
            'h-disambig-partial',
            'h-disambig-suffix-only',
            'h-disambig-none',
            'h-rot90',
            'hypothesis-9',
            'h-rot270',
            'h-direct-selector-rects',
            'hypothesis-dom-1',
        ]);
        expect(result.annotations[0]).toMatchObject({
            page: 1,
            color: 'red',
            kind: 'highlight',
            note: 'Key transformer finding',
            rects: [{x: 0.1, y: 0.1, width: 0.7, height: 0.04}],
        });
        expect(result.annotations[1]).toMatchObject({
            page: 1,
            color: 'blue',
            kind: 'underline',
            rects: [{x: 0.1, y: 0.1, width: 0.8, height: 0.15}],
        });
        expect(result.annotations[2]).toMatchObject({page: 1, color: 'green', sourceId: 'pdf-1-segment-1'});
        expect(result.annotations[3]).toMatchObject({page: 2, color: 'pink', sourceId: 'pdf-2-segment-2'});
        expect(result.annotations[4]).toMatchObject({page: 1, color: 'yellow', sourceId: 'pdf-1-segment-1'});
        expect(result.annotations[5]).toMatchObject({page: 1, color: 'yellow', sourceId: 'pdf-1-segment-1'});
        expect(result.annotations[6]).toMatchObject({page: 2, color: 'yellow'});
        expect(result.annotations[7]).toMatchObject({page: 3, color: 'yellow'});
        expect(result.annotations[8]).toMatchObject({page: 4, color: 'yellow'});
        expect(result.annotations[9]).toMatchObject({page: 1, color: 'blue', kind: 'underline'});
        expect(result.annotations[10]).toMatchObject({id: 'hypothesis-dom-1', color: 'red', note: 'from dom'});

        // End-to-end native PDF export check with red + blue + yellow annotations
        const pdfDoc = await PDFDocument.create();
        for (let i = 0; i < 4; i += 1) pdfDoc.addPage([200, 400]);
        const exportedBytes = await exportPdfAnnotations(await pdfDoc.save(), result.annotations);
        const exportedPdf = await PDFDocument.load(exportedBytes);
        const p1Annots = exportedPdf.getPages()[0].node.Annots()!;
        expect(p1Annots.size()).toBe(7);
        const firstAnnot = p1Annots.lookup(0, PDFDict);
        expect(firstAnnot.lookup(PDFName.of('Subtype'), PDFName).toString()).toBe('/Highlight');
        expect(firstAnnot.lookup(PDFName.of('C'), PDFArray).asArray().map(n => (n as PDFNumber).asNumber()))
            .toEqual([0xef / 255, 0x44 / 255, 0x44 / 255]);
        const secondAnnot = p1Annots.lookup(1, PDFDict);
        expect(secondAnnot.lookup(PDFName.of('Subtype'), PDFName).toString()).toBe('/Underline');
        expect(secondAnnot.lookup(PDFName.of('C'), PDFArray).asArray().map(n => (n as PDFNumber).asNumber()))
            .toEqual([0x60 / 255, 0xa5 / 255, 0xfa / 255]);
    });

    it('captures <hypothesis-highlight> DOM rects safely and merges annotations without duplicates', () => {
        const pages = samplePages();
        expect(captureHypothesisDomHighlights(null, pages)).toEqual([]);
        const {document} = parseHTML(
            '<html><body><main>'
            + '<div class="pdf-page-frame">'
            + '<div data-fluentread-pdf-text data-pdf-page-number="1">'
            + '<hypothesis-highlight data-hypothesis-id="dom-1" data-hypothesis-tags="color-red, important">Captured quote</hypothesis-highlight>'
            + '<hypothesis-highlight>No id quote</hypothesis-highlight>'
            + '<hypothesis-highlight>   </hypothesis-highlight>'
            + '<hypothesis-highlight id="empty-rects">Zero rect quote</hypothesis-highlight>'
            + '</div></div>'
            + '<div class="pdf-page-frame"><div data-fluentread-pdf-text data-pdf-page-number="99"><hypothesis-highlight>Bad page</hypothesis-highlight></div></div>'
            + '</main></body></html>',
        );
        const main = document.querySelector('main')!;
        expect(captureHypothesisDomHighlights(main, [])).toEqual([]);
        const frames = main.querySelectorAll('.pdf-page-frame');
        frames[0]!.getBoundingClientRect = () => ({left: 10, top: 20, width: 200, height: 400} as DOMRect);
        frames[1]!.getBoundingClientRect = () => ({left: 10, top: 20, width: 200, height: 400} as DOMRect);
        const nodes = main.querySelectorAll('hypothesis-highlight');
        nodes[0]!.getClientRects = () => [{left: 30, top: 60, width: 100, height: 20}] as unknown as DOMRectList;
        nodes[1]!.getClientRects = () => [{left: 30, top: 100, width: 80, height: 20}] as unknown as DOMRectList;
        Object.defineProperty(nodes[2]!, 'textContent', {value: null, configurable: true});
        nodes[2]!.getClientRects = () => [{left: 30, top: 140, width: 80, height: 20}] as unknown as DOMRectList;
        nodes[3]!.getClientRects = () => [{left: 0, top: 0, width: 0, height: 0}] as unknown as DOMRectList;
        nodes[4]!.getClientRects = () => [{left: 30, top: 60, width: 80, height: 20}] as unknown as DOMRectList;

        const captured = captureHypothesisDomHighlights(main, pages);
        expect(captured).toEqual([
            {
                id: 'dom-1',
                page: 1,
                quote: 'Captured quote',
                tags: ['color-red', 'important'],
                rects: [{x: 0.1, y: 0.1, width: 0.5, height: 0.05}],
            },
            {
                id: 'hypothesis-dom-2',
                page: 1,
                quote: 'No id quote',
                rects: [{x: 0.1, y: 0.2, width: 0.4, height: 0.05}],
            },
        ]);

        const merged = mergePdfAnnotations(
            [mark({id: 'dom-1', note: 'keep existing'})],
            [mark({id: 'dom-1', note: 'incoming duplicate'}), mark({id: 'dom-2', color: 'blue'})],
            1,
        );
        expect(merged.map(item => [item.id, item.note, item.color])).toEqual([
            ['dom-1', 'keep existing', 'yellow'],
            ['dom-2', '翻译备注', 'blue'],
        ]);
    });

    it('groups multi-span <hypothesis-highlight> nodes sharing an id on the same page and caps rects at 128 (RSEC-11)', () => {
        const pages = samplePages();
        const {document} = parseHTML(
            '<html><body><main>'
            + '<div class="pdf-page-frame">'
            + '<div data-fluentread-pdf-text data-pdf-page-number="1">'
            + '<hypothesis-highlight data-hypothesis-id="multi-1">First span</hypothesis-highlight>'
            + '<hypothesis-highlight data-hypothesis-id="multi-1" data-hypothesis-tags="color-blue">Second span</hypothesis-highlight>'
            + '<hypothesis-highlight data-hypothesis-id="multi-1">First span</hypothesis-highlight>'
            + '</div></div>'
            + '</main></body></html>',
        );
        const main = document.querySelector('main')!;
        main.querySelector('.pdf-page-frame')!.getBoundingClientRect = () => ({left: 0, top: 0, width: 200, height: 400} as DOMRect);
        const spans = main.querySelectorAll('hypothesis-highlight');
        spans[0]!.getClientRects = () => Array.from({length: 100}, () => ({left: 20, top: 40, width: 40, height: 10})) as unknown as DOMRectList;
        spans[1]!.getClientRects = () => Array.from({length: 40}, () => ({left: 20, top: 60, width: 40, height: 10})) as unknown as DOMRectList;
        spans[2]!.getClientRects = () => [{left: 20, top: 80, width: 40, height: 10}] as unknown as DOMRectList;

        const captured = captureHypothesisDomHighlights(main, pages);
        expect(captured).toHaveLength(1);
        expect(captured[0]).toMatchObject({
            id: 'multi-1',
            page: 1,
            quote: 'First span Second span First span',
            tags: ['color-blue'],
        });
        expect(captured[0]!.rects).toHaveLength(128);

        // Capping at PDF_ANNOTATION_LIMIT for both explicit-id and implicit-id DOM highlights
        const manyExplicit = Array.from({length: PDF_ANNOTATION_LIMIT + 2}, (_, i) =>
            `<hypothesis-highlight data-hypothesis-id="exp-${i}">q${i}</hypothesis-highlight>`,
        ).join('');
        const {document: expDoc} = parseHTML(`<html><body><main><div class="pdf-page-frame"><div data-fluentread-pdf-text data-pdf-page-number="1">${manyExplicit}</div></div></main></body></html>`);
        const expMain = expDoc.querySelector('main')!;
        expMain.querySelector('.pdf-page-frame')!.getBoundingClientRect = () => ({left: 0, top: 0, width: 200, height: 400} as DOMRect);
        for (const el of expMain.querySelectorAll('hypothesis-highlight')) {
            el.getClientRects = () => [{left: 10, top: 10, width: 20, height: 10}] as unknown as DOMRectList;
        }
        expect(captureHypothesisDomHighlights(expMain, pages)).toHaveLength(PDF_ANNOTATION_LIMIT);

        const manyImplicit = Array.from({length: PDF_ANNOTATION_LIMIT + 2}, (_, i) =>
            `<hypothesis-highlight data-hypothesis-tags="color-green">imp${i}</hypothesis-highlight>`,
        ).join('');
        const {document: impDoc} = parseHTML(`<html><body><main><div class="pdf-page-frame"><div data-fluentread-pdf-text data-pdf-page-number="1">${manyImplicit}</div></div></main></body></html>`);
        const impMain = impDoc.querySelector('main')!;
        impMain.querySelector('.pdf-page-frame')!.getBoundingClientRect = () => ({left: 0, top: 0, width: 200, height: 400} as DOMRect);
        for (const el of impMain.querySelectorAll('hypothesis-highlight')) {
            el.getClientRects = () => [{left: 10, top: 10, width: 20, height: 10}] as unknown as DOMRectList;
        }
        const impCaptured = captureHypothesisDomHighlights(impMain, pages);
        expect(impCaptured).toHaveLength(PDF_ANNOTATION_LIMIT);
        expect(impCaptured[0]!.tags).toEqual(['color-green']);
    });

    it('stops converting early once PDF_ANNOTATION_LIMIT is reached and skips duplicate DOM ids (RSEC-9)', () => {
        const pages = samplePages();
        const rows = Array.from({length: PDF_ANNOTATION_LIMIT + 5}, (_, i) => ({
            id: `h-${i}`,
            page: 1,
            quote: `Quote ${i}`,
            rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}],
        }));
        const cappedJson = convertHypothesisAnnotationsToPdfAnnotations({rows}, {
            pages,
            domHighlights: [{id: 'dom-extra', page: 1, quote: 'Extra', rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}]}],
        });
        expect(cappedJson.annotations).toHaveLength(PDF_ANNOTATION_LIMIT);
        expect(cappedJson.skipped).toBe(6);

        const domDuplicateAndCap = convertHypothesisAnnotationsToPdfAnnotations([], {
            pages,
            domHighlights: [
                {id: 'dup-id', page: 1, quote: 'First', rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}]},
                {id: 'dup-id', page: 1, quote: 'Second', rects: [{x: 0.1, y: 0.2, width: 0.2, height: 0.05}]},
                ...Array.from({length: PDF_ANNOTATION_LIMIT + 2}, (_, i) => ({
                    id: `dom-${i}`,
                    page: 1,
                    quote: `Dom ${i}`,
                    rects: [{x: 0.1, y: 0.1, width: 0.2, height: 0.05}],
                })),
            ],
        });
        expect(domDuplicateAndCap.annotations).toHaveLength(PDF_ANNOTATION_LIMIT);
        expect(domDuplicateAndCap.skipped).toBe(4);
    });
});
