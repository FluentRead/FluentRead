import './helpers/vueDomFixture';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createRenderer, h, nextTick, ref} from 'vue';
import type {ParsedDocument} from '@/src/features/document-translation/core/document';
import {
    buildPdfPaperDocumentInput,
    extractPdfPageInternalLinks,
    MAX_PDF_LINK_ANNOTATIONS_PER_PAGE,
    normalizePdfAnnotationRect,
    type PdfJsPageAnnotationsLike,
} from '@/src/features/document-translation/services/pdfLinkAnnotations';
import {computePaperPopoverPosition} from '@/src/features/document-translation/ui/paperPopoverPosition';
import {
    createPaperSymbolHighlightController,
    PAPER_SYMBOL_HIGHLIGHT_NAME,
} from '@/src/features/document-translation/ui/paperSymbolHighlight';
import {createPdfPaperWorkbench} from '@/src/features/document-translation/ui/pdfPaperWorkbench';
import PaperEntityPopover from '@/src/features/document-translation/ui/PaperEntityPopover.vue';
import type {PaperAnchorHit, PaperEntityEntry} from '@/src/core/paper-index/public';

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, string | number>) =>
            params ? `${key}:${Object.values(params).join(',')}` : key,
    }),
}));

function installMockRange(doc: Document): void {
    Object.defineProperty(doc, 'createRange', {
        configurable: true,
        value: () => ({
            startContainer: null as Node | null,
            startOffset: 0,
            endContainer: null as Node | null,
            endOffset: 0,
            setStart(node: Node, offset: number) {this.startContainer = node; this.startOffset = offset;},
            setEnd(node: Node, offset: number) {this.endContainer = node; this.endOffset = offset;},
        }),
    });
}

function stubDomGlobals(win: any, doc: any): void {
    for (const key of ['Node', 'Element', 'HTMLElement', 'SVGElement', 'ShadowRoot', 'Event', 'CustomEvent'] as const) {
        vi.stubGlobal(key, win[key]);
    }
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', doc);
}

describe('pdfLinkAnnotations service', () => {
    it('normalizes PDF annotation rectangles across all rotations and viewBoxes', () => {
        expect(normalizePdfAnnotationRect([100, 700, 200, 740], 600, 800, 0)).toEqual({
            x: 100 / 600,
            y: 60 / 800,
            width: 100 / 600,
            height: 40 / 800,
        });
        expect(normalizePdfAnnotationRect([100, 700, 200, 740], 800, 600, 90)).toBeDefined();
        expect(normalizePdfAnnotationRect([100, 700, 200, 740], 600, 800, 180)).toBeDefined();
        expect(normalizePdfAnnotationRect([100, 700, 200, 740], 800, 600, 270)).toBeDefined();
        expect(normalizePdfAnnotationRect([110, 710, 210, 750], 600, 800, 0, [10, 10, 610, 810])).toEqual({
            x: 100 / 600,
            y: 60 / 800,
            width: 100 / 600,
            height: 40 / 800,
        });
        expect(normalizePdfAnnotationRect(undefined, 600, 800)).toBeUndefined();
        expect(normalizePdfAnnotationRect([1, 2, 3], 600, 800)).toBeUndefined();
        expect(normalizePdfAnnotationRect([NaN, 0, 10, 10], 600, 800)).toBeUndefined();
        expect(normalizePdfAnnotationRect([10, 10, 10, 20], 600, 800)).toBeUndefined();
        expect(normalizePdfAnnotationRect([-50, -50, -10, -10], 600, 800)).toBeUndefined();
        expect(normalizePdfAnnotationRect([10, 10, 20, 20], 0, 800)).toBeUndefined();
    });

    it('extracts valid internal Link annotations and safely skips corrupt, external, or oversized ones', async () => {
        const pages = [
            {pageNumber: 1, width: 600, height: 800},
            {pageNumber: 2, width: 600, height: 800},
            {pageNumber: 3, width: 600, height: 0},
        ];
        const pdf = {
            getDestination: vi.fn(async (name: string) => {
                if (name === 'bib1') return [{num: 2}, {name: 'XYZ'}, 0, 600, null];
                if (name === 'broken') throw new Error('bad dest');
                return null;
            }),
            getPageIndex: vi.fn(async (ref: unknown) => {
                if ((ref as {num?: number})?.num === 2) return 1;
                throw new Error('bad ref');
            }),
        };

        const raw = [
            {subtype: 'Text', rect: [10, 10, 20, 20]},
            {subtype: 'Link', url: 'https://example.com', rect: [10, 10, 50, 30]},
            {subtype: 'Link', unsafeUrl: 'javascript:alert(1)', rect: [10, 10, 50, 30]},
            {subtype: 'Link', dest: null, rect: [10, 10, 50, 30]},
            {subtype: 'Link', dest: 'bib1', rect: [10, 10, 10, 10]},
            {subtype: 'Link', dest: 'bib1', rect: [60, 700, 120, 720], contents: ' [1] '},
            {subtype: 'Link', dest: [1, {name: 'FitH'}, 400], rect: [60, 660, 120, 680]},
            {subtype: 'Link', dest: [1, {name: 'FitBH'}, 200], rect: [60, 640, 120, 660]},
            {subtype: 'Link', dest: [1, {name: 'FitR'}, 0, 0, 0, 200], rect: [60, 620, 120, 640]},
            {subtype: 'Link', dest: [1, {name: 'XYZ'}, 0, null, null], rect: [60, 600, 120, 620]},
            {subtype: 'Link', dest: [1, 'not-an-object', 200], rect: [60, 590, 120, 600]},
            {subtype: 'Link', dest: [2, {name: 'FitH'}, 100], rect: [60, 585, 120, 595]},
            {subtype: 'Link', dest: [1, {name: 'Fit'}], rect: [60, 580, 120, 600]},
            {subtype: 'Link', dest: [99, {name: 'Fit'}], rect: [60, 540, 120, 560]},
            {subtype: 'Link', dest: 'broken', rect: [60, 500, 120, 520]},
            {subtype: 'Link', dest: 'missing', rect: [60, 460, 120, 480]},
            {subtype: 'Link', dest: [{num: 99}], rect: [60, 420, 120, 440]},
            {subtype: 'Link', dest: 123 as unknown as string, rect: [60, 380, 120, 400]},
        ];

        const links = await extractPdfPageInternalLinks(pdf, {getAnnotations: async () => raw}, pages[0], pages);
        expect(links).toHaveLength(8);
        expect(links[0]).toMatchObject({pageNumber: 1, targetPageNumber: 2, targetNormY: 0.25, label: '[1]'});
        expect(links[1].targetNormY).toBe(0.5);
        expect(links[2].targetNormY).toBe(0.75);
        expect(links[3].targetNormY).toBe(0.75);
        expect(links[4].targetNormY).toBeUndefined();
        expect(links[5].targetNormY).toBeUndefined();
        expect(links[6].targetNormY).toBeUndefined();
        expect(links[7].targetNormY).toBeUndefined();

        expect(await extractPdfPageInternalLinks(pdf, {}, pages[0], pages)).toEqual([]);
        expect(await extractPdfPageInternalLinks(pdf, {getAnnotations: async () => {throw new Error('fail');}}, pages[0], pages)).toEqual([]);
        expect(await extractPdfPageInternalLinks(pdf, {getAnnotations: async () => []}, pages[0], pages)).toEqual([]);
        expect(await extractPdfPageInternalLinks(pdf, {getAnnotations: async () => [{subtype: 'Link', url: 'https://example.com', rect: [10, 10, 50, 30]}]}, pages[0], pages)).toEqual([]);
        expect(await extractPdfPageInternalLinks({}, {
            getAnnotations: async () => [
                {subtype: 'Link', dest: 'bib1', rect: [60, 700, 120, 720]},
                {subtype: 'Link', dest: [{num: 2}], rect: [60, 700, 120, 720]},
            ],
        }, pages[0], pages)).toEqual([]);

        const flood = Array.from({length: MAX_PDF_LINK_ANNOTATIONS_PER_PAGE + 15}, () => ({
            subtype: 'Link',
            dest: [1, {name: 'Fit'}],
            rect: [60, 700, 120, 720],
        }));
        const bounded = await extractPdfPageInternalLinks(pdf, {getAnnotations: async () => flood}, pages[0], pages);
        expect(bounded).toHaveLength(MAX_PDF_LINK_ANNOTATIONS_PER_PAGE);

        // Shared cache deduplicates named destination & pageRef lookups across duplicates and pages
        const {createPdfLinkResolutionCache} = await import('@/src/features/document-translation/services/pdfLinkAnnotations');
        const sharedCache = createPdfLinkResolutionCache();
        const refObj = {num: 7};
        const cachedPdf = {
            getDestination: vi.fn(async (name: string) => (name === 'shared' ? [refObj, {name: 'XYZ'}, 0, 400, null] : null)),
            getPageIndex: vi.fn(async () => 1),
        };
        const dupAnnotations = Array.from({length: 16}, (_, idx) => ({
            subtype: 'Link',
            dest: 'shared',
            rect: [60, 100 + idx * 10, 120, 108 + idx * 10],
            contents: `link-${idx}`,
        }));
        const firstPageLinks = await extractPdfPageInternalLinks(cachedPdf, {getAnnotations: async () => dupAnnotations}, pages[0], pages, sharedCache);
        const secondPageLinks = await extractPdfPageInternalLinks(cachedPdf, {getAnnotations: async () => dupAnnotations.slice(0, 4)}, pages[1], pages, sharedCache);
        expect(firstPageLinks.map(item => item.label)).toEqual(dupAnnotations.map(item => item.contents));
        expect(secondPageLinks).toHaveLength(4);
        expect(cachedPdf.getDestination).toHaveBeenCalledTimes(1);
        expect(cachedPdf.getPageIndex).toHaveBeenCalledTimes(1);
    });

    it('projects ParsedDocument PDF pages and rotations into PaperDocumentInput', () => {
        const nonPdf: ParsedDocument = {fileName: 'notes.txt', format: 'txt', label: 'TXT', parts: [], segments: []};
        expect(buildPdfPaperDocumentInput(nonPdf)).toEqual({documentId: 'notes.txt', pages: []});

        const pdfDoc: ParsedDocument = {
            fileName: 'paper.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments: [
                {id: 0, source: 'Heading'},
                {id: 1, source: 'Body text'},
            ],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1, 2, 3]),
                pages: [
                    {
                        pageNumber: 1,
                        width: 600,
                        height: 800,
                        rotation: 0,
                        segmentIndexes: [0, 1],
                        blocks: [
                            {segmentIndex: 1, kind: 'text', readingOrder: 2, x: 50, y: 120, width: 300, height: 40, fontSize: 12, lineHeight: 14, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                            {segmentIndex: 0, kind: 'heading', readingOrder: 1, x: 50, y: 40, width: 200, height: 24, fontSize: 16, lineHeight: 18, lineCount: 1, fontFamily: 'sans', fontWeight: 700, textAlign: 'left'},
                            {segmentIndex: 99, source: 'Fallback source', kind: 'text', x: 50, y: 160, width: 100, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                            {segmentIndex: 98, kind: 'text', x: 50, y: 180, width: 100, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                            {segmentIndex: -1, kind: 'text', x: 50, y: 190, width: 100, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                            {segmentIndex: -1, source: 'E = mc^2', kind: 'formula', x: 50, y: 200, width: 100, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'center'},
                            {segmentIndex: -1, source: 'Figure 1', kind: 'caption', x: 50, y: 260, width: 100, height: 20, fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                            {segmentIndex: -1, source: 'Footer', kind: 'footer', x: 50, y: 760, width: 100, height: 20, fontSize: 9, lineHeight: 10, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                            {segmentIndex: -1, source: '   ', kind: 'text', x: 0, y: 0, width: 10, height: 10, fontSize: 10, lineHeight: 10, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                        ],
                    },
                    {
                        pageNumber: 2,
                        width: 800,
                        height: 600,
                        rotation: 90,
                        segmentIndexes: [],
                        blocks: [{segmentIndex: -1, source: 'R90', x: 50, y: 50, width: 100, height: 30, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
                    },
                    {
                        pageNumber: 3,
                        width: 600,
                        height: 800,
                        rotation: 180,
                        segmentIndexes: [],
                        blocks: [{segmentIndex: -1, source: 'R180', x: 50, y: 50, width: 100, height: 30, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
                    },
                    {
                        pageNumber: 4,
                        width: 800,
                        height: 600,
                        rotation: 270,
                        segmentIndexes: [],
                        blocks: [{segmentIndex: -1, source: 'R270', x: 50, y: 50, width: 100, height: 30, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
                    },
                    {
                        pageNumber: 5,
                        width: 0,
                        height: 0,
                        segmentIndexes: [],
                        blocks: [{segmentIndex: -1, source: 'Zero page', x: 0, y: 0, width: 10, height: 10, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
                    },
                ],
            },
        };
        const projected = buildPdfPaperDocumentInput(pdfDoc, ['标题', '正文']);
        expect(projected.pages).toHaveLength(5);
        expect(projected.pages[0].blocks.map(b => [b.kind, b.text, b.translatedText])).toEqual([
            ['text', 'Fallback source', undefined],
            ['formula', 'E = mc^2', undefined],
            ['caption', 'Figure 1', undefined],
            ['other', 'Footer', undefined],
            ['heading', 'Heading', '标题'],
            ['text', 'Body text', '正文'],
        ]);
        expect(projected.pages[4].blocks[0].rect).toBeUndefined();
    });
});

describe('paperPopoverPosition geometry', () => {
    it('avoids overlapping anchor reading line across all viewport edges', () => {
        const size = {width: 360, height: 220};
        const viewport = {width: 1000, height: 700};

        const below = computePaperPopoverPosition({left: 300, top: 100, width: 40, height: 20}, size, viewport);
        expect(below.placement).toBe('bottom');
        expect(below.top).toBeGreaterThanOrEqual(130);

        const above = computePaperPopoverPosition({left: 300, top: 560, width: 40, height: 20}, size, viewport);
        expect(above.placement).toBe('top');
        expect(above.top + size.height).toBeLessThanOrEqual(550);

        const shortViewport = {width: 1000, height: 300};
        const right = computePaperPopoverPosition({left: 100, top: 140, width: 40, height: 20}, size, shortViewport);
        expect(right.placement).toBe('right');
        expect(right.left).toBeGreaterThanOrEqual(150);

        const left = computePaperPopoverPosition({left: 820, top: 140, width: 40, height: 20}, size, shortViewport);
        expect(left.placement).toBe('left');
        expect(left.left + size.width).toBeLessThanOrEqual(810);

        const tiny = {width: 300, height: 260};
        const tinyBottom = computePaperPopoverPosition({left: 50, top: 40, width: 20, height: 20}, size, tiny);
        expect(tinyBottom.placement).toBe('bottom');
        expect(tinyBottom.top).toBeGreaterThanOrEqual(12);
        const tinyTop = computePaperPopoverPosition({left: 50, top: 200, width: 20, height: 20}, size, tiny);
        expect(tinyTop.placement).toBe('top');
        expect(tinyTop.top).toBeGreaterThanOrEqual(12);

        const withTopBar = computePaperPopoverPosition({left: 300, top: 260, width: 40, height: 20}, size, {width: 1000, height: 420}, {topMargin: 58});
        expect(withTopBar.placement).toBe('right');
        expect(withTopBar.top).toBeGreaterThanOrEqual(58);
    });
});

describe('paperSymbolHighlight CSS.highlights controller', () => {
    afterEach(() => {vi.unstubAllGlobals();});

    it('registers fluentread-paper-symbol with zero DOM mutation and cleans up cleanly', () => {
        const {document} = parseHTML('<html><head></head><body><main><p>RAG uses θ_t and RAG_other plus θ_t.</p><p>θ_t again</p><script>RAG</script><style>.a{}</style><div data-fluent-read-ui>RAG</div></main></body></html>');
        const doc = document as unknown as Document;
        installMockRange(doc);
        const registry = new Map<string, Set<Range>>();
        class MockHighlight extends Set<Range> {
            constructor(...ranges: Range[]) {super(ranges);}
        }
        vi.stubGlobal('Highlight', MockHighlight);
        vi.stubGlobal('CSS', {highlights: registry});

        const controller = createPaperSymbolHighlightController(doc, () => document.querySelector('main'), 2);
        expect(controller.isSupported()).toBe(true);

        const res = controller.highlight('RAG');
        expect(res).toEqual({supported: true, count: 1, term: 'RAG'});
        expect(controller.getActiveTerm()).toBe('RAG');
        expect(registry.has(PAPER_SYMBOL_HIGHLIGHT_NAME)).toBe(true);
        const styleEl = document.querySelector('style[data-fr-paper-symbol-highlight-style]');
        expect(styleEl?.textContent).toContain(`::highlight(${PAPER_SYMBOL_HIGHLIGHT_NAME})`);
        expect(styleEl?.textContent).not.toMatch(/#[0-9a-f]{3,6}/iu);

        // 符号与上限裁剪（命中内层与外层 cap break，并支持 MathML 拆分元素高亮与去重）
        const symRes = controller.highlight('θ_t', ['\\theta_t']);
        expect(symRes.count).toBe(2);
        const mathWrap = document.createElement('p');
        const mathEl1 = document.createElement('math');
        mathEl1.innerHTML = '<msub><mi>θ</mi><mi>t</mi></msub>';
        const mathEl2 = document.createElement('math');
        mathEl2.innerHTML = '<msub><mi>θ</mi><mi>t</mi></msub>';
        const emptyMath = document.createElement('math');
        const detachedMath = document.createElement('math');
        detachedMath.textContent = 'θt';
        const ignoredEl = document.createElement('script');
        ignoredEl.textContent = 'θt';
        mathWrap.append(mathEl1, mathEl2, emptyMath, ignoredEl);
        document.querySelector('main')!.appendChild(mathWrap);
        const elemRes = controller.highlight('θ_t', ['\\theta_t'], [detachedMath, ignoredEl, emptyMath, mathEl1, mathEl2, mathEl1]);
        expect(elemRes.count).toBe(2); // capped at maxRanges=2 across elements
        const dedupeController = createPaperSymbolHighlightController(doc, () => document.querySelector('main'), 10);
        const dedupeRes = dedupeController.highlight('θ_t', ['\\theta_t'], [mathEl1]);
        expect(dedupeRes.count).toBe(4); // 1 mathEl1 + 3 plain-text θ_t (inner text inside mathEl1 not double-counted)
        dedupeController.dispose();
        mathWrap.remove();
        // 触发内层 break（同一节点内 3 个匹配但 maxRanges=2）
        const singleNodeController = createPaperSymbolHighlightController(doc, () => document.querySelector('main'), 1);
        expect(singleNodeController.highlight('θ_t').count).toBe(1);
        singleNodeController.dispose();

        // 若外部覆盖了同名 Highlight，clear 不误删外部实例
        const foreign = new MockHighlight();
        registry.set(PAPER_SYMBOL_HIGHLIGHT_NAME, foreign);
        controller.clear();
        expect(registry.get(PAPER_SYMBOL_HIGHLIGHT_NAME)).toBe(foreign);

        // 空词与无命中
        expect(controller.highlight('   ')).toEqual({supported: true, count: 0, term: ''});
        expect(controller.highlight('NOT_PRESENT')).toEqual({supported: true, count: 0, term: 'NOT_PRESENT'});

        // 无 createTreeWalker 时回退递归遍历（含 DocumentFragment 直属 Text、空白 Text 节点与上限提前终止）
        Object.defineProperty(document, 'createTreeWalker', {value: undefined, configurable: true});
        expect(controller.highlight('RAG').count).toBe(1);
        expect(controller.highlight('θ_t').count).toBe(2);
        const fragment = document.createDocumentFragment();
        fragment.appendChild(document.createTextNode('   '));
        fragment.appendChild(document.createTextNode('RAG direct'));
        const fragController = createPaperSymbolHighlightController(doc, () => fragment as unknown as ParentNode);
        expect(fragController.highlight('RAG').count).toBe(1);
        fragController.dispose();

        // 无 head 时挂到 documentElement，且 defaultView=null 回退 globalThis
        document.head.remove();
        Object.defineProperty(document, 'head', {value: null, configurable: true});
        Object.defineProperty(document, 'defaultView', {value: null, configurable: true});
        const headless = createPaperSymbolHighlightController(doc, () => document.querySelector('main'));
        expect(headless.highlight('RAG').count).toBe(1);
        headless.dispose();

        // dispose 移除样式并清理自有 Highlight
        controller.highlight('RAG');
        controller.dispose();
        controller.dispose();
        expect(document.querySelector('style[data-fr-paper-symbol-highlight-style]')).toBeNull();
        expect(registry.has(PAPER_SYMBOL_HIGHLIGHT_NAME)).toBe(false);
        expect(controller.highlight('RAG').count).toBe(0);
    });

    it('gracefully degrades without throwing when CSS.highlights or live Range is unavailable or scope is null', () => {
        const {document} = parseHTML('<html><body><p>RAG</p></body></html>');
        const doc = document as unknown as Document;
        // 默认 linkedom 无 Highlight/CSS.highlights
        const unsupported = createPaperSymbolHighlightController(doc, () => document.body);
        expect(unsupported.isSupported()).toBe(false);
        expect(unsupported.highlight('RAG')).toEqual({supported: false, count: 0, term: 'RAG'});
        unsupported.clear();
        unsupported.dispose();

        // createRange 抛出异常也降级为 unsupported
        const registry = new Map<string, Set<Range>>();
        class MockHighlight extends Set<Range> {}
        vi.stubGlobal('Highlight', MockHighlight);
        vi.stubGlobal('CSS', {highlights: registry});
        Object.defineProperty(doc, 'createRange', {configurable: true, value: () => {throw new Error('range broken');}});
        const brokenRange = createPaperSymbolHighlightController(doc, () => document.body);
        expect(brokenRange.isSupported()).toBe(false);

        // scope 为 null 时优雅返回 count: 0
        installMockRange(doc);
        const nullScope = createPaperSymbolHighlightController(doc, () => null);
        expect(nullScope.highlight('RAG')).toEqual({supported: true, count: 0, term: 'RAG'});
        nullScope.dispose();
    });
});

describe('PaperEntityPopover Vue component', () => {
    beforeEach(() => {vi.useFakeTimers();});
    afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals();});

    it('renders citation, acronym, symbol, return pill, and keyboard/copy/highlight actions', async () => {
        const {document, window: win} = parseHTML('<html><body><div id="root"></div></body></html>');
        stubDomGlobals(win, document);

        const entity = ref<PaperEntityEntry | undefined>({
            id: 'cit:1',
            kind: 'citation',
            citeKey: '[1]',
            numericKeys: [1],
            authorYearKeys: ['vaswani:2017'],
            rawReference: '[1] Vaswani et al. (2017). Attention Is All You Need.',
            title: 'Attention Is All You Need',
            authors: 'Vaswani et al.',
            year: '2017',
            targetAnchor: {surface: 'pdf-layout', pageNumber: 9, rect: {x: 0.1, y: 0.2, width: 0.8, height: 0.05}},
            occurrences: [],
        });
        const pinned = ref(false);
        const highlightSupported = ref(true);
        const highlightActive = ref(false);
        const highlightCount = ref(0);
        const currentOrderKey = ref(1_000_000);
        const returnTarget = ref<{pageNumber: number; scrollTop: number} | undefined>({pageNumber: 2, scrollTop: 320});

        const onClose = vi.fn();
        const onTogglePin = vi.fn();
        const onPointerEnter = vi.fn();
        const onPointerLeave = vi.fn();
        const onJumpAnchor = vi.fn();
        const onToggleHighlight = vi.fn();
        const onCopy = vi.fn();
        const onReturnBack = vi.fn();
        const onDismissReturn = vi.fn();

        const popoverRef = ref<{focusCard: () => void}>();
        const renderer = createRenderer<any, any>({
            createElement: tag => document.createElement(tag),
            createText: value => document.createTextNode(value),
            createComment: value => document.createComment(value),
            setText: (node, text) => {node.nodeValue = text;},
            setElementText: (node, text) => {node.textContent = text;},
            parentNode: node => node.parentNode,
            nextSibling: node => node.nextSibling,
            insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null),
            remove: node => node.remove(),
            patchProp: (node, key, old, value) => {
                if (key.startsWith('on')) {
                    const event = key.slice(2).toLowerCase();
                    if (old) node.removeEventListener(event, old);
                    if (value) node.addEventListener(event, value);
                } else if (key === 'style') {
                    for (const [name, entry] of Object.entries(value || {})) node.style.setProperty(name, String(entry));
                } else if (key === 'class') {
                    node.className = Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value ?? '');
                } else if (key === 'disabled') {
                    node.disabled = Boolean(value);
                    if (value) node.setAttribute('disabled', ''); else node.removeAttribute('disabled');
                } else if (value == null || (value === false && !key.startsWith('aria-'))) {
                    node.removeAttribute(key);
                } else {
                    node.setAttribute(key, String(value));
                }
            },
        });
        const app = renderer.createApp({
            render: () => h(PaperEntityPopover, {
                ref: popoverRef,
                entity: entity.value,
                currentOrderKey: currentOrderKey.value,
                position: {left: 120, top: 200, placement: 'bottom', arrowOffset: 40},
                pinned: pinned.value,
                highlightSupported: highlightSupported.value,
                highlightActive: highlightActive.value,
                highlightCount: highlightCount.value,
                returnTarget: returnTarget.value,
                onClose,
                onTogglePin,
                onPointerEnter,
                onPointerLeave,
                onJumpAnchor,
                onToggleHighlight,
                onCopy,
                onReturnBack,
                onDismissReturn,
            }),
        });
        const root = document.getElementById('root')!;
        app.mount(root);
        await nextTick();

        // 返回胶囊交互与 SVG 图标
        expect(root.querySelector('[data-testid="paper-return-jump"] svg')).not.toBeNull();
        expect(root.querySelector('[data-testid="paper-return-dismiss"] svg')).not.toBeNull();
        root.querySelector<HTMLButtonElement>('[data-testid="paper-return-jump"]')?.click();
        expect(onReturnBack).toHaveBeenCalledTimes(1);
        root.querySelector<HTMLButtonElement>('[data-testid="paper-return-dismiss"]')?.click();
        expect(onDismissReturn).toHaveBeenCalledTimes(1);
        returnTarget.value = {pageNumber: 0, scrollTop: 0};
        await nextTick();
        expect(root.querySelector('[data-testid="paper-return-jump"]')?.textContent).toContain('paperIndex.returnPill.section');

        // 文献卡片交互
        expect(root.querySelector('.fr-paper-citation-title')?.textContent).toBe('Attention Is All You Need');
        root.querySelector<HTMLButtonElement>('[data-testid="paper-popover-jump"]')?.click();
        expect(onJumpAnchor).toHaveBeenCalledTimes(1);
        root.querySelector<HTMLButtonElement>('[data-testid="paper-popover-copy"]')?.click();
        await nextTick();
        expect(onCopy).toHaveBeenCalledTimes(1);
        expect(root.querySelector('[data-testid="paper-popover-copy"]')?.textContent?.trim()).toBe('paperIndex.action.copied');
        vi.advanceTimersByTime(1600);
        await nextTick();
        expect(root.querySelector('[data-testid="paper-popover-copy"]')?.textContent?.trim()).toBe('paperIndex.action.copyCitation');

        const pinBtn = root.querySelector<HTMLButtonElement>('[data-testid="paper-popover-pin"]')!;
        expect(pinBtn.querySelector('svg path')?.getAttribute('fill')).toBe('none');
        expect(pinBtn.textContent?.trim()).toBe('');
        pinBtn.click();
        expect(onTogglePin).toHaveBeenCalledTimes(1);
        pinned.value = true;
        await nextTick();
        expect(pinBtn.getAttribute('aria-pressed')).toBe('true');
        expect(pinBtn.querySelector('svg path')?.getAttribute('fill')).toBe('currentColor');
        expect(root.querySelector('[data-testid="paper-popover-close"] svg')).not.toBeNull();

        const card = root.querySelector<HTMLElement>('[data-fr-paper-popover]')!;
        card.dispatchEvent(new win.Event('pointerenter'));
        card.dispatchEvent(new win.Event('pointerleave'));
        expect(onPointerEnter).toHaveBeenCalledTimes(1);
        expect(onPointerLeave).toHaveBeenCalledTimes(1);
        card.dispatchEvent(Object.assign(new win.Event('keydown', {bubbles: true, cancelable: true}), {key: 'Escape'}));
        expect(onClose).toHaveBeenCalledTimes(1);
        root.querySelector<HTMLButtonElement>('[data-testid="paper-popover-close"]')?.click();
        expect(onClose).toHaveBeenCalledTimes(2);
        popoverRef.value?.focusCard();

        // 无标题无作者无目标锚点的文献卡片
        entity.value = {
            id: 'cit:bare',
            kind: 'citation',
            citeKey: '[9]',
            numericKeys: [9],
            authorYearKeys: [],
            rawReference: '[9] Minimal reference.',
            occurrences: [],
        };
        await nextTick();
        expect(root.querySelector('[data-testid="paper-popover-jump"]')).toBeNull();

        // 切换到缩写卡片（先显式后启发式）
        entity.value = {
            id: 'acr:RAG',
            kind: 'acronym',
            acronym: 'RAG',
            expansion: 'Retrieval-Augmented Generation',
            definitions: [{
                anchor: {surface: 'pdf-layout', pageNumber: 1},
                sentence: 'We propose Retrieval-Augmented Generation (RAG).',
                translatedSentence: '我们提出检索增强生成（RAG）。',
                expansion: 'Retrieval-Augmented Generation',
                confidence: 'explicit',
                orderKey: 1_000_000,
            }],
            occurrences: [{surface: 'pdf-layout', pageNumber: 1}],
        };
        await nextTick();
        expect(root.querySelector('.fr-paper-expansion')?.textContent).toBe('Retrieval-Augmented Generation');
        expect(root.querySelector('.fr-paper-translation-box')?.textContent).toBe('我们提出检索增强生成（RAG）。');
        root.querySelector<HTMLButtonElement>('[data-testid="paper-popover-highlight"]')?.click();
        expect(onToggleHighlight).toHaveBeenCalledTimes(1);

        entity.value = {
            ...entity.value,
            id: 'acr:NLP',
            definitions: [{
                anchor: {surface: 'pdf-layout', pageNumber: 2},
                sentence: 'NLP context.',
                confidence: 'heuristic',
                orderKey: 2_000_000,
            }],
            occurrences: [],
        };
        await nextTick();
        expect(root.textContent).toContain('paperIndex.meta.heuristic');

        // 切换到符号卡片（含提前出现 definedLater、复合子符号、多定义跳转与高亮激活态）
        highlightActive.value = true;
        highlightCount.value = 4;
        currentOrderKey.value = 500_000;
        entity.value = {
            id: 'sym:W_Q^(l)',
            kind: 'symbol',
            canonicalKey: 'W_Q^(l)',
            displayLatex: 'W_Q^{(l)}',
            displayText: 'W_Q^(l)',
            baseSymbol: 'W',
            parts: ['W', 'Q', 'l'],
            definitions: [
                {
                    anchor: {surface: 'pdf-layout', pageNumber: 3},
                    sentence: 'where W_Q^{(l)} denotes the query matrix.',
                    translatedSentence: '其中 W_Q 表示查询矩阵。',
                    expansion: 'the query matrix',
                    confidence: 'explicit',
                    orderKey: 3_000_000,
                },
                {
                    anchor: {surface: 'pdf-layout', pageNumber: 5},
                    sentence: 'W_Q^{(l)} refined in section 5.',
                    confidence: 'heuristic',
                    orderKey: 5_000_000,
                },
                {
                    anchor: {surface: 'web-html'},
                    sentence: 'No page number def.',
                    confidence: 'heuristic',
                    orderKey: 6_000_000,
                },
            ],
            occurrences: [{surface: 'pdf-layout', pageNumber: 1}],
        };
        await nextTick();
        expect(root.querySelector('.fr-paper-entity-label.is-math')?.textContent).toBe('W_Q⁽ˡ⁾');
        expect(root.querySelector('.fr-paper-entity-label.is-math')?.getAttribute('title')).toBe('W_Q^{(l)}');
        expect(root.querySelector('.fr-paper-page-meta.is-later')).not.toBeNull();
        expect(root.querySelectorAll('.fr-paper-chip')).toHaveLength(3);
        const altBtns = root.querySelectorAll<HTMLButtonElement>('.fr-paper-alt-def-btn');
        expect(altBtns).toHaveLength(2);
        altBtns[0].click();
        expect(onJumpAnchor).toHaveBeenCalledTimes(2);
        expect(root.querySelector('.fr-paper-count-pill')?.textContent).toBe('(4)');

        // 单符号无 displayLatex + heuristic 置信度
        entity.value = {
            id: 'sym:α',
            kind: 'symbol',
            canonicalKey: 'α',
            displayText: 'α',
            baseSymbol: 'α',
            parts: ['α'],
            definitions: [{
                anchor: {surface: 'pdf-layout', pageNumber: 1},
                sentence: 'α ∈ R.',
                confidence: 'heuristic',
                orderKey: 100,
            }],
            occurrences: [],
        };
        await nextTick();
        expect(root.querySelector('.fr-paper-entity-label')?.textContent).toBe('α');

        // 高亮不支持时按钮禁用
        highlightSupported.value = false;
        await nextTick();
        expect(root.querySelector<HTMLButtonElement>('[data-testid="paper-popover-highlight"]')?.disabled).toBe(true);

        // 无 entity 且无 returnTarget 时全部隐藏
        entity.value = undefined;
        returnTarget.value = undefined;
        await nextTick();
        expect(root.querySelector('[data-fr-paper-popover]')).toBeNull();
        expect(root.querySelector('[data-fr-paper-return-pill]')).toBeNull();

        app.unmount();
    });
});

describe('pdfPaperWorkbench controller', () => {
    beforeEach(() => {vi.useFakeTimers();});
    afterEach(() => {vi.useRealTimers(); vi.unstubAllGlobals();});

    it('orchestrates incremental indexing, lazy PDF links, 180ms hover-intent, stack jump-back, and highlight cleanup', async () => {
        const {document, window: win} = parseHTML('<html><head></head><body><div id="scope"><p>RAG and θ_t appear here.</p></div></body></html>');
        const doc = document as unknown as Document;
        installMockRange(doc);
        const registry = new Map<string, Set<Range>>();
        class MockHighlight extends Set<Range> {
            constructor(...ranges: Range[]) {super(ranges);}
        }
        vi.stubGlobal('Highlight', MockHighlight);
        vi.stubGlobal('CSS', {highlights: registry});
        Object.assign(win, {
            requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
            cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
        });

        const states: Array<ReturnType<ReturnType<typeof createPdfPaperWorkbench>['getState']>> = [];
        const restoreReadingPosition = vi.fn();
        const jumpToAnchor = vi.fn();
        const release = vi.fn();
        const getPage = vi.fn(async (pageNumber: number) => ({
            getAnnotations: async () => pageNumber === 1
                ? [{subtype: 'Link', dest: [1, {name: 'XYZ'}, 0, 720, null], rect: [60, 700, 120, 720], contents: '[1]'}]
                : [],
        }));

        const workbench = createPdfPaperWorkbench({
            document: doc,
            resolveScope: () => document.getElementById('scope'),
            resolveViewportSize: () => ({width: 1200, height: 800}),
            captureReadingPosition: () => ({pageNumber: 1, scrollTop: 150}),
            restoreReadingPosition,
            jumpToAnchor,
            acquirePdf: () => ({promise: Promise.resolve({getPage}), release}),
            onStateChange: state => states.push(state),
        });

        // 加载前调用安全无操作
        workbench.syncResidentPages([]);
        workbench.syncResidentPages([1]);
        workbench.openHitPinned({entityId: 'cit:1', kind: 'citation', label: '[1]', anchor: {surface: 'pdf-layout'}, orderKey: 0}, {left: 0, top: 0, width: 10, height: 10});

        // 非 PDF 清空并尝试 syncResidentPages 触发 doc.binary?.kind !== 'pdf' 早退
        workbench.loadDocument({fileName: 'a.txt', format: 'txt', label: 'TXT', parts: [], segments: []});
        workbench.syncResidentPages([1]);
        expect(workbench.getState().index).toBeUndefined();

        const pdfDoc: ParsedDocument = {
            fileName: 'paper.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments: [
                {id: 0, source: 'We use Retrieval-Augmented Generation (RAG) [1] where $\\theta_t$ denotes parameters.'},
                {id: 1, source: 'References'},
                {id: 2, source: '[1] Vaswani et al. (2017). Attention Is All You Need.'},
            ],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1, 2, 3]),
                pages: [
                    {
                        pageNumber: 1,
                        width: 600,
                        height: 800,
                        segmentIndexes: [0],
                        blocks: [{segmentIndex: 0, kind: 'text', x: 50, y: 80, width: 400, height: 40, fontSize: 12, lineHeight: 14, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
                    },
                    {
                        pageNumber: 2,
                        width: 600,
                        height: 800,
                        segmentIndexes: [1, 2],
                        blocks: [
                            {segmentIndex: 1, kind: 'heading', x: 50, y: 40, width: 200, height: 24, fontSize: 16, lineHeight: 18, lineCount: 1, fontFamily: 'sans', fontWeight: 700, textAlign: 'left'},
                            {segmentIndex: 2, kind: 'text', x: 50, y: 80, width: 400, height: 40, fontSize: 12, lineHeight: 14, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                        ],
                    },
                ],
            },
        };

        workbench.loadDocument(pdfDoc);
        workbench.syncResidentPages([1, 2, 99]);
        workbench.syncResidentPages([1]); // 命中 loadedLinkPages 去重分支
        await vi.runAllTimersAsync();

        expect(release).toHaveBeenCalledTimes(2);
        const index = workbench.getState().index!;
        expect(index.citations.has('cit:1')).toBe(true);
        expect(index.acronyms.has('acr:RAG')).toBe(true);
        expect(index.symbols.has('sym:θ_t')).toBe(true);

        const acrHit: PaperAnchorHit = {
            entityId: 'acr:RAG',
            kind: 'acronym',
            label: 'RAG',
            anchor: {surface: 'pdf-layout', pageNumber: 1},
            orderKey: 1_000_000,
        };
        const anchorRect = {left: 100, top: 100, width: 32, height: 18};

        // 180ms 防误触悬停 + 重复悬停重置定时器 + 提前移开取消
        workbench.scheduleHoverHit(acrHit, anchorRect);
        workbench.scheduleHoverHit(acrHit, anchorRect);
        vi.advanceTimersByTime(100);
        expect(workbench.getState().activeEntity).toBeUndefined();
        workbench.cancelHoverOpen();
        vi.advanceTimersByTime(200);
        expect(workbench.getState().activeEntity).toBeUndefined();

        // 完整 180ms 打开 -> 移出等待 180ms 自动关闭（覆盖 cancelHoverOpen 定时关闭回调）
        workbench.scheduleHoverHit(acrHit, anchorRect);
        vi.advanceTimersByTime(180);
        expect(workbench.getState().activeEntity?.id).toBe('acr:RAG');
        workbench.cancelHoverOpen();
        vi.advanceTimersByTime(180);
        expect(workbench.getState().activeEntity).toBeUndefined();

        // 再次 180ms 打开 -> 移出开始倒计时 -> 重新悬停热区取消关闭定时器
        workbench.scheduleHoverHit(acrHit, anchorRect);
        vi.advanceTimersByTime(180);
        workbench.cancelHoverOpen();
        workbench.scheduleHoverHit(acrHit, anchorRect);
        vi.advanceTimersByTime(180);
        expect(workbench.getState().activeEntity?.id).toBe('acr:RAG');

        // 移出 -> 移入卡片保活 -> 再移出（两次触发覆盖 closeTimer 替换）-> 关闭
        workbench.handlePopoverPointerEnter(); // no closeTimer yet
        workbench.cancelHoverOpen();
        vi.advanceTimersByTime(100);
        workbench.handlePopoverPointerEnter();
        vi.advanceTimersByTime(300);
        expect(workbench.getState().activeEntity?.id).toBe('acr:RAG');

        workbench.handlePopoverPointerLeave();
        workbench.handlePopoverPointerLeave();
        vi.advanceTimersByTime(180);
        expect(workbench.getState().activeEntity).toBeUndefined();

        // 点击钉住后悬停/移出均不改变，togglePin 解除固定
        workbench.openHitPinned(acrHit, anchorRect);
        expect(workbench.getState().pinned).toBe(true);
        workbench.scheduleHoverHit(acrHit, anchorRect);
        workbench.cancelHoverOpen();
        workbench.handlePopoverPointerLeave();
        vi.advanceTimersByTime(300);
        expect(workbench.getState().activeEntity?.id).toBe('acr:RAG');
        workbench.togglePin();
        expect(workbench.getState().pinned).toBe(false);

        // 打开符号实体触发 activeEntity.kind === 'symbol' 状态分支，再切回 RAG 测试高亮切换
        const symHit: PaperAnchorHit = {
            entityId: 'sym:θ_t',
            kind: 'symbol',
            label: 'θ_t',
            anchor: {surface: 'pdf-layout', pageNumber: 1},
            orderKey: 1_000_010,
        };
        workbench.openHitPinned(symHit, anchorRect);
        expect(workbench.getState().activeEntity?.id).toBe('sym:θ_t');
        workbench.openHitPinned(acrHit, anchorRect);

        // 全文同符号高亮切换与取消（含无命中符号）
        const ragEntity = index.acronyms.get('acr:RAG')!;
        const thetaEntity = index.symbols.get('sym:θ_t')!;
        const citEntity = index.citations.get('cit:1')!;
        workbench.toggleHighlight(citEntity);
        workbench.toggleHighlight(ragEntity);
        expect(workbench.getState().highlightActive).toBe(true);
        expect(workbench.getState().highlightCount).toBe(1);
        workbench.toggleHighlight(ragEntity);
        expect(workbench.getState().highlightActive).toBe(false);
        workbench.toggleHighlight(thetaEntity);
        expect(workbench.getState().highlightedTerm).toBe('θ_t');
        workbench.toggleHighlight({...thetaEntity, canonicalKey: 'NOT_FOUND', displayLatex: undefined});
        expect(workbench.getState().highlightedTerm).toBeUndefined();
        workbench.clearHighlight();
        workbench.clearHighlight();

        // 定位出处压栈 + returnTarget 存在时再次打开浮卡避让顶栏 + returnBack + dismissReturnPill
        workbench.jumpToAnchor({surface: 'pdf-layout', pageNumber: 2, rect: {x: 0.1, y: 0.1, width: 0.8, height: 0.05}});
        expect(jumpToAnchor).toHaveBeenCalledTimes(1);
        expect(workbench.getState().returnTarget).toEqual({pageNumber: 1, scrollTop: 150});
        workbench.openHitPinned(acrHit, anchorRect);
        expect(workbench.getState().position?.top).toBeGreaterThanOrEqual(58);
        workbench.closePopover();
        expect(workbench.returnBack()).toBe(true);
        expect(restoreReadingPosition).toHaveBeenCalledWith({pageNumber: 1, scrollTop: 150});
        expect(workbench.returnBack()).toBe(false);

        workbench.jumpToAnchor({surface: 'pdf-layout', pageNumber: 2});
        workbench.dismissReturnPill();
        workbench.dismissReturnPill();
        expect(workbench.getState().returnTarget).toBeUndefined();

        workbench.closePopover();
        workbench.togglePin();
        workbench.openHitPinned({...acrHit, entityId: 'missing'}, anchorRect);
        expect(workbench.getState().activeEntity).toBeUndefined();

        // 模拟运行中途 dispose 触发 cancelAnimationFrame 清理路径
        let nowTick = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => {nowTick += 20; return nowTick;});
        workbench.loadDocument(pdfDoc);
        workbench.dispose();
        workbench.dispose();
        expect(states.length).toBeGreaterThan(0);
        expect(registry.size).toBe(0);
    });

    it('handles PDF link fetch errors, stale generations, missing getPage, and fallback timers gracefully', async () => {
        const {document, window: win} = parseHTML('<html><body><div id="scope"></div></body></html>');
        Object.assign(win, {requestAnimationFrame: undefined, cancelAnimationFrame: undefined});
        let nowTick = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => {nowTick += 20; return nowTick;});
        const release = vi.fn();
        let resolvePdf!: (value: any) => void;
        let resolvePage!: (value: any) => void;
        const acquirePdf = vi.fn()
            .mockImplementationOnce(() => ({promise: Promise.reject(new Error('pdf error')), release}))
            .mockImplementationOnce(() => ({promise: new Promise(r => {resolvePdf = r;}), release}))
            .mockImplementationOnce(() => ({promise: Promise.resolve({getPage: () => new Promise(r => {resolvePage = r;})}), release}));

        const workbench = createPdfPaperWorkbench({
            document: document as unknown as Document,
            resolveScope: () => document.getElementById('scope'),
            resolveViewportSize: () => ({width: 800, height: 600}),
            captureReadingPosition: () => undefined,
            restoreReadingPosition: vi.fn(),
            jumpToAnchor: vi.fn(),
            acquirePdf,
            onStateChange: vi.fn(),
        });

        const pdfDoc: ParsedDocument = {
            fileName: 'err.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments: [{id: 0, source: 'Text'}],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([9]),
                pages: [
                    {pageNumber: 1, width: 600, height: 800, segmentIndexes: [0], blocks: [{segmentIndex: 0, x: 10, y: 10, width: 100, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}]},
                    {pageNumber: 2, width: 600, height: 800, segmentIndexes: [], blocks: []},
                    {pageNumber: 3, width: 600, height: 800, segmentIndexes: [], blocks: []},
                ],
            },
        };
        workbench.loadDocument(pdfDoc);
        workbench.syncResidentPages([1, 2, 3]);
        await Promise.resolve();
        // 切文档淘汰旧 generation 并触发 fallback clearTimeout
        workbench.loadDocument(pdfDoc);
        resolvePdf({});
        resolvePage({getAnnotations: async () => []});
        await vi.runAllTimersAsync();
        expect(release).toHaveBeenCalledTimes(3);

        workbench.jumpToAnchor({surface: 'pdf-layout', pageNumber: 1});
        expect(workbench.getState().returnTarget).toBeUndefined();
        workbench.dispose();

        // 无 acquirePdf 端口时 syncResidentPages 安全跳过链接读取
        const noAcquire = createPdfPaperWorkbench({
            document: document as unknown as Document,
            resolveScope: () => document.getElementById('scope'),
            resolveViewportSize: () => ({width: 800, height: 600}),
            captureReadingPosition: () => undefined,
            restoreReadingPosition: vi.fn(),
            jumpToAnchor: vi.fn(),
            onStateChange: vi.fn(),
        });
        noAcquire.loadDocument(pdfDoc);
        noAcquire.syncResidentPages([1]);
        noAcquire.dispose();
        vi.restoreAllMocks();
    });

    it('cleans up PDF.js page proxies in loadPageLinks on success, extraction error, and stale generation', async () => {
        const {document, window: win} = parseHTML('<html><body><div id="scope"></div></body></html>');
        Object.assign(win, {requestAnimationFrame: undefined, cancelAnimationFrame: undefined});
        const cleanups = {p1: 0, p2: 0, p3: 0};
        type MockPdfPage = PdfJsPageAnnotationsLike & {cleanup?: () => void};
        let resolveStalePage!: (value: MockPdfPage) => void;
        let resolvePage2Cleanup!: () => void;
        const page2Cleaned = new Promise<void>(resolve => {resolvePage2Cleanup = resolve;});
        const release = vi.fn();
        const acquirePdf = vi.fn(() => ({
            promise: Promise.resolve({
                getPage: async (pageNumber: number): Promise<MockPdfPage> => {
                    if (pageNumber === 1) {
                        return {
                            getAnnotations: async () => [{subtype: 'Link', dest: [1, {name: 'Fit'}], rect: [10, 10, 40, 20]}],
                            cleanup: () => {cleanups.p1 += 1;},
                        };
                    }
                    if (pageNumber === 2) {
                        return {
                            getAnnotations: async () => [{subtype: 'Link', dest: [1, {name: 'Fit'}], rect: [10, 10, 40, 20]}],
                            cleanup: () => {
                                cleanups.p2 += 1;
                                resolvePage2Cleanup();
                            },
                        };
                    }
                    return new Promise<MockPdfPage>(resolve => {resolveStalePage = resolve;});
                },
            }),
            release,
        }));

        let throwNextEmit = false;
        const workbench = createPdfPaperWorkbench({
            document: document as unknown as Document,
            resolveScope: () => document.getElementById('scope'),
            resolveViewportSize: () => ({width: 800, height: 600}),
            captureReadingPosition: () => undefined,
            restoreReadingPosition: vi.fn(),
            jumpToAnchor: vi.fn(),
            acquirePdf,
            onStateChange: () => {
                if (throwNextEmit) {
                    throwNextEmit = false;
                    throw new Error('emit boom');
                }
            },
        });

        const pdfDoc: ParsedDocument = {
            fileName: 'cleanup.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments: [{id: 0, source: 'Body'}],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1, 2, 3]),
                pages: [
                    {pageNumber: 1, width: 600, height: 800, segmentIndexes: [0], blocks: [{segmentIndex: 0, x: 10, y: 10, width: 100, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}]},
                    {pageNumber: 2, width: 600, height: 800, segmentIndexes: [], blocks: []},
                    {pageNumber: 3, width: 600, height: 800, segmentIndexes: [], blocks: []},
                ],
            },
        };
        workbench.loadDocument(pdfDoc);
        workbench.syncResidentPages([1]);
        await vi.runAllTimersAsync();
        throwNextEmit = true;
        workbench.syncResidentPages([2, 3]);
        await page2Cleaned;
        // Wait for loadPageLinks finally { lease.release() } microtask before reloading for page 3.
        await Promise.resolve();
        // Reload document before page 3 resolves to verify stale-generation cleanup.
        workbench.loadDocument(pdfDoc);
        resolveStalePage({
            getAnnotations: async () => [],
            cleanup: () => {cleanups.p3 += 1;},
        });
        await vi.runAllTimersAsync();
        expect(throwNextEmit).toBe(false);
        expect(cleanups).toEqual({p1: 1, p2: 1, p3: 1});
        expect(release).toHaveBeenCalledTimes(3);
        workbench.dispose();
        vi.restoreAllMocks();
    });
});
