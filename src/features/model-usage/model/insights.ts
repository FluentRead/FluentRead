/**
 * @file src/features/model-usage/model/insights.ts
 * 文件职责：把精简后的模型用量 v2 快照转换为多语言无关的构成、趋势、健康度、模型排序与分页展示模型。
 * 主要内容：拆分常规输入、缓存读取与模型输出三大主构成（仅在存在非零差额或未知缓存时补充次要项），构建从零基线出发的 Token 与调用次数趋势柱、计算上报覆盖率与成功率，并提供模型分布排序。
 * 模块边界：本文件只做纯确定性计算且只返回语义键，不包含中文硬编码文案、不访问浏览器存储，也不估算未上报 Token。
 */

import type {
    ModelUsageBreakdownItem,
    ModelUsageSummary,
    ModelUsageTimelinePoint,
} from '@/src/core/stats/modelUsageTypes';

export type UsageCompositionKey = 'regular-input' | 'cached-input' | 'unknown-cache-input' | 'output' | 'other';
export type UsageTimelineMetric = 'tokens' | 'requests';
export type UsageOutcomeKey = 'success' | 'error' | 'timeout' | 'cancelled';
export type ModelBreakdownSortKey = 'total' | 'cache' | 'requests';
export type ModelBreakdownSortDirection = 'asc' | 'desc';

export interface UsageCompositionSegment {
    key: UsageCompositionKey;
    tokens: number;
    share: number;
}

export interface UsageComposition {
    segments: UsageCompositionSegment[];
    totalTokens: number;
    compositionTokens: number;
    hasReportedTokens: boolean;
    cacheCoverageRate: number | null;
}

export interface UsageHealth {
    reportedRequests: number;
    unreportedRequests: number;
    tokenCoverageRate: number | null;
    successRate: number | null;
}

export interface UsageTimelineSegment {
    key: UsageCompositionKey | UsageOutcomeKey;
    value: number;
    share: number;
}

export interface UsageTimelinePoint extends ModelUsageTimelinePoint {
    value: number;
    height: number;
    segments: UsageTimelineSegment[];
    unreportedRequests: number;
    hasReportedTokens: boolean;
}

export interface UsageTimeline {
    metric: UsageTimelineMetric;
    maximum: number;
    points: UsageTimelinePoint[];
}

function count(value: number): number {
    return Number.isFinite(value) && value >= 0 ? value : 0;
}

function rate(numerator: number, denominator: number): number | null {
    return denominator > 0 ? Math.min(1, numerator / denominator) : null;
}

/** 常规输入、缓存读取、未知缓存输入、模型输出与其他 Token 互不重叠；仅由视图按键映射本地化标签。 */
export function buildUsageComposition(summary: ModelUsageSummary): UsageComposition {
    const regularInput = count(summary.regularInputTokens);
    const cachedInput = count(summary.cachedInputTokens);
    const unknownInput = count(summary.unknownCacheInputTokens);
    const output = count(summary.outputTokens);
    const other = count(summary.otherTokens);
    const totalTokens = count(summary.totalTokens);
    const compositionTokens = regularInput + cachedInput + unknownInput + output + other;
    const reported = count(summary.reportedRequestCount);
    return {
        segments: [
            {key: 'regular-input', tokens: regularInput, share: compositionTokens > 0 ? regularInput / compositionTokens : 0},
            {key: 'cached-input', tokens: cachedInput, share: compositionTokens > 0 ? cachedInput / compositionTokens : 0},
            {key: 'output', tokens: output, share: compositionTokens > 0 ? output / compositionTokens : 0},
            {key: 'unknown-cache-input', tokens: unknownInput, share: compositionTokens > 0 ? unknownInput / compositionTokens : 0},
            {key: 'other', tokens: other, share: compositionTokens > 0 ? other / compositionTokens : 0},
        ],
        totalTokens,
        compositionTokens,
        hasReportedTokens: reported > 0,
        cacheCoverageRate: rate(count(summary.cacheReportedRequestCount), reported),
    };
}

/** 成功率按已完成 / 有效请求（或复用摘要口径）计算，上报率分母始终为全部调用。 */
export function buildUsageHealth(summary: ModelUsageSummary): UsageHealth {
    const requests = count(summary.requestCount);
    const reportedRequests = Math.min(requests, count(summary.reportedRequestCount));
    const decided = count(summary.completed) + count(summary.failed);
    return {
        reportedRequests,
        unreportedRequests: requests - reportedRequests,
        tokenCoverageRate: rate(reportedRequests, requests),
        successRate: decided > 0 ? rate(count(summary.completed), decided) : null,
    };
}

function requestSegments(summary: ModelUsageSummary, requests: number): UsageTimelineSegment[] {
    const segments: UsageTimelineSegment[] = [];
    const completed = count(summary.completed);
    const errorCount = count(summary.errorCount);
    const timeoutCount = count(summary.timeoutCount);
    const cancelledCount = count(summary.cancelledCount);
    if (completed > 0) segments.push({key: 'success', value: completed, share: requests > 0 ? completed / requests : 0});
    if (errorCount > 0) segments.push({key: 'error', value: errorCount, share: requests > 0 ? errorCount / requests : 0});
    if (timeoutCount > 0) segments.push({key: 'timeout', value: timeoutCount, share: requests > 0 ? timeoutCount / requests : 0});
    if (cancelledCount > 0) segments.push({key: 'cancelled', value: cancelledCount, share: requests > 0 ? cancelledCount / requests : 0});
    return segments;
}

function tokenSegments(summary: ModelUsageSummary): {compositionTokens: number; segments: UsageTimelineSegment[]} {
    const regularInput = count(summary.regularInputTokens);
    const cachedInput = count(summary.cachedInputTokens);
    const output = count(summary.outputTokens);
    const unknownInput = count(summary.unknownCacheInputTokens);
    const other = count(summary.otherTokens);
    const compositionTokens = regularInput + cachedInput + output + unknownInput + other;
    const segments: UsageTimelineSegment[] = [];
    if (compositionTokens > 0) {
        if (regularInput > 0) segments.push({key: 'regular-input', value: regularInput, share: regularInput / compositionTokens});
        if (cachedInput > 0) segments.push({key: 'cached-input', value: cachedInput, share: cachedInput / compositionTokens});
        if (output > 0) segments.push({key: 'output', value: output, share: output / compositionTokens});
        if (unknownInput > 0) segments.push({key: 'unknown-cache-input', value: unknownInput, share: unknownInput / compositionTokens});
        if (other > 0) segments.push({key: 'other', value: other, share: other / compositionTokens});
    }
    return {compositionTokens, segments};
}

/** 所有柱共享零基线；未上报请求保留缺口计数，不估算或虚构最小柱高。 */
export function buildUsageTimeline(
    timeline: readonly ModelUsageTimelinePoint[],
    metric: UsageTimelineMetric,
): UsageTimeline {
    const points: UsageTimelinePoint[] = new Array(timeline.length);
    let maximum = 0;
    const isTokens = metric === 'tokens';
    for (let i = 0; i < timeline.length; i += 1) {
        const point = timeline[i];
        const summary = point.summary;
        const requests = count(summary.requestCount);
        const reportedRaw = count(summary.reportedRequestCount);
        const reportedRequests = Math.min(requests, reportedRaw);
        let value: number;
        let segments: UsageTimelineSegment[];
        if (isTokens) {
            const tokenData = tokenSegments(summary);
            value = tokenData.compositionTokens;
            segments = tokenData.segments;
        } else {
            value = requests;
            segments = requestSegments(summary, requests);
        }
        if (value > maximum) maximum = value;
        points[i] = {
            ...point,
            value,
            height: 0,
            segments,
            unreportedRequests: requests - reportedRequests,
            hasReportedTokens: reportedRaw > 0,
        };
    }
    if (maximum > 0) {
        for (let i = 0; i < points.length; i += 1) {
            points[i].height = (points[i].value / maximum) * 100;
        }
    }
    return {metric, maximum, points};
}

function breakdownValue(item: ModelUsageBreakdownItem, key: ModelBreakdownSortKey): number {
    if (key === 'cache') return item.cachedInputTokens;
    if (key === 'requests') return item.requestCount;
    return item.totalTokens;
}

export function sortModelBreakdown(
    items: readonly ModelUsageBreakdownItem[],
    key: ModelBreakdownSortKey,
    direction: ModelBreakdownSortDirection = 'desc',
): ModelUsageBreakdownItem[] {
    const factor = direction === 'asc' ? 1 : -1;
    return [...items].sort((left, right) => (
        (breakdownValue(left, key) - breakdownValue(right, key)) * factor
        || right.totalTokens - left.totalTokens
        || right.requestCount - left.requestCount
        || (left.serviceId === right.serviceId ? 0 : left.serviceId.localeCompare(right.serviceId))
        || (left.model === right.model ? 0 : left.model.localeCompare(right.model))
    ));
}
