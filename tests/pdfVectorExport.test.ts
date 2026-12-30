/**
 * @file tests/pdfVectorExport.test.ts
 * 文件职责：验证矢量优先 PDF 导出管线（内容流文本剔除、零冗余 Form XObject 嵌入、矢量原版排版与阅读重排裁切、字体宽度缓存及回退路径）的清晰度、体积与语义正确性。
 * 主要内容：覆盖 pdfContentStrip 全语法与状态机分支、pdfVectorEmbed 单/多流与旋转/裁切矩阵、pdfVectorLayout 真实 sample.pdf 导出/旋转/溢出/取色/离线回退以及 pdfReadingFont 缓存淘汰。
 * 模块边界：在 Node 环境中以真实 pdf-lib 和 PDF.js 验证二进制导出产物，不依赖浏览器扩展环境或外部网络。
 */
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {createRequire} from 'node:module';
import {
    PDFArray,
    PDFDict,
    PDFDocument,
    PDFName,
    PDFNumber,
    PDFObjectCopier,
    PDFRawStream,
    PDFRef,
    PDFStream,
    PDFString,
    StandardFonts,
    degrees,
    rgb,
} from 'pdf-lib';
import {getDocument} from 'pdfjs-dist/legacy/build/pdf.mjs';
import type {TextItem} from 'pdfjs-dist/types/src/display/api';
import {describe, expect, it, vi} from 'vitest';
import type {ParsedDocument, PdfDocumentPage} from '@/src/features/document-translation/core/document';
import {
    collectPdfContentResourceRefs,
    multiplyPdfMatrix,
    stripPdfContentStreamBatch,
    stripPdfContentText,
    stripUnusedFontOperators,
    tokenizePdfContentStream,
    type PdfContentFontMetrics,
    type PdfContentFormInfo,
} from '@/src/features/document-translation/core/pdfContentStrip';
import {
    filterPdfPagesByRange,
    resolvePdfExportRasterBudget,
} from '@/src/features/document-translation/services/pdf-export/pdfExportPresets';
import {prunePdfResourcesForStream} from '@/src/features/document-translation/services/pdf-export/pdfResourcePruner';
import {createPdfPageStrategyRegistry} from '@/src/features/document-translation/services/pdf-export/pdfExportStrategy';
import {renderPdf} from '@/src/features/document-translation/services/pdfExport';
import {
    buildRawToPageMatrix,
    createPdfSourceEmbedder,
    drawCroppedRegionXObject,
    drawFormXObject,
    effectivePageBoundingBox,
} from '@/src/features/document-translation/services/pdfVectorEmbed';
import {createDocumentDownload, parseBinaryDocument} from '@/src/features/document-translation/services/binary';
import {embedPdfReadingFont} from '@/src/features/document-translation/services/pdfReadingFont';
import * as pdfLayoutWorkerPool from '@/src/features/document-translation/services/pdfLayoutWorkerPool';

const standardFontDataUrl = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/';
const fontBytes = new Uint8Array(readFileSync(new URL('../assets/pdf-fonts/FluentReadNotoSansSC-Regular.woff2', import.meta.url)));
const latinFontBytes = new Uint8Array(readFileSync(new URL('../assets/interface-fonts/Roboto.woff2', import.meta.url)));
const sampleBytes = new Uint8Array(readFileSync(new URL('./fixtures/document-translation/sample.pdf', import.meta.url)));
const onePixelPng = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlY4AAAAASUVORK5CYII=', 'base64'));
const encodeAscii = (text: string) => new TextEncoder().encode(text);
const decodeAscii = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);

async function extractText(bytes: Uint8Array): Promise<string[]> {
    const task = getDocument({standardFontDataUrl, data: bytes.slice(), disableFontFace: true, useWorkerFetch: false});
    const pdf = await task.promise;
    try {
        const result: string[] = [];
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
            const page = await pdf.getPage(pageNumber);
            const items = (await page.getTextContent({disableNormalization: true})).items
                .filter((item): item is TextItem => 'str' in item)
                .map(item => item.str);
            result.push(items.join(' '));
            page.cleanup();
        }
        return result;
    } finally {
        await task.destroy();
    }
}

function countImageXObjects(pdf: PDFDocument): number {
    let count = 0;
    for (const page of pdf.getPages()) {
        const xObjects = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
        if (!xObjects) continue;
        for (const ref of xObjects.values()) {
            const obj = pdf.context.lookup(ref);
            if (obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')) count += 1;
        }
    }
    return count;
}

describe('pdfContentStrip pure content-stream text stripping', () => {
    const toPage = [1, 0, 0, -1, 0, 800] as const;
    const baseMetrics = new Map<string, PdfContentFontMetrics>([
        ['F1', {twoByte: false, defaultWidth: 500, widths: new Map([[65, 600], [32, 250]])}],
        ['F2', {twoByte: true, defaultWidth: 1000, widths: new Map([[0x0041, 800]])}],
    ]);

    it('strips Tj, TJ (full & partial), quote, double-quote, preserves graphics & colors, and keeps advance alignment', () => {
        const stream = [
            '% comment line',
            'q',
            '1 0 0 1 0 0 cm',
            '<< /Nested << /Flag true /None null /Arr [1 2] >> >> pop',
            '0.2 g',
            'BT /F1 12 Tf 14 TL 100 Tz 0.5 Tc 1 Tw 0 Ts',
            '50 740 Td (Hello \\(world\\) \\\\ \\n\\r\\t\\b\\f\\101\\\n\\\r\n) Tj',
            '(KeepRight) Tj',
            '0 -20 TD',
            '0.8 0.1 0.2 rg',
            '[(ErasePart) -50 (KeepPart)] TJ',
            'T*',
            '0.1 0.2 0.3 0.4 k',
            '[(AllGone1) -20 <0041>] TJ',
            '0 0 Td',
            '0.4 sc',
            '(EraseQuote) \'',
            '0.1 0.5 0.9 scn',
            '1 0.5 (EraseDouble) "',
            '0.1 0.2 0.3 0.4 scn',
            '/F2 12 Tf 1 0 0 1 50 640 Tm <0041 004> Tj',
            'ET',
            'Q',
            'Q',
        ].join('\n');

        const result = stripPdfContentText(encodeAscii(stream), {
            mode: 'erase-inside',
            targetRects: [
                {x: 45, y: 45, width: 140, height: 22, blockIndex: 0},
                {x: 45, y: 65, width: 55, height: 22, blockIndex: 1},
                {x: 45, y: 85, width: 160, height: 60, blockIndex: 2},
                {x: 45, y: 145, width: 80, height: 22, blockIndex: 3},
            ],
            preservedRects: [{x: 195, y: 45, width: 120, height: 22}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });

        expect(result.ok).toBe(true);
        expect(result.strippedCount).toBeGreaterThanOrEqual(5);
        expect(result.strippedBlockIndexes).toEqual(new Set([0, 1, 2, 3]));
        expect(result.blockColors.get(0)).toEqual([0.2, 0.2, 0.2]);
        expect(result.blockColors.get(1)).toEqual([0.8, 0.1, 0.2]);
        expect(result.blockColors.get(3)).toEqual([(1 - 0.1) * 0.6, (1 - 0.2) * 0.6, (1 - 0.3) * 0.6]);
        const rewritten = decodeAscii(result.bytes);
        expect(rewritten).toContain('(KeepRight) Tj');
        expect(rewritten).toContain('(KeepPart)');
        expect(rewritten).not.toContain('(ErasePart)');
        expect(rewritten).not.toContain('(EraseQuote)');
        expect(rewritten).not.toContain('(EraseDouble)');
        expect(rewritten).toContain('T*');
        expect(rewritten).toContain('Tw');
    });

    it('supports keep-inside mode, empty target rects, zero fontSize, and unknown fonts', () => {
        const stream = 'BT /Unknown 0 Tf 50 740 Td (ZeroSize) Tj /Unknown 12 Tf 1 0 0 1 50 700 Tm (Inside) Tj 1 0 0 1 300 700 Tm (Outside) Tj ET';
        const kept = stripPdfContentText(encodeAscii(stream), {
            mode: 'keep-inside',
            targetRects: [{x: 40, y: 80, width: 100, height: 30}],
            toPageMatrix: toPage,
            fontMetrics: new Map(),
        });
        expect(kept.ok).toBe(true);
        expect(decodeAscii(kept.bytes)).toContain('(Inside)');
        expect(decodeAscii(kept.bytes)).not.toContain('(Outside)');

        const emptyTarget = stripPdfContentText(encodeAscii('BT /F1 12 Tf 50 700 Td (DropAll) Tj ET'), {
            mode: 'keep-inside',
            targetRects: [],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(emptyTarget.ok).toBe(true);
        expect(emptyTarget.strippedCount).toBe(1);
    });

    it('handles nested Form XObjects, cycle/reuse guards, inline images, and malformed syntax safely', () => {
        const forms: Record<string, PdfContentFormInfo> = {
            FmNested: {
                bytes: encodeAscii('BT /F1 12 Tf 10 10 Td (NestedText) Tj ET'),
                matrix: [1, 0, 0, 1, 40, 730],
                bbox: [0, 0, 100, 30],
                fontMetrics: baseMetrics,
            },
            FmFar: {
                bytes: encodeAscii('BT /F1 12 Tf 10 10 Td (FarText) Tj ET'),
                matrix: [1, 0, 0, 1, 400, 100],
                bbox: [0, 0, 50, 20],
                fontMetrics: baseMetrics,
            },
            FmCycle: {
                bytes: encodeAscii('/FmCycle Do'),
                matrix: [1, 0, 0, 1, 0, 0],
                fontMetrics: baseMetrics,
                resolveForm: (name) => forms[name] ?? null,
            },
            FmBad: {
                bytes: encodeAscii('BI /W 1 /H 1 ID x EI'),
                matrix: [1, 0, 0, 1, 40, 730],
                bbox: [0, 0, 100, 30],
                fontMetrics: baseMetrics,
            },
        };
        const resolveForm = (name: string) => forms[name] ?? null;

        const nestedOk = stripPdfContentText(encodeAscii('/FmFar Do /FmNested Do /FmMissing Do'), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 120, height: 40, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
            resolveForm,
        });
        expect(nestedOk.ok).toBe(true);
        expect(nestedOk.modifiedForms.has('FmNested')).toBe(true);
        expect(nestedOk.modifiedForms.has('FmFar')).toBe(false);

        // 同一表单在同一流中被调用两次且命中剔除区域时应安全拒绝。
        const reused = stripPdfContentText(encodeAscii('/FmNested Do /FmNested Do'), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 120, height: 40, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
            resolveForm,
        });
        expect(reused.ok).toBe(false);

        // 先命中后移到远处的同名复用同样应安全拒绝。
        const reusedLater = stripPdfContentText(encodeAscii('/FmNested Do 1 0 0 1 500 0 cm /FmNested Do'), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 120, height: 40, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
            resolveForm,
        });
        expect(reusedLater.ok).toBe(false);

        // 自引用循环表单与坏子表单均安全失败。
        expect(stripPdfContentText(encodeAscii('/FmCycle Do'), {
            mode: 'erase-inside', targetRects: [{x: 0, y: 0, width: 600, height: 800}], toPageMatrix: toPage, fontMetrics: baseMetrics, resolveForm,
        }).ok).toBe(false);
        expect(stripPdfContentText(encodeAscii('/FmBad Do'), {
            mode: 'erase-inside', targetRects: [{x: 40, y: 40, width: 120, height: 40}], toPageMatrix: toPage, fontMetrics: baseMetrics, resolveForm,
        }).ok).toBe(false);

        // 内联图像、语法损坏、超深度均安全返回 ok: false。
        for (const malformed of [
            'BI /W 1 ID x EI',
            '(unterminated',
            '<1234',
            '<< /A (open',
            '<< /A',
            '[1 2',
            ')',
            '[(unterminated] TJ',
        ]) {
            expect(stripPdfContentText(encodeAscii(malformed), {
                mode: 'erase-inside', targetRects: [], toPageMatrix: toPage, fontMetrics: baseMetrics,
            }).ok).toBe(false);
        }
        expect(stripPdfContentText(encodeAscii(''), {
            mode: 'erase-inside', targetRects: [], toPageMatrix: toPage, fontMetrics: baseMetrics, maxDepth: 0,
        }, 1).ok).toBe(false);

        // 矩阵乘法与末尾含转义的字面量字符串。
        expect(multiplyPdfMatrix([1, 0, 0, 1, 2, 3], [2, 0, 0, 2, 4, 5])).toEqual([2, 0, 0, 2, 6, 8]);
        const trailingBackslash = stripPdfContentText(encodeAscii('BT /F1 12 Tf 50 740 Td (abc\\) Tj ET'), {
            mode: 'erase-inside', targetRects: [{x: 40, y: 40, width: 100, height: 40}], toPageMatrix: toPage, fontMetrics: baseMetrics,
        });
        expect(trailingBackslash.ok).toBe(false);
        // 覆盖嵌套括号、单独 CR 续行、非八进制截断、非法操作数忽略、流尾无后续算子、空 TJ 及二次同色块覆盖。
        const edgeOps = [
            '1 2 cm /bad g /bad rg /bad k 1 2 sc /F1 /bad Tf /bad TL /bad Tm /bad Td',
            'BT /F1 12 Tf 50 740 Td (a(b)c\\12z\\\rx) Tj',
            '50 740 Td /bad Tj /bad TJ /bad \' /bad /bad (ok) " 123 Do',
            '[(onlyKeep)] TJ [(x) /ignored] TJ',
            '1 0 0 1 50 700 Tm (FirstHit) Tj 1 0 0 1 50 700 Tm (SecondHit) Tj',
        ].join('\n');
        const edgeRes = stripPdfContentText(encodeAscii(edgeOps), {
            mode: 'erase-inside',
            targetRects: [
                {x: 40, y: 40, width: 120, height: 30, blockIndex: 0},
                {x: 40, y: 80, width: 120, height: 30, blockIndex: 1},
            ],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
            resolveForm,
        });
        expect(edgeRes.ok).toBe(true);
        expect(edgeRes.strippedBlockIndexes).toEqual(new Set([0, 1]));

        const keepAllTj = stripPdfContentText(encodeAscii('BT /F1 12 Tf 50 740 Td [(A) -10 (B)] TJ (Next) Tj ET'), {
            mode: 'erase-inside', targetRects: [{x: 40, y: 40, width: 100, height: 40}], toPageMatrix: toPage, fontMetrics: baseMetrics,
        });
        expect(keepAllTj.ok).toBe(true);
        expect(decodeAscii(keepAllTj.bytes)).toContain('TJ');

        // 覆盖相交表单但内部没有命中任何文字、以及嵌套表单复用已存在的 blockColor。
        const noopForm: Record<string, PdfContentFormInfo> = {
            FmNoop: {bytes: encodeAscii('BT /F1 12 Tf 400 100 Td (Outside) Tj ET'), matrix: [1, 0, 0, 1, 0, 0], bbox: [0, 0, 600, 800], fontMetrics: baseMetrics},
            FmColor: {bytes: encodeAscii('0.3 0.3 0.3 rg BT /F1 12 Tf 50 740 Td (OverlapColor) Tj ET'), matrix: [1, 0, 0, 1, 0, 0], bbox: [0, 0, 600, 800], fontMetrics: baseMetrics},
        };
        const noopRes = stripPdfContentText(encodeAscii('0.9 0.1 0.1 rg BT /F1 12 Tf 50 740 Td (Main) Tj ET /FmNoop Do /FmColor Do'), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 120, height: 30, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
            resolveForm: name => noopForm[name] ?? null,
        });
        expect(noopRes.ok).toBe(true);
        expect(noopRes.blockColors.get(0)).toEqual([0.9, 0.1, 0.1]);
        expect(noopRes.modifiedForms.has('FmNoop')).toBe(false);
        expect(noopRes.modifiedForms.has('FmColor')).toBe(true);
    });
});

describe('pdfVectorEmbed clean Form XObjects & font metrics', () => {
    it('embeds single compressed, uncompressed, multi-stream, blank, Type0, and nested-form pages cleanly', async () => {
        const source = await PDFDocument.create();
        const helv = await source.embedFont(StandardFonts.Helvetica);

        // Page 1: single compressed stream + Type0 font metrics + nested Form XObject
        const p1 = source.addPage([600, 800]);
        p1.drawText('Page one body', {x: 50, y: 740, size: 12, font: helv});

        // Page 2: blank page (no Contents)
        source.addPage([600, 800]);

        // Page 3: multi-stream Contents + nested Form XObject + Type0 CID /W array + simple /Widths
        const p3 = source.addPage([600, 800]);
        const innerFormRef = source.context.register(source.context.flateStream('BT /F1 12 Tf 10 10 Td (InnerForm) Tj ET', {
            Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [0, 0, 120, 30],
            Resources: {Font: {F1: {Type: 'Font', Subtype: 'Type1', FirstChar: 65, Widths: [600, 620], FontDescriptor: {MissingWidth: 450}}}},
        }));
        const outerFormRef = source.context.register(source.context.flateStream('/Inner Do', {
            Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [0, 0, 120, 30], Matrix: [1, 0, 0, 1, 40, 730],
            Resources: {XObject: {Inner: innerFormRef}},
        }));
        const cidFontRef = source.context.register(source.context.obj({
            Type: 'Font', Subtype: 'Type0', Encoding: 'Identity-H',
            DescendantFonts: [{Type: 'Font', Subtype: 'CIDFontType2', DW: 900, W: [1, [500, PDFString.of('bad'), 550], 10, 12, 700, 15, 16, PDFString.of('bad'), PDFString.of('skip'), 20, PDFString.of('odd')]}],
        }));
        const bareType0Ref = source.context.register(source.context.obj({Type: 'Font', Subtype: 'Type0'}));
        const badWidthsFontRef = source.context.register(source.context.obj({Type: 'Font', Subtype: 'Type1', FirstChar: 65, Widths: [PDFString.of('bad')]}));
        const badFormRef = source.context.register(PDFRawStream.of(source.context.obj({
            Type: 'XObject', Subtype: 'Form', FormType: 1, Filter: PDFName.of('JPXDecode'),
        }), new Uint8Array([1, 2])));
        const imageObjRef = source.context.register(PDFRawStream.of(source.context.obj({
            Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1,
        }), new Uint8Array([0])));
        const noResFormRef = source.context.register(source.context.flateStream('BT 10 10 Td (NoRes) Tj ET', {
            Type: 'XObject', Subtype: 'Form', FormType: 1, Matrix: [1, PDFString.of('bad'), 0, 1, 0, 0],
        }));
        const s1 = source.context.register(source.context.flateStream('/Outer Do /BadForm Do /Img Do /NoRes Do\n', {}));
        const s2 = source.context.register(source.context.flateStream('BT /F0 12 Tf 50 680 Td <0001> Tj ET', {}));
        p3.node.set(PDFName.of('Contents'), source.context.obj([s1, s2]));
        p3.node.set(PDFName.of('Resources'), source.context.obj({
            Font: {F0: cidFontRef, F2: bareType0Ref, F3: badWidthsFontRef, Invalid: PDFNumber.of(1)},
            XObject: {Outer: outerFormRef, BadForm: badFormRef, Img: imageObjRef, NoRes: noResFormRef},
        }));

        // Page 4: uncompressed PDFRawStream + Page 5: compressed stream with DecodeParms + empty CropBox + Page 6: empty Contents array + missing Resources
        const p4 = source.addPage([600, 800]);
        const rawUnfiltered = PDFRawStream.of(source.context.obj({}), encodeAscii('BT 50 740 Td (Raw) Tj ET'));
        p4.node.set(PDFName.of('Contents'), source.context.register(rawUnfiltered));
        p4.node.delete(PDFName.of('Resources'));
        const p5 = source.addPage([600, 800]);
        p5.setCropBox(900, 900, 100, 100);
        const compressedWithParms = source.context.flateStream('BT 50 740 Td (Parms) Tj ET', {DecodeParms: {Predictor: 1}});
        p5.node.set(PDFName.of('Contents'), source.context.register(compressedWithParms));
        const p6 = source.addPage([600, 800]);
        p6.node.set(PDFName.of('Contents'), source.context.obj([]));

        // Unsaved in-memory PDFContentStream branch
        const memEmbedder = createPdfSourceEmbedder(source, await PDFDocument.create());
        expect(memEmbedder.embedStrippedPage(1, {}, [], [])?.ok).toBe(true);

        const reloaded = await PDFDocument.load(await source.save({useObjectStreams: false}));
        const output = await PDFDocument.create();
        const embedder = createPdfSourceEmbedder(reloaded, output);

        // Cached embedOriginalPage + blank page + DecodeParms + empty CropBox fallback + empty Contents array
        const f1 = embedder.embedOriginalPage(1)!;
        expect(embedder.embedOriginalPage(1)).toBe(f1);
        expect(embedder.embedOriginalPage(2)).toBeUndefined();
        expect(embedder.embedOriginalPage(2)).toBeUndefined();
        expect(embedder.embedOriginalPage(99)).toBeUndefined();
        expect(embedder.embedOriginalPage(3)).toBeDefined();
        expect(embedder.embedOriginalPage(4)).toBeDefined();
        expect(embedder.embedOriginalPage(5)).toBeDefined();
        expect(embedder.embedOriginalPage(6)).toBeUndefined();
        expect(effectivePageBoundingBox(reloaded.getPage(4))).toEqual({left: 0, bottom: 0, right: 600, top: 800});

        // Stripped page with nested form patches (Outer -> Inner) + CID font
        const stripped3 = embedder.embedStrippedPage(3, {}, [
            {x: 40, y: 40, width: 150, height: 40, blockIndex: 0},
            {x: 40, y: 100, width: 80, height: 30, blockIndex: 1},
        ], []);
        expect(stripped3?.ok).toBe(true);
        expect(stripped3?.result?.strippedBlockIndexes).toEqual(new Set([0, 1]));

        // Stripped page with zero stripped operators reuses original Form XObject
        const untouched1 = embedder.embedStrippedPage(1, {}, [{x: 400, y: 400, width: 20, height: 20, blockIndex: 0}], []);
        expect(untouched1?.ok).toBe(true);
        expect(untouched1?.ref).toBe(f1.ref);

        // Blank page returns undefined on strip & ok:false on crop
        expect(embedder.embedStrippedPage(2, {}, [], [])).toBeUndefined();
        expect(embedder.embedCroppedRegion(2, {}, {x: 0, y: 0, width: 10, height: 10}).ok).toBe(false);
        expect(embedder.embedCroppedRegion(1, {}, {x: 0, y: 0, width: 0, height: 10}).ok).toBe(false);

        // Test all 4 rotations for buildRawToPageMatrix, drawFormXObject, embedCroppedRegion, drawCroppedRegionXObject
        const box = effectivePageBoundingBox(reloaded.getPage(0));
        for (const rotation of [0, 90, 180, 270] as const) {
            const quarter = rotation === 90 || rotation === 270;
            const sourceRotation = rotation === 0 ? undefined : rotation;
            expect(buildRawToPageMatrix(box, {sourceRotation})).toHaveLength(6);
            const cropped = embedder.embedCroppedRegion(1, {sourceRotation}, {x: 20, y: 20, width: 100, height: 80});
            expect(cropped.ok).toBe(true);
            const outPage = output.addPage([quarter ? 800 : 600, quarter ? 600 : 800]);
            drawFormXObject(outPage, f1.ref, f1.box, {width: quarter ? 800 : 600, height: quarter ? 600 : 800, rotation}, 0);
            drawCroppedRegionXObject(outPage, cropped.ref!, cropped, {x: 42, y: 42, width: 120, height: 96}, outPage.getHeight(), rotation);
        }

        // Unsupported filter stream triggers decodeStreamBytes failure cleanly (including multi-stream embedOriginalPage)
        const badPdf = await PDFDocument.create();
        const badPage = badPdf.addPage([600, 800]);
        const badStream = PDFRawStream.of(badPdf.context.obj({Filter: PDFName.of('JPXDecode')}), new Uint8Array([1, 2, 3]));
        badPage.node.set(PDFName.of('Contents'), badPdf.context.obj([badPdf.context.register(badStream), badPdf.context.register(badStream)]));
        const badEmbedder = createPdfSourceEmbedder(badPdf, await PDFDocument.create());
        expect(badEmbedder.embedOriginalPage(1)).toBeUndefined();
        expect(badEmbedder.embedStrippedPage(1, {}, [], [])?.ok).toBe(false);
        expect(badEmbedder.embedCroppedRegion(1, {}, {x: 0, y: 0, width: 50, height: 50}).ok).toBe(false);
    });
});

describe('vector-first PDF export end-to-end (size, clarity, speed, fallback)', () => {
    it('exports sample.pdf in vector layout & readable modes with zero raster images, tiny size, and zero ghost erased English', async () => {
        const parsed = await parseBinaryDocument('sample.pdf', sampleBytes);
        const translations = parsed.segments.map((segment, index) => `【译${index + 1}】${segment.source.slice(0, 12)} 矢量中文`);

        const bilingual = await createDocumentDownload(parsed, translations, 'bilingual', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
        });
        const translated = await createDocumentDownload(parsed, translations, 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
        });
        const readable = await createDocumentDownload(parsed, translations, 'translated', {
            pdfVectorLayout: true,
            pdfPresentation: 'readable',
            pdfReadingRenderer: async function* () {throw new Error('Vector reading should not invoke raster renderer');},
            pdfFontLoader: async () => fontBytes,
        });

        const biBytes = bilingual.data as Uint8Array;
        const trBytes = translated.data as Uint8Array;
        const rdBytes = readable.data as Uint8Array;

        // 体积门禁：双语两页矢量导出远小于传统整页光栅 JPEG（旧方案 > 450 KB）。
        expect(biBytes.byteLength).toBeLessThan(65_000);
        expect(trBytes.byteLength).toBeLessThan(65_000);
        expect(rdBytes.byteLength).toBeLessThan(65_000);

        // 清晰度门禁：纯矢量输出中不得嵌入任何全页位图 Image XObject。
        expect(countImageXObjects(await PDFDocument.load(trBytes))).toBe(0);
        expect(countImageXObjects(await PDFDocument.load(biBytes))).toBe(0);
        expect(countImageXObjects(await PDFDocument.load(rdBytes))).toBe(0);

        // 文本层门禁：译文页保留受保护图内标签并剔除已被翻译替换的原文标题与表头，无重叠幽灵英文。
        const trPages = await extractText(trBytes);
        expect(trPages[0]).toContain('Parse');
        expect(trPages[0]).toContain('Translate');
        expect(trPages[0]).toContain('Render');
        expect(trPages[0]).toContain('【译1】');
        expect(trPages[0]).not.toContain('Document Translation Example');
        expect(trPages[1]).toContain('【译17】');
        expect(trPages[1]).not.toContain('Page dimensions   Preserved');

        // 阅读重排模式同时保全译文与保留图表内的原生文字。
        const rdText = (await extractText(rdBytes)).join(' ');
        expect(rdText).toContain('【译1】');
        expect(rdText).toContain('Parse');
        expect(rdText).toContain('Capability');
    });

    it.each([0, 90, 180, 270] as const)('preserves upright vector layout, alignments, bold headings, squeeze, overflow & scanned color sampling at %s degrees', async rotation => {
        const source = await PDFDocument.create();
        const helv = await source.embedFont(StandardFonts.Helvetica);
        const page = source.addPage([420, 640]);
        page.drawText('Rotated Heading', {x: 40, y: 580, size: 16, font: helv, color: rgb(0.7, 0.1, 0.1)});
        page.drawText('Right aligned text', {x: 40, y: 530, size: 12, font: helv});
        page.drawText('Center text', {x: 40, y: 490, size: 12, font: helv});
        page.setRotation(degrees(rotation));
        const bytes = await source.save();

        const quarter = rotation === 90 || rotation === 270;
        const pageData: PdfDocumentPage = {
            pageNumber: 1,
            width: quarter ? 640 : 420,
            height: quarter ? 420 : 640,
            ...(rotation ? {rotation} : {}),
            segmentIndexes: [0, 1, 2, 3, 4],
            blocks: [
                {segmentIndex: 0, x: 40, y: 46, width: 200, height: 24, kind: 'heading', fontSize: 16, lineHeight: 20, lineCount: 1, fontFamily: 'sans', fontWeight: 700, textAlign: 'left'},
                {segmentIndex: 1, x: 40, y: 98, width: 200, height: 18, kind: 'text', fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'right'},
                {segmentIndex: 2, x: 40, y: 138, width: 200, height: 18, kind: 'text', fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'center'},
                // 未在内容流中出现文字的块（模拟扫描图块），覆盖低分辨率取色、窄盒水平压缩与零宽遮罩跳过分支。
                {segmentIndex: 3, x: 40, y: 200, width: 5, height: 16, kind: 'text', fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                    cellBounds: {x: 40, y: 198, width: 0.8, height: 20}},
                // 溢出短盒触发省略号截断、批注及完整译文续页（紧贴下方的保留块限制借位），另含空行保留换行。
                {segmentIndex: 4, x: 40, y: 250, width: 80, height: 14, kind: 'text', fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                {segmentIndex: -1, x: 40, y: 266, width: 80, height: 14, preserveSource: true, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                // 含内部空行的多行译文、无 runs 的 lines 与 panelBounds 遮罩分支，以及未译空块过滤分支。
                {segmentIndex: 5, x: 40, y: 310, width: 160, height: 60, kind: 'text', fontSize: 10, lineHeight: 12, lineCount: 3, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                    lines: [{x: 40, y: 310, width: 140, height: 12, text: 'Multi'}],
                    panelBounds: {x: 36, y: 306, width: 168, height: 68}},
                {segmentIndex: 6, x: 40, y: 390, width: 100, height: 14, kind: 'text', fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            ],
        };
        const document: ParsedDocument = {
            fileName: `rot-${rotation}.pdf`, format: 'pdf', label: 'PDF 文件', parts: [],
            segments: ['Rotated Heading', 'Right aligned text', 'Center text', 'Scan', 'Overflow', 'Multi', 'Untranslated'].map((s, id) => ({id, source: s})),
            binary: {kind: 'pdf', bytes, pages: [pageData]},
        };
        const colorSampler = vi.fn(async ({blocks}: {blocks: readonly unknown[]}) =>
            blocks.slice(0, 1).map(() => ({background: [248, 246, 240] as const, foreground: [20, 30, 40] as const})));

        const result = await createDocumentDownload(
            document,
            ['粗体旋转标题', '右对齐译文', '居中译文', 'WW', '这是一段非常长必定会溢出的中文译文完整尾部。'.repeat(6), '第一行\n\n第三行', ''],
            'bilingual',
            {pdfVectorLayout: true, pdfFontLoader: async () => fontBytes, pdfBlockColorSampler: colorSampler},
        );
        expect(colorSampler).toHaveBeenCalledOnce();
        const texts = await extractText(result.data as Uint8Array);
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain('粗体旋转标题');
        expect(texts[0]).toContain('右对齐译文');
        expect(texts[0]).toContain('居中译文');
        expect(texts[0]).not.toContain('译文续页');
    });

    it('falls back cleanly per-page on missing glyphs, offline font, color sampler failure, no-overlay pages, and unstrippable streams', async () => {
        const source = await PDFDocument.create();
        const helv = await source.embedFont(StandardFonts.Helvetica);
        source.addPage([400, 600]).drawText('Protected only', {x: 40, y: 500, size: 12, font: helv});
        source.addPage([400, 600]).drawText('Emoji page', {x: 40, y: 500, size: 12, font: helv});
        const inlinePage = source.addPage([400, 600]);
        inlinePage.node.set(PDFName.of('Contents'), source.context.register(
            source.context.flateStream('BI /W 1 /H 1 /CS /G /BPC 8 /F /Fl ID \x00 EI', {}),
        ));
        const bytes = await source.save();

        const docPages: PdfDocumentPage[] = [
            {pageNumber: 1, width: 400, height: 600, segmentIndexes: [0], blocks: [
                {segmentIndex: 0, x: 40, y: 80, width: 120, height: 20, preserveSource: true, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            ]},
            {pageNumber: 2, width: 400, height: 600, segmentIndexes: [1], blocks: [
                {segmentIndex: 1, x: 40, y: 80, width: 120, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            ]},
            {pageNumber: 3, width: 400, height: 600, segmentIndexes: [2], blocks: [
                {segmentIndex: 2, x: 40, y: 80, width: 120, height: 20, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            ]},
        ];
        const doc: ParsedDocument = {
            fileName: 'fallback.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [
                {id: 0, source: 'Protected only'},
                {id: 1, source: 'Emoji page'},
                {id: 2, source: 'Inline image page'},
            ],
            binary: {kind: 'pdf', bytes, pages: docPages},
        };
        const rasterizer = vi.fn(async () => ({data: onePixelPng, format: 'png' as const, textItems: []}));

        // Page 1: no overlays -> pure vector copy (both translated & bilingual); Page 2: emoji -> fallback; Page 3: inline BI -> fallback
        const noOverlayTranslated = await createDocumentDownload(
            {...doc, binary: {kind: 'pdf', bytes, pages: [docPages[0]]}},
            ['保留译文'],
            'translated',
            {pdfVectorLayout: true, pdfFontLoader: async () => fontBytes},
        );
        expect((await PDFDocument.load(noOverlayTranslated.data as Uint8Array)).getPageCount()).toBe(1);

        // Blank source page with no overlays (originalSource === undefined)
        const blankSource = await PDFDocument.create();
        blankSource.addPage([400, 600]);
        const blankNoOverlay = await createDocumentDownload(
            {...doc, binary: {kind: 'pdf', bytes: await blankSource.save(), pages: [docPages[0]]}},
            ['保留译文'],
            'translated',
            {pdfVectorLayout: true, pdfFontLoader: async () => fontBytes},
        );
        expect((await PDFDocument.load(blankNoOverlay.data as Uint8Array)).getPageCount()).toBe(1);

        // Readable mode with rotated page (pageData.rotation set)
        const rotReadableDoc: ParsedDocument = {
            ...doc,
            binary: {
                kind: 'pdf',
                bytes,
                pages: [{
                    ...docPages[1],
                    rotation: 90,
                    width: 600,
                    height: 400,
                    preservedRegions: [{id: 'r', kind: 'figure', x: 20, y: 20, width: 80, height: 60}],
                }],
            },
        };
        const rotReadable = await createDocumentDownload(rotReadableDoc, ['', '旋转重排中文', ''], 'translated', {
            pdfVectorLayout: true,
            pdfPresentation: 'readable',
            pdfFontLoader: async () => fontBytes,
            pdfReadingRenderer: async function* () {},
        });
        expect((await extractText(rotReadable.data as Uint8Array))[0]).toContain('旋转重排中文');

        const mixed = await createDocumentDownload(doc, ['保留译文', '含表情🦄', '内联图译文'], 'bilingual', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfPageRasterizer: rasterizer,
        });
        expect(rasterizer).toHaveBeenCalledTimes(2);
        expect((await PDFDocument.load(mixed.data as Uint8Array)).getPageCount()).toBe(3);

        // No rasterizer provided when vector layout fails -> explicit error
        await expect(createDocumentDownload(doc, ['保留译文', '含表情🦄', '内联图译文'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
        })).rejects.toThrow('光栅回退渲染器');

        // Color sampler error is swallowed gracefully (uses default colors)
        const failingSampler = vi.fn(async () => {throw new Error('sampler unavailable');});
        const p2Only: ParsedDocument = {
            ...doc,
            binary: {kind: 'pdf', bytes, pages: [{...docPages[1], blocks: [{...docPages[1].blocks[0], y: 300}]}]},
        };
        const withFailedSampler = await createDocumentDownload(p2Only, ['', '正常中文译文', ''], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfBlockColorSampler: failingSampler,
        });
        expect(failingSampler).toHaveBeenCalledOnce();
        expect((await extractText(withFailedSampler.data as Uint8Array))[0]).toContain('正常中文译文');

        // Readable mode falls back to pdfReadingRenderer when vector region crop fails on inline BI page
        const p3WithRegion: ParsedDocument = {
            ...doc,
            binary: {
                kind: 'pdf',
                bytes,
                pages: [{
                    ...docPages[2],
                    preservedRegions: [{id: 'fig', kind: 'figure', x: 20, y: 20, width: 100, height: 100}],
                }],
            },
        };
        const fallbackRenderer = vi.fn(async function* () {
            yield {width: 612, height: 792, items: [{kind: 'text' as const, entryId: 'e', segmentIndex: 2, text: '回退重排译文', x: 42, y: 42, width: 200, font: {size: 12, weight: 400 as const, lineHeight: 18}}]};
        });
        const readableFallback = await createDocumentDownload(p3WithRegion, ['', '', '回退重排译文'], 'translated', {
            pdfVectorLayout: true,
            pdfPresentation: 'readable',
            pdfFontLoader: async () => fontBytes,
            pdfReadingRenderer: fallbackRenderer,
        });
        expect(fallbackRenderer).toHaveBeenCalledOnce();
        expect((await extractText(readableFallback.data as Uint8Array))[0]).toContain('回退重排译文');
    });

    it('evicts font width cache cleanly beyond 4096 distinct tokens while preserving bit-identical widths', async () => {
        const pdf = await PDFDocument.create();
        const embedded = await embedPdfReadingFont(pdf, fontBytes);
        for (let index = 0; index < 4105; index += 1) {
            const token = `t${index}`;
            expect(embedded.measureText(token, 12)).toBe(embedded.font.widthOfTextAtSize(token, 12));
        }
        // 缓存命中与淘汰重算均保持逐位一致
        expect(embedded.measureText('t4100', 14)).toBe(embedded.font.widthOfTextAtSize('t4100', 14));
        expect(embedded.measureText('t0', 14)).toBe(embedded.font.widthOfTextAtSize('t0', 14));
        // 单字符快路径淘汰与组合字符常规缓存路径均保持精确
        for (let code = 0x4e00; code < 0x4e00 + 4105; code += 1) {
            const ch = String.fromCodePoint(code);
            if (embedded.isTextSupported(ch)) embedded.measureText(`${ch}A`, 12);
        }
        expect(embedded.ascentAtSize(12)).toBeGreaterThan(9);
        expect(embedded.ascentAtSize(12)).toBeLessThan(12);
        expect(embedded.descentAtSize(12)).toBeGreaterThan(2);
    });
});

function countOrphanIndirectObjects(pdf: PDFDocument): number {
    const visited = new Set<string>();
    const walk = (obj: unknown): void => {
        if (!obj) return;
        if (obj instanceof PDFRef) {
            const key = obj.toString();
            if (visited.has(key)) return;
            visited.add(key);
            walk(pdf.context.lookup(obj));
            return;
        }
        if (obj instanceof PDFDict) {
            for (const [, value] of obj.entries()) walk(value);
            return;
        }
        if (obj instanceof PDFArray) {
            for (let idx = 0; idx < obj.size(); idx += 1) walk(obj.get(idx));
            return;
        }
        if (obj instanceof PDFStream) {
            walk(obj.dict);
        }
    };
    walk(pdf.context.trailerInfo.Root);
    walk(pdf.context.trailerInfo.Info);
    let orphans = 0;
    for (const [ref] of pdf.context.enumerateIndirectObjects()) {
        if (!visited.has(ref.toString())) orphans += 1;
    }
    return orphans;
}

describe('Phase 2 Wave 1 PDF export hardening: zero-orphan, resource pruner, Tr/cs/BI/split, presets, micro-patch & strategies', () => {
    const toPage = [1, 0, 0, -1, 0, 800] as const;
    const baseMetrics = new Map<string, PdfContentFontMetrics>([
        ['F1', {twoByte: false, defaultWidth: 500, widths: new Map([[65, 600], [66, 600], [32, 250]])}],
        ['F2', {twoByte: true, defaultWidth: 1000, widths: new Map([[0x0041, 800], [0x0042, 800]])}],
        ['F3', {twoByte: false, defaultWidth: 10, unitScale: 0.05}],
    ]);

    it('handles 3 Tr invisible OCR, 4..7 Tr clip-path abort, compact token fusion safety, /Separation color, BI skip, CRLF, and straddling splits', () => {
        // 1. 3 Tr 不可见 OCR 文字：从流中剔除幽灵文字，但绝不加入 strippedBlockIndexes / blockColors，确保扫描页仍遮罩原像素
        const ocr3Tr = 'BT /F1 12 Tf 3 Tr 50 740 Td (InvisibleOCR) Tj 0 Tr ET';
        const ocrRes = stripPdfContentText(encodeAscii(ocr3Tr), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 160, height: 30, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(ocrRes.ok).toBe(true);
        expect(ocrRes.strippedCount).toBe(1);
        expect(ocrRes.strippedBlockIndexes.size).toBe(0);
        expect(ocrRes.blockColors.size).toBe(0);
        expect(decodeAscii(ocrRes.bytes)).not.toContain('InvisibleOCR');

        // 2. 7 Tr 裁切文字：命中擦除区域时安全回退（ok: false），未命中时保留
        expect(stripPdfContentText(encodeAscii('BT /F1 12 Tf 7 Tr 50 740 Td (ClipText) Tj ET'), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 160, height: 30, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        }).ok).toBe(false);
        expect(stripPdfContentText(encodeAscii('BT /F1 12 Tf 7 Tr 50 740 Td (AA BB) Tj ET'), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 20, height: 30, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        }).ok).toBe(false);
        expect(stripPdfContentText(encodeAscii('BT /F1 12 Tf 7 Tr 50 740 Td [(ClipText)] TJ ET'), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 40, width: 160, height: 30, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        }).ok).toBe(false);

        // 3. 紧凑无空格内容流防粘连：[(Keep)50(Erase)-20(Keep2)]TJ 与 Tm(Erase)' 以及删除夹在两词之间
        const compact = 'BT /F1 12 Tf 1 0 0 1 50 740 Tm(Erase)\' 1 0 0 1 50 720 Tm [(Keep)50(Erase)-20(Keep2)]TJ ET';
        const compactRes = stripPdfContentText(encodeAscii(compact), {
            mode: 'erase-inside',
            targetRects: [
                {x: 40, y: 45, width: 120, height: 35, blockIndex: 0},
                {x: 72, y: 70, width: 45, height: 22, blockIndex: 1},
            ],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(compactRes.ok).toBe(true);
        const compactStr = decodeAscii(compactRes.bytes);
        expect(compactStr).not.toContain('TmT*');
        expect(compactStr).not.toMatch(/50-\d+-20/);
        expect(tokenizePdfContentStream(compactRes.bytes)).not.toBeNull();

        // 删除操作符位于两个非分隔符词之间时自动补空格
        const adjacentDelete = 'BT /F1 12 Tf 50 740 Td (Hi)Tj 1 0 0 1 50 700 Tm ET';
        const adjRes = stripPdfContentText(encodeAscii(adjacentDelete), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 45, width: 80, height: 25, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(adjRes.ok).toBe(true);
        expect(tokenizePdfContentStream(adjRes.bytes)).not.toBeNull();

        // 4. /Separation /Black 1 sc 与 Pattern scn 不产出白字 [1,1,1]；/DeviceRGB /ICCSpace 正常取色
        const sepStream = [
            '/SepBlack cs 1 sc BT /F1 12 Tf 50 740 Td (SpotBlack) Tj ET',
            '/DeviceRGB cs 0.2 0.4 0.6 sc BT /F1 12 Tf 50 700 Td (DevRgb) Tj ET',
            '/MyIcc cs 0.5 sc BT /F1 12 Tf 50 660 Td (IccGray) Tj ET',
            '/Pattern cs /P1 scn BT /F1 12 Tf 50 620 Td (PatText) Tj ET',
            '/DeviceRGB cs 0.1 0.2 sc BT /F1 12 Tf 50 580 Td (BadArity) Tj ET',
        ].join('\n');
        const sepRes = stripPdfContentText(encodeAscii(sepStream), {
            mode: 'erase-inside',
            targetRects: [
                {x: 40, y: 45, width: 120, height: 25, blockIndex: 0},
                {x: 40, y: 85, width: 120, height: 25, blockIndex: 1},
                {x: 40, y: 125, width: 120, height: 25, blockIndex: 2},
                {x: 40, y: 165, width: 120, height: 25, blockIndex: 3},
                {x: 40, y: 205, width: 120, height: 25, blockIndex: 4},
            ],
            colorSpaceKinds: new Map([['SepBlack', 'other'], ['MyIcc', 'gray']]),
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(sepRes.ok).toBe(true);
        expect(sepRes.blockColors.has(0)).toBe(false);
        expect(sepRes.blockColors.get(1)).toEqual([0.2, 0.4, 0.6]);
        expect(sepRes.blockColors.get(2)).toEqual([0.5, 0.5, 0.5]);
        expect(sepRes.blockColors.has(3)).toBe(false);
        expect(sepRes.blockColors.has(4)).toBe(false);

        // 5. 确定性内联图像跳过（无压缩 Gray/RGB/CMYK/ImageMask、AHx、A85、单元素数组滤镜）vs 压缩/损坏内联图像回退
        const inlineOk = [
            'BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI',
            'BI /Width 1 /Height 1 /ColorSpace /RGB /BitsPerComponent 8 ID \x00\x01\x02 EI',
            'BI /W 1 /H 1 /CS /CMYK /BPC 8 ID \x00\x01\x02\x03 EI',
            'BI /W 1 /H 1 /IM true ID\r\n\x00 EI',
            'BI /W 1 /H 1 /CS /G /F /AHx ID 00> EI',
            'BI /W 1 /H 1 /CS /G /F [/A85] ID !!~> EI',
            'BT /F3 12 Tf 50 740 Td (A\r\nB\rC) Tj ET',
        ].join('\n');
        const inlineRes = stripPdfContentText(encodeAscii(inlineOk), {
            mode: 'erase-inside',
            targetRects: [{x: 40, y: 45, width: 120, height: 30, blockIndex: 0}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(inlineRes.ok).toBe(true);
        expect(inlineRes.strippedCount).toBe(1);

        for (const badBi of [
            'BI /W 1 /H 1 /CS /G /F /Fl ID \x00 EI',
            'BI /W 1 /H 1 /CS /G /F [/Fl /AHx] ID \x00 EI',
            'BI /W 1 /H 1 /CS /Unknown ID \x00 EI',
            'BI /W 1 /H 1 /CS /G /BPC 3 ID \x00 EI',
            'BI /W 0 /H 1 /CS /G ID EI',
            'BI /W 1 /H 1 /CS /G ID',
            'BI /W 1 /H 1 /CS /G ID \x00\x01\x02',
            'BI /W 1 /H 1 /CS /G /F /AHx ID 00',
            'BI /W 1 /H 1 /CS /G /F /A85 ID !!',
            'BI 123 ID \x00 EI',
            'BI /W (bad',
            'BI /W',
            'BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 XX',
        ]) {
            expect(tokenizePdfContentStream(encodeAscii(badBi))).toBeNull();
        }

        // 6. 跨界长串字符级拆分（Tj、'、"、TJ 与 2-byte CIDFont，以及全删/全留分支）
        const straddleStream = [
            'BT /F1 12 Tf 14 TL 50 740 Td (AAAAA BBBBB) Tj',
            '50 710 Td (AAAAA BBBBB) \'',
            '0 0 (AAAAA BBBBB) "',
            '50 670 Td [(AAAAA BBBBB)] TJ',
            '/F2 12 Tf 50 640 Td <0041004100420042> Tj',
            '/F1 12 Tf 50 610 Td (AAAAA BBBBB) Tj ET',
        ].join('\n');
        const straddleRes = stripPdfContentText(encodeAscii(straddleStream), {
            mode: 'erase-inside',
            targetRects: [
                {x: 45, y: 45, width: 38, height: 170, blockIndex: 0},
                {x: 45, y: 178, width: 30, height: 22},
            ],
            preservedRects: [{x: 84, y: 45, width: 100, height: 180}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(straddleRes.ok).toBe(true);
        expect(straddleRes.strippedCount).toBeGreaterThanOrEqual(5);
        expect(tokenizePdfContentStream(straddleRes.bytes)).not.toBeNull();

        // 覆盖资源引用收集（q/Q 字体栈、Do 继承字体、gs/cs/scn/sh/BDC 与非法操作数/空字体）及死 Tf 清理
        const refStatements = tokenizePdfContentStream(encodeAscii(
            '123 Tf (noFont) Tj 123 Do 123 gs 123 cs 1 scn 123 sh /Tag << >> BDC q /FDead 12 Tf /FKeep 12 Tf (hi) Tj /GS1 gs /CS1 cs /DeviceRGB cs /Pattern cs /P1 scn /Sh1 sh /Tag /Prop1 BDC /Fm1 Do Q Q',
        ))!;
        const refs = collectPdfContentResourceRefs(refStatements);
        expect(refs.fonts).toEqual(new Set(['FKeep']));
        expect(refs.xObjects).toEqual(new Set(['Fm1']));
        expect(refs.extGStates).toEqual(new Set(['GS1']));
        expect(refs.colorSpaces).toEqual(new Set(['CS1']));
        expect(refs.patterns).toEqual(new Set(['P1']));
        expect(refs.shadings).toEqual(new Set(['Sh1']));
        expect(refs.properties).toEqual(new Set(['Prop1']));
        const cleaned = decodeAscii(stripUnusedFontOperators(encodeAscii('/FDead 12 Tf /FKeep 12 Tf (hi) Tj'), tokenizePdfContentStream(encodeAscii('/FDead 12 Tf /FKeep 12 Tf (hi) Tj'))!, refs.fonts));
        expect(cleaned).not.toContain('FDead');
        expect(cleaned).toContain('FKeep');
    });

    it('guarantees zero orphan indirect objects and prunes dead source fonts across translated, bilingual, readable, and fallback exports', async () => {
        const parsed = await parseBinaryDocument('sample.pdf', sampleBytes);
        const translations = parsed.segments.map((segment, index) => `【译${index + 1}】${segment.source.slice(0, 12)} 矢量中文`);

        for (const [mode, extra] of [
            ['translated', {}],
            ['bilingual', {}],
            ['translated', {pdfPresentation: 'readable' as const, pdfReadingRenderer: async function* () {throw new Error('unused');}}],
            ['translated', {pdfPageRange: {start: 1, end: 1}}],
        ] as const) {
            const out = await createDocumentDownload(parsed, translations, mode, {
                pdfVectorLayout: true,
                pdfFontLoader: async () => fontBytes,
                ...extra,
            });
            const loaded = await PDFDocument.load(out.data as Uint8Array);
            expect(countOrphanIndirectObjects(loaded)).toBe(0);
            if ('pdfPageRange' in extra) expect(loaded.getPageCount()).toBe(1);
        }

        // 构建含可剔除源字体 + 嵌套无 /Resources 表单 + /Group + Type3/Standard14/ColorSpace 的 PDF，验证死字体被裁剪且零孤儿
        const src = await PDFDocument.create();
        const times = await src.embedFont(StandardFonts.TimesRoman);
        const courier = await src.embedFont(StandardFonts.Courier);
        const p = src.addPage([400, 600]);
        p.drawText('EraseTimes', {x: 40, y: 520, size: 12, font: times});
        p.drawText('KeepCourier', {x: 40, y: 300, size: 12, font: courier});
        const iccStream = src.context.register(src.context.flateStream(new Uint8Array([0]), {N: 3}));
        const icc1 = src.context.register(src.context.flateStream(new Uint8Array([0]), {N: 1}));
        const icc2 = src.context.register(src.context.flateStream(new Uint8Array([0]), {N: 2}));
        const icc4 = src.context.register(src.context.flateStream(new Uint8Array([0]), {N: 4}));
        const resDict = p.node.Resources()!;
        resDict.set(PDFName.of('ColorSpace'), src.context.obj({
            CSGray: PDFName.of('DeviceGray'),
            CSRgb: PDFName.of('DeviceRGB'),
            CSCmyk: PDFName.of('DeviceCMYK'),
            CSOther: PDFName.of('Pattern'),
            CSBad: PDFNumber.of(0),
            CSCalGray: [PDFName.of('CalGray'), {}],
            CSCalRgb: [PDFName.of('CalRGB'), {}],
            CSDevCmyk: [PDFName.of('DeviceCMYK')],
            CSIcc1: [PDFName.of('ICCBased'), icc1],
            CSIcc2: [PDFName.of('ICCBased'), icc2],
            CSIcc3: [PDFName.of('ICCBased'), iccStream],
            CSIcc4: [PDFName.of('ICCBased'), icc4],
            CSSep: [PDFName.of('Separation'), PDFName.of('Black'), PDFName.of('DeviceGray'), {}],
        }));
        const fontDict = resDict.lookup(PDFName.of('Font'), PDFDict);
        fontDict.set(PDFName.of('FT3'), src.context.register(src.context.obj({
            Type: 'Font', Subtype: 'Type3', FontMatrix: [0.01, 0, 0, 0.01, 0, 0], FirstChar: 65, LastChar: 65, Widths: [50],
        })));
        // 无独立 /Resources 的 Form XObject（继承父页资源）+ 页面 /Group 透明组
        const inheritedFormRef = src.context.register(src.context.flateStream(
            'BT /FT3 12 Tf 40 520 Td (A) Tj ET',
            {Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 600]},
        ));
        resDict.set(PDFName.of('XObject'), src.context.obj({FmInherit: inheritedFormRef}));
        p.node.set(PDFName.of('Group'), src.context.obj({Type: 'Group', S: 'Transparency', CS: 'DeviceRGB'}));
        // /Contents 数组包含合法流 + null 槽，验证 lookupMaybe 不抛异常
        const origContents = p.node.Contents()!;
        const firstRef = origContents instanceof PDFArray ? origContents.get(0) : origContents;
        const extraStream = src.context.register(src.context.flateStream('/FmInherit Do', {}));
        p.node.set(PDFName.of('Contents'), src.context.obj([firstRef, PDFRef.of(999999), extraStream]));
        const reloadedSrc = await PDFDocument.load(await src.save());
        const dst = await PDFDocument.create();
        const embedder = createPdfSourceEmbedder(reloadedSrc, dst);
        const prepared = embedder.prepareStrippedPage(1, {}, [{x: 35, y: 60, width: 140, height: 30, blockIndex: 0}], []);
        expect(prepared?.ok).toBe(true);
        const committed = embedder.commitStrippedPage(prepared!);
        expect(committed.ok).toBe(true);
        // 死字体 Times 应已被裁剪出 Form XObject /Resources/Font，仅保留存活字体 Courier
        const formStream = dst.context.lookup(committed.ref!, PDFStream);
        const prunedFonts = formStream.dict.lookupMaybe(PDFName.of('Resources'), PDFDict)?.lookupMaybe(PDFName.of('Font'), PDFDict);
        expect(prunedFonts?.entries().length ?? 0).toBeLessThan(fontDict.entries().length);
        // 未通过 commit 时返回 ok: false
        expect(embedder.commitStrippedPage({ok: false, pageNumber: 1, box: {left: 0, bottom: 0, right: 1, top: 1}}).ok).toBe(false);
        expect(embedder.commitCroppedRegion({ok: false, pageNumber: 1, width: 0, height: 0}).ok).toBe(false);

        // 直接测试 prunePdfResourcesForStream 边界（无资源、损坏流回退、缺失子字典）
        const copier = PDFObjectCopier.for(reloadedSrc.context, dst.context);
        expect(prunePdfResourcesForStream(reloadedSrc, dst, copier, undefined, encodeAscii('BT ET')).resources.entries()).toHaveLength(0);
        const badPrune = prunePdfResourcesForStream(reloadedSrc, dst, copier, reloadedSrc.getPage(0).node.Resources()!, encodeAscii('(unterminated'));
        expect(badPrune.resources.entries().length).toBeGreaterThan(0);
        const missingSub = prunePdfResourcesForStream(reloadedSrc, dst, copier, reloadedSrc.context.obj({}), encodeAscii('/MissingGs gs'));
        expect(missingSub.resources.entries()).toHaveLength(0);
        const unmatchedSub = prunePdfResourcesForStream(reloadedSrc, dst, copier, reloadedSrc.context.obj({ExtGState: {GSOther: {}}}), encodeAscii('/MissingGs gs'));
        expect(unmatchedSub.resources.entries()).toHaveLength(0);
    });

    it('keeps 99% vector via per-block micro-patch, supports scanned background repairer, fallback fonts, regionCrops, presets & singleton overflow AP', async () => {
        const source = await PDFDocument.create();
        const helv = await source.embedFont(StandardFonts.Helvetica);
        const p1 = source.addPage([420, 600]);
        p1.drawText('Normal vector block', {x: 40, y: 520, size: 12, font: helv});
        p1.drawText('Emoji block', {x: 40, y: 470, size: 12, font: helv});
        const p2 = source.addPage([420, 600]);
        p2.drawImage(await source.embedPng(onePixelPng), {x: 0, y: 0, width: 420, height: 600});
        const bytes = await source.save();

        const pages: PdfDocumentPage[] = [
            {
                pageNumber: 1, width: 420, height: 600, segmentIndexes: [0, 1],
                blocks: [
                    {segmentIndex: 0, x: 40, y: 65, width: 160, height: 22, kind: 'text', fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                    {segmentIndex: 1, x: 40, y: 115, width: 160, height: 22, kind: 'text', fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                ],
            },
            {
                pageNumber: 2, width: 420, height: 600, scanned: true, segmentIndexes: [2],
                blocks: [
                    {segmentIndex: 2, x: 40, y: 80, width: 180, height: 24, kind: 'text', fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                ],
            },
        ];
        const doc: ParsedDocument = {
            fileName: 'hybrid-micro.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [
                {id: 0, source: 'Normal vector block'},
                {id: 1, source: 'Emoji block'},
                {id: 2, source: 'Scanned OCR block'},
            ],
            binary: {kind: 'pdf', bytes, pages},
        };

        const blockRasterizer = vi.fn(async () => ({
            data: onePixelPng,
            format: 'png' as const,
            overflow: true,
            textItems: [{segmentIndex: 1, text: '含表情🚀微图块', x: 0, y: 0, width: 100, fontSize: 12}],
        }));
        const backgroundRepairer = vi.fn(async () => [{
            x: 38, y: 78, width: 184, height: 28, data: onePixelPng, format: 'png' as const, foreground: [15, 25, 35] as const,
        }]);
        const fullRaster = vi.fn(async () => ({data: onePixelPng, format: 'png' as const, textItems: []}));

        const out = await createDocumentDownload(doc, ['纯矢量中文段落', '含表情🚀微图块', '扫描页背景修复译文'], 'translated', {
            pdfVectorLayout: true,
            pdfQualityPreset: 'compact',
            pdfFontLoader: async () => fontBytes,
            pdfFallbackFontLoaders: [async () => {throw new Error('optional fallback offline');}, async () => fontBytes],
            pdfBlockRasterizer: blockRasterizer,
            pdfBackgroundRepairer: backgroundRepairer,
            pdfPageRasterizer: fullRaster,
            pdfReadingRasterizer: async function* () {
                yield {bytes: onePixelPng, format: 'png', width: 612, height: 792, textItems: [{segmentIndex: 1, text: '含表情🚀微图块', x: 42, y: 42, width: 120, fontSize: 12}]};
            },
        });
        expect(fullRaster).not.toHaveBeenCalled();
        expect(blockRasterizer).toHaveBeenCalledOnce();
        expect(backgroundRepairer).toHaveBeenCalledOnce();
        const loaded = await PDFDocument.load(out.data as Uint8Array);
        expect(countOrphanIndirectObjects(loaded)).toBe(0);
        const extracted = await extractText(out.data as Uint8Array);
        expect(extracted[0]).toContain('纯矢量中文段落');
        expect(extracted[0]).toContain('含表情🚀微图块');
        expect(extracted.join(' ')).toContain('扫描页背景修复译文');

        // blockRasterizer 失败时零孤儿回退到整页光栅；backgroundRepairer 失败时回退到 colorSampler
        const failingBlockRaster = vi.fn(async () => {throw new Error('patch failed');});
        const failingRepairer = vi.fn(async () => {throw new Error('repair failed');});
        const fbOut = await createDocumentDownload(doc, ['纯矢量中文段落', '含表情🚀微图块', '扫描页译文'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfBlockRasterizer: failingBlockRaster,
            pdfBackgroundRepairer: failingRepairer,
            pdfPageRasterizer: fullRaster,
        });
        expect(fullRaster).toHaveBeenCalledOnce();
        expect(countOrphanIndirectObjects(await PDFDocument.load(fbOut.data as Uint8Array))).toBe(0);

        // 验证 regionCrops 渲染路径、预设预算、页码范围筛选与空策略表报错
        const regionCropOut = await createDocumentDownload(
            {...doc, binary: {kind: 'pdf', bytes, pages: [{...pages[0], preservedRegions: [{id: 'r1', kind: 'figure', x: 20, y: 20, width: 60, height: 40}]}]}},
            ['纯矢量中文段落', '无表情译文', ''],
            'translated',
            {
                pdfVectorLayout: false,
                pdfPresentation: 'readable',
                pdfQualityPreset: 'compact',
                pdfFontLoader: async () => fontBytes,
                pdfReadingRenderer: async function* () {
                    yield {
                        width: 612,
                        height: 792,
                        items: [{kind: 'text' as const, entryId: 't', segmentIndex: 0, text: '紧凑裁剪重排', x: 42, y: 42, width: 200, font: {size: 12, weight: 400 as const, lineHeight: 18}}],
                        regionCrops: [{bytes: onePixelPng, format: 'png' as const, x: 42, y: 80, width: 60, height: 40}],
                    } as any;
                },
            },
        );
        expect((await extractText(regionCropOut.data as Uint8Array))[0]).toContain('紧凑裁剪重排');

        expect(resolvePdfExportRasterBudget('compact').jpegQuality).toBeLessThan(resolvePdfExportRasterBudget('high-fidelity').jpegQuality);
        expect(resolvePdfExportRasterBudget('unknown' as any)).toEqual(resolvePdfExportRasterBudget('balanced'));
        expect(filterPdfPagesByRange([{pageNumber: 1}, {pageNumber: 2}, {pageNumber: 3}], {start: 3, end: 2}).map(x => x.pageNumber)).toEqual([2, 3]);
        expect(filterPdfPagesByRange([{pageNumber: 1}], {start: 9, end: 10}).map(x => x.pageNumber)).toEqual([1]);

        const emptyRegistry = createPdfPageStrategyRegistry([]);
        await expect(renderPdf(doc, ['纯矢量中文段落', '', ''], 'translated', {pdfVectorLayout: true}, emptyRegistry.strategies))
            .rejects.toThrow('可用的 PDF 页面导出策略');
    });

    it('covers remaining edge branches across pdfContentStrip, pdfReadingFont fallback chain, pdfVectorEmbed, pdfVectorLayout, pdfExport & exportWorkflow', async () => {
        // 1. pdfContentStrip: BI EOF/bad token/dataBytes overflow/operand before BI/EI at EOF; applyByteEdits adjacent-delete & pad; straddle all-strip/all-keep/2-byte/no-blockIndex
        expect(tokenizePdfContentStream(encodeAscii('BI'))).toBeNull();
        expect(tokenizePdfContentStream(encodeAscii('BI )'))).toBeNull();
        expect(tokenizePdfContentStream(encodeAscii('BI /W 10 /H 10 /CS /G ID \x00'))).toBeNull();
        expect(tokenizePdfContentStream(encodeAscii('0 BI /W 1 /H 1 /CS /G ID \x00 EI'))).not.toBeNull();
        expect(tokenizePdfContentStream(encodeAscii('BI /W 1 /H 1 /CS /G ID \x00 EI('))).toBeNull();
        // 删除夹在两非分隔符词之间触发空格防粘连，同时覆盖 2-byte 跨界保留、全删/全留及无 blockIndex 的 split
        const edgeRes = stripPdfContentText(encodeAscii([
            '123 cs /bad Tr',
            'BT /F1 12 Tf 14 TL',
            '1 0 0 1 50 740 Tm (AAAA)\' 0 0 (AAAA)"',
            '1 0 0 1 50 690 Tm [(AAAA)] TJ',
            '/F2 12 Tf 1 0 0 1 50 660 Tm <00410042> Tj',
            // 单字节宽 4*7.2=28.8；x=50..78.8，sx=50 在 rect 外，mx=64.4 在 rect 内，ex=78.8 在 rect 外 -> 跨界但所有字符中心均在外/均在内
            '/F1 12 Tf 1 0 0 1 50 630 Tm (AA) Tj',
            '/F1 12 Tf 1 0 0 1 50 600 Tm (AA) Tj',
            '20 Tc /F1 0 Tf 1 0 0 1 50 570 Tm (AA) Tj',
            'ET',
        ].join('\n')), {
            mode: 'erase-inside',
            targetRects: [
                // 命中 ' 与 " 的前半段（无 blockIndex）
                {x: 45, y: 55, width: 18, height: 35},
                // 命中 TJ 的前半段（无 blockIndex）
                {x: 45, y: 100, width: 15, height: 22},
                // 命中 2-byte <00410042> 前半段（0041 删，0042 保留 -> 命中 step===2 keptBytes）
                {x: 45, y: 128, width: 12, height: 22},
                // 宽 0.5 覆盖中点 x=57.2，但首尾字符中心 53.6 / 60.8 均在 [57.2-1.5, 57.7+1.5]=[55.7, 59.2] 外 -> 命中 anyStripped===false return keep!
                {x: 57.0, y: 158, width: 0.5, height: 22},
                // 覆盖首尾字符中心 53.6 / 60.8（width=9 -> [52.5, 61.5]）但 sx=50 在外 -> 命中 anyStripped && !anyKept!
                {x: 54.0, y: 188, width: 6.0, height: 22},
                // fontSize=0 + charSpace=20 跨界（x=50..90）命中 measureCodeAdvance fontSize===0 分支
                {x: 45, y: 220, width: 20, height: 22},
            ],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(edgeRes.ok).toBe(true);
        // 显式测试紧凑 TJ 数组内相邻数字防粘连（prev='0', next='1' 两侧补空格）
        const fusedTj = stripPdfContentText(encodeAscii('BT /F1 12 Tf 1 0 0 1 50 740 Tm [(Keep)50(Erase)10(Keep2)]TJ ET'), {
            mode: 'erase-inside',
            targetRects: [{x: 72, y: 45, width: 45, height: 25}],
            toPageMatrix: toPage,
            fontMetrics: baseMetrics,
        });
        expect(fusedTj.ok).toBe(true);
        expect(decodeAscii(fusedTj.bytes)).toMatch(/50 -\d+(?:\.\d+)? 10/);
        expect(tokenizePdfContentStream(fusedTj.bytes)).not.toBeNull();

        // 2. pdfReadingFont: 真实多字体回退链（Roboto 主字体 + 未缓存副本 NotoSansSC 回退字体）+ 非简单串缓存淘汰 + 缺字报错
        const fontPdf = await PDFDocument.create();
        const freshFallbackBytes = fontBytes.slice();
        const fbEmbedded = await embedPdfReadingFont(fontPdf, latinFontBytes, undefined, [freshFallbackBytes]);
        expect(fbEmbedded.isTextSupported('Hello 中文\n')).toBe(true);
        expect(fbEmbedded.isTextSupported('Hello 🦄')).toBe(false);
        expect(() => fbEmbedded.measureText('Hello 中文', 12)).toThrow('尚未准备');
        expect(() => fbEmbedded.measureText('🦄', 12)).toThrow('尚未准备');
        await fbEmbedded.prepareText('Hello 中文\n\t葛\u{E0100}');
        const page = fontPdf.addPage([400, 400]);
        fbEmbedded.drawText(page, 'Hello 中文 葛\u{E0100}', {x: 20, y: 300, size: 12, color: rgb(0, 0, 0)});
        expect(fbEmbedded.measureText('Hello 中文', 12)).toBeGreaterThan(20);
        // 触发非简单串 widthCaches 超 4096 淘汰分支
        for (let idx = 0; idx < 4100; idx += 1) fbEmbedded.measureText(`A\t${idx}`, 12);
        // 第二次嵌入同一 fallbackBytes 命中 fontMetadataCache
        const fbEmbedded2 = await embedPdfReadingFont(await PDFDocument.create(), latinFontBytes, undefined, [freshFallbackBytes]);
        expect(fbEmbedded2.isTextSupported('中文')).toBe(true);
        const savedMultiFont = await fontPdf.save();
        expect((await extractText(savedMultiFont))[0]).toContain('中文');

        // 3. pdfVectorEmbed: 无 /Resources 页面、strip 失败返回 ok:false（7 Tr 裁切）、嵌套表单裁剪
        const noResSrc = await PDFDocument.create();
        const noResPage = noResSrc.addPage([300, 400]);
        noResPage.node.delete(PDFName.of('Resources'));
        noResPage.node.set(PDFName.of('Contents'), noResSrc.context.register(
            noResSrc.context.flateStream('BT /F1 12 Tf 7 Tr 50 350 Td (Clip) Tj ET', {}),
        ));
        const noResLoaded = await PDFDocument.load(await noResSrc.save());
        const noResEmbedder = createPdfSourceEmbedder(noResLoaded, await PDFDocument.create());
        expect(noResEmbedder.prepareStrippedPage(1, {}, [{x: 40, y: 35, width: 100, height: 30}], [])?.ok).toBe(false);
        expect(noResEmbedder.prepareCroppedRegion(1, {}, {x: 200, y: 200, width: 50, height: 50}).ok).toBe(false);

        // 4. pdfVectorLayout & pdfExport & pdfExportStrategy:
        //    - 离线字体抛错触发回退（pdfVectorLayout:165-166）
        //    - 未剔除扫描块（classification: 'scanned'）+ colorSampler + multi-line blockRasterizer（无 overflow）
        //    - drawSelectableLayout 空有效项早退（pdfExport:254）
        //    - bilingual + readable 空白源页（pdfExportStrategy:114）
        const scanSrc = await PDFDocument.create();
        scanSrc.addPage([400, 600]).drawImage(await scanSrc.embedPng(onePixelPng), {x: 0, y: 0, width: 400, height: 600});
        scanSrc.addPage([400, 600]); // 空白第二页（无 Contents）
        const scanBytes = await scanSrc.save();
        const scanPage: PdfDocumentPage & {classification?: string} = {
            pageNumber: 1, width: 400, height: 600, classification: 'scanned', segmentIndexes: [0],
            blocks: [{segmentIndex: 0, x: 40, y: 80, width: 140, height: 40, fontSize: 12, lineHeight: 15, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
        };
        const scanDoc: ParsedDocument = {
            fileName: 'scan-cls.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [{id: 0, source: 'Scanned'}],
            binary: {kind: 'pdf', bytes: scanBytes, pages: [scanPage]},
        };
        // 离线字体 -> vectorLayout 返回 false -> 光栅回退（同时测 drawSelectableLayout 全空白项早退与 buildRasterInput 预设透传）
        const offlineRaster = vi.fn(async () => ({data: onePixelPng, format: 'png' as const, textItems: [{segmentIndex: 0, text: '   ', x: 0, y: 0, width: 10, fontSize: 10}]}));
        await createDocumentDownload(
            {...scanDoc, binary: {kind: 'pdf', bytes: scanBytes, pages: [{...scanPage, blocks: []}]}},
            ['有效译文'],
            'translated',
            {pdfVectorLayout: false, pdfQualityPreset: 'compact', pdfPageRasterizer: offlineRaster},
        );
        // 有块离线字体测试
        await createDocumentDownload(scanDoc, ['有效译文'], 'translated', {
            pdfVectorLayout: true, pdfQualityPreset: 'compact', pdfFontLoader: async () => {throw new Error('offline');}, pdfPageRasterizer: offlineRaster,
        });
        expect(offlineRaster).toHaveBeenCalled();

        // classification:'scanned' + colorSampler + multi-line blockRasterizer (with sampled bg/fg & overflow:false)
        const patchOk = vi.fn(async () => ({data: onePixelPng, format: 'png' as const, textItems: [{segmentIndex: 0, text: '🚀', x: 0, y: 0, width: 20, fontSize: 12}]}));
        const samplerOk = vi.fn(async () => [{background: [240, 240, 240] as const, foreground: [10, 20, 30] as const}]);
        const patchedScan = await createDocumentDownload(scanDoc, ['扫描多行🚀译文'], 'translated', {
            pdfVectorLayout: true,
            pdfQualityPreset: 'balanced',
            pdfFontLoader: async () => fontBytes,
            pdfBlockColorSampler: samplerOk,
            pdfBlockRasterizer: patchOk,
        });
        expect(patchOk).toHaveBeenCalledOnce();
        expect(samplerOk).toHaveBeenCalledOnce();
        expect(countOrphanIndirectObjects(await PDFDocument.load(patchedScan.data as Uint8Array))).toBe(0);

        // 覆盖 backgroundRepairer 返回空数组、返回无 foreground 补丁，以及无 colorSampler 时 blockRasterizer 回退 DEFAULT_FOREGROUND
        await createDocumentDownload(scanDoc, ['扫描多行🚀译文'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfBackgroundRepairer: async () => [],
            pdfBlockRasterizer: patchOk,
        });
        await createDocumentDownload(scanDoc, ['扫描多行译文'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfBackgroundRepairer: async () => [{x: 38, y: 78, width: 144, height: 44, data: onePixelPng, format: 'png'}],
        });

        // bilingual + readable 在无 Contents 的空白源页上不崩溃
        const blankReadableDoc: ParsedDocument = {
            fileName: 'blank-rd.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [{id: 0, source: 'Hello'}],
            binary: {kind: 'pdf', bytes: scanBytes, pages: [{pageNumber: 2, width: 400, height: 600, segmentIndexes: [0], blocks: []}]},
        };
        const blankRd = await createDocumentDownload(blankReadableDoc, ['你好'], 'bilingual', {
            pdfPresentation: 'readable',
            pdfReadingRasterizer: async function* () {
                yield {bytes: onePixelPng, format: 'png', width: 612, height: 792, textItems: [{segmentIndex: 0, text: '你好', x: 42, y: 42, width: 40, fontSize: 12}]};
            },
        });
        expect((await PDFDocument.load(blankRd.data as Uint8Array)).getPageCount()).toBe(2);

        // 5. exportWorkflow batch 遵循 presentation 与 extra options
        const {createDocumentExportWorkflow} = await import('@/src/features/document-translation/services/exportWorkflow');
        const createdCalls: Array<Record<string, unknown>> = [];
        const workflow = createDocumentExportWorkflow({
            createDownload: vi.fn(async (_doc, _tr, _mode, opts) => {
                createdCalls.push((opts ?? {}) as Record<string, unknown>);
                return {data: new Uint8Array([1]), fileName: 'out.pdf', mimeType: 'application/pdf'};
            }),
            createArchive: async () => ({file: vi.fn()} as any),
            generateArchive: async () => new Uint8Array([1]),
            isActiveTask: () => true,
            containsTask: () => true,
            createUrl: () => 'blob:mock',
            revokeUrl: vi.fn(),
            triggerDownload: vi.fn(),
            onState: vi.fn(),
            onStart: vi.fn(),
            onProgress: vi.fn(),
            onComplete: vi.fn(),
            onError: vi.fn(),
            onNoticeExpired: vi.fn(),
        });
        const task = {
            id: 1, name: 'a.pdf', document: scanDoc, translations: ['译'], confirmedTranslationIds: [], pdfFigureImages: {},
            fingerprint: 'f', state: 'ready' as const, revision: 1, downloaded: 0, error: '', batchTranslation: true, bypassCache: false,
        };
        await workflow.batch([task], 'translated');
        await workflow.batch([task], 'translated', 'readable', {pdfQualityPreset: 'compact'});
        expect(createdCalls[0]).toMatchObject({pdfPresentation: 'layout'});
        expect(createdCalls[1]).toMatchObject({pdfPresentation: 'readable', pdfQualityPreset: 'compact'});
        workflow.dispose();
    });

    it('guarantees zero orphan objects on all-fallback failed strip/micro-patch (Defect #3) and resilient vector-readable missing-glyph handling (Defect #4)', async () => {
        const source = await PDFDocument.create();
        const helv = await source.embedFont(StandardFonts.Helvetica);

        // Page 1: 含 7 Tr 裁切文字（支持块但 strip 必然失败，回退光栅不得留下 5 个字体孤儿）
        const clipPage = source.addPage([400, 600]);
        clipPage.node.set(PDFName.of('Contents'), source.context.register(
            source.context.flateStream('BT /F1 12 Tf 7 Tr 40 520 Td (ClippedSource) Tj ET', {}),
        ));
        clipPage.node.set(PDFName.of('Resources'), source.context.obj({
            Font: {F1: {Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica'}},
        }));

        // Page 2: 含正常矢量块 + 缺字表情块（blockRasterizer 失败时整个文档均为光栅回退，零孤儿）
        const mixPage = source.addPage([400, 600]);
        mixPage.drawText('Supported paragraph', {x: 40, y: 520, size: 12, font: helv});
        mixPage.drawText('Emoji Hangul block', {x: 40, y: 460, size: 12, font: helv});

        // Page 3: 超高区域分页（高 900pt），顶部含 7 Tr 裁切文字：上半通过、下半触发 strip 失败回退且零孤儿
        const tallClipPage = source.addPage([400, 1000]);
        tallClipPage.node.set(PDFName.of('Contents'), source.context.register(
            source.context.flateStream('BT /F1 12 Tf 7 Tr 40 920 Td (TopClip) Tj 0 Tr 40 200 Td (BottomText) Tj ET', {}),
        ));
        tallClipPage.node.set(PDFName.of('Resources'), source.context.obj({
            Font: {F1: {Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica'}},
        }));
        // Page 4: 超高区域底部含 7 Tr（上半直接失败）+ Page 5: 干净超高矢量区域（完整条带分页成功）
        const tallBottomClipPage = source.addPage([400, 1000]);
        tallBottomClipPage.node.set(PDFName.of('Contents'), source.context.register(
            source.context.flateStream('BT /F1 12 Tf 0 Tr 40 920 Td (TopText) Tj 7 Tr 40 200 Td (BottomClip) Tj ET', {}),
        ));
        tallBottomClipPage.node.set(PDFName.of('Resources'), source.context.obj({
            Font: {F1: {Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica'}},
        }));
        const tallCleanPage = source.addPage([400, 1000]);
        tallCleanPage.drawText('Tall clean top', {x: 40, y: 920, size: 12, font: helv});
        tallCleanPage.drawText('Tall clean bottom', {x: 40, y: 200, size: 12, font: helv});
        const bytes = await source.save();

        const clipDocPage: PdfDocumentPage = {
            pageNumber: 1, width: 400, height: 600, segmentIndexes: [0],
            blocks: [{segmentIndex: 0, x: 35, y: 60, width: 160, height: 28, fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
        };
        const mixDocPage: PdfDocumentPage = {
            pageNumber: 2, width: 400, height: 600, segmentIndexes: [1, 2],
            blocks: [
                {segmentIndex: 1, x: 35, y: 65, width: 180, height: 22, fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                {segmentIndex: 2, x: 35, y: 125, width: 180, height: 22, fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
            ],
        };
        const tallRegionPage: PdfDocumentPage = {
            pageNumber: 3, width: 400, height: 1000, segmentIndexes: [3],
            blocks: [{segmentIndex: 3, x: 35, y: 40, width: 160, height: 22, fontSize: 12, lineHeight: 15, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'}],
            preservedRegions: [{id: 'tall-fig', kind: 'figure', x: 20, y: 50, width: 320, height: 900}],
        };

        const makeDoc = (pages: PdfDocumentPage[]): ParsedDocument => ({
            fileName: 'zero-orphan-defects.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [
                {id: 0, source: 'ClippedSource'},
                {id: 1, source: 'Supported paragraph'},
                {id: 2, source: 'Emoji Hangul block'},
                {id: 3, source: 'Tall page title'},
            ],
            binary: {kind: 'pdf', bytes, pages},
        });

        // Defect #3a: 全部页回退（第 1 页 strip 失败 + 第 2 页微图失败）-> 必须 0 孤儿对象（修复前为 5 个字体孤儿）
        const fullRaster = vi.fn(async () => ({data: onePixelPng, format: 'png' as const, textItems: []}));
        const allFallback = await createDocumentDownload(
            makeDoc([clipDocPage, mixDocPage]),
            ['全支持中文但剥离失败', '纯矢量中文段', '含表情🚀与한국어', ''],
            'translated',
            {
                pdfVectorLayout: true,
                pdfFontLoader: async () => fontBytes,
                pdfBlockRasterizer: async () => {throw new Error('micro-patch unavailable');},
                pdfPageRasterizer: fullRaster,
            },
        );
        expect(fullRaster).toHaveBeenCalledTimes(2);
        expect(countOrphanIndirectObjects(await PDFDocument.load(allFallback.data as Uint8Array))).toBe(0);

        // Defect #3b: 阅读重排导出含缺字表情并回退 pdfReadingRasterizer -> 同样 0 孤儿对象
        const readableFallback = await createDocumentDownload(
            makeDoc([clipDocPage]),
            ['含表情🚀阅读重排译文', '', '', ''],
            'translated',
            {
                pdfVectorLayout: false,
                pdfPresentation: 'readable',
                pdfQualityPreset: 'compact',
                pdfFontLoader: async () => fontBytes,
                pdfReadingRasterizer: async function* () {
                    yield {bytes: onePixelPng, format: 'png', width: 612, height: 792, textItems: [{segmentIndex: 0, text: '含表情🚀阅读重排译文', x: 42, y: 42, width: 120, fontSize: 12}]};
                },
            },
        );
        expect(countOrphanIndirectObjects(await PDFDocument.load(readableFallback.data as Uint8Array))).toBe(0);

        // Defect #4a: vector-readable 混合支持块 + 缺字块（含空行与空/非空 textItems）通过 pdfBlockRasterizer 保留矢量主干并零孤儿
        let patchCall = 0;
        const readableBlockRasterizer = vi.fn(async (input) => {
            patchCall += 1;
            return {
                data: onePixelPng,
                format: 'png' as const,
                // 第一行返回空 textItems 走兜底检索文本，第二行返回明确 textItems
                textItems: patchCall === 1 ? [] : [{segmentIndex: 0, text: input.text, x: 0, y: 0, width: 120, fontSize: input.fontSize}],
            };
        });
        const readableMixed = await createDocumentDownload(
            makeDoc([mixDocPage]),
            ['', '纯矢量重排中文段落', '🚀 Launch 한국어\n\n第二行 emoji 🚀 测试', ''],
            'translated',
            {
                pdfVectorLayout: true,
                pdfPresentation: 'readable',
                pdfFontLoader: async () => fontBytes,
                pdfBlockRasterizer: readableBlockRasterizer,
            },
        );
        expect(readableBlockRasterizer).toHaveBeenCalledTimes(2);
        expect(countOrphanIndirectObjects(await PDFDocument.load(readableMixed.data as Uint8Array))).toBe(0);
        const mixedReadableText = (await extractText(readableMixed.data as Uint8Array)).join(' ');
        expect(mixedReadableText).toContain('纯矢量重排中文段落');
        expect(mixedReadableText).toContain('🚀');
        expect(mixedReadableText).toContain('한국어');

        // Defect #4b: 全页均含缺字表情/韩文（类似 single-block-emoji-hangul-2p/vector-readable）-> 不嵌入字体，0 孤儿
        const pureEmojiPage: PdfDocumentPage = {...mixDocPage, segmentIndexes: [2], blocks: [mixDocPage.blocks[1]]};
        const readablePureEmoji = await createDocumentDownload(
            makeDoc([pureEmojiPage]),
            ['', '', '🚀 한국어 全微图重排', ''],
            'translated',
            {
                pdfVectorLayout: true,
                pdfPresentation: 'readable',
                pdfFontLoader: async () => fontBytes,
                pdfBlockRasterizer: async (input) => ({
                    data: onePixelPng, format: 'png',
                    textItems: [{segmentIndex: 2, text: input.text, x: 0, y: 0, width: 120, fontSize: input.fontSize}],
                }),
            },
        );
        expect(countOrphanIndirectObjects(await PDFDocument.load(readablePureEmoji.data as Uint8Array))).toBe(0);
        expect((await extractText(readablePureEmoji.data as Uint8Array)).join(' ')).toContain('🚀');

        // Defect #4c: vector-readable 缺字且无 blockRasterizer（或 blockRasterizer 抛错），有 pdfReadingRasterizer -> 零孤儿回退光栅重排
        const readingRaster = vi.fn(async function* () {
            yield {bytes: onePixelPng, format: 'png' as const, width: 612, height: 792, textItems: [{segmentIndex: 2, text: '🚀 한국어', x: 42, y: 42, width: 120, fontSize: 12}]};
        });
        for (const extra of [
            {},
            {pdfBlockRasterizer: async () => {throw new Error('patch boom');}},
        ]) {
            const out = await createDocumentDownload(
                makeDoc([pureEmojiPage]),
                ['', '', '🚀 한국어', ''],
                'translated',
                {
                    pdfVectorLayout: true,
                    pdfPresentation: 'readable',
                    pdfFontLoader: async () => fontBytes,
                    pdfReadingRasterizer: readingRaster,
                    ...extra,
                },
            );
            expect(countOrphanIndirectObjects(await PDFDocument.load(out.data as Uint8Array))).toBe(0);
        }
        expect(readingRaster).toHaveBeenCalledTimes(2);

        // Defect #4d: vector-readable 缺字或字体离线且既无 blockRasterizer 也无 pdfReadingRasterizer -> 显式抛出对应错误
        await expect(createDocumentDownload(
            makeDoc([pureEmojiPage]),
            ['', '', '🚀 한국어', ''],
            'translated',
            {
                pdfVectorLayout: true,
                pdfPresentation: 'readable',
                pdfFontLoader: async () => fontBytes,
            },
        )).rejects.toThrow('PDF 导出字体缺少字符');
        await expect(createDocumentDownload(
            makeDoc([pureEmojiPage]),
            ['', '', '离线字体重排', ''],
            'translated',
            {
                pdfVectorLayout: true,
                pdfPresentation: 'readable',
                pdfFontLoader: async () => {throw new Error('readable font offline');},
            },
        )).rejects.toThrow('readable font offline');

        // Defect #4e: vector-readable 无任何回退渲染器且高图条带分页触发 7 Tr 裁切失败 -> 显式抛错；有 readingRasterizer 时零孤儿回退
        await expect(createDocumentDownload(
            makeDoc([tallRegionPage]),
            ['', '', '', '高图分页标题'],
            'translated',
            {
                pdfVectorLayout: true,
                pdfPresentation: 'readable',
                pdfFontLoader: async () => fontBytes,
            },
        )).rejects.toThrow('未提供重排回退渲染器');

        const tallFallback = await createDocumentDownload(
            makeDoc([tallRegionPage, {...tallRegionPage, pageNumber: 4}]),
            ['', '', '', '高图分页标题'],
            'translated',
            {
                pdfVectorLayout: true,
                pdfPresentation: 'readable',
                pdfFontLoader: async () => fontBytes,
                pdfReadingRasterizer: async function* () {
                    yield {bytes: onePixelPng, format: 'png' as const, width: 612, height: 792, textItems: [{segmentIndex: 3, text: '高图分页标题', x: 42, y: 42, width: 120, fontSize: 12}]};
                },
            },
        );
        expect(countOrphanIndirectObjects(await PDFDocument.load(tallFallback.data as Uint8Array))).toBe(0);

        const tallClean = await createDocumentDownload(
            makeDoc([{...tallRegionPage, pageNumber: 5}]),
            ['', '', '', '干净高图标题'],
            'translated',
            {
                pdfVectorLayout: true,
                pdfPresentation: 'readable',
                pdfFontLoader: async () => fontBytes,
            },
        );
        const tallCleanPdf = await PDFDocument.load(tallClean.data as Uint8Array);
        expect(tallCleanPdf.getPageCount()).toBeGreaterThanOrEqual(2);
        expect(countOrphanIndirectObjects(tallCleanPdf)).toBe(0);
    });

    it('handles numeric edge tokens, malformed hex digits, and indexed >= 8 target/preserved rects in pdfContentStrip', () => {
        const stream = encodeAscii([
            'q +1 0 0 1 0 0 cm',
            'BT /F1 12 Tf 1 0 0 1 50 740 Tm <41 42 Z \u00e9 4> Tj',
            '1 0 0 1 50 500 Tm (Keep) Tj',
            '12x 1.2.3 - + 12345678901234567890',
            'ET Q',
        ].join('\n'));
        const tokens = tokenizePdfContentStream(stream);
        expect(tokens).not.toBeNull();
        const targetRects = Array.from({length: 10}, (_, i) => ({x: 40, y: 40 + i * 35, width: 120, height: 20, blockIndex: i}));
        const preservedRects = Array.from({length: 10}, (_, i) => ({x: 40, y: 270 + i * 35, width: 120, height: 20}));
        const result = stripPdfContentText(stream, {
            mode: 'erase-inside',
            targetRects,
            preservedRects,
            toPageMatrix: [1, 0, 0, -1, 0, 792],
            fontMetrics: new Map([['F1', {twoByte: false, defaultWidth: 500}]]),
        });
        expect(result.ok).toBe(true);
        expect(result.strippedBlockIndexes.has(0)).toBe(true);
    });

    it('passes pdfFigureImages to reading rasterizer, uses lossless PNG for high-fidelity figure raster fallback, and preserves bold headings in reading renderer fallback', async () => {
        const source = await PDFDocument.create();
        source.addPage([420, 600]).drawText('Source page', {x: 40, y: 520, size: 12});
        const bytes = await source.save();
        const pageData: PdfDocumentPage = {
            pageNumber: 1, width: 420, height: 600, segmentIndexes: [0],
            blocks: [{segmentIndex: 0, x: 40, y: 60, width: 180, height: 24, kind: 'heading', fontSize: 16, lineHeight: 20, lineCount: 1, fontFamily: 'sans', fontWeight: 700, textAlign: 'left'}],
        };
        const doc: ParsedDocument = {
            fileName: 'fig-export.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [{id: 0, source: 'Heading'}],
            binary: {kind: 'pdf', bytes, pages: [pageData]},
        };
        const pdfFigureImages = {
            '1:fig-1': {
                key: '1:fig-1',
                pageNumber: 1,
                regionId: 'fig-1',
                rect: {x: 40, y: 120, width: 160, height: 120},
                bytes: onePixelPng,
                format: 'png' as const,
                width: 160,
                height: 120,
                lines: [{sourceText: 'Encoder', translatedText: '编码器', bbox: {x0: 10, y0: 10, x1: 80, y1: 30}}],
            },
        };

        // 1. pdfExport.ts appendRasterReadingPages passes pdfFigureImages
        const readingRasterizer = vi.fn(async function* (input: {pdfFigureImages?: Record<string, unknown>}) {
            expect(input.pdfFigureImages).toEqual(pdfFigureImages);
            yield {bytes: onePixelPng, format: 'png' as const, width: 612, height: 792, textItems: [{segmentIndex: 0, text: '译文标题', x: 42, y: 42, width: 100, fontSize: 14}]};
        });
        await createDocumentDownload(doc, ['译文标题'], 'translated', {
            pdfVectorLayout: false,
            pdfPresentation: 'readable',
            pdfReadingRasterizer: readingRasterizer,
            pdfFigureImages,
        });
        expect(readingRasterizer).toHaveBeenCalledOnce();

        // 2. pdfExportStrategy.ts buildRasterInput uses lossless png for high-fidelity + translated figures, jpeg otherwise
        const formats: Array<string | undefined> = [];
        const rasterizer = vi.fn(async (input: {imageFormat?: string}) => {
            formats.push(input.imageFormat);
            return {data: onePixelPng, format: 'png' as const, textItems: []};
        });
        await createDocumentDownload(doc, ['译文标题'], 'translated', {
            pdfVectorLayout: false, pdfQualityPreset: 'high-fidelity', pdfFigureImages, pdfPageRasterizer: rasterizer,
        });
        await createDocumentDownload(doc, ['译文标题'], 'translated', {
            pdfVectorLayout: false, pdfQualityPreset: 'high-fidelity', pdfPageRasterizer: rasterizer,
        });
        await createDocumentDownload(doc, ['译文标题'], 'translated', {
            pdfVectorLayout: false, pdfQualityPreset: 'balanced', pdfFigureImages, pdfPageRasterizer: rasterizer,
        });
        expect(formats).toEqual(['png', 'jpeg', 'jpeg']);

        // 3. pdfExportStrategy.ts pdfReadingRenderer fallback preserves simulated bold (2 Tr) for headings
        const boldFallback = await createDocumentDownload(doc, ['粗体回退标题'], 'translated', {
            pdfVectorLayout: false,
            pdfPresentation: 'readable',
            pdfFontLoader: async () => fontBytes,
            pdfReadingRenderer: async function* () {
                yield {
                    width: 612,
                    height: 792,
                    items: [
                        {kind: 'text' as const, entryId: 'h', segmentIndex: 0, text: '粗体回退标题', x: 42, y: 42, width: 200, font: {size: 16, weight: 700 as const, lineHeight: 22}},
                        {kind: 'text' as const, entryId: 'p', segmentIndex: 0, text: '普通正文', x: 42, y: 80, width: 200, font: {size: 12, weight: 400 as const, lineHeight: 18}},
                    ],
                };
            },
        });
        const boldPdf = await PDFDocument.load(boldFallback.data as Uint8Array);
        const contentsRef = boldPdf.getPage(0).node.Contents()!;
        const streamObj = contentsRef instanceof PDFArray ? boldPdf.context.lookup(contentsRef.get(0), PDFStream) : boldPdf.context.lookup(contentsRef, PDFStream);
        const {decodePDFRawStream} = await import('pdf-lib');
        const ops = decodeAscii(streamObj instanceof PDFRawStream ? decodePDFRawStream(streamObj).decode() : new Uint8Array());
        expect(ops).toContain('2 Tr');
    });

    it('treats variable-length 1/2-byte CJK CMaps as non-fixed twoByte in pdfVectorEmbed so ASCII advance stays aligned', async () => {
        const src = await PDFDocument.create();
        const page = src.addPage([400, 600]);
        const cjkEncodings = ['GBK-EUC-H', '90ms-RKSJ-H', 'ETen-B5-H', 'KSCms-UHC-H', 'B5pc-H', 'EUC-H', 'CustomOneByte'];
        const fontsObj: Record<string, PDFRef> = {};
        cjkEncodings.forEach((enc, idx) => {
            fontsObj[`FC${idx}`] = src.context.register(src.context.obj({
                Type: 'Font',
                Subtype: 'Type0',
                Encoding: enc,
                DescendantFonts: [{Type: 'Font', Subtype: 'CIDFontType2', DW: 500}],
            }));
        });
        // ASCII 10 chars at 12pt with DW=500 -> each char 6pt wide, total 60pt (x=40..100), followed immediately by kept ASCII at x=100..160
        page.node.set(PDFName.of('Resources'), src.context.obj({Font: fontsObj}));
        page.node.set(PDFName.of('Contents'), src.context.register(
            src.context.flateStream('BT /FC0 12 Tf 40 520 Td (Erase12345) Tj (KeepRight!) Tj ET', {}),
        ));
        const loaded = await PDFDocument.load(await src.save());
        const embedder = createPdfSourceEmbedder(loaded, await PDFDocument.create());
        const stripped = embedder.prepareStrippedPage(1, {}, [{x: 38, y: 65, width: 60, height: 22, blockIndex: 0}], []);
        expect(stripped?.ok).toBe(true);
        const rewritten = decodeAscii(stripped!.result!.bytes);
        expect(rewritten).not.toContain('(Erase12345)');
        expect(rewritten).toContain('(KeepRight!)');
    });

    it('handles P0-1 partial scanned repair & eraseRects, P1-1 vertical bold/clip & top ascender pad, P1-2 run-level preservedRects & partial strip masking, and F3 rotated/split reading figures', async () => {
        const source = await PDFDocument.create();
        const helv = await source.embedFont(StandardFonts.Helvetica);

        // Page 1: partial strip (line 0 in vector red, line 1 missing/scanned) + preserved block with runs/lines + vertical bold & normal figure-text
        const p1 = source.addPage([420, 600]);
        p1.drawText('VectorLine0', {x: 40, y: 520, size: 12, font: helv, color: rgb(0.8, 0.1, 0.1)});
        p1.drawText('OverlapStripMe', {x: 150, y: 440, size: 12, font: helv});
        p1.drawText('PreservedRun', {x: 40, y: 440, size: 12, font: helv});

        // Page 2: scanned page with 3 unstripped blocks (partial repair via blockIndex, partial repair via overlap + stray patch, emoji block over repaired bg)
        const p2 = source.addPage([420, 600]);
        p2.drawImage(await source.embedPng(onePixelPng), {x: 0, y: 0, width: 420, height: 600});

        // Page 3: tall rotated (sourceRotation: 90) page with tall translated figure split across reading pages
        const p3 = source.addPage([1000, 420]);
        p3.drawText('Rotated tall page', {x: 40, y: 360, size: 12, font: helv});
        p3.setRotation(degrees(90));
        const bytes = await source.save();

        const page1: PdfDocumentPage = {
            pageNumber: 1, width: 420, height: 600, segmentIndexes: [0, 1, 2, 3],
            blocks: [
                // Partially stripped block: line 0 at y=68 matches VectorLine0, line 1 at y=92 has no PDF text
                {
                    segmentIndex: 0, x: 40, y: 68, width: 160, height: 40, kind: 'text', fontSize: 12, lineHeight: 16, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                    lines: [
                        {x: 40, y: 68, width: 90, height: 14, text: 'VectorLine0', runs: [{x: 40, y: 68, width: 90, height: 14, text: 'VectorLine0'}]},
                        {x: 40, y: 92, width: 90, height: 14, text: 'ScannedLine1'},
                    ],
                },
                // Preserved block whose full bbox (x=40..240) would overlap OverlapStripMe (x=150),
                // but run-level preservedRects only protects x=40..120 (plus a zero-width run ignored).
                {
                    segmentIndex: -1, x: 40, y: 148, width: 200, height: 30, preserveSource: true, fontSize: 12, lineHeight: 14, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                    lines: [
                        {x: 40, y: 148, width: 80, height: 14, text: 'PreservedRun', runs: [
                            {x: 40, y: 148, width: 80, height: 14, text: 'PreservedRun'},
                            {x: 120, y: 148, width: 0, height: 14, text: ''},
                        ]},
                        {x: 40, y: 164, width: 50, height: 12, text: 'NoRunsLine'},
                    ],
                },
                {segmentIndex: 1, x: 148, y: 148, width: 110, height: 18, kind: 'text', fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                // Vertical figure-text: bold -90 and normal +90
                {segmentIndex: 2, x: 20, y: 240, width: 12, height: 80, kind: 'figure-text', textAngle: -90, fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 700, textAlign: 'center'},
                {segmentIndex: 3, x: 380, y: 240, width: 12, height: 80, kind: 'figure-text', textAngle: 90, fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'center'},
            ],
        };

        const p1Doc: ParsedDocument = {
            fileName: 'p1.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [
                {id: 0, source: 'VectorLine0 ScannedLine1'},
                {id: 1, source: 'OverlapStripMe'},
                {id: 2, source: 'Y Axis Bold'},
                {id: 3, source: 'Y Axis Normal'},
            ],
            binary: {kind: 'pdf', bytes, pages: [page1]},
        };
        const p1Out = await createDocumentDownload(p1Doc, ['部分剔除双行译文', '未被整盒误护', '粗体纵轴', '常规纵轴'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
        });
        const p1Text = (await extractText(p1Out.data as Uint8Array))[0];
        expect(p1Text).toContain('部分剔除双行译文');
        expect(p1Text).toContain('未被整盒误护');
        expect(p1Text).toContain('PreservedRun');
        expect(p1Text).not.toContain('OverlapStripMe');
        expect(p1Text).toContain('粗体纵轴');
        expect(p1Text).toContain('常规纵轴');
        expect(countOrphanIndirectObjects(await PDFDocument.load(p1Out.data as Uint8Array))).toBe(0);

        // Page 2: partial repair with blockIndex + repaired emoji block gets background: undefined,
        // and second run with geometric overlap + stray patch + degenerate cellBounds block
        const page2: PdfDocumentPage = {
            pageNumber: 2, width: 420, height: 600, scanned: true, segmentIndexes: [0, 1, 2],
            blocks: [
                {
                    segmentIndex: 0, x: 40, y: 60, width: 160, height: 40, kind: 'text', fontSize: 12, lineHeight: 16, lineCount: 2, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                    lines: [{x: 40, y: 60, width: 140, height: 14, text: 'L1'}, {x: 40, y: 80, width: 80, height: 14, text: 'L2'}],
                    panelBounds: {x: 38, y: 58, width: 164, height: 44},
                },
                {segmentIndex: 1, x: 40, y: 150, width: 150, height: 24, kind: 'figure-text', textAngle: -90, fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                // Collapsed cellBounds -> zero eraseRects (skips repairableIndices, exercises unrepairedBoxes fallback)
                {segmentIndex: 2, x: 40, y: 240, width: 100, height: 20, kind: 'table', fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                    cellBounds: {x: 40, y: 240, width: 0.5, height: 20}},
            ],
        };
        const p2Doc: ParsedDocument = {
            fileName: 'p2.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [{id: 0, source: 'Scan0'}, {id: 1, source: 'Scan1'}, {id: 2, source: 'Scan2'}],
            binary: {kind: 'pdf', bytes, pages: [page2]},
        };

        const seenRepairInputs: Array<readonly {eraseRects?: readonly unknown[]}[]> = [];
        const seenPatchInputs: Array<{background?: unknown; textAngle?: number; blockKind?: string}> = [];
        const p2PartialByIndex = await createDocumentDownload(p2Doc, ['块零未修补', '已修补含表情🚀', '窄表'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfBackgroundRepairer: async (input) => {
                seenRepairInputs.push(input.blocks);
                // Only repair blockIndex 1 (the emoji block) -> block 0 falls back to colorSampler
                return [{blockIndex: 1, x: 38, y: 148, width: 154, height: 28, data: onePixelPng, format: 'png', foreground: [30, 40, 50]}];
            },
            pdfBlockColorSampler: async (input) => input.blocks.map(() => ({background: [245, 240, 230] as const, foreground: [10, 10, 10] as const})),
            pdfBlockRasterizer: async (input) => {
                seenPatchInputs.push({background: input.background, textAngle: input.textAngle, blockKind: input.blockKind});
                return {data: onePixelPng, format: 'png', textItems: [{segmentIndex: 1, text: input.text, x: 0, y: 0, width: 80, fontSize: 12}]};
            },
        });
        expect(seenRepairInputs[0]).toHaveLength(2);
        expect(seenRepairInputs[0][0].eraseRects).toHaveLength(2);
        expect(seenPatchInputs[0]).toEqual({background: undefined, textAngle: -90, blockKind: 'figure-text'});
        expect(countOrphanIndirectObjects(await PDFDocument.load(p2PartialByIndex.data as Uint8Array))).toBe(0);

        // Partial repair WITHOUT blockIndex (1 valid overlapping patch out of 2 blocks -> geometric overlap match)
        const p2PartialByOverlap = await createDocumentDownload(p2Doc, ['几何匹配修补', '块一未修补', '窄表'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfBackgroundRepairer: async () => [
                {x: 38, y: 58, width: 144, height: 38, data: onePixelPng, format: 'png', foreground: [20, 25, 30]},
                {x: 0, y: 0, width: 0, height: 0, data: new Uint8Array(), format: 'png'},
            ],
            pdfBlockColorSampler: async (input) => input.blocks.map(() => ({background: [250, 250, 250] as const, foreground: [0, 0, 0] as const})),
        });
        expect(countOrphanIndirectObjects(await PDFDocument.load(p2PartialByOverlap.data as Uint8Array))).toBe(0);

        // Partial repair WITHOUT blockIndex with stray non-overlapping patch -> ignored cleanly (falls back to colorSampler)
        const p2StrayPatch = await createDocumentDownload(p2Doc, ['偏移贴片忽略', '块一未修补', '窄表'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfBackgroundRepairer: async () => [
                {x: 350, y: 550, width: 20, height: 20, data: onePixelPng, format: 'png'},
            ],
            pdfBlockColorSampler: async (input) => input.blocks.map(() => ({background: [250, 250, 250] as const, foreground: [0, 0, 0] as const})),
        });
        expect(countOrphanIndirectObjects(await PDFDocument.load(p2StrayPatch.data as Uint8Array))).toBe(0);

        // Page 3: Track F3 — rotated (sourceRotation: 90) tall translated figure split across reading pages + projected search text + zero orphan objects
        const page3: PdfDocumentPage = {
            pageNumber: 3, width: 420, height: 1000, sourceRotation: 90, segmentIndexes: [0],
            blocks: [{segmentIndex: 0, x: 40, y: 10, width: 160, height: 20, kind: 'heading', fontSize: 14, lineHeight: 18, lineCount: 1, fontFamily: 'sans', fontWeight: 700, textAlign: 'left'}],
            preservedRegions: [{id: 'tall-fig', kind: 'figure', x: 20, y: 50, width: 320, height: 900, hasRasterImage: true}],
        };
        const p3Doc: ParsedDocument = {
            fileName: 'rot-split-fig.pdf', format: 'pdf', label: 'PDF 文件', parts: [],
            segments: [{id: 0, source: 'Rotated tall page'}],
            binary: {kind: 'pdf', bytes, pages: [page3]},
        };
        const p3Readable = await createDocumentDownload(p3Doc, ['旋转分页图标题'], 'translated', {
            pdfVectorLayout: true,
            pdfPresentation: 'readable',
            pdfFontLoader: async () => fontBytes,
            pdfFigureImages: {
                '3:tall-fig': {
                    key: '3:tall-fig',
                    pageNumber: 3,
                    regionId: 'tall-fig',
                    rect: {x: 20, y: 50, width: 320, height: 900},
                    bytes: onePixelPng,
                    format: 'png',
                    width: 320,
                    height: 900,
                    lines: [
                        {sourceText: 'Top Node', translatedText: '顶部节点', bbox: {x0: 20, y0: 40, x1: 120, y1: 70}},
                        {sourceText: 'Skipped', translatedText: '忽略标签', bbox: {x0: 20, y0: 90, x1: 120, y1: 110}, skipped: true},
                        {sourceText: 'Bottom Node', translatedText: '底部节点', bbox: {x0: 20, y0: 780, x1: 120, y1: 810}},
                    ],
                },
                // Zero-pixel figure overlapping same region + non-overlapping figure (must NOT become an orphan XObject!)
                '3:zero-dim': {
                    key: '3:zero-dim',
                    pageNumber: 3,
                    regionId: 'zero-dim',
                    rect: {x: 30, y: 60, width: 40, height: 40},
                    bytes: onePixelPng,
                    format: 'png',
                    width: 0,
                    height: 0,
                    lines: [{sourceText: 'Zero', translatedText: '零维', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}],
                },
                '3:unmatched-fig': {
                    key: '3:unmatched-fig',
                    pageNumber: 3,
                    regionId: 'unmatched-fig',
                    rect: {x: 360, y: 960, width: 40, height: 30},
                    bytes: onePixelPng,
                    format: 'png',
                    width: 40,
                    height: 30,
                    lines: [{sourceText: 'Far', translatedText: '远处', bbox: {x0: 0, y0: 0, x1: 10, y1: 10}}],
                },
            },
        });
        const p3Pdf = await PDFDocument.load(p3Readable.data as Uint8Array);
        expect(p3Pdf.getPageCount()).toBeGreaterThanOrEqual(2);
        expect(countOrphanIndirectObjects(p3Pdf)).toBe(0);
        const p3PagesText = await extractText(p3Readable.data as Uint8Array);
        expect(p3PagesText[0]).toContain('顶部节点');
        expect(p3PagesText[0]).not.toContain('底部节点');
        expect(p3PagesText[0]).not.toContain('忽略标签');
        expect(p3PagesText.slice(1).join(' ')).toContain('底部节点');
        expect(p3PagesText.slice(1).join(' ')).not.toContain('顶部节点');
    });

    it('offloads prepareStrippedPageAsync and prepareCroppedRegionAsync to workerPool while keeping Form XObject resolveForm fallback on main thread', async () => {
        const src = await PDFDocument.create();
        const helv = await src.embedFont(StandardFonts.Helvetica);

        // Page 1: plain text (no XObject) -> offloaded to workerPool.runStrip
        const p1 = src.addPage([400, 600]);
        p1.drawText('WorkerStripMe', {x: 40, y: 520, size: 12, font: helv});

        // Page 2: Form XObject referenced by Do -> stays on main thread (resolveForm fallback)
        const p2 = src.addPage([400, 600]);
        const formRef = src.context.register(src.context.flateStream('BT /F1 12 Tf 40 520 Td (InsideForm) Tj ET', {
            Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [0, 0, 400, 600],
            Resources: {Font: {F1: helv.ref}},
        }));
        const p2Res = src.context.obj({XObject: {Fm1: formRef}});
        p2.node.set(PDFName.of('Resources'), p2Res);
        p2.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream('/Fm1 Do', {})));

        // Page 3: non-Form Image XObject referenced by Do + invalid operand Do -> still safely offloaded
        const p3 = src.addPage([400, 600]);
        const img = await src.embedPng(onePixelPng);
        const p3Res = src.context.obj({Font: {F1: helv.ref}, XObject: {Im1: img.ref}});
        p3.node.set(PDFName.of('Resources'), p3Res);
        p3.node.set(PDFName.of('Contents'), src.context.register(
            src.context.flateStream('BT /F1 12 Tf 40 520 Td (KeepOrStrip) Tj ET /Im1 Do (bad) Do', {}),
        ));

        // Page 4: corrupted/unparseable content stream (unmatched FlateDecode)
        const p4 = src.addPage([400, 600]);
        p4.node.set(PDFName.of('Contents'), src.context.register(
            PDFRawStream.of(src.context.obj({Filter: 'FlateDecode'}), new Uint8Array([0xff, 0xff])),
        ));

        // Page 5: explicit Resources dict with no XObject entry
        const p5 = src.addPage([400, 600]);
        p5.node.set(PDFName.of('Resources'), src.context.obj({Font: {F1: helv.ref}}));
        p5.node.set(PDFName.of('Contents'), src.context.register(
            src.context.flateStream('BT /F1 12 Tf 40 520 Td (NoXObj) Tj ET', {}),
        ));

        const loaded = await PDFDocument.load(await src.save());
        const out = await PDFDocument.create();
        const runStripSpy = vi.fn(async (input: Parameters<import('@/src/features/document-translation/services/pdfLayoutWorkerPool').PdfComputeWorkerPool['runStrip']>[0]) => {
            expect(input.transferBytes).toBe(true);
            const {stripPdfContentText} = await import('@/src/features/document-translation/core/pdfContentStrip');
            return stripPdfContentText(input.bytes, input.options);
        });
        const mockPool: import('@/src/features/document-translation/services/pdfLayoutWorkerPool').PdfComputeWorkerPool = {
            size: 1,
            runLayout: vi.fn(),
            runPagePipeline: vi.fn(),
            runScanGraphics: vi.fn(),
            runStrip: runStripSpy,
            runStripBatch: vi.fn(),
            promote: vi.fn(),
            dispose: vi.fn(),
        };

        const embedder = createPdfSourceEmbedder(loaded, out, {workerPool: mockPool});

        // Page 1 offloads strip & crop; cached decoded.bytes remains intact across multiple calls
        const stripped1 = await embedder.prepareStrippedPageAsync(1, {}, [{x: 35, y: 65, width: 120, height: 22, blockIndex: 0}], []);
        expect(stripped1?.ok).toBe(true);
        expect(stripped1?.result?.strippedCount).toBeGreaterThan(0);
        expect(runStripSpy).toHaveBeenCalledTimes(1);

        const cropped1 = await embedder.prepareCroppedRegionAsync(1, {}, {x: 35, y: 65, width: 120, height: 22});
        expect(cropped1.ok).toBe(true);
        expect(runStripSpy).toHaveBeenCalledTimes(2);

        // Zero-size crop returns ok:false without invoking workerPool
        expect((await embedder.prepareCroppedRegionAsync(1, {}, {x: 35, y: 65, width: 0, height: 22})).ok).toBe(false);
        expect(runStripSpy).toHaveBeenCalledTimes(2);

        // Page 2 has Form XObject Do -> bypasses workerPool and strips via main-thread resolveForm
        const stripped2 = await embedder.prepareStrippedPageAsync(2, {}, [{x: 35, y: 65, width: 120, height: 22, blockIndex: 0}], []);
        expect(stripped2?.ok).toBe(true);
        expect(runStripSpy).toHaveBeenCalledTimes(2);

        // Page 3 has Image Do + non-name Do -> offloads to workerPool
        const stripped3 = await embedder.prepareStrippedPageAsync(3, {}, [{x: 35, y: 65, width: 120, height: 22, blockIndex: 0}], []);
        expect(stripped3?.ok).toBe(true);
        expect(runStripSpy).toHaveBeenCalledTimes(3);

        // Page 5 has no XObject dict -> offloads to workerPool
        const stripped5 = await embedder.prepareStrippedPageAsync(5, {}, [{x: 35, y: 65, width: 120, height: 22, blockIndex: 0}], []);
        expect(stripped5?.ok).toBe(true);
        expect(runStripSpy).toHaveBeenCalledTimes(4);

        // Missing page & unparseable stream return undefined / ok:false
        expect(await embedder.prepareStrippedPageAsync(99, {}, [], [])).toBeUndefined();
        expect((await embedder.prepareStrippedPageAsync(4, {}, [], []))?.ok).toBe(false);
        expect((await embedder.prepareCroppedRegionAsync(99, {}, {x: 0, y: 0, width: 10, height: 10})).ok).toBe(false);
        expect((await embedder.prepareCroppedRegionAsync(4, {}, {x: 0, y: 0, width: 10, height: 10})).ok).toBe(false);

        // Worker error (non-abort) falls back transparently to main-thread stripPdfContentText
        runStripSpy.mockRejectedValueOnce(new Error('worker crashed'));
        const fallbackRes = await embedder.prepareStrippedPageAsync(1, {}, [{x: 35, y: 65, width: 120, height: 22, blockIndex: 0}], []);
        expect(fallbackRes?.ok).toBe(true);

        // Worker returning ok:false propagates ok:false without fallback retry
        runStripSpy.mockResolvedValueOnce({
            ok: false, bytes: new Uint8Array(0), strippedCount: 0,
            strippedBlockIndexes: new Set(), blockColors: new Map(), modifiedForms: new Map(),
        });
        expect((await embedder.prepareStrippedPageAsync(1, {}, [], []))?.ok).toBe(false);
        runStripSpy.mockResolvedValueOnce({
            ok: false, bytes: new Uint8Array(0), strippedCount: 0,
            strippedBlockIndexes: new Set(), blockColors: new Map(), modifiedForms: new Map(),
        });
        expect((await embedder.prepareCroppedRegionAsync(1, {}, {x: 0, y: 0, width: 10, height: 10})).ok).toBe(false);

        // Abort before start & abort while worker is pending rethrow AbortError
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(embedder.prepareStrippedPageAsync(1, {}, [], [], preAborted.signal)).rejects.toThrow(/取消/u);
        const midAbort = new AbortController();
        runStripSpy.mockImplementationOnce(async () => {
            midAbort.abort();
            throw new DOMException('cancelled', 'AbortError');
        });
        await expect(embedder.prepareCroppedRegionAsync(1, {}, {x: 0, y: 0, width: 10, height: 10}, midAbort.signal)).rejects.toThrow();
    });

    it('pipelines vector strip preparation across a 4-page sliding window and cleans up misses, unused prefetches, and aborts', async () => {
        const src = await PDFDocument.create();
        const helv = await src.embedFont(StandardFonts.Helvetica);
        const pages: PdfDocumentPage[] = [];
        const segments = [];
        const translations: string[] = [];
        for (let i = 1; i <= 5; i += 1) {
            const p = src.addPage([400, 600]);
            p.drawText(`VectorPage ${i}`, {x: 40, y: 520, size: 12, font: helv});
            pages.push({
                pageNumber: i,
                width: 400,
                height: 600,
                segmentIndexes: [i - 1],
                blocks: [
                    {
                        segmentIndex: i - 1,
                        x: 40,
                        y: 66,
                        width: 140,
                        height: 18,
                        kind: 'text',
                        fontSize: 12,
                        lineHeight: 14,
                        lineCount: 1,
                        fontFamily: 'sans',
                        fontWeight: 400,
                        textAlign: 'left',
                    },
                    {segmentIndex: -1, x: 40, y: 120, width: 100, height: 14, preserveSource: true, fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                    {segmentIndex: -1, x: 40, y: 140, width: 100, height: 14, preserveSource: true, fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                        lines: [{x: 40, y: 140, width: 60, height: 12, text: 'Run'}, {x: 100, y: 140, width: 0, height: 12, text: ''}]},
                ],
            });
            segments.push({id: i - 1, source: `VectorPage ${i}`});
            translations.push(`矢量第${i}页`);
        }
        const bytes = await src.save();
        const doc: ParsedDocument = {
            fileName: 'prefetch-vector.pdf',
            format: 'pdf',
            label: 'PDF 文件',
            parts: [],
            segments,
            binary: {kind: 'pdf', bytes, pages},
        };

        vi.stubGlobal('navigator', {hardwareConcurrency: 4});
        const realCreate = pdfLayoutWorkerPool.createPdfComputeWorkerPool;
        const makePool = (
            flushAt = 4,
            onPost?: (message: pdfLayoutWorkerPool.PdfComputeWorkerRequest, port: pdfLayoutWorkerPool.PdfWorkerPort) => void,
        ) => {
            let inFlight = 0;
            let maxInFlight = 0;
            let maxPoolSize = 0;
            let totalDispatched = 0;
            const queued: Array<() => void> = [];
            const pool = realCreate({
                maxWorkers: 4,
                createWorker: () => {
                    const port: pdfLayoutWorkerPool.PdfWorkerPort = {
                        onmessage: null,
                        onerror: null,
                        postMessage(message) {
                            inFlight += 1;
                            totalDispatched += 1;
                            maxInFlight = Math.max(maxInFlight, inFlight);
                            maxPoolSize = Math.max(maxPoolSize, pool.size);
                            if (onPost) {
                                onPost(message, port);
                                return;
                            }
                            const response = pdfLayoutWorkerPool.handlePdfComputeWorkerRequest(message);
                            queued.push(() => {
                                inFlight -= 1;
                                port.onmessage?.({data: response} as MessageEvent<pdfLayoutWorkerPool.PdfComputeWorkerResponse>);
                            });
                            if (queued.length === flushAt || totalDispatched === 5) {
                                queueMicrotask(() => {
                                    while (queued.length) queued.pop()!();
                                });
                            }
                        },
                        terminate: vi.fn(),
                    };
                    return port;
                },
            });
            return {pool, stats: () => ({maxInFlight, maxPoolSize, totalDispatched})};
        };

        try {
            const parallel = makePool(4);
            vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(parallel.pool);
            const output = await renderPdf(doc, translations, 'translated', {
                pdfVectorLayout: true,
                pdfFontLoader: async () => fontBytes,
            });
            expect(parallel.stats().maxInFlight).toBe(4);
            expect(parallel.stats().maxPoolSize).toBeGreaterThanOrEqual(2);
            expect(parallel.stats().totalDispatched).toBe(5);
            const extracted = await extractText(output);
            expect(extracted.map((_, i) => extracted[i].includes(`矢量第${i + 1}页`))).toEqual([true, true, true, true, true]);
            expect(countOrphanIndirectObjects(await PDFDocument.load(output))).toBe(0);

            // Custom strategy covers cache-miss fallback and releasePageDecodeCache(pageNumber) branch.
            const missPool = makePool(1);
            vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(missPool.pool);
            await renderPdf(
                {...doc, binary: {kind: 'pdf', bytes, pages: [pages[0]]}},
                ['缓存未命中'],
                'translated',
                {pdfVectorLayout: true, pdfFontLoader: async () => fontBytes},
                [{
                    id: 'miss-check',
                    supports: () => true,
                    async render(ctx) {
                        const res = await ctx.sourceEmbedder!.prepareStrippedPageAsync(1, ctx.pageData, [], [], ctx.options.signal);
                        expect(res?.ok).toBe(true);
                        ctx.sourceEmbedder!.releasePageDecodeCache(1);
                        ctx.outputPdf.addPage([ctx.pageData.width, ctx.pageData.height]);
                        return true;
                    },
                }],
            );

            // Early raster fallback on unsupported glyph cleans up unconsumed prefetch entries cleanly.
            const fallbackPool = makePool(1);
            vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(fallbackPool.pool);
            const fallbackRaster = vi.fn(async () => ({data: onePixelPng, format: 'png' as const, textItems: []}));
            await renderPdf(
                {...doc, binary: {kind: 'pdf', bytes, pages: [pages[0]]}},
                ['缺字🦄'],
                'translated',
                {pdfVectorLayout: true, pdfFontLoader: async () => fontBytes, pdfPageRasterizer: fallbackRaster},
            );
            expect(fallbackRaster).toHaveBeenCalledOnce();

            // Abort while multiple vector strip jobs are in flight leaves zero unhandled rejections.
            const controller = new AbortController();
            const abortPool = makePool(4, () => {
                if (abortPool.stats().maxInFlight >= 2) {
                    queueMicrotask(() => controller.abort(new Error('abort-vector-prefetch')));
                }
            });
            vi.spyOn(pdfLayoutWorkerPool, 'createPdfComputeWorkerPool').mockReturnValueOnce(abortPool.pool);
            await expect(renderPdf(doc, translations, 'translated', {
                pdfVectorLayout: true,
                pdfFontLoader: async () => fontBytes,
                signal: controller.signal,
            })).rejects.toThrow('abort-vector-prefetch');
            expect(abortPool.stats().maxInFlight).toBeGreaterThanOrEqual(2);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('covers Wave 2 single-pass batch strip, validateOnly, resource pruning fallback, empty batch crop, and SHA-256 SFNT font cache branches', async () => {
        const metrics = new Map<string, PdfContentFontMetrics>([['F1', {twoByte: false, defaultWidth: 500}]]);
        const identity = [1, 0, 0, 1, 0, 0] as const;

        // 1. stripPdfContentStreamBatch: empty regions, validateOnly on depth/malformed/4..7 Tr/nested Do, and full resource ops
        expect(stripPdfContentStreamBatch(encodeAscii('BT ET'), [], {toPageMatrix: identity, fontMetrics: metrics})).toEqual({ok: true, results: []});
        const badDepth = stripPdfContentStreamBatch(encodeAscii('/Fm Do'), [{mode: 'keep-inside', targetRects: [{x: 0, y: 0, width: 100, height: 100}], validateOnly: true}], {
            toPageMatrix: identity,
            fontMetrics: metrics,
            maxDepth: -1,
        });
        expect(badDepth.ok).toBe(false);
        expect(badDepth.results[0].contentBytes.byteLength).toBe(0);
        const badStream = stripPdfContentStreamBatch(encodeAscii('(unterminated'), [{mode: 'keep-inside', targetRects: [{x: 0, y: 0, width: 100, height: 100}], validateOnly: true}], {
            toPageMatrix: identity,
            fontMetrics: metrics,
        });
        expect(badStream.ok).toBe(false);
        expect(badStream.results[0].contentBytes.byteLength).toBe(0);

        const nestedForm: PdfContentFormInfo = {
            bytes: encodeAscii('BT /F1 12 Tf 10 10 Td (FormText) Tj ET'),
            matrix: identity,
            fontMetrics: metrics,
        };
        const multiStream = encodeAscii([
            '/FDead 12 Tf /FKeep 12 Tf',
            '/GS1 gs /CS1 CS /DeviceRGB CS /CS2 cs /Pattern cs /P1 SCN /P2 scn /Sh1 sh /Tag /Prop1 BDC /Tag2 /Prop2 DP',
            'BT /FKeep 12 Tf 10 10 Td (Keep) Tj 123 Tj 123 TJ',
            '10 10 Td (Erase) Tj 7 Tr 10 10 Td (Clip) Tj 0 Tr',
            '10 10 Td [(Keep2)] TJ ET',
            '/Fm1 Do',
        ].join(' '));
        const multiBatch = stripPdfContentStreamBatch(multiStream, [
            {mode: 'erase-inside', targetRects: [{x: 0, y: 0, width: 200, height: 200}], validateOnly: false, pruneUnusedFonts: true},
            {mode: 'keep-inside', targetRects: [{x: 0, y: 0, width: 200, height: 200}], validateOnly: true},
        ], {
            toPageMatrix: identity,
            fontMetrics: metrics,
            resolveForm: name => (name === 'Fm1' ? nestedForm : null),
        });
        expect(multiBatch.ok).toBe(false);
        expect(multiBatch.results[0].ok).toBe(false);
        expect(multiBatch.results[1].ok).toBe(false);

        const validateCleanForm: PdfContentFormInfo = {
            bytes: encodeAscii('BT /F1 12 Tf 10 10 Td (Clean) Tj ET'),
            matrix: identity,
            fontMetrics: metrics,
        };
        const validBatch = stripPdfContentStreamBatch(
            encodeAscii('/FDead 12 Tf /FKeep 12 Tf /CS1 CS /P1 SCN /GS1 gs /Sh1 sh /Tag /Prop1 BDC BT /FKeep 12 Tf 10 10 Td (Keep) Tj 123 Tj 123 TJ 10 50 Td (Gone) Tj ET /FmClean Do'),
            [
                {mode: 'erase-inside', targetRects: [{x: 5, y: -60, width: 80, height: 20}], pruneUnusedFonts: true},
                {mode: 'keep-inside', targetRects: [{x: 0, y: 0, width: 200, height: 200}], validateOnly: true},
            ],
            {
                toPageMatrix: identity,
                fontMetrics: metrics,
                resolveForm: name => (name === 'FmClean' ? validateCleanForm : null),
            },
        );
        expect(validBatch.ok).toBe(true);
        const batchOut = decodeAscii(validBatch.results[0].contentBytes);
        expect(batchOut).not.toContain('/FDead 12 Tf');
        expect(validBatch.results[0].usedResources?.colorSpaces.has('CS1')).toBe(true);
        expect(validBatch.results[0].usedResources?.patterns.has('P1')).toBe(true);
        expect(validBatch.results[0].usedResources?.extGStates.has('GS1')).toBe(true);
        expect(validBatch.results[0].usedResources?.shadings.has('Sh1')).toBe(true);
        expect(validBatch.results[0].usedResources?.properties.has('Prop1')).toBe(true);
        expect(validBatch.results[1].contentBytes.byteLength).toBe(0);

        // Dead Tf pruning with both leading and trailing edits exercises mergeDeadTfEdits ordering
        const deadAndLive = stripPdfContentText(
            encodeAscii('BT /F1 12 Tf 10 740 Td (Drop1) Tj /FDead1 12 Tf /FKeep 12 Tf 10 700 Td (Keep) Tj /FDead2 12 Tf ET'),
            {
                mode: 'erase-inside',
                targetRects: [{x: 5, y: 50, width: 80, height: 20, blockIndex: 0}],
                toPageMatrix: [1, 0, 0, -1, 0, 800],
                fontMetrics: metrics,
                pruneUnusedFonts: true,
            },
        );
        expect(deadAndLive.ok).toBe(true);
        expect(deadAndLive.deadTfStripped).toBe(true);
        expect(decodeAscii(deadAndLive.bytes)).not.toContain('/FDead1');
        expect(decodeAscii(deadAndLive.bytes)).not.toContain('/FDead2');

        const tjClipValidate = stripPdfContentStreamBatch(
            encodeAscii('BT /F1 12 Tf 7 Tr 10 10 Td [(ClipTJ)] TJ ET'),
            [{mode: 'keep-inside', targetRects: [{x: 0, y: 0, width: 200, height: 200}], validateOnly: true}],
            {toPageMatrix: identity, fontMetrics: metrics},
        );
        expect(tjClipValidate.ok).toBe(false);

        const validateOnlyOps = stripPdfContentStreamBatch(
            encodeAscii('/F1 12 Tf /GS1 gs /CS1 CS /P1 SCN /Sh1 sh /Tag /Prop1 BDC BT 0 Tr 10 10 Td 123 Tj 123 TJ [(Ok)] TJ ET /FmClean Do'),
            [{mode: 'keep-inside', targetRects: [{x: 0, y: 0, width: 200, height: 200}], validateOnly: true}],
            {toPageMatrix: identity, fontMetrics: metrics, resolveForm: name => (name === 'FmClean' ? validateCleanForm : null)},
        );
        expect(validateOnlyOps.ok).toBe(true);

        const noFontTj = stripPdfContentStreamBatch(
            encodeAscii('BT 1 0 0 1 10 10 Tm [(Keep)] TJ 1 0 0 1 10 50 Tm [(Drop)] TJ ET'),
            [{mode: 'erase-inside', targetRects: [{x: 5, y: -60, width: 80, height: 20}], pruneUnusedFonts: true}],
            {toPageMatrix: identity, fontMetrics: metrics},
        );
        expect(noFontTj.ok).toBe(true);

        const noFontTjWithAdvance = stripPdfContentStreamBatch(
            encodeAscii('BT 1 0 0 1 10 10 Tm [(Drop)] TJ [(Next)] TJ ET'),
            [{mode: 'erase-inside', targetRects: [{x: 5, y: -20, width: 25, height: 20}], pruneUnusedFonts: true}],
            {toPageMatrix: identity, fontMetrics: metrics},
        );
        expect(noFontTjWithAdvance.ok).toBe(true);

        const noFontTjKeepAll = stripPdfContentStreamBatch(
            encodeAscii('BT 123 12 Tf 1 0 0 1 10 10 Tm [(Keep)] TJ 1 0 0 1 10 10 Tm 123 Tj 123 TJ / 12 Tf 1 0 0 1 10 10 Tm [(Drop) -5000 (Keep)] TJ 1 0 0 1 10 10 Tm (AB) Tj ET'),
            [{mode: 'erase-inside', targetRects: [{x: 5, y: 5, width: 10, height: 20}], pruneUnusedFonts: true}],
            {toPageMatrix: identity, fontMetrics: metrics},
        );
        expect(noFontTjKeepAll.ok).toBe(true);

        // 2. prunePdfResourcesForStream: patched form without precomputed usedResources falls back cleanly
        const src = await PDFDocument.create();
        const dst = await PDFDocument.create();
        const page = src.addPage([200, 200]);
        page.node.set(PDFName.of('Contents'), src.context.register(src.context.flateStream('BT /F1 12 Tf 10 10 Td (Hi) Tj ET', {})));
        const formRef = src.context.register(src.context.flateStream('BT /F1 12 Tf 10 10 Td (Sub) Tj ET', {
            Type: 'XObject',
            Subtype: 'Form',
            BBox: [0, 0, 200, 200],
        }));
        const resDict = src.context.obj({XObject: {FmSub: formRef}});
        page.node.set(PDFName.of('Resources'), resDict);
        const copier = PDFObjectCopier.for(src.context, dst.context);
        const pruned = prunePdfResourcesForStream(
            src,
            dst,
            copier,
            resDict,
            encodeAscii('/FmSub Do'),
            new Map([['FmSub', {bytes: encodeAscii('BT ET'), nestedForms: new Map()}]]),
        );
        expect(pruned.resources.lookupMaybe(PDFName.of('XObject'), PDFDict)).toBeDefined();

        // 3. pdfVectorEmbed: empty prepareCroppedRegionsBatch + workerPool returning without usedResources
        const workerFallbackEmbedder = createPdfSourceEmbedder(src, dst, {
            workerPool: {
                size: 1,
                runLayout: async () => {throw new Error('unused');},
                runPagePipeline: async () => {throw new Error('unused');},
                runScanGraphics: async () => {throw new Error('unused');},
                runStrip: async input => ({
                    ok: true,
                    bytes: input.bytes,
                    strippedCount: 1,
                    strippedBlockIndexes: new Set<number>(),
                    blockColors: new Map(),
                    modifiedForms: new Map(),
                }),
                runStripBatch: async () => {throw new Error('unused');},
                promote: () => undefined,
                dispose: () => undefined,
            },
        });
        expect(workerFallbackEmbedder.prepareCroppedRegionsBatch(1, {}, [])).toEqual([]);
        const strippedFromWorker = await workerFallbackEmbedder.prepareStrippedPageAsync(1, {}, [], []);
        expect(strippedFromWorker?.ok).toBe(true);
        const committedFromWorker = workerFallbackEmbedder.commitStrippedPage(strippedFromWorker!);
        expect(committedFromWorker.ok).toBe(true);

        // 4. pdfReadingFont: subarray SHA-256 slice, non-WOFF2 raw bytes, transformed/missing-dir/unsorted WOFF2, and >8 LRU eviction
        const padded = new Uint8Array(fontBytes.length + 16);
        padded.set(fontBytes, 8);
        const subView = padded.subarray(8, 8 + fontBytes.length);
        const subPdf = await PDFDocument.create();
        const subEmbedded = await embedPdfReadingFont(subPdf, subView);
        expect(subEmbedded.measureText('', 12)).toBe(0);
        expect(subEmbedded.measureText('Hello', 12)).toBeGreaterThan(0);

        const rawTtf = new Uint8Array([0x00, 0x01, 0x00, 0x00]);
        const mockFontkit = {
            create: vi.fn((data: Uint8Array) => ({
                ascent: 800,
                descent: -200,
                capHeight: 700,
                unitsPerEm: 1000,
                characterSet: [65],
                ...(data[0] === 0x77 && data[4] === 1 ? {directory: {flavor: 0x10000, tables: {glyf: {tag: 'glyf', length: 4, offset: 0, transformed: true}}}, stream: {buffer: new Uint8Array(8)}} : {}),
                ...(data[0] === 0x77 && data[4] === 2 ? {
                    directory: {
                        flavor: 0x10000,
                        tables: {
                            ztab: {tag: 'ztab', length: 4, offset: 0},
                            atab: {tag: 'atab', length: 4, offset: 4},
                            mtab: {tag: 'mtab', length: 4, offset: 8},
                        },
                    },
                    stream: {buffer: new Uint8Array(12)},
                } : {}),
            })),
        };
        vi.resetModules();
        vi.doMock('@pdf-lib/fontkit', () => ({default: mockFontkit}));
        const isolatedFontMod = await import('@/src/features/document-translation/services/pdfReadingFont');
        try {
            // Non-WOFF2 bytes + 9 distinct buffers to trigger MAX_SHA256_FONT_CACHE eviction
            for (let i = 0; i < 9; i += 1) {
                const buf = new Uint8Array([0x00, 0x01, 0x00, i]);
                const set = await isolatedFontMod.getPdfFontSupportedSet(buf);
                expect(set.has(65)).toBe(true);
            }
            // WOFF2 header without directory -> returns original bytes safely
            const noDirWoff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00]);
            expect((await isolatedFontMod.getPdfFontSupportedSet(noDirWoff2)).has(65)).toBe(true);
            // WOFF2 header with transformed table -> returns original bytes safely
            const transformedWoff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x01]);
            expect((await isolatedFontMod.getPdfFontSupportedSet(transformedWoff2)).has(65)).toBe(true);
            // WOFF2 header with unsorted untransformed tables -> assembles sorted SFNT cleanly
            const unsortedWoff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x02]);
            expect((await isolatedFontMod.getPdfFontSupportedSet(unsortedWoff2)).has(65)).toBe(true);
        } finally {
            vi.doUnmock('@pdf-lib/fontkit');
            vi.resetModules();
        }
        expect(rawTtf.length).toBe(4);
    });

    it('suppresses vector overlay blocks and prefetch strips covered by active translated figureImages while keeping external captions', async () => {
        const src = await PDFDocument.create();
        const helv = await src.embedFont(StandardFonts.Helvetica);
        const page1 = src.addPage([420, 600]);
        page1.drawText('InsideFigureLabel', {x: 120, y: 420, size: 12, font: helv});
        page1.drawText('OutsideCaption', {x: 100, y: 240, size: 10, font: helv});
        const srcBytes = await src.save();

        const figRect = {x: 100, y: 100, width: 220, height: 220};
        const doc: ParsedDocument = {
            fileName: 'fig-suppress.pdf',
            format: 'pdf',
            label: 'PDF 文件',
            parts: [],
            segments: [
                {id: 0, source: 'InsideFigureLabel'},
                {id: 1, source: 'OutsideCaption'},
            ],
            binary: {
                kind: 'pdf',
                bytes: srcBytes,
                pages: [{
                    pageNumber: 1,
                    width: 420,
                    height: 600,
                    segmentIndexes: [0, 1],
                    blocks: [
                        {segmentIndex: 0, x: 120, y: 168, width: 120, height: 14, kind: 'text', fontSize: 12, lineHeight: 14, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                        {segmentIndex: 1, x: 100, y: 348, width: 140, height: 12, kind: 'caption', fontSize: 10, lineHeight: 12, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                    ],
                    // Deliberately omit imageRect to exercise activeFigures filtering in pdfVectorLayout.ts & pdfExport.ts prefetch
                    preservedRegions: [{id: 'figure-1', kind: 'figure', ...figRect, hasRasterImage: true}],
                }],
            },
        };

        const out = await createDocumentDownload(doc, ['图内误识别文字', '图一题注'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
            pdfFigureImages: {
                '1:figure-1': {
                    key: '1:figure-1',
                    pageNumber: 1,
                    regionId: 'figure-1',
                    rect: figRect,
                    bytes: onePixelPng,
                    format: 'png',
                    width: 220,
                    height: 220,
                    lines: [],
                },
            },
        });
        const outPdf = await PDFDocument.load(out.data as Uint8Array);
        expect(countOrphanIndirectObjects(outPdf)).toBe(0);
        const texts = await extractText(out.data as Uint8Array);
        expect(texts[0]).not.toContain('图内误识别文字');
        expect(texts[0]).toContain('图一题注');
    });

    it('clips unstripped fallback masks away from horizontal rules and protected siblings and uses tight figure-text padding', async () => {
        const src = await PDFDocument.create();
        const helv = await src.embedFont(StandardFonts.Helvetica);
        const page1 = src.addPage([420, 600]);
        page1.drawText('Affiliation', {x: 80, y: 490, size: 10, font: helv});
        page1.drawText('Normalization', {x: 220, y: 420, size: 5, font: helv});
        const srcBytes = await src.save();

        const doc: ParsedDocument = {
            fileName: 'mask-clip.pdf',
            format: 'pdf',
            label: 'PDF 文件',
            parts: [],
            segments: [
                {id: 0, source: 'Affiliation'},
                {id: 1, source: 'Normalization'},
                {id: 2, source: 'PartialLine'},
            ],
            binary: {
                kind: 'pdf',
                bytes: srcBytes,
                pages: [{
                    pageNumber: 1,
                    width: 420,
                    height: 600,
                    segmentIndexes: [0, 1, 2],
                    blocks: [
                        {segmentIndex: 0, x: 80, y: 100, width: 80, height: 10, kind: 'text', fontSize: 10, lineHeight: 10, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                            lines: [{x: 80, y: 100, width: 80, height: 10, text: 'Affiliation'}]},
                        {segmentIndex: -1, x: 70, y: 111, width: 120, height: 10, kind: 'metadata', preserveSource: true, fontSize: 9, lineHeight: 9, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left'},
                        {segmentIndex: 1, x: 220, y: 175, width: 32, height: 6, kind: 'figure-text', fontSize: 5, lineHeight: 5, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                            lines: [
                                {x: 220, y: 175, width: 32, height: 6, text: 'Normalization'},
                                {x: 500, y: 175, width: 20, height: 6, text: 'OffPage'},
                            ]},
                        // Two runs where only the first run matches an operator — exercises partial unstripped mask intersection.
                        {segmentIndex: 2, x: 80, y: 210, width: 140, height: 10, kind: 'text', fontSize: 10, lineHeight: 10, lineCount: 1, fontFamily: 'sans', fontWeight: 400, textAlign: 'left',
                            lines: [
                                {x: 80, y: 210, width: 140, height: 10, text: 'PartialLine', runs: [
                                    {x: 80, y: 210, width: 50, height: 10, text: 'Partial'},
                                    {x: 170, y: 210, width: 50, height: 10, text: 'Line'},
                                ]},
                                {x: 500, y: 210, width: 20, height: 10, text: 'OffPage'},
                            ]},
                    ],
                    layoutBoundaries: [{x: 60, y: 98.5, width: 140, height: 0.4}],
                }],
            },
        };

        const out = await createDocumentDownload(doc, ['机构名称', '归一化', '部分译文'], 'translated', {
            pdfVectorLayout: true,
            pdfFontLoader: async () => fontBytes,
        });
        const outPdf = await PDFDocument.load(out.data as Uint8Array);
        expect(countOrphanIndirectObjects(outPdf)).toBe(0);
        const texts = await extractText(out.data as Uint8Array);
        expect(texts[0]).toContain('机构名称');
        expect(texts[0]).toContain('归一化');
    });
});
