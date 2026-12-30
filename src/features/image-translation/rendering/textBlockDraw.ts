/**
 * @file src/features/image-translation/rendering/textBlockDraw.ts
 * 文件职责：为图片翻译实时合成层、离屏导出画布与混合渲染计划提供唯一权威的文本块绘制纯辅助实现，彻底消除实时叠加与导出画面之间的字号、描边和垂直对齐偏差。
 * 主要内容：导出结构兼容 sceneIr 与 hybridCompositor 的 DrawableRenderTextBlock 契约以及 drawSingleRenderTextBlock、drawRenderTextBlocks 两个函数；统一采用 middle 文本基线、矩形裁切框、两遍先描边后填充顺序、按 fontFamily 回退至 resolveImageFontFamily 的字体栈及细描边宽度，并对多行 preserveHighlight 段落执行首行顶对齐以防止译文漂移出高亮色带。
 * 模块边界：仅通过类型依赖 sceneIr 并复用 harmonization.resolveImageFontFamily；无 DOM 挂载、无网络请求、无全局状态，仅作用于调用方传入的 2D 渲染上下文。
 */
import type {RenderTextBlock} from '../core/sceneIr';
import {getImageTextDirection} from '../textBoundary';
import {resolveImageFontFamily} from './harmonization';

/** 兼容 RenderTextBlock、renderPlan 与 hybridCompositor 的可绘制文本块结构契约。 */
export interface DrawableRenderTextBlock extends RenderTextBlock {
    readonly sourceText?: string;
    readonly drawStroke?: boolean;
    readonly lines?: readonly string[];
    readonly fontFamily?: string;
    readonly strokeWidth?: number;
}

/** 支持浏览器主线程 Canvas 2D 与 Worker OffscreenCanvas 2D 的上下文类型。 */
export type TextBlockDrawContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** 使用统一的裁切、字体栈、细描边与高亮首行顶对齐规则绘制单个渲染文本块。 */
export function drawSingleRenderTextBlock(
    ctx: TextBlockDrawContext,
    block: DrawableRenderTextBlock,
): void {
    if (!Number.isFinite(block.fontSize) || block.fontSize <= 0) return;
    const lines = block.lines !== undefined
        ? block.lines
        : block.text
            ? [block.text]
            : [];
    if (lines.length === 0) return;

    const boxWidth = Math.max(1, block.bbox.x1 - block.bbox.x0);
    const boxHeight = Math.max(1, block.bbox.y1 - block.bbox.y0);
    const fontFamily = block.fontFamily ?? resolveImageFontFamily(block.fontStyle);
    const lineHeight = block.lineHeight > 0 ? block.lineHeight : block.fontSize * 1.25;
    const shouldStroke = Boolean(block.strokeColor)
        && (block.drawStroke === true || block.drawStroke === undefined);

    ctx.save();
    try {
        ctx.beginPath();
        ctx.rect(block.bbox.x0, block.bbox.y0, boxWidth, boxHeight);
        ctx.clip();
        ctx.font = `${block.fontWeight} ${block.fontSize}px ${fontFamily}`;
        ctx.direction = getImageTextDirection(lines.join('\n'));
        ctx.textAlign = block.align;
        ctx.textBaseline = 'middle';

        const anchorX = block.align === 'left'
            ? block.bbox.x0
            : block.align === 'right'
                ? block.bbox.x1
                : block.bbox.x0 + boxWidth * 0.5;
        // 顶对齐文章多行正文与高亮保留段落均固定首行垂直中心与框顶对齐，避免行数变化引起漂移。
        const startY = (block.verticalAlign === 'top' || (block.preserveHighlight && lines.length > 1))
            ? block.bbox.y0 + lineHeight * 0.5
            : block.bbox.y0 + (boxHeight - lineHeight * lines.length) * 0.5 + lineHeight * 0.5;

        if (shouldStroke && block.strokeColor) {
            ctx.strokeStyle = block.strokeColor;
            ctx.lineWidth = block.strokeWidth !== undefined && block.strokeWidth > 0
                ? block.strokeWidth
                : Math.max(0.35, block.fontSize * 0.04);
            ctx.lineJoin = 'round';
            for (let i = 0; i < lines.length; i += 1) {
                ctx.strokeText(lines[i], anchorX, startY + i * lineHeight);
            }
        }

        ctx.fillStyle = block.color;
        for (let i = 0; i < lines.length; i += 1) {
            ctx.fillText(lines[i], anchorX, startY + i * lineHeight);
        }
    } finally {
        ctx.restore();
    }
}

/** 按顺序绘制渲染计划中的所有文本块。 */
export function drawRenderTextBlocks(
    ctx: TextBlockDrawContext,
    blocks: readonly DrawableRenderTextBlock[],
): void {
    for (const block of blocks) {
        drawSingleRenderTextBlock(ctx, block);
    }
}
