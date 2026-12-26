/**
 * @file src/features/document-translation/services/pdfVectorEmbed.ts
 * 文件职责：为 PDF 导出提供零冗余、零孤儿的源页 Form XObject 嵌入、字体字宽与色彩空间解析、内容流文本剔除及阅读重排矢量区域裁切。
 * 主要内容：使用单一共享 PDFObjectCopier 与按需资源裁剪器（prunePdfResourcesForStream）仅复制存活内容流引用的资源，避免死字体与孤儿对象写入产物；支持单流零解压复用、页级解码与词法缓存、延迟提交裁切表单、Standard-14/Type 3 字体宽度与 FontMatrix 提取、Form XObject 资源继承及页面 /Group 透明组传递。
 * 模块边界：仅操作 pdf-lib 内存对象与纯算法模块 pdfContentStrip/pdfResourcePruner，不访问 DOM、Canvas、PDF.js 或网络。
 */
import {
    PDFArray,
    PDFContentStream,
    PDFDict,
    PDFName,
    PDFNumber,
    PDFObjectCopier,
    PDFRawStream,
    PDFRef,
    PDFStream,
    concatTransformationMatrix,
    decodePDFRawStream,
    drawObject,
    mergeIntoTypedArray,
    popGraphicsState,
    pushGraphicsState,
    type PDFDocument,
    type PDFPage,
} from 'pdf-lib';
import type {PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {
    stripPdfContentStreamBatch,
    stripPdfContentText,
    tokenizePdfContentStream,
    type PdfColorSpaceKind,
    type PdfContentFontMetrics,
    type PdfContentFormInfo,
    type PdfContentStatement,
    type PdfMat6,
    type PdfStripRect,
    type PdfStripRegionRequest,
    type StripPdfContentResult,
} from '../core/pdfContentStrip';
import {prunePdfResourcesForStream} from './pdf-export/pdfResourcePruner';
import type {PdfComputeWorkerPool} from './pdfLayoutWorkerPool';

export interface PdfSourceEmbedderOptions {
    readonly workerPool?: PdfComputeWorkerPool;
}

export interface PdfBoundingBox {
    left: number;
    bottom: number;
    right: number;
    top: number;
}

export interface EmbeddedSourceForm {
    ref: PDFRef;
    box: PdfBoundingBox;
}

export interface StrippedSourceForm {
    ok: boolean;
    ref?: PDFRef;
    box: PdfBoundingBox;
    result?: StripPdfContentResult;
}

export interface PreparedStrippedPage {
    ok: boolean;
    pageNumber: number;
    box: PdfBoundingBox;
    result?: StripPdfContentResult;
    resources?: PDFDict;
    group?: ReturnType<PDFDict['get']>;
}

export interface CroppedRegionForm {
    ok: boolean;
    ref?: PDFRef;
    width: number;
    height: number;
}

export interface CroppedRegionBatchRequest {
    readonly sourceRect: {x: number; y: number; width: number; height: number};
    readonly validateOnly?: boolean;
}

export interface PreparedCroppedRegion {
    ok: boolean;
    pageNumber: number;
    rawCrop?: PdfBoundingBox;
    width: number;
    height: number;
    result?: StripPdfContentResult;
    resources?: PDFDict;
    group?: ReturnType<PDFDict['get']>;
}

const name = (key: string) => PDFName.of(key);
const IDENTITY: PdfMat6 = [1, 0, 0, 1, 0, 0];

/** Standard-14 字体在无 /Widths 字典时的常用 ASCII 宽度近似，减少连续 Tj 的文字矩阵漂移。 */
const HELVETICA_WIDTHS = new Map<number, number>([
    [32, 278], [33, 278], [39, 191], [40, 333], [41, 333], [44, 278], [45, 333], [46, 278],
    [47, 278], [58, 278], [59, 278], [73, 278], [77, 833], [87, 944], [102, 278], [105, 222],
    [106, 222], [108, 222], [109, 833], [114, 333], [116, 278], [119, 722],
]);

function standard14Fallback(baseFont: string): {defaultWidth: number; widths?: ReadonlyMap<number, number>} {
    if (/Courier/iu.test(baseFont)) return {defaultWidth: 600};
    if (/Helvetica|Arial/iu.test(baseFont)) return {defaultWidth: 556, widths: HELVETICA_WIDTHS};
    if (/Times/iu.test(baseFont)) return {defaultWidth: 500, widths: HELVETICA_WIDTHS};
    return {defaultWidth: 500};
}

function normalizedBox(box: {x: number; y: number; width: number; height: number}): PdfBoundingBox {
    return {
        left: Math.min(box.x, box.x + box.width),
        bottom: Math.min(box.y, box.y + box.height),
        right: Math.max(box.x, box.x + box.width),
        top: Math.max(box.y, box.y + box.height),
    };
}

export function effectivePageBoundingBox(page: PDFPage): PdfBoundingBox {
    const media = normalizedBox(page.getMediaBox());
    const crop = normalizedBox(page.getCropBox());
    const intersection = {
        left: Math.max(media.left, crop.left),
        bottom: Math.max(media.bottom, crop.bottom),
        right: Math.min(media.right, crop.right),
        top: Math.min(media.top, crop.top),
    };
    return intersection.right > intersection.left && intersection.top > intersection.bottom ? intersection : media;
}

function decodeStreamBytes(stream: PDFStream): Uint8Array | null {
    try {
        return stream instanceof PDFRawStream
            ? decodePDFRawStream(stream).decode()
            : (stream as PDFContentStream).getUnencodedContents();
    } catch {
        return null;
    }
}

function decodePageContents(streams: readonly PDFStream[]): Uint8Array | null {
    const newline = Uint8Array.of(0x0a);
    const parts: Uint8Array[] = [];
    for (const stream of streams) {
        const decoded = decodeStreamBytes(stream);
        if (!decoded) return null;
        parts.push(decoded, newline);
    }
    return mergeIntoTypedArray(...parts);
}

function readNumberArray(value: unknown, length: number): number[] | undefined {
    if (!(value instanceof PDFArray) || value.size() < length) return undefined;
    const out: number[] = [];
    for (let index = 0; index < length; index += 1) {
        const item = value.lookup(index);
        if (!(item instanceof PDFNumber)) return undefined;
        out.push(item.asNumber());
    }
    return out;
}

function extractColorSpaceKinds(sourcePdf: PDFDocument, resources: PDFDict): ReadonlyMap<string, PdfColorSpaceKind> {
    const kinds = new Map<string, PdfColorSpaceKind>();
    const csDict = resources.lookupMaybe(name('ColorSpace'), PDFDict);
    if (!csDict) return kinds;
    for (const [key, rawRef] of csDict.entries()) {
        const resolved = sourcePdf.context.lookup(rawRef);
        let kind: PdfColorSpaceKind = 'other';
        if (resolved instanceof PDFName) {
            const label = resolved.decodeText();
            if (label === 'DeviceGray') kind = 'gray';
            else if (label === 'DeviceRGB') kind = 'rgb';
            else if (label === 'DeviceCMYK') kind = 'cmyk';
        } else if (resolved instanceof PDFArray && resolved.size() >= 1) {
            const family = resolved.lookupMaybe(0, PDFName)?.decodeText();
            if (family === 'DeviceGray' || family === 'CalGray') kind = 'gray';
            else if (family === 'DeviceRGB' || family === 'CalRGB') kind = 'rgb';
            else if (family === 'DeviceCMYK') kind = 'cmyk';
            else if (family === 'ICCBased' && resolved.size() >= 2) {
                const iccStream = resolved.lookupMaybe(1, PDFStream);
                const components = iccStream?.dict.lookupMaybe(name('N'), PDFNumber)?.asNumber();
                if (components === 1) kind = 'gray';
                else if (components === 3) kind = 'rgb';
                else if (components === 4) kind = 'cmyk';
            }
        }
        kinds.set(key.decodeText(), kind);
    }
    return kinds;
}

function extractFontMetricsFromResources(sourcePdf: PDFDocument, resources: PDFDict): ReadonlyMap<string, PdfContentFontMetrics> {
    const metrics = new Map<string, PdfContentFontMetrics>();
    const fontDict = resources.lookupMaybe(name('Font'), PDFDict);
    if (!fontDict) return metrics;
    for (const [key, rawRef] of fontDict.entries()) {
        const font = sourcePdf.context.lookup(rawRef);
        if (!(font instanceof PDFDict)) continue;
        const subtype = font.lookupMaybe(name('Subtype'), PDFName);
        if (subtype === name('Type0')) {
            const encoding = font.lookupMaybe(name('Encoding'), PDFName)?.decodeText() ?? '';
            // GBK-EUC / RKSJ / ETen / UHC / B5pc / EUC 属于变长 1/2 字节 CJK CMap，不能误判为定长双字节导致 ASCII 偏移漂移。
            const variableLengthCMap = /GBK-EUC|RKSJ|ETen|UHC|B5pc|EUC/iu.test(encoding);
            const twoByte = !variableLengthCMap && (!encoding || /Identity|UCS|UTF16|Uni|H$|V$/u.test(encoding));
            const descendants = font.lookupMaybe(name('DescendantFonts'), PDFArray);
            const cidFont = descendants?.size() ? descendants.lookupMaybe(0, PDFDict) : undefined;
            const defaultWidth = cidFont?.lookupMaybe(name('DW'), PDFNumber)?.asNumber() ?? 1000;
            const widths = new Map<number, number>();
            const wArray = cidFont?.lookupMaybe(name('W'), PDFArray);
            if (wArray) {
                let index = 0;
                while (index + 1 < wArray.size()) {
                    const startCode = wArray.lookup(index);
                    const next = wArray.lookup(index + 1);
                    if (!(startCode instanceof PDFNumber)) {index += 1; continue;}
                    if (next instanceof PDFArray) {
                        for (let offset = 0; offset < next.size(); offset += 1) {
                            const width = next.lookup(offset);
                            if (width instanceof PDFNumber) widths.set(startCode.asNumber() + offset, width.asNumber());
                        }
                        index += 2;
                    } else if (next instanceof PDFNumber && index + 2 < wArray.size()) {
                        const width = wArray.lookup(index + 2);
                        if (width instanceof PDFNumber) {
                            const lo = startCode.asNumber(), hi = Math.min(next.asNumber(), lo + 65_535);
                            for (let code = lo; code <= hi; code += 1) widths.set(code, width.asNumber());
                        }
                        index += 3;
                    } else {
                        index += 2;
                    }
                }
            }
            metrics.set(key.decodeText(), {twoByte, defaultWidth, ...(widths.size ? {widths} : {})});
        } else {
            const descriptor = font.lookupMaybe(name('FontDescriptor'), PDFDict);
            const baseFont = font.lookupMaybe(name('BaseFont'), PDFName)?.decodeText() ?? '';
            const stdFallback = standard14Fallback(baseFont);
            const defaultWidth = descriptor?.lookupMaybe(name('MissingWidth'), PDFNumber)?.asNumber() ?? stdFallback.defaultWidth;
            const firstChar = font.lookupMaybe(name('FirstChar'), PDFNumber)?.asNumber();
            const widthsArray = font.lookupMaybe(name('Widths'), PDFArray);
            const widths = new Map<number, number>();
            if (firstChar !== undefined && widthsArray) {
                for (let offset = 0; offset < widthsArray.size(); offset += 1) {
                    const width = widthsArray.lookup(offset);
                    if (width instanceof PDFNumber) widths.set(firstChar + offset, width.asNumber());
                }
            }
            const fontMatrix = subtype === name('Type3') ? readNumberArray(font.lookup(name('FontMatrix')), 6) : undefined;
            const unitScale = fontMatrix && Math.abs(fontMatrix[0]) > 0 ? Math.abs(fontMatrix[0]) : undefined;
            const resolvedWidths = widths.size ? widths : stdFallback.widths;
            metrics.set(key.decodeText(), {
                twoByte: false,
                defaultWidth,
                ...(unitScale !== undefined ? {unitScale} : {}),
                ...(resolvedWidths ? {widths: resolvedWidths} : {}),
            });
        }
    }
    return metrics;
}

/** 计算从原始 PDF 用户空间映射到 PdfDocumentPage 块坐标（自顶向下）的仿射矩阵。 */
export function buildRawToPageMatrix(box: PdfBoundingBox, pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>): PdfMat6 {
    const rawWidth = box.right - box.left;
    const rawHeight = box.top - box.bottom;
    // canonical（含 pageData.rotation）下块坐标位于未旋转内容框；sourceRotation 下块坐标位于已旋转展示框。
    const displayRotation = pageData.rotation ? 0 : (pageData.sourceRotation ?? 0);
    if (displayRotation === 90) {
        return [0, 1, 1, 0, -box.bottom, -box.left];
    }
    if (displayRotation === 180) {
        return [-1, 0, 0, 1, box.right, -box.bottom];
    }
    if (displayRotation === 270) {
        return [0, -1, -1, 0, box.top, box.right];
    }
    void rawWidth;
    void rawHeight;
    return [1, 0, 0, -1, -box.left, box.top];
}

/** 将阅读计划中展示空间的矩形反算回原始 PDF 用户空间的 BBox。 */
function displayRectToRawBBox(
    box: PdfBoundingBox,
    pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
    rect: {x: number; y: number; width: number; height: number},
): PdfBoundingBox {
    const displayRotation = pageData.rotation ? 0 : (pageData.sourceRotation ?? 0);
    const x0 = rect.x, y0 = rect.y, x1 = rect.x + rect.width, y1 = rect.y + rect.height;
    if (displayRotation === 90) {
        return {left: box.left + y0, right: box.left + y1, bottom: box.bottom + x0, top: box.bottom + x1};
    }
    if (displayRotation === 180) {
        return {left: box.right - x1, right: box.right - x0, bottom: box.bottom + y0, top: box.bottom + y1};
    }
    if (displayRotation === 270) {
        return {left: box.right - y1, right: box.right - y0, bottom: box.top - x1, top: box.top - x0};
    }
    return {left: box.left + x0, right: box.left + x1, bottom: box.top - y1, top: box.top - y0};
}

export function drawFormXObject(
    target: PDFPage,
    formRef: PDFRef,
    box: PdfBoundingBox,
    pageData: Pick<PdfDocumentPage, 'width' | 'height' | 'rotation' | 'sourceRotation'>,
    offsetX = 0,
): void {
    const rawWidth = Math.max(1e-6, box.right - box.left);
    const rawHeight = Math.max(1e-6, box.top - box.bottom);
    const rotation = pageData.rotation ?? pageData.sourceRotation ?? 0;
    const quarterTurn = rotation === 90 || rotation === 270;
    const targetWidth = quarterTurn ? pageData.height : pageData.width;
    const targetHeight = quarterTurn ? pageData.width : pageData.height;
    const scaleX = targetWidth / rawWidth;
    const scaleY = targetHeight / rawHeight;
    let matrix: PdfMat6;
    if (rotation === 90) {
        matrix = [0, -scaleX, scaleY, 0, offsetX, pageData.height];
    } else if (rotation === 180) {
        matrix = [-scaleX, 0, 0, -scaleY, offsetX + pageData.width, pageData.height];
    } else if (rotation === 270) {
        matrix = [0, scaleX, -scaleY, 0, offsetX + pageData.width, 0];
    } else {
        matrix = [scaleX, 0, 0, scaleY, offsetX, 0];
    }
    const formName = target.node.newXObject('FluentReadSrc', formRef);
    target.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...matrix),
        drawObject(formName),
        popGraphicsState(),
    );
}

export function drawCroppedRegionXObject(
    target: PDFPage,
    formRef: PDFRef,
    region: {width: number; height: number},
    dest: {x: number; y: number; width: number; height: number},
    pageHeight: number,
    rotation: 0 | 90 | 180 | 270 = 0,
): void {
    const rawWidth = Math.max(1e-6, region.width);
    const rawHeight = Math.max(1e-6, region.height);
    const pdfBottom = pageHeight - dest.y - dest.height;
    let matrix: PdfMat6;
    if (rotation === 90) {
        matrix = [0, -dest.height / rawWidth, dest.width / rawHeight, 0, dest.x, pdfBottom + dest.height];
    } else if (rotation === 180) {
        matrix = [-dest.width / rawWidth, 0, 0, -dest.height / rawHeight, dest.x + dest.width, pdfBottom + dest.height];
    } else if (rotation === 270) {
        matrix = [0, dest.height / rawWidth, -dest.width / rawHeight, 0, dest.x + dest.width, pdfBottom];
    } else {
        matrix = [dest.width / rawWidth, 0, 0, dest.height / rawHeight, dest.x, pdfBottom];
    }
    const regionName = target.node.newXObject('FluentReadRegion', formRef);
    target.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...matrix),
        drawObject(regionName),
        popGraphicsState(),
    );
}

function hasReferencedFormXObject(
    statements: readonly PdfContentStatement[],
    resources: PDFDict | undefined,
): boolean {
    const xObjects = resources?.lookupMaybe(name('XObject'), PDFDict);
    if (!xObjects) return false;
    for (const statement of statements) {
        if (statement.op !== 'Do') continue;
        const target = statement.operands[0];
        if (!target || target.kind !== 'name') continue;
        const raw = xObjects.lookupMaybe(name(target.text), PDFStream);
        if (raw && raw.dict.lookupMaybe(name('Subtype'), PDFName) === name('Form')) return true;
    }
    return false;
}

export function createPdfSourceEmbedder(
    sourcePdf: PDFDocument,
    outputPdf: PDFDocument,
    options: PdfSourceEmbedderOptions = {},
) {
    const copier = PDFObjectCopier.for(sourcePdf.context, outputPdf.context);
    const sourcePages = sourcePdf.getPages();
    const originalCache = new Map<number, EmbeddedSourceForm | null>();
    const fontMetricsCache = new WeakMap<PDFDict, ReadonlyMap<string, PdfContentFontMetrics>>();
    const colorSpaceCache = new WeakMap<PDFDict, ReadonlyMap<string, PdfColorSpaceKind>>();
    const decodedPageCache = new Map<number, {bytes: Uint8Array; statements?: PdfContentStatement[] | null} | null>();

    const getSourcePageEntry = (pageNumber: number) => {
        const page = sourcePages[pageNumber - 1];
        const rawContents = page?.node.Contents();
        if (!page || !rawContents) return undefined;
        // 直接读取原始 Contents 而不调用 normalizedEntries()，避免 pdf-lib 注入额外 q/Q 包装流导致单流零解压复用失效。
        let streams: PDFStream[];
        if (rawContents instanceof PDFStream) {
            streams = [rawContents];
        } else {
            streams = [];
            for (let idx = 0; idx < rawContents.size(); idx += 1) {
                const stream = rawContents.lookup(idx);
                if (stream instanceof PDFStream) streams.push(stream);
            }
        }
        if (!streams.length) return undefined;
        const resourcesValue = page.node.getInheritableAttribute(name('Resources'));
        const resources = resourcesValue ? sourcePdf.context.lookupMaybe(resourcesValue, PDFDict) : undefined;
        const group = page.node.get(name('Group'));
        return {page, streams, resources, group, box: effectivePageBoundingBox(page)};
    };

    const getDecodedPageBytes = (pageNumber: number, streams: readonly PDFStream[]) => {
        if (decodedPageCache.has(pageNumber)) return decodedPageCache.get(pageNumber)!;
        const bytes = decodePageContents(streams);
        if (!bytes) {
            decodedPageCache.set(pageNumber, null);
            return null;
        }
        const entry: {bytes: Uint8Array; statements?: PdfContentStatement[] | null} = {bytes};
        decodedPageCache.set(pageNumber, entry);
        return entry;
    };

    const getDecodedPageContent = (pageNumber: number, streams: readonly PDFStream[]) => {
        const entry = getDecodedPageBytes(pageNumber, streams);
        if (!entry) return null;
        if (entry.statements === undefined) {
            entry.statements = tokenizePdfContentStream(entry.bytes);
        }
        return entry;
    };

    const copyPageResources = (sourceResources: PDFDict | undefined): PDFDict =>
        sourceResources ? copier.copy(sourceResources) : outputPdf.context.obj({});

    const getFontMetrics = (resources: PDFDict | undefined): ReadonlyMap<string, PdfContentFontMetrics> => {
        if (!resources) return new Map();
        let cached = fontMetricsCache.get(resources);
        if (!cached) {
            cached = extractFontMetricsFromResources(sourcePdf, resources);
            fontMetricsCache.set(resources, cached);
        }
        return cached;
    };

    const getColorSpaceKinds = (resources: PDFDict | undefined): ReadonlyMap<string, PdfColorSpaceKind> => {
        if (!resources) return new Map();
        let cached = colorSpaceCache.get(resources);
        if (!cached) {
            cached = extractColorSpaceKinds(sourcePdf, resources);
            colorSpaceCache.set(resources, cached);
        }
        return cached;
    };

    const buildFormResolver = (
        resources: PDFDict | undefined,
    ): ((formName: string) => PdfContentFormInfo | null) | undefined => {
        const xObjects = resources?.lookupMaybe(name('XObject'), PDFDict);
        if (!xObjects) return undefined;
        return (formName: string) => {
            const raw = xObjects.lookupMaybe(name(formName), PDFStream);
            if (!raw || raw.dict.lookupMaybe(name('Subtype'), PDFName) !== name('Form')) return null;
            const bytes = decodeStreamBytes(raw);
            if (!bytes) return null;
            // PDF 规范 §8.10.2：未显式声明 /Resources 的 Form XObject 继承父级页面资源字典。
            const formResources = raw.dict.lookupMaybe(name('Resources'), PDFDict) ?? resources;
            const matrixArr = readNumberArray(raw.dict.lookup(name('Matrix')), 6);
            const bboxArr = readNumberArray(raw.dict.lookup(name('BBox')), 4);
            return {
                bytes,
                matrix: (matrixArr ?? IDENTITY) as PdfMat6,
                ...(bboxArr ? {bbox: bboxArr as unknown as readonly [number, number, number, number]} : {}),
                fontMetrics: getFontMetrics(formResources),
                colorSpaceKinds: getColorSpaceKinds(formResources),
                resolveForm: buildFormResolver(formResources),
            };
        };
    };

    const buildFormHeaderDict = (
        box: PdfBoundingBox,
        resources: PDFDict,
        group: ReturnType<PDFDict['get']>,
    ) => ({
        Type: 'XObject',
        Subtype: 'Form',
        FormType: 1,
        BBox: [box.left, box.bottom, box.right, box.top],
        Matrix: [1, 0, 0, 1, -box.left, -box.bottom],
        Resources: resources,
        ...(group ? {Group: copier.copy(group)} : {}),
    });

    const buildStripOptions = (
        resources: PDFDict | undefined,
        pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
        box: PdfBoundingBox,
        decoded: {bytes: Uint8Array; statements: PdfContentStatement[]},
        mode: 'erase-inside' | 'keep-inside',
        targetRects: readonly PdfStripRect[],
        preservedRects?: readonly PdfStripRect[],
    ) => ({
        mode,
        targetRects,
        ...(preservedRects !== undefined ? {preservedRects} : {}),
        toPageMatrix: buildRawToPageMatrix(box, pageData),
        fontMetrics: getFontMetrics(resources),
        colorSpaceKinds: getColorSpaceKinds(resources),
        pretokenizedStatements: decoded.statements,
        pruneUnusedFonts: true,
    });

    const precomputedFor = (result: StripPdfContentResult) =>
        result.usedResources && result.deadTfStripped
            ? {usedResources: result.usedResources, deadTfStripped: true as const}
            : undefined;

    const stripPageContentAsync = async (
        decoded: {bytes: Uint8Array; statements: PdfContentStatement[]},
        resources: PDFDict | undefined,
        pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
        box: PdfBoundingBox,
        mode: 'erase-inside' | 'keep-inside',
        targetRects: readonly PdfStripRect[],
        preservedRects: readonly PdfStripRect[] | undefined,
        signal: AbortSignal | undefined,
    ): Promise<StripPdfContentResult> => {
        if (signal?.aborted) {
            throw new DOMException('PDF 内容流剔除已取消', 'AbortError');
        }
        const baseOptions = buildStripOptions(resources, pageData, box, decoded, mode, targetRects, preservedRects);
        // 仅在无 Form XObject 引用（不依赖父级资源 resolveForm）时卸载到 Worker 池；切片移交以保护解码缓存。
        if (options.workerPool && !hasReferencedFormXObject(decoded.statements, resources)) {
            try {
                return await options.workerPool.runStrip(
                    {bytes: decoded.bytes.slice(), transferBytes: true, options: baseOptions},
                    signal,
                );
            } catch (error) {
                if (signal?.aborted) throw error;
            }
        }
        return stripPdfContentText(decoded.bytes, {
            ...baseOptions,
            resolveForm: buildFormResolver(resources),
        });
    };

    const embedder = {
        embedOriginalPage(pageNumber: number): EmbeddedSourceForm | undefined {
            if (originalCache.has(pageNumber)) return originalCache.get(pageNumber) ?? undefined;
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) {originalCache.set(pageNumber, null); return undefined;}
            const {streams, resources, group, box} = entry;
            const copiedResources = copyPageResources(resources);
            const single = streams.length === 1 ? streams[0] : undefined;
            const filter = single instanceof PDFRawStream ? single.dict.get(name('Filter')) : undefined;
            let formRef: PDFRef;
            if (single instanceof PDFRawStream && filter) {
                const formDict = outputPdf.context.obj(buildFormHeaderDict(box, copiedResources, group));
                formDict.set(name('Filter'), copier.copy(filter));
                const parms = single.dict.get(name('DecodeParms'));
                if (parms) formDict.set(name('DecodeParms'), copier.copy(parms));
                formRef = outputPdf.context.register(PDFRawStream.of(formDict, single.contents));
            } else {
                const decoded = decodePageContents(streams);
                if (!decoded) {originalCache.set(pageNumber, null); return undefined;}
                formRef = outputPdf.context.register(outputPdf.context.flateStream(
                    decoded,
                    buildFormHeaderDict(box, copiedResources, group),
                ));
            }
            const embedded: EmbeddedSourceForm = {ref: formRef, box};
            originalCache.set(pageNumber, embedded);
            return embedded;
        },

        /** 仅在内存中完成内容流剔除与颜色提取，不向 outputPdf 注册对象，防止后续端口失败时留下孤儿流。 */
        prepareStrippedPage(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            eraseRects: readonly PdfStripRect[],
            preservedRects: readonly PdfStripRect[],
        ): PreparedStrippedPage | undefined {
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) return undefined;
            const {streams, resources, group, box} = entry;
            const decoded = getDecodedPageContent(pageNumber, streams);
            if (!decoded || !decoded.statements) return {ok: false, pageNumber, box};
            const result = stripPdfContentText(decoded.bytes, {
                ...buildStripOptions(resources, pageData, box, {bytes: decoded.bytes, statements: decoded.statements}, 'erase-inside', eraseRects, preservedRects),
                resolveForm: buildFormResolver(resources),
            });
            if (!result.ok) return {ok: false, pageNumber, box};
            return {ok: true, pageNumber, box, result, resources, group};
        },

        /** 异步版本：无 Form XObject 引用时通过注入的 Worker 池卸载流剔除，否则在主线程执行 resolveForm。 */
        async prepareStrippedPageAsync(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            eraseRects: readonly PdfStripRect[],
            preservedRects: readonly PdfStripRect[],
            signal?: AbortSignal,
        ): Promise<PreparedStrippedPage | undefined> {
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) return undefined;
            const {streams, resources, group, box} = entry;
            const decoded = getDecodedPageContent(pageNumber, streams);
            if (!decoded || !decoded.statements) return {ok: false, pageNumber, box};
            const result = await stripPageContentAsync(
                {bytes: decoded.bytes, statements: decoded.statements},
                resources,
                pageData,
                box,
                'erase-inside',
                eraseRects,
                preservedRects,
                signal,
            );
            if (!result.ok) return {ok: false, pageNumber, box};
            return {ok: true, pageNumber, box, result, resources, group};
        },

        commitStrippedPage(prepared: PreparedStrippedPage): StrippedSourceForm {
            if (!prepared.ok || !prepared.result) return {ok: false, box: prepared.box};
            // 无任何文本算子被剔除时直接复用原页 Form XObject（例如纯扫描版 PDF），避免写出第二份内容流。
            if (prepared.result.strippedCount === 0 && prepared.result.modifiedForms.size === 0) {
                const original = embedder.embedOriginalPage(prepared.pageNumber)!;
                return {ok: true, ref: original.ref, box: prepared.box, result: prepared.result};
            }
            // 按存活内容流裁剪源资源字典（剔除已无绘制算子的死字体），同时通过共享 copier 复用双语模式已复制对象。
            const pruned = prunePdfResourcesForStream(
                sourcePdf,
                outputPdf,
                copier,
                prepared.resources,
                prepared.result.bytes,
                prepared.result.modifiedForms,
                undefined,
                precomputedFor(prepared.result),
            );
            const formRef = outputPdf.context.register(outputPdf.context.flateStream(
                pruned.bytes,
                buildFormHeaderDict(prepared.box, pruned.resources, prepared.group),
            ));
            return {ok: true, ref: formRef, box: prepared.box, result: prepared.result};
        },

        embedStrippedPage(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            eraseRects: readonly PdfStripRect[],
            preservedRects: readonly PdfStripRect[],
        ): StrippedSourceForm | undefined {
            const prepared = embedder.prepareStrippedPage(pageNumber, pageData, eraseRects, preservedRects);
            return prepared ? embedder.commitStrippedPage(prepared) : undefined;
        },

        /** 单次词法扫描与图形状态推演批量准备多个裁切区域（支持跨页拆分区域 validateOnly 零分配预检）。 */
        prepareCroppedRegionsBatch(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            requests: readonly CroppedRegionBatchRequest[],
        ): PreparedCroppedRegion[] {
            if (!requests.length) return [];
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) return requests.map(() => ({ok: false, pageNumber, width: 0, height: 0}));
            const {streams, resources, group, box} = entry;
            const decoded = getDecodedPageBytes(pageNumber, streams);
            if (!decoded) return requests.map(() => ({ok: false, pageNumber, width: 0, height: 0}));

            const results: PreparedCroppedRegion[] = requests.map(() => ({ok: false, pageNumber, width: 0, height: 0}));
            const activeIndices: number[] = [];
            const batchReqs: PdfStripRegionRequest[] = [];
            const geometry: Array<{rawCrop: PdfBoundingBox; width: number; height: number}> = [];
            for (let i = 0; i < requests.length; i += 1) {
                const req = requests[i];
                const rawCrop = displayRectToRawBBox(box, pageData, req.sourceRect);
                const width = rawCrop.right - rawCrop.left;
                const height = rawCrop.top - rawCrop.bottom;
                if (!(width > 0) || !(height > 0)) continue;
                activeIndices.push(i);
                geometry.push({rawCrop, width, height});
                batchReqs.push({
                    mode: 'keep-inside',
                    targetRects: [req.sourceRect],
                    pruneUnusedFonts: true,
                    ...(req.validateOnly ? {validateOnly: true} : {}),
                });
            }
            if (!batchReqs.length) return results;

            const batch = stripPdfContentStreamBatch(decoded.bytes, batchReqs, {
                toPageMatrix: buildRawToPageMatrix(box, pageData),
                fontMetrics: getFontMetrics(resources),
                colorSpaceKinds: getColorSpaceKinds(resources),
                resolveForm: buildFormResolver(resources),
                pruneUnusedFonts: true,
            });
            for (let i = 0; i < activeIndices.length; i += 1) {
                const item = batch.results[i];
                if (!item.ok) continue;
                const {rawCrop, width, height} = geometry[i];
                results[activeIndices[i]] = {
                    ok: true,
                    pageNumber,
                    rawCrop,
                    width,
                    height,
                    result: {
                        ok: true,
                        bytes: item.contentBytes,
                        strippedCount: item.strippedCount,
                        strippedBlockIndexes: item.strippedBlockIndexes,
                        blockColors: item.blockColors,
                        modifiedForms: item.modifiedForms,
                        ...(item.usedResources ? {usedResources: item.usedResources} : {}),
                        ...(item.deadTfStripped ? {deadTfStripped: true} : {}),
                    },
                    resources,
                    group,
                };
            }
            return results;
        },

        /** 仅在内存中验证并构建裁切后的区域流，不向 outputPdf 注册任何对象，防止回退时留下孤儿流。 */
        prepareCroppedRegion(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            sourceRect: {x: number; y: number; width: number; height: number},
        ): PreparedCroppedRegion {
            return embedder.prepareCroppedRegionsBatch(pageNumber, pageData, [{sourceRect}])[0];
        },

        /** 异步版本：无 Form XObject 引用时通过注入的 Worker 池卸载区域裁切，否则在主线程执行 resolveForm。 */
        async prepareCroppedRegionAsync(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            sourceRect: {x: number; y: number; width: number; height: number},
            signal?: AbortSignal,
        ): Promise<PreparedCroppedRegion> {
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) return {ok: false, pageNumber, width: 0, height: 0};
            const {streams, resources, group, box} = entry;
            const rawCrop = displayRectToRawBBox(box, pageData, sourceRect);
            const width = rawCrop.right - rawCrop.left;
            const height = rawCrop.top - rawCrop.bottom;
            if (!(width > 0) || !(height > 0)) return {ok: false, pageNumber, width: 0, height: 0};
            const decoded = getDecodedPageContent(pageNumber, streams);
            if (!decoded || !decoded.statements) return {ok: false, pageNumber, width: 0, height: 0};
            const result = await stripPageContentAsync(
                {bytes: decoded.bytes, statements: decoded.statements},
                resources,
                pageData,
                box,
                'keep-inside',
                [sourceRect],
                undefined,
                signal,
            );
            if (!result.ok) return {ok: false, pageNumber, width: 0, height: 0};
            return {ok: true, pageNumber, rawCrop, width, height, result, resources, group};
        },

        commitCroppedRegion(prepared: PreparedCroppedRegion): CroppedRegionForm {
            if (!prepared.ok || !prepared.rawCrop || !prepared.result) {
                return {ok: false, width: 0, height: 0};
            }
            const pruned = prunePdfResourcesForStream(
                sourcePdf,
                outputPdf,
                copier,
                prepared.resources,
                prepared.result.bytes,
                prepared.result.modifiedForms,
                undefined,
                precomputedFor(prepared.result),
            );
            const formRef = outputPdf.context.register(outputPdf.context.flateStream(
                pruned.bytes,
                buildFormHeaderDict(prepared.rawCrop, pruned.resources, prepared.group),
            ));
            return {ok: true, ref: formRef, width: prepared.width, height: prepared.height};
        },

        embedCroppedRegion(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            sourceRect: {x: number; y: number; width: number; height: number},
        ): CroppedRegionForm {
            return embedder.commitCroppedRegion(embedder.prepareCroppedRegion(pageNumber, pageData, sourceRect));
        },

        releasePageDecodeCache(pageNumber?: number): void {
            if (pageNumber === undefined) decodedPageCache.clear();
            else decodedPageCache.delete(pageNumber);
        },
    };
    return embedder;
}
