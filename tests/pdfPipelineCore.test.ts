/**
 * @file tests/pdfPipelineCore.test.ts
 * 文件职责：对新增与增强的 PDF 坐标换算、结构化错误、可插拔页面分类、可组合版面管线、跨页后处理及翻译纯策略进行 100% 分支单测。
 * 主要内容：覆盖 pdfCoordinates 四向旋转互逆与裁剪、pdfErrors 偏移扫描与密码/损坏/资源归类、pdfPageClassifier 乱码/扫描/混合/空白/原生规则、pdfLayoutPipeline 空间网格与 RTL/TTB 策略、pdfDocumentPostPass 跨页眉脚与正文字号校准、translationPolicies 以及 pdfParse/pdfSource/pdfScanPreview/pdfContinuations 新增场景。
 * 模块边界：纯单测与轻量内存 PDF 测试，不依赖外部网络、真实浏览器或全局配置 store。
 */
import {PDFDocument} from 'pdf-lib';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {DocumentSegment, ParsedDocument, PdfDocumentBlock, PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {
    normalizePdfRotation,
    pdfCanonicalToDisplayRect,
    pdfClampRect,
    pdfClipPageRect,
    pdfContentDimensions,
    pdfDisplayToCanonicalRect,
} from '@/src/features/document-translation/core/pdfCoordinates';
import {classifyPdfLoadError, findPdfHeaderOffset, PdfParseError} from '@/src/features/document-translation/core/pdfErrors';
import {
    assessPdfTextHealth,
    blankPageClassificationRule,
    classifyPdfPage,
    computePdfImageUnionArea,
    createPdfPageClassifier,
    findHybridOcrRegions,
    type PdfPageClassificationRule,
} from '@/src/features/document-translation/core/pdfPageClassifier';
import {
    createPdfLayoutPipeline,
    groupPdfLayoutLinesWithStrategies,
    horizontalLtrLineGrouper,
    horizontalOverlap,
    horizontalRtlLineGrouper,
    multiColumnRtlReadingOrder,
    PdfSpatialGrid,
    verticalOverlap,
    verticalRtlReadingOrder,
    verticalTtbLineGrouper,
} from '@/src/features/document-translation/core/pdfLayoutPipeline';
import {
    applyPdfDocumentPostPass,
    calibrateDocumentBodyFont,
    detectRunningHeaderFooterBlocks,
    normalizeRunningHeaderFooterText,
} from '@/src/features/document-translation/core/pdfDocumentPostPass';
import {
    applySegmentPriorityOrder,
    boundedBatchLimit,
    buildDocumentContext,
    buildDocumentDiscourseBlocks,
    computeRetryBackoffDelay,
    extractPartialBatchTranslations,
    stripInventedPictographs,
    takeTranslationBatch,
} from '@/src/features/document-translation/core/translationPolicies';
import {analyzePdfPageLayout, extractPdfGraphicsShapes, joinPdfSourceLines, type PdfGraphicsShape, type PdfLayoutAtom, type PdfLayoutBlock} from '@/src/features/document-translation/core/pdfLayoutAnalysis';
import {joinRuns} from '@/src/features/document-translation/core/pdfLayoutGeometry';
import {findPdfContinuations} from '@/src/features/document-translation/core/pdfContinuations';
import {parsePdf, pdfTextAtoms} from '@/src/features/document-translation/services/pdfParse';
import {fetchOnlinePdf} from '@/src/features/document-translation/services/pdfSource';
import {cropPdfScanRegions} from '@/src/features/document-translation/ui/pdfScanPreview';

const atom = (text: string, x: number, y: number, width: number, fontSize = 10, extra: Partial<PdfLayoutAtom> = {}): PdfLayoutAtom => ({
    text,
    x,
    y,
    width,
    height: fontSize * 1.1,
    baseline: y + fontSize * 0.85,
    fontSize,
    fontFamily: 'sans-serif',
    ...extra,
});

const blockOf = (
    segmentIndex: number,
    source: string,
    x: number,
    y: number,
    width: number,
    height: number,
    extra: Partial<PdfDocumentBlock> = {},
): PdfDocumentBlock => ({
    segmentIndex,
    source,
    x,
    y,
    width,
    height,
    fontSize: 11,
    lineHeight: 14,
    lineCount: 1,
    fontFamily: 'sans-serif',
    fontWeight: 400,
    textAlign: 'left',
    kind: 'text',
    ...extra,
});

describe('pdfCoordinates', () => {
    it('normalizes arbitrary rotations and computes canonical dimensions', () => {
        expect(normalizePdfRotation(undefined)).toBe(0);
        expect(normalizePdfRotation(Number.NaN)).toBe(0);
        expect(normalizePdfRotation(-90)).toBe(270);
        expect(normalizePdfRotation(450)).toBe(90);
        expect(normalizePdfRotation(180)).toBe(180);
        expect(pdfContentDimensions({width: 800, height: 600, rotation: 0})).toEqual({width: 800, height: 600});
        expect(pdfContentDimensions({width: 800, height: 600, rotation: 90})).toEqual({width: 600, height: 800});
        expect(pdfContentDimensions({width: 800, height: 600, rotation: 270})).toEqual({width: 600, height: 800});
    });

    it('round-trips canonical and display rectangles across all four rotations', () => {
        const rect = {x: 40, y: 80, width: 120, height: 30};
        for (const rotation of [0, 90, 180, 270] as const) {
            const page = {width: rotation === 90 || rotation === 270 ? 800 : 600, height: rotation === 90 || rotation === 270 ? 600 : 800, rotation};
            const display = pdfCanonicalToDisplayRect(rect, page);
            const restored = pdfDisplayToCanonicalRect(display, page);
            expect(restored).toEqual(rect);
        }
    });

    it('clamps finite rectangles and rejects invalid or empty ones', () => {
        expect(pdfClampRect({x: -10, y: 10, width: 50, height: 30}, 100, 100)).toEqual({x: 0, y: 10, width: 40, height: 30});
        expect(pdfClampRect({x: 120, y: 10, width: 20, height: 20}, 100, 100)).toBeUndefined();
        expect(pdfClampRect({x: Number.NaN, y: 0, width: 10, height: 10}, 100, 100)).toBeUndefined();
        expect(pdfClipPageRect({x: -5, y: 10, width: 100, height: 20}, {width: 800, height: 600, rotation: 90})).toEqual({x: 0, y: 10, width: 95, height: 20});
    });
});

describe('pdfErrors and header offset detection', () => {
    it('finds %PDF- anywhere within the first 1024 bytes and rejects missing headers', () => {
        const prefix = new Uint8Array(64).fill(0x20);
        const signature = new TextEncoder().encode('%PDF-1.7\n');
        const combined = new Uint8Array(prefix.length + signature.length);
        combined.set(prefix, 0);
        combined.set(signature, prefix.length);
        expect(findPdfHeaderOffset(combined)).toBe(64);
        expect(findPdfHeaderOffset(combined, 32)).toBe(-1);
        expect(findPdfHeaderOffset(new TextEncoder().encode('not a pdf'))).toBe(-1);
    });

    it('classifies password, asset, corrupt, and already-typed PDF load errors', () => {
        const existing = new PdfParseError('INVALID_SIGNATURE', 'bad sig');
        expect(classifyPdfLoadError(existing)).toBe(existing);
        expect(classifyPdfLoadError({name: 'PasswordException', code: 1, message: 'No password given'}).code).toBe('PASSWORD_REQUIRED');
        expect(classifyPdfLoadError({name: 'PasswordException', code: 2, message: 'Incorrect Password'}).code).toBe('INVALID_PASSWORD');
        expect(classifyPdfLoadError(new Error('Local PDF.js asset unavailable: HTTP 404')).code).toBe('ASSET_UNAVAILABLE');
        const corrupt = classifyPdfLoadError({name: 'InvalidPDFException', message: 'Invalid PDF structure'});
        expect(corrupt.code).toBe('CORRUPT_PDF');
        expect(corrupt.message).toContain('PDF 解析失败');
        expect(classifyPdfLoadError('generic boom').code).toBe('CORRUPT_PDF');
    });

    it('accepts online PDFs with leading BOM/preamble within first 1024 bytes and stops header probing after 1024 bytes', async () => {
        const chunk1 = new Uint8Array(600).fill(0x20);
        chunk1.set(new TextEncoder().encode('%PDF-1.7\n'), 16);
        const chunk2 = new Uint8Array(600).fill(0x41);
        const chunk3 = new Uint8Array(100).fill(0x42);
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(chunk1);
                controller.enqueue(chunk2);
                controller.enqueue(chunk3);
                controller.close();
            },
        });
        const fetchMock = vi.fn(async () => new Response(stream, {status: 200}));
        const file = await fetchOnlinePdf('https://example.com/preamble.pdf', {fetch: fetchMock as unknown as typeof fetch});
        expect(file.name).toBe('preamble.pdf');
    });
});

describe('pdfPageClassifier', () => {
    it('detects broken ToUnicode / PUA / CID garbled text pages for OCR fallback', () => {
        const garbledAtoms = [atom('\uE001\uE002\uE003\uE004\uE005\uFFFD(cid:12)ab', 40, 100, 200)];
        const health = assessPdfTextHealth([...garbledAtoms, atom('   ', 10, 10, 10)]);
        expect(health.isGarbled).toBe(true);
        const result = classifyPdfPage({atoms: garbledAtoms, blocks: [], graphics: [], width: 600, height: 800});
        expect(result.classification).toBe('garbled-text');
        expect(result.scanned).toBe(true);
        expect(result.ocrRegions).toHaveLength(1);
        expect(result.ocrRegions[0].reason).toBe('garbled-glyphs');
        expect(assessPdfTextHealth([]).garbledRatio).toBe(0);
    });

    it('detects scanned pages (single image, tiled sweep-line union, page-number only, margin header only) and protects native content', () => {
        const tiled: PdfGraphicsShape[] = [
            {kind: 'image', x: 0, y: 0, width: 600, height: 420},
            {kind: 'image', x: 0, y: 400, width: 600, height: 400},
        ];
        expect(computePdfImageUnionArea([])).toBe(0);
        expect(computePdfImageUnionArea([{left: 0, top: 0, right: 100, bottom: 50}])).toBe(5000);
        expect(computePdfImageUnionArea([
            {left: 0, top: 0, right: 100, bottom: 60},
            {left: 0, top: 40, right: 100, bottom: 100},
        ])).toBe(10_000);

        const scanned = classifyPdfPage({atoms: [], blocks: [], graphics: tiled, width: 600, height: 800});
        expect(scanned).toMatchObject({classification: 'scanned', scanned: true});

        const pageNumberOnlyScanned = classifyPdfPage({
            atoms: [atom('12', 290, 750, 20)],
            blocks: [{...blockOf(-1, '12', 290, 750, 20, 12, {kind: 'footer'}), source: '12'} as PdfLayoutBlock],
            graphics: tiled,
            width: 600,
            height: 800,
        });
        expect(pageNumberOnlyScanned.classification).toBe('scanned');

        const withHeaderFooter = classifyPdfPage({
            atoms: [atom('Header text', 40, 20, 80), atom('Footer text', 40, 740, 80)],
            blocks: [
                {...blockOf(0, 'Header text', 40, 20, 80, 12, {kind: 'text'}), source: 'Header text'} as PdfLayoutBlock,
                {...blockOf(1, 'Footer text', 40, 740, 80, 12, {kind: 'text'}), source: 'Footer text'} as PdfLayoutBlock,
            ],
            graphics: [{kind: 'image', x: 20, y: 140, width: 560, height: 520}],
            width: 600,
            height: 800,
        });
        expect(withHeaderFooter.classification).toBe('scanned');

        const withMidNativeBlock = classifyPdfPage({
            atoms: [atom('Native body paragraph in middle', 40, 400, 200)],
            blocks: [{...blockOf(0, 'Native body paragraph in middle', 40, 400, 200, 14), source: 'Native body paragraph in middle'} as PdfLayoutBlock],
            graphics: [{kind: 'image', x: 20, y: 140, width: 560, height: 520}],
            width: 600,
            height: 800,
        });
        expect(withMidNativeBlock.scanned).toBe(false);

        const withCaption = classifyPdfPage({
            atoms: [atom('Figure 1: chart', 40, 20, 80)],
            blocks: [{...blockOf(0, 'Figure 1: chart', 40, 20, 80, 12, {kind: 'caption'}), source: 'Figure 1: chart'} as PdfLayoutBlock],
            graphics: [{kind: 'image', x: 20, y: 140, width: 560, height: 520}],
            width: 600,
            height: 800,
        });
        expect(withCaption.scanned).toBe(false);

        const tooManyHeaderLines = classifyPdfPage({
            atoms: [atom('Header 1', 40, 20, 80)],
            blocks: [{...blockOf(0, 'Header 1', 40, 20, 80, 30, {lineCount: 3}), source: 'Header 1'} as PdfLayoutBlock],
            graphics: [{kind: 'image', x: 20, y: 140, width: 560, height: 520}],
            width: 600,
            height: 800,
        });
        expect(tooManyHeaderLines.scanned).toBe(false);
    });

    it('detects hybrid pages with embedded images alongside native prose, plus blank/native/custom rules', () => {
        const nativeAtom = atom('This is a native introduction paragraph above an embedded scanned table.', 40, 60, 450);
        const nativeBlock = {...blockOf(0, nativeAtom.text, 40, 60, 450, 14), source: nativeAtom.text} as PdfLayoutBlock;
        const graphics: PdfGraphicsShape[] = [
            {kind: 'image', x: 40, y: 200, width: 220, height: 180},
            {kind: 'image', x: 259, y: 200, width: 220, height: 180}, // merges with first
            {kind: 'image', x: 40, y: 500, width: 40, height: 40}, // too small
            {kind: 'image', x: 40, y: 550, width: 300, height: 150}, // dense native text inside -> excluded
        ];
        const insideDenseAtom = atom('Native dense text inside second image exceeding forty characters easily!', 50, 580, 260);
        const hybrid = classifyPdfPage({
            atoms: [nativeAtom, insideDenseAtom],
            blocks: [nativeBlock],
            graphics,
            width: 600,
            height: 800,
        });
        expect(hybrid.classification).toBe('hybrid');
        expect(hybrid.scanned).toBe(false);
        expect(hybrid.ocrRegions).toHaveLength(1);
        expect(hybrid.ocrRegions[0]).toMatchObject({x: 40, y: 200, width: 439, height: 180, reason: 'embedded-image'});

        expect(classifyPdfPage({atoms: [], blocks: [], graphics: [], width: 0, height: 0}).classification).toBe('blank');
        expect(classifyPdfPage({atoms: [], blocks: [], graphics: [], width: 600, height: 800}).classification).toBe('blank');
        expect(classifyPdfPage({atoms: [], blocks: [], graphics: [{kind: 'path', x: 20, y: 20, width: 100, height: 100}], width: 600, height: 800}).classification).toBe('native');
        expect(blankPageClassificationRule.evaluate({
            atoms: [], blocks: [], graphics: [], width: 0, height: 0, pageArea: 0, images: [], imageUnionArea: 0, imageCoverageRatio: 0, textHealth: assessPdfTextHealth([]),
        })?.classification).toBe('blank');
        expect(findHybridOcrRegions({
            atoms: [], blocks: [], graphics: [], width: 0, height: 0, pageArea: 0, images: [], imageUnionArea: 0, imageCoverageRatio: 0, textHealth: assessPdfTextHealth([]),
        })).toEqual([]);

        const customRule: PdfPageClassificationRule = {
            id: 'always-hybrid',
            evaluate: () => ({classification: 'hybrid', scanned: false, ocrRegions: []}),
        };
        const customClassifier = createPdfPageClassifier([customRule]);
        expect(customClassifier({atoms: [], blocks: [], graphics: [], width: 100, height: 100}).classification).toBe('hybrid');
    });
});

describe('pdfLayoutPipeline, spatial grid, RTL/TTB and multilingual layout', () => {
    it('indexes and queries rectangles including huge overflow boxes and non-finite guards', () => {
        const grid = new PdfSpatialGrid(16);
        const invalidGrid = new PdfSpatialGrid(Number.NaN);
        expect(invalidGrid.query({x: Number.NaN, y: 0, width: 10, height: 10})).toEqual([]);
        grid.insert({x: Number.NaN, y: 0, width: 10, height: 10});
        const small = {x: 10, y: 10, width: 20, height: 20};
        const small2 = {x: 12, y: 12, width: 10, height: 10};
        const huge = {x: 0, y: 0, width: 2000, height: 2000};
        const huge2 = {x: 0, y: 0, width: 1800, height: 1800};
        grid.insert(small);
        grid.insert(small2);
        grid.insert(huge);
        grid.insert(huge2);
        expect(grid.query({x: 15, y: 15, width: 5, height: 5})).toEqual([huge, huge2, small, small2]);
        expect(grid.query({x: 0, y: 0, width: 2000, height: 2000})).toHaveLength(4);
        expect(horizontalOverlap(small, small2)).toBe(10);
        expect(verticalOverlap(small, small2)).toBe(10);
    });

    it('groups vertical CJK (ttb) columns right-to-left and orders blocks vertical-rtl', () => {
        const atoms: PdfLayoutAtom[] = [
            atom('春', 300, 100, 12, 12, {dir: 'ttb'}),
            atom('眠', 300, 114, 12, 12, {dir: 'ttb'}),
            atom('不', 300, 128, 12, 12, {dir: 'ttb'}),
            atom('觉', 300, 142, 12, 12, {dir: 'ttb'}),
            atom('晓', 260, 100, 12, 12, {dir: 'ttb'}),
            atom('处', 260, 114, 12, 12, {dir: 'ttb'}),
            atom('Note', 50, 200, 30, 10),
        ];
        expect(verticalTtbLineGrouper.supports({atoms: [], verticalDividers: [], horizontalCellDividers: []})).toBe(false);
        const lines = groupPdfLayoutLinesWithStrategies({atoms, verticalDividers: [], horizontalCellDividers: []});
        expect(lines[0]).toMatchObject({text: '春眠不觉', dir: 'ttb'});
        expect(lines[1]).toMatchObject({text: '晓处', dir: 'ttb'});
        expect(lines[2].text).toBe('Note');

        const layout = analyzePdfPageLayout({atoms, graphics: [], width: 400, height: 600});
        expect(layout.blocks[0].source).toBe('春眠不觉');
        expect(layout.blocks[1].source).toBe('晓处');

        const emptyHorizontalOnly = verticalTtbLineGrouper.group({atoms: atoms.slice(0, 4), verticalDividers: [], horizontalCellDividers: []});
        expect(emptyHorizontalOnly).toHaveLength(1);
        expect(verticalRtlReadingOrder.order({
            blocks: [
                {...blockOf(0, 'A', 200, 200, 12, 40, {dir: 'ttb'}), source: 'A'} as PdfLayoutBlock,
                {...blockOf(1, 'B', 200, 100, 12, 40, {dir: 'ttb'}), source: 'B'} as PdfLayoutBlock,
            ],
            pageWidth: 400,
            bodyFont: 12,
        }).map(b => b.source)).toEqual(['B', 'A']);
    });

    it('groups RTL lines in logical right-to-left order and ranks multi-column RTL blocks right-to-left', () => {
        const rtlAtoms: PdfLayoutAtom[] = [
            atom('العالم', 120, 100, 40, 12, {dir: 'rtl'}),
            atom('مرحبا', 170, 100, 40, 12, {dir: 'rtl'}),
            atom('العمود', 350, 100, 45, 12, {dir: 'rtl'}),
            atom('الأول', 405, 100, 40, 12, {dir: 'rtl'}),
            atom('الأول', 405, 118, 40, 12, {dir: 'rtl'}),
            atom('mixed', 50, 150, 40, 12),
        ];
        expect(horizontalRtlLineGrouper.supports({atoms: [], verticalDividers: [], horizontalCellDividers: []})).toBe(false);
        expect(joinRuns([atom('مرحبا', 170, 100, 40, 12, {dir: 'rtl'}), atom('العالم', 120, 100, 40, 12, {dir: 'rtl'})], 'rtl')).toBe('مرحبا العالم');
        const layout = analyzePdfPageLayout({atoms: rtlAtoms, graphics: [], width: 500, height: 700});
        expect(layout.blocks[0].textAlign).toBe('right');
        expect(layout.blocks[0].source).toContain('الأول');

        const multiRtl = multiColumnRtlReadingOrder.order({
            blocks: [
                {...blockOf(0, 'Left col', 40, 100, 150, 40, {dir: 'rtl'}), source: 'Left col'} as PdfLayoutBlock,
                {...blockOf(1, 'Right col top', 300, 100, 150, 40, {dir: 'rtl'}), source: 'Right col top'} as PdfLayoutBlock,
                {...blockOf(2, 'Right col bottom', 310, 160, 140, 40, {dir: 'rtl'}), source: 'Right col bottom'} as PdfLayoutBlock,
                {...blockOf(3, 'Bridge spanning both', 60, 210, 380, 20, {dir: 'rtl'}), source: 'Bridge spanning both'} as PdfLayoutBlock,
                {...blockOf(4, 'Full width RTL banner', 40, 260, 420, 20, {dir: 'rtl'}), source: 'Full width RTL banner'} as PdfLayoutBlock,
                {...blockOf(5, 'Sub1', 80, 320, 90, 20, {dir: 'rtl'}), source: 'Sub1'} as PdfLayoutBlock,
                {...blockOf(6, 'Sub2', 240, 320, 110, 20, {dir: 'rtl'}), source: 'Sub2'} as PdfLayoutBlock,
                {...blockOf(7, 'Sub2-below', 240, 345, 110, 20, {dir: 'rtl'}), source: 'Sub2-below'} as PdfLayoutBlock,
                {...blockOf(8, 'Two-col bridge', 80, 375, 270, 20, {dir: 'rtl'}), source: 'Two-col bridge'} as PdfLayoutBlock,
                {...blockOf(9, 'Second full banner', 20, 400, 450, 16, {dir: 'rtl'}), source: 'Second full banner'} as PdfLayoutBlock,
                {...blockOf(10, 'Sub3-right', 300, 430, 80, 20, {dir: 'rtl'}), source: 'Sub3-right'} as PdfLayoutBlock,
                {...blockOf(11, 'Sub3-left', 100, 430, 100, 20, {dir: 'rtl'}), source: 'Sub3-left'} as PdfLayoutBlock,
                {...blockOf(12, 'Two-col bridge 2', 100, 460, 280, 20, {dir: 'rtl'}), source: 'Two-col bridge 2'} as PdfLayoutBlock,
                {...blockOf(13, 'Footer 1', 200, 680, 50, 12, {dir: 'rtl', kind: 'footer'}), source: 'Footer 1'} as PdfLayoutBlock,
            ],
            pageWidth: 500,
            bodyFont: 12,
        });
        expect(multiRtl[0].source).toBe('Right col top');
        expect(multiRtl[1].source).toBe('Right col bottom');
        expect(multiRtl[2].source).toBe('Left col');
        expect(multiRtl.at(-1)?.kind).toBe('footer');

        // RTL page with a ruled table + borderless table + rotated atom exercises directional table cell ordering & rotationDeg propagation
        const rtlTableLayout = analyzePdfPageLayout({
            atoms: [
                atom('العنوان', 300, 80, 60, 12, {dir: 'rtl', rotationDeg: 90}),
                atom('خلية أ', 320, 130, 50, 11, {dir: 'rtl'}),
                atom('خلية ب', 120, 130, 50, 11, {dir: 'rtl'}),
                atom('قيمة ١', 320, 160, 50, 11, {dir: 'rtl'}),
                atom('قيمة ٢', 120, 160, 50, 11, {dir: 'rtl'}),
                atom('Table 1: Data', 60, 260, 90, 11, {dir: 'rtl'}),
                atom('العنصر', 60, 290, 45, 11, {dir: 'rtl'}),
                atom('العدد', 160, 290, 45, 11, {dir: 'rtl'}),
                atom('النسبة', 260, 290, 45, 11, {dir: 'rtl'}),
                atom('الصف الأول', 60, 315, 50, 11, {dir: 'rtl'}),
                atom('10', 160, 315, 20, 11, {dir: 'rtl'}),
                atom('20%', 260, 315, 25, 11, {dir: 'rtl'}),
                atom('الصف الثاني', 60, 340, 50, 11, {dir: 'rtl'}),
                atom('30', 160, 340, 20, 11, {dir: 'rtl'}),
                atom('40%', 260, 340, 25, 11, {dir: 'rtl'}),
                atom('الصف الثالث', 60, 365, 50, 11, {dir: 'rtl'}),
                atom('50', 160, 365, 20, 11, {dir: 'rtl'}),
                atom('60%', 260, 365, 25, 11, {dir: 'rtl'}),
            ],
            graphics: [
                {kind: 'path', x: 80, y: 115, width: 340, height: 1},
                {kind: 'path', x: 80, y: 150, width: 340, height: 1},
                {kind: 'path', x: 80, y: 185, width: 340, height: 1},
                {kind: 'path', x: 80, y: 115, width: 1, height: 70},
                {kind: 'path', x: 250, y: 115, width: 1, height: 70},
                {kind: 'path', x: 420, y: 115, width: 1, height: 70},
            ],
            width: 500,
            height: 700,
        });
        expect(rtlTableLayout.blocks.some(b => b.kind === 'table')).toBe(true);
        expect(rtlTableLayout.blocks.some(b => b.rotationDeg === 90)).toBe(true);
        // Line without runs covers joinPdfSourceLines(runs ?? []) fallback
        expect(joinPdfSourceLines([{x: 0, y: 0, width: 50, height: 12, text: 'Plain line'}])).toBe('Plain line');

        // Fallback when custom strategy array has no matching supports()
        expect(groupPdfLayoutLinesWithStrategies({atoms: [atom('hello', 10, 10, 30)], verticalDividers: [], horizontalCellDividers: []}, [])).toHaveLength(1);
        expect(horizontalLtrLineGrouper.supports({atoms: [], verticalDividers: [], horizontalCellDividers: []})).toBe(true);
    });

    it('supports composable layout pipeline stages, multilingual prose with =, body @ text, and micro-path capping', () => {
        const pipeline = createPdfLayoutPipeline({
            stages: [
                {
                    id: 'seed',
                    run(state) {
                        state.blocks.push({...blockOf(0, 'Seeded block', 20, 20, 100, 14), source: 'Seeded block'} as PdfLayoutBlock);
                    },
                },
            ],
        });
        const piped = pipeline({atoms: [], graphics: [], width: 400, height: 600});
        expect(piped.blocks.map(b => b.source)).toEqual(['Seeded block']);

        // Chinese prose containing '=' must NOT be misclassified as formula
        const cjkProseWithEquals = analyzePdfPageLayout({
            atoms: [
                atom('当学习率满足 η = 0.001 时模型收敛最稳定。', 60, 200, 240, 11),
                atom('请联系管理员 user@example.org 获取完整测试集说明。', 60, 420, 260, 11),
                atom('Listing 1: Example code walkthrough.', 60, 500, 220, 11),
                atom('図 2: 実験結果の比較', 60, 530, 160, 11),
            ],
            graphics: [],
            width: 500,
            height: 700,
        });
        expect(cjkProseWithEquals.blocks.find(b => b.source.includes('学习率'))?.kind).toBe('text');
        expect(cjkProseWithEquals.blocks.find(b => b.source.includes('user@example.org'))?.kind).toBe('text');
        expect(cjkProseWithEquals.blocks.find(b => b.source.includes('Listing 1'))?.kind).toBe('caption');
        expect(cjkProseWithEquals.blocks.find(b => b.source.includes('図 2'))?.kind).toBe('caption');

        // >2000 micro-paths are filtered out cleanly in extractPdfGraphicsShapes
        const fnArray: number[] = [];
        const argsArray: unknown[] = [];
        for (let i = 0; i < 2010; i += 1) {
            fnArray.push(1);
            argsArray.push([2, null, [i % 400, Math.floor(i / 400), (i % 400) + 1, Math.floor(i / 400) + 1]]);
        }
        fnArray.push(1, 1, 3);
        argsArray.push([2, null, [10, 100, 110, 101]], [2, null, [200, 100, 201, 150]], null);
        const extracted = extractPdfGraphicsShapes(
            {fnArray, argsArray},
            {constructPath: 1, stroke: 2, paintImageXObject: 3},
            {width: 500, height: 700, transform: [1, 0, 0, 1, 0, 0]},
        );
        expect(extracted.some(shape => shape.kind === 'image')).toBe(true);
        expect(extracted.length).toBeLessThan(100);
        expect(joinPdfSourceLines([])).toBe('');
    });
});

describe('pdfDocumentPostPass and CJK continuations', () => {
    it('detects cross-page running headers/footers across >=3 pages, calibrates body font, and renumbers segments', () => {
        expect(normalizeRunningHeaderFooterText('  Chapter 12 — Page 4  ')).toBe('chapter # — page #');
        expect(calibrateDocumentBodyFont([], [])).toBe(10);

        const makePage = (pageNumber: number, segStart: number): PdfDocumentPage => ({
            pageNumber,
            width: 600,
            height: 800,
            segmentIndexes: [segStart, segStart + 1, segStart + 2, segStart + 3],
            blocks: [
                blockOf(segStart, `Annual Report ${pageNumber}`, 40, 20, 200, 12, {fontSize: 9}),
                blockOf(segStart + 1, `Main body content on page ${pageNumber} with plenty of words.`, 40, 200, 480, 30, {fontSize: 11}),
                blockOf(segStart + 2, `Second body paragraph on page ${pageNumber}.`, 40, 260, 480, 20, {fontSize: 11}),
                blockOf(segStart + 3, `Confidential Draft — ${pageNumber}`, 40, 740, 200, 12, {fontSize: 9}),
                blockOf(-1, 'Formula', 40, 300, 100, 14, {kind: 'formula', preserveSource: true}),
                blockOf(-1, '   ', 40, 330, 50, 10, {kind: 'text', fontSize: 10}),
                blockOf(-1, 'Tiny', 40, 350, 30, 5, {kind: 'text', fontSize: 4}),
                blockOf(-1, '', 40, 360, 30, 10, {kind: 'text', fontSize: 10, source: undefined}),
            ],
        });
        const pages = [makePage(1, 0), makePage(2, 4), makePage(3, 8)];
        const segments: DocumentSegment[] = pages.flatMap(page => page.blocks
            .filter(block => block.segmentIndex >= 0)
            .map(block => ({id: block.segmentIndex, source: block.source!, role: 'paragraph' as const})));

        // Extra edge blocks in detectRunningHeaderFooterBlocks: lineCount>2, >120 chars, page-number-only '#', missing segment fallback
        const edgePage: PdfDocumentPage = {
            pageNumber: 4,
            width: 600,
            height: 800,
            segmentIndexes: [999, 1000, 1001, 1002],
            blocks: [
                blockOf(999, 'Three line header', 40, 10, 200, 30, {lineCount: 3}),
                blockOf(1000, 'x'.repeat(130), 40, 10, 200, 12),
                blockOf(1001, '42', 40, 760, 20, 12),
                blockOf(1002, '', 40, 10, 20, 12, {source: undefined}),
                blockOf(1003, 'Unique one-off top title', 40, 10, 180, 12),
            ],
        };
        expect(detectRunningHeaderFooterBlocks([...pages, edgePage], segments).size).toBe(6);
        expect(calibrateDocumentBodyFont([edgePage], segments)).toBe(10);

        // <3 pages does not strip
        expect(detectRunningHeaderFooterBlocks(pages.slice(0, 2), segments).size).toBe(0);
        const unchanged = applyPdfDocumentPostPass(pages.slice(0, 2), segments.slice(0, 8));
        expect(unchanged.runningHeaderFooterCount).toBe(0);
        expect(unchanged.bodyFontSize).toBe(11);

        // >=3 pages strips repeating top/bottom running headers & footers
        const post = applyPdfDocumentPostPass(pages, segments);
        expect(post.runningHeaderFooterCount).toBe(6);
        expect(post.segments).toHaveLength(6);
        expect(post.segments.map(s => [s.id, s.contextLabel])).toEqual([
            [0, '第 1 页'],
            [1, undefined],
            [2, '第 2 页'],
            [3, undefined],
            [4, '第 3 页'],
            [5, undefined],
        ]);
        expect(post.pages[0].blocks[0]).toMatchObject({kind: 'footer', preserveSource: true, segmentIndex: -1});
        expect(post.pages[0].segmentIndexes).toEqual([0, 1]);

        // Edge case: page with invalid height is ignored by runningBandOf
        const badHeightPage: PdfDocumentPage = {...makePage(4, 0), height: 0};
        expect(detectRunningHeaderFooterBlocks([badHeightPage, badHeightPage, badHeightPage], segments).size).toBe(0);
    });

    it('detects CJK cross-page paragraph continuations without requiring lowercase Latin start', () => {
        const doc: ParsedDocument = {
            fileName: 'zh.pdf',
            format: 'pdf',
            label: 'PDF 文件',
            parts: [],
            segments: [
                {id: 0, source: '这一段中文在第一页末尾尚未结束，继续讨论模型架构'},
                {id: 1, source: '并在第二页顶部自然衔接下一句。'},
            ],
            binary: {
                kind: 'pdf',
                bytes: new Uint8Array([1]),
                pages: [
                    {pageNumber: 1, width: 600, height: 800, segmentIndexes: [0], blocks: [blockOf(0, '这一段中文在第一页末尾尚未结束，继续讨论模型架构', 40, 680, 480, 30)]},
                    {pageNumber: 2, width: 600, height: 800, segmentIndexes: [1], blocks: [blockOf(1, '并在第二页顶部自然衔接下一句。', 40, 80, 480, 30)]},
                ],
            },
        };
        const continuations = findPdfContinuations(doc);
        expect(continuations).toHaveLength(1);
        expect(continuations[0]).toMatchObject({kind: 'paragraph', from: {pageNumber: 1, segmentIndex: 0}, to: {pageNumber: 2, segmentIndex: 1}});
    });
});

describe('translationPolicies', () => {
    it('covers batching, priority validation, partial extraction, pictograph stripping, discourse blocks and backoff delay', () => {
        expect(boundedBatchLimit(undefined, 16)).toBe(16);
        expect(boundedBatchLimit(5.9, 16)).toBe(5);
        expect(boundedBatchLimit(0, 16)).toBe(16);

        const segs: DocumentSegment[] = [
            {id: 0, source: 'Hello', contextLabel: '第 1 页'},
            {id: 1, source: 'World!', role: 'heading'},
            {id: 2, source: 'Chapter body', contextLabel: 'Chapter 2', pathLabel: '$.a', timeStart: '00:01'},
        ];
        expect(takeTranslationBatch(segs, 0, 2, 10)).toEqual([segs[0]]);
        expect(takeTranslationBatch(segs, 0, 3, 100)).toEqual(segs);

        expect(applySegmentPriorityOrder(segs, q => q)).toBe(segs);
        expect(applySegmentPriorityOrder(segs, () => [segs[0]])).toBe(segs);
        expect(applySegmentPriorityOrder(segs, () => [segs[0], segs[0], segs[2]])).toBe(segs);
        expect(applySegmentPriorityOrder(segs, () => [segs[2], segs[1], segs[0]])).toEqual([segs[2], segs[1], segs[0]]);

        expect(extractPartialBatchTranslations({partialTranslations: ['ok', '  ', 123]}, 3)).toEqual(['ok', undefined, undefined]);
        expect(extractPartialBatchTranslations(null, 2)).toBeUndefined();

        expect(stripInventedPictographs('plain text', '纯文本🔥')).toBe('纯文本');
        expect(stripInventedPictographs('keep 🔥', '保留 🔥')).toBe('保留 🔥');
        expect(stripInventedPictographs('x', '🔥')).toBe('🔥');

        expect(buildDocumentContext(segs, 'paper.pdf', '  supplied  ')).toBe('supplied');
        expect(buildDocumentContext(segs, 'paper.pdf')).toContain('Document: paper.pdf');

        const blocks = buildDocumentDiscourseBlocks(segs);
        expect(blocks.map(b => b.section)).toEqual(['document', 'section:1', 'section:2']);

        expect(computeRetryBackoffDelay(1, 0, 60_000)).toBe(2_000);
        expect(computeRetryBackoffDelay(3, 15_000, 60_000)).toBe(15_000);
        expect(computeRetryBackoffDelay(10, 0, 5_000)).toBe(5_000);
    });
});

describe('pdfParse enhancements and pdfScanPreview color-safe rule erasure', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('preserves rtl/ttb dir and optional orthogonal rotationDeg in pdfTextAtoms', () => {
        const viewport = {width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800]};
        const items = [
            {str: 'مرحبا', dir: 'rtl', transform: [12, 0, 0, 12, 100, 700], width: 40, height: 12, fontName: 'f1', hasEOL: false},
            {str: '縦', dir: 'ttb', transform: [12, 0, 0, 12, 200, 700], width: 12, height: 12, fontName: 'f2', hasEOL: false},
            {str: 'Rotated90', dir: 'ltr', transform: [0, 12, -12, 0, 300, 600], width: 50, height: 12, fontName: 'f1', hasEOL: false},
            {str: 'Diag45', dir: 'ltr', transform: [8, 8, -8, 8, 300, 500], width: 40, height: 12, fontName: 'f1', hasEOL: false},
        ];
        const styles = {f1: {fontFamily: 'sans-serif'}, f2: {fontFamily: 'serif', vertical: true}};
        const defaultAtoms = pdfTextAtoms(items, styles, viewport, true);
        expect(defaultAtoms.map(a => [a.text, a.dir])).toEqual([['مرحبا', 'rtl'], ['縦', 'ttb']]);

        const withRotated = pdfTextAtoms(items, styles, viewport, true, true);
        expect(withRotated.find(a => a.text === 'Rotated90')?.rotationDeg).toBe(270);
        expect(withRotated.some(a => a.text === 'Diag45')).toBe(false);
    });

    it('parses PDFs with leading preamble offset and populates classification metadata', async () => {
        const doc = await PDFDocument.create();
        doc.addPage([500, 700]).drawText('Hello world from offset PDF', {x: 40, y: 600, size: 12});
        const raw = await doc.save();
        const padded = new Uint8Array(raw.length + 12);
        padded.fill(0x20, 0, 12);
        padded.set(raw, 12);
        const parsed = await parsePdf('offset.pdf', padded);
        expect(parsed.binary?.kind).toBe('pdf');
        if (parsed.binary?.kind === 'pdf') {
            expect(parsed.binary.pages[0].classification).toBe('native');
        }
        await expect(parsePdf('bad.pdf', new TextEncoder().encode('nope'))).rejects.toMatchObject({code: 'INVALID_SIGNATURE'});
    });

    it('erases table rules using local shaded cell background color instead of hardcoded white', async () => {
        const fillStyles: string[] = [];
        const context = {
            drawImage: vi.fn(),
            fillRect: vi.fn(() => {fillStyles.push(context.fillStyle);}),
            fillStyle: '',
            getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => {
                const data = new Uint8ClampedArray(width * height * 4);
                for (let index = 0; index < data.length; index += 4) {
                    data[index] = 30;
                    data[index + 1] = 60;
                    data[index + 2] = 110;
                    data[index + 3] = 255;
                }
                return {data};
            }),
        };
        const canvas = {
            width: 0,
            height: 0,
            getContext: vi.fn(() => context),
            toDataURL: vi.fn(() => 'data:image/png;base64,AQID'),
        } as unknown as HTMLCanvasElement;
        vi.stubGlobal('document', {createElement: vi.fn(() => canvas)});

        const source = {width: 300, height: 200} as HTMLCanvasElement;
        const result = await cropPdfScanRegions(source, [{
            x: 10,
            y: 20,
            width: 120,
            height: 80,
            rules: [
                {kind: 'path', x: 10, y: 40, width: 120, height: 0},
                {kind: 'path', x: 50, y: 20, width: 0, height: 80},
                // Out-of-bounds rule exercises fallback to #ffffff
                {kind: 'path', x: -500, y: -500, width: 10, height: 0},
            ],
        }], 300);
        expect(result).toHaveLength(1);
        expect(fillStyles[0]).toBe('rgb(30, 60, 110)');
        expect(fillStyles[1]).toBe('rgb(30, 60, 110)');
        expect(fillStyles[2]).toBe('#ffffff');
    });
});
