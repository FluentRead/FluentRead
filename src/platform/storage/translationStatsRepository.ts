/**
 * @file src/platform/storage/translationStatsRepository.ts
 * 文件职责：在扩展后台专属 IndexedDB 中以 Dexie v3 两层紧凑汇总与 2 索引精简日志保存翻译请求统计，提供预折叠缓冲写入、旧版 v2->v3 无损升级、按范围精准查询与独立清除能力。
 * 主要内容：定义 FluentReadTranslationStats v3（requests 500 条上限、hourly/routeHourly 48 小时、daily/routeDaily 90 天）、事务外预折叠合并、节流保留清理与单次扫描请求分页。
 * 模块边界：本文件位于 platform/storage 边界，只依赖 dexie 与 src/core/stats 纯算法，不导入 src/services、不注册 runtime 消息，也不包含界面格式化逻辑。
 */

import Dexie, {type Table, type Transaction} from 'dexie';
import {
    buildTranslationStatsSnapshot,
    collectTranslationStatsDimensions,
    normalizeTranslationStatsFilter,
    type AnyPackedRouteRollup,
    type AnyPackedTranslationRollup,
} from '@/src/core/stats/translationStatsAggregation';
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
    mergeRouteTuples,
    mergeSparseErrorMaps,
    mergeTranslationTuples,
    normalizeTranslationRequestEvent,
    normalizeTranslationRouteAttempts,
    packTranslationRequestRecord,
    unpackTranslationRequestRecord,
    type CompactTranslationRequestRecord,
    type PackedTranslationRouteDailyRollup,
    type PackedTranslationRouteHourlyRollup,
    type PackedTranslationRouteTuple,
    type PackedTranslationStatsDailyRollup,
    type PackedTranslationStatsHourlyRollup,
    type PackedTranslationStatsTuple,
    type SparseErrorKindMap,
} from '@/src/core/stats/translationStatsCodec';
import {
    TRANSLATION_REQUEST_OUTCOMES,
    TRANSLATION_REQUEST_SOURCES,
    TRANSLATION_STATS_DAILY_RETENTION_DAYS,
    TRANSLATION_STATS_HOURLY_RETENTION_HOURS,
    TRANSLATION_STATS_MAX_STORED_REQUESTS,
    TRANSLATION_STATS_REQUEST_MAX_PAGE_SIZE,
    TRANSLATION_STATS_REQUEST_PAGE_SIZE,
    type StoredTranslationRequestEvent,
    type TranslationRequestStatsEvent,
    type TranslationRouteAttempt,
    type TranslationStatsFilter,
    type TranslationStatsRequestFilter,
    type TranslationStatsRequestPage,
    type TranslationStatsRequestQuery,
    type TranslationStatsSnapshot,
} from '@/src/core/stats/translationStatsTypes';
import {
    assertMember,
    boundedInteger,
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

export const TRANSLATION_STATS_DATABASE_NAME = 'FluentReadTranslationStats' as const;
export const TRANSLATION_STATS_DATABASE_VERSION = 3 as const;

const DEFAULT_FLUSH_DELAY_MS = 1_000;
const DEFAULT_MAX_BUFFERED_EVENTS = 100;
const DEFAULT_RETENTION_PRUNE_INTERVAL_MS = 60_000;

type HourlyKey = [number, string, string];
type DailyKey = [number, string, string];
type RouteHourlyKey = [number, string, string];
type RouteDailyKey = [number, string, string];

async function upgradeTranslationStatsV2ToV3(tx: Transaction): Promise<void> {
    const now = Date.now();
    const dailyCutoff = getDailyRetentionCutoffKey(now, TRANSLATION_STATS_DAILY_RETENTION_DAYS);
    const hourlyCutoff = getHourlyRetentionCutoffKey(now, TRANSLATION_STATS_HOURLY_RETENTION_HOURS);

    const legacyRollups = await tx.table('rollups').toArray();
    const dailyMap = new Map<string, {d: number; s: string; m: string; v: PackedTranslationStatsTuple; e: SparseErrorKindMap}>();
    const hourlyMap = new Map<string, {h: number; s: string; m: string; v: PackedTranslationStatsTuple; e: SparseErrorKindMap}>();
    for (const raw of legacyRollups) {
        const converted = convertLegacyTranslationRollup(raw);
        if (!converted) continue;
        const d = localDayKey(converted.bucketStart);
        if (d >= dailyCutoff) {
            const dk = `${d}\u0000${converted.serviceId}\u0000${converted.model}`;
            const entry = dailyMap.get(dk) ?? {
                d, s: converted.serviceId, m: converted.model, v: createEmptyStatsTuple(), e: {},
            };
            mergeTranslationTuples(entry.v, converted.tuple);
            mergeSparseErrorMaps(entry.e, converted.errors);
            dailyMap.set(dk, entry);
        }
        const h = localHourMinuteKey(converted.bucketStart);
        if (h >= hourlyCutoff) {
            const hk = `${h}\u0000${converted.serviceId}\u0000${converted.model}`;
            const entry = hourlyMap.get(hk) ?? {
                h, s: converted.serviceId, m: converted.model, v: createEmptyStatsTuple(), e: {},
            };
            mergeTranslationTuples(entry.v, converted.tuple);
            mergeSparseErrorMaps(entry.e, converted.errors);
            hourlyMap.set(hk, entry);
        }
    }
    if (dailyMap.size > 0) {
        await tx.table('daily').bulkPut([...dailyMap.values()].map(({d, s, m, v, e}) => {
            const errors = finalizeSparseErrorMap(e);
            return errors ? {d, s, m, v, e: errors} : {d, s, m, v};
        }));
    }
    if (hourlyMap.size > 0) {
        await tx.table('hourly').bulkPut([...hourlyMap.values()].map(({h, s, m, v, e}) => {
            const errors = finalizeSparseErrorMap(e);
            return errors ? {h, s, m, v, e: errors} : {h, s, m, v};
        }));
    }

    const legacyRoutes = await tx.table('routes').toArray();
    const routeDailyMap = new Map<string, PackedTranslationRouteDailyRollup>();
    const routeHourlyMap = new Map<string, PackedTranslationRouteHourlyRollup>();
    for (const raw of legacyRoutes) {
        const converted = convertLegacyRouteRollup(raw);
        if (!converted) continue;
        const d = localDayKey(converted.bucketStart);
        if (d >= dailyCutoff) {
            const dk = `${d}\u0000${converted.serviceId}\u0000${converted.route}`;
            const entry = routeDailyMap.get(dk) ?? {
                d, s: converted.serviceId, r: converted.route, v: createEmptyRouteTuple(),
            };
            mergeRouteTuples(entry.v, converted.tuple);
            routeDailyMap.set(dk, entry);
        }
        const h = localHourMinuteKey(converted.bucketStart);
        if (h >= hourlyCutoff) {
            const hk = `${h}\u0000${converted.serviceId}\u0000${converted.route}`;
            const entry = routeHourlyMap.get(hk) ?? {
                h, s: converted.serviceId, r: converted.route, v: createEmptyRouteTuple(),
            };
            mergeRouteTuples(entry.v, converted.tuple);
            routeHourlyMap.set(hk, entry);
        }
    }
    if (routeDailyMap.size > 0) await tx.table('routeDaily').bulkPut([...routeDailyMap.values()]);
    if (routeHourlyMap.size > 0) await tx.table('routeHourly').bulkPut([...routeHourlyMap.values()]);

    const legacyRequests = await tx.table('requests').toArray();
    const compactRequests = legacyRequests
        .map(convertLegacyTranslationRequest)
        .filter((item): item is CompactTranslationRequestRecord => item !== null)
        .sort((left, right) => right.t - left.t || right.id.localeCompare(left.id))
        .slice(0, TRANSLATION_STATS_MAX_STORED_REQUESTS);
    await tx.table('requests').clear();
    if (compactRequests.length > 0) await tx.table('requests').bulkPut(compactRequests);
}

export class FluentReadTranslationStatsDatabase extends Dexie {
    requests!: Table<CompactTranslationRequestRecord, string>;
    hourly!: Table<PackedTranslationStatsHourlyRollup, HourlyKey>;
    daily!: Table<PackedTranslationStatsDailyRollup, DailyKey>;
    routeHourly!: Table<PackedTranslationRouteHourlyRollup, RouteHourlyKey>;
    routeDaily!: Table<PackedTranslationRouteDailyRollup, RouteDailyKey>;

    constructor(name: string = TRANSLATION_STATS_DATABASE_NAME) {
        super(name);
        this.version(1).stores({
            requests: '&id, startedAt, [startedAt+id]',
            rollups: '[bucketStart+serviceId+model], bucketStart, [serviceId+model]',
        });
        this.version(2).stores({
            requests: '&id, startedAt, [startedAt+id]',
            rollups: '[bucketStart+serviceId+model], bucketStart, [serviceId+model]',
            routes: '[bucketStart+serviceId+route], bucketStart',
        });
        this.version(TRANSLATION_STATS_DATABASE_VERSION)
            .stores({
                requests: '&id, [t+id]',
                hourly: '[h+s+m], h, [s+m]',
                daily: '[d+s+m], d, [s+m]',
                routeHourly: '[h+s+r], h',
                routeDaily: '[d+s+r], d',
                rollups: null,
                routes: null,
            })
            .upgrade(upgradeTranslationStatsV2ToV3);
    }
}

export interface TranslationStatsRepositoryOptions {
    flushDelayMs?: number;
    maxBufferedEvents?: number;
    maxStoredRequests?: number;
    hourlyRetentionHours?: number;
    dailyRetentionDays?: number;
    retentionPruneIntervalMs?: number;
    now?: () => number;
    setTimer?: (callback: () => void, delayMs: number) => unknown;
    clearTimer?: (handle: unknown) => void;
    warn?: (message: string, error: unknown) => void;
}

interface PreFoldedStatsDelta<K extends [number, string, string]> {
    key: K;
    tuple: PackedTranslationStatsTuple;
    errors: SparseErrorKindMap;
}

interface PreFoldedRouteDelta<K extends [number, string, string]> {
    key: K;
    tuple: PackedTranslationRouteTuple;
}

function matchesCompactRequestFilter(
    record: CompactTranslationRequestRecord,
    filter: TranslationStatsRequestFilter,
    sourceIndex: number,
    outcomeIndex: number,
): boolean {
    return (!filter.serviceId || record.s === filter.serviceId)
        && (filter.model === undefined || (record.m ?? '') === filter.model)
        && (sourceIndex < 0 || record.sr === sourceIndex)
        && (outcomeIndex < 0 || record.o === outcomeIndex);
}

function mergeDimensionKeys(
    dailyKeys: readonly unknown[],
    hourlyKeys: readonly unknown[],
): Array<{serviceId: string; model: string}> {
    const seen = new Set<string>();
    const pairs: Array<{serviceId: string; model: string}> = [];
    for (const [serviceId, model] of [...dailyKeys, ...hourlyKeys] as Array<[string, string]>) {
        const id = `${serviceId}\u0000${model}`;
        if (seen.has(id)) continue;
        seen.add(id);
        pairs.push({serviceId, model});
    }
    return pairs;
}

export class TranslationStatsRepository {
    private generation = 0;
    private queue: Array<{event: StoredTranslationRequestEvent; attempts: TranslationRouteAttempt[]}> = [];
    private timer: unknown = null;
    private operations: Promise<void> = Promise.resolve();
    private scheduledFlush: {generation: number; promise: Promise<void>} | null = null;
    private estimatedRequests: number | null = null;
    private lastRetentionPruneAt = -Infinity;
    private readonly flushDelayMs: number;
    private readonly maxBufferedEvents: number;
    private readonly maxStoredRequests: number;
    private readonly hourlyRetentionHours: number;
    private readonly dailyRetentionDays: number;
    private readonly retentionPruneIntervalMs: number;
    private readonly now: () => number;
    private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
    private readonly clearTimer: (handle: unknown) => void;
    private readonly warn: (message: string, error: unknown) => void;

    constructor(
        readonly database: FluentReadTranslationStatsDatabase = new FluentReadTranslationStatsDatabase(),
        options: TranslationStatsRepositoryOptions = {},
    ) {
        this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
        this.maxBufferedEvents = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
        this.maxStoredRequests = options.maxStoredRequests ?? TRANSLATION_STATS_MAX_STORED_REQUESTS;
        this.hourlyRetentionHours = options.hourlyRetentionHours ?? TRANSLATION_STATS_HOURLY_RETENTION_HOURS;
        this.dailyRetentionDays = options.dailyRetentionDays ?? TRANSLATION_STATS_DAILY_RETENTION_DAYS;
        this.retentionPruneIntervalMs = options.retentionPruneIntervalMs ?? DEFAULT_RETENTION_PRUNE_INTERVAL_MS;
        this.now = options.now ?? (() => Date.now());
        this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
        this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
        this.warn = options.warn ?? ((message, error) => console.warn(message, error));
    }

    /** 请求开始时捕获；清除统计会推进代次，使清除前发起、清除后结束的请求不再写回。 */
    captureGeneration(): number {
        return this.generation;
    }

    /** 同步入队并延迟合并写入，任何校验或存储问题都不会阻塞或影响翻译调用方。 */
    record(event: TranslationRequestStatsEvent, expectedGeneration = this.generation): void {
        if (expectedGeneration !== this.generation) return;
        let normalized: StoredTranslationRequestEvent;
        try {
            normalized = normalizeTranslationRequestEvent(event);
        } catch (error) {
            this.warn('[FluentRead] translation stats event rejected:', error);
            return;
        }
        this.queue.push({event: normalized, attempts: normalizeTranslationRouteAttempts(event.routeAttempts)});
        if (this.queue.length >= this.maxBufferedEvents) {
            void this.flush();
            return;
        }
        if (this.timer === null) {
            this.timer = this.setTimer(() => {
                this.timer = null;
                void this.flush();
            }, this.flushDelayMs);
        }
    }

    /** 读写与清除共用一条串行链，确保清除不会被迟到的批量写入覆盖。 */
    private enqueue(operation: () => Promise<void>): Promise<void> {
        const run = this.operations.then(operation);
        this.operations = run.catch((error) => this.warn('[FluentRead] translation stats storage failed:', error));
        return run;
    }

    flush(): Promise<void> {
        if (this.timer !== null) {
            this.clearTimer(this.timer);
            this.timer = null;
        }
        const generation = this.generation;
        if (this.scheduledFlush?.generation === generation) return this.scheduledFlush.promise;
        const promise = this.enqueue(() => {
            if (this.scheduledFlush?.promise === promise) this.scheduledFlush = null;
            return this.writeQueued(generation);
        });
        this.scheduledFlush = {generation, promise};
        return promise;
    }

    private preFoldQueued(
        queued: ReadonlyArray<{event: StoredTranslationRequestEvent; attempts: TranslationRouteAttempt[]}>,
    ): {
        compactRequests: CompactTranslationRequestRecord[];
        hourlyDeltas: PreFoldedStatsDelta<HourlyKey>[];
        dailyDeltas: PreFoldedStatsDelta<DailyKey>[];
        routeHourlyDeltas: PreFoldedRouteDelta<RouteHourlyKey>[];
        routeDailyDeltas: PreFoldedRouteDelta<RouteDailyKey>[];
    } {
        const compactRequests: CompactTranslationRequestRecord[] = [];
        const hourlyMap = new Map<string, PreFoldedStatsDelta<HourlyKey>>();
        const dailyMap = new Map<string, PreFoldedStatsDelta<DailyKey>>();
        const routeHourlyMap = new Map<string, PreFoldedRouteDelta<RouteHourlyKey>>();
        const routeDailyMap = new Map<string, PreFoldedRouteDelta<RouteDailyKey>>();

        for (const {event, attempts} of queued) {
            compactRequests.push(packTranslationRequestRecord(event));
            const h = localHourMinuteKey(event.startedAt);
            const d = localDayKey(event.startedAt);

            const hk = `${h}\u0000${event.serviceId}\u0000${event.model}`;
            let hDelta = hourlyMap.get(hk);
            if (!hDelta) {
                hDelta = {key: [h, event.serviceId, event.model], tuple: createEmptyStatsTuple(), errors: {}};
                hourlyMap.set(hk, hDelta);
            }
            foldTranslationEventIntoTuple(hDelta.tuple, hDelta.errors, event);

            const dk = `${d}\u0000${event.serviceId}\u0000${event.model}`;
            let dDelta = dailyMap.get(dk);
            if (!dDelta) {
                dDelta = {key: [d, event.serviceId, event.model], tuple: createEmptyStatsTuple(), errors: {}};
                dailyMap.set(dk, dDelta);
            }
            foldTranslationEventIntoTuple(dDelta.tuple, dDelta.errors, event);

            for (const attempt of attempts) {
                const rhk = `${h}\u0000${event.serviceId}\u0000${attempt.route}`;
                let rhDelta = routeHourlyMap.get(rhk);
                if (!rhDelta) {
                    rhDelta = {key: [h, event.serviceId, attempt.route], tuple: createEmptyRouteTuple()};
                    routeHourlyMap.set(rhk, rhDelta);
                }
                foldRouteAttemptIntoTuple(rhDelta.tuple, attempt);

                const rdk = `${d}\u0000${event.serviceId}\u0000${attempt.route}`;
                let rdDelta = routeDailyMap.get(rdk);
                if (!rdDelta) {
                    rdDelta = {key: [d, event.serviceId, attempt.route], tuple: createEmptyRouteTuple()};
                    routeDailyMap.set(rdk, rdDelta);
                }
                foldRouteAttemptIntoTuple(rdDelta.tuple, attempt);
            }
        }

        return {
            compactRequests,
            hourlyDeltas: [...hourlyMap.values()],
            dailyDeltas: [...dailyMap.values()],
            routeHourlyDeltas: [...routeHourlyMap.values()],
            routeDailyDeltas: [...routeDailyMap.values()],
        };
    }

    private async writeQueued(expectedGeneration: number): Promise<void> {
        if (expectedGeneration !== this.generation) return;
        const queued = this.queue.splice(0);
        if (queued.length === 0) return;

        // Step 1: 在事务外预折叠所有增量元组，尽量缩短 IndexedDB 写锁持有时间。
        const {
            compactRequests,
            hourlyDeltas,
            dailyDeltas,
            routeHourlyDeltas,
            routeDailyDeltas,
        } = this.preFoldQueued(queued);

        const now = this.now();
        const shouldPruneRetention = now - this.lastRetentionPruneAt >= this.retentionPruneIntervalMs;
        const {requests, hourly, daily, routeHourly, routeDaily} = this.database;

        await this.database.transaction('rw', [requests, hourly, daily, routeHourly, routeDaily] as Table[], async () => {
            await requests.bulkPut(compactRequests);

            const existingHourly = await hourly.bulkGet(hourlyDeltas.map((delta) => delta.key));
            await hourly.bulkPut(hourlyDeltas.map((delta, index) => {
                const stored = existingHourly[index];
                const mergedTuple = cloneStatsTuple(stored?.v);
                mergeTranslationTuples(mergedTuple, delta.tuple);
                const mergedErrors: SparseErrorKindMap = {};
                mergeSparseErrorMaps(mergedErrors, stored?.e);
                mergeSparseErrorMaps(mergedErrors, delta.errors);
                const errors = finalizeSparseErrorMap(mergedErrors);
                return {
                    h: delta.key[0],
                    s: delta.key[1],
                    m: delta.key[2],
                    v: mergedTuple,
                    ...(errors ? {e: errors} : {}),
                };
            }));

            const existingDaily = await daily.bulkGet(dailyDeltas.map((delta) => delta.key));
            await daily.bulkPut(dailyDeltas.map((delta, index) => {
                const stored = existingDaily[index];
                const mergedTuple = cloneStatsTuple(stored?.v);
                mergeTranslationTuples(mergedTuple, delta.tuple);
                const mergedErrors: SparseErrorKindMap = {};
                mergeSparseErrorMaps(mergedErrors, stored?.e);
                mergeSparseErrorMaps(mergedErrors, delta.errors);
                const errors = finalizeSparseErrorMap(mergedErrors);
                return {
                    d: delta.key[0],
                    s: delta.key[1],
                    m: delta.key[2],
                    v: mergedTuple,
                    ...(errors ? {e: errors} : {}),
                };
            }));

            if (routeHourlyDeltas.length > 0) {
                const existingRouteHourly = await routeHourly.bulkGet(routeHourlyDeltas.map((delta) => delta.key));
                await routeHourly.bulkPut(routeHourlyDeltas.map((delta, index) => {
                    const mergedTuple = cloneRouteTuple(existingRouteHourly[index]?.v);
                    mergeRouteTuples(mergedTuple, delta.tuple);
                    return {h: delta.key[0], s: delta.key[1], r: delta.key[2], v: mergedTuple};
                }));

                const existingRouteDaily = await routeDaily.bulkGet(routeDailyDeltas.map((delta) => delta.key));
                await routeDaily.bulkPut(routeDailyDeltas.map((delta, index) => {
                    const mergedTuple = cloneRouteTuple(existingRouteDaily[index]?.v);
                    mergeRouteTuples(mergedTuple, delta.tuple);
                    return {d: delta.key[0], s: delta.key[1], r: delta.key[2], v: mergedTuple};
                }));
            }

            // Step 2: 仅在估算超限时裁剪请求环形缓冲，避免每次 1 秒刷新都扫描计数。
            const currentCount = this.estimatedRequests === null
                ? await requests.count()
                : this.estimatedRequests + compactRequests.length;
            if (currentCount > this.maxStoredRequests) {
                const exactCount = await requests.count();
                const overflow = exactCount - this.maxStoredRequests;
                if (overflow > 0) {
                    const expired = await requests.orderBy('[t+id]').limit(overflow).primaryKeys();
                    await requests.bulkDelete(expired);
                    this.estimatedRequests = exactCount - expired.length;
                } else {
                    this.estimatedRequests = exactCount;
                }
            } else {
                this.estimatedRequests = currentCount;
            }

            // Step 3: 按节流间隔清理超过 48h 的小时桶与超过 90d 的日桶。
            if (shouldPruneRetention) {
                await this.deleteExpiredRollups(now);
                this.lastRetentionPruneAt = now;
            }
        });
    }

    private async deleteExpiredRollups(now: number): Promise<void> {
        const hourlyCutoff = getHourlyRetentionCutoffKey(now, this.hourlyRetentionHours);
        const dailyCutoff = getDailyRetentionCutoffKey(now, this.dailyRetentionDays);
        await Promise.all([
            this.database.hourly.where('h').below(hourlyCutoff).delete(),
            this.database.routeHourly.where('h').below(hourlyCutoff).delete(),
            this.database.daily.where('d').below(dailyCutoff).delete(),
            this.database.routeDaily.where('d').below(dailyCutoff).delete(),
        ]);
    }

    /** 显式维护清理入口：可在后台闲时或单测中按指定时钟强制裁剪过期汇总与超额日志。 */
    prune(now = this.now()): Promise<void> {
        return this.enqueue(async () => {
            const {requests, hourly, daily, routeHourly, routeDaily} = this.database;
            await this.database.transaction('rw', [requests, hourly, daily, routeHourly, routeDaily] as Table[], async () => {
                await this.deleteExpiredRollups(now);
                const exactCount = await requests.count();
                const overflow = exactCount - this.maxStoredRequests;
                if (overflow > 0) {
                    const expired = await requests.orderBy('[t+id]').limit(overflow).primaryKeys();
                    await requests.bulkDelete(expired);
                    this.estimatedRequests = exactCount - expired.length;
                } else {
                    this.estimatedRequests = exactCount;
                }
                this.lastRetentionPruneAt = now;
            });
        });
    }

    async getDashboard(filter: Partial<TranslationStatsFilter> = {}, now = this.now()): Promise<TranslationStatsSnapshot> {
        await this.flush();
        const normalized = normalizeTranslationStatsFilter(filter);
        const includeRoutes = !normalized.serviceId || normalized.serviceId === 'freeTranslation';
        const {requests, hourly, daily, routeHourly, routeDaily} = this.database;

        const [rollups, routeRollups, earliestDaily, earliestHourly, dailyDimKeys, hourlyDimKeys, logTotalCount] =
            await this.database.transaction('r', [requests, hourly, daily, routeHourly, routeDaily] as Table[], async () => {
                const isToday = normalized.range === 'today';
                const startHourKey = isToday ? localHourMinuteKey(getStatsRangeStart('today', now)) : 0;
                const endHourKey = isToday ? localHourMinuteKey(now) : 0;
                const startDayKey = isToday ? 0 : getStatsRangeStartDayKey(normalized.range, now);
                const endDayKey = isToday ? 0 : localDayKey(now);
                const rollupsPromise: Promise<AnyPackedTranslationRollup[]> = isToday
                    ? hourly.where('h').between(startHourKey, endHourKey, true, true).toArray()
                    : daily.where('d').between(startDayKey, endDayKey, true, true).toArray();
                const routePromise: Promise<AnyPackedRouteRollup[]> = !includeRoutes
                    ? Promise.resolve([])
                    : isToday
                        ? routeHourly.where('h').between(startHourKey, endHourKey, true, true).toArray()
                        : routeDaily.where('d').between(startDayKey, endDayKey, true, true).toArray();
                return Promise.all([
                    rollupsPromise,
                    routePromise,
                    daily.orderBy('d').first(),
                    hourly.orderBy('h').first(),
                    daily.orderBy('[s+m]').uniqueKeys(),
                    hourly.orderBy('[s+m]').uniqueKeys(),
                    requests.count(),
                ]);
            });

        const earliestTimestamp = earliestDaily
            ? dayKeyToLocalStart(earliestDaily.d)
            : (earliestHourly ? hourMinuteKeyToTimestamp(earliestHourly.h) : null);
        const dimensions = collectTranslationStatsDimensions(mergeDimensionKeys(dailyDimKeys, hourlyDimKeys));

        return buildTranslationStatsSnapshot({
            rollups,
            routeRollups,
            filter: normalized,
            now,
            earliestTimestamp,
            logTotalCount,
            dimensions,
        });
    }

    /** 基于 [t+id] 紧凑索引做单次范围扫描并按需解包分页结果。 */
    async getRequestLog(query: TranslationStatsRequestQuery, now = this.now()): Promise<TranslationStatsRequestPage> {
        await this.flush();
        const base = normalizeTranslationStatsFilter(query.filter);
        const filter: TranslationStatsRequestFilter = {
            ...base,
            ...(query.filter.source ? {source: assertMember(query.filter.source, TRANSLATION_REQUEST_SOURCES, '翻译统计筛选 source')} : {}),
            ...(query.filter.outcome ? {outcome: assertMember(query.filter.outcome, TRANSLATION_REQUEST_OUTCOMES, '翻译统计筛选 outcome')} : {}),
        };
        const sort = query.sort === 'slowest' ? 'slowest' : 'recent';
        const limit = boundedInteger(
            query.limit,
            TRANSLATION_STATS_REQUEST_PAGE_SIZE,
            1,
            TRANSLATION_STATS_REQUEST_MAX_PAGE_SIZE,
            '翻译统计请求记录 limit',
        );
        const offset = boundedInteger(query.offset, 0, 0, Number.MAX_SAFE_INTEGER, '翻译统计请求记录 offset');
        const rangeStart = getStatsRangeStart(filter.range, now);
        const sourceIndex = filter.source ? TRANSLATION_REQUEST_SOURCES.indexOf(filter.source) : -1;
        const outcomeIndex = filter.outcome ? TRANSLATION_REQUEST_OUTCOMES.indexOf(filter.outcome) : -1;

        const candidates = await this.database.requests
            .where('[t+id]')
            .between([rangeStart, ''], [now, '\uffff'], true, true)
            .reverse()
            .toArray();

        const matched = candidates.filter((record) => matchesCompactRequestFilter(record, filter, sourceIndex, outcomeIndex));
        if (sort === 'slowest') {
            matched.sort((left, right) => right.d - left.d || right.t - left.t || right.id.localeCompare(left.id));
        }

        return {
            updatedAt: now,
            filter,
            sort,
            offset,
            limit,
            totalCount: matched.length,
            items: matched.slice(offset, offset + limit).map(unpackTranslationRequestRecord),
        };
    }

    /** 只清空翻译统计库，不影响翻译缓存、模型用量、配置或词书。 */
    clear(): Promise<void> {
        this.generation += 1;
        this.queue = [];
        this.estimatedRequests = 0;
        if (this.timer !== null) {
            this.clearTimer(this.timer);
            this.timer = null;
        }
        return this.enqueue(async () => {
            const {requests, hourly, daily, routeHourly, routeDaily} = this.database;
            await this.database.transaction('rw', [requests, hourly, daily, routeHourly, routeDaily] as Table[], async () => {
                await Promise.all([
                    requests.clear(),
                    hourly.clear(),
                    daily.clear(),
                    routeHourly.clear(),
                    routeDaily.clear(),
                ]);
            });
        });
    }
}

let translationStatsRepository: TranslationStatsRepository | undefined;

/** 只有统计消费者首次使用时创建数据库；同一 realm 的队列、清除代次保持唯一。 */
export function getTranslationStatsRepository(): TranslationStatsRepository {
    return translationStatsRepository ??= new TranslationStatsRepository();
}
