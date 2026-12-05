/**
 * @file src/core/stats/translationStatsCodec.ts
 * 文件职责：实现翻译统计 v2 的紧凑元组汇总、稀疏错误表、精简请求记录编解码，以及旧版 v1 数据的无损升级转换。
 * 主要内容：提供 15 元翻译汇总元组与 9 元线路汇总元组的创建、原地累加与合并；提供请求事件的白名单清洗与短键压缩解包；为 Dexie v2->v3 迁移提供防御性转换辅助函数。
 * 模块边界：本文件只处理纯内存数据结构与编解码，不访问 IndexedDB、浏览器 runtime、配置或 UI 组件。
 */

import {
    assertFiniteNonNegative,
    assertMember,
    assertSafeCount,
    createStatsEventId,
    isPlainRecord,
    normalizeIdentifier,
    STATS_MAX_TIMESTAMP,
} from './sanitize';
import {
    TRANSLATION_REQUEST_MODES,
    TRANSLATION_REQUEST_OUTCOMES,
    TRANSLATION_REQUEST_SOURCES,
    TRANSLATION_STATS_ERROR_KINDS,
    TRANSLATION_STATS_LEGACY_SCHEMA_VERSION,
    TRANSLATION_STATS_MAX_REQUEST_ROUTES,
    TRANSLATION_STATS_MAX_ROUTE_ATTEMPTS,
    TRANSLATION_STATS_SCHEMA_VERSION,
    type StoredTranslationRequestEvent,
    type TranslationRequestMode,
    type TranslationRequestOutcome,
    type TranslationRequestSource,
    type TranslationRequestStatsEvent,
    type TranslationRouteAttempt,
    type TranslationStatsErrorKind,
} from './translationStatsTypes';

/** 15 元翻译汇总元组索引常量，避免在热路径为每条汇总重复写入 40 个字符串键。 */
export const STATS_TUPLE = {
    REQ: 0,
    OK: 1,
    ERR: 2,
    TIMEOUT: 3,
    CANCEL: 4,
    SRC_CACHE: 5,
    SRC_PARTIAL: 6,
    SRC_SHARED: 7,
    SEG: 8,
    CACHED_SEG: 9,
    SHARED_SEG: 10,
    SRC_CHARS: 11,
    LAT_COUNT: 12,
    LAT_MS: 13,
    LAT_MAX_MS: 14,
} as const;
export const STATS_TUPLE_LENGTH = 15 as const;

/** 9 元免费翻译线路汇总元组索引常量。 */
export const ROUTE_TUPLE = {
    ATTEMPTS: 0,
    OK: 1,
    ERR: 2,
    TIMEOUT: 3,
    CANCEL: 4,
    CHARS: 5,
    LAT_COUNT: 6,
    LAT_MS: 7,
    LAT_MAX_MS: 8,
} as const;
export const ROUTE_TUPLE_LENGTH = 9 as const;

export type PackedTranslationStatsTuple = [
    number, number, number, number, number,
    number, number, number, number, number,
    number, number, number, number, number,
];

export type PackedTranslationRouteTuple = [
    number, number, number, number, number,
    number, number, number, number,
];

/** 稀疏错误计数表：键为 TRANSLATION_STATS_ERROR_KINDS 下标字符串，0 错误桶直接省略。 */
export type SparseErrorKindMap = Record<string, number>;

export interface PackedTranslationStatsHourlyRollup {
    h: number;
    s: string;
    m: string;
    v: PackedTranslationStatsTuple;
    e?: SparseErrorKindMap;
}

export interface PackedTranslationStatsDailyRollup {
    d: number;
    s: string;
    m: string;
    v: PackedTranslationStatsTuple;
    e?: SparseErrorKindMap;
}

export interface PackedTranslationRouteHourlyRollup {
    h: number;
    s: string;
    r: string;
    v: PackedTranslationRouteTuple;
}

export interface PackedTranslationRouteDailyRollup {
    d: number;
    s: string;
    r: string;
    v: PackedTranslationRouteTuple;
}

/** 落盘在 IndexedDB requests 表的短键记录，仅建 &id 与 [t+id] 两个索引。 */
export interface CompactTranslationRequestRecord {
    id: string;
    t: number;
    d: number;
    s: string;
    m?: string;
    md: number;
    sg: number;
    ch: number;
    cs?: number;
    sr: number;
    o: number;
    ek?: number;
    sc?: number;
    rt?: string[];
}

export function createEmptyStatsTuple(): PackedTranslationStatsTuple {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

export function createEmptyRouteTuple(): PackedTranslationRouteTuple {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0];
}

export function cloneStatsTuple(source?: readonly number[]): PackedTranslationStatsTuple {
    const next = createEmptyStatsTuple();
    if (source) {
        for (let index = 0; index < STATS_TUPLE_LENGTH; index += 1) {
            const value = source[index];
            next[index] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
        }
    }
    return next;
}

export function cloneRouteTuple(source?: readonly number[]): PackedTranslationRouteTuple {
    const next = createEmptyRouteTuple();
    if (source) {
        for (let index = 0; index < ROUTE_TUPLE_LENGTH; index += 1) {
            const value = source[index];
            next[index] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
        }
    }
    return next;
}

export function isTranslationLatencySample(
    event: Pick<StoredTranslationRequestEvent, 'outcome' | 'source'>,
): boolean {
    return event.outcome === 'success' && (event.source === 'network' || event.source === 'partial');
}

function normalizeRoutes(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const routes = value
        .filter((route): route is string => typeof route === 'string')
        .map((route) => normalizeIdentifier(route, '翻译统计事件 route', true))
        .filter(Boolean);
    return [...new Set(routes)].sort().slice(0, TRANSLATION_STATS_MAX_REQUEST_ROUTES);
}

/** 按白名单归一化单条翻译请求事件，调用方附带的原文、译文或未知字段不会进入存储。 */
export function normalizeTranslationRequestEvent(event: TranslationRequestStatsEvent): StoredTranslationRequestEvent {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new TypeError('翻译统计事件必须是对象');
    }
    if (
        event.schemaVersion !== undefined
        && event.schemaVersion !== TRANSLATION_STATS_LEGACY_SCHEMA_VERSION
        && event.schemaVersion !== TRANSLATION_STATS_SCHEMA_VERSION
    ) {
        throw new TypeError('翻译统计事件版本不受支持');
    }
    const outcome = assertMember(event.outcome, TRANSLATION_REQUEST_OUTCOMES, '翻译统计事件 outcome');
    const segmentCount = assertSafeCount(event.segmentCount, '翻译统计事件 segmentCount');
    const cachedSegments = assertSafeCount(event.cachedSegments, '翻译统计事件 cachedSegments');
    if (cachedSegments > segmentCount) {
        throw new TypeError('翻译统计事件缓存段落不能超过请求段落');
    }
    const failed = outcome === 'error' || outcome === 'timeout';
    const errorKind = failed
        ? (TRANSLATION_STATS_ERROR_KINDS.find((kind) => kind === event.errorKind) ?? 'unknown')
        : undefined;
    const statusCode = failed && Number.isInteger(event.statusCode) && event.statusCode! >= 100 && event.statusCode! <= 599
        ? event.statusCode
        : undefined;

    return {
        id: event.id === undefined
            ? createStatsEventId('request')
            : normalizeIdentifier(event.id, '翻译统计事件 id', false),
        startedAt: assertFiniteNonNegative(event.startedAt, '翻译统计事件 startedAt', STATS_MAX_TIMESTAMP),
        durationMs: assertFiniteNonNegative(event.durationMs, '翻译统计事件 durationMs'),
        serviceId: normalizeIdentifier(event.serviceId, '翻译统计事件 serviceId', false),
        model: event.model === undefined ? '' : normalizeIdentifier(event.model, '翻译统计事件 model', true),
        mode: assertMember(event.mode, TRANSLATION_REQUEST_MODES, '翻译统计事件 mode'),
        segmentCount,
        sourceChars: assertSafeCount(event.sourceChars, '翻译统计事件 sourceChars'),
        source: assertMember(event.source, TRANSLATION_REQUEST_SOURCES, '翻译统计事件 source'),
        cachedSegments,
        outcome,
        ...(errorKind ? {errorKind} : {}),
        ...(statusCode !== undefined ? {statusCode} : {}),
        routes: normalizeRoutes(event.routes),
    };
}

/** 清洗免费链线路尝试列表；非法项静默跳过，避免影响主请求统计。 */
export function normalizeTranslationRouteAttempts(value: unknown): TranslationRouteAttempt[] {
    if (!Array.isArray(value)) return [];
    const attempts: TranslationRouteAttempt[] = [];
    for (const candidate of value.slice(0, TRANSLATION_STATS_MAX_ROUTE_ATTEMPTS)) {
        if (!candidate || typeof candidate !== 'object') continue;
        const attempt = candidate as Partial<TranslationRouteAttempt>;
        const route = typeof attempt.route === 'string'
            ? normalizeIdentifier(attempt.route, '翻译统计事件 route', true)
            : '';
        const outcome = TRANSLATION_REQUEST_OUTCOMES.find((item) => item === attempt.outcome);
        const durationMs = typeof attempt.durationMs === 'number' && Number.isFinite(attempt.durationMs) && attempt.durationMs >= 0
            ? attempt.durationMs
            : -1;
        const chars = typeof attempt.chars === 'number' && Number.isSafeInteger(attempt.chars) && attempt.chars >= 0
            ? attempt.chars
            : -1;
        if (route && outcome && durationMs >= 0 && chars >= 0) {
            attempts.push({route, outcome, durationMs, chars});
        }
    }
    return attempts;
}

/** 原地把单条请求事件折叠进 15 元元组与稀疏错误表，避免事务内反复对象克隆。 */
export function foldTranslationEventIntoTuple(
    tuple: PackedTranslationStatsTuple,
    errors: SparseErrorKindMap,
    event: StoredTranslationRequestEvent,
): void {
    tuple[STATS_TUPLE.REQ] += 1;
    if (event.outcome === 'success') tuple[STATS_TUPLE.OK] += 1;
    else if (event.outcome === 'error') tuple[STATS_TUPLE.ERR] += 1;
    else if (event.outcome === 'timeout') tuple[STATS_TUPLE.TIMEOUT] += 1;
    else tuple[STATS_TUPLE.CANCEL] += 1;

    if (event.source === 'cache') tuple[STATS_TUPLE.SRC_CACHE] += 1;
    else if (event.source === 'partial') tuple[STATS_TUPLE.SRC_PARTIAL] += 1;
    else if (event.source === 'shared') {
        tuple[STATS_TUPLE.SRC_SHARED] += 1;
        tuple[STATS_TUPLE.SHARED_SEG] += event.segmentCount;
    }

    tuple[STATS_TUPLE.SEG] += event.segmentCount;
    tuple[STATS_TUPLE.CACHED_SEG] += event.cachedSegments;
    tuple[STATS_TUPLE.SRC_CHARS] += event.sourceChars;

    if (event.errorKind) {
        const errorIndex = TRANSLATION_STATS_ERROR_KINDS.indexOf(event.errorKind);
        if (errorIndex >= 0) {
            const key = String(errorIndex);
            errors[key] = (errors[key] ?? 0) + 1;
        }
    }

    if (isTranslationLatencySample(event)) {
        tuple[STATS_TUPLE.LAT_COUNT] += 1;
        tuple[STATS_TUPLE.LAT_MS] += event.durationMs;
        if (event.durationMs > tuple[STATS_TUPLE.LAT_MAX_MS]) {
            tuple[STATS_TUPLE.LAT_MAX_MS] = event.durationMs;
        }
    }
}

/** 原地合并两个 15 元翻译统计元组（第 14 项取最大值）。 */
export function mergeTranslationTuples(
    target: PackedTranslationStatsTuple,
    source: readonly number[],
): void {
    for (let index = 0; index < STATS_TUPLE.LAT_MAX_MS; index += 1) {
        target[index] += source[index] ?? 0;
    }
    const sourceMax = source[STATS_TUPLE.LAT_MAX_MS] ?? 0;
    if (sourceMax > target[STATS_TUPLE.LAT_MAX_MS]) target[STATS_TUPLE.LAT_MAX_MS] = sourceMax;
}

/** 原地合并稀疏错误计数表。 */
export function mergeSparseErrorMaps(target: SparseErrorKindMap, source?: SparseErrorKindMap): void {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
            target[key] = (target[key] ?? 0) + value;
        }
    }
}

/** 仅当存在非零错误项时返回错误表，否则返回 undefined 以便落盘省略该属性。 */
export function finalizeSparseErrorMap(errors: SparseErrorKindMap): SparseErrorKindMap | undefined {
    return Object.keys(errors).length > 0 ? errors : undefined;
}

/** 原地把单条免费链尝试折叠进 9 元线路元组。 */
export function foldRouteAttemptIntoTuple(
    tuple: PackedTranslationRouteTuple,
    attempt: TranslationRouteAttempt,
): void {
    tuple[ROUTE_TUPLE.ATTEMPTS] += 1;
    if (attempt.outcome === 'success') {
        tuple[ROUTE_TUPLE.OK] += 1;
        tuple[ROUTE_TUPLE.LAT_COUNT] += 1;
        tuple[ROUTE_TUPLE.LAT_MS] += attempt.durationMs;
        if (attempt.durationMs > tuple[ROUTE_TUPLE.LAT_MAX_MS]) {
            tuple[ROUTE_TUPLE.LAT_MAX_MS] = attempt.durationMs;
        }
    } else if (attempt.outcome === 'error') {
        tuple[ROUTE_TUPLE.ERR] += 1;
    } else if (attempt.outcome === 'timeout') {
        tuple[ROUTE_TUPLE.TIMEOUT] += 1;
    } else {
        tuple[ROUTE_TUPLE.CANCEL] += 1;
    }
    tuple[ROUTE_TUPLE.CHARS] += attempt.chars;
}

/** 原地合并两个 9 元线路统计元组。 */
export function mergeRouteTuples(
    target: PackedTranslationRouteTuple,
    source: readonly number[],
): void {
    for (let index = 0; index < ROUTE_TUPLE.LAT_MAX_MS; index += 1) {
        target[index] += source[index] ?? 0;
    }
    const sourceMax = source[ROUTE_TUPLE.LAT_MAX_MS] ?? 0;
    if (sourceMax > target[ROUTE_TUPLE.LAT_MAX_MS]) target[ROUTE_TUPLE.LAT_MAX_MS] = sourceMax;
}

/** 把标准化请求事件压缩为短键存储记录。 */
export function packTranslationRequestRecord(event: StoredTranslationRequestEvent): CompactTranslationRequestRecord {
    const errorIndex = event.errorKind ? TRANSLATION_STATS_ERROR_KINDS.indexOf(event.errorKind) : -1;
    return {
        id: event.id,
        t: event.startedAt,
        d: event.durationMs,
        s: event.serviceId,
        ...(event.model ? {m: event.model} : {}),
        md: TRANSLATION_REQUEST_MODES.indexOf(event.mode),
        sg: event.segmentCount,
        ch: event.sourceChars,
        ...(event.cachedSegments > 0 ? {cs: event.cachedSegments} : {}),
        sr: TRANSLATION_REQUEST_SOURCES.indexOf(event.source),
        o: TRANSLATION_REQUEST_OUTCOMES.indexOf(event.outcome),
        ...(errorIndex >= 0 ? {ek: errorIndex} : {}),
        ...(event.statusCode !== undefined ? {sc: event.statusCode} : {}),
        ...(event.routes.length > 0 ? {rt: [...event.routes]} : {}),
    };
}

/** 把短键存储记录解包为设置页可直接展示的请求事件。 */
export function unpackTranslationRequestRecord(record: CompactTranslationRequestRecord): StoredTranslationRequestEvent {
    const mode: TranslationRequestMode = TRANSLATION_REQUEST_MODES[record.md] ?? 'single';
    const source: TranslationRequestSource = TRANSLATION_REQUEST_SOURCES[record.sr] ?? 'network';
    const outcome: TranslationRequestOutcome = TRANSLATION_REQUEST_OUTCOMES[record.o] ?? 'success';
    const errorKind: TranslationStatsErrorKind | undefined = record.ek !== undefined
        ? TRANSLATION_STATS_ERROR_KINDS[record.ek]
        : undefined;
    return {
        id: record.id,
        startedAt: record.t,
        durationMs: record.d,
        serviceId: record.s,
        model: record.m ?? '',
        mode,
        segmentCount: record.sg,
        sourceChars: record.ch,
        source,
        cachedSegments: record.cs ?? 0,
        outcome,
        ...(errorKind ? {errorKind} : {}),
        ...(record.sc !== undefined ? {statusCode: record.sc} : {}),
        routes: record.rt ? [...record.rt] : [],
    };
}

function safePositiveNumber(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 把旧版 v1/v2 IndexedDB 小时汇总转换为新紧凑元组，非法脏记录返回 null 安全跳过。 */
export function convertLegacyTranslationRollup(value: unknown): {
    bucketStart: number;
    serviceId: string;
    model: string;
    tuple: PackedTranslationStatsTuple;
    errors: SparseErrorKindMap;
} | null {
    if (!isPlainRecord(value)) return null;
    if (typeof value.bucketStart !== 'number' || !Number.isFinite(value.bucketStart) || value.bucketStart < 0) return null;
    if (typeof value.serviceId !== 'string' || !value.serviceId.trim()) return null;
    const serviceId = value.serviceId.trim();
    const model = typeof value.model === 'string' ? value.model.trim() : '';
    const outcomes = isPlainRecord(value.outcomes) ? value.outcomes : {};
    const sources = isPlainRecord(value.sources) ? value.sources : {};
    const errorKinds = isPlainRecord(value.errorKinds) ? value.errorKinds : {};
    const tuple = createEmptyStatsTuple();
    tuple[STATS_TUPLE.REQ] = safePositiveNumber(value.requestCount);
    tuple[STATS_TUPLE.OK] = safePositiveNumber(outcomes.success);
    tuple[STATS_TUPLE.ERR] = safePositiveNumber(outcomes.error);
    tuple[STATS_TUPLE.TIMEOUT] = safePositiveNumber(outcomes.timeout);
    tuple[STATS_TUPLE.CANCEL] = safePositiveNumber(outcomes.cancelled);
    tuple[STATS_TUPLE.SRC_CACHE] = safePositiveNumber(sources.cache);
    tuple[STATS_TUPLE.SRC_PARTIAL] = safePositiveNumber(sources.partial);
    tuple[STATS_TUPLE.SRC_SHARED] = safePositiveNumber(sources.shared);
    tuple[STATS_TUPLE.SEG] = safePositiveNumber(value.segmentCount);
    tuple[STATS_TUPLE.CACHED_SEG] = safePositiveNumber(value.cachedSegments);
    tuple[STATS_TUPLE.SHARED_SEG] = safePositiveNumber(value.sharedSegments);
    tuple[STATS_TUPLE.SRC_CHARS] = safePositiveNumber(value.sourceChars);
    tuple[STATS_TUPLE.LAT_COUNT] = safePositiveNumber(value.latencyCount);
    tuple[STATS_TUPLE.LAT_MS] = safePositiveNumber(value.latencyDurationMs);
    tuple[STATS_TUPLE.LAT_MAX_MS] = safePositiveNumber(value.latencyMaxDurationMs);

    const errors: SparseErrorKindMap = {};
    TRANSLATION_STATS_ERROR_KINDS.forEach((kind, index) => {
        const count = safePositiveNumber(errorKinds[kind]);
        if (count > 0) errors[String(index)] = count;
    });
    return {bucketStart: value.bucketStart, serviceId, model, tuple, errors};
}

/** 把旧版 v2 免费线路小时汇总转换为 9 元紧凑元组，非法记录返回 null。 */
export function convertLegacyRouteRollup(value: unknown): {
    bucketStart: number;
    serviceId: string;
    route: string;
    tuple: PackedTranslationRouteTuple;
} | null {
    if (!isPlainRecord(value)) return null;
    if (typeof value.bucketStart !== 'number' || !Number.isFinite(value.bucketStart) || value.bucketStart < 0) return null;
    if (typeof value.serviceId !== 'string' || !value.serviceId.trim()) return null;
    if (typeof value.route !== 'string' || !value.route.trim()) return null;
    const outcomes = isPlainRecord(value.outcomes) ? value.outcomes : {};
    const tuple = createEmptyRouteTuple();
    tuple[ROUTE_TUPLE.ATTEMPTS] = safePositiveNumber(value.attemptCount);
    tuple[ROUTE_TUPLE.OK] = safePositiveNumber(outcomes.success);
    tuple[ROUTE_TUPLE.ERR] = safePositiveNumber(outcomes.error);
    tuple[ROUTE_TUPLE.TIMEOUT] = safePositiveNumber(outcomes.timeout);
    tuple[ROUTE_TUPLE.CANCEL] = safePositiveNumber(outcomes.cancelled);
    tuple[ROUTE_TUPLE.CHARS] = safePositiveNumber(value.chars);
    tuple[ROUTE_TUPLE.LAT_COUNT] = safePositiveNumber(value.latencyCount);
    tuple[ROUTE_TUPLE.LAT_MS] = safePositiveNumber(value.latencyDurationMs);
    tuple[ROUTE_TUPLE.LAT_MAX_MS] = safePositiveNumber(value.latencyMaxDurationMs);
    return {
        bucketStart: value.bucketStart,
        serviceId: value.serviceId.trim(),
        route: value.route.trim(),
        tuple,
    };
}

/** 把旧版 v1/v2 请求明细转换为紧凑记录，坏数据返回 null 跳过而不中断数据库升级。 */
export function convertLegacyTranslationRequest(value: unknown): CompactTranslationRequestRecord | null {
    if (!isPlainRecord(value)) return null;
    try {
        return packTranslationRequestRecord(normalizeTranslationRequestEvent(value as unknown as TranslationRequestStatsEvent));
    } catch {
        return null;
    }
}
