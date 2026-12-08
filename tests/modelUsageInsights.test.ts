import {describe, expect, it} from 'vitest';
import {emptyModelUsageSummary} from '@/src/core/stats/modelUsageAggregation';
import type {
    ModelUsageBreakdownItem,
    ModelUsageSummary,
    ModelUsageTimelinePoint,
} from '@/src/core/stats/modelUsageTypes';
import {
    buildUsageComposition,
    buildUsageHealth,
    buildUsageTimeline,
    sortModelBreakdown,
} from '@/src/features/model-usage/model/insights';

function summary(values: Partial<ModelUsageSummary> = {}): ModelUsageSummary {
    return {...emptyModelUsageSummary(), ...values};
}

function point(key: string, values: Partial<ModelUsageSummary> = {}): ModelUsageTimelinePoint {
    return {key, label: key, startedAt: Number(key), summary: summary(values)};
}

function breakdown(serviceId: string, model: string, values: Partial<ModelUsageBreakdownItem>): ModelUsageBreakdownItem {
    return {
        serviceId,
        model,
        requestCount: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        successRate: null,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        cacheReportedRequestCount: 0,
        cacheTokenHitRate: null,
        reportedRequestCount: 0,
        averageDurationMs: null,
        outputTokensPerSecond: null,
        share: 0,
        ...values,
    };
}

describe('模型用量展示数据', () => {
    it('常规输入、缓存读取与模型输出构成互不重叠，不重复加入推理与写入', () => {
        const composition = buildUsageComposition(summary({
            reportedRequestCount: 2,
            inputTokens: 100,
            regularInputTokens: 60,
            cachedInputTokens: 40,
            outputTokens: 20,
            totalTokens: 120,
            cacheWriteTokens: 10,
            reasoningTokens: 5,
            cacheReportedRequestCount: 2,
        }));
        expect(composition.segments.map((segment) => [segment.key, segment.tokens])).toEqual([
            ['regular-input', 60],
            ['cached-input', 40],
            ['output', 20],
            ['unknown-cache-input', 0],
            ['other', 0],
        ]);
        expect(composition).toMatchObject({
            totalTokens: 120,
            compositionTokens: 120,
            hasReportedTokens: true,
            cacheCoverageRate: 1,
        });
        expect(composition.segments.reduce((sum, segment) => sum + segment.share, 0)).toBeCloseTo(1);
    });

    it('混合上报保留未知缓存输入与其他差额，空构成与零上报可区分', () => {
        const mixed = buildUsageComposition(summary({
            reportedRequestCount: 3,
            regularInputTokens: 110,
            cachedInputTokens: 40,
            unknownCacheInputTokens: 200,
            outputTokens: 35,
            otherTokens: 15,
            totalTokens: 400,
            cacheReportedRequestCount: 2,
        }));
        expect(mixed.segments.map((segment) => segment.tokens)).toEqual([110, 40, 35, 200, 15]);
        expect(mixed.cacheCoverageRate).toBe(2 / 3);
        expect(mixed.segments[3].share).toBe(200 / 400);

        const unreported = buildUsageComposition(summary({requestCount: 1}));
        const reportedZero = buildUsageComposition(summary({requestCount: 1, reportedRequestCount: 1, cacheReportedRequestCount: 1}));
        expect(unreported).toMatchObject({hasReportedTokens: false, cacheCoverageRate: null, compositionTokens: 0});
        expect(reportedZero).toMatchObject({hasReportedTokens: true, cacheCoverageRate: 1, compositionTokens: 0});
        expect(reportedZero.segments.every((segment) => segment.tokens === 0 && segment.share === 0)).toBe(true);
    });

    it('无效计数安全归零，健康度区分取消与失败并统计覆盖率', () => {
        const invalid = buildUsageComposition(summary({
            regularInputTokens: -3,
            outputTokens: Number.NaN,
            totalTokens: Number.POSITIVE_INFINITY,
        }));
        expect(invalid.compositionTokens).toBe(0);

        const health = buildUsageHealth(summary({
            requestCount: 5,
            completed: 3,
            failed: 1,
            cancelledCount: 1,
            reportedRequestCount: 4,
        }));
        expect(health).toEqual({
            reportedRequests: 4,
            unreportedRequests: 1,
            tokenCoverageRate: 0.8,
            successRate: 0.75,
        });
        expect(buildUsageHealth(summary())).toEqual({
            reportedRequests: 0,
            unreportedRequests: 0,
            tokenCoverageRate: null,
            successRate: null,
        });
    });

    it('Token 与请求趋势均使用零基线并只保留非零分段', () => {
        const tokenTimeline = buildUsageTimeline([
            point('1', {requestCount: 1, reportedRequestCount: 1, unknownCacheInputTokens: 999, outputTokens: 1, totalTokens: 1_000}),
            point('2', {requestCount: 1, reportedRequestCount: 1, outputTokens: 1, totalTokens: 1}),
            point('3', {requestCount: 2, completed: 2}),
        ], 'tokens');
        expect(tokenTimeline.metric).toBe('tokens');
        expect(tokenTimeline.maximum).toBe(1_000);
        expect(tokenTimeline.points.map((item) => item.height)).toEqual([100, 0.1, 0]);
        expect(tokenTimeline.points[2]).toMatchObject({hasReportedTokens: false, unreportedRequests: 2});
        expect(tokenTimeline.points[0].segments).toEqual([
            {key: 'output', value: 1, share: 0.001},
            {key: 'unknown-cache-input', value: 999, share: 0.999},
        ]);

        const requestTimeline = buildUsageTimeline([
            point('1', {requestCount: 10, completed: 6, errorCount: 2, timeoutCount: 1, cancelledCount: 1}),
            point('2'),
        ], 'requests');
        expect(requestTimeline.maximum).toBe(10);
        expect(requestTimeline.points.map((item) => item.height)).toEqual([100, 0]);
        expect(requestTimeline.points[0].segments).toEqual([
            {key: 'success', value: 6, share: 0.6},
            {key: 'error', value: 2, share: 0.2},
            {key: 'timeout', value: 1, share: 0.1},
            {key: 'cancelled', value: 1, share: 0.1},
        ]);
        expect(requestTimeline.points[1].segments).toEqual([]);
        const inconsistent = buildUsageTimeline([
            point('1', {requestCount: 0, completed: 2, errorCount: 1, timeoutCount: 1, cancelledCount: 1}),
        ], 'requests');
        expect(inconsistent.points[0].segments).toEqual([
            {key: 'success', value: 2, share: 0},
            {key: 'error', value: 1, share: 0},
            {key: 'timeout', value: 1, share: 0},
            {key: 'cancelled', value: 1, share: 0},
        ]);
        const fullTokenTimeline = buildUsageTimeline([
            point('1', {
                requestCount: 1,
                reportedRequestCount: 1,
                regularInputTokens: 40,
                cachedInputTokens: 20,
                outputTokens: 0,
                unknownCacheInputTokens: 10,
                otherTokens: 30,
                totalTokens: 100,
            }),
        ], 'tokens');
        expect(fullTokenTimeline.points[0].segments).toEqual([
            {key: 'regular-input', value: 40, share: 0.4},
            {key: 'cached-input', value: 20, share: 0.2},
            {key: 'unknown-cache-input', value: 10, share: 0.1},
            {key: 'other', value: 30, share: 0.3},
        ]);
        expect(buildUsageTimeline([], 'tokens')).toEqual({metric: 'tokens', maximum: 0, points: []});
    });

    it('服务与模型分布按总 Token、缓存读取与调用次数稳定排序', () => {
        const rows = [
            breakdown('openai', 'gpt-4o-mini', {totalTokens: 500, cachedInputTokens: 200, requestCount: 10}),
            breakdown('openai', 'gpt-4o', {totalTokens: 500, cachedInputTokens: 200, requestCount: 10}),
            breakdown('deepseek', 'deepseek-chat', {totalTokens: 900, cachedInputTokens: 50, requestCount: 5}),
            breakdown('claude', 'sonnet', {totalTokens: 500, cachedInputTokens: 200, requestCount: 12}),
        ];
        expect(sortModelBreakdown(rows, 'total').map((item) => `${item.serviceId}:${item.model}`)).toEqual([
            'deepseek:deepseek-chat',
            'claude:sonnet',
            'openai:gpt-4o',
            'openai:gpt-4o-mini',
        ]);
        expect(sortModelBreakdown(rows, 'cache', 'desc').map((item) => `${item.serviceId}:${item.model}`)).toEqual([
            'claude:sonnet',
            'openai:gpt-4o',
            'openai:gpt-4o-mini',
            'deepseek:deepseek-chat',
        ]);
        expect(sortModelBreakdown(rows, 'requests', 'desc').map((item) => item.serviceId)).toEqual(['claude', 'openai', 'openai', 'deepseek']);
        expect(sortModelBreakdown(rows, 'requests', 'asc').map((item) => item.serviceId)).toEqual(['deepseek', 'openai', 'openai', 'claude']);
        const tied = [
            breakdown('zhipu', 'glm', {totalTokens: 500, cachedInputTokens: 200, requestCount: 10}),
            breakdown('claude', 'sonnet', {totalTokens: 500, cachedInputTokens: 200, requestCount: 10}),
            breakdown('claude', 'sonnet', {totalTokens: 500, cachedInputTokens: 200, requestCount: 10}),
        ];
        expect(sortModelBreakdown(tied, 'total', 'desc').map((item) => `${item.serviceId}:${item.model}`))
            .toEqual(['claude:sonnet', 'claude:sonnet', 'zhipu:glm']);
    });
});
