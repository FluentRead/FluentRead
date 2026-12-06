/**
 * @file src/features/document-translation/ui/pdfWorkspaceModel.ts
 * 文件职责：为文档与 PDF 工作区提供可插拔的纯模型、策略描述符与状态推导，解耦 DocumentApp 的扫描画像、页码范围、导出预设、格式阅读器能力、结构化解析错误分类与工具栏拆分按钮菜单状态。
 * 主要内容：分析原生/扫描/混合/乱码 PDF 页面构成（同时兼容新 classification/ocrRegions 与旧 scanned 契约）；解析并校验自定义页码范围以复用现有 segmentIds/pageIndexes 翻译端口；提供可插拔的导出画质预设描述符、阅读器能力注册表与翻译/下载拆分按钮菜单可见性与可用性推导；将密码保护、损坏与资源缺失等 PDF 异常归类为可本地化的用户提示键。
 * 模块边界：纯 TypeScript 推导与描述符注册表，不访问 DOM、Vue 响应式、存储、网络或二进制编码；文案通过 pdfWorkspace i18n 键输出，具体渲染与任务执行由上层组件和工作流负责。
 */
import type {PdfWorkspaceMessageKey} from '@/src/core/i18n/messages/pdfWorkspace';
import type {DocumentFormat, ParsedDocument, PdfDocumentPage} from '../core/document';
import {isRichDocumentFormat, isSubtitleDocumentFormat} from './presentation';

export type PdfPageClassification = 'native' | 'scanned' | 'hybrid' | 'garbled-text' | 'blank';

export interface PdfOcrRegionCandidate {
    readonly id: string;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly reason: 'embedded-image' | 'garbled-glyphs' | 'full-page';
}

type ClassifiedPdfPage = PdfDocumentPage & {
    readonly classification?: PdfPageClassification;
    readonly ocrRegions?: readonly PdfOcrRegionCandidate[];
};

export interface PdfScanProfile {
    readonly kind: 'native' | 'scanned' | 'hybrid' | 'garbled' | 'blank';
    readonly totalPages: number;
    readonly nativePages: number;
    readonly scannedPages: number;
    readonly hybridPages: number;
    readonly garbledPages: number;
    readonly blankPages: number;
    readonly ocrRecognizedPages: number;
    readonly pendingOcrPages: number;
}

/** 判断单个 PDF 页是否适合/需要触发 OCR（扫描、乱码、已 OCR 校订或含内嵌图待补识的混合页）。 */
export function isPdfPageOcrEligible(page: PdfDocumentPage | null | undefined): boolean {
    if (!page) return false;
    const classified = page as ClassifiedPdfPage;
    return Boolean(
        page.scanned
        || page.ocrRecognized
        || classified.classification === 'scanned'
        || classified.classification === 'garbled-text'
        || (classified.classification === 'hybrid' && classified.ocrRegions?.length),
    );
}

/** 根据页面分类与遗留 scanned 标记综合推导 PDF 扫描画像，为工作区模型与策略判定提供结构依据。 */
export function analyzePdfScanProfile(document: ParsedDocument | null | undefined): PdfScanProfile | null {
    if (document?.binary?.kind !== 'pdf') return null;
    const pages = document.binary.pages as readonly ClassifiedPdfPage[];
    const totalPages = pages.length;
    let nativePages = 0;
    let scannedPages = 0;
    let hybridPages = 0;
    let garbledPages = 0;
    let blankPages = 0;
    let ocrRecognizedPages = 0;
    let pendingOcrPages = 0;

    for (const page of pages) {
        if (page.ocrRecognized) ocrRecognizedPages += 1;
        const classification = page.classification;
        if (classification === 'garbled-text') {
            garbledPages += 1;
            if (!page.ocrRecognized) pendingOcrPages += 1;
        } else if (classification === 'hybrid' || (!page.scanned && Boolean(page.ocrRegions?.length))) {
            hybridPages += 1;
            if (!page.ocrRecognized) pendingOcrPages += 1;
        } else if (classification === 'scanned' || page.scanned === true) {
            scannedPages += 1;
            if (page.scanned !== false) pendingOcrPages += 1;
        } else if (classification === 'blank' || (page.blocks.length === 0 && !page.ocrRecognized)) {
            blankPages += 1;
        } else {
            nativePages += 1;
        }
    }

    const ocrCandidates = scannedPages + hybridPages + garbledPages;
    const kind: PdfScanProfile['kind'] = totalPages === 0 || (blankPages === totalPages && ocrCandidates === 0)
        ? 'blank'
        : garbledPages > 0 && scannedPages === 0 && nativePages === 0 && hybridPages === 0
            ? 'garbled'
            : ocrCandidates === 0
                ? 'native'
                : nativePages === 0 && hybridPages === 0 && garbledPages === 0
                    ? 'scanned'
                    : 'hybrid';

    return {
        kind,
        totalPages,
        nativePages,
        scannedPages,
        hybridPages,
        garbledPages,
        blankPages,
        ocrRecognizedPages,
        pendingOcrPages,
    };
}

export type PdfTranslationScopeMode = 'all' | 'current' | 'range';

export interface ParsedPdfPageRange {
    readonly valid: boolean;
    readonly pages: readonly number[];
}

/** 解析类似 "1-5, 8, 10-12" 的页码范围表达式；严格校验边界并去重升序输出。 */
export function parsePdfPageRange(input: string, maxPage: number): ParsedPdfPageRange {
    if (!Number.isInteger(maxPage) || maxPage < 1) return {valid: false, pages: []};
    const trimmed = input.trim();
    if (!trimmed) return {valid: false, pages: []};
    const pages = new Set<number>();
    const parts = trimmed.split(/[,，\s]+/u).filter(Boolean);
    if (!parts.length) return {valid: false, pages: []};
    for (const part of parts) {
        const rangeMatch = /^(\d+)\s*[-–—~]\s*(\d+)$/u.exec(part);
        if (rangeMatch) {
            const start = Number(rangeMatch[1]);
            const end = Number(rangeMatch[2]);
            if (start < 1 || end < start || end > maxPage) return {valid: false, pages: []};
            for (let page = start; page <= end; page += 1) pages.add(page);
            continue;
        }
        if (!/^\d+$/u.test(part)) return {valid: false, pages: []};
        const single = Number(part);
        if (single < 1 || single > maxPage) return {valid: false, pages: []};
        pages.add(single);
    }
    return {valid: pages.size > 0, pages: [...pages].sort((a, b) => a - b)};
}

export interface PdfTranslationScopeResolution {
    readonly valid: boolean;
    readonly restricted: boolean;
    readonly pageNumbers: readonly number[];
    readonly pageIndexes: readonly number[];
    readonly segmentIds?: ReadonlySet<number>;
    readonly pendingOcrPageIndexes: readonly number[];
}

/** 将工作区翻译范围选择解析为翻译服务与 OCR 工作流可直接消费的 segmentIds 与 pageIndexes。 */
export function resolvePdfTranslationScope(
    document: ParsedDocument | null | undefined,
    mode: PdfTranslationScopeMode,
    currentPage: number,
    rangeInput: string,
): PdfTranslationScopeResolution {
    if (document?.binary?.kind !== 'pdf' || !document.binary.pages.length) {
        return {valid: true, restricted: false, pageNumbers: [], pageIndexes: [], pendingOcrPageIndexes: []};
    }
    const pages = document.binary.pages;
    if (mode === 'all') {
        const pageNumbers: number[] = [];
        const pageIndexes: number[] = [];
        const pendingOcrPageIndexes: number[] = [];
        for (let index = 0; index < pages.length; index += 1) {
            const page = pages[index];
            pageNumbers.push(page.pageNumber);
            pageIndexes.push(index);
            if (page.scanned) pendingOcrPageIndexes.push(index);
        }
        return {
            valid: true,
            restricted: false,
            pageNumbers,
            pageIndexes,
            pendingOcrPageIndexes,
        };
    }
    let selectedNumbers: readonly number[];
    if (mode === 'current') {
        const clamped = Math.max(1, Math.min(pages.length, Math.round(Number.isFinite(currentPage) ? currentPage : 1)));
        selectedNumbers = [clamped];
    } else {
        const parsed = parsePdfPageRange(rangeInput, pages.length);
        if (!parsed.valid) {
            return {valid: false, restricted: true, pageNumbers: [], pageIndexes: [], segmentIds: new Set(), pendingOcrPageIndexes: []};
        }
        selectedNumbers = parsed.pages;
    }
    const pageSet = new Set(selectedNumbers);
    const pageIndexes: number[] = [];
    const pendingOcrPageIndexes: number[] = [];
    const segmentIds = new Set<number>();
    pages.forEach((page, index) => {
        if (!pageSet.has(page.pageNumber)) return;
        pageIndexes.push(index);
        if (page.scanned) pendingOcrPageIndexes.push(index);
        for (const segmentId of page.segmentIndexes) segmentIds.add(segmentId);
    });
    return {
        valid: true,
        restricted: true,
        pageNumbers: selectedNumbers,
        pageIndexes,
        segmentIds,
        pendingOcrPageIndexes,
    };
}

export type PdfExportQualityPreset = 'compact' | 'balanced' | 'high-fidelity';

export interface PdfExportPresetDescriptor {
    readonly id: PdfExportQualityPreset;
    readonly labelKey: PdfWorkspaceMessageKey;
    readonly hintKey: PdfWorkspaceMessageKey;
}

/** 可插拔 PDF 导出画质与体积预设描述符：为下载面板提供一致的能力元数据。 */
export const PDF_EXPORT_PRESETS: readonly PdfExportPresetDescriptor[] = Object.freeze([
    {
        id: 'compact',
        labelKey: 'pdf.export.preset.compact',
        hintKey: 'pdf.export.preset.compactHint',
    },
    {
        id: 'balanced',
        labelKey: 'pdf.export.preset.balanced',
        hintKey: 'pdf.export.preset.balancedHint',
    },
    {
        id: 'high-fidelity',
        labelKey: 'pdf.export.preset.highFidelity',
        hintKey: 'pdf.export.preset.highFidelityHint',
    },
]);

export interface PdfExportExtraOptions {
    readonly pdfQualityPreset: PdfExportQualityPreset;
    readonly pdfPageRange?: {readonly start: number; readonly end: number};
    readonly pdfIncludeAnnotations?: boolean;
}

/** 将下载面板选择的画质预设、连续页码范围和批注开关构造为符合跨模块契约的导出扩展参数。 */
export function buildPdfExportExtraOptions(input: {
    preset: PdfExportQualityPreset;
    pageRangeInput?: string;
    totalPages: number;
    includeAnnotations?: boolean;
    annotationCount?: number;
}): {valid: boolean; options: PdfExportExtraOptions} {
    const trimmed = (input.pageRangeInput ?? '').trim();
    let pdfPageRange: {start: number; end: number} | undefined;
    if (trimmed) {
        const parsed = parsePdfPageRange(trimmed, input.totalPages);
        if (!parsed.valid) {
            return {valid: false, options: {pdfQualityPreset: input.preset}};
        }
        pdfPageRange = {start: parsed.pages[0], end: parsed.pages[parsed.pages.length - 1]};
    }
    return {
        valid: true,
        options: {
            pdfQualityPreset: input.preset,
            ...(pdfPageRange ? {pdfPageRange} : {}),
            ...(input.includeAnnotations && (input.annotationCount ?? 0) > 0 ? {pdfIncludeAnnotations: true} : {}),
        },
    };
}

export type DocumentReaderKind = 'pdf' | 'rich' | 'docx' | 'xlsx' | 'delimited' | 'json' | 'subtitle' | 'generic';

export interface DocumentReaderDescriptor {
    readonly kind: DocumentReaderKind;
    readonly supportsNativeZoom: boolean;
    readonly supportsPageRange: boolean;
    readonly supportsAnnotations: boolean;
    readonly supportsSourceEdit: boolean;
    readonly supportsOutlineLanguageToggle: boolean;
    readonly paginated: boolean;
}

/** 可插拔文档阅读器能力注册表：集中描述不同格式阅读器的缩放、分页、批注与目录能力。 */
export const DOCUMENT_READER_REGISTRY: Readonly<Record<DocumentReaderKind, DocumentReaderDescriptor>> = Object.freeze({
    pdf: {kind: 'pdf', supportsNativeZoom: false, supportsPageRange: true, supportsAnnotations: true, supportsSourceEdit: true, supportsOutlineLanguageToggle: false, paginated: false},
    rich: {kind: 'rich', supportsNativeZoom: true, supportsPageRange: false, supportsAnnotations: false, supportsSourceEdit: false, supportsOutlineLanguageToggle: true, paginated: false},
    docx: {kind: 'docx', supportsNativeZoom: true, supportsPageRange: false, supportsAnnotations: false, supportsSourceEdit: false, supportsOutlineLanguageToggle: true, paginated: true},
    xlsx: {kind: 'xlsx', supportsNativeZoom: true, supportsPageRange: false, supportsAnnotations: false, supportsSourceEdit: false, supportsOutlineLanguageToggle: false, paginated: true},
    delimited: {kind: 'delimited', supportsNativeZoom: true, supportsPageRange: false, supportsAnnotations: false, supportsSourceEdit: false, supportsOutlineLanguageToggle: false, paginated: true},
    json: {kind: 'json', supportsNativeZoom: true, supportsPageRange: false, supportsAnnotations: false, supportsSourceEdit: false, supportsOutlineLanguageToggle: false, paginated: true},
    subtitle: {kind: 'subtitle', supportsNativeZoom: true, supportsPageRange: false, supportsAnnotations: false, supportsSourceEdit: false, supportsOutlineLanguageToggle: false, paginated: true},
    generic: {kind: 'generic', supportsNativeZoom: true, supportsPageRange: false, supportsAnnotations: false, supportsSourceEdit: false, supportsOutlineLanguageToggle: false, paginated: true},
});

export function resolveDocumentReaderDescriptor(document: ParsedDocument | null | undefined): DocumentReaderDescriptor {
    if (!document) return DOCUMENT_READER_REGISTRY.generic;
    if (document.binary?.kind === 'pdf') return DOCUMENT_READER_REGISTRY.pdf;
    if (document.binary?.kind === 'docx' || document.binary?.kind === 'doc') return DOCUMENT_READER_REGISTRY.docx;
    if (document.binary?.kind === 'xlsx' || document.binary?.kind === 'xls') return DOCUMENT_READER_REGISTRY.xlsx;
    if (document.delimitedColumns) return DOCUMENT_READER_REGISTRY.delimited;
    if (isRichDocumentFormat(document.format as DocumentFormat)) return DOCUMENT_READER_REGISTRY.rich;
    if (isSubtitleDocumentFormat(document.format as DocumentFormat)) return DOCUMENT_READER_REGISTRY.subtitle;
    if (document.format === 'json') return DOCUMENT_READER_REGISTRY.json;
    return DOCUMENT_READER_REGISTRY.generic;
}

/** 识别结构化 PdfParseError 或 PDF.js 原生异常（加密/损坏/资源缺失），映射为可本地化的提示键。 */
export function classifyPdfImportError(error: unknown): PdfWorkspaceMessageKey | null {
    if (!error) return null;
    const record = typeof error === 'object' ? error as {code?: unknown; name?: unknown; message?: unknown} : undefined;
    const code = typeof record?.code === 'string' ? record.code : '';
    if (code === 'PASSWORD_REQUIRED') return 'pdf.error.passwordRequired';
    if (code === 'INVALID_PASSWORD') return 'pdf.error.invalidPassword';
    if (code === 'CORRUPT_PDF') return 'pdf.error.corruptPdf';
    if (code === 'ASSET_UNAVAILABLE') return 'pdf.error.assetUnavailable';

    const name = typeof record?.name === 'string' ? record.name : '';
    const message = error instanceof Error ? error.message : typeof record?.message === 'string' ? record.message : String(error);
    if (name === 'PasswordException' || /PasswordException|No password given|encrypted/iu.test(message)) {
        return /incorrect password|invalid password/iu.test(message) ? 'pdf.error.invalidPassword' : 'pdf.error.passwordRequired';
    }
    if (name === 'InvalidPDFException' || /InvalidPDFException|Invalid PDF structure|PDF 文件签名无效/iu.test(message)) {
        return 'pdf.error.corruptPdf';
    }
    if (/cMap|standard_fonts|pdf\.worker|MissingPDFException/iu.test(message)) {
        return 'pdf.error.assetUnavailable';
    }
    return null;
}

export interface TranslateSplitMenuInput {
    readonly translating: boolean;
    readonly hasTranslatableContent: boolean;
    readonly hasTranslation: boolean;
    readonly translationComplete: boolean;
    readonly runState: 'ready' | 'paused' | 'failed';
    readonly isPdf: boolean;
    readonly pdfPageCount: number;
    readonly needsOcr: boolean;
    readonly scanProfileKind?: PdfScanProfile['kind'];
    readonly currentPageOcrRecognized?: boolean;
    /** 若提供，则以当前页本身是否适合 OCR 为准，避免纯原生文字页误展示整页 OCR 重识入口。 */
    readonly currentPageOcrEligible?: boolean;
}

export interface TranslateSplitMenuState {
    readonly showCaret: boolean;
    readonly showResume: boolean;
    readonly showRetryFailed: boolean;
    readonly showRetranslateAll: boolean;
    readonly showPdfScope: boolean;
    readonly showRerecognizePage: boolean;
}

/** 推导工具栏翻译拆分按钮下拉菜单的可见项，翻译运行中自动收起下拉入口避免状态竞态。 */
export function deriveTranslateSplitMenuState(input: TranslateSplitMenuInput): TranslateSplitMenuState {
    if (input.translating || !input.hasTranslatableContent) {
        return {
            showCaret: false,
            showResume: false,
            showRetryFailed: false,
            showRetranslateAll: false,
            showPdfScope: false,
            showRerecognizePage: false,
        };
    }
    const showRerecognizePage = input.isPdf && (
        typeof input.currentPageOcrEligible === 'boolean'
            ? input.currentPageOcrEligible
            : (
                input.needsOcr
                || input.scanProfileKind === 'scanned'
                || input.scanProfileKind === 'hybrid'
                || input.scanProfileKind === 'garbled'
                || Boolean(input.currentPageOcrRecognized)
            )
    );
    return {
        showCaret: true,
        showResume: !input.translationComplete && (input.hasTranslation || input.runState === 'paused'),
        showRetryFailed: input.runState === 'failed',
        showRetranslateAll: true,
        showPdfScope: input.isPdf && input.pdfPageCount > 1,
        showRerecognizePage,
    };
}

export interface DownloadSplitMenuInput {
    readonly hasTranslation: boolean;
    readonly hasOriginalSource: boolean;
    readonly queueBusy: boolean;
    readonly preparingDownload: boolean;
    readonly isPdf: boolean;
    readonly exportOptionsValid: boolean;
}

export interface DownloadSplitMenuState {
    readonly canDirectExport: boolean;
    readonly canOpenMenu: boolean;
    readonly showOriginalOption: boolean;
    readonly showPdfOptions: boolean;
}

/** 推导工具栏下载拆分按钮主动作与下拉菜单的可用性：已有译文时一键直接导出双语，未译时保留菜单内原文下载与更多选项。 */
export function deriveDownloadSplitMenuState(input: DownloadSplitMenuInput): DownloadSplitMenuState {
    const canDirectExport = input.hasTranslation
        && !input.queueBusy
        && !input.preparingDownload
        && (!input.isPdf || input.exportOptionsValid);
    const canOpenMenu = input.hasOriginalSource || (input.hasTranslation && !input.queueBusy) || input.preparingDownload;
    return {
        canDirectExport,
        canOpenMenu,
        showOriginalOption: input.hasOriginalSource,
        showPdfOptions: input.isPdf,
    };
}
