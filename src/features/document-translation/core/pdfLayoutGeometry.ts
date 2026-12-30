/**
 * @file src/features/document-translation/core/pdfLayoutGeometry.ts
 *
 * 文件职责：封装 PDF 版面分析共用的几何矩形运算、变换矩阵提取、字形拼接及中日韩/英文可读文本分类辅助函数。
 * 主要内容：导出 PdfLayoutAtom、PdfGraphicsShape、PdfGraphicsOperators、PdfLayoutBlock、LayoutLine 类型，extractPdfGraphicsShapes 图形算子解析，joinPdfSourceLines 行拼接，以及矩形合并、覆盖与文本可读性判定工具。
 * 模块边界：无浏览器依赖的纯几何与文本规则模块，供 pdfLineGrouping、pdfRegionsAndMath 与 pdfLayoutAnalysis 共享，不加载 PDF.js 或触碰 DOM。
 */

import type {PdfDocumentBlock, PdfDocumentLine, PdfDocumentRun} from './document';

export type Rectangle = Pick<PdfDocumentRun, 'x' | 'y' | 'width' | 'height'>;
export type Matrix = readonly number[];

export interface PdfLayoutAtom extends PdfDocumentRun {
    fontSize: number;
    baseline: number;
    fontFamily: string;
    layoutFontSize?: number;
}

export interface PdfGraphicsShape extends Rectangle {
    kind: 'image' | 'form' | 'path';
}

export interface PdfGraphicsOperators {
    fnArray: readonly number[];
    argsArray: readonly unknown[];
}

export interface PdfLayoutBlock extends Omit<PdfDocumentBlock, 'segmentIndex'> {
    source: string;
}

export interface LayoutLine extends PdfDocumentLine {
    baseline: number;
    fontSize: number;
    fontFamily: string;
    runs: PdfLayoutAtom[];
}

const identity = [1, 0, 0, 1, 0, 0];
export const largeOperator = /^[∫∬∭∮∯∰∑∏⋃⋂]$/u;

export const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] || 10;
};

export const right = (box: Rectangle) => box.x + box.width;
export const bottom = (box: Rectangle) => box.y + box.height;

export const union = (a: Rectangle, b: Rectangle): Rectangle => {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return {x, y, width: Math.max(right(a), right(b)) - x, height: Math.max(bottom(a), bottom(b)) - y};
};

export const overlaps = (a: Rectangle, b: Rectangle, padding = 0) =>
    a.x <= right(b) + padding && right(a) + padding >= b.x
    && a.y <= bottom(b) + padding && bottom(a) + padding >= b.y;

const multiply = (a: Matrix, b: Matrix): number[] => [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
];

/** 零分配标量四角仿射包围盒变换，避免热路径内创建临时点数组与展开参数。 */
function transformedBoxScalar(
    m0: number,
    m1: number,
    m2: number,
    m3: number,
    m4: number,
    m5: number,
    bx0: number,
    by0: number,
    bx1: number,
    by1: number,
): Rectangle {
    const x0 = m0 * bx0 + m2 * by0 + m4;
    const y0 = m1 * bx0 + m3 * by0 + m5;
    const x1 = m0 * bx1 + m2 * by0 + m4;
    const y1 = m1 * bx1 + m3 * by0 + m5;
    const x2 = m0 * bx0 + m2 * by1 + m4;
    const y2 = m1 * bx0 + m3 * by1 + m5;
    const x3 = m0 * bx1 + m2 * by1 + m4;
    const y3 = m1 * bx1 + m3 * by1 + m5;
    const minX = Math.min(x0, x1, x2, x3);
    const minY = Math.min(y0, y1, y2, y3);
    return {
        x: minX,
        y: minY,
        width: Math.max(x0, x1, x2, x3) - minX,
        height: Math.max(y0, y1, y2, y3) - minY,
    };
}

function clipped(box: Rectangle, width: number, height: number): Rectangle | undefined {
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) return;
    const x = Math.max(0, box.x);
    const y = Math.max(0, box.y);
    const result = {x, y, width: Math.min(width, right(box)) - x, height: Math.min(height, bottom(box)) - y};
    return result.width >= 0 && result.height >= 0 ? result : undefined;
}

/**
 * 基于 Y 轴排序与隐式子树最大底边的平面数组区间索引。
 * 查询任意纵带 [minY, maxY] 仅需 O(log G + k)，即使包含整页外框也不退化。
 */
export class PdfYIntervalIndex<T extends Rectangle> {
    private readonly items: readonly T[];
    private readonly maxBottoms: Float64Array;

    constructor(items: readonly T[]) {
        const sorted = items.length > 1 ? [...items].sort((a, b) => a.y - b.y || bottom(a) - bottom(b)) : items.slice();
        this.items = sorted;
        this.maxBottoms = new Float64Array(sorted.length);
        if (sorted.length > 0) this.build(0, sorted.length - 1);
    }

    private build(lo: number, hi: number): number {
        const mid = (lo + hi) >>> 1;
        let maxBottom = bottom(this.items[mid]);
        if (lo < mid) {
            const leftMax = this.build(lo, mid - 1);
            if (leftMax > maxBottom) maxBottom = leftMax;
        }
        if (mid < hi) {
            const rightMax = this.build(mid + 1, hi);
            if (rightMax > maxBottom) maxBottom = rightMax;
        }
        this.maxBottoms[mid] = maxBottom;
        return maxBottom;
    }

    queryY(minY: number, maxY: number): T[] {
        const out: T[] = [];
        if (this.items.length > 0) this.visit(0, this.items.length - 1, minY, maxY, out);
        return out;
    }

    hasOverlapY(minY: number, maxY: number, predicate: (item: T) => boolean): boolean {
        return this.items.length > 0 && this.some(0, this.items.length - 1, minY, maxY, predicate);
    }

    private visit(lo: number, hi: number, minY: number, maxY: number, out: T[]): void {
        const mid = (lo + hi) >>> 1;
        if (this.maxBottoms[mid] < minY) return;
        if (lo < mid) this.visit(lo, mid - 1, minY, maxY, out);
        const item = this.items[mid];
        if (item.y <= maxY) {
            if (bottom(item) >= minY) out.push(item);
            if (mid < hi) this.visit(mid + 1, hi, minY, maxY, out);
        }
    }

    private some(lo: number, hi: number, minY: number, maxY: number, predicate: (item: T) => boolean): boolean {
        const mid = (lo + hi) >>> 1;
        if (this.maxBottoms[mid] < minY) return false;
        if (lo < mid && this.some(lo, mid - 1, minY, maxY, predicate)) return true;
        const item = this.items[mid];
        if (item.y <= maxY) {
            if (bottom(item) >= minY && predicate(item)) return true;
            if (mid < hi && this.some(mid + 1, hi, minY, maxY, predicate)) return true;
        }
        return false;
    }
}

export interface PdfClippedTextOccurrence {
    text: string;
    x: number;
    y: number;
}

export interface PdfOperatorScanOptions {
    includeGraphics?: boolean;
    includeClippedText?: boolean;
    /** 融合扫描期间按当前字体派发 showText 字形数组，避免 pdfMathGlyphStyles 对算子表二次遍历。 */
    onShowText?: (fontName: string, glyphs: readonly unknown[]) => void;
}

export interface PdfOperatorArtifacts {
    shapes: PdfGraphicsShape[];
    clippedText: PdfClippedTextOccurrence[];
}

const isArrayLikeNumbers = (value: unknown): value is ArrayLike<number> =>
    Array.isArray(value) || ArrayBuffer.isView(value);

const readOperatorMatrix = (args: readonly unknown[]): ArrayLike<number> | undefined =>
    args.length >= 6 ? (args as ArrayLike<number>)
        : isArrayLikeNumbers(args[0]) && args[0].length >= 6 ? args[0] : undefined;

const isValidOperatorBbox = (bounds: unknown): bounds is ArrayLike<number> =>
    isArrayLikeNumbers(bounds) && bounds.length >= 4
    && [bounds[0], bounds[1], bounds[2], bounds[3]].every(value => typeof value === 'number' && Number.isFinite(value))
    && (bounds[2] !== bounds[0] || bounds[3] !== bounds[1]);

const intersectRect = (a: Rectangle, b: Rectangle): Rectangle => {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    return {x, y, width: Math.max(0, Math.min(right(a), right(b)) - x), height: Math.max(0, Math.min(bottom(a), bottom(b)) - y)};
};

/**
 * 单遍融合扫描 PDF.js 操作算子表：一次 CTM 堆栈推演同步提取图形包围盒、Form XObject 裁切文字与数学字形回调。
 * 使用扁平标量堆栈与脏标记缓存 viewport × CTM，消除三次独立遍历及每条算子的临时数组分配。
 */
export function extractPdfOperatorArtifacts(
    list: PdfGraphicsOperators,
    ops: Record<string, number>,
    viewport: {width: number; height: number; transform: Matrix},
    options: PdfOperatorScanOptions = {},
): PdfOperatorArtifacts {
    const includeGraphics = options.includeGraphics !== false;
    const includeClippedText = options.includeClippedText !== false;
    const onShowText = options.onShowText;
    const vt = viewport.transform;
    const v0 = vt[0], v1 = vt[1], v2 = vt[2], v3 = vt[3], v4 = vt[4], v5 = vt[5];

    let m0 = 1, m1 = 0, m2 = 0, m3 = 1, m4 = 0, m5 = 0;
    let f0 = v0, f1 = v1, f2 = v2, f3 = v3, f4 = v4, f5 = v5;
    let fullDirty = false;
    const matrixStack: number[] = [];

    let formClip: Rectangle | undefined;
    const clipStack: Array<Rectangle | undefined> = [];
    let textMatrix = [...identity];
    let textLineMatrix = [...identity];
    let leading = 0;

    let font = '';
    const fontStack: string[] = [];

    let path: Rectangle | undefined;
    const shapes: PdfGraphicsShape[] = [];
    const clippedText: PdfClippedTextOccurrence[] = [];

    const ensureFull = () => {
        if (!fullDirty) return;
        f0 = v0 * m0 + v2 * m1;
        f1 = v1 * m0 + v3 * m1;
        f2 = v0 * m2 + v2 * m3;
        f3 = v1 * m2 + v3 * m3;
        f4 = v0 * m4 + v2 * m5 + v4;
        f5 = v1 * m4 + v3 * m5 + v5;
        fullDirty = false;
    };
    const mulCtm = (b: ArrayLike<number>) => {
        const b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3], b4 = b[4], b5 = b[5];
        const nm0 = m0 * b0 + m2 * b1;
        const nm1 = m1 * b0 + m3 * b1;
        const nm2 = m0 * b2 + m2 * b3;
        const nm3 = m1 * b2 + m3 * b3;
        const nm4 = m0 * b4 + m2 * b5 + m4;
        const nm5 = m1 * b4 + m3 * b5 + m5;
        m0 = nm0; m1 = nm1; m2 = nm2; m3 = nm3; m4 = nm4; m5 = nm5;
        fullDirty = true;
    };
    const addShape = (kind: PdfGraphicsShape['kind'], box: Rectangle) => {
        const valid = clipped(box, viewport.width, viewport.height);
        if (valid && (valid.width > 0 || valid.height > 0)) shapes.push({...valid, kind});
    };
    const boxFor = (bx0: number, by0: number, bx1: number, by1: number): Rectangle => {
        ensureFull();
        return transformedBoxScalar(f0, f1, f2, f3, f4, f5, bx0, by0, bx1, by1);
    };

    const opSave = ops.save;
    const opRestore = ops.restore;
    const opFormBegin = ops.paintFormXObjectBegin;
    const opFormEnd = ops.paintFormXObjectEnd;
    const opTransform = ops.transform;
    const opSetFont = ops.setFont;
    const opShowText = ops.showText;
    const opShowSpacedText = ops.showSpacedText;
    const opPaintImage = ops.paintImageXObject;
    const opPaintInlineImage = ops.paintInlineImageXObject;
    const opPaintMask = ops.paintImageMaskXObject;
    const opConstructPath = ops.constructPath;
    const opEndPath = ops.endPath;
    const opBeginText = ops.beginText;
    const opSetTextMatrix = ops.setTextMatrix;
    const opSetLeading = ops.setLeading;
    const opMoveText = ops.moveText;
    const opSetLeadingMoveText = ops.setLeadingMoveText;
    const opNextLine = ops.nextLine;
    const paintsPath = includeGraphics
        ? new Set([ops.stroke, ops.closeStroke, ops.fill, ops.eoFill, ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke])
        : null;

    const fnArray = list.fnArray;
    const argsArray = list.argsArray;
    for (let index = 0; index < fnArray.length; index += 1) {
        const fn = fnArray[index];
        const args = argsArray[index] as any[] | null;
        if (fn === opSave || fn === opFormBegin) {
            matrixStack.push(m0, m1, m2, m3, m4, m5);
            if (includeClippedText) clipStack.push(formClip);
            if (onShowText) fontStack.push(font);
            if (fn === opFormBegin && args) {
                if (isArrayLikeNumbers(args[0]) && args[0].length >= 6) mulCtm(args[0]);
                if (isValidOperatorBbox(args[1])) {
                    const box = boxFor(args[1][0], args[1][1], args[1][2], args[1][3]);
                    if (includeGraphics) addShape('form', box);
                    if (includeClippedText) formClip = formClip ? intersectRect(formClip, box) : box;
                }
            }
        } else if (fn === opRestore || fn === opFormEnd) {
            if (matrixStack.length >= 6) {
                m5 = matrixStack.pop()!;
                m4 = matrixStack.pop()!;
                m3 = matrixStack.pop()!;
                m2 = matrixStack.pop()!;
                m1 = matrixStack.pop()!;
                m0 = matrixStack.pop()!;
            } else {
                m0 = 1; m1 = 0; m2 = 0; m3 = 1; m4 = 0; m5 = 0;
            }
            fullDirty = true;
            if (includeClippedText) formClip = clipStack.pop();
            if (onShowText) font = fontStack.pop() ?? font;
        } else if (fn === opTransform && args) {
            const tm = readOperatorMatrix(args);
            if (tm) mulCtm(tm);
        } else if (onShowText && fn === opSetFont && args) {
            font = args[0];
        } else if (includeGraphics && (fn === opPaintImage || fn === opPaintInlineImage || fn === opPaintMask)) {
            addShape('image', boxFor(0, 0, 1, 1));
        } else if (includeGraphics && fn === opConstructPath && args) {
            // PDF.js 6 combines construction and painting; older operator fixtures keep them separate.
            if (typeof args[0] === 'number') {
                if (args[2] && paintsPath!.has(args[0])) addShape('path', boxFor(args[2][0], args[2][1], args[2][2], args[2][3]));
            } else if (args[2]) {
                const next = boxFor(args[2][0], args[2][1], args[2][2], args[2][3]);
                path = path ? union(path, next) : next;
            }
        } else if (paintsPath && paintsPath.has(fn)) {
            if (path) addShape('path', path);
            path = undefined;
        } else if (includeGraphics && fn === opEndPath) {
            path = undefined;
        } else if (includeClippedText && fn === opBeginText) {
            textMatrix = [...identity];
            textLineMatrix = [...identity];
        } else if (includeClippedText && fn === opSetTextMatrix && args) {
            const tm = readOperatorMatrix(args);
            if (tm) {
                textMatrix = [tm[0], tm[1], tm[2], tm[3], tm[4], tm[5]];
                textLineMatrix = [...textMatrix];
            }
        } else if (includeClippedText && fn === opSetLeading && args && typeof args[0] === 'number') {
            leading = args[0];
        } else if (includeClippedText && fn === opMoveText && args && args.length >= 2) {
            const next = multiply(textLineMatrix, [1, 0, 0, 1, args[0], args[1]]);
            textLineMatrix = next;
            textMatrix = [...next];
        } else if (includeClippedText && fn === opSetLeadingMoveText && args && args.length >= 2) {
            leading = -args[1];
            const next = multiply(textLineMatrix, [1, 0, 0, 1, args[0], args[1]]);
            textLineMatrix = next;
            textMatrix = [...next];
        } else if (includeClippedText && fn === opNextLine) {
            const next = multiply(textLineMatrix, [1, 0, 0, 1, 0, -leading]);
            textLineMatrix = next;
            textMatrix = [...next];
        } else if (fn === opShowText || (includeClippedText && fn === opShowSpacedText)) {
            if (onShowText && fn === opShowText && args && Array.isArray(args[0])) {
                onShowText(font, args[0]);
            }
            if (includeClippedText && formClip && args && Array.isArray(args[0])) {
                const text = args[0]
                    .map((glyph: any) => (glyph && typeof glyph.unicode === 'string' ? glyph.unicode : ''))
                    .join('')
                    .replace(/\u0000/gu, '')
                    .replace(/[\t\u00a0 ]+/gu, ' ')
                    .trim();
                if (!text) continue;
                ensureFull();
                const full0 = f0 * textMatrix[0] + f2 * textMatrix[1];
                const full1 = f1 * textMatrix[0] + f3 * textMatrix[1];
                const full2 = f0 * textMatrix[2] + f2 * textMatrix[3];
                const full3 = f1 * textMatrix[2] + f3 * textMatrix[3];
                const originX = f0 * textMatrix[4] + f2 * textMatrix[5] + f4;
                const originY = f1 * textMatrix[4] + f3 * textMatrix[5] + f5;
                // Keep unused locals folded without extra alloc
                void full0;
                void full1;
                const fontSize = Math.max(1, Math.hypot(full2, full3));
                const textTop = originY - fontSize;
                const textBottom = originY + fontSize * 0.25;
                const outsideVertical = textBottom < formClip.y - 2 || textTop > bottom(formClip) + 2;
                const outsideHorizontal = originX > right(formClip) + 2 || originX + fontSize * text.length < formClip.x - 2;
                if (outsideVertical || outsideHorizontal) {
                    clippedText.push({text, x: originX, y: originY});
                }
            }
        }
    }

    // CAD/散点图页面可能产出数千条极微小矢量路径；保留全部图像/表单与有效线框，过滤超密微粒路径避免后续 O(G²) 退化。
    const finalShapes = includeGraphics && shapes.length > 2000
        ? shapes.filter(shape => shape.kind !== 'path' || shape.width >= 3 || shape.height >= 3)
        : shapes;
    return {shapes: finalShapes, clippedText};
}

/** PDF.js 的 constructPath 已附带控制点包围盒；clip/endPath 本身不是可见图形。 */
export function extractPdfGraphicsShapes(
    list: PdfGraphicsOperators,
    ops: Record<string, number>,
    viewport: {width: number; height: number; transform: Matrix},
): PdfGraphicsShape[] {
    return extractPdfOperatorArtifacts(list, ops, viewport, {includeGraphics: true, includeClippedText: false}).shapes;
}

export function joinRuns(runs: readonly PdfLayoutAtom[], dir: 'ltr' | 'rtl' = 'ltr'): string {
    let text = '';
    let edge = dir === 'rtl' ? Infinity : -Infinity;
    for (const run of runs) {
        const gap = dir === 'rtl' ? edge - right(run) : run.x - edge;
        const spaceThreshold = run.fontSize < 6 ? Math.max(0.5, run.fontSize * 0.14) : Math.max(1.1, run.fontSize * 0.1);
        if (text && gap > spaceThreshold && !/[\s\-–—/]$/u.test(text) && !/^[,.;:!?，。；：！？)\]}]/u.test(run.text)) {
            text += ' ';
        }
        text += run.text;
        edge = dir === 'rtl' ? Math.min(edge, run.x) : Math.max(edge, right(run));
    }
    return text.replace(/\s+/gu, ' ').trim();
}

export const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
export const cjkGlyphs = new RegExp(`[${CJK}]`, 'gu');
export const cjkGlyph = new RegExp(`[${CJK}]`, 'u');
/** 以中日韩文字为主的一行：这些文字占去非空白字符的一半以上。 */
export const cjkLine = (text: string) => (text.match(cjkGlyphs)?.length ?? 0) * 2 >= text.replace(/\s/gu, '').length;
/** 上一行以中日韩文字或全角标点结尾、下一行以它们开头时，折行处不应补空格。 */
export const cjkLineEnd = new RegExp(`[${CJK}，。、；：！？（）《》“”]$`, 'u');
export const cjkLineStart = new RegExp(`^[${CJK}，。、；：！？（）《》“”]`, 'u');

/** 复用已确认同属一块的逐行原文拼接规则；人工 OCR 校对与首次解析使用同一文字契约。 */
export function joinPdfSourceLines(lines: readonly PdfDocumentLine[], kind?: PdfDocumentBlock['kind']): string {
    if (!lines.length) return '';
    const joined = lines.reduce((text, line, index) => {
        if (!text) return line.text;
        // 段落/分栏关联已确认两行同属一块；只有 URL 尾斜杠和带数字的路径首词共同确认续行，后续正文空白不变。
        const path = line.text.match(/^[A-Za-z0-9._~%/?#&=+-]+(?=\s|$)/u)?.[0];
        if (/(?:^|[\s(["'])https?:\/\/[^\s<>"'`，。、；：！？（）【】《》「」“”‘’]+\/$/u.test(lines[index - 1].text)
            && path?.includes('/') && /\d/u.test(path)) return text + line.text;
        return /[-‐‑\u00AD]$/u.test(text) && /^[a-z]/u.test(line.text) ? text.slice(0, -1) + line.text
            : cjkLineEnd.test(text) && cjkLineStart.test(line.text) ? text + line.text : `${text} ${line.text}`;
    }, '');
    // 标题末尾抬高的小字是脚注标记（☆、*、a），不属于标题文字。
    const lastLine = lines.at(-1)!;
    const runs = lastLine.runs ?? [];
    const mark = runs.at(-1) as PdfLayoutAtom;
    const marked = kind === 'heading' && runs.length > 1 && mark.fontSize <= lastLine.fontSize! * 0.8 && mark.baseline < lastLine.baseline! - lastLine.fontSize! * 0.15
        && /^[\p{L}\d*†‡⇑☆]{1,2}$/u.test(mark.text.trim()) && joined.endsWith(mark.text.trim());
    // 两端撑开排版的中文在每个字之间都留了空；逐字带空格的原文会被当成一串单字来翻译。
    const spaced = joined.match(/[\p{Script=Han}] (?=[\p{Script=Han}])/gu)?.length ?? 0;
    return (spaced >= 3 && spaced >= (joined.match(/[\p{Script=Han}]/gu)!.length - 1) * 0.6
        ? joined.replace(/(?<=[\p{Script=Han}，。、；：（）]) (?=[\p{Script=Han}，。、；：（）])/gu, '')
        : marked ? joined.slice(0, -mark.text.trim().length).trimEnd() : joined).replace(/\u00AD/gu, '');
}

/** 作者署名：以逗号分隔的多个“名 姓”，或带单位标记（上标字母、数字、星号等）的人名；只用 and 连接的两个词组更像标题，不算署名。 */
export const byline = /^(?=.*(?:,|[*†‡⇑]|\s[a-z\d]\b))(?:(?:\p{Lu}[\p{L}\p{M}.'’-]*\s+){1,3}\p{Lu}[\p{L}\p{M}'’-]+(?:\s*[a-z\d*†‡⇑](?:\s*,\s*[a-z\d*†‡⇑])*)?\s*(?:,|\band\b|&|$)\s*)+$/u;
export const affiliationLine = /^(?:Department|Faculty|School|University|Institute|College|Laboratory)\s+(?:of|for)\b|(?:\b(?:University|College|Academy|Institute|Laborator(?:y|ies)|Group)|大学|学院|研究所|研究院|实验室)$/iu;
export const contactLine = /^(?:(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,})$/iu;

/** 一行的“词数”：按空白分出的词，加上不用空格分词的中日韩文字（两个字约合一个词）。 */
export const textUnits = (text: string) =>
    text.split(/\s+/u).filter(Boolean).length
    + (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0) / 2;

/** 三个以上的词里多半是单个拉丁字母或数字（“i k k 1 k word”）：这是散落的上下标，不是句子。 */
const looseSymbols = (text: string) => {
    const tokens = text.trim().split(/\s+/u);
    return tokens.length >= 3 && tokens.filter(token => /^[\p{Script=Latin}\d]$/u.test(token)).length >= tokens.length * 0.6;
};

/**
 * 追踪 Form XObject 的 BBox 裁剪区域，识别被 Form BBox 完全裁掉的不可见文字项（如 matplotlib 越界标题）。
 * 这类文字在 PDF 阅读器中不可见，但 PDF.js getTextContent 仍会返回，需在版面分析前剔除以防污染真实标题。
 */
export function extractClippedFormTextPositions(
    list: PdfGraphicsOperators,
    ops: Record<string, number>,
    viewport: {width: number; height: number; transform: Matrix},
): PdfClippedTextOccurrence[] {
    return extractPdfOperatorArtifacts(list, ops, viewport, {includeGraphics: false, includeClippedText: true}).clippedText;
}

/** 含有可读词语（至少三个连续字母或一个中日韩文字，数学函数名与渐近复杂度记号除外）的文字才值得翻译；根号横线在部分数学字体里被读成一串 ffi，不是词语。 */
const isComplexityExpression = (text: string): boolean => {
    const trimmed = text.trim();
    if (!/^[OΩΘo]\s*\(/u.test(trimmed)) return false;
    const stripped = trimmed
        .replace(/\b(?:log|ln|exp|poly|sqrt|min|max)[a-z0-9]?\b/giu, '')
        .replace(/[OΩΘo]/gu, '');
    return !/\p{L}{2,}/u.test(stripped);
};

export const readable = (text: string) =>
    !/(?:ffi){3,}/u.test(text)
    && !looseSymbols(text)
    && !isComplexityExpression(text)
    && (/\p{L}{3,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
        text.replace(/\b(?:lim|min|max|log|exp|sin|cos|tan|arg|sup|inf)\b/giu, ''),
    ));

export const sectionTitle = /^(?:Abstract|References|Acknowledge?ments?|Appendix(?:\s+[A-Z])?(?:\.\s.*)?)$/iu;

/** 仅识别已支持章节名的逐字母普通空格样式；压缩键不写回来源文字，双空格的词界也只供识别。 */
export function spacedSectionTitle(line: LayoutLine): boolean {
    const text = line.runs.map(run => run.text).join(' ');
    return text.length < 80 && /^[A-Za-z](?: +[A-Za-z]){3,}$/u.test(text)
        && sectionTitle.test(text.split(/ {2,}/u).map(word => word.replace(/ /gu, '')).join(' '));
}

/** 行高的六成以上落在区域内才算区域内文字；紧贴图形包围盒上沿的正文行只是相邻。 */
export const coversLine = (region: Rectangle, line: LayoutLine) =>
    overlaps(region, line)
    && line.x + line.width / 2 >= region.x
    && line.x + line.width / 2 <= right(region)
    && line.baseline >= region.y
    && line.baseline <= bottom(region) + 2
    && Math.min(bottom(line), bottom(region) + 2) - Math.max(line.y, region.y) >= line.height * 0.6;

/** 整页 Form 的 BBox 描述嵌入页的坐标范围，不能用它把子图形和正文连成一个插图。 */
export function isPageWrapper(shape: PdfGraphicsShape, width: number, height: number): boolean {
    return shape.kind === 'form' && shape.y <= 1 && bottom(shape) >= height - 1 && shape.width >= width * .75;
}

export function uniqueEdges(values: number[]): number[] {
    const groups: number[][] = [];
    for (const value of values.sort((a, b) => a - b)) {
        const group = groups.at(-1);
        if (group && value - group[0] < 0.6) group.push(value);
        else groups.push([value]);
    }
    return groups.map(group => group[Math.floor(group.length / 2)]);
}
