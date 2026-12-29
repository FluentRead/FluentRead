/**
 * @file src/app/background/handlers/edgeAiHub.ts
 * 文件职责：为统一端侧 AI 资源中心提供受信任扩展页面专用的后台消息处理器，并适配四大本地引擎与离屏硬件/存储查询端口。
 * 主要内容：导出 createEdgeAiHubBackgroundHandlers、createEdgeAiHubOffscreenAdapters 与 createBrowserEdgeAiHubHandlers，严格校验设置页/弹窗扩展来源后处理快照查询（优先单次 EDGE_AI_COLLECT_OVERVIEW 离屏往返并顺带补种镜像状态）、镜像测速、模型下载/暂停/取消/移除及一键空闲清理（localAsr 合并单次批量存储读取与收据同步），绝不盲目清空共享 transformers-cache。
 * 模块边界：本文件位于 app/background 组合层，负责消息准入与跨引擎端口适配；镜像排序与存储配额规则归 core/edge-ai，应用编排归 services/edge-ai/resourceHub，具体推理与缓存实现归各 feature/offscreen。
 */

import {LOCAL_TRANSLATION_MODELS, type LocalTranslationModelId} from '@/src/core/config/localTranslation';
import {LOCAL_TTS_MODEL, LOCAL_TTS_MODEL_ID} from '@/src/core/config/localTts';
import {
    LOCAL_TTS_DOWNLOAD_ID,
    downloadProgressKey,
    normalizeDownloadProgress,
    videoModelDownloadId,
} from '@/src/core/download/progress';
import {normalizeEdgeMirrorPreference} from '@/src/core/edge-ai/mirrorPolicy';
import {
    EDGE_AI_CLEAR_ALL_MESSAGE,
    EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
    EDGE_AI_HUB_SNAPSHOT_MESSAGE,
    EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY,
    EDGE_AI_PROBE_MIRRORS_MESSAGE,
    EDGE_ENGINE_IDS,
    type EdgeDownloadAction,
    type EdgeDownloadActionPayload,
    type EdgeEngineId,
    type EdgeHardwareCapabilities,
    type EdgeMirrorProbeResult,
    type EdgeModelInventoryItem,
    type EdgeModelPhase,
} from '@/src/core/edge-ai/types';
import {isMessageRecord} from '@/src/core/messaging/validation';
import {
    MANGA_INPAINT_ASSET,
    MANGA_OCR_MODEL_BYTES,
    MANGA_TEXT_SEGMENTATION_ASSET,
} from '@/src/features/image-translation/runtime/offscreen/mangaOcrAssets';
import {
    VIDEO_LOCAL_TRANSCRIPTION_MODELS,
    VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY,
    getVideoLocalTranscriptionDownloadBytes,
    normalizeVideoLocalTranscriptionModel,
    normalizeVideoLocalTranscriptionModels,
} from '@/src/features/video-subtitle/transcription';
import {readCachedVideoAiModelState} from '@/src/features/video-subtitle/offscreen/modelCache';
import {probeEdgeMirrors} from '@/src/platform/http/mirrorProbe';
import type {OffscreenClient} from '@/src/platform/offscreen/client';
import {extensionDomClient} from '@/src/platform/offscreen/extensionClient';
import {createEdgeAiResourceHub, type EdgeAiResourceHub, type EdgeResourceHubAdapters} from '@/src/services/edge-ai/resourceHub';
import type {BackgroundMessageHandler} from '@/src/services/messaging/backgroundRouter';
import {isTrustedSettingsSender} from './trustedSettingsSender';

const VALID_ENGINES = new Set<string>(EDGE_ENGINE_IDS);
const VALID_ACTIONS = new Set<string>(['prepare', 'pause', 'cancel', 'remove']);

export interface EdgeAiHubMessageContext {
    readonly sender?: {
        readonly id?: string;
        readonly url?: string;
    };
}

export interface EdgeAiHubStoragePort {
    get(key: string | string[]): Promise<Record<string, unknown>>;
    set(value: Record<string, unknown>): Promise<void>;
}

export interface EdgeAiHubOffscreenAdapterPorts {
    readonly offscreen: Pick<OffscreenClient, 'send'>;
    readonly storage: EdgeAiHubStoragePort;
    readonly probeMirrors?: (options?: {customMirrorUrl?: string}) => Promise<readonly EdgeMirrorProbeResult[]>;
    readonly readVideoCacheState?: typeof readCachedVideoAiModelState;
    readonly now?: () => number;
    /** 引擎模型清单短时缓存 TTL（毫秒），默认 15s；变更操作自动失效对应条目。 */
    readonly inventoryCacheTtlMs?: number;
}

function assertTrusted<TContext extends EdgeAiHubMessageContext>(
    context: TContext,
    isTrusted: (context: TContext) => boolean,
): void {
    if (!isTrusted(context)) {
        throw new Error('EDGE_AI_HUB_UNTRUSTED_SENDER');
    }
}

function parseDownloadActionPayload(message: unknown): EdgeDownloadActionPayload {
    if (!isMessageRecord(message)) throw new TypeError('端侧 AI 操作消息无效');
    const engine = typeof message.engine === 'string' && VALID_ENGINES.has(message.engine)
        ? message.engine as EdgeEngineId
        : undefined;
    const modelId = typeof message.modelId === 'string' ? message.modelId.trim() : '';
    const action = typeof message.action === 'string' && VALID_ACTIONS.has(message.action)
        ? message.action as EdgeDownloadAction
        : undefined;
    if (!engine || !modelId || !action) {
        throw new TypeError('端侧 AI 操作参数无效');
    }
    return {
        engine,
        modelId,
        action,
        ...(message.preference !== undefined ? {preference: normalizeEdgeMirrorPreference(message.preference)} : {}),
        ...(typeof message.customMirrorUrl === 'string' ? {customMirrorUrl: message.customMirrorUrl} : {}),
    };
}

function fallbackHardware(now: () => number): EdgeHardwareCapabilities {
    return {
        webgpu: false,
        webgpuF16: false,
        wasmSimd: false,
        wasmJspi: false,
        wasmMemory64: false,
        sharedArrayBuffer: false,
        hardwareConcurrency: 4,
        deviceMemoryGb: null,
        recommendedThreads: 1,
        browserTranslationApi: false,
        probedAt: now(),
    };
}

function assertOffscreenSuccess(
    response: {success?: boolean; error?: string} | undefined,
    fallbackMessage: string,
): void {
    if (!response?.success) {
        throw new Error(response?.error || fallbackMessage);
    }
}

function buildMangaAssetItem(options: {
    modelId: string;
    label: string;
    ready: boolean;
    totalBytes: number;
    activeDownload?: {phase?: EdgeModelPhase; loaded?: number};
}): EdgeModelInventoryItem {
    const {activeDownload, ready, totalBytes} = options;
    return {
        id: `local-ocr:${options.modelId}`,
        engine: 'local-ocr',
        modelId: options.modelId,
        label: options.label,
        phase: activeDownload ? (activeDownload.phase ?? 'downloading') : (ready ? 'ready' : 'idle'),
        downloaded: ready,
        downloadedBytes: ready ? totalBytes : (activeDownload?.loaded ?? 0),
        totalBytes,
        canPause: false,
        canCancel: false,
        canRemove: true,
    };
}

function createVideoModelReceiptMutator(storage: EdgeAiHubStoragePort) {
    let writeQueue: Promise<void> = Promise.resolve();
    return (
        update: (
            current: ReturnType<typeof normalizeVideoLocalTranscriptionModels>,
        ) => ReturnType<typeof normalizeVideoLocalTranscriptionModels>,
    ): Promise<void> => {
        const next = writeQueue.then(async () => {
            const stored = await storage.get(VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY);
            const current = normalizeVideoLocalTranscriptionModels(stored[VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY]);
            await storage.set({[VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY]: update(current)});
        });
        writeQueue = next.then(() => undefined, () => undefined);
        return next;
    };
}

interface OffscreenLocalTranslationStatusPayload {
    readonly models?: Array<{model: string; downloaded: boolean; downloadSizeMb?: number}>;
    readonly tasks?: Array<{
        model: string;
        phase: EdgeModelPhase;
        downloadedBytes: number;
        totalBytes: number;
        bytesPerSecond: number;
        updatedAt: number;
        error?: string;
    }>;
}

interface OffscreenMangaStatusPayload {
    readonly ready?: boolean;
    readonly inpaintingReady?: boolean;
    readonly segmentationReady?: boolean;
    readonly download?: {phase?: EdgeModelPhase; file?: string; loaded?: number; total?: number};
}

interface OffscreenLocalTtsStatusPayload {
    readonly models?: Array<{model: string; downloaded: boolean; downloadSizeMb?: number}>;
}

function mapLocalTranslationItems(payload: OffscreenLocalTranslationStatusPayload): EdgeModelInventoryItem[] {
    const downloadedSet = new Set((payload.models ?? []).filter(item => item.downloaded).map(item => item.model));
    const taskByModel = new Map((payload.tasks ?? []).map(task => [task.model, task]));
    return LOCAL_TRANSLATION_MODELS
        .filter(model => !model.legacy || downloadedSet.has(model.value))
        .map<EdgeModelInventoryItem>(model => {
            const downloaded = downloadedSet.has(model.value);
            const task = taskByModel.get(model.value);
            const totalBytes = task?.totalBytes || model.downloadSizeMb * 1_000_000;
            const downloadedBytes = downloaded ? totalBytes : (task?.downloadedBytes ?? 0);
            const phase: EdgeModelPhase = task?.phase ?? (downloaded ? 'ready' : 'idle');
            return {
                id: `local-translation:${model.value}`,
                engine: 'local-translation',
                modelId: model.value,
                label: model.label,
                phase,
                downloaded,
                downloadedBytes,
                totalBytes,
                ...(task?.bytesPerSecond ? {bytesPerSecond: task.bytesPerSecond} : {}),
                canPause: true,
                canCancel: false,
                canRemove: true,
                ...(task?.error ? {error: task.error} : {}),
                ...(task?.updatedAt ? {updatedAt: task.updatedAt} : {}),
            };
        });
}

function mapLocalOcrItems(payload: OffscreenMangaStatusPayload): EdgeModelInventoryItem[] {
    const ocrDownload = payload.download && payload.download.file !== 'lama-manga-dynamic.onnx'
        ? payload.download
        : undefined;
    const inpaintDownload = payload.download?.file === 'lama-manga-dynamic.onnx'
        ? payload.download
        : undefined;
    const items: EdgeModelInventoryItem[] = [
        buildMangaAssetItem({
            modelId: 'ocr',
            label: 'PaddleOCR v6',
            ready: Boolean(payload.ready),
            totalBytes: MANGA_OCR_MODEL_BYTES,
            activeDownload: ocrDownload,
        }),
        buildMangaAssetItem({
            modelId: 'inpainting',
            label: 'LaMa Inpainting',
            ready: Boolean(payload.inpaintingReady),
            totalBytes: MANGA_INPAINT_ASSET.bytes,
            activeDownload: inpaintDownload,
        }),
    ];
    if (payload.segmentationReady) {
        items.push(buildMangaAssetItem({
            modelId: 'segmentation',
            label: 'Comic Text Detector',
            ready: true,
            totalBytes: MANGA_TEXT_SEGMENTATION_ASSET.bytes,
        }));
    }
    return items;
}

const DEFAULT_INVENTORY_CACHE_TTL_MS = 15_000;

/** 构造面向 Offscreen 离屏文档和本地存储的四大端侧引擎适配器集合。 */
export function createEdgeAiHubOffscreenAdapters(
    ports: EdgeAiHubOffscreenAdapterPorts,
): EdgeResourceHubAdapters {
    const now = ports.now ?? Date.now;
    const readVideoCache = ports.readVideoCacheState ?? readCachedVideoAiModelState;
    const runProbeMirrors = ports.probeMirrors ?? probeEdgeMirrors;
    const mutateVideoReceipts = createVideoModelReceiptMutator(ports.storage);
    const inventoryCacheTtlMs = Math.max(0, ports.inventoryCacheTtlMs ?? DEFAULT_INVENTORY_CACHE_TTL_MS);
    let ttsPreparing = false;
    const asrPreparing = new Set<string>();
    const inventoryCache = new Map<EdgeEngineId, {cachedAt: number; items: EdgeModelInventoryItem[]}>();

    const getCachedInventory = (engine: EdgeEngineId): EdgeModelInventoryItem[] | undefined => {
        if (inventoryCacheTtlMs <= 0) return undefined;
        const entry = inventoryCache.get(engine);
        if (!entry || now() - entry.cachedAt >= inventoryCacheTtlMs) return undefined;
        return entry.items;
    };
    const setCachedInventory = (engine: EdgeEngineId, items: EdgeModelInventoryItem[]): EdgeModelInventoryItem[] => {
        if (inventoryCacheTtlMs > 0) inventoryCache.set(engine, {cachedAt: now(), items});
        return items;
    };
    const invalidateInventory = (engine?: EdgeEngineId): void => {
        if (engine) inventoryCache.delete(engine);
        else inventoryCache.clear();
    };

    async function readDownloadProgress(downloadId: string) {
        const key = downloadProgressKey(downloadId);
        const stored = await ports.storage.get(key);
        return normalizeDownloadProgress(stored[key]);
    }

    async function mapLocalTtsItems(payload: OffscreenLocalTtsStatusPayload): Promise<EdgeModelInventoryItem[]> {
        const entry = payload.models?.[0];
        const downloaded = Boolean(entry?.downloaded);
        const defaultTotalBytes = (entry?.downloadSizeMb ?? LOCAL_TTS_MODEL.downloadSizeMb) * 1_000_000;
        const progress = !downloaded ? await readDownloadProgress(LOCAL_TTS_DOWNLOAD_ID) : undefined;
        const downloading = !downloaded && (ttsPreparing || progress !== undefined);
        const totalBytes = progress && progress.total > 0 ? progress.total : defaultTotalBytes;
        return [{
            id: `local-tts:${LOCAL_TTS_MODEL_ID}`,
            engine: 'local-tts',
            modelId: LOCAL_TTS_MODEL_ID,
            label: LOCAL_TTS_MODEL.label,
            phase: downloading ? 'downloading' : (downloaded ? 'ready' : 'idle'),
            downloaded,
            downloadedBytes: downloaded ? totalBytes : (progress?.loaded ?? 0),
            totalBytes,
            canPause: false,
            canCancel: true,
            canRemove: true,
            sharedCache: true,
        }];
    }

    return {
        now,
        async probeHardware(forceRefresh) {
            const response = await ports.offscreen.send<{success?: boolean; hardware?: EdgeHardwareCapabilities}>(
                {type: 'EDGE_AI_PROBE_HARDWARE', forceRefresh: forceRefresh === true},
                {timeoutMs: 15_000},
            );
            return response?.success && response.hardware ? response.hardware : fallbackHardware(now);
        },
        async estimateStorage() {
            const response = await ports.offscreen.send<{success?: boolean; estimate?: {quota?: number; usage?: number} | null}>(
                {type: 'EDGE_AI_ESTIMATE_STORAGE'},
                {timeoutMs: 10_000},
            );
            return response?.success ? (response.estimate ?? null) : null;
        },
        async collectSnapshotOverview({forceHardwareRefresh, preferenceState, mirrors}) {
            if (forceHardwareRefresh) invalidateInventory();
            const response = await ports.offscreen.send<{
                success?: boolean;
                overview?: {
                    hardware?: EdgeHardwareCapabilities | null;
                    estimate?: {quota?: number; usage?: number} | null;
                    localTranslation?: OffscreenLocalTranslationStatusPayload | null;
                    localOcr?: OffscreenMangaStatusPayload | null;
                    localTts?: OffscreenLocalTtsStatusPayload | null;
                };
            }>({
                type: 'EDGE_AI_COLLECT_OVERVIEW',
                forceRefresh: forceHardwareRefresh,
                mirrorState: {
                    preference: preferenceState.preference,
                    customMirrorUrl: preferenceState.customMirrorUrl,
                    probes: mirrors,
                },
            }, {timeoutMs: 25_000});
            if (!response?.success || !response.overview) return null;
            const {overview} = response;
            const localTranslation = overview.localTranslation
                ? setCachedInventory('local-translation', mapLocalTranslationItems(overview.localTranslation))
                : [];
            const localOcr = overview.localOcr
                ? setCachedInventory('local-ocr', mapLocalOcrItems(overview.localOcr))
                : [];
            const localTts = overview.localTts
                ? setCachedInventory('local-tts', await mapLocalTtsItems(overview.localTts))
                : [];
            return {
                hardware: overview.hardware ?? fallbackHardware(now),
                estimate: overview.estimate ?? null,
                localTranslation,
                localOcr,
                localTts,
            };
        },
        probeMirrors: (options) => runProbeMirrors(options),
        async syncMirrorState(state) {
            await ports.offscreen.send<{success?: boolean}>({
                type: 'EDGE_AI_SYNC_MIRROR_STATE',
                preference: state.preference,
                customMirrorUrl: state.customMirrorUrl,
                probes: state.probes,
            }, {timeoutMs: 10_000}).catch(() => undefined);
        },
        async readMirrorPreference() {
            const stored = await ports.storage.get(EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY);
            return stored[EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY];
        },
        async writeMirrorPreference(preference) {
            await ports.storage.set({[EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY]: preference});
        },
        engines: {
            localTranslation: {
                async list() {
                    const cached = getCachedInventory('local-translation');
                    if (cached) return cached;
                    const response = await ports.offscreen.send<{success?: boolean} & OffscreenLocalTranslationStatusPayload>(
                        {type: 'LOCAL_TRANSLATION_STATUS'},
                        {timeoutMs: 20_000},
                    );
                    if (!response?.success) return [];
                    return setCachedInventory('local-translation', mapLocalTranslationItems(response));
                },
                async prepare(modelId, options) {
                    invalidateInventory('local-translation');
                    const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                        type: 'LOCAL_TRANSLATION_PREPARE',
                        model: modelId as LocalTranslationModelId,
                        keepWarm: false,
                        preference: options.preference,
                        ...(options.customMirrorUrl ? {mirrorUrl: options.customMirrorUrl} : {}),
                    }, {timeoutMs: 30_000});
                    assertOffscreenSuccess(response, '本地翻译模型下载失败');
                },
                async pause(modelId) {
                    invalidateInventory('local-translation');
                    const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                        type: 'LOCAL_TRANSLATION_PAUSE',
                        model: modelId as LocalTranslationModelId,
                    }, {timeoutMs: 20_000});
                    assertOffscreenSuccess(response, '本地翻译模型暂停失败');
                },
                async remove(modelId) {
                    invalidateInventory('local-translation');
                    const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                        type: 'LOCAL_TRANSLATION_REMOVE_MODEL',
                        model: modelId as LocalTranslationModelId,
                    }, {timeoutMs: 30_000});
                    assertOffscreenSuccess(response, '本地翻译模型移除失败');
                },
            },
            localOcr: {
                async list() {
                    const cached = getCachedInventory('local-ocr');
                    if (cached) return cached;
                    const response = await ports.offscreen.send<{success?: boolean} & OffscreenMangaStatusPayload>(
                        {type: 'FLUENT_READ_MANGA_MODEL_STATUS_OFFSCREEN'},
                        {timeoutMs: 20_000},
                    );
                    if (!response?.success) return [];
                    return setCachedInventory('local-ocr', mapLocalOcrItems(response));
                },
                async remove(modelId) {
                    invalidateInventory('local-ocr');
                    const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                        type: 'MANGA_REMOVE_MODEL_ASSET',
                        kind: modelId,
                    }, {timeoutMs: 30_000});
                    assertOffscreenSuccess(response, '漫画模型移除失败');
                },
            },
            localTts: {
                async list() {
                    const cached = getCachedInventory('local-tts');
                    if (cached) return cached;
                    const response = await ports.offscreen.send<{success?: boolean} & OffscreenLocalTtsStatusPayload>(
                        {type: 'LOCAL_TTS_STATUS'},
                        {timeoutMs: 20_000},
                    );
                    if (!response?.success) return [];
                    return setCachedInventory('local-tts', await mapLocalTtsItems(response));
                },
                async prepare(_modelId, options) {
                    ttsPreparing = true;
                    invalidateInventory('local-tts');
                    try {
                        const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                            type: 'LOCAL_TTS_PREPARE',
                            keepWarm: false,
                            preference: options.preference,
                            ...(options.customMirrorUrl ? {customMirrorUrl: options.customMirrorUrl} : {}),
                        }, {timeoutMs: 300_000});
                        assertOffscreenSuccess(response, '本地 TTS 模型下载失败');
                    } finally {
                        ttsPreparing = false;
                        invalidateInventory('local-tts');
                    }
                },
                async cancel() {
                    invalidateInventory('local-tts');
                    await ports.offscreen.send<{success?: boolean}>({type: 'LOCAL_TTS_CANCEL_PREPARE'}, {timeoutMs: 10_000});
                },
                async remove() {
                    invalidateInventory('local-tts');
                    const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                        type: 'LOCAL_TTS_REMOVE_MODEL',
                    }, {timeoutMs: 30_000});
                    assertOffscreenSuccess(response, '本地 TTS 模型移除失败');
                },
            },
            localAsr: {
                async list() {
                    const cached = getCachedInventory('local-asr');
                    if (cached) return cached;
                    const progressKeys = VIDEO_LOCAL_TRANSCRIPTION_MODELS.map(model => downloadProgressKey(videoModelDownloadId(model.value)));
                    const stored = await ports.storage.get([VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY, ...progressKeys]);
                    const cachedState = await readVideoCache(stored[VIDEO_LOCAL_TRANSCRIPTION_STATE_KEY]);
                    const readySet = new Set(cachedState.models);
                    const items = VIDEO_LOCAL_TRANSCRIPTION_MODELS.map((model, index): EdgeModelInventoryItem => {
                        const downloaded = readySet.has(model.value);
                        const defaultTotalBytes = getVideoLocalTranscriptionDownloadBytes(model.value);
                        const progress = !downloaded ? normalizeDownloadProgress(stored[progressKeys[index]!]) : undefined;
                        const downloading = !downloaded && (asrPreparing.has(model.value) || progress !== undefined);
                        const totalBytes = progress && progress.total > 0 ? progress.total : defaultTotalBytes;
                        return {
                            id: `local-asr:${model.value}`,
                            engine: 'local-asr',
                            modelId: model.value,
                            label: model.label,
                            phase: downloading ? 'downloading' : (downloaded ? 'ready' : 'idle'),
                            downloaded,
                            downloadedBytes: downloaded ? totalBytes : (progress?.loaded ?? 0),
                            totalBytes,
                            canPause: false,
                            canCancel: true,
                            canRemove: true,
                            sharedCache: true,
                        };
                    });
                    return setCachedInventory('local-asr', items);
                },
                async prepare(modelId, options) {
                    asrPreparing.add(modelId);
                    invalidateInventory('local-asr');
                    try {
                        const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                            type: 'VIDEO_AI_PREPARE',
                            model: modelId,
                            keepWarm: false,
                            preference: options.preference,
                            ...(options.customMirrorUrl ? {customMirrorUrl: options.customMirrorUrl} : {}),
                        }, {timeoutMs: 630_000});
                        assertOffscreenSuccess(response, '本地语音识别模型下载失败');
                        const normalized = normalizeVideoLocalTranscriptionModel(modelId);
                        await mutateVideoReceipts(current => normalizeVideoLocalTranscriptionModels([...current, normalized]));
                    } finally {
                        asrPreparing.delete(modelId);
                        invalidateInventory('local-asr');
                    }
                },
                async cancel(modelId) {
                    invalidateInventory('local-asr');
                    await ports.offscreen.send<{success?: boolean}>({
                        type: 'VIDEO_AI_CANCEL_PREPARE',
                        model: modelId,
                    }, {timeoutMs: 10_000});
                },
                async remove(modelId) {
                    invalidateInventory('local-asr');
                    const response = await ports.offscreen.send<{success?: boolean; error?: string}>({
                        type: 'VIDEO_AI_REMOVE_MODEL',
                        model: modelId,
                    }, {timeoutMs: 30_000});
                    assertOffscreenSuccess(response, '本地语音识别模型移除失败');
                    const normalized = normalizeVideoLocalTranscriptionModel(modelId);
                    await mutateVideoReceipts(current => current.filter(item => item !== normalized));
                },
            },
        },
    };
}

export function createEdgeAiHubBackgroundHandlers<TContext extends EdgeAiHubMessageContext>(options: {
    readonly hub: EdgeAiResourceHub;
    readonly isTrustedSender: (context: TContext) => boolean;
}): readonly BackgroundMessageHandler<TContext>[] {
    return [
        {
            type: EDGE_AI_HUB_SNAPSHOT_MESSAGE,
            async handle(message, context) {
                assertTrusted(context, options.isTrustedSender);
                const forceHardwareRefresh = isMessageRecord(message) && message.forceHardwareRefresh === true;
                const snapshot = await options.hub.getSnapshot({forceHardwareRefresh});
                return {success: true, snapshot};
            },
        },
        {
            type: EDGE_AI_PROBE_MIRRORS_MESSAGE,
            async handle(message, context) {
                assertTrusted(context, options.isTrustedSender);
                const record: Record<string, unknown> = isMessageRecord(message) ? message : {};
                const snapshot = await options.hub.probeMirrors({
                    ...(record.preference !== undefined ? {preference: normalizeEdgeMirrorPreference(record.preference)} : {}),
                    ...(typeof record.customMirrorUrl === 'string' ? {customMirrorUrl: record.customMirrorUrl} : {}),
                });
                return {success: true, snapshot};
            },
        },
        {
            type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
            async handle(message, context) {
                assertTrusted(context, options.isTrustedSender);
                const payload = parseDownloadActionPayload(message);
                const snapshot = await options.hub.runAction(payload);
                return {success: true, snapshot};
            },
        },
        {
            type: EDGE_AI_CLEAR_ALL_MESSAGE,
            async handle(_message, context) {
                assertTrusted(context, options.isTrustedSender);
                const result = await options.hub.clearIdleModels();
                return {success: true, ...result};
            },
        },
    ];
}

/** 生产后台组合入口：将扩展受信任设置页校验与默认 Offscreen/存储端口绑定到端侧 AI 资源中心。 */
export function createBrowserEdgeAiHubHandlers<TContext extends EdgeAiHubMessageContext>(): readonly BackgroundMessageHandler<TContext>[] {
    const hub = createEdgeAiResourceHub(createEdgeAiHubOffscreenAdapters({
        offscreen: extensionDomClient,
        storage: {
            get: async (key) => browser.storage.local.get(key),
            set: async (value) => { await browser.storage.local.set(value); },
        },
    }));
    const optionsUrl = browser.runtime.getURL('/options.html');
    const popupUrl = browser.runtime.getURL('/popup.html');
    return createEdgeAiHubBackgroundHandlers<TContext>({
        hub,
        isTrustedSender: (context) =>
            isTrustedSettingsSender(context.sender, browser.runtime.id, optionsUrl)
            || isTrustedSettingsSender(context.sender, browser.runtime.id, popupUrl),
    });
}
