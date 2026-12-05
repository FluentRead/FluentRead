import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    FluentReadModelUsageDatabase,
    getModelUsageRepository,
    MODEL_USAGE_DATABASE_NAME,
    ModelUsageRepository,
} from '@/src/platform/storage/modelUsageRepository';
import type {ModelUsageEvent} from '@/src/core/stats/modelUsageTypes';

const openDatabases: Dexie[] = [];

function createDb(prefix = 'usage-v3'): FluentReadModelUsageDatabase {
    const db = new FluentReadModelUsageDatabase(`${prefix}-${Math.random().toString(36).slice(2)}`);
    openDatabases.push(db);
    return db;
}

function makeEvent(overrides: Partial<ModelUsageEvent> = {}): ModelUsageEvent {
    return {
        startedAt: new Date(2026, 4, 15, 11, 10, 0).getTime(),
        durationMs: 1_000,
        serviceId: 'openai',
        configuredModel: 'gpt-4o',
        purpose: 'translation',
        outcome: 'success',
        usageAvailability: 'reported',
        inputTokens: 400,
        outputTokens: 200,
        totalTokens: 600,
        cachedInputTokens: 100,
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

describe('模型用量 Dexie v3 仓库', () => {
    it('超出明细上限后仍通过两层紧凑汇总无损保留 30 天历史，并支持非阻塞缓冲写入', async () => {
        const now = new Date(2026, 4, 15, 15, 0, 0).getTime();
        const timers: Array<() => void> = [];
        const cleared: number[] = [];
        const warn = vi.fn();
        const db = createDb();
        const repo = new ModelUsageRepository(db, {
            now: () => now,
            maxStoredEvents: 3,
            maxBufferedEvents: 4,
            flushDelayMs: 500,
            setTimer: (callback) => {
                timers.push(callback);
                return timers.length;
            },
            clearTimer: (handle) => cleared.push(handle as number),
            warn,
        });

        // 忽略空数组与旧代次，非法事件仅告警不中断
        repo.recordBuffered([]);
        repo.recordBuffered([makeEvent()], repo.captureGeneration() + 1);
        repo.recordBuffered([{} as ModelUsageEvent]);
        expect(warn).toHaveBeenCalledOnce();

        // 跨日与同日共写入 5 条（超过 maxStoredEvents=3）
        const day1 = new Date(2026, 4, 12, 9, 0, 0).getTime();
        const day2 = new Date(2026, 4, 15, 10, 15, 0).getTime();
        repo.recordBuffered([
            makeEvent({id: 'e-1', startedAt: day1, totalTokens: 600, inputTokens: 400, outputTokens: 200}),
            makeEvent({id: 'e-2', startedAt: day1 + 1_000, totalTokens: 600, inputTokens: 400, outputTokens: 200}),
        ]);
        expect(timers).toHaveLength(1);
        timers[0]!();
        await repo.flush();

        // 先启动定时器，再追加不足阈值验证已有定时器分支，最后达到阈值取消定时器并触发 flush
        repo.recordBuffered([
            makeEvent({id: 'e-3', startedAt: day2, totalTokens: 600, inputTokens: 400, outputTokens: 200}),
        ]);
        repo.recordBuffered([
            makeEvent({id: 'e-4', startedAt: day2 + 1_000, totalTokens: 600, inputTokens: 400, outputTokens: 200}),
        ]);
        repo.recordBuffered([
            makeEvent({id: 'e-5', startedAt: day2 + 2_000, serviceId: 'claude', configuredModel: 'sonnet', cachedInputTokens: 0}),
            makeEvent({id: 'e-6', startedAt: day2 + 3_000, serviceId: 'claude', configuredModel: 'sonnet', cachedInputTokens: undefined}),
        ]);
        expect(cleared.length).toBeGreaterThan(0);
        await repo.flush();

        // 外部清表后估算超限但实际无溢出分支
        await db.events.clear();
        repo.recordBuffered([makeEvent({id: 'e-4', startedAt: day2 + 1_000})]);
        repo.recordBuffered([makeEvent({id: 'e-5', startedAt: day2 + 2_000, serviceId: 'claude', configuredModel: 'sonnet', cachedInputTokens: 0})]);
        repo.recordBuffered([makeEvent({id: 'e-6', startedAt: day2 + 3_000, serviceId: 'claude', configuredModel: 'sonnet', cachedInputTokens: undefined})]);
        await repo.flush();
        // 还原汇总前仅验证一次 flush 失败告警分支
        repo.recordBuffered([makeEvent({id: 'e-4', startedAt: day2 + 1_000, outputTokens: 999})]);
        await repo.flush();
        expect(warn).toHaveBeenCalledWith('[FluentRead] model usage flush failed:', expect.any(Error));

        const week = await repo.getDashboard({range: '7d'}, now);
        // events 表被裁剪为 3 条，但 7d 汇总完整保留全部写入（6 + 3 = 9 条）！
        expect(await db.events.count()).toBe(3);
        expect(week.logTotalCount).toBe(3);
        expect(week.summary.requestCount).toBe(9);
        expect(week.summary.totalTokens).toBe(5_400);
        expect(week.availableServices).toEqual(['claude', 'openai']);
        expect(week.earliestTimestamp).toBe(new Date(2026, 4, 12, 0, 0, 0, 0).getTime());

        const today = await repo.getDashboard({range: 'today'}, now);
        expect(today.summary.requestCount).toBe(7);
        expect(today.summary.totalTokens).toBe(4_200);

        // 单次遍历分页：支持筛选、cursor、offset、asOf
        const page1 = await repo.getRequestLog({filter: {range: '7d'}, limit: 2, asOf: day2 + 2_500}, now);
        expect(page1.totalCount).toBe(2);
        expect(page1.items.map((item) => item.id)).toEqual(['e-5', 'e-4']);
        expect(page1.nextCursor).toBeNull();

        const pageWithMore = await repo.getRequestLog({filter: {range: '7d'}, limit: 1}, now);
        expect(pageWithMore.nextCursor).toEqual({startedAt: day2 + 3_000, id: 'e-6'});
        const pageAfterCursor = await repo.getRequestLog({
            filter: {range: '7d'},
            cursor: pageWithMore.nextCursor!,
            limit: 10,
        }, now);
        expect(pageAfterCursor.items.map((item) => item.id)).toEqual(['e-5', 'e-4']);

        const cacheMiss = await repo.getRequestLog({
            filter: {range: '7d', serviceId: 'claude', model: 'sonnet', purpose: 'translation', outcome: 'success', cacheStatus: 'miss'},
        }, now);
        expect(cacheMiss.items.map((item) => item.id)).toEqual(['e-5']);
        const cacheUnreported = await repo.getRequestLog({
            filter: {range: '7d', cacheStatus: 'unreported'},
        }, now);
        expect(cacheUnreported.items.map((item) => item.id)).toEqual(['e-6']);
        const cacheHit = await repo.getRequestLog({
            filter: {range: '7d', cacheStatus: 'hit'},
        }, now);
        expect(cacheHit.items.map((item) => item.id)).toEqual(['e-4']);

        // 游标与 offset 校验错误分支
        await expect(repo.getRequestLog({filter: {range: '7d'}, offset: 0, cursor: {startedAt: 1, id: 'a'}}, now))
            .rejects.toThrow('不能同时使用');
        await expect(repo.getRequestLog({filter: {range: '7d'}, cursor: null as never}, now))
            .rejects.toThrow('游标必须是对象');
        await expect(repo.getRequestLog({filter: {range: '7d'}, cursor: {startedAt: 1, id: 1 as never}}, now))
            .rejects.toThrow('id 必须是字符串');
    });

    it('recordMany 保证幂等、不重复计入汇总，并支持并发合批与冲突隔离回退', async () => {
        const now = new Date(2026, 4, 15, 12, 0, 0).getTime();
        const db = createDb();
        const repo = new ModelUsageRepository(db, {now: () => now, maxStoredEvents: 100});

        expect(await repo.recordMany([])).toBe(0);
        expect(await repo.recordMany([makeEvent({id: 'stale'})], repo.captureGeneration() + 1)).toBe(0);

        const e1 = makeEvent({id: 'same-1', startedAt: now});
        expect(await repo.recordMany([e1, e1])).toBe(1);
        expect(await repo.recordMany([e1])).toBe(0);
        // 重试绝不能把汇总翻倍
        expect((await repo.getDashboard({range: 'today'}, now)).summary.requestCount).toBe(1);

        // 批内冲突立即拒绝
        await expect(repo.recordMany([e1, {...e1, outputTokens: 999}])).rejects.toThrow('id 冲突');
        // 与库内已有记录冲突拒绝
        await expect(repo.recordMany([{...e1, outputTokens: 999}])).rejects.toThrow('id 冲突');

        // 并发合批（先占住 activeWrite，使后续多批真正进入同一 commitWriteBatch）
        const e2 = makeEvent({id: 'c-2', startedAt: now + 1});
        const e3 = makeEvent({id: 'c-3', startedAt: now + 2});
        const lead = repo.recordMany([makeEvent({id: 'lead-1', startedAt: now})]);
        const [r1, r2, r3, r4, r5] = await Promise.allSettled([
            repo.recordMany([e2]),
            repo.recordMany([e3, e2]),
            repo.recordMany([{...e2, outputTokens: 888}]),
            repo.recordMany([e1]),
            repo.recordMany([makeEvent({id: 'c-empty', startedAt: now + 2})], repo.captureGeneration()),
        ]);
        await lead;
        expect(r1).toEqual({status: 'fulfilled', value: 1});
        expect(r2).toEqual({status: 'fulfilled', value: 1});
        expect(r3.status).toBe('rejected');
        expect(r4).toEqual({status: 'fulfilled', value: 0});
        expect(r5).toEqual({status: 'fulfilled', value: 1});

        // 并发合批中全为已存在记录（pendingAll.length === 0）与库内冲突走 safeItems 回退分支
        const lead2 = repo.recordMany([makeEvent({id: 'lead-2', startedAt: now + 3})]);
        const [dupA, dupB] = await Promise.all([repo.recordMany([e1]), repo.recordMany([e2])]);
        await lead2;
        expect([dupA, dupB]).toEqual([0, 0]);

        const e4 = makeEvent({id: 'c-4', startedAt: now + 4});
        const lead3 = repo.recordMany([makeEvent({id: 'lead-3', startedAt: now + 4})]);
        const [fallbackOk, fallbackConflict] = await Promise.allSettled([
            repo.recordMany([e4]),
            repo.recordMany([{...e1, outputTokens: 777}]),
        ]);
        await lead3;
        expect(fallbackOk).toEqual({status: 'fulfilled', value: 1});
        expect(fallbackConflict.status).toBe('rejected');

        // 并发合批执行 bulkGet 期间 clear 推进代次（覆盖事务内代次失效分支）
        const gen = repo.captureGeneration();
        const origBulkGet = db.events.bulkGet.bind(db.events);
        const bulkGetSpy = vi.spyOn(db.events, 'bulkGet').mockImplementation((keys) => origBulkGet(keys).then((result) => {
            if (keys.includes('g-1')) {
                bulkGetSpy.mockRestore();
                void repo.clear();
            }
            return result;
        }));
        const lead4 = repo.recordMany([makeEvent({id: 'lead-4', startedAt: now + 5})], gen);
        const queuedA = repo.recordMany([makeEvent({id: 'g-1', startedAt: now + 5})], gen);
        const queuedB = repo.recordMany([makeEvent({id: 'g-2', startedAt: now + 6})], gen);
        repo.recordBuffered([makeEvent({id: 'buf-timer', startedAt: now + 7})], gen);
        await Promise.all([lead4, queuedA, queuedB]);
        await repo.clear();

        // 再验证排队项在 commitWriteBatch 开始前就已被 clear 作废（覆盖 active 过滤分支）
        const gen2 = repo.captureGeneration();
        const lead5 = repo.recordMany([makeEvent({id: 'lead-5', startedAt: now + 8})], gen2);
        const staleQueued = repo.recordMany([makeEvent({id: 'stale-q', startedAt: now + 8})], gen2);
        await repo.clear();
        expect(await staleQueued).toBe(0);
        await lead5;
        expect(await db.events.count()).toBe(0);

        // 覆盖默认构造参数 (now / setTimer / clearTimer / warn)
        const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const defaultRepo = new ModelUsageRepository(createDb('usage-defaults'));
        defaultRepo.recordBuffered([{} as ModelUsageEvent]);
        expect(consoleWarn).toHaveBeenCalledOnce();
        defaultRepo.recordBuffered([makeEvent({id: 'def-u1', startedAt: Date.now()})]);
        await defaultRepo.flush();
        expect((await defaultRepo.getDashboard()).summary.requestCount).toBe(1);
    });

    it('兼容 v1 备份导出导入、prune() 与 clear()，且 v2->v3 升级自动回填历史汇总', async () => {
        const dbName = `usage-upgrade-${Math.random().toString(36).slice(2)}`;
        const now = Date.now();
        const recent = now - 60_000;
        const weekAgo = now - 5 * 86_400_000;

        // 构造旧版 v2 数据库
        const legacy = new Dexie(dbName);
        legacy.version(2).stores({
            events: '&id, startedAt, [startedAt+id], serviceId, model, [serviceId+model], purpose, outcome, usageAvailability',
        });
        await legacy.open();
        await legacy.table('events').bulkPut([
            {
                id: 'legacy-1',
                schemaVersion: 1,
                startedAt: recent,
                durationMs: 1_000,
                serviceId: 'openai',
                configuredModel: 'gpt-4o',
                model: 'gpt-4o',
                purpose: 'translation',
                outcome: 'success',
                usageAvailability: 'reported',
                inputTokens: 300,
                outputTokens: 100,
                totalTokens: 400,
                cachedInputTokens: 50,
            },
            {
                id: 'legacy-2',
                schemaVersion: 1,
                startedAt: weekAgo,
                durationMs: 800,
                serviceId: 'claude',
                configuredModel: 'sonnet',
                model: 'sonnet',
                purpose: 'writing',
                outcome: 'success',
                usageAvailability: 'reported',
                inputTokens: 500,
                outputTokens: 200,
                totalTokens: 700,
            },
            {
                id: 'legacy-1b',
                schemaVersion: 1,
                startedAt: recent,
                durationMs: 500,
                serviceId: 'openai',
                configuredModel: 'gpt-4o',
                model: 'gpt-4o',
                purpose: 'translation',
                outcome: 'success',
                usageAvailability: 'reported',
                inputTokens: 100,
                outputTokens: 50,
                totalTokens: 150,
            },
            {
                id: 'legacy-expired',
                schemaVersion: 1,
                startedAt: now - 120 * 86_400_000,
                durationMs: 500,
                serviceId: 'old',
                configuredModel: 'm',
                model: 'm',
                purpose: 'translation',
                outcome: 'success',
                usageAvailability: 'unreported',
            },
            {id: 'corrupt', startedAt: -1},
        ]);
        legacy.close();

        const upgradedDb = new FluentReadModelUsageDatabase(dbName);
        openDatabases.push(upgradedDb);
        const repo = new ModelUsageRepository(upgradedDb, {now: () => now, maxStoredEvents: 5});

        const snap = await repo.getDashboard({range: '7d'}, now);
        expect(snap.summary.requestCount).toBe(3);
        expect(snap.summary.totalTokens).toBe(1_250);
        expect(snap.logTotalCount).toBe(4);

        // v1 导出导入幂等与跨仓库迁移
        const exported = await repo.exportData(now);
        expect(exported.format).toBe('fluentread-model-usage');
        expect(exported.version).toBe(1);
        expect(exported.events).toHaveLength(4);
        expect(await repo.importData(exported)).toEqual({receivedCount: 4, importedCount: 0, duplicateCount: 4});

        const freshDb = createDb('usage-import');
        const freshRepo = new ModelUsageRepository(freshDb, {now: () => now, maxStoredEvents: 2});
        expect(await freshRepo.importData(exported)).toEqual({receivedCount: 4, importedCount: 4, duplicateCount: 0});
        expect((await freshRepo.getDashboard({range: '7d'}, now)).summary.totalTokens).toBe(1_250);

        // 空库 v2->v3 升级路径
        const emptyLegacyName = `usage-upgrade-empty-${Math.random().toString(36).slice(2)}`;
        const emptyLegacy = new Dexie(emptyLegacyName);
        emptyLegacy.version(2).stores({
            events: '&id, startedAt, [startedAt+id], serviceId, model, [serviceId+model], purpose, outcome, usageAvailability',
        });
        await emptyLegacy.open();
        emptyLegacy.close();
        const emptyUpgraded = new FluentReadModelUsageDatabase(emptyLegacyName);
        openDatabases.push(emptyUpgraded);
        expect((await new ModelUsageRepository(emptyUpgraded).getDashboard()).summary.requestCount).toBe(0);

        // prune 覆盖无溢出与溢出分支 + hourly-only earliestTimestamp + 空库
        await freshRepo.prune(now);
        await freshDb.events.put({
            id: 'extra-1', t: now + 1, d: 10, s: 'openai', cm: 'gpt-4o', m: 'gpt-4o', p: 0, o: 0, a: 1,
        });
        await freshRepo.prune(now);
        expect(await freshDb.events.count()).toBe(2);

        await freshDb.daily.clear();
        expect((await freshRepo.getDashboard({range: 'today'}, now)).earliestTimestamp).not.toBeNull();
        await freshRepo.clear();
        expect((await freshRepo.getDashboard({}, now)).earliestTimestamp).toBeNull();

        // 导出上限错误分支
        const origEncode = TextEncoder.prototype.encode;
        TextEncoder.prototype.encode = () => new Uint8Array(128 * 1024 * 1024 + 1);
        try {
            await expect(repo.exportData(now)).rejects.toThrow('128 MiB');
        } finally {
            TextEncoder.prototype.encode = origEncode;
        }
    });

    it('getModelUsageRepository 返回稳定默认单例', () => {
        const first = getModelUsageRepository();
        const second = getModelUsageRepository();
        expect(first).toBe(second);
        expect(first.database.name).toBe(MODEL_USAGE_DATABASE_NAME);
    });
});
