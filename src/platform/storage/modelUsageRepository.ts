/**
 * @file src/platform/storage/modelUsageRepository.ts
 * 文件职责：在扩展后台专属 IndexedDB 中以 Dexie v3 两层紧凑汇总与 2 索引精简事件表保存脱敏模型用量，解决 1,000 条日志上限导致 7/30 天历史丢失的问题。
 * 主要内容：定义 FluentReadModelUsage v3（events 仅 2 索引、hourly 48 小时、daily 90 天）、v2->v3 汇总回填迁移、非阻塞缓冲写入 recordBuffered、高并发合并提交 recordMany、单次遍历请求日志分页、兼容 v1 的导入导出与独立清除能力。
 * 模块边界：本文件位于 platform/storage 边界，只依赖 dexie 与 src/core/stats 纯算法，不导入 src/services、不读取 API Key，也不注册 runtime 消息或渲染设置页。
 */

import Dexie, {type Table, type Transaction} from 'dexie';
import {
    buildModelUsageSnapshot,
    collectModelUsageDimensions,
    normalizeModelUsageFilter,
    type AnyPackedModelUsageRollup,
} from '@/src/core/stats/modelUsageAggregation';
import {mergeServiceModelDimensionKeys} from '@/src/core/stats/sanitize';
import {
    cloneUsageTuple,
    convertLegacyModelUsageEvent,
    createEmptyUsageTuple,
    foldModelUsageEventIntoTuple,
    isSameStoredModelUsageEvent,
    mergeModelUsageTuples,
    normalizeStoredModelUsageEvent,
    packModelUsageEvent,
    parseModelUsageTransferDocument,
    serializedUtf8ByteLength,
    toModelUsageTransferEvent,
    unpackModelUsageEvent,
    type CompactModelUsageEvent,
    type PackedModelUsageDailyRollup,
    type PackedModelUsageHourlyRollup,
    type PackedModelUsageTuple,
} from '@/src/core/stats/modelUsageCodec';
import {
    MODEL_USAGE_CACHE_STATUSES,
    MODEL_USAGE_DAILY_RETENTION_DAYS,
    MODEL_USAGE_HOURLY_RETENTION_HOURS,
    MODEL_USAGE_MAX_STORED_EVENTS,
    MODEL_USAGE_OUTCOMES,
    MODEL_USAGE_PURPOSES,
    MODEL_USAGE_REQUEST_MAX_PAGE_SIZE,
    MODEL_USAGE_REQUEST_PAGE_SIZE,
    MODEL_USAGE_TRANSFER_FORMAT,
    MODEL_USAGE_TRANSFER_MAX_BYTES,
    MODEL_USAGE_TRANSFER_VERSION,
    type ModelUsageEvent,
    type ModelUsageFilter,
    type ModelUsageImportResult,
    type ModelUsageRequestCursor,
    type ModelUsageRequestFilter,
    type ModelUsageRequestPage,
    type ModelUsageRequestQuery,
    type ModelUsageSnapshot,
    type ModelUsageTransferDocument,
    type StoredModelUsageEvent,
} from '@/src/core/stats/modelUsageTypes';
import {
    assertFiniteNonNegative,
    assertMember,
    boundedInteger,
    normalizeStrictEventId,
    STATS_MAX_TIMESTAMP,
} from '@/src/core/stats/sanitize';
import {
    dayKeyToLocalStart,
    getDailyRetentionCutoffKey,
    getHourlyRetentionCutoffKey,
    getStatsRangeStart,
    getStatsRangeStartDayKey,
    hourMinuteKeyToTimestamp,
    localDayKey,
    localHourMinuteKey,
} from '@/src/core/stats/timeBuckets';

export const MODEL_USAGE_DATABASE_NAME = 'FluentReadModelUsage' as const;
export const MODEL_USAGE_DATABASE_VERSION = 3 as const;

const DEFAULT_FLUSH_DELAY_MS = 1_000;
const DEFAULT_MAX_BUFFERED_EVENTS = 50;
const DEFAULT_RETENTION_PRUNE_INTERVAL_MS = 60_000;

type HourlyKey = [number, string, string];
type DailyKey = [number, string, string];

async function upgradeModelUsageV2ToV3(tx: Transaction): Promise<void> {
    const now = Date.now();
    const dailyCutoff = getDailyRetentionCutoffKey(now, MODEL_USAGE_DAILY_RETENTION_DAYS);
    const hourlyCutoff = getHourlyRetentionCutoffKey(now, MODEL_USAGE_HOURLY_RETENTION_HOURS);

    const legacyEvents = await tx.table('events').toArray();
    const dailyMap = new Map<string, PackedModelUsageDailyRollup>();
    const hourlyMap = new Map<string, PackedModelUsageHourlyRollup>();
    const compactEvents: CompactModelUsageEvent[] = [];

    for (const raw of legacyEvents) {
        const converted = convertLegacyModelUsageEvent(raw);
        if (!converted) continue;
        const {stored, compact} = converted;
        compactEvents.push(compact);

        const d = localDayKey(stored.startedAt);
        if (d >= dailyCutoff) {
            const dk = `${d}\u0000${stored.serviceId}\u0000${stored.model}`;
            let entry = dailyMap.get(dk);
            if (!entry) {
                entry = {d, s: stored.serviceId, m: stored.model, v: createEmptyUsageTuple()};
                dailyMap.set(dk, entry);
            }
            foldModelUsageEventIntoTuple(entry.v, stored);
        }
        const h = localHourMinuteKey(stored.startedAt);
        if (h >= hourlyCutoff) {
            const hk = `${h}\u0000${stored.serviceId}\u0000${stored.model}`;
            let entry = hourlyMap.get(hk);
            if (!entry) {
                entry = {h, s: stored.serviceId, m: stored.model, v: createEmptyUsageTuple()};
                hourlyMap.set(hk, entry);
            }
            foldModelUsageEventIntoTuple(entry.v, stored);
        }
    }

    if (dailyMap.size > 0) await tx.table('daily').bulkPut([...dailyMap.values()]);
    if (hourlyMap.size > 0) await tx.table('hourly').bulkPut([...hourlyMap.values()]);

    compactEvents.sort((left, right) => right.t - left.t || right.id.localeCompare(left.id));
    const retained = compactEvents.slice(0, MODEL_USAGE_MAX_STORED_EVENTS);
    await tx.table('events').clear();
    if (retained.length > 0) await tx.table('events').bulkPut(retained);
}

export class FluentReadModelUsageDatabase extends Dexie {
    events!: Table<CompactModelUsageEvent, string>;
    hourly!: Table<PackedModelUsageHourlyRollup, HourlyKey>;
    daily!: Table<PackedModelUsageDailyRollup, DailyKey>;

    constructor(name: string = MODEL_USAGE_DATABASE_NAME) {
        super(name);
        this.version(1).stores({
            events: '&id, startedAt, serviceId, model, [serviceId+model], purpose, outcome, usageAvailability',
        });
        this.version(2).stores({
            events: '&id, startedAt, [startedAt+id], serviceId, model, [serviceId+model], purpose, outcome, usageAvailability',
        });
        this.version(MODEL_USAGE_DATABASE_VERSION)
            .stores({
                events: '&id, [t+id]',
                hourly: '[h+s+m], h, [s+m]',
                daily: '[d+s+m], d, [s+m]',
            })
            .upgrade(upgradeModelUsageV2ToV3);
    }
}

export interface ModelUsageRepositoryOptions {
    flushDelayMs?: number;
    maxBufferedEvents?: number;
    maxStoredEvents?: number;
    hourlyRetentionHours?: number;
    dailyRetentionDays?: number;
    retentionPruneIntervalMs?: number;
    now?: () => number;
    setTimer?: (callback: () => void, delayMs: number) => unknown;
    clearTimer?: (handle: unknown) => void;
    warn?: (message: string, error: unknown) => void;
}

interface PendingModelUsageWrite {
    readonly candidates: StoredModelUsageEvent[];
    readonly expectedGeneration: number;
    readonly resolve: (inserted: number) => void;
    readonly reject: (error: unknown) => void;
}

function normalizeRequestFilter(filter: ModelUsageRequestFilter): ModelUsageRequestFilter {
    const normalized = normalizeModelUsageFilter(filter);
    return {
        ...normalized,
        ...(filter.purpose !== undefined
            ? {purpose: assertMember(filter.purpose, MODEL_USAGE_PURPOSES, '模型用量请求筛选 purpose')}
            : {}),
        ...(filter.outcome !== undefined
            ? {outcome: assertMember(filter.outcome, MODEL_USAGE_OUTCOMES, '模型用量请求筛选 outcome')}
            : {}),
        ...(filter.cacheStatus !== undefined
            ? {cacheStatus: assertMember(filter.cacheStatus, MODEL_USAGE_CACHE_STATUSES, '模型用量请求筛选 cacheStatus')}
            : {}),
    };
}

function normalizeRequestCursor(value: ModelUsageRequestQuery['cursor']): ModelUsageRequestCursor | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('模型用量请求游标必须是对象');
    }
    if (typeof value.id !== 'string') throw new TypeError('模型用量请求游标 id 必须是字符串');
    return {
        startedAt: assertFiniteNonNegative(value.startedAt, '模型用量请求游标 startedAt', STATS_MAX_TIMESTAMP),
        id: normalizeStrictEventId(value.id, 'usage', '模型用量请求游标 id'),
    };
}

function matchesCompactEventFilter(
    record: CompactModelUsageEvent,
    filter: ModelUsageRequestFilter,
    purposeIndex: number,
    outcomeIndex: number,
): boolean {
    const cacheMatches = !filter.cacheStatus
        || (filter.cacheStatus === 'hit' && typeof record.cr === 'number' && record.cr > 0)
        || (filter.cacheStatus === 'miss' && record.cr === 0)
        || (filter.cacheStatus === 'unreported' && record.cr === undefined);
    return cacheMatches
        && (!filter.serviceId || record.s === filter.serviceId)
        && (!filter.model || record.m === filter.model)
        && (purposeIndex < 0 || record.p === purposeIndex)
        && (outcomeIndex < 0 || record.o === outcomeIndex);
}

function isBeforeCursor(record: CompactModelUsageEvent, cursor?: ModelUsageRequestCursor): boolean {
    return !cursor
        || record.t < cursor.startedAt
        || (record.t === cursor.startedAt && record.id < cursor.id);
}

function preFoldRollupDeltas(insertedEvents: readonly StoredModelUsageEvent[]): {
    hourlyDeltas: Array<{key: HourlyKey; tuple: PackedModelUsageTuple}>;
    dailyDeltas: Array<{key: DailyKey; tuple: PackedModelUsageTuple}>;
} {
    const hourlyMap = new Map<string, {key: HourlyKey; tuple: PackedModelUsageTuple}>();
    const dailyMap = new Map<string, {key: DailyKey; tuple: PackedModelUsageTuple}>();
    for (const event of insertedEvents) {
        const h = localHourMinuteKey(event.startedAt);
        const hk = `${h}\u0000${event.serviceId}\u0000${event.model}`;
        let hEntry = hourlyMap.get(hk);
        if (!hEntry) {
            hEntry = {key: [h, event.serviceId, event.model], tuple: createEmptyUsageTuple()};
            hourlyMap.set(hk, hEntry);
        }
        foldModelUsageEventIntoTuple(hEntry.tuple, event);

        const d = localDayKey(event.startedAt);
        const dk = `${d}\u0000${event.serviceId}\u0000${event.model}`;
        let dEntry = dailyMap.get(dk);
        if (!dEntry) {
            dEntry = {key: [d, event.serviceId, event.model], tuple: createEmptyUsageTuple()};
            dailyMap.set(dk, dEntry);
        }
        foldModelUsageEventIntoTuple(dEntry.tuple, event);
    }
    return {
        hourlyDeltas: [...hourlyMap.values()],
        dailyDeltas: [...dailyMap.values()],
    };
}

export class ModelUsageRepository {
    private usageGeneration = 0;
    private activeWrite: Promise<void> | null = null;
    private queuedWrites: PendingModelUsageWrite[] = [];
    private bufferedEvents: StoredModelUsageEvent[] = [];
    private flushTimer: unknown = null;
    private estimatedEvents: number | null = null;
    private lastRetentionPruneAt = -Infinity;
    private readonly flushDelayMs: number;
    private readonly maxBufferedEvents: number;
    private readonly maxStoredEvents: number;
    private readonly hourlyRetentionHours: number;
    private readonly dailyRetentionDays: number;
    private readonly retentionPruneIntervalMs: number;
    private readonly now: () => number;
    private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
    private readonly clearTimer: (handle: unknown) => void;
    private readonly warn: (message: string, error: unknown) => void;

    constructor(
        readonly database: FluentReadModelUsageDatabase = new FluentReadModelUsageDatabase(),
        options: ModelUsageRepositoryOptions = {},
    ) {
        this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
        this.maxBufferedEvents = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
        this.maxStoredEvents = options.maxStoredEvents ?? MODEL_USAGE_MAX_STORED_EVENTS;
        this.hourlyRetentionHours = options.hourlyRetentionHours ?? MODEL_USAGE_HOURLY_RETENTION_HOURS;
        this.dailyRetentionDays = options.dailyRetentionDays ?? MODEL_USAGE_DAILY_RETENTION_DAYS;
        this.retentionPruneIntervalMs = options.retentionPruneIntervalMs ?? DEFAULT_RETENTION_PRUNE_INTERVAL_MS;
        this.now = options.now ?? (() => Date.now());
        this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
        this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
        this.warn = options.warn ?? ((message, error) => console.warn(message, error));
    }

    /** Provider 在发起真实请求前同步捕获；clear 会立即推进代次，使旧请求后续写入失效。 */
    captureGeneration(): number {
        return this.usageGeneration;
    }

    /** 翻译热路径使用的非阻塞去抖写入：把并发 AI 请求合并为单次 IndexedDB 事务，不阻塞翻译响应。 */
    recordBuffered(
        events: readonly ModelUsageEvent[],
        expectedGeneration = this.usageGeneration,
    ): void {
        if (events.length === 0 || expectedGeneration !== this.usageGeneration) return;
        for (const event of events) {
            try {
                this.bufferedEvents.push(normalizeStoredModelUsageEvent(event));
            } catch (error) {
                this.warn('[FluentRead] model usage event rejected:', error);
            }
        }
        if (this.bufferedEvents.length === 0) return;
        if (this.bufferedEvents.length >= this.maxBufferedEvents) {
            void this.flush();
            return;
        }
        if (this.flushTimer === null) {
            this.flushTimer = this.setTimer(() => {
                this.flushTimer = null;
                void this.flush();
            }, this.flushDelayMs);
        }
    }

    /** 把所有待落盘的缓冲事件和在途写队列刷入 IndexedDB，供读取、导出或测试同步一致性。 */
    async flush(): Promise<void> {
        if (this.flushTimer !== null) {
            this.clearTimer(this.flushTimer);
            this.flushTimer = null;
        }
        const pendingBuffer = this.bufferedEvents.splice(0);
        if (pendingBuffer.length > 0) {
            await this.enqueueNormalizedCandidates(pendingBuffer, this.usageGeneration).catch((error) => {
                this.warn('[FluentRead] model usage flush failed:', error);
                return 0;
            });
        }
        while (this.activeWrite) {
            await this.activeWrite;
        }
    }

    private async applyRollupsAndMaintenance(
        insertedEvents: readonly StoredModelUsageEvent[],
    ): Promise<{estimatedEvents: number; lastRetentionPruneAt?: number}> {
        const {events, hourly, daily} = this.database;
        if (insertedEvents.length > 0) {
            const {hourlyDeltas, dailyDeltas} = preFoldRollupDeltas(insertedEvents);
            const existingHourly = await hourly.bulkGet(hourlyDeltas.map((delta) => delta.key));
            await hourly.bulkPut(hourlyDeltas.map((delta, index) => {
                const merged = cloneUsageTuple(existingHourly[index]?.v);
                mergeModelUsageTuples(merged, delta.tuple);
                return {h: delta.key[0], s: delta.key[1], m: delta.key[2], v: merged};
            }));

            const existingDaily = await daily.bulkGet(dailyDeltas.map((delta) => delta.key));
            await daily.bulkPut(dailyDeltas.map((delta, index) => {
                const merged = cloneUsageTuple(existingDaily[index]?.v);
                mergeModelUsageTuples(merged, delta.tuple);
                return {d: delta.key[0], s: delta.key[1], m: delta.key[2], v: merged};
            }));
        }

        // 仅在估算超过保留上限时裁剪 events 明细表；hourly/daily 汇总完全不受影响。
        const currentCount = this.estimatedEvents === null
            ? await events.count()
            : this.estimatedEvents + insertedEvents.length;
        let nextEstimatedEvents = currentCount;
        if (currentCount > this.maxStoredEvents) {
            const exactCount = await events.count();
            const overflow = exactCount - this.maxStoredEvents;
            if (overflow > 0) {
                const expired = await events.orderBy('[t+id]').limit(overflow).primaryKeys();
                await events.bulkDelete(expired);
                nextEstimatedEvents = exactCount - expired.length;
            } else {
                nextEstimatedEvents = exactCount;
            }
        }

        const now = this.now();
        let nextLastRetentionPruneAt: number | undefined;
        if (now - this.lastRetentionPruneAt >= this.retentionPruneIntervalMs) {
            await this.deleteExpiredRollups(now);
            nextLastRetentionPruneAt = now;
        }
        return {estimatedEvents: nextEstimatedEvents, lastRetentionPruneAt: nextLastRetentionPruneAt};
    }

    private applyMaintenanceState(staged: {estimatedEvents: number; lastRetentionPruneAt?: number}): void {
        this.estimatedEvents = staged.estimatedEvents;
        if (staged.lastRetentionPruneAt !== undefined) {
            this.lastRetentionPruneAt = staged.lastRetentionPruneAt;
        }
    }

    private async deleteExpiredRollups(now: number): Promise<void> {
        const hourlyCutoff = getHourlyRetentionCutoffKey(now, this.hourlyRetentionHours);
        const dailyCutoff = getDailyRetentionCutoffKey(now, this.dailyRetentionDays);
        await Promise.all([
            this.database.hourly.where('h').below(hourlyCutoff).delete(),
            this.database.daily.where('d').below(dailyCutoff).delete(),
        ]);
    }

    private async commitSingleCandidates(
        candidates: readonly StoredModelUsageEvent[],
        expectedGeneration: number,
    ): Promise<number> {
        const {events, hourly, daily} = this.database;
        const result = await this.database.transaction('rw', events, hourly, daily, async () => {
            const existing = await events.bulkGet(candidates.map((event) => event.id));
            if (expectedGeneration !== this.usageGeneration) return null;
            const pendingStored: StoredModelUsageEvent[] = [];
            candidates.forEach((event, index) => {
                const storedCompact = existing[index];
                if (!storedCompact) {
                    pendingStored.push(event);
                    return;
                }
                if (!isSameStoredModelUsageEvent(unpackModelUsageEvent(storedCompact), event)) {
                    throw new Error(`模型用量事件 id 冲突: ${event.id}`);
                }
            });
            if (pendingStored.length > 0) {
                await events.bulkAdd(pendingStored.map(packModelUsageEvent));
            }
            const maintenance = await this.applyRollupsAndMaintenance(pendingStored);
            return {inserted: pendingStored.length, maintenance};
        });
        if (!result) return 0;
        this.applyMaintenanceState(result.maintenance);
        return result.inserted;
    }

    private async commitWriteBatch(batch: readonly PendingModelUsageWrite[]): Promise<void> {
        const active = batch.filter((item) => {
            if (item.expectedGeneration !== this.usageGeneration) {
                item.resolve(0);
                return false;
            }
            return true;
        });
        if (active.length === 0) return;

        if (active.length === 1) {
            const only = active[0]!;
            try {
                only.resolve(await this.commitSingleCandidates(only.candidates, only.expectedGeneration));
            } catch (error) {
                only.reject(error);
            }
            return;
        }

        // 并发批次合并进单次 IndexedDB rw 事务，跨批 id 冲突项单独隔离回退。
        const mergedById = new Map<string, StoredModelUsageEvent>();
        const safeItems: PendingModelUsageWrite[] = [];
        const conflictingItems: PendingModelUsageWrite[] = [];
        for (const item of active) {
            const hasCrossConflict = item.candidates.some((event) => {
                const existing = mergedById.get(event.id);
                return existing !== undefined && !isSameStoredModelUsageEvent(existing, event);
            });
            if (hasCrossConflict) {
                conflictingItems.push(item);
                continue;
            }
            for (const event of item.candidates) mergedById.set(event.id, event);
            safeItems.push(item);
        }

        const {events, hourly, daily} = this.database;
        try {
            const {counts: perItemInserted, maintenance} = await this.database.transaction('rw', events, hourly, daily, async () => {
                const allIds = [...mergedById.keys()];
                const existingRecords = await events.bulkGet(allIds);
                const storedById = new Map<string, StoredModelUsageEvent>();
                allIds.forEach((id, index) => {
                    const stored = existingRecords[index];
                    if (stored) storedById.set(id, unpackModelUsageEvent(stored));
                });

                const counts: number[] = [];
                const pendingAll: StoredModelUsageEvent[] = [];
                const insertedIds = new Set<string>();
                for (const item of safeItems) {
                    if (item.expectedGeneration !== this.usageGeneration) {
                        counts.push(0);
                        continue;
                    }
                    let inserted = 0;
                    for (const event of item.candidates) {
                        const stored = storedById.get(event.id);
                        if (stored) {
                            if (!isSameStoredModelUsageEvent(stored, event)) {
                                throw new Error(`模型用量事件 id 冲突: ${event.id}`);
                            }
                            continue;
                        }
                        if (!insertedIds.has(event.id)) {
                            insertedIds.add(event.id);
                            pendingAll.push(event);
                            inserted += 1;
                        }
                    }
                    counts.push(inserted);
                }
                if (pendingAll.length > 0) await events.bulkAdd(pendingAll.map(packModelUsageEvent));
                const stagedMaintenance = await this.applyRollupsAndMaintenance(pendingAll);
                return {counts, maintenance: stagedMaintenance};
            });
            this.applyMaintenanceState(maintenance);
            safeItems.forEach((item, index) => item.resolve(perItemInserted[index]!));
        } catch {
            for (const item of safeItems) {
                try {
                    item.resolve(await this.commitSingleCandidates(item.candidates, item.expectedGeneration));
                } catch (error) {
                    item.reject(error);
                }
            }
        }

        for (const item of conflictingItems) {
            try {
                item.resolve(await this.commitSingleCandidates(item.candidates, item.expectedGeneration));
            } catch (error) {
                item.reject(error);
            }
        }
    }

    private drainWriteQueue(): void {
        if (this.activeWrite) return;
        const batch = this.queuedWrites.splice(0);
        this.activeWrite = this.commitWriteBatch(batch).finally(() => {
            this.activeWrite = null;
            if (this.queuedWrites.length > 0) this.drainWriteQueue();
        });
    }

    private enqueueNormalizedCandidates(
        normalized: readonly StoredModelUsageEvent[],
        expectedGeneration: number,
    ): Promise<number> {
        if (expectedGeneration !== this.usageGeneration) return Promise.resolve(0);
        const unique = new Map<string, StoredModelUsageEvent>();
        for (const event of normalized) {
            const previous = unique.get(event.id);
            if (previous && !isSameStoredModelUsageEvent(previous, event)) {
                return Promise.reject(new Error(`模型用量事件 id 冲突: ${event.id}`));
            }
            unique.set(event.id, event);
        }
        const candidates = [...unique.values()];
        return new Promise<number>((resolve, reject) => {
            this.queuedWrites.push({candidates, expectedGeneration, resolve, reject});
            this.drainWriteQueue();
        });
    }

    /** 整批完成白名单校验并在合并事务中幂等写入事件与两层汇总；相同 id 重试绝不重复计数。 */
    async recordMany(
        events: readonly ModelUsageEvent[],
        expectedGeneration = this.usageGeneration,
    ): Promise<number> {
        if (events.length === 0) return 0;
        const normalized = events.map(normalizeStoredModelUsageEvent);
        return this.enqueueNormalizedCandidates(normalized, expectedGeneration);
    }

    /** 显式维护清理入口：按指定时钟强制裁剪过期汇总与超额明细。 */
    async prune(now = this.now()): Promise<void> {
        await this.flush();
        const {events, hourly, daily} = this.database;
        await this.database.transaction('rw', events, hourly, daily, async () => {
            await this.deleteExpiredRollups(now);
            const exactCount = await events.count();
            const overflow = exactCount - this.maxStoredEvents;
            if (overflow > 0) {
                const expired = await events.orderBy('[t+id]').limit(overflow).primaryKeys();
                await events.bulkDelete(expired);
                this.estimatedEvents = exactCount - expired.length;
            } else {
                this.estimatedEvents = exactCount;
            }
            this.lastRetentionPruneAt = now;
        });
    }

    /** 仅读取当前筛选范围对应的单层汇总表（today 读 hourly，7d/30d 读 daily），不再扫描明细事件。 */
    async getDashboard(filter: Partial<ModelUsageFilter> = {range: '7d'}, now = this.now()): Promise<ModelUsageSnapshot> {
        await this.flush();
        const normalizedFilter = normalizeModelUsageFilter(filter);
        const {events, hourly, daily} = this.database;

        const [rollups, earliestDaily, earliestHourly, dailyDimKeys, hourlyDimKeys, logTotalCount] =
            await this.database.transaction('r', events, hourly, daily, async () => {
                const rollupsPromise: Promise<AnyPackedModelUsageRollup[]> = normalizedFilter.range === 'today'
                    ? hourly.where('h').between(
                        localHourMinuteKey(getStatsRangeStart('today', now)),
                        localHourMinuteKey(now),
                        true,
                        true,
                    ).toArray()
                    : daily.where('d').between(
                        getStatsRangeStartDayKey(normalizedFilter.range, now),
                        localDayKey(now),
                        true,
                        true,
                    ).toArray();
                return Promise.all([
                    rollupsPromise,
                    daily.orderBy('d').first(),
                    hourly.orderBy('h').first(),
                    daily.orderBy('[s+m]').uniqueKeys(),
                    hourly.orderBy('[s+m]').uniqueKeys(),
                    events.count(),
                ]);
            });

        const earliestTimestamp = earliestDaily
            ? dayKeyToLocalStart(earliestDaily.d)
            : (earliestHourly ? hourMinuteKeyToTimestamp(earliestHourly.h) : null);
        const dimensions = collectModelUsageDimensions(mergeServiceModelDimensionKeys(dailyDimKeys, hourlyDimKeys));

        return buildModelUsageSnapshot({
            rollups,
            filter: normalizedFilter,
            now,
            earliestTimestamp,
            logTotalCount,
            dimensions,
        });
    }

    /** 单次倒序扫描 [t+id] 紧凑索引完成总数统计与分页切片，消除旧版双重游标遍历。 */
    async getRequestLog(
        query: ModelUsageRequestQuery = {filter: {range: '7d'}},
        now = this.now(),
    ): Promise<ModelUsageRequestPage> {
        await this.flush();
        const filter = normalizeRequestFilter(query.filter);
        const cursor = normalizeRequestCursor(query.cursor);
        const limit = boundedInteger(
            query.limit,
            MODEL_USAGE_REQUEST_PAGE_SIZE,
            1,
            MODEL_USAGE_REQUEST_MAX_PAGE_SIZE,
            '模型用量请求分页 limit',
        );
        const requestedOffset = boundedInteger(
            query.offset,
            0,
            0,
            this.maxStoredEvents - 1,
            '模型用量请求 offset',
        );
        if (query.offset !== undefined && cursor) {
            throw new TypeError('模型用量请求 offset 与 cursor 不能同时使用');
        }
        const effectiveNow = query.asOf !== undefined
            ? Math.min(now, assertFiniteNonNegative(query.asOf, '模型用量请求 asOf', STATS_MAX_TIMESTAMP))
            : now;
        const rangeStart = getStatsRangeStart(filter.range, effectiveNow);
        const purposeIndex = filter.purpose ? MODEL_USAGE_PURPOSES.indexOf(filter.purpose) : -1;
        const outcomeIndex = filter.outcome ? MODEL_USAGE_OUTCOMES.indexOf(filter.outcome) : -1;

        const rangeRecords = await this.database.events
            .where('[t+id]')
            .between([rangeStart, ''], [effectiveNow, '\uffff'], true, true)
            .reverse()
            .toArray();

        const matchedAll = rangeRecords.filter((record) => matchesCompactEventFilter(record, filter, purposeIndex, outcomeIndex));
        const totalCount = matchedAll.length;
        const offset = Math.min(requestedOffset, Math.max(0, Math.ceil(totalCount / limit) - 1) * limit);
        const cursorFiltered = cursor
            ? matchedAll.filter((record) => isBeforeCursor(record, cursor))
            : matchedAll;
        const pageCandidates = cursorFiltered.slice(offset, offset + limit + 1);
        const hasMore = pageCandidates.length > limit;
        const items = pageCandidates.slice(0, limit).map(unpackModelUsageEvent);
        const last = hasMore ? items.at(-1) : undefined;

        return {
            updatedAt: effectiveNow,
            filter,
            items,
            totalCount,
            offset,
            nextCursor: last ? {startedAt: last.startedAt, id: last.id} : null,
        };
    }

    /** 导出 100% 兼容既有完整备份的 v1 模型用量传输文档。 */
    async exportData(exportedAt = this.now()): Promise<ModelUsageTransferDocument> {
        await this.flush();
        const compactEvents = await this.database.events.orderBy('[t+id]').toArray();
        const document: ModelUsageTransferDocument = {
            format: MODEL_USAGE_TRANSFER_FORMAT,
            version: MODEL_USAGE_TRANSFER_VERSION,
            exportedAt: assertFiniteNonNegative(exportedAt, '模型用量导出 exportedAt', STATS_MAX_TIMESTAMP),
            events: compactEvents.map((record) => toModelUsageTransferEvent(unpackModelUsageEvent(record))),
        };
        if (serializedUtf8ByteLength(document) > MODEL_USAGE_TRANSFER_MAX_BYTES) {
            throw new Error('模型用量导出文件超过 128 MiB 上限');
        }
        return document;
    }

    /** 导入 v1 备份文档：校验白名单后幂等写入 events，并把新增事件自动折叠进两层汇总。 */
    async importData(value: unknown): Promise<ModelUsageImportResult> {
        const document = parseModelUsageTransferDocument(value);
        const importedCount = await this.recordMany(document.events, this.usageGeneration);
        return {
            receivedCount: document.events.length,
            importedCount,
            duplicateCount: document.events.length - importedCount,
        };
    }

    /** 重置清空明细事件及小时/日两层汇总，不影响翻译缓存、翻译统计、配置或词书。 */
    async clear(): Promise<void> {
        this.usageGeneration += 1;
        this.bufferedEvents = [];
        this.estimatedEvents = 0;
        if (this.flushTimer !== null) {
            this.clearTimer(this.flushTimer);
            this.flushTimer = null;
        }
        while (this.activeWrite) {
            await this.activeWrite;
        }
        const {events, hourly, daily} = this.database;
        await this.database.transaction('rw', events, hourly, daily, async () => {
            await Promise.all([events.clear(), hourly.clear(), daily.clear()]);
        });
    }
}

let modelUsageRepository: ModelUsageRepository | undefined;

/** 只有统计消费者首次使用时创建数据库；同一 realm 的所有入口共用代次和实例。 */
export function getModelUsageRepository(): ModelUsageRepository {
    return modelUsageRepository ??= new ModelUsageRepository();
}
