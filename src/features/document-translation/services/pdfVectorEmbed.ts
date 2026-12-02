/**
 * @file src/features/document-translation/services/pdfVectorEmbed.ts
 * 文件职责：为 PDF 导出提供零冗余的源页 Form XObject 嵌入、字体字宽解析、内容流文本剔除及阅读重排矢量区域裁切。
 * 主要内容：使用单一共享 PDFObjectCopier 仅复制页面 /Resources，避免 pdf-lib embedPages 遗留重复 Contents、注释与缩略图孤儿对象；单流已压缩原页直接零解压复用，改写译页与裁切图表与原页共享同一份资源字典以消除字体和图片重复体积。
 * 模块边界：仅操作 pdf-lib 内存对象与纯算法模块 pdfContentStrip，不访问 DOM、Canvas、PDF.js 或网络。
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
    stripPdfContentText,
    type PdfContentFontMetrics,
    type PdfContentFormInfo,
    type PdfMat6,
    type PdfStripRect,
    type PdfStrippedFormPatch,
    type StripPdfContentResult,
} from '../core/pdfContentStrip';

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

export interface CroppedRegionForm {
    ok: boolean;
    ref?: PDFRef;
    width: number;
    height: number;
}

const name = (key: string) => PDFName.of(key);
const IDENTITY: PdfMat6 = [1, 0, 0, 1, 0, 0];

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
            const twoByte = !encoding || /Identity|UCS|UTF16|Uni|H$|V$/u.test(encoding);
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
            const defaultWidth = descriptor?.lookupMaybe(name('MissingWidth'), PDFNumber)?.asNumber() ?? 500;
            const firstChar = font.lookupMaybe(name('FirstChar'), PDFNumber)?.asNumber();
            const widthsArray = font.lookupMaybe(name('Widths'), PDFArray);
            const widths = new Map<number, number>();
            if (firstChar !== undefined && widthsArray) {
                for (let offset = 0; offset < widthsArray.size(); offset += 1) {
                    const width = widthsArray.lookup(offset);
                    if (width instanceof PDFNumber) widths.set(firstChar + offset, width.asNumber());
                }
            }
            metrics.set(key.decodeText(), {twoByte: false, defaultWidth, ...(widths.size ? {widths} : {})});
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
    // 0 度：vx = px - left, vy = top - py（rawWidth/rawHeight 用于文档化尺寸一致性）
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
    const name = target.node.newXObject('FluentReadSrc', formRef);
    target.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...matrix),
        drawObject(name),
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
    const name = target.node.newXObject('FluentReadRegion', formRef);
    target.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...matrix),
        drawObject(name),
        popGraphicsState(),
    );
}

export function createPdfSourceEmbedder(sourcePdf: PDFDocument, outputPdf: PDFDocument) {
    const copier = PDFObjectCopier.for(sourcePdf.context, outputPdf.context);
    const sourcePages = sourcePdf.getPages();
    const originalCache = new Map<number, EmbeddedSourceForm | null>();
    const copiedResourcesCache = new Map<number, PDFDict>();
    const fontMetricsCache = new WeakMap<PDFDict, ReadonlyMap<string, PdfContentFontMetrics>>();

    const getSourcePageEntry = (pageNumber: number) => {
        const page = sourcePages[pageNumber - 1];
        const rawContents = page?.node.Contents();
        if (!page || !rawContents) return undefined;
        // 直接读取原始 Contents 而不调用 normalizedEntries()，避免 pdf-lib 注入额外 q/Q 包装流导致单流零解压复用失效。
        const streams: PDFStream[] = rawContents instanceof PDFStream
            ? [rawContents]
            : Array.from({length: rawContents.size()}, (_, idx) => rawContents.lookup(idx, PDFStream));
        if (!streams.length) return undefined;
        const resourcesValue = page.node.getInheritableAttribute(name('Resources'));
        const resources = resourcesValue ? sourcePdf.context.lookupMaybe(resourcesValue, PDFDict) : undefined;
        return {page, streams, resources, box: effectivePageBoundingBox(page)};
    };

    const getCopiedResources = (pageNumber: number, sourceResources: PDFDict | undefined): PDFDict => {
        let copied = copiedResourcesCache.get(pageNumber);
        if (!copied) {
            copied = sourceResources ? copier.copy(sourceResources) : outputPdf.context.obj({});
            copiedResourcesCache.set(pageNumber, copied);
        }
        return copied;
    };

    const getFontMetrics = (resources: PDFDict | undefined): ReadonlyMap<string, PdfContentFontMetrics> => {
        if (!resources) return new Map();
        let cached = fontMetricsCache.get(resources);
        if (!cached) {
            cached = extractFontMetricsFromResources(sourcePdf, resources);
            fontMetricsCache.set(resources, cached);
        }
        return cached;
    };

    const buildFormResolver = (resources: PDFDict | undefined): ((name: string) => PdfContentFormInfo | null) | undefined => {
        const xObjects = resources?.lookupMaybe(name('XObject'), PDFDict);
        if (!xObjects) return undefined;
        return (formName: string) => {
            const raw = xObjects.lookupMaybe(name(formName), PDFStream);
            if (!raw || raw.dict.lookupMaybe(name('Subtype'), PDFName) !== name('Form')) return null;
            const bytes = decodeStreamBytes(raw);
            if (!bytes) return null;
            const formResources = raw.dict.lookupMaybe(name('Resources'), PDFDict);
            const matrixArr = readNumberArray(raw.dict.lookup(name('Matrix')), 6);
            const bboxArr = readNumberArray(raw.dict.lookup(name('BBox')), 4);
            return {
                bytes,
                matrix: (matrixArr ?? IDENTITY) as PdfMat6,
                ...(bboxArr ? {bbox: bboxArr as unknown as readonly [number, number, number, number]} : {}),
                fontMetrics: getFontMetrics(formResources),
                resolveForm: buildFormResolver(formResources),
            };
        };
    };

    const cloneResourcesWithFormPatches = (
        baseCopiedResources: PDFDict,
        patches: ReadonlyMap<string, PdfStrippedFormPatch>,
    ): PDFDict => {
        if (!patches.size) return baseCopiedResources;
        const clonedResources = baseCopiedResources.clone(outputPdf.context);
        const clonedXObjects = clonedResources.lookup(name('XObject'), PDFDict).clone(outputPdf.context);
        for (const [formName, patch] of patches) {
            const key = name(formName);
            const original = clonedXObjects.lookup(key, PDFStream);
            const dict = original.dict.clone(outputPdf.context);
            dict.delete(name('Filter'));
            dict.delete(name('DecodeParms'));
            if (patch.nestedForms.size) {
                dict.set(name('Resources'), cloneResourcesWithFormPatches(dict.lookup(name('Resources'), PDFDict), patch.nestedForms));
            }
            const formRef = outputPdf.context.register(outputPdf.context.flateStream(patch.bytes, Object.fromEntries(dict.entries().map(([entryKey, value]) => [entryKey.decodeText(), value]))));
            clonedXObjects.set(key, formRef);
        }
        clonedResources.set(name('XObject'), clonedXObjects);
        return clonedResources;
    };

    return {
        embedOriginalPage(pageNumber: number): EmbeddedSourceForm | undefined {
            if (originalCache.has(pageNumber)) return originalCache.get(pageNumber) ?? undefined;
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) {originalCache.set(pageNumber, null); return undefined;}
            const {streams, resources, box} = entry;
            const copiedResources = getCopiedResources(pageNumber, resources);
            const single = streams.length === 1 ? streams[0] : undefined;
            const filter = single instanceof PDFRawStream ? single.dict.get(name('Filter')) : undefined;
            let formRef: PDFRef;
            if (single instanceof PDFRawStream && filter) {
                const formDict = outputPdf.context.obj({
                    Type: 'XObject',
                    Subtype: 'Form',
                    FormType: 1,
                    BBox: [box.left, box.bottom, box.right, box.top],
                    Matrix: [1, 0, 0, 1, -box.left, -box.bottom],
                    Resources: copiedResources,
                });
                formDict.set(name('Filter'), copier.copy(filter));
                const parms = single.dict.get(name('DecodeParms'));
                if (parms) formDict.set(name('DecodeParms'), copier.copy(parms));
                formRef = outputPdf.context.register(PDFRawStream.of(formDict, single.contents));
            } else {
                const decoded = decodePageContents(streams);
                if (!decoded) {originalCache.set(pageNumber, null); return undefined;}
                formRef = outputPdf.context.register(outputPdf.context.flateStream(decoded, {
                    Type: 'XObject',
                    Subtype: 'Form',
                    FormType: 1,
                    BBox: [box.left, box.bottom, box.right, box.top],
                    Matrix: [1, 0, 0, 1, -box.left, -box.bottom],
                    Resources: copiedResources,
                }));
            }
            const embedded: EmbeddedSourceForm = {ref: formRef, box};
            originalCache.set(pageNumber, embedded);
            return embedded;
        },

        embedStrippedPage(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            eraseRects: readonly PdfStripRect[],
            preservedRects: readonly PdfStripRect[],
        ): StrippedSourceForm | undefined {
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) return undefined;
            const {streams, resources, box} = entry;
            const decoded = decodePageContents(streams);
            if (!decoded) return {ok: false, box};
            const result = stripPdfContentText(decoded, {
                mode: 'erase-inside',
                targetRects: eraseRects,
                preservedRects,
                toPageMatrix: buildRawToPageMatrix(box, pageData),
                fontMetrics: getFontMetrics(resources),
                resolveForm: buildFormResolver(resources),
            });
            if (!result.ok) return {ok: false, box};
            // 无任何文本算子被剔除时直接复用已缓存的原页 Form XObject（例如扫描版 PDF），避免写出第二份内容流。
            if (result.strippedCount === 0 && result.modifiedForms.size === 0) {
                const original = this.embedOriginalPage(pageNumber)!;
                return {ok: true, ref: original.ref, box, result};
            }
            const copiedResources = getCopiedResources(pageNumber, resources);
            const strippedResources = cloneResourcesWithFormPatches(copiedResources, result.modifiedForms);
            const formRef = outputPdf.context.register(outputPdf.context.flateStream(result.bytes, {
                Type: 'XObject',
                Subtype: 'Form',
                FormType: 1,
                BBox: [box.left, box.bottom, box.right, box.top],
                Matrix: [1, 0, 0, 1, -box.left, -box.bottom],
                Resources: strippedResources,
            }));
            return {ok: true, ref: formRef, box, result};
        },

        embedCroppedRegion(
            pageNumber: number,
            pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
            sourceRect: {x: number; y: number; width: number; height: number},
        ): CroppedRegionForm {
            const entry = getSourcePageEntry(pageNumber);
            if (!entry) return {ok: false, width: 0, height: 0};
            const {streams, resources, box} = entry;
            const decoded = decodePageContents(streams);
            if (!decoded) return {ok: false, width: 0, height: 0};
            const result = stripPdfContentText(decoded, {
                mode: 'keep-inside',
                targetRects: [sourceRect],
                toPageMatrix: buildRawToPageMatrix(box, pageData),
                fontMetrics: getFontMetrics(resources),
                resolveForm: buildFormResolver(resources),
            });
            if (!result.ok) return {ok: false, width: 0, height: 0};
            const rawCrop = displayRectToRawBBox(box, pageData, sourceRect);
            const width = rawCrop.right - rawCrop.left;
            const height = rawCrop.top - rawCrop.bottom;
            if (!(width > 0) || !(height > 0)) return {ok: false, width: 0, height: 0};
            const copiedResources = getCopiedResources(pageNumber, resources);
            const regionResources = cloneResourcesWithFormPatches(copiedResources, result.modifiedForms);
            const formRef = outputPdf.context.register(outputPdf.context.flateStream(result.bytes, {
                Type: 'XObject',
                Subtype: 'Form',
                FormType: 1,
                BBox: [rawCrop.left, rawCrop.bottom, rawCrop.right, rawCrop.top],
                Matrix: [1, 0, 0, 1, -rawCrop.left, -rawCrop.bottom],
                Resources: regionResources,
            }));
            return {ok: true, ref: formRef, width, height};
        },
    };
}
