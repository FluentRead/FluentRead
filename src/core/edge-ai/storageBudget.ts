/**
 * @file src/core/edge-ai/storageBudget.ts
 * 文件职责：提供端侧 AI 模型下载前的存储空间安全余量判定与跨引擎磁盘占用汇总纯函数。
 * 主要内容：导出 DEFAULT_STORAGE_RESERVE_BYTES（32 MiB）、hasSufficientStorage 与 summarizeEdgeStorage，用于在下载前提前拦截必然触发 QuotaExceededError 的大权重任务，并为资源中心堆叠配额条计算各引擎占用与剩余空间比例。
 * 模块边界：本文件属于 core 纯规则层，只对传入的配额估算与模型清单执行数学计算，不调用 navigator.storage、CacheStorage 或 IndexedDB。
 */

import {EDGE_ENGINE_IDS, type EdgeEngineId, type EdgeModelInventoryItem, type EdgeStorageQuota} from './types';

export const DEFAULT_STORAGE_RESERVE_BYTES = 32 * 1024 * 1024;

export interface StorageEstimateLike {
    readonly quota?: number;
    readonly usage?: number;
}

/**
 * 判断剩余浏览器存储配额是否足以容纳目标下载体积与安全保留余量（默认 32 MiB）。
 * 当浏览器未提供有效配额或所需字节不超过 0 时返回 true，避免在受限隐私模式下误拦正常下载。
 */
export function hasSufficientStorage(
    quota: StorageEstimateLike | null | undefined,
    requiredBytes: number,
    reserveBytes = DEFAULT_STORAGE_RESERVE_BYTES,
): boolean {
    if (!Number.isFinite(requiredBytes) || requiredBytes <= 0) return true;
    if (!quota || typeof quota.quota !== 'number' || !Number.isFinite(quota.quota) || quota.quota <= 0) {
        return true;
    }
    const usage = typeof quota.usage === 'number' && Number.isFinite(quota.usage) && quota.usage > 0
        ? quota.usage
        : 0;
    const reserve = Number.isFinite(reserveBytes) && reserveBytes > 0 ? reserveBytes : 0;
    const available = Math.max(0, quota.quota - usage);
    return available >= requiredBytes + reserve;
}

/** 汇总所有端侧引擎模型的已占用字节并结合浏览器存储配额估算生成统一配额视图。 */
export function summarizeEdgeStorage(
    items: readonly EdgeModelInventoryItem[],
    estimate?: StorageEstimateLike | null,
): EdgeStorageQuota {
    const byEngine: Record<EdgeEngineId, number> = {
        'local-translation': 0,
        'local-ocr': 0,
        'local-tts': 0,
        'local-asr': 0,
        'information-highlight': 0,
    };

    let edgeUsedBytes = 0;
    for (const item of items) {
        const effectiveBytes = item.downloaded
            ? Math.max(
                Number.isFinite(item.downloadedBytes) && item.downloadedBytes > 0 ? item.downloadedBytes : 0,
                Number.isFinite(item.totalBytes) && item.totalBytes > 0 ? item.totalBytes : 0,
            )
            : (Number.isFinite(item.downloadedBytes) && item.downloadedBytes > 0 ? item.downloadedBytes : 0);
        if (EDGE_ENGINE_IDS.includes(item.engine)) {
            byEngine[item.engine] += effectiveBytes;
            edgeUsedBytes += effectiveBytes;
        }
    }

    const hasQuota = typeof estimate?.quota === 'number' && Number.isFinite(estimate.quota) && estimate.quota > 0;
    const quotaBytes = hasQuota ? estimate!.quota! : null;
    const usageBytes = typeof estimate?.usage === 'number' && Number.isFinite(estimate.usage) && estimate.usage >= 0
        ? estimate.usage
        : (hasQuota ? edgeUsedBytes : null);
    const availableBytes = quotaBytes !== null && usageBytes !== null
        ? Math.max(0, quotaBytes - usageBytes)
        : null;
    const ratio = quotaBytes !== null && usageBytes !== null
        ? Math.min(1, Math.max(0, usageBytes / quotaBytes))
        : null;

    return {
        quotaBytes,
        usageBytes,
        availableBytes,
        edgeUsedBytes,
        byEngine,
        ratio,
    };
}
