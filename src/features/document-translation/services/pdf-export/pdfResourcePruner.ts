/**
 * @file src/features/document-translation/services/pdf-export/pdfResourcePruner.ts
 * 文件职责：在矢量 PDF 导出复制源页资源字典前，按存活内容流实际引用的名称裁剪死字体、死图片与未用图形状态，并移除已无文字绘制的死 Tf 算子，消除纯译文与重排裁切产物中的冗余嵌入字体体积。
 * 主要内容：复用 pdfContentStrip 的纯词法扫描、资源引用收集与死 Tf 清理，仅将内容流中实际被存活文字/子表单/图形算子引用的条目通过共享 PDFObjectCopier 复制到输出文档，并支持递归改写嵌套 Form XObject 与继承父级资源字典；无法安全解析流时保守回退为全量复制。
 * 模块边界：仅操作 pdf-lib 内存字典/流对象与纯内容流分析模块，不涉及 DOM、Canvas、PDF.js 或网络 I/O。
 */
import {
    PDFDict,
    PDFName,
    PDFStream,
    type PDFDocument,
    type PDFObjectCopier,
} from 'pdf-lib';
import {
    collectPdfContentResourceRefs,
    stripUnusedFontOperators,
    tokenizePdfContentStream,
    type PdfContentResourceRefs,
    type PdfStrippedFormPatch,
} from '../../core/pdfContentStrip';

export interface PrunedPdfResourcesResult {
    resources: PDFDict;
    bytes: Uint8Array;
}

const name = (key: string) => PDFName.of(key);

const CATEGORY_MAP: ReadonlyArray<readonly [string, keyof PdfContentResourceRefs]> = [
    ['Font', 'fonts'],
    ['XObject', 'xObjects'],
    ['ExtGState', 'extGStates'],
    ['ColorSpace', 'colorSpaces'],
    ['Pattern', 'patterns'],
    ['Shading', 'shadings'],
    ['Properties', 'properties'],
];

function copyPatchedFormStream(
    sourcePdf: PDFDocument,
    outputPdf: PDFDocument,
    copier: PDFObjectCopier,
    original: PDFStream,
    patch: PdfStrippedFormPatch,
    inheritedSourceResources: PDFDict | undefined,
): ReturnType<PDFDocument['context']['register']> {
    const sourceFormResources = original.dict.lookupMaybe(name('Resources'), PDFDict) ?? inheritedSourceResources;
    const prunedForm = prunePdfResourcesForStream(
        sourcePdf,
        outputPdf,
        copier,
        sourceFormResources,
        patch.bytes,
        patch.nestedForms,
        inheritedSourceResources,
        patch.usedResources && patch.deadTfStripped
            ? {usedResources: patch.usedResources, deadTfStripped: true}
            : undefined,
    );
    const copiedDict = outputPdf.context.obj({});
    for (const [entryKey, rawValue] of original.dict.entries()) {
        const keyText = entryKey.decodeText();
        if (keyText === 'Filter' || keyText === 'DecodeParms' || keyText === 'Length' || keyText === 'Resources') continue;
        copiedDict.set(entryKey, copier.copy(rawValue));
    }
    copiedDict.set(name('Resources'), prunedForm.resources);
    return outputPdf.context.register(outputPdf.context.flateStream(
        prunedForm.bytes,
        Object.fromEntries(copiedDict.entries().map(([entryKey, value]) => [entryKey.decodeText(), value])),
    ));
}

/** 按存活内容流引用的资源名裁剪复制源 PDF 的 /Resources，并同步清理无存活绘制算子的死 Tf。 */
export function prunePdfResourcesForStream(
    sourcePdf: PDFDocument,
    outputPdf: PDFDocument,
    copier: PDFObjectCopier,
    sourceResources: PDFDict | undefined,
    contentBytes: Uint8Array,
    modifiedForms: ReadonlyMap<string, PdfStrippedFormPatch> = new Map(),
    inheritedSourceResources?: PDFDict,
    precomputed?: {usedResources: PdfContentResourceRefs; deadTfStripped: true},
): PrunedPdfResourcesResult {
    const effectiveSource = sourceResources ?? inheritedSourceResources;
    if (!effectiveSource) return {resources: outputPdf.context.obj({}), bytes: contentBytes};
    let refs: PdfContentResourceRefs;
    let cleanedBytes: Uint8Array;
    if (precomputed) {
        refs = precomputed.usedResources;
        cleanedBytes = contentBytes;
    } else {
        const statements = tokenizePdfContentStream(contentBytes);
        if (!statements) return {resources: copier.copy(effectiveSource), bytes: contentBytes};
        refs = collectPdfContentResourceRefs(statements);
        cleanedBytes = stripUnusedFontOperators(contentBytes, statements, refs.fonts);
    }
    const pruned = outputPdf.context.obj({});
    const procSet = effectiveSource.get(name('ProcSet'));
    if (procSet) pruned.set(name('ProcSet'), copier.copy(procSet));

    for (const [dictKey, refField] of CATEGORY_MAP) {
        const wanted = refs[refField];
        if (!wanted.size) continue;
        const sourceSub = effectiveSource.lookupMaybe(name(dictKey), PDFDict);
        if (!sourceSub) continue;
        const destSub = outputPdf.context.obj({});
        let keptCount = 0;
        for (const [entryKey, rawValue] of sourceSub.entries()) {
            const entryName = entryKey.decodeText();
            if (!wanted.has(entryName)) continue;
            if (dictKey === 'XObject') {
                const patch = modifiedForms.get(entryName);
                if (patch) {
                    const sourceStream = sourcePdf.context.lookup(rawValue, PDFStream);
                    destSub.set(entryKey, copyPatchedFormStream(
                        sourcePdf,
                        outputPdf,
                        copier,
                        sourceStream,
                        patch,
                        effectiveSource,
                    ));
                    keptCount += 1;
                    continue;
                }
            }
            destSub.set(entryKey, copier.copy(rawValue));
            keptCount += 1;
        }
        if (keptCount > 0) pruned.set(name(dictKey), destSub);
    }
    return {resources: pruned, bytes: cleanedBytes};
}
