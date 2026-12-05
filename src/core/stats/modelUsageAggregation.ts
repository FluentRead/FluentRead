/**
 * @file src/core/stats/modelUsageAggregation.ts
 * 文件职责：把两层紧凑模型用量汇总元组单次遍历聚合成设置页“模型用量”可直接消费的精简快照。
 * 主要内容：提供筛选条件归一化、维度提取、19 元元组到精简汇总指标与 4 列模型分布行的确定性映射，以及按小时/按日时间线组装（不再计算未使用的三范围冗余 metrics）。
 * 模块边界：本文件只执行确定性内存计算，不访问 IndexedDB、浏览器 runtime、供应商响应或 Vue 组件。
 */

import {
    buildDailyTimelineAxis,
    buildHourlyTimelineAxis,
    normalizeStatsRange,
} from './timeBuckets';
import {
    cloneUsageTuple,
    createEmptyUsageTuple,
    mergeModelUsageTuples,
    USAGE_TUPLE,
    type PackedModelUsageDailyRollup,
    type PackedModelUsageHourlyRollup,
    type PackedModelUsageTuple,
} from './modelUsageCodec';
import type {
    ModelUsageBreakdownItem,
    ModelUsageDimension,
    ModelUsageFilter,
    ModelUsageSnapshot,
    ModelUsageSummary,
    ModelUsageTimelinePoint,
} from './modelUsageTypes';

export type AnyPackedModelUsageRollup =
    | PackedModelUsageHourlyRollup
    | PackedModelUsageDailyRollup;

export interface ModelUsageSnapshotInput {
    rollups: readonly AnyPackedModelUsageRollup[];
    filter?: Partial<ModelUsageFilter>;
    now?: number;
    earliestTimestamp?: number | null;
    logTotalCount?: number;
    dimensions?: readonly ModelUsageDimension[];
}

function optionalText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 归一化模型用量筛选条件；默认范围统一为 7d，与翻译概览保持一致。 */
export function normalizeModelUsageFilter(value?: Partial<ModelUsageFilter>): ModelUsageFilter {
    const range = normalizeStatsRange(value?.range, '7d');
    const serviceId = optionalText(value?.serviceId);
    const model = optionalText(value?.model);
    return {
        range,
        ...(serviceId ? {serviceId} : {}),
        ...(model ? {model} : {}),
    };
}

/** 把 19 元模型用量元组转换为精简无损的 ModelUsageSummary。 */
export function tupleToModelUsageSummary(tuple: readonly number[]): ModelUsageSummary {
    const requestCount = tuple[USAGE_TUPLE.REQ] ?? 0;
    const completed = tuple[USAGE_TUPLE.OK] ?? 0;
    const errorCount = tuple[USAGE_TUPLE.ERR] ?? 0;
    const timeoutCount = tuple[USAGE_TUPLE.TIMEOUT] ?? 0;
    const cancelledCount = tuple[USAGE_TUPLE.CANCEL] ?? 0;
    const failed = errorCount + timeoutCount + cancelledCount;
    const durationMs = tuple[USAGE_TUPLE.DUR_MS] ?? 0;

    const reportedRequestCount = tuple[USAGE_TUPLE.REPORTED_REQ] ?? 0;
    const unreportedRequestCount = Math.max(0, requestCount - reportedRequestCount);
    const inputTokens = tuple[USAGE_TUPLE.IN_TOK] ?? 0;
    const outputTokens = tuple[USAGE_TUPLE.OUT_TOK] ?? 0;
    const totalTokens = tuple[USAGE_TUPLE.TOT_TOK] ?? 0;
    const cachedInputTokens = tuple[USAGE_TUPLE.CACHE_READ_TOK] ?? 0;
    const cacheWriteTokens = tuple[USAGE_TUPLE.CACHE_WRITE_TOK] ?? 0;
    const reasoningTokens = tuple[USAGE_TUPLE.REASON_TOK] ?? 0;

    const cacheReportedRequestCount = tuple[USAGE_TUPLE.CACHE_REP_REQ] ?? 0;
    const cacheHitRequestCount = tuple[USAGE_TUPLE.CACHE_HIT_REQ] ?? 0;
    const cacheEligibleInputTokens = Math.min(inputTokens, tuple[USAGE_TUPLE.CACHE_ELIG_IN] ?? 0);
    const boundedCachedInputTokens = Math.min(cacheEligibleInputTokens, cachedInputTokens);
    const regularInputTokens = Math.max(0, cacheEligibleInputTokens - boundedCachedInputTokens);
    const unknownCacheInputTokens = Math.max(0, inputTokens - cacheEligibleInputTokens);
    const otherTokens = Math.max(0, totalTokens - inputTokens - outputTokens);

    const speedSampleCount = tuple[USAGE_TUPLE.SPEED_REQ] ?? 0;
    const speedDurMs = tuple[USAGE_TUPLE.SPEED_DUR_MS] ?? 0;
    const speedOutTok = tuple[USAGE_TUPLE.SPEED_OUT_TOK] ?? 0;

    return {
        requestCount,
        completed,
        failed,
        errorCount,
        timeoutCount,
        cancelledCount,
        successRate: requestCount > 0 ? completed / requestCount : null,
        totalTokens,
        inputTokens,
        outputTokens,
        regularInputTokens,
        cachedInputTokens: boundedCachedInputTokens,
        cacheWriteTokens,
        reasoningTokens,
        unknownCacheInputTokens,
        otherTokens,
        reportedRequestCount,
        unreportedRequestCount,
        tokenCoverageRate: requestCount > 0 ? reportedRequestCount / requestCount : null,
        cacheReportedRequestCount,
        cacheHitRequestCount,
        cacheEligibleInputTokens,
        cacheTokenHitRate: cacheEligibleInputTokens > 0
            ? boundedCachedInputTokens / cacheEligibleInputTokens
            : null,
        averageDurationMs: requestCount > 0 ? durationMs / requestCount : null,
        outputTokensPerSecond: speedDurMs > 0 ? (speedOutTok / speedDurMs) * 1_000 : null,
        speedSampleCount,
        averageInputTokensPerReportedRequest: reportedRequestCount > 0
            ? inputTokens / reportedRequestCount
            : null,
        averageOutputTokensPerReportedRequest: reportedRequestCount > 0
            ? outputTokens / reportedRequestCount
            : null,
    };
}

export function emptyModelUsageSummary(): ModelUsageSummary {
    return tupleToModelUsageSummary(createEmptyUsageTuple());
}

/** 从服务-模型键列表提取稳定排序后的筛选维度。 */
export function collectModelUsageDimensions(
    pairs: readonly {serviceId: string; model: string}[],
): ModelUsageDimension[] {
    const modelsByService = new Map<string, Set<string>>();
    for (const pair of pairs) {
        if (!pair.serviceId) continue;
        const models = modelsByService.get(pair.serviceId) ?? new Set<string>();
        models.add(pair.model);
        modelsByService.set(pair.serviceId, models);
    }
    return [...modelsByService]
        .map(([serviceId, models]) => ({
            serviceId,
            models: [...models].sort((left, right) => left.localeCompare(right)),
        }))
        .sort((left, right) => left.serviceId.localeCompare(right.serviceId));
}

function rollupBucketKey(rollup: AnyPackedModelUsageRollup): number {
    return 'h' in rollup ? rollup.h : rollup.d;
}

function matchesDimension(rollup: AnyPackedModelUsageRollup, filter: ModelUsageFilter): boolean {
    if (filter.serviceId && rollup.s !== filter.serviceId) return false;
    return !filter.model || rollup.m === filter.model;
}

/** 单次扫描紧凑汇总生成精简模型用量快照。 */
export function buildModelUsageSnapshot(input: ModelUsageSnapshotInput): ModelUsageSnapshot {
    const updatedAt = input.now ?? Date.now();
    const filter = normalizeModelUsageFilter(input.filter);
    const axis = filter.range === 'today'
        ? buildHourlyTimelineAxis(updatedAt)
        : buildDailyTimelineAxis(filter.range, updatedAt);
    const validBucketKeys = new Set(axis.map((slot) => slot.bucketKey));

    const overallTuple = createEmptyUsageTuple();
    const timelineBuckets = new Map<number, PackedModelUsageTuple>();
    const modelGroups = new Map<string, {serviceId: string; model: string; tuple: PackedModelUsageTuple}>();

    for (const rollup of input.rollups) {
        if (!matchesDimension(rollup, filter)) continue;
        const bucketKey = rollupBucketKey(rollup);
        if (!validBucketKeys.has(bucketKey)) continue;

        mergeModelUsageTuples(overallTuple, rollup.v);

        const bucketTuple = timelineBuckets.get(bucketKey);
        if (bucketTuple) mergeModelUsageTuples(bucketTuple, rollup.v);
        else timelineBuckets.set(bucketKey, cloneUsageTuple(rollup.v));

        const groupKey = `${rollup.s}\u0000${rollup.m}`;
        const group = modelGroups.get(groupKey);
        if (group) mergeModelUsageTuples(group.tuple, rollup.v);
        else modelGroups.set(groupKey, {serviceId: rollup.s, model: rollup.m, tuple: cloneUsageTuple(rollup.v)});
    }

    const summary = tupleToModelUsageSummary(overallTuple);
    const timeline: ModelUsageTimelinePoint[] = axis.map((slot) => {
        const tuple = timelineBuckets.get(slot.bucketKey);
        return {
            key: slot.key,
            label: slot.label,
            startedAt: slot.startedAt,
            summary: tuple ? tupleToModelUsageSummary(tuple) : emptyModelUsageSummary(),
        };
    });

    const shareDenominator = summary.totalTokens > 0 ? summary.totalTokens : summary.requestCount;
    const breakdown: ModelUsageBreakdownItem[] = [...modelGroups.values()]
        .map(({serviceId, model, tuple}) => {
            const item = tupleToModelUsageSummary(tuple);
            const shareNumerator = summary.totalTokens > 0 ? item.totalTokens : item.requestCount;
            return {
                serviceId,
                model,
                requestCount: item.requestCount,
                completed: item.completed,
                failed: item.errorCount + item.timeoutCount,
                cancelled: item.cancelledCount,
                successRate: item.successRate,
                totalTokens: item.totalTokens,
                inputTokens: item.inputTokens,
                outputTokens: item.outputTokens,
                cachedInputTokens: item.cachedInputTokens,
                cacheReportedRequestCount: item.cacheReportedRequestCount,
                cacheTokenHitRate: item.cacheTokenHitRate,
                reportedRequestCount: item.reportedRequestCount,
                averageDurationMs: item.averageDurationMs,
                outputTokensPerSecond: item.outputTokensPerSecond,
                share: shareDenominator > 0 ? shareNumerator / shareDenominator : 0,
            };
        })
        .sort((left, right) => (
            right.totalTokens - left.totalTokens
            || right.inputTokens - left.inputTokens
            || right.outputTokens - left.outputTokens
            || right.requestCount - left.requestCount
            || left.serviceId.localeCompare(right.serviceId)
            || left.model.localeCompare(right.model)
        ));

    const dimensions = (
        input.dimensions ?? collectModelUsageDimensions(
            input.rollups.map((rollup) => ({serviceId: rollup.s, model: rollup.m})),
        )
    ).map((dimension) => ({serviceId: dimension.serviceId, models: [...dimension.models]}));

    const availableServices = dimensions.map((dimension) => dimension.serviceId);
    const availableModels: Record<string, string[]> = {};
    for (const dimension of dimensions) {
        if (dimension.models.length > 0) availableModels[dimension.serviceId] = [...dimension.models];
    }

    return {
        updatedAt,
        earliestTimestamp: input.earliestTimestamp ?? null,
        logTotalCount: input.logTotalCount ?? 0,
        filter,
        availableServices,
        availableModels,
        dimensions,
        summary,
        timeline,
        breakdown,
    };
}
