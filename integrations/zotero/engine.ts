/**
 * @file integrations/zotero/engine.ts
 * 文件职责：在 Zotero 内容窗口中组装 FluentRead 的本地文档解析、翻译与保版式/重排 PDF 导出。
 * 主要内容：使用统一 PDF.js 资源地址、分段续译和原版光栅/重排端口；解析前规范 .pdf 后缀并预检加密 PDF 避免浪费译文额度；仅在整份文档无正文或全页扫描时中止，混合扫描页保留原页并报告提示；导出期间持有 PDF 加载租约，完成、失败及任务释放时清理资源。
 * 模块边界：不读取 Zotero 文献库或写入附件、不拥有持久队列；宿主提供文件字节和请求端口，任务控制器负责写回资格。
 */
import {parseDocumentFile, createDocumentDownload} from '../../src/features/document-translation/services/binary';
import {configurePdfResources, type PdfRuntimeResources} from '../../src/features/document-translation/services/pdfResources';
import {createPdfReadingFontLoader} from '../../src/features/document-translation/services/pdfReadingFont';
import {
    acquirePdfDocument,
    rasterizePdfBlockPatch,
    rasterizePdfReadingPages,
    rasterizePdfTranslationPage,
    releasePdfDocument,
    renderPdfReadingPages,
    samplePdfPageBlockColors,
} from '../../src/features/document-translation/ui/pdfPreview';
import {getErrorMessage, resolveZoteroLocale, zoteroText} from './compat';
import type {ZoteroEngine} from './contracts';
import {memoizeZoteroFontLoader, zoteroSha256Digest} from './fontCache';
import {getZoteroServiceDefinition, resolveEffectiveModel} from './serviceCatalog';
import {normalizePdfPageRange} from './settings';
import {createZoteroTranslator, type ZoteroTranslationOptions} from './translation';

export interface ZoteroEngineOptions extends ZoteroTranslationOptions {
    pdfResources?: PdfRuntimeResources;
    pdfFontLoader?: (signal?: AbortSignal) => Promise<Uint8Array>;
    locale?: string;
}

const ENCRYPT_TOKEN = new TextEncoder().encode('/Encrypt');

/** 快速字节扫描 PDF 是否包含 /Encrypt 字典标记，避免对普通未加密大文件重复加载 pdf-lib。 */
function containsPdfEncryptMarker(bytes: Uint8Array): boolean {
    const needleLen = ENCRYPT_TOKEN.length;
    if (bytes.byteLength < needleLen) return false;
    outer: for (let i = 0; i <= bytes.byteLength - needleLen; i++) {
        if (bytes[i] !== ENCRYPT_TOKEN[0]) continue;
        for (let j = 1; j < needleLen; j++) {
            if (bytes[i + j] !== ENCRYPT_TOKEN[j]) continue outer;
        }
        return true;
    }
    return false;
}

/** 仅当 PDF 存在 /Encrypt 标记时用 pdf-lib 预检是否受加密保护，避免翻译完成后导出阶段才失败。 */
async function preflightEncryptedPdf(bytes: Uint8Array, signal: AbortSignal, locale: 'zh' | 'en'): Promise<void> {
    if (!containsPdfEncryptMarker(bytes)) return;
    signal.throwIfAborted();
    const {PDFDocument, EncryptedPDFError} = await import('pdf-lib');
    signal.throwIfAborted();
    const encryptedMessage = new EncryptedPDFError().message;
    try {
        await PDFDocument.load(bytes);
    } catch (error) {
        signal.throwIfAborted();
        if (getErrorMessage(error, '') === encryptedMessage) {
            throw new Error(zoteroText(
                locale,
                '该 PDF 受加密保护，无法导出译文 PDF，请先解除保护后再翻译',
                'This PDF is encrypted and cannot be exported. Remove encryption protection before translating.',
            ));
        }
    }
}

function normalizePdfFileName(fileName: string): string {
    const trimmed = fileName.trim();
    if (!trimmed) return 'document.pdf';
    return /\.pdf$/iu.test(trimmed) ? trimmed : `${trimmed}.pdf`;
}

export function createZoteroEngine(options: ZoteroEngineOptions = {}): ZoteroEngine {
    const locale = resolveZoteroLocale(options.locale);
    const t = (zh: string, en: string) => zoteroText(locale, zh, en);
    configurePdfResources(options.pdfResources ?? {assetRoot: 'chrome://fluentread/content/pdfjs',
        workerUrl: 'chrome://fluentread/content/pdfjs/pdf.worker.min.mjs'});
    const fontLoader = options.pdfFontLoader ?? memoizeZoteroFontLoader(createPdfReadingFontLoader({
        fetch: options.fetch ?? ((...args) => globalThis.fetch(...args)),
        digest: zoteroSha256Digest,
    }));
    return {
        async parse(source, signal, progress) {
            signal.throwIfAborted();
            progress({phase: t('正在解析 PDF', 'Parsing PDF')});
            const bytes = source.bytes.slice();
            await preflightEncryptedPdf(bytes, signal, locale);
            const fileName = normalizePdfFileName(source.fileName);
            const parsed = await parseDocumentFile({name: fileName, size: bytes.byteLength,
                arrayBuffer: async () => bytes.buffer, text: async () => new TextDecoder().decode(bytes)}, {
                signal, onPdfProgress: value => progress({phase: t('正在解析 PDF', 'Parsing PDF'), ...value}),
            });
            signal.throwIfAborted();
            const pages = parsed.binary?.kind === 'pdf' ? parsed.binary.pages : [];
            const scannedPages = pages.filter(page => page.scanned).length;
            const allScanned = pages.length > 0 && scannedPages === pages.length;
            if (!parsed.segments.length || allScanned) {
                throw new Error(t(
                    '这份 PDF 含有需要文字识别的扫描页，请先完成 OCR 后再翻译；没有生成不完整的译文',
                    'This PDF contains scanned pages without extractable text. Run OCR first before translating.',
                ));
            }
            if (scannedPages > 0) {
                progress({phase: t(
                    `包含 ${scannedPages} 页纯图/扫描页，已保留原页`,
                    `Contains ${scannedPages} scanned/image-only page(s); original pages preserved`,
                )});
            }
            return parsed;
        },
        translate(document, settings, signal, initial, segment, progress) {
            const def = getZoteroServiceDefinition(settings.service);
            const batchConcurrency = typeof settings.concurrency === 'number'
                ? settings.concurrency
                : def.defaultConcurrency;
            const effectiveModel = resolveEffectiveModel(settings.service, settings.model);
            const pageRange = normalizePdfPageRange(settings.pageRange);
            let segmentIds: Set<number> | undefined;
            if (pageRange && document.binary?.kind === 'pdf' && document.binary.pages.length > 0) {
                segmentIds = new Set<number>();
                for (const page of document.binary.pages) {
                    if (page.pageNumber >= pageRange.start && page.pageNumber <= pageRange.end) {
                        for (const segIndex of page.segmentIndexes) segmentIds.add(segIndex);
                    }
                }
            }
            return createZoteroTranslator(settings, options).segments(document.segments, {
                fileName: document.fileName,
                pageContext: document.fileName,
                sourceLanguage: settings.sourceLanguage,
                targetLanguage: settings.targetLanguage,
                serviceOverride: settings.service,
                modelOverride: effectiveModel,
                enableAIContext: def.isAi && settings.enableDiscourseContext !== false,
                ...(segmentIds ? {segmentIds} : {}),
                signal,
                initialTranslations: initial,
                batchConcurrency,
                ...(def.batchLimits ? {batchLimits: def.batchLimits} : {}),
                retryBackoff: {maxWaitMs: 120_000, maxDurationMs: 360_000},
                onSegment: value => segment(value.id, value.translation),
                onProgress: value => progress({phase: t('正在翻译', 'Translating'), ...value}),
                onRetry: value => progress({phase: t(
                    `服务繁忙，${Math.ceil(value.delayMs / 1000)} 秒后重试`,
                    `Service busy, retrying in ${Math.ceil(value.delayMs / 1000)}s`,
                )}),
            });
        },
        async export(document, translations, settings, signal, progress) {
            signal.throwIfAborted();
            progress({phase: t('正在生成译文 PDF', 'Generating translated PDF')});
            let lease: ReturnType<typeof acquirePdfDocument> | undefined;
            const ensureLease = () => {
                if (!lease && document.binary?.kind === 'pdf') {
                    lease = acquirePdfDocument(document.binary.bytes);
                    void lease.promise.catch(() => undefined);
                }
            };
            const blockRasterizer = typeof globalThis.document === 'undefined' ? undefined : rasterizePdfBlockPatch;
            const pageRange = normalizePdfPageRange(settings.pageRange);
            try {
                const result = await createDocumentDownload(document, translations, settings.output, {
                    signal,
                    pdfVectorLayout: true,
                    pdfQualityPreset: settings.pdfQualityPreset ?? 'balanced',
                    ...(pageRange ? {pdfPageRange: pageRange} : {}),
                    pdfBlockColorSampler: async input => {
                        ensureLease();
                        return samplePdfPageBlockColors(input);
                    },
                    ...(blockRasterizer ? {pdfBlockRasterizer: blockRasterizer} : {}),
                    pdfPageRasterizer: async input => {
                        ensureLease();
                        return rasterizePdfTranslationPage(input);
                    },
                    pdfReadingRenderer: async function* (input) {
                        ensureLease();
                        yield* renderPdfReadingPages(input);
                    },
                    pdfReadingRasterizer: async function* (input) {
                        ensureLease();
                        yield* rasterizePdfReadingPages(input);
                    },
                    pdfFontLoader: fontLoader,
                    ...(settings.pdfPresentation ? {pdfPresentation: settings.pdfPresentation} : {}),
                    onPdfProgress: value => progress({
                        phase: value.phase === 'saving'
                            ? t('正在保存 PDF', 'Saving PDF')
                            : t('正在生成译文 PDF', 'Generating translated PDF'),
                        completed: value.completedPages, total: value.totalPages,
                    }),
                });
                signal.throwIfAborted();
                return typeof result.data === 'string' ? new TextEncoder().encode(result.data) : result.data;
            } finally {lease?.release();}
        },
        selection(text, settings, signal) {return createZoteroTranslator(settings, options).selection(text, signal);},
        release(document) {
            if (document.binary?.kind === 'pdf') {
                releasePdfDocument(document.binary.bytes);
                document.binary.bytes = new Uint8Array(0);
            }
        },
    };
}
