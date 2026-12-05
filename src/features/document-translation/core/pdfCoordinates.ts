/**
 * @file src/features/document-translation/core/pdfCoordinates.ts
 * 文件职责：集中封装 PDF 页面内容坐标系（未旋转 canonical）与展示坐标系（display）之间的纯几何换算与边界裁剪。
 * 主要内容：提供旋转角归一化、内容宽高计算、规范坐标与展示坐标双向矩形映射、以及安全有限矩形裁剪，消除下游各模块重复手写 90/180/270 度交换分支。
 * 模块边界：无副作用纯几何模块，不依赖 DOM、Canvas、PDF.js 或 pdf-lib；供版面分析、阅读计划、块拟合、续页识别与导出层复用。
 */
import type {PdfDocumentPage} from './document';

export type PdfRotation = 0 | 90 | 180 | 270;

export interface PdfRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type PdfPageDimensions = Pick<PdfDocumentPage, 'width' | 'height' | 'rotation'>;

/** 将任意角度归一化为 PDF 支持的四个正交旋转角（0/90/180/270）。 */
export function normalizePdfRotation(rotation?: number): PdfRotation {
    if (typeof rotation !== 'number' || !Number.isFinite(rotation)) return 0;
    const normalized = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
    return normalized as PdfRotation;
}

/** 返回页面在内容坐标系（rotation=0）下的宽高；90/270 度页面交换展示宽高。 */
export function pdfContentDimensions(page: PdfPageDimensions): {width: number; height: number} {
    const rotation = normalizePdfRotation(page.rotation);
    const quarterTurn = rotation === 90 || rotation === 270;
    return {
        width: quarterTurn ? page.height : page.width,
        height: quarterTurn ? page.width : page.height,
    };
}

/** 将内容坐标系矩形映射到展示坐标系矩形（原点均为左上角，单位为 PDF 点）。 */
export function pdfCanonicalToDisplayRect(rect: PdfRect, page: PdfPageDimensions): PdfRect {
    const rotation = normalizePdfRotation(page.rotation);
    if (rotation === 90) return {x: page.width - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width};
    if (rotation === 180) return {x: page.width - rect.x - rect.width, y: page.height - rect.y - rect.height, width: rect.width, height: rect.height};
    if (rotation === 270) return {x: rect.y, y: page.height - rect.x - rect.width, width: rect.height, height: rect.width};
    return {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
}

/** 将展示坐标系矩形反向映射回内容坐标系矩形（原点均为左上角，单位为 PDF 点）。 */
export function pdfDisplayToCanonicalRect(rect: PdfRect, page: PdfPageDimensions): PdfRect {
    const rotation = normalizePdfRotation(page.rotation);
    if (rotation === 90) return {x: rect.y, y: page.width - rect.x - rect.width, width: rect.height, height: rect.width};
    if (rotation === 180) return {x: page.width - rect.x - rect.width, y: page.height - rect.y - rect.height, width: rect.width, height: rect.height};
    if (rotation === 270) return {x: page.height - rect.y - rect.height, y: rect.x, width: rect.height, height: rect.width};
    return {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
}

/** 将矩形裁剪到 [0, width] × [0, height]；非有限值或空面积返回 undefined。 */
export function pdfClampRect(rect: PdfRect, width: number, height: number): PdfRect | undefined {
    if (![rect.x, rect.y, rect.width, rect.height, width, height].every(Number.isFinite)) return undefined;
    const x = Math.max(0, rect.x);
    const y = Math.max(0, rect.y);
    const right = Math.min(width, rect.x + rect.width);
    const bottom = Math.min(height, rect.y + rect.height);
    if (right <= x || bottom <= y) return undefined;
    return {x, y, width: right - x, height: bottom - y};
}

/** 将内容坐标矩形裁剪到页面内容边界内。 */
export function pdfClipPageRect(rect: PdfRect, page: PdfPageDimensions): PdfRect | undefined {
    const {width, height} = pdfContentDimensions(page);
    return pdfClampRect(rect, width, height);
}
