/**
 * @file src/features/document-translation/services/pdf-export/pdfExportPresets.ts
 * 文件职责：定义 PDF 导出的体积/清晰度预设、页码范围筛选、单块缺字微图回退端口、扫描页背景修复端口及重排紧凑区域裁剪协议。
 * 主要内容：提供 compact / balanced / high-fidelity 三档光栅预算与 JPEG 质量配置、安全的 1-based 页码范围过滤函数，以及与 binaryShared 契约兼容的扩展导出选项类型。
 * 模块边界：纯契约与无副作用配置解析模块，不依赖 pdf-lib、PDF.js、Canvas 或浏览器 DOM。
 */
import type {PdfDocumentBlock} from '../../core/document';
import type {PdfRgbColor} from '../../core/pdfContentStrip';
import type {CreateDocumentDownloadOptions, PdfRasterTextItem} from '../binaryShared';

export type PdfExportQualityPreset = 'compact' | 'balanced' | 'high-fidelity';

export interface PdfPageRange {
    start: number;
    end: number;
}

export interface PdfExportRasterBudget {
    maxScale: number;
    minScale: number;
    targetWidth: number;
    maxPixels: number;
    jpegQuality: number;
}

export interface PdfBlockRasterPatchInput {
    text: string;
    width: number;
    height: number;
    fontSize: number;
    lineHeight: number;
    fontWeight: 400 | 600 | 700;
    fontFamily: string;
    textAlign: 'left' | 'center' | 'right';
    blockKind?: PdfDocumentBlock['kind'];
    textAngle?: number;
    foreground: PdfRgbColor;
    background?: PdfRgbColor;
    qualityPreset?: PdfExportQualityPreset;
    signal?: AbortSignal;
}

export interface PdfBlockRasterPatchResult {
    data: Uint8Array;
    format: 'png' | 'jpeg';
    textItems: PdfRasterTextItem[];
    overflow?: boolean;
}

export type PdfBlockRasterizer = (input: PdfBlockRasterPatchInput) => Promise<PdfBlockRasterPatchResult>;

export interface PdfBackgroundRepairInput {
    pageNumber: number;
    rotation?: 0 | 90 | 180 | 270;
    width: number;
    height: number;
    sourceBytes: Uint8Array;
    blocks: ReadonlyArray<{
        x: number;
        y: number;
        width: number;
        height: number;
        eraseRects?: ReadonlyArray<{x: number; y: number; width: number; height: number}>;
    }>;
    qualityPreset?: PdfExportQualityPreset;
    signal?: AbortSignal;
}

export interface PdfBackgroundRepairPatch {
    blockIndex?: number;
    x: number;
    y: number;
    width: number;
    height: number;
    data: Uint8Array;
    format: 'png' | 'jpeg';
    foreground?: readonly [number, number, number];
}

export type PdfBackgroundRepairer = (input: PdfBackgroundRepairInput) => Promise<PdfBackgroundRepairPatch[]>;

export interface PdfReadingRegionCrop {
    bytes: Uint8Array;
    format?: 'png' | 'jpeg';
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface PdfExportExtendedOptions extends CreateDocumentDownloadOptions {
    pdfQualityPreset?: PdfExportQualityPreset;
    pdfPageRange?: PdfPageRange;
    pdfIncludeAnnotations?: boolean;
    pdfBlockRasterizer?: PdfBlockRasterizer;
    pdfBackgroundRepairer?: PdfBackgroundRepairer;
    pdfFallbackFontLoaders?: ReadonlyArray<(signal?: AbortSignal) => Promise<Uint8Array>>;
}

const PRESET_BUDGETS: Readonly<Record<PdfExportQualityPreset, PdfExportRasterBudget>> = {
    compact: {
        maxScale: 2.0,
        minScale: 1.35,
        targetWidth: 1200,
        maxPixels: 2_800_000,
        jpegQuality: 0.75,
    },
    balanced: {
        maxScale: 2.4,
        minScale: 1.6,
        targetWidth: 1500,
        maxPixels: 4_200_000,
        jpegQuality: 0.82,
    },
    'high-fidelity': {
        maxScale: 2.8,
        minScale: 1.8,
        targetWidth: 1680,
        maxPixels: 5_500_000,
        jpegQuality: 0.88,
    },
};

export function resolvePdfExportRasterBudget(preset: PdfExportQualityPreset = 'balanced'): PdfExportRasterBudget {
    return PRESET_BUDGETS[preset] ?? PRESET_BUDGETS.balanced;
}

export function filterPdfPagesByRange<T extends {pageNumber: number}>(
    pages: readonly T[],
    range?: PdfPageRange,
): T[] {
    if (!range) return [...pages];
    const start = Math.max(1, Math.floor(Math.min(range.start, range.end)));
    const end = Math.max(start, Math.floor(Math.max(range.start, range.end)));
    const filtered = pages.filter(page => page.pageNumber >= start && page.pageNumber <= end);
    return filtered.length ? filtered : [...pages];
}
