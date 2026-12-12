import {afterEach, describe, expect, it, vi} from 'vitest';
import {emptyTranslationStatsTotals} from '@/src/core/stats/translationStatsAggregation';
import type {
    TranslationRouteItem,
    TranslationStatsServiceItem,
    TranslationStatsTimelinePoint,
    TranslationStatsTotals,
} from '@/src/core/stats/translationStatsTypes';
import {
    buildErrorKindRows,
    buildTrendBars,
    formatStatsCompact,
    formatStatsDuration,
    formatStatsNumber,
    formatStatsPercent,
    requestPageRange,
    routeMetric,
    serviceMetric,
    sortRoutes,
    sortServices,
} from '@/src/features/translation-stats/model/presentation';

afterEach(() => vi.restoreAllMocks());

function totals(overrides: Partial<TranslationStatsTotals> = {}): TranslationStatsTotals {
    return {...emptyTranslationStatsTotals(), ...overrides};
}

function point(key: string, overrides: Partial<TranslationStatsTotals>): TranslationStatsTimelinePoint {
    return {key, label: key, startedAt: 0, totals: totals(overrides)};
}

function service(serviceId: string, model: string, overrides: Partial<TranslationStatsServiceItem>): TranslationStatsServiceItem {
    return {
        serviceId,
        model,
        requestCount: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        successRate: null,
        sourceChars: 0,
        averageSourceChars: null,
        averageDurationMs: null,
        maxDurationMs: null,
        share: 0,
        ...overrides,
    };
}

function route(id: string, overrides: Partial<TranslationRouteItem>): TranslationRouteItem {
    return {
        serviceId: 'freeTranslation',
        route: id,
        attemptCount: 0,
        completed: 0,
        failed: 0,
        cancelled: 0,
        successRate: null,
        chars: 0,
        averageChars: null,
        averageDurationMs: null,
        maxDurationMs: null,
        share: 0,
        ...overrides,
    };
}

describe('翻译统计展示模型', () => {
    it('同语言面板重复渲染复用全部数量、比例与时长格式器', async () => {
        vi.resetModules();
        const format = await import('@/src/features/translation-stats/model/presentation');
        const formatter = vi.spyOn(Intl, 'NumberFormat');
        for (let index = 0; index < 100; index += 1) {
            expect(format.formatStatsNumber(1234, 'en-US')).toBe('1,234');
            expect(format.formatStatsCompact(123_456, 'en-US')).toBe('123.5K');
            expect(format.formatStatsPercent(.1234, 'en-US')).toBe('12.3%');
            expect(format.formatStatsDuration(420, 'en-US')).toBe('420 ms');
            expect(format.formatStatsDuration(2345, 'en-US')).toBe('2.35 sec');
            expect(format.formatStatsDuration(12_340, 'en-US')).toBe('12.3 sec');
            expect(format.formatStatsDuration(125_000, 'en-US')).toBe('2 min 5 sec');
        }
        expect(formatter).toHaveBeenCalledTimes(8);
    });

    it('请求趋势按结果分段，耗时与文本量按最大值计算柱高', () => {
        const points = [
            point('a', {requestCount: 4, completed: 2, failed: 1, cancelled: 1, averageDurationMs: 500, sourceChars: 100}),
            point('b', {requestCount: 2, completed: 2, failed: 0, cancelled: 0, averageDurationMs: null, sourceChars: 400}),
            point('c', {}),
            point('d', {requestCount: 1, completed: 0, failed: 0, cancelled: 1, averageDurationMs: null, sourceChars: 0}),
        ];

        const requests = buildTrendBars(points, 'requests');
        expect(requests.maximum).toBe(4);
        expect(requests.bars.map((bar) => bar.height)).toEqual([100, 50, 0, 25]);
        expect(requests.bars[0].segments).toEqual([
            {key: 'success', share: 0.5},
            {key: 'failed', share: 0.25},
            {key: 'cancelled', share: 0.25},
        ]);
        expect(requests.bars[1].segments).toEqual([{key: 'success', share: 1}]);
        expect(requests.bars[2].segments).toEqual([]);
        expect(requests.bars[3].segments).toEqual([{key: 'cancelled', share: 1}]);

        const latency = buildTrendBars(points, 'latency');
        expect(latency.maximum).toBe(500);
        expect(latency.bars.map((bar) => [bar.value, bar.height, bar.segments.length])).toEqual([
            [500, 100, 0],
            [null, 0, 0],
            [null, 0, 0],
            [null, 0, 0],
        ]);
        expect(buildTrendBars(points, 'chars').bars.map((bar) => bar.height)).toEqual([25, 100, 0, 0]);
        expect(buildTrendBars([], 'requests')).toEqual({maximum: 0, bars: []});
    });

    it('失败原因只保留出现过的分类并按次数降序', () => {
        const errorKinds = {...emptyTranslationStatsTotals().errorKinds, network: 1, 'rate-limit': 3};
        expect(buildErrorKindRows(errorKinds)).toEqual([
            {kind: 'rate-limit', count: 3, share: 0.75},
            {kind: 'network', count: 1, share: 0.25},
        ]);
        expect(buildErrorKindRows(emptyTranslationStatsTotals().errorKinds)).toEqual([]);
    });

    it('服务表现按精简指标排序，缺失值始终在后且同值按请求量与名称稳定排序', () => {
        const rows = [
            service('google', '', {requestCount: 10, successRate: 0.9, averageDurationMs: 400}),
            service('openai', 'gpt-b', {requestCount: 5, successRate: 1, averageDurationMs: 1_200}),
            service('openai', 'gpt-a', {requestCount: 5, successRate: 1, averageDurationMs: 1_200}),
            service('deepL', '', {requestCount: 2, successRate: null, averageDurationMs: null}),
            service('bing', '', {requestCount: 7, successRate: null, averageDurationMs: null}),
        ];
        const ids = (key: Parameters<typeof sortServices>[1], direction: Parameters<typeof sortServices>[2]) => sortServices(rows, key, direction)
            .map((row) => `${row.serviceId}:${row.model}`);

        expect(ids('requests', 'desc')).toEqual(['google:', 'bing:', 'openai:gpt-a', 'openai:gpt-b', 'deepL:']);
        expect(ids('average', 'asc')).toEqual(['google:', 'openai:gpt-a', 'openai:gpt-b', 'bing:', 'deepL:']);
        expect(ids('successRate', 'desc')).toEqual(['openai:gpt-a', 'openai:gpt-b', 'google:', 'bing:', 'deepL:']);
        expect(serviceMetric(rows[0], 'requests')).toBe(10);
        expect(serviceMetric(rows[0], 'successRate')).toBe(0.9);
        expect(serviceMetric(rows[0], 'average')).toBe(400);
        expect(rows.map((row) => row.serviceId)).toEqual(['google', 'openai', 'openai', 'deepL', 'bing']);
        const sameServiceAndDifferent = [
            service('zhipu', 'glm', {requestCount: 5, successRate: 1, averageDurationMs: 500}),
            service('claude', 'sonnet', {requestCount: 5, successRate: 1, averageDurationMs: 500}),
            service('claude', 'sonnet', {requestCount: 5, successRate: 1, averageDurationMs: 500}),
        ];
        expect(sortServices(sameServiceAndDifferent, 'requests', 'desc').map((row) => `${row.serviceId}:${row.model}`))
            .toEqual(['claude:sonnet', 'claude:sonnet', 'zhipu:glm']);
    });

    it('免费线路按尝试次数、成功率和耗时排序，缺失耗时的线路排在最后', () => {
        const rows = [
            route('microsoft', {attemptCount: 12, successRate: 0.9, averageDurationMs: 300}),
            route('google', {attemptCount: 5, successRate: 1, averageDurationMs: 700}),
            route('deeplx', {attemptCount: 9, successRate: 0, averageDurationMs: null}),
        ];
        const ids = (key: Parameters<typeof sortRoutes>[1], direction: Parameters<typeof sortRoutes>[2]) => sortRoutes(rows, key, direction).map((row) => row.route);

        expect(ids('attempts', 'desc')).toEqual(['microsoft', 'deeplx', 'google']);
        expect(ids('average', 'asc')).toEqual(['microsoft', 'google', 'deeplx']);
        expect(ids('successRate', 'desc')).toEqual(['google', 'microsoft', 'deeplx']);
        expect(routeMetric(rows[0], 'attempts')).toBe(12);
        expect(routeMetric(rows[0], 'successRate')).toBe(0.9);
        expect(routeMetric(rows[0], 'average')).toBe(300);

        const tied = [
            route('bing', {attemptCount: 4, averageDurationMs: 500}),
            route('azure', {attemptCount: 4, averageDurationMs: 500}),
            route('azure', {attemptCount: 4, averageDurationMs: 500}),
            route('yandex', {attemptCount: 7, averageDurationMs: 500}),
            route('lingva', {attemptCount: 2, averageDurationMs: null}),
            route('apertium', {attemptCount: 9, averageDurationMs: null}),
        ];
        expect(sortRoutes(tied, 'average', 'desc').map((row) => row.route))
            .toEqual(['yandex', 'azure', 'azure', 'bing', 'apertium', 'lingva']);
    });

    it('分页区间在空列表、中间页与末页保持一致', () => {
        expect(requestPageRange(0, 20, 0)).toEqual({start: 0, end: 0, pageIndex: 0, pageCount: 1});
        expect(requestPageRange(20, 20, 45)).toEqual({start: 21, end: 40, pageIndex: 1, pageCount: 3});
        expect(requestPageRange(40, 20, 45)).toEqual({start: 41, end: 45, pageIndex: 2, pageCount: 3});
        expect(requestPageRange(60, 20, 45)).toEqual({start: 45, end: 45, pageIndex: 3, pageCount: 3});
    });

    it('按界面语言格式化数量、紧凑数量、百分比与耗时，并为无效值兜底', () => {
        expect(formatStatsNumber(12_345.6, 'en-US')).toBe('12,346');
        expect(formatStatsNumber(Number.NaN, 'en-US')).toBe('0');
        expect(formatStatsCompact(9_999, 'en-US')).toBe('9,999');
        expect(formatStatsCompact(123_456, 'en-US')).toBe('123.5K');
        expect(formatStatsCompact(-5, 'zh-CN')).toBe('0');
        expect(formatStatsCompact(123_456, 'zh-CN')).toBe('12.3万');
        expect(formatStatsPercent(0.9876, 'en-US')).toBe('98.8%');
        expect(formatStatsPercent(null, 'en-US')).toBe('—');
        expect(formatStatsDuration(null, 'en-US')).toBe('—');
        expect(formatStatsDuration(-1, 'en-US')).toBe('—');
        expect(formatStatsDuration(420.4, 'en-US')).toBe('420 ms');
        expect(formatStatsDuration(2_345, 'en-US')).toBe('2.35 sec');
        expect(formatStatsDuration(12_340, 'en-US')).toBe('12.3 sec');
        expect(formatStatsDuration(125_000, 'en-US')).toBe('2 min 5 sec');
    });
});
