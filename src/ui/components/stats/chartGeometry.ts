/**
 * @file src/ui/components/stats/chartGeometry.ts
 * 文件职责：为统计趋势面积样条图、交互式环形图与悬浮提示框提供零依赖、纯数学计算的 SVG 几何与刻度辅助函数。
 * 主要内容：实现 Fritsch-Carlson 单调三次样条路径（杜绝过冲）、闭合面积填充路径、整洁 Y 轴刻度、带安全间隙的环形图 stroke-dasharray/dashoffset 描述符、边界夹紧悬浮提示水平百分比计算与格式化数值安全解析函数。
 * 模块边界：纯 TypeScript 数学模块，不依赖 DOM、Vue、ECharts 或任何外部图表库；所有输入均对空值、NaN 与零分母执行安全兜底，确保 100% 单元测试可覆盖。
 */

export type StatsChartTone = 'brand' | 'indigo' | 'teal' | 'amber' | 'neutral';

export interface ChartPoint {
    x: number;
    y: number;
}

export interface DonutSliceInput {
    key: string;
    value: number;
    tone?: StatsChartTone;
    color?: string;
}

export interface DonutArcOptions {
    radius: number;
    gapPx?: number;
    minArcPx?: number;
}

export interface DonutArcDescriptor {
    key: string;
    value: number;
    share: number;
    length: number;
    dashArray: string;
    dashOffset: number;
    tone: StatsChartTone;
    color?: string;
}

const DEFAULT_TONES: readonly StatsChartTone[] = ['brand', 'indigo', 'teal', 'amber', 'neutral'];

function round2(value: number): number {
    const rounded = Math.round(value * 100) / 100;
    return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Builds an SVG path `d` string using a Fritsch-Carlson monotone cubic Hermite spline.
 * Guarantees zero overshoot between monotonic data points.
 */
export function buildMonotoneSplinePath(points: readonly ChartPoint[]): string {
    const count = points.length;
    if (count === 0) return '';
    if (count === 1) {
        return `M ${round2(points[0].x)} ${round2(points[0].y)}`;
    }
    if (count === 2) {
        return `M ${round2(points[0].x)} ${round2(points[0].y)} L ${round2(points[1].x)} ${round2(points[1].y)}`;
    }

    const dx: number[] = [];
    const slopes: number[] = [];
    for (let i = 0; i < count - 1; i += 1) {
        const deltaX = points[i + 1].x - points[i].x;
        const deltaY = points[i + 1].y - points[i].y;
        dx.push(deltaX);
        slopes.push(deltaX === 0 ? 0 : deltaY / deltaX);
    }

    const tangents: number[] = new Array(count).fill(0);
    tangents[0] = slopes[0];
    tangents[count - 1] = slopes[count - 2];

    for (let i = 1; i < count - 1; i += 1) {
        const prev = slopes[i - 1];
        const next = slopes[i];
        if (prev * next <= 0) {
            tangents[i] = 0;
        } else {
            tangents[i] = (prev + next) / 2;
        }
    }

    for (let i = 0; i < count - 1; i += 1) {
        const slope = slopes[i];
        if (slope === 0) {
            tangents[i] = 0;
            tangents[i + 1] = 0;
            continue;
        }
        const alpha = tangents[i] / slope;
        const beta = tangents[i + 1] / slope;
        const sumSq = alpha * alpha + beta * beta;
        if (sumSq > 9) {
            const scale = 3 / Math.sqrt(sumSq);
            tangents[i] = scale * alpha * slope;
            tangents[i + 1] = scale * beta * slope;
        }
    }

    let path = `M ${round2(points[0].x)} ${round2(points[0].y)}`;
    for (let i = 0; i < count - 1; i += 1) {
        const h = dx[i] / 3;
        const p0 = points[i];
        const p1 = points[i + 1];
        const cp1x = round2(p0.x + h);
        const cp1y = round2(p0.y + tangents[i] * h);
        const cp2x = round2(p1.x - h);
        const cp2y = round2(p1.y - tangents[i + 1] * h);
        path += ` C ${cp1x} ${cp1y} ${cp2x} ${cp2y} ${round2(p1.x)} ${round2(p1.y)}`;
    }
    return path;
}

/**
 * Closes a monotone spline path down to `baselineY` for SVG area fills.
 */
export function buildAreaPath(points: readonly ChartPoint[], baselineY: number): string {
    if (points.length === 0) return '';
    const base = round2(baselineY);
    if (points.length === 1) {
        const x = round2(points[0].x);
        return `M ${x} ${round2(points[0].y)} L ${x} ${base} Z`;
    }
    const spline = buildMonotoneSplinePath(points);
    const firstX = round2(points[0].x);
    const lastX = round2(points[points.length - 1].x);
    return `${spline} L ${lastX} ${base} L ${firstX} ${base} Z`;
}

/**
 * Generates clean ascending Y-axis ticks using the 1 / 2 / 2.5 / 5 × 10^k family.
 */
export function buildNiceTicks(maxValue: number, count = 4): number[] {
    if (!Number.isFinite(maxValue) || maxValue <= 0) return [0];
    const safeCount = Math.max(1, Math.round(count));
    const roughStep = maxValue / safeCount;
    const magnitude = 10 ** Math.floor(Math.log10(roughStep));
    const normalized = roughStep / magnitude;

    let niceNormalized: number;
    if (normalized <= 1) niceNormalized = 1;
    else if (normalized <= 2) niceNormalized = 2;
    else if (normalized <= 2.5) niceNormalized = 2.5;
    else if (normalized <= 5) niceNormalized = 5;
    else niceNormalized = 10;

    const step = niceNormalized * magnitude;
    const topTick = Math.ceil(maxValue / step) * step;
    const ticks: number[] = [];
    for (let current = 0; current <= topTick + step * 1e-6; current += step) {
        ticks.push(round2(current));
    }
    return ticks;
}

/**
 * Builds SVG `<circle>` stroke-dasharray / stroke-dashoffset descriptors for a donut chart.
 * Automatically omits non-positive/invalid slices and removes the angular gap for single-slice rings.
 */
export function buildDonutArcs(
    slices: readonly DonutSliceInput[],
    options: DonutArcOptions,
): DonutArcDescriptor[] {
    const {radius, gapPx = 3, minArcPx = 2} = options;
    if (!Number.isFinite(radius) || radius <= 0) return [];

    const valid = slices.filter((slice) => Number.isFinite(slice.value) && slice.value > 0);
    if (valid.length === 0) return [];

    const total = valid.reduce((sum, slice) => sum + slice.value, 0);
    const circumference = 2 * Math.PI * radius;
    const effectiveGap = valid.length === 1
        ? 0
        : Math.max(0, Math.min(gapPx, circumference / (valid.length * 4)));

    let cursor = 0;
    return valid.map((slice, index) => {
        const share = slice.value / total;
        const rawLength = share * circumference;
        const length = valid.length === 1
            ? circumference
            : Math.max(Math.min(minArcPx, rawLength), rawLength - effectiveGap);
        const offset = round2(-cursor);
        cursor += rawLength;
        return {
            key: slice.key,
            value: slice.value,
            share,
            length: round2(length),
            dashArray: `${round2(length)} ${round2(circumference)}`,
            dashOffset: offset,
            tone: slice.tone ?? DEFAULT_TONES[index % DEFAULT_TONES.length],
            ...(slice.color ? {color: slice.color} : {}),
        };
    });
}

/**
 * Computes a clamped horizontal percentage for floating chart tooltips so edges stay inside the card.
 */
export function computeClampedTooltipLeftPercent(
    index: number,
    total: number,
    marginPercent = 14,
): number {
    if (!Number.isFinite(total) || total <= 1) return 50;
    const safeIndex = Math.max(0, Math.min(total - 1, index));
    const safeMargin = Math.max(0, Math.min(45, marginPercent));
    const rawPercent = ((safeIndex + 0.5) / total) * 100;
    return round2(Math.max(safeMargin, Math.min(100 - safeMargin, rawPercent)));
}

/**
 * Extracts a finite numeric value from formatted metric strings (e.g. `"1,234.5"` -> `1234.5`).
 * Returns `null` for placeholders like `'—'` or non-numeric strings.
 */
export function parseMetricNumber(formatted: string): number | null {
    const cleaned = formatted.trim().replaceAll(',', '');
    if (!cleaned || cleaned === '—') return null;
    const match = cleaned.match(/^-?\d+(?:\.\d+)?/);
    if (!match) return null;
    const parsed = Number(match[0]);
    return Number.isFinite(parsed) ? parsed : null;
}
