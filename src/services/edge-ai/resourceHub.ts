/**
 * @file src/services/edge-ai/resourceHub.ts
 * 文件职责：作为端侧 AI 资源中心的应用编排服务，聚合本地翻译、OCR/修补、Kokoro TTS 与 Whisper ASR 四大端侧引擎的硬件状态、镜像测速、存储配额与生命周期操作。
 * 主要内容：提供 createEdgeAiResourceHub 工厂与 normalizeEdgeMirrorPreferenceRecord，优先通过单次聚合概览采集（并回退并发读取）汇总四大引擎清单与硬件/配额并隔离单引擎故障，合并在途快照查询、缓存归一化镜像偏好与最近快照以在镜像测速时零离屏 IPC 原地更新并在单引擎操作后仅刷新目标引擎与配额；支持测速并优选镜像、按引擎分派 prepare/pause/cancel/remove，以及在清理空闲模型时并发清理独立缓存引擎（local-translation/local-ocr）同时安全串行清理共享 transformers-cache 引擎（local-tts/local-asr）。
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
    EdgeEngineId,
    EdgeHardwareCapabilities,
    EdgeMirrorProbeResult,
    EdgeMirrorSourcePreference,
    EdgeModelInventoryItem,
    EdgeResourceHubSnapshot,
} from '@/src/core/edge-ai/types';
import {setSharedModelMirrorPreferences} from '@/src/platform/http/modelDownloads';
import {
    fetchVerifiedEdgeAsset,
    type FetchVerifiedEdgeAssetOptions,
    type VerifiedEdgeAssetResult,
} from './assetIntegrity';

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
}

export interface EdgeSnapshotOverviewResult {
    readonly hardware: EdgeHardwareCapabilities;
    readonly estimate: StorageEstimateLike | null;
    readonly localTranslation: readonly EdgeModelInventoryItem[];
    readonly localOcr: readonly EdgeModelInventoryItem[];
    readonly localTts: readonly EdgeModelInventoryItem[];
}

export interface EdgeResourceHubAdapters {
    readonly now?: () => number;
    readonly probeHardware: (forceRefresh?: boolean) => Promise<EdgeHardwareCapabilities>;
    readonly estimateStorage: () => Promise<StorageEstimateLike | null>;
    readonly collectSnapshotOverview?: (options: {
        readonly forceHardwareRefresh: boolean;
        readonly preferenceState: EdgeMirrorPreferenceState;
        readonly mirrors: readonly EdgeMirrorProbeResult[];
    }) => Promise<EdgeSnapshotOverviewResult | null>;
    readonly probeMirrors: (options?: {customMirrorUrl?: string}) => Promise<readonly EdgeMirrorProbeResult[]>;
    readonly getCachedMirrors?: (now: number) => readonly EdgeMirrorProbeResult[];
    readonly readMirrorPreference: () => Promise<unknown>;
    readonly writeMirrorPreference: (preference: EdgeMirrorPreferenceState) => Promise<void>;
    readonly syncMirrorState?: (state: {
        readonly preference: EdgeMirrorSourcePreference;
        readonly customMirrorUrl: string;
        readonly probes: readonly EdgeMirrorProbeResult[];
    }) => Promise<void>;
    readonly resolveModelAssets?: (
        engine: EdgeEngineId,
        modelId: string,
    ) => Promise<readonly FetchVerifiedEdgeAssetOptions[] | null | undefined>;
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
    verifyAsset(options: FetchVerifiedEdgeAssetOptions): Promise<VerifiedEdgeAssetResult>;
    clearIdleModels(): Promise<EdgeClearIdleResult>;
}

const ACTIVE_PHASES = new Set(['queued', 'downloading', 'verifying', 'removing']);
const SHARED_CACHE_ENGINES: ReadonlySet<EdgeEngineId> = new Set(['local-tts', 'local-asr']);
const ENGINE_ORDER: Readonly<Record<EdgeEngineId, number>> = {
    'local-translation': 0,
    'local-ocr': 1,
    'local-tts': 2,
    'local-asr': 3,
};

function spliceEngineItems(
    previousItems: readonly EdgeModelInventoryItem[],
    engine: EdgeEngineId,
    nextEngineItems: readonly EdgeModelInventoryItem[],
): EdgeModelInventoryItem[] {
    const targetOrder = ENGINE_ORDER[engine];
    const result: EdgeModelInventoryItem[] = [];
    let inserted = false;
    for (const item of previousItems) {
        if (item.engine === engine) continue;
        if (!inserted && ENGINE_ORDER[item.engine] > targetOrder) {
            result.push(...nextEngineItems);
            inserted = true;
        }
        result.push(item);
    }
    if (!inserted) result.push(...nextEngineItems);
    return result;
}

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
    let lastSnapshot: EdgeResourceHubSnapshot | null = null;
    let cachedPreference: EdgeMirrorPreferenceState | null = null;
    let inflightSnapshot: Promise<EdgeResourceHubSnapshot> | null = null;
    let inflightForceHardwareSnapshot: Promise<EdgeResourceHubSnapshot> | null = null;

    function invalidateInflightSnapshots(): void {
        inflightSnapshot = null;
        inflightForceHardwareSnapshot = null;
    }

    async function readPreferences(): Promise<EdgeMirrorPreferenceState> {
        if (cachedPreference) return cachedPreference;
        const state = normalizeEdgeMirrorPreferenceRecord(await adapters.readMirrorPreference());
        cachedPreference = state;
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
        cachedPreference = next;
        setSharedModelMirrorPreferences(next);
        return next;
    }

    async function collectInventory(): Promise<EdgeModelInventoryItem[]> {
        const lists = await Promise.all([
            safeList(adapters.engines.localTranslation.list),
            safeList(adapters.engines.localOcr.list),
            safeList(adapters.engines.localTts.list),
            safeList(adapters.engines.localAsr.list),
        ]);
        return lists.flat();
    }

    function listEngineById(engine: EdgeEngineId): Promise<readonly EdgeModelInventoryItem[]> {
        switch (engine) {
            case 'local-translation':
                return safeList(adapters.engines.localTranslation.list);
            case 'local-ocr':
                return safeList(adapters.engines.localOcr.list);
            case 'local-tts':
                return safeList(adapters.engines.localTts.list);
            case 'local-asr':
                return safeList(adapters.engines.localAsr.list);
        }
    }

    async function buildSnapshot(
        options: {forceHardwareRefresh?: boolean; mirrors?: readonly EdgeMirrorProbeResult[]; preferenceState?: EdgeMirrorPreferenceState} = {},
    ): Promise<EdgeResourceHubSnapshot> {
        const timestamp = now();
        const forceHardwareRefresh = options.forceHardwareRefresh === true;
        const preferenceState = options.preferenceState ?? await readPreferences();
        const mirrors = options.mirrors ? [...options.mirrors] : [...readCachedMirrors(timestamp)];

        let hardware: EdgeHardwareCapabilities;
        let estimate: StorageEstimateLike | null;
        let items: EdgeModelInventoryItem[];

        if (adapters.collectSnapshotOverview) {
            const [overview, localAsrItems] = await Promise.all([
                adapters.collectSnapshotOverview({forceHardwareRefresh, preferenceState, mirrors}).catch(() => null),
                safeList(adapters.engines.localAsr.list),
            ]);
            if (overview) {
                hardware = overview.hardware;
                estimate = overview.estimate;
                items = [
                    ...overview.localTranslation,
                    ...overview.localOcr,
                    ...overview.localTts,
                    ...localAsrItems,
                ];
            } else {
                const [fallbackHardware, fallbackEstimate, translationItems, ocrItems, ttsItems] = await Promise.all([
                    adapters.probeHardware(forceHardwareRefresh),
                    adapters.estimateStorage().catch(() => null),
                    safeList(adapters.engines.localTranslation.list),
                    safeList(adapters.engines.localOcr.list),
                    safeList(adapters.engines.localTts.list),
                ]);
                hardware = fallbackHardware;
                estimate = fallbackEstimate;
                items = [...translationItems, ...ocrItems, ...ttsItems, ...localAsrItems];
            }
        } else {
            const [probedHardware, storageEstimate, collectedItems] = await Promise.all([
                adapters.probeHardware(forceHardwareRefresh),
                adapters.estimateStorage().catch(() => null),
                collectInventory(),
            ]);
            hardware = probedHardware;
            estimate = storageEstimate;
            items = collectedItems;
        }

        const storage = summarizeEdgeStorage(items, estimate);
        lastSnapshot = {
            generatedAt: timestamp,
            hardware,
            storage,
            preference: preferenceState.preference,
            customMirrorUrl: preferenceState.customMirrorUrl,
            mirrors,
            items,
        };
        return lastSnapshot;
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
        }
    }

    return {
        getSnapshot(options) {
            const forceHardwareRefresh = options?.forceHardwareRefresh === true;
            if (forceHardwareRefresh) {
                if (inflightForceHardwareSnapshot) return inflightForceHardwareSnapshot;
                const pending = buildSnapshot({forceHardwareRefresh: true}).finally(() => {
                    if (inflightForceHardwareSnapshot === pending) inflightForceHardwareSnapshot = null;
                });
                inflightForceHardwareSnapshot = pending;
                return pending;
            }
            const existing = inflightSnapshot ?? inflightForceHardwareSnapshot;
            if (existing) return existing;
            const pending = buildSnapshot({forceHardwareRefresh: false}).finally(() => {
                if (inflightSnapshot === pending) inflightSnapshot = null;
            });
            inflightSnapshot = pending;
            return pending;
        },

        async probeMirrors(options) {
            invalidateInflightSnapshots();
            const preferenceState = await updatePreferences(options);
            const mirrors = await adapters.probeMirrors(
                preferenceState.customMirrorUrl ? {customMirrorUrl: preferenceState.customMirrorUrl} : undefined,
            );
            await adapters.syncMirrorState?.({
                preference: preferenceState.preference,
                customMirrorUrl: preferenceState.customMirrorUrl,
                probes: mirrors,
            });
            if (lastSnapshot) {
                lastSnapshot = {
                    ...lastSnapshot,
                    generatedAt: now(),
                    preference: preferenceState.preference,
                    customMirrorUrl: preferenceState.customMirrorUrl,
                    mirrors: [...mirrors],
                };
                return lastSnapshot;
            }
            return buildSnapshot({mirrors, preferenceState});
        },

        async runAction(payload) {
            invalidateInflightSnapshots();
            const preferenceState = payload.action === 'prepare'
                ? await updatePreferences({preference: payload.preference, customMirrorUrl: payload.customMirrorUrl})
                : await readPreferences();
            if (payload.action === 'prepare') {
                await adapters.syncMirrorState?.({
                    preference: preferenceState.preference,
                    customMirrorUrl: preferenceState.customMirrorUrl,
                    probes: readCachedMirrors(now()),
                });
                if (adapters.resolveModelAssets) {
                    const assets = await adapters.resolveModelAssets(payload.engine, payload.modelId);
                    for (const asset of assets ?? []) {
                        await fetchVerifiedEdgeAsset(asset);
                    }
                }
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
            } else {
                if (payload.action === 'prepare') await adapters.engines.localAsr.prepare(payload.modelId, preferenceState);
                else if (payload.action === 'cancel' || payload.action === 'pause') await adapters.engines.localAsr.cancel(payload.modelId);
                else await adapters.engines.localAsr.remove(payload.modelId);
            }

            if (lastSnapshot) {
                const timestamp = now();
                const [engineItems, estimate] = await Promise.all([
                    listEngineById(payload.engine),
                    adapters.estimateStorage().catch(() => null),
                ]);
                const items = spliceEngineItems(lastSnapshot.items, payload.engine, engineItems);
                lastSnapshot = {
                    ...lastSnapshot,
                    generatedAt: timestamp,
                    storage: summarizeEdgeStorage(items, estimate),
                    preference: preferenceState.preference,
                    customMirrorUrl: preferenceState.customMirrorUrl,
                    mirrors: [...readCachedMirrors(timestamp)],
                    items,
                };
                return lastSnapshot;
            }
            return buildSnapshot({preferenceState});
        },

        verifyAsset(options) {
            return fetchVerifiedEdgeAsset(options);
        },

        async clearIdleModels() {
            invalidateInflightSnapshots();
            // 步骤 1：独立缓存引擎按引擎并发清理，共享 transformers-cache 引擎（TTS/ASR）保持严格串行，绝不整库清空共享缓存。
            const items = await collectInventory();
            const statusById = new Map<string, 'removed' | 'skipped'>();
            const independentLanes = new Map<EdgeEngineId, EdgeModelInventoryItem[]>();
            const sharedLane: EdgeModelInventoryItem[] = [];

            for (const item of items) {
                if (!item.downloaded && item.downloadedBytes <= 0) continue;
                if (!item.canRemove || ACTIVE_PHASES.has(item.phase)) {
                    statusById.set(item.id, 'skipped');
                    continue;
                }
                if (SHARED_CACHE_ENGINES.has(item.engine)) {
                    sharedLane.push(item);
                } else {
                    const lane = independentLanes.get(item.engine);
                    if (lane) lane.push(item);
                    else independentLanes.set(item.engine, [item]);
                }
            }

            const runLane = async (lane: readonly EdgeModelInventoryItem[]): Promise<void> => {
                for (const item of lane) {
                    try {
                        await dispatchRemove(item);
                        statusById.set(item.id, 'removed');
                    } catch {
                        statusById.set(item.id, 'skipped');
                    }
                }
            };

            const lanes: Promise<void>[] = [];
            for (const lane of independentLanes.values()) lanes.push(runLane(lane));
            if (sharedLane.length > 0) lanes.push(runLane(sharedLane));
            await Promise.all(lanes);

            const removed: string[] = [];
            const skipped: string[] = [];
            for (const item of items) {
                const status = statusById.get(item.id);
                if (status === 'removed') removed.push(item.id);
                else if (status === 'skipped') skipped.push(item.id);
            }

            // 步骤 2：汇总清理后的最新资源与配额快照返回调用方。
            const snapshot = await buildSnapshot();
            return {removed, skipped, snapshot};
        },
    };
}
