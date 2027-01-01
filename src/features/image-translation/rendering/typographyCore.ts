/**
 * @file src/features/image-translation/rendering/typographyCore.ts
 * 文件职责：为普通图片与漫画渲染提供共享的排版核心算法与真正的东亚竖排（vertical-rl）列排版/绘制能力。
 * 主要内容：提供共享行宽平衡评分、最低可读字号夹紧策略、东亚文本占比判定与竖排标点映射（如引号、括号、破折号、长音符），以及按从右到左分列、从上到下排字的 `layoutVerticalCjkText` 和两遍“先全描边、再全填充”的 `drawVerticalCjkText`，彻底解决竖排文本框被强行横排缩成极小碎字的问题。
 * 模块边界：无网络、无配置读取、无宿主 DOM 操作；绘制函数仅作用于调用方提供的 Canvas 2D 上下文。
 */

export const MIN_LEGIBLE_FONT_SIZE = 9;

const EAST_ASIAN_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01-\uff60]/u;
const VERTICAL_PUNCTUATION_MAP = new Map<string, string>([
    ['「', '﹁'], ['」', '﹂'],
    ['『', '﹃'], ['』', '﹄'],
    ['（', '︵'], ['）', '︶'],
    ['(', '︵'], [')', '︶'],
    ['【', '︻'], ['】', '︼'],
    ['《', '︽'], ['》', '︾'],
    ['〈', '︿'], ['〉', '﹀'],
    ['〔', '︹'], ['〕', '︺'],
    ['［', '﹇'], ['］', '﹈'],
    ['[', '﹇'], [']', '﹈'],
    ['—', '︱'], ['–', '︱'],
    ['…', '⋮'],
]);
const ROTATED_VERTICAL_GLYPHS = new Set(['ー', 'ｰ', '~', '～', '-', '=']);
const PROHIBITED_COL_START = /^[，。、！？：；,.!?:;」』）】》〉〕］)\]}ーｰ…]+$/u;

export interface VerticalCjkGlyphPlacement {
    readonly glyph: string;
    readonly rotated: boolean;
    readonly x: number;
    readonly y: number;
}

export interface VerticalCjkLayout {
    readonly columns: readonly (readonly string[])[];
    readonly fontSize: number;
    readonly columnPitch: number;
    readonly charPitch: number;
    readonly fits: boolean;
}

export interface HorizontalLineBalanceStats {
    readonly max: number;
    readonly spread: number;
    readonly score: number;
}

/** 计算水平多行行宽离散度与末行孤字惩罚，供普通图与漫画排版共享。 */
export function computeHorizontalLineBalanceStats(widths: readonly number[]): HorizontalLineBalanceStats {
    if (!widths.length) return {max: 0, spread: 0, score: 0};
    let min = Infinity;
    let max = -Infinity;
    for (const value of widths) {
        if (value < min) min = value;
        if (value > max) max = value;
    }
    const spread = max - min;
    const last = widths[widths.length - 1];
    const widowPenalty = last < max * 0.45 ? (max * 0.45 - last) * 0.5 : 0;
    return {max, spread, score: spread + widowPenalty};
}

/** 结合最小可读字号门禁，判断字号是否过小或需要保留可读底线。 */
export function clampLegibleFontSize(
    computedSize: number,
    maxFontSize: number,
    minFloor = MIN_LEGIBLE_FONT_SIZE,
): number {
    if (!Number.isFinite(computedSize) || computedSize <= 0) return 0;
    if (!Number.isFinite(maxFontSize) || maxFontSize <= 0) return computedSize;
    const floor = Math.min(minFloor, maxFontSize);
    return Math.max(floor, Math.min(computedSize, maxFontSize));
}

/** 判断译文是否以东亚字符为主，适合采用竖排（vertical-rl）列布局。 */
export function isPredominantlyEastAsian(text: string): boolean {
    const compact = text.replace(/\s+/gu, '');
    if (!compact) return false;
    const chars = Array.from(compact);
    let eastAsian = 0;
    for (const ch of chars) {
        if (EAST_ASIAN_CHAR.test(ch)) eastAsian++;
    }
    return eastAsian * 2 >= chars.length;
}

/** 仅当原框标记为竖排、几何呈竖长形态且译文以东亚文字为主时启用真实竖排绘制。 */
export function shouldRenderVerticalCjk(
    text: string,
    width: number,
    height: number,
    vertical?: boolean,
): boolean {
    if (!vertical || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
    return height > width * 1.15 && isPredominantlyEastAsian(text);
}

/** 映射竖排专用标点或标记需要顺时针旋转 90° 的长音/连接符号。 */
export function mapVerticalGlyph(char: string): {readonly glyph: string; readonly rotated: boolean} {
    const mapped = VERTICAL_PUNCTUATION_MAP.get(char);
    if (mapped) return {glyph: mapped, rotated: false};
    if (ROTATED_VERTICAL_GLYPHS.has(char)) return {glyph: char, rotated: true};
    return {glyph: char, rotated: false};
}

function splitVerticalColumns(paragraphs: readonly string[], maxCharsPerColumn: number): string[][] {
    const columns: string[][] = [];
    const safeCap = Math.max(1, maxCharsPerColumn);
    for (const paragraph of paragraphs) {
        const glyphs = Array.from(paragraph.replace(/\s+/gu, ' ').trim());
        let current: string[] = [];
        for (const glyph of glyphs) {
            if (current.length >= safeCap && !PROHIBITED_COL_START.test(glyph)) {
                columns.push(current);
                current = [glyph];
                continue;
            }
            if (current.length >= safeCap + 1) {
                columns.push(current);
                current = [glyph];
                continue;
            }
            current.push(glyph);
        }
        columns.push(current);
    }
    return columns;
}

/**
 * 为竖排东亚文本计算从右到左（vertical-rl）的列布局与最大可容纳字号。
 * 使用二分搜索在有效尺寸内最大化字号，避免单列竖排框被横排压缩为不可读碎字。
 */
export function layoutVerticalCjkText(
    text: string,
    width: number,
    height: number,
    maxFontSize = Infinity,
    minFontSize = 6,
): VerticalCjkLayout {
    const normalized = text.replace(/\r\n?/gu, '\n').trim();
    if (!normalized || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return {columns: [], fontSize: 0, columnPitch: 0, charPitch: 0, fits: false};
    }
    const paragraphs = normalized.split('\n').map(part => part.trim()).filter(Boolean);
    const charStepRatio = 1.06;
    const colStepRatio = 1.18;
    const evaluate = (fontSize: number): VerticalCjkLayout => {
        const charPitch = fontSize * charStepRatio;
        const columnPitch = fontSize * colStepRatio;
        const maxChars = Math.max(1, Math.floor(height / charPitch));
        const columns = splitVerticalColumns(paragraphs, maxChars);
        const longestCol = columns.reduce((max, col) => Math.max(max, col.length), 0);
        const totalWidth = columns.length * columnPitch;
        const totalHeight = longestCol * charPitch;
        const fits = columns.length > 0 && totalWidth <= width + 0.5 && totalHeight <= height + 0.5;
        return {columns, fontSize, columnPitch, charPitch, fits};
    };

    const upperBound = Math.min(maxFontSize, width / colStepRatio, height / charStepRatio);
    if (!Number.isFinite(upperBound) || upperBound <= 0) {
        return {columns: [], fontSize: 0, columnPitch: 0, charPitch: 0, fits: false};
    }
    const largest = evaluate(upperBound);
    if (largest.fits) return largest;

    let low = Math.min(minFontSize, upperBound);
    let high = upperBound;
    let best = evaluate(low);
    if (!best.fits) {
        high = low;
        const totalChars = paragraphs.reduce((sum, part) => sum + Array.from(part.replace(/\s+/gu, ' ').trim()).length, 0);
        const areaBound = Math.sqrt((width * height) / (Math.max(1, totalChars) * charStepRatio * colStepRatio)) * 0.7;
        const colBound = width / (paragraphs.length * colStepRatio);
        low = Math.max(1, Math.min(low, areaBound, colBound));
        best = evaluate(low);
    }
    for (let i = 0; i < 12; i++) {
        const mid = (low + high) / 2;
        const candidate = evaluate(mid);
        if (candidate.fits) {
            best = candidate;
            low = mid;
        } else {
            high = mid;
        }
    }
    return best;
}

/** 计算竖排各字形的最终绘制坐标（从右到左分列，列内自上而下居中对齐）。 */
export function positionVerticalCjkGlyphs(
    layout: VerticalCjkLayout,
    bounds: {readonly left: number; readonly top: number; readonly width: number; readonly height: number},
): VerticalCjkGlyphPlacement[] {
    if (!layout.columns.length || layout.fontSize <= 0) return [];
    const totalWidth = layout.columns.length * layout.columnPitch;
    const longestCol = layout.columns.reduce((max, col) => Math.max(max, col.length), 0);
    const totalHeight = longestCol * layout.charPitch;
    const rightEdge = bounds.left + (bounds.width + totalWidth) / 2;
    const startY = bounds.top + Math.max(0, (bounds.height - totalHeight) / 2) + layout.charPitch / 2;
    const placements: VerticalCjkGlyphPlacement[] = [];
    for (let colIdx = 0; colIdx < layout.columns.length; colIdx++) {
        const col = layout.columns[colIdx];
        const x = rightEdge - (colIdx + 0.5) * layout.columnPitch;
        for (let rowIdx = 0; rowIdx < col.length; rowIdx++) {
            const {glyph, rotated} = mapVerticalGlyph(col[rowIdx]);
            placements.push({
                glyph,
                rotated,
                x,
                y: startY + rowIdx * layout.charPitch,
            });
        }
    }
    return placements;
}

/** 采用“先全描边、再全填充”两遍绘制竖排东亚文本，防止下字描边遮盖上字笔画。 */
export function drawVerticalCjkText(
    context: CanvasRenderingContext2D,
    layout: VerticalCjkLayout,
    bounds: {readonly left: number; readonly top: number; readonly width: number; readonly height: number},
    style: {
        readonly fontFamily: string;
        readonly fontWeight: number;
        readonly fill: string;
        readonly stroke?: string;
        readonly lineWidth?: number;
    },
): void {
    const placements = positionVerticalCjkGlyphs(layout, bounds);
    if (!placements.length) return;
    context.save();
    try {
        context.beginPath();
        context.rect(bounds.left, bounds.top, bounds.width, bounds.height);
        context.clip();
        context.font = `${style.fontWeight} ${layout.fontSize}px ${style.fontFamily}`;
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.lineJoin = 'round';
        context.miterLimit = 2;
        const drawPass = (strokePass: boolean) => {
            for (const item of placements) {
                if (item.rotated) {
                    context.save();
                    context.translate(item.x, item.y);
                    context.rotate(Math.PI / 2);
                    if (strokePass) context.strokeText(item.glyph, 0, 0);
                    else context.fillText(item.glyph, 0, 0);
                    context.restore();
                } else if (strokePass) {
                    context.strokeText(item.glyph, item.x, item.y);
                } else {
                    context.fillText(item.glyph, item.x, item.y);
                }
            }
        };
        if (style.stroke && style.lineWidth && style.lineWidth > 0) {
            context.strokeStyle = style.stroke;
            context.lineWidth = style.lineWidth;
            drawPass(true);
        }
        context.fillStyle = style.fill;
        drawPass(false);
    } finally {
        context.restore();
    }
}
