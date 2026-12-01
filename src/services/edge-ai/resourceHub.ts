/**
 * @file src/services/edge-ai/resourceHub.ts
 * 文件职责：作为端侧 AI 资源中心的应用编排服务，聚合本地翻译、OCR/修补、Kokoro TTS、Whisper ASR 与智能高亮五大端侧引擎的硬件状态、镜像测速、存储配额与生命周期操作。
 * 主要内容：提供 createEdgeAiResourceHub 工厂与 normalizeEdgeMirrorPreferenceRecord，通过纯依赖注入适配器并发读取五大引擎清单并隔离单引擎故障，支持测速并优选镜像、按引擎分派 prepare/pause/cancel/remove，以及按各引擎独立删除端口安全清理全部空闲模型（绝不盲目清空共享 transformers-cache）。
 * 模块边界：本文件位于 services 应用编排层，仅依赖 core/edge-ai 与 platform/http 共享偏好，不直接访问 browser.runtime、CacheStorage、IndexedDB 或任何 feature 内部实现。
 */

import {
    getCachedMirrorProbeResults,
    normalizeCustomMirrorUrl,
    normalizeEdgeMirrorPreference,
} from '@/src/core/edge-ai/mirrorPolicy';
import {summarizeEdgeStorage, type StorageEstimateLike} from '@/src/core/edge-ai/storageBudget';
import type {
    EdgeDownloadActionPayload,
    EdgeHardwareCapabilities,
    EdgeMirrorProbeResult,
    EdgeMirrorSourcePreference,
    EdgeModelInventoryItem,
    EdgeResourceHubSnapshot,
} from '@/src/core/edge-ai/types';
import {setSharedModelMirrorPreferences} from '@/src/platform/http/modelDownloads';

export interface EdgeMirrorPreferenceState {
    readonly preference: EdgeMirrorSourcePreference;
    readonly customMirrorUrl: string;
}

export interface EdgePrepareOptions {
    readonly preference: EdgeMirrorSourcePreference;
    readonly customMirrorUrl: string;
}

export interface EdgeResourceHubEngineAdapters {
    readonly localTranslation: {
        list(): Promise<readonly EdgeModelInventoryItem[]>;
        prepare(modelId: string, options: EdgePrepareOptions): Promise<void>;
        pause(modelId: string): Promise<void>;
        remove(modelId: string): Promise<void>;
    };
    readonly localOcr: {
        list(): Promise<readonly EdgeModelInventoryItem[]>;
        remove(modelId: string): Promise<void>;
    };
    readonly localTts: {
        list(): Promise<readonly EdgeModelInventoryItem[]>;
        prepare(modelId: string, options: EdgePrepareOptions): Promise<void>;
        cancel(modelId: string): Promise<void>;
        remove(modelId: string): Promise<void>;
    };
    readonly localAsr: {
        list(): Promise<readonly EdgeModelInventoryItem[]>;
        prepare(modelId: string, options: EdgePrepareOptions): Promise<void>;
        cancel(modelId: string): Promise<void>;
        remove(modelId: string): Promise<void>;
    };
    readonly informationHighlight: {
        list(): Promise<readonly EdgeModelInventoryItem[]>;
        prepare(modelId: string): Promise<void>;
        pause(modelId: string): Promise<void>;
        remove(modelId: string): Promise<void>;
    };
}

export interface EdgeResourceHubAdapters {
    readonly now?: () => number;
    readonly probeHardware: (forceRefresh?: boolean) => Promise<EdgeHardwareCapabilities>;
    readonly estimateStorage: () => Promise<StorageEstimateLike | null>;
    readonly probeMirrors: (options?: {customMirrorUrl?: string}) => Promise<readonly EdgeMirrorProbeResult[]>;
    readonly getCachedMirrors?: (now: number) => readonly EdgeMirrorProbeResult[];
    readonly readMirrorPreference: () => Promise<unknown>;
    readonly writeMirrorPreference: (preference: EdgeMirrorPreferenceState) => Promise<void>;
    readonly syncMirrorState?: (state: {
        readonly preference: EdgeMirrorSourcePreference;
        readonly customMirrorUrl: string;
        readonly probes: readonly EdgeMirrorProbeResult[];
    }) => Promise<void>;
    readonly engines: EdgeResourceHubEngineAdapters;
}

export interface EdgeClearIdleResult {
    readonly removed: readonly string[];
    readonly skipped: readonly string[];
    readonly snapshot: EdgeResourceHubSnapshot;
}

export interface EdgeAiResourceHub {
    getSnapshot(options?: {forceHardwareRefresh?: boolean}): Promise<EdgeResourceHubSnapshot>;
    probeMirrors(options?: {preference?: EdgeMirrorSourcePreference; customMirrorUrl?: string}): Promise<EdgeResourceHubSnapshot>;
    runAction(payload: EdgeDownloadActionPayload): Promise<EdgeResourceHubSnapshot>;
    clearIdleModels(): Promise<EdgeClearIdleResult>;
}

const ACTIVE_PHASES = new Set(['queued', 'downloading', 'verifying', 'removing']);

/** 规范化存储中读取的镜像偏好记录，无效值稳定回退到自动模式与空自定义地址。 */
export function normalizeEdgeMirrorPreferenceRecord(value: unknown): EdgeMirrorPreferenceState {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {preference: 'auto', customMirrorUrl: ''};
    }
    const record = value as Record<string, unknown>;
    return {
        preference: normalizeEdgeMirrorPreference(record.preference),
        customMirrorUrl: normalizeCustomMirrorUrl(record.customMirrorUrl) ?? '',
    };
}

async function safeList(list: () => Promise<readonly EdgeModelInventoryItem[]>): Promise<readonly EdgeModelInventoryItem[]> {
    try {
        return await list();
    } catch {
        return [];
    }
}

export function createEdgeAiResourceHub(adapters: EdgeResourceHubAdapters): EdgeAiResourceHub {
    const now = adapters.now ?? Date.now;
    const readCachedMirrors = adapters.getCachedMirrors ?? ((timestamp: number) => getCachedMirrorProbeResults(timestamp));

    async function readPreferences(): Promise<EdgeMirrorPreferenceState> {
        const state = normalizeEdgeMirrorPreferenceRecord(await adapters.readMirrorPreference());
        setSharedModelMirrorPreferences(state);
        return state;
    }

    async function updatePreferences(options?: {
        preference?: EdgeMirrorSourcePreference;
        customMirrorUrl?: string;
    }): Promise<EdgeMirrorPreferenceState> {
        const current = await readPreferences();
        if (!options || (options.preference === undefined && options.customMirrorUrl === undefined)) {
            return current;
        }
        let nextCustom = current.customMirrorUrl;
        if (options.customMirrorUrl !== undefined) {
            const trimmed = options.customMirrorUrl.trim();
            if (!trimmed) {
                nextCustom = '';
            } else {
                const validated = normalizeCustomMirrorUrl(trimmed);
                if (!validated) throw new Error('INVALID_CUSTOM_MIRROR_URL');
                nextCustom = validated;
            }
        }
        const next: EdgeMirrorPreferenceState = {
            preference: options.preference !== undefined ? normalizeEdgeMirrorPreference(options.preference) : current.preference,
            customMirrorUrl: nextCustom,
        };
        await adapters.writeMirrorPreference(next);
        setSharedModelMirrorPreferences(next);
        return next;
    }

    async function collectInventory(): Promise<EdgeModelInventoryItem[]> {
        const lists = await Promise.all([
            safeList(adapters.engines.localTranslation.list),
            safeList(adapters.engines.localOcr.list),
            safeList(adapters.engines.localTts.list),
            safeList(adapters.engines.localAsr.list),
            safeList(adapters.engines.informationHighlight.list),
        ]);
        return lists.flat();
    }

    async function buildSnapshot(
        options: {forceHardwareRefresh?: boolean; mirrors?: readonly EdgeMirrorProbeResult[]; preferenceState?: EdgeMirrorPreferenceState} = {},
    ): Promise<EdgeResourceHubSnapshot> {
        const timestamp = now();
        const [hardware, estimate, preferenceState, items] = await Promise.all([
            adapters.probeHardware(options.forceHardwareRefresh === true),
            adapters.estimateStorage().catch(() => null),
            options.preferenceState ? Promise.resolve(options.preferenceState) : readPreferences(),
            collectInventory(),
        ]);
        const mirrors = options.mirrors ? [...options.mirrors] : [...readCachedMirrors(timestamp)];
        const storage = summarizeEdgeStorage(items, estimate);
        return {
            generatedAt: timestamp,
            hardware,
            storage,
            preference: preferenceState.preference,
            customMirrorUrl: preferenceState.customMirrorUrl,
            mirrors,
            items,
        };
    }

    async function dispatchRemove(item: Pick<EdgeModelInventoryItem, 'engine' | 'modelId'>): Promise<void> {
        switch (item.engine) {
            case 'local-translation':
                await adapters.engines.localTranslation.remove(item.modelId);
                return;
            case 'local-ocr':
                await adapters.engines.localOcr.remove(item.modelId);
                return;
            case 'local-tts':
                await adapters.engines.localTts.remove(item.modelId);
                return;
            case 'local-asr':
                await adapters.engines.localAsr.remove(item.modelId);
                return;
            case 'information-highlight':
                await adapters.engines.informationHighlight.remove(item.modelId);
                return;
        }
    }

    return {
        getSnapshot(options) {
            return buildSnapshot({forceHardwareRefresh: options?.forceHardwareRefresh});
        },

        async probeMirrors(options) {
            const preferenceState = await updatePreferences(options);
            const mirrors = await adapters.probeMirrors(
                preferenceState.customMirrorUrl ? {customMirrorUrl: preferenceState.customMirrorUrl} : undefined,
            );
            await adapters.syncMirrorState?.({
                preference: preferenceState.preference,
                customMirrorUrl: preferenceState.customMirrorUrl,
                probes: mirrors,
            });
            return buildSnapshot({mirrors, preferenceState});
        },

        async runAction(payload) {
            const preferenceState = payload.action === 'prepare'
                ? await updatePreferences({preference: payload.preference, customMirrorUrl: payload.customMirrorUrl})
                : await readPreferences();
            if (payload.action === 'prepare') {
                await adapters.syncMirrorState?.({
                    preference: preferenceState.preference,
                    customMirrorUrl: preferenceState.customMirrorUrl,
                    probes: readCachedMirrors(now()),
                });
            }

            if (payload.engine === 'local-translation') {
                if (payload.action === 'prepare') await adapters.engines.localTranslation.prepare(payload.modelId, preferenceState);
                else if (payload.action === 'pause' || payload.action === 'cancel') await adapters.engines.localTranslation.pause(payload.modelId);
                else await adapters.engines.localTranslation.remove(payload.modelId);
            } else if (payload.engine === 'local-ocr') {
                if (payload.action !== 'remove') throw new Error('EDGE_AI_ACTION_UNSUPPORTED');
                await adapters.engines.localOcr.remove(payload.modelId);
            } else if (payload.engine === 'local-tts') {
                if (payload.action === 'prepare') await adapters.engines.localTts.prepare(payload.modelId, preferenceState);
                else if (payload.action === 'cancel' || payload.action === 'pause') await adapters.engines.localTts.cancel(payload.modelId);
                else await adapters.engines.localTts.remove(payload.modelId);
            } else if (payload.engine === 'local-asr') {
                if (payload.action === 'prepare') await adapters.engines.localAsr.prepare(payload.modelId, preferenceState);
                else if (payload.action === 'cancel' || payload.action === 'pause') await adapters.engines.localAsr.cancel(payload.modelId);
                else await adapters.engines.localAsr.remove(payload.modelId);
            } else {
                if (payload.action === 'prepare') await adapters.engines.informationHighlight.prepare(payload.modelId);
                else if (payload.action === 'pause' || payload.action === 'cancel') await adapters.engines.informationHighlight.pause(payload.modelId);
                else await adapters.engines.informationHighlight.remove(payload.modelId);
            }

            return buildSnapshot({preferenceState});
        },

        async clearIdleModels() {
            // 步骤 1：逐项遍历清单并通过各自引擎的精确删除端口清理，绝不整库删除共享 transformers-cache。
            const items = await collectInventory();
            const removed: string[] = [];
            const skipped: string[] = [];

            for (const item of items) {
                if (!item.downloaded && item.downloadedBytes <= 0) continue;
                if (!item.canRemove || ACTIVE_PHASES.has(item.phase)) {
                    skipped.push(item.id);
                    continue;
                }
                try {
                    await dispatchRemove(item);
                    removed.push(item.id);
                } catch {
                    skipped.push(item.id);
                }
            }

            // 步骤 2：汇总清理后的最新资源与配额快照返回调用方。
            const snapshot = await buildSnapshot();
            return {removed, skipped, snapshot};
        },
    };
}
