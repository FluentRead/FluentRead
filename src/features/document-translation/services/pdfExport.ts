/**
 * @file src/features/document-translation/services/pdfExport.ts
 * 文件职责：负责已翻译 PDF 文档的导出编排，通过可插拔策略注册表协调原版左右对照、矢量原版译页、扫描页背景修复叠加、阅读重排矢量裁切与光栅回退，并写入分组不可见 Unicode 检索层、溢出续页与目录书签。
 * 主要内容：按页码范围筛选与零孤儿延迟原页嵌入，使用单一共享 PDFObjectCopier 与资源裁剪器消除死字体与孤儿流，复用文档级单例批注外观流并把不可见检索层压缩为分组 BT/ET 块，在最终序列化前主动释放源文档 AST 与嵌入缓存以降低内存峰值。
 * 模块边界：仅承担 PDF 二进制导出编排与通用写入工具，不执行 PDF.js 解析或浏览器 Canvas 光栅化；光栅、取色、单块微图、背景修复与字体加载端口由调用方注入。
 */
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {pdfOverlayBlocks} from '../core/pdfBlockFit';
import type {PdfStripRect} from '../core/pdfContentStrip';
import {pdfFallbackBidiLine} from '../core/pdfFallbackBidi';
import type {PDFDict, PDFDocument} from 'pdf-lib';
import type {PdfReadingPlan} from '../core/pdfReadingPlan';
import {isBlockCoveredByFigureRect, type PdfTranslatedFigureImage} from '../core/pdfFigureImages';
import type {PdfReadingOutputPage} from '../core/pdfTextLayout';
import type {
    DocumentRenderMode,
    ParsedDocument,
    PdfDocumentPage,
} from '@/src/features/document-translation/core/document';
import {
    awaitDocumentRead,
    type PdfRasterTextItem,
} from './binaryShared';
import type {PreparedStrippedPage} from './pdfVectorEmbed';
import {
    filterPdfPagesByRange,
    type PdfExportExtendedOptions,
} from './pdf-export/pdfExportPresets';
import type {
    PdfPageExportStrategy,
} from './pdf-export/pdfExportStrategy';

const PDF_EXPORT_PREFETCH_WINDOW = 4;

type PdfRect = {x: number; y: number; width: number; height: number};

function clampStripRect(
    rect: PdfRect,
    boundary: PdfRect | undefined,
    contentWidth: number,
    contentHeight: number,
    padding: number,
): PdfRect | undefined {
    const left = Math.max(0, rect.x - padding, boundary ? boundary.x + 0.5 : 0);
    const top = Math.max(0, rect.y - padding, boundary ? boundary.y + 0.5 : 0);
    const right = Math.min(contentWidth, rect.x + rect.width + padding, boundary ? boundary.x + boundary.width - 0.5 : contentWidth);
    const bottom = Math.min(contentHeight, rect.y + rect.height + padding, boundary ? boundary.y + boundary.height - 0.5 : contentHeight);
    return right > left && bottom > top ? {x: left, y: top, width: right - left, height: bottom - top} : undefined;
}

function buildPrefetchedStripRequest(
    pageData: PdfDocumentPage,
    visibleTranslations: readonly string[],
    pageFigures: readonly PdfTranslatedFigureImage[] = [],
): {eraseRects: PdfStripRect[]; preservedRects: PdfStripRect[]} | undefined {
    const rotation = pageData.rotation ?? 0;
    const quarterTurn = rotation === 90 || rotation === 270;
    const contentWidth = quarterTurn ? pageData.height : pageData.width;
    const contentHeight = quarterTurn ? pageData.width : pageData.height;
    const overlays = pdfOverlayBlocks({...pageData, segmentIndexes: pageData.blocks.map(block => block.segmentIndex)})
        .flatMap(entry => {
            const {block} = entry;
            const translation = visibleTranslations[block.segmentIndex] || '';
            if (!translation.trim() || ![block.x, block.y, block.width, block.height, block.fontSize].every(Number.isFinite)) return [];
            if (pageFigures.some(fig => isBlockCoveredByFigureRect(block, fig.rect))) return [];
            const x = Math.max(0, Math.min(contentWidth - 1, block.x));
            const y = Math.max(0, Math.min(contentHeight - 1, block.y));
            return [{block, x, y}];
        });
    if (!overlays.length) return undefined;
    const overlaidSegmentIndexes = new Set(overlays.map(item => item.block.segmentIndex));
    const eraseRects: PdfStripRect[] = [];
    for (const item of overlays) {
        const rawRects = item.block.lines?.flatMap(line => line.runs?.length ? line.runs : [line]);
        const rects = rawRects?.length ? rawRects : [{x: item.x, y: item.y, width: item.block.width, height: item.block.height}];
        const boundary = item.block.cellBounds ?? item.block.panelBounds;
        const pad = item.block.kind === 'figure-text' ? Math.min(0.6, item.block.fontSize * 0.14) : 0.8;
        for (const rect of rects) {
            const stripRect = clampStripRect(rect, boundary, contentWidth, contentHeight, pad);
            if (!stripRect) continue;
            eraseRects.push({...stripRect, blockIndex: eraseRects.length});
        }
    }
    const preservedRects: PdfStripRect[] = [];
    for (const block of pageData.blocks) {
        if (overlaidSegmentIndexes.has(block.segmentIndex)) continue;
        const rawRects = block.lines?.flatMap(line => line.runs?.length ? line.runs : [line]);
        const rects = rawRects?.length ? rawRects : [block];
        for (const rect of rects) {
            if (rect.width > 0 && rect.height > 0) {
                preservedRects.push({x: rect.x, y: rect.y, width: rect.width, height: rect.height});
            }
        }
    }
    return {eraseRects, preservedRects};
}

function stripPrefetchKey(
    pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
    eraseRects: readonly PdfStripRect[],
    preservedRects: readonly PdfStripRect[],
): string {
    const serialize = (rects: readonly PdfStripRect[]) => rects.map(rect => `${rect.x},${rect.y},${rect.width},${rect.height},${rect.blockIndex ?? ''}`).join(';');
    return `${pageData.rotation ?? 0}|${pageData.sourceRotation ?? 0}|${serialize(eraseRects)}|${serialize(preservedRects)}`;
}

export async function renderPdf(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: PdfExportExtendedOptions,
    customStrategies?: readonly PdfPageExportStrategy[],
): Promise<Uint8Array> {
    let exportWorkerPool: import('./pdfLayoutWorkerPool').PdfComputeWorkerPool | undefined;
    const disposeExportWorkerPool = () => {
        exportWorkerPool?.dispose();
        exportWorkerPool = undefined;
    };
    try {
        return await renderPdfInternal(
            document,
            translations,
            mode,
            options,
            customStrategies,
            async () => {
                const {createPdfComputeWorkerPool} = await import('./pdfLayoutWorkerPool');
                exportWorkerPool = createPdfComputeWorkerPool();
                return exportWorkerPool;
            },
            disposeExportWorkerPool,
        );
    } finally {
        disposeExportWorkerPool();
    }
}

async function renderPdfInternal(
    document: ParsedDocument,
    translations: readonly string[],
    mode: DocumentRenderMode,
    options: PdfExportExtendedOptions,
    customStrategies: readonly PdfPageExportStrategy[] | undefined,
    acquireWorkerPool: () => Promise<import('./pdfLayoutWorkerPool').PdfComputeWorkerPool>,
    disposeExportWorkerPool: () => void,
): Promise<Uint8Array> {
    const binary = document.binary as Extract<NonNullable<ParsedDocument['binary']>, {kind: 'pdf'}>;
    const [
        {
            PDFDocument, PDFDict, EncryptedPDFError, PDFHexString, PDFString, PDFName,
            pushGraphicsState, popGraphicsState, setTextRenderingMode, setTextMatrix,
            TextRenderingMode, beginText, endText, setFontAndSize, showText,
        },
        {createPdfPageStrategyRegistry, createPdfSourceEmbedder},
    ] = await Promise.all([
        import('pdf-lib'),
        import('./pdf-export/pdfExportStrategy'),
    ]);
    options.signal?.throwIfAborted();
    const outputPdf = await PDFDocument.create();
    outputPdf.setTitle(`${document.fileName} - FluentRead`);
    outputPdf.setProducer('FluentRead document translation');

    const selectedPages = filterPdfPagesByRange(binary.pages, options.pdfPageRange);
    const totalPages = selectedPages.length;
    options.onPdfProgress?.({phase: 'rendering', completedPages: 0, totalPages});
    // 按 16ms 时间片让出主线程：既保持进度条绘制与取消响应，又避免浏览器 4ms 定时器钳位放大空转耗时。
    let lastYieldAt = performance.now();
    const forceYieldToBrowser = async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        lastYieldAt = performance.now();
    };
    const yieldToBrowser = async () => {
        if (performance.now() - lastYieldAt >= 16) await forceYieldToBrowser();
    };
    await forceYieldToBrowser();
    options.signal?.throwIfAborted();
    // 默认下载与原版对照阅读一致，一张原页对应一张译页；重排续页仅供显式阅读导出或无原版端口时使用。
    const readingExport = options.pdfPresentation === 'readable'
        ? Boolean(options.pdfReadingRenderer || options.pdfReadingRasterizer || options.pdfVectorLayout)
        : Boolean((options.pdfReadingRenderer || options.pdfReadingRasterizer) && !options.pdfPageRasterizer && !options.pdfVectorLayout);
    // 标准 PDF 页标签把新增续页与原文页关联；查看器导航与外部验收都无需猜测插页后的物理页码。
    const layoutPageLabels: Array<number | PDFDict> = [];
    const labelLayoutPage = (label: string) => layoutPageLabels.push(outputPdf.getPageCount() - 1, outputPdf.context.obj({P: PDFHexString.fromText(label)}));
    const figuresByPage = new Map<number, PdfTranslatedFigureImage[]>();
    for (const figure of Object.values(options.pdfFigureImages ?? {})) {
        if (figure.unchanged || !figure.bytes.length) continue;
        const list = figuresByPage.get(figure.pageNumber);
        if (list) list.push(figure);
        else figuresByPage.set(figure.pageNumber, [figure]);
    }
    const figureSearchTextItems = (figures: readonly PdfTranslatedFigureImage[]): PdfRasterTextItem[] => {
        const items: PdfRasterTextItem[] = [];
        for (const figure of figures) {
            if (!(figure.width > 0) || !(figure.height > 0)) continue;
            const scaleX = figure.rect.width / figure.width;
            const scaleY = figure.rect.height / figure.height;
            for (const line of figure.lines) {
                const text = line.translatedText.trim();
                if (line.skipped || !text) continue;
                const width = Math.max(1, (line.bbox.x1 - line.bbox.x0) * scaleX);
                const height = Math.max(1, (line.bbox.y1 - line.bbox.y0) * scaleY);
                items.push({
                    segmentIndex: -1,
                    text,
                    x: figure.rect.x + line.bbox.x0 * scaleX,
                    y: figure.rect.y + line.bbox.y0 * scaleY,
                    width,
                    fontSize: Math.max(3, Math.min(24, height * 0.85)),
                });
            }
        }
        return items;
    };
    const changedPages = selectedPages.map(page =>
        (figuresByPage.get(page.pageNumber)?.length ?? 0) > 0
        || page.segmentIndexes.some(segmentIndex =>
            hasDistinctTranslation(document.segments[segmentIndex]?.source ?? '', translations[segmentIndex])));
    const needsSource = mode === 'bilingual' || changedPages.some(changed => !changed);
    const shouldLoadSource = needsSource || Boolean(options.pdfVectorLayout);
    let sourcePdf: PDFDocument | undefined;
    if (shouldLoadSource) {
        try {sourcePdf = await awaitDocumentRead(PDFDocument.load(binary.bytes), options.signal);}
        catch (error) {
            options.signal?.throwIfAborted();
            // 纯译文光栅原本无需 pdf-lib 读取原页；已由 PDF.js 打开的受保护文件不能因可选目录提取而失去下载能力。
            // 锁定的 pdf-lib 1.17.1 用 ES5 Error 继承，EncryptedPDFError 的 instanceof 不成立；只匹配该构造器的完整固定消息。
            if (needsSource || !(error instanceof Error) || error.message !== new EncryptedPDFError().message) throw error;
        }
    }
    options.signal?.throwIfAborted();
    const {createPdfExportOutline} = await import('./pdfOutline');
    const outline = createPdfExportOutline(sourcePdf, outputPdf, document, translations);
    const rawSourceEmbedder = sourcePdf
        ? createPdfSourceEmbedder(sourcePdf, outputPdf, options.pdfVectorLayout ? {workerPool: await acquireWorkerPool()} : undefined)
        : undefined;
    const prefetchedStrips = new Map<number, {key: string; promise: Promise<PreparedStrippedPage | undefined>}>();
    let sourceEmbedder = rawSourceEmbedder && options.pdfVectorLayout
        ? {
            ...rawSourceEmbedder,
            prepareStrippedPageAsync(
                pageNumber: number,
                pageData: Pick<PdfDocumentPage, 'rotation' | 'sourceRotation'>,
                eraseRects: readonly PdfStripRect[],
                preservedRects: readonly PdfStripRect[],
                signal?: AbortSignal,
            ) {
                const cached = prefetchedStrips.get(pageNumber);
                if (cached && cached.key === stripPrefetchKey(pageData, eraseRects, preservedRects)) {
                    prefetchedStrips.delete(pageNumber);
                    return cached.promise;
                }
                return rawSourceEmbedder.prepareStrippedPageAsync(pageNumber, pageData, eraseRects, preservedRects, signal);
            },
            releasePageDecodeCache(pageNumber?: number) {
                if (pageNumber === undefined) prefetchedStrips.clear();
                else prefetchedStrips.delete(pageNumber);
                rawSourceEmbedder.releasePageDecodeCache(pageNumber);
            },
        }
        : rawSourceEmbedder;
    const embedImage = async (data: Uint8Array, format?: 'png' | 'jpeg') => {
        options.signal?.throwIfAborted();
        const jpeg = format === 'jpeg' || (data[0] === 0xff && data[1] === 0xd8);
        // pdf-lib 的 JPEG 读取器按整个 buffer 建 DataView；只在外部端口传入切片时复制。
        const bytes = jpeg && (data.byteOffset || data.byteLength !== data.buffer.byteLength) ? data.slice() : data;
        const image = await (jpeg ? outputPdf.embedJpg(bytes) : outputPdf.embedPng(bytes));
        options.signal?.throwIfAborted();
        // PNG 兼容端口也逐页释放解码像素；JPEG 直接引用浏览器编码数据，不再解码并压缩 RGB。
        await image.embed();
        options.signal?.throwIfAborted();
        return image;
    };

    // 导出进行中页面可能释放已解析的片段；找不到片段时按“没有原文”处理，不能让下载中断。
    const visibleTranslations = translations.map((translation, segmentIndex) =>
        hasDistinctTranslation(document.segments[segmentIndex]?.source ?? '', translation) ? translation : '');
    // 延迟到需要文字页时加载；没有变化的双语文档只复制原页，不准备字体。
    let loadedFontData: {primary: Uint8Array; fallbacks: Uint8Array[]; supportedSets: ReadonlySet<number>[]} | undefined;
    let readingFont: Awaited<ReturnType<typeof import('./pdfReadingFont')['embedPdfReadingFont']>> | undefined;
    let readingFontLoadFailed = false;
    let readingFontLoadError: unknown;
    const ensureReadingFontData = async () => {
        if (readingFontLoadFailed) throw readingFontLoadError;
        if (!loadedFontData) {
            try {
                const {getPdfFontSupportedSet, loadPdfReadingFontBytes} = await import('./pdfReadingFont');
                const primary = await awaitDocumentRead((options.pdfFontLoader ?? loadPdfReadingFontBytes)(options.signal), options.signal);
                options.signal?.throwIfAborted();
                const fallbacks: Uint8Array[] = [];
                if (options.pdfFallbackFontLoaders?.length) {
                    for (const loader of options.pdfFallbackFontLoaders) {
                        options.signal?.throwIfAborted();
                        try {
                            fallbacks.push(await awaitDocumentRead(loader(options.signal), options.signal));
                        } catch {
                            options.signal?.throwIfAborted();
                        }
                    }
                }
                const supportedSets: ReadonlySet<number>[] = [await getPdfFontSupportedSet(primary, options.signal)];
                for (const fb of fallbacks) supportedSets.push(await getPdfFontSupportedSet(fb, options.signal));
                loadedFontData = {primary, fallbacks, supportedSets};
            } catch (error) {
                // 一份离线导出只尝试一次字体；后续原页直接复用 Canvas 降级，不能逐页重复等待全部 CDN。
                readingFontLoadFailed = true;
                readingFontLoadError = error;
                throw error;
            }
        }
        return loadedFontData;
    };
    const canSupportReadingText = async (text: string): Promise<boolean> => {
        const [{findUnsupportedFontReason}, data] = await Promise.all([
            import('./pdfReadingFont'),
            ensureReadingFontData(),
        ]);
        return findUnsupportedFontReason(text, data.supportedSets) === null;
    };
    const prepareReadingFont = async () => {
        if (!readingFont) {
            const data = await ensureReadingFontData();
            const {embedPdfReadingFont} = await import('./pdfReadingFont');
            readingFont = await awaitDocumentRead(embedPdfReadingFont(outputPdf, data.primary, options.signal, data.fallbacks), options.signal);
            await yieldToBrowser();
            options.signal?.throwIfAborted();
        }
        return readingFont;
    };
    // 光栅层已经承载真实字形；不可见层使用独立 ToUnicode 映射保全任何 Unicode，普通原版导出不必联网下载字体。
    // 这个 CID 字体只能用于 Invisible 模式；可见全文续页仍使用经过字形校验的真实开放字体。
    type SelectableFont = {font: ReturnType<typeof outputPdf.context.register>; unicode: ReturnType<typeof outputPdf.context.register>; descendant: ReturnType<typeof outputPdf.context.register>;
        defaultWidth: number; characters: Map<string, number>; names: WeakMap<ReturnType<typeof outputPdf.addPage>, ReturnType<ReturnType<typeof outputPdf.addPage>['node']['newFontDictionary']>>};
    const selectableFonts = new Map<boolean, SelectableFont>();
    const fallbackText = (text: string, bidi = false) => {
        let resource = selectableFonts.get(bidi);
        if (!resource) {
            const fontName = bidi ? 'FluentReadBidiSourceText' : 'FluentReadSourceText', defaultWidth = bidi ? 500 : 1000;
            const unicode = outputPdf.context.register(outputPdf.context.flateStream(''));
            const descriptor = outputPdf.context.register(outputPdf.context.obj({Type: 'FontDescriptor', FontName: fontName,
                Flags: 4, FontBBox: [0, -200, 1000, 900], ItalicAngle: 0, Ascent: 900, Descent: -200, CapHeight: 700, StemV: 80}));
            const descendant = outputPdf.context.register(outputPdf.context.obj({Type: 'Font', Subtype: 'CIDFontType2', BaseFont: fontName,
                CIDSystemInfo: {Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0}, FontDescriptor: descriptor, CIDToGIDMap: 'Identity', DW: defaultWidth}));
            const font = outputPdf.context.register(outputPdf.context.obj({Type: 'Font', Subtype: 'Type0', BaseFont: fontName,
                Encoding: 'Identity-H', DescendantFonts: [descendant], ToUnicode: unicode}));
            resource = {font, unicode, descendant, defaultWidth, characters: new Map(), names: new WeakMap()}; selectableFonts.set(bidi, resource);
        }
        let hex = '';
        // PDF.js 会过滤独立 Cf 字形；将连接符等格式字符与相邻字符放入同一个 CID，保全组合表情及文字语义。
        for (const character of text.match(/\p{Cf}*[\s\S]\p{Cf}*/gu)!) {
            let code = resource.characters.get(character);
            if (code === undefined) {
                if (resource.characters.size >= 65_535) throw new Error('PDF 原文包含过多独立字形，无法保全搜索文字');
                code = resource.characters.size + 1; resource.characters.set(character, code);
            }
            hex += code.toString(16).padStart(4, '0');
        }
        return {encoded: PDFHexString.of(hex), resource};
    };
    const validRasterTextItem = (item: PdfRasterTextItem, width: number, height: number) => typeof item.text === 'string' && Boolean(item.text.trim())
        && [item.x, item.y, item.width, item.fontSize].every(Number.isFinite) && item.width > 0 && item.fontSize > 0
        && item.x >= 0 && item.y >= 0 && item.x < width && item.y < height;
    const drawSelectableLayout = async (target: ReturnType<typeof outputPdf.addPage>, pageData: PdfDocumentPage, painted: PdfRasterTextItem[], offsetX: number) => {
        const rotation = pageData.rotation ?? 0;
        const contentHeight = rotation === 90 || rotation === 270 ? pageData.width : pageData.height;
        const contentWidth = rotation === 90 || rotation === 270 ? pageData.height : pageData.width;
        const validPainted = painted.filter(item => validRasterTextItem(item, contentWidth, contentHeight));
        // 只排除光栅端口实际擦除并绘制过的源块；非法几何或无绘制行的块仍保留原字符。
        const paintedBySegment = new Map<number, PdfRasterTextItem[]>();
        for (const item of validPainted) {
            const lines = paintedBySegment.get(item.segmentIndex);
            if (lines) lines.push(item); else paintedBySegment.set(item.segmentIndex, [item]);
        }
        const ordered = pageData.blocks.map((block, index) => {
            const translated = block.segmentIndex >= 0 ? paintedBySegment.get(block.segmentIndex) : undefined;
            const source = document.segments[block.segmentIndex]?.source ?? block.source ?? '';
            const sourceItems: PdfRasterTextItem[] = (block.lines?.length ? block.lines : [{...block, text: source}])
                .map(line => ({segmentIndex: block.segmentIndex, text: line.text, x: line.x, y: line.y, width: line.width, fontSize: line.fontSize ?? block.fontSize}));
            return {order: block.readingOrder ?? index, items: translated ?? sourceItems};
        }).sort((left, right) => left.order - right.order).flatMap(value => value.items);
        const knownIndexes = new Set(pageData.blocks.map(block => block.segmentIndex));
        ordered.push(...validPainted.filter(item => !knownIndexes.has(item.segmentIndex)));
        const validItems = ordered.filter(item => validRasterTextItem(item, contentWidth, contentHeight));
        if (!validItems.length) return;
        // 将整页不可见检索文字合入单一 q / 3 Tr / BT ... ET / Q 组，仅通过 Tm 切换位置，大幅压缩内容流算子。
        target.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible), beginText());
        let activeFontName: ReturnType<ReturnType<typeof outputPdf.addPage>['node']['newFontDictionary']> | undefined;
        let processed = 0;
        try {
            for (const item of validItems) {
                options.signal?.throwIfAborted();
                const text = item.text.replace(/[\r\n\t]/gu, ' ');
                // CID 字形为 1pt 计量；分别缩放行宽和行高，避免极端字号先乘字符数而溢出。
                const candidate = item.direction && paintedBySegment.get(item.segmentIndex)?.length === 1
                    ? pdfFallbackBidiLine(item.text, visibleTranslations[item.segmentIndex] ?? '') : undefined;
                const baseScale = item.width / Array.from(text).length;
                const bidi = candidate?.direction === item.direction && candidate && Number.isFinite(baseScale / candidate.advance) ? candidate : undefined;
                // 新半 em 字宽与 X 轴逆缩放共同保留原有均匀槽起点及总 advance；不声称真实 Canvas 逐字形几何。
                const scale = baseScale / (bidi?.advance ?? 1);
                const baseline = contentHeight - item.y - item.fontSize * 0.9;
                // 先将该行的真实左上角映射到旋转后的页，再沿行方向精确匹配光栅绘制宽度。
                const matrix = rotation === 90 ? [0, -scale, item.fontSize, 0, offsetX + baseline, pageData.height - item.x]
                    : rotation === 180 ? [-scale, 0, 0, -item.fontSize, offsetX + pageData.width - item.x, pageData.height - baseline]
                        : rotation === 270 ? [0, scale, -item.fontSize, 0, offsetX + pageData.width - baseline, item.x]
                            : [scale, 0, 0, item.fontSize, offsetX + item.x, baseline];
                const {encoded, resource} = fallbackText(bidi?.visualText ?? text, Boolean(bidi));
                let name = resource.names.get(target);
                if (!name) {name = target.node.newFontDictionary(bidi ? 'FluentReadBidiSourceText' : 'FluentReadSourceText', resource.font); resource.names.set(target, name);}
                if (activeFontName !== name) {
                    target.pushOperators(setFontAndSize(name, 1));
                    activeFontName = name;
                }
                target.pushOperators(setTextMatrix(...matrix as [number, number, number, number, number, number]), showText(encoded));
                if (++processed % 32 === 0) {await yieldToBrowser(); options.signal?.throwIfAborted();}
            }
        } finally {
            target.pushOperators(endText(), popGraphicsState());
        }
    };
    // 按原页缓存已排序的源文本 run，避免一页拆分多张重排续页时重复排序与展平 blocks。
    type SourceRun = {segmentIndex: number; text: string; x: number; y: number; width: number; height: number; fontSize: number};
    const sourceRunsByPage = new WeakMap<PdfDocumentPage, SourceRun[]>();
    const getPageSourceRuns = (pageData: PdfDocumentPage): SourceRun[] => {
        let runs = sourceRunsByPage.get(pageData);
        if (!runs) {
            runs = pageData.blocks.map((block, index) => ({block, order: block.readingOrder ?? index}))
                .sort((left, right) => left.order - right.order).flatMap(({block}) => (block.lines?.length
                ? block.lines.flatMap(line => (line.runs?.length ? line.runs : [line]).map(run => ({...run, fontSize: run.fontSize ?? line.fontSize ?? block.fontSize})))
                : [{...block, text: document.segments[block.segmentIndex]?.source ?? block.source ?? ''}])
                .map(run => ({...run, segmentIndex: block.segmentIndex})));
            sourceRunsByPage.set(pageData, runs);
        }
        return runs;
    };
    const readingRegionText = (pageData: PdfDocumentPage, items: PdfReadingOutputPage['items']): PdfRasterTextItem[] => {
        const sourceRuns = getPageSourceRuns(pageData);
        const projected: PdfRasterTextItem[] = [];
        for (const item of items) {
            if (item.kind !== 'region') continue;
            const rect = item.sourceRect;
            if (!(rect.width > 0) || !(rect.height > 0)) continue;
            const scaleX = item.width / rect.width, scaleY = item.height / rect.height;
            for (const run of sourceRuns) {
                if (!run.text || ![run.x, run.y, run.width, run.height, run.fontSize].every(Number.isFinite) || run.width <= 0 || run.height <= 0) continue;
                // 一个字形只归属于包含其中心的条带；跨页边界采用半开区间，既不重复也不丢掉压线文字。
                const centerY = run.y + run.height / 2;
                if (centerY < rect.y || centerY >= rect.y + rect.height) continue;
                const characters = Array.from(run.text), advance = run.width / characters.length;
                const selected = characters.map((text, index) => ({text, index})).filter(({index}) => {
                    const centerX = run.x + (index + 0.5) * advance;
                    return centerX >= rect.x && centerX < rect.x + rect.width;
                });
                if (!selected.length) continue;
                projected.push({segmentIndex: run.segmentIndex, text: selected.map(value => value.text).join(''),
                    x: item.x + (run.x + selected[0].index * advance - rect.x) * scaleX,
                    y: item.y + (run.y - rect.y) * scaleY,
                    width: selected.length * advance * scaleX, fontSize: run.fontSize * scaleY});
            }
        }
        return projected;
    };
    const appendRasterReadingPages = async (pageData: PdfDocumentPage, plan: PdfReadingPlan, requireText = false) => {
        let generatedPages = 0;
        // 整页光栅续页默认采用自适应 JPEG，规避 pdf-lib embedPng 去除行预测器后的数倍体积膨胀。
        for await (const rendered of options.pdfReadingRasterizer!({...pageData, sourceBytes: binary.bytes, translations: visibleTranslations,
            ...(options.pdfFigureImages ? {pdfFigureImages: options.pdfFigureImages} : {}),
            signal: options.signal, plan, imageFormat: 'jpeg',
            ...(options.pdfQualityPreset ? {pdfQualityPreset: options.pdfQualityPreset} : {})})) {
            options.signal?.throwIfAborted();
            const text = [...(rendered.textItems ?? []), ...readingRegionText(pageData, rendered.items ?? [])];
            if (requireText) {
                const reported = (rendered.textItems ?? []).filter(item => validRasterTextItem(item, rendered.width, rendered.height));
                const missingText = rendered.items?.some(item => item.kind === 'text' && item.text.trim()
                    && !reported.some(value => value.text === item.text));
                // 完整公式/插图可以独占一页且没有字符；只有真实阅读计划中的有效原图条带才能作为纯图页。
                const imageOnly = rendered.items?.some(item => item.kind === 'region' && item.width > 0 && item.height > 0
                    && item.sourceRect.width > 0 && item.sourceRect.height > 0 && plan.entries.some(entry => entry.kind === 'region'
                        && item.sourceRect.x >= entry.sourceRect.x - 0.000001 && item.sourceRect.y >= entry.sourceRect.y - 0.000001
                        && item.sourceRect.x + item.sourceRect.width <= entry.sourceRect.x + entry.sourceRect.width + 0.000001
                        && item.sourceRect.y + item.sourceRect.height <= entry.sourceRect.y + entry.sourceRect.height + 0.000001));
                if (missingText || (!reported.some(item => item.text.trim()) && !imageOnly)) throw new Error('PDF 续页光栅端口未提供可搜索文字，已停止不完整导出');
            }
            const image = await embedImage(rendered.bytes, rendered.format);
            const page = outputPdf.addPage([rendered.width, rendered.height]);
            outline.readingPage(pageData, page, rendered.items?.filter(item => item.kind === 'text') ?? rendered.textItems ?? []);
            page.drawImage(image, {x: 0, y: 0, width: rendered.width, height: rendered.height});
            if (text.length) await drawSelectableLayout(page, {...pageData, rotation: 0, width: rendered.width, height: rendered.height, blocks: []}, text, 0);
            generatedPages += 1;
            await yieldToBrowser();
            options.signal?.throwIfAborted();
        }
        if (requireText && !generatedPages) throw new Error('PDF 光栅端口没有生成完整译文续页，已停止不完整导出');
    };

    const scheduleVectorPrefetch = (startIndex: number) => {
        if (!rawSourceEmbedder || !options.pdfVectorLayout || readingExport) return;
        const limit = Math.min(totalPages, startIndex + PDF_EXPORT_PREFETCH_WINDOW);
        for (let target = startIndex; target < limit; target += 1) {
            const targetPage = selectedPages[target];
            if (!changedPages[target] || prefetchedStrips.has(targetPage.pageNumber) || options.signal?.aborted) continue;
            const request = buildPrefetchedStripRequest(targetPage, visibleTranslations, figuresByPage.get(targetPage.pageNumber) ?? []);
            if (!request) continue;
            const promise = rawSourceEmbedder.prepareStrippedPageAsync(
                targetPage.pageNumber,
                targetPage,
                request.eraseRects,
                request.preservedRects,
                options.signal,
            );
            void promise.catch(() => undefined);
            prefetchedStrips.set(targetPage.pageNumber, {
                key: stripPrefetchKey(targetPage, request.eraseRects, request.preservedRects),
                promise,
            });
        }
    };
    const registry = createPdfPageStrategyRegistry(customStrategies);
    try {
        for (const [index, pageData] of selectedPages.entries()) {
            options.signal?.throwIfAborted();
            scheduleVectorPrefetch(index);
            const pageChanged = changedPages[index];
            const pageFigures = figuresByPage.get(pageData.pageNumber) ?? [];
            const gap = Math.max(8, Math.min(24, pageData.width * 0.025));
            const offsetX = mode === 'bilingual' && !readingExport ? pageData.width + gap : 0;
            await registry.renderPage({
                document,
                sourceBytes: binary.bytes,
                outputPdf,
                pageData,
                translations,
                visibleTranslations,
                mode,
                readingExport,
                pageChanged,
                offsetX,
                gap,
                options,
                pageFigures,
                figureSearchTextItems: figureSearchTextItems(pageFigures),
                sourceEmbedder,
                getOriginalSource: () => sourceEmbedder?.embedOriginalPage(pageData.pageNumber),
                canSupportReadingText,
                prepareReadingFont,
                embedImage,
                labelLayoutPage,
                recordLayoutOutline: (pData, page, x) => outline.layoutPage(pData, page, x),
                recordReadingOutline: (pData, page, items) => outline.readingPage(pData, page, items),
                appendRasterReadingPages,
                drawSelectableLayout,
                readingRegionText,
                yieldToBrowser,
            });
            if (prefetchedStrips.delete(pageData.pageNumber)) {
                rawSourceEmbedder?.releasePageDecodeCache(pageData.pageNumber);
            }
            options.onPdfProgress?.({phase: 'rendering', completedPages: index + 1, totalPages});
            await yieldToBrowser();
        }
    } finally {
        prefetchedStrips.clear();
    }
    options.signal?.throwIfAborted();
    options.onPdfProgress?.({phase: 'saving', completedPages: totalPages, totalPages});
    await forceYieldToBrowser();
    options.signal?.throwIfAborted();
    outline.write();
    if (layoutPageLabels.length) outputPdf.catalog.set(PDFName.of('PageLabels'), outputPdf.context.obj({Nums: layoutPageLabels}));
    for (const [bidi, {unicode, descendant, defaultWidth, characters}] of selectableFonts) {
        // 合并 CID 仍使用原先每码点的 advance，避免修复复制文本时挪动搜索/选择的行几何。
        const widths = [...characters].flatMap(([character, code]) => {
            const length = Array.from(character).length;
            return length > 1 ? [code, [defaultWidth * length]] : [];
        });
        if (widths.length) outputPdf.context.lookup(descendant, PDFDict).set(PDFName.of('W'), outputPdf.context.obj(widths));
        const pairs = [...characters].map(([character, code]) => `<${code.toString(16).padStart(4, '0')}> <${PDFHexString.fromText(character).asString().slice(4)}>`);
        const groups: string[] = [];
        for (let index = 0; index < pairs.length; index += 100) {
            const chunk = pairs.slice(index, index + 100);
            groups.push(`${chunk.length} beginbfchar\n${chunk.join('\n')}\nendbfchar`);
        }
        outputPdf.context.assign(unicode, outputPdf.context.flateStream(`/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /${bidi ? 'FluentReadBidiSourceUnicode' : 'FluentReadSourceUnicode'} def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${groups.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`));
    }
    // 序列化最终字节前释放源 PDF 解析树、copier 映射表与 Stripping Worker 池，避免与 outputPdf.save() 叠加内存峰值。
    disposeExportWorkerPool();
    sourceEmbedder?.releasePageDecodeCache();
    sourceEmbedder = undefined;
    sourcePdf = undefined;
    const bytes = await awaitDocumentRead(outputPdf.save({useObjectStreams: true, objectsPerTick: 250}), options.signal);
    options.signal?.throwIfAborted();
    return bytes;
}
