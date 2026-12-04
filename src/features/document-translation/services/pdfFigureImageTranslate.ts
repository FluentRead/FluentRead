/**
 * @file src/features/document-translation/services/pdfFigureImageTranslate.ts
 * 文件职责：编排 PDF 内嵌光栅插图的批量与单图翻译工作流，管理请求代次、取消信号、阅读页优先调度、单图容错与实时结果提交。
 * 主要内容：提供 createPdfFigureImageWorkflow，串行处理每张插图的“高分辨率裁剪 → OCR/分组/翻译/原位重绘 → 回传译图结果”管线，避免并发占满 GPU/ONNX 推理队列；支持自动批量翻译与用户点击单图重译，文档切换、暂停或卸载时自动撤销迟到结果提交资格。
 * 模块边界：不直接访问 PDF.js、Canvas、DOM、配置 store 或翻译网络客户端；裁剪、识别重绘与文本翻译端口均由应用层显式注入。
 */

import type {ParsedDocument} from '../core/document';
import {
    collectPdfFigureImageTargets,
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

export interface PdfFigureImageWorkflowPorts {
    cropFigure: (input: PdfFigureCropInput) => Promise<PdfFigureCropResult>;
    recognizeAndRender: (input: PdfFigureRenderInput) => Promise<PdfFigureRenderResult>;
}

export interface PdfFigureProgress {
    completed: number;
    total: number;
    pageNumber: number;
    regionId: string;
}

export interface TranslatePdfFiguresOptions {
    sourceLanguage: string;
    targetLanguage: string;
    currentPage: number;
    existing?: Readonly<Record<string, PdfTranslatedFigureImage>>;
    translateTexts: (texts: readonly string[], signal?: AbortSignal) => Promise<readonly string[]>;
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
    translateTexts: (texts: readonly string[], signal?: AbortSignal) => Promise<readonly string[]>;
    signal?: AbortSignal;
    isCurrent: () => boolean;
    onFigureStart?: (target: PdfFigureImageTarget) => void;
    onFigureComplete?: (figure: PdfTranslatedFigureImage) => void;
    onFigureError?: (target: PdfFigureImageTarget, error: unknown) => void;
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
            translateTexts: (texts: readonly string[], signal?: AbortSignal) => Promise<readonly string[]>;
            signal: AbortSignal;
        },
    ): Promise<PdfTranslatedFigureImage> {
        if (document.binary?.kind !== 'pdf') {
            throw new Error('当前文档不是 PDF，无法翻译内嵌插图');
        }
        const page = document.binary.pages.find(entry => entry.pageNumber === target.pageNumber);
        if (!page) {
            throw new Error(`找不到 PDF 第 ${target.pageNumber} 页`);
        }
        const cropped = await ports.cropFigure({
            bytes: document.binary.bytes,
            pageNumber: page.pageNumber,
            pageWidth: page.width,
            pageHeight: page.height,
            rotation: page.rotation,
            rect: target.rect,
            signal: options.signal,
        });
        options.signal.throwIfAborted();
        const rendered = await ports.recognizeAndRender({
            image: cropped.image,
            width: cropped.width,
            height: cropped.height,
            sourceLanguage: options.sourceLanguage,
            targetLanguage: options.targetLanguage,
            translateTexts: options.translateTexts,
            signal: options.signal,
        });
        options.signal.throwIfAborted();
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
            const existing = options.existing ?? {};
            const pending = prioritizePdfFigureTargets(
                allTargets.filter(target => !existing[target.key]),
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
            try {
                for (let index = 0; index < pending.length; index += 1) {
                    if (!current()) break;
                    const target = pending[index];
                    options.onProgress?.({completed: index, total: pending.length, pageNumber: target.pageNumber, regionId: target.regionId});
                    options.onFigureStart?.(target);
                    try {
                        const figure = await runOne(document, target, {
                            sourceLanguage: options.sourceLanguage,
                            targetLanguage: options.targetLanguage,
                            translateTexts: options.translateTexts,
                            signal: controller.signal,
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

        cancel,
        dispose(): void {
            disposed = true;
            cancel();
        },
    };
}
