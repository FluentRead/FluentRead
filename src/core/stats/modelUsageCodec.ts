/**
 * @file src/core/stats/modelUsageCodec.ts
 * 文件职责：实现模型用量 v2 的 19 元无损汇总元组编解码、精简 2 索引调用事件压缩解包、事件相等比对及 v1 备份文件解析校验。
 * 主要内容：提供事件白名单校验、压缩与解包、单次请求输出速度判定、19 元汇总元组原地折叠与合并、兼容现有完整备份的 v1 传输文档校验与转换，以及旧版 DB 记录迁移转换。
 * 模块边界：本文件只处理纯数据校验与编解码，不访问 IndexedDB、浏览器 runtime、配置或供应商网络协议。
 */

import {
    assertFiniteNonNegative,
    assertMember,
    isPlainRecord,
    normalizeIdentifier,
    normalizeStrictEventId,
    optionalHttpStatusCode,
    optionalIdentifier,
    optionalSafeCount,
    STATS_MAX_TIMESTAMP,
} from './sanitize';
import {
    MODEL_USAGE_AVAILABILITIES,
    MODEL_USAGE_LEGACY_SCHEMA_VERSION,
    MODEL_USAGE_OUTCOMES,
    MODEL_USAGE_PURPOSES,
    MODEL_USAGE_SCHEMA_VERSION,
    MODEL_USAGE_TRANSFER_FORMAT,
    MODEL_USAGE_TRANSFER_MAX_BYTES,
    MODEL_USAGE_TRANSFER_MAX_EVENTS,
    MODEL_USAGE_TRANSFER_VERSION,
    type ModelUsageAvailability,
    type ModelUsageEvent,
    type ModelUsageOutcome,
    type ModelUsagePurpose,
    type ModelUsageTransferDocument,
    type ModelUsageTransferEvent,
    type StoredModelUsageEvent,
} from './modelUsageTypes';

/** 19 元模型用量汇总元组索引：精确保留所有可加充分统计量，突破 1,000 条日志上限的 30/90 天历史丢失。 */
export const USAGE_TUPLE = {
    REQ: 0,
    OK: 1,
    ERR: 2,
    TIMEOUT: 3,
    CANCEL: 4,
    DUR_MS: 5,
    REPORTED_REQ: 6,
    IN_TOK: 7,
    OUT_TOK: 8,
    TOT_TOK: 9,
    CACHE_READ_TOK: 10,
    CACHE_WRITE_TOK: 11,
    REASON_TOK: 12,
    CACHE_REP_REQ: 13,
    CACHE_HIT_REQ: 14,
    CACHE_ELIG_IN: 15,
    SPEED_REQ: 16,
    SPEED_DUR_MS: 17,
    SPEED_OUT_TOK: 18,
} as const;
export const USAGE_TUPLE_LENGTH = 19 as const;

export type PackedModelUsageTuple = [
    number, number, number, number, number,
    number, number, number, number, number,
    number, number, number, number, number,
    number, number, number, number,
];

export interface PackedModelUsageHourlyRollup {
    h: number;
    s: string;
    m: string;
    v: PackedModelUsageTuple;
}

export interface PackedModelUsageDailyRollup {
    d: number;
    s: string;
    m: string;
    v: PackedModelUsageTuple;
}

/** 落盘在 IndexedDB events 表的紧凑事件记录（仅建 &id 与 [t+id] 两个索引，移除 7 个冗余索引）。 */
export interface CompactModelUsageEvent {
    id: string;
    t: number;
    d: number;
    s: string;
    cm: string;
    am?: string;
    m: string;
    p: number;
    o: number;
    a: number;
    it?: number;
    ot?: number;
    tt?: number;
    cr?: number;
    cw?: number;
    rt?: number;
    sc?: number;
}

const TRANSFER_DOCUMENT_KEYS = new Set(['format', 'version', 'exportedAt', 'events']);
const TRANSFER_EVENT_KEYS = new Set([
    'id',
    'schemaVersion',
    'startedAt',
    'durationMs',
    'serviceId',
    'configuredModel',
    'actualModel',
    'purpose',
    'outcome',
    'usageAvailability',
    'inputTokens',
    'outputTokens',
    'totalTokens',
    'cachedInputTokens',
    'cacheWriteTokens',
    'reasoningTokens',
    'statusCode',
]);

export function createEmptyUsageTuple(): PackedModelUsageTuple {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

export function cloneUsageTuple(source?: readonly number[]): PackedModelUsageTuple {
    const next = createEmptyUsageTuple();
    if (source) {
        for (let index = 0; index < USAGE_TUPLE_LENGTH; index += 1) {
            const value = source[index];
            next[index] = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
        }
    }
    return next;
}

/** 输出速度包含首字等待与传输耗时；失败、缺失输出或无效耗时均不参与。 */
export function requestOutputTokensPerSecond(event: Pick<
    ModelUsageEvent,
    'outcome' | 'usageAvailability' | 'outputTokens' | 'durationMs'
>): number | null {
    if (
        event.outcome !== 'success'
        || event.usageAvailability !== 'reported'
        || typeof event.outputTokens !== 'number'
        || !Number.isSafeInteger(event.outputTokens)
        || event.outputTokens < 0
        || !Number.isFinite(event.durationMs)
        || event.durationMs <= 0
    ) {
        return null;
    }
    const speed = event.outputTokens / event.durationMs * 1_000;
    return Number.isFinite(speed) ? speed : null;
}

/** 白名单归一化模型用量事件，拒绝原文、URL、凭据或非法 Token 关系。 */
export function normalizeStoredModelUsageEvent(event: ModelUsageEvent): StoredModelUsageEvent {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new TypeError('模型用量事件必须是对象');
    }
    if (
        event.schemaVersion !== undefined
        && event.schemaVersion !== MODEL_USAGE_LEGACY_SCHEMA_VERSION
        && event.schemaVersion !== MODEL_USAGE_SCHEMA_VERSION
    ) {
        throw new TypeError('模型用量事件版本不受支持');
    }
    const purpose = assertMember(event.purpose, MODEL_USAGE_PURPOSES, '模型用量事件 purpose');
    const outcome = assertMember(event.outcome, MODEL_USAGE_OUTCOMES, '模型用量事件 outcome');
    const usageAvailability = assertMember(
        event.usageAvailability,
        MODEL_USAGE_AVAILABILITIES,
        '模型用量事件 usageAvailability',
    );
    const configuredModel = normalizeIdentifier(event.configuredModel || 'unknown', '模型用量事件 configuredModel');
    const actualModel = optionalIdentifier(event.actualModel, '模型用量事件 actualModel');

    const inputTokens = optionalSafeCount(event.inputTokens, '模型用量事件 inputTokens');
    const outputTokens = optionalSafeCount(event.outputTokens, '模型用量事件 outputTokens');
    const totalTokens = optionalSafeCount(event.totalTokens, '模型用量事件 totalTokens');
    const cachedInputTokens = optionalSafeCount(event.cachedInputTokens, '模型用量事件 cachedInputTokens');
    const cacheWriteTokens = optionalSafeCount(event.cacheWriteTokens, '模型用量事件 cacheWriteTokens');
    const reasoningTokens = optionalSafeCount(event.reasoningTokens, '模型用量事件 reasoningTokens');
    const statusCode = optionalHttpStatusCode(event.statusCode, '模型用量事件 statusCode');

    if (
        usageAvailability === 'reported'
        && (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined)
    ) {
        throw new TypeError('模型用量事件已上报 usage 必须包含输入、输出和总 Token');
    }
    if (
        usageAvailability !== 'reported'
        && (
            inputTokens !== undefined
            || outputTokens !== undefined
            || totalTokens !== undefined
            || cachedInputTokens !== undefined
            || cacheWriteTokens !== undefined
            || reasoningTokens !== undefined
        )
    ) {
        throw new TypeError('模型用量事件未上报或异常 usage 不能携带 Token 明细');
    }
    if (
        inputTokens !== undefined
        && (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0) > inputTokens
    ) {
        throw new TypeError('模型用量事件缓存 Token 不能超过输入 Token');
    }

    return {
        id: normalizeStrictEventId(event.id, 'usage', '模型用量事件 id'),
        schemaVersion: MODEL_USAGE_SCHEMA_VERSION,
        startedAt: assertFiniteNonNegative(event.startedAt, '模型用量事件 startedAt', STATS_MAX_TIMESTAMP),
        durationMs: assertFiniteNonNegative(event.durationMs, '模型用量事件 durationMs'),
        serviceId: normalizeIdentifier(event.serviceId, '模型用量事件 serviceId'),
        configuredModel,
        ...(actualModel ? {actualModel} : {}),
        model: actualModel || configuredModel,
        purpose,
        outcome,
        usageAvailability,
        ...(inputTokens !== undefined ? {inputTokens} : {}),
        ...(outputTokens !== undefined ? {outputTokens} : {}),
        ...(totalTokens !== undefined ? {totalTokens} : {}),
        ...(cachedInputTokens !== undefined ? {cachedInputTokens} : {}),
        ...(cacheWriteTokens !== undefined ? {cacheWriteTokens} : {}),
        ...(reasoningTokens !== undefined ? {reasoningTokens} : {}),
        ...(statusCode !== undefined ? {statusCode} : {}),
    };
}

/** 零分配逐字段比对两条规范化事件是否语义一致（替代 JSON.stringify 冲突检查）。 */
export function isSameStoredModelUsageEvent(
    left: StoredModelUsageEvent,
    right: StoredModelUsageEvent,
): boolean {
    return left.id === right.id
        && left.startedAt === right.startedAt
        && left.durationMs === right.durationMs
        && left.serviceId === right.serviceId
        && left.configuredModel === right.configuredModel
        && left.actualModel === right.actualModel
        && left.model === right.model
        && left.purpose === right.purpose
        && left.outcome === right.outcome
        && left.usageAvailability === right.usageAvailability
        && left.inputTokens === right.inputTokens
        && left.outputTokens === right.outputTokens
        && left.totalTokens === right.totalTokens
        && left.cachedInputTokens === right.cachedInputTokens
        && left.cacheWriteTokens === right.cacheWriteTokens
        && left.reasoningTokens === right.reasoningTokens
        && left.statusCode === right.statusCode;
}

/** 原地把单条规范化事件折叠进 19 元模型用量汇总元组。 */
export function foldModelUsageEventIntoTuple(
    tuple: PackedModelUsageTuple,
    event: StoredModelUsageEvent,
): void {
    tuple[USAGE_TUPLE.REQ] += 1;
    if (event.outcome === 'success') tuple[USAGE_TUPLE.OK] += 1;
    else if (event.outcome === 'error') tuple[USAGE_TUPLE.ERR] += 1;
    else if (event.outcome === 'timeout') tuple[USAGE_TUPLE.TIMEOUT] += 1;
    else tuple[USAGE_TUPLE.CANCEL] += 1;

    tuple[USAGE_TUPLE.DUR_MS] += event.durationMs;

    if (event.usageAvailability === 'reported') {
        tuple[USAGE_TUPLE.REPORTED_REQ] += 1;
        const inputTokens = event.inputTokens ?? 0;
        const outputTokens = event.outputTokens ?? 0;
        const totalTokens = event.totalTokens ?? 0;
        tuple[USAGE_TUPLE.IN_TOK] += inputTokens;
        tuple[USAGE_TUPLE.OUT_TOK] += outputTokens;
        tuple[USAGE_TUPLE.TOT_TOK] += totalTokens;
        tuple[USAGE_TUPLE.CACHE_WRITE_TOK] += event.cacheWriteTokens ?? 0;
        tuple[USAGE_TUPLE.REASON_TOK] += event.reasoningTokens ?? 0;

        if (event.cachedInputTokens !== undefined) {
            tuple[USAGE_TUPLE.CACHE_READ_TOK] += event.cachedInputTokens;
            tuple[USAGE_TUPLE.CACHE_REP_REQ] += 1;
            if (event.cachedInputTokens > 0) tuple[USAGE_TUPLE.CACHE_HIT_REQ] += 1;
            tuple[USAGE_TUPLE.CACHE_ELIG_IN] += inputTokens;
        }
    }

    if (requestOutputTokensPerSecond(event) !== null) {
        tuple[USAGE_TUPLE.SPEED_REQ] += 1;
        tuple[USAGE_TUPLE.SPEED_DUR_MS] += event.durationMs;
        tuple[USAGE_TUPLE.SPEED_OUT_TOK] += event.outputTokens!;
    }
}

/** 原地合并两个 19 元模型用量汇总元组。 */
export function mergeModelUsageTuples(
    target: PackedModelUsageTuple,
    source: readonly number[],
): void {
    for (let index = 0; index < USAGE_TUPLE_LENGTH; index += 1) {
        target[index] += source[index] ?? 0;
    }
}

/** 把标准事件压缩为短键存储记录。 */
export function packModelUsageEvent(event: StoredModelUsageEvent): CompactModelUsageEvent {
    return {
        id: event.id,
        t: event.startedAt,
        d: event.durationMs,
        s: event.serviceId,
        cm: event.configuredModel,
        ...(event.actualModel ? {am: event.actualModel} : {}),
        m: event.model,
        p: MODEL_USAGE_PURPOSES.indexOf(event.purpose),
        o: MODEL_USAGE_OUTCOMES.indexOf(event.outcome),
        a: MODEL_USAGE_AVAILABILITIES.indexOf(event.usageAvailability),
        ...(event.inputTokens !== undefined ? {it: event.inputTokens} : {}),
        ...(event.outputTokens !== undefined ? {ot: event.outputTokens} : {}),
        ...(event.totalTokens !== undefined ? {tt: event.totalTokens} : {}),
        ...(event.cachedInputTokens !== undefined ? {cr: event.cachedInputTokens} : {}),
        ...(event.cacheWriteTokens !== undefined ? {cw: event.cacheWriteTokens} : {}),
        ...(event.reasoningTokens !== undefined ? {rt: event.reasoningTokens} : {}),
        ...(event.statusCode !== undefined ? {sc: event.statusCode} : {}),
    };
}

/** 把短键存储记录解包为标准事件对象。 */
export function unpackModelUsageEvent(record: CompactModelUsageEvent): StoredModelUsageEvent {
    const purpose: ModelUsagePurpose = MODEL_USAGE_PURPOSES[record.p] ?? 'translation';
    const outcome: ModelUsageOutcome = MODEL_USAGE_OUTCOMES[record.o] ?? 'success';
    const usageAvailability: ModelUsageAvailability = MODEL_USAGE_AVAILABILITIES[record.a] ?? 'unreported';
    return {
        id: record.id,
        schemaVersion: MODEL_USAGE_SCHEMA_VERSION,
        startedAt: record.t,
        durationMs: record.d,
        serviceId: record.s,
        configuredModel: record.cm,
        ...(record.am ? {actualModel: record.am} : {}),
        model: record.m,
        purpose,
        outcome,
        usageAvailability,
        ...(record.it !== undefined ? {inputTokens: record.it} : {}),
        ...(record.ot !== undefined ? {outputTokens: record.ot} : {}),
        ...(record.tt !== undefined ? {totalTokens: record.tt} : {}),
        ...(record.cr !== undefined ? {cachedInputTokens: record.cr} : {}),
        ...(record.cw !== undefined ? {cacheWriteTokens: record.cw} : {}),
        ...(record.rt !== undefined ? {reasoningTokens: record.rt} : {}),
        ...(record.sc !== undefined ? {statusCode: record.sc} : {}),
    };
}

/** 转为与现有完整备份 100% 兼容的 v1 传输事件（不含派生 model 字段）。 */
export function toModelUsageTransferEvent(event: StoredModelUsageEvent): ModelUsageTransferEvent {
    const {model: _model, schemaVersion: _schemaVersion, ...rest} = event;
    return {
        ...rest,
        schemaVersion: MODEL_USAGE_LEGACY_SCHEMA_VERSION,
    };
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
    const unknownKey = Object.keys(record).find((key) => !allowed.has(key));
    if (unknownKey) throw new TypeError(`${label} 包含不支持的字段 ${unknownKey}`);
}

export function serializedUtf8ByteLength(value: unknown): number {
    try {
        return new TextEncoder().encode(JSON.stringify(value)).byteLength;
    } catch {
        throw new TypeError('模型用量导入文件无法序列化');
    }
}

/** 严格校验 v1 模型用量导入文档，任一非法项都会在事务前拒绝整份文件。 */
export function parseModelUsageTransferDocument(value: unknown): ModelUsageTransferDocument {
    if (!isPlainRecord(value)) throw new TypeError('模型用量导入文件必须是对象');
    assertOnlyKeys(value, TRANSFER_DOCUMENT_KEYS, '模型用量导入文件');
    if (serializedUtf8ByteLength(value) > MODEL_USAGE_TRANSFER_MAX_BYTES) {
        throw new TypeError('模型用量导入文件超过 128 MiB 上限');
    }
    if (value.format !== MODEL_USAGE_TRANSFER_FORMAT) throw new TypeError('模型用量导入文件类型无效');
    if (value.version !== MODEL_USAGE_TRANSFER_VERSION) throw new TypeError('模型用量导入文件版本不受支持');
    const exportedAt = assertFiniteNonNegative(value.exportedAt, '模型用量导入文件 exportedAt', STATS_MAX_TIMESTAMP);
    if (!Array.isArray(value.events)) throw new TypeError('模型用量导入文件 events 必须是数组');
    if (value.events.length > MODEL_USAGE_TRANSFER_MAX_EVENTS) {
        throw new TypeError(`模型用量导入文件最多包含 ${MODEL_USAGE_TRANSFER_MAX_EVENTS} 条事件`);
    }

    const events = value.events.map((candidate, index) => {
        if (!isPlainRecord(candidate)) throw new TypeError(`模型用量导入事件 ${index + 1} 必须是对象`);
        assertOnlyKeys(candidate, TRANSFER_EVENT_KEYS, `模型用量导入事件 ${index + 1}`);
        if (typeof candidate.id !== 'string' || !candidate.id.trim()) {
            throw new TypeError(`模型用量导入事件 ${index + 1} 缺少稳定 id`);
        }
        if (candidate.schemaVersion !== MODEL_USAGE_LEGACY_SCHEMA_VERSION) {
            throw new TypeError(`模型用量导入事件 ${index + 1} 版本不受支持`);
        }
        return toModelUsageTransferEvent(normalizeStoredModelUsageEvent(candidate as unknown as ModelUsageEvent));
    });

    return {
        format: MODEL_USAGE_TRANSFER_FORMAT,
        version: MODEL_USAGE_TRANSFER_VERSION,
        exportedAt,
        events,
    };
}

/** 把旧版 DB v2 事件转换为标准与紧凑双视图供 v2->v3 升级回填汇总，坏数据返回 null。 */
export function convertLegacyModelUsageEvent(value: unknown): {
    stored: StoredModelUsageEvent;
    compact: CompactModelUsageEvent;
} | null {
    if (!isPlainRecord(value)) return null;
    try {
        const stored = normalizeStoredModelUsageEvent(value as unknown as ModelUsageEvent);
        return {stored, compact: packModelUsageEvent(stored)};
    } catch {
        return null;
    }
}
