/**
 * @file tests/pdfBlockFit.test.ts
 * 文件职责：验证“原版排版”阅读把译文放回原文段落矩形时的取舍、可用空白和字号收缩。
 * 主要内容：受保护内容与图表区域内的文字不被替换；段落下方与右侧的空白按相邻内容和旋转页尺寸计算；全文能适配时逐步收缩，仍放不下时保留可读预览字号并如实标记溢出。
 * 模块边界：只测试纯几何与分行，字宽由测试注入；不创建 DOM、Canvas 或 PDF。
 */
import {describe, expect, it} from 'vitest';
import type {PdfDocumentBlock, PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {buildBlockEraseRects, fitPdfBlockText, isAcademicSerifFont, isProtectedPdfBlock, pdfOverlayBlocks} from '@/src/features/document-translation/core/pdfBlockFit';

const block = (segmentIndex: number, x: number, y: number, width: number, height: number, extra: Partial<PdfDocumentBlock> = {}): PdfDocumentBlock => ({segmentIndex, x, y, width, height, fontSize: 10, lineHeight: 12, lineCount: 2, fontFamily: 'serif', fontWeight: 400, textAlign: 'left', kind: 'text', ...extra});
const page = (blocks: PdfDocumentBlock[], extra: Partial<PdfDocumentPage> = {}): PdfDocumentPage => ({pageNumber: 1, width: 600, height: 800, segmentIndexes: blocks.map(entry => entry.segmentIndex), blocks, ...extra});
/** 每个字符一个字号宽，便于手算分行。 */
const monospace = (text: string, fontSize: number) => Array.from(text).length * fontSize;

describe('PDF layout overlay block selection', () => {
    it('keeps neighbouring long captions inside their own figure widths even when their baselines differ',()=>{
        const left=block(0,48,559,96,7,{kind:'caption',lineCount:1,fontSize:6.12}),right=block(1,312,552,83,6,{kind:'caption',lineCount:1,fontSize:6.12});
        const regions=[{id:'figure',kind:'figure' as const,x:47.5,y:449,width:198,height:97},{id:'table',kind:'table' as const,x:311.5,y:449,width:232,height:90}];
        const [a,b]=pdfOverlayBlocks(page([left,right],{preservedRegions:regions}));
        expect(a.block.x+a.block.width+a.spaceRight).toBeLessThanOrEqual(245.5);expect(b.block.x+b.block.width+b.spaceRight).toBeLessThanOrEqual(543.5);
        expect(b.spaceRight).toBeGreaterThan(130);expect(a.block.width).toBe(96);expect(b.block.width).toBe(83);
        expect(a.block.x+a.block.width+a.spaceRight).toBeLessThan(b.block.x);
    });
    it('chooses the nearest matching graphic above or below a caption without shrinking its original width',()=>{
        const caption=block(0,40,105,100,10,{kind:'caption',lineCount:1});
        const above={id:'above',kind:'figure' as const,x:40,y:40,width:200,height:60};
        const below={id:'below',kind:'figure' as const,x:40,y:128,width:300,height:60};
        const [near]=pdfOverlayBlocks(page([caption],{preservedRegions:[below,above]}));
        expect(near.block.x+near.block.width+near.spaceRight).toBeGreaterThan(230);expect(near.block.x+near.block.width+near.spaceRight).toBeLessThanOrEqual(240);
        const [top]=pdfOverlayBlocks(page([caption],{preservedRegions:[below]}));
        expect(top.block.x+top.block.width+top.spaceRight).toBeGreaterThan(330);expect(top.block.x+top.block.width+top.spaceRight).toBeLessThanOrEqual(340);
        const wide={...caption,width:250};const [kept]=pdfOverlayBlocks(page([wide],{preservedRegions:[above]}));
        expect(kept.block.width).toBe(250);expect(kept.spaceRight).toBe(0);
        const ordinary=pdfOverlayBlocks(page([caption]))[0];
        for(const graphic of [{...above,y:400},{...above,x:300},{...above,x:0,width:20},{...above,y:100,height:50}]) {
            expect(pdfOverlayBlocks(page([caption],{preservedRegions:[graphic]}))[0].spaceRight).toBe(ordinary.spaceRight);
        }
    });
    it('replaces ordinary prose only and keeps protected kinds, preserved regions and empty geometry as source pixels', () => {
        const blocks = [
            block(0, 40, 40, 200, 24),
            block(1, 40, 80, 200, 24, {preserveSource: true}),
            block(2, 40, 120, 200, 12, {kind: 'formula'}), block(3, 40, 140, 200, 12, {kind: 'table'}), block(4, 40, 160, 200, 12, {kind: 'figure-label'}),
            block(5, 40, 180, 200, 12, {kind: 'metadata'}), block(6, 40, 200, 200, 12, {kind: 'footer'}),
            block(7, 310, 310, 100, 12), block(8, 40, 400, 0, 12), block(9, 40, 420, 100, 0),
            block(10, 40, 500, 200, 24, {kind: undefined}),
        ];
        const result = pdfOverlayBlocks(page(blocks, {preservedRegions: [{id: 'figure-1', kind: 'figure', x: 300, y: 300, width: 200, height: 100}]}));
        // 含词语的表格单元格（未标记保留）可以替换，数字单元格由版面分析标记为保留。
        expect(result.map(entry => entry.block.segmentIndex)).toEqual([0, 3, 7, 10]);
        const table = page([block(0, 50, 100, 60, 10, {kind: 'table'}), block(1, 300, 100, 30, 10, {kind: 'table', preserveSource: true}), block(2, 50, 130, 200, 10)], {preservedRegions: [{id: 'table-1', kind: 'table', x: 40, y: 90, width: 400, height: 60}]});
        expect(pdfOverlayBlocks(table).map(entry => entry.block.segmentIndex)).toEqual([0, 2]);
        expect(pdfOverlayBlocks(page([block(0, 40, 40, 200, 24)])).map(entry => entry.block.segmentIndex)).toEqual([0]);
    });
    it('leaves the figure/prose decision to layout analysis: prose inside an oversized figure box is still replaced', () => {
        // 跨栏的图形包围盒会圈入下方正文；只有被标记为图内标签（figure-label）的块保留原样。
        const blocks = [block(0, 318, 75, 242, 70), block(1, 100, 100, 200, 40), block(2, 250, 150, 100, 30, {kind: 'figure-label', preserveSource: true})];
        const result = pdfOverlayBlocks(page(blocks, {preservedRegions: [{id: 'figure-1', kind: 'figure', x: 0, y: 0, width: 600, height: 185}]}));
        expect(result.map(entry => entry.block.segmentIndex)).toEqual([0, 1]);
    });
    it('measures the free space below and to the right up to the nearest neighbouring content', () => {
        const blocks = [block(0, 40, 40, 200, 24), block(1, 40, 80, 200, 24), block(2, 320, 40, 200, 24), block(3, 320, 300, 200, 24)].map(entry => ({...entry, lineCount: 1}));
        const [first, second, third, fourth] = pdfOverlayBlocks(page(blocks, {preservedRegions: [{id: 'figure-1', kind: 'figure', x: 40, y: 130, width: 200, height: 60}]}));
        // 下方最近的是同栏的下一段；右侧最近的是同一行高度上的右栏。
        expect(first.spaceBelow).toBeCloseTo(80 - 64 - 1.5); expect(first.spaceRight).toBeCloseTo(320 - 240 - 6);
        // 图形区域同样限制可用高度；右侧没有同高内容时按对称页边距。
        expect(second.spaceBelow).toBeCloseTo(130 - 104 - 1.5); expect(second.spaceRight).toBeCloseTo(600 - 40 - 240 - 6);
        expect(third.spaceBelow).toBeCloseTo(300 - 64 - 1.5); expect(third.spaceRight).toBeCloseTo(0);
        expect(fourth.spaceBelow).toBeCloseTo(800 - 324 - 1.5);
    });
    it('uses the unrotated content size for quarter-turn pages and never reports negative space', () => {
        const rotated = pdfOverlayBlocks(page([block(0, 40, 560, 500, 30, {lineCount: 1})], {rotation: 90, width: 800, height: 600}))[0];
        // 旋转 90 度时内容坐标的高度是展示宽度 800，宽度是展示高度 600。
        expect(rotated.spaceBelow).toBeCloseTo(800 - 590 - 1.5); expect(rotated.spaceRight).toBeCloseTo(600 - 40 - 540 - 6);
        const reversed = pdfOverlayBlocks(page([block(0, 40, 560, 500, 30)], {rotation: 270, width: 800, height: 600}))[0];
        expect(reversed.spaceBelow).toBeCloseTo(208.5);
        const tight = pdfOverlayBlocks(page([block(0, -20, 40, 700, 790), block(1, 40, 829.5, 100, 10)]))[0];
        expect(tight.spaceBelow).toBe(0); expect(tight.spaceRight).toBe(0);
    });
    it('stops expanded copyright and centred titles before the real Attention page-one rules', () => {
        const copyright = block(0, 124.313, 73.8573744, 363.5815424, 39.8502, {lineCount: 3});
        const title = block(1, 204, 150.164, 204, 17.215, {lineCount: 1, textAlign: 'center'});
        const [first, second] = pdfOverlayBlocks(page([copyright, title], {width: 612, height: 792, layoutBoundaries: [
            {x: 108, y: 128.197, width: 396, height: 3.985}, {x: 108, y: 178.148, width: 396, height: 0},
        ]}));
        expect(first.block.y + first.block.height + first.spaceBelow).toBeLessThan(128.197);
        expect(second.block.y + second.block.height + second.spaceBelow).toBeLessThan(178.148);
        expect(second.spaceRight).toBe(0);
    });
    it('checks the expanded one-line width against lower content before borrowing vertical space', () => {
        const first = pdfOverlayBlocks(page([block(0, 40, 40, 100, 12, {lineCount: 1}), block(1, 240, 65, 200, 24)]))[0];
        expect(first.spaceRight).toBeGreaterThan(100);
        expect(first.block.y + first.block.height + first.spaceBelow).toBeLessThan(65);
        expect(pdfOverlayBlocks(page([block(0, 40, 40, 100, 12, {lineCount: 1, textAlign: 'right'})]))[0].spaceRight).toBe(0);
    });
    it.each(['cellBounds', 'panelBounds'] as const)('keeps translations inside %s even when neighbouring text leaves blank space', boundary => {
        const source = block(0, 40, 100, 60, 10, {kind: boundary === 'cellBounds' ? 'table' : 'text',
            lineCount: 1, [boundary]: {x: 30, y: 95, width: 100, height: 20}});
        const original = structuredClone(source);
        const fitted = pdfOverlayBlocks(page([source, block(-1, 200, 100, 20, 10, {kind: 'table', preserveSource: true})]))[0];
        expect(fitted.block.y + fitted.block.height + fitted.spaceBelow).toBeLessThan(115);
        expect(fitted.block.x + fitted.block.width + fitted.spaceRight).toBeLessThan(130);
        expect(fitted.spaceBelow).toBeCloseTo(3);
        expect(fitted.spaceRight).toBeCloseTo(27.5);
        const tight = pdfOverlayBlocks(page([{...source, height: 30, width: 110}]))[0];
        expect(tight.block).toMatchObject({width: 89.5, height: 14.5});
        expect(tight.spaceBelow).toBe(0); expect(tight.spaceRight).toBe(0);
        expect(source).toEqual(original);
    });
    it('fits a narrow translated table header without using space reserved for a neighbour', () => {
        const header = block(0, 414.477, 160, 46.495, 9.846, {kind: 'table', lineCount: 1,
            cellBounds: {x: 408.499, y: 159, width: 58.451, height: 12}});
        const fit = ({block, spaceRight}: ReturnType<typeof pdfOverlayBlocks>[number]) => fitPdfBlockText({
            text: '华尔街日报 23 F1', width: (block.width + spaceRight) * 0.985, height: block.height,
            fontSize: 9, lineHeight: 9, minFontSize: 6, weight: 400,
        }, (text, size) => text.length * size * 0.72);
        const [open] = pdfOverlayBlocks(page([header]));
        expect(fit(open)).toMatchObject({lines: ['华尔街日报 23 F1'], overflow: false});
        expect(open.block.x + open.block.width + open.spaceRight).toBeCloseTo(464.45);
        const [bounded] = pdfOverlayBlocks(page([header, block(1, 465, 160, 60, 12)]));
        expect(bounded.spaceRight).toBe(0);
        expect(fit(bounded).overflow).toBe(true);
    });
    it('keeps a paragraph beside its preserved QED mark without changing source line erasure geometry', () => {
        const source = block(0, 70.86614, 686.88898, 455.55796, 26.87523, {lines: [{text: 'Source line', x: 70.86614, y: 686.88898, width: 455.55796, height: 11}]});
        const mark = block(-1, 515.85144, 701.88421, 8.558, 11, {kind: 'formula', preserveSource: true});
        const overlay = pdfOverlayBlocks(page([source, mark]))[0];
        expect(overlay.block.x + overlay.block.width).toBeLessThan(mark.x);
        expect(overlay.block.lines).toBe(source.lines);
        expect(source.width).toBe(455.55796);
    });
});

describe('PDF layout overlay text fitting', () => {
    it('keeps the source size and leading when the translation fits', () => {
        const fit = fitPdfBlockText({text: '一二三四五六七八九十', width: 100, height: 24, fontSize: 10, lineHeight: 13, minFontSize: 6, weight: 400}, monospace);
        expect(fit).toEqual({fontSize: 10, lineHeight: 13, lines: ['一二三四五六七八九十'], overflow: false});
    });
    it.each(['短译文\n', '\n短译文', '\r\n \t\r\n短译文\r\n \t\r\n'])
    ('does not mark a short translation as overflowing because of boundary blank paragraphs: %j', text => {
        const input = {text, width: 100, height: 10, fontSize: 10, lineHeight: 10, minFontSize: 6, weight: 400 as const};
        const before = {...input};
        expect(fitPdfBlockText(input, monospace)).toEqual({fontSize: 10, lineHeight: 12.5, lines: ['短译文'], overflow: false});
        expect(input).toEqual(before);
    });
    it('clamps the leading ratio for single-line and very loose sources', () => {
        expect(fitPdfBlockText({text: '标题', width: 100, height: 10, fontSize: 10, lineHeight: 10, minFontSize: 6, weight: 700}, monospace).lineHeight).toBe(12.5);
        expect(fitPdfBlockText({text: '正文', width: 100, height: 40, fontSize: 10, lineHeight: 30, minFontSize: 6, weight: 400}, monospace).lineHeight).toBe(16);
    });
    it('shrinks step by step until every line fits within the available height', () => {
        // 30 个字在 100 宽、10 号字下需要 3 行共 39 高，只有 28 高可用。
        const fit = fitPdfBlockText({text: '字'.repeat(30), width: 100, height: 28, fontSize: 10, lineHeight: 13, minFontSize: 6, weight: 400}, monospace);
        expect(fit.overflow).toBe(false); expect(fit.fontSize).toBeLessThan(10); expect(fit.fontSize).toBeGreaterThanOrEqual(6);
        expect(fit.lines.join('')).toBe('字'.repeat(30));
        expect(fit.lines.length * fit.lineHeight).toBeLessThanOrEqual(28 + fit.lineHeight * 0.25);
        expect(fit.lines.every(line => monospace(line, fit.fontSize) <= 100)).toBe(true);
    });
    it('keeps a readable source-size preview when shrinking still cannot fit the full translation', () => {
        const fit = fitPdfBlockText({text: '字'.repeat(200), width: 100, height: 20, fontSize: 10, lineHeight: 13, minFontSize: 8, weight: 400}, monospace);
        expect(fit.fontSize).toBe(10); expect(fit.overflow).toBe(true); expect(fit.lines.join('')).toBe('字'.repeat(200));
        expect(fit.lineHeight).toBeLessThanOrEqual(20 + fit.lineHeight * 0.25);
    });
    it('reduces the preview only as far as needed for one line without crossing a short source box', () => {
        const fit = fitPdfBlockText({text: '字'.repeat(200), width: 100, height: 9, fontSize: 12, lineHeight: 15, minFontSize: 6, weight: 400}, monospace);
        expect(fit.fontSize).toBeLessThan(12); expect(fit.fontSize).toBeGreaterThan(6);
        expect(fit.lineHeight).toBeLessThanOrEqual(9 + fit.lineHeight * 0.25);
        expect(fit.overflow).toBe(true); expect(fit.lines.join('')).toBe('字'.repeat(200));
    });
    it('tolerates degenerate geometry and a floor above the source size', () => {
        const zero = fitPdfBlockText({text: '译文', width: 0, height: 0, fontSize: 0, lineHeight: 0, minFontSize: 0, weight: 400}, monospace);
        expect(zero.fontSize).toBe(1); expect(zero.overflow).toBe(true); expect(zero.lines.join('')).toBe('译文');
        const floorAbove = fitPdfBlockText({text: '字'.repeat(50), width: 50, height: 10, fontSize: 5, lineHeight: 6, minFontSize: 9, weight: 400}, monospace);
        expect(floorAbove.fontSize).toBe(5); expect(floorAbove.overflow).toBe(true);
    });
    it('gives up after a bounded number of steps when a measure never lets the text fit', () => {
        let calls = 0;
        // 字宽随字号缩小而反向增大，任何字号都放不下；循环必须有界。
        const fit = fitPdfBlockText({text: '字'.repeat(40), width: 100, height: 12, fontSize: 100, lineHeight: 120, minFontSize: 1, weight: 400}, (text, fontSize) => {calls += 1; return Array.from(text).length * 1000 / fontSize;});
        expect(fit.overflow).toBe(true); expect(fit.fontSize).toBeGreaterThan(1); expect(calls).toBeGreaterThan(0);
    });
    it('bounds fitting for invalid dimensions and reports a single glyph wider than the floor box', () => {
        const invalid = fitPdfBlockText({text: '尾文', width: Infinity, height: NaN, fontSize: Infinity, lineHeight: NaN, minFontSize: Infinity, weight: 400}, monospace);
        expect(Number.isFinite(invalid.fontSize)).toBe(true); expect(invalid.overflow).toBe(true);
        expect(invalid.lines.join('')).toBe('尾文');
        const narrow = fitPdfBlockText({text: '字', width: 2, height: 200, fontSize: 12, lineHeight: 12, minFontSize: 6, weight: 400}, monospace);
        expect(narrow.fontSize).toBe(6); expect(narrow.overflow).toBe(true);
    });
    it.each([NaN, Infinity])('retains the complete text and reports overflow when glyph measurement is nonfinite: %s', measured => {
        let calls = 0;
        const measure = () => {calls += 1; return measured;};
        const fit = fitPdfBlockText({text: '尾文', width: 100, height: 100, fontSize: 12, lineHeight: 16, minFontSize: 6, weight: 400}, measure);
        expect(fit.fontSize).toBe(6);
        expect(fit.overflow).toBe(true);
        expect(fit.lines.join('')).toBe('尾文');
        expect(calls).toBeGreaterThan(0);
        expect(calls).toBeLessThan(100);
    });
    it('tightens the leading once the text has shrunk, so a doubled translation fits two small lines into a one-line box', () => {
        const measure = (text: string, size: number) => text.length * size * 0.5;
        // 原文一行（高 20、字号 20、宽 200），译文六十多个字符：缩到一半字号后仍需两行，收紧行距后两行小字恰好排进原来的一行高。
        const fit = fitPdfBlockText({text: 'abcdefgh ijklmnop qrstuvwx yzabcdef ghijklmn opqrstuv wxyzabcd', width: 200, height: 20, fontSize: 20, lineHeight: 20, minFontSize: 10, weight: 400}, measure);
        expect(fit.overflow).toBe(false);
        expect(fit.lines).toHaveLength(2);
        expect(fit.lineHeight / fit.fontSize).toBeCloseTo(1.12, 5);
        // 没有缩小时保持原来的行距比例。
        const roomy = fitPdfBlockText({text: 'short', width: 200, height: 40, fontSize: 20, lineHeight: 30, minFontSize: 10, weight: 400}, measure);
        expect(roomy.lineHeight / roomy.fontSize).toBeCloseTo(1.5, 5);
    });
    it('maintains comfortable vertical leading floors for CJK paragraphs on tight English source leading', () => {
        // 英文紧凑原文 10pt 字号 / 11pt 行距（1.1x）：中文译文应抬高到至少 1.24x，避免汉字上下贴行。
        const fit = fitPdfBlockText({
            text: '基于自注意力机制的神经网络架构能够显著提升序列建模的并行化效率与翻译质量。',
            width: 180, height: 60, fontSize: 10, lineHeight: 11, minFontSize: 6, weight: 400,
        }, monospace);
        expect(fit.overflow).toBe(false);
        expect(fit.lines.length).toBeGreaterThanOrEqual(2);
        expect(fit.lineHeight / fit.fontSize).toBeGreaterThanOrEqual(1.24);
    });
    it('handles dense multi-line and protected blocks with right-column heading expansion consistently', () => {
        const blocks = [
            // 左栏多行正文 + 右侧保留公式符号
            {segmentIndex: 0, kind: 'text' as const, x: 40, y: 60, width: 220, height: 48, fontSize: 10, lineHeight: 14, lineCount: 3, fontWeight: 400 as const, fontFamily: 'Times', textAlign: 'left' as const},
            {segmentIndex: -1, kind: 'formula' as const, preserveSource: true, x: 235, y: 72, width: 20, height: 14, fontSize: 10, lineHeight: 14, lineCount: 1, fontWeight: 400 as const, fontFamily: 'Times', textAlign: 'left' as const},
            // 右栏单行短标题 + 同栏多行正文（单行标题可借用同栏右边界，同时仍受下方正文约束）
            {segmentIndex: 1, kind: 'heading' as const, x: 310, y: 60, width: 80, height: 14, fontSize: 11, lineHeight: 14, lineCount: 1, fontWeight: 700 as const, fontFamily: 'Times', textAlign: 'left' as const},
            {segmentIndex: 2, kind: 'text' as const, x: 310, y: 90, width: 220, height: 48, fontSize: 10, lineHeight: 14, lineCount: 3, fontWeight: 400 as const, fontFamily: 'Times', textAlign: 'left' as const},
            // 位于标题延展区下方偏右的邻接块，验证 spaceRight > 0 时的二次下方扫描仍然精准生效
            {segmentIndex: 3, kind: 'text' as const, x: 420, y: 80, width: 100, height: 10, fontSize: 10, lineHeight: 12, lineCount: 1, fontWeight: 400 as const, fontFamily: 'Times', textAlign: 'left' as const},
        ];
        const page = {pageNumber: 1, width: 600, height: 800, blocks, segmentIndexes: [0, 1, 2, 3]};
        const overlays = pdfOverlayBlocks(page);
        expect(overlays).toHaveLength(4);
        const leftParagraph = overlays.find(entry => entry.block.segmentIndex === 0)!;
        const rightHeading = overlays.find(entry => entry.block.segmentIndex === 1)!;
        expect(leftParagraph.block.width).toBeCloseTo(193.5, 1);
        expect(leftParagraph.spaceRight).toBe(0);
        expect(rightHeading.spaceRight).toBeGreaterThan(100);
        // 标题向右扩展覆盖 x=420 的下方块（y=80），spaceBelow 被准确限制在 80 - (60 + 14) - 1.5 = 4.5
        expect(rightHeading.spaceBelow).toBeCloseTo(4.5, 1);
    });

    it('resolves same-column right bounds across multiple multi-line blocks and stops right-neighbour scans beyond edge', () => {
        const heading = block(0, 320, 40, 80, 12, {lineCount: 1});
        const wideCol = block(1, 320, 70, 220, 30, {lineCount: 3});
        const narrowCol = block(2, 322, 110, 140, 30, {lineCount: 2});
        const farCol = block(3, 560, 40, 30, 12, {lineCount: 2});
        const farRight = block(4, 595, 40, 10, 12, {lineCount: 1});
        const overlays = pdfOverlayBlocks(page([heading, wideCol, narrowCol, farCol, farRight], {width: 600, height: 800}));
        expect(overlays[0].spaceRight).toBeGreaterThan(100);
        expect(overlays[0].block.x + overlays[0].block.width + overlays[0].spaceRight).toBeLessThanOrEqual(544);
    });

    it('caps left-column single-line headings at sameColumnRight when a right multi-line column exists, without affecting single-column layouts', () => {
        const leftHeading = block(0, 50, 40, 90, 12, {kind: 'heading', lineCount: 1});
        const leftWideSingle = block(1, 50, 62, 260, 12, {lineCount: 1});
        const leftBody = block(2, 50, 90, 230, 48, {lineCount: 3});
        const rightBody = block(3, 320, 120, 230, 48, {lineCount: 3});
        const twoCol = pdfOverlayBlocks(page([leftHeading, leftWideSingle, leftBody, rightBody], {width: 612, height: 792}));
        // Left heading stops at left column right edge (50 + 230 = 280), never crossing the gutter (280..320) into right column
        const headingOverlay = twoCol.find(entry => entry.block.segmentIndex === 0)!;
        expect(headingOverlay.block.x + headingOverlay.block.width + headingOverlay.spaceRight).toBeCloseTo(280);
        expect(headingOverlay.block.x + headingOverlay.block.width + headingOverlay.spaceRight).toBeLessThan(rightBody.x);
        // Single-line block already wider than sameColumnRight keeps width intact and gets 0 spaceRight
        const wideOverlay = twoCol.find(entry => entry.block.segmentIndex === 1)!;
        expect(wideOverlay.spaceRight).toBe(0);

        // Without a right-hand multi-line column, left single-line heading still uses symmetric page margin (612 - 50 - 6 = 556)
        const singleCol = pdfOverlayBlocks(page([leftHeading, leftBody], {width: 612, height: 792}));
        const singleHeading = singleCol.find(entry => entry.block.segmentIndex === 0)!;
        expect(singleHeading.block.x + singleHeading.block.width + singleHeading.spaceRight).toBeCloseTo(612 - 50 - 6);
    });

    it('prevents spaceRight from spilling through partially overlapping figures or tables while allowing nested interior boxes', () => {
        const lineNearFigure = block(0, 40, 100, 160, 12, {lineCount: 1});
        const lineNearTable = block(1, 40, 260, 160, 12, {lineCount: 1});
        const lineWithInnerBox = block(2, 40, 420, 160, 12, {lineCount: 1});
        const nestedMarker = block(-1, 100, 420, 20, 12, {kind: 'formula', preserveSource: true});
        const rightNeighbour = block(3, 360, 420, 100, 12, {lineCount: 1});
        const overlays = pdfOverlayBlocks(page(
            [lineNearFigure, lineNearTable, lineWithInnerBox, nestedMarker, rightNeighbour],
            {
                width: 600,
                height: 800,
                preservedRegions: [
                    // Starts inside lineNearFigure (x=180 < blockRight-1=199) and extends past blockRight (right=380 > 200)
                    {id: 'figure-overlap', kind: 'figure', x: 180, y: 90, width: 200, height: 80},
                    {id: 'table-overlap', kind: 'table', x: 185, y: 250, width: 220, height: 80},
                ],
            },
        ));
        expect(overlays.find(entry => entry.block.segmentIndex === 0)!.spaceRight).toBe(0);
        expect(overlays.find(entry => entry.block.segmentIndex === 1)!.spaceRight).toBe(0);
        // Nested box completely inside lineWithInnerBox (100..120 <= 200) must not block expansion up to rightNeighbour (360)
        expect(overlays.find(entry => entry.block.segmentIndex === 2)!.spaceRight).toBeCloseTo(360 - 200 - 6);
    });

    it('excludes blocks inside raster figure imageRect while preserving captions, external prose, and vector-only figure text', () => {
        const rasterRect = {x: 196.559, y: 72.002, width: 218.88, height: 322.416};
        const insideOcr = block(0, 240, 140, 90, 12, {kind: 'text'});
        const insideRotatedOcr = block(1, 210, 200, 12, 60, {kind: 'text', textAngle: -90});
        const captionBelow = block(2, 196.559, 405, 218.88, 12, {kind: 'caption', lineCount: 1});
        const externalProse = block(3, 72, 430, 468, 24, {kind: 'text'});
        const vectorLabel = block(4, 100, 520, 60, 10, {kind: 'figure-text', lineCount: 1});
        const overlays = pdfOverlayBlocks(page(
            [insideOcr, insideRotatedOcr, captionBelow, externalProse, vectorLabel],
            {
                width: 612,
                height: 792,
                preservedRegions: [
                    {id: 'figure-1', kind: 'figure', ...rasterRect, hasRasterImage: true, imageRect: rasterRect},
                    {id: 'figure-2', kind: 'figure', x: 80, y: 500, width: 140, height: 80},
                ],
            },
        ));
        expect(overlays.map(entry => entry.block.segmentIndex)).toEqual([2, 3, 4]);
    });

    it('pushes block y below an intruding horizontal rule without mutating source lines', () => {
        const lines = [{text: 'Heading touching rule', x: 50, y: 120, width: 200, height: 12}];
        const heading = block(0, 50, 120, 200, 16, {lineCount: 1, fontSize: 12, lines});
        const overlays = pdfOverlayBlocks(page([heading], {
            layoutBoundaries: [
                {x: 40, y: 118, width: 220, height: 3},
                {x: 300, y: 118, width: 100, height: 3},
            ],
        }));
        expect(overlays[0].block.y).toBeCloseTo(121.5);
        expect(overlays[0].block.lines).toBe(lines);
        expect(heading.y).toBe(120);
    });

    it('matches academic serif families and excludes sans/biolinum/monospace families', () => {
        for (const family of [
            'serif', 'Times-Roman', 'AAAAAH+TimesNewRomanPSMT', 'NTLVIM+LinLibertineT',
            'XQDTLK+LinLibertineTB', 'DDWMMS+LinLibertineTI', 'ZIBAPG+LinLibertineTBI',
            'NimbusRomNo9L-Regu', 'CMR10', 'CMBX12', 'CMTI10', 'CMCSC10', 'LMRoman10-Regular',
            'Palatino', 'URWPalladioL-Roma', 'AAAAAH+Charter-Italic', 'XCharter-Roman',
            'EBGaramond', 'MinionPro-Regular', 'STIXGeneral', 'Georgia', 'Cambria',
            'Baskerville', 'Bookman', 'Century', 'Utopia', 'SourceSerif4', 'NotoSerifCJKsc',
            'Songti SC', 'PMingLiU',
        ]) {
            expect(isAcademicSerifFont(family), family).toBe(true);
        }
        for (const family of [
            '', 'sans', 'sans-serif', 'DJRLPJ+LinBiolinumTB', 'DJRLPJ+LinBiolinumTI',
            'Helvetica', 'Arial', 'Verdana', 'Calibri', 'Tahoma', 'Courier', 'Consolas',
            'RobotoMono', 'Inconsolata', 'Inter', 'Lato', 'OpenSans', 'SourceSans3', 'NotoSansCJKsc',
        ]) {
            expect(isAcademicSerifFont(family), family).toBe(false);
        }
        expect(isProtectedPdfBlock({preserveSource: true, kind: 'text'})).toBe(true);
        expect(isProtectedPdfBlock({kind: 'metadata'})).toBe(true);
        expect(isProtectedPdfBlock({kind: 'footer'})).toBe(true);
        expect(isProtectedPdfBlock({kind: 'formula'})).toBe(true);
        expect(isProtectedPdfBlock({kind: 'figure-label'})).toBe(true);
        expect(isProtectedPdfBlock({kind: 'text'})).toBe(false);
        expect(isProtectedPdfBlock({kind: undefined})).toBe(false);
    });

    it('clips erase rects against rules, sibling blocks, and inline marks while bridging safe intra-paragraph slits', () => {
        // Affiliation #9 vs preserved email #10 below (gap 1.99pt < default padBottom 2pt)
        const affiliation = block(8, 222.68, 139.95, 167.47, 12.36, {lineCount: 1, fontSize: 9.96});
        const email = block(-1, 175.02, 154.3, 262.96, 9.96, {kind: 'metadata', preserveSource: true});
        const affRects = buildBlockEraseRects({block: affiliation, siblingBlocks: [email]});
        expect(affRects).toHaveLength(1);
        expect(affRects[0].bottom).toBeCloseTo(154.05);

        // Horizontal rules above & below clip top/bottom cleanly with 0.5pt clearance
        const body = block(0, 50, 100, 200, 12, {lineCount: 1, fontSize: 10});
        const ruleClipped = buildBlockEraseRects({
            block: body,
            layoutBoundaries: [
                {x: 50, y: 98.5, width: 200, height: 0.5},
                {x: 50, y: 112.5, width: 200, height: 0.5},
                {x: 300, y: 98.5, width: 100, height: 0.5},
                {x: 50, y: 105, width: 200, height: 0.5},
            ],
        });
        expect(ruleClipped).toHaveLength(1);
        expect(ruleClipped[0].top).toBeCloseTo(99.5);
        expect(ruleClipped[0].bottom).toBeCloseTo(112.0);

        // Sibling above, grazing top/bottom, inline horizontal split, and fully covered collapse
        const line = block(1, 50, 100, 100, 12, {lineCount: 1, fontSize: 10});
        const sibAbove = {x: 50, y: 88, width: 100, height: 11.6};
        const sibGrazeTop = {x: 50, y: 90, width: 100, height: 11};
        const sibGrazeBot = {x: 50, y: 111, width: 100, height: 11};
        const sibInline = {x: 90, y: 100, width: 20, height: 12};
        const sibFar = {x: 200, y: 100, width: 20, height: 12};
        const sibAboveFar = {x: 50, y: 50, width: 100, height: 10};
        const complex = buildBlockEraseRects({
            block: line,
            siblingBlocks: [line, sibAbove, sibGrazeTop, sibGrazeBot, sibInline, sibFar, sibAboveFar],
        });
        expect(complex).toHaveLength(2);
        expect(complex[0].top).toBeCloseTo(101);
        expect(complex[0].bottom).toBeCloseTo(111);
        expect(complex[0].right).toBeCloseTo(90);
        expect(complex[1].left).toBeCloseTo(110);

        // Fully occluded block returns empty array (vertical collapse & horizontal full cover)
        expect(buildBlockEraseRects({block: line, siblingBlocks: [{x: 40, y: 90, width: 120, height: 30}]})).toEqual([]);
        expect(buildBlockEraseRects({
            block: line,
            siblingBlocks: [{x: 40, y: 89, width: 120, height: 11.4}, {x: 40, y: 111.6, width: 120, height: 10}],
            padding: {x: 0, top: 2, bottom: 2},
        }).every(r => r.bottom > r.top)).toBe(true);
        expect(buildBlockEraseRects({
            block: block(2, 50, 100, 100, 1, {lineCount: 1, fontSize: 10}),
            boundary: {x: 50, y: 100, width: 100, height: 0.5},
        })).toEqual([]);
        expect(buildBlockEraseRects({
            block: line,
            siblingBlocks: [{x: 40, y: 90, width: 120, height: 15}, {x: 40, y: 100, width: 120, height: 15}],
        })).toEqual([]);
        expect(buildBlockEraseRects({
            block: block(3, 50, 100, 10, 10, {lineCount: 1}),
            siblingBlocks: [{x: 50, y: 95, width: 10, height: 5.3}, {x: 50, y: 100, width: 10, height: 5.2}],
            padding: {x: 0, top: 0, bottom: 0},
        })).toEqual([]);
        expect(buildBlockEraseRects({
            block: line,
            layoutBoundaries: [{x: 40, y: 100, width: 120, height: 0}],
            siblingBlocks: [{x: 40, y: 99, width: 120, height: 1.5}],
        }).length).toBeGreaterThanOrEqual(0);
        // Tight figure-text padding and barrier-aware slit bridging
        const figText = block(4, 496, 280, 30, 6, {kind: 'figure-text', lineCount: 1, fontSize: 4.92});
        const figErase = buildBlockEraseRects({
            block: figText,
            preservedRegions: [{x: 400, y: 200, width: 200, height: 200, kind: 'figure'}],
            siblingBlocks: [{x: 469, y: 271.8, width: 30, height: 5.05}],
        });
        expect(figErase).toHaveLength(1);
        expect(figErase[0].top).toBeCloseTo(279.5);
        expect(figErase[0].bottom).toBeCloseTo(287);

        // Two lines separated by a 3pt slit bridge cleanly when clear, stay split across a rule or sibling
        const twoLines = block(5, 50, 100, 100, 28, {
            lineCount: 2,
            lines: [
                {x: 50, y: 100, width: 100, height: 10, text: 'Line 1'},
                {x: 50, y: 115.5, width: 100, height: 10, text: 'Line 2'},
            ],
        });
        expect(buildBlockEraseRects({block: twoLines})).toHaveLength(1);
        expect(buildBlockEraseRects({block: twoLines, layoutBoundaries: [{x: 50, y: 113, width: 100, height: 0.5}]})).toHaveLength(2);
        expect(buildBlockEraseRects({block: twoLines, siblingBlocks: [{x: 50, y: 112.5, width: 100, height: 2}]})).toHaveLength(2);

        // Split-piece non-overlap paths across multiple formulas, rules, and siblings + vertical rule/sibling collapse
        const wideLine = block(6, 50, 100, 200, 12, {lineCount: 1, fontSize: 10});
        const splitMulti = buildBlockEraseRects({
            block: wideLine,
            preservedRegions: [
                {x: 90, y: 100, width: 20, height: 12, kind: 'formula'},
                {x: 60, y: 100, width: 10, height: 12, kind: 'formula'},
            ],
            layoutBoundaries: [{x: 50, y: 99, width: 35, height: 0.5}],
            siblingBlocks: [{x: 50, y: 112.5, width: 35, height: 4}],
        });
        expect(splitMulti.length).toBeGreaterThanOrEqual(2);
        expect(buildBlockEraseRects({
            block: block(6, 50, 100, 200, 1, {lineCount: 1, fontSize: 10}),
            layoutBoundaries: [
                {x: 50, y: 99, width: 200, height: 1},
                {x: 50, y: 101, width: 200, height: 1},
            ],
        })).toEqual([]);
        expect(buildBlockEraseRects({
            block: wideLine,
            siblingBlocks: [
                {x: 50, y: 90, width: 200, height: 10.5},
                {x: 50, y: 112, width: 200, height: 4},
            ],
            padding: {x: 0, top: 0, bottom: 0},
        }).every(r => r.bottom > r.top)).toBe(true);
        expect(buildBlockEraseRects({
            block: block(7, 50, 100, 100, 10, {lineCount: 1, fontSize: 10}),
            siblingBlocks: [
                {x: 50, y: 90, width: 100, height: 10.2},
                {x: 50, y: 109.8, width: 100, height: 5},
            ],
            padding: {x: 0, top: 0, bottom: 0},
        }).every(r => r.bottom > r.top)).toBe(true);
        expect(buildBlockEraseRects({
            block: block(8, 50, 100, 100, 10, {lineCount: 1, fontSize: 10}),
            layoutBoundaries: [
                {x: 50, y: 90, width: 100, height: 15},
            ],
        })).toHaveLength(1);
        expect(buildBlockEraseRects({
            block: block(9, 50, 100, 100, 0.5, {lineCount: 1, fontSize: 10}),
            siblingBlocks: [
                {x: 50, y: 95, width: 100, height: 5.5},
                {x: 50, y: 100.5, width: 100, height: 5},
            ],
            padding: {x: 0, top: 0, bottom: 0},
        })).toEqual([]);
        // Centered table cell widens symmetrically inside cellBounds
        const centered = block(11, 60, 100, 40, 12, {
            kind: 'table', textAlign: 'center', lineCount: 1,
            cellBounds: {x: 40, y: 98, width: 80, height: 16},
        });
        const [centeredOverlay] = pdfOverlayBlocks(page([centered]));
        expect(centeredOverlay.block.x).toBe(42);
        expect(centeredOverlay.block.width).toBe(76);
        // Preserved formula spanning all split pieces hits early break; edge-hugging formula skips narrow sliver
        expect(buildBlockEraseRects({
            block: wideLine,
            preservedRegions: [
                {x: 100, y: 100, width: 20, height: 12, kind: 'formula'},
                {x: 40, y: 100, width: 220, height: 12, kind: 'formula'},
            ],
        })).toEqual([]);
        expect(buildBlockEraseRects({
            block: wideLine,
            preservedRegions: [{x: 50, y: 100, width: 10, height: 12, kind: 'formula'}],
        })).toEqual([{left: 60, top: 99, right: 251, bottom: 114}]);
    });

    it('balances 1-char CJK orphan wraps in tight boxes without breaking valid wraps', () => {
        // Figure 1(d) Fixed Labeles: 21.51x15.89 box at 6.53pt -> 固定\n标签 instead of 固定标\n签
        const fit = fitPdfBlockText({
            text: '固定标签',
            width: 21.51 * 0.985,
            height: 15.89,
            fontSize: 6.53,
            lineHeight: 6.53,
            minFontSize: 3.6,
            weight: 400,
        }, monospace);
        expect(fit.overflow).toBe(false);
        expect(fit.lines).toEqual(['固定', '标签']);

        // Balanced or non-orphan edge cases remain untouched
        expect(fitPdfBlockText({text: '一二三四', width: 25, height: 30, fontSize: 10, lineHeight: 12, minFontSize: 6, weight: 400}, monospace).lines).toEqual(['一二', '三四']);
        expect(fitPdfBlockText({text: '一A签', width: 22, height: 30, fontSize: 10, lineHeight: 12, minFontSize: 6, weight: 400}, monospace).lines).toEqual(['一A', '签']);
        expect(fitPdfBlockText({text: '一二A签', width: 32, height: 30, fontSize: 10, lineHeight: 12, minFontSize: 6, weight: 400}, monospace).lines).toEqual(['一二A', '签']);
        expect(fitPdfBlockText({text: '一二三', width: 20, height: 30, fontSize: 10, lineHeight: 12, minFontSize: 6, weight: 400}, monospace).lines).toEqual(['一二', '三']);
        expect(fitPdfBlockText({
            text: '一固定签',
            width: 31,
            height: 40,
            fontSize: 10,
            lineHeight: 12,
            minFontSize: 6,
            weight: 400,
        }, (text, size) => (text === '定签' ? 99 : Array.from(text).length * size)).lines).toEqual(['一固定', '签']);
    });
});
