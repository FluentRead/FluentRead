/**
 * @file src/features/document-translation/ui/pdfPreview.ts
 * 文件职责：在浏览器 Canvas 环境中生成 PDF 预览、原版光栅回退页、单块缺字微图补丁与紧凑公式图表裁剪；显式重排导出按嵌入字体分页，仅公式图表按紧凑包围盒编码，由二进制服务绘制可复制文字。
 * 主要内容：共用 PDF.js 与有界单页 Canvas；扫描文档使用 300 dpi/九百万像素渲染预算并额外提供异步非阻塞 renderPdfPageBlob 端口；为矢量导出提供 40 万像素低分辨率取色端口 samplePdfPageBlockColors 与单块缺字微图端口 rasterizePdfBlockPatch；光栅回退支持 compact/balanced/high-fidelity 三档预设，采样完成后立即释放整页像素快照，取消、失败与完成释放画布并隔离租约。
 * 模块边界：这里负责视觉光栅化而不决定片段翻译或文件结构；单元格与图文卡片沿用解析边界，PDF 文本块来自 binary 服务，静态地址来自 pdfResources，Canvas/PDF.js 仅在文档 UI 环境调用。
 */
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {pdfFallbackBidiLine, withPdfFallbackBidiDirection} from '../core/pdfFallbackBidi';
import {getPdfResources, hasCustomPdfAssetRoot} from '../services/pdfResources';
import {createPdfBinaryDataFactory, type PdfBinaryDataFactoryConstructor} from '../services/pdfBinaryDataFactory';
import {createPdfDocumentSource} from '../services/pdfRangeTransport';
import type {PDFDocumentProxy, PDFPageProxy} from 'pdfjs-dist/legacy/build/pdf.mjs';

import type {
    ParsedDocument,
    PdfDocumentBlock,
} from '@/src/features/document-translation/core/document';
import type {
    PdfBlockColorSample,
    PdfBlockColorSampler,
    PdfPageRasterizer,
    PdfRasterPageInput,
    PdfReadingRasterizer,
    PdfOverflowNote,
    PdfRasterPageResult,
    PdfRasterTextItem,
    PdfReadingRenderer,
} from '@/src/features/document-translation/services/binary';
import {
    resolvePdfExportRasterBudget,
    type PdfBlockRasterizer,
    type PdfExportQualityPreset,
    type PdfReadingRegionCrop,
} from '../services/pdf-export/pdfExportPresets';
import {paginatePdfReadingPlan, type PdfReadingRegionDraw} from '../core/pdfTextLayout';
import {buildBlockEraseRects, fitPdfBlockText, isAcademicSerifFont, isProtectedPdfBlock, pdfOverlayBlocks} from '../core/pdfBlockFit';
import {readPdfScanGraphics, cropPdfScanRegions, type PdfScanRegionImage} from './pdfScanPreview';
import type {PdfScanGraphic} from '../core/pdfScanGraphics';
import {isBlockCoveredByFigureRect, type PdfTranslatedFigureImage} from '../core/pdfFigureImages';
import type {Rectangle} from '../core/pdfLayoutGeometry';

export type {PdfPageRasterizer, PdfRasterPageInput};

export interface PdfPagePreview {
    original: Uint8Array;
    translated?: Uint8Array;
}

function median(values: number[]): number {
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export function canvasToImageBytes(
    canvas: HTMLCanvasElement,
    signal?: AbortSignal,
    format: 'png' | 'jpeg' = 'png',
    quality = 0.85,
): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        let finished = false;
        const finish = (error: unknown, bytes?: Uint8Array) => {
            if (finished) return;
            finished = true;
            signal?.removeEventListener('abort', abort);
            if (bytes) resolve(bytes);
            else reject(error);
        };
        const abort = () => finish(signal!.reason);
        signal?.addEventListener('abort', abort, {once: true});
        if (signal?.aborted) {abort(); return;}
        try {
            canvas.toBlob((blob) => {
                if (finished) return;
                if (!blob) {
                    finish(new Error('浏览器无法生成 PDF 译文页面'));
                    return;
                }
                try {
                    void blob.arrayBuffer().then((buffer) => finish(undefined, new Uint8Array(buffer)), error => finish(error));
                } catch (error) {finish(error);}
            }, format === 'jpeg' ? 'image/jpeg' : 'image/png', format === 'jpeg' ? quality : undefined);
        } catch (error) {finish(error);}
    });
}

interface PdfPixelSnapshot {data: Uint8ClampedArray; width: number; height: number; x?: number; y?: number}

interface BrowserPdfResource {
    promise: Promise<PDFDocumentProxy>;
    task?: ReturnType<typeof import('pdfjs-dist/legacy/build/pdf.mjs')['getDocument']>;
    controller: AbortController;
    users: number;
    unload: () => void;
}
const browserPdfCache = new WeakMap<Uint8Array, BrowserPdfResource>();

/** 文件移除时由组合根调用；pagehide 也会释放。缓存删除发生在销毁前，迟到加载无法重新占有它。 */
export function releasePdfDocument(bytes: Uint8Array, reason?: unknown): void {
    const resource = browserPdfCache.get(bytes);
    if (!resource) return;
    browserPdfCache.delete(bytes);
    window.removeEventListener?.('pagehide', resource.unload);
    resource.controller.abort(reason);
    void resource.task?.destroy?.().catch(() => undefined);
}

function browserPdfDocument(bytes: Uint8Array): BrowserPdfResource {
    const cached = browserPdfCache.get(bytes);
    if (cached) return cached;
    const {assetRoot: pdfAssetRoot, workerUrl} = getPdfResources();
    const resource: BrowserPdfResource = {
        promise: undefined!, controller: new AbortController(), users: 0,
        unload: () => releasePdfDocument(bytes),
    };
    const promise = import('pdfjs-dist/legacy/build/pdf.mjs').then((pdfJs) => {
        const {getDocument, GlobalWorkerOptions} = pdfJs;
        resource.controller.signal.throwIfAborted();
        GlobalWorkerOptions.workerSrc = workerUrl;
        const binaryDataFactoryOptions: {BinaryDataFactory?: PdfBinaryDataFactoryConstructor} = pdfAssetRoot
            ? {BinaryDataFactory: createPdfBinaryDataFactory({preferLocalDataAssets: hasCustomPdfAssetRoot(), preferLocalStandardFonts: true})}
            : {};
        resource.task = getDocument({
            ...createPdfDocumentSource(pdfJs, bytes),
            disableFontFace: false,
            disableWorkerRendering: true,
            useWorkerFetch: false,
            ...(pdfAssetRoot ? {
                cMapPacked: true,
                cMapUrl: `${pdfAssetRoot}/cmaps/`,
                standardFontDataUrl: `${pdfAssetRoot}/standard_fonts/`,
                wasmUrl: `${pdfAssetRoot}/wasm/`,
            } : {}),
            ...binaryDataFactoryOptions,
        } as Parameters<typeof getDocument>[0]);
        return resource.task.promise;
    }).catch((error) => {
        // 加载失败不能固化为永久失败，下次预览允许重试。
        if (browserPdfCache.get(bytes) === resource) releasePdfDocument(bytes, error);
        throw error;
    });
    resource.promise = promise;
    browserPdfCache.set(bytes, resource);
    window.addEventListener?.('pagehide', resource.unload, {once: true});
    return resource;
}

/** 阅读器持有文档而单页任务可以取消；最后一个阅读租约关闭时释放不再使用的缓存。 */
export function acquirePdfDocument(bytes: Uint8Array): {
    promise: Promise<PDFDocumentProxy>;
    signal: AbortSignal;
    release: () => void;
} {
    const resource = browserPdfDocument(bytes);
    resource.users += 1;
    let released = false;
    return {
        promise: resource.promise,
        signal: resource.controller.signal,
        release: () => {
            if (released) return;
            released = true;
            resource.users -= 1;
            if (resource.users === 0 && browserPdfCache.get(bytes) === resource) releasePdfDocument(bytes);
        },
    };
}

function awaitPdfTask<T>(promise: Promise<T>, signal: AbortSignal, releaseLateValue?: (value: T) => void): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once: true});
        if (signal.aborted) abort();
        promise.then(value => {
            try {
                if (signal.aborted) releaseLateValue?.(value);
                resolve(value);
            } catch (error) {reject(error);}
        }, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

interface RenderPdfSourceOptions {
    maxScale?: number;
    minScale?: number;
    targetWidth?: number;
    maxPixels?: number;
    maxEdge?: number;
    willReadFrequently?: boolean;
}

export async function renderPdfSourceCanvas(
    bytes: Uint8Array,
    pageNumber: number,
    width: number,
    signal?: AbortSignal,
    forOcr = false,
    renderOptions: RenderPdfSourceOptions = {},
): Promise<HTMLCanvasElement> {
    if (typeof globalThis.document === 'undefined' || typeof globalThis.window === 'undefined') {
        throw new Error('当前环境无法渲染 PDF 页面，请在浏览器扩展中打开');
    }
    signal?.throwIfAborted();
    const resource = browserPdfDocument(bytes);
    resource.users += 1;
    const controller = new AbortController();
    const cancelLoad = () => controller.abort(signal!.reason);
    const unload = () => controller.abort(resource.controller.signal.reason);
    signal?.addEventListener('abort', cancelLoad, {once: true});
    resource.controller.signal.addEventListener('abort', unload, {once: true});
    let page: PDFPageProxy | undefined;
    let canvas: HTMLCanvasElement | undefined;
    let failed = false;
    try {
        const pdf = await awaitPdfTask(resource.promise, controller.signal);
        page = await awaitPdfTask(pdf.getPage(pageNumber), controller.signal, latePage => latePage.cleanup());
        controller.signal.throwIfAborted();
        canvas = globalThis.document.createElement('canvas');
        const base = page.getViewport({scale: 1});
        const maxScale = renderOptions.maxScale ?? 2.4;
        const minScale = renderOptions.minScale ?? 1.45;
        const targetWidth = renderOptions.targetWidth ?? 1440;
        const maxPixels = renderOptions.maxPixels ?? (forOcr ? 9_000_000 : 4_000_000);
        const maxEdge = renderOptions.maxEdge ?? (forOcr ? 4096 : 8192);
        // 常规 A4 保持清晰度；海报/超长页受总像素与长边上限约束，避免无限分配内存。
        const scale = Math.min(
            forOcr ? 300 / 72 : Math.min(maxScale, Math.max(minScale, targetWidth / Math.max(1, width))),
            Math.sqrt(maxPixels / Math.max(1, base.width * base.height)),
            maxEdge / Math.max(1, base.width, base.height),
        );
        const viewport = page.getViewport({scale});
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const context = canvas.getContext('2d', {
            alpha: false,
            ...(renderOptions.willReadFrequently ? {willReadFrequently: true} : {}),
        });
        if (!context) throw new Error('浏览器 Canvas 初始化失败');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        const task = page.render({canvas: null, canvasContext: context, viewport});
        const cancel = () => task.cancel();
        controller.signal.addEventListener('abort', cancel, {once: true});
        if (controller.signal.aborted) cancel();
        try {
            await task.promise;
            controller.signal.throwIfAborted();
        } finally {
            controller.signal.removeEventListener('abort', cancel);
        }
        return canvas;
    } catch (error) {
        failed = true;
        if (canvas) canvas.width = canvas.height = 0;
        throw error;
    } finally {
        try {
            page?.cleanup();
        } catch (error) {
            if (canvas) canvas.width = canvas.height = 0;
            releasePdfDocument(bytes, error);
            if (!failed) throw error;
        } finally {
            signal?.removeEventListener('abort', cancelLoad);
            resource.controller.signal.removeEventListener('abort', unload);
            resource.users -= 1;
            if (controller.signal.aborted && resource.users === 0 && browserPdfCache.get(bytes) === resource) releasePdfDocument(bytes);
        }
    }
}

export function sampledBackgroundRgb(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
    snapshot?: PdfPixelSnapshot,
): [number, number, number] {
    const points: Array<[number, number]> = [];
    const steps = 8;
    for (let index = 0; index <= steps; index += 1) {
        const ratio = index / steps;
        points.push([x + width * ratio, y - 2], [x + width * ratio, y + height + 2]);
        points.push([x - 2, y + height * ratio], [x + width + 2, y + height * ratio]);
    }
    const colors: Array<[number, number, number]> = [];
    points.forEach(([pointX, pointY]) => {
        const safeX = Math.max(0, Math.min(context.canvas.width - 1, Math.round(pointX)));
        const safeY = Math.max(0, Math.min(context.canvas.height - 1, Math.round(pointY)));
        const offset = snapshot ? ((safeY - (snapshot.y ?? 0)) * snapshot.width + safeX - (snapshot.x ?? 0)) * 4 : 0;
        const pixel = snapshot ? snapshot.data.subarray(offset, offset + 4) : context.getImageData(safeX, safeY, 1, 1).data;
        if (pixel[3] > 0) colors.push([pixel[0], pixel[1], pixel[2]]);
    });
    if (colors.length === 0) return [255, 255, 255];
    const channelMedian = (channel: 0 | 1 | 2) => median(colors.map((color) => color[channel]));
    return [
        Math.round(channelMedian(0)),
        Math.round(channelMedian(1)),
        Math.round(channelMedian(2)),
    ];
}

export function sampledForegroundRgb(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
    background: [number, number, number],
    snapshot?: PdfPixelSnapshot,
): [number, number, number] {
    const safeX = Math.max(0, Math.floor(x));
    const safeY = Math.max(0, Math.floor(y));
    const safeWidth = Math.max(1, Math.min(context.canvas.width - safeX, Math.ceil(width)));
    const safeHeight = Math.max(1, Math.min(context.canvas.height - safeY, Math.ceil(height)));
    const pixels = snapshot?.data ?? context.getImageData(safeX, safeY, safeWidth, safeHeight).data;
    const stride = Math.max(1, Math.ceil(Math.sqrt((safeWidth * safeHeight) / 3200)));
    const candidates: Array<{color: [number, number, number]; distance: number}> = [];
    for (let pointY = 0; pointY < safeHeight; pointY += stride) {
        for (let pointX = 0; pointX < safeWidth; pointX += stride) {
            const localX = safeX + pointX - (snapshot?.x ?? 0), localY = safeY + pointY - (snapshot?.y ?? 0);
            if (snapshot && (localX < 0 || localY < 0 || localX >= snapshot.width || localY >= snapshot.height)) continue;
            const offset = snapshot ? (localY * snapshot.width + localX) * 4 : (pointY * safeWidth + pointX) * 4;
            if (pixels[offset + 3] === 0) continue;
            const dr = pixels[offset] - background[0];
            const dg = pixels[offset + 1] - background[1];
            const db = pixels[offset + 2] - background[2];
            const distanceSq = dr * dr + dg * dg + db * db;
            if (distanceSq >= 2304) candidates.push({color: [pixels[offset], pixels[offset + 1], pixels[offset + 2]], distance: distanceSq});
        }
    }
    if (candidates.length === 0) return [17, 24, 39];
    candidates.sort((left, right) => right.distance - left.distance);
    const strongest = candidates.slice(0, Math.max(3, Math.ceil(candidates.length * 0.22)));
    const channel = (index: 0 | 1 | 2) => Math.round(median(strongest.map((entry) => entry.color[index])));
    return [channel(0), channel(1), channel(2)];
}

export function sampledForegroundColor(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
    background: [number, number, number],
    snapshot?: PdfPixelSnapshot,
): string {
    const [r, g, b] = sampledForegroundRgb(context, x, y, width, height, background, snapshot);
    return r === 17 && g === 24 && b === 39 ? '#111827' : `rgb(${r}, ${g}, ${b})`;
}

/** 阅读器按段落一次读回局部像素；边界包含背景的两像素外沿与原有前景裁剪，不保存整页快照。 */
export function sampledPdfBlockColors(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number): {background: [number, number, number]; foreground: string} {
    const foregroundX = Math.max(0, Math.floor(x)), foregroundY = Math.max(0, Math.floor(y));
    const foregroundRight = foregroundX + Math.max(1, Math.min(context.canvas.width - foregroundX, Math.ceil(width)));
    const foregroundBottom = foregroundY + Math.max(1, Math.min(context.canvas.height - foregroundY, Math.ceil(height)));
    const left = Math.max(0, Math.min(context.canvas.width - 1, Math.floor(x - 2)));
    const top = Math.max(0, Math.min(context.canvas.height - 1, Math.floor(y - 2)));
    const right = Math.max(left + 1, Math.min(context.canvas.width, Math.ceil(Math.max(x + width + 2, foregroundRight - 1)) + 1));
    const bottom = Math.max(top + 1, Math.min(context.canvas.height, Math.ceil(Math.max(y + height + 2, foregroundBottom - 1)) + 1));
    const snapshot: PdfPixelSnapshot = {data: context.getImageData(left, top, right - left, bottom - top).data,
        width: right - left, height: bottom - top, x: left, y: top};
    const background = sampledBackgroundRgb(context, x, y, width, height, snapshot);
    return {background, foreground: sampledForegroundColor(context, x, y, width, height, background, snapshot)};
}

function* paintPdfTranslationSteps(
    sourceCanvas: HTMLCanvasElement,
    input: PdfRasterPageInput,
    coveredFigureRects?: readonly Rectangle[],
): Generator<void, {canvas: HTMLCanvasElement; overflowNotes: PdfOverflowNote[]; textItems: PdfRasterTextItem[]}> {
    // 原图编码完毕后可以原位绘制；导出不再同时保留两张全尺寸画布。
    const canvas = sourceCanvas;
    const context = canvas.getContext('2d', {alpha: false});
    if (!context) throw new Error('浏览器 Canvas 初始化失败');
    const rotation = input.rotation ?? 0;
    const quarterTurn = rotation === 90 || rotation === 270;
    const virtualWidth = quarterTurn ? canvas.height : canvas.width;
    const virtualHeight = quarterTurn ? canvas.width : canvas.height;
    const scaleX = virtualWidth / (quarterTurn ? input.height : input.width);
    const scaleY = virtualHeight / (quarterTurn ? input.width : input.height);
    // getImageData 不应用 Canvas 当前矩阵，采样必须显式映射到实际旋转后的画布。
    const sampleRectangle = (x: number, y: number, width: number, height: number) => {
        if (rotation === 90) return {x: canvas.width - y - height, y: x, width: height, height: width};
        if (rotation === 180) return {x: canvas.width - x - width, y: canvas.height - y - height, width, height};
        if (rotation === 270) return {x: y, y: canvas.height - x - width, width: height, height: width};
        return {x, y, width, height};
    };

    const overflowNotes: PdfOverflowNote[] = [];
    const textItems: PdfRasterTextItem[] = [];
    if (rotation) context.save();
    try {
        const rawOverlays = pdfOverlayBlocks({...input, segmentIndexes: input.blocks.map(block => block.segmentIndex)});
        const overlays = coveredFigureRects?.length
            ? rawOverlays.filter(entry => !coveredFigureRects.some(rect => isBlockCoveredByFigureRect(entry.block, rect)))
            : rawOverlays;
        // 一页只读回一次像素；每段几十次 getImageData 会反复同步 GPU 并分配整个段落的像素副本。
        let snapshot: PdfPixelSnapshot | undefined;
        const paintedBlocks = [];
        for (const {block, spaceBelow, spaceRight} of overlays) {
            input.signal?.throwIfAborted();
            const translation = input.translations[block.segmentIndex] || '';
            if (!translation.trim() || ![block.x, block.y, block.width, block.height, block.fontSize].every(Number.isFinite)) continue;
            const x = Math.max(0, Math.min(virtualWidth - 1, block.x * scaleX));
            const y = Math.max(0, Math.min(virtualHeight - 1, block.y * scaleY));
            const width = Math.max(1, Math.min(virtualWidth - x, (block.width + (block.lineCount <= 1 ? spaceRight : 0)) * scaleX));
            const height = Math.max(1, Math.min(virtualHeight - y, (block.height + spaceBelow) * scaleY));
            // 步骤 1：只遮盖文字块，保留周围图表和分隔线，再用采样到的前景色绘制译文。
            const padding = Math.max(2, Math.min(scaleX, scaleY) * 1.2);
            const sample = sampleRectangle(x, y, block.width * scaleX, block.height * scaleY);
            if (!snapshot) {
                const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
                snapshot = {data, width: canvas.width, height: canvas.height};
            }
            const background = sampledBackgroundRgb(context, sample.x, sample.y, sample.width, sample.height, snapshot);
            const foreground = sampledForegroundColor(context, sample.x, sample.y, sample.width, sample.height, background, snapshot);
            paintedBlocks.push({block, translation, x, y, width, height, padding, background, foreground});
            if (paintedBlocks.length % 8 === 0) yield;
        }
        // 采样完毕立即释放整页 RGBA 快照（最高约 22 MB），避免驻留到后续排版与编码阶段。
        snapshot = undefined;

        const familyForBlock = (block: PdfDocumentBlock): string => isAcademicSerifFont(block.fontFamily)
            ? '"Noto Serif CJK SC", "Songti SC", Georgia, "Times New Roman", serif'
            : '"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", "Arial Unicode MS", Arial, sans-serif';

        type MeasuredBlock = (typeof paintedBlocks)[number] & {
            fontSize: number;
            lines: string[];
            lineHeight: number;
            scaleX: number;
            vertical: boolean;
            direction?: 'ltr' | 'rtl';
        };

        const layout: MeasuredBlock[] = [];
        for (const painted of paintedBlocks) {
            input.signal?.throwIfAborted();
            const family = familyForBlock(painted.block);
            const scale = Math.min(scaleX, scaleY);
            const vertical = painted.block.textAngle === -90 || painted.block.textAngle === 90;
            const boxWidth = vertical ? Math.max(painted.height, painted.block.fontSize * scale * 6) : painted.width;
            const boxHeight = vertical ? Math.max(painted.width, painted.block.fontSize * scale * 1.1) : painted.height;
            const maxWidth = Math.max(1, boxWidth * 0.985);
            const minBase = painted.block.kind === 'figure-text' ? 3.2 : painted.block.kind === 'table' || painted.block.fontSize <= 8.5 ? 3.8 : 5;
            const minRatio = painted.block.kind === 'figure-text' ? 0.55 : 0.45;
            const fitting = () => fitPdfBlockText({
                text: painted.translation, width: maxWidth, height: boxHeight,
                fontSize: painted.block.fontSize * scale,
                lineHeight: (painted.block.lineCount <= 1 ? painted.block.fontSize : painted.block.lineHeight) * scale,
                minFontSize: Math.max(minBase * scale, painted.block.fontSize * scale * minRatio),
                weight: painted.block.fontWeight,
                minScaleX: 0.84,
            }, (text, size, weight) => {context.font = `${weight} ${size}px ${family}`; return context.measureText(text).width;});
            let fit = fitting(), direction: 'ltr' | 'rtl' | undefined;
            if (!vertical && !fit.overflow && fit.lines.length === 1) {
                const bidi = pdfFallbackBidiLine(fit.lines[0], painted.translation);
                if (bidi) {
                    const directed = withPdfFallbackBidiDirection(context, bidi.direction, fitting);
                    if (!directed.overflow && directed.lines.length === 1 && directed.lines[0] === painted.translation) {fit = directed; direction = bidi.direction;}
                }
            }
            let lines = fit.lines;
            const squeeze = fit.scaleX ?? 1;
            if (fit.overflow) {
                overflowNotes.push({segmentIndex: painted.block.segmentIndex, text: painted.translation,
                    x: painted.block.x, y: painted.block.y, width: painted.width / scaleX, height: painted.height / scaleY});
                const visibleLines = Math.max(1, Math.floor((boxHeight + fit.lineHeight * 0.25) / fit.lineHeight));
                lines = lines.slice(0, visibleLines);
                const characters = Array.from(lines.at(-1) ?? '');
                let low = 0, high = characters.length;
                context.font = `${painted.block.fontWeight} ${fit.fontSize}px ${family}`;
                while (low < high) {
                    const mid = Math.ceil((low + high) / 2);
                    if (context.measureText(characters.slice(0, mid).join('') + '…').width * squeeze <= maxWidth) low = mid;
                    else high = mid - 1;
                }
                lines[lines.length - 1] = characters.slice(0, low).join('') + '…';
            }
            layout.push({...painted, fontSize: fit.fontSize, lines, lineHeight: fit.lineHeight, scaleX: squeeze, vertical, ...(direction ? {direction} : {})});
            if (layout.length % 8 === 0) yield;
        }

        if (rotation === 90) context.transform(0, 1, -1, 0, canvas.width, 0);
        else if (rotation === 180) context.transform(-1, 0, 0, -1, canvas.width, canvas.height);
        else if (rotation === 270) context.transform(0, -1, 1, 0, 0, canvas.height);
        // 步骤 2：先统一擦除全部原文字块，避免重叠块把已绘制的译文再次遮住，同时避开保留区、横线与受保护/未译兄弟块。
        const overlaidSegmentIndexes = new Set(layout.map(({block}) => block.segmentIndex).filter(segmentIndex => segmentIndex >= 0));
        const siblingBlocks = input.blocks.filter(candidate =>
            isProtectedPdfBlock(candidate) || !(candidate.segmentIndex >= 0 && overlaidSegmentIndexes.has(candidate.segmentIndex)));
        for (const [index, {block, background}] of layout.entries()) {
            input.signal?.throwIfAborted();
            context.fillStyle = `rgb(${background[0]}, ${background[1]}, ${background[2]})`;
            const boundary = block.cellBounds ?? block.panelBounds;
            const eraseRects = buildBlockEraseRects({
                block,
                boundary,
                preservedRegions: input.preservedRegions,
                layoutBoundaries: input.layoutBoundaries,
                siblingBlocks,
                ...(block.kind === 'figure-text'
                    ? {padding: {x: Math.min(0.6, block.fontSize * 0.14), top: Math.min(0.4, block.fontSize * 0.1), bottom: Math.min(0.8, block.fontSize * 0.18)}}
                    : {}),
            });
            for (const rect of eraseRects) {
                const left = Math.max(0, Math.floor(rect.left * scaleX), boundary ? Math.ceil((boundary.x + 0.5) * scaleX) : 0);
                const top = Math.max(0, Math.floor(rect.top * scaleY), boundary ? Math.ceil((boundary.y + 0.5) * scaleY) : 0);
                const right = Math.min(virtualWidth, Math.ceil(rect.right * scaleX), boundary ? Math.floor((boundary.x + boundary.width - 0.5) * scaleX) : virtualWidth);
                const bottom = Math.min(virtualHeight, Math.ceil(rect.bottom * scaleY), boundary ? Math.floor((boundary.y + boundary.height - 0.5) * scaleY) : virtualHeight);
                if (right > left && bottom > top) context.fillRect(left, top, right - left, bottom - top);
            }
            if ((index + 1) % 16 === 0) yield;
        }

        // 步骤 3：在裁剪后的原坐标区域中绘制译文，保证多栏、竖排坐标轴标题与图文混排不串位。
        for (const [index, {block, x, y, width, height, foreground, fontSize, lines, lineHeight, scaleX: fitScaleX, vertical, direction}] of layout.entries()) {
            input.signal?.throwIfAborted();
            const family = familyForBlock(block);
            context.save();
            try {
                if (vertical) {
                    const line = lines.join(' ').trim();
                    if (line) {
                        const maxWidth = Math.max(1, Math.max(height, fontSize * 6) * 0.985);
                        context.translate(x + width / 2, y + height / 2);
                        context.rotate((block.textAngle! * Math.PI) / 180);
                        context.fillStyle = foreground;
                        context.textBaseline = 'middle';
                        context.textAlign = 'center';
                        context.font = `${block.fontWeight} ${fontSize}px ${family}`;
                        context.fillText(line, 0, 0, maxWidth);
                    }
                } else {
                    const maxWidth = Math.max(1, width * 0.985);
                    context.fillStyle = foreground;
                    context.textBaseline = 'top';
                    if (direction) context.direction = direction;
                    context.textAlign = block.textAlign;
                    context.font = `${block.fontWeight} ${fontSize}px ${family}`;
                    // macOS Gecko/CoreText 上 textBaseline='top' 的中文上沿字形可能高出 y（actualBoundingBoxAscent > 0），
                    // 严格按 (x, y, width, height) 裁剪会水平截断首行字头；按实测上/下探扩展裁剪框，表格/面板内则轻微下移避免越界。
                    const boundedContainer = Boolean(block.cellBounds || block.panelBounds);
                    const firstMetrics = lines[0] ? context.measureText(lines[0]) : undefined;
                    const rawAscent = firstMetrics && Number.isFinite(firstMetrics.actualBoundingBoxAscent)
                        ? Math.max(0, firstMetrics.actualBoundingBoxAscent)
                        : 0;
                    const clipTopPad = !boundedContainer && rawAscent > 0
                        ? Math.min(Math.ceil(rawAscent + 1), fontSize * 0.35, Math.max(0, y))
                        : 0;
                    const topNudge = rawAscent > clipTopPad
                        ? Math.min(rawAscent - clipTopPad, Math.max(0, height - fontSize))
                        : 0;
                    const lastMetrics = lines.length > 0 ? context.measureText(lines[lines.length - 1]) : undefined;
                    const lastBottom = lastMetrics && Number.isFinite(lastMetrics.actualBoundingBoxDescent)
                        ? y + topNudge + (lines.length - 1) * lineHeight + Math.max(0, lastMetrics.actualBoundingBoxDescent)
                        : 0;
                    const clipBottomPad = !boundedContainer && lastBottom > y + height
                        ? Math.min(Math.ceil(lastBottom - (y + height) + 1), fontSize * 0.35, Math.max(0, virtualHeight - (y + height)))
                        : 0;
                    context.beginPath();
                    context.rect(x, y - clipTopPad, width, height + clipTopPad + clipBottomPad);
                    context.clip();
                    const textX = block.textAlign === 'center' ? x + width / 2 : block.textAlign === 'right' ? x + width : x;
                    let textY = y + topNudge;
                    lines.forEach((line) => {
                        const drawMax = fitScaleX < 1 ? Math.min(maxWidth, context.measureText(line).width * fitScaleX) : maxWidth;
                        context.fillText(line, textX, textY, drawMax);
                        if (line.trim()) {
                            const measuredWidth = Math.min(context.measureText(line).width, drawMax);
                            const left = block.textAlign === 'center' ? textX - measuredWidth / 2 : block.textAlign === 'right' ? textX - measuredWidth : textX;
                            textItems.push({segmentIndex: block.segmentIndex, text: line, x: left / scaleX, y: textY / scaleY,
                                width: measuredWidth / scaleX, fontSize: fontSize / Math.min(scaleX, scaleY), ...(direction ? {direction} : {})});
                        }
                        textY += lineHeight;
                    });
                }
            } finally {context.restore();}
            if ((index + 1) % 16 === 0) yield;
        }
    } finally {if (rotation) context.restore();}
    return {canvas, overflowNotes, textItems};
}

/** 同步预览端口；下载端口分批推进相同绘制步骤，允许处理输入与取消。 */
export function paintPdfTranslation(sourceCanvas: HTMLCanvasElement, input: PdfRasterPageInput): HTMLCanvasElement {
    const steps = paintPdfTranslationSteps(sourceCanvas, input);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value.canvas;
}

export async function createPdfPagePreview(
    document: ParsedDocument,
    pageNumber: number,
    translations?: readonly string[],
    signal?: AbortSignal,
): Promise<PdfPagePreview> {
    if (document.binary?.kind !== 'pdf') throw new Error('PDF 文档状态无效，请重新打开文件');
    const page = document.binary.pages.find((entry) => entry.pageNumber === pageNumber);
    if (!page) throw new Error(`PDF 第 ${pageNumber} 页不存在`);
    const sourceCanvas = await renderPdfSourceCanvas(document.binary.bytes, pageNumber, page.width, signal);
    try {
        const original = await canvasToImageBytes(sourceCanvas, signal);
        const visibleTranslations = translations?.map((translation, segmentIndex) =>
            hasDistinctTranslation(document.segments[segmentIndex]?.source ?? '', translation) ? translation : '');
        if (!visibleTranslations || !page.segmentIndexes.some(index => visibleTranslations[index])) return {original};
        const translatedCanvas = paintPdfTranslation(sourceCanvas, {
            ...page,
            sourceBytes: document.binary.bytes,
            translations: visibleTranslations,
        });
        return {original, translated: await canvasToImageBytes(translatedCanvas, signal)};
    } finally {
        sourceCanvas.width = sourceCanvas.height = 0;
    }
}

function uint8ToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
}

async function canvasToPngDataUrl(canvas: HTMLCanvasElement, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const offscreen = canvas as unknown as {convertToBlob?: (options?: {type?: string}) => Promise<Blob>};
    if (typeof offscreen.convertToBlob === 'function') {
        const blob = await offscreen.convertToBlob({type: 'image/png'});
        signal?.throwIfAborted();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        signal?.throwIfAborted();
        return `data:image/png;base64,${uint8ToBase64(bytes)}`;
    }
    if (typeof canvas.toBlob === 'function') {
        const bytes = await canvasToImageBytes(canvas, signal, 'png');
        signal?.throwIfAborted();
        return `data:image/png;base64,${uint8ToBase64(bytes)}`;
    }
    const url = canvas.toDataURL('image/png');
    signal?.throwIfAborted();
    return url;
}

/**
 * 批量渲染同一 PDF 页的多个嵌入插图区域（未旋转内容坐标），共享单次 `pdf.getPage` 与单张复用 Canvas，
 * 并通过异步 `convertToBlob`/`toBlob` 输出 PNG，避免同步 `toDataURL` 阻塞主线程。
 */
export async function renderPdfFigureImages(input: {
    bytes: Uint8Array;
    pageNumber: number;
    rects: readonly {x: number; y: number; width: number; height: number}[];
    sourceRotation?: number;
    rotation?: number;
    signal?: AbortSignal;
}): Promise<Array<{image: string; width: number; height: number}>> {
    if (typeof globalThis.document === 'undefined' || typeof globalThis.window === 'undefined') {
        throw new Error('当前环境无法渲染 PDF 插图，请在浏览器扩展中打开');
    }
    input.signal?.throwIfAborted();
    if (!input.rects.length) return [];
    const {bytes, pageNumber, rects, signal} = input;
    const resource = browserPdfDocument(bytes);
    resource.users += 1;
    const controller = new AbortController();
    const cancelLoad = () => controller.abort(signal!.reason);
    const unload = () => controller.abort(resource.controller.signal.reason);
    signal?.addEventListener('abort', cancelLoad, {once: true});
    resource.controller.signal.addEventListener('abort', unload, {once: true});
    let page: PDFPageProxy | undefined;
    let canvas: HTMLCanvasElement | undefined;
    let failed = false;
    try {
        const pdf = await awaitPdfTask(resource.promise, controller.signal);
        page = await awaitPdfTask(pdf.getPage(pageNumber), controller.signal, latePage => latePage.cleanup());
        controller.signal.throwIfAborted();
        canvas = globalThis.document.createElement('canvas');
        const results: Array<{image: string; width: number; height: number}> = [];
        for (const rect of rects) {
            controller.signal.throwIfAborted();
            const scale = Math.min(
                6,
                Math.max(3, 1800 / Math.max(1, rect.width, rect.height)),
                Math.sqrt(4_000_000 / Math.max(1, rect.width * rect.height)),
                2400 / Math.max(1, rect.width, rect.height),
            );
            const viewport = page.getViewport({scale, rotation: input.sourceRotation ?? input.rotation ?? 0});
            canvas.width = Math.max(1, Math.round(rect.width * scale));
            canvas.height = Math.max(1, Math.round(rect.height * scale));
            const context = canvas.getContext('2d', {alpha: false});
            if (!context) throw new Error('浏览器 Canvas 初始化失败');
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);
            const task = page.render({
                canvas: null,
                canvasContext: context,
                viewport,
                transform: [1, 0, 0, 1, -rect.x * scale, -rect.y * scale],
            });
            const cancel = () => task.cancel();
            controller.signal.addEventListener('abort', cancel, {once: true});
            if (controller.signal.aborted) cancel();
            try {
                await task.promise;
                controller.signal.throwIfAborted();
            } finally {
                controller.signal.removeEventListener('abort', cancel);
            }
            const image = await canvasToPngDataUrl(canvas, controller.signal);
            results.push({image, width: canvas.width, height: canvas.height});
        }
        return results;
    } catch (error) {
        failed = true;
        throw error;
    } finally {
        if (canvas) canvas.width = canvas.height = 0;
        try {
            page?.cleanup();
        } catch (error) {
            releasePdfDocument(bytes, error);
            if (!failed) throw error;
        } finally {
            signal?.removeEventListener('abort', cancelLoad);
            resource.controller.signal.removeEventListener('abort', unload);
            resource.users -= 1;
            if (controller.signal.aborted && resource.users === 0 && browserPdfCache.get(bytes) === resource) releasePdfDocument(bytes);
        }
    }
}

/**
 * 仅以高分辨率渲染 PDF 单个嵌入插图区域（未旋转内容坐标），供图内文字 OCR 与原位重绘使用。
 * 通过 PDF.js transform 平移直接裁切目标框，小架构图可放大至 6x（约 430 dpi）而不分配整页大画布。
 */
export async function renderPdfFigureImage(input: {
    bytes: Uint8Array;
    pageNumber: number;
    rect: {x: number; y: number; width: number; height: number};
    sourceRotation?: number;
    rotation?: number;
    signal?: AbortSignal;
}): Promise<{image: string; width: number; height: number}> {
    const [result] = await renderPdfFigureImages({
        bytes: input.bytes,
        pageNumber: input.pageNumber,
        rects: [input.rect],
        sourceRotation: input.sourceRotation,
        rotation: input.rotation,
        signal: input.signal,
    });
    return result;
}

/** 非阻塞 OCR 页面渲染端口：通过异步 toBlob 输出二进制字节而非主线程同步 900 万像素 Base64 字符串。 */
export async function renderPdfPageBlob(
    bytes: Uint8Array,
    pageNumber: number,
    width: number,
    signal?: AbortSignal,
    format: 'png' | 'jpeg' = 'png',
): Promise<{bytes: Uint8Array; format: 'png' | 'jpeg'; width: number; height: number; graphics: PdfScanGraphic[]; regions: PdfScanRegionImage[]}> {
    const canvas = await renderPdfSourceCanvas(bytes, pageNumber, width, signal, true);
    try {
        signal?.throwIfAborted();
        const graphics = await readPdfScanGraphics(canvas, width, signal);
        signal?.throwIfAborted();
        const regions = await cropPdfScanRegions(canvas, graphics, width, signal);
        const encoded = await canvasToImageBytes(canvas, signal, format);
        signal?.throwIfAborted();
        return {bytes: encoded, format, width: canvas.width, height: canvas.height, graphics, regions};
    } finally {
        canvas.width = canvas.height = 0;
    }
}

/** 单块缺字微图渲染器：仅对含 emoji/韩语/阿拉伯语等主字体缺字的单个文本块生成紧凑 Canvas 补丁，保留页面其余 99% 矢量内容。 */
export const rasterizePdfBlockPatch: PdfBlockRasterizer = async (input) => {
    if (typeof globalThis.document === 'undefined') {
        throw new Error('当前环境无法渲染 PDF 缺字微图补丁，请在浏览器扩展中下载');
    }
    input.signal?.throwIfAborted();
    const budget = resolvePdfExportRasterBudget(input.qualityPreset);
    const scale = Math.min(2.5, Math.max(1.5, budget.maxScale));
    const canvas = document.createElement('canvas');
    try {
        const pixelWidth = Math.max(1, Math.ceil(input.width * scale));
        const pixelHeight = Math.max(1, Math.ceil(input.height * scale));
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        const hasBackground = Boolean(input.background);
        const context = canvas.getContext('2d', {alpha: !hasBackground});
        if (!context) throw new Error('浏览器 Canvas 初始化失败');
        if (input.background) {
            const [r, g, b] = input.background.map(v => Math.round(Math.max(0, Math.min(1, v)) * 255));
            context.fillStyle = `rgb(${r}, ${g}, ${b})`;
            context.fillRect(0, 0, pixelWidth, pixelHeight);
        }
        const family = isAcademicSerifFont(input.fontFamily)
            ? '"Noto Serif CJK SC", "Songti SC", Georgia, "Times New Roman", serif'
            : '"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", "Arial Unicode MS", Arial, sans-serif';
        const vertical = input.textAngle === -90 || input.textAngle === 90;
        const boxWidth = vertical ? Math.max(pixelHeight, input.fontSize * scale * 6) : pixelWidth;
        const boxHeight = vertical ? Math.max(pixelWidth, input.fontSize * scale * 1.1) : pixelHeight;
        const maxWidth = Math.max(1, boxWidth * 0.985);
        const minBase = input.blockKind === 'figure-text' ? 3.2 : input.blockKind === 'table' || input.fontSize <= 8.5 ? 3.8 : 5;
        const minRatio = input.blockKind === 'figure-text' ? 0.55 : 0.45;
        const fit = fitPdfBlockText({
            text: input.text,
            width: maxWidth,
            height: boxHeight,
            fontSize: input.fontSize * scale,
            lineHeight: input.lineHeight * scale,
            minFontSize: Math.max(minBase * scale, input.fontSize * scale * minRatio),
            weight: input.fontWeight,
            minScaleX: 0.84,
        }, (text, size, weight) => {
            context.font = `${weight} ${size}px ${family}`;
            return context.measureText(text).width;
        });
        let lines = fit.lines;
        const fitScaleX = fit.scaleX ?? 1;
        if (fit.overflow) {
            const visibleLines = Math.max(1, Math.floor((boxHeight + fit.lineHeight * 0.25) / fit.lineHeight));
            lines = lines.slice(0, visibleLines);
            const chars = Array.from(lines.at(-1) ?? '');
            let low = 0, high = chars.length;
            context.font = `${input.fontWeight} ${fit.fontSize}px ${family}`;
            while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                if (context.measureText(chars.slice(0, mid).join('') + '…').width * fitScaleX <= maxWidth) low = mid;
                else high = mid - 1;
            }
            lines[lines.length - 1] = chars.slice(0, low).join('') + '…';
        }
        const [fr, fg, fb] = input.foreground.map(v => Math.round(Math.max(0, Math.min(1, v)) * 255));
        context.fillStyle = `rgb(${fr}, ${fg}, ${fb})`;
        context.font = `${input.fontWeight} ${fit.fontSize}px ${family}`;
        const textItems: PdfRasterTextItem[] = [];
        if (vertical) {
            const line = lines.join(' ').trim();
            if (line) {
                const drawMax = fitScaleX < 1 ? Math.min(maxWidth, context.measureText(line).width * fitScaleX) : maxWidth;
                context.save();
                try {
                    context.translate(pixelWidth / 2, pixelHeight / 2);
                    context.rotate((input.textAngle! * Math.PI) / 180);
                    context.textBaseline = 'middle';
                    context.textAlign = 'center';
                    context.fillText(line, 0, 0, drawMax);
                } finally {
                    context.restore();
                }
                textItems.push({
                    segmentIndex: -1,
                    text: line,
                    x: 0,
                    y: 0,
                    width: Math.max(1, input.width),
                    fontSize: fit.fontSize / scale,
                });
            }
        } else {
            context.textBaseline = 'top';
            context.textAlign = input.textAlign;
            const firstMetrics = lines[0] ? context.measureText(lines[0]) : undefined;
            const rawAscent = firstMetrics && Number.isFinite(firstMetrics.actualBoundingBoxAscent)
                ? Math.max(0, firstMetrics.actualBoundingBoxAscent)
                : 0;
            const clipTopPad = rawAscent > 0 ? Math.min(Math.ceil(rawAscent + 1), fit.fontSize * 0.35) : 0;
            const topNudge = clipTopPad > 0
                ? Math.min(clipTopPad, Math.max(0, pixelHeight - fit.fontSize))
                : 0;
            const textX = input.textAlign === 'center' ? pixelWidth / 2 : input.textAlign === 'right' ? pixelWidth : 0;
            let textY = topNudge;
            for (const line of lines) {
                const drawMax = fitScaleX < 1 ? Math.min(maxWidth, context.measureText(line).width * fitScaleX) : maxWidth;
                context.fillText(line, textX, textY, drawMax);
                if (line.trim()) {
                    const measuredWidth = Math.min(context.measureText(line).width, drawMax);
                    const left = input.textAlign === 'center' ? textX - measuredWidth / 2 : input.textAlign === 'right' ? textX - measuredWidth : textX;
                    textItems.push({
                        segmentIndex: -1,
                        text: line,
                        x: Math.max(0, left / scale),
                        y: Math.max(0, textY / scale),
                        width: Math.max(1, measuredWidth / scale),
                        fontSize: fit.fontSize / scale,
                    });
                }
                textY += fit.lineHeight;
            }
        }
        const format: 'png' | 'jpeg' = 'png';
        const data = await canvasToImageBytes(canvas, input.signal, format);
        input.signal?.throwIfAborted();
        return {data, format, textItems, overflow: fit.overflow};
    } finally {
        canvas.width = canvas.height = 0;
    }
};

/** 轻量低分辨率取色端口：仅用于扫描页或未剔除矢量文字块，像素预算限制在 40 万以内，避免全分辨率光栅化开销。 */
export const samplePdfPageBlockColors: PdfBlockColorSampler = async (input) => {
    if (!input.blocks.length) return [];
    const canvas = await renderPdfSourceCanvas(input.sourceBytes, input.pageNumber, input.width, input.signal, false, {
        maxScale: 1,
        minScale: 0.25,
        targetWidth: 480,
        maxPixels: 400_000,
        maxEdge: 1024,
        willReadFrequently: true,
    });
    try {
        input.signal?.throwIfAborted();
        const context = canvas.getContext('2d', {alpha: false, willReadFrequently: true});
        if (!context) throw new Error('浏览器 Canvas 初始化失败');
        const rotation = input.rotation ?? 0;
        const quarterTurn = rotation === 90 || rotation === 270;
        const virtualWidth = quarterTurn ? canvas.height : canvas.width;
        const virtualHeight = quarterTurn ? canvas.width : canvas.height;
        const scaleX = virtualWidth / (quarterTurn ? input.height : input.width);
        const scaleY = virtualHeight / (quarterTurn ? input.width : input.height);
        const snapshot: PdfPixelSnapshot = {
            data: context.getImageData(0, 0, canvas.width, canvas.height).data,
            width: canvas.width,
            height: canvas.height,
        };
        const samples: PdfBlockColorSample[] = [];
        for (const block of input.blocks) {
            const x = block.x * scaleX, y = block.y * scaleY, w = block.width * scaleX, h = block.height * scaleY;
            const rect = rotation === 90 ? {x: canvas.width - y - h, y: x, width: h, height: w}
                : rotation === 180 ? {x: canvas.width - x - w, y: canvas.height - y - h, width: w, height: h}
                    : rotation === 270 ? {x: y, y: canvas.height - x - w, width: h, height: w}
                        : {x, y, width: w, height: h};
            const background = sampledBackgroundRgb(context, rect.x, rect.y, rect.width, rect.height, snapshot);
            const foreground = sampledForegroundRgb(context, rect.x, rect.y, rect.width, rect.height, background, snapshot);
            samples.push({background, foreground});
        }
        return samples;
    } finally {
        canvas.width = canvas.height = 0;
    }
};

async function decodePdfFigureImagesForPage(
    figureImages: Readonly<Record<string, PdfTranslatedFigureImage>> | undefined,
    pageNumber: number,
    signal?: AbortSignal,
): Promise<Array<{figure: PdfTranslatedFigureImage; bitmap: HTMLImageElement; url: string}>> {
    if (!figureImages || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return [];
    const entries = Object.values(figureImages).filter(fig => fig.pageNumber === pageNumber && !fig.unchanged && fig.bytes.length > 0);
    const decoded: Array<{figure: PdfTranslatedFigureImage; bitmap: HTMLImageElement; url: string}> = [];
    try {
        for (const figure of entries) {
            signal?.throwIfAborted();
            const bytes = figure.bytes.byteOffset || figure.bytes.byteLength !== figure.bytes.buffer.byteLength
                ? figure.bytes.slice()
                : figure.bytes;
            const url = URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer], {type: figure.format === 'jpeg' ? 'image/jpeg' : 'image/png'}));
            try {
                const bitmap = await new Promise<HTMLImageElement>((resolve, reject) => {
                    const img = new Image();
                    img.onload = () => resolve(img);
                    img.onerror = () => reject(new Error('无法解码翻译插图'));
                    img.src = url;
                });
                decoded.push({figure, bitmap, url});
            } catch {
                URL.revokeObjectURL(url);
            }
        }
    } catch (error) {
        for (const item of decoded) {
            item.bitmap.src = '';
            URL.revokeObjectURL(item.url);
        }
        throw error;
    }
    return decoded;
}

async function overlayPdfFiguresOnSourceCanvas(
    sourceCanvas: HTMLCanvasElement,
    input: Pick<PdfRasterPageInput, 'pdfFigureImages' | 'pageNumber' | 'width' | 'height' | 'rotation' | 'signal'>,
): Promise<Rectangle[]> {
    const decodedFigures = await decodePdfFigureImagesForPage(input.pdfFigureImages, input.pageNumber, input.signal);
    try {
        if (!decodedFigures.length) return [];
        const context = sourceCanvas.getContext('2d', {alpha: false});
        if (!context) return [];
        const rotation = input.rotation ?? 0;
        const quarterTurn = rotation === 90 || rotation === 270;
        const virtualWidth = quarterTurn ? sourceCanvas.height : sourceCanvas.width;
        const virtualHeight = quarterTurn ? sourceCanvas.width : sourceCanvas.height;
        const scaleX = virtualWidth / (quarterTurn ? input.height : input.width);
        const scaleY = virtualHeight / (quarterTurn ? input.width : input.height);
        context.save();
        try {
            if (rotation === 90) context.transform(0, 1, -1, 0, sourceCanvas.width, 0);
            else if (rotation === 180) context.transform(-1, 0, 0, -1, sourceCanvas.width, sourceCanvas.height);
            else if (rotation === 270) context.transform(0, -1, 1, 0, 0, sourceCanvas.height);
            for (const {figure, bitmap} of decodedFigures) {
                context.drawImage(
                    bitmap,
                    figure.rect.x * scaleX,
                    figure.rect.y * scaleY,
                    figure.rect.width * scaleX,
                    figure.rect.height * scaleY,
                );
            }
            return decodedFigures.map(item => item.figure.rect);
        } finally {
            context.restore();
        }
    } finally {
        for (const item of decodedFigures) {
            item.bitmap.src = '';
            URL.revokeObjectURL(item.url);
        }
    }
}

export async function rasterizePdfTranslationPage(
    input: PdfRasterPageInput & {pdfQualityPreset?: PdfExportQualityPreset},
): Promise<Uint8Array | PdfRasterPageResult> {
    if (typeof globalThis.document === 'undefined') {
        throw new Error('当前环境无法生成 PDF 译文页面，请在浏览器扩展中下载');
    }
    const preset = input.pdfQualityPreset;
    const budget = preset ? resolvePdfExportRasterBudget(preset) : undefined;
    const sourceCanvas = await renderPdfSourceCanvas(input.sourceBytes, input.pageNumber, input.width, input.signal, false, {
        maxScale: budget?.maxScale ?? 2.8,
        minScale: budget?.minScale ?? 1.8,
        targetWidth: budget?.targetWidth ?? 1680,
        maxPixels: budget?.maxPixels ?? 5_500_000,
        willReadFrequently: true,
    });
    const renderedFigureRects = await overlayPdfFiguresOnSourceCanvas(sourceCanvas, input);
    const steps = paintPdfTranslationSteps(sourceCanvas, input, renderedFigureRects);
    try {
        input.signal?.throwIfAborted();
        let step = steps.next();
        let yieldedOnce = false;
        let lastYield = performance.now();
        while (!step.done) {
            if (!yieldedOnce || performance.now() - lastYield >= 16) {
                await new Promise<void>(resolve => setTimeout(resolve, 0));
                yieldedOnce = true;
                lastYield = performance.now();
            }
            input.signal?.throwIfAborted();
            step = steps.next();
        }
        const format = input.imageFormat ?? 'png';
        const data = await canvasToImageBytes(sourceCanvas, input.signal, format, budget?.jpegQuality ?? 0.85);
        input.signal?.throwIfAborted();
        return {data, format, overflowNotes: step.value.overflowNotes, textItems: step.value.textItems};
    } finally {
        steps.return({canvas: sourceCanvas, overflowNotes: [], textItems: []});
        sourceCanvas.width = sourceCanvas.height = 0;
    }
}

/** 固定字号逐页编码；原版译文续页按最后一张的内容缩短页高，只保留一张源图和一张输出 Canvas。 */
export const rasterizePdfReadingPages: PdfReadingRasterizer = async function* (input) {
    if (typeof globalThis.document === 'undefined') throw new Error('当前环境无法生成 PDF 译文页面，请在浏览器扩展中下载');
    input.signal?.throwIfAborted();
    const canvas = document.createElement('canvas');
    let source: HTMLCanvasElement | undefined;
    let sourceLease: ReturnType<typeof acquirePdfDocument> | undefined;
    try {
        const context = canvas.getContext('2d', {alpha: false});
        if (!context) throw new Error('浏览器 Canvas 初始化失败');
        const family = '"Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", Arial, sans-serif';
        const pages = paginatePdfReadingPlan(input.plan, (text, font) => {
            context.font = `${font.weight} ${font.size}px ${family}`;
            return context.measureText(text).width;
        }, {compactLastPage: Boolean(input.footerLabel)});
        const lineCounts = new Map<number, number>();
        for (const page of pages) for (const item of page.items) if (item.kind === 'text') lineCounts.set(item.segmentIndex, (lineCounts.get(item.segmentIndex) ?? 0) + 1);
        if (pages.some(page => page.items.some(item => item.kind === 'region'))) {
            // 外部自定义 renderer 也可能因缺字进入内建回退；回退自身必须持有并释放源文档，不能依赖组合根的默认租约。
            sourceLease = acquirePdfDocument(input.sourceBytes);
            source = await renderPdfSourceCanvas(input.sourceBytes, input.pageNumber, input.width, input.signal);
            await overlayPdfFiguresOnSourceCanvas(source, input);
        }
        for (const [pageIndex, page] of pages.entries()) {
            input.signal?.throwIfAborted();
            canvas.width = page.width * 2;
            canvas.height = page.height * 2;
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.save();
            const textItems: PdfRasterTextItem[] = [];
            try {
                context.scale(2, 2);
                context.textBaseline = 'top';
                context.textAlign = 'left';
                context.fillStyle = '#18212f';
                for (const item of page.items) {
                    if (item.kind === 'text') {
                        context.font = `${item.font.weight} ${item.font.size}px ${family}`;
                        const candidate = lineCounts.get(item.segmentIndex) === 1 ? pdfFallbackBidiLine(item.text, input.translations[item.segmentIndex] ?? '') : undefined;
                        const measured = candidate ? withPdfFallbackBidiDirection(context, candidate.direction, () => context.measureText(item.text).width) : undefined;
                        const bidi = candidate && measured !== undefined && Number.isFinite(measured) && measured <= item.width ? candidate : undefined;
                        const paint = () => {context.fillText(item.text, item.x, item.y); return context.measureText(item.text).width;};
                        const width = bidi ? withPdfFallbackBidiDirection(context, bidi.direction, paint) : paint();
                        textItems.push({segmentIndex: item.segmentIndex, text: item.text,
                            x: item.x, y: item.y, width, fontSize: item.font.size, ...(bidi ? {direction: bidi.direction} : {})});
                    } else if (source) {
                        paintPdfReadingRegion(context, source, item, input);
                    }
                }
                if (input.footerLabel) {
                    const label = `${input.footerLabel} · ${pageIndex + 1}/${pages.length}`;
                    context.font = `400 9px ${family}`;
                    context.fillStyle = '#6b7280';
                    context.fillText(label, 44, page.height - 25);
                    textItems.push({segmentIndex: -1, text: label, x: 44, y: page.height - 25,
                        width: context.measureText(label).width, fontSize: 9});
                }
            } finally {context.restore();}
            const format = input.imageFormat ?? 'jpeg';
            const preset = (input as PdfRasterPageInput & {pdfQualityPreset?: PdfExportQualityPreset}).pdfQualityPreset;
            const quality = preset ? resolvePdfExportRasterBudget(preset).jpegQuality : 0.82;
            const bytes = await canvasToImageBytes(canvas, input.signal, format, quality);
            input.signal?.throwIfAborted();
            yield {bytes, width: page.width, height: page.height, format, textItems, items: page.items};
            input.signal?.throwIfAborted();
            await new Promise<void>(resolve => setTimeout(resolve, 0));
        }
    } finally {
        canvas.width = canvas.height = 0;
        if (source) source.width = source.height = 0;
        sourceLease?.release();
    }
};

function paintPdfReadingRegion(context: CanvasRenderingContext2D, source: HTMLCanvasElement, item: PdfReadingRegionDraw, input: PdfRasterPageInput): void {
    const r = item.sourceRect, rotation = input.rotation ?? 0;
    const sx = source.width / input.width, sy = source.height / input.height;
    const sample = rotation === 90 ? {x: input.width - r.y - r.height, y: r.x, width: r.height, height: r.width}
        : rotation === 180 ? {x: input.width - r.x - r.width, y: input.height - r.y - r.height, width: r.width, height: r.height}
            : rotation === 270 ? {x: r.y, y: input.height - r.x - r.width, width: r.height, height: r.width} : r;
    context.save();
    try {
        context.translate(item.x, item.y);
        if (rotation === 90) {context.translate(0, item.height); context.rotate(-Math.PI / 2);}
        else if (rotation === 180) {context.translate(item.width, item.height); context.rotate(Math.PI);}
        else if (rotation === 270) {context.translate(item.width, 0); context.rotate(Math.PI / 2);}
        const quarterTurn = rotation === 90 || rotation === 270;
        context.drawImage(source, sample.x * sx, sample.y * sy, sample.width * sx, sample.height * sy,
            0, 0, quarterTurn ? item.height : item.width, quarterTurn ? item.width : item.height);
    } finally {context.restore();}
}

/** 可见文字保留为 PDF 布局数据，仅公式/图表按各区域紧凑包围盒裁剪编码，避免整页白底 1224×1584 PNG 体积膨胀。 */
export const renderPdfReadingPages: PdfReadingRenderer = async function* (input) {
    input.signal?.throwIfAborted();
    const pages = paginatePdfReadingPlan(input.plan, input.measureText);
    const preset = (input as PdfRasterPageInput & {pdfQualityPreset?: PdfExportQualityPreset}).pdfQualityPreset;
    const budget = resolvePdfExportRasterBudget(preset);
    const activeFigures = Object.values(input.pdfFigureImages ?? {}).filter(
        fig => fig.pageNumber === input.pageNumber && !fig.unchanged && fig.bytes.length > 0,
    );
    let canvas: HTMLCanvasElement | undefined;
    let source: HTMLCanvasElement | undefined;
    let sourceLease: ReturnType<typeof acquirePdfDocument> | undefined;
    try {
        for (const page of pages) {
            input.signal?.throwIfAborted();
            const regions = page.items.filter((item): item is PdfReadingRegionDraw => item.kind === 'region');
            const regionCrops: PdfReadingRegionCrop[] = [];
            if (regions.length) {
                if (typeof globalThis.document === 'undefined') throw new Error('当前环境无法保留 PDF 公式图表，请在浏览器扩展中下载');
                sourceLease ??= acquirePdfDocument(input.sourceBytes);
                if (!source) {
                    source = await renderPdfSourceCanvas(input.sourceBytes, input.pageNumber, input.width, input.signal);
                    await overlayPdfFiguresOnSourceCanvas(source, input);
                }
                canvas ??= document.createElement('canvas');
                for (const item of regions) {
                    input.signal?.throwIfAborted();
                    canvas.width = Math.max(1, Math.ceil(item.width * 2));
                    canvas.height = Math.max(1, Math.ceil(item.height * 2));
                    const context = canvas.getContext('2d', {alpha: false});
                    if (!context) throw new Error('浏览器 Canvas 初始化失败');
                    context.fillStyle = '#ffffff';
                    context.fillRect(0, 0, canvas.width, canvas.height);
                    context.save();
                    try {
                        context.scale(2, 2);
                        paintPdfReadingRegion(context, source, {...item, x: 0, y: 0}, input);
                    } finally {context.restore();}
                    const overlapsTranslatedFigure = activeFigures.some(fig => {
                        const overlapX = Math.min(item.sourceRect.x + item.sourceRect.width, fig.rect.x + fig.rect.width)
                            - Math.max(item.sourceRect.x, fig.rect.x);
                        const overlapY = Math.min(item.sourceRect.y + item.sourceRect.height, fig.rect.y + fig.rect.height)
                            - Math.max(item.sourceRect.y, fig.rect.y);
                        return overlapX > 0 && overlapY > 0;
                    });
                    const format: 'png' | 'jpeg' = overlapsTranslatedFigure ? 'png' : (input.imageFormat ?? 'jpeg');
                    const bytes = await canvasToImageBytes(canvas, input.signal, format, budget.jpegQuality);
                    input.signal?.throwIfAborted();
                    regionCrops.push({bytes, format, x: item.x, y: item.y, width: item.width, height: item.height});
                }
                canvas.width = canvas.height = 0;
            }
            yield {...page, ...(regionCrops.length ? {regionCrops} : {})} as typeof page & {regionCrops?: PdfReadingRegionCrop[]};
            input.signal?.throwIfAborted();
            await new Promise<void>(resolve => setTimeout(resolve, 0));
        }
    } finally {
        if (canvas) canvas.width = canvas.height = 0;
        if (source) source.width = source.height = 0;
        sourceLease?.release();
    }
};
