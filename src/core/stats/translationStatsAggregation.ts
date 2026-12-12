/**
 * @file src/core/stats/translationStatsAggregation.ts
 * 文件职责：以单次遍历把紧凑翻译统计与线路汇总元组聚合成设置页“翻译概览”可直接消费的精简快照。
 * 主要内容：提供筛选条件归一化、维度提取、元组到精简总量/服务排行/线路排行的确定性映射，以及按小时（今日）和按日（7天/30天）时间线组装。
 * 模块边界：本文件只执行确定性内存计算，不访问 IndexedDB、浏览器 runtime、翻译 broker 或 Vue 组件。
 */

import {
    buildDailyTimelineAxis,
    buildHourlyTimelineAxis,
    normalizeStatsRange,
} from './timeBuckets';
import {
    cloneStatsTuple,
    createEmptyRouteTuple,
    createEmptyStatsTuple,
    mergeRouteTuples,
    mergeSparseErrorMaps,
    mergeTranslationTuples,
    ROUTE_TUPLE,
    STATS_TUPLE,
    type PackedTranslationRouteDailyRollup,
    type PackedTranslationRouteHourlyRollup,
    type PackedTranslationRouteTuple,
    type PackedTranslationStatsDailyRollup,
    type PackedTranslationStatsHourlyRollup,
    type PackedTranslationStatsTuple,
    type SparseErrorKindMap,
} from './translationStatsCodec';
import {
    TRANSLATION_STATS_ERROR_KINDS,
    type TranslationRequestOutcome,
    type TranslationRequestSource,
    type TranslationRouteItem,
    type TranslationStatsDimension,
    type TranslationStatsErrorKind,
    type TranslationStatsFilter,
    type TranslationStatsServiceItem,
    type TranslationStatsSnapshot,
    type TranslationStatsTimelinePoint,
    type TranslationStatsTotals,
} from './translationStatsTypes';

export type AnyPackedTranslationRollup =
    | PackedTranslationStatsHourlyRollup
    | PackedTranslationStatsDailyRollup;

export type AnyPackedRouteRollup =
    | PackedTranslationRouteHourlyRollup
    | PackedTranslationRouteDailyRollup;

export interface TranslationStatsSnapshotInput {
    rollups: readonly AnyPackedTranslationRollup[];
    routeRollups?: readonly AnyPackedRouteRollup[];
    filter?: Partial<TranslationStatsFilter>;
    now?: number;
    earliestTimestamp?: number | null;
    logTotalCount?: number;
    dimensions?: readonly TranslationStatsDimension[];
}

function optionalText(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 归一化筛选条件：默认 7d，仅在指定服务时保留模型筛选。 */
export function normalizeTranslationStatsFilter(value?: Partial<TranslationStatsFilter>): TranslationStatsFilter {
    const range = normalizeStatsRange(value?.range, '7d');
    const serviceId = optionalText(value?.serviceId);
    const model = serviceId && typeof value?.model === 'string' ? value.model.trim() : undefined;
    return {
        range,
        ...(serviceId ? {serviceId} : {}),
        ...(model !== undefined ? {model} : {}),
    };
}

function zeroErrorKinds(): Record<TranslationStatsErrorKind, number> {
    return {
        authentication: 0,
        'rate-limit': 0,
        timeout: 0,
        network: 0,
        'bad-request': 0,
        provider: 0,
        response: 0,
        unknown: 0,
    };
}

/** 把紧凑 15 元元组与稀疏错误表转换为对外可读的 TranslationStatsTotals。 */
export function tupleToTranslationStatsTotals(
    tuple: readonly number[],
    errors?: SparseErrorKindMap,
): TranslationStatsTotals {
    const requestCount = tuple[STATS_TUPLE.REQ] ?? 0;
    const completed = tuple[STATS_TUPLE.OK] ?? 0;
    const errorCount = tuple[STATS_TUPLE.ERR] ?? 0;
    const timeoutCount = tuple[STATS_TUPLE.TIMEOUT] ?? 0;
    const cancelled = tuple[STATS_TUPLE.CANCEL] ?? 0;
    const failed = errorCount + timeoutCount;
    const settled = completed + failed;

    const srcCache = tuple[STATS_TUPLE.SRC_CACHE] ?? 0;
    const srcPartial = tuple[STATS_TUPLE.SRC_PARTIAL] ?? 0;
    const srcShared = tuple[STATS_TUPLE.SRC_SHARED] ?? 0;
    const srcNetwork = Math.max(0, requestCount - srcCache - srcPartial - srcShared);

    const segmentCount = tuple[STATS_TUPLE.SEG] ?? 0;
    const cachedSegments = tuple[STATS_TUPLE.CACHED_SEG] ?? 0;
    const sharedSegments = tuple[STATS_TUPLE.SHARED_SEG] ?? 0;
    const reuseCount = cachedSegments + sharedSegments;
    const sourceChars = tuple[STATS_TUPLE.SRC_CHARS] ?? 0;

    const latencyCount = tuple[STATS_TUPLE.LAT_COUNT] ?? 0;
    const latencyMs = tuple[STATS_TUPLE.LAT_MS] ?? 0;
    const maxDurationMs = latencyCount > 0 ? tuple[STATS_TUPLE.LAT_MAX_MS]! : null;

    const errorKinds = zeroErrorKinds();
    if (errors) {
        for (const [key, count] of Object.entries(errors)) {
            const kind = TRANSLATION_STATS_ERROR_KINDS[Number(key)];
            if (kind && count > 0) errorKinds[kind] += count;
        }
    }

    const outcomes: Record<TranslationRequestOutcome, number> = {
        success: completed,
        error: errorCount,
        timeout: timeoutCount,
        cancelled,
    };
    const sources: Record<TranslationRequestSource, number> = {
        network: srcNetwork,
        cache: srcCache,
        partial: srcPartial,
        shared: srcShared,
    };

    return {
        requestCount,
        completed,
        failed,
        cancelled,
        successRate: settled > 0 ? completed / settled : null,
        sourceChars,
        averageSourceChars: requestCount > 0 ? sourceChars / requestCount : null,
        segmentCount,
        cacheHits: srcCache + srcPartial,
        sharedHits: srcShared,
        cachedSegments,
        sharedSegments,
        reuseCount,
        reuseRate: segmentCount > 0 ? Math.min(1, reuseCount / segmentCount) : null,
        latencyCount,
        averageDurationMs: latencyCount > 0 ? latencyMs / latencyCount : null,
        maxDurationMs,
        outcomes,
        sources,
        errorKinds,
    };
}

export function emptyTranslationStatsTotals(): TranslationStatsTotals {
    return tupleToTranslationStatsTotals(createEmptyStatsTuple());
}

const LOCALE_COLLATOR = new Intl.Collator();

function finalizeDimensions(modelsByService: Map<string, Set<string>>): TranslationStatsDimension[] {
    return [...modelsByService]
        .map(([serviceId, models]) => ({
            serviceId,
            models: [...models].sort(LOCALE_COLLATOR.compare),
        }))
        .sort((left, right) => LOCALE_COLLATOR.compare(left.serviceId, right.serviceId));
}

/** 从服务-模型键列表提取稳定排序后的筛选维度。 */
export function collectTranslationStatsDimensions(
    pairs: readonly {serviceId: string; model: string}[],
): TranslationStatsDimension[] {
    const modelsByService = new Map<string, Set<string>>();
    for (const pair of pairs) {
        let models = modelsByService.get(pair.serviceId);
        if (!models) {
            models = new Set<string>();
            modelsByService.set(pair.serviceId, models);
        }
        models.add(pair.model);
    }
    return finalizeDimensions(modelsByService);
}

function rollupBucketKey(rollup: AnyPackedTranslationRollup): number {
    return 'h' in rollup ? rollup.h : rollup.d;
}

function matchesDimension(rollup: AnyPackedTranslationRollup, filter: TranslationStatsFilter): boolean {
    if (filter.serviceId && rollup.s !== filter.serviceId) return false;
    return filter.model === undefined || rollup.m === filter.model;
}

function buildRouteItems(
    routeRollups: readonly AnyPackedRouteRollup[],
    validBucketKeys: ReadonlySet<number>,
    serviceId?: string,
): TranslationRouteItem[] {
    const groups = new Map<string, {serviceId: string; route: string; tuple: PackedTranslationRouteTuple}>();
    let totalAttempts = 0;
    for (let i = 0; i < routeRollups.length; i += 1) {
        const rollup = routeRollups[i]!;
        if (serviceId && rollup.s !== serviceId) continue;
        const bucketKey = 'h' in rollup ? rollup.h : rollup.d;
        if (!validBucketKeys.has(bucketKey)) continue;
        const key = `${rollup.s}\u0000${rollup.r}`;
        let group = groups.get(key);
        if (!group) {
            group = {serviceId: rollup.s, route: rollup.r, tuple: createEmptyRouteTuple()};
            groups.set(key, group);
        }
        mergeRouteTuples(group.tuple, rollup.v);
        totalAttempts += rollup.v[ROUTE_TUPLE.ATTEMPTS];
    }

    const items: TranslationRouteItem[] = [];
    for (const {serviceId: sid, route, tuple} of groups.values()) {
        const attemptCount = tuple[ROUTE_TUPLE.ATTEMPTS];
        const completed = tuple[ROUTE_TUPLE.OK];
        const failed = tuple[ROUTE_TUPLE.ERR] + tuple[ROUTE_TUPLE.TIMEOUT];
        const cancelled = tuple[ROUTE_TUPLE.CANCEL];
        const settled = completed + failed;
        const latencyCount = tuple[ROUTE_TUPLE.LAT_COUNT];
        items.push({
            serviceId: sid,
            route,
            attemptCount,
            completed,
            failed,
            cancelled,
            successRate: settled > 0 ? completed / settled : null,
            chars: tuple[ROUTE_TUPLE.CHARS],
            averageChars: attemptCount > 0 ? tuple[ROUTE_TUPLE.CHARS] / attemptCount : null,
            averageDurationMs: latencyCount > 0 ? tuple[ROUTE_TUPLE.LAT_MS] / latencyCount : null,
            maxDurationMs: latencyCount > 0 ? tuple[ROUTE_TUPLE.LAT_MAX_MS] : null,
            share: totalAttempts > 0 ? attemptCount / totalAttempts : 0,
        });
    }
    items.sort((left, right) => (
        right.attemptCount - left.attemptCount
        || LOCALE_COLLATOR.compare(left.serviceId, right.serviceId)
        || LOCALE_COLLATOR.compare(left.route, right.route)
    ));
    return items;
}

/** 单次扫描紧凑汇总生成完整的翻译概览快照（零中间数组拷贝）。 */
export function buildTranslationStatsSnapshot(input: TranslationStatsSnapshotInput): TranslationStatsSnapshot {
    const updatedAt = input.now ?? Date.now();
    const filter = normalizeTranslationStatsFilter(input.filter);
    const axis = filter.range === 'today'
        ? buildHourlyTimelineAxis(updatedAt)
        : buildDailyTimelineAxis(filter.range, updatedAt);
    const validBucketKeys = new Set<number>();
    for (let i = 0; i < axis.length; i += 1) validBucketKeys.add(axis[i]!.bucketKey);

    const overallTuple = createEmptyStatsTuple();
    const overallErrors: SparseErrorKindMap = {};
    const timelineBuckets = new Map<number, {tuple: PackedTranslationStatsTuple; errors: SparseErrorKindMap}>();
    const serviceGroups = new Map<string, {serviceId: string; model: string; tuple: PackedTranslationStatsTuple}>();
    const modelsByService = input.dimensions ? null : new Map<string, Set<string>>();

    for (let i = 0; i < input.rollups.length; i += 1) {
        const rollup = input.rollups[i]!;
        if (modelsByService) {
            let models = modelsByService.get(rollup.s);
            if (!models) {
                models = new Set<string>();
                modelsByService.set(rollup.s, models);
            }
            models.add(rollup.m);
        }
        if (!matchesDimension(rollup, filter)) continue;
        const bucketKey = rollupBucketKey(rollup);
        if (!validBucketKeys.has(bucketKey)) continue;

        mergeTranslationTuples(overallTuple, rollup.v);
        mergeSparseErrorMaps(overallErrors, rollup.e);

        let bucket = timelineBuckets.get(bucketKey);
        if (!bucket) {
            bucket = {tuple: cloneStatsTuple(rollup.v), errors: {}};
            mergeSparseErrorMaps(bucket.errors, rollup.e);
            timelineBuckets.set(bucketKey, bucket);
        } else {
            mergeTranslationTuples(bucket.tuple, rollup.v);
            mergeSparseErrorMaps(bucket.errors, rollup.e);
        }

        const serviceKey = `${rollup.s}\u0000${rollup.m}`;
        let group = serviceGroups.get(serviceKey);
        if (!group) {
            group = {serviceId: rollup.s, model: rollup.m, tuple: cloneStatsTuple(rollup.v)};
            serviceGroups.set(serviceKey, group);
        } else {
            mergeTranslationTuples(group.tuple, rollup.v);
        }
    }

    const totals = tupleToTranslationStatsTotals(overallTuple, overallErrors);
    const timeline: TranslationStatsTimelinePoint[] = axis.map((slot) => {
        const bucket = timelineBuckets.get(slot.bucketKey);
        return {
            key: slot.key,
            label: slot.label,
            startedAt: slot.startedAt,
            totals: bucket
                ? tupleToTranslationStatsTotals(bucket.tuple, bucket.errors)
                : emptyTranslationStatsTotals(),
        };
    });

    const services: TranslationStatsServiceItem[] = [];
    for (const {serviceId, model, tuple} of serviceGroups.values()) {
        const requestCount = tuple[STATS_TUPLE.REQ];
        const completed = tuple[STATS_TUPLE.OK];
        const failed = tuple[STATS_TUPLE.ERR] + tuple[STATS_TUPLE.TIMEOUT];
        const cancelled = tuple[STATS_TUPLE.CANCEL];
        const settled = completed + failed;
        const sourceChars = tuple[STATS_TUPLE.SRC_CHARS];
        const latencyCount = tuple[STATS_TUPLE.LAT_COUNT];
        services.push({
            serviceId,
            model,
            requestCount,
            completed,
            failed,
            cancelled,
            successRate: settled > 0 ? completed / settled : null,
            sourceChars,
            averageSourceChars: requestCount > 0 ? sourceChars / requestCount : null,
            averageDurationMs: latencyCount > 0 ? tuple[STATS_TUPLE.LAT_MS] / latencyCount : null,
            maxDurationMs: latencyCount > 0 ? tuple[STATS_TUPLE.LAT_MAX_MS] : null,
            share: totals.requestCount > 0 ? requestCount / totals.requestCount : 0,
        });
    }
    services.sort((left, right) => (
        right.requestCount - left.requestCount
        || LOCALE_COLLATOR.compare(left.serviceId, right.serviceId)
        || LOCALE_COLLATOR.compare(left.model, right.model)
    ));

    const dimensions = modelsByService
        ? finalizeDimensions(modelsByService)
        : input.dimensions!.map((dimension) => ({serviceId: dimension.serviceId, models: [...dimension.models]}));

    const availableServices = dimensions.map((dimension) => dimension.serviceId);
    const availableModels: Record<string, string[]> = {};
    for (const dimension of dimensions) {
        const namedModels = dimension.models.filter(Boolean);
        if (namedModels.length > 0) availableModels[dimension.serviceId] = namedModels;
    }

    const routes = input.routeRollups?.length
        ? buildRouteItems(input.routeRollups, validBucketKeys, filter.serviceId)
        : [];

    return {
        updatedAt,
        earliestTimestamp: input.earliestTimestamp ?? null,
        logTotalCount: input.logTotalCount ?? 0,
        filter,
        availableServices,
        availableModels,
        dimensions,
        totals,
        timeline,
        services,
        routes,
    };
}
