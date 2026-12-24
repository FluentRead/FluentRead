/**
 * @file src/core/translation/freePersistence.ts
 * 文件职责：定义免费翻译健康统计与合批降级策略持久化共享的纯数据类型契约。
 * 主要内容：声明故障类别、性能摘要、健康持久化端口以及合批降级模式、策略记录与持久化端口，解除平台存储层对 services/translation 的反向类型依赖。
 * 模块边界：仅包含 TypeScript 纯类型定义，无运行时代码、无外部依赖，不持有运行状态，也不执行存储或网络操作。
 */

export type FreeFailureCategory = 'rate-limit' | 'quota' | 'blocked' | 'unavailable' | 'request';

/** 后台维护近期可靠性和请求耗时的指数移动平均，不包含待译内容。 */
export interface FreeProviderPerformance {
    reliability: number;
    latencyMs: number;
    observedAt: number;
}

export interface PersistedFreeHealth {
    identity: string;
    retryAt: number;
    failures: number;
    category: FreeFailureCategory;
    performance?: FreeProviderPerformance;
}

export interface FreeHealthPersistence {
    load(): Promise<unknown>;
    save(entries: readonly PersistedFreeHealth[]): Promise<void>;
}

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
