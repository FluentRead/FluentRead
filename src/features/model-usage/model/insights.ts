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
    const raw: Array<Omit<UsageCompositionSegment, 'share'>> = [
        {key: 'regular-input', tokens: regularInput},
        {key: 'cached-input', tokens: cachedInput},
        {key: 'output', tokens: output},
        {key: 'unknown-cache-input', tokens: unknownInput},
        {key: 'other', tokens: other},
    ];
    return {
        segments: raw.map((segment) => ({
            ...segment,
            share: compositionTokens > 0 ? segment.tokens / compositionTokens : 0,
        })),
        totalTokens,
        compositionTokens,
        hasReportedTokens: count(summary.reportedRequestCount) > 0,
        cacheCoverageRate: rate(count(summary.cacheReportedRequestCount), count(summary.reportedRequestCount)),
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
    const raw: Array<Omit<UsageTimelineSegment, 'share'>> = [
        {key: 'success', value: count(summary.completed)},
        {key: 'error', value: count(summary.errorCount)},
        {key: 'timeout', value: count(summary.timeoutCount)},
        {key: 'cancelled', value: count(summary.cancelledCount)},
    ];
    return raw
        .filter((segment) => segment.value > 0)
        .map((segment) => ({...segment, share: requests > 0 ? segment.value / requests : 0}));
}

/** 所有柱共享零基线；未上报请求保留缺口计数，不估算或虚构最小柱高。 */
export function buildUsageTimeline(
    timeline: readonly ModelUsageTimelinePoint[],
    metric: UsageTimelineMetric,
): UsageTimeline {
    const rows = timeline.map((point) => {
        const composition = buildUsageComposition(point.summary);
        const health = buildUsageHealth(point.summary);
        const value = metric === 'tokens' ? composition.compositionTokens : count(point.summary.requestCount);
        const segments: UsageTimelineSegment[] = metric === 'tokens'
            ? composition.segments
                .filter((segment) => segment.tokens > 0)
                .map(({key, tokens, share}) => ({key, value: tokens, share}))
            : requestSegments(point.summary, value);
        return {
            ...point,
            value,
            segments,
            unreportedRequests: health.unreportedRequests,
            hasReportedTokens: composition.hasReportedTokens,
        };
    });
    const maximum = Math.max(0, ...rows.map((point) => point.value));
    return {
        metric,
        maximum,
        points: rows.map((point) => ({...point, height: maximum > 0 ? (point.value / maximum) * 100 : 0})),
    };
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
        || left.serviceId.localeCompare(right.serviceId)
        || left.model.localeCompare(right.model)
    ));
}
