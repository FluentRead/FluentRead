/**
 * @file src/services/translation/requestScheduler.ts
 *
 * 文件职责：统一执行翻译任务的并发和请求启动速率限制，支持取消、截止时间、服务/模型 bucket 与真实 HTTP attempt；通过按 bucket 分区的 FIFO 队列与截止时间最小堆避免每次完成/取消重扫全队。
 * 主要内容：保留 global/服务/模型动态 bucket、FIFO、取消、deadline 与真实 transport lease；结构化 `\0` bucket 键与配置引用备忘消除 JSON 编解码；同一可信额度范围共享冷却，恢复时先放行一个真实请求，持续限流则延长退避。
 * 模块边界：本模块只管理调度时序，不选择服务、不实现重试、不读取或写入配置；配置由调用方通过 getConfig 提供。
 */

import {
    normalizeMaxConcurrentTranslations,
    normalizeTranslationRequestsPerMinute,
    normalizeTranslationRequestsPerSecond,
} from '@/src/core/config/scheduling';
import {normalizeTranslationRequestLimits} from '@/src/core/config/requestLimits';
import {readRetryAfterMs} from '@/src/platform/http/errors';
import {createTranslationAbortError as createAbortError} from './errors';

export interface TranslationRequestLimits {
    maxConcurrentTranslations?: unknown;
    translationRequestsPerSecond?: unknown;
    translationRequestsPerMinute?: unknown;
}

export interface TranslationRequestLimitSetting {
    enabled?: unknown;
    limits?: TranslationRequestLimits;
}

export interface TranslationRequestSchedulerConfig extends TranslationRequestLimits {
    serviceRequestLimits?: Record<string, TranslationRequestLimitSetting>;
    modelRequestLimits?: Record<string, Record<string, TranslationRequestLimitSetting>>;
}

export interface TranslationRequestIdentity {
    readonly service?: string;
    readonly model?: string;
    /** 后台由冻结端点、模型、凭据及普通/私密上下文计算；不接受 runtime payload。 */
    readonly quotaScope?: string;
}

export interface TranslationRequestLease {
    holdUntil(settlement: PromiseLike<unknown>): void;
}

export interface TranslationRequestSchedulerTaskOptions {
    signal?: AbortSignal;
    deadlineAt?: number;
    identity?: TranslationRequestIdentity;
    /** 调度优先级：interactive 优先于 batch，连续派发 4 个交互任务后为 batch 预留一个防饿死槽位。 */
    priority?: 'interactive' | 'batch';
    /** 外层调用的速率开关；broker SDK 由真实 scheduleAttempt 计速率。 */
    countRate?: boolean;
    /** SDK 逻辑等待不占槽；缺省保持旧并发语义。 */
    countConcurrency?: boolean;
}

export interface TranslationRequestAttemptOptions {
    /** broker SDK 的真实传输持槽；直调缺省沿用已持有外层槽的旧语义。 */
    countConcurrency?: boolean;
    signal?: AbortSignal;
    deadlineAt?: number;
    identity?: TranslationRequestIdentity;
    priority?: 'interactive' | 'batch';
}

export interface TranslationRequestDispatchGate {
    /** 估算下一条同身份请求可立即派发的等待毫秒数；0 表示立即可发，Infinity 表示并发或恢复探测占满。 */
    getNextDispatchEtaMs(identity?: TranslationRequestIdentity | string): number;
}

export interface TranslationRequestScheduler {
    schedule<T>(task: (lease: TranslationRequestLease) => Promise<T>, options?: TranslationRequestSchedulerTaskOptions): Promise<T>;
    /** 真实 HTTP attempt 可取得并发和速率；缺省仍复用直调的外层并发 lease。 */
    scheduleAttempt<T>(task: (lease: TranslationRequestLease) => Promise<T>, options?: TranslationRequestAttemptOptions): Promise<T>;
    /** 收到响应后反馈；服务等待超出本次预算时返回可直接展示的诊断。 */
    observeResponse(identity: TranslationRequestIdentity | undefined, response: Pick<Response, 'status' | 'headers'>,
        lease?: TranslationRequestLease, deadlineAt?: number): TranslationRequestCooldownError | undefined | void;
}

export interface ManagedTranslationRequestScheduler extends TranslationRequestScheduler, TranslationRequestDispatchGate {}

export class TranslationRequestSchedulerDeadlineError extends Error {
    readonly code = 'TRANSLATION_SCHEDULER_DEADLINE_EXCEEDED';
    constructor(message = '翻译请求超时') {
        super(message);
        this.name = 'TranslationRequestSchedulerDeadlineError';
    }
}

export class TranslationRequestCooldownError extends Error {
    readonly kind: 'rate-limit' | 'provider';
    readonly retryable = false;

    constructor(readonly statusCode: number, readonly retryAfterMs: number) {
        super(statusCode === 429 ? '当前翻译服务的请求频率或配额已达上限（HTTP 429），请稍后重试。'
            : `当前翻译服务暂时不可用（HTTP ${statusCode}），请稍后重试。`);
        this.name = 'TranslationRequestCooldownError';
        this.kind = statusCode === 429 ? 'rate-limit' : 'provider';
    }
}

interface Cooldown {
    until: number;
    failures: number;
    status: number;
    probe?: PendingRequest<unknown>;
}

const COOLDOWN_RECOVERY_WINDOW_MS = 60_000;
const MAX_CONSECUTIVE_INTERACTIVE = 4;

interface BucketLimit {
    concurrency: number;
    perSecond: number;
    perMinute: number;
}

interface BucketMeta {
    readonly kind: 'global' | 'service' | 'model';
    readonly service?: string;
    readonly model?: string;
}

interface BucketState {
    active: number;
    starts: number[];
    startsHead: number;
}

interface BucketDeque {
    readonly key: string;
    items: Array<PendingRequest<unknown> | undefined>;
    head: number;
}

interface PendingRequest<T> {
    readonly task: (lease: TranslationRequestLease) => Promise<T>;
    readonly signal?: AbortSignal;
    readonly deadlineAt?: number;
    readonly identity?: TranslationRequestIdentity;
    readonly scope: string;
    readonly attemptOnly: boolean;
    readonly priority: 'interactive' | 'batch';
    readonly countRate: boolean;
    readonly countConcurrency: boolean;
    readonly laneFlag: number;
    readonly order: number;
    readonly resolve: (value: T | PromiseLike<T>) => void;
    readonly reject: (reason?: unknown) => void;
    settled: boolean;
    inQueue: boolean;
    deque?: BucketDeque;
    dequeSlot?: number;
    primaryKey?: string;
    activeKeys?: readonly string[];
    removeAbortListener?: () => void;
    lease?: TranslationRequestLease;
    recoveryFailed?: boolean;
}

export interface TranslationRequestSchedulerDependencies {
    now?: () => number;
    random?: () => number;
}

function finiteNow(now: () => number): number {
    const value = now();
    return Number.isFinite(value) ? value : Date.now();
}

function clean(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/** 仅存储带 deadlineAt 的等待项，支持 O(log H) 入堆、O(1) 偷看最早期限与惰性跳过已取消/已启动条目。 */
class DeadlineMinHeap {
    private readonly heap: PendingRequest<unknown>[] = [];

    push(entry: PendingRequest<unknown>): void {
        const heap = this.heap;
        let idx = heap.length;
        heap.push(entry);
        const deadline = entry.deadlineAt!;
        while (idx > 0) {
            const parentIdx = (idx - 1) >> 1;
            const parent = heap[parentIdx]!;
            if (parent.deadlineAt! <= deadline) break;
            heap[idx] = parent;
            idx = parentIdx;
        }
        heap[idx] = entry;
    }

    peekLive(): PendingRequest<unknown> | undefined {
        const heap = this.heap;
        while (heap.length > 0) {
            const top = heap[0]!;
            if (!top.settled && top.inQueue) return top;
            this.popRaw();
        }
        return undefined;
    }

    popRaw(): PendingRequest<unknown> {
        const heap = this.heap;
        const len = heap.length;
        const top = heap[0]!;
        const last = heap.pop()!;
        if (len > 1) {
            const lastDeadline = last.deadlineAt!;
            let idx = 0;
            const half = (len - 1) >> 1;
            while (idx < half) {
                let childIdx = (idx << 1) + 1;
                let child = heap[childIdx]!;
                const rightIdx = childIdx + 1;
                if (rightIdx < len - 1 && heap[rightIdx]!.deadlineAt! < child.deadlineAt!) {
                    childIdx = rightIdx;
                    child = heap[rightIdx]!;
                }
                if (lastDeadline <= child.deadlineAt!) break;
                heap[idx] = child;
                idx = childIdx;
            }
            heap[idx] = last;
        }
        return top;
    }
}

export function createTranslationRequestScheduler(
    getConfig: () => TranslationRequestSchedulerConfig,
    dependencies: TranslationRequestSchedulerDependencies = {},
): ManagedTranslationRequestScheduler {
    const now = dependencies.now ?? (() => Date.now());
    const random = dependencies.random ?? Math.random;
    const buckets = new Map<string, BucketState>();
    const bucketMeta = new Map<string, BucketMeta>([['global', {kind: 'global'}]]);
    const cooldowns = new Map<string, Cooldown>();
    const activeRequests = new Set<PendingRequest<unknown>>();
    const deques = new Map<string, BucketDeque>();
    const interactiveStreak = new Map<string, number>();
    const unbucketed: PendingRequest<unknown>[] = [];
    const deadlineHeap = new DeadlineMinHeap();
    /** 仅登记同时携带 quotaScope 与 deadlineAt 的等待项，避免冷却检查扫描普通条目。 */
    const scopedDeadlines = new Map<string, Set<PendingRequest<unknown>>>();
    let nextOrder = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let draining = false;
    let drainRequested = false;
    let lastNow: number | undefined;
    let lastSignature: string | undefined;
    let lastFrozenConfig: TranslationRequestSchedulerConfig | undefined;
    let lastFrozenSignature = '';

    const GLOBAL_KEYS: readonly string[] = ['global'];
    const EMPTY_STARTS: readonly number[] = [];
    let keyMemo = new Map<string, readonly string[]>();
    let limitMemo = new Map<string, BucketLimit>();

    function readNow(): number {
        const current = finiteNow(now);
        if (lastNow !== undefined && current < lastNow) {
            for (const state of buckets.values()) {
                state.starts.length = 0;
                state.startsHead = 0;
            }
            cooldowns.clear();
        }
        for (const [scope, cooldown] of cooldowns) {
            if (!cooldown.probe && cooldown.until + COOLDOWN_RECOVERY_WINDOW_MS <= current) cooldowns.delete(scope);
        }
        lastNow = current;
        return current;
    }

    function currentConfig(): TranslationRequestSchedulerConfig {
        try {
            return getConfig() || {};
        } catch {
            return {};
        }
    }

    /** 冻结配置直接按引用 O(1) 复用签名；可变配置仅扫描调度字段并生成无 JSON 分配的紧凑签名。 */
    function configSignature(config: TranslationRequestSchedulerConfig): string {
        if (config === lastFrozenConfig) return lastFrozenSignature;
        const globalConcurrency = normalizeMaxConcurrentTranslations(config.maxConcurrentTranslations);
        const globalRps = normalizeTranslationRequestsPerSecond(config.translationRequestsPerSecond);
        const globalRpm = normalizeTranslationRequestsPerMinute(config.translationRequestsPerMinute);
        const serviceLimits = config.serviceRequestLimits;
        const modelLimits = config.modelRequestLimits;
        let hasCustom = false;
        if (serviceLimits) {
            for (const key in serviceLimits) {
                if (serviceLimits[key]?.enabled === true) { hasCustom = true; break; }
            }
        }
        if (!hasCustom && modelLimits) {
            outer: for (const service in modelLimits) {
                const models = modelLimits[service];
                if (!models) continue;
                for (const model in models) {
                    if (models[model]?.enabled === true) { hasCustom = true; break outer; }
                }
            }
        }
        let signature: string;
        if (!hasCustom) {
            signature = `${globalConcurrency}|${globalRps}|${globalRpm}`;
        } else {
            const parts: string[] = [`${globalConcurrency}|${globalRps}|${globalRpm}`];
            if (serviceLimits) {
                for (const service in serviceLimits) {
                    const setting = serviceLimits[service];
                    if (setting?.enabled !== true) continue;
                    const l = normalizeTranslationRequestLimits(setting.limits);
                    parts.push(`s\u0000${service.length}:${service}\u0000${l.maxConcurrentTranslations}|${l.translationRequestsPerSecond}|${l.translationRequestsPerMinute}`);
                }
            }
            if (modelLimits) {
                for (const service in modelLimits) {
                    const models = modelLimits[service];
                    if (!models) continue;
                    for (const model in models) {
                        const setting = models[model];
                        if (setting?.enabled !== true) continue;
                        const l = normalizeTranslationRequestLimits(setting.limits);
                        parts.push(`m\u0000${service.length}:${service}\u0000${model.length}:${model}\u0000${l.maxConcurrentTranslations}|${l.translationRequestsPerSecond}|${l.translationRequestsPerMinute}`);
                    }
                }
            }
            signature = parts.join('\u0001');
        }
        if (Object.isFrozen(config)) {
            lastFrozenConfig = config;
            lastFrozenSignature = signature;
        }
        return signature;
    }

    function serviceBucketKey(service: string): string {
        const key = `s\u0000${service}`;
        if (!bucketMeta.has(key)) bucketMeta.set(key, {kind: 'service', service});
        return key;
    }

    function modelBucketKey(service: string, model: string): string {
        const key = `m\u0000${service.length}:${service}\u0000${model}`;
        if (!bucketMeta.has(key)) bucketMeta.set(key, {kind: 'model', service, model});
        return key;
    }

    function keysFor(identity: TranslationRequestIdentity | undefined, config: TranslationRequestSchedulerConfig): readonly string[] {
        const service = clean(identity?.service);
        if (!service) return GLOBAL_KEYS;
        const model = clean(identity?.model);
        const memoKey = `${service.length}:${service}\u0000${model}`;
        const cached = keyMemo.get(memoKey);
        if (cached) return cached;
        const serviceSetting = config.serviceRequestLimits?.[service];
        const modelSetting = model ? config.modelRequestLimits?.[service]?.[model] : undefined;
        let result: readonly string[];
        if (modelSetting?.enabled === true) {
            const keys = [modelBucketKey(service, model)];
            if (serviceSetting?.enabled === true) keys.push(serviceBucketKey(service));
            result = keys;
        } else {
            result = serviceSetting?.enabled === true ? [serviceBucketKey(service)] : GLOBAL_KEYS;
        }
        keyMemo.set(memoKey, result);
        return result;
    }

    function stateFor(key: string): BucketState {
        let state = buckets.get(key);
        if (!state) {
            state = {active: 0, starts: [], startsHead: 0};
            buckets.set(key, state);
        }
        return state;
    }

    function prune(state: BucketState, current: number): void {
        const cutoff = current - 60_000;
        const starts = state.starts;
        let head = state.startsHead;
        while (head < starts.length && starts[head]! <= cutoff) head += 1;
        if (head >= starts.length) {
            starts.length = 0;
            state.startsHead = 0;
        } else if (head >= 64 && head * 2 >= starts.length) {
            state.starts = starts.slice(head);
            state.startsHead = 0;
        } else {
            state.startsHead = head;
        }
    }

    function refreshActiveBuckets(config: TranslationRequestSchedulerConfig, current: number): void {
        // 用户可在请求仍运行时切换沿用/自定义。按稳定身份重新投影全部在途任务并清理失效 bucket。
        const emptyKeys: string[] = [];
        for (const [key, state] of buckets) {
            state.active = 0;
            prune(state, current);
            if (state.starts.length === 0) emptyKeys.push(key);
        }
        for (const entry of activeRequests) {
            const keys = keysFor(entry.identity, config);
            entry.activeKeys = keys;
            for (const key of keys) stateFor(key).active += 1;
        }
        for (const key of emptyKeys) {
            if (buckets.get(key)?.active === 0) buckets.delete(key);
        }
    }

    function limitFor(key: string, config: TranslationRequestSchedulerConfig): BucketLimit {
        const cached = limitMemo.get(key);
        if (cached) return cached;
        let limit: BucketLimit;
        if (key === 'global') {
            limit = {
                concurrency: normalizeMaxConcurrentTranslations(config.maxConcurrentTranslations),
                perSecond: normalizeTranslationRequestsPerSecond(config.translationRequestsPerSecond),
                perMinute: normalizeTranslationRequestsPerMinute(config.translationRequestsPerMinute),
            };
        } else {
            const meta = bucketMeta.get(key)!;
            const setting = meta.kind === 'service'
                ? config.serviceRequestLimits?.[meta.service!]
                : config.modelRequestLimits?.[meta.service!]?.[meta.model!];
            const limits = normalizeTranslationRequestLimits(setting?.limits);
            limit = {
                concurrency: limits.maxConcurrentTranslations,
                perSecond: limits.translationRequestsPerSecond,
                perMinute: limits.translationRequestsPerMinute,
            };
        }
        limitMemo.set(key, limit);
        return limit;
    }

    function waitFor(key: string, current: number, config: TranslationRequestSchedulerConfig, concurrency: boolean, countRate: boolean): number {
        const state = stateFor(key);
        const limits = limitFor(key, config);
        prune(state, current);
        if (concurrency && state.active >= limits.concurrency) return Number.POSITIVE_INFINITY;
        if (!countRate) return 0;
        const count = state.starts.length - state.startsHead;
        let wait = 0;
        if (limits.perSecond > 0 && count >= limits.perSecond) {
            wait = Math.max(wait, state.starts[state.starts.length - limits.perSecond]! + 1_000 - current);
        }
        if (limits.perMinute > 0 && count >= limits.perMinute) {
            wait = Math.max(wait, state.starts[state.starts.length - limits.perMinute]! + 60_000 - current);
        }
        return wait;
    }

    function dequeKeyFor(entry: PendingRequest<unknown>, keys: readonly string[]): string {
        const primary = keys.length === 1 ? keys[0]! : `${keys[0]!}\u0002${keys[1]!}`;
        return `${primary}\u0001${entry.scope}\u0001${entry.laneFlag}`;
    }

    function pushToDeque(entry: PendingRequest<unknown>, key: string, primaryKey: string): void {
        let deque = deques.get(key);
        if (!deque) {
            deque = {key, items: [], head: 0};
            deques.set(key, deque);
        }
        entry.deque = deque;
        entry.dequeSlot = deque.items.length;
        entry.primaryKey = primaryKey;
        entry.inQueue = true;
        deque.items.push(entry);
    }

    function compactDeque(deque: BucketDeque): PendingRequest<unknown> | undefined {
        const items = deque.items;
        let h = deque.head;
        while (h < items.length) {
            const item = items[h];
            if (item && !item.settled && item.inQueue) break;
            h += 1;
        }
        if (h >= items.length) {
            deque.items.length = 0;
            deque.head = 0;
            deques.delete(deque.key);
            return undefined;
        }
        if (h >= 256 && h * 2 >= items.length) {
            const next = items.slice(h);
            deque.items = next;
            deque.head = 0;
            for (let i = 0; i < next.length; i += 1) {
                const entry = next[i];
                if (entry) entry.dequeSlot = i;
            }
            return next[0];
        }
        deque.head = h;
        return items[h];
    }

    function detach(entry: PendingRequest<unknown>): void {
        if (!entry.inQueue) return;
        entry.inQueue = false;
        const deque = entry.deque;
        if (deque && entry.dequeSlot !== undefined) {
            deque.items[entry.dequeSlot] = undefined;
        }
        entry.deque = undefined;
        entry.dequeSlot = undefined;
        entry.primaryKey = undefined;
        if (entry.scope && entry.deadlineAt !== undefined) {
            const set = scopedDeadlines.get(entry.scope)!;
            set.delete(entry);
            if (set.size === 0) scopedDeadlines.delete(entry.scope);
        }
    }

    function rebucketAllPending(config: TranslationRequestSchedulerConfig): void {
        const live: PendingRequest<unknown>[] = [];
        for (const deque of deques.values()) {
            const items = deque.items;
            for (let i = deque.head; i < items.length; i += 1) {
                const entry = items[i];
                if (entry && !entry.settled && entry.inQueue) live.push(entry);
            }
        }
        deques.clear();
        if (live.length === 0) return;
        live.sort((a, b) => a.order - b.order);
        for (const entry of live) {
            const keys = keysFor(entry.identity, config);
            pushToDeque(entry, dequeKeyFor(entry, keys), keys[0]!);
        }
    }

    function rejectPending(entry: PendingRequest<unknown>, error: unknown): void {
        entry.settled = true;
        entry.removeAbortListener?.();
        entry.reject(error);
    }

    function rejectExpiredDeadlines(current: number): void {
        for (;;) {
            const top = deadlineHeap.peekLive();
            if (!top || top.deadlineAt! > current) break;
            deadlineHeap.popRaw();
            detach(top);
            rejectPending(top, new TranslationRequestSchedulerDeadlineError());
        }
    }

    function rejectCooldownExceededDeadlines(current: number): void {
        if (cooldowns.size === 0 || scopedDeadlines.size === 0) return;
        for (const [scope, cooldown] of cooldowns) {
            const remaining = cooldown.until - current;
            if (remaining <= 0) continue;
            const set = scopedDeadlines.get(scope);
            if (!set) continue;
            for (const entry of [...set]) {
                if (entry.deadlineAt! <= cooldown.until) {
                    detach(entry);
                    rejectPending(entry, new TranslationRequestCooldownError(cooldown.status, remaining));
                }
            }
        }
    }

    function arm(delay: number): void {
        timer = setTimeout(() => {
            timer = undefined;
            drain();
        }, Math.max(1, Math.ceil(delay)));
    }

    function createLease() {
        const waits: Promise<void>[] = [];
        let open = true;
        return {
            lease: {
                holdUntil: (settlement: PromiseLike<unknown>) => {
                    if (!open) throw new Error('翻译请求已结束，无法继续占用调度槽');
                    waits.push(Promise.resolve(settlement).then(() => undefined, () => undefined));
                },
            },
            waits,
            close: () => { open = false; },
        };
    }

    async function execute(entry: PendingRequest<unknown>, scope: string): Promise<void> {
        const leaseState = createLease();
        if (scope) entry.lease = leaseState.lease;
        let completed = false;
        try {
            const result = await entry.task(leaseState.lease);
            completed = true;
            if (!entry.settled) {
                entry.settled = true;
                entry.removeAbortListener?.();
                entry.resolve(result);
            }
        } catch (error) {
            if (!entry.settled) {
                entry.settled = true;
                entry.removeAbortListener?.();
                entry.reject(error);
            }
        } finally {
            // 调用方可以先收到取消/超时；真实传输结束后才归还并发槽。
            leaseState.close();
            await Promise.all(leaseState.waits);
            if (activeRequests.delete(entry) && entry.activeKeys) {
                const current = readNow();
                for (const key of entry.activeKeys) {
                    const state = buckets.get(key)!;
                    state.active -= 1;
                    prune(state, current);
                    if (state.active === 0 && state.starts.length === 0) buckets.delete(key);
                }
            }
            entry.activeKeys = undefined;
            // 只有恢复请求能解除自己的冷却。旧请求迟到或收到新一轮限流时，状态归属不同。
            const cooldown = cooldowns.get(scope);
            if (cooldown?.probe === entry) {
                if (completed && !entry.recoveryFailed && !entry.signal?.aborted) cooldowns.delete(scope);
                else cooldown.probe = undefined;
            }
            entry.lease = undefined;
            drain();
        }
    }

    function insertCandidate(candidates: PendingRequest<unknown>[], entry: PendingRequest<unknown>): void {
        // 按 order 降序插入，保持同优先级严格 FIFO；活跃 deque 数通常为 1~5。
        let i = candidates.length;
        candidates.push(entry);
        const order = entry.order;
        while (i > 0 && candidates[i - 1]!.order < order) {
            candidates[i] = candidates[i - 1]!;
            i -= 1;
        }
        candidates[i] = entry;
    }

    function takeNextCandidate(
        candidates: PendingRequest<unknown>[],
        streaks: ReadonlyMap<string, number>,
    ): PendingRequest<unknown> {
        // insertCandidate 维持 order 降序，末尾即最早入队候选；仅同 bucket 优先级胜出时覆盖。
        let bestIndex = candidates.length - 1;
        for (let i = candidates.length - 2; i >= 0; i -= 1) {
            const candidate = candidates[i]!;
            const best = candidates[bestIndex]!;
            if (candidate.priority === best.priority) continue;
            const batchItem = candidate.priority === 'batch' ? candidate : best;
            const interactiveItem = candidate.priority === 'interactive' ? candidate : best;
            if (batchItem.primaryKey !== interactiveItem.primaryKey) continue;
            const winner = (streaks.get(interactiveItem.primaryKey!) ?? 0) >= MAX_CONSECUTIVE_INTERACTIVE
                ? batchItem
                : interactiveItem;
            if (winner === candidate) bestIndex = i;
        }
        return candidates.splice(bestIndex, 1)[0]!;
    }

    function syncConfig(config: TranslationRequestSchedulerConfig, current: number): void {
        const signature = configSignature(config);
        if (signature !== lastSignature) {
            keyMemo = new Map();
            limitMemo = new Map();
            refreshActiveBuckets(config, current);
            rebucketAllPending(config);
            lastSignature = signature;
        }
    }

    function countQueuedRateAhead(targetKey: string, config: TranslationRequestSchedulerConfig): number {
        let queued = 0;
        for (const deque of deques.values()) {
            for (let i = deque.head; i < deque.items.length; i += 1) {
                // 已取消或已启动的条目槽位为 undefined；仅统计仍占用该 bucket 速率窗口的等待项。
                const item = deque.items[i];
                if (item && item.countRate && keysFor(item.identity, config).includes(targetKey)) queued += 1;
            }
        }
        return queued;
    }

    function windowWaitMs(
        starts: readonly number[],
        startsHead: number,
        current: number,
        windowMs: number,
        limit: number,
        queuedAhead: number,
    ): number {
        if (limit <= 0) return 0;
        const cutoff = current - windowMs;
        let firstInWindow = startsHead;
        while (firstInWindow < starts.length && starts[firstInWindow]! <= cutoff) firstInWindow += 1;
        const inWindowCount = starts.length - firstInWindow;
        const overflow = inWindowCount + queuedAhead - limit;
        if (overflow < 0) return 0;
        if (overflow < inWindowCount) {
            return Math.max(0, starts[firstInWindow + overflow]! + windowMs - current);
        }
        const extraWindows = Math.floor((overflow - inWindowCount) / limit) + 1;
        const baseWait = inWindowCount > 0
            ? Math.max(0, starts[firstInWindow]! + windowMs - current)
            : 0;
        return baseWait + extraWindows * windowMs;
    }

    function drain(): void {
        if (draining) {
            drainRequested = true;
            return;
        }
        draining = true;
        try {
            do {
                drainRequested = false;
                const config = currentConfig();
                const current = readNow();
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                syncConfig(config, current);
                if (unbucketed.length > 0) {
                    const incoming = unbucketed.splice(0);
                    for (const entry of incoming) {
                        if (entry.settled || !entry.inQueue) continue;
                        const keys = keysFor(entry.identity, config);
                        pushToDeque(entry, dequeKeyFor(entry, keys), keys[0]!);
                    }
                }
                rejectExpiredDeadlines(current);
                rejectCooldownExceededDeadlines(current);

                let earliest = Number.POSITIVE_INFINITY;
                const waitingKeys = new Set<string>();
                const waitingAttemptKeys = new Set<string>();

                // 每个 (keys, scope, lane) 分区仅需考察队首：同分区后续项共享完全相同的约束与 FIFO 阻塞。
                const candidates: PendingRequest<unknown>[] = [];
                for (const deque of [...deques.values()]) {
                    const headEntry = compactDeque(deque);
                    if (headEntry) insertCandidate(candidates, headEntry);
                }

                while (candidates.length > 0) {
                    const entry = takeNextCandidate(candidates, interactiveStreak);
                    if (entry.settled || !entry.inQueue) continue;
                    const deque = entry.deque!;
                    const primaryKey = entry.primaryKey!;
                    const scope = entry.scope;
                    const cooldown = cooldowns.get(scope);
                    if (cooldown) {
                        const remaining = cooldown.until - current;
                        if (remaining > 0 || cooldown.probe) {
                            if (remaining > 0 && remaining < earliest) earliest = remaining;
                            // 暂停的线路不参与 FIFO 阻塞，健康线路可继续请求。
                            continue;
                        }
                    }
                    const keys = keysFor(entry.identity, config);
                    const blocking = entry.attemptOnly && !entry.countConcurrency ? waitingAttemptKeys : waitingKeys;
                    const blockedByEarlier = (entry.countConcurrency || entry.countRate)
                        && keys.some((key) => blocking.has(key));
                    let wait = 0;
                    for (const key of keys) {
                        wait = Math.max(wait, waitFor(key, current, config, entry.countConcurrency, entry.countRate));
                    }
                    if (wait > 0 || blockedByEarlier) {
                        if (!blockedByEarlier && wait > 0 && wait < earliest) earliest = wait;
                        for (const key of keys) {
                            waitingKeys.add(key);
                            if (entry.attemptOnly && !entry.countConcurrency) waitingAttemptKeys.add(key);
                        }
                        continue;
                    }
                    const batchWaiting = entry.priority === 'interactive' && candidates.some(
                        candidate => !candidate.settled && candidate.inQueue
                            && candidate.priority === 'batch' && candidate.primaryKey === primaryKey,
                    );
                    detach(entry);
                    if (batchWaiting) {
                        interactiveStreak.set(primaryKey, (interactiveStreak.get(primaryKey) ?? 0) + 1);
                    } else {
                        interactiveStreak.delete(primaryKey);
                    }
                    if (cooldown && entry.countRate) cooldown.probe = entry;
                    if (entry.countConcurrency) {
                        entry.activeKeys = keys;
                        activeRequests.add(entry);
                    }
                    for (const key of keys) {
                        const state = stateFor(key);
                        if (entry.countConcurrency) state.active += 1;
                        if (entry.countRate) state.starts.push(current);
                    }
                    void execute(entry, scope);
                    const nextHead = compactDeque(deque);
                    if (nextHead) insertCandidate(candidates, nextHead);
                }

                const soonestDeadline = deadlineHeap.peekLive();
                const deadlineWait = soonestDeadline === undefined
                    ? Number.POSITIVE_INFINITY
                    : Math.max(0, soonestDeadline.deadlineAt! - current);
                const nextWait = Math.min(earliest, deadlineWait);
                if (nextWait < Number.POSITIVE_INFINITY) arm(nextWait);
            } while (drainRequested);
        } finally {
            draining = false;
        }
    }

    function enqueue<T>(entry: PendingRequest<T>): Promise<T> {
        if (entry.signal?.aborted) return Promise.reject(createAbortError());
        return new Promise<T>((resolve, reject) => {
            (entry as {resolve: typeof resolve; reject: typeof reject}).resolve = resolve;
            (entry as {resolve: typeof resolve; reject: typeof reject}).reject = reject;
            const rawEntry = entry as PendingRequest<unknown>;
            if (entry.signal) {
                const onAbort = () => {
                    entry.settled = true;
                    const deque = rawEntry.deque;
                    detach(rawEntry);
                    if (deque) compactDeque(deque);
                    entry.reject(createAbortError());
                    drain();
                };
                entry.signal.addEventListener('abort', onAbort, {once: true});
                entry.removeAbortListener = () => entry.signal?.removeEventListener('abort', onAbort);
            }
            rawEntry.inQueue = true;
            unbucketed.push(rawEntry);
            if (rawEntry.deadlineAt !== undefined) {
                deadlineHeap.push(rawEntry);
                if (rawEntry.scope) {
                    let set = scopedDeadlines.get(rawEntry.scope);
                    if (!set) {
                        set = new Set();
                        scopedDeadlines.set(rawEntry.scope, set);
                    }
                    set.add(rawEntry);
                }
            }
            drain();
        });
    }

    function makeLaneFlag(attemptOnly: boolean, isInteractive: boolean, countConcurrency: boolean, countRate: boolean): number {
        return (attemptOnly ? 8 : 0) | (isInteractive ? 4 : 0) | (countConcurrency ? 2 : 0) | (countRate ? 1 : 0);
    }

    return {
        getNextDispatchEtaMs: (identity?: TranslationRequestIdentity | string): number => {
            const resolvedIdentity = typeof identity === 'string' ? {service: identity} : identity;
            const config = currentConfig();
            const current = readNow();
            syncConfig(config, current);
            let eta = 0;
            const scope = clean(resolvedIdentity?.quotaScope);
            if (scope) {
                const cooldown = cooldowns.get(scope);
                if (cooldown) {
                    if (cooldown.probe) return Number.POSITIVE_INFINITY;
                    if (cooldown.until > current) eta = Math.max(eta, cooldown.until - current);
                }
            }
            const keys = keysFor(resolvedIdentity, config);
            for (const key of keys) {
                const limits = limitFor(key, config);
                const state = buckets.get(key);
                if (state) {
                    prune(state, current);
                    if (state.active >= limits.concurrency) return Number.POSITIVE_INFINITY;
                }
                if (limits.perSecond > 0 || limits.perMinute > 0) {
                    const starts = state?.starts ?? EMPTY_STARTS;
                    const startsHead = state?.startsHead ?? 0;
                    const queuedAhead = countQueuedRateAhead(key, config);
                    eta = Math.max(
                        eta,
                        windowWaitMs(starts, startsHead, current, 1_000, limits.perSecond, queuedAhead),
                        windowWaitMs(starts, startsHead, current, 60_000, limits.perMinute, queuedAhead),
                    );
                }
            }
            return eta;
        },
        observeResponse: (identity, response, lease, deadlineAt) => {
            const scope = clean(identity?.quotaScope);
            if (!scope) return;
            const probe = lease && cooldowns.get(scope)?.probe;
            const recovering = probe?.lease === lease && probe !== undefined;
            if (recovering && response.status >= 500) probe.recoveryFailed = true;
            if (response.status !== 429 && response.status !== 503) return;
            const current = readNow();
            const previous = cooldowns.get(scope);
            const failures = (previous?.failures ?? 0) + (!previous || recovering ? 1 : 0);
            const retryAfter = readRetryAfterMs(response.headers, current);
            // 首次限流等待 2 秒；只有恢复请求再次被限流才提高级别，给重复退避加入抖动。
            const delay = retryAfter ?? (response.status === 429
                ? Math.min(60_000, 2000 * 2 ** Math.min(5, failures - 1) * (failures > 1 ? 1 + random() / 4 : 1))
                : 0);
            if (delay <= 0) return;
            const until = Math.max(previous?.until ?? -Infinity, current + delay);
            cooldowns.set(scope, {
                until,
                failures,
                status: response.status,
                ...(previous?.probe && !recovering ? {probe: previous.probe} : {}),
            });
            drain();
            if (deadlineAt !== undefined && until >= deadlineAt) {
                return new TranslationRequestCooldownError(response.status, until - current);
            }
        },
        schedule: <T>(task: (lease: TranslationRequestLease) => Promise<T>, options: TranslationRequestSchedulerTaskOptions = {}) => {
            const countConcurrency = options.countConcurrency !== false;
            const countRate = options.countRate !== false;
            const priority = options.priority === 'interactive' ? 'interactive' : 'batch';
            return enqueue({
                task,
                signal: options.signal,
                deadlineAt: options.deadlineAt,
                identity: options.identity,
                scope: clean(options.identity?.quotaScope),
                attemptOnly: false,
                priority,
                countConcurrency,
                countRate,
                laneFlag: makeLaneFlag(false, priority === 'interactive', countConcurrency, countRate),
                order: ++nextOrder,
                resolve: undefined as never,
                reject: undefined as never,
                settled: false,
                inQueue: false,
            });
        },
        scheduleAttempt: <T>(task: (lease: TranslationRequestLease) => Promise<T>, options: TranslationRequestAttemptOptions = {}) => {
            const countConcurrency = options.countConcurrency === true;
            const priority = options.priority === 'interactive' ? 'interactive' : 'batch';
            return enqueue({
                task: async lease => task(lease),
                signal: options.signal,
                deadlineAt: options.deadlineAt,
                identity: options.identity,
                scope: clean(options.identity?.quotaScope),
                attemptOnly: true,
                priority,
                countConcurrency,
                countRate: true,
                laneFlag: makeLaneFlag(true, priority === 'interactive', countConcurrency, true),
                order: ++nextOrder,
                resolve: undefined as never,
                reject: undefined as never,
                settled: false,
                inQueue: false,
            });
        },
    };
}
