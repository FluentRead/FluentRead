/**
 * @file src/app/document-translation/runtime.ts
 * 字幕能力：通用提示词模型及含已启用 AI 成员的组合可消费相邻 cue；专用 MT 模型沿用原协议。
 * 文件职责：把通用翻译客户端、配置 store、图片翻译公开 OCR/背景修复契约与文档 feature 的纯服务连接起来，为页面提供可直接调用的分段翻译、扫描/混合 PDF 识别和文件下载适配器。
 * 主要内容：按固定服务和模型提供文档默认批量、可关闭的翻译流程，注入客户端原有单次超时和文档总预算，不改写全局 AI 多段开关；通过 image-translation 公开端口 recognizeDocumentImage 与异步 renderPdfPageBlob/canvasToImageBytes 临时 ObjectURL（在 finally 中即时释放）组装“非阻塞渲染页面 → 文档保真文字识别 → 换算坐标”的扫描与混合区域识别器，输出真实的 baseline、fontSize 与复核框；默认原版与重排导出优先启用矢量 PDF 管线，接入 rasterizePdfBlockPatch 单块缺字微图回退与基于 repairScannedDocumentRegion 的扫描页纹理背景修复（复用单张补丁画布与原位脏矩形写入），仅在实际触发时按需借用并释放 PDF.js 租约。
 * 模块边界：本文件是 app adapter，不解析源文件、不维护页面进度，也不直接引入 image-translation 内部 Worker 实现；业务算法归 document-translation 与 image-translation 各自 feature，网络请求归 translation client。
 */
import {asArrayBufferBytes} from '@/src/shared/function/arrayBufferBytes';
import {getTranslationTimeout, translateText, translateTextBatch} from '@/src/services/translation/client';
import {resolveConfiguredModel, services, servicesType} from '@/src/core/config/catalog';
import {buildGlossaryRevision} from '@/src/core/glossary';
import {
    createDocumentDownload as createDocumentDownloadWithAdapters,
    type CreateDocumentDownloadOptions,
} from '@/src/features/document-translation/services/binary';
import {
    resolvePdfExportRasterBudget,
    type PdfBackgroundRepairer,
    type PdfBackgroundRepairPatch,
    type PdfExportExtendedOptions,
} from '@/src/features/document-translation/services/pdf-export/pdfExportPresets';
import {normalizePdfRotation} from '@/src/features/document-translation/core/pdfCoordinates';
import {createDocumentSegmentTranslator} from '@/src/features/document-translation/services/translation';
import {
    acquirePdfDocument,
    canvasToImageBytes,
    rasterizePdfBlockPatch,
    rasterizePdfReadingPages,
    rasterizePdfTranslationPage,
    renderPdfFigureImage,
    renderPdfPageBlob,
    renderPdfReadingPages,
    renderPdfSourceCanvas,
    sampledBackgroundRgb,
    sampledForegroundRgb,
    samplePdfPageBlockColors,
} from '@/src/features/document-translation/ui/pdfPreview';
import {groupDiagramOcrLines} from '@/src/features/document-translation/core/pdfFigureImages';
import {createPdfFigureIndexedDbCache} from '@/src/features/document-translation/core/pdfFigureCache';
import type {PdfFigureImageWorkflowPorts} from '@/src/features/document-translation/services/pdfFigureImageTranslate';
import type {PdfOcrLine, PdfPageRecognition, PdfPageRecognitionInput, PdfRegionRecognition} from '@/src/features/document-translation/services/pdfOcr';
import {
    streamRecognizePdfDocument,
    type PdfOcrEngine,
    type PdfRegionOcrInput,
    type StreamRecognizePdfOptions,
} from '@/src/features/document-translation/services/pdfOcrPipeline';
import {config, configReady} from '@/src/services/config/store';
import {supportsNativeTranslationBatch} from '@/src/services/translation/capabilities';
import {hasCompositeTranslationAIContext} from '@/src/core/config/compositeTranslation';
import {isReadingMemoryEnabled, resolvePersonalCorrectionBatch} from '@/src/services/reading-memory/public';
import type {
    DocumentRenderMode,
    ParsedDocument,
} from '@/src/features/document-translation/core/document';

/** WXT 组合根：把运行时配置和翻译 API 注入纯文档业务服务。 */
export const translateDocumentSegments = createDocumentSegmentTranslator({
    getGlossaryOptions: () => ({
        glossaryIds: config.documentGlossaryIds,
        glossaryRevision: buildGlossaryRevision(config.glossaryLibraries, config.glossaryEnabled),
    }),
    waitUntilReady: () => configReady,
    getDefaultService: () => config.service,
    getDefaultModel: (service) => resolveConfiguredModel(config.model?.[service], config.customModel?.[service]),
    supportsSubtitleContext: (service, model) => servicesType.isUseAIContext(service, model)
        || hasCompositeTranslationAIContext(config, service),
    getRequestTimeout: (service, batch) => getTranslationTimeout(service, undefined, batch),
    supportsBatch: (service) => service === services.freeTranslation || supportsNativeTranslationBatch(service),
    supportsAIMultiSegment: (service, model) => servicesType.isUseAIContext(service, model),
    isPersonalCorrectionsEnabled: () => isReadingMemoryEnabled(config),
    lookupPersonalCorrections: async (queries, signal) => {
        const lookups = await resolvePersonalCorrectionBatch(queries, {signal});
        return lookups.map(item => item?.exact ? {translation: item.exact.translation} : undefined);
    },
    translateText,
    translateTextBatch,
});

/**
 * 文档页的失败重试预算：限流或暂时不可用时自动退避，单批请求与退避合计默认最多十分钟；服务的单次预算更长时保留该预算。
 * 作为可替换的组合根设置导出，测试可以把等待换成即时完成而不改变页面逻辑。
 */
export const documentRetryBackoff: {maxWaitMs: number; maxDurationMs: number; sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>} = {maxWaitMs: 600_000, maxDurationMs: 600_000};

/** 使用 image-translation 公开背景修补端口为扫描页构造紧凑局部修补贴片，保留纸张底纹与渐变。 */
export function createPdfBackgroundRepairer(ensureLease: () => void): PdfBackgroundRepairer {
    return async (input) => {
        if (typeof globalThis.document === 'undefined' || !input.blocks.length || normalizePdfRotation(input.rotation) !== 0) {
            return [];
        }
        input.signal?.throwIfAborted();
        ensureLease();
        const budget = resolvePdfExportRasterBudget(input.qualityPreset);
        const canvas = await renderPdfSourceCanvas(input.sourceBytes, input.pageNumber, input.width, input.signal, false, {
            maxScale: budget.maxScale,
            minScale: budget.minScale,
            targetWidth: budget.targetWidth,
            maxPixels: budget.maxPixels,
            willReadFrequently: true,
        });
        try {
            input.signal?.throwIfAborted();
            const context = canvas.getContext('2d', {willReadFrequently: true});
            if (!context || canvas.width <= 0 || canvas.height <= 0) return [];
            const {repairScannedDocumentRegion} = await import('@/src/features/image-translation/ocr');
            input.signal?.throwIfAborted();
            const scaleX = canvas.width / Math.max(1, input.width);
            const scaleY = canvas.height / Math.max(1, input.height);
            const patches: PdfBackgroundRepairPatch[] = [];
            let patchCanvas: HTMLCanvasElement | undefined;
            try {
                for (const block of input.blocks) {
                    input.signal?.throwIfAborted();
                    const bx = Math.max(0, Math.floor(block.x * scaleX));
                    const by = Math.max(0, Math.floor(block.y * scaleY));
                    const bw = Math.max(1, Math.min(canvas.width - bx, Math.ceil(block.width * scaleX)));
                    const bh = Math.max(1, Math.min(canvas.height - by, Math.ceil(block.height * scaleY)));
                    const pad = Math.max(6, Math.min(20, Math.round(Math.min(bw, bh) * 0.25)));
                    const cropX = Math.max(0, bx - pad);
                    const cropY = Math.max(0, by - pad);
                    const cropW = Math.min(canvas.width - cropX, bx + bw + pad - cropX);
                    const cropH = Math.min(canvas.height - cropY, by + bh + pad - cropY);
                    if (cropW < 2 || cropH < 2) return [];
                    const snapshot = context.getImageData(cropX, cropY, cropW, cropH);
                    const rgba = snapshot.data as Uint8ClampedArray;
                    const relX = bx - cropX;
                    const relY = by - cropY;
                    const pixelView = {data: rgba, width: cropW, height: cropH, x: cropX, y: cropY};
                    const bg = sampledBackgroundRgb(context, bx, by, bw, bh, pixelView);
                    const fg = sampledForegroundRgb(context, bx, by, bw, bh, bg, pixelView);
                    const repaired = repairScannedDocumentRegion(
                        rgba,
                        cropW,
                        cropH,
                        [{x: relX, y: relY, width: bw, height: bh}],
                        {inPlace: true},
                    );
                    if (repaired.repairedBoxes <= 0) return [];
                    patchCanvas ??= globalThis.document.createElement('canvas');
                    patchCanvas.width = bw;
                    patchCanvas.height = bh;
                    const patchCtx = patchCanvas.getContext('2d');
                    if (!patchCtx) return [];
                    patchCtx.putImageData(snapshot, -relX, -relY, relX, relY, bw, bh);
                    const data = await canvasToImageBytes(patchCanvas, input.signal, 'jpeg', budget.jpegQuality);
                    patches.push({
                        x: block.x,
                        y: block.y,
                        width: block.width,
                        height: block.height,
                        data,
                        format: 'jpeg',
                        foreground: fg,
                    });
                }
            } finally {
                if (patchCanvas) patchCanvas.width = patchCanvas.height = 0;
            }
            return patches;
        } finally {
            canvas.width = canvas.height = 0;
        }
    };
}

/** 默认原版与重排导出优先走原生矢量 PDF 管线；缺字微图、扫描纹理修复与光栅回退按需借用并释放 PDF.js 租约。 */
export async function createDocumentDownload(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: CreateDocumentDownloadOptions & PdfExportExtendedOptions = {},
) {
    let lease: ReturnType<typeof acquirePdfDocument> | undefined;
    const ensureLease = () => {
        if (!lease && document.binary?.kind === 'pdf') {
            lease = acquirePdfDocument(document.binary.bytes);
            // 源文件编码先失败或取消时，预加载的 PDF.js 也可能随后拒绝；实际栅格化仍会收到原错误。
            void lease.promise.catch(() => undefined);
        }
    };
    const defaultVectorLayout = options.pdfVectorLayout ?? (
        options.pdfPresentation === 'readable'
            ? !options.pdfReadingRenderer && !options.pdfReadingRasterizer
            : !options.pdfPageRasterizer
    );
    const rasterizer = options.pdfPageRasterizer ?? (async (input) => {
        ensureLease();
        return rasterizePdfTranslationPage(input);
    });
    const readingRenderer = options.pdfReadingRenderer ?? (options.pdfReadingRasterizer ? undefined : async function* (input) {
        ensureLease();
        yield* renderPdfReadingPages(input);
    });
    const readingRasterizer = options.pdfReadingRasterizer ?? (async function* (input) {
        ensureLease();
        yield* rasterizePdfReadingPages(input);
    });
    const colorSampler = options.pdfBlockColorSampler ?? (async (input) => {
        ensureLease();
        return samplePdfPageBlockColors(input);
    });
    const blockRasterizer = options.pdfBlockRasterizer ?? (typeof globalThis.document === 'undefined' ? undefined : rasterizePdfBlockPatch);
    const backgroundRepairer = options.pdfBackgroundRepairer ?? (typeof globalThis.document === 'undefined' ? undefined : createPdfBackgroundRepairer(ensureLease));
    try {
        return await createDocumentDownloadWithAdapters(document, translations, mode, {
            ...options,
            pdfVectorLayout: defaultVectorLayout,
            pdfBlockColorSampler: colorSampler,
            ...(blockRasterizer ? {pdfBlockRasterizer: blockRasterizer} : {}),
            ...(backgroundRepairer ? {pdfBackgroundRepairer: backgroundRepairer} : {}),
            pdfPageRasterizer: rasterizer,
            pdfReadingRenderer: readingRenderer,
            pdfReadingRasterizer: readingRasterizer,
        });
    } finally {
        lease?.release();
    }
}

function mapRecognizedDocumentLines(
    values: ReadonlyArray<{text: string; bbox: {x0: number; y0: number; x1: number; y1: number}; baseline?: number; fontSize?: number; documentReview?: boolean}>,
    scaleX: number,
    scaleY: number,
    offsetX = 0,
    offsetY = 0,
): PdfOcrLine[] {
    return values.map(line => ({
        text: line.text,
        x: (line.bbox.x0 + offsetX) * scaleX,
        y: (line.bbox.y0 + offsetY) * scaleY,
        width: (line.bbox.x1 - line.bbox.x0) * scaleX,
        height: (line.bbox.y1 - line.bbox.y0) * scaleY,
        ...(line.baseline === undefined ? {} : {baseline: (line.baseline + offsetY) * scaleY}),
        ...(line.fontSize === undefined ? {} : {fontSize: line.fontSize * scaleY}),
        ...(line.documentReview ? {needsReview: true} : {}),
    }));
}

async function withTransientImageUrl<T>(
    bytes: Uint8Array,
    format: 'png' | 'jpeg',
    operation: (url: string) => Promise<T>,
): Promise<T> {
    const url = URL.createObjectURL(new Blob([asArrayBufferBytes(bytes)], {type: format === 'jpeg' ? 'image/jpeg' : 'image/png'}));
    try {
        return await operation(url);
    } finally {
        URL.revokeObjectURL(url);
    }
}

/**
 * 扫描版 PDF 的页面识别器：通过异步非阻塞 Blob 渲染单页图像并经短生命周期 ObjectURL 交给 image-translation 公开的 recognizeDocumentImage 入口执行文档保真识别，
 * 再把识别框、基线、字号与复核标记换算回页面坐标。识别引擎体积较大，只在真正需要识别时才按需载入。
 */
export function createPdfPageRecognizer(sourceLanguage: string): (input: PdfPageRecognitionInput) => Promise<PdfPageRecognition> {
    return async ({bytes, pageNumber, width, height, signal, useCache}) => {
        const rendered = await renderPdfPageBlob(bytes, pageNumber, width, signal);
        const {recognizeDocumentImage} = await import('@/src/features/image-translation/ocr');
        signal?.throwIfAborted();
        const lines = await withTransientImageUrl(rendered.bytes, rendered.format, imageUrl =>
            recognizeDocumentImage(imageUrl, sourceLanguage, signal, {
                documentLayout: 'auto',
                ...(useCache === false ? {useCache: false} : {}),
            }),
        );
        const scaleX = width / rendered.width, scaleY = height / rendered.height;
        const toPage = <T extends {x: number; y: number; width: number; height: number}>(box: T): T => ({...box,
            x: box.x * scaleX, y: box.y * scaleY, width: box.width * scaleX, height: box.height * scaleY});
        const regions: PdfRegionRecognition[] = [];
        for (const region of rendered.regions) {
            signal?.throwIfAborted();
            const recognized = region.image
                ? await recognizeDocumentImage(region.image, sourceLanguage, signal, {
                    documentLayout: 'sparse',
                    ...(useCache === false ? {useCache: false} : {}),
                })
                : undefined;
            signal?.throwIfAborted();
            regions.push({
                graphicIndex: region.graphicIndex,
                ...(recognized ? {lines: mapRecognizedDocumentLines(recognized, scaleX, scaleY, region.x, region.y)} : {}),
            });
        }
        return {
            graphics: rendered.graphics.map(({rules, ...box}) => ({...toPage(box), rules: rules.map(toPage)})),
            lines: mapRecognizedDocumentLines(lines, scaleX, scaleY),
            regions,
        };
    };
}

/**
 * PDF 内嵌插图短标签专用翻译入口：沿用当前文档服务、模型与用户术语库，不启用文档级 CamelCase 代码字面量锁定，
 * 确保 MatMul、SoftMax、LayerNorm 等架构图节点词与单语词条都能正常译出。
 */
export async function translatePdfFigureLabels(
    texts: readonly string[],
    options: {
        fileName: string;
        serviceOverride?: string;
        modelOverride?: string;
        sourceLanguage?: string;
        targetLanguage?: string;
        glossaryIds?: readonly string[] | null;
        glossaryRevision?: string;
        useCache?: boolean;
        signal?: AbortSignal;
    },
): Promise<readonly string[]> {
    if (!texts.length) return [];
    await configReady;
    const results: string[] = [];
    for (const text of texts) {
        options.signal?.throwIfAborted();
        const translated = await translateText(text, options.fileName, {
            serviceOverride: options.serviceOverride,
            modelOverride: options.modelOverride,
            sourceLanguage: options.sourceLanguage,
            targetLanguage: options.targetLanguage,
            glossaryIds: options.glossaryIds,
            glossaryRevision: options.glossaryRevision,
            useCache: options.useCache,
            skipLanguageDetection: true,
            signal: options.signal,
        });
        results.push(translated);
    }
    return results;
}

/**
 * PDF 内嵌光栅插图翻译适配器：高分辨率裁切 PDF 局部插图，按当前图片推理后端调用本地 PaddleOCR 与原位保边重绘管线。
 * OCR 与重绘模块体积较大，仅在实际开始翻译插图时按需动态载入。
 */
export function createPdfFigureImagePorts(): PdfFigureImageWorkflowPorts {
    const cache = createPdfFigureIndexedDbCache();
    return {
        cache,
        cropFigure: ({bytes, pageNumber, rect, signal}) => renderPdfFigureImage({bytes, pageNumber, rect, signal}),
        recognizeAndRender: async ({image, width, height, sourceLanguage, targetLanguage, translateTexts, signal}) => {
            if (config.imageTranslationInferenceBackend === 'cpu' || config.imageTranslationInferenceBackend === 'auto') {
                const {mangaInferenceClient} = await import('@/src/features/image-translation/services/mangaInferenceClient');
                mangaInferenceClient.setBackend(config.imageTranslationInferenceBackend);
            }
            const {renderTranslatedDocumentFigure} = await import('@/src/features/image-translation/services/documentFigureRender');
            return renderTranslatedDocumentFigure({
                image,
                width,
                height,
                sourceLanguage,
                targetLanguage,
                groupLines: (lines, hasBarrier) => groupDiagramOcrLines(lines, hasBarrier),
                translateTexts,
                signal,
            });
        },
        rerenderLines: async ({image, width, height, targetLanguage, lines, signal}) => {
            const {rerenderDocumentFigureLines} = await import('@/src/features/image-translation/services/documentFigureRender');
            return rerenderDocumentFigureLines({
                image,
                width,
                height,
                targetLanguage,
                lines,
                signal,
            });
        },
    };
}

/** 构造支持整页扫描识别与混合页内嵌图像区域补识的可插拔 OCR 引擎。 */
export function createPdfHybridOcrEngine(sourceLanguage: string): PdfOcrEngine {
    const pageRecognizer = createPdfPageRecognizer(sourceLanguage);
    return {
        id: 'document-hybrid-ocr',
        supports: () => true,
        recognizePage: input => pageRecognizer(input),
        async recognizeRegion(input: PdfRegionOcrInput): Promise<readonly PdfOcrLine[]> {
            if (typeof globalThis.document === 'undefined') return [];
            input.signal?.throwIfAborted();
            const lease = acquirePdfDocument(input.bytes);
            void lease.promise.catch(() => undefined);
            try {
                const canvas = await renderPdfSourceCanvas(input.bytes, input.pageNumber, input.pageWidth, input.signal, true);
                try {
                    input.signal?.throwIfAborted();
                    const scaleX = canvas.width / Math.max(1, input.pageWidth);
                    const scaleY = canvas.height / Math.max(1, input.pageHeight);
                    const cropX = Math.max(0, Math.floor(input.region.x * scaleX));
                    const cropY = Math.max(0, Math.floor(input.region.y * scaleY));
                    const cropW = Math.max(1, Math.min(canvas.width - cropX, Math.ceil(input.region.width * scaleX)));
                    const cropH = Math.max(1, Math.min(canvas.height - cropY, Math.ceil(input.region.height * scaleY)));
                    const cropCanvas = globalThis.document.createElement('canvas');
                    cropCanvas.width = cropW;
                    cropCanvas.height = cropH;
                    let cropBytes: Uint8Array;
                    try {
                        const cropCtx = cropCanvas.getContext('2d');
                        if (!cropCtx) return [];
                        cropCtx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
                        cropBytes = await canvasToImageBytes(cropCanvas, input.signal, 'png');
                    } finally {
                        cropCanvas.width = cropCanvas.height = 0;
                    }
                    const {recognizeDocumentImage} = await import('@/src/features/image-translation/ocr');
                    input.signal?.throwIfAborted();
                    const lines = await withTransientImageUrl(cropBytes, 'png', cropUrl =>
                        recognizeDocumentImage(cropUrl, sourceLanguage, input.signal, {
                            documentLayout: 'sparse',
                            ...(input.useCache === false ? {useCache: false} : {}),
                        }),
                    );
                    input.signal?.throwIfAborted();
                    return mapRecognizedDocumentLines(lines, input.pageWidth / canvas.width, input.pageHeight / canvas.height, cropX, cropY);
                } finally {
                    canvas.width = canvas.height = 0;
                }
            } finally {
                lease.release();
            }
        },
    };
}

/** 对含内嵌大图区域的混合 PDF 执行按阅读位置优先的流式局部区域 OCR。 */
export function recognizeHybridPdfRegions(
    document: ParsedDocument,
    sourceLanguage: string,
    options: StreamRecognizePdfOptions = {},
): Promise<ParsedDocument> {
    return streamRecognizePdfDocument(document, createPdfHybridOcrEngine(sourceLanguage), {
        ...options,
        includeHybridRegions: true,
        sourceLanguage,
    });
}
