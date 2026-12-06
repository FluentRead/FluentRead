/**
 * @file tests/pdfWorkspaceModel.test.ts
 * 文件职责：验证 PDF 工作区可插拔纯模型（扫描画像、页码范围、导出预设、阅读器能力描述符、结构化解析错误分类）、8 语言模块化文案及导入错误格式化端口的 100% 行为与分支覆盖。
 * 主要内容：覆盖 8 种语言 JSON 键集完全对齐与模板插值、原生/扫描/混合/乱码/空白 PDF 画像推导、页码表达式解析与边界校验、导出参数构造、阅读器能力匹配、结构化 PdfParseError 与 PDF.js 异常分类，以及 importWorkflow.formatError 集成。
 * 模块边界：纯单元测试，不挂载 Vue 组件、不访问真实浏览器存储、网络或 PDF.js。
 */
import {describe, expect, it, vi} from 'vitest';
import {
    getPdfWorkspaceMessage,
    pdfWorkspaceChineseMessages,
    pdfWorkspaceMessages,
    type PdfWorkspaceMessageKey,
} from '@/src/core/i18n/messages/pdfWorkspace';
import {
    analyzePdfScanProfile,
    buildPdfExportExtraOptions,
    classifyPdfImportError,
    deriveDownloadSplitMenuState,
    deriveTranslateSplitMenuState,
    DOCUMENT_READER_REGISTRY,
    isPdfPageOcrEligible,
    parsePdfPageRange,
    PDF_EXPORT_PRESETS,
    resolveDocumentReaderDescriptor,
    resolvePdfTranslationScope,
} from '@/src/features/document-translation/ui/pdfWorkspaceModel';
import {createDocumentImportWorkflow} from '@/src/features/document-translation/services/importWorkflow';
import {createDocumentTaskState} from '@/src/features/document-translation/ui/useDocumentTasks';
import type {DocumentSegment, ParsedDocument, PdfDocumentPage} from '@/src/features/document-translation/core/document';

function makePdfDoc(pages: Partial<PdfDocumentPage>[]): ParsedDocument {
    let segId = 0;
    const segments: DocumentSegment[] = [];
    const builtPages: PdfDocumentPage[] = pages.map((override, idx) => {
        const blocks = override.blocks ?? (override.scanned ? [] : [{
            segmentIndex: segId,
            x: 10,
            y: 10,
            width: 100,
            height: 20,
            fontSize: 12,
            lineHeight: 14,
            lineCount: 1,
            fontFamily: 'sans-serif',
            fontWeight: 400 as const,
            textAlign: 'left' as const,
        }]);
        const segmentIndexes: number[] = [];
        for (const block of blocks) {
            if (block.segmentIndex >= 0) {
                segments.push({id: block.segmentIndex, source: `Page ${idx + 1} seg ${block.segmentIndex}`});
                segmentIndexes.push(block.segmentIndex);
                segId = Math.max(segId, block.segmentIndex + 1);
            }
        }
        return {
            pageNumber: idx + 1,
            width: 600,
            height: 800,
            blocks,
            segmentIndexes,
            ...override,
        } as PdfDocumentPage;
    });
    return {
        fileName: 'sample.pdf',
        format: 'pdf',
        label: 'PDF',
        parts: [],
        segments,
        binary: {
            kind: 'pdf',
            bytes: new Uint8Array([37, 80, 68, 70]),
            pages: builtPages,
        },
    };
}

describe('模块化 PDF 工作区 8 语言文案 (pdfWorkspace)', () => {
    it('8 种语言 JSON 拥有完全一致的非空键集并支持模板参数替换与未知语言回退', () => {
        const expectedKeys = Object.keys(pdfWorkspaceChineseMessages).sort();
        const locales = Object.keys(pdfWorkspaceMessages) as Array<keyof typeof pdfWorkspaceMessages>;
        expect(locales.sort()).toEqual(['en-US', 'es-ES', 'fr-FR', 'ja-JP', 'ko-KR', 'ru-RU', 'zh-CN', 'zh-TW']);
        for (const locale of locales) {
            const table = pdfWorkspaceMessages[locale];
            expect(Object.keys(table).sort()).toEqual(expectedKeys);
            for (const key of expectedKeys as PdfWorkspaceMessageKey[]) {
                expect(table[key].trim().length).toBeGreaterThan(0);
            }
        }
        expect(getPdfWorkspaceMessage('en-US', 'pdf.scope.current', {page: 3})).toContain('3');
        expect(getPdfWorkspaceMessage('ja-JP', 'pdf.scope.rangeInvalid', {max: 12})).toContain('12');
        expect(getPdfWorkspaceMessage('unknown-locale', 'pdf.scope.all')).toBe(pdfWorkspaceChineseMessages['pdf.scope.all']);
        expect(getPdfWorkspaceMessage(undefined, 'pdf.scope.summary', {pages: 2, segments: 5})).toBe('将处理 2 页 · 5 个段落');
        expect(getPdfWorkspaceMessage('zh-CN', 'pdf.scope.summary', {pages: 2})).toBe('将处理 2 页 · {segments} 个段落');
    });
});

describe('PDF 扫描画像推导 (analyzePdfScanProfile)', () => {
    it('对非 PDF 或空输入返回 null', () => {
        expect(analyzePdfScanProfile(null)).toBeNull();
        expect(analyzePdfScanProfile(undefined)).toBeNull();
        expect(analyzePdfScanProfile({fileName: 'a.txt', format: 'txt', label: 'TXT', parts: [], segments: []})).toBeNull();
    });

    it('准确区分 native、scanned、hybrid、garbled、blank 及混合 OCR 区域', () => {
        const nativeDoc = makePdfDoc([{}, {}]);
        expect(analyzePdfScanProfile(nativeDoc)).toMatchObject({kind: 'native', totalPages: 2, nativePages: 2, pendingOcrPages: 0});

        const scannedDoc = makePdfDoc([{scanned: true}, {scanned: true}]);
        expect(analyzePdfScanProfile(scannedDoc)).toMatchObject({kind: 'scanned', totalPages: 2, scannedPages: 2, pendingOcrPages: 2});

        const recognizedScanDoc = makePdfDoc([{scanned: false, ocrRecognized: true, classification: 'scanned'}]);
        expect(analyzePdfScanProfile(recognizedScanDoc)).toMatchObject({kind: 'scanned', ocrRecognizedPages: 1, pendingOcrPages: 0});

        const garbledDoc = makePdfDoc([{classification: 'garbled-text', scanned: true}]);
        expect(analyzePdfScanProfile(garbledDoc)).toMatchObject({kind: 'garbled', garbledPages: 1, pendingOcrPages: 1});

        const garbledRecognizedDoc = makePdfDoc([{classification: 'garbled-text', scanned: false, ocrRecognized: true}]);
        expect(analyzePdfScanProfile(garbledRecognizedDoc)).toMatchObject({kind: 'garbled', garbledPages: 1, pendingOcrPages: 0});

        const hybridDoc = makePdfDoc([
            {classification: 'native'},
            {classification: 'hybrid', ocrRegions: [{id: 'r1', x: 1, y: 1, width: 10, height: 10, reason: 'embedded-image'}]},
            {scanned: false, ocrRegions: [{id: 'r2', x: 1, y: 1, width: 10, height: 10, reason: 'embedded-image'}], ocrRecognized: true},
        ]);
        expect(analyzePdfScanProfile(hybridDoc)).toMatchObject({kind: 'hybrid', nativePages: 1, hybridPages: 2, pendingOcrPages: 1, ocrRecognizedPages: 1});

        const blankDoc = makePdfDoc([{blocks: [], segmentIndexes: []}, {classification: 'blank', blocks: [], segmentIndexes: []}]);
        expect(analyzePdfScanProfile(blankDoc)).toMatchObject({kind: 'blank', blankPages: 2, pendingOcrPages: 0});

        const emptyPagesDoc = makePdfDoc([]);
        expect(analyzePdfScanProfile(emptyPagesDoc)).toMatchObject({kind: 'blank', totalPages: 0});
    });
});

describe('PDF 页码范围解析与翻译范围推导', () => {
    it('支持单页、区间、去重排序及非法表达式拒绝', () => {
        expect(parsePdfPageRange('3, 1-2, 5–6, 2', 10)).toEqual({valid: true, pages: [1, 2, 3, 5, 6]});
        expect(parsePdfPageRange('1，4~5', 6)).toEqual({valid: true, pages: [1, 4, 5]});
        for (const bad of ['', '   ', ',', '0', '11', '5-3', '0-2', '1-12', 'abc', '1-a']) {
            expect(parsePdfPageRange(bad, 10)).toEqual({valid: false, pages: []});
        }
        expect(parsePdfPageRange('1', 0)).toEqual({valid: false, pages: []});
    });

    it('将 all / current / range 模式解析为 segmentIds 与 pendingOcrPageIndexes', () => {
        expect(resolvePdfTranslationScope(null, 'all', 1, '')).toEqual({
            valid: true, restricted: false, pageNumbers: [], pageIndexes: [], pendingOcrPageIndexes: [],
        });

        const doc = makePdfDoc([{}, {scanned: true}, {}]);
        const all = resolvePdfTranslationScope(doc, 'all', 1, '');
        expect(all).toMatchObject({valid: true, restricted: false, pageNumbers: [1, 2, 3], pendingOcrPageIndexes: [1]});
        expect(all.segmentIds).toBeUndefined();

        const current = resolvePdfTranslationScope(doc, 'current', 2, '');
        expect(current).toMatchObject({valid: true, restricted: true, pageNumbers: [2], pageIndexes: [1], pendingOcrPageIndexes: [1]});
        expect([...current.segmentIds!]).toEqual([]);

        const currentNaN = resolvePdfTranslationScope(doc, 'current', Number.NaN, '');
        expect(currentNaN.pageNumbers).toEqual([1]);
        expect([...currentNaN.segmentIds!]).toEqual([0]);

        const range = resolvePdfTranslationScope(doc, 'range', 1, '1,3');
        expect(range).toMatchObject({valid: true, restricted: true, pageNumbers: [1, 3], pageIndexes: [0, 2], pendingOcrPageIndexes: []});
        expect([...range.segmentIds!]).toEqual([0, 1]);

        const invalidRange = resolvePdfTranslationScope(doc, 'range', 1, '99');
        expect(invalidRange.valid).toBe(false);
        expect(invalidRange.restricted).toBe(true);
    });
});

describe('PDF 导出预设、阅读器能力描述符与解析错误分类', () => {
    it('校验导出画质预设、可选页码范围和批注开关', () => {
        expect(PDF_EXPORT_PRESETS.map(p => p.id)).toEqual(['compact', 'balanced', 'high-fidelity']);
        expect(buildPdfExportExtraOptions({preset: 'compact', totalPages: 5})).toEqual({
            valid: true,
            options: {pdfQualityPreset: 'compact'},
        });
        expect(buildPdfExportExtraOptions({
            preset: 'high-fidelity',
            pageRangeInput: '2-4',
            totalPages: 5,
            includeAnnotations: true,
            annotationCount: 3,
        })).toEqual({
            valid: true,
            options: {pdfQualityPreset: 'high-fidelity', pdfPageRange: {start: 2, end: 4}, pdfIncludeAnnotations: true},
        });
        expect(buildPdfExportExtraOptions({
            preset: 'balanced',
            pageRangeInput: '9-10',
            totalPages: 5,
            includeAnnotations: true,
            annotationCount: 0,
        })).toEqual({
            valid: false,
            options: {pdfQualityPreset: 'balanced'},
        });
        expect(buildPdfExportExtraOptions({
            preset: 'balanced',
            totalPages: 5,
            includeAnnotations: true,
        })).toEqual({
            valid: true,
            options: {pdfQualityPreset: 'balanced'},
        });
    });

    it('按文档类型解析可插拔阅读器描述符', () => {
        expect(resolveDocumentReaderDescriptor(null)).toBe(DOCUMENT_READER_REGISTRY.generic);
        expect(resolveDocumentReaderDescriptor(makePdfDoc([{}]))).toBe(DOCUMENT_READER_REGISTRY.pdf);
        expect(resolveDocumentReaderDescriptor({
            fileName: 'a.docx', format: 'docx', label: 'DOCX', parts: [], segments: [],
            binary: {kind: 'docx', bytes: new Uint8Array(), parts: [], inlineFormatting: true},
        } as unknown as ParsedDocument)).toBe(DOCUMENT_READER_REGISTRY.docx);
        expect(resolveDocumentReaderDescriptor({
            fileName: 'a.xlsx', format: 'xlsx', label: 'XLSX', parts: [], segments: [],
            binary: {kind: 'xlsx', bytes: new Uint8Array(), sheets: []},
        } as unknown as ParsedDocument)).toBe(DOCUMENT_READER_REGISTRY.xlsx);
        expect(resolveDocumentReaderDescriptor({
            fileName: 'a.csv', format: 'csv', label: 'CSV', parts: [], segments: [],
            delimitedColumns: [{index: 0, label: 'A', sample: '1'}],
        } as unknown as ParsedDocument)).toBe(DOCUMENT_READER_REGISTRY.delimited);
        expect(resolveDocumentReaderDescriptor({fileName: 'a.md', format: 'markdown', label: 'MD', parts: [], segments: []})).toBe(DOCUMENT_READER_REGISTRY.rich);
        expect(resolveDocumentReaderDescriptor({fileName: 'a.srt', format: 'srt', label: 'SRT', parts: [], segments: []})).toBe(DOCUMENT_READER_REGISTRY.subtitle);
        expect(resolveDocumentReaderDescriptor({fileName: 'a.json', format: 'json', label: 'JSON', parts: [], segments: []})).toBe(DOCUMENT_READER_REGISTRY.json);
        expect(resolveDocumentReaderDescriptor({fileName: 'a.unknown' as any, format: 'unknown' as any, label: 'UNK', parts: [], segments: []})).toBe(DOCUMENT_READER_REGISTRY.generic);
    });

    it('将结构化 PdfParseError 与 PDF.js 原生异常映射为本地化键，并集成到 importWorkflow.formatError', async () => {
        expect(classifyPdfImportError(null)).toBeNull();
        expect(classifyPdfImportError({code: 'PASSWORD_REQUIRED'})).toBe('pdf.error.passwordRequired');
        expect(classifyPdfImportError({code: 'INVALID_PASSWORD'})).toBe('pdf.error.invalidPassword');
        expect(classifyPdfImportError({code: 'CORRUPT_PDF'})).toBe('pdf.error.corruptPdf');
        expect(classifyPdfImportError({code: 'ASSET_UNAVAILABLE'})).toBe('pdf.error.assetUnavailable');
        expect(classifyPdfImportError(Object.assign(new Error('No password given'), {name: 'PasswordException'}))).toBe('pdf.error.passwordRequired');
        expect(classifyPdfImportError({name: 'PasswordException', message: 'Incorrect password'})).toBe('pdf.error.invalidPassword');
        expect(classifyPdfImportError(new Error('InvalidPDFException: bad xref'))).toBe('pdf.error.corruptPdf');
        expect(classifyPdfImportError('Failed to load cMap asset')).toBe('pdf.error.assetUnavailable');
        expect(classifyPdfImportError(new Error('plain network error'))).toBeNull();

        const tasks: Array<ReturnType<typeof createDocumentTaskState> & {id: number; name: string}> = [];
        const workflow = createDocumentImportWorkflow({
            parseFile: vi.fn().mockRejectedValue({code: 'PASSWORD_REQUIRED'}),
            fetchPdf: vi.fn(),
            history: null,
            parsedVersion: 16,
            createTask: (file, sourceUrl) => ({...createDocumentTaskState(), id: 1, name: file.name, sourceUrl}),
            appendTask: item => {tasks.push(item);},
            releaseDocument: vi.fn(),
            onStart: vi.fn(),
            onPhase: vi.fn(),
            onReadProgress: vi.fn(),
            onDownloadProgress: vi.fn(),
            onOnlineError: vi.fn(),
            onHistoryUnavailable: vi.fn(),
            onFinished: vi.fn(),
            onHistoryMissing: vi.fn(async () => {}),
            formatError: err => {
                const key = classifyPdfImportError(err);
                return key ? getPdfWorkspaceMessage('zh-CN', key) : String(err);
            },
        });
        await workflow.loadFiles([new File(['%PDF-1.7'], 'locked.pdf', {type: 'application/pdf'})]);
        expect(tasks[0].error).toBe(pdfWorkspaceChineseMessages['pdf.error.passwordRequired']);
        workflow.dispose();
    });
});

describe('工具栏拆分按钮菜单状态推导 (Split Action Menu State)', () => {
    it('推导翻译拆分按钮在运行中、未开始、暂停、失败、完成与多页/扫描 PDF 下的菜单可见项', () => {
        // 运行中或无可翻译内容时隐藏下拉入口
        expect(deriveTranslateSplitMenuState({
            translating: true, hasTranslatableContent: true, hasTranslation: true,
            translationComplete: false, runState: 'ready', isPdf: true, pdfPageCount: 5, needsOcr: true,
        })).toEqual({
            showCaret: false, showResume: false, showRetryFailed: false,
            showRetranslateAll: false, showPdfScope: false, showRerecognizePage: false,
        });
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: false, hasTranslation: false,
            translationComplete: false, runState: 'ready', isPdf: false, pdfPageCount: 0, needsOcr: false,
        }).showCaret).toBe(false);

        // 暂停且部分已译的多页原生 PDF：展示继续翻译、全文重译与 PDF 翻译范围，不展示 OCR 重识
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: true, hasTranslation: true,
            translationComplete: false, runState: 'paused', isPdf: true, pdfPageCount: 4,
            needsOcr: false, scanProfileKind: 'native', currentPageOcrRecognized: false,
        })).toEqual({
            showCaret: true, showResume: true, showRetryFailed: false,
            showRetranslateAll: true, showPdfScope: true, showRerecognizePage: false,
        });

        // 失败且含混合/扫描/乱码/已 OCR 页：展示重试失败段落与重新识别当前页
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: true, hasTranslation: false,
            translationComplete: false, runState: 'failed', isPdf: true, pdfPageCount: 1,
            needsOcr: false, scanProfileKind: 'hybrid',
        })).toEqual({
            showCaret: true, showResume: false, showRetryFailed: true,
            showRetranslateAll: true, showPdfScope: false, showRerecognizePage: true,
        });
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: true, hasTranslation: true,
            translationComplete: true, runState: 'ready', isPdf: true, pdfPageCount: 2,
            needsOcr: false, scanProfileKind: 'garbled',
        })).toMatchObject({showResume: false, showRerecognizePage: true});
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: true, hasTranslation: true,
            translationComplete: true, runState: 'ready', isPdf: true, pdfPageCount: 2,
            needsOcr: false, scanProfileKind: 'scanned',
        }).showRerecognizePage).toBe(true);
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: true, hasTranslation: false,
            translationComplete: false, runState: 'paused', isPdf: true, pdfPageCount: 1,
            needsOcr: false, scanProfileKind: 'native', currentPageOcrRecognized: true,
        })).toMatchObject({showResume: true, showRerecognizePage: true});

        // 传入 currentPageOcrEligible 时以当前页为准，纯原生页不误展示 OCR 重识入口
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: true, hasTranslation: false,
            translationComplete: false, runState: 'ready', isPdf: true, pdfPageCount: 5,
            needsOcr: true, scanProfileKind: 'hybrid', currentPageOcrEligible: false,
        }).showRerecognizePage).toBe(false);
        expect(deriveTranslateSplitMenuState({
            translating: false, hasTranslatableContent: true, hasTranslation: false,
            translationComplete: false, runState: 'ready', isPdf: true, pdfPageCount: 5,
            needsOcr: false, scanProfileKind: 'native', currentPageOcrEligible: true,
        }).showRerecognizePage).toBe(true);
    });

    it('精确判断单页 PDF 是否适合触发 OCR（isPdfPageOcrEligible）', () => {
        const doc = makePdfDoc([
            {scanned: false},
            {scanned: true},
            {scanned: false, classification: 'garbled-text'},
            {scanned: false, classification: 'hybrid', ocrRegions: [{id: 'r1', x: 0, y: 0, width: 50, height: 50, reason: 'embedded-image'}]},
            {scanned: false, classification: 'hybrid', ocrRegions: []},
            {scanned: false, ocrRecognized: true},
        ]);
        const pages = (doc.binary as Extract<ParsedDocument['binary'], {kind: 'pdf'}>).pages;
        expect(isPdfPageOcrEligible(null)).toBe(false);
        expect(isPdfPageOcrEligible(undefined)).toBe(false);
        expect(isPdfPageOcrEligible(pages[0])).toBe(false);
        expect(isPdfPageOcrEligible(pages[1])).toBe(true);
        expect(isPdfPageOcrEligible(pages[2])).toBe(true);
        expect(isPdfPageOcrEligible(pages[3])).toBe(true);
        expect(isPdfPageOcrEligible(pages[4])).toBe(false);
        expect(isPdfPageOcrEligible(pages[5])).toBe(true);
    });

    it('推导下载拆分按钮主按钮直达导出与菜单开启资格', () => {
        // 已有译文且空闲：允许一键直达双语导出与下拉菜单
        expect(deriveDownloadSplitMenuState({
            hasTranslation: true, hasOriginalSource: true, queueBusy: false,
            preparingDownload: false, isPdf: true, exportOptionsValid: true,
        })).toEqual({
            canDirectExport: true, canOpenMenu: true, showOriginalOption: true, showPdfOptions: true,
        });

        // 尚未翻译但持有原文件：禁主按钮直达双语，保留下拉菜单供下载原文/更多选项
        expect(deriveDownloadSplitMenuState({
            hasTranslation: false, hasOriginalSource: true, queueBusy: false,
            preparingDownload: false, isPdf: false, exportOptionsValid: true,
        })).toEqual({
            canDirectExport: false, canOpenMenu: true, showOriginalOption: true, showPdfOptions: false,
        });

        // PDF 页码范围无效或正在导出：禁直达导出，仍允许菜单查看/调整选项
        expect(deriveDownloadSplitMenuState({
            hasTranslation: true, hasOriginalSource: false, queueBusy: false,
            preparingDownload: false, isPdf: true, exportOptionsValid: false,
        })).toEqual({
            canDirectExport: false, canOpenMenu: true, showOriginalOption: false, showPdfOptions: true,
        });
        expect(deriveDownloadSplitMenuState({
            hasTranslation: true, hasOriginalSource: false, queueBusy: true,
            preparingDownload: true, isPdf: true, exportOptionsValid: true,
        })).toEqual({
            canDirectExport: false, canOpenMenu: true, showOriginalOption: false, showPdfOptions: true,
        });
        expect(deriveDownloadSplitMenuState({
            hasTranslation: false, hasOriginalSource: false, queueBusy: true,
            preparingDownload: false, isPdf: false, exportOptionsValid: true,
        })).toEqual({
            canDirectExport: false, canOpenMenu: false, showOriginalOption: false, showPdfOptions: false,
        });
    });
});
