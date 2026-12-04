/**
 * @file src/app/document-translation/runtime.ts
 * 字幕能力：通用提示词模型及含已启用 AI 成员的组合可消费相邻 cue；专用 MT 模型沿用原协议。
 * 文件职责：把通用翻译客户端、配置 store 与文档 feature 的纯服务连接起来，为页面提供可直接调用的分段翻译和文件下载适配器。
 * 主要内容：按固定服务和模型提供文档默认批量、可关闭的翻译流程，注入客户端原有单次超时和文档总预算，不改写全局 AI 多段开关；为扫描版 PDF 组装“渲染页面 → 文字识别 → 换算坐标”的页面识别器，图形候选按序串行复核，文字、图形边界与区域读数共同回映到页面；默认原版与重排导出优先启用矢量 PDF 管线，仅在扫描取色或光栅回退实际触发时按需借用并释放 PDF.js 租约。
 * 模块边界：本文件是 app adapter，不解析源文件、不维护页面进度，也不实现 PDF/EPUB/DOCX 编码；业务算法归 document-translation feature，网络请求归 translation client。
 */
import {getTranslationTimeout, translateText, translateTextBatch} from '@/src/services/translation/client';
import {resolveConfiguredModel, services, servicesType} from '@/src/core/config/catalog';
import {buildGlossaryRevision} from '@/src/core/glossary';
import {
    createDocumentDownload as createDocumentDownloadWithAdapters,
    type CreateDocumentDownloadOptions,
} from '@/src/features/document-translation/services/binary';
import {createDocumentSegmentTranslator} from '@/src/features/document-translation/services/translation';
import {acquirePdfDocument, renderPdfFigureImage, renderPdfReadingPages, rasterizePdfReadingPages, rasterizePdfTranslationPage, renderPdfPageImage, samplePdfPageBlockColors} from '@/src/features/document-translation/ui/pdfPreview';
import {groupDiagramOcrLines} from '@/src/features/document-translation/core/pdfFigureImages';
import type {PdfFigureImageWorkflowPorts} from '@/src/features/document-translation/services/pdfFigureImageTranslate';
import type {PdfPageRecognition, PdfPageRecognitionInput, PdfRegionRecognition} from '@/src/features/document-translation/services/pdfOcr';
import {config, configReady} from '@/src/services/config/store';
import {isReadingMemoryEnabled, resolvePersonalCorrectionBatch} from '@/src/services/reading-memory/public';
import {supportsNativeTranslationBatch} from '@/src/services/translation/capabilities';
import {hasCompositeTranslationAIContext} from '@/src/core/config/compositeTranslation';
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

/** 默认原版与重排导出优先走原生矢量 PDF 管线；缺字、离线或扫描取色时按需借用 PDF.js 租约并释放。 */
export async function createDocumentDownload(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: CreateDocumentDownloadOptions = {},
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
    try {
        return await createDocumentDownloadWithAdapters(document, translations, mode, {
            ...options,
            pdfVectorLayout: defaultVectorLayout,
            pdfBlockColorSampler: colorSampler,
            pdfPageRasterizer: rasterizer,
            pdfReadingRenderer: readingRenderer,
            pdfReadingRasterizer: readingRasterizer,
        });
    } finally {
        lease?.release();
    }
}

/**
 * 扫描版 PDF 的页面识别器：把一页渲染成图像，交给图片翻译已有的文字识别运行时，再把识别框从图像像素换算回页面坐标。
 * 识别引擎体积较大，只在真正需要识别时才载入。
 */
export function createPdfPageRecognizer(sourceLanguage: string): (input: PdfPageRecognitionInput) => Promise<PdfPageRecognition> {
    return async ({bytes, pageNumber, width, height, signal, useCache}) => {
        const rendered = await renderPdfPageImage(bytes, pageNumber, width, signal);
        const {recognizeImageText} = await import('@/src/features/image-translation/ocr');
        signal?.throwIfAborted();
        if (config.imageTranslationInferenceBackend === 'cpu' || config.imageTranslationInferenceBackend === 'auto') {
            const {mangaInferenceClient} = await import('@/src/features/image-translation/services/mangaInferenceClient');
            mangaInferenceClient.setBackend(config.imageTranslationInferenceBackend);
        }
        const lines = await recognizeImageText(rendered.image, sourceLanguage, signal, {profile: 'document', ...(useCache === false ? {useCache: false} : {})});
        const scaleX = width / rendered.width, scaleY = height / rendered.height;
        const toPage = <T extends {x: number; y: number; width: number; height: number}>(box: T): T => ({...box,
            x: box.x * scaleX, y: box.y * scaleY, width: box.width * scaleX, height: box.height * scaleY});
        const mapLines = (values: typeof lines, x=0, y=0) => values.map(line => ({text: line.text, x: (line.bbox.x0+x) * scaleX, y: (line.bbox.y0+y) * scaleY, width: (line.bbox.x1 - line.bbox.x0) * scaleX, height: (line.bbox.y1 - line.bbox.y0) * scaleY,
            ...(line.baseline === undefined ? {} : {baseline: (line.baseline+y) * scaleY}),
            ...(line.fontSize === undefined ? {} : {fontSize: line.fontSize * scaleY}),
            ...(line.documentReview ? {needsReview: true} : {}),
        }));
        const regions: PdfRegionRecognition[] = [];
        for (const region of rendered.regions) {
            signal?.throwIfAborted();
            const recognized = region.image ? await recognizeImageText(region.image, sourceLanguage, signal, {profile:'document',documentLayout:'sparse', ...(useCache === false ? {useCache: false} : {})}) : undefined;
            signal?.throwIfAborted();
            regions.push({graphicIndex:region.graphicIndex,...(recognized ? {lines:mapLines(recognized,region.x,region.y)} : {})});
        }
        return {graphics: rendered.graphics.map(({rules, ...box}) => ({...toPage(box), rules: rules.map(toPage)})), lines:mapLines(lines),regions};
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
    return {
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
    };
}
