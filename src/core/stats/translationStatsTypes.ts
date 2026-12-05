/**
 * @file src/core/stats/translationStatsTypes.ts
 * 文件职责：定义重构后的翻译统计 v2 领域契约、精简快照结构、请求记录分页与筛选常量。
 * 主要内容：声明两层汇总保留窗口、精简请求上限、事件与线路尝试类型、去除直方图/P95/字节等噪声后的汇总总量、时间线、服务与免费线路排行项、快照与请求分页类型。
 * 模块边界：本文件只包含纯类型与常量定义，不读写存储、不执行聚合、不依赖浏览器或 Vue 运行时。
 */

import type {StatsRange} from './timeBuckets';

export const TRANSLATION_STATS_SCHEMA_VERSION = 2 as const;
export const TRANSLATION_STATS_LEGACY_SCHEMA_VERSION = 1 as const;
/** 逐请求明细仅保留最近 500 条供展开排障，长期统计由两层紧凑汇总承担。 */
export const TRANSLATION_STATS_MAX_STORED_REQUESTS = 500 as const;
export const TRANSLATION_STATS_HOURLY_RETENTION_HOURS = 48 as const;
export const TRANSLATION_STATS_DAILY_RETENTION_DAYS = 90 as const;
export const TRANSLATION_STATS_REQUEST_PAGE_SIZE = 20 as const;
export const TRANSLATION_STATS_REQUEST_MAX_PAGE_SIZE = 100 as const;
/** 单次请求最多保留的线路尝试与线路标识数量，防止超大批量撑大内存事件。 */
export const TRANSLATION_STATS_MAX_ROUTE_ATTEMPTS = 200 as const;
export const TRANSLATION_STATS_MAX_REQUEST_ROUTES = 12 as const;

export type TranslationStatsRange = StatsRange;
export type TranslationRequestOutcome = 'success' | 'error' | 'timeout' | 'cancelled';
/**
 * network：至少部分原文需要请求服务且未命中缓存；cache：全部来自缓存；
 * partial：批量中部分命中缓存；shared：复用了进行中的相同请求。
 */
export type TranslationRequestSource = 'network' | 'cache' | 'partial' | 'shared';
export type TranslationRequestMode = 'single' | 'batch' | 'image';
export type TranslationStatsErrorKind =
    | 'authentication'
    | 'rate-limit'
    | 'timeout'
    | 'network'
    | 'bad-request'
    | 'provider'
    | 'response'
    | 'unknown';

export const TRANSLATION_REQUEST_OUTCOMES: readonly TranslationRequestOutcome[] = [
    'success',
    'error',
    'timeout',
    'cancelled',
];
export const TRANSLATION_REQUEST_SOURCES: readonly TranslationRequestSource[] = [
    'network',
    'cache',
    'partial',
    'shared',
];
export const TRANSLATION_REQUEST_MODES: readonly TranslationRequestMode[] = [
    'single',
    'batch',
    'image',
];
export const TRANSLATION_STATS_ERROR_KINDS: readonly TranslationStatsErrorKind[] = [
    'authentication',
    'rate-limit',
    'timeout',
    'network',
    'bad-request',
    'provider',
    'response',
    'unknown',
];

/** 免费翻译链等内部多线路服务的一次尝试记录。 */
export interface TranslationRouteAttempt {
    route: string;
    outcome: TranslationRequestOutcome;
    durationMs: number;
    chars: number;
}

/** Broker 在一次翻译请求结束后上报的脱敏统计事件（只包含标识与数值）。 */
export interface TranslationRequestStatsEvent {
    id?: string;
    schemaVersion?: typeof TRANSLATION_STATS_LEGACY_SCHEMA_VERSION | typeof TRANSLATION_STATS_SCHEMA_VERSION;
    startedAt: number;
    durationMs: number;
    serviceId: string;
    /** AI 服务实际请求的模型；机器翻译为空。 */
    model?: string;
    mode: TranslationRequestMode;
    segmentCount: number;
    sourceChars: number;
    source: TranslationRequestSource;
    cachedSegments: number;
    outcome: TranslationRequestOutcome;
    errorKind?: TranslationStatsErrorKind;
    statusCode?: number;
    /** 本次请求实际经过的内部线路标识（如免费翻译链）。 */
    routes?: readonly string[];
    /** 逐次线路尝试；只折叠进线路汇总，不随请求记录落盘。 */
    routeAttempts?: readonly TranslationRouteAttempt[];
}

/** 对外暴露的精简请求明细项（已解包，不含存储压缩短键）。 */
export interface StoredTranslationRequestEvent {
    id: string;
    startedAt: number;
    durationMs: number;
    serviceId: string;
    model: string;
    mode: TranslationRequestMode;
    segmentCount: number;
    sourceChars: number;
    source: TranslationRequestSource;
    cachedSegments: number;
    outcome: TranslationRequestOutcome;
    errorKind?: TranslationStatsErrorKind;
    statusCode?: number;
    routes: string[];
}

export interface TranslationStatsFilter {
    range: TranslationStatsRange;
    serviceId?: string;
    model?: string;
}

/** 面向概览卡片与时间线的精简汇总指标，移除 P95/直方图/字节等低价值噪声。 */
export interface TranslationStatsTotals {
    requestCount: number;
    completed: number;
    failed: number;
    cancelled: number;
    /** 成功 ÷（成功 + 失败）；取消不计为失败。 */
    successRate: number | null;
    sourceChars: number;
    averageSourceChars: number | null;
    segmentCount: number;
    cacheHits: number;
    sharedHits: number;
    cachedSegments: number;
    sharedSegments: number;
    /** 复用段落总数（缓存命中段落 + 合并重复请求段落）。 */
    reuseCount: number;
    /** 复用段落总数 ÷ 全部段落。 */
    reuseRate: number | null;
    latencyCount: number;
    averageDurationMs: number | null;
    maxDurationMs: number | null;
    outcomes: Record<TranslationRequestOutcome, number>;
    sources: Record<TranslationRequestSource, number>;
    errorKinds: Record<TranslationStatsErrorKind, number>;
}

export interface TranslationStatsDimension {
    serviceId: string;
    models: string[];
}

export interface TranslationStatsTimelinePoint {
    key: string;
    label: string;
    startedAt: number;
    totals: TranslationStatsTotals;
}

/** 精简后的服务/模型表现行（4 主列 + tooltip 辅助值）。 */
export interface TranslationStatsServiceItem {
    serviceId: string;
    model: string;
    requestCount: number;
    completed: number;
    failed: number;
    cancelled: number;
    successRate: number | null;
    sourceChars: number;
    averageSourceChars: number | null;
    averageDurationMs: number | null;
    maxDurationMs: number | null;
    /** 占当前筛选总请求数的比例（0–1）。 */
    share: number;
}

/** 精简后的免费翻译内部线路表现行。 */
export interface TranslationRouteItem {
    serviceId: string;
    route: string;
    attemptCount: number;
    completed: number;
    failed: number;
    cancelled: number;
    successRate: number | null;
    chars: number;
    averageChars: number | null;
    averageDurationMs: number | null;
    maxDurationMs: number | null;
    /** 占当前线路总尝试数的比例（0–1）。 */
    share: number;
}

/** 设置页“翻译概览”消费的精简统计快照。 */
export interface TranslationStatsSnapshot {
    updatedAt: number;
    earliestTimestamp: number | null;
    logTotalCount: number;
    filter: TranslationStatsFilter;
    availableServices: string[];
    availableModels: Record<string, string[]>;
    dimensions: TranslationStatsDimension[];
    totals: TranslationStatsTotals;
    timeline: TranslationStatsTimelinePoint[];
    services: TranslationStatsServiceItem[];
    routes: TranslationRouteItem[];
}

export type TranslationStatsRequestSort = 'recent' | 'slowest';

export interface TranslationStatsRequestFilter extends TranslationStatsFilter {
    source?: TranslationRequestSource;
    outcome?: TranslationRequestOutcome;
}

export interface TranslationStatsRequestQuery {
    filter: TranslationStatsRequestFilter;
    sort?: TranslationStatsRequestSort;
    offset?: number;
    limit?: number;
}

export interface TranslationStatsRequestPage {
    updatedAt: number;
    filter: TranslationStatsRequestFilter;
    sort: TranslationStatsRequestSort;
    offset: number;
    limit: number;
    totalCount: number;
    items: StoredTranslationRequestEvent[];
}
