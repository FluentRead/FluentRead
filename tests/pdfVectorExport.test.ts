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
    PDFDict,
    PDFDocument,
    PDFName,
    PDFNumber,
    PDFRawStream,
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
    multiplyPdfMatrix,
    stripPdfContentText,
    type PdfContentFontMetrics,
    type PdfContentFormInfo,
} from '@/src/features/document-translation/core/pdfContentStrip';
import {
    buildRawToPageMatrix,
    createPdfSourceEmbedder,
    drawCroppedRegionXObject,
    drawFormXObject,
    effectivePageBoundingBox,
} from '@/src/features/document-translation/services/pdfVectorEmbed';
import {createDocumentDownload, parseBinaryDocument} from '@/src/features/document-translation/services/binary';
import {embedPdfReadingFont} from '@/src/features/document-translation/services/pdfReadingFont';

const standardFontDataUrl = join(dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/';
const fontBytes = new Uint8Array(readFileSync(new URL('../assets/pdf-fonts/FluentReadNotoSansSC-Regular.woff2', import.meta.url)));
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
        expect(texts.length).toBeGreaterThanOrEqual(2);
        expect(texts[0]).toContain('粗体旋转标题');
        expect(texts[0]).toContain('右对齐译文');
        expect(texts[0]).toContain('居中译文');
        expect(texts.slice(1).join('')).toContain('必定会溢出的中文译文完整尾部');
    });

    it('falls back cleanly per-page on missing glyphs, offline font, color sampler failure, no-overlay pages, and unstrippable streams', async () => {
        const source = await PDFDocument.create();
        const helv = await source.embedFont(StandardFonts.Helvetica);
        source.addPage([400, 600]).drawText('Protected only', {x: 40, y: 500, size: 12, font: helv});
        source.addPage([400, 600]).drawText('Emoji page', {x: 40, y: 500, size: 12, font: helv});
        const inlinePage = source.addPage([400, 600]);
        inlinePage.node.set(PDFName.of('Contents'), source.context.register(
            source.context.flateStream('BI /W 1 /H 1 /CS /G /BPC 8 ID \x00 EI', {}),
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
    });
});
