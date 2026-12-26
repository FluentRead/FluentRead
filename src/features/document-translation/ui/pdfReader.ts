/**
 * @file src/features/document-translation/ui/pdfReader.ts
 * 重排边界：原文、双语与译文统一使用计划中的原图区域；裁剪后释放整页栅格且不创建隐藏文字层，正文由响应式 HTML 提供。
 * 文件职责：为 PDF 阅读器提供有界页面调度和浏览器原页渲染，使用锁定版本的 PDF.js TextLayer 让文字选择与原版面一致。
 * 主要内容：按可见页优先维护有界动态常驻窗口（默认 5 页、缩小时按视口可见页数动态扩展至最多 12 页且受总像素上限约束）与两项并发，同源 OCR 检查点更新模型并复用底图；原版阅读的页面键与模式和缩放解耦，切换原文、双语与译文时复用已就绪的原页画布和文字层并按需复制或释放译文画布，仅译文模式下遇像素预算压力或清晰度补绘时自动回收休眠的原页画布与文字层，像素预算紧张时优先保障未渲染页并回收低优先级预取或补绘；重排模式用结构指纹替代整页 JSON 序列化，原图区域变更才重裁剪；共享 PDF 加载租约，离屏和卸载释放资源，失败可重试。
 * 模块边界：调度器只调用注入的渲染端口；浏览器渲染端口依赖 PDF.js 和文档预览资源，不发起翻译请求、不修改原始文件或负责入口挂载。
 */
import type {PDFPageProxy, TextLayer} from 'pdfjs-dist/legacy/build/pdf.mjs';
import type {DocumentRenderMode, ParsedDocument, PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {acquirePdfDocument, sampledPdfBlockColors} from '@/src/features/document-translation/ui/pdfPreview';
import {buildPdfReadingPlan, type PdfReadingPresentation, type PdfReadingRect, type PdfReadingRegionEntry} from '@/src/features/document-translation/core/pdfReadingPlan';
import {DEFAULT_MAX_RETAINED_BYTES, DEFAULT_MAX_RETAINED_CANVASES, PdfCanvasReclaimer, reclaimCanvasBackingStore} from '@/src/features/document-translation/pdf/canvasReclaimer';

export type PdfReaderMode = 'source' | DocumentRenderMode;
export const PDF_READER_MAX_RESIDENT_PAGES = 5;
export const PDF_READER_MAX_DYNAMIC_RESIDENT_PAGES = 12;
/** 一页的全部画布（对照阅读时是原文与译文两张）合计的像素上限：足够在高分屏上按 2 倍像素比渲染整页，又只有 PDF.js 默认单页上限的一半。 */
export const PDF_READER_MAX_PAGE_PIXELS = 8_000_000;
/** 动态扩展常驻页时的全局画布像素硬上限，避免缩小视图导致内存飙升。 */
export const PDF_READER_MAX_TOTAL_PIXELS = 48_000_000;
export const PDF_READER_MAX_CANVAS_EDGE = 8192;
export const PDF_READER_RENDER_CONCURRENCY = 2;
/** 只补绘实际分辨率有明显提升的页面，微小捏合及达到像素上限后沿用旧图。 */
const MIN_RASTER_INCREASE = 1.1;
const COLOR_SAMPLE_SCALE = 0.25;
let pdfJsModule: Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>;

export interface PdfReaderSettings {
    scale: number;
    mode: PdfReaderMode;
    presentation?: PdfReadingPresentation;
    /** 与界面同页计划一致的裁剪范围；显式空数组表示当前没有原图区域，未提供才使用兼容源计划。 */
    regionEntries?: readonly PdfReadingRegionEntry[];
    /** 原版页面的底图可以在当前页进入视口后按需补足清晰度。 */
    refine?: boolean;
    /** 离屏双语页仅保留单张原页位图；进入视口时再按需复制译文画布。 */
    visible?: boolean;
    /** 同一原版页面的缩放独立于缓存身份；阅读方式和重排裁剪变化仍使结果失效。 */
    key: string;
}

export interface PdfReaderRenderedPage {
    sourceCanvas?: HTMLCanvasElement;
    sourceText?: {element: HTMLElement; dispose: () => void};
    translatedCanvas?: HTMLCanvasElement;
    regions?: ReadonlyMap<string, HTMLCanvasElement>;
    sampleBlockColors?: (x: number, y: number, width: number, height: number) => {background: [number, number, number]; foreground: string};
    dispose: () => void;
}

export type PdfReaderPageState =
    | {status: 'loading'}
    | {status: 'ready'; output: PdfReaderRenderedPage; refreshError?: string}
    | {status: 'error'; message: string};

export interface PdfReaderRenderPort {
    render: (page: PdfDocumentPage, settings: PdfReaderSettings, signal: AbortSignal, rasterRefresh?: {pixelBudget: number; keepSourceText: boolean}) => Promise<PdfReaderRenderedPage>;
    dispose: () => void;
}

function clampResidentLimit(maxResident: number): number {
    if (!Number.isFinite(maxResident)) return PDF_READER_MAX_RESIDENT_PAGES;
    return Math.max(PDF_READER_MAX_RESIDENT_PAGES, Math.min(PDF_READER_MAX_DYNAMIC_RESIDENT_PAGES, Math.floor(maxResident)));
}

/** 把视口附近页按距离排序，可见页面始终排在预取页前；支持缩小视图按可见页数动态扩展上限。 */
export function pdfReaderPageWindow(
    pageCount: number,
    currentIndex: number,
    visibleIndexes: readonly number[] = [],
    maxResident = PDF_READER_MAX_RESIDENT_PAGES,
): number[] {
    if (pageCount <= 0) return [];
    const limit = clampResidentLimit(maxResident);
    const current = Math.max(0, Math.min(pageCount - 1, currentIndex));
    const visible = [...new Set(visibleIndexes)].filter(index => index >= 0 && index < pageCount);
    visible.sort((left, right) => Math.abs(left - current) - Math.abs(right - current));
    const candidates = [...visible, current];
    for (let distance = 1; distance <= limit; distance += 1) {
        if (current + distance < pageCount) candidates.push(current + distance);
        if (current - distance >= 0) candidates.push(current - distance);
    }
    return [...new Set(candidates)].slice(0, limit);
}

/** 画布像素限制在源文与译文的合计预算中；预算内固定按 2 倍像素比渲染，CSS 缩放与文本层不受影响。 */
export function pdfReaderCanvasSize(width: number, height: number, _devicePixelRatio: number, canvasCount = 1, pixelBudget = PDF_READER_MAX_PAGE_PIXELS): {width: number; height: number; outputScale: number} {
    if (!Number.isFinite(pixelBudget) || pixelBudget < 1) throw new RangeError('PDF 页面像素预算不足');
    const pixelLimit = Math.floor(pixelBudget);
    const pixelsPerCanvas = pixelLimit / Math.max(1, canvasCount);
    const safeWidth = Math.max(1, Number.isFinite(width) ? width : 1);
    const safeHeight = Math.max(1, Number.isFinite(height) ? height : 1);
    const outputScale = Math.min(
        // 至少按 2 倍超采样：1 倍屏上细小的论文字形经缩小后更锐利，窗口报告的像素比偏低时也不会发虚。
        2,
        Math.sqrt(pixelsPerCanvas / safeWidth / safeHeight),
        PDF_READER_MAX_CANVAS_EDGE / Math.max(safeWidth, safeHeight),
        pixelsPerCanvas / Math.max(safeWidth, safeHeight),
    );
    return {width: Math.max(1, Math.floor(safeWidth * outputScale)), height: Math.max(1, Math.floor(safeHeight * outputScale)), outputScale};
}

const blockKeyCache = new WeakMap<readonly unknown[], {length: number; value: string}>();
const preservedKeyCache = new WeakMap<readonly unknown[], {length: number; value: string}>();

function blocksFingerprint(blocks: readonly PdfDocumentPage['blocks'][number][]): string {
    const cached = blockKeyCache.get(blocks);
    if (cached && cached.length === blocks.length) return cached.value;
    let value = String(blocks.length);
    for (const block of blocks) {
        value += `|${block.segmentIndex},${block.x},${block.y},${block.width},${block.height},${block.kind ?? ''},${block.preserveSource ? 1 : 0}`;
    }
    blockKeyCache.set(blocks, {length: blocks.length, value});
    return value;
}

function preservedFingerprint(regions: PdfDocumentPage['preservedRegions']): string {
    if (!regions?.length) return '';
    const cached = preservedKeyCache.get(regions);
    if (cached && cached.length === regions.length) return cached.value;
    let value = String(regions.length);
    for (const region of regions) {
        value += `|${region.id},${region.kind},${region.x},${region.y},${region.width},${region.height}`;
    }
    preservedKeyCache.set(regions, {length: regions.length, value});
    return value;
}

/** 原图区域身份和坐标变更才重裁剪；键不含译文、角色或片段关联，原版模式与展示模式解耦以复用已就绪的原页画布与文字层。 */
export function pdfReaderPageKey(page: PdfDocumentPage, scale: number, mode: PdfReaderMode, presentation?: PdfReadingPresentation, regionEntries?: readonly PdfReadingRegionEntry[]): string {
    if (presentation === 'readable') {
        let regionsKey = '';
        if (regionEntries !== undefined) {
            regionsKey = `\x1e${regionEntries
                .map(entry => `${entry.id}:${entry.sourceRect.x},${entry.sourceRect.y},${entry.sourceRect.width},${entry.sourceRect.height}`)
                .sort()
                .join('|')}`;
        }
        return `readable:${scale}:${mode}:${blocksFingerprint(page.blocks)}:${preservedFingerprint(page.preservedRegions)}${regionsKey}`;
    }
    return 'layout';
}

/** 原坐标裁剪映射到实际展示旋转，不改变原画布或源文件。 */
export function pdfReaderDisplayRect(rect: PdfReadingRect, page: PdfDocumentPage): PdfReadingRect {
    if (page.rotation === 90) return {x: page.width - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width};
    if (page.rotation === 180) return {x: page.width - rect.x - rect.width, y: page.height - rect.y - rect.height, width: rect.width, height: rect.height};
    if (page.rotation === 270) return {x: rect.y, y: page.height - rect.x - rect.width, width: rect.height, height: rect.width};
    return rect;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal, releaseLate?: (value: T) => void): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once: true});
        if (signal.aborted) abort();
        promise.then(value => {
            if (signal.aborted) {releaseLate?.(value); return;}
            resolve(value);
        }, reject).catch(reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

/** 原页 Canvas 与 PDF.js 文本流同时渲染；任何取消都会立即释放像素与 DOM。 */
export function createPdfReaderRenderPort(document: ParsedDocument): PdfReaderRenderPort {
    const binary = document.binary;
    if (binary?.kind !== 'pdf') throw new Error('PDF 文档状态无效，请重新打开文件');
    let lease: ReturnType<typeof acquirePdfDocument> | undefined;
    let disposed = false;
    const activeControllers = new Set<AbortController>();
    const resource = () => {
        if (lease?.signal.aborted) {lease.release(); lease = undefined;}
        if (!lease) {
            const next = acquirePdfDocument(binary.bytes);
            lease = next;
            void next.promise.catch(() => {if (lease === next) {next.release(); lease = undefined;}});
        }
        return lease;
    };
    return {
        dispose: () => {
            if (disposed) return;
            disposed = true;
            activeControllers.forEach(controller => controller.abort());
            lease?.release();
            lease = undefined;
        },
        render: async (model, settings, signal, rasterRefresh) => {
            if (disposed) throw new DOMException('PDF 阅读器已关闭', 'AbortError');
            signal.throwIfAborted();
            const shared = resource();
            const controller = new AbortController();
            activeControllers.add(controller);
            const abort = () => controller.abort(signal.reason);
            const unload = () => controller.abort(shared.signal.reason);
            signal.addEventListener('abort', abort, {once: true});
            shared.signal.addEventListener('abort', unload, {once: true});
            let page: PDFPageProxy | undefined;
            let canvas: HTMLCanvasElement | undefined;
            let translatedCanvas: HTMLCanvasElement | undefined;
            const regions = new Map<string, HTMLCanvasElement>();
            let renderTask: ReturnType<PDFPageProxy['render']> | undefined;
            let released = false;
            let completed = false;
            const result: PdfReaderRenderedPage = {dispose};
            const colorSampler = createPageColorSampler(() => result.translatedCanvas ?? result.sourceCanvas);
            function dispose() {
                if (released) return;
                released = true;
                renderTask?.cancel();
                result.sourceText?.dispose();
                colorSampler.dispose();
                for (const entry of new Set([canvas, translatedCanvas, result.sourceCanvas, result.translatedCanvas, ...regions.values()])) {
                    reclaimCanvasBackingStore(entry, {removeFromDom: true});
                }
            }
            controller.signal.addEventListener('abort', dispose, {once: true});
            try {
                const pdf = await abortable(shared.promise, controller.signal);
                page = await abortable(pdf.getPage(model.pageNumber), controller.signal, late => {late.cleanup();});
                controller.signal.throwIfAborted();
                const module = await abortable(pdfJsModule ||= import('pdfjs-dist/legacy/build/pdf.mjs'), controller.signal);
                controller.signal.throwIfAborted();
                const viewport = page.getViewport({scale: settings.scale});
                const readable = settings.presentation === 'readable';
                const showSource = !readable && settings.mode !== 'translated';
                const needTranslatedCanvas = !readable && settings.mode !== 'source' && !(settings.mode === 'bilingual' && settings.visible === false);
                const regionEntries = readable
                    ? settings.regionEntries ?? buildPdfReadingPlan(document, model, []).entries.filter(entry => entry.kind === 'region') : [];
                const regionArea = regionEntries.reduce((sum, entry) => sum + entry.sourceRect.width * entry.sourceRect.height * settings.scale ** 2, 0);
                const canvasCount = readable ? 1 + regionArea / Math.max(1, viewport.width * viewport.height) : showSource && needTranslatedCanvas ? 2 : 1;
                // 每个原图至少占一个像素；先预留，防止超细区域的向上取整累积突破上限。
                const pixelBudget = rasterRefresh?.pixelBudget ?? PDF_READER_MAX_PAGE_PIXELS;
                const size = pdfReaderCanvasSize(viewport.width, viewport.height, window.devicePixelRatio, canvasCount, pixelBudget - regionEntries.length);
                canvas = globalThis.document.createElement('canvas');
                canvas.width = size.width;
                canvas.height = size.height;
                canvas.style.width = `${model.width}px`;
                canvas.style.height = `${model.height}px`;
                canvas.setAttribute('aria-hidden', 'true');
                canvas.setAttribute('data-pdf-resource', 'source');
                // 颜色采样统一走 0.25x 离屏软件画布，全分辨率画布始终保留 GPU 加速。
                const context = canvas.getContext('2d', {alpha: false});
                if (!context) throw new Error('浏览器 Canvas 初始化失败');
                renderTask = page.render({canvas: null, canvasContext: context, viewport, transform: [size.outputScale, 0, 0, size.outputScale, 0, 0], background: '#ffffff'});
                const work = [abortable(renderTask.promise, controller.signal)];
                if (showSource && !rasterRefresh?.keepSourceText) {
                    const textViewport = settings.scale === 1 ? viewport : page.getViewport({scale: 1});
                    const text = globalThis.document.createElement('div');
                    let textLayer: TextLayer | undefined;
                    result.sourceText = {element: text, dispose: () => {textLayer?.cancel(); text.replaceChildren(); text.remove();}};
                    text.className = 'fluentread-pdf-text-layer';
                    text.setAttribute('data-fluentread-pdf-text', '');
                    text.setAttribute('data-pdf-page-number', String(model.pageNumber));
                    text.lang = 'und';
                    text.style.setProperty('--total-scale-factor', String(textViewport.scale * textViewport.userUnit));
                    const layer = textLayer = new module.TextLayer({textContentSource: page.streamTextContent(), container: text, viewport: textViewport});
                    work.push(abortable(layer.render(), controller.signal).then(() => {
                        text.setAttribute('data-fluentread-pdf-page-text', layer.textContentItemsStr.join(' '));
                    }));
                }
                await Promise.all(work);
                controller.signal.throwIfAborted();
                if (readable) {
                    let remainingPixels = pixelBudget - canvas.width * canvas.height;
                    for (const [index, entry] of regionEntries.entries()) {
                        controller.signal.throwIfAborted();
                        const rect = pdfReaderDisplayRect(entry.sourceRect, model);
                        const crop = globalThis.document.createElement('canvas');
                        regions.set(entry.id, crop);
                        const width = Math.max(1, Math.floor(entry.sourceRect.width * settings.scale * size.outputScale));
                        const height = Math.max(1, Math.floor(entry.sourceRect.height * settings.scale * size.outputScale));
                        const availablePixels = remainingPixels - (regionEntries.length - index - 1);
                        const limit = Math.min(1, Math.sqrt(availablePixels / (width * height)), availablePixels / Math.max(width, height));
                        crop.width = Math.max(1, Math.floor(width * limit));
                        crop.height = Math.max(1, Math.floor(height * limit));
                        remainingPixels -= crop.width * crop.height;
                        const cropContext = crop.getContext('2d', {alpha: false});
                        if (!cropContext) throw new Error('浏览器 Canvas 初始化失败');
                        // 原页维持 PDF 的展示旋转，阅读流与导出把公式、图表恢复到解析时的正常朝向。
                        cropContext.save();
                        try {
                            if (model.rotation === 90) {cropContext.translate(0, crop.height); cropContext.rotate(-Math.PI / 2);}
                            else if (model.rotation === 180) {cropContext.translate(crop.width, crop.height); cropContext.rotate(-Math.PI);}
                            else if (model.rotation === 270) {cropContext.translate(crop.width, 0); cropContext.rotate(Math.PI / 2);}
                            const quarterTurn = model.rotation === 90 || model.rotation === 270;
                            cropContext.drawImage(canvas, rect.x * settings.scale * size.outputScale, rect.y * settings.scale * size.outputScale,
                                rect.width * settings.scale * size.outputScale, rect.height * settings.scale * size.outputScale,
                                0, 0, quarterTurn ? crop.height : crop.width, quarterTurn ? crop.width : crop.height);
                        } finally {cropContext.restore();}
                        crop.style.width = '100%'; crop.style.height = 'auto';
                        crop.setAttribute('role', 'img');
                        crop.setAttribute('data-pdf-resource', 'region');
                        crop.setAttribute('data-pdf-region-id', entry.id);
                        crop.setAttribute('data-pdf-source-rect', JSON.stringify(entry.sourceRect));
                    }
                    canvas.width = canvas.height = 0;
                } else if (needTranslatedCanvas) {
                    // 译文页以原页像素为底：图表、公式和尚未翻译的段落保持原样，译文段落由阅读器的文字层覆盖。
                    if (showSource) {
                        translatedCanvas = globalThis.document.createElement('canvas');
                        translatedCanvas.width = canvas.width;
                        translatedCanvas.height = canvas.height;
                        translatedCanvas.style.width = canvas.style.width;
                        translatedCanvas.style.height = canvas.style.height;
                        translatedCanvas.setAttribute('aria-hidden', 'true');
                        const translatedContext = translatedCanvas.getContext('2d', {alpha: false});
                        if (!translatedContext) throw new Error('浏览器 Canvas 初始化失败');
                        translatedContext.drawImage(canvas, 0, 0);
                    } else translatedCanvas = canvas;
                    translatedCanvas.setAttribute('data-pdf-resource', 'translation');
                }
                controller.signal.throwIfAborted();
                completed = true;
                result.sourceCanvas = showSource ? canvas : undefined;
                result.translatedCanvas = translatedCanvas;
                if (readable) result.regions = regions;
                else result.sampleBlockColors = colorSampler.sample;
                return result;
            } finally {
                controller.signal.removeEventListener('abort', dispose);
                signal.removeEventListener('abort', abort);
                shared.signal.removeEventListener('abort', unload);
                activeControllers.delete(controller);
                if (!completed) dispose();
                try {page?.cleanup();} catch (error) {dispose(); throw error;}
            }
        },
    };
}

function releaseCanvas(canvas?: HTMLCanvasElement): void {
    reclaimCanvasBackingStore(canvas, {removeFromDom: true});
}

function collectOutputCanvases(output: PdfReaderRenderedPage): HTMLCanvasElement[] {
    return [output.sourceCanvas, output.translatedCanvas, ...(output.regions?.values() ?? [])]
        .filter((canvas): canvas is HTMLCanvasElement => Boolean(canvas));
}

/** 按页懒创建 0.25x 软件画布采样区块配色（16x 内存缩减，消除全分辨率 GPU->CPU 读回阻塞）。 */
function createPageColorSampler(getCanvas: () => HTMLCanvasElement | undefined): {
    sample: (x: number, y: number, width: number, height: number) => {background: [number, number, number]; foreground: string};
    dispose: () => void;
} {
    let cached: {
        source: HTMLCanvasElement;
        sourceWidth: number;
        sourceHeight: number;
        canvas: HTMLCanvasElement;
        context: CanvasRenderingContext2D;
        scaleX: number;
        scaleY: number;
    } | undefined;
    const dispose = () => {
        if (!cached) return;
        releaseCanvas(cached.canvas);
        cached = undefined;
    };
    const sample = (x: number, y: number, width: number, height: number) => {
        const source = getCanvas();
        if (!source || source.width <= 0 || source.height <= 0) {
            return {background: [255, 255, 255] as [number, number, number], foreground: '#111827'};
        }
        if (!cached || cached.source !== source || cached.sourceWidth !== source.width || cached.sourceHeight !== source.height) {
            dispose();
            const canvas = globalThis.document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(source.width * COLOR_SAMPLE_SCALE));
            canvas.height = Math.max(1, Math.round(source.height * COLOR_SAMPLE_SCALE));
            const context = canvas.getContext('2d', {alpha: false, willReadFrequently: true});
            if (!context) {
                canvas.width = canvas.height = 0;
                return {background: [255, 255, 255] as [number, number, number], foreground: '#111827'};
            }
            context.drawImage(source, 0, 0, canvas.width, canvas.height);
            cached = {
                source,
                sourceWidth: source.width,
                sourceHeight: source.height,
                canvas,
                context,
                scaleX: canvas.width / source.width,
                scaleY: canvas.height / source.height,
            };
        }
        return sampledPdfBlockColors(
            cached.context,
            x * cached.scaleX,
            y * cached.scaleY,
            Math.max(1, width * cached.scaleX),
            Math.max(1, height * cached.scaleY),
        );
    };
    return {sample, dispose};
}

function cloneSourceToTranslated(sourceCanvas: HTMLCanvasElement): HTMLCanvasElement | undefined {
    const copy = globalThis.document.createElement('canvas');
    copy.width = sourceCanvas.width;
    copy.height = sourceCanvas.height;
    copy.style.width = sourceCanvas.style.width;
    copy.style.height = sourceCanvas.style.height;
    copy.setAttribute('aria-hidden', 'true');
    copy.setAttribute('data-pdf-resource', 'translation');
    const context = copy.getContext('2d', {alpha: false});
    if (!context) {copy.width = copy.height = 0; return undefined;}
    context.drawImage(sourceCanvas, 0, 0);
    return copy;
}

interface ReaderEntry {
    key: string;
    mode: PdfReaderMode;
    clonedTranslatedCanvas?: HTMLCanvasElement;
    failedScale?: number;
    controller?: AbortController;
    state: PdfReaderPageState;
}

/** 任务拥有自己的代次；取消后即使端口晚到成功，也只能释放结果，不能占有当前页面。 */
export class PdfReaderScheduler {
    private readonly entries = new Map<number, ReaderEntry>();
    private readonly canvasReclaimer = new PdfCanvasReclaimer({
        maxRetainedCanvases: PDF_READER_MAX_DYNAMIC_RESIDENT_PAGES * 2,
        maxRetainedBytes: DEFAULT_MAX_RETAINED_BYTES,
    });
    private wanted = new Map<number, PdfReaderSettings>();
    private visibleIndexes = new Set<number>();
    private running = 0;
    private reservedPixels = 0;
    private disposed = false;

    constructor(
        private pages: readonly PdfDocumentPage[],
        private readonly port: PdfReaderRenderPort,
        private readonly onChange: (pageNumber: number, state?: PdfReaderPageState) => void,
    ) {}

    update(
        priorityIndexes: readonly number[],
        settings: (index: number) => PdfReaderSettings,
        pages = this.pages,
        maxResident = PDF_READER_MAX_RESIDENT_PAGES,
        visibleIndexes?: readonly number[],
    ): void {
        if (this.disposed) return;
        // 同一源文件的 OCR 检查点只更新页面模型；相同页的底图不因段落编号变化重绘。
        for (const [index, entry] of this.entries) {
            const previous = this.pages[index], next = pages[index];
            if (!next || previous.pageNumber !== next.pageNumber || previous.width !== next.width || previous.height !== next.height) this.evict(index, entry);
        }
        this.pages = pages;
        const limit = clampResidentLimit(maxResident);
        this.wanted = new Map([...new Set(priorityIndexes)].filter(index => this.pages[index]).slice(0, limit).map(index => [index, settings(index)]));
        this.visibleIndexes = visibleIndexes !== undefined
            ? new Set(visibleIndexes.filter(index => this.pages[index]))
            : new Set(this.wanted.keys());
        // 第一遍先淘汰离窗或键已失效的条目以释放像素预算，再对留存页执行模式与离屏双语位图适配。
        for (const [index, entry] of this.entries) {
            const wanted = this.wanted.get(index);
            if (!wanted || wanted.key !== entry.key) this.evict(index, entry);
        }
        this.canvasReclaimer.setMaxRetainedCanvases(Math.max(DEFAULT_MAX_RETAINED_CANVASES, limit * 2));
        this.canvasReclaimer.updateVisiblePages([...this.visibleIndexes]);
        for (const [index, entry] of this.entries) {
            const wanted = this.wanted.get(index)!;
            if (entry.mode !== wanted.mode) this.adaptMode(index, entry, wanted);
            else if (entry.mode === 'bilingual' && wanted.presentation !== 'readable') {
                this.adaptBilingualVisibility(index, entry, this.visibleIndexes.has(index));
            }
        }
        this.pump();
    }

    retry(index: number): void {
        const entry = this.entries.get(index);
        if (entry?.state.status === 'error') this.evict(index, entry);
        else if (entry?.state.status === 'ready' && entry.state.refreshError !== undefined) {
            entry.failedScale = undefined;
            entry.state = {status: 'ready', output: entry.state.output};
            this.onChange(this.pages[index].pageNumber, entry.state);
        }
        this.pump();
    }

    needsPageRerender(index: number): boolean {
        return this.canvasReclaimer.needsRerender(index);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.wanted.clear();
        this.visibleIndexes.clear();
        for (const [index, entry] of this.entries) this.evict(index, entry);
        this.canvasReclaimer.dispose(true);
        this.port.dispose();
    }

    private registerReclaimable(index: number, output: PdfReaderRenderedPage): void {
        this.canvasReclaimer.registerRendered({
            pageIndex: index,
            canvases: collectOutputCanvases(output),
            onReclaim: () => this.handleReclaimed(index),
        });
    }

    /** 离屏缓冲或 128 MB 上限触发回收时同步迁出 ready 状态，确保滚回视口时干净重绘。 */
    private handleReclaimed(index: number): void {
        const entry = this.entries.get(index);
        if (!entry || entry.state.status !== 'ready') return;
        this.entries.delete(index);
        entry.controller?.abort();
        releaseCanvas(entry.clonedTranslatedCanvas);
        entry.clonedTranslatedCanvas = undefined;
        entry.state.output.dispose();
        this.onChange(this.pages[index].pageNumber);
    }

    private evict(index: number, entry: ReaderEntry): void {
        this.entries.delete(index);
        entry.controller?.abort();
        releaseCanvas(entry.clonedTranslatedCanvas);
        entry.clonedTranslatedCanvas = undefined;
        this.canvasReclaimer.reclaimPage(index, {removeFromDom: true});
        if (entry.state.status === 'ready') entry.state.output.dispose();
        this.onChange(this.pages[index].pageNumber);
    }

    /** 离屏双语常驻页仅保留单张原页位图；进入视口时按需克隆 GPU 译文画布。 */
    private adaptBilingualVisibility(index: number, entry: ReaderEntry, isVisible: boolean): void {
        if (entry.state.status !== 'ready') return;
        const output = entry.state.output;
        if (!output.sourceCanvas) return;
        if (!isVisible && output.translatedCanvas && output.translatedCanvas !== output.sourceCanvas) {
            releaseCanvas(output.translatedCanvas);
            output.translatedCanvas = undefined;
            entry.clonedTranslatedCanvas = undefined;
            this.registerReclaimable(index, output);
            this.onChange(this.pages[index].pageNumber, entry.state);
            return;
        }
        if (isVisible && !output.translatedCanvas) {
            const source = output.sourceCanvas;
            const pixels = source.width * source.height;
            if (pixels <= 0 || pixels * 2 > PDF_READER_MAX_PAGE_PIXELS || this.availablePixels() < pixels) {
                this.evict(index, entry);
                return;
            }
            const copied = cloneSourceToTranslated(source);
            if (!copied) {this.evict(index, entry); return;}
            output.translatedCanvas = copied;
            entry.clonedTranslatedCanvas = copied;
            this.registerReclaimable(index, output);
            this.onChange(this.pages[index].pageNumber, entry.state);
        }
    }

    /** 切换原文、双语与译文时优先复用已就绪的原页画布和文字层，仅按需复制或释放译文画布。 */
    private adaptMode(index: number, entry: ReaderEntry, settings: PdfReaderSettings): void {
        if (entry.state.status !== 'ready') {this.evict(index, entry); return;}
        if (entry.controller) {entry.controller.abort(); entry.controller = undefined;}
        const output = entry.state.output;
        if (settings.mode === 'source') {
            if (!output.sourceCanvas || !output.sourceText) {this.evict(index, entry); return;}
            releaseCanvas(output.translatedCanvas);
            output.translatedCanvas = undefined;
            entry.clonedTranslatedCanvas = undefined;
            entry.mode = 'source';
            // 从双画布降回单画布后清空之前的缩放失败状态，允许在更宽裕预算下重试清晰度补绘。
            entry.failedScale = undefined;
            entry.state = {status: 'ready', output};
            this.registerReclaimable(index, output);
            this.onChange(this.pages[index].pageNumber, entry.state);
            return;
        }
        const needTranslatedCanvas = settings.mode !== 'bilingual' || this.visibleIndexes.has(index);
        if (settings.mode === 'bilingual' && (!output.sourceCanvas || !output.sourceText)) {this.evict(index, entry); return;}
        if (needTranslatedCanvas && !output.translatedCanvas) {
            const source = output.sourceCanvas;
            const pixels = source ? source.width * source.height : 0;
            if (!source || pixels <= 0 || pixels * 2 > PDF_READER_MAX_PAGE_PIXELS || this.availablePixels() < pixels) {
                this.evict(index, entry);
                return;
            }
            const copied = cloneSourceToTranslated(source);
            if (!copied) {this.evict(index, entry); return;}
            output.translatedCanvas = copied;
            entry.clonedTranslatedCanvas = copied;
        }
        entry.mode = settings.mode;
        this.registerReclaimable(index, output);
        this.onChange(this.pages[index].pageNumber, entry.state);
    }

    private availablePixels(): number {
        // 待替换的旧画布也计入预算。异步绘制先预留额度，释放或提交后再处理排队的页。
        const totalPool = Math.min(PDF_READER_MAX_TOTAL_PIXELS, PDF_READER_MAX_PAGE_PIXELS * Math.max(PDF_READER_MAX_RESIDENT_PAGES, this.wanted.size));
        let available = totalPool - this.reservedPixels;
        for (const entry of this.entries.values()) {
            if (entry.state.status !== 'ready') continue;
            const {sourceCanvas, translatedCanvas, regions} = entry.state.output;
            for (const canvas of [sourceCanvas, translatedCanvas, ...(regions?.values() ?? [])]) {
                if (canvas) available -= canvas.width * canvas.height;
            }
        }
        return Math.min(PDF_READER_MAX_PAGE_PIXELS, available);
    }

    /** 仅译文模式下优先回收不再展示的原页画布与文字层，在不破坏快速双语往返复用的前提下释放像素预算。 */
    private releaseDormantSourceResources(): boolean {
        let released = false;
        for (const entry of this.entries.values()) {
            if (entry.mode !== 'translated' || entry.state.status !== 'ready') continue;
            const output = entry.state.output;
            if (!output.translatedCanvas || (!output.sourceCanvas && !output.sourceText)) continue;
            if (output.sourceCanvas && output.sourceCanvas !== output.translatedCanvas) {
                releaseCanvas(output.sourceCanvas);
            }
            output.sourceCanvas = undefined;
            output.sourceText?.dispose();
            output.sourceText = undefined;
            entry.failedScale = undefined;
            released = true;
        }
        return released;
    }

    private minPixelsFor(settings: PdfReaderSettings, index: number): number {
        if (settings.presentation === 'readable') return (settings.regionEntries?.length ?? 0) + 1;
        return settings.mode === 'bilingual' && this.visibleIndexes.has(index) ? 2 : 1;
    }

    private reclaimForUnrendered(neededIndex: number, minBudget: number, evicted: Set<number>): number {
        let budget = this.availablePixels();
        if (budget >= PDF_READER_MAX_PAGE_PIXELS) return budget;
        if (this.releaseDormantSourceResources()) {
            budget = this.availablePixels();
            if (budget >= PDF_READER_MAX_PAGE_PIXELS) return budget;
        }
        // 像素不足时先中止低优先级的在途清晰度补绘。
        for (const entry of this.entries.values()) {
            if (entry.state.status === 'ready' && entry.controller) {
                entry.controller.abort();
                entry.controller = undefined;
            }
        }
        if (budget >= minBudget) return budget;
        // 若仍为零预算，淘汰优先级更低的非可见预取页，避免新进入视口的页面长期空白。
        const priority = [...this.wanted.keys()];
        const neededRank = priority.indexOf(neededIndex);
        for (let i = priority.length - 1; i > neededRank && budget < minBudget; i -= 1) {
            const candidateIndex = priority[i];
            const candidate = this.entries.get(candidateIndex);
            if (candidate && !this.wanted.get(candidateIndex)?.refine) {
                evicted.add(candidateIndex);
                this.evict(candidateIndex, candidate);
                budget = this.availablePixels();
            }
        }
        return budget;
    }

    private pump(): void {
        if (this.disposed) return;
        const evicted = new Set<number>();
        // 优先启动尚未渲染的页面，避免清晰度补绘抢占并发槽位或像素预算导致空白页。
        for (const [index, settings] of this.wanted) {
            if (this.running >= PDF_READER_RENDER_CONCURRENCY) return;
            if (this.entries.has(index) || evicted.has(index)) continue;
            if (this.canvasReclaimer.needsRerender(index) && !this.visibleIndexes.has(index)) continue;
            const minBudget = this.minPixelsFor(settings, index);
            const budget = this.reclaimForUnrendered(index, minBudget, evicted);
            if (budget < minBudget) continue;
            this.start(index, settings, budget);
        }
        for (const [index, settings] of this.wanted) {
            if (this.running >= PDF_READER_RENDER_CONCURRENCY) break;
            const entry = this.entries.get(index);
            if (!entry || entry.controller || entry.state.status !== 'ready' || !settings.refine || entry.failedScale === settings.scale) continue;
            const page = this.pages[index];
            let budget = this.availablePixels();
            if (settings.mode === 'translated' && budget < PDF_READER_MAX_PAGE_PIXELS && this.releaseDormantSourceResources()) {
                budget = this.availablePixels();
            }
            const previous = entry.state.output;
            const canvas = previous.sourceCanvas ?? previous.translatedCanvas;
            const canvasCount = settings.mode === 'bilingual' && this.visibleIndexes.has(index) ? 2 : 1;
            if (!canvas || canvas.width <= 0 || canvas.height <= 0 || budget < canvasCount) continue;
            const size = pdfReaderCanvasSize(page.width * settings.scale, page.height * settings.scale, 1, canvasCount, budget);
            if (size.width * size.height < canvas.width * canvas.height * MIN_RASTER_INCREASE ** 2) continue;
            this.start(index, settings, budget, entry, previous);
        }
    }

    private start(index: number, settings: PdfReaderSettings, budget: number, existing?: ReaderEntry, previous?: PdfReaderRenderedPage): void {
        const page = this.pages[index];
        const entry: ReaderEntry = existing ?? {key: settings.key, mode: settings.mode, state: {status: 'loading'}};
        const effectiveSettings = settings.visible === undefined && settings.mode === 'bilingual' && !this.visibleIndexes.has(index)
            ? {...settings, visible: false}
            : settings;
        const controller = new AbortController();
        entry.controller = controller;
        this.entries.set(index, entry);
        this.running += 1;
        this.reservedPixels += budget;
        if (!previous) this.onChange(page.pageNumber, entry.state);
        const rasterRefresh = previous || budget < PDF_READER_MAX_PAGE_PIXELS
            ? {pixelBudget: budget, keepSourceText: Boolean(previous?.sourceText)}
            : undefined;
        const current = () => !this.disposed && !controller.signal.aborted && this.entries.get(index) === entry;
        void this.port.render(page, effectiveSettings, controller.signal, rasterRefresh).then(output => {
            if (!current()) {output.dispose(); return;}
            if (previous && !output.sourceText) {
                output.sourceText = previous.sourceText;
                previous.sourceText = undefined;
            }
            releaseCanvas(entry.clonedTranslatedCanvas);
            entry.clonedTranslatedCanvas = undefined;
            previous?.dispose();
            entry.state = {status: 'ready', output};
            entry.controller = undefined;
            entry.failedScale = undefined;
            this.registerReclaimable(index, output);
            this.onChange(page.pageNumber, entry.state);
        }, error => {
            if (!current()) return;
            const message = error instanceof Error ? error.message : String(error);
            entry.state = previous ? {status: 'ready', output: previous, refreshError: message} : {status: 'error', message};
            entry.controller = undefined;
            entry.failedScale = settings.scale;
            this.onChange(page.pageNumber, entry.state);
        }).finally(() => {
            this.running -= 1;
            this.reservedPixels -= budget;
            this.pump();
        });
    }
}
