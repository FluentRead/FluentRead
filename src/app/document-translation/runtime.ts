/**
 * @file src/app/document-translation/runtime.ts
 * 字幕能力：通用提示词模型及含已启用 AI 成员的组合可消费相邻 cue；专用 MT 模型沿用原协议。
 * 文件职责：把通用翻译客户端、配置 store、图片翻译公开 OCR/背景修复契约与文档 feature 的纯服务连接起来，为页面提供可直接调用的分段翻译、扫描/混合 PDF 识别和文件下载适配器。
 * 主要内容：按固定服务和模型提供文档默认批量、可关闭的翻译流程，注入客户端原有单次超时和文档总预算，不改写全局 AI 多段开关；通过 image-translation 公开端口 recognizeDocumentImage 与异步 renderPdfPageBlob/canvasToImageBytes 临时 ObjectURL（在 finally 中即时释放）组装“非阻塞渲染页面 → 文档保真文字识别 → 换算坐标”的扫描与混合区域识别器，输出真实的 baseline、fontSize 与复核框；默认原版与重排导出优先启用矢量 PDF 管线，接入 rasterizePdfBlockPatch 单块缺字微图回退与基于 image-translation/offscreen 的扫描页纹理背景修复（复用单张补丁画布与原位脏矩形写入），PDF 内嵌插图支持按需注入 Vision 桥接器回退（默认保持本地 PaddleOCR 不变），仅在实际触发时按需借用并释放 PDF.js 租约。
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
import {normalizePdfRotation, pdfCanonicalToDisplayRect, type PdfRect} from '@/src/features/document-translation/core/pdfCoordinates';
import {createDocumentSegmentTranslator, type DocumentBatchProfile} from '@/src/features/document-translation/services/translation';
import {
    acquirePdfDocument,
    canvasToImageBytes,
    rasterizePdfBlockPatch,
    rasterizePdfReadingPages,
    rasterizePdfTranslationPage,
    renderPdfFigureImage,
    renderPdfFigureImages,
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
    type PdfPageRegionsOcrInput,
    type PdfRegionOcrInput,
    type StreamRecognizePdfOptions,
} from '@/src/features/document-translation/services/pdfOcrPipeline';
import {config, configReady} from '@/src/services/config/store';
import {supportsNativeTranslationBatch, supportsOnDeviceTranslationBatch} from '@/src/services/translation/capabilities';
import {hasCompositeTranslationAIContext} from '@/src/core/config/compositeTranslation';
import {normalizeMaxConcurrentTranslations} from '@/src/core/config/scheduling';
import {isReadingMemoryEnabled, resolvePersonalCorrectionBatch} from '@/src/services/reading-memory/public';
import type {
    DocumentRenderMode,
    ParsedDocument,
} from '@/src/features/document-translation/core/document';

const DOCUMENT_MAX_CONCURRENCY = 10;

/** 按冻结服务、模型与用户全局并发上限计算文档翻译批处理默认容量和并发数。 */
export function resolveDocumentBatchProfile(
    service: string,
    model?: string,
    maxConcurrentTranslations?: number,
): DocumentBatchProfile {
    const concurrency = Math.min(
        DOCUMENT_MAX_CONCURRENCY,
        normalizeMaxConcurrentTranslations(maxConcurrentTranslations),
    );
    if (service === services.azureTranslator) {
        return {items: 250, characters: 45_000, concurrency};
    }
    if (service === services.googleCloudTranslation) {
        return {items: 128, characters: 28_000, concurrency};
    }
    if (service === services.deepL) {
        return {items: 50, characters: 100_000, concurrency};
    }
    if (service === services.google) {
        return {items: 32, characters: 10_000, concurrency: Math.min(2, concurrency)};
    }
    if (service === services.microsoft) {
        return {items: 16, characters: 3_500, concurrency: Math.min(2, concurrency)};
    }
    if (service === services.localTranslation) {
        return {items: 32, characters: 10_000, concurrency: 1};
    }
    if (service === services.chromeTranslator) {
        return {items: 32, characters: 16_000, concurrency: Math.min(2, concurrency)};
    }
    if (servicesType.isUseAIContext(service, model)) {
        return {items: 24, characters: 6_000, concurrency};
    }
    return {concurrency};
}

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
    supportsBatch: (service) => service === services.freeTranslation
        || supportsNativeTranslationBatch(service)
        || supportsOnDeviceTranslationBatch(service),
    supportsAIMultiSegment: (service, model) => servicesType.isUseAIContext(service, model),
    getBatchProfile: (service, model) => resolveDocumentBatchProfile(service, model, config.maxConcurrentTranslations),
    isPersonalCorrectionsEnabled: () => isReadingMemoryEnabled(config),
    lookupPersonalCorrections: async (queries, signal) => {
        const lookups = await resolvePersonalCorrectionBatch(queries, {signal, exactOnly: true});
        return lookups.map(item => item?.exact ? {translation: item.exact.translation} : undefined);
    },
    bulkLookupCache: async (origins, context, options) => {
        if (options.glossaryIds === null) return origins.map(() => null);
        const {bulkLookupTranslationCache} = await import('@/src/services/translation/cacheManagement');
        return bulkLookupTranslationCache({
            origins,
            context,
            serviceOverride: options.serviceOverride,
            modelOverride: options.modelOverride,
            sourceLanguage: options.sourceLanguage,
            targetLanguage: options.targetLanguage,
            enableAIContext: options.enableAIContext,
            enableNativeBatch: options.enableNativeBatch,
            pageContext: options.pageContext,
            subtitleContext: options.subtitleContext,
            glossaryIds: options.glossaryIds,
            aiMultiSegment: options.aiMultiSegment,
            documentBatch: options.documentBatch,
        }, {signal: options.signal});
    },
    translateText,
    translateTextBatch,
    translateTextBatchStream: async (sources, context, options, onSegment) => {
        const {translateTextBatchStreaming} = await import('@/src/services/translation/client');
        return translateTextBatchStreaming(sources, context, options, onSegment);
    },
});

/**
 * 文档页的失败重试预算：限流或暂时不可用时自动退避，单批请求与退避合计默认最多十分钟；服务的单次预算更长时保留该预算。
 * 作为可替换的组合根设置导出，测试可以把等待换成即时完成而不改变页面逻辑。
 */
export const documentRetryBackoff: {maxWaitMs: number; maxDurationMs: number; sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>} = {maxWaitMs: 600_000, maxDurationMs: 600_000};

/** 使用 image-translation 公开背景修补端口为扫描页构造紧凑局部无损 PNG 修补贴片，支持旋转页、分块局部容错与行/run 级精确擦除。 */
export function createPdfBackgroundRepairer(ensureLease: () => void): PdfBackgroundRepairer {
    return async (input) => {
        if (typeof globalThis.document === 'undefined' || !input.blocks.length) {
            return [];
        }
        const rotation = normalizePdfRotation(input.rotation);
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
            const {runUnifiedBackgroundRepairSync} = await import('@/src/features/image-translation/offscreen');
            input.signal?.throwIfAborted();
            const scaleX = canvas.width / Math.max(1, input.width);
            const scaleY = canvas.height / Math.max(1, input.height);
            const pageDims = {width: input.width, height: input.height, rotation};
            const toDisplayCanvasRect = (rect: PdfRect) => {
                const display = rotation === 0 ? rect : pdfCanonicalToDisplayRect(rect, pageDims);
                const x = Math.max(0, Math.floor(display.x * scaleX));
                const y = Math.max(0, Math.floor(display.y * scaleY));
                const w = Math.max(0, Math.min(canvas.width - x, Math.ceil((display.x + display.width) * scaleX) - x));
                const h = Math.max(0, Math.min(canvas.height - y, Math.ceil((display.y + display.height) * scaleY) - y));
                return {x, y, width: w, height: h};
            };
            const patches: PdfBackgroundRepairPatch[] = [];
            let patchCanvas: HTMLCanvasElement | undefined;
            let tempCanvas: HTMLCanvasElement | undefined;
            try {
                for (let blockIndex = 0; blockIndex < input.blocks.length; blockIndex += 1) {
                    const block = input.blocks[blockIndex];
                    input.signal?.throwIfAborted();
                    const mapped = toDisplayCanvasRect(block);
                    const bx = mapped.x;
                    const by = mapped.y;
                    const bw = Math.max(1, Math.min(canvas.width - bx, mapped.width || 1));
                    const bh = Math.max(1, Math.min(canvas.height - by, mapped.height || 1));
                    const pad = Math.max(6, Math.min(20, Math.round(Math.min(bw, bh) * 0.25)));
                    const cropX = Math.max(0, bx - pad);
                    const cropY = Math.max(0, by - pad);
                    const cropW = Math.min(canvas.width - cropX, bx + bw + pad - cropX);
                    const cropH = Math.min(canvas.height - cropY, by + bh + pad - cropY);
                    if (cropW < 2 || cropH < 2) continue;
                    const snapshot = context.getImageData(cropX, cropY, cropW, cropH);
                    const rgba = snapshot.data as Uint8ClampedArray;
                    const relX = bx - cropX;
                    const relY = by - cropY;
                    const pixelView = {data: rgba, width: cropW, height: cropH, x: cropX, y: cropY};
                    const bg = sampledBackgroundRgb(context, bx, by, bw, bh, pixelView);
                    const fg = sampledForegroundRgb(context, bx, by, bw, bh, bg, pixelView);
                    const customEraseRects = block.eraseRects;
                    const mappedEraseBoxes = customEraseRects?.length
                        ? customEraseRects.flatMap(rect => {
                            const displayBox = toDisplayCanvasRect(rect);
                            const ex0 = Math.max(cropX, displayBox.x);
                            const ey0 = Math.max(cropY, displayBox.y);
                            const ex1 = Math.min(cropX + cropW, displayBox.x + displayBox.width);
                            const ey1 = Math.min(cropY + cropH, displayBox.y + displayBox.height);
                            return ex1 > ex0 && ey1 > ey0
                                ? [{x0: ex0 - cropX, y0: ey0 - cropY, x1: ex1 - cropX, y1: ey1 - cropY}]
                                : [];
                        })
                        : [];
                    const repairBoxes = mappedEraseBoxes.length
                        ? mappedEraseBoxes
                        : [{x0: relX, y0: relY, x1: relX + bw, y1: relY + bh}];
                    const repaired = runUnifiedBackgroundRepairSync(
                        rgba,
                        cropW,
                        cropH,
                        repairBoxes.map(bbox => ({bbox})),
                        {inPlace: true},
                    );
                    if (repaired.modifiedBoxes.length <= 0) continue;
                    patchCanvas ??= globalThis.document.createElement('canvas');
                    const quarterTurn = rotation === 90 || rotation === 270;
                    patchCanvas.width = quarterTurn ? bh : bw;
                    patchCanvas.height = quarterTurn ? bw : bh;
                    const patchCtx = patchCanvas.getContext('2d');
                    if (!patchCtx) return [];
                    if (rotation === 0) {
                        patchCtx.putImageData(snapshot, -relX, -relY, relX, relY, bw, bh);
                    } else {
                        tempCanvas ??= globalThis.document.createElement('canvas');
                        tempCanvas.width = bw;
                        tempCanvas.height = bh;
                        const tempCtx = tempCanvas.getContext('2d');
                        if (!tempCtx) return [];
                        tempCtx.putImageData(snapshot, -relX, -relY, relX, relY, bw, bh);
                        patchCtx.save();
                        if (rotation === 90) {
                            patchCtx.translate(0, bw);
                            patchCtx.rotate(-Math.PI / 2);
                        } else if (rotation === 180) {
                            patchCtx.translate(bw, bh);
                            patchCtx.rotate(Math.PI);
                        } else {
                            patchCtx.translate(bh, 0);
                            patchCtx.rotate(Math.PI / 2);
                        }
                        patchCtx.drawImage(tempCanvas, 0, 0);
                        patchCtx.restore();
                    }
                    const data = await canvasToImageBytes(patchCanvas, input.signal, 'png');
                    patches.push({
                        blockIndex,
                        x: block.x,
                        y: block.y,
                        width: block.width,
                        height: block.height,
                        data,
                        format: 'png',
                        foreground: fg,
                    });
                }
            } finally {
                if (patchCanvas) patchCanvas.width = patchCanvas.height = 0;
                if (tempCanvas) tempCanvas.width = tempCanvas.height = 0;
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

const MAX_FIGURE_LABEL_BATCH = 16;
const MAX_FIGURE_LABEL_CHARS = 1_800;
const MAX_FIGURE_LABEL_CONCURRENCY = 4;

function isSkippableFigureResponseError(error: unknown): boolean {
    const code = (error as {code?: unknown} | null)?.code;
    return code === 'UNTRANSLATED_RESPONSE' || code === 'WRONG_LANGUAGE_RESPONSE' || code === 'GLOSSARY_PLACEHOLDER_INVALID';
}

function buildFigureLabelChunks(texts: readonly string[]): number[][] {
    const chunks: number[][] = [];
    let current: number[] = [];
    let chars = 0;
    for (let index = 0; index < texts.length; index += 1) {
        const len = texts[index].length;
        if (current.length > 0 && (current.length >= MAX_FIGURE_LABEL_BATCH || chars + len > MAX_FIGURE_LABEL_CHARS)) {
            chunks.push(current);
            current = [];
            chars = 0;
        }
        current.push(index);
        chars += len;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
}

/**
 * PDF 内嵌插图短标签专用翻译入口：沿用当前文档服务、模型与用户术语库，传入图题上下文与文件名，
 * 支持原生批量服务按条数与字符预算分片合批及其他服务的有界并发翻译，单批失败仅降级该分片并保留已译结果，
 * 单个标签返回 UNTRANSLATED_RESPONSE/WRONG_LANGUAGE_RESPONSE 时保留原文不中断整张插图。
 */
export async function translatePdfFigureLabels(
    texts: readonly string[],
    options: {
        fileName: string;
        figureContext?: string;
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
    options.signal?.throwIfAborted();
    const caption = options.figureContext?.trim();
    const context = caption ? `${options.fileName} — ${caption}` : options.fileName;
    const requestOptions = {
        serviceOverride: options.serviceOverride,
        modelOverride: options.modelOverride,
        sourceLanguage: options.sourceLanguage,
        targetLanguage: options.targetLanguage,
        glossaryIds: options.glossaryIds,
        glossaryRevision: options.glossaryRevision,
        useCache: options.useCache,
        skipLanguageDetection: true,
        signal: options.signal,
    };
    const effectiveService = options.serviceOverride || config.service;
    const supportsBatch = texts.length > 1 && (
        effectiveService === services.freeTranslation
        || supportsNativeTranslationBatch(effectiveService)
        || supportsOnDeviceTranslationBatch(effectiveService)
    );
    const results = new Array<string>(texts.length);
    let pendingIndexes: number[];
    if (supportsBatch) {
        pendingIndexes = [];
        for (const chunkIndexes of buildFigureLabelChunks(texts)) {
            options.signal?.throwIfAborted();
            const chunkTexts = chunkIndexes.map(index => texts[index]);
            try {
                const chunkTranslated = await translateTextBatch(chunkTexts, context, requestOptions);
                for (let i = 0; i < chunkIndexes.length; i += 1) {
                    results[chunkIndexes[i]] = chunkTranslated[i];
                }
            } catch (error) {
                if (options.signal?.aborted) throw error;
                pendingIndexes.push(...chunkIndexes);
            }
        }
        if (!pendingIndexes.length) return results;
    } else {
        pendingIndexes = texts.map((_, index) => index);
    }
    let nextPos = 0;
    let firstError: unknown;
    let hasError = false;
    const workerCount = Math.min(MAX_FIGURE_LABEL_CONCURRENCY, pendingIndexes.length);
    const workers = Array.from({length: workerCount}, async () => {
        while (!hasError) {
            options.signal?.throwIfAborted();
            const pos = nextPos;
            nextPos += 1;
            if (pos >= pendingIndexes.length) return;
            const index = pendingIndexes[pos];
            try {
                results[index] = await translateText(texts[index], context, requestOptions);
            } catch (error) {
                if (!options.signal?.aborted && isSkippableFigureResponseError(error)) {
                    results[index] = texts[index];
                    continue;
                }
                if (!hasError) {
                    hasError = true;
                    firstError = error;
                }
                return;
            }
        }
    });
    await Promise.all(workers);
    if (hasError) throw firstError;
    return results;
}

export interface PdfFigureVisionBridgePort {
    isVisionAvailable(): boolean;
    translateStructured(
        image: string,
        options: {
            sourceLanguage: string;
            targetLanguage?: string;
            profile?: 'document' | 'document-sparse' | 'image';
            mode?: 'translate' | 'transcribe';
            width?: number;
            height?: number;
            allowPrivacyImageInput?: boolean;
            signal?: AbortSignal;
            timeoutMs?: number;
            requestId: string;
        },
    ): Promise<{
        regions: readonly {
            bbox: readonly [number, number, number, number];
            source: string;
            translation: string;
            skipRender?: boolean;
        }[];
        scaledRegions?: readonly {
            bbox: readonly [number, number, number, number];
            pixelBbox: {x0: number; y0: number; x1: number; y1: number};
            source: string;
            translation: string;
            skipRender?: boolean;
        }[];
    }>;
}

export interface CreatePdfFigureImagePortsOptions {
    readonly ocrEngine?: 'paddle' | 'hybrid' | 'vision';
    readonly visionOcrBridge?: PdfFigureVisionBridgePort;
    readonly isPrivacyImageAllowed?: () => boolean;
    readonly getWasmThreads?: () => number;
    readonly isCrossOriginIsolated?: () => boolean;
    readonly requestIdPrefix?: string;
}

/**
 * PDF 内嵌光栅插图翻译适配器：高分辨率裁切 PDF 局部插图，默认沿用本地 PaddleOCR 与原位保边重绘管线；
 * 仅在显式传入 visionOcrBridge 且策略路由至 vision（如 ocrEngine='vision' 或 hybrid 遇到 KO/RU/AR/HE 等不支持脚本）时启用云端视觉识别重绘。
 */
export function createPdfFigureImagePorts(options?: CreatePdfFigureImagePortsOptions): PdfFigureImageWorkflowPorts {
    const cache = createPdfFigureIndexedDbCache();
    let figureRequestSeq = 0;
    return {
        cache,
        cropFigure: ({bytes, pageNumber, sourceRotation, rect, signal}) =>
            renderPdfFigureImage({
                bytes,
                pageNumber,
                ...(sourceRotation ? {sourceRotation} : {}),
                rect,
                signal,
            }),
        cropPageFigures: ({bytes, pageNumber, sourceRotation, rotation, rects, signal}) =>
            renderPdfFigureImages({
                bytes,
                pageNumber,
                ...(sourceRotation ? {sourceRotation} : {}),
                ...(rotation !== undefined ? {rotation} : {}),
                rects,
                signal,
            }),
        recognizeAndRender: async ({image, width, height, sourceLanguage, targetLanguage, translateTexts, signal}) => {
            const effectiveEngine = options?.ocrEngine
                ?? (config.imageTranslationOcrEngine === 'vision'
                    ? 'vision'
                    : config.imageTranslationOcrEngine === 'hybrid'
                        ? 'hybrid'
                        : 'paddle');
            const bridge = options?.visionOcrBridge;
            if (bridge && effectiveEngine !== 'paddle') {
                const {
                    getUnsupportedLocalOcrLanguageLabel,
                    rerenderDocumentFigureLines,
                    routeImageTranslationTier,
                    scaleNormalizedBox,
                } = await import('@/src/features/image-translation/offscreen');
                const privacyAllowed = options.isPrivacyImageAllowed?.() ?? config.privacyProtection?.enabled !== true;
                const crossOriginIsolated = options.isCrossOriginIsolated
                    ? options.isCrossOriginIsolated()
                    : globalThis.crossOriginIsolated === true;
                const decision = routeImageTranslationTier({
                    mode: effectiveEngine,
                    visionReady: bridge.isVisionAvailable(),
                    privacyAllowed,
                    sourceLanguage,
                    targetLanguage,
                    ...(options.getWasmThreads ? {wasmThreads: options.getWasmThreads()} : {}),
                    crossOriginIsolated,
                });
                if (decision.tier === 'vision') {
                    const unsupportedLocal = getUnsupportedLocalOcrLanguageLabel(sourceLanguage);
                    try {
                        figureRequestSeq += 1;
                        const visionResult = await bridge.translateStructured(image, {
                            sourceLanguage,
                            targetLanguage,
                            profile: 'document',
                            mode: 'translate',
                            width,
                            height,
                            allowPrivacyImageInput: privacyAllowed,
                            signal,
                            requestId: `${options.requestIdPrefix ?? 'pdf-figure'}-${figureRequestSeq}`,
                        });
                        const scaled = visionResult.scaledRegions ?? visionResult.regions.map(region => ({
                            ...region,
                            pixelBbox: scaleNormalizedBox(region.bbox, width, height),
                        }));
                        if (scaled.length > 0) {
                            const lines = scaled.map(region => ({
                                sourceText: region.source,
                                translatedText: region.translation,
                                bbox: {...region.pixelBbox},
                                ...(region.skipRender ? {skipped: true} : {}),
                            }));
                            return rerenderDocumentFigureLines({
                                image,
                                width,
                                height,
                                targetLanguage,
                                lines,
                                signal,
                            });
                        }
                        if (unsupportedLocal) {
                            throw new Error(`AI 视觉识图未返回可用区域，且本地 PaddleOCR 暂不支持${unsupportedLocal}文字识别`);
                        }
                    } catch (error) {
                        if (signal?.aborted || unsupportedLocal) throw error;
                    }
                }
            }
            if (config.imageTranslationInferenceBackend === 'cpu' || config.imageTranslationInferenceBackend === 'auto') {
                const {mangaInferenceClient} = await import('@/src/features/image-translation/offscreen');
                mangaInferenceClient.setBackend(config.imageTranslationInferenceBackend);
            }
            const {renderTranslatedDocumentFigure} = await import('@/src/features/image-translation/offscreen');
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
            const {rerenderDocumentFigureLines} = await import('@/src/features/image-translation/offscreen');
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
    const recognizePageRegions = async (input: PdfPageRegionsOcrInput): Promise<readonly PdfOcrLine[]> => {
        if (typeof globalThis.document === 'undefined' || !input.regions.length) return [];
        input.signal?.throwIfAborted();
        const lease = acquirePdfDocument(input.bytes);
        void lease.promise.catch(() => undefined);
        try {
            const canvas = await renderPdfSourceCanvas(input.bytes, input.pageNumber, input.pageWidth, input.signal, true);
            try {
                const scaleX = canvas.width / Math.max(1, input.pageWidth);
                const scaleY = canvas.height / Math.max(1, input.pageHeight);
                const invScaleX = input.pageWidth / canvas.width;
                const invScaleY = input.pageHeight / canvas.height;
                const cropCanvas = globalThis.document.createElement('canvas');
                const collected: PdfOcrLine[] = [];
                try {
                    const {recognizeDocumentImage} = await import('@/src/features/image-translation/ocr');
                    for (const region of input.regions) {
                        input.signal?.throwIfAborted();
                        const cropX = Math.max(0, Math.floor(region.x * scaleX));
                        const cropY = Math.max(0, Math.floor(region.y * scaleY));
                        const cropW = Math.max(1, Math.min(canvas.width - cropX, Math.ceil(region.width * scaleX)));
                        const cropH = Math.max(1, Math.min(canvas.height - cropY, Math.ceil(region.height * scaleY)));
                        cropCanvas.width = cropW;
                        cropCanvas.height = cropH;
                        const cropCtx = cropCanvas.getContext('2d');
                        if (!cropCtx) return collected;
                        cropCtx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
                        const cropBytes = await canvasToImageBytes(cropCanvas, input.signal, 'png');
                        input.signal?.throwIfAborted();
                        const lines = await withTransientImageUrl(cropBytes, 'png', cropUrl =>
                            recognizeDocumentImage(cropUrl, sourceLanguage, input.signal, {
                                documentLayout: 'sparse',
                                ...(input.useCache === false ? {useCache: false} : {}),
                            }),
                        );
                        input.signal?.throwIfAborted();
                        collected.push(...mapRecognizedDocumentLines(lines, invScaleX, invScaleY, cropX, cropY));
                    }
                    return collected;
                } finally {
                    cropCanvas.width = cropCanvas.height = 0;
                }
            } finally {
                canvas.width = canvas.height = 0;
            }
        } finally {
            lease.release();
        }
    };
    return {
        id: 'document-hybrid-ocr',
        supports: () => true,
        recognizePage: input => pageRecognizer(input),
        recognizePageRegions,
        recognizeRegion(input: PdfRegionOcrInput): Promise<readonly PdfOcrLine[]> {
            return recognizePageRegions({
                bytes: input.bytes,
                pageNumber: input.pageNumber,
                pageWidth: input.pageWidth,
                pageHeight: input.pageHeight,
                regions: [input.region],
                signal: input.signal,
                ...(input.useCache === undefined ? {} : {useCache: input.useCache}),
            });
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
