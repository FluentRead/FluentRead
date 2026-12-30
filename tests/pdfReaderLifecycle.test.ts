import './helpers/vueDomFixture';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createRenderer, h, markRaw, nextTick, ref} from 'vue';
import PdfReader from '@/src/features/document-translation/ui/PdfReader.vue';
import {buildPdfReadingPlan, type PdfReadingRegionEntry} from '@/src/features/document-translation/core/pdfReadingPlan';
import type {ParsedDocument, PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {createPdfReaderRenderPort, PDF_READER_MAX_CANVAS_EDGE, PDF_READER_MAX_PAGE_PIXELS, PDF_READER_MAX_RESIDENT_PAGES, pdfReaderCanvasSize, pdfReaderDisplayRect, pdfReaderPageKey, pdfReaderPageWindow, PdfReaderScheduler, type PdfReaderPageState, type PdfReaderRenderedPage, type PdfReaderSettings} from '@/src/features/document-translation/ui/pdfReader';
import {acquirePdfDocument, releasePdfDocument, rasterizePdfReadingPages, sampledBackgroundRgb, sampledForegroundColor, sampledPdfBlockColors} from '@/src/features/document-translation/ui/pdfPreview';
import {DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, normalizeInformationHighlightPreferences} from '@/src/core/config/informationHighlight';
import {INFORMATION_HIGHLIGHT_NAME} from '@/src/features/information-highlight/public';

const ports = vi.hoisted(() => ({getDocument: vi.fn(), textLayers: [] as any[], textPending: undefined as any, hypothesisClient: vi.fn()}));
vi.mock('@/src/features/hypothesis/public', async original => ({...await original<typeof import('@/src/features/hypothesis/public')>(), createHypothesisClient: ports.hypothesisClient}));
vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({t: (key: string, params?: {page?: number}) => params?.page ? `${key}:${params.page}` : key})}));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({GlobalWorkerOptions: {}, getDocument: ports.getDocument, TextLayer: class {
    container: HTMLElement;
    viewport: any;
    textContentSource: any;
    textContentItemsStr = ['Original PDF words'];
    cancel = vi.fn();
    constructor(options: any) {this.container = options.container; this.viewport = options.viewport; this.textContentSource = options.textContentSource; ports.textLayers.push(this);}
    render() {const span = this.container.ownerDocument.createElement('span'); span.textContent = 'Original PDF words'; this.container.append(span); return ports.textPending?.promise ?? Promise.resolve();}
}}));

const deferred = <T,>() => {let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => {resolve = yes; reject = no;}); return {promise, resolve, reject};};
const pageModel = (pageNumber: number, width = 612, height = 792): PdfDocumentPage => ({pageNumber, width, height, segmentIndexes: [pageNumber - 1], blocks: [{segmentIndex: pageNumber - 1, x: 50, y: 70, width: 200, height: 40, fontSize: 12, lineHeight: 14, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}]});
const documentModel = (pages = 1): ParsedDocument => ({fileName: 'fixture.pdf', format: 'pdf', label: 'PDF', parts: [], segments: Array.from({length: pages}, (_, index) => ({id: index, source: `Source ${index + 1}`})), binary: {kind: 'pdf', bytes: new TextEncoder().encode(`%PDF-reader-${Math.random()}`), pages: Array.from({length: pages}, (_, index) => pageModel(index + 1))}});
const output = (): PdfReaderRenderedPage => ({dispose: vi.fn()});
const settings = (key = 'source', scale = 1, mode: PdfReaderSettings['mode'] = 'source'): PdfReaderSettings => ({key, scale, mode});
const settle = async () => {for (let index = 0; index < 8; index += 1) await Promise.resolve();};
let win: EventTarget & {location: {origin: string}; devicePixelRatio: number};
let pdfPage: any;
let destroy: ReturnType<typeof vi.fn>;
let canvases: any[];
let models: ParsedDocument[];
let selection: any;
let frames: Map<number, FrameRequestCallback>;
let resizeCallback: ResizeObserverCallback | undefined;
let disconnect: ReturnType<typeof vi.fn>;
let mountedApp: any;
let storage: Map<string, string>;

beforeEach(() => {
    ports.hypothesisClient.mockReset(); ports.getDocument.mockReset(); ports.textLayers = []; ports.textPending = undefined;
    models = []; canvases = []; selection = undefined; frames = new Map(); resizeCallback = undefined; mountedApp = undefined;
    const {document} = parseHTML('<html><body></body></html>');
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const element = markRaw(createElement(tag));
        if (tag === 'dialog') {
            Object.defineProperty(element, 'open', {
                configurable: true,
                get: () => element.hasAttribute('open'),
            });
            Object.assign(element, {
                showModal: vi.fn(() => element.setAttribute('open', '')),
                close: vi.fn(() => {element.removeAttribute('open'); element.dispatchEvent(new document.defaultView!.Event('close'));}),
            });
        }
        if (tag !== 'canvas') return element;
        const context: any = {drawImage: vi.fn(), fillRect: vi.fn(), measureText: vi.fn((value: string) => ({width: value.length * 8})), fillText: vi.fn(), save: vi.fn(), restore: vi.fn(), translate: vi.fn(), rotate: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({data: new Uint8ClampedArray(width * height * 4).fill(255)}))};
        context.canvas = element;
        Object.assign(element, {width: 0, height: 0, getContext: vi.fn(() => context), toBlob: vi.fn()});
        canvases.push(element); return element;
    });
    let nextFrame = 1;
    win = Object.assign(new EventTarget(), {location: {origin: 'chrome-extension://fixture', hash: ''}, devicePixelRatio: 3, getSelection: () => selection, requestAnimationFrame: (callback: FrameRequestCallback) => {const id = nextFrame++; frames.set(id, callback); return id;}, cancelAnimationFrame: (id: number) => {frames.delete(id);}});
    disconnect = vi.fn();
    // 译文样式保存在本机；每个用例使用独立的内存存储。
    storage = new Map(); vi.stubGlobal('localStorage', {getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => {storage.set(key, value);}});
    vi.stubGlobal('ResizeObserver', class {constructor(callback: ResizeObserverCallback) {resizeCallback = callback;} observe = vi.fn(); unobserve = vi.fn(); disconnect = disconnect;});
    vi.stubGlobal('document', document); vi.stubGlobal('window', win);
    vi.stubGlobal('Document', document.defaultView!.Document);
    vi.stubGlobal('ShadowRoot', document.defaultView!.ShadowRoot);
    pdfPage = {getViewport: vi.fn(({scale}: {scale: number}) => ({width: 612 * scale, height: 792 * scale, scale, userUnit: 1, transform: [scale, 0, 0, -scale, 0, 792 * scale]})), cleanup: vi.fn(), streamTextContent: vi.fn(() => ({fixture: 'text stream'})), render: vi.fn(() => ({promise: Promise.resolve(), cancel: vi.fn()}))};
    destroy = vi.fn(async () => {});
    ports.getDocument.mockImplementation(() => ({promise: Promise.resolve({getPage: vi.fn(async () => pdfPage)}), destroy}));
});
afterEach(async () => {mountedApp?.unmount(); ports.textPending?.resolve(); win.dispatchEvent(new Event('pagehide')); models.forEach(model => {if (model.binary?.kind === 'pdf') releasePdfDocument(model.binary.bytes);}); await vi.dynamicImportSettled(); vi.restoreAllMocks(); vi.unstubAllGlobals();});
const model = (count = 1) => {const value = documentModel(count); models.push(value); return value;};

// 公开论文2608.25512v1.pdf SHA390775dbc9debdcf2ed1b076eed013387ca057630be3cb594617b2b742e48cf0的实际源块与V22真实译文。
// 这里只保留裁剪契约需要的source18/39控制字形几何；Canvas/PDF.js为受控端口，不代表实际画面或译文质量通过。
function actualControlModel(sourcePage: 18 | 39): {document: ParsedDocument; page: PdfDocumentPage; translations: string[]} {
    const inputs = sourcePage === 18 ? [
        {id: 244, source: '\u0095activating if 𝜎 ⊭ 𝑑 ∧ 𝜎′ ⊧ 𝑑', target: '如果𝜎 ⊭ 𝑑 ∧ 𝜎′ ⊧ 𝑑，则禁用激活', x: 263.09653, y: 441.63040000000007, width: 148.57097000000005, height: 12.841399999999965},
        {id: 245, source: 'notify𝑑(𝜎, 𝜎) ≔ \u0094deactivating if 𝜎 ⊧ 𝑑 ∧ 𝜎 ⊭ 𝑑 \u0093neutral', target: '若 𝜎 ⊧ 𝑑 ∧ 𝜎 ⊭ 𝑑 为中性，则 notify𝑑(𝜎, 𝜎) ≔ 停用', x: 183.34407, y: 456.62780000000004, width: 228.32343000000003, height: 24.156000000000006},
    ] : [{id: 502, source: '\u0093idΓ', target: '\u0093idΓ', x: 184.05846, y: 659.8628000000001, width: 24.532190000000014, height: 14.62009999999998}];
    const doc = model();
    const segments = Array.from({length: inputs.at(-1)!.id + 1}, (_, id) => ({id, source: ''}));
    const translations = Array(segments.length).fill('');
    for (const input of inputs) {segments[input.id] = {id: input.id, source: input.source}; translations[input.id] = input.target;}
    doc.segments = segments;
    const page = {...pageModel(sourcePage, 595.2756, 841.8898), segmentIndexes: inputs.map(input => input.id),
        blocks: inputs.map(input => ({...pageModel(1).blocks[0], segmentIndex: input.id, kind: 'text' as const, x: input.x, y: input.y, width: input.width, height: input.height}))};
    if (doc.binary?.kind === 'pdf') doc.binary.pages = [page];
    return {document: doc, page, translations};
}

describe('PDF reader visible page scheduling and memory bounds', () => {
    it('keys injected readable crop identity and geometry without target metadata or image insertion order', () => {
        const page = pageModel(1);
        const regions: PdfReadingRegionEntry[] = [{kind: 'region', id: 'a', pageNumber: 1, role: 'formula', sourceRect: {x: 10, y: 20, width: 30, height: 40}, segmentIndexes: [-1]},
            {kind: 'region', id: 'b', pageNumber: 1, role: 'figure', sourceRect: {x: 100, y: 200, width: 300, height: 40}, segmentIndexes: [0]}];
        const keyed = (entries: readonly PdfReadingRegionEntry[]) => pdfReaderPageKey(page, 1, 'bilingual', 'readable', entries);
        expect(keyed(regions)).toBe(keyed([...regions].reverse()));
        expect(keyed(regions)).toBe(keyed(regions.map(entry => ({...entry, role: 'table', segmentIndexes: [99], pageNumber: 2}))));
        expect(keyed(regions)).not.toBe(keyed([{...regions[0], id: 'changed'}, regions[1]]));
        expect(keyed(regions)).not.toBe(keyed([{...regions[0], sourceRect: {...regions[0].sourceRect, width: 31}}, regions[1]]));
        expect(keyed([])).not.toBe(pdfReaderPageKey(page, 1, 'bilingual', 'readable'));
        expect(pdfReaderPageKey(page, 1, 'bilingual', 'layout', regions)).toBe('layout');
    });
    it('keys readable source work by scale, mode, blocks and preserved regions only, and maps all preserved-region rotations', () => {
        const page = pageModel(1);
        const key1 = pdfReaderPageKey(page, 1, 'bilingual', 'readable');
        expect(key1).toBe(pdfReaderPageKey(page, 1, 'bilingual', 'readable'));
        expect(key1).toBe(pdfReaderPageKey(pageModel(1), 1, 'bilingual', 'readable'));
        expect(pdfReaderPageKey(page, 1.5, 'bilingual', 'readable')).not.toBe(key1);
        expect(pdfReaderPageKey(page, 1, 'translated', 'readable')).not.toBe(key1);
        expect(pdfReaderPageKey(pageModel(2), 1, 'bilingual', 'readable')).not.toBe(key1);
        const withPreserveFlag = {...page, blocks: [{...page.blocks[0], kind: 'heading' as const, preserveSource: true}]};
        expect(pdfReaderPageKey(withPreserveFlag, 1, 'bilingual', 'readable')).not.toBe(key1);
        const withPreserved = {...page, preservedRegions: [{id: 'graph', kind: 'figure' as const, x: 1, y: 2, width: 3, height: 4}]};
        const preservedKey = pdfReaderPageKey(withPreserved, 1, 'bilingual', 'readable');
        expect(preservedKey).toBe(pdfReaderPageKey(withPreserved, 1, 'bilingual', 'readable'));
        expect(preservedKey).not.toBe(key1);
        expect(pdfReaderPageKey(page, 1, 'bilingual', 'readable')).not.toBe(pdfReaderPageKey(page, 1, 'bilingual', 'layout'));
        const rect = {x: 10, y: 20, width: 30, height: 40};
        expect(pdfReaderDisplayRect(rect, page)).toBe(rect);
        expect(pdfReaderDisplayRect(rect, {...page, rotation: 90})).toEqual({x: 552, y: 10, width: 40, height: 30});
        expect(pdfReaderDisplayRect(rect, {...page, rotation: 180})).toEqual({x: 572, y: 732, width: 30, height: 40});
        expect(pdfReaderDisplayRect(rect, {...page, rotation: 270})).toEqual({x: 20, y: 752, width: 40, height: 30});
    });
    it('prioritizes visible pages and caps nearby work in first, middle, and last positions', () => {
        expect(pdfReaderPageWindow(120, 50, [49, 50, 51])).toEqual([50, 49, 51, 52, 48]);
        expect(pdfReaderPageWindow(120, 0)).toEqual([0, 1, 2, 3, 4]);
        expect(pdfReaderPageWindow(120, 119)).toEqual([119, 118, 117, 116, 115]);
        expect(pdfReaderPageWindow(0, 0)).toEqual([]);
        expect(pdfReaderPageWindow(2, 100, [-1, 100, 0, 0])).toEqual([0, 1]);
        expect(pdfReaderPageWindow(120, 50, [40, 41, 42, 43, 44, 45, 46])).toHaveLength(PDF_READER_MAX_RESIDENT_PAGES);
    });

    it('bounds pixels and edges for high DPI, bilingual, poster, and extremely long pages', () => {
        for (const [width, height, ratio, count] of [[612, 792, 3, 1], [918, 1188, 4, 2], [50000, 50000, 2, 2], [20, 2000000, 2, 1], [NaN, Infinity, NaN, 1]]) {
            const size = pdfReaderCanvasSize(width, height, ratio, count);
            expect(size.width).toBeGreaterThan(0); expect(size.height).toBeGreaterThan(0);
            expect(size.width).toBeLessThanOrEqual(PDF_READER_MAX_CANVAS_EDGE);
            expect(size.height).toBeLessThanOrEqual(PDF_READER_MAX_CANVAS_EDGE);
            expect(size.width * size.height * count).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS);
        }
        for (const [width, height, budget] of [[1000000, 1, 1], [1, 1000000, 1], [612, 792, 19], [612, 792, 2500000 - 15000]]) {
            const size = pdfReaderCanvasSize(width, height, 2, 1, budget);
            expect(size.width * size.height).toBeLessThanOrEqual(budget);
        }
        expect(() => pdfReaderCanvasSize(600, 800, 2, 1, 0)).toThrow('像素预算不足');
        expect(() => pdfReaderCanvasSize(600, 800, 2, 1, NaN)).toThrow('像素预算不足');
    });

    it('decouples original-layout page keys from mode so source, bilingual and translated toggles reuse rendered source canvases and text layers', async () => {
        const first = pageModel(1); const second = pageModel(2);
        expect(pdfReaderPageKey(first, 1, 'bilingual')).toBe('layout');
        expect(pdfReaderPageKey(first, 1, 'bilingual', 'layout')).toBe('layout');
        expect(pdfReaderPageKey(second, 1, 'bilingual', 'layout')).toBe('layout');
        expect(pdfReaderPageKey({...first, blocks: []}, 1, 'bilingual', 'layout')).toBe('layout');
        expect(pdfReaderPageKey(first, 1.5, 'bilingual', 'layout')).toBe('layout');
        expect(pdfReaderPageKey(first, 1, 'translated', 'layout')).toBe('layout');
        expect(pdfReaderPageKey(first, 1, 'source', 'layout')).toBe('layout');
        // 译文在阅读器外部流式变化；调度器每次拿到的页面键相同，已就绪的页不得重绘或释放。
        const outputs: PdfReaderRenderedPage[] = [];
        const render = vi.fn(async () => {const value = output(); outputs.push(value); return value;});
        const scheduler = new PdfReaderScheduler([first, second], {render, dispose: vi.fn()}, () => undefined);
        const keyed = (scale: number, mode: PdfReaderSettings['mode']) => (index: number): PdfReaderSettings => ({scale, mode, presentation: 'layout', key: pdfReaderPageKey([first, second][index], scale, mode, 'layout')});
        scheduler.update([0, 1], keyed(1, 'bilingual')); await settle(); expect(render).toHaveBeenCalledTimes(2);
        scheduler.update([0, 1], keyed(1, 'bilingual')); scheduler.update([1, 0], keyed(1, 'bilingual')); await settle();
        expect(render).toHaveBeenCalledTimes(2); expect(outputs.every(value => vi.mocked(value.dispose).mock.calls.length === 0)).toBe(true);
        // 模拟输出没有画布时切换模式仍安全淘汰重绘。
        scheduler.update([0, 1], keyed(1, 'translated')); await settle();
        expect(render).toHaveBeenCalledTimes(4); expect(outputs[0].dispose).toHaveBeenCalledOnce(); expect(outputs[1].dispose).toHaveBeenCalledOnce();
        // 端口只返回页面文字时没有可补绘的画布，即使页面进入视口也复用结果。
        scheduler.update([0, 1], index => ({...keyed(1.25, 'translated')(index), refine: true})); await settle(); expect(render).toHaveBeenCalledTimes(4);
        scheduler.dispose();

        // 真实渲染端口在 source <-> bilingual <-> translated 间切换时复用已就绪原页画布与文字层，并在回到 source 时释放译文画布。
        const doc = model(2);
        const port = createPdfReaderRenderPort(doc);
        const states = new Map<number, PdfReaderPageState | undefined>();
        const docPages = doc.binary?.kind === 'pdf' ? doc.binary.pages : [];
        const realScheduler = new PdfReaderScheduler(docPages, port, (page, state) => states.set(page, state));
        const liveKeyed = (mode: PdfReaderSettings['mode']) => (): PdfReaderSettings => ({scale: 1, mode, presentation: 'layout', key: pdfReaderPageKey(first, 1, mode, 'layout')});
        realScheduler.update([0], liveKeyed('source'));
        await vi.waitFor(() => expect(states.get(1)?.status).toBe('ready'));
        const initialRenders = pdfPage.render.mock.calls.length;
        const readySource = states.get(1)!;
        expect(readySource.status).toBe('ready');
        const originalSourceCanvas = readySource.status === 'ready' ? readySource.output.sourceCanvas : undefined;
        const originalSourceText = readySource.status === 'ready' ? readySource.output.sourceText : undefined;
        expect(originalSourceCanvas).toBeTruthy(); expect(originalSourceText).toBeTruthy();

        // source -> bilingual: 仅复制原页像素为译文画布，不重新调用 PDF.js render。
        realScheduler.update([0], liveKeyed('bilingual')); await settle();
        expect(pdfPage.render).toHaveBeenCalledTimes(initialRenders);
        const afterBilingual = states.get(1)!;
        expect(afterBilingual.status).toBe('ready');
        if (afterBilingual.status === 'ready') {
            expect(afterBilingual.output.sourceCanvas).toBe(originalSourceCanvas);
            expect(afterBilingual.output.sourceText).toBe(originalSourceText);
            expect(afterBilingual.output.translatedCanvas).toBeTruthy();
            expect(afterBilingual.output.translatedCanvas).not.toBe(originalSourceCanvas);
        }

        // bilingual -> translated -> bilingual: 复用已有画布，零重绘。
        realScheduler.update([0], liveKeyed('translated')); await settle();
        expect(pdfPage.render).toHaveBeenCalledTimes(initialRenders);
        realScheduler.update([0], liveKeyed('bilingual')); await settle();
        expect(pdfPage.render).toHaveBeenCalledTimes(initialRenders);

        // bilingual -> source: 释放译文画布以满足 sourceOnly 限制，保留原页画布与文字层。
        const translatedRef = afterBilingual.status === 'ready' ? afterBilingual.output.translatedCanvas! : undefined;
        realScheduler.update([0], liveKeyed('source')); await settle();
        expect(pdfPage.render).toHaveBeenCalledTimes(initialRenders);
        expect(translatedRef).toMatchObject({width: 0, height: 0});
        const backToSource = states.get(1)!;
        if (backToSource.status === 'ready') {
            expect(backToSource.output.sourceCanvas).toBe(originalSourceCanvas);
            expect(backToSource.output.sourceText).toBe(originalSourceText);
            expect(backToSource.output.translatedCanvas).toBeUndefined();
        }
        // source -> translated: 直接复制原页画布。
        realScheduler.update([0], liveKeyed('translated')); await settle();
        expect(pdfPage.render).toHaveBeenCalledTimes(initialRenders);
        realScheduler.dispose();
    });

    it('handles mode adaptation edge cases (loading eviction, missing sourceText, oversized canvas, clone failure, active refine abort) and recovers from pixel-budget starvation', async () => {
        // 1. 仍在加载或仅译文模式（无 sourceText）切换模式时淘汰重绘；在途清晰度补绘切换模式时中止。
        const pages = Array.from({length: 5}, (_, index) => pageModel(index + 1, 1000, 2000));
        const pendingFirst = deferred<PdfReaderRenderedPage>();
        const refinePending = deferred<PdfReaderRenderedPage>();
        let refineSignal: AbortSignal | undefined;
        const makeCanvas = (width: number, height: number) => {
            const canvas = document.createElement('canvas');
            canvas.width = width; canvas.height = height;
            return canvas;
        };
        const render = vi.fn(async (_page: PdfDocumentPage, modeSettings: PdfReaderSettings, signal: AbortSignal, refresh?: {pixelBudget: number}) => {
            if (refresh) {refineSignal = signal; return refinePending.promise;}
            if (render.mock.calls.length === 1) return pendingFirst.promise;
            return {
                sourceCanvas: modeSettings.mode === 'translated' ? undefined : makeCanvas(100, 100),
                sourceText: modeSettings.mode === 'translated' ? undefined : {element: document.createElement('div'), dispose: vi.fn()},
                translatedCanvas: modeSettings.mode === 'source' ? undefined : makeCanvas(100, 100),
                dispose: vi.fn(),
            };
        });
        const scheduler = new PdfReaderScheduler(pages, {render, dispose: vi.fn()}, () => undefined);
        scheduler.update([0], () => ({scale: 1, mode: 'source', presentation: 'layout', key: 'layout'}));
        // 加载中切换模式 -> 淘汰重绘
        scheduler.update([0], () => ({scale: 1, mode: 'translated', presentation: 'layout', key: 'layout'}));
        pendingFirst.resolve(output());
        await settle();
        // translated（无 sourceCanvas/sourceText）-> source 与 -> bilingual 均需淘汰重绘
        scheduler.update([0], () => ({scale: 1, mode: 'source', presentation: 'layout', key: 'layout'}));
        await settle();
        scheduler.update([0], () => ({scale: 1, mode: 'translated', presentation: 'layout', key: 'layout'}));
        await settle();
        scheduler.update([0], () => ({scale: 1, mode: 'bilingual', presentation: 'layout', key: 'layout'}));
        await settle();
        // 触发清晰度补绘后立即切回 source -> 中止补绘并复用原页画布
        scheduler.update([0], () => ({scale: 2, mode: 'bilingual', presentation: 'layout', refine: true, key: 'layout'}));
        expect(refineSignal?.aborted).toBe(false);
        scheduler.update([0], () => ({scale: 2, mode: 'source', presentation: 'layout', key: 'layout'}));
        expect(refineSignal?.aborted).toBe(true);
        refinePending.reject(new Error('aborted'));
        await settle();

        // sourceCanvas 复制初始化失败时回退到重绘
        const create = vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(tag => {
            const el = create(tag);
            if (tag === 'canvas') Object.assign(el, {getContext: () => null});
            return el;
        });
        const callsBeforeFail = render.mock.calls.length;
        scheduler.update([0], () => ({scale: 1, mode: 'bilingual', presentation: 'layout', key: 'layout'}));
        await settle();
        expect(render.mock.calls.length).toBeGreaterThan(callsBeforeFail);
        // 已有 sourceCanvas/sourceText 但无 translatedCanvas 的模拟输出切回 source 时安全跳过释放分支。
        const noTranslatedPort = {
            render: vi.fn(async () => ({sourceCanvas: makeCanvas(100, 100), sourceText: {element: document.createElement('div'), dispose: vi.fn()}, dispose: vi.fn()})),
            dispose: vi.fn(),
        };
        const noTransScheduler = new PdfReaderScheduler([pages[0]], noTranslatedPort, () => undefined);
        noTransScheduler.update([0], () => ({scale: 1, mode: 'bilingual', presentation: 'layout', key: 'layout'}));
        await settle();
        noTransScheduler.update([0], () => ({scale: 1, mode: 'source', presentation: 'layout', key: 'layout'}));
        expect(noTranslatedPort.render).toHaveBeenCalledOnce();
        noTransScheduler.dispose();
        scheduler.dispose();

        // 2. 像素预算紧张/饥饿恢复：未渲染页面优先于补绘，且在 budget < 8M 或零预算时淘汰低优先级非可见预取页。
        const heavyPages = Array.from({length: 6}, (_, index) => pageModel(index + 1, 1000, 2000));
        const heavyOutputs = heavyPages.map((_, index) => ({...output(), sourceCanvas: {width: index === 0 ? 1500 : 2000, height: index === 0 ? 3000 : 4000} as HTMLCanvasElement}));
        const heavyPending = deferred<PdfReaderRenderedPage>();
        let abortedRefine: AbortSignal | undefined;
        const budgets: Array<number | undefined> = [];
        const heavyRender = vi.fn(async (page: PdfDocumentPage, _s: PdfReaderSettings, signal: AbortSignal, refresh?: {pixelBudget: number}) => {
            budgets.push(refresh?.pixelBudget);
            if (refresh && page.pageNumber === 1) {abortedRefine = signal; return heavyPending.promise;}
            return heavyOutputs[page.pageNumber - 1];
        });
        const heavyStates = new Map<number, PdfReaderPageState | undefined>();
        const starveScheduler = new PdfReaderScheduler(heavyPages, {render: heavyRender, dispose: vi.fn()}, (p, st) => heavyStates.set(p, st));
        // 先渲染 4 页（4.5M + 8M + 8M + 8M = 28.5M），然后触发第 1 页 refine（预留 8M -> 剩余 3.5M < 8M）
        starveScheduler.update([0, 1, 2, 3], () => settings('layout', 1, 'source'));
        await settle(); await settle();
        starveScheduler.update([0, 1, 2, 3], idx => ({...settings('layout', 2, 'source'), refine: idx === 0}));
        expect(abortedRefine?.aborted).toBe(false);
        // 第 5 页（index 4）进入视口：中止低优先级 refine 并以可用预算 3.5M 立即开始渲染（不再饿死空白）！
        starveScheduler.update([4, 0, 1, 2, 3], idx => ({...settings('layout', 2, 'source'), refine: idx === 4}));
        expect(abortedRefine?.aborted).toBe(true);
        expect(budgets.at(-1)).toBe(3_500_000);
        heavyPending.reject(new Error('cancelled'));
        await settle();
        expect(heavyStates.get(5)?.status).toBe('ready');

        // 全部 5 页满载 40M 且无可用预算时，新可见页淘汰非可见预取页以腾出像素；若所有低优先级页都标记可见则等待不超限。
        heavyOutputs[3].sourceCanvas.height = 4000;
        heavyOutputs[4].sourceCanvas.height = 4000;
        // 5 页合计 40M，尝试渲染第 6 页（index 5）且将前 4 页标为可见（无预取可淘汰）时先跳过；随后允许淘汰末尾非可见预取页并成功渲染第 6 页。
        const fullScheduler = new PdfReaderScheduler(heavyPages, {render: vi.fn(async () => ({...output(), sourceCanvas: {width: 2000, height: 4000} as HTMLCanvasElement})), dispose: vi.fn()}, (p, st) => heavyStates.set(p, st));
        // 先填满 4 页各 8M + 1 页（index 4）8M = 40M
        fullScheduler.update([0, 1, 2, 3, 4], () => settings('layout', 1, 'source'));
        await settle(); await settle(); await settle();
        // 把 index 5 加入窗口（与 [0,1,2,3] 同在 5 页内，先移除 index 4 会释放 8M，改用 5 页满载后模拟 10M 单页超额以覆盖零预算淘汰路径）
        const tinyOutputs = heavyPages.map(() => ({...output(), sourceCanvas: {width: 4000, height: 2500} as HTMLCanvasElement})); // 10M each -> 4 pages = 40M!
        const evictStates = new Map<number, PdfReaderPageState | undefined>();
        const evictScheduler = new PdfReaderScheduler(heavyPages, {render: vi.fn(async p => tinyOutputs[p.pageNumber - 1]), dispose: vi.fn()}, (p, st) => evictStates.set(p, st));
        evictScheduler.update([0, 1, 2, 3], () => settings('layout', 1, 'source'));
        await settle(); await settle();
        // 4 页已占 40M（budget = 0）。若全部标记 refine: true 则无法淘汰，新页暂不启动。
        evictScheduler.update([4, 0, 1, 2, 3], () => ({...settings('layout', 1, 'bilingual'), refine: true}));
        await settle();
        // 注意：mode 从 source 变 bilingual 无法复用 mock canvas，改用同 mode 'source' 测零预算：
        const zeroOutputs = heavyPages.map(() => ({...output(), sourceCanvas: {width: 4000, height: 2500} as HTMLCanvasElement}));
        const zeroStates = new Map<number, PdfReaderPageState | undefined>();
        const zeroScheduler = new PdfReaderScheduler(heavyPages, {render: vi.fn(async p => zeroOutputs[p.pageNumber - 1]), dispose: vi.fn()}, (p, st) => zeroStates.set(p, st));
        zeroScheduler.update([0, 1, 2, 3], () => settings('layout', 1, 'source'));
        await settle(); await settle();
        // 全部 refine: true -> 不可淘汰，第 5 页跳过（覆盖 budget < minBudget 分支）
        zeroScheduler.update([4, 0, 1, 2, 3], () => ({...settings('layout', 1, 'source'), refine: true}));
        expect(zeroStates.get(5)).toBeUndefined();
        // 仅第 5 页为可见（refine: true），其余为非可见预取 -> 淘汰最远预取页 index 3，第 5 页立即开始渲染！
        zeroScheduler.update([4, 0, 1, 2, 3], idx => ({...settings('layout', 1, 'source'), refine: idx === 4}));
        await settle();
        expect(zeroStates.get(4)).toBeUndefined();
        expect(zeroStates.get(5)?.status).toBe('ready');
        // 覆盖 readable 模式的 minPixelsFor 分支（有无 regionEntries）
        const readableScheduler = new PdfReaderScheduler([heavyPages[0]], {render: vi.fn(async () => output()), dispose: vi.fn()}, () => undefined);
        readableScheduler.update([0], () => ({scale: 1, mode: 'bilingual', presentation: 'readable', key: 'r1'}));
        await settle();
        readableScheduler.update([0], () => ({scale: 1, mode: 'bilingual', presentation: 'readable', regionEntries: [], key: 'r2'}));
        await settle();
        readableScheduler.dispose(); zeroScheduler.dispose(); evictScheduler.dispose(); fullScheduler.dispose(); starveScheduler.dispose();
    });

    it('preempts obsolete work on a far jump, releases stale late output, and keeps two renders concurrent', async () => {
        const jobs: Array<{page: number; pending: ReturnType<typeof deferred<PdfReaderRenderedPage>>; signal: AbortSignal}> = [];
        const port = {dispose: vi.fn(), render: vi.fn((page: PdfDocumentPage, _options: unknown, signal: AbortSignal) => {const pending = deferred<PdfReaderRenderedPage>(); jobs.push({page: page.pageNumber, pending, signal}); return pending.promise;})};
        const changes = new Map<number, PdfReaderPageState>();
        const scheduler = new PdfReaderScheduler(Array.from({length: 120}, (_, index) => pageModel(index + 1)), port, (page, state) => {if (state) changes.set(page, state); else changes.delete(page);});
        scheduler.update([0, 1, 2, 3, 4, 5], () => settings());
        expect(jobs.map(job => job.page)).toEqual([1, 2]);
        scheduler.update([90, 91, 89, 92, 88], () => settings());
        expect(jobs.every(job => job.signal.aborted)).toBe(true);
        const late = output(); jobs[0].pending.resolve(late); jobs[1].pending.reject(new Error('cancelled')); await settle();
        expect(late.dispose).toHaveBeenCalledOnce();
        expect(jobs.slice(2).map(job => job.page)).toEqual([91, 92]);
        expect(changes.size).toBe(2);
        const first = output(); const second = output(); jobs[2].pending.resolve(first); jobs[3].pending.resolve(second); await settle();
        expect(jobs.slice(4).map(job => job.page)).toEqual([90, 93]);
        scheduler.dispose(); scheduler.dispose();
        expect(first.dispose).toHaveBeenCalledOnce(); expect(second.dispose).toHaveBeenCalledOnce();
        expect(port.dispose).toHaveBeenCalledOnce();
        const last = output(); jobs[4].pending.resolve(last); jobs[5].pending.resolve(output()); await settle();
        expect(last.dispose).toHaveBeenCalledOnce(); expect(changes.size).toBe(0); expect(jobs).toHaveLength(6);
    });

    it('evicts old zoom output, retries individual failures, and prevents unrelated ready pages rerendering', async () => {
        const outputs: PdfReaderRenderedPage[] = [];
        const render = vi.fn(async (page: PdfDocumentPage) => {if (page.pageNumber === 1 && render.mock.calls.length === 1) throw new Error('recoverable'); const value = output(); outputs.push(value); return value;});
        const states = new Map<number, PdfReaderPageState>();
        const scheduler = new PdfReaderScheduler([pageModel(1), pageModel(2)], {render, dispose: vi.fn()}, (page, state) => {if (state) states.set(page, state); else states.delete(page);});
        scheduler.update([0, 1], index => settings(`page-${index}`)); await settle();
        expect(states.get(1)).toEqual({status: 'error', message: 'recoverable'});
        scheduler.update([0, 1], index => settings(`page-${index}`)); await settle(); expect(render).toHaveBeenCalledTimes(2);
        scheduler.retry(0); await settle(); expect(render).toHaveBeenCalledTimes(3); expect(states.get(1)?.status).toBe('ready');
        scheduler.update([0, 1], index => settings(index === 0 ? 'changed' : 'page-1')); await settle();
        expect(render).toHaveBeenCalledTimes(4); expect(outputs[1].dispose).toHaveBeenCalledOnce(); expect(outputs[0].dispose).not.toHaveBeenCalled();
        scheduler.update([0, 1], index => settings(`zoom-${index}`, 1.5)); await settle(); expect(render).toHaveBeenCalledTimes(6);
        scheduler.dispose(); scheduler.update([0], () => settings()); scheduler.retry(0); expect(render).toHaveBeenCalledTimes(6);
    });

    it('reserves live pixels for sharper rasters, retaining the preview through failure and rejecting a late swap after eviction', async () => {
        const pages = Array.from({length: 5}, (_, index) => pageModel(index + 1));
        const raster = (width: number, height: number): PdfReaderRenderedPage => ({...output(), sourceCanvas: {width, height} as HTMLCanvasElement});
        const previews = pages.map(() => raster(2000, 2750));
        const refreshes: Array<{page: number; signal: AbortSignal; budget: number; result: ReturnType<typeof deferred<PdfReaderRenderedPage>>}> = [];
        const render = vi.fn(async (page: PdfDocumentPage, _settings: PdfReaderSettings, signal: AbortSignal, refresh?: {pixelBudget: number}) => {
            if (!refresh) return previews[page.pageNumber - 1];
            const result = deferred<PdfReaderRenderedPage>();
            refreshes.push({page: page.pageNumber, signal, budget: refresh.pixelBudget, result});
            return result.promise;
        });
        const states = new Map<number, PdfReaderPageState | undefined>();
        const scheduler = new PdfReaderScheduler(pages, {render, dispose: vi.fn()}, (page, state) => states.set(page, state));
        scheduler.update([0, 1, 2, 3, 4], () => settings('source', 2)); await settle(); await settle();
        scheduler.update([0, 1, 2, 3, 4], index => ({...settings('source', 3), refine: index < 2}));
        // 27.5m 已显示 + 8m 补绘，剩余预算不足以让第二张画布更清晰。
        expect(refreshes.map(({page, budget}) => [page, budget])).toEqual([[1, PDF_READER_MAX_PAGE_PIXELS]]);
        expect(states.get(1)).toEqual({status: 'ready', output: previews[0]});
        refreshes[0].result.reject(new Error('sharpen failed')); await settle();
        expect(states.get(1)).toEqual({status: 'ready', output: previews[0], refreshError: 'sharpen failed'});
        expect(previews[0].dispose).not.toHaveBeenCalled();
        expect(refreshes.map(({page}) => page)).toEqual([1, 2]);
        const sharper = raster(2400, 3300);
        refreshes[1].result.resolve(sharper); await settle();
        expect(states.get(2)).toEqual({status: 'ready', output: sharper});
        expect(previews[1].dispose).toHaveBeenCalledOnce();
        scheduler.retry(0);
        expect(refreshes.map(({page}) => page)).toEqual([1, 2, 1]);
        scheduler.update([1, 2, 3, 4], () => settings('source', 3));
        expect(refreshes[2].signal.aborted).toBe(true);
        expect(previews[0].dispose).toHaveBeenCalledOnce();
        const stale = raster(2400, 3300);
        refreshes[2].result.resolve(stale); await settle();
        expect(stale.dispose).toHaveBeenCalledOnce();
        expect(states.get(1)).toBeUndefined();
        scheduler.dispose();
    });

    it('does not allocate a second raster when resident pages fill the pixel budget', async () => {
        const pages = Array.from({length: 5}, (_, index) => pageModel(index + 1, 1000, 2000));
        const rendered = pages.map(() => ({...output(), sourceCanvas: {width: 2000, height: 4000} as HTMLCanvasElement}));
        const render = vi.fn(async (page: PdfDocumentPage) => rendered[page.pageNumber - 1]);
        const scheduler = new PdfReaderScheduler(pages, {render, dispose: vi.fn()}, vi.fn());
        scheduler.update([0, 1, 2, 3, 4], () => settings()); await settle(); await settle();
        scheduler.update([0, 1, 2, 3, 4], () => ({...settings('source', 2), refine: true})); await settle();
        expect(render).toHaveBeenCalledTimes(5);
        expect(rendered.every(page => vi.mocked(page.dispose).mock.calls.length === 0)).toBe(true);
        scheduler.dispose();
    });
});

describe('PDF reader actual PDF.js resource adapter', () => {
    it.each([90, 180, 270])('preserves the %i degree page viewport in the source Canvas and official TextLayer', async rotation => {
        pdfPage.getViewport.mockImplementation(({scale}: {scale: number}) => ({width: (rotation === 180 ? 612 : 792) * scale, height: (rotation === 180 ? 792 : 612) * scale, scale, rotation}));
        const reader = createPdfReaderRenderPort(model());
        const page = pageModel(1, rotation === 180 ? 612 : 792, rotation === 180 ? 792 : 612);
        const result = await reader.render(page, settings('rotated', 1.25), new AbortController().signal);
        expect(pdfPage.render.mock.calls[0][0].viewport.rotation).toBe(rotation);
        expect(pdfPage.render.mock.calls[0][0].viewport.scale).toBe(1.25);
        expect(ports.textLayers[0].viewport).toMatchObject({rotation, scale: 1});
        expect(result.sourceCanvas?.style.width).toBe(`${ports.textLayers[0].viewport.width}px`);
        expect(result.sourceCanvas?.style.height).toBe(`${ports.textLayers[0].viewport.height}px`);
        result.dispose(); reader.dispose();
    });

    it('renders a direct source Canvas with the official streamed TextLayer and never encodes PNG', async () => {
        const doc = model(); const reader = createPdfReaderRenderPort(doc);
        const result = await reader.render(pageModel(1), settings(), new AbortController().signal);
        expect(result.sourceText?.element.textContent).toBe('Original PDF words');
        expect(result.sourceText?.element.getAttribute('data-fluentread-pdf-text')).toBe('');
        expect(result.sourceText?.element.style.getPropertyValue('--total-scale-factor')).toBe('1');
        expect(ports.textLayers[0].textContentSource).toEqual({fixture: 'text stream'});
        expect(ports.textLayers[0].container.lang).toBe('und');
        expect(ports.textLayers[0].viewport.scale).toBe(1);
        expect(pdfPage.render.mock.calls[0][0].transform).toEqual([2, 0, 0, 2, 0, 0]);
        expect(canvases[0].toBlob).not.toHaveBeenCalled();
        expect(pdfPage.cleanup).toHaveBeenCalledOnce();
        result.dispose(); result.dispose(); reader.dispose(); reader.dispose();
        expect(canvases[0]).toMatchObject({width: 0, height: 0}); expect(ports.textLayers[0].cancel).toHaveBeenCalledOnce(); expect(destroy).toHaveBeenCalledOnce();
        await expect(reader.render(pageModel(1), settings(), new AbortController().signal)).rejects.toMatchObject({name: 'AbortError'});
    });

    it('shares a file lease across page cancellation and preserves a second active reader', async () => {
        const doc = model(); const other = acquirePdfDocument(doc.binary!.bytes);
        const reader = createPdfReaderRenderPort(doc); const pending = deferred<void>();
        pdfPage.render.mockImplementationOnce(() => ({promise: pending.promise, cancel: vi.fn()}));
        const controller = new AbortController(); const work = reader.render(pageModel(1), settings(), controller.signal); void work.catch(() => undefined);
        await vi.waitFor(() => expect(canvases).toHaveLength(1)); controller.abort(new Error('page changed'));
        await expect(work).rejects.toThrow('page changed');
        expect(canvases[0]).toMatchObject({width: 0, height: 0}); expect(destroy).not.toHaveBeenCalled();
        expect(ports.textLayers[0].cancel).toHaveBeenCalledOnce(); pending.resolve();
        const result = await reader.render(pageModel(1), settings(), new AbortController().signal); result.dispose();
        expect(ports.getDocument).toHaveBeenCalledOnce(); reader.dispose(); expect(destroy).not.toHaveBeenCalled(); other.release(); expect(destroy).toHaveBeenCalledOnce();
    });

    it('keeps the new document lease when an abandoned load rejects late', async () => {
        const doc = model(); const reader = createPdfReaderRenderPort(doc);
        const abandoned = deferred<any>();
        ports.getDocument.mockReturnValueOnce({promise: abandoned.promise, destroy});
        const pending = reader.render(pageModel(1), settings(), new AbortController().signal);
        const rejection = expect(pending).rejects.toThrow('source replaced');
        await vi.waitFor(() => expect(ports.getDocument).toHaveBeenCalledOnce());
        releasePdfDocument(doc.binary!.bytes, new Error('source replaced'));
        await rejection;
        const current = await reader.render(pageModel(1), settings(), new AbortController().signal);
        abandoned.reject(new Error('late loading failure')); await settle();
        const next = await reader.render(pageModel(1), settings(), new AbortController().signal);
        expect(ports.getDocument).toHaveBeenCalledTimes(2);
        current.dispose(); next.dispose(); reader.dispose();
        expect(destroy).toHaveBeenCalledTimes(2);
    });

    it('releases pending page/text work on close and cleans late pages without allocating stale pixels', async () => {
        const doc = model(); const pagePending = deferred<any>();
        const getPage = vi.fn(() => pagePending.promise);
        ports.getDocument.mockReturnValueOnce({promise: Promise.resolve({getPage}), destroy});
        const reader = createPdfReaderRenderPort(doc); const work = reader.render(pageModel(1), settings(), new AbortController().signal); void work.catch(() => undefined);
        await vi.waitFor(() => expect(getPage).toHaveBeenCalledOnce()); reader.dispose(); await expect(work).rejects.toMatchObject({name: 'AbortError'});
        const cleanup = vi.fn(); pagePending.resolve({cleanup}); await settle(); expect(cleanup).toHaveBeenCalledOnce(); expect(canvases).toHaveLength(0);
        const next = createPdfReaderRenderPort(doc); ports.textPending = deferred<void>();
        const textWork = next.render(pageModel(1), settings(), new AbortController().signal); void textWork.catch(() => undefined);
        await vi.waitFor(() => expect(ports.textLayers).toHaveLength(1)); next.dispose(); await expect(textWork).rejects.toMatchObject({name: 'AbortError'});
        expect(ports.textLayers[0].cancel).toHaveBeenCalledOnce(); expect(canvases[0]).toMatchObject({width: 0, height: 0}); ports.textPending.resolve();
    });

    it('retries failed document loads and canvas initialization, with bounded bilingual and translated canvases', async () => {
        const doc = model(); const reader = createPdfReaderRenderPort(doc);
        ports.getDocument.mockReturnValueOnce({promise: Promise.reject(new Error('loading failed')), destroy});
        await expect(reader.render(pageModel(1), settings(), new AbortController().signal)).rejects.toThrow('loading failed');
        const bilingual = await reader.render(pageModel(1), settings('bilingual', 1.5, 'bilingual'), new AbortController().signal);
        expect(canvases).toHaveLength(2); expect(bilingual.sourceCanvas).toBe(canvases[0]); expect(bilingual.translatedCanvas).toBe(canvases[1]); expect(bilingual.sourceText).toBeTruthy();
        expect(canvases[0].getContext).toHaveBeenNthCalledWith(1, '2d', {alpha: false});
        expect(canvases[1].getContext).toHaveBeenNthCalledWith(1, '2d', {alpha: false});
        expect(bilingual.sourceCanvas!.getAttribute('data-pdf-resource')).toBe('source'); expect(bilingual.translatedCanvas!.getAttribute('data-pdf-resource')).toBe('translation');
        expect(bilingual.translatedCanvas).toMatchObject({width: bilingual.sourceCanvas!.width, height: bilingual.sourceCanvas!.height});
        expect(bilingual.translatedCanvas!.style.width).toBe('612px'); expect(bilingual.translatedCanvas!.style.height).toBe('792px');
        expect((bilingual.sourceCanvas!.width * bilingual.sourceCanvas!.height) + (bilingual.translatedCanvas!.width * bilingual.translatedCanvas!.height)).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS);
        // 译文页只是原页像素的一次复制，文字由阅读器的译文层叠加，不在 Canvas 上绘制。
        const copy = bilingual.translatedCanvas!.getContext('2d')! as any;
        expect(copy.drawImage).toHaveBeenCalledOnce(); expect(copy.drawImage).toHaveBeenCalledWith(bilingual.sourceCanvas, 0, 0);
        expect(copy.fillText).not.toHaveBeenCalled(); expect(copy.fillRect).not.toHaveBeenCalled(); expect(pdfPage.render).toHaveBeenCalledOnce();
        bilingual.dispose();
        const translated = await reader.render(pageModel(1), settings('translated', 1.5, 'translated'), new AbortController().signal);
        expect(canvases).toHaveLength(3); expect(translated.translatedCanvas).toBe(canvases[2]);
        expect(canvases[2].getContext).toHaveBeenNthCalledWith(1, '2d', {alpha: false});
        expect(translated.sourceCanvas).toBeUndefined(); expect(translated.sourceText).toBeUndefined(); expect(ports.textLayers).toHaveLength(1);
        expect(translated.translatedCanvas!.getAttribute('data-pdf-resource')).toBe('translation'); expect(translated.translatedCanvas!.width).toBeGreaterThan(0);
        expect((translated.translatedCanvas!.getContext('2d') as any).drawImage).not.toHaveBeenCalled(); expect((translated.translatedCanvas!.getContext('2d') as any).fillText).not.toHaveBeenCalled();
        const source = await reader.render(pageModel(1), settings('source', 1, 'source'), new AbortController().signal);
        expect(canvases).toHaveLength(4); expect(source.sourceCanvas).toBe(canvases[3]); expect(source.sourceText).toBeTruthy(); expect(source.translatedCanvas).toBeUndefined();
        expect(canvases[3].getContext).toHaveBeenNthCalledWith(1, '2d', {alpha: false});
        expect(source.sourceCanvas!.getAttribute('data-pdf-resource')).toBe('source');
        translated.dispose(); source.dispose(); reader.dispose(); expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
        expect(() => createPdfReaderRenderPort({...doc, binary: undefined})).toThrow('PDF 文档状态无效');
    });

    it('keeps 1 bitmap for offscreen bilingual pages, samples block colors via a lazy 0.25x software canvas, and handles reclaim/promotion cleanly', async () => {
        const doc = model(1);
        const reader = createPdfReaderRenderPort(doc);
        // Offscreen bilingual page renders 1 bitmap only (no translatedCanvas)
        const offscreen = await reader.render(pageModel(1), {...settings('layout', 1, 'bilingual'), visible: false}, new AbortController().signal);
        expect(offscreen.sourceCanvas).toBeTruthy();
        expect(offscreen.translatedCanvas).toBeUndefined();
        expect(canvases).toHaveLength(1);
        // Lazy 0.25x software sampler creates 1 small willReadFrequently canvas and reuses it across calls
        const firstSample = offscreen.sampleBlockColors!(40, 80, 120, 40);
        const secondSample = offscreen.sampleBlockColors!(100, 160, 80, 30);
        expect(firstSample.background).toEqual([255, 255, 255]);
        expect(secondSample.foreground).toBe('#111827');
        expect(canvases).toHaveLength(2);
        const sampleCanvas = canvases[1];
        expect(sampleCanvas.width).toBe(Math.round(offscreen.sourceCanvas!.width * 0.25));
        expect(sampleCanvas.height).toBe(Math.round(offscreen.sourceCanvas!.height * 0.25));
        expect(sampleCanvas.getContext).toHaveBeenNthCalledWith(1, '2d', {alpha: false, willReadFrequently: true});
        // Zero-sized source returns white/dark default safely
        offscreen.sourceCanvas!.width = 0;
        expect(offscreen.sampleBlockColors!(0, 0, 10, 10)).toEqual({background: [255, 255, 255], foreground: '#111827'});
        // Null 2D context on sample canvas returns white/dark default safely
        offscreen.sourceCanvas!.width = 400;
        const origCreate = vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementationOnce(tag => {
            const el = origCreate(tag);
            if (tag === 'canvas') Object.assign(el, {getContext: () => null});
            return el;
        });
        expect(offscreen.sampleBlockColors!(0, 0, 10, 10)).toEqual({background: [255, 255, 255], foreground: '#111827'});
        offscreen.dispose();
        expect(sampleCanvas.width).toBe(0);
        reader.dispose();

        // Scheduler: offscreen bilingual retention, visibility promotion/demotion, budget/clone failure, and onReclaim skip until visible
        const pages = Array.from({length: 6}, (_, index) => pageModel(index + 1, 1000, 1000));
        const madeCanvases: HTMLCanvasElement[] = [];
        const makeCanvas = (w: number, h: number) => {
            const c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            madeCanvases.push(c);
            return c;
        };
        const states = new Map<number, PdfReaderPageState | undefined>();
        const render = vi.fn(async (_page: PdfDocumentPage, s: PdfReaderSettings) => ({
            sourceCanvas: makeCanvas(200, 200),
            sourceText: {element: document.createElement('div'), dispose: vi.fn()},
            translatedCanvas: s.mode === 'bilingual' && s.visible === false ? undefined : makeCanvas(200, 200),
            dispose: vi.fn(),
        }));
        const scheduler = new PdfReaderScheduler(pages, {render, dispose: vi.fn()}, (p, st) => states.set(p, st));
        const layoutKey = () => ({scale: 1, mode: 'bilingual' as const, presentation: 'layout' as const, key: 'layout'});
        // Visible [0], resident [0, 1]: page 1 renders offscreen with visible:false (1 bitmap)
        scheduler.update([0, 1], layoutKey, pages, 5, [0]);
        await settle(); await settle();
        expect(render.mock.calls[1][1].visible).toBe(false);
        const st2a = states.get(2);
        expect(st2a?.status === 'ready' && st2a.output.translatedCanvas).toBeUndefined();
        // Scroll to [1]: page 1 promotes to 2 bitmaps, page 0 demotes back to 1 bitmap without re-rendering
        const rendersBeforeScroll = render.mock.calls.length;
        scheduler.update([0, 1], layoutKey, pages, 5, [1]);
        expect(render).toHaveBeenCalledTimes(rendersBeforeScroll);
        const st1 = states.get(1);
        const st2b = states.get(2);
        expect(st1?.status === 'ready' && st1.output.translatedCanvas).toBeUndefined();
        expect(st2b?.status === 'ready' && st2b.output.translatedCanvas).toBeTruthy();
        // Trigger clone failure when promoting page 0 back to visible -> evicts cleanly and re-renders
        vi.mocked(document.createElement).mockImplementationOnce(tag => {
            const el = origCreate(tag);
            if (tag === 'canvas') Object.assign(el, {getContext: () => null});
            return el;
        });
        scheduler.update([0, 1], layoutKey, pages, 5, [0]);
        await settle();
        expect(render.mock.calls.length).toBeGreaterThan(rendersBeforeScroll);

        // Oversized canvas on promotion evicts cleanly
        const bigRender = vi.fn(async () => ({
            sourceCanvas: makeCanvas(3000, 2000), // 6M px -> 2x = 12M > 8M max page pixels
            sourceText: {element: document.createElement('div'), dispose: vi.fn()},
            dispose: vi.fn(),
        }));
        const bigScheduler = new PdfReaderScheduler(pages, {render: bigRender, dispose: vi.fn()}, () => undefined);
        bigScheduler.update([0, 1], layoutKey, pages, 5, [0]);
        await settle(); await settle();
        bigScheduler.update([0, 1], layoutKey, pages, 5, [1]);
        await settle();
        expect(bigRender.mock.calls.length).toBeGreaterThanOrEqual(2);
        bigScheduler.dispose();

        // Viewport-buffer reclaim transitions offscreen ready page out of ready and skips re-render until it becomes visible
        const bufferStates = new Map<number, PdfReaderPageState | undefined>();
        const bufRender = vi.fn(async () => ({
            sourceCanvas: makeCanvas(100, 100),
            dispose: vi.fn(),
        }));
        const bufScheduler = new PdfReaderScheduler(pages, {render: bufRender, dispose: vi.fn()}, (p, st) => bufferStates.set(p, st));
        const srcKey = () => ({scale: 1, mode: 'source' as const, presentation: 'layout' as const, key: 'layout'});
        bufScheduler.update([0, 4], srcKey, pages, 5, [0, 4]);
        await settle(); await settle();
        expect(bufferStates.get(5)?.status).toBe('ready');
        const callsBeforeReclaim = bufRender.mock.calls.length;
        // Now visible is only [0] while resident still contains [0, 4]; page 4 is outside buffer=2 -> reclaimed and NOT re-rendered offscreen
        bufScheduler.update([0, 4], srcKey, pages, 5, [0]);
        await settle();
        expect(bufferStates.get(5)).toBeUndefined();
        expect(bufScheduler.needsPageRerender(4)).toBe(true);
        expect(bufRender).toHaveBeenCalledTimes(callsBeforeReclaim);
        // Scrolling back so page 4 is visible re-renders it cleanly
        bufScheduler.update([0, 4], srcKey, pages, 5, [4]);
        await settle();
        expect(bufferStates.get(5)?.status).toBe('ready');
        expect(bufScheduler.needsPageRerender(4)).toBe(false);
        // Translated-mode refine under tight pixel budget releases dormant sourceCanvas before computing budget
        const dormantPages = Array.from({length: 5}, (_, index) => pageModel(index + 1, 2000, 2000));
        const dormantRender = vi.fn(async () => ({
            sourceCanvas: makeCanvas(2000, 2000), // 4M px
            translatedCanvas: makeCanvas(2000, 2000), // 4M px (5 * 8M = 40M -> budget = 0)
            sourceText: {element: document.createElement('div'), dispose: vi.fn()},
            dispose: vi.fn(),
        }));
        const dormantScheduler = new PdfReaderScheduler(dormantPages, {render: dormantRender, dispose: vi.fn()}, () => undefined);
        const bilKey = () => ({scale: 1, mode: 'bilingual' as const, presentation: 'layout' as const, key: 'layout'});
        dormantScheduler.update([0, 1, 2, 3, 4], bilKey, dormantPages, 5, [0, 1, 2, 3, 4]);
        await settle(); await settle(); await settle();
        dormantScheduler.update([0, 1, 2, 3, 4], index => ({scale: 2, mode: 'translated' as const, presentation: 'layout' as const, key: 'layout', refine: index === 0}), dormantPages, 5, [0, 1, 2, 3, 4]);
        await settle();
        dormantScheduler.dispose();
        bufScheduler.dispose();
        scheduler.dispose();
    });

    it('rejects preaborted and synchronous page cancellation, then reacquires an externally released file on retry', async () => {
        const doc = model(); const reader = createPdfReaderRenderPort(doc);
        const alreadyAborted = new AbortController(); alreadyAborted.abort('before render');
        await expect(reader.render(pageModel(1), settings(), alreadyAborted.signal)).rejects.toBe('before render');
        expect(ports.getDocument).not.toHaveBeenCalled();
        const controller = new AbortController();
        ports.getDocument.mockReturnValueOnce({promise: Promise.resolve({getPage: () => {controller.abort('synchronous page cancellation'); return Promise.resolve(pdfPage);}}), destroy});
        await expect(reader.render(pageModel(1), settings(), controller.signal)).rejects.toBe('synchronous page cancellation');
        await settle(); expect(pdfPage.cleanup).toHaveBeenCalledOnce();
        releasePdfDocument(doc.binary!.bytes);
        const result = await reader.render(pageModel(1), settings(), new AbortController().signal);
        expect(ports.getDocument).toHaveBeenCalledTimes(2); result.dispose(); reader.dispose();
        const neverUsed = createPdfReaderRenderPort(doc); neverUsed.dispose();
    });

    it('releases source and translated Canvas allocation failures and never paints translation text onto a page canvas', async () => {
        const create = vi.mocked(document.createElement).getMockImplementation()!;
        let failAt = 1;
        vi.mocked(document.createElement).mockImplementation((tag: string) => {const element = create(tag); if (tag === 'canvas' && canvases.length === failAt) Object.assign(element, {getContext: () => null}); return element;});
        const doc = model(); const reader = createPdfReaderRenderPort(doc);
        await expect(reader.render(pageModel(1), settings(), new AbortController().signal)).rejects.toThrow('Canvas 初始化失败');
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        failAt = 3;
        await expect(reader.render(pageModel(1), settings('bilingual', 1, 'bilingual'), new AbortController().signal)).rejects.toThrow('Canvas 初始化失败');
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
        failAt = -1;
        const page = {...pageModel(1), segmentIndexes: [0, 1, 2], blocks: []};
        const multi = await reader.render(page, settings('multiple', 1, 'bilingual'), new AbortController().signal);
        expect(multi.translatedCanvas).not.toBe(multi.sourceCanvas); expect(multi.translatedCanvas!.getAttribute('data-pdf-resource')).toBe('translation');
        for (const canvas of [multi.sourceCanvas!, multi.translatedCanvas!]) expect((canvas.getContext('2d') as any).fillText).not.toHaveBeenCalled();
        multi.dispose(); reader.dispose();
        const messages: PdfReaderPageState[] = [];
        const scheduler = new PdfReaderScheduler([pageModel(1)], {render: async () => {throw 'string failure';}, dispose: vi.fn()}, (_page, state) => {if (state) messages.push(state);});
        scheduler.update([0, 9], () => settings()); await settle(); expect(messages.at(-1)).toEqual({status: 'error', message: 'string failure'}); scheduler.dispose();
    });

    it('releases a completed page if cleanup fails, so a rejected result cannot retain pixels or text', async () => {
        const reader = createPdfReaderRenderPort(model());
        pdfPage.cleanup.mockImplementationOnce(() => {throw new Error('cleanup failed');});
        await expect(reader.render(pageModel(1), settings(), new AbortController().signal)).rejects.toThrow('cleanup failed');
        expect(canvases[0]).toMatchObject({width: 0, height: 0}); expect(ports.textLayers[0].container.textContent).toBe('');
        reader.dispose();
    });

    it('preserves source graphics as independent region crops within the page budget without painting translation into the original', async () => {
        const doc = model();
        const page = {...pageModel(1), preservedRegions: [
            {id: 'architecture', kind: 'figure' as const, x: 40, y: 200, width: 450, height: 300},
            {id: 'math', kind: 'formula' as const, x: 40, y: 600, width: 350, height: 50},
        ]};
        const reader = createPdfReaderRenderPort(doc);
        const result = await reader.render(page, {...settings('readable', 1.5, 'bilingual'), presentation: 'readable'}, new AbortController().signal);
        expect(result.sourceCanvas).toBeUndefined(); expect(result.sourceText).toBeUndefined(); expect(result.translatedCanvas).toBeUndefined();
        expect([...result.regions!.keys()]).toEqual(['pdf-1-region-architecture', 'pdf-1-region-math']);
        expect(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS);
        expect(canvases.find(canvas => canvas.getAttribute('data-pdf-resource') === 'source')!.getContext('2d')!.fillText).not.toHaveBeenCalled();
        for (const canvas of result.regions!.values()) {
            expect(canvas.getAttribute('data-pdf-resource')).toBe('region');
            expect(canvas.getContext('2d')!.drawImage).toHaveBeenCalledWith(expect.objectContaining({width: 0, height: 0}), expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number), 0, 0, canvas.width, canvas.height);
        }
        result.dispose(); expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true); reader.dispose();
    });

    it('uses the actual source18/39 plan regions at the crop port, including explicit empty regions instead of source-only fallback', async () => {
        for (const sourcePage of [18, 39] as const) {
            const actual = actualControlModel(sourcePage);
            const entries = buildPdfReadingPlan(actual.document, actual.page, actual.translations).entries.filter((entry): entry is PdfReadingRegionEntry => entry.kind === 'region');
            const sourceEntries = buildPdfReadingPlan(actual.document, actual.page, []).entries.filter(entry => entry.kind === 'region');
            if (sourcePage === 18) {expect(entries).toEqual([]); expect(sourceEntries).toHaveLength(2);}
            else {expect(entries).toHaveLength(1); expect(entries).toEqual(sourceEntries);}
            const port = createPdfReaderRenderPort(actual.document);
            const result = await port.render(actual.page, {scale: 1, mode: 'bilingual', presentation: 'readable', regionEntries: entries,
                key: pdfReaderPageKey(actual.page, 1, 'bilingual', 'readable', entries)}, new AbortController().signal);
            expect([...result.regions!.keys()]).toEqual(entries.map(entry => entry.id));
            for (const entry of entries) {
                const crop = result.regions!.get(entry.id)!;
                expect(crop.getAttribute('data-pdf-region-id')).toBe(entry.id);
                expect(crop.getAttribute('data-pdf-source-rect')).toBe(JSON.stringify(entry.sourceRect));
                expect(crop.getContext('2d')!.drawImage).toHaveBeenCalledWith(expect.objectContaining({width: 0, height: 0}), entry.sourceRect.x * 2, entry.sourceRect.y * 2,
                    entry.sourceRect.width * 2, entry.sourceRect.height * 2, 0, 0, crop.width, crop.height);
            }
            expect(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS);
            result.dispose(); port.dispose();
            expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
            const sourcePort = createPdfReaderRenderPort(actual.document);
            const sourceOnly = await sourcePort.render(actual.page, {scale: 1, mode: 'source', presentation: 'readable', regionEntries: sourceEntries,
                key: pdfReaderPageKey(actual.page, 1, 'source', 'readable', sourceEntries)}, new AbortController().signal);
            expect(sourceOnly.sourceCanvas).toBeUndefined(); expect([...sourceOnly.regions!.keys()]).toEqual(sourceEntries.map(entry => entry.id));
            sourceOnly.dispose(); sourcePort.dispose();
        }
    });

    it.each([90, 180, 270] as const)('returns %i degree formula crops to canonical orientation without rotating the original page', async rotation => {
        win.devicePixelRatio = 1;
        const doc = model();
        const page = {...pageModel(1, rotation === 180 ? 612 : 792, rotation === 180 ? 792 : 612), rotation, preservedRegions: [{id: 'formula', kind: 'formula' as const, x: 50, y: 300, width: 200, height: 30}]};
        pdfPage.getViewport.mockImplementation(({scale}: {scale: number}) => ({width: page.width * scale, height: page.height * scale, scale, rotation}));
        const reader = createPdfReaderRenderPort(doc);
        const regionEntries: PdfReadingRegionEntry[] = [{kind: 'region', id: 'pdf-1-region-formula', pageNumber: 1, role: 'formula', sourceRect: page.preservedRegions[0], segmentIndexes: []}];
        const result = await reader.render(page, {...settings('canonical-crop', 1, 'bilingual'), presentation: 'readable', regionEntries}, new AbortController().signal);
        const crop = [...result.regions!.values()][0]; const context = crop.getContext('2d')!;
        const rect = pdfReaderDisplayRect(page.preservedRegions[0], page);
        // 画布固定按 2 倍像素比渲染，即使窗口报告的像素比是 1。
        expect(crop).toMatchObject({width: 400, height: 60});
        expect(context.translate).toHaveBeenCalledWith(...(rotation === 90 ? [0, 60] : rotation === 180 ? [400, 60] : [400, 0]));
        expect(context.rotate).toHaveBeenCalledWith(rotation === 90 ? -Math.PI / 2 : rotation === 180 ? -Math.PI : Math.PI / 2);
        expect(context.drawImage).toHaveBeenCalledWith(expect.objectContaining({width: 0, height: 0}), rect.x * 2, rect.y * 2, rect.width * 2, rect.height * 2, 0, 0, rotation === 180 ? 400 : 60, rotation === 180 ? 60 : 400);
        expect(context.save).toHaveBeenCalledOnce(); expect(context.restore).toHaveBeenCalledOnce();
        expect(pdfPage.render.mock.calls[0][0].viewport.rotation).toBe(rotation);
        expect(ports.textLayers).toHaveLength(0);
        expect(canvases.find(canvas => canvas.getAttribute('data-pdf-resource') === 'source')!.getContext('2d')!.rotate).not.toHaveBeenCalled();
        expect(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS);
        result.dispose(); reader.dispose();
    });

    it('reserves every thin region pixel and keeps the combined source/crop budget bounded after integer rounding', async () => {
        const doc = model(); const reader = createPdfReaderRenderPort(doc);
        const page = {...pageModel(1), preservedRegions: Array.from({length: 250}, (_, index) => ({id: `thin-${index}`, kind: 'formula' as const, x: 50, y: 100 + index * 2.5, width: 500, height: .0001}))};
        const regionEntries: PdfReadingRegionEntry[] = page.preservedRegions.map(region => ({kind: 'region', id: `pdf-1-region-${region.id}`, pageNumber: 1, role: region.kind, sourceRect: region, segmentIndexes: []}));
        const result = await reader.render(page, {...settings('thin-crops', 1.5, 'bilingual'), presentation: 'readable', regionEntries}, new AbortController().signal);
        expect(result.regions!.size).toBe(250);
        expect([...result.regions!.values()].every(canvas => canvas.width >= 1 && canvas.height >= 1)).toBe(true);
        expect(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS);
        result.dispose(); expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true); reader.dispose();
    });

    it('releases the temporary original canvas in translated readable mode and cleans every crop if a later crop allocation fails', async () => {
        const doc = model(); const reader = createPdfReaderRenderPort(doc);
        const page = {...pageModel(1), preservedRegions: [{id: 'formula', kind: 'formula' as const, x: 50, y: 300, width: 200, height: 30}]};
        const result = await reader.render(page, {...settings('translated-readable', 1, 'translated'), presentation: 'readable'}, new AbortController().signal);
        expect(result.sourceCanvas).toBeUndefined(); expect(result.sourceText).toBeUndefined(); expect(result.translatedCanvas).toBeUndefined();
        expect(canvases[0]).toMatchObject({width: 0, height: 0});
        expect([...result.regions!.values()][0].width).toBeGreaterThan(0); result.dispose();
        const create = vi.mocked(document.createElement).getMockImplementation()!;
        const failAt = canvases.length + 2;
        vi.mocked(document.createElement).mockImplementation(tag => {const element = create(tag); if (tag === 'canvas' && canvases.length === failAt) Object.assign(element, {getContext: () => null}); return element;});
        await expect(reader.render(page, {...settings('failure', 1, 'bilingual'), presentation: 'readable'}, new AbortController().signal)).rejects.toThrow('Canvas 初始化失败');
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true); reader.dispose();
    });
});

function mountReader(value: ParsedDocument, mode = 'source' as PdfReaderSettings['mode'], translations: readonly string[] = [], options: {presentation?: 'readable' | 'layout'; translating?: boolean; outlineTarget?: HTMLElement; translateOutlineTitles?: (titles: readonly string[], signal: AbortSignal) => Promise<readonly string[]>; outlineTranslationKey?: string; information?: {preferences: typeof DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES; available: boolean}; figureImages?: Record<string, any>; canTranslateFigures?: boolean} = {}) {
    const currentDocument = ref(value); const currentMode = ref(mode); const currentTranslations = ref(translations);
    // 不传 presentation 时使用组件默认的原版排版。
    const currentPresentation = ref<'readable' | 'layout' | undefined>(options.presentation); const presentations: string[] = [];
    const currentTranslating = ref(options.translating ?? false); const pageChanges: number[] = []; const sourceEdits: Array<number | undefined> = [];
    const translateAllFigures = vi.fn();
    const currentInformation = ref(options.information);
    const currentOutlineTranslationKey = ref(options.outlineTranslationKey ?? '');
    const currentFigureImages = ref(options.figureImages ?? {});
    const renderer = createRenderer<any, any>({
        querySelector: selector => document.querySelector(selector),
        createElement: tag => document.createElement(tag), createText: value => document.createTextNode(value), createComment: value => document.createComment(value),
        setText: (node, value) => {node.nodeValue = value;}, setElementText: (node, value) => {node.textContent = value;},
        parentNode: node => node.parentNode, nextSibling: node => node.nextSibling,
        insert: (node, parent, anchor) => parent.insertBefore(node, anchor || null), remove: node => node.remove(),
        patchProp: (element, key, previous, value) => {
            if (key.startsWith('on')) {if (key.includes(':')) return; const name = key.slice(2).replace(/(?:Once|Passive|Capture)+$/, '').toLowerCase(); if (previous) element.removeEventListener(name, previous); if (value) element.addEventListener(name, value);}
            else if (key === 'style') {for (const [name, entry] of Object.entries(value || {})) element.style.setProperty(name, String(entry));}
            else if (key === 'value') element.value = value;
            else if (value == null || (value === false && !key.startsWith('aria-'))) element.removeAttribute(key);
            else element.setAttribute(key, String(value));
        },
    });
    const root = document.createElement('div'); document.body.append(root);
    mountedApp = renderer.createApp({setup: () => () => h(PdfReader, {document: currentDocument.value, translations: currentTranslations.value, mode: currentMode.value, presentation: currentPresentation.value, translating: currentTranslating.value, outlineTarget: options.outlineTarget ?? null,
        translateOutlineTitles: options.translateOutlineTitles, outlineTranslationKey: currentOutlineTranslationKey.value,
        figureImages: currentFigureImages.value, canTranslateFigures: options.canTranslateFigures ?? false,
        'onUpdate:presentation': (value: 'readable' | 'layout') => {presentations.push(value); currentPresentation.value = value;}, onPageChange: (page: number) => {pageChanges.push(page);}, onSourceEdit: (segmentIndex?: number) => {sourceEdits.push(segmentIndex);}, onTranslateAllFigures: translateAllFigures, sourceUrl: 'https://arxiv.org/pdf/1706.03762', informationHighlight: currentInformation.value})});
    mountedApp.mount(root);
    const state = mountedApp._instance.subTree.component.setupState;
    const viewport = root.querySelector('[data-pdf-scroll]') as HTMLElement;
    Object.defineProperties(viewport, {clientWidth: {value: 920, writable: true}, clientHeight: {value: 600, writable: true}});
    return {root, viewport, state, currentDocument, currentMode, currentTranslations, currentPresentation, currentTranslating, currentOutlineTranslationKey, presentations, pageChanges, sourceEdits, currentInformation, translateAllFigures};
}
async function componentFlush(): Promise<void> {for (let index = 0; index < 12; index += 1) {await nextTick(); await Promise.resolve();}}
const click = (element: Element | null | undefined): void => {element!.dispatchEvent(new document.defaultView!.Event('click'));};
const classes = (element: Element | null | undefined): string[] => (element!.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
function flushFrames(): void {const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback(0));}

async function waitForSourceTextLayers(root: ParentNode, count: number): Promise<void> {
    await vi.waitFor(async () => {
        flushFrames();
        await componentFlush();
        expect(root.querySelectorAll('article[data-render-state="ready"] [data-fluentread-pdf-text] span')).toHaveLength(count);
    }, {timeout: 3000});
}

describe('PDF reader color readback performance', () => {
    it('keeps the bottom reading anchor when a toolbar notice reduces viewport height', async () => {
        const reader = mountReader(model(2)); await componentFlush();
        const {viewport, state} = reader;
        Object.defineProperty(viewport, 'scrollHeight', {value: state.totalHeight, configurable: true});
        state.viewportHeight = 1000; viewport.scrollTop = state.totalHeight - 1000;
        Object.assign(viewport, {clientHeight: 600});
        resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames();
        expect(viewport.scrollTop).toBe(state.totalHeight - 600); expect(state.currentPage).toBe(2);
        viewport.scrollTop = 30; Object.assign(viewport, {clientHeight: 500});
        resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames();
        expect(viewport.scrollTop).toBe(30);
    });
    it('places uncertain OCR markers on original page coordinates and leaves translation and selection surfaces separate', async () => {
        const source = model();
        if (source.binary?.kind !== 'pdf') throw new Error('PDF fixture required');
        source.binary.pages[0].ocrReviewRegions = [{x: 42, y: 80, width: 8, height: 6}];
        const reader = mountReader(source, 'bilingual', ['Translated paragraph']);
        await componentFlush();
        const markers = () => [...reader.root.querySelectorAll<HTMLElement>('.pdf-ocr-review')];
        expect(markers()).toHaveLength(1); expect(markers()[0].style.left).toBe('42px'); expect(markers()[0].style.top).toBe('80px');
        expect(markers()[0].style.width).toBe('8px'); expect(markers()[0].getAttribute('aria-hidden')).toBe('true');
        expect(markers()[0].closest('figure')?.getAttribute('aria-label')).toBe('document.pdfReading.original');
        reader.state.chooseZoom('1.5'); await componentFlush(); expect(markers()[0].style.left).toBe('42px');
        reader.currentMode.value = 'translated'; await componentFlush(); expect(markers()).toHaveLength(0);
        reader.currentMode.value = 'source'; await componentFlush(); expect(markers()).toHaveLength(1);
    });
    it('keeps the reading position and existing canvases when OCR adds a same-source checkpoint', async () => {
        const source = documentModel(4);
        const reader = mountReader(source);
        await waitForSourceTextLayers(reader.root, 4);
        reader.state.jumpTo(3); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(reader.state.currentPage).toBe(3));
        await componentFlush();
        const beforeTop = reader.viewport.scrollTop;
        const beforeCanvas = reader.root.querySelector('[data-page-number="3"] canvas');
        const beforeRenders = pdfPage.render.mock.calls.length;
        const binary = source.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>;
        reader.currentDocument.value = {...source, binary: {...binary, pages: binary.pages.map(page => ({...page, scanned: false}))}};
        await componentFlush(); flushFrames(); await componentFlush();
        expect(reader.viewport.scrollTop).toBe(beforeTop);
        expect(reader.state.currentPage).toBe(3);
        expect(reader.root.querySelector('[data-page-number="3"] canvas')).toBe(beforeCanvas);
        expect(pdfPage.render).toHaveBeenCalledTimes(beforeRenders);
    });

    it('adds selectable OCR lines to the resident source layer without redrawing the page and preserves them on zoom or another checkpoint', async () => {
        const source = documentModel(4), reader = mountReader(source);
        await waitForSourceTextLayers(reader.root, 4);
        reader.state.jumpTo(3); flushFrames(); await componentFlush();
        const beforeCanvas = reader.root.querySelector('[data-page-number="3"] canvas'), beforeRenders = pdfPage.render.mock.calls.length;
        const binary = source.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>;
        const checkpoint = {...source, binary: {...binary, pages: binary.pages.map(page => page.pageNumber === 3 ? {...page, scanned: false, ocrRecognized: true,
            blocks: page.blocks.map(block => ({...block, lines: [{text: 'Scanned source 3,700', x: 50, y: 70, width: 180, height: 12}]}))} : page)}};
        reader.currentDocument.value = checkpoint; await componentFlush(); flushFrames(); await componentFlush();
        const layer = reader.root.querySelector('[data-page-number="3"] [data-fluentread-pdf-text]')!;
        const span = layer.querySelector('[data-pdf-ocr-line]')!;
        expect(span.textContent).toBe('Scanned source 3,700');
        expect(layer.getAttribute('data-fluentread-pdf-page-text')).toBe('Scanned source 3,700');
        expect(reader.root.querySelector('[data-page-number="3"] canvas')).toBe(beforeCanvas);
        expect(pdfPage.render).toHaveBeenCalledTimes(beforeRenders);
        reader.state.zoom = '1.25'; await componentFlush(); flushFrames(); await componentFlush();
        reader.currentDocument.value = {...checkpoint, binary: {...checkpoint.binary, pages: checkpoint.binary.pages.map(page => ({...page}))}};
        await componentFlush(); flushFrames(); await componentFlush();
        expect(layer.querySelector('[data-pdf-ocr-line]')).toBe(span);
        expect(reader.state.currentPage).toBe(3);
    });

    it('evicts removed or changed page geometry when updating scheduler models and uses new models on the next render', async () => {
        const pages = [pageModel(1), pageModel(2)], render = vi.fn(async (_page: PdfDocumentPage) => output()), changed = vi.fn();
        const scheduler = new PdfReaderScheduler(pages, {render, dispose: vi.fn()}, changed);
        scheduler.update([0, 1], () => settings()); await settle();
        const results = await Promise.all(render.mock.results.map(result => result.value));
        for (const replacement of [pageModel(9), pageModel(9, 700), pageModel(9, 700, 900)]) {
            scheduler.update([0], () => settings(), [replacement]); await settle();
            expect(render.mock.calls.at(-1)?.[0]).toBe(replacement);
        }
        expect(results.every(result => vi.mocked(result.dispose).mock.calls.length === 1)).toBe(true);
        expect(changed).toHaveBeenCalledWith(2);
        scheduler.dispose();
        scheduler.update([], () => settings(), []);
    });

    function coloredContext() {
        const canvas = {width: 1224, height: 1584};
        const getImageData = vi.fn((left: number, top: number, width: number, height: number) => {
            const data = new Uint8ClampedArray(width * height * 4);
            for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
                const px = left + x, py = top + y;
                if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) continue;
                data.set(px % 17 < 6 && py % 13 < 6 ? [20, 40, 70, 255] : [96 + px % 127, 96 + py % 127, 240, 255], (y * width + x) * 4);
            }
            return {data};
        });
        return {canvas, getImageData} as unknown as CanvasRenderingContext2D;
    }
    it('局部取色快照保持缩放及画布边缘结果，每 60 段从 2220 次读回减少至 60 次', () => {
        const reference = coloredContext(), optimized = coloredContext();
        const rectangles = Array.from({length: 60}, (_, index) => [20 + index % 2 * 420.3, 30 + Math.floor(index / 2) * 42.2, 310.7, 26.4] as const);
        const previous = rectangles.map(([x, y, width, height]) => {
            const background = sampledBackgroundRgb(reference, x, y, width, height);
            return {background, foreground: sampledForegroundColor(reference, x, y, width, height, background)};
        });
        expect(rectangles.map(rect => sampledPdfBlockColors(optimized, ...rect))).toEqual(previous);
        expect(reference.getImageData).toHaveBeenCalledTimes(2220);
        expect(optimized.getImageData).toHaveBeenCalledTimes(60);
        const patches = vi.mocked(optimized.getImageData).mock.calls;
        expect(patches.every(([x, y, width, height]) => x >= 0 && y >= 0 && x + width <= optimized.canvas.width && y + height <= optimized.canvas.height)).toBe(true);
        expect(patches.every(([, , width, height]) => width < optimized.canvas.width && height < optimized.canvas.height)).toBe(true);
        console.info('PDF_COLOR_READBACK_METRICS', JSON.stringify({paragraphs: rectangles.length, baselineReadbacks: 2220, optimizedReadbacks: 60,
            largestPatchPixels: Math.max(...patches.map(([, , width, height]) => width * height)), wholePagePixels: optimized.canvas.width * optimized.canvas.height}));
        for (const ratio of [0.3, 0.7, 1.3, 2]) for (const rect of [[0, 0, 20.6, 13.4], [-100, -100, 50, 40], [610, 788, 22, 15], [700, 900, 20, 15]]) {
            const [x, y, width, height] = rect.map(value => value * ratio);
            const background = sampledBackgroundRgb(reference, x, y, width, height);
            expect(sampledPdfBlockColors(optimized, x, y, width, height)).toEqual({background,
                foreground: sampledForegroundColor(reference, x, y, width, height, background)});
        }
    });
    it('组件按新段取色一次，增量译文与翻页调度不重复读取既有段落', async () => {
        const doc = model(3), translations = ['Translated first paragraph', '', ''];
        const reader = mountReader(doc, 'bilingual', translations);
        await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(reader.state.blockColors.size).toBe(1));
        const count = () => canvases.reduce((total, canvas) => total + vi.mocked(canvas.getContext('2d').getImageData).mock.calls.length, 0);
        expect(count()).toBe(1);
        const renders = pdfPage.render.mock.calls.length;
        reader.currentTranslations.value = ['Corrected first paragraph', 'Translated second paragraph', ''];
        await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(reader.state.blockColors.size).toBe(2));
        expect(count()).toBe(2);
        reader.state.updateViewport(); await componentFlush(); flushFrames(); await componentFlush();
        expect(count()).toBe(2); expect(pdfPage.render).toHaveBeenCalledTimes(renders);
        mountedApp.unmount(); mountedApp = undefined;
        expect(canvases.filter(canvas => canvas.getAttribute('data-pdf-resource')).every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    });
    it.each([90, 180, 270] as const)('旋转 %i 度页面按旋转后显示坐标取色并支持悬停与搜索高亮', async rotation => {
        const doc = model();
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        doc.binary.pages[0].rotation = rotation;
        const reader = mountReader(doc, 'bilingual', ['Translated paragraph']);
        await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(reader.state.blockColors.size).toBe(1));
        expect(reader.root.querySelector('.pdf-translation-block')).not.toBeNull();
        const sampledCanvas = canvases.find(canvas => vi.mocked(canvas.getContext('2d').getImageData).mock.calls.length > 0);
        expect(sampledCanvas).toBeDefined();
        const block = doc.binary.pages[0].blocks[0];
        const expectedDisplay = pdfReaderDisplayRect(block, doc.binary.pages[0]);
        const scaleX = sampledCanvas!.width / doc.binary.pages[0].width;
        const scaleY = sampledCanvas!.height / doc.binary.pages[0].height;
        const [sx, sy, sw, sh] = vi.mocked(sampledCanvas!.getContext('2d').getImageData).mock.calls[0];
        const expectedLeft = expectedDisplay.x * scaleX;
        const expectedTop = expectedDisplay.y * scaleY;
        const expectedRight = (expectedDisplay.x + expectedDisplay.width) * scaleX;
        const expectedBottom = (expectedDisplay.y + expectedDisplay.height) * scaleY;
        // 局部取色窗口应包裹旋转后的显示矩形（含边界扩展），而非未旋转坐标
        expect(sx).toBeLessThanOrEqual(Math.ceil(expectedLeft));
        expect(sy).toBeLessThanOrEqual(Math.ceil(expectedTop));
        expect(sx + sw).toBeGreaterThanOrEqual(Math.floor(expectedRight));
        expect(sy + sh).toBeGreaterThanOrEqual(Math.floor(expectedBottom));
        // 旋转页面悬停双语联动与搜索高亮同样生效
        const layout0 = reader.state.layouts[0];
        const entry0 = reader.state.overlayPages.get(1)![0];
        reader.state.showHighlight(layout0, entry0);
        await componentFlush();
        expect(reader.state.highlight?.pageNumber).toBe(1);
        expect(reader.state.highlight?.style.left).toBe(`${Math.round((expectedDisplay.x - 3) * 100) / 100}px`);
        reader.state.searchQuery = 'Translated';
        await componentFlush();
        expect(reader.state.searchHits.length).toBe(1);
    });
});

describe('PDF material resume ownership', () => {
    it('restores after initial layout work and preserves the requested page through the first resize', async () => {
        const reader = mountReader(documentModel(3));
        const exposed = mountedApp._instance.subTree.component.exposed;
        const restoring = exposed.resumePage(2);
        resizeCallback!([], {} as ResizeObserver);
        await restoring; await componentFlush(); flushFrames(); await componentFlush();
        expect(reader.state.currentPage).toBe(2); expect(reader.state.pageInput).toBe(2);
        expect(reader.pageChanges.at(-1)).toBe(2);
        expect(reader.viewport.scrollTop).toBeGreaterThan(0);
    });
    it('keeps only the latest request and discards restore work after replacement or unmount', async () => {
        const reader = mountReader(documentModel(3)); const exposed = mountedApp._instance.subTree.component.exposed;
        const old = exposed.resumePage(2); const latest = exposed.resumePage(3);
        await Promise.all([old, latest]); await componentFlush(); flushFrames(); await componentFlush(); expect(reader.state.currentPage).toBe(3);
        const stale = exposed.resumePage(2); reader.currentDocument.value = documentModel(1); await stale; await componentFlush();
        expect(reader.state.currentPage).toBe(1);
        const closing = exposed.resumePage(1); mountedApp.unmount(); mountedApp = undefined; await closing;
    });
    it('keeps the resumed page while the professional full-passage view opens and receives corrected text', async () => {
        const doc = model(3), sources = doc.segments.map(segment => segment.source);
        const reader = mountReader(doc, 'bilingual', ['Reviewed first page', 'Reviewed second page', 'Reviewed third page']);
        const exposed = mountedApp._instance.subTree.component.exposed;
        await exposed.resumePage(2); await componentFlush(); flushFrames(); await componentFlush();
        await reader.state.openFullPassage(2, 1); await componentFlush();
        const dialog = reader.root.querySelector<HTMLDialogElement>('.pdf-full-passage-dialog')!;
        expect(dialog.hasAttribute('open')).toBe(true);
        expect(dialog.querySelector('.pdf-full-passage-source p')!.textContent).toBe(sources[1]);
        expect(dialog.querySelector('.pdf-full-passage-translation')!.textContent).toBe('Reviewed second page');
        reader.currentTranslations.value = ['Reviewed first page', 'Corrected after material resume', 'Reviewed third page'];
        await componentFlush(); flushFrames(); await componentFlush();
        expect(dialog.querySelector('.pdf-full-passage-translation')!.textContent).toBe('Corrected after material resume');
        dialog.close(); await componentFlush();
        expect(reader.state.currentPage).toBe(2); expect(reader.state.pageInput).toBe(2);
        expect(doc.segments.map(segment => segment.source)).toEqual(sources);
        expect(reader.currentTranslations.value[1]).toBe('Corrected after material resume');
    });
});

describe('PDF document pinch zoom integration', () => {
    it('keeps the pointer over the same page point and reuses raster output until the pinch settles', async () => {
        const {root, viewport, state} = mountReader(model());
        await waitForSourceTextLayers(root, 1);
        viewport.scrollTop = 0; viewport.scrollLeft = 0;
        viewport.getBoundingClientRect = () => ({left: 100, top: 50, width: 920, height: 600} as DOMRect);
        const column = root.querySelector('.pdf-page-column') as HTMLElement;
        column.getBoundingClientRect = () => {
            const stage = column.parentElement!, row = stage.parentElement!;
            const width = parseFloat(stage.style.getPropertyValue('--pdf-page-width'));
            const height = parseFloat(stage.style.getPropertyValue('--pdf-page-height'));
            const listWidth = Math.max(920, parseFloat(row.parentElement!.style.getPropertyValue('width')));
            const left = 100 + (listWidth - width) / 2 - viewport.scrollLeft;
            const top = 50 + parseFloat(row.style.getPropertyValue('top')) - viewport.scrollTop;
            return {left, right: left + width, top, bottom: top + height, width, height} as DOMRect;
        };
        const before = column.getBoundingClientRect(), point = {clientX: 400, clientY: 400};
        const x = (point.clientX - before.left) / before.width, y = (point.clientY - before.top) / before.height;
        const raster = state.rasterScale, renders = pdfPage.render.mock.calls.length;
        vi.useFakeTimers();
        try {
            state.setGestureZoom(2, point); await componentFlush(); flushFrames(); await componentFlush();
            const after = column.getBoundingClientRect();
            expect(after.left + after.width * x).toBeCloseTo(point.clientX, 8);
            expect(after.top + after.height * y).toBeCloseTo(point.clientY, 8);
            expect(viewport.scrollLeft).toBeGreaterThan(0);
            expect(state.rasterScale).toBe(raster); expect(pdfPage.render).toHaveBeenCalledTimes(renders);
            expect(root.querySelector('.pdf-page-list')!.getAttribute('style')).toContain('width:1248px');
            await vi.advanceTimersByTimeAsync(160); await componentFlush();
            expect(state.rasterScale).toBe(2); expect(pdfPage.render.mock.calls.length).toBeGreaterThan(renders);
            state.resetZoom(); await componentFlush();
            expect(state.zoom).toBe('fit'); expect(state.rasterScale).toBe(2);
            await vi.advanceTimersByTimeAsync(160);
            expect(state.rasterScale).toBe(state.scale);
            expect(pdfPage.render).toHaveBeenCalledTimes(renders + 1);
        } finally {vi.useRealTimers();}
    });

    it('keeps original-layout lines, measurements and selection nodes stable through toolbar zoom and a delayed canvas swap', async () => {
        const doc = model();
        const {root, viewport, state} = mountReader(doc, 'bilingual', ['译文段落会比较长，必须在缩放前后保留完全相同的行与字形节点。'.repeat(3)]);
        await waitForSourceTextLayers(root, 1);
        const row = root.querySelector('.pdf-page-row')!;
        const lines = () => [...row.querySelectorAll('.pdf-translation-text span')].map(line => line.firstChild);
        const sourceText = row.querySelector('[data-fluentread-pdf-text]')!;
        const sourceCanvas = () => row.querySelector('canvas[data-pdf-resource="source"]');
        const translatedCanvas = () => row.querySelector('canvas[data-pdf-resource="translation"]');
        const measureCalls = () => canvases.reduce((total, canvas) => total + vi.mocked(canvas.getContext('2d').measureText).mock.calls.length, 0);
        const originalLines = lines(), measured = measureCalls();
        const originalSource = sourceCanvas() as HTMLCanvasElement, originalTranslation = translatedCanvas() as HTMLCanvasElement;
        expect(originalLines.length).toBeGreaterThan(1);
        expect(measured).toBeGreaterThan(0);
        const oldWidth = originalSource.width;
        const oldFont = row.querySelector('.pdf-translation-text')!.getAttribute('style');
        const pending = deferred<void>();
        pdfPage.render.mockImplementationOnce(() => ({promise: pending.promise, cancel: vi.fn()}));
        vi.useFakeTimers();
        try {
            state.chooseZoom('1.25'); await componentFlush();
            state.chooseZoom('1.5'); await componentFlush();
            expect(viewport.style.getPropertyValue('--pdf-display-scale')).toBe('1.5');
            expect(pdfPage.render).toHaveBeenCalledOnce();
            await vi.advanceTimersByTimeAsync(160); await componentFlush();
            expect(pdfPage.render).toHaveBeenCalledTimes(2);
            expect(row.getAttribute('data-render-state')).toBe('ready');
            expect(sourceCanvas()).toBe(originalSource);
            expect(translatedCanvas()).toBe(originalTranslation);
            expect(originalSource.width).toBe(oldWidth);
            pending.resolve(); await componentFlush();
            expect((sourceCanvas() as HTMLCanvasElement).width).toBeGreaterThan(oldWidth);
            expect(translatedCanvas()).not.toBe(originalTranslation);
            expect(originalSource.width).toBe(0); expect(originalTranslation.width).toBe(0);
            expect(row.querySelector('[data-fluentread-pdf-text]')).toBe(sourceText);
            expect(ports.textLayers).toHaveLength(1);
            state.chooseZoom('0.5'); await componentFlush();
            await vi.advanceTimersByTimeAsync(160); await componentFlush();
            expect(pdfPage.render).toHaveBeenCalledTimes(2);
            expect(lines()).toHaveLength(originalLines.length);
            lines().forEach((line, index) => expect(line).toBe(originalLines[index]));
            expect(row.querySelector('.pdf-translation-text')!.getAttribute('style')).toBe(oldFont);
            expect(measureCalls()).toBe(measured);
        } finally {vi.useRealTimers();}
    });

    it('cancels a queued gesture when replacing or closing the document', async () => {
        const {viewport, state, currentDocument} = mountReader(model(2));
        await componentFlush();
        const wheel = () => {
            const event = new document.defaultView!.Event('wheel', {bubbles: true, cancelable: true});
            Object.assign(event, {ctrlKey: true, metaKey: false, deltaY: -100, deltaMode: 0, clientX: 300, clientY: 300});
            viewport.dispatchEvent(event); expect(event.defaultPrevented).toBe(true);
        };
        const initial = state.scale;
        wheel(); currentDocument.value = model(2); await componentFlush(); flushFrames(); await componentFlush();
        expect(state.zoom).toBe('fit'); expect(state.scale).toBe(initial);
        wheel(); mountedApp.unmount(); mountedApp = undefined; flushFrames(); await componentFlush();
        expect(frames.size).toBe(0); expect(state.zoom).toBe('fit');
    });
});

function nativeInformationPaint() {
    const original = document.defaultView!; const registry = new Map<string, Set<Range>>();
    Object.defineProperty(document, 'defaultView', {configurable: true, value: new Proxy(original, {get(target, key) {
        if (key === 'CSS') return {highlights: registry}; if (key === 'Highlight') return Set;
        if (key === 'requestAnimationFrame' || key === 'cancelAnimationFrame') return (win as any)[key];
        if (key === 'innerHeight') return 720;
        if (key === 'getComputedStyle') return (element: HTMLElement) => ({display: element.style.display || 'inline', visibility: 'visible', color: element.getAttribute('data-pdf-theme') === 'dark' ? 'rgb(235, 238, 242)' : 'rgb(20, 20, 20)'});
        return Reflect.get(target, key);
    }})});
    document.createRange = () => {let text: Text, start = 0, end = 0; return {setStart(node: Text, value: number) {text = node; start = value;}, setEnd(_node: Text, value: number) {end = value;}, toString() {return text.data.slice(start, end);}} as unknown as Range;};
    return registry;
}
function clickInformation(root: HTMLElement): void {const event = document.createEvent('Event'); event.initEvent('click', true, true); root.querySelector('.pdf-information-highlight')!.dispatchEvent(event);}

describe('PDF reader information highlight composition', () => {
    it('seeds full-document TF-IDF corpus from PDF segments and updates dark contrast via refreshTheme on theme switch', async () => {
        const registry = nativeInformationPaint();
        const doc = model(4);
        doc.segments = [
            {id: 0, source: 'Original PDF words with quokkaterm and boilerplatephrase', role: 'paragraph', pageNumber: 1} as never,
            {id: 1, source: 'boilerplatephrase repeats on page two with details', role: 'paragraph', pageNumber: 2} as never,
            {id: 2, source: 'boilerplatephrase repeats on page three with context', role: 'paragraph', pageNumber: 3} as never,
            {id: 3, source: 'boilerplatephrase repeats on page four with summary', role: 'paragraph', pageNumber: 4} as never,
        ];
        const reader = mountReader(doc, 'source', [], {information: {preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, enabled: true, style: 'heatmap'}, available: true}});
        await vi.waitFor(async () => {flushFrames(); await componentFlush(); expect(reader.state.informationState.phase).toBe('active');}, {timeout: 3000});
        const styleEl = document.querySelector('[data-fr-information-highlight-style]')!;
        const lightCss = styleEl.textContent!;
        reader.state.readingTheme = 'dark';
        await componentFlush();
        expect(styleEl.textContent).not.toBe(lightCss);
        await vi.waitFor(async () => {flushFrames(); await componentFlush(); expect(reader.state.informationState.phase).toBe('active');}, {timeout: 3000});
        expect([...registry].some(([name, paint]) => name.startsWith(INFORMATION_HIGHLIGHT_NAME) && paint.size > 0)).toBe(true);
        mountedApp.unmount(); mountedApp = undefined; await componentFlush();
    });
    it('normalizes legacy surprisal-local / qwen3 preferences cleanly and highlights PDF locally', async () => {
        nativeInformationPaint();
        const migrated = normalizeInformationHighlightPreferences({...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, enabled: true, mode: 'surprisal-local', model: 'qwen3-0.6b'});
        expect(migrated.mode).toBe('keywords');
        const reader = mountReader(model(2), 'source', [], {information: {preferences: migrated, available: true}});
        await vi.waitFor(async () => {flushFrames(); await componentFlush(); expect(reader.state.informationState.phase).toBe('active');}, {timeout: 3000});
        expect(reader.state.informationState.enabled).toBe(true);
        mountedApp.unmount(); mountedApp = undefined; await componentFlush();
    });
    it('scores selectable original and translated text, keeps the paint through original-layout zoom and clears it on document replacement', async () => {
        const registry = nativeInformationPaint();
        const reader = mountReader(model(8), 'bilingual', Array(8).fill('Translated paragraphs preserve readable scientific vocabulary.'), {information: {preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, style: 'background'}, available: true}});
        await waitForSourceTextLayers(reader.root, 5);
        expect(reader.root.querySelector('.pdf-information-highlight')!.getAttribute('aria-pressed')).toBe('false');
        const before = reader.viewport.innerHTML;
        clickInformation(reader.root);
        await vi.waitFor(async () => {flushFrames(); await componentFlush(); expect(reader.state.informationState.phase).toBe('active');}, {timeout: 3000});
        const paintedText = [...registry.get(INFORMATION_HIGHLIGHT_NAME)!].map(r => r.toString());
        expect(paintedText.some(word => 'Original PDF words'.includes(word))).toBe(true);
        expect(paintedText.some(word => 'Translated paragraphs preserve readable scientific vocabulary.'.includes(word))).toBe(true);
        expect(registry.get(INFORMATION_HIGHLIGHT_NAME)!.size).toBeGreaterThan(0); expect(reader.viewport.innerHTML).toBe(before);
        const painted = [...registry.get(INFORMATION_HIGHLIGHT_NAME)!];
        reader.state.zoom = '1.5'; await componentFlush();
        expect([...registry.get(INFORMATION_HIGHLIGHT_NAME)!]).toEqual(painted);
        reader.currentInformation.value = {...reader.currentInformation.value!, available: false}; await componentFlush(); expect(reader.state.informationState.enabled).toBe(false); expect(registry.has(INFORMATION_HIGHLIGHT_NAME)).toBe(false);
        reader.currentInformation.value = {...reader.currentInformation.value!, available: true}; await componentFlush(); clickInformation(reader.root); await componentFlush();
        reader.currentDocument.value = model(2); await componentFlush(); expect(reader.state.informationState.enabled).toBe(false); expect(registry.has(INFORMATION_HIGHLIGHT_NAME)).toBe(false);
        mountedApp.unmount(); mountedApp = undefined; await componentFlush(); expect(document.querySelector('[data-fr-information-highlight-style]')).toBeNull();
    });
    it('follows the saved switch on open and on document replacement while the toolbar still toggles the current document', async () => {
        const registry = nativeInformationPaint();
        const painted = () => [...registry].filter(([name]) => name.startsWith(INFORMATION_HIGHLIGHT_NAME)).reduce((total, [, paint]) => total + paint.size, 0);
        const reader = mountReader(model(2), 'source', [], {information: {preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, enabled: true}, available: true}});
        await vi.waitFor(async () => {flushFrames(); await componentFlush(); expect(reader.state.informationState.phase).toBe('active');}, {timeout: 3000});
        expect(reader.root.querySelector('.pdf-information-highlight')!.getAttribute('aria-pressed')).toBe('true'); expect(painted()).toBeGreaterThan(0);
        clickInformation(reader.root); await componentFlush(); expect(reader.state.informationState.enabled).toBe(false); expect(painted()).toBe(0);
        reader.currentInformation.value = {...reader.currentInformation.value!, preferences: {...reader.currentInformation.value!.preferences, color: 'mint'}}; await componentFlush();
        expect(reader.state.informationState.enabled).toBe(false);
        reader.currentDocument.value = model(2);
        await vi.waitFor(async () => {flushFrames(); await componentFlush(); expect(reader.state.informationState.phase).toBe('active');}, {timeout: 3000});
        reader.currentInformation.value = {...reader.currentInformation.value!, preferences: {...reader.currentInformation.value!.preferences, enabled: false}}; await componentFlush();
        expect(reader.state.informationState.enabled).toBe(false); expect(painted()).toBe(0);
        mountedApp.unmount(); mountedApp = undefined; await componentFlush();
    });
    it('toggles the current document with the configured shortcut and ignores it when disabled, repeated, untrusted or unavailable', async () => {
        nativeInformationPaint();
        const reader = mountReader(model(2), 'source', [], {information: {preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES}, available: true}});
        await componentFlush(); flushFrames(); await componentFlush();
        const press = (init: Record<string, unknown> = {}, trusted = true) => {
            const event = document.createEvent('Event'); event.initEvent('keydown', true, true);
            Object.assign(event, {key: 'h', code: 'KeyH', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false, ...init});
            Object.defineProperty(event, 'isTrusted', {value: trusted}); document.dispatchEvent(event); return event;
        };
        expect(press().defaultPrevented).toBe(false); await componentFlush(); expect(reader.state.informationState.enabled).toBe(false);
        reader.currentInformation.value = {...reader.currentInformation.value!, preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, hotkeyEnabled: true}}; await componentFlush();
        expect(press().defaultPrevented).toBe(true); await componentFlush(); expect(reader.state.informationState.enabled).toBe(true);
        for (const ignored of [press({}, false), press({repeat: true}), press({key: 'j', code: 'KeyJ'})]) expect(ignored.defaultPrevented).toBe(false);
        expect(reader.state.informationState.enabled).toBe(true);
        press(); await componentFlush(); expect(reader.state.informationState.enabled).toBe(false);
        reader.currentInformation.value = {...reader.currentInformation.value!, preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, hotkeyEnabled: false}}; await componentFlush();
        expect(press().defaultPrevented).toBe(false); expect(reader.state.informationState.enabled).toBe(false);
        reader.currentInformation.value = {...reader.currentInformation.value!, preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, hotkeyEnabled: true}, available: false}; await componentFlush();
        expect(press().defaultPrevented).toBe(false);
        reader.currentInformation.value = undefined; await componentFlush(); expect(reader.root.querySelector('.pdf-information-highlight')).toBeNull();
        mountedApp.unmount(); mountedApp = undefined; await componentFlush(); expect(press().defaultPrevented).toBe(false);
    });
});

describe('PDF reader actual Vue component reading interaction', () => {
    it('fits floating toolbar menus above short windows and back inside both horizontal edges', async () => {
        const {root} = mountReader(model(), 'bilingual', ['译文']); await componentFlush();
        Object.assign(document.defaultView!, {innerWidth: 320, innerHeight: 300});
        const trigger = root.querySelector('.pdf-zoom-control .pdf-menu-button')!;
        click(trigger); await componentFlush();
        const menu = root.querySelector('.pdf-menu-list') as HTMLElement;
        menu.parentElement!.getBoundingClientRect = () => ({top: 250} as DOMRect);
        menu.getBoundingClientRect = () => ({left: 220, right: 350, top: 260, height: 220} as DOMRect);
        win.dispatchEvent(new Event('resize'));
        expect(menu.style.bottom).toBe('calc(100% + 8px)'); expect(menu.style.maxHeight).toBe('242px'); expect(menu.style.marginLeft).toBe('-38px');
        Object.assign(document.defaultView!, {innerHeight: 800});
        menu.getBoundingClientRect = () => ({left: -20, right: 200, top: 100, height: 220} as DOMRect);
        win.dispatchEvent(new Event('resize'));
        expect(menu.style.bottom).toBe(''); expect(menu.style.maxHeight).toBe('692px'); expect(menu.style.marginLeft).toBe('28px');
    });

    it('moves native selection guards with either boundary and restores them after collapsed or released selection', async () => {
        vi.stubGlobal('Range', {END_TO_END: 2, START_TO_END: 1});
        const {root} = mountReader(model(2)); await waitForSourceTextLayers(root, 2);
        const layers = root.querySelectorAll<HTMLElement>('[data-fluentread-pdf-text]'), layer = layers[0], first = layer.querySelector('span')!;
        const second = document.createElement('span'); second.textContent = 'More original text'; layer.append(second);
        Object.defineProperties(layer, {offsetWidth: {value: 612}, offsetHeight: {value: 792}});
        first.dispatchEvent(Object.assign(new document.defaultView!.Event('pointerdown', {bubbles: true}), {button: 0}));
        let endUnchanged = false, startUnchanged = false;
        const range = {startContainer: first.firstChild!, endContainer: second.firstChild!,
            intersectsNode: (node: Node) => node === layer,
            compareBoundaryPoints: (kind: number) => kind === 2 ? Number(!endUnchanged) : Number(!startUnchanged),
            cloneRange: () => ({...range})};
        selection = {rangeCount: 1, isCollapsed: false, getRangeAt: () => range};
        const changed = () => document.dispatchEvent(new document.defaultView!.Event('selectionchange'));
        changed(); const guard = layer.querySelector<HTMLElement>('[data-fluentread-pdf-selection-guard]')!;
        expect(guard.style.width).toBe('612px'); expect(guard.style.height).toBe('792px'); expect(second.nextSibling).toBe(guard);
        expect(layers[1].classList.contains('selecting')).toBe(false);
        endUnchanged = true; changed(); expect(guard.nextSibling).toBe(first);
        endUnchanged = false; startUnchanged = true; changed(); expect(guard.nextSibling).toBe(first);
        startUnchanged = false; Object.assign(range, {endContainer: second}); changed(); expect(second.nextSibling).toBe(guard);
        selection.isCollapsed = true; changed(); expect(layer.lastElementChild).toBe(guard); expect(guard.style.width).toBe('');
        document.dispatchEvent(new document.defaultView!.Event('pointerup')); expect(layer.classList.contains('selecting')).toBe(false);
    });

    it('restores exact material paragraphs in readable mode and resolves only the live selected source', async () => {
        const {root, state, viewport} = mountReader(model(), 'translated', ['译文'], {presentation: 'readable'}); await componentFlush();
        const exposed = mountedApp._instance.subTree.component.exposed;
        const paragraph = root.querySelector<HTMLElement>('[data-pdf-segment-index="0"]')!;
        viewport.getBoundingClientRect = () => ({left: 0, top: 0, right: 920, bottom: 600, width: 920, height: 600} as DOMRect);
        paragraph.getBoundingClientRect = () => ({top: 300 - viewport.scrollTop, bottom: 340 - viewport.scrollTop, height: 40} as DOMRect);
        const pending = exposed.resumeLocation(0);
        for (let attempt = 0; attempt < 6; attempt++) {await componentFlush(); flushFrames();}
        expect(await pending).toBe(true); expect(viewport.scrollTop).toBe(276);
        const range = {startContainer: paragraph.firstChild, endContainer: paragraph.firstChild, collapsed: false} as unknown as Range;
        expect(exposed.resolveMaterialSelection(range)).toBe(0);
        paragraph.setAttribute('data-pdf-source-text', 'stale source');
        expect(exposed.resolveMaterialSelection(range)).toBeUndefined();
        const refused = exposed.resumeLocation(0);
        for (let attempt = 0; attempt < 14; attempt++) {await componentFlush(); flushFrames();}
        expect(await refused).toBe(false);
        mountedApp.unmount(); mountedApp = undefined; expect(exposed.resolveMaterialSelection(range)).toBeUndefined();
        expect(state.fullPassage).toBeUndefined();
    });

    it('uses the style switch and full-passage close button without retaining highlight or dialog state', async () => {
        const {root, state} = mountReader(model(), 'bilingual', ['完整译文']); await componentFlush();
        click(root.querySelector('.pdf-style > button')); await componentFlush();
        const input = root.querySelector('.pdf-style-switch input') as HTMLInputElement;
        input.checked = false; input.dispatchEvent(new document.defaultView!.Event('change')); await componentFlush();
        expect(state.hoverHighlight).toBe(false); expect(JSON.parse(storage.get('fluentread.pdfReader.textStyle')!).highlight).toBe(false);
        click(root.querySelector('.pdf-style > button')); await componentFlush(); expect(state.openMenu).toBeNull();
        await state.openFullPassage(1, 0); await componentFlush();
        const dialog = root.querySelector('dialog')!; expect(dialog.hasAttribute('open')).toBe(true);
        click(dialog.querySelector('header button')); await componentFlush(); expect(dialog.hasAttribute('open')).toBe(false);
    });

    it.each([60, 120])('preserves page %i through narrow 120-page reading mode switches before the browser clamps a shorter document', async pageNumber => {
        const translations = Array.from({length: 120}, () => '完整长译文。'.repeat(200));
        const {root, viewport, state, currentMode, currentPresentation} = mountReader(model(120), 'bilingual', translations, {presentation: 'readable'});
        await componentFlush();
        // 窄屏下原文页高约 474px，短于 600px 视口；滚动到底时页码仍须报告末页。
        Object.assign(viewport, {clientWidth: 390});
        const extent = () => Math.max(0, Number.parseFloat((root.querySelector('.pdf-page-list') as HTMLElement).style.height) - viewport.clientHeight);
        let top = 0;
        // 模拟浏览器对布局更新后的 scrollTop 自动限制；Linkedom 不提供真实滚动几何。
        Object.defineProperty(viewport, 'scrollTop', {configurable: true, get: () => {top = Math.max(0, Math.min(top, extent())); return top;}, set: value => {top = Math.max(0, Math.min(Number(value), extent()));}});
        resizeCallback!([{target: viewport, contentRect: {} as DOMRectReadOnly, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: []}], {} as ResizeObserver);
        const measureResidentText = async (height = 1500) => {
            const sheets = [...root.querySelectorAll('[data-pdf-reading-page]')];
            for (const sheet of sheets) sheet.getBoundingClientRect = () => ({height} as DOMRect);
            resizeCallback!(sheets.map(target => ({target, contentRect: {} as DOMRectReadOnly, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: []})), {} as ResizeObserver);
            await componentFlush(); flushFrames(); await componentFlush();
        };
        await measureResidentText();
        state.jumpTo(pageNumber); await componentFlush(); await measureResidentText();
        expect(state.currentPage).toBe(pageNumber);
        const before = viewport.scrollTop;
        currentMode.value = 'translated'; await componentFlush(); await measureResidentText(200); flushFrames(); await componentFlush();
        if (pageNumber === 120) expect(extent()).toBeLessThan(before);
        expect(state.currentPage).toBe(pageNumber);
        expect(root.querySelector(`.pdf-page-row[data-page-number="${pageNumber}"]`)).toBeTruthy();
        for (const mode of ['bilingual', 'source', 'translated', 'source', 'bilingual'] as const) {
            currentMode.value = mode; await componentFlush(); flushFrames(); await componentFlush();
            expect(state.currentPage, mode).toBe(pageNumber);
            expect((root.querySelector('.pdf-page-navigation input') as HTMLInputElement).value).toBe(String(pageNumber));
            expect(root.querySelector(`.pdf-page-row[data-page-number="${pageNumber}"]`)).toBeTruthy();
        }
        for (const presentation of ['layout', 'readable'] as const) {
            currentPresentation.value = presentation; await componentFlush(); flushFrames(); await componentFlush();
            expect(state.currentPage).toBe(pageNumber);
            expect(root.querySelector(`.pdf-page-row[data-page-number="${pageNumber}"]`)).toBeTruthy();
        }
        expect(root.querySelectorAll('.pdf-page-row').length).toBeLessThanOrEqual(5);
    });

    it('displays a rotated formula with its canonical aspect and readable natural width', async () => {
        const doc = model();
        if (doc.binary?.kind === 'pdf') Object.assign(doc.binary.pages[0], {rotation: 90, width: 792, height: 612, preservedRegions: [{id: 'formula', kind: 'formula', x: 50, y: 300, width: 200, height: 30}]});
        pdfPage.getViewport.mockImplementation(({scale}: {scale: number}) => ({width: 792 * scale, height: 612 * scale, scale, rotation: 90}));
        const {root, state} = mountReader(doc, 'bilingual', ['译文'], {presentation: 'readable'});
        await vi.waitFor(() => expect(root.querySelector('[data-pdf-region-id="pdf-1-region-formula"] canvas')).toBeTruthy());
        const host = root.querySelector('.pdf-region-canvas') as HTMLElement;
        const rect = JSON.parse(root.querySelector('figure[data-pdf-region-id="pdf-1-region-formula"]')!.getAttribute('data-pdf-source-rect')!);
        expect(rect.x).toBeLessThanOrEqual(50); expect(rect.y).toBeLessThanOrEqual(300);
        expect(rect.x + rect.width).toBeGreaterThanOrEqual(250); expect(rect.y + rect.height).toBeGreaterThanOrEqual(330);
        expect(host.style.width).toBe(`${rect.width * 1.5}px`); expect(host.style.getPropertyValue('aspectRatio')).toBe(`${rect.width} / ${rect.height}`);
        expect(root.querySelector('[data-pdf-resource="region"]')!.getAttribute('data-pdf-source-rect')).toBe(JSON.stringify(rect));
        state.zoom = '1.5'; await componentFlush();
        expect(host.style.width).toBe(`${rect.width * 1.5 * 1.5}px`); expect(host.style.getPropertyValue('aspectRatio')).toBe(`${rect.width} / ${rect.height}`);
        expect(root.querySelector('[data-pdf-resource="source"]')).toBeNull();
    });

    it('keeps the same visible paragraph at the same viewport offset when an earlier paragraph expands and when zoom changes', async () => {
        const doc = model();
        doc.segments = [...doc.segments, {id: 1, source: 'Second original paragraph'}];
        if (doc.binary?.kind === 'pdf') {doc.binary.pages[0].blocks.push({...pageModel(2).blocks[0], segmentIndex: 1}); doc.binary.pages[0].segmentIndexes.push(1);}
        const {root, viewport, state, currentTranslations} = mountReader(doc, 'translated', ['short', 'Reading this second paragraph'], {presentation: 'readable'});
        await componentFlush();
        const sheet = root.querySelector('[data-pdf-reading-page="1"]') as HTMLElement;
        const first = root.querySelector('[data-pdf-segment-index="0"]') as HTMLElement;
        const second = root.querySelector('[data-pdf-segment-index="1"]') as HTMLElement;
        const factor = () => Number.parseFloat(sheet.style.getPropertyValue('--pdf-reading-font-size')) / 16;
        const firstHeight = () => (first.textContent!.length > 100 ? 400 : 40) * factor();
        viewport.getBoundingClientRect = () => ({top: 0, bottom: 600, height: 600} as DOMRect);
        sheet.getBoundingClientRect = () => ({top: 80 - viewport.scrollTop, height: firstHeight() + 264} as DOMRect);
        first.getBoundingClientRect = () => ({top: 100 - viewport.scrollTop, bottom: 100 + firstHeight() - viewport.scrollTop, height: firstHeight()} as DOMRect);
        second.getBoundingClientRect = () => ({top: 120 + firstHeight() - viewport.scrollTop, bottom: 220 + firstHeight() - viewport.scrollTop, height: 100} as DOMRect);
        resizeCallback!([{target: sheet, contentRect: {} as DOMRectReadOnly, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: []}], {} as ResizeObserver);
        await componentFlush(); viewport.scrollTop = 110; state.scheduleViewport(); flushFrames(); await componentFlush();
        const before = second.getBoundingClientRect().top; expect(before).toBe(50);
        currentTranslations.value = ['首段增加到原来数倍长。'.repeat(100), 'Reading this second paragraph'];
        await componentFlush(); flushFrames(); await componentFlush();
        expect(second.getBoundingClientRect().top).toBe(before); expect(state.currentPage).toBe(1);
        state.zoom = '1.5'; await componentFlush(); flushFrames(); await componentFlush();
        expect(second.getBoundingClientRect().top).toBe(before); expect(state.currentPage).toBe(1);
        mountedApp.unmount(); mountedApp = undefined; await componentFlush(); expect(frames.size).toBe(0);
    });

    it('keeps actual plan source-control crops identical to the DOM and redraws only when their geometry or identity changes', async () => {
        const actual = actualControlModel(18);
        const {root, state, currentTranslations} = mountReader(actual.document, 'bilingual', actual.translations, {presentation: 'readable'});
        await vi.waitFor(() => expect(root.querySelector('.pdf-page-row')?.getAttribute('data-render-state')).toBe('ready'));
        await componentFlush(); flushFrames(); await componentFlush();
        expect(root.querySelectorAll('[data-pdf-resource="region"]')).toHaveLength(0);
        const firstSource = canvases.find(canvas => canvas.getAttribute('data-pdf-resource') === 'source')!;
        const initialRenders = pdfPage.render.mock.calls.length;
        const changed = [...actual.translations]; changed[244] = actual.document.segments[244].source;
        currentTranslations.value = changed;
        await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(root.querySelectorAll('[data-pdf-resource="region"]')).toHaveLength(1));
        const figure = root.querySelector('figure[data-pdf-region-id]')!;
        const crop = figure.querySelector('[data-pdf-resource="region"]')!;
        expect(crop.getAttribute('data-pdf-region-id')).toBe(figure.getAttribute('data-pdf-region-id'));
        expect(crop.getAttribute('data-pdf-source-rect')).toBe(figure.getAttribute('data-pdf-source-rect'));
        expect(firstSource).toMatchObject({width: 0, height: 0});
        expect(pdfPage.render).toHaveBeenCalledTimes(initialRenders + 1);
        const geometryRenders = pdfPage.render.mock.calls.length;
        const retainedSource = root.querySelector('[data-pdf-resource="source"]');
        const updated = [...changed]; updated[245] += '追加校订。'; currentTranslations.value = updated;
        await componentFlush(); flushFrames(); await componentFlush();
        expect(root.querySelector('[data-pdf-segment-index="245"]')!.textContent).toBe(actual.document.segments[245].source + updated[245]);
        expect(pdfPage.render).toHaveBeenCalledTimes(geometryRenders);
        expect(root.querySelector('[data-pdf-resource="source"]')).toBe(retainedSource);
        expect(figure.querySelector('[data-pdf-resource="region"]')).toBe(crop);
        currentTranslations.value = actual.translations;
        await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(pdfPage.render).toHaveBeenCalledTimes(geometryRenders + 1));
        expect(root.querySelectorAll('[data-pdf-resource="region"]')).toHaveLength(0);
        expect(crop).toMatchObject({width: 0, height: 0});
        expect(state.residentIndexes).toHaveLength(1);
        expect(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS);
    });

    it('cancels a late readable crop job when the actual source39 C1 target changes its region set', async () => {
        const actual = actualControlModel(39), pending = deferred<void>(), cancel = vi.fn();
        pdfPage.render.mockImplementationOnce(() => ({promise: pending.promise, cancel}));
        const {root, currentTranslations} = mountReader(actual.document, 'bilingual', actual.translations, {presentation: 'readable'});
        await vi.waitFor(() => expect(pdfPage.render).toHaveBeenCalledOnce());
        const staleSource = canvases[0];
        const changed = [...actual.translations]; changed[502] = '实际校订后的恒等映射Γ'; currentTranslations.value = changed;
        await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(pdfPage.render).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(root.querySelector('.pdf-page-row')?.getAttribute('data-render-state')).toBe('ready'));
        expect(cancel).toHaveBeenCalled(); expect(staleSource).toMatchObject({width: 0, height: 0});
        expect(root.querySelectorAll('[data-pdf-resource="region"]')).toHaveLength(0);
        expect(root.querySelector('[data-pdf-segment-index="502"]')!.textContent).toBe(actual.document.segments[502].source + changed[502]);
        const currentSource = root.querySelector('[data-pdf-resource="source"]');
        pending.resolve(); await componentFlush(); flushFrames(); await componentFlush();
        expect(root.querySelector('[data-pdf-resource="source"]')).toBe(currentSource);
        expect(root.querySelectorAll('[data-pdf-resource="region"]')).toHaveLength(0);
        expect(pdfPage.render).toHaveBeenCalledTimes(2);
    });

    it('renders complete selectable HTML, preserves original graph regions and updates translations without redrawing original PDF pages', async () => {
        const doc = model(2);
        if (doc.binary?.kind === 'pdf') doc.binary.pages[0].preservedRegions = [{id: 'graph', kind: 'figure', x: 20, y: 200, width: 400, height: 300}];
        const full = '长译文完整显示，不缩小也不裁剪。'.repeat(200);
        const {root, viewport, state, currentTranslations} = mountReader(doc, 'bilingual', [full, 'second translation'], {presentation: 'readable'});
        await vi.waitFor(() => expect(root.querySelector('[data-pdf-region-id="pdf-1-region-graph"] canvas')).toBeTruthy());
        const paragraph = root.querySelector('[data-pdf-segment-index="0"]')!;
        expect(paragraph.querySelector('.pdf-reflow-source')!.textContent).toBe('Source 1'); expect(paragraph.textContent).toBe('Source 1' + full); expect(paragraph.getAttribute('data-pdf-source-text')).toBe('Source 1');
        expect(root.querySelectorAll('[data-fluentread-pdf-text]')).toHaveLength(0);
        const draws = pdfPage.render.mock.calls.length;
        const original = root.querySelector('[data-pdf-resource="source"]');
        currentTranslations.value = [full + '末尾仍然可读。', 'second translation'];
        await componentFlush(); flushFrames(); await componentFlush();
        expect(root.querySelector('[data-pdf-segment-index="0"]')!.textContent).toBe('Source 1' + full + '末尾仍然可读。');
        expect(pdfPage.render).toHaveBeenCalledTimes(draws); expect(root.querySelector('[data-pdf-resource="source"]')).toBe(original);
        const sheet = root.querySelector('[data-pdf-reading-page="1"]') as HTMLElement;
        let height = 1500; sheet.getBoundingClientRect = () => ({height} as DOMRect);
        resizeCallback!([{target: sheet, contentRect: {} as DOMRectReadOnly, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: []}], {} as ResizeObserver); await componentFlush();
        // 重排阅读的行高取实测的阅读页高度：首行 12 + 1500，第二页顶部 1524，跳页停在页顶上方 6px。
        expect(state.layouts[0]).toMatchObject({top: 12, rowHeight: 1500}); expect(state.layouts[1].top).toBe(1524);
        state.jumpTo(2); await componentFlush(); expect(viewport.scrollTop).toBe(1518);
        height = 3000; resizeCallback!([{target: sheet, contentRect: {} as DOMRectReadOnly, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: []}], {} as ResizeObserver); await componentFlush();
        expect(state.layouts[0]).toMatchObject({top: 12, rowHeight: 3000}); expect(state.layouts[1].top).toBe(3024);
        expect(state.currentPage).toBe(2); expect(viewport.scrollTop).toBe(3024);
        expect(canvases.filter(canvas => canvas.width > 0).reduce((sum, canvas) => sum + canvas.width * canvas.height, 0)).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS * 2);
    });

    it('overlays positioned selectable translation blocks on the original layout, shows spinners only while translating, and updates text without redrawing any page', async () => {
        const doc = model();
        doc.segments = [...doc.segments, {id: 1, source: 'Second original paragraph'}];
        if (doc.binary?.kind === 'pdf') {doc.binary.pages[0].blocks.push({...pageModel(2).blocks[0], y: 300}); doc.binary.pages[0].segmentIndexes.push(1);}
        const {root, currentTranslations, currentTranslating, state} = mountReader(doc, 'bilingual', ['第一段译文', ''], {translating: true});
        await vi.waitFor(() => expect(root.querySelector('.pdf-page-column.translated [data-pdf-resource="translation"]')).toBeTruthy());
        await componentFlush();
        // 920px 视口并排两栏：缩放 = (920 − 三道 12px 间距) / 2 / 612；译文层本身仍使用 PDF 页坐标。
        const s = (920 - 36) / 2 / 612;
        expect(state.scale).toBeCloseTo(s, 12); expect(root.querySelector('.pdf-layout-viewer')!.getAttribute('data-pdf-presentation')).toBe('layout');
        expect(root.querySelector('.pdf-reading-sheet')).toBeNull(); expect(root.querySelector('.pdf-reading-continuation')).toBeNull(); expect(root.querySelector('.pdf-selection-hint')).toBeNull();
        expect(root.querySelector('.pdf-page-row-heading')).toBeNull(); expect(root.querySelector('figcaption')).toBeNull();
        const row = root.querySelector('.pdf-page-row[data-page-number="1"]') as HTMLElement;
        expect(row.style.top).toBe('12px'); expect(Number.parseFloat(row.style.height)).toBeCloseTo(792 * s, 8);
        expect(Number.parseFloat((root.querySelector('.pdf-page-list') as HTMLElement).style.height)).toBeCloseTo(12 + 792 * s + 12, 8);
        const layer = root.querySelector('.pdf-page-column.translated .pdf-translation-layer[data-fluentread-pdf-translation][data-pdf-reading-page="1"]') as HTMLElement;
        expect(layer.style.width).toBe('612px'); expect(layer.style.height).toBe('792px'); expect(layer.style.getPropertyValue('transform') || '').toBe('');
        const block = (index: number) => layer.querySelector(`.pdf-translation-block[data-pdf-segment-index="${index}"]`) as HTMLElement | null;
        const spinner = (index: number) => layer.querySelector(`.pdf-translation-spinner[data-pdf-pending-segment="${index}"]`) as HTMLElement | null;
        const first = block(0)!;
        expect(first.getAttribute('data-pdf-source-id')).toBe('pdf-1-segment-0'); expect(first.getAttribute('data-pdf-source-text')).toBe('Source 1'); expect(first.getAttribute('data-pdf-role')).toBe('text');
        expect(first.textContent).toBe('第一段译文');
        expect([...first.querySelectorAll('.pdf-translation-text > span')].map(line => line.textContent)).toEqual(['第一段译文']);
        // 两行段落保持原栏宽；高度可借用到下一段（y=300）上方 1.5pt 处。
        expect(first.style.left).toBe('50px'); expect(first.style.top).toBe('70px'); expect(first.style.width).toBe('200px'); expect(first.style.height).toBe('228.5px');
        expect((first.querySelector('.pdf-translation-text') as HTMLElement).style.getPropertyValue('fontSize')).toBe('12px');
        expect(layer.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="0"]')).toHaveLength(1);
        expect(block(1)).toBeNull(); expect(layer.querySelectorAll('.pdf-translation-block')).toHaveLength(1);
        const pending = spinner(1)!;
        expect(pending.getAttribute('role')).toBe('status'); expect(spinner(0)).toBeNull(); expect(layer.querySelectorAll('.pdf-translation-spinner')).toHaveLength(1);
        expect(pending.style.left).toBe('252px'); expect(pending.style.top).toBe('312px');
        currentTranslating.value = false; await componentFlush(); expect(layer.querySelector('.pdf-translation-spinner')).toBeNull(); expect(block(0)).toBe(first);
        currentTranslating.value = true; await componentFlush(); expect(spinner(1)).toBeTruthy();
        // 译文页是原页像素的一次复制；悬停译文段落时在原文页同一矩形上高亮。
        const source = root.querySelector('.pdf-page-column:not(.translated) [data-pdf-resource="source"]') as HTMLCanvasElement;
        const translation = root.querySelector('.pdf-page-column.translated [data-pdf-resource="translation"]') as HTMLCanvasElement;
        expect(translation).not.toBe(source); expect(translation.getContext('2d')!.drawImage).toHaveBeenCalledWith(source, 0, 0); expect(translation.getContext('2d')!.fillText).not.toHaveBeenCalled();
        first.dispatchEvent(new document.defaultView!.Event('pointerenter')); await componentFlush();
        const mark = root.querySelector('.pdf-page-column:not(.translated) .pdf-source-highlight') as HTMLElement;
        expect(mark.style.left).toBe('47px'); expect(mark.style.top).toBe('67px'); expect(mark.style.width).toBe('206px'); expect(mark.style.height).toBe('46px');
        layer.dispatchEvent(new document.defaultView!.Event('pointerleave')); await componentFlush(); expect(root.querySelector('.pdf-source-highlight')).toBeNull();
        const draws = pdfPage.render.mock.calls.length, viewports = pdfPage.getViewport.mock.calls.length, textLayers = ports.textLayers.length, allocated = canvases.length;
        expect(draws).toBe(1);
        currentTranslations.value = ['第一段译文已经更新', '第二段译文']; await componentFlush(); flushFrames(); await componentFlush();
        expect(block(0)).toBe(first); expect(first.textContent).toBe('第一段译文已经更新');
        expect(block(1)!.textContent).toBe('第二段译文'); expect(block(1)!.getAttribute('data-pdf-source-id')).toBe('pdf-1-segment-1'); expect(block(1)!.getAttribute('data-pdf-source-text')).toBe('Second original paragraph');
        expect(block(1)!.style.top).toBe('300px'); expect(block(1)!.style.height).toBe('490.5px'); expect(layer.querySelector('.pdf-translation-spinner')).toBeNull();
        // 与原文相同的“译文”既不替换段落，也不算等待中。
        currentTranslations.value = ['Source 1', '第二段译文再次更新']; await componentFlush(); flushFrames(); await componentFlush();
        expect(block(0)).toBeNull(); expect(spinner(0)).toBeNull(); expect(block(1)!.textContent).toBe('第二段译文再次更新');
        expect(pdfPage.render).toHaveBeenCalledTimes(draws); expect(pdfPage.getViewport).toHaveBeenCalledTimes(viewports); expect(ports.textLayers).toHaveLength(textLayers); expect(canvases).toHaveLength(allocated);
        expect(ports.getDocument).toHaveBeenCalledOnce();
        expect(root.querySelector('.pdf-page-column.translated [data-pdf-resource="translation"]')).toBe(translation); expect(root.querySelector('.pdf-page-column:not(.translated) [data-pdf-resource="source"]')).toBe(source);
        expect(translation.width).toBeGreaterThan(0); expect(translation.getContext('2d')!.fillText).not.toHaveBeenCalled(); expect(root.querySelector('.pdf-page-row')!.getAttribute('data-render-state')).toBe('ready');
    });

    it.each([0, 90, 180, 270])('keeps table erasure and translation inside the original cell at %i degrees and after zoom', async rotation => {
        const doc = model();
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        const page = doc.binary.pages[0];
        Object.assign(page, {rotation, width: rotation === 90 || rotation === 270 ? 792 : 612, height: rotation === 90 || rotation === 270 ? 612 : 792});
        page.blocks[0] = {...page.blocks[0], x: 10, y: 20, width: 30, height: 10, lineCount: 1, fontSize: 8, lineHeight: 8, kind: 'table', cellBounds: {x: 9, y: 19, width: 32, height: 12},
            lines: [{x: 8, y: 18, width: 36, height: 14, text: 'Source cell'}, {x: 70, y: 20, width: 10, height: 8, text: 'Clipped glyph'}]};
        const before = JSON.stringify(page);
        const {root, state, currentTranslations} = mountReader(doc, 'translated', ['Translated table cell']);
        await componentFlush();
        for (const zoom of ['1', '1.5']) {
            state.zoom = zoom; await componentFlush();
            const block = root.querySelector('.pdf-translation-block') as HTMLElement;
            const erase = root.querySelector('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="0"]') as HTMLElement;
            expect(root.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="0"]')).toHaveLength(1);
            expect(erase.style.left).toBe('9.5px'); expect(erase.style.top).toBe('19.5px');
            expect(erase.style.width).toBe('31px'); expect(erase.style.height).toBe('11px');
            expect(block.style.width).toBe('30px'); expect(block.style.height).toBe('10px');
        }
        currentTranslations.value = ['校订后的表格译文']; await componentFlush();
        expect(root.querySelector('.pdf-translation-block')!.textContent).toBe('校订后的表格译文');
        expect(JSON.stringify(page)).toBe(before);
    });

    it('lays out layout-presentation rows with 12px gutters, side by side from 900px and stacked below it', async () => {
        const {root, viewport, state, currentMode} = mountReader(model(3), 'bilingual', ['甲', '乙', '丙']); await componentFlush();
        const resize = async (clientWidth: number) => {Object.assign(viewport, {clientWidth}); resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames(); await componentFlush();};
        const stage = () => (root.querySelector('.pdf-page-row[data-page-number="1"] .pdf-page-stage') as HTMLElement).getAttribute('class')!.split(/\s+/);
        const total = () => Number.parseFloat((root.querySelector('.pdf-page-list') as HTMLElement).style.height);
        const expectRows = (rowHeight: number) => state.layouts.forEach((layout: {top: number; rowHeight: number}, index: number) => {expect(layout.top).toBeCloseTo(12 + index * (rowHeight + 12), 8); expect(layout.rowHeight).toBeCloseTo(rowHeight, 8);});
        await resize(900);
        const wide = (900 - 36) / 2 / 612;
        expect(state.stackedBilingual).toBe(false); expect(state.scale).toBeCloseTo(wide, 12); expect(stage()).not.toContain('stacked'); expect(stage()).not.toContain('single');
        expectRows(792 * wide); expect(total()).toBeCloseTo(3 * 792 * wide + 48, 8);
        const second = root.querySelector('.pdf-page-row[data-page-number="2"]') as HTMLElement;
        expect(second.style.top).toBe(`${state.layouts[1].top}px`); expect(second.style.height).toBe(`${state.layouts[1].rowHeight}px`);
        expect((second.querySelector('.pdf-page-stage') as HTMLElement).style.getPropertyValue('--pdf-page-width')).toBe(`${612 * wide}px`);
        await resize(899);
        const narrow = (899 - 24) / 612;
        expect(state.stackedBilingual).toBe(true); expect(state.scale).toBeCloseTo(narrow, 12); expect(stage()).toContain('stacked');
        expectRows(792 * narrow * 2 + 12); expect(total()).toBeCloseTo(3 * (792 * narrow * 2 + 12) + 48, 8);
        currentMode.value = 'translated'; await componentFlush(); flushFrames(); await componentFlush();
        expect(state.stackedBilingual).toBe(false); expect(stage()).toContain('single'); expect(state.scale).toBeCloseTo(narrow, 12);
        expectRows(792 * narrow); expect(total()).toBeCloseTo(3 * 792 * narrow + 48, 8);
        currentMode.value = 'source'; await componentFlush(); flushFrames(); await componentFlush();
        expectRows(792 * narrow); expect(total()).toBeCloseTo(3 * 792 * narrow + 48, 8);
    });

    it('defaults to the original layout, emits the presentation choice, keeps long translations whole in both presentations and reports page changes', async () => {
        const full = '完整译文'.repeat(1000);
        const {root, currentMode, currentPresentation, presentations, pageChanges, state} = mountReader(model(3), 'translated', [full, '', ''], {translating: true});
        await vi.waitFor(() => expect(root.querySelector('[data-pdf-resource="translation"]')).toBeTruthy()); await componentFlush();
        expect(currentPresentation.value).toBeUndefined(); expect(state.presentation).toBe('layout'); expect(root.querySelector('.pdf-layout-viewer')!.getAttribute('data-pdf-presentation')).toBe('layout');
        const menu = () => root.querySelector('.pdf-presentation-control.pdf-menu') as HTMLElement;
        expect(root.querySelector('select')).toBeNull(); expect(menu().querySelector('.pdf-menu-list')).toBeNull();
        expect(menu().querySelector('.pdf-menu-button')!.textContent).toBe('document.pdfReading.layoutPresentation');
        click(menu().querySelector('.pdf-menu-button')); await componentFlush();
        expect([...menu().querySelectorAll('ul.pdf-menu-list[role="listbox"] > li > button[role="option"]')].map(option => option.getAttribute('data-value'))).toEqual(['layout', 'readable']);
        click(menu().querySelector('.pdf-menu-button')); await componentFlush(); expect(menu().querySelector('.pdf-menu-list')).toBeNull();
        // 仅译文：译文画布就是页面画布，没有原文栏与原文文字层；放不下的长译文标记溢出但文字完整。
        expect(root.querySelector('[data-pdf-resource="source"]')).toBeNull(); expect(root.querySelector('[data-fluentread-pdf-text]')).toBeNull(); expect(root.querySelectorAll('.pdf-page-column')).toHaveLength(root.querySelectorAll('.pdf-page-column.translated').length);
        const overlay = root.querySelector('.pdf-translation-layer[data-pdf-reading-page="1"] .pdf-translation-block[data-pdf-segment-index="0"]') as HTMLElement;
        expect(overlay.textContent).toBe(full); expect(overlay.getAttribute('class')!.split(/\s+/)).toContain('overflowing');
        expect(root.querySelector('.pdf-translation-layer[data-pdf-reading-page="2"] .pdf-translation-spinner[data-pdf-pending-segment="1"]')).toBeTruthy();
        expect(root.querySelector('.pdf-translation-layer[data-pdf-reading-page="2"] .pdf-translation-block')).toBeNull();
        expect(pageChanges).toEqual([1]);
        state.jumpTo(3); await componentFlush(); state.jumpTo(3); await componentFlush();
        expect(pageChanges).toEqual([1, 3]); expect(state.currentPage).toBe(3);
        state.jumpTo(1); await componentFlush(); expect(pageChanges).toEqual([1, 3, 1]);
        const choose = async (value: string) => {click(menu().querySelector('.pdf-menu-button')); await componentFlush(); click(menu().querySelector(`button[data-value="${value}"]`)); await componentFlush(); flushFrames(); await componentFlush(); expect(menu().querySelector('.pdf-menu-list')).toBeNull();};
        // 选择当前已选的显示方式只收起菜单，不重复发出事件。
        await choose('layout'); expect(presentations).toEqual([]);
        await choose('readable'); expect(menu().querySelector('.pdf-menu-button')!.textContent).toBe('document.pdfReading.readablePresentation');
        expect(presentations).toEqual(['readable']); expect(currentPresentation.value).toBe('readable'); expect(root.querySelector('.pdf-layout-viewer')!.getAttribute('data-pdf-presentation')).toBe('readable');
        expect(root.querySelector('.pdf-translation-layer')).toBeNull(); expect(root.querySelector('.pdf-reading-continuation')).toBeNull();
        expect(root.querySelector('.pdf-reading-sheet[data-pdf-reading-page="1"] [data-pdf-segment-index="0"]')!.textContent).toBe(full);
        expect(root.querySelector('.pdf-reading-sheet[data-pdf-reading-page="2"] [data-pdf-segment-index="1"] .pdf-translation-spinner.inline')).toBeTruthy();
        await choose('layout');
        expect(presentations).toEqual(['readable', 'layout']); expect(currentPresentation.value).toBe('layout'); expect(root.querySelector('.pdf-reading-sheet')).toBeNull();
        await vi.waitFor(() => expect(root.querySelector('.pdf-page-row[data-page-number="1"] [data-pdf-resource="translation"]')).toBeTruthy());
        expect(root.querySelector('.pdf-translation-block[data-pdf-segment-index="0"]')!.textContent).toBe(full);
        currentPresentation.value = 'readable'; await componentFlush(); flushFrames(); await componentFlush();
        expect(state.presentation).toBe('readable'); expect(presentations).toEqual(['readable', 'layout']); expect(root.querySelector('.pdf-reading-sheet')).toBeTruthy();
        currentMode.value = 'source'; await componentFlush(); flushFrames(); await componentFlush();
        expect(root.querySelector('.pdf-presentation-control')).toBeTruthy(); expect(root.querySelector('.pdf-reading-sheet')).toBeTruthy(); expect(root.querySelector('.pdf-translation-layer')).toBeNull(); expect(root.querySelector('.pdf-page-column.translated')).toBeNull();
        expect(pageChanges).toEqual([1, 3, 1]);
    });

    it('preserves a page-number draft across queued scrolling, then resumes the visible counter after commit', async () => {
        const {root, viewport, state} = mountReader(model(120)); await componentFlush();
        const input = root.querySelector('.pdf-page-navigation input') as HTMLInputElement;
        const event = (name: string, key?: string) => {const value = new document.defaultView!.Event(name); if (key) Object.assign(value, {key}); input.dispatchEvent(value);};
        state.jumpTo(60); state.jumpTo(120); await componentFlush();
        event('focus'); input.value = '1'; event('input');
        viewport.dispatchEvent(new document.defaultView!.Event('scroll')); flushFrames(); await componentFlush();
        expect(state.currentPage).toBe(120); expect(input.value).toBe('1');
        event('keydown', 'Enter'); await componentFlush();
        expect(state.currentPage).toBe(1); expect(input.value).toBe('1'); expect(viewport.scrollTop).toBe(6);
        viewport.scrollTop = state.layouts[59].top; viewport.dispatchEvent(new document.defaultView!.Event('scroll')); flushFrames(); await componentFlush();
        expect(state.currentPage).toBe(60); expect(input.value).toBe('60');
        for (const [draft, commit, expected] of [['0', 'change', 1], ['999', 'blur', 120], ['not-a-page', 'keydown', 120]] as const) {
            input.value = draft; event('input'); event(commit, commit === 'keydown' ? 'Enter' : undefined); await componentFlush();
            expect(state.currentPage).toBe(expected); expect(input.value).toBe(String(expected));
        }
    });

    it('recovers a failed page through its retry button and handles native page and zoom controls without losing a drag origin', async () => {
        const getPage = vi.fn(async () => pdfPage).mockRejectedValueOnce(new Error('temporary page failure'));
        ports.getDocument.mockReturnValueOnce({promise: Promise.resolve({getPage}), destroy});
        const {root, state} = mountReader(model(10));
        await vi.waitFor(() => expect(root.querySelector('.pdf-page-error')).toBeTruthy());
        expect(root.querySelector('.pdf-page-error')!.textContent).toContain('temporary page failure');
        root.querySelector('.pdf-page-error button')!.dispatchEvent(new document.defaultView!.Event('click'));
        await vi.waitFor(() => expect(root.querySelector('[data-pdf-page-number="1"] span')).toBeTruthy());
        const buttons = root.querySelectorAll('.pdf-page-navigation button');
        buttons[1].dispatchEvent(new document.defaultView!.Event('click')); await componentFlush(); expect(state.currentPage).toBe(2);
        buttons[0].dispatchEvent(new document.defaultView!.Event('click')); await componentFlush(); expect(state.currentPage).toBe(1);
        const input = root.querySelector('.pdf-page-navigation input') as HTMLInputElement;
        input.value = '3'; input.dispatchEvent(new document.defaultView!.Event('input')); input.dispatchEvent(new document.defaultView!.Event('change'));
        await componentFlush(); expect(state.currentPage).toBe(3);
        const menu = root.querySelector('.pdf-zoom-control .pdf-menu') as HTMLElement; const menuButton = menu.querySelector('.pdf-menu-button') as HTMLElement;
        const pick = async (value: string) => {click(menuButton); await componentFlush(); click(menu.querySelector(`button[data-value="${value}"]`)); await componentFlush();};
        expect(root.querySelector('select')).toBeNull(); expect(menu.querySelector('.pdf-menu-list')).toBeNull(); expect(menuButton.getAttribute('aria-label')).toBe('document.pdfReading.zoomLabel');
        click(menuButton); await componentFlush();
        expect([...menu.querySelectorAll('ul.pdf-menu-list[role="listbox"] > li > button[role="option"]')].map(option => option.getAttribute('data-value'))).toEqual(['fit', 'page', '0.5', '0.75', '1', '1.25', '1.5', '2', '3']);
        click(menuButton); await componentFlush(); expect(menu.querySelector('.pdf-menu-list')).toBeNull();
        expect(root.querySelector('.pdf-selection-hint')).toBeNull(); expect(root.querySelector('.pdf-presentation-control')).toBeTruthy(); expect(root.querySelector('.pdf-style')).toBeTruthy();
        // 适合宽度：(920 − 24) / 612 ≈ 1.46；＋ 进到下一档 150%，− 退到 125%；适合页面受 600px 视口高度限制。
        const [zoomOut, zoomIn] = Array.from(root.querySelectorAll('.pdf-zoom-control > button'));
        expect(state.zoom).toBe('fit'); expect(state.scale).toBeCloseTo((920 - 24) / 612, 12); expect(menuButton.textContent).toBe('document.pdfReading.fitWidth');
        click(zoomIn); await componentFlush(); expect(state.zoom).toBe('1.5'); expect(menuButton.textContent).toBe('150%');
        click(zoomOut); await componentFlush(); expect(state.zoom).toBe('1.25'); expect(state.currentPage).toBe(3);
        resizeCallback!([], {} as ResizeObserver); await componentFlush();
        await pick('page'); expect(menu.querySelector('.pdf-menu-list')).toBeNull(); expect(menuButton.textContent).toBe('document.pdfReading.fitPage');
        expect(state.zoom).toBe('page'); expect(state.scale).toBeCloseTo((600 - 24) / 792, 12); expect(state.layouts[0].height).toBeCloseTo(576, 8); expect(state.currentPage).toBe(3);
        await pick('1.25'); expect(state.zoom).toBe('1.25'); expect(menuButton.textContent).toBe('125%'); expect(state.currentPage).toBe(3);
        state.jumpTo(1); await componentFlush(); await vi.waitFor(() => expect(root.querySelector('[data-pdf-page-number="1"] span')).toBeTruthy());
        const span = root.querySelector('[data-pdf-page-number="1"] span')!;
        const textLayer = span.closest('[data-fluentread-pdf-text]') as HTMLElement;
        expect(textLayer.querySelector('[data-fluentread-pdf-selection-guard]')).toBeNull();
        // 主键在文字层内按下：层尾追加一块选区垫片并进入拖选状态；松开后垫片留在层尾、尺寸复位。
        span.dispatchEvent(Object.assign(new document.defaultView!.Event('pointerdown', {bubbles: true}), {button: 0}));
        const guard = textLayer.querySelector('[data-fluentread-pdf-selection-guard]') as HTMLElement;
        expect(guard.getAttribute('class')).toBe('fluentread-pdf-selection-guard'); expect(textLayer.lastElementChild).toBe(guard); expect(textLayer.getAttribute('class')!.split(/\s+/)).toContain('selecting');
        span.dispatchEvent(Object.assign(new document.defaultView!.Event('pointerdown', {bubbles: true}), {button: 0})); expect(textLayer.querySelectorAll('[data-fluentread-pdf-selection-guard]')).toHaveLength(1);
        state.jumpTo(8); await componentFlush(); expect(root.querySelector('[data-pdf-page-number="1"]')).toBeTruthy();
        document.body.dispatchEvent(new document.defaultView!.Event('pointerup', {bubbles: true}));
        expect(textLayer.getAttribute('class')!.split(/\s+/)).not.toContain('selecting'); expect(textLayer.lastElementChild).toBe(guard); expect(guard.style.width).toBe('');
        flushFrames(); await componentFlush(); expect(root.querySelector('[data-pdf-page-number="1"]')).toBeNull();
        document.body.dispatchEvent(new document.defaultView!.Event('pointerdown', {bubbles: true}));
        const heading = root.querySelector('.pdf-page-frame')!;
        heading.dispatchEvent(Object.assign(new document.defaultView!.Event('pointerdown', {bubbles: true}), {button: 0}));
        expect(root.querySelectorAll('[data-fluentread-pdf-text]').length).toBeGreaterThan(0); expect(root.querySelector('[data-fluentread-pdf-text].selecting')).toBeNull();
        selection = {rangeCount: 1, isCollapsed: false, getRangeAt: () => ({startContainer: heading, endContainer: heading})};
        document.dispatchEvent(new document.defaultView!.Event('selectionchange')); flushFrames();
        selection = {rangeCount: 1, isCollapsed: true}; document.dispatchEvent(new document.defaultView!.Event('selectionchange')); flushFrames();
    });

    it('keeps overflowing translations expanded while dragging and while their native selection remains, without replacing text nodes', async () => {
        const {root, state, currentDocument} = mountReader(model(), 'bilingual', ['长译文需要保持展开并允许复制。'.repeat(1200)]);
        await componentFlush();
        const block = root.querySelector('.pdf-translation-block.overflowing') as HTMLElement;
        expect(block).toBeTruthy();
        const span = block.querySelector('span')!, text = span.firstChild;
        span.dispatchEvent(Object.assign(new document.defaultView!.Event('pointerdown', {bubbles: true}), {button: 0}));
        await componentFlush();
        expect(block.classList.contains('selection-expanded')).toBe(true);
        // 选区仍指向译文时，移开鼠标/松开仍保留展开；只有清除选区或换文件才收起。
        selection = {rangeCount: 1, isCollapsed: false, getRangeAt: () => ({startContainer: text, endContainer: text, intersectsNode: (node: Node) => node === block})};
        document.dispatchEvent(new document.defaultView!.Event('selectionchange'));
        document.body.dispatchEvent(new document.defaultView!.Event('pointerup', {bubbles: true}));
        await componentFlush();
        expect(block.classList.contains('selection-expanded')).toBe(true); expect(span.firstChild).toBe(text);
        expect(root.querySelector('[data-fluentread-pdf-text].selecting')).toBeNull();
        selection = {rangeCount: 0, isCollapsed: true};
        document.dispatchEvent(new document.defaultView!.Event('selectionchange')); await componentFlush();
        expect(block.classList.contains('selection-expanded')).toBe(false);
        span.dispatchEvent(Object.assign(new document.defaultView!.Event('pointerdown', {bubbles: true}), {button: 0}));
        await componentFlush(); expect(state.expandedSelectionBlocks.size).toBe(1);
        currentDocument.value = model(2); await componentFlush(); expect(state.expandedSelectionBlocks.size).toBe(0);
    });

    it('keeps page 60 and its position through fit, 100%, 150%, resize, and translated mode while mounting at most five page shells', async () => {
        const {root, viewport, state, currentMode, currentTranslations} = mountReader(model(120));
        await vi.waitFor(() => expect([...state.states.values()]).toEqual(Array.from({length: 5}, () => expect.objectContaining({status: 'ready'}))));
        expect(root.getAttribute('data-document-reader')).toBeNull();
        expect(root.querySelector('[data-fluentread-pdf-title]')!.getAttribute('data-fluentread-pdf-source-url')).toBe('https://arxiv.org/pdf/1706.03762');
        state.jumpTo(60); await componentFlush();
        expect(state.currentPage).toBe(60); expect(root.querySelector('.pdf-page-row[data-page-number="60"]')).toBeTruthy();
        const before = viewport.scrollTop;
        state.zoom = '1'; await componentFlush(); expect(state.currentPage).toBe(60); expect(viewport.scrollTop).toBeLessThan(before);
        state.zoom = '1.5'; await componentFlush(); expect(state.currentPage).toBe(60);
        state.zoom = 'fit'; await componentFlush();
        Object.assign(viewport, {clientWidth: 500}); resizeCallback!([], {} as ResizeObserver); await componentFlush(); expect(state.currentPage).toBe(60);
        currentTranslations.value = Array.from({length: 120}, () => '译文'); currentMode.value = 'bilingual'; await componentFlush(); expect(state.currentPage).toBe(60);
        expect(root.querySelectorAll('.pdf-page-row').length).toBeLessThanOrEqual(5);
        await vi.waitFor(() => {
            const originalReady = canvases.filter(canvas => canvas.width > 0);
            expect(originalReady.reduce((sum, canvas) => sum + canvas.width * canvas.height, 0), JSON.stringify(originalReady.map(canvas => ({width: canvas.width, height: canvas.height, page: canvas.closest('.pdf-page-row')?.getAttribute('data-page-number')})))).toBeLessThanOrEqual(PDF_READER_MAX_PAGE_PIXELS * 5);
        });
        currentMode.value = 'translated'; await componentFlush(); expect(state.currentPage).toBe(60); expect(root.querySelectorAll('.pdf-page-column:not(.translated)')).toHaveLength(0);
        state.pageInput = 1000; state.commitPageInput(); await componentFlush(); expect(state.currentPage).toBe(120);
        state.jumpTo(NaN); expect(state.currentPage).toBe(120);
        state.jumpTo(-50); await componentFlush(); expect(state.currentPage).toBe(1);
    });

    it('pins native and card selections across scrolling but prioritizes a far jump even when five pages are selected', async () => {
        const {root, state} = mountReader(model(120));
        await vi.waitFor(() => expect(root.querySelector('[data-pdf-page-number="5"] span')).toBeTruthy());
        const first = root.querySelector('[data-pdf-page-number="1"] span')!.firstChild!;
        const second = root.querySelector('[data-pdf-page-number="2"] span')!.firstChild!;
        const fifth = root.querySelector('[data-pdf-page-number="5"] span')!.firstChild!;
        const range = {startContainer: first, endContainer: second};
        selection = {rangeCount: 1, isCollapsed: false, getRangeAt: () => range};
        document.dispatchEvent(new document.defaultView!.Event('selectionchange')); flushFrames();
        state.jumpTo(60); await componentFlush(); expect(root.querySelector('[data-pdf-page-number="1"]')).toBeTruthy(); expect(root.querySelector('[data-pdf-page-number="2"]')).toBeTruthy();
        document.body.dispatchEvent(new document.defaultView!.CustomEvent('fluentread-pdf-selection-range-change', {detail: {range}})); flushFrames();
        selection = undefined; document.dispatchEvent(new document.defaultView!.Event('selectionchange')); flushFrames();
        state.jumpTo(80); await componentFlush(); expect(root.querySelector('[data-pdf-page-number="1"]')).toBeTruthy();
        document.body.dispatchEvent(new document.defaultView!.CustomEvent('fluentread-pdf-selection-range-change', {detail: {range: {startContainer: first, endContainer: fifth}}})); flushFrames();
        state.jumpTo(120); await componentFlush(); expect(root.querySelector('.pdf-page-row[data-page-number="120"]')).toBeTruthy(); expect(state.residentIndexes.length).toBe(5);
        document.body.dispatchEvent(new document.defaultView!.CustomEvent('fluentread-pdf-selection-range-change', {detail: {range: null}})); flushFrames();
        await componentFlush(); expect(root.querySelector('[data-pdf-page-number="1"]')).toBeNull();
    });

    it('renders every visible short page before old selection pins when several pages fit in the viewport', async () => {
        const doc = model(120);
        // 适合宽度封顶 300%：每页 300×240px、行距 252px，600px 视口内同时可见三页。
        if (doc.binary?.kind === 'pdf') doc.binary.pages = doc.binary.pages.map(page => ({...page, width: 100, height: 80}));
        pdfPage.getViewport.mockImplementation(({scale}: {scale: number}) => ({width: 100 * scale, height: 80 * scale, scale}));
        const {root, viewport, state} = mountReader(doc);
        await vi.waitFor(() => expect(root.querySelector('[data-pdf-page-number="4"] span')).toBeTruthy());
        const range = {startContainer: root.querySelector('[data-pdf-page-number="1"] span')!.firstChild!, endContainer: root.querySelector('[data-pdf-page-number="4"] span')!.firstChild!};
        document.body.dispatchEvent(new document.defaultView!.CustomEvent('fluentread-pdf-selection-range-change', {detail: {range}})); flushFrames();
        expect(state.scale).toBe(3); expect(state.layouts.slice(0, 3).map((layout: {top: number}) => layout.top)).toEqual([12, 264, 516]);
        state.jumpTo(50); await componentFlush();
        expect(viewport.scrollTop).toBe(12 + 49 * 252 - 6);
        expect(state.residentIndexes).toEqual([49, 50, 51, 0, 1]);
        for (const page of [50, 51, 52]) await vi.waitFor(() => expect(root.querySelector(`.pdf-page-row[data-page-number="${page}"][data-render-state="ready"]`)).toBeTruthy());
        expect(root.querySelectorAll('.pdf-page-row')).toHaveLength(5);
    });

    it('handles keyboard page navigation, live document replacement, retry, and releases listeners, frame, observer and canvases on unmount', async () => {
        const {root, viewport, state, currentDocument} = mountReader(model(10)); await componentFlush();
        const key = (value: string, target: EventTarget = viewport, ctrlKey = false) => {const event = {key: value, target, altKey: false, ctrlKey, metaKey: false, preventDefault: vi.fn()}; state.handleViewportKey(event); return event;};
        key('PageDown'); await componentFlush(); expect(state.currentPage).toBe(2); key('PageUp'); await componentFlush(); expect(state.currentPage).toBe(1); key('End'); await componentFlush(); expect(state.currentPage).toBe(10); key('Home'); await componentFlush(); expect(state.currentPage).toBe(1);
        expect(key('Home', root).preventDefault).not.toHaveBeenCalled(); expect(key('Home', viewport, true).preventDefault).not.toHaveBeenCalled(); expect(key('ArrowDown').preventDefault).not.toHaveBeenCalled();
        const priorIdentity = root.querySelector('[data-fluentread-pdf-document-id]')!.getAttribute('data-fluentread-pdf-document-id');
        currentDocument.value = model(2); await componentFlush(); expect(state.currentPage).toBe(1); expect(root.querySelector('[data-fluentread-pdf-document-id]')!.getAttribute('data-fluentread-pdf-document-id')).not.toBe(priorIdentity);
        state.scheduleViewport(); state.scheduleViewport(); expect(frames.size).toBe(1);
        mountedApp.unmount(); mountedApp = undefined; flushFrames(); await componentFlush();
        expect(disconnect).toHaveBeenCalledOnce(); expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
        document.dispatchEvent(new document.defaultView!.Event('selectionchange')); expect(frames.size).toBe(0);
    });
    it('exposes native focusable menu options and returns focus to their trigger after activation or Escape', async () => {
        const {root, state, presentations} = mountReader(model(), 'bilingual', ['译文']); await componentFlush();
        const zoom = root.querySelector('.pdf-zoom-control .pdf-menu') as HTMLElement;
        const presentation = root.querySelector('.pdf-presentation-control.pdf-menu') as HTMLElement;
        const zoomTrigger = zoom.querySelector('.pdf-menu-button') as HTMLButtonElement;
        const presentationTrigger = presentation.querySelector('.pdf-menu-button') as HTMLButtonElement;
        const zoomFocus = vi.spyOn(zoomTrigger, 'focus'), presentationFocus = vi.spyOn(presentationTrigger, 'focus');
        click(zoomTrigger); await componentFlush();
        const options = [...zoom.querySelectorAll('[role="option"]')];
        expect(options.every(option => option.tagName === 'BUTTON' && option.getAttribute('type') === 'button' && !option.hasAttribute('tabindex'))).toBe(true);
        expect(zoom.querySelectorAll('li[data-value], li[role="option"]')).toHaveLength(0);
        (zoom.querySelector('[data-value="page"]') as HTMLButtonElement).click(); await componentFlush();
        expect(state.zoom).toBe('page'); expect(zoom.querySelector('.pdf-menu-list')).toBeNull(); expect(zoomFocus).toHaveBeenCalledOnce();
        click(presentationTrigger); await componentFlush();
        const readable = presentation.querySelector('[data-value="readable"]') as HTMLButtonElement;
        expect(readable.tagName).toBe('BUTTON'); expect(readable.getAttribute('type')).toBe('button');
        readable.click(); await componentFlush();
        expect(presentations).toEqual(['readable']); expect(presentation.querySelector('.pdf-menu-list')).toBeNull(); expect(presentationFocus).toHaveBeenCalledOnce();
        click(presentationTrigger); await componentFlush();
        document.dispatchEvent(Object.assign(new document.defaultView!.Event('keydown', {bubbles: true}), {key: 'Escape'}));
        await componentFlush(); expect(presentation.querySelector('.pdf-menu-list')).toBeNull(); expect(presentationFocus).toHaveBeenCalledTimes(2);
    });

    it('opens one toolbar menu at a time and closes it on an outside pointerdown or Escape, never on a press inside the menu', async () => {
        const {root, state} = mountReader(model(), 'bilingual', ['译文']); await componentFlush();
        const zoom = root.querySelector('.pdf-zoom-control .pdf-menu') as HTMLElement; const presentation = root.querySelector('.pdf-presentation-control.pdf-menu') as HTMLElement;
        const zoomButton = zoom.querySelector('.pdf-menu-button') as HTMLElement; const presentationButton = presentation.querySelector('.pdf-menu-button') as HTMLElement;
        const open = () => ['zoom', 'presentation', 'search', 'style'].filter((_name, index) => classes([zoom, presentation, root.querySelector('.pdf-search'), root.querySelector('.pdf-style')][index]).includes('open'));
        const press = (target: EventTarget) => target.dispatchEvent(new document.defaultView!.Event('pointerdown', {bubbles: true}));
        const key = (value: string) => document.dispatchEvent(Object.assign(new document.defaultView!.Event('keydown', {bubbles: true}), {key: value}));
        expect(open()).toEqual([]); expect(root.querySelectorAll('.pdf-menu-list, .pdf-menu-panel')).toHaveLength(0); expect(zoomButton.getAttribute('aria-expanded')).toBe('false');
        click(zoomButton); await componentFlush();
        expect(open()).toEqual(['zoom']); expect(zoomButton.getAttribute('aria-expanded')).toBe('true'); expect(zoom.querySelector('.pdf-menu-list')!.getAttribute('aria-label')).toBe('document.pdfReading.zoomLabel');
        const selected = () => [...zoom.querySelectorAll('button[role="option"]')].filter(option => option.getAttribute('aria-selected') === 'true' && classes(option).includes('selected')).map(option => option.getAttribute('data-value'));
        expect(selected()).toEqual(['fit']); expect([...zoom.querySelectorAll('li')].map(option => option.textContent)).toEqual(['document.pdfReading.fitWidth', 'document.pdfReading.fitPage', '50%', '75%', '100%', '125%', '150%', '200%', '300%']);
        click(presentationButton); await componentFlush();
        expect(open()).toEqual(['presentation']); expect(zoom.querySelector('.pdf-menu-list')).toBeNull(); expect(root.querySelectorAll('.pdf-menu-list')).toHaveLength(1);
        expect([...presentation.querySelectorAll('button[role="option"]')].filter(option => option.getAttribute('aria-selected') === 'true').map(option => option.getAttribute('data-value'))).toEqual(['layout']);
        click(root.querySelector('.pdf-search .pdf-tool-button')); await componentFlush(); expect(open()).toEqual(['search']); expect(root.querySelector('.pdf-search-panel')).toBeTruthy(); expect(root.querySelector('.pdf-menu-list')).toBeNull();
        click(root.querySelector('.pdf-style .pdf-tool-button')); await componentFlush(); expect(open()).toEqual(['style']); expect(root.querySelector('.pdf-style-panel')).toBeTruthy(); expect(root.querySelector('.pdf-search-panel')).toBeNull();
        click(zoomButton); await componentFlush(); expect(open()).toEqual(['zoom']);
        // 菜单内部的按下不收起；按下阅读区或页面其他位置才收起。
        press(zoom.querySelector('button[data-value="2"]')!); await componentFlush(); expect(open()).toEqual(['zoom']);
        press(zoomButton); await componentFlush(); expect(open()).toEqual(['zoom']);
        key('Enter'); await componentFlush(); expect(open()).toEqual(['zoom']);
        press(root.querySelector('[data-pdf-scroll]')!); await componentFlush(); expect(open()).toEqual([]); expect(root.querySelector('.pdf-menu-list')).toBeNull(); expect(state.zoom).toBe('fit');
        click(presentationButton); await componentFlush(); expect(open()).toEqual(['presentation']);
        press(document.body); await componentFlush(); expect(open()).toEqual([]);
        click(zoomButton); await componentFlush(); key('Escape'); await componentFlush(); expect(open()).toEqual([]); expect(zoomButton.getAttribute('aria-expanded')).toBe('false');
        key('Escape'); press(document.body); await componentFlush(); expect(open()).toEqual([]);
        click(zoomButton); await componentFlush(); click(zoom.querySelector('button[data-value="2"]')); await componentFlush();
        expect(open()).toEqual([]); expect(state.zoom).toBe('2'); expect(state.scale).toBe(2); expect(zoomButton.textContent).toBe('200%');
        click(zoomButton); await componentFlush(); expect(selected()).toEqual(['2']);
        mountedApp.unmount(); mountedApp = undefined; key('Escape'); press(document.body);
    });

    it('searches source and translation text case-insensitively with debounce, steps through hits with wrap-around, and keeps highlight active until cleared', async () => {
        vi.useFakeTimers();
        try {
        const {root, viewport, state, pageChanges} = mountReader(model(3), 'bilingual', ['Alpha 译文', 'beta ALPHA', '']); await componentFlush();
        const s = (920 - 36) / 2 / 612; const rowTop = (index: number) => 12 + index * (792 * s + 12);
        const tool = root.querySelector('.pdf-search .pdf-tool-button') as HTMLElement;
        expect(root.querySelector('.pdf-search-panel')).toBeNull(); expect(classes(tool)).not.toContain('active');
        click(tool); await componentFlush();
        const panel = root.querySelector('.pdf-search-panel[role="dialog"]') as HTMLElement; const input = panel.querySelector('input') as HTMLInputElement;
        const [previous, next] = Array.from(panel.querySelectorAll('button')); const count = () => panel.querySelector('.pdf-search-count')!.textContent;
        const type = async (value: string) => {input.value = value; input.dispatchEvent(new document.defaultView!.Event('input')); await vi.advanceTimersByTimeAsync(150); await componentFlush(); flushFrames(); await componentFlush();};
        const enter = async (shiftKey = false) => {const event = Object.assign(new document.defaultView!.Event('keydown'), {key: 'Enter', shiftKey, preventDefault: vi.fn()}); input.dispatchEvent(event); await componentFlush(); return event;};
        const marks = (page: number) => [...root.querySelectorAll(`.pdf-page-row[data-page-number="${page}"] .pdf-source-highlight.search`)] as HTMLElement[];
        expect(count()).toBe(''); expect(previous.hasAttribute('disabled')).toBe(true); expect(next.hasAttribute('disabled')).toBe(true);
        click(next); await enter(); expect(viewport.scrollTop).toBe(0); expect(root.querySelector('.pdf-source-highlight')).toBeNull();
        // 输入防抖：150ms 前不立即触发搜索，满 150ms 后命中结果。
        input.value = 'zzz'; input.dispatchEvent(new document.defaultView!.Event('input')); await componentFlush();
        expect(count()).toBe('');
        await vi.advanceTimersByTimeAsync(150); await componentFlush();
        expect(count()).toBe('0'); expect(next.hasAttribute('disabled')).toBe(true); expect(classes(tool)).toContain('active');
        await type('   '); expect(count()).toBe('');
        // “alpha” 只出现在第 1、2 页的译文里；命中段落位于页内 y=70，跳转停在其上方 24px。
        await type('alpha');
        expect(count()).toBe('1 / 2'); expect(previous.hasAttribute('disabled')).toBe(false); expect(next.hasAttribute('disabled')).toBe(false);
        expect(viewport.scrollTop).toBeCloseTo(rowTop(0) + 70 * s - 24, 8); expect(state.currentPage).toBe(1);
        // 双语对照时原文页和译文层各标一处，位置与段落矩形一致（四周各留 3px）。
        expect(marks(1)).toHaveLength(2); expect(marks(1)[0].closest('.pdf-page-column:not(.translated)')).toBeTruthy(); expect(marks(1)[1].closest('.pdf-translation-layer')).toBeTruthy();
        for (const mark of marks(1)) {expect(mark.style.left).toBe('47px'); expect(mark.style.top).toBe('67px'); expect(mark.style.width).toBe('206px'); expect(mark.style.height).toBe('46px');}
        click(next); await componentFlush();
        expect(count()).toBe('2 / 2'); expect(viewport.scrollTop).toBeCloseTo(rowTop(1) + 70 * s - 24, 8); expect(state.currentPage).toBe(2); expect(marks(2)).toHaveLength(2); expect(marks(1)).toHaveLength(0);
        click(next); await componentFlush(); expect(count()).toBe('1 / 2'); expect(state.currentPage).toBe(1); expect(marks(1)).toHaveLength(2);
        click(previous); await componentFlush(); expect(count()).toBe('2 / 2'); expect(state.currentPage).toBe(2);
        expect((await enter()).preventDefault).toHaveBeenCalledOnce(); expect(count()).toBe('1 / 2'); expect(state.currentPage).toBe(1);
        expect((await enter(true)).preventDefault).toHaveBeenCalledOnce(); expect(count()).toBe('2 / 2'); expect(state.currentPage).toBe(2);
        expect(pageChanges).toEqual([1, 2, 1, 2, 1, 2]);
        // 原文同样参与匹配；换词后回到第一处。
        await type('SOURCE'); expect(count()).toBe('1 / 3'); expect(state.currentPage).toBe(1);
        await enter(true); expect(count()).toBe('3 / 3'); expect(state.currentPage).toBe(3); expect(viewport.scrollTop).toBeCloseTo(rowTop(2) + 70 * s - 24, 8); expect(marks(3)).toHaveLength(2);
        await type('source 2'); expect(count()).toBe('1 / 1'); expect(state.currentPage).toBe(2); await enter(); expect(count()).toBe('1 / 1'); expect(marks(2)).toHaveLength(2);
        // 收起面板后高亮保持可见方便继续阅读，直到用户清空搜索词。
        document.dispatchEvent(Object.assign(new document.defaultView!.Event('keydown', {bubbles: true}), {key: 'Escape'})); await componentFlush();
        expect(root.querySelector('.pdf-search-panel')).toBeNull(); expect(marks(2)).toHaveLength(2); expect(classes(tool)).toContain('active');
        click(tool); await componentFlush(); expect(root.querySelector('.pdf-search-count')!.textContent).toBe('1 / 1'); expect(marks(2)).toHaveLength(2);
        const reopenedInput = root.querySelector('.pdf-search-panel input') as HTMLInputElement;
        reopenedInput.value = ''; reopenedInput.dispatchEvent(new document.defaultView!.Event('input')); await componentFlush();
        expect(root.querySelector('.pdf-source-highlight')).toBeNull();
        } finally {vi.useRealTimers();}
    });

    it('keeps the selected search paragraph stable as live translations add and remove earlier matches', async () => {
        vi.useFakeTimers();
        try {
        const {root, state, currentTranslations} = mountReader(model(3), 'bilingual', ['', 'match second', 'match third']); await componentFlush();
        click(root.querySelector('.pdf-search .pdf-tool-button')); await componentFlush();
        const input = root.querySelector('.pdf-search-panel input') as HTMLInputElement;
        input.value = 'match'; input.dispatchEvent(new document.defaultView!.Event('input')); await vi.advanceTimersByTimeAsync(150); await componentFlush();
        click(root.querySelector('.pdf-search-panel button:last-child')); await componentFlush();
        const count = () => root.querySelector('.pdf-search-count')!.textContent;
        expect(count()).toBe('2 / 2'); expect(state.currentPage).toBe(3);
        currentTranslations.value = ['match first', 'match second', 'match third']; await componentFlush();
        expect(count()).toBe('3 / 3'); expect(state.searchHighlight.pageNumber).toBe(3);
        currentTranslations.value = ['match first', '', '']; await componentFlush();
        expect(count()).toBe('1 / 1'); expect(state.currentPage).toBe(1); expect(state.searchHighlight.pageNumber).toBe(1);
        currentTranslations.value = ['', '', '']; await componentFlush(); expect(count()).toBe('0'); expect(state.searchHighlight).toBeUndefined();
        currentTranslations.value = ['', 'match restored', '']; await componentFlush();
        expect(count()).toBe('1 / 1'); expect(state.currentPage).toBe(2); expect(state.searchHighlight.pageNumber).toBe(2);
        } finally {vi.useRealTimers();}
    });

    it('scales and restyles overlay translation text from the style panel without redrawing pages, and restores the stored choice on the next mount', async () => {
        const SERIF = '"Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", STSong, SimSun, Georgia, "Times New Roman", serif'; const SANS = '"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", "Arial Unicode MS", Arial, sans-serif';
        const px = (value: number) => `${Math.round(value * 100) / 100}px`; const stored = () => JSON.parse(storage.get('fluentread.pdfReader.textStyle') ?? 'null');
        const text = (root: Element) => root.querySelector('.pdf-translation-block[data-pdf-segment-index="0"] .pdf-translation-text') as HTMLElement;
        const font = (root: Element) => ({size: text(root).style.getPropertyValue('fontSize'), family: text(root).style.getPropertyValue('fontFamily')});
        const first = mountReader(model(), 'bilingual', ['第一段译文']);
        await vi.waitFor(() => expect(first.root.querySelector('[data-pdf-resource="translation"]')).toBeTruthy()); await componentFlush();
        const root = first.root; const draws = pdfPage.render.mock.calls.length;
        expect(font(root)).toEqual({size: '12px', family: SANS}); expect(stored()).toBeNull(); expect(root.querySelector('.pdf-style-panel')).toBeNull();
        click(root.querySelector('.pdf-style .pdf-tool-button')); await componentFlush();
        const [smaller, larger] = Array.from(root.querySelectorAll('.pdf-style-stepper button')); const percent = () => root.querySelector('.pdf-style-stepper output')!.textContent;
        const fonts = Array.from(root.querySelectorAll('.pdf-style-fonts button')); const pressed = () => fonts.map(button => button.getAttribute('aria-pressed') === 'true' && classes(button).includes('selected'));
        expect(fonts.map(button => button.textContent)).toEqual(['document.pdfReading.styleFont.auto', 'document.pdfReading.styleFont.serif', 'document.pdfReading.styleFont.sans']);
        expect(percent()).toBe('100%'); expect(pressed()).toEqual([true, false, false]); expect(smaller.hasAttribute('disabled')).toBe(false); expect(larger.hasAttribute('disabled')).toBe(false);
        click(larger); await componentFlush();
        expect(percent()).toBe('105%'); expect(font(root).size).toBe(px(12 * 1.05)); expect(stored()).toEqual({scale: 1.05, font: 'auto', highlight: true});
        for (let step = 0; step < 5; step += 1) {click(larger); await componentFlush();}
        expect(percent()).toBe('130%'); expect(font(root).size).toBe(px(12 * 1.3)); expect(larger.hasAttribute('disabled')).toBe(true); expect(stored()).toEqual({scale: 1.3, font: 'auto', highlight: true});
        click(larger); await componentFlush(); expect(percent()).toBe('130%');
        for (let step = 0; step < 10; step += 1) {click(smaller); await componentFlush();}
        expect(percent()).toBe('80%'); expect(font(root).size).toBe(px(12 * 0.8)); expect(smaller.hasAttribute('disabled')).toBe(true); expect(larger.hasAttribute('disabled')).toBe(false);
        click(smaller); await componentFlush(); expect(percent()).toBe('80%'); expect(stored()).toEqual({scale: 0.8, font: 'auto', highlight: true});
        click(fonts[1]); await componentFlush(); expect(pressed()).toEqual([false, true, false]); expect(font(root)).toEqual({size: px(12 * 0.8), family: SERIF}); expect(stored()).toEqual({scale: 0.8, font: 'serif', highlight: true});
        click(fonts[2]); await componentFlush(); expect(pressed()).toEqual([false, false, true]); expect(font(root).family).toBe(SANS); expect(stored()).toEqual({scale: 0.8, font: 'sans', highlight: true});
        click(fonts[1]); await componentFlush();
        expect(text(root).textContent).toBe('第一段译文'); expect(pdfPage.render).toHaveBeenCalledTimes(draws);
        first.currentMode.value = 'source'; await componentFlush(); expect(root.querySelector('.pdf-style')).toBeTruthy(); expect(root.querySelector('.pdf-style-panel')).toBeTruthy(); expect(root.querySelector('.pdf-style-switch')).toBeNull();
        mountedApp.unmount(); await componentFlush();
        // 下次打开沿用保存的字号与字体；越界或无法解析的记录回到可用范围与默认值。
        const second = mountReader(model(), 'translated', ['第一段译文']);
        await vi.waitFor(() => expect(second.root.querySelector('[data-pdf-resource="translation"]')).toBeTruthy()); await componentFlush();
        expect(font(second.root)).toEqual({size: px(12 * 0.8), family: SERIF});
        click(second.root.querySelector('.pdf-style .pdf-tool-button')); await componentFlush();
        expect(second.root.querySelector('.pdf-style-stepper output')!.textContent).toBe('80%'); expect(Array.from(second.root.querySelectorAll('.pdf-style-fonts button')).map(button => button.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
        mountedApp.unmount(); await componentFlush();
        storage.set('fluentread.pdfReader.textStyle', JSON.stringify({scale: 9, font: 'comic'}));
        const clamped = mountReader(model(), 'translated', ['第一段译文']); await componentFlush();
        expect(clamped.state.textScale).toBe(1.3); expect(clamped.state.textFont).toBe('auto'); expect(font(clamped.root)).toEqual({size: px(12 * 1.3), family: SANS});
        mountedApp.unmount(); await componentFlush();
        storage.set('fluentread.pdfReader.textStyle', 'not json');
        const fallback = mountReader(model(), 'translated', ['第一段译文']); await componentFlush();
        expect(fallback.state.textScale).toBe(1); expect(fallback.state.textFont).toBe('auto'); expect(font(fallback.root)).toEqual({size: '12px', family: SANS}); expect(storage.get('fluentread.pdfReader.textStyle')).toBe('not json');
    });

    it('lists headings in reading order with numbering-depth indentation, switches title language with a source fallback, jumps on click and marks the current section', async () => {
        const doc = model(2);
        const sources = ['1 Introduction', '1.1 Background', 'Body paragraph', '2.3.4.5 Deep dive', 'Appendix', 'L'.repeat(141), '   '];
        const block = (segmentIndex: number, y: number, kind?: 'heading', x = 50) => ({...pageModel(1).blocks[0], segmentIndex, x, y, ...(kind ? {kind} : {})});
        doc.segments = sources.map((source, id) => ({id, source}));
        // 第 2 页是双栏：右栏的 Appendix 纵坐标更小，但阅读顺序在左栏的 Deep dive 之后；过长或空白的标题不进目录。
        if (doc.binary?.kind === 'pdf') {
            Object.assign(doc.binary.pages[0], {segmentIndexes: [0, 1, 2], blocks: [block(0, 70, 'heading'), block(1, 300, 'heading'), block(2, 400)]});
            Object.assign(doc.binary.pages[1], {segmentIndexes: [3, 4, 5, 6], blocks: [block(3, 400, 'heading'), block(4, 100, 'heading', 320), block(5, 600, 'heading'), block(6, 700, 'heading')]});
        }
        const {root, viewport, state, currentTranslations} = mountReader(doc, 'bilingual', ['1 引言', '1.1 Background', '正文', '2.3.4.5 深入', '', '', '']); await componentFlush();
        const s = (920 - 36) / 2 / 612; const secondTop = 12 + 792 * s + 12;
        const toggle = root.querySelector('.pdf-outline-toggle') as HTMLElement;
        expect(root.querySelector('.pdf-reader-outline')).toBeNull(); expect(toggle.getAttribute('aria-expanded')).toBe('false'); expect(toggle.getAttribute('aria-label')).toBe('document.pdfReading.outline');
        click(toggle); await componentFlush(); flushFrames(); await componentFlush();
        const nav = root.querySelector('nav.pdf-reader-outline#pdf-reader-outline') as HTMLElement;
        expect(toggle.getAttribute('aria-expanded')).toBe('true'); expect(toggle.getAttribute('aria-label')).toBe('document.pdfReading.outline'); expect(classes(toggle)).toContain('active'); expect(classes(nav)).not.toContain('hosted');
        const items = () => [...nav.querySelectorAll('.pdf-outline-item')] as HTMLElement[];
        const titles = () => items().map(item => item.querySelector('span')!.textContent);
        const current = () => items().filter(item => classes(item).includes('current') && item.getAttribute('aria-current') === 'location').map(item => item.getAttribute('title'));
        const languages = Array.from(nav.querySelectorAll('.pdf-outline-language button'));
        expect(languages.map(button => button.textContent)).toEqual(['document.pdfReading.original', 'document.pdfReading.translated']);
        expect(languages.map(button => button.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
        // 默认显示译文标题；与原文相同或尚未译出的标题先显示原文。
        expect(titles()).toEqual(['1 引言', '1.1 Background', '2.3.4.5 深入', 'Appendix']);
        expect(items().map(item => item.getAttribute('title'))).toEqual(['1 Introduction', '1.1 Background', '2.3.4.5 Deep dive', 'Appendix']);
        expect(items().map(item => item.querySelector('small')!.textContent)).toEqual(['1', '1', '2', '2']);
        expect(items().map(item => item.style.getPropertyValue('paddingLeft'))).toEqual(['12px', '26px', '40px', '12px']);
        expect(current()).toEqual(['1 Introduction']);
        click(languages[0]); await componentFlush();
        expect(titles()).toEqual(['1 Introduction', '1.1 Background', '2.3.4.5 Deep dive', 'Appendix']); expect(languages.map(button => button.getAttribute('aria-pressed'))).toEqual(['true', 'false']); expect(classes(languages[0])).toContain('selected');
        click(languages[1]); await componentFlush(); expect(titles()).toEqual(['1 引言', '1.1 Background', '2.3.4.5 深入', 'Appendix']);
        currentTranslations.value = ['1 引言', '1.1 背景', '正文', '2.3.4.5 深入', '附录', '', '']; await componentFlush(); flushFrames(); await componentFlush();
        expect(titles()).toEqual(['1 引言', '1.1 背景', '2.3.4.5 深入', '附录']);
        // 点击跳到标题上方 24px；阅读线（顶部下方 120px）之上最靠下的标题是当前章节。
        click(items()[1]); await componentFlush();
        expect(viewport.scrollTop).toBeCloseTo(12 + 300 * s - 24, 8); expect(state.currentPage).toBe(1); expect(current()).toEqual(['1.1 Background']);
        click(items()[2]); await componentFlush();
        expect(viewport.scrollTop).toBeCloseTo(secondTop + 400 * s - 24, 8); expect(state.currentPage).toBe(2); expect(current()).toEqual(['2.3.4.5 Deep dive']);
        click(items()[3]); await componentFlush();
        expect(viewport.scrollTop).toBeCloseTo(secondTop + 100 * s - 24, 8); expect(state.currentPage).toBe(2); expect(current()).toEqual(['Appendix']);
        click(items()[0]); await componentFlush(); expect(viewport.scrollTop).toBeCloseTo(12 + 70 * s - 24, 8); expect(state.currentPage).toBe(1); expect(current()).toEqual(['1 Introduction']);
        // 滚动同样更新当前章节；第一处标题之前没有当前项。
        viewport.scrollTop = 12 + 300 * s - 100; viewport.dispatchEvent(new document.defaultView!.Event('scroll')); flushFrames(); await componentFlush(); expect(current()).toEqual(['1.1 Background']);
        click(toggle); await componentFlush(); expect(root.querySelector('.pdf-reader-outline')).toBeNull(); expect(toggle.getAttribute('aria-expanded')).toBe('false');
    });

    it('falls back to one outline item per page without headings and renders the outline into a host target without its own toggle', async () => {
        const plain = mountReader(model(3)); await componentFlush();
        click(plain.root.querySelector('.pdf-outline-toggle')); await componentFlush(); flushFrames(); await componentFlush();
        const pageItems = () => [...plain.root.querySelectorAll('.pdf-reader-outline .pdf-outline-item')] as HTMLElement[];
        expect(plain.root.querySelector('.pdf-outline-language')).toBeNull();
        expect(pageItems().map(item => item.querySelector('span')!.textContent)).toEqual(['document.pdfReading.pageNumber:1', 'document.pdfReading.pageNumber:2', 'document.pdfReading.pageNumber:3']);
        expect(pageItems().map(item => item.querySelector('small')!.textContent)).toEqual(['1', '2', '3']); expect(pageItems().map(item => item.style.getPropertyValue('paddingLeft'))).toEqual(['12px', '12px', '12px']);
        expect(pageItems().map(item => item.getAttribute('aria-current'))).toEqual(['location', null, null]);
        // 原文单栏：缩放 (920 − 24) / 612；跳到第 2 页页顶上方 24px 处。
        const scale = (920 - 24) / 612; const top = 12 + 792 * scale + 12;
        click(pageItems()[1]); await componentFlush();
        expect(plain.viewport.scrollTop).toBeCloseTo(top - 24, 8); expect(plain.state.currentPage).toBe(2); expect(pageItems().map(item => item.getAttribute('aria-current'))).toEqual([null, 'location', null]);
        mountedApp.unmount(); await componentFlush();
        const host = document.createElement('aside'); document.body.append(host);
        const doc = model(2); doc.segments = [doc.segments[0], {id: 1, source: '2 Method'}];
        if (doc.binary?.kind === 'pdf') doc.binary.pages[1].blocks[0].kind = 'heading';
        const hosted = mountReader(doc, 'source', [], {outlineTarget: host}); await componentFlush(); flushFrames(); await componentFlush();
        expect(hosted.root.querySelector('.pdf-outline-toggle')).toBeNull(); expect(hosted.root.querySelector('.pdf-reader-outline')).toBeNull(); expect(hosted.state.outlineOpen).toBe(false);
        const nav = host.querySelector('nav.pdf-reader-outline') as HTMLElement;
        expect(classes(nav)).toContain('hosted'); expect(nav.querySelector('.pdf-outline-language')).toBeTruthy();
        const item = nav.querySelector('.pdf-outline-item') as HTMLElement;
        expect(nav.querySelectorAll('.pdf-outline-item')).toHaveLength(1); expect(item.querySelector('span')!.textContent).toBe('2 Method'); expect(item.querySelector('small')!.textContent).toBe('2'); expect(item.getAttribute('aria-current')).toBeNull();
        click(item); await componentFlush();
        expect(hosted.viewport.scrollTop).toBeCloseTo(top + 70 * scale - 24, 8); expect(hosted.state.currentPage).toBe(2); expect(item.getAttribute('aria-current')).toBe('location'); expect(classes(item)).toContain('current');
        mountedApp.unmount(); mountedApp = undefined; await componentFlush(); expect(host.querySelector('.pdf-reader-outline')).toBeNull();
    });
});


describe('PDF full passage access', () => {
    it('keeps RTL source, outline and search separate from the live full-passage translation direction', async () => {
        const doc = model(), source = 'מחקר 2026 GPU', translation = 'English reviewed passage. '.repeat(220);
        doc.segments[0].source = source;
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        doc.binary.pages[0].blocks[0].kind = 'heading';
        const {root, currentTranslations} = mountReader(doc, 'bilingual', [translation]); await componentFlush();
        click(root.querySelector('.pdf-outline-toggle')); await componentFlush();
        const item = root.querySelector('.pdf-outline-item')!;
        expect(item.querySelector('span')!.getAttribute('dir')).toBe('auto');
        expect(item.querySelector('span')!.textContent).toBe(translation);
        expect(item.querySelector('small')!.textContent).toBe('1'); expect(item.getAttribute('dir')).toBeNull();
        click(root.querySelector('.pdf-outline-language button')); await componentFlush();
        expect(item.querySelector('span')!.textContent).toBe(source);
        click(root.querySelector('.pdf-search > button')); await componentFlush();
        const search = root.querySelector<HTMLInputElement>('.pdf-search input')!;
        expect(search.getAttribute('dir')).toBe('auto'); search.value = 'מחקר';
        search.dispatchEvent(new document.defaultView!.Event('input'));
        search.dispatchEvent(Object.assign(new document.defaultView!.Event('keydown'), {key: 'Enter', preventDefault: vi.fn()}));
        await componentFlush();
        expect(root.querySelector('.pdf-search-count')!.textContent).toBe('1 / 1');
        click(root.querySelector('.pdf-full-passage-button')); await componentFlush();
        const original = root.querySelector('.pdf-full-passage-source p')!, target = root.querySelector('.pdf-full-passage-translation')!;
        expect([original.getAttribute('dir'), target.getAttribute('dir')]).toEqual(['auto', 'auto']);
        expect(original.textContent).toBe(source); expect(target.textContent).toBe(translation);
        currentTranslations.value = ['مراجعة عربية GPU 2026.']; await componentFlush();
        expect(root.querySelector('.pdf-full-passage-translation')).toBe(target);
        expect(target.textContent).toBe(currentTranslations.value[0]); expect(original.textContent).toBe(source);
        expect(root.querySelector('.pdf-layout-viewer')!.getAttribute('dir')).toBeNull();
    });

    it('opens a full corrected passage, updates live, and clears it on document replacement', async () => {
        const doc = model();
        const passage = 'Long corrected translation '.repeat(500);
        const {root, state, currentTranslations, currentDocument} = mountReader(doc, 'bilingual', [passage]);
        await componentFlush();
        const button = root.querySelector<HTMLButtonElement>('.pdf-full-passage-button');
        expect(button).not.toBeNull();
        button!.click(); await componentFlush();
        const dialog = root.querySelector<HTMLDialogElement>('.pdf-full-passage-dialog')!;
        expect(dialog.hasAttribute('open')).toBe(true);
        expect(dialog.querySelector('.pdf-full-passage-translation')!.textContent).toBe(passage);
        currentTranslations.value = [passage + 'Final correction']; await componentFlush();
        expect(dialog.querySelector('.pdf-full-passage-translation')!.textContent).toBe(passage + 'Final correction');
        dialog.close(); await componentFlush();
        expect(state.fullPassage).toBeUndefined();
        await state.openFullPassage(1, 0); await componentFlush();
        // Calling openFullPassage while the dialog is already open must not invoke showModal() again.
        const showModalCalls = (dialog.showModal as ReturnType<typeof vi.fn>).mock.calls.length;
        await state.openFullPassage(1, 0); await componentFlush();
        expect(dialog.showModal).toHaveBeenCalledTimes(showModalCalls);
        currentDocument.value = model(); await componentFlush();
        expect(dialog.hasAttribute('open')).toBe(false);
        expect(state.fullPassage).toBeUndefined();
    });

    it('does not reopen a passage after teardown while waiting for its DOM', async () => {
        const {root, state} = mountReader(model(), 'bilingual', ['Translation']); await componentFlush();
        const dialog = root.querySelector<HTMLDialogElement>('.pdf-full-passage-dialog')!;
        const pending = state.openFullPassage(1, 0);
        mountedApp.unmount(); mountedApp = undefined;
        await pending;
        expect(dialog.showModal).not.toHaveBeenCalled();
    });
});


describe('PDF preserved source search', () => {
    it('searches author metadata and figure labels without translation segment indexes', async () => {
        const doc = model();
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF');
        doc.binary.pages[0].blocks.push({...doc.binary.pages[0].blocks[0], segmentIndex: -1, source: 'Author metadata', kind: 'metadata', y: 20});
        doc.binary.pages[0].blocks.push({...doc.binary.pages[0].blocks[0], segmentIndex: -1, source: undefined, kind: 'figure-label', y: 200,
            lines: [{x: 50, y: 200, width: 200, height: 12, text: 'Figure axis label'}]});
        const {state} = mountReader(doc); await componentFlush();
        state.searchQuery = 'author'; await componentFlush();
        expect(state.searchHits).toHaveLength(1); expect(state.searchHits[0].y).toBe(20);
        state.searchQuery = 'axis label'; await componentFlush();
        expect(state.searchHits).toHaveLength(1); expect(state.searchHits[0].y).toBe(200);
    });
});

describe('PDF cross-page context access', () => {
    it('opens connected page fragments together from layout and readable controls without modifying sources or corrections', async () => {
        const doc = model(3), sources = ['The source paragraph remains unfin-', 'ished yet continues across the next boundary without a final stop', 'and finishes on this page.'];
        const translations = ['人工校订第一页', '人工校订第二页', '人工校订第三页'];
        doc.segments.forEach((segment, index) => {segment.source = sources[index];});
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF');
        doc.binary.pages.forEach((page, index) => {page.blocks[0].y = index === 0 ? 600 : 70; page.blocks[0].height = index === 1 ? 600 : 40;});
        const {root, state, currentPresentation} = mountReader(doc, 'bilingual', translations); await componentFlush();
        expect(state.continuationBySegment.size).toBe(3);
        click(root.querySelector('.pdf-full-passage-button')); await componentFlush();
        expect(state.fullPassageParts.map((part: {page: number}) => part.page)).toEqual([1, 2, 3]);
        expect([...root.querySelectorAll('.pdf-full-passage-translation')].map(node => node.textContent)).toEqual(translations);
        expect(root.querySelector('#pdf-full-passage-heading')!.textContent).toContain('document.pdfReading.crossPageContext');
        (root.querySelector('.pdf-full-passage-dialog') as HTMLDialogElement).close();
        currentPresentation.value = 'readable'; await componentFlush(); flushFrames(); await componentFlush();
        expect(root.querySelectorAll('.pdf-cross-page-context')).toHaveLength(3);
        click(root.querySelector('.pdf-cross-page-context')); await componentFlush();
        expect(state.fullPassageParts).toHaveLength(3);
        expect(doc.segments.map(segment => segment.source)).toEqual(sources);
        expect(translations).toEqual(['人工校订第一页', '人工校订第二页', '人工校订第三页']);
    });
});

it('shows a waiting state for an untranslated adjacent fragment in cross-page context', async () => {
    const doc = model(2);
    doc.segments[0].source = 'The paragraph continues without a final stop'; doc.segments[1].source = 'and finishes on the next page.';
    if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF');
    doc.binary.pages[0].blocks[0].y = 650;
    const {root, state} = mountReader(doc, 'bilingual', ['Reviewed first part', '']); await componentFlush();
    await state.openFullPassage(1, 0); await componentFlush();
    const texts = [...root.querySelectorAll('.pdf-full-passage-translation')].map(node => node.textContent);
    expect(texts).toEqual(['Reviewed first part', 'document.pdfReading.waitingTranslation']);
});


describe('standalone readable raster fallback source lease', () => {
    const plan = {pageNumber: 1, hasTranslation: true, entries: [{kind: 'region' as const, id: 'figure', pageNumber: 1, role: 'figure',
        sourceRect: {x: 50, y: 100, width: 200, height: 120}, segmentIndexes: []}]};
    const encodeCanvases = () => {
        const create = vi.mocked(document.createElement).getMockImplementation()!;
        vi.mocked(document.createElement).mockImplementation(tag => {
            const canvas = create(tag);
            if (tag === 'canvas') {
                Object.assign((canvas as HTMLCanvasElement).getContext('2d')!, {scale: vi.fn()});
                (canvas as any).toBlob.mockImplementation((done: (blob: Blob) => void) => done(new Blob([new Uint8Array([1])])));
            }
            return canvas;
        });
    };
    it.each(['complete', 'cancel'] as const)('releases the worker and pagehide listener after %s without a composition-root lease', async action => {
        encodeCanvases();
        const remove = vi.spyOn(win, 'removeEventListener');
        const doc = model(), controller = new AbortController();
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF');
        const bytes = doc.binary.bytes;
        const run = async () => {for await (const page of rasterizePdfReadingPages({...pageModel(1), sourceBytes: bytes, translations: [], plan, signal: controller.signal})) {
            expect(page.items).toHaveLength(1);
            if (action === 'cancel') controller.abort(new Error('Stop standalone fallback'));
        }};
        if (action === 'cancel') await expect(run()).rejects.toThrow('Stop standalone fallback'); else await run();
        expect(destroy).toHaveBeenCalledOnce();
        expect(remove.mock.calls.some(([name]) => name === 'pagehide')).toBe(true);
        expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
        const later = acquirePdfDocument(bytes); await later.promise;
        expect(ports.getDocument).toHaveBeenCalledTimes(2); later.release();
    });
    it('keeps an existing reader lease alive until the reader releases it', async () => {
        encodeCanvases(); const doc = model();
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF');
        const reader = acquirePdfDocument(doc.binary.bytes); await reader.promise;
        for await (const _page of rasterizePdfReadingPages({...pageModel(1), sourceBytes: doc.binary.bytes, translations: [], plan})) { /* finish the real generator */ }
        expect(ports.getDocument).toHaveBeenCalledOnce(); expect(destroy).not.toHaveBeenCalled();
        reader.release(); expect(destroy).toHaveBeenCalledOnce();
    });
});

it('exposes current visible material segment and restores that exact later paragraph in the actual reader component', async () => {
    const doc = model(); doc.segments = [...doc.segments, {id: 1, source: 'Later original paragraph'}];
    const page = (doc.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages[0];
    page.segmentIndexes.push(1); page.blocks.push({...page.blocks[0], segmentIndex: 1, y: 500});
    const reader = mountReader(doc, 'source'); await componentFlush();
    const exposed = mountedApp._instance.subTree.component.exposed;
    reader.state.zoom = '1'; await componentFlush();
    reader.viewport.scrollTop = 450;
    reader.viewport.getBoundingClientRect = () => ({left: 0, top: 0, right: 920, bottom: 600, width: 920, height: 600}) as DOMRect;
    const host = reader.root.querySelector('.pdf-canvas-host')!;
    host.getBoundingClientRect = () => ({left: 0, top: 12 - reader.viewport.scrollTop, right: 612, bottom: 804 - reader.viewport.scrollTop, width: 612, height: 792}) as DOMRect;
    expect(exposed.captureMaterialLocation()).toBe(1);
    reader.viewport.scrollTop = 0;
    const restoring = exposed.resumeLocation(1);
    for (let attempt = 0; attempt < 4; attempt++) {await componentFlush(); flushFrames();}
    expect(await restoring).toBe(true); expect(reader.viewport.scrollTop).toBe(488);
    reader.root.setAttribute('hidden', ''); expect(exposed.captureMaterialLocation()).toBeUndefined();
    reader.root.removeAttribute('hidden');
    const old = exposed.resumeLocation(0); mountedApp.unmount(); mountedApp = undefined;
    expect(await old).toBe(false); expect(exposed.captureMaterialLocation()).toBeUndefined();
});

it('public material cancellation preserves user scrolling and invalidates both pending page and layout work', async () => {
    const reader = mountReader(model(3)); await componentFlush(); const exposed = mountedApp._instance.subTree.component.exposed;
    reader.viewport.scrollTop = 150;
    const beforePageCommit = exposed.resumeLocation(2); exposed.cancelMaterialResume();
    expect(await beforePageCommit).toBe(false); expect(reader.viewport.scrollTop).toBe(150);
    const restoring = exposed.resumeLocation(1); await componentFlush();
    expect(frames.size).toBeGreaterThan(0);
    reader.viewport.scrollTop = 850; exposed.cancelMaterialResume(); flushFrames(); await componentFlush();
    expect(await restoring).toBe(false); expect(reader.viewport.scrollTop).toBe(850);
});

it('programmatic scrolling alone does not claim trusted navigation ownership or cancel the pending material restore', async () => {
    const reader = mountReader(model(3)); await componentFlush(); const exposed = mountedApp._instance.subTree.component.exposed;
    const restoring = exposed.resumeLocation(1); await componentFlush();
    reader.viewport.scrollTop = 850; reader.viewport.dispatchEvent(new document.defaultView!.Event('scroll'));
    for (let attempt = 0; attempt < 4; attempt++) {flushFrames(); await componentFlush();}
    expect(await restoring).toBe(true); expect(reader.viewport.scrollTop).not.toBe(850);
});

describe('PDF source reflow and reading appearance', () => {
    it('reflows untranslated source in a narrow single column and switches bilingual text without duplicating fallback paragraphs', async () => {
        const view = mountReader(model(120), 'source', ['Translated first paragraph'], {presentation: 'readable'});
        await componentFlush(); flushFrames(); await componentFlush();
        Object.assign(view.viewport, {clientWidth: 390}); resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames(); await componentFlush();
        expect(view.root.querySelector('.pdf-presentation-control')).toBeTruthy();
        expect(view.root.querySelector('.pdf-reading-paragraph')!.textContent).toBe('Source 1');
        expect(view.root.textContent).not.toContain('Translated first paragraph');
        expect(view.root.querySelector('[data-fluentread-pdf-text]')).toBeNull();
        expect(view.state.totalWidth).toBe(390); expect(view.state.layouts[0].width).toBe(366);
        expect(view.root.querySelectorAll('.pdf-page-row').length).toBeLessThanOrEqual(5);
        view.currentMode.value = 'bilingual'; await componentFlush(); flushFrames(); await componentFlush();
        expect(view.state.totalWidth).toBe(390);
        expect(view.root.querySelector('.pdf-reflow-source')!.textContent).toBe('Source 1');
        expect(view.root.querySelector('[data-pdf-segment-index="0"]')!.textContent).toBe('Source 1Translated first paragraph');
        expect(view.root.querySelector('[data-pdf-segment-index="1"]')!.textContent).toBe('Source 2');
        view.currentMode.value = 'translated'; await componentFlush();
        expect(view.root.querySelector('.pdf-reflow-source')).toBeNull();
        expect(view.root.querySelector('[data-pdf-segment-index="0"]')!.textContent).toBe('Translated first paragraph');
    });
    it('applies and restores spacing, colors, family and font scale while preserving the bounded page window', async () => {
        const view = mountReader(model(8), 'source', [], {presentation: 'readable'}); await componentFlush();
        click(view.root.querySelector('.pdf-style > button')); await componentFlush();
        const sliders = view.root.querySelectorAll<HTMLInputElement>('input[type="range"]');
        expect(sliders).toHaveLength(2);
        sliders[0].value = '2'; sliders[0].dispatchEvent(new document.defaultView!.Event('input'));
        sliders[1].value = '0.6'; sliders[1].dispatchEvent(new document.defaultView!.Event('input'));
        view.state.readingTheme = 'sepia'; view.state.textFont = 'serif'; view.state.textScale = 1.25; await componentFlush();
        expect(view.state.readingFontSize).toBe(20); expect(view.state.readingStyle['--pdf-reading-line-height']).toBe(2);
        expect(view.state.readingStyle['--pdf-reading-paragraph-gap']).toBe('0.6em'); expect(view.state.readingStyle['--pdf-reading-family']).toContain('serif');
        expect(view.viewport.getAttribute('data-pdf-theme')).toBe('sepia'); expect(view.state.readingStyle['--pdf-reading-background']).toBe('#f5ecd8');
        view.state.readingTheme = 'mint'; await componentFlush(); expect(view.state.readingStyle['--pdf-reading-background']).toBe('#e8f1ea');
        view.state.readingTheme = 'dark'; await componentFlush(); expect(view.state.readingStyle['--pdf-reading-color']).toBe('#e5e7eb');
        view.state.readingTheme = 'invert'; await componentFlush(); expect(view.state.readingStyle['--pdf-reading-background']).toBe('#000000');
        view.state.readingTheme = 'custom'; view.state.backgroundColor = '#123456'; view.state.textColor = '#fedcba'; await componentFlush();
        expect(view.root.querySelectorAll('input[type="color"]')).toHaveLength(2);
        expect(view.state.readingStyle['--pdf-reading-background']).toBe('#123456');
        expect(view.root.querySelectorAll('.pdf-page-row').length).toBeLessThanOrEqual(5);
        mountedApp.unmount(); mountedApp = undefined; await componentFlush();
        const next = mountReader(model(), 'source', [], {presentation: 'readable'}); await componentFlush();
        expect(next.state.readingTheme).toBe('custom'); expect(next.state.lineSpacing).toBe(2); expect(next.state.paragraphSpacing).toBe(.6);
        expect(next.state.readingStyle['--pdf-reading-color']).toBe('#fedcba'); expect(next.state.readingFontSize).toBe(20);
    });
    it.each(['null', '{"theme":"unknown","lineSpacing":100,"paragraphSpacing":0,"background":"url(secret)","text":42}', '{broken'])('normalizes unavailable or invalid reading preferences: %s', async value => {
        storage.set('fluentread.pdfReader.readingStyle', value);
        const view = mountReader(model(), 'source', [], {presentation: 'readable'}); await componentFlush();
        expect(view.state.readingTheme).toBe('auto'); expect(view.state.lineSpacing).toBeGreaterThanOrEqual(1.3); expect(view.state.lineSpacing).toBeLessThanOrEqual(2.2);
        expect(view.state.paragraphSpacing).toBeGreaterThanOrEqual(.4); expect(view.state.backgroundColor).toBe('#fff7e6'); expect(view.state.textColor).toBe('#302b24');
    });
});

describe('PDF fixed-page smart colors', () => {
    it('protects the same rotated figure in both columns and changes palettes without replacing canvases or text layers', async () => {
        const doc = model();
        if (doc.binary?.kind !== 'pdf') throw new Error('PDF expected');
        Object.assign(doc.binary.pages[0], {rotation: 90, width: 792, height: 612, preservedRegions: [{id: 'diagram', kind: 'figure', x: 50, y: 300, width: 200, height: 30}]});
        const view = mountReader(doc, 'bilingual', ['Target text']); await componentFlush();
        await vi.waitFor(() => expect(view.root.querySelector('[data-pdf-resource="source"]')).toBeTruthy());
        const canvas = view.root.querySelector('[data-pdf-resource="source"]'), text = view.root.querySelector('[data-fluentread-pdf-text]'), draws = pdfPage.render.mock.calls.length;
        view.state.readingTheme = 'invert'; await componentFlush();
        expect(view.root.querySelectorAll('.pdf-page-content')).toHaveLength(2); expect(view.root.querySelectorAll('.pdf-theme-definitions')).toHaveLength(1);
        expect(view.root.querySelectorAll('feFlood')).toHaveLength(1);
        expect(view.state.themeRegions.get(1)).toEqual([{x: 462 / 792, y: 50 / 612, width: 30 / 792, height: 200 / 612}]);
        const id = view.root.querySelector('filter')!.getAttribute('id'); expect(view.state.fixedThemeStyle(1).filter).toBe(`url(#${id})`);
        expect(view.root.querySelector('[data-pdf-resource="source"]')).toBe(canvas); expect(view.root.querySelector('[data-fluentread-pdf-text]')).toBe(text);
        for (const theme of ['sepia', 'mint', 'dark', 'custom'] as const) {view.state.readingTheme = theme; await componentFlush(); expect(view.root.querySelectorAll('.pdf-page-content')).toHaveLength(2);}
        view.state.backgroundColor = '#ffeecc'; view.state.textColor = '#112233'; await componentFlush();
        expect(view.state.themeTransfer[0].intercept).toBeCloseTo(17 / 255); expect(view.state.themeTransfer[0].slope).toBeCloseTo((255 - 17) / 255);
        expect(pdfPage.render).toHaveBeenCalledTimes(draws);
        view.state.readingTheme = 'auto'; await componentFlush(); expect(view.root.querySelector('.pdf-theme-definitions')).toBeNull(); expect(view.root.querySelector('.pdf-page-theme')).toBeNull();
        expect(view.root.querySelector('[data-pdf-resource="source"]')).toBe(canvas); expect(pdfPage.render).toHaveBeenCalledTimes(draws);
        view.state.readingTheme = 'dark'; view.currentPresentation.value = 'readable'; await componentFlush(); expect(view.root.querySelector('.pdf-page-theme')).toBeNull();
    });
});

describe('PDF Hypothesis control lifecycle', () => {
    const toggle = (root: Element) => root.querySelector('[data-testid="pdf-hypothesis-toggle"]');
    async function openAnnotations(root: Element) {
        click(root.querySelector('.pdf-annotations > .pdf-menu-button'));
        await componentFlush();
    }
    function client() {
        const value = {setEnabled: vi.fn(async (active: boolean) => ({status: 'success', active})), dispose: vi.fn(async () => {})};
        ports.hypothesisClient.mockReturnValue(value); return value;
    }
    it('opens collaboration once, restarts on a same-file view change, and never carries activation into another file', async () => {
        const sdk = client(), view = mountReader(documentModel(2)); await componentFlush();
        expect(toggle(view.root)).toBeNull();
        await openAnnotations(view.root);
        expect(view.root.querySelector('.pdf-annotations [role="dialog"]')?.textContent).toContain('document.pdfReading.annotationEmpty');
        expect(view.root.querySelector('.pdf-hypothesis-feedback')).toBeNull();
        expect(toggle(view.root)?.textContent).toContain('document.pdfReading.hypothesisToggle');
        expect(ports.hypothesisClient).not.toHaveBeenCalled();
        click(toggle(view.root)); await componentFlush();
        expect(toggle(view.root)).toBeNull(); expect(ports.hypothesisClient).toHaveBeenCalledOnce();
        await openAnnotations(view.root);
        expect(toggle(view.root)?.getAttribute('aria-pressed')).toBe('true');
        view.currentPresentation.value = 'readable'; await componentFlush(); expect(sdk.setEnabled.mock.calls.map(call => call[0])).toEqual([false, true, false, true]);
        view.currentDocument.value = documentModel(1); await componentFlush(); expect(toggle(view.root)?.getAttribute('aria-pressed')).toBe('false'); expect(sdk.setEnabled.mock.calls.at(-1)).toEqual([false]);
        mountedApp.unmount(); mountedApp = undefined; expect(sdk.dispose).toHaveBeenCalledOnce();
    });
    it('explains translation availability and lets the user cancel a paused client', async () => {
        const sdk = client(), view = mountReader(documentModel(1), 'source', [], {translating: true}); await componentFlush();
        await openAnnotations(view.root);
        expect(toggle(view.root)?.getAttribute('aria-disabled')).toBe('true');
        expect(view.root.querySelector('.pdf-hypothesis-feedback')).toBeNull();
        click(toggle(view.root)); await componentFlush();
        expect(view.root.querySelector('.pdf-hypothesis-feedback [role="status"]')?.textContent).toContain('document.pdfReading.hypothesisWaiting');
        expect(ports.hypothesisClient).not.toHaveBeenCalled();
        view.currentTranslating.value = false; await componentFlush();
        expect(view.root.querySelector('.pdf-hypothesis-feedback')).toBeNull();
        click(toggle(view.root)); await componentFlush();
        view.currentTranslating.value = true; await componentFlush();
        await openAnnotations(view.root);
        const button = toggle(view.root)!;
        expect(button.hasAttribute('disabled')).toBe(false); expect(button.getAttribute('aria-pressed')).toBe('true');
        click(button); await componentFlush(); const calls = sdk.setEnabled.mock.calls.length;
        view.currentTranslating.value = false; await componentFlush(); expect(sdk.setEnabled).toHaveBeenCalledTimes(calls); expect(button.getAttribute('aria-pressed')).toBe('false');
    });
    it('cancels a slow connection and ignores its late result', async () => {
        const sdk = client(), view = mountReader(documentModel(1)); await componentFlush();
        let finish!: (value: {status: string; active: boolean}) => void;
        sdk.setEnabled.mockImplementation(async active => active ? new Promise(resolve => {finish = resolve;}) : {status: 'success', active: false});
        await openAnnotations(view.root);
        click(toggle(view.root)); await componentFlush();
        expect(toggle(view.root)?.textContent).toContain('document.pdfReading.hypothesisCancelConnection');
        expect(toggle(view.root)?.hasAttribute('disabled')).toBe(false);
        click(toggle(view.root)); await componentFlush();
        expect(sdk.setEnabled.mock.calls.map(call => call[0])).toEqual([false, true, false]);
        finish({status: 'success', active: true}); await componentFlush();
        expect(toggle(view.root)?.getAttribute('aria-pressed')).toBe('false');
        expect(view.root.querySelector('.pdf-hypothesis-feedback')).toBeNull();
    });
    it('keeps a reopened annotation panel visible when the earlier collaboration request resolves', async () => {
        const sdk = client(), view = mountReader(documentModel(1)); await componentFlush();
        let finish!: (value: {status: string; active: boolean}) => void;
        sdk.setEnabled.mockImplementation(async active => active ? new Promise(resolve => {finish = resolve;}) : {status: 'success', active: false});
        await openAnnotations(view.root);
        click(toggle(view.root)); await componentFlush();
        const original = toggle(view.root);
        await openAnnotations(view.root);
        await openAnnotations(view.root);
        expect(toggle(view.root)).not.toBe(original);
        finish({status: 'success', active: true}); await componentFlush();
        expect(toggle(view.root)?.getAttribute('aria-pressed')).toBe('true');
    });
    it('switches translated-only or OCR source collaboration to a readable text view and reports service failures', async () => {
        const sdk = client(), doc = documentModel(1); doc.binary!.kind === 'pdf' && (doc.binary!.pages[0].ocrRecognized = true);
        const view = mountReader(doc, 'translated', ['Translated text']); await componentFlush();
        await openAnnotations(view.root);
        sdk.setEnabled.mockImplementation(async active => ({status: active ? 'external' : 'success', active: false}));
        click(toggle(view.root)); await componentFlush(); expect(view.currentPresentation.value).toBe('readable');
        expect(view.root.querySelector('.pdf-hypothesis-feedback [role="status"]')?.textContent).toContain('document.pdfReading.hypothesisExternal');
        expect(view.root.querySelector('.pdf-hypothesis-feedback details')).toBeNull();
        sdk.setEnabled.mockImplementation(async active => ({status: active ? 'failed' : 'success', active: false}));
        click(toggle(view.root)); await componentFlush();
        expect(view.root.querySelector('.pdf-hypothesis-feedback [role="status"]')?.textContent).toContain('document.pdfReading.hypothesisFailed');
        expect(view.root.querySelector('.pdf-hypothesis-feedback a')?.getAttribute('href')).toBe('https://via.hypothes.is/https://arxiv.org/pdf/1706.03762');
        expect(view.root.querySelector('.pdf-hypothesis-feedback a')?.getAttribute('rel')).toBe('noopener noreferrer');
        expect(toggle(view.root)?.hasAttribute('disabled')).toBe(false);
    });
});

describe('PDF reader performance, blank-viewport fixes and UX upgrades', () => {
    it('ignores zero-size ResizeObserver callbacks when hidden by v-show so switching tabs never resets page or viewport', async () => {
        const {viewport, state} = mountReader(model(10));
        await componentFlush(); flushFrames(); await componentFlush();
        state.jumpTo(6); await componentFlush(); flushFrames(); await componentFlush();
        expect(state.currentPage).toBe(6);
        const beforeWidth = state.viewportWidth, beforeHeight = state.viewportHeight, beforeTop = viewport.scrollTop;
        Object.assign(viewport, {clientWidth: 0, clientHeight: 0});
        resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames(); await componentFlush();
        expect(state.currentPage).toBe(6);
        expect(state.viewportWidth).toBe(beforeWidth);
        expect(state.viewportHeight).toBe(beforeHeight);
        expect(viewport.scrollTop).toBe(beforeTop);
        Object.assign(viewport, {clientWidth: beforeWidth, clientHeight: beforeHeight});
        resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames(); await componentFlush();
        expect(state.currentPage).toBe(6);
    });

    it('loads native PDF /Outlines bookmarks with translated heading matching and falls back cleanly when absent', async () => {
        const doc = model(3);
        doc.segments = [{id: 0, source: '1 Overview'}, {id: 1, source: '1.1 Details'}, {id: 2, source: '2 Conclusion'}];
        if (doc.binary?.kind === 'pdf') {
            doc.binary.pages[0].blocks[0].kind = 'heading';
            doc.binary.pages[1].blocks[0].kind = 'heading';
            doc.binary.pages[2].blocks[0].kind = 'heading';
        }
        ports.getDocument.mockReturnValueOnce({
            promise: Promise.resolve({
                getPage: vi.fn(async () => pdfPage),
                getOutline: vi.fn(async () => [
                    {title: '1 Overview', dest: 'named-overview', items: [{title: '1.1 Details', dest: [{ref: 'p2'}, {name: 'XYZ'}, 0, 700, null]}]},
                    {title: '2 Conclusion', dest: [2]},
                ]),
                getDestination: vi.fn(async (name: string) => name === 'named-overview' ? [0] : null),
                getPageIndex: vi.fn(async (ref: {ref?: string}) => ref?.ref === 'p2' ? 1 : 0),
            }),
            destroy,
        });
        const {root} = mountReader(doc, 'bilingual', ['1 概览', '1.1 细节', '2 结论']);
        await componentFlush(); flushFrames(); await componentFlush();
        click(root.querySelector('.pdf-outline-toggle')); await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(root.querySelectorAll('.pdf-outline-item')).toHaveLength(3));
        const items = [...root.querySelectorAll<HTMLElement>('.pdf-outline-item')];
        expect(items.map(item => item.querySelector('span')!.textContent)).toEqual(['1 概览', '1.1 细节', '2 结论']);
        expect(items.map(item => item.style.getPropertyValue('paddingLeft'))).toEqual(['12px', '26px', '12px']);
        expect(items.map(item => item.querySelector('small')!.textContent)).toEqual(['1', '2', '3']);
    });

    it('translates unnumbered native PDF bookmarks matched to numbered headings and translates unmatched bookmarks via fallback', async () => {
        const doc = model(3);
        doc.segments = [
            {id: 0, source: '1 Introduction'},
            {id: 1, source: '3.2.1 Scaled Dot-Product Attention'},
            {id: 2, source: '3.3 Position- wise Feed- Forward Networks'},
        ];
        if (doc.binary?.kind === 'pdf') {
            doc.binary.pages[0].blocks[0].kind = 'heading';
            doc.binary.pages[1].blocks[0].kind = 'heading';
            doc.binary.pages[2].blocks[0].kind = 'heading';
        }
        ports.getDocument.mockReturnValueOnce({
            promise: Promise.resolve({
                getPage: vi.fn(async () => pdfPage),
                getOutline: vi.fn(async () => [
                    {title: 'Introduction', dest: [0]},
                    {title: 'Scaled Dot-Product Attention', dest: [1]},
                    {title: 'Position-wise Feed-Forward Networks', dest: [2]},
                    {title: 'Supplementary Cover', dest: [0]},
                ]),
            }),
            destroy,
        });
        const translateOutlineTitles = vi.fn(async (titles: readonly string[]) =>
            titles.map(title => title === 'Supplementary Cover' ? '补充封面' : title));
        const {root, currentOutlineTranslationKey} = mountReader(
            doc,
            'bilingual',
            ['1 引言', '3.2.1 缩放点积注意力', '3.3 逐位置前馈网络'],
            {translateOutlineTitles, outlineTranslationKey: 'doc-1|zh-CN'},
        );
        await componentFlush(); flushFrames(); await componentFlush();
        click(root.querySelector('.pdf-outline-toggle')); await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => {
            const texts = [...root.querySelectorAll<HTMLElement>('.pdf-outline-item span')].map(node => node.textContent);
            expect(texts).toEqual(['引言', '缩放点积注意力', '逐位置前馈网络', '补充封面']);
        });
        expect(translateOutlineTitles).toHaveBeenCalledTimes(1);
        expect(translateOutlineTitles).toHaveBeenCalledWith(['Supplementary Cover'], expect.any(AbortSignal));

        // 切换到原文显示原书签标题，切回译文复用已有译文且不重复请求。
        const [sourceButton, translatedButton] = [...root.querySelectorAll('.pdf-outline-language button')];
        click(sourceButton); await componentFlush();
        expect([...root.querySelectorAll<HTMLElement>('.pdf-outline-item span')].map(node => node.textContent)).toEqual([
            'Introduction', 'Scaled Dot-Product Attention', 'Position-wise Feed-Forward Networks', 'Supplementary Cover',
        ]);
        click(translatedButton); await componentFlush();
        expect([...root.querySelectorAll<HTMLElement>('.pdf-outline-item span')].map(node => node.textContent)).toEqual([
            '引言', '缩放点积注意力', '逐位置前馈网络', '补充封面',
        ]);
        expect(translateOutlineTitles).toHaveBeenCalledTimes(1);

        // 语言或服务配置键变化后，兜底书签重新翻译。
        translateOutlineTitles.mockResolvedValueOnce(['補足カバー']);
        currentOutlineTranslationKey.value = 'doc-1|ja';
        await componentFlush();
        await vi.waitFor(() => {
            expect([...root.querySelectorAll<HTMLElement>('.pdf-outline-item span')].at(-1)?.textContent).toBe('補足カバー');
        });
        expect(translateOutlineTitles).toHaveBeenCalledTimes(2);
    });

    it('supports reflow jumpToPosition to exact paragraphs, reflow search highlight and optional 2-column split bilingual layout', async () => {
        const doc = model(2);
        doc.segments = [{id: 0, source: 'First reflow passage'}, {id: 1, source: 'Second reflow target'}];
        const {root, viewport, state} = mountReader(doc, 'bilingual', ['第一段重排译文', '第二段重排目标'], {presentation: 'readable'});
        await componentFlush(); flushFrames(); await componentFlush();
        // 宽屏 >=1100px 切换为左右分栏重排并持久化偏好。
        Object.assign(viewport, {clientWidth: 1200});
        resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames(); await componentFlush();
        click(root.querySelector('.pdf-style > button')); await componentFlush();
        const layoutButtons = [...root.querySelectorAll('.pdf-reflow-layout-toggle button')];
        expect(layoutButtons).toHaveLength(2);
        click(layoutButtons[1]); await componentFlush();
        expect(state.reflowBilingualLayout).toBe('split');
        expect(state.reflowSplitActive).toBe(true);
        expect(classes(root.querySelector('.pdf-reading-sheet'))).toContain('pdf-reflow-split');
        expect(JSON.parse(storage.get('fluentread.pdfReader.readingStyle')!).bilingualLayout).toBe('split');

        // 重排模式搜索命中段落高亮并精确定位到段落节点。
        const paragraph = root.querySelector<HTMLElement>('.pdf-reading-paragraph[data-pdf-segment-index="1"]')!;
        viewport.getBoundingClientRect = () => ({top: 0, bottom: 600, height: 600} as DOMRect);
        paragraph.getBoundingClientRect = () => ({top: 420 - viewport.scrollTop, bottom: 460 - viewport.scrollTop, height: 40} as DOMRect);
        state.searchQuery = '重排目标'; await componentFlush(); flushFrames(); await componentFlush();
        expect(classes(paragraph)).toContain('pdf-reading-search-hit');
        expect(viewport.scrollTop).toBeGreaterThan(0);
    });

    it('emits source-edit when clicking OCR review corner button, supports Cmd/Ctrl+F and ArrowLeft/Right, shows pre-translation hint, and handles empty pages & right-anchored annotations clamping', async () => {
        const doc = model(3);
        if (doc.binary?.kind !== 'pdf') throw new Error('PDF required');
        doc.binary.pages[0].ocrReviewRegions = [{x: 55, y: 75, width: 40, height: 14}];
        const {root, viewport, state, sourceEdits, currentTranslations, currentTranslating} = mountReader(doc, 'bilingual', ['', '', '']);
        await componentFlush(); flushFrames(); await componentFlush();

        // 译前双语提示浮标在无译文且未翻译时显示，有译文或开始翻译时隐藏。
        expect(root.querySelector('.pdf-pre-translation-hint')?.textContent).toBe('document.pdfReading.waitingTranslation');
        currentTranslating.value = true; await componentFlush();
        expect(root.querySelector('.pdf-pre-translation-hint')).toBeNull();
        currentTranslating.value = false; await componentFlush();
        expect(root.querySelector('.pdf-pre-translation-hint')).toBeTruthy();
        currentTranslations.value = ['已有译文', '', '']; await componentFlush();
        expect(root.querySelector('.pdf-pre-translation-hint')).toBeNull();

        // 点击 OCR 核对角标直接触发 source-edit 事件并传出对应段落索引。
        const editBtn = root.querySelector('.pdf-ocr-review-edit') as HTMLButtonElement;
        expect(editBtn).toBeTruthy();
        click(editBtn); await componentFlush();
        expect(sourceEdits).toEqual([0]);

        // Cmd/Ctrl+F 打开搜索面板，ArrowRight/ArrowLeft 翻页（在输入框内按方向键不翻页）。
        const ctrlF = Object.assign(new document.defaultView!.Event('keydown', {bubbles: true, cancelable: true}), {key: 'f', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false});
        document.dispatchEvent(ctrlF); await componentFlush();
        expect(ctrlF.defaultPrevented).toBe(true);
        expect(state.openMenu).toBe('search');
        // 关闭菜单后测试左右键翻页
        state.openMenu = null; await componentFlush();
        const right = Object.assign(new document.defaultView!.Event('keydown', {bubbles: true, cancelable: true}), {key: 'ArrowRight', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false});
        document.body.dispatchEvent(right); await componentFlush();
        expect(state.currentPage).toBe(2);
        const left = Object.assign(new document.defaultView!.Event('keydown', {bubbles: true, cancelable: true}), {key: 'ArrowLeft', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false});
        document.body.dispatchEvent(left); await componentFlush();
        expect(state.currentPage).toBe(1);
        // 在输入框中按 ArrowRight 不翻页
        const pageInput = root.querySelector('.pdf-page-navigation input') as HTMLInputElement;
        const inputRight = Object.assign(new document.defaultView!.Event('keydown', {bubbles: true, cancelable: true}), {key: 'ArrowRight', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false});
        pageInput.dispatchEvent(inputRight); await componentFlush();
        expect(state.currentPage).toBe(1);

        // 窄屏 390px 下右对齐批注面板通过 marginRight 收回视口内，不溢出左边界。
        Object.assign(document.defaultView!, {innerWidth: 390, innerHeight: 700});
        click(root.querySelector('.pdf-annotations > .pdf-menu-button')); await componentFlush();
        const annPanel = root.querySelector('.pdf-annotations .pdf-menu-panel') as HTMLElement;
        annPanel.parentElement!.getBoundingClientRect = () => ({top: 40} as DOMRect);
        annPanel.getBoundingClientRect = () => ({left: -30, right: 290, top: 80, height: 220} as DOMRect);
        win.dispatchEvent(new Event('resize'));
        expect(annPanel.style.marginRight).toBe('-38px');

        // 快速跨页滚动节流：连续跨越 >2 页时不立即渲染瞬时中间页，停下 80ms 后渲染目标页。
        mountedApp.unmount(); mountedApp = undefined; await componentFlush();
        vi.useFakeTimers();
        try {
            const rapid = mountReader(model(20));
            await componentFlush(); flushFrames(); await componentFlush();
            const rendersBefore = pdfPage.render.mock.calls.length;
            // 第一次 scroll 记录时间戳，第二次 20ms 后跳过 10 页触发 80ms 节流门。
            rapid.viewport.scrollTop = rapid.state.layouts[1].top;
            rapid.viewport.dispatchEvent(new document.defaultView!.Event('scroll')); flushFrames();
            await vi.advanceTimersByTimeAsync(20);
            const rendersAfterStep1 = pdfPage.render.mock.calls.length;
            rapid.viewport.scrollTop = rapid.state.layouts[12].top;
            rapid.viewport.dispatchEvent(new document.defaultView!.Event('scroll')); flushFrames();
            expect(rapid.state.currentPage).toBe(13);
            expect(pdfPage.render).toHaveBeenCalledTimes(rendersAfterStep1);
            await vi.advanceTimersByTimeAsync(80); await componentFlush();
            expect(pdfPage.render.mock.calls.length).toBeGreaterThan(Math.max(rendersBefore, rendersAfterStep1));
        } finally {vi.useRealTimers();}

        // 空页面 PDF 展示空态占位而非白屏。
        mountedApp?.unmount(); mountedApp = undefined; await componentFlush();
        const emptyDoc = model(0);
        const emptyView = mountReader(emptyDoc); await componentFlush();
        expect(emptyView.root.querySelector('.pdf-empty-state')?.textContent).toBe('document.pdfReading.emptyPages');
        expect(viewport).toBeTruthy();
    });

    it('blocks global shortcuts inside open dialogs, non-search editables, and ARIA arrow widgets, while preserving Cmd/Ctrl+F inside PDF search', async () => {
        const {root, state} = mountReader(model(4), 'bilingual', ['一', '二', '三', '四']);
        await componentFlush(); flushFrames(); await componentFlush();
        const dispatchKey = (target: EventTarget, init: Record<string, unknown>, prePrevent = false) => {
            const event = Object.assign(new document.defaultView!.Event('keydown', {bubbles: true, cancelable: true}), {
                altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...init,
            });
            if (prePrevent) event.preventDefault();
            target.dispatchEvent(event);
            return event;
        };

        // defaultPrevented 事件不触发快捷键
        expect(dispatchKey(document.body, {key: 'ArrowRight'}, true).defaultPrevented).toBe(true);
        expect(state.currentPage).toBe(1);

        // 原生 <dialog open> 打开时阻断 Cmd/Ctrl+F 与 ArrowRight
        const modal = document.createElement('dialog');
        modal.setAttribute('open', '');
        document.body.append(modal);
        try {
            const findInModal = dispatchKey(document.body, {key: 'f', ctrlKey: true});
            expect(findInModal.defaultPrevented).toBe(false);
            expect(state.openMenu).toBeNull();
            const arrowInModal = dispatchKey(document.body, {key: 'ArrowRight'});
            expect(arrowInModal.defaultPrevented).toBe(false);
            expect(state.currentPage).toBe(1);
        } finally {
            modal.remove();
        }

        // 在 PdfAnnotations 的 dialog 内按 Cmd/Ctrl+F 不劫持焦点
        click(root.querySelector('.pdf-annotations > .pdf-menu-button')); await componentFlush();
        const annDialog = root.querySelector('.pdf-annotations [role="dialog"]') as HTMLElement;
        const annTextarea = document.createElement('textarea');
        annDialog.append(annTextarea);
        const findInAnn = dispatchKey(annTextarea, {key: 'f', ctrlKey: true});
        expect(findInAnn.defaultPrevented).toBe(false);
        expect(state.openMenu).toBe('annotations');
        annTextarea.remove();

        // 在 PDF 搜索面板内按 Cmd/Ctrl+F 允许重新聚焦搜索框
        state.openMenu = 'search'; await componentFlush();
        const searchInput = root.querySelector('.pdf-search-panel input') as HTMLInputElement;
        const focusSpy = vi.spyOn(searchInput, 'focus');
        const findInSearch = dispatchKey(searchInput, {key: 'f', metaKey: true});
        expect(findInSearch.defaultPrevented).toBe(true);
        await componentFlush();
        expect(focusSpy).toHaveBeenCalled();

        // 关闭菜单后，ARIA 方向键控件与 contenteditable 阻断左右翻页；contenteditable="false" 允许翻页
        state.openMenu = null; await componentFlush();
        for (const [role, ce] of [['tab', undefined], ['slider', undefined], ['listbox', undefined], ['radiogroup', undefined], [undefined, 'plaintext-only']] as const) {
            const widget = document.createElement('div');
            if (role) widget.setAttribute('role', role);
            if (ce) widget.setAttribute('contenteditable', ce);
            document.body.append(widget);
            const ev = dispatchKey(widget, {key: 'ArrowRight'});
            expect(ev.defaultPrevented).toBe(false);
            expect(state.currentPage).toBe(1);
            widget.remove();
        }
        const nonEditable = document.createElement('div');
        nonEditable.setAttribute('contenteditable', 'false');
        document.body.append(nonEditable);
        const allowed = dispatchKey(nonEditable, {key: 'ArrowRight'});
        expect(allowed.defaultPrevented).toBe(true);
        await componentFlush();
        expect(state.currentPage).toBe(2);
        nonEditable.remove();
    });

    it('keeps current page and resident pages when selectionchange or updateViewport fires while hidden by v-show', async () => {
        const {viewport, state} = mountReader(model(10));
        await componentFlush(); flushFrames(); await componentFlush();
        state.jumpTo(6); await componentFlush(); flushFrames(); await componentFlush();
        expect(state.currentPage).toBe(6);
        const residentBefore = [...state.residentIndexes];

        // 切到编辑页签（display: none -> clientWidth/clientHeight=0，浏览器将 scrollTop 报告为 0）
        Object.assign(viewport, {clientWidth: 0, clientHeight: 0});
        viewport.scrollTop = 0;
        resizeCallback!([], {} as ResizeObserver); await componentFlush();
        frames.clear();

        // 编辑页签内选区变化或直接调用 updateViewport 不得把页码重置为 1 或驱逐常驻页
        selection = {rangeCount: 0, isCollapsed: true};
        document.dispatchEvent(new document.defaultView!.Event('selectionchange'));
        expect(frames.size).toBe(0);
        state.updateViewport();
        await componentFlush();
        expect(state.currentPage).toBe(6);
        expect(state.residentIndexes).toEqual(residentBefore);

        // 恢复显示后清除隐藏标志，正常响应视口更新
        Object.assign(viewport, {clientWidth: 920, clientHeight: 600});
        viewport.scrollTop = state.layouts[5].top;
        resizeCallback!([], {} as ResizeObserver); await componentFlush(); flushFrames(); await componentFlush();
        expect(state.currentPage).toBe(6);
    });

    it('evicts out-of-window entries before adaptMode checks pixels, disposes scheduler-cloned canvases on mock ports, and retries refine after bilingual->source switch', async () => {
        const pages = Array.from({length: 6}, (_, index) => pageModel(index + 1, 1000, 2000));
        const makeCanvas = (width: number, height: number) => {
            const canvas = document.createElement('canvas');
            canvas.width = width; canvas.height = height;
            return canvas;
        };
        // 页 0、1 各占 2.56M，页 2、3、4 各占 11M -> 总占 38.12M（剩余仅 1.88M < 2.56M）
        const mockOutputs = new Map<number, PdfReaderRenderedPage>();
        const render = vi.fn(async (page: PdfDocumentPage, _s: PdfReaderSettings, _sig: AbortSignal, refresh?: {pixelBudget: number}) => {
            if (refresh) {
                if (_s.mode === 'bilingual') throw new Error('bilingual refine failed');
                return {sourceCanvas: makeCanvas(2000, 3000), sourceText: {element: document.createElement('div'), dispose: vi.fn()}, dispose: vi.fn()};
            }
            const isSmall = page.pageNumber <= 2;
            const out: PdfReaderRenderedPage = {
                sourceCanvas: makeCanvas(isSmall ? 1600 : 4000, isSmall ? 1600 : 2750),
                sourceText: {element: document.createElement('div'), dispose: vi.fn()},
                // 故意不清理 translatedCanvas，验证调度器自行释放克隆画布
                dispose: vi.fn(),
            };
            mockOutputs.set(page.pageNumber, out);
            return out;
        });
        const states = new Map<number, PdfReaderPageState | undefined>();
        const scheduler = new PdfReaderScheduler(pages, {render, dispose: vi.fn()}, (p, st) => states.set(p, st));
        scheduler.update([0, 1, 2, 3, 4], () => settings('layout', 1, 'source'));
        await settle(); await settle(); await settle();
        expect(render).toHaveBeenCalledTimes(5);

        // 同时把页 2、3、4 移出窗口并将页 0、1 从 source 切到 bilingual：
        // 两阶段 update 先淘汰页 2、3、4 归还 33M 像素，使页 0、1 就地克隆而不重绘！
        scheduler.update([0, 1], () => settings('layout', 1, 'bilingual'));
        expect(render).toHaveBeenCalledTimes(5);
        const page1State = states.get(1)!;
        expect(page1State.status).toBe('ready');
        const clonedCanvas = page1State.status === 'ready' ? page1State.output.translatedCanvas : undefined;
        expect(clonedCanvas).toBeTruthy();
        expect(clonedCanvas!.width).toBe(1600);

        // 在 bilingual 下高倍率 refine 失败后，切回 source 清空 refreshError/failedScale 并允许单画布 refine 成功！
        scheduler.update([0, 1], idx => ({...settings('layout', 2, 'bilingual'), refine: idx === 0}));
        await settle();
        expect(states.get(1)).toMatchObject({status: 'ready', refreshError: 'bilingual refine failed'});
        const callsAfterFail = render.mock.calls.length;
        scheduler.update([0, 1], idx => ({...settings('layout', 2, 'source'), refine: idx === 0}));
        await settle();
        expect(render.mock.calls.length).toBeGreaterThan(callsAfterFail);
        const retried = states.get(1);
        expect(retried).toMatchObject({status: 'ready'});
        expect(retried?.status === 'ready' ? retried.refreshError : undefined).toBeUndefined();

        // 再次 source -> bilingual 产生调度器克隆画布，然后 dispose：即使 mock output.dispose 不清理它，调度器也会显式归零释放。
        scheduler.update([1], () => settings('layout', 1, 'bilingual'));
        const page2State = states.get(2)!;
        const page2Clone = page2State.status === 'ready' ? page2State.output.translatedCanvas : undefined;
        expect(page2Clone?.width).toBe(1600);
        scheduler.dispose();
        expect(page2Clone).toMatchObject({width: 0, height: 0});
    });

    it('ignores non-integer PDF outline destinations cleanly', async () => {
        ports.getDocument.mockReturnValueOnce({
            promise: Promise.resolve({
                getPage: vi.fn(async () => pdfPage),
                getOutline: vi.fn(async () => [
                    {title: 'Valid Chapter', dest: [0]},
                    {title: 'Fractional Dest', dest: [1.5]},
                    {title: 'NaN Dest', dest: [Number.NaN]},
                ]),
            }),
            destroy,
        });
        const {root} = mountReader(model(2), 'source');
        await componentFlush(); flushFrames(); await componentFlush();
        click(root.querySelector('.pdf-outline-toggle')); await componentFlush();
        await vi.waitFor(() => expect(root.querySelectorAll('.pdf-outline-item')).toHaveLength(1));
        expect(root.querySelector('.pdf-outline-item span')?.textContent).toBe('Valid Chapter');
    });

    it('supports dynamic resident page limits up to 12, clamps non-finite caps, and reclaims dormant source canvases under pixel pressure in translated mode', async () => {
        expect(pdfReaderPageWindow(20, 4, [2, 3, 4, 5, 6, 7, 8], 9)).toHaveLength(9);
        expect(pdfReaderPageWindow(20, 4, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 20)).toHaveLength(12);
        expect(pdfReaderPageWindow(20, 4, [], Number.NaN)).toHaveLength(5);

        const pages = Array.from({length: 8}, (_, index) => ({
            pageNumber: index + 1, width: 600, height: 800, blocks: [], segmentIndexes: [],
        }));
        const createdSources: Array<{canvas: HTMLCanvasElement; textDispose: ReturnType<typeof vi.fn>}> = [];
        const render = vi.fn(async (_page: PdfDocumentPage, current: PdfReaderSettings) => {
            const makeCanvas = (w: number, h: number) => ({width: w, height: h, remove: vi.fn(), getContext: () => ({drawImage: vi.fn()})}) as unknown as HTMLCanvasElement;
            const sourceCanvas = current.mode !== 'translated' ? makeCanvas(3000, 3000) : undefined;
            const translatedCanvas = current.mode !== 'source' ? makeCanvas(3000, 3000) : undefined;
            const textDispose = vi.fn();
            if (sourceCanvas) createdSources.push({canvas: sourceCanvas, textDispose});
            return {
                ...(sourceCanvas ? {sourceCanvas, sourceText: {element: {} as HTMLElement, dispose: textDispose}} : {}),
                ...(translatedCanvas ? {translatedCanvas} : {}),
                pixels: (sourceCanvas ? 9_000_000 : 0) + (translatedCanvas ? 9_000_000 : 0),
                dispose: vi.fn(),
            };
        });
        const states = new Map<number, PdfReaderPageState | undefined>();
        const scheduler = new PdfReaderScheduler(pages, {render, dispose: vi.fn()}, (p, st) => states.set(p, st));
        // 先在 bilingual 渲染 2 页（共 36M 像素），再切到 translated 并扩展到 6 页（触发像素压力回收沉睡 sourceCanvas/sourceText）
        scheduler.update([0, 1], () => settings('layout', 1, 'bilingual'), pages, 6);
        await settle(); await settle();
        expect(createdSources).toHaveLength(2);
        scheduler.update([0, 1, 2, 3, 4, 5], () => settings('layout', 1, 'translated'), pages, 6);
        await settle(); await settle(); await settle();
        expect(createdSources.some(item => item.canvas.width === 0 && item.canvas.height === 0 && item.textDispose.mock.calls.length === 1)).toBe(true);
        scheduler.dispose();

        // 验证仅有 sourceText（无 sourceCanvas）且释放沉睡源后直接恢复满页预算的快速返回分支
        const textOnlyDispose = vi.fn();
        const renderTextOnly = vi.fn(async (page: PdfDocumentPage, current: PdfReaderSettings) => {
            const makeCanvas = (w: number, h: number) => ({width: w, height: h, remove: vi.fn(), getContext: () => ({drawImage: vi.fn()})}) as unknown as HTMLCanvasElement;
            const translatedCanvas = makeCanvas(3000, 3000);
            const sourceCanvas = page.pageNumber === 1 && current.mode === 'bilingual' ? makeCanvas(3000, 3000) : undefined;
            return {
                ...(sourceCanvas ? {sourceCanvas} : {}),
                ...(current.mode === 'bilingual' ? {sourceText: {element: {} as HTMLElement, dispose: textOnlyDispose}} : {}),
                translatedCanvas,
                pixels: (sourceCanvas ? 9_000_000 : 0) + 9_000_000,
                dispose: vi.fn(),
            };
        });
        const scheduler2 = new PdfReaderScheduler(pages, {render: renderTextOnly, dispose: vi.fn()}, () => {});
        scheduler2.update([0, 1, 2, 3], () => settings('layout', 1, 'bilingual'), pages, 5);
        await settle(); await settle();
        scheduler2.update([0, 1, 2, 3, 4], () => settings('layout', 1, 'translated'), pages, 5);
        await settle(); await settle();
        expect(textOnlyDispose).toHaveBeenCalled();
        scheduler2.dispose();
    });

    it('uses median page width for Fit Width on heterogeneous PDFs and caps blockColors at 200 entries via LRU', async () => {
        const doc = model(3);
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        // 第 1 页极宽（封面/展开图），第 2/3 页常规宽度 600 -> Fit Width 应按中位数 600 计算而非最大宽 1800
        doc.binary.pages[0].width = 1800;
        doc.binary.pages[1].width = 600;
        doc.binary.pages[2].width = 600;
        const reader = mountReader(doc, 'source');
        await componentFlush(); flushFrames(); await componentFlush();
        expect(reader.state.medianPageWidth).toBe(600);
        expect(reader.state.scale).toBeGreaterThan(0.8);
        mountedApp.unmount(); mountedApp = undefined;

        // 构造含 205 个段落的单页 PDF，验证 blockColors LRU 严格封顶在 200 条
        const denseDoc = model(1);
        if (denseDoc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        denseDoc.segments = Array.from({length: 205}, (_, id) => ({id, source: `Line ${id}`}));
        denseDoc.binary.pages[0].blocks = denseDoc.segments.map(seg => ({
            segmentIndex: seg.id, x: 10, y: 10 + (seg.id % 40) * 16, width: 120, height: 14,
            fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans-serif', fontWeight: 400 as const, textAlign: 'left' as const,
        }));
        denseDoc.binary.pages[0].segmentIndexes = denseDoc.segments.map(seg => seg.id);
        const denseReader = mountReader(denseDoc, 'bilingual', denseDoc.segments.map(seg => `译文 ${seg.id}`));
        await componentFlush(); flushFrames(); await componentFlush();
        await vi.waitFor(() => expect(denseReader.state.blockColors.size).toBe(200));
        expect(denseReader.state.blockColors.has('pdf-1-segment-0')).toBe(false);
        expect(denseReader.state.blockColors.has('pdf-1-segment-204')).toBe(true);
    });
});

describe('PDF figure hover controls and lightbox comparison', () => {
    it('places hover controls outside figures by default and flips inside only for figures near page top', async () => {
        const doc = model(1);
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        doc.binary.pages[0].preservedRegions = [
            {id: 'fig-normal', kind: 'figure', x: 140, y: 92, width: 240, height: 340, hasRasterImage: true},
            {id: 'fig-top', kind: 'figure', x: 140, y: 12, width: 240, height: 60, hasRasterImage: true},
        ];
        const {root} = mountReader(doc, 'bilingual', ['第一段译文'], {canTranslateFigures: true});
        await componentFlush(); flushFrames(); await componentFlush();

        const normalControls = root.querySelector('[data-pdf-figure-key="1:fig-normal"] .pdf-figure-controls');
        const topControls = root.querySelector('[data-pdf-figure-key="1:fig-top"] .pdf-figure-controls');
        expect(normalControls).toBeTruthy();
        expect(topControls).toBeTruthy();
        expect(classes(normalControls)).not.toContain('is-near-top');
        expect(classes(topControls)).toContain('is-near-top');
    });

    it('fits tall figures without clipping at 100%, uses layout-box zoom with reset and Ctrl+Wheel, switches views, and syncs split scroll and drag pan', async () => {
        const doc = model(1);
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        doc.binary.pages[0].preservedRegions = [
            {id: 'fig-transformer', kind: 'figure', x: 140, y: 92, width: 200, height: 450, hasRasterImage: true},
        ];
        const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
        const figureImages = {
            '1:fig-transformer': {
                key: '1:fig-transformer',
                pageNumber: 1,
                regionId: 'fig-transformer',
                bytes: pngBytes,
                format: 'png' as const,
                width: 400,
                height: 900,
                unchanged: false,
                lines: [
                    {sourceText: 'Output Probabilities', translatedText: '输出概率', skipped: false},
                    {sourceText: 'Softmax', translatedText: 'Softmax', skipped: true},
                ],
            },
        };
        const {root, state} = mountReader(doc, 'bilingual', ['译文'], {figureImages, canTranslateFigures: true});
        await componentFlush(); flushFrames(); await componentFlush();

        const inspectBtn = [...root.querySelectorAll('[data-pdf-figure-key="1:fig-transformer"] .pdf-figure-btn')].at(-1);
        expect(inspectBtn).toBeTruthy();
        click(inspectBtn);
        await componentFlush();

        const dialog = root.querySelector<HTMLDialogElement>('.pdf-figure-lightbox')!;
        expect(dialog.hasAttribute('open')).toBe(true);
        // Re-opening figure lightbox while already open must not invoke showModal() again.
        const lightboxShowModalCalls = (dialog.showModal as ReturnType<typeof vi.fn>).mock.calls.length;
        void state.openFigureLightbox(state.lightboxTarget);
        await componentFlush();
        expect(dialog.showModal).toHaveBeenCalledTimes(lightboxShowModalCalls);
        const origCanvas = root.querySelector<HTMLDivElement>('[data-testid="pdf-figure-lightbox-original-canvas"]')!;
        const transCanvas = root.querySelector<HTMLDivElement>('[data-testid="pdf-figure-lightbox-translated-canvas"]')!;
        expect(origCanvas).toBeTruthy();
        expect(transCanvas).toBeTruthy();

        // 模拟面板布局尺寸（420x600）与自然像素尺寸（400x900），验证 100% 完整自适应且不使用 CSS transform
        Object.defineProperties(origCanvas, {
            clientWidth: {value: 420, configurable: true, writable: true},
            clientHeight: {value: 600, configurable: true, writable: true},
            scrollWidth: {value: 420, configurable: true, writable: true},
            scrollHeight: {value: 600, configurable: true, writable: true},
            scrollLeft: {value: 0, configurable: true, writable: true},
            scrollTop: {value: 0, configurable: true, writable: true},
        });
        Object.defineProperties(transCanvas, {
            clientWidth: {value: 420, configurable: true, writable: true},
            clientHeight: {value: 600, configurable: true, writable: true},
            scrollWidth: {value: 420, configurable: true, writable: true},
            scrollHeight: {value: 600, configurable: true, writable: true},
            scrollLeft: {value: 0, configurable: true, writable: true},
            scrollTop: {value: 0, configurable: true, writable: true},
        });
        const transImg = transCanvas.querySelector('img') as HTMLImageElement;
        Object.defineProperties(transImg, {
            naturalWidth: {value: 400, configurable: true},
            naturalHeight: {value: 900, configurable: true},
        });
        transImg.dispatchEvent(new document.defaultView!.Event('load'));
        await componentFlush();

        expect(classes(transImg)).toContain('has-computed-size');
        expect(transImg.style.getPropertyValue('width')).toBe('256px');
        expect(transImg.style.getPropertyValue('height')).toBe('576px');
        expect(transImg.style.getPropertyValue('transform') || '').toBe('');
        expect(classes(origCanvas)).not.toContain('is-pannable');

        // 点击 + 放大至 200%，验证真实布局盒双轴放大并开启拖拽平移
        const zoomInBtn = root.querySelector('.pdf-figure-lightbox-zoom button[aria-label="document.pdfReading.zoomIn"]') as HTMLButtonElement;
        const zoomOutBtn = root.querySelector('.pdf-figure-lightbox-zoom button[aria-label="document.pdfReading.zoomOut"]') as HTMLButtonElement;
        const zoomResetBtn = root.querySelector('[data-testid="pdf-figure-lightbox-zoom-reset"]') as HTMLButtonElement;
        for (let step = 0; step < 4; step += 1) click(zoomInBtn);
        await componentFlush();
        expect(zoomResetBtn.textContent?.trim()).toBe('200%');
        expect(transImg.style.getPropertyValue('width')).toBe('512px');
        expect(transImg.style.getPropertyValue('height')).toBe('1152px');
        expect(classes(origCanvas)).toContain('is-pannable');

        // Ctrl+Wheel 缩小一步（200% -> 175%）
        const stage = root.querySelector('.pdf-figure-lightbox-stage')!;
        const wheelEvent = Object.assign(new document.defaultView!.Event('wheel', {bubbles: true, cancelable: true}), {ctrlKey: true, metaKey: false, deltaY: 120});
        stage.dispatchEvent(wheelEvent);
        await componentFlush();
        expect(wheelEvent.defaultPrevented).toBe(true);
        expect(zoomResetBtn.textContent?.trim()).toBe('175%');

        // 模拟放大后双栏同步滚动：滚动左栏同步右栏
        Object.assign(origCanvas, {scrollWidth: 620, scrollHeight: 1200});
        Object.assign(transCanvas, {scrollWidth: 620, scrollHeight: 1200});
        origCanvas.scrollLeft = 100;
        origCanvas.scrollTop = 300;
        origCanvas.dispatchEvent(new document.defaultView!.Event('scroll'));
        await componentFlush();
        expect(transCanvas.scrollLeft).toBe(100);
        expect(transCanvas.scrollTop).toBe(300);

        // 拖拽平移左栏，同时同步右栏
        const pointerDown = Object.assign(new document.defaultView!.Event('pointerdown', {bubbles: true}), {button: 0, clientX: 200, clientY: 200});
        origCanvas.dispatchEvent(pointerDown);
        await componentFlush();
        expect(classes(origCanvas)).toContain('is-panning');
        const pointerMove = Object.assign(new Event('pointermove', {bubbles: true}), {clientX: 160, clientY: 150});
        win.dispatchEvent(pointerMove);
        await componentFlush();
        expect(origCanvas.scrollLeft).toBe(140);
        expect(origCanvas.scrollTop).toBe(350);
        expect(transCanvas.scrollLeft).toBe(140);
        expect(transCanvas.scrollTop).toBe(350);
        win.dispatchEvent(new Event('pointerup'));
        await componentFlush();
        expect(classes(origCanvas)).not.toContain('is-panning');

        // 点击 175% 重置按钮恢复 100% 且滚动归零
        click(zoomResetBtn);
        await componentFlush();
        expect(zoomResetBtn.textContent?.trim()).toBe('100%');
        expect(origCanvas.scrollLeft).toBe(0);
        expect(origCanvas.scrollTop).toBe(0);
        expect(transCanvas.scrollLeft).toBe(0);
        expect(transCanvas.scrollTop).toBe(0);

        // 点击 − 缩小至最小 50% 后禁用 − 按钮
        for (let step = 0; step < 3; step += 1) click(zoomOutBtn);
        await componentFlush();
        expect(zoomResetBtn.textContent?.trim()).toBe('50%');
        expect(zoomOutBtn.hasAttribute('disabled')).toBe(true);

        // 切换视图模式：译文插图 -> 原始插图 -> 并排对比
        const viewButtons = [...root.querySelectorAll('.pdf-figure-lightbox-views button')];
        expect(viewButtons).toHaveLength(3);
        click(viewButtons[1]); // translated
        await componentFlush();
        expect(root.querySelector('[data-testid="pdf-figure-lightbox-original-canvas"]')).toBeNull();
        expect(root.querySelector('[data-testid="pdf-figure-lightbox-translated-canvas"]')).toBeTruthy();

        click(viewButtons[2]); // original
        await componentFlush();
        expect(root.querySelector('[data-testid="pdf-figure-lightbox-original-canvas"]')).toBeTruthy();
        expect(root.querySelector('[data-testid="pdf-figure-lightbox-translated-canvas"]')).toBeNull();

        click(viewButtons[0]); // split
        await componentFlush();
        expect(root.querySelector('[data-testid="pdf-figure-lightbox-original-canvas"]')).toBeTruthy();
        expect(root.querySelector('[data-testid="pdf-figure-lightbox-translated-canvas"]')).toBeTruthy();

        // 关闭弹窗释放状态与观察器
        dialog.close();
        await componentFlush();
        expect(state.lightboxTarget).toBeUndefined();
    });

    it('preserves readingPlans, overlayPages, and fallback outlineItems identity across off-screen streaming translations and cleans up observers on switch/unmount', async () => {
        const unobserved: Element[] = [];
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: ResizeObserverCallback) {resizeCallback = callback;}
            observe = vi.fn();
            unobserve = vi.fn((el: Element) => {unobserved.push(el);});
            disconnect = disconnect;
        });
        const twentyPageDoc = model(20);
        const initialTranslations = Array.from({length: 20}, () => '');
        const reader = mountReader(twentyPageDoc, 'bilingual', initialTranslations, {presentation: 'readable', translating: true});
        await componentFlush();
        const {state, currentTranslations, currentPresentation, currentDocument} = reader;
        const plansBefore = state.readingPlans;
        const outlineBefore = state.outlineItems;
        expect(plansBefore.size).toBeGreaterThan(0);
        expect(outlineBefore).toHaveLength(20);

        // 后台流式译文到达非当前常驻页（第 15~20 页）：readingPlans 与无书签 fallback outlineItems 必须保持引用稳定，避免触发重排锚点重测。
        for (let page = 14; page < 20; page += 1) {
            const next = [...currentTranslations.value];
            next[page] = `离屏第 ${page + 1} 页译文`;
            currentTranslations.value = next;
            await componentFlush();
            expect(state.readingPlans).toBe(plansBefore);
            expect(state.outlineItems).toBe(outlineBefore);
        }

        // 切到原版排版模式：离屏页译文更新时 overlayPages 保持引用稳定，不重复触发像素取色扫描。
        currentPresentation.value = 'layout';
        await componentFlush();
        const overlaysBefore = state.overlayPages;
        expect(overlaysBefore.size).toBeGreaterThan(0);
        const nextOffscreen = [...currentTranslations.value];
        nextOffscreen[18] = '再次更新第 19 页译文';
        currentTranslations.value = nextOffscreen;
        await componentFlush();
        expect(state.overlayPages).toBe(overlaysBefore);

        // 常驻页（第 1 页）译文更新时正常产出新 Map 与译文内容。
        const nextResident = [...currentTranslations.value];
        nextResident[0] = '第 1 页译文';
        currentTranslations.value = nextResident;
        await componentFlush();
        expect(state.overlayPages).not.toBe(overlaysBefore);
        expect(state.overlayPages.get(1)?.[0]?.translated).toBe(true);

        // 搜索后清空搜索词释放 translationLowerCache。
        state.searchQuery = '第 1 页';
        await componentFlush();
        expect(state.searchHits.length).toBeGreaterThan(0);
        expect(state.translationLowerCache.size).toBeGreaterThan(0);
        state.searchQuery = '';
        await componentFlush();
        expect(state.translationLowerCache.size).toBe(0);

        // 切回重排并切换新文档：旧 readingHosts 从 ResizeObserver 正确解绑且缓存重置。
        currentPresentation.value = 'readable';
        await componentFlush();
        const observedBeforeSwitch = state.readingHosts.size;
        expect(observedBeforeSwitch).toBeGreaterThan(0);
        unobserved.length = 0;
        currentDocument.value = model(3);
        await componentFlush();
        expect(unobserved.length).toBeGreaterThanOrEqual(observedBeforeSwitch);

        // 卸载释放所有缓存与页面状态引用。
        mountedApp.unmount();
        mountedApp = undefined;
        expect(state.states.size).toBe(0);
        expect(state.readingHeights.size).toBe(0);
        expect(state.blockColors.size).toBe(0);
        expect(state.translationLowerCache.size).toBe(0);
    });

    it('renders rotated figure-text overlays, run-level figureRegion-clamped erase rects, scaleX compression, rotated figure highlights, sourceRotation lightbox crops, and remaining-figures toolbar trigger', async () => {
        const doc = model(1);
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        doc.segments = [
            {id: 0, source: 'Accuracy (%)'},
            {id: 1, source: 'Prefix text with inline formula suffix'},
            {id: 2, source: 'Compact academic table entry'},
        ];
        const page = doc.binary.pages[0];
        page.rotation = 90;
        page.sourceRotation = 90;
        page.width = 792;
        page.height = 612;
        page.segmentIndexes = [0, 1, 2];
        page.preservedRegions = [
            {id: 'fig-chart', kind: 'figure', x: 40, y: 40, width: 220, height: 160, hasRasterImage: true},
            {id: 'fig-extra', kind: 'figure', x: 300, y: 40, width: 160, height: 140, hasRasterImage: true},
            {id: 'fig-vector', kind: 'figure', x: 40, y: 300, width: 220, height: 160},
        ];
        page.blocks = [
            {
                segmentIndex: 0, kind: 'figure-text', textAngle: -90,
                x: 42, y: 330, width: 8, height: 60, fontSize: 7, lineHeight: 8, lineCount: 1,
                fontFamily: 'sans', fontWeight: 400, textAlign: 'center',
                lines: [{x: 40, y: 328, width: 12, height: 64, text: 'Accuracy (%)'}],
            },
            {
                segmentIndex: 1, kind: 'figure-text',
                x: 60, y: 445, width: 190, height: 12, fontSize: 8, lineHeight: 9, lineCount: 1,
                fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                lines: [{
                    x: 58, y: 444, width: 210, height: 18, text: 'Prefix text with inline formula suffix',
                    runs: [
                        {x: 60, y: 445, width: 60, height: 10, text: 'Prefix text'},
                        {x: 150, y: 445, width: 120, height: 25, text: 'suffix'},
                    ],
                }],
            },
            {
                segmentIndex: 2, kind: 'table',
                x: 60, y: 240, width: 62, height: 10, fontSize: 8, lineHeight: 9, lineCount: 1,
                fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                cellBounds: {x: 58, y: 238, width: 66, height: 14},
            },
        ];
        const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
        const figureImages = {
            '1:fig-chart': {
                key: '1:fig-chart',
                pageNumber: 1,
                regionId: 'fig-chart',
                rect: {x: 40, y: 40, width: 220, height: 160},
                bytes: pngBytes,
                format: 'png' as const,
                width: 220,
                height: 160,
                lines: [],
            },
        };
        const {root, translateAllFigures} = mountReader(doc, 'bilingual', [
            '准确率（%）',
            '前缀与后缀标签',
            '较长的紧凑表格条目内容',
        ], {figureImages, canTranslateFigures: true});
        await componentFlush(); flushFrames(); await componentFlush();

        // 1. 竖排 figure-text 块使用 .vertical 与 rotate(-90deg)，不按 8px 宽纵向切碎
        const verticalBlock = root.querySelector('.pdf-translation-block[data-pdf-segment-index="0"]') as HTMLElement;
        expect(classes(verticalBlock)).toContain('vertical');
        const verticalText = verticalBlock.querySelector('.pdf-translation-text') as HTMLElement;
        expect(verticalText.style.getPropertyValue('transform')).toContain('rotate(-90deg)');
        expect([...verticalText.querySelectorAll('span')].map(span => span.textContent)).toEqual(['准确率（%）']);

        // 2. .pdf-translation-erase 基于 line.runs 生成 2 个独立擦除矩形（页坐标），并约束在 figureRegion 边界内（right<=259.5, bottom<=459.5）
        const eraseRects = [...root.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="1"]')] as HTMLElement[];
        expect(eraseRects).toHaveLength(2);
        const secondEraseLeft = Number.parseFloat(eraseRects[1].style.left);
        const secondEraseWidth = Number.parseFloat(eraseRects[1].style.width);
        const secondEraseTop = Number.parseFloat(eraseRects[1].style.top);
        const secondEraseHeight = Number.parseFloat(eraseRects[1].style.height);
        expect(secondEraseLeft + secondEraseWidth).toBeLessThanOrEqual(259.51);
        expect(secondEraseTop + secondEraseHeight).toBeLessThanOrEqual(459.51);

        // 3. 紧凑小字表格支持 minFontSize 下探与 minScaleX 横向轻压
        const tableBlock = root.querySelector('.pdf-translation-block[data-pdf-segment-index="2"]') as HTMLElement;
        const tableText = tableBlock.querySelector('.pdf-translation-text') as HTMLElement;
        expect(Number.parseFloat(tableText.style.getPropertyValue('fontSize'))).toBeLessThan(6);

        // 4. 旋转页悬停插图叠加层时经 pdfReaderDisplayRect 在原页标出高亮
        const figureOverlay = root.querySelector('.pdf-figure-overlay[data-pdf-figure-key="1:fig-chart"]') as HTMLElement;
        figureOverlay.dispatchEvent(new document.defaultView!.Event('pointerenter'));
        await componentFlush();
        const highlight = root.querySelector('.pdf-page-column:not(.translated) .pdf-source-highlight') as HTMLElement;
        expect(highlight).toBeTruthy();
        const expectedDisplay = pdfReaderDisplayRect({x: 40, y: 40, width: 220, height: 160}, page);
        expect(highlight.style.left).toBe(`${expectedDisplay.x - 3}px`);
        expect(highlight.style.top).toBe(`${expectedDisplay.y - 3}px`);

        // 5. 部分插图已译（1/2）时工具栏保留独立“翻译剩余插图”按钮并触发 translate-all-figures
        const remainingBtn = root.querySelector('[data-testid="pdf-figures-toolbar-translate-remaining"]') as HTMLButtonElement;
        expect(remainingBtn).toBeTruthy();
        click(remainingBtn);
        await componentFlush();
        expect(translateAllFigures).toHaveBeenCalledOnce();

        // 6. 打开插图放大查看器时透传 sourceRotation=90 到 PDF.js getViewport
        pdfPage.getViewport.mockClear();
        const inspectBtn = [...figureOverlay.querySelectorAll('.pdf-figure-btn')].at(-1);
        click(inspectBtn);
        await componentFlush();
        expect(pdfPage.getViewport).toHaveBeenCalledWith(expect.objectContaining({rotation: 90}));
    });
});

describe('Wave 3 PDF reader DOM reduction, dirty-batch reactivity, visible-page-range and deferred outline', () => {
    it('merges run-level erase rects into compact line/block bands clipped against preservedRegions', async () => {
        const doc = model(1);
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        const page = doc.binary.pages[0];
        page.width = 612;
        page.height = 792;
        page.preservedRegions = [
            {id: 'eq-inline', kind: 'formula', x: 140, y: 88, width: 40, height: 12},
        ];
        page.blocks = [{
            segmentIndex: 0, kind: 'text',
            x: 50, y: 70, width: 250, height: 60, fontSize: 12, lineHeight: 16, lineCount: 3,
            fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
            lines: [
                {
                    x: 50, y: 70, width: 250, height: 14, text: 'Line one with many runs',
                    runs: Array.from({length: 12}, (_, i) => ({x: 50 + i * 20, y: 70, width: 18, height: 14, text: `r${i}`})),
                },
                {
                    x: 50, y: 86, width: 250, height: 14, text: 'Line two around formula',
                    runs: Array.from({length: 12}, (_, i) => ({x: 50 + i * 20, y: 86, width: 18, height: 14, text: `s${i}`})),
                },
                {
                    x: 50, y: 102, width: 250, height: 14, text: 'Line three merged',
                    runs: Array.from({length: 12}, (_, i) => ({x: 50 + i * 20, y: 102, width: 18, height: 14, text: `t${i}`})),
                },
            ],
        }];
        const {root} = mountReader(doc, 'bilingual', ['已翻译段落文本']);
        await componentFlush(); flushFrames(); await componentFlush();

        const eraseNodes = [...root.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase')] as HTMLElement[];
        // 36 inline runs collapse down to 4 bands: line1, line2-left, line2-right, line3 (preserved formula untouched).
        expect(eraseNodes.length).toBeLessThanOrEqual(4);
        for (const el of eraseNodes) {
            const left = Number.parseFloat(el.style.left);
            const top = Number.parseFloat(el.style.top);
            const right = left + Number.parseFloat(el.style.width);
            const bottom = top + Number.parseFloat(el.style.height);
            const overlapsFormula = left < 180 && right > 140 && top < 100 && bottom > 88;
            expect(overlapsFormula).toBe(false);
        }
    });

    it('recomputes only dirty resident pages via translationBatchVersion and emits visible-page-range', async () => {
        const doc = model(6);
        const batchVersion = ref(0);
        const lastIds = ref<number[]>([]);
        const visibleRanges: Array<{firstPage: number; lastPage: number; currentPage: number}> = [];
        const translations = ref(Array.from({length: 6}, (_, i) => `译文 ${i + 1}`));
        const {document: domDoc} = {document};
        const root = domDoc.createElement('div');
        domDoc.body.append(root);
        const renderer = createRenderer<any, any>({
            createElement: tag => domDoc.createElement(tag), createText: v => domDoc.createTextNode(v), createComment: v => domDoc.createComment(v),
            setText: (n, t) => {n.nodeValue = t;}, setElementText: (n, t) => {n.textContent = t;},
            parentNode: n => n.parentNode, nextSibling: n => n.nextSibling,
            querySelector: (s: string) => domDoc.querySelector(s),
            insert: (n, p, a) => p.insertBefore(n, a || null), remove: n => n.remove(),
            patchProp: (n, key, old, val) => {
                if (key.startsWith('on')) {if (key.includes(':')) return; const ev = key.slice(2).toLowerCase(); if (old) n.removeEventListener(ev, old); if (val) n.addEventListener(ev, val);}
                else if (key === 'style') {if (typeof val === 'string') n.style.cssText = val; else for (const [k, v] of Object.entries(val || {})) n.style.setProperty(k, String(v));}
                else if (val == null || (val === false && !key.startsWith('aria-'))) n.removeAttribute(key);
                else n.setAttribute(key, String(val));
            },
        });
        mountedApp = renderer.createApp({
            setup: () => () => h(PdfReader, {
                document: doc, mode: 'bilingual', translations: translations.value,
                translationBatchVersion: batchVersion.value, lastBatchSegmentIds: lastIds.value,
                onVisiblePageRange: (range: {firstPage: number; lastPage: number; currentPage: number}) => {visibleRanges.push(range);},
            }),
        });
        mountedApp.mount(root);
        await componentFlush(); flushFrames(); await componentFlush();
        expect(visibleRanges.length).toBeGreaterThanOrEqual(1);
        expect(visibleRanges[0]).toMatchObject({firstPage: 1, currentPage: 1});
        expect(visibleRanges[0].lastPage).toBeGreaterThanOrEqual(1);

        const state = mountedApp._instance.subTree.component.setupState;
        const page1Before = state.overlayPages.get(1);
        const page2Before = state.overlayPages.get(2);
        expect(page1Before).toBeTruthy();
        expect(page2Before).toBeTruthy();

        // Mutate segment 0 (page 1) in-place and bump translationBatchVersion with lastBatchSegmentIds=[0].
        translations.value[0] = '译文 1（已更新）';
        lastIds.value = [0];
        batchVersion.value = 1;
        await componentFlush();
        expect(state.overlayPages.get(1)).not.toBe(page1Before);
        expect(state.overlayPages.get(1)[0].lines.map((l: {text: string}) => l.text).join('')).toContain('已更新');
        // Clean resident page 2 reuses the exact cached array reference in O(1).
        expect(state.overlayPages.get(2)).toBe(page2Before);
    });

    it('defers loadNativeOutline until Page 1 reaches ready status', async () => {
        const page1Gate = deferred<void>();
        const getOutline = vi.fn(async () => [{title: 'Deferred Heading', dest: [0]}]);
        const gatedPage = {
            ...pdfPage,
            render: vi.fn(() => ({promise: page1Gate.promise, cancel: vi.fn()})),
        };
        ports.getDocument.mockReturnValueOnce({
            promise: Promise.resolve({getPage: vi.fn(async () => gatedPage), getOutline}),
            destroy,
        });
        const doc = model(2);
        mountReader(doc, 'source');
        await componentFlush();
        // Page 1 has not finished painting yet, so getOutline must not contend with initial paint.
        expect(getOutline).not.toHaveBeenCalled();

        page1Gate.resolve();
        await vi.waitFor(() => expect(getOutline).toHaveBeenCalledOnce());
    });

    it('preserves table cell erase rects, skips grazing preserved regions, clips inline formulas by run, and self-heals vertical margin blocks', async () => {
        const doc = model(1);
        doc.segments = [
            {id: 0, source: 'Model A score', role: 'paragraph'},
            {id: 1, source: 'Attention Is All You Need', role: 'heading'},
            {id: 2, source: 'Before formula after', role: 'paragraph'},
            {id: 3, source: 'arXiv:1706.03762', role: 'paragraph'},
            {id: 4, source: 'Line one\nLine two', role: 'paragraph'},
        ];
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        const page = doc.binary.pages[0];
        page.segmentIndexes = [0, 1, 2, 3, 4];
        page.preservedRegions = [
            {id: 'tbl-1', kind: 'table', x: 30, y: 30, width: 220, height: 100},
            {id: 'fig-graze', kind: 'figure', x: 20, y: 173, width: 200, height: 60},
            {id: 'eq-inline', kind: 'formula', x: 100, y: 260, width: 30, height: 14},
            {id: 'eq-between', kind: 'formula', x: 40, y: 330, width: 140, height: 2},
        ];
        page.blocks = [
            {
                segmentIndex: 0, x: 40, y: 50, width: 100, height: 12, fontSize: 10, lineHeight: 12, lineCount: 1,
                fontFamily: 'sans', fontWeight: 400, textAlign: 'left', kind: 'table',
                cellBounds: {x: 35, y: 45, width: 120, height: 24},
                lines: [{x: 40, y: 50, width: 100, height: 12, text: 'Model A score', runs: [{x: 40, y: 50, width: 100, height: 12, text: 'Model A score'}]}],
            },
            {
                segmentIndex: 1, x: 40, y: 160, width: 180, height: 12, fontSize: 12, lineHeight: 14, lineCount: 1,
                fontFamily: 'serif', fontWeight: 700, textAlign: 'left', kind: 'heading',
                lines: [{x: 40, y: 160, width: 180, height: 12, text: 'Attention Is All You Need'}],
            },
            {
                segmentIndex: 2, x: 40, y: 260, width: 150, height: 12, fontSize: 10, lineHeight: 12, lineCount: 1,
                fontFamily: 'serif', fontWeight: 400, textAlign: 'left', kind: 'text',
                lines: [{
                    x: 40, y: 260, width: 150, height: 12, text: 'Before formula after',
                    runs: [
                        {x: 40, y: 260, width: 50, height: 12, text: 'Before'},
                        {x: 100, y: 260, width: 30, height: 12, text: 'formula'},
                        {x: 140, y: 260, width: 50, height: 12, text: 'after'},
                    ],
                }],
            },
            {
                segmentIndex: 3, x: 8, y: 400, width: 18, height: 160, fontSize: 136, lineHeight: 136, lineCount: 1,
                fontFamily: 'sans', fontWeight: 400, textAlign: 'left', kind: 'text',
                lines: [{x: 8, y: 400, width: 18, height: 160, text: 'arXiv:1706.03762'}],
            },
            {
                segmentIndex: 4, x: 40, y: 318, width: 140, height: 26, fontSize: 10, lineHeight: 12, lineCount: 2,
                fontFamily: 'serif', fontWeight: 400, textAlign: 'left', kind: 'text',
                lines: [
                    {x: 40, y: 318, width: 140, height: 12, text: 'Line one'},
                    {x: 40, y: 332, width: 140, height: 12, text: 'Line two'},
                ],
            },
        ];

        const {root} = mountReader(doc, 'bilingual', [
            '模型 A 分数',
            '注意力即你所需',
            '前 公式 后',
            'arXiv:1706.03762 译',
            '第一行\n第二行',
        ]);
        await componentFlush(); flushFrames(); await componentFlush();

        // 1. Table cell inside preserved table region keeps its erase rect instead of being wiped out.
        const tableErase = root.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="0"]');
        expect(tableErase).toHaveLength(1);

        // 2. Grazing figure overlapping only the +2px bottom padding does not slice heading erase rect.
        const headingErase = [...root.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="1"]')] as HTMLElement[];
        expect(headingErase).toHaveLength(1);
        expect(Number.parseFloat(headingErase[0].style.width)).toBeGreaterThanOrEqual(180);

        // 3. Inline formula splits line erase band around formula (x: 100..130 in page coords) so formula stays untouched.
        const formulaErase = [...root.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="2"]')] as HTMLElement[];
        expect(formulaErase).toHaveLength(2);
        expect(Number.parseFloat(formulaErase[0].style.left) + Number.parseFloat(formulaErase[0].style.width)).toBeLessThanOrEqual(100.5);
        expect(Number.parseFloat(formulaErase[1].style.left)).toBeGreaterThanOrEqual(129.5);

        // 4. Tall narrow rotated margin block without textAngle self-heals into vertical rotate(-90deg) with sane fontSize.
        const verticalBlock = root.querySelector('.pdf-translation-block[data-pdf-segment-index="3"]') as HTMLElement;
        expect(classes(verticalBlock)).toContain('vertical');
        const verticalText = verticalBlock.querySelector('.pdf-translation-text') as HTMLElement;
        expect(verticalText.style.getPropertyValue('transform')).toContain('rotate(-90deg)');
        expect(Number.parseFloat(verticalText.style.getPropertyValue('fontSize'))).toBeLessThanOrEqual(18);
        expect(Number.parseFloat(verticalBlock.style.width)).toBeLessThanOrEqual(25);

        // 5. Two lines separated by an intervening formula are NOT merged across the formula region.
        const splitErase = [...root.querySelectorAll('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="4"]')] as HTMLElement[];
        expect(splitErase).toHaveLength(2);
    });

    it('never paints translation blocks, erase masks, or pending spinners over translated or raster figure overlays', async () => {
        const doc = model(1);
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        const rasterRect = {x: 196, y: 72, width: 218, height: 322};
        const targetOnlyRect = {x: 40, y: 420, width: 160, height: 100};
        doc.segments = [
            {id: 0, source: 'Add & Norm'},
            {id: 1, source: 'Positional Encoding'},
            {id: 2, source: 'Figure 1: The Transformer'},
            {id: 3, source: 'Overlay Covered Block'},
            {id: 4, source: 'Pending Covered Block'},
        ];
        doc.binary.pages[0].segmentIndexes = [0, 1, 2, 3, 4];
        doc.binary.pages[0].preservedRegions = [
            {id: 'figure-1', kind: 'figure', ...rasterRect, hasRasterImage: true, imageRect: rasterRect},
            // Has hasRasterImage without imageRect so pdfOverlayBlocks keeps seg 3/4, testing reactive template suppression
            {id: 'figure-2', kind: 'figure', ...targetOnlyRect, hasRasterImage: true},
        ];
        doc.binary.pages[0].blocks = [
            {segmentIndex: 0, x: 240, y: 120, width: 80, height: 14, kind: 'text', fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            {segmentIndex: 1, x: 220, y: 260, width: 90, height: 14, kind: 'text', fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            {segmentIndex: 2, x: 196, y: 402, width: 218, height: 12, kind: 'caption', fontSize: 9, lineHeight: 11, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            {segmentIndex: 3, x: 60, y: 440, width: 100, height: 14, kind: 'text', fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            {segmentIndex: 4, x: 60, y: 470, width: 100, height: 14, kind: 'text', fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
        ];
        const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
        const figureImages = {
            '1:figure-1': {key: '1:figure-1', pageNumber: 1, regionId: 'figure-1', rect: rasterRect, bytes: pngBytes, format: 'png' as const, width: 218, height: 322, unchanged: false, lines: []},
            '1:figure-2': {key: '1:figure-2', pageNumber: 1, regionId: 'figure-2', rect: targetOnlyRect, bytes: pngBytes, format: 'png' as const, width: 160, height: 100, unchanged: false, lines: []},
        };
        const {root} = mountReader(doc, 'bilingual', ['加法与标准化', '位置编码', '图 1：Transformer', '被覆盖译文', ''], {
            figureImages,
            translating: true,
            canTranslateFigures: true,
        });
        await componentFlush(); flushFrames(); await componentFlush();

        const fig1Overlay = root.querySelector('.pdf-figure-overlay[data-pdf-figure-key="1:figure-1"]')!;
        expect(classes(fig1Overlay)).toContain('is-translated');
        expect(fig1Overlay.querySelector('.pdf-figure-image-img')).toBeTruthy();
        expect(fig1Overlay.querySelector('.pdf-figure-controls')).toBeTruthy();
        // OCR blocks inside figure-1 imageRect are never rendered
        expect(root.querySelector('[data-pdf-segment-index="0"]')).toBeNull();
        expect(root.querySelector('[data-pdf-segment-index="1"]')).toBeNull();
        // External caption outside imageRect remains rendered
        expect(root.querySelector('.pdf-translation-block[data-pdf-segment-index="2"]')).toBeTruthy();
        // Blocks covered by translated figure-2 (even without imageRect) and pending spinner are hidden while showing translation
        expect(root.querySelector('[data-pdf-segment-index="3"]')).toBeNull();
        expect(root.querySelector('[data-pdf-pending-segment="4"]')).toBeNull();

        // Toggle figure-1 to "查看原图" -> OCR blocks inside imageRect still do NOT render garbled erase masks
        const fig1Toggle = root.querySelector('.pdf-figure-overlay[data-pdf-figure-key="1:figure-1"] .pdf-figure-btn') as HTMLButtonElement;
        click(fig1Toggle);
        await componentFlush();
        expect(classes(fig1Overlay)).not.toContain('is-translated');
        expect(root.querySelector('[data-pdf-segment-index="0"]')).toBeNull();
        expect(root.querySelector('[data-pdf-segment-index="1"]')).toBeNull();
        expect(root.querySelector('.pdf-translation-block[data-pdf-segment-index="2"]')).toBeTruthy();

        // Toggle figure-2 to "查看原图" -> targetOnlyRect block reactively reappears
        const fig2Toggle = root.querySelector('.pdf-figure-overlay[data-pdf-figure-key="1:figure-2"] .pdf-figure-btn') as HTMLButtonElement;
        click(fig2Toggle);
        await componentFlush();
        expect(root.querySelector('.pdf-translation-block[data-pdf-segment-index="3"]')).toBeTruthy();
        expect(root.querySelector('[data-pdf-pending-segment="4"]')).toBeTruthy();
    });

    it('separates erase layer ahead of all translation blocks, clips erase against email sibling and rules, and matches academic serif fonts', async () => {
        const doc = model(1);
        if (doc.binary?.kind !== 'pdf') throw new Error('Expected PDF model');
        doc.segments = [
            {id: 0, source: 'Paragraph ending with Figure 1 (c):'},
            {id: 1, source: '(1) Anomaly Notification.'},
            {id: 2, source: '1Tsinghua University 2Pigsty 3ModelBest'},
            {id: 3, source: 'Figure 1: Database diagnosis is a complex problem handled by human expertise.'},
        ];
        const page = doc.binary.pages[0];
        page.segmentIndexes = [0, 1, 2, 3];
        page.layoutBoundaries = [{x: 50, y: 74, width: 240, height: 0}];
        page.preservedRegions = [
            {id: 'figure-1', kind: 'figure', x: 316.25, y: 173.33, width: 246.74, height: 163.18, hasRasterImage: true, imageRect: {x: 333.9, y: 173.35, width: 69.31, height: 65.32}},
            {id: 'figure-right-edge', kind: 'figure', x: 520, y: 173.33, width: 69.31, height: 65.32, hasRasterImage: true},
            {id: 'figure-wide', kind: 'figure', x: 100, y: 460, width: 220, height: 80, hasRasterImage: true},
        ];
        page.blocks = [
            {segmentIndex: 0, x: 53.8, y: 637.5, width: 241.3, height: 41.87, fontSize: 8.97, lineHeight: 10.96, lineCount: 1, fontFamily: 'NTLVIM+LinLibertineT', fontWeight: 400, textAlign: 'left', kind: 'text'},
            {segmentIndex: 1, x: 53.25, y: 678.26, width: 241.78, height: 12.07, fontSize: 8.97, lineHeight: 10.96, lineCount: 1, fontFamily: 'DJRLPJ+LinBiolinumTB', fontWeight: 700, textAlign: 'left', kind: 'text'},
            {segmentIndex: 2, x: 222.68, y: 139.95, width: 167.47, height: 12.36, fontSize: 9.96, lineHeight: 9.96, lineCount: 1, fontFamily: 'AAAAAH+Charter-Italic', fontWeight: 400, textAlign: 'left', kind: 'text'},
            {segmentIndex: 3, x: 317.96, y: 349.67, width: 200, height: 52.8, fontSize: 8.97, lineHeight: 10.96, lineCount: 3, fontFamily: 'NTLVIM+LinLibertineT', fontWeight: 400, textAlign: 'left', kind: 'caption'},
            {segmentIndex: -1, x: 175.02, y: 154.3, width: 262.96, height: 9.96, fontSize: 9.96, lineHeight: 9.96, lineCount: 1, fontFamily: 'sans-serif', fontWeight: 400, textAlign: 'center', kind: 'metadata', preserveSource: true},
        ];
        const {root} = mountReader(doc, 'bilingual', [
            '如图 1 (c)）：',
            '（1）异常通知。',
            '1清华大学 2Pigsty 3ModelBest',
            '图 1：数据库诊断是一个主要由人类专业知识处理的复杂问题 —（a）数据库供应商异常的根本原因示例；（b）诊断方法比较。',
        ]);
        await componentFlush(); flushFrames(); await componentFlush();

        const layer = root.querySelector('.pdf-translation-layer')!;
        const children = [...layer.children];
        const eraseLayerIndex = children.findIndex(el => classes(el).includes('pdf-translation-erase-layer'));
        const firstBlockIndex = children.findIndex(el => classes(el).includes('pdf-translation-block'));
        expect(eraseLayerIndex).toBeGreaterThanOrEqual(0);
        expect(firstBlockIndex).toBeGreaterThan(eraseLayerIndex);
        // No erase mask ever lives inside a translation block
        expect(root.querySelectorAll('.pdf-translation-block .pdf-translation-erase')).toHaveLength(0);
        // Affiliation erase mask stops cleanly before the preserved email line (y=154.30)
        const affiliationErase = root.querySelector('.pdf-translation-erase-layer .pdf-translation-erase[data-pdf-erase-segment="2"]') as HTMLElement;
        expect(Number.parseFloat(affiliationErase.style.top) + Number.parseFloat(affiliationErase.style.height)).toBeLessThanOrEqual(154.06);
        // Block 0 (LinLibertineT) & Block 2 (Charter-Italic) get serif font; Block 1 (LinBiolinumTB) stays sans
        const font0 = (root.querySelector('.pdf-translation-block[data-pdf-segment-index="0"] .pdf-translation-text') as HTMLElement).style.getPropertyValue('fontFamily');
        const font1 = (root.querySelector('.pdf-translation-block[data-pdf-segment-index="1"] .pdf-translation-text') as HTMLElement).style.getPropertyValue('fontFamily');
        const font2 = (root.querySelector('.pdf-translation-block[data-pdf-segment-index="2"] .pdf-translation-text') as HTMLElement).style.getPropertyValue('fontFamily');
        expect(font0).toContain('serif');
        expect(font1).toContain('sans-serif');
        expect(font2).toContain('serif');
        // Block-sampled background CSS variable propagates to erase mask
        expect(affiliationErase.style.getPropertyValue('--pdf-block-background')).toMatch(/^rgb\(|^#fff$/);
        // Multi-line captions stay ragged-left (no text-align-last: justify stretching)
        const captionSpans = [...root.querySelectorAll('.pdf-translation-block[data-pdf-segment-index="3"] .pdf-translation-text > span')];
        expect(captionSpans.length).toBeGreaterThanOrEqual(2);
        expect(captionSpans.every(span => !classes(span).includes('justified'))).toBe(true);
        // Figure controls tuck inside top-right when a text/metadata block sits tightly above the figure,
        // and anchor left for narrow figures with room on the right so controls don't spill into adjacent prose
        const figureControls = root.querySelector('.pdf-figure-overlay[data-pdf-figure-key="1:figure-1"] .pdf-figure-controls')!;
        expect(classes(figureControls)).toContain('is-near-top');
        expect(classes(figureControls)).toContain('is-anchor-left');
        const rightEdgeControls = root.querySelector('.pdf-figure-overlay[data-pdf-figure-key="1:figure-right-edge"] .pdf-figure-controls')!;
        expect(classes(rightEdgeControls)).not.toContain('is-anchor-left');
        const wideControls = root.querySelector('.pdf-figure-overlay[data-pdf-figure-key="1:figure-wide"] .pdf-figure-controls')!;
        expect(classes(wideControls)).not.toContain('is-anchor-left');
    });
});
