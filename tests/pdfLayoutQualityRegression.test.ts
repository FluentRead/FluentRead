/**
 * @file tests/pdfLayoutQualityRegression.test.ts
 * 文件职责：全面回归验证重构后的 PDF 版面分析、三线表/并排子表列切分、矢量图表标注与竖排坐标轴翻译、参考文献悬挂缩进防交错，以及无译文续页的一比一矢量导出质量。
 * 主要内容：覆盖 pdfTableStructure、pdfFigureText、pdfBlockFit、pdfLayoutAnalysis、pdfContentStrip、pdfVectorLayout、pdfExport、pdfPreview 与 pdfReadingPlan 在真实学术论文典型版式下的端到端与边界分支行为。
 * 模块边界：所有 PDF 夹具均由 pdf-lib 现场构造，不依赖外网或真实论文受版权保护文本；字形测试复用仓库离线测试字体。
 */
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {createRequire} from 'node:module';
import {PDFDocument, StandardFonts, degrees, rgb} from 'pdf-lib';
import {describe, expect, it, vi} from 'vitest';
import {analyzePdfPageLayout, type PdfGraphicsShape, type PdfLayoutAtom} from '@/src/features/document-translation/core/pdfLayoutAnalysis';
import {extractClippedFormTextPositions, joinRuns} from '@/src/features/document-translation/core/pdfLayoutGeometry';
import {detectRuleTableRegions, inferBooktabsColumnDividers, sideBySideTableDividers} from '@/src/features/document-translation/core/pdfTableStructure';
import {
    extractVerticalFigureLabels,
    hasAdjacentLegendSwatch,
    hasFigureBarrierBetween,
    isFigureTickOrCode,
    isTranslatableFigureText,
    isVectorFigureRegion,
    splitVectorFigureLine,
} from '@/src/features/document-translation/core/pdfFigureText';
import {fitPdfBlockText, pdfOverlayBlocks} from '@/src/features/document-translation/core/pdfBlockFit';
import {enrichStylesWithFontInfo, pdfTextAtoms} from '@/src/features/document-translation/services/pdfParse';
import {pdfLayoutLines} from '@/src/features/document-translation/core/pdfLineGrouping';
import {stripPdfContentText} from '@/src/features/document-translation/core/pdfContentStrip';
import {buildPdfReadingPlan} from '@/src/features/document-translation/core/pdfReadingPlan';
import type {ParsedDocument, PdfDocumentBlock, PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {createDocumentDownload, parseBinaryDocument} from '@/src/features/document-translation/services/binary';
import {paintPdfTranslation} from '@/src/features/document-translation/ui/pdfPreview';

const standardFontDataUrl = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/';
const fixtureFont = new Uint8Array(readFileSync(new URL('../assets/pdf-fonts/FluentReadNotoSansSC-Regular.woff2', import.meta.url)));
const atom = (text: string, x: number, baseline: number, width = text.length * 4.5, fontSize = 8): PdfLayoutAtom => ({
    text, x, y: baseline - fontSize * 0.8, width, height: fontSize, baseline, fontSize, fontFamily: 'sans-serif',
});

async function extractPageTexts(bytes: Uint8Array): Promise<string[]> {
    const pdfJs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfJs.getDocument({standardFontDataUrl, data: new Uint8Array(bytes), disableFontFace: true, useWorkerFetch: false});
    try {
        const pdf = await task.promise;
        const out: string[] = [];
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
            const page = await pdf.getPage(pageNumber);
            const content = await page.getTextContent();
            out.push(content.items.map(item => 'str' in item ? item.str : '').join(' '));
            page.cleanup();
        }
        return out;
    } finally {
        await task.destroy();
    }
}

describe('booktabs and side-by-side table structure analysis', () => {
    it('detects paired narrow side-by-side booktabs sub-tables and keeps spanning rows intact without cross-table merging', () => {
        const ys = [458.5, 473.1, 486.0, 496.4, 506.7, 517.1, 529.2];
        const graphics: PdfGraphicsShape[] = [
            ...ys.map(y => ({kind: 'path' as const, x: 321.6, y, width: 88.8, height: 0})),
            ...ys.map(y => ({kind: 'path' as const, x: 416.8, y, width: 138.7, height: 0})),
        ];
        const atoms: PdfLayoutAtom[] = [
            atom('Operation', 321.6, 468.3, 33.0, 8), atom('Lat (ms)', 383.9, 468.3, 26.5, 8),
            atom('1. A = Madison', 321.6, 482.8, 49.3, 8), atom('5909', 395.6, 482.8, 14.8, 8),
            atom('2. A = Utah', 321.6, 493.2, 37.1, 8), atom('10', 403.0, 493.2, 7.4, 8),
            atom('3. A > Madison', 321.6, 503.5, 52.4, 8), atom('236', 399.3, 503.5, 11.1, 8),
            atom('4. Flush cache to disk', 321.6, 513.9, 69.4, 8),
            atom('5. A ≠ Utah', 321.6, 524.3, 37.8, 8), atom('374', 399.3, 524.3, 11.1, 8),
            atom('Operation', 416.8, 468.3, 33.0, 8), atom('Lat (ms)', 528.9, 468.3, 26.5, 8),
            atom('6. B = Madison', 416.8, 482.8, 48.5, 8), atom('5648', 540.6, 482.8, 14.8, 8),
            atom('7. A like ‘%Utah%’ & B ≠ Utah', 416.8, 493.2, 102.2, 8), atom('266', 544.3, 493.2, 11.1, 8),
            atom('8. A = Utah', 416.8, 503.5, 37.1, 8), atom('20', 548.0, 503.5, 7.4, 8),
            atom('9. Delete cache', 416.8, 513.9, 48.7, 8),
            atom('10. A = Utah | B = Madison', 416.8, 524.3, 87.4, 8), atom('10910', 536.9, 524.3, 18.5, 8),
        ];

        const result = analyzePdfPageLayout({atoms, graphics, width: 612, height: 792});
        expect(result.preservedRegions.filter(region => region.kind === 'table')).toHaveLength(2);
        expect(result.blocks.some(block => block.kind === 'formula')).toBe(false);
        const sources = result.blocks.map(block => block.source);
        expect(sources).toContain('4. Flush cache to disk');
        expect(sources).toContain('1. A = Madison');
        expect(sources).toContain('6. B = Madison');
        expect(sources).not.toContain('5909 6. B = Madison');
        expect(sources).not.toContain('Lat (ms) Operation');
        const flush = result.blocks.find(block => block.source === '4. Flush cache to disk')!;
        expect(flush.kind).toBe('table');
        expect(flush.preserveSource).toBe(false);
        // 跨列空右单元格行保留完整子表宽度，不被列分隔线截断。
        expect(flush.cellBounds!.width).toBeCloseTo(88.8, 1);
        const latCell = result.blocks.find(block => block.source === '5909')!;
        expect(latCell.preserveSource).toBe(true);
    });

    it('detects a two-rule narrow sub-table paired with an adjacent wide table and rejects misaligned narrow rules', () => {
        const paired = detectRuleTableRegions([
            {kind: 'path', x: 50, y: 100, width: 80, height: 0},
            {kind: 'path', x: 50, y: 140, width: 80, height: 0},
            {kind: 'path', x: 140, y: 100, width: 200, height: 0},
            {kind: 'path', x: 140, y: 140, width: 200, height: 0},
            {kind: 'path', x: 350, y: 100, width: 80, height: 0},
            {kind: 'path', x: 350, y: 140, width: 80, height: 0},
        ], 612, []);
        expect(paired).toHaveLength(3);
        expect(sideBySideTableDividers(paired)).toHaveLength(2);
        expect(sideBySideTableDividers([
            {x: 50, y: 200, width: 80, height: 40},
            {x: 50, y: 100, width: 80, height: 40},
            {x: 200, y: 100, width: 80, height: 40},
            {x: 132, y: 145, width: 80, height: 40},
        ])).toEqual([]);

        const misaligned = detectRuleTableRegions([
            {kind: 'path', x: 50, y: 100, width: 80, height: 0},
            {kind: 'path', x: 60, y: 115, width: 65, height: 0},
            {kind: 'path', x: 50, y: 130, width: 80, height: 0},
        ], 612, []);
        expect(misaligned).toEqual([]);
    });

    it('infers multi-column gutters for booktabs tables without vertical lines and handles edge cases cleanly', () => {
        const tableRect = {x: 318, y: 256, width: 240, height: 44};
        const graphics: PdfGraphicsShape[] = [
            {kind: 'path', x: 318, y: 257, width: 240, height: 0},
            {kind: 'path', x: 318, y: 283.5, width: 240, height: 0},
            {kind: 'path', x: 318, y: 299, width: 240, height: 0},
        ];
        const atoms: PdfLayoutAtom[] = [
            atom('Parquet', 323, 267, 28, 9), atom('Full', 377, 267, 14, 9), atom('+Selective', 412, 267, 37, 9),
            atom('(pushdown)', 323, 278, 43, 9), atom('decode', 377, 278, 25, 9), atom('decode', 412, 278, 25, 9),
            atom('34.1s', 323, 294, 18, 9), atom('19.3s', 377, 294, 18, 9), atom('13.1s (-32%)', 412, 294, 42, 9),
        ];
        const dividers = inferBooktabsColumnDividers([tableRect], atoms, graphics);
        expect(dividers).toHaveLength(2);
        const analyzed = analyzePdfPageLayout({atoms, graphics, width: 612, height: 792});
        expect(analyzed.blocks.map(block => block.source)).toEqual([
            'Parquet (pushdown)', 'Full decode', '+Selective decode', '34.1s', '19.3s', '13.1s (-32%)',
        ]);

        // 边界覆盖：少于 4 个原子、只有单行、不足两行多列行、跨列阻塞行首尾分段及过窄缝隙。
        expect(inferBooktabsColumnDividers([tableRect], atoms.slice(0, 2), graphics)).toEqual([]);
        expect(inferBooktabsColumnDividers([tableRect], [atom('A', 323, 267, 8, 9), atom('B', 360, 267, 8, 9), atom('C', 400, 267, 8, 9), atom('D', 440, 267, 8, 9)], graphics)).toEqual([]);
        expect(inferBooktabsColumnDividers([tableRect], [
            atom('Only one span row one', 323, 267, 100, 9), atom('Only one span row two', 323, 280, 100, 9),
            atom('Col1', 323, 293, 20, 9), atom('Col2', 400, 293, 20, 9),
        ], graphics)).toEqual([]);
        // 含首行/末行跨列阻塞行、同单元格多原子合并与过窄列缝跳过分支。
        const partial = inferBooktabsColumnDividers([{x: 50, y: 100, width: 200, height: 60}], [
            atom('Spanning header across gutter', 55, 108, 160, 8),
            atom('Left', 55, 122, 14, 8), atom('1', 71, 122, 6, 8), atom('Mid1', 82, 122, 14, 8), atom('Right1', 120, 122, 30, 8),
            atom('Left2x', 55, 136, 25, 8), atom('Mid2', 85, 136, 14, 8), atom('Right2', 120, 136, 30, 8),
            atom('Spanning footer across gutter', 55, 152, 160, 8),
        ], []);
        expect(partial).toHaveLength(1);
        expect(partial[0].y).toBeGreaterThan(100);
        expect(partial[0].y + partial[0].height).toBeLessThan(160);
    });
});

describe('vector chart and diagram text extraction, de-folding and classification', () => {
    it('classifies translatable vector chart labels while preserving metrics, codes, SQL, brands and tiny values', () => {
        expect(isFigureTickOrCode('')).toBe(true);
        expect(isFigureTickOrCode('20.0')).toBe(true);
        expect(isFigureTickOrCode('Q21')).toBe(true);
        expect(isFigureTickOrCode('Query latency')).toBe(false);

        expect(isTranslatableFigureText('Query latency (s)', 6.2)).toBe(true);
        expect(isTranslatableFigureText('(a) Query latency', 6.4)).toBe(true);
        expect(isTranslatableFigureText('查询延迟', 6.0)).toBe(true);
        expect(isTranslatableFigureText('+Selective decode', 5.7)).toBe(true);
        expect(isTranslatableFigureText('Cold run', 6.2)).toBe(true);
        expect(isTranslatableFigureText('7s', 3.4)).toBe(false);
        expect(isTranslatableFigureText('', 6)).toBe(false);
        expect(isTranslatableFigureText('20.0', 6)).toBe(false);
        expect(isTranslatableFigureText('Q10', 6)).toBe(false);
        expect(isTranslatableFigureText('SELECT DISTINCT(name) FROM t', 6)).toBe(false);
        expect(isTranslatableFigureText('“UW-Madison”', 6)).toBe(false);
        expect(isTranslatableFigureText('“school” = “UW-Madison”', 6)).toBe(false);
        expect(isTranslatableFigureText('Latency', 6)).toBe(false);
        expect(isTranslatableFigureText('S3 S3-express', 5.7)).toBe(false);
        expect(isTranslatableFigureText('10 20', 6)).toBe(false);
        expect(isTranslatableFigureText('CPU GPU', 6)).toBe(false);
        expect(isTranslatableFigureText('LiquidCache MinIO', 6)).toBe(false);
    });

    it('distinguishes vector charts from raster images and splits folded figure labels, legend rows and axis barriers', () => {
        const region = {x: 50, y: 100, width: 200, height: 100};
        expect(isVectorFigureRegion(region, [{kind: 'path', x: 50, y: 100, width: 200, height: 100}])).toBe(true);
        expect(isVectorFigureRegion(region, [{kind: 'image', x: 50, y: 100, width: 200, height: 100}, {kind: 'path', x: 50, y: 100, width: 200, height: 1}])).toBe(false);
        expect(isVectorFigureRegion(region, [{kind: 'image', x: 50, y: 100, width: 10, height: 10}, {kind: 'path', x: 50, y: 100, width: 200, height: 100}])).toBe(true);
        expect(isVectorFigureRegion(region, [{kind: 'path', x: 300, y: 300, width: 10, height: 10}])).toBe(false);

        const run0 = atom('Data', 50, 180, 13, 5.5);
        const run1 = atom('size:', 64.5, 180, 11.5, 5.5);
        const run2 = atom('8.6GB', 78, 180, 16, 5.5);
        const run3 = atom('Filter', 120, 180, 15, 5.5);
        const run4 = atom('Filter', 140, 180, 15, 5.5);
        const line = {x: 50, y: 175, width: 105, height: 6, text: 'Data size: 8.6GB Filter Filter', baseline: 180, fontSize: 5.5, fontFamily: 'sans-serif', runs: [run0, run1, run2, run3, run4]};
        const split = splitVectorFigureLine(line, [{kind: 'path', x: 100, y: 174, width: 1, height: 10}]);
        expect(split.map(entry => entry.text)).toEqual(['Data size:', '8.6GB', 'Filter', 'Filter']);
        expect(splitVectorFigureLine({...line, runs: [run1]}, [])).toHaveLength(1);
        const joined = splitVectorFigureLine({
            x: 50, y: 175, width: 40, height: 6, text: 'Cold run', baseline: 180, fontSize: 5.5, fontFamily: 'sans-serif',
            runs: [atom('Cold', 50, 180, 16, 5.5), atom('run', 67.5, 180, 12, 5.5)],
        }, []);
        expect(joined).toHaveLength(1);

        const legend1 = {x: 100, y: 110, width: 50, height: 6, text: 'Parquet (pushdown)', baseline: 115, fontSize: 5.7, fontFamily: 'sans-serif', runs: [atom('Parquet (pushdown)', 100, 115, 50, 5.7)]};
        const legend2 = {x: 100, y: 118, width: 50, height: 6, text: 'Liquid fully decoded', baseline: 123, fontSize: 5.7, fontFamily: 'sans-serif', runs: [atom('Liquid fully decoded', 100, 123, 50, 5.7)]};
        const swatch: PdfGraphicsShape = {kind: 'path', x: 88, y: 111, width: 8, height: 4};
        expect(hasAdjacentLegendSwatch(legend1, [swatch])).toBe(true);
        expect(hasAdjacentLegendSwatch(legend2, [swatch])).toBe(false);
        expect(hasFigureBarrierBetween(legend1, legend2, [{kind: 'path', x: 95, y: 116.5, width: 60, height: 0.5}])).toBe(true);
        expect(hasFigureBarrierBetween(legend1, legend2, [])).toBe(false);
    });

    it('extracts ±90 degree vertical Y-axis titles inside vector figures and ignores non-figure or raster rotated text', () => {
        const viewport = {width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792]};
        const figure = {x: 50, y: 80, width: 240, height: 120};
        const graphics: PdfGraphicsShape[] = [{kind: 'form', ...figure}];
        // -90°（自下而上）与 +90°（自上而下）坐标轴标题，以及图外/水平/非法矩阵项。
        const items = [
            {str: 'Query', width: 20, height: 6, transform: [0, 6, -6, 0, 62, 650], fontName: 'F1'},
            {str: 'latency (s)', width: 30, height: 6, transform: [0, 6, -6, 0, 62, 672], fontName: 'F1'},
            {str: 'Right axis (ms)', width: 45, height: 6, transform: [0, -6, 6, 0, 280, 700], fontName: 'F2'},
            {str: 'Fallback height axis', width: 40, height: 6, transform: [0, 6, 0, 0, 140, 660], fontName: 'MissingFont'},
            {str: 'Outside axis', width: 40, height: 6, transform: [0, 6, -6, 0, 20, 650], fontName: 'F1'},
            {str: 'Horizontal text', width: 40, height: 6, transform: [6, 0, 0, 6, 100, 650], fontName: 'F1'},
            {str: '   ', width: 5, height: 6, transform: [0, 6, -6, 0, 62, 650], fontName: 'F1'},
            {str: 'Bad', width: 5, height: 6, transform: [0, 6], fontName: 'F1'},
            {str: '100', width: 10, height: 6, transform: [0, 6, -6, 0, 70, 650], fontName: 'F1'},
            {str: 'Out of page', width: 20, height: 6, transform: [0, 6, -6, 0, 1, 800], fontName: 'F1'},
        ];
        const styles = {F1: {fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2}, F2: {}};
        const labels = extractVerticalFigureLabels(items, styles, viewport, [figure], graphics);
        expect(labels).toHaveLength(3);
        expect(labels.find(block => block.source === 'Query latency (s)')).toMatchObject({kind: 'figure-text', textAngle: -90, preserveSource: false});
        expect(labels.find(block => block.source === 'Right axis (ms)')).toMatchObject({kind: 'figure-text', textAngle: 90, preserveSource: false});
        expect(labels.find(block => block.source === 'Fallback height axis')).toMatchObject({kind: 'figure-text', textAngle: -90, fontSize: 6});
        expect(extractVerticalFigureLabels(items, styles, viewport, [figure], [{kind: 'image', ...figure}])).toEqual([]);
        expect(extractVerticalFigureLabels([], styles, viewport, [figure], graphics)).toEqual([]);
    });

    it('passes horizontalBlocks as bodyBlocks fallback inside runPdfPagePipelineTask to block overlapping margin vertical labels', async () => {
        const {runPdfPagePipelineTask} = await import('@/src/features/document-translation/services/pdfLayoutWorkerPool');
        const viewport = {width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792]};
        const figure = {x: 100, y: 120, width: 200, height: 140};
        const result = runPdfPagePipelineTask({
            atoms: [
                {text: 'Body', x: 78, y: 140, width: 20, height: 10, baseline: 148, fontSize: 10, fontFamily: 'serif'},
                {text: 'text', x: 78, y: 152, width: 20, height: 10, baseline: 160, fontSize: 10, fontFamily: 'serif'},
            ],
            rawAtoms: [
                {text: 'Body', x: 78, y: 140, width: 20, height: 10, baseline: 148, fontSize: 10, fontFamily: 'serif'},
                {text: 'text', x: 78, y: 152, width: 20, height: 10, baseline: 160, fontSize: 10, fontFamily: 'serif'},
            ],
            graphics: [{kind: 'form', ...figure}],
            width: 612,
            height: 792,
            verticalText: {
                items: [
                    // Outside figure to the left overlapping body block at x=78..98, y=140..162 -> must be blocked by horizontalBlocks fallback!
                    {str: 'Blocked axis label', width: 40, height: 6, transform: [0, 6, -6, 0, 88, 620], fontName: 'F1'},
                    // Inside figure -> must still be extracted!
                    {str: 'Inside axis label', width: 40, height: 6, transform: [0, 6, -6, 0, 120, 620], fontName: 'F1'},
                ],
                styles: {F1: {fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2}},
                transform: viewport.transform,
            },
        });
        expect(result.blocks.some(b => b.source === 'Blocked axis label')).toBe(false);
        expect(result.blocks.some(b => b.source === 'Inside axis label')).toBe(true);
    });

    it('keeps figure-text inside figure regions during reflow reading plan while enabling layout overlay replacement', () => {
        const figRegion = {id: 'figure-1', kind: 'figure' as const, x: 50, y: 100, width: 240, height: 100};
        const blocks: PdfDocumentBlock[] = [
            {segmentIndex: 0, x: 56, y: 115, width: 7, height: 48, fontSize: 6, lineHeight: 6, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'center', kind: 'figure-text', textAngle: -90, preserveSource: false, source: 'Query latency (s)'},
            {segmentIndex: 1, x: 100, y: 108, width: 60, height: 7, fontSize: 6, lineHeight: 6, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left', kind: 'figure-text', preserveSource: false, source: 'Cold run'},
            {segmentIndex: 2, x: 320, y: 120, width: 90, height: 11, fontSize: 11, lineHeight: 11, lineCount: 1, fontFamily: 'sans', fontWeight: 700, textAlign: 'left', kind: 'heading', source: '5.10 Cache dynamics'},
            {segmentIndex: 3, x: 320, y: 140, width: 240, height: 30, fontSize: 9, lineHeight: 11, lineCount: 3, fontFamily: 'serif', fontWeight: 400, textAlign: 'left', kind: 'text', source: 'Paragraph body in right column.'},
        ];
        const page: PdfDocumentPage = {pageNumber: 1, width: 612, height: 792, segmentIndexes: [0, 1, 2, 3], blocks, preservedRegions: [figRegion]};
        const overlays = pdfOverlayBlocks(page);
        expect(overlays.map(entry => entry.block.segmentIndex)).toEqual([0, 1, 2, 3]);
        expect(overlays[0].spaceBelow).toBe(0);
        expect(overlays[0].spaceRight).toBe(0);
        // 右栏单行标题能沿用本栏右沿 560，不再被误判为 0 空间。
        expect(overlays[2].spaceRight).toBeGreaterThan(100);

        const doc: ParsedDocument = {
            fileName: 'chart.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: blocks.map((block, id) => ({id, source: block.source!})),
            binary: {kind: 'pdf', bytes: new Uint8Array(), pages: [page]},
        };
        const plan = buildPdfReadingPlan(doc, page, ['查询延迟 (秒)', '冷启动', '5.10 缓存动态', '右栏正文。']);
        expect(plan.entries.some(entry => entry.kind === 'region')).toBe(true);
        expect(plan.entries.filter(entry => entry.kind === 'text').map(entry => entry.text)).toEqual(['5.10 缓存动态', '右栏正文。']);
    });

    it('merges wrapped vector-figure callouts while guarding ticks, legend swatches, horizontal barriers and tight shaded table rows', () => {
        // 矢量图表（form 背景 + 图例色块 + 水平隔离线）中的多行图注、刻度、图例与轴线隔离。
        const graphics: PdfGraphicsShape[] = [
            {kind: 'form', x: 50, y: 80, width: 250, height: 150},
            {kind: 'path', x: 170, y: 112, width: 8, height: 4},
            {kind: 'path', x: 170, y: 120, width: 8, height: 4},
            {kind: 'path', x: 60, y: 168, width: 100, height: 1},
            // 紧排底纹表格（每行高 11pt，使相邻行进入 newTableRow 的 shaded 分支）。
            {kind: 'path', x: 50, y: 300, width: 420, height: 11},
            {kind: 'path', x: 50, y: 311, width: 420, height: 11},
            {kind: 'path', x: 50, y: 322, width: 420, height: 11},
        ];
        const atoms: PdfLayoutAtom[] = [
            // 图外正文用于稳定页面基准字号。
            atom('This section evaluates query latency and cache behavior under realistic workloads.', 50, 260, 420, 9),
            // 矢量图内 2 行折行短语（正常行距合并）+ 远距离独立标签（超出 1.45x 行距不合并）+ 下方独立数值刻度。
            atom('Query latency', 65, 115, 45, 6),
            atom('overhead (s)', 65, 122, 42, 6),
            atom('100', 65, 129, 14, 6),
            // 同矢量图内多候选草稿比较（覆盖“更新更近基线草稿”与“保留更近基线草稿”两个分支）。
            atom('Draft A1', 65, 140, 10, 6),
            atom('Draft B1', 84, 142.6, 10, 6),
            atom('Draft A2', 65, 147, 10, 6),
            atom('Draft pick', 75, 150.5, 10, 6),
            atom('Draft C1', 165, 140, 10, 6),
            atom('Draft D1', 184, 142.6, 10, 6),
            atom('Draft pick newer', 175, 147, 10, 6),
            // 被水平轴线隔开的上下标签。
            atom('Upper label', 65, 165, 42, 6),
            atom('Lower label', 65, 173, 42, 6),
            // 紧邻图例色块的上下两条图例（不可合并）。
            atom('Parquet baseline', 184, 116, 52, 6),
            atom('Liquid cache', 184, 124, 42, 6),
            // 紧排底纹表格单元格。
            atom('Metric name', 60, 309, 60, 8), atom('Result', 260, 309, 40, 8),
            atom('cold latency', 60, 320, 60, 8), atom('12.5', 260, 320, 22, 8),
            atom('warm latency', 60, 331, 60, 8), atom('3.1', 260, 331, 18, 8),
        ];
        const result = analyzePdfPageLayout({atoms, graphics, width: 612, height: 792});
        const sources = result.blocks.map(block => block.source);
        expect(sources).toContain('Query latency overhead (s)');
        expect(sources).toContain('Parquet baseline');
        expect(sources).toContain('Liquid cache');
        expect(sources).toContain('Upper label');
        expect(sources).toContain('Lower label');
        expect(sources).toContain('cold latency');
        expect(sources).toContain('warm latency');
    });
});

describe('bibliography hanging-indent, non-interleaving, tight fit and clean 1-to-1 vector export', () => {
    it('merges hanging-indent URLs and citation tails without interleaving overlapping references or false year headings', () => {
        const atoms: PdfLayoutAtom[] = [
            atom('[70] SpiralDB. 2024. Vortex: An extensible columnar file format.', 318.0, 93.7, 241.3, 7.0),
            atom('https://github.com/spiraldb/vortex. Accessed: 2024.', 334.4, 101.6, 146.7, 7.0),
            atom('[75] Jacopo Tagliabue. 2024. FaaS and Furious: differential caching', 318.0, 221.2, 241.4, 7.0),
            atom('on cloud object stores for serverless query engines and analytical workloads', 334.4, 228.6, 224.8, 7.0),
            atom('arXiv:2411.08203 [cs.DB] https://arxiv.org/abs/2411.08203', 334.4, 235.5, 165.0, 7.0),
            atom('[76] Tonbo.io. 2025. Tonbo. https://github.com/tonbo-io/tonbo embedded', 318.0, 243.4, 240.2, 7.0),
            atom('database using Apache Arrow.', 334.4, 251.4, 86.7, 7.0),
            atom('[86] Qizhen Zhang, Philip A Bernstein, and Daniel S Berger.', 318.0, 514.4, 241.3, 7.0),
            atom('2021. Redy: Remote dynamic memory cache. arXiv:2112.12946', 334.4, 522.4, 223.8, 7.0),
            atom('(2021).', 334.2, 530.4, 18.7, 7.0),
        ];
        const result = analyzePdfPageLayout({atoms, graphics: [], width: 612, height: 792});
        expect(result.blocks).toHaveLength(4);
        expect(result.blocks[0].source).toContain('https://github.com/spiraldb/vortex');
        expect(result.blocks[1].source).toContain('arXiv:2411.08203');
        expect(result.blocks[1].source).not.toContain('Apache Arrow');
        expect(result.blocks[2].source).toContain('database using Apache Arrow.');
        expect(result.blocks[3]).toMatchObject({kind: 'text', preserveSource: false});
        expect(result.blocks[3].source).toContain('2021. Redy');
        expect(result.blocks[3].source).toContain('(2021).');
    });

    it('fits tight single-line cells via optional minScaleX without truncating or overflowing', () => {
        const measure = (text: string, size: number) => text.length * size * 0.72;
        const squeezed = fitPdfBlockText({
            text: '华尔街日报 23 F1', width: 45.8, height: 9.8, fontSize: 9, lineHeight: 9, minFontSize: 6, weight: 400, minScaleX: 0.84,
        }, measure);
        expect(squeezed.overflow).toBe(false);
        expect(squeezed.scaleX).toBeLessThan(1);
        expect(squeezed.lines).toEqual(['华尔街日报 23 F1']);
    });

    it('keeps valid whitespace around replaced TJ string offsets so adjacent negative kerning never merges into a malformed number', () => {
        const stream = new TextEncoder().encode('BT /F1 8 Tf 321.6 278.1 Td [(4.)-250(Flush)-250(cache)-250(to)-250(disk)]TJ ET');
        const stripped = stripPdfContentText(stream, {
            mode: 'erase-inside',
            targetRects: [{x: 320, y: 506, width: 75, height: 12, blockIndex: 0}],
            preservedRects: [{x: 360, y: 506, width: 12, height: 12}],
            toPageMatrix: [1, 0, 0, -1, 0, 792],
            fontMetrics: new Map([['F1', {twoByte: false, defaultWidth: 500}]]),
        });
        expect(stripped.ok).toBe(true);
        const output = new TextDecoder('latin1').decode(stripped.bytes);
        // 绝不出现 -1500-250 这种把两个负数粘成非法数字的写法。
        expect(output).not.toMatch(/\d-/u);
    });

    it('exports a real PDF with side-by-side tables and vertical chart Y-axis titles cleanly 1-to-1 without ghost text or continuation pages', async () => {
        const pdf = await PDFDocument.create();
        const font = await pdf.embedFont(StandardFonts.Helvetica);
        const page = pdf.addPage([612, 792]);
        // 矢量图表（含 -90° Y 轴标题与图例）
        page.drawRectangle({x: 54, y: 792 - 200, width: 240, height: 100, borderColor: rgb(0.2, 0.2, 0.2), borderWidth: 0.8});
        page.drawRectangle({x: 90, y: 792 - 120, width: 8, height: 5, color: rgb(0.2, 0.4, 0.8)});
        page.drawText('Cold run', {x: 104, y: 792 - 120, size: 6, font});
        page.drawText('Query latency (s)', {x: 64, y: 792 - 175, size: 6, font, rotate: degrees(90)});
        page.drawText('Right axis (ms)', {x: 280, y: 792 - 125, size: 6, font, rotate: degrees(-90)});
        // 并排双子表
        for (const y of [458, 474, 490, 506]) {
            page.drawLine({start: {x: 320, y: 792 - y}, end: {x: 410, y: 792 - y}, thickness: 0.5});
            page.drawLine({start: {x: 418, y: 792 - y}, end: {x: 556, y: 792 - y}, thickness: 0.5});
        }
        page.drawText('Operation', {x: 322, y: 792 - 470, size: 8, font});
        page.drawText('Lat (ms)', {x: 382, y: 792 - 470, size: 8, font});
        page.drawText('1. Flush cache', {x: 322, y: 792 - 486, size: 8, font});
        page.drawText('5909', {x: 392, y: 792 - 486, size: 8, font});
        page.drawText('2. Flush cache to disk', {x: 322, y: 792 - 502, size: 8, font});
        page.drawText('Operation', {x: 420, y: 792 - 470, size: 8, font});
        page.drawText('Lat (ms)', {x: 526, y: 792 - 470, size: 8, font});
        page.drawText('6. Delete cache', {x: 420, y: 792 - 486, size: 8, font});
        page.drawText('5648', {x: 536, y: 792 - 486, size: 8, font});
        page.drawText('7. Reload cache', {x: 420, y: 792 - 502, size: 8, font});
        page.drawText('266', {x: 540, y: 792 - 502, size: 8, font});

        const parsed = await parseBinaryDocument('vldb-regression.pdf', await pdf.save());
        expect(parsed.binary?.kind).toBe('pdf');
        const map: Record<string, string> = {
            'Cold run': '冷启动',
            'Query latency (s)': '查询延迟 (秒)',
            'Right axis (ms)': '右轴 (毫秒)',
            'Operation': '操作',
            'Lat (ms)': '延迟 (ms)',
            '1. Flush cache': '1. 清空缓存',
            '2. Flush cache to disk': '2. 刷盘清空缓存',
            '6. Delete cache': '6. 删除缓存',
            '7. Reload cache': '7. 这是一段故意超长用于触发单元格省略号二分截断的完整译文文本说明，包含大量连续重复的中文字符以确保超过两行高度上限并在末尾准确截断省略。',
        };
        const translations = parsed.segments.map(seg => map[seg.source] ?? seg.source);
        const exported = await createDocumentDownload(parsed, translations, 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fixtureFont,
        });
        const outPdf = await PDFDocument.load(exported.data as Uint8Array);
        expect(outPdf.getPageCount()).toBe(1);
        expect(outPdf.getPage(0).node.Annots()?.size() ?? 0).toBe(0);
        const [pageText] = await extractPageTexts(exported.data as Uint8Array);
        expect(pageText).toContain('冷启动');
        expect(pageText).toContain('查询延迟');
        expect(pageText).toContain('右轴');
        expect(pageText).toContain('2. 刷盘清空缓存');
        expect(pageText).toContain('6. 删除缓存');
        expect(pageText).toContain('…');
        expect(pageText).toContain('5909');
        expect(pageText).toContain('5648');
        expect(pageText).not.toContain('Flush cache to disk');
        expect(pageText).not.toContain('Delete cache');
        expect(pageText).not.toContain('译文续页');

        // 同步验证 Canvas 光栅绘制器支持竖排坐标轴标题与横向压缩。
        const rotate = vi.fn();
        const fillText = vi.fn();
        const ctx = {
            canvas: {width: 612, height: 792},
            font: '', fillStyle: '', textBaseline: '', textAlign: '', direction: 'ltr',
            save: vi.fn(), restore: vi.fn(), transform: vi.fn(), translate: vi.fn(), rotate,
            beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), fillRect: vi.fn(), fillText,
            measureText: (value: string) => ({width: value.length * 6}),
            getImageData: () => ({data: new Uint8ClampedArray(612 * 792 * 4).fill(255)}),
        };
        const canvas = {width: 612, height: 792, getContext: () => ctx} as unknown as HTMLCanvasElement;
        if (parsed.binary?.kind !== 'pdf') throw new Error('Expected PDF');
        paintPdfTranslation(canvas, {...parsed.binary.pages[0], sourceBytes: parsed.binary.bytes, translations});
        expect(rotate).toHaveBeenCalled();
        expect(fillText).toHaveBeenCalled();
    });

    it('preserves Big-O complexity, splits booktabs \\cmidrule & segmented-vertical tables, keeps trailing assignments inline, and excludes clipped Form XObject text', async () => {
        const pdf = await PDFDocument.create();
        const font = await pdf.embedFont(StandardFonts.Helvetica);
        const page = pdf.addPage([612, 792]);

        // 1. Table 1 style booktabs with Big-O complexity rows
        for (const y of [100, 118, 174]) {
            page.drawLine({start: {x: 108, y: 792 - y}, end: {x: 504, y: 792 - y}, thickness: 0.7});
        }
        page.drawText('Layer Type', {x: 112, y: 792 - 113, size: 9, font});
        page.drawText('Complexity per Layer', {x: 225, y: 792 - 113, size: 9, font});
        page.drawText('Sequential Operations', {x: 345, y: 792 - 113, size: 9, font});
        page.drawText('Self-Attention', {x: 112, y: 792 - 134, size: 9, font});
        page.drawText('O(n^2 · d)', {x: 245, y: 792 - 134, size: 9, font});
        page.drawText('O(1)', {x: 375, y: 792 - 134, size: 9, font});
        page.drawText('Recurrent', {x: 112, y: 792 - 150, size: 9, font});
        page.drawText('O(n · d^2)', {x: 245, y: 792 - 150, size: 9, font});
        page.drawText('O(n)', {x: 375, y: 792 - 150, size: 9, font});
        page.drawText('Convolutional', {x: 112, y: 792 - 166, size: 9, font});
        page.drawText('O(k · n · d^2)', {x: 245, y: 792 - 166, size: 9, font});
        page.drawText('O(1)', {x: 375, y: 792 - 166, size: 9, font});

        // 2. Table 2 style multi-level header with partial \cmidrule and metric acronyms
        page.drawLine({start: {x: 108, y: 792 - 210}, end: {x: 504, y: 792 - 210}, thickness: 0.7});
        page.drawLine({start: {x: 270, y: 792 - 224}, end: {x: 372, y: 792 - 224}, thickness: 0.5});
        page.drawLine({start: {x: 388, y: 792 - 224}, end: {x: 500, y: 792 - 224}, thickness: 0.5});
        page.drawLine({start: {x: 108, y: 792 - 240}, end: {x: 504, y: 792 - 240}, thickness: 0.7});
        page.drawLine({start: {x: 108, y: 792 - 274}, end: {x: 504, y: 792 - 274}, thickness: 0.7});
        page.drawText('Model', {x: 112, y: 792 - 236, size: 9, font});
        page.drawText('BLEU', {x: 308, y: 792 - 221, size: 9, font});
        page.drawText('Training Cost', {x: 416, y: 792 - 221, size: 9, font});
        page.drawText('EN-DE', {x: 274, y: 792 - 236, size: 9, font});
        page.drawText('EN-FR', {x: 332, y: 792 - 236, size: 9, font});
        page.drawText('EN-DE', {x: 392, y: 792 - 236, size: 9, font});
        page.drawText('EN-FR', {x: 452, y: 792 - 236, size: 9, font});
        page.drawText('Transformer (base)', {x: 112, y: 792 - 254, size: 9, font});
        page.drawText('27.3', {x: 280, y: 792 - 254, size: 9, font});
        page.drawText('38.1', {x: 338, y: 792 - 254, size: 9, font});
        page.drawText('3.3e18', {x: 422, y: 792 - 254, size: 9, font});
        page.drawText('Transformer (big)', {x: 112, y: 792 - 269, size: 9, font});
        page.drawText('28.4', {x: 280, y: 792 - 269, size: 9, font});
        page.drawText('41.8', {x: 338, y: 792 - 269, size: 9, font});
        page.drawText('2.3e19', {x: 396, y: 792 - 269, size: 9, font});
        page.drawText('2.3e19', {x: 456, y: 792 - 269, size: 9, font});

        // 3. Prose with short trailing assignment (must not become a preserved display equation)
        page.drawText('We use hidden dimension d_model = 512 and inner feed-forward dimension', {x: 108, y: 792 - 320, size: 10, font});
        page.drawText('d_ff = 2048.', {x: 108, y: 792 - 332, size: 10, font});

        // 4. Reference with trailing journal volume/pages line
        page.drawText('[13] Sepp Hochreiter and Jurgen Schmidhuber. Long short-term memory. Neural computation,', {x: 108, y: 792 - 380, size: 9, font});
        page.drawText('9(8):1735-1780, 1997.', {x: 126, y: 792 - 391, size: 9, font});

        const parsed = await parseBinaryDocument('attention-regression.pdf', await pdf.save());
        expect(parsed.binary?.kind).toBe('pdf');
        if (parsed.binary?.kind !== 'pdf') throw new Error('Expected PDF');
        const sources = parsed.segments.map(seg => seg.source);
        const blocks = parsed.binary.pages[0].blocks;

        // Table 1: row labels are separate segments and Big-O expressions are preserved
        expect(sources).toContain('Self-Attention');
        expect(sources).toContain('Recurrent');
        expect(sources).toContain('Convolutional');
        expect(sources.some(s => s.includes('Self-Attention') && s.includes('Recurrent'))).toBe(false);
        expect(sources.some(s => s.includes('O(n^2'))).toBe(false);

        // Table 2: BLEU / EN-DE / EN-FR metric acronyms preserved; model rows separated
        expect(sources).not.toContain('BLEU');
        expect(sources).not.toContain('EN-DE');
        expect(sources).not.toContain('EN-FR');
        expect(sources).toContain('Transformer (base)');
        expect(sources).toContain('Transformer (big)');
        expect(blocks.some(b => b.kind === 'table' && b.source === 'Training Cost' && b.textAlign === 'center')).toBe(true);

        // Trailing assignment merged with prose, not isolated as preserved formula
        expect(sources.some(s => s.includes('d_ff = 2048.'))).toBe(true);

        // Bibliography journal tail merged into [13]
        expect(sources.some(s => s.includes('Hochreiter') && s.includes('9(8):1735-1780, 1997.'))).toBe(true);
    });

    it('aggregates segmented per-row vertical dividers, preserves subscripted math table headers, and detects clipped Form XObject text', () => {
        // 1. Segmented vertical rules (Table 3 style) + math variable header row + subscripted single variable
        const analyzed = analyzePdfPageLayout({
            width: 612,
            height: 792,
            graphics: [
                {kind: 'path', x: 60, y: 100, width: 440, height: 0.5},
                {kind: 'path', x: 60, y: 118, width: 440, height: 0.5},
                {kind: 'path', x: 60, y: 162, width: 440, height: 0.5},
                // Per-row vertical rule segments at x=120 summing > 40% table height
                {kind: 'path', x: 120, y: 100, width: 0.5, height: 18},
                {kind: 'path', x: 120, y: 118, width: 0.5, height: 14},
                {kind: 'path', x: 120, y: 132, width: 0.5, height: 15},
                {kind: 'path', x: 120, y: 147, width: 0.5, height: 15},
                // Narrow band vertical rule near left edge (<40pt band skipped)
                {kind: 'path', x: 80, y: 100, width: 0.5, height: 62},
            ],
            atoms: [
                // Header row with subscripted d_model and multi-token math variable list
                {text: 'ID', x: 64, y: 105, width: 10, height: 9, baseline: 113, fontSize: 9, fontFamily: 'sans'},
                {text: 'N dmodel dff', x: 130, y: 105, width: 80, height: 9, baseline: 113, fontSize: 9, fontFamily: 'sans'},
                {text: 'd', x: 260, y: 105, width: 6, height: 9, baseline: 113, fontSize: 9, fontFamily: 'sans'},
                {text: 'ff', x: 266, y: 108, width: 8, height: 6, baseline: 115, fontSize: 6, fontFamily: 'sans'},
                {text: 'Description', x: 350, y: 105, width: 70, height: 9, baseline: 113, fontSize: 9, fontFamily: 'sans'},
                // Data rows inside right band (4 columns)
                {text: 'A', x: 64, y: 122, width: 8, height: 9, baseline: 130, fontSize: 9, fontFamily: 'sans'},
                {text: '6', x: 140, y: 122, width: 8, height: 9, baseline: 130, fontSize: 9, fontFamily: 'sans'},
                {text: '2048', x: 256, y: 122, width: 22, height: 9, baseline: 130, fontSize: 9, fontFamily: 'sans'},
                {text: 'Base model', x: 350, y: 122, width: 65, height: 9, baseline: 130, fontSize: 9, fontFamily: 'sans'},
                {text: 'B', x: 64, y: 138, width: 8, height: 9, baseline: 146, fontSize: 9, fontFamily: 'sans'},
                {text: '8', x: 140, y: 138, width: 8, height: 9, baseline: 146, fontSize: 9, fontFamily: 'sans'},
                {text: '4096', x: 256, y: 138, width: 22, height: 9, baseline: 146, fontSize: 9, fontFamily: 'sans'},
                {text: 'Large model', x: 350, y: 138, width: 68, height: 9, baseline: 146, fontSize: 9, fontFamily: 'sans'},
            ],
        });
        const tableTexts = analyzed.blocks.filter(b => b.kind === 'table' && !b.preserveSource).map(b => b.source);
        expect(tableTexts).toContain('Description');
        expect(tableTexts).toContain('Base model');
        expect(tableTexts).toContain('Large model');
        expect(tableTexts).not.toContain('N dmodel dff');
        expect(tableTexts).not.toContain('dff');

        // 2. extractClippedFormTextPositions catches clipped-out Form XObject ghost text with TypedArray args
        const OPS = {
            save: 10,
            restore: 11,
            transform: 12,
            paintFormXObjectBegin: 88,
            paintFormXObjectEnd: 89,
            beginText: 31,
            setLeading: 35,
            moveText: 40,
            setLeadingMoveText: 41,
            setTextMatrix: 42,
            nextLine: 43,
            showText: 44,
            showSpacedText: 45,
        };
        const glyph = (text: string) => [...text].map(unicode => ({unicode}));
        const clipped = extractClippedFormTextPositions(
            {
                fnArray: [
                    OPS.paintFormXObjectBegin,
                    OPS.transform,
                    OPS.paintFormXObjectBegin,
                    OPS.beginText,
                    OPS.setTextMatrix,
                    OPS.showText, // inside clip -> kept
                    OPS.setLeading,
                    OPS.moveText,
                    OPS.setLeadingMoveText,
                    OPS.nextLine,
                    OPS.showSpacedText, // outside clip vertically -> flagged
                    OPS.showText, // empty text -> ignored
                    OPS.paintFormXObjectEnd,
                    OPS.paintFormXObjectEnd,
                ],
                argsArray: [
                    [new Float32Array([1, 0, 0, 1, 50, 50]), new Float32Array([0, 0, 200, 150])],
                    [new Float32Array([1, 0, 0, 1, 0, 0])],
                    [[1, 0, 0, 1, 0, 0], [0, 0, 200, 140]],
                    [],
                    [new Float32Array([1, 0, 0, 10, 10, 50])],
                    [glyph('Visible')],
                    [12],
                    [0, 120],
                    [0, 80],
                    [],
                    [glyph('Input-Input Layer5')],
                    [[{unicode: '   '}]],
                    [],
                    [],
                ],
            },
            OPS,
            {width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792]},
        );
        expect(clipped).toHaveLength(1);
        expect(clipped[0].text).toBe('Input-Input Layer5');
    });
});

describe('arXiv 2312.01454v2 layout, font metrics, figure raster and run-in regressions', () => {
    it('clamps bogus short ascent metrics for letter and digit glyphs while leaving math brackets untouched', () => {
        const viewport = {width: 612, height: 792, transform: [1, 0, 0, 1, 0, 0]};
        const atoms = pdfTextAtoms([
            {str: 'Database', dir: 'ltr', hasEOL: false, transform: [8.97, 0, 0, 8.97, 53.8, 192.51], width: 35, height: 8.97, fontName: 'body'},
            {str: 'i', dir: 'ltr', hasEOL: false, transform: [8.97, 0, 0, 8.97, 100, 192.51], width: 3, height: 8.97, fontName: 'mathItalic'},
            {str: 'Bold', dir: 'ltr', hasEOL: false, transform: [8.97, 0, 0, 8.97, 120, 192.51], width: 18, height: 8.97, fontName: 'bold'},
            {str: '1', dir: 'ltr', hasEOL: false, transform: [10.91, 0, 0, 10.91, 53.8, 485.43], width: 5.61, height: 10.91, fontName: 'heading'},
            {str: 'INTRODUCTION', dir: 'ltr', hasEOL: false, transform: [10.91, 0, 0, 10.91, 70.31, 485.43], width: 86.21, height: 10.91, fontName: 'heading'},
            {str: '[', dir: 'ltr', hasEOL: false, transform: [10, 0, 0, 10, 150, 192.51], width: 4, height: 10, fontName: 'bracket'},
        ], {
            body: {ascent: 0.45, descent: 0, fontFamily: 'sans-serif'},
            mathItalic: {ascent: 0.44, descent: -0.01, fontFamily: 'sans-serif'},
            bold: {ascent: 0, descent: 0, fontFamily: 'sans-serif'},
            heading: {ascent: 0.46, descent: 0, fontFamily: 'LinBiolinumTB'},
            bracket: {ascent: 0.04, descent: -0.6, fontFamily: 'sans-serif'},
        }, viewport, true);
        expect(atoms[0].y).toBeCloseTo(192.51 - 8.97 * 0.8, 5);
        expect(atoms[1].y).toBeCloseTo(192.51 - 8.97 * 0.8, 5);
        expect(atoms[2].y).toBeCloseTo(192.51 - 8.97 * 0.8, 5);
        expect(atoms[3].y).toBeCloseTo(atoms[4].y, 5);
        expect(atoms[3].y).toBeCloseTo(485.43 - 10.91 * 0.8, 5);
        expect(atoms[5].y).toBeCloseTo(192.51 - 10 * 0.04, 5);
    });

    it('enriches generic pdfjs styles from commonObjs while preserving monospace and guarding edge inputs', () => {
        const base = {
            g_d0_f1: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
            g_d0_f2: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
            g_d0_f3: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
            g_d0_f4: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
            g_d0_f5: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
            g_d0_f6: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
            g_d0_f7: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
            g_d0_f8: {fontFamily: 'monospace', ascent: 0.68, descent: -0.22},
            g_d0_f9: {fontFamily: 'CustomFamily', ascent: 0.68, descent: -0.22},
            g_d0_f10: {fontFamily: '', ascent: 0.68, descent: -0.22},
            math: {fontFamily: 'sans-serif', ascent: 0.68, descent: -0.22},
        };
        const entries: Record<string, unknown> = {
            g_d0_f1: {name: 'NTLVIM+LinLibertineT', isSerifFont: true},
            g_d0_f2: {name: 'DJRLPJ+LinBiolinumTB', isSerifFont: false},
            g_d0_f3: {name: 'Courier', isMonospace: true},
            g_d0_f5: {name: '   '},
            g_d0_f6: {name: 123},
            g_d0_f7: {name: 'sans-serif', isSerifFont: false},
            g_d0_f10: {name: 'XQDTLK+Times-Roman', isSerifFont: true},
        };
        expect(enrichStylesWithFontInfo(base, undefined)).toBe(base);
        const enriched = enrichStylesWithFontInfo(base, {
            has: key => key !== 'math',
            get: key => {
                if (key === 'g_d0_f4') throw new Error('unreadable');
                return entries[key];
            },
        });
        expect(enriched.g_d0_f1.fontFamily).toBe('LinLibertineT, serif');
        expect(enriched.g_d0_f2.fontFamily).toBe('LinBiolinumTB');
        expect(enriched.g_d0_f3.fontFamily).toBe('monospace');
        expect(enriched.g_d0_f4.fontFamily).toBe('sans-serif');
        expect(enriched.g_d0_f5.fontFamily).toBe('sans-serif');
        expect(enriched.g_d0_f6.fontFamily).toBe('sans-serif');
        expect(enriched.g_d0_f7.fontFamily).toBe('sans-serif');
        expect(enriched.g_d0_f8.fontFamily).toBe('monospace');
        expect(enriched.g_d0_f9.fontFamily).toBe('CustomFamily');
        expect(enriched.g_d0_f10.fontFamily).toBe('Times-Roman, serif');
        expect(enriched.math.fontFamily).toBe('sans-serif');
        expect(enrichStylesWithFontInfo({g_d0_f1: {fontFamily: 'Body'}}, {has: () => true, get: () => ({name: 'Times'})})).toMatchObject({g_d0_f1: {fontFamily: 'Body'}});
    });

    it('keeps footnote superscripts attached and prevents cross-column body font from scrambling stacked figure bubbles', () => {
        const footnoteAtoms: PdfLayoutAtom[] = [
            atom('left vendor encountered over 900 events', 53.8, 553.92, 240, 8.97),
            atom('write a diagnosis report', 317.96, 559.91, 236.53, 8.97),
            atom('1', 554.49, 556.66, 3.38, 7.27),
            // Large title ensures page largestFont allows 7.27pt superscript binding
            atom('Paper Title Here', 53.8, 95, 300, 17.22),
        ];
        const footnoteLines = pdfLayoutLines(footnoteAtoms);
        expect(footnoteLines.some(line => line.text === 'write a diagnosis report1')).toBe(true);
        expect(footnoteLines.some(line => line.text === '1')).toBe(false);

        const bubbleAtoms: PdfLayoutAtom[] = [
            atom('Abstract prose line opposite right figure column', 53.8, 269.18, 240, 8.97),
            atom('Ok, I cannot find', 407.41, 267.38, 30.15, 4.2),
            atom('any more causes. Let’s', 400.66, 272.42, 38.97, 4.2),
            atom('write the report', 405.72, 277.47, 28.85, 4.2),
            // Adjacent small script right beside a larger prose run still joins its base row
            atom('x', 50, 400, 5, 10),
            atom('i', 56, 403, 3, 7),
        ];
        const lines = pdfLayoutLines(bubbleAtoms);
        expect(lines.map(line => line.text)).toEqual([
            'Ok, I cannot find',
            'Abstract prose line opposite right figure column',
            'any more causes. Let’s',
            'write the report',
            'xi',
        ]);
    });

    it('classifies multi-affiliation metadata, merges inline numbered run-ins, preserves bold non-headings, and keeps bubbles inside figure', () => {
        const boldFont = 'LinLibertineTB, serif';
        const regularFont = 'LinLibertineT, serif';
        const atoms: PdfLayoutAtom[] = [
            atom('D-Bot: Database Diagnosis System', 120, 95, 372, 17.22),
            atom('Xuanhe Zhou1, Guoliang Li1, Zhaoyan Sun1', 180, 121, 252, 11.96),
            atom('1Tsinghua University 2Pigsty 3ModelBest', 222.68, 146.87, 167.47, 9.96),
            atom('zhouxuan19@mails.tsinghua.edu.cn', 175.02, 158.82, 262.96, 9.96),
            // Bold lead-in non-heading block
            {...atom('PVLDB Artifact Availability:', 53.8, 441.92, 102, 8.97), fontFamily: boldFont},
            {...atom('   ', 156, 441.92, 2, 8.97), fontFamily: regularFont},
            // Paragraph ending with ":" followed by "(1) ..."
            atom('Here we present a simplified example (Figure 1 (c)):', 53.8, 674.47, 240, 8.97),
            atom('(1) Anomaly Notification. The user reports an alert.', 53.8, 685.43, 240, 8.97),
            // Paragraph containing "(4) " followed by "(5) ..."
            atom('Some resource issue. (4) Event Analysis. Slow query', 317.96, 483.2, 240, 8.97),
            atom('consumed 60% of the CPU time in the cluster views.', 317.96, 494.16, 240, 8.97),
            atom('(5) Optimization Advice. Add an index on the table.', 317.96, 505.12, 240, 8.97),
            // Standalone (1) / (2) list must NOT merge
            atom('Contributions. We make these contributions.', 53.8, 220, 200, 8.97),
            atom('(1) First standalone contribution item here.', 53.8, 240, 240, 8.97),
            atom('(2) Second standalone contribution item here.', 53.8, 255, 240, 8.97),
            // Figure 1: pie chart raster + tiny disjoint icons + (a) label + (b) table + (c) sentence bubble + (d) node
            atom('Human', 472, 184, 20, 5.88), atom('Classifier', 501, 184, 26, 5.88),
            atom('Expense', 430, 196.5, 22, 5.64), atom('High', 476, 196.5, 12, 5.88), atom('Low', 509, 196.5, 11, 5.88),
            atom('(a) Anomaly Events', 340.7, 247.32, 55.76, 6.24),
            atom('Ok, I cannot find any more causes. Let us write the report.', 395, 272, 50, 4.2),
            atom('D-Bot', 538, 184, 16, 5.88),
            atom('1469304832', 469, 276, 23, 4.14),
            atom('Fixed Numeric Metrics', 476, 261, 66, 6.53),
            atom('Normalization', 496, 285, 30, 4.92),
            atom('Classifier (E.g., Decision Tree)', 472, 296, 77, 5.52),
        ];
        const graphics: PdfGraphicsShape[] = [
            // Outer vector figure box
            {kind: 'path', x: 316.25, y: 173.33, width: 246.74, height: 163.18},
            // Actual pie chart raster
            {kind: 'image', x: 333.9, y: 173.35, width: 69.31, height: 65.32},
            // Tiny disjoint icons in (c)
            {kind: 'image', x: 320.99, y: 274.82, width: 6.76, height: 6.22},
            {kind: 'image', x: 382.21, y: 305.06, width: 5.45, height: 7.27},
            {kind: 'image', x: 435.96, y: 274.07, width: 4.08, height: 4.08},
        ];
        const result = analyzePdfPageLayout({atoms, graphics, width: 612, height: 792});
        const affiliation = result.blocks.find(b => b.source.includes('Tsinghua University'))!;
        expect(affiliation).toMatchObject({kind: 'metadata', preserveSource: true, textAlign: 'center'});
        const boldBlock = result.blocks.find(b => b.source === 'PVLDB Artifact Availability:')!;
        expect(boldBlock.fontWeight).toBe(600);
        expect(result.blocks.some(b => b.source.includes('Figure 1 (c)):') && b.source.includes('(1) Anomaly Notification.'))).toBe(true);
        expect(result.blocks.some(b => b.source.includes('(4) Event Analysis.') && b.source.includes('(5) Optimization Advice.'))).toBe(true);
        expect(result.blocks.filter(b => b.source.includes('standalone contribution item'))).toHaveLength(2);

        const fig = result.preservedRegions.find(r => r.kind === 'figure')!;
        expect(fig.imageRect).toEqual({x: 333.9, y: 173.35, width: 69.31, height: 65.32});
        const bubble = result.blocks.find(b => b.source.includes('cannot find any more causes'))!;
        expect(bubble.kind).toBe('figure-text');
        expect(result.blocks.find(b => b.source === 'Human')).toMatchObject({kind: 'figure-text', preserveSource: false});
        expect(result.blocks.find(b => b.source === 'Normalization')).toMatchObject({kind: 'figure-text', preserveSource: false});
        expect(result.blocks.find(b => b.source === 'D-Bot')).toMatchObject({kind: 'figure-label', preserveSource: true});
        expect(result.blocks.find(b => b.source === '1469304832')).toMatchObject({kind: 'figure-label', preserveSource: true});
    });

    it('handles all hybrid figure imageRect clustering branches cleanly', () => {
        const boxShape = (x: number, y: number, width: number, height: number): PdfGraphicsShape => ({kind: 'path', x, y, width, height});
        const img = (x: number, y: number, width: number, height: number): PdfGraphicsShape => ({kind: 'image', x, y, width, height});
        // Single tiny icon -> kept as imageRect
        const singleTiny = analyzePdfPageLayout({atoms: [], graphics: [boxShape(50, 50, 100, 100), img(60, 60, 10, 10)], width: 612, height: 792});
        expect(singleTiny.preservedRegions[0].imageRect).toEqual({x: 60, y: 60, width: 10, height: 10});
        // Multiple scattered tiny icons (< 50% of figure) -> no giant imageRect
        const scatteredTiny = analyzePdfPageLayout({atoms: [], graphics: [boxShape(50, 50, 200, 200), img(55, 55, 10, 10), img(230, 55, 10, 10)], width: 612, height: 792});
        expect(scatteredTiny.preservedRegions[0].imageRect).toBeUndefined();
        // Contiguous large rasters (>= 80% fill of union) -> unioned
        const contiguous = analyzePdfPageLayout({atoms: [], graphics: [boxShape(50, 50, 200, 100), img(50, 50, 50, 50), img(105, 50, 50, 50)], width: 612, height: 792});
        expect(contiguous.preservedRegions[0].imageRect).toEqual({x: 50, y: 50, width: 105, height: 50});
        // Disjoint large rasters (< 80% fill of union) -> largest cluster (covers both first-largest and later-largest)
        const disjoint = analyzePdfPageLayout({atoms: [], graphics: [boxShape(50, 50, 300, 200), img(50, 50, 60, 60), img(260, 180, 40, 40)], width: 612, height: 792});
        expect(disjoint.preservedRegions[0].imageRect).toEqual({x: 50, y: 50, width: 60, height: 60});
        const disjointSecond = analyzePdfPageLayout({atoms: [], graphics: [boxShape(50, 50, 300, 200), img(50, 50, 40, 40), img(240, 160, 60, 60)], width: 612, height: 792});
        expect(disjointSecond.preservedRegions[0].imageRect).toEqual({x: 240, y: 160, width: 60, height: 60});
        // Overlapping large rasters -> merged into 1 cluster
        const overlapping = analyzePdfPageLayout({atoms: [], graphics: [boxShape(50, 50, 200, 100), img(50, 50, 50, 50), img(90, 50, 50, 50)], width: 612, height: 792});
        expect(overlapping.preservedRegions[0].imageRect).toEqual({x: 50, y: 50, width: 90, height: 50});
    });

    it('keeps tiny-font run spaces and merges 3-line speech bubbles inside callout boxes despite avatar border on line 1', () => {
        // Tiny 4.11pt figure text ("adding one" + "index", 1.03pt gap) keeps word space without affecting >=6pt body text
        expect(joinRuns([
            atom('adding one', 410.93, 300.6, 20.86, 4.11),
            atom('index', 432.82, 300.6, 10.16, 4.11),
        ])).toBe('adding one index');
        expect(joinRuns([
            atom('ab', 50, 100, 10, 10),
            atom('cd', 61.05, 100, 10, 10),
        ])).toBe('abcd');

        // Speech bubble inside outer rounded rect: L0 has small avatar border path to its left, L1/L2 do not
        const graphics: PdfGraphicsShape[] = [
            {kind: 'path', x: 316.25, y: 173.33, width: 246.74, height: 163.18},
            // Bubble 1 outer box + small path box immediately left of L0
            {kind: 'path', x: 393.45, y: 260.79, width: 53.55, height: 20.13},
            {kind: 'path', x: 396.83, y: 259.11, width: 6.76, height: 7.72},
            // Non-bubble legend item with a swatch on L0 only (no enclosing callout box) -> must stay split
            {kind: 'path', x: 468, y: 196, width: 8, height: 4},
        ];
        const atoms: PdfLayoutAtom[] = [
            atom('Body text line establishing normal page font size around nine points.', 53.8, 220, 240, 8.97),
            atom('Ok, I cannot find', 407.41, 267.38, 30.15, 4.2),
            atom('any more causes. Let’s', 400.66, 272.42, 38.97, 4.2),
            atom('write the report', 405.72, 277.47, 28.85, 4.2),
            atom('Legend header', 480, 200, 40, 4.5),
            atom('Next entry text', 480, 205.5, 40, 4.5),
        ];
        const result = analyzePdfPageLayout({atoms, graphics, width: 612, height: 792});
        expect(result.blocks.some(b => b.source === 'Ok, I cannot find any more causes. Let’s write the report' && b.lineCount === 3)).toBe(true);
        expect(result.blocks.some(b => b.source === 'Legend header')).toBe(true);
        expect(result.blocks.some(b => b.source === 'Next entry text')).toBe(true);
    });
});
