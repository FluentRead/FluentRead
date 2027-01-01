import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {PDFDocument} from 'pdf-lib';
import type {ParsedDocument} from '@/src/features/document-translation/core/document';
import {
    collectPdfFigureImageTargets,
    extractFigureContextCaption,
    groupDiagramOcrLines,
    isBlockCoveredByFigureRect,
    isRegionCoveredByFigureRect,
    isTranslatableDiagramImageText,
    pdfFigureImageKey,
    prioritizePdfFigureTargets,
    type PdfTranslatedFigureImage,
} from '@/src/features/document-translation/core/pdfFigureImages';
import {extractVerticalFigureLabels} from '@/src/features/document-translation/core/pdfFigureText';
import {createPdfFigureImageWorkflow} from '@/src/features/document-translation/services/pdfFigureImageTranslate';
import {renderPdf} from '@/src/features/document-translation/services/pdfExport';
import {
    pdfFigureTranslationChineseMessages,
    pdfFigureTranslationMessages,
} from '@/src/core/i18n/messages/pdfFigureTranslation';
import {analyzePdfPageLayout} from '@/src/features/document-translation/core/pdfLayoutAnalysis';
import {
    extractClippedFormTextPositions,
    joinPdfSourceLines,
    type PdfLayoutAtom,
} from '@/src/features/document-translation/core/pdfLayoutGeometry';
import {inferBooktabsColumnDividers} from '@/src/features/document-translation/core/pdfTableStructure';
import {filterClippedFormTextAtoms} from '@/src/features/document-translation/services/pdfParse';
import {createDocumentExportWorkflow} from '@/src/features/document-translation/services/exportWorkflow';
import {createDocumentTaskState} from '@/src/features/document-translation/ui/useDocumentTasks';

const ocrMocks = vi.hoisted(() => ({
    recognizeImage: vi.fn(),
    inpaintTextRegions: vi.fn(),
    observeImageSourceAppearances: vi.fn(),
    drawTranslatedImageText: vi.fn(),
    getImageSourceTextStyle: vi.fn(),
    getImageTextBackgroundColor: vi.fn(),
    getImageTextBackgroundRgb: vi.fn(),
    harmonizeImageSiblingFontSizes: vi.fn(),
    mightNeedRareImageFont: vi.fn(),
    prepareRareImageFont: vi.fn(),
    inferNormalImageAlignments: vi.fn(),
    isAmbiguousEqualWidthParagraph: vi.fn(),
}));

vi.mock('@/src/features/image-translation/ocr/ocrRuntime', () => ({
    recognizeImage: ocrMocks.recognizeImage,
}));
vi.mock('@/src/features/image-translation/rendering/sourceAppearance', () => ({
    observeImageSourceAppearances: ocrMocks.observeImageSourceAppearances,
}));
vi.mock('@/src/features/image-translation/rendering/rendering', () => ({
    drawTranslatedImageText: ocrMocks.drawTranslatedImageText,
    getImageSourceTextStyle: ocrMocks.getImageSourceTextStyle,
    getImageTextBackgroundColor: ocrMocks.getImageTextBackgroundColor,
    getImageTextBackgroundRgb: ocrMocks.getImageTextBackgroundRgb,
    harmonizeImageSiblingFontSizes: ocrMocks.harmonizeImageSiblingFontSizes,
}));
vi.mock('@/src/features/image-translation/rendering/imageTextFont', () => ({
    IMAGE_TEXT_FONT: 'sans-serif',
    mightNeedRareImageFont: ocrMocks.mightNeedRareImageFont,
    prepareRareImageFont: ocrMocks.prepareRareImageFont,
}));
vi.mock('@/src/features/image-translation/layout/sourceAlignment', () => ({
    inferNormalImageAlignments: ocrMocks.inferNormalImageAlignments,
    isAmbiguousEqualWidthParagraph: ocrMocks.isAmbiguousEqualWidthParagraph,
}));

import {
    hasDiagramVisualBarrier,
    renderTranslatedDocumentFigure,
    rerenderDocumentFigureLines,
} from '@/src/features/image-translation/runtime/offscreen/documentFigureRender';

// Valid minimal 1x1 white PNG for PDF embedding tests.
const MINIMAL_PNG = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
    0x54, 0x08, 0xd7, 0x63, 0xf8, 0xff, 0xff, 0x3f,
    0x00, 0x05, 0xfe, 0x02, 0xfe, 0xdc, 0xcc, 0x59,
    0xe7, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makePdfDocument(pages: NonNullable<Extract<ParsedDocument['binary'], {kind: 'pdf'}>['pages']>): ParsedDocument {
    return {
        fileName: 'attention.pdf',
        format: 'pdf',
        label: 'PDF',
        parts: [],
        segments: [{id: 0, source: 'Hello world'}],
        binary: {
            kind: 'pdf',
            bytes: new Uint8Array([1, 2, 3]),
            pages,
        },
    };
}

function makeSolidPixels(width: number, height: number, rgba: [number, number, number, number]): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = rgba[0];
        data[i + 1] = rgba[1];
        data[i + 2] = rgba[2];
        data[i + 3] = rgba[3];
    }
    return data;
}

function paintRect(
    data: Uint8ClampedArray,
    width: number,
    rect: {x0: number; y0: number; x1: number; y1: number},
    rgba: [number, number, number, number],
): void {
    for (let y = rect.y0; y < rect.y1; y += 1) {
        for (let x = rect.x0; x < rect.x1; x += 1) {
            const offset = (y * width + x) * 4;
            data[offset] = rgba[0];
            data[offset + 1] = rgba[1];
            data[offset + 2] = rgba[2];
            data[offset + 3] = rgba[3];
        }
    }
}

describe('pdfFigureImages core', () => {
    it('builds stable keys and collects valid embedded raster figure targets across normal and rotated pages', () => {
        expect(pdfFigureImageKey(4, 'figure-2')).toBe('4:figure-2');
        expect(collectPdfFigureImageTargets(null)).toEqual([]);
        expect(collectPdfFigureImageTargets({
            fileName: 'note.txt',
            format: 'txt',
            label: 'TXT',
            parts: [],
            segments: [],
        })).toEqual([]);

        const doc = makePdfDocument([
            {
                pageNumber: 1,
                width: 600,
                height: 800,
                scanned: true,
                blocks: [],
                segmentIndexes: [],
                preservedRegions: [
                    {id: 'figure-scan', kind: 'figure', x: 50, y: 50, width: 200, height: 200, hasRasterImage: true},
                ],
            },
            {
                pageNumber: 2,
                width: 600,
                height: 800,
                blocks: [],
                segmentIndexes: [],
            },
            {
                pageNumber: 3,
                width: 600,
                height: 800,
                blocks: [],
                segmentIndexes: [],
                preservedRegions: [
                    {id: 'table-1', kind: 'table', x: 50, y: 50, width: 300, height: 200, hasRasterImage: true},
                    {id: 'figure-vector', kind: 'figure', x: 50, y: 50, width: 300, height: 200},
                    {id: 'figure-nan', kind: 'figure', x: Number.NaN, y: 50, width: 100, height: 100, hasRasterImage: true},
                    {id: 'figure-tiny', kind: 'figure', x: 10, y: 10, width: 20, height: 18, hasRasterImage: true},
                    {id: 'figure-bg', kind: 'figure', x: 0, y: 0, width: 590, height: 790, hasRasterImage: true},
                    {
                        id: 'figure-1',
                        kind: 'figure',
                        x: 100,
                        y: 60,
                        width: 240,
                        height: 360,
                        hasRasterImage: true,
                        imageRect: {x: -5, y: 80, width: 230, height: 320},
                    },
                    {
                        id: 'figure-2',
                        kind: 'figure',
                        x: 350,
                        y: 100,
                        width: 120,
                        height: 180,
                        hasRasterImage: true,
                    },
                ],
            },
            {
                pageNumber: 4,
                width: 800,
                height: 600,
                rotation: 90,
                blocks: [],
                segmentIndexes: [],
                preservedRegions: [
                    {id: 'figure-rot', kind: 'figure', x: 40, y: 50, width: 500, height: 200, hasRasterImage: true},
                ],
            },
        ]);

        const targets = collectPdfFigureImageTargets(doc);
        expect(targets).toEqual([
            {key: '3:figure-1', pageNumber: 3, regionId: 'figure-1', rect: {x: 0, y: 80, width: 225, height: 320}},
            {key: '3:figure-2', pageNumber: 3, regionId: 'figure-2', rect: {x: 350, y: 100, width: 120, height: 180}},
            {key: '4:figure-rot', pageNumber: 4, regionId: 'figure-rot', rect: {x: 40, y: 50, width: 500, height: 200}},
        ]);
    });

    it('prioritizes targets from the active reading page forward and wraps earlier pages to the end', () => {
        const single = [{key: '3:figure-1', pageNumber: 3, regionId: 'figure-1', rect: {x: 0, y: 0, width: 100, height: 100}}];
        expect(prioritizePdfFigureTargets(single, 1)).toEqual(single);

        const targets = [
            {key: '1:f1', pageNumber: 1, regionId: 'f1', rect: {x: 0, y: 0, width: 100, height: 100}},
            {key: '3:f1', pageNumber: 3, regionId: 'f1', rect: {x: 0, y: 0, width: 100, height: 100}},
            {key: '4:f1', pageNumber: 4, regionId: 'f1', rect: {x: 0, y: 0, width: 100, height: 100}},
            {key: '6:f1', pageNumber: 6, regionId: 'f1', rect: {x: 0, y: 0, width: 100, height: 100}},
        ];
        expect(prioritizePdfFigureTargets(targets, 4).map(item => item.key)).toEqual(['4:f1', '6:f1', '1:f1', '3:f1']);
        expect(prioritizePdfFigureTargets(targets, Number.NaN).map(item => item.key)).toEqual(['1:f1', '3:f1', '4:f1', '6:f1']);
    });

    it('detects blocks and OCR regions covered by embedded figure rects', () => {
        const fig = {x: 196.559, y: 72.002, width: 218.88, height: 322.416};
        // Inside diagram label & tolerance edge
        expect(isBlockCoveredByFigureRect({x: 240, y: 120, width: 80, height: 14}, fig)).toBe(true);
        expect(isBlockCoveredByFigureRect({x: 195.8, y: 120, width: 1, height: 1}, fig)).toBe(true);
        // Caption below figure & external paragraph outside figure
        expect(isBlockCoveredByFigureRect({x: 196.559, y: 404, width: 218.88, height: 12}, fig)).toBe(false);
        expect(isBlockCoveredByFigureRect({x: 50, y: 120, width: 100, height: 14}, fig)).toBe(false);
        // Zero-dimension guards
        expect(isBlockCoveredByFigureRect({x: 240, y: 120, width: 0, height: 14}, fig)).toBe(false);
        expect(isBlockCoveredByFigureRect({x: 240, y: 120, width: 80, height: 14}, {x: 0, y: 0, width: 100, height: 0})).toBe(false);

        // OCR region matching figure-1 exactly or >= 70% overlap
        expect(isRegionCoveredByFigureRect(fig, fig)).toBe(true);
        expect(isRegionCoveredByFigureRect({x: 210, y: 80, width: 180, height: 280}, fig)).toBe(true);
        // Partial overlap below threshold & zero-dimension guards
        expect(isRegionCoveredByFigureRect({x: 50, y: 72, width: 220, height: 322}, fig)).toBe(false);
        expect(isRegionCoveredByFigureRect({x: 0, y: 0, width: 0, height: 100}, fig)).toBe(false);
        expect(isRegionCoveredByFigureRect(fig, {x: 0, y: 0, width: 0, height: 100})).toBe(false);
    });

    it('distinguishes diagram node labels from math variables, multipliers, numbers, and tokens', () => {
        expect(isTranslatableDiagramImageText('   ')).toBe(false);
        expect(isTranslatableDiagramImageText('缩放点积注意力')).toBe(true);
        expect(isTranslatableDiagramImageText('12.5%')).toBe(false);
        expect(isTranslatableDiagramImageText('N×')).toBe(false);
        expect(isTranslatableDiagramImageText('Nx')).toBe(false);
        expect(isTranslatableDiagramImageText('<EOS>')).toBe(false);
        expect(isTranslatableDiagramImageText('https://arxiv.org/abs/1706.03762')).toBe(false);
        expect(isTranslatableDiagramImageText('A1')).toBe(false);
        expect(isTranslatableDiagramImageText('Q')).toBe(false);
        expect(isTranslatableDiagramImageText('K')).toBe(false);
        expect(isTranslatableDiagramImageText('V')).toBe(false);
        expect(isTranslatableDiagramImageText('h')).toBe(false);
        expect(isTranslatableDiagramImageText('(ms)')).toBe(false);
        expect(isTranslatableDiagramImageText('---')).toBe(false);
        expect(isTranslatableDiagramImageText('MatMul')).toBe(true);
        expect(isTranslatableDiagramImageText('SoftMax')).toBe(true);
        expect(isTranslatableDiagramImageText('Scale')).toBe(true);
        expect(isTranslatableDiagramImageText('Linear')).toBe(true);
        expect(isTranslatableDiagramImageText('Concat')).toBe(true);
        expect(isTranslatableDiagramImageText('Mask (opt.)')).toBe(true);
        expect(isTranslatableDiagramImageText('Add & Norm')).toBe(true);
        expect(isTranslatableDiagramImageText('Feed Forward')).toBe(true);
        expect(isTranslatableDiagramImageText('Q K V')).toBe(false);
        expect(isTranslatableDiagramImageText('Yes')).toBe(true);
        expect(isTranslatableDiagramImageText('No')).toBe(true);
        expect(isTranslatableDiagramImageText('NO')).toBe(true);
        expect(isTranslatableDiagramImageText('No.')).toBe(false);
        expect(isTranslatableDiagramImageText('No. 1')).toBe(false);
    });

    it('extracts the nearest adjacent figure caption on the page while ignoring unrelated or distant captions', () => {
        const makeBlock = (overrides: Partial<NonNullable<Extract<ParsedDocument['binary'], {kind: 'pdf'}>['pages'][number]['blocks'][number]>>) => ({
            segmentIndex: 0,
            x: 60,
            y: 260,
            width: 240,
            height: 20,
            fontSize: 9,
            lineHeight: 11,
            lineCount: 1,
            fontFamily: 'sans',
            fontWeight: 400 as const,
            textAlign: 'left' as const,
            kind: 'caption' as const,
            source: 'Figure 1: Transformer architecture.',
            ...overrides,
        });
        const basePage = {
            pageNumber: 1,
            width: 600,
            height: 800,
            segmentIndexes: [],
            blocks: [],
        };
        const figureRect = {x: 60, y: 100, width: 240, height: 150};

        // Empty blocks or invalid target rect
        expect(extractFigureContextCaption(basePage, figureRect)).toBeUndefined();
        expect(extractFigureContextCaption({...basePage, blocks: [makeBlock({})]}, {x: Number.NaN, y: 100, width: 100, height: 100})).toBeUndefined();
        expect(extractFigureContextCaption({...basePage, blocks: [makeBlock({})]}, {x: 60, y: 100, width: 0, height: 100})).toBeUndefined();

        // Filters non-caption, empty text, other column, and distant captions; falls back to block.lines
        const pageWithMultiple = {
            ...basePage,
            blocks: [
                makeBlock({kind: 'text', y: 255, source: 'Body text nearby'}),
                makeBlock({y: 255, source: '   '}),
                makeBlock({y: 255, source: undefined, lines: undefined}),
                makeBlock({x: 340, y: 258, width: 200, source: 'Figure 2: Right column caption'}),
                makeBlock({y: 450, source: 'Figure 3: Too far below'}),
                makeBlock({y: 66, height: 20, source: 'Figure 1: Above caption'}),
                makeBlock({y: 264, height: 20, source: undefined, lines: [{x: 60, y: 264, width: 240, height: 18, text: 'Figure 1:  Below   from lines'}]}),
            ],
        };
        // Equal vertical gap (14pt below vs 14pt above) prefers below caption
        expect(extractFigureContextCaption(pageWithMultiple, figureRect)).toBe('Figure 1: Below from lines');

        // When only an above caption is closer, select the above caption
        const pageAboveCloser = {
            ...basePage,
            blocks: [
                makeBlock({y: 74, height: 20, source: 'Figure 1: Close above'}),
                makeBlock({y: 290, height: 20, source: 'Figure 1: Farther below'}),
            ],
        };
        expect(extractFigureContextCaption(pageAboveCloser, figureRect)).toBe('Figure 1: Close above');
    });

    it('merges same-line horizontal diagram fragments while respecting barriers, numeric ticks, gaps, and multi-line stacking', () => {
        const groups = groupDiagramOcrLines([
            // Horizontal fragment merge: "Add" + "& Norm" + vertical continuation "Layer"
            {text: 'Add', bbox: {x0: 20, y0: 40, x1: 52, y1: 60}},
            {text: '& Norm', bbox: {x0: 60, y0: 41, x1: 120, y1: 61}},
            {text: 'Layer', bbox: {x0: 45, y0: 64, x1: 95, y1: 84}},
            // Horizontal trailing unit & punctuation/CJK/hyphen joins
            {text: 'Time', bbox: {x0: 200, y0: 40, x1: 240, y1: 60}},
            {text: '(s)', bbox: {x0: 246, y0: 40, x1: 268, y1: 60}},
            {text: 'Mask', bbox: {x0: 200, y0: 100, x1: 240, y1: 120}},
            {text: ',', bbox: {x0: 242, y0: 100, x1: 248, y1: 120}},
            {text: '注意', bbox: {x0: 200, y0: 150, x1: 236, y1: 170}},
            {text: '力', bbox: {x0: 238, y0: 150, x1: 258, y1: 170}},
            // Pure number next to word must NOT merge horizontally
            {text: 'Loss', bbox: {x0: 20, y0: 150, x1: 60, y1: 170}},
            {text: '0.5', bbox: {x0: 66, y0: 150, x1: 94, y1: 170}},
            // Two non-translatable symbols side-by-side must NOT merge
            {text: 'Q', bbox: {x0: 20, y0: 200, x1: 36, y1: 220}},
            {text: 'K', bbox: {x0: 42, y0: 200, x1: 58, y1: 220}},
            // Blocked by barrier callback horizontally
            {text: 'LeftNode', bbox: {x0: 20, y0: 260, x1: 90, y1: 280}},
            {text: 'RightNode', bbox: {x0: 98, y0: 260, x1: 178, y1: 280}},
            // Height mismatch & vertical misalignment on same x band must NOT merge
            {text: 'Small', bbox: {x0: 20, y0: 320, x1: 60, y1: 334}},
            {text: 'Huge', bbox: {x0: 64, y0: 312, x1: 110, y1: 342}},
            {text: 'RowTop', bbox: {x0: 20, y0: 370, x1: 70, y1: 390}},
            {text: 'RowDrop', bbox: {x0: 76, y0: 382, x1: 130, y1: 402}},
        ], (a, b) => a.text === 'LeftNode' && b.text === 'RightNode');

        const byText = new Map(groups.map(group => [group.text, group]));
        expect(byText.get('Add & Norm Layer')).toMatchObject({
            translatable: true,
            sourceBoxes: [
                {x0: 20, y0: 40, x1: 52, y1: 60},
                {x0: 60, y0: 41, x1: 120, y1: 61},
                {x0: 45, y0: 64, x1: 95, y1: 84},
            ],
        });
        expect(byText.get('Time (s)')?.sourceBoxes).toHaveLength(2);
        expect(byText.get('Mask,')).toBeDefined();
        expect(byText.get('注意力')).toBeDefined();
        expect(byText.get('Loss')).toBeDefined();
        expect(byText.get('0.5')).toMatchObject({translatable: false});
        expect(byText.get('Q')).toBeDefined();
        expect(byText.get('K')).toBeDefined();
        expect(byText.get('LeftNode')).toBeDefined();
        expect(byText.get('RightNode')).toBeDefined();
        expect(byText.get('Small')).toBeDefined();
        expect(byText.get('Huge')).toBeDefined();
        expect(byText.get('RowTop')).toBeDefined();
        expect(byText.get('RowDrop')).toBeDefined();
    });

    it('groups multi-line diagram box labels while honoring visual barriers, alignment, CJK, hyphens, and geometry guards', () => {
        const groups = groupDiagramOcrLines([
            // Invalid lines filtered out
            {text: '   ', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}},
            {text: 'Bad', bbox: {x0: Number.NaN, y0: 0, x1: 10, y1: 10}},
            {text: 'Zero', bbox: {x0: 10, y0: 10, x1: 10, y1: 20}},
            // Centered multi-line box
            {text: 'Scaled Dot-Product', bbox: {x0: 20, y0: 100, x1: 180, y1: 120}},
            {text: 'VertInside', bbox: {x0: 90, y0: 122, x1: 110, y1: 142}, vertical: true},
            {text: 'Attention', bbox: {x0: 60, y0: 124, x1: 140, y1: 144}},
            // Blocked by barrier callback
            {text: 'MatMul', bbox: {x0: 65, y0: 150, x1: 135, y1: 170}},
            // Left-aligned multi-line with hyphenation
            {text: 'Multi-', bbox: {x0: 220, y0: 100, x1: 270, y1: 120}},
            {text: 'Head Attention', bbox: {x0: 221, y0: 124, x1: 350, y1: 144}},
            // Overlapping negative gap (same row neighbor) & mismatched height & non-translatable & misaligned
            {text: 'Side', bbox: {x0: 230, y0: 105, x1: 260, y1: 125}},
            {text: 'Tall', bbox: {x0: 220, y0: 148, x1: 280, y1: 190}},
            {text: 'Q', bbox: {x0: 220, y0: 150, x1: 240, y1: 170}},
            {text: 'FarRight', bbox: {x0: 420, y0: 150, x1: 500, y1: 170}},
            // CJK multi-line box
            {text: '缩放点积', bbox: {x0: 20, y0: 260, x1: 120, y1: 280}},
            {text: '注意力机制', bbox: {x0: 20, y0: 284, x1: 130, y1: 304}},
            // Moderate gap (between 1.05*H and 2.2*H) followed by large gap (>2.2*H)
            {text: 'MiddleGap', bbox: {x0: 20, y0: 332, x1: 120, y1: 352}},
            {text: 'FarBelow', bbox: {x0: 20, y0: 410, x1: 120, y1: 430}},
            // Vertical & rotated labels never merge
            {text: 'AxisLabel', bbox: {x0: 5, y0: 20, x1: 25, y1: 90}, vertical: true, quarterTurn: -1},
            {text: 'AxisSub', bbox: {x0: 30, y0: 20, x1: 50, y1: 90}, vertical: true},
            // Same y0 tie-breaker sorting by x0
            {text: 'LinearB', bbox: {x0: 300, y0: 500, x1: 360, y1: 520}},
            {text: 'LinearA', bbox: {x0: 200, y0: 500, x1: 260, y1: 520}},
        ], (upper, lower) => upper.text === 'Attention' && lower.text === 'MatMul');

        const byText = new Map(groups.map(group => [group.text, group]));
        expect(byText.get('Scaled Dot-Product Attention')).toMatchObject({
            translatable: true,
            textAlign: 'center',
        });
        expect(byText.get('MatMul')).toBeDefined();
        expect(byText.get('Multi-Head Attention')).toMatchObject({
            translatable: true,
            textAlign: 'left',
        });
        expect(byText.get('缩放点积注意力机制')).toBeDefined();
        expect(byText.get('AxisLabel')).toMatchObject({vertical: true, quarterTurn: -1});
        expect(byText.get('Q')).toMatchObject({translatable: false});
        expect(groups.findIndex(g => g.text === 'LinearA')).toBeLessThan(groups.findIndex(g => g.text === 'LinearB'));
    });
});

describe('pdfFigureImageTranslate workflow', () => {
    const baseDoc = makePdfDocument([
        {
            pageNumber: 3,
            width: 600,
            height: 800,
            blocks: [],
            segmentIndexes: [],
            preservedRegions: [
                {id: 'figure-1', kind: 'figure', x: 50, y: 50, width: 200, height: 300, hasRasterImage: true},
            ],
        },
        {
            pageNumber: 4,
            width: 600,
            height: 800,
            blocks: [],
            segmentIndexes: [],
            preservedRegions: [
                {id: 'figure-1', kind: 'figure', x: 50, y: 50, width: 100, height: 150, hasRasterImage: true},
                {id: 'figure-2', kind: 'figure', x: 250, y: 50, width: 140, height: 180, hasRasterImage: true},
            ],
        },
    ]);

    it('translates pending figures in reading-page order, skips cached entries, and isolates per-figure failures', async () => {
        const order: string[] = [];
        const started: string[] = [];
        const completed: string[] = [];
        const errors: Array<{key: string; error: unknown}> = [];
        const progressLog: Array<unknown> = [];

        const workflow = createPdfFigureImageWorkflow({
            cropFigure: async (input) => {
                order.push(`${input.pageNumber}:${input.rect.x}`);
                if (input.pageNumber === 4 && input.rect.x === 250) {
                    throw new Error('crop failed');
                }
                return {image: 'data:image/png;base64,AAA', width: 200, height: 300};
            },
            recognizeAndRender: async (input) => ({
                bytes: MINIMAL_PNG,
                format: 'png',
                width: input.width,
                height: input.height,
                lines: [{sourceText: 'Scale', translatedText: '缩放', bbox: {x0: 1, y0: 1, x1: 10, y1: 10}}],
                ...(input.width === 200 && order[order.length - 1] === '3:50' ? {unchanged: true} : {}),
            }),
        });

        const existing: Record<string, PdfTranslatedFigureImage> = {
            '4:figure-1': {
                key: '4:figure-1',
                pageNumber: 4,
                regionId: 'figure-1',
                rect: {x: 50, y: 50, width: 100, height: 150},
                bytes: MINIMAL_PNG,
                format: 'png',
                width: 100,
                height: 150,
                lines: [],
            },
        };

        const results = await workflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 4,
            existing,
            translateTexts: async texts => texts,
            isCurrent: () => true,
            onProgress: value => progressLog.push(value),
            onFigureStart: target => started.push(target.key),
            onFigureComplete: figure => completed.push(figure.key),
            onFigureError: (target, error) => errors.push({key: target.key, error}),
        });

        expect(started).toEqual(['4:figure-2', '3:figure-1']);
        expect(errors).toHaveLength(1);
        expect(errors[0].key).toBe('4:figure-2');
        expect(completed).toEqual(['3:figure-1']);
        expect(results).toHaveLength(1);
        expect(results[0].unchanged).toBe(true);
        expect(progressLog[progressLog.length - 1]).toBeNull();

        // Returns [] immediately when all targets already exist
        const fullExisting = {...existing, '4:figure-2': existing['4:figure-1'], '3:figure-1': existing['4:figure-1']};
        expect(await workflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            existing: fullExisting,
            translateTexts: async texts => texts,
            isCurrent: () => true,
        })).toEqual([]);
    });

    it('handles single-figure translation, error reporting, stale checks, external abort, cancel, and dispose', async () => {
        const targets = collectPdfFigureImageTargets(baseDoc);
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>(resolve => {releaseFirst = resolve;});

        const workflow = createPdfFigureImageWorkflow({
            cropFigure: async () => ({image: 'data:image/png;base64,AAA', width: 100, height: 100}),
            recognizeAndRender: async () => {
                await firstGate;
                return {bytes: MINIMAL_PNG, format: 'png', width: 100, height: 100, lines: []};
            },
        });

        // Pre-aborted or stale calls return empty/null immediately
        const aborted = new AbortController();
        aborted.abort();
        expect(await workflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            signal: aborted.signal,
            translateTexts: async t => t,
            isCurrent: () => true,
        })).toEqual([]);
        expect(await workflow.translateSingle(baseDoc, targets[0], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            signal: aborted.signal,
            translateTexts: async t => t,
            isCurrent: () => true,
        })).toBeNull();

        // Cancel in-flight translateSingle prevents late commit
        const singleComplete = vi.fn();
        const singlePromise = workflow.translateSingle(baseDoc, targets[0], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            translateTexts: async t => t,
            isCurrent: () => true,
            onFigureComplete: singleComplete,
        });
        workflow.cancel();
        releaseFirst();
        expect(await singlePromise).toBeNull();
        expect(singleComplete).not.toHaveBeenCalled();

        // Error on non-PDF or missing page via translateSingle
        const onErr = vi.fn();
        const textDoc: ParsedDocument = {fileName: 'a.txt', format: 'txt', label: 'TXT', parts: [], segments: []};
        expect(await workflow.translateSingle(textDoc, targets[0], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            translateTexts: async t => t,
            isCurrent: () => true,
            onFigureError: onErr,
        })).toBeNull();
        expect(onErr).toHaveBeenCalledTimes(1);

        expect(await workflow.translateSingle(baseDoc, {...targets[0], pageNumber: 99}, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            translateTexts: async t => t,
            isCurrent: () => true,
            onFigureError: onErr,
        })).toBeNull();
        expect(onErr).toHaveBeenCalledTimes(2);

        // Happy path translateSingle + external abort during translateAll + late isCurrent=false
        let step = 0;
        let currentFlag = true;
        const fastWorkflow = createPdfFigureImageWorkflow({
            cropFigure: async (input) => {
                input.signal?.throwIfAborted();
                return {image: 'data:image/png;base64,BBB', width: 120, height: 140};
            },
            recognizeAndRender: async (input) => {
                step += 1;
                if (step === 2) currentFlag = false;
                if (step === 3) throw new Error('late boom');
                return {bytes: MINIMAL_PNG, format: 'png', width: input.width, height: input.height, lines: []};
            },
        });
        const ok = await fastWorkflow.translateSingle(baseDoc, targets[0], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        expect(ok?.key).toBe('3:figure-1');

        // Stale isCurrent flipped during translateSingle runOne
        let singleCurrent = true;
        const staleSingleWorkflow = createPdfFigureImageWorkflow({
            cropFigure: async () => {singleCurrent = false; return {image: 'data:image/png;base64,STALE', width: 100, height: 100};},
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 100, height: 100, lines: []}),
        });
        expect(await staleSingleWorkflow.translateSingle(baseDoc, targets[0], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            translateTexts: async t => t,
            isCurrent: () => singleCurrent,
        })).toBeNull();

        // Stale after runOne inside translateAll, and stale between iterations (top-of-loop break)
        const partial = await fastWorkflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => currentFlag,
        });
        expect(partial).toEqual([]);

        let iterCurrent = true;
        const loopBreakWorkflow = createPdfFigureImageWorkflow({
            cropFigure: async () => ({image: 'data:image/png;base64,LOOP', width: 100, height: 100}),
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 100, height: 100, lines: []}),
        });
        const oneResult = await loopBreakWorkflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => iterCurrent,
            onFigureComplete: () => {iterCurrent = false;},
        });
        expect(oneResult).toHaveLength(1);

        // Concurrent second translateAll supersedes first (active !== controller in finally) + dispose mid-run
        let releaseSuperseded!: () => void;
        const supersededGate = new Promise<void>(resolve => {releaseSuperseded = resolve;});
        let firstCall = true;
        const supersedeWorkflow = createPdfFigureImageWorkflow({
            cropFigure: async () => {
                if (firstCall) {firstCall = false; await supersededGate;}
                return {image: 'data:image/png;base64,SUP', width: 100, height: 100};
            },
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 100, height: 100, lines: []}),
        });
        const firstRun = supersedeWorkflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => true,
        });
        const secondRun = supersedeWorkflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => true,
            onFigureStart: () => {supersedeWorkflow.dispose();},
        });
        releaseSuperseded();
        expect(await firstRun).toEqual([]);
        expect(await secondRun).toEqual([]);

        // External signal abort mid-loop (both normal return and thrown error)
        const ext = new AbortController();
        const abortWorkflow = createPdfFigureImageWorkflow({
            cropFigure: async () => {
                ext.abort();
                return {image: 'data:image/png;base64,CCC', width: 100, height: 100};
            },
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 100, height: 100, lines: []}),
        });
        expect(await abortWorkflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            signal: ext.signal,
            translateTexts: async t => t,
            isCurrent: () => true,
        })).toEqual([]);

        // External signal abort on translateSingle when runOne throws
        const ext2 = new AbortController();
        const singleAbort = createPdfFigureImageWorkflow({
            cropFigure: async () => {
                ext2.abort();
                throw new Error('aborted-during-crop');
            },
            recognizeAndRender: async () => ({bytes: MINIMAL_PNG, format: 'png', width: 100, height: 100, lines: []}),
        });
        const abortSingleErr = vi.fn();
        expect(await singleAbort.translateSingle(baseDoc, targets[0], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            signal: ext2.signal,
            translateTexts: async t => t,
            isCurrent: () => true,
            onFigureError: abortSingleErr,
        })).toBeNull();
        expect(abortSingleErr).not.toHaveBeenCalled();

        // Dispose blocks future calls
        fastWorkflow.dispose();
        expect(await fastWorkflow.translateAll(baseDoc, {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            currentPage: 1,
            translateTexts: async t => t,
            isCurrent: () => true,
        })).toEqual([]);
        expect(await fastWorkflow.translateSingle(baseDoc, targets[0], {
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            translateTexts: async t => t,
            isCurrent: () => true,
        })).toBeNull();
    });
});

describe('documentFigureRender', () => {
    const originalImage = globalThis.Image;
    const originalDocument = globalThis.document;

    beforeEach(() => {
        vi.clearAllMocks();
        ocrMocks.mightNeedRareImageFont.mockReturnValue(false);
        ocrMocks.prepareRareImageFont.mockResolvedValue(undefined);
        ocrMocks.inpaintTextRegions.mockImplementation((pixels: Uint8ClampedArray) => new Uint8ClampedArray(pixels));
        ocrMocks.observeImageSourceAppearances.mockReturnValue(new Map());
        ocrMocks.getImageSourceTextStyle.mockReturnValue({fontSize: 16, inkBounds: undefined, orientation: undefined});
        ocrMocks.getImageTextBackgroundColor.mockReturnValue('rgb(255,255,255)');
        ocrMocks.getImageTextBackgroundRgb.mockReturnValue([255, 255, 255]);
        ocrMocks.harmonizeImageSiblingFontSizes.mockImplementation((items: Array<{effectiveFontSize: number}>) =>
            items.map(item => item.effectiveFontSize));
        ocrMocks.inferNormalImageAlignments.mockReturnValue(new Map());
        ocrMocks.isAmbiguousEqualWidthParagraph.mockReturnValue(false);
    });

    afterEach(() => {
        globalThis.Image = originalImage;
        if (originalDocument === undefined) {
            delete (globalThis as {document?: Document}).document;
        } else {
            globalThis.document = originalDocument;
        }
        vi.restoreAllMocks();
    });

    function installMockImageAndCanvas(options: {
        width?: number;
        height?: number;
        pixels?: Uint8ClampedArray;
        imageMode?: 'load' | 'error' | 'hang';
        noContext?: boolean;
        padNoContext?: boolean;
        padToDataUrlThrow?: boolean;
        blobNull?: boolean;
        onToBlob?: (cb: (blob: Blob | null) => void) => void;
        measureWidth?: number;
        naturalSize?: boolean;
    } = {}) {
        const width = options.width ?? 200;
        const height = options.height ?? 160;
        const pixels = options.pixels ?? makeSolidPixels(width, height, [235, 225, 248, 255]);

        class MockImage {
            naturalWidth = options.naturalSize === false ? 0 : width;
            naturalHeight = options.naturalSize === false ? 0 : height;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            private _src = '';
            get src() {return this._src;}
            set src(value: string) {
                this._src = value;
                if (!value) return;
                if (options.imageMode === 'hang') return;
                queueMicrotask(() => {
                    if (options.imageMode === 'error') this.onerror?.();
                    else this.onload?.();
                });
            }
        }
        globalThis.Image = MockImage as unknown as typeof Image;

        const mockCtx = {
            font: '',
            direction: 'ltr',
            textAlign: 'left',
            textBaseline: 'alphabetic',
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 0,
            lineJoin: 'round',
            fillRect: vi.fn(),
            beginPath: vi.fn(),
            rect: vi.fn(),
            clip: vi.fn(),
            fillText: vi.fn(),
            strokeText: vi.fn(),
            drawImage: vi.fn(),
            getImageData: vi.fn(() => ({data: new Uint8ClampedArray(pixels), width, height})),
            putImageData: vi.fn(),
            save: vi.fn(),
            restore: vi.fn(),
            measureText: vi.fn((_text: string) => {
                const w = options.measureWidth ?? 40;
                return {width: w, actualBoundingBoxLeft: 0, actualBoundingBoxRight: w, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3};
            }),
        };
        let canvasCount = 0;
        const createElement = vi.fn(() => {
            const index = canvasCount++;
            return {
                width: 0,
                height: 0,
                lang: '',
                getContext: vi.fn(() => {
                    if (options.noContext) return null;
                    if (index > 0 && options.padNoContext) return null;
                    return mockCtx;
                }),
                toDataURL: vi.fn(() => {
                    if (options.padToDataUrlThrow) throw new Error('tainted');
                    return 'data:image/png;base64,PADDED';
                }),
                toBlob: vi.fn((cb: (blob: Blob | null) => void) => {
                    if (options.onToBlob) {options.onToBlob(cb); return;}
                    if (options.blobNull) {cb(null); return;}
                    cb(new Blob([MINIMAL_PNG], {type: 'image/png'}));
                }),
            };
        });
        globalThis.document = {createElement} as unknown as Document;
        return {mockCtx, createElement};
    }

    it('detects visual barriers from color jumps, dark borders, uniform interiors, and transparent/narrow edge cases', () => {
        const w = 120;
        const h = 100;
        // 1. Color jump between purple top box and green bottom box
        const colorJump = makeSolidPixels(w, h, [230, 215, 245, 255]);
        paintRect(colorJump, w, {x0: 0, y0: 50, x1: w, y1: h}, [210, 240, 215, 255]);
        expect(hasDiagramVisualBarrier(
            colorJump,
            w,
            h,
            {text: 'SoftMax', bbox: {x0: 20, y0: 15, x1: 90, y1: 35}},
            {text: 'Mask', bbox: {x0: 20, y0: 60, x1: 90, y1: 80}},
        )).toBe(true);

        // 2. Same background color with dark box border line between rows
        const withBorder = makeSolidPixels(w, h, [240, 240, 240, 255]);
        paintRect(withBorder, w, {x0: 10, y0: 45, x1: 110, y1: 47}, [20, 20, 20, 255]);
        expect(hasDiagramVisualBarrier(
            withBorder,
            w,
            h,
            {text: 'Top', bbox: {x0: 20, y0: 20, x1: 90, y1: 38}},
            {text: 'Bottom', bbox: {x0: 20, y0: 52, x1: 90, y1: 70}},
        )).toBe(true);

        // 3. Same background with no border -> no barrier
        const uniform = makeSolidPixels(w, h, [240, 240, 240, 255]);
        expect(hasDiagramVisualBarrier(
            uniform,
            w,
            h,
            {text: 'Scaled Dot-Product', bbox: {x0: 20, y0: 20, x1: 90, y1: 38}},
            {text: 'Attention', bbox: {x0: 20, y0: 44, x1: 90, y1: 62}},
        )).toBe(false);

        // 4. Narrow/overlapping gap & transparent fallback
        const transparent = makeSolidPixels(w, h, [0, 0, 0, 0]);
        expect(hasDiagramVisualBarrier(
            transparent,
            w,
            h,
            {text: 'A', bbox: {x0: 20, y0: 20, x1: 24, y1: 38}},
            {text: 'B', bbox: {x0: 20, y0: 38, x1: 24, y1: 56}},
        )).toBe(false);

        // 5. Horizontal pair with dark vertical border line (and reversed order) vs uniform horizontal gap
        const withVerticalWall = makeSolidPixels(w, h, [240, 240, 240, 255]);
        paintRect(withVerticalWall, w, {x0: 55, y0: 15, x1: 57, y1: 45}, [20, 20, 20, 255]);
        expect(hasDiagramVisualBarrier(
            withVerticalWall,
            w,
            h,
            {text: 'Left', bbox: {x0: 15, y0: 20, x1: 48, y1: 40}},
            {text: 'Right', bbox: {x0: 62, y0: 20, x1: 100, y1: 40}},
        )).toBe(true);
        expect(hasDiagramVisualBarrier(
            withVerticalWall,
            w,
            h,
            {text: 'Right', bbox: {x0: 62, y0: 20, x1: 100, y1: 40}},
            {text: 'Left', bbox: {x0: 15, y0: 20, x1: 48, y1: 40}},
        )).toBe(true);
        expect(hasDiagramVisualBarrier(
            uniform,
            w,
            h,
            {text: 'Left', bbox: {x0: 15, y0: 20, x1: 48, y1: 40}},
            {text: 'Right', bbox: {x0: 62, y0: 20, x1: 100, y1: 40}},
        )).toBe(false);
    });

    it('renders translated diagram figures with box expansion, border guards, sibling harmonization, and rare fonts', async () => {
        const w = 220;
        const h = 160;
        const pixels = makeSolidPixels(w, h, [230, 220, 245, 255]);
        // Paint dark vertical box walls at x=36 and x=182 within maxExpand so expandDiagramDrawBox hits both borders
        paintRect(pixels, w, {x0: 36, y0: 0, x1: 38, y1: h}, [20, 20, 20, 255]);
        paintRect(pixels, w, {x0: 182, y0: 0, x1: 184, y1: h}, [20, 20, 20, 255]);
        // Paint tight borders around SoftMax (60..150, 70..90) so expandSourceBoxForInpaint stops on all 4 sides
        paintRect(pixels, w, {x0: 58, y0: 69, x1: 152, y1: 70}, [20, 20, 20, 255]);
        paintRect(pixels, w, {x0: 58, y0: 91, x1: 152, y1: 92}, [20, 20, 20, 255]);
        paintRect(pixels, w, {x0: 59, y0: 70, x1: 60, y1: 91}, [20, 20, 20, 255]);
        paintRect(pixels, w, {x0: 151, y0: 70, x1: 152, y1: 91}, [20, 20, 20, 255]);

        const {mockCtx} = installMockImageAndCanvas({width: w, height: h, pixels, measureWidth: 260, naturalSize: false});
        mockCtx.measureText.mockImplementation((text: string) => {
            const width = text === '矩阵乘法运算' ? 260 : 30;
            return {
                width,
                actualBoundingBoxLeft: 0,
                actualBoundingBoxRight: width,
                actualBoundingBoxAscent: 10,
                actualBoundingBoxDescent: 2,
            };
        });
        ocrMocks.mightNeedRareImageFont.mockReturnValue(true);
        ocrMocks.inferNormalImageAlignments.mockReturnValue(new Map());
        ocrMocks.recognizeImage.mockResolvedValue([
            // Padded OCR coordinates (+10px border) restored back to original figure pixel space
            {text: 'pad-only', bbox: {x0: 0, y0: 0, x1: 8, y1: 8}},
            {text: '', bbox: {x0: 10, y0: 10, x1: 20, y1: 20}},
            {text: '0.5', guardOnly: true, bbox: {x0: 10, y0: 10, x1: 20, y1: 20}},
            {text: '100%', guardOnly: true, bbox: {x0: 10, y0: 10, x1: 20, y1: 20}, sourceBoxes: [{x0: 0, y0: 0, x1: 5, y1: 5}]},
            {text: '1e-4', guardOnly: true, bbox: {x0: 25, y0: 30, x1: 45, y1: 50}, sourceBoxes: [{x0: 25, y0: 30, x1: 45, y1: 50}]},
            {text: 'MatMul', bbox: {x0: 70, y0: 30, x1: 160, y1: 50}},
            {text: 'SoftMax', bbox: {x0: 70, y0: 80, x1: 160, y1: 100}},
            {text: 'KeepSame', bbox: {x0: 70, y0: 125, x1: 150, y1: 145}},
            {text: 'Q', bbox: {x0: 52, y0: 30, x1: 62, y1: 50}},
            {text: 'h', bbox: {x0: 168, y0: 30, x1: 178, y1: 50}},
            {text: 'Vert', bbox: {x0: 198, y0: 115, x1: 218, y1: 160}, vertical: true, quarterTurn: 1},
            {text: 'MissingTranslation', bbox: {x0: 70, y0: 148, x1: 150, y1: 165}},
        ]);
        ocrMocks.observeImageSourceAppearances.mockImplementation((_p, _w, _h, regions, getBounds) => {
            const map = new Map();
            regions.forEach((region: {text: string}, idx: number) => {
                getBounds(region);
                if (idx === 0) {
                    map.set(region, {background: [230, 220, 245, 255], foreground: '#111111', outline: undefined});
                }
            });
            return map;
        });

        const result = await renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: w,
            height: h,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: (lines, barrier) => {
                barrier(lines[0], lines[1]);
                return [
                    {text: 'MatMul', bbox: lines[0].bbox, sourceBoxes: [lines[0].bbox], translatable: true, fontSize: 16},
                    {text: 'SoftMax', bbox: lines[1].bbox, sourceBoxes: [lines[1].bbox], translatable: true, textAlign: 'left', fontSize: 16},
                    {text: 'KeepSame', bbox: lines[2].bbox, sourceBoxes: [lines[2].bbox], translatable: true, fontSize: 16},
                    {text: 'Q', bbox: lines[3].bbox, sourceBoxes: [lines[3].bbox], translatable: false, fontSize: 16},
                    {text: 'h', bbox: lines[4].bbox, sourceBoxes: [lines[4].bbox], translatable: false, fontSize: 16},
                    {text: 'Vert', bbox: lines[5].bbox, sourceBoxes: [lines[5].bbox], translatable: true, vertical: true, quarterTurn: 1, fontSize: 16},
                    {text: 'MissingTranslation', bbox: lines[6].bbox, sourceBoxes: [lines[6].bbox], translatable: true, fontSize: 16},
                ];
            },
            // Intentionally return fewer translations than inputs to cover `translatedTexts[pos] ?? ''`
            translateTexts: async () => ['矩阵乘法运算', '归一化指数', 'KeepSame', '纵轴'],
        });

        expect(result.unchanged).toBeUndefined();
        expect(result.bytes.byteLength).toBeGreaterThan(0);
        expect(ocrMocks.recognizeImage).toHaveBeenCalledWith(
            '',
            'en',
            undefined,
            expect.objectContaining({
                profile: 'image',
                useCache: false,
                decodedImage: expect.any(Object),
                dimensions: {width: w + 20, height: h + 20},
                includeMangaNumericConfidence: true,
            }),
        );
        expect(ocrMocks.prepareRareImageFont).toHaveBeenCalledTimes(1);
        expect(mockCtx.putImageData).toHaveBeenCalledTimes(1);
        // Horizontal translated labels paint via unified secant layout (fillText + rect clip);
        // vertical Y-axis label continues through drawTranslatedImageText with `vertical: true`.
        const paintedTexts = mockCtx.fillText.mock.calls.map(call => call[0]);
        expect(paintedTexts).toEqual(['矩阵乘法运算', '归一化指数']);
        expect(ocrMocks.drawTranslatedImageText).toHaveBeenCalledTimes(1);
        expect(ocrMocks.drawTranslatedImageText.mock.calls[0][16]).toBe(true);
        expect(ocrMocks.drawTranslatedImageText.mock.calls[0][2]).toBe(188);
        expect(ocrMocks.drawTranslatedImageText.mock.calls[0][4]).toBe(20);
        expect(result.lines.filter(line => !line.skipped).map(line => line.translatedText)).toEqual([
            '矩阵乘法运算',
            '归一化指数',
            '纵轴',
        ]);
        expect(result.lines[5]).toMatchObject({
            vertical: true,
            quarterTurn: 1,
            fontSize: 16,
            sourceBoxes: [{x0: 188, y0: 105, x1: 208, y1: 150}],
        });
    });

    it('clamps adjacent sibling draw boxes at midpoint, preserves diamond corners, passes preferredLineHeight, and handles pad/transparent fallbacks', async () => {
        const w = 260;
        const h = 160;
        const pixels = makeSolidPixels(w, h, [240, 240, 240, 255]);
        // Diamond/rounded corner pixel at top row (y=21) only, leaving mid rows uniform
        paintRect(pixels, w, {x0: 14, y0: 21, x1: 16, y1: 22}, [10, 10, 10, 255]);

        const {mockCtx} = installMockImageAndCanvas({width: w, height: h, pixels, padNoContext: true});
        ocrMocks.inpaintTextRegions.mockImplementation((buf: Uint8ClampedArray) => buf);
        ocrMocks.recognizeImage.mockResolvedValue([
            {text: '0.1', guardOnly: true, bbox: {x0: 25, y0: 4, x1: 65, y1: 14}},
            {text: 'LeftLabel', bbox: {x0: 20, y0: 20, x1: 80, y1: 40}},
            {text: 'RightLabel', bbox: {x0: 100, y0: 20, x1: 160, y1: 40}},
            {text: 'MultiLine', bbox: {x0: 20, y0: 80, x1: 120, y1: 124}},
            {text: 'SameRowSources', bbox: {x0: 140, y0: 80, x1: 240, y1: 100}},
        ]);

        const res = await renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,ORIG',
            width: w,
            height: h,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: (lines) => [
                {text: 'LeftLabel', bbox: lines[0].bbox, sourceBoxes: [lines[0].bbox], translatable: true, fontSize: 16},
                {text: 'RightLabel', bbox: lines[1].bbox, sourceBoxes: [lines[1].bbox], translatable: true, fontSize: 16},
                {
                    text: 'MultiLine',
                    bbox: lines[2].bbox,
                    sourceBoxes: [
                        {x0: 20, y0: 80, x1: 120, y1: 96},
                        {x0: 20, y0: 102, x1: 120, y1: 118},
                        {x0: 20, y0: 126, x1: 120, y1: 142},
                    ],
                    translatable: true,
                    fontSize: 16,
                },
                {
                    text: 'SameRowSources',
                    bbox: lines[3].bbox,
                    sourceBoxes: [{x0: 140, y0: 80, x1: 185, y1: 100}, {x0: 190, y0: 80, x1: 240, y1: 100}],
                    translatable: true,
                    fontSize: 16,
                },
            ],
            translateTexts: async () => ['左标签', '右标签', '多行标签', '同行碎片'],
        });
        expect(res.unchanged).toBeUndefined();
        // When pad canvas getContext returns null, recognizeImage falls back to unpadded original with decodedImage
        expect(ocrMocks.recognizeImage).toHaveBeenCalledWith(
            'data:image/png;base64,ORIG',
            'en',
            undefined,
            expect.objectContaining({decodedImage: expect.any(Object), dimensions: {width: w, height: h}}),
        );
        // Sibling midpoint clamping: LeftLabel [20..80] & RightLabel [100..160] have midpoint 90 -> Left x1 <= 88, Right x0 >= 92
        const leftRect = mockCtx.rect.mock.calls[0];
        const rightRect = mockCtx.rect.mock.calls[1];
        const leftX1 = leftRect[0] + leftRect[2];
        const rightX0 = rightRect[0];
        expect(leftX1).toBeLessThanOrEqual(88);
        expect(rightX0).toBeGreaterThanOrEqual(92);
        // Diamond top-corner pixel at x=14..15 capped LeftLabel's left expansion at >= 19
        expect(leftRect[0]).toBeGreaterThanOrEqual(19);
        expect(mockCtx.fillText.mock.calls.map(call => call[0])).toEqual(['左标签', '右标签', '多行标签', '同行碎片']);

        // Single region with no obstacles -> pad drawImage throws -> safe unpadded fallback still paints cleanly
        vi.clearAllMocks();
        ocrMocks.mightNeedRareImageFont.mockReturnValue(false);
        const transparentPixels = makeSolidPixels(120, 80, [0, 0, 0, 0]);
        const {mockCtx: soloCtx} = installMockImageAndCanvas({width: 120, height: 80, pixels: transparentPixels});
        let drawCount = 0;
        soloCtx.drawImage.mockImplementation(() => {
            drawCount += 1;
            if (drawCount === 2) throw new Error('tainted');
        });
        ocrMocks.recognizeImage.mockResolvedValue([{text: 'Solo', bbox: {x0: 20, y0: 20, x1: 80, y1: 40}}]);
        await renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,SOLO',
            width: 120,
            height: 80,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: (lines) => [{text: 'Solo', bbox: lines[0].bbox, sourceBoxes: [lines[0].bbox], translatable: true, fontSize: 14}],
            translateTexts: async () => ['单标签'],
        });
        expect(soloCtx.putImageData).toHaveBeenCalledTimes(1);
        expect(soloCtx.fillText.mock.calls.map(call => call[0])).toEqual(['单标签']);
    });

    it('handles unchanged short-circuits, abort errors, image decode failure, missing context, and PNG encode failure', async () => {
        // Pre-aborted signal
        const preAborted = new AbortController();
        preAborted.abort(new Error('stopped'));
        await expect(renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: '',
            groupLines: () => [],
            translateTexts: async t => t,
            signal: preAborted.signal,
        })).rejects.toThrow('stopped');

        // Image load error
        installMockImageAndCanvas({imageMode: 'error'});
        await expect(renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,BAD',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [],
            translateTexts: async t => t,
        })).rejects.toThrow('无法解码 PDF 插图图像');

        // Abort while image is loading
        installMockImageAndCanvas({imageMode: 'hang'});
        const loadAbort = new AbortController();
        const loadingPromise = renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,HANG',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [],
            translateTexts: async t => t,
            signal: loadAbort.signal,
        });
        loadAbort.abort(new Error('cancel-load'));
        await expect(loadingPromise).rejects.toThrow('cancel-load');

        // Missing 2D context
        installMockImageAndCanvas({noContext: true});
        await expect(renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [],
            translateTexts: async t => t,
        })).rejects.toThrow('浏览器 Canvas 初始化失败');

        // Empty OCR lines -> unchanged
        installMockImageAndCanvas();
        ocrMocks.recognizeImage.mockResolvedValue([]);
        const emptyRes = await renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [],
            translateTexts: async t => t,
        });
        expect(emptyRes.unchanged).toBe(true);

        // No translatable lines -> unchanged
        ocrMocks.recognizeImage.mockResolvedValue([{text: 'Q', bbox: {x0: 10, y0: 10, x1: 20, y1: 20}}]);
        const nonTransRes = await renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [{text: 'Q', bbox: {x0: 10, y0: 10, x1: 20, y1: 20}, sourceBoxes: [{x0: 10, y0: 10, x1: 20, y1: 20}], translatable: false, fontSize: 12}],
            translateTexts: async t => t,
        });
        expect(nonTransRes.unchanged).toBe(true);
        expect(nonTransRes.lines[0].skipped).toBe(true);

        // All translations identical to source -> unchanged
        ocrMocks.recognizeImage.mockResolvedValue([{text: 'MatMul', bbox: {x0: 10, y0: 10, x1: 60, y1: 30}}]);
        const sameRes = await renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [{text: 'MatMul', bbox: {x0: 10, y0: 10, x1: 60, y1: 30}, sourceBoxes: [{x0: 10, y0: 10, x1: 60, y1: 30}], translatable: true, fontSize: 14}],
            translateTexts: async () => [''],
        });
        expect(sameRes.unchanged).toBe(true);

        // toBlob returns null -> rejects
        installMockImageAndCanvas({blobNull: true});
        ocrMocks.recognizeImage.mockResolvedValue([{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}}]);
        await expect(renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}, sourceBoxes: [{x0: 20, y0: 20, x1: 70, y1: 40}], translatable: true, fontSize: 14}],
            translateTexts: async () => ['缩放'],
        })).rejects.toThrow('无法编码翻译后的插图图像');

        // Abort right inside toBlob callback
        const blobAbort = new AbortController();
        installMockImageAndCanvas({
            onToBlob: (cb) => {
                blobAbort.abort(new Error('blob-abort'));
                cb(new Blob([MINIMAL_PNG], {type: 'image/png'}));
            },
        });
        await expect(renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}, sourceBoxes: [{x0: 20, y0: 20, x1: 70, y1: 40}], translatable: true, fontSize: 14}],
            translateTexts: async () => ['缩放'],
            signal: blobAbort.signal,
        })).rejects.toThrow('blob-abort');

        // Image decode timeout
        vi.useFakeTimers();
        try {
            installMockImageAndCanvas({imageMode: 'hang'});
            const decodeTimeoutPromise = renderTranslatedDocumentFigure({
                image: 'data:image/png;base64,HANG',
                width: 100,
                height: 100,
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                groupLines: () => [],
                translateTexts: async t => t,
            });
            const decodeExpect = expect(decodeTimeoutPromise).rejects.toThrow('PDF 插图图像解码超时');
            await vi.advanceTimersByTimeAsync(30_000);
            await decodeExpect;

            // PNG encode timeout when toBlob hangs
            installMockImageAndCanvas({onToBlob: () => undefined});
            ocrMocks.recognizeImage.mockResolvedValue([{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}}]);
            const encodeTimeoutPromise = renderTranslatedDocumentFigure({
                image: 'data:image/png;base64,AAA',
                width: 100,
                height: 100,
                sourceLanguage: 'en',
                targetLanguage: 'zh-CN',
                groupLines: () => [{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}, sourceBoxes: [{x0: 20, y0: 20, x1: 70, y1: 40}], translatable: true, fontSize: 14}],
                translateTexts: async () => ['缩放'],
            });
            const encodeExpect = expect(encodeTimeoutPromise).rejects.toThrow('编码翻译后的插图图像超时');
            await vi.advanceTimersByTimeAsync(30_000);
            await encodeExpect;
        } finally {
            vi.useRealTimers();
        }

        // blob.arrayBuffer() rejection + abort while arrayBuffer() is pending (double settle guard)
        installMockImageAndCanvas({
            onToBlob: (cb) => {
                cb({arrayBuffer: () => Promise.reject(new Error('arrayBuffer failed'))} as unknown as Blob);
            },
        });
        ocrMocks.recognizeImage.mockResolvedValue([{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}}]);
        await expect(renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}, sourceBoxes: [{x0: 20, y0: 20, x1: 70, y1: 40}], translatable: true, fontSize: 14}],
            translateTexts: async () => ['缩放'],
        })).rejects.toThrow('arrayBuffer failed');

        let resolveArrayBuffer!: (buf: ArrayBuffer) => void;
        const arrayBufAbort = new AbortController();
        installMockImageAndCanvas({
            onToBlob: (cb) => {
                cb({
                    arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { resolveArrayBuffer = resolve; }),
                } as unknown as Blob);
                queueMicrotask(() => {
                    arrayBufAbort.abort(new Error('late-ab-abort'));
                    resolveArrayBuffer(MINIMAL_PNG.buffer.slice(0));
                });
            },
        });
        await expect(renderTranslatedDocumentFigure({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            sourceLanguage: 'en',
            targetLanguage: 'zh-CN',
            groupLines: () => [{text: 'Scale', bbox: {x0: 20, y0: 20, x1: 70, y1: 40}, sourceBoxes: [{x0: 20, y0: 20, x1: 70, y1: 40}], translatable: true, fontSize: 14}],
            translateTexts: async () => ['缩放'],
            signal: arrayBufAbort.signal,
        })).rejects.toThrow('late-ab-abort');
    });

    it('rerenderDocumentFigureLines paints corrected lines without invoking OCR and preserves skipped/unchanged entries', async () => {
        installMockImageAndCanvas({width: 200, height: 140, naturalSize: false});
        const rendered = await rerenderDocumentFigureLines({
            image: 'data:image/png;base64,AAA',
            width: 200,
            height: 140,
            targetLanguage: 'zh-CN',
            lines: [
                {sourceText: 'Encoder', translatedText: '新型编码器', bbox: {x0: 20, y0: 20, x1: 120, y1: 42}},
                {sourceText: 'Same', translatedText: 'Same', bbox: {x0: 20, y0: 52, x1: 90, y1: 72}},
                {sourceText: 'N=6', translatedText: 'N=6', bbox: {x0: 20, y0: 82, x1: 60, y1: 102}, skipped: true},
            ],
        });
        expect(ocrMocks.recognizeImage).not.toHaveBeenCalled();
        expect(rendered.unchanged).toBeUndefined();
        expect(rendered.bytes.byteLength).toBeGreaterThan(0);
        expect(rendered.lines).toEqual([
            {sourceText: 'Encoder', translatedText: '新型编码器', bbox: {x0: 20, y0: 20, x1: 120, y1: 42}},
            {sourceText: 'Same', translatedText: 'Same', bbox: {x0: 20, y0: 52, x1: 90, y1: 72}, skipped: true},
            {sourceText: 'N=6', translatedText: 'N=6', bbox: {x0: 20, y0: 82, x1: 60, y1: 102}, skipped: true},
        ]);

        // All-skipped lines short-circuit to unchanged: true
        const unchanged = await rerenderDocumentFigureLines({
            image: 'data:image/png;base64,AAA',
            width: 200,
            height: 140,
            targetLanguage: '',
            lines: [{sourceText: 'N=6', translatedText: 'N=6', bbox: {x0: 10, y0: 10, x1: 40, y1: 26}, skipped: true}],
        });
        expect(unchanged.unchanged).toBe(true);

        // Missing canvas 2d context throws cleanly
        installMockImageAndCanvas({noContext: true});
        await expect(rerenderDocumentFigureLines({
            image: 'data:image/png;base64,AAA',
            width: 100,
            height: 100,
            targetLanguage: 'zh-CN',
            lines: [{sourceText: 'A', translatedText: '甲', bbox: {x0: 10, y0: 10, x1: 40, y1: 30}}],
        })).rejects.toThrow('浏览器 Canvas 初始化失败');

        // Rich metadata (multi-line sourceBoxes, fontSize, textAlign, vertical, quarterTurn) is preserved & used during rerender
        vi.clearAllMocks();
        ocrMocks.mightNeedRareImageFont.mockReturnValue(false);
        ocrMocks.inpaintTextRegions.mockImplementation((buf: Uint8ClampedArray) => buf);
        ocrMocks.observeImageSourceAppearances.mockReturnValue(new Map());
        ocrMocks.getImageSourceTextStyle.mockReturnValue({fontSize: 14, inkBounds: undefined, orientation: undefined});
        ocrMocks.harmonizeImageSiblingFontSizes.mockImplementation((items: Array<{effectiveFontSize: number}>) => items.map(item => item.effectiveFontSize));
        const {mockCtx: richCtx} = installMockImageAndCanvas({width: 240, height: 160});
        const richLines = [
            {
                sourceText: 'Scaled Dot-Product Attention',
                translatedText: '缩放点积注意力',
                bbox: {x0: 20, y0: 20, x1: 160, y1: 68},
                sourceBoxes: [
                    {x0: 20, y0: 20, x1: 160, y1: 40},
                    {x0: 40, y0: 46, x1: 140, y1: 68},
                ],
                fontSize: 14,
                textAlign: 'left' as const,
            },
            {
                sourceText: 'Axis',
                translatedText: '纵轴',
                bbox: {x0: 180, y0: 20, x1: 200, y1: 110},
                sourceBoxes: [{x0: 180, y0: 20, x1: 200, y1: 110}],
                fontSize: 14,
                vertical: true,
                quarterTurn: -1 as const,
            },
        ];
        const richRerender = await rerenderDocumentFigureLines({
            image: 'data:image/png;base64,AAA',
            width: 240,
            height: 160,
            targetLanguage: 'zh-CN',
            lines: richLines,
        });
        expect(richRerender.lines).toEqual(richLines);
        expect(richCtx.putImageData).toHaveBeenCalledTimes(1);
        expect(richCtx.fillText.mock.calls.map(call => call[0])).toEqual(['缩放点积注意力']);
        expect(richCtx.textAlign).toBe('left');
        expect(ocrMocks.drawTranslatedImageText).toHaveBeenCalledTimes(1);
        expect(ocrMocks.drawTranslatedImageText.mock.calls[0][16]).toBe(true);
    });

    it('groups stitched same-row boxes for line pitch, preserves explicit alignment, and propagates detected bold weight', async () => {
        const w = 320;
        const h = 280;
        const pixels = makeSolidPixels(w, h, [255, 255, 255, 255]);
        const boldBox = {x0: 20, y0: 20, x1: 220, y1: 75}; // coreH=55
        const wideBoldBox = {x0: 20, y0: 200, x1: 220, y1: 255}; // coreH=55
        for (let x = boldBox.x0; x < boldBox.x1; x += 13) {
            paintRect(pixels, w, {x0: x, y0: boldBox.y0, x1: Math.min(boldBox.x1, x + 9), y1: boldBox.y1}, [0, 0, 0, 255]);
            paintRect(pixels, w, {x0: x, y0: wideBoldBox.y0, x1: Math.min(wideBoldBox.x1, x + 9), y1: wideBoldBox.y1}, [0, 0, 0, 255]);
        }
        const {mockCtx} = installMockImageAndCanvas({width: w, height: h, pixels});
        const fonts: string[] = [];
        Object.defineProperty(mockCtx, 'font', {
            get: () => fonts.at(-1) ?? '',
            set: (value: string) => { fonts.push(value); },
            configurable: true,
        });
        const alignments: string[] = [];
        Object.defineProperty(mockCtx, 'textAlign', {
            get: () => alignments.at(-1) ?? 'left',
            set: (value: string) => { alignments.push(value); },
            configurable: true,
        });
        const stitchedSources = [
            {x0: 20, y0: 100, x1: 90, y1: 120},
            {x0: 100, y0: 100, x1: 200, y1: 120},
            {x0: 20, y0: 132, x1: 200, y1: 152},
        ];
        const res = await rerenderDocumentFigureLines({
            image: 'data:image/png;base64,BOLD',
            width: w,
            height: h,
            targetLanguage: 'zh-CN',
            lines: [
                {
                    sourceText: 'Bold Title',
                    translatedText: '加粗标题',
                    bbox: boldBox,
                    sourceBoxes: [boldBox],
                    fontSize: 48,
                },
                {
                    sourceText: 'A19\nA18',
                    translatedText: '芯片说明',
                    bbox: {x0: 20, y0: 100, x1: 200, y1: 152},
                    sourceBoxes: stitchedSources,
                    fontSize: 20,
                    textAlign: 'left',
                },
                {
                    sourceText: 'Explicit Left',
                    translatedText: '保留左对齐',
                    bbox: {x0: 20, y0: 170, x1: 180, y1: 190},
                    sourceBoxes: [{x0: 20, y0: 170, x1: 180, y1: 190}],
                    fontSize: 16,
                    textAlign: 'left',
                },
                {
                    sourceText: 'NonFinite Pitch',
                    translatedText: '无效行距',
                    bbox: {x0: 200, y0: 170, x1: 300, y1: 190},
                    sourceBoxes: [
                        {x0: 200, y0: Number.NaN, x1: 300, y1: Number.NaN},
                        {x0: 200, y0: 170, x1: 300, y1: 190},
                    ],
                    fontSize: 16,
                },
                {
                    sourceText: 'Fallback Bold',
                    translatedText: '回退粗体',
                    bbox: wideBoldBox,
                    sourceBoxes: [wideBoldBox],
                    fontSize: 48,
                },
            ],
        });
        expect(res.unchanged).toBeUndefined();
        expect(fonts.some(font => font.startsWith('700 '))).toBe(true);
        expect(mockCtx.fillText.mock.calls.map(call => call[0])).toEqual([
            '加粗标题',
            '芯片说明',
            '保留左对齐',
            '无效行距',
            '回退粗体',
        ]);
        expect(alignments).toContain('left');
    });

    it('enables background-aware stroke on textured regions with light/dark ink and supports right alignment', async () => {
        const w = 240;
        const h = 160;
        const pixels = makeSolidPixels(w, h, [255, 255, 255, 255]);
        // High-frequency textured patch behind dark text (box 1) and dark textured patch behind light text (box 2)
        for (let y = 0; y < 80; y += 1) {
            for (let x = 0; x < w; x += 1) {
                const v = ((x * 29 + y * 53) % 90) + 150;
                pixels.set([v, (v + 30) % 255, 220, 255], (y * w + x) * 4);
            }
        }
        paintRect(pixels, w, {x0: 24, y0: 24, x1: 110, y1: 42}, [10, 12, 16, 255]);
        for (let y = 80; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
                const v = ((x * 29 + y * 53) % 70) + 110;
                pixels.set([v, (v + 20) % 255, 195, 255], (y * w + x) * 4);
            }
        }
        paintRect(pixels, w, {x0: 24, y0: 100, x1: 110, y1: 118}, [245, 245, 248, 255]);
        const {mockCtx} = installMockImageAndCanvas({width: w, height: h, pixels});
        const res = await rerenderDocumentFigureLines({
            image: 'data:image/png;base64,TEX',
            width: w,
            height: h,
            targetLanguage: 'zh-CN',
            lines: [
                {
                    sourceText: 'Dark on Noise',
                    translatedText: '深字纹理',
                    bbox: {x0: 20, y0: 20, x1: 120, y1: 46},
                    sourceBoxes: [{x0: 20, y0: 20, x1: 120, y1: 46}],
                    fontSize: 16,
                    textAlign: 'right',
                },
                {
                    sourceText: 'Light on Noise',
                    translatedText: '浅字纹理',
                    bbox: {x0: 20, y0: 96, x1: 120, y1: 122},
                    sourceBoxes: [{x0: 20, y0: 96, x1: 120, y1: 122}],
                    fontSize: 16,
                    textAlign: 'center',
                },
                {
                    sourceText: 'Bold Vert',
                    translatedText: '竖轴',
                    bbox: {x0: 180, y0: 20, x1: 200, y1: 120},
                    sourceBoxes: [{x0: 180, y0: 20, x1: 200, y1: 120}],
                    fontSize: 14,
                    vertical: true,
                },
            ],
        });
        expect(res.unchanged).toBeUndefined();
        expect(mockCtx.strokeText).toHaveBeenCalledTimes(2);
        expect(mockCtx.fillText.mock.calls.map(call => call[0])).toEqual(['深字纹理', '浅字纹理']);
        expect(ocrMocks.drawTranslatedImageText).toHaveBeenCalledTimes(1);
    });

    it('falls back cleanly for invalid style fontSize, degenerate clamped boxes, and propagates bold weight on vertical labels', async () => {
        const w = 280;
        const h = 160;
        const pixels = makeSolidPixels(w, h, [255, 255, 255, 255]);
        // Paint thick dark vertical stems inside the vertical label region so analyzePageGlyphs classifies bold (700)
        const boldVertBox = {x0: 140, y0: 20, x1: 260, y1: 75};
        for (let x = boldVertBox.x0; x < boldVertBox.x1; x += 13) {
            paintRect(pixels, w, {x0: x, y0: boldVertBox.y0, x1: Math.min(boldVertBox.x1, x + 9), y1: boldVertBox.y1}, [0, 0, 0, 255]);
        }
        installMockImageAndCanvas({width: w, height: h, pixels});
        ocrMocks.getImageSourceTextStyle.mockReturnValueOnce({fontSize: 0, inkBounds: undefined, orientation: undefined});
        const res = await rerenderDocumentFigureLines({
            image: 'data:image/png;base64,EDGE',
            width: w,
            height: h,
            targetLanguage: 'zh-CN',
            lines: [
                {
                    sourceText: 'ZeroStyle',
                    translatedText: '回退字号',
                    bbox: {x0: 20, y0: 20, x1: 100, y1: 44},
                    sourceBoxes: [{x0: 20, y0: 20, x1: 100, y1: 44}],
                    fontSize: 0,
                },
                {
                    sourceText: 'Degenerate',
                    translatedText: '退化框',
                    bbox: {x0: 10, y0: 20, x1: 10, y1: 40},
                    sourceBoxes: [{x0: 10, y0: 20, x1: 10, y1: 40}],
                    fontSize: 16,
                },
                {
                    sourceText: 'Bold Vert',
                    translatedText: '粗竖轴',
                    bbox: boldVertBox,
                    sourceBoxes: [boldVertBox],
                    fontSize: 20,
                    vertical: true,
                },
            ],
        });
        expect(res.unchanged).toBeUndefined();
        expect(ocrMocks.drawTranslatedImageText).toHaveBeenCalledTimes(1);
        expect(ocrMocks.drawTranslatedImageText.mock.calls[0][17]).toBe(700);
    });
});

describe('pdfFigureText vertical axis label recall (expanded margin & hybrid figures)', () => {
    it('extracts vertical Y-axis titles outside vector spines and hybrid raster imageRect while guarding body blocks and vertical overlap', () => {
        const viewport = {width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792]};
        const vectorFig = {x: 80, y: 100, width: 200, height: 120};
        const hybridFig = {
            x: 340,
            y: 100,
            width: 200,
            height: 120,
            hasRasterImage: true,
            imageRect: {x: 365, y: 105, width: 170, height: 110},
        };
        const emptyFig = {x: 10, y: 400, width: 80, height: 80};
        const graphics = [
            {kind: 'path' as const, x: 80, y: 100, width: 200, height: 120},
            {kind: 'image' as const, x: 365, y: 105, width: 170, height: 110},
        ];
        const styles = {F1: {fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2}};
        const items = [
            // 1. Vector figure left margin (~14pt left of x=80, within max(18, 6*3.5)=21) -> extracted
            {str: 'Query latency (s)', width: 55, height: 6, transform: [0, 6, -6, 0, 68, 610], fontName: 'F1'},
            // 2. Vector figure right margin colliding with a body block -> blocked
            {str: 'Blocked right axis', width: 55, height: 6, transform: [0, -6, 6, 0, 292, 665], fontName: 'F1'},
            // 3. Above vector figure (insufficient vertical overlap) -> excluded
            {str: 'Above figure axis', width: 55, height: 6, transform: [0, 6, -6, 0, 68, 705], fontName: 'F1'},
            // 4. Hybrid figure vector Y-axis title outside imageRect (at x=352, left of imageRect.x=365) -> extracted
            {str: 'Attention weight', width: 55, height: 6, transform: [0, 6, -6, 0, 354, 610], fontName: 'F1'},
            // 5. Hybrid figure rotated text inside imageRect (at x=420) -> excluded
            {str: 'Inside heatmap label', width: 55, height: 6, transform: [0, 6, -6, 0, 420, 610], fontName: 'F1'},
        ];
        const bodyBlocks = [{x: 288, y: 120, width: 40, height: 80}];
        const extracted = extractVerticalFigureLabels(
            items,
            styles,
            viewport,
            [vectorFig, hybridFig, emptyFig],
            graphics,
            bodyBlocks,
        );
        expect(extracted.map(b => b.source)).toEqual(['Query latency (s)', 'Attention weight']);

        // Figure with neither vector nor raster graphics yields []
        expect(extractVerticalFigureLabels(items, styles, viewport, [emptyFig], graphics)).toEqual([]);
    });
});

describe('pdfFigureTranslation i18n bundle & PDF export integration', () => {
    it('exports complete, aligned translations across all 8 UI locales', () => {
        const baseKeys = Object.keys(pdfFigureTranslationChineseMessages).sort();
        expect(baseKeys.length).toBeGreaterThan(15);
        for (const [locale, messages] of Object.entries(pdfFigureTranslationMessages)) {
            expect(Object.keys(messages).sort(), `locale ${locale}`).toEqual(baseKeys);
            for (const [key, value] of Object.entries(messages)) {
                expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
            }
        }
    });

    it('embeds translated figure PNGs and searchable text into exported layout and readable PDFs', async () => {
        const pdf = await PDFDocument.create();
        const sourcePage = pdf.addPage([600, 800]);
        sourcePage.drawText('Figure 2: Attention mechanism.', {x: 72, y: 420, size: 12});
        const sourceBytes = await pdf.save();

        const doc: ParsedDocument = {
            fileName: 'diagram.pdf',
            format: 'pdf',
            label: 'PDF',
            parts: [],
            segments: [{id: 0, source: 'Figure 2: Attention mechanism.'}],
            binary: {
                kind: 'pdf',
                bytes: sourceBytes,
                pages: [{
                    pageNumber: 1,
                    width: 600,
                    height: 800,
                    blocks: [{
                        x: 72,
                        y: 360,
                        width: 300,
                        height: 20,
                        fontSize: 12,
                        lineHeight: 15,
                        lineCount: 1,
                        fontFamily: 'sans',
                        fontWeight: 400,
                        textAlign: 'left',
                        segmentIndex: 0,
                        kind: 'text',
                    }],
                    segmentIndexes: [0],
                    preservedRegions: [{
                        id: 'figure-1',
                        kind: 'figure',
                        x: 150,
                        y: 80,
                        width: 240,
                        height: 220,
                        hasRasterImage: true,
                        imageRect: {x: 160, y: 100, width: 220, height: 190},
                    }],
                }],
            },
        };

        const figureImages: Record<string, PdfTranslatedFigureImage> = {
            '1:figure-1': {
                key: '1:figure-1',
                pageNumber: 1,
                regionId: 'figure-1',
                rect: {x: 160, y: 100, width: 220, height: 190},
                bytes: MINIMAL_PNG,
                format: 'png',
                width: 220,
                height: 190,
                lines: [
                    {sourceText: 'MatMul', translatedText: 'MatMul', bbox: {x0: 10, y0: 10, x1: 80, y1: 30}, skipped: true},
                    {sourceText: 'Scale', translatedText: 'ScaleOut', bbox: {x0: 10, y0: 40, x1: 80, y1: 60}},
                ],
            },
            '1:figure-unchanged': {
                key: '1:figure-unchanged',
                pageNumber: 1,
                regionId: 'figure-unchanged',
                rect: {x: 10, y: 10, width: 50, height: 50},
                bytes: MINIMAL_PNG,
                format: 'png',
                width: 50,
                height: 50,
                lines: [],
                unchanged: true,
            },
        };

        const fontBytes = new Uint8Array(
            readFileSync(resolve(process.cwd(), 'assets/pdf-fonts/FluentReadNotoSansSC-Regular.woff2')),
        );
        const vectorFontLoader = async () => fontBytes;

        // 1. Vector layout mode export with figure-only translation (segment untranslated still triggers pageChanged!)
        const layoutOnlyFigure = await renderPdf(doc, [''], 'translated', {
            pdfPresentation: 'layout',
            pdfVectorLayout: true,
            pdfFontLoader: vectorFontLoader,
            pdfFigureImages: figureImages,
        });
        expect(layoutOnlyFigure.byteLength).toBeGreaterThan(sourceBytes.byteLength);
        const parsedLayout = await PDFDocument.load(layoutOnlyFigure);
        expect(parsedLayout.getPageCount()).toBe(1);

        // 2. Bilingual vector layout mode export with Chinese translation + translated figure
        const bilingualLayout = await renderPdf(doc, ['图 2：注意力机制。'], 'bilingual', {
            pdfPresentation: 'layout',
            pdfVectorLayout: true,
            pdfFontLoader: vectorFontLoader,
            pdfFigureImages: figureImages,
        });
        const parsedBilingual = await PDFDocument.load(bilingualLayout);
        expect(parsedBilingual.getPageCount()).toBe(1);

        // 3. Vector readable / reflow mode export with translated figure
        const readableExport = await renderPdf(doc, ['图 2：注意力机制。'], 'translated', {
            pdfPresentation: 'readable',
            pdfVectorLayout: true,
            pdfFontLoader: vectorFontLoader,
            pdfReadingRenderer: async function* () {},
            pdfFigureImages: figureImages,
        });
        const parsedReadable = await PDFDocument.load(readableExport);
        expect(parsedReadable.getPageCount()).toBeGreaterThanOrEqual(1);

        // 4. Raster fallback receives pdfFigureImages and writes figure search text
        const rasterCalls: Array<Record<string, unknown>> = [];
        const rasterExport = await renderPdf(doc, ['图 2：注意力机制。'], 'translated', {
            pdfPresentation: 'layout',
            pdfFigureImages: figureImages,
            pdfPageRasterizer: async (input) => {
                rasterCalls.push(input as unknown as Record<string, unknown>);
                return {data: MINIMAL_PNG, format: 'png', textItems: []};
            },
        });
        expect(rasterCalls).toHaveLength(1);
        expect(rasterCalls[0].pdfFigureImages).toEqual(figureImages);
        expect(rasterExport.byteLength).toBeGreaterThan(sourceBytes.byteLength);

        // 5. Multiple figures on same page + JPEG (explicit & magic-byte with non-zero byteOffset) + zero-size & unchanged figures + tight single-line table cell
        const minimalJpeg = Uint8Array.from(
            Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64'),
        );
        const paddedBuf = new ArrayBuffer(minimalJpeg.byteLength + 8);
        new Uint8Array(paddedBuf, 4, minimalJpeg.byteLength).set(minimalJpeg);
        const offsetJpegView = new Uint8Array(paddedBuf, 4, minimalJpeg.byteLength);

        const pdfBinary = doc.binary as Extract<NonNullable<ParsedDocument['binary']>, {kind: 'pdf'}>;
        const tightCellDoc: ParsedDocument = {
            ...doc,
            segments: [
                {id: 0, source: 'Figure 2: Attention mechanism.'},
                {id: 1, source: 'Tight cell'},
            ],
            binary: {
                ...pdfBinary,
                pages: [{
                    ...pdfBinary.pages[0],
                    segmentIndexes: [0, 1],
                    blocks: [
                        ...pdfBinary.pages[0].blocks,
                        {
                            segmentIndex: 1,
                            kind: 'table',
                            x: 40,
                            y: 350,
                            width: 120,
                            height: 11,
                            fontSize: 10,
                            lineHeight: 11,
                            lineCount: 1,
                            fontFamily: 'sans',
                            fontWeight: 400,
                            textAlign: 'center',
                            cellBounds: {x: 40, y: 349, width: 120, height: 12},
                        },
                    ],
                }],
            },
        };
        const multiFigures: Record<string, PdfTranslatedFigureImage> = {
            '1:figure-1': {
                key: '1:figure-1',
                pageNumber: 1,
                regionId: 'figure-1',
                rect: {x: 160, y: 100, width: 220, height: 190},
                bytes: offsetJpegView,
                format: 'jpeg',
                width: 220,
                height: 190,
                lines: [{sourceText: 'Scale', translatedText: '缩放', bbox: {x0: 10, y0: 10, x1: 80, y1: 30}}],
            },
            '1:figure-2': {
                key: '1:figure-2',
                pageNumber: 1,
                regionId: 'figure-2',
                rect: {x: 400, y: 400, width: 140, height: 100},
                bytes: minimalJpeg,
                format: 'png',
                width: 140,
                height: 100,
                lines: [{sourceText: 'Concat', translatedText: '拼接', bbox: {x0: 5, y0: 5, x1: 60, y1: 25}}],
            },
            '1:fig-zero': {
                key: '1:fig-zero',
                pageNumber: 1,
                regionId: 'fig-zero',
                rect: {x: 40, y: 260, width: 80, height: 40},
                bytes: MINIMAL_PNG,
                format: 'png',
                width: 0,
                height: 0,
                lines: [{sourceText: 'Zero', translatedText: '零', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}],
            },
            '1:fig-unchanged': {
                key: '1:fig-unchanged',
                pageNumber: 1,
                regionId: 'fig-unchanged',
                rect: {x: 40, y: 260, width: 80, height: 40},
                bytes: MINIMAL_PNG,
                format: 'png',
                width: 80,
                height: 40,
                unchanged: true,
                lines: [],
            },
        };
        const multiVectorLayout = await renderPdf(tightCellDoc, ['图 2：注意力机制。', '紧凑单行'], 'translated', {
            pdfPresentation: 'layout',
            pdfVectorLayout: true,
            pdfFontLoader: vectorFontLoader,
            pdfFigureImages: multiFigures,
        });
        expect((await PDFDocument.load(multiVectorLayout)).getPageCount()).toBe(1);

        // Vector readable export with both overlapping (fig-1) and non-overlapping (fig-2) figures
        const multiReadable = await renderPdf(tightCellDoc, ['图 2：注意力机制。', '紧凑单行'], 'translated', {
            pdfPresentation: 'readable',
            pdfVectorLayout: true,
            pdfFontLoader: vectorFontLoader,
            pdfReadingRenderer: async function* () {},
            pdfFigureImages: multiFigures,
        });
        expect((await PDFDocument.load(multiReadable)).getPageCount()).toBeGreaterThanOrEqual(1);
    });

    it('covers PDF layout geometry, table projection, clipped form text filtering, and export workflow figure snapshots', async () => {
        // 1. joinPdfSourceLines empty & missing-runs line
        expect(joinPdfSourceLines([])).toBe('');
        expect(joinPdfSourceLines([{text: 'Standalone', x: 0, y: 0, width: 60, height: 10, baseline: 10, fontSize: 10, fontFamily: 'sans-serif'} as never])).toBe('Standalone');

        // 2. extractClippedFormTextPositions: degenerate clip bbox, malformed matrices, 6-arg setTextMatrix, non-unicode glyph
        const ops = {
            save: 1,
            restore: 2,
            transform: 3,
            paintFormXObjectBegin: 4,
            paintFormXObjectEnd: 5,
            beginText: 6,
            setTextMatrix: 7,
            setLeading: 8,
            moveText: 9,
            setLeadingMoveText: 10,
            nextLine: 11,
            showText: 12,
            showSpacedText: 13,
        };
        const clipped = extractClippedFormTextPositions({
            fnArray: [
                ops.paintFormXObjectBegin,
                ops.paintFormXObjectEnd,
                ops.paintFormXObjectBegin,
                ops.paintFormXObjectEnd,
                ops.paintFormXObjectBegin,
                ops.transform,
                ops.transform,
                ops.beginText,
                ops.setTextMatrix,
                ops.setTextMatrix,
                ops.showText,
                ops.paintFormXObjectEnd,
            ],
            argsArray: [
                // Degenerate zero-width vertical clip (bounds[2] === bounds[0] && bounds[3] !== bounds[1])
                [[1, 0, 0, 1, 0, 0], [10, 0, 10, 50]],
                [],
                // Zero-area point clip (both equal -> invalid)
                [[1, 0, 0, 1, 0, 0], [10, 20, 10, 20]],
                [],
                // Valid clip box [0, 0, 100, 100]
                [new Float32Array([1, 0, 0, 1, 0, 0]), new Float32Array([0, 0, 100, 100])],
                // Malformed transform (too short -> tm undefined)
                [1, 2],
                // Nested typed-array transform
                [new Float32Array([1, 0, 0, 1, 0, 0])],
                [],
                // Malformed setTextMatrix (too short -> tm undefined)
                [1, 2],
                // Flat 6-number setTextMatrix placing text outside clip (y=250 in PDF -> -150 in viewport)
                [1, 0, 0, 1, 20, 250],
                // Non-unicode glyphs + valid unicode glyph
                [[null, {unicode: 42}, {unicode: 'Ghost'}]],
                [],
            ],
        }, ops, {width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800]});
        expect(clipped).toHaveLength(1);
        expect(clipped[0].text).toBe('Ghost');

        // 3. filterClippedFormTextAtoms: empty, whitespace atom, match + duplicate reuse guard, non-match text/x/y
        const makeAtom = (text: string, x: number, baseline: number): PdfLayoutAtom => ({
            text, x, y: baseline - 10, width: 40, height: 10, baseline, fontSize: 10, fontFamily: 'sans-serif',
        });
        const sampleAtoms = [
            makeAtom('   ', 20, 550),
            makeAtom('Ghost', 20, 550),
            makeAtom('Ghost', 20, 550),
            makeAtom('Other', 20, 550),
            makeAtom('Ghost', 90, 550),
            makeAtom('Ghost', 20, 400),
        ];
        expect(filterClippedFormTextAtoms(sampleAtoms, [])).toBe(sampleAtoms);
        const filtered = filterClippedFormTextAtoms(sampleAtoms, [{text: 'Ghost', x: 20, y: 550}]);
        expect(filtered).toHaveLength(5);

        // 4. inferBooktabsColumnDividers: isolated short vertical rule skip (L174) + denseRows & multiColumnRows fallbacks (L235)
        const tableRegion = {x: 40, y: 100, width: 420, height: 120};
        const shortVerticalEdges = [
            {kind: 'path' as const, x: 40, y: 100, width: 420, height: 1},
            {kind: 'path' as const, x: 40, y: 220, width: 420, height: 1},
            {kind: 'path' as const, x: 200, y: 110, width: 1, height: 20},
        ];
        const tableAtomsBase = [
            makeAtom('ColA', 50, 120), makeAtom('ColB', 160, 120), makeAtom('ColC', 280, 120), makeAtom('ColD', 390, 120),
            makeAtom('R1A', 50, 145), makeAtom('R1B', 160, 145), makeAtom('R1C', 280, 145),
            makeAtom('R2A', 50, 170), makeAtom('R2B', 160, 170), makeAtom('R2C', 280, 170),
        ];
        expect(inferBooktabsColumnDividers([tableRegion], tableAtomsBase, shortVerticalEdges)).toEqual([]);

        const booktabsOnlyEdges = shortVerticalEdges.slice(0, 2);
        // denseRows fallback (1 row with 4 spans -> fullRows.length=1, 2 rows with 3 spans -> denseRows.length=3)
        expect(inferBooktabsColumnDividers([tableRegion], tableAtomsBase, booktabsOnlyEdges).length).toBeGreaterThan(0);
        // multiColumnRows fallback (1 row with 3 spans -> fullRows.length=1, denseRows.length=1; 2 rows with 2 spans -> multiColumnRows.length=3)
        const sparseAtoms = [
            makeAtom('ColA', 50, 120), makeAtom('ColB', 200, 120), makeAtom('ColC', 360, 120),
            makeAtom('R1A', 50, 145), makeAtom('R1B', 360, 145),
            makeAtom('R2A', 50, 170), makeAtom('R2B', 360, 170),
        ];
        expect(inferBooktabsColumnDividers([tableRegion], sparseAtoms, booktabsOnlyEdges).length).toBeGreaterThan(0);

        // 5. pdfLayoutAnalysis isPreservedTableCell single-token multi-run non-single-letter head (L843 false branch)
        const tableAnalysis = analyzePdfPageLayout({
            width: 600,
            height: 800,
            atoms: [
                // Multi-run single token cell ("Model" + subscript "1") inside a table -> head is 5 letters (not single letter), translatable
                {text: 'Model', x: 60, y: 120, width: 32, height: 10, baseline: 130, fontSize: 10, fontFamily: 'sans-serif'},
                {text: '1', x: 92, y: 124, width: 6, height: 7, baseline: 132, fontSize: 7, fontFamily: 'sans-serif'},
                {text: 'Score', x: 240, y: 120, width: 36, height: 10, baseline: 130, fontSize: 10, fontFamily: 'sans-serif'},
                {text: 'Baseline', x: 60, y: 145, width: 42, height: 10, baseline: 155, fontSize: 10, fontFamily: 'sans-serif'},
                {text: '27.3', x: 240, y: 145, width: 24, height: 10, baseline: 155, fontSize: 10, fontFamily: 'sans-serif'},
            ],
            graphics: [
                {kind: 'path', x: 40, y: 112, width: 280, height: 1},
                {kind: 'path', x: 40, y: 136, width: 280, height: 1},
                {kind: 'path', x: 40, y: 164, width: 280, height: 1},
                {kind: 'path', x: 40, y: 112, width: 1, height: 52},
                {kind: 'path', x: 180, y: 112, width: 1, height: 52},
                {kind: 'path', x: 320, y: 112, width: 1, height: 52},
            ],
        });
        expect(tableAnalysis.blocks.some(block => block.source.includes('Model'))).toBe(true);

        // 6. exportWorkflow single & batch with pdfFigureImages, Uint8Array payload, and post-cancel onPdfProgress
        const progressEvents: unknown[] = [];
        let cancelHook: (() => void) | undefined;
        const sampleTask = {
            ...createDocumentTaskState(),
            id: 1,
            name: 'paper.pdf',
            document: makePdfDocument([{pageNumber: 1, width: 600, height: 800, blocks: [], segmentIndexes: []}]),
            translations: [],
            revision: 1,
            pdfFigureImages: {
                '1:fig-1': {
                    key: '1:fig-1',
                    pageNumber: 1,
                    regionId: 'fig-1',
                    rect: {x: 10, y: 10, width: 100, height: 80},
                    bytes: MINIMAL_PNG,
                    format: 'png' as const,
                    width: 100,
                    height: 80,
                    lines: [],
                },
            },
        };
        const receivedFigureMaps: unknown[] = [];
        const workflow = createDocumentExportWorkflow({
            createDownload: async (_doc, _translations, _mode, options) => {
                receivedFigureMaps.push(options?.pdfFigureImages);
                options?.onPdfProgress?.({phase: 'rendering', completedPages: 1, totalPages: 2});
                if (cancelHook) {
                    cancelHook();
                    options?.onPdfProgress?.({phase: 'rendering', completedPages: 2, totalPages: 2});
                }
                return {data: new Uint8Array([1, 2, 3]), mimeType: 'application/pdf', fileName: 'paper.translated.pdf'};
            },
            createArchive: async () => ({file: vi.fn()} as never),
            generateArchive: async () => new Uint8Array([9, 8, 7]),
            createUrl: () => 'blob:test',
            revokeUrl: vi.fn(),
            triggerDownload: vi.fn(),
            isActiveTask: () => true,
            containsTask: () => true,
            onState: vi.fn(),
            onStart: vi.fn(),
            onProgress: event => progressEvents.push(event),
            onComplete: vi.fn(),
            onError: vi.fn(),
            onNoticeExpired: vi.fn(),
        });
        await workflow.single(sampleTask, 'translated', 'layout');
        cancelHook = () => workflow.cancel();
        await workflow.single(sampleTask, 'translated', 'layout');
        cancelHook = undefined;
        await workflow.batch([sampleTask], 'translated');
        cancelHook = () => workflow.cancel();
        await workflow.batch([sampleTask], 'translated');
        workflow.dispose();
        expect(receivedFigureMaps).toHaveLength(4);
        expect(receivedFigureMaps[0]).toEqual(sampleTask.pdfFigureImages);
        expect(progressEvents.length).toBeGreaterThanOrEqual(4);
    });
});
