/**
 * @file src/services/translation/batchPolicy.ts
 *
 * 文件职责：提供全文 AI 合批队列共用的纯策略函数，覆盖输出超长截断识别、二分快速拆批、下游背压保持窗口决策与限流冷却提示追踪。
 * 主要内容：导出 isOutputLengthLimitError、splitBatchForOutputLimit、resolveBackpressureHold、isRateLimitSignal 与 createDispatchBackpressureTracker；识别 outputLengthExceeded、finish_reason=length、max_tokens 等跨 runtime 保留的截断元数据，按字符均衡把整批拆成两半，并依据限流提示 ETA 决定未满批次延后冲刷的毫秒数（受背压上限与最长保持时间约束）。
 * 模块边界：本文件位于翻译 application service 层，只含无状态纯函数与进程内有界提示表，不读写全局配置、不发起网络请求、不接触 DOM；由 features 的合批队列消费，调度器侧 ETA 仍由 requestScheduler 提供。
 */

const OUTPUT_LENGTH_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens']);
const OUTPUT_LENGTH_CODES = new Set(['OUTPUT_LENGTH_EXCEEDED', 'MAX_TOKENS']);
const OUTPUT_LENGTH_MESSAGE_RE = /(?:\bfinish_reason\s*[:=]\s*['"]?length\b|\bmax_tokens\b|\bmax_output_tokens\b|output\s+(?:was\s+)?truncat(?:ed|ion)|length\s+limit|输出被截断)/iu;
const OUTPUT_LENGTH_REASON_KEYS = ['finishReason', 'finish_reason', 'stop_reason', 'incompleteReason'] as const;
const MAX_CAUSE_DEPTH = 4;

const DEFAULT_RATE_LIMIT_BACKOFF_MS = 2_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 60_000;
const RATE_LIMIT_RECOVERY_WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 32;

/** 识别模型输出达到长度上限（finish_reason=length / max_tokens / max_output_tokens / 截断提示）导致的异常，沿 cause 链有界检查。 */
export function isOutputLengthLimitError(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== null && current !== undefined; depth += 1) {
        if (typeof current === 'string') return OUTPUT_LENGTH_MESSAGE_RE.test(current);
        if (typeof current !== 'object') return false;
        const record = current as Record<string, unknown>;
        if (record.outputLengthExceeded === true) return true;
        for (const key of OUTPUT_LENGTH_REASON_KEYS) {
            const value = record[key];
            if (typeof value === 'string' && OUTPUT_LENGTH_REASONS.has(value.trim().toLowerCase())) return true;
        }
        if (typeof record.code === 'string' && OUTPUT_LENGTH_CODES.has(record.code.trim().toUpperCase())) return true;
        if (typeof record.message === 'string' && OUTPUT_LENGTH_MESSAGE_RE.test(record.message)) return true;
        current = record.cause;
    }
    return false;
}

/** 按权重（字符数）把批次二分为两个连续子批；不足两项时第二半为空，调用方不会拆分原子任务内部的槽位。 */
export function splitBatchForOutputLimit<T>(
    items: readonly T[],
    getWeight: (item: T) => number,
): [T[], T[]] {
    if (items.length < 2) return [[...items], []];
    const weights = new Array<number>(items.length);
    let total = 0;
    for (let index = 0; index < items.length; index += 1) {
        const weight = Math.max(1, getWeight(items[index]!));
        weights[index] = weight;
        total += weight;
    }
    const half = total / 2;
    let prefix = 0;
    let cut = 1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 1; index < items.length; index += 1) {
        prefix += weights[index - 1]!;
        const distance = Math.abs(half - prefix);
        if (distance < bestDistance) {
            bestDistance = distance;
            cut = index;
        }
    }
    return [items.slice(0, cut), items.slice(cut)];
}

export interface BackpressureHoldInput {
    /** 下游预计还需多久才能启动下一条请求；0 表示立即可发，Infinity 表示并发或恢复探测占满。 */
    readonly etaMs: number;
    /** 当前待发批次中最早任务已等待的毫秒数。 */
    readonly ageMs: number;
    readonly batchDelayMs: number;
    readonly maxBackpressureDelayMs: number;
    readonly maxHoldMs: number;
}

export interface BackpressureHoldDecision {
    readonly hold: boolean;
    readonly waitMs: number;
}

/**
 * 决定未满批次是否继续保持：背压期间推迟冲刷以吸收新段落，但单次推迟不超过 maxBackpressureDelayMs，
 * 总保持不超过 maxHoldMs；下游空闲时仍按 batchDelayMs 常规冲刷，不增加延迟。
 */
export function resolveBackpressureHold(input: BackpressureHoldInput): BackpressureHoldDecision {
    const etaMs = Number.isNaN(input.etaMs) || input.etaMs <= 0 ? 0 : input.etaMs;
    const remainingDelayMs = Math.max(0, input.batchDelayMs - input.ageMs);
    const remainingHoldMs = Math.max(0, input.maxHoldMs - input.ageMs);
    if (remainingDelayMs === 0 && (etaMs === 0 || remainingHoldMs === 0)) return {hold: false, waitMs: 0};
    const backpressureMs = etaMs > 0 ? Math.min(etaMs, input.maxBackpressureDelayMs, remainingHoldMs) : 0;
    return {hold: true, waitMs: Math.max(1, remainingDelayMs, backpressureMs)};
}

/** 429 或携带 Retry-After 的 503 视为限流提示；其他错误不影响背压。 */
export function isRateLimitSignal(error: unknown): boolean {
    if (error === null || typeof error !== 'object') return false;
    const candidate = error as {kind?: unknown; statusCode?: unknown; retryAfterMs?: unknown};
    if (candidate.kind === 'rate-limit' || candidate.statusCode === 429) return true;
    return candidate.statusCode === 503 && typeof candidate.retryAfterMs === 'number'
        && Number.isFinite(candidate.retryAfterMs) && candidate.retryAfterMs > 0;
}

export interface DispatchBackpressureTracker {
    observeFailure(key: string, error: unknown): void;
    observeSuccess(key: string): void;
    /** 返回该 key 的限流冷却剩余毫秒数；无冷却时为 0。 */
    getNextDispatchEtaMs(key: string): number;
}

interface BackpressureEntry {
    until: number;
    failures: number;
}

/**
 * 内容脚本无法同步读取后台 scheduler，因此用响应错误中的限流提示（retryAfterMs / 429）镜像其冷却：
 * 首次限流等待 2 秒，重复限流指数退避至 60 秒；成功响应立即清除。条目有界，超限时淘汰最久未更新的 key。
 */
export function createDispatchBackpressureTracker(now: () => number = () => Date.now()): DispatchBackpressureTracker {
    const entries = new Map<string, BackpressureEntry>();
    return {
        observeFailure(key, error) {
            if (!isRateLimitSignal(error)) return;
            const current = now();
            const previous = entries.get(key);
            const failures = (previous?.failures ?? 0) + (previous && current < previous.until ? 0 : 1);
            const retryAfterMs = (error as {retryAfterMs?: unknown}).retryAfterMs;
            const delayMs = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
                ? retryAfterMs
                : Math.min(MAX_RATE_LIMIT_BACKOFF_MS, DEFAULT_RATE_LIMIT_BACKOFF_MS * 2 ** Math.min(5, failures - 1));
            const until = Math.max(previous?.until ?? 0, current + delayMs);
            entries.delete(key);
            entries.set(key, {until, failures});
            if (entries.size > MAX_TRACKED_KEYS) entries.delete(entries.keys().next().value!);
        },
        observeSuccess(key) {
            entries.delete(key);
        },
        getNextDispatchEtaMs(key) {
            const entry = entries.get(key);
            if (!entry) return 0;
            const current = now();
            const remaining = entry.until - current;
            if (remaining > 0) return remaining;
            if (current - entry.until > RATE_LIMIT_RECOVERY_WINDOW_MS) entries.delete(key);
            return 0;
        },
    };
}
