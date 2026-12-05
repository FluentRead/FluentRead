/**
 * @file src/services/stats/protocol.ts
 * 文件职责：定义翻译统计与模型用量共用的版本化后台消息协议、响应联合类型以及严格的筛选与分页参数解析器。
 * 主要内容：声明 translationStats 与 modelUsage 两类消息请求/响应 discriminated union、仓库调用接口，以及供后台 handler 复用的 filter/query 解析函数。
 * 模块边界：本文件只依赖 src/core/stats 纯契约与校验器，不访问浏览器 API、IndexedDB 或 Vue 组件，可被 background handler 与 Options UI 安全共享。
 */

import {
    assertFiniteNonNegative,
    boundedInteger,
    isPlainRecord,
    optionalMember,
    STATS_MAX_IDENTIFIER_LENGTH,
    STATS_MAX_TIMESTAMP,
} from '@/src/core/stats/sanitize';
import {STATS_RANGES, type StatsRange} from '@/src/core/stats/timeBuckets';
import {
    TRANSLATION_REQUEST_OUTCOMES,
    TRANSLATION_REQUEST_SOURCES,
    TRANSLATION_STATS_REQUEST_MAX_PAGE_SIZE,
    type TranslationRequestOutcome,
    type TranslationRequestSource,
    type TranslationStatsFilter,
    type TranslationStatsRequestPage,
    type TranslationStatsRequestQuery,
    type TranslationStatsRequestSort,
    type TranslationStatsSnapshot,
} from '@/src/core/stats/translationStatsTypes';
import {
    MODEL_USAGE_CACHE_STATUSES,
    MODEL_USAGE_MAX_STORED_EVENTS,
    MODEL_USAGE_OUTCOMES,
    MODEL_USAGE_PURPOSES,
    MODEL_USAGE_REQUEST_MAX_PAGE_SIZE,
    type ModelUsageCacheStatus,
    type ModelUsageFilter,
    type ModelUsageImportResult,
    type ModelUsageOutcome,
    type ModelUsagePurpose,
    type ModelUsageRequestFilter,
    type ModelUsageRequestPage,
    type ModelUsageRequestQuery,
    type ModelUsageSnapshot,
    type ModelUsageTransferDocument,
} from '@/src/core/stats/modelUsageTypes';

export const TRANSLATION_STATS_MESSAGE_TYPE = 'translationStats' as const;
export const MODEL_USAGE_MESSAGE_TYPE = 'modelUsage' as const;

const MAX_OFFSET = 1_000_000;
const REQUEST_SORTS: readonly TranslationStatsRequestSort[] = ['recent', 'slowest'];

export interface TranslationStatsQueryMessage {
    type: typeof TRANSLATION_STATS_MESSAGE_TYPE;
    action: 'query';
    filter?: TranslationStatsFilter;
}

export interface TranslationStatsListMessage {
    type: typeof TRANSLATION_STATS_MESSAGE_TYPE;
    action: 'list';
    query?: TranslationStatsRequestQuery;
}

export interface TranslationStatsResetMessage {
    type: typeof TRANSLATION_STATS_MESSAGE_TYPE;
    action: 'reset';
}

export type TranslationStatsMessage =
    | TranslationStatsQueryMessage
    | TranslationStatsListMessage
    | TranslationStatsResetMessage
    | {
        type: typeof TRANSLATION_STATS_MESSAGE_TYPE;
        action?: unknown;
        filter?: unknown;
        query?: unknown;
    };

export type TranslationStatsResponse =
    | {success: true; data: TranslationStatsSnapshot}
    | {success: true; data: TranslationStatsRequestPage}
    | {success: true; data: {cleared: true}}
    | {success: false; error: string};

export interface ModelUsageQueryMessage {
    type: typeof MODEL_USAGE_MESSAGE_TYPE;
    action: 'query';
    filter?: ModelUsageFilter;
}

export interface ModelUsageListMessage {
    type: typeof MODEL_USAGE_MESSAGE_TYPE;
    action: 'list';
    query?: ModelUsageRequestQuery;
}

export interface ModelUsageExportMessage {
    type: typeof MODEL_USAGE_MESSAGE_TYPE;
    action: 'export';
}

export interface ModelUsageImportMessage {
    type: typeof MODEL_USAGE_MESSAGE_TYPE;
    action: 'import';
    document?: unknown;
}

export interface ModelUsageResetMessage {
    type: typeof MODEL_USAGE_MESSAGE_TYPE;
    action: 'reset';
}

export type ModelUsageMessage =
    | ModelUsageQueryMessage
    | ModelUsageListMessage
    | ModelUsageExportMessage
    | ModelUsageImportMessage
    | ModelUsageResetMessage
    | {
        type: typeof MODEL_USAGE_MESSAGE_TYPE;
        action?: unknown;
        filter?: unknown;
        query?: unknown;
        document?: unknown;
    };

export type ModelUsageResponse =
    | {success: true; data: ModelUsageSnapshot}
    | {success: true; data: ModelUsageRequestPage}
    | {success: true; data: ModelUsageTransferDocument}
    | {success: true; data: ModelUsageImportResult}
    | {success: true; data: {cleared: true}}
    | {success: false; error: string};

export interface TranslationStatsRepositoryContract {
    getDashboard(filter: TranslationStatsFilter): Promise<TranslationStatsSnapshot>;
    getRequestLog(query: TranslationStatsRequestQuery): Promise<TranslationStatsRequestPage>;
    clear(): Promise<void>;
}

export interface ModelUsageRepositoryContract {
    getDashboard(filter: ModelUsageFilter): Promise<ModelUsageSnapshot>;
    getRequestLog(query: ModelUsageRequestQuery): Promise<ModelUsageRequestPage>;
    exportData(): Promise<ModelUsageTransferDocument>;
    importData(document: unknown): Promise<ModelUsageImportResult>;
    clear(): Promise<void>;
}

function optionalFilterText(value: unknown, label: string, allowEmpty: boolean): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new TypeError(`${label} 必须是字符串`);
    const normalized = value.trim();
    if ((!normalized && !allowEmpty) || normalized.length > STATS_MAX_IDENTIFIER_LENGTH) {
        throw new TypeError(`${label} 无效`);
    }
    return normalized;
}

function parseRange(value: unknown, label: string): StatsRange {
    const range = optionalMember(value, STATS_RANGES, label);
    if (!range) throw new TypeError(`${label} 无效`);
    return range;
}

/** 解析并校验翻译统计筛选条件；model 允许空串（表示机器翻译无模型组），但必须伴随 serviceId。 */
export function parseTranslationStatsFilter(value: unknown): TranslationStatsFilter {
    if (value === undefined) return {range: '7d'};
    if (!isPlainRecord(value)) throw new TypeError('翻译统计筛选必须是对象');
    const range = parseRange(value.range, '翻译统计筛选 range');
    const serviceId = optionalFilterText(value.serviceId, '翻译统计筛选 serviceId', false);
    const model = optionalFilterText(value.model, '翻译统计筛选 model', true);
    if (model !== undefined && !serviceId) {
        throw new TypeError('翻译统计筛选 model 需要同时指定 serviceId');
    }
    return {
        range,
        ...(serviceId ? {serviceId} : {}),
        ...(model !== undefined ? {model} : {}),
    };
}

/** 解析并校验翻译统计请求明细查询条件。 */
export function parseTranslationStatsRequestQuery(value: unknown): TranslationStatsRequestQuery {
    if (value === undefined) return {filter: {range: '7d'}};
    if (!isPlainRecord(value)) throw new TypeError('翻译统计请求记录查询必须是对象');
    const filter = parseTranslationStatsFilter(value.filter);
    const record = isPlainRecord(value.filter) ? value.filter : {};
    const source = optionalMember<TranslationRequestSource>(
        record.source,
        TRANSLATION_REQUEST_SOURCES,
        '翻译统计筛选 source',
    );
    const outcome = optionalMember<TranslationRequestOutcome>(
        record.outcome,
        TRANSLATION_REQUEST_OUTCOMES,
        '翻译统计筛选 outcome',
    );
    const sort = optionalMember(value.sort, REQUEST_SORTS, '翻译统计筛选 sort');
    const offset = value.offset === undefined
        ? undefined
        : boundedInteger(value.offset, 0, 0, MAX_OFFSET, '翻译统计请求记录 offset');
    const limit = value.limit === undefined
        ? undefined
        : boundedInteger(value.limit, 1, 1, TRANSLATION_STATS_REQUEST_MAX_PAGE_SIZE, '翻译统计请求记录 limit');
    return {
        filter: {
            ...filter,
            ...(source ? {source} : {}),
            ...(outcome ? {outcome} : {}),
        },
        ...(sort ? {sort} : {}),
        ...(offset !== undefined ? {offset} : {}),
        ...(limit !== undefined ? {limit} : {}),
    };
}

/** 解析并校验模型用量筛选条件；默认范围统一为 7d。 */
export function parseModelUsageFilter(value: unknown): ModelUsageFilter {
    if (value === undefined) return {range: '7d'};
    if (!isPlainRecord(value)) throw new TypeError('模型用量筛选必须是对象');
    const range = parseRange(value.range, '模型用量筛选 range');
    const serviceId = optionalFilterText(value.serviceId, '模型用量筛选 serviceId', false);
    const model = optionalFilterText(value.model, '模型用量筛选 model', false);
    return {
        range,
        ...(serviceId ? {serviceId} : {}),
        ...(model ? {model} : {}),
    };
}

/** 解析并校验模型用量请求明细筛选条件。 */
export function parseModelUsageRequestFilter(value: unknown): ModelUsageRequestFilter {
    const base = parseModelUsageFilter(value);
    if (value === undefined) return base;
    const record = value as Record<string, unknown>;
    const purpose = optionalMember<ModelUsagePurpose>(record.purpose, MODEL_USAGE_PURPOSES, '模型用量请求筛选 purpose');
    const outcome = optionalMember<ModelUsageOutcome>(record.outcome, MODEL_USAGE_OUTCOMES, '模型用量请求筛选 outcome');
    const cacheStatus = optionalMember<ModelUsageCacheStatus>(
        record.cacheStatus,
        MODEL_USAGE_CACHE_STATUSES,
        '模型用量请求筛选 cacheStatus',
    );
    return {
        ...base,
        ...(purpose ? {purpose} : {}),
        ...(outcome ? {outcome} : {}),
        ...(cacheStatus ? {cacheStatus} : {}),
    };
}

/** 解析并校验模型用量请求明细分页查询。 */
export function parseModelUsageRequestQuery(value: unknown): ModelUsageRequestQuery {
    if (value === undefined) return {filter: {range: '7d'}};
    if (!isPlainRecord(value)) throw new TypeError('模型用量请求查询必须是对象');
    const filter = parseModelUsageRequestFilter(value.filter);
    let cursor: ModelUsageRequestQuery['cursor'];
    if (value.cursor !== undefined) {
        if (!isPlainRecord(value.cursor)) throw new TypeError('模型用量请求游标必须是对象');
        const startedAt = assertFiniteNonNegative(
            value.cursor.startedAt,
            '模型用量请求游标 startedAt',
            STATS_MAX_TIMESTAMP,
        );
        const id = value.cursor.id;
        if (typeof id !== 'string' || !id || id.length > STATS_MAX_IDENTIFIER_LENGTH || !/^[A-Za-z0-9._:-]+$/u.test(id)) {
            throw new TypeError('模型用量请求游标 id 无效');
        }
        cursor = {startedAt, id};
    }
    const offset = value.offset === undefined
        ? undefined
        : boundedInteger(value.offset, 0, 0, MODEL_USAGE_MAX_STORED_EVENTS - 1, '模型用量请求 offset');
    if (offset !== undefined && cursor) {
        throw new TypeError('模型用量请求 offset 与 cursor 不能同时使用');
    }
    const asOf = value.asOf === undefined
        ? undefined
        : assertFiniteNonNegative(value.asOf, '模型用量请求 asOf', STATS_MAX_TIMESTAMP);
    const limit = value.limit === undefined
        ? undefined
        : boundedInteger(value.limit, 1, 1, MODEL_USAGE_REQUEST_MAX_PAGE_SIZE, '模型用量请求 limit');
    return {
        filter,
        ...(cursor ? {cursor} : {}),
        ...(offset !== undefined ? {offset} : {}),
        ...(asOf !== undefined ? {asOf} : {}),
        ...(limit !== undefined ? {limit} : {}),
    };
}
