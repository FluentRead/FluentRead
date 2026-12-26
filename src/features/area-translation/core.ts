/**
 * @file src/features/area-translation/core.ts
 * 文件职责：提供圈选翻译不依赖浏览器 API 的拖拽矩形规范化与最小可用尺寸判断，并单向再导出图片翻译协议中的截图裁剪几何契约。
 * 主要内容：定义 AreaPoint，导出 normalizeAreaRect 与 isUsableAreaRect，并从 image-translation/protocol 再导出 AreaRect、AreaTranslationSelection、ImageCropRect 与 areaRectToImageCrop。
 * 模块边界：该模块保持纯函数与纯类型，不读取 DOM、配置或图片内容；触发快捷键归 core/config/areaTranslation，事件监听属于 UI，跨 feature 几何裁剪契约由 image-translation 统一拥有。
 */
export {
    areaRectToImageCrop,
    type AreaRect,
    type AreaTranslationSelection,
    type ImageCropRect,
} from '@/src/features/image-translation/protocol';
import type {AreaRect} from '@/src/features/image-translation/protocol';

export interface AreaPoint {
    x: number;
    y: number;
}

function finiteOrZero(value: number): number {
    return Number.isFinite(value) ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** 将拖拽起点和终点规范化为不超出视口的矩形。 */
export function normalizeAreaRect(start: AreaPoint, end: AreaPoint, viewport: { width: number; height: number }): AreaRect {
    const viewportWidth = Math.max(1, finiteOrZero(viewport.width));
    const viewportHeight = Math.max(1, finiteOrZero(viewport.height));
    const startX = finiteOrZero(start.x);
    const startY = finiteOrZero(start.y);
    const endX = finiteOrZero(end.x);
    const endY = finiteOrZero(end.y);
    const left = clamp(Math.min(startX, endX), 0, viewportWidth);
    const top = clamp(Math.min(startY, endY), 0, viewportHeight);
    const right = clamp(Math.max(startX, endX), 0, viewportWidth);
    const bottom = clamp(Math.max(startY, endY), 0, viewportHeight);

    return {
        left,
        top,
        width: Math.max(0, right - left),
        height: Math.max(0, bottom - top),
    };
}

export function isUsableAreaRect(rect: AreaRect, minimumSize = 12): boolean {
    return Number.isFinite(rect.left)
        && Number.isFinite(rect.top)
        && Number.isFinite(rect.width)
        && Number.isFinite(rect.height)
        && rect.width >= minimumSize
        && rect.height >= minimumSize;
}
