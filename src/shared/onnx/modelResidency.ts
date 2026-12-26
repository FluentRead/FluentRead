/**
 * @file src/shared/onnx/modelResidency.ts
 * 文件职责：为离屏本地推理引擎提供空闲保温时长计算与跨引擎常驻 Worker LRU 内存总闸协调器。
 * 主要内容：保留按设备内存分档的空闲保温时间 localModelIdleMs，并提供按 deviceMemory 动态分档容量上限（<=4GB:1、<=8GB:2、>8GB:3）的常驻 LRU 协调器；支持引擎注册、推理活跃锁防驱逐、空闲 LRU 驱逐回调、同步/异步释放错误隔离与运行态快照统计。
 * 模块边界：本文件属于 shared/onnx 纯逻辑层，无框架、DOM 或 Worker API 耦合，不直接加载模型或估算堆显存；由各推理引擎与应用组合根接入生命周期回调。
 */
export type LocalModelEngineId = string;

export interface LocalModelResidencyRegistration {
    readonly id: LocalModelEngineId;
    /** 驱逐回调：仅当该引擎当前无活跃推理且常驻总数超出容量上限时触发。 */
    readonly evict: () => void | Promise<void>;
}

export interface LocalModelResidencyEntrySnapshot {
    readonly id: LocalModelEngineId;
    readonly resident: boolean;
    readonly activeCount: number;
    readonly lastUsedAt: number;
}

export interface LocalModelResidencySnapshot {
    readonly capacity: number;
    readonly residentCount: number;
    readonly activeEngineCount: number;
    readonly totalEvictions: number;
    readonly totalEvictionErrors: number;
    readonly entries: readonly LocalModelResidencyEntrySnapshot[];
}

export interface LocalModelResidencyCoordinatorOptions {
    /** 常驻引擎容量上限（支持数字或按需读取函数）；缺省时按 deviceMemory 动态计算。 */
    readonly capacity?: number | (() => number);
    /** 可注入时钟用于单测与诊断时间戳。 */
    readonly now?: () => number;
    /** 驱逐回调同步抛错或异步拒绝时的错误观测钩子。 */
    readonly onEvictionError?: (engineId: LocalModelEngineId, error: unknown) => void;
}

export interface LocalModelResidencyLeaseOptions {
    /** 驱逐回调：仅当该引擎当前无活跃推理且无活跃租约时触发。 */
    readonly evict?: () => void | Promise<void>;
    /** 租约安全空闲超时（毫秒）；未指定时使用 localModelIdleMs()，避免遗忘释放导致永久锁死。 */
    readonly timeoutMs?: number;
}

export interface LocalModelResidencyCoordinator {
    register(registration: LocalModelResidencyRegistration): () => void;
    acquire(id: LocalModelEngineId, evict?: () => void | Promise<void>): () => void;
    acquireLease(id: LocalModelEngineId, leaseId: string, options?: LocalModelResidencyLeaseOptions): void;
    releaseLease(id: LocalModelEngineId, leaseId: string): void;
    markResident(id: LocalModelEngineId, evict?: () => void | Promise<void>): void;
    markDisposed(id: LocalModelEngineId): void;
    evictIdle(targetCapacity?: number): number;
    getSnapshot(): LocalModelResidencySnapshot;
    reset(): void;
}

interface EngineResidencyState {
    id: LocalModelEngineId;
    evict: () => void | Promise<void>;
    resident: boolean;
    activeCount: number;
    leases: Map<string, ReturnType<typeof setTimeout> | undefined>;
    lastUsedAt: number;
    order: number;
}

const noopEvict = (): void => undefined;

function clearEntryLeases(entry: EngineResidencyState): void {
    for (const timer of entry.leases.values()) {
        if (timer !== undefined) clearTimeout(timer);
    }
    entry.leases.clear();
}

export function localModelIdleMs(memory: unknown = (globalThis.navigator as {deviceMemory?: number} | undefined)?.deviceMemory): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 120_000;
    return memory <= 4 ? 60_000 : 180_000;
}

/** 按设备内存分档计算 Offscreen 允许同时常驻的重型本地推理引擎上限：<=4GB 为 1，<=8GB 为 2，>8GB 为 3；未知按 2。 */
export function localModelResidencyLimit(
    memory: unknown = (globalThis.navigator as {deviceMemory?: number} | undefined)?.deviceMemory,
): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 2;
    if (memory <= 4) return 1;
    if (memory <= 8) return 2;
    return 3;
}

/** 创建跨引擎常驻 Worker LRU 内存总闸协调器：活跃锁与会话租约保护推理中的引擎，超出上限时按 LRU 驱逐空闲引擎。 */
export function createLocalModelResidencyCoordinator(
    options: LocalModelResidencyCoordinatorOptions = {},
): LocalModelResidencyCoordinator {
    const now = options.now ?? Date.now;
    const entries = new Map<LocalModelEngineId, EngineResidencyState>();
    let sequence = 0;
    let totalEvictions = 0;
    let totalEvictionErrors = 0;

    const resolveCapacity = (): number => {
        const raw = typeof options.capacity === 'function'
            ? options.capacity()
            : (options.capacity ?? localModelResidencyLimit());
        return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
    };

    const handleEvictionError = (engineId: LocalModelEngineId, error: unknown): void => {
        totalEvictionErrors += 1;
        try {
            options.onEvictionError?.(engineId, error);
        } catch {
            // 错误上报钩子异常不得中断内存回收流程。
        }
    };

    const invokeEvict = (entry: EngineResidencyState): void => {
        entry.resident = false;
        totalEvictions += 1;
        try {
            const result = entry.evict();
            if (result && typeof (result as PromiseLike<void>).then === 'function') {
                void Promise.resolve(result).catch((error) => handleEvictionError(entry.id, error));
            }
        } catch (error) {
            handleEvictionError(entry.id, error);
        }
    };

    const evictOverflow = (targetCapacity: number, protectedId?: LocalModelEngineId): number => {
        const limit = Number.isFinite(targetCapacity) && targetCapacity >= 0 ? Math.floor(targetCapacity) : 0;
        let evicted = 0;
        while (true) {
            let residentCount = 0;
            let oldestIdle: EngineResidencyState | undefined;
            for (const entry of entries.values()) {
                if (!entry.resident) continue;
                residentCount += 1;
                if (entry.activeCount === 0 && entry.leases.size === 0 && entry.id !== protectedId) {
                    if (!oldestIdle || entry.order < oldestIdle.order) oldestIdle = entry;
                }
            }
            if (residentCount <= limit || !oldestIdle) break;
            invokeEvict(oldestIdle);
            evicted += 1;
        }
        return evicted;
    };

    const ensureEntry = (id: LocalModelEngineId, evict?: () => void | Promise<void>): EngineResidencyState => {
        const existing = entries.get(id);
        if (existing) {
            if (evict) existing.evict = evict;
            return existing;
        }
        const created: EngineResidencyState = {
            id,
            evict: evict ?? noopEvict,
            resident: false,
            activeCount: 0,
            leases: new Map(),
            lastUsedAt: 0,
            order: 0,
        };
        entries.set(id, created);
        return created;
    };

    const releaseLease = (id: LocalModelEngineId, leaseId: string): void => {
        const entry = entries.get(id);
        if (!entry || !entry.leases.has(leaseId)) return;
        const timer = entry.leases.get(leaseId);
        if (timer !== undefined) clearTimeout(timer);
        entry.leases.delete(leaseId);
        entry.lastUsedAt = now();
        entry.order = ++sequence;
        evictOverflow(resolveCapacity());
    };

    return {
        register(registration) {
            ensureEntry(registration.id, registration.evict);
            return () => {
                const current = entries.get(registration.id);
                if (current) clearEntryLeases(current);
                entries.delete(registration.id);
            };
        },
        acquire(id, evict) {
            const entry = ensureEntry(id, evict);
            entry.resident = true;
            entry.activeCount += 1;
            entry.lastUsedAt = now();
            entry.order = ++sequence;
            evictOverflow(resolveCapacity(), id);
            let released = false;
            return () => {
                if (released) return;
                released = true;
                const current = entries.get(id);
                if (!current) return;
                if (current.activeCount > 0) current.activeCount -= 1;
                current.lastUsedAt = now();
                current.order = ++sequence;
                evictOverflow(resolveCapacity());
            };
        },
        acquireLease(id, leaseId, leaseOptions) {
            const entry = ensureEntry(id, leaseOptions?.evict);
            const previousTimer = entry.leases.get(leaseId);
            if (previousTimer !== undefined) clearTimeout(previousTimer);
            const rawTimeout = leaseOptions?.timeoutMs ?? localModelIdleMs();
            const timer = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
                ? setTimeout(() => releaseLease(id, leaseId), Math.floor(rawTimeout))
                : undefined;
            entry.leases.set(leaseId, timer);
            entry.resident = true;
            entry.lastUsedAt = now();
            entry.order = ++sequence;
            evictOverflow(resolveCapacity(), id);
        },
        releaseLease,
        markResident(id, evict) {
            const entry = ensureEntry(id, evict);
            entry.resident = true;
            entry.lastUsedAt = now();
            entry.order = ++sequence;
            evictOverflow(resolveCapacity(), id);
        },
        markDisposed(id) {
            const entry = entries.get(id);
            if (!entry) return;
            clearEntryLeases(entry);
            entry.resident = false;
        },
        evictIdle(targetCapacity = resolveCapacity()) {
            return evictOverflow(targetCapacity);
        },
        getSnapshot() {
            const sorted = [...entries.values()]
                .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
                .map((entry): LocalModelResidencyEntrySnapshot => ({
                    id: entry.id,
                    resident: entry.resident,
                    activeCount: entry.activeCount + entry.leases.size,
                    lastUsedAt: entry.lastUsedAt,
                }));
            return {
                capacity: resolveCapacity(),
                residentCount: sorted.filter((entry) => entry.resident).length,
                activeEngineCount: sorted.filter((entry) => entry.activeCount > 0).length,
                totalEvictions,
                totalEvictionErrors,
                entries: sorted,
            };
        },
        reset() {
            for (const entry of entries.values()) clearEntryLeases(entry);
            entries.clear();
            sequence = 0;
            totalEvictions = 0;
            totalEvictionErrors = 0;
        },
    };
}

/** Offscreen 文档内各重型本地推理引擎共享的全局 LRU 内存总闸实例。 */
export const sharedLocalModelResidency = createLocalModelResidencyCoordinator();
