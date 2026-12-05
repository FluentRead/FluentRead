import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    FluentReadTranslationStatsDatabase,
    getTranslationStatsRepository,
    TRANSLATION_STATS_DATABASE_NAME,
    TranslationStatsRepository,
} from '@/src/platform/storage/translationStatsRepository';
import type {TranslationRequestStatsEvent} from '@/src/core/stats/translationStatsTypes';

const openDatabases: Dexie[] = [];

function createDb(prefix = 'stats-v3'): FluentReadTranslationStatsDatabase {
    const db = new FluentReadTranslationStatsDatabase(`${prefix}-${Math.random().toString(36).slice(2)}`);
    openDatabases.push(db);
    return db;
}

function makeEvent(overrides: Partial<TranslationRequestStatsEvent> = {}): TranslationRequestStatsEvent {
    return {
        startedAt: new Date(2026, 4, 15, 10, 15, 0).getTime(),
        durationMs: 250,
        serviceId: 'openai',
        model: 'gpt-4o',
        mode: 'single',
        segmentCount: 2,
        sourceChars: 100,
        source: 'network',
        cachedSegments: 0,
        outcome: 'success',
        ...overrides,
    };
}

afterEach(async () => {
    vi.restoreAllMocks();
    while (openDatabases.length > 0) {
        const db = openDatabases.pop()!;
        db.close();
        await Dexie.delete(db.name);
    }
});

describe('翻译统计 Dexie v3 仓库', () => {
    it('同步缓冲预折叠写入两层汇总与精简日志，并支持今日小时与多日查询', async () => {
        const now = new Date(2026, 4, 15, 14, 30, 0).getTime();
        const timers: Array<() => void> = [];
        const cleared: number[] = [];
        const warn = vi.fn();
        const db = createDb();
        const repo = new TranslationStatsRepository(db, {
            now: () => now,
            flushDelayMs: 500,
            maxBufferedEvents: 4,
            setTimer: (callback) => {
                timers.push(callback);
                return timers.length;
            },
            clearTimer: (handle) => cleared.push(handle as number),
            warn,
        });

        // 非法事件被拒绝但不抛错
        repo.record({} as TranslationRequestStatsEvent);
        expect(warn).toHaveBeenCalledOnce();

        // 过时代次事件被静默忽略
        repo.record(makeEvent(), repo.captureGeneration() + 1);

        // 连续入队触发定时器与合批
        repo.record(makeEvent({
            id: 'r-1',
            startedAt: new Date(2026, 4, 15, 10, 5, 0).getTime(),
            durationMs: 200,
            outcome: 'success',
        }));
        repo.record(makeEvent({
            id: 'r-2',
            startedAt: new Date(2026, 4, 15, 10, 25, 0).getTime(),
            durationMs: 600,
            outcome: 'error',
            errorKind: 'rate-limit',
            statusCode: 429,
        }));
        repo.record(makeEvent({
            id: 'r-3',
            startedAt: new Date(2026, 4, 14, 9, 0, 0).getTime(),
            serviceId: 'freeTranslation',
            model: '',
            durationMs: 300,
            routes: ['google'],
            routeAttempts: [
                {route: 'google', outcome: 'success', durationMs: 280, chars: 100},
                {route: 'google', outcome: 'success', durationMs: 120, chars: 50},
                {route: 'microsoft', outcome: 'timeout', durationMs: 500, chars: 100},
            ],
        }));

        expect(timers).toHaveLength(1);
        timers[0]!();
        await repo.flush();

        // 同批再写一次到同一小时/日桶以验证已有汇总合并
        repo.record(makeEvent({
            id: 'r-4',
            startedAt: new Date(2026, 4, 15, 10, 45, 0).getTime(),
            durationMs: 400,
            serviceId: 'freeTranslation',
            model: '',
            routes: ['google'],
            routeAttempts: [{route: 'google', outcome: 'success', durationMs: 120, chars: 40}],
        }));
        // 达到 maxBufferedEvents 立即自动 flush
        repo.record(makeEvent({id: 'r-5', startedAt: new Date(2026, 4, 15, 11, 0, 0).getTime()}));
        repo.record(makeEvent({id: 'r-6', startedAt: new Date(2026, 4, 15, 11, 5, 0).getTime()}));
        repo.record(makeEvent({id: 'r-7', startedAt: new Date(2026, 4, 15, 11, 10, 0).getTime()}));
        expect(cleared.length).toBeGreaterThan(0);

        const today = await repo.getDashboard({range: 'today'}, now);
        expect(today.totals.requestCount).toBe(6);
        expect(today.totals.errorKinds['rate-limit']).toBe(1);
        expect(today.routes).toHaveLength(1);
        expect(today.logTotalCount).toBe(7);

        const week = await repo.getDashboard({range: '7d'}, now);
        expect(week.totals.requestCount).toBe(7);
        expect(week.routes).toHaveLength(2);
        expect(week.availableServices).toEqual(['freeTranslation', 'openai']);
        expect(week.earliestTimestamp).toBe(new Date(2026, 4, 14, 0, 0, 0, 0).getTime());

        // 指定非免费服务跳过线路表查询
        const openaiOnly = await repo.getDashboard({range: '7d', serviceId: 'openai'}, now);
        expect(openaiOnly.routes).toEqual([]);
        const openaiToday = await repo.getDashboard({range: 'today', serviceId: 'openai'}, now);
        expect(openaiToday.routes).toEqual([]);

        // 请求记录分页：recent 与 slowest + 筛选
        const recent = await repo.getRequestLog({filter: {range: '7d'}, sort: 'recent', limit: 2, offset: 0}, now);
        expect(recent.totalCount).toBe(7);
        expect(recent.items.map((item) => item.id)).toEqual(['r-7', 'r-6']);

        const slowest = await repo.getRequestLog({
            filter: {range: '7d', serviceId: 'openai', model: 'gpt-4o', source: 'network', outcome: 'error'},
            sort: 'slowest',
            limit: 10,
        }, now);
        expect(slowest.totalCount).toBe(1);
        expect(slowest.items[0]?.id).toBe('r-2');

        const slowestTie = await repo.getRequestLog({
            filter: {range: '7d', serviceId: 'openai'},
            sort: 'slowest',
            limit: 10,
        }, now);
        expect(slowestTie.items[0]?.id).toBe('r-2');

        // 覆盖无 model 记录与同耗时同时间 tie-break
        repo.record(makeEvent({id: 'same-a', startedAt: now - 10, durationMs: 100, serviceId: 'freeTranslation', model: ''}));
        repo.record(makeEvent({id: 'same-b', startedAt: now - 10, durationMs: 100, serviceId: 'freeTranslation', model: ''}));
        await repo.flush();
        const freeLogs = await repo.getRequestLog({filter: {range: '7d', serviceId: 'freeTranslation', model: ''}, sort: 'slowest'}, now);
        expect(freeLogs.items.length).toBeGreaterThanOrEqual(2);
    });

    it('支持上限裁剪、过期汇总清理、prune()、clear() 代次隔离与错误兜底', async () => {
        let clock = new Date(2026, 4, 15, 12, 0, 0).getTime();
        const warn = vi.fn();
        const db = createDb();
        const repo = new TranslationStatsRepository(db, {
            now: () => clock,
            maxStoredRequests: 3,
            hourlyRetentionHours: 48,
            dailyRetentionDays: 90,
            retentionPruneIntervalMs: 1_000,
            warn,
        });

        // 写入 5 条（含 1 条 100 天前的旧数据）验证上限与保留裁剪
        repo.record(makeEvent({id: 'old', startedAt: clock - 100 * 86_400_000}));
        repo.record(makeEvent({id: 'm1', startedAt: clock - 4_000}));
        repo.record(makeEvent({id: 'm2', startedAt: clock - 3_000}));
        repo.record(makeEvent({id: 'm3', startedAt: clock - 2_000}));
        repo.record(makeEvent({id: 'm4', startedAt: clock - 1_000}));
        await repo.flush();

        expect(await db.requests.count()).toBe(3);
        // 100 天前日汇总已被保留窗口清理
        const snap = await repo.getDashboard({range: '30d'}, clock);
        expect(snap.totals.requestCount).toBe(4);

        // 重复 flush 空队列和复用同代次 scheduledFlush
        const p1 = repo.flush();
        const p2 = repo.flush();
        expect(p1).toBe(p2);
        await p1;

        // 估算超限但实际无溢出分支（外部删库后写入）
        await db.requests.clear();
        repo.record(makeEvent({id: 'after-external-clear', startedAt: clock}));
        await repo.flush();
        expect(await db.requests.count()).toBe(1);

        // 显式 prune 覆盖无溢出和有溢出两条分支
        await repo.prune(clock);
        await db.requests.bulkPut([
            {id: 'x1', t: clock + 1, d: 10, s: 's', md: 0, sg: 1, ch: 1, sr: 0, o: 0},
            {id: 'x2', t: clock + 2, d: 10, s: 's', md: 0, sg: 1, ch: 1, sr: 0, o: 0},
            {id: 'x3', t: clock + 3, d: 10, s: 's', md: 0, sg: 1, ch: 1, sr: 0, o: 0},
        ]);
        clock += 2_000;
        await repo.prune(clock);
        expect(await db.requests.count()).toBe(3);

        // 只有 hourly 记录（无 daily）时 earliestTimestamp 仍能正确回退
        await db.daily.clear();
        const hourlyOnly = await repo.getDashboard({range: 'today'}, clock);
        expect(hourlyOnly.earliestTimestamp).not.toBeNull();

        // clear 取消待写定时器（不经 flush）并作废排队中的旧 flush 与旧代次
        const genBeforeClear = repo.captureGeneration();
        repo.record(makeEvent({id: 'dropped-timer', startedAt: clock}), genBeforeClear);
        await repo.clear();

        repo.record(makeEvent({id: 'dropped-flush', startedAt: clock}));
        const staleFlush = repo.flush();
        const clearPromise = repo.clear();
        const freshFlush = repo.flush();
        await Promise.all([staleFlush, clearPromise, freshFlush]);
        expect(await db.requests.count()).toBe(0);
        const empty = await repo.getDashboard({}, clock);
        expect(empty.earliestTimestamp).toBeNull();

        // 覆盖默认 options (now / setTimer / clearTimer / warn)
        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const defaultRepo = new TranslationStatsRepository(createDb('stats-defaults'));
        defaultRepo.record({} as TranslationRequestStatsEvent);
        expect(consoleWarn).toHaveBeenCalledOnce();
        defaultRepo.record(makeEvent({id: 'def-1', startedAt: Date.now()}));
        await defaultRepo.flush();
        expect((await defaultRepo.getDashboard()).totals.requestCount).toBe(1);

        // 存储写失败不会让串行链卡死
        vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('disk full'));
        repo.record(makeEvent({id: 'fail-once', startedAt: clock}));
        await expect(repo.flush()).rejects.toThrow('disk full');
        expect(warn).toHaveBeenCalledWith('[FluentRead] translation stats storage failed:', expect.any(Error));
    });

    it('从旧版 Dexie v2 无损升级到 v3：折叠小时汇总与线路并压缩保留最近请求', async () => {
        const dbName = `stats-upgrade-${Math.random().toString(36).slice(2)}`;
        const now = Date.now();
        const recentHour = Math.floor(now / 3_600_000) * 3_600_000;
        const weekAgo = recentHour - 7 * 86_400_000;
        const expired = recentHour - 120 * 86_400_000;

        const legacyDb = new Dexie(dbName);
        legacyDb.version(2).stores({
            requests: '&id, startedAt, [startedAt+id]',
            rollups: '[bucketStart+serviceId+model], bucketStart, [serviceId+model]',
            routes: '[bucketStart+serviceId+route], bucketStart',
        });
        await legacyDb.open();
        await legacyDb.table('rollups').bulkPut([
            {
                bucketStart: recentHour,
                serviceId: 'openai',
                model: 'gpt-4o',
                schemaVersion: 1,
                requestCount: 3,
                outcomes: {success: 2, error: 1, timeout: 0, cancelled: 0},
                sources: {network: 2, cache: 1, partial: 0, shared: 0},
                errorKinds: {'rate-limit': 1},
                segmentCount: 5,
                cachedSegments: 1,
                sharedSegments: 0,
                sourceChars: 300,
                latencyCount: 2,
                latencyDurationMs: 600,
                latencyMaxDurationMs: 400,
            },
            {
                bucketStart: recentHour,
                serviceId: 'microsoft',
                model: '',
                schemaVersion: 1,
                requestCount: 1,
                outcomes: {success: 1, error: 0, timeout: 0, cancelled: 0},
                sources: {network: 1, cache: 0, partial: 0, shared: 0},
                errorKinds: {},
                segmentCount: 1,
                cachedSegments: 0,
                sharedSegments: 0,
                sourceChars: 40,
                latencyCount: 1,
                latencyDurationMs: 100,
                latencyMaxDurationMs: 100,
            },
            {
                bucketStart: weekAgo,
                serviceId: 'freeTranslation',
                model: '',
                schemaVersion: 1,
                requestCount: 2,
                outcomes: {success: 2, error: 0, timeout: 0, cancelled: 0},
                sources: {network: 2, cache: 0, partial: 0, shared: 0},
                errorKinds: {},
                segmentCount: 2,
                cachedSegments: 0,
                sharedSegments: 0,
                sourceChars: 80,
                latencyCount: 2,
                latencyDurationMs: 200,
                latencyMaxDurationMs: 120,
            },
            {
                bucketStart: expired,
                serviceId: 'expired',
                model: '',
                requestCount: 99,
            },
            {bucketStart: -1, serviceId: 'corrupt', model: ''},
        ]);
        await legacyDb.table('routes').bulkPut([
            {
                bucketStart: recentHour,
                serviceId: 'freeTranslation',
                route: 'google',
                attemptCount: 2,
                outcomes: {success: 2},
                chars: 60,
                latencyCount: 2,
                latencyDurationMs: 300,
                latencyMaxDurationMs: 180,
            },
            {
                bucketStart: expired,
                serviceId: 'freeTranslation',
                route: 'old-route',
                attemptCount: 5,
            },
            {bucketStart: -1, serviceId: 'freeTranslation', route: 'bad'},
        ]);
        await legacyDb.table('requests').bulkPut([
            {
                id: 'legacy-1',
                schemaVersion: 1,
                startedAt: recentHour + 1_000,
                durationMs: 220,
                serviceId: 'openai',
                model: 'gpt-4o',
                mode: 'single',
                segmentCount: 1,
                sourceChars: 50,
                sourceBytes: 50,
                source: 'network',
                cachedSegments: 0,
                upstreamCalls: 1,
                upstreamMs: 200,
                outcome: 'success',
                routes: [],
            },
            {
                id: 'legacy-2',
                schemaVersion: 1,
                startedAt: recentHour + 1_000,
                durationMs: 180,
                serviceId: 'freeTranslation',
                model: '',
                mode: 'single',
                segmentCount: 1,
                sourceChars: 30,
                sourceBytes: 30,
                source: 'network',
                cachedSegments: 0,
                upstreamCalls: 1,
                upstreamMs: 180,
                outcome: 'success',
                routes: [],
            },
            {id: 'corrupt-req', startedAt: -5},
        ]);
        legacyDb.close();

        const upgradedDb = new FluentReadTranslationStatsDatabase(dbName);
        openDatabases.push(upgradedDb);
        const repo = new TranslationStatsRepository(upgradedDb, {now: () => now});
        const snap = await repo.getDashboard({range: '30d'}, now);
        expect(snap.totals.requestCount).toBe(6);
        expect(snap.totals.errorKinds['rate-limit']).toBe(1);
        expect(snap.routes).toHaveLength(1);
        expect(snap.routes[0]?.route).toBe('google');
        expect(snap.logTotalCount).toBe(2);

        const log = await repo.getRequestLog({filter: {range: '30d'}}, now);
        expect(log.items.map((item) => item.id)).toEqual(['legacy-2', 'legacy-1']);

        // 空库升级路径（覆盖 dailyMap/hourlyMap/routeDailyMap/routeHourlyMap/compactRequests 均为空）
        const emptyLegacyName = `stats-upgrade-empty-${Math.random().toString(36).slice(2)}`;
        const emptyLegacy = new Dexie(emptyLegacyName);
        emptyLegacy.version(2).stores({
            requests: '&id, startedAt, [startedAt+id]',
            rollups: '[bucketStart+serviceId+model], bucketStart, [serviceId+model]',
            routes: '[bucketStart+serviceId+route], bucketStart',
        });
        await emptyLegacy.open();
        emptyLegacy.close();
        const emptyUpgraded = new FluentReadTranslationStatsDatabase(emptyLegacyName);
        openDatabases.push(emptyUpgraded);
        expect((await new TranslationStatsRepository(emptyUpgraded).getDashboard()).totals.requestCount).toBe(0);
    });

    it('getTranslationStatsRepository 返回稳定默认单例', () => {
        const first = getTranslationStatsRepository();
        const second = getTranslationStatsRepository();
        expect(first).toBe(second);
        expect(first.database.name).toBe(TRANSLATION_STATS_DATABASE_NAME);
    });
});
