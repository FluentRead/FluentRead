/**
 * @file tests/zoteroNativeUX.test.ts
 * 文件职责：验证重构后 Zotero 插件的阅读辅助（智能高亮、阅读焦点尺、双语悬停逐句高亮）、LRU 划词缓存、阅读器纯图标工具栏与内联划词、右侧 ItemPane、原生偏好设置页、后台 Runner 桥接与双向原文/译文切换。
 * 主要内容：全部在 Linkedom 与可控端口中离线运行，无外部网络请求、不启动 Zotero 客户端。
 * 模块边界：不修改用户本地配置或文献库。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {defaultSettings, normalizeSettings} from '../integrations/zotero/settings';
import {ZoteroTextTranslationCache} from '../integrations/zotero/translationCache';
import {
    attachPdfReaderAssist,
    computeInfoHighlightRuns,
    createBilingualInteractiveElement,
} from '../integrations/zotero/readingAssist';
import {buildInlineSelectionWidget, buildReaderToolbarControls} from '../integrations/zotero/nativeReaderUI';
import {renderNativeItemPane} from '../integrations/zotero/nativeItemPane';
import {startZoteroRunner} from '../integrations/zotero/runner';
import {createZoteroHost, FLUENTREAD_OUTPUT_TAG, FLUENTREAD_SOURCE_TAG_PREFIX} from '../integrations/zotero/platform';
import {createNativeIntegration} from '../integrations/zotero/native';
import type {TranslationSettings, ZoteroHost} from '../integrations/zotero/contracts';

const {engineMock, testConnMock} = vi.hoisted(() => ({
    engineMock: {
        parse: vi.fn(),
        translate: vi.fn(),
        export: vi.fn(),
        selection: vi.fn(async (text: string, _settings?: unknown, _signal?: AbortSignal) => `译：${text}`),
        release: vi.fn(),
    },
    testConnMock: vi.fn(async () => '你好'),
}));

vi.mock('../integrations/zotero/engine', () => ({createZoteroEngine: () => engineMock}));
vi.mock('../integrations/zotero/translation', async importOriginal => {
    const actual = await importOriginal<typeof import('../integrations/zotero/translation')>();
    return {...actual, testZoteroTranslationConnection: testConnMock};
});

let win: any;
let doc: Document;

beforeEach(() => {
    const parsed = parseHTML('<!doctype html><html><head></head><body></body></html>');
    win = parsed.window;
    doc = win.document;
    for (const [key, value] of Object.entries({
        window: win, document: doc, Element: win.Element,
        HTMLElement: win.HTMLElement, SVGElement: win.SVGElement, Node: win.Node, Event: win.Event,
    })) vi.stubGlobal(key, value);
    engineMock.selection.mockClear();
    testConnMock.mockReset().mockResolvedValue('你好');
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('Zotero reading assist & bilingual hover highlight', () => {
    it('computes smart information highlight runs and pairs bilingual sentences on hover', () => {
        const runs = computeInfoHighlightRuns(
            'Transformer architectures rely entirely on self-attention mechanisms for sequence transduction.',
            {
                informationHighlightDensity: 'medium',
                informationHighlightColor: 'rose',
                informationHighlightStyle: 'heatmap',
                dark: false,
            },
        );
        expect(runs.some(run => run.highlight !== undefined)).toBe(true);
        expect(runs.map(r => r.text).join('')).toBe(
            'Transformer architectures rely entirely on self-attention mechanisms for sequence transduction.',
        );

        const el = createBilingualInteractiveElement(
            doc,
            'Attention is all you need. Transformers scale well.',
            '注意力就是你所需的一切。Transformer 具有良好的扩展性。',
            {
                hoverSentenceHighlight: true,
                informationHighlight: true,
                informationHighlightDensity: 'medium',
                informationHighlightColor: 'rose',
                informationHighlightStyle: 'heatmap',
                readingRuler: false,
            },
            'stacked',
        );
        doc.body.appendChild(el);
        const sourceSents = el.querySelectorAll('.fr-bi-source .fr-bi-sentence');
        const targetSents = el.querySelectorAll('.fr-bi-target .fr-bi-sentence');
        expect(sourceSents.length).toBe(2);
        expect(targetSents.length).toBe(2);

        sourceSents[1].dispatchEvent(new win.Event('pointerenter'));
        expect(sourceSents[1].classList.contains('is-pair-active')).toBe(true);
        expect(targetSents[1].classList.contains('is-pair-active')).toBe(true);
        expect(sourceSents[0].classList.contains('is-pair-active')).toBe(false);

        sourceSents[1].dispatchEvent(new win.Event('pointerleave'));
        expect(targetSents[1].classList.contains('is-pair-active')).toBe(false);
    });

    it('attaches and cleanly disposes PDF reader ruler and smart highlight style', () => {
        doc.body.innerHTML = '<div id="viewer"><div class="page" data-page-number="1"><div class="textLayer"><span>Neural attention mechanisms improve translation quality.</span></div></div></div>';
        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: true,
            informationHighlight: true,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'mint',
            informationHighlightStyle: 'heatmap',
            readingRuler: true,
            isBilingualPdf: true,
        });
        expect(doc.getElementById('fluentread-zotero-reader-assist-style')).not.toBeNull();
        const ruler = doc.getElementById('fluentread-zotero-reading-ruler');
        expect(ruler).not.toBeNull();
        expect(ruler?.classList.contains('is-visible')).toBe(true);

        assist.update({readingRuler: false, informationHighlight: false});
        expect(doc.getElementById('fluentread-zotero-reading-ruler')).toBeNull();

        assist.update({readingRuler: true});
        expect(doc.getElementById('fluentread-zotero-reading-ruler')?.classList.contains('is-visible')).toBe(true);

        assist.dispose();
        expect(doc.getElementById('fluentread-zotero-reader-assist-style')).toBeNull();
    });

    it('discovers nested Zotero PDF.js iframe, translates ruler pointermove, and renders smart highlights on lazy textlayerrendered', async () => {
        const inner = parseHTML('<!doctype html><html><head></head><body><div id="viewerContainer"><div id="viewer"><div class="page" data-page-number="1"><div class="textLayer"><span role="presentation">Transformer architectures rely on self-attention mechanisms for sequence transduction.</span></div></div></div></div></body></html>');
        const innerWin = inner.window as any;
        const innerDoc = innerWin.document as Document;
        const busHandlers = new Map<string, Set<() => void>>();
        innerWin.PDFViewerApplication = {
            eventBus: {
                on: (name: string, fn: () => void) => {
                    if (!busHandlers.has(name)) busHandlers.set(name, new Set());
                    busHandlers.get(name)!.add(fn);
                },
                off: (name: string, fn: () => void) => {busHandlers.get(name)?.delete(fn);},
            },
        };
        const iframe = doc.createElement('iframe');
        Object.defineProperty(iframe, 'contentDocument', {value: innerDoc, configurable: true});
        Object.defineProperty(iframe, 'contentWindow', {value: innerWin, configurable: true});
        iframe.getBoundingClientRect = () => ({left: 0, top: 40, right: 1200, bottom: 640, width: 1200, height: 600, x: 0, y: 40, toJSON: () => ({})});
        doc.body.appendChild(iframe);

        const page1 = innerDoc.querySelector('.page[data-page-number="1"]')!;
        page1.getBoundingClientRect = () => ({left: 20, top: 20, right: 620, bottom: 820, width: 600, height: 800, x: 20, y: 20, toJSON: () => ({})});
        const span1 = page1.querySelector('span')!;
        span1.getBoundingClientRect = () => ({left: 60, top: 100, right: 460, bottom: 120, width: 400, height: 20, x: 60, y: 100, toJSON: () => ({})});

        const fakeReader = {
            _internalReader: {
                _primaryView: {_iframeWindow: innerWin},
            },
        };
        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: true,
            informationHighlight: true,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: true,
            isBilingualPdf: true,
        }, fakeReader);

        expect(innerDoc.getElementById('fluentread-zotero-reader-assist-style')).not.toBeNull();
        expect(page1.querySelectorAll('.fr-info-rect').length).toBeGreaterThan(0);

        // Moving pointer inside nested iframe updates outer ruler translated by iframe.top (+40).
        const moveEv = Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 120, clientY: 200});
        innerDoc.dispatchEvent(moveEv);
        await vi.waitFor(() => {
            const band = doc.querySelector('#fluentread-zotero-reading-ruler .fr-ruler-band') as HTMLElement | null;
            expect(band?.style.top).toBe(`${240 - 27}px`);
        });

        // Lazy page 2 rendered via PDF.js eventBus gets highlighted automatically.
        const page2 = innerDoc.createElement('div');
        page2.className = 'page';
        page2.setAttribute('data-page-number', '2');
        page2.innerHTML = '<div class="textLayer"><span role="presentation">Scaled dot-product attention computes compatibility weights efficiently.</span></div>';
        page2.getBoundingClientRect = () => ({left: 20, top: 840, right: 620, bottom: 1640, width: 600, height: 800, x: 20, y: 840, toJSON: () => ({})});
        const span2 = page2.querySelector('span')!;
        span2.getBoundingClientRect = () => ({left: 60, top: 900, right: 460, bottom: 920, width: 400, height: 20, x: 60, y: 900, toJSON: () => ({})});
        innerDoc.getElementById('viewer')!.appendChild(page2);
        for (const fn of busHandlers.get('textlayerrendered') ?? []) fn();
        await vi.waitFor(() => expect(page2.querySelectorAll('.fr-info-rect').length).toBeGreaterThan(0));

        assist.dispose();
        expect(innerDoc.getElementById('fluentread-zotero-reader-assist-style')).toBeNull();
        expect(innerDoc.querySelectorAll('.fr-info-rect').length).toBe(0);
        expect(doc.getElementById('fluentread-zotero-reading-ruler')).toBeNull();
    });

    it('synchronizes bilingual hover highlight on double-width side-by-side pages (both text-layer and rasterized halves) and alternating portrait pages', async () => {
        // 1. Double-width layout bilingual page with both left English and right Chinese text layers.
        const inner = parseHTML('<!doctype html><html><head></head><body><div id="viewer"><div class="page" data-page-number="1"><div class="textLayer"><span id="en1">Attention is all you need.</span><span id="en2">Transformers scale cleanly.</span><span id="zh1">注意力就是你所需的一切。</span><span id="zh2">Transformer 可以平滑扩展。</span></div></div></div></body></html>');
        const innerWin = inner.window as any;
        const innerDoc = innerWin.document as Document;
        const page = innerDoc.querySelector('.page')!;
        page.getBoundingClientRect = () => ({left: 0, top: 0, right: 1215, bottom: 800, width: 1215, height: 800, x: 0, y: 0, toJSON: () => ({})});
        const setRect = (el: Element, left: number, top: number, width: number, height: number) => {
            el.getBoundingClientRect = () => ({left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({})});
        };
        const en1 = innerDoc.getElementById('en1')!;
        const en2 = innerDoc.getElementById('en2')!;
        const zh1 = innerDoc.getElementById('zh1')!;
        const zh2 = innerDoc.getElementById('zh2')!;
        setRect(en1, 40, 100, 400, 20);
        setRect(en2, 40, 180, 400, 20);
        setRect(zh1, 655, 100, 380, 20);
        setRect(zh2, 655, 180, 380, 20);

        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: true,
            informationHighlight: false,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: false,
            isBilingualPdf: true,
        }, {_internalReader: {_primaryView: {_iframeWindow: innerWin}}});

        // Hover second English sentence -> highlights both left (en2) and right (zh2).
        en2.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 100, clientY: 190}));
        await vi.waitFor(() => expect(page.querySelectorAll('.fr-pair-rect').length).toBe(2));
        const pairRects1 = Array.from(page.querySelectorAll('.fr-pair-rect')) as HTMLElement[];
        expect(pairRects1.some(el => parseFloat(el.style.left) < 100 && parseFloat(el.style.top) >= 175)).toBe(true);
        expect(pairRects1.some(el => parseFloat(el.style.left) > 600 && parseFloat(el.style.top) >= 175)).toBe(true);

        // Hover first Chinese sentence -> highlights both right (zh1) and left (en1).
        zh1.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 700, clientY: 110}));
        await vi.waitFor(() => {
            const rects = Array.from(page.querySelectorAll('.fr-pair-rect')) as HTMLElement[];
            expect(rects.length).toBe(2);
            expect(rects.some(el => parseFloat(el.style.left) < 100 && parseFloat(el.style.top) <= 105)).toBe(true);
            expect(rects.some(el => parseFloat(el.style.left) > 600 && parseFloat(el.style.top) <= 105)).toBe(true);
        });

        // 2. Rasterized right half on double-width page: remove Chinese spans, hover right half -> mirrors back to left & highlights both.
        zh1.remove();
        zh2.remove();
        page.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 700, clientY: 190}));
        await vi.waitFor(() => {
            const rects = Array.from(page.querySelectorAll('.fr-pair-rect')) as HTMLElement[];
            expect(rects.length).toBe(2);
            expect(rects.some(el => parseFloat(el.style.left) < 100 && parseFloat(el.style.top) >= 175)).toBe(true);
            expect(rects.some(el => parseFloat(el.style.left) > 600 && parseFloat(el.style.top) >= 175)).toBe(true);
        });

        // 3. Alternating portrait pages (page 1 textLayer, page 2 rasterized without textLayer).
        assist.dispose();
        doc.body.innerHTML = '<div id="viewer"><div class="page" data-page-number="1"><div class="textLayer"><span id="p1s1">Self-attention connects all positions.</span></div></div><div class="page" data-page-number="2"></div></div>';
        const p1 = doc.querySelector('.page[data-page-number="1"]')!;
        const p2 = doc.querySelector('.page[data-page-number="2"]')!;
        const p1s1 = doc.getElementById('p1s1')!;
        setRect(p1, 0, 0, 600, 800);
        setRect(p2, 620, 0, 600, 800);
        setRect(p1s1, 60, 200, 420, 24);

        const altAssist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: true,
            informationHighlight: false,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: false,
            isBilingualPdf: true,
        });

        // Hover rasterized page 2 at corresponding normalized position -> highlights BOTH page 1 and page 2.
        p2.dispatchEvent(Object.assign(new win.Event('pointermove', {bubbles: true}), {clientX: 620 + 120, clientY: 210}));
        await vi.waitFor(() => {
            expect(p1.querySelectorAll('.fr-pair-rect').length).toBe(1);
            expect(p2.querySelectorAll('.fr-pair-rect').length).toBe(1);
        });
        altAssist.dispose();
    });

    it('defaults all 3 reading assist toggles to OFF in defaultSettings and normalizeSettings', () => {
        expect(defaultSettings.hoverSentenceHighlight).toBe(false);
        expect(defaultSettings.informationHighlight).toBe(false);
        expect(defaultSettings.readingRuler).toBe(false);
        const normalized = normalizeSettings({});
        expect(normalized.hoverSentenceHighlight).toBe(false);
        expect(normalized.informationHighlight).toBe(false);
        expect(normalized.readingRuler).toBe(false);
    });

    it('keeps bilingual hover sync anchored to same-band blocks and never jumps from bottom-left 2 Background to top-right 1 引言', async () => {
        const inner = parseHTML(
            '<!doctype html><html><head></head><body><div id="viewer"><div class="page" data-page-number="1"><div class="textLayer">'
            + '<span id="r-h1">1 引言</span>'
            + '<span id="r-p1">循环神经网络长期以来一直是序列建模和转导问题的主流方法。</span>'
            + '<span id="l-h2">2 Background</span>'
            + '<span id="l-p2">The goal of reducing sequential computation also forms the foundation of Extended Neural GPU. Self-attention relates different positions of a single sequence.</span>'
            + '<span id="r-h2">2 背景</span>'
            + '<span id="r-p2">减少顺序计算的目标也是扩展神经 GPU 的基础。自注意力机制将单个序列的不同位置联系起来。</span>'
            + '</div></div></div></body></html>',
        );
        const innerWin = inner.window as any;
        const innerDoc = innerWin.document as Document;
        const page = innerDoc.querySelector('.page')!;
        const setRect = (el: Element, left: number, top: number, width: number, height: number) => {
            el.getBoundingClientRect = () => ({left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({})});
        };
        setRect(page, 0, 0, 1215, 800);
        setRect(innerDoc.getElementById('r-h1')!, 655, 110, 120, 18);
        setRect(innerDoc.getElementById('r-p1')!, 655, 145, 480, 28);
        setRect(innerDoc.getElementById('l-h2')!, 40, 600, 160, 18);
        setRect(innerDoc.getElementById('l-p2')!, 40, 635, 480, 42);
        setRect(innerDoc.getElementById('r-h2')!, 655, 600, 120, 18);
        setRect(innerDoc.getElementById('r-p2')!, 655, 635, 480, 42);

        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: true,
            informationHighlight: false,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: false,
            isBilingualPdf: true,
        }, {_internalReader: {_primaryView: {_iframeWindow: innerWin}}});

        // Hover bottom-left "2 Background" -> must highlight bottom-right "2 背景" (y≈600), NEVER top-right "1 引言" (y≈110).
        innerDoc.getElementById('l-h2')!.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 80, clientY: 608}));
        await vi.waitFor(() => expect(page.querySelectorAll('.fr-pair-rect').length).toBe(2));
        const headingRects = Array.from(page.querySelectorAll('.fr-pair-rect')) as HTMLElement[];
        expect(headingRects.every(el => parseFloat(el.style.top) >= 590)).toBe(true);
        expect(headingRects.some(el => parseFloat(el.style.left) > 600)).toBe(true);

        // Even when the opposite bottom-right block is absent (only top-right "1 引言" exists), never jump to y≈110; mirror cleanly at y≈600.
        innerDoc.getElementById('r-h2')!.remove();
        innerDoc.getElementById('r-p2')!.remove();
        innerDoc.getElementById('l-p2')!.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 80, clientY: 650}));
        await vi.waitFor(() => {
            const rects = Array.from(page.querySelectorAll('.fr-pair-rect')) as HTMLElement[];
            expect(rects.length).toBeGreaterThanOrEqual(2);
            expect(rects.every(el => parseFloat(el.style.top) >= 620)).toBe(true);
            expect(rects.some(el => parseFloat(el.style.left) > 600)).toBe(true);
        });
        assist.dispose();
    });

    it('filters authors, affiliations, emails, short headings, and citations out of Smart Information Highlight while highlighting body prose', () => {
        const inner = parseHTML(
            '<!doctype html><html><head></head><body><div id="viewer"><div class="page" data-page-number="1"><div class="textLayer">'
            + '<span id="title" style="font-size:22px">Attention Is All You Need</span>'
            + '<span id="authors" style="font-size:12px">Ashish Vaswani  Noam Shazeer  Aidan N. Gomez  Łukasz Kaiser  Illia Polosukhin</span>'
            + '<span id="affil" style="font-size:11px">University of Toronto  aidan@cs.toronto.edu  Google Brain</span>'
            + '<span id="h1" style="font-size:14px">1 引言</span>'
            + '<span id="h2" style="font-size:14px">2 Background</span>'
            + '<span id="abs" style="font-size:14px">Abstract</span>'
            + '<span id="cite" style="font-size:11px">[1] Dzmitry Bahdanau, Kyunghyun Cho, and Yoshua Bengio.</span>'
            + '<span id="body" style="font-size:12px">Transformer architectures dispense with recurrence and convolutions entirely, relying on multi-head self-attention mechanisms for parallel sequence transduction.</span>'
            + '</div></div></div></body></html>',
        );
        const innerWin = inner.window as any;
        const innerDoc = innerWin.document as Document;
        const page = innerDoc.querySelector('.page')!;
        const setRect = (el: Element, left: number, top: number, width: number, height: number) => {
            el.getBoundingClientRect = () => ({left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({})});
        };
        setRect(page, 0, 0, 600, 800);
        setRect(innerDoc.getElementById('title')!, 100, 40, 400, 24);
        setRect(innerDoc.getElementById('authors')!, 60, 90, 480, 14);
        setRect(innerDoc.getElementById('affil')!, 60, 125, 480, 14);
        setRect(innerDoc.getElementById('abs')!, 250, 175, 80, 15);
        setRect(innerDoc.getElementById('h1')!, 60, 220, 80, 15);
        setRect(innerDoc.getElementById('h2')!, 60, 265, 120, 15);
        setRect(innerDoc.getElementById('cite')!, 60, 310, 480, 14);
        setRect(innerDoc.getElementById('body')!, 60, 380, 480, 42);

        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: false,
            informationHighlight: true,
            informationHighlightDensity: 'high',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: false,
            isBilingualPdf: false,
        }, {_internalReader: {_primaryView: {_iframeWindow: innerWin}}});

        const infoRects = Array.from(page.querySelectorAll('.fr-info-rect')) as HTMLElement[];
        expect(infoRects.length).toBeGreaterThan(0);
        // Every single highlight box must belong to the body prose block (top ≈ 380), zero boxes in metadata/headings/citations (top < 360).
        expect(infoRects.every(el => parseFloat(el.style.top) >= 375)).toBe(true);
        assist.dispose();
    });

    it('dynamically expands Reading Focus Spotlight to frame hovered bilingual paragraph blocks and reverts to 54px band in empty margins', async () => {
        const inner = parseHTML(
            '<!doctype html><html><head></head><body><div id="viewer"><div class="page" data-page-number="1"><div class="textLayer">'
            + '<span id="l1">The Transformer follows this overall architecture using stacked self-attention.</span>'
            + '<span id="l2">Both the encoder and decoder use point-wise fully connected layers.</span>'
            + '<span id="l3">Residual connections surround each of the sub-layers cleanly.</span>'
            + '<span id="r1">Transformer 遵循这一整体架构，使用堆叠的自注意力层。</span>'
            + '<span id="r2">编码器和解码器均采用逐点全连接前馈网络。</span>'
            + '<span id="r3">每个子层外部都包裹着残差连接与层归一化。</span>'
            + '<span id="r4">这种设计大幅提升了长距离依赖的并行训练速度。</span>'
            + '</div></div></div></body></html>',
        );
        const innerWin = inner.window as any;
        const innerDoc = innerWin.document as Document;
        const iframe = doc.createElement('iframe');
        Object.defineProperty(iframe, 'contentDocument', {value: innerDoc, configurable: true});
        Object.defineProperty(iframe, 'contentWindow', {value: innerWin, configurable: true});
        iframe.getBoundingClientRect = () => ({left: 0, top: 40, right: 1215, bottom: 840, width: 1215, height: 800, x: 0, y: 40, toJSON: () => ({})});
        doc.body.appendChild(iframe);

        const page = innerDoc.querySelector('.page')!;
        const setRect = (el: Element, left: number, top: number, width: number, height: number) => {
            el.getBoundingClientRect = () => ({left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({})});
        };
        setRect(page, 0, 0, 1215, 800);
        // Left 3-line paragraph: y = 160..216
        setRect(innerDoc.getElementById('l1')!, 40, 160, 480, 16);
        setRect(innerDoc.getElementById('l2')!, 40, 180, 480, 16);
        setRect(innerDoc.getElementById('l3')!, 40, 200, 480, 16);
        // Right 4-line paired paragraph: y = 158..236
        setRect(innerDoc.getElementById('r1')!, 655, 158, 480, 16);
        setRect(innerDoc.getElementById('r2')!, 655, 178, 480, 16);
        setRect(innerDoc.getElementById('r3')!, 655, 198, 480, 16);
        setRect(innerDoc.getElementById('r4')!, 655, 220, 480, 16);

        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: false,
            informationHighlight: false,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: true,
            isBilingualPdf: true,
        }, {_internalReader: {_primaryView: {_iframeWindow: innerWin}}});

        // Hover line 2 of the left paragraph -> spotlight frames union of both paired paragraphs [158..236] + ±8px pad (+40px iframe top).
        innerDoc.getElementById('l2')!.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 100, clientY: 186}));
        await vi.waitFor(() => {
            const band = doc.querySelector('#fluentread-zotero-reading-ruler .fr-ruler-band') as HTMLElement | null;
            expect(band?.style.top).toBe(`${40 + 158 - 8}px`);
            expect(band?.style.height).toBe(`${(236 - 158) + 16}px`);
        });

        // Move pointer into empty margin at y=450 -> reverts to soft 54px guide band.
        page.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 100, clientY: 450}));
        await vi.waitFor(() => {
            const band = doc.querySelector('#fluentread-zotero-reading-ruler .fr-ruler-band') as HTMLElement | null;
            expect(band?.style.height).toBe('54px');
            expect(band?.style.top).toBe(`${40 + 450 - 27}px`);
        });
        assist.dispose();
    });

    it('splits adjacent LaTeX paragraphs with small parskip and matches top-aligned bilingual P1 vs P2 accurately (Screenshot 2 regression)', async () => {
        const inner = parseHTML(
            '<!doctype html><html><head></head><body><div id="viewer"><div class="page" data-page-number="1"><div class="textLayer">'
            + '<span id="ep1-1">Recurrent neural networks, long short-term memory [13] and gated recurrent [7]</span>'
            + '<span id="ep1-2">neural networks in particular, have been firmly established as state of the art</span>'
            + '<span id="ep1-3">approaches in sequence modeling and transduction problems [35, 2, 5].</span>'
            + '<span id="ep1-4">Numerous efforts continue to push recurrent architectures [38, 24, 15].</span>'
            + '<span id="ep2-1">Recurrent models typically factor computation along the symbol positions of the input.</span>'
            + '<span id="ep2-2">Aligning the positions to steps in computation time, they generate hidden states.</span>'
            + '<span id="ep2-3">This inherently sequential nature precludes parallelization within training examples.</span>'
            + '<span id="ep2-4">Recent work achieved significant improvements in efficiency through factorization [21].</span>'
            + '<span id="ep2-5">However, the fundamental constraint of sequential computation remains.</span>'
            + '<span id="cp1-1">循环神经网络，尤其是长期短期记忆[13]和门控循环[7]神经网络，已被确立为序列建模和</span>'
            + '<span id="cp1-2">转导问题的最先进方法[35, 2, 5]。</span>'
            + '<span id="cp1-3">大量研究持续推动循环架构的发展边界[38, 24, 15]。</span>'
            + '<span id="cp2-1">循环模型通常沿输入和输出序列的符号位置进行分解计算。</span>'
            + '<span id="cp2-2">将位置与计算时间步骤对齐，它们生成一系列隐藏状态。</span>'
            + '<span id="cp2-3">这种固有的顺序特性阻碍了训练样本内部的并行计算。</span>'
            + '<span id="cp2-4">近期工作通过分解技巧显著提升了效率[21]，但顺序计算的根本约束依然存在。</span>'
            + '</div></div></div></body></html>',
        );
        const innerWin = inner.window as any;
        const innerDoc = innerWin.document as Document;
        const page = innerDoc.querySelector('.page')!;
        const setRect = (el: Element, left: number, top: number, width: number, height: number) => {
            el.getBoundingClientRect = () => ({left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({})});
        };
        setRect(page, 0, 0, 1215, 800);
        setRect(innerDoc.getElementById('ep1-1')!, 40, 100, 480, 14);
        setRect(innerDoc.getElementById('ep1-2')!, 40, 117, 480, 14);
        setRect(innerDoc.getElementById('ep1-3')!, 40, 134, 480, 14);
        setRect(innerDoc.getElementById('ep1-4')!, 40, 151, 180, 14);
        setRect(innerDoc.getElementById('ep2-1')!, 40, 173, 480, 14);
        setRect(innerDoc.getElementById('ep2-2')!, 40, 190, 480, 14);
        setRect(innerDoc.getElementById('ep2-3')!, 40, 207, 480, 14);
        setRect(innerDoc.getElementById('ep2-4')!, 40, 224, 480, 14);
        setRect(innerDoc.getElementById('ep2-5')!, 40, 241, 260, 14);

        setRect(innerDoc.getElementById('cp1-1')!, 655, 100, 480, 14);
        setRect(innerDoc.getElementById('cp1-2')!, 655, 117, 260, 14);
        setRect(innerDoc.getElementById('cp1-3')!, 655, 134, 320, 14);
        setRect(innerDoc.getElementById('cp2-1')!, 655, 173, 480, 14);
        setRect(innerDoc.getElementById('cp2-2')!, 655, 190, 480, 14);
        setRect(innerDoc.getElementById('cp2-3')!, 655, 207, 480, 14);
        setRect(innerDoc.getElementById('cp2-4')!, 655, 224, 360, 14);

        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: true,
            informationHighlight: false,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: false,
            isBilingualPdf: true,
        }, {_internalReader: {_primaryView: {_iframeWindow: innerWin}}});

        // 1. Hover English P1 Sentence 1 -> right side MUST highlight Chinese P1 Sentence 1 (top 100..117), NOT Chinese P2 (top >= 173)!
        innerDoc.getElementById('ep1-1')!.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 120, clientY: 106}));
        await vi.waitFor(() => {
            const rightRects = (Array.from(page.querySelectorAll('.fr-pair-rect')) as HTMLElement[])
                .filter(el => parseFloat(el.style.left) > 600);
            expect(rightRects.length).toBeGreaterThan(0);
            expect(rightRects.every(el => parseFloat(el.style.top) < 130)).toBe(true);
        });

        // 2. Hover English P2 Sentence 1 -> right side MUST highlight Chinese P2 Sentence 1 (top ≈ 173), NOT Chinese P1!
        innerDoc.getElementById('ep2-1')!.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 120, clientY: 178}));
        await vi.waitFor(() => {
            const rightRects = (Array.from(page.querySelectorAll('.fr-pair-rect')) as HTMLElement[])
                .filter(el => parseFloat(el.style.left) > 600);
            expect(rightRects.length).toBeGreaterThan(0);
            expect(rightRects.every(el => parseFloat(el.style.top) >= 168 && parseFloat(el.style.top) <= 185)).toBe(true);
        });
        assist.dispose();
    });

    it('avoids forced layout reflow on pointermove when assists are OFF, culls offscreen info highlight pages, and clears hover rects on scalechanged', async () => {
        const inner = parseHTML(
            '<!doctype html><html><head></head><body><div id="viewer">'
            + '<div class="page" data-page-number="1"><div class="textLayer"><span id="v-en">Attention mechanisms compute parallel representations effectively across layers.</span><span id="v-zh">注意力机制在各层之间高效计算并行表示。</span></div></div>'
            + '<div class="page" data-page-number="2"><div class="textLayer"><span id="off-en">Distant page outside viewport margin should be skipped until scrolled into view.</span></div></div>'
            + '</div></body></html>',
        );
        const innerWin = inner.window as any;
        innerWin.innerHeight = 800;
        const innerDoc = innerWin.document as Document;
        const busHandlers = new Map<string, Set<() => void>>();
        innerWin.PDFViewerApplication = {
            eventBus: {
                on: (name: string, fn: () => void) => {
                    if (!busHandlers.has(name)) busHandlers.set(name, new Set());
                    busHandlers.get(name)!.add(fn);
                },
                off: (name: string, fn: () => void) => {busHandlers.get(name)?.delete(fn);},
            },
        };
        const iframe = doc.createElement('iframe');
        Object.defineProperty(iframe, 'contentDocument', {value: innerDoc, configurable: true});
        Object.defineProperty(iframe, 'contentWindow', {value: innerWin, configurable: true});
        const iframeRectSpy = vi.fn(() => ({left: 0, top: 40, right: 1215, bottom: 840, width: 1215, height: 800, x: 0, y: 40, toJSON: () => ({})}));
        iframe.getBoundingClientRect = iframeRectSpy;
        doc.body.appendChild(iframe);

        const p1 = innerDoc.querySelector('.page[data-page-number="1"]')!;
        const p2 = innerDoc.querySelector('.page[data-page-number="2"]')!;
        const setRect = (el: Element, left: number, top: number, width: number, height: number) => {
            el.getBoundingClientRect = () => ({left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({})});
        };
        setRect(p1, 0, 20, 1215, 800);
        setRect(innerDoc.getElementById('v-en')!, 40, 120, 480, 24);
        setRect(innerDoc.getElementById('v-zh')!, 655, 120, 480, 24);
        // Page 2 sits far below viewport + 0.75 * 800 (= 1400)
        setRect(p2, 0, 5000, 1215, 800);
        setRect(innerDoc.getElementById('off-en')!, 40, 5100, 480, 24);

        const assist = attachPdfReaderAssist(doc, {
            hoverSentenceHighlight: false,
            informationHighlight: false,
            informationHighlightDensity: 'medium',
            informationHighlightColor: 'rose',
            informationHighlightStyle: 'heatmap',
            readingRuler: false,
            isBilingualPdf: true,
        }, {_internalReader: {_primaryView: {_iframeWindow: innerWin}}});

        // 1. All assists OFF -> pointermove must NOT trigger iframe.getBoundingClientRect() reflow.
        iframeRectSpy.mockClear();
        innerDoc.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 100, clientY: 130}));
        expect(iframeRectSpy).not.toHaveBeenCalled();

        // 2. Enable smart info highlight -> visible page 1 gets highlighted, far-offscreen page 2 is culled.
        assist.update({informationHighlight: true, hoverSentenceHighlight: true});
        expect(p1.querySelectorAll('.fr-info-rect').length).toBeGreaterThan(0);
        expect(p2.querySelectorAll('.fr-info-rect').length).toBe(0);

        // 3. Hover sentence creates pair rects; PDF.js 'scalechanged' clears stale pair rects immediately.
        innerDoc.getElementById('v-en')!.dispatchEvent(Object.assign(new innerWin.Event('pointermove', {bubbles: true}), {clientX: 100, clientY: 130}));
        await vi.waitFor(() => expect(p1.querySelectorAll('.fr-pair-rect').length).toBe(2));
        for (const fn of busHandlers.get('scalechanged') ?? []) fn();
        expect(p1.querySelectorAll('.fr-pair-rect').length).toBe(0);

        assist.dispose();
    });
});

describe('Zotero LRU text translation cache', () => {
    it('caches repeated translations, deduplicates concurrent calls, and invalidates on settings change', async () => {
        const cache = new ZoteroTextTranslationCache(2);
        const fetcher = vi.fn(async () => '注意力机制');
        const settings: TranslationSettings = {...defaultSettings};

        const [a, b] = await Promise.all([
            cache.getOrTranslate('Attention mechanism', settings, fetcher),
            cache.getOrTranslate('Attention mechanism', settings, fetcher),
        ]);
        expect(a).toBe('注意力机制');
        expect(b).toBe('注意力机制');
        expect(fetcher).toHaveBeenCalledTimes(1);

        // Second hit is served from LRU cache.
        expect(await cache.getOrTranslate('Attention mechanism', settings, fetcher)).toBe('注意力机制');
        expect(fetcher).toHaveBeenCalledTimes(1);

        // Changing targetLanguage produces a distinct key.
        fetcher.mockResolvedValueOnce('Attention mechanism');
        expect(await cache.getOrTranslate('Attention mechanism', {...settings, targetLanguage: 'ja'}, fetcher)).toBe('Attention mechanism');
        expect(fetcher).toHaveBeenCalledTimes(2);

        // Evicts oldest entry past maxEntries=2.
        fetcher.mockResolvedValueOnce('第三条');
        await cache.getOrTranslate('Third item', settings, fetcher);
        expect(cache.size).toBe(2);
    });
});

describe('Zotero native Reader UI (icon toolbar, assist popover, inline selection)', () => {
    it('renders icon-only reader buttons, toggles Reading Assist popover, and auto-translates inline selection', async () => {
        let settings: TranslationSettings = {...defaultSettings, autoTranslateSelection: true};
        const onTranslateClick = vi.fn();
        const updateSettings = vi.fn(async (patch: Partial<TranslationSettings>) => {
            settings = {...settings, ...patch};
        });
        const controls = buildReaderToolbarControls(doc, 7, false, {
            label: zh => zh,
            getSettings: () => settings,
            updateSettings,
            getTaskForAttachment: () => undefined,
            findRelation: async () => ({isGenerated: false, outputAttachmentID: 99}),
            onTranslateClick,
            openQueue: vi.fn(),
            openPreferences: vi.fn(),
        });
        for (const btn of controls.buttons) doc.body.appendChild(btn);
        await Promise.resolve();

        const tbBtn = doc.querySelector('.fluentread-zotero-toolbar') as HTMLButtonElement;
        const assistBtn = doc.querySelector('.fluentread-zotero-assist-btn') as HTMLButtonElement;
        expect(tbBtn.querySelector('img')).toBeNull();
        expect(tbBtn.querySelector('svg.fr-z-brand-svg')).not.toBeNull();
        expect(assistBtn.querySelector('svg')).not.toBeNull();

        tbBtn.click();
        expect(onTranslateClick).toHaveBeenCalledWith(7, {isGenerated: false, outputAttachmentID: 99}, undefined);

        // Open Reading Assist popover and toggle Smart Info Highlight.
        assistBtn.click();
        const popover = doc.querySelector('.fr-z-popover');
        expect(popover).not.toBeNull();
        const switches = popover!.querySelectorAll('[role="switch"]');
        expect(switches.length).toBe(3);
        (switches[1] as HTMLElement).click();
        await Promise.resolve();
        expect(updateSettings).toHaveBeenCalledWith({informationHighlight: true});
        controls.cleanup();
        expect(doc.querySelector('.fr-z-popover')).toBeNull();

        // Pure numeric citations skip auto-translate until manually clicked.
        const numericTranslator = vi.fn(async () => '12');
        const numericSel = buildInlineSelectionWidget(doc, 7, '[12]', 1, {
            label: zh => zh,
            getSettings: () => settings,
            translateSelection: numericTranslator,
            saveSelectionNote: vi.fn(async () => {}),
            copyText: async () => true,
            onSelectionStateChange: vi.fn(),
            openWorkspaceSelection: vi.fn(),
        });
        expect(numericTranslator).not.toHaveBeenCalled();
        expect(numericSel.element.querySelector('img')).toBeNull();
        expect(numericSel.element.querySelector('svg.fr-z-brand-svg')).not.toBeNull();
        numericSel.cleanup();

        // Inline selection widget auto-translates without popping open a separate dialog window.
        const saveNote = vi.fn(async () => {});
        const stateUpdates: any[] = [];
        const sel = buildInlineSelectionWidget(doc, 7, 'Self-attention is fast.', 2, {
            label: zh => zh,
            getSettings: () => settings,
            translateSelection: async () => '自注意力很快。',
            saveSelectionNote: saveNote,
            copyText: async () => true,
            onSelectionStateChange: s => stateUpdates.push(s),
            openWorkspaceSelection: vi.fn(),
        });
        doc.body.appendChild(sel.element);
        await vi.waitFor(() => expect(sel.element.textContent).toContain('自注意力很快。'));
        const actionButtons = Array.from(sel.element.querySelectorAll('.fr-z-act-icon')) as HTMLButtonElement[];
        expect(actionButtons.length).toBe(5);
        const saveNoteBtn = actionButtons.find(b => b.getAttribute('aria-label') === '保存为双语笔记')!;
        expect(saveNoteBtn).toBeDefined();
        saveNoteBtn.click();
        await Promise.resolve();
        expect(saveNote).toHaveBeenCalledWith(7, 'Self-attention is fast.', '自注意力很快。', 2);
        sel.cleanup();
    });

    it('supports smart reverse direction flip, instant cache peek, bilingual toggle, + term glossary, and graceful TTS in selection widget', async () => {
        const settings: TranslationSettings = {...defaultSettings, autoTranslateSelection: true};
        const translateSpy = vi.fn(async (_text: string, _sig: AbortSignal, opts?: any) =>
            opts?.targetLanguage === 'en' ? 'Self-attention mechanism' : '自注意力机制');
        const appendGlossary = vi.fn(async () => ({added: true}));

        // Mock speechSynthesis + SpeechSynthesisUtterance on win to verify TTS lifecycle.
        const speakMock = vi.fn();
        const cancelMock = vi.fn();
        (win as any).speechSynthesis = {speak: speakMock, cancel: cancelMock};
        (win as any).SpeechSynthesisUtterance = class {
            text: string;
            lang = '';
            onend?: () => void;
            onerror?: () => void;
            constructor(t: string) {this.text = t;}
        };

        const sel = buildInlineSelectionWidget(doc, 7, '自注意力机制', 1, {
            label: zh => zh,
            getSettings: () => settings,
            translateSelection: translateSpy,
            saveSelectionNote: vi.fn(async () => {}),
            appendGlossary,
            copyText: async () => true,
            onSelectionStateChange: vi.fn(),
            openWorkspaceSelection: vi.fn(),
        });
        doc.body.appendChild(sel.element);

        // 1. Auto-reversed Han selection -> translates to English with reversed "中 → 英" pill.
        const dirPill = sel.element.querySelector('.fr-z-dir-pill') as HTMLButtonElement;
        expect(dirPill.textContent).toBe('中 → 英');
        expect(dirPill.classList.contains('is-reversed')).toBe(true);
        await vi.waitFor(() => expect(sel.element.textContent).toContain('Self-attention mechanism'));
        expect(translateSpy).toHaveBeenCalledWith(
            '自注意力机制',
            expect.any(AbortSignal),
            expect.objectContaining({sourceLanguage: 'zh-Hans', targetLanguage: 'en', bypassCache: false}),
        );

        // 2. Bilingual toggle switches card layout without triggering a new translation request.
        const bilingualBtn = sel.element.querySelector('button[aria-label="切换双语对照"]') as HTMLButtonElement;
        expect(sel.element.querySelector('.fr-z-sel-card')?.classList.contains('is-bilingual')).toBe(false);
        bilingualBtn.click();
        expect(sel.element.querySelector('.fr-z-sel-card')?.classList.contains('is-bilingual')).toBe(true);
        expect(translateSpy).toHaveBeenCalledTimes(1);

        // 3. Quick "+ 术语" button appends source = target and transitions to "已加术语".
        const termBtn = sel.element.querySelector('.fr-z-sel-term-btn') as HTMLButtonElement;
        expect(termBtn.textContent).toContain('+ 术语');
        termBtn.click();
        await vi.waitFor(() => expect(termBtn.textContent).toContain('已加术语'));
        expect(appendGlossary).toHaveBeenCalledWith('自注意力机制', 'Self-attention mechanism');

        // 4. Graceful TTS button speaks on 1st click, cancels on 2nd click, and cancels on cleanup.
        const ttsBtn = sel.element.querySelector('button[aria-label="朗读原文"]') as HTMLButtonElement;
        expect(ttsBtn).not.toBeNull();
        ttsBtn.click();
        expect(speakMock).toHaveBeenCalledTimes(1);
        ttsBtn.click();
        expect(cancelMock).toHaveBeenCalled();
        ttsBtn.click();
        expect(speakMock).toHaveBeenCalledTimes(2);

        // 5. Clicking direction pill flips back to "英 → 中" and retranslates.
        dirPill.click();
        expect(dirPill.textContent).toBe('英 → 中');
        await vi.waitFor(() => expect(translateSpy).toHaveBeenCalledTimes(2));
        expect(translateSpy).toHaveBeenLastCalledWith(
            '自注意力机制',
            expect.any(AbortSignal),
            expect.objectContaining({targetLanguage: 'zh-Hans'}),
        );

        sel.cleanup();
        delete (win as any).speechSynthesis;
        delete (win as any).SpeechSynthesisUtterance;

        // 6. Instant peekTranslation hit renders synchronously without calling translateSelection, and hides TTS when speechSynthesis absent & hides +Term for long text.
        const longText = 'A'.repeat(70);
        const neverCalled = vi.fn(async () => 'unused');
        const cachedSel = buildInlineSelectionWidget(doc, 7, longText, 1, {
            label: zh => zh,
            getSettings: () => settings,
            peekTranslation: () => '缓存译文结果',
            translateSelection: neverCalled,
            saveSelectionNote: vi.fn(async () => {}),
            appendGlossary,
            copyText: async () => true,
            onSelectionStateChange: vi.fn(),
            openWorkspaceSelection: vi.fn(),
        });
        expect(neverCalled).not.toHaveBeenCalled();
        expect(cachedSel.element.textContent).toContain('缓存译文结果');
        expect(cachedSel.element.querySelector('.fr-z-sel-term-btn')).toBeNull();
        expect(cachedSel.element.querySelector('button[aria-label="朗读原文"]')).toBeNull();
        cachedSel.cleanup();
    });
});

describe('Zotero native Item Pane, Preferences Pane, Runner & Host integration', () => {
    it('renders Item Pane with PDF status, Title/Abstract bilingual translation, and Reading Assist toggles', async () => {
        const body = doc.createElement('div');
        doc.body.appendChild(body);
        const translatePDF = vi.fn(async () => {});
        const updateReadingAssist = vi.fn(async () => {});
        await renderNativeItemPane(
            {body, item: {id: 1, deleted: false, isPDFAttachment: () => false}, tabType: 'library'},
            {
                label: zh => zh,
                getSettings: () => ({...defaultSettings}),
                updateReadingAssist,
                getTaskForAttachment: () => undefined,
                getActiveCount: () => 2,
                findRelation: async () => ({isGenerated: false}),
                getItemSummary: async () => ({id: 1, title: 'Attention Is All You Need', abstractNote: 'We propose Transformer.', attachmentIDs: [2]}),
                translatePDF,
                openAttachment: vi.fn(async () => {}),
                pauseTask: vi.fn(async () => {}),
                resumeTask: vi.fn(async () => {}),
                cancelTask: vi.fn(async () => {}),
                saveBilingualNote: vi.fn(async () => {}),
                translateText: async () => '注意力机制就是一切。\n\n我们提出了 Transformer。',
                getLastSelection: () => undefined,
                copyText: async () => true,
                openQueue: vi.fn(),
                openPreferences: vi.fn(),
            },
            () => false,
        );
        expect(body.textContent).toContain('双语 PDF');
        expect(body.textContent).toContain('标题与摘要');
        expect(body.querySelector('.fr-pane-badge')?.textContent).toBe('2');

        const bilingualBtn = Array.from(body.querySelectorAll('button')).find(b => b.textContent?.includes('双语 PDF'))!;
        bilingualBtn.click();
        expect(translatePDF).toHaveBeenCalledWith(2, 'bilingual');

        const quickBtn = Array.from(body.querySelectorAll('button')).find(b => b.textContent?.includes('速译'))!;
        quickBtn.click();
        await vi.waitFor(() => expect(body.textContent).toContain('我们提出了 Transformer'));
    });

    it('restores cached Title & Abstract synchronously in Item Pane, saves abstract note without PDFs, and supports copy/retranslate', async () => {
        const body = doc.createElement('div');
        doc.body.appendChild(body);
        const cacheMap = new Map<string, string>([
            ['Attention Is All You Need', '注意力机制就是你所需的一切'],
            ['We propose the Transformer.', '我们提出了 Transformer 架构。'],
        ]);
        const translateText = vi.fn(async (raw: string) => `重译：${raw}`);
        const saveItemNote = vi.fn(async () => 42);
        const copyText = vi.fn(async () => true);

        // Regular item with NO PDF attachments still restores cached title & abstract immediately!
        await renderNativeItemPane(
            {body, item: {id: 1, deleted: false, isPDFAttachment: () => false}, tabType: 'library'},
            {
                label: zh => zh,
                getSettings: () => ({...defaultSettings}),
                updateReadingAssist: async () => {},
                getTaskForAttachment: () => undefined,
                getActiveCount: () => 0,
                findRelation: async () => ({isGenerated: false}),
                getItemSummary: async () => ({
                    id: 1,
                    title: 'Attention Is All You Need',
                    abstractNote: 'We propose the Transformer.',
                    attachmentIDs: [],
                }),
                translatePDF: async () => {},
                openAttachment: async () => {},
                pauseTask: async () => {},
                resumeTask: async () => {},
                cancelTask: async () => {},
                saveBilingualNote: async () => {},
                saveItemNote,
                peekTranslation: raw => cacheMap.get(raw),
                translateText,
                getLastSelection: () => undefined,
                copyText,
                openQueue: vi.fn(),
                openPreferences: vi.fn(),
            },
            () => false,
        );

        // Instant cached render — zero API call!
        expect(translateText).not.toHaveBeenCalled();
        expect(body.querySelector('.fr-pane-meta-title')?.textContent).toBe('注意力机制就是你所需的一切');
        expect(body.textContent).toContain('我们提出了 Transformer 架构。');

        // Copy button copies combined translated title + abstract.
        (body.querySelector('button[aria-label="复制标题与摘要译文"]') as HTMLButtonElement).click();
        await Promise.resolve();
        expect(copyText).toHaveBeenCalledWith('注意力机制就是你所需的一切\n\n我们提出了 Transformer 架构。', doc);

        // Save note button works even without PDF attachments.
        (body.querySelector('button[aria-label="保存为双语摘要笔记"]') as HTMLButtonElement).click();
        await Promise.resolve();
        expect(saveItemNote).toHaveBeenCalledWith(
            1,
            expect.stringContaining('注意力机制就是你所需的一切'),
            'fluentread:abstract',
        );

        // Retranslate calls translateText with bypassCache: true for both title & abstract.
        (body.querySelector('button[aria-label="重新翻译标题与摘要"]') as HTMLButtonElement).click();
        await vi.waitFor(() => expect(translateText).toHaveBeenCalledTimes(2));
        expect(translateText).toHaveBeenCalledWith('Attention Is All You Need', {bypassCache: true});
        expect(translateText).toHaveBeenCalledWith('We propose the Transformer.', {bypassCache: true});
    });

    it('mounts native Zotero Preferences pane, saves settings, and tests connection', async () => {
        vi.resetModules();
        const {mountZoteroPreferences} = await import('../integrations/zotero/preferences');
        const mountEl = doc.createElement('div');
        doc.body.appendChild(mountEl);
        let stored: TranslationSettings = {...defaultSettings};
        const host: ZoteroHost = {
            locale: 'zh-CN',
            loadSettings: async () => ({...stored}),
            saveSettings: vi.fn(async next => {stored = {...next};}),
            loadTasks: async () => [],
            saveTasks: async () => {},
            fontCacheStatus: async () => ({cached: true, bytes: 5 * 1024 * 1024}),
            clearFontCache: vi.fn(async () => true),
            selectedAttachments: async () => [],
            readAttachment: vi.fn(),
            saveOutput: vi.fn(),
            saveNote: vi.fn(),
            openAttachment: vi.fn(),
            openSource: vi.fn(),
            notify: vi.fn(),
        };
        const handle = await mountZoteroPreferences(mountEl, {host, locale: 'zh-CN', openQueue: vi.fn()});
        expect(handle).toBeDefined();
        expect(mountEl.textContent).toContain('阅读辅助与无障碍');
        expect(mountEl.textContent).toContain('学术术语表');

        const testBtn = Array.from(mountEl.querySelectorAll('button')).find(b => b.textContent === '测试连接')!;
        testBtn.click();
        await vi.waitFor(() => expect(mountEl.textContent).toContain('连接成功：你好'));

        const clearBtn = Array.from(mountEl.querySelectorAll('button')).find(b => b.textContent === '清理缓存')!;
        clearBtn.click();
        await vi.waitFor(() => expect(host.clearFontCache).toHaveBeenCalledOnce());
        handle!.unmount();
    });

    it('runs background singleton runner bridge and preserves bidirectional source↔output attachment lookup', async () => {
        const files = new Map<string, unknown>();
        const records = new Map<number, any>();
        const parent = {
            id: 1, libraryID: 4, isRegularItem: () => true, isPDFAttachment: () => false,
            getField: (f: string) => f === 'title' ? 'Paper Title' : f === 'abstractNote' ? 'Abstract body' : '',
            getAttachments: () => [2, 3],
        };
        const orig = {
            id: 2, libraryID: 4, key: 'SRCKEY01', parentID: 1, attachmentFilename: 'paper.pdf',
            tags: [] as string[], isPDFAttachment: () => true, isRegularItem: () => false,
            hasTag(t: string) {return this.tags.includes(t);},
            getField: () => 'Paper',
        };
        const out = {
            id: 3, libraryID: 4, key: 'OUTKEY01', parentID: 1, attachmentFilename: 'fluentread-task-bilingual.pdf',
            tags: [FLUENTREAD_OUTPUT_TAG, `${FLUENTREAD_SOURCE_TAG_PREFIX}SRCKEY01`],
            isPDFAttachment: () => true, isRegularItem: () => false,
            hasTag(t: string) {return this.tags.includes(t);},
            getField: () => 'Paper · zh-Hans · 双语',
        };
        records.set(1, parent); records.set(2, orig); records.set(3, out);

        const io = {
            readJSON: async (p: string) => {if (!files.has(p)) throw Object.assign(new Error('missing'), {name: 'NotFoundError'}); return files.get(p);},
            writeJSON: async (p: string, v: unknown) => {files.set(p, v);},
            read: async () => new Uint8Array(), write: async () => {}, exists: async () => false,
            makeDirectory: async () => {}, remove: async () => {},
        };
        const zotero: any = {
            locale: 'zh-CN',
            Items: {
                getAsync: async (ids: number | number[]) => Array.isArray(ids) ? ids.map(i => records.get(i)) : records.get(ids),
                get: (id: number) => records.get(id),
            },
            Libraries: {get: () => ({editable: true, filesEditable: true, libraryType: 'user'})},
            Groups: {getGroupIDFromLibraryID: () => 1},
            Utilities: {Internal: {openPreferences: vi.fn()}},
            Reader: {open: vi.fn(), registerEventListener: vi.fn(), unregisterEventListener: vi.fn()},
            ItemPaneManager: {registerSection: vi.fn(() => 'sec-1'), unregisterSection: vi.fn()},
            PreferencePanes: {register: vi.fn(() => 'pref-1'), unregister: vi.fn()},
            ItemTreeManager: {registerColumn: vi.fn(async () => 'col-1'), unregisterColumn: vi.fn()},
            MenuManager: {registerMenu: vi.fn((c: any) => c.menuID), unregisterMenu: vi.fn()},
            getMainWindow: () => win,
            getMainWindows: () => [win],
        };

        const host = createZoteroHost({
            Zotero: zotero, IOUtils: io, PathUtils: {join: (...p: string[]) => p.join('/')},
            profileDirectory: '/prof', DOMParser: class {} as any,
        });

        expect(await host.findRelatedAttachment!(2)).toEqual({isGenerated: false, outputAttachmentID: 3});
        expect(await host.findRelatedAttachment!(3)).toEqual({isGenerated: true, sourceAttachmentID: 2});
        expect(await host.getItemSummary!(1)).toEqual({id: 1, title: 'Paper Title', abstractNote: 'Abstract body', attachmentIDs: [2]});

        const runner = await startZoteroRunner({host, locale: 'zh-CN'});
        expect(await runner.bridge.translateSelection!('Hello')).toBe('译：Hello');
        expect(await runner.bridge.translateSelection!('Hello')).toBe('译：Hello');
        expect(engineMock.selection).toHaveBeenCalledTimes(1);
        await runner.dispose();

        // Persistent runner cache hydration, peekTranslation, direction override/bypassCache, testConnection, and clearTranslationCache
        let persistedCache: Array<readonly [string, string]> = [];
        const cachedHost: ZoteroHost = {
            ...host,
            loadTranslationCache: vi.fn(async () => persistedCache),
            saveTranslationCache: vi.fn(async (entries: unknown) => {persistedCache = entries as Array<readonly [string, string]>; }),
            clearTranslationCache: vi.fn(async () => {persistedCache = []; return true;}),
        };
        engineMock.selection.mockClear();
        const runner2 = await startZoteroRunner({host: cachedHost, locale: 'zh-CN'});
        expect(runner2.bridge.peekTranslation!('Hello')).toBeUndefined();
        expect(await runner2.bridge.translateSelection!('Hello')).toBe('译：Hello');
        expect(runner2.bridge.peekTranslation!('Hello')).toBe('译：Hello');
        expect(runner2.bridge.getCacheStats!()).toEqual({entries: 1});

        // Direction override & bypassCache call engineMock.selection with overridden settings
        expect(await runner2.bridge.translateSelection!('Hello', undefined, {targetLanguage: 'en', bypassCache: true})).toBe('译：Hello');
        expect(engineMock.selection).toHaveBeenCalledTimes(2);
        expect(engineMock.selection.mock.calls[1][1]).toMatchObject({targetLanguage: 'en'});

        // Connection test returns structured latency & sample
        const connResult = await runner2.bridge.testConnection!(defaultSettings);
        expect(connResult.ok).toBe(true);
        expect(connResult.sample).toBe('你好');
        expect(typeof connResult.latencyMs).toBe('number');

        await runner2.dispose();
        expect(cachedHost.saveTranslationCache).toHaveBeenCalled();

        // Hydrate a fresh runner from persistedCache -> instant peek hit with zero engine calls
        engineMock.selection.mockClear();
        const runner3 = await startZoteroRunner({host: cachedHost, locale: 'zh-CN'});
        expect(runner3.bridge.peekTranslation!('Hello')).toBe('译：Hello');
        expect(await runner3.bridge.translateSelection!('Hello')).toBe('译：Hello');
        expect(engineMock.selection).not.toHaveBeenCalled();
        await runner3.bridge.clearTranslationCache!();
        expect(runner3.bridge.getCacheStats!().entries).toBe(0);
        expect(cachedHost.clearTranslationCache).toHaveBeenCalledOnce();
        await runner3.dispose();

        // Verify native registers main toolbar XUL icon button with official PNG, ItemPane section, PreferencePane, and ItemTree column, and cleans up all on shutdown.
        doc.body.innerHTML = '<div id="zotero-items-toolbar"><button id="zotero-tb-note-add"></button></div>';
        (doc as any).createXULElement = (name: string) => doc.createElement(name);
        const native = createNativeIntegration({
            Zotero: zotero, IOUtils: io, PathUtils: {join: (...p: string[]) => p.join('/')},
            DOMParser: class {} as any, Services: {dirsvc: {get: () => ({path: '/prof'})}}, Components: {interfaces: {nsIFile: {}}},
        });
        await native.startup({id: 'fluentread@fluentread.app', version: '0.0.40', rootURI: 'file:///plugin/'});
        const mainTbBtn = doc.getElementById('fluentread-zotero-main-toolbar-btn');
        expect(mainTbBtn).not.toBeNull();
        expect(mainTbBtn?.getAttribute('image')).toBe('chrome://fluentread/content/icons/32.png');
        expect(zotero.ItemPaneManager.registerSection).toHaveBeenCalledOnce();
        expect(zotero.PreferencePanes.register).toHaveBeenCalledWith(expect.objectContaining({
            image: 'chrome://fluentread/content/icons/48.png',
        }));
        expect(zotero.ItemTreeManager.registerColumn).toHaveBeenCalledOnce();
        expect(zotero.FluentReadBridge).toBeDefined();

        await native.shutdown();
        expect(doc.getElementById('fluentread-zotero-main-toolbar-btn')).toBeNull();
        expect(zotero.ItemPaneManager.unregisterSection).toHaveBeenCalledWith('sec-1');
        expect(zotero.PreferencePanes.unregister).toHaveBeenCalledWith('pref-1');
        expect(zotero.ItemTreeManager.unregisterColumn).toHaveBeenCalledWith('col-1');
        expect(zotero.FluentReadBridge).toBeUndefined();
    });
});
