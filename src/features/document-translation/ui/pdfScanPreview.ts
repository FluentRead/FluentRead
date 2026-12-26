/**
 * @file src/features/document-translation/ui/pdfScanPreview.ts
 * 文件职责：为扫描 PDF 的现有页面识别流程提供有界图形预览，补足图像页面缺少矢量边界的问题。
 * 主要内容：从已渲染原页生成最长 1600 像素、最多 180 万像素的临时预览，读取一次像素并分批执行纯图形分析；网格候选在总像素不超过一页的临时裁剪中按邻近单元格实际背景色移除表线（保护深色/填色表头文字，不再硬编码纯白），原图不变，超出预算的区域显式留待核对；按两个轴分别回映到原图像素坐标，完成、失败或取消均释放临时 Canvas 和分析迭代器。
 * 模块边界：只负责 Canvas 与事件循环适配，不载入 PDF、不发起 OCR、不保存图像和页面状态；图形/表格判断由 core/pdfScanGraphics 及原有版面分析负责。
 */
import {detectPdfScanGraphics, PDF_SCAN_GRAPHICS_MAX_EDGE, PDF_SCAN_GRAPHICS_MAX_PIXELS, type PdfScanGraphic} from '../core/pdfScanGraphics';

export interface PdfScanRegionImage {graphicIndex: number; x: number; y: number; image?: string}

function medianChannel(values: number[]): number {
    values.sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
}

/** 在表线单侧紧邻带取样局部背景 RGB，兼容浅底、米黄扫纸与深色填色表头。 */
function sampleRuleSideCss(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    localX: number,
    localY: number,
    horizontal: boolean,
    span: number,
    sideOffset: number,
): string | undefined {
    const steps = 8;
    const reds: number[] = [];
    const greens: number[] = [];
    const blues: number[] = [];
    for (let step = 0; step <= steps; step += 1) {
        const along = span * step / steps;
        const sampleX = Math.round(horizontal ? localX + along : localX + sideOffset);
        const sampleY = Math.round(horizontal ? localY + sideOffset : localY + along);
        if (sampleX < 0 || sampleX >= width || sampleY < 0 || sampleY >= height) continue;
        const index = (sampleY * width + sampleX) * 4;
        reds.push(pixels[index]);
        greens.push(pixels[index + 1]);
        blues.push(pixels[index + 2]);
    }
    if (!reds.length) return undefined;
    return `rgb(${medianChannel(reds)}, ${medianChannel(greens)}, ${medianChannel(blues)})`;
}

/** 分别在表线两侧紧邻带取样局部背景 RGB，避免深色表头与浅色表体混色并兼容单侧越界。 */
function sampleRuleBackgroundCss(
    pixels: Uint8ClampedArray,
    width: number,
    height: number,
    localX: number,
    localY: number,
    ruleWidth: number,
    ruleHeight: number,
    stroke: number,
): {before: string; after: string} {
    const horizontal = ruleWidth > 0;
    const span = horizontal ? ruleWidth : ruleHeight;
    const offset = Math.max(2, Math.ceil(stroke / 2) + 1);
    const before = sampleRuleSideCss(pixels, width, height, localX, localY, horizontal, span, -offset);
    const after = sampleRuleSideCss(pixels, width, height, localX, localY, horizontal, span, offset);
    return {
        before: before ?? after ?? '#ffffff',
        after: after ?? before ?? '#ffffff',
    };
}

async function encodeCanvasPngDataUrl(canvas: HTMLCanvasElement, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    let bytes: Uint8Array;
    const offscreen = canvas as unknown as {convertToBlob?: (options?: {type?: string}) => Promise<Blob>};
    if (typeof offscreen.convertToBlob === 'function') {
        const blob = await offscreen.convertToBlob({type: 'image/png'});
        signal?.throwIfAborted();
        bytes = new Uint8Array(await blob.arrayBuffer());
    } else if (typeof canvas.toBlob === 'function') {
        const blob = await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob(value => {
                if (value) resolve(value);
                else reject(new Error('浏览器无法编码扫描区域 PNG'));
            }, 'image/png');
        });
        signal?.throwIfAborted();
        bytes = new Uint8Array(await blob.arrayBuffer());
    } else {
        const url = canvas.toDataURL('image/png');
        signal?.throwIfAborted();
        return url;
    }
    signal?.throwIfAborted();
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return `data:image/png;base64,${btoa(binary)}`;
}

/** 表线只从临时识别裁剪中按局部背景色擦除；原页像素不变，裁剪总像素不超过一页，超出预算的区域留给核对。 */
export async function cropPdfScanRegions(source: HTMLCanvasElement, graphics: readonly PdfScanGraphic[], pageWidth: number, signal?: AbortSignal): Promise<PdfScanRegionImage[]> {
    const regions: PdfScanRegionImage[] = [];
    let canvas: HTMLCanvasElement | undefined;
    let remaining = source.width * source.height;
    const padding = Math.ceil(source.width / pageWidth * 2);
    const stroke = Math.min(4, Math.max(2, source.width / pageWidth * 1.6));
    const halfStroke = stroke / 2;
    try {
        for (const [graphicIndex, graphic] of graphics.entries()) {
            signal?.throwIfAborted();
            if (!graphic.rules.length) continue;
            const x = Math.max(0, Math.floor(graphic.x) - padding);
            const y = Math.max(0, Math.floor(graphic.y) - padding);
            const width = Math.min(source.width, Math.ceil(graphic.x + graphic.width) + padding) - x;
            const height = Math.min(source.height, Math.ceil(graphic.y + graphic.height) + padding) - y;
            if (width * height > remaining) {regions.push({graphicIndex, x, y}); continue;}
            remaining -= width * height;
            canvas ??= document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext('2d', {alpha: false, willReadFrequently: true});
            if (!context) throw new Error('浏览器 Canvas 初始化失败');
            context.drawImage(source, x, y, width, height, 0, 0, width, height);
            const pixels = context.getImageData(0, 0, width, height).data;
            for (const rule of graphic.rules) {
                const localX = rule.x - x;
                const localY = rule.y - y;
                const {before, after} = sampleRuleBackgroundCss(pixels, width, height, localX, localY, rule.width, rule.height, stroke);
                if (before === after) {
                    context.fillStyle = before;
                    if (rule.width > 0) context.fillRect(localX, localY - halfStroke, rule.width, stroke);
                    else context.fillRect(localX - halfStroke, localY, stroke, rule.height);
                } else if (rule.width > 0) {
                    context.fillStyle = before;
                    context.fillRect(localX, localY - halfStroke, rule.width, halfStroke);
                    context.fillStyle = after;
                    context.fillRect(localX, localY, rule.width, halfStroke);
                } else {
                    context.fillStyle = before;
                    context.fillRect(localX - halfStroke, localY, halfStroke, rule.height);
                    context.fillStyle = after;
                    context.fillRect(localX, localY, halfStroke, rule.height);
                }
            }
            regions.push({graphicIndex, x, y, image: await encodeCanvasPngDataUrl(canvas, signal)});
        }
        signal?.throwIfAborted();
        return regions;
    } finally {
        if (canvas) canvas.width = canvas.height = 0;
    }
}

export async function readPdfScanGraphics(source: HTMLCanvasElement, pageWidth: number, signal?: AbortSignal): Promise<PdfScanGraphic[]> {
    signal?.throwIfAborted();
    const ratio = Math.min(1, PDF_SCAN_GRAPHICS_MAX_EDGE / source.width, PDF_SCAN_GRAPHICS_MAX_EDGE / source.height,
        Math.sqrt(PDF_SCAN_GRAPHICS_MAX_PIXELS / (source.width * source.height)));
    const canvas = document.createElement('canvas');
    let steps: ReturnType<typeof detectPdfScanGraphics> | undefined;
    try {
        canvas.width = Math.max(1, Math.floor(source.width * ratio));
        canvas.height = Math.max(1, Math.floor(source.height * ratio));
        const context = canvas.getContext('2d', {alpha: false, willReadFrequently: true});
        if (!context) throw new Error('浏览器 Canvas 初始化失败');
        context.drawImage(source, 0, 0, canvas.width, canvas.height);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
        steps = detectPdfScanGraphics({width: canvas.width, height: canvas.height, data: pixels.data}, pageWidth / canvas.width, signal);
        let step = steps.next();
        while (!step.done) {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            signal?.throwIfAborted();
            step = steps.next();
        }
        const x = source.width / canvas.width;
        const y = source.height / canvas.height;
        const mapped = <T extends {x: number; y: number; width: number; height: number}>(box: T): T => ({
            ...box,
            x: box.x * x,
            y: box.y * y,
            width: box.width * x,
            height: box.height * y,
        });
        return step.value.map(({rules, ...box}) => ({...mapped(box), rules: rules.map(mapped)}));
    } finally {
        steps?.return([]);
        canvas.width = canvas.height = 0;
    }
}
