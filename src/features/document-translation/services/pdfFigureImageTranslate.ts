/**
 * @file src/features/document-translation/services/pdfFigureImageTranslate.ts
 * 文件职责：编排 PDF 内嵌光栅插图的批量与单图翻译工作流，管理请求代次、取消信号、阅读页优先调度、单图容错与实时结果提交。
 * 主要内容：提供 createPdfFigureImageWorkflow，串行处理每张插图的“高分辨率裁剪 → OCR/分组/翻译/原位重绘 → 回传译图结果”管线，避免并发占满 GPU/ONNX 推理队列；支持自动批量翻译与用户点击单图重译，文档切换、暂停或卸载时自动撤销迟到结果提交资格。
 * 模块边界：不直接访问 PDF.js、Canvas、DOM、配置 store 或翻译网络客户端；裁剪、识别重绘与文本翻译端口均由应用层显式注入。
 */

import type {ParsedDocument} from '../core/document';
import {
    applyFigureLineCorrection,
    buildPdfFigureCacheKey,
    type PdfFigureCacheStore,
} from '../core/pdfFigureCache';
import {
    collectPdfFigureImageTargets,
    extractFigureContextCaption,
    prioritizePdfFigureTargets,
    type PdfFigureImageTarget,
    type PdfTranslatedFigureImage,
    type PdfTranslatedFigureLine,
} from '../core/pdfFigureImages';
import type {Rectangle} from '../core/pdfLayoutGeometry';

export interface PdfFigureCropInput {
    bytes: Uint8Array;
    pageNumber: number;
    pageWidth: number;
    pageHeight: number;
    rotation?: 0 | 90 | 180 | 270;
    sourceRotation?: 90 | 180 | 270;
    rect: Rectangle;
    signal?: AbortSignal;
}

export interface PdfFigureCropResult {
    image: string;
    width: number;
    height: number;
}

export interface PdfFigureRenderInput {
    image: string;
    width: number;
    height: number;
    sourceLanguage: string;
    targetLanguage: string;
    translateTexts: (texts: readonly string[], signal?: AbortSignal) => Promise<readonly string[]>;
    signal?: AbortSignal;
}

export interface PdfFigureRenderResult {
    bytes: Uint8Array;
    format: 'png' | 'jpeg';
    width: number;
    height: number;
    lines: PdfTranslatedFigureLine[];
    unchanged?: boolean;
}

export interface PdfFigureRerenderInput {
    image: string;
    width: number;
    height: number;
    targetLanguage: string;
    lines: readonly PdfTranslatedFigureLine[];
    signal?: AbortSignal;
}

export interface PdfFigurePageCropInput {
    bytes: Uint8Array;
    pageNumber: number;
    pageWidth: number;
    pageHeight: number;
    rotation?: 0 | 90 | 180 | 270;
    sourceRotation?: 90 | 180 | 270;
    rects: readonly Rectangle[];
    signal?: AbortSignal;
}

export interface PdfFigureImageWorkflowPorts {
    cropFigure: (input: PdfFigureCropInput) => Promise<PdfFigureCropResult>;
    /** 可选同页批量裁剪端口：单次 pdf.getPage 渲染同页全部待翻译插图。 */
    cropPageFigures?: (input: PdfFigurePageCropInput) => Promise<PdfFigureCropResult[]>;
    recognizeAndRender: (input: PdfFigureRenderInput) => Promise<PdfFigureRenderResult>;
    rerenderLines?: (input: PdfFigureRerenderInput) => Promise<PdfFigureRenderResult>;
    cache?: PdfFigureCacheStore;
}

export interface PdfFigureProgress {
    completed: number;
    total: number;
    pageNumber: number;
    regionId: string;
}

export type PdfFigureTranslateTexts = (
    texts: readonly string[],
    signal?: AbortSignal,
    figureContext?: string,
) => Promise<readonly string[]>;

export interface TranslatePdfFiguresOptions {
    sourceLanguage: string;
    targetLanguage: string;
    serviceId?: string;
    modelId?: string;
    glossaryRevision?: string;
    useCache?: boolean;
    currentPage: number;
    pageNumbers?: ReadonlySet<number>;
    existing?: Readonly<Record<string, PdfTranslatedFigureImage>>;
    translateTexts: PdfFigureTranslateTexts;
    signal?: AbortSignal;
    isCurrent: () => boolean;
    onProgress?: (progress: PdfFigureProgress | null) => void;
    onFigureStart?: (target: PdfFigureImageTarget) => void;
    onFigureComplete?: (figure: PdfTranslatedFigureImage) => void;
    onFigureError?: (target: PdfFigureImageTarget, error: unknown) => void;
}

export interface TranslateSinglePdfFigureOptions {
    sourceLanguage: string;
    targetLanguage: string;
    serviceId?: string;
    modelId?: string;
    glossaryRevision?: string;
    useCache?: boolean;
    translateTexts: PdfFigureTranslateTexts;
    signal?: AbortSignal;
    isCurrent: () => boolean;
    onFigureStart?: (target: PdfFigureImageTarget) => void;
    onFigureComplete?: (figure: PdfTranslatedFigureImage) => void;
    onFigureError?: (target: PdfFigureImageTarget, error: unknown) => void;
}

export interface RerenderCorrectedPdfFigureInput {
    document: ParsedDocument;
    figure: PdfTranslatedFigureImage;
    lineIndex: number;
    nextText: string;
    sourceLanguage?: string;
    targetLanguage: string;
    serviceId?: string;
    modelId?: string;
    glossaryRevision?: string;
    signal?: AbortSignal;
    ports: {
        cropFigure: (input: PdfFigureCropInput) => Promise<PdfFigureCropResult>;
        rerenderLines: (input: PdfFigureRerenderInput) => Promise<PdfFigureRenderResult>;
        cache?: PdfFigureCacheStore;
    };
}

async function translateDeduplicatedFigureTexts(
    texts: readonly string[],
    translateTexts: PdfFigureTranslateTexts,
    signal?: AbortSignal,
    figureContext?: string,
): Promise<readonly string[]> {
    if (!texts.length) return [];
    const uniqueTexts: string[] = [];
    const indexByText = new Map<string, number>();
    const slots: number[] = [];
    for (const text of texts) {
        let uniqueIndex = indexByText.get(text);
        if (uniqueIndex === undefined) {
            uniqueIndex = uniqueTexts.length;
            indexByText.set(text, uniqueIndex);
            uniqueTexts.push(text);
        }
        slots.push(uniqueIndex);
    }
    const translated = figureContext !== undefined
        ? await translateTexts(uniqueTexts, signal, figureContext)
        : await translateTexts(uniqueTexts, signal);
    return slots.map((uniqueIndex, originalIndex) => translated[uniqueIndex] ?? texts[originalIndex]);
}

/** 原地校订插图单行译文并复用原始裁剪底图与重绘管线即时局部重绘，同时同步回写内容哈希缓存。 */
export async function rerenderCorrectedPdfFigure(
    input: RerenderCorrectedPdfFigureInput,
): Promise<PdfTranslatedFigureImage> {
    input.signal?.throwIfAborted();
    const corrected = applyFigureLineCorrection(input.figure, input.lineIndex, input.nextText);
    if (corrected === input.figure) return input.figure;
    if (input.document.binary?.kind !== 'pdf') {
        throw new Error('当前文档不是 PDF，无法重绘内嵌插图');
    }
    const page = input.document.binary.pages.find(entry => entry.pageNumber === input.figure.pageNumber);
    if (!page) {
        throw new Error(`找不到 PDF 第 ${input.figure.pageNumber} 页`);
    }
    const cropped = await input.ports.cropFigure({
        bytes: input.document.binary.bytes,
        pageNumber: page.pageNumber,
        pageWidth: page.width,
        pageHeight: page.height,
        rotation: page.rotation,
        ...(page.sourceRotation ? {sourceRotation: page.sourceRotation} : {}),
        rect: input.figure.rect,
        signal: input.signal,
    });
    input.signal?.throwIfAborted();
    const rendered = await input.ports.rerenderLines({
        image: cropped.image,
        width: cropped.width,
        height: cropped.height,
        targetLanguage: input.targetLanguage,
        lines: corrected.lines,
        signal: input.signal,
    });
    input.signal?.throwIfAborted();
    if (input.ports.cache) {
        const cacheKey = await buildPdfFigureCacheKey({
            imageData: cropped.image,
            sourceLanguage: input.sourceLanguage ?? 'auto',
            targetLanguage: input.targetLanguage,
            serviceId: input.serviceId,
            modelId: input.modelId,
            glossaryRevision: input.glossaryRevision,
        });
        try {
            await input.ports.cache.set(cacheKey, {
                bytes: rendered.bytes,
                format: rendered.format,
                width: rendered.width,
                height: rendered.height,
                lines: rendered.lines,
                ...(rendered.unchanged ? {unchanged: true} : {}),
                updatedAt: Date.now(),
            });
        } catch {
            // 缓存写入失败不影响用户已完成的局部重绘结果。
        }
    }
    return {
        key: input.figure.key,
        pageNumber: input.figure.pageNumber,
        regionId: input.figure.regionId,
        rect: {...input.figure.rect},
        bytes: rendered.bytes,
        format: rendered.format,
        width: rendered.width,
        height: rendered.height,
        lines: rendered.lines,
        ...(rendered.unchanged ? {unchanged: true} : {}),
    };
}

export function createPdfFigureImageWorkflow(ports: PdfFigureImageWorkflowPorts) {
    let generation = 0;
    let active: AbortController | null = null;
    const singleControllers = new Set<AbortController>();
    let disposed = false;

    function cancel(): void {
        generation += 1;
        active?.abort();
        active = null;
        for (const controller of singleControllers) controller.abort();
        singleControllers.clear();
    }

    async function runOne(
        document: ParsedDocument,
        target: PdfFigureImageTarget,
        options: {
            sourceLanguage: string;
            targetLanguage: string;
            serviceId?: string;
            modelId?: string;
            glossaryRevision?: string;
            useCache?: boolean;
            translateTexts: PdfFigureTranslateTexts;
            signal: AbortSignal;
            preCropped?: PdfFigureCropResult;
        },
    ): Promise<PdfTranslatedFigureImage> {
        if (document.binary?.kind !== 'pdf') {
            throw new Error('当前文档不是 PDF，无法翻译内嵌插图');
        }
        const page = document.binary.pages.find(entry => entry.pageNumber === target.pageNumber);
        if (!page) {
            throw new Error(`找不到 PDF 第 ${target.pageNumber} 页`);
        }
        const cropped = options.preCropped ?? await ports.cropFigure({
            bytes: document.binary.bytes,
            pageNumber: page.pageNumber,
            pageWidth: page.width,
            pageHeight: page.height,
            rotation: page.rotation,
            ...(page.sourceRotation ? {sourceRotation: page.sourceRotation} : {}),
            rect: target.rect,
            signal: options.signal,
        });
        options.signal.throwIfAborted();
        const cacheKey = ports.cache
            ? await buildPdfFigureCacheKey({
                imageData: cropped.image,
                sourceLanguage: options.sourceLanguage,
                targetLanguage: options.targetLanguage,
                serviceId: options.serviceId,
                modelId: options.modelId,
                glossaryRevision: options.glossaryRevision,
            })
            : null;
        if (ports.cache && cacheKey && options.useCache !== false) {
            try {
                const cached = await ports.cache.get(cacheKey);
                options.signal.throwIfAborted();
                if (cached) {
                    return {
                        key: target.key,
                        pageNumber: target.pageNumber,
                        regionId: target.regionId,
                        rect: {...target.rect},
                        bytes: cached.bytes,
                        format: cached.format,
                        width: cached.width,
                        height: cached.height,
                        lines: cached.lines,
                        ...(cached.unchanged ? {unchanged: true} : {}),
                    };
                }
            } catch (error) {
                if (options.signal.aborted) throw error;
            }
        }
        const figureContext = extractFigureContextCaption(page, target.rect);
        const rendered = await ports.recognizeAndRender({
            image: cropped.image,
            width: cropped.width,
            height: cropped.height,
            sourceLanguage: options.sourceLanguage,
            targetLanguage: options.targetLanguage,
            translateTexts: (texts, renderSignal) =>
                translateDeduplicatedFigureTexts(texts, options.translateTexts, renderSignal, figureContext),
            signal: options.signal,
        });
        options.signal.throwIfAborted();
        if (ports.cache && cacheKey) {
            try {
                await ports.cache.set(cacheKey, {
                    bytes: rendered.bytes,
                    format: rendered.format,
                    width: rendered.width,
                    height: rendered.height,
                    lines: rendered.lines,
                    ...(rendered.unchanged ? {unchanged: true} : {}),
                    updatedAt: Date.now(),
                });
            } catch {
                // 缓存写入异常不影响插图译图结果返回。
            }
        }
        return {
            key: target.key,
            pageNumber: target.pageNumber,
            regionId: target.regionId,
            rect: {...target.rect},
            bytes: rendered.bytes,
            format: rendered.format,
            width: rendered.width,
            height: rendered.height,
            lines: rendered.lines,
            ...(rendered.unchanged ? {unchanged: true} : {}),
        };
    }

    return {
        async translateAll(document: ParsedDocument, options: TranslatePdfFiguresOptions): Promise<PdfTranslatedFigureImage[]> {
            if (disposed || options.signal?.aborted || !options.isCurrent()) return [];
            const allTargets = collectPdfFigureImageTargets(document);
            const scopedTargets = options.pageNumbers
                ? allTargets.filter(target => options.pageNumbers!.has(target.pageNumber))
                : allTargets;
            const existing = options.existing ?? {};
            const pending = prioritizePdfFigureTargets(
                scopedTargets.filter(target => !existing[target.key]),
                options.currentPage,
            );
            if (!pending.length) return [];

            cancel();
            const controller = new AbortController();
            const request = generation;
            active = controller;
            const current = () => !disposed && request === generation && active === controller
                && !controller.signal.aborted && options.isCurrent();
            const forwardAbort = () => controller.abort(options.signal?.reason);
            options.signal?.addEventListener('abort', forwardAbort, {once: true});

            const completedFigures: PdfTranslatedFigureImage[] = [];
            const pageTargets = new Map<number, PdfFigureImageTarget[]>();
            if (ports.cropPageFigures && document.binary?.kind === 'pdf') {
                for (const target of pending) {
                    let group = pageTargets.get(target.pageNumber);
                    if (!group) {
                        group = [];
                        pageTargets.set(target.pageNumber, group);
                    }
                    group.push(target);
                }
            }
            const preCroppedByKey = new Map<string, PdfFigureCropResult>();

            const ensurePageBatchCropped = async (pageNumber: number): Promise<void> => {
                if (!ports.cropPageFigures || document.binary?.kind !== 'pdf') return;
                const group = pageTargets.get(pageNumber);
                if (!group || group.length < 2) return;
                pageTargets.delete(pageNumber);
                const page = document.binary.pages.find(entry => entry.pageNumber === pageNumber)!;
                try {
                    const results = await ports.cropPageFigures({
                        bytes: document.binary.bytes,
                        pageNumber: page.pageNumber,
                        pageWidth: page.width,
                        pageHeight: page.height,
                        rotation: page.rotation,
                        ...(page.sourceRotation ? {sourceRotation: page.sourceRotation} : {}),
                        rects: group.map(item => item.rect),
                        signal: controller.signal,
                    });
                    for (let idx = 0; idx < group.length; idx += 1) {
                        const result = results[idx];
                        if (result) preCroppedByKey.set(group[idx].key, result);
                    }
                } catch (error) {
                    if (controller.signal.aborted || !current()) throw error;
                    // 批量裁剪失败时自动回退单图裁剪，不影响后续单图容错。
                }
            };

            try {
                for (let index = 0; index < pending.length; index += 1) {
                    if (!current()) break;
                    const target = pending[index];
                    options.onProgress?.({completed: index, total: pending.length, pageNumber: target.pageNumber, regionId: target.regionId});
                    options.onFigureStart?.(target);
                    try {
                        await ensurePageBatchCropped(target.pageNumber);
                        if (!current()) break;
                        const preCropped = preCroppedByKey.get(target.key);
                        preCroppedByKey.delete(target.key);
                        const figure = await runOne(document, target, {
                            sourceLanguage: options.sourceLanguage,
                            targetLanguage: options.targetLanguage,
                            serviceId: options.serviceId,
                            modelId: options.modelId,
                            glossaryRevision: options.glossaryRevision,
                            useCache: options.useCache,
                            translateTexts: options.translateTexts,
                            signal: controller.signal,
                            preCropped,
                        });
                        if (!current()) break;
                        completedFigures.push(figure);
                        options.onFigureComplete?.(figure);
                    } catch (error) {
                        if (controller.signal.aborted || !current()) break;
                        options.onFigureError?.(target, error);
                    }
                    if (current()) {
                        options.onProgress?.({completed: index + 1, total: pending.length, pageNumber: target.pageNumber, regionId: target.regionId});
                    }
                }
            } finally {
                preCroppedByKey.clear();
                options.signal?.removeEventListener('abort', forwardAbort);
                if (active === controller) {
                    active = null;
                    options.onProgress?.(null);
                }
            }
            return completedFigures;
        },

        async translateSingle(
            document: ParsedDocument,
            target: PdfFigureImageTarget,
            options: TranslateSinglePdfFigureOptions,
        ): Promise<PdfTranslatedFigureImage | null> {
            if (disposed || options.signal?.aborted || !options.isCurrent()) return null;
            const controller = new AbortController();
            const request = generation;
            singleControllers.add(controller);
            const forwardAbort = () => controller.abort(options.signal?.reason);
            options.signal?.addEventListener('abort', forwardAbort, {once: true});
            const current = () => !disposed && request === generation && !controller.signal.aborted && options.isCurrent();
            options.onFigureStart?.(target);
            try {
                const figure = await runOne(document, target, {
                    sourceLanguage: options.sourceLanguage,
                    targetLanguage: options.targetLanguage,
                    serviceId: options.serviceId,
                    modelId: options.modelId,
                    glossaryRevision: options.glossaryRevision,
                    useCache: options.useCache,
                    translateTexts: options.translateTexts,
                    signal: controller.signal,
                });
                if (!current()) return null;
                options.onFigureComplete?.(figure);
                return figure;
            } catch (error) {
                if (!controller.signal.aborted && current()) {
                    options.onFigureError?.(target, error);
                }
                return null;
            } finally {
                options.signal?.removeEventListener('abort', forwardAbort);
                singleControllers.delete(controller);
            }
        },

        async rerenderCorrected(
            document: ParsedDocument,
            figure: PdfTranslatedFigureImage,
            lineIndex: number,
            nextText: string,
            options: {
                sourceLanguage?: string;
                targetLanguage: string;
                serviceId?: string;
                modelId?: string;
                glossaryRevision?: string;
                signal?: AbortSignal;
                isCurrent: () => boolean;
                onFigureComplete?: (updated: PdfTranslatedFigureImage) => void;
                onFigureError?: (error: unknown) => void;
            },
        ): Promise<PdfTranslatedFigureImage | null> {
            if (disposed || options.signal?.aborted || !options.isCurrent()) return null;
            if (!ports.rerenderLines) {
                const error = new Error('当前运行环境未配置插图局部重绘端口');
                options.onFigureError?.(error);
                return null;
            }
            const controller = new AbortController();
            const request = generation;
            singleControllers.add(controller);
            const forwardAbort = () => controller.abort(options.signal?.reason);
            options.signal?.addEventListener('abort', forwardAbort, {once: true});
            const current = () => !disposed && request === generation && !controller.signal.aborted && options.isCurrent();
            try {
                const updated = await rerenderCorrectedPdfFigure({
                    document,
                    figure,
                    lineIndex,
                    nextText,
                    sourceLanguage: options.sourceLanguage,
                    targetLanguage: options.targetLanguage,
                    serviceId: options.serviceId,
                    modelId: options.modelId,
                    glossaryRevision: options.glossaryRevision,
                    signal: controller.signal,
                    ports: {
                        cropFigure: ports.cropFigure,
                        rerenderLines: ports.rerenderLines,
                        cache: ports.cache,
                    },
                });
                if (!current()) return null;
                options.onFigureComplete?.(updated);
                return updated;
            } catch (error) {
                if (!controller.signal.aborted && current()) {
                    options.onFigureError?.(error);
                }
                return null;
            } finally {
                options.signal?.removeEventListener('abort', forwardAbort);
                singleControllers.delete(controller);
            }
        },

        cancel,
        dispose(): void {
            disposed = true;
            cancel();
        },
    };
}
