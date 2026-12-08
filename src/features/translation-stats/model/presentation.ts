/**
 * @file src/features/translation-stats/model/presentation.ts
 * 文件职责：把精简后的翻译统计 v2 快照转换为设置页可直接渲染的趋势、服务排行、异常分布、分页与本地化文本。
 * 主要内容：提供三指标趋势柱高与结果分段计算、按异常原因频次排行、四列服务与免费线路排序、分页区间计算，以及复用的本地化数字、紧凑计数、百分比与耗时格式化函数。
 * 模块边界：本文件仅做无副作用的纯展示计算，不发送后台消息、不读取存储，也不包含 Vue 响应式或硬编码界面文案。
 */

import {createNumberFormatter} from '@/src/core/i18n/numberFormat';
import {
    TRANSLATION_STATS_ERROR_KINDS,
    type TranslationRouteItem,
    type TranslationStatsErrorKind,
    type TranslationStatsServiceItem,
    type TranslationStatsTimelinePoint,
    type TranslationStatsTotals,
} from '@/src/core/stats/translationStatsTypes';

export type TranslationStatsTrendMetric = 'requests' | 'chars' | 'latency';
export type TranslationStatsTrendSegmentKey = 'success' | 'failed' | 'cancelled';
export type TranslationStatsServiceSortKey = 'requests' | 'successRate' | 'average';
export type TranslationRouteSortKey = 'attempts' | 'successRate' | 'average';
export type TranslationStatsSortDirection = 'asc' | 'desc';

const numberFormatter = createNumberFormatter({maximumFractionDigits: 0});
const compactFormatter = createNumberFormatter({notation: 'compact', maximumFractionDigits: 1});
const percentFormatter = createNumberFormatter({style: 'percent', maximumFractionDigits: 1});
const millisecondFormatter = createNumberFormatter({style: 'unit', unit: 'millisecond', unitDisplay: 'short', maximumFractionDigits: 0});
const secondFormatter = createNumberFormatter({style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 0});
const secondDecimalFormatter = createNumberFormatter({style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 1});
const secondPreciseFormatter = createNumberFormatter({style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 2});
const minuteFormatter = createNumberFormatter({style: 'unit', unit: 'minute', unitDisplay: 'short', maximumFractionDigits: 0});

export interface TranslationStatsTrendBar {
    key: string;
    label: string;
    startedAt: number;
    value: number | null;
    height: number;
    segments: Array<{key: TranslationStatsTrendSegmentKey; share: number}>;
    totals: TranslationStatsTotals;
}

export interface TranslationStatsErrorKindRow {
    kind: TranslationStatsErrorKind;
    count: number;
    share: number;
}

function trendValue(totals: TranslationStatsTotals, metric: TranslationStatsTrendMetric): number | null {
    if (metric === 'latency') return totals.averageDurationMs;
    return metric === 'chars' ? totals.sourceChars : totals.requestCount;
}

/** 请求次数柱按成功、失败（错误与超时）和取消分段；字数与耗时为单色柱。 */
export function buildTrendBars(
    points: readonly TranslationStatsTimelinePoint[],
    metric: TranslationStatsTrendMetric,
): {maximum: number; bars: TranslationStatsTrendBar[]} {
    let maximum = 0;
    const values: Array<number | null> = new Array(points.length);
    for (let i = 0; i < points.length; i += 1) {
        const value = trendValue(points[i].totals, metric);
        values[i] = value;
        if (value !== null && value > maximum) maximum = value;
    }
    const bars: TranslationStatsTrendBar[] = new Array(points.length);
    const includeSegments = metric === 'requests';
    for (let i = 0; i < points.length; i += 1) {
        const point = points[i];
        const value = values[i];
        const segments: TranslationStatsTrendBar['segments'] = [];
        if (includeSegments && point.totals.requestCount > 0) {
            const {completed, failed, cancelled, requestCount} = point.totals;
            if (completed > 0) segments.push({key: 'success', share: completed / requestCount});
            if (failed > 0) segments.push({key: 'failed', share: failed / requestCount});
            if (cancelled > 0) segments.push({key: 'cancelled', share: cancelled / requestCount});
        }
        bars[i] = {
            key: point.key,
            label: point.label,
            startedAt: point.startedAt,
            value,
            height: maximum > 0 && value !== null ? (value / maximum) * 100 : 0,
            segments,
            totals: point.totals,
        };
    }
    return {maximum, bars};
}

export function buildErrorKindRows(errorKinds: Readonly<Record<TranslationStatsErrorKind, number>>): TranslationStatsErrorKindRow[] {
    let total = 0;
    for (let i = 0; i < TRANSLATION_STATS_ERROR_KINDS.length; i += 1) {
        total += errorKinds[TRANSLATION_STATS_ERROR_KINDS[i]];
    }
    if (total <= 0) return [];
    const rows: TranslationStatsErrorKindRow[] = [];
    for (let i = 0; i < TRANSLATION_STATS_ERROR_KINDS.length; i += 1) {
        const kind = TRANSLATION_STATS_ERROR_KINDS[i];
        const count = errorKinds[kind];
        if (count > 0) rows.push({kind, count, share: count / total});
    }
    rows.sort((left, right) => right.count - left.count);
    return rows;
}

export function serviceMetric(item: TranslationStatsServiceItem, key: TranslationStatsServiceSortKey): number | null {
    if (key === 'successRate') return item.successRate;
    if (key === 'average') return item.averageDurationMs;
    return item.requestCount;
}

/** 缺失值无论升降序都排在末尾，同值时按请求数与服务标识稳定排序。 */
export function sortServices(
    items: readonly TranslationStatsServiceItem[],
    key: TranslationStatsServiceSortKey,
    direction: TranslationStatsSortDirection,
): TranslationStatsServiceItem[] {
    const factor = direction === 'asc' ? 1 : -1;
    return [...items].sort((left, right) => {
        const leftValue = serviceMetric(left, key);
        const rightValue = serviceMetric(right, key);
        if (leftValue === null || rightValue === null) {
            return Number(leftValue === null) - Number(rightValue === null)
                || right.requestCount - left.requestCount;
        }
        return (leftValue - rightValue) * factor
            || right.requestCount - left.requestCount
            || (left.serviceId === right.serviceId ? 0 : left.serviceId.localeCompare(right.serviceId))
            || (left.model === right.model ? 0 : left.model.localeCompare(right.model));
    });
}

export function routeMetric(item: TranslationRouteItem, key: TranslationRouteSortKey): number | null {
    if (key === 'successRate') return item.successRate;
    if (key === 'average') return item.averageDurationMs;
    return item.attemptCount;
}

/** 免费线路排序与服务表现一致：缺失值置底，同值按尝试数与线路名稳定排序。 */
export function sortRoutes(
    items: readonly TranslationRouteItem[],
    key: TranslationRouteSortKey,
    direction: TranslationStatsSortDirection,
): TranslationRouteItem[] {
    const factor = direction === 'asc' ? 1 : -1;
    return [...items].sort((left, right) => {
        const leftValue = routeMetric(left, key);
        const rightValue = routeMetric(right, key);
        if (leftValue === null || rightValue === null) {
            return Number(leftValue === null) - Number(rightValue === null)
                || right.attemptCount - left.attemptCount;
        }
        return (leftValue - rightValue) * factor
            || right.attemptCount - left.attemptCount
            || (left.route === right.route ? 0 : left.route.localeCompare(right.route));
    });
}

export function requestPageRange(offset: number, limit: number, total: number): {start: number; end: number; pageIndex: number; pageCount: number} {
    return {
        start: total > 0 ? Math.min(offset + 1, total) : 0,
        end: Math.min(offset + limit, total),
        pageIndex: Math.floor(offset / limit),
        pageCount: Math.max(1, Math.ceil(total / limit)),
    };
}

function isValidNumber(value: number | null | undefined): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function formatStatsNumber(value: number, language: string): string {
    return numberFormatter(language).format(isValidNumber(value) ? value : 0);
}

/** 一万以下保留完整千分位，更大的数量使用当前语言的紧凑写法。 */
export function formatStatsCompact(value: number, language: string): string {
    const safe = isValidNumber(value) ? value : 0;
    if (safe < 10_000) return formatStatsNumber(safe, language);
    return compactFormatter(language).format(safe);
}

export function formatStatsPercent(value: number | null, language: string): string {
    if (!isValidNumber(value)) return '—';
    return percentFormatter(language).format(value);
}

export function formatStatsDuration(value: number | null, language: string): string {
    if (!isValidNumber(value)) return '—';
    if (value < 1_000) return millisecondFormatter(language).format(Math.round(value));
    if (value < 60_000) return (value < 10_000 ? secondPreciseFormatter : secondDecimalFormatter)(language).format(value / 1_000);
    const totalSeconds = Math.round(value / 1_000);
    return `${minuteFormatter(language).format(Math.floor(totalSeconds / 60))} ${secondFormatter(language).format(totalSeconds % 60)}`;
}
