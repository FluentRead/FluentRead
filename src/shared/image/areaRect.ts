/**
 * @file src/shared/image/areaRect.ts
 * 文件职责：提供圈选翻译与图片翻译共享的纯几何选区矩形类型及视口到像素的裁剪映射算法，消除跨 feature 的协议传递依赖。
 * 主要内容：定义 AreaRect、AreaTranslationSelection 与 ImageCropRect 类型，并导出纯函数 areaRectToImageCrop，将 CSS 视口坐标安全钳制并映射到截图实际像素坐标。
 * 模块边界：仅包含无状态纯类型与纯数学计算，零运行时导入；不访问 DOM、Canvas、配置、网络、webextension-polyfill 或任何 feature/app 模块，供 Worker、内容脚本、后台与 Offscreen 安全共享。
 */
export interface AreaRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface AreaTranslationSelection extends AreaRect {
    viewportWidth: number;
    viewportHeight: number;
}

export interface ImageCropRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

function finiteOrZero(value: number): number {
    return Number.isFinite(value) ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

/** 将 CSS 视口坐标映射到 captureVisibleTab 返回的像素坐标。 */
export function areaRectToImageCrop(
    selection: AreaTranslationSelection,
    imageWidth: number,
    imageHeight: number,
): ImageCropRect {
    const sourceWidth = Math.max(1, Math.floor(imageWidth));
    const sourceHeight = Math.max(1, Math.floor(imageHeight));
    const viewportWidth = Math.max(1, finiteOrZero(selection.viewportWidth));
    const viewportHeight = Math.max(1, finiteOrZero(selection.viewportHeight));
    const scaleX = sourceWidth / viewportWidth;
    const scaleY = sourceHeight / viewportHeight;
    const left = clamp(Math.floor(selection.left * scaleX), 0, sourceWidth - 1);
    const top = clamp(Math.floor(selection.top * scaleY), 0, sourceHeight - 1);
    const right = clamp(Math.ceil((selection.left + selection.width) * scaleX), left + 1, sourceWidth);
    const bottom = clamp(Math.ceil((selection.top + selection.height) * scaleY), top + 1, sourceHeight);

    return {
        left,
        top,
        width: Math.max(1, right - left),
        height: Math.max(1, bottom - top),
    };
}
