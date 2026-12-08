import {describe, expect, it} from 'vitest';
import {
    buildDailyTimelineAxis,
    buildHourlyTimelineAxis,
    dayKeyToLocalStart,
    getDailyRetentionCutoffKey,
    getHourlyRetentionCutoffKey,
    getStatsRangeStart,
    getStatsRangeStartDayKey,
    hourMinuteKeyToTimestamp,
    localDayKey,
    localDayStart,
    localHourBucketStart,
    localHourMinuteKey,
    normalizeStatsRange,
    shiftLocalDays,
} from '@/src/core/stats/timeBuckets';
import {
    assertFiniteNonNegative,
    assertMember,
    assertSafeCount,
    boundedInteger,
    createStatsEventId,
    isPlainRecord,
    normalizeIdentifier,
    normalizeStrictEventId,
    optionalHttpStatusCode,
    optionalIdentifier,
    optionalMember,
    optionalSafeCount,
} from '@/src/core/stats/sanitize';
import {
    cloneRouteTuple,
    cloneStatsTuple,
    convertLegacyRouteRollup,
    convertLegacyTranslationRequest,
    convertLegacyTranslationRollup,
    createEmptyRouteTuple,
    createEmptyStatsTuple,
    finalizeSparseErrorMap,
    foldRouteAttemptIntoTuple,
    foldTranslationEventIntoTuple,
    isTranslationLatencySample,
    mergeRouteTuples,
    mergeSparseErrorMaps,
    mergeTranslationTuples,
    normalizeTranslationRequestEvent,
    normalizeTranslationRouteAttempts,
    packTranslationRequestRecord,
    ROUTE_TUPLE,
    STATS_TUPLE,
    unpackTranslationRequestRecord,
} from '@/src/core/stats/translationStatsCodec';
import {
    buildTranslationStatsSnapshot,
    collectTranslationStatsDimensions,
    emptyTranslationStatsTotals,
    normalizeTranslationStatsFilter,
    tupleToTranslationStatsTotals,
} from '@/src/core/stats/translationStatsAggregation';

describe('核心统计时间分桶与输入清洗', () => {
    it('按本地零点切分日键、小时分钟键与时间轴，并支持范围与保留窗口计算', () => {
        const now = new Date(2026, 4, 15, 14, 35, 12).getTime();
        expect(localDayKey(now)).toBe(20260515);
        expect(dayKeyToLocalStart(20260515)).toBe(localDayStart(now));
        expect(shiftLocalDays(now, -1)).toBe(new Date(2026, 4, 14, 0, 0, 0, 0).getTime());

        const hourKey = localHourMinuteKey(now);
        expect(hourMinuteKeyToTimestamp(hourKey)).toBe(localHourBucketStart(now));
        expect(getStatsRangeStart('today', now)).toBe(localDayStart(now));
        expect(getStatsRangeStartDayKey('7d', now)).toBe(20260509);
        expect(getStatsRangeStartDayKey('30d', now)).toBe(20260416);
        expect(getHourlyRetentionCutoffKey(now, 48)).toBeLessThan(hourKey);
        expect(getDailyRetentionCutoffKey(now, 90)).toBeLessThan(20260515);

        const hourly = buildHourlyTimelineAxis(now);
        expect(hourly.length).toBeGreaterThanOrEqual(23);
        expect(hourly[0]?.label).toBe('00:00');
        expect(buildDailyTimelineAxis('7d', now)).toHaveLength(7);
        expect(buildDailyTimelineAxis('30d', now)).toHaveLength(30);

        expect(normalizeStatsRange('today')).toBe('today');
        expect(normalizeStatsRange('invalid', '30d')).toBe('30d');
        expect(normalizeStatsRange(undefined)).toBe('7d');
    });

    it('白名单校验普通对象、标识、安全整数、HTTP 状态码与事件主键', () => {
        expect(isPlainRecord({})).toBe(true);
        expect(isPlainRecord(Object.create(null))).toBe(true);
        expect(isPlainRecord(null)).toBe(false);
        expect(isPlainRecord([])).toBe(false);
        expect(isPlainRecord(new Date())).toBe(false);

        expect(normalizeIdentifier('  foo\u0007  bar  ', 'field')).toBe('foo bar');
        expect(normalizeIdentifier('   ', 'field', true)).toBe('');
        expect(() => normalizeIdentifier(123, 'field')).toThrow(TypeError);
        expect(() => normalizeIdentifier('   ', 'field')).toThrow(TypeError);
        expect(optionalIdentifier(undefined, 'field')).toBeUndefined();
        expect(optionalIdentifier(' ok ', 'field')).toBe('ok');

        expect(assertFiniteNonNegative(0, 'n')).toBe(0);
        expect(() => assertFiniteNonNegative(-1, 'n')).toThrow(TypeError);
        expect(() => assertFiniteNonNegative(Infinity, 'n')).toThrow(TypeError);
        expect(assertSafeCount(12, 'c')).toBe(12);
        expect(() => assertSafeCount(1.2, 'c')).toThrow(TypeError);
        expect(optionalSafeCount(undefined, 'c')).toBeUndefined();
        expect(optionalSafeCount(5, 'c')).toBe(5);

        expect(boundedInteger(undefined, 20, 1, 100, 'limit')).toBe(20);
        expect(boundedInteger(50, 20, 1, 100, 'limit')).toBe(50);
        expect(() => boundedInteger(0, 20, 1, 100, 'limit')).toThrow(TypeError);
        expect(() => boundedInteger('5', 20, 1, 100, 'limit')).toThrow(TypeError);

        expect(assertMember('a', ['a', 'b'] as const, 'm')).toBe('a');
        expect(() => assertMember('c', ['a', 'b'] as const, 'm')).toThrow(TypeError);
        expect(optionalMember(undefined, ['a'] as const, 'm')).toBeUndefined();
        expect(optionalMember('a', ['a'] as const, 'm')).toBe('a');

        expect(optionalHttpStatusCode(undefined, 'sc')).toBeUndefined();
        expect(optionalHttpStatusCode(429, 'sc')).toBe(429);
        expect(() => optionalHttpStatusCode(99, 'sc')).toThrow(TypeError);
        expect(() => optionalHttpStatusCode(600, 'sc')).toThrow(TypeError);

        expect(createStatsEventId('req')).toBeTruthy();
        expect(normalizeStrictEventId(undefined, 'req', 'id')).toBeTruthy();
        expect(normalizeStrictEventId(' req-1:a ', 'req', 'id')).toBe('req-1:a');
        expect(() => normalizeStrictEventId(42, 'req', 'id')).toThrow(TypeError);
        expect(() => normalizeStrictEventId('bad id', 'req', 'id')).toThrow(TypeError);

        const originalCrypto = globalThis.crypto;
        Object.defineProperty(globalThis, 'crypto', {value: undefined, configurable: true});
        try {
            expect(createStatsEventId('fallback')).toMatch(/^fallback-/);
        } finally {
            Object.defineProperty(globalThis, 'crypto', {value: originalCrypto, configurable: true});
        }
    });
});

describe('翻译统计紧凑元组编解码与聚合', () => {
    it('校验、压缩、解包事件并兼容旧版 v1 汇总与请求记录转换', () => {
        const normalized = normalizeTranslationRequestEvent({
            id: 'req-1',
            schemaVersion: 1,
            startedAt: 1_000,
            durationMs: 320,
            serviceId: 'openai',
            model: 'gpt-4o',
            mode: 'batch',
            segmentCount: 3,
            sourceChars: 120,
            source: 'partial',
            cachedSegments: 1,
            outcome: 'error',
            errorKind: 'rate-limit',
            statusCode: 429,
            routes: ['google', 'microsoft', 'google', ''],
        });
        expect(normalized.routes).toEqual(['google', 'microsoft']);
        const packed = packTranslationRequestRecord(normalized);
        expect(unpackTranslationRequestRecord(packed)).toEqual(normalized);

        // 省略可选项和默认回退分支
        const minimal = normalizeTranslationRequestEvent({
            startedAt: 2_000,
            durationMs: 100,
            serviceId: 'microsoft',
            mode: 'single',
            segmentCount: 1,
            sourceChars: 10,
            source: 'network',
            cachedSegments: 0,
            outcome: 'success',
        });
        expect(minimal.model).toBe('');
        expect(unpackTranslationRequestRecord(packTranslationRequestRecord(minimal))).toEqual(minimal);
        expect(unpackTranslationRequestRecord({
            id: 'x', t: 1, d: 2, s: 's', md: 99, sg: 1, ch: 1, sr: 99, o: 99,
        })).toMatchObject({mode: 'single', source: 'network', outcome: 'success'});

        // 非法事件拒绝
        expect(() => normalizeTranslationRequestEvent(null as never)).toThrow(TypeError);
        expect(() => normalizeTranslationRequestEvent({...minimal, schemaVersion: 99 as never})).toThrow(TypeError);
        expect(() => normalizeTranslationRequestEvent({...minimal, cachedSegments: 2})).toThrow(TypeError);

        // 未知错误归类 unknown、无效状态码省略
        const unknownErr = normalizeTranslationRequestEvent({
            ...minimal,
            outcome: 'timeout',
            errorKind: 'nonexistent' as never,
            statusCode: 999,
        });
        expect(unknownErr.errorKind).toBe('unknown');
        expect(unknownErr.statusCode).toBeUndefined();

        // 线路尝试归一化
        expect(normalizeTranslationRouteAttempts('bad')).toEqual([]);
        expect(normalizeTranslationRouteAttempts([
            null,
            {route: 123, outcome: 'success', durationMs: 10, chars: 5},
            {route: 'google', outcome: 'success', durationMs: -1, chars: 5},
            {route: 'google', outcome: 'success', durationMs: 10, chars: -1},
            {route: 'google', outcome: 'success', durationMs: 80, chars: 12},
        ])).toEqual([{route: 'google', outcome: 'success', durationMs: 80, chars: 12}]);

        // 元组克隆与合并
        expect(cloneStatsTuple([1, -5, Number.NaN])).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        expect(cloneStatsTuple()).toEqual(createEmptyStatsTuple());
        expect(cloneRouteTuple([2, -1])).toEqual([2, 0, 0, 0, 0, 0, 0, 0, 0]);
        expect(cloneRouteTuple()).toEqual(createEmptyRouteTuple());

        const tupleA = createEmptyStatsTuple();
        const tupleB = createEmptyStatsTuple();
        tupleB[STATS_TUPLE.REQ] = 3;
        tupleB[STATS_TUPLE.LAT_MAX_MS] = 500;
        mergeTranslationTuples(tupleA, tupleB);
        expect(tupleA[STATS_TUPLE.LAT_MAX_MS]).toBe(500);
        mergeTranslationTuples(tupleA, [1]);
        expect(tupleA[STATS_TUPLE.REQ]).toBe(4);
        expect(tupleA[STATS_TUPLE.LAT_MAX_MS]).toBe(500);

        const rA = createEmptyRouteTuple();
        const rB = createEmptyRouteTuple();
        rB[ROUTE_TUPLE.ATTEMPTS] = 2;
        rB[ROUTE_TUPLE.LAT_MAX_MS] = 300;
        mergeRouteTuples(rA, rB);
        mergeRouteTuples(rA, [1]);
        expect(rA[ROUTE_TUPLE.ATTEMPTS]).toBe(3);
        expect(rA[ROUTE_TUPLE.LAT_MAX_MS]).toBe(300);

        const errMap: Record<string, number> = {};
        mergeSparseErrorMaps(errMap, undefined);
        mergeSparseErrorMaps(errMap, {'1': 2, '2': 0});
        mergeSparseErrorMaps(errMap, {'1': 3});
        expect(finalizeSparseErrorMap(errMap)).toEqual({'1': 5});
        expect(finalizeSparseErrorMap({})).toBeUndefined();

        // 旧版 v1 转换
        expect(convertLegacyTranslationRollup(null)).toBeNull();
        expect(convertLegacyTranslationRollup({bucketStart: -1, serviceId: 'x'})).toBeNull();
        expect(convertLegacyTranslationRollup({bucketStart: 1000, serviceId: '  '})).toBeNull();
        const legacyRollup = convertLegacyTranslationRollup({
            bucketStart: 1_000,
            serviceId: 'openai',
            model: 'gpt-4o',
            requestCount: 5,
            outcomes: {success: 4, error: 1, timeout: 0, cancelled: 0},
            sources: {network: 3, cache: 1, partial: 1, shared: 0},
            errorKinds: {'rate-limit': 1, unknown: 0},
            segmentCount: 8,
            cachedSegments: 2,
            sharedSegments: 0,
            sourceChars: 400,
            latencyCount: 3,
            latencyDurationMs: 900,
            latencyMaxDurationMs: 450,
        });
        expect(legacyRollup?.tuple[STATS_TUPLE.REQ]).toBe(5);
        expect(legacyRollup?.errors).toEqual({'1': 1});
        expect(convertLegacyTranslationRollup({bucketStart: 1_000, serviceId: 'm'})?.model).toBe('');

        expect(convertLegacyRouteRollup(null)).toBeNull();
        expect(convertLegacyRouteRollup({bucketStart: -1, serviceId: 'free', route: 'g'})).toBeNull();
        expect(convertLegacyRouteRollup({bucketStart: 1_000, serviceId: '', route: 'g'})).toBeNull();
        expect(convertLegacyRouteRollup({bucketStart: 1_000, serviceId: 'free', route: ''})).toBeNull();
        const legacyRoute = convertLegacyRouteRollup({
            bucketStart: 1_000,
            serviceId: 'freeTranslation',
            route: 'google',
            attemptCount: 2,
            outcomes: {success: 2},
            chars: 20,
            latencyCount: 2,
            latencyDurationMs: 400,
            latencyMaxDurationMs: 250,
        });
        expect(legacyRoute?.tuple[ROUTE_TUPLE.LAT_MAX_MS]).toBe(250);
        expect(convertLegacyRouteRollup({bucketStart: 1_000, serviceId: 'free', route: 'g'})?.tuple[ROUTE_TUPLE.ATTEMPTS]).toBe(0);

        expect(convertLegacyTranslationRequest(null)).toBeNull();
        expect(convertLegacyTranslationRequest({bad: true})).toBeNull();
        expect(convertLegacyTranslationRequest(minimal)?.s).toBe('microsoft');
    });

    it('单次遍历折叠多来源、多结果事件与线路尝试，构建完整快照与筛选维度', () => {
        const now = new Date(2026, 4, 15, 15, 10, 0).getTime();
        const h1 = localHourMinuteKey(new Date(2026, 4, 15, 14, 10, 0).getTime());
        const d1 = localDayKey(now);
        const dOld = localDayKey(shiftLocalDays(now, -40));

        const t1 = createEmptyStatsTuple();
        const e1: Record<string, number> = {};
        const events = [
            normalizeTranslationRequestEvent({startedAt: now, durationMs: 200, serviceId: 'openai', model: 'gpt-4o', mode: 'single', segmentCount: 2, sourceChars: 100, source: 'network', cachedSegments: 0, outcome: 'success'}),
            normalizeTranslationRequestEvent({startedAt: now, durationMs: 600, serviceId: 'openai', model: 'gpt-4o', mode: 'batch', segmentCount: 2, sourceChars: 80, source: 'partial', cachedSegments: 1, outcome: 'success'}),
            normalizeTranslationRequestEvent({startedAt: now, durationMs: 5, serviceId: 'openai', model: 'gpt-4o', mode: 'single', segmentCount: 1, sourceChars: 40, source: 'cache', cachedSegments: 1, outcome: 'success'}),
            normalizeTranslationRequestEvent({startedAt: now, durationMs: 10, serviceId: 'openai', model: 'gpt-4o', mode: 'single', segmentCount: 2, sourceChars: 60, source: 'shared', cachedSegments: 0, outcome: 'success'}),
            normalizeTranslationRequestEvent({startedAt: now, durationMs: 500, serviceId: 'openai', model: 'gpt-4o', mode: 'single', segmentCount: 1, sourceChars: 20, source: 'network', cachedSegments: 0, outcome: 'error', errorKind: 'rate-limit'}),
            normalizeTranslationRequestEvent({startedAt: now, durationMs: 1_000, serviceId: 'openai', model: 'gpt-4o', mode: 'single', segmentCount: 1, sourceChars: 20, source: 'network', cachedSegments: 0, outcome: 'timeout', errorKind: 'timeout'}),
            normalizeTranslationRequestEvent({startedAt: now, durationMs: 50, serviceId: 'openai', model: 'gpt-4o', mode: 'single', segmentCount: 1, sourceChars: 20, source: 'network', cachedSegments: 0, outcome: 'cancelled'}),
        ];
        expect(isTranslationLatencySample(events[0]!)).toBe(true);
        expect(isTranslationLatencySample(events[2]!)).toBe(false);
        for (const event of events) foldTranslationEventIntoTuple(t1, e1, event);

        // 也测试非法 errorKind 索引不会崩溃
        foldTranslationEventIntoTuple(createEmptyStatsTuple(), {}, {...events[4]!, errorKind: 'bad' as never});
        expect(tupleToTranslationStatsTotals([], {'99': 1, '1': 0}).errorKinds.unknown).toBe(0);

        const t2 = createEmptyStatsTuple();
        foldTranslationEventIntoTuple(t2, {}, normalizeTranslationRequestEvent({
            startedAt: now, durationMs: 120, serviceId: 'freeTranslation', mode: 'single', segmentCount: 1, sourceChars: 30, source: 'network', cachedSegments: 0, outcome: 'success',
        }));

        const routeTuple = createEmptyRouteTuple();
        foldRouteAttemptIntoTuple(routeTuple, {route: 'google', outcome: 'success', durationMs: 300, chars: 20});
        foldRouteAttemptIntoTuple(routeTuple, {route: 'google', outcome: 'success', durationMs: 100, chars: 10});
        foldRouteAttemptIntoTuple(routeTuple, {route: 'google', outcome: 'error', durationMs: 50, chars: 10});
        foldRouteAttemptIntoTuple(routeTuple, {route: 'google', outcome: 'timeout', durationMs: 400, chars: 10});
        foldRouteAttemptIntoTuple(routeTuple, {route: 'google', outcome: 'cancelled', durationMs: 10, chars: 10});
        const routeTuple2 = createEmptyRouteTuple();
        foldRouteAttemptIntoTuple(routeTuple2, {route: 'microsoft', outcome: 'error', durationMs: 50, chars: 5});

        const snapshot = buildTranslationStatsSnapshot({
            now,
            filter: {range: '7d'},
            earliestTimestamp: now - 86_400_000,
            logTotalCount: 7,
            rollups: [
                {d: d1, s: 'openai', m: 'gpt-4o', v: t1, e: e1},
                {d: d1, s: 'openai', m: 'gpt-4o', v: t2},
                {d: d1, s: 'freeTranslation', m: '', v: t2},
                {d: dOld, s: 'oldService', m: '', v: t2},
            ],
            routeRollups: [
                {d: d1, s: 'freeTranslation', r: 'google', v: routeTuple},
                {d: d1, s: 'freeTranslation', r: 'google', v: routeTuple},
                {d: d1, s: 'freeTranslation', r: 'microsoft', v: routeTuple2},
                {d: dOld, s: 'freeTranslation', r: 'stale', v: routeTuple},
            ],
        });

        expect(snapshot.totals.requestCount).toBe(9);
        expect(snapshot.totals.completed).toBe(6);
        expect(snapshot.totals.failed).toBe(2);
        expect(snapshot.totals.cancelled).toBe(1);
        expect(snapshot.totals.successRate).toBeCloseTo(6 / 8);
        expect(snapshot.totals.cacheHits).toBe(2);
        expect(snapshot.totals.sharedHits).toBe(1);
        expect(snapshot.totals.reuseCount).toBe(4);
        expect(snapshot.totals.averageDurationMs).toBeCloseTo((200 + 600 + 120 + 120) / 4);
        expect(snapshot.totals.maxDurationMs).toBe(600);
        expect(snapshot.totals.errorKinds['rate-limit']).toBe(1);
        expect(snapshot.totals.errorKinds.timeout).toBe(1);
        expect(snapshot.services[0]).toMatchObject({serviceId: 'openai', model: 'gpt-4o', requestCount: 8});
        expect(snapshot.availableServices).toEqual(['freeTranslation', 'oldService', 'openai']);
        expect(snapshot.availableModels).toEqual({openai: ['gpt-4o']});
        expect(snapshot.routes[0]).toMatchObject({route: 'google', attemptCount: 10, averageDurationMs: 200, maxDurationMs: 300});
        expect(snapshot.routes[1]).toMatchObject({route: 'microsoft', attemptCount: 1, averageDurationMs: null, maxDurationMs: null});

        // 今日按小时模式 + 服务/模型筛选 + 同值稳定排序
        const hourlySnap = buildTranslationStatsSnapshot({
            now,
            filter: {range: 'today', serviceId: 'openai', model: 'gpt-4o'},
            rollups: [
                {h: h1, s: 'openai', m: 'gpt-4o', v: t1, e: e1},
                {h: h1, s: 'other', m: 'm', v: t2},
            ],
            routeRollups: [
                {h: h1, s: 'freeTranslation', r: 'google', v: routeTuple},
                {h: h1, s: 'openai', r: 'r-b', v: routeTuple2},
                {h: h1, s: 'openai', r: 'r-a', v: routeTuple2},
            ],
        });
        expect(hourlySnap.timeline.length).toBeGreaterThanOrEqual(23);
        expect(hourlySnap.totals.requestCount).toBe(7);
        expect(hourlySnap.routes.map((r) => r.route)).toEqual(['r-a', 'r-b']);

        // 同请求数服务与空快照覆盖
        const tieSnap = buildTranslationStatsSnapshot({
            now,
            filter: {range: '7d'},
            rollups: [
                {d: d1, s: 'b-svc', m: 'm2', v: t2},
                {d: d1, s: 'a-svc', m: 'm2', v: t2},
                {d: d1, s: 'a-svc', m: 'm1', v: t2},
            ],
        });
        expect(tieSnap.services.map((item) => `${item.serviceId}:${item.model}`)).toEqual(['a-svc:m1', 'a-svc:m2', 'b-svc:m2']);

        const emptySnap = buildTranslationStatsSnapshot({rollups: [], filter: {range: '7d'}});
        expect(emptySnap.totals).toEqual(emptyTranslationStatsTotals());
        expect(emptySnap.services).toEqual([]);
        expect(emptySnap.routes).toEqual([]);

        expect(normalizeTranslationStatsFilter({range: 'today', serviceId: ' s ', model: ' m '})).toEqual({
            range: 'today', serviceId: 's', model: 'm',
        });
        expect(normalizeTranslationStatsFilter({model: 'ignored-without-service'})).toEqual({range: '7d'});
        expect(collectTranslationStatsDimensions([
            {serviceId: 'b', model: 'm2'},
            {serviceId: 'a', model: 'm1'},
            {serviceId: 'b', model: 'm1'},
        ])).toEqual([
            {serviceId: 'a', models: ['m1']},
            {serviceId: 'b', models: ['m1', 'm2']},
        ]);

        // 零尝试线路 share/successRate/averageChars 分支
        const zeroRouteSnap = buildTranslationStatsSnapshot({
            now,
            filter: {range: '7d'},
            rollups: [{d: d1, s: 'a', m: '', v: createEmptyStatsTuple()}],
            routeRollups: [
                {d: d1, s: 'b', r: 'r', v: createEmptyRouteTuple()},
                {d: d1, s: 'a', r: 'r', v: createEmptyRouteTuple()},
            ],
        });
        expect(zeroRouteSnap.services[0]?.share).toBe(0);
        expect(zeroRouteSnap.routes[0]).toMatchObject({serviceId: 'a', successRate: null, averageChars: null, share: 0});

        // 显式传入 dimensions 时保留调用方维度副本，不再重扫 rollups 构造维度
        const explicitDimSnap = buildTranslationStatsSnapshot({
            now,
            filter: {range: '7d'},
            rollups: [{d: d1, s: 'a-svc', m: 'm1', v: t2}, {d: d1, s: 'a-svc', m: 'm2', v: t2}],
            dimensions: [{serviceId: 'custom', models: ['x']}],
        });
        expect(explicitDimSnap.dimensions).toEqual([{serviceId: 'custom', models: ['x']}]);
    });
});
