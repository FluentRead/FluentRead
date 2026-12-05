/**
 * @file src/core/stats/modelUsageTypes.ts
 * 文件职责：定义重构后的模型用量 v2 领域契约、精简快照结构、两层汇总保留常量、请求分页及兼容 v1 的导入导出类型。
 * 主要内容：声明用途、结果、Token 与缓存状态枚举、精简汇总指标、时间线与模型分布项、删除冗余多范围 metrics 后的快照，以及用于完整备份迁移的 v1 传输文档类型。
 * 模块边界：本文件只描述模型用量数据形状与常量，不读取存储、不解析供应商响应，也不包含 Vue 或界面逻辑。
 */

import type {StatsRange} from './timeBuckets';

export const MODEL_USAGE_SCHEMA_VERSION = 2 as const;
export const MODEL_USAGE_LEGACY_SCHEMA_VERSION = 1 as const;
export const MODEL_USAGE_TRANSFER_FORMAT = 'fluentread-model-usage' as const;
export const MODEL_USAGE_TRANSFER_VERSION = 1 as const;
export const MODEL_USAGE_REQUEST_PAGE_SIZE = 20 as const;
export const MODEL_USAGE_REQUEST_MAX_PAGE_SIZE = 100 as const;
/** 最近详细调用记录保留上限；长期统计由 48h 小时 + 90d 日两层汇总无损承担。 */
export const MODEL_USAGE_MAX_STORED_EVENTS = 1_000 as const;
export const MODEL_USAGE_HOURLY_RETENTION_HOURS = 48 as const;
export const MODEL_USAGE_DAILY_RETENTION_DAYS = 90 as const;
export const MODEL_USAGE_TRANSFER_MAX_EVENTS = 250_000 as const;
export const MODEL_USAGE_TRANSFER_MAX_BYTES = 128 * 1024 * 1024;

export type ModelUsageRange = StatsRange;
export type ModelUsagePurpose = 'translation' | 'page-summary' | 'connection-test' | 'reading' | 'writing';
export type ModelUsageOutcome = 'success' | 'error' | 'timeout' | 'cancelled';
export type ModelUsageAvailability = 'reported' | 'unreported' | 'malformed';
export type ModelUsageCacheStatus = 'hit' | 'miss' | 'unreported';

export const MODEL_USAGE_PURPOSES: readonly ModelUsagePurpose[] = [
    'translation',
    'page-summary',
    'connection-test',
    'reading',
    'writing',
];
export const MODEL_USAGE_OUTCOMES: readonly ModelUsageOutcome[] = [
    'success',
    'error',
    'timeout',
    'cancelled',
];
export const MODEL_USAGE_AVAILABILITIES: readonly ModelUsageAvailability[] = [
    'reported',
    'unreported',
    'malformed',
];
export const MODEL_USAGE_CACHE_STATUSES: readonly ModelUsageCacheStatus[] = [
    'hit',
    'miss',
    'unreported',
];

/** 单次真实 AI 上游调用的脱敏事件；仓库会为缺少 id 的事件生成唯一标识。 */
export interface ModelUsageEvent {
    id?: string;
    schemaVersion?: typeof MODEL_USAGE_LEGACY_SCHEMA_VERSION | typeof MODEL_USAGE_SCHEMA_VERSION;
    startedAt: number;
    durationMs: number;
    serviceId: string;
    configuredModel: string;
    actualModel?: string;
    purpose: ModelUsagePurpose;
    outcome: ModelUsageOutcome;
    usageAvailability: ModelUsageAvailability;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cachedInputTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
    statusCode?: number;
}

/** 解包后对外暴露的已存储调用明细事件。 */
export interface StoredModelUsageEvent extends Omit<ModelUsageEvent, 'id' | 'schemaVersion'> {
    id: string;
    schemaVersion: typeof MODEL_USAGE_LEGACY_SCHEMA_VERSION | typeof MODEL_USAGE_SCHEMA_VERSION;
    model: string;
}

export interface ModelUsageFilter {
    range: ModelUsageRange;
    serviceId?: string;
    model?: string;
}

/** 面向概览卡片、构成条与时间线的精简无损聚合指标。 */
export interface ModelUsageSummary {
    requestCount: number;
    completed: number;
    failed: number;
    errorCount: number;
    timeoutCount: number;
    cancelledCount: number;
    /** 成功 ÷ 全部调用（包含超时与取消，保持与用量健康口径一致）。 */
    successRate: number | null;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    /** 已明确上报缓存明细的输入中未命中缓存的部分。 */
    regularInputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    reasoningTokens: number;
    /** 服务商未上报缓存明细时的输入 Token。 */
    unknownCacheInputTokens: number;
    /** 服务商总计高于输入+输出时的差额（非负）。 */
    otherTokens: number;
    reportedRequestCount: number;
    unreportedRequestCount: number;
    tokenCoverageRate: number | null;
    cacheReportedRequestCount: number;
    cacheHitRequestCount: number;
    cacheEligibleInputTokens: number;
    cacheTokenHitRate: number | null;
    averageDurationMs: number | null;
    /** 成功且上报输出与有效耗时的调用，按总输出 ÷ 总耗时（秒）计算。 */
    outputTokensPerSecond: number | null;
    speedSampleCount: number;
    averageInputTokensPerReportedRequest: number | null;
    averageOutputTokensPerReportedRequest: number | null;
}

export interface ModelUsageDimension {
    serviceId: string;
    models: string[];
}

export interface ModelUsageTimelinePoint {
    key: string;
    label: string;
    startedAt: number;
    summary: ModelUsageSummary;
}

/** 精简后的服务/模型分布行（4 主列 + tooltip 辅助值）。 */
export interface ModelUsageBreakdownItem {
    serviceId: string;
    model: string;
    requestCount: number;
    completed: number;
    failed: number;
    cancelled: number;
    successRate: number | null;
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheReportedRequestCount: number;
    cacheTokenHitRate: number | null;
    reportedRequestCount: number;
    averageDurationMs: number | null;
    outputTokensPerSecond: number | null;
    /** 占当前筛选总 Token（无上报时按请求数）的比例（0–1）。 */
    share: number;
}

/** 设置页“模型用量”消费的精简统计快照（移除了未使用的三范围冗余 metrics）。 */
export interface ModelUsageSnapshot {
    updatedAt: number;
    earliestTimestamp: number | null;
    logTotalCount: number;
    filter: ModelUsageFilter;
    availableServices: string[];
    availableModels: Record<string, string[]>;
    dimensions: ModelUsageDimension[];
    summary: ModelUsageSummary;
    timeline: ModelUsageTimelinePoint[];
    breakdown: ModelUsageBreakdownItem[];
}

export interface ModelUsageRequestFilter extends ModelUsageFilter {
    purpose?: ModelUsagePurpose;
    outcome?: ModelUsageOutcome;
    cacheStatus?: ModelUsageCacheStatus;
}

export interface ModelUsageRequestCursor {
    startedAt: number;
    id: string;
}

export interface ModelUsageRequestQuery {
    filter: ModelUsageRequestFilter;
    cursor?: ModelUsageRequestCursor;
    offset?: number;
    asOf?: number;
    limit?: number;
}

export interface ModelUsageRequestPage {
    updatedAt: number;
    filter: ModelUsageRequestFilter;
    items: StoredModelUsageEvent[];
    totalCount: number;
    offset: number;
    nextCursor: ModelUsageRequestCursor | null;
}

/** 保持与现有完整备份 100% 兼容的 v1 传输事件结构。 */
export interface ModelUsageTransferEvent extends Omit<StoredModelUsageEvent, 'model' | 'schemaVersion'> {
    schemaVersion: typeof MODEL_USAGE_LEGACY_SCHEMA_VERSION;
}

export interface ModelUsageTransferDocument {
    format: typeof MODEL_USAGE_TRANSFER_FORMAT;
    version: typeof MODEL_USAGE_TRANSFER_VERSION;
    exportedAt: number;
    events: ModelUsageTransferEvent[];
}

export interface ModelUsageImportResult {
    receivedCount: number;
    importedCount: number;
    duplicateCount: number;
}
