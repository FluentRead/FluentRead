/**
 * @file src/shared/onnx/modelResidency.ts
 * 文件职责：为离屏本地推理引擎提供空闲保温时长计算与跨引擎常驻 Worker LRU 内存总闸协调器。
 * 主要内容：保留按设备内存分档的空闲保温时间 localModelIdleMs，并提供按 deviceMemory 动态分档容量上限（<=4GB:1、<=8GB:2、>8GB:3）的常驻 LRU 协调器；支持引擎注册、推理活跃锁防驱逐、空闲 LRU 驱逐回调、同步/异步释放错误隔离与运行态快照统计。
 * 模块边界：本文件属于 shared/onnx 纯逻辑层，无框架、DOM 或 Worker API 耦合，不直接加载模型或估算堆显存；由各推理引擎与应用组合根接入生命周期回调。
 */
export type LocalModelEngineId = string;

export interface LocalModelResidencyRegistration {
    readonly id: LocalModelEngineId;
    /** 驱逐回调：仅当该引擎当前无活跃推理且常驻总数或估算字节超出上限时触发。 */
    readonly evict: () => void | Promise<void>;
    /** 估算的常驻内存字节数；未提供时按引擎 ID 推断保守默认值。 */
    readonly estimatedBytes?: number;
}

export interface LocalModelResidencyEntrySnapshot {
    readonly id: LocalModelEngineId;
    readonly resident: boolean;
    readonly activeCount: number;
    readonly lastUsedAt: number;
    readonly estimatedBytes: number;
}

export interface LocalModelResidencySnapshot {
    readonly capacity: number;
    readonly residentCount: number;
    readonly activeEngineCount: number;
    readonly estimatedBytes: number;
    readonly memoryBudgetBytes: number;
    readonly totalEvictions: number;
    readonly totalEvictionErrors: number;
    readonly entries: readonly LocalModelResidencyEntrySnapshot[];
}

export interface LocalModelResidencyCoordinatorOptions {
    /** 常驻引擎硬数量上限（支持数字或按需读取函数）；缺省时按 deviceMemory 与 hardwareConcurrency 动态计算。 */
    readonly capacity?: number | (() => number);
    /** 常驻引擎字节预算上限（支持数字或按需读取函数）；未显式指定且未传入 capacity 时按设备能力自动计算。 */
    readonly memoryBudgetBytes?: number | (() => number);
    /** 短时间驱逐冷却保护（毫秒）：优先驱逐已过冷却期的空闲引擎，避免刚使用的引擎反复抖动驱逐。 */
    readonly evictionCooldownMs?: number;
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
    /** 估算的常驻内存字节数。 */
    readonly estimatedBytes?: number;
}

export interface LocalModelResidencyCoordinator {
    register(registration: LocalModelResidencyRegistration): () => void;
    acquire(id: LocalModelEngineId, evict?: () => void | Promise<void>, estimatedBytes?: number): () => void;
    acquireLease(id: LocalModelEngineId, leaseId: string, options?: LocalModelResidencyLeaseOptions): void;
    releaseLease(id: LocalModelEngineId, leaseId: string): void;
    markResident(id: LocalModelEngineId, evict?: () => void | Promise<void>, estimatedBytes?: number): void;
    markDisposed(id: LocalModelEngineId): void;
    evictIdle(targetCapacity?: number, targetMemoryBudgetBytes?: number): number;
    getSnapshot(): LocalModelResidencySnapshot;
    reset(): void;
}

interface EngineResidencyState {
    id: LocalModelEngineId;
    evict: () => void | Promise<void>;
    estimatedBytes: number;
    resident: boolean;
    activeCount: number;
    leases: Map<string, ReturnType<typeof setTimeout> | undefined>;
    lastUsedAt: number;
    order: number;
}

const MIB = 1024 * 1024;
const DEFAULT_ENGINE_BYTES = 128 * MIB;
const DEFAULT_EVICTION_COOLDOWN_MS = 1_500;

const noopEvict = (): void => undefined;

/** 按引擎标识估算默认常驻内存字节数，使未显式上报体积的既有调用方也能参与字节加权准入。 */
export function estimateLocalModelEngineBytes(id: LocalModelEngineId): number {
    const normalized = id.toLowerCase();
    if (normalized.includes('ocr') || normalized.includes('manga')) return 31 * MIB;
    if (normalized.includes('whisper') || normalized.includes('transcription') || normalized.includes('asr')) return 40 * MIB;
    if (normalized.includes('tts') || normalized.includes('kokoro')) return 160 * MIB;
    if (normalized.includes('llm') || normalized.includes('qwen') || normalized.includes('gemma') || normalized.includes('hy-mt')) return 512 * MIB;
    if (normalized.includes('translation') || normalized.includes('opus') || normalized.includes('nmt')) return 240 * MIB;
    return DEFAULT_ENGINE_BYTES;
}

function normalizeEstimatedBytes(value: number | undefined, id: LocalModelEngineId): number {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
    return estimateLocalModelEngineBytes(id);
}

function readNavigatorHardware(): {memory: unknown; cores: unknown} {
    const nav = globalThis.navigator as {deviceMemory?: number; hardwareConcurrency?: number} | undefined;
    return {memory: nav?.deviceMemory, cores: nav?.hardwareConcurrency};
}

function clearEntryLeases(entry: EngineResidencyState): void {
    for (const timer of entry.leases.values()) {
        if (timer !== undefined) clearTimeout(timer);
    }
    entry.leases.clear();
}

export function localModelIdleMs(memory: unknown = readNavigatorHardware().memory): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 120_000;
    return memory <= 4 ? 60_000 : 180_000;
}

/**
 * 按设备内存与逻辑核数分档计算 Offscreen 常驻引擎上限：
 * 未显式传 cores 时保持纯内存分档（<=4GB:1、<=8GB:2、>8GB:3、未知:2）；
 * 显式传入 cores 且符合 Chromium 8GB 隐私封顶高配机（memory>=8 && cores>=8）时放宽到 3（>=12 核为 4），避免轻量多引擎频繁抖动驱逐。
 */
export function localModelResidencyLimit(
    memory: unknown = readNavigatorHardware().memory,
    cores?: unknown,
): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 2;
    if (memory <= 4) return 1;
    if (typeof cores === 'number' && Number.isFinite(cores) && cores >= 8 && memory >= 8) {
        return cores >= 12 ? 4 : 3;
    }
    if (memory <= 8) return 2;
    return 3;
}

/** 按设备内存与核数计算字节加权常驻总预算，缓解 Chromium deviceMemory 8GB 隐私封顶导致的误驱逐。 */
export function localModelMemoryBudgetBytes(
    memory: unknown = readNavigatorHardware().memory,
    cores: unknown = readNavigatorHardware().cores,
): number {
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory <= 0) return 512 * MIB;
    if (memory <= 4) return 384 * MIB;
    if (memory >= 8 && typeof cores === 'number' && Number.isFinite(cores) && cores >= 8) {
        return cores >= 12 ? 1024 * MIB : 768 * MIB;
    }
    return memory > 8 ? 1024 * MIB : 512 * MIB;
}

/** 创建跨引擎常驻 Worker LRU 内存总闸协调器：活跃锁与会话租约保护推理中的引擎，结合字节预算、核数分档与冷却保护按 LRU 驱逐空闲引擎。 */
export function createLocalModelResidencyCoordinator(
    options: LocalModelResidencyCoordinatorOptions = {},
): LocalModelResidencyCoordinator {
    const now = options.now ?? Date.now;
    const cooldownMs = typeof options.evictionCooldownMs === 'number' && Number.isFinite(options.evictionCooldownMs) && options.evictionCooldownMs > 0
        ? options.evictionCooldownMs
        : DEFAULT_EVICTION_COOLDOWN_MS;
    const entries = new Map<LocalModelEngineId, EngineResidencyState>();
    let sequence = 0;
    let totalEvictions = 0;
    let totalEvictionErrors = 0;

    const resolveCapacity = (): number => {
        const hw = readNavigatorHardware();
        const raw = typeof options.capacity === 'function'
            ? options.capacity()
            : (options.capacity ?? localModelResidencyLimit(hw.memory, hw.cores));
        return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
    };

    const resolveMemoryBudget = (): number => {
        if (options.memoryBudgetBytes !== undefined) {
            const raw = typeof options.memoryBudgetBytes === 'function'
                ? options.memoryBudgetBytes()
                : options.memoryBudgetBytes;
            return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : Number.POSITIVE_INFINITY;
        }
        if (options.capacity !== undefined) return Number.POSITIVE_INFINITY;
        const hw = readNavigatorHardware();
        return localModelMemoryBudgetBytes(hw.memory, hw.cores);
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

    const evictOverflow = (
        targetCapacity: number,
        targetMemoryBudgetBytes = resolveMemoryBudget(),
        protectedId?: LocalModelEngineId,
    ): number => {
        const limit = Number.isFinite(targetCapacity) && targetCapacity >= 0 ? Math.floor(targetCapacity) : 0;
        const budget = targetMemoryBudgetBytes >= 0 ? targetMemoryBudgetBytes : 0;
        let evicted = 0;
        const currentTime = now();
        while (true) {
            let residentCount = 0;
            let residentBytes = 0;
            let oldestCooled: EngineResidencyState | undefined;
            let oldestAny: EngineResidencyState | undefined;
            for (const entry of entries.values()) {
                if (!entry.resident) continue;
                residentCount += 1;
                residentBytes += entry.estimatedBytes;
                if (entry.activeCount === 0 && entry.leases.size === 0 && entry.id !== protectedId) {
                    if (!oldestAny || entry.order < oldestAny.order) oldestAny = entry;
                    if (currentTime - entry.lastUsedAt >= cooldownMs
                        && (!oldestCooled || entry.order < oldestCooled.order)) {
                        oldestCooled = entry;
                    }
                }
            }
            const candidate = oldestCooled ?? oldestAny;
            if ((residentCount <= limit && residentBytes <= budget) || !candidate) break;
            invokeEvict(candidate);
            evicted += 1;
        }
        return evicted;
    };

    const ensureEntry = (
        id: LocalModelEngineId,
        evict?: () => void | Promise<void>,
        estimatedBytes?: number,
    ): EngineResidencyState => {
        const existing = entries.get(id);
        if (existing) {
            if (evict) existing.evict = evict;
            if (estimatedBytes !== undefined) existing.estimatedBytes = normalizeEstimatedBytes(estimatedBytes, id);
            return existing;
        }
        const created: EngineResidencyState = {
            id,
            evict: evict ?? noopEvict,
            estimatedBytes: normalizeEstimatedBytes(estimatedBytes, id),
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
        evictOverflow(resolveCapacity(), resolveMemoryBudget());
    };

    return {
        register(registration) {
            ensureEntry(registration.id, registration.evict, registration.estimatedBytes);
            return () => {
                const current = entries.get(registration.id);
                if (current) clearEntryLeases(current);
                entries.delete(registration.id);
            };
        },
        acquire(id, evict, estimatedBytes) {
            const entry = ensureEntry(id, evict, estimatedBytes);
            entry.resident = true;
            entry.activeCount += 1;
            entry.lastUsedAt = now();
            entry.order = ++sequence;
            evictOverflow(resolveCapacity(), resolveMemoryBudget(), id);
            let released = false;
            return () => {
                if (released) return;
                released = true;
                const current = entries.get(id);
                if (!current) return;
                if (current.activeCount > 0) current.activeCount -= 1;
                current.lastUsedAt = now();
                current.order = ++sequence;
                evictOverflow(resolveCapacity(), resolveMemoryBudget());
            };
        },
        acquireLease(id, leaseId, leaseOptions) {
            const entry = ensureEntry(id, leaseOptions?.evict, leaseOptions?.estimatedBytes);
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
            evictOverflow(resolveCapacity(), resolveMemoryBudget(), id);
        },
        releaseLease,
        markResident(id, evict, estimatedBytes) {
            const entry = ensureEntry(id, evict, estimatedBytes);
            entry.resident = true;
            entry.lastUsedAt = now();
            entry.order = ++sequence;
            evictOverflow(resolveCapacity(), resolveMemoryBudget(), id);
        },
        markDisposed(id) {
            const entry = entries.get(id);
            if (!entry) return;
            clearEntryLeases(entry);
            entry.resident = false;
        },
        evictIdle(targetCapacity = resolveCapacity(), targetMemoryBudgetBytes = resolveMemoryBudget()) {
            return evictOverflow(targetCapacity, targetMemoryBudgetBytes);
        },
        getSnapshot() {
            const sorted = [...entries.values()]
                .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
                .map((entry): LocalModelResidencyEntrySnapshot => ({
                    id: entry.id,
                    resident: entry.resident,
                    activeCount: entry.activeCount + entry.leases.size,
                    lastUsedAt: entry.lastUsedAt,
                    estimatedBytes: entry.estimatedBytes,
                }));
            const residentEntries = sorted.filter((entry) => entry.resident);
            return {
                capacity: resolveCapacity(),
                residentCount: residentEntries.length,
                activeEngineCount: sorted.filter((entry) => entry.activeCount > 0).length,
                estimatedBytes: residentEntries.reduce((sum, entry) => sum + entry.estimatedBytes, 0),
                memoryBudgetBytes: resolveMemoryBudget(),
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
