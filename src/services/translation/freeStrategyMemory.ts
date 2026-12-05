/**
 * @file src/services/translation/freeStrategyMemory.ts
 * 文件职责：在本地持久化记住各免费翻译线路的合批降级策略，并按指数退避 TTL 自动定期重置与单探测恢复。
 * 主要内容：管理 normal → reduced（减半块与单并发）→ disabled（跳过打包直走逐句）的策略状态机，按对齐失败（6h→12h→24h）与分块超时（30m→2h→6h→升级 disabled）分别计算自动重置时间；到期后仅放行一次单探测验证，成功即清空降级并落盘，并发请求不踩踏；加载有界不阻塞翻译，写入串行保留最新快照，自动清理过期与非法记录。
 * 模块边界：仅存储固定免费线路 ID、降级模式、失败次数、原因类别与时间戳；不存原文、译文、URL、Cookie 或密钥，不发起网络请求。
 */
import {isFreeTranslationProviderId} from '@/src/core/config/freeTranslation';
import {abortErrorFromSignal} from '@/src/platform/http/runtime';

export type FreeBatchStrategyMode = 'normal' | 'reduced' | 'disabled';
export type FreeStrategyFailureReason = 'alignment' | 'timeout' | 'protocol';

export interface PersistedFreeStrategyEntry {
    providerId: string;
    mode: 'reduced' | 'disabled';
    failures: number;
    reason: FreeStrategyFailureReason;
    updatedAt: number;
    resetAt: number;
}

export interface FreeStrategyPersistence {
    load(): Promise<unknown>;
    save(entries: readonly PersistedFreeStrategyEntry[]): Promise<void>;
}

export interface FreeStrategyMemoryDependencies {
    readonly persistence?: FreeStrategyPersistence;
    readonly now?: () => number;
}

export interface ResolvedFreeStrategy {
    readonly mode: FreeBatchStrategyMode;
    readonly probing: boolean;
    readonly releaseProbe: () => void;
}

export interface FreeStrategyMemory {
    ensureLoaded(signal?: AbortSignal, limitMs?: number): Promise<void>;
    peekMode(providerId: string): FreeBatchStrategyMode;
    acquireStrategy(providerId: string): ResolvedFreeStrategy;
    recordFailure(providerId: string, reason: FreeStrategyFailureReason): void;
    recordSuccess(providerId: string, usedMode: FreeBatchStrategyMode): void;
    getSnapshot(): Promise<readonly PersistedFreeStrategyEntry[]>;
    reset(providerId?: string): Promise<void>;
}

export const FREE_STRATEGY_TIMEOUT_TTLS_MS = Object.freeze([
    30 * 60_000,
    2 * 3_600_000,
    6 * 3_600_000,
    24 * 3_600_000,
]);

export const FREE_STRATEGY_ALIGNMENT_TTLS_MS = Object.freeze([
    6 * 3_600_000,
    12 * 3_600_000,
    24 * 3_600_000,
]);

export const MAX_FREE_STRATEGY_TTL_MS = 24 * 3_600_000;
export const MAX_FREE_STRATEGY_AGE_MS = 7 * 86_400_000;
export const FREE_STRATEGY_REDUCED_ESCALATION_FAILURES = 3;
const MAX_PERSISTED_STRATEGY_ENTRIES = 64;
const DEFAULT_STORAGE_LOAD_LIMIT_MS = 500;

interface StrategyState extends PersistedFreeStrategyEntry {
    probing: boolean;
}

const VALID_MODES = new Set<string>(['reduced', 'disabled']);
const VALID_REASONS = new Set<string>(['alignment', 'timeout', 'protocol']);
const NOOP = () => undefined;

async function boundedLoad<T>(request: Promise<T>, limitMs: number, signal?: AbortSignal): Promise<T | undefined> {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    let timer: ReturnType<typeof setTimeout>;
    let onAbort!: () => void;
    try {
        return await Promise.race([
            request.catch(() => undefined),
            new Promise<undefined>((resolve, reject) => {
                timer = setTimeout(() => resolve(undefined), Math.max(1, limitMs));
                onAbort = () => reject(abortErrorFromSignal(signal!));
                signal?.addEventListener('abort', onAbort, {once: true});
            }),
        ]);
    } finally {
        clearTimeout(timer!);
        signal?.removeEventListener('abort', onAbort);
    }
}

export function createFreeStrategyMemory(dependencies: FreeStrategyMemoryDependencies = {}): FreeStrategyMemory {
    const entries = new Map<string, StrategyState>();
    const now = dependencies.now ?? (() => Date.now());
    let loaded: Promise<void> | undefined;
    let saving: Promise<void> | undefined;
    let pendingSave: readonly PersistedFreeStrategyEntry[] | undefined;

    function pruneStale(timestamp: number): boolean {
        let removed = false;
        for (const [providerId, state] of entries) {
            if (!state.probing && timestamp - state.updatedAt > MAX_FREE_STRATEGY_AGE_MS) {
                entries.delete(providerId);
                removed = true;
            }
        }
        return removed;
    }

    function snapshotEntries(timestamp: number): PersistedFreeStrategyEntry[] {
        pruneStale(timestamp);
        return [...entries.values()]
            .slice(-MAX_PERSISTED_STRATEGY_ENTRIES)
            .map(({providerId, mode, failures, reason, updatedAt, resetAt}) => ({
                providerId, mode, failures, reason, updatedAt, resetAt,
            }));
    }

    function persist(): Promise<void> {
        const persistence = dependencies.persistence;
        if (!persistence) return Promise.resolve();
        pendingSave = snapshotEntries(now());
        saving ??= Promise.resolve().then(async () => {
            while (pendingSave) {
                const next = pendingSave;
                pendingSave = undefined;
                try { await persistence.save(next); } catch { /* 本地存储失败不阻断翻译。 */ }
            }
        }).finally(() => { saving = undefined; });
        return saving;
    }

    async function ensureLoaded(signal?: AbortSignal, limitMs = DEFAULT_STORAGE_LOAD_LIMIT_MS): Promise<void> {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        const persistence = dependencies.persistence;
        if (!persistence) return;
        loaded ??= (async () => {
            const raw = await boundedLoad(Promise.resolve().then(() => persistence.load()), limitMs);
            if (!Array.isArray(raw)) return;
            const timestamp = now();
            let pruned = false;
            for (const candidate of raw.slice(0, MAX_PERSISTED_STRATEGY_ENTRIES)) {
                if (!candidate || typeof candidate !== 'object') { pruned = true; continue; }
                const {providerId, mode, failures, reason, updatedAt, resetAt} = candidate as Partial<PersistedFreeStrategyEntry>;
                if (typeof providerId !== 'string' || !isFreeTranslationProviderId(providerId)
                    || typeof mode !== 'string' || !VALID_MODES.has(mode)
                    || typeof failures !== 'number' || !Number.isInteger(failures) || failures < 1 || failures > 100
                    || typeof reason !== 'string' || !VALID_REASONS.has(reason)
                    || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0
                    || typeof resetAt !== 'number' || !Number.isFinite(resetAt) || resetAt < 0) {
                    pruned = true;
                    continue;
                }
                if (timestamp - updatedAt > MAX_FREE_STRATEGY_AGE_MS) {
                    pruned = true;
                    continue;
                }
                // 已在本次会话写入的更新状态优先于迟到的磁盘旧快照。
                if (entries.has(providerId)) continue;
                entries.set(providerId, {
                    providerId,
                    mode: mode as 'reduced' | 'disabled',
                    failures,
                    reason: reason as FreeStrategyFailureReason,
                    updatedAt: Math.min(timestamp, updatedAt),
                    resetAt: Math.min(resetAt, timestamp + MAX_FREE_STRATEGY_TTL_MS),
                    probing: false,
                });
            }
            if (pruned) void persist();
        })();
        await boundedLoad(loaded, limitMs, signal);
    }

    function peekMode(providerId: string): FreeBatchStrategyMode {
        const state = entries.get(providerId);
        if (!state) return 'normal';
        const timestamp = now();
        if (timestamp >= state.resetAt) return state.probing ? state.mode : 'normal';
        return state.mode;
    }

    function acquireStrategy(providerId: string): ResolvedFreeStrategy {
        const state = entries.get(providerId);
        if (!state) return {mode: 'normal', probing: false, releaseProbe: NOOP};
        const timestamp = now();
        if (timestamp < state.resetAt) return {mode: state.mode, probing: false, releaseProbe: NOOP};
        if (state.probing) return {mode: state.mode, probing: false, releaseProbe: NOOP};
        // 到期后仅放行一次单探测恢复，避免并发图片同时重踩刚恢复或仍异常的线路。
        state.probing = true;
        let released = false;
        const releaseProbe = () => {
            if (released) return;
            released = true;
            state.probing = false;
        };
        return {mode: 'normal', probing: true, releaseProbe};
    }

    function recordFailure(providerId: string, reason: FreeStrategyFailureReason): void {
        if (!isFreeTranslationProviderId(providerId)) return;
        const timestamp = now();
        const previous = entries.get(providerId);
        const failures = Math.min(100, (previous?.failures ?? 0) + 1);
        let mode: 'reduced' | 'disabled';
        let ttlMs: number;
        if (reason === 'alignment' || reason === 'protocol') {
            mode = 'disabled';
            ttlMs = FREE_STRATEGY_ALIGNMENT_TTLS_MS[Math.min(failures - 1, FREE_STRATEGY_ALIGNMENT_TTLS_MS.length - 1)]!;
        } else if (previous?.mode === 'disabled' || failures >= FREE_STRATEGY_REDUCED_ESCALATION_FAILURES) {
            mode = 'disabled';
            const escalationIndex = Math.max(0, failures - FREE_STRATEGY_REDUCED_ESCALATION_FAILURES);
            ttlMs = FREE_STRATEGY_ALIGNMENT_TTLS_MS[Math.min(escalationIndex, FREE_STRATEGY_ALIGNMENT_TTLS_MS.length - 1)]!;
        } else {
            mode = 'reduced';
            ttlMs = FREE_STRATEGY_TIMEOUT_TTLS_MS[Math.min(failures - 1, FREE_STRATEGY_TIMEOUT_TTLS_MS.length - 1)]!;
        }
        const next: StrategyState = {
            providerId,
            mode,
            failures,
            reason,
            updatedAt: timestamp,
            resetAt: timestamp + Math.min(MAX_FREE_STRATEGY_TTL_MS, ttlMs),
            probing: previous?.probing ?? false,
        };
        entries.delete(providerId);
        entries.set(providerId, next);
        if (entries.size > MAX_PERSISTED_STRATEGY_ENTRIES) {
            const oldest = [...entries.entries()].find(([key, item]) => key !== providerId && !item.probing);
            if (oldest) entries.delete(oldest[0]);
        }
        void persist();
    }

    function recordSuccess(providerId: string, usedMode: FreeBatchStrategyMode): void {
        const existing = entries.get(providerId);
        if (!existing) return;
        if (usedMode === 'normal') {
            entries.delete(providerId);
            void persist();
            return;
        }
        if (usedMode === 'reduced' && existing.mode === 'disabled') {
            existing.mode = 'reduced';
            existing.updatedAt = now();
            void persist();
        }
    }

    async function getSnapshot(): Promise<readonly PersistedFreeStrategyEntry[]> {
        await ensureLoaded();
        return snapshotEntries(now());
    }

    async function reset(providerId?: string): Promise<void> {
        await ensureLoaded();
        if (providerId !== undefined) {
            if (!entries.delete(providerId)) return;
        } else {
            entries.clear();
        }
        await persist();
    }

    return {
        ensureLoaded,
        peekMode,
        acquireStrategy,
        recordFailure,
        recordSuccess,
        getSnapshot,
        reset,
    };
}
